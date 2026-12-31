import assert from 'node:assert/strict';
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateReport, reportPath, reportTargets } from './release/api-report.mjs';
import { loadInventory, parseFragments } from './release/control.mjs';
import { execTool, tarCommand } from './release/exec-tool.mjs';
import { checkMajorWindows } from './release/major-windows.mjs';
import { recordProvenance } from './release/provenance.mjs';
import {
	assertLatestNotPrerelease,
	createPublishPlan,
	intentStatus,
	main,
	readIntent,
	saveIntent,
	selectRelease,
	versionSelected,
} from './release-control.mjs';
import { selectPairedPreview } from './release-operations/paired-preview.mjs';
import {
	hash,
	PNPM_NO_INSTALL_ENV,
	registryMiss,
	registryView,
	sourceDigest,
} from './release-operations/shared.mjs';

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const { packageManager: repoPackageManager } = JSON.parse(
	readFileSync(join(repository, 'package.json'), 'utf8')
);
const changesets = join(repository, 'node_modules/@changesets/cli/bin.js');
const shell = (cwd, command, args, options = {}) =>
	execTool(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
const write = (root, file, contents) => {
	mkdirSync(dirname(join(root, file)), { recursive: true });
	writeFileSync(
		join(root, file),
		typeof contents === 'string' ? contents : `${JSON.stringify(contents, null, 2)}\n`
	);
};
const read = (root, file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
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
		'fixture',
	]);
}

/**
 * Core `p` (fixed with its host `h`) and dependent `d` preview under `preview`; `m` is an
 * unrelated unit on the main route. Each preview manifest starts at its seed, `x.y.z-preview`.
 */
function fixture(t) {
	const base = mkdtempSync(join(tmpdir(), 'afd-prerelease-test-'));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const root = join(base, 'repo');
	const manifests = {
		p: { version: '2.2.0-preview', optionalDependencies: { '@fixture/h': 'workspace:*' } },
		h: { version: '2.2.0-preview' },
		d: {
			version: '2.2.0-preview',
			dependencies: { '@fixture/p': 'workspace:^' },
			peerDependencies: { '@fixture/p': '^2.2.0-preview' },
		},
		m: { version: '1.0.0' },
	};
	for (const [id, manifest] of Object.entries(manifests)) {
		write(root, `packages/${id}/package.json`, {
			name: `@fixture/${id}`,
			files: ['index.js'],
			...manifest,
		});
		write(root, `packages/${id}/index.js`, 'export const fixture = true;\n');
	}
	const unit = (id, ids, route, version) => ({
		id,
		family: 'fixture',
		protocol: 'npm-changesets',
		sourceRevision: 'fixture',
		authority: 'fixture',
		state: 'admitted',
		routes: [route],
		...(route === 'npm-prerelease' ? { distTag: 'preview' } : {}),
		gates: ['fixture'],
		fixed: ids.length > 1,
		distributions: ids.map((name) => ({
			name: `@fixture/${name}`,
			registry: 'npm',
			manifest: `packages/${name}/package.json`,
			format: 'npm',
			initialVersion: version,
		})),
	});
	write(root, 'scripts/release/inventory.json', {
		schemaVersion: 1,
		roots: ['packages'],
		storages: [{ path: '.changeset', protocol: 'npm-changesets' }],
		units: [
			unit('p', ['p', 'h'], 'npm-prerelease', '2.2.0-preview'),
			unit('d', ['d'], 'npm-prerelease', '2.2.0-preview'),
			unit('m', ['m'], 'npm-main', '1.0.0'),
		],
	});
	write(root, '.changeset/config.json', {
		changelog: false,
		commit: false,
		fixed: [],
		linked: [],
		access: 'public',
		baseBranch: 'main',
		updateInternalDependencies: 'patch',
		ignore: [],
		___experimentalUnsafeOptions_WILL_CHANGE_IN_PATCH: {
			onlyUpdatePeerDependentsWhenOutOfRange: true,
		},
	});
	write(root, '.changeset/preview.md', '---\n"@fixture/p": patch\n"@fixture/d": patch\n---\n\nP\n');
	write(root, '.changeset/main.md', '---\n"@fixture/m": patch\n---\n\nM\n');
	write(root, 'package.json', {
		name: 'fixture',
		private: true,
		packageManager: repoPackageManager,
	});
	write(root, 'pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
	shell(root, 'git', ['init', '-b', 'main']);
	commit(root);
	return {
		root,
		artifacts: join(base, 'artifacts'),
		evidence: ['p', 'h', 'd', 'm'].map((id) => ({
			registry: 'npm',
			name: `@fixture/${id}`,
			versions: [],
		})),
	};
}
function version(f, route) {
	const plan = selectRelease({ root: f.root, registryEvidence: f.evidence, route });
	const result = versionSelected({
		root: f.root,
		plan,
		inventory: loadInventory(f.root),
		invoke: (cwd) => shell(cwd, process.execPath, [changesets, 'version']),
	});
	saveIntent(f.root, result.selectedUnits);
	commit(f.root);
	return { plan, result };
}
const versions = (f) =>
	Object.fromEntries(
		['p', 'h', 'd', 'm'].map((id) => [id, read(f.root, `packages/${id}/package.json`).version])
	);

// #5321: the six units on #4323 at d6f185e4. Give each a separate fragment so the
// route's breadth can be distinguished from a coordinated fragment or missing peer.
const previewBatch = [
	'fast-element',
	'specimen',
	'specimen-afd',
	'specimen-cli',
	'violet-elements',
	'violet-npm',
];
const violet = '@lushly-dev/violet-elements';
const fast = '@lushly-dev/fast-element';
const violetFragment = '.changeset/violet-elements.md';
function previewFixture(t) {
	const root = mkdtempSync(join(tmpdir(), 'afd-preview-selector-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const units = loadInventory(repository).units.filter(({ id }) => previewBatch.includes(id));
	write(root, 'scripts/release/inventory.json', { schemaVersion: 1, units });
	const current = { [violet]: '0.2.0-preview.8', [fast]: '3.1.4-preview.1' };
	for (const { id, distributions } of units) {
		for (const { manifest, name, initialVersion } of distributions) {
			write(root, manifest, {
				name,
				version: current[name] ?? initialVersion,
				...(name === violet ? { peerDependencies: { [fast]: 'workspace:^' } } : {}),
			});
		}
		write(root, `.changeset/${id}.md`, `---\n"${distributions[0].name}": patch\n---\n\n${id}\n`);
	}
	write(root, '.changeset/config.json', {});
	shell(root, 'git', ['init', '-b', 'main']);
	commit(root);
	const registryEvidence = [{ registry: 'npm', name: fast, versions: [current[fast]] }];
	return { root, registryEvidence, route: 'npm-prerelease' };
}

test('the route includes extra previews while explicit Violet selection isolates one package', (t) => {
	const options = previewFixture(t);
	const batch = selectRelease(options);
	assert.deepEqual(batch.selectedUnits, previewBatch);
	assert.equal(batch.distributions.length, 15);
	const selected = selectRelease({ ...options, selectedUnits: ['violet-elements'] });
	assert.deepEqual(selected.selectedUnits, ['violet-elements']);
	assert.deepEqual(
		selected.distributions.map(({ name }) => name),
		[violet]
	);
	assert.deepEqual(
		selected.fragments.map(({ file }) => file),
		[violetFragment]
	);
	assert.throws(
		() => selectRelease({ ...options, selectedUnits: ['violet-elements', 'violet-elements'] }),
		/distinct release units/
	);
});

test('Violet alone requires a published FAST peer and cannot split a coordinated patch', (t) => {
	const options = { ...previewFixture(t), selectedUnits: ['violet-elements'] };
	const oldPeer = [{ registry: 'npm', name: fast, versions: ['3.1.4-preview.0'] }];
	for (const registryEvidence of [[], oldPeer]) {
		assert.throws(
			() => selectRelease({ ...options, registryEvidence }),
			/Unsatisfied prerequisite @lushly-dev\/fast-element@\^3\.1\.4-preview\.1/
		);
	}
	const pair = selectRelease({
		...options,
		registryEvidence: oldPeer,
		selectedUnits: ['fast-element', 'violet-elements'],
	});
	assert.deepEqual(
		pair.distributions.map(({ name }) => name),
		[fast, violet]
	);

	// The shared fragment on 460328c3 still requires both units even with the peer available.
	write(options.root, grid, `---\n"${fast}": patch\n"${violet}": patch\n---\n\nGrid\n`);
	assert.throws(() => selectRelease(options), /Incomplete coordinated release fragment/);
});

test('the closed-window check covers breaks both inside and outside the Violet plan', (t) => {
	const options = previewFixture(t);
	const { root } = options;
	const inventory = loadInventory(root);
	const holds = () => checkMajorWindows({ root, inventory, fragments: parseFragments(root) });
	assert.deepEqual(holds(), []);
	for (const name of [fast, violet]) {
		write(root, '.changeset/held.md', `---\n"${name}": major\n---\n\nBreaking change\n`);
		const plan = selectRelease({ ...options, selectedUnits: ['violet-elements'] });
		assert.equal(
			plan.fragments.some(({ file }) => file === '.changeset/held.md'),
			name === violet
		);
		const problems = holds();
		assert.equal(problems.length, 1);
		assert.ok(problems[0].message.includes(name));
	}
});

test('a retry refuses a changed, missing or added fragment and a different reviewed revision', (t) => {
	const options = { ...previewFixture(t), selectedUnits: ['violet-elements'] };
	const { root } = options;
	const plan = selectRelease(options);
	const inventory = loadInventory(root);
	const retry = (proposal = plan) =>
		versionSelected({ root, plan: proposal, inventory, invoke: assert.fail });
	assert.throws(() => retry({ ...plan, selectedUnits: previewBatch }), /Stale version plan/);
	const original = readFileSync(join(root, violetFragment), 'utf8');
	write(root, violetFragment, `${original}Changed text\n`);
	assert.throws(retry, /Stale version plan/);
	rmSync(join(root, violetFragment));
	assert.throws(retry, /Stale version plan/);
	write(root, violetFragment, original);
	write(root, '.changeset/extra.md', original);
	assert.throws(retry, /Stale version plan/);
	rmSync(join(root, '.changeset/extra.md'));
	assert.equal(selectRelease(options).digest, plan.digest);
	commit(root); // Same tree, different HEAD.
	assert.throws(retry, /Stale version plan/);
});

test('an extra package write aborts atomically and the same preview can retry without widening', (t) => {
	const options = { ...previewFixture(t), selectedUnits: ['violet-elements'] };
	const { root } = options;
	const inventory = loadInventory(root);
	const plan = selectRelease(options);
	const [{ manifest }] = plan.distributions;
	const attempt = (invoke) => versionSelected({ root, plan, inventory, invoke });
	// Simulate Changesets in the disposable candidate only. No CLI or registry access.
	const candidateOutput = (dir) =>
		write(dir, manifest, { ...read(dir, manifest), version: '0.2.0-preview.9' });
	const other = inventory.units.find(({ id }) => id === 'specimen-cli').distributions[0];
	assert.throws(
		() =>
			attempt((dir) => {
				candidateOutput(dir);
				write(dir, other.manifest, { ...read(dir, other.manifest), version: '2.2.0-preview.6' });
			}),
		/wrote outside selected release/
	);
	assert.equal(shell(root, 'git', ['status', '--porcelain']), '');
	assert.equal(selectRelease(options).digest, plan.digest);
	const result = attempt(candidateOutput);
	assert.deepEqual(result.changed.sort(), [violetFragment, manifest].sort());
	assert.deepEqual(
		shell(root, 'git', ['diff', '--name-only']).trim().split('\n').sort(),
		[violetFragment, manifest].sort()
	);
	assert.deepEqual(
		selectRelease({ ...options, selectedUnits: undefined }).selectedUnits,
		previewBatch.filter((id) => id !== 'violet-elements')
	);
	assert.throws(() => attempt(candidateOutput), /Stale version plan/);

	saveIntent(root, result.selectedUnits);
	commit(root);
	const intent = readIntent(root);
	assert.deepEqual(
		intent.distributions.map(({ name, version }) => [name, version]),
		[[violet, '0.2.0-preview.9']]
	);
	const registry = (name) => ({ registry: 'npm', name, versions: ['0.2.0-preview.9'] });
	assert.deepEqual(intentStatus({ root, registry }), {
		publishable: false,
		state: 'fulfilled',
		selectedUnits: ['violet-elements'],
	});
});

const grid = '.changeset/violet-data-grid-virtualization-perf.md';
const pair = ['fast-element', 'violet-elements'];
const head = (root) => shell(root, 'git', ['rev-parse', 'HEAD']).trim();

const adaptations = 'foundations/fast-af/provenance/adaptations.json';
function copySnapshot(t, root, gitEnv) {
	const dir = mkdtempSync(join(tmpdir(), 'afd-paired-snapshot-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	shell(
		root,
		'git',
		['clone', '--quiet', '--no-local', root, dir],
		gitEnv ? { env: { ...process.env, ...gitEnv } } : {}
	);
	return dir;
}

// Independently construct both sides of the proposed diff. Never run version or publish.
function pairedFixture(t, { editSource, editOutput, violetMinor = false, gitEnv } = {}) {
	const { root } = previewFixture(t);
	const inventory = loadInventory(root);
	const targets = reportTargets(root, inventory, pair);
	// Match the repository's LF policy inside synthetic fixture repos so cloned checkouts keep
	// LF bytes under Windows core.autocrlf=true without weakening raw-byte FAST provenance checks.
	write(root, '.gitattributes', '* text=auto eol=lf\n');
	write(root, '.gitignore', 'node_modules/\n');
	write(root, 'package.json', { name: 'fixture', private: true });
	write(
		root,
		'pnpm-workspace.yaml',
		`packages:\n${inventory.units
			.flatMap(({ distributions }) =>
				distributions.map(({ manifest }) => `  - ${dirname(manifest)}`)
			)
			.join('\n')}\n`
	);
	write(root, grid, `---\n"${fast}": patch\n"${violet}": patch\n---\n\nGrid\n`);
	for (const { name, dir } of targets) {
		write(
			root,
			`${dir}/CHANGELOG.md`,
			`# ${name}\n\n## ${read(root, `${dir}/package.json`).version}\n\nPrior release\n`
		);
		const file = `${dir}/package.json`;
		write(root, file, { ...read(root, file), exports: { '.': { types: './dist/index.d.ts' } } });
		write(root, `${dir}/tsconfig.json`, {
			compilerOptions: { rootDir: './src', outDir: './dist', types: [], lib: ['ES2022'] },
			include: ['src'],
		});
		write(root, `${dir}/src/index.ts`, 'export type State = "on" | "off";\n');
	}
	const reports = () => {
		for (const target of targets)
			write(root, reportPath(target.name), generateReport(root, target, targets));
	};
	// Introduce each version separately, before API reports existed.
	const files = targets.map(({ dir }) => `${dir}/package.json`);
	const currentManifests = files.map((file) => read(root, file));
	for (const [i, file] of files.entries())
		write(root, file, {
			...currentManifests[i],
			version: ['3.1.4-preview.0', '0.2.0-preview.7'][i],
		});
	commit(root);
	const baselines = {};
	const baseline = {};
	for (const [i, id] of pair.entries()) {
		write(root, files[i], currentManifests[i]);
		commit(root);
		baseline[id] = head(root);
		baselines[id] = copySnapshot(t, root, gitEnv);
	}
	reports();
	if (violetMinor) {
		write(root, violetFragment, `---\n"${violet}": minor\n---\n\nAdd a state\n`);
		write(root, `${targets[1].dir}/src/index.ts`, 'export type State = "on" | "off" | "mixed";\n');
		reports();
	}
	editSource?.(root, targets, inventory, reports);
	write(root, adaptations, { files: [] });
	write(root, 'foundations/fast-af/provenance/provenance.json', { records: { adaptations: {} } });
	recordProvenance(root, 'fast-af', 'Fixture');
	const records = read(root, adaptations);
	for (const row of records.files) row.import_classification = 'modified-after-staging';
	write(root, adaptations, records);
	commit(root);
	const revision = head(root);
	const candidate = copySnapshot(t, root, gitEnv);
	const fragments = parseFragments(root)
		.filter(({ units }) => units.some((id) => pair.includes(id)))
		.map(({ file, hash }) => ({ file, hash }));
	for (const { file } of fragments) rmSync(join(candidate, file));
	const packages = targets.map(({ name, dir }, i) => {
		const manifest = `${dir}/package.json`;
		const current = read(root, manifest);
		const newVersion = ['3.1.4-preview.2', '0.2.0-preview.9'][i];
		write(candidate, manifest, { ...current, version: newVersion });
		const log = `${dir}/CHANGELOG.md`;
		const previous = readFileSync(join(root, log), 'utf8');
		write(candidate, log, previous.replace('## ', `## ${newVersion}\n\n- Grid\n\n## `));
		return {
			name,
			version: current.version,
			newVersion,
			type: name === violet && violetMinor ? 'minor' : 'patch',
		};
	});
	recordProvenance(
		candidate,
		'fast-af',
		'Versioned for release by pnpm version-packages (fast-element, violet-elements)'
	);
	saveIntent(candidate, pair);
	editOutput?.(candidate, targets);
	commit(candidate);
	const review = {
		revision,
		baseline,
		output: head(candidate),
		route: 'npm-prerelease',
		distTag: 'preview',
		selectedUnits: pair,
		fragments,
		packages,
		peer: '^3.1.4-preview.2',
		intentDigest: hash(readFileSync(join(candidate, '.release/npm-intent.json'))),
	};
	return { root, candidate, baselines, review };
}

test('paired preview recomputes an exact review without changing either tree or default selection', (t) => {
	const fixture = pairedFixture(t);
	const { root, candidate, review } = fixture;
	const snapshot = () => [root, candidate].map((dir) => [head(dir), sourceDigest(dir)]);
	const before = snapshot();
	const defaults = () => selectRelease({ root, route: 'npm-prerelease' });
	const batch = defaults();
	assert.deepEqual(batch.selectedUnits, previewBatch);
	assert.deepEqual(selectPairedPreview(fixture), review);
	for (const patch of [
		{ revision: review.baseline['fast-element'] },
		{ output: review.revision },
		{ baseline: 'HEAD' },
		{ selectedUnits: previewBatch },
		{ selectedUnits: pair.slice(1) },
		{ route: 'npm-main' },
		{ distTag: 'latest' },
		{ fragments: [] },
		{ fragments: review.fragments.slice(1) },
		{ fragments: [...review.fragments, review.fragments[0]] },
		{ fragments: review.fragments.map((item) => ({ ...item, hash: '0'.repeat(64) })) },
		{ packages: review.packages.slice(1) },
		{ packages: [...review.packages, review.packages[0]] },
		{ packages: review.packages.map((item) => ({ ...item, newVersion: '1.0.0' })) },
		{ peer: '*' },
		{ intentDigest: '0'.repeat(64) },
		{ unexpected: true },
	]) {
		assert.throws(
			() => selectPairedPreview({ ...fixture, review: { ...review, ...patch } }),
			/Paired preview refused/
		);
	}
	assert.deepEqual(selectPairedPreview(fixture), review);
	assert.deepEqual(defaults(), batch);
	assert.deepEqual(snapshot(), before);
	write(root, '.changeset/new.md', `---\n"${fast}": patch\n---\n\nExtra\n`);
	assert.throws(() => selectPairedPreview(fixture), /dirty checkout/);
	commit(root);
	assert.throws(() => selectPairedPreview(fixture), /unreviewed revision/);
});

test('each compatibility baseline must introduce the package version, even after a break', (t) => {
	const fixture = pairedFixture(t, {
		editSource(root, [, { dir }], _inventory, reports) {
			write(root, `${dir}/src/index.ts`, 'export type State = "off";\n');
			reports();
		},
	});
	const { review, root, baselines } = fixture;
	review.baseline['violet-elements'] = review.revision;
	baselines['violet-elements'] = root;
	assert.throws(() => selectPairedPreview(fixture), /wrong compatibility baseline/);
});

test('an ignored subdirectory cannot impersonate the reviewed baseline checkout', (t) => {
	const fixture = pairedFixture(t);
	const base = fixture.baselines['violet-elements'];
	const nested = join(base, 'node_modules');
	cpSync(join(base, 'foundations'), join(nested, 'foundations'), { recursive: true });
	fixture.baselines['violet-elements'] = nested;
	assert.throws(() => selectPairedPreview(fixture), /checkout root/);
});

test('the exact FAST provenance refresh is required and unrelated records cannot change', (t) => {
	const fixture = pairedFixture(t);
	assert.deepEqual(selectPairedPreview(fixture), fixture.review);
	const changed = pairedFixture(t, {
		editOutput(dir) {
			const records = read(dir, adaptations);
			records.files[0].import_reason = 'Replaced';
			write(dir, adaptations, records);
		},
	});
	assert.throws(() => selectPairedPreview(changed), /unexpected FAST provenance/);
});

test('an additive Violet minor can accompany a FAST patch on the same preview lines', (t) => {
	const fixture = pairedFixture(t, { violetMinor: true });
	assert.deepEqual(selectPairedPreview(fixture), fixture.review);
});

test('symlinked parent paths identify the same clean preview snapshots', (t) => {
	const fixture = pairedFixture(t);
	const dir = mkdtempSync(join(tmpdir(), 'afd-pair-link-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, 'checkout');
	symlinkSync(fixture.root, root, 'junction');
	assert.deepEqual(selectPairedPreview({ ...fixture, root }), fixture.review);
	if (process.platform !== 'win32') {
		mkdirSync(join(dir, 'snapshot')); // A distinct sibling if the path is trimmed.
		const spaced = join(dir, 'snapshot ');
		shell(dir, 'git', ['clone', '--quiet', '--no-local', fixture.root, spaced]);
		assert.deepEqual(selectPairedPreview({ ...fixture, root: spaced }), fixture.review);
	}
});

test('a consumed patch cannot become another unit’s fragment under its old path', (t) => {
	const fixture = pairedFixture(t, {
		editOutput: (dir) =>
			write(dir, grid, '---\n"@lushly-dev/specimen": major\n---\n\nRepurposed\n'),
	});
	assert.throws(() => selectPairedPreview(fixture), /unexpected candidate files/);
});

test('an exact pair cannot truncate earlier releases in a changelog', (t) => {
	const fixture = pairedFixture(t, {
		editOutput: (dir, [target]) => {
			write(dir, `${target.dir}/CHANGELOG.md`, `# ${fast}\n\n## 3.1.4-preview.2\n\n- Grid\n`);
			saveIntent(dir, pair);
		},
	});
	assert.throws(() => selectPairedPreview(fixture), /changelog history/);
});

test('a matching review cannot authorize a split, held, incompatible or expanded pair', (t) => {
	for (const [editSource, reason] of [
		[
			(root, [, { dir }]) => {
				const file = `${dir}/package.json`;
				write(root, file, { ...read(root, file), exports: {} });
			},
			/breaking manifest/,
		],
		[
			(root, [, { dir }]) => write(root, `${dir}/src/index.ts`, 'export type State = "on";\n'),
			/stale API/,
		],
		[
			(root, [, { dir }], _inventory, reports) => {
				write(root, `${dir}/src/index.ts`, 'export type State = "on" | "off" | "mixed";\n');
				reports();
			},
			/incompatible API/,
		],
		[(root) => rmSync(join(root, grid)), /missing or split/],
		[(root) => write(root, grid, `---\n"${violet}": patch\n---\n\nSplit\n`), /missing or split/],
		[
			(root) => write(root, '.changeset/fast-element.md', `---\n"${fast}": minor\n---\n\nMinor\n`),
			/incompatible bump/,
		],
		[
			(root) =>
				write(root, '.changeset/held.md', '---\n"@lushly-dev/specimen": major\n---\n\nHeld\n'),
			/major window hold/,
		],
		[
			(root) =>
				write(
					root,
					grid,
					`---\n"${fast}": patch\n"${violet}": patch\n"@lushly-dev/specimen": patch\n---\n\nMixed\n`
				),
			/Incomplete coordinated/,
		],
		[
			(root, _targets, inventory) => {
				const { manifest } = inventory.units.find(({ id }) => id === 'specimen-cli')
					.distributions[0];
				write(root, manifest, { ...read(root, manifest), dependencies: { [fast]: 'workspace:*' } });
			},
			/extra dependent/,
		],
		[
			(root, [, { dir }]) => {
				const file = `${dir}/package.json`;
				write(root, file, { ...read(root, file), peerDependencies: { [fast]: '^4.0.0' } });
			},
			/Unsatisfied prerequisite/,
		],
		[
			(root, [, { dir }], _inventory, reports) => {
				write(root, `${dir}/src/index.ts`, 'export type State = "on";\n');
				reports();
			},
			/incompatible API/,
		],
	]) {
		const fixture = pairedFixture(t, { editSource });
		assert.throws(() => selectPairedPreview(fixture), reason);
	}
});

test('paired preview refuses a breaking API difference even when review lists it (#5622)', (t) => {
	const fixture = pairedFixture(t, {
		editSource(root, [, { dir }], _inventory, reports) {
			write(root, `${dir}/src/index.ts`, 'export type State = "on";\n');
			reports();
		},
	});
	const reviewWithBreaks = {
		...fixture.review,
		apiDifferences: [
			{
				package: violet,
				entryPoint: '.',
				member: 'State',
				change: 'changed',
				before: "export type State = 'on' | 'off';",
				after: "export type State = 'on';",
			},
		],
	};
	assert.throws(
		() => selectPairedPreview({ ...fixture, review: reviewWithBreaks }),
		/Paired preview refused: review mismatch/
	);
});

test('paired refresh refuses unrelated edits, incorrect outputs and widened intents', (t) => {
	for (const [editOutput, reason] of [
		[
			(dir, [, target]) => {
				const file = `${target.dir}/CHANGELOG.md`;
				write(dir, file, readFileSync(join(dir, file), 'utf8').replace('- Grid', ''));
				saveIntent(dir, pair);
			},
			/missing or ambiguous changelog entry/,
		],
		[
			(dir) => write(dir, violetFragment, `---\n"${violet}": patch\n---\n\nLeft over\n`),
			/unconsumed fragment/,
		],
		[(dir) => rmSync(join(dir, '.changeset/specimen.md')), /unexpected candidate files/],
		[
			(dir, [target]) => {
				const file = `${target.dir}/package.json`;
				write(dir, file, { ...read(dir, file), version: '3.1.4-preview.3' });
				saveIntent(dir, pair);
			},
			/unexpected manifest output/,
		],
		[(dir) => saveIntent(dir, previewBatch), /wrong intent units/],
		[
			(dir, [target]) => rmSync(join(dir, target.dir, 'CHANGELOG.md')),
			/unexpected candidate files/,
		],
	]) {
		const fixture = pairedFixture(t, { editOutput });
		const before = sourceDigest(fixture.candidate);
		assert.throws(() => selectPairedPreview(fixture), reason);
		assert.equal(sourceDigest(fixture.candidate), before);
	}
});

test('paired refresh preserves LF bytes under core.autocrlf=true while still refusing altered provenance, unrelated edits and widened intents', (t) => {
	const gitEnv = {
		GIT_CONFIG_COUNT: '1',
		GIT_CONFIG_KEY_0: 'core.autocrlf',
		GIT_CONFIG_VALUE_0: 'true',
	};
	const valid = pairedFixture(t, { gitEnv });
	const fastDir = dirname(
		loadInventory(valid.root).units.find(({ id }) => id === 'fast-element').distributions[0]
			.manifest
	);
	for (const file of ['tsconfig.json', 'src/index.ts', 'package.json', 'CHANGELOG.md']) {
		const bytes = readFileSync(join(valid.candidate, fastDir, file));
		assert.equal(bytes.includes('\r\n'), false, `${file} should keep LF checkout bytes`);
	}
	assert.deepEqual(selectPairedPreview(valid), valid.review);

	for (const [editOutput, reason] of [
		[
			(dir, [target]) => {
				const source = `${target.dir}/src/index.ts`;
				const text = readFileSync(join(dir, source), 'utf8').replace(/\r?\n/g, '\r\n');
				write(dir, source, text);
				recordProvenance(
					dir,
					'fast-af',
					'Versioned for release by pnpm version-packages (fast-element, violet-elements)'
				);
			},
			/unexpected FAST provenance/,
		],
		[
			(dir) => {
				const records = read(dir, adaptations);
				records.files[0].import_reason = 'Tampered';
				write(dir, adaptations, records);
			},
			/unexpected FAST provenance/,
		],
		[(dir) => write(dir, 'unrelated.txt', 'extra\n'), /unexpected candidate files/],
		[(dir) => saveIntent(dir, previewBatch), /wrong intent units/],
	]) {
		const fixture = pairedFixture(t, { editOutput, gitEnv });
		assert.throws(() => selectPairedPreview(fixture), reason);
	}
});

test('a prerelease releases first; the main route waits for the next run', (t) => {
	const f = fixture(t);
	const { plan } = version(f);
	assert.equal(plan.route, 'npm-prerelease');
	assert.deepEqual(plan.selectedUnits, ['d', 'p']);
	assert.equal(versions(f).m, '1.0.0');
	assert.equal(existsSync(join(f.root, '.changeset/main.md')), true);
	const next = selectRelease({ root: f.root, registryEvidence: f.evidence });
	assert.equal(next.route, 'npm-main');
	assert.deepEqual(next.selectedUnits, ['m']);
	version(f);
	assert.deepEqual(versions(f), {
		p: '2.2.0-preview.0',
		h: '2.2.0-preview.0',
		d: '2.2.0-preview.0',
		m: '1.0.1',
	});
});

test('a preview versions from its seed, counts on, and keeps its ranges without a major bump', (t) => {
	const f = fixture(t);
	const { plan, result } = version(f);
	assert.equal(plan.route, 'npm-prerelease');
	assert.deepEqual(result.selectedUnits, ['d', 'p']);
	assert.deepEqual(versions(f), {
		p: '2.2.0-preview.0',
		h: '2.2.0-preview.0',
		d: '2.2.0-preview.0',
		m: '1.0.0',
	});
	// Prerelease mode is entered for the run only, and the fragments it applied are consumed.
	// Changesets 3 moves applied prerelease fragments to .changeset/pre; none of it is kept.
	assert.equal(existsSync(join(f.root, '.changeset/pre.json')), false);
	assert.equal(existsSync(join(f.root, '.changeset/pre')), false);
	assert.equal(existsSync(join(f.root, '.changeset/preview.md')), false);
	assert.equal(existsSync(join(f.root, '.changeset/main.md')), true);
	assert.deepEqual(readIntent(f.root).selectedUnits, ['d', 'p']);

	write(f.root, '.changeset/again.md', '---\n"@fixture/p": minor\n---\n\nAgain\n');
	commit(f.root);
	version(f, 'npm-prerelease');
	const after = versions(f);
	assert.equal(after.p, '2.2.0-preview.1');
	assert.equal(after.h, '2.2.0-preview.1');
	// A minor core preview stays within its dependent's peer range, so the dependent is not made major.
	assert.equal(after.d, '2.2.0-preview.0');
	assert.equal(
		read(f.root, 'packages/d/package.json').peerDependencies['@fixture/p'],
		'^2.2.0-preview'
	);
});

test('a prerelease refuses Changesets prerelease state it did not create', (t) => {
	const f = fixture(t);
	write(f.root, '.changeset/pre/stale.md', '---\n"@fixture/p": major\n---\n\nStale\n');
	commit(f.root);
	const before = versions(f);
	assert.throws(
		() => version(f, 'npm-prerelease'),
		/Unexpected directory in release fragment storage: \.changeset\/pre/
	);
	assert.deepEqual(versions(f), before);
});

// versionSelected itself reads the version hold, so no caller can version past it (#5308).
test('versionSelected refuses a major with no open window before it writes a file', (t) => {
	const f = fixture(t);
	write(f.root, '.changeset/preview.md', '---\n"@fixture/p": major\n---\n\nP\n');
	commit(f.root);
	const before = versions(f);
	assert.throws(() => version(f, 'npm-prerelease'), /Release held by the major windows/);
	assert.deepEqual(versions(f), before);
	assert.equal(existsSync(join(f.root, '.changeset/preview.md')), true);
});

// The peer-range rule is read once the major windows let a major through, so these open one.
function openWindows(root, ids) {
	write(root, 'scripts/release/major-windows.json', {
		schemaVersion: 1,
		minimumGapDays: 56,
		units: Object.fromEntries(
			ids.map((id, epic) => [
				id,
				{ epic: epic + 1, open: { major: 3, epic: epic + 1, waiver: 'fixture' } },
			])
		),
	});
}

// Changesets 3 bumps a dependent that leaves its peer range by patch and narrows the range.
test('a release that narrows a peer range without a major of the dependent is refused', (t) => {
	const f = fixture(t);
	write(
		f.root,
		'.changeset/preview.md',
		'---\n"@fixture/p": major\n"@fixture/d": patch\n---\n\nP\n'
	);
	openWindows(f.root, ['p']);
	commit(f.root);
	const before = versions(f);
	assert.throws(
		() => version(f, 'npm-prerelease'),
		/@fixture\/d .* changes its peer range on @fixture\/p without a major bump/
	);
	assert.deepEqual(versions(f), before);
	assert.equal(existsSync(join(f.root, '.changeset/preview.md')), true);
});

test('a release that narrows a peer range ships with a major of the dependent', (t) => {
	const f = fixture(t);
	write(
		f.root,
		'.changeset/preview.md',
		'---\n"@fixture/p": major\n"@fixture/d": major\n---\n\nP\n'
	);
	openWindows(f.root, ['p', 'd']);
	commit(f.root);
	version(f, 'npm-prerelease');
	assert.equal(versions(f).p, '3.0.0-preview.0');
	assert.equal(versions(f).d, '3.0.0-preview.0');
	assert.equal(
		read(f.root, 'packages/d/package.json').peerDependencies['@fixture/p'],
		'^3.0.0-preview.0'
	);
});

test('a prerelease plan publishes under its own tag and refuses another', (t) => {
	const f = fixture(t);
	version(f, 'npm-prerelease');
	const args = {
		root: f.root,
		registryEvidence: f.evidence,
		artifactsDirectory: f.artifacts,
		pack: (directory, destination) =>
			shell(directory, 'pnpm', ['pack', '--pack-destination', destination], {
				env: { ...process.env, ...PNPM_NO_INSTALL_ENV },
			}),
	};
	assert.throws(
		() => createPublishPlan({ ...args, distTag: 'latest' }),
		/publishes under the preview npm tag/
	);
	assert.throws(
		() => createPublishPlan({ ...args, route: 'npm-main' }),
		/Unapproved release route npm-main/
	);
	const plan = createPublishPlan(args);
	assert.equal(plan.route, 'npm-prerelease');
	assert.equal(plan.distTag, 'preview');
	assert.deepEqual(plan.artifacts.map(({ name, version }) => `${name}@${version}`).sort(), [
		'@fixture/d@2.2.0-preview.0',
		'@fixture/h@2.2.0-preview.0',
		'@fixture/p@2.2.0-preview.0',
	]);
	const packed = plan.artifacts.find((artifact) => artifact.name === '@fixture/d');
	const manifest = JSON.parse(
		shell(f.root, tarCommand(), ['-xOzf', packed.file, 'package/package.json'])
	);
	assert.equal(manifest.dependencies['@fixture/p'], '^2.2.0-preview.0');
});

test('a preview seed cannot be planned for publication', (t) => {
	const f = fixture(t);
	saveIntent(f.root, ['d', 'p']);
	commit(f.root);
	assert.throws(
		() =>
			createPublishPlan({
				root: f.root,
				registryEvidence: f.evidence,
				artifactsDirectory: f.artifacts,
			}),
		/publishes only x\.y\.z-preview\.N versions: @fixture\/d@2\.2\.0-preview/
	);
	assert.equal(existsSync(f.artifacts), false);
});

test('a plan refuses a package npm does not have, so the run stops before it claims the release', (t) => {
	const f = fixture(t);
	version(f, 'npm-prerelease');
	const evidence = join(f.root, '..', 'evidence.json');
	const plan = join(f.root, '..', 'plan.json');
	const run = () =>
		main(['plan', '--root', f.root, '--registry-evidence', evidence, '--plan', plan]);
	write(f.root, '../evidence.json', f.evidence);
	assert.throws(
		run,
		/npm has no package @fixture\/d, @fixture\/h, @fixture\/p; trusted publishing/
	);
	assert.equal(existsSync(plan), false);
	// A placeholder makes the name exist; its version satisfies no range, so it changes nothing else.
	write(f.root, '../evidence.json', placeheld(f.evidence));
	run();
	assert.equal(JSON.parse(readFileSync(plan, 'utf8')).distTag, 'preview');
});

/** Each name as the maintainer creates it: placeholder versions, `latest` on `0.0.0-bootstrap.0`. */
const placeheld = (evidence, latest = {}) =>
	evidence.map((entry) => ({
		...entry,
		versions: ['0.0.0-stage', '0.0.0-bootstrap.0'],
		distTags: {
			bootstrap: '0.0.0-bootstrap.0',
			...(entry.name in latest
				? latest[entry.name] && { latest: latest[entry.name] }
				: { latest: '0.0.0-bootstrap.0' }),
		},
	}));

// npm moves `latest` by itself only for a name without one, and a preview on `latest` is what a plain
// install resolves; so a prerelease plan stops, before any claim, unless every `latest` is stable or a
// placeholder.
test('a prerelease plan refuses a name whose latest is missing or another prerelease', (t) => {
	const f = fixture(t);
	version(f, 'npm-prerelease');
	const evidence = join(f.root, '..', 'evidence.json');
	const plan = join(f.root, '..', 'plan.json');
	const run = () =>
		main(['plan', '--root', f.root, '--registry-evidence', evidence, '--plan', plan]);
	write(
		f.root,
		'../evidence.json',
		placeheld(f.evidence, { '@fixture/d': '2.2.0-preview.0', '@fixture/h': null })
	);
	assert.throws(
		run,
		/needs npm's latest tag on a stable version or the 0\.0\.0 placeholder: @fixture\/d@2\.2\.0-preview\.0, @fixture\/h has none\. The maintainer moves it/
	);
	assert.equal(existsSync(plan), false);
	// A tag that is not a version is refused too, rather than read as stable.
	write(f.root, '../evidence.json', placeheld(f.evidence, { '@fixture/d': 'garbage' }));
	assert.throws(run, /placeholder: @fixture\/d@garbage \(invalid\)\. The maintainer moves it/);
	assert.equal(existsSync(plan), false);
	// A stable `latest` stays where it is: the upload names only `preview`.
	write(f.root, '../evidence.json', placeheld(f.evidence, { '@fixture/d': '2.1.0' }));
	run();
	assert.equal(JSON.parse(readFileSync(plan, 'utf8')).distTag, 'preview');
});

// A published package's peer on a workspace package still in preview takes `workspace:^` (or `~`; never
// `*`, which packs an exact pin), so its
// floor is the version it was built against when it packs: a bare `^x.y.z-preview` admits earlier
// previews whose API its new code calls (#1066). A preview line may raise a floor without a major.
test("an admitted package's peer on a workspace package in preview is a workspace range", () => {
	const inventory = loadInventory(repository);
	const npm = inventory.units.flatMap((unit) =>
		unit.distributions
			.filter((entry) => entry.registry === 'npm')
			.map((entry) => ({ ...entry, admitted: unit.state === 'admitted' }))
	);
	const versions = new Map(
		npm.map((entry) => [entry.name, read(repository, entry.manifest).version])
	);
	const loose = npm
		.filter((entry) => entry.admitted)
		.flatMap((entry) =>
			Object.entries(read(repository, entry.manifest).peerDependencies ?? {})
				.filter(([name]) => versions.get(name)?.includes('-'))
				.filter(([, range]) => !/^workspace:[~^]$/.test(range))
				.map(([name, range]) => `${entry.name} -> ${name}@${range}`)
		);
	assert.deepEqual(loose, []);
});

test('only a prerelease plan reads latest; the main route publishes onto it', () => {
	const evidence = [
		{
			registry: 'npm',
			name: '@fixture/m',
			versions: ['1.0.0'],
			distTags: { latest: '1.1.0-preview.0' },
		},
	];
	const plan = (route) => ({
		route,
		distTag: route === 'npm-main' ? 'latest' : 'preview',
		artifacts: [{ name: '@fixture/m' }],
	});
	assert.doesNotThrow(() => assertLatestNotPrerelease(plan('npm-main'), evidence));
	assert.throws(
		() => assertLatestNotPrerelease(plan('npm-prerelease'), evidence),
		/@fixture\/m@1\.1\.0-preview\.0\. The maintainer/
	);
	// A placeholder and a stable version both pass.
	for (const latest of ['0.0.0-bootstrap.0', '2.0.0'])
		assert.doesNotThrow(() =>
			assertLatestNotPrerelease(plan('npm-prerelease'), [{ ...evidence[0], distTags: { latest } }])
		);
});

test("registry evidence reads npm view's versions and dist-tags, and a 404 as an absent name", () => {
	assert.deepEqual(
		registryView(
			'@x/a',
			JSON.stringify({
				versions: ['1.0.0', '1.1.0-preview.0'],
				'dist-tags': { latest: '1.0.0', preview: '1.1.0-preview.0' },
			})
		),
		{
			registry: 'npm',
			name: '@x/a',
			versions: ['1.0.0', '1.1.0-preview.0'],
			distTags: { latest: '1.0.0', preview: '1.1.0-preview.0' },
		}
	);
	// One published version prints as a string, and a missing dist-tags field reads as none.
	assert.deepEqual(registryView('@x/b', JSON.stringify({ versions: '0.0.0-bootstrap.0' })), {
		registry: 'npm',
		name: '@x/b',
		versions: ['0.0.0-bootstrap.0'],
		distTags: {},
	});
	assert.throws(() => registryView('@x/c', '["1.0.0"]'), /Unexpected registry view for @x\/c/);
	assert.deepEqual(
		registryMiss('@x/d', JSON.stringify({ error: { code: 'E404', summary: 'Not found' } })),
		{
			registry: 'npm',
			name: '@x/d',
			versions: [],
			distTags: {},
		}
	);
	// Any other failure is not evidence: the caller fails closed.
	assert.equal(registryMiss('@x/e', JSON.stringify({ error: { code: 'E500' } })), null);
	assert.equal(registryMiss('@x/f', 'npm error network'), null);
});
