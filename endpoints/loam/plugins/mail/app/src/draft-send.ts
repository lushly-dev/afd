/**
 * @fileoverview A draft's send through Loam's confirmation (the app's amendment, 5.3; job 2; step F7i), shared by V8
 * and F6's reply in V2. `Sends` keeps one record per draft, keyed by the draft and the revision sent, so a send asked
 * from either view is known to both: one that waits (in the inbox, in the shell, or lost on the way) or that went
 * (or whose outcome is not known) holds that revision, from the held call's result itself, so neither view asks it
 * again. A record's words are shown only while the engine's state is the one it describes; otherwise the engine's
 * state is said. `sendDraft` is V8's path: the preview read by the revision saved and checked against what Loam shows
 * whole (`ceiling.ts`), then the held call. Nothing is ever sent again from here: an answer that waits is read later,
 * an inbox answer with `confirmation-get`, anything else from the draft and `mail-status`'s `outbound`.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { pastCeiling } from './ceiling.js';
import type { DraftData } from './drafts.js';
import { type Explained, explain } from './errors.js';
import type { Status } from './lists.js';
import type { MailClient } from './reply.js';
import { dateOf } from './text.js';

export const UNKNOWN_TEXT =
	'Whether it went is not known. Check your sent mail, then settle it on the Inbox page; Mail never sends it again by itself';
/** Said of a send Loam asked in the shell once the draft shows nothing of it: never "declined" (5.3). */
export const SHELL_TEXT =
	"Loam doesn't say whether you confirmed it: check your sent mail. If it is not there, Send asks again";
export const WAITING_TEXT = 'A send of this draft waits for your answer in Loam';

/**
 * How a send asked of a draft stands. `asking`: the held call is in flight. `inbox`: its question waits in Loam's
 * inbox. `shell`: Loam is asking the same send in the shell for another call. `lost`: Loam's hold ended before its
 * outcome (`MOUNT_UNREACHABLE`). `sent` and `unknown`: the engine's answer. `said`: words kept while the draft is at
 * the revision they describe.
 */
export type SendKind = 'asking' | 'inbox' | 'shell' | 'lost' | 'sent' | 'unknown' | 'said';

export interface SendRecord {
	draft: number;
	/** The revision sent, or for `said` the revision the words describe. */
	revision: number;
	kind: SendKind;
	notification: string | null;
	text: string;
	/** For `said`: the draft's state the words describe, `open` when not given. */
	state?: string;
	/** For `asking`: the held call it stands for, so only that call's result replaces it. */
	call?: number;
}

/** The draft's facts a record is matched against. */
type Shown = Pick<DraftData, 'draft' | 'revision' | 'state'> & Partial<Pick<DraftData, 'goesAt'>>;

/** The records that hold their revision: it is not changed or sent again while one stands. */
const HOLDING: ReadonlySet<SendKind> = new Set(['asking', 'inbox', 'lost', 'sent', 'unknown']);
/** The records whose outcome is still to learn. */
const OPEN: ReadonlySet<SendKind> = new Set(['inbox', 'shell', 'lost']);

/** A draft that is not open, in the person's words: why it cannot be changed or sent. */
export function stateWords(
	data: Pick<DraftData, 'state'> & Partial<Pick<DraftData, 'goesAt'>>
): string {
	if (data.state === 'sent') return 'This draft was sent';
	if (data.state === 'unknown') return UNKNOWN_TEXT;
	if (data.state === 'sending') return 'This draft is being sent';
	if (data.state === 'discarded')
		return `Discarded. It goes ${dateOf(data.goesAt) || 'within 30 days'}; restore it to change or send it`;
	return '';
}

/** Whether the engine's state is the one `record` describes. */
function matches(record: SendRecord, data: Shown): boolean {
	if (record.kind === 'sent' || record.kind === 'unknown')
		return data.state === record.kind || data.revision <= record.revision;
	if (record.kind === 'asking' || record.kind === 'inbox' || record.kind === 'lost')
		return data.revision === record.revision && (data.state === 'open' || data.state === 'sending');
	// Words kept of an answer describe the draft at that revision and in that state: a send under way since, or an
	// outcome not known, is said as the engine has it.
	return data.revision === record.revision && data.state === (record.state ?? 'open');
}

/** Whether a send's result says its copy in sent mail was not saved: a warning, or the stored result's `data`. */
function copyFailed(result: CommandResult<unknown>): boolean {
	const data = result.data as { sentCopy?: unknown } | undefined;
	return (
		(result.warnings ?? []).some((warning) => warning.code === 'SENT_COPY_FAILED') ||
		data?.sentCopy === false
	);
}

/** Each draft's send, shared by the views that send drafts. */
export class Sends {
	readonly #client: MailClient;
	readonly #changed: () => void;
	readonly #records = new Map<number, SendRecord>();
	/** Counts held calls begun, so a call's result replaces only the record it began. */
	#calls = 0;
	/** The views told which draft's record moved, beside `changed`: each follows its own draft alone. */
	readonly #listeners: Array<(draft: number) => void> = [];

	constructor(client: MailClient, changed: () => void = () => {}) {
		this.#client = client;
		this.#changed = changed;
	}

	/** Tells `listener` the draft each time its record moves. */
	listen(listener: (draft: number) => void): void {
		this.#listeners.push(listener);
	}

	#moved(draft: number): void {
		this.#changed();
		for (const listener of this.#listeners) listener(draft);
	}

	/** Whether `record` is the one kept for its draft: false for a call's result that came after a newer record. */
	isCurrent(record: SendRecord): boolean {
		return this.#records.get(record.draft) === record;
	}

	get(draft: number): SendRecord | null {
		return this.#records.get(draft) ?? null;
	}

	/** The send that stands in the way of changing or sending `draft` at `revision`, if one does. */
	holding(draft: number, revision: number): SendRecord | null {
		const record = this.#records.get(draft);
		return record && HOLDING.has(record.kind) && revision <= record.revision ? record : null;
	}

	/** Whether any send's outcome is still to learn, so M45's focus and tick read again (5.3). */
	get outstanding(): boolean {
		return [...this.#records.values()].some((record) => OPEN.has(record.kind));
	}

	/** The record's words for `data`, while the engine's state is the one it describes; otherwise nothing. */
	recordText(data: Shown): string {
		const record = this.#records.get(data.draft);
		return record && matches(record, data) ? record.text : '';
	}

	/** What to say of `data`: its send's words while they hold, otherwise the engine's state. */
	textFor(data: Shown): string {
		return this.recordText(data) || stateWords(data);
	}

	/**
	 * Marks a held send begun: the call's own number, which its result is recorded with, or null when a send already
	 * holds that revision.
	 */
	begin(draft: number, revision: number): number | null {
		if (this.holding(draft, revision)) return null;
		const call = ++this.#calls;
		this.#put({
			draft,
			revision,
			kind: 'asking',
			notification: null,
			text: 'Confirm the send in Loam to send it',
			call,
		});
		return call;
	}

	/**
	 * Records a held send's result from the result itself (5.3): sent, not known, lost on the way, waiting in the inbox
	 * or the shell, or declined. Returns the record, or null for a refusal, which the view says and keeps no record of.
	 * With `call`, the record is kept only while the one that call began still stands: a result that comes late, after
	 * a settle or a newer send replaced it, changes nothing kept.
	 */
	took(
		draft: number,
		revision: number,
		result: CommandResult<unknown>,
		call?: number
	): SendRecord | null {
		const code = result.error?.code ?? '';
		const details = result.error?.details as { notification?: unknown } | undefined;
		const record = (kind: SendKind, text: string, notification: string | null = null) =>
			({ draft, revision, kind, notification, text }) satisfies SendRecord;
		let next: SendRecord | null = null;
		if (result.success)
			next = record(
				'sent',
				copyFailed(result) ? 'Sent. Its copy could not be saved in your sent mail' : 'Sent'
			);
		else if (code === 'SEND_OUTCOME_UNKNOWN') next = record('unknown', UNKNOWN_TEXT);
		else if (code === 'MOUNT_UNREACHABLE') next = record('lost', UNKNOWN_TEXT);
		else if (code === 'CONFIRMATION_PENDING' && typeof details?.notification === 'string')
			next = record('inbox', 'Waiting for your answer in the inbox', details.notification);
		else if (code === 'CONFIRMATION_PENDING')
			next = record('shell', 'Loam is already asking you about this send: answer it there');
		else if (code === 'CONFIRMATION_DECLINED') next = record('said', 'Not sent');
		else if (code === 'CONFIRMATION_EXPIRED')
			next = record('said', 'The question expired before you answered: Send asks again');
		const kept = this.#records.get(draft);
		if (call !== undefined && (kept?.kind !== 'asking' || kept.call !== call)) return next;
		if (next) this.#put(next);
		else this.#drop(draft, revision);
		return next;
	}

	/** Lets go of a send begun that asked nothing. */
	abandon(draft: number, revision: number): void {
		const record = this.#records.get(draft);
		if (record?.kind === 'asking' && record.revision === revision) this.#drop(draft, revision);
	}

	/**
	 * A send of `draft` was settled in V1 (E7), leaving it at `revision`: the attempt it superseded is let go and the
	 * settle said while the draft is at that revision. A newer send, asked at that revision or after, is kept.
	 */
	settled(draft: number, revision: number, went: boolean): void {
		const record = this.#records.get(draft);
		if (record && record.revision >= revision) return;
		this.#put({
			draft,
			revision,
			kind: 'said',
			state: went ? 'sent' : 'open',
			notification: null,
			text: went
				? 'You said it went: it is marked sent, and Mail never sends it again'
				: 'You said it did not go: it is open again at a new revision, and Send asks you again',
		});
	}

	/** Reads how each send whose outcome is still to learn stands now. Nothing is sent again. */
	async reconcile(current: () => boolean = () => true): Promise<void> {
		for (const record of [...this.#records.values()]) {
			if (!OPEN.has(record.kind)) continue;
			if (!current()) return;
			const next = await this.#answer(record);
			// Still waiting, or a newer send was asked meanwhile, which keeps its own.
			if (next === undefined || this.#records.get(record.draft) !== record) continue;
			if (next === null) this.#records.delete(record.draft);
			else this.#records.set(record.draft, next);
			this.#moved(record.draft);
		}
	}

	/** How `record` stands: a new record, null when nothing is left to say, undefined while it still waits. */
	async #answer(record: SendRecord): Promise<SendRecord | null | undefined> {
		if (record.kind !== 'inbox' || record.notification === null) return this.#fromDraft(record);
		const read = await this.#client.call<{ state: string; result?: CommandResult<unknown> }>(
			'confirmation-get',
			{ notification: record.notification }
		);
		if (!read.success || !read.data) {
			// Loam prunes a question once it ended: the draft and Mail's outbound say how it went.
			return read.error?.code === 'NOTIFICATION_NOT_FOUND'
				? this.#fromDraft({ ...record, kind: 'lost' })
				: undefined;
		}
		const { state, result } = read.data;
		const said = (text: string): SendRecord => ({
			...record,
			kind: 'said',
			notification: null,
			text,
		});
		if (state === 'confirmed' && result) {
			const code = result.error?.code ?? '';
			if (result.success || code === 'SEND_OUTCOME_UNKNOWN' || code === 'MOUNT_UNREACHABLE') {
				const kind: SendKind = result.success
					? 'sent'
					: code === 'MOUNT_UNREACHABLE'
						? 'lost'
						: 'unknown';
				const text = result.success
					? copyFailed(result)
						? 'Sent. Its copy could not be saved in your sent mail'
						: 'Sent'
					: UNKNOWN_TEXT;
				return { ...record, kind, notification: null, text };
			}
			return said(`Not sent: ${explain(result, 'send').text}`);
		}
		if (state === 'declined' || state === 'withdrawn') return said('Not sent');
		if (state === 'expired')
			return said('The question expired before you answered: Send asks again');
		return undefined;
	}

	/** How a send stands from the draft read again, and for one lost on the way, Mail's outbound. */
	async #fromDraft(record: SendRecord): Promise<SendRecord | null | undefined> {
		const read = await this.#client.call<DraftData>('mail-draft-show', { draft: record.draft });
		if (!read.success || !read.data)
			return read.error?.code === 'DRAFT_NOT_FOUND' ? null : undefined;
		const data = read.data;
		const said = (text: string, revision = record.revision): SendRecord => ({
			...record,
			revision,
			kind: 'said',
			notification: null,
			text,
		});
		if (data.state === 'sending') return undefined;
		if (data.state === 'sent') return { ...record, kind: 'sent', notification: null, text: 'Sent' };
		if (data.state === 'unknown')
			return { ...record, kind: 'unknown', notification: null, text: UNKNOWN_TEXT };
		if (data.state === 'discarded') return null;
		if (data.revision !== record.revision)
			return said(
				'Not sent: the draft changed after you were asked, so Send asks again',
				data.revision
			);
		// Open at the revision asked. The shell's question may still be open: whether it was confirmed is not known.
		if (record.kind === 'shell') return said(SHELL_TEXT);
		const status = await this.#client.call<Status>('mail-status', {});
		if (!status.success || !status.data) return undefined;
		const outbound = status.data.outbound ?? {};
		if ((outbound.sending ?? 0) > 0) return undefined;
		const listed = (outbound.unknownSends ?? []).some(
			(each) => each.kind !== 'unsubscribe' && each.draft === record.draft
		);
		if (listed) return { ...record, kind: 'unknown', notification: null, text: UNKNOWN_TEXT };
		if ((outbound.unknownSends ?? []).length < (outbound.unknown ?? 0)) return undefined;
		return said('Mail holds no send of it: it did not go. Send asks you again');
	}

	#put(record: SendRecord): void {
		this.#records.set(record.draft, record);
		this.#moved(record.draft);
	}

	#drop(draft: number, revision: number): void {
		const record = this.#records.get(draft);
		if (record && record.revision <= revision) {
			this.#records.delete(draft);
			this.#moved(draft);
		}
	}
}

/** How V8's send went. `data` is the draft as read last, when it was. */
export type Sent =
	| { kind: 'recorded'; record: SendRecord; data?: DraftData }
	| { kind: 'changed'; text: string; data: DraftData }
	| { kind: 'state'; data: DraftData }
	| { kind: 'past' | 'refused'; said: Explained; data?: DraftData }
	/** A send of this revision already holds it: nothing was asked. */
	| { kind: 'waiting'; record: SendRecord }
	/** The view that asked is no longer current: nothing was asked and nothing sent. */
	| { kind: 'left' };

/** What the view is told while a send runs. */
export interface SendHooks {
	/** Whether the view that asked is still the one the person sees: no confirmation is raised for one they left. */
	current(): boolean;
	checking(): void;
	/** The preview read, as Loam will show it, just before the held call. */
	asking(data: DraftData): void;
	/**
	 * Only reads follow: the held call was answered, or the preview failed before it was made, so no open of another item
	 * waits for them (#4338, findings 49 and 79).
	 */
	reading?(): void;
}

const CHANGED_TEXT = 'This changed since you looked: check it and send again';

async function readDraft(client: MailClient, draft: number): Promise<DraftData | undefined> {
	const read = await client.call<DraftData>('mail-draft-show', { draft });
	return read.success && read.data ? read.data : undefined;
}

/**
 * Sends `draft` at `revision` through Loam's confirmation (5.3): refused when a send already holds that revision, its
 * preview read by that revision and checked against what Loam shows whole, then the held call, whose result is
 * recorded in `sends` whatever the view does meanwhile.
 */
export async function sendDraft(
	client: MailClient,
	sends: Sends,
	draft: number,
	revision: number,
	hooks: SendHooks
): Promise<Sent> {
	const held = sends.holding(draft, revision);
	if (held) return { kind: 'waiting', record: held };
	hooks.checking();
	const read = await client.call<DraftData>('mail-draft-show', { draft, revision });
	if (!hooks.current()) return { kind: 'left' };
	if (!read.success || !read.data) {
		if (explain(read, 'send').offer === 'reread') {
			hooks.reading?.();
			const data = await readDraft(client, draft);
			if (data?.state === 'open') return { kind: 'changed', text: CHANGED_TEXT, data };
			if (data) return { kind: 'state', data };
		}
		return { kind: 'refused', said: explain(read) };
	}
	const data = read.data;
	if (data.state !== 'open') return { kind: 'state', data };
	const past = pastCeiling(data);
	if (past) return { kind: 'past', said: past, data };
	if (!hooks.current()) return { kind: 'left' };
	const call = sends.begin(draft, revision);
	if (call === null) {
		const record = sends.holding(draft, revision);
		if (record) return { kind: 'waiting', record };
	}
	hooks.asking(data);
	const result = await client.call('mail-draft-send', { draft, revision });
	const record = sends.took(draft, revision, result, call ?? undefined);
	hooks.reading?.();
	if (record) {
		// Sent or not known: the record holds the draft whatever this read finds; it only shows the engine's state.
		const after =
			record.kind === 'sent' || record.kind === 'unknown'
				? await readDraft(client, draft)
				: undefined;
		return after ? { kind: 'recorded', record, data: after } : { kind: 'recorded', record };
	}
	const code = result.error?.code ?? '';
	const said = explain(result, 'send');
	if (said.offer === 'reread' || code === 'MOUNT_APPROVAL_UNAVAILABLE') {
		const again = await readDraft(client, draft);
		if (again?.state === 'open') {
			const over = pastCeiling(again);
			if (over) return { kind: 'past', said: over, data: again };
			// The same revision is no change: Loam refused to show it (section 8), not "changed".
			if (again.revision === revision) return { kind: 'refused', said, data: again };
			return { kind: 'changed', text: CHANGED_TEXT, data: again };
		}
		if (again) return { kind: 'state', data: again };
	}
	return { kind: 'refused', said };
}
