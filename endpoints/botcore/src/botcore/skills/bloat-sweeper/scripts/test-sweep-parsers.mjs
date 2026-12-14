/**
 * The parsers of the bloat-sweeper's test mode (`test-sweep.mjs`): lexical masking that blanks
 * strings, comments and regex literals while keeping byte offsets and newlines, the test cases and
 * titles each language declares, and the assertions, mock assertions, mock declarations and
 * coverage words a test file holds. Pure functions over one file's text.
 */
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
