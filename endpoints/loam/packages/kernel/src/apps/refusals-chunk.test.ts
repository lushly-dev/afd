/**
 * The manifest's refusal mapping is imported only when a manifest's schema refuses it (#3143), and a mapping that
 * fails, or whose import is rejected as a `refusals` chunk that cannot be fetched is, refuses that app alone (D66).
 * That the page's bundle keeps the chunk apart is `budget`'s to hold: Node loads it with `/validate` anyway.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createFixedEnvironment,
	createFixturePorts,
	createTestKernel,
	type FixturePackage,
	PROBE_MANIFEST,
	probeDefinition,
	probeDeployment,
} from '../testing.js';
import type { AppSummary, LoamKernel } from '../types.js';
import { loadRefusals } from './refusals-loader.js';

const mapped = vi.hoisted(() => ({ count: 0 }));
vi.mock('@lushly-dev/loam-manifest/refusals', () => ({
	manifestRefused: () => {
		mapped.count += 1;
		throw new Error('The mapping failed');
	},
	projectionRefused: () => {
		throw new Error('Not a projection test');
	},
}));
vi.mock('./refusals-loader.js', () => ({
	loadRefusals: vi.fn(() => import('@lushly-dev/loam-manifest/refusals')),
}));

const kernels: LoamKernel[] = [];
beforeEach(() => {
	mapped.count = 0;
	vi.mocked(loadRefusals).mockClear();
});
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

async function boot(instances: string[], packages: Record<string, FixturePackage>) {
	const { kernel } = await createTestKernel({
		deployment: probeDeployment(
			instances.map((instance) => ({ instance, app: instance, package: `apps/${instance}/` }))
		),
		ports: createFixturePorts(packages),
		environment: createFixedEnvironment(),
	});
	kernels.push(kernel);
	return kernel;
}

async function statusOf(kernel: LoamKernel, instance: string): Promise<AppSummary | undefined> {
	const { data } = await kernel.call<{ apps: AppSummary[] }>('app-list');
	return data?.apps.find((app) => app.instance === instance);
}

const probe = { manifest: PROBE_MANIFEST, definition: probeDefinition() };
/** Refused by the schema: a key the manifest does not admit. */
const schemaRefused = { manifest: { ...PROBE_MANIFEST, unknown_key: true } };

async function expectOnlyBadRefused(kernel: LoamKernel, message: string): Promise<void> {
	const bad = await statusOf(kernel, 'bad');
	expect(bad?.state).toBe('refused');
	expect(bad?.error?.code).toBe('MANIFEST_INVALID');
	expect(bad?.error?.message).toContain(message);
	expect((await statusOf(kernel, 'probe'))?.state).toBe('ready');
	expect((await kernel.call('probe-list')).success).toBe(true);
}

describe('the refusal mapping, imported only when a schema refuses', () => {
	it('is not imported when every manifest is accepted', async () => {
		const kernel = await boot(['probe'], { 'apps/probe/': probe });
		expect((await statusOf(kernel, 'probe'))?.state).toBe('ready');
		expect(loadRefusals).not.toHaveBeenCalled();
	});

	it('is not imported for a refusal by the rules, which carries its own text', async () => {
		const kernel = await boot(['bad', 'probe'], {
			'apps/bad/': {
				manifest: { ...PROBE_MANIFEST, grants: [{ name: 'teleport', reason: 'r' }] },
			},
			'apps/probe/': probe,
		});
		expect((await statusOf(kernel, 'bad'))?.error?.code).toBe('GRANT_UNKNOWN');
		expect(loadRefusals).not.toHaveBeenCalled();
	});

	it('refuses only the refused app when the mapping fails, and the rest of the shell works', async () => {
		const kernel = await boot(['bad', 'probe'], {
			'apps/bad/': schemaRefused,
			'apps/probe/': probe,
		});
		expect(loadRefusals).toHaveBeenCalledTimes(1);
		expect(mapped.count).toBe(1);
		await expectOnlyBadRefused(kernel, 'The mapping failed');
	});

	it('refuses only the refused app when its import is rejected, and the rest of the shell works', async () => {
		vi.mocked(loadRefusals).mockRejectedValueOnce(new Error('The refusals chunk did not load'));
		const kernel = await boot(['bad', 'probe'], {
			'apps/bad/': schemaRefused,
			'apps/probe/': probe,
		});
		expect(mapped.count).toBe(0);
		await expectOnlyBadRefused(kernel, 'The refusals chunk did not load');
	});
});
