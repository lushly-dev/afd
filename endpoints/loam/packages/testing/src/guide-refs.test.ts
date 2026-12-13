/**
 * P8-G2 (phase 8 specification, §3.3, §6.1): verifies that the four generated reference pages
 * under `endpoints/loam/docs/guides/reference/` (`surfaces.md`, `grants.md`, `manifest.md`,
 * `kit.md`) match the live workspace catalogs and schemas byte for byte.
 *
 * Set `LOAM_UPDATE_GUIDES=1` to rewrite the reference pages in place.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	GUIDE_REFS_DIR,
	generateGuideRefs,
	writeGuideRefs,
} from '../../cli/scripts/generate-guide-refs.mjs';

const SCRIPT_PATH = fileURLToPath(
	new URL('../../cli/scripts/generate-guide-refs.mjs', import.meta.url)
);

describe('P8-G2: generated guide references freshness', () => {
	it('P8-G2: generated references (surfaces.md, grants.md, manifest.md, kit.md) match live workspace tables byte for byte', async () => {
		if (process.env.LOAM_UPDATE_GUIDES === '1') {
			await writeGuideRefs(GUIDE_REFS_DIR);
		}

		const generated = await generateGuideRefs();
		const expectedNames = Object.keys(generated).sort();
		expect(expectedNames).toEqual(['grants.md', 'kit.md', 'manifest.md', 'surfaces.md']);

		expect(existsSync(GUIDE_REFS_DIR)).toBe(true);
		const actualNames = (await readdir(GUIDE_REFS_DIR))
			.filter((name) => name.endsWith('.md'))
			.sort();
		expect(actualNames).toEqual(expectedNames);

		for (const name of expectedNames) {
			const filePath = join(GUIDE_REFS_DIR, name);
			const expectedBytes = Buffer.from(generated[name] as string, 'utf8');
			const actualBytes = await readFile(filePath);
			expect(
				actualBytes.equals(expectedBytes),
				`${name} is stale; run LOAM_UPDATE_GUIDES=1 pnpm -F @lushly-dev/loam-testing test`
			).toBe(true);
		}
	});

	it('P8-G2: generate-guide-refs.mjs --check exits 0 when references are up to date', () => {
		const run = spawnSync(process.execPath, [SCRIPT_PATH, '--check'], {
			encoding: 'utf8',
			timeout: 30_000,
		});
		expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
	});
});
