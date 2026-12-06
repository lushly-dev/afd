#!/usr/bin/env node
/**
 * Writes `src/allow.generated.json` from Violet's custom-elements manifest (phase 7 specification, 4.2, D202), then
 * formats it as Biome would. `--check` writes nothing and exits 1 when the checked-in file's content differs;
 * `test/allow.test.ts` runs the same comparison.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { generateAllowList } from './allow-list.mjs';

const require = createRequire(import.meta.url);
const manifest = JSON.parse(
	readFileSync(require.resolve('@lushly-dev/violet-elements/custom-elements.json'), 'utf8')
);
const file = fileURLToPath(new URL('../src/allow.generated.json', import.meta.url));
const generated = generateAllowList(manifest);
if (process.argv.includes('--check')) {
	if (!isDeepStrictEqual(JSON.parse(readFileSync(file, 'utf8')), generated)) {
		console.error(
			'src/allow.generated.json differs from Violet’s manifest: run `pnpm -F @lushly-dev/loam-renderer generate`'
		);
		process.exit(1);
	}
} else {
	writeFileSync(file, `${JSON.stringify(generated, null, '\t')}\n`);
	// The repository's Biome, run by Node itself, so the file is as `pnpm lint:fix` would leave it.
	const biome = createRequire(import.meta.url).resolve('@biomejs/biome/bin/biome', {
		paths: [fileURLToPath(new URL('../../../../..', import.meta.url))],
	});
	execFileSync(process.execPath, [biome, 'format', '--write', file], { stdio: 'inherit' });
}
