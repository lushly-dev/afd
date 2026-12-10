/**
 * What V9's dated facts claim, apart from when (the contract at the top of `replyset-sending.ts`, 1): each fact's date,
 * "· read started at 10:42" or "at 10:42", is left out, and a sent count is said as its number, so a test from before the dated
 * reads checks the claim itself. That each fact carries its read's date is checked once, in `replysets-dated.test.ts`.
 */

import { WAITING_TEXT } from '../src/replyset-outcome.js';

/** A time V9 says, `clockOf` in `replyset-words.ts`: the local time, with the date before it when not today. */
const CLOCK = String.raw`(?:[A-Z][a-z]{2} \d{1,2}, \d{4}, )?\d{1,2}:\d{2}(?:\s?[AP]M)?`;
const READ_STARTED = new RegExp(` · read started at ${CLOCK}`, 'g');
const AT = new RegExp(` at ${CLOCK}(?=[:.]| that |$)`, 'g');

/** `text` with each date left out, and "1 of 3 sent" said "1 sent". */
export function undated<T extends string | null | undefined>(text: T): T {
	if (typeof text !== 'string') return text;
	return text
		.replace(READ_STARTED, '')
		.replace(AT, '')
		.replace(/\b(\d+) of \d+ sent\b/g, '$1 sent') as T;
}

/** Each of `texts` undated. */
export const undatedAll = (texts: readonly string[]): string[] => texts.map(undated);

/** What a lost Save says to do, written out (findings 298 and 303). */
const SAVE_AFTER = 'Whether this was saved is not known. Saving again reports a conflict if it was';
/** A command Loam got no usable answer to, as `undated` says it: `lostText` in `replyset-outcome.ts` (finding 303). */
export const LOST = 'Loam didn’t get a usable answer from Mail. Check again to see the set';
/** Reply 1's Save Loam got no usable answer to, as `undated` says it, after the field it names (303 and 311). */
export const LOST_SAVE = `Reply 1: Loam didn’t get a usable answer from Mail. ${SAVE_AFTER}`;
/** A command Loam got no usable answer to, dated by a time V9 says (F7k re-check 47, findings 303 and 306). */
export const LOST_AT = new RegExp(
	String.raw`^Loam didn’t get a usable answer from Mail at ${CLOCK}\. Check again to see the set$`
);
/** Reply 1's Save Loam got no usable answer to, dated by a time V9 says (findings 303, 306 and 311). */
export const LOST_SAVE_AT = new RegExp(
	String.raw`^Reply 1: Loam didn’t get a usable answer from Mail at ${CLOCK}\. Whether this was saved is not known\. Saving again reports a conflict if it was$`
);

/** What a view says of delivery, apart from a reply's "Sent": each reply's state, its heading, outcome and list rows. */
interface Shown {
	mode: string;
	replies: ReadonlyArray<{ facts: readonly string[] }>;
	about: readonly string[];
	outcome: string;
	rows: ReadonlyArray<{ about: string }>;
}

const DATED = new RegExp(`(?: · read started at | at )${CLOCK}`);
const DELIVERY = /\b(?:sent|sending|send)\b/i;

/**
 * Each claim of delivery `view` makes without its read's date (the contract, 1): a reply's state but "Sent", the set's
 * count, each part of the outcome and each list row. Empty when every claim is dated.
 */
export function undatedClaims(view: Shown): string[] {
	const said = [
		...view.replies.map((reply) => reply.facts[0] ?? '').filter((fact) => fact !== 'Sent'),
		...(view.mode === 'set' ? view.about.slice(0, 1) : []),
		...view.outcome.replace(WAITING_TEXT, '').split('. ').filter(Boolean),
		...view.rows.map((row) => row.about),
	];
	return said.filter((text) => DELIVERY.test(text) && !DATED.test(text));
}
