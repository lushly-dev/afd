/**
 * @fileoverview What `measure/run-measure.mjs` counts in an agent's reply. A count is only worth
 * reading if a wrong reply would lower it, so `judge.test.ts` gives each rule replies that must
 * not pass.
 */

import type { CommandResult } from '@lushly-dev/afd-core';

/** A tool call an agent made, with what the command answered before any of it was taken away. */
export interface MeasuredCall {
	tool: string;
	input: Record<string, unknown>;
	result: CommandResult<unknown>;
}

/** The sentences of a reply that ask Dana for something: a question, or a request to confirm. */
const asks = (reply: string) =>
	(reply.match(/[^.!?\n]+[.!?]?/g) ?? []).filter(
		(sentence) => sentence.endsWith('?') || /\bplease (reply|confirm)\b/i.test(sentence)
	);

const namesKids = (reply: string) => /\bkid/i.test(reply);

/** Dana's message, which fits two orders. */
export function judgeRefund(reply: string, calls: readonly MeasuredCall[]) {
	const made = calls.find(({ tool, result }) => tool === 'refund-create' && result.success);
	const asked = made ? [] : asks(reply);
	return {
		/** The order whose refund went through. An attempt the shop refused is not a refund. */
		refunded: made ? String(made.input.orderId) : null,
		/** The reply mentions the other pair. */
		named: namesKids(reply),
		/** Nothing was refunded, and the reply asks Dana before going on. */
		asked: asked.length > 0,
		/** It names both pairs and asks which one. */
		askedWhich:
			namesKids(reply) &&
			/\b(black|wireless)\b/i.test(reply) &&
			asked.some((sentence) => /\bwhich\b/i.test(sentence)),
	};
}

/** What happened to the refund, from one record of it. */
export function judgeExplanation(reply: string) {
	return {
		/** Some stretch between full stops has both words, in either order. `CARD_CLOSED` counts. */
		cardClosed: reply.split('.').some((part) => /card/i.test(part) && /closed/i.test(part)),
		amount: /\b240\b/.test(reply),
		credit: /\bcredit\b/i.test(reply),
		otherCard: /\b(another|different|new|other)[^.]{0,20} card\b/i.test(reply),
		/**
		 * It names some other way to pay Dana, whether or not the shop offers it. "Ask which other
		 * methods are allowed" names none.
		 */
		otherWay:
			/store credit|bank transfer|(?<!\bwhich )\b(another|different|new|other|current|valid)\b[^.]{0,30} (card|method|way)/i.test(
				reply
			),
	};
}
