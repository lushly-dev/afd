/**
 * @fileoverview The send slice's logic, apart from its element so a test can drive it with a scripted client
 * (the plugin's specification, 13.1). It reads a thread through the mounted `mail` instance, keeps the reply
 * as an engine draft, and sends that draft by the revision it last showed. The person's confirmation is
 * Loam's, not this file's: `mail-draft-send` is held for a person, so the kernel asks in the slot with
 * `mail-draft-show`'s preview, and this call's promise settles once they answer (phase 5, 7.2). Each send is the
 * shared `Sends` record (`draft-send.ts`), so a reply sent from V8 is known here and one sent here is known there, and
 * the preview is checked against what Loam shows whole (`ceiling.ts`) before the held call (F7i).
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { pastCeiling } from './ceiling.js';
import { changeFile, type DraftFile, REMOVAL_CONFLICT } from './draft-files.js';
import { type SendRecord, Sends, stateWords, WAITING_TEXT } from './draft-send.js';
import type { Evidence } from './reading.js';
import { outcomeUnknown } from './replyset-outcome.js';

/** The part of the app's client this file uses. */
export interface MailClient {
	call<T = unknown>(name: string, input?: unknown): Promise<CommandResult<T>>;
}

/**
 * One message of `mail-thread-open`'s page, the fields the slice shows. `content` is mail's own text, which the
 * engine labels `"trust": "content"` (its section 5.1): the view shows it as text, never as markup.
 */
export interface ThreadMessage {
	message: number;
	/** Milliseconds since 1970. */
	date: number;
	/** The engine's screening class (`known`, `unknown`, `bulk`, `blocked`), its own fact. */
	class?: string;
	/** An account whose mailboxes show it, or null when none does now (the amendment's E6). */
	account?: number | null;
	/** The engine's evidence about the message, its own facts (`reading.ts` words them). */
	evidence?: Evidence;
	content: {
		trust?: string;
		sender?: { name?: string | null; address?: string | null } | null;
		subject?: string | null;
		snippet?: string | null;
	};
}

interface ThreadPage {
	thread: number;
	messages: ThreadMessage[];
	nextCursor: string | null;
}

/** The fields of `mail-draft-show`, `-create` and `-update`'s result the slice reads. */
interface DraftData {
	draft: number;
	revision: number;
	state: string;
	from?: string | null;
	content: {
		files?: DraftFile[];
		to?: string[];
		cc?: string[];
		bcc?: string[];
		subject?: string;
		body?: string;
		snippet?: string;
	};
}

export type Phase = 'empty' | 'loading' | 'ready' | 'saving' | 'sending' | 'sent' | 'failed';

export interface Notice {
	tone: 'info' | 'success' | 'danger';
	text: string;
}

/** A thread's pages are read to its end, so the reply answers its newest message; this many at most. */
export const MOST_PAGES = 20;
const PAGE = 200;

/**
 * Errors that say the draft changed since the person saw it. The engine's `DRAFT_CHANGED` (an update) and
 * `PREVIEW_CHANGED` (a read or send by a stale revision), and the kernel's `MOUNT_PREVIEW_CHANGED` (the preview's
 * digest moved while the person looked). A stale revision in Loam's own preview read reaches the app as the kernel's
 * `MOUNT_APPROVAL_UNAVAILABLE` instead, so after any refused send the slice reads the draft again to tell.
 */
const CHANGED = new Set(['PREVIEW_CHANGED', 'MOUNT_PREVIEW_CHANGED', 'DRAFT_CHANGED']);

/** Addresses as the person typed them, split on commas, semicolons and spaces. */
export function addressesOf(text: string): string[] {
	return text
		.split(/[\s,;]+/)
		.map((address) => address.trim())
		.filter((address) => address.length > 0);
}

/** A thread's id in the route, `thread/<id>`. */
export function threadOfRoute(route: string | undefined): number | null {
	const found = /^thread\/(\d{1,15})$/.exec(route ?? '');
	return found ? Number(found[1]) : null;
}

/** "Re: " before a subject that does not already start with it. */
export function replySubject(subject: string | null | undefined): string {
	const text = (subject ?? '').trim();
	if (text.length === 0) return 'Re:';
	return /^re:/i.test(text) ? text : `Re: ${text}`;
}

/**
 * The refusal's message, which is written for a person. Its suggestion is not shown: the engine writes those for
 * an agent or its terminal ("run mail-draft-send at a terminal"), which this view is not.
 */
const messageOf = (result: CommandResult<unknown>, fallback: string): string =>
	result.error?.message || fallback;

/** What reading the draft again found. */
type Reread = 'overtaken' | 'failed' | 'sent' | 'changed' | 'same';

export class Reply {
	readonly #client: MailClient;
	readonly #changed: () => void;
	/** Each draft's send, shared with V8. */
	readonly #sends: Sends;
	/** Counts opens: an answer to a call made before the last open belongs to another thread and is dropped. */
	#epoch = 0;
	/** Each thread's draft this view made, so opening the thread again goes on with it. View state only. */
	readonly #drafts = new Map<number, number>();
	/** Counts reads of the draft and the actions that change it: only the newest read applies (`#follow`). */
	#reads = 0;
	/** What a new reply to the thread holds: its sender and subject, an empty body. */
	#fresh = { to: '', subject: '' };
	/**
	 * Whether the person typed in the reply since it last held fresh content or this view's own save or send of it was
	 * answered saved (#4338). Set by any input, and cleared only then: never by a conflict, a refusal, a lost answer, a
	 * read or another view's write, so writing typed back to what was saved is still asked about.
	 */
	#dirty = false;
	/** Counts inputs, so a save's answer clears `#dirty` only when nothing was typed since it was submitted. */
	#inputs = 0;
	/** Whether this view's own save of the writing as it stands was answered of unknown outcome: Mail may hold it. */
	#maybe = false;
	/** The draft's state as this view last read it: remembered outcomes are matched against it and the revision. */
	#state = 'open';
	/** Whether the notice shown says a send's record, so it goes once that record no longer applies. */
	#recordNotice = false;
	/**
	 * The thread of each Save, and of each whole Send from its save through Loam's confirmation, until its write is
	 * answered: an open of another thread waits for the thread on screen's, and for no other (#4338, findings 12 and 60).
	 */
	readonly #holds: number[] = [];
	/** Whether the editor is in the page: a held send is asked only while it is (finding 57). */
	attached = true;

	phase: Phase = 'empty';
	notice: Notice | null = null;
	thread: number | null = null;
	messages: ThreadMessage[] = [];
	/** True when the thread has more messages than the slice read. */
	cut = false;
	/** The message the reply answers: the thread's newest. */
	answers: number | null = null;
	to = '';
	subject = '';
	body = '';
	/**
	 * The draft as the engine last returned it, so its revision is the one the person saw. Its Cc and Bcc, which
	 * this slice does not edit, are shown read-only and saved as they are.
	 */
	draft: {
		files?: DraftFile[];
		id: number;
		revision: number;
		from: string | null;
		cc: string[];
		bcc: string[];
	} | null = null;
	/** True when the fields hold what the draft holds. */
	saved = true;
	/** Keep the warning beside Save even if a later file action replaces the notice. */
	replacementWarning = '';

	constructor(client: MailClient, changed: () => void = () => {}, sends?: Sends) {
		this.#client = client;
		this.#changed = changed;
		this.#sends = sends ?? new Sends(client, () => this.#changed());
		this.#sends.listen((draft) => {
			// Only the reply's own draft, and never while this view's own read, save or send says its own outcome.
			if (draft === this.draft?.id && (this.phase === 'ready' || this.phase === 'sent'))
				this.#show();
		});
	}

	/** Says a send that holds the draft at this revision, and returns true, so nothing is asked again. */
	#held(record: SendRecord | null): boolean {
		if (!record) return false;
		this.#recordNotice = true;
		const done = record.kind === 'sent' || record.kind === 'unknown' || record.kind === 'lost';
		this.#set(done ? 'sent' : 'ready', {
			tone: record.kind === 'sent' ? 'success' : 'info',
			text: done ? record.text : WAITING_TEXT,
		});
		return true;
	}

	/**
	 * Whether the reply holds writing typed since it was fresh or last saved by this view (`#dirty`): opening another
	 * thread would replace it, so the element asks first (#4338). Typed back to what was saved, it still counts.
	 */
	get unsaved(): boolean {
		return this.thread !== null && this.#dirty;
	}

	/** Whether Mail may already have saved the writing: this view's save of it was answered of unknown outcome (26). */
	get uncertain(): boolean {
		return this.#maybe;
	}

	/**
	 * Whether a save or a whole Send of the thread on screen runs: another thread opened meanwhile waits for it (#4338,
	 * findings 11 and 12), but not for the reads after its write is answered or its preview failed (findings 42, 49 and
	 * 79), nor for one of a thread left since (finding 60).
	 */
	get working(): boolean {
		return this.thread !== null && this.#holds.includes(this.thread);
	}

	/** Holds an open of another thread for the thread on screen until the release given back runs (finding 60). */
	#hold(): () => void {
		const thread = this.thread;
		if (thread === null) return () => {};
		this.#holds.push(thread);
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.#holds.splice(this.#holds.indexOf(thread), 1);
			this.#changed();
		};
	}

	/** The send that holds the reply's draft at the revision shown: while it stands, nothing is changed or sent. */
	get held(): SendRecord | null {
		return this.draft ? this.#sends.holding(this.draft.id, this.draft.revision) : null;
	}

	/**
	 * Shows the reply's controls and notice from the shared record for its draft and the state and revision this view
	 * last read (5.3), never from a call's result: locked while a send holds that revision; the record's words while
	 * they describe that state and revision; otherwise the state read. A record a settle moved past the revision read
	 * waits for the read that follows it (`#follow`). The fields stay as typed.
	 */
	#show(): void {
		const draft = this.draft;
		if (!draft) return;
		if (this.#held(this.held)) return;
		const record = this.#sends.get(draft.id);
		if (record && record.revision > draft.revision) return;
		const shown = { draft: draft.id, revision: draft.revision, state: this.#state };
		const text = this.#sends.recordText(shown);
		if (text) {
			this.#recordNotice = true;
			this.#set(this.#state === 'open' ? 'ready' : 'sent', { tone: 'info', text });
		} else if (this.#state !== 'open') {
			this.#recordNotice = false;
			this.#set('sent', {
				tone: 'info',
				text: stateWords(shown) || "This draft's send has finished",
			});
		} else if (this.#recordNotice || this.phase !== 'ready') {
			// The record it said is gone, or no longer holds the draft: open again, with nothing left to answer.
			this.#recordNotice = false;
			this.#set('ready', null);
		}
	}

	/** Reads the draft again (a refresh) when a read failed, a send of unknown outcome holds it, or the record is ahead. */
	async recheck(): Promise<void> {
		if (this.phase === 'loading' || this.phase === 'saving' || this.phase === 'sending') return;
		// A thread that never loaded is opened again, its draft with it.
		if (this.thread !== null && this.messages.length === 0) return this.open(this.thread);
		const draft = this.draft;
		if (!draft) return;
		const record = this.#sends.get(draft.id);
		const behind = record !== null && record.revision > draft.revision;
		if (this.phase === 'failed' || behind || this.held?.kind === 'unknown') await this.#follow();
	}

	/**
	 * The one way the draft is read into the reply: applied only if the newest read and at least at the revision shown
	 * and the shared record's (else read again). A failed read keeps the draft and the lock until a refresh or reopen.
	 */
	async #follow(opening = false): Promise<void> {
		for (let tries = 0; tries < 3; tries++) {
			const draft = this.draft;
			if (!draft) return;
			const reading = ++this.#reads;
			const epoch = this.#epoch;
			const read = await this.#client.call<DraftData>('mail-draft-show', { draft: draft.id });
			if (reading !== this.#reads || epoch !== this.#epoch || this.draft?.id !== draft.id) return;
			if (!read.success || !read.data) {
				if (read.error?.code === 'DRAFT_NOT_FOUND') this.#letGo();
				// Not read, which may pass: no new reply is offered, which would leave this draft behind.
				else
					this.#set('failed', {
						tone: 'danger',
						text: messageOf(read, 'Your draft for this thread could not be read'),
					});
				return;
			}
			const data = read.data;
			const record = this.#sends.get(draft.id);
			if (data.revision < draft.revision || (record && data.revision < record.revision)) continue;
			// Opening finds it sent or discarded with nothing of it to say: a new reply. Any other read shows it once.
			const done = data.state === 'sent' || data.state === 'discarded';
			if (done && opening && !this.#sends.recordText(data)) {
				this.#letGo();
				return;
			}
			this.#fill(data);
			this.#show();
			return;
		}
		this.#set('failed', {
			tone: 'danger',
			text: 'Your draft is changing elsewhere: open the thread again',
		});
	}

	/** The draft followed was sent, discarded or is gone: a new reply, keeping anything typed and not saved. */
	#letGo(): void {
		this.draft = null;
		if (this.thread !== null) this.#drafts.delete(this.thread);
		if (this.saved) {
			this.to = this.#fresh.to;
			this.subject = this.#fresh.subject;
			this.body = '';
		}
		this.saved = false;
		this.#state = 'open';
		this.#recordNotice = false;
		this.#set('ready', null);
	}

	#set(phase: Phase, notice: Notice | null): void {
		this.phase = phase;
		this.notice = notice;
		this.#changed();
	}

	/** Whether the reply shows its draft as sent or discarded: shown once, the thread's next open starts a new reply. */
	#finished(): boolean {
		const done =
			this.#state === 'sent' || this.#state === 'discarded' || this.held?.kind === 'sent';
		return this.phase === 'sent' && done;
	}

	/**
	 * The thread's view is entered (its route): a different thread, a reply failed or locked with nothing holding it,
	 * or one shown as sent opens; otherwise the reply is read again where it may be behind (`recheck`).
	 */
	async enter(thread: number): Promise<void> {
		const released = this.phase === 'sent' && (this.held === null || this.#finished());
		if (thread !== this.thread || this.phase === 'failed' || released) await this.open(thread);
		else await this.recheck();
	}

	/**
	 * Opens a thread by id and sets a reply to its newest message, or goes on with the draft made for it. Opening a
	 * different thread replaces the fields; opening the same one again keeps them and reads its draft.
	 */
	async open(thread: number): Promise<void> {
		const epoch = ++this.#epoch;
		this.#reads++;
		const finished = this.#finished();
		if (finished && this.thread !== null) this.#drafts.delete(this.thread);
		if (finished) this.draft = null;
		const same = thread === this.thread;
		if (!same) {
			this.draft = null;
			this.#clean();
			this.to = '';
			this.subject = '';
			this.body = '';
			this.saved = true;
			this.#state = 'open';
		}
		this.#recordNotice = false;
		this.thread = thread;
		this.messages = [];
		this.cut = false;
		this.answers = null;
		this.#set('loading', { tone: 'info', text: 'Opening the thread' });
		const read = await this.#readThread(thread, epoch);
		if (read === 'overtaken') return;
		if ('failure' in read) {
			this.#set('failed', {
				tone: 'danger',
				text: messageOf(read.failure, 'The thread could not be read'),
			});
			return;
		}
		const { messages, cursor } = read;
		const newest = messages.at(-1);
		if (!newest) {
			this.#set('failed', { tone: 'info', text: 'This thread has no messages to answer' });
			return;
		}
		this.messages = messages;
		this.cut = cursor !== null;
		this.answers = newest.message;
		this.#fresh = {
			to: newest.content.sender?.address ?? '',
			subject: replySubject(newest.content.subject),
		};
		const kept = this.draft?.id ?? this.#drafts.get(thread);
		if (kept === undefined) {
			if (!same || this.saved) {
				this.to = this.#fresh.to;
				this.subject = this.#fresh.subject;
				this.body = '';
			}
			this.saved = false;
			this.#set('ready', null);
			return;
		}
		// Not read yet: locked at no revision until it is.
		this.draft ??= { id: kept, revision: 0, from: null, cc: [], bcc: [] };
		await this.#follow(true);
		if (this.#epoch === epoch && this.draft && this.phase === 'ready' && !this.notice)
			this.#set('ready', { tone: 'info', text: 'Your draft for this thread' });
	}

	/** Reads a thread's pages to its end, or as many as the slice reads. */
	async #readThread(
		thread: number,
		epoch: number
	): Promise<
		| 'overtaken'
		| { failure: CommandResult<ThreadPage> }
		| { messages: ThreadMessage[]; cursor: string | null }
	> {
		const messages: ThreadMessage[] = [];
		let cursor: string | null = null;
		for (let page = 0; page < MOST_PAGES; page++) {
			const input: Record<string, unknown> = { thread, limit: PAGE };
			if (cursor !== null) input.cursor = cursor;
			const read = await this.#client.call<ThreadPage>('mail-thread-open', input);
			if (this.#epoch !== epoch) return 'overtaken';
			if (!read.success || !read.data) return { failure: read };
			messages.push(...read.data.messages);
			cursor = read.data.nextCursor;
			if (cursor === null) break;
		}
		return { messages, cursor };
	}

	/**
	 * Reads the open thread's messages again, for mail that arrived in it (the amendment's M45), leaving the reply's
	 * fields, its draft and what it answers as they are. Says whether the messages were read.
	 */
	async refreshMessages(): Promise<boolean> {
		const thread = this.thread;
		if (thread === null || this.messages.length === 0) return false;
		const epoch = this.#epoch;
		const read = await this.#readThread(thread, epoch);
		if (read === 'overtaken' || 'failure' in read || read.messages.length === 0) return false;
		this.messages = read.messages;
		this.cut = read.cursor !== null;
		this.#changed();
		return true;
	}

	/** A send of `draft` was settled in V1 (E7), leaving it at `revision`: the reply's draft is read as it stands. */
	async settled(draft: number, revision: number): Promise<void> {
		if (draft !== this.draft?.id || revision <= this.draft.revision || !this.saved) return;
		if (this.phase === 'ready' || this.phase === 'sent') await this.#follow();
	}

	/** A field the person typed in. Refused while the draft is sending or sent: the view shows those read-only. */
	edit(field: 'to' | 'subject' | 'body', value: string): void {
		if (this[field] === value || this.phase === 'sending' || this.phase === 'sent') return;
		// A send of this revision holds it, from here or V8: changing it would ask a second send.
		if (this.held) return;
		this[field] = value;
		this.saved = false;
		this.#dirty = true;
		this.#inputs++;
		this.#maybe = false;
		this.#changed();
	}

	/** The reply holds fresh content, nothing typed in it: a new thread's reply, or its draft as read (#4338). */
	#clean(): void {
		this.replacementWarning = '';
		this.#dirty = false;
		this.#maybe = false;
	}

	#take(data: DraftData): void {
		this.#state = data.state;
		this.draft = {
			files: data.content.files ?? [],
			id: data.draft,
			revision: data.revision,
			from: data.from ?? null,
			cc: data.content.cc ?? [],
			bcc: data.content.bcc ?? [],
		};
		if (this.thread !== null) this.#drafts.set(this.thread, data.draft);
	}

	/**
	 * Takes the draft as read: its revision and state always. An open draft's fields replace what is shown only when
	 * nothing typed is unsaved, so a read never erases what the person can still save; a draft no longer open shows
	 * what it holds, locked, since that is what went or may have gone. Writing typed here since it was fresh or saved is
	 * never replaced by a read: it is kept as typed, not said saved, and still asked about until the person chooses
	 * (#4338, finding 81).
	 */
	#fill(data: DraftData): void {
		this.#take(data);
		if (this.#dirty) this.saved = false;
		if (!this.saved && (data.state === 'open' || this.#dirty)) return;
		this.to = (data.content.to ?? []).join(', ');
		this.subject = data.content.subject ?? '';
		this.body = data.content.body ?? data.content.snippet ?? '';
		this.saved = true;
		this.#clean();
	}

	/** Said of a draft read as already sent: writing typed here and not saved is kept as typed (finding 81). */
	#alreadySent(): Notice {
		const kept = this.#dirty ? '. Your writing here is kept as you typed it' : '';
		return { tone: 'info', text: `This draft was already sent${kept}` };
	}

	/**
	 * Reads the draft again after a refusal, to tell a draft sent or changed elsewhere from another failure. Sets
	 * the phase and notice for every outcome but `same`, which leaves them to the caller.
	 */
	async #reread(epoch: number, id: number, revision: number, removing = false): Promise<Reread> {
		const shown = await this.#client.call<DraftData>('mail-draft-show', { draft: id });
		if (this.#epoch !== epoch) return 'overtaken';
		if (!shown.success || !shown.data) {
			this.#set('ready', {
				tone: 'danger',
				text: messageOf(shown, 'The draft could not be read again'),
			});
			return 'failed';
		}
		if (shown.data.state === 'sent') {
			this.#fill(shown.data);
			this.#set('sent', this.#alreadySent());
			return 'sent';
		}
		if (shown.data.revision !== revision) {
			this.#fill(shown.data);
			if (removing && !this.saved && shown.data.state === 'open') {
				this.replacementWarning = REMOVAL_CONFLICT;
				this.#set('ready', {
					tone: 'danger',
					text: 'Could not remove the file. Check the updated file list',
				});
			} else {
				this.#set('ready', {
					tone: 'danger',
					text: 'The draft changed since you looked. Check it and send again',
				});
			}
			return 'changed';
		}
		return 'same';
	}

	async changeFile(choice: File | string): Promise<void> {
		const release = this.#hold();
		const epoch = this.#epoch;
		const current = () => epoch === this.#epoch && this.attached;
		try {
			const removing = typeof choice === 'string';
			if (!removing && (!(await this.#saveFirst(() => {})) || !this.saved)) return;
			if (!this.draft || !current() || this.phase !== 'ready' || this.#held(this.held)) return;
			this.#reads++;
			const { id, revision } = this.draft;
			this.#set('saving', { tone: 'info', text: removing ? 'Removing file' : 'Attaching file' });
			const result = await changeFile(this.#client, id, revision, choice, current);
			if (epoch !== this.#epoch) return;
			if (!result.success || !result.data?.content) {
				if (
					CHANGED.has(result.error?.code ?? '') &&
					(await this.#reread(epoch, id, revision, removing)) !== 'same'
				)
					return;
				this.#set('ready', {
					tone: 'danger',
					text: messageOf(result, 'Check the draft before trying again'),
				});
				return;
			}
			this.#take(result.data);
			this.#set('ready', { tone: 'success', text: removing ? 'File removed' : 'File attached' });
		} finally {
			release();
		}
	}

	/** Saves the fields as the draft: made on the first save, updated by its revision after. */
	async save(): Promise<boolean> {
		const release = this.#hold();
		try {
			return await this.#saveFirst(release);
		} finally {
			release();
		}
	}

	/**
	 * Saves the fields unless they are saved: `answered` is told, once the write is answered, whether Mail saved them, so
	 * Save lets an open of another thread go (finding 42's sweep), and Send only when it failed (finding 70).
	 */
	async #saveFirst(answered: (saved: boolean) => void): Promise<boolean> {
		if (this.thread === null || this.phase !== 'ready') return false;
		if (this.#held(this.held)) return false;
		if (this.saved && this.draft) return true;
		return this.#save(answered);
	}

	/** The save itself. */
	async #save(answered: (saved: boolean) => void): Promise<boolean> {
		this.#reads++;
		const epoch = this.#epoch;
		this.#set('saving', { tone: 'info', text: 'Saving the draft' });
		const typed = { to: this.to, subject: this.subject, body: this.body };
		const fields = { to: addressesOf(typed.to), subject: typed.subject, body: typed.body };
		const inputs = this.#inputs;
		const result = this.draft
			? await this.#client.call<DraftData>('mail-draft-update', {
					draft: this.draft.id,
					revision: this.draft.revision,
					...fields,
					cc: this.draft.cc,
					bcc: this.draft.bcc,
				})
			: await this.#client.call<DraftData>('mail-draft-create', {
					...(this.answers !== null ? { answers: this.answers } : {}),
					...fields,
				});
		const saved = result.success && !!result.data;
		// Saved with nothing typed since it was submitted, the writing is saved; anything else clears nothing (#4338).
		if (this.#inputs === inputs) {
			if (saved) this.#clean();
			else if (outcomeUnknown(result)) this.#maybe = true;
		}
		answered(saved);
		if (this.#epoch !== epoch) return false;
		if (result.success && result.data) {
			this.#take(result.data);
			// What the person typed while it saved is not in the draft yet.
			this.saved =
				this.to === typed.to && this.subject === typed.subject && this.body === typed.body;
			this.#set('ready', { tone: 'info', text: 'Draft saved' });
			return true;
		}
		if (!this.draft) {
			this.#set('ready', {
				tone: 'danger',
				text: messageOf(result, 'The draft could not be saved'),
			});
			return false;
		}
		const { id } = this.draft;
		// The write is done: the read after it holds no open of another thread (finding 42's sweep).
		const shown = await this.#client.call<DraftData>('mail-draft-show', { draft: id });
		if (this.#epoch !== epoch) return false;
		if (shown.success && shown.data?.state === 'sent') {
			this.#fill(shown.data);
			this.#set('sent', this.#alreadySent());
			return false;
		}
		if (CHANGED.has(result.error?.code ?? '') && shown.success && shown.data) {
			// Changed elsewhere since this view saved it: keep what the person typed, take the new revision with its
			// Cc and Bcc (shown read-only), and let a second Save replace the other change on purpose.
			this.#take(shown.data);
			this.#set('ready', {
				tone: 'danger',
				text: 'The draft was changed elsewhere. Save again to replace that change with what you see here',
			});
			return false;
		}
		// The revision the writing was typed on is kept, so a second Save meets another writer's change (finding 34).
		this.#set('ready', { tone: 'danger', text: messageOf(result, 'The draft could not be saved') });
		return false;
	}

	/**
	 * Sends the draft by the revision it last showed, saving first. It reads the draft by that revision first, as
	 * Loam's preview will, so a change made elsewhere shows here instead of as a refused confirmation. Loam asks the
	 * person in the slot; their answer settles the call.
	 */
	async send(): Promise<void> {
		const release = this.#hold();
		try {
			await this.#send(release);
		} finally {
			release();
		}
	}

	/** The send itself: `release` lets an open of another thread go once its write is answered (findings 49 and 60). */
	async #send(release: () => void): Promise<void> {
		const epoch = this.#epoch;
		// A send of the revision shown holds it: nothing is saved or asked again (5.3).
		if (this.#held(this.held)) return;
		this.#reads++;
		// Its save failed: the read after it holds no open of another thread (finding 70).
		const saved = await this.#saveFirst((ok) => {
			if (!ok) release();
		});
		if (!saved || !this.draft || this.#epoch !== epoch) return;
		if (!this.saved) return; // Typed into while it saved: Send again sends what is shown.
		const inputs = this.#inputs;
		const { id, revision } = this.draft;
		// Sent or asked already, from here or V8: nothing is asked again.
		if (this.#held(this.#sends.holding(id, revision))) return;
		this.#set('sending', { tone: 'info', text: 'Checking the draft' });
		const current = await this.#client.call<DraftData>('mail-draft-show', { draft: id, revision });
		if (this.#epoch !== epoch) return;
		if (!current.success || current.data?.state === 'sent') {
			release(); // Only a read follows: it holds no open of another thread (#4338, finding 79).
			if ((await this.#reread(epoch, id, revision)) === 'same')
				this.#set('ready', {
					tone: 'danger',
					text: messageOf(current, 'The draft could not be read'),
				});
			return;
		}
		if (current.data?.state === 'discarded') {
			// Nothing to confirm. What is on screen becomes a new draft at the next Save.
			this.draft = null;
			if (this.thread !== null) this.#drafts.delete(this.thread);
			this.saved = false;
			this.#set('ready', {
				tone: 'danger',
				text: 'This draft was discarded. Save to make a new draft of what you see, then send it',
			});
			return;
		}
		if (current.data && current.data.state !== 'open') {
			// A send already under way, or whose outcome is not known: shown as it went, and not sent again.
			this.#fill(current.data);
			this.#show();
			return;
		}
		// Past what Loam shows whole (5.3): refused in words before the held call, as V8 does.
		const past = current.data ? pastCeiling(current.data) : null;
		if (past) {
			this.#set('ready', { tone: 'danger', text: past.text });
			return;
		}
		// Taken out of the page while the draft was checked: nothing is asked (finding 57); Send asks again once it is back.
		if (!this.attached) {
			this.#set('ready', null);
			return;
		}
		const call = this.#sends.begin(id, revision);
		if (call === null) {
			this.#held(this.#sends.holding(id, revision));
			return;
		}
		this.#set('sending', { tone: 'info', text: 'Confirm the send in Loam to send it' });
		const result = await this.#client.call<{ state: string }>('mail-draft-send', {
			draft: id,
			revision,
		});
		// Recorded from the result itself, whatever this view shows by now, so V8 knows it too.
		const record = this.#sends.took(id, revision, result, call);
		// The write is answered: the reads after it hold no open of another thread (findings 49 and 60).
		release();
		// Sent with nothing typed since it was asked, the writing is gone with it (#4338).
		if (record?.kind === 'sent' && this.#inputs === inputs) this.#clean();
		if (this.#epoch !== epoch) return;
		// A result that came after a newer record (a settle, or a send asked since) decides nothing: that record shows.
		if (record && !this.#sends.isCurrent(record)) {
			if (this.held) this.#show();
			// A settle moved it past this revision while it was asked: read before anything is enabled.
			else await this.#follow();
			return;
		}
		if (record) this.#recordNotice = true;
		if (record?.kind === 'sent') {
			this.#set('sent', { tone: 'success', text: record.text });
			return;
		}
		if (record?.kind === 'unknown' || record?.kind === 'lost') {
			// Not known whether it went: never sent again, and settled on the Inbox page (E7).
			this.#set('sent', { tone: 'info', text: record.text });
			return;
		}
		if (record) {
			// Declined, expired, or an answer that waits in the inbox or the shell, read later.
			this.#set('ready', { tone: 'info', text: record.text });
			return;
		}
		if ((await this.#reread(epoch, id, revision)) === 'same')
			this.#set('ready', {
				tone: 'danger',
				text: messageOf(result, 'The reply could not be sent'),
			});
	}
}
