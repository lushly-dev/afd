/**
 * E13 & P8-G1: every `loam app new` scaffold combination builds offline, passes `loam app check`
 * and `loam app pack`, and passes its own Vitest suite (`createAppTestKernel` + `replay()`, plus
 * `gradeAffordance` for worker views); `mounted` passes `app check` and `app pack` and is refused
 * with `MOUNT_TRANSPORT_UNAVAILABLE` by `createAppTestKernel` (phase 8 specification, §1.1, §6.1).
 */

import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	type AppDocumentType,
	type AppKind,
	type AppRuntime,
	appCheck,
	appNew,
	appPack,
	readAppManifest,
} from '@lushly-dev/loam-cli';
import { describe, expect, it } from 'vitest';
import { createAppTestKernel } from './index.js';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const CLI_NODE_MODULES = fileURLToPath(new URL('../../cli/node_modules', import.meta.url));
const TESTING_NODE_MODULES = join(PACKAGE, 'node_modules');
const VITE_BIN = join(CLI_NODE_MODULES, 'vite/bin/vite.js');
const VITEST_BIN = join(TESTING_NODE_MODULES, 'vitest/vitest.mjs');
const SYMLINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

/** Populate an offline `node_modules` tree for a scaffold outside the workspace without network access. */
async function linkOfflineToolchain(dir: string): Promise<void> {
	const nm = join(dir, 'node_modules');
	await mkdir(nm, { recursive: true });
	for (const entry of await readdir(TESTING_NODE_MODULES)) {
		if (entry === '@lushly-dev' || entry === 'vite' || entry.startsWith('.')) continue;
		await symlink(join(TESTING_NODE_MODULES, entry), join(nm, entry), SYMLINK_TYPE);
	}
	await symlink(join(CLI_NODE_MODULES, 'vite'), join(nm, 'vite'), SYMLINK_TYPE);
	const scope = join(nm, '@lushly-dev');
	await mkdir(scope, { recursive: true });
	for (const entry of await readdir(join(TESTING_NODE_MODULES, '@lushly-dev'))) {
		await symlink(
			join(TESTING_NODE_MODULES, '@lushly-dev', entry),
			join(scope, entry),
			SYMLINK_TYPE
		);
	}
	await symlink(PACKAGE, join(scope, 'loam-testing'), SYMLINK_TYPE);
}

/** Run the scaffold's `package.json` `build` script steps using the local offline Vite binary. */
async function runBuildScript(dir: string): Promise<void> {
	const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as {
		scripts?: { build?: string };
	};
	const script = pkg.scripts?.build ?? '';
	expect(script).toContain('vite build');
	for (const part of script.split('&&').map((step) => step.trim())) {
		const [bin, ...args] = part.split(/\s+/);
		expect(bin).toBe('vite');
		const run = spawnSync(process.execPath, [VITE_BIN, ...args], {
			cwd: dir,
			encoding: 'utf8',
			timeout: 60_000,
		});
		expect(run.status, `${part}\n${run.stdout}${run.stderr}`).toBe(0);
	}
}

interface ScaffoldCase {
	label: string;
	kind: AppKind;
	runtime?: AppRuntime;
	documentType?: AppDocumentType;
	expectedTests: number;
	expectedPackedFiles: readonly string[];
}

const NON_MOUNTED_CASES: readonly ScaffoldCase[] = [
	{
		label: 'native',
		kind: 'native',
		expectedTests: 1,
		expectedPackedFiles: ['app-manifest.json', 'dist/native.js'],
	},
	{
		label: 'native + document-type native',
		kind: 'native',
		documentType: 'native',
		expectedTests: 2,
		expectedPackedFiles: ['app-manifest.json', 'dist/native.js'],
	},
	{
		label: 'view/frame',
		kind: 'view',
		runtime: 'frame',
		expectedTests: 1,
		expectedPackedFiles: ['app-manifest.json', 'dist/handlers.html'],
	},
	{
		label: 'view/worker',
		kind: 'view',
		runtime: 'worker',
		expectedTests: 2,
		expectedPackedFiles: ['app-manifest.json', 'dist/handlers.js', 'dist/view.js'],
	},
	{
		label: 'view/worker + kit-table',
		kind: 'view',
		runtime: 'worker',
		documentType: 'kit-table',
		expectedTests: 3,
		expectedPackedFiles: ['app-manifest.json', 'dist/handlers.js', 'dist/view.js'],
	},
];

describe('P8-G1: the scaffold test', () => {
	for (const testCase of NON_MOUNTED_CASES) {
		it(`P8-G1: builds, checks, packs and tests a new ${testCase.label} app offline`, async () => {
			const root = await mkdtemp(join(tmpdir(), 'loam-scaffold-'));
			try {
				const dir = join(root, 'demo');
				const made = await appNew({
					id: 'demo',
					kind: testCase.kind,
					...(testCase.runtime ? { runtime: testCase.runtime } : {}),
					...(testCase.documentType ? { documentType: testCase.documentType } : {}),
					dir,
				});
				expect(made.report.refusals).toEqual([]);
				expect(made.report.ok).toBe(true);

				await linkOfflineToolchain(dir);
				await runBuildScript(dir);

				const checked = await appCheck({ dir });
				expect(checked.refusals).toEqual([]);
				expect(checked.warnings).toEqual([]);
				expect(checked.ok).toBe(true);

				const packed = await appPack({ dir, out: join(dir, 'dist/package') });
				expect(packed.report.refusals).toEqual([]);
				expect(packed.report.ok).toBe(true);
				for (const file of testCase.expectedPackedFiles) {
					expect(packed.files).toContain(file);
				}

				// Run the scaffold's own `vitest run` without injecting a config or `--root` override,
				// verifying test discovery works out of the box (30 s timeout for loaded Windows hosts, #3053).
				const run = spawnSync(process.execPath, [VITEST_BIN, 'run', '--testTimeout', '30000'], {
					cwd: dir,
					encoding: 'utf8',
					timeout: 60_000,
				});
				const output = `${run.stdout}${run.stderr}`;
				expect(output).toContain(`${testCase.expectedTests} passed`);
				expect(run.status, output).toBe(0);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		}, 90_000);
	}

	it('P8-G1: checks and packs a new mounted app and refuses it in createAppTestKernel with MOUNT_TRANSPORT_UNAVAILABLE', async () => {
		const root = await mkdtemp(join(tmpdir(), 'loam-scaffold-mounted-'));
		try {
			const dir = join(root, 'demo');
			const made = await appNew({ id: 'demo', kind: 'mounted', dir });
			expect(made.report.refusals).toEqual([]);
			expect(made.report.warnings).toEqual([]);
			expect(made.report.ok).toBe(true);

			const checked = await appCheck({ dir });
			expect(checked.ok).toBe(true);
			expect(checked.refusals).toEqual([]);

			const packed = await appPack({ dir, out: join(dir, 'dist/package') });
			expect(packed.report.ok).toBe(true);
			expect(packed.files).toContain('app-manifest.json');

			const manifest = await readAppManifest(dir);
			await expect(
				createAppTestKernel({ manifest, definition: { sdk: 1, handlers: {} } })
			).rejects.toMatchObject({ code: 'MOUNT_TRANSPORT_UNAVAILABLE' });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
