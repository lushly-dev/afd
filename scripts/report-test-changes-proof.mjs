/**
 * Added-test extraction, per-case failure matching, classification and proof orchestration for
 * `report-test-changes.mjs --prove-added` (Phase 6 of test-effectiveness, lushly-dev/afd#3494).
 *
 * Portable across repositories (needs only Node and git). Dynamically loads
 * `<root>/scripts/findings-prove-added.mjs` when present and otherwise uses the built-in
 * portable JS/TS engine (`./prove-added-js.mjs`, supporting Vitest and `node --test`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { maskSource } from './check-test-quarantine.mjs';
import { proveAddedJsFiles } from './prove-added-js.mjs';

const TEST_MEMBERS = new Set([
	'only',
	'skip',
	'todo',
	'fixme',
	'each',
	'concurrent',
	'sequential',
	'fails',
	'failing',
	'skipIf',
	'runIf',
	'for',
]);

function closingParen(code, open) {
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		if (code[i] === '(') depth += 1;
		else if (code[i] === ')' && --depth === 0) return i;
	}
	return code.length;
}

export const MAX_STEP_TIMEOUT = Math.floor((2 ** 31 - 1) / 1000);

export const PROOF_VERDICTS = [
	'failed-as-expected',
	'passed-without-the-change',
	'failed-otherwise',
	'could-not-replay',
	'timed-out',
];

const UNCONDITIONAL_JS_SKIPS = new Set(['skip', 'todo', 'fixme']);

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lineOffsets(text) {
	const offsets = [0];
	for (let i = 0; i < text.length; i++) if (text[i] === '\n') offsets.push(i + 1);
	return offsets;
}

function lineAt(offsets, index) {
	let lo = 0;
	let hi = offsets.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (offsets[mid] <= index) lo = mid;
		else hi = mid - 1;
	}
	return lo + 1;
}

/** Skip whitespace and JS/C++ line/block comments starting at `start`. */
function skipSpaceAndComments(text, start) {
	let i = start;
	while (i < text.length) {
		const ch = text[i];
		if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
			i += 1;
		} else if (ch === '/' && text[i + 1] === '/') {
			i += 2;
			while (i < text.length && text[i] !== '\n') i += 1;
		} else if (ch === '/' && text[i + 1] === '*') {
			i += 2;
			while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
			i += 2;
		} else {
			break;
		}
	}
	return i;
}

/** Decode a single JS/C++ string literal at `start` (skipping spaces/comments), or `{ dynamic: true }`. */
function decodeOneLiteral(text, start, { allowBacktick = true } = {}) {
	let i = skipSpaceAndComments(text, start);
	const quote = text[i];
	if (quote !== "'" && quote !== '"' && (!allowBacktick || quote !== '`')) return { dynamic: true };
	i += 1;
	let out = '';
	while (i < text.length) {
		const ch = text[i];
		if (ch === quote) return { value: out, end: i + 1 };
		if (quote === '`' && ch === '$' && text[i + 1] === '{') return { dynamic: true };
		if (ch === '\\') {
			const next = text[i + 1];
			if (next === undefined) return { dynamic: true };
			if (next === '\r' && text[i + 2] === '\n') {
				i += 3;
				continue;
			}
			if (next === '\n' || next === '\r') {
				i += 2;
				continue;
			}
			if (next === 'n') {
				out += '\n';
				i += 2;
			} else if (next === 'r') {
				out += '\r';
				i += 2;
			} else if (next === 't') {
				out += '\t';
				i += 2;
			} else if (next === 'x' && /^[0-9a-fA-F]{2}/.test(text.slice(i + 2, i + 4))) {
				out += String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 4), 16));
				i += 4;
			} else if (next === 'u' && text[i + 2] === '{') {
				const close = text.indexOf('}', i + 3);
				const hex = close === -1 ? '' : text.slice(i + 3, close);
				if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
					out += String.fromCodePoint(Number.parseInt(hex, 16));
					i = close + 1;
				} else {
					out += next;
					i += 2;
				}
			} else if (next === 'u' && /^[0-9a-fA-F]{4}/.test(text.slice(i + 2, i + 6))) {
				out += String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 6), 16));
				i += 6;
			} else {
				out += next;
				i += 2;
			}
			continue;
		}
		out += ch;
		i += 1;
	}
	return { dynamic: true };
}

/** Decode a JS title argument (must end at `,` or `)`), or adjacent C++ string literals. */
function decodeStringLiteral(text, start, { cpp = false } = {}) {
	if (cpp) {
		let pos = start;
		let combined = '';
		let found = false;
		while (true) {
			const next = skipSpaceAndComments(text, pos);
			if (text[next] !== '"') break;
			const part = decodeOneLiteral(text, next, { allowBacktick: false });
			if (part.dynamic) return { dynamic: true };
			combined += part.value;
			pos = part.end;
			found = true;
		}
		if (!found) return { dynamic: true };
		const after = skipSpaceAndComments(text, pos);
		if (
			text[after] !== ',' &&
			text[after] !== ')' &&
			text[after] !== '*' &&
			text[after] !== undefined
		)
			return { dynamic: true };
		return { value: combined, end: pos };
	}
	const lit = decodeOneLiteral(text, start);
	if (lit.dynamic) return lit;
	const after = skipSpaceAndComments(text, lit.end);
	if (text[after] !== ',' && text[after] !== ')') return { dynamic: true };
	return lit;
}

/** Blank Rust comments (including nested block comments), raw/normal strings and char literals, keeping offsets. */
function blankRust(text) {
	const out = text.split('');
	const clear = (from, to) => {
		for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
	};
	for (let i = 0; i < text.length; ) {
		const ch = text[i];
		const next = text[i + 1];
		if (ch === '/' && next === '/') {
			const end = text.indexOf('\n', i + 2);
			const to = end === -1 ? text.length : end;
			clear(i, to);
			i = to;
		} else if (ch === '/' && next === '*') {
			let depth = 1;
			let j = i + 2;
			while (j < text.length && depth > 0) {
				if (text[j] === '/' && text[j + 1] === '*') {
					depth += 1;
					j += 2;
				} else if (text[j] === '*' && text[j + 1] === '/') {
					depth -= 1;
					j += 2;
				} else j += 1;
			}
			clear(i, j);
			i = j;
		} else if ((ch === 'r' || (ch === 'b' && next === 'r')) && !/[\w$]/.test(text[i - 1] ?? '')) {
			let j = i + (ch === 'b' ? 2 : 1);
			let hashes = 0;
			while (text[j] === '#') {
				hashes += 1;
				j += 1;
			}
			if (text[j] !== '"') {
				i += 1;
				continue;
			}
			const close = `"${'#'.repeat(hashes)}`;
			const end = text.indexOf(close, j + 1);
			const to = end === -1 ? text.length : end + close.length;
			clear(i, to);
			i = to;
		} else if (ch === '"') {
			let j = i + 1;
			while (j < text.length) {
				if (text[j] === '\\') j += 2;
				else if (text[j] === '"') {
					j += 1;
					break;
				} else j += 1;
			}
			clear(i, j);
			i = j;
		} else if (ch === "'") {
			// Char literal ('a', '\n', '\x7f', '\u{1234}') vs lifetime ('a, 'static).
			const charLit = /^'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\n])'/.exec(
				text.slice(i, i + 16)
			);
			if (charLit) {
				clear(i, i + charLit[0].length);
				i += charLit[0].length;
			} else i += 1;
		} else i += 1;
	}
	return out.join('');
}

/** Blank C++ comments, raw strings `R"d(...)d"`, normal strings and char literals (ignoring `1'000` digit separators). */
function blankCpp(text) {
	const out = text.split('');
	const clear = (from, to) => {
		for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
	};
	for (let i = 0; i < text.length; ) {
		const ch = text[i];
		const next = text[i + 1];
		if (ch === '/' && next === '/') {
			const end = text.indexOf('\n', i + 2);
			const to = end === -1 ? text.length : end;
			clear(i, to);
			i = to;
		} else if (ch === '/' && next === '*') {
			const end = text.indexOf('*/', i + 2);
			const to = end === -1 ? text.length : end + 2;
			clear(i, to);
			i = to;
		} else if (ch === 'R' && next === '"' && !/[\w$]/.test(text[i - 1] ?? '')) {
			const paren = text.indexOf('(', i + 2);
			if (paren !== -1 && paren - (i + 2) <= 16 && !/[\s()\\]/.test(text.slice(i + 2, paren))) {
				const close = `)${text.slice(i + 2, paren)}"`;
				const end = text.indexOf(close, paren + 1);
				const to = end === -1 ? text.length : end + close.length;
				clear(i, to);
				i = to;
				continue;
			}
			i += 1;
		} else if (ch === '"') {
			let j = i + 1;
			while (j < text.length) {
				if (text[j] === '\\') j += 2;
				else if (text[j] === '"') {
					j += 1;
					break;
				} else j += 1;
			}
			clear(i, j);
			i = j;
		} else if (ch === "'" && !/[0-9a-fA-F]/.test(text[i - 1] ?? '')) {
			let j = i + 1;
			while (j < text.length && text[j] !== '\n') {
				if (text[j] === '\\') j += 2;
				else if (text[j] === "'") {
					j += 1;
					break;
				} else j += 1;
			}
			clear(i, j);
			i = j;
		} else i += 1;
	}
	return out.join('');
}

/** Character ranges `[open, close]` of unconditionally skipped JS/TS describe/suite blocks. */
function skippedSuiteRanges(code) {
	const ranges = [];
	const suites =
		/(?<![\w$.])(?:(?:test|it)\s*\.\s*)?([xf]?)(?:describe|suite)((?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g;
	for (const match of code.matchAll(suites)) {
		const members = [...match[2].matchAll(/[A-Za-z_$][\w$]*/g)].map((member) => member[0]);
		const unconditional =
			match[1] === 'x' || members.some((member) => UNCONDITIONAL_JS_SKIPS.has(member));
		if (!unconditional) continue;
		const open = match.index + match[0].length - 1;
		const close = closingParen(code, open);
		ranges.push([open, close]);
	}
	return ranges;
}

/** Advance past optional TypeScript generic args `<...>` and whitespace in masked `code`. */
function skipTypeArgs(code, start) {
	let next = start;
	while (next < code.length && /\s/.test(code[next])) next += 1;
	if (code[next] === '<') {
		let depth = 0;
		while (next < code.length) {
			if (code[next] === '<') depth += 1;
			else if (code[next] === '>' && --depth === 0) {
				next += 1;
				break;
			}
			next += 1;
		}
		while (next < code.length && /\s/.test(code[next])) next += 1;
	}
	return next;
}

function extractJsTestCases(text) {
	const code = maskSource(text);
	const offsets = lineOffsets(text);
	const skippedRanges = skippedSuiteRanges(code);
	const cases = [];
	const seenPos = new Set();
	// Match both `test(...)` and tagged-template `test.each\`...\`(...)`.
	const chain =
		/(?<![\w$.])([xf]?(?:it|test)|bench)((?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*(?:<[^()]*?>\s*)?([(`])/g;
	for (const match of code.matchAll(chain)) {
		if (seenPos.has(match.index)) continue;
		const members = [...match[2].matchAll(/[A-Za-z_$][\w$]*/g)].map((member) => member[0]);
		if (!members.every((member) => TEST_MEMBERS.has(member))) continue;
		const delim = match[3];
		let pos = match.index + match[0].length - 1;
		let isEach = members.includes('each') || members.includes('for');
		if (delim === '`') {
			if (!isEach) continue;
			// Advance past the masked tagged template literal (spaces between backticks) to `(`.
			let end = pos + 1;
			while (end < text.length) {
				if (text[end] === '\\') end += 2;
				else if (text[end] === '`') {
					end += 1;
					break;
				} else end += 1;
			}
			const next = skipTypeArgs(code, end);
			if (code[next] !== '(') continue;
			pos = next;
		} else {
			let last = members.at(-1);
			let consumedEach = false;
			if (last === 'skipIf' || last === 'runIf') {
				let after = skipTypeArgs(code, closingParen(code, pos) + 1);
				// Handle chained `.each(...)` / `.concurrent(...)` after `skipIf(cond)`.
				while (code[after] === '.') {
					const extra = /^\.\s*([A-Za-z_$][\w$]*)/.exec(code.slice(after));
					if (!extra || !TEST_MEMBERS.has(extra[1])) break;
					members.push(extra[1]);
					last = extra[1];
					if (extra[1] === 'each' || extra[1] === 'for') isEach = true;
					after = skipTypeArgs(code, after + extra[0].length);
				}
				if (code[after] === '`' && isEach) {
					let end = after + 1;
					while (end < text.length) {
						if (text[end] === '\\') end += 2;
						else if (text[end] === '`') {
							end += 1;
							break;
						} else end += 1;
					}
					after = skipTypeArgs(code, end);
					consumedEach = true;
				}
				if (code[after] !== '(') continue;
				pos = after;
			}
			if (isEach && !consumedEach && (last === 'each' || last === 'for')) {
				const next = skipTypeArgs(code, closingParen(code, pos) + 1);
				if (code[next] !== '(') continue;
				pos = next;
			}
		}
		seenPos.add(match.index);
		const line = lineAt(offsets, match.index);
		const inSkippedSuite = skippedRanges.some(
			([start, end]) => match.index > start && match.index < end
		);
		const skipped =
			inSkippedSuite ||
			match[1].startsWith('x') ||
			members.some((member) => UNCONDITIONAL_JS_SKIPS.has(member));
		const decoded = decodeStringLiteral(text, pos + 1);
		if (decoded.dynamic) {
			cases.push({ name: `<dynamic line ${line}>`, line, skipped, dynamic: true });
		} else {
			cases.push({
				name: decoded.value,
				line,
				skipped,
				...(isEach ? { template: true } : {}),
			});
		}
	}
	return cases;
}

const PYTHON_TWO_CHAR_PREFIX = /^(?:[rR][bBfFtT]|[bBfFtT][rR])$/;

/** Return the index of the opening quote if a Python string literal starts at `i`, else -1. */
function matchPythonStringStart(text, i) {
	const ch = text[i];
	if (ch === "'" || ch === '"') return i;
	if (/[A-Za-z0-9_]/.test(text[i - 1] ?? '')) return -1;
	const c1 = text[i + 1];
	if ((c1 === "'" || c1 === '"') && /^[rRbBuUfFtT]$/.test(ch)) return i + 1;
	const c2 = text[i + 2];
	if ((c2 === "'" || c2 === '"') && PYTHON_TWO_CHAR_PREFIX.test(`${ch}${c1}`)) return i + 2;
	return -1;
}

/** Advance past a Python f/t-string interpolation `{...}` starting right after `{`. */
function scanPythonInterpExpr(text, start, allowFormatNewline) {
	let depth = 0;
	let j = start;
	while (j < text.length) {
		const ch = text[j];
		if (ch === '#') {
			while (j < text.length && text[j] !== '\n') j += 1;
			continue;
		}
		const quotePos = matchPythonStringStart(text, j);
		if (quotePos !== -1) {
			j = scanPythonString(text, j, quotePos);
			continue;
		}
		if (ch === '(' || ch === '[' || ch === '{') {
			depth += 1;
			j += 1;
		} else if (ch === ')' || ch === ']') {
			if (depth > 0) depth -= 1;
			j += 1;
		} else if (ch === '}') {
			if (depth === 0) return j + 1;
			depth -= 1;
			j += 1;
		} else if (ch === ':' && depth === 0) {
			// Format specifier: `#` is a format flag here, not a comment; `{...}` may nest.
			j += 1;
			while (j < text.length) {
				if (text[j] === '\\' && text[j + 1] === '\r' && text[j + 2] === '\n') {
					j += 3;
					continue;
				}
				if (text[j] === '\\' && text[j + 1] === '\n') {
					j += 2;
					continue;
				}
				if (!allowFormatNewline && text[j] === '\n') return j;
				if (text[j] === '{') {
					j = scanPythonInterpExpr(text, j + 1, allowFormatNewline);
				} else if (text[j] === '}') {
					return j + 1;
				} else if (
					text[j] === '\\' &&
					(text[j + 1] === '\\' || text[j + 1] === '"' || text[j + 1] === "'")
				) {
					j += 2;
				} else {
					j += 1;
				}
			}
			return j;
		} else {
			j += 1;
		}
	}
	return j;
}

/** Advance past a Python string literal starting at `start` whose opening quote is at `quotePos`. */
function scanPythonString(text, start, quotePos) {
	const prefix = text.slice(start, quotePos).toLowerCase();
	const isRaw = prefix.includes('r');
	const isInterp = prefix.includes('f') || prefix.includes('t');
	const quote = text[quotePos];
	const triple = text[quotePos + 1] === quote && text[quotePos + 2] === quote;
	let j = quotePos + (triple ? 3 : 1);
	while (j < text.length) {
		const ch = text[j];
		if (!triple && ch === '\n') return j;
		if (ch === '\\') {
			if (!isRaw && isInterp && text[j + 1] === 'N' && text[j + 2] === '{') {
				let k = j + 3;
				while (k < text.length && text[k] !== '}' && (triple || text[k] !== '\n')) k += 1;
				j = k < text.length && text[k] === '}' ? k + 1 : k;
				continue;
			}
			if (text[j + 1] === '\r' && text[j + 2] === '\n') {
				j += 3;
				continue;
			}
			if (isInterp && text[j + 1] === '{') {
				j += 1;
				continue;
			}
			j += Math.min(2, text.length - j);
			continue;
		}
		if (isInterp && ch === '{') {
			if (text[j + 1] === '{') {
				j += 2;
				continue;
			}
			j = scanPythonInterpExpr(text, j + 1, triple);
			continue;
		}
		if (triple) {
			if (ch === quote && text[j + 1] === quote && text[j + 2] === quote) return j + 3;
		} else if (ch === quote) {
			return j + 1;
		}
		j += 1;
	}
	return j;
}

/** Blank Python comments and string literals (including triple-quoted, raw and f/t-strings), keeping line structure. */
function blankPython(text) {
	const out = text.split('');
	const clear = (from, to) => {
		for (let k = from; k < to; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
	};
	for (let i = 0; i < text.length; ) {
		const ch = text[i];
		if (ch === '#') {
			const end = text.indexOf('\n', i + 1);
			const to = end === -1 ? text.length : end;
			clear(i, to);
			i = to;
			continue;
		}
		const quotePos = matchPythonStringStart(text, i);
		if (quotePos !== -1) {
			const to = scanPythonString(text, i, quotePos);
			clear(i, to);
			i = to;
			continue;
		}
		i += 1;
	}
	return out.join('');
}

function extractPythonTestCases(text) {
	const code = blankPython(text);
	const cases = [];
	const classes = [];
	let pendingSkip = false;
	let inDecorator = false;
	let decoratorParens = 0;
	let moduleSkipped = false;
	const lines = code.split('\n');
	for (let i = 0; i < lines.length; i++) {
		const stripped = lines[i].replace(/\r$/, '');
		const trimmed = stripped.trim();
		if (!trimmed) continue;
		if (inDecorator) {
			for (const ch of stripped) {
				if (ch === '(' || ch === '[' || ch === '{') decoratorParens += 1;
				else if (ch === ')' || ch === ']' || ch === '}')
					decoratorParens = Math.max(0, decoratorParens - 1);
			}
			if (decoratorParens === 0) inDecorator = false;
			continue;
		}
		const indent = stripped
			.slice(0, stripped.length - stripped.trimStart().length)
			.replaceAll('\t', '    ').length;
		while (classes.length > 0 && indent <= classes.at(-1).indent) classes.pop();
		if (
			indent === 0 &&
			/^pytestmark\s*=/.test(trimmed) &&
			/\bpytest\.mark\.skip\b(?!if\b)/.test(trimmed)
		) {
			moduleSkipped = true;
			continue;
		}
		if (trimmed.startsWith('@')) {
			if (/^@(?:pytest\.mark\.skip\b(?!if\b)|unittest\.skip\s*\(|skip\s*\()/.test(trimmed))
				pendingSkip = true;
			let depth = 0;
			for (const ch of stripped) {
				if (ch === '(' || ch === '[' || ch === '{') depth += 1;
				else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
			}
			if (depth > 0) {
				inDecorator = true;
				decoratorParens = depth;
			}
			continue;
		}
		const cls = /^class\s+([A-Za-z_]\w*)\b/.exec(trimmed);
		if (cls) {
			classes.push({ indent, name: cls[1], skipped: pendingSkip });
			pendingSkip = false;
			continue;
		}
		const fn = /^(?:async\s+)?def\s+(test\w*)\s*\(/.exec(trimmed);
		if (fn) {
			const prefix = classes.map((entry) => entry.name).join('::');
			const classSkipped = classes.some((entry) => entry.skipped);
			cases.push({
				name: prefix ? `${prefix}::${fn[1]}` : fn[1],
				line: i + 1,
				skipped: moduleSkipped || pendingSkip || classSkipped,
			});
			pendingSkip = false;
			continue;
		}
		pendingSkip = false;
	}
	return cases;
}

function extractRustTestCases(text) {
	const code = blankRust(text);
	const offsets = lineOffsets(text);
	const cases = [];
	const attrEnd = (start) => {
		let depth = 0;
		for (let i = start; i < code.length; i++) {
			if (code[i] === '[') depth += 1;
			else if (code[i] === ']' && --depth === 0) return i + 1;
		}
		return code.length;
	};
	// The inline modules, whose names cargo prints before a case's: `one::adds`.
	const modules = [];
	for (const match of code.matchAll(/\bmod\s+((?:r#)?[A-Za-z_]\w*)\s*\{/g)) {
		let depth = 0;
		let end = match.index + match[0].length - 1;
		for (; end < code.length; end++) {
			if (code[end] === '{') depth += 1;
			else if (code[end] === '}' && --depth === 0) break;
		}
		modules.push({ name: match[1], start: match.index, end });
	}
	const testAttr = /#\[(?:[\w:]+::)?test\b/g;
	for (const match of code.matchAll(testAttr)) {
		let skipped = false;
		const beforeSlice = code.slice(Math.max(0, match.index - 400), match.index);
		const leadingAttrs = /(?:\s*#\[[^\]]*\])*\s*$/.exec(beforeSlice)?.[0] ?? '';
		if (/#\[ignore\b/.test(leadingAttrs)) skipped = true;
		let pos = attrEnd(match.index);
		while (pos < code.length) {
			while (pos < code.length && /\s/.test(code[pos])) pos += 1;
			if (code[pos] === '#' && code[pos + 1] === '[') {
				const end = attrEnd(pos);
				if (/#\[ignore\b/.test(code.slice(pos, end))) skipped = true;
				pos = end;
				continue;
			}
			break;
		}
		const fnMatch =
			/^(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_]\w*)\s*[<(]/.exec(
				text.slice(pos)
			);
		if (!fnMatch) continue;
		const path = [
			...modules.filter(({ start, end }) => start < pos && pos < end).map(({ name }) => name),
			fnMatch[1],
		].join('::');
		cases.push({ name: fnMatch[1], line: lineAt(offsets, pos), skipped, path });
	}
	return cases;
}

/** Index of the first top-level `,` inside `(open, close)` in blanked C++ `code`, respecting `<>`/`()`. */
function topLevelComma(code, open, close) {
	let parens = 0;
	let angles = 0;
	for (let i = open + 1; i < close; i++) {
		const ch = code[i];
		if (ch === '(' || ch === '[') parens += 1;
		else if (ch === ')' || ch === ']') parens -= 1;
		else if (ch === '<') angles += 1;
		else if (ch === '>' && angles > 0) angles -= 1;
		else if (ch === ',' && parens === 0 && angles === 0) return i;
	}
	return -1;
}

function extractCppTestCases(text) {
	const code = blankCpp(text);
	const offsets = lineOffsets(text);
	const cases = [];
	const macro =
		/\b(TEST_CASE_FIXTURE|TEST_CASE_TEMPLATE|TEMPLATE_TEST_CASE|TEST_CASE|SCENARIO|TEST_F|TEST_P|TEST)\s*\(/g;
	for (const match of code.matchAll(macro)) {
		const kind = match[1];
		const open = match.index + match[0].length - 1;
		const close = closingParen(code, open);
		const inside = text.slice(open + 1, close);
		const line = lineAt(offsets, match.index);
		if (kind === 'TEST' || kind === 'TEST_F' || kind === 'TEST_P') {
			const pair = /^\s*([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)/.exec(inside);
			if (!pair) continue;
			const skipped = pair[1].startsWith('DISABLED_') || pair[2].startsWith('DISABLED_');
			cases.push({
				name: `${pair[1]}.${pair[2]}`,
				line,
				skipped,
				...(kind === 'TEST_P' ? { parameterized: true } : {}),
			});
			continue;
		}
		let nameStart = open + 1;
		if (kind === 'TEST_CASE_FIXTURE') {
			const comma = topLevelComma(code, open, close);
			if (comma === -1) continue;
			nameStart = comma + 1;
		}
		const decoded = decodeStringLiteral(text, nameStart, { cpp: true });
		const skipped = /\[\.[^\]"\n]*\]|\[!(?:mayfail|shouldfail)\]|doctest::skip\s*\(/.test(inside);
		const isTemplate = kind === 'TEST_CASE_TEMPLATE' || kind === 'TEMPLATE_TEST_CASE';
		if (decoded.dynamic) {
			cases.push({ name: `<dynamic line ${line}>`, line, skipped, dynamic: true });
		} else {
			cases.push({
				name: decoded.value,
				line,
				skipped,
				...(isTemplate ? { template: true } : {}),
			});
		}
	}
	return cases;
}

function extractScenarioCases(text, file = '') {
	const match = /^\s*name\s*:\s*(.+)$/m.exec(text);
	const raw = match ? match[1].trim().replace(/^["']|["']$/g, '') : file || '<scenario>';
	return [{ name: raw, line: 1, skipped: false }];
}

/** Extract test case declarations from `text` for `language`. */
export function extractTestCases(language, text, file = '') {
	if (!text) return [];
	if (language.name === 'JavaScript') return extractJsTestCases(text);
	if (language.name === 'Python') return extractPythonTestCases(text);
	if (language.name === 'Rust') return extractRustTestCases(text);
	if (language.name === 'C++') return extractCppTestCases(text);
	if (language.name === 'Scenario') return extractScenarioCases(text, file);
	return [];
}

/** Test cases present in `after` that were not present in `before`. */
export function addedTestCases(file, language, before, after) {
	if (after === undefined) return [];
	const beforeCases = before === undefined ? [] : extractTestCases(language, before, file);
	const afterCases = extractTestCases(language, after, file);
	if (language.name === 'Scenario') {
		return before === undefined
			? afterCases.map((entry) => ({ file, language: language.name, ...entry }))
			: [];
	}
	const beforeCounts = new Map();
	let beforeDynamic = 0;
	for (const entry of beforeCases) {
		if (entry.dynamic) beforeDynamic += 1;
		else beforeCounts.set(entry.name, (beforeCounts.get(entry.name) ?? 0) + 1);
	}
	const added = [];
	for (const entry of afterCases) {
		if (entry.dynamic) {
			if (beforeDynamic > 0) {
				beforeDynamic -= 1;
				continue;
			}
		} else {
			const seen = beforeCounts.get(entry.name) ?? 0;
			if (seen > 0) {
				beforeCounts.set(entry.name, seen - 1);
				continue;
			}
		}
		added.push({ file, language: language.name, ...entry });
	}
	return added;
}

/** Convert a Vitest/Jest `it.each` template string (`handles %s`, `handles %p`, `handles $name`) into a RegExp. */
function templateToRegExp(template) {
	const parts = template.split(/(%[sdifjop$#%]|\$(?:#|[A-Za-z_][\w.]*))/g);
	const body = parts
		.map((part, index) => {
			if (index % 2 === 0) return escapeRegExp(part);
			return part === '%%' ? '%' : '.*?';
		})
		.join('');
	return new RegExp(`^${body}$`, 's');
}

/** Split a failing-test reader line into path-stripped title candidates, preserving `\` inside titles. */
function splitReaderCase(raw, rels, language) {
	let rest = raw;
	for (const rel of rels) {
		const winRel = rel.replaceAll('/', '\\');
		const atPosix = raw.indexOf(rel);
		const atWin = raw.indexOf(winRel);
		if (atPosix !== -1) {
			rest = raw.slice(atPosix + rel.length);
			break;
		}
		if (atWin !== -1) {
			rest = raw.slice(atWin + winRel.length);
			break;
		}
	}
	const trimmed = rest
		.replace(/^:\d+:\d+:\s*/, '')
		.replace(/^::/, '')
		.replace(/^\s*>\s*/, '')
		.trim();
	const withoutProject = trimmed.replace(/\s+\[[^\]]*\]$/, '').trim();
	const sep = language === 'JavaScript' ? ' > ' : language === 'Python' ? '::' : / > |::/;
	const leafOf = (value) => value.split(sep).at(-1).trim();
	return {
		raw,
		rest: trimmed,
		leaf: leafOf(trimmed),
		noProjectRest: withoutProject,
		noProjectLeaf: leafOf(withoutProject),
	};
}

function caseMatchesFailure(testCase, rels, failureName, pattern) {
	const { raw, rest, leaf, noProjectRest, noProjectLeaf } = splitReaderCase(
		failureName,
		rels,
		testCase.language
	);
	if (testCase.language === 'JavaScript') {
		const candidates = [leaf, rest, noProjectLeaf, noProjectRest];
		return pattern
			? candidates.some((candidate) => pattern.test(candidate))
			: candidates.includes(testCase.name);
	}
	if (testCase.language === 'Python') {
		const stripParam = (value) => value.replace(/\[[^\]]*\]$/, '');
		const strippedRest = stripParam(rest);
		const strippedLeaf = stripParam(leaf);
		return testCase.name.includes('::')
			? strippedRest === testCase.name || strippedRest.endsWith(`::${testCase.name}`)
			: strippedLeaf === testCase.name || strippedRest === testCase.name;
	}
	if (testCase.language === 'Rust') {
		// By its path in the file: sibling modules may each hold a case of one name.
		const name = testCase.path ?? testCase.name;
		return raw === name || raw.endsWith(`::${name}`) || raw.endsWith(`: ${name}`);
	}
	if (testCase.language === 'C++') {
		const alt = testCase.name.replace('.', '::');
		const stripPrefix = raw.includes(': ') ? raw.slice(raw.indexOf(': ') + 2) : raw;
		if (
			raw === testCase.name ||
			stripPrefix === testCase.name ||
			raw.endsWith(`: ${testCase.name}`) ||
			raw.endsWith(`.${testCase.name}`) ||
			raw.endsWith(`::${testCase.name}`) ||
			raw === alt ||
			raw.endsWith(`: ${alt}`)
		)
			return true;
		if (
			testCase.parameterized &&
			(stripPrefix.startsWith(`${testCase.name}/`) ||
				stripPrefix.includes(`/${testCase.name}/`) ||
				stripPrefix.endsWith(`/${testCase.name}`))
		)
			return true;
		if (
			testCase.template &&
			(stripPrefix.startsWith(`${testCase.name}<`) || stripPrefix.startsWith(`${testCase.name} - `))
		)
			return true;
		return false;
	}
	return raw === testCase.name || raw.includes(testCase.file);
}

/** Return all indices in `failingNames` matching `testCase`. */
export function matchAllAddedCaseFailures(testCase, rels, failingNames) {
	const pattern =
		testCase.language === 'JavaScript' && testCase.template
			? templateToRegExp(testCase.name)
			: null;
	const indices = [];
	for (let i = 0; i < failingNames.length; i++) {
		if (caseMatchesFailure(testCase, rels, failingNames[i], pattern)) indices.push(i);
	}
	return indices;
}

/** Return the first index in `failingNames` matching `testCase`, or -1. */
export function matchAddedCaseToFailures(testCase, rels, failingNames) {
	return matchAllAddedCaseFailures(testCase, rels, failingNames)[0] ?? -1;
}

/** Classify each added test case in `file` from the proof engine's per-file result. */
export function classifyAddedCasesForFile(file, cases, proofEntry, { beforeCases = [] } = {}) {
	const check = proofEntry?.check ?? null;
	const failedNames = proofEntry?.failedCases ?? proofEntry?.cases ?? [];
	const skippedNames = proofEntry?.skippedCases ?? [];
	const addedFailures =
		proofEntry?.addedCases !== undefined
			? proofEntry.addedCases
			: proofEntry?.result === 'failed-as-expected'
				? failedNames
				: [];
	const rels = proofEntry?.rels ?? [file];
	const baseResult = proofEntry?.result;
	const baseWhy = proofEntry?.why;
	const matchedAddedIndices = new Set();

	// Mark any failure in `addedFailures` that matches a pre-existing base case so a strengthened
	// old case can never falsely credit an added dynamic test.
	for (const prior of beforeCases) {
		if (prior.dynamic) continue;
		for (const idx of matchAllAddedCaseFailures({ ...prior, file }, rels, addedFailures))
			matchedAddedIndices.add(idx);
	}

	const results = cases.map((entry) => {
		const base = {
			file: entry.file,
			language: entry.language,
			name: entry.name,
			line: entry.line,
			check,
		};
		if (entry.skipped) {
			return { ...base, result: 'could-not-replay', why: 'skipped test case did not run' };
		}
		if (!proofEntry) {
			return { ...base, result: 'could-not-replay', why: 'no proof result returned for this file' };
		}
		if (baseResult === 'failed-otherwise') {
			return { ...base, result: 'failed-otherwise', ...(baseWhy ? { why: baseWhy } : {}) };
		}
		// A check stopped at the proof's time limit is neither a pass nor a catch.
		if (baseResult === 'timed-out') {
			return { ...base, result: 'timed-out', ...(baseWhy ? { why: baseWhy } : {}) };
		}
		if (
			baseResult === 'could-not-replay' &&
			failedNames.length === 0 &&
			skippedNames.length === 0
		) {
			return { ...base, result: 'could-not-replay', ...(baseWhy ? { why: baseWhy } : {}) };
		}
		const [skippedAt] = entry.dynamic ? [] : matchAllAddedCaseFailures(entry, rels, skippedNames);
		if (
			skippedAt !== undefined &&
			matchAllAddedCaseFailures(entry, rels, failedNames).length === 0
		) {
			return {
				...base,
				result: 'could-not-replay',
				why:
					proofEntry.skippedWhy?.[skippedNames[skippedAt]] ??
					'the case was skipped at run time on the base source',
			};
		}
		if (baseResult === 'could-not-replay' && failedNames.length === 0) {
			return { ...base, result: 'could-not-replay', ...(baseWhy ? { why: baseWhy } : {}) };
		}
		if (baseResult === 'passed-without-the-change') {
			return {
				...base,
				result: 'passed-without-the-change',
				why: baseWhy ?? 'the test passed on the base source',
			};
		}
		if (entry.dynamic) return { ...base, _dynamic: true };
		const matchedAdded = matchAllAddedCaseFailures(entry, rels, addedFailures);
		for (const idx of matchedAdded) matchedAddedIndices.add(idx);
		const matchedAny =
			matchedAdded.length > 0 || matchAllAddedCaseFailures(entry, rels, failedNames).length > 0;
		if (matchedAny) return { ...base, result: 'failed-as-expected' };
		return {
			...base,
			result: 'passed-without-the-change',
			why:
				baseResult === 'could-not-replay'
					? 'the case passed on the base source while only pre-existing cases failed'
					: 'the case passed on the base source while other cases failed',
		};
	});

	const dynamicEntries = results.filter((entry) => entry._dynamic);
	const unexplainedAdded = addedFailures.filter((_, index) => !matchedAddedIndices.has(index));
	const canCreditSingleDynamic =
		baseResult === 'failed-as-expected' &&
		dynamicEntries.length === 1 &&
		unexplainedAdded.length > 0;
	return results.map((entry) => {
		if (!entry._dynamic) return entry;
		const { _dynamic: _, ...rest } = entry;
		if (canCreditSingleDynamic) return { ...rest, result: 'failed-as-expected' };
		return {
			...rest,
			result: 'could-not-replay',
			why: 'dynamic test title could not be uniquely matched to a failing case',
		};
	});
}

/** Collect all added test cases (and base cases per file) changed between `mergeBase` and `head` (or worktree). */
export function collectAddedTestCasesWith({
	root = process.cwd(),
	base,
	head,
	mergeBase,
	languages,
	gitRunner,
	changedFiles,
}) {
	const git = gitRunner(root);
	let resolvedBase = mergeBase;
	if (!resolvedBase) {
		try {
			resolvedBase = git(['merge-base', base, head ?? 'HEAD']).trim();
		} catch {
			throw new Error(
				`Cannot find a merge base between ${base} and ${head ?? 'HEAD'}. Fetch the base (git fetch origin main) or pass --base.`
			);
		}
	}
	const attempt = (load) => {
		try {
			return load();
		} catch {
			return undefined;
		}
	};
	const readBefore = (path) => attempt(() => git(['show', `${resolvedBase}:${path}`]));
	const readAfter = (path) =>
		attempt(() =>
			head ? git(['show', `${head}:${path}`]) : readFileSync(resolve(root, path), 'utf8')
		);

	const cases = [];
	const beforeByFile = new Map();
	for (const change of changedFiles(git, resolvedBase, head)) {
		const { status, from, to } = change;
		if (status === 'D') continue;
		const added = status === 'A' || status === 'C';
		const candidates = languages.filter(
			(language) => language.owns(to) || (!added && language.owns(from))
		);
		if (candidates.length === 0) continue;
		const before = added ? undefined : readBefore(from);
		const after = readAfter(to);
		if (after === undefined) continue;
		const texts = [before, after].filter((text) => text !== undefined);
		const language = candidates.find((candidate) => !candidate.holds || candidate.holds(texts));
		if (!language) continue;
		if (before !== undefined) {
			beforeByFile.set(
				to,
				extractTestCases(language, before, from).map((entry) => ({
					...entry,
					language: language.name,
				}))
			);
		}
		cases.push(...addedTestCases(to, language, before, after));
	}
	return { mergeBase: resolvedBase, cases, beforeByFile };
}

/**
 * Prove every test case added between `base` (`mergeBase`) and `head` (or working tree) against
 * the base's source. Uses `prover` when injected, else `<root>/scripts/findings-prove-added.mjs`
 * when present, else the built-in portable JS/TS engine (`proveAddedJsFiles`).
 */
export async function proveAddedTestsWith({
	root = process.cwd(),
	base,
	head,
	mergeBase,
	withPaths = [],
	timeoutSeconds,
	prover,
	err = () => {},
	languages,
	gitRunner,
	changedFiles,
}) {
	if (
		timeoutSeconds !== undefined &&
		(!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_STEP_TIMEOUT)
	) {
		throw new Error(`--timeout takes a whole number of seconds, from 1 to ${MAX_STEP_TIMEOUT}.`);
	}
	const {
		mergeBase: resolvedBase,
		cases,
		beforeByFile,
	} = collectAddedTestCasesWith({
		root,
		base,
		head,
		mergeBase,
		languages,
		gitRunner,
		changedFiles,
	});
	const summary = Object.fromEntries([
		['total', cases.length],
		...PROOF_VERDICTS.map((verdict) => [verdict, 0]),
	]);
	if (cases.length === 0) {
		return {
			base: resolvedBase,
			head: head ?? 'working tree',
			summary,
			cases: [],
			logs: [],
			notes: [],
		};
	}

	const byFileCases = new Map();
	for (const entry of cases) {
		if (!byFileCases.has(entry.file)) byFileCases.set(entry.file, []);
		byFileCases.get(entry.file).push(entry);
	}
	const runnableFiles = [...byFileCases.entries()]
		.filter(([, fileCases]) => fileCases.some((entry) => !entry.skipped))
		.map(([file]) => file);

	let byFileResults = new Map();
	let logs = [];
	let notes = [];
	let interrupted = false;
	const failAll = (why) => {
		for (const file of runnableFiles)
			byFileResults.set(file, {
				check: null,
				result: 'could-not-replay',
				why,
				cases: [],
				failedCases: [],
				addedCases: [],
			});
		notes.push(why);
	};
	if (runnableFiles.length > 0) {
		let runProver = prover;
		let loadError = null;
		if (!runProver) {
			const engine = join(root, 'scripts', 'findings-prove-added.mjs');
			if (existsSync(engine)) {
				try {
					const loaded = await import(pathToFileURL(engine).href);
					if (typeof loaded.proveAddedFiles === 'function') {
						runProver = loaded.proveAddedFiles;
					} else {
						loadError =
							'proof engine scripts/findings-prove-added.mjs does not export proveAddedFiles';
					}
				} catch (error) {
					loadError = `proof engine failed to load: ${error instanceof Error ? error.message : String(error)}`;
				}
			} else {
				runProver = proveAddedJsFiles;
			}
		}
		if (loadError) {
			failAll(loadError);
		} else {
			try {
				const outcome = await runProver({
					root,
					mergeBase: resolvedBase,
					head,
					files: runnableFiles,
					withPaths,
					...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
					beforeByFile,
					err,
				});
				if (outcome?.interrupted) interrupted = true;
				byFileResults =
					outcome?.byFile instanceof Map
						? outcome.byFile
						: new Map(Object.entries(outcome?.byFile ?? {}));
				logs = [...(outcome?.logs ?? [])];
				notes = [...(outcome?.notes ?? [])];
			} catch (error) {
				failAll(`proof engine failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}

	const classified = [];
	for (const [file, fileCases] of byFileCases) {
		classified.push(
			...classifyAddedCasesForFile(file, fileCases, byFileResults.get(file), {
				beforeCases: beforeByFile.get(file) ?? [],
			})
		);
	}
	for (const entry of classified) {
		if (entry.result in summary) summary[entry.result] += 1;
	}
	return {
		base: resolvedBase,
		head: head ?? 'working tree',
		summary,
		cases: classified,
		logs,
		notes,
		...(interrupted ? { interrupted: true } : {}),
	};
}

export function formatAddedProofSection(addedProof) {
	const out = ['', '### Added test proof', ''];
	const short = addedProof.base.slice(0, 12);
	const { summary, cases, logs, notes } = addedProof;
	if (summary.total === 0) {
		out.push(`No added test cases found to prove against base ${short}.`);
		return out;
	}
	out.push(
		`Proved ${summary.total} added test ${summary.total === 1 ? 'case' : 'cases'} against base ${short}: ` +
			`${summary['failed-as-expected']} failed-as-expected, ` +
			`${summary['passed-without-the-change']} passed-without-the-change, ` +
			`${summary['failed-otherwise']} failed-otherwise, ` +
			`${summary['could-not-replay']} could-not-replay, ` +
			`${summary['timed-out']} timed-out.`,
		''
	);
	for (const entry of cases) {
		const why = entry.why ? ` (${entry.why})` : '';
		out.push(`- **${entry.result}** \`${entry.file}:${entry.line}\` — \`${entry.name}\`${why}`);
	}
	if (summary['passed-without-the-change'] > 0) {
		out.push(
			'',
			'Each `passed-without-the-change` test needs a stated reason in the pull request (for example, pinning existing behaviour before a refactor); the reviewer checks it.'
		);
	}
	if (logs?.length > 0) out.push('', `The checks' output is in ${logs.join(', ')}.`);
	for (const note of notes ?? []) out.push('', `Note: ${note}`);
	return out;
}
