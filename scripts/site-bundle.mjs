/**
 * Bundles one browser module for the site, as every scripts/build-site-*.mjs that ships one does.
 * deploy-pages.yml redeploys the site when this file changes, as it does for
 * build-site-runtime.mjs.
 */
import { tmpdir } from 'node:os';
import { execTool } from './release/exec-tool.mjs';

const ESBUILD = 'esbuild@0.28.2';

/** Writes `entry` and what it imports to `outFile`, under `banner`. `options` are esbuild's own. */
export function bundleForSite(entry, outFile, banner, options = []) {
	execTool(
		'npx',
		[
			'--yes',
			ESBUILD,
			entry,
			'--bundle',
			'--format=esm',
			'--platform=browser',
			'--target=es2022',
			'--minify',
			'--legal-comments=none',
			...options,
			`--banner:js=/* ${banner} Do not edit. */`,
			`--outfile=${outFile}`,
		],
		// Run outside the repo so npx uses the pinned esbuild, not a workspace link.
		{ stdio: 'inherit', cwd: tmpdir() }
	);
}
