import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@lushly-dev/loam-deployment', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@lushly-dev/loam-deployment')>();
	return {
		...actual,
		analyzeDeployment: vi.fn(async () => {
			throw new Error('simulated transient manifest read error');
		}),
	};
});

import { runDev } from './dev.js';
import type { HostError } from './errors.js';

describe('runDev startup error precedence', () => {
	it('reports corrupt dev.json before an overlapping deployment-analysis rejection', async () => {
		const root = await mkdtemp(join(tmpdir(), 'loam-dev-prec-'));
		try {
			const data = join(root, '.loam-dev');
			await mkdir(data, { mode: 0o700 });
			await writeFile(join(data, 'dev.json'), '{"port":"x"}');
			const deployment = join(root, 'deployment.toml');
			await writeFile(deployment, 'deployment_version = 4\n\n[apps]\n');
			const err = (await runDev({ deployment, data, dist: join(root, 'dist') }).catch(
				(cause) => cause
			)) as HostError;
			expect(err.code).toBe('HOST_CONFIG_INVALID');
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
