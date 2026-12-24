import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { downloadedHost, hostCache, projectOf, unbuiltDependencies } from './page-check.mjs';
import { REPO_ROOT } from './specimen-cli.mjs';

function repository(t, files) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'page-check-')));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), JSON.stringify(content));
	}
	return root;
}

test('a page belongs to the nearest Specimen project, else to its package', (t) => {
	const root = repository(t, {
		'package.json': {},
		'library/specimen.config.json': {},
		'library/tools/package.json': {},
		'app/package.json': {},
		'kit/package.json': {},
		'kit/specimens/specimen.config.json': {},
	});
	const of = (path) => projectOf(join(root, path), root);
	const at = (owner, project = owner) => ({ owner: join(root, owner), root: join(root, project) });
	assert.deepEqual(of('library/tools/src/a.stories.ts'), at('library/tools', 'library'));
	assert.deepEqual(of('app/src/a.stories.ts'), at('app'));
	// Loam keeps its configuration below the package whose dependencies its pages import.
	assert.deepEqual(of('kit/specimens/a.stories.ts'), at('kit', 'kit/specimens'));
	// The repository's own package holds no pages, and nothing above it is looked at.
	assert.equal(of('docs/a.stories.ts'), undefined);
	assert.equal(projectOf(join(dirname(root), 'a.stories.ts'), root), undefined);
});

test('only workspace packages that have a build and no output are built', (t) => {
	const root = repository(t, {
		'package.json': {
			dependencies: {
				built: 'workspace:*',
				unbuilt: 'workspace:^',
				interrupted: 'workspace:^',
				published: '^1.0.0',
			},
			devDependencies: { source: 'workspace:*', 'not-installed': 'workspace:*' },
		},
		'node_modules/built/package.json': { scripts: { build: 'tsc' } },
		'node_modules/built/dist/index.js': {},
		'node_modules/unbuilt/package.json': { scripts: { build: 'tsc' } },
		'node_modules/interrupted/package.json': {
			scripts: { build: 'tsc' },
			exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
		},
		'node_modules/interrupted/dist/other.js': {},
		'node_modules/published/package.json': { scripts: { build: 'tsc' } },
		'node_modules/source/package.json': {},
	});
	assert.deepEqual(unbuiltDependencies(root), ['unbuilt', 'interrupted']);
});

test('downloads a host only where Specimen finds none, and once for each version', (t) => {
	const root = repository(t, { 'foundations/specimen/package.json': { version: '1.2.3' } });
	const configured = process.env.SPECIMEN_HOST_BINARY;
	delete process.env.SPECIMEN_HOST_BINARY;
	t.after(() => {
		if (configured !== undefined) process.env.SPECIMEN_HOST_BINARY = configured;
	});
	const host = {
		hostBinaryName: () => 'specimen-host',
		hostBinaryPath: () => {
			throw new Error('not installed');
		},
		hostPackageName: () => '@example/no-such-host',
	};
	assert.equal(downloadedHost({ ...host, hostBinaryPath: () => '/built/host' }, root), undefined);
	assert.throws(() => downloadedHost({ ...host, hostPackageName: () => undefined }, root), {
		message: 'not installed',
	});
	const kept = hostCache(root, '1.2.3', 'specimen-host');
	mkdirSync(dirname(kept), { recursive: true });
	writeFileSync(kept, '');
	assert.equal(downloadedHost(host, root), kept);
});

test('answers a call that opens no page with one result', () => {
	const run = (...args) => {
		const script = fileURLToPath(new URL('./page-check.mjs', import.meta.url));
		const { status, stdout } = spawnSync(process.execPath, [script, ...args], {
			cwd: REPO_ROOT,
			encoding: 'utf8',
		});
		const { data, error } = JSON.parse(stdout);
		return [status, error?.code ?? data.command];
	};
	assert.deepEqual(run(), [1, 'INVALID_INPUT']);
	assert.deepEqual(run('--theme', 'dark'), [1, 'INVALID_INPUT']);
	assert.deepEqual(run('no/such.stories.ts'), [1, 'NOT_FOUND']);
	assert.deepEqual(run('README.md'), [1, 'NOT_FOUND']);
	assert.deepEqual(run('--help'), [0, 'page-check']);
	assert.deepEqual(run('no/such.stories.ts', '-h'), [0, 'page-check']);
});
