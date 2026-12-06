/**
 * #2808: the shell build's module record (`@lushly-dev/loam-renderer`'s `scripts/module-record.mjs`, which writes the
 * copilot frame's and the renderer frame's too), from which the desktop's third-party notices learn
 * what the shell ships. Each chunk's modules and each asset's source files, as absolute paths with forward
 * slashes and no query; the bundler's virtual modules kept as they are, for the notices to name.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
	bundleModules,
	recordModules,
	writeModuleRecord,
} from '../../../renderer/scripts/module-record.mjs';

const dir = mkdtempSync(join(tmpdir(), 'loam-module-record-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('#2808: the module record', () => {
	it('#2808: lists every chunk module and asset source once, sorted, with forward slashes and no query', () => {
		const root = resolve(dir, 'web');
		const zod = join(root, 'node_modules', 'zod', 'index.js');
		const polyfill = resolve(root, 'node_modules/@webcomponents/x/x.min.js');
		const modules = bundleModules(
			[
				{ type: 'chunk', moduleIds: [zod, `${zod}?commonjs-proxy`, '\0vite/preload-helper.js'] },
				{ type: 'chunk', moduleIds: ['\0rolldown/runtime.js', zod] },
				{ type: 'asset', originalFileNames: ['node_modules/@webcomponents/x/x.min.js'] },
				{ type: 'asset' },
			],
			root
		);
		expect(modules).toEqual(
			[
				'\0rolldown/runtime.js',
				'\0vite/preload-helper.js',
				polyfill.replaceAll('\\', '/'),
				zod.replaceAll('\\', '/'),
			].sort()
		);
		expect(modules.every((id) => !id.includes('\\') && !id.includes('?'))).toBe(true);
	});

	it("#2808: writes the record beside the build, naming the package that ran it, relative to the record's folder", () => {
		const file = join(dir, 'build-record', 'modules.json');
		const web = join(dir, 'web');
		mkdirSync(join(web, 'dist', 'assets'), { recursive: true });
		writeFileSync(join(web, 'dist', 'index.html'), '<!doctype html>');
		writeFileSync(join(web, 'dist', 'assets', 'main.js'), 'export {};');
		const sha = (text: string) => createHash('sha256').update(text).digest('hex');
		writeModuleRecord(
			file,
			web,
			[
				join(web, 'node_modules', 'zod', 'index.js').replaceAll('\\', '/'),
				'\0vite/preload-helper.js',
			],
			[join(web, 'dist', 'index.html'), join(web, 'dist', 'assets', 'main.js')]
		);
		const text = readFileSync(file, 'utf8');
		// #3064: each built file's digest, so the notices refuse a record the build beside it has outgrown.
		expect(JSON.parse(text)).toEqual({
			resolveFrom: '../web',
			modules: ['../web/node_modules/zod/index.js', '\0vite/preload-helper.js'],
			outputs: {
				'../web/dist/assets/main.js': sha('export {};'),
				'../web/dist/index.html': sha('<!doctype html>'),
			},
		});
		// No machine's paths: the portability gate reads the record once a build has written it.
		expect(text).not.toContain(dir.replaceAll('\\', '/'));
		expect(text).not.toContain(dir);
	});

	it('#3064: the plugin records the files Vite wrote, from the output folder, once they are on disk', () => {
		const web = join(dir, 'plugin-web');
		const out = join(web, 'dist');
		mkdirSync(join(out, 'assets'), { recursive: true });
		writeFileSync(join(out, 'assets', 'main.js'), 'void 0;');
		writeFileSync(join(out, 'index.html'), '<!doctype html>');
		const file = join(web, 'build-record', 'modules.json');
		const plugin = recordModules(file, web) as unknown as {
			writeBundle(options: { dir?: string }, bundle: Record<string, unknown>): void;
		};
		plugin.writeBundle(
			{ dir: out },
			{
				'assets/main.js': { type: 'chunk', moduleIds: [join(web, 'src', 'main.ts')] },
				'index.html': { type: 'asset', originalFileNames: ['index.html'] },
			}
		);
		const record = JSON.parse(readFileSync(file, 'utf8'));
		expect(record.modules).toEqual(['../index.html', '../src/main.ts']);
		expect(Object.keys(record.outputs)).toEqual(['../dist/assets/main.js', '../dist/index.html']);
		expect(record.outputs['../dist/assets/main.js']).toBe(
			createHash('sha256').update('void 0;').digest('hex')
		);
	});
});
