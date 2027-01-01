import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CHECK, SUITES } from './affected/suites.generated.mjs';
import { parseWorkflow } from './ci/parse-workflow.mjs';
import { resolveWorkflowPaths, WORKFLOW_GRAPH } from './ci/workflow-graph.mjs';
import { checkStep, rewriteWorkflowPaths, stepOf, syncCi } from './sync-ci.mjs';

const repoRoot = join(import.meta.dirname, '..');

test('parseWorkflow extracts triggers, paths, jobs, timeouts, working directories and gates', () => {
	const wf = parseWorkflow(`name: Sample
on:
  push:
    branches: [main]
    paths:
      - 'a/**'
      - '!a/docs/**'
  pull_request:
    branches: [main]
    paths: ['a/**', '!a/docs/**']
  schedule:
    - cron: '0 6 * * *'
jobs:
  queue:
    uses: ./.github/workflows/queue.yml
    with:
      workflow: sample.yml
  scope:
    timeout-minutes: 5
    needs: queue
    if: needs.queue.outputs.run == 'true'
    steps:
      - id: run
        run: node scripts/affected.mjs gate --path a/ --except a/docs/
  check:
    timeout-minutes: 20
    needs: [scope]
    defaults:
      run:
        working-directory: packages/a
    steps:
      - name: Test
        run: |
          cargo fmt --check
          cargo test --locked
`);
	assert.equal(wf.name, 'Sample');
	assert.deepEqual(wf.triggers.push.paths, ['a/**', '!a/docs/**']);
	assert.deepEqual(wf.triggers.pull_request.paths, ['a/**', '!a/docs/**']);
	assert.ok(wf.triggers.schedule);
	assert.equal(wf.jobs.queue.uses, './.github/workflows/queue.yml');
	assert.equal(wf.jobs.scope.timeoutMinutes, 5);
	assert.equal(wf.jobs.check.timeoutMinutes, 20);
	assert.equal(wf.jobs.check.defaultWorkingDirectory, 'packages/a');
	assert.deepEqual(wf.gates.get('run'), ['--path', 'a/', '--except', 'a/docs/']);
	assert.equal(wf.jobs.check.steps[0].run, 'cargo fmt --check\ncargo test --locked');
});

test('parseWorkflow reads an event-dependent timeout as its smaller limit, and nothing else (#4778)', () => {
	const job = (name, limit) =>
		`  ${name}:\n    timeout-minutes: ${limit}\n    steps:\n      - run: echo\n`;
	const wf = parseWorkflow(
		`name: Timeouts\non:\n  schedule:\n    - cron: '0 6 * * *'\njobs:\n${[
			job(
				'long',
				"${{ (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && 150 || 90 }}"
			),
			job('quoted', "${{ matrix.os == 'macos-14' && 60 || 30 }}"),
			job('noFallback', "${{ github.event_name == 'schedule' && 150 }}"),
			job('negative', "${{ github.event_name == 'schedule' && 150 || -10 }}"),
			job('inputs', "${{ matrix.pg == '16' && inputs.limit }}"),
			job('unnumbered', '${{ inputs.limit }}'),
			job('chain', '${{ x && 5 || y && 170 || 170 }}'),
		].join('')}`
	);
	assert.equal(wf.jobs.long.timeoutMinutes, 90);
	assert.equal(wf.jobs.quoted.timeoutMinutes, 30);
	assert.equal(wf.jobs.chain.timeoutMinutes, 5);
	// Each of these is refused by the contract's positive, finite limit.
	for (const name of ['noFallback', 'negative', 'inputs', 'unnumbered']) {
		const minutes = wf.jobs[name].timeoutMinutes;
		assert.ok(!(Number.isFinite(minutes) && minutes > 0), `${name}: ${minutes}`);
	}
});

test('resolveWorkflowPaths includes own workflow, queue.yml, and setup action when enabled', () => {
	const rustPaths = resolveWorkflowPaths('rust.yml');
	assert.ok(rustPaths.includes('.github/workflows/rust.yml'));
	assert.ok(rustPaths.includes('.github/workflows/queue.yml'));
	assert.ok(!rustPaths.includes('.github/actions/setup-node-pnpm/**'));

	const loamPaths = resolveWorkflowPaths('loam.yml');
	assert.ok(loamPaths.includes('.github/workflows/loam.yml'));
	assert.ok(loamPaths.includes('.github/workflows/queue.yml'));
	assert.ok(loamPaths.includes('.github/actions/setup-node-pnpm/**'));
	// Negation order must be preserved after its parent glob.
	assert.ok(loamPaths.indexOf('endpoints/loam/**') < loamPaths.indexOf('!endpoints/loam/docs/**'));
	assert.ok(
		loamPaths.indexOf('!endpoints/loam/docs/**') <
			loamPaths.indexOf('endpoints/loam/docs/phases/*/scenarios/**')
	);
});

test('rewriteWorkflowPaths replaces push and pull_request paths without altering jobs', () => {
	const before = `name: Demo
on:
  push:
    branches: [main]
    paths:
      - 'old/**'
  merge_group:
  pull_request:
    branches: [main]
    paths:
      - 'old/**'
jobs:
  check:
    runs-on: ubuntu-latest
`;
	const after = rewriteWorkflowPaths(before, ['new/**', '.github/workflows/demo.yml']);
	const parsed = parseWorkflow(after);
	assert.deepEqual(parsed.triggers.push.paths, ['new/**', '.github/workflows/demo.yml']);
	assert.deepEqual(parsed.triggers.pull_request.paths, ['new/**', '.github/workflows/demo.yml']);
	assert.ok(after.includes('  merge_group:\n'));
	assert.ok(after.includes('jobs:\n  check:\n'));

	// Inline YAML comments on trigger or paths lines do not duplicate old paths.
	const commented = `name: Demo\non:\n  push: # main\n    paths: # inputs\n      - 'old/**'\n  pull_request:\n    paths: # pr\n      - 'old/**'\njobs:\n  check:\n    runs-on: ubuntu-latest\n`;
	const rewritten = rewriteWorkflowPaths(commented, ['new/**']);
	assert.equal(rewriteWorkflowPaths(rewritten, ['new/**']), rewritten);
	assert.deepEqual(parseWorkflow(rewritten).triggers.push.paths, ['new/**']);
});

test('every gated workflow using setup-node-pnpm names the setup action in its scope gates', () => {
	for (const [file, spec] of Object.entries(WORKFLOW_GRAPH)) {
		const wf = parseWorkflow(readFileSync(join(repoRoot, '.github/workflows', file), 'utf8'));
		const callsSetupAction = Object.values(wf.jobs).some((job) =>
			job.steps.some((step) => step.uses === './.github/actions/setup-node-pnpm')
		);
		assert.equal(
			Boolean(spec.usesSetupAction),
			callsSetupAction,
			`${file}: WORKFLOW_GRAPH.usesSetupAction must match whether the workflow calls setup-node-pnpm`
		);
		if (!spec.usesSetupAction || wf.gates.size === 0) continue;
		for (const [gateId, args] of wf.gates) {
			const gateRef = new RegExp(`\\bneeds\\.scope\\.outputs\\.${gateId}\\b`);
			const gatedUsesSetup = Object.values(wf.jobs).some(
				(job) =>
					job.if &&
					gateRef.test(job.if) &&
					job.steps.some((step) => step.uses === './.github/actions/setup-node-pnpm')
			);
			if (!gatedUsesSetup) continue;
			assert.ok(
				args.includes('.github/actions/setup-node-pnpm/'),
				`${file}: gate "${gateId}" is missing --path .github/actions/setup-node-pnpm/`
			);
		}
	}
});

test('repository workflows and generated suites are in sync with workflow-graph.mjs', () => {
	const result = syncCi(repoRoot, { write: false });
	assert.deepEqual(result.drifted, []);
	assert.equal(result.workflows, Object.keys(WORKFLOW_GRAPH).length);
	assert.equal(result.suites, Object.keys(WORKFLOW_GRAPH).length);
});

test('syncCi detects and repairs path, checkout and generated suite drift', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'afd-sync-ci-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, '.github'), { recursive: true });
	mkdirSync(join(dir, 'scripts/affected'), { recursive: true });
	cpSync(join(repoRoot, '.github/workflows'), join(dir, '.github/workflows'), { recursive: true });
	cpSync(
		join(repoRoot, 'scripts/affected/suites.generated.mjs'),
		join(dir, 'scripts/affected/suites.generated.mjs')
	);

	// The recovery step is generated from queue.yml even for the original pilot.
	const health = join(dir, '.github/workflows/health-dashboard.yml');
	const original = readFileSync(health, 'utf8');
	writeFileSync(health, original.replace('fetch-depth: 100', 'fetch-depth: 1'));

	const rustPath = join(dir, '.github/workflows/rust.yml');
	const rustOrig = readFileSync(rustPath, 'utf8');
	writeFileSync(rustPath, rustOrig.replace("      - '.cargo/config.toml'\n", ''), 'utf8');

	const suitesPath = join(dir, 'scripts/affected/suites.generated.mjs');
	writeFileSync(suitesPath, `${readFileSync(suitesPath, 'utf8')}\n// drifted\n`, 'utf8');

	const check = syncCi(dir, { write: false });
	assert.deepEqual(check.drifted, [
		'.github/workflows/health-dashboard.yml',
		'.github/workflows/rust.yml',
		'scripts/affected/suites.generated.mjs',
	]);

	const fixed = syncCi(dir, { write: true });
	assert.deepEqual(fixed.drifted, [
		'.github/workflows/health-dashboard.yml',
		'.github/workflows/rust.yml',
		'scripts/affected/suites.generated.mjs',
	]);
	assert.equal(readFileSync(health, 'utf8'), original);
	assert.deepEqual(syncCi(dir, { write: false }).drifted, []);

	// Removing push.paths completely is rejected instead of passing silently.
	const rustNoPushPaths = readFileSync(rustPath, 'utf8').replace(
		/ {2}push:\r?\n {4}branches: \[main\]\r?\n {4}paths:\r?\n(?: {6}- .+\r?\n)+/,
		'  push:\n    branches: [main]\n'
	);
	writeFileSync(rustPath, rustNoPushPaths, 'utf8');
	assert.throws(
		() => syncCi(dir, { write: false }),
		/missing or unreadable push\/pull_request paths/
	);
	writeFileSync(rustPath, rustOrig, 'utf8');

	// Changing a C++ workflow ctest flag causes suites.generated.mjs drift.
	const cppPath = join(dir, '.github/workflows/cpp.yml');
	const cppOrig = readFileSync(cppPath, 'utf8');
	writeFileSync(
		cppPath,
		cppOrig.replace(
			'run: ctest --preset ${{ matrix.preset }}',
			'run: ctest --preset ${{ matrix.preset }} --timeout 120'
		),
		'utf8'
	);
	assert.deepEqual(syncCi(dir, { write: false }).drifted, [
		'scripts/affected/suites.generated.mjs',
	]);
	writeFileSync(cppPath, cppOrig, 'utf8');

	// An unparseable workflow YAML (e.g. #3304's unquoted `exit_hosted:: --skip`) fails syncCi.
	const umbelPath = join(dir, '.github/workflows/umbel.yml');
	const umbelOrig = readFileSync(umbelPath, 'utf8');
	const brokenStep = '      - name: Format\n        run: cargo fmt --all --check\n';
	assert.ok(umbelOrig.includes(brokenStep), 'fixture has Format step in umbel.yml');
	writeFileSync(
		umbelPath,
		umbelOrig.replace(
			brokenStep,
			'      - name: Format\n        run: cargo test -- exit_hosted:: --skip slow\n'
		),
		'utf8'
	);
	assert.throws(
		() => syncCi(dir, { write: false }),
		/invalid workflow YAML:[\s\S]*\.github\/workflows\/umbel\.yml: invalid YAML/
	);
	writeFileSync(umbelPath, umbelOrig, 'utf8');
	assert.deepEqual(syncCi(dir, { write: false }).drifted, []);

	// An unparseable composite action under .github/actions/ also fails syncCi.
	mkdirSync(join(dir, '.github/actions/broken'), { recursive: true });
	writeFileSync(
		join(dir, '.github/actions/broken/action.yml'),
		'runs:\n  steps:\n    - run: cargo test -- exit_hosted:: --skip slow\n',
		'utf8'
	);
	assert.throws(
		() => syncCi(dir, { write: false }),
		/invalid workflow YAML:[\s\S]*\.github\/actions\/broken\/action\.yml: invalid YAML/
	);
});

test('parseWorkflow says whether a job has a matrix', () => {
	const wf = parseWorkflow(`name: M
jobs:
  plain:
    runs-on: ubuntu-latest
    steps:
      - run: echo
  legs:
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, macos-latest]
    runs-on: \${{ matrix.os }}
    steps:
      - run: echo
`);
	assert.equal(wf.jobs.plain.matrix, false);
	assert.equal(wf.jobs.legs.matrix, true);
});

test('stepOf names a step as Botcore names its check: the job as written, its one leg, the step', () => {
	const wf = parseWorkflow(`name: S
jobs:
  named:
    name: Named job
    steps:
      - name: '  Format  '
        run: cargo fmt --check
      - run: |

          # the first line, a comment included
          cargo test
  legs:
    name: Legs (\${{ matrix.os }})
    strategy:
      matrix:
        os: [ubuntu-latest]
    steps:
      - run: cargo test
  bare:
    steps:
      - run: pnpm lint
`);
	const origin = (job, index) => stepOf(wf, job, wf.jobs[job].steps[index]).origin;
	assert.deepEqual(origin('named', 0), { job: 'Named job', leg: 'Named job', step: 'Format' });
	assert.deepEqual(origin('named', 1), {
		job: 'Named job',
		leg: 'Named job',
		step: '# the first line, a comment included',
	});
	assert.deepEqual(origin('legs', 0), {
		job: 'Legs (${{ matrix.os }})',
		leg: null,
		step: 'cargo test',
	});
	assert.deepEqual(origin('bare', 0), { job: 'bare', leg: 'bare', step: 'pnpm lint' });
	assert.throws(() => stepOf(wf, 'missing', {}), /missing job "missing"/);
});

test('every generated origin names a job and step its workflow has, and pnpm check its ci.yml step', () => {
	const read = (file) =>
		parseWorkflow(readFileSync(join(repoRoot, '.github/workflows', file), 'utf8'));
	const named = (wf, origin) =>
		Object.entries(wf.jobs).find(([id, job]) => (job.name?.trim() || id) === origin.job)?.[1];
	const label = (step) =>
		step.name?.trim() ||
		(step.run ?? '')
			.split('\n')
			.map((line) => line.trim())
			.find(Boolean);
	let withOrigin = 0;
	for (const suite of SUITES) {
		const wf = read(suite.workflow);
		for (const step of suite.steps) {
			if (!step.origin) continue;
			withOrigin++;
			const job = named(wf, step.origin);
			assert.ok(job, `${suite.workflow}: no job ${step.origin.job}`);
			assert.ok(
				job.steps.some((candidate) => label(candidate) === step.origin.step),
				`${suite.workflow} / ${step.origin.job}: no step ${step.origin.step}`
			);
			const oneLeg = !job.matrix && !step.origin.job.includes('${{');
			assert.equal(step.origin.leg, oneLeg ? step.origin.job : null, `${suite.workflow}: leg`);
		}
	}
	assert.ok(withOrigin > 100, `most local steps stand in for a workflow step (${withOrigin})`);

	// A local stand-in that runs more or other than one workflow step is a check of its own.
	const own = (workflow, run) =>
		SUITES.find((suite) => suite.workflow === workflow).steps.find((step) => step.run === run);
	assert.equal(own('violet.yml', 'pnpm test:violet').origin, undefined);
	assert.equal(own('cpp.yml', 'cmake --preset dev').origin, undefined);
	assert.deepEqual(own('cpp.yml', 'ctest --preset dev').origin, {
		job: 'C++ (${{ matrix.name }})',
		leg: null,
		step: 'Test',
	});
	assert.deepEqual(own('rust.yml', 'cargo fmt --check').origin, {
		job: 'Rust (fmt, clippy, test)',
		leg: 'Rust (fmt, clippy, test)',
		step: 'Format',
	});

	assert.deepEqual(CHECK, {
		workflow: 'ci.yml',
		run: 'pnpm check',
		origin: {
			job: 'TypeScript (Node ${{ matrix.node-version }})',
			leg: null,
			step: 'Quality gate',
		},
	});
	assert.deepEqual(checkStep(read('ci.yml')), CHECK);
});

test('renaming a workflow step or job drifts the generated origins', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'afd-sync-ci-origin-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, 'scripts/affected'), { recursive: true });
	cpSync(join(repoRoot, '.github'), join(dir, '.github'), { recursive: true });
	cpSync(
		join(repoRoot, 'scripts/affected/suites.generated.mjs'),
		join(dir, 'scripts/affected/suites.generated.mjs')
	);
	assert.deepEqual(syncCi(dir, { write: false }).drifted, []);
	const rust = join(dir, '.github/workflows/rust.yml');
	const text = readFileSync(rust, 'utf8');
	assert.ok(text.includes('      - name: Format\n'));
	writeFileSync(rust, text.replace('      - name: Format\n', '      - name: Format the crate\n'));
	assert.deepEqual(syncCi(dir, { write: false }).drifted, [
		'scripts/affected/suites.generated.mjs',
	]);
	syncCi(dir, { write: true });
	assert.match(
		readFileSync(join(dir, 'scripts/affected/suites.generated.mjs'), 'utf8'),
		/"step": "Format the crate"/
	);

	const ci = join(dir, '.github/workflows/ci.yml');
	writeFileSync(ci, readFileSync(ci, 'utf8').replace('name: Quality gate', 'name: Gate'));
	assert.deepEqual(syncCi(dir, { write: false }).drifted, [
		'scripts/affected/suites.generated.mjs',
	]);
	writeFileSync(ci, readFileSync(ci, 'utf8').replace('run: pnpm check', 'run: pnpm check:all'));
	assert.throws(() => syncCi(dir, { write: false }), /0 steps that run `pnpm check`/);
});

test('local steps that share an origin run all of that workflow step, under one gate and platform', () => {
	// A check passed locally only where every local step with its origin passed (verify-runs.mjs),
	// so those steps must be the whole step: one local step for each of its command lines. An
	// extractor that drops a line it does not recognise would make a part claim the whole check.
	for (const suite of SUITES) {
		const wf = parseWorkflow(
			readFileSync(join(repoRoot, '.github/workflows', suite.workflow), 'utf8')
		);
		const groups = new Map();
		for (const step of suite.steps) {
			if (!step.origin) continue;
			const key = JSON.stringify(step.origin);
			groups.set(key, [...(groups.get(key) ?? []), step]);
		}
		for (const [key, steps] of groups) {
			const origin = JSON.parse(key);
			const job = Object.entries(wf.jobs).find(
				([id, candidate]) => (candidate.name?.trim() || id) === origin.job
			)[1];
			const label = (step) =>
				step.name?.trim() ||
				(step.run ?? '')
					.split('\n')
					.map((line) => line.trim())
					.find(Boolean);
			const lines = job.steps
				.find((step) => label(step) === origin.step)
				.run.split('\n')
				.map((line) => line.trim())
				.filter((line) => line && !line.startsWith('#'));
			const where = `${suite.workflow} / ${origin.job} / ${origin.step}`;
			assert.equal(steps.length, lines.length, `${where}: a local step for each command line`);
			assert.equal(new Set(steps.map((step) => step.gate ?? null)).size, 1, `${where}: one gate`);
			assert.equal(
				new Set(steps.map((step) => step.platform ?? null)).size,
				1,
				`${where}: one platform`
			);
		}
	}
});

test("each local step with an origin runs a line of that step's command, adapted only as the generator adapts it", () => {
	// A step name can recur across jobs ("Build the web host and its dependencies" is in five of
	// loam.yml's), so a local step credited to the wrong job would still name a real step: its
	// command tells them apart. These are the rewrites the generator makes, and nothing else.
	const adapted = (command) =>
		command
			.replace(/\s--reporter=github-actions\b/g, '')
			.replace(/ --python \$\{\{[^}]+\}\}/g, '')
			.replace(/\$\{\{\s*matrix\.preset\s*\}\}/g, 'dev')
			.replace(/\s--no-bail\b/g, '')
			.replace(/\s--no-fail-fast\b/g, '')
			.replace(/"/g, '')
			.replace(/pytest tests\/ -v$/, 'pytest tests/ -q')
			.replace(/\s+/g, ' ')
			.trim();
	const label = (step) =>
		step.name?.trim() ||
		(step.run ?? '')
			.split('\n')
			.map((line) => line.trim())
			.find(Boolean);
	for (const suite of SUITES) {
		const wf = parseWorkflow(
			readFileSync(join(repoRoot, '.github/workflows', suite.workflow), 'utf8')
		);
		for (const local of suite.steps) {
			if (!local.origin) continue;
			const job = Object.entries(wf.jobs).find(
				([id, candidate]) => (candidate.name?.trim() || id) === local.origin.job
			)[1];
			const lines = job.steps
				.find((step) => label(step) === local.origin.step)
				.run.split('\n')
				.map(adapted)
				.filter((line) => line && !line.startsWith('#'));
			const run = adapted(local.run);
			// A dropped trailing argument (verify-artifacts' CI-only --output) is the one other change
			assert.ok(
				lines.some((line) => line === run || line.startsWith(`${run} `)),
				`${suite.workflow}: "${local.run}" is not a line of ${local.origin.job} / ${local.origin.step}`
			);
		}
	}
});

test('umbel local host suite projects the all-features umbel-sdk clippy check', () => {
	const umbel = SUITES.find((suite) => suite.workflow === 'umbel.yml');
	assert.ok(umbel, 'umbel suite exists');
	assert.ok(
		umbel.steps.some(
			(step) =>
				step.gate === 'host' &&
				step.run ===
					'cargo clippy --locked -p umbel-sdk --all-features --all-targets -- -D warnings'
		),
		'umbel local host suite runs clippy on umbel-sdk with --all-features --all-targets'
	);
});

test('botcore-factory Linux type check runs both host and win32 mypy passes and projects both locally', () => {
	const wfPath = join(repoRoot, '.github/workflows/botcore-factory.yml');
	const wfText = readFileSync(wfPath, 'utf8');
	const wf = parseWorkflow(wfText);
	const typeCheck = wf.jobs.plugin.steps.find((step) => step.name === 'Type check');
	assert.ok(typeCheck, 'botcore-factory.yml plugin job has a Type check step');
	assert.equal(typeCheck.if, "runner.os == 'Linux'");
	const commands = typeCheck.run
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith('#'));
	assert.deepEqual(commands, [
		'uv run --frozen mypy src',
		'uv run --frozen mypy --platform win32 src',
	]);

	const factory = SUITES.find((suite) => suite.workflow === 'botcore-factory.yml');
	assert.ok(factory, 'botcore-factory suite exists');
	const projected = factory.steps.filter((step) => step.origin?.step === 'Type check');
	assert.deepEqual(
		projected.map((step) => ({ cwd: step.cwd, run: step.run })),
		[
			{ cwd: 'endpoints/botcore/plugins/botcore-factory', run: 'uv run --frozen mypy src' },
			{
				cwd: 'endpoints/botcore/plugins/botcore-factory',
				run: 'uv run --frozen mypy --platform win32 src',
			},
		]
	);
});

test("Botcore's Type check covers its source and all five sibling packages, in CI and locally", () => {
	const wf = parseWorkflow(readFileSync(join(repoRoot, '.github/workflows/botcore.yml'), 'utf8'));
	const command =
		'uv run --frozen mypy src botcore-connectors/src packages/botcore-agents/src packages/botcore-llm/src packages/botcore-memory/src plugins/botcore-teams/src';
	const typeCheck = wf.jobs['core-and-package'].steps.find((step) => step.name === 'Type check');
	assert.equal(typeCheck?.run, command);

	const botcore = SUITES.find((suite) => suite.workflow === 'botcore.yml');
	const projected = botcore.steps.filter((step) => step.origin?.step === 'Type check');
	assert.deepEqual(
		projected.map((step) => ({ cwd: step.cwd, run: step.run })),
		[{ cwd: 'endpoints/botcore', run: command }]
	);
});
