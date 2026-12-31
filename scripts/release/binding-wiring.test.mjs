import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHECKOUT, wiredWorkflow } from './binding-wiring.fixture.mjs';
import { BINDING_FILES, BINDING_WORKFLOWS, bindingWiringProblems } from './binding-wiring.mjs';

const repository = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const CI_OK = '.github/workflows/ci-ok.yml';
const GATE = '.github/workflows/author-gate.yml';
const STEP_RUN = /( {8}run: node \.verdict\/scripts\/scoped-major-binding\.mjs .*)\n/;

test('the binding counts in ci-ok and the author gate only when wired exactly (#5308)', () => {
	for (const file of Object.keys(BINDING_WORKFLOWS))
		assert.deepEqual(bindingWiringProblems(file, wiredWorkflow(file)), [], file);
	assert.match(
		bindingWiringProblems('.github/workflows/ci.yml', wiredWorkflow(CI_OK))[0],
		/not a workflow/
	);
	const refused = (text, expected, file = CI_OK) => {
		const problems = bindingWiringProblems(file, text);
		assert.ok(
			problems.some((problem) => expected.test(problem)),
			`${expected}: ${problems.join(' | ')}`
		);
	};
	const wired = wiredWorkflow(CI_OK);
	// Text is not a step: commented out, or missing, the step does not run.
	refused(
		wired.replace(STEP_RUN, '        # $1\n        run: "true"\n'),
		/run it in exactly one step|key for key/
	);
	refused(wired.replace(/ {6}- name: Bind[\s\S]*$/, ''), /exactly one step/);
	// Skipped or tolerated, at the step or the job.
	refused(
		wired.replace('        run: node', '        if: false\n        run: node'),
		/key for key/
	);
	refused(
		wired.replace('        run: node', '        continue-on-error: true\n        run: node'),
		/key for key/
	);
	refused(wired.replace(STEP_RUN, '$1 || true\n'), /key for key/);
	refused(
		wired.replace('    runs-on:', "    if: github.event_name == 'push'\n    runs-on:"),
		/job sets if/
	);
	refused(
		wired.replace('    runs-on:', '    continue-on-error: true\n    runs-on:'),
		/job sets continue-on-error/
	);
	refused(wired.replace('    runs-on:', '    needs: [other]\n    runs-on:'), /job sets needs/);
	refused(
		wired.replace('jobs:', 'defaults:\n  run:\n    shell: "true {0}"\n\njobs:'),
		/sets defaults/
	);
	refused(
		wired.replace('      - uses:', '      - if: false\n        uses:'),
		/check out the base commit/
	);
	// A second copy of the step, or the job under another name.
	refused(wired.replace(/( {6}- name: Bind[\s\S]*)$/, '$1\n$1'), /exactly one step/);
	refused(wired.replace('  ci-ok:\n', '  other:\n'), /has no ci-ok job/);
	// The base checkout: missing, of another commit, or short of an import.
	refused(wired.replace('path: .verdict', 'path: elsewhere'), /check out the base commit/);
	refused(wired.replace(/ref: .*/, 'ref: ${{ github.sha }}'), /check out the base commit/);
	for (const file of BINDING_FILES)
		refused(
			wiredWorkflow(CI_OK, { sparse: BINDING_FILES.filter((path) => path !== file) }),
			/check out the base commit/
		);
	refused(
		wired.replace('sparse-checkout-cone-mode: false', 'sparse-checkout-cone-mode: true'),
		/check out the base commit/
	);
	// The checkout after the step.
	const steps = wired.split('\n\n      - name: ');
	refused(
		steps[0].replace(/ {6}- uses:[\s\S]*/, '') +
			`      - name: ${steps[1].trimEnd()}\n\n${steps[0].match(/ {6}- uses:[\s\S]*/)[0]}\n`,
		/before the binding step/
	);
	// An exclusion after the imports takes one back; a checkout of another repository is not the base.
	refused(
		wiredWorkflow(CI_OK, { sparse: [...BINDING_FILES, '!scripts/release/tracks.mjs'] }),
		/no exclusion/
	);
	refused(
		wired.replace(
			'          path: .verdict',
			'          repository: someone/afd\n          path: .verdict'
		),
		/of this repository/
	);
	// An environment, a container, or any step but a pinned checkout before it reaches the binding.
	refused(
		wired.replace('    runs-on:', '    env:\n      NODE_OPTIONS: --import=./x.mjs\n    runs-on:'),
		/job sets env/
	);
	refused(
		wired.replace('    runs-on:', '    container: node:26\n    runs-on:'),
		/job sets container/
	);
	// Services start before the first step and may mount the workspace; another runner reads paths
	// by other rules.
	refused(
		wired.replace(
			'    runs-on:',
			'    services:\n      db:\n        image: postgres:16\n    runs-on:'
		),
		/job sets services/
	);
	refused(
		wired.replace('    runs-on:', '    environment: release\n    runs-on:'),
		/job sets environment/
	);
	refused(
		wired.replace('runs-on: ubuntu-latest', 'runs-on: windows-latest'),
		/must run on ubuntu-latest/
	);
	refused(
		wired.replace('runs-on: ubuntu-latest', 'runs-on: [self-hosted]'),
		/must run on ubuntu-latest/
	);
	assert.deepEqual(
		bindingWiringProblems(
			CI_OK,
			wired.replace(
				'    runs-on:',
				'    timeout-minutes: 10\n    permissions:\n      contents: read\n    runs-on:'
			)
		),
		[]
	);
	refused(
		wired.replace('jobs:', 'env:\n  NODE_OPTIONS: --import=./x.mjs\n\njobs:'),
		/sets env, which reaches the binding step/
	);
	const exporting = '      - run: echo "NODE_OPTIONS=--import=./x.mjs" >> "$GITHUB_ENV"\n';
	refused(
		wired.replace('    steps:\n', `    steps:\n${exporting}`),
		/runs a step before the binding step other than/
	);
	// A checkout before it is this repository's pin and nothing more: no env, no other action or sha.
	const early = `    steps:\n      - uses: ${CHECKOUT}\n        with:\n          persist-credentials: false\n`;
	assert.deepEqual(bindingWiringProblems(CI_OK, wired.replace('    steps:\n', `${early}\n`)), []);
	refused(
		wired.replace(
			'    steps:\n',
			`${early}        env:\n          NODE_OPTIONS: --import=./x.mjs\n\n`
		),
		/runs a step before the binding step other than/
	);
	refused(
		wired.replace('    steps:\n', `${early.replace(/@[0-9a-f]{40}/, `@${'1'.repeat(40)}`)}\n`),
		/runs a step before the binding step other than/
	);
	refused(
		wired.replace(
			/uses: actions\/checkout@[0-9a-f]{40}/,
			`uses: actions/checkout@${'1'.repeat(40)}`
		),
		/check out the base commit/
	);
	// The base checkout takes no other input, and nothing else writes under .verdict.
	for (const input of [
		'fetch-depth: 0',
		'filter: blob:none',
		'set-safe-directory: false',
		'token: x',
	])
		refused(
			wired.replace('          path: .verdict', `          ${input}\n          path: .verdict`),
			/check out the base commit/
		);
	for (const path of ['.verdict/scripts', './.verdict', '.verdict/'])
		refused(
			wired.replace('    steps:\n', `${early}          path: ${path}\n\n`),
			/nothing else may write under \.verdict/
		);
	// A path spelled another way could reach .verdict: absolute, above the workspace, or an expression.
	for (const path of [
		'/srv/work/afd/.verdict',
		'../afd/.verdict',
		'${{ github.workspace }}/.verdict',
	])
		refused(
			wired.replace('    steps:\n', `${early}          path: ${path}\n\n`),
			/runs a step before the binding step other than/
		);
	refused(
		wired.replace('\n      - name: Bind', `\n${exporting}\n      - name: Bind`),
		/straight before the binding step/
	);
	refused(wired.replace("          NODE_OPTIONS: ''\n", ''), /key for key/);
	// Triggers: both events, unfiltered.
	refused(wired.replace('  merge_group:\n', ''), /both pull_request and merge_group/);
	refused(
		wired.replace('  merge_group:\n', '  merge_group:\n    types: [checks_requested]\n'),
		/merge_group trigger is filtered/
	);
	refused(
		wired.replace('    branches: [main]\n', '    branches: [main]\n    paths: [src/**]\n'),
		/filtered by paths/
	);
	refused(wired.replace('branches: [main]', 'branches: [release]'), /is not on main alone/);
	// An ordered filter that names main and then excludes it never runs on main.
	refused(wired.replace('branches: [main]', "branches: [main, '!main']"), /is not on main alone/);
	refused(wired.replace('branches: [main]', "branches: ['**']"), /is not on main alone/);
	refused(
		wired.replace('types: [opened, synchronize, reopened, edited]', 'types: [edited]'),
		/skips opened/
	);
	// Not strict YAML: a key written twice.
	refused(
		wired.replace('    runs-on: ubuntu-latest\n', '    runs-on: ubuntu-latest\n    runs-on: x\n'),
		/not strict YAML/
	);
	refused(undefined, /cannot be read/);
	refused(wiredWorkflow(GATE).replace('  author:\n', '  ci-ok:\n'), /has no author job/, GATE);
});

test("this repository's workflows do not run the binding yet, so no record can count (#5308)", () => {
	// PR 2 wires it; until then admission refuses every record on this.
	for (const file of Object.keys(BINDING_WORKFLOWS))
		assert.ok(
			bindingWiringProblems(file, readFileSync(join(repository, file), 'utf8')).length > 0,
			file
		);
});

test('the binding loads from a checkout of BINDING_FILES alone, as the base checkout holds them (#5308)', () => {
	const alone = mkdtempSync(join(tmpdir(), 'binding-base-'));
	try {
		for (const path of BINDING_FILES) {
			mkdirSync(join(alone, dirname(path)), { recursive: true });
			copyFileSync(join(repository, path), join(alone, path));
		}
		const loaded = spawnSync(process.execPath, [join(alone, 'scripts/scoped-major-binding.mjs')], {
			cwd: alone,
			encoding: 'utf8',
		});
		// Usage, exit 2: it loaded, and refused to run without its event.
		assert.equal(loaded.status, 2, loaded.stderr);
		assert.match(loaded.stderr, /^Usage: node scripts\/scoped-major-binding\.mjs/);
	} finally {
		rmSync(alone, { recursive: true, force: true });
	}
});
