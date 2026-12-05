/**
 * Phase 7 spike 0a (throwaway): bundles a page module as `bundlePage` does (Vite, one IIFE), with the kit's
 * `@lushly-dev/violet-elements/<name>/define` entries resolved to their built files, and optionally minified, which is
 * how the sizes are measured. Shared by the web and desktop spike suites.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { zodJitlessByDefault } from '../../../scripts/narrow-zod.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const ELEMENTS = fileURLToPath(
	new URL(
		'../../../../../../../foundations/fast-af/packages/violet-elements/dist/',
		import.meta.url
	)
);

export async function bundleSpike(name: string, minify = false): Promise<string> {
	const entry = fileURLToPath(new URL(`../pages/${name}.ts`, import.meta.url));
	if (!existsSync(`${ELEMENTS}button/violet-button.define.js`))
		throw new Error(`violet-elements is not built at ${ELEMENTS}`);
	const result = await build({
		configFile: false,
		root: ROOT,
		logLevel: 'silent',
		plugins: [
			zodJitlessByDefault(),
			// A kit `define` module ends in a top-level `await define…()`, which an IIFE cannot hold: the page calls the
			// exported function itself.
			{
				name: 'p7-no-top-level-define',
				transform(code: string, id: string) {
					return id.endsWith('.define.js')
						? code.replace(/^await define\w+\(\);$/m, '')
						: undefined;
				},
			},
		],
		resolve: {
			alias: [
				{
					find: /^@lushly-dev\/violet-elements\/([a-z-]+)\/define$/,
					replacement: `${ELEMENTS}$1/violet-$1.define.js`,
				},
			],
		},
		build: {
			write: false,
			minify,
			target: 'es2022',
			lib: { entry, formats: ['iife'], name: 'loamTestPage', fileName: name },
			rolldownOptions: { output: { codeSplitting: false } },
		},
	});
	const outputs = (Array.isArray(result) ? result : [result]) as {
		output: { type: string; code?: string }[];
	}[];
	const chunk = outputs.flatMap((item) => item.output).find((item) => item.type === 'chunk');
	if (!chunk?.code) throw new Error(`No bundle for ${name}`);
	return chunk.code;
}

/** Minified and gzip (level 9) bytes of a page module's bundle. */
export async function sizeOf(name: string): Promise<{ minified: number; gzip: number }> {
	const code = await bundleSpike(name, true);
	return {
		minified: Buffer.byteLength(code),
		gzip: gzipSync(Buffer.from(code), { level: 9 }).length,
	};
}
