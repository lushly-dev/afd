import assert from 'node:assert/strict';
import test from 'node:test';
import * as rules from './umbel-shared-rules.mjs';

const {
	buildReport,
	decodeIndex,
	displayName,
	parseArgs,
	renderMarkdown,
	sideOf,
	stripRust,
	testOnly,
	testRegions,
	useRanges,
} = rules;

// A tiny protobuf writer, enough to build SCIP indexes for the tests.
function varint(n) {
	const out = [];
	let v = BigInt(n);
	do {
		let byte = Number(v & 0x7fn);
		v >>= 7n;
		if (v > 0n) byte |= 0x80;
		out.push(byte);
	} while (v > 0n);
	return out;
}
const field = (n, wire) => varint((n << 3) | wire);
const bytesField = (n, bytes) => [...field(n, 2), ...varint(bytes.length), ...bytes];
const strField = (n, s) => bytesField(n, [...Buffer.from(s, 'utf8')]);
const intField = (n, v) => [...field(n, 0), ...varint(v)];

function occurrence(line, symbol, roles = 0) {
	const range = [line, 4, 10].flatMap((x) => varint(x));
	return [...bytesField(1, range), ...strField(2, symbol), ...(roles ? intField(3, roles) : [])];
}
function document(path, occurrences) {
	return [...strField(1, path), ...occurrences.flatMap((o) => bytesField(2, o))];
}
function index(documents) {
	return Buffer.from([
		...bytesField(1, [...strField(2, 'meta')]),
		...documents.flatMap((d) => bytesField(2, d)),
	]);
}

const sym = (path) => `rust-analyzer cargo umbel-store 0.1.0 ${path}`;
// rust-analyzer writes inherent methods as `impl#[Type]method().`.
const APPLY = sym('state/tasks/impl#[TaskRecord]apply().');
const AS_OF_MATCHES = sym('memory/impl#[AsOf]matches().');
const SCOPE_ADMITS = sym('memory/impl#[ScopeQuery]admits().');
const PURGE = sym('memory/impl#[Retention]past_purge().');
const CHECK_RECORD = sym('document/check_record().');
const HELPER = sym('document/helper().');
const TRAIT_PUT = sym('traits/DocumentStore#put().');
const OTHER_MATCHES = 'rust-analyzer cargo umbel-store-postgres 0.1.0 lane/impl#[Filter]matches().';

const SOURCES = {
	'store/src/state/tasks.rs': ['impl TaskRecord {', '    pub fn apply(&self) {}', '}'].join('\n'),
	'store/src/memory.rs': [
		'impl AsOf {',
		'    pub fn matches(&self) -> bool { true }',
		'}',
		'impl ScopeQuery {',
		'    pub fn admits(&self) -> bool { true }',
		'}',
		'impl Retention {',
		'    pub fn past_purge(&self) -> bool { true }',
		'}',
	].join('\n'),
	'store/src/document.rs': [
		'pub fn check_record() {}',
		'pub(crate) fn helper() {}',
		'#[cfg(test)]',
		'mod tests {',
		'    pub fn in_test() {}',
		'}',
	].join('\n'),
	'store/src/traits.rs': ['pub trait DocumentStore {', '    fn put(&self);', '}'].join('\n'),
	'store-embedded/src/state.rs': [
		'fn a() {',
		'    rec.apply();',
		'    check_record();',
		'}',
		'#[cfg(all(feature = "testkit", test))]',
		'impl Helper {',
		'    fn h() { r.past_purge(); }',
		'}',
	].join('\n'),
	'store-embedded/src/lib.rs': [
		'pub use umbel_store::memory::{',
		'    AsOf,',
		'    Retention,',
		'};',
		'pub use umbel_store::document::check_record;',
	].join('\n'),
	'store-postgres/src/state.rs': [
		'fn b() {',
		'    check_record();',
		'    filter.matches();',
		'    store.put();',
		'}',
		'#[cfg(test)]',
		'mod tests {',
		'    const B: &[u8] = br#"{\\"a\\":{}"#;',
		'    fn t() { rec.apply(); }',
		'}',
		'#[cfg(test)]',
		'mod cache_tests;',
		'#[cfg(test)]',
		'fn only_in_tests() { as_of.matches(); }',
	].join('\n'),
	'store-postgres/src/state/cache_tests.rs': 'fn t() { as_of.matches(); }',
	'store-postgres/tests/it/x.rs': 'fn t() { scope.admits(); }',
	'src/host.rs': 'fn h() { scope.admits(); }',
};

function fixtureIndex() {
	return index([
		document('store/src/state/tasks.rs', [occurrence(1, APPLY, 1)]),
		document('store/src/memory.rs', [
			occurrence(1, AS_OF_MATCHES, 1),
			occurrence(4, SCOPE_ADMITS, 1),
			occurrence(7, PURGE, 1),
		]),
		document('store/src/document.rs', [
			occurrence(0, CHECK_RECORD, 1),
			occurrence(1, HELPER, 1),
			occurrence(4, sym('document/tests/in_test().'), 1),
		]),
		document('store/src/traits.rs', [occurrence(1, TRAIT_PUT, 1)]),
		document('store-embedded/src/state.rs', [
			occurrence(1, APPLY),
			occurrence(2, CHECK_RECORD),
			occurrence(6, PURGE),
		]),
		// Re-exports are references with no import role: they are not calls.
		document('store-embedded/src/lib.rs', [
			occurrence(1, AS_OF_MATCHES),
			occurrence(2, PURGE),
			occurrence(4, CHECK_RECORD),
		]),
		document('store-postgres/src/state.rs', [
			occurrence(1, CHECK_RECORD),
			occurrence(2, OTHER_MATCHES),
			occurrence(3, TRAIT_PUT),
			occurrence(8, APPLY),
			occurrence(13, AS_OF_MATCHES),
		]),
		document('store-postgres/src/state/cache_tests.rs', [occurrence(0, AS_OF_MATCHES)]),
		document('store-postgres/tests/it/x.rs', [occurrence(0, SCOPE_ADMITS)]),
		document('src/host.rs', [occurrence(0, SCOPE_ADMITS)]),
	]);
}

const readSource = (path) => SOURCES[path] ?? null;
const report = () => buildReport(decodeIndex(fixtureIndex()), readSource);
const names = (rows) => rows.map((r) => r.name);

test('decodeIndex reads paths, occurrences and roles', () => {
	const docs = decodeIndex(fixtureIndex());
	assert.equal(docs.length, 10);
	assert.equal(docs[0].path, 'store/src/state/tasks.rs');
	assert.deepEqual(docs[0].occurrences[0], { range: [1, 4, 10], symbol: APPLY, roles: 1 });
	assert.equal(docs[4].occurrences[0].roles, 0);
});

test('decodeIndex refuses a truncated index instead of reading part of it', () => {
	const buf = fixtureIndex();
	assert.throws(() => decodeIndex(buf.subarray(0, buf.length - 7)), /truncated|ends inside/);
});

test('callers are resolved by symbol, so a same-named method on another type is not counted', () => {
	const r = report();
	assert.deepEqual(names(r.both), ['document::check_record']);
	assert.deepEqual(names(r.embeddedOnly), ['state::tasks::TaskRecord::apply']);
	assert.deepEqual(names(r.postgresOnly), []);
	// `Filter::matches` in the PostgreSQL backend is not `AsOf::matches`; test-only calls and the
	// integration test's call to `ScopeQuery::admits` do not count; the host's does, as context.
	assert.deepEqual(names(r.neither), [
		'memory::AsOf::matches',
		'memory::ScopeQuery::admits',
		'memory::Retention::past_purge',
	]);
	assert.deepEqual(names(r.neitherHostOnly), ['memory::ScopeQuery::admits']);
});

test('a use or pub use re-export is not a call', () => {
	const r = report();
	const byName = Object.fromEntries(r.rules.map((x) => [x.name, x.counts]));
	const zero = { embedded: 0, postgres: 0, store: 0, host: 0 };
	// Re-exported from store-embedded/src/lib.rs and called nowhere else outside tests.
	assert.deepEqual(byName['memory::AsOf::matches'], zero);
	assert.deepEqual(byName['memory::Retention::past_purge'], zero);
	// The re-export adds nothing to a rule that is also called.
	assert.equal(byName['document::check_record'].embedded, 1);
	assert.deepEqual(names(r.uncalled), ['memory::AsOf::matches', 'memory::Retention::past_purge']);
});

test('trait declarations, pub(crate) items and test modules in umbel-store are not rules', () => {
	const r = names(report().rules);
	assert.ok(!r.includes('traits::DocumentStore::put'));
	assert.ok(!r.includes('document::helper'));
	assert.ok(!r.includes('document::tests::in_test'));
	assert.equal(r.length, 5);
});

test('calls in #[cfg(test)] modules, fns and impls, and in cfg(all(…, test)), are not counted', () => {
	const counts = Object.fromEntries(report().rules.map((x) => [x.name, x.counts]));
	// `rec.apply()` in `mod tests`.
	assert.equal(counts['state::tasks::TaskRecord::apply'].postgres, 0);
	// `as_of.matches()` in a `#[cfg(test)] fn`.
	assert.equal(counts['memory::AsOf::matches'].postgres, 0);
	// `r.past_purge()` in a `#[cfg(all(feature = "testkit", test))] impl`.
	assert.equal(counts['memory::Retention::past_purge'].embedded, 0);
});

test('testOnly accepts test and all(…, test, …) and nothing weaker', () => {
	assert.equal(testOnly('test'), true);
	assert.equal(testOnly('all(test, feature = "x")'), true);
	assert.equal(testOnly('all(feature = "x", test)'), true);
	assert.equal(testOnly('any(test, feature = "x")'), false);
	assert.equal(testOnly('not(test)'), false);
	assert.equal(testOnly('feature = "testkit"'), false);
});

test('testRegions finds test items and out-of-line test files', () => {
	const src = SOURCES['store-postgres/src/state.rs'];
	const { ranges, files } = testRegions(src, 'store-postgres/src/state.rs');
	assert.deepEqual(ranges, [
		[5, 9],
		[12, 13],
	]);
	assert.deepEqual(files, [
		'store-postgres/src/state/cache_tests.rs',
		'store-postgres/src/state/cache_tests/mod.rs',
	]);
	const fromMod = testRegions(
		'#[cfg(test)]\n#[path = "x_tests.rs"]\nmod x_tests;\n',
		'a/src/mod.rs'
	);
	assert.deepEqual(fromMod.files, ['a/src/x_tests.rs']);
	const fromLib = testRegions('#[cfg(test)]\nmod t;\n', 'a/src/lib.rs');
	assert.deepEqual(fromLib.files, ['a/src/t.rs', 'a/src/t/mod.rs']);
	const variant = [
		'enum Store {',
		'    #[cfg(test)]',
		'    InMemory,',
		'    Disk,',
		'}',
		'impl Store {',
		'    fn open() { check_record(); }',
		'}',
	].join('\n');
	assert.deepEqual(testRegions(variant, 'a/src/lib.rs').ranges, []);
	// A field whose name starts with an item keyword is still not an item.
	const field = [
		'struct S {',
		'    #[cfg(test)]',
		'    used: bool,',
		'}',
		'impl S {',
		'    fn real() { x(); }',
		'}',
	].join('\n');
	assert.deepEqual(testRegions(field, 'a/src/lib.rs').ranges, []);
	const useItem = testRegions('#[cfg(test)]\nuse std::fmt;\nfn after() {}\n', 'a/src/lib.rs');
	assert.deepEqual(useItem.ranges, [[0, 1]]);
});

test('braces in strings, raw byte strings, chars and comments do not end a region early', () => {
	const src = [
		'#[cfg(test)]',
		'mod tests {',
		'    // }',
		'    const S: &str = "}";',
		"    const C: char = '}';",
		'    const R: &str = r#"}"#;',
		// From store-postgres/src/index/codec.rs: read as an ordinary string, the `}` after 42 leaks.
		'    const B: &[u8] = br#"{"segments":[],"payload":"{\\"applied\\":42}"}"#;',
		'    const K: &core::ffi::CStr = cr"{";',
		'}',
		'fn after() {}',
	].join('\n');
	assert.deepEqual(testRegions(src, 'x/src/lib.rs').ranges, [[0, 8]]);
	assert.equal(stripRust('a /* { */ b').includes('{'), false);
	assert.equal(stripRust("fn f<'a>(x: &'a str) {}").includes('{'), true);
	// An identifier ending in `br` before a string is not a raw string prefix.
	assert.equal(stripRust('let abr = "{"; {').includes('{'), true);
});

test('useRanges covers single-line and multi-line use items', () => {
	const src = ['use a::b;', 'pub use c::{', '    d,', '};', 'fn f() { use e::g; }'].join('\n');
	assert.deepEqual(useRanges(src), [
		[0, 0],
		[1, 3],
		[4, 4],
	]);
});

test('sideOf sorts paths into backends, the store, the host and nothing', () => {
	const none = new Set();
	assert.equal(sideOf('store-embedded/src/a.rs', none), 'embedded');
	assert.equal(sideOf('store-postgres/src/a.rs', none), 'postgres');
	assert.equal(sideOf('store-postgres/tests/it/a.rs', none), null);
	assert.equal(sideOf('store/src/a.rs', none), 'store');
	assert.equal(sideOf('store/src/conformance/a.rs', none), null);
	assert.equal(sideOf('src/commands/a.rs', none), 'host');
	assert.equal(sideOf('src/a.rs', new Set(['src/a.rs'])), null);
});

test('displayName turns a SCIP symbol into a Rust path', () => {
	assert.equal(displayName(APPLY), 'state::tasks::TaskRecord::apply');
	assert.equal(displayName(CHECK_RECORD), 'document::check_record');
	assert.equal(displayName(sym('memory/TaskRecord#apply().')), 'memory::TaskRecord::apply');
	assert.equal(displayName(sym('a/impl#[Foo][Display]fmt().')), 'a::Foo::fmt');
});

test('parseArgs refuses unknown arguments and an --index with no path', () => {
	assert.deepEqual(parseArgs(['--json', '--index', 'x.scip']), {
		json: true,
		index: 'x.scip',
		help: false,
	});
	assert.equal(parseArgs(['--help']).help, true);
	assert.throws(() => parseArgs(['--jsno']), /unknown argument --jsno/);
	assert.throws(() => parseArgs(['--index', '--json']), /--index needs the path/);
	assert.throws(() => parseArgs(['--index']), /--index needs the path/);
});

test('renderMarkdown lists each group with its counts', () => {
	const md = renderMarkdown(report(), { commit: 'abc1234' });
	assert.match(md, /At `abc1234`\. 5 public functions/);
	assert.match(md, /## Called by the embedded backend only \(1\)/);
	assert.match(
		md,
		/\| `state::tasks::TaskRecord::apply` \| store\/src\/state\/tasks\.rs:2 \| 1 \| 0 \| 0 \| 0 \|/
	);
	assert.match(md, /## Called by the PostgreSQL backend only \(0\)\n\nNone\./);
	assert.match(md, /## Called by nothing outside test code \(2\)/);
});
