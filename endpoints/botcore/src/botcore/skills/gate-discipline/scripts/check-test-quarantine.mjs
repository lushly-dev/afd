#!/usr/bin/env node
/**
 * No silent test suppression, in any JavaScript or TypeScript test file git tracks.
 *
 * Without a quarantine, the answers to a red test are "block everyone" or "skip it and
 * forget", and agents pick the second. This makes suppression loud and self-retiring:
 *
 * - `.only` always fails: a focus left behind shrinks the suite to one case.
 * - An unconditional `.skip` or `.todo` on `describe`, `it`, `test`, `suite` or `bench`
 *   needs an entry in the register (default `scripts/policy/test-quarantine.json`) naming
 *   the file, an owner, a reason of at least 20 characters and a tracking issue.
 * - Reconciliation runs both ways: an entry whose file has no unconditional skip left
 *   fails as recovered, so a spent entry is deleted rather than left to cover the next one.
 * - A scan that finds no test file fails: the scanner stopped seeing the suite it guards.
 *
 * Conditional skips are allowed, because they run again whenever their condition stops
 * holding: `it.skipIf(cond)`, `it.runIf(cond)` and Playwright's bare `test.skip(cond, reason)` /
 * `test.fixme(cond, reason)`, whose first argument is an expression rather than a title. That
 * form is Playwright's only in a file that binds `test` itself (imports, declares or takes it
 * as a parameter, since Playwright has no globals) and does not import `vitest` or
 * `node:test` without Playwright. Its second argument is a reason unless it names a body: a
 * member reference (`test.skip(c.title, c.run)`), or a name the file declares as a function,
 * imports or binds by destructuring, which declares a skipped test; a reason in a member
 * (`reasons.mobile`) must be a literal or a plain name.
 * Any called `.skip(...)` or `.fixme(...)` on `it`, `describe`, `suite` or `bench`, any chained
 * form (`test.describe.skip(...)`), `test.skip(...)` on a global `test` (Vitest's `globals`,
 * Jest) or in a Vitest or node:test file, `test.skip('title', fn)`, `test.skip()`, and
 * `it.todo(...)` are unconditional. A condition covers only itself: in
 * `it.runIf(key).only(...)` or `it.skipIf(cond).concurrent.skip(...)` the later modifier counts.
 * A root in parentheses, or a chain in parentheses, is the same chain: `(test).only(...)`,
 * `(it.concurrent).only(...)`, `(it.runIf(x)).only(...)`; so is an optional one, `it?.only(...)`
 * or `it.skip?.(...)`. A test file git lists but the working tree has deleted is skipped; any
 * other read error fails, and so does an unscoped scan whose every listed file was deleted.
 *
 * Not covered, by design: aliases (`const s = it.skip`), element access (`it['skip']`),
 * a root chosen by an expression (`(cond ? it : test).only`), option objects
 * (`{ skip: true }`) and a test's own context (`t.skip()`, `ctx.skip()`). Rare ways to bind
 * `test` (a quoted import name, `import { 'test' as test }`, or an import clause over 4,000
 * characters) read as unbound, so Playwright's conditional form there fails loudly. A body passed
 * to Playwright's `test.skip(cond, b)` under a plain parameter's name, a global or a value a call
 * returns reads as a reason. The scan masks literals without parsing:
 * outside `.ts`, `.mts` and `.cts` files a `<` where an expression may start is read as JSX when
 * it closes as an element, and as an operator otherwise. A template literal or block comment
 * that never closes fails the file, since the scan cannot read what follows it. Python, Rust
 * and other languages' skips are outside this scan.
 *
 * Needs only Node and git. Usage:
 *   node check-test-quarantine.mjs [--root <dir>] [--register <path>] [<path>...]
 * Paths limit the scan to those directories; the register path is relative to the root.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_REGISTER = 'scripts/policy/test-quarantine.json';
export const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const ROOTS = new Set(['describe', 'it', 'test', 'suite', 'bench']);
const SUPPRESSIONS = new Set(['only', 'skip', 'todo', 'fixme']);
/** A path as git prints it: forward slashes, no leading `./`, no trailing slash. */
const gitPath = (path) =>
	path
		.replaceAll('\\', '/')
		.replace(/^(\.\/)+/, '')
		.replace(/\/+$/, '');

/** Test files git tracks or would track under `root`, limited to `paths` when given. */
export function listTestFiles(root, paths = []) {
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
	const output = execFileSync(
		'git',
		['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...paths],
		{ cwd: root, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 }
	);
	return output.split('\0').filter((file) => file && TEST_FILE.test(file));
}

/**
 * The source with every comment blanked and every string, template and regular expression
 * literal's contents blanked (delimiters kept), so offsets and lines are unchanged and only
 * code can match.
 */
export function maskSource(text, options) {
	return maskCode(text, options).code;
}

/**
 * `maskSource`'s work, and where a literal or comment that never closes starts. Such a mask runs
 * to the end of the file and hides whatever follows it, so the caller fails loudly instead.
 * With `jsx`, a `<` where an expression may start opens a JSX element whose text is blanked; a
 * `<` that does not read as a closed element (a TypeScript generic or assertion) is read again
 * as an operator, and `</` never starts a regular expression, so a misread JSX tag cannot mask
 * the rest of its line.
 */
function maskCode(text, { jsx = false } = {}) {
	const out = text.split('');
	let unterminated = null;
	const openedAt = (from, what) => {
		unterminated ??= { at: from, what };
	};
	const blank = (from, to) => {
		for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' ';
	};
	let i = 0;
	// The last significant code token, to tell a regular expression from a division: a word,
	// `)`, `]` or a closing literal ends an operand (`x`), unless the word is a keyword after
	// which an expression starts; postfix `++` and `--` end one too.
	let previous = '';
	const regexMayFollow = () => previous !== 'x' && previous !== '++' && previous !== '--';
	const EXPRESSION_KEYWORDS = new Set([
		'return',
		'typeof',
		'instanceof',
		'in',
		'of',
		'new',
		'delete',
		'void',
		'throw',
		'case',
		'do',
		'else',
		'yield',
		'await',
	]);

	function skipString(quote) {
		const start = i;
		i++;
		while (i < text.length && text[i] !== quote && text[i] !== '\n') {
			if (text[i] === '\\') i++;
			i++;
		}
		blank(start + 1, i);
		i++;
	}

	function skipTemplate() {
		const start = i;
		i++;
		while (i < text.length && text[i] !== '`') {
			if (text[i] === '\\') {
				i += 2;
				continue;
			}
			if (text[i] === '$' && text[i + 1] === '{') {
				i += 2;
				scanCode('}');
				continue;
			}
			i++;
		}
		if (i >= text.length) openedAt(start, 'template literal');
		blank(start + 1, i);
		i++;
	}

	function skipRegex() {
		const start = i;
		i++;
		let inClass = false;
		while (i < text.length && text[i] !== '\n') {
			const c = text[i];
			if (c === '\\') {
				i += 2;
				continue;
			}
			if (c === '[') inClass = true;
			else if (c === ']') inClass = false;
			else if (c === '/' && !inClass) break;
			i++;
		}
		blank(start + 1, i);
		i++;
	}

	/** Scans code until the unmatched `close` (or the end), consuming it; true when it closed. */
	function scanCode(close) {
		let depth = 0;
		while (i < text.length) {
			// Once the cap is reached, every open attempt fails at once rather than reading on.
			if (capped && jsxDepth > 0) return false;
			const c = text[i];
			const next = text[i + 1];
			if (c === '/' && next === '/') {
				const end = text.indexOf('\n', i);
				const stop = end === -1 ? text.length : end;
				blank(i, stop);
				i = stop;
			} else if (c === '/' && next === '*') {
				const end = text.indexOf('*/', i + 2);
				if (end === -1) openedAt(i, 'block comment');
				const stop = end === -1 ? text.length : end + 2;
				blank(i, stop);
				i = stop;
			} else if (c === '"' || c === "'") {
				skipString(c);
				previous = 'x';
			} else if (c === '`') {
				skipTemplate();
				previous = 'x';
			} else if (c === '/' && regexMayFollow() && !(jsx && text[i - 1] === '<')) {
				// In JSX, `</` closes a tag and never starts a regular expression.
				skipRegex();
				previous = 'x';
			} else if (
				c === '<' &&
				jsx &&
				!capped &&
				regexMayFollow() &&
				JSX_START.test(text.slice(i, i + 2)) &&
				!failedElements.has(i) &&
				!TYPE_POSITION.test(out.slice(Math.max(0, i - 300), i).join('')) &&
				!annotatesType(i)
			) {
				const start = i;
				const savedUnterminated = unterminated;
				if (skipJsxElement()) {
					previous = 'x';
				} else {
					// Not an element after all (`<T,>() => x`, `<T>value`): undo it, read `<` as code.
					// The attempt only wrote what it passed, so restoring that span restores the rest.
					const end = Math.min(i, text.length);
					for (let k = start; k < end; k++) out[k] = text[k];
					unterminated = savedUnterminated;
					i = start + 1;
					previous = '<';
				}
			} else {
				if (c === '{') depth++;
				if (c === '}') {
					if (depth === 0 && close === '}') {
						i++;
						return true;
					}
					depth--;
				}
				if (/[\p{L}_$]/u.test(c)) {
					const word = /^[\p{L}\p{N}_$]+/u.exec(text.slice(i, i + 64))[0];
					// A property named like a keyword (`x.in`, `obj.return`) is an operand.
					let before = i - 1;
					while (before >= 0 && /\s/.test(out[before])) before--;
					const property = before >= 0 && out[before] === '.';
					previous = EXPRESSION_KEYWORDS.has(word) && !property ? word : 'x';
					i += word.length;
					continue;
				}
				if ((c === '+' || c === '-') && next === c) {
					previous = previous === 'x' ? `${c}${c}` : c; // postfix ends an operand
					i += 2;
					continue;
				}
				if (!/\s/.test(c)) previous = /[\w$)\]]/.test(c) ? 'x' : c;
				i++;
			}
		}
		return false;
	}

	/**
	 * Whether the `<` at `at` follows a `:` that annotates a type, where it opens type parameters:
	 * in a parameter list (`function g(cb: <R>(r: R) => R)`) or in an interface, class or type
	 * alias body (`interface I { map: <R>(r: R) => R }`). In parentheses the `:` is a ternary's
	 * only after a `?` at the same depth (`(c ? a : <B />)`); an object literal's `{ a: <b /> }`
	 * and a ternary outside parentheses stay JSX. Reads the code masked so far, so strings and
	 * comments are already blank (#4254).
	 */
	function annotatesType(at) {
		let k = at - 1;
		while (k >= 0 && /\s/.test(out[k])) k--;
		if (out[k] !== ':' || out[k - 1] === ':') return false;
		let depth = 0;
		// Within the `:`'s own member or parameter: a ternary's `?`, or an initializer's `=`.
		let expression = false;
		let own = true;
		let angles = 0;
		for (let j = k - 1; j >= 0 && j >= at - TYPE_LOOKBACK; j--) {
			const c = out[j];
			if (c === ')' || c === ']' || c === '}') depth++;
			else if (c === '(' || c === '[' || c === '{') {
				if (depth > 0) {
					depth--;
					continue;
				}
				// A `>` left unpaired was a comparison (`(c ? d > e : <p>...)`).
				if (expression || angles > 0 || c === '[') return false;
				if (c === '(') return true;
				return TYPE_BODY.test(out.slice(Math.max(0, j - 300), j).join(''));
			} else if (depth > 0 || !own) continue;
			// A ternary's `?`, not `?.`, `??` or an optional member's `x?:`, even between angles.
			else if (c === '?' && !/[.?:]/.test(out[j + 1]) && out[j - 1] !== '?') expression = true;
			// A type parameter list (`m<T = string>(x: T): <U>...`): its `=` is a default and its
			// `,` separates parameters, not members.
			else if (c === '>' && out[j - 1] !== '=' && out[j + 1] !== '=') angles++;
			else if (c === '<' && angles > 0) angles--;
			else if (angles > 0) continue;
			// An earlier parameter or member (`(a = c ? x : y, cb: <T>...)`, `{ id: string; map: <T>...`).
			else if (c === ',' || c === ';') own = false;
			// An initializer's `=`, not `==`, `=>`, `<=` or `>=`.
			else if (c === '=' && !/[=>]/.test(out[j + 1]) && !/[=!<>]/.test(out[j - 1]))
				expression = true;
		}
		return false;
	}

	/** Blanks the next `n` characters as JSX markup and moves past them. */
	function markup(n) {
		blank(i, i + n);
		i += n;
	}

	// `<` offsets that read as no element, how many elements are open, and whether the depth
	// cap was reached: from then on the file reads no JSX, as it did before JSX was read.
	const failedElements = new Set();
	let jsxDepth = 0;
	let capped = false;
	// Where the last closing tag naming each element starts, found once per name.
	const closingTags = new Map();
	const lastClosingTag = (name) => {
		if (!closingTags.has(name)) {
			let last = -1;
			const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			for (const match of text.matchAll(new RegExp(`<\\s*\\/\\s*${escaped}\\s*>`, 'gu')))
				last = match.index;
			closingTags.set(name, last);
		}
		return closingTags.get(name);
	};

	/** Masks a JSX expression `{...}` from the `{` at `i`, keeping its braces; false when it never closes. */
	function jsxExpression() {
		i++;
		previous = '{';
		return scanCode('}');
	}

	/** Blanks whitespace and comments inside a tag; false on a comment that never closes. */
	function tagSpace() {
		for (;;) {
			if (/\s/.test(text[i] ?? '')) markup(1);
			else if (text[i] === '/' && text[i + 1] === '/') {
				const end = text.indexOf('\n', i);
				markup((end === -1 ? text.length : end) - i);
			} else if (text[i] === '/' && text[i + 1] === '*') {
				const end = text.indexOf('*/', i + 2);
				if (end === -1) return false;
				markup(end + 2 - i);
			} else return true;
		}
	}

	/**
	 * A JSX element from the `<` at `i`, blanking its tags and text and masking the code in its
	 * `{...}` expressions. False when it does not read as one closed element: a tag that is not
	 * well formed, a closing tag naming another element, nesting past `JSX_DEPTH`, or the end of
	 * the file first.
	 */
	function skipJsxElement() {
		// Depth counts every element open around this one, through `{...}` expressions too.
		if (jsxDepth >= JSX_DEPTH) {
			capped = true;
			return false;
		}
		const start = i;
		jsxDepth++;
		let closed = false;
		try {
			closed = readJsxElement();
		} finally {
			jsxDepth--;
		}
		// A failure depends only on the text from `start`, so it is never retried: without this,
		// an attempt nested in a failed one is read again after each rewind.
		if (!closed) failedElements.add(start);
		return closed;
	}

	/** The element `skipJsxElement` reads, from its `<` at `i`. */
	function readJsxElement() {
		markup(1);
		if (!tagSpace()) return false;
		const name = /^[\p{L}_$][\p{L}\p{N}_$.:-]*/u.exec(text.slice(i, i + 256))?.[0] ?? '';
		if (!name && text[i] !== '>') return false;
		markup(name.length);
		// Type arguments on a component, `<List<Row>>`.
		if (name && text[i] === '<') {
			let angles = 0;
			let k = i;
			for (; k < text.length && k < i + 1000; k++) {
				if (text[k] === '<') angles++;
				else if (text[k] === '>' && text[k - 1] !== '=' && --angles === 0) break;
				else if (text[k] === ';' || text[k] === '\n') return false;
			}
			if (angles !== 0) return false;
			markup(k + 1 - i);
		}
		if (!tagSpace()) return false;
		// A generic's constraint, `<T extends U>(x) => x`, is no element.
		if (name && /^extends\b/.test(text.slice(i, i + 8))) return false;
		// Attributes, up to `>` or `/>`.
		for (;;) {
			if (!tagSpace() || i >= text.length) return false;
			const c = text[i];
			if (c === '/' && text[i + 1] === '>') {
				markup(2);
				return true;
			}
			if (c === '>') {
				markup(1);
				break;
			}
			if (c === '{') {
				if (!jsxExpression()) return false;
			} else if (c === '=') {
				markup(1);
				if (!tagSpace()) return false;
				const value = text[i];
				if (value === '"' || value === "'") {
					const end = text.indexOf(value, i + 1);
					if (end === -1) return false;
					markup(end + 1 - i);
				} else if (value === '{') {
					if (!jsxExpression()) return false;
				} else if (value === '<') {
					if (!skipJsxElement()) return false;
				} else return false;
			} else if (/[\p{L}\p{N}_$:.-]/u.test(c)) {
				markup(1);
			} else return false;
		}
		// Children, up to a closing tag that names this element: none after here, no element.
		if (lastClosingTag(name) < i) return false;
		while (i < text.length) {
			const c = text[i];
			if (c === '{') {
				if (!jsxExpression()) return false;
			} else if (c === '<') {
				const close = /^<\s*\/\s*([\p{L}_$][\p{L}\p{N}_$.:-]*)?\s*>/u.exec(text.slice(i, i + 300));
				if (close) {
					if ((close[1] ?? '') !== name) return false;
					markup(close[0].length);
					return true;
				}
				if (!skipJsxElement()) return false;
			} else markup(1);
		}
		return false;
	}

	scanCode(null);
	if (unterminated) {
		const line = text.slice(0, unterminated.at).split('\n').length;
		return { code: out.join(''), unterminated: { line, what: unterminated.what } };
	}
	return { code: out.join(''), unterminated: null };
}

// `<` then a tag name or `>`: where an expression may start, a JSX element or fragment.
const JSX_START = /^<[\s\p{L}_$>]/u;
// Elements nested deeper than this read as no element, so a run of unclosed tags cannot
// exhaust the stack.
const JSX_DEPTH = 256;
// Code before a `<` that puts it in a type, where it opens type parameters and never JSX:
// `type F = <T>(x: T) => T`, `const f: <T>(x: T) => T = ...`. An alias's own type parameters
// are a balanced group, nested up to nine deep, so one cannot reach across lines to a later `<`;
// deeper ones are read on one line (#4254). It is read in masked code, so a `<` or `;` in a
// comment or string cannot unbalance it.
// Disjoint alternatives (`=>`, a lone `=`, anything else), so a run of arrows cannot backtrack.
const TYPE_PARAMETERS = Array.from({ length: 8 }).reduce(
	(inner) => `<(?:=>|=(?!>)|[^<>;=]|${inner})*>`,
	'<(?:=>|=(?!>)|[^<>;=])*>'
);
const TYPE_POSITION = new RegExp(
	`(?:(?:^|[;{}\\n]|\\bexport\\s|\\bdeclare\\s)\\s*type\\s+[\\w$]+\\s*(?:${TYPE_PARAMETERS}|<[^;\\n]*?>)?\\s*=|(?<![\\w$.])(?:const|let|var)\\s+[\\w$]+\\s*:)\\s*$`
);

// How far back `annotatesType` looks for the bracket a `:` sits in.
const TYPE_LOOKBACK = 4000;
// Code before a `{` that opens a type's body, where a member's `:` annotates a type.
const TYPE_BODY =
	/(?:(?<![\w$.])interface\s+[\w$]+[^{};()]*|(?<![\w$.])class\b(?!\s*:)[^{};=()]*|(?<![\w$.])type\s+[\w$]+\s*(?:<[^;{}]*>)?\s*=\s*)$/;

/** The trimmed top-level arguments of the call whose `(` is at `open` in masked code. */
function callArguments(code, open) {
	const args = [];
	let depth = 0;
	let start = open + 1;
	for (let i = open + 1; i < code.length; i++) {
		const c = code[i];
		if (c === '(' || c === '[' || c === '{') depth++;
		else if (c === ',' && depth === 0) {
			args.push(code.slice(start, i).trim());
			start = i + 1;
		} else if (c === ')' || c === ']' || c === '}') {
			if (depth > 0) {
				depth--;
				continue;
			}
			const last = code.slice(start, i).trim();
			if (last || args.length > 0) args.push(last);
			break;
		}
	}
	return args;
}

/** The index of the bracket closing the one at `open` in masked code, or -1. */
function closingBracket(code, open) {
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		const c = code[i];
		if (c === '(' || c === '[' || c === '{') depth++;
		else if ((c === ')' || c === ']' || c === '}') && --depth === 0) return i;
	}
	return -1;
}

// After a condition's call, `?.` reads as `.` does: `it.runIf(key)?.only(...)`.
const MEMBER = /\??\.\s*([A-Za-z_$][\w$]*)/g;
const MEMBERS = /^(?:(?:\s*\))*\s*\??\.\s*[A-Za-z_$][\w$]*)+/;
const CONDITIONS = new Set(['skipIf', 'runIf']);

/**
 * `segment` up to the first `)` that `close()` refuses, as a chain read on past a group closed
 * around it: `(it.concurrent).only`, but not `wrap(it.concurrent).only`.
 */
function closedSegment(segment, close) {
	for (const paren of segment.matchAll(/\)/g)) if (!close()) return segment.slice(0, paren.index);
	return segment;
}

/**
 * The members of a chain and where it ends. A condition's call does not end it: in
 * `it.runIf(key).only(...)` the chain reads on past `runIf(key)`, so a later `.only`, `.skip`
 * or `.todo` counts as it would without the condition, and so it does past a group closed
 * after the condition, `(it.runIf(key)).only(...)`, when `close()` accepts each `)`.
 */
function chainMembers(code, offset, segment, close) {
	const members = [];
	for (;;) {
		for (const member of segment.matchAll(MEMBER))
			members.push({
				kind: member[1],
				at: offset + member.index + member[0].length - member[1].length,
			});
		const end = offset + segment.length;
		if (!CONDITIONS.has(members.at(-1).kind)) return { members, end };
		const call = code.slice(end).match(/^\s*(?:\?\.\s*)?\(/);
		const closing = call ? closingBracket(code, end + call[0].length - 1) : -1;
		const rest = closing === -1 ? null : code.slice(closing + 1).match(MEMBERS);
		const next = rest && closedSegment(rest[0], close);
		if (!next || !/[A-Za-z_$]/.test(next)) return { members, end };
		offset = closing + 1;
		segment = next;
	}
}

/** Whether a `.skip(...)` call skips unconditionally (a declaration or a bare runtime skip). */
const ALWAYS = /^\(*\s*(true|1|!0|!false)\s*\)*$/;
const NEVER = /^\(*\s*(false|0|!1|!true|null|undefined)\s*\)*$/;

/**
 * Whether Playwright's `test.skip(a, b)` / `test.fixme(a, b)` skips unconditionally: a call with
 * no condition, a title, a condition that always holds, or a body (see `namesBody`).
 */
function unconditionalSkip(args, code, at) {
	if (args.length === 0) return true;
	if (/^['"`]/.test(args[0])) return true; // a title: `it.skip('title', fn)`
	if (ALWAYS.test(args[0])) return true; // a condition that always holds
	// A variable title still declares a test when a function follows.
	if (args.slice(1).some((arg) => /=>|^(async\s+)?function\b/.test(arg))) return true;
	return args.length >= 2 && namesBody(args[1], code, at);
}

/**
 * Whether the second argument of `test.skip(a, b)` names a test body rather than a reason: a
 * member reference (`test.skip(c.title, c.run)`), or a name masked `code` declares as a function,
 * imports, or binds by destructuring in a scope that holds the skip at `at`
 * (`for (const { title, run } of cases)`). Any other name, a
 * plain parameter or a value a call returns, reads as a reason, so a body passed under such a
 * name is missed.
 */
function namesBody(arg, code, at) {
	if (/^[A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)+$/.test(arg)) return true;
	if (!/^[A-Za-z_$][\w$]*$/.test(arg)) return false;
	const { functions, imports } = fileNames(code);
	if (functions.has(arg) || imports.has(arg)) return true;
	return (destructuredBindings(code).get(arg) ?? []).some(({ from, to }) => from <= at && at <= to);
}

/**
 * For each `(`, `[` and `{` in masked `code`, the offset of its match, and for each offset the
 * innermost bracket open there (-1 at the top level). Null when the brackets do not balance, so
 * no scope is read from a misplaced one.
 */
function bracketMap(code) {
	const close = new Int32Array(code.length).fill(-1);
	const parent = new Int32Array(code.length).fill(-1);
	const stack = [];
	const pairs = { ')': '(', ']': '[', '}': '{' };
	for (let i = 0; i < code.length; i++) {
		parent[i] = stack.length ? stack[stack.length - 1] : -1;
		const c = code[i];
		if (c === '(' || c === '[' || c === '{') stack.push(i);
		else if (pairs[c]) {
			if (!stack.length || code[stack[stack.length - 1]] !== pairs[c]) return null;
			close[stack.pop()] = i;
		}
	}
	return stack.length ? null : { close, parent };
}

/** The whole-parameter patterns of a parameter list: `{ a }` in `(t, { a } = {})`, not a default. */
function parameterPatterns(list) {
	const params = [];
	let depth = 0;
	// Type arguments (`Map<K, V>`): a `<` right after a name, closed by the next `>`.
	let angles = 0;
	let from = 0;
	for (let i = 0; i <= list.length; i++) {
		const c = list[i];
		if (c === '=' && list[i + 1] === '>') i++;
		else if (c === '(' || c === '[' || c === '{') depth++;
		else if (c === ')' || c === ']' || c === '}') depth--;
		else if (c === '<' && /[\w$]/.test(list[i - 1] ?? '')) angles++;
		else if (c === '>' && angles > 0) angles--;
		else if ((c === ',' && depth === 0 && angles === 0) || i === list.length) {
			params.push(
				list
					.slice(from, i)
					.trim()
					.replace(/^\.\.\./, '')
			);
			from = i + 1;
		}
	}
	const patterns = [];
	for (const param of params) {
		if (!/^[{[]/.test(param)) continue;
		let level = 0;
		for (let i = 0; i < param.length; i++) {
			if (param[i] === '{' || param[i] === '[') level++;
			else if ((param[i] === '}' || param[i] === ']') && --level === 0) {
				patterns.push(param.slice(0, i + 1));
				break;
			}
		}
	}
	return patterns;
}

// A method's name may follow these, as in `static async run({ a }) {`.
const MEMBER_MODIFIERS =
	/(?:\b(?:async|static|get|set|public|private|protected|readonly|override)\s+|\*\s*)*$/;

/** Whether the name at `at` stands where a class or object member starts. */
function memberPosition(code, at) {
	let k = at - MEMBER_MODIFIERS.exec(code.slice(Math.max(0, at - 80), at))[0].length - 1;
	let newline = false;
	for (; k >= 0 && /\s/.test(code[k]); k--) if (code[k] === '\n') newline = true;
	if (k < 0 || /[{,;}]/.test(code[k])) return true;
	// A member on its own line after a property without a semicolon, not a continued expression.
	return (
		newline &&
		/[\w$)\]'"`]/.test(code[k]) &&
		!/\b(?:case|return|await|yield|typeof)$/.test(code.slice(Math.max(0, k - 8), k + 1))
	);
}

// A parameter list with one level of nested parentheses (`(a = f()) =>`), and a type annotation
// that may itself hold an arrow (`: () => void`).
const PARAMS = '\\((?:[^()]|\\([^()]{0,200}\\)){0,400}\\)';
const ANNOTATION = '(?::(?:[^=;]|=>){0,200})?';
const IDENTIFIER = '[A-Za-z_$][\\w$]*';
// Tried at every offset (a lookahead consumes nothing), so a declaration inside another's
// match, such as a `function` in a default value, is still read.
const DECLARES_FUNCTION = new RegExp(
	`(?<![\\w$.])(?=(?:async\\s+)?function\\b\\s*\\*?\\s*(${IDENTIFIER})(?![\\w$])|(?:const|let|var)\\s+(${IDENTIFIER})\\s*${ANNOTATION}=(?![=>])\\s*(?:async\\b\\s*)?(?:function\\b|${PARAMS}\\s*${ANNOTATION}=>|${IDENTIFIER}\\s*=>))`,
	'g'
);

const namesCache = { code: null, names: null };

let namesReads = 0;

/**
 * How many times `fileNames` has read a file's declared and imported names rather than reuse
 * them: a test holds it to once per file (#4600), as `destructuredBindingsReads` does.
 */
export const fileNamesReads = () => namesReads;

/**
 * The names masked `code` declares as a function (`function run`, `const run = () =>`,
 * `let run = async function`) and those it imports. Computed once per file (#4600).
 */
function fileNames(code) {
	if (namesCache.code === code) return namesCache.names;
	namesReads += 1;
	const functions = new Set();
	for (const match of code.matchAll(DECLARES_FUNCTION)) functions.add(match[1] ?? match[2]);
	namesCache.code = code;
	namesCache.names = { functions, imports: importedNames(code) };
	return namesCache.names;
}

const bindingsCache = { code: null, bindings: null };

let bindingsReads = 0;

/**
 * How many times `destructuredBindings` has read a file's names rather than reuse them: a test
 * holds it to once per file (#4254), which a count shows on any machine where a time limit did
 * not (#4531).
 */
export const destructuredBindingsReads = () => bindingsReads;

/**
 * The names masked `code` binds by destructuring, each with the span where it may be in scope
 * (`name -> [{ from, to }]`), at a binding site only: a declaration or loop variable
 * (`const { run } = c`, `for (const { title, run } of cases)`), or a whole parameter
 * (`({ title, run }) =>`, `function f(t, { run }) {`, a member's `define({ run }) {`). A literal
 * passed as an argument, a default value or an annotation binds nothing. A span errs wide, since
 * a name read out of scope only reports a skip that is not one, while one missed hides a skip: a
 * `const` or `let` covers its whole block (a function above it may run later), a loop variable
 * the block holding the loop, a `var` the file, and a parameter its function's block, or the
 * block holding the function when the body is an expression or follows a return annotation.
 * Brackets that do not balance make every span the file. Computed once per file (#4254).
 */
function destructuredBindings(code) {
	if (bindingsCache.code === code) return bindingsCache.bindings;
	bindingsReads += 1;
	const map = bracketMap(code);
	const block = (open) => {
		if (!map) return [0, code.length];
		let k = open;
		while (k !== -1 && code[k] !== '{') k = map.parent[k];
		return k === -1 ? [0, code.length] : [k, map.close[k]];
	};
	const bindings = new Map();
	const bind = (pattern, [from, to]) => {
		for (const spec of pattern.replace(/[{}[\]]/g, ',').split(',')) {
			const local = /^(?:\.\.\.)?(?:[\w$]+\s*:\s*)?([A-Za-z_$][\w$]*)\s*(?:=.*)?$/s.exec(
				spec.trim()
			);
			if (!local) continue;
			if (!bindings.has(local[1])) bindings.set(local[1], []);
			bindings.get(local[1]).push({ from, to });
		}
	};
	for (const match of code.matchAll(
		/(?<![\w$.])(const|let|var)\s*([{[][^;]{0,400}?[}\]])\s*(?:=(?![=>])|of\b|in\b)/g
	))
		bind(
			match[2],
			match[1] === 'var' ? [0, code.length] : block(map ? map.parent[match.index] : -1)
		);
	// Parameter lists: an arrow's, a function's, and a member's (with its type parameters).
	const lists = [
		/\(([^()]{0,600})\)\s*(?::[^=;{}()]{0,200})?=>/dg,
		/(?<![\w$.])function\b[^(]{0,200}\(([^()]{0,600})\)/dg,
		/(?<![\w$.#])(?!(?:if|for|while|switch|catch|with|return|function)\b)#?[A-Za-z_$][\w$]*\s*(?:<(?:[^<>()]|<[^<>()]*>){0,200}>\s*)?\(([^()]{0,600})\)\s*(?::[^=;{}()]{0,200})?\{/dg,
	];
	lists.forEach((list, kind) => {
		for (const match of code.matchAll(list)) {
			if (kind === 2 && !memberPosition(code, match.index)) continue;
			const patterns = parameterPatterns(match[1]);
			if (patterns.length === 0) continue;
			const open = match.indices[1][0] - 1;
			// Only a block right after the list (`) {` or `) => {`) is surely the function's own.
			const rest = map ? code.slice(match.indices[1][1] + 1).match(/^\s*(?:=>\s*)?\{/) : null;
			const span = rest
				? [open, map.close[match.indices[1][1] + rest[0].length]]
				: block(map ? map.parent[open] : -1);
			for (const pattern of patterns) bind(pattern, span);
		}
	});
	bindingsCache.code = code;
	bindingsCache.bindings = bindings;
	return bindings;
}

/** The local names masked `code` imports or requires into a destructuring declaration. */
function importedNames(code) {
	const names = new Set();
	for (const match of code.matchAll(
		/(?<![\w$.])import\b(?!\s*[.(])([^;'"()]{0,4000}?)\bfrom\s*['"]/g
	))
		for (const name of clauseNames(match[1])) names.add(name);
	for (const match of code.matchAll(
		/(?<![\w$.])(?:const|let|var)\s*\{([^{}]{0,400})\}\s*=\s*require\s*\(/g
	))
		for (const spec of match[1].split(',')) {
			const name = /([\w$]+)\s*(?:=[^,]*)?$/.exec(spec.trim())?.[1];
			if (name) names.add(name);
		}
	return names;
}

const TYPE_ONLY_IMPORT =
	/(?<![\w$.])(?:import|export)\s+type(?:\s+\*(?:\s+as\s+[\w$]+)?|\s+[\w$]+|\s*\{[^}]*\})\s*$/;
const NAMED_CLAUSE = /(?<![\w$.])(?:import|export)\s*\{([^}]*)\}\s*$/;

function isTypeOnlyImport(before) {
	if (TYPE_ONLY_IMPORT.test(before)) return true;
	const named = NAMED_CLAUSE.exec(before);
	if (!named) return false;
	const specs = named[1]
		.split(',')
		.map((spec) => spec.trim())
		.filter(Boolean);
	return (
		specs.length > 0 &&
		specs.every((spec) => /^type\s+(?!as\b)[\w$]+(?:\s+as\s+[\w$]+)?$/.test(spec))
	);
}

/** Runtime module specifiers imported or required in masked code, read from the original `text`. */
function importedModules(text, code) {
	const modules = new Set();
	const specifier =
		/(?<![\w$.])(?:from\s*(['"])([^'"\n]*)\1|require\s*\(\s*(['"])([^'"\n]*)\3\s*\))/g;
	for (const match of code.matchAll(specifier)) {
		if (match[1] && isTypeOnlyImport(code.slice(0, match.index))) continue;
		const quote = match[1] ?? match[3];
		const inner = match[2] ?? match[4];
		const at = match.index + match[0].indexOf(quote);
		modules.add(text.slice(at + 1, at + 1 + inner.length));
	}
	return modules;
}

/** The local names an import clause (`a, { b as c, type d }`, `* as e`) binds at runtime. */
function clauseNames(clause) {
	const names = [];
	let rest = clause.trim();
	if (/^type\s+[\w${*]/.test(rest)) return names; // `import type ...`
	const named = /\{([^}]*)\}/.exec(rest);
	if (named) {
		for (const spec of named[1].split(',')) {
			const item = spec.trim();
			if (!item || /^type\s/.test(item)) continue;
			const alias = /\bas\s+([\w$]+)$/.exec(item);
			names.push(alias ? alias[1] : item);
		}
		rest = rest.replace(named[0], '');
	}
	const namespace = /\*\s*as\s+([\w$]+)/.exec(rest);
	if (namespace) names.push(namespace[1]);
	const fallback = /^([\w$]+)\s*(?:,|$)/.exec(rest.trim());
	if (fallback) names.push(fallback[1]);
	return names;
}

/** Whether a declaration or parameter list names `test` (`a, test`, `{ a: { b }, test }`, `[test]`). */
const NAMES_TEST = /(?:^|[,{[(]|:)\s*(?:\.\.\.)?test\s*(?:\?\s*)?(?:[,:})\]]|=(?![=>])|$)/;

/**
 * Whether masked code binds `test` itself: imports it, requires it into a declaration,
 * declares it or takes it as a parameter of a function (`function define(test) {`,
 * `({ test }) =>`, `test =>`). Playwright has no globals, so a `test` the file does not bind
 * is a test runner's global (Vitest's `globals`, Jest) and never Playwright's conditional
 * form. Every pattern is capped, so a failing match stays linear. A parenthesized expression
 * followed by a block (`if (test) {`) reads as a parameter list, erring toward Playwright.
 */
function bindsTest(code) {
	// No whitespace run sits beside the lazy clause, and its length is capped (a long named
	// import fits), so a failing match stays linear.
	for (const match of code.matchAll(
		/(?<![\w$.])import\b(?!\s*[.(])([^;'"()]{0,4000}?)\bfrom\s*['"]/g
	))
		if (clauseNames(match[1]).includes('test')) return true;
	if (
		/(?<![\w$.])(?:(?:const|let|var|class)\s+test\b|function\b\s*\*?\s*test\b|import\s+test\s*=)/.test(
			code
		)
	)
		return true;
	if (/(?<![\w$.])test\s*=>/.test(code)) return true;
	// Destructuring, possibly nested: `const { a: { b }, test } = fx`, `const [test] = fx`.
	for (const match of code.matchAll(
		/(?<![\w$.])(?:const|let|var)\s*([{[][^;]{0,400}?[}\]])\s*=(?![=>])/g
	))
		if (NAMES_TEST.test(match[1].replace(/\s+/g, ' '))) return true;
	// A function's parameters: `(test)`, `(a, test: T)`, `({ test }: F) =>`, `function f(test) {`.
	for (const match of code.matchAll(/\(([^()]{0,400})\)\s*(?::\s*[^=;{}()]{0,200})?(?:=>|\{)/g))
		if (NAMES_TEST.test(match[1]) && !/==/.test(match[1])) return true;
	return false;
}

// Words after which `(` opens a group, not a call's arguments: `return (test).only(...)`.
const BEFORE_GROUP = new Set([
	'return',
	'typeof',
	'void',
	'await',
	'yield',
	'case',
	'in',
	'of',
	'delete',
	'throw',
	'else',
	'do',
	'instanceof',
	'default',
	'new',
]);

/**
 * Whether the `closes` parentheses after the root at `index` close groups opened right
 * before it, as in `(test).only`, rather than a call's arguments (`wrap(test).only`,
 * `(x)(test).only`, `pick(a, test).only`). `code` is masked, so a comment reads as space.
 */
function grouped(code, index, closes) {
	let i = index - 1;
	const skipSpace = () => {
		while (i >= 0 && /\s/.test(code[i])) i--;
	};
	for (let n = 0; n < closes; n++) {
		skipSpace();
		if (code[i] !== '(') return false;
		i--;
	}
	skipSpace();
	if (i < 0 || !/[\w$)\]`]/.test(code[i])) return true;
	if (!/[\w$]/.test(code[i])) return false; // `)`, `]` or a template: a call
	let from = i;
	while (from > 0 && /[\w$]/.test(code[from - 1])) from--;
	let before = from - 1;
	while (before >= 0 && /\s/.test(code[before])) before--;
	// A keyword starts an expression, unless it is a member's name (`x.return(test)`).
	return BEFORE_GROUP.has(code.slice(from, i + 1)) && code[before] !== '.';
}

/**
 * `{ line, kind }` for each `.only`, and each unconditional `.skip` or `.todo`, in a file, and an
 * `unread` one where a template literal or comment never closes, since the scan cannot see past
 * it. `jsx` reads JSX elements (on for every file but `.ts`, `.mts` and `.cts`).
 */
export function findSuppressions(text, { jsx = true } = {}) {
	const { code, unterminated } = maskCode(text, { jsx });
	const modules = importedModules(text, code);
	const vitestOrNodeTest =
		(modules.has('vitest') || modules.has('node:test')) &&
		!modules.has('@playwright/test') &&
		!modules.has('playwright/test');
	const playwrightTest = !vitestOrNodeTest && bindsTest(code);
	const found = unterminated
		? [{ line: unterminated.line, kind: 'unread', what: unterminated.what }]
		: [];
	// Only a root starts a match, so a match never swallows the text another would start in.
	// Its members may be optional (`it?.only`), and the chain may close parentheses opened
	// before the root, `(test).only(...)` or `(it.concurrent).only(...)`: it reads up to the
	// first one that closes a call instead (see `grouped`), as in `wrap(it.only).x`.
	const chain = new RegExp(
		`(?<![\\w$.])(${[...ROOTS].join('|')})((?:(?:\\s*\\))*\\s*\\??\\.\\s*[A-Za-z_$][\\w$]*)+)`,
		'g'
	);
	const lineAt = (position) => code.slice(0, position).split('\n').length;
	for (const match of code.matchAll(chain)) {
		const [, root, whole] = match;
		// Each `)` the chain reads past must close one more group opened before the root.
		let closes = 0;
		const close = () => grouped(code, match.index, closes + 1) && ++closes > 0;
		const segment = closedSegment(whole, close);
		if (!/[A-Za-z_$]/.test(segment)) continue; // `wrap(test).only`: no member of the root's own
		const start = match.index + root.length;
		const { members, end } = chainMembers(code, start, segment, close);
		members.forEach(({ kind, at }, index) => {
			if (CONDITIONS.has(kind)) {
				// A condition that is a literal decides once and for all: `it.skipIf(true)`.
				const after = at + kind.length;
				const call = code.slice(after).match(/^\s*(?:\?\.\s*)?\(/);
				const first = call ? callArguments(code, after + call[0].length - 1)[0] : undefined;
				if (first !== undefined && (kind === 'skipIf' ? ALWAYS : NEVER).test(first))
					found.push({ line: lineAt(at), kind: 'skip' });
				return;
			}
			if (!SUPPRESSIONS.has(kind)) return;
			const line = lineAt(at);
			const last = index === members.length - 1;
			const skipLike = kind === 'skip' || kind === 'fixme'; // Playwright's fixme skips too
			if (!skipLike || !last) {
				// `.only` and `.todo` anywhere; a skip inside a chain (`describe.skip.each`).
				found.push({ line, kind });
				return;
			}
			// A call, possibly with type arguments or optional: `test.skip<F>(...)`, `it.skip?.(...)`.
			const call = code.slice(end).match(/^\s*(?:<[^()]*?>\s*)?(?:\?\.\s*)?\(/);
			// A skip that is not called is a reference (`cond ? describe : describe.skip`).
			// Only Playwright's bare `test.skip(cond, desc)` / `test.fixme(cond, desc)` is
			// conditional; `it`, `describe`, `suite`, `bench`, chained forms (`test.describe.skip`),
			// a global `test` and files importing `vitest` or `node:test` (without Playwright) have
			// no such form.
			const conditionalForm = root === 'test' && members.length === 1 && playwrightTest;
			if (
				call &&
				(!conditionalForm ||
					unconditionalSkip(callArguments(code, end + call[0].length - 1), code, at))
			)
				found.push({ line, kind });
		});
	}
	return found;
}

export function loadRegister(root, registerPath) {
	const path = resolve(root, registerPath);
	if (!existsSync(path)) return { entries: new Map(), issues: [`${registerPath} is missing.`] };
	const issues = [];
	const entries = new Map();
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(path, 'utf8'));
	} catch (cause) {
		return { entries, issues: [`${registerPath} is not valid JSON: ${cause.message}`] };
	}
	for (const entry of parsed.quarantined ?? []) {
		const { file, owner, reason, issue } = entry ?? {};
		const text = (value) => typeof value === 'string' && value.trim() !== '';
		if (!text(file) || !text(owner) || !text(reason) || reason.trim().length < 20 || !text(issue)) {
			issues.push(
				`${registerPath}: malformed entry ${JSON.stringify(entry)}; it needs file, owner, a reason of at least 20 characters and a tracking issue.`
			);
			continue;
		}
		const key = gitPath(file);
		if (entries.has(key)) issues.push(`${registerPath}: ${file} is listed twice.`);
		entries.set(key, entry);
	}
	return { entries, issues };
}

export function checkTestQuarantine({
	root = process.cwd(),
	register = DEFAULT_REGISTER,
	paths: given = [],
} = {}) {
	const paths = given.map(gitPath);
	const quarantine = loadRegister(root, register);
	const issues = [...quarantine.issues];
	const suppressed = new Set();
	const files = listTestFiles(root, paths);
	let read = 0;
	for (const file of files) {
		let text;
		try {
			text = readFileSync(resolve(root, file), 'utf8');
		} catch (cause) {
			// Listed by git but deleted in the working tree; any other failure hides the file.
			if (cause?.code !== 'ENOENT')
				issues.push(
					`${file} could not be read (${cause?.code ?? cause?.message}), so it was not checked.`
				);
			continue;
		}
		read++;
		let found;
		try {
			found = findSuppressions(text, { jsx: !/\.[cm]?ts$/.test(file) });
		} catch (cause) {
			issues.push(
				`${file} could not be scanned (${cause?.message ?? cause}), so it was not checked; report the form the scan cannot read.`
			);
			continue;
		}
		for (const { line, kind, what } of found) {
			if (kind === 'unread') {
				issues.push(
					`${file}:${line} opens a ${what} that never closes, so the scan cannot read the code after it; close it, or report the form the scan misreads.`
				);
				continue;
			}
			if (kind === 'only') {
				issues.push(
					`${file}:${line} uses .only; remove the focus, which silently shrinks the suite.`
				);
				continue;
			}
			suppressed.add(file);
			if (!quarantine.entries.has(file))
				issues.push(
					`${file}:${line} uses .${kind} with no quarantine entry. Make it conditional (skipIf, runIf) if it depends on the environment, or add {file, owner, reason, issue} to ${register}.`
				);
		}
	}
	const scanned = new Set(files);
	for (const file of quarantine.entries.keys()) {
		const inScope =
			paths.length === 0 || paths.some((path) => file === path || file.startsWith(`${path}/`));
		if (inScope && !suppressed.has(file))
			issues.push(
				scanned.has(file)
					? `${register}: ${file} has no unconditional .skip or .todo left; it recovered, so delete the entry (and close its issue if it was the last).`
					: `${register}: ${file} is not a test file git lists; delete or correct the entry.`
			);
	}
	if (files.length === 0)
		issues.push('The scan found no test file: it stopped seeing the suite it guards.');
	else if (read === 0 && paths.length === 0)
		issues.push(
			'Every test file git lists is missing from the working tree: the scan checked nothing.'
		);
	return { files: read, quarantined: quarantine.entries.size, issues };
}

function parseArguments(argv) {
	const options = { paths: [] };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--root') options.root = resolve(argv[++i]);
		else if (argv[i] === '--register') options.register = argv[++i];
		else options.paths.push(argv[i]);
	}
	return options;
}

// Compare real paths: run through a symlinked skills folder, argv names the link while
// import.meta.url names the target, and a plain comparison would skip the check and exit 0.
if (
	process.argv[1] &&
	realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
	try {
		const { files, quarantined, issues } = checkTestQuarantine(
			parseArguments(process.argv.slice(2))
		);
		if (issues.length > 0) {
			console.error(`Test quarantine check failed with ${issues.length} issue(s):`);
			for (const issue of issues) console.error(`- ${issue}`);
			process.exitCode = 1;
		} else {
			console.log(
				`Test quarantine check passed: ${files} test files, ${quarantined} quarantined, no unexplained suppression.`
			);
		}
	} catch (cause) {
		console.error(cause instanceof Error ? cause.message : String(cause));
		process.exitCode = 1;
	}
}
