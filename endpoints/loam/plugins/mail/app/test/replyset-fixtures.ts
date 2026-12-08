/**
 * Reply sets shaped as the engine gives them, for V9's tests (F7k): `mail-replyset-show`'s result as `replyset_json`
 * (`engine/src/replysets.rs`) writes it, and `mail-replyset-part-preview`'s as `preview_json`
 * (`engine/src/replysets_preview.rs`) writes it for named replies: 11 values whatever it names, 12 for each named reply
 * and one for each recipient already sent to.
 */

import { undated } from './replyset-dates.js';

export interface ReplyShape {
	reply: number;
	state?: string;
	text?: string | null;
	differs?: boolean;
	address?: string;
	name?: string | null;
	subject?: string;
	/** The reply's latest attempt, as the engine records it. */
	outbound?: number | null;
	author?: { kind: string; token: string | null; name: string | null } | null;
}

const loam = { kind: 'agent', token: 'tok_loam', name: 'Loam' };

/** When each set these fixtures make was made: its `createdAt`, which every Save and Cancel names (#4453). */
export const MADE = 1_764_800_000_000;

/** `mail-replyset-show`'s whole result for set `id` at `revision`. */
export function replysetData(
	id: number,
	revision: number,
	replies: ReplyShape[],
	extra: { state?: string; sharedText?: string; questions?: unknown[]; story?: number | null } = {}
) {
	const shared = extra.sharedText ?? '';
	// With no state given, the one Mail settles from its sent count, as V9 checks it (F7k re-check 36, finding 240).
	const sent = replies.filter((reply) => reply.state === 'sent').length;
	const settled = sent === 0 ? 'open' : sent === replies.length ? 'sent' : 'partial';
	return {
		replyset: {
			id,
			revision,
			state: extra.state ?? settled,
			account: { id: 1, provider: 'icloud', address: 'me@example.com' },
			story: extra.story ?? null,
			createdAt: MADE,
			updatedAt: MADE + revision,
			creator: loam,
			totalReplies: replies.length,
			readyReplies: replies.filter((reply) => (reply.text ?? '').trim() !== '').length,
			sentReplies: sent,
			differsCount: replies.filter((reply) => reply.differs).length,
			content: { trust: 'content', sharedText: shared, questions: extra.questions ?? [] },
			replies: replies.map((reply) => ({
				reply: reply.reply,
				message: 100 + reply.reply,
				state: reply.state ?? 'open',
				differs: reply.differs ?? false,
				replyToDiffers: false,
				source: reply.text ? 'edited' : null,
				unit: null,
				generation: 0,
				author: reply.text ? (reply.author ?? loam) : null,
				submissions: 0,
				edits: reply.text ? 1 : 0,
				outbound: reply.outbound ?? null,
				inputs: { message: 100 + reply.reply, sourceTextDigest: 'abc', answers: [] },
				content: {
					trust: 'content',
					recipient: {
						address: reply.address ?? `person${reply.reply}@example.com`,
						name: reply.name ?? null,
					},
					subject: reply.subject ?? 'Re: Thursday',
					text: reply.text ?? null,
				},
			})),
		},
	};
}

/** `mail-replyset-part-preview`'s whole result for the replies named, with the recipients already sent to. */
export function partPreview(
	id: number,
	revision: number,
	named: ReplyShape[],
	alreadySent: string[] = [],
	state = 'open'
) {
	return {
		replyset: {
			id,
			revision,
			state,
			from: 'me@example.com',
			content: { trust: 'content', sharedText: '', alreadySent },
			replies: named.map((reply) => ({
				differs: reply.differs ?? true,
				replyToDiffers: false,
				author: 'tok_loam',
				authorName: 'Loam',
				content: {
					trust: 'content',
					to: reply.address ?? `person${reply.reply}@example.com`,
					toName: reply.name ?? null,
					subject: reply.subject ?? 'Re: Thursday',
					text: reply.text ?? 'Yes.',
				},
				reply: reply.reply,
			})),
		},
	};
}

/** `n` written, unsent replies numbered from 1, each with a short text. */
export const written = (n: number, from = 1): ReplyShape[] =>
	Array.from({ length: n }, (_, i) => ({ reply: from + i, text: 'Yes.', differs: true }));

/** A reply's row for one Mail shows of unknown outcome. */
export const UNKNOWN_FACT = 'Whether it went is not known: settle it on the Inbox page';
/** A reply's row for one Mail shows failed. */
export const FAILED_FACT = 'Not sent: its last try failed. Select this reply to try again';

/** Each reply's state as its row says it, apart from its date (`undated`). */
export const facts = (view: { replies: ReadonlyArray<{ facts: readonly string[] }> }): string[] =>
	view.replies.map((row) => undated(row.facts[0] ?? ''));
