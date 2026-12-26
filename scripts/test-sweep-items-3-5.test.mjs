/** Failing-first tests for lushly-dev/afd#5971 items 3, 4, and 5 in test-sweep (JS parity). */
import assert from 'node:assert/strict';
import cp, { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { main as sweepMain } from '../endpoints/botcore/src/botcore/skills/bloat-sweeper/scripts/sweep.mjs';

function makeRepo(t, files) {
	const dir = mkdtempSync(join(tmpdir(), 'test-sweep-35-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const git = (args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
	const write = (rel, content) => {
		const full = join(dir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, 'utf8');
	};
	git(['init', '-q']);
	git(['config', 'user.email', 'test@example.com']);
	git(['config', 'user.name', 'Test']);
	for (const [rel, content] of Object.entries(files)) write(rel, content);
	git(['add', '.']);
	git(['commit', '-m', 'base commit']);
	git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);

	const origExec = cp.execFileSync;
	const readGh = t.mock.method(cp, 'execFileSync', (cmd, args, opts) => {
		if (cmd === 'gh') throw new Error('gh unavailable');
		return origExec(cmd, args, opts);
	});
	syncBuiltinESMExports();
	t.after(() => {
		readGh.mock.restore();
		syncBuiltinESMExports();
	});
	const isoAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
	return { dir, git, write, isoAgo };
}

test('test-sweep item 3: only fails when edited distinguishes edit-only, catch, flaky, never-failed, unknown (#5971)', (t) => {
	const { dir, isoAgo } = makeRepo(t, {
		'package.json': '{"name":"demo"}\n',
		'packages/core/package.json': '{"name":"core"}\n',
		'packages/core/src/never-failed.test.ts': "it('nf', () => expect(1).toBe(1));\n",
		'packages/core/src/real-catch.test.ts': "it('rc', () => expect(1).toBe(1));\n",
		'packages/core/src/edit-only.test.ts': "it('eo', () => expect(1).toBe(1));\n",
		'packages/core/src/flaky.test.ts': "it('fl', () => expect(1).toBe(1));\n",
		'packages/core/src/missing.test.ts': "it('ms', () => expect(1).toBe(1));\n",
	});
	const recordPath = join(dir, 'record.jsonl');
	const lines = [
		JSON.stringify({
			id: 'test-files:ci:000000000000000000000001',
			kind: 'test-files',
			v: 1,
			at: isoAgo(0.1),
			source: 'ci',
			run: 101,
			attempt: 1,
			workflow: '.github/workflows/ci.yml',
			check: 'ci.yml / test',
			where: 'pull_request',
			started: isoAgo(1.0),
			files: [
				['packages/core/src/never-failed.test.ts', 5.0, 'passed'],
				['packages/core/src/real-catch.test.ts', 5.0, 'failed'],
				['packages/core/src/edit-only.test.ts', 5.0, 'failed'],
				['packages/core/src/flaky.test.ts', 5.0, 'failed'],
			],
		}),
		JSON.stringify({
			id: 'pair:ci:000000000000000000000001',
			kind: 'pair',
			v: 2,
			at: isoAgo(0.1),
			source: 'ci',
			check: 'ci.yml / test / vitest',
			workflow: 'ci.yml',
			where: 'pull_request',
			failed_run: 101,
			failed_attempt: 1,
			failed_at: isoAgo(1.0),
			attempts: 1,
			passed_run: 102,
			passed_attempt: 1,
			passed_at: isoAgo(0.9),
			label: 'confirmed-catch',
			tests_failed: ['packages/core/src/real-catch.test.ts > rc'],
			diff_status: 'read',
		}),
		JSON.stringify({
			id: 'pair:ci:000000000000000000000002',
			kind: 'pair',
			v: 2,
			at: isoAgo(0.1),
			source: 'ci',
			check: 'ci.yml / test / vitest',
			workflow: 'ci.yml',
			where: 'pull_request',
			failed_run: 103,
			failed_attempt: 1,
			failed_at: isoAgo(1.0),
			attempts: 1,
			passed_run: 104,
			passed_attempt: 1,
			passed_at: isoAgo(0.9),
			label: 'tests-changed',
			tests_failed: ['packages/core/src/edit-only.test.ts > eo'],
			diff_status: 'read',
		}),
		JSON.stringify({
			id: 'pair:ci:000000000000000000000003',
			kind: 'pair',
			v: 2,
			at: isoAgo(0.1),
			source: 'ci',
			check: 'ci.yml / test / vitest',
			workflow: 'ci.yml',
			where: 'pull_request',
			failed_run: 105,
			failed_attempt: 1,
			failed_at: isoAgo(1.0),
			attempts: 1,
			passed_run: 106,
			passed_attempt: 1,
			passed_at: isoAgo(0.9),
			label: 'repeat-passed',
			tests_failed: ['packages/core/src/flaky.test.ts > fl'],
			diff_status: 'same',
		}),
	];
	writeFileSync(recordPath, `${lines.join('\n')}\n`, 'utf8');

	const json = JSON.parse(sweepMain(['tests', '--outcome', recordPath, '--json'], dir));
	assert.deepEqual(
		json.onlyFailsWhenEdited.map((x) => x.path),
		['packages/core/src/edit-only.test.ts']
	);
	const byPath = Object.fromEntries(json.files.map((f) => [f.path, f]));
	assert.equal(byPath['packages/core/src/edit-only.test.ts'].outcome.onlyFailsWhenEdited, true);
	assert.equal(byPath['packages/core/src/real-catch.test.ts'].outcome.onlyFailsWhenEdited, false);
	assert.equal(byPath['packages/core/src/flaky.test.ts'].outcome.onlyFailsWhenEdited, false);
	assert.equal(byPath['packages/core/src/never-failed.test.ts'].outcome.onlyFailsWhenEdited, false);
	assert.equal(byPath['packages/core/src/missing.test.ts'].outcome.status, 'unknown');

	const text = sweepMain(['tests', '--outcome', recordPath], dir);
	assert.match(text, /Only fails when edited/u);
	assert.match(text, /packages\/core\/src\/edit-only\.test\.ts/u);
});

test('test-sweep items 4 and 5: when-it-runs groups, slow new daily default, and per-merge budget with --pr-check (#5971)', (t) => {
	const { dir, git, write, isoAgo } = makeRepo(t, {
		'package.json': '{"name":"demo"}\n',
		'botcore.toml': [
			'[gate_outcome]',
			'per_merge_budget_minutes = 1.0',
			'slow_new_test_seconds = 10.0',
			'[gate_outcome.test_groups]',
			'every-merge = ["packages/core/src/unit/**/*.test.ts", "packages/core/src/overlap.test.ts"]',
			'daily = ["packages/core/src/daily/**/*.test.ts", "packages/core/src/overlap.test.ts"]',
			'before-release = ["packages/core/src/release/**/*.test.ts"]',
			'',
		].join('\n'),
		'packages/core/package.json': '{"name":"core"}\n',
		'packages/core/src/unit/base.test.ts': "it('b', () => expect(1).toBe(1));\n",
		'packages/core/src/daily/slow.test.ts': "it('d', () => expect(1).toBe(1));\n",
		'packages/core/src/release/rel.test.ts': "it('r', () => expect(1).toBe(1));\n",
		'packages/core/src/overlap.test.ts': "it('o', () => expect(1).toBe(1));\n",
		'packages/core/src/ungrouped.test.ts': "it('u', () => expect(1).toBe(1));\n",
	});
	write('packages/core/src/unit/new-slow.test.ts', "it('ns', () => expect(1).toBe(1));\n");
	git(['add', '.']);
	git(['commit', '-m', 'add slow test']);

	const recordPath = join(dir, 'record.jsonl');
	const lines = [
		JSON.stringify({
			id: 'test-files:ci:000000000000000000000010',
			kind: 'test-files',
			v: 1,
			at: isoAgo(0.1),
			source: 'ci',
			run: 201,
			attempt: 1,
			workflow: '.github/workflows/ci.yml',
			check: 'ci.yml / test',
			where: 'pull_request',
			started: isoAgo(2.0),
			files: [
				['packages/core/src/unit/base.test.ts', 45.0, 'passed'],
				['packages/core/src/daily/slow.test.ts', 300.0, 'passed'],
			],
		}),
		JSON.stringify({
			id: 'test-files:ci:000000000000000000000011',
			kind: 'test-files',
			v: 1,
			at: isoAgo(0.05),
			source: 'ci',
			run: 202,
			attempt: 1,
			workflow: '.github/workflows/ci.yml',
			check: 'ci.yml / test',
			where: 'pull_request',
			started: isoAgo(0.05),
			files: [
				['packages/core/src/unit/base.test.ts', 45.0, 'passed'],
				['packages/core/src/unit/new-slow.test.ts', 25.0, 'passed'],
				['packages/core/src/daily/slow.test.ts', 300.0, 'passed'],
			],
		}),
	];
	writeFileSync(recordPath, `${lines.join('\n')}\n`, 'utf8');

	const json = JSON.parse(
		sweepMain(['tests', '--outcome', recordPath, '--base', 'origin/main', '--json'], dir)
	);
	assert.equal(json.whenItRuns.configured, true);
	assert.deepEqual(
		json.whenItRuns.ungrouped.map((u) => u.file),
		['packages/core/src/ungrouped.test.ts']
	);
	assert.deepEqual(
		json.whenItRuns.multipleGroups.map((m) => m.file),
		['packages/core/src/overlap.test.ts']
	);
	assert.deepEqual(
		json.whenItRuns.slowNewTests.map((s) => s.file),
		['packages/core/src/unit/new-slow.test.ts']
	);
	assert.equal(json.whenItRuns.slowNewTests[0].defaultGroup, 'daily');
	assert.equal(json.perMergeBudget.overBudget, true);
	assert.equal(json.perMergeBudget.pushedOverBudget, true);
	assert.equal(json.perMergeBudget.topAdders[0].file, 'packages/core/src/unit/new-slow.test.ts');

	// --pr-check prints concise report-only output (never throws/blocks)
	const prText = sweepMain(
		['tests', '--pr-check', '--outcome', recordPath, '--base', 'origin/main'],
		dir
	);
	assert.match(prText, /When-it-runs check/u);
	assert.match(prText, /Per-merge time budget/u);
	assert.match(prText, /packages\/core\/src\/unit\/new-slow\.test\.ts/u);

	// Missing timing records -> unknown (never 0 or within budget)
	const noRec = JSON.parse(sweepMain(['tests', '--base', 'origin/main', '--json'], dir));
	assert.equal(noRec.perMergeBudget.status, 'unknown');
	assert.equal(noRec.perMergeBudget.totalMinutes, null);
	assert.equal(noRec.perMergeBudget.overBudget, null);
});

test('test-sweep: partial per-merge timing reports unknown and reuses saved report budget (#5971)', (t) => {
	const { dir, isoAgo } = makeRepo(t, {
		'package.json': '{"name":"demo"}\n',
		'botcore.toml': [
			'[gate_outcome]',
			'per_merge_budget_minutes = 15.0',
			'[gate_outcome.test_groups]',
			'every-merge = ["packages/core/src/**/*.test.ts"]',
			'',
		].join('\n'),
		'packages/core/package.json': '{"name":"core"}\n',
		'packages/core/src/a.test.ts': "it('a', () => expect(1).toBe(1));\n",
		'packages/core/src/b.test.ts': "it('b', () => expect(1).toBe(1));\n",
	});
	const recordPath = join(dir, 'record.jsonl');
	writeFileSync(
		recordPath,
		`${JSON.stringify({
			id: 'test-files:ci:000000000000000000000020',
			kind: 'test-files',
			v: 1,
			at: isoAgo(0.1),
			source: 'ci',
			run: 301,
			attempt: 1,
			workflow: '.github/workflows/ci.yml',
			check: 'ci.yml / test',
			where: 'pull_request',
			started: isoAgo(0.5),
			files: [['packages/core/src/a.test.ts', 1.2, 'passed']],
		})}\n`,
		'utf8'
	);
	const partial = JSON.parse(
		sweepMain(['tests', '--outcome', recordPath, '--base', 'origin/main', '--json'], dir)
	);
	assert.equal(partial.perMergeBudget.status, 'partial');
	assert.equal(partial.perMergeBudget.overBudget, null);
	assert.equal(partial.perMergeBudget.pushedOverBudget, null);
	assert.match(partial.perMergeBudget.message, /^unknown:/u);

	const savedPath = join(dir, 'saved-report.json');
	writeFileSync(
		savedPath,
		JSON.stringify({
			rows: [{ file: 'packages/core/src/a.test.ts', runs: 2, timed: 2, seconds_per_week: 10.0 }],
			costly_and_quiet: [],
			more: { rows: 4 },
			window: { days: 7 },
			per_merge_budget: {
				status: 'measured',
				groups_configured: true,
				budget_minutes: 1.0,
				total_minutes: 9.9,
				base_total_minutes: 9.0,
				added_minutes: 0.9,
				over_budget: true,
				pushed_over_budget: false,
				per_merge_files: 5,
				measured_files: 5,
				unknown_files: 0,
				top_adders: [],
				base: 'origin/main',
				settings_source: 'botcore.toml',
				message: 'Per-merge run is over the 1.00 min budget (9.90 min).',
			},
		}),
		'utf8'
	);
	const fromSaved = JSON.parse(
		sweepMain(['tests', '--outcome', savedPath, '--base', 'origin/main', '--json'], dir)
	);
	assert.equal(fromSaved.perMergeBudget.overBudget, true);
	assert.equal(fromSaved.perMergeBudget.totalMinutes, 9.9);
});

test('test-sweep: unresolved explicit --base throws with suggestion and missing default marks unknown (#5971)', (t) => {
	const { dir, git } = makeRepo(t, {
		'package.json': '{"name":"demo"}\n',
		'botcore.toml':
			'[gate_outcome.test_groups]\nevery-merge = ["packages/core/src/**/*.test.ts"]\n',
		'packages/core/package.json': '{"name":"core"}\n',
		'packages/core/src/a.test.ts': "it('a', () => expect(1).toBe(1));\n",
	});
	assert.throws(
		() => sweepMain(['tests', '--pr-check', '--base', 'typo-ref'], dir),
		/Base ref 'typo-ref' not found.*git fetch/u
	);
	git(['checkout', '-q', '-b', 'topic']);
	try {
		git(['branch', '-D', 'main']);
	} catch {}
	try {
		git(['branch', '-D', 'master']);
	} catch {}
	git(['update-ref', '-d', 'refs/remotes/origin/main']);
	const res = JSON.parse(sweepMain(['tests', '--json'], dir));
	assert.equal(res.whenItRuns.branchStatus, 'unknown');
	assert.equal(res.perMergeBudget.branchStatus, 'unknown');
});

test('test-sweep: TOML parser handles quoted brackets, inline/dotted test_groups, and invalid config fallback (#5971)', (t) => {
	const { dir } = makeRepo(t, {
		'package.json': '{"name":"demo"}\n',
		'botcore.toml': [
			'[gate_outcome]',
			'test_groups.daily = ["packages/core/src/daily/*.test.ts"]',
			'[gate_outcome.test_groups]',
			'every-merge = [',
			'  "packages/core/src/[slug]/*.test.ts",',
			'  "packages/core/src/unit/*.test.ts",',
			']',
			'',
		].join('\n'),
		'packages/core/package.json': '{"name":"core"}\n',
		'packages/core/src/[slug]/page.test.ts': "it('p', () => expect(1).toBe(1));\n",
		'packages/core/src/unit/u.test.ts': "it('u', () => expect(1).toBe(1));\n",
		'packages/core/src/daily/d.test.ts': "it('d', () => expect(1).toBe(1));\n",
	});
	const res = JSON.parse(sweepMain(['tests', '--base', 'origin/main', '--json'], dir));
	assert.equal(res.whenItRuns.status, 'ok');
	assert.equal(res.whenItRuns.counts['every-merge'], 2);
	assert.equal(res.whenItRuns.counts.daily, 1);

	// Invalid group name triggers warning and falls back to unconfigured defaults.
	writeFileSync(
		join(dir, 'botcore.toml'),
		'[gate_outcome.test_groups]\nunknown-group = ["packages/**/*.test.ts"]\n',
		'utf8'
	);
	const bad = JSON.parse(sweepMain(['tests', '--base', 'origin/main', '--json'], dir));
	assert.equal(bad.whenItRuns.configured, false);
	assert.ok(bad.whenItRuns.warnings.length > 0);
});

test('test-sweep: saved report averages duration over timed runs not total runs (#5971)', (t) => {
	const { dir, git, write } = makeRepo(t, {
		'package.json': '{"name":"demo"}\n',
		'botcore.toml': [
			'[gate_outcome]',
			'slow_new_test_seconds = 10.0',
			'[gate_outcome.test_groups]',
			'every-merge = ["packages/core/src/**/*.test.ts"]',
			'',
		].join('\n'),
		'packages/core/package.json': '{"name":"core"}\n',
		'packages/core/src/base.test.ts': "it('b', () => expect(1).toBe(1));\n",
	});
	write('packages/core/src/new-slow.test.ts', "it('n', () => expect(1).toBe(1));\n");
	git(['add', '.']);
	git(['commit', '-m', 'add slow test']);
	const savedPath = join(dir, 'saved.json');
	writeFileSync(
		savedPath,
		JSON.stringify({
			window: { days: 7 },
			costly_and_quiet: [],
			rows: [
				{
					file: 'packages/core/src/new-slow.test.ts',
					runs: 10,
					timed: 1,
					seconds_per_week: 50.0,
				},
			],
		}),
		'utf8'
	);
	const res = JSON.parse(
		sweepMain(['tests', '--outcome', savedPath, '--base', 'origin/main', '--json'], dir)
	);
	assert.deepEqual(
		res.whenItRuns.slowNewTests.map((s) => s.file),
		['packages/core/src/new-slow.test.ts']
	);
	assert.equal(res.whenItRuns.slowNewTests[0].secondsPerRun, 50);
});

test('test-sweep: default base resolves refs/remotes/origin/HEAD first (#5971)', (t) => {
	const { dir, git, write } = makeRepo(t, {
		'package.json': '{"name":"demo"}\n',
		'packages/core/package.json': '{"name":"core"}\n',
		'packages/core/src/base.test.ts': "it('b', () => expect(1).toBe(1));\n",
	});
	git(['checkout', '-q', '-b', 'trunk']);
	try {
		git(['branch', '-D', 'main']);
	} catch {}
	try {
		git(['branch', '-D', 'master']);
	} catch {}
	git(['update-ref', '-d', 'refs/remotes/origin/main']);
	git(['update-ref', 'refs/remotes/origin/trunk', 'HEAD']);
	git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk']);
	write('packages/core/src/added.test.ts', "it('a', () => expect(1).toBe(1));\n");
	git(['add', '.']);
	git(['commit', '-m', 'add on trunk']);

	const res = JSON.parse(sweepMain(['tests', '--json'], dir));
	assert.equal(res.whenItRuns.branchStatus, 'read');
	assert.equal(res.whenItRuns.base, 'refs/remotes/origin/HEAD');
	assert.deepEqual(res.whenItRuns.newFilesWithoutTiming, ['packages/core/src/added.test.ts']);
});

test('test-sweep: saved report preserves only_fails_when_edited across merge and prints omitted edit-only count (#5971)', (t) => {
	const { dir } = makeRepo(t, {
		'package.json': '{"name":"demo"}\n',
		'packages/core/package.json': '{"name":"core"}\n',
		'packages/core/src/both.test.ts': "it('b', () => expect(1).toBe(1));\n",
	});
	const savedPath = join(dir, 'saved.json');
	writeFileSync(
		savedPath,
		JSON.stringify({
			window: { days: 7 },
			rows: [],
			only_fails_when_edited: [
				{ file: 'packages/core/src/both.test.ts', runs: 25, tests_changed_failures: 3 },
			],
			costly_and_quiet: [
				{
					file: 'packages/core/src/both.test.ts',
					runs: 25,
					minutes_per_week: 8.0,
					seconds_per_week: 480.0,
					real_catches: 0,
				},
			],
			more: { only_fails_when_edited: 2 },
		}),
		'utf8'
	);
	const json = JSON.parse(
		sweepMain(['tests', '--outcome', savedPath, '--base', 'origin/main', '--json'], dir)
	);
	assert.deepEqual(
		json.onlyFailsWhenEdited.map((x) => x.path),
		['packages/core/src/both.test.ts']
	);
	const text = sweepMain(['tests', '--outcome', savedPath, '--base', 'origin/main'], dir);
	assert.match(text, /2 only-fails-when-edited/u);
});

test('test-sweep: pyproject.toml tool.botcore takes precedence over botcore.toml (#5971)', (t) => {
	const { dir } = makeRepo(t, {
		'package.json': '{"name":"demo"}\n',
		'pyproject.toml': [
			'[tool.botcore.gate_outcome]',
			'per_merge_budget_minutes = 7.5',
			'[tool.botcore.gate_outcome.test_groups]',
			'daily = ["packages/core/src/**/*.test.ts"]',
			'',
		].join('\n'),
		'botcore.toml': [
			'[gate_outcome]',
			'per_merge_budget_minutes = 22.0',
			'[gate_outcome.test_groups]',
			'every-merge = ["packages/core/src/**/*.test.ts"]',
			'',
		].join('\n'),
		'packages/core/package.json': '{"name":"core"}\n',
		'packages/core/src/a.test.ts': "it('a', () => expect(1).toBe(1));\n",
	});
	const res = JSON.parse(sweepMain(['tests', '--base', 'origin/main', '--json'], dir));
	assert.equal(res.perMergeBudget.budgetMinutes, 7.5);
	assert.equal(res.whenItRuns.counts.daily, 1);
	assert.equal(res.whenItRuns.counts['every-merge'], 0);
});

test('test-sweep: TOML array-of-tables header after [gate_outcome] ends section cleanly (#5971)', (t) => {
	const { dir } = makeRepo(t, {
		'package.json': '{"name":"demo"}\n',
		'botcore.toml': [
			'[gate_outcome]',
			'per_merge_budget_minutes = 12.0',
			'[gate_outcome.test_groups]',
			'every-merge = ["packages/core/src/**/*.test.ts"]',
			'[[skills.traps]]',
			'name = "example"',
			'',
		].join('\n'),
		'packages/core/package.json': '{"name":"core"}\n',
		'packages/core/src/a.test.ts': "it('a', () => expect(1).toBe(1));\n",
	});
	const res = JSON.parse(sweepMain(['tests', '--base', 'origin/main', '--json'], dir));
	assert.equal(res.whenItRuns.configured, true);
	assert.equal(res.whenItRuns.counts['every-merge'], 1);
	assert.equal(res.perMergeBudget.budgetMinutes, 12.0);
});
