#!/usr/bin/env node
/**
 * Builds the renderer frame (phase 7 specification, 3.2 and 14.2) into `dist/sandbox/renderer/`: `index.html`,
 * `bootstrap.js` (the protocol, the allow-list and the worker start) and `kit.js` (the 18 Violet elements), and the
 * handler frame (3.4), `handlers.html` with `handlers.js` (the handler worker's start), each script a classic IIFE,
 * since a module script in an opaque-origin frame is fetched in CORS mode (0.3).
 * `dist/sandbox/renderer/sizes.json` records each script's size for `budget` (14.2), and `modules.json` every source
 * file the scripts hold and a digest of each file the frame ships, for the desktop's third-party notices (#2808).
 * A host copies `dist/sandbox/renderer/` but those two to its sandbox origin's `sandbox/renderer/`.
 */
import { copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { buildInto } from './frame-out.mjs';
import {
	minifyCssTemplates,
	minifyHtmlTemplates,
	shortenPrivateCssProps,
} from './minify-css-templates.mjs';
import { bundleModules, writeModuleRecord } from './module-record.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = join(root, 'dist/sandbox/renderer');
const modules = new Set();

/**
 * Each Violet `define` entry ends in `await defineViolet<Name>();`, a top-level await no classic script can hold;
 * `kit.ts` calls each definition itself, so the line goes. An entry without it fails the build, so a changed entry
 * is looked at rather than defined twice or not at all.
 */
const DEFINE_ENTRY = /violet-elements\/dist\/[\w-]+\/violet-[\w-]+\.define\.js$/;
const definesWithoutAwait = {
	name: 'loam-renderer-defines',
	transform(code, id) {
		if (!DEFINE_ENTRY.test(id.replaceAll('\\', '/'))) return undefined;
		const line = /^await defineViolet\w+\(\);$/m;
		if (!line.test(code)) throw new Error(`${id}: no top-level definition to drop`);
		return { code: code.replace(line, ''), map: null };
	},
};

async function bundle(entry, name) {
	const result = await build({
		configFile: false,
		root,
		logLevel: 'warn',
		plugins: [
			definesWithoutAwait,
			minifyCssTemplates(),
			minifyHtmlTemplates(),
			shortenPrivateCssProps(),
		],
		define: { 'process.env.NODE_ENV': '"production"' },
		build: {
			write: false,
			minify: true,
			target: 'es2022',
			lib: { entry: join(root, entry), formats: ['iife'], name: 'loamRenderer', fileName: name },
			rolldownOptions: { output: { codeSplitting: false } },
		},
	});
	const outputs = (Array.isArray(result) ? result : [result]).flatMap((item) => item.output);
	for (const id of bundleModules(outputs, root)) modules.add(id);
	return outputs.find((item) => item.type === 'chunk').code;
}

// Into a folder of its own, swapped in whole, so a second build in this checkout cannot empty it mid-build (#4766).
await buildInto(out, async (dir) => {
	const sizes = {};
	for (const [entry, name] of [
		['src/bootstrap.ts', 'bootstrap.js'],
		['src/kit.ts', 'kit.js'],
		['src/handlers.ts', 'handlers.js'],
	]) {
		const code = await bundle(entry, name);
		await writeFile(join(dir, name), code);
		sizes[name] = {
			minBytes: Buffer.byteLength(code),
			gzipBytes: gzipSync(code, { level: 9 }).length,
		};
	}
	await copyFile(join(root, 'static/index.html'), join(dir, 'index.html'));
	await copyFile(join(root, 'static/handlers.html'), join(dir, 'handlers.html'));
	await writeFile(join(dir, 'sizes.json'), `${JSON.stringify(sizes, null, '\t')}\n`);
	writeModuleRecord(
		join(dir, 'modules.json'),
		root,
		[...modules].sort(),
		[...Object.keys(sizes), 'index.html', 'handlers.html'].map((name) => join(dir, name))
	);
});
