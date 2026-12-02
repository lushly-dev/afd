/**
 * The proof's handling of C++ test files (lushly-dev/afd#3249): maps a C++ test source file to its
 * CMake test target and CTest registration, reads the test cases added or changed in the file,
 * builds targeted rebuild/ctest steps, and tells the finding's cases apart in CTest / framework
 * output (doctest, Catch2, GoogleTest, and per-case CTest discovery).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
	cmakeBuildStep,
	cmakeConfigureStep,
	cmakeRebuildStep,
	cppBuildEnv,
	ctestTargetStep,
	fetchContentSourceArgs,
	isCmakeConfigureStep,
} from './findings-cmake.mjs';
import { ended } from './findings-prove-classify.mjs';
import { state } from './findings-prove-step.mjs';

export * from './findings-cmake.mjs';

const MAX_CASES = 50;
const MAX_NAME = 200;

const bounded = (names) =>
	[...new Set(names)].slice(0, MAX_CASES).map((name) => name.slice(0, MAX_NAME));

// ---------------------------------------------------------------------------------------------
// Blanking C++ comments, strings and character literals (preserving offsets and line breaks).

/**
 * The C++ source with comments, raw/ordinary string literals and character literals blanked to
 * spaces, so braces, parentheses and macro names inside them are never read as code. Offsets and
 * line breaks are kept, and C++14 digit separators (`1'000`) are left alone.
 */
export function blankCpp(source) {
	const out = source.split('');
	const wipe = (from, to) => {
		for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' ';
	};
	let i = 0;
	while (i < source.length) {
		const c = source[i];
		if (c === '/' && source[i + 1] === '/') {
			let j = i + 2;
			while (j < source.length) {
				const nl = source.indexOf('\n', j);
				if (nl === -1) {
					j = source.length;
					break;
				}
				// A trailing backslash continues a C++ line comment onto the next line.
				const beforeNl = source[nl - 1] === '\r' ? nl - 2 : nl - 1;
				if (beforeNl >= i && source[beforeNl] === '\\') {
					j = nl + 1;
					continue;
				}
				j = nl;
				break;
			}
			wipe(i, j);
			i = j;
		} else if (c === '/' && source[i + 1] === '*') {
			const end = source.indexOf('*/', i + 2);
			const stop = end === -1 ? source.length : end + 2;
			wipe(i, stop);
			i = stop;
		} else {
			const prev = source[i - 1] ?? '';
			const notIdent = !/[A-Za-z0-9_]/.test(prev);
			const raw = notIdent
				? /^(?:u8|u|U|L)?R"([^()\s\\]{0,16})\(/.exec(source.slice(i, i + 26))
				: null;
			if (raw) {
				const close = `)${raw[1]}"`;
				const end = source.indexOf(close, i + raw[0].length);
				const stop = end === -1 ? source.length : end + close.length;
				wipe(i, stop);
				i = stop;
			} else {
				const strPrefix = notIdent ? /^(?:u8|u|U|L)?"/.exec(source.slice(i, i + 4)) : null;
				if (strPrefix) {
					let j = i + strPrefix[0].length;
					while (j < source.length && source[j] !== '"') j += source[j] === '\\' ? 2 : 1;
					const stop = Math.min(source.length, j + 1);
					wipe(i, stop);
					i = stop;
				} else {
					const charPrefix = notIdent ? /^(?:u8|u|U|L)?'/.exec(source.slice(i, i + 4)) : null;
					if (charPrefix) {
						const start = i + charPrefix[0].length;
						const limit = Math.min(source.length, i + 20);
						let j = start;
						let closed = false;
						while (j < limit && source[j] !== '\n') {
							if (source[j] === '\\') {
								if (j + 1 >= limit || source[j + 1] === '\n') break;
								j += 2;
							} else if (source[j] === "'") {
								closed = j > start;
								j++;
								break;
							} else j++;
						}
						if (closed) {
							wipe(i, j);
							i = j;
						} else i++;
					} else i++;
				}
			}
		}
	}
	return out.join('');
}

/** The offset of the matching `close` delimiter for `open` at `start` in blanked code, or -1. */
function matchingDelimiter(code, start, open, close) {
	let depth = 0;
	for (let i = start; i < code.length; i++) {
		if (code[i] === open) depth++;
		else if (code[i] === close) {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/** Splits a C++ macro's argument list at top-level commas, returning `{ start, end }` spans. */
function splitArgSpans(code, from, to) {
	const spans = [];
	let depth = 0;
	let start = from;
	for (let i = from; i < to; i++) {
		const ch = code[i];
		if (ch === '(' || ch === '{' || ch === '[') depth++;
		else if (ch === ')' || ch === '}' || ch === ']') depth--;
		else if (ch === ',' && depth === 0) {
			spans.push([start, i]);
			start = i + 1;
		}
	}
	spans.push([start, to]);
	return spans;
}

/** Decodes a C++ string literal body (inside `"..."`) to its runtime string value. */
function decodeCppString(body) {
	let out = '';
	for (let i = 0; i < body.length; i++) {
		if (body[i] !== '\\' || i + 1 >= body.length) {
			out += body[i];
			continue;
		}
		const next = body[++i];
		switch (next) {
			case 'n':
				out += '\n';
				break;
			case 'r':
				out += '\r';
				break;
			case 't':
				out += '\t';
				break;
			case '\\':
				out += '\\';
				break;
			case '"':
				out += '"';
				break;
			case "'":
				out += "'";
				break;
			case '0':
				out += '\0';
				break;
			default:
				out += next;
		}
	}
	return out;
}

/**
 * Reads adjacent C++ string literals from the start of a macro argument expression (stopping at
 * doctest's `*` decorator operator), returning the concatenated string or null when no literal is
 * present.
 */
function extractStringArg(raw) {
	let i = 0;
	let result = '';
	let found = false;
	while (i < raw.length) {
		// Skip whitespace and comments.
		if (/\s/.test(raw[i])) {
			i++;
			continue;
		}
		if (raw[i] === '/' && raw[i + 1] === '/') {
			const nl = raw.indexOf('\n', i + 2);
			i = nl === -1 ? raw.length : nl + 1;
			continue;
		}
		if (raw[i] === '/' && raw[i + 1] === '*') {
			const end = raw.indexOf('*/', i + 2);
			i = end === -1 ? raw.length : end + 2;
			continue;
		}
		// Doctest decorators follow the case name with `*` (e.g. `"name" * doctest::skip(true)`).
		if (raw[i] === '*') break;
		const rawMatch = /^(?:u8|u|U|L)?R"([^()\s\\]{0,16})\(/.exec(raw.slice(i, i + 26));
		if (rawMatch) {
			const close = `)${rawMatch[1]}"`;
			const bodyStart = i + rawMatch[0].length;
			const end = raw.indexOf(close, bodyStart);
			if (end === -1) return null;
			result += raw.slice(bodyStart, end);
			found = true;
			i = end + close.length;
			continue;
		}
		const strPrefix = /^(?:u8|u|U|L)?"/.exec(raw.slice(i, i + 4));
		if (strPrefix) {
			let j = i + strPrefix[0].length;
			const bodyStart = j;
			while (j < raw.length && raw[j] !== '"') j += raw[j] === '\\' ? 2 : 1;
			if (j >= raw.length) return null;
			result += decodeCppString(raw.slice(bodyStart, j));
			found = true;
			i = j + 1;
			continue;
		}
		// Something other than a string literal (e.g. a macro identifier).
		return null;
	}
	return found ? result : null;
}

const CPP_TEST_MACRO =
	/(?<![A-Za-z0-9_])(TEST_CASE_FIXTURE|TEST_CASE_TEMPLATE|TEMPLATE_TEST_CASE|TEST_CASE|SCENARIO|TEST_F|TEST_P|TEST)\s*\(/g;

const CATCH2_INCLUDE = /^\s*#\s*include\s*[<"](?:catch2\/|catch\.hpp)/m;

/**
 * The C++ test cases defined in `source`, each
 * `{ name, text, template, scenario, parameterized, framework }`.
 * Handles doctest, Catch2 and GoogleTest macros, including cases wrapped in `TEST_SUITE` or a
 * namespace, while ignoring macro definitions (`#define`) and comments/strings.
 */
export function cppCases(source) {
	const code = blankCpp(source);
	const isCatch2File = CATCH2_INCLUDE.test(source);
	const cases = [];
	let last = 0;
	for (const match of code.matchAll(CPP_TEST_MACRO)) {
		if (match.index < last) continue;
		// Skip preprocessor #define lines.
		const lineStart = code.lastIndexOf('\n', match.index) + 1;
		if (/^\s*#\s*define\b/.test(code.slice(lineStart, match.index))) continue;
		const macro = match[1];
		const openParen = match.index + match[0].length - 1;
		const closeParen = matchingDelimiter(code, openParen, '(', ')');
		if (closeParen === -1) continue;
		// A test case definition is followed directly by `{ ... }` (not `;`, which is a call/decl).
		const after = /^\s*\{/.exec(code.slice(closeParen + 1));
		if (!after) continue;
		const openBrace = closeParen + 1 + after[0].length - 1;
		const closeBrace = matchingDelimiter(code, openBrace, '{', '}');
		if (closeBrace === -1) continue;
		const spans = splitArgSpans(code, openParen + 1, closeParen);
		let name = null;
		let template = false;
		let scenario = false;
		let parameterized = false;
		let framework = isCatch2File ? 'catch2' : 'doctest';
		if (macro === 'TEST' || macro === 'TEST_F' || macro === 'TEST_P') {
			framework = 'gtest';
			parameterized = macro === 'TEST_P';
			if (spans.length >= 2) {
				const suite = source.slice(spans[0][0], spans[0][1]).trim();
				const test = source.slice(spans[1][0], spans[1][1]).trim();
				if (/^[A-Za-z_]\w*$/.test(suite) && /^[A-Za-z_]\w*$/.test(test)) name = `${suite}.${test}`;
			}
		} else if (macro === 'TEST_CASE_FIXTURE') {
			if (spans.length >= 2) name = extractStringArg(source.slice(spans[1][0], spans[1][1]));
		} else {
			if (spans.length >= 1) name = extractStringArg(source.slice(spans[0][0], spans[0][1]));
			if (macro === 'TEST_CASE_TEMPLATE' || macro === 'TEMPLATE_TEST_CASE') {
				template = true;
				if (macro === 'TEMPLATE_TEST_CASE') framework = 'catch2';
			}
			if (macro === 'SCENARIO') scenario = true;
			// Catch2 TEST_CASE("name", "[tag]") / SCENARIO("name", "[tag]") passes a tag string as arg 2.
			if (!isCatch2File && (macro === 'TEST_CASE' || macro === 'SCENARIO') && spans.length >= 2) {
				const tags = extractStringArg(source.slice(spans[1][0], spans[1][1]));
				if (tags !== null && /^\[/.test(tags.trim())) framework = 'catch2';
			}
		}
		if (name !== null) {
			cases.push({
				name,
				text: source.slice(match.index, closeBrace + 1).trim(),
				template,
				scenario,
				parameterized,
				framework,
			});
		}
		last = closeBrace + 1;
	}
	return cases;
}

/**
 * The C++ cases a job expects to prove, from its reviewed and current test file: `{ cases }` or
 * `{ reason }`. For `covered`, every case in the reviewed file counts; for a check added, the cases
 * that are new or whose body changed compared to the reviewed file.
 */
export function cppJobCases({ path, reviewed, current, covered }) {
	if (covered) {
		if (reviewed === null) return { reason: `${path}: the file is not in the reviewed state` };
		const existing = cppCases(reviewed);
		if (existing.length === 0) return { reason: `${path}: has no C++ test case` };
		return { cases: existing };
	}
	const text = current.toString('utf8');
	const oldCases = reviewed === null ? [] : cppCases(reviewed);
	const newCases = cppCases(text);
	const kept = new Map();
	for (const testCase of oldCases) {
		const texts = kept.get(testCase.name) ?? new Set();
		texts.add(testCase.text);
		kept.set(testCase.name, texts);
	}
	const added = newCases.filter((testCase) => !kept.get(testCase.name)?.has(testCase.text));
	if (added.length === 0)
		return { reason: `${path}: the C++ test file adds or changes no test case` };
	return { cases: added };
}

/**
 * Extracts a C++ test file's cases for `job`, records its target/CTest metadata on `job`, and
 * schedules the file to be written when overlaying. Returns a refusal reason string, or null.
 */
export function overlayCppJob(job, { path, cpp, reviewed, current, writes }) {
	const found = cppJobCases({ path, reviewed, current, covered: !job.overlay });
	if (found.reason) return found.reason;
	if (job.overlay) writes.push([path, current]);
	job.cpp = cpp;
	job.cppTargets = [...new Set([...(job.cppTargets ?? []), ...cpp.targets])];
	job.cppCtests = [...new Set([...(job.cppCtests ?? []), ...cpp.ctests])];
	job.cppDiscovered = Boolean(job.cppDiscovered || cpp.discovered);
	job.cppCases = [
		...(job.cppCases ?? []),
		...found.cases.map((testCase) => ({ ...testCase, target: cpp.target, path })),
	];
	return null;
}

// ---------------------------------------------------------------------------------------------
// Reading C++ framework failure output and verifying executed cases.

/** Strips ANSI escapes and CTest's optional `<n>: ` test-output prefix for framework matching. */
const stripPrefix = (line) =>
	stripVTControlCharacters(line)
		.replace(/\r$/, '')
		.replace(/^\d+: /, '');

const DOCTEST_RULE = /^={10,}$/;
const DOCTEST_LOC = /^(.+?)(?:\(\d+\)|:\d+):\s*$/;
const DOCTEST_CASE = /^TEST CASE:\s+(.+)$/;
const DOCTEST_NON_ERROR = /(?:\(\d+\)|:\d+):\s+(?:MESSAGE|WARNING):/;
const DOCTEST_ERROR =
	/^(?:.*(?:\(\d+\)|:\d+):\s+)?(?:FATAL\s+)?ERROR:|test case CRASHED|test case THREW exception/i;
const DOCTEST_ALLOWED_TO_FAIL =
	/(?:Failed as expected|Allowed to fail) so marking it as not failed/i;
const CATCH2_RULE = /^-{10,}$/;
const CATCH2_LOC = /^(.+?):(\d+)\s*$/;
const GTEST_FAILED = /^\[\s*FAILED\s*\]\s+([^\s,()]+)(?:,\s+where\s+.*?)?(?:\s+\(\d+\s*m?s\))?\s*$/;

/**
 * Extracts failing C++ test case entries `{ name, file }` from a CTest/runner log:
 * - doctest `TEST CASE:` blocks with an actual error/crash (ignoring `MESSAGE`/`WARNING`-only
 *   blocks and `should_fail`/`may_fail` blocks marked as not failed), recording the source file
 *   from the preceding `<file>:<line>:` / `<file>(<line>):` line when present;
 * - Catch2 failure sections (including indented `SECTION`/`SCENARIO` lines between `----` rules),
 *   recording the source file from `<file>:<line>` when present;
 * - GoogleTest `[  FAILED  ]` lines (including parameterized `, where GetParam() = ...` suffixes);
 * - per-case CTest entries from Botcore's reader when `discovered` is true.
 */
export function cppFailureEntries(log, { readerTests = [], discovered = false } = {}) {
	const entries = [];
	const seen = new Set();
	const record = (name, file = null) => {
		const normFile = file ? file.replaceAll('\\', '/').trim() : null;
		const key = `${name}\0${normFile ?? ''}`;
		if (seen.has(key)) return;
		seen.add(key);
		entries.push({ name, file: normFile });
	};
	const lines = log.split('\n').map(stripPrefix);

	// 1. Doctest blocks: commit a block only when it carries an actual error and was not marked
	//    allowed/expected to fail (`doctest::may_fail` / `doctest::should_fail`).
	let doctestCase = null;
	let doctestFile = null;
	let doctestHasError = false;
	let doctestAllowed = false;
	let pendingLoc = null;
	const flushDoctest = () => {
		if (doctestCase && doctestHasError && !doctestAllowed) record(doctestCase, doctestFile);
		doctestCase = null;
		doctestFile = null;
		doctestHasError = false;
		doctestAllowed = false;
		pendingLoc = null;
	};
	for (const line of lines) {
		if (DOCTEST_RULE.test(line) || line.startsWith('[doctest]')) {
			flushDoctest();
			continue;
		}
		if (!doctestCase) {
			const loc = DOCTEST_LOC.exec(line);
			if (loc && !/^TEST (?:CASE|SUITE):/i.test(line)) {
				pendingLoc = loc[1];
				continue;
			}
			const testCase = DOCTEST_CASE.exec(line);
			if (testCase) {
				doctestCase = testCase[1].trim();
				doctestFile = pendingLoc;
				pendingLoc = null;
				continue;
			}
			if (!/^TEST SUITE:/i.test(line) && line.trim() !== '') pendingLoc = null;
			continue;
		}
		if (DOCTEST_ALLOWED_TO_FAIL.test(line)) {
			doctestAllowed = true;
			continue;
		}
		if (DOCTEST_NON_ERROR.test(line)) continue;
		if (DOCTEST_ERROR.test(line)) doctestHasError = true;
	}
	flushDoctest();

	// 2. Catch2 blocks: `----` / `<case name>` / optional indented section lines / `----`,
	//    followed by optional `<file>:<line>` and `FAILED:` or `FATAL ERROR:`.
	let catchCase = null;
	let catchFile = null;
	for (let i = 0; i < lines.length; i++) {
		if (CATCH2_RULE.test(lines[i]) && i + 2 < lines.length) {
			const first = lines[i + 1];
			if (first.trim() !== '' && !/^\s/.test(first) && !CATCH2_RULE.test(first)) {
				let k = i + 2;
				while (k < lines.length && /^\s+\S/.test(lines[k]) && !CATCH2_RULE.test(lines[k])) k++;
				if (k < lines.length && CATCH2_RULE.test(lines[k])) {
					catchCase = first.trim();
					const loc = k + 1 < lines.length ? CATCH2_LOC.exec(lines[k + 1]) : null;
					catchFile = loc ? loc[1] : null;
					i = k;
					continue;
				}
			}
		}
		if (/^(?:All tests passed|test cases:\s+\d+\s+\|)/.test(lines[i])) {
			catchCase = null;
			catchFile = null;
			continue;
		}
		if (catchCase && /(?:^|:\s+)(?:FAILED|FATAL ERROR):/.test(lines[i])) {
			record(catchCase, catchFile);
		}
	}

	// 3. GoogleTest: `[  FAILED  ] Suite.Test (0 ms)` and parameterized `, where GetParam() = ...`.
	for (const line of lines) {
		const gtest = GTEST_FAILED.exec(line);
		if (gtest?.[1].includes('.')) record(gtest[1], null);
	}

	// 4. Per-case CTest discovery: Botcore's reader gives `ctest: <case name>`.
	if (discovered) {
		for (const name of readerTests) {
			if (name.startsWith('ctest: ')) record(name.slice(7).trim(), null);
		}
	}

	return entries;
}

/** Extracts the unique failing C++ test case names from a CTest/runner log. */
export function cppFailedCases(log, options = {}) {
	return new Set(cppFailureEntries(log, options).map((entry) => entry.name));
}

/**
 * Whether the log shows the C++ test runner ran to completion (printed its summary) rather than
 * aborting or crashing mid-run.
 */
export function cppRunCompleted(log, { discovered = false } = {}) {
	const lines = log.split('\n').map(stripPrefix);
	for (const line of lines) {
		if (/^\[doctest\]\s+(?:Status:\s+(?:SUCCESS|FAILURE)!|test cases:\s+\d+\s+\|)/.test(line))
			return true;
		if (/^(?:All tests passed|test cases:\s+\d+\s+\|)/.test(line)) return true;
		if (/^\[={10}\]\s+\d+\s+tests?\s+from\s+\d+\s+test\s+(?:suites?|cases?)\s+ran\./.test(line))
			return true;
		if (discovered && /^\d+%\s+tests passed(?:,\s+\d+\s+tests failed)?\s+out of\s+\d+/.test(line))
			return true;
	}
	return false;
}

/**
 * Parses the active (unskipped) test case names printed by doctest (`--list-test-cases`), Catch2
 * (`--list-test-cases`), or GoogleTest (`--gtest_list_tests`).
 */
export function parseListedCppCases(output) {
	const cases = new Set();
	const lines = output.split('\n').map((line) => stripVTControlCharacters(line).replace(/\r$/, ''));

	// Doctest: `[doctest] listing all test case names` then names between two `====...` rules.
	const doctestStart = lines.findIndex((line) =>
		/^\[doctest\]\s+listing all test case names/i.test(line)
	);
	if (doctestStart !== -1) {
		let inside = false;
		for (let i = doctestStart + 1; i < lines.length; i++) {
			if (DOCTEST_RULE.test(lines[i])) {
				if (inside) break;
				inside = true;
				continue;
			}
			if (inside && lines[i].trim() !== '') cases.add(lines[i].trim());
		}
		return cases;
	}

	// Catch2: `All available test cases:` followed by 2-space indented case names (4-space tags).
	const catchStart = lines.findIndex((line) => /^All available test cases:/i.test(line));
	if (catchStart !== -1) {
		for (let i = catchStart + 1; i < lines.length; i++) {
			if (/^\d+\s+test cases?\b/i.test(lines[i])) break;
			if (/^ {2}\S/.test(lines[i]) && !/^ {2}\[/.test(lines[i])) cases.add(lines[i].trim());
		}
		return cases;
	}

	// GoogleTest: `SuiteName.\n  TestName`.
	let suite = null;
	for (const line of lines) {
		const suiteMatch = /^([A-Za-z_][\w/]*\.)(?:\s+#.*)?$/.exec(line);
		if (suiteMatch) {
			suite = suiteMatch[1];
			continue;
		}
		const caseMatch = suite ? /^ {2}([A-Za-z_][\w/]*)(?:\s+#.*)?$/.exec(line) : null;
		if (caseMatch) cases.add(`${suite}${caseMatch[1]}`);
	}

	return cases;
}

/** Whether a failure's reported source file matches an expected repo-relative test file path. */
function cppFileMatches(reportedFile, expectedPath) {
	if (!reportedFile || !expectedPath) return true;
	const norm = reportedFile.replaceAll('\\', '/');
	if (norm === expectedPath || norm.endsWith(`/${expectedPath}`)) return true;
	const isAbs = norm.startsWith('/') || /^[A-Za-z]:\//.test(norm);
	return !isAbs && expectedPath.endsWith(`/${norm}`);
}

/** Whether a reported/listed C++ test case name (and optional source file) matches an expected case. */
export function cppCaseMatches(reported, expected, { file = null } = {}) {
	if (!cppFileMatches(file, expected.path)) return false;
	const actual = reported.trim();
	const want = expected.name.trim();
	if (actual === want) return true;
	if (expected.scenario && actual === `Scenario: ${want}`) return true;
	if (
		expected.template &&
		((actual.startsWith(`${want}<`) && actual.endsWith('>')) || actual.startsWith(`${want} - `))
	)
		return true;
	if (
		expected.parameterized &&
		(actual.startsWith(`${want}/`) || actual.includes(`/${want}/`) || actual.endsWith(`/${want}`))
	)
		return true;
	return false;
}

export const LIST_TIMEOUT_MS = 60_000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ensures every existing file in `paths` inside `worktree` has a modification time in a strictly
 * later whole second than `sinceMs`. Build tools with 1-second timestamp resolution (such as
 * Apple's GNU Make 3.81, CMake's default generator on macOS) otherwise treat a file written in the
 * same second as the preceding build as up to date and skip recompiling it (#3394).
 */
export async function ensureNewerMtimes(
	worktree,
	paths,
	sinceMs,
	{ sleep = delay, now = () => Date.now(), interrupted = () => null } = {}
) {
	if (!paths.length || !Number.isFinite(sinceMs)) return;
	const files = [...new Set(paths)]
		.map((rel) => join(worktree, rel))
		.filter((full) => existsSync(full));
	if (files.length === 0) return;
	const targetSec = Math.floor(sinceMs / 1000) + 1;
	const targetMs = targetSec * 1000;
	const needsBump = files.some((full) => Math.floor(statSync(full).mtimeMs / 1000) < targetSec);
	if (!needsBump) return;
	const waitMs = targetMs - now() + 25;
	if (waitMs > 0 && waitMs <= 1200) {
		await sleep(waitMs);
		if (interrupted()) throw interrupted();
	}
	const stamp = new Date(Math.max(now(), targetMs));
	for (const full of files) {
		if (existsSync(full)) utimesSync(full, stamp, stamp);
	}
}

/**
 * Parses `ctest --show-only=json-v1` output into active (non-DISABLED) test entries, or returns an
 * error message when the output cannot be read or lacks the expected schema.
 */
export function parseCtestJson(raw, { discovered = false } = {}) {
	let spec;
	try {
		spec = JSON.parse(raw);
	} catch {
		return { tests: [], error: 'ctest --show-only=json-v1 returned no JSON' };
	}
	if (!Array.isArray(spec?.tests)) {
		return {
			tests: [],
			error: 'ctest --show-only=json-v1 returned an unrecognized format (missing tests array)',
		};
	}
	const tests = spec.tests.filter((entry) => {
		const props = Array.isArray(entry?.properties) ? entry.properties : [];
		return !props.some((prop) => prop?.name === 'DISABLED' && prop?.value === true);
	});
	if (tests.length === 0) return { tests: [], error: null };
	if (discovered) {
		const named = tests.filter((entry) => typeof entry?.name === 'string' && entry.name.trim());
		if (named.length === 0)
			return { tests: [], error: 'ctest --show-only=json-v1 listed tests with no names' };
		return { tests: named, error: null };
	}
	const runnable = tests.filter(
		(entry) => Array.isArray(entry?.command) && entry.command.length > 0
	);
	if (runnable.length === 0)
		return { tests: [], error: 'ctest --show-only=json-v1 listed no runnable test command' };
	return { tests: runnable, error: null };
}

/**
 * Queries CTest (`--show-only=json-v1`) for the target's test command and lists the target's
 * active (compiled-in, unskipped, non-disabled) test cases.
 */
export function listActiveCppCases(
	testStep,
	{
		cwd,
		env,
		discovered = false,
		framework = null,
		// The proof's step limit bounds listing too (lushly-dev/afd#3665).
		timeout = Math.min(LIST_TIMEOUT_MS, state.stepTimeout || LIST_TIMEOUT_MS),
	} = {}
) {
	const queryArgs = [...(testStep.baseArgs ?? []), '--show-only=json-v1'];
	if (testStep.regex) queryArgs.push('-R', testStep.regex);
	let raw;
	try {
		raw = execFileSync('ctest', queryArgs, {
			cwd,
			env,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 16 * 1024 * 1024,
			timeout,
		});
	} catch (error) {
		const why =
			error.code === 'ETIMEDOUT'
				? `timed out after ${timeout}ms`
				: String(error.stderr || error.message).split('\n')[0];
		return { cases: new Set(), error: `ctest --show-only=json-v1 failed: ${why}` };
	}
	const parsed = parseCtestJson(raw, { discovered });
	if (parsed.error) return { cases: new Set(), error: parsed.error };
	if (parsed.tests.length === 0) return { cases: new Set() };
	if (discovered) return { cases: new Set(parsed.tests.map((entry) => entry.name.trim())) };

	const cases = new Set();
	const listFlag =
		framework === 'gtest'
			? '--gtest_list_tests'
			: framework === 'catch2'
				? '--list-tests'
				: '--list-test-cases';
	for (const entry of parsed.tests) {
		const [file, ...cmdArgs] = entry.command;
		const props = Array.isArray(entry.properties) ? entry.properties : [];
		const workDir = props.find((prop) => prop.name === 'WORKING_DIRECTORY')?.value || cwd;
		const envProp = props.find((prop) => prop.name === 'ENVIRONMENT')?.value;
		const mergedEnv = { ...env };
		if (Array.isArray(envProp)) {
			for (const pair of envProp) {
				const eq = String(pair).indexOf('=');
				if (eq > 0) mergedEnv[pair.slice(0, eq)] = pair.slice(eq + 1);
			}
		}
		try {
			const out = execFileSync(file, [...cmdArgs, listFlag], {
				cwd: workDir,
				env: mergedEnv,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				maxBuffer: 16 * 1024 * 1024,
				timeout,
			});
			for (const name of parseListedCppCases(out)) cases.add(name);
		} catch (error) {
			const why =
				error.code === 'ETIMEDOUT'
					? `timed out after ${timeout}ms`
					: String(error.stderr || error.message).split('\n')[0];
			return { cases, error: `${entry.name} ${listFlag} failed: ${why}` };
		}
	}
	return { cases };
}

/**
 * Classifies one C++ finding job from its target's test run:
 * - `failed-as-expected` when the step exited non-zero and any added/changed case of the job
 *   appears in `failedCases` (matching its source file when reported);
 * - `failed-otherwise` when the disk is full, the run failed with no named test case, the binary
 *   stopped before completing, or any added case was not among the target's active cases;
 * - `passed-without-the-change` when every added case ran and none failed.
 */
export function classifyCppResult(
	job,
	{
		failedCases = [],
		completed,
		activeCases,
		activeError = null,
		reader = null,
		passedExit = false,
	}
) {
	const failures = [...failedCases].map((entry) =>
		typeof entry === 'string' ? { name: entry, file: null } : entry
	);
	if (!passedExit) {
		const matchedFailures = [];
		for (const expected of job.cppCases) {
			for (const actual of failures) {
				if (cppCaseMatches(actual.name, expected, { file: actual.file }))
					matchedFailures.push(`${expected.target}: ${actual.name}`);
			}
		}
		if (matchedFailures.length > 0) {
			return {
				result: 'failed-as-expected',
				cases: bounded(matchedFailures),
				...(job.source === 'added'
					? { failedAll: matchedFailures, addedAll: matchedFailures }
					: {}),
			};
		}
		if (reader?.reasons?.some((reason) => reason.startsWith('the disk is full')))
			return { result: 'failed-otherwise', why: 'the disk is full' };
		if (failures.length === 0)
			return {
				result: 'failed-otherwise',
				why: 'the check failed and named no failing C++ test case: a crash, a setup error, or a name the cases use that the reviewed state lacks',
			};
		if (!completed)
			return {
				result: 'failed-otherwise',
				why: 'the C++ test binary stopped before completing, so whether the added cases ran is unknown',
			};
	}
	const unseen = job.cppCases.filter(
		(expected) => ![...activeCases].some((actual) => cppCaseMatches(actual, expected))
	);
	if (unseen.length > 0) {
		const names = bounded(unseen.map((entry) => entry.name)).join(', ');
		return {
			result: 'failed-otherwise',
			why: activeError
				? `could not confirm the added cases ran (${names}): ${activeError}`
				: `the added cases did not run (${names}): skipped, compiled out, or not built by the preset`,
		};
	}
	return {
		result: 'passed-without-the-change',
		why: passedExit
			? 'the check passed on the reviewed state'
			: 'its added cases passed; only other cases failed',
		cases: bounded(job.cppCases.map((entry) => `${entry.target}: ${entry.name}`)),
	};
}

/** Creates a fresh empty proof build folder and marks it gitignored (`*`) so git/Biome skip it. */
function createIgnoredBuildDir(absDir) {
	rmSync(absDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	mkdirSync(absDir, { recursive: true });
	writeFileSync(join(absDir, '.gitignore'), '*\n');
}

/**
 * Builds the reviewed state's pristine C++ baseline into a fresh proof-keyed build folder once per
 * `(cwd, builds)` in the worktree, and caches the outcome on `worktreeBuild.cppBases` so later
 * groups on the same reviewed tree neither rebuild it nor contaminate it with overlaid objects
 * (#3442).
 */
export async function prepareCppBaseline(
	{ builds, worktree, groupCwd, env, log, steps, worktreeBuild },
	{ runStep, interrupted }
) {
	const projectCwd = builds[0]?.cwd ?? groupCwd ?? '';
	const projectDir = join(worktree, projectCwd);
	const key = createHash('sha256')
		.update(`${projectCwd}\0${builds.map((step) => step.shell ?? step.label).join('\0')}`)
		.digest('hex')
		.slice(0, 8);
	const bases = worktreeBuild?.cppBases;
	if (bases?.has(key)) return bases.get(key);
	const baseDir = `.afd-proof-base-${key}`;
	createIgnoredBuildDir(join(projectDir, baseDir));
	const buildEnv = cppBuildEnv(env);
	for (const [n, step] of builds.entries()) {
		const rewritten = isCmakeConfigureStep(step)
			? cmakeConfigureStep(step, baseDir)
			: cmakeBuildStep(step, { buildDir: baseDir, presetDir: projectDir });
		steps.push(rewritten.label);
		const ran = await runStep(rewritten, {
			cwd: projectDir,
			env: buildEnv,
			log: log(`build-${n}`),
		});
		if (interrupted()) throw interrupted();
		if (ran.code !== 0) {
			const entry = {
				ok: false,
				dir: baseDir,
				projectCwd,
				failure: {
					result: 'could-not-replay',
					why: `the reviewed state does not build: ${rewritten.label} ${ended(ran)}`,
				},
			};
			bases?.set(key, entry);
			return entry;
		}
	}
	const entry = { ok: true, dir: baseDir, projectCwd };
	bases?.set(key, entry);
	return entry;
}

/**
 * Builds the affected C++ test target(s) after the finding's files are overlaid onto the reviewed
 * state. When `overlayDir` is given (#3442), configures and builds into that fresh empty folder
 * (passing `FETCHCONTENT_SOURCE_DIR_*` from `baseDir/_deps/*-src` when no CMake files changed so
 * downloaded sources are reused while every build tree stays isolated); otherwise falls back to
 * an in-place target rebuild. Returns a `failed-otherwise` result if a post-overlay step fails,
 * or null when the target built cleanly.
 */
export async function rebuildCppTargets(
	{ builds, jobs, written, worktree, groupCwd, env, log, steps, baseDir = null, overlayDir = null },
	{ runStep, readFailures, botcore, interrupted }
) {
	if (written.length === 0) return null;
	const projectCwd = builds[0]?.cwd ?? groupCwd ?? '';
	const projectDir = join(worktree, projectCwd);
	const targets = [...new Set(jobs.flatMap((job) => job.cppTargets ?? []))];
	const cmakeChanged = written.some((path) =>
		/(?:^|\/)(?:CMakeLists\.txt|CMake(?:User)?Presets\.json)$|\.cmake$/i.test(path)
	);
	let postSteps;
	if (overlayDir) {
		createIgnoredBuildDir(join(projectDir, overlayDir));
		const sourceArgs =
			baseDir && !cmakeChanged ? fetchContentSourceArgs(join(projectDir, baseDir)) : [];
		postSteps = builds.map((step) =>
			isCmakeConfigureStep(step)
				? cmakeConfigureStep(step, overlayDir, { extraArgs: sourceArgs })
				: cmakeBuildStep(step, { buildDir: overlayDir, targets, presetDir: projectDir })
		);
	} else {
		postSteps = [
			...(cmakeChanged
				? builds.filter(
						(step) =>
							/^cmake\s+(?:--preset|-S)\b/.test(step.shell ?? '') &&
							!/^cmake\s+--build\b/.test(step.shell ?? '')
					)
				: []),
			...builds
				.filter((step) => /^cmake\s+--build\b/.test(step.shell ?? ''))
				.map((step) => cmakeRebuildStep(step, targets) ?? step),
		];
	}
	const buildEnv = overlayDir ? cppBuildEnv(env) : env;
	for (const [n, post] of postSteps.entries()) {
		steps.push(post.label);
		const file = log(`rebuild-${n}`);
		const ran = await runStep(post, {
			cwd: join(worktree, post.cwd ?? groupCwd ?? ''),
			env: buildEnv,
			log: file,
		});
		if (interrupted()) throw interrupted();
		// A rebuild stopped at the time limit is a build that did not finish, as on the reviewed state.
		if (ran.timedOut)
			return {
				result: 'could-not-replay',
				why: `the test target did not build with the added check: ${post.label} ${ended(ran)}`,
			};
		if (ran.code !== 0) {
			const reader = await readFailures(botcore, readFileSync(file), ran);
			const full = reader.reasons.some((reason) => reason.startsWith('the disk is full'));
			return {
				result: 'failed-otherwise',
				why: full
					? 'the disk is full'
					: `the test target did not build with the added check: ${post.label} ${ended(ran)}`,
			};
		}
	}
	return null;
}

/**
 * Runs one planned CTest step filtered to the pending C++ jobs' target(s) and classifies each
 * pending job (deferring an unseen-case failure when another CTest step still follows).
 */
export async function runCppTestStep(
	{ step, stepIndex, moreCtest, pending, worktree, groupCwd, env, log, steps, buildDir = null },
	{ runStep, readFailures, botcore, interrupted, settle }
) {
	const cppPending = [...pending].filter((job) => job.cpp);
	const ctests = [...new Set(cppPending.flatMap((job) => job.cppCtests ?? []))];
	const discovered = cppPending.some((job) => job.cppDiscovered);
	const framework =
		cppPending.find((job) => job.cpp?.framework)?.cpp.framework ??
		cppPending.flatMap((job) => job.cppCases).find((entry) => entry.framework)?.framework ??
		null;
	const stepCwd = join(worktree, step.cwd ?? groupCwd ?? '');
	const run = ctestTargetStep(step, ctests, { discovered, buildDir, presetDir: stepCwd }) ?? step;
	steps.push(run.label);
	const file = log(`step-${stepIndex}`);
	const ran = await runStep(run, { cwd: stepCwd, env, log: file });
	if (interrupted()) throw interrupted();
	// A check that hangs on the reviewed state is neither a pass nor a catch (lushly-dev/afd#3665).
	if (ran.timedOut) {
		for (const job of cppPending) {
			settle(job, {
				result: 'timed-out',
				why: `the check did not finish on the reviewed state: ${run.label} ${ended(ran)}`,
			});
			pending.delete(job);
		}
		return;
	}
	const bytes = readFileSync(file);
	const text = bytes.toString('utf8');
	const reader = ran.code === 0 ? null : await readFailures(botcore, bytes, ran);
	const failedCases =
		ran.code === 0 ? [] : cppFailureEntries(text, { readerTests: reader?.tests ?? [], discovered });
	const completed = ran.code === 0 ? true : cppRunCompleted(text, { discovered });
	let active = null;
	for (const job of cppPending) {
		const hasFailure =
			ran.code !== 0 &&
			job.cppCases.some((expected) =>
				failedCases.some((actual) => cppCaseMatches(actual.name, expected, { file: actual.file }))
			);
		if (!hasFailure && active === null && (ran.code === 0 || (failedCases.length > 0 && completed)))
			active = listActiveCppCases(run, { cwd: stepCwd, env, discovered, framework });
		const result = classifyCppResult(job, {
			failedCases,
			completed,
			activeCases: active?.cases ?? new Set(),
			activeError: active?.error ?? null,
			reader,
			passedExit: ran.code === 0,
		});
		if (moreCtest && result.result === 'failed-otherwise' && active && !active.error) continue;
		settle(job, result);
		pending.delete(job);
	}
}

/**
 * Runs a C++ check group's post-overlay target build(s) and CTest step(s) to completion, settling
 * every job in the group (single entry point for `runGroup` in `findings-prove.mjs`).
 */
export async function runCppGroup(
	{
		builds,
		rest,
		jobs,
		written,
		worktree,
		groupCwd,
		env,
		log,
		steps,
		baseDir = null,
		groupIndex = 0,
	},
	{ runStep, readFailures, botcore, interrupted, settle, notRun, err = null }
) {
	const projectCwd = builds[0]?.cwd ?? groupCwd ?? '';
	const overlayDir = baseDir && written.length > 0 ? `.afd-proof-overlay-${groupIndex}` : null;
	const testBuildDir = overlayDir ?? baseDir;
	try {
		const failed = await rebuildCppTargets(
			{ builds, jobs, written, worktree, groupCwd, env, log, steps, baseDir, overlayDir },
			{ runStep, readFailures, botcore, interrupted }
		);
		if (failed) {
			for (const job of jobs) settle(job, failed);
			return;
		}
		const pending = new Set(jobs);
		for (const [n, step] of rest.entries()) {
			if (pending.size === 0) break;
			if (step.kind === 'setup') {
				steps.push(step.label);
				const ran = await runStep(step, {
					cwd: join(worktree, step.cwd ?? groupCwd ?? ''),
					env,
					log: log(`step-${n}`),
				});
				if (interrupted()) throw interrupted();
				if (ran.code !== 0) {
					for (const job of pending)
						settle(job, {
							result: 'failed-otherwise',
							why: `a setup step failed: ${step.label} ${ended(ran)}`,
						});
					pending.clear();
					break;
				}
				continue;
			}
			if (step.kind === 'test' && /\bctest\b/.test(step.shell ?? '')) {
				const moreCtest = rest
					.slice(n + 1)
					.some((later) => later.kind === 'test' && /\bctest\b/.test(later.shell ?? ''));
				await runCppTestStep(
					{
						step,
						stepIndex: n,
						moreCtest,
						pending,
						worktree,
						groupCwd,
						env,
						log,
						steps,
						buildDir: testBuildDir,
					},
					{ runStep, readFailures, botcore, interrupted, settle }
				);
			}
		}
		for (const job of pending) settle(job, notRun(job));
	} finally {
		if (overlayDir) {
			try {
				rmSync(join(worktree, projectCwd, overlayDir), {
					recursive: true,
					force: true,
					maxRetries: 5,
					retryDelay: 200,
				});
			} catch (error) {
				err?.(
					`findings: could not remove temporary C++ build folder ${overlayDir}: ${error.message}`
				);
			}
		}
	}
}
