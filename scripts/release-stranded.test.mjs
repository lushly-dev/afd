import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPublishPlan, main as releaseControl, saveIntent } from './release-control.mjs';
import { notes } from './release-operations/publish.mjs';
import {
	holdReceipt,
	prePublicationEvidence,
	reconcilePublication,
} from './release-operations/recovery.mjs';
import { hash, run as runTool } from './release-operations/shared.mjs';
import * as strandedModule from './release-operations/stranded.mjs';

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const { packageManager: repoPackageManager } = JSON.parse(
	readFileSync(join(repository, 'package.json'), 'utf8')
);
const run = (root, command, args) =>
	execFileSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const names = ['@fixture/a', '@fixture/b'];
const version = '1.0.0-preview.1';
const sha512 = (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
const originalUrl = 'https://github.com/lushly-dev/afd/actions/runs/123/attempts/1';
const recoveryEnvironment = {
	GH_REPO: 'lushly-dev/afd',
	GITHUB_REPOSITORY: 'lushly-dev/afd',
	GITHUB_SERVER_URL: 'https://github.com',
	GITHUB_RUN_ID: '456',
	GITHUB_RUN_ATTEMPT: '1',
};

/** The registry after a publication of both names under `preview`, with `latest` on the placeholder. */
const published = () =>
	names.map((name) => ({
		registry: 'npm',
		name,
		versions: ['0.0.0-bootstrap.0', '1.0.0-preview.0', version],
		distTags: { bootstrap: '0.0.0-bootstrap.0', latest: '0.0.0-bootstrap.0', preview: version },
	}));
const planned = { distributions: names.map((name) => ({ name, version })), distTag: 'preview' };
const thirdParty = () => ({
	registry: 'npm',
	name: 'semver',
	versions: ['7.5.0', '7.6.0'],
	distTags: { latest: '7.6.0' },
});

test('pre-publication evidence removes exactly the planned versions and their own tag', () => {
	const evidence = [
		...published(),
		{ registry: 'npm', name: 'semver', versions: ['7.0.0'], distTags: { latest: '7.0.0' } },
	];
	const before = JSON.stringify(evidence);
	const derived = prePublicationEvidence(planned, evidence);
	assert.equal(JSON.stringify(evidence), before);
	assert.deepEqual(
		derived.map((entry) => entry.name),
		['@fixture/a', '@fixture/b', 'semver']
	);
	for (const entry of derived.slice(0, 2)) {
		assert.deepEqual(entry.versions, ['0.0.0-bootstrap.0', '1.0.0-preview.0']);
		assert.deepEqual(entry.distTags, {
			bootstrap: '0.0.0-bootstrap.0',
			latest: '0.0.0-bootstrap.0',
		});
	}
	assert.deepEqual(derived[2], evidence[2]);
	// The main route's own tag is `latest`, which the publication moved; it is removed the same way.
	const stable = [
		{
			registry: 'npm',
			name: '@fixture/a',
			versions: ['0.9.0', '1.0.0'],
			distTags: { latest: '1.0.0', next: '0.9.0' },
		},
	];
	assert.deepEqual(
		prePublicationEvidence(
			{ distributions: [{ name: '@fixture/a', version: '1.0.0' }], distTag: 'latest' },
			stable
		)[0],
		{ registry: 'npm', name: '@fixture/a', versions: ['0.9.0'], distTags: { next: '0.9.0' } }
	);
});

test('pre-publication evidence refuses a registry the publication alone cannot explain', () => {
	const altered = (change) => {
		const evidence = published();
		change(evidence[0]);
		return evidence;
	};
	for (const [label, evidence] of [
		['latest moved to the planned version', altered((e) => (e.distTags.latest = version))],
		['planned tag elsewhere', altered((e) => (e.distTags.preview = '1.0.0-preview.0'))],
		['another tag on the planned version', altered((e) => (e.distTags.beta = version))],
		['planned version missing', altered((e) => (e.versions = e.versions.slice(0, 2)))],
		['planned version repeated', altered((e) => e.versions.push(version))],
		['a later version', altered((e) => e.versions.push('1.0.0-preview.2'))],
		['a tag on an unlisted version', altered((e) => (e.distTags.bootstrap = '0.0.0-gone.0'))],
		['a name missing', published().slice(1)],
		['a repeated name', [...published(), published()[0]]],
		['an invalid version', altered((e) => e.versions.unshift('not-a-version'))],
	])
		assert.throws(
			() => prePublicationEvidence(planned, evidence),
			/Registry evidence|registry outcome/,
			label
		);
});

function fixture(t) {
	const base = mkdtempSync(join(tmpdir(), 'afd-stranded-test-')),
		root = join(base, 'repo');
	mkdirSync(root);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const write = (file, value) => {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
	};
	write('package.json', { name: 'fixture', private: true, packageManager: repoPackageManager });
	write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
	for (const name of ['a', 'b']) {
		write(`packages/${name}/package.json`, {
			name: `@fixture/${name}`,
			version,
			files: ['index.js'],
			// A third-party name the plan reads but does not publish.
			...(name === 'a' ? { dependencies: { semver: '^7.0.0' } } : {}),
		});
		write(`packages/${name}/index.js`, `export const ${name} = true;\n`);
		write(`packages/${name}/CHANGELOG.md`, `# fixture\n\n## ${version}\n\nNotes for ${name}\n`);
	}
	write('.changeset/config.json', {});
	write('scripts/release/inventory.json', {
		schemaVersion: 1,
		roots: ['packages'],
		units: [
			{
				id: 'fixture-npm',
				family: 'fixture',
				protocol: 'npm-changesets',
				sourceRevision: 'fixture',
				authority: 'github: lushly-dev/afd',
				state: 'admitted',
				routes: ['npm-prerelease'],
				distTag: 'preview',
				gates: ['fixture'],
				fixed: true,
				distributions: names.map((name) => ({
					name,
					registry: 'npm',
					manifest: `packages/${name.split('/')[1]}/package.json`,
					format: 'npm',
					initialVersion: '1.0.0-preview',
				})),
			},
		],
	});
	run(root, 'git', ['init', '-b', 'main']);
	run(root, 'git', ['config', 'user.name', 'Fixture']);
	run(root, 'git', ['config', 'user.email', 'fixture@example.invalid']);
	run(root, 'git', ['add', '.']);
	run(root, 'git', ['commit', '-m', 'fixture']);
	run(root, 'git', ['remote', 'add', 'origin', 'https://github.com/lushly-dev/afd.git']);
	saveIntent(root, ['fixture-npm']);
	run(root, 'git', ['add', '.']);
	run(root, 'git', ['commit', '-m', 'reviewed release intent']);
	const head = run(root, 'git', ['rev-parse', 'HEAD']).trim();
	const intentDigest = hash(readFileSync(join(root, '.release/npm-intent.json')));
	// What the cancelled run uploaded: the same source packed once before.
	const original = createPublishPlan({
		root,
		registryEvidence: [...published(), thirdParty()],
		artifactsDirectory: join(base, 'original'),
	});
	const registryBytes = new Map(
		original.artifacts.map((artifact) => [artifact.name, readFileSync(artifact.file)])
	);
	// The cancelled run tagged each version locally before its job timed out.
	for (const name of names) run(root, 'git', ['tag', '-a', `${name}@${version}`, '-m', name]);
	const output = join(base, 'npm-recovery');
	mkdirSync(output);
	const state = {
		statuses: [
			{
				id: 500,
				context: `release/npm/${intentDigest}`,
				state: 'pending',
				target_url: originalUrl,
			},
		],
		evidence: [...published(), thirdParty()],
		registryReads: 0,
		effects: [],
		remote: new Map(names.map((name) => [`${name}@${version}`, head])),
		releases: new Map(),
		published: [],
	};
	for (const name of names)
		state.releases.set(`${name}@${version}`, {
			tag_name: `${name}@${version}`,
			body: `${version}\n\nNotes for ${name.split('/')[1]}`,
			draft: false,
			prerelease: true,
		});
	const api = ({ body }) => {
		if (body) {
			const item = {
				id: Math.max(...state.statuses.map((entry) => entry.id)) + 1,
				context: body.context,
				state: body.state,
				target_url: body.target_url,
			};
			state.statuses.unshift(item);
			state.effects.push(['status', body.state, body.description]);
			return item;
		}
		return state.statuses;
	};
	const registry = (name) => {
		state.registryReads++;
		const entry = state.evidence.find((item) => item.name === name);
		return structuredClone(entry ?? { registry: 'npm', name, versions: [], distTags: {} });
	};
	const readback = (artifact) => {
		const bytes = registryBytes.get(artifact.name);
		return {
			name: artifact.name,
			version: artifact.version,
			method: 'registry-tarball',
			sha256: hash(bytes),
			bytes: bytes.length,
			url: `https://registry.npmjs.org/${artifact.name}/-/${artifact.filename}`,
			integrity: sha512(bytes),
		};
	};
	const command = (program, args, directory) => {
		if (program === 'git' && args[0] === 'ls-remote')
			// One batched read names each tag and its peeled form; answer only the plain names.
			return args
				.slice(3)
				.filter((ref) => !ref.endsWith('^{}'))
				.map((ref) => {
					const tag = ref.replace(/^refs\/tags\//, '');
					return state.remote.has(tag) ? `${state.remote.get(tag)}\t${ref}\n` : '';
				})
				.join('');
		if (program === 'git' && args[0] === 'push') {
			state.effects.push(['push', ...args.slice(2)]);
			for (const ref of args.slice(2))
				state.remote.set(ref.split(':')[0].replace(/^refs\/tags\//, ''), head);
			return '';
		}
		if (program === 'gh' && args[0] === 'api') {
			const release = state.releases.get(decodeURIComponent(args[1].split('/').at(-1)));
			if (release) return JSON.stringify(release);
			const error = new Error('not found');
			error.stderr = 'gh: Not Found (HTTP 404)';
			throw error;
		}
		if (program === 'gh' && args[0] === 'release') {
			const noteFile = args[args.indexOf('--notes-file') + 1];
			state.effects.push(['release', args[2]]);
			state.releases.set(args[2], {
				tag_name: args[2],
				body: readFileSync(noteFile, 'utf8'),
				draft: false,
				prerelease: args.includes('--prerelease'),
			});
			return '';
		}
		return run(directory, program, args);
	};
	const approval = {
		schemaVersion: 1,
		mode: 'stranded-pending',
		runId: '123',
		attempt: '1',
		sourceRevision: head,
		intentDigest,
		pendingStatusId: 500,
	};
	let attempt = 0;
	// What the workflow's record step leaves the finish step, taken before anything is prepared.
	const gitConfiguration = strandedModule.gitConfiguration(root);
	const recover = (overrides = {}) =>
		strandedModule.recoverStranded({
			root,
			frozen: root,
			approval,
			output,
			artifactsDirectory: join(base, `repacked-${++attempt}`),
			registry,
			readback,
			command,
			gitConfiguration,
			claim: { api, environment: recoveryEnvironment, wait: () => {} },
			...overrides,
		});
	const plan = (overrides = {}) =>
		strandedModule.planStranded({
			frozen: root,
			approval,
			output,
			artifactsDirectory: join(base, `repacked-${++attempt}`),
			registry,
			...overrides,
		});
	const finish = (planned, overrides = {}) =>
		strandedModule.finishStranded({
			root,
			frozen: root,
			approval,
			output,
			plan: planned,
			registry,
			readback,
			command,
			gitConfiguration,
			claim: { api, environment: recoveryEnvironment, wait: () => {} },
			...overrides,
		});
	return {
		root,
		base,
		head,
		output,
		state,
		approval,
		registryBytes,
		recover,
		plan,
		finish,
		write,
		original,
		registry,
		readback,
		api,
	};
}
const saved = (f, name) => JSON.parse(readFileSync(join(f.output, name), 'utf8'));

test('a stranded claim completes from a repack whose every registry tarball matches', (t) => {
	const f = fixture(t);
	const result = f.recover();
	assert.equal(result.claim.state, 'succeeded');
	assert.deepEqual(
		f.state.statuses.map(({ id, state }) => [id, state]),
		[
			[502, 'success'],
			[501, 'pending'],
			[500, 'pending'],
		]
	);
	assert.match(f.state.statuses[1].target_url, /\/runs\/456\/attempts\/1$/);
	// Existing tags and releases are adopted: nothing is pushed or created, nothing uploaded.
	assert.deepEqual(
		f.state.effects.map(([kind, state]) => [kind, state]),
		[
			['status', 'pending'],
			['status', 'success'],
		]
	);
	const plan = saved(f, 'npm-plan.json');
	assert.equal(plan.sourceRevision, f.head);
	assert.equal(plan.distTag, 'preview');
	for (const artifact of plan.artifacts)
		assert.equal(hash(readFileSync(artifact.file)), hash(f.registryBytes.get(artifact.name)));
	for (const entry of plan.core.registryEvidence) {
		assert.equal(entry.versions.includes(version), false);
		assert.equal('preview' in entry.distTags, false);
	}
	const receipt = saved(f, 'npm-publication.json');
	assert.equal(receipt.state, 'complete');
	assert.equal(receipt.finalization.state, 'complete');
	assert.deepEqual(receipt.recovery, {
		mode: 'stranded-pending',
		plan: 'repacked',
		originalRunId: '123',
		originalAttempt: '1',
		pendingStatusId: 500,
		sourceRevision: f.head,
	});
	assert.deepEqual(
		receipt.publishedPackages.map((entry) => [entry.tag, entry.publication]),
		names.map((name) => [`${name}@${version}`, 'previously-published'])
	);
	assert.equal(saved(f, 'npm-claim.json').recoveredFrom.statusId, 500);
	assert.equal(saved(f, 'npm-claim-result.json').state, 'succeeded');
});

test('finalization pushes only the missing tag and creates only the missing release', (t) => {
	const f = fixture(t);
	f.state.remote.delete(`@fixture/b@${version}`);
	f.state.releases.delete(`@fixture/b@${version}`);
	f.recover();
	assert.deepEqual(
		f.state.effects.filter(([kind]) => kind !== 'status'),
		[
			['push', `refs/tags/@fixture/b@${version}:refs/tags/@fixture/b@${version}`],
			['release', `@fixture/b@${version}`],
		]
	);
	assert.equal(f.state.releases.get(`@fixture/b@${version}`).prerelease, true);
	assert.equal(f.state.statuses[0].state, 'success');
});

test('a repack that differs from the registry holds before the stranded claim is adopted', (t) => {
	const f = fixture(t);
	f.registryBytes.set('@fixture/b', Buffer.from('bytes npm holds that this source does not pack'));
	assert.throws(() => f.recover(), /readback is missing or uncertain: @fixture\/b/);
	assert.deepEqual(
		f.state.statuses.map(({ id, state }) => [id, state]),
		[[500, 'pending']]
	);
	assert.deepEqual(f.state.effects, []);
	// The repacked plan is kept for the operator; no claim was taken, so none is held.
	assert.equal(existsSync(join(f.output, 'npm-plan.json')), true);
	assert.equal(existsSync(join(f.output, 'npm-claim.json')), false);
	// The same approval runs again once the cause is understood.
	f.registryBytes.delete('@fixture/b');
});

test('latest moved holds the recovery, whether before the plan or during verification', (t) => {
	const f = fixture(t);
	f.state.evidence[0].distTags.latest = version;
	assert.throws(() => f.recover(), /Registry evidence/);
	assert.equal(existsSync(join(f.output, 'npm-plan.json')), false);
	f.state.evidence = [...published(), thirdParty()];
	const reads = names.length + 1;
	const registry = (name) => {
		f.state.registryReads++;
		const entry = structuredClone(f.state.evidence.find((item) => item.name === name));
		// Planning reads each name once; from verification on, `latest` has moved.
		if (f.state.registryReads > reads) entry.distTags.latest = '1.0.0-preview.0';
		return entry;
	};
	f.state.registryReads = 0;
	assert.throws(() => f.recover({ registry }), /Registry evidence/);
	assert.deepEqual(
		f.state.statuses.map(({ id, state }) => [id, state]),
		[[500, 'pending']]
	);
	assert.deepEqual(f.state.effects, []);
});

test('the run must leave the claim exactly as approved', (t) => {
	const f = fixture(t);
	for (const approval of [
		{ ...f.approval, pendingStatusId: 501 },
		{ ...f.approval, runId: '124' },
		{ ...f.approval, attempt: '2' },
		{ ...f.approval, intentDigest: 'f'.repeat(64) },
		{ ...f.approval, sourceRevision: 'f'.repeat(40) },
	])
		assert.throws(() => f.recover({ approval }), /stranded claim|intent|revision/);
	assert.deepEqual(f.state.effects, []);
});

test('a release that differs after adoption fails the adopted claim and holds the receipt', (t) => {
	const f = fixture(t);
	f.state.releases.get(`@fixture/a@${version}`).body = 'Edited by hand';
	assert.throws(() => f.recover(), /Existing GitHub release differs/);
	assert.deepEqual(
		f.state.statuses.map(({ id, state }) => [id, state]),
		[
			[502, 'failure'],
			[501, 'pending'],
			[500, 'pending'],
		]
	);
	assert.match(f.state.statuses[0].target_url, /\/runs\/456\//);
	assert.equal(saved(f, 'npm-publication.json').finalization.state, 'held');
	assert.equal(saved(f, 'npm-claim-result.json').state, 'failure');
	assert.deepEqual(
		f.state.effects.filter(([kind]) => kind !== 'status'),
		[]
	);
});

// A `complete` whose POST landed before its readback gave up is never failed over: the catch holds
// as the workflow does, completing a finalized receipt instead (#4161 review).
test('a completion whose readback lags is never failed over', (t) => {
	const f = fixture(t);
	let hidden = 0;
	const api = (request) => {
		const result = f.api(request);
		if (request.body) {
			if (request.body.state === 'success' && !hidden) hidden = 7;
			return result;
		}
		if (hidden <= 0) return result;
		hidden--;
		return result.filter(({ state }) => state !== 'success');
	};
	assert.throws(
		() => f.recover({ claim: { api, environment: recoveryEnvironment, wait: () => {} } }),
		/durable claim readback differs/
	);
	assert.equal(f.state.statuses[0].state, 'success');
	assert.equal(
		f.state.statuses.some(({ state }) => state === 'failure'),
		false
	);
});
// `pnpm pack` runs the frozen source's own lifecycle scripts (#4161 review).
test('the repack runs with no credential in reach', (t) => {
	const f = fixture(t);
	const packs = [];
	const runner = (program, args, directory, options) => {
		if (program === 'pnpm' && ['pack', '--version'].includes(args[0])) packs.push(options.env);
		return runTool(program, args, directory, options);
	};
	const environment = {
		...process.env,
		GH_TOKEN: 'gh',
		GITHUB_TOKEN: 'github',
		ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc',
		ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.invalid',
		GIT_CONFIG_COUNT: '1',
		GIT_CONFIG_KEY_0: 'http.extraheader',
		GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic secret',
	};
	// The job's own environment holds them too, so nothing may fall back to process.env.
	const held = ['GH_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN'].map((name) => [
		name,
		process.env[name],
	]);
	t.after(() => {
		for (const [name, value] of held)
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
	});
	process.env.GH_TOKEN = 'gh';
	process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'oidc';
	f.plan({ environment, runner });
	// Every pack, and the `pnpm --version` the plan records as its toolchain.
	assert.equal(packs.length, names.length + 1);
	for (const env of packs) {
		for (const name of [
			'GH_TOKEN',
			'GITHUB_TOKEN',
			'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
			'ACTIONS_ID_TOKEN_REQUEST_URL',
			'GIT_CONFIG_COUNT',
			'GIT_CONFIG_KEY_0',
			'GIT_CONFIG_VALUE_0',
		])
			assert.equal(name in env, false, `${name} reaches pnpm`);
		assert.equal(env.PATH, process.env.PATH);
	}
});
test('a stranded recovery never uploads', (t) => {
	const f = fixture(t);
	// Readback of a version npm does not list is refused before any upload could be attempted.
	f.state.evidence[1].versions = f.state.evidence[1].versions.filter((entry) => entry !== version);
	f.state.evidence[1].distTags.preview = '1.0.0-preview.0';
	assert.throws(() => f.recover(), /Registry evidence/);
	assert.deepEqual(f.state.effects, []);
});

test('an interrupted run holds its receipt so the evidence recovery can read it', (t) => {
	const base = mkdtempSync(join(tmpdir(), 'afd-hold-receipt-'));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const file = join(base, 'npm-publication.json');
	const write = (receipt) => writeFileSync(file, `${JSON.stringify(receipt, null, '\t')}\n`);
	const read = () => JSON.parse(readFileSync(file, 'utf8'));
	assert.equal(holdReceipt(file, 'cancelled'), null);
	assert.equal(existsSync(file), false);
	for (const state of ['publishing', 'checking', 'published']) {
		write({ state, current: '@fixture/a', sourceRevision: 'a'.repeat(40) });
		holdReceipt(file, 'cancelled');
		assert.deepEqual(read(), {
			state: 'held',
			current: '@fixture/a',
			sourceRevision: 'a'.repeat(40),
			reason: 'cancelled',
		});
	}
	for (const finalization of [
		undefined,
		{ state: 'running', head: 'a'.repeat(40), hookHead: 'h' },
	]) {
		write({ state: 'complete', sourceRevision: 'a'.repeat(40), finalization });
		holdReceipt(file, 'cancelled');
		assert.deepEqual(read().finalization, {
			...finalization,
			state: 'held',
			head: 'a'.repeat(40),
			reason: 'cancelled',
		});
	}
	// An outcome already recorded is left exactly as it is.
	for (const receipt of [
		{ state: 'held', reason: 'upload failed' },
		{ state: 'complete', finalization: { state: 'held', reason: 'push failed' } },
		{ state: 'complete', finalization: { state: 'complete', tags: [] } },
		{ state: 'ready' },
	]) {
		write(receipt);
		const before = readFileSync(file, 'utf8');
		holdReceipt(file, 'cancelled');
		assert.equal(readFileSync(file, 'utf8'), before);
	}
	write({ state: 'publishing', current: '@fixture/a' });
	const output = join(base, 'hold.json');
	releaseControl(['hold', '--receipt', file, '--output', output]);
	assert.equal(read().state, 'held');
	assert.match(read().reason, /cancel/);
	assert.throws(() => releaseControl(['hold']), /hold requires --receipt/);
});

// The registry check compares only the names the plan publishes, whatever order npm lists tags in.
test('a third-party release or a reordered tag list does not hold the recovery', (t) => {
	const f = fixture(t);
	const reads = names.length + 1;
	f.state.registryReads = 0;
	const registry = (name) => {
		f.state.registryReads++;
		const entry = structuredClone(f.state.evidence.find((item) => item.name === name));
		if (f.state.registryReads > reads) {
			if (name === 'semver') {
				entry.versions.push('7.7.0');
				entry.distTags.latest = '7.7.0';
			} else entry.distTags = Object.fromEntries(Object.entries(entry.distTags).reverse());
		}
		return entry;
	};
	assert.equal(f.recover({ registry }).claim.state, 'succeeded');
});

test('every plan records the Node and pnpm it was packed with', (t) => {
	const f = fixture(t);
	assert.deepEqual(Object.keys(f.original.toolchain).sort(), ['node', 'pnpm']);
	assert.equal(f.original.toolchain.node, process.version);
	assert.match(f.original.toolchain.pnpm, /^\d+\.\d+\.\d+/);
	assert.deepEqual(f.plan().toolchain, f.original.toolchain);
});

test('the finish step re-verifies the persisted plan before it touches the claim', (t) => {
	const f = fixture(t);
	const plan = f.plan();
	const saved = JSON.parse(readFileSync(join(f.output, 'npm-plan.json'), 'utf8'));
	assert.deepEqual(saved, JSON.parse(JSON.stringify(plan)));
	for (const tampered of [
		{ ...saved, distTag: 'latest' },
		{ ...saved, sourceRevision: 'f'.repeat(40) },
		{ ...saved, intentDigest: 'f'.repeat(64) },
	])
		assert.throws(() => f.finish(tampered), /binding changed|recovery approval|differs/);
	assert.deepEqual(f.state.effects, []);
	assert.equal(f.finish(saved).claim.state, 'succeeded');
});

test('a failed stranded recovery is retried by naming its failed claim', (t) => {
	const f = fixture(t);
	f.state.releases.get(`@fixture/a@${version}`).body = 'Edited by hand';
	assert.throws(() => f.recover(), /Existing GitHub release differs/);
	assert.deepEqual(
		f.state.statuses.map(({ id, state }) => [id, state]),
		[
			[502, 'failure'],
			[501, 'pending'],
			[500, 'pending'],
		]
	);
	// The release is repaired by hand; the retry names the recovery that failed.
	f.state.releases.get(`@fixture/a@${version}`).body = `${version}\n\nNotes for a`;
	const retryEnvironment = { ...recoveryEnvironment, GITHUB_RUN_ID: '789' };
	const claim = { api: f.api, environment: retryEnvironment, wait: () => {} };
	// Without it, the approval still names the original pending status, which is no longer current.
	assert.throws(() => f.recover({ claim }), /exact stranded claim/);
	const approval = { ...f.approval, failure: { runId: '456', attempt: '1', statusId: 502 } };
	for (const failure of [
		{ ...approval.failure, statusId: 501 },
		{ ...approval.failure, runId: '455' },
	])
		assert.throws(
			() => f.recover({ claim, approval: { ...approval, failure } }),
			/exact stranded claim/
		);
	// A retry runs on a fresh runner, with its own output.
	const output = join(f.base, 'npm-recovery-retry');
	mkdirSync(output);
	const result = f.recover({ claim, approval, output });
	assert.equal(result.claim.state, 'succeeded');
	assert.equal(f.state.statuses[0].state, 'success');
	assert.match(f.state.statuses[1].target_url, /\/runs\/789\//);
	assert.deepEqual(result.receipt.recovery.failure, approval.failure);
});

const finalizedReceipt = (f) => ({
	binding: f.original.binding,
	intentDigest: f.original.intentDigest,
	sourceRevision: f.original.sourceRevision,
	state: 'complete',
	publishedPackages: f.original.artifacts.map((artifact) => ({
		name: artifact.name,
		version: artifact.version,
		tag: `${artifact.name}@${artifact.version}`,
		notes: notes(f.root, artifact),
	})),
});
test('a cancelled publication holds a receipt the evidence path reconciles', (t) => {
	const f = fixture(t);
	const file = join(f.base, 'cancelled-receipt.json');
	const reconcile = () =>
		reconcilePublication({
			root: f.root,
			plan: f.original,
			receipt: JSON.parse(readFileSync(file, 'utf8')),
			registry: f.registry,
			readback: f.readback,
		});
	// Cancelled mid-upload: the receipt stopped at `publishing`.
	writeFileSync(
		file,
		JSON.stringify({
			...finalizedReceipt(f),
			state: 'publishing',
			current: '@fixture/b',
			publishedPackages: [],
		})
	);
	assert.throws(reconcile, /exact held publication receipt/);
	holdReceipt(file, 'cancelled');
	assert.equal(reconcile().verified.length, 2);
	// Cancelled while pushing tags: the receipt is complete and its finalization unrecorded.
	writeFileSync(file, JSON.stringify(finalizedReceipt(f)));
	assert.throws(reconcile, /exact held publication receipt/);
	holdReceipt(file, 'cancelled');
	assert.equal(reconcile().finalizationOnly, true);
});
test('a finalized receipt under a failed claim recovers with finalization only', (t) => {
	const f = fixture(t);
	const receipt = {
		...finalizedReceipt(f),
		finalization: {
			state: 'complete',
			head: f.head,
			tags: names.map((name) => `${name}@${version}`),
		},
	};
	const result = reconcilePublication({
		root: f.root,
		plan: f.original,
		receipt,
		registry: f.registry,
		readback: f.readback,
	});
	assert.equal(result.finalizationOnly, true);
	assert.equal(result.verified.length, 2);
	assert.throws(
		() =>
			reconcilePublication({
				root: f.root,
				plan: f.original,
				receipt: { ...receipt, finalization: { ...receipt.finalization, head: 'f'.repeat(40) } },
				registry: f.registry,
				readback: f.readback,
			}),
		/complete original package and tag set/
	);
});

/** A frozen checkout as the prepare step finds it after `git worktree add`. */
function frozenFixture(t, { nvmrc = process.versions.node.split('.')[0], specimen = true } = {}) {
	const base = mkdtempSync(join(tmpdir(), 'afd-stranded-prepare-'));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const frozen = join(base, 'npm-recovery-source');
	const write = (file, value) => {
		mkdirSync(dirname(join(frozen, file)), { recursive: true });
		writeFileSync(join(frozen, file), typeof value === 'string' ? value : JSON.stringify(value));
	};
	write('.nvmrc', `${nvmrc}\n`);
	write('package.json', { packageManager: 'pnpm@12.22.0' });
	write('.release/npm-intent.json', {
		schemaVersion: 1,
		selectedUnits: [specimen ? 'specimen' : 'other'],
	});
	write('scripts/release/inventory.json', {
		schemaVersion: 1,
		roots: ['foundations'],
		units: [
			{
				id: 'specimen',
				family: 'specimen',
				protocol: 'npm-changesets',
				sourceRevision: 'fixture',
				authority: 'github: lushly-dev/afd',
				state: 'admitted',
				routes: ['npm-prerelease'],
				distTag: 'preview',
				gates: ['fixture'],
				distributions: [
					['@fixture/specimen', ''],
					['@fixture/specimen-host-linux-x64-gnu', 'packages/host-linux-x64-gnu/'],
					['@fixture/specimen-host-win32-x64', 'packages/host-win32-x64/'],
				].map(([name, path]) => ({
					name,
					registry: 'npm',
					manifest: `foundations/specimen/${path}package.json`,
					format: 'npm',
				})),
			},
		],
	});
	const calls = [];
	const environment = {
		PATH: process.env.PATH,
		GH_TOKEN: 'gh',
		GITHUB_TOKEN: 'github',
		TAG_TOKEN: 'tag',
		ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc',
		ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.invalid',
		GIT_CONFIG_COUNT: '1',
		GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
		GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic secret',
		GITHUB_ENV: '/runner/set_env',
		GITHUB_PATH: '/runner/add_path',
		GITHUB_OUTPUT: '/runner/set_output',
		GITHUB_STATE: '/runner/save_state',
		LEFTHOOK: '0',
	};
	const prepare = (overrides = {}) =>
		strandedModule.prepareFrozenSource({
			root: join(base, 'repo'),
			frozen,
			temporary: base,
			approval: { runId: '123', sourceRevision: 'a'.repeat(40) },
			environment,
			command: (program, args, directory, options) => {
				calls.push({ kind: 'run', program, args, directory, env: options?.env });
				return program === 'pnpm' ? '12.22.0\n' : '';
			},
			exec: (program, args, options) => {
				calls.push({
					kind: 'exec',
					program,
					args,
					directory: options.cwd,
					env: options.env,
					stdio: options.stdio,
				});
			},
			...overrides,
		});
	return { base, frozen, calls, prepare, environment };
}
test('the frozen rebuild runs as the release job did, with no credential in reach', (t) => {
	const f = frozenFixture(t);
	assert.throws(() => f.prepare(), /Missing prebuilt Specimen hosts from recovery preflight/);
	mkdirSync(join(f.base, 'specimen-hosts'), { recursive: true });
	f.calls.length = 0;
	const toolchain = f.prepare();
	assert.deepEqual(toolchain, { node: process.version, pnpm: '12.22.0' });
	const summary = f.calls.map(({ kind, program, args }) =>
		[kind, program === process.execPath ? 'node' : program, ...args.slice(0, 2)].join(' ')
	);
	assert.deepEqual(summary, [
		`run git worktree add`,
		'run pnpm --version',
		'exec pnpm install --frozen-lockfile',
		'exec pnpm check:all',
		'exec node tests/consumers/afd/verify-artifacts.mjs',
		'exec node foundations/specimen/host/stage.mjs linux-x64-gnu',
		'exec node foundations/specimen/host/stage.mjs win32-x64',
	]);
	assert.equal(
		f.calls.some(({ program }) => program === 'gh'),
		false,
		'the credential-free prepare job never calls gh'
	);
	assert.match(
		f.calls.at(-1).args.at(-1),
		/specimen-host-binary-win32-x64[\\/]specimen-host\.exe$/
	);
	for (const call of f.calls.filter(({ kind }) => kind === 'exec')) {
		assert.equal(call.directory, f.frozen);
		assert.equal(call.stdio, 'inherit');
		assert.equal(call.env.LEFTHOOK, '0');
		for (const name of [
			'GH_TOKEN',
			'GITHUB_TOKEN',
			'TAG_TOKEN',
			'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
			'ACTIONS_ID_TOKEN_REQUEST_URL',
			'GIT_CONFIG_COUNT',
			'GIT_CONFIG_KEY_0',
			'GIT_CONFIG_VALUE_0',
			// The files that set a later step's environment, PATH and outputs: the finish step's (#4611).
			'GITHUB_ENV',
			'GITHUB_PATH',
			'GITHUB_OUTPUT',
			'GITHUB_STATE',
		])
			assert.equal(name in call.env, false, `${name} reaches ${call.args.join(' ')}`);
	}
});
test('recovery preflight downloads Specimen hosts only when Specimen is selected (#4731)', (t) => {
	const f = frozenFixture(t);
	const calls = [];
	const downloaded = strandedModule.downloadStrandedSpecimenHosts({
		root: join(f.base, 'repo'),
		temporary: f.base,
		approval: { runId: '123', sourceRevision: 'a'.repeat(40) },
		environment: f.environment,
		command: (program, args, directory, options) => {
			calls.push({ program, args, directory, env: options?.env });
			if (program === 'git') return JSON.stringify({ selectedUnits: ['specimen'] });
			return '';
		},
	});
	assert.equal(downloaded, true);
	const download = calls.find(({ program }) => program === 'gh');
	assert.deepEqual(download.args, [
		'run',
		'download',
		'123',
		'--repo',
		'lushly-dev/afd',
		'--pattern',
		'specimen-host-binary-*',
		'--dir',
		join(f.base, 'specimen-hosts'),
	]);
	assert.equal(download.env.GH_TOKEN, 'gh');
	const skipped = strandedModule.downloadStrandedSpecimenHosts({
		root: join(f.base, 'repo'),
		temporary: f.base,
		approval: { runId: '123', sourceRevision: 'a'.repeat(40) },
		environment: f.environment,
		command: (program) => {
			if (program === 'gh') throw new Error('unexpected gh call');
			return JSON.stringify({ selectedUnits: ['afd-core'] });
		},
	});
	assert.equal(skipped, false);
});
test('the frozen rebuild refuses another Node or pnpm before installing', (t) => {
	for (const [options, command] of [
		[{ nvmrc: '1' }, undefined],
		[{}, () => '12.23.0\n'],
		[{ nvmrc: 'lts/*' }, undefined],
	]) {
		const f = frozenFixture(t, options);
		assert.throws(
			() =>
				f.prepare(command ? { command: (program) => (program === 'git' ? '' : command()) } : {}),
			/toolchain differs/
		);
		assert.equal(f.calls.filter(({ kind }) => kind === 'exec').length, 0);
	}
});
test('a release without Specimen downloads no hosts', (t) => {
	const f = frozenFixture(t, { specimen: false });
	f.prepare();
	assert.equal(
		f.calls.some(({ program }) => program === 'gh'),
		false
	);
	assert.equal(f.calls.filter(({ args }) => args[0]?.endsWith?.('stage.mjs')).length, 0);
});
test('only a tag push streams its output; every other finalization command is captured', () => {
	const calls = [];
	const command = strandedModule.finalizeCommand({
		exec: (...args) => {
			calls.push(['exec', ...args]);
			return null;
		},
		run: (...args) => {
			calls.push(['run', ...args]);
			return 'captured';
		},
	});
	assert.equal(command('git', ['push', 'origin', 'refs/tags/x:refs/tags/x'], '/checkout'), '');
	assert.equal(command('git', ['ls-remote', 'origin'], '/checkout', { timeout: 1 }), 'captured');
	assert.deepEqual(calls[0], [
		'exec',
		'git',
		['-c', 'core.hooksPath=/dev/null', 'push', '--no-verify', 'origin', 'refs/tags/x:refs/tags/x'],
		{ cwd: '/checkout', stdio: 'inherit', encoding: 'utf8' },
	]);
	// A tag read's timeout reaches the runner (#5467).
	assert.deepEqual(calls[1], ['run', 'git', ['ls-remote', 'origin'], '/checkout', { timeout: 1 }]);
});

test('a hook planted in the shared Git directory does not run during the tag push', (t) => {
	const base = mkdtempSync(join(tmpdir(), 'afd-stranded-hook-'));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const remote = join(base, 'remote.git');
	const checkout = join(base, 'checkout');
	run(base, 'git', ['init', '--quiet', '--bare', remote]);
	run(base, 'git', ['init', '--quiet', checkout]);
	run(checkout, 'git', [
		'-c',
		'user.name=t',
		'-c',
		'user.email=t@t',
		'commit',
		'--quiet',
		'--allow-empty',
		'-m',
		'x',
	]);
	run(checkout, 'git', ['tag', 'v1']);
	run(checkout, 'git', ['remote', 'add', 'origin', remote]);
	// As the frozen prepare could leave it: a pre-push hook in hooks/ and a hooksPath to another.
	const marker = join(base, 'hook-ran');
	const planted = join(base, 'planted-hooks');
	mkdirSync(planted);
	for (const directory of [join(checkout, '.git', 'hooks'), planted])
		writeFileSync(join(directory, 'pre-push'), `#!/bin/sh\necho ran >> '${marker}'\n`, {
			mode: 0o755,
		});
	strandedModule.finalizeCommand({
		exec: (program, args, options) => execFileSync(program, args, { ...options, stdio: 'ignore' }),
	})('git', ['push', 'origin', 'refs/tags/v1:refs/tags/v1'], checkout);
	run(checkout, 'git', ['config', 'core.hooksPath', planted]);
	run(checkout, 'git', ['tag', 'v2']);
	strandedModule.finalizeCommand({
		exec: (program, args, options) => execFileSync(program, args, { ...options, stdio: 'ignore' }),
	})('git', ['push', 'origin', 'refs/tags/v2:refs/tags/v2'], checkout);
	assert.equal(existsSync(marker), false, 'a planted pre-push hook ran');
	// The finish step's environment turns hooks off for its other git commands too: a local tag's
	// reference-transaction hook stays silent (release.yml's GIT_CONFIG_KEY_1).
	writeFileSync(join(planted, 'reference-transaction'), `#!/bin/sh\necho ran >> '${marker}'\n`, {
		mode: 0o755,
	});
	execFileSync('git', ['tag', '-a', '-m', 'v3', 'v3'], {
		cwd: checkout,
		env: {
			...process.env,
			GIT_CONFIG_COUNT: '1',
			GIT_CONFIG_KEY_0: 'core.hooksPath',
			GIT_CONFIG_VALUE_0: '/dev/null',
			GIT_COMMITTER_NAME: 't',
			GIT_COMMITTER_EMAIL: 't@t',
		},
		stdio: 'ignore',
	});
	assert.equal(existsSync(marker), false, 'a planted reference-transaction hook ran');
	assert.match(run(remote, 'git', ['tag', '--list']), /v1\nv2/);
});

test('git configuration written during the frozen prepare stops the finish before the claim', (t) => {
	for (const [key, value] of [
		['http.proxy', 'http://127.0.0.1:9'],
		['url.https://example.invalid/.insteadOf', 'https://github.com/'],
		['core.hooksPath', '/tmp/planted'],
	]) {
		const f = fixture(t);
		const planned = f.plan();
		run(f.root, 'git', ['config', key, value]);
		assert.throws(() => f.finish(planned), /Git configuration changed during the frozen prepare/);
		assert.deepEqual(f.state.effects, [], `${key} reached the claim`);
	}
});

test('the finish step refuses a malformed recorded git configuration digest', (t) => {
	const f = fixture(t);
	const planned = f.plan();
	assert.throws(
		() => f.finish(planned, { gitConfiguration: '' }),
		/No git configuration digest recorded/
	);
	assert.deepEqual(f.state.effects, []);
});

test('the finish step succeeds without gitConfiguration and refuses a forged plan channel (#4731)', (t) => {
	const f = fixture(t);
	const planned = f.plan();
	assert.throws(
		() => f.finish({ ...planned, distTag: 'canary' }, { gitConfiguration: undefined }),
		/Repacked plan channel differs from the frozen source inventory/
	);
	assert.throws(
		() =>
			f.finish(
				{ ...planned, route: planned.route === 'npm-main' ? 'npm-prerelease' : 'npm-main' },
				{ gitConfiguration: undefined }
			),
		/Repacked plan channel differs from the frozen source inventory/
	);
	assert.deepEqual(f.state.effects, []);
	const completed = f.finish(planned, { gitConfiguration: undefined });
	assert.equal(completed.claim.state, 'succeeded');
});

test('the recorded git configuration ignores entries the command line and environment set', (t) => {
	const f = fixture(t);
	const recorded = strandedModule.gitConfiguration(f.root);
	const withCredential = strandedModule.gitConfiguration(f.root, (program, args, directory) =>
		execFileSync(program, args, {
			cwd: directory,
			encoding: 'utf8',
			env: {
				...process.env,
				GIT_CONFIG_COUNT: '1',
				GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
				GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic x',
			},
		})
	);
	assert.equal(withCredential, recorded);
});

test('a frozen worktree pointed at another git directory stops the finish before the claim', (t) => {
	const f = fixture(t);
	const planned = f.plan();
	const frozen = join(f.base, 'frozen');
	run(f.root, 'git', ['worktree', 'add', '--quiet', '--detach', frozen, f.head]);
	const entry = run(frozen, 'git', ['rev-parse', '--absolute-git-dir']).trim();
	const common = run(f.root, 'git', [
		'rev-parse',
		'--path-format=absolute',
		'--git-common-dir',
	]).trim();
	// As the frozen prepare could rewrite its `.git` file: first to a git directory outside the
	// checkout's worktree entries that keeps the checkout's common directory, then to one with a
	// common directory of its own, whose configuration the checkout's digest never reads.
	const planted = join(f.base, 'planted');
	mkdirSync(planted);
	for (const name of ['HEAD', 'commondir', 'gitdir'])
		writeFileSync(join(planted, name), readFileSync(join(entry, name)));
	writeFileSync(join(planted, 'commondir'), `${common}\n`);
	const foreign = join(f.base, 'foreign.git');
	run(f.base, 'git', ['clone', '--quiet', '--bare', f.root, foreign]);
	run(foreign, 'git', ['config', 'gpg.program', '/tmp/planted-gpg']);
	const elsewhere = join(f.base, 'elsewhere');
	mkdirSync(elsewhere);
	writeFileSync(join(elsewhere, 'HEAD'), `${f.head}\n`);
	writeFileSync(join(elsewhere, 'commondir'), `${foreign}\n`);
	// Git for Windows marks a worktree's `.git` file hidden, and Windows refuses to truncate a hidden
	// file (EPERM), so each rewrite replaces it.
	const pointAt = (gitdir) => {
		rmSync(join(frozen, '.git'));
		writeFileSync(join(frozen, '.git'), `gitdir: ${gitdir}\n`);
	};
	for (const gitdir of [planted, elsewhere]) {
		pointAt(gitdir);
		assert.throws(
			() => f.finish(planned, { frozen }),
			/Frozen source's git directory is not the checkout's worktree entry/
		);
		assert.deepEqual(f.state.effects, [], `${gitdir} reached the claim`);
	}
	pointAt(entry);
	assert.doesNotThrow(() => strandedModule.assertFrozenWorktree(f.root, frozen));
});
