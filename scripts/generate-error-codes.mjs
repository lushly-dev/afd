#!/usr/bin/env node
/**
 * Writes the shared error-code constants and catalog in all four languages from
 * `spec/vectors/error-codes.json` (#3132, decision S2 of the implementation-strategy record).
 *
 * The vector is the one place a code is written: its code, retryability, profile, the group it is
 * listed under and a short summary. Each language file holds two generated regions between
 * `BEGIN error codes generated` and `END error codes generated` comments: the constants
 * (TypeScript `ErrorCodes`, Rust and C++ `error_codes`, Python `ErrorCodes`) and the catalog
 * (`ERROR_CODE_CATALOG` / `error_code_catalog`). Everything outside the regions is hand-written,
 * including the types and the error helpers. The output is already in each formatter's style
 * (Biome, rustfmt, clang-format, ruff), so a formatter run leaves it unchanged.
 *
 * Usage: node scripts/generate-error-codes.mjs [--check] [--root <path>]
 *   (pnpm error-codes:sync writes, pnpm check:error-codes checks)
 *   (no flag)  rewrite every region that differs
 *   --check    change nothing; exit 1 when a region differs, the vector is invalid or a marker is
 *              missing
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const check = args.includes('--check');
const rootFlag = args.indexOf('--root');
const root = resolve(rootFlag >= 0 ? args[rootFlag + 1] : '.');
const VECTOR = 'spec/vectors/error-codes.json';
const WIDTH = 100;

/** The vector's entries, or the reasons it cannot be used. */
function readCatalog() {
	const problems = [];
	let vector;
	try {
		vector = JSON.parse(readFileSync(join(root, VECTOR), 'utf8'));
	} catch (error) {
		return { problems: [`${VECTOR}: ${error.message}`] };
	}
	const codes = Array.isArray(vector?.codes) ? vector.codes : [];
	if (codes.length === 0) problems.push(`${VECTOR}: "codes" is missing or empty`);
	const prefix = typeof vector?.hostPrefix === 'string' ? vector.hostPrefix : '';
	const seen = new Set();
	const closedGroups = new Set();
	let group = null;
	for (const [index, entry] of codes.entries()) {
		const where = `${VECTOR}: codes[${index}]${entry?.code ? ` (${entry.code})` : ''}`;
		if (typeof entry?.code !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(entry.code))
			problems.push(`${where}: "code" must be UPPER_SNAKE_CASE`);
		else if (seen.has(entry.code)) problems.push(`${where}: duplicate code`);
		else if (prefix && entry.code.startsWith(prefix))
			problems.push(`${where}: starts with the reserved host prefix ${prefix}`);
		seen.add(entry?.code);
		if (![true, false, 'varies'].includes(entry?.retryable))
			problems.push(`${where}: "retryable" must be true, false or "varies"`);
		if (typeof entry?.profile !== 'string' || !/^[a-z][a-z-]*$/.test(entry.profile))
			problems.push(`${where}: "profile" must be "core" or a profile name`);
		for (const field of ['group', 'summary']) {
			const text = entry?.[field];
			if (typeof text !== 'string' || text.trim() === '')
				problems.push(`${where}: "${field}" must be a non-empty string`);
			else if (/[\r\n\\]|\*\/|"""|"$/.test(text))
				problems.push(
					`${where}: "${field}" may not hold a newline, a backslash, "*/" or '"""', nor end with '"'`
				);
		}
		if (entry?.group !== group) {
			if (closedGroups.has(entry?.group))
				problems.push(`${where}: group "${entry.group}" is split; keep its codes together`);
			if (group !== null) closedGroups.add(group);
			group = entry?.group;
		}
	}
	return { codes, problems };
}

/** `text` broken into lines of at most `width` columns once `prefix` is put before each. */
function wrap(text, prefix, width = WIDTH) {
	const lines = [];
	let line = '';
	const column = (s) => s.replace(/\t/g, '  ').length;
	for (const word of text.split(/\s+/)) {
		if (line && column(`${prefix}${line} ${word}`) > width) {
			lines.push(`${prefix}${line}`);
			line = word;
		} else line = line ? `${line} ${word}` : word;
	}
	if (line) lines.push(`${prefix}${line}`);
	return lines;
}

/** Lines for each code, with a group comment and a blank line before each new group. */
function grouped(codes, comment, entry, blank = true) {
	const out = [];
	let group = null;
	for (const code of codes) {
		if (code.group !== group) {
			if (group !== null && blank) out.push('');
			out.push(comment(code.group));
			group = code.group;
		}
		out.push(...entry(code));
	}
	return out;
}

const tsRetry = (r) => (r === 'varies' ? "'varies'" : String(r));
const rustRetry = (r) => (r === 'varies' ? 'None' : `Some(${r})`);
const cppRetry = (r) => (r === 'varies' ? 'std::nullopt' : String(r));
const pyRetry = (r) => (r === 'varies' ? '"varies"' : r ? 'True' : 'False');

function tsDoc(summary) {
	const one = `\t/** ${summary} */`;
	if (one.replace(/\t/g, '  ').length <= WIDTH) return [one];
	return ['\t/**', ...wrap(summary, '\t * '), '\t */'];
}

/** A Python attribute docstring, with reStructuredText's double backticks for code. */
function pyDoc(summary) {
	const text = summary.replace(/`([^`]+)`/g, '``$1``');
	const one = `    """${text}"""`;
	if (one.length <= WIDTH) return [one];
	const lines = wrap(text, '    ', WIDTH - 3);
	lines[0] = `    """${lines[0].trimStart()}`;
	return [...lines, '    """'];
}

/** Each generated region: its file, the comment that marks it, and its lines. */
const REGIONS = [
	{
		file: 'packages/core/src/errors.ts',
		marker: '//',
		name: 'constants',
		lines: (codes) =>
			grouped(
				codes,
				(group) => `\t// ${group}`,
				(c) => [...tsDoc(c.summary), `\t${c.code}: '${c.code}',`]
			),
	},
	{
		file: 'packages/core/src/error-catalog.ts',
		marker: '//',
		name: 'catalog',
		lines: (codes) =>
			codes.map(
				(c) =>
					`\t{ code: '${c.code}', retryable: ${tsRetry(c.retryable)}, profile: '${c.profile}' },`
			),
	},
	{
		file: 'packages/rust/src/errors.rs',
		marker: '//',
		name: 'constants',
		lines: (codes) =>
			grouped(
				codes,
				(group) => `    // ${group}`,
				(c) => [...wrap(c.summary, '    /// '), `    pub const ${c.code}: &str = "${c.code}";`]
			),
	},
	{
		file: 'packages/rust/src/errors.rs',
		marker: '//',
		name: 'catalog',
		lines: (codes) =>
			codes.flatMap((c) => [
				'    ErrorCodeInfo {',
				`        code: error_codes::${c.code},`,
				`        retryable: ${rustRetry(c.retryable)},`,
				`        profile: "${c.profile}",`,
				'    },',
			]),
	},
	{
		file: 'packages/cpp/include/afd/errors.hpp',
		marker: '//',
		name: 'constants',
		lines: (codes) =>
			grouped(
				codes,
				(group) => `// ${group}`,
				(c) => [...wrap(c.summary, '/// '), `inline constexpr char ${c.code}[] = "${c.code}";`]
			),
	},
	{
		file: 'packages/cpp/include/afd/errors.hpp',
		marker: '//',
		name: 'catalog',
		lines: (codes) => [
			`inline constexpr std::array<ErrorCodeInfo, ${codes.length}> error_code_catalog = {{`,
			...codes.map(
				(c) => `    {error_codes::${c.code}, ${cppRetry(c.retryable)}, "${c.profile}"},`
			),
			'}};',
		],
	},
	{
		file: 'python/src/afd/core/errors.py',
		marker: '#',
		name: 'constants',
		lines: (codes) =>
			grouped(
				codes,
				(group) => `    # ${group}`,
				(c) => [`    ${c.code} = "${c.code}"`, ...pyDoc(c.summary)]
			),
	},
	{
		file: 'python/src/afd/core/errors.py',
		marker: '#',
		name: 'catalog',
		lines: (codes) =>
			codes.map(
				(c) => `    ErrorCodeInfo(ErrorCodes.${c.code}, ${pyRetry(c.retryable)}, "${c.profile}"),`
			),
	},
];

/** `text` with the region named `name` replaced by `body`, or the reason it cannot be. */
function replaceRegion(text, marker, name, body) {
	const label = `error codes generated (${name})`;
	for (const edge of ['BEGIN', 'END']) {
		const count = text.split(`${marker} ${edge} ${label}`).length - 1;
		if (count > 1) return { problem: `${count} "${marker} ${edge} ${label}" lines; keep one` };
	}
	const begin = new RegExp(`^([ \\t]*)${marker} BEGIN ${escapeRegExp(label)}[^\\n]*\\n`, 'm');
	const start = text.match(begin);
	if (!start) return { problem: `no "${marker} BEGIN ${label}" line` };
	const from = start.index + start[0].length;
	const endLine = `${start[1]}${marker} END ${label}`;
	const to = text.indexOf(`\n${endLine}\n`, from - 1);
	if (to < 0) return { problem: `no "${endLine.trim()}" line after its BEGIN line` };
	return { text: `${text.slice(0, from)}${body.join('\n')}${text.slice(to)}` };
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const { codes, problems } = readCatalog();
const stale = [];
if (problems.length === 0) {
	const files = new Map();
	for (const region of REGIONS) {
		const path = join(root, region.file);
		if (!files.has(region.file)) {
			try {
				const raw = readFileSync(path, 'utf8');
				files.set(region.file, {
					raw,
					text: raw.replace(/\r\n/g, '\n'),
					crlf: raw.includes('\r\n'),
				});
			} catch (error) {
				problems.push(`${region.file}: ${error.message}`);
				continue;
			}
		}
		const entry = files.get(region.file);
		const lines = region.lines(codes);
		// Each formatter would rewrap a longer line, and the next run would undo it.
		for (const line of lines.filter((l) => l.replace(/\t/g, '  ').length > WIDTH))
			problems.push(
				`${region.file} (${region.name}): "${line.trim()}" is over ${WIDTH} columns; shorten the code or a word of its summary`
			);
		const result = replaceRegion(entry.text, region.marker, region.name, lines);
		if (result.problem) problems.push(`${region.file}: ${result.problem}`);
		else entry.text = result.text;
	}
	if (problems.length === 0) {
		for (const [file, entry] of files) {
			const out = entry.crlf ? entry.text.replace(/\n/g, '\r\n') : entry.text;
			if (out === entry.raw) continue;
			stale.push(file);
			if (!check) writeFileSync(join(root, file), out);
		}
	}
}

if (problems.length > 0) {
	for (const problem of problems) console.error(`  ✘ ${problem}`);
	console.error(`    💡 Fix ${VECTOR} or restore the BEGIN and END lines, then run this again`);
	process.exit(1);
}
if (check && stale.length > 0) {
	for (const file of stale) console.error(`  ✘ ${file} differs from ${VECTOR}`);
	console.error('    💡 Run pnpm error-codes:sync and commit the result');
	process.exit(1);
}
if (check)
	console.log(
		`  ✓ Error codes match ${VECTOR} in ${REGIONS.length} regions (${codes.length} codes)`
	);
else if (stale.length > 0) console.log(`  ✓ Wrote ${stale.join(', ')} from ${VECTOR}`);
else console.log(`  ✓ Error codes already match ${VECTOR}`);
