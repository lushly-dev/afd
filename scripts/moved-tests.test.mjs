import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { SUITES } from './affected/suites.generated.mjs';
import { matchesFilters, readTrigger } from './affected/suites.mjs';
import { validateWorkflowYaml } from './ci/check-workflow-yaml.mjs';
import * as moved from './moved-tests.mjs';

const { factoryVersions, main, POLICY, runsWalk, VERSIONS } = moved;
const root = join(import.meta.dirname, '..');
const text = (file) => readFileSync(join(root, '.github/workflows', file), 'utf8');
const workflow = (file) => validateWorkflowYaml(text(file)).value;

const SWITCH = 'LIGHT_MERGE_TESTS_STEP_1';
const LIGHT = `\${{ needs.queue.outputs.is_review == 'true' && vars.${SWITCH} == 'on' && 'on' || 'off' }}`;
const PLUGIN = POLICY.factory.unit;
const change = (...files) => ({ mode: 'affected', files });
const names = (versions) => versions.map(({ os, python }) => `${os} ${python}`);
const ALL = [
	'ubuntu-latest 3.12',
	'ubuntu-latest 3.11',
	'macos-latest 3.12',
	'windows-latest 3.12',
];
const LINUX = ALL.slice(0, 2);

test('with the switch off, the walk runs exactly when it does today and every Botcore version runs', () => {
	for (const scope of [change('README.md'), change(`${PLUGIN}src/botcore_factory/docs.py`)]) {
		assert.equal(runsWalk({ light: false, today: true, scope }).run, true);
		assert.equal(runsWalk({ light: false, today: false, scope }).run, false);
		assert.deepEqual(names(factoryVersions({ light: false, scope }).versions), ALL);
	}
	assert.deepEqual(names(VERSIONS), ALL);
});

test('with the switch on, a change outside the moved suites drops only what the policy names', () => {
	const scope = change('packages/core/src/index.ts', 'pnpm-lock.yaml');
	assert.equal(runsWalk({ light: true, today: true, scope }).run, false);
	assert.deepEqual(names(factoryVersions({ light: true, scope }).versions), LINUX);
});

test("a change to the walk's unit, its workflow or this rule still runs it", () => {
	for (const file of [
		'endpoints/loam/packages/web/test/browser/documents/walk.test.ts',
		'endpoints/loam/packages/web/src/host.ts',
		'endpoints/loam/packages/chrome/src/editor/editor-close.ts',
		'endpoints/loam/packages/kernel/src/documents/editor-state.ts',
		'endpoints/loam/packages/sdk/src/view.ts',
		'endpoints/loam/apps/notes/src/index.ts',
		'.github/workflows/loam.yml',
		'scripts/moved-tests.mjs',
		'scripts/policy/moved-tests.json',
	])
		assert.equal(
			runsWalk({ light: true, today: true, scope: change('a.md', file) }).run,
			true,
			file
		);
	// What today's gate leaves out, the lighter set does not add.
	const walk = change('endpoints/loam/packages/web/src/host.ts');
	assert.equal(runsWalk({ light: true, today: false, scope: walk }).run, false);
	// No file list is not proof that nothing changed.
	const unknown = { mode: 'all', files: [] };
	assert.equal(runsWalk({ light: true, today: true, scope: unknown }).run, true);
});

test("a change to the factory's tests, its workflow or this rule runs every version", () => {
	for (const file of [
		'.github/workflows/botcore-factory.yml',
		// The plugin's tests run these from outside it.
		'docs/features/active/factory-gateway/scenarios/01-claim-once.scenario.yaml',
		'docs/features/active/software-factory/scenarios/new.scenario.yaml',
		'docs/features/active/local-trunk/scenarios/05-publish-only-green.scenario.yaml',
		'docs/features/complete/outside-trust/scenarios/fixtures/outside-issue.json',
		'scripts/moved-tests.mjs',
		'scripts/policy/moved-tests.json',
	])
		assert.deepEqual(
			names(factoryVersions({ light: true, scope: change(file) }).versions),
			ALL,
			file
		);
	const unknown = { mode: 'all', files: [] };
	assert.deepEqual(names(factoryVersions({ light: true, scope: unknown }).versions), ALL);
});

test('a change to a moved suite, its rule or its policy starts the workflow', () => {
	const starts = (file, changed) => matchesFilters(readTrigger(text(file)).paths, changed);
	const inside = (path) => (path.endsWith('/') ? `${path}new.ts` : path);
	for (const path of [...POLICY.shared, ...POLICY.walk.unit])
		assert.ok(starts('loam.yml', inside(path)), path);
	const { unit, workflow: own, tests } = POLICY.factory;
	for (const path of [...POLICY.shared, unit, own, ...tests])
		assert.ok(starts('botcore-factory.yml', inside(path)), path);
	const gate = workflow('loam.yml').jobs.scope.steps.find(({ id }) => id === 'run').run;
	for (const path of POLICY.shared) assert.ok(gate.includes(` --path ${path}`), path);
});

test('a listed Windows-sensitive file and an unlisted new one run Windows; a file listed as not sensitive does not', () => {
	const windows = (file) =>
		names(factoryVersions({ light: true, scope: change(`${PLUGIN}${file}`) }).versions).includes(
			'windows-latest 3.12'
		);
	for (const file of POLICY.factory.windowsSensitive)
		assert.equal(windows(file.endsWith('/') ? `${file}test_new.py` : file), true, file);
	assert.equal(windows('src/botcore_factory/brand_new.py'), true, 'an unlisted new file');
	for (const file of POLICY.factory.notWindowsSensitive) {
		assert.equal(windows(file), false, file);
		// The rest of the plugin's versions still run: the change is to the suite's unit.
		assert.deepEqual(
			names(factoryVersions({ light: true, scope: change(`${PLUGIN}${file}`) }).versions),
			ALL.slice(0, 3)
		);
	}
	const outside = change('endpoints/botcore/src/botcore/host.py');
	assert.deepEqual(names(factoryVersions({ light: true, scope: outside }).versions), LINUX);
});

test('the policy lists each plugin file once, and names no file that is gone', () => {
	const { windowsSensitive, notWindowsSensitive } = POLICY.factory;
	const listed = [...windowsSensitive, ...notWindowsSensitive];
	assert.equal(new Set(listed).size, listed.length, 'a file is on both lists, or twice on one');
	const folders = windowsSensitive.filter((entry) => entry.endsWith('/'));
	for (const file of notWindowsSensitive)
		assert.ok(!folders.some((folder) => file.startsWith(folder)), `${file} is in a listed folder`);
	for (const file of listed) assert.ok(existsSync(join(root, PLUGIN, file)), `${file} is gone`);
	for (const path of [...POLICY.walk.unit, ...POLICY.factory.tests])
		assert.ok(existsSync(join(root, path)), `${path} is gone`);
});

test('the files behind Windows-only bugs, and those that handle paths, run Windows', () => {
	for (const file of [
		// Bugs that failed on Windows alone, November 26 to December 25.
		'verify_runs.py',
		'real_gateway.py',
		'cell_env.py',
		'selection_match.py',
		'state.py',
		'review_parts.py',
		'gateway/listen.py',
		'gateway/maintenance.py',
		'gateway/writers.py',
		'gateway/state.py',
		// Paths, in files that look as if they hold none.
		'fixture_previews.py',
		'gateway/config.py',
		'gateway/intake.py',
	]) {
		const scope = change(`${PLUGIN}src/botcore_factory/${file}`);
		assert.ok(existsSync(join(root, scope.files[0])), file);
		assert.deepEqual(names(factoryVersions({ light: true, scope }).versions), ALL, file);
	}
});

test('the command writes its answer, and fails rather than leave one out', () => {
	const answers = (suite, env) => {
		const lines = [];
		main([suite], env, {
			write: (line) => lines.push(line),
			log: () => {},
			scope: () => change('README.md'),
		});
		return lines;
	};
	assert.deepEqual(answers('walk', { LIGHT: 'off', TODAY: 'true' }), ['run=true']);
	assert.deepEqual(answers('walk', { LIGHT: 'on', TODAY: 'true' }), ['run=false']);
	assert.deepEqual(answers('walk', { LIGHT: 'off', TODAY: 'false' }), ['run=false']);
	// A release asks for the walk whatever the gate, which it does not run, says.
	assert.deepEqual(answers('walk', { LIGHT: 'off', TODAY: '', WALK_ONLY: 'true' }), ['run=true']);
	const [matrix] = answers('factory', { LIGHT: 'off' });
	assert.deepEqual(JSON.parse(matrix.slice('matrix='.length)), VERSIONS);
	const [light] = answers('factory', { LIGHT: 'on' });
	assert.deepEqual(JSON.parse(light.slice('matrix='.length)), VERSIONS.slice(0, 2));
	assert.throws(() => answers('walk', { LIGHT: '', TODAY: 'true' }), /LIGHT/);
	assert.throws(() => answers('walk', { LIGHT: 'off', TODAY: '' }), /TODAY/);
	assert.throws(() => answers('umbel', { LIGHT: 'off' }), /walk or factory/);
});

test('only the editor walk and the Botcore factory versions can be left out, and never by a missing answer', () => {
	const { jobs } = workflow('loam.yml');
	assert.equal(jobs.scope.outputs.walk, '${{ steps.walk.outputs.run }}');
	const step = jobs.scope.steps.find(({ id }) => id === 'walk');
	assert.deepEqual(step.env, {
		LIGHT,
		TODAY: '${{ steps.run.outputs.run }}',
		WALK_ONLY: '${{ inputs.walk_only }}',
	});
	assert.equal(step.run, 'node scripts/moved-tests.mjs walk');
	assert.equal(step.if, undefined);
	assert.equal(step['continue-on-error'], undefined);
	// Only an answer of `false` skips the walk. `== 'true'` would skip it, and pass, on no answer.
	assert.equal(jobs.walk.if, "needs.scope.outputs.walk != 'false'");
	for (const [id, job] of Object.entries(jobs))
		if (!['queue', 'scope', 'walk'].includes(id))
			assert.doesNotMatch(JSON.stringify(job), /outputs\.walk|moved-tests|vars\./, id);

	const factory = workflow('botcore-factory.yml').jobs;
	assert.deepEqual(Object.keys(factory), ['queue', 'versions', 'plugin']);
	assert.equal(factory.versions.outputs.matrix, '${{ steps.versions.outputs.matrix }}');
	const versions = factory.versions.steps.find(({ id }) => id === 'versions');
	assert.deepEqual(versions.env, { LIGHT });
	assert.equal(versions.run, 'node scripts/moved-tests.mjs factory');
	assert.equal(factory.versions['continue-on-error'], undefined);
	assert.equal(factory.plugin.needs, 'versions');
	assert.equal(factory.plugin.if, undefined);
	assert.equal(factory.plugin['continue-on-error'], undefined);
	assert.deepEqual(factory.plugin.strategy, {
		'fail-fast': false,
		matrix: { include: '${{ fromJSON(needs.versions.outputs.matrix) }}' },
	});

	// The switch is read in these places and no other.
	const readers = readdirSync(join(root, '.github/workflows')).filter((file) =>
		text(file).includes(`vars.${SWITCH}`)
	);
	assert.deepEqual(readers.sort(), ['botcore-factory.yml', 'loam.yml']);
});

test('both moved suites run daily, and a local verify still runs the walk', () => {
	for (const file of ['loam.yml', 'botcore-factory.yml'])
		assert.match(workflow(file).on.schedule[0].cron, /^\d{1,2} \d{1,2} \* \* \*$/, file);
	const loam = SUITES.find((suite) => suite.workflow === 'loam.yml');
	assert.ok(loam.steps.some(({ run }) => run === 'pnpm -F @lushly-dev/loam-web test:walk'));
});

// Jobs that can write a release or mint a publishing identity and don't wait for the full set.
const WAITS_FOR_NOTHING = {
	'dependabot-auto-merge.yml policy': 'turns on auto-merge for a dependency pull request',
	'deploy-pages.yml deploy': 'deploys the site, not a package',
	'health-history.yml publish': 'keeps the health history on its own branch',
	'release.yml recover': 'finishes a release whose own run passed the set on that commit',
	'release.yml version-prs': 'opens the version pull requests',
};
// The two steps of release.yml's `release` job that run after a failure. Both need the intent an
// earlier step reads, so neither runs when the first step refused.
const AFTER_FAILURE = [
	'${{ (failure() || cancelled()) && steps.intent.outputs.publishable == \'true\' && contains(fromJSON(\'["success", "failure", "cancelled"]\'), steps.claim.outcome) && steps.complete.outcome != \'success\' }}',
	"${{ always() && steps.intent.outputs.publishable == 'true' }}",
];
const STATUS = /\b(always|cancelled|failure|success)\s*\(/;

// Whether a job's first step stops it unless the job it needs succeeded, shown by running it.
const refuses = (job, need) => {
	const [first, ...rest] = job.steps;
	const passes = (result) =>
		spawnSync('bash', ['-e', '-c', first.run], { env: { ...process.env, RESULT: result } })
			.status === 0;
	return (
		first.if === undefined &&
		first['continue-on-error'] === undefined &&
		first.env?.RESULT === `\${{ needs.${need}.result }}` &&
		passes('success') &&
		!['failure', 'cancelled', 'skipped', ''].some(passes) &&
		rest.every((step) => !STATUS.test(String(step.if ?? '')) || AFTER_FAILURE.includes(step.if))
	);
};
// Whether a condition with a status function still needs the job's success: `&&` alone joins it to
// the rest, and nothing outside parentheses is an alternative to it.
const requires = (condition, need) => {
	let top = condition;
	for (let last; last !== top; ) {
		last = top;
		top = top.replace(/\([^()]*\)/g, '');
	}
	const required = new RegExp(`(^|&&)\\s*needs\\.${need}\\.result == 'success'\\s*(&&|$)`);
	return !top.includes('||') && required.test(top);
};
// Whether, along some path of needs from the job to full-set, every job stops when the one before
// it did not succeed: by default, or where a status function would run it anyway, by its condition
// or its first step.
const waits = (jobs, id) =>
	[jobs[id].needs ?? []].flat().some((need) => {
		const condition = String(jobs[id].if ?? '');
		if (STATUS.test(condition) && !requires(condition, need) && !refuses(jobs[id], need))
			return false;
		return need === 'full-set' || waits(jobs, need);
	});

test('every release waits for the moved suites on its own commit', () => {
	const waiting = new Set();
	const exempt = [];
	for (const file of readdirSync(join(root, '.github/workflows'))) {
		const { jobs, permissions } = workflow(file);
		for (const [id, job] of Object.entries(jobs)) {
			const may = job.permissions ?? permissions ?? {};
			const publishes =
				job.environment ||
				may === 'write-all' ||
				may['id-token'] === 'write' ||
				may.contents === 'write';
			if (!publishes) continue;
			if (WAITS_FOR_NOTHING[`${file} ${id}`]) exempt.push(`${file} ${id}`);
			else {
				assert.ok(
					jobs['full-set'] && waits(jobs, id),
					`${file}: ${id} can publish without full-set`
				);
				waiting.add(file);
			}
		}
	}
	assert.deepEqual(exempt.sort(), Object.keys(WAITS_FOR_NOTHING), 'an exemption is not used');
	assert.deepEqual([...waiting].sort(), [
		'publish-botcore.yml',
		'publish-cpp.yml',
		'publish-python.yml',
		'publish-rust.yml',
		'publish-umbel.yml',
		'release.yml',
	]);
	for (const file of waiting) {
		const { 'full-set': set } = workflow(file).jobs;
		assert.equal(set.uses, './.github/workflows/full-set.yml', file);
		assert.equal(set['continue-on-error'], undefined, file);
		// Without these the queue job inside cannot start, and GitHub refuses the whole release run.
		assert.deepEqual(set.permissions, { actions: 'read', contents: 'read' }, file);
	}
});

test('a release rule that was weakened is seen', () => {
	const rust = () => workflow('publish-rust.yml').jobs;
	const npm = () => workflow('release.yml').jobs;
	assert.ok(waits(rust(), 'publish') && waits(npm(), 'release'));
	for (const weaken of [
		(condition) => condition.replace("needs.full-set.result == 'success' &&", ''),
		(condition) => `${condition} || needs.version.outputs.gate == 'umbel'`,
		(condition) => condition.replace('!cancelled() &&', '!cancelled() ||'),
		(condition) =>
			condition.replace("full-set.result == 'success'", "full-set.result != 'failure'"),
	]) {
		const jobs = rust();
		const before = jobs.package.if;
		jobs.package.if = weaken(before);
		assert.notEqual(jobs.package.if, before);
		assert.equal(waits(jobs, 'publish'), false, String(weaken));
	}
	for (const weaken of [
		([first]) => (first.run = first.run.replace(' exit 1;', '')),
		([first]) => (first.run = 'test "$RESULT" = success || test "$RESULT" = skipped'),
		(steps) => steps.shift(),
		(steps) => (steps.at(-1).if += ' || always()'),
		(steps) => (steps.at(-2).if = "success() || steps.intent.outputs.publishable == 'true'"),
	]) {
		const jobs = npm();
		const before = JSON.stringify(jobs.release.steps);
		weaken(jobs.release.steps);
		assert.notEqual(JSON.stringify(jobs.release.steps), before);
		assert.equal(waits(jobs, 'release'), false, String(weaken));
	}
});

test('full-set runs each moved suite whole, whatever the switch says', () => {
	const { jobs, on } = workflow('full-set.yml');
	assert.deepEqual(Object.keys(on), ['workflow_call']);
	assert.deepEqual(Object.keys(jobs), ['walk', 'factory']);
	assert.equal(jobs.walk.uses, './.github/workflows/loam.yml');
	assert.deepEqual(jobs.walk.with, { walk_only: true });
	assert.equal(jobs.factory.uses, './.github/workflows/botcore-factory.yml');
	// A skipped job would leave the caller's `needs` satisfied: neither has a way to be skipped.
	for (const [id, job] of Object.entries(jobs)) {
		assert.equal(job.if, undefined, id);
		assert.equal(job.needs, undefined, id);
		assert.equal(job['continue-on-error'], undefined, id);
		assert.deepEqual(job.permissions, { actions: 'read', contents: 'read' }, id);
	}
	assert.doesNotMatch(text('full-set.yml'), /vars\./);
});

test('a release asks loam.yml for the walk alone, and neither suite shares a concurrency group in it', () => {
	const loam = workflow('loam.yml');
	assert.equal(loam.on.workflow_call.inputs.walk_only.type, 'boolean');
	for (const id of ['run', 'mounted', 'hosted'])
		assert.equal(
			loam.jobs.scope.steps.find((step) => step.id === id).if,
			'${{ !inputs.walk_only }}',
			id
		);
	assert.ok('workflow_call' in workflow('botcore-factory.yml').on);
	// `github.workflow` is the caller's name in a called workflow: two called suites in one group
	// would queue behind each other, and a third would cancel the one waiting.
	for (const file of ['loam.yml', 'botcore-factory.yml'])
		assert.ok(
			workflow(file).concurrency.group.startsWith(`${file}-\${{ github.workflow }}-`),
			file
		);
});

test('the command reads a real diff', (t) => {
	const repository = mkdtempSync(join(tmpdir(), 'moved-tests-'));
	t.after(() => rmSync(repository, { recursive: true, force: true }));
	const git = (...args) =>
		execFileSync(
			'git',
			[
				'-c',
				'user.name=t',
				'-c',
				'user.email=t@example.invalid',
				'-c',
				'commit.gpgsign=false',
				...args,
			],
			{ cwd: repository }
		);
	const commit = (file, body = 'x') => {
		mkdirSync(dirname(join(repository, file)), { recursive: true });
		writeFileSync(join(repository, file), body);
		git('add', '-A');
		git('commit', '-qm', file);
	};
	const chosen = (env) => {
		const lines = [];
		main(
			['factory'],
			{ LIGHT: 'on', ...env },
			{
				write: (line) => lines.push(line),
				log: () => {},
				scope: (e) => moved.changeOf(e, repository),
			}
		);
		return names(JSON.parse(lines[0].slice('matrix='.length)));
	};
	git('init', '-q');
	commit('pnpm-workspace.yaml', 'packages: []\n');
	commit('package.json', '{}');
	commit('packages/core/src/index.ts');
	const last = { AFD_BASE: 'HEAD~1', AFD_SCOPE: 'affected' };
	assert.deepEqual(chosen(last), LINUX);
	commit(`${PLUGIN}src/botcore_factory/state.py`);
	assert.deepEqual(chosen(last), ALL);
	commit(`${PLUGIN}src/botcore_factory/records.py`);
	assert.deepEqual(chosen(last), ALL.slice(0, 3));
	// AFD_SCOPE=all, a manual or scheduled run's, is every file.
	assert.deepEqual(chosen({ AFD_SCOPE: 'all' }), ALL);

	const output = join(repository, 'output');
	execFileSync(process.execPath, ['scripts/moved-tests.mjs', 'factory'], {
		cwd: root,
		env: { ...process.env, LIGHT: 'off', GITHUB_OUTPUT: output },
	});
	assert.equal(readFileSync(output, 'utf8'), `matrix=${JSON.stringify(VERSIONS)}\n`);
});
