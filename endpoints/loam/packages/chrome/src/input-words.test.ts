/**
 * A command's input as a question shows it, and the titles and names around it (phase 4 specification, 7.2; #6490): one
 * line per value, nothing in it that breaks a line, turns text around or can't be seen, ordinary writing as it is, and no
 * two inputs alike. Where the pieces stand on screen is Chromium's (`web/test/browser/input-words.test.ts`).
 */
import { describe, expect, it } from 'vitest';
import {
	choiceWords,
	inputWords,
	named,
	ownerLine,
	previewWords,
	questionWords,
	visible,
} from './preview-words.js';

/** What no line of Latin text may hold. */
const HIDES = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|[^\P{Zs} ]/u;
/** The same numbers on every run. */
let seed = 6490;
const upTo = (max: number): number => {
	seed = (seed * 48_271) % 2_147_483_647;
	return seed % max;
};
const point = (char: string) => `\\u{${char.codePointAt(0)?.toString(16).toUpperCase()}}`;

describe('inputWords', () => {
	it('shows one line per value, in the order of the keys, each value as JSON', () => {
		expect(
			inputWords({
				name: 'Garden',
				size: 2,
				done: false,
				none: null,
				list: ['a', 1, null],
				inner: { 'a: b': { c: [] } },
			})
		).toBe(
			'name: "Garden"\nsize: 2\ndone: false\nnone: null\nlist: ["a", 1, null]\ninner: {"a: b":{"c":[]}}'
		);
		expect(inputWords({ truncated: true, bytes: 4096 })).toBe('truncated: true\nbytes: 4096');
		expect([{}, undefined, null, 7, 'a', ['a', {}]].map(inputWords)).toEqual([
			'No input',
			'No input',
			'null',
			'7',
			'"a"',
			'["a", {}]',
		]);
		// A comma in a text gets no space.
		expect(inputWords({ list: ['a,b', 'c\\",'] })).toBe('list: ["a,b", "c\\\\\\","]');
	});

	it('keeps a key on its line: line breaks, quotes, spaces, a colon, or nothing in it', () => {
		const breaks = '\n'.repeat(60);
		expect(inputWords({ [`a${breaks}everything`]: true, b: 1 })).toBe(
			`"a${'\\n'.repeat(60)}everything": true\nb: 1`
		);
		expect(inputWords({ '': 1, 'a: b': 2, ' ': 3, '"a"': 4, 'a\\b': 5, 'First name': 6 })).toBe(
			'"": 1\n"a: b": 2\n" ": 3\n"\\"a\\"": 4\n"a\\\\b": 5\n"First name": 6'
		);
	});

	it('shows what turns text around, breaks a line or cannot be seen as its code point, in keys and values', () => {
		const range = (from: number, to: number) =>
			Array.from({ length: to - from + 1 }, (_, at) => String.fromCodePoint(from + at));
		for (const char of [
			...range(0x202a, 0x202e),
			...range(0x2066, 0x2069),
			...range(0x7f, 0x9f),
			// Zero width, a byte-order mark, marks of direction, a soft hyphen, tags, fillers and blanks.
			...'\u200B\u200C\u200D\u200E\u200F\u061C\u2060\uFEFF\u00AD\u034F\u3164\u115F\u2800\uFE0E\uFE0F\u{E0041}',
			// Lines and paragraphs, and the spaces that look like U+0020 or like nothing.
			...'\u2028\u2029\u00A0\u1680\u2002\u2009\u200A\u202F\u205F\u3000',
			// Private use and unassigned: one empty box looks like another.
			...'\uE000\uFFFF\u{10FFFF}',
		]) {
			const code = point(char);
			expect(inputWords({ a: `x${char}y` }), code).toBe(`a: "x${code}y"`);
			expect(inputWords({ a: { [`x${char}`]: [char] } }), code).toBe(`a: {"x${code}":["${code}"]}`);
			const line = inputWords({ [`x${char}y`]: 1 });
			expect(line.replaceAll('"', ''), code).toBe(`x${code}y: 1`);
		}
		expect(inputWords({ a: 'x\uD800y', '\uDC00': 1 })).toBe('a: "x\\ud800y"\n\\u{DC00}: 1');
	});

	it("keeps a long text's line breaks as JSON writes them, a backslash and a quote too", () => {
		expect(inputWords({ note: 'Dear Ada,\n\n\ta\\new "one"\r\n' })).toBe(
			'note: "Dear Ada,\\n\\n\\ta\\\\new \\"one\\"\\r\\n"'
		);
	});

	it('leaves ordinary writing as people write it', () => {
		for (const text of [
			'Zoë, façade, Ångström, Việt Nam',
			'e\u0301 written with a mark of its own',
			'日本語、中文，한국어',
			'नमस्ते, हिन्दी, क्\u200Dष, क्\u200Cष',
			'ශ්\u200Dරී',
			'👋 👍🏽 ❤️ 👨‍👩‍👧 🏳️‍🌈 🇳🇱 1️⃣ 🏴󠁧󠁢󠁳󠁣󠁴󠁿',
		]) {
			expect(inputWords({ a: text })).toBe(`a: "${text}"`);
			expect(visible(text)).toBe(text);
		}
		for (const text of ['שלום עולם', 'مرحبا، كيف الحال؟', 'می\u200Cخواهم', 'خانه\u200Cها'])
			expect(inputWords({ a: text })).toBe(`a: "\u2068${text}\u2069"`);
	});

	it('shows a joiner or a selector that changes nothing a person sees', () => {
		for (const [text, shown] of [
			['a\u200Db', 'a\\u{200D}b'],
			['👍\u200D👍', '👍\\u{200D}👍'],
			['👍\u200D', '👍\\u{200D}'],
			['a\uFE0F', 'a\\u{FE0F}'],
			['🏴\u{E0061}\u{E007F}', '🏴\\u{E0061}\\u{E007F}'],
			['क\u200Dष', 'क\\u{200D}ष'],
			['क्\u200D', 'क्\\u{200D}'],
			['क्\u200C\u200Cष', 'क्\\u{200C}\\u{200C}ष'],
		] as const)
			expect(inputWords({ a: text }), shown).toBe(`a: "${shown}"`);
	});

	it('keeps a joiner that changes the letters of a word, and shows any other', () => {
		for (const text of [
			'می\u200Cخواهم',
			'د\u064Eه\u064E\u200Cها',
			// A half letter, a virama that shows, and the eyelash ra.
			'क्\u200Dष क्\u200Cष क़्\u200Dष दुसऱ्\u200Dया',
			'ශ්\u200Dරී',
			'க்\u200Cஷ ஶ்\u200Dரீ ஸ்\u200Cரீ',
			'ಸಾಫ್ಟ್\u200Cವೇರ್ ರ\u200D್ಯಾಂಕ್',
			'সফ্ট্\u200Cওয়্যার'.replace('ও', 'ব'),
			// Bengali's ra before a ya, and the ta that a word ended with before it had a code point.
			'র\u200D্যাব হঠাত্\u200D',
			// Malayalam before its chillu letters had code points: at a word's end, too.
			'അവന്\u200D വന്നു അവള്\u200D.',
		])
			expect(visible(text)).toBe(text);
		for (const [text, shown] of [
			['क्\u200Cअ', 'क्\\u{200C}अ'],
			// Tamil has three ligatures, and Sinhala looks the same with a non-joiner as without.
			['க்\u200Cக', 'க்\\u{200C}க'],
			['க்\u200Dர', 'க்\\u{200D}ர'],
			['ක්\u200Cෂ', 'ක්\\u{200C}ෂ'],
			['क्\u200Da', 'क्\\u{200D}a'],
			['क्\u200Dক', 'क्\\u{200D}ক'],
			['्\u200Dक', '्\\u{200D}क'],
			['a्\u200Dक', 'a्\\u{200D}क'],
			['ক्\u200Dक', 'ক्\\u{200D}क'],
			['कु्\u200Dक', 'कु्\\u{200D}क'],
			['क्\u200D', 'क्\\u{200D}'],
			['ക്\u200C ', 'ക്\\u{200C} '],
			['ക\u200Dക', 'ക\\u{200D}ക'],
			['র\u200D্ক', 'র\\u{200D}্ক'],
			// Letters that join nothing: dal, the high hamza, the small waw and the small ya.
			['در\u200Cها', 'در\\u{200C}ها'],
			['ب\u200C\u0674', 'ب\\u{200C}\u0674'],
			['ب\u200C\u06E5', 'ب\\u{200C}\u06E5'],
			['ب\u200C\u06E6', 'ب\\u{200C}\u06E6'],
			['می\u200C', 'می\\u{200C}'],
			['ب\u200Dب', 'ب\\u{200D}ب'],
		] as const)
			expect(visible(text)).toBe(shown);
	});

	describe('never leaves a joiner beside what is shown as a code point', () => {
		type Frame = (char: string, joiner: string) => string;
		const alone = /[\u200C\u200D]\\u\{|\\u\{\w+\}[\u200C\u200D]/;
		const joiners = ['\u200C', '\u200D'];
		const check = (frame: Frame, chars: string[], joiner: string) => {
			const wrong = alone.test(visible(chars.map((char) => frame(char, joiner)).join('x')));
			if (!wrong) return;
			for (const char of chars)
				expect(visible(frame(char, joiner)), point(char)).not.toMatch(alone);
		};
		const range = (from: number, to: number, step = 1) =>
			Array.from({ length: Math.ceil((to - from) / step) }, (_, at) =>
				String.fromCodePoint(from + at * step)
			);
		// Past the second plane hardly anything is assigned but ideographs, so one in 256 stands for the rest.
		const all = [
			...range(0, 0x20000),
			...range(0x20000, 0x110000, 0x100),
			...range(0xe0000, 0xe0200),
		];
		for (const frame of [
			(char, joiner) => `ب${char}${joiner}ا`,
			(char, joiner) => `ب\u064E\u064E\u064E${char}${joiner}ا`,
			(char, joiner) => `ب${joiner}${char}`,
			(char, joiner) => `ന്${joiner}${char.repeat(3)}`,
			(char, joiner) => `ത്${joiner}${char}`,
			(char, joiner) => `${char}്${joiner}ത`,
			(char, joiner) => `ത${char}${joiner}ത`,
		] satisfies Frame[])
			for (const joiner of joiners) it(frame('X', point(joiner)), () => check(frame, all, joiner));

		const indic = range(0x900, 0xe00);
		it.each(['क्', 'ক্', 'ত্', 'ਕ੍', 'ક્', 'କ୍', 'க்', 'ஸ்', 'క్', 'ಕ್', 'ക്', 'ක්'])(
			'Indic frames with %s',
			(half) => {
				for (const frame of [
					(char, joiner) => half + joiner + char,
					(char, joiner) => half + char + joiner + half,
					(char, joiner) => char + half.slice(1) + joiner + half,
					(char, joiner) => half[0] + joiner + half.slice(1) + char,
					(char, joiner) => `ರ${joiner}್${char}`,
					(char, joiner) => `র${joiner}্${char}`,
				] satisfies Frame[])
					for (const joiner of joiners) check(frame, indic, joiner);
			}
		);

		it('shows joiners beside escaped code points in fixed examples', () => {
			for (const [text, shown] of [
				['க்\u200C\u0B96', 'க்\\u{200C}\\u{B96}'],
				['ক্\u200C\u09A9', 'ক্\\u{200C}\\u{9A9}'],
				['ರ\u200D್\u0CA9', 'ರ\\u{200D}್\\u{CA9}'],
				['ب\u034F\u200Cا', 'ب\\u{34F}\\u{200C}ا'],
				['ب\uFE0F\u200Cا', 'ب\\u{FE0F}\\u{200C}ا'],
				['ب\u064E\u064E\u064E\u102C\u200Cا', 'ب\u064E\u064E\u064E\u102C\\u{200C}ا'],
			] as const)
				expect(visible(text)).toBe(shown);
		});
	});

	it('shows an emoji as Unicode lists it, whatever stands beside it', () => {
		// The rule, tried the slow way at every character.
		const slowly = (text: string) =>
			text.replace(
				/(\p{RGI_Emoji})|[[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]--[ ]]/gv,
				(found, emoji?: string) => emoji ?? point(found)
			);
		for (let code = 0; code <= 0x1ffff; code++) {
			const char = String.fromCodePoint(code);
			if (!/\p{Emoji}/u.test(char)) continue;
			for (const text of [char, `${char}\uFE0F`, `${char}\uFE0F\u20E3`, `a${char}\u200D${char}`])
				expect(visible(text), point(char)).toBe(slowly(text));
		}
		const parts = [
			...['👨', '👩', '🧑', '👧', '🤝', '❤', '🔥', '🏳', '🌈', '🏴', '♂', '🏽', '🏿', '🇳', '🇱', '©'],
			...['1', '#', 'a', ' ', '\uFE0F', '\uFE0F', '\u20E3', '\u202E'],
			...['\u200D', '\u200D', '\u200D', '\u{E0067}', '\u{E0062}', '\u{E007F}', '👩‍🚀', '🏴󠁧󠁢󠁥󠁮󠁧󠁿'],
		];
		let kept = 0;
		for (let turn = 0; turn < 30_000; turn++) {
			const text = Array.from({ length: 3 + upTo(6) }, () => parts[upTo(parts.length)])
				.join('')
				.replace(/ {3,}/g, ' ');
			const shown = visible(text);
			expect(shown).toBe(slowly(text));
			if (/[\u200D\uFE0F]/.test(shown)) kept++;
		}
		expect(kept).toBeGreaterThan(1_000);
	});

	it('shows three spaces or more, which would put what follows on a line of its own', () => {
		const code = '\\u{20}';
		expect(visible('a b  c   d')).toBe(`a b  c${code.repeat(3)}d`);
		expect(
			inputWords({ note: `hi${' '.repeat(200)}amount: 5${' '.repeat(200)}`, amount: 5000 })
		).toBe(`note: "hi${code.repeat(200)}amount: 5${code.repeat(200)}"\namount: 5000`);
		// The six characters a person wrote read otherwise, and a tab reads as a space in a title.
		expect(visible('\\u{20}')).toBe('\\\\u{20}');
		expect(visible('Send\tit')).toBe('Send\\u{9}it');
	});

	it('keeps the marks that ordinary writing puts on one letter, and shows the rest of a pile', () => {
		for (const text of [
			'הַשָּׁ֣מַיִם יְרוּשָׁלִַ֔ם',
			'Việt Nam'.normalize('NFD'),
			'ที่ น้ำ กุ๊ก',
			'လှုံ့ဆော် ရွှံ့ လျှော့',
			'བསྒྲུབས ཧྲཱུྃ',
			'क्षेत्र ज़ीं',
			'ٱلضَّآلِّينَ',
		])
			expect(visible(text)).toBe(text);
		const [grave, dot] = ['\u0300', '\u0323'];
		expect(visible(`a${grave.repeat(4)}b`)).toBe(`a${grave.repeat(4)}b`);
		expect(visible(`a${grave.repeat(4)}${dot}${grave}b`)).toBe(
			`a${grave.repeat(4)}\\u{323}\\u{300}b`
		);
		// Letters that pile up as marks do, alone or among marks.
		for (const letter of [
			...['\u0674', '\uFC5E', '\uFC63', '\u{1EC8C}', '\u{1EC9D}', '\u{1ECB3}', '\u1BEE'],
		]) {
			expect(visible(`ب${letter.repeat(6)}`), point(letter)).toBe(
				`ب${letter.repeat(4)}${point(letter).repeat(2)}`
			);
			expect(visible(`ب${grave.repeat(3)}${letter.repeat(2)}`), point(letter)).toBe(
				`ب${grave.repeat(3)}${letter}${point(letter)}`
			);
		}
		// Marks with a width of their own stand beside the letter, so they don't count.
		expect(visible(`က${'\u102C'.repeat(6)}`)).toBe(`က${'\u102C'.repeat(6)}`);
		// Nothing between them starts a new pile: what is shown does, and is seen.
		expect(visible(`a${grave.repeat(3)}\u102C${grave.repeat(3)}`)).toBe(
			`a${grave.repeat(3)}\u102C${grave}${'\\u{300}'.repeat(2)}`
		);
	});

	it('sets each text written right to left by itself, and what is escaped in it', () => {
		expect(inputWords({ to: ['דנה', 'Ada', 'רון', 5], שם: 'x', 'שם משפחה': 1 })).toBe(
			'to: ["\u2068דנה\u2069", "Ada", "\u2068רון\u2069", 5]\n\u2068שם\u2069: "x"\n"\u2068שם משפחה\u2069": 1'
		);
		// An app can't close the shell's mark: its own is a code point.
		expect(inputWords({ a: 'א\u2069\nב"' })).toBe(
			'a: "\u2068א\u2066\\u{2069}\\n\u2069\u200Bב\u2066\\"\u2069\u200B\u2069"'
		);
		// What a person wrote as an escape stays in one piece, as does a path.
		expect(inputWords({ a: 'א\\u{202E}ב' })).toBe(
			'a: "\u2068א\u2066\\\\u{202E}\u2069\u200Bב\u2069"'
		);
		expect(named('א\\new\u200Bב')).toBe('\u2068א\u2066\\\\new\\u{200B}\u2069\u200Bב\u2069');
		// The shell's zero width space stands after an escape alone. An app's own is a code point.
		expect(inputWords({ a: 'א\u200Bב', b: 'אב', c: '\u200B"' })).toBe(
			'a: "\u2068א\u2066\\u{200B}\u2069\u200Bב\u2069"\nb: "\u2068אב\u2069"\nc: "\\u{200B}\\""'
		);
		// Digits, punctuation and every block of such a script.
		for (const text of ['٣', 'ﭏ', 'ﷺ', '𐤀', '𞤀', 'ߊ', 'ܐ'])
			expect(inputWords({ a: text }), text).toBe(`a: "\u2068${text}\u2069"`);
	});

	it('gives no two inputs the same words, and hides nothing in any of them', () => {
		const pieces = [
			...[
				'',
				'a',
				'b',
				' ',
				'  ',
				':',
				': ',
				'"',
				"'",
				'\\',
				'n',
				'\n',
				'\r',
				'\t',
				',',
				'{}',
				'[]',
			],
			...['1', '-1', '1.0', 'null', 'true', 'No input', 'truncated', '\\n', '\\u{A}', '\\u{202E}'],
			...[
				'\\u202e',
				'\u202E',
				'\u202C',
				'\u2066',
				'\u2068',
				'\u2069',
				'\u200B',
				'\uFEFF',
				'\u2028',
			],
			...[
				'\u2029',
				'\u0085',
				'\u00A0',
				'\u3000',
				'\uD800',
				'\uDC00',
				'\\ud800',
				'\uFFFD',
				'\u200D',
			],
			...['👍', '👨‍👩‍👧', '\uFE0F', '❤', 'א', 'ב', 'می', '\u200C', 'क्', 'ष'],
			...['\\u{20}', '\u0301', '\u0301\u0301', '\u0301\u0301\u0301', '\\u{301}', '    '],
		];
		const text = () =>
			Array.from({ length: upTo(4) }, () => pieces[upTo(pieces.length)] as string).join('');
		const value = (depth: number): unknown => {
			const kind = upTo(depth > 2 ? 5 : 8);
			if (kind < 3) return text();
			if (kind === 3) return [null, true, false][upTo(3)];
			if (kind === 4) return upTo(3) - 1;
			if (kind === 5) return Array.from({ length: upTo(3) }, () => value(depth + 1));
			return Object.fromEntries(
				Array.from({ length: upTo(3) + (depth === 0 ? 1 : 0) }, () => [text(), value(depth + 1)])
			);
		};
		const seen = new Map<string, string>([['No input', '{}']]);
		const check = (input: unknown) => {
			const words = inputWords(input);
			const json = JSON.stringify(input);
			expect(seen.get(words) ?? json, words).toBe(json);
			seen.set(words, json);
			const lines = words.split('\n');
			const keys = Object.keys(input as object).length;
			if (typeof input === 'object' && input !== null && !Array.isArray(input) && keys > 0)
				expect(lines, words).toHaveLength(keys);
			else expect(lines, words).toHaveLength(1);
		};
		for (const one of pieces)
			for (const other of pieces) {
				check({ [one]: other });
				check({ [one + other]: 1 });
				check({ a: one + other });
				check([one, other]);
			}
		for (let turn = 0; turn < 20_000; turn++) check(value(0) ?? {});
		expect(seen.size).toBeGreaterThan(10_000);
		// Latin alone, so the shell adds no mark: nothing that hides is left.
		for (const one of pieces.filter((each) => !/[\u0590-\u08FF\u0900-\u097F👨❤]/u.test(each)))
			for (const line of inputWords({ [one]: one, [`${one}a`]: { [one]: [one] } }).split('\n'))
				expect(line, JSON.stringify(one)).not.toMatch(HIDES);
	});

	it('shows an input of a megabyte whole', () => {
		const long = 'word \\ "א" \u202E\n'.repeat(70_000);
		const words = inputWords({ long, last: 'here' });
		expect(words.split('\\u{202E}')).toHaveLength(70_001);
		expect(words.endsWith('\nlast: "here"')).toBe(true);
	});
});

describe('the titles and names in a question', () => {
	it('shows what hides in them, and sets one written right to left by itself', () => {
		expect(visible('Send\u202E\n it')).toBe('Send\\u{202E}\\u{A} it');
		expect(named('Mail\u200B')).toBe('Mail\\u{200B}');
		expect(named('דואר')).toBe('\u2068דואר\u2069');
		expect(ownerLine(undefined)).toBe('');
		expect(ownerLine({ kind: 'app', title: 'Mail\u202E' })).toBe('From Mail\\u{202E}');
		expect(ownerLine({ kind: 'agent', agent: 'Claude Code', person: null })).toBe(
			'From Claude Code, for you'
		);
		expect(ownerLine({ kind: 'agent', agent: 'סוכן', person: 'דנה' })).toBe(
			'From \u2068סוכן\u2069, for \u2068דנה\u2069'
		);
	});

	it('shows the choices of a list so that no two read alike', () => {
		const choices = (...given: Array<string | number>) => choiceWords(given, 'Choose');
		expect(choices('a b', 'a  b', ' a b', 'a b ', 'one\u202Etwo', 3)).toEqual([
			'a b',
			'a\\u{20}\\u{20}b',
			'\\u{20}a b',
			'a b\\u{20}',
			'one\\u{202E}two',
			'3',
		]);
		expect(choices('\\u{20}a', ' a')).toEqual(['\\\\u{20}a', '\\u{20}a']);
		expect(choices(1, '1', 'a  b', 'c\u200B')).toEqual([
			'1',
			'"1"',
			'"a\\u{20}\\u{20}b"',
			'"c\\u{200B}"',
		]);
		expect(choices('', 'a')).toEqual(['""', '"a"']);
		expect(choices('Choose', 'a')).toEqual(['"Choose"', '"a"']);
		expect(choices('א  ב')).toEqual(['\u2068א\u2066\\u{20}\\u{20}\u2069\u200Bב\u2069']);
	});

	it("shows the title and the text of the slot's own questions, an agent pack's with its line breaks", () => {
		const title = 'Run Keep\u202E?';
		const shown = 'Run Keep\\u{202E}?';
		const command = 'note-keep';
		expect(
			questionWords(
				{ title, body: 'Keep\u200B it?', danger: true },
				{ command, kind: 'confirmation' }
			)
		).toEqual({ title: shown, body: 'Keep\\u{200B} it?', danger: true });
		// A command's description is prose: an override and the six characters that name it never read alike.
		const body = 'Keeps "a\u202E.\nIt runs with: \\u{202E}';
		expect(questionWords({ title, body }, { command, kind: 'input' })).toEqual({
			title: shown,
			body: 'Keeps "a\\u{202E}.\\u{A}It runs with: \\\\u{202E}',
		});
		expect(
			questionWords({ title, body }, { command: 'pack:reviewer/look', kind: 'input' }).body
		).toBe('Keeps "a\\u{202E}.\nIt runs with: \\\\u{202E}');
		// Its words are the shell's, and a document's title that a person gave.
		expect(
			questionWords({ title: 'Save “L\u2019été\u00A0?”' }, { command: 'x', kind: 'close' })
		).toEqual({ title: 'Save “L\u2019été\u00A0?”' });
	});
});

describe('a preview, read in one question with the input', () => {
	it('sets each key, value and item written right to left by itself', () => {
		const data = {
			שם: 5,
			אל: { 'שם מלא': 'דנה', name: 'Ada' },
			to: ['דנה', 'רון', 7],
			note: 'א\\n ב',
		};
		expect(
			previewWords({ command: 'x-show', digest: 'd', labels: 'per-part', data }).slice(1)
		).toEqual([
			'\u2068שם\u2069: 5',
			'\u2068אל\u2069["\u2068שם מלא\u2069"]: \u2068דנה\u2069',
			'\u2068אל\u2069.name: Ada',
			'to: ["\u2068דנה\u2069", "\u2068רון\u2069", 7]',
			'note: \u2068א\u2066\\\\n\u2069\u200B ב\u2069',
		]);
	});
});
