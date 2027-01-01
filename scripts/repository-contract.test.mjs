import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { actionPinProblems, validateWorkflowYaml } from './ci/check-workflow-yaml.mjs';
import { parseWorkflow } from './ci/parse-workflow.mjs';
import { execTool } from './release/exec-tool.mjs';
import './view-state-package.test.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function ensureBuilt(packageDirectory, requiredFiles) {
	const distDirectory = join(repoRoot, packageDirectory, 'dist');
	if (requiredFiles.every((file) => existsSync(join(distDirectory, file)))) return;

	execTool('pnpm', ['--dir', packageDirectory, 'build'], {
		cwd: repoRoot,
		stdio: 'inherit',
	});
}

function copyBuiltPackage(packageDirectory, consumerRoot) {
	const source = join(repoRoot, packageDirectory);
	const packageManifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
	const destination = join(consumerRoot, 'node_modules', ...packageManifest.name.split('/'));
	mkdirSync(destination, { recursive: true });
	cpSync(join(source, 'package.json'), join(destination, 'package.json'));
	cpSync(join(source, 'dist'), join(destination, 'dist'), { recursive: true });
}

function linkPeer(consumerRoot, packageName, source) {
	const destination = join(consumerRoot, 'node_modules', ...packageName.split('/'));
	mkdirSync(dirname(destination), { recursive: true });
	symlinkSync(source, destination, 'dir');
}

function runConsumer(consumerRoot, source) {
	const entrypoint = join(consumerRoot, 'consumer.mjs');
	writeFileSync(entrypoint, source);
	execFileSync(process.execPath, [entrypoint], { cwd: consumerRoot, stdio: 'pipe' });
}

test('release documentation and workflow agree with root scripts', () => {
	const manifest = JSON.parse(read('package.json'));
	const agents = read('AGENTS.md');
	// AGENTS.md routes shipping to prepare-pr, which carries the changeset rule.
	const ship = read('.claude/skills/prepare-pr/SKILL.md');
	const release = read('.github/workflows/release.yml');

	assert.equal(typeof manifest.scripts.changeset, 'string');
	assert.equal(typeof manifest.scripts['version-packages'], 'string');
	// The floors live in the coverage ratchets, so a whole-workspace coverage run grades them.
	assert.equal(
		manifest.scripts['test:coverage'],
		'pnpm -r --no-bail test --coverage && node scripts/check-coverage-ratchets.mjs'
	);
	for (const text of [agents, ship]) {
		assert.doesNotMatch(text, /pnpm release patch|scripts\/release\.mjs|push origin main --tags/);
	}
	assert.match(agents, /`prepare-pr`/);
	assert.match(ship, /fragment in `\.changeset\/` by hand \(`pnpm changeset` prompts\)/);

	const qualityGate = release.indexOf('run: pnpm check');
	const versionMain = release.indexOf('run: node scripts/release-version-pr.mjs --route npm-main');
	const versionPre = release.indexOf(
		'run: node scripts/release-version-pr.mjs --route npm-prerelease'
	);
	assert.ok(qualityGate >= 0, 'release workflow must run pnpm check');
	// The gate runs in the release job, and the version-prs job, which comes after it in the
	// file, waits for that job to finish (release-pr-author.test.mjs pins its needs).
	assert.ok(
		versionMain > qualityGate && versionPre > qualityGate,
		'quality gate must finish before version PR steps'
	);
	assert.match(release, /\n {2}version-prs:\n {4}needs: \[hosts-needed, release\]\n/);
	// Publication and tags belong exclusively to the guarded scripts; never to changesets/action.
	assert.doesNotMatch(release, /uses: changesets\/action@/);
	assert.doesNotMatch(release, /publish-script:/);
});

test('publish workflows check the tag against the manifest before publishing', () => {
	const python = read('.github/workflows/publish-python.yml');
	const pythonCheck = python.indexOf('- name: Validate admission and version matches tag');
	assert.ok(pythonCheck >= 0, 'publish-python.yml must validate source identity and tag');
	const pythonCheckStep = python.slice(pythonCheck, python.indexOf('\n  test:', pythonCheck));
	assert.match(pythonCheckStep, /release-native\.py/);
	assert.match(pythonCheckStep, /--unit afd-python --route pypi-tag --tag/);
	assert.doesNotMatch(
		pythonCheckStep,
		/^\s+if:/m,
		'the Python version check must run for tag pushes and GitHub Releases alike'
	);
	assert.match(
		python,
		/if: github\.event_name == 'push' \|\| startsWith\(github\.event\.release\.tag_name, 'python-v'\)/,
		'GitHub Releases for other implementations must not publish Python'
	);
	assert.ok(python.indexOf('uses: pypa/gh-action-pypi-publish@') > pythonCheck);

	const botcore = read('.github/workflows/publish-botcore.yml');
	const botcoreCheck = botcore.indexOf('- name: Validate admission and version matches tag');
	assert.ok(botcoreCheck >= 0, 'publish-botcore.yml must validate source identity and tag');
	const botcoreCheckStep = botcore.slice(botcoreCheck, botcore.indexOf('\n  test:', botcoreCheck));
	assert.match(botcoreCheckStep, /release-native\.py/);
	assert.match(botcoreCheckStep, /--unit botcore --route pypi-botcore --tag/);
	assert.doesNotMatch(
		botcoreCheckStep,
		/^\s+if:/m,
		'the Botcore version check must run for tag pushes and GitHub Releases alike'
	);
	assert.match(
		botcore,
		/if: github\.event_name == 'push' \|\| startsWith\(github\.event\.release\.tag_name, 'botcore-v'\)/,
		'GitHub Releases for other tracks must not publish Botcore'
	);
	const botcoreCi = botcore.indexOf('uses: ./.github/workflows/botcore.yml');
	assert.ok(botcoreCi > botcoreCheck, 'publish-botcore.yml must run botcore.yml first');
	assert.ok(botcore.indexOf('uses: pypa/gh-action-pypi-publish@') > botcoreCi);
	assert.match(read('.github/workflows/botcore.yml'), /^ {2}workflow_call:/m);

	const rust = read('.github/workflows/publish-rust.yml');
	const rustCheck = rust.indexOf('- name: Validate version matches tag');
	const rustCi = rust.indexOf('uses: ./.github/workflows/rust.yml');
	const umbelCi = rust.indexOf('uses: ./.github/workflows/umbel.yml');
	const rustPackage = rust.indexOf(
		'- name: Package and inspect the candidate before authentication'
	);
	const rustPublish = rust.indexOf('- name: Publish to crates.io');
	assert.ok(rustCheck >= 0, 'publish-rust.yml must compare the tag with Cargo.toml');
	assert.ok(
		rustCi > rustCheck &&
			umbelCi > rustCheck &&
			rustPackage > rustCi &&
			rustPackage > umbelCi &&
			rustPublish > rustPackage,
		'publish-rust.yml must run rust.yml or umbel.yml before packaging and publishing'
	);
	assert.match(rust, /needs: \[version, check, check-umbel, package\]/);
	assert.match(read('.github/workflows/rust.yml'), /^ {2}workflow_call:/m);
	assert.match(read('.github/workflows/umbel.yml'), /^ {2}workflow_call:/m);
});

test('npm publication requires durable ownership before upload and completion after finalization', () => {
	const manifest = JSON.parse(read('package.json'));
	const workflow = read('.github/workflows/release.yml');
	assert.equal(manifest.scripts.changeset, 'node scripts/release/changeset.mjs');
	assert.equal(manifest.scripts['version-packages'], 'node scripts/release-control.mjs version');
	assert.equal(manifest.scripts['publish:npm'], 'node scripts/release-control.mjs publish');
	assert.doesNotMatch(workflow, /publish: pnpm publish:npm/);
	assert.match(workflow, /statuses: write/);
	assert.match(workflow, /fetch-depth: 0/);
	// The order within the publishing job; hosts-needed also reads the intent, to build hosts.
	const job = workflow.slice(workflow.indexOf('\n  release:'));
	const inspect = job.indexOf('release-claim.mjs inspect');
	const intent = job.indexOf('release-control.mjs intent-status');
	const acquire = job.indexOf('release-claim.mjs acquire');
	const publish = job.indexOf('run: pnpm publish:npm');
	const finalize = job.indexOf('release-finalize.mjs');
	const complete = job.indexOf('release-claim.mjs complete');
	assert.ok(inspect >= 0 && intent > inspect && acquire > intent);
	assert.ok(publish > acquire && finalize > publish && complete > finalize);
	for (const line of workflow.split('\n').filter((line) => /run:.*release-claim\.mjs/.test(line)))
		assert.match(line, /--output/, 'every claim command needs a persistent output argument');
	assert.match(workflow, /npm-plan\.json\.artifacts\//);
	assert.match(workflow, /registry versions exist without verified finalization/);
});

test('a publishing job outlasts npm and keeps its evidence when it is cancelled', async () => {
	const { parseWorkflow } = await import('./ci/parse-workflow.mjs');
	const workflow = read('.github/workflows/release.yml');
	const { jobs } = parseWorkflow(workflow);
	// A job at its time limit is cancelled, so a step under !cancelled() or success() never runs:
	// run 47423749420 published 14 packages and kept no plan, receipt or claim.
	for (const [name, step, condition, kept] of [
		[
			'release',
			'Retain npm publication evidence',
			"${{ always() && steps.intent.outputs.publishable == 'true' }}",
			[
				'npm-plan.json',
				'npm-publication.json',
				'npm-claim.json',
				'npm-claim-result.json',
				'npm-plan.json.artifacts/',
			],
		],
		[
			'recover',
			'Retain recovery evidence',
			'${{ always() }}',
			['npm-recovery/', 'npm-recovery-original/', 'npm-plan.json.artifacts/'],
		],
	]) {
		// Five waves of npm's thirty-minute readback deadline, with the gate before them.
		assert.ok(jobs[name].timeoutMinutes >= 165, `${name} must outlast npm's readback`);
		const retain = jobs[name].steps.find((entry) => entry.name === step);
		assert.equal(retain?.if, condition, `${name} keeps its evidence when cancelled`);
		const text = workflow.slice(workflow.indexOf(`- name: ${step}`)).split('\n      - ')[0];
		for (const file of kept)
			assert.ok(text.includes(`\${{ runner.temp }}/${file}\n`), `${name} keeps ${file}`);
	}
});

test('the merge queue checks a landing npm intent against the tip of main, before anything builds', () => {
	const ci = read('.github/workflows/ci.yml');
	const start = ci.indexOf('- name: Refuse a stale npm release intent');
	assert.ok(start > ci.indexOf('uses: ./.github/actions/setup-node-pnpm'));
	assert.ok(start >= 0 && start < ci.indexOf('run: pnpm check'));
	const step = ci.slice(start, ci.indexOf('\n\n', start));
	assert.doesNotMatch(step, /\bif:/, 'every event, so a merge group cannot miss it');
	assert.match(step, /git fetch --no-tags origin main\n/);
	assert.match(step, /release-control\.mjs intent-landing --main FETCH_HEAD/);
});

test('both npm publishing jobs run in the protected npm environment', () => {
	const workflow = read('.github/workflows/release.yml');
	// Trusted publishers match repository, workflow and environment, not the ref, so the publishing
	// jobs must name the environment whose deployment rule allows only main.
	for (const name of ['release', 'recover']) {
		const start = workflow.indexOf(`\n  ${name}:\n`);
		assert.ok(start >= 0, `missing job ${name}`);
		const next = workflow.slice(start + 1).search(/\n {2}[a-z][\w-]*:\n/);
		const job = next < 0 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
		assert.match(job, /^ {4}environment: npm$/m, `${name} must run in the npm environment`);
		assert.match(job, /id-token: write/);
	}
});

/**
 * Each job of `workflow` and the concurrency group it names, inline or as `group:`, with the
 * workflow and ref filled in; null for none. A `concurrency:` it cannot read fails.
 */
async function releaseJobGroups(workflow) {
	const { parseWorkflow } = await import('./ci/parse-workflow.mjs');
	const ids = Object.keys(parseWorkflow(workflow).jobs);
	const body = workflow.slice(workflow.indexOf('\njobs:\n'));
	const starts = ids.map((id) => body.indexOf(`\n  ${id}:\n`)).sort((a, b) => a - b);
	return Object.fromEntries(
		ids.map((id) => {
			const start = body.indexOf(`\n  ${id}:\n`);
			assert.ok(start >= 0, id);
			const block = body.slice(
				start,
				starts.find((other) => other > start)
			);
			if (!/^ {4}concurrency:/m.test(block)) return [id, null];
			const group =
				block.match(/^ {4}concurrency: (\S.*)$/m)?.[1] ??
				block.match(/^ {4}concurrency:\n {6}group: (.+)$/m)?.[1];
			assert.ok(group, `${id}: unreadable concurrency`);
			return [
				id,
				group
					.replaceAll('${{ github.workflow }}', 'Release')
					.replaceAll('${{ github.ref }}', 'refs/heads/main'),
			];
		})
	);
}

test('a push landing after the version PR cannot replace its release run (#4162)', async () => {
	const workflow = read('.github/workflows/release.yml');
	// No workflow-level group: a later push's run never replaces the version commit's whole run.
	assert.doesNotMatch(workflow, /^concurrency:/m);
	const groups = await releaseJobGroups(workflow);
	assert.deepEqual(groups, {
		'hosts-needed': null,
		'specimen-hosts': null,
		release: 'Release-refs/heads/main-publish',
		'version-prs': 'Release-refs/heads/main-version-prs',
		'recover-preflight': null,
		'recover-prepare': null,
		recover: 'Release-refs/heads/main-recovery',
	});
	// Only a run that found publishable intent, which only the run of the push that brought it finds
	// (release-control.test.mjs), enters the publishing group.
	const release = workflow.slice(
		workflow.indexOf('\n  release:'),
		workflow.indexOf('\n  version-prs:')
	);
	assert.match(
		release,
		/needs\.hosts-needed\.result == 'success' &&\n\s+needs\.hosts-needed\.outputs\.publishable == 'true'/
	);
	const hosts = workflow.slice(
		workflow.indexOf('\n  hosts-needed:'),
		workflow.indexOf('\n  specimen-hosts:')
	);
	// Both reads know main before this push, so a batched push's run still publishes its intent.
	assert.match(workflow, /^ {2}PUSH_BEFORE: \$\{\{ github\.event\.before \}\}$/m);
	for (const job of [hosts, release]) {
		assert.match(job, /release-claim\.mjs inspect --since "\$PUSH_BEFORE" --output/);
		assert.match(job, /release-control\.mjs intent-status --since "\$PUSH_BEFORE" --output/);
	}
	assert.match(hosts, /status\.state === "elsewhere"\) console\.log\(`::warning::/);
	// A later run reads the other run's pending claim as busy, not a hold, and goes on.
	assert.match(
		hosts,
		/status\.state === "fulfilled" && !\["succeeded", "busy"\]\.includes\(claim\.state\)\) throw/
	);
	// A published intent whose claim is still pending is not a hold to a later run, but it is shown.
	assert.match(
		hosts,
		/status\.state === "fulfilled" && claim\.state === "busy"\) console\.log\(`::warning::/
	);
	assert.doesNotMatch(hosts, /continue-on-error|\|\| true/, 'a failed read is not a pass');
	// A version PR is refreshed from main's tip, only when the tip's intent is absent or published
	// with a succeeded claim, and a failure to read either fails the job.
	const versionPrs = workflow.slice(
		workflow.indexOf('\n  version-prs:'),
		workflow.indexOf('\n  recover-preflight:')
	);
	assert.match(versionPrs, /actions\/checkout@[^\n]+\n\s+with:\n\s+ref: refs\/heads\/main\n/);
	const tip = versionPrs.slice(versionPrs.indexOf('id: tip'), versionPrs.indexOf('id: selection'));
	assert.ok(tip.length > 0);
	assert.match(tip, /release-claim\.mjs inspect --observer --output/);
	assert.match(tip, /release-control\.mjs intent-status --output/);
	assert.match(
		tip,
		/const refresh = status\.state === "missing" \|\| \(status\.state === "fulfilled" && claim\.state === "succeeded"\);/
	);
	assert.match(
		tip,
		/status\.state === "fulfilled" && !\["succeeded", "busy"\]\.includes\(claim\.state\)\) throw new Error\("Publication held: registry versions exist without verified finalization"\)/
	);
	assert.doesNotMatch(
		tip,
		/\bif\b[^\n]*release-c|continue-on-error|\|\| true/,
		'a failed read is not a skip'
	);
	assert.match(versionPrs, /id: selection\n\s+if: steps\.tip\.outputs\.refresh == 'true'/);
	assert.match(versionPrs, /statuses: read/);
});

test('a push to main cannot cancel a recovery dispatch that is waiting', async () => {
	const workflow = read('.github/workflows/release.yml');
	// One concurrency group keeps a single pending run, and a newer run replaces it. In the pushes'
	// group, a push therefore cancelled a recovery waiting behind an earlier push's run. The recovery
	// has a group of its own, which no push job names.
	const groups = await releaseJobGroups(workflow);
	assert.ok(groups.recover);
	for (const [job, group] of Object.entries(groups))
		if (job !== 'recover') assert.notEqual(group, groups.recover, job);
	// A run that is publishing or recovering is never cancelled either.
	assert.doesNotMatch(workflow, /cancel-in-progress/);
	// What the groups no longer serialize, the claim does: a push run reads it before anything it
	// could publish, and only the recovery job reconciles.
	const release = workflow.slice(
		workflow.indexOf('\n  release:'),
		workflow.indexOf('\n  recover-preflight:')
	);
	const recover = workflow.slice(workflow.indexOf('\n  recover:'));
	assert.match(release, /if: >-\n\s+github\.event_name == 'push'/);
	assert.ok(
		release.indexOf('release-claim.mjs inspect') < release.indexOf('run: pnpm check:all'),
		'a push run reads the claim before the gate and the upload'
	);
	const recoverPreflight = workflow.slice(
		workflow.indexOf('\n  recover-preflight:'),
		workflow.indexOf('\n  recover-prepare:')
	);
	assert.match(
		recoverPreflight,
		/if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main'/
	);
	assert.match(recover, /needs\.recover-preflight\.result == 'success'/);
	assert.doesNotMatch(release, /release-recover\.mjs/);
});

test('the release tag token is narrow, late and reaches only the tag push', () => {
	const workflow = read('.github/workflows/release.yml');
	const release = workflow.slice(
		workflow.indexOf('\n  release:'),
		workflow.indexOf('\n  recover-preflight:')
	);
	const recover = workflow.slice(workflow.indexOf('\n  recover:'));
	for (const [job, before, pusher] of [
		[release, 'run: pnpm publish:npm', 'node scripts/release-finalize.mjs'],
		// The finish step pushes; the prepare step before the token only repacks (#4161).
		[recover, 'run: pnpm check:all', 'node scripts/release-recover.mjs\n'],
	]) {
		const start = job.indexOf('- name: Create release tag token');
		const push = job.indexOf(pusher);
		assert.ok(job.indexOf(before) >= 0 && start > job.indexOf(before), 'created after the gate');
		assert.ok(push > start, 'created before the tag push');
		const step = job.slice(start, job.indexOf('\n\n', start));
		// A missing or broken App must not hold a release GITHUB_TOKEN could still finish.
		assert.match(step, /continue-on-error: true/);
		assert.match(step, /vars\.RELEASE_TAG_APP_CLIENT_ID != ''/);
		assert.deepEqual(step.match(/permission-[a-z-]+: \w+/g), [
			'permission-contents: write',
			'permission-workflows: write',
		]);
		assert.equal(job.match(/steps\.tag-token\.outputs\.token/g)?.length, 1, 'one step gets it');
		const nextStep = job.indexOf('\n      - ', push);
		const env = job.slice(job.lastIndexOf('\n      - ', push), nextStep);
		assert.match(env, /TAG_TOKEN: \$\{\{ steps\.tag-token\.outputs\.token \}\}/);
		assert.match(env, /add-mask::\$credential/);
	}
});

test('release jobs keep no credential in git config; only the tag push gives git one (#4278)', () => {
	const workflow = read('.github/workflows/release.yml');
	const body = workflow.slice(workflow.indexOf('\njobs:\n'));
	const starts = [...body.matchAll(/^ {2}([a-z][a-z-]*):$/gm)];
	const jobs = Object.fromEntries(
		starts.map((match, index) => [match[1], body.slice(match.index, starts[index + 1]?.index)])
	);
	assert.ok(jobs.release && jobs.recover, 'the release and recover jobs are found');
	const stepsOf = (job) => job.split(/\n(?= {6}- )/).slice(1);
	const checkouts = Object.entries(jobs).flatMap(([name, job]) =>
		stepsOf(job)
			.filter((step) => /uses: actions\/checkout@/.test(step))
			.map((step) => [name, /\n {10}persist-credentials: false\n/.test(`${step}\n`)])
	);
	assert.deepEqual(
		new Set(checkouts.map(([name]) => name)),
		new Set(Object.keys(jobs)),
		'the checkout of every job is read'
	);
	// version-prs runs main's tip, not the frozen source, and pushes its branches with the persisted
	// credential when the App token is missing (release-version-pr.mjs). Once it stops, this fails.
	assert.deepEqual(
		checkouts.filter(([, off]) => !off).map(([name]) => name),
		['version-prs'],
		'only version-prs persists the checkout credential'
	);
	for (const [name, pusher] of [
		['release', 'node scripts/release-finalize.mjs'],
		['recover', 'node scripts/release-recover.mjs\n'],
	]) {
		const steps = stepsOf(jobs[name]);
		const push = steps.filter((step) => step.includes(pusher));
		assert.equal(push.length, 1, `${name}: one tag push step`);
		const [step] = push;
		// The App's token, or GITHUB_TOKEN when it was not created: git has no stored fallback now.
		assert.match(step, /printf 'x-access-token:%s' "\$\{TAG_TOKEN:-\$GH_TOKEN\}"/);
		assert.match(step, /\n {10}GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}\n/);
		assert.doesNotMatch(step, /if \[ -n "\$TAG_TOKEN" \]/, 'the fallback is not skipped');
		// The recovery's second entry turns hooks off for every git command in the step (#4611).
		assert.match(
			step,
			new RegExp(`\\n {10}export GIT_CONFIG_COUNT=${name === 'recover' ? 2 : 1}\\n`)
		);
		assert.match(step, /export GIT_CONFIG_KEY_0=http\.https:\/\/github\.com\/\.extraheader\n/);
		assert.match(step, /export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic \$credential"/);
		for (const other of steps.filter((candidate) => candidate !== step))
			assert.doesNotMatch(
				other,
				/GIT_CONFIG_|extraheader|credential\.helper|insteadOf/,
				`${name}: only the tag push gives git a credential`
			);
	}
});

test('release jobs run nothing but the npm upload with the OIDC request variables (#4278)', () => {
	const workflow = read('.github/workflows/release.yml');
	const body = workflow.slice(workflow.indexOf('\njobs:\n'));
	const starts = [...body.matchAll(/^ {2}([a-z][a-z-]*):$/gm)];
	const jobs = Object.fromEntries(
		starts.map((match, index) => [match[1], body.slice(match.index, starts[index + 1]?.index)])
	);
	const uploads = {
		release: ['Publish approved npm artifacts'],
		recover: ['Reconcile original artifacts and complete publication'],
	};
	// Every job that can request an OIDC token is checked here.
	assert.deepEqual(
		Object.keys(jobs).filter((name) => /\n {6}id-token: write\n/.test(jobs[name])),
		Object.keys(uploads)
	);
	for (const [name, allowed] of Object.entries(uploads)) {
		const job = jobs[name];
		assert.match(
			job,
			/\n {4}defaults:\n {6}run:\n {8}shell: env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL bash -e \{0\}\n/,
			`${name}: run steps start without the OIDC request variables`
		);
		const steps = job.split(/\n(?= {6}- )/).slice(1);
		const own = steps
			.filter((step) => /\n {8}shell: /.test(step))
			.map((step) => step.match(/- name: (.+)/)?.[1]);
		assert.deepEqual(own, allowed, `${name}: only the upload keeps them`);
		// A composite action's run steps keep their own shell, so the install is a step of this job.
		const setup = steps.filter((step) => step.includes('uses: ./.github/actions/'));
		assert.equal(setup.length, 1, `${name}: one local action`);
		assert.match(`${setup[0]}\n`, /setup-node-pnpm\n[\s\S]*\n {10}install: 'false'\n/);
		assert.ok(
			steps.some((step) => /\n {8}run: pnpm install --frozen-lockfile\n/.test(`${step}\n`)),
			`${name}: installs in a run step`
		);
	}
});

test('an approved Specimen release builds and stages every prebuilt host before packing', () => {
	const workflow = read('.github/workflows/release.yml');
	const platforms = readdirSync(join(repoRoot, 'foundations/specimen/packages'))
		.filter((name) => name.startsWith('host-'))
		.map((name) => name.slice('host-'.length))
		.sort();
	assert.equal(platforms.length, 5);
	const matrix = [...workflow.matchAll(/^ {10}- platform: (\S+)$/gm)].map((match) => match[1]);
	assert.deepEqual([...matrix].sort(), platforms, 'build every platform package and no other');
	const loop = workflow.match(/for platform in ([^;]+); do/);
	assert.deepEqual(loop?.[1].trim().split(/\s+/).sort(), platforms, 'stage every platform');
	const gate = workflow.indexOf('run: pnpm check:all');
	const stage = workflow.indexOf('node foundations/specimen/host/stage.mjs "$platform" --binary');
	const plan = workflow.indexOf('run: pnpm release:plan');
	assert.ok(
		gate >= 0 && stage > gate && plan > stage,
		'stage the hosts after the gate, before packing'
	);
	// Without the hosts the release job still publishes; after a failed host build it does not run.
	assert.match(workflow, /needs: \[hosts-needed, specimen-hosts\]/);
	assert.match(
		workflow,
		/contains\(fromJSON\('\["success", "skipped"\]'\), needs\.specimen-hosts\.result\)/
	);
	assert.match(workflow, /status\.selectedUnits\.includes\("specimen"\)/);
	for (const id of ['hosts-needed', 'specimen-hosts']) {
		const job = workflow.slice(workflow.indexOf(`\n  ${id}:`), workflow.indexOf('\n  release:'));
		assert.match(job, /permissions:\n {6}contents: read\n/, `${id} reads only`);
		assert.doesNotMatch(
			job,
			/rust-cache|id-token/,
			`${id} uses no cache and no publishing identity`
		);
	}
});

test('the packed consumer check runs each prebuilt host on the image that releases it', () => {
	const hosts = (path) =>
		Object.fromEntries(
			[...read(path).matchAll(/^ {10}- platform: (\S+)\n {12}os: (\S+)$/gm)].map((match) => [
				match[1],
				match[2],
			])
		);
	const released = hosts('.github/workflows/release.yml');
	assert.equal(Object.keys(released).length, 5);
	assert.deepEqual(hosts('.github/workflows/specimen.yml'), released);
	const specimen = parseWorkflow(read('.github/workflows/specimen.yml'));
	assert.equal(specimen.jobs['linux-host'].runsOn, released['linux-x64-gnu']);
});

test('workflow and composite actions are pinned to full commit SHAs and stay aligned', () => {
	assert.deepEqual(actionPinProblems(repoRoot), []);
});

test('every non-reusable workflow job declares timeout-minutes, ci.yml disables fail-fast, and scheduled workflows are watched', async () => {
	const { parseWorkflow } = await import('./ci/parse-workflow.mjs');
	const wfDir = join(repoRoot, '.github/workflows');
	const scheduledNames = [];
	for (const entry of readdirSync(wfDir).sort()) {
		if (!/\.ya?ml$/.test(entry)) continue;
		const wf = parseWorkflow(read(`.github/workflows/${entry}`));
		if (wf.triggers.schedule && wf.name) scheduledNames.push(wf.name);
		// GitHub reads each `workflow_run` entry as a filter pattern; an unescaped pattern character
		// such as the `+` in `C++` fails the whole file at startup on every completed run in the
		// repository (#2716 in scheduled-failure-issue.yml, then deploy-pages.yml).
		for (const pattern of wf.triggers.workflow_run?.workflows ?? []) {
			assert.doesNotMatch(
				pattern.replace(/\\./g, ''),
				/[*?+[\]!]/,
				`${entry}: escape the pattern characters in "${pattern}" with a backslash`
			);
		}
		for (const job of Object.values(wf.jobs)) {
			if (job.uses) continue;
			assert.ok(
				Number.isFinite(job.timeoutMinutes) && job.timeoutMinutes > 0,
				`${entry}: job "${job.id}" must declare a positive timeout-minutes`
			);
		}
	}

	const ciText = read('.github/workflows/ci.yml');
	assert.match(ciText, /^\s+fail-fast:\s*false$/m, 'ci.yml must set fail-fast: false');
	assert.match(ciText, /check-pr-title\.mjs/, 'ci.yml must lint pull request titles');

	// Every language workflow has a daily schedule (#1799).
	for (const file of ['python.yml', 'rust.yml', 'cpp.yml', 'botcore.yml', 'conformance.yml']) {
		const wf = parseWorkflow(read(`.github/workflows/${file}`));
		assert.ok(wf.triggers.schedule, `${file} must have a schedule trigger`);
	}

	// scheduled-failure-issue.yml watches every scheduled workflow in both directions, and the
	// push-run workflows the script tracks (#470), whose push runs its `if` lets through.
	const { PUSH_WATCHED } = await import('./scheduled-failure-issue.mjs');
	const watcher = parseWorkflow(read('.github/workflows/scheduled-failure-issue.yml'));
	const watched = watcher.triggers.workflow_run?.workflows ?? [];
	const names = watched.map((pattern) => pattern.replace(/\\(.)/g, '$1'));
	assert.deepEqual([...names].sort(), [...new Set([...scheduledNames, ...PUSH_WATCHED])].sort());
	// The report job's `if` lets through exactly PUSH_WATCHED's push runs, no more and no fewer.
	const reportIf = watcher.jobs.report?.if ?? '';
	const pushNames = [
		...reportIf.matchAll(
			/github\.event\.workflow_run\.event == 'push' && github\.event\.workflow_run\.name == '([^']+)'/g
		),
	].map((match) => match[1]);
	assert.deepEqual(pushNames.sort(), [...PUSH_WATCHED].sort());
	for (const name of PUSH_WATCHED) {
		const pushed = readdirSync(wfDir)
			.filter((entry) => /\.ya?ml$/.test(entry))
			.map((entry) => parseWorkflow(read(`.github/workflows/${entry}`)))
			.find((wf) => wf.name === name);
		const branches = pushed?.triggers.push?.branches;
		assert.ok(
			pushed?.triggers.push && (!branches || branches.includes('main')),
			`${name} must run on pushes to main for its failures to be tracked`
		);
	}
	// Scheduled runs are on main; other branches' completions would only start skipped runs.
	assert.deepEqual(watcher.triggers.workflow_run?.branches, ['main']);
});

test('agent instruction files fit what every harness loads', () => {
	// The root AGENTS.md loads in every session of every harness, so it carries only what every
	// session needs; detail goes to the skill or document that owns it. 12 KiB is about 200 lines of
	// ordinary length, the size Claude Code's documentation gives as the target for such a file.
	const rootBudget = 12 * 1024;
	// Codex concatenates the AGENTS.md files from the repository root down to its working directory
	// and stops adding files once they reach project_doc_max_bytes, 32 KiB by default, so a nested
	// file has to fit under that together with the files above it.
	const chainLimit = 32 * 1024;

	// A hook exports GIT_DIR and its relatives, which would point this at another repository.
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
	);
	const files = execFileSync(
		'git',
		['ls-files', '--cached', '--others', '--exclude-standard', '--', ':(glob)**/AGENTS.md'],
		{ cwd: repoRoot, env, encoding: 'utf8' }
	)
		.split('\n')
		.filter((file) => file && existsSync(join(repoRoot, file)));
	const size = (file) => Buffer.byteLength(read(file));

	assert.ok(files.includes('AGENTS.md'), 'the root AGENTS.md must exist');
	assert.ok(
		size('AGENTS.md') <= rootBudget,
		`AGENTS.md is ${size('AGENTS.md')} bytes, over its ${rootBudget}-byte budget: move detail into the skill or document that owns it and leave a pointer`
	);
	for (const file of files) {
		const directories = file.split('/').slice(0, -1);
		const above = directories
			.map((_, depth) => `${directories.slice(0, depth + 1).join('/')}/AGENTS.md`)
			.filter((path) => path !== file && files.includes(path));
		const chain = file === 'AGENTS.md' ? [file] : ['AGENTS.md', ...above, file];
		const bytes = chain.reduce((total, path) => total + size(path), 0);
		assert.ok(
			bytes <= chainLimit,
			`${chain.join(' + ')} is ${bytes} bytes, over the ${chainLimit} bytes Codex loads: a session started in ${directories.join('/')} would lose instructions`
		);
	}
});

function publishedPackageDirectories() {
	return readdirSync(join(repoRoot, 'packages'), { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => `packages/${entry.name}`)
		.filter((directory) => existsSync(join(repoRoot, directory, 'package.json')))
		.filter((directory) => JSON.parse(read(`${directory}/package.json`)).private !== true);
}

function testFiles(directory, root = directory) {
	const found = [];
	for (const entry of readdirSync(join(repoRoot, directory), { withFileTypes: true })) {
		if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
			continue;
		}
		const path = `${directory}/${entry.name}`;
		if (entry.isDirectory()) found.push(...testFiles(path, root));
		else if (/\.test\.tsx?$/.test(entry.name)) found.push(path.slice(root.length + 1));
	}
	return found;
}

test('Health stays a quarantined endpoint with no publication route', async () => {
	const { assertAdmission, loadInventory } = await import('./release/control.mjs');
	const inventory = loadInventory(repoRoot);
	const unit = inventory.units.find((entry) => entry.id === 'health');
	assert.equal(unit.state, 'quarantined');
	assert.deepEqual(
		unit.distributions.map((entry) => [entry.name, entry.manifest]),
		[['lushly-health', 'endpoints/health/pyproject.toml']]
	);
	assert.throws(
		() => assertAdmission({ root: repoRoot, inventory, unit: 'health', route: 'pypi-health' }),
		/not admitted/
	);
	for (const workflow of readdirSync(join(repoRoot, '.github/workflows')))
		if (workflow !== 'health.yml')
			assert.doesNotMatch(
				read(`.github/workflows/${workflow}`),
				/lushly-health|pypi-health|unit health/,
				workflow
			);
	const health = read('.github/workflows/health.yml');
	assert.match(health, /permissions:\n {2}contents: read/);
	assert.doesNotMatch(health, /publish|upload|id-token|secrets\./);
});

test('the Health dashboard is a private, route-less endpoint over FAST-AF and the report contract', async () => {
	const { assertAdmission, discoverDistributions, loadInventory } = await import(
		'./release/control.mjs'
	);
	const { checkBoundaries } = await import('./check-boundaries.mjs');
	const inventory = loadInventory(repoRoot);
	const unit = inventory.units.find((entry) => entry.id === 'health-dashboard');
	assert.equal(unit.state, 'quarantined');
	assert.deepEqual(unit.routes, []);
	assert.deepEqual(
		unit.distributions.map((entry) => [entry.name, entry.manifest, entry.private]),
		[['@lushly-dev/health-dashboard', 'endpoints/health-dashboard/package.json', true]]
	);
	const manifest = JSON.parse(read('endpoints/health-dashboard/package.json'));
	assert.equal(manifest.private, true);
	assert.ok(!discoverDistributions(repoRoot, inventory).some((entry) => entry.unit === unit.id));
	assert.throws(
		() => assertAdmission({ root: repoRoot, inventory, unit: unit.id, route: 'npm-main' }),
		/not admitted/
	);
	// Runtime edges: FAST-AF only; plus the build-time read of Health's report-1.2 schema.
	const { dependencies, errors } = checkBoundaries(repoRoot);
	assert.deepEqual(errors, []);
	assert.deepEqual(dependencies['@lushly-dev/health-dashboard'], [
		'@lushly-dev/fast-element',
		'@lushly-dev/violet-elements',
		'lushly-health',
	]);
	assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
		'@lushly-dev/fast-element',
		'@lushly-dev/violet-elements',
	]);
	// Nothing depends on the dashboard, so Health and its consumers never pull it in.
	for (const [name, targets] of Object.entries(dependencies))
		assert.ok(!targets.includes('@lushly-dev/health-dashboard'), name);
	const health = read('endpoints/health/pyproject.toml');
	assert.match(health, /^dependencies = \[\]$/m);
	const workflow = read('.github/workflows/health-dashboard.yml');
	assert.match(workflow, /permissions:\n {2}contents: read/);
	assert.doesNotMatch(workflow, /publish|deploy|pages|id-token|secrets\./);
});

test('Specimen MCP is a private, quarantined endpoint with no release route', () => {
	const inventory = JSON.parse(read('scripts/release/inventory.json'));
	const unit = inventory.units.find((entry) => entry.id === 'specimen-server');
	assert.equal(unit.state, 'quarantined');
	assert.deepEqual(unit.routes, []);
	assert.deepEqual(
		unit.distributions.map(({ name, manifest, private: isPrivate }) => [name, manifest, isPrivate]),
		[['@lushly-dev/specimen-server', 'endpoints/specimen-server/package.json', true]]
	);
	assert.equal(JSON.parse(read('endpoints/specimen-server/package.json')).private, true);
});

test('Loam is private, route-less endpoints under endpoints/loam/packages and apps', async () => {
	const { assertAdmission, discoverDistributions, loadInventory } = await import(
		'./release/control.mjs'
	);
	const { checkBoundaries } = await import('./check-boundaries.mjs');
	const inventory = loadInventory(repoRoot);
	const { dependencies, errors } = checkBoundaries(repoRoot);
	assert.deepEqual(errors, []);
	assert.match(read('pnpm-workspace.yaml'), /^ {2}- "endpoints\/loam\/packages\/\*"$/m);
	assert.match(read('pnpm-workspace.yaml'), /^ {2}- "endpoints\/loam\/apps\/\*"$/m);
	const loam = [
		'manifest',
		'sdk',
		'testing',
		'cli',
		'deployment',
		'theme',
		'kernel',
		'console',
		'chrome',
		'web',
		'identity',
		'host',
		'desktop',
		'app-hello',
		'app-tally',
		'app-tasks',
		'app-notes',
		'app-checklist',
	];
	for (const name of loam) {
		const unit = inventory.units.find((entry) => entry.id === `loam-${name}`);
		assert.equal(unit.family, 'loam');
		assert.equal(unit.state, 'quarantined');
		assert.deepEqual(unit.routes, []);
		// The desktop has its own workflow too (Loam's phase 6 specification, section 2).
		assert.deepEqual(
			unit.gates,
			name === 'desktop'
				? ['pnpm check', 'loam.yml', 'loam-desktop.yml', 'release-approval']
				: ['pnpm check', 'loam.yml', 'release-approval']
		);
		const manifestPath = name.startsWith('app-')
			? `endpoints/loam/apps/${name.slice('app-'.length)}/package.json`
			: `endpoints/loam/packages/${name}/package.json`;
		assert.deepEqual(
			unit.distributions.map((entry) => [entry.name, entry.manifest, entry.private]),
			[[`@lushly-dev/loam-${name}`, manifestPath, true]]
		);
		assert.equal(JSON.parse(read(manifestPath)).private, true);
		assert.ok(!discoverDistributions(repoRoot, inventory).some((entry) => entry.unit === unit.id));
		assert.throws(
			() => assertAdmission({ root: repoRoot, inventory, unit: unit.id, route: 'npm-main' }),
			/not admitted/
		);
	}
	// Nothing outside Loam (including its plugins under endpoints/loam/plugins/) depends on it, at runtime or in development.
	const names = new Set(loam.map((name) => `@lushly-dev/loam-${name}`));
	const loamPlugins = new Set([
		'@lushly-dev/loam-app-mail',
		'@lushly-dev/loam-app-violet',
		'@lushly-dev/loam-app-health',
	]);
	for (const [name, targets] of Object.entries(dependencies))
		if (!names.has(name) && !loamPlugins.has(name))
			assert.ok(!targets.some((target) => names.has(target)), name);
	// Strip GIT_* so a hook's environment cannot point git at another repository.
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
	);
	for (const manifestPath of execFileSync('git', ['ls-files', '*package.json'], {
		cwd: repoRoot,
		encoding: 'utf8',
		env,
	})
		.split('\n')
		.filter((path) => path && !path.startsWith('endpoints/loam/'))) {
		const manifest = JSON.parse(read(manifestPath));
		const declared = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
		assert.ok(!declared.some((target) => names.has(target)), manifestPath);
	}
	// The kernel has no DOM or foundation dependency, and of Loam takes only the manifest's catalogs and
	// the SDK's types; the chrome reaches Violet only through FAST-AF's components.
	assert.ok(
		!dependencies['@lushly-dev/loam-kernel'].some((target) =>
			/fast-element|violet|specimen/.test(target)
		)
	);
	assert.deepEqual(
		dependencies['@lushly-dev/loam-kernel'].filter((target) => target.includes('loam-')),
		['@lushly-dev/loam-manifest', '@lushly-dev/loam-sdk']
	);
	assert.deepEqual(dependencies['@lushly-dev/loam-chrome'], [
		'@lushly-dev/fast-element',
		'@lushly-dev/loam-console',
		'@lushly-dev/loam-kernel',
		'@lushly-dev/loam-sdk',
		'@lushly-dev/loam-theme',
		'@lushly-dev/violet-elements',
	]);
	// The console binds to the SDK's client alone (7.7).
	assert.ok(!dependencies['@lushly-dev/loam-console'].includes('@lushly-dev/loam-kernel'));
	const workflow = read('.github/workflows/loam.yml');
	assert.match(workflow, /permissions:\n {2}contents: read/);
	// The deployment package's name is the one "deploy" allowed: it reads a deployment file and publishes nothing (#1780).
	assert.doesNotMatch(
		workflow.replaceAll('@lushly-dev/loam-deployment', ''),
		/publish|deploy|pages|id-token|secrets\./
	);
});

test('a workflow reads the one output its affected.mjs gate writes', () => {
	// `gate` writes only `run=`, so any other key reads as empty and silently skips the job.
	const directory = join(repoRoot, '.github/workflows');
	for (const file of readdirSync(directory)) {
		const workflow = read(`.github/workflows/${file}`);
		for (const [, id] of workflow.matchAll(
			/- id: ([\w-]+)\n\s+run: node scripts\/affected\.mjs gate\b/g
		)) {
			const reads = [...workflow.matchAll(new RegExp(`steps\\.${id}\\.outputs\\.([\\w-]+)`, 'g'))];
			assert.ok(reads.length > 0, `${file}: nothing reads the gate step ${id}`);
			for (const [text, key] of reads) assert.equal(key, 'run', `${file}: ${text}`);
		}
	}
});

test("loam.yml shows the titles Loam phase 2's exit check reads, and manual and scheduled runs open every gate", () => {
	// scripts/loam-exit-check.mjs reads a manual run's jobs and log; a skipped job or a hidden title fails it.
	const loam = read('.github/workflows/loam.yml');
	// The frozen hosted lane's daily check (D162, #1930): a scheduled run opens every gate as a manual one does.
	assert.match(loam, /^ {2}schedule:\n {4}- cron: '\d{1,2} \d{1,2} \* \* \*'$/m);
	for (const workflow of [loam, read('.github/workflows/ci.yml')]) {
		assert.match(workflow, /^ {2}workflow_dispatch:$/m);
		assert.match(
			workflow,
			/AFD_SCOPE: \$\{\{ \(github\.event_name == 'pull_request' \|\| github\.event_name == 'push' \|\| github\.event_name == 'merge_group'\) && 'affected' \|\| 'all' \}\}/
		);
	}
	// Each job past the gate reads a gate output the scope job sets from a gate step's `run`.
	for (const [job, output] of [
		['loam', 'run'],
		['chromium', 'run'],
		['walk', 'run'],
		['walk-long', 'run'],
		['firefox', 'run'],
		['webkit', 'run'],
		['mounted', 'mounted'],
		['hosted', 'hosted'],
		['image', 'hosted'],
	]) {
		const block = new RegExp(
			`^ {2}${job}:\\n[\\s\\S]*?(?=^ {2}[\\w-]+:\\n|$(?![\\s\\S]))`,
			'm'
		).exec(loam)?.[0];
		assert.ok(block, job);
		assert.match(block, /^ {4}needs: scope$/m, job);
		const expectedIf =
			job === 'walk-long'
				? `^ {4}if: needs\\.scope\\.outputs\\.${output} == 'true' && \\(github\\.event_name == 'schedule' \\|\\| github\\.event_name == 'workflow_dispatch'\\)$`
				: `^ {4}if: needs\\.scope\\.outputs\\.${output} == 'true'$`;
		assert.match(block, new RegExp(expectedIf, 'm'), job);
		assert.match(
			loam,
			new RegExp(`^ {6}${output}: \\$\\{\\{ steps\\.[\\w-]+\\.outputs\\.run \\}\\}$`, 'm')
		);
	}
	assert.match(
		loam,
		/- name: Unit suites with coverage\n {8}run: pnpm -F "\.\/endpoints\/loam\/packages\/\*" -F "\.\/endpoints\/loam\/apps\/\*" -F "!@lushly-dev\/loam-host" test --coverage --reporter=verbose\b/
	);
	assert.ok(
		loam.includes(
			"- name: AFD's lean path\n        run: |\n" +
				'          pnpm -F @lushly-dev/afd-server exec vitest run src/entry-points.test.ts --reporter=verbose --reporter=github-actions\n' +
				'          node --test --test-reporter=spec scripts/plugin-manifest.test.mjs\n'
		)
	);
	// The frozen hosted lane's units and P6-E7 run in its own job, which the exit check reads (D162).
	const hostedJob = /^ {2}hosted:\n[\s\S]*?(?=^ {2}[\w-]+:\n|$(?![\s\S]))/m.exec(loam)?.[0] ?? '';
	assert.match(
		hostedJob,
		/- name: The hosted server's unit suites with coverage\n {8}run: pnpm -F @lushly-dev\/loam-host test --coverage --reporter=verbose\b/
	);
	assert.match(hostedJob, /- name: AFD's host path\n/);
	// Phase 6's P6-E7 titles, which ci.yml's log cannot show: local-db's SQLite contract, verbose.
	assert.ok(
		hostedJob.includes(
			"- name: AFD's host path\n" +
				'        run: pnpm -F @lushly-dev/local-db exec vitest run src/sqlite-adapter.test.ts src/entry.test.ts --reporter=verbose --reporter=github-actions\n'
		)
	);
	// test:browser chains two runs, so a flag would reach only the last: each config names the reporter.
	for (const config of ['browser', 'conformance', 'mounted', 'walk', 'walk-long', 'hosted'])
		assert.match(
			read(`endpoints/loam/packages/web/vitest.${config}.config.ts`),
			/^\t\treporters: process\.env\.GITHUB_ACTIONS === 'true' \? \['verbose', 'github-actions'\] : \['verbose'\],$/m,
			config
		);
	// Phase 5's P5-B9, in loam-plugins.yml: Health's unit and browser configs name the verbose reporter.
	for (const config of ['vitest.config.ts', 'vitest.browser.config.ts'])
		assert.match(
			read(`endpoints/loam/plugins/health/${config}`),
			/^\t\treporters: process\.env\.GITHUB_ACTIONS === 'true' \? \['verbose', 'github-actions'\] : \['verbose'\],$/m,
			`health/${config}`
		);
	// Phase 7's places (its section 19): the renderer's own suite in each engine's job, the engines' and the desktop's
	// configs verbose, and P7-A5's uninstrumented timing in the `loam` job, each read by `--phase 7`.
	for (const config of [
		'endpoints/loam/packages/web/vitest.engines.config.ts',
		'endpoints/loam/packages/renderer/vitest.browser.config.ts',
		'endpoints/loam/packages/desktop/vitest.desktop.config.ts',
		'endpoints/loam/packages/desktop/vitest.macos.config.ts',
	])
		assert.match(
			read(config),
			/^\t\treporters: process\.env\.GITHUB_ACTIONS === 'true' \? \['verbose', 'github-actions'\] : \['verbose'\],$/m,
			config
		);
	for (const [job, engine] of [
		['loam', 'chromium'],
		['firefox', 'firefox'],
		['webkit', 'webkit'],
	]) {
		const block =
			new RegExp(`^ {2}${job}:\\n[\\s\\S]*?(?=^ {2}[\\w-]+:\\n|$(?![\\s\\S]))`, 'm').exec(
				loam
			)?.[0] ?? '';
		assert.match(
			block,
			new RegExp(`^ {10}pnpm -F @lushly-dev/loam-renderer test:browser --project ${engine}$`, 'm'),
			job
		);
	}
	assert.match(
		loam,
		/- name: P7-A5's timing, uninstrumented\n {8}run: pnpm -F @lushly-dev\/loam-kernel test:p7-a5-timing\n/
	);
	assert.match(read('packages/server/src/entry-points.test.ts'), /'P2-E2: /);
	assert.match(read('scripts/plugin-manifest.test.mjs'), /test\("P2-E11: /);
});

test("loam.yml runs every shard of the Chromium suite and of the walk once, and builds Specimen's host in its shard", () => {
	// #902: a shard no job runs is a share of the suite nobody ran, with every job green.
	const loam = read('.github/workflows/loam.yml');
	const block = (job) =>
		new RegExp(`^ {2}${job}:\\n[\\s\\S]*?(?=^ {2}[\\w-]+:\\n|$(?![\\s\\S]))`, 'm').exec(
			loam
		)?.[0] ?? '';
	/** Each `<index>/<count>` a job's command runs, over its matrix. */
	const shards = (job, command) => {
		const text = block(job);
		const [, index, count] = command.exec(text) ?? [];
		assert.ok(count, `${job} runs a shard`);
		const matrix = /^ {8}shard: \[([\d, ]+)\]$/m.exec(text)?.[1].split(', ');
		return (index.includes('matrix.shard') ? matrix : [index]).map((each) => `${each}/${count}`);
	};
	const SHARD = String.raw`(\d+|\$\{\{ matrix\.shard \}\})\/(\d+)`;
	const browser = new RegExp(`test:browser:shard --shard=${SHARD}$`, 'm');
	assert.deepEqual(
		[...shards('loam', browser), ...shards('chromium', browser)],
		['1/4', '2/4', '3/4', '4/4']
	);
	assert.deepEqual(shards('walk', new RegExp(`^ {10}LOAM_WALK_SHARD: ${SHARD}$`, 'm')), [
		'1/3',
		'2/3',
		'3/3',
	]);
	assert.deepEqual(shards('walk-long', new RegExp(`^ {10}LOAM_WALK_SHARD: ${SHARD}$`, 'm')), [
		'1/3',
		'2/3',
		'3/3',
	]);
	assert.match(block('walk-long'), /^ {8}run: pnpm -F @lushly-dev\/loam-web test:walk:long$/m);
	const specimen = /^export const SPECIMEN_SHARD = (\d);$/m.exec(
		read('endpoints/loam/packages/web/test/browser/shards.ts')
	)?.[1];
	const chromium = block('chromium');
	for (const step of ['Install Rust toolchain', 'Cache cargo', "Build Specimen's native host"])
		assert.ok(
			chromium.includes(`- name: ${step}\n        if: matrix.shard == ${specimen}\n`),
			`${step} runs in shard ${specimen}`
		);
});

test("Loam's exit tests cannot pass by retry, expected failure, skip, todo or only", () => {
	// Vitest prints a test that passed on a retry, or an `it.fails` that failed, as a plain pass, so the
	// exit check (scripts/loam-exit-check.mjs) cannot see them in a log: the tests its rows read hold none.
	const files = [
		...execFileSync(
			'git',
			[
				'ls-files',
				'endpoints/loam/packages/*.test.ts',
				'endpoints/loam/apps/*.test.ts',
				'endpoints/loam/packages/*/vitest*.config.ts',
				'endpoints/loam/apps/*/vitest*.config.ts',
				// Phase 5's P5-B9, in loam-plugins.yml: Health's unit, parity, and browser axe suites and configs.
				':(glob)endpoints/loam/plugins/health/test/**/*.test.ts',
				'endpoints/loam/plugins/health/vitest*.config.ts',
				// Phase 3's E9, in "AFD's identity path": afd-auth's whole suite.
				'packages/auth/src/*.test.ts',
				'packages/auth/vitest*.config.ts',
			],
			{ cwd: repoRoot, encoding: 'utf8' }
		)
			.split('\n')
			.filter(Boolean),
		'packages/server/src/entry-points.test.ts',
		// Phase 3's E9: afd-server's files in "AFD's identity path".
		...[
			'authorization-cases',
			'mcp-auth',
			'mcp-auth-verifier',
			'mcp-auth-scopes',
			'mcp-auth-host',
			'verified-credentials',
		].map((name) => `packages/server/src/${name}.test.ts`),
		'packages/server/vitest.config.ts',
		'scripts/plugin-manifest.test.mjs',
		// Phase 6's E7, in "AFD's host path": local-db's SQLite contract, the shared cases it registers and its config.
		'packages/local-db/src/sqlite-adapter.test.ts',
		'packages/local-db/src/entry.test.ts',
		'packages/local-db/src/testing.ts',
		...execFileSync('git', ['ls-files', 'packages/local-db/vitest*.config.ts'], {
			cwd: repoRoot,
			encoding: 'utf8',
		})
			.split('\n')
			.filter(Boolean),
	];
	assert.ok(files.length > 100, `${files.length} files`);
	assert.ok(files.includes('packages/local-db/vitest.config.ts'), 'local-db config');
	assert.ok(files.includes('endpoints/loam/plugins/health/test/app.test.ts'), 'health unit test');
	assert.ok(
		files.includes('endpoints/loam/plugins/health/test/browser/accessibility.test.ts'),
		'health browser test'
	);
	assert.ok(files.includes('endpoints/loam/plugins/health/vitest.config.ts'), 'health config');
	assert.ok(
		files.includes('endpoints/loam/plugins/health/vitest.browser.config.ts'),
		'health browser config'
	);
	const refused = [
		// it.skip, test.only, describe.todo, it.fails, describe.skipIf, it.runIf, and their chains.
		/\b(?:it|test|describe|suite|bench)(?:\.\w+)*\.(?:skip|only|todo|fails|skipIf|runIf)\b/,
		// A test's own context, in Vitest or node: `ctx.skip()`, `t.todo()`.
		/\b(?:ctx|context|t|task)\.(?:skip|todo)\s*\(/,
		/\bexpectFailure\b/,
		// Vitest's `retry` option, in a config or a test's options.
		/\bretry\s*:/,
		// node's options: `{ skip: true }`, `{ todo: 'later' }`, `{ only: true }`.
		/\{\s*(?:skip|todo|only)\s*:/,
	];
	const found = [];
	for (const file of files) {
		const lines = read(file).split('\n');
		lines.forEach((line, index) => {
			for (const pattern of refused)
				if (pattern.test(line)) found.push(`${file}:${index + 1}: ${line.trim()}`);
		});
	}
	assert.deepEqual(found, []);
});

test('Umbel is a private, route-less endpoint over the afd crate', async () => {
	const { assertAdmission, discoverDistributions, loadInventory } = await import(
		'./release/control.mjs'
	);
	const inventory = loadInventory(repoRoot);
	const unit = inventory.units.find((entry) => entry.id === 'umbel');
	assert.equal(unit.state, 'quarantined');
	assert.deepEqual(unit.routes, []);
	assert.deepEqual(
		unit.distributions.map((entry) => [entry.name, entry.manifest, entry.format, entry.private]),
		[['umbel', 'endpoints/umbel/Cargo.toml', 'rust', true]]
	);
	assert.ok(!discoverDistributions(repoRoot, inventory).some((entry) => entry.unit === unit.id));
	for (const route of ['crates-tag', 'npm-main'])
		assert.throws(
			() => assertAdmission({ root: repoRoot, inventory, unit: unit.id, route }),
			/not admitted|route/,
			route
		);
	const architecture = JSON.parse(read('architecture.json'));
	const boundary = architecture.units.find(
		(entry) => entry.manifest === 'endpoints/umbel/Cargo.toml'
	);
	assert.equal(boundary.family, 'umbel');
	assert.equal(boundary.layer, 'endpoint');
	// The schema-version surfaces after the hand-written ones are generated from
	// endpoints/umbel/src/versions.rs, and the `umbel` crate's `versions::` tests fail when they
	// differ (Umbel's D213), so only their shape is held here.
	const handWritten = [
		'rust-library',
		'bin:umbel',
		'umbel serve --stdio',
		'umbel serve --http',
		'plugin-protocol-1',
		'wit:umbel:plugin@1.0.0',
		'wit:umbel:plugin@1.1.0',
	];
	assert.deepEqual(boundary.publicSurfaces.slice(0, handWritten.length), handWritten);
	const generated = boundary.publicSurfaces.slice(handWritten.length);
	for (const shape of ['workspace-config-10', 'plugin-manifest-9', 'pack-manifest-1', 'event-5'])
		assert.ok(generated.includes(shape), shape);
	assert.equal(new Set(boundary.publicSurfaces).size, boundary.publicSurfaces.length);
	// Each generated name is a schema file, and every version of a listed shape is listed (but a
	// superseded one versions.rs's NOT_SURFACES names), so a hand edit here fails without Umbel's gate.
	const schemaFiles = readdirSync(join(repoRoot, 'endpoints/umbel/schemas')).filter((name) =>
		name.endsWith('.json')
	);
	// Keep in step with NOT_SURFACES's superseded and retired versions in
	// endpoints/umbel/src/versions.rs: the configuration's and the manifest's versions before the
	// collapse (Umbel's D259), and the events', envelopes', proposals' and memory records', are the
	// migrator's inputs, which the host no longer reads; the principals', cursors' and locators' are
	// wire shapes no host writes any more.
	const superseded = new Set([
		'person-decision.v1.json',
		'task-record.v1.json',
		...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((version) => `workspace-config.v${version}.json`),
		...[1, 2, 3, 4, 5, 6, 7, 8].map((version) => `plugin-manifest.v${version}.json`),
		...[0, 1, 2, 3, 4].map((version) => `event.v${version}.json`),
		...[0, 1, 2, 3, 4].map((version) => `provenance-envelope.v${version}.json`),
		...[1, 2, 3, 4].map((version) => `proposal.v${version}.json`),
		...[1, 2].map((version) => `memory-record.v${version}.json`),
		...[0, 1].map((version) => `principal.v${version}.json`),
		...[0, 1].map((version) => `cursor.v${version}.json`),
		'cursor-file.v0.json',
		...[1, 2].map((version) => `locator.v${version}.json`),
	]);
	for (const surface of generated) {
		const [, stem, version] = surface.match(/^([a-z][a-z-]*)-(\d+)$/) ?? [];
		assert.ok(stem, surface);
		assert.ok(schemaFiles.includes(`${stem}.v${version}.json`), surface);
		for (const file of schemaFiles) {
			const [, fileStem, fileVersion] = file.match(/^(.+)\.v(\d+)\.json$/) ?? [];
			if (fileStem === stem && !superseded.has(file))
				assert.ok(generated.includes(`${stem}-${fileVersion}`), `${file} is not listed`);
		}
	}
	const manifest = read('endpoints/umbel/Cargo.toml');
	assert.match(manifest, /^publish = false$/m);
	assert.match(manifest, /^afd = \{ path = "\.\.\/\.\.\/packages\/rust"/m);
	assert.match(read('.gitignore'), /^!endpoints\/umbel\/Cargo\.lock$/m);
	// Loam's `mounted` job runs against a stock `umbel` (Loam D64): its filters, its gate and its build, only.
	const loamMounted = [
		"- 'endpoints/umbel/**'",
		"- '!endpoints/umbel/docs/**'",
		'--path endpoints/umbel/ ',
		'--except endpoints/umbel/docs/ ',
		'working-directory: endpoints/umbel',
		'workspaces: endpoints/umbel',
	];
	// Loam's desktop P6-D2 suite mounts Umbel's `hello-mcp` over stdio (#3859): its filters, gate, cache and build, only.
	const loamDesktopHelloMcp = [
		"- 'endpoints/umbel/sdk/**'",
		"- 'endpoints/umbel/store/**'",
		"- 'endpoints/umbel/plugins/hello/**'",
		"- 'endpoints/umbel/Cargo.toml'",
		"- 'endpoints/umbel/Cargo.lock'",
		'--path endpoints/umbel/sdk/ --path endpoints/umbel/store/ --path endpoints/umbel/plugins/hello/ --path endpoints/umbel/Cargo.toml --path endpoints/umbel/Cargo.lock ',
		'working-directory: endpoints/umbel',
		'            endpoints/umbel\n',
	];
	// The Patterns scenarios call Umbel's `components` plugin beside Specimen (#3896): its filters, gate, toolchain, cache and build, only.
	const specimenPatterns = [
		"- 'endpoints/umbel/**'",
		'--path endpoints/umbel/ --except endpoints/umbel/docs/ ',
		'working-directory: endpoints/umbel\n',
		'workspaces: endpoints/umbel\n',
	];
	// Alfred's parity gate reads Umbel's plugin-manifest test as Rust's evidence for a profile's
	// vectors (#2904), and Alfred's skill-profile gate reads Umbel's canonical skills directory
	// declared in `skills/exports.json` (phase 7 step 6, #4922): read-only trigger paths, never
	// built or run by Alfred.
	const alfredParityEvidence = [
		"- 'endpoints/umbel/tests/it/manifest_core.rs'",
		"- 'endpoints/umbel/src/skills/**'",
	];
	for (const workflow of readdirSync(join(repoRoot, '.github/workflows'))) {
		if (workflow === 'umbel.yml') continue;
		let text = read(`.github/workflows/${workflow}`);
		// Step R2 (#3625) admitted `umbel-first-party` on `github-release-oci`; its two
		// workflows may target only `umbel-first-party`, never the quarantined `umbel` library crate.
		if (workflow === 'umbel-release-build.yml' || workflow === 'publish-umbel.yml') {
			assert.doesNotMatch(text, /--unit umbel(?!-first-party)\b/, workflow);
			continue;
		}
		// Phase 7 step 5c (#4921, D269) admitted `umbel-store` and `umbel-sdk` on `crates-tag`:
		// strip only those exact allow-listed substrings so the closing `endpoints/umbel|unit umbel`
		// check still catches any quarantined Umbel crate or unexpected path.
		if (workflow === 'publish-rust.yml') {
			const publishRustUmbel = [
				'endpoints/umbel/store/Cargo.toml',
				'endpoints/umbel/sdk/Cargo.toml',
				'WORKDIR="endpoints/umbel"',
			];
			for (const allowed of publishRustUmbel) {
				assert.ok(text.includes(allowed), `publish-rust.yml has lost ${allowed}`);
				text = text.replaceAll(allowed, '');
			}
			assert.doesNotMatch(text, /\bumbel-v\*|umbel-first-party|umbel-hook\b/, workflow);
			assert.doesNotMatch(text, /(?:UNIT|CRATE)=['"]umbel(?!(?:-store|-sdk)['"])/, workflow);
		}
		if (workflow === 'loam.yml') {
			for (const allowed of loamMounted) {
				assert.ok(text.includes(allowed), `loam.yml has lost ${allowed}`);
				text = text.replaceAll(allowed, '');
			}
		}
		if (workflow === 'loam-desktop.yml') {
			for (const allowed of loamDesktopHelloMcp) {
				assert.ok(text.includes(allowed), `loam-desktop.yml has lost ${allowed}`);
				text = text.replaceAll(allowed, '');
			}
		}
		if (workflow === 'alfred.yml') {
			for (const allowed of alfredParityEvidence) {
				assert.ok(text.includes(allowed), `alfred.yml has lost ${allowed}`);
				text = text.replaceAll(allowed, '');
			}
		}
		if (workflow === 'specimen.yml') {
			for (const allowed of specimenPatterns) {
				assert.ok(text.includes(allowed), `specimen.yml has lost ${allowed}`);
				text = text.replaceAll(allowed, '');
			}
		}
		assert.doesNotMatch(text, /endpoints\/umbel|unit umbel/, workflow);
	}
	// Every other Umbel unit besides the admitted release units (`umbel-first-party`, `umbel-store`,
	// `umbel-sdk`) stays quarantined with no route.
	const admittedUmbel = new Set(['umbel-first-party', 'umbel-store', 'umbel-sdk']);
	for (const other of inventory.units.filter(
		(entry) => entry.family === 'umbel' && !admittedUmbel.has(entry.id)
	)) {
		assert.equal(other.state, 'quarantined', other.id);
		assert.deepEqual(other.routes, [], other.id);
	}
	const umbel = read('.github/workflows/umbel.yml');
	assert.match(umbel, /permissions:\n {2}contents: read/);
	// The knowledge job uploads its eval report as a workflow artifact; that is not publication.
	assert.doesNotMatch(umbel, /publish|upload(?!-artifact)|id-token|secrets\./);
	assert.match(umbel, /actions\/upload-artifact@[0-9a-f]{40} # v/);
});

/** What is wrong with how a job divides its steps among the slices of its matrix. */
function sliceProblems(job) {
	const problems = [];
	// Another axis, `include`, `exclude` or a repeated slice changes which steps run, or how often.
	const { slice: slices = [], ...others } = job.strategy.matrix;
	if (Object.keys(others).length > 0 || new Set(slices).size !== slices.length)
		problems.push('the matrix is more than a list of different slices');
	const owners = new Map();
	for (const step of [job, ...job.steps])
		if ('continue-on-error' in step) problems.push(`${step.name}: a failure can pass`);
	for (const { name, uses, if: condition, run } of job.steps) {
		// Every slice checks out, installs the toolchain and restores its cache.
		if (condition === undefined && (uses || run === 'rustup toolchain install')) continue;
		const slice = /^matrix\.slice == '([\w-]+)'$/.exec(condition ?? '')?.[1];
		if (!slices.includes(slice)) problems.push(`${name}: in no one slice (${condition})`);
		owners.set(run, [...(owners.get(run) ?? []), slice]);
	}
	for (const found of owners.values())
		if (found.length > 1) problems.push(`one step runs in [${found}]`);
	for (const slice of slices)
		if (![...owners.values()].flat().includes(slice)) problems.push(`${slice}: no step`);
	// The three steps of the slice that #6356 split, none of which `host` runs.
	for (const packages of [
		'-p umbel-windows -p umbel-store -p umbel-store-embedded -p umbel-okf -p umbel-scan -p umbel-plugin-sources-filesystem -p umbel-plugin-knowledge',
		'-p umbel-plugin-knowledge --no-default-features',
		'-p umbel-plugin-memory -p umbel-plugin-context -p umbel-plugin-components -p umbel-plugin-ideas -p umbel-plugin-curator -p umbel-first-party -p umbel-hook',
	]) {
		const [slice = 'host'] = owners.get(`cargo test --locked --no-fail-fast ${packages}`) ?? [];
		if (slice === 'host') problems.push(`lost from the split slices: ${packages}`);
	}
	return problems;
}

test("each step of Umbel's Windows job runs in exactly one of its slices (#6356)", () => {
	const { value } = validateWorkflowYaml(read('.github/workflows/umbel.yml'));
	const { windows } = value.jobs;
	assert.deepEqual(sliceProblems(windows), []);
	const named = (job, name) => job.steps.find((step) => step.name === name);
	const stores = 'Test (stores and knowledge)';
	const again = (job, name, slice) =>
		job.steps.push({ ...named(job, name), if: `matrix.slice == '${slice}'` });
	for (const [change, problem] of [
		// A slice that is not started takes its tests with it, and no other job reports them.
		[(job) => job.strategy.matrix.slice.splice(1, 1), /stores and knowledge.*in no one slice/],
		[(job) => job.strategy.matrix.slice.push('extra'), /^extra: no step/],
		[(job) => job.strategy.matrix.slice.push('stores'), /list of different slices/],
		[(job) => Object.assign(job.strategy.matrix, { exclude: [] }), /list of different slices/],
		[(job) => Object.assign(named(job, stores), { if: "matrix.slice == 'store'" }), /in no one/],
		[(job) => delete named(job, stores).if, /stores and knowledge.*in no one slice/],
		[(job) => job.steps.push({ name: 'Lint', run: 'node lint.mjs' }), /Lint: in no one slice/],
		[(job) => job.steps.splice(job.steps.indexOf(named(job, stores)), 1), /lost.*umbel-windows/],
		[(job) => again(job, stores, 'plugins'), /runs in \[stores,plugins\]/],
		[(job) => again(job, 'Clippy (stores)', 'stores'), /runs in \[host,stores\]/],
		[(job) => Object.assign(job, { 'continue-on-error': true }), /a failure can pass/],
		[(job) => Object.assign(named(job, stores), { 'continue-on-error': true }), /can pass/],
	]) {
		const job = structuredClone(windows);
		change(job);
		const problems = sliceProblems(job);
		assert.ok(
			problems.some((found) => problem.test(found)),
			`${change}: ${problems}`
		);
	}
});

test("Mail's engine is a private, route-less Loam plugin outside Loam's workflow", async () => {
	const { loadInventory } = await import('./release/control.mjs');
	const manifestPath = 'endpoints/loam/plugins/mail/engine/Cargo.toml';
	const unit = loadInventory(repoRoot).units.find((entry) => entry.id === 'loam-mail');
	assert.equal(unit.state, 'quarantined');
	assert.deepEqual(unit.routes, []);
	assert.deepEqual(unit.gates, ['loam-plugins.yml', 'release-approval']);
	assert.deepEqual(
		unit.distributions.map((entry) => [entry.name, entry.manifest, entry.format, entry.private]),
		[['loam_mail', manifestPath, 'rust', true]]
	);
	const boundary = JSON.parse(read('architecture.json')).units.find(
		(entry) => entry.manifest === manifestPath
	);
	assert.equal(boundary.family, 'loam');
	assert.equal(boundary.layer, 'endpoint');
	const manifest = read(manifestPath);
	assert.match(manifest, /^publish = false$/m);
	assert.match(manifest, /^afd = \{ path = "\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/packages\/rust"/m);
	// The engine is a binary: its lock is committed so CI builds what it tested.
	assert.match(read('.gitignore'), /^!endpoints\/loam\/plugins\/mail\/engine\/Cargo\.lock$/m);
	// Loam's D109: a plugin is outside Loam's workflow, on push and on pull request.
	const loam = read('.github/workflows/loam.yml');
	assert.equal(loam.split("- '!endpoints/loam/plugins/**'").length - 1, 2);
	const plugins = read('.github/workflows/loam-plugins.yml');
	assert.match(plugins, /permissions:\n {2}contents: read/);
	assert.doesNotMatch(plugins, /publish|upload|id-token|secrets\./);
	assert.equal(plugins.split("- '!endpoints/loam/plugins/*/docs/**'").length - 1, 2);
});

for (const [id, plugin, manifestPath] of [
	['loam-app-mail', 'mail', 'endpoints/loam/plugins/mail/app/package.json'],
	['loam-app-violet', 'violet', 'endpoints/loam/plugins/violet/app/package.json'],
	['loam-app-health', 'health', 'endpoints/loam/plugins/health/package.json'],
]) {
	test(`${id} is a private, route-less Loam plugin outside Loam's workflow`, async () => {
		const { assertAdmission, discoverDistributions, loadInventory } = await import(
			'./release/control.mjs'
		);
		const inventory = loadInventory(repoRoot);
		const unit = inventory.units.find((entry) => entry.id === id);
		assert.equal(unit.family, 'loam');
		assert.equal(unit.state, 'quarantined');
		assert.deepEqual(unit.routes, []);
		assert.deepEqual(unit.gates, ['pnpm check', 'loam-plugins.yml', 'release-approval']);
		assert.deepEqual(
			unit.distributions.map((entry) => [entry.name, entry.manifest, entry.format, entry.private]),
			[[`@lushly-dev/${id}`, manifestPath, 'npm', true]]
		);
		assert.equal(JSON.parse(read(manifestPath)).private, true);
		assert.ok(!discoverDistributions(repoRoot, inventory).some((entry) => entry.unit === unit.id));
		assert.throws(
			() => assertAdmission({ root: repoRoot, inventory, unit: unit.id, route: 'npm-main' }),
			/not admitted/
		);
		assert.doesNotMatch(read('.github/workflows/loam.yml'), new RegExp(`${id}|plugins/${plugin}/`));
		assert.ok(read('.github/workflows/loam-plugins.yml').includes(`--package @lushly-dev/${id}`));
	});
}

test("Umbel's test identity provider is a private, route-less, test-only unit", async () => {
	const { assertAdmission, discoverDistributions, loadInventory } = await import(
		'./release/control.mjs'
	);
	const inventory = loadInventory(repoRoot);
	const unit = inventory.units.find((entry) => entry.id === 'umbel-testkit-idp');
	assert.equal(unit.state, 'quarantined');
	assert.deepEqual(unit.routes, []);
	assert.deepEqual(
		unit.distributions.map((entry) => [entry.name, entry.manifest, entry.format, entry.private]),
		[['umbel-testkit-idp', 'endpoints/umbel/testkit-idp/Cargo.toml', 'rust', true]]
	);
	assert.ok(!discoverDistributions(repoRoot, inventory).some((entry) => entry.unit === unit.id));
	for (const route of ['crates-tag', 'npm-main'])
		assert.throws(
			() => assertAdmission({ root: repoRoot, inventory, unit: unit.id, route }),
			/not admitted|route/,
			route
		);
	const manifest = read('endpoints/umbel/testkit-idp/Cargo.toml');
	assert.match(manifest, /^publish = false$/m);
	assert.doesNotMatch(manifest, /^\[\[bin\]\]/m);
	// Phase 5 specification, section 1: the host names it only as a dev-dependency
	// (`tests/no_auth_server.rs` checks every workspace crate through `cargo metadata`).
	const sections = read('endpoints/umbel/Cargo.toml').split(/\n(?=\[)/);
	const linked = sections.filter((section) =>
		/^\[(dependencies|build-dependencies|target\.[^\]]+\.(dependencies|build-dependencies))(\.[^\]]+)?\]/.test(
			section
		)
	);
	assert.ok(linked.some((section) => section.startsWith('[dependencies]')));
	for (const section of linked) assert.doesNotMatch(section, /testkit-idp/);
});

test("Umbel's PostgreSQL and SoftHSM test kit is a private, route-less, test-only unit", async () => {
	const { assertAdmission, discoverDistributions, loadInventory } = await import(
		'./release/control.mjs'
	);
	const inventory = loadInventory(repoRoot);
	const unit = inventory.units.find((entry) => entry.id === 'umbel-testkit-pg');
	assert.equal(unit.state, 'quarantined');
	assert.deepEqual(unit.routes, []);
	assert.deepEqual(
		unit.distributions.map((entry) => [entry.name, entry.manifest, entry.format, entry.private]),
		[['umbel-testkit-pg', 'endpoints/umbel/testkit-pg/Cargo.toml', 'rust', true]]
	);
	assert.ok(!discoverDistributions(repoRoot, inventory).some((entry) => entry.unit === unit.id));
	for (const route of ['crates-tag', 'npm-main'])
		assert.throws(
			() => assertAdmission({ root: repoRoot, inventory, unit: unit.id, route }),
			/not admitted|route/,
			route
		);
	const manifest = read('endpoints/umbel/testkit-pg/Cargo.toml');
	assert.match(manifest, /^publish = false$/m);
	assert.doesNotMatch(manifest, /^\[\[bin\]\]/m);
	// Phase 6 specification, section 1 (D147): never linked into the host or any shipped crate.
	const sections = read('endpoints/umbel/Cargo.toml').split(/\n(?=\[)/);
	const linked = sections.filter((section) =>
		/^\[(dependencies|build-dependencies|target\.[^\]]+\.(dependencies|build-dependencies))(\.[^\]]+)?\]/.test(
			section
		)
	);
	assert.ok(linked.some((section) => section.startsWith('[dependencies]')));
	for (const section of linked) assert.doesNotMatch(section, /testkit-pg/);
});

test('every published package type-checks its tests', () => {
	const packages = publishedPackageDirectories();
	assert.ok(packages.includes('packages/core'), 'expected to find the published packages');

	for (const directory of packages) {
		const manifest = JSON.parse(read(`${directory}/package.json`));
		assert.equal(
			manifest.scripts?.typecheck,
			'tsc -p tsconfig.typecheck.json',
			`${directory} needs a test-inclusive typecheck script`
		);

		const config = JSON.parse(read(`${directory}/tsconfig.typecheck.json`));
		assert.equal(config.extends, './tsconfig.json', `${directory}/tsconfig.typecheck.json`);
		assert.equal(config.compilerOptions?.noEmit, true, `${directory}/tsconfig.typecheck.json`);
		for (const pattern of config.exclude ?? []) {
			assert.doesNotMatch(pattern, /test/, `${directory}/tsconfig.typecheck.json excludes tests`);
		}

		const roots = (config.include ?? [])
			.filter((pattern) => pattern.endsWith('/**/*'))
			.map((pattern) => pattern.slice(0, -'**/*'.length));
		for (const file of testFiles(directory)) {
			assert.ok(
				roots.some((root) => file.startsWith(root)),
				`${directory}/${file} is outside tsconfig.typecheck.json's include`
			);
		}
	}
});

test('every published package enforces coverage floors, in one place', () => {
	// A floor lives either in the package's Vitest thresholds or in a coverage-ratchets group
	// (scripts/check-coverage-ratchets.mjs), never both: two places for one floor drift apart.
	const ratchets = JSON.parse(read('scripts/policy/coverage-ratchets.json'));
	for (const directory of publishedPackageDirectories()) {
		const configPath = `${directory}/vitest.config.ts`;
		assert.ok(existsSync(join(repoRoot, configPath)), `${directory} needs a vitest.config.ts`);
		const config = read(configPath);

		assert.doesNotMatch(config, /globals:\s*true/, `${configPath} must use explicit imports`);
		assert.match(config, /include:\s*\[\s*'src\/\*\*\/\*\.ts'\s*\]/, `${configPath} coverage`);
		const thresholds = config.match(/thresholds:\s*\{([^}]*)\}/)?.[1];
		const unit = ratchets.units.find((candidate) => candidate.path === directory);
		assert.ok(
			Boolean(thresholds) !== Boolean(unit),
			`${directory} needs coverage floors in exactly one of ${configPath} (thresholds) and scripts/policy/coverage-ratchets.json`
		);
		for (const metric of ['statements', 'branches', 'functions', 'lines']) {
			if (thresholds)
				assert.match(thresholds, new RegExp(`${metric}:\\s*[1-9]\\d*`), `${configPath} ${metric}`);
			else
				for (const group of unit.groups)
					assert.ok(
						group.floors[metric] >= 1,
						`${directory}:${group.name} needs a ${metric} floor`
					);
		}
		// The ratchet reads Vitest's `json` reporter (coverage-final.json).
		if (unit)
			assert.match(config, /reporter:\s*\[[^\]]*'json'/, `${configPath} needs the json reporter`);
	}
});

test('public TypeScript example commands explicitly opt in to MCP', () => {
	const commandDirectories = [
		'packages/examples/todo/backends/typescript/src/commands',
		'packages/examples/chat/src/commands',
	];

	for (const directory of commandDirectories) {
		for (const entry of readdirSync(new URL(`../${directory}/`, import.meta.url))) {
			if (!entry.endsWith('.ts') || entry === 'index.ts' || entry.endsWith('.test.ts')) continue;
			const source = read(`${directory}/${entry}`);
			if (!source.includes('defineCommand')) continue;
			assert.match(source, /expose:\s*\{\s*mcp:\s*true\s*\}/, `${directory}/${entry}`);
		}
	}
});

test('Todo scripts and copied command examples reference real entry points', () => {
	const manifest = JSON.parse(read('packages/examples/todo/package.json'));
	const readme = read('packages/examples/todo/README.md');
	const pythonReadme = read('packages/examples/todo/backends/python/README.md');

	assert.match(
		manifest.scripts['test:conformance:ts'],
		/pnpm --dir backends\/typescript build && tsx dx\/run-conformance\.ts --backend ts/
	);
	assert.match(manifest.scripts['test:conformance:py'], /--backend py/);
	assert.match(manifest.scripts['dev:py'], /uv run --project backends\/python todo-server/);
	assert.equal(manifest.scripts['dev:desktop'], undefined);
	assert.equal(manifest.scripts['build:desktop'], undefined);
	assert.doesNotMatch(readme, /dx\/run-conformance\.ts (ts|py)|afd batch 'todo-/);
	assert.doesNotMatch(pythonReadme, /requirements\.txt|python server\.py/);
});

test('auth built package keeps the core entrypoint free of optional peers', () => {
	const authManifest = JSON.parse(read('packages/auth/package.json'));
	for (const peer of Object.keys(authManifest.peerDependencies)) {
		assert.equal(
			authManifest.peerDependenciesMeta?.[peer]?.optional,
			true,
			`${peer} must remain an optional peer dependency`
		);
	}

	ensureBuilt('packages/core', ['index.js']);
	ensureBuilt('packages/auth', ['index.js', 'react.js', 'commands.js', 'testing/index.js']);

	const consumerRoot = mkdtempSync(join(tmpdir(), 'afd-auth-core-consumer-'));
	try {
		copyBuiltPackage('packages/core', consumerRoot);
		copyBuiltPackage('packages/auth', consumerRoot);
		runConsumer(
			consumerRoot,
			`import assert from 'node:assert/strict';

const auth = await import('@lushly-dev/afd-auth');
assert.equal(typeof auth.MockAuthAdapter, 'function');
assert.equal(typeof auth.BetterAuthAdapter, 'function');
assert.equal(typeof auth.createAuthMiddleware, 'function');
assert.equal(typeof auth.SessionSync, 'function');
assert.equal(auth.createAuthCommands, undefined);
assert.equal(auth.useConvexAuthAdapter, undefined);

const testing = await import('@lushly-dev/afd-auth/testing');
assert.equal(typeof testing.allocateLoopbackPort, 'function');
assert.equal(typeof testing.startManagedTestHost, 'function');
assert.equal(typeof testing.runTestHostChild, 'function');
`
		);
	} finally {
		rmSync(consumerRoot, { recursive: true, force: true });
	}
});

test('auth integration subpaths resolve when their peers are installed', () => {
	ensureBuilt('packages/core', ['index.js']);
	ensureBuilt('packages/server', ['index.js', 'define.js']);
	ensureBuilt('packages/auth', ['index.js', 'react.js', 'commands.js']);

	const consumerRoot = mkdtempSync(join(tmpdir(), 'afd-auth-integration-consumer-'));
	try {
		copyBuiltPackage('packages/core', consumerRoot);
		copyBuiltPackage('packages/auth', consumerRoot);
		linkPeer(consumerRoot, '@lushly-dev/afd-server', join(repoRoot, 'packages/server'));
		linkPeer(consumerRoot, 'react', join(repoRoot, 'packages/auth/node_modules/react'));
		linkPeer(consumerRoot, 'zod', join(repoRoot, 'packages/auth/node_modules/zod'));
		runConsumer(
			consumerRoot,
			`import assert from 'node:assert/strict';
import { MockAuthAdapter } from '@lushly-dev/afd-auth';

const react = await import('@lushly-dev/afd-auth/react');
assert.equal(typeof react.createAuthHooks, 'function');
assert.equal(typeof react.useConvexAuthAdapter, 'function');
const hooks = react.createAuthHooks(new MockAuthAdapter());
assert.equal(typeof hooks.useSession, 'function');

const commands = await import('@lushly-dev/afd-auth/commands');
assert.equal(typeof commands.createAuthCommands, 'function');
assert.deepEqual(
	commands.createAuthCommands(new MockAuthAdapter()).map((command) => command.name),
	['auth-sign-in', 'auth-sign-out', 'auth-session-get'],
);
`
		);
	} finally {
		rmSync(consumerRoot, { recursive: true, force: true });
	}
});

/**
 * Find C++ files that test AFD_HAS_EXCEPTIONS without first including detail/exceptions.hpp,
 * or that test it with #ifdef/#ifndef (which is always wrong because exceptions.hpp defines it
 * to 0 or 1). An undefined macro in `#if AFD_HAS_EXCEPTIONS` evaluates to 0 and silently drops
 * tests or exception guards in every build (#3237).
 */
function findUnguardedCppExceptionMacros(entries) {
	const violations = [];
	let checked = 0;
	for (const { path, content } of entries) {
		if (path === 'packages/cpp/src/detail/exceptions.hpp') continue;
		const lines = content.split(/\r?\n/);
		let includeLine = -1;
		let firstUseLine = -1;
		for (let i = 0; i < lines.length; i += 1) {
			const line = lines[i];
			if (includeLine < 0 && /^\s*#\s*include\s+["<]detail\/exceptions\.hpp[">]/.test(line)) {
				includeLine = i + 1;
			}
			if (
				/^\s*#\s*(?:ifdef|ifndef)\s+AFD_HAS_EXCEPTIONS\b/.test(line) ||
				/^\s*#\s*(?:if|elif)\b.*\bdefined\s*(?:\(\s*AFD_HAS_EXCEPTIONS\s*\)|AFD_HAS_EXCEPTIONS\b)/.test(
					line
				)
			) {
				violations.push(
					`${path}:${i + 1}: use #if AFD_HAS_EXCEPTIONS with #include "detail/exceptions.hpp", not #ifdef/#ifndef/defined()`
				);
				if (firstUseLine < 0) firstUseLine = i + 1;
				continue;
			}
			if (/^\s*#\s*(?:if|elif)\b.*\bAFD_HAS_EXCEPTIONS\b/.test(line)) {
				if (firstUseLine < 0) firstUseLine = i + 1;
			}
		}
		if (firstUseLine > 0) {
			checked += 1;
			if (includeLine < 0 || includeLine > firstUseLine) {
				violations.push(
					`${path}:${firstUseLine}: uses AFD_HAS_EXCEPTIONS without a preceding #include "detail/exceptions.hpp"`
				);
			}
		}
	}
	return { checked, violations };
}

test('C++ files using AFD_HAS_EXCEPTIONS include detail/exceptions.hpp first (#3237)', () => {
	// Verify the check itself against violating, passing, and no-op synthetic inputs.
	const synthetic = findUnguardedCppExceptionMacros([
		{ path: 'missing.cpp', content: '#if AFD_HAS_EXCEPTIONS\nint x;\n#endif\n' },
		{
			path: 'late.cpp',
			content: '#if AFD_HAS_EXCEPTIONS\n#endif\n#include "detail/exceptions.hpp"\n',
		},
		{
			path: 'ifdef.cpp',
			content: '#include "detail/exceptions.hpp"\n#ifdef AFD_HAS_EXCEPTIONS\n#endif\n',
		},
		{
			path: 'defined.cpp',
			content: '#include "detail/exceptions.hpp"\n#if defined(AFD_HAS_EXCEPTIONS)\n#endif\n',
		},
		{
			path: 'good.cpp',
			content: '#include "detail/exceptions.hpp"\n#if AFD_HAS_EXCEPTIONS\n#endif\n',
		},
		{ path: 'noop.cpp', content: 'int plain() { return 0; }\n' },
	]);
	assert.equal(synthetic.checked, 5);
	assert.equal(synthetic.violations.length, 4);
	assert.match(synthetic.violations[0], /missing\.cpp:1:/);
	assert.match(synthetic.violations[1], /late\.cpp:1:/);
	assert.match(synthetic.violations[2], /ifdef\.cpp:2:/);
	assert.match(synthetic.violations[3], /defined\.cpp:2:/);

	// Scan the real packages/cpp tree (stripped GIT_* env so direct runs inside git hooks stay pinned).
	const cleanEnv = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
	);
	const cppFiles = execFileSync(
		'git',
		['ls-files', '--cached', '--others', '--exclude-standard', '--', 'packages/cpp'],
		{
			cwd: repoRoot,
			env: cleanEnv,
			encoding: 'utf8',
		}
	)
		.split(/\r?\n/)
		.filter((file) => /\.(?:[ch](?:pp|xx)?|cc)$/.test(file) && existsSync(join(repoRoot, file)));
	const result = findUnguardedCppExceptionMacros(
		cppFiles.map((path) => ({ path, content: read(path) }))
	);
	assert.ok(result.checked > 0, 'expected C++ files using AFD_HAS_EXCEPTIONS');
	assert.deepEqual(result.violations, []);
});

// Run 47423749420 was cancelled by its 45-minute timeout while pushing tags, which left its claim
// pending with no evidence (#4161). The bound covers readback, a cancel still holds the claim and
// keeps the evidence, and the frozen rebuild never sees the tag credential.
test('npm publishing jobs outlast readback, hold on cancellation, and rebuild without credentials', async () => {
	const workflow = read('.github/workflows/release.yml');
	const release = workflow.slice(
		workflow.indexOf('\n  release:'),
		workflow.indexOf('\n  recover-preflight:')
	);
	const recover = workflow.slice(workflow.indexOf('\n  recover:'));
	const { discoverDistributions, loadInventory } = await import('./release/control.mjs');
	const { dependencyWaves, READBACK_DEADLINE_MS } = await import(
		'./release-operations/prerequisites.mjs'
	);
	const inventory = loadInventory(repoRoot);
	const admitted = new Set(
		inventory.units
			.filter((unit) => unit.state === 'admitted' && unit.protocol === 'npm-changesets')
			.map((unit) => unit.id)
	);
	const artifacts = discoverDistributions(repoRoot, inventory)
		.filter((entry) => entry.registry === 'npm' && admitted.has(entry.unit))
		.map((entry) => ({ ...entry, file: join(repoRoot, entry.manifest) }));
	assert.ok(artifacts.length > 0);
	// Every wave of uploads may wait the whole readback deadline; the gate, plan and a recovery's
	// second gate fit in the hour beyond that.
	const waves = dependencyWaves(repoRoot, artifacts, (file) =>
		JSON.parse(readFileSync(file, 'utf8'))
	).length;
	const readback = (waves * READBACK_DEADLINE_MS) / 60_000;
	for (const [name, job] of [
		['release', release],
		['recover', recover],
	]) {
		const minutes = Number(job.match(/^ {4}timeout-minutes: (\d+)$/m)?.[1]);
		assert.ok(minutes >= readback + 60, `${name}: ${minutes} minutes < ${readback} + 60`);
	}
	const step = (job, name) => {
		const start = job.indexOf(`- name: ${name}`);
		assert.ok(start >= 0, `missing step ${name}`);
		const end = job.indexOf('\n      - ', start + 1);
		return job.slice(start, end < 0 ? undefined : end);
	};
	// A cancelled run holds the claim it owns, read from GitHub, and keeps its evidence.
	const hold = step(release, 'Hold failed publication claim');
	assert.match(hold, /if: \$\{\{ \(failure\(\) \|\| cancelled\(\)\)/);
	assert.match(hold, /release-control\.mjs hold --receipt/);
	assert.match(hold, /release-claim\.mjs hold /);
	assert.doesNotMatch(hold, /steps\.claim\.outcome == 'success'/);
	const retain = step(release, 'Retain npm publication evidence');
	assert.match(retain, /if: \$\{\{ always\(\)/);
	const recoverHold = step(recover, 'Hold the recovery claim');
	assert.match(recoverHold, /if: \$\{\{ failure\(\) \|\| cancelled\(\) \}\}/);
	assert.match(recoverHold, /release-claim\.mjs hold /);
	// The evidence recovery reads a held run's claim from npm-claim-result.json in its bundle, so
	// each hold writes that file (the recovery's own catch may have written it first) and it is kept.
	assert.match(
		read('scripts/release-recover.mjs'),
		/json\(join\(priorRoot, 'npm-claim-result\.json'\)\)/
	);
	assert.match(
		hold,
		/release-claim\.mjs hold [^\n]*--output "\$RUNNER_TEMP\/npm-claim-result\.json"/
	);
	assert.match(retain, /\$\{\{ runner\.temp \}\}\/npm-claim-result\.json/);
	assert.match(recoverHold, /result="\$output\/npm-claim-result\.json"/);
	assert.match(recoverHold, /release-claim\.mjs hold [^\n]*--output "\$result"/);
	assert.match(
		step(recover, 'Retain recovery evidence'),
		/\$\{\{ runner\.temp \}\}\/npm-recovery\//
	);
	assert.match(step(recover, 'Retain recovery evidence'), /if: \$\{\{ always\(\) \}\}/);
	// The frozen install, gate and pack run in a job of their own with no credentials (#4731);
	// no job holding GH_TOKEN, TAG_TOKEN or OIDC shares a runner with code from the frozen source.
	const body = workflow.slice(workflow.indexOf('\njobs:\n'));
	const starts = [...body.matchAll(/^ {2}([a-z][a-z-]*):$/gm)];
	const jobs = Object.fromEntries(
		starts.map((match, index) => [match[1], body.slice(match.index, starts[index + 1]?.index)])
	);
	assert.ok(jobs['recover-preflight'] && jobs['recover-prepare'] && jobs.recover);
	const uncommented = (text) => text.replace(/^\s*#.*$/gm, '');
	const preflightJob = uncommented(jobs['recover-preflight']);
	const prepareJob = uncommented(jobs['recover-prepare']);
	assert.match(
		preflightJob,
		/if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main'/
	);
	assert.match(
		step(preflightJob, 'Inspect recovery approval'),
		/run: node scripts\/release-recover\.mjs preflight\n/
	);
	assert.doesNotMatch(
		preflightJob,
		/release-recover\.mjs prepare|id-token:|TAG_TOKEN|environment:/
	);
	assert.match(prepareJob, /needs: recover-preflight\n/);
	assert.match(prepareJob, /if: needs\.recover-preflight\.outputs\.stranded == 'true'\n/);
	assert.match(
		step(prepareJob, 'Prepare the frozen source'),
		/run: node scripts\/release-recover\.mjs prepare\n/
	);
	assert.match(
		step(prepareJob, 'Upload prepared stranded recovery'),
		/name: npm-recovery-prepared-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/
	);
	assert.doesNotMatch(
		prepareJob,
		/\bGH_TOKEN\b|\bTAG_TOKEN\b|\bGITHUB_TOKEN\b|secrets\.|id-token:|GIT_CONFIG|environment:/,
		'the frozen prepare job holds no credentials or secrets'
	);
	assert.match(
		prepareJob,
		/\n {4}permissions:\n {6}contents: read\n {4}outputs:/,
		'the frozen prepare job has only contents: read permission'
	);
	for (const [name, job] of Object.entries(jobs)) {
		const active = uncommented(job);
		if (/\bGH_TOKEN\b|\bTAG_TOKEN\b|id-token: write/.test(active))
			assert.doesNotMatch(
				active,
				/release-recover\.mjs prepare/,
				`${name}: a job holding GH_TOKEN, TAG_TOKEN or OIDC must not run frozen prepare`
			);
	}
	assert.match(recover, /needs: \[recover-preflight, recover-prepare\]\n/);
	assert.match(
		step(recover, 'Reconcile original artifacts and complete publication'),
		/export GIT_CONFIG_KEY_1=core\.hooksPath\n\s+export GIT_CONFIG_VALUE_1=\/dev\/null\n/
	);
	assert.match(
		step(recover, 'Reconcile original artifacts and complete publication'),
		/node scripts\/release-recover\.mjs\n/
	);
});

test('recover-prepare disables shared pnpm cache writes (#4731)', () => {
	const workflow = read('.github/workflows/release.yml').replace(/^\s*#.*$/gm, '');
	const prepareJob = workflow.slice(
		workflow.indexOf('\n  recover-prepare:'),
		workflow.indexOf('\n  recover:')
	);
	assert.doesNotMatch(
		prepareJob,
		/setup-node-pnpm|actions\/cache/,
		'the frozen prepare job uses neither setup-node-pnpm nor actions/cache'
	);
	assert.match(
		prepareJob,
		/actions\/setup-node@[\s\S]*?package-manager-cache: false/,
		'the frozen prepare job disables setup-node package-manager caching'
	);
});

test('recovery jobs pass artifact names via producer outputs across reruns (#4731)', () => {
	const workflow = read('.github/workflows/release.yml').replace(/^\s*#.*$/gm, '');
	const preflightJob = workflow.slice(
		workflow.indexOf('\n  recover-preflight:'),
		workflow.indexOf('\n  recover-prepare:')
	);
	const prepareJob = workflow.slice(
		workflow.indexOf('\n  recover-prepare:'),
		workflow.indexOf('\n  recover:')
	);
	const recoverJob = workflow.slice(workflow.indexOf('\n  recover:'));
	assert.match(
		preflightJob,
		/hosts_artifact: npm-recovery-specimen-hosts-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/
	);
	assert.match(prepareJob, /name: \$\{\{ needs\.recover-preflight\.outputs\.hosts_artifact \}\}/);
	assert.match(
		prepareJob,
		/prepared_artifact: npm-recovery-prepared-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/
	);
	assert.match(recoverJob, /name: \$\{\{ needs\.recover-prepare\.outputs\.prepared_artifact \}\}/);
});

test('recovery artifacts are retained for the 30-day approval window (#4731)', () => {
	const workflow = read('.github/workflows/release.yml').replace(/^\s*#.*$/gm, '');
	const preflightJob = workflow.slice(
		workflow.indexOf('\n  recover-preflight:'),
		workflow.indexOf('\n  recover-prepare:')
	);
	const prepareJob = workflow.slice(
		workflow.indexOf('\n  recover-prepare:'),
		workflow.indexOf('\n  recover:')
	);
	assert.match(preflightJob, /Upload stranded Specimen hosts[\s\S]*?retention-days: 30/);
	assert.match(prepareJob, /Upload prepared stranded recovery[\s\S]*?retention-days: 30/);
});

function workflowAndActionFilesExcluding(excludedWorkflow) {
	const files = [];
	for (const entry of readdirSync(join(repoRoot, '.github/workflows')).sort()) {
		if (!/\.ya?ml$/.test(entry) || entry === excludedWorkflow) continue;
		files.push(`.github/workflows/${entry}`);
	}
	const walk = (dir, relBase) => {
		for (const item of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, item.name);
			const rel = `${relBase}/${item.name}`;
			if (item.isDirectory()) walk(full, rel);
			else files.push(rel);
		}
	};
	walk(join(repoRoot, '.github/actions'), '.github/actions');
	return files;
}

test('mcp-publisher is permitted only in publish-umbel.yml registry job (phase 7 section 4.1, D266)', () => {
	// GitHub OIDC grants io.github.lushly-dev/* to any workflow in the repository, so no other
	// workflow or composite action may invoke or reference mcp-publisher.
	for (const rel of workflowAndActionFilesExcluding('publish-umbel.yml')) {
		assert.doesNotMatch(
			read(rel),
			/mcp-publisher/,
			`${rel}: mcp-publisher is restricted exclusively to .github/workflows/publish-umbel.yml`
		);
	}

	// Inside publish-umbel.yml, mcp-publisher may appear only inside the `registry` job.
	const publish = read('.github/workflows/publish-umbel.yml');
	const registryStart = publish.indexOf('\n  registry:\n');
	assert.ok(registryStart >= 0, 'publish-umbel.yml must define the registry job');
	assert.doesNotMatch(
		publish.slice(0, registryStart),
		/mcp-publisher/,
		'publish-umbel.yml must reference mcp-publisher only inside the registry job'
	);
	assert.match(publish.slice(registryStart), /mcp-publisher/);
});

test('only release.yml refers to the release App credentials (#5622)', () => {
	// The release App holds Contents, Pull requests and Workflows write; restrict its credentials
	// exclusively to release.yml so no other workflow or composite action can request its token.
	const credential = /RELEASE_TAG_APP_(?:PRIVATE_KEY|CLIENT_ID)/i;
	for (const rel of workflowAndActionFilesExcluding('release.yml')) {
		assert.doesNotMatch(
			read(rel),
			credential,
			`${rel}: release App credentials are restricted exclusively to .github/workflows/release.yml`
		);
	}

	const release = read('.github/workflows/release.yml');
	assert.match(release, /secrets\.RELEASE_TAG_APP_PRIVATE_KEY/);
	assert.match(release, /vars\.RELEASE_TAG_APP_CLIENT_ID/);
});
