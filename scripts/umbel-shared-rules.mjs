#!/usr/bin/env node
/**
 * The shared-rule report (#4545; store backends review of 2026-12-06, section 7, Tools): for each
 * public function and method in `umbel-store`'s rule modules, count its callers in each store
 * backend, and list those that one backend calls and the other does not, or that neither calls.
 *
 * It resolves calls by type, not by name, from rust-analyzer's SCIP index of the Umbel workspace:
 * `AsOf::matches` and some other type's `matches` are different symbols. Trait methods are left
 * out (the backends implement them; they are the interface, not a rule), and so is the
 * conformance suite. Callers in test code (`tests/`, `benches/`, and `#[cfg(test)]` modules) are
 * not counted. Host callers (the rest of the workspace) are counted for context only: a rule that
 * neither backend calls but the host does is shared, just not by the store.
 *
 * It is a report, not a check: it always exits 0 once it has a report to print.
 *
 *   node scripts/umbel-shared-rules.mjs                 # index the workspace, print Markdown
 *   node scripts/umbel-shared-rules.mjs --json          # the same, as JSON
 *   node scripts/umbel-shared-rules.mjs --index <file>  # reuse a SCIP index already written
 *
 * Needs `rust-analyzer` for the workspace's toolchain (`rustup component add rust-analyzer` in
 * `endpoints/umbel`). Indexing the workspace takes several minutes.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const UMBEL = join(root, 'endpoints', 'umbel');

/** The crate whose rules are counted, and the paths (relative to `endpoints/umbel`) of each side. */
export const STORE = 'store/src/';
export const BACKENDS = { embedded: 'store-embedded/', postgres: 'store-postgres/' };
/** `umbel-store` files that hold no rules: the conformance suite. */
export const EXCLUDED_STORE_PREFIXES = ['store/src/conformance/'];

const ROLE_DEFINITION = 1;

// ---------------------------------------------------------------------------------------------
// A minimal protobuf reader for the parts of a SCIP index the report needs (scip.proto):
// Index { documents = 2 }, Document { relative_path = 1, occurrences = 2 },
// Occurrence { range = 1, symbol = 2, symbol_roles = 3 }. A truncated or malformed index throws.

function readVarint(buf, pos, end = buf.length) {
	let result = 0n;
	let shift = 0n;
	for (;;) {
		if (pos >= end) throw new Error('SCIP index ends inside a varint');
		const byte = buf[pos++];
		result |= BigInt(byte & 0x7f) << shift;
		if ((byte & 0x80) === 0) return [result, pos];
		shift += 7n;
	}
}

/** Yield `[fieldNumber, wireType, value]` for each field of one message. */
function* fields(buf, start = 0, end = buf.length) {
	let pos = start;
	while (pos < end) {
		let key;
		[key, pos] = readVarint(buf, pos, end);
		const field = Number(key >> 3n);
		const wire = Number(key & 7n);
		if (wire === 0) {
			let v;
			[v, pos] = readVarint(buf, pos, end);
			yield [field, wire, v];
		} else if (wire === 2) {
			let len;
			[len, pos] = readVarint(buf, pos, end);
			const n = Number(len);
			if (pos + n > end) throw new Error('SCIP index ends inside a field: is it truncated?');
			yield [field, wire, buf.subarray(pos, pos + n)];
			pos += n;
		} else if (wire === 1 || wire === 5) {
			pos += wire === 1 ? 8 : 4;
			if (pos > end) throw new Error('SCIP index ends inside a field: is it truncated?');
		} else {
			throw new Error(`SCIP index has an unsupported wire type ${wire}`);
		}
	}
}

function packedInts(bytes) {
	const out = [];
	let pos = 0;
	while (pos < bytes.length) {
		let v;
		[v, pos] = readVarint(bytes, pos);
		out.push(Number(BigInt.asIntN(32, v)));
	}
	return out;
}

const text = (bytes) => Buffer.from(bytes).toString('utf8');

function decodeOccurrence(bytes) {
	const occ = { range: [], symbol: '', roles: 0 };
	for (const [f, w, v] of fields(bytes)) {
		if (f === 1) occ.range = w === 2 ? packedInts(v) : [...occ.range, Number(v)];
		else if (f === 2) occ.symbol = text(v);
		else if (f === 3) occ.roles = Number(v);
	}
	return occ;
}

/** Decode a SCIP index into `[{ path, occurrences }]`. */
export function decodeIndex(buf) {
	const documents = [];
	for (const [f, , v] of fields(buf)) {
		if (f !== 2) continue;
		const doc = { path: '', occurrences: [] };
		for (const [df, , dv] of fields(v)) {
			if (df === 1) doc.path = text(dv);
			else if (df === 2) doc.occurrences.push(decodeOccurrence(dv));
		}
		documents.push(doc);
	}
	return documents;
}

// ---------------------------------------------------------------------------------------------
// Rust source helpers: test regions and the item a definition sits in.

/** Blank out comments, string and char literals, keeping line breaks, so braces can be counted. */
export function stripRust(src) {
	let out = '';
	let i = 0;
	while (i < src.length) {
		const c = src[i];
		const next = src[i + 1];
		if (c === '/' && next === '/') {
			while (i < src.length && src[i] !== '\n') {
				out += ' ';
				i++;
			}
		} else if (c === '/' && next === '*') {
			let depth = 0;
			do {
				if (src[i] === '/' && src[i + 1] === '*') {
					depth++;
					out += '  ';
					i += 2;
				} else if (src[i] === '*' && src[i + 1] === '/') {
					depth--;
					out += '  ';
					i += 2;
				} else {
					out += src[i] === '\n' ? '\n' : ' ';
					i++;
				}
			} while (depth > 0 && i < src.length);
		} else if (c === 'r' && /^r#*"/.test(src.slice(i, i + 260)) && rawStringStart(src, i)) {
			const hashes = /^r(#*)"/.exec(src.slice(i))[1];
			const close = `"${hashes}`;
			const startBody = i + 2 + hashes.length;
			const end = src.indexOf(close, startBody);
			const stop = end < 0 ? src.length : end + close.length;
			for (; i < stop; i++) out += src[i] === '\n' ? '\n' : ' ';
		} else if (c === '"') {
			out += ' ';
			i++;
			while (i < src.length && src[i] !== '"') {
				if (src[i] === '\\') {
					out += ' ';
					i++;
				}
				out += src[i] === '\n' ? '\n' : ' ';
				i++;
			}
			out += ' ';
			i++;
		} else if (c === "'" && /^'(\\.[^']*|[^\\'])'/.test(src.slice(i, i + 12))) {
			const m = /^'(\\.[^']*|[^\\'])'/.exec(src.slice(i, i + 12));
			out += ' '.repeat(m[0].length);
			i += m[0].length;
		} else {
			out += c;
			i++;
		}
	}
	return out;
}

/**
 * True when the `r` at `i` opens a raw string: `r"…"`, or the raw byte and C strings `br"…"` and
 * `cr"…"`, not the end of an identifier such as `for"`.
 */
function rawStringStart(src, i) {
	const ident = /[A-Za-z0-9_]/;
	const before = src[i - 1] ?? '';
	if (!ident.test(before)) return true;
	return (before === 'b' || before === 'c') && !ident.test(src[i - 2] ?? '');
}

/** The 0-based line of the `}` that closes the first `{` at or after `fromIndex` in `stripped`. */
function closingLine(stripped, fromIndex) {
	let depth = 0;
	let line = stripped.slice(0, fromIndex).split('\n').length - 1;
	for (let i = fromIndex; i < stripped.length; i++) {
		const c = stripped[i];
		if (c === '\n') line++;
		else if (c === '{') depth++;
		else if (c === '}') {
			depth--;
			if (depth === 0) return line;
		}
	}
	return line;
}

const CFG = /#\[cfg\(([^\]]*)\)\s*\]/g;

/** True for a `cfg` predicate that holds only under test: `test`, `all(…, test, …)`. */
export function testOnly(predicate) {
	const p = predicate.trim();
	if (p === 'test') return true;
	if (!/^all\(/.test(p)) return false;
	const args = p
		.slice(4, -1)
		.split(',')
		.map((a) => a.trim());
	return args.includes('test');
}

/** The start of an item after its attributes: visibility, qualifiers, then an item keyword or a macro. */
const ITEM_START =
	/^(?:\s*#\[[^\]]*\])*\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe|default|extern(?:\s+"[^"]*")?)\s+)*(?:(?:fn|impl|use|const|static|struct|enum|union|type|trait|extern)\b|[A-Za-z_][A-Za-z0-9_:]*!)/;

const lineOf = (text, index) => text.slice(0, index).split('\n').length - 1;

/**
 * Test regions of one Rust file: `[startLine, endLine]` ranges (0-based, inclusive) of every item
 * marked `#[cfg(test)]` (a `mod x { … }`, a `fn`, an `impl`, a `use`), and the relative paths of
 * out-of-line `#[cfg(test)] mod x;` files it declares.
 */
export function testRegions(src, relPath) {
	const stripped = stripRust(src);
	const ranges = [];
	const files = [];
	for (const m of stripped.matchAll(CFG)) {
		if (!testOnly(m[1])) continue;
		const after = stripped.slice(m.index + m[0].length);
		const start = lineOf(stripped, m.index);
		const item =
			/^(?:\s*#\[[^\]]*\])*\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*([;{])/.exec(
				after
			);
		if (!item) {
			// Another item (`fn`, `impl`, `use`, …) ends at its body's closing brace, or at a `;` that
			// comes first. An enum variant, struct field or match arm marked `#[cfg(test)]` is not an
			// item: its end is not a brace or a `;`, so it is left out rather than over-read.
			if (!ITEM_START.test(after)) continue;
			const brace = after.indexOf('{');
			const semi = after.indexOf(';');
			if (brace < 0 && semi < 0) continue;
			const base = m.index + m[0].length;
			if (brace >= 0 && (semi < 0 || brace < semi)) {
				ranges.push([start, closingLine(stripped, base + brace)]);
			} else {
				ranges.push([start, lineOf(stripped, base + semi)]);
			}
			continue;
		}
		const name = item[1];
		if (item[2] === '{') {
			const braceAt = m.index + m[0].length + item.index + item[0].length - 1;
			ranges.push([start, closingLine(stripped, braceAt)]);
		} else {
			const attrs = src.slice(m.index, m.index + m[0].length + item[0].length);
			const pathAttr = /#\[path\s*=\s*"([^"]+)"\s*\]/.exec(attrs);
			const dir = posix.dirname(relPath);
			const base = posix.basename(relPath);
			const ownsDir = base === 'mod.rs' || base === 'lib.rs' || base === 'main.rs';
			const modDir = ownsDir ? dir : posix.join(dir, base.replace(/\.rs$/, ''));
			if (pathAttr) files.push(posix.normalize(posix.join(dir, pathAttr[1])));
			else files.push(posix.join(modDir, `${name}.rs`), posix.join(modDir, name, 'mod.rs'));
		}
	}
	return { ranges, files };
}

/**
 * 0-based line ranges of every `use` item, so an import or a re-export (which rust-analyzer's
 * SCIP index carries as an ordinary reference, with no import role) is not counted as a call.
 */
export function useRanges(src) {
	const stripped = stripRust(src);
	const ranges = [];
	for (const m of stripped.matchAll(/(^|[\s;{}])(?:pub(?:\([^)]*\))?\s+)?use\s/g)) {
		const begin = m.index + m[1].length;
		const semi = stripped.indexOf(';', begin);
		if (semi < 0) continue;
		ranges.push([lineOf(stripped, begin), lineOf(stripped, semi)]);
	}
	return ranges;
}

/**
 * True when the definition on `line` (0-based) is declared plain `pub`: `pub(crate)` and narrower
 * items cannot be called from a backend crate, so they are not shared rules.
 */
export function isPublicDefinition(lines, line) {
	const l = lines[line] ?? '';
	return /^\s*pub\s/.test(l) && /\bfn\b/.test(l);
}

const within = (ranges, line) => ranges.some(([a, b]) => line >= a && line <= b);

// ---------------------------------------------------------------------------------------------
// The report.

/**
 * A SCIP symbol as a Rust path: `… state/tasks/TaskRecord#apply().` and rust-analyzer's
 * `… state/tasks/impl#[TaskRecord]apply().` both become `state::tasks::TaskRecord::apply`.
 */
export function displayName(symbol) {
	const parts = symbol.split(' ');
	const descriptors = parts.slice(4).join(' ');
	return descriptors
		.replace(/\(\)\.$/, '')
		.replace(/impl#\[([^\]]+)\](?:\[[^\]]+\])?/, '$1#')
		.replace(/[#/]/g, '::')
		.replace(/`/g, '')
		.replace(/::$/, '');
}

const isFunctionSymbol = (symbol) => symbol.endsWith(').') && !symbol.startsWith('local ');

/**
 * Which side of the workspace a path belongs to: a backend, `store` (`umbel-store` itself, whose
 * own calls make a rule shared indirectly), `host` (everything else), or `null` for test code and
 * the conformance suite.
 */
export function sideOf(path, testFiles) {
	if (testFiles.has(path)) return null;
	if (/(^|\/)(tests|benches|examples)\//.test(path)) return null;
	for (const [name, prefix] of Object.entries(BACKENDS)) {
		if (path.startsWith(prefix)) return path.startsWith(`${prefix}src/`) ? name : null;
	}
	if (path.startsWith('store/')) {
		if (!path.startsWith(STORE) || EXCLUDED_STORE_PREFIXES.some((p) => path.startsWith(p)))
			return null;
		return 'store';
	}
	return 'host';
}

/**
 * Build the report from decoded SCIP documents. `readSource(path)` returns a file's text (relative
 * to `endpoints/umbel`), or `null` when it cannot be read.
 */
export function buildReport(documents, readSource) {
	const sources = new Map();
	const source = (path) => {
		if (!sources.has(path)) sources.set(path, readSource(path));
		return sources.get(path);
	};

	// Test files declared out of line by `#[cfg(test)] mod x;`, and inline test ranges per file.
	const testFiles = new Set();
	const inlineTests = new Map();
	for (const doc of documents) {
		const src = source(doc.path);
		if (src === null) continue;
		const { ranges, files } = testRegions(src, doc.path);
		inlineTests.set(doc.path, ranges);
		for (const f of files) testFiles.add(f);
	}
	// A file under a test file's module directory is test code too.
	const isTestFile = (path) =>
		testFiles.has(path) ||
		[...testFiles].some((f) => f.endsWith('.rs') && path.startsWith(`${f.slice(0, -3)}/`));
	const testSet = new Set(documents.map((d) => d.path).filter(isTestFile));

	// Rules: plain `pub` functions and methods defined in umbel-store outside the excluded modules
	// and test code. A method a trait declares carries no `pub`, so trait methods (the interface
	// the backends implement) never qualify.
	const rules = new Map();
	for (const doc of documents) {
		if (!doc.path.startsWith(STORE)) continue;
		if (EXCLUDED_STORE_PREFIXES.some((p) => doc.path.startsWith(p))) continue;
		if (testSet.has(doc.path)) continue;
		const src = source(doc.path);
		if (src === null) continue;
		const lines = src.split('\n');
		const tests = inlineTests.get(doc.path) ?? [];
		for (const occ of doc.occurrences) {
			if ((occ.roles & ROLE_DEFINITION) === 0 || !isFunctionSymbol(occ.symbol)) continue;
			const line = occ.range[0];
			if (within(tests, line)) continue;
			if (!isPublicDefinition(lines, line)) continue;
			rules.set(occ.symbol, {
				name: displayName(occ.symbol),
				at: `${doc.path}:${line + 1}`,
				embedded: [],
				postgres: [],
				store: [],
				host: [],
			});
		}
	}

	for (const doc of documents) {
		const side = sideOf(doc.path, testSet);
		if (side === null) continue;
		const tests = inlineTests.get(doc.path) ?? [];
		let uses;
		for (const occ of doc.occurrences) {
			if (occ.roles & ROLE_DEFINITION) continue;
			const rule = rules.get(occ.symbol);
			if (!rule || within(tests, occ.range[0])) continue;
			uses ??= useRanges(source(doc.path) ?? '');
			if (within(uses, occ.range[0])) continue;
			rule[side].push(`${doc.path}:${occ.range[0] + 1}`);
		}
	}

	const all = [...rules.values()].sort((a, b) => a.at.localeCompare(b.at, 'en', { numeric: true }));
	const count = (r) => ({
		...r,
		counts: {
			embedded: r.embedded.length,
			postgres: r.postgres.length,
			store: r.store.length,
			host: r.host.length,
		},
	});
	const rows = all.map(count);
	const neither = rows.filter((r) => r.counts.embedded === 0 && r.counts.postgres === 0);
	return {
		rules: rows,
		embeddedOnly: rows.filter((r) => r.counts.embedded > 0 && r.counts.postgres === 0),
		postgresOnly: rows.filter((r) => r.counts.postgres > 0 && r.counts.embedded === 0),
		neither,
		// Of those neither backend calls: reached through another `umbel-store` function, called by
		// the host alone, or called by nothing outside test code.
		neitherViaStore: neither.filter((r) => r.counts.store > 0),
		neitherHostOnly: neither.filter((r) => r.counts.store === 0 && r.counts.host > 0),
		uncalled: neither.filter((r) => r.counts.store === 0 && r.counts.host === 0),
		both: rows.filter((r) => r.counts.embedded > 0 && r.counts.postgres > 0),
	};
}

export function renderMarkdown(report, { commit } = {}) {
	const out = [];
	const row = (r) =>
		`| \`${r.name}\` | ${r.at} | ${r.counts.embedded} | ${r.counts.postgres} | ${r.counts.store} | ${r.counts.host} |`;
	const table = (title, items, note) => {
		out.push(`## ${title} (${items.length})`, '');
		if (note) out.push(note, '');
		if (items.length === 0) {
			out.push('None.', '');
			return;
		}
		out.push(
			'| Rule | Defined at | Embedded | PostgreSQL | Store | Host |',
			'| --- | --- | ---: | ---: | ---: | ---: |'
		);
		for (const r of items) out.push(row(r));
		out.push('');
	};
	out.push('# Shared-rule report', '');
	out.push(
		`${commit ? `At \`${commit}\`. ` : ''}${report.rules.length} public functions and methods in \`umbel-store\` (outside the conformance suite and trait declarations); ` +
			`${report.both.length} are called by both backends. Counts are call sites outside test code, resolved by type through rust-analyzer's SCIP index. ` +
			'Store counts calls from other `umbel-store` functions, through which a backend can reach a rule indirectly.',
		''
	);
	table('Called by the embedded backend only', report.embeddedOnly);
	table('Called by the PostgreSQL backend only', report.postgresOnly);
	table(
		'Called by neither backend, but by other umbel-store code',
		report.neitherViaStore,
		'Shared indirectly when a backend calls the function that calls it.'
	);
	table('Called by neither backend, only by the host', report.neitherHostOnly);
	table(
		'Called by nothing outside test code',
		report.uncalled,
		'Unused, or bypassed by a backend that writes its own version.'
	);
	return out.join('\n');
}

function indexWorkspace() {
	const dir = mkdtempSync(join(tmpdir(), 'umbel-shared-rules-'));
	const out = join(dir, 'index.scip');
	try {
		execFileSync('rust-analyzer', ['scip', '.', '--exclude-vendored-libraries', '--output', out], {
			cwd: UMBEL,
			stdio: ['ignore', 'ignore', 'inherit'],
		});
		return readFileSync(out);
	} catch (error) {
		if (error.code === 'ENOENT') {
			throw new Error(
				'rust-analyzer is not on PATH. Run `rustup component add rust-analyzer` in endpoints/umbel, then try again.'
			);
		}
		throw error;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export const USAGE = 'usage: node scripts/umbel-shared-rules.mjs [--json] [--index <file.scip>]';

/** Parse the command line, refusing anything it does not know before a long index run starts. */
export function parseArgs(argv) {
	const options = { json: false, index: undefined, help: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--json') options.json = true;
		else if (arg === '--help' || arg === '-h') options.help = true;
		else if (arg === '--index') {
			const value = argv[++i];
			if (!value || value.startsWith('--'))
				throw new Error(`--index needs the path of a SCIP index\n${USAGE}`);
			options.index = value;
		} else throw new Error(`unknown argument ${arg}\n${USAGE}`);
	}
	return options;
}

export function main(argv = process.argv.slice(2)) {
	const { json, index: indexPath, help } = parseArgs(argv);
	if (help) {
		process.stdout.write(`${USAGE}\n`);
		return;
	}
	if (indexPath && !existsSync(indexPath)) throw new Error(`no SCIP index at ${indexPath}`);
	const buf = indexPath ? readFileSync(indexPath) : indexWorkspace();
	const documents = decodeIndex(buf);
	const report = buildReport(documents, (path) => {
		try {
			return readFileSync(join(UMBEL, path), 'utf8');
		} catch {
			return null;
		}
	});
	if (report.rules.length === 0) {
		throw new Error(
			'the index holds no umbel-store functions: index endpoints/umbel itself (paths must start with store/src/)'
		);
	}
	let commit;
	try {
		commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
			cwd: root,
			encoding: 'utf8',
		}).trim();
	} catch {
		commit = undefined;
	}
	process.stdout.write(
		json
			? `${JSON.stringify({ commit, ...report }, null, 2)}\n`
			: `${renderMarkdown(report, { commit })}\n`
	);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main();
	} catch (error) {
		process.stderr.write(`umbel-shared-rules: ${error.message}\n`);
		process.exit(1);
	}
}
