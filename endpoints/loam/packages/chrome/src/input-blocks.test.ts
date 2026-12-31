/**
 * @fileoverview A question's words in blocks (#6491): together they are the words exactly, none is too long to lay out,
 * and no cut goes through what stands for one character. Where the pieces stand is `web/test/browser/input-words.test.ts`'s.
 */

import { describe, expect, it } from 'vitest';
import { type Block, blocksOf as each, type Piece } from './input-blocks.js';
import * as shell from './preview-words.js';

const { inputWords, previewWords } = shell;

const blocksOf = (words: string): Block[] => [...each(words, shell)];
const textOf = (piece: Piece): string =>
	typeof piece === 'string' ? piece : piece.pieces.map(textOf).join('');
const whole = (blocks: Block[]): string => blocks.map(({ text }) => text).join('');
/** The directions round the text at the start of a block. */
const round = ({ pieces: [first] }: Block): string[] => {
	const found: string[] = [];
	for (let piece = first; piece && typeof piece !== 'string'; piece = piece.pieces[0])
		found.push(piece.dir);
	return found;
};

/** Numbers from a seed, so a failure repeats. */
const random = (seed: number) => () => {
	seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
	return seed / 2 ** 32;
};

describe('blocksOf', () => {
	it('gives back exactly the words, each block small enough, however they are made', () => {
		const parts = [
			...[
				'a',
				'word ',
				' ',
				'א',
				'שלום ',
				'مرحبا',
				'1',
				'"',
				'\\',
				'\n',
				'\u202E',
				'\u200D',
				'\uD800',
			],
			...[
				'👨‍👩‍👧',
				'🏴󠁧󠁢󠁥󠁮󠁧󠁿',
				'क्ष',
				'क्‍ष',
				'e\u0301',
				'\u0301',
				'\u2068',
				'\u2069',
				', ',
				'\u{1F1E6}\u{1F1E8}',
			],
		];
		for (let seed = 1; seed <= 100; seed++) {
			const next = random(seed);
			const text = () => {
				const some = parts.filter(() => next() < 0.3);
				const length = Math.floor(next() ** 3 * 3000);
				return Array.from(
					{ length },
					() => some[Math.floor(next() * some.length)] ?? parts[Math.floor(next() * parts.length)]
				).join('');
			};
			const input = { [text().slice(0, 700)]: text(), list: [text(), 5, text()], last: text() };
			for (const words of [
				inputWords(input),
				previewWords({ command: 'x', digest: 'd', labels: 'per-part', data: input }).join('\n'),
			]) {
				const blocks = blocksOf(words);
				expect(whole(blocks) === words, `seed ${seed}`).toBe(true);
				let from = 0;
				for (const { text, pieces, continued } of blocks) {
					expect(pieces.map(textOf).join('') === text, `seed ${seed}`).toBe(true);
					expect(continued, `seed ${seed}`).toBe(from > 0 && words[from - 1] !== '\n');
					expect(text.length, `seed ${seed}`).toBeLessThanOrEqual(2048);
					// What costs a browser: changes of direction, at most 64 of them in a block.
					const turns = text.match(
						/[א-תب-ي][^א-תب-يa-z]*(?=[a-z])|[a-z][^א-תب-يa-z]*(?=[א-תب-ي])/g
					);
					expect(turns?.length ?? 0, `seed ${seed}`).toBeLessThanOrEqual(64);
					from += text.length;
					// One that goes on ends with its line, so no field after it looks like more of its value.
					if (continued) expect(text.slice(0, -1).includes('\n'), `seed ${seed}`).toBe(false);
					// Never between the halves of a character, nor in an escape.
					expect(/[\uD800-\uDBFF]$/.test(text), `seed ${seed}`).toBe(false);
					const [slashes = ''] = /\\*$/.exec(text) ?? [];
					expect(slashes.length % 2, `seed ${seed}`).toBe(0);
					const [, before = '', code] = /(\\+)(?:u\{\w*|u\w{0,3})$/.exec(text) ?? [];
					expect(code === undefined && before.length % 2, `seed ${seed}`).toBe(0);
				}
			}
		}
	});

	it('is one block for what is short, and starts a long line on its own', () => {
		expect(blocksOf('No input')).toEqual([
			{ text: 'No input', pieces: ['No input'], continued: false },
		]);
		expect(blocksOf('')).toHaveLength(1);
		const [first, second, third] = blocksOf(inputWords({ a: 1, long: 'word '.repeat(600), z: 2 }));
		expect(first?.text).toBe('a: 1\n');
		expect(second?.text.startsWith('long: "word ')).toBe(true);
		expect(second?.text.endsWith('word ')).toBe(true);
		expect([second?.continued, third?.continued]).toEqual([false, true]);
	});

	it('counts every change of direction, also where no letter makes it', () => {
		for (const text of ['אa', '؟a', 'א।', 'א🇦', 'אⓐ'])
			expect(blocksOf(inputWords({ text: text.repeat(4000) })).length, text).toBeGreaterThan(100);
	});

	it('keeps the direction of a text it cuts, also where a block holds none of its own', () => {
		const blocks = blocksOf(
			inputWords({ to: `א${'abc'.repeat(1600)}`, turned: `a${'ב'.repeat(3000)}` })
		);
		// What follows the first letter is Latin alone, and still stands in a text written right to left.
		expect(blocks.slice(0, 3).map(round)).toEqual([[], ['rtl'], ['rtl']]);
		expect(blocks.at(-1)?.continued && round(blocks.at(-1) as Block)).toEqual(['ltr']);
		// The rest of the line after such a text is outside it.
		const end = blocks.find(({ text }) => text.endsWith('"\n')) as Block;
		expect(end.pieces.at(-1)).toBe('"\n');
		// Its first strong character may be no letter.
		for (const [mark, dir] of [
			['؟', 'rtl'],
			['१', 'ltr'],
			['﷼', 'rtl'],
			['।', 'ltr'],
		] as const) {
			const other = dir === 'rtl' ? 'Ada שלום ' : 'שלום Ada ';
			const [, next] = blocksOf(inputWords({ to: `${mark} ${other.repeat(400)}` }));
			expect(round(next as Block), mark).toEqual([dir]);
		}
		// Escapes in it keep their own order where they are cut too, and don't decide its direction.
		const lines = blocksOf(inputWords({ to: `${'\n'.repeat(1500)}א` }));
		expect(round(lines[1] as Block)).toEqual(['rtl', 'ltr']);
	});

	it('keeps joined letters and whole characters together where it can', () => {
		const cuts = (text: string) =>
			blocksOf(inputWords({ text }))
				.slice(1)
				.map((block) => block.text);
		// Each family is 8 units, and a block's budget runs out inside one.
		for (const cut of cuts('👨‍👩‍👧'.repeat(900))) expect(cut.startsWith('👨‍👩‍👧')).toBe(true);
		for (const cut of cuts('क्षि'.repeat(900))) expect(cut.startsWith('क')).toBe(true);
		// Marks on an escape stay with it.
		for (const cut of cuts(`${'x'.repeat(29)}\n${'\u093E'.repeat(155)}${'Hello '.repeat(9)}`))
			expect(cut).not.toMatch(/^\p{M}/u);
		// `د` joins nothing after it, so a cut there changes no letter's shape.
		for (const cut of cuts('محمد'.repeat(900))) expect(cut.startsWith('محمد')).toBe(true);
		// A letter every one of which joins the next has no better place.
		expect(whole(blocksOf(inputWords({ t: 'ب'.repeat(3000) })))).toBe(
			`t: "\u2068${'ب'.repeat(3000)}\u2069"`
		);
	});

	it('keeps consonants that a joiner joins together, wherever the budget runs out', () => {
		for (let before = 0; before < 20; before++) {
			const words = inputWords({ x: `${'a'.repeat(before)}${'க்\u200Dஷ'.repeat(150)}` });
			for (const { text } of blocksOf(words).slice(1)) expect(text, `${before}`).toMatch(/^க/);
		}
	});
});
