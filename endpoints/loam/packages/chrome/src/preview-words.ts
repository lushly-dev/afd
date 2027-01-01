/**
 * @fileoverview What an app or a server chose, as a question of the shell's shows it: a command's input (phase 4
 * specification, 7.2) and a mounted command's preview (phase 5 specification, 7.2), in the slot's prompt, the inbox and
 * the copilot's card, and the titles and names around them. All of it is plain text, one line per value, never markup,
 * never a label of the shell's, never cut. What breaks a line, turns text around or can't be seen is shown as its code
 * point (#6490). In a preview with `labels = "per-part"` every value inside a part labelled `"trust": "content"` is
 * marked as written by others, as 5.1 reads it; with `whole`, all of it is.
 */

import type {
	ConfirmationPreviewV1,
	ConfirmationRecordV1,
	OverlayFromV1,
	OverlayV1,
} from '@lushly-dev/loam-sdk';
import type { PageReaders } from './elements/page-reader.js';

/**
 * What text shows otherwise than it is, by Unicode's own properties. Each part begins with a cheap test of one character,
 * so the longest input a command takes is shown at once in every engine: WebKit tries a long list at each (#6490).
 *
 * - An emoji made with a character that can't be seen, if Unicode lists it, stays whole (`emoji`): with joiners, with the
 *   selector that gives it colours, a keycap, or a flag spelled in tags. Any other emoji hides nothing, so it isn't
 *   matched.
 * - A hidden character is every control (the tab too), format, private-use and unassigned character, lone surrogate, line
 *   or paragraph separator, default-ignorable and Braille blank, and every space but U+0020. They break a line, turn text
 *   around, can't be seen, or read alike (the trust review's B1, B6; #2137, #3582). A joiner may stay: {@link joins}.
 * - Three spaces or more in a row: enough of them put what follows on a line of its own.
 * - Five marks or more on one letter, which would be painted over the lines above. A few letters pile up as marks do, by
 *   Unicode's own word or in fonts: the high hamza, Arabic's marks with a place of their own, and small high numbers.
 */
const SHOWN =
	/(?<emoji>(?=\p{Emoji}[\uFE0F\p{Emoji_Modifier}]?\u200D)\p{RGI_Emoji_ZWJ_Sequence}|[[\p{Emoji}--\p{Emoji_Presentation}]--[0-9#*]]\uFE0F|[0-9#*]\uFE0F\u20E3|\p{RGI_Emoji_Tag_Sequence})|[[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]--\x20]|\x20{3,}|[[\p{M}\u0674\uFC5E-\uFC63\u{1EC8C}-\u{1EC9D}\u{1ECB3}]--\p{Default_Ignorable_Code_Point}]{5,}/gv;

/**
 * The most marks that don't take a place of their own on one letter: ordinary writing goes this far in Hebrew with its
 * points and accents, Burmese, Tibetan and the Quran, and to three in Hindi and Thai, and two in Vietnamese.
 */
const MARKS = 4;
/** A mark with a place of its own beside the letter, so it isn't counted: all but Batak's u, which piles up below. */
const BESIDE = /[\p{Mc}--\u1BEE]/v;

/** An Arabic letter that joins the next one, with its marks that stay; and one that joins the letter before it. */
export const JOINS_NEXT =
	/[\u0620\u0626\u0628\u062A-\u062E\u0633-\u063F\u0641-\u0647\u0649\u064A\u0678-\u0687\u069A-\u06BF\u06C1\u06C2\u06CC\u06CE\u06D0\u06D1\u06FA-\u06FC\u06FF][[[\p{Script=Arabic}\p{Script=Inherited}]&&\p{M}]--\p{Default_Ignorable_Code_Point}]{0,4}$/v;
export const JOINS_LAST = /^[[[\u0622-\u06FF]&&\p{L}]--[\u0674\u06E5\u06E6]]/v;

/** A letter of an Indic script or Sinhala, its dot, and the virama that joins it to the next consonant. */
export const VIRAMA =
	/(.)[\u093C\u09BC\u0A3C\u0ABC\u0B3C\u0C3C\u0CBC]?[\u094D\u09CD\u0A4D\u0ACD\u0B4D\u0BCD\u0C4D\u0CCD\u0D4D\u0DCA]$/u;
/** Two consonants that a joiner after the virama between them may change. Tamil has only its three ligatures. */
const CONSONANTS =
	/^(?:[[\u0915-\u0939\u0958-\u095F\u0978-\u097F\u0995-\u09B9\u09DC-\u09DF\u09F0\u09F1\u0A15-\u0A39\u0A59-\u0A5E\u0A95-\u0AB9\u0AF9\u0B15-\u0B39\u0B5C-\u0B5F\u0B71\u0C15-\u0C39\u0C58-\u0C5A\u0C95-\u0CB9\u0CDE\u0D15-\u0D3A\u0D9A-\u0DC6]&&\p{L}]{2}|கஷ|[ஶஸ]ர)$/v;
/** What older text writes for a letter that has a code point of its own today: Malayalam's six chillus, Bengali's ta. */
const OLD_LETTER = /[\u0D15\u0D23\u0D28\u0D30\u0D32\u0D33]\u0D4D$|\u09A4\u09CD$/;
/** Text that starts with what is shown as a code point: such a letter may end a word, so anything may follow it. */
const HIDDEN_NEXT = /^(?:[[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]--\x20]|\x20{3})/v;

/**
 * Whether the joiner at `at` changes the letters a person sees, as ordinary writing uses it, so it stays: the zero width
 * non-joiner between two Arabic letters that would join (Persian); either joiner after a virama, between two consonants
 * of its script (Hindi, and Sinhala's joiner alone); the joiner of an {@link OLD_LETTER}; and the one between ra and the
 * virama, in Bengali before ya and in Kannada. What stands beside it is never shown as a code point itself.
 */
function joins(text: string, at: number): boolean {
	const before = text.slice(Math.max(0, at - MARKS - 1), at);
	const after = text.slice(at + 1, at + 3);
	if (
		text[at] === '\u200C'
			? JOINS_NEXT.test(before) && JOINS_LAST.test(after)
			: (OLD_LETTER.test(before) && !HIDDEN_NEXT.test(text.slice(at + 1, at + 4))) ||
				/^(?:[\u09B0\u09F0]\u09CD\u09AF|\u0CB0\u0CCD[[\u0C95-\u0CB9]&&\p{L}])$/v.test(
					before.slice(-1) + after
				)
	)
		return true;
	const [joined, letter] = VIRAMA.exec(before) ?? [];
	const next = after.charAt(0);
	// Each of these scripts has a block of 128 code points.
	const block = next.charCodeAt(0) >> 7;
	return (
		joined !== undefined &&
		// Sinhala looks the same with a non-joiner as without.
		!(text[at] === '\u200C' && block === 0x0d80 >> 7) &&
		CONSONANTS.test(letter + next) &&
		[...joined].every((char) => char.charCodeAt(0) >> 7 === block)
	);
}

/** `text` with every character that {@link SHOWN} finds, and may not stay, as `\u{…}`. */
const codes = (text: string): string =>
	text.replace(SHOWN, (found, emoji: string | undefined, at: number) => {
		if (emoji || (/[\u200C\u200D]/.test(found) && joins(text, at))) return found;
		const pile = found.length > MARKS && found[0] !== ' ';
		let marks = 0;
		return Array.from(found, (char) =>
			pile && (BESIDE.test(char) || ++marks <= MARKS)
				? char
				: `\\u{${char.codePointAt(0)?.toString(16).toUpperCase()}}`
		).join('');
	});

/**
 * `text` with every hidden character shown as `\u{…}`, and a backslash as `\\`, so a line break and the six characters
 * `\u{A}` never read alike (#2137's re-review).
 */
export const visible = (text: string): string => codes(text.replaceAll('\\', '\\\\'));

/** A character of the blocks Unicode keeps for scripts written right to left, their digits among them. */
export const RIGHT_TO_LEFT =
	/[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/**
 * Shown text by itself, so one written right to left moves nothing beside it: between U+2068 and U+2069, which work in
 * plain text and which no app's own can close, since those are shown as code points. Escapes in
 * it keep their own order, and so do the plain characters right after a doubled backslash, as in `\\u{202E}`, which a
 * person wrote. After each stands a zero width space, where a line may wrap: WebKit takes many seconds over 2,000 of
 * them with none. Other text needs none of these, and stays as it is.
 */
const apart = (shown: string): string =>
	RIGHT_TO_LEFT.test(shown)
		? `\u2068${shown.replace(/(?:\\(?:u\{\w+\}|u\w{4}|\\[\w{}"]*|.))+/g, '\u2066$&\u2069\u200B')}\u2069`
		: shown;

/** A title or a name an app or a server chose, to stand among the shell's words. */
export const named = (text: string): string => apart(visible(text));

/**
 * The choices of a prompt's field, as its list shows them, no two alike (phase 4 specification, 6.4). A list folds two
 * spaces into one and drops those at an end, so these are shown as code points. Where two still read alike, as `1` and
 * `"1"` do, or one is empty or reads like `own`, the list's own first line, all of them are JSON.
 */
export function choiceWords(choices: ReadonlyArray<string | number>, own: string): string[] {
	const listed = (shown: string) =>
		apart(shown.replace(/^ +| +$| {2,}/g, (run) => '\\u{20}'.repeat(run.length)));
	const words = choices.map((choice) => listed(visible(String(choice))));
	if (new Set([own, '', ...words]).size === choices.length + 2) return words;
	return choices.map((choice) =>
		typeof choice === 'string'
			? `"${listed(codes(JSON.stringify(choice).slice(1, -1)))}"`
			: String(choice)
	);
}

/** The owner line the shell shows (phase 4 specification, 6.6): none for the shell's own. */
export function ownerLine(from: OverlayFromV1 | undefined): string {
	if (!from) return '';
	return from.kind === 'app'
		? `From ${named(from.title)}`
		: `From ${named(from.agent)}, for ${named(from.person ?? 'you')}`;
}

/** JSON between its texts, where a line may wrap: WebKit takes seconds over 500 names written right to left with none. */
const spaced = (json: string): string => json.replaceAll(',', ', ');

/**
 * JSON in one line, as it is but for what hides, each text in it by itself. JSON's own escapes stay (`\n`), and none of
 * them is `\u{`, so no two values read alike. Read once from start to end, however many quotes it has.
 */
function jsonWords(json: string): string {
	const shown = codes(json);
	let words = '';
	let from = 0;
	let inText = false;
	for (const { 0: mark, index } of shown.matchAll(/\\.|"/g)) {
		if (mark !== '"') continue;
		const part = shown.slice(from, index);
		words += `${inText ? apart(part) : spaced(part)}"`;
		from = index + 1;
		inText = !inText;
	}
	return words + spaced(shown.slice(from));
}

/** A key that can read as nothing else, so it needs no quotes. */
const BARE = /^[^\s.[\]:"\\()]+$/u;

/**
 * A command's input as it will run (phase 4 specification, 7.2, R15), one line per value: `key: value`, each value as
 * JSON, and so is a key that isn't one plain word. No key or value is left out or cut, and no two inputs read alike.
 */
export function inputWords(input: unknown): string {
	if (!isRecord(input)) return jsonWords(JSON.stringify(input) ?? 'No input');
	return (
		Object.entries(input)
			.map(([key, value]) => {
				const name = BARE.test(key) ? named(key) : jsonWords(JSON.stringify(key));
				return `${name}: ${jsonWords(JSON.stringify(value) ?? String(value))}`;
			})
			.join('\n') || 'No input'
	);
}

/** A text of a preview as JSON, by itself, its backslashes doubled as in the rest of a preview. */
const quoted = (text: string): string => `"${named(JSON.stringify(text).slice(1, -1))}"`;

/**
 * A key as one step of a path, as it shows: bare when it can read as nothing else, otherwise as JSON in brackets, so
 * `mail.to` from `mail` and `to`, `[0]` from an index, `a: b` from a value and an empty key stay apart (#2137's
 * re-review).
 */
function step(key: string): string {
	return BARE.test(key) ? named(key) : `[${quoted(key)}]`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A value as text, so no two values read alike (#2137): a string as itself unless it would read as another value (a
 * number, `true`, `null`, `{}`, `[]` or empty), then quoted as JSON; every other value as JSON.
 */
function textOf(value: unknown): string {
	if (typeof value !== 'string') return JSON.stringify(value) ?? String(value);
	// Empty, or padded, whose edges would not show (the re-review).
	if (value.trim() !== value || value === '') return JSON.stringify(value);
	try {
		JSON.parse(value);
		return JSON.stringify(value);
	} catch {
		return value;
	}
}

/** One line: its path and its whole value, as they show, never cut (the kernel asks only for a preview it can show whole). */
function lineOf(path: string, shown: string, content: boolean): string {
	// A preview that is one value has no key, and is named by words no key's step can be.
	return `${content ? '(written by others) ' : ''}${path || '(the preview)'}: ${shown}`;
}

/** The preview's lines: what changed, whose words they are, then each value. */
export function previewWords(preview: ConfirmationPreviewV1 | undefined): string[] {
	if (!preview) return [];
	const head = [
		...(preview.changed ? ['Changed since you looked.'] : []),
		`What ${preview.command} shows it will do:`,
	];
	if (preview.data === undefined) return head;
	const whole = preview.labels !== 'per-part';
	if (whole) head.push("All of it is the server's report, and may be written by others.");
	const lines: string[] = [];
	const walk = (value: unknown, path: string, content: boolean) => {
		if (Array.isArray(value)) {
			if (value.every((item) => !isRecord(item) && !Array.isArray(item))) {
				// Each item as JSON, in brackets, so the boundaries between them, `null` from `"null"` and an empty list from
				// an empty string stay visible.
				const items = value.map((item) =>
					typeof item === 'string' ? quoted(item) : (JSON.stringify(item) ?? String(item))
				);
				lines.push(lineOf(path, `[${items.join(', ')}]`, content));
				return;
			}
			value.forEach((item, index) => {
				walk(item, `${path}[${index}]`, content);
			});
			return;
		}
		if (isRecord(value)) {
			const inner = content || (!whole && value.trust === 'content');
			// An empty object is a value too, never nothing (#2137).
			if (Object.keys(value).length === 0) {
				lines.push(lineOf(path, '{}', content));
				return;
			}
			for (const [key, child] of Object.entries(value)) {
				// The label itself, read as 5.1 reads it; any other `trust` value is the server's and shown.
				if (key === 'trust' && child === 'content' && !whole) continue;
				const next = step(key);
				walk(
					child,
					path ? (next.startsWith('[') ? `${path}${next}` : `${path}.${next}`) : next,
					inner
				);
			}
			return;
		}
		lines.push(lineOf(path, named(textOf(value)), content));
	};
	walk(preview.data, '', false);
	return [...head, ...lines];
}

/** What a browser takes longer over in a long text: letters written right to left, and marks. */
const SLOW =
	/[\p{M}\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/**
 * Whether a question's input or preview is more than a page lays out at once as one text, so it is read in blocks
 * (phase 4 specification, 7.2, #6491), or a list left some of it out (10.2). By its JSON first, which costs little to
 * make, then by its words: a preview's repeat a value's whole path, so a server can have short JSON make long ones. 256
 * units of `אa` over and over take WebKit a few milliseconds as one text.
 */
export function isLong({
	input,
	preview,
}: {
	input?: unknown;
	preview?: ConfirmationPreviewV1 | undefined;
}): boolean {
	if (
		preview?.truncated ||
		(input as { truncated?: unknown } | null | undefined)?.truncated === true
	)
		return true;
	const long = (text = '') => text.length > 2048 || (text.length > 256 && SLOW.test(text));
	return (
		long(JSON.stringify(input)) ||
		long(JSON.stringify(preview?.data)) ||
		long(inputWords(input)) ||
		long(previewWords(preview).join('\n'))
	);
}

/** What a question whose reader did not load says in its place, in every list. */
export const UNLOADED = 'The input did not load. Check your connection, then try again.';

/**
 * The readers of the long inputs listed in `root`, loaded with the first of them. They are given this module, as `words`
 * (`input-blocks.ts` says why). One that failed to load may be asked for again.
 */
export async function pageReaders(
	words: typeof import('./preview-words.js'),
	root: ShadowRoot
): Promise<PageReaders> {
	const [{ PageReaders }, { inputReader }] = await Promise.all([
		import('./elements/page-reader.js'),
		import('./elements/input-reader.js'),
	]);
	return new PageReaders(words, inputReader, root);
}

/** What a question asks for, as a list shows it. */
type Asked = Partial<Pick<ConfirmationRecordV1, 'input' | 'preview' | 'grants' | 'commands'>>;
type Line = ['input' | 'preview', string];

/** An `app-preview`'s grants and commands (phase 7's section 6), the draft author's words shown as text. */
export function grantLines({ grants = [], commands = [] }: Asked): Line[] {
	return [
		...grants.map(
			({ name, reason }): Line => ['preview', `Grant ${name}: ${visible(reason ?? '')}`]
		),
		...commands.map(
			({ name, title }): Line => ['preview', `Command ${name}${title ? `: ${visible(title)}` : ''}`]
		),
	];
}

/**
 * A question's short details as a list shows them, each line with what it is of: in the slot's order ({@link
 * slotWords}), the input, then a released mounted command's preview (phase 5 specification, 7.2), then its grants.
 */
export function listLines(asked: Asked): Line[] {
	const lines = previewWords(asked.preview).map((line): Line => ['preview', line]);
	const changed = asked.preview?.changed ? lines.splice(0, 1) : [];
	return [...changed, ['input', inputWords(asked.input)], ...lines, ...grantLines(asked)];
}

/** A confirmation's details in the slot: "Changed since you looked." first, then the input, then the preview (7.2). */
export function slotWords(input: string, preview: readonly string[]): string {
	const [first, ...rest] = preview;
	return (
		first === 'Changed since you looked.' ? [first, input, ...rest] : [input, ...preview]
	).join('\n');
}

/**
 * One of the shell's own questions in the slot, with what an app or a server chose in it shown (#6490): the command's
 * title, and beneath it the app's or the server's text. An agent pack's text keeps its line breaks: it is the message as
 * the copilot gets it, below a description that a pack can't break a line in. The close prompt has neither.
 */
export function questionWords<Q extends { title: string; body?: string }>(
	question: Q,
	{ command, kind }: NonNullable<OverlayV1['for']>
): Q {
	if (kind === 'close') return question;
	const { title, body = '' } = question;
	return {
		...question,
		title: visible(title),
		body: command.startsWith('pack:') ? body.split('\n').map(visible).join('\n') : visible(body),
	};
}
