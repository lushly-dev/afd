/**
 * @fileoverview The calls V9 makes to read Mail's list and to make a set (step F7k), apart from the view: a page of
 * `mail-replyset-list` (E1), and `mail-replyset-create` from a story or chosen messages, without questions (3.1).
 * Each answers what the view takes, or the failure it says. Every answer is checked before the view takes it, by its
 * check in `replyset-checks.ts`: one it cannot use is a failed read, never thrown (F7k re-checks 33 and 34). `laterBy`
 * times the reads again after V9's own Send or Cancel. Each read is dated by when it went to Mail (`sentAt`): a read the
 * element's gate held while Mail was out of the page went later than it was asked (#4338, finding 93).
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import type { Explained } from './errors.js';
import { dispatchedAt } from './mail-gate.js';
import type { MailClient } from './reply.js';
import { isRecord, setIn, usableRow, whole } from './replyset-checks.js';
import type { ListedReplySet, ReplySetData } from './replyset-data.js';
import {
	type Clock,
	datedNotice,
	explainSet,
	noUsableAnswer,
	noUsableText,
	refusedUnwritten,
	saidAt,
	unknownWrite,
} from './replyset-outcome.js';
import type { Begun, ReplySetSending } from './replyset-sending.js';
import { clockOf } from './replyset-words.js';

/** How many sets one page of the list reads. */
export const LIST_PAGE = 50;

/**
 * When an answer arrived, and how a time is said against the time it is read: every refusal V9 shows is dated by its
 * answer (F7k re-check 44, findings 295 and 296).
 */
export interface Dating {
	now: () => number;
	clock: Clock;
	/** `said`, `result`'s refusal, as what who gave its code said at `at`, by default now. */
	said: (result: CommandResult<unknown>, said: Explained, at?: number) => Explained;
	/** A failed read's refusal, or a success it cannot use (`ANSWER_UNUSABLE`), dated now (findings 303 and 309). */
	read: (result: CommandResult<unknown>) => Explained;
}

/** The dating of a view whose clock is `now`. */
export function datingBy(now: () => number): Dating {
	const clock: Clock = (at) => clockOf(at, now());
	const said = (result: CommandResult<unknown>, words: Explained, at = now()) =>
		saidAt(result, words, at, clock);
	// A read Loam got no usable answer to is said as such, whatever its code (finding 303).
	const read = (result: CommandResult<unknown>): Explained =>
		noUsableAnswer(result)
			? datedNotice(
					{ code: result.error?.code ?? 'ANSWER_UNUSABLE', offer: 'retry' },
					now(),
					clock,
					(when) => noUsableText(when, 'Try again')
				)
			: said(result, explainSet(result, 'read'));
	return { now, clock, said, read };
}

/**
 * `begun`, the read `result` answers, dated by when it went to Mail: later than it began for a read the element's gate
 * held while Mail was out of the page, so what it shows is never dated before it was read (#4338, finding 93).
 */
export function sentAt(begun: Begun, result: unknown): Begun {
	begun.time = dispatchedAt(result) ?? begun.time;
	return begun;
}

/**
 * A read of `replyset` (`mail-replyset-show`), begun in `sending`'s order of reads and dated by when it went (`sentAt`):
 * Mail's answer, and the set in it, or null when it has none V9 can use, a failed read (finding 217).
 */
export async function readSet(
	client: MailClient,
	sending: ReplySetSending,
	replyset: number
): Promise<{ begun: Begun; shown: CommandResult<unknown>; read: ReplySetData | null }> {
	const begun = sending.begin();
	const shown = await client.call<{ replyset: ReplySetData }>('mail-replyset-show', { replyset });
	return { begun: sentAt(begun, shown), shown, read: setIn(shown, replyset) };
}

/**
 * A page of the list from `cursor` (the first when null), the read `begun` dated by when it went (`sentAt`): its rows
 * and the cursor of the next, or its failure.
 */
export async function readPage(
	client: MailClient,
	cursor: string | null,
	dating: Dating,
	begun: Begun
): Promise<{ rows: ListedReplySet[]; next: string | null } | { failure: Explained }> {
	const input: Record<string, unknown> = { limit: LIST_PAGE };
	if (cursor !== null) input.cursor = cursor;
	const read = await client.call<unknown>('mail-replyset-list', input);
	sentAt(begun, read);
	if (!read.success) return { failure: dating.read(read) };
	const data = read.data;
	const next = isRecord(data) ? (data.nextCursor ?? null) : undefined;
	if (!isRecord(data) || !Array.isArray(data.replysets) || !data.replysets.every(usableRow))
		return { failure: dating.read(read) };
	if (next !== null && typeof next !== 'string') return { failure: dating.read(read) };
	return { rows: data.replysets, next };
}

/** Makes a set from a story or chosen messages, without questions (3.1): its id, or its failure. */
export async function makeSet(
	client: MailClient,
	from: { story: number } | { messages: number[]; account: number | null },
	dating: Dating
): Promise<{ replyset: number } | { failure: Explained }> {
	const input: Record<string, unknown> =
		'story' in from
			? { story: from.story }
			: {
					messages: from.messages,
					...(from.account !== null ? { account: from.account } : {}),
				};
	const made = await client.call<{ replyset: ReplySetData }>('mail-replyset-create', input);
	const at = dating.now();
	const id = made.success
		? (made.data as { replyset?: { id?: unknown } } | null)?.replyset?.id
		: undefined;
	if (whole(id)) return { replyset: id };
	// "Not done" only for a refusal given before anything was written; any other answer may follow a set made, so trying
	// again could make a second one: checked in Reply sets first (F7k re-check 45, finding 298).
	if (refusedUnwritten(made)) return { failure: dating.said(made, explainSet(made, 'change'), at) };
	return { failure: unknownWrite(made, at, dating.clock, MADE_UNKNOWN, 'replysets') };
}

/** What a create of unknown outcome says to do before trying again (finding 298). */
export const MADE_UNKNOWN =
	'The reply set may have been made. Check Reply sets before trying again';

/** Runs `run` once after `ms`, never keeping a process alive for it. */
export function laterBy(ms: number, run: () => void): void {
	const timer = setTimeout(run, ms) as unknown as { unref?: () => void };
	timer.unref?.();
}
