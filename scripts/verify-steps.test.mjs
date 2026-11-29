import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgs } from './affected.mjs';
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
