import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { areaOf, countGaps, elapsed, isHarness, isTest, tally } from './epic-cost.mjs';

const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
const script = join(dirname(fileURLToPath(import.meta.url)), 'epic-cost.mjs');
const env = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
);

test('a path counts for the area its prefix names, todo backends for their language', () => {
	assert.equal(areaOf('spec/vectors/idempotency.json'), 'Spec and vectors');
	assert.equal(areaOf('packages/core/src/errors.ts'), 'TypeScript');
	assert.equal(areaOf('packages/rust/src/errors.rs'), 'Rust');
	assert.equal(areaOf('packages/cpp/src/errors.cpp'), 'C++');
	assert.equal(areaOf('python/src/afd/core/errors.py'), 'Python');
	assert.equal(areaOf('packages/examples/todo/backends/python/src/todo.py'), 'Python');
	assert.equal(areaOf('packages/examples/todo/backends/typescript/src/a.ts'), 'TypeScript');
	assert.equal(areaOf('packages/examples/todo/backends/cpp/src/app.cpp'), 'C++');
	assert.equal(areaOf('docs/language-parity.md'), 'Docs');
	assert.equal(areaOf('.changeset/x.md'), 'Docs');
	assert.equal(areaOf('.claude/skills/afd/SKILL.md'), 'Docs');
	assert.equal(areaOf('endpoints/loam/src/a.ts'), 'Other');
});

test('tests are test folders and test file names; harnesses are vectors files outside spec/', () => {
	for (const path of [
		'packages/rust/tests/error_codes.rs',
		'packages/rust/src/journal/tests.rs',
		'python/tests/test_errors.py',
		'packages/core/src/errors.test.ts',
		'packages/cpp/test/vectors_test.cpp',
		'packages/x/src/a.spec.ts',
	])
		assert.equal(isTest(path), true, path);
	for (const path of [
		'packages/rust/src/testing.rs',
		'packages/core/src/attest.ts',
		'spec/tasks.md',
	])
		assert.equal(isTest(path), false, path);
	assert.equal(isHarness('packages/rust/tests/idempotency_vectors.rs'), true);
	assert.equal(isHarness('spec/vectors/idempotency.json'), false);
	assert.equal(isHarness('packages/core/src/vectors/readme.md'), false);
});

test('tally sums insertions and deletions per area, counts binaries as files and follows renames', () => {
	const t = tally([
		'10\t2\tpackages/core/src/a.ts',
		'5\t0\tpackages/core/src/a.test.ts',
		'4\t0\tpackages/core/src/vectors.test.ts',
		'7\t1\tpackages/rust/tests/{old => idempotency_vectors}.rs',
		'-\t-\tdocs/logo.png',
		'3\t0\tdocs/old.md => docs/new.md',
	]);
	const row = (area) => t.rows.find((r) => r.area === area);
	assert.deepEqual(row('TypeScript'), {
		area: 'TypeScript',
		files: 3,
		added: 19,
		tests: 9,
		harness: 4,
	});
	assert.deepEqual(row('Rust'), { area: 'Rust', files: 1, added: 7, tests: 7, harness: 7 });
	assert.deepEqual(row('Docs'), { area: 'Docs', files: 2, added: 3, tests: 0, harness: 0 });
	assert.equal(t.added, 29);
	assert.equal(t.deleted, 3);
	assert.equal(t.files, 6);
	assert.equal(t.harness, 11);
});

test('gaps count Planned, Partial and No cells under the capability matrix only', () => {
	const md = [
		'## Implementations at a glance',
		'| Row | No | Partial |',
		'## Capability matrix',
		'### Wire',
		'| Capability | TS | Rust | Python | C++ |',
		'| --- | --- | --- | --- | --- |',
		'| No first column | Yes | Planned (#1) | **Partial**: x | No |',
		'| Other | Notable | N/A | Deferred | Nothing |',
		'## Intended differences',
		'| x | No | No |',
	].join('\n');
	assert.deepEqual(countGaps(md), { Planned: 1, Partial: 1, No: 1, total: 3 });
});

test('elapsed spells days, hours and minutes', () => {
	assert.equal(elapsed(((27 * 60 + 55) * 60 + 10) * 1000), '1 day 3 hours 55 minutes');
	assert.equal(elapsed(60 * 60 * 1000), '1 hour');
	assert.equal(elapsed(0), '0 minutes');
});

test('--commit prints the table and the gap count at the last commit', () => {
	const root = mkdtempSync(join(tmpdir(), 'afd-epic-cost-'));
	temps.push(root);
	const write = (path, text) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	};
	const g = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
	g('init', '-q');
	g('config', 'user.email', 'test@example.invalid');
	g('config', 'user.name', 'Test');
	write('docs/language-parity.md', '## Capability matrix\n| A | Yes | No |\n');
	g('add', '-A');
	g('commit', '-qm', 'base');
	write('packages/rust/tests/x_vectors.rs', 'a\nb\n');
	write('docs/language-parity.md', '## Capability matrix\n| A | Yes | Yes |\n');
	g('add', '-A');
	g('commit', '-qm', 'port');
	const head = g('rev-parse', 'HEAD');
	const cost = (...args) =>
		spawnSync(process.execPath, [script, ...args], { cwd: root, env, encoding: 'utf8' });
	// The same commit named twice, by two spellings, is counted once.
	const result = cost('--commit', head, 'HEAD');
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /\| Rust \| 1 \| 2 \| 2 \| 2 \|/);
	assert.match(result.stdout, /\| \*\*Total\*\* \| \*\*2\*\* \| \*\*3\*\* \(1 deleted\)/);
	assert.match(result.stdout, /Vector harnesses[^\n]*: 2 lines/);
	assert.match(result.stdout, /Parity gaps at `[0-9a-f]{9}`[^\n]*: 0 \(/);
	assert.doesNotMatch(result.stdout, /Elapsed/);
	const none = cost();
	assert.equal(none.status, 1);
	assert.match(none.stderr, /Name the epic's pull requests/);
	const range = cost('--commit', 'HEAD~1..HEAD');
	assert.equal(range.status, 1);
	assert.match(range.stderr, /HEAD~1\.\.HEAD is a range; name each squash commit/);
});

test('a merge commit is refused, since --numstat would count it as no lines', () => {
	const root = mkdtempSync(join(tmpdir(), 'afd-epic-cost-merge-'));
	temps.push(root);
	const g = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
	g('init', '-q', '-b', 'main');
	g('config', 'user.email', 'test@example.invalid');
	g('config', 'user.name', 'Test');
	writeFileSync(join(root, 'a.md'), 'a\n');
	g('add', '-A');
	g('commit', '-qm', 'base');
	g('switch', '-qc', 'side');
	writeFileSync(join(root, 'b.md'), 'b\n');
	g('add', '-A');
	g('commit', '-qm', 'side');
	g('switch', '-q', 'main');
	writeFileSync(join(root, 'c.md'), 'c\n');
	g('add', '-A');
	g('commit', '-qm', 'main');
	g('merge', '-q', '--no-ff', '-m', 'merge', 'side');
	const result = spawnSync(process.execPath, [script, '--commit', 'HEAD'], {
		cwd: root,
		env,
		encoding: 'utf8',
	});
	assert.equal(result.status, 1);
	assert.match(result.stderr, /is a merge commit/);
});
