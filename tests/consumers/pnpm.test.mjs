import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { spawnTool, tarCommand } from '../../scripts/release/exec-tool.mjs';
import { assertOverridesApplied, startOfflineRegistry, writeConsumer } from './pnpm.mjs';

function makeConsumer(t, { entries = [], lockfile = '' }) {
	const root = mkdtempSync(join(tmpdir(), 'afd-pnpm-overrides-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const store = join(root, 'node_modules', '.pnpm');
	mkdirSync(store, { recursive: true });
	for (const { dir, pkg } of entries) {
		mkdirSync(join(store, dir, 'node_modules', pkg), { recursive: true });
	}
	if (lockfile !== null) {
		writeFileSync(join(root, 'pnpm-lock.yaml'), lockfile);
	}
	return root;
}

test('rejects Windows hash-truncated registry copy ending at @_<md5>', (t) => {
	const root = makeConsumer(t, {
		entries: [
			{
				dir: '@better-auth+mongo-adapter@_4e630d758b5ee920c0d23beb5a3b5a59',
				pkg: '@better-auth/mongo-adapter',
			},
		],
		lockfile: [
			"lockfileVersion: '9.0'",
			'packages:',
			"  '@better-auth/mongo-adapter@1.7.26':",
			'    resolution: {integrity: sha512-abc}',
		].join('\n'),
	});

	assert.throws(
		() =>
			assertOverridesApplied(root, {
				'@better-auth/mongo-adapter': 'file:never-installed.tgz',
			}),
		/should resolve to the packed tarball/
	);
});

test('rejects Windows hash-truncated registry copy clipped before @', (t) => {
	const root = makeConsumer(t, {
		entries: [
			{
				dir: '@better-auth+drizzle-adapte_1f4b230beec8eb9fe565d15e7af554b6',
				pkg: '@better-auth/drizzle-adapter',
			},
		],
		lockfile: [
			"lockfileVersion: '9.0'",
			'packages:',
			"  '@better-auth/drizzle-adapter@1.7.26':",
			'    resolution: {integrity: sha512-def}',
		].join('\n'),
	});

	assert.throws(
		() =>
			assertOverridesApplied(root, {
				'@better-auth/drizzle-adapter': 'file:never-installed.tgz',
			}),
		/should resolve to the packed tarball/
	);
});

test('accepts a Windows hash-truncated file tarball cut right after @file, without a lockfile', (t) => {
	const root = makeConsumer(t, {
		entries: [
			{
				dir: '@lushly-dev+afd-server@file_3974bcf2c8672c228d10543bfb81b424',
				pkg: '@lushly-dev/afd-server',
			},
		],
		lockfile: null,
	});

	assertOverridesApplied(root, { '@lushly-dev/afd-server': 'file:../tarballs/server.tgz' });
});

test('rejects a file-like store entry with an invalid hash', (t) => {
	const root = makeConsumer(t, {
		entries: [{ dir: '@lushly-dev+afd-server@file_not-a-hash', pkg: '@lushly-dev/afd-server' }],
		lockfile: null,
	});

	assert.throws(
		() => assertOverridesApplied(root, { '@lushly-dev/afd-server': 'file:../tarballs/server.tgz' }),
		/should resolve to the packed tarball/
	);
});

test('accepts Windows hash-truncated file tarball when lockfile confirms file: resolution', (t) => {
	const root = makeConsumer(t, {
		entries: [
			{
				dir: '@lushly-dev+specimen-win32-x64@fi_0123456789abcdef0123456789abcdef',
				pkg: '@lushly-dev/specimen-win32-x64',
			},
		],
		lockfile: [
			"lockfileVersion: '9.0'",
			'packages:',
			"  '@lushly-dev/specimen-win32-x64@file:../tarballs/specimen-win32-x64.tgz':",
			'    resolution: {tarball: file:../tarballs/specimen-win32-x64.tgz}',
		].join('\n'),
	});

	assertOverridesApplied(root, {
		'@lushly-dev/specimen-win32-x64': 'file:../tarballs/specimen-win32-x64.tgz',
	});
});

test('verifies scoped a>b overrides against snapshots when b is truncated and coexists with registry b', (t) => {
	const root = makeConsumer(t, {
		entries: [
			{ dir: 'parent@1.0.0', pkg: 'parent' },
			{
				dir: '@scope+very-long-pkg-name@fi_0123456789abcdef0123456789abcdef',
				pkg: '@scope/very-long-pkg-name',
			},
		],
		lockfile: [
			"lockfileVersion: '9.0'",
			'packages:',
			"  '@scope/very-long-pkg-name@1.0.0':",
			'    resolution: {integrity: sha512-reg}',
			"  '@scope/very-long-pkg-name@file:../tarballs/pkg.tgz':",
			'    resolution: {tarball: file:../tarballs/pkg.tgz}',
			'snapshots:',
			'  parent@1.0.0:',
			'    dependencies:',
			"      '@scope/very-long-pkg-name': 1.0.0",
		].join('\n'),
	});

	const parentDeps = join(root, 'node_modules', '.pnpm', 'parent@1.0.0', 'node_modules', '@scope');
	mkdirSync(parentDeps, { recursive: true });
	symlinkSync(
		join(
			root,
			'node_modules',
			'.pnpm',
			'@scope+very-long-pkg-name@fi_0123456789abcdef0123456789abcdef',
			'node_modules',
			'@scope',
			'very-long-pkg-name'
		),
		join(parentDeps, 'very-long-pkg-name'),
		'junction'
	);

	assert.throws(
		() =>
			assertOverridesApplied(root, {
				'parent>@scope/very-long-pkg-name': 'file:../tarballs/pkg.tgz',
			}),
		/should resolve to the packed tarball/
	);
});

const repoPin = JSON.parse(
	readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
).packageManager;
const repoPnpm = repoPin.replace(/^pnpm@/, '').replace(/\+.*$/, '');

/**
 * How to run the repository's pinned pnpm in `cwd` under `env`, or why it cannot be run. With
 * `COREPACK_ENABLE_PROJECT_SPEC=0`, a corepack shim runs corepack's own default pnpm, which follows
 * the host (pnpm 10 on one, which ignores `pnpm_config_registry`), so the pin is named to corepack
 * explicitly when that default differs (#3478).
 */
function pinnedPnpm(cwd, env) {
	const read = (command, prefix) => {
		const probe = spawnTool(command, [...prefix, '--version'], { cwd, env, encoding: 'utf8' });
		return probe.status === 0 ? probe.stdout?.trim() : undefined;
	};
	if (read('pnpm', []) === repoPnpm) return { command: 'pnpm', prefix: [] };
	const prefix = [`pnpm@${repoPnpm}`];
	if (read('corepack', prefix) === repoPnpm) return { command: 'corepack', prefix };
	const reason = `neither pnpm nor corepack runs the pinned pnpm ${repoPnpm} offline here`;
	// CI asks for every tool it installs to be there (#3260): a missing runner fails, never skips.
	if (process.env.AFD_REQUIRE_TOOLS === '1') assert.fail(reason);
	return { skip: reason };
}

/**
 * Builds an isolated offline pnpm environment (cold store/cache/state/home and unreachable proxy).
 * Disables pnpm's `manage-package-manager-versions` so a cold `PNPM_HOME` does not ask the local
 * fixture registry for `/pnpm` when `packageManager` differs from the ambient `pnpm` version
 * (#3443), and disables `package-manager-strict` so strict pnpm versions/configs do not reject the
 * deliberate mismatch. Sets `COREPACK_ENABLE_PROJECT_SPEC=0` so that, where `pnpm` is corepack's
 * shim, corepack runs its own pnpm rather than the consumer's `packageManager` pin in both installs
 * that use this env; otherwise the pinned pnpm runs instead of the ambient one and can ask the
 * fixture registry for `/pnpm`, or corepack fails to fetch an uncached pin (#3478). Sets
 * `COREPACK_ENABLE_NETWORK=0` so corepack never downloads a pnpm into the host's cache.
 */
function coldOfflineEnv(registry, coldPnpm) {
	return registry.env({
		PNPM_HOME: join(coldPnpm, 'home'),
		pnpm_config_store_dir: join(coldPnpm, 'store'),
		pnpm_config_cache_dir: join(coldPnpm, 'cache'),
		pnpm_config_state_dir: join(coldPnpm, 'state'),
		pnpm_config_manage_package_manager_versions: 'false',
		npm_config_manage_package_manager_versions: 'false',
		pnpm_config_package_manager_strict: 'false',
		npm_config_package_manager_strict: 'false',
		COREPACK_ENABLE_PROJECT_SPEC: '0',
		// Corepack fetches a pnpm it lacks without heeding the dead proxy below: offline means offline.
		COREPACK_ENABLE_NETWORK: '0',
		HTTP_PROXY: 'http://127.0.0.1:1',
		HTTPS_PROXY: 'http://127.0.0.1:1',
		http_proxy: 'http://127.0.0.1:1',
		https_proxy: 'http://127.0.0.1:1',
	});
}

test('startOfflineRegistry serves installed packages and platform stubs and installs offline with a cold pnpm cache', async (t) => {
	const workspace = mkdtempSync(join(tmpdir(), 'afd-offline-reg-ws-'));
	const consumer = mkdtempSync(join(tmpdir(), 'afd-offline-reg-consumer-'));
	const coldPnpm = mkdtempSync(join(tmpdir(), 'afd-offline-reg-pnpm-'));
	t.after(() => {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(consumer, { recursive: true, force: true });
		rmSync(coldPnpm, { recursive: true, force: true });
	});

	// Create a fake workspace with one scoped package in node_modules/.pnpm, a >99-byte path and
	// non-ASCII path (PAX headers), pnpm-generated Windows .bin shims (must be excluded), and a
	// foreign-OS stub in pnpm-lock.yaml.
	const pkgDir = join(
		workspace,
		'node_modules',
		'.pnpm',
		'@fixture+hello@1.2.3',
		'node_modules',
		'@fixture',
		'hello'
	);
	const longRel =
		'deeply/nested/directory/segment-one/segment-two/segment-three/segment-four/long-module-name-over-ninety-nine-bytes.js';
	const unicodeRel = 'i18n/caf\u00e9.js';
	mkdirSync(join(pkgDir, 'bin'), { recursive: true });
	mkdirSync(join(pkgDir, 'node_modules', '.bin'), { recursive: true });
	mkdirSync(
		join(pkgDir, 'deeply/nested/directory/segment-one/segment-two/segment-three/segment-four'),
		{
			recursive: true,
		}
	);
	mkdirSync(join(pkgDir, 'i18n'), { recursive: true });
	writeFileSync(
		join(pkgDir, 'package.json'),
		JSON.stringify({
			name: '@fixture/hello',
			version: '1.2.3',
			type: 'module',
			main: './index.js',
			bin: { 'fixture-hello': './bin/cli.js' },
			optionalDependencies: { '@fixture/foreign-os': '1.0.0' },
		})
	);
	writeFileSync(
		join(pkgDir, 'index.js'),
		`export { longVal } from './${longRel}';\nexport { cafe } from './${unicodeRel}';\nexport const greeting = "hello-offline";\n`
	);
	writeFileSync(join(pkgDir, longRel), 'export const longVal = "pax-long-ok";\n');
	writeFileSync(join(pkgDir, unicodeRel), 'export const cafe = "pax-unicode-ok";\n');
	writeFileSync(join(pkgDir, 'bin', 'cli.js'), '#!/usr/bin/env node\nconsole.log("hi");\n');
	writeFileSync(
		join(pkgDir, 'node_modules', '.bin', 'shim.cmd'),
		'@echo leaked-workspace-shim\r\n'
	);
	writeFileSync(join(pkgDir, 'node_modules', '.bin', 'shim'), '#!/bin/sh\necho leaked\n');

	// Also place a same-version @fixture/override@1.0.0 in .pnpm AND supply a local tarball for it;
	// caller-supplied tarballs must take precedence over .pnpm.
	const staleOverrideDir = join(
		workspace,
		'node_modules',
		'.pnpm',
		'@fixture+override@1.0.0',
		'node_modules',
		'@fixture',
		'override'
	);
	mkdirSync(staleOverrideDir, { recursive: true });
	writeFileSync(
		join(staleOverrideDir, 'package.json'),
		JSON.stringify({
			name: '@fixture/override',
			version: '1.0.0',
			type: 'module',
			main: './index.js',
		})
	);
	writeFileSync(join(staleOverrideDir, 'index.js'), 'export const source = "stale-pnpm";\n');
	const freshOverrideSrc = join(coldPnpm, 'fresh-override');
	mkdirSync(join(freshOverrideSrc, 'package'), { recursive: true });
	writeFileSync(
		join(freshOverrideSrc, 'package', 'package.json'),
		JSON.stringify({
			name: '@fixture/override',
			version: '1.0.0',
			type: 'module',
			main: './index.js',
		})
	);
	writeFileSync(
		join(freshOverrideSrc, 'package', 'index.js'),
		'export const source = "fresh-tarball";\n'
	);
	const freshOverrideTgz = join(coldPnpm, 'fixture-override-1.0.0.tgz');
	execFileSync(tarCommand(), ['-czf', freshOverrideTgz, '-C', freshOverrideSrc, 'package']);

	writeFileSync(
		join(workspace, 'pnpm-lock.yaml'),
		[
			"lockfileVersion: '9.0'",
			'packages:',
			"  '@fixture/foreign-os@1.0.0':",
			'    resolution: {integrity: sha512-stub}',
			'    os: [nonexistent-os]',
		].join('\n')
	);

	const registry = await startOfflineRegistry(workspace, {
		tarballs: { '@fixture/override': freshOverrideTgz },
	});
	t.after(() => registry.close());

	// Confirm 404 for unknown packages.
	const missing = await fetch(`${registry.url}/does-not-exist`);
	assert.equal(missing.status, 404);

	// Confirm foreign-OS stub advertises os metadata and a valid 64-byte base64 sha512 integrity.
	const stub = await fetch(`${registry.url}/@fixture%2fforeign-os`);
	assert.equal(stub.status, 200);
	const stubDoc = await stub.json();
	assert.deepEqual(stubDoc.versions['1.0.0'].os, ['nonexistent-os']);
	assert.match(stubDoc.versions['1.0.0'].dist.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);

	// Install into a fresh consumer using a cold pnpm store/cache and unreachable proxy.
	const ambientVersion = spawnTool('pnpm', ['--version'], { cwd: consumer, encoding: 'utf8' });
	await writeConsumer(consumer, {
		name: 'offline-consumer',
		private: true,
		type: 'module',
		dependencies: { '@fixture/hello': '^1.0.0', '@fixture/override': '^1.0.0' },
	});
	// When ambient pnpm matches the pinned version, packageManager is omitted to avoid ERR_PNPM_BAD_CONFIG_DEP.
	const writtenManifest = JSON.parse(readFileSync(join(consumer, 'package.json'), 'utf8'));
	if (ambientVersion.status === 0 && `pnpm@${ambientVersion.stdout.trim()}` === repoPin) {
		assert.equal(writtenManifest.packageManager, undefined);
	} else {
		assert.equal(writtenManifest.packageManager, repoPin);
	}

	const env = coldOfflineEnv(registry, coldPnpm);
	const pnpm = pinnedPnpm(consumer, env);
	if (pnpm.skip) {
		t.skip(pnpm.skip);
		return;
	}
	const result = spawnTool(
		pnpm.command,
		[...pnpm.prefix, 'install', '--ignore-scripts', '--prefer-offline'],
		{ cwd: consumer, encoding: 'utf8', env }
	);
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

	const imported = execFileSync(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			'import { greeting, longVal, cafe } from "@fixture/hello"; import { source } from "@fixture/override"; console.log(JSON.stringify({ greeting, longVal, cafe, source }));',
		],
		{ cwd: consumer, encoding: 'utf8' }
	).trim();
	assert.deepEqual(JSON.parse(imported), {
		greeting: 'hello-offline',
		longVal: 'pax-long-ok',
		cafe: 'pax-unicode-ok',
		source: 'fresh-tarball',
	});

	// Confirm the tarball serves executable permissions for bin entries, real PAX paths, and
	// excludes workspace-generated node_modules/.bin shims.
	const packument = await (await fetch(`${registry.url}/@fixture%2fhello`)).json();
	const tgzRes = await fetch(packument.versions['1.2.3'].dist.tarball);
	assert.equal(tgzRes.status, 200);
	const tgzFile = join(coldPnpm, 'hello.tgz');
	writeFileSync(tgzFile, Buffer.from(await tgzRes.arrayBuffer()));
	const listing = execFileSync(tarCommand(), ['-tvzf', tgzFile], { encoding: 'utf8' });
	assert.match(listing, /^-rwx.*package\/bin\/cli\.js$/m);
	assert.ok(!listing.includes('node_modules/.bin/'), `leaked .bin shim:\n${listing}`);
	const names = execFileSync(tarCommand(), ['-tzf', tgzFile], { encoding: 'utf8' });
	assert.ok(names.includes(`package/${longRel}`), `missing PAX long path:\n${names}`);
});

test('coldOfflineEnv lets startOfflineRegistry install offline when packageManager differs from ambient pnpm', async (t) => {
	const workspace = mkdtempSync(join(tmpdir(), 'afd-offline-mismatch-ws-'));
	const consumer = mkdtempSync(join(tmpdir(), 'afd-offline-mismatch-consumer-'));
	const coldPnpm = mkdtempSync(join(tmpdir(), 'afd-offline-mismatch-pnpm-'));
	t.after(() => {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(consumer, { recursive: true, force: true });
		rmSync(coldPnpm, { recursive: true, force: true });
	});

	const pkgDir = join(
		workspace,
		'node_modules',
		'.pnpm',
		'@fixture+pinned@1.0.0',
		'node_modules',
		'@fixture',
		'pinned'
	);
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(
		join(pkgDir, 'package.json'),
		JSON.stringify({
			name: '@fixture/pinned',
			version: '1.0.0',
			type: 'module',
			main: './index.js',
		})
	);
	writeFileSync(join(pkgDir, 'index.js'), 'export const ok = "mismatch-offline-ok";\n');

	const registry = await startOfflineRegistry(workspace);
	t.after(() => registry.close());

	const env = coldOfflineEnv(registry, coldPnpm);
	const pnpm = pinnedPnpm(consumer, env);
	if (pnpm.skip) {
		t.skip(pnpm.skip);
		return;
	}
	const mismatchedPin = repoPnpm === '12.0.0' ? 'pnpm@12.0.1' : 'pnpm@12.0.0';
	writeFileSync(
		join(consumer, 'package.json'),
		`${JSON.stringify(
			{
				name: 'offline-mismatch-consumer',
				private: true,
				type: 'module',
				packageManager: mismatchedPin,
				dependencies: { '@fixture/pinned': '^1.0.0' },
			},
			null,
			2
		)}\n`
	);

	const result = spawnTool(
		pnpm.command,
		[...pnpm.prefix, 'install', '--ignore-scripts', '--prefer-offline'],
		{ cwd: consumer, encoding: 'utf8', env }
	);
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

	const imported = execFileSync(
		process.execPath,
		['--input-type=module', '-e', 'import { ok } from "@fixture/pinned"; console.log(ok);'],
		{ cwd: consumer, encoding: 'utf8' }
	).trim();
	assert.equal(imported, 'mismatch-offline-ok');
});
