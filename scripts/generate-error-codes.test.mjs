import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const script = join(dirname(fileURLToPath(import.meta.url)), 'generate-error-codes.mjs');
const G = 'by scripts/generate-error-codes.mjs';

/** Each language file with both regions empty, and hand-written text around them. */
const FILES = {
	'packages/core/src/errors.ts': `// hand-written above\nexport const ErrorCodes = {\n\t// BEGIN error codes generated (constants) ${G}\n\t// END error codes generated (constants)\n} as const;\n// hand-written below\n`,
	'packages/core/src/error-catalog.ts': `export const ERROR_CODE_CATALOG = [\n\t// BEGIN error codes generated (catalog) ${G}\n\t// END error codes generated (catalog)\n] as const;\n`,
	'packages/rust/src/errors.rs': `pub mod error_codes {\n    // BEGIN error codes generated (constants) ${G}\n    // END error codes generated (constants)\n}\n\npub const ERROR_CODE_CATALOG: &[ErrorCodeInfo] = &[\n    // BEGIN error codes generated (catalog) ${G}\n    // END error codes generated (catalog)\n];\n`,
	'packages/cpp/include/afd/errors.hpp': `namespace error_codes {\n// BEGIN error codes generated (constants) ${G}\n// END error codes generated (constants)\n} // namespace error_codes\n\n// BEGIN error codes generated (catalog) ${G}\n// END error codes generated (catalog)\n`,
	'python/src/afd/core/errors.py': `class ErrorCodes:\n    """Codes."""\n\n    # BEGIN error codes generated (constants) ${G}\n    # END error codes generated (constants)\n\n\nERROR_CODE_CATALOG = (\n    # BEGIN error codes generated (catalog) ${G}\n    # END error codes generated (catalog)\n)\n`,
};

const CODES = [
	{ code: 'NOT_FOUND', retryable: false, profile: 'core', group: 'Resources', summary: 'Gone.' },
	{
		code: 'STREAM_ERROR',
		retryable: 'varies',
		profile: 'streaming',
		group: 'Streaming',
		summary: 'The stream executor failed outside the `command`.',
	},
];

function fixture(codes = CODES, files = FILES) {
	const root = mkdtempSync(join(tmpdir(), 'afd-error-codes-'));
	temps.push(root);
	const all = {
		'spec/vectors/error-codes.json': JSON.stringify({ hostPrefix: 'HOST_', codes }),
		...files,
	};
	for (const [path, text] of Object.entries(all)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	return root;
}

const run = (root, ...flags) =>
	spawnSync(process.execPath, [script, '--root', root, ...flags], { encoding: 'utf8' });
const read = (root, path) => readFileSync(join(root, path), 'utf8');

test('writes both regions in all four languages, then --check passes', () => {
	const root = fixture();
	const write = run(root);
	assert.equal(write.status, 0, write.stderr);
	const ts = read(root, 'packages/core/src/errors.ts');
	assert.match(
		ts,
		/\t\/\/ Resources\n\t\/\*\* Gone\. \*\/\n\tNOT_FOUND: 'NOT_FOUND',\n\n\t\/\/ Streaming\n/
	);
	assert.match(ts, /^\/\/ hand-written above\n/);
	assert.match(ts, /\} as const;\n\/\/ hand-written below\n$/);
	assert.match(
		read(root, 'packages/core/src/error-catalog.ts'),
		/\t\{ code: 'STREAM_ERROR', retryable: 'varies', profile: 'streaming' \},/
	);
	const rust = read(root, 'packages/rust/src/errors.rs');
	assert.match(rust, / {4}\/\/\/ Gone\.\n {4}pub const NOT_FOUND: &str = "NOT_FOUND";/);
	assert.match(rust, /code: error_codes::STREAM_ERROR,\n {8}retryable: None,\n/);
	const cpp = read(root, 'packages/cpp/include/afd/errors.hpp');
	assert.match(cpp, /inline constexpr char NOT_FOUND\[\] = "NOT_FOUND";/);
	assert.match(cpp, /std::array<ErrorCodeInfo, 2> error_code_catalog = \{\{\n/);
	assert.match(cpp, /\{error_codes::STREAM_ERROR, std::nullopt, "streaming"\},\n\}\};\n/);
	const py = read(root, 'python/src/afd/core/errors.py');
	assert.match(
		py,
		/ {4}STREAM_ERROR = "STREAM_ERROR"\n {4}"""The stream executor failed outside the ``command``\."""/
	);
	assert.match(py, /ErrorCodeInfo\(ErrorCodes\.NOT_FOUND, False, "core"\),/);

	const recheck = run(root, '--check');
	assert.equal(recheck.status, 0, recheck.stderr);
	assert.match(recheck.stdout, /match spec\/vectors\/error-codes\.json in 8 regions \(2 codes\)/);
	assert.equal(run(root).stdout.includes('already match'), true);
});

test('--check names each stale file and changes nothing', () => {
	const root = fixture();
	run(root);
	const codes = [...CODES, { ...CODES[1], code: 'STREAM_TIMEOUT', summary: 'Late.' }];
	writeFileSync(join(root, 'spec/vectors/error-codes.json'), JSON.stringify({ codes }));
	const before = read(root, 'packages/rust/src/errors.rs');
	const result = run(root, '--check');
	assert.equal(result.status, 1);
	assert.match(result.stderr, /packages\/rust\/src\/errors\.rs differs/);
	assert.match(result.stderr, /python\/src\/afd\/core\/errors\.py differs/);
	assert.match(result.stderr, /pnpm error-codes:sync/);
	assert.equal(read(root, 'packages/rust/src/errors.rs'), before);
});

test('an invalid vector is refused before any file is written', () => {
	const root = fixture([
		{ ...CODES[0], retryable: 'sometimes' },
		{ ...CODES[0] },
		{ ...CODES[1], summary: 'two\nlines' },
		{ ...CODES[0], code: 'HOST_OWN', group: 'Resources' },
		{ code: 'lower', retryable: true, profile: 'Core', group: 'Streaming', summary: 'x' },
	]);
	const before = read(root, 'packages/core/src/errors.ts');
	const result = run(root);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /codes\[0\] \(NOT_FOUND\): "retryable" must be/);
	assert.match(result.stderr, /codes\[1\] \(NOT_FOUND\): duplicate code/);
	assert.match(result.stderr, /codes\[2\] \(STREAM_ERROR\): "summary" may not hold a newline/);
	assert.match(result.stderr, /codes\[3\] \(HOST_OWN\): starts with the reserved host prefix/);
	assert.match(result.stderr, /group "Resources" is split/);
	assert.match(result.stderr, /codes\[4\] \(lower\): "code" must be UPPER_SNAKE_CASE/);
	assert.match(result.stderr, /codes\[4\] \(lower\): "profile" must be/);
	assert.equal(read(root, 'packages/core/src/errors.ts'), before);
});

test('a missing END line is refused and no file is written', () => {
	const files = {
		...FILES,
		'packages/cpp/include/afd/errors.hpp': FILES['packages/cpp/include/afd/errors.hpp'].replace(
			'// END error codes generated (catalog)\n',
			''
		),
	};
	const root = fixture(CODES, files);
	const result = run(root);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /errors\.hpp: no "\/\/ END error codes generated \(catalog\)" line/);
	assert.equal(read(root, 'packages/core/src/errors.ts'), FILES['packages/core/src/errors.ts']);
});

test('a long summary wraps within 100 columns in every language', () => {
	const summary = `${'A long summary word '.repeat(12)}ends here.`;
	const root = fixture([{ ...CODES[0], summary }]);
	assert.equal(run(root).status, 0);
	for (const path of Object.keys(FILES)) {
		for (const line of read(root, path).split('\n'))
			assert.ok(line.replace(/\t/g, '  ').length <= 100, `${path}: ${line}`);
	}
	assert.match(read(root, 'packages/core/src/errors.ts'), /\t\/\*\*\n\t \* A long/);
	assert.match(
		read(root, 'python/src/afd/core/errors.py'),
		/ {4}"""A long[^\n]*\n( {4}[^\n]*\n)+ {4}"""/
	);
});

test('a summary that would end a Python docstring early is refused', () => {
	const root = fixture([
		{ ...CODES[0], summary: 'Expected "text"' },
		{ ...CODES[1], summary: String.raw`A \d escape` },
	]);
	const result = run(root, '--check');
	assert.equal(result.status, 1);
	assert.match(result.stderr, /codes\[0\] \(NOT_FOUND\): "summary" may not [^\n]*nor end with '"'/);
	assert.match(
		result.stderr,
		/codes\[1\] \(STREAM_ERROR\): "summary" may not hold [^\n]*a backslash/
	);
});

test('a code too long for one formatted line is refused, not left for a formatter to rewrap', () => {
	const code = 'COMMAND_EXECUTION_REQUIRES_NEW_APPROVAL_POLICY_DECISION';
	const root = fixture([{ ...CODES[1], code }]);
	const result = run(root);
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/error-catalog\.ts \(catalog\): "\{ code: 'COMMAND_EXECUTION_REQUIRES/
	);
	assert.match(result.stderr, /is over 100 columns/);
	assert.equal(
		read(root, 'packages/core/src/error-catalog.ts'),
		FILES['packages/core/src/error-catalog.ts']
	);
});

test('a second marked region is refused, so --check cannot pass with a stale copy', () => {
	const ts = FILES['packages/core/src/errors.ts'];
	const region = `\t// BEGIN error codes generated (constants) ${G}\n\t// END error codes generated (constants)\n`;
	const files = {
		...FILES,
		'packages/core/src/errors.ts': ts.replace(
			'} as const;',
			`${region}\tOBSOLETE: 'OBSOLETE',\n} as const;`
		),
	};
	const root = fixture(CODES, files);
	const result = run(root, '--check');
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/errors\.ts: 2 "\/\/ BEGIN error codes generated \(constants\)" lines/
	);
});
