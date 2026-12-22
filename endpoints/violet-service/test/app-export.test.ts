import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('@lushly-dev/violet-api/app fresh process export', () => {
	// It starts a Node process, which on a loaded machine alone can outlast Vitest's 5 s default (#5594).
	it('initializes the command registry inside createApp() without private imports', {
		timeout: 30_000,
	}, () => {
		const script = `
			import { createApp } from '@lushly-dev/violet-api/app';
			const app = createApp();
			const env = { ENVIRONMENT: 'development' };
			const healthRes = await app.request('/api/v1/health', undefined, env);
			const health = await healthRes.json();
			const nodesRes = await app.request('/api/v1/nodes', undefined, env);
			const nodes = await nodesRes.json();
			console.log(JSON.stringify({
				healthStatus: healthRes.status,
				commands: health.data?.commands ?? 0,
				nodesStatus: nodesRes.status,
				nodesSuccess: nodes.success,
			}));
		`;
		const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
			cwd: pkgRoot,
			encoding: 'utf8',
		});
		const result = JSON.parse(raw.trim());
		expect(result.healthStatus).toBe(200);
		expect(result.commands).toBeGreaterThan(0);
		expect(result.nodesStatus).toBe(200);
		expect(result.nodesSuccess).toBe(true);
	});
});
