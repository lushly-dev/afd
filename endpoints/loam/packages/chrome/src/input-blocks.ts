/**
 * @fileoverview The words of a question (`preview-words.ts`) in small blocks, so a browser lays out only a few at a time
 * (phase 4 specification, 7.2, #6491): an app chooses how long an input is, and WebKit takes seconds over a few thousand
 * changes of direction in one text. The blocks only cut the words up. Put together again they are the words exactly.
 */

/**
 * What `preview-words.ts` knows of letters. It is given and not imported: a file that imports one that did not load stays
 * unloadable in WebKit until the page is loaded again.
 */
type Letters = Pick<
	typeof import('./preview-words.js'),
	'JOINS_LAST' | 'JOINS_NEXT' | 'RIGHT_TO_LEFT' | 'VIRAMA'
>;

/** Text of a block; or text that stands in one direction by itself, since what gave it that direction is in another. */
export type Piece = string | { dir: 'ltr' | 'rtl'; pieces: Piece[] };

export interface Block {
	text: string;
	/** The same text, as it is shown. */
	pieces: Piece[];
	/** Whether it starts inside a line, which the block before it began. */
	continued: boolean;
}

/**
 * What a block may cost a browser to lay out, and the most blocks in a part (#6491). A UTF-16 unit costs 1, a change of
 * direction 32 and a mark on a letter 12, as WebKit and Firefox take their time over them: so a block holds 2,048 units
 * of a plain message, and about 60 of `אa` over and over, of which one text of 8,000 held WebKit up for 7 seconds. In a
 * word written right to left, each unit past the 64th costs 8: Chromium takes 27 ms over 2,048 of them with no space.
 */
const COST = 2048;
const TURN = 32;
const MARK = 12;
const WORD = 64;
const LONG_WORD = 8;
export const BLOCKS_A_PART = 24;

/** How many units of `text` a block may hold. */
function reach(text: string, { RIGHT_TO_LEFT }: Letters): number {
	let cost = 0;
	let side = '';
	let word = 0;
	let at = 0;
	for (const char of text) {
		if (char < '\u0300') {
			// Most of a message is Latin, which costs nothing more, and is counted with no lookup.
			if (side !== 'ltr' && /[\p{L}\p{N}]/u.test(char)) {
				if (side) cost += TURN;
				side = 'ltr';
			}
			word = 0;
			if (++cost > COST) break;
			at++;
			continue;
		}
		word = RIGHT_TO_LEFT.test(char) ? word + 1 : 0;
		cost += word > WORD ? LONG_WORD : char.length;
		if (/\p{M}/u.test(char)) cost += MARK;
		else if (/[\u2066-\u2069]/.test(char)) {
			cost += TURN;
			side = '';
		} else if (char !== '\u200B') {
			// Any other character counts as one with a direction: a symbol can have one too, and to count too many only makes
			// a block shorter. A number runs from left to right in a text written right to left too.
			const now = word && !/\p{N}/u.test(char) ? 'rtl' : 'ltr';
			if (side && side !== now) cost += TURN;
			side = now;
		}
		if (cost > COST) break;
		at += char.length;
	}
	return at;
}

/** What stands for one character, as JSON or the shell writes it, and is never cut. The longest has 10 units. */
const ESCAPE = /\\(?:u\{\w+\}|u\w{4}|[\s\S])/g;
const LONGEST_ESCAPE = 10;

/** How many characters a cut goes back for a better place, in a text with no space. */
const TRIES = 32;

const characters = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Whether a cut at `at` parts letters that join, or leaves one of the shell's marks alone on a line. */
function joined(text: string, at: number, { JOINS_LAST, JOINS_NEXT, VIRAMA }: Letters): boolean {
	const before = text.slice(Math.max(0, at - 5), at);
	const after = text.slice(at, at + 2);
	return (
		/[\u2066\u2068]$/.test(before) ||
		/^[\u2069\u200B]/.test(after) ||
		VIRAMA.test(before.replace(/\u200D$/, '')) ||
		(JOINS_NEXT.test(before) && JOINS_LAST.test(after))
	);
}

/**
 * Where the block that starts at `from` ends. One that goes on inside a line ends with it, so that no field after it looks
 * like more of its value. Else after a line, else a space, else a character that joins nothing after it,
 * else any whole character. One character may be longer than a block, so that one is cut between two code points. An
 * escape is never cut.
 */
function endOf(words: string, from: number, letters: Letters): number {
	const most = reach(words.slice(from, from + COST + 1), letters);
	// No more than it needs, since a block may be a small piece of a long text.
	const text = words.slice(from, from + most + LONGEST_ESCAPE);
	const inside = from > 0 && words[from - 1] !== '\n';
	const ends = inside ? text.indexOf('\n') : -1;
	if (ends >= 0 && ends < most) return from + ends + 1;
	if (words.length - from <= most) return words.length;
	const line = text.lastIndexOf('\n', most - 1);
	if (line >= 0) return from + line + 1;

	const inEscape = new Set<number>();
	for (const { 0: shown, index } of text.matchAll(ESCAPE))
		for (let at = 1; at < shown.length; at++) inEscape.add(index + at);
	const clusters = characters.segment(text);
	const whole = (at: number) => !inEscape.has(at) && clusters.containing(at)?.index === at;

	const space = 1 + Math.max(text.lastIndexOf(' ', most - 1), text.lastIndexOf('\u200B', most - 1));
	if (space > most / 2 && whole(space)) return from + space;

	let best = 0;
	for (let at = most, tries = 0; at > 0 && tries < TRIES; at--, tries++) {
		at = clusters.containing(at)?.index ?? 0;
		if (at === 0) break;
		if (inEscape.has(at)) continue;
		best ||= at;
		if (!joined(text, at, letters)) return from + at;
	}
	if (best) return from + best;
	let at = most;
	while (inEscape.has(at) || /^[\uDC00-\uDFFF]/.test(text.slice(at, at + 1))) at--;
	return from + at;
}

/**
 * What gives a text its direction (Unicode's classes L, R and AL), or ends the search: a letter, a mark that stands beside
 * one, a digit that is not Europe's or Arabic's, half of a flag, a letter in a circle or brackets, and the punctuation of scripts
 * written right to left, or of India's and those beside them. A symbol of another kind may be missing: then only a value that starts with it, and is
 * cut, may go on in the other direction.
 */
const STRONG =
	/\u2066[^\u2069]*\u2069|\u2069|[\p{L}\p{Nl}\p{Mc}\p{Regional_Indicator}[\p{Nd}--[0-9\u0660-\u0669\u06F0-\u06F9\uFF10-\uFF19\u{1D7CE}-\u{1D7FF}]]\u05BE\u05C0\u05C3\u05C6\u05F3\u05F4\u0608\u060B\u060D\u061B-\u061F\u066D\u06D4\u06FD\u06FE\u0700-\u070D\u0830-\u083E\u085E\uFDFC\u249C-\u24E9\u3200-\u321C\u3220-\u324F\u3260-\u327B\u327F-\u32B0[[[\u0900-\u1368\u17D4-\u17DA]&&[\p{Po}\p{So}\p{No}]]--[\u0BF3-\u0BFA\u0C78-\u0C7E]]]/gv;

/** The direction of the text between U+2068 and U+2069 that starts at `from`, as its first {@link STRONG} character has it. */
function directionAt(words: string, from: number, { RIGHT_TO_LEFT }: Letters): 'ltr' | 'rtl' {
	STRONG.lastIndex = from;
	for (let found = STRONG.exec(words); found; found = STRONG.exec(words)) {
		if (found[0].startsWith('\u2066')) continue;
		return RIGHT_TO_LEFT.test(found[0]) ? 'rtl' : 'ltr';
	}
	return 'ltr';
}

/** `words`, as {@link inputWords} or {@link previewWords} give them, in blocks, each cut when it is asked for. */
export function* blocksOf(words: string, letters: Letters): Generator<Block, void> {
	/** The direction of the text by itself that is open where a block starts, and whether an escape in it is open too. */
	let open: 'ltr' | 'rtl' | undefined;
	let escaped = false;
	let from = 0;
	do {
		const to = endOf(words, from, letters);
		const text = words.slice(from, to);
		const was = { open, escaped };
		// Where the escape and the text that were open at the start end, and where one opens that this block doesn't end.
		let escapeEnd = 0;
		let openEnd = 0;
		let opens = 0;
		for (const { 0: mark, index } of text.matchAll(/[\u2066\u2068\u2069]/g)) {
			if (mark === '\u2068') opens = index + 1;
			else if (mark === '\u2066') escaped = true;
			else if (escaped) {
				escaped = false;
				if (was.escaped) escapeEnd ||= index + 1;
			} else {
				if (was.open && !opens) openEnd = index + 1;
				open = undefined;
				opens = -1;
			}
			if (mark === '\u2068') open = 'ltr';
		}
		if (opens > 0) open = directionAt(words, from + opens, letters);

		const pieces: Piece[] = [];
		let at = 0;
		if (was.open) {
			at = openEnd || text.length;
			const inside = was.escaped ? escapeEnd || at : 0;
			pieces.push({
				dir: was.open,
				pieces: inside
					? [{ dir: 'ltr', pieces: [text.slice(0, inside)] }, text.slice(inside, at)]
					: [text.slice(0, at)],
			});
		}
		if (opens > 0)
			pieces.push(text.slice(at, opens), {
				dir: open as 'ltr' | 'rtl',
				pieces: [text.slice(opens)],
			});
		else pieces.push(text.slice(at));
		yield { text, pieces, continued: from > 0 && words[from - 1] !== '\n' };
		from = to;
	} while (from < words.length);
}
