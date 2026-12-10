import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { flattenAnthropicModelMeta } from '../scripts/narrow-runtime.mjs';

const require = createRequire(import.meta.url);
const nodeModules = join(dirname(require.resolve('../package.json')), 'node_modules');

describe('flattenAnthropicModelMeta drift guard', () => {
	it('fails closed when upstream Anthropic model-meta source changes', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'loam-narrow-anthropic-'));
		try {
			const anOrig = await readFile(
				join(nodeModules, '@tanstack/ai-anthropic/dist/esm/model-meta.js'),
				'utf8'
			);
			const anModified = join(dir, 'anthropic-meta.mjs');
			await writeFile(anModified, `${anOrig}\n// drift\n`);
			await expect(flattenAnthropicModelMeta(anModified)).rejects.toThrow(
				/ai-anthropic model-meta\.js changed/
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
