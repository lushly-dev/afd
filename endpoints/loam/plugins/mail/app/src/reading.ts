/**
 * @fileoverview V2 for reading (the app's amendment, section 4), beside F6's reply (`reply.ts`), apart from its element
 * so a test can drive it with a scripted client. The thread's messages come from the reply's own read of
 * `mail-thread-open`; this file adds each message's visible text a window at a time, its recipients, links and files
 * (`mail-message-open`), its HTML for Loam's content frame (`mail-message-render`), and the records agents made about
 * the thread (`mail-record-list { thread }`), shown beside the message each is about with its proposer. A read that
 * fails here never touches the reply: a Loam whose entry does not expose these reads still lets the person reply.
 */

import type { FilesV1 } from '@lushly-dev/loam-sdk';
import { type Explained, explain } from './errors.js';
import type { MailClient, ThreadMessage } from './reply.js';
import { failedSave, readFile } from './saving.js';
import {
	bodyText,
	dateOf,
	linkOf,
	type MailLink,
	oneLine,
	type Person,
	type ShownLink,
	sizeOf,
	who,
} from './text.js';

/** The engine's facts about a message (`evidence`), which hold no content. */
export interface Evidence {
	bulk?: boolean;
	list?: boolean;
	replyToDiffers?: boolean;
	authentication?: { spf?: string; dkim?: string; dmarc?: string } | null;
	hiddenChars?: number;
	links?: number;
	mismatchedLinks?: number;
	filesDiffering?: number;
	unsubscribe?: string;
}

/** One of a message's files as `mail-message-open` lists it. Its size is an estimate until the engine holds the file. */
export interface ListedFile {
	place?: string;
	name?: string;
	type?: string;
	size?: number;
	typeDiffers?: boolean;
}

/** One of a message's files as shown, with the save of it the person asked for. */
export interface FileShown {
	/** Where it is in its message: what the engine opens it by. */
	place: string;
	/** Its name, type and size on one line, made safe to show. */
	line: string;
	/** Its Save button's name for assistive technology: which file it is, and never the sender's name for it. */
	label: string;
	/** Where its save is: not asked, being read (it can be stopped), or at the system's own question of where it goes. */
	saving: 'no' | 'reading' | 'asking';
	/** What the save says to the person, if anything. */
	note: string;
	failed: boolean;
	listed: ListedFile;
}

/** `mail-message-open`'s result, the fields the app reads. */
export interface OpenedMessage {
	message: number;
	thread: number;
	date?: number;
	evidence?: Evidence;
	remoteReferences?: number;
	bodyNotFetched?: string | null;
	nextFrom?: number | null;
	textFrom?: number;
	textLength?: number;
	linksShown?: number;
	content?: {
		trust?: string;
		/** At most the engine's first links: where each goes, never its text. */
		links?: MailLink[];
		sender?: Person;
		to?: Person[];
		cc?: Person[];
		replyTo?: Person[];
		subject?: string;
		text?: string;
		files?: ListedFile[];
	};
}

/** `mail-message-render`'s result, the fields the app reads. Its HTML goes to Loam's content frame and nowhere else. */
export interface RenderedMessage {
	cut?: boolean;
	remoteReferences?: number;
	content?: { trust?: string; html?: string | null; imagesLeftOut?: string[] };
}

/** One of `mail-record-list`'s records. Its fields and passages are content: an agent wrote them from mail. */
export interface ListedRecord {
	record: number;
	message: number;
	type: string;
	state?: string;
	proposer?: { kind?: string; token?: string | null; name?: string | null };
	proposedAt?: number;
	content?: { trust?: string; fields?: Record<string, unknown>; passages?: string[] };
}

/** A record as shown beside its message. */
export interface RecordShown {
	record: number;
	/** The app's own words for who made it and what kind of record it is. */
	about: string;
	/** Each field as `name: value`, its value made safe as one line. */
	fields: string[];
	/** The passages it rests on, as quoted text. */
	passages: string[];
	/** True while `mail-record-withdraw` is in flight for this record. */
	withdrawing: boolean;
	/** Why withdrawing failed, in the person's words, if it did. */
	note: string;
}

/** What a message shows once its text is read. */
export interface MessageShown {
	text: string;
	more: boolean;
	nextFrom: number | null;
	to: string;
	cc: string;
	replyTo: string;
	links: ShownLink[];
	linksLeftOut: number;
	files: FileShown[];
	notes: string[];
	/** The message as its sender laid it out, for Loam's content frame alone; empty when there is only its text. */
	html: string;
	/** What the frame leaves out, in the app's words. */
	htmlNotes: string[];
	/** The remote images and files its HTML names, its styles' included, which the text's own count leaves out. */
	htmlRemote: number;
	/** The person asked for the text, though there is HTML. */
	asText: boolean;
}

/** Whether a message is shown in Loam's content frame, and not as its text. */
export const isFramed = (view: MessageView): boolean =>
	!!view.opened && view.opened.html !== '' && !view.opened.asText;

/** One message of the thread as V2 shows it. */
export interface MessageView {
	message: number;
	from: string;
	subject: string;
	when: string;
	snippet: string;
	/** The engine's facts in the app's own words, apart from content (section 6). */
	facts: string[];
	records: RecordShown[];
	opened: MessageShown | null;
	reading: boolean;
	failed: Explained | null;
}

const CLASS_WORDS: Record<string, string> = {
	own: 'From you, one of your addresses',
	known: 'From someone you have written to',
	unknown: 'From someone new to you',
	bulk: 'Bulk or list mail',
	blocked: 'From a sender you blocked',
};

const RECORD_WORDS: Record<string, string> = {
	request: 'a request',
	commitment: 'a commitment',
	deadline: 'a deadline',
	order: 'an order',
	booking: 'a booking',
	bill: 'a bill',
	code: 'a code',
	category: 'a category',
	priority: 'a priority',
};

const count = (n: number | undefined, one: string, many: string): string =>
	`${n} ${n === 1 ? one : many}`;

/** A message's evidence and class as facts in the app's words. */
export function factsOf(
	evidence: Evidence | undefined,
	klass: string | undefined,
	remote = 0
): string[] {
	const facts: string[] = [];
	if (klass && CLASS_WORDS[klass]) facts.push(CLASS_WORDS[klass]);
	if (evidence?.replyToDiffers) facts.push("Replies go to an address other than the sender's");
	const auth = evidence?.authentication;
	if (auth)
		facts.push(
			`Your provider checked the sender: SPF ${oneLine(auth.spf) || 'none'}, DKIM ${oneLine(auth.dkim) || 'none'}, DMARC ${oneLine(auth.dmarc) || 'none'}`
		);
	if ((evidence?.hiddenChars ?? 0) > 0)
		facts.push(
			`${count(evidence?.hiddenChars, 'hidden character was', 'hidden characters were')} left out`
		);
	if ((evidence?.mismatchedLinks ?? 0) > 0)
		facts.push(
			`${count(evidence?.mismatchedLinks, 'link names', 'links name')} another site than where it goes`
		);
	if ((evidence?.filesDiffering ?? 0) > 0)
		facts.push(
			`${count(evidence?.filesDiffering, 'file is not', 'files are not')} the type it claims`
		);
	if (remote > 0)
		facts.push(
			`${count(remote, 'remote image or file was', 'remote images or files were')} not loaded`
		);
	return facts;
}

/** A record in the app's words: whose it is, of what kind, and its fields and passages as text. */
export function recordOf(record: ListedRecord): RecordShown {
	const proposer = record.proposer;
	const name = oneLine(proposer?.name ?? '');
	const by =
		proposer?.kind === 'agent'
			? name
				? `an agent (${name})`
				: 'an agent'
			: proposer?.kind === 'human'
				? 'you'
				: 'a script';
	const fields = Object.entries(record.content?.fields ?? {}).map(
		([field, value]) =>
			`${oneLine(field)}: ${typeof value === 'string' ? oneLine(value) : oneLine(JSON.stringify(value))}`
	);
	return {
		record: record.record,
		about: `Recorded by ${by}: ${RECORD_WORDS[record.type] ?? 'a note'}`,
		fields,
		passages: (record.content?.passages ?? []).map((passage) => `“${bodyText(passage)}”`),
		withdrawing: false,
		note: '',
	};
}

const people = (list: Person[] | undefined): string => (list ?? []).map(who).join(', ');

const fileLine = (file: ListedFile): string =>
	`${oneLine(file.name) || 'Unnamed file'}, ${oneLine(file.type) || 'unknown type'}, ${sizeOf(file.size)}${file.typeDiffers ? ': not the type it claims' : ''}`;

/** A file on its way to the person: being read, or, once `asking`, held by Loam as it asks them where it goes. */
interface Save {
	message: number;
	place: string;
	asking: boolean;
	/** Lets the next file be read. */
	ended(): void;
}

/** The name Loam is given for a file. The sender's, as it came: Loam makes it a plain file name. */
const fileName = (file: ListedFile): string =>
	file.name || (file.type === 'message/rfc822' ? 'Message.eml' : 'Attachment');

/** What `mail-message-open` gave, as shown; `before` is the text of the windows read before it. */
export function shownOf(opened: OpenedMessage, before = ''): MessageShown {
	const content = opened.content ?? {};
	const notes: string[] = [];
	if (opened.bodyNotFetched) notes.push('Its text has not been fetched from your provider yet');
	const links = (content.links ?? []).map(linkOf);
	const total = opened.evidence?.links ?? links.length;
	return {
		text: before + bodyText(content.text),
		more: opened.nextFrom !== null && opened.nextFrom !== undefined,
		nextFrom: opened.nextFrom ?? null,
		to: people(content.to),
		cc: people(content.cc),
		replyTo: people(content.replyTo),
		links,
		linksLeftOut: Math.max(0, total - links.length),
		files: (content.files ?? []).map((file, index) => ({
			place: file.place ?? '',
			line: fileLine(file),
			label: `file ${index + 1} of message ${opened.message}`,
			saving: 'no',
			note: '',
			failed: false,
			listed: file,
		})),
		notes,
		html: '',
		htmlNotes: [],
		htmlRemote: 0,
		asText: false,
	};
}

/** What `mail-message-render` gave, as a message shows it; nothing when it gave no HTML, and the text is shown. */
export function htmlOf(
	rendered: RenderedMessage | undefined
): Pick<MessageShown, 'html' | 'htmlNotes' | 'htmlRemote'> {
	const html = rendered?.content?.html ?? '';
	if (!html) return { html: '', htmlNotes: [], htmlRemote: 0 };
	const htmlNotes: string[] = [];
	const pictures = rendered?.content?.imagesLeftOut?.length ?? 0;
	if (pictures > 0)
		htmlNotes.push(
			`${count(pictures, 'of its own pictures', 'of its own pictures')} could not be shown`
		);
	if (rendered?.cut) htmlNotes.push('It is too long to show whole, so its end is left out');
	return { html, htmlNotes, htmlRemote: rendered?.remoteReferences ?? 0 };
}

/** The thread's messages as V2 shows them, with their records and the text read so far. */
export class Reading {
	readonly #client: MailClient;
	readonly #changed: () => void;
	/** Whether this Loam has the content frame, so a message's HTML is worth reading. */
	readonly #frames: () => boolean;
	#epoch = 0;
	/** Counts record reads and withdrawals so an older `mail-record-list` never overwrites a withdrawal. */
	#recordsToken = 0;
	/** Each message's class from the thread's read, since `mail-message-open` gives none. */
	#classes = new Map<number, string | undefined>();
	/** The saves under way, by file: one no longer here was stopped, and gives up at its next step. */
	readonly #saves = new Map<string, Save>();
	/** The last save asked for, however it ends: the next one reads after it, so the person is asked once at a time. */
	#lastSave: Promise<unknown> = Promise.resolve();

	thread: number | null = null;
	messages: MessageView[] = [];
	/** Why the records could not be read, if they could not. */
	recordsFailed: Explained | null = null;

	constructor(
		client: MailClient,
		changed: () => void = () => {},
		frames: () => boolean = () => false
	) {
		this.#client = client;
		this.#changed = changed;
		this.#frames = frames;
	}

	/** A message as V2 shows it before its text is read. */
	#viewOf(message: ThreadMessage): MessageView {
		return {
			message: message.message,
			from: who(message.content.sender),
			subject: oneLine(message.content.subject) || 'No subject',
			when: dateOf(message.date),
			snippet: oneLine(message.content.snippet),
			facts: factsOf(message.evidence, message.class),
			records: [],
			opened: null,
			reading: false,
			failed: null,
		};
	}

	/**
	 * Shows `messages` (the reply's read of the thread), reads the thread's records, and opens the newest message's
	 * text. Opening another message's text is the person's choice.
	 */
	async open(thread: number, messages: readonly ThreadMessage[]): Promise<void> {
		const epoch = ++this.#epoch;
		this.leave();
		this.#saves.clear();
		this.thread = thread;
		this.recordsFailed = null;
		this.#classes = new Map(messages.map((message) => [message.message, message.class]));
		this.messages = messages.map((message) => this.#viewOf(message));
		this.#changed();
		await this.#records(epoch, thread);
		const newest = this.messages.at(-1);
		if (newest && this.#epoch === epoch) await this.read(newest.message);
	}

	/**
	 * Takes the thread's messages read again (an update, M45) in place: a message already shown keeps the text read of
	 * it, a new one joins, one no longer in the thread leaves, and the records are read again. A newest message that
	 * was not there before has its text read, as opening the thread does. A thread no longer shown is left alone.
	 */
	async update(thread: number, messages: readonly ThreadMessage[]): Promise<void> {
		// Only the thread on screen: one the view has left, or never opened, is not read in the background.
		if (this.thread !== thread) return;
		const epoch = this.#epoch;
		const shown = new Map(this.messages.map((view) => [view.message, view]));
		this.#classes = new Map(messages.map((message) => [message.message, message.class]));
		this.messages = messages.map((message) => shown.get(message.message) ?? this.#viewOf(message));
		this.#changed();
		await this.#records(epoch, thread);
		const newest = this.messages.at(-1);
		if (newest && !shown.has(newest.message) && this.#epoch === epoch)
			await this.read(newest.message);
	}

	/** Forgets the thread, when the view leaves it. */
	close(): void {
		this.#epoch++;
		this.leave();
		this.#saves.clear();
		this.thread = null;
		this.messages = [];
		this.recordsFailed = null;
	}

	/**
	 * Withdraws a record an agent put on a message (`mail-record-withdraw`, job 11). On `FORBIDDEN` (proposed by
	 * another agent, Q3 (b) leaves records with their proposer) the record stays shown with section 8's words; on
	 * `RECORD_NOT_FOUND` or `INVALID_INPUT` (already withdrawn) the thread's records are read again.
	 */
	async withdrawRecord(recordId: number): Promise<void> {
		const thread = this.thread;
		if (thread === null) return;
		const existing = this.messages.flatMap((m) => m.records).find((r) => r.record === recordId);
		if (!existing || existing.withdrawing) return;
		const epoch = this.#epoch;
		this.#recordsToken++;
		this.#putRecord(recordId, { withdrawing: true, note: '' });
		const result = await this.#client.call<{ record: number; state: string }>(
			'mail-record-withdraw',
			{ record: recordId }
		);
		if (this.#epoch !== epoch) return;
		if (result.success) {
			this.#recordsToken++;
			this.messages = this.messages.map((view) => ({
				...view,
				records: view.records.filter((record) => record.record !== recordId),
			}));
			this.#changed();
			return;
		}
		const code = result.error?.code ?? '';
		const said = explain(result, 'dismiss');
		this.#putRecord(recordId, { withdrawing: false, note: said.text });
		if (code === 'RECORD_NOT_FOUND' || code === 'INVALID_INPUT') await this.#records(epoch, thread);
	}

	#putRecord(recordId: number, patch: Partial<RecordShown>): void {
		this.messages = this.messages.map((view) => ({
			...view,
			records: view.records.map((record) =>
				record.record === recordId ? { ...record, ...patch } : record
			),
		}));
		this.#changed();
	}

	async #records(epoch: number, thread: number): Promise<void> {
		const token = ++this.#recordsToken;
		const found: ListedRecord[] = [];
		let cursor: string | null = null;
		for (let page = 0; page < 10; page++) {
			const input: Record<string, unknown> = { thread, limit: 200 };
			if (cursor !== null) input.cursor = cursor;
			const listed = await this.#client.call<{
				records: ListedRecord[];
				nextCursor: string | null;
			}>('mail-record-list', input);
			if (this.#epoch !== epoch || this.#recordsToken !== token) return;
			if (!listed.success || !listed.data) {
				this.recordsFailed = explain(listed);
				this.#changed();
				return;
			}
			this.recordsFailed = null;
			found.push(...listed.data.records);
			cursor = listed.data.nextCursor;
			if (cursor === null) break;
		}
		if (this.#epoch !== epoch || this.#recordsToken !== token) return;
		this.messages = this.messages.map((view) => ({
			...view,
			records: found.filter((record) => record.message === view.message).map(recordOf),
		}));
		this.#changed();
	}

	/** Shows a message as its text, or as its sender laid it out again. */
	showAsText(message: number, asText: boolean): void {
		const opened = this.messages.find((each) => each.message === message)?.opened;
		if (opened) this.#put(message, { opened: { ...opened, asText } });
	}

	/** Loam could not show a message's HTML: its text is shown, and no way back to the HTML is offered. */
	unframed(message: number): void {
		const opened = this.messages.find((each) => each.message === message)?.opened;
		if (opened) this.#put(message, { opened: { ...opened, ...htmlOf(undefined) } });
	}

	/**
	 * Reads a message's text: its first window, or with `more` the next one after what is shown. With the first comes
	 * its HTML, where Loam can show it, both put on screen together. A refusal of the HTML is no failure: the message
	 * is its text.
	 */
	async read(message: number, more = false): Promise<void> {
		const epoch = this.#epoch;
		const view = this.messages.find((each) => each.message === message);
		if (!view || view.reading) return;
		const from = more ? view.opened?.nextFrom : null;
		if (more && (from === null || from === undefined)) return;
		this.#put(message, { reading: true, failed: null });
		const input: Record<string, unknown> = { message };
		if (from !== null && from !== undefined) input.from = from;
		const opened = await this.#client.call<OpenedMessage>('mail-message-open', input);
		if (this.#epoch !== epoch) return;
		if (!opened.success || !opened.data) {
			this.#put(message, { reading: false, failed: explain(opened) });
			return;
		}
		const shown = more ? this.messages.find((each) => each.message === message)?.opened : null;
		let laidOut = shown ?? htmlOf(undefined);
		if (!more && this.#frames()) {
			const rendered = await this.#client.call<RenderedMessage>('mail-message-render', { message });
			if (this.#epoch !== epoch) return;
			if (rendered.success) laidOut = htmlOf(rendered.data);
		}
		this.#put(message, {
			reading: false,
			opened: {
				...shownOf(opened.data, shown?.text ?? ''),
				// Reading on keeps each file's save as it is.
				...(shown ? { files: shown.files } : {}),
				html: laidOut.html,
				htmlNotes: laidOut.htmlNotes,
				htmlRemote: laidOut.htmlRemote,
				asText: shown?.asText ?? false,
			},
			facts: factsOf(
				opened.data.evidence,
				this.#classes.get(message),
				Math.max(opened.data.remoteReferences ?? 0, laidOut.htmlRemote)
			),
		});
	}

	/**
	 * Gives the person one of a message's files to save where they choose (#6082). Loam's `files.save` is called before
	 * anything is awaited, as it asks, so this is called as the person's click is handled. Files asked for together
	 * are read one after another.
	 */
	saveFile(message: number, place: string, files: FilesV1): void {
		const key = `${message}/${place}`;
		const file = this.#file(message, place);
		if (!file || this.#saves.has(key)) return;
		const before = this.#lastSave;
		let ended = () => {};
		// A file that is stopped ends at once, whatever its last call still waits for, and the next one goes.
		const end = new Promise<void>((resolve) => {
			ended = resolve;
		});
		this.#lastSave = Promise.all([before, end]);
		const save: Save = { message, place, asking: false, ended };
		this.#saves.set(key, save);
		const going = () => this.#saves.get(key) === save;
		const show = (patch: Partial<FileShown>) => {
			if (going()) this.#putFile(message, place, patch);
		};
		show({ saving: 'reading', note: 'Getting the file', failed: false });
		const read = async () => {
			await before;
			const bytes = await readFile(this.#client, message, place, going, (window, held) => {
				// Now that the engine holds the file it knows its size, and its type from its bytes.
				const listed = { ...file.listed, size: window.size, typeDiffers: window.typeDiffers };
				// In tens, so a screen reader is not told of every window.
				const tens = Math.floor((held / Math.max(window.size ?? 0, 1)) * 10) * 10;
				show({ listed, line: fileLine(listed), note: `Getting the file: ${tens}%` });
			});
			save.asking = true;
			show({ saving: 'asking', note: 'Choose where to save it' });
			return bytes;
		};
		const finish = (note: string, failed = false) => {
			show({ saving: 'no', note, failed });
			if (going()) this.#saves.delete(key);
			ended();
		};
		const fail = (why: Explained | null) => finish(why ? `Not saved: ${why.text}` : '', !!why);
		files.save({ name: fileName(file.listed), read }).then(
			(result) => {
				if (!result.success) fail(explain(result, 'save'));
				else finish(result.data?.saved ? 'Saved' : '');
			},
			(cause: unknown) => fail(failedSave(cause))
		);
	}

	/** Stops reading a file the person was saving. Nothing of it is kept. One Loam is asking about goes on. */
	stopSaving(message: number, place: string, note = ''): void {
		const key = `${message}/${place}`;
		const save = this.#saves.get(key);
		if (!save || save.asking) return;
		this.#saves.delete(key);
		save.ended();
		this.#putFile(message, place, { saving: 'no', note, failed: false });
	}

	/** Stops every file still being read, as the person leaves: Loam's question would come up over what they left for. */
	leave(): void {
		for (const { message, place } of [...this.#saves.values()])
			this.stopSaving(message, place, 'Not saved: you left before it was read');
	}

	#file(message: number, place: string): FileShown | undefined {
		const opened = this.messages.find((each) => each.message === message)?.opened;
		return opened?.files.find((each) => each.place === place);
	}

	#putFile(message: number, place: string, patch: Partial<FileShown>): void {
		const opened = this.messages.find((each) => each.message === message)?.opened;
		if (!opened) return;
		const files = opened.files.map((each) => (each.place === place ? { ...each, ...patch } : each));
		this.#put(message, { opened: { ...opened, files } });
	}

	/** Replaces one message's view with a new object, so the template binds what changed. */
	#put(message: number, patch: Partial<MessageView>): void {
		this.messages = this.messages.map((each) =>
			each.message === message ? { ...each, ...patch } : each
		);
		this.#changed();
	}
}
