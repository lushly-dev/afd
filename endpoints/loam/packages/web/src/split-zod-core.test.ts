import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';
import { fromJSONSchema } from 'zod';
import type * as zm from 'zod/mini';
import { narrowZodFromJsonSchema } from '../scripts/narrow-zod.mjs';
import { splitModuleByExports, splitZodCore } from '../scripts/split-zod-core.mjs';

const require = createRequire(import.meta.url);

describe('splitting zod/v4/core by export DAG', () => {
	it('preserves zod/mini and classic fromJSONSchema behavior across split chunks', async () => {
		const outDir = await mkdtemp(join(tmpdir(), 'loam-split-zod-'));
		try {
			const entry = join(outDir, 'entry.mjs');
			const lazy = join(outDir, 'lazy.mjs');
			const zodClassic = require.resolve('zod').replace(/index\.cjs$/, 'index.js');
			const zodMini = require.resolve('zod/mini').replace(/index\.cjs$/, 'index.js');
			await writeFile(
				lazy,
				`import { fromJSONSchema } from ${JSON.stringify(zodClassic)};\nexport function check(schema, value) { return fromJSONSchema(schema).safeParse(value).success; }\n`
			);
			await writeFile(
				entry,
				[
					`import * as z from ${JSON.stringify(zodMini)};`,
					'export const mini = z.strictObject({ name: z.string().check(z.minLength(2)), count: z.int().check(z.minimum(1)) });',
					"export const loadLazy = () => import('./lazy.mjs');",
				].join('\n')
			);
			const result = await build({
				configFile: false,
				logLevel: 'error',
				plugins: [narrowZodFromJsonSchema(), splitZodCore()],
				build: {
					outDir,
					emptyOutDir: false,
					minify: false,
					modulePreload: false,
					rollupOptions: {
						input: entry,
						preserveEntrySignatures: 'strict',
						output: { format: 'es', entryFileNames: 'entry.js' },
					},
				},
			});
			const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) =>
				'output' in r ? r.output : []
			);
			const entryChunk = outputs.find((o) => o.type === 'chunk' && o.fileName === 'entry.js');
			expect(entryChunk).toBeDefined();
			if (entryChunk && entryChunk.type === 'chunk') {
				const entryModules = Object.keys(entryChunk.modules);
				expect(entryModules.some((id) => id.includes('$ZodIBAN'))).toBe(false);
				expect(entryModules.some((id) => id.includes('$ZodCreditCard'))).toBe(false);
			}
			const bundled = (await import(pathToFileURL(join(outDir, 'entry.js')).href)) as {
				mini: typeof zm.strictObject extends (...args: never[]) => infer R ? R : unknown;
				loadLazy: () => Promise<{
					check: (schema: Record<string, unknown>, value: unknown) => boolean;
				}>;
			};
			expect((bundled.mini as zm.ZodMiniType).safeParse({ name: 'ok', count: 2 }).success).toBe(
				true
			);
			expect((bundled.mini as zm.ZodMiniType).safeParse({ name: 'x', count: 2 }).success).toBe(
				false
			);
			const loaded = await bundled.loadLazy();
			for (const [schema, sample] of [
				[{ type: 'string', format: 'email' }, 'a@example.com'],
				[{ type: 'string', format: 'email' }, 'nope'],
				[{ type: 'string', format: 'ipv6' }, '2001:db8::1'],
				[{ type: 'string', format: 'iban' }, 'DE89370400440532013000'],
				[{ type: 'string', format: 'emoji' }, '😀'],
			] as Array<[Record<string, unknown>, unknown]>) {
				expect(loaded.check(schema, sample)).toBe(
					fromJSONSchema(schema as Parameters<typeof fromJSONSchema>[0]).safeParse(sample).success
				);
			}
		} finally {
			await rm(outDir, { recursive: true, force: true });
		}
	}, 60_000);

	it('fails closed on unsupported export * and export default declarations', () => {
		const fakeParse = (src: string) => ({
			body: src.includes('export *')
				? [{ type: 'ExportAllDeclaration', start: 0, end: src.length }]
				: [{ type: 'ExportDefaultDeclaration', start: 0, end: src.length }],
		});
		expect(() =>
			splitModuleByExports('export * from "./other.js";', '/zod/v4/core/api.js', fakeParse)
		).toThrow(/ExportAllDeclaration.*unsupported/);
		expect(() =>
			splitModuleByExports('export default 1;', '/zod/v4/core/api.js', fakeParse)
		).toThrow(/ExportDefaultDeclaration.*unsupported/);
	});
});
