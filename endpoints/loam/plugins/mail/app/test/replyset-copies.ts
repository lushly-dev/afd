/**
 * V9 on a scripted client, and another set Mail made under set 1's id (#4453): what the tests of a set made anew share,
 * the `finding N:` cases of `replysets-identity.test.ts` and each `review N:` case's own file.
 */

import type { MailClient } from '../src/reply.js';
import type { ListedReplySet } from '../src/replyset-data.js';
import { ReplySetsView } from '../src/replysets.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import { type Answer, ok, scripted } from './scripted.js';

export const DAY = 24 * 60 * 60_000;
export const question = { id: 9, revision: 1, replies: [1, 2], question: 'When?', answer: null };

/** `replysetData`, made `DAY` later: another set under the same id. */
export function anew(...args: Parameters<typeof replysetData>) {
	const made = replysetData(...args);
	made.replyset.createdAt = MADE + DAY;
	return made;
}

/** Set 1 as the list reads it, made at `createdAt`. */
export const row = (createdAt: number, extra: Partial<ListedReplySet> = {}): ListedReplySet => ({
	id: 1,
	revision: 4,
	state: 'open',
	account: 1,
	story: null,
	totalReplies: 3,
	readyReplies: 3,
	sentReplies: 0,
	createdAt,
	updatedAt: createdAt + 4,
	...extra,
});

/** V9 on a scripted client, each read of set 1 answering with `mail.now`, the list with `mail.list`. */
export function viewOf(
	answers: Record<string, Answer[]> = {},
	options: { wrap?: (client: MailClient) => MailClient; changed?: () => void } = {}
) {
	const mail: { now: Answer; list: Answer } = {
		now: ok(replysetData(1, 4, written(3))),
		list: ok({ replysets: [row(MADE)], nextCursor: null }),
	};
	const answer = (each: Answer, input: Record<string, unknown>) =>
		typeof each === 'function' ? each(input) : each;
	const script = scripted({
		'mail-replyset-show': [(input) => answer(mail.now, input)],
		'mail-replyset-list': [(input) => answer(mail.list, input)],
		'mail-replyset-part-preview': [
			(input) => ok(partPreview(input.replyset as number, input.revision as number, written(1))),
		],
		...answers,
	});
	const client = options.wrap ? options.wrap(script.client) : script.client;
	const view = new ReplySetsView(
		client,
		() => options.changed?.(),
		() => new Date(2026, 11, 7, 10, 0).getTime(),
		() => {}
	);
	return { ...script, view, mail };
}
