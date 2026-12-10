/**
 * @fileoverview Mapping between Mail V9's reply set data/answers and `@lushly-dev/loam-sdk`'s
 * `loam-batch-review` contract (Mail step F9b, spec sections 4.1, 4.5 and 7).
 */

import type {
	BatchCeilingV1,
	BatchFieldV1,
	BatchItemStateV1,
	BatchItemV1,
	BatchNoticeV1,
	BatchOutcomeKindV1,
	BatchOutcomeV1,
	BatchPreviewV1,
	BatchV1,
	BatchVerbsV1,
	CommandResult,
} from '@lushly-dev/loam-sdk';
import { PART_HEAD_VALUES, PART_REPLY_VALUES, SENT_RECIPIENT_VALUES } from './ceiling.js';
import type { Explained } from './errors.js';
import type { MailClient } from './reply.js';
import { attemptOf, previewAnswer } from './replyset-answers.js';
import { previewAgrees, previewIn } from './replyset-checks.js';
import type { PartPreview, QuestionData, ReplyData, ReplySetData } from './replyset-data.js';
import { madeOn } from './replyset-drafts.js';
import { CHANGED_TEXT, UNREAD_BODY } from './replyset-notices.js';
import {
	attemptSettled,
	earlierUnknown,
	noUsableAnswer,
	resultNotice,
	sendRefusal,
	unusablePreview,
} from './replyset-outcome.js';
import type { Dating } from './replyset-reads.js';
import type { Ticket } from './replyset-result.js';
import { questionIn, type ReplySetSending } from './replyset-sending.js';
import { isWritten, writerWords } from './replyset-words.js';
import { bodyText, oneLine, who } from './text.js';

/** Mail's verbs for `loam-batch-review` (spec section 4.1). */
export const REPLYSET_VERBS: BatchVerbsV1 = Object.freeze({
	act: 'Send',
	done: 'Sent',
	item: 'reply',
	items: 'replies',
});

/** Mail's part preview ceiling hint for `loam-batch-review` (spec section 4.1). */
export const REPLYSET_CEILING: BatchCeilingV1 = Object.freeze({
	head: PART_HEAD_VALUES,
	perItem: PART_REPLY_VALUES,
	perDone: SENT_RECIPIENT_VALUES,
	entries: '/replyset/replies',
});

const REPLY_TO_WARNING =
	"The message it answers asks for replies at an address other than its sender's: check who it goes to";

function mapReplyState(state: string, text: string | null | undefined): BatchItemStateV1 {
	switch (state) {
		case 'sent':
			return 'done';
		case 'sending':
			return 'sending';
		case 'failed':
			return 'failed';
		case 'unknown':
			return 'unknown';
		default:
			return isWritten(text) ? 'ready' : 'unwritten';
	}
}

function unchoosableReason(state: BatchItemStateV1): string {
	switch (state) {
		case 'unwritten':
			return 'No text yet';
		case 'done':
			return 'Already sent';
		case 'sending':
			return 'Being sent';
		case 'unknown':
			return 'Outcome unknown: settle on the Inbox page';
		case 'failed':
			return 'No text yet';
		case 'ready':
			return '';
	}
}

function replyInputFacts(
	reply: ReplyData,
	questions: readonly QuestionData[]
): BatchFieldV1[] | undefined {
	const inputs = reply.inputs;
	if (!inputs) return undefined;
	const parts = [`message ${inputs.message ?? reply.message}`];
	for (const used of inputs.answers ?? []) {
		const now = questions.find((question) => question.id === used.question);
		parts.push(
			now && now.revision !== used.revision
				? `the answer to question ${used.question}, since changed`
				: `the answer to question ${used.question}`
		);
	}
	return [
		{
			key: 'inputs',
			label: 'Written from',
			text: parts.join(', '),
			lines: 'one',
			source: 'from mail',
		},
	];
}

/**
 * Converts Mail's newest accepted read of a reply set into a `BatchV1` for `loam-batch-review`
 * (spec section 4.1 and AC 10).
 */
export function toBatchV1(
	set: ReplySetData,
	stateOf: (reply: ReplyData) => string,
	readAt: number,
	listed: boolean
): BatchV1 {
	const shared: BatchFieldV1[] = [
		{
			key: 'from',
			label: 'From',
			text: set.account?.address
				? oneLine(set.account.address)
				: `Account ${set.account?.id ?? ''}`,
			lines: 'one',
			source: 'from mail',
		},
	];

	const questions = set.content.questions ?? [];
	for (const q of questions) {
		const qText = bodyText(q.question);
		const aText = q.answer ? bodyText(q.answer) : '';
		shared.push({
			key: `question-${q.id}`,
			label: `Question ${q.id}`,
			text: aText ? `${qText}\n${aText}` : qText,
			lines: 'body',
			source: q.answeredBy ? `answered by ${writerWords(q.answeredBy)}` : 'from mail',
		});
	}

	shared.push({
		key: 'sharedText',
		label: 'Your shared text',
		text: bodyText(set.content.sharedText ?? ''),
		lines: 'body',
		source: 'yours',
	});

	const items: BatchItemV1[] = set.replies.map((reply, index) => {
		const rawState = stateOf(reply);
		const state = mapReplyState(rawState, reply.content.text);
		const choosable = (state === 'ready' || state === 'failed') && isWritten(reply.content.text);
		const text = state === 'done' && listed ? UNREAD_BODY : bodyText(reply.content.text ?? '');
		const writer = reply.author ? writerWords(reply.author) : undefined;
		const facts = listed ? undefined : replyInputFacts(reply, questions);
		const item: BatchItemV1 = {
			id: reply.reply,
			order: index,
			title: {
				key: 'recipient',
				label: 'To',
				text: who(reply.content.recipient),
				lines: 'one',
				source: 'from mail',
			},
			state,
			choosable,
			...(choosable ? {} : { why: unchoosableReason(state) }),
			differs: reply.differs,
			fields: [
				{
					key: 'subject',
					label: 'Subject',
					text: oneLine(reply.content.subject ?? '') || 'No subject',
					lines: 'one',
					source: 'from mail',
				},
				{
					key: 'text',
					label: 'Reply text',
					text,
					lines: 'body',
					source: writer ?? 'from mail',
				},
			],
			compareTo: 'sharedText',
			...(writer !== undefined ? { writer } : {}),
			...(reply.replyToDiffers ? { warning: REPLY_TO_WARNING } : {}),
			...(facts ? { facts } : {}),
		};
		return item;
	});

	return {
		batch: String(set.id),
		copy: set.createdAt ?? 0,
		revision: set.revision,
		readAt,
		verbs: REPLYSET_VERBS,
		irreversible: true,
		shared,
		items,
		ceiling: REPLYSET_CEILING,
	};
}

/** Normalizes a `mail-replyset-part-preview` into `BatchPreviewV1['items']`. */
export function toBatchPreviewItems(preview: PartPreview): BatchFieldV1[][] {
	return preview.replyset.replies.map((reply) => [
		{
			key: 'to',
			label: 'To',
			text: who({ address: reply.content.to, name: reply.content.toName }),
			lines: 'one',
			source: 'from mail',
		},
		{
			key: 'subject',
			label: 'Subject',
			text: oneLine(reply.content.subject ?? '') || 'No subject',
			lines: 'one',
			source: 'from mail',
		},
		{
			key: 'text',
			label: 'Reply text',
			text: bodyText(reply.content.text ?? ''),
			lines: 'body',
			source: reply.authorName ? oneLine(reply.authorName) : 'from mail',
		},
	]);
}

function batchNoticeOf(source: Explained, tone: BatchNoticeV1['tone'], at: number): BatchNoticeV1 {
	const notice = { tone, at } as BatchNoticeV1;
	Object.defineProperty(notice, 'text', {
		enumerable: true,
		configurable: true,
		get: () => source.text,
	});
	return notice;
}

function noticeTone(kind: BatchOutcomeKindV1, explained?: Explained | null): BatchNoticeV1['tone'] {
	if (explained?.tone === 'info') return 'info';
	if (kind === 'unknown' || kind === 'lost' || kind === 'waiting' || kind === 'asking')
		return 'info';
	if (kind === 'busy' || kind === 'declined' || kind === 'changed') return 'warning';
	return 'danger';
}

/**
 * Classifies a `mail-replyset-part-send` result into a `BatchOutcomeV1` for `loam-batch-review`
 * (spec section 4.5).
 */
export function toBatchOutcome(params: {
	part: number;
	copy: string | number;
	ids: readonly (number | string)[];
	revision: number;
	at: number;
	result: CommandResult<unknown>;
	explained?: Explained | null;
	replaced?: boolean;
}): BatchOutcomeV1 {
	const { part, copy, ids, revision, at, result, explained, replaced = false } = params;
	const code = result.error?.code ?? '';
	const details = (result.error?.details ?? {}) as Record<string, unknown>;

	let kind: BatchOutcomeKindV1;
	let notification: string | undefined;
	let expiresAt: number | undefined;

	if (result.success) {
		kind = 'done';
	} else if (code === 'CONFIRMATION_PENDING') {
		if (typeof details.notification === 'string') {
			kind = 'waiting';
			notification = details.notification;
			if (typeof details.expiresAt === 'number') expiresAt = details.expiresAt;
		} else {
			kind = 'asking';
		}
	} else if (code === 'CONFIRMATION_DECLINED') {
		kind = 'declined';
		if (typeof details.expiresAt === 'number') expiresAt = details.expiresAt;
	} else if (
		code === 'OVERLAY_MODAL_BUSY' ||
		code === 'RATE_LIMITED' ||
		code === 'CONFIRMATION_EXPIRED'
	) {
		kind = 'busy';
	} else if (code === 'MOUNT_APPROVAL_UNAVAILABLE') {
		// Kernel ceiling refusal carries its measure (`values` and `bytes`) in `details` (BR7).
		kind =
			typeof details.values === 'number' && typeof details.bytes === 'number'
				? 'too-large'
				: 'changed';
	} else if (replaced) {
		kind = 'refused';
	} else if (code === 'PREVIEW_CHANGED' || code === 'MOUNT_PREVIEW_CHANGED') {
		kind = 'changed';
	} else if (code === 'SEND_OUTCOME_UNKNOWN') {
		kind = 'unknown';
	} else if (typeof details.sent === 'number' && typeof details.failedReply === 'number') {
		kind = 'partial';
	} else if (noUsableAnswer(result)) {
		kind = 'lost';
	} else {
		kind = 'refused';
	}

	const notice: BatchNoticeV1 | undefined =
		kind === 'done' || kind === 'too-large' || !explained
			? undefined
			: batchNoticeOf(explained, noticeTone(kind, explained), at);

	return {
		part,
		copy,
		ids: [...ids],
		revision,
		at,
		kind,
		...(notice !== undefined ? { notice } : {}),
		...(notification !== undefined ? { notification } : {}),
		...(expiresAt !== undefined ? { expiresAt } : {}),
	};
}

/**
 * Evaluates a `mail-replyset-part-preview` result against Mail's `previewIn` and `previewAgrees`
 * checks (F7k findings 239 and 250) and produces a `BatchPreviewV1` for `loam-batch-review`.
 */
export function evaluateBatchPreview(params: {
	read: CommandResult<PartPreview>;
	asked: { replyset: number; revision: number; replies: readonly number[] };
	part: number;
	ids: readonly (number | string)[];
	copy: string | number;
	replaced: boolean;
	latest: ReplySetData;
	listNewer: boolean;
	dating: Dating;
	at: number;
}): { preview: BatchPreviewV1; attempt: number | null; reread: boolean; changed: boolean } {
	const { read, asked, part, ids, copy, replaced, latest, listNewer, dating, at } = params;
	if (!read.success || !read.data) {
		const answer = previewAnswer(read, asked, dating, replaced);
		const attempt = answer.preview === null ? answer.attempt : null;
		const code = read.error?.code ?? '';
		const kind: 'changed' | 'refused' =
			!replaced && (code === 'PREVIEW_CHANGED' || code === 'MOUNT_PREVIEW_CHANGED')
				? 'changed'
				: 'refused';
		const source = answer.preview === null ? answer.ceiling : unusablePreview(dating, at);
		return {
			preview: {
				part,
				ids: [...ids],
				copy,
				refused: batchNoticeOf(source, kind === 'changed' ? 'warning' : 'danger', at),
				kind,
			},
			attempt,
			reread: true,
			changed: !replaced && kind === 'changed',
		};
	}

	const preview = previewIn(read.data, asked);
	if (!preview || listNewer || !previewAgrees(preview, latest)) {
		return {
			preview: {
				part,
				ids: [...ids],
				copy,
				refused: batchNoticeOf(unusablePreview(dating, at), 'warning', at),
				kind: 'changed',
			},
			attempt: null,
			reread: true,
			changed: false,
		};
	}

	return {
		preview: {
			part,
			ids: [...ids],
			copy,
			revision: preview.replyset.revision,
			readAt: at,
			raw: preview,
			items: toBatchPreviewItems(preview),
		},
		attempt: null,
		reread: false,
		changed: false,
	};
}

/** Replaces or appends a part preview in the list passed to `loam-batch-review`. */
export function upsertBatchPreview(
	list: readonly BatchPreviewV1[],
	next: BatchPreviewV1
): readonly BatchPreviewV1[] {
	return [...list.filter((each) => each.part !== next.part || each.copy !== next.copy), next];
}

/** Part request detail emitted by `loam-batch-review` (`batch-review-preview` / `batch-review-act`). */
export interface BatchPartDetail {
	readonly copy: string | number;
	readonly revision: number;
	readonly part: number;
	readonly ids: readonly (number | string)[];
}

/** Computes the `loam-batch-review` heading for a reply set. */
export function batchHeadingOf(set: ReplySetData | null): string {
	if (!set) return 'Review replies';
	const n = set.totalReplies;
	return `Review ${n} ${n === 1 ? 'reply' : 'replies'}`;
}

/** Computes `loam-batch-review`'s `blocked` reason (AC 10). */
export function batchBlockedOf(
	unsaved: boolean,
	earlier: boolean,
	earlierNote: string,
	state: string,
	acting = false
): string | null {
	if (acting) return 'Wait for the current action to finish';
	if (unsaved) return 'Save or discard your changes first';
	if (earlier) return earlierNote;
	if (state === 'unknown') return 'Settle the reply whose outcome is unknown first';
	return null;
}

/**
 * Holds `loam-batch-review`'s memoized `BatchV1`, `previews` and `outcomes` for one `ReplySetsView`.
 */
export class ReplySetBatchState {
	#cached: { set: ReplySetData; key: string; value: BatchV1 } | null = null;
	previews: readonly BatchPreviewV1[] = [];
	outcomes: readonly BatchOutcomeV1[] = [];

	/** Returns a memoized `BatchV1` for `set`, re-allocating only when its read or reply states change. */
	batchOf(
		set: ReplySetData | null,
		stateOf: (reply: ReplyData) => string,
		readAt: number,
		listed: boolean
	): BatchV1 | null {
		if (!set) return null;
		const states = set.replies.map((reply) => `${reply.reply}:${stateOf(reply)}`).join(',');
		const key = `${set.id}|${set.createdAt ?? ''}|${set.revision}|${readAt}|${listed ? 1 : 0}|${states}`;
		if (this.#cached?.set === set && this.#cached.key === key) return this.#cached.value;
		const value = toBatchV1(set, stateOf, readAt, listed);
		this.#cached = { set, key, value };
		return value;
	}

	recordPreview(next: BatchPreviewV1): void {
		this.previews = upsertBatchPreview(this.previews, next);
	}

	recordOutcome(next: BatchOutcomeV1): void {
		const idx = this.outcomes.findIndex(
			(each) => each.copy === next.copy && each.part === next.part
		);
		if (idx === -1) {
			this.outcomes = [...this.outcomes, next];
		} else {
			const updated = [...this.outcomes];
			updated[idx] = next;
			this.outcomes = updated;
		}
	}

	toCopy(copy: number | undefined): void {
		const target = copy ?? 0;
		this.outcomes = this.outcomes.filter((each) => each.copy === target);
		this.previews = this.previews.filter((each) => each.copy === target);
	}

	retireAttempt(): void {
		this.previews = this.previews.filter((each) => !('refused' in each));
		this.outcomes = this.outcomes.filter((each) => each.kind !== 'unknown');
	}

	clearForCopy(): void {
		this.previews = [];
		this.#cached = null;
	}

	forget(): void {
		this.previews = [];
		this.outcomes = [];
		this.#cached = null;
	}
}

/** Callbacks `runBatchPreview` and `runBatchAct` use to coordinate with `ReplySetsView`. */
export interface BatchHost {
	client: MailClient;
	sending: ReplySetSending;
	dating: Dating;
	batch: ReplySetBatchState;
	now: () => number;
	set: () => ReplySetData | null;
	ticket: () => Ticket;
	saidHere: (ticket: Ticket, made: number | undefined, exact: boolean) => boolean;
	attempted: (attempt: number, replyset: number, made: number | undefined) => void;
	changed: () => void;
	reread: (epoch: number, replyset: number, note: string) => Promise<boolean>;
	begin: (note: string, writes: number | null) => number;
	clearWrites: (action: number) => void;
	end: (action: number) => void;
	acting: () => boolean;
	isActing: (action: number) => boolean;
	followUp: (epoch: number) => void;
}

/** Handles `batch-review-preview` from `loam-batch-review` (F9b, spec 4.2 and 4.3). */
export async function runBatchPreview(host: BatchHost, detail: BatchPartDetail): Promise<void> {
	if (host.acting()) return;
	const set = host.set();
	if (!set) return;
	const ticket = host.ticket();
	const createdAt =
		typeof detail.copy === 'number' && set.createdAt !== undefined ? detail.copy : set.createdAt;
	const asked = { ...madeOn(set, createdAt, detail.revision), replies: detail.ids.map(Number) };
	const { at: begun } = host.sending.begin();
	const read = await host.client.call<PartPreview>('mail-replyset-part-preview', asked);
	const made = host.sending.copyIn(set.id, read, createdAt, begun);
	if (!host.saidHere(ticket, made, true)) return;
	const replaced = made !== createdAt;
	const at = host.now();
	const evald = evaluateBatchPreview({
		read,
		asked,
		part: detail.part,
		ids: detail.ids,
		copy: detail.copy,
		replaced,
		latest: host.sending.latest(set.id)?.data ?? set,
		listNewer: host.sending.listNewer(set.id),
		dating: host.dating,
		at,
	});
	if (evald.attempt !== null) {
		host.attempted(evald.attempt, set.id, made);
		const latest = host.sending.latest(set.id)?.data;
		if (latest && latest.createdAt === made && attemptSettled(latest, evald.attempt)) {
			host.batch.recordPreview({
				part: detail.part,
				ids: [...detail.ids],
				copy: detail.copy,
				refused: { text: CHANGED_TEXT, tone: 'warning', at },
				kind: 'changed',
			});
			host.changed();
			return;
		}
	}
	const deferAttemptPreview = evald.attempt !== null && evald.reread;
	if (!deferAttemptPreview) {
		host.batch.recordPreview(evald.preview);
		if (replaced && made !== undefined && 'refused' in evald.preview) {
			host.batch.recordOutcome({
				part: detail.part,
				copy: made,
				ids: [...detail.ids],
				revision: detail.revision,
				at,
				kind: 'refused',
				notice: evald.preview.refused,
			});
		}
		host.changed();
	}
	if (evald.reread) {
		await host.reread(ticket.epoch, set.id, evald.changed ? CHANGED_TEXT : '');
		if (deferAttemptPreview && evald.attempt !== null && host.saidHere(ticket, made, false)) {
			const latestAfter = host.sending.latest(set.id)?.data;
			if (
				latestAfter &&
				latestAfter.createdAt === made &&
				attemptSettled(latestAfter, evald.attempt)
			) {
				host.batch.recordPreview({
					part: detail.part,
					ids: [...detail.ids],
					copy: detail.copy,
					refused: { text: CHANGED_TEXT, tone: 'warning', at },
					kind: 'changed',
				});
			} else {
				host.batch.recordPreview(evald.preview);
				if (replaced && made !== undefined && 'refused' in evald.preview) {
					host.batch.recordOutcome({
						part: detail.part,
						copy: made,
						ids: [...detail.ids],
						revision: detail.revision,
						at,
						kind: 'refused',
						notice: evald.preview.refused,
					});
				}
			}
			host.changed();
		}
	}
}

/** Handles `batch-review-act` from `loam-batch-review` (F9b, spec 4.2, 4.4 and 4.5). */
export async function runBatchAct(
	host: BatchHost,
	detail: BatchPartDetail,
	askingText: string
): Promise<void> {
	if (host.acting()) return;
	const set = host.set();
	if (!set) return;
	const ticket = host.ticket();
	const replyset = set.id;
	const replies = detail.ids.map(Number);
	const createdAt =
		typeof detail.copy === 'number' && set.createdAt !== undefined ? detail.copy : set.createdAt;
	const action = host.begin(askingText, replyset);
	const begun = host.sending.begin().at;
	try {
		const result = await host.client.call<{ sent?: number; sentCopies?: number }>(
			'mail-replyset-part-send',
			{ ...madeOn(set, createdAt, detail.revision), replies }
		);
		host.clearWrites(action);
		host.followUp(ticket.epoch);
		const made = host.sending.copyIn(replyset, result, createdAt, begun);
		const at = host.now();
		const q = questionIn(result, { replyset, revision: detail.revision, createdAt, replies });
		if (q) host.sending.ask(q);
		if (!host.saidHere(ticket, made, false)) return;
		const attempt = earlierUnknown(result) ? attemptOf(result) : null;
		if (attempt !== null) host.attempted(attempt, replyset, made);
		const replaced = made !== createdAt;
		const latestBefore = host.sending.latest(replyset)?.data;
		const alreadySettled =
			attempt !== null &&
			!!latestBefore &&
			latestBefore.createdAt === made &&
			attemptSettled(latestBefore, attempt);
		const refusal = () =>
			sendRefusal(result, attempt, host.sending.latest(replyset)?.data, replaced);
		const said = resultNotice(result, refusal(), at, host.dating.clock);
		const outcomeCopy = made ?? detail.copy;
		const recordActOutcome = (outcome: BatchOutcomeV1): void => {
			if (replaced && made !== undefined && made !== detail.copy) {
				host.batch.recordOutcome({ ...outcome, copy: detail.copy });
			}
			host.batch.recordOutcome(outcome);
		};
		const deferAttemptOutcome = attempt !== null && !alreadySettled;
		if (!deferAttemptOutcome) {
			recordActOutcome(
				alreadySettled
					? {
							part: detail.part,
							copy: outcomeCopy,
							ids: [...detail.ids],
							revision: detail.revision,
							at,
							kind: 'changed',
						}
					: toBatchOutcome({
							part: detail.part,
							copy: outcomeCopy,
							ids: detail.ids,
							revision: detail.revision,
							at,
							result,
							explained: said.notice,
							replaced,
						})
			);
			host.end(action);
		}
		await host.reread(ticket.epoch, replyset, '');
		if (deferAttemptOutcome && host.saidHere(ticket, made, false)) {
			const latestAfter = host.sending.latest(replyset)?.data;
			if (latestAfter && latestAfter.createdAt === made && attemptSettled(latestAfter, attempt)) {
				recordActOutcome({
					part: detail.part,
					copy: outcomeCopy,
					ids: [...detail.ids],
					revision: detail.revision,
					at,
					kind: 'changed',
				});
			} else {
				const named = resultNotice(result, refusal(), at, host.dating.clock);
				recordActOutcome(
					toBatchOutcome({
						part: detail.part,
						copy: outcomeCopy,
						ids: detail.ids,
						revision: detail.revision,
						at,
						result,
						explained: named.notice,
						replaced,
					})
				);
			}
			if (!host.isActing(action)) host.changed();
		}
	} finally {
		if (host.isActing(action)) host.end(action);
	}
}
