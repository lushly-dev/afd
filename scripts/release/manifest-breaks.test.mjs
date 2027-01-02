import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
// A namespace import, so this file still loads against a copy without the later exports.
import * as breaks from './manifest-breaks.mjs';

const { breakingBumps, checkManifestBreaks, manifestBreaks, versionCrossed } = breaks;

const script = join(dirname(fileURLToPath(import.meta.url)), 'manifest-breaks.mjs');

const SERVER = '@fixture/server';
const CLI = '@fixture/cli';
const ZERO = '@fixture/preview';

function inventory() {
	const unit = (id, distributions, state = 'admitted') => ({
		id,
		protocol: 'npm-changesets',
		sourceRevision: '0000000',
		authority: 'github: fixture/fixture',
		state,
		routes: ['npm-main'],
		gates: ['pnpm check'],
		distributions: distributions.map(([name, manifest]) => ({
			name,
			registry: 'npm',
			manifest,
			format: 'npm',
		})),
	});
	return {
		schemaVersion: 1,
		storages: [{ path: '.changeset', protocol: 'npm-changesets' }],
		units: [
			unit('fixture-npm', [
				[SERVER, 'packages/server/package.json'],
				[CLI, 'packages/cli/package.json'],
			]),
			unit('fixture-preview', [[ZERO, 'packages/preview/package.json']]),
			unit('fixture-quarantined', [['@fixture/held', 'packages/held/package.json']], 'quarantined'),
		],
	};
}

const base = {
	[SERVER]: {
		name: SERVER,
		version: '2.5.0',
		type: 'module',
		main: './dist/index.js',
		module: './dist/index.mjs',
		types: './dist/index.d.ts',
		exports: {
			'.': { types: './dist/index.d.ts', import: './dist/index.js' },
			'./define': { import: './dist/define.js' },
		},
		engines: { node: '>=22' },
		dependencies: { yaml: '^2.9.1', zod: '^4.6.6' },
		peerDependencies: { '@fixture/core': '^2.0.0', vitest: '>=1.0.0' },
		peerDependenciesMeta: { vitest: { optional: true } },
	},
	[CLI]: {
		name: CLI,
		version: '2.5.0',
		type: 'module',
		bin: { afd: './dist/bin.js' },
		peerDependencies: { [SERVER]: 'workspace:^' },
	},
	[ZERO]: { name: ZERO, version: '0.3.0-preview.8', type: 'module', exports: './dist/index.js' },
	'@fixture/held': { name: '@fixture/held', version: '0.1.0', type: 'module' },
};

const paths = {
	[SERVER]: 'packages/server/package.json',
	[CLI]: 'packages/cli/package.json',
	[ZERO]: 'packages/preview/package.json',
	'@fixture/held': 'packages/held/package.json',
};

const clone = (value) => JSON.parse(JSON.stringify(value));

/**
 * A fixture tree whose base is `baseManifests` and head is that changed by `edit`, with
 * `fragments` at the head and `baseFragments` (file name to text) at the base.
 */
function fixture(
	t,
	edit = () => {},
	fragments = {},
	{ baseFragments = {}, baseManifests = base, fixed = false } = {}
) {
	const root = mkdtempSync(join(tmpdir(), 'afd-manifest-breaks-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const head = clone(baseManifests);
	edit(head);
	mkdirSync(join(root, 'scripts/release'), { recursive: true });
	const listed = inventory();
	listed.units[0].fixed = fixed;
	writeFileSync(join(root, 'scripts/release/inventory.json'), JSON.stringify(listed));
	mkdirSync(join(root, '.changeset'));
	for (const [file, text] of Object.entries(fragments))
		writeFileSync(join(root, '.changeset', file), text);
	for (const [name, path] of Object.entries(paths)) {
		if (!head[name]) continue;
		mkdirSync(join(root, dirname(path)), { recursive: true });
		writeFileSync(join(root, path), `${JSON.stringify(head[name], null, '\t')}\n`);
	}
	const byPath = Object.fromEntries(Object.entries(paths).map(([name, path]) => [path, name]));
	const readBase = (path) => {
		if (path.startsWith('.changeset/'))
			return baseFragments[path.slice('.changeset/'.length)] ?? null;
		return baseManifests[byPath[path]] ? JSON.stringify(baseManifests[byPath[path]]) : null;
	};
	// Every base fragment counts as changed or deleted here; unchanged ones are tested through git.
	const changedAtBase = (dir) =>
		dir === '.changeset/' ? Object.keys(baseFragments).map((file) => `.changeset/${file}`) : [];
	return { root, readBase, changedAtBase };
}

const fragment = (name, type) => `---\n"${name}": ${type}\n---\n\nA change.\n`;

function run(t, edit, fragments, options) {
	const { root, readBase, changedAtBase } = fixture(t, edit, fragments, options);
	return checkManifestBreaks({ root, readBase, changedAtBase });
}

// Each rule: the planted break fails naming the manifest, field and fragment; the same change
// with a breaking fragment passes; a nearby change that breaks nothing (the control) passes too.
const rules = [
	{
		rule: 'a required peer added',
		field: 'peerDependencies.react',
		plant: (h) => {
			h[SERVER].peerDependencies.react = '^19.0.0';
		},
		control: (h) => {
			h[SERVER].peerDependencies.react = '^19.0.0';
			h[SERVER].peerDependenciesMeta.react = { optional: true };
		},
	},
	{
		rule: 'an optional peer made required',
		field: 'peerDependencies.vitest',
		plant: (h) => {
			delete h[SERVER].peerDependenciesMeta.vitest;
		},
		control: (h) => {
			h[SERVER].peerDependenciesMeta.vitest = { optional: true };
		},
	},
	{
		rule: 'a peer range narrowed',
		field: 'peerDependencies.@fixture/core',
		plant: (h) => {
			h[SERVER].peerDependencies['@fixture/core'] = '^2.5.0';
		},
		control: (h) => {
			h[SERVER].peerDependencies['@fixture/core'] = '^2.0.0 || ^3.0.0';
		},
	},
	{
		rule: 'a workspace peer narrowed to an explicit range',
		field: `peerDependencies.${SERVER}`,
		plant: (h) => {
			h[CLI].peerDependencies[SERVER] = 'workspace:^2.6.0';
		},
		control: (h) => {
			h[CLI].peerDependencies[SERVER] = 'workspace:^2.0.0';
		},
	},
	{
		rule: 'a dependency moved to peerDependencies',
		field: 'peerDependencies.zod',
		plant: (h) => {
			delete h[SERVER].dependencies.zod;
			h[SERVER].peerDependencies.zod = '^4.6.6';
		},
		control: (h) => {
			h[SERVER].dependencies.zod = '^4.0.0';
		},
	},
	{
		rule: 'engines.node raised',
		field: 'engines.node',
		plant: (h) => {
			h[SERVER].engines.node = '>=24';
		},
		control: (h) => {
			h[SERVER].engines.node = '>=20';
		},
	},
	{
		rule: 'an exports subpath removed',
		field: 'exports',
		plant: (h) => {
			delete h[SERVER].exports['./define'];
		},
		control: (h) => {
			h[SERVER].exports['./direct'] = { import: './dist/direct.js' };
		},
	},
	{
		rule: 'an exports condition removed',
		field: 'exports',
		plant: (h) => {
			delete h[SERVER].exports['.'].types;
		},
		control: (h) => {
			h[SERVER].exports['.'].require = './dist/index.cjs';
		},
	},
	{
		rule: 'an exports map added',
		field: 'exports',
		plant: (h) => {
			h[CLI].exports = { '.': './dist/index.js' };
		},
		control: (h) => {
			h[CLI].files = ['dist'];
		},
	},
	{
		rule: 'main removed',
		field: 'main',
		plant: (h) => {
			delete h[SERVER].main;
		},
		control: (h) => {
			h[SERVER].main = './dist/main.js';
		},
	},
	{
		rule: 'module removed',
		field: 'module',
		plant: (h) => {
			delete h[SERVER].module;
		},
		control: (h) => {
			h[SERVER].module = './dist/server.mjs';
		},
	},
	{
		rule: 'types removed',
		field: 'types',
		plant: (h) => {
			delete h[SERVER].types;
		},
		control: (h) => {
			delete h[SERVER].types;
			h[SERVER].typings = './dist/index.d.ts';
		},
	},
	{
		rule: 'a bin command renamed',
		field: 'bin',
		plant: (h) => {
			h[CLI].bin = { 'afd-cli': './dist/bin.js' };
		},
		control: (h) => {
			h[CLI].bin = { afd: './dist/cli.js', 'afd-cli': './dist/bin.js' };
		},
	},
	{
		rule: 'type changed',
		field: 'type',
		plant: (h) => {
			h[SERVER].type = 'commonjs';
		},
		control: (h) => {
			h[SERVER].sideEffects = false;
		},
	},
];

for (const { rule, field, plant, control } of rules) {
	const owner = field === 'bin' || field === `peerDependencies.${SERVER}` ? CLI : SERVER;
	const exportsAdded = rule === 'an exports map added';
	const name = exportsAdded ? CLI : owner;
	test(`${rule}: fails without a major fragment, naming the manifest, field and fragment`, (t) => {
		const { failures } = run(t, plant);
		assert.equal(failures.length, 1, failures.join('\n'));
		assert.ok(failures[0].startsWith(`${paths[name]}: ${field}: `), failures[0]);
		assert.ok(failures[0].includes(`no "major" fragment for "${name}"`), failures[0]);
	});
	test(`${rule}: passes with a major fragment for that package`, (t) => {
		assert.deepEqual(run(t, plant, { 'break.md': fragment(name, 'major') }).failures, []);
	});
	test(`${rule}: a minor fragment, or one for another package, is not enough`, (t) => {
		const other = name === SERVER ? CLI : SERVER;
		const { failures } = run(t, plant, {
			'minor.md': fragment(name, 'minor'),
			'other.md': fragment(other, 'major'),
		});
		assert.equal(failures.length, 1);
	});
	test(`${rule}: the control change breaks nothing`, (t) => {
		assert.deepEqual(run(t, control).failures, []);
	});
}

test('an unchanged tree compares every admitted manifest and passes; quarantined ones are skipped', (t) => {
	const { checked, failures } = run(t);
	assert.deepEqual(failures, []);
	assert.deepEqual(checked.sort(), [paths[CLI], paths[ZERO], paths[SERVER]].sort());
});

test('a 0.x prerelease line needs a major: its minor stays inside the old caret range', (t) => {
	const plant = (h) => {
		h[ZERO].exports = { '.': { import: './dist/index.js' } };
	};
	const failures = run(t, plant).failures;
	assert.equal(failures.length, 1);
	assert.match(failures[0], /adds no "major" fragment for "@fixture\/preview"/);
	assert.equal(run(t, plant, { 'zero.md': fragment(ZERO, 'minor') }).failures.length, 1);
	assert.deepEqual(run(t, plant, { 'zero.md': fragment(ZERO, 'major') }).failures, []);
});

test('a 0.x release line records a break with a minor or a major', (t) => {
	const released = clone(base);
	released[ZERO].version = '0.3.0';
	const plant = (h) => {
		h[ZERO].exports = { '.': { import: './dist/index.js' } };
	};
	const options = { baseManifests: released };
	assert.match(run(t, plant, {}, options).failures[0], /adds no "minor" or "major" fragment/);
	assert.deepEqual(run(t, plant, { 'zero.md': fragment(ZERO, 'minor') }, options).failures, []);
	assert.equal(run(t, plant, { 'zero.md': fragment(ZERO, 'patch') }, options).failures.length, 1);
});

test('breakingBumps and versionCrossed follow the caret range of the base version', () => {
	assert.deepEqual(breakingBumps('2.5.0'), ['major']);
	assert.deepEqual(breakingBumps('0.3.0'), ['minor', 'major']);
	assert.deepEqual(breakingBumps('0.0.3'), ['patch', 'minor', 'major']);
	assert.deepEqual(breakingBumps('0.3.0-preview.8'), ['major']);
	assert.deepEqual(breakingBumps('2.2.0-preview.11'), ['major']);
	assert.equal(versionCrossed('0.3.0', '0.4.0'), true);
	assert.equal(versionCrossed('0.3.0', '0.3.1'), false);
	assert.equal(versionCrossed('0.3.0-preview.8', '0.3.0-preview.9'), false);
	assert.equal(versionCrossed('2.5.0', '2.6.0'), false);
	assert.equal(versionCrossed('2.5.0', '3.0.0'), true);
});

test('a 0.x version pull request that left the caret range passes', (t) => {
	const released = clone(base);
	released[ZERO].version = '0.3.0';
	const { failures } = run(
		t,
		(h) => {
			h[ZERO].version = '0.4.0';
			h[ZERO].type = 'commonjs';
		},
		{},
		{ baseManifests: released }
	);
	assert.deepEqual(failures, []);
});

test('a breaking fragment already pending at the base does not record a new break', (t) => {
	const plant = (h) => {
		h[SERVER].type = 'commonjs';
	};
	const pending = fragment(SERVER, 'major');
	const { failures } = run(
		t,
		plant,
		{ 'earlier.md': pending },
		{
			baseFragments: { 'earlier.md': pending },
		}
	);
	assert.equal(failures.length, 1);
	assert.match(failures[0], /this change adds no "major" fragment/);
	// Raising an existing fragment's bump in this change records it.
	assert.deepEqual(
		run(
			t,
			plant,
			{ 'earlier.md': pending },
			{
				baseFragments: { 'earlier.md': fragment(SERVER, 'minor') },
			}
		).failures,
		[]
	);
});

test('renaming a pending breaking fragment records nothing new; a further fragment does', (t) => {
	const plant = (h) => {
		h[SERVER].type = 'commonjs';
	};
	const pending = fragment(SERVER, 'major');
	// Renamed: a.md is gone at the head, b.md holds the same bump.
	const renamed = run(t, plant, { 'b.md': pending }, { baseFragments: { 'a.md': pending } });
	assert.equal(renamed.failures.length, 1);
	// A second, new breaking fragment does record it.
	assert.deepEqual(
		run(t, plant, { 'b.md': pending, 'c.md': pending }, { baseFragments: { 'a.md': pending } })
			.failures,
		[]
	);
});

test('a line no bump leaves asks for a major and a major records it', (t) => {
	assert.deepEqual(breakingBumps('4.0.0-preview.0'), ['major']);
	assert.deepEqual(breakingBumps('0.0.0-preview.1'), ['major']);
	const line = clone(base);
	line[SERVER].version = '4.0.0-preview.0';
	const plant = (h) => {
		h[SERVER].type = 'commonjs';
	};
	const options = { baseManifests: line };
	assert.match(run(t, plant, {}, options).failures[0], /adds no "major" fragment/);
	assert.deepEqual(run(t, plant, { 'm.md': fragment(SERVER, 'major') }, options).failures, []);
});

test('in a fixed group a major fragment for another member records the break', (t) => {
	const plant = (h) => {
		h[SERVER].type = 'commonjs';
	};
	const other = { 'other.md': fragment(CLI, 'major') };
	assert.deepEqual(run(t, plant, other, { fixed: true }).failures, []);
	const unfixed = run(t, plant, other).failures;
	assert.equal(unfixed.length, 1);
	const grouped = run(t, plant, {}, { fixed: true }).failures;
	assert.match(grouped[0], /"@fixture\/server" \(or another of its fixed group\)/);
});

test('a version pull request that already moved the major passes after its fragments are consumed', (t) => {
	const { failures } = run(t, (h) => {
		h[SERVER].version = '3.0.0';
		h[SERVER].peerDependencies['@fixture/core'] = '^3.0.0';
		// CLI peers on SERVER via workspace:^, so a major version PR moves CLI's major too.
		h[CLI].version = '3.0.0';
	});
	assert.deepEqual(failures, []);
});

test('a version pull request leaves workspace:^ peers alone', (t) => {
	const { failures } = run(t, (h) => {
		h[SERVER].version = '2.6.0';
		h[CLI].version = '2.6.0';
	});
	assert.deepEqual(failures, []);
});

test('unchanged workspace:^, workspace:~, and workspace:* peers report narrowing across a major bump (#6785)', (t) => {
	const versionOf = (name, side) =>
		name === SERVER ? (side === 'before' ? '2.0.0' : '3.0.0') : null;
	for (const [spec, beforeResolved, afterResolved] of [
		['workspace:^', '^2.0.0', '^3.0.0'],
		['workspace:~', '~2.0.0', '~3.0.0'],
		['workspace:*', '2.0.0', '3.0.0'],
	]) {
		const pkg = { name: CLI, peerDependencies: { [SERVER]: spec } };
		const found = manifestBreaks(pkg, pkg, versionOf);
		assert.equal(found.length, 1, `expected narrowing for ${spec}`);
		assert.equal(found[0].field, `peerDependencies.${SERVER}`);
		assert.ok(
			found[0].change.includes(beforeResolved) && found[0].change.includes(afterResolved),
			`expected resolved ranges ${beforeResolved} and ${afterResolved} in: ${found[0].change}`
		);
	}
	// End-to-end: SERVER bumps major while CLI keeps an unchanged workspace:^ peer and stays on 2.5.0.
	const { failures } = run(t, (h) => {
		h[SERVER].version = '3.0.0';
	});
	assert.equal(failures.length, 1, failures.join('\n'));
	assert.ok(failures[0].startsWith(`${paths[CLI]}: peerDependencies.${SERVER}: `), failures[0]);
	assert.ok(failures[0].includes(`no "major" fragment for "${CLI}"`), failures[0]);
	// Adding a major fragment for CLI or bumping CLI's major too records the break.
	assert.deepEqual(
		run(
			t,
			(h) => {
				h[SERVER].version = '3.0.0';
			},
			{ 'cli-major.md': fragment(CLI, 'major') }
		).failures,
		[]
	);
	assert.deepEqual(
		run(t, (h) => {
			h[SERVER].version = '3.0.0';
			h[CLI].version = '3.0.0';
		}).failures,
		[]
	);
});

test('a package absent at the base is new and is not compared', (t) => {
	const without = clone(base);
	delete without[ZERO];
	const { root, readBase } = fixture(
		t,
		(h) => {
			h[ZERO] = { ...base[ZERO], type: 'commonjs' };
		},
		{},
		{ baseManifests: without }
	);
	const { checked, failures } = checkManifestBreaks({ root, readBase });
	assert.deepEqual(failures, []);
	assert.ok(!checked.includes(paths[ZERO]));
});

test('nothing found at the base fails rather than passes', (t) => {
	const { root } = fixture(t);
	const { checked, failures } = checkManifestBreaks({ root, readBase: () => null });
	assert.deepEqual(checked, []);
	assert.deepEqual(failures, [
		'none of the 3 admitted npm manifests was found at the merge base, so nothing was compared',
	]);
});

test('a base that cannot be read throws rather than passes', (t) => {
	const { root } = fixture(t);
	assert.throws(
		() =>
			checkManifestBreaks({
				root,
				readBase: () => {
					throw new Error('promisor remote unreachable');
				},
			}),
		/promisor remote unreachable/
	);
});

test('a base manifest that is not JSON fails', (t) => {
	const { root, readBase } = fixture(t);
	const { failures } = checkManifestBreaks({
		root,
		readBase: (path) => (path === paths[SERVER] ? '{ not json' : readBase(path)),
	});
	assert.equal(failures.length, 1);
	assert.match(failures[0], /^packages\/server\/package\.json: the base manifest is not JSON/);
});

test('a manifest made private is not compared', (t) => {
	const { checked, failures } = run(t, (h) => {
		h[SERVER].private = true;
		h[SERVER].type = 'commonjs';
	});
	assert.deepEqual(failures, []);
	assert.ok(!checked.includes(paths[SERVER]));
});

test('unchanged files are not read at the base', (t) => {
	const { root, readBase } = fixture(t, () => {}, { 'kept.md': fragment(SERVER, 'major') });
	const read = [];
	const { checked, failures } = checkManifestBreaks({
		root,
		readBase: (path) => {
			read.push(path);
			return readBase(path);
		},
		unchanged: () => true,
	});
	assert.deepEqual(failures, []);
	assert.equal(checked.length, 3);
	assert.deepEqual(read, []);
});

test('a string bin is named after the unscoped package', () => {
	assert.deepEqual(
		manifestBreaks(
			{ name: '@scope/tool', bin: './dist/bin.js' },
			{ name: '@scope/tool', bin: { 'other-tool': './dist/bin.js' } }
		),
		[{ field: 'bin', change: 'command "tool" removed or renamed' }]
	);
	assert.deepEqual(
		manifestBreaks(
			{ name: '@scope/tool', bin: './dist/bin.js' },
			{ name: '@scope/tool', bin: { tool: './dist/cli.js' } }
		),
		[]
	);
});

test('equivalent rewrites of a range are not narrowing', () => {
	const peer = (range) => ({ name: 'a', peerDependencies: { x: range } });
	assert.deepEqual(manifestBreaks(peer('^1'), peer('^1.0.0')), []);
	assert.deepEqual(manifestBreaks(peer('18 || 19'), peer('^18.0.0 || ^19.0.0')), []);
	assert.deepEqual(
		manifestBreaks(
			{ name: 'a', engines: { node: '>=22' } },
			{ name: 'a', engines: { node: '>=22.0.0' } }
		),
		[]
	);
	assert.equal(manifestBreaks(peer('^4.6.6'), peer('^4.6.7')).length, 1);
	assert.equal(manifestBreaks(peer('^2.0.0-preview.1'), peer('^2.0.0-preview.3')).length, 1);
});

test('an empty peer range cannot be compared', () => {
	const peer = (range) => ({ name: 'a', peerDependencies: { x: range } });
	for (const empty of ['', ' ', 'workspace:'])
		assert.match(manifestBreaks(peer('^1.0.0'), peer(empty))[0].change, /cannot be compared/);
});

test('a target that becomes a conditions object keeping default still resolves', () => {
	const exp = (value) => ({ name: 'a', exports: value });
	assert.deepEqual(
		manifestBreaks(
			exp({ './css': './a.css' }),
			exp({ './css': { types: './a.d.ts', default: './a.css' } })
		),
		[]
	);
	assert.deepEqual(
		manifestBreaks(
			exp({ '.': { import: './i.js' } }),
			exp({ '.': { import: { types: './i.d.ts', default: './i.js' } } })
		),
		[]
	);
	assert.equal(
		manifestBreaks(exp({ './css': './a.css' }), exp({ './css': { import: './a.css' } })).length,
		1
	);
});

test('a listed manifest missing from the tree fails rather than passes', (t) => {
	const { root, readBase } = fixture(t, (h) => {
		delete h[ZERO];
	});
	const { failures } = checkManifestBreaks({ root, readBase });
	assert.equal(failures.length, 1);
	assert.match(
		failures[0],
		/packages\/preview\/package\.json: the published manifest cannot be read/
	);
});

test('an inventory with no admitted npm distribution fails rather than passes', (t) => {
	const { root, readBase } = fixture(t);
	const empty = inventory();
	for (const unit of empty.units) unit.state = 'quarantined';
	const { failures } = checkManifestBreaks({ root, inventory: empty, readBase });
	assert.deepEqual(failures, [
		'no admitted npm distribution in scripts/release/inventory.json to compare',
	]);
});

test('a peer range that cannot be read as semver counts as a break', () => {
	const breaks = manifestBreaks(
		{ name: 'a', peerDependencies: { x: '^1.0.0' } },
		{ name: 'a', peerDependencies: { x: 'github:owner/x' } }
	);
	assert.deepEqual(breaks, [
		{
			field: 'peerDependencies.x',
			change: 'range changed from ^1.0.0 to github:owner/x, which cannot be compared',
		},
	]);
});

// #2645 made zod a peer of afd-server, afd-testing and afd-view-state and raised afd-auth's
// optional zod peer; afd-npm went to 3.0.0 on it. These are its manifests' relevant fields.
test('replaying #2645 without a major fragment fails, naming zod', () => {
	const server = manifestBreaks(
		{ name: 'server', dependencies: { yaml: '^2.9.1', zod: '^4.6.6' } },
		{ name: 'server', dependencies: { yaml: '^2.9.1' }, peerDependencies: { zod: '^4.6.6' } }
	);
	assert.deepEqual(server, [
		{
			field: 'peerDependencies.zod',
			change: 'moved from dependencies to peerDependencies (^4.6.6)',
		},
	]);
	const testing = manifestBreaks(
		{
			name: 'testing',
			dependencies: { yaml: '^2.9.0', zod: '^4.6.6' },
			peerDependencies: { vitest: '>=1.0.0' },
			peerDependenciesMeta: { vitest: { optional: true } },
		},
		{
			name: 'testing',
			dependencies: { yaml: '^2.9.0' },
			peerDependencies: { vitest: '>=1.0.0', zod: '^4.6.6' },
			peerDependenciesMeta: { vitest: { optional: true } },
		}
	);
	assert.equal(testing.length, 1);
	assert.equal(testing[0].field, 'peerDependencies.zod');
	const auth = manifestBreaks(
		{
			name: 'auth',
			peerDependencies: { zod: '^4.0.0' },
			peerDependenciesMeta: { zod: { optional: true } },
		},
		{
			name: 'auth',
			peerDependencies: { zod: '^4.6.6' },
			peerDependenciesMeta: { zod: { optional: true } },
		}
	);
	assert.deepEqual(auth, [
		{ field: 'peerDependencies.zod', change: 'range narrowed from ^4.0.0 to ^4.6.6' },
	]);
});

function git(cwd, ...args) {
	return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function cliEnv(extra = {}) {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) => !key.startsWith('GIT_') && key !== 'AFD_BASE' && key !== 'CI'
		)
	);
	return { ...env, ...extra };
}

test('the command reads the merge base from git and fails on a planted break', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'afd-manifest-breaks-git-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, 'scripts/release'), { recursive: true });
	writeFileSync(join(root, 'scripts/release/inventory.json'), JSON.stringify(inventory()));
	mkdirSync(join(root, '.changeset'));
	writeFileSync(join(root, '.changeset/README.md'), 'fragments\n');
	for (const [name, path] of Object.entries(paths)) {
		mkdirSync(join(root, dirname(path)), { recursive: true });
		writeFileSync(join(root, path), JSON.stringify(base[name]));
	}
	git(root, 'init', '-q', '-b', 'main');
	git(root, 'add', '-A');
	git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base', '--no-verify');
	git(root, 'switch', '-qc', 'change');
	const head = clone(base[SERVER]);
	delete head.dependencies.zod;
	head.peerDependencies.zod = '^4.6.6';
	writeFileSync(join(root, paths[SERVER]), JSON.stringify(head));
	const local = script;
	const failed = spawnSync(process.execPath, [local], {
		cwd: root,
		encoding: 'utf8',
		env: cliEnv(),
	});
	assert.equal(failed.status, 1, failed.stdout + failed.stderr);
	assert.match(
		failed.stderr,
		/packages\/server\/package\.json: peerDependencies\.zod: moved from dependencies/
	);
	writeFileSync(join(root, '.changeset/zod-peer.md'), fragment(SERVER, 'major'));
	const passed = spawnSync(process.execPath, [local], {
		cwd: root,
		encoding: 'utf8',
		env: cliEnv(),
	});
	assert.equal(passed.status, 0, passed.stdout + passed.stderr);
	assert.match(passed.stdout, /3 published manifests compared/);
	// Committed to the base, the fragment is pending there and no longer records a new break.
	git(root, 'switch', '-q', 'main');
	git(root, 'add', '-A');
	git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'major', '--no-verify');
	git(root, 'switch', '-qc', 'later');
	const later = clone(base[SERVER]);
	later.engines.node = '>=24';
	writeFileSync(join(root, paths[SERVER]), JSON.stringify(later));
	git(root, 'add', paths[SERVER]); // staged, not committed: still compared
	const pending = spawnSync(process.execPath, [local], {
		cwd: root,
		encoding: 'utf8',
		env: cliEnv(),
	});
	assert.equal(pending.status, 1, pending.stdout + pending.stderr);
	assert.match(pending.stderr, /engines\.node: raised from >=22 to >=24/);
	// Renaming the pending fragment does not record it either.
	git(root, 'mv', '.changeset/zod-peer.md', '.changeset/engines.md');
	const renamed = spawnSync(process.execPath, [local], {
		cwd: root,
		encoding: 'utf8',
		env: cliEnv(),
	});
	assert.equal(renamed.status, 1, renamed.stdout + renamed.stderr);
	writeFileSync(join(root, '.changeset/engines-new.md'), fragment(SERVER, 'major'));
	const recorded = spawnSync(process.execPath, [local], {
		cwd: root,
		encoding: 'utf8',
		env: cliEnv(),
	});
	assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
	// No ref has a merge base: a note locally, a failure under CI.
	const env = { AFD_BASE: 'no-such-ref' };
	git(root, 'branch', '-qm', 'main', 'trunk');
	const note = spawnSync(process.execPath, [local], {
		cwd: root,
		encoding: 'utf8',
		env: cliEnv(env),
	});
	assert.equal(note.status, 0);
	assert.match(note.stdout, /note: manifests were not compared/);
	const ci = spawnSync(process.execPath, [local], {
		cwd: root,
		encoding: 'utf8',
		env: cliEnv({ ...env, CI: 'true' }),
	});
	assert.equal(ci.status, 1);
	assert.match(ci.stderr, /manifests were not compared with their merge base/);
	// Under CI an AFD_BASE that cannot be used fails rather than falling back to another ref.
	git(root, 'branch', '-qm', 'trunk', 'main');
	const fallback = spawnSync(process.execPath, [local], {
		cwd: root,
		encoding: 'utf8',
		env: cliEnv({ ...env, CI: 'true' }),
	});
	assert.equal(fallback.status, 1, fallback.stdout + fallback.stderr);
	assert.match(fallback.stderr, /AFD_BASE no-such-ref has no merge base with HEAD/);
});
