/**
 * @fileoverview A command's own result in V9, said once (step F7k; the contract in `replyset-sending.ts`, 4): its notice,
 * saying "Awaiting refresh", and the reason kept once a fresh read settles the replies it named (finding 188). A Cancel's
 * is of the revision and copy it was asked on, and goes once any accepted read shows another (F7k re-check 49, 312).
 */

import type { Explained } from './errors.js';
import type { ReplySetData } from './replyset-data.js';

/** A command's own result, said once. */
export interface CommandSaid {
	replyset: number;
	replies: number[];
	/** When it was said: only a read begun later settles it. */
	at: number;
	notice: Explained;
	reason: Explained | null;
	/** A Cancel's: the revision and copy it was asked on, so a read showing another lets it go (finding 312). */
	of?: AskedOn;
	/**
	 * A send's: the copy of the set it is said of, the one Mail's refusal names when another set holds the id, else the
	 * one asked on; a Cancel's or a Save's is that of `of`. Shown another copy, V9 lets it go; shown this one, it stays,
	 * said once (`#toCopy`; #4453, finding 23).
	 */
	copy?: number;
}

/** The revision and copy of a set a command was asked on. */
export interface AskedOn {
	revision: number;
	createdAt?: number | null;
}

/**
 * What `result`'s notice becomes once `set`, the newest accepted read of it, begun at `readAt`, is shown: undefined while
 * it stands, else what replaces it. A read begun after it that shows none of the replies it named being sent gives way
 * to its reason, if it has one; one showing every one sent lets it go (the contract, 4; finding 188).
 */
export function settledBy(
	result: CommandSaid | null,
	set: ReplySetData,
	readAt: number | undefined
): { notice: Explained | null } | undefined {
	if (result?.replyset !== set.id) return undefined;
	const of = result.of;
	if (of && (of.revision !== set.revision || of.createdAt !== set.createdAt))
		return { notice: null };
	if (readAt === undefined || readAt < result.at) return undefined;
	const named = set.replies.filter((reply) => result.replies.includes(reply.reply));
	// Only the replies it named, while one is being sent or of unknown outcome: another one being sent keeps it no
	// longer (F7k re-checks 30 and 32, findings 198 and 212).
	if (named.some((reply) => reply.state === 'sending' || reply.state === 'unknown'))
		return undefined;
	const sent = named.length > 0 && named.every((reply) => reply.state === 'sent');
	return { notice: sent ? null : result.reason };
}

/**
 * What a command was for, taken as it starts (F7k re-check 51, findings 319 to 321): the editor's epoch, and the id,
 * revision and copy of the set shown, if any. After every await a command checks it before touching the editor: once the
 * editor moved on, it may update only what is keyed by its own set, and clears only its own progress words.
 */
export interface Ticket {
	epoch: number;
	replyset: number | null;
	revision: number | null;
	createdAt: number | null | undefined;
}

/** The ticket of a command starting at `epoch` on `set`. */
export const ticketOf = (
	epoch: number,
	set: Pick<ReplySetData, 'id' | 'revision' | 'createdAt'> | null
): Ticket => ({
	epoch,
	replyset: set?.id ?? null,
	revision: set?.revision ?? null,
	createdAt: set?.createdAt,
});

/**
 * Whether the editor, at `epoch` with `shown` its set on screen (null for none), is still the one `ticket` was taken
 * for: the same epoch, set and copy, and with `exact` the same revision too, as a late answer asked of that revision is.
 */
export function holds(
	ticket: Ticket,
	epoch: number,
	shown: Pick<ReplySetData, 'id' | 'revision' | 'createdAt'> | null,
	exact = false
): boolean {
	if (epoch !== ticket.epoch) return false;
	if (ticket.replyset === null) return true;
	return (
		shown?.id === ticket.replyset &&
		shown.createdAt === ticket.createdAt &&
		(!exact || shown.revision === ticket.revision)
	);
}
