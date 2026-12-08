/**
 * @fileoverview What a reply set started in Search or a story is made from (step F7k, 3.1), apart from the element:
 * the messages chosen, all of one account, or else the story shown.
 */

import type { Chosen } from './changes.js';
import type { Explained } from './errors.js';

/** The most replies a set holds (`MOST_REPLIES` in the engine's `replysets.rs`). */
export const MOST_SET_REPLIES = 50;

/** What `mail-replyset-create` makes a set from. */
export type SetSource = { story: number } | { messages: number[]; account: number | null };

/** The source of a set from `chosen`, or else the story shown (`story`); why not, said; null with neither. */
export function setSource(
	chosen: readonly Chosen[],
	story: number | null
): SetSource | Explained | null {
	const picks = chosen.filter((pick) => pick.message !== undefined);
	if (picks.length === 0) return story === null ? null : { story };
	const accounts = new Set(picks.map((pick) => pick.account));
	if (accounts.size > 1 || accounts.has(null))
		return {
			code: 'SPANS_ACCOUNTS',
			text: 'A reply set answers from one account: choose messages of one account',
			offer: 'none',
		};
	if (picks.length > MOST_SET_REPLIES)
		return {
			code: 'TOO_MANY',
			text: `A reply set holds at most ${MOST_SET_REPLIES} replies: choose fewer messages`,
			offer: 'none',
		};
	return {
		messages: picks.map((pick) => pick.message as number),
		account: picks[0]?.account ?? null,
	};
}
