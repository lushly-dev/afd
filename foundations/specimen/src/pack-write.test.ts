import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type LoadedConfig, loadConfig } from './config.js';
import { writePack } from './pack-files.js';
import type { PackBuildRun } from './types.js';

/**
 * `writePack`'s refusals, with no browser: a complete saved copy edited since it was verified
 * refuses the write with its own code and recovery (`spec.md` §5.5), as a missing setup does.
 */

const build = (problems: PackBuildRun['problems']): PackBuildRun => ({
	library: 'example',
	files: {},
	problems,
	components: [],
	omitted: [],
	guides: { verified: 0, authored: 0, invalidClaims: [], claimed: 0 },
	examples: { kept: 0, leftOut: [] },
	selection: { component: null, complete: true, reason: 'Every case ran.' },
	cases: { total: 0, passed: 0, failed: [], retried: [], unstable: [], skipped: 0 },
	elapsedMs: 0,
});

describe('writePack refusals', () => {
	let root: string;
	let config: LoadedConfig;

	beforeAll(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-pack-write-')));
		await writeFile(join(root, 'a.js'), 'export const A = {};');
		await writeFile(
			join(root, 'manifest.json'),
			JSON.stringify({ schemaVersion: '1.0.0', modules: [] })
		);
		await writeFile(
			join(root, 'specimen.config.json'),
			JSON.stringify({
				manifest: './manifest.json',
				specimens: [{ id: 'orders-empty', title: 'Orders', module: './a.js', exportName: 'A' }],
				pack: {
					library: 'example',
					title: 'Example',
					prefix: 'example-',
					directory: './pack',
					package: './package.json',
				},
			})
		);
		config = await loadConfig({ root });
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
	});

	it('refuses an edited copy with COPY_REVISION_STALE, its recovery and the copies named', async () => {
		const path = 'data/example/patterns/empty-collection/flush.json';
		await expect(
			writePack(
				config,
				build([
					{
						code: 'COPY_REVISION_STALE',
						path,
						message: 'Copy empty-collection/flush was edited after it was verified.',
					},
				])
			)
		).rejects.toMatchObject({
			code: 'COPY_REVISION_STALE',
			suggestion: expect.stringContaining('replace: true'),
			details: { edited: [{ path, message: expect.stringContaining('edited') }] },
		});
	});

	it('names each problem with its message when the build is not a valid pack', async () => {
		await expect(
			writePack(
				config,
				build([
					{
						code: 'GATE_FAILED',
						path: 'data/example/patterns/empty-collection/spaced.json',
						message: 'Pattern gate no-outer-margin failed for copy empty-collection/spaced.',
					},
				])
			)
		).rejects.toThrow(/GATE_FAILED at .*spaced\.json \(Pattern gate no-outer-margin failed/);
	});
});
