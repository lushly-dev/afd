/**
 * @fileoverview V4, Screening (the app's amendment, section 4; job 5; step F7g), apart from its element so a test can
 * drive it with a scripted client; the batch of sender decisions it shares with V6's accept path is `decisions.ts`. It
 * reads the senders whose mail waits (`mail-sender-list { waiting: true }`, then each one's `mail-sender-show`), the
 * mail waiting (`mail-message-list { class: "unknown" }`) and the senders blocked lately (`mail-status`'s
 * `blockedLately`), so a wrong block is seen. The person picks in, out or undecided for up to 19 senders; the view
 * reads `mail-sender-screen-batch-show`, shows it, and calls the held `mail-sender-screen-batch` with the digest it
 * read, which Loam confirms in the slot with that preview (5.3). More than 19 chosen is refused here, before any call,
 * since one confirmation shows at most 19 (E3). An open suggestion on a sender can be dismissed (`mail-sender-dismiss`,
 * E4). `mail-sender-screen`, one sender or address with `mine`, stays the terminal's (3.1).
 */

import {
	askedWords,
	type BatchPreview,
	type Decided,
	type Decision,
	decideSenders,
	inboxOutcome,
	MOST_DECISIONS,
	type SenderDecision,
	stateWords,
	tooMany,
} from './decisions.js';
import { type Explained, explain } from './errors.js';
import type { BlockedLately, Status } from './lists.js';
import type { MailClient } from './reply.js';
import { dateOf, oneLine, who } from './text.js';
import { type ListedSender, proposerOf, type ShownSender } from './waiting.js';

const SENDER_PAGES = 3;
const SENDER_PAGE = 100;
const MAIL_PAGE = 50;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** A batch asked whose answer waits: in the inbox by its notification, or in the shell (none). */
interface Asked {
	decisions: Decision[];
	names: Map<number, string>;
	notification: string | null;
}

/** One sender whose mail waits, as V4 shows it. */
export interface ScreeningSender {
	sender: number;
	/** Labelled content: its name with its address beside it (A-T2). */
	senderLine: string;
	/** Engine facts: its decision now, how often the person wrote to it, its mail by class. */
	facts: string;
	/** The decision the person picked, if any. */
	choice: SenderDecision | null;
	/** True while a decision on it waits for the person's answer in Loam: it cannot be picked again until then. */
	asked: boolean;
	/** Open suggestions on it, each with who suggested it. */
	suggestions: Array<{ suggestion: number; text: string; acting: boolean; note: string }>;
}

/** One sender blocked lately (`mail-status`'s `blockedLately`), so a wrong block is seen and taken back. */
export interface BlockedRow {
	sender: number;
	/** Labelled content: its address. */
	address: string;
	/** Engine facts: when, and the person or the suggestion it came from. */
	about: string;
	choice: SenderDecision | null;
	asked: boolean;
}

/** One message waiting to be screened. */
export interface UnknownRow {
	message: number;
	thread: number;
	sender: string;
	subject: string;
	snippet: string;
	when: string;
}

interface ListedMessage {
	message: number;
	thread: number;
	date?: number;
	content?: {
		sender?: { name?: string | null; address?: string | null } | null;
		subject?: string | null;
		snippet?: string | null;
	};
}

const CLASS_WORDS: Record<string, string> = {
	unknown: 'waiting to be screened',
	known: 'from a sender you know',
	bulk: 'bulk or list',
	blocked: 'blocked',
};

export function senderRowOf(shown: ShownSender): ScreeningSender {
	const written = shown.written ?? 0;
	const facts = [
		`Now ${stateWords(shown.decision?.decision)}`,
		written > 0
			? `you have written to them ${plural(written, 'time', 'times')}`
			: 'never written to',
	];
	const classes = (['unknown', 'known', 'bulk', 'blocked'] as const)
		.filter((key) => (shown.classes?.[key] ?? 0) > 0)
		.map((key) => `${shown.classes?.[key]} ${CLASS_WORDS[key]}`);
	if (classes.length > 0) facts.push(classes.join(', '));
	return {
		sender: shown.sender,
		senderLine: who(shown.content),
		facts: facts.join(' · '),
		choice: null,
		asked: false,
		suggestions: (shown.suggestions ?? [])
			.filter((each) => each.state === 'open')
			.map((each) => ({
				suggestion: each.suggestion,
				text: `${askedWords(each.decision)}, suggested by ${proposerOf(each.proposer)}`,
				acting: false,
				note: '',
			})),
	};
}

export function blockedRowOf(blocked: BlockedLately): BlockedRow {
	const when = dateOf(blocked.blockedAt);
	const by =
		blocked.by?.kind === 'suggestion'
			? `on a suggestion by ${proposerOf(blocked.by.proposer)}`
			: 'by you';
	return {
		sender: blocked.sender,
		address: oneLine(blocked.content?.address ?? '') || `Sender ${blocked.sender}`,
		about: `Blocked ${by}${when ? ` · ${when}` : ''}`,
		choice: null,
		asked: false,
	};
}

function unknownRowOf(item: ListedMessage): UnknownRow {
	const content = item.content ?? {};
	return {
		message: item.message,
		thread: item.thread,
		sender: who(content.sender),
		subject: oneLine(content.subject ?? '') || 'No subject',
		snippet: oneLine(content.snippet ?? ''),
		when: dateOf(item.date),
	};
}

/** V4's state, reads and actions. */
export class ScreeningView {
	readonly #client: MailClient;
	readonly #changed: () => void;
	#epoch = 0;
	#token = 0;
	/** The action running, so only it releases `acting`, whatever the person opened since. */
	#action = 0;
	/** Whether V4 is on screen. */
	#open = false;
	/** Whether an outcome came while V4 was closed, so reopening shows it once. */
	#unseen = false;
	#mailCursor: string | null = null;
	/**
	 * The batches asked whose answer waits, in the inbox (by its notification) or the shell (none), each kept until it
	 * settles, however many are asked meanwhile (5.3).
	 */
	readonly #asked: Asked[] = [];

	loading = false;
	acting = false;
	notice: Explained | null = null;
	senders: ScreeningSender[] = [];
	blocked: BlockedRow[] = [];
	blockedNote = '';
	mail: UnknownRow[] = [];
	mailMore = false;
	sendersNote = '';
	/** The preview last read, as Loam shows it to confirm. */
	preview: string[] = [];
	/** What the last batch did or how it stands, in the person's words. */
	outcome = '';
	/** What the last batch changed, one line per sender with its decision before. */
	decided: string[] = [];
	/** The decisions picked, by sender. */
	readonly choices = new Map<number, SenderDecision>();

	constructor(client: MailClient, changed: () => void = () => {}) {
		this.#client = client;
		this.#changed = changed;
	}

	/** Whether a batch's answer still waits, so M45's focus and tick read V4 again (5.3). */
	get outstanding(): boolean {
		return this.#asked.length > 0;
	}

	/** How many senders are chosen. */
	get chosen(): number {
		return this.choices.size;
	}

	/**
	 * Opens V4: the lists are read afresh, and a pick stays only for a sender they still show; the last outcome stays
	 * while an answer waits, while a batch is still out, or when it came while V4 was closed.
	 */
	async open(): Promise<void> {
		this.#epoch++;
		this.#open = true;
		this.notice = null;
		if (this.#asked.length === 0 && !this.acting && !this.#unseen) {
			this.preview = [];
			this.outcome = '';
			this.decided = [];
		}
		this.#unseen = false;
		await this.refresh();
	}

	/**
	 * Leaves V4: a read in flight drops its result, and a batch whose preview is still being read is never asked. A batch
	 * already asked keeps going and its outcome is kept; an answer still waiting is read on reopening (5.3).
	 */
	close(): void {
		this.#epoch++;
		this.#open = false;
		this.loading = false;
		this.notice = null;
		this.#changed();
	}

	/**
	 * Reads V4 again, as M45 asks (opening, focus, the minute's tick, Loam's events): first how a batch waiting for the
	 * person's answer went, then the waiting senders, the blocked ones and the mail waiting.
	 */
	async refresh(): Promise<void> {
		if (this.acting) return;
		const epoch = this.#epoch;
		const token = ++this.#token;
		const current = () => epoch === this.#epoch && token === this.#token && !this.acting;
		this.loading = true;
		this.#changed();
		try {
			if (this.#asked.length > 0) {
				await this.#readAnswers();
				if (!current()) return;
			}
			const [senders, status, mail] = await Promise.all([
				this.#readSenders(),
				this.#client.call<Status>('mail-status', {}),
				this.#client.call<{ messages: ListedMessage[]; nextCursor: string | null }>(
					'mail-message-list',
					{ class: 'unknown', limit: MAIL_PAGE }
				),
			]);
			if (!current()) return;
			let failure: Explained | null = null;
			if ('rows' in senders) {
				this.senders = senders.rows;
				this.sendersNote = senders.more
					? 'More senders wait than this view reads; decide on these, and the rest come next'
					: '';
				if (senders.failed) failure = senders.failed;
			} else failure = senders.failed;
			if (status.success && status.data) {
				const screening = status.data.screening;
				this.blocked = (screening?.blockedLately ?? []).map(blockedRowOf);
				const total = screening?.blockedLatelyTotal ?? this.blocked.length;
				this.blockedNote =
					total > this.blocked.length
						? `The latest ${this.blocked.length} of ${total} senders blocked in the last 30 days`
						: '';
			} else failure ??= explain(status);
			if (mail.success && mail.data) {
				this.mail = mail.data.messages.map(unknownRowOf);
				this.#mailCursor = mail.data.nextCursor;
				this.mailMore = mail.data.nextCursor !== null;
			} else failure ??= explain(mail);
			// A pick stays only for a sender on screen: one that left the queue is never decided unseen.
			const shown = new Set([...this.senders, ...this.blocked].map((row) => row.sender));
			for (const sender of [...this.choices.keys()])
				if (!shown.has(sender)) this.choices.delete(sender);
			this.#showChoices();
			this.notice = failure;
		} finally {
			if (epoch === this.#epoch && token === this.#token) {
				this.loading = false;
				this.#changed();
			}
		}
	}

	/** The next page of the mail waiting. */
	async nextMail(): Promise<void> {
		if (this.loading || this.#mailCursor === null) return;
		const epoch = this.#epoch;
		const token = this.#token;
		const current = () => epoch === this.#epoch && token === this.#token;
		this.loading = true;
		this.#changed();
		try {
			const read = await this.#client.call<{
				messages: ListedMessage[];
				nextCursor: string | null;
			}>('mail-message-list', { class: 'unknown', limit: MAIL_PAGE, cursor: this.#mailCursor });
			if (!current()) return;
			if (!read.success || !read.data) {
				this.notice = explain(read);
				return;
			}
			this.mail = [...this.mail, ...read.data.messages.map(unknownRowOf)];
			this.#mailCursor = read.data.nextCursor;
			this.mailMore = read.data.nextCursor !== null;
		} finally {
			if (current()) {
				this.loading = false;
				this.#changed();
			}
		}
	}

	/** Picks `decision` for `sender`, or clears it when it was already picked. Nothing changes until Decide. */
	choose(sender: number, decision: SenderDecision): void {
		if (this.acting) return;
		if (this.#askedSenders().has(sender)) {
			this.notice = {
				code: 'DECISION_WAITING',
				text: 'A decision on this sender waits for your answer in Loam',
				offer: 'none',
			};
			this.#changed();
			return;
		}
		if (this.choices.get(sender) === decision) this.choices.delete(sender);
		else this.choices.set(sender, decision);
		this.#showChoices();
		this.notice = this.choices.size > MOST_DECISIONS ? tooMany(this.choices.size) : null;
		this.#changed();
	}

	/** Forgets every pick. */
	clear(): void {
		if (this.acting) return;
		this.choices.clear();
		this.notice = null;
		this.#showChoices();
		this.#changed();
	}

	/**
	 * Decide: the picks as one batch through Loam's confirmation (5.3). More than 19 is refused here, before any call,
	 * with the way forward.
	 */
	async decide(): Promise<void> {
		if (this.acting || this.choices.size === 0) return;
		if (this.choices.size > MOST_DECISIONS) {
			this.notice = tooMany(this.choices.size);
			this.#changed();
			return;
		}
		const epoch = this.#epoch;
		const action = ++this.#action;
		this.#token++;
		this.loading = false;
		this.acting = true;
		this.notice = null;
		this.decided = [];
		this.preview = [];
		this.outcome = 'Reading what it would change';
		this.#changed();
		const decisions = [...this.choices].map(([sender, decision]) => ({ sender, decision }));
		const names = new Map(this.senders.map((row) => [row.sender, row.senderLine]));
		for (const row of this.blocked) if (!names.has(row.sender)) names.set(row.sender, row.address);
		let settled: Decided | null = null;
		try {
			settled = await decideSenders(
				this.#client,
				decisions,
				(lines) => {
					this.preview = lines;
					this.outcome = 'Confirm it in Loam to decide';
					this.#changed();
				},
				// Asked only while V4 is still the one the person opened.
				() => epoch === this.#epoch && this.#open
			);
			// Once asked, the outcome is the person's to see, even if V4 was closed meanwhile (5.3).
			this.#take(settled, decisions, names);
			if (!this.#open && settled.kind !== 'left') this.#unseen = true;
		} finally {
			if (action === this.#action) this.acting = false;
			this.#changed();
		}
		if (this.#open && settled?.kind === 'done') await this.refresh();
	}

	/** Dismisses an open suggestion on a sender (`mail-sender-dismiss`, E4). */
	async dismissSuggestion(suggestion: number): Promise<void> {
		if (this.acting) return;
		const epoch = this.#epoch;
		const action = ++this.#action;
		this.#token++;
		this.loading = false;
		this.acting = true;
		this.#putSuggestion(suggestion, { acting: true, note: 'Dismissing' });
		try {
			const result = await this.#client.call('mail-sender-dismiss', { suggestion });
			if (epoch !== this.#epoch) return;
			if (result.success) {
				this.#dropSuggestion(suggestion);
				this.outcome = 'Suggestion dismissed';
				return;
			}
			const said = explain(result, 'dismiss');
			if (said.offer === 'reread') {
				this.#dropSuggestion(suggestion);
				this.outcome = said.text;
				return;
			}
			this.#putSuggestion(suggestion, { acting: false, note: said.text });
		} finally {
			if (epoch === this.#epoch) this.#putSuggestion(suggestion, { acting: false });
			if (action === this.#action) this.acting = false;
			this.#changed();
		}
	}

	/** Takes a batch's outcome (5.3): done, declined, waiting in the inbox or the shell, changed since, or refused. */
	#take(settled: Decided, decisions: Decision[], names: Map<number, string>): void {
		switch (settled.kind) {
			case 'done':
				this.outcome = settled.text;
				this.decided = settled.lines;
				for (const { sender } of settled.result.decisions) this.choices.delete(sender);
				break;
			case 'inbox':
			case 'shell':
				// Asked: kept until it settles, by `confirmation-get` for the inbox's or by reading the preview again for
				// the shell's (5.3). Its senders cannot be picked again meanwhile.
				this.outcome = settled.text;
				this.#asked.push({
					decisions,
					names,
					notification: settled.kind === 'inbox' ? settled.notification : null,
				});
				for (const { sender } of decisions) this.choices.delete(sender);
				break;
			case 'declined':
				this.outcome = settled.text;
				break;
			case 'changed':
				this.outcome = settled.text;
				this.preview = settled.preview;
				break;
			case 'left':
				this.outcome = '';
				this.preview = [];
				break;
			default:
				this.outcome = '';
				this.preview = [];
				this.notice = settled.said;
		}
		this.#showChoices();
	}

	/**
	 * How each batch waiting for the person's answer went: the inbox's by `confirmation-get`, kept while it still waits;
	 * the shell's by reading the preview again, whose `current` is each decision once it was made (5.3). The app sees no
	 * moment when the shell's question closes, so one read that finds it not decided says so and lets it go.
	 */
	async #readAnswers(): Promise<void> {
		for (const asked of [...this.#asked]) {
			if (asked.notification) {
				const settled = await inboxOutcome(this.#client, asked.notification, asked.names);
				if (!settled || !this.#asked.includes(asked)) continue;
				this.#drop(asked);
				this.#take(settled, asked.decisions, asked.names);
				if (!this.#open) this.#unseen = true;
				continue;
			}
			const read = await this.#client.call<BatchPreview>('mail-sender-screen-batch-show', {
				decisions: asked.decisions,
			});
			if (!read.success || !read.data) continue;
			this.#drop(asked);
			this.preview = [];
			this.outcome = read.data.decisions.every((row) => row.current === row.decision)
				? `Decided on ${plural(asked.decisions.length, 'sender', 'senders')}`
				: 'Not decided yet: Loam did not decide on these senders';
			this.#showChoices();
		}
	}

	#drop(asked: Asked): void {
		const at = this.#asked.indexOf(asked);
		if (at >= 0) this.#asked.splice(at, 1);
	}

	/** The senders a batch asked about still waits on. */
	#askedSenders(): Set<number> {
		return new Set(this.#asked.flatMap((asked) => asked.decisions.map((each) => each.sender)));
	}

	async #readSenders(): Promise<
		{ rows: ScreeningSender[]; more: boolean; failed?: Explained } | { failed: Explained }
	> {
		const listed: ListedSender[] = [];
		let cursor: string | null = null;
		for (let page = 0; page < SENDER_PAGES; page++) {
			const input: Record<string, unknown> = { waiting: true, limit: SENDER_PAGE };
			if (cursor !== null) input.cursor = cursor;
			const read = await this.#client.call<{ senders: ListedSender[]; nextCursor: string | null }>(
				'mail-sender-list',
				input
			);
			if (!read.success || !read.data) return { failed: explain(read) };
			listed.push(...read.data.senders);
			cursor = read.data.nextCursor;
			if (cursor === null || read.data.senders.length === 0) break;
		}
		const shown = await Promise.all(
			listed.map((each) =>
				this.#client.call<ShownSender>('mail-sender-show', { sender: each.sender })
			)
		);
		const rows: ScreeningSender[] = [];
		let failed: Explained | undefined;
		shown.forEach((read, index) => {
			const each = listed[index];
			if (read.success && read.data) rows.push(senderRowOf(read.data));
			else if (each) {
				failed ??= explain(read);
				rows.push({
					sender: each.sender,
					senderLine: who(each.content),
					facts: `Now ${stateWords(null)}`,
					choice: null,
					asked: false,
					suggestions: [],
				});
			}
		});
		return failed ? { rows, more: cursor !== null, failed } : { rows, more: cursor !== null };
	}

	#showChoices(): void {
		const asked = this.#askedSenders();
		this.senders = this.senders.map((row) => ({
			...row,
			choice: this.choices.get(row.sender) ?? null,
			asked: asked.has(row.sender),
		}));
		this.blocked = this.blocked.map((row) => ({
			...row,
			choice: this.choices.get(row.sender) ?? null,
			asked: asked.has(row.sender),
		}));
	}

	#putSuggestion(suggestion: number, patch: Partial<ScreeningSender['suggestions'][number]>): void {
		this.senders = this.senders.map((row) => ({
			...row,
			suggestions: row.suggestions.map((each) =>
				each.suggestion === suggestion ? { ...each, ...patch } : each
			),
		}));
		this.#changed();
	}

	#dropSuggestion(suggestion: number): void {
		this.senders = this.senders.map((row) => ({
			...row,
			suggestions: row.suggestions.filter((each) => each.suggestion !== suggestion),
		}));
	}
}
