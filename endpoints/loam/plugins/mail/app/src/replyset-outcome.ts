/**
 * @fileoverview The words V9 says about a part send (the app's amendment, 5.3 and E2; step F7k). Delivery is never said
 * from a command's own result (the contract in `replyset-sending.ts`, 4): a result is a dated notice, "Mail reported at
 * 10:42: …" or "Mail refused at 10:42: …", with no count and no reply's outcome, while each reply's state and the set's
 * counts come from a read of Mail, dated by it.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { COULD_NOT, type Explained, explain } from './errors.js';
import { DETACHED } from './mail-gate.js';
import { whoGave } from './replyset-codes.js';
import type { Dating } from './replyset-reads.js';

export const UNKNOWN_TEXT =
	'Whether they went is not known. Check your sent mail, then settle it on the Inbox page; Mail never sends them again by itself';
/** A send whose question waits in Loam, the shell's or the inbox's (the contract, 5): nothing is locked meanwhile. */
export const WAITING_TEXT =
	'A send is waiting for your answer in Loam. It goes only if this set hasn’t changed';
/** Said beside Save while a question waits: a save raises the revision the question was asked at. */
export const SAVE_CANCELS = 'Saving now cancels the send waiting for your answer in Loam';
/**
 * Said beside Save while Loam has not yet said which of its questions V9's app raised still wait, as after a reload
 * (#4358): a Save then may cancel one, so the person is told before, never after.
 */
export const SAVE_MAY_CANCEL =
	'Loam hasn’t said yet whether a send of this set waits for your answer. Saving now cancels one that does';
/** A command Loam got no usable answer to at `clock` (the contract, 4 and 6; finding 303). */
export const lostText = (clock: string): string =>
	`Loam didn’t get a usable answer from Mail at ${clock}. Check again to see the set`;

/** A time said as the person reads it: `clockOf(at, now)` with the time it is shown, so past midnight it has its date. */
export type Clock = (at: number) => string;

/**
 * A notice dated by `at`, when its answer arrived, whose words are said again each time it is read, against the time
 * then: shown first after midnight, or on the status tick past it, a time from yesterday has its date (F7k re-check 44,
 * finding 296).
 */
export function datedNotice(
	base: Omit<Explained, 'text'>,
	at: number,
	clock: Clock,
	words: (when: string) => string
): Explained {
	const notice = { ...base, at } as Explained;
	Object.defineProperty(notice, 'text', {
		enumerable: true,
		configurable: true,
		get: () => words(clock(at)),
	});
	return notice;
}

/** `said` without its words, to be dated. */
function baseOf(said: Explained): Omit<Explained, 'text'> {
	const { text: _text, at: _at, ...base } = said;
	return base;
}

/** Replies named in words: "reply 3", "replies 1 and 2", "replies 1, 2 and 3". */
export function repliesNamed(replies: readonly number[]): string {
	if (replies.length === 1) return `reply ${replies[0]}`;
	return `replies ${replies.slice(0, -1).join(', ')} and ${replies.at(-1)}`;
}

/** The replies `questions` name, in order. */
export const namedIn = (questions: ReadonlyArray<{ replies: readonly number[] }>): string =>
	repliesNamed([...new Set(questions.flatMap((each) => each.replies))].sort((a, b) => a - b));

/**
 * Said beside Save while the `waiting` questions V9 raised wait, naming their replies (findings 97 and 116); with none,
 * `SAVE_MAY_CANCEL` when the set `mayWait` hold one Loam has not yet listed (#4358).
 */
export function saveNoteFor(
	waiting: ReadonlyArray<{ replies: readonly number[] }>,
	mayWait = false
): string {
	if (waiting.length === 0) return mayWait ? SAVE_MAY_CANCEL : '';
	const sends = waiting.length > 1 ? 'the sends' : 'the send';
	return `${SAVE_CANCELS.replace('the send', sends)}, for ${namedIn(waiting)}`;
}

/** Cancel's own words, naming every reply the `waiting` questions it fences name (findings 97 and 116). */
export const cancelTextFor = (waiting: ReadonlyArray<{ replies: readonly number[] }>): string =>
	`Cancel the send${waiting.length > 1 ? 's' : ''} waiting for ${namedIn(waiting)}`;

/**
 * Whether a send's `SEND_OUTCOME_UNKNOWN` is the engine's refusal for an earlier attempt of unknown outcome, given before
 * anything is sent: it names that attempt alone (`details.outbound`), where a handover of unknown outcome by this send
 * names its reply and the count sent (finding 79).
 */
export function earlierUnknown(result: Pick<CommandResult<unknown>, 'error'>): boolean {
	if (result.error?.code !== 'SEND_OUTCOME_UNKNOWN') return false;
	const details = (result.error.details ?? {}) as { reply?: unknown; sent?: unknown };
	return typeof details.reply !== 'number' && typeof details.sent !== 'number';
}

/**
 * The refusals given for a part send only before any reply is handed over, so the send did not run (the contract, 4).
 * The engine's are returned before `SendReplySet::run` (`replysets_send.rs`) arms its in-flight guard and
 * `begin_replyset_reply_send` marks a reply `sending`, the store's coming from `begin_replyset_part_send` and
 * `ReplySetDetail::send_refusal` (`store/replysets_send.rs`), mapped to codes by `send_refusal` (`replysets.rs`). Loam's
 * own refusals come before the call runs at all. Every other failure, `STORE_FAILED` and the provider's (each possible
 * after deliveries) and any code not named here, says nothing of what went.
 */
const ZERO_DELIVERY: ReadonlySet<string> = new Set([
	'PERSON_REQUIRED', // `SendReplySet::run`, before the send begins
	'INVALID_INPUT', // the input's checks; the store's Sent, NothingToSend and NotUnsent
	'REPLYSET_NOT_FOUND', // the store's NotFound
	'WORK_RUNNING', // the store's Sending (already sending)
	'PREVIEW_CHANGED', // the store's Changed (revision moved) and Replaced (another set under the id, #4453)
	'REPLYSET_INCOMPLETE', // the store's Incomplete
	'RECIPIENT_CHANGED', // the store's RecipientChanged
	'ACCOUNT_NOT_FOUND', // the store's AccountNotFound
	'CALL_NOT_GRANTED', // Loam's gate, before the call runs
	'MOUNT_PREVIEW_CHANGED', // Loam's gate: the preview changed before the call ran
	'MOUNT_APPROVAL_UNAVAILABLE', // Loam's gate: the preview could not be shown, so nothing was asked
	'OVERLAY_MODAL_BUSY', // Loam's gate: the shell could not ask
	'RATE_LIMITED', // Loam's gate: too many questions raised
	'HUMAN_REQUIRED', // Loam's gate: no person to confirm
	'CONFIRMATION_DECLINED', // Loam: declined or withdrawn before the call ran
]);

/** Whether a failed part send's `result` is a refusal given before anything of it ran (the contract, 4). */
export function provesNoneSent(result: Pick<CommandResult<unknown>, 'success' | 'error'>): boolean {
	if (result.success) return false;
	// Refused for an earlier attempt of unknown outcome, before anything is sent (the store's Unknown).
	return earlierUnknown(result) || ZERO_DELIVERY.has(result.error?.code ?? '');
}

/**
 * The failures after which no usable answer reached V9 (F7k re-checks 46 to 48, findings 300, 303 and 310). That is one
 * of two things: no answer came back, or one came back that Loam could not take. A code does not always tell which, so
 * all are said alike, "Loam didn't get a usable answer from Mail", never "Mail didn't answer" nor "could not be read". A
 * success without the set is said so too (its set checked by the caller).
 * - `MOUNT_UNREACHABLE`: the kernel's `failureOf` (`kernel/src/apps/mounted.ts:255` to 260), for any rejection a
 *   transport gives without a code, an HTTP error answer among them, such as Mail's 413 for a body over its 1 MiB
 *   (`engine/src/serve.rs:41` and 401); `heldEnded` (`apps/mounted-release.ts:490`), a held call not answered in its 60
 *   seconds; the relay's when its fetch or its read of the instance's answer failed, or it could not complete the request
 *   (`host/src/relay/route.ts:490`, 509, 736 and 894).
 * - `MOUNT_TIMEOUT`: the deadline passed, before or after the call was sent (`mounted.ts:256`; `route.ts:490`, 509, 587,
 *   735, 797 and 824).
 * - `CALL_ABORTED`: the caller's own signal aborted the call (`mounted.ts:1087`).
 * - `MOUNT_RESULT_INVALID`: the kernel's `parseMountedResult` (`mounted.ts:309`), an answer that is no CommandResult;
 *   the relay's for an answer outside the protocol (`route.ts:515` and 741), one over its `relay_response_bytes`
 *   (`host/src/relay/answer.ts:269` to 270) among them, and a stream cut for its size or ended without its response
 *   (`route.ts:589` and 594).
 * - `MOUNT_NOT_AFD`: a mount-discovery failure before dispatch, so the call never reached Mail's command: a discovery
 *   meta-tool that failed or answered no successful CommandResult (`metaTool`, `mounted.ts:563` and 567).
 */
const NO_USABLE_ANSWER: ReadonlySet<string> = new Set([
	'MOUNT_UNREACHABLE',
	'MOUNT_TIMEOUT',
	'CALL_ABORTED',
	'MOUNT_RESULT_INVALID',
	'MOUNT_NOT_AFD',
]);

/**
 * Whether Loam got no usable answer from Mail to `result`'s call (finding 303): a success, whose set the caller checked
 * and found wanting, or one of `NO_USABLE_ANSWER`. Any other failure is said as what who gave its code said.
 */
export function noUsableAnswer(result: Pick<CommandResult<unknown>, 'success' | 'error'>): boolean {
	return result.success || NO_USABLE_ANSWER.has(result.error?.code ?? '');
}

/** What Loam says when it got no usable answer from Mail at `clock`, before `after` (finding 303). */
export const noUsableText = (clock: string, after: string): string =>
	`Loam didn’t get a usable answer from Mail at ${clock}. ${after}`;

/**
 * The refusals a create, Save or Cancel is given only before anything of it is written, so it is said as not done (F7k
 * re-check 45, finding 298). Mail's engine gives each before its store commits: `replysets.rs`'s input checks and
 * `source_refusal` (line 418), `stories.rs:1110` to 1125, and `store/replysets.rs`'s `create_replyset` and
 * `update_replyset`, whose refusals and fit checks (lines 1138 and 1160 to 1278) return before
 * `transaction.commit()` (1140 and 1280), so nothing is written; `STORE_IN_USE` and `STORE_NEWER` come from opening the store.
 * Loam's are given before the call reaches Mail: its grant and question gates, and the hosted relay's own refusals, of
 * which "nothing of a refused request reaches the instance" (`host/src/relay/refusals.ts`). The element's own gate refuses
 * a write begun out of the page before it reaches Loam (`mail-gate.ts`). Every other failure,
 * `STORE_FAILED` (a commit may have failed after its writes), `OUTPUT_BUDGET_EXCEEDED` (cut after it ran), the answer lost
 * on the way and any code not named here, says nothing of what was written.
 */
const NOT_WRITTEN: ReadonlySet<string> = new Set([
	DETACHED,
	'INVALID_INPUT',
	'ACCOUNT_NOT_FOUND',
	'MESSAGE_NOT_FOUND',
	'STORY_NOT_FOUND',
	'REPLYSET_NOT_FOUND',
	'REPLYSET_CHANGED',
	'WORK_RUNNING',
	'SEND_OUTCOME_UNKNOWN',
	'PREVIEW_TOO_LARGE',
	'STORE_IN_USE',
	'STORE_NEWER',
	'CALL_NOT_GRANTED',
	'MOUNT_PREVIEW_CHANGED',
	'MOUNT_APPROVAL_UNAVAILABLE',
	'OVERLAY_MODAL_BUSY',
	'RATE_LIMITED',
	'HUMAN_REQUIRED',
	'CONFIRMATION_DECLINED',
	'REQUEST_NOT_SAME_ORIGIN',
	'REQUEST_INVALID',
	'REQUEST_TOO_LARGE',
	'AGENT_CANNOT_SIGN_IN',
	'INSTANCE_UNKNOWN',
	'MOUNT_BATCH_REFUSED',
	'MOUNT_METHOD_REFUSED',
	'MOUNT_COMMAND_NOT_EXPOSED',
	'MOUNT_PROJECT_NOT_LISTED',
	'MOUNT_SPACE_PINNED',
	'WORKSPACE_NOT_MEMBER',
	'PROJECT_NOT_FOUND',
	'PROJECT_ARCHIVED',
	'MOUNT_SESSION_UNKNOWN',
	'MOUNT_LIMIT',
]);

/** Whether a failed write's `result` is a refusal given before anything of it was written (finding 298). */
export function refusedUnwritten(
	result: Pick<CommandResult<unknown>, 'success' | 'error'>
): boolean {
	return !result.success && NOT_WRITTEN.has(result.error?.code ?? '');
}

/**
 * Whether a change's `result` is no answer V9 can use: lost on the way, a success without its set, or any failure that
 * does not prove nothing was written. Each is said only as of unknown outcome (the contract, 6; findings 211 and 298).
 */
export function answerLost(
	result: Pick<CommandResult<unknown>, 'success' | 'data' | 'error'>
): boolean {
	if (result.success) return result.data === undefined || result.data === null;
	return !refusedUnwritten(result);
}

/** The draft refusals given before anything is written, beside those any write is given (`answerLost`). */
const DRAFT_UNWRITTEN: ReadonlySet<string> = new Set(['DRAFT_CHANGED', 'DRAFT_NOT_FOUND']);

/**
 * Whether a save's `result` leaves its outcome unknown: no usable answer, or a failure that does not prove nothing was
 * written (review pass 4, findings 26 and 27). V2 and V8 then say Mail may already have saved the writing, until it is
 * typed in again (#4338).
 */
export function outcomeUnknown(
	result: Pick<CommandResult<unknown>, 'success' | 'data' | 'error'>
): boolean {
	return answerLost(result) && !DRAFT_UNWRITTEN.has(result.error?.code ?? '');
}

/**
 * A write whose outcome is not known, at `at` (finding 298): no usable answer from Mail (303), or what who gave its
 * code said then, followed by `after`, what to do before trying again. In the info tone, never "Not
 * done", since it may have been done.
 */
export function unknownWrite(
	result: CommandResult<unknown>,
	at: number,
	clock: Clock,
	after: string,
	offer: Explained['offer'] = 'none'
): Explained {
	const code = result.error?.code ?? 'ANSWER_UNUSABLE';
	const said = result.success ? null : saidAt(result, explainSet(result, 'change'), at, clock);
	const none = noUsableAnswer(result);
	return datedNotice({ code, offer, tone: 'info' }, at, clock, (when) =>
		none ? noUsableText(when, after) : `${said?.text}. ${after}`
	);
}

/** A decline worded from the reason Loam gives: only the person's own is said to be theirs (finding 170). */
function declineWhy(reason: unknown): string {
	if (reason === 'withdrawn') return 'Loam withdrew it before you answered';
	if (reason === 'access') return 'access to it changed before it could run';
	return 'it was not run';
}

/**
 * Why a failure went, in the words of who gave it: the words `explain` has for its code, or else its own message, never
 * "Mail couldn't do that" for a code Mail's engine did not give (finding 286).
 */
export function failureWhy(result: Pick<CommandResult<unknown>, 'error'>, said: Explained): string {
	if (!unworded(result)) return said.text.replace(/[.\s]+$/, '');
	return messageOf(result) || 'it was not done';
}

/** Whether `explain` has no words of its own for `result`'s code, so says only "Mail couldn't do that". */
const unworded = (result: Pick<CommandResult<unknown>, 'error'>): boolean =>
	explain(result, 'change').text.startsWith(COULD_NOT);

/** A failure's own message, without its closing stop. */
const messageOf = (result: Pick<CommandResult<unknown>, 'error'>): string =>
	(result.error?.message ?? '').trim().replace(/[.\s]+$/, '');

/**
 * A refusal of a read, create, Save, Cancel or the preview, as what who gave its code said when its answer arrived, at
 * `at` (F7k re-checks 42 to 44, findings 286, 290 and 295): never a fact said undated, whose code is Mail's, Loam's or
 * neither's.
 */
export function saidAt(
	result: Pick<CommandResult<unknown>, 'error'>,
	said: Explained,
	at: number,
	clock: Clock
): Explained {
	const code = result.error?.code ?? '';
	const who = whoGave(code);
	const why = failureWhy(result, said);
	return datedNotice(baseOf(said), at, clock, (when) =>
		who === null
			? `The answer at ${when} was ${code}: ${why}`
			: `${who} said at ${when}: ${why} (${code})`
	);
}

/**
 * A part send's own result, said once and dated by its answer at `clock` (the contract, 4): never a count or a reply's
 * outcome. `reason` is what stays once a read of Mail after it settles the replies it named; null when nothing is left
 * to say then.
 */
export function resultNotice(
	result: CommandResult<unknown>,
	refusal: Explained,
	at: number,
	clock: Clock
): { notice: Explained; reason: Explained | null } {
	const code = result.error?.code ?? '';
	// Each said against the time it is read (finding 296).
	const said = (base: Omit<Explained, 'text'>, words: (when: string) => string) =>
		datedNotice({ ...base, tone: 'info' }, at, clock, words);
	if (result.success) {
		const notice = said(
			{ code: 'SEND_REPORTED', offer: 'none' },
			(when) => `Mail reported at ${when}: the send finished`
		);
		return { notice, reason: null };
	}
	// No usable answer from Mail: said so, never as what Mail reported (F7k re-checks 41 and 47, findings 273 and 303).
	if (noUsableAnswer(result))
		return {
			notice: said({ code, offer: 'none' }, lostText),
			reason: null,
		};
	// A decision on Loam's question, in Loam: dated by Loam's report, since within its decline window Loam answers a
	// send again with the earlier decline, asking nothing (`settings/confirmations.ts`); said at the person's own time
	// only when Loam gives it (F7k re-check 42, finding 285).
	if (code === 'CONFIRMATION_DECLINED' || code === 'CONFIRMATION_EXPIRED') {
		const details = (result.error?.details ?? {}) as { reason?: unknown; answeredAt?: unknown };
		const { reason } = details;
		const answered = typeof details.answeredAt === 'number' ? details.answeredAt : null;
		const words = (when: string) =>
			code === 'CONFIRMATION_EXPIRED'
				? `Loam reported at ${when} that its question expired before you answered it. Nothing was sent`
				: (reason === undefined || reason === 'person') && answered !== null
					? `You declined this send in Loam at ${clock(answered)}. Nothing was sent`
					: reason === undefined || reason === 'person'
						? `Loam reported at ${when} that ${reason === 'person' ? 'you declined this send' : 'this send was declined'}. Nothing was sent`
						: `Loam reported at ${when}: ${declineWhy(reason)} (${code}). Nothing was sent`;
		const declined = said({ ...baseOf(refusal), code }, words);
		return { notice: declined, reason: declined };
	}
	const why = failureWhy(result, refusal);
	// Said in the name of who gave the code: Mail's engine, Loam, or, for one known to neither, naming neither (286).
	const who = whoGave(code);
	const reason = said(baseOf(refusal), (when) =>
		who === null
			? `The send returned ${code} at ${when}: ${why}`
			: provesNoneSent(result)
				? `${who} refused at ${when}: ${why} (${code}). This send did not run`
				: `${who} reported at ${when}: ${why} (${code})`
	);
	return { notice: reason, reason };
}

/**
 * Whether `set` shows attempt `outbound` settled: the reply it was for now sent, failed or open, so words telling the
 * person to settle it no longer stand (finding 114). A read that does not show the attempt settles nothing.
 */
export function attemptSettled(
	set: { replies: ReadonlyArray<{ reply: number; state: string; outbound?: number | null }> },
	outbound: number | null | undefined,
	reply: number | null = null
): boolean {
	if (typeof outbound !== 'number') return false;
	// The attempt's reply, kept once known: a later attempt of it settles this one too (finding 122).
	const shown =
		reply !== null
			? set.replies.find((each) => each.reply === reply)
			: set.replies.find((each) => each.outbound === outbound);
	if (!shown) return false;
	if (typeof shown.outbound === 'number' && shown.outbound > outbound) return true;
	return shown.outbound === outbound && ['sent', 'failed', 'open'].includes(shown.state);
}

/** The reply `set` shows on attempt `outbound`, if it shows one. */
export function attemptReply(
	set: { replies: ReadonlyArray<{ reply: number; outbound?: number | null }> },
	outbound: number | null | undefined
): number | null {
	if (typeof outbound !== 'number') return null;
	return set.replies.find((each) => each.outbound === outbound)?.reply ?? null;
}

/** Why a send was refused for an earlier attempt of unknown outcome: that attempt and its reply, when read (79). */
export function earlierWords(outbound: number | null, reply: number | null): string {
	const which =
		reply === null ? 'an earlier send of this set' : `an earlier send of reply ${reply}`;
	const attempt = outbound === null ? '' : ` (attempt ${outbound})`;
	const it = reply === null ? 'it' : `reply ${reply}`;
	return `whether ${which}${attempt} went is not known. Check your sent mail for it, then settle ${it} on the Inbox page`;
}

/**
 * The person's words for a preview that failed (F7k finding 51): it is a read, so nothing went. A refusal for an earlier
 * attempt of unknown outcome names that attempt as why no new send can start; any other failure says the check could
 * not be read, and to try again.
 */
export function previewRefusal(result: CommandResult<unknown>, dating: Dating): Explained {
	const code = result.error?.code ?? '';
	// Each dated by its answer: what who gave the code said then, or the app's own words for a preview not read (295).
	if (code === 'SEND_OUTCOME_UNKNOWN') {
		const outbound = (result.error?.details as { outbound?: unknown } | undefined)?.outbound;
		const which =
			typeof outbound === 'number' ? `an earlier send (attempt ${outbound})` : 'an earlier send';
		return dating.said(result, {
			code,
			text: `No new send of this set can start: whether ${which} of it went is not known. Check your sent mail, then settle it on the Inbox page`,
			offer: 'outbound',
		});
	}
	const said = explainSet(result, 'send');
	if (!noUsableAnswer(result)) return dating.said(result, said);
	// Said of the preview alone: an earlier send of the same replies may still be unresolved (finding 134). No usable
	// answer from Mail is said as such, whatever its code, a success V9 cannot use included (findings 303 and 309).
	return unusablePreview(dating, dating.now(), code || 'ANSWER_UNUSABLE');
}

/** A preview with no usable answer, as of `at`: dated, with Check again its advice (findings 303 and 309). */
export function unusablePreview(dating: Dating, at: number, code = 'ANSWER_UNUSABLE'): Explained {
	return datedNotice({ code, offer: 'none' }, at, dating.clock, (when) =>
		noUsableText(when, 'Try checking again')
	);
}

/**
 * A send refused because the source messages of the replies it names (`details.replies`) no longer give the addresses
 * stored with them: which replies, and that they are made again elsewhere, since a set's recipients never change.
 */
function recipientChanged(result: Pick<CommandResult<unknown>, 'error'>): string {
	const named = (result.error?.details as { replies?: unknown } | undefined)?.replies;
	const ids = Array.isArray(named)
		? named.filter((id): id is number => typeof id === 'number')
		: [];
	if (ids.length < 2) {
		const one = ids.length === 1 ? `Reply ${ids[0]}` : 'A reply you chose';
		return `${one} is no longer addressed to its message's sender: leave it out here, and make it again in a new set`;
	}
	const which = repliesNamed(ids).replace('replies', 'Replies');
	return `${which} are no longer addressed to their messages' senders: leave them out here, and make them again in a new set`;
}

/** The person's words for a refusal of a reply set's read, change or send. */
export function explainSet(
	result: Pick<CommandResult<unknown>, 'error'>,
	doing: 'read' | 'change' | 'send'
): Explained {
	const code = result.error?.code ?? '';
	if (code === 'REPLYSET_INCOMPLETE')
		return {
			code,
			text: 'Some replies you chose have no text yet: write them here, or ask the copilot to write them',
			offer: 'copilot',
		};
	if (code === 'RECIPIENT_CHANGED') return { code, text: recipientChanged(result), offer: 'none' };
	if (code === 'PREVIEW_TOO_LARGE')
		return {
			code,
			text: 'These replies are too long to send as one: send fewer at a time',
			offer: 'shorten',
		};
	if (code === 'MOUNT_APPROVAL_UNAVAILABLE')
		return {
			code,
			text: "Loam can't show all of this to confirm it: send fewer at a time",
			offer: 'shorten',
		};
	if (code === 'SEND_OUTCOME_UNKNOWN') return { code, text: UNKNOWN_TEXT, offer: 'outbound' };
	const said = explain(result, doing);
	// A code with no words of its own is said in the name of who gave it, on every path of V9: the list, a set's read,
	// create, Save, Cancel, the preview and Send (F7k re-check 43, finding 290).
	const who = whoGave(code);
	if (who === 'Mail' || !unworded(result)) return said;
	const message = messageOf(result);
	const text =
		who === 'Loam'
			? `Loam couldn't do that${message ? `: ${message}` : ''}`
			: `The answer was ${code}${message ? `: ${message}` : ''}`;
	return { ...said, text };
}

/** Why a send was refused when another set has the id, as after a restore of Mail's data (#4453, finding 36). */
export const REPLACED_WHY =
	"another set now has this one's place, as after Mail's data was restored";

/** Why a preview was refused when another set has the id, said of the preview (#4453, finding 56). */
export const REPLACED_PREVIEW = `A${REPLACED_WHY.slice(1)}: check it, then choose what to send again`;

/**
 * A send's refusal in the person's words: for an earlier attempt of unknown outcome, it and its reply as `set` has it
 * (79); for another set under the id (`replaced`), that set (#4453, finding 36).
 */
export function sendRefusal(
	result: CommandResult<unknown>,
	attempt: number | null,
	set: Parameters<typeof attemptReply>[0] = { replies: [] },
	replaced = false
): Explained {
	if (replaced) return { ...explainSet(result, 'send'), text: REPLACED_WHY };
	if (!earlierUnknown(result)) return explainSet(result, 'send');
	const text = earlierWords(attempt, attemptReply(set, attempt));
	return { code: result.error?.code ?? '', text, offer: 'outbound' };
}
