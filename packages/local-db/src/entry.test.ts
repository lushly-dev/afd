/**
 * @fileoverview The package's entries bundle for the browser.
 *
 * The root, `/indexeddb`, `/support` and `/testing` entries must not reach any Node.js builtin, so a
 * browser app (and a Vitest browser-mode suite) can import them. The root entry must not load
 * the IndexedDB or SQLite adapters or the contract suite, and no other entry reaches `/sqlite`,
 * which is for Node.js 22.13 or later.
 */

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import packageJson from '../package.json' with { type: 'json' };

interface EsbuildResult {
	errors: Array<{ text: string }>;
	metafile?: { inputs: Record<string, unknown> };
}

interface EsbuildApi {
	build(options: Record<string, unknown>): Promise<EsbuildResult>;
}

const srcDir = dirname(fileURLToPath(import.meta.url));

/** esbuild comes with vite (vitest); resolve it from vitest's real location. */
async function loadEsbuild(): Promise<EsbuildApi> {
	const require = createRequire(import.meta.url);
	for (const base of [import.meta.url, require.resolve('vitest/package.json')]) {
		try {
			const entry = createRequire(base).resolve('esbuild');
			return (await import(pathToFileURL(entry).href)) as EsbuildApi;
		} catch {
			// Try the next base.
		}
	}
	throw new Error(
		'esbuild is not resolvable. It normally comes with vite; add it as a devDependency.'
	);
}

// Several assertions inspect the same bundle. Build each entry once per test file.
const bundleInputs = new Map<string, string[]>();

async function browserInputs(file: string): Promise<string[]> {
	const cached = bundleInputs.get(file);
	if (cached) return cached;

	const esbuild = await loadEsbuild();
	const result = await esbuild.build({
		entryPoints: [join(srcDir, file)],
		bundle: true,
		platform: 'browser',
		format: 'esm',
		write: false,
		metafile: true,
		logLevel: 'silent',
		external: ['vitest'],
	});
	expect(result.errors).toEqual([]);
	const inputs = Object.keys(result.metafile?.inputs ?? {});
	bundleInputs.set(file, inputs);
	return inputs;
}

describe('entries', () => {
	it.each([
		['.', 'index.ts'],
		['./indexeddb', 'indexeddb-adapter.ts'],
		['./support', 'support.ts'],
		['./testing', 'testing.ts'],
	])(
		'%s is exported and bundles for the browser with no Node.js builtin',
		async (subpath, file) => {
			const exports = packageJson.exports as Record<string, { import: string }>;
			expect(exports[subpath]?.import).toBe(`./dist/${file.replace(/\.ts$/, '.js')}`);

			const inputs = await browserInputs(file);
			expect(inputs.some((input) => input.endsWith(`src/${file}`))).toBe(true);
			expect(inputs.filter((input) => input.startsWith('node:'))).toEqual([]);
		}
	);

	it('keeps the IndexedDB and SQLite adapters and the contract suite out of the root entry', async () => {
		const inputs = await browserInputs('index.ts');
		expect(
			inputs.filter((input) => /src\/(indexeddb-adapter|sqlite-adapter|testing)\.ts$/.test(input))
		).toEqual([]);
	});

	it('P6-E7: ./support exports the shared rules and loads no adapter or the contract suite', async () => {
		const support = await import('./support.js');
		expect(Object.keys(support).sort()).toEqual(
			[
				'UPSERT_TABLES',
				'asRow',
				'assertValidName',
				'isCreateOnly',
				'isReadBatchOperation',
				'isReadMiss',
				'jsonCopy',
				'normalizeBatchOperation',
				'parseBatchPath',
				'queryRows',
				'recordExists',
				'recordId',
				'requireId',
				'resolveUpsertTables',
				'rolledBack',
				'toLegacyBatchOperation',
			].sort()
		);
		expect(support.isCreateOnly({ method: 'POST', path: '/users' })).toBe(false);
		expect(support.isCreateOnly({ method: 'POST', path: '/users', createOnly: true })).toBe(true);
		expect(support.isCreateOnly({ method: 'POST', path: '/users', createOnly: false })).toBe(false);
		expect(() =>
			support.isCreateOnly({ method: 'PUT', path: '/users/u1', createOnly: true })
		).toThrow(expect.objectContaining({ status: 400, code: 'INVALID_BATCH_OPERATION' }));
		expect(() =>
			support.isCreateOnly({
				method: 'POST',
				path: '/users',
				createOnly: 'yes' as unknown as boolean,
			})
		).toThrow(expect.objectContaining({ status: 400, code: 'INVALID_BATCH_OPERATION' }));
		expect(support.recordExists('users', 'u1')).toMatchObject({ status: 409, code: 'CONFLICT' });
		const inputs = await browserInputs('support.ts');
		expect(
			inputs.filter((input) =>
				/src\/(indexeddb-adapter|sqlite-adapter|memory-adapter|http-adapter|testing)\.ts$/.test(
					input
				)
			)
		).toEqual([]);
	});

	it('P6-E7: ./sqlite is exported on its own, and no other entry reaches it', async () => {
		const exports = packageJson.exports as Record<string, { import: string }>;
		expect(exports['./sqlite']?.import).toBe('./dist/sqlite-adapter.js');
		expect(await browserInputs('sqlite-adapter.ts')).toContain('src/sqlite-adapter.ts');
		for (const file of ['index.ts', 'indexeddb-adapter.ts', 'support.ts', 'testing.ts'])
			expect(
				(await browserInputs(file)).filter((input) => input.endsWith('src/sqlite-adapter.ts')),
				file
			).toEqual([]);
	});
});
