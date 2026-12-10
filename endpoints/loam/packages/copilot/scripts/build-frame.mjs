#!/usr/bin/env node
/**
 * Builds the runtime frame's assets into `dist/frame/` (phase 5 specification, 3.2 and 16): `index.html`, the
 * first-party `bootstrap.js`, and one runtime chunk per provider kind as classic scripts for a `blob:` worker's
 * `importScripts`. The vendor SDKs are aliased to a stub that throws (4.3). `dist/frame/sizes.json` records each
 * chunk's gzip size for `budget`, and `dist/frame/modules.json` every source file the chunks hold and a digest of each
 * file the frame ships, for the desktop's third-party notices (#2808, #3064; `module-record.mjs`, which writes the
 * shell's record too).
 * A host copies `dist/frame/` but those two to its sandbox origin's `sandbox/copilot/`.
 */
import { copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { buildInto } from '../../renderer/scripts/frame-out.mjs';
import { bundleModules, writeModuleRecord } from '../../renderer/scripts/module-record.mjs';
import { narrowCopilotRuntime } from './narrow-runtime.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = join(root, 'dist/frame');
const stub = join(root, 'src/sdk-stub.ts');
const devtoolsStub = join(root, 'src/devtools-stub.ts');
const modules = new Set();

async function bundle(entry, name) {
	const result = await build({
		configFile: false,
		root,
		logLevel: 'warn',
		plugins: [narrowCopilotRuntime()],
		resolve: {
			alias: [
				{ find: /^@anthropic-ai\/sdk$/, replacement: stub },
				{ find: /^openai$/, replacement: stub },
				{ find: /^@tanstack\/ai-event-client$/, replacement: devtoolsStub },
			],
		},
		define: { 'process.env.NODE_ENV': '"production"' },
		build: {
			write: false,
			minify: true,
			target: 'es2022',
			lib: { entry: join(root, entry), formats: ['iife'], name: 'loamCopilot', fileName: name },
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
		['src/frame/bootstrap.ts', 'bootstrap.js'],
		['src/runtime-anthropic.ts', 'runtime-anthropic.js'],
		['src/runtime-openai.ts', 'runtime-openai.js'],
	]) {
		const code = await bundle(entry, name);
		await writeFile(join(dir, name), code);
		sizes[name] = {
			minBytes: Buffer.byteLength(code),
			gzipBytes: gzipSync(code, { level: 9 }).length,
		};
	}
	await copyFile(join(root, 'static/index.html'), join(dir, 'index.html'));
	await writeFile(join(dir, 'sizes.json'), `${JSON.stringify(sizes, null, '\t')}\n`);
	// Every file the frame ships, written above, so the notices can tell when the record no longer describes them.
	writeModuleRecord(
		join(dir, 'modules.json'),
		root,
		[...modules].sort(),
		[...Object.keys(sizes), 'index.html'].map((name) => join(dir, name))
	);
});
