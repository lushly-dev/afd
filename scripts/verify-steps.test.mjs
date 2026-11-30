import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	chmodSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { CHECK } from './affected/suites.generated.mjs';
import { parseArgs } from './affected.mjs';
import { readRecord } from './verify-record.mjs';
import { runPlan, runRecorded } from './verify-runs.mjs';
import { FLAKY_MARKER, MAX_RETRIED_STEPS, RETRIES_MARKER, summaryLines } from './verify-steps.mjs';

/** Steps that fail their first `failures[name]` runs, then pass; `runs[name]` counts every run. */
function scripted(failures) {
	const runs = {};
	const order = [];
	const execute = async (step) => {
		runs[step.name] = (runs[step.name] ?? 0) + 1;
		order.push(step.name);
		if (runs[step.name] <= (failures[step.name] ?? 0))
			throw Object.assign(new Error(`${step.name} failed`), { status: 3 });
	};
	return { execute, runs, order };
}

/** A record that keeps its lines, as `startRun` would write them. */
function recorder() {
	const lines = [];
	return {
		lines,
		step: (index, fields) => lines.push({ kind: 'step', index, ...fields }),
		retry: (index, fields) => lines.push({ kind: 'retry', index, ...fields }),
		end: (fields) => lines.push({ kind: 'end', ...fields }),
	};
}

const steps = (...names) => names.map((name) => ({ name }));
const quiet = { log: () => {}, now: () => 0 };
const outcome = (results) => results.map(({ name, ok, retried }) => ({ name, ok, retried }));

test('without --retry-failed a failed step fails and is never run again', async () => {
	const { execute, runs } = scripted({ flaky: 1 });
	const results = await runPlan({
		steps: steps('a', 'flaky', 'b'),
		execute,
		runs: recorder(),
		keepGoing: true,
		...quiet,
	});
	assert.equal(runs.flaky, 1);
	assert.deepEqual(outcome(results), [
		{ name: 'a', ok: true, retried: undefined },
		{ name: 'flaky', ok: false, retried: undefined },
		{ name: 'b', ok: true, retried: undefined },
	]);
});

test('without --retry-failed or --keep-going the first failure throws its own error', async () => {
	const { execute, runs } = scripted({ broken: 1 });
	await assert.rejects(
		runPlan({ steps: steps('broken', 'after'), execute, runs: recorder(), ...quiet }),
		(error) => error.status === 3
	);
	assert.equal(runs.after, undefined);
});

test('a step that fails once and passes on its retry passes, marked and recorded as retried', async () => {
	const { execute, runs } = scripted({ flaky: 1 });
	const record = recorder();
	const results = await runPlan({
		steps: steps('flaky', 'steady'),
		execute,
		runs: record,
		retryFailed: true,
		...quiet,
	});
	assert.deepEqual(runs, { flaky: 2, steady: 1 }, 'a step that passed is not run again');
	assert.deepEqual(outcome(results), [
		{ name: 'flaky', ok: true, retried: 'passed' },
		{ name: 'steady', ok: true, retried: undefined },
	]);
	assert.equal(results[0].result, 'passed');
	assert.deepEqual(
		record.lines.map(({ kind, index, result }) => [kind, index, result]),
		[
			['step', 0, 'failed'],
			['step', 1, 'passed'],
			['retry', 0, 'passed'],
		],
		'the first attempt keeps its failed step line, and the retry has a line of its own'
	);
});

test('a step that fails its retry too still fails', async () => {
	const { execute, runs } = scripted({ broken: 2 });
	const [result] = await runPlan({
		steps: steps('broken'),
		execute,
		runs: recorder(),
		retryFailed: true,
		...quiet,
	});
	assert.equal(runs.broken, 2, 'retried once, never twice');
	assert.deepEqual(
		{ ok: result.ok, result: result.result, retried: result.retried },
		{ ok: false, result: 'failed', retried: 'failed' }
	);
});

test('retries run after every other step, in order', async () => {
	const { execute, order } = scripted({ x: 1, z: 1 });
	await runPlan({
		steps: steps('x', 'y', 'z'),
		execute,
		runs: recorder(),
		retryFailed: true,
		...quiet,
	});
	assert.deepEqual(order, ['x', 'y', 'z', 'x', 'z']);
});

test(`more than ${MAX_RETRIED_STEPS} failed steps are not retried`, async () => {
	const names = Array.from({ length: MAX_RETRIED_STEPS + 1 }, (_, i) => `f${i}`);
	const { execute, runs } = scripted(Object.fromEntries(names.map((name) => [name, 1])));
	const lines = [];
	const results = await runPlan({
		steps: steps(...names),
		execute,
		runs: recorder(),
		retryFailed: true,
		log: (line) => lines.push(line),
		now: () => 0,
	});
	assert.ok(names.every((name) => runs[name] === 1));
	assert.ok(results.every((result) => !result.ok && result.retried === undefined));
	assert.match(lines.join('\n'), /3 steps failed; --retry-failed retries at most 2, so none is/);
});

test('--retry-failed runs every step after a failure, so a retried pass never stands for unrun ones', async () => {
	const { execute, runs } = scripted({ flaky: 1, broken: 2 });
	const results = await runPlan({
		steps: steps('flaky', 'after', 'broken'),
		execute,
		runs: recorder(),
		retryFailed: true,
		...quiet,
	});
	assert.deepEqual(runs, { flaky: 2, after: 1, broken: 2 });
	assert.deepEqual(
		results.map(({ name, ok }) => ({ name, ok })),
		[
			{ name: 'flaky', ok: true },
			{ name: 'after', ok: true },
			{ name: 'broken', ok: false },
		]
	);
});

test('a step a signal stopped is never retried, and neither is any other', async () => {
	const runs = {};
	const execute = async (step) => {
		runs[step.name] = (runs[step.name] ?? 0) + 1;
		if (step.name === 'flaky') throw new Error('flaky');
		if (step.name === 'cut') throw Object.assign(new Error('cut'), { signal: 'SIGTERM' });
	};
	const results = await runPlan({
		steps: steps('flaky', 'cut'),
		execute,
		runs: recorder(),
		retryFailed: true,
		...quiet,
	});
	assert.deepEqual(runs, { flaky: 1, cut: 1 });
	assert.deepEqual(
		results.map(({ result }) => result),
		['failed', 'stopped']
	);
});

test("a group step's retry opens with its [verify] line, so its output is read as its own", async () => {
	const { execute } = scripted({ 'check (ci.yml)': 1, lint: 2 });
	const lines = [];
	await runPlan({
		steps: [{ name: 'check (ci.yml)', group: 'check' }, { name: 'lint' }],
		execute,
		runs: recorder(),
		retryFailed: true,
		log: (line) => lines.push(line),
		now: () => 0,
	});
	assert.deepEqual(lines, [
		`\n${RETRIES_MARKER}{"steps":["check (ci.yml)","lint"]}`,
		'\n[verify] check (ci.yml)',
	]);
});

test('a retry a signal stopped is marked stopped, and ends the retries', async () => {
	const runs = {};
	const execute = async (step) => {
		runs[step.name] = (runs[step.name] ?? 0) + 1;
		if (step.name === 'a' && runs.a === 2)
			throw Object.assign(new Error('cut'), { signal: 'SIGKILL' });
		if (runs[step.name] === 1) throw new Error(step.name);
	};
	const record = recorder();
	const results = await runPlan({
		steps: steps('a', 'b'),
		execute,
		runs: record,
		retryFailed: true,
		...quiet,
	});
	assert.deepEqual(runs, { a: 2, b: 1 }, 'b is not retried once a retry was stopped');
	assert.deepEqual(
		results.map(({ result, retried }) => [result, retried]),
		[
			['stopped', 'stopped'],
			['failed', undefined],
		]
	);
	const { kind, index, result } = record.lines.at(-1);
	assert.deepEqual({ kind, index, result }, { kind: 'retry', index: 0, result: 'stopped' });
	assert.equal(
		summaryLines(results.map((r) => ({ ...r, seconds: 0 })))[3],
		'[verify] retried once: a: failed, then was stopped on its one retry'
	);
});

test('a marker line opens the retries and names the steps retried', async () => {
	const { execute } = scripted({ a: 1, c: 1 });
	const lines = [];
	await runPlan({
		steps: steps('a', 'b', 'c'),
		execute,
		runs: recorder(),
		retryFailed: true,
		log: (line) => lines.push(line),
		now: () => 0,
	});
	assert.deepEqual(lines, [`\n${RETRIES_MARKER}{"steps":["a","c"]}`]);
	assert.equal(RETRIES_MARKER, 'botcore-factory-retries: ');
});

test('no marker line when nothing failed or nothing is retried', async () => {
	for (const failures of [{}, { x: 1, y: 1, z: 1 }]) {
		const { execute } = scripted(failures);
		const lines = [];
		await runPlan({
			steps: steps('x', 'y', 'z'),
			execute,
			runs: recorder(),
			retryFailed: true,
			log: (line) => lines.push(line),
			now: () => 0,
		});
		assert.ok(lines.every((line) => !line.includes(RETRIES_MARKER)));
	}
});

test('runRecorded ends a run whose failed step passed on its retry as passed', async () => {
	const { execute } = scripted({ flaky: 1 });
	const record = recorder();
	const results = await runRecorded({
		steps: steps('flaky'),
		execute,
		runs: record,
		retryFailed: true,
		treeAtEnd: () => 'tree',
	});
	assert.equal(results[0].retried, 'passed');
	assert.deepEqual(record.lines.at(-1), { kind: 'end', status: 'passed', treeAtEnd: 'tree' });
});

test('the summary keeps its rows as botcore.failures reads them, then names every retry', () => {
	const results = [
		{ name: 'check (ci.yml)', ok: true, seconds: 40 },
		{ name: 'loam.yml: pnpm test', ok: true, seconds: 12, retried: 'passed' },
		{ name: 'violet.yml: pnpm test', ok: false, seconds: 9, retried: 'failed' },
	];
	const lines = summaryLines(results);
	assert.deepEqual(lines, [
		'[verify] summary',
		'  pass  40s  check (ci.yml)',
		'  pass  12s  loam.yml: pnpm test',
		'  FAIL  9s  violet.yml: pnpm test',
		'[verify] retried once: loam.yml: pnpm test: failed, then passed on its one retry',
		'[verify] retried once: violet.yml: pnpm test: failed again on its one retry',
		`${FLAKY_MARKER}{"step":"loam.yml: pnpm test"}`,
	]);
	// botcore.failures' row pattern (_SUMMARY_ROW): every row gives back the step's own name, so a
	// failed step's output is found by its `[verify] <name>` line (lushly-dev/afd#3282).
	const row = /^\s*(pass|FAIL)\s+\d+s\s+(.+?)\s*$/;
	assert.deepEqual(
		lines.slice(1, 4).map((line) => line.match(row)?.[2]),
		results.map(({ name }) => name)
	);
	assert.ok(
		lines.slice(4).every((line) => !row.test(line)),
		'nothing after the rows reads as one'
	);
	assert.equal(FLAKY_MARKER, 'botcore-factory-flaky: ');
});

test('a summary with no retry has no retry or marker line', () => {
	const lines = summaryLines([{ name: 'a', ok: true, seconds: 1 }]);
	assert.deepEqual(lines, ['[verify] summary', '  pass  1s  a']);
});

test('verify reads --retry-failed, and leaves it off by default', () => {
	assert.equal(parseArgs(['verify', '--keep-going']).retryFailed, false);
	assert.equal(parseArgs(['verify', '--keep-going', '--retry-failed']).retryFailed, true);
});

/**
 * A small repository verify runs in for real: this checkout's scripts, one workflow (`fixture.yml`,
 * triggered by `src/**`) whose steps are `node steps/step.mjs <name> <fails>` (each fails its first
 * `<fails>` runs, counting them outside the tree), and a `pnpm check` that passes, through an
 * `npx` stand-in first on PATH (a shell script, and `npx.cmd` for cmd.exe on Windows). The branch changes `src/a.txt`, so the plan is the check and the steps.
 */
function verifyFixture(t, stepArgs) {
	const outer = mkdtempSync(join(tmpdir(), 'afd-verify-retry-'));
	t.after(() => rmSync(outer, { recursive: true, force: true }));
	const root = join(outer, 'repo');
	const [bin, counts, state] = ['bin', 'counts', 'state'].map((name) => join(outer, name));
	for (const dir of [root, bin, counts, state]) mkdirSync(dir, { recursive: true });
	const write = (file, text) => {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), text);
	};
	cpSync(import.meta.dirname, join(root, 'scripts'), {
		recursive: true,
		filter: (source) => !source.includes('node_modules'),
	});
	const runs = stepArgs.map((args) => `node steps/step.mjs ${args}`);
	write(
		'scripts/affected/suites.generated.mjs',
		`export const CHECK = ${JSON.stringify(CHECK)};\nexport const SUITES = ${JSON.stringify([
			{ workflow: 'fixture.yml', tools: [], steps: runs.map((run) => ({ run })) },
		])};\n`
	);
	write(
		'.github/workflows/fixture.yml',
		"name: Fixture\non:\n  pull_request:\n    paths:\n      - 'src/**'\njobs:\n  test:\n" +
			'    runs-on: ubuntu-latest\n    steps:\n' +
			runs.map((run) => `      - run: ${run}\n`).join('')
	);
	write(
		'steps/step.mjs',
		[
			"import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
			"import { join } from 'node:path';",
			'const [name, fails] = process.argv.slice(2);',
			'const file = join(process.env.FIXTURE_COUNTS, name);',
			"const count = (existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0) + 1;",
			'writeFileSync(file, String(count));',
			'console.log(`${name}: run ${count}`);',
			'process.exitCode = count <= Number(fails) ? 1 : 0;',
			'',
		].join('\n')
	);
	write('lefthook.yml', 'check:\n  commands:\n    lint:\n      run: pnpm lint\n');
	write('pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n');
	write('package.json', '{ "name": "fixture", "private": true }\n');
	write('src/a.txt', 'base\n');
	writeFileSync(join(bin, 'npx'), '#!/bin/sh\nexit 0\n');
	chmodSync(join(bin, 'npx'), 0o755);
	writeFileSync(join(bin, 'npx.cmd'), '@exit /b 0\r\n');

	// Hook and scope variables of the session running this test must not reach the fixture.
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) => !/^(GIT_|LEFTHOOK|AFD_SCOPE$|AFD_BASE$|AFD_VERIFY_RUNS_STATE$)/i.test(key)
		)
	);
	const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
	env[pathKey] = `${bin}${delimiter}${env[pathKey] ?? ''}`;
	// Nor may this machine's git config: a global hooks path, signing or templates (as
	// branch-squash.test.mjs seals it).
	const gitConfig = join(outer, 'gitconfig');
	writeFileSync(gitConfig, '');
	Object.assign(env, {
		AFD_VERIFY_RUNS_STATE: state,
		FIXTURE_COUNTS: counts,
		GIT_CONFIG_GLOBAL: gitConfig,
		GIT_CONFIG_NOSYSTEM: '1',
	});
	const git = (...args) =>
		execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], {
			cwd: root,
			encoding: 'utf8',
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
	git('init', '-q', '-b', 'main');
	git('remote', 'add', 'origin', 'https://github.com/example/fixture.git');
	git('add', '-A');
	git('commit', '-q', '-m', 'base');
	git('update-ref', 'refs/remotes/origin/main', 'HEAD');
	git('switch', '-q', '-c', 'feat/x');
	write('src/a.txt', 'changed\n');
	git('commit', '-q', '-am', 'change');

	const verify = () => {
		const done = spawnSync(
			process.execPath,
			[join(root, 'scripts/affected.mjs'), 'verify', '--retry-failed'],
			{ cwd: root, encoding: 'utf8', env }
		);
		return { ...done, output: `${done.stdout}\n${done.stderr}` };
	};
	const ran = (name) => Number(readFileSync(join(counts, name), 'utf8'));
	const recordFile = git(
		'rev-parse',
		'--path-format=absolute',
		'--git-path',
		'afd-verify-record.json'
	).trim();
	const runLines = () =>
		readFileSync(join(state, 'afd/verify-runs/example/fixture/runs.jsonl'), 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line));
	return {
		verify,
		ran,
		record: () => readRecord(recordFile),
		runLines,
		head: git('rev-parse', 'HEAD').trim(),
	};
}

const FLAKY = 'fixture.yml: node steps/step.mjs flaky 1';
const BROKEN = 'fixture.yml: node steps/step.mjs broken 2';
const STEADY = 'fixture.yml: node steps/step.mjs steady 0';

test('verify --retry-failed end to end: a flake passes, is named, and stays in both records', (t) => {
	const fixture = verifyFixture(t, ['flaky 1', 'steady 0']);
	const done = fixture.verify();
	assert.equal(done.status, 0, done.output);
	assert.deepEqual([fixture.ran('flaky'), fixture.ran('steady')], [2, 1]);
	assert.match(done.output, new RegExp(`^${RETRIES_MARKER}\\{"steps":\\["${FLAKY}"\\]\\}$`, 'm'));
	assert.ok(
		done.output.includes(`[verify] retried once: ${FLAKY}: failed, then passed on its one retry`)
	);
	assert.ok(done.output.includes(`${FLAKY_MARKER}${JSON.stringify({ step: FLAKY })}`));
	assert.ok(!done.output.includes(`${FLAKY_MARKER}${JSON.stringify({ step: STEADY })}`));
	// The pass pre-push accepts keeps which step passed only on its retry (lushly-dev/afd#3313).
	const record = fixture.record();
	assert.equal(record.head, fixture.head);
	assert.deepEqual(record.results, [
		{ name: 'check (ci.yml)', ok: true },
		{ name: FLAKY, ok: true, retried: 'passed' },
		{ name: STEADY, ok: true },
	]);
	// The run record keeps the first attempt on the step line and the retry on its own line.
	const lines = fixture.runLines();
	const of = (kind) => lines.filter((line) => line.kind === kind);
	assert.equal(of('plan')[0].options.retry_failed, true);
	assert.deepEqual(
		of('step').map(({ index, result }) => [index, result]),
		[
			[0, 'passed'],
			[1, 'failed'],
			[2, 'passed'],
		]
	);
	assert.deepEqual(
		of('retry').map(({ index, result }) => [index, result]),
		[[1, 'passed']]
	);
	assert.equal(of('end')[0].status, 'passed');
});

test('verify --retry-failed end to end: a step that fails its retry fails verify and records no pass', (t) => {
	const fixture = verifyFixture(t, ['broken 2', 'steady 0']);
	const done = fixture.verify();
	assert.equal(done.status, 1, done.output);
	assert.equal(fixture.ran('broken'), 2);
	assert.ok(
		done.output.includes(`[verify] retried once: ${BROKEN}: failed again on its one retry`)
	);
	assert.ok(done.output.includes(`  FAIL  `) && !done.output.includes(FLAKY_MARKER));
	assert.equal(fixture.record(), null);
	const lines = fixture.runLines();
	assert.deepEqual(
		lines.filter((line) => line.kind === 'retry').map(({ index, result }) => [index, result]),
		[[1, 'failed']]
	);
	assert.equal(lines.find((line) => line.kind === 'end').status, 'failed');
});
