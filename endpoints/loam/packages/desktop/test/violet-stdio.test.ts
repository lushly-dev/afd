/**
 * P5-B8 desktop stdio proof: mounts stock unmodified `@lushly-dev/violet-server` (`dist/bin.js --memory`)
 * directly over `transport = "stdio"` through Loam's Rust host, discovers its tools via plain-MCP
 * `tools/list` fallback (`plainMcp: true`), and runs `violet-node-list`, `violet-token-resolve`,
 * and `violet-node-export` with zero Loam-specific code in `foundations/violet/` or `endpoints/violet-server/`.
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	type Desktop,
	desktopDeployment,
	LOAM,
	openDesktop,
	packApp,
	untilInstance,
} from './harness';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const VIOLET_BIN = resolve(HERE, '../../../../violet-server/dist/bin.js');

let desktop: Desktop;

async function apps(): Promise<string[]> {
	if (!existsSync(VIOLET_BIN)) {
		throw new Error(`Stock violet-server binary missing at ${VIOLET_BIN}`);
	}
	const violetPkg = await packApp(join(LOAM, 'packages/web/test/mounted/apps/violet'));
	return [
		'[apps.violet]',
		'app = "violet"',
		`package = ${JSON.stringify(violetPkg)}`,
		'transport = "stdio"',
		`command = [${JSON.stringify(process.execPath)}, ${JSON.stringify(VIOLET_BIN)}, "--memory"]`,
		'prefix = "violet"',
		'audience = "person"',
		'labels = "per-part"',
		'[apps.violet.commands."violet-node-create"]',
		'expose = { palette = true, agent = true }',
		'[apps.violet.commands."violet-token-add"]',
		'expose = { palette = true, agent = true }',
	];
}

beforeAll(async () => {
	desktop = await openDesktop({ deployment: desktopDeployment(await apps()) });
	await untilInstance(desktop, 'violet', 'ready');
}, 240_000);

afterAll(async () => {
	await desktop?.close();
});

describe('P5-B8: stock Violet over desktop stdio transport', () => {
	it('discovers stock violet-server via plain-MCP fallback and runs violet-node-list, violet-token-resolve, and violet-node-export', async () => {
		const listed = (await desktop.call('app-instance-list', {})) as {
			data?: {
				instances: Array<{
					instance: string;
					plainMcp?: boolean;
					warnings: Array<{ code: string }>;
				}>;
			};
		};
		const row = listed.data?.instances.find((item) => item.instance === 'violet');
		expect(row?.plainMcp).toBe(true);
		expect(row?.warnings.some((w) => w.code === 'MOUNT_PLAIN_MCP_WHOLE_ONLY')).toBe(true);

		expect((await desktop.call('violet-node-list', {})).success).toBe(true);
		expect(
			(await desktop.call('violet-node-create', { id: 'brand', name: 'Brand', type: 'root' }))
				.success
		).toBe(true);
		expect(
			(
				await desktop.call('violet-token-add', {
					nodeId: 'brand',
					tokenId: 'color.brand.primary',
					value: '#3366ff',
					metadata: { category: 'color' },
				})
			).success
		).toBe(true);

		const resolved = await desktop.call('violet-token-resolve', { nodeId: 'brand' });
		expect(resolved.success).toBe(true);
		expect(JSON.stringify(resolved.data)).toContain('color.brand.primary');

		const exported = await desktop.call('violet-node-export', { nodeId: 'brand', format: 'css' });
		expect(exported.success).toBe(true);
		expect(JSON.stringify(exported.data)).toContain('--color-brand-primary');
	});
});
