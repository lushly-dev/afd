/**
 * @fileoverview One check for each kind of Mail answer V9 takes (step F7k, re-checks 33 and 34, findings 217 and 222 to
 * 225), each against the request it answers: a set's read (`mail-replyset-show`, for an open set or a read again after
 * an action), a row of the list (`mail-replyset-list`), a Save's or Cancel's answer (`mail-replyset-update`) and a part
 * preview (`mail-replyset-part-preview`). An answer that fails its check is never thrown and never taken: a read's is a
 * failed read, an action's a lost answer (the contract at the top of `replyset-sending.ts`, 8).
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import type { ListedReplySet, PartPreview, ReplySetData } from './replyset-data.js';
import type { Question } from './replyset-sending.js';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
export const whole = (value: unknown): value is number => Number.isSafeInteger(value);
const count = (value: unknown): value is number => whole(value) && value >= 0;
const absentOr = (value: unknown, check: (value: unknown) => boolean): boolean =>
	value === undefined || value === null || check(value);
const text = (value: unknown): boolean => absentOr(value, (each) => typeof each === 'string');
const arrayOf = (value: unknown, check: (each: unknown) => boolean): boolean =>
	Array.isArray(value) && value.every(check);

/**
 * Whether a reply's text is written as Mail counts `readyReplies`: anything but Rust's white space, which is Unicode's
 * (`char::is_whitespace`), so U+0085 is space and U+FEFF is not, unlike JavaScript's `trim`.
 */
const MAIL_SPACE = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/;
/** V9 says a reply written, chooses it and lets its Save go by this alone, as Mail does (F7k re-check 41, 274). */
export const written = (value: unknown): boolean =>
	typeof value === 'string' && !MAIL_SPACE.test(value);

/**
 * Whether a set in `state` may have `sent` of its `total` replies sent, as Mail's engine settles a set's state
 * (`settle.rs`, `replysets_send.rs`): `sent` only with every reply sent, `partial` with some but not all, `open` with
 * none; a set `sending` or of `unknown` outcome may have any (F7k re-check 35, finding 233).
 */
function stateFits(state: string, sent: number, total: number): boolean {
	if (state === 'sent') return total > 0 && sent === total;
	if (state === 'partial') return sent > 0 && sent < total;
	if (state === 'open') return sent === 0;
	return true;
}

/**
 * Mail's states, as its engine names them (`ReplySetState::as_str` and `ReplySendState::display_str` in
 * `store/replysets.rs`): any other is no answer V9 can use, a failed read (F7k re-check 37, finding 246).
 */
const SET_STATES: ReadonlySet<unknown> = new Set(['open', 'sending', 'partial', 'sent', 'unknown']);
const REPLY_STATES: ReadonlySet<unknown> = new Set([
	'open',
	'sending',
	'sent',
	'failed',
	'unknown',
]);

/** A set's or a row's ids, revision, state and counts, each count within the set's replies. */
function counted(value: Record<string, unknown>): boolean {
	const { totalReplies: total, readyReplies: ready, sentReplies: sent } = value;
	return (
		whole(value.id) &&
		whole(value.revision) &&
		SET_STATES.has(value.state) &&
		count(total) &&
		count(ready) &&
		count(sent) &&
		ready <= total &&
		sent <= total
	);
}

/** One answer a reply was written from: the question and its revision then. */
const usedAnswer = (value: unknown): boolean =>
	isRecord(value) && whole(value.question) && whole(value.revision);

/** One reply as the view walks it: its ids and state, one of Mail's, its recipient, subject and text, its writer and its inputs. */
function usableReply(value: unknown): boolean {
	if (!isRecord(value) || !whole(value.reply) || !REPLY_STATES.has(value.state)) return false;
	const { content, inputs } = value;
	return (
		absentOr(value.outbound, whole) &&
		absentOr(value.author, isRecord) &&
		isRecord(content) &&
		absentOr(content.recipient, isRecord) &&
		text(content.subject) &&
		text(content.text) &&
		absentOr(
			inputs,
			(each) => isRecord(each) && absentOr(each.answers, (all) => arrayOf(all, usedAnswer))
		)
	);
}

/** One question of a set, as the view walks it. */
const usableQuestion = (value: unknown): boolean =>
	isRecord(value) &&
	whole(value.id) &&
	whole(value.revision) &&
	text(value.question) &&
	text(value.answer) &&
	absentOr(value.replies, Array.isArray) &&
	absentOr(value.answeredBy, isRecord);

/**
 * Whether `value` is set `replyset` as V9 can show it: every collection the view walks of the shape it expects, and
 * its counts those of its replies (findings 217, 222 and 224).
 */
export function usableSet(value: unknown, replyset: number): value is ReplySetData {
	if (!isRecord(value) || !counted(value) || value.id !== replyset) return false;
	const { content, replies } = value;
	// The shared text is always Mail's text: Cancel submits it as it is, so none or another kind is no read (finding 230).
	if (!isRecord(content) || typeof content.sharedText !== 'string') return false;
	if (!absentOr(content.questions, (all) => arrayOf(all, usableQuestion))) return false;
	if (!absentOr(value.account, isRecord) || !absentOr(value.creator, isRecord)) return false;
	if (!arrayOf(replies, usableReply)) return false;
	const all = replies as ReplySetData['replies'];
	// Replies to show, each once: none, or one id twice, hides which reply went (F7k re-check 38, finding 249).
	if (all.length === 0 || new Set(all.map((reply) => reply.reply)).size !== all.length)
		return false;
	// Its state one its sent count allows, as Mail settles it, as for a list's row (F7k re-check 36, finding 240).
	if (!stateFits(value.state as string, value.sentReplies as number, all.length)) return false;
	return (
		value.totalReplies === all.length &&
		value.sentReplies === all.filter((reply) => reply.state === 'sent').length &&
		value.readyReplies === all.filter((reply) => written(reply.content.text)).length
	);
}

/**
 * Whether `value` is a row of the list V9 can show: its ids, revision, state and counts, each within the set (224), its
 * state one its sent count allows (233).
 */
export function usableRow(value: unknown): value is ListedReplySet {
	return (
		isRecord(value) &&
		counted(value) &&
		whole(value.account) &&
		stateFits(value.state as string, value.sentReplies as number, value.totalReplies as number)
	);
}

/**
 * The detail read's check: the set `result` carries, when it is set `replyset` as V9 can show it, its state one its
 * sent count allows and its replies some, each once, else null (findings 217, 218, 222, 224, 240 and 249).
 */
export function setIn(result: CommandResult<unknown>, replyset: number): ReplySetData | null {
	const set = result.success ? (result.data as { replyset?: unknown } | null)?.replyset : undefined;
	return usableSet(set, replyset) ? set : null;
}

/** A Save's or a Cancel's request, as `mail-replyset-update` takes it. */
export interface UpdateAsked {
	replyset: number;
	revision: number;
	/** The copy of the set it was asked on (#4453): a success carrying another is unusable. */
	createdAt?: unknown;
	sharedText?: unknown;
	answers?: unknown;
	reply?: unknown;
	text?: unknown;
}

/** Whether `set` holds what `asked` submitted: its shared text, each answer, and its reply's text (finding 231). */
function holds(set: ReplySetData, asked: UpdateAsked): boolean {
	if ('sharedText' in asked && set.content.sharedText !== asked.sharedText) return false;
	if (Array.isArray(asked.answers))
		for (const each of asked.answers as Array<{ question?: unknown; answer?: unknown }>) {
			const question = set.content.questions?.find((one) => one.id === each.question);
			if (question?.answer !== each.answer) return false;
		}
	if (asked.reply !== undefined) {
		const reply = set.replies.find((one) => one.reply === asked.reply);
		if (reply?.content.text !== asked.text) return false;
	}
	return true;
}

/**
 * The update's check: the set a Save's or Cancel's success carries, when it is the set asked for at exactly the
 * revision after the one asked at (Mail raises it once per change) and holds exactly what was submitted, else null, a
 * lost answer (findings 223 and 231).
 */
export function updatedIn(result: CommandResult<unknown>, asked: UpdateAsked): ReplySetData | null {
	const set = setIn(result, asked.replyset);
	if (typeof asked.createdAt === 'number' && set?.createdAt !== asked.createdAt) return null;
	return set && set.revision === asked.revision + 1 && holds(set, asked) ? set : null;
}

/**
 * One reply of a preview, as the view walks it, with what Loam will ask the person to confirm: a recipient's address and
 * a written body (finding 234).
 */
const previewReply = (value: unknown): boolean =>
	isRecord(value) &&
	whole(value.reply) &&
	isRecord(value.content) &&
	written(value.content.to) &&
	text(value.content.toName) &&
	text(value.content.subject) &&
	written(value.content.text);

/** Whether `a` and `b` name the same replies in the same order. */
export const sameReplies = (a: readonly number[], b: readonly number[]): boolean =>
	a.length === b.length && a.every((reply, index) => reply === b[index]);

/** Whether `a` and `b` hold the same addresses, each as many times, in any order. */
const sameList = (a: readonly string[], b: readonly string[]): boolean => {
	if (a.length !== b.length) return false;
	const left = [...a].sort();
	const right = [...b].sort();
	return left.every((each, at) => each === right[at]);
};

/**
 * Whether `preview` agrees with `set`, Mail's fresh read of it at the preview's revision: each reply it names is one of
 * the set's, with the same recipient's address, subject and body (F7k re-check 36, finding 239); it sends from the
 * set's account's address, and the recipients it says were sent to are exactly those of the replies the read shows
 * sent, repeated addresses included (re-check 38, finding 250; re-check 41, finding 276, #4451).
 */
export function previewAgrees(preview: PartPreview, set: ReplySetData): boolean {
	if (preview.replyset.id !== set.id || preview.replyset.revision !== set.revision) return false;
	const from = set.account?.address;
	if (!from || preview.replyset.from !== from) return false;
	const sentTo = set.replies
		.filter((reply) => reply.state === 'sent')
		.map((reply) => reply.content.recipient?.address ?? '');
	if (!sameList(preview.replyset.content.alreadySent ?? [], sentTo)) return false;
	return preview.replyset.replies.every((each) => {
		const reply = set.replies.find((one) => one.reply === each.reply);
		return (
			!!reply &&
			reply.content.recipient?.address === each.content.to &&
			(reply.content.subject ?? null) === (each.content.subject ?? null) &&
			reply.content.text === each.content.text
		);
	});
}

/**
 * The preview's check: the preview `data` carries, when it is of the set asked for at the revision asked at and names
 * exactly the replies chosen, else null (finding 225).
 */
export function previewIn(
	data: unknown,
	asked: { replyset: number; revision: number; replies: readonly number[] }
): PartPreview | null {
	const set = isRecord(data) ? data.replyset : undefined;
	if (!isRecord(set) || set.id !== asked.replyset || set.revision !== asked.revision) return null;
	if (typeof set.state !== 'string' || !isRecord(set.content)) return null;
	if (!absentOr(set.content.alreadySent, (all) => arrayOf(all, (each) => typeof each === 'string')))
		return null;
	if (!arrayOf(set.replies, previewReply)) return null;
	const named = (set.replies as Array<{ reply: number }>).map((each) => each.reply);
	const same =
		named.length === asked.replies.length &&
		new Set(named).size === named.length &&
		named.every((reply) => asked.replies.includes(reply));
	return same ? (data as PartPreview) : null;
}

/**
 * The part sends' questions in `confirmation-list`'s answer (#4358): each waiting confirmation of
 * `mail-replyset-part-send` whose input names a set, a revision and its replies, as V9 asked it. Anything else Loam
 * lists, another command's or one whose shape V9 cannot read, is left out; an answer V9 cannot read gives null.
 */
export function waitingIn(data: unknown): Question[] | null {
	if (!isRecord(data) || !Array.isArray(data.confirmations)) return null;
	const found: Question[] = [];
	for (const each of data.confirmations) {
		if (!isRecord(each) || each.command !== 'mail-replyset-part-send') continue;
		const input = each.input;
		if (typeof each.notification !== 'string' || !isRecord(input)) continue;
		if (!whole(input.replyset) || !whole(input.revision)) continue;
		if (!arrayOf(input.replies, whole)) continue;
		found.push({
			replyset: input.replyset,
			revision: input.revision,
			...(whole(input.createdAt) ? { createdAt: input.createdAt } : {}), // Its copy (#4453).
			replies: [...(input.replies as number[])],
			notification: each.notification,
			expiresAt: whole(each.expiresAt) ? each.expiresAt : null,
		});
	}
	return found;
}
