import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadInventory, parseFragments } from './release/control.mjs';
import { execTool, tarCommand } from './release/exec-tool.mjs';
import { checkMajorWindows, WINDOWS_FILE } from './release/major-windows.mjs';
import {
	assertLandingIntent,
	createPublishPlan,
	formatIntent,
	intentStatus,
	main,
	publishPlan as productionPublishPlan,
	readIntent,
	saveIntent,
	selectRelease,
	versionSelected,
} from './release-control.mjs';
import {
	dependencyOrder,
	dependencyWaves,
	readPublishedBatch,
	verifyPublished,
} from './release-operations/prerequisites.mjs';
import {
	assertPackedContents,
	excludesNodeModules,
	notes,
	packedManifest,
	packSelected,
	validatePacked,
} from './release-operations/publish.mjs';
import { reconcilePublication } from './release-operations/recovery.mjs';
import {
	entryHash,
	PNPM_NO_INSTALL_ENV,
	registryNames,
	repositoryEntry,
	sourceDigest,
	tree,
} from './release-operations/shared.mjs';
import { inWorktree, runChangesetVersion } from './release-operations/version.mjs';

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const { packageManager: repoPackageManager } = JSON.parse(
	readFileSync(join(repository, 'package.json'), 'utf8')
);
// Windows reports a link's target with backslashes.
const linkTarget = (path) => readlinkSync(path).replaceAll(sep, '/');
const shell = (cwd, command, args, options = {}) =>
	execTool(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
const write = (root, file, contents) => {
	mkdirSync(dirname(join(root, file)), { recursive: true });
	writeFileSync(
		join(root, file),
		typeof contents === 'string' ? contents : `${JSON.stringify(contents, null, 2)}\n`
	);
};
function fixture(
	t,
	{
		dependencies = {},
		peerDependencies = {},
		coordinated = false,
		bState = 'held',
		bVersion = '1.0.0',
	} = {}
) {
	const base = mkdtempSync(join(tmpdir(), 'afd-release-test-'));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const root = join(base, 'repo');
	mkdirSync(root);
	for (const [id, version] of [
		['a', '1.0.0'],
		['b', bVersion],
	]) {
		write(root, `packages/${id}/package.json`, {
			name: `@fixture/${id}`,
			version,
			files: ['index.js'],
			...(id === 'a' ? { dependencies, peerDependencies } : {}),
		});
		write(root, `packages/${id}/index.js`, 'export const fixture = true;\n');
		write(
			root,
			`packages/${id}/CHANGELOG.md`,
			`# @fixture/${id}\n\n## ${version}\n\nfixture release\n`
		);
	}
	const inventory = {
		schemaVersion: 1,
		roots: ['packages'],
		storages: [{ path: '.changeset', protocol: 'npm-changesets' }],
		units: ['a', 'b'].map((id) => ({
			id,
			family: id,
			protocol: 'npm-changesets',
			sourceRevision: 'fixture',
			authority: 'fixture',
			state: id === 'b' ? bState : 'admitted',
			routes: ['npm-main'],
			gates: ['fixture'],
			fixed: true,
			distributions: [
				{
					name: `@fixture/${id}`,
					registry: 'npm',
					manifest: `packages/${id}/package.json`,
					format: 'npm',
					initialVersion: '1.0.0',
				},
			],
		})),
	};
	write(root, 'scripts/release/inventory.json', inventory);
	write(root, '.changeset/config.json', {
		changelog: false,
		commit: false,
		fixed: [['@fixture/a'], ['@fixture/b']],
		linked: [],
		access: 'public',
		baseBranch: 'main',
		updateInternalDependencies: 'patch',
		ignore: [],
	});
	write(
		root,
		'.changeset/a.md',
		`---\n"@fixture/a": patch\n${coordinated ? '"@fixture/b": patch\n' : ''}---\n\nA release\n`
	);
	if (!coordinated)
		write(root, '.changeset/b.md', '---\n"@fixture/b": patch\n---\n\nHeld B release\n');
	write(root, 'package.json', {
		name: 'fixture',
		private: true,
		packageManager: repoPackageManager,
	});
	write(root, 'pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
	shell(root, 'git', ['init', '-b', 'main']);
	// The repository forces LF (.gitattributes); a machine with core.autocrlf would otherwise check
	// the intent out with CRLF and read it as uncommitted.
	shell(root, 'git', ['config', 'core.autocrlf', 'false']);
	shell(root, 'git', ['add', '.']);
	shell(root, 'git', [
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=fixture@example.invalid',
		'commit',
		'-m',
		'fixture',
	]);
	return {
		root,
		base,
		inventory,
		artifacts: join(base, 'artifacts'),
		receipt: join(base, 'receipt.json'),
		evidence: [
			{ registry: 'npm', name: '@fixture/a', versions: [] },
			{ registry: 'npm', name: '@fixture/b', versions: ['1.0.0'] },
		],
	};
}
function commit(root) {
	shell(root, 'git', ['add', '.']);
	shell(root, 'git', [
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=fixture@example.invalid',
		'commit',
		'--allow-empty',
		'-m',
		'reviewed intent',
	]);
}
function approve(f, units = ['a']) {
	saveIntent(f.root, units);
	commit(f.root);
}
function successfulReadback(artifact) {
	return {
		name: artifact.name,
		version: artifact.version,
		dist: {
			integrity: `sha512-${createHash('sha512').update(readFileSync(artifact.file)).digest('base64')}`,
		},
	};
}
function publishPlan(args) {
	return productionPublishPlan({ ...args, readback: args.readback ?? successfulReadback });
}
function build(f) {
	approve(f);
	return createPublishPlan({
		root: f.root,
		selectedUnits: ['a'],
		registryEvidence: f.evidence,
		artifactsDirectory: f.artifacts,
	});
}
function registry(f) {
	return (name) => f.evidence.find((entry) => entry.name === name);
}

test('A approved and unrelated B held: real Changesets versions only A; B bytes unchanged', (t) => {
	const f = fixture(t);
	const before = ['package.json', 'CHANGELOG.md'].map((name) =>
		readFileSync(join(f.root, 'packages/b', name), 'utf8')
	);
	const fragment = readFileSync(join(f.root, '.changeset/b.md'), 'utf8');
	const plan = selectRelease({ root: f.root, registryEvidence: f.evidence });
	assert.deepEqual(plan.selectedUnits, ['a']);
	const result = versionSelected({
		root: f.root,
		plan,
		inventory: loadInventory(f.root),
		invoke: (cwd) =>
			shell(cwd, process.execPath, [
				join(repository, 'node_modules/@changesets/cli/bin.js'),
				'version',
			]),
	});
	assert.ok(result.changed.includes('packages/a/package.json'));
	assert.equal(JSON.parse(readFileSync(join(f.root, 'packages/a/package.json'))).version, '1.0.1');
	assert.equal(existsSync(join(f.root, '.changeset/a.md')), false);
	assert.equal(readFileSync(join(f.root, '.changeset/b.md'), 'utf8'), fragment);
	assert.deepEqual(
		['package.json', 'CHANGELOG.md'].map((name) =>
			readFileSync(join(f.root, 'packages/b', name), 'utf8')
		),
		before
	);
});
test('A requires new held B: selection fails without writes', (t) => {
	const f = fixture(t, { dependencies: { '@fixture/b': '^2.0.0' }, bVersion: '2.0.0' });
	assert.throws(
		() => selectRelease({ root: f.root, selectedUnits: ['a'], registryEvidence: f.evidence }),
		/Unsatisfied prerequisite/
	);
	assert.equal(shell(f.root, 'git', ['status', '--porcelain']), '');
});
test('A uses published compatible held B; packed metadata is registry portable and only A uploads', (t) => {
	const f = fixture(t, { dependencies: { '@fixture/b': 'workspace:^' } });
	const plan = build(f);
	assert.equal(packedManifest(plan.artifacts[0].file).dependencies['@fixture/b'], '^1.0.0');
	const uploads = [],
		tags = [];
	const receipt = publishPlan({
		root: f.root,
		plan,
		receiptFile: f.receipt,
		registry: registry(f),
		publisher: (artifact) => uploads.push(artifact.name),
		tagger: (tag) => tags.push(tag),
	});
	assert.deepEqual(uploads, ['@fixture/a']);
	assert.deepEqual(tags, ['@fixture/a@1.0.0']);
	assert.equal(receipt.state, 'complete');
	assert.match(receipt.publishedPackages[0].notes, /fixture release/);
});
test('one npm fragment spans A and held B: reject partial and full selections', (t) => {
	const f = fixture(t, { coordinated: true });
	assert.throws(
		() => selectRelease({ root: f.root, selectedUnits: ['a'], registryEvidence: f.evidence }),
		/Incomplete coordinated/
	);
	assert.throws(
		() => selectRelease({ root: f.root, selectedUnits: ['a', 'b'], registryEvidence: f.evidence }),
		/not admitted/
	);
	assert.equal(shell(f.root, 'git', ['status', '--porcelain']), '');
});
test('unknown imported npm package absent in registry cannot be selected or uploaded', (t) => {
	const f = fixture(t);
	write(f.root, 'foundations/import/package.json', { name: '@fixture/import', version: '8.0.0' });
	assert.throws(
		() => selectRelease({ root: f.root, selectedUnits: ['import'], registryEvidence: [] }),
		/not admitted/
	);
	const plan = build(f),
		uploads = [];
	f.evidence.push({ registry: 'npm', name: '@fixture/import', versions: [] });
	publishPlan({
		root: f.root,
		plan,
		receiptFile: f.receipt,
		registry: registry(f),
		publisher: (artifact) => uploads.push(artifact.name),
		tagger: () => {},
	});
	assert.deepEqual(uploads, ['@fixture/a']);
});
test('malicious packed package identity or dependencies reject before uploads', (t) => {
	const f = fixture(t);
	const distribution = selectRelease({
		root: f.root,
		selectedUnits: ['a'],
		registryEvidence: f.evidence,
	}).distributions[0];
	assert.throws(
		() =>
			validatePacked({
				root: f.root,
				distribution,
				metadata: { name: '@evil/a', version: '1.0.0' },
			}),
		/identity changed/
	);
	assert.throws(
		() =>
			validatePacked({
				root: f.root,
				distribution,
				metadata: { name: '@fixture/a', version: '1.0.0', dependencies: { evil: '*' } },
			}),
		/dependencies changed/
	);
});
test('stale source plan and mutated archive fail with no publish or receipt side effects', (t) => {
	const f = fixture(t),
		plan = build(f);
	let uploads = 0;
	write(f.root, 'packages/a/index.js', 'changed');
	assert.throws(
		() =>
			publishPlan({
				root: f.root,
				plan,
				receiptFile: f.receipt,
				registry: registry(f),
				publisher: () => uploads++,
				tagger: () => {},
			}),
		/Stale release source|Release intent source changed/
	);
	assert.equal(uploads, 0);
	assert.equal(existsSync(f.receipt), false);
});
test('missing or unknown registry result is blocked before upload', (t) => {
	const f = fixture(t),
		plan = build(f);
	let uploads = 0;
	assert.throws(
		() =>
			publishPlan({
				root: f.root,
				plan,
				receiptFile: f.receipt,
				registry: () => undefined,
				publisher: () => uploads++,
				tagger: () => {},
			}),
		/Unknown registry outcome/
	);
	assert.equal(uploads, 0);
	assert.equal(existsSync(f.receipt), false);
});
test('a failure leaves durable held receipt and prevents automatic retry', (t) => {
	const f = fixture(t),
		plan = build(f);
	let attempts = 0;
	assert.throws(
		() =>
			publishPlan({
				root: f.root,
				plan,
				receiptFile: f.receipt,
				registry: registry(f),
				publisher: () => {
					attempts++;
					throw new Error('authentication failed');
				},
				tagger: () => {},
			}),
		/Publication held/
	);
	assert.equal(JSON.parse(readFileSync(f.receipt)).state, 'held');
	assert.throws(
		() =>
			publishPlan({
				root: f.root,
				plan,
				receiptFile: f.receipt,
				registry: registry(f),
				publisher: () => attempts++,
				tagger: () => {},
			}),
		/reconciliation/
	);
	assert.equal(attempts, 1);
});
test('Changesets writes outside selected unit are rejected with source unchanged', (t) => {
	const f = fixture(t),
		plan = selectRelease({ root: f.root, selectedUnits: ['a'], registryEvidence: f.evidence });
	assert.throws(
		() =>
			versionSelected({
				root: f.root,
				plan,
				inventory: f.inventory,
				invoke: (cwd) => write(cwd, 'packages/b/CHANGELOG.md', 'bad write'),
			}),
		/outside selected/
	);
	assert.equal(shell(f.root, 'git', ['status', '--porcelain']), '');
});
test('committed explicit release intent binds complete units and candidate identities', (t) => {
	const f = fixture(t);
	saveIntent(f.root, ['a']);
	commit(f.root);
	assert.deepEqual(readIntent(f.root).selectedUnits, ['a']);
	const manifest = JSON.parse(readFileSync(join(f.root, 'packages/a/package.json')));
	manifest.name = '@evil/a';
	write(f.root, 'packages/a/package.json', manifest);
	assert.throws(() => readIntent(f.root), /identity changed/);
});

test('archive mutation is rejected before publisher or receipt effects', (t) => {
	const f = fixture(t),
		plan = build(f);
	writeFileSync(plan.artifacts[0].file, 'corrupt archive');
	let uploads = 0;
	assert.throws(
		() =>
			publishPlan({
				root: f.root,
				plan,
				receiptFile: f.receipt,
				registry: registry(f),
				publisher: () => uploads++,
				tagger: () => {},
			}),
		/Artifact changed/
	);
	assert.equal(uploads, 0);
	assert.equal(existsSync(f.receipt), false);
});
test('revalidates source before every upload and holds later artifacts after source drift', (t) => {
	const f = fixture(t, { bState: 'admitted' });
	approve(f, ['a', 'b']);
	const plan = createPublishPlan({
		root: f.root,
		selectedUnits: ['a', 'b'],
		registryEvidence: f.evidence,
		artifactsDirectory: f.artifacts,
	});
	f.evidence.find((entry) => entry.name === '@fixture/b').versions = [];
	const uploads = [];
	assert.throws(
		() =>
			publishPlan({
				root: f.root,
				plan,
				receiptFile: f.receipt,
				registry: registry(f),
				publisher: (artifact) => {
					uploads.push(artifact.name);
					write(f.root, 'packages/a/index.js', 'drift');
				},
				tagger: () => {},
			}),
		/Stale release source|Release intent source changed/
	);
	assert.equal(uploads.length, 1);
});
test('stale version fragment and malicious selected manifest fail before copyback', (t) => {
	const f = fixture(t),
		plan = selectRelease({ root: f.root, selectedUnits: ['a'], registryEvidence: f.evidence });
	write(f.root, '.changeset/a.md', '---\n"@fixture/a": minor\n---\n\nChanged release intent\n');
	assert.throws(
		() =>
			versionSelected({
				root: f.root,
				plan,
				inventory: f.inventory,
				invoke: () => assert.fail('must not invoke'),
			}),
		/Stale version plan/
	);
	const current = selectRelease({
		root: f.root,
		selectedUnits: ['a'],
		registryEvidence: f.evidence,
	});
	const before = readFileSync(join(f.root, 'packages/a/package.json'), 'utf8');
	assert.throws(
		() =>
			versionSelected({
				root: f.root,
				plan: current,
				inventory: f.inventory,
				invoke: (cwd) =>
					write(cwd, 'packages/a/package.json', { name: '@evil/a', version: '2.0.0' }),
			}),
		/identity changed/
	);
	assert.equal(readFileSync(join(f.root, 'packages/a/package.json'), 'utf8'), before);
});
test('reviewed release intent rejects changed selected source', (t) => {
	const f = fixture(t);
	saveIntent(f.root, ['a']);
	commit(f.root);
	write(f.root, 'packages/a/index.js', 'new candidate');
	assert.throws(() => readIntent(f.root), /source changed/);
});

test('automatic selection retains unrelated C when A shares a coordinated fragment with held B', (t) => {
	const f = fixture(t, { coordinated: true });
	const c = structuredClone(f.inventory.units[0]);
	c.id = 'c';
	c.family = 'c';
	c.distributions[0].name = '@fixture/c';
	c.distributions[0].manifest = 'packages/c/package.json';
	f.inventory.units.push(c);
	write(f.root, 'scripts/release/inventory.json', f.inventory);
	write(f.root, 'packages/c/package.json', {
		name: '@fixture/c',
		version: '1.0.0',
		dependencies: { '@fixture/a': '^1.0.0' },
	});
	write(f.root, '.changeset/c.md', '---\n"@fixture/c": patch\n---\n\nC release\n');
	f.evidence[0].versions = ['1.0.0'];
	f.evidence.push({ registry: 'npm', name: '@fixture/c', versions: [] });
	const plan = selectRelease({ root: f.root, registryEvidence: f.evidence });
	assert.deepEqual(plan.selectedUnits, ['c']);
	assert.equal(plan.selectable, true);
	assert.equal(plan.blocked.length, 1);
});

test('holding an unrelated unit after A approval preserves A intent admission', (t) => {
	const f = fixture(t, { bState: 'admitted' });
	saveIntent(f.root, ['a']);
	commit(f.root);
	f.inventory.units[1].state = 'held';
	write(f.root, 'scripts/release/inventory.json', f.inventory);
	assert.deepEqual(readIntent(f.root).selectedUnits, ['a']);
});

test('default uploader invokes explicit bound tarball with approved registry/tag and no scripts', (t) => {
	const f = fixture(t),
		plan = build(f);
	assert.equal(plan.distTag, 'latest');
	const bin = join(f.base, 'bin'),
		capture = join(f.base, 'npm-args.json');
	mkdirSync(bin);
	// The fake must shadow the real npm on every platform, or this test publishes for real.
	const record = `require('node:fs').writeFileSync(${JSON.stringify(capture)},JSON.stringify(process.argv.slice(2)));\n`;
	if (process.platform === 'win32') {
		writeFileSync(join(bin, 'npm.js'), record);
		writeFileSync(join(bin, 'npm.cmd'), `@"${process.execPath}" "${join(bin, 'npm.js')}" %*\r\n`);
	} else {
		writeFileSync(join(bin, 'npm'), `#!${process.execPath}\n${record}`);
		chmodSync(join(bin, 'npm'), 0o755);
	}
	const prior = process.env.PATH;
	process.env.PATH = `${bin}${delimiter}${prior}`;
	try {
		publishPlan({
			root: f.root,
			plan,
			receiptFile: f.receipt,
			registry: registry(f),
			tagger: () => {},
		});
	} finally {
		process.env.PATH = prior;
	}
	assert.deepEqual(JSON.parse(readFileSync(capture)), [
		'publish',
		plan.artifacts[0].file,
		'--@fixture:registry=https://registry.npmjs.org',
		'--registry',
		'https://registry.npmjs.org',
		'--access',
		'public',
		'--tag',
		'latest',
		'--ignore-scripts',
	]);
});

test('actual packed malicious identity is rejected before a publish plan can be created', (t) => {
	const f = fixture(t);
	approve(f);
	const staging = join(f.base, 'malicious');
	write(staging, 'package/package.json', { name: '@evil/substitute', version: '1.0.0' });
	assert.throws(
		() =>
			createPublishPlan({
				root: f.root,
				selectedUnits: ['a'],
				registryEvidence: f.evidence,
				artifactsDirectory: f.artifacts,
				pack: (_directory, destination) =>
					shell(f.root, tarCommand(), [
						'-czf',
						join(destination, 'evil.tgz'),
						'-C',
						staging,
						'package',
					]),
			}),
		/Packed identity changed/
	);
	assert.equal(shell(f.root, 'git', ['status', '--porcelain']), '');
	assert.equal(existsSync(f.receipt), false);
});

test('intent status skips missing approval even when current registry version is absent', (t) => {
	const f = fixture(t);
	assert.deepEqual(
		intentStatus({
			root: f.root,
			registry: () => assert.fail('missing intent never queries or approves registry candidates'),
		}),
		{ publishable: false, state: 'missing', selectedUnits: [] }
	);
	assert.equal(shell(f.root, 'git', ['status', '--porcelain']), '');
});
test('fulfilled intent is inert after later selected source development', (t) => {
	const f = fixture(t);
	saveIntent(f.root, ['a']);
	commit(f.root);
	f.evidence[0].versions = ['1.0.0'];
	write(f.root, 'packages/a/index.js', 'later development');
	const before = shell(f.root, 'git', ['status', '--porcelain']);
	assert.deepEqual(intentStatus({ root: f.root, registry: registry(f) }), {
		publishable: false,
		state: 'fulfilled',
		selectedUnits: ['a'],
	});
	assert.equal(shell(f.root, 'git', ['status', '--porcelain']), before);
});
test('partially fulfilled intent requires unchanged source and holds after drift', (t) => {
	const f = fixture(t, { bState: 'admitted' });
	saveIntent(f.root, ['a', 'b']);
	commit(f.root);
	assert.deepEqual(intentStatus({ root: f.root, registry: registry(f) }), {
		publishable: true,
		state: 'pending',
		selectedUnits: ['a', 'b'],
		missing: [{ name: '@fixture/a', version: '1.0.0' }],
	});
	write(f.root, 'packages/a/index.js', 'later development');
	assert.throws(
		() => intentStatus({ root: f.root, registry: registry(f) }),
		/Publication held: Release intent source changed/
	);
});
/** A version PR sealed on the fixture's first commit, as a commit of its own on `version`. */
function versionBranch(f) {
	shell(f.root, 'git', ['checkout', '-q', '-b', 'version']);
	approve(f);
	shell(f.root, 'git', ['checkout', '-q', 'main']);
}
/** The merge queue's group: `branch`'s commit rebased onto `base`. */
function queued(f, branch, base) {
	shell(f.root, 'git', ['checkout', '-q', '--detach', base]);
	shell(f.root, 'git', [
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=fixture@example.invalid',
		'cherry-pick',
		'--allow-empty',
		branch,
	]);
}
test('the merge queue refuses a version PR whose source changed ahead of it (#3047)', (t) => {
	const f = fixture(t);
	const check = () => assertLandingIntent({ root: f.root, main: 'main' });
	assert.deepEqual(check(), { landing: false }, 'no intent');
	versionBranch(f);
	queued(f, 'version', 'main');
	assert.deepEqual(check(), { landing: true });
	shell(f.root, 'git', ['checkout', '-q', 'main']);
	write(f.root, 'packages/a/README.md', 'docs that landed ahead of the version PR');
	commit(f.root);
	queued(f, 'version', 'main');
	assert.throws(check, /Release intent source changed.*holds every release/);
	assert.throws(
		() => main(['intent-landing', '--root', f.root, '--main', 'main']),
		/Release intent source changed/
	);
	assert.throws(() => main(['intent-landing', '--root', f.root]), /intent-landing requires --main/);
	// A refresh reseals the version PR over what landed.
	approve(f);
	assert.deepEqual(check(), { landing: true });
});
test('the merge queue refuses a change behind a version PR that moves its sealed source (#2219)', (t) => {
	const f = fixture(t);
	versionBranch(f);
	queued(f, 'version', 'main');
	write(f.root, 'packages/b/index.js', 'another unit');
	commit(f.root);
	const check = (tip) => assertLandingIntent({ root: f.root, main: tip });
	assert.deepEqual(check('main'), { landing: true });
	write(f.root, 'packages/a/index.js', 'sealed source');
	commit(f.root);
	assert.throws(() => check('main'), /Release intent source changed/);
	// Once the version PR is on main, development goes on.
	assert.deepEqual(check('HEAD~2'), { landing: false });
	// So does a push run, and a branch that left main before a reseal and never touched the intent.
	assert.deepEqual(check('HEAD'), { landing: false });
	shell(f.root, 'git', ['checkout', '-q', '-b', 'resealed']);
	approve(f);
	shell(f.root, 'git', ['checkout', '-q', '--detach', 'HEAD~1']);
	assert.deepEqual(check('resealed'), { landing: false });
});
test('with the version PR on main, only its own run publishes, whatever lands after it (#4162)', (t) => {
	// #2219 again, after the version PR has landed: a push that moved the sealed source used to
	// replace the version commit's pending run, and its own run held the release. Now the run of the
	// push that brought the version commit alone publishes it; every later run leaves it there.
	const f = fixture(t);
	approve(f);
	writeFileSync(join(f.base, 'evidence.json'), JSON.stringify(f.evidence));
	const version = shell(f.root, 'git', ['rev-parse', 'HEAD']).trim();
	const status = () => intentStatus({ root: f.root, registry: registry(f) });
	assert.equal(status().publishable, true);
	const before = shell(f.root, 'git', ['rev-parse', 'HEAD~1']).trim();
	const elsewhere = {
		publishable: false,
		state: 'elsewhere',
		selectedUnits: ['a'],
		introduced: version,
		missing: [{ name: '@fixture/a', version: '1.0.0' }],
	};
	write(f.root, 'packages/b/index.js', 'another unit');
	commit(f.root);
	assert.deepEqual(status(), elsewhere);
	// The merge queue landed the version commit and this one in one push, whose run is on this
	// one: that run is the version commit's and publishes.
	const batch = intentStatus({ root: f.root, registry: registry(f), since: before });
	assert.equal(batch.publishable, true);
	assert.equal(
		main([
			'intent-status',
			'--root',
			f.root,
			'--since',
			version,
			'--registry-evidence',
			join(f.base, 'evidence.json'),
		]).state,
		'elsewhere',
		'a push after the version commit leaves it'
	);
	write(f.root, 'packages/a/index.js', 'landed just after the version PR');
	commit(f.root);
	assert.deepEqual(status(), elsewhere, 'a moved sealed source holds nothing');
	// The version commit's run, rerun after the push, still reads its own source as sealed.
	shell(f.root, 'git', ['checkout', '-q', '--detach', version]);
	assert.equal(status().publishable, true);
	shell(f.root, 'git', ['checkout', '-q', 'main']);
	// Once it has published, later runs read the intent as fulfilled.
	f.evidence[0].versions = ['1.0.0'];
	assert.equal(status().state, 'fulfilled');
});
test('intent status holds unknown registry outcomes and never treats them as fulfillment', (t) => {
	const f = fixture(t);
	saveIntent(f.root, ['a']);
	commit(f.root);
	assert.throws(
		() => intentStatus({ root: f.root, registry: () => undefined }),
		/Publication held: unknown registry outcome/
	);
});

test('production planning requires exact committed intent and rejects explicit unit bypass', (t) => {
	const f = fixture(t, { bState: 'admitted' });
	const args = {
		root: f.root,
		selectedUnits: ['a'],
		registryEvidence: f.evidence,
		artifactsDirectory: f.artifacts,
	};
	assert.throws(() => createPublishPlan(args), /Missing reviewed release intent/);
	saveIntent(f.root, ['a']);
	assert.throws(() => createPublishPlan(args), /must be committed/);
	commit(f.root);
	assert.throws(
		() => createPublishPlan({ ...args, selectedUnits: ['b'] }),
		/differ from reviewed release intent/
	);
	const supplied = join(f.base, 'evidence.json');
	writeFileSync(supplied, JSON.stringify(f.evidence));
	assert.throws(
		() =>
			main([
				'plan',
				'--root',
				f.root,
				'--units',
				'b',
				'--registry-evidence',
				supplied,
				'--plan',
				join(f.base, 'plan.json'),
			]),
		/differ from reviewed release intent/
	);
	assert.equal(existsSync(f.artifacts), false);
});
test('the version step leaves an intent the repository lint accepts and planning can read', (t) => {
	const f = fixture(t);
	writeFileSync(join(f.root, '.gitignore'), 'node_modules\n');
	writeFileSync(join(f.root, 'biome.json'), readFileSync(join(repository, 'biome.json')));
	symlinkSync(join(repository, 'node_modules'), join(f.root, 'node_modules'));
	saveIntent(f.root, ['a']);
	const biome = ['node_modules/@biomejs/biome/bin/biome', 'check', '.release/npm-intent.json'];
	assert.throws(() => shell(f.root, process.execPath, biome));
	formatIntent(f.root);
	shell(f.root, process.execPath, biome);
	commit(f.root);
	assert.deepEqual(readIntent(f.root).selectedUnits, ['a']);
});
test('pnpm version-packages versions a major only through its open window, and closes it', (t) => {
	const f = fixture(t);
	write(f.root, '.changeset/break.md', '---\n"@fixture/a": major\n---\n\nRemove an export.\n');
	write(f.root, '.gitignore', 'node_modules\n');
	writeFileSync(join(f.root, 'biome.json'), readFileSync(join(repository, 'biome.json')));
	// Tools of the fixture's own, so the step's default Changesets run cannot touch the repository's.
	for (const name of ['@changesets/cli', '@biomejs/biome']) {
		mkdirSync(dirname(join(f.root, 'node_modules', name)), { recursive: true });
		symlinkSync(
			realpathSync(join(repository, 'node_modules', name)),
			join(f.root, 'node_modules', name),
			process.platform === 'win32' ? 'junction' : 'dir'
		);
	}
	commit(f.root);
	const supplied = join(f.base, 'evidence.json');
	writeFileSync(supplied, JSON.stringify(f.evidence));
	const version = () =>
		main([
			'version',
			'--root',
			f.root,
			'--units',
			'a',
			'--registry-evidence',
			supplied,
			'--output',
			join(f.base, 'version.json'),
		]);
	// Closed: the command refuses before it writes a file, whatever let the fragment in.
	assert.throws(
		version,
		/Release held by the major windows: \.changeset\/break\.md bumps @fixture\/a by major, and the a major window is closed \(1\.0\.0 would become 2\.0\.0\)\. Ship the compatible half as a minor/
	);
	assert.equal(shell(f.root, 'git', ['status', '--porcelain']), '');
	const windows = (entry) => ({ schemaVersion: 1, minimumGapDays: 56, units: { a: entry } });
	write(
		f.root,
		WINDOWS_FILE,
		windows({
			lastMajor: { version: '1.0.0', date: '2020-01-01' },
			epic: 7,
			open: { major: 2, epic: 7 },
		})
	);
	commit(f.root);
	const utcDay = () => new Date().toISOString().slice(0, 10);
	const before = utcDay();
	const result = version();
	assert.deepEqual(result.closedMajorWindows, ['a']);
	assert.equal(JSON.parse(readFileSync(join(f.root, 'packages/a/package.json'))).version, '2.0.0');
	assert.equal(existsSync(join(f.root, '.changeset/break.md')), false);
	const closed = JSON.parse(readFileSync(join(f.root, WINDOWS_FILE), 'utf8'));
	// The clock's day, read on each side of the run in case midnight UTC fell inside it.
	assert.ok([before, utcDay()].includes(closed.units.a.lastMajor.date));
	assert.deepEqual(
		closed,
		windows({ lastMajor: { version: '2.0.0', date: closed.units.a.lastMajor.date } })
	);
	// The release commit carries the closed file: the gate's rule passes on it, and the intent the
	// step wrote reads once that commit is made.
	const inventory = loadInventory(f.root);
	assert.deepEqual(
		checkMajorWindows({ root: f.root, inventory, fragments: parseFragments(f.root, inventory) }),
		[]
	);
	commit(f.root);
	assert.deepEqual(readIntent(f.root).selectedUnits, ['a']);
});
test('plan binds exact intent bytes and API publication rejects missing or edited approval before queries', (t) => {
	const f = fixture(t),
		plan = build(f);
	const path = join(f.root, '.release/npm-intent.json'),
		bytes = readFileSync(path);
	assert.equal(plan.sourceRevision, shell(f.root, 'git', ['rev-parse', 'HEAD']).trim());
	assert.equal(plan.artifacts[0].filename, basename(plan.artifacts[0].file));
	assert.equal(plan.intentDigest, createHash('sha256').update(bytes).digest('hex'));
	rmSync(path);
	assert.throws(
		() =>
			productionPublishPlan({
				root: f.root,
				plan,
				receiptFile: f.receipt,
				registry: () => assert.fail('no query'),
				publisher: () => assert.fail('no upload'),
			}),
		/Missing reviewed release intent/
	);
	writeFileSync(path, `${bytes.toString()}\n`);
	assert.throws(
		() =>
			productionPublishPlan({
				root: f.root,
				plan,
				receiptFile: f.receipt,
				registry: () => assert.fail('no query'),
				publisher: () => assert.fail('no upload'),
			}),
		/uncommitted changes/
	);
	assert.equal(existsSync(f.receipt), false);
});
test('normalized alias and explicit prerequisite closure are discovered through query spies', (t) => {
	const f = fixture(t, { dependencies: { renamed: 'npm:@fixture/b@^1.0.0' } });
	f.inventory.units[0].prerequisites = [
		{ registry: 'npm', name: '@external/needed', range: '^1.0.0' },
	];
	f.inventory.units[1].prerequisites = [
		{ registry: 'npm', name: '@external/nested', range: '^1.0.0' },
	];
	write(f.root, 'scripts/release/inventory.json', f.inventory);
	const queried = [];
	const evidence = registryNames(f.root, ['a']).map((name) => {
		queried.push(name);
		return { registry: 'npm', name, versions: ['1.0.0'] };
	});
	assert.deepEqual(queried, ['@external/needed', '@fixture/a', '@fixture/b']);
	assert.deepEqual(
		selectRelease({ root: f.root, selectedUnits: ['a'], registryEvidence: evidence }).selectedUnits,
		['a']
	);
	assert.equal(queried.includes('renamed'), false);
});
test('non-npm explicit prerequisites fail before npm evidence queries', (t) => {
	const f = fixture(t);
	f.inventory.units[0].prerequisites = [{ registry: 'pypi', name: 'external', range: '^1.0.0' }];
	write(f.root, 'scripts/release/inventory.json', f.inventory);
	let queries = 0;
	assert.throws(
		() => registryNames(f.root, ['a']).map(() => queries++),
		/Unsupported registry evidence adapter: pypi/
	);
	assert.equal(queries, 0);
});
test('current AFD required core peer publishes before adapters in dependency order', () => {
	const inventory = loadInventory(repository);
	const artifacts = inventory.units
		.find((unit) => unit.id === 'afd-npm')
		.distributions.map((entry) => ({ ...entry, unit: 'afd-npm', file: entry.manifest }));
	const ordered = dependencyOrder(repository, artifacts, (file) =>
		JSON.parse(readFileSync(join(repository, file)))
	);
	assert.ok(
		ordered.findIndex((entry) => entry.name === '@lushly-dev/afd-core') <
			ordered.findIndex((entry) => entry.name === '@lushly-dev/afd-adapters')
	);
});
test('required peers upload and verify before dependents; uncertain successful upload holds the batch', (t) => {
	const f = fixture(t, { bState: 'admitted', peerDependencies: { '@fixture/b': 'workspace:^' } });
	f.evidence[1].versions = [];
	approve(f, ['a', 'b']);
	const plan = createPublishPlan({
		root: f.root,
		selectedUnits: ['a', 'b'],
		registryEvidence: f.evidence,
		artifactsDirectory: f.artifacts,
	});
	const events = [];
	publishPlan({
		root: f.root,
		plan,
		receiptFile: f.receipt,
		registry: registry(f),
		publisher: (artifact) => events.push(`upload:${artifact.name}`),
		readback: (artifact) => {
			events.push(`verify:${artifact.name}`);
			return successfulReadback(artifact);
		},
		tagger: () => {},
	});
	assert.deepEqual(events, [
		'upload:@fixture/b',
		'verify:@fixture/b',
		'upload:@fixture/a',
		'verify:@fixture/a',
	]);
});
test('successful uploader with absent registry readback cannot advance required dependents', (t) => {
	const f = fixture(t, { bState: 'admitted' });
	f.evidence[1].versions = [];
	f.inventory.units[0].prerequisites = [{ registry: 'npm', name: '@fixture/b', range: '^1.0.0' }];
	write(f.root, 'scripts/release/inventory.json', f.inventory);
	approve(f, ['a', 'b']);
	const plan = createPublishPlan({
		root: f.root,
		selectedUnits: ['a', 'b'],
		registryEvidence: f.evidence,
		artifactsDirectory: f.artifacts,
	});
	const uploads = [],
		tags = [];
	assert.throws(
		() =>
			publishPlan({
				root: f.root,
				plan,
				receiptFile: f.receipt,
				registry: registry(f),
				publisher: (artifact) => uploads.push(artifact.name),
				readback: () => ({}),
				tagger: (tag) => tags.push(tag),
			}),
		/Publication held.*readback is missing or uncertain/
	);
	assert.deepEqual(uploads, ['@fixture/b']);
	assert.deepEqual(tags, []);
	assert.equal(JSON.parse(readFileSync(f.receipt)).state, 'held');
});

test('a held fragment stops no issued publication, and a version past its major stops every one (#5308)', (t) => {
	// A breaking fragment that reached main after the intent was issued: the version step holds
	// (assertMajorReleaseHold), but the intent, its tags and its retries finish.
	const held = '---\n"@fixture/b": major\n---\n\nRemove an export.\n';
	// The publish job plans on the tree that holds it, and publishes that plan.
	const sealed = fixture(t);
	write(sealed.root, '.changeset/held.md', held);
	const plan = build(sealed);
	const uploads = [];
	const tags = [];
	const publish = (f, sealedPlan) =>
		publishPlan({
			root: f.root,
			plan: sealedPlan,
			receiptFile: f.receipt,
			registry: registry(f),
			publisher: (artifact) => uploads.push(artifact.name),
			tagger: (tag) => tags.push(tag),
		});
	assert.equal(publish(sealed, plan).state, 'complete');
	assert.deepEqual(uploads, ['@fixture/a']);
	assert.ok(tags.length > 0, 'the issued release is tagged');
	tags.length = 0;
	// A unit raised past its major with no window: no plan, and no publication of a sealed one.
	const refused =
		/Publication refused by the major windows: .*b is at 2\.0\.0, past its baseline major 1/;
	const raised = fixture(t, { bVersion: '2.0.0' });
	assert.throws(() => build(raised), refused);
	const late = fixture(t);
	const latePlan = build(late);
	write(late.root, 'packages/b/package.json', {
		...JSON.parse(readFileSync(join(late.root, 'packages/b/package.json'), 'utf8')),
		version: '2.0.0',
	});
	uploads.length = 0;
	assert.throws(() => publish(late, latePlan), refused);
	assert.deepEqual(uploads, []);
	assert.deepEqual(tags, []);
});

test('published compatible held dependency uses no prerequisites from its unreleased candidate', (t) => {
	const f = fixture(t, { dependencies: { '@fixture/b': '^1.0.0' }, bVersion: '2.0.0' });
	f.inventory.units[1].prerequisites = [
		{ registry: 'pypi', name: 'unreleased-native', range: '^9.0.0' },
		{ registry: 'npm', name: '@fixture/unreleased-c', range: '^9.0.0' },
	];
	write(f.root, 'scripts/release/inventory.json', f.inventory);
	// b reached 2.0.0 through a window, so the release hold reads it as released, not raised by hand.
	write(f.root, 'scripts/release/major-windows.json', {
		schemaVersion: 1,
		minimumGapDays: 56,
		units: { b: { lastMajor: { version: '2.0.0', date: '2026-01-01' } } },
	});
	const queried = [];
	const reader = (name) => {
		queried.push(name);
		return registry(f)(name);
	};
	const names = registryNames(f.root, ['a']);
	assert.deepEqual(names, ['@fixture/a', '@fixture/b']);
	const evidence = names.map(reader);
	assert.equal(
		selectRelease({ root: f.root, selectedUnits: ['a'], registryEvidence: evidence }).selectable,
		true
	);
	const plan = build(f),
		uploads = [];
	const receipt = publishPlan({
		root: f.root,
		plan,
		receiptFile: f.receipt,
		registry: reader,
		publisher: (artifact) => uploads.push(artifact.name),
		tagger: () => {},
	});
	assert.equal(receipt.state, 'complete');
	assert.deepEqual(uploads, ['@fixture/a']);
	assert.ok(queried.every((name) => name === '@fixture/a' || name === '@fixture/b'));
});

function trackedMirror(f) {
	write(f.root, '.claude/skills/fixture/SKILL.md', '# Canonical fixture skill\n');
	mkdirSync(join(f.root, '.agents'));
	symlinkSync('../.claude/skills', join(f.root, '.agents/skills'), 'dir');
	commit(f.root);
}
test('tracked skills mirror survives real Changesets versioning and actual pnpm packing', (t) => {
	const f = fixture(t);
	trackedMirror(f);
	const mirror = join(f.root, '.agents/skills'),
		canonical = join(f.root, '.claude/skills/fixture/SKILL.md');
	const canonicalBytes = readFileSync(canonical, 'utf8');
	const mirrorHash = entryHash(repositoryEntry(f.root, '.agents/skills'));
	assert.equal(
		mirrorHash,
		createHash('sha256')
			.update(JSON.stringify({ type: 'symlink', target: '../.claude/skills' }))
			.digest('hex')
	);
	const before = sourceDigest(f.root);
	writeFileSync(canonical, `${canonicalBytes}changed\n`);
	assert.notEqual(sourceDigest(f.root), before);
	assert.equal(entryHash(repositoryEntry(f.root, '.agents/skills')), mirrorHash);
	writeFileSync(canonical, canonicalBytes);
	assert.throws(() => tree(f.root), /Symlink is not release input/);
	assert.equal(
		new Map(tree(f.root, '', { allowRepositoryMirror: true })).get('.agents/skills'),
		mirrorHash
	);
	const selected = selectRelease({
		root: f.root,
		selectedUnits: ['a'],
		registryEvidence: f.evidence,
	});
	versionSelected({
		root: f.root,
		plan: selected,
		inventory: loadInventory(f.root),
		invoke: (candidate) => {
			assert.equal(lstatSync(join(candidate, '.agents/skills')).isSymbolicLink(), true);
			assert.equal(linkTarget(join(candidate, '.agents/skills')), '../.claude/skills');
			shell(candidate, process.execPath, [
				join(repository, 'node_modules/@changesets/cli/bin.js'),
				'version',
			]);
		},
	});
	assert.equal(linkTarget(mirror), '../.claude/skills');
	assert.equal(readFileSync(canonical, 'utf8'), canonicalBytes);
	approve(f);
	const plan = createPublishPlan({
		root: f.root,
		selectedUnits: ['a'],
		registryEvidence: f.evidence,
		artifactsDirectory: f.artifacts,
		pack: (directory, destination) => {
			const candidate = dirname(dirname(directory));
			assert.equal(linkTarget(join(candidate, '.agents/skills')), '../.claude/skills');
			assert.equal(
				readFileSync(join(candidate, '.claude/skills/fixture/SKILL.md'), 'utf8'),
				canonicalBytes
			);
			shell(directory, 'pnpm', ['pack', '--pack-destination', destination], {
				env: { ...process.env, ...PNPM_NO_INSTALL_ENV },
			});
		},
	});
	assert.equal(plan.artifacts[0].name, '@fixture/a');
	assert.equal(linkTarget(mirror), '../.claude/skills');
	assert.equal(readFileSync(canonical, 'utf8'), canonicalBytes);
	assert.equal(typeof sourceDigest(f.root), 'string');
});
test('unknown, escaping and symlinked-parent repository inputs fail before worktree or artifact effects', async (t) => {
	for (const kind of ['unknown', 'escaping-mirror', 'symlinked-parent', 'untracked-mirror'])
		await t.test(kind, (t) => {
			const f = fixture(t),
				outside = join(f.base, 'outside');
			mkdirSync(outside);
			writeFileSync(join(outside, 'protected.txt'), 'protected\n');
			if (kind === 'symlinked-parent') {
				trackedMirror(f);
				rmSync(join(f.root, '.agents'), { recursive: true });
				symlinkSync(outside, join(f.root, '.agents'), 'dir');
			} else {
				write(f.root, '.claude/skills/fixture/SKILL.md', '# canonical\n');
				mkdirSync(join(f.root, '.agents'));
				const path = kind === 'unknown' ? '.agents/other' : '.agents/skills';
				symlinkSync(
					kind === 'escaping-mirror' ? outside : '../.claude/skills',
					join(f.root, path),
					'dir'
				);
				if (kind !== 'untracked-mirror') commit(f.root);
			}
			if (kind !== 'untracked-mirror') approve(f);
			const worktrees = shell(f.root, 'git', ['worktree', 'list', '--porcelain']);
			const reject =
				kind === 'untracked-mirror' ? /must be a tracked symlink/ : /Symlink is not release input/;
			assert.throws(() => sourceDigest(f.root), reject);
			assert.throws(
				() => inWorktree(f.root, () => assert.fail('must not invoke worktree callback')),
				reject
			);
			if (kind !== 'untracked-mirror') {
				const selected = selectRelease({
					root: f.root,
					selectedUnits: ['a'],
					registryEvidence: f.evidence,
				});
				assert.throws(
					() =>
						versionSelected({
							root: f.root,
							plan: selected,
							inventory: loadInventory(f.root),
							invoke: () => assert.fail('must not invoke Changesets'),
						}),
					reject
				);
				assert.throws(
					() =>
						createPublishPlan({
							root: f.root,
							selectedUnits: ['a'],
							registryEvidence: f.evidence,
							artifactsDirectory: f.artifacts,
							pack: () => assert.fail('must not pack'),
						}),
					reject
				);
			}
			assert.equal(shell(f.root, 'git', ['worktree', 'list', '--porcelain']), worktrees);
			assert.equal(existsSync(f.artifacts), false);
			assert.equal(readFileSync(join(outside, 'protected.txt'), 'utf8'), 'protected\n');
		});
});

test('verified existing candidate is adopted and tagged without a second upload', (t) => {
	const f = fixture(t);
	const plan = build(f);
	f.evidence.find((entry) => entry.name === '@fixture/a').versions.push('1.0.0');
	const uploads = [],
		tags = [];
	const receipt = publishPlan({
		root: f.root,
		plan,
		receiptFile: f.receipt,
		registry: registry(f),
		publisher: (artifact) => uploads.push(artifact.name),
		tagger: (tag) => tags.push(tag),
	});
	assert.deepEqual(uploads, []);
	assert.deepEqual(tags, ['@fixture/a@1.0.0']);
	assert.equal(receipt.publishedPackages.length, plan.artifacts.length);
	assert.equal(receipt.publishedPackages[0].publication, 'previously-published');
	assert.equal(receipt.verifiedArtifacts.length, 1);
});

test('recovery keeps known uploads adopted even if later registry listings regress', (t) => {
	const f = fixture(t, { bState: 'admitted' });
	f.evidence[1].versions = [];
	f.inventory.units[0].prerequisites = [{ registry: 'npm', name: '@fixture/b', range: '^1.0.0' }];
	write(f.root, 'scripts/release/inventory.json', f.inventory);
	approve(f, ['a', 'b']);
	const plan = createPublishPlan({
		root: f.root,
		selectedUnits: ['a', 'b'],
		registryEvidence: f.evidence,
		artifactsDirectory: f.artifacts,
	});
	const prior = {
		state: 'held',
		binding: plan.binding,
		intentDigest: plan.intentDigest,
		sourceRevision: plan.sourceRevision,
		current: '@fixture/b',
	};
	// Prove the uncertain blob directly even while its version listing is stale.
	const proof = reconcilePublication({
		root: f.root,
		plan,
		receipt: prior,
		registry: registry(f),
		readback: successfulReadback,
	});
	assert.deepEqual(
		proof.verified.map((a) => a.name),
		['@fixture/b']
	);
	assert.deepEqual(proof.missing, ['@fixture/a']);
	f.evidence[1].versions = [];
	const uploads = [],
		tags = [];
	const receipt = publishPlan({
		root: f.root,
		plan,
		receiptFile: f.receipt,
		registry: registry(f),
		previouslyPublished: proof.verified,
		publisher: (a) => uploads.push(a.name),
		tagger: (t) => tags.push(t),
	});
	assert.deepEqual(uploads, ['@fixture/a']);
	assert.deepEqual(tags, ['@fixture/b@1.0.0', '@fixture/a@1.0.0']);
	assert.equal(receipt.publishedPackages.length, 2);
	assert.equal(receipt.verifiedArtifacts.length, 2);
});
test('reconciliation rejects wrong evidence and uncertain missing or mismatched uploads', (t) => {
	const f = fixture(t);
	const plan = build(f);
	const prior = {
		state: 'held',
		binding: plan.binding,
		intentDigest: plan.intentDigest,
		sourceRevision: plan.sourceRevision,
		current: '@fixture/a',
	};
	const options = {
		root: f.root,
		plan,
		receipt: prior,
		registry: registry(f),
		readback: successfulReadback,
	};
	assert.throws(
		() => reconcilePublication({ ...options, receipt: { ...prior, binding: 'wrong' } }),
		/exact held/
	);
	assert.throws(
		() => reconcilePublication({ ...options, readback: () => ({}) }),
		/missing or uncertain/
	);
	assert.throws(
		() => reconcilePublication({ ...options, registry: () => null }),
		/Unknown recovery/
	);
	f.evidence[0].versions.push('1.0.0');
	assert.throws(
		() => reconcilePublication({ ...options, readback: () => ({ name: 'wrong' }) }),
		/missing or uncertain/
	);
	const proof = verifyPublished(plan.artifacts[0], successfulReadback);
	assert.equal(reconcilePublication(options).verified[0].integrity, proof.integrity);
});

test('held finalization requires the complete source-bound set and fresh byte proofs, then adopts without uploads', (t) => {
	const f = fixture(t),
		plan = build(f),
		artifact = plan.artifacts[0];
	const prior = {
		state: 'complete',
		binding: plan.binding,
		intentDigest: plan.intentDigest,
		sourceRevision: plan.sourceRevision,
		finalization: { state: 'held', head: plan.sourceRevision, reason: 'hook failure' },
		publishedPackages: [
			{
				name: artifact.name,
				version: artifact.version,
				tag: `${artifact.name}@${artifact.version}`,
				notes: notes(f.root, artifact),
			},
		],
	};
	const proof = (a) => {
		const bytes = readFileSync(a.file);
		return {
			name: a.name,
			version: a.version,
			method: 'registry-tarball',
			sha256: a.artifactHash,
			bytes: bytes.length,
			url: 'https://registry.npmjs.org/fixture',
			integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
		};
	};
	const options = { root: f.root, plan, receipt: prior, registry: registry(f), readback: proof };
	for (const patch of [
		{ publishedPackages: [] },
		{ publishedPackages: [...prior.publishedPackages, ...prior.publishedPackages] },
		{ finalization: { state: 'held', head: 'wrong' } },
		{ publishedPackages: [{ ...prior.publishedPackages[0], notes: 'wrong' }] },
		{ publishedPackages: [{ ...prior.publishedPackages[0], tag: 'wrong' }] },
	])
		assert.throws(
			() => reconcilePublication({ ...options, receipt: { ...prior, ...patch } }),
			/complete original/
		);
	assert.throws(
		() => reconcilePublication({ ...options, readback: successfulReadback }),
		/every artifact proof/
	);
	assert.throws(
		() => reconcilePublication({ ...options, readback: () => ({}) }),
		/missing or uncertain/
	);
	const reconciled = reconcilePublication(options);
	assert.equal(reconciled.finalizationOnly, true);
	assert.deepEqual(reconciled.missing, []);
	let uploads = 0;
	const receipt = publishPlan({
		root: f.root,
		plan,
		receiptFile: f.receipt,
		registry: registry(f),
		readback: proof,
		previouslyPublished: reconciled.verified,
		publisher: () => {
			uploads++;
			throw new Error('finalization cannot upload');
		},
		tagger: () => {},
	});
	assert.equal(uploads, 0);
	assert.equal(receipt.state, 'complete');
	assert.equal(prior.finalization.state, 'held');
});

test('a tarball must hold every file its manifest promises, so an unbuilt release cannot plan', (t) => {
	const base = mkdtempSync(join(tmpdir(), 'afd-packed-contents-'));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const manifest = {
		name: '@fixture/built',
		version: '1.0.0',
		files: ['dist', 'README.md'],
		main: './dist/index.js',
		types: './dist/index.d.ts',
		bin: { built: './dist/bin.js' },
		exports: {
			'.': { types: './dist/index.d.ts', import: './dist/index.js' },
			'./*': './dist/*.js',
			'./package.json': './package.json',
		},
	};
	const pack = (name, files) => {
		const root = join(base, name, 'package');
		for (const [file, text] of Object.entries({
			'package.json': JSON.stringify(manifest),
			...files,
		})) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), text);
		}
		const file = join(base, `${name}.tgz`);
		execFileSync(tarCommand(), ['-czf', file, '-C', join(base, name), 'package']);
		return file;
	};
	assert.throws(
		() => assertPackedContents(pack('unbuilt', { 'README.md': '#' }), manifest),
		/@fixture\/built lacks what its manifest promises: dist, dist\/index\.js, dist\/index\.d\.ts, dist\/bin\.js\. Build it/
	);
	assert.throws(
		() =>
			assertPackedContents(pack('partial', { 'README.md': '#', 'dist/index.js': '' }), manifest),
		/promises: dist\/index\.d\.ts, dist\/bin\.js\./
	);
	const built = { 'README.md': '#', 'dist/index.js': '', 'dist/index.d.ts': '', 'dist/bin.js': '' };
	assertPackedContents(pack('built', built), manifest);
});

test('reviewed intent accepts a validated supersedes record and fails closed on malformed ones', (t) => {
	const f = fixture(t);
	saveIntent(f.root, ['a']);
	commit(f.root);
	const original = readIntent(f.root);
	const intentPath = join(f.root, '.release/npm-intent.json');
	const raw = JSON.parse(readFileSync(intentPath, 'utf8'));
	const validSupersedes = {
		intentDigest: original.intentDigest,
		statusId: 59519695251,
		runId: '44827924550',
		attempt: '1',
		reason: 'Claim readback failed before upload',
	};
	write(f.root, '.release/npm-intent.json', { ...raw, supersedes: validSupersedes });
	commit(f.root);
	const next = readIntent(f.root);
	assert.notEqual(next.intentDigest, original.intentDigest);
	assert.deepEqual(next.supersedes, validSupersedes);
	assert.equal(intentStatus({ root: f.root, registry: registry(f) }).publishable, true);

	for (const bad of [
		null,
		'string',
		[],
		{ ...validSupersedes, intentDigest: 'not-a-sha' },
		{ ...validSupersedes, statusId: -1 },
		{ ...validSupersedes, runId: 44827924550 },
		{ ...validSupersedes, runId: '0' },
		{ ...validSupersedes, runId: 'run1' },
		{ ...validSupersedes, attempt: 1 },
		{ ...validSupersedes, attempt: '0' },
		{ ...validSupersedes, attempt: '0a' },
		{ ...validSupersedes, reason: '' },
		{ ...validSupersedes, unexpected: 1 },
	]) {
		write(f.root, '.release/npm-intent.json', { ...raw, supersedes: bad });
		commit(f.root);
		assert.throws(() => readIntent(f.root), /supersedes/);
		assert.throws(() => intentStatus({ root: f.root, registry: registry(f) }), /supersedes/);
	}
	// Malformed supersedes fails closed even when the registry already has the version.
	f.evidence[0].versions = ['1.0.0'];
	assert.throws(() => intentStatus({ root: f.root, registry: registry(f) }), /supersedes/);
});

test('excludesNodeModules skips node_modules on Windows backslash, case-insensitive, and POSIX paths (#1882)', () => {
	const winSrc = ['D:', 'repo', 'packages', 'core'].join('\\');
	assert.equal(excludesNodeModules(winSrc, winSrc, 'win32'), true);
	assert.equal(excludesNodeModules(winSrc, `${winSrc}\\dist\\index.js`, 'win32'), true);
	assert.equal(excludesNodeModules(winSrc, `${winSrc}\\node_modules`, 'win32'), false);
	assert.equal(
		excludesNodeModules(winSrc, `${winSrc}\\NODE_MODULES\\dep\\index.js`, 'win32'),
		false
	);
	assert.equal(excludesNodeModules(winSrc, `${winSrc}\\nested\\Node_Modules\\x`, 'win32'), false);

	const posixSrc = '/tmp/node_modules/repo/packages/core';
	assert.equal(excludesNodeModules(posixSrc, `${posixSrc}/dist/index.js`, 'linux'), true);
	assert.equal(
		excludesNodeModules(posixSrc, `${posixSrc}/node_modules/dep/index.js`, 'linux'),
		false
	);
	assert.equal(
		excludesNodeModules(posixSrc, `${posixSrc}/NODE_MODULES/dep/index.js`, 'linux'),
		true
	);
});

test('packSelected excludes existing source node_modules while preserving build output (#1882)', (t) => {
	const f = fixture(t);
	write(f.root, 'packages/a/dist/extra.js', 'export const built = 1;\n');
	const nmName = process.platform === 'win32' ? 'NODE_MODULES' : 'node_modules';
	write(f.root, `packages/a/${nmName}/stale/index.js`, 'export const stale = true;\n');
	// Ignore build output and node_modules in git so they live only in the working tree.
	write(f.root, '.gitignore', 'dist/\nnode_modules/\nNODE_MODULES/\n');
	commit(f.root);

	const outDir = join(dirname(f.root), 'packed');
	const plan = {
		distributions: [{ name: '@fixture/a', version: '1.0.0', manifest: 'packages/a/package.json' }],
	};
	let sawStale = null;
	let sawBuilt = null;
	const results = packSelected({
		root: f.root,
		plan,
		outputDirectory: outDir,
		pack: (directory, destination) => {
			sawStale =
				existsSync(join(directory, 'node_modules', 'stale')) ||
				existsSync(join(directory, 'NODE_MODULES', 'stale'));
			sawBuilt = existsSync(join(directory, 'dist', 'extra.js'));
			const stage = join(destination, 'stage');
			mkdirSync(join(stage, 'package'), { recursive: true });
			writeFileSync(
				join(stage, 'package', 'package.json'),
				readFileSync(join(directory, 'package.json'))
			);
			writeFileSync(join(stage, 'package', 'index.js'), readFileSync(join(directory, 'index.js')));
			execFileSync(tarCommand(), [
				'-czf',
				join(destination, 'fixture-a-1.0.0.tgz'),
				'-C',
				stage,
				'package',
			]);
		},
	});
	assert.equal(results.length, 1);
	assert.equal(sawBuilt, true);
	assert.equal(sawStale, false);
});

test('independent packages share a wave and upload before readback; dependents wait for earlier waves (#952)', (t) => {
	const f = fixture(t, { bState: 'admitted' });
	f.evidence[1].versions = [];
	approve(f, ['a', 'b']);
	const plan = createPublishPlan({
		root: f.root,
		selectedUnits: ['a', 'b'],
		registryEvidence: f.evidence,
		artifactsDirectory: f.artifacts,
	});
	const waves = dependencyWaves(f.root, plan.artifacts, packedManifest);
	assert.equal(waves.length, 1);
	assert.deepEqual(
		waves[0].map((artifact) => artifact.name),
		['@fixture/a', '@fixture/b']
	);
	const events = [];
	const receipt = publishPlan({
		root: f.root,
		plan,
		receiptFile: f.receipt,
		registry: registry(f),
		publisher: (artifact) => events.push(`upload:${artifact.name}`),
		readback: (artifact) => {
			events.push(`verify:${artifact.name}`);
			return successfulReadback(artifact);
		},
		tagger: (tag) => events.push(`tag:${tag}`),
	});
	assert.equal(receipt.state, 'complete');
	assert.equal(receipt.pendingVerification, undefined);
	assert.deepEqual(events, [
		'upload:@fixture/a',
		'upload:@fixture/b',
		'verify:@fixture/a',
		'tag:@fixture/a@1.0.0',
		'verify:@fixture/b',
		'tag:@fixture/b@1.0.0',
	]);
});

test('mid-wave failure records pendingVerification so reconciliation verifies earlier uploads in the wave (#952)', (t) => {
	const f = fixture(t, { bState: 'admitted' });
	f.evidence[1].versions = [];
	approve(f, ['a', 'b']);
	const plan = createPublishPlan({
		root: f.root,
		selectedUnits: ['a', 'b'],
		registryEvidence: f.evidence,
		artifactsDirectory: f.artifacts,
	});
	assert.throws(
		() =>
			publishPlan({
				root: f.root,
				plan,
				receiptFile: f.receipt,
				registry: registry(f),
				publisher: (artifact) => {
					if (artifact.name === '@fixture/b') throw new Error('upload interrupted');
				},
				tagger: () => {},
			}),
		/Publication held.*upload interrupted/
	);
	const held = JSON.parse(readFileSync(f.receipt, 'utf8'));
	assert.equal(held.state, 'held');
	assert.equal(held.current, '@fixture/b');
	assert.deepEqual(held.pendingVerification, [
		{ name: '@fixture/a', version: '1.0.0' },
		{ name: '@fixture/b', version: '1.0.0' },
	]);
	const proof = reconcilePublication({
		root: f.root,
		plan,
		receipt: held,
		registry: registry(f),
		readback: successfulReadback,
	});
	assert.deepEqual(
		proof.verified.map((entry) => entry.name),
		['@fixture/a', '@fixture/b']
	);
	assert.deepEqual(proof.missing, []);
});

test('two consecutive recoveries with a stale npm listing never re-upload a verified artifact (#952)', (t) => {
	const f = fixture(t, { bState: 'admitted' });
	f.evidence[1].versions = [];
	approve(f, ['a', 'b']);
	const plan = createPublishPlan({
		root: f.root,
		selectedUnits: ['a', 'b'],
		registryEvidence: f.evidence,
		artifactsDirectory: f.artifacts,
	});
	// First recovery proved @fixture/a is already published, while npm's version listing still omits it.
	const verifiedA = verifyPublished(plan.artifacts[0], successfulReadback);
	const uploads = [];
	assert.throws(
		() =>
			publishPlan({
				root: f.root,
				plan,
				receiptFile: f.receipt,
				registry: registry(f),
				previouslyPublished: [verifiedA],
				publisher: (artifact) => {
					uploads.push(artifact.name);
					if (artifact.name === '@fixture/b') throw new Error('second interruption');
				},
				tagger: () => {},
			}),
		/Publication held.*second interruption/
	);
	assert.deepEqual(uploads, ['@fixture/b']);
	const held = JSON.parse(readFileSync(f.receipt, 'utf8'));
	assert.equal(held.state, 'held');
	assert.equal(held.current, '@fixture/b');
	assert.deepEqual(held.pendingVerification, [
		{ name: '@fixture/a', version: '1.0.0' },
		{ name: '@fixture/b', version: '1.0.0' },
	]);
	// Second recovery under the same stale listing still verifies both and classifies neither as missing.
	const proof = reconcilePublication({
		root: f.root,
		plan,
		receipt: held,
		registry: registry(f),
		readback: successfulReadback,
	});
	assert.deepEqual(
		proof.verified.map((entry) => entry.name),
		['@fixture/a', '@fixture/b']
	);
	assert.deepEqual(proof.missing, []);
});

test('batch readback in publishPlan succeeds, holds with pending attribution on timeout, and attributes second-artifact lookup errors (#952)', (t) => {
	const f = fixture(t, { bState: 'admitted' });
	f.evidence[1].versions = [];
	approve(f, ['a', 'b']);
	const plan = createPublishPlan({
		root: f.root,
		selectedUnits: ['a', 'b'],
		registryEvidence: f.evidence,
		artifactsDirectory: f.artifacts,
	});

	// 1. Multi-artifact wave succeeding through readbackBatch.
	const batchCalls = [];
	const receiptOk = publishPlan({
		root: f.root,
		plan,
		receiptFile: f.receipt,
		registry: registry(f),
		readbackBatch: (artifacts) => {
			batchCalls.push(artifacts.map((a) => a.name));
			return readPublishedBatch(artifacts, {
				lookup: (artifact) => successfulReadback(artifact),
				wait: () => {},
			});
		},
		publisher: () => {},
		tagger: () => {},
	});
	assert.equal(receiptOk.state, 'complete');
	assert.equal(receiptOk.pendingVerification, undefined);
	assert.deepEqual(batchCalls, [['@fixture/a', '@fixture/b']]);

	// 2. Batch readback timeout holds receipt with receipt.current pointing to the still-pending second artifact.
	const timeoutReceipt = join(dirname(f.receipt), 'timeout-receipt.json');
	assert.throws(
		() =>
			publishPlan({
				root: f.root,
				plan,
				receiptFile: timeoutReceipt,
				registry: registry(f),
				readbackBatch: (artifacts) => {
					let time = 0;
					return readPublishedBatch(artifacts, {
						now: () => time,
						lookup: (artifact) =>
							artifact.name === '@fixture/a' ? successfulReadback(artifact) : { notVisible: true },
						wait: (ms) => {
							time += ms;
						},
					});
				},
				publisher: () => {},
				tagger: () => {},
			}),
		/Publication held.*still not visible.*@fixture\/b/
	);
	const heldTimeout = JSON.parse(readFileSync(timeoutReceipt, 'utf8'));
	assert.equal(heldTimeout.state, 'held');
	assert.equal(heldTimeout.current, '@fixture/b');
	assert.deepEqual(heldTimeout.pendingVerification, [
		{ name: '@fixture/a', version: '1.0.0' },
		{ name: '@fixture/b', version: '1.0.0' },
	]);
	const reconciled = reconcilePublication({
		root: f.root,
		plan,
		receipt: heldTimeout,
		registry: registry(f),
		readback: successfulReadback,
	});
	assert.deepEqual(
		reconciled.verified.map((entry) => entry.name),
		['@fixture/a', '@fixture/b']
	);

	// 3. Immediate lookup error on the second artifact attributes receipt.current to that artifact.
	const errorReceipt = join(dirname(f.receipt), 'error-receipt.json');
	assert.throws(
		() =>
			publishPlan({
				root: f.root,
				plan,
				receiptFile: errorReceipt,
				registry: registry(f),
				readbackBatch: (artifacts) =>
					readPublishedBatch(artifacts, {
						lookup: (artifact) => {
							if (artifact.name === '@fixture/b') throw new Error('tarball checksum mismatch');
							return successfulReadback(artifact);
						},
						wait: () => {},
					}),
				publisher: () => {},
				tagger: () => {},
			}),
		/Publication held.*tarball checksum mismatch/
	);
	const heldError = JSON.parse(readFileSync(errorReceipt, 'utf8'));
	assert.equal(heldError.state, 'held');
	assert.equal(heldError.current, '@fixture/b');
});

test('default versionSelected invoke runs Changesets and prettier formatter under pnpm 12 without rewriting pnpm-lock.yaml or node_modules', (t) => {
	const f = fixture(t);
	const repoPkg = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8'));
	const lockfile = "lockfileVersion: '9.0'\n# sentinel\n";
	write(f.root, 'package.json', {
		name: 'fixture',
		private: true,
		packageManager: repoPkg.packageManager,
	});
	write(f.root, '.changeset/config.json', {
		...JSON.parse(readFileSync(join(f.root, '.changeset/config.json'), 'utf8')),
		changelog: ['@changesets/cli/changelog', null],
		format: 'prettier',
	});
	write(f.root, '.gitignore', 'node_modules\n');
	write(f.root, 'pnpm-lock.yaml', lockfile);
	shell(f.root, 'git', [
		'add',
		'package.json',
		'.changeset/config.json',
		'.gitignore',
		'pnpm-lock.yaml',
	]);
	shell(f.root, 'git', [
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=fixture@example.invalid',
		'commit',
		'-m',
		'configure pnpm 12 and prettier formatter',
	]);
	// Isolated fixture-local node_modules so a regression can never mutate repository/node_modules.
	const linkType = process.platform === 'win32' ? 'junction' : 'dir';
	const nm = join(f.root, 'node_modules');
	mkdirSync(join(nm, '@changesets'), { recursive: true });
	mkdirSync(join(nm, '.bin'), { recursive: true });
	writeFileSync(join(nm, '.sentinel'), 'intact\n');
	symlinkSync(
		realpathSync(join(repository, 'node_modules/@changesets/cli')),
		join(nm, '@changesets/cli'),
		linkType
	);
	const prettierDir = realpathSync(join(repository, 'node_modules/prettier'));
	symlinkSync(prettierDir, join(nm, 'prettier'), linkType);
	const prettierBin = join(prettierDir, 'bin/prettier.cjs');
	writeFileSync(join(nm, '.bin/prettier.cmd'), `@"${process.execPath}" "${prettierBin}" %*\r\n`);
	writeFileSync(
		join(nm, '.bin/prettier'),
		`#!/bin/sh\nexec "${process.execPath}" "${prettierBin}" "$@"\n`
	);
	if (process.platform !== 'win32') chmodSync(join(nm, '.bin/prettier'), 0o755);

	const plan = selectRelease({ root: f.root, registryEvidence: f.evidence });
	const result = versionSelected({
		root: f.root,
		plan,
		inventory: loadInventory(f.root),
	});
	assert.ok(result.changed.includes('packages/a/package.json'));
	assert.ok(result.changed.includes('packages/a/CHANGELOG.md'));
	assert.equal(result.changed.includes('pnpm-lock.yaml'), false);
	assert.equal(JSON.parse(readFileSync(join(f.root, 'packages/a/package.json'))).version, '1.0.1');
	assert.match(readFileSync(join(f.root, 'packages/a/CHANGELOG.md'), 'utf8'), /A release/);
	assert.equal(readFileSync(join(nm, '.sentinel'), 'utf8'), 'intact\n');
});

test('runChangesetVersion throws an actionable error when @changesets/cli is missing', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'afd-missing-changeset-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.throws(() => runChangesetVersion(dir), /Changesets CLI not installed/);
});

test('packSelected under the pinned pnpm does not rewrite pnpm-lock.yaml or mutate node_modules (#2405)', (t) => {
	const f = fixture(t);
	const outDir = join(dirname(f.root), 'packed-pnpm12');
	const probePath = join(outDir, 'prepack-probe.json');
	const lockfile =
		"lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      nonexistent-pkg-xyz: 1.0.0\n";
	write(f.root, 'package.json', {
		name: 'fixture',
		private: true,
		packageManager: repoPackageManager,
	});
	write(
		f.root,
		'packages/a/prepack.mjs',
		`import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(
	${JSON.stringify(probePath)},
	JSON.stringify({
		lockfile: readFileSync('../../pnpm-lock.yaml', 'utf8'),
		verify: process.env.pnpm_config_verify_deps_before_run,
		lock: process.env.pnpm_config_lockfile,
	})
);
`
	);
	write(f.root, 'packages/a/package.json', {
		name: '@fixture/a',
		version: '1.0.0',
		files: ['index.js'],
		scripts: { prepack: 'node prepack.mjs' },
	});
	write(f.root, '.gitignore', 'node_modules/\n');
	write(f.root, 'pnpm-lock.yaml', lockfile);
	shell(f.root, 'git', [
		'add',
		'package.json',
		'packages/a/package.json',
		'packages/a/prepack.mjs',
		'.gitignore',
		'pnpm-lock.yaml',
	]);
	shell(f.root, 'git', [
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=fixture@example.invalid',
		'commit',
		'-m',
		'configure pnpm 12 with prepack and lockfile',
	]);
	const nm = join(f.root, 'node_modules');
	mkdirSync(nm, { recursive: true });
	writeFileSync(join(nm, '.sentinel'), 'intact\n');

	const plan = {
		distributions: [{ name: '@fixture/a', version: '1.0.0', manifest: 'packages/a/package.json' }],
	};
	const results = packSelected({ root: f.root, plan, outputDirectory: outDir });
	assert.equal(results.length, 1);
	const probe = JSON.parse(readFileSync(probePath, 'utf8'));
	assert.equal(probe.verify, 'false');
	assert.equal(probe.lock, 'false');
	assert.equal(probe.lockfile, lockfile);
	assert.equal(readFileSync(join(f.root, 'pnpm-lock.yaml'), 'utf8'), lockfile);
	assert.equal(readFileSync(join(nm, '.sentinel'), 'utf8'), 'intact\n');
});
