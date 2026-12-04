/**
 * @fileoverview V1's sends of unknown outcome (the app's amendment, section 4; job 10; E7; step F7i), apart from its
 * element so a test can drive it with a scripted client. `mail-status`'s `outbound.unknownSends` lists each send or
 * unsubscribe whose connection dropped after the hand-over, naming its draft, or its reply set and reply, and its
 * account. The person checks their sent mail, then settles each with `mail-outbound-settle { outbound, went }`: "It
 * went" marks it sent, which cannot be undone and keeps Mail from ever sending it again; "It did not go" opens its
 * draft again at a new revision, so sending it is a new confirmation, or for an unsubscribe reopens nothing. The app
 * never sends one again itself (section 8). A settle is not held: the view says plainly what each answer does before
 * the person presses it. A settle whose answer is lost on the way (`MOUNT_UNREACHABLE`) may have been taken: it is said
 * to be unconfirmed and offered again only once `mail-status` still lists it. `settledInto` tells the views that show
 * the draft (F7i).
 */

import type { Sends } from './draft-send.js';
import { type Explained, explain } from './errors.js';
import type { Status } from './lists.js';
import type { MailClient } from './reply.js';
import { dateOf } from './text.js';

/** One of `mail-status`'s `outbound.unknownSends`: ids, states and counts, nothing from mail. */
export interface UnknownSend {
	outbound?: number;
	draft?: number | null;
	revision?: number | null;
	replyset?: number | null;
	reply?: number | null;
	account?: number;
	kind?: string;
	recipients?: number | null;
	startedAt?: number | null;
	finishedAt?: number | null;
}

/** `mail-outbound-settle`'s result: the attempt's ids and new state, with its draft's or reply's. */
export interface SettledSend {
	outbound: number;
	account?: number;
	kind?: string;
	state?: string;
	draft?: { draft: number; state?: string; revision?: number } | null;
	replyset?: {
		replyset: number;
		reply?: number;
		replyState?: string;
		state?: string;
		revision?: number;
	} | null;
}

/** One send of unknown outcome as V1 shows it, in the app's words. */
export interface UnknownSendRow {
	outbound: number;
	/** The engine's kind: `draft`, `replyset` or `unsubscribe`. */
	kind: string;
	/** What it was: a draft, a reply set's reply or an unsubscribe, by id, with the attempt's id. */
	title: string;
	/** The account, how many it went to, and when it was handed over. */
	about: string;
	/** What each answer does, said before the person presses it. */
	caution: string;
	/** The draft to open, when it is one. */
	draft: number | null;
	acting: boolean;
	/** True while a settle's answer was lost and `mail-status` has not said whether it was taken. */
	unconfirmed: boolean;
	note: string;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** A send of unknown outcome, named by what it was and its account (job 10). */
export function unknownRowOf(
	send: UnknownSend & { outbound: number },
	addresses: ReadonlyMap<number, string>
): UnknownSendRow {
	const kind = send.kind ?? 'draft';
	const what =
		kind === 'unsubscribe'
			? 'An unsubscribe'
			: kind === 'replyset'
				? `Reply ${send.reply ?? '?'} of reply set ${send.replyset ?? '?'}`
				: `Draft ${send.draft ?? '?'}`;
	// The attempt's id, shown, so two alike are told apart beside a choice that cannot be undone.
	const title = `${what}, send ${send.outbound}`;
	const account =
		send.account === undefined
			? ''
			: `From ${addresses.get(send.account) || `account ${send.account}`}`;
	const to =
		kind !== 'unsubscribe' && typeof send.recipients === 'number' && send.recipients > 0
			? `to ${plural(send.recipients, 'recipient', 'recipients')}`
			: '';
	const when = dateOf(send.finishedAt ?? send.startedAt);
	const reopened =
		kind === 'unsubscribe'
			? '"It did not go" reopens nothing: unsubscribe again to ask again'
			: kind === 'replyset'
				? `"It did not go" leaves the reply to its set's next send, which asks you again`
				: '"It did not go" opens the draft again at a new revision, and Send asks you again';
	return {
		outbound: send.outbound,
		kind,
		title,
		about: [account, to, when ? `handed over ${when}` : ''].filter(Boolean).join(' · '),
		caution: `${kind === 'unsubscribe' ? 'Watch whether the list still writes to you' : 'Check your sent mail first'}. "It went" cannot be undone: Mail marks it sent and never sends it again. ${reopened}`,
		draft: kind === 'draft' && typeof send.draft === 'number' ? send.draft : null,
		acting: false,
		unconfirmed: false,
		note: '',
	};
}

/** Where a settle is told, so each view that shows the draft knows its new revision (E7). */
export interface SettleTargets {
	sends?: Pick<Sends, 'settled'>;
	drafts?: { settled(draft: number, revision: number): void };
	reply?: { settled(draft: number, revision: number): unknown };
}

/** Tells the shared send record, V8 and F6's reply that a draft's send was settled, at the revision it left. */
export function settledInto(result: SettledSend, went: boolean, targets: SettleTargets): void {
	const draft = result.draft;
	if (!draft || typeof draft.revision !== 'number') return;
	targets.sends?.settled(draft.draft, draft.revision, went);
	targets.drafts?.settled(draft.draft, draft.revision);
	void targets.reply?.settled(draft.draft, draft.revision);
}

/** V1's sends of unknown outcome and their settling. */
export class UnknownSends {
	readonly #client: MailClient;
	readonly #changed: () => void;
	/** The action running, so only it releases `acting`. */
	#action = 0;
	/**
	 * The attempts settled here: never shown again, so a status read that began before a settle ended cannot offer it
	 * a second time.
	 */
	readonly #settled = new Set<number>();
	/** The attempts whose settle's answer was lost: not offered again until `mail-status` says whether it was taken. */
	readonly #unconfirmed = new Set<number>();

	rows: UnknownSendRow[] = [];
	/** Said when `mail-status` lists fewer than there are. */
	more = '';
	acting = false;
	/** What the last settle did, in the person's words. */
	outcome = '';
	notice: Explained | null = null;

	constructor(client: MailClient, changed: () => void = () => {}) {
		this.#client = client;
		this.#changed = changed;
	}

	/** Takes `mail-status`'s sends of unknown outcome, keeping the state of a row being settled. */
	take(status: Status | null, addresses: ReadonlyMap<number, string>): void {
		const outbound = status?.outbound;
		const listed = (outbound?.unknownSends ?? []).filter(
			(send): send is UnknownSend & { outbound: number } =>
				typeof send.outbound === 'number' && !this.#settled.has(send.outbound)
		);
		const before = new Map(this.rows.map((row) => [row.outbound, row]));
		this.rows = listed.map((send) => {
			const row = unknownRowOf(send, addresses);
			const kept = before.get(row.outbound);
			return kept
				? { ...row, acting: kept.acting, unconfirmed: kept.unconfirmed, note: kept.note }
				: row;
		});
		const total = outbound?.unknown ?? 0;
		const shown = (outbound?.unknownSends ?? []).length;
		this.more =
			total > shown
				? `The newest ${shown} of ${total} sends whose outcome is not known; settle these, and the rest come next`
				: '';
	}

	/**
	 * Settles one send (`mail-outbound-settle`, E7) with what the person found: `went` true or false. Returns the
	 * engine's result once it settled, so the views that show its draft read it again; null otherwise.
	 */
	async settle(outbound: number, went: boolean): Promise<SettledSend | null> {
		const row = this.rows.find((each) => each.outbound === outbound);
		if (!row || this.acting || this.#unconfirmed.has(outbound)) return null;
		const action = ++this.#action;
		this.acting = true;
		this.notice = null;
		this.outcome = '';
		this.#put(outbound, { acting: true, note: 'Settling' });
		try {
			const result = await this.#client.call<SettledSend>('mail-outbound-settle', {
				outbound,
				went,
			});
			if (result.success && result.data) {
				this.#drop(outbound);
				this.outcome = settledWords(result.data.kind ?? row.kind, went);
				return result.data;
			}
			const code = result.error?.code ?? '';
			if (code === 'MOUNT_UNREACHABLE') {
				// The answer was lost: Mail may have taken it, and "It went" cannot be undone. Not offered again until
				// `mail-status` says whether it still holds the send as not known.
				this.#unconfirmed.add(outbound);
				this.#put(outbound, { unconfirmed: true, note: UNCONFIRMED });
				await this.#check(outbound);
				return null;
			}
			if (code === 'INVALID_INPUT') {
				// Not of unknown outcome any more: settled elsewhere, at the terminal or by another window.
				this.#drop(outbound);
				this.outcome = 'This send was already settled';
				return null;
			}
			const said =
				code === 'FORBIDDEN'
					? 'Only you can settle a send whose outcome is not known, and Mail did not take this as yours'
					: explain(result).text;
			this.#put(outbound, { note: `Not settled: ${said}` });
			return null;
		} finally {
			this.#put(outbound, { acting: false });
			if (action === this.#action) this.acting = false;
			this.#changed();
		}
	}

	/** Whether a lost settle's answer is still to learn, so M45's focus and tick read V1 again. */
	get outstanding(): boolean {
		return this.#unconfirmed.size > 0;
	}

	/** Checks each settle whose answer was lost against `mail-status`. */
	async recheck(): Promise<void> {
		for (const outbound of [...this.#unconfirmed]) await this.#check(outbound);
	}

	/** Reads `mail-status` after a lost settle: still listed, it is offered again; gone, it was taken. */
	async #check(outbound: number): Promise<void> {
		const status = await this.#client.call<Status>('mail-status', {});
		if (!this.#unconfirmed.has(outbound)) return;
		if (!status.success || !status.data) {
			this.#put(outbound, {
				note: `${UNCONFIRMED}. It is checked again when this page next reads`,
			});
			return;
		}
		const held = status.data.outbound ?? {};
		const rows = held.unknownSends ?? [];
		if (rows.some((each) => each.outbound === outbound)) {
			this.#unconfirmed.delete(outbound);
			this.#put(outbound, {
				unconfirmed: false,
				note: 'Mail did not take your answer: it still holds this send as not known. Settle it again',
			});
			return;
		}
		// `mail-status` lists only the newest: past them, one not listed may still be held.
		if (rows.length < (held.unknown ?? 0)) {
			this.#put(outbound, {
				note: `${UNCONFIRMED}. It is checked again when this page next reads`,
			});
			return;
		}
		// No longer held as not known: settled, by this answer or by another window's. Which way is not said here,
		// since `mail-status` does not say which answer it took.
		this.#unconfirmed.delete(outbound);
		this.#drop(outbound);
		this.outcome = SETTLED_TEXT;
		this.#changed();
	}

	#drop(outbound: number): void {
		this.#settled.add(outbound);
		this.rows = this.rows.filter((row) => row.outbound !== outbound);
	}

	#put(outbound: number, patch: Partial<UnknownSendRow>): void {
		this.rows = this.rows.map((row) => (row.outbound === outbound ? { ...row, ...patch } : row));
		this.#changed();
	}
}

const UNCONFIRMED = 'Not confirmed: whether Mail took your answer is not known';
/** Said once a settle whose answer was lost is no longer held as not known: settled, though not said which way. */
export const SETTLED_TEXT = 'This send is settled: Mail no longer holds it as not known';

/** What a settle did, by kind. */
function settledWords(kind: string, went: boolean): string {
	if (went) return 'You said it went: Mail marked it sent and never sends it again';
	if (kind === 'unsubscribe')
		return 'You said it did not go: nothing was reopened; unsubscribe again to ask again';
	if (kind === 'replyset')
		return "You said it did not go: the reply goes with its set's next send, which asks you again";
	return 'You said it did not go: the draft is open again at a new revision, and Send asks you again';
}
