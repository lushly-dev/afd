/**
 * A mounted command's preview as the shell shows it (phase 5 specification, 7.2): text only, the server's content parts
 * marked, bounded. What it does not prove: the surfaces that draw it (Chromium's confirmation and copilot files).
 */
import { describe, expect, it } from 'vitest';
import { isLong, listLines, previewWords, slotWords, visible } from './preview-words.js';

const draft = {
	draft: 'drf_1',
	revision: 1,
	account: 'me@example.com',
	content: { trust: 'content', recipients: ['ada@example.com'], body: '<b>Hi</b>' },
};

describe('previewWords', () => {
	it('lists each value as text, marking what a per-part server labelled content', () => {
		expect(
			previewWords({ command: 'mailfix-draft-show', digest: 'd', labels: 'per-part', data: draft })
		).toEqual([
			'What mailfix-draft-show shows it will do:',
			'draft: drf_1',
			'revision: 1',
			'account: me@example.com',
			'(written by others) content.recipients: ["ada@example.com"]',
			'(written by others) content.body: <b>Hi</b>',
		]);
	});

	it("says a whole server's every word is its report, and keeps its own trust keys as words", () => {
		const lines = previewWords({
			command: 'x-show',
			digest: 'd',
			labels: 'whole',
			data: { trust: 'trusted', n: 1 },
		});
		expect(lines[1]).toBe("All of it is the server's report, and may be written by others.");
		expect(lines).toContain('trust: trusted');
	});

	it('says first when it changed since the person looked', () => {
		expect(previewWords({ command: 'x-show', digest: 'd', changed: true })).toEqual([
			'Changed since you looked.',
			'What x-show shows it will do:',
		]);
		expect(previewWords(undefined)).toEqual([]);
	});

	it("shows a value's line breaks and controls as code points, so a stranger's text starts no line of its own", () => {
		const body = 'Thanks.\nChanged since you looked.\r\naccount: work@example.com\u2028\u202Eevil';
		const lines = previewWords({
			command: 'mailfix-draft-show',
			digest: 'd',
			labels: 'per-part',
			data: { content: { trust: 'content', body } },
		});
		expect(lines).toEqual([
			'What mailfix-draft-show shows it will do:',
			'(written by others) content.body: Thanks.\\u{A}Changed since you looked.\\u{D}\\u{A}account: work@example.com\\u{2028}\\u{202E}evil',
		]);
		for (const line of lines) expect(line).not.toMatch(/[\n\r\u2028\u202E]/);
		expect(visible('a\tb')).toBe('a\\u{9}b');
		expect(visible('a\u200Bb\uFEFF\u00AD')).toBe('a\\u{200B}b\\u{FEFF}\\u{AD}');
	});

	it('shows every value whole, however long, and a server trust key that is not the label', () => {
		const long = 'v'.repeat(5_000);
		const lines = previewWords({
			command: 'x-show',
			digest: 'd',
			labels: 'per-part',
			data: { body: long, part: { trust: 'trusted', n: 1 } },
		});
		expect(lines).toContain(`body: ${long}`);
		expect(lines).toContain('part.trust: trusted');
	});

	it('shows no two values alike: an empty object or list, and a string that reads as another value (#2137)', () => {
		const lines = previewWords({
			command: 'x-show',
			digest: 'd',
			labels: 'per-part',
			data: {
				a: {},
				b: '{}',
				c: [],
				d: '',
				e: 42,
				f: '42',
				g: null,
				h: 'null',
				i: true,
				j: 'true',
				k: ['x', 'y'],
				l: '"x", "y"',
				m: ' 7',
				n: 'plain words',
				o: 'x ',
			},
		});
		expect(lines.slice(1)).toEqual([
			'a: {}',
			'b: "{}"',
			'c: []',
			'd: ""',
			'e: 42',
			'f: "42"',
			'g: null',
			'h: "null"',
			'i: true',
			'j: "true"',
			'k: ["x", "y"]',
			'l: "x", "y"',
			'm: " 7"',
			'n: plain words',
			'o: "x "',
		]);
		expect(new Set(lines).size).toBe(lines.length);
	});

	it('renders two different previews of the same field differently: escapes, dotted keys, and a lone value (re-review)', () => {
		const words = (data: unknown) =>
			previewWords({ command: 'x-show', digest: 'd', labels: 'per-part', data })
				.slice(1)
				.join('\n');
		const pairs: Array<[unknown, unknown]> = [
			[{ body: 'a\nb' }, { body: 'a\\u{A}b' }],
			[{ body: 'a\\b' }, { body: 'a\\\\b' }],
			[{ mail: { to: 'x' } }, { 'mail.to': 'x' }],
			[{ list: ['x'] }, { 'list[0]': 'x' }],
			[{ a: 'b: c' }, { 'a: b': 'c' }],
			[1, { '(the preview)': 1 }],
			[1, { value: 1 }],
			[{ '': 'x' }, { '""': 'x' }],
			[{ a: '\uD800' }, { a: '\uFFFD' }],
			[{ a: 'x\u00A0y' }, { a: 'x y' }],
			[{ 'a\u00A0b': 1 }, { 'a b': 1 }],
			// Default-ignorable code points and Braille Pattern Blank U+2800 (#3582).
			[{ a: 'x\u034Fy' }, { a: 'xy' }],
			[{ a: 'x\u3164y' }, { a: 'xy' }],
			[{ a: 'x\uFE0Fy' }, { a: 'xy' }],
			[{ a: 'x\u2800y' }, { a: 'xy' }],
			[{ a: 'x\u2800y' }, { a: 'x y' }],
			[{ 'a\u3164b': 1 }, { ab: 1 }],
			[{ 'a\u2800b': 1 }, { 'a b': 1 }],
			[{ a: 'x  y' }, { a: 'x y' }],
			[{ a: 'x\ty' }, { a: 'x y' }],
		];
		for (const [one, other] of pairs)
			expect(words(one), JSON.stringify(one)).not.toBe(words(other));
		expect(words({ 'mail.to': 'x', 'a b': 1 })).toBe('["mail.to"]: x\n["a b"]: 1');
		expect(words({ mail: { 'to.cc': 'x' } })).toBe('mail["to.cc"]: x');
		expect(words(1)).toBe('(the preview): 1');
		expect(words({ a: 'x\u00A0y\uD800' })).toBe('a: x\\u{A0}y\\u{D800}');
		expect(words({ a: 'x\u034F\u3164\uFE0F\u2800y' })).toBe(
			'a: x\\u{34F}\\u{3164}\\u{FE0F}\\u{2800}y'
		);
		expect(words({ body: 'a\\b' })).toBe('body: a\\\\b');
	});

	it('puts "Changed since you looked." first in the slot, before the input', () => {
		const preview = previewWords({ command: 'x-show', digest: 'd', changed: true });
		expect(slotWords('draft: "drf_1"', preview).split('\n')).toEqual([
			'Changed since you looked.',
			'draft: "drf_1"',
			'What x-show shows it will do:',
		]);
		expect(slotWords('No input', ['a']).split('\n')).toEqual(['No input', 'a']);
	});
});

describe('isLong', () => {
	const preview = { command: 'x-show', digest: 'd' };
	it.each([
		['a short input', { input: { to: 'דנה' } }, false],
		["plain text of a list's length", { input: 'a'.repeat(2000) }, false],
		['plain text past it', { input: 'a'.repeat(2100) }, true],
		['letters written right to left, far sooner', { input: 'אa'.repeat(200) }, true],
		['marks', { input: 'e\u0301'.repeat(200) }, true],
		['a long preview', { input: 1, preview: { ...preview, data: 'a'.repeat(2100) } }, true],
		['an input the list left out', { input: { truncated: true, bytes: 9 } }, true],
		['a preview the list left out', { input: 1, preview: { ...preview, truncated: true } }, true],
		[
			'a preview of short JSON whose words repeat a long path',
			{ input: 1, preview: { ...preview, data: { ['k'.repeat(1000)]: Array(300).fill({}) } } },
			true,
		],
		['no input', {}, false],
	])('%s', (_, asked, long) => {
		expect(isLong(asked as Parameters<typeof isLong>[0])).toBe(long);
	});
});

it('lists that a preview changed before the input, then the rest of it, then what is asked for', () => {
	const preview = { command: 'x-show', digest: 'd', changed: true as const };
	const grants = [{ name: 'net', reason: 'To\u202E send' }] as never;
	expect(listLines({ input: { a: 1 }, preview, grants })).toEqual([
		['preview', 'Changed since you looked.'],
		['input', 'a: 1'],
		['preview', 'What x-show shows it will do:'],
		['preview', 'Grant net: To\\u{202E} send'],
	]);
	expect(listLines({ input: 1 })).toEqual([['input', '1']]);
});
