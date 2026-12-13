#!/usr/bin/env node
/**
 * Symlinks preinstalled workspace dependencies (`@lushly-dev/*`, `vite`, `vitest`, TypeScript,
 * `@types/node`, etc.) and local `node_modules/.bin/{vite,vitest,tsc}` shims into a standalone Loam
 * app directory outside the monorepo so `pnpm typecheck`, `pnpm build`, and `pnpm test` run
 * completely offline (phase 8 specification, §1.2, §3.3).
 *
 * Usage: node endpoints/loam/packages/cli/scripts/link-offline-toolchain.mjs <app-dir>
 */

import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const LOAM_PACKAGES = resolve(SCRIPT_DIR, '../..');
const REPO_ROOT = resolve(LOAM_PACKAGES, '../../..');
const ROOT_NODE_MODULES = join(REPO_ROOT, 'node_modules');
const CLI_NODE_MODULES = join(LOAM_PACKAGES, 'cli/node_modules');
const TESTING_PKG = join(LOAM_PACKAGES, 'testing');
const TESTING_NODE_MODULES = join(TESTING_PKG, 'node_modules');
const VITE_BIN = join(CLI_NODE_MODULES, 'vite/bin/vite.js');
const VITEST_BIN = join(TESTING_NODE_MODULES, 'vitest/vitest.mjs');
const TSC_BIN = join(ROOT_NODE_MODULES, 'typescript/bin/tsc');
const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

async function linkDir(source, dest) {
	await rm(dest, { recursive: true, force: true });
	await symlink(source, dest, LINK_TYPE);
}

export async function linkOfflineToolchain(targetDir) {
	const target = resolve(targetDir);
	const nm = join(target, 'node_modules');
	await mkdir(nm, { recursive: true });

	for (const entry of await readdir(TESTING_NODE_MODULES)) {
		if (
			entry === '@lushly-dev' ||
			entry === '@types' ||
			entry === 'vite' ||
			entry === 'typescript' ||
			entry.startsWith('.')
		)
			continue;
		await linkDir(join(TESTING_NODE_MODULES, entry), join(nm, entry));
	}
	await linkDir(join(CLI_NODE_MODULES, 'vite'), join(nm, 'vite'));
	if (existsSync(join(ROOT_NODE_MODULES, 'typescript'))) {
		await linkDir(join(ROOT_NODE_MODULES, 'typescript'), join(nm, 'typescript'));
	}

	const typesScope = join(nm, '@types');
	await rm(typesScope, { recursive: true, force: true });
	await mkdir(typesScope, { recursive: true });
	if (existsSync(join(TESTING_NODE_MODULES, '@types'))) {
		for (const entry of await readdir(join(TESTING_NODE_MODULES, '@types'))) {
			await linkDir(join(TESTING_NODE_MODULES, '@types', entry), join(typesScope, entry));
		}
	}
	if (existsSync(join(ROOT_NODE_MODULES, '@types/node'))) {
		await linkDir(join(ROOT_NODE_MODULES, '@types/node'), join(typesScope, 'node'));
	}

	const scope = join(nm, '@lushly-dev');
	await mkdir(scope, { recursive: true });
	for (const entry of await readdir(join(TESTING_NODE_MODULES, '@lushly-dev'))) {
		await linkDir(join(TESTING_NODE_MODULES, '@lushly-dev', entry), join(scope, entry));
	}
	await linkDir(TESTING_PKG, join(scope, 'loam-testing'));

	const localBin = join(nm, '.bin');
	await mkdir(localBin, { recursive: true });
	const bins = [
		['vite', VITE_BIN],
		['vitest', VITEST_BIN],
		...(existsSync(TSC_BIN) ? [['tsc', TSC_BIN]] : []),
	];
	for (const [name, script] of bins) {
		const shim = join(localBin, name);
		await writeFile(
			shim,
			`#!/usr/bin/env sh\nexec "${process.execPath}" "${script}" "$@"\n`,
			'utf8'
		);
		await chmod(shim, 0o755);
		if (process.platform === 'win32') {
			await writeFile(
				join(localBin, `${name}.cmd`),
				`@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
				'utf8'
			);
		}
	}
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const dir = process.argv[2];
	if (!dir) {
		console.error('Usage: link-offline-toolchain.mjs <app-dir>');
		process.exit(1);
	}
	await linkOfflineToolchain(dir);
}
