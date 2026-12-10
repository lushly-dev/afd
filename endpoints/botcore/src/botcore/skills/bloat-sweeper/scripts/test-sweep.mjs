/**
 * Test-mode measurements for the bloat-sweeper skill (`sweep.mjs tests`).
 *
 * Ranks tracked test files (which `bloat` skips) by five objective signals:
 *   1. Size (line count, weighted past `file_size_warn`)
 *   2. Share of assertions on mock calls (`mockAssertions / totalAssertions`)
 *   3. Mock declarations per file (`vi.mock`, `vi.fn`, `patch`, `MagicMock`, etc.)
 *   4. Test cases duplicated across files (normalized case body; short cases also match title)
 *   5. File names or test titles that cite coverage (excluding tests of a coverage module)
 *
 * Read-only: reports candidates for folding or owner-approved retirement; deletes nothing.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import {
	areaResolver,
	churnByPath,
	comparableLines,
	countLines,
	isMeasured,
	MEASURES_SCHEMA_VERSION,
	openPullRequestsByPath,
} from './sweep.mjs';

const MEASURE_IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** Directories holding output, dependencies, generated code or snapshots: never test targets. */
const NON_TEST_SKIPPED_SEGMENTS = new Set([
	'node_modules',
	'dist',
	'build',
	'coverage',
	'vendor',
	'generated',
	'_generated',
	'__snapshots__',
]);

const FIXTURE_SEGMENTS = new Set(['fixture', 'fixtures', '__fixtures__']);
const TEST_DIR_SEGMENTS = new Set(['test', 'tests', '__tests__']);
const IGNORED_TEST_NAME = /\.d\.[cm]?ts$|\.stories\.[^.]+$/u;
const EXPLICIT_TEST_NAME =
	/\.(?:test|spec)\.[^.]+$|(?:^|\/)test_[^/]*\.(?:py|rs|cpp|cc|cxx)$|_test\.(?:py|rs|cpp|cc|cxx)$/u;
const JS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const CPP_SOURCE_EXTS = new Set(['.cpp', '.cc', '.cxx']);
const JS_SUPPORT_STEM = /^(?:index|setup|helpers?|utils?|types|mocks?|factories|constants)$/iu;

/** Minimum comparable lines in a test case body to match duplicates without matching titles. */
export const MIN_BODY_DUPLICATE_LINES = 3;
/** Mock-assertion threshold used for the summary's mock-heavy file count. */
export const HIGH_MOCK_SHARE = 0.4;
export const HIGH_MOCK_MIN_ASSERTIONS = 3;

export function detectTestLanguage(path) {
	const ext = extname(path).toLowerCase();
	if (JS_EXTS.has(ext)) return 'js';
	if (ext === '.py') return 'python';
	if (ext === '.rs') return 'rust';
	if (
		ext === '.cpp' ||
		ext === '.cc' ||
		ext === '.cxx' ||
		ext === '.hpp' ||
		ext === '.hh' ||
		ext === '.hxx' ||
		ext === '.c' ||
		ext === '.h'
	) {
		return 'cpp';
	}
	return 'other';
}

/**
 * Whether a tracked path is a test file measured by `sweep.mjs tests`.
 * Honors `[sweep] extensions` and `exclude` (including seeded Botcore skills),
 * skips output/fixture directories, and excludes support files like `conftest.py`.
 */
export function isTestFile(path, settings) {
	if (!settings.extensions.some((extension) => path.endsWith(extension))) return false;
	if (IGNORED_TEST_NAME.test(path)) return false;
	const segments = path.split('/');
	const dirs = segments.slice(0, -1);
	if (segments.some((segment) => NON_TEST_SKIPPED_SEGMENTS.has(segment))) return false;
	if (dirs.some((segment) => FIXTURE_SEGMENTS.has(segment))) return false;
	if (
		settings.exclude.some(
			(prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)
		)
	) {
		return false;
	}
	if (EXPLICIT_TEST_NAME.test(path)) return true;
	const ext = extname(path).toLowerCase();
	if (dirs.some((segment) => TEST_DIR_SEGMENTS.has(segment))) {
		if (ext === '.rs' || CPP_SOURCE_EXTS.has(ext)) return true;
		if (dirs.includes('__tests__') && JS_EXTS.has(ext)) {
			const stem = basename(path, ext);
			return !JS_SUPPORT_STEM.test(stem);
		}
	}
	return false;
}

/** Sorted areas holding measured test files; accepted by `sweep.mjs tests --area`. */
export function testAreas(paths, settings) {
	const areaOf = areaResolver(paths);
	return [...new Set(paths.filter((path) => isTestFile(path, settings)).map(areaOf))].sort();
}

// ── Lexical masking (preserves byte offsets and newlines) ────────────────────

const REGEX_PREV_KEYWORDS = new Set([
	'return',
	'throw',
	'case',
	'in',
	'of',
	'typeof',
	'void',
	'delete',
	'await',
	'yield',
	'new',
	'else',
	'do',
]);

function canStartRegex(text, pos) {
	let i = pos - 1;
	while (i >= 0 && /\s/u.test(text[i])) i--;
	if (i < 0) return true;
	const ch = text[i];
	if ('(,=:[!&|?{};~+-*%^<>'.includes(ch)) return true;
	if (/[A-Za-z0-9_$]/u.test(ch)) {
		let start = i;
		while (start > 0 && /[A-Za-z0-9_$]/u.test(text[start - 1])) start--;
		return REGEX_PREV_KEYWORDS.has(text.slice(start, i + 1));
	}
	return false;
}

function maskJs(contents) {
	const out = [];
	const len = contents.length;
	let i = 0;
	const templateBraces = [];

	const pushBlank = (ch) => out.push(ch === '\n' ? '\n' : ' ');

	while (i < len) {
		const ch = contents[i];
		const next = contents[i + 1];

		if (templateBraces.length > 0 && ch === '}' && templateBraces.at(-1) === 0) {
			templateBraces.pop();
			out.push('}');
			i++;
			while (i < len) {
				const tc = contents[i];
				if (tc === '\\' && i + 1 < len) {
					pushBlank(tc);
					pushBlank(contents[i + 1]);
					i += 2;
				} else if (tc === '$' && contents[i + 1] === '{') {
					out.push('$', '{');
					templateBraces.push(0);
					i += 2;
					break;
				} else if (tc === '`') {
					out.push('`');
					i++;
					break;
				} else {
					pushBlank(tc);
					i++;
				}
			}
			continue;
		}

		if (ch === '/' && next === '/') {
			while (i < len && contents[i] !== '\n') {
				out.push(' ');
				i++;
			}
			continue;
		}
		if (ch === '/' && next === '*') {
			out.push(' ', ' ');
			i += 2;
			while (i < len) {
				if (contents[i] === '*' && contents[i + 1] === '/') {
					out.push(' ', ' ');
					i += 2;
					break;
				}
				pushBlank(contents[i]);
				i++;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			const quote = ch;
			// Peek ahead: only mask if a closing quote appears before an unescaped newline
			// (avoids masking across JSX text apostrophes like `Don't`).
			let scan = i + 1;
			let closed = false;
			while (scan < len && contents[scan] !== '\n') {
				if (contents[scan] === '\\' && scan + 1 < len && contents[scan + 1] !== '\n') {
					scan += 2;
				} else if (contents[scan] === quote) {
					closed = true;
					break;
				} else {
					scan++;
				}
			}
			if (!closed) {
				out.push(ch);
				i++;
				continue;
			}
			out.push(quote);
			i++;
			while (i < scan) {
				pushBlank(contents[i]);
				i++;
			}
			out.push(quote);
			i++;
			continue;
		}
		if (ch === '`') {
			out.push('`');
			i++;
			while (i < len) {
				const tc = contents[i];
				if (tc === '\\' && i + 1 < len) {
					pushBlank(tc);
					pushBlank(contents[i + 1]);
					i += 2;
				} else if (tc === '$' && contents[i + 1] === '{') {
					out.push('$', '{');
					templateBraces.push(0);
					i += 2;
					break;
				} else if (tc === '`') {
					out.push('`');
					i++;
					break;
				} else {
					pushBlank(tc);
					i++;
				}
			}
			continue;
		}
		if (ch === '/' && contents[i - 1] !== '<' && next !== '>' && canStartRegex(contents, i)) {
			// Only commit a regex mask when a closing `/` appears on the same line
			// (avoids mistaking JSX closing/self-closing tags or division for a regex literal).
			let scan = i + 1;
			let inClass = false;
			let closed = -1;
			while (scan < len && contents[scan] !== '\n') {
				const rc = contents[scan];
				if (rc === '\\' && scan + 1 < len && contents[scan + 1] !== '\n') {
					scan += 2;
				} else if (rc === '[') {
					inClass = true;
					scan++;
				} else if (rc === ']') {
					inClass = false;
					scan++;
				} else if (rc === '/' && !inClass) {
					closed = scan;
					break;
				} else {
					scan++;
				}
			}
			if (closed !== -1) {
				out.push('/');
				i++;
				while (i < closed) {
					out.push(' ');
					i++;
				}
				out.push('/');
				i++;
				while (i < len && /[a-z]/iu.test(contents[i])) {
					out.push(contents[i]);
					i++;
				}
				continue;
			}
		}
		if (templateBraces.length > 0) {
			if (ch === '{') templateBraces[templateBraces.length - 1] += 1;
			else if (ch === '}') templateBraces[templateBraces.length - 1] -= 1;
		}
		out.push(ch);
		i++;
	}
	return out.join('');
}

function maskPython(contents) {
	const out = [];
	const len = contents.length;
	let i = 0;
	const pushBlank = (ch) => out.push(ch === '\n' ? '\n' : ' ');

	while (i < len) {
		const ch = contents[i];
		if (ch === '#') {
			while (i < len && contents[i] !== '\n') {
				out.push(' ');
				i++;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			const triple = contents[i + 1] === ch && contents[i + 2] === ch;
			if (triple) {
				out.push(ch, ch, ch);
				i += 3;
				let multiline = false;
				while (i < len) {
					if (contents[i] === '\\' && i + 1 < len) {
						if (contents[i + 1] === '\n') multiline = true;
						pushBlank(contents[i]);
						pushBlank(contents[i + 1]);
						i += 2;
					} else if (contents[i] === ch && contents[i + 1] === ch && contents[i + 2] === ch) {
						// Blank a multi-line closing delimiter so column-0 `"""` does not look like a dedent.
						if (multiline) out.push(' ', ' ', ' ');
						else out.push(ch, ch, ch);
						i += 3;
						break;
					} else {
						if (contents[i] === '\n') multiline = true;
						pushBlank(contents[i]);
						i++;
					}
				}
			} else {
				out.push(ch);
				i++;
				while (i < len && contents[i] !== '\n') {
					if (contents[i] === '\\' && i + 1 < len) {
						pushBlank(contents[i]);
						pushBlank(contents[i + 1]);
						i += 2;
					} else if (contents[i] === ch) {
						out.push(ch);
						i++;
						break;
					} else {
						pushBlank(contents[i]);
						i++;
					}
				}
			}
			continue;
		}
		out.push(ch);
		i++;
	}
	return out.join('');
}

function maskCStyle(contents, { rust = false } = {}) {
	const out = [];
	const len = contents.length;
	let i = 0;
	const pushBlank = (ch) => out.push(ch === '\n' ? '\n' : ' ');

	while (i < len) {
		const ch = contents[i];
		const next = contents[i + 1];
		if (ch === '/' && next === '/') {
			while (i < len && contents[i] !== '\n') {
				out.push(' ');
				i++;
			}
			continue;
		}
		if (ch === '/' && next === '*') {
			out.push(' ', ' ');
			i += 2;
			while (i < len) {
				if (contents[i] === '*' && contents[i + 1] === '/') {
					out.push(' ', ' ');
					i += 2;
					break;
				}
				pushBlank(contents[i]);
				i++;
			}
			continue;
		}
		if (rust && (ch === 'r' || (ch === 'b' && next === 'r'))) {
			let j = ch === 'b' ? i + 2 : i + 1;
			let hashes = 0;
			while (j < len && contents[j] === '#') {
				hashes++;
				j++;
			}
			if (contents[j] === '"') {
				while (i <= j) out.push(contents[i++]);
				const close = `"${'#'.repeat(hashes)}`;
				while (i < len) {
					if (contents.startsWith(close, i)) {
						for (let k = 0; k < close.length; k++) out.push(contents[i++]);
						break;
					}
					pushBlank(contents[i++]);
				}
				continue;
			}
		}
		if (ch === '"') {
			out.push('"');
			i++;
			while (i < len) {
				if (contents[i] === '\\' && i + 1 < len) {
					pushBlank(contents[i]);
					pushBlank(contents[i + 1]);
					i += 2;
				} else if (contents[i] === '"') {
					out.push('"');
					i++;
					break;
				} else {
					pushBlank(contents[i]);
					i++;
				}
			}
			continue;
		}
		if (ch === "'") {
			// In Rust, `'a` or `'static` is a lifetime, not a char literal.
			const charMatch = /^'(?:\\.|[^'\\\n])'/u.exec(contents.slice(i, i + 6));
			if (charMatch) {
				out.push("'");
				for (let k = 1; k < charMatch[0].length - 1; k++) out.push(' ');
				out.push("'");
				i += charMatch[0].length;
				continue;
			}
		}
		out.push(ch);
		i++;
	}
	return out.join('');
}

export function maskCode(contents, lang) {
	if (lang === 'js') return maskJs(contents);
	if (lang === 'python') return maskPython(contents);
	if (lang === 'rust') return maskCStyle(contents, { rust: true });
	if (lang === 'cpp') return maskCStyle(contents, { rust: false });
	return contents;
}

// ── Balanced-delimiter helpers ───────────────────────────────────────────────

function findMatching(code, openIndex, openChar, closeChar) {
	let depth = 0;
	for (let i = openIndex; i < code.length; i++) {
		if (code[i] === openChar) depth++;
		else if (code[i] === closeChar) {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function lineNumberAt(text, offset) {
	let line = 1;
	for (let i = 0; i < offset; i++) {
		if (text[i] === '\n') line++;
	}
	return line;
}

function readJsStringLiteral(contents, start) {
	const quote = contents[start];
	if (quote !== "'" && quote !== '"' && quote !== '`') return undefined;
	let i = start + 1;
	let value = '';
	while (i < contents.length) {
		const ch = contents[i];
		if (ch === '\\' && i + 1 < contents.length) {
			value += contents[i + 1];
			i += 2;
		} else if (ch === quote) {
			return { value, end: i + 1 };
		} else {
			value += ch;
			i++;
		}
	}
	return undefined;
}

// ── Test case and title extraction ───────────────────────────────────────────

const JS_TEST_MODIFIERS = new Set(
	'only skip todo fixme each concurrent sequential fails failing skipIf runIf for'.split(' ')
);

function extractJsTests(contents, masked) {
	const cases = [];
	const titles = [];
	const re = /(?<![.$\w])(describe|suite|it|test)\b/gu;
	for (const match of masked.matchAll(re)) {
		const kind = match[1];
		let cursor = match.index + kind.length;
		let isTodo = false;
		let invalid = false;

		while (cursor < masked.length) {
			while (cursor < masked.length && /\s/u.test(masked[cursor])) cursor++;
			if (masked[cursor] !== '.') break;
			cursor++;
			while (cursor < masked.length && /\s/u.test(masked[cursor])) cursor++;
			const modMatch = /^([A-Za-z_]\w*)/u.exec(masked.slice(cursor));
			if (!modMatch || !JS_TEST_MODIFIERS.has(modMatch[1])) {
				invalid = true;
				break;
			}
			const mod = modMatch[1];
			if (mod === 'todo') isTodo = true;
			cursor += mod.length;
			while (cursor < masked.length && /\s/u.test(masked[cursor])) cursor++;
			if (
				(mod === 'each' || mod === 'for' || mod === 'skipIf' || mod === 'runIf') &&
				masked[cursor] === '('
			) {
				const closeMod = findMatching(masked, cursor, '(', ')');
				if (closeMod === -1) {
					invalid = true;
					break;
				}
				cursor = closeMod + 1;
			} else if (mod === 'each' && masked[cursor] === '`') {
				const endTick = masked.indexOf('`', cursor + 1);
				if (endTick === -1) {
					invalid = true;
					break;
				}
				cursor = endTick + 1;
			}
		}
		if (invalid) continue;
		while (cursor < masked.length && /\s/u.test(masked[cursor])) cursor++;
		if (masked[cursor] !== '(') continue;
		const callClose = findMatching(masked, cursor, '(', ')');
		if (callClose === -1) continue;

		let argPos = cursor + 1;
		while (argPos < callClose && /\s/u.test(masked[argPos])) argPos++;
		const literal = readJsStringLiteral(contents, argPos);
		const title = literal?.value;
		if (title !== undefined) titles.push(title);

		if ((kind === 'it' || kind === 'test') && !isTodo && literal !== undefined) {
			// Locate callback body inside the call arguments (after the title literal).
			const afterTitle = Math.min(literal.end, callClose);
			let bodyStart = -1;
			let bodyEnd = -1;
			const searchSlice = masked.slice(afterTitle, callClose);
			const arrowMatch = /=>\s*/u.exec(searchSlice);
			const fnMatch = /\bfunction\b[^{]*\{/u.exec(searchSlice);
			if (arrowMatch && (!fnMatch || arrowMatch.index <= fnMatch.index)) {
				const afterArrow = afterTitle + arrowMatch.index + arrowMatch[0].length;
				if (masked[afterArrow] === '{') {
					const closeBrace = findMatching(masked, afterArrow, '{', '}');
					if (closeBrace !== -1 && closeBrace < callClose) {
						bodyStart = afterArrow + 1;
						bodyEnd = closeBrace;
					}
				} else {
					bodyStart = afterArrow;
					bodyEnd = callClose;
				}
			} else if (fnMatch) {
				const openBrace = afterTitle + fnMatch.index + fnMatch[0].length - 1;
				const closeBrace = findMatching(masked, openBrace, '{', '}');
				if (closeBrace !== -1 && closeBrace < callClose) {
					bodyStart = openBrace + 1;
					bodyEnd = closeBrace;
				}
			}
			if (bodyStart !== -1 && bodyEnd >= bodyStart) {
				cases.push({
					name: title,
					line: lineNumberAt(contents, match.index),
					body: contents.slice(bodyStart, bodyEnd),
				});
			}
		}
	}
	return { cases, titles };
}

function extractPythonTests(contents, masked) {
	const cases = [];
	const titles = [];
	const rawLines = contents.split(/\r?\n/u);
	const maskedLines = masked.split(/\r?\n/u);
	const lineOffsets = [0];
	for (let pos = 0; pos < masked.length; pos++) {
		if (masked[pos] === '\n') lineOffsets.push(pos + 1);
	}

	for (let i = 0; i < maskedLines.length; i++) {
		const line = maskedLines[i];
		const classMatch = /^(\s*)class\s+(Test[A-Za-z0-9_]*)\b/u.exec(line);
		if (classMatch) {
			titles.push(classMatch[2]);
			continue;
		}
		const defMatch = /^(\s*)(?:async\s+)?def\s+(test_[A-Za-z0-9_]*)\s*\(/u.exec(line);
		if (!defMatch) continue;
		const indent = defMatch[1].length;
		const name = defMatch[2];
		titles.push(name);
		// Close the parameter list's `(...)` first so parameter type annotations (`x: int`)
		// never end the signature early; then locate the signature's trailing `:`.
		const openParen = lineOffsets[i] + defMatch[0].length - 1;
		const closeParen = findMatching(masked, openParen, '(', ')');
		if (closeParen === -1) continue;
		const colonIdx = masked.indexOf(':', closeParen + 1);
		if (colonIdx === -1) continue;
		const sigEnd = lineNumberAt(masked, colonIdx) - 1;
		const colonCol = colonIdx - lineOffsets[sigEnd];
		const inlineBody = maskedLines[sigEnd].slice(colonCol + 1).trim();
		if (inlineBody !== '') {
			cases.push({ name, line: i + 1, body: rawLines[sigEnd].slice(colonCol + 1).trim() });
			continue;
		}
		let end = sigEnd + 1;
		while (end < maskedLines.length) {
			const trimmed = maskedLines[end].trim();
			if (trimmed !== '') {
				const lineIndent = maskedLines[end].length - maskedLines[end].trimStart().length;
				if (lineIndent <= indent) break;
			}
			end++;
		}
		const body = rawLines.slice(sigEnd + 1, end).join('\n');
		cases.push({ name, line: i + 1, body });
	}
	return { cases, titles };
}

function extractRustTests(contents, masked) {
	const cases = [];
	const titles = [];
	const re =
		/#\s*\[\s*(?:[A-Za-z0-9_]+::)*test\b[^\]]*\](?:\s*#\s*\[[^\]]*\])*\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)\s*(?:<[^>]*>)?\s*\(/gu;
	for (const match of masked.matchAll(re)) {
		const name = match[1];
		titles.push(name);
		const openParen = match.index + match[0].length - 1;
		const closeParen = findMatching(masked, openParen, '(', ')');
		if (closeParen === -1) continue;
		const openBrace = masked.indexOf('{', closeParen);
		if (openBrace === -1) continue;
		const closeBrace = findMatching(masked, openBrace, '{', '}');
		if (closeBrace === -1) continue;
		cases.push({
			name,
			line: lineNumberAt(contents, match.index),
			body: contents.slice(openBrace + 1, closeBrace),
		});
	}
	return { cases, titles };
}

function extractCppTests(contents, masked) {
	const cases = [];
	const titles = [];
	const re = /\b(TEST_CASE|SCENARIO|TEST|TEST_F|TEST_P)\s*\(/gu;
	for (const match of masked.matchAll(re)) {
		const kind = match[1];
		const openParen = match.index + match[0].length - 1;
		const closeParen = findMatching(masked, openParen, '(', ')');
		if (closeParen === -1) continue;
		const header = contents.slice(openParen + 1, closeParen).trim();
		let name;
		if (kind === 'TEST_CASE' || kind === 'SCENARIO') {
			const quoted = /^"((?:[^"\\]|\\.)*)"/u.exec(header);
			name = quoted ? quoted[1] : header;
		} else {
			name = header.replace(/\s+/gu, ' ');
		}
		if (name) titles.push(name);
		let braceStart = closeParen + 1;
		while (braceStart < masked.length && /\s/u.test(masked[braceStart])) braceStart++;
		if (masked[braceStart] !== '{') continue;
		const closeBrace = findMatching(masked, braceStart, '{', '}');
		if (closeBrace === -1) continue;
		cases.push({
			name,
			line: lineNumberAt(contents, match.index),
			body: contents.slice(braceStart + 1, closeBrace),
		});
	}
	return { cases, titles };
}

export function extractTestCases(contents, lang, masked = maskCode(contents, lang)) {
	if (lang === 'js') return extractJsTests(contents, masked);
	if (lang === 'python') return extractPythonTests(contents, masked);
	if (lang === 'rust') return extractRustTests(contents, masked);
	if (lang === 'cpp') return extractCppTests(contents, masked);
	return { cases: [], titles: [] };
}

// ── Assertions & mock signals ────────────────────────────────────────────────

const JS_MOCK_MATCHER =
	/^(?:toHaveBeen(?:Called(?:Times|With|Once|ExactlyOnceWith|Before|After)?|LastCalledWith|NthCalledWith)|toHave(?:Returned(?:Times|With)?|LastReturnedWith|NthReturnedWith|Resolved(?:Times|With)?|LastResolvedWith|NthResolvedWith)|toBeCalled(?:Times|With)?|lastCalledWith|nthCalledWith)$/u;
const JS_MOCK_EXPR = /\.mock\.(?:calls|results|lastCall|callCount)\b|\bmock\.callCount\s*\(/u;
const JS_MOCK_DECL =
	/\b(?:vi\.(?:mock|doMock|spyOn|fn|stubGlobal|stubEnv)|jest\.(?:mock|doMock|spyOn|fn)|mock\.(?:method|fn|module)|sinon\.(?:stub|spy|mock|fake))\s*\(/gu;

const PY_MOCK_ASSERT_METHOD =
	/\.assert_(?:called|called_once|called_with|called_once_with|any_call|has_calls|not_called|awaited|awaited_once|awaited_with|awaited_once_with|any_await|has_awaits|not_awaited)\s*\(/gu;
const PY_MOCK_EXPR =
	/\.(?:call_count|call_args|call_args_list|called|await_count|await_args|await_args_list|awaited|mock_calls)\b/u;
const PY_MOCK_DECL =
	/(?<![.\w])(?:(?:unittest\.)?mock\.)?(?:patch(?:\.(?:object|dict|multiple))?|MagicMock|AsyncMock|Mock|PropertyMock|create_autospec)\s*\(|\bmonkeypatch\.(?:setattr|setenv|delattr|delenv|setitem|delitem)\s*\(/gu;

const RUST_ASSERT = /\b(?:debug_)?assert(?:_eq|_ne|_matches)?!\s*([([{])/gu;
const RUST_MOCK_EXPR = /\.(?:call_count|was_called|called)\b/u;
const RUST_MOCK_DECL =
	/\bmock!\s*\{|#\s*\[\s*(?:mockall::)?automock\b|\bMock[A-Z]\w*::(?:new|default)\s*\(/gu;

const CPP_EXPECT_CALL = /\bEXPECT_CALL\s*\(/gu;
const CPP_ASSERT =
	/\b(?:(?:CHECK|REQUIRE|EXPECT|ASSERT)_(?:EQ|NE|LT|LE|GT|GE|TRUE|FALSE|THROWS|NOTHROW|STREQ|STRNE|THAT|NEAR|FLOAT_EQ|DOUBLE_EQ|NO_THROW|ANY_THROW|DEATH|EXIT)|(?:CHECK|REQUIRE))\s*\(/gu;
const CPP_MOCK_DECL = /\b(?:MOCK_METHOD\d*|ON_CALL)\s*\(/gu;

function countJsAssertions(masked) {
	let total = 0;
	let mock = 0;

	const expectRe = /(?<![.$\w])expect(?:\s*\.\s*(?:soft|poll))?\s*\(/gu;
	for (const match of masked.matchAll(expectRe)) {
		const open = match.index + match[0].length - 1;
		const close = findMatching(masked, open, '(', ')');
		if (close === -1) continue;
		total++;
		const inner = masked.slice(open + 1, close);
		if (JS_MOCK_EXPR.test(inner)) {
			mock++;
			continue;
		}
		let cursor = close + 1;
		let isMockMatcher = false;
		while (cursor < masked.length) {
			const chain = /^\s*\.\s*([A-Za-z_]\w*)/u.exec(masked.slice(cursor));
			if (!chain) break;
			const prop = chain[1];
			cursor += chain[0].length;
			if (prop === 'not' || prop === 'resolves' || prop === 'rejects') continue;
			if (JS_MOCK_MATCHER.test(prop)) isMockMatcher = true;
			break;
		}
		if (isMockMatcher) mock++;
	}

	const assertRe = /(?<![.$\w])assert(?:\s*\.\s*([A-Za-z_]\w*))?\s*\(/gu;
	for (const match of masked.matchAll(assertRe)) {
		const before = masked.slice(Math.max(0, match.index - 16), match.index);
		if (/\bfunction\s*$/u.test(before)) continue;
		const open = match.index + match[0].length - 1;
		const close = findMatching(masked, open, '(', ')');
		if (close === -1) continue;
		total++;
		if (JS_MOCK_EXPR.test(masked.slice(open + 1, close))) mock++;
	}

	const customAssertRe = /(?<![.$\w])assert[A-Z]\w*\s*\(/gu;
	for (const match of masked.matchAll(customAssertRe)) {
		const before = masked.slice(Math.max(0, match.index - 16), match.index);
		if (/\bfunction\s*$/u.test(before)) continue;
		total++;
	}

	return { totalAssertions: total, mockAssertions: mock };
}

function countPythonAssertions(masked) {
	let total = 0;
	let mock = 0;

	for (const _ of masked.matchAll(PY_MOCK_ASSERT_METHOD)) {
		total++;
		mock++;
	}

	const selfAssertRe = /\bself\.assert[A-Za-z0-9_]*\s*\(/gu;
	for (const match of masked.matchAll(selfAssertRe)) {
		const open = match.index + match[0].length - 1;
		const close = findMatching(masked, open, '(', ')');
		total++;
		if (close !== -1 && PY_MOCK_EXPR.test(masked.slice(open + 1, close))) mock++;
	}

	for (const _ of masked.matchAll(/\bpytest\.(?:raises|warns)\s*\(/gu)) total++;

	const helperAssertRe = /(?<![.\w])assert_[a-z0-9_]+\s*\(/gu;
	for (const match of masked.matchAll(helperAssertRe)) {
		const before = masked.slice(Math.max(0, match.index - 12), match.index);
		if (/\bdef\s+$/u.test(before)) continue;
		total++;
	}

	const lines = masked.split(/\r?\n/u);
	for (let i = 0; i < lines.length; i++) {
		if (!/^\s*assert\b/u.test(lines[i])) continue;
		total++;
		let stmt = lines[i];
		let openParens = (stmt.match(/[([{]/gu) ?? []).length - (stmt.match(/[)\]}]/gu) ?? []).length;
		let j = i;
		while ((openParens > 0 || stmt.trimEnd().endsWith('\\')) && j + 1 < lines.length) {
			j++;
			stmt += `\n${lines[j]}`;
			openParens +=
				(lines[j].match(/[([{]/gu) ?? []).length - (lines[j].match(/[)\]}]/gu) ?? []).length;
		}
		if (PY_MOCK_EXPR.test(stmt)) mock++;
	}

	return { totalAssertions: total, mockAssertions: mock };
}

function countRustAssertions(masked) {
	let total = 0;
	let mock = 0;
	const closeFor = { '(': ')', '[': ']', '{': '}' };
	for (const match of masked.matchAll(RUST_ASSERT)) {
		const openChar = match[1];
		const open = match.index + match[0].length - 1;
		const close = findMatching(masked, open, openChar, closeFor[openChar]);
		total++;
		if (close !== -1 && RUST_MOCK_EXPR.test(masked.slice(open + 1, close))) mock++;
	}
	return { totalAssertions: total, mockAssertions: mock };
}

function countCppAssertions(masked) {
	const expectCalls = [...masked.matchAll(CPP_EXPECT_CALL)].length;
	const checks = [...masked.matchAll(CPP_ASSERT)].length;
	return { totalAssertions: checks + expectCalls, mockAssertions: expectCalls };
}

export function countAssertions(masked, lang) {
	if (lang === 'js') return countJsAssertions(masked);
	if (lang === 'python') return countPythonAssertions(masked);
	if (lang === 'rust') return countRustAssertions(masked);
	if (lang === 'cpp') return countCppAssertions(masked);
	return { totalAssertions: 0, mockAssertions: 0 };
}

export function countMockDeclarations(masked, lang) {
	if (lang === 'js') return [...masked.matchAll(JS_MOCK_DECL)].length;
	if (lang === 'python') return [...masked.matchAll(PY_MOCK_DECL)].length;
	if (lang === 'rust') return [...masked.matchAll(RUST_MOCK_DECL)].length;
	if (lang === 'cpp') return [...masked.matchAll(CPP_MOCK_DECL)].length;
	return 0;
}

// ── Coverage-citing names & titles ───────────────────────────────────────────

/** Splits camelCase, snake_case, kebab-case and prose into lowercase words and checks for "coverage". */
export function hasCoverageWord(text) {
	if (!text) return false;
	const words = text
		.replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
		.toLowerCase()
		.split(/[^a-z0-9]+/u);
	return words.includes('coverage');
}

function normalizeStem(stem) {
	return stem.toLowerCase().replace(/[_-]+/gu, '-');
}

/** Subject stem of a test file with test prefixes/suffixes stripped (`branch-coverage.test.ts` -> `branch-coverage`). */
export function testSubjectStem(path) {
	const file = basename(path);
	const dotTest = /^(.+?)\.(?:test|spec)\.[^.]+$/u.exec(file);
	if (dotTest) return dotTest[1];
	const pyPrefix = /^test_(.+?)\.(?:py|rs|cpp|cc|cxx)$/u.exec(file);
	if (pyPrefix) return pyPrefix[1];
	const suffix = /^(.+?)_test\.(?:py|rs|cpp|cc|cxx)$/u.exec(file);
	if (suffix) return suffix[1];
	return basename(file, extname(file));
}

function sourceStemsByArea(paths, settings, areaOf) {
	const map = new Map();
	for (const path of paths) {
		if (!isMeasured(path, settings)) continue;
		const area = areaOf(path);
		const stem = normalizeStem(basename(path, extname(path)));
		const stems = map.get(area) ?? new Set();
		stems.add(stem);
		map.set(area, stems);
	}
	return map;
}

// ── Duplicated cases across files ────────────────────────────────────────────

function normalizeTitle(title) {
	return title.trim().toLowerCase().replace(/\s+/gu, ' ');
}

/**
 * Finds test cases duplicated across two or more distinct files.
 * Cases with >= MIN_BODY_DUPLICATE_LINES comparable lines match by body alone;
 * shorter non-empty cases match by normalized title + body to avoid false positives.
 */
export function findDuplicatedCases(analyzedFiles) {
	const buckets = new Map();
	for (const file of analyzedFiles) {
		for (const testCase of file.cases) {
			const lines = comparableLines(testCase.body);
			if (lines.length === 0) continue;
			const bodyKey = lines.map(({ text }) => text).join('\n');
			const key =
				lines.length >= MIN_BODY_DUPLICATE_LINES
					? `body:${bodyKey}`
					: `short:${normalizeTitle(testCase.name)}\n${bodyKey}`;
			const bucket = buckets.get(key) ?? {
				lines: lines.length,
				places: [],
				files: new Set(),
			};
			bucket.places.push({ path: file.path, line: testCase.line, name: testCase.name });
			bucket.files.add(file.path);
			buckets.set(key, bucket);
		}
	}

	const groups = [];
	const perFileCounts = new Map();
	for (const bucket of buckets.values()) {
		if (bucket.files.size < 2) continue;
		const files = [...bucket.files].sort();
		const places = [...bucket.places].sort(
			(a, b) => a.path.localeCompare(b.path) || a.line - b.line
		);
		groups.push({
			files,
			lines: bucket.lines,
			sampleName: places[0].name,
			places,
		});
		for (const place of bucket.places) {
			perFileCounts.set(place.path, (perFileCounts.get(place.path) ?? 0) + 1);
		}
	}

	groups.sort(
		(a, b) =>
			b.files.length - a.files.length || b.lines - a.lines || a.files[0].localeCompare(b.files[0])
	);
	return { groups, perFileCounts };
}

// ── File analysis and ranking ────────────────────────────────────────────────

export function analyzeTestFile({
	path,
	contents,
	area = '.',
	churn = 0,
	openPullRequests = [],
	isCoverageModule = false,
}) {
	const lang = detectTestLanguage(path);
	const lines = countLines(contents);
	const masked = maskCode(contents, lang);
	const { totalAssertions, mockAssertions } = countAssertions(masked, lang);
	const mockDeclarations = countMockDeclarations(masked, lang);
	const { cases, titles } = extractTestCases(contents, lang, masked);
	const mockAssertionShare =
		totalAssertions > 0 ? Math.round((mockAssertions / totalAssertions) * 1000) / 1000 : 0;
	const coverageFileName = !isCoverageModule && hasCoverageWord(testSubjectStem(path));
	const coverageTitles = isCoverageModule
		? 0
		: titles.filter((title) => hasCoverageWord(title)).length;
	return {
		path,
		area,
		lang,
		lines,
		churn,
		openPullRequests,
		totalAssertions,
		mockAssertions,
		mockAssertionShare,
		mockDeclarations,
		caseCount: cases.length,
		cases,
		coverageFileName,
		coverageTitles,
		duplicatedCases: 0,
	};
}

/**
 * Objective composite score combining all five signals so the worst test-bloat
 * candidates rank first. Every underlying signal is printed alongside the score.
 */
export function scoreTestFile(file, threshold = 500) {
	const limit = Math.max(1, threshold);
	const sizePoints = Math.min(20, (file.lines / limit) * 2 + Math.max(0, file.lines - limit) / 250);
	const mockAssertPoints =
		file.mockAssertions >= HIGH_MOCK_MIN_ASSERTIONS
			? file.mockAssertionShare * 10
			: file.mockAssertionShare * file.mockAssertions;
	const mockDeclPoints = Math.min(file.mockDeclarations, 40) * 0.5;
	const dupPoints = file.duplicatedCases * 3;
	const coveragePoints = (file.coverageFileName ? 8 : 0) + Math.min(file.coverageTitles, 10) * 1.5;
	return (
		Math.round((sizePoints + mockAssertPoints + mockDeclPoints + dupPoints + coveragePoints) * 10) /
		10
	);
}

export function rankTestFiles(analyzedFiles, threshold = 500) {
	return analyzedFiles
		.map((file) => {
			const { cases: _cases, ...summary } = file;
			return { ...summary, score: scoreTestFile(file, threshold) };
		})
		.sort((a, b) => b.score - a.score || b.lines - a.lines || a.path.localeCompare(b.path));
}

export function measureTests(
	root,
	settings,
	area,
	paths,
	{ head = 'HEAD', date = new Date().toISOString().slice(0, 10) } = {}
) {
	const areaOf = areaResolver(paths);
	const testPaths = paths.filter(
		(path) => isTestFile(path, settings) && existsSync(join(root, path))
	);
	if (testPaths.length === 0) {
		throw new Error('Measured no test files: check [sweep] extensions and exclude.');
	}
	const churn = churnByPath(root, settings.churnDays);
	const pulls = openPullRequestsByPath(root);
	const openPullRequests = (path) => pulls.byPath.get(path) ?? [];
	const sourceStems = sourceStemsByArea(paths, settings, areaOf);

	const analyzed = testPaths.map((path) => {
		const fileArea = areaOf(path);
		const stem = normalizeStem(testSubjectStem(path));
		const isCoverageModule = hasCoverageWord(stem) && Boolean(sourceStems.get(fileArea)?.has(stem));
		return analyzeTestFile({
			path,
			contents: readFileSync(join(root, path), 'utf8'),
			area: fileArea,
			churn: churn.get(path) ?? 0,
			openPullRequests: openPullRequests(path),
			isCoverageModule,
		});
	});

	const duplicates = findDuplicatedCases(analyzed);
	for (const file of analyzed) {
		file.duplicatedCases = duplicates.perFileCounts.get(file.path) ?? 0;
	}

	const allRanked = rankTestFiles(analyzed, settings.threshold);
	const inArea = (path) => !area || areaOf(path) === area;
	const ranked = allRanked.filter((file) => inArea(file.path));
	const free = ranked.find((file) => file.openPullRequests.length === 0);
	const duplicatedGroups = duplicates.groups
		.filter((group) => group.files.some(inArea))
		.map((group) => ({
			...group,
			places: group.places.map((place) => ({
				...place,
				openPullRequests: openPullRequests(place.path),
			})),
		}));

	const metrics = {
		date,
		head,
		threshold: settings.threshold,
		testFiles: ranked.length,
		testLines: ranked.reduce((sum, file) => sum + file.lines, 0),
		overThreshold: ranked.filter((file) => file.lines >= settings.threshold).length,
		largestLines: ranked.reduce((most, file) => Math.max(most, file.lines), 0),
		highMockFiles: ranked.filter(
			(file) =>
				file.mockAssertions >= HIGH_MOCK_MIN_ASSERTIONS &&
				file.mockAssertionShare >= HIGH_MOCK_SHARE
		).length,
		duplicatedCases: ranked.reduce((sum, file) => sum + file.duplicatedCases, 0),
		duplicatedCaseGroups: duplicatedGroups.length,
		coverageCitedFiles: ranked.filter((file) => file.coverageFileName || file.coverageTitles > 0)
			.length,
	};

	return {
		metrics,
		area: area ?? free?.area ?? null,
		pullRequestsKnown: pulls.known,
		files: ranked,
		duplicatedCaseGroups: duplicatedGroups,
	};
}

/** Build a Health `schema_version = "1.0"` measures document from a test-sweep report. */
export function toTestMeasuresDocument(report, { source = 'sweep-tests', target } = {}) {
	if (target !== undefined && !MEASURE_IDENTIFIER.test(target)) {
		throw new Error(`Invalid measure target identifier: ${target}`);
	}
	if (!MEASURE_IDENTIFIER.test(source)) {
		throw new Error(`Invalid measure source identifier: ${source}`);
	}
	const { metrics } = report;
	return {
		schema_version: MEASURES_SCHEMA_VERSION,
		source,
		...(target !== undefined ? { target } : {}),
		measures: [
			{
				key: 'test_files',
				label: 'Measured test files',
				value: metrics.testFiles,
				unit: 'files',
				direction: 'neutral',
			},
			{
				key: 'test_lines',
				label: 'Measured test lines',
				value: metrics.testLines,
				unit: 'lines',
				direction: 'neutral',
			},
			{
				key: 'test_files_over_warn',
				label: 'Test files over size warning',
				value: metrics.overThreshold,
				unit: 'files',
				direction: 'lower_is_better',
			},
			{
				key: 'largest_test_lines',
				label: 'Largest test file',
				value: metrics.largestLines,
				unit: 'lines',
				direction: 'lower_is_better',
			},
			{
				key: 'high_mock_test_files',
				label: 'Test files with >=40% mock assertions',
				value: metrics.highMockFiles,
				unit: 'files',
				direction: 'lower_is_better',
			},
			{
				key: 'duplicated_test_cases',
				label: 'Test cases duplicated across files',
				value: metrics.duplicatedCases,
				unit: 'cases',
				direction: 'lower_is_better',
			},
			{
				key: 'coverage_cited_test_files',
				label: 'Test files citing coverage in name or titles',
				value: metrics.coverageCitedFiles,
				unit: 'files',
				direction: 'lower_is_better',
			},
		],
	};
}

const heldBy = (numbers) =>
	numbers.length ? `  [open PR ${numbers.map((number) => `#${number}`).join(', ')}: skip]` : '';

function formatCoverageTag(file) {
	if (file.coverageFileName && file.coverageTitles > 0) return `name+${file.coverageTitles}t`;
	if (file.coverageFileName) return 'name';
	if (file.coverageTitles > 0) return `${file.coverageTitles}t`;
	return '-';
}

function formatMockShare(file) {
	if (file.totalAssertions === 0) return '  0% ( 0/ 0)';
	const pct = `${Math.round(file.mockAssertionShare * 100)}%`.padStart(4);
	return `${pct} (${String(file.mockAssertions).padStart(2)}/${String(file.totalAssertions).padStart(2)})`;
}

export function formatTestSweep(report, _settings, top) {
	const { metrics } = report;
	const lines = [
		`Test sweep report @ ${metrics.head} (${metrics.date})`,
		`  area: ${report.area ?? 'none: every measured test file has an open pull request'}`,
		`  test files: ${metrics.testFiles} (${metrics.testLines} lines; ${metrics.overThreshold} at or over ${metrics.threshold} lines, largest ${metrics.largestLines})`,
		`  mock-heavy files (>=${Math.round(HIGH_MOCK_SHARE * 100)}% mock assertions, >=${HIGH_MOCK_MIN_ASSERTIONS} mock asserts): ${metrics.highMockFiles}`,
		`  duplicated cases across files: ${metrics.duplicatedCases} in ${metrics.duplicatedCaseGroups} groups`,
		`  coverage-cited test files: ${metrics.coverageCitedFiles}`,
		'',
		'Ranked test candidates (size, mock assertions, mock declarations, duplicated cases, coverage signals):',
		'   score  lines  mock-assert   mocks  dups  cov     path',
		...report.files.slice(0, top).map((file) => {
			const score = file.score.toFixed(1).padStart(6);
			const fileLines = String(file.lines).padStart(5);
			const mockShare = formatMockShare(file);
			const mocks = String(file.mockDeclarations).padStart(5);
			const dups = String(file.duplicatedCases).padStart(4);
			const cov = formatCoverageTag(file).padEnd(7);
			return `  ${score}  ${fileLines}  ${mockShare}  ${mocks}  ${dups}  ${cov} ${file.path}${heldBy(file.openPullRequests)}`;
		}),
	];

	if (report.duplicatedCaseGroups.length > 0) {
		lines.push('', 'Duplicated test cases across files:');
		for (const group of report.duplicatedCaseGroups.slice(0, top)) {
			lines.push(`  ${group.files.length} files (~${group.lines} lines): "${group.sampleName}"`);
			for (const place of group.places) {
				lines.push(`      ${place.path}:${place.line}${heldBy(place.openPullRequests)}`);
			}
		}
	}

	if (!report.pullRequestsKnown) {
		lines.push('', 'Open pull requests were not read (`gh` failed): check candidates by hand.');
	}
	return lines.join('\n');
}
