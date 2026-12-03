/**
 * @fileoverview Shared vector suite for `_meta["dev.afd/contract"]`
 * (`spec/vectors/contract-advertisement.json`, #1927).
 */

import { readFileSync } from 'node:fs';
import {
	AFD_CONTRACT_META_KEY,
	AFD_CONTRACT_VERSION,
	buildServerContract,
	MemoryJournalSink,
	parseServerContract,
	success,
	TS_SUPPORTED_PROFILES,
} from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
	modernMeta,
	postJsonRpc,
	postModern,
	toolResult,
	useCleanups,
} from '../../core/test-support/mcp-http.js';
import { loadSpec, loadVectors, SPEC_ROOT } from '../../core/test-support/vectors.js';
import { connectHttp, serveMcp, stdioWire } from '../test-support/mcp-clients.js';
import { createApprovalMiddleware } from './approval.js';
import { createJournalMiddleware } from './journal.js';
import { MODERN_PROTOCOL_VERSION } from './mcp-modern.js';
import { defineCommand } from './schema.js';
import { createSharedHttpRuntime, type McpHandlerOptions } from './server.js';

const VECTORS = loadVectors('contract-advertisement');
const REGISTRY = loadSpec<{
	profiles: Array<{ id: string; version: string; capabilities: string[] }>;
}>('registry.json');
const TS_CAPS = loadSpec<{ capabilities: Record<string, { status: string }> }>(
	'capabilities/typescript.json'
);
const SPEC_VERSION = readFileSync(new URL('VERSION', SPEC_ROOT), 'utf8').trim();

const cleanups = useCleanups();

function buildOptions(features: Record<string, boolean>): McpHandlerOptions {
	const ping = defineCommand({
		name: 'item-echo',
		description: 'Echo a value',
		expose: { mcp: true },
		...(features.tasks ? { task: 'optional' as const } : {}),
		input: z.object({ value: z.string().optional() }),
		handler: async (input) => success({ value: input.value ?? 'ok' }),
	});
	const middleware = [];
	if (features.approvals) {
		middleware.push(createApprovalMiddleware({ secret: 'a'.repeat(32) }));
	}
	if (features.journal) {
		middleware.push(createJournalMiddleware(new MemoryJournalSink()));
	}
	return {
		name: 'contract-vectors',
		version: '1.0.0',
		commands: [ping],
		host: '127.0.0.1',
		instances: 'single',
		toolStrategy: 'individual',
		middleware,
		...(features.authorization
			? {
					auth: {
						resource: 'https://example.test/mcp',
						authorizationServers: ['https://auth.example.test'],
						verifier: {
							verify: async () => ({
								ok: true as const,
								credentials: {
									subject: 'u1',
									issuer: 'https://auth.example.test',
									clientId: 'c1',
									resource: 'https://example.test/mcp',
									scopes: [],
									issuedAt: Math.floor(Date.now() / 1000) - 10,
									expiresAt: Math.floor(Date.now() / 1000) + 3600,
								},
							}),
						},
					},
				}
			: {}),
		// `tasksInput` absent means the default (`allowInput` on); `false` turns it off.
		...(features.tasks && features.tasksInput === false
			? { taskOptions: { allowInput: false } }
			: {}),
		...(features.confirmations ? { confirmations: 'enforce' as const } : {}),
		...(features.contexts ? { contexts: [{ name: 'work', description: 'Work' }] } : {}),
		...(features.idempotency ? { idempotency: {} } : {}),
		...(features.resourcesAndSkills
			? {
					resources: {
						list: () => [
							{ uri: 'ui://app/home', name: 'home', mimeType: 'text/html;profile=mcp-app' },
						],
						read: async () => ({
							content: '<p>hi</p>',
							mimeType: 'text/html;profile=mcp-app',
						}),
					},
				}
			: {}),
	};
}

async function queryStdioContract(
	options: McpHandlerOptions,
	era: 'modern' | 'legacy'
): Promise<Record<string, unknown>> {
	const runtime = createSharedHttpRuntime(options);
	cleanups.push(() => runtime.dispose());
	const wire = await stdioWire(cleanups, runtime.modernDeps, runtime.contextState);

	if (era === 'modern') {
		await wire.send({
			jsonrpc: '2.0',
			id: 1,
			method: 'server/discover',
			params: { _meta: modernMeta() },
		});
	} else {
		await wire.send({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2025-11-25',
				capabilities: {},
				clientInfo: { name: 'test', version: '0' },
			},
		});
	}

	const response = await wire.reply(1);
	expect(response).toBeDefined();
	const result = response?.result as { _meta?: Record<string, unknown> };
	expect(result?._meta?.[AFD_CONTRACT_META_KEY]).toBeDefined();
	return result._meta?.[AFD_CONTRACT_META_KEY] as Record<string, unknown>;
}

async function queryHttpContract(
	options: McpHandlerOptions,
	era: 'modern' | 'legacy' | 'message-2024'
): Promise<Record<string, unknown>> {
	const { url: base } = await serveMcp(cleanups, options, { path: '' });
	const authHeader: Record<string, string> = options.auth
		? { Authorization: 'Bearer valid-token' }
		: {};

	if (era === 'modern') {
		const res = await postModern<{ _meta?: Record<string, unknown> }>(
			`${base}/mcp`,
			'server/discover',
			{},
			{ headers: authHeader }
		);
		expect(res.status).toBe(200);
		return res.body.result?._meta?.[AFD_CONTRACT_META_KEY] as Record<string, unknown>;
	}

	const endpoint = era === 'message-2024' ? `${base}/message` : `${base}/mcp`;
	const res = await postJsonRpc<{ _meta?: Record<string, unknown> }>(
		endpoint,
		{
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: era === 'message-2024' ? '2024-11-05' : '2025-11-25',
				capabilities: {},
				clientInfo: { name: 'test', version: '0' },
			},
		},
		{ Accept: 'application/json, text/event-stream', ...authHeader }
	);
	expect(res.status).toBe(200);
	return res.body.result?._meta?.[AFD_CONTRACT_META_KEY] as Record<string, unknown>;
}

describe('contract-advertisement registry sync (#1927)', () => {
	it('AFD_CONTRACT_VERSION matches spec/VERSION', () => {
		expect(AFD_CONTRACT_VERSION).toBe(SPEC_VERSION);
		expect(VECTORS.coreVersion).toBe(SPEC_VERSION);
	});

	it('TS_SUPPORTED_PROFILES matches spec/registry.json and spec/capabilities/typescript.json', () => {
		const expected: Record<string, string> = {};
		for (const profile of REGISTRY.profiles) {
			const statuses = profile.capabilities
				.map((cap) => TS_CAPS.capabilities[cap]?.status)
				.filter((status) => status !== 'na');
			if (statuses.length > 0 && statuses.every((status) => status === 'yes')) {
				expected[profile.id] = profile.version;
			}
		}
		expect(TS_SUPPORTED_PROFILES).toEqual(expected);
	});
});

describe('contract-advertisement builder vectors (#1927)', () => {
	for (const tc of VECTORS.builder) {
		it(tc.id, () => {
			const built = buildServerContract(tc.profiles, tc.version);
			if (tc.expectKeys) {
				expect(Object.keys(built.profiles)).toEqual(tc.expectKeys);
			}
			expect(JSON.stringify(built)).toBe(tc.expectJson);
		});
	}
});

describe('contract-advertisement server vectors (#1927)', () => {
	for (const tc of VECTORS.server) {
		const eras =
			tc.transport === 'http'
				? (['modern', 'legacy', 'message-2024'] as const)
				: (['modern', 'legacy'] as const);
		for (const era of eras) {
			it(`${tc.id} (${era})`, async () => {
				const options = buildOptions(tc.features);
				const contract =
					tc.transport === 'http'
						? await queryHttpContract(options, era)
						: await queryStdioContract(options, era as 'modern' | 'legacy');

				expect(contract.version).toBe(SPEC_VERSION);
				const profiles = contract.profiles as Record<string, { version: string }>;
				const keys = Object.keys(profiles);
				expect(keys).toEqual([...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

				// `expectVersions` pins the version a profile is advertised at on this server; other
				// profiles are expected at the version TypeScript supports.
				const expectVersions: Record<string, string> = tc.expectVersions ?? {};
				const versionOf = (id: string) => expectVersions[id] ?? TS_SUPPORTED_PROFILES[id];
				for (const id of tc.expectPresent ?? []) {
					expect(profiles[id]).toEqual({ version: versionOf(id) });
				}
				for (const id of tc.expectIfSupported ?? []) {
					if (TS_SUPPORTED_PROFILES[id]) {
						expect(profiles[id]).toEqual({ version: versionOf(id) });
					} else {
						expect(profiles[id]).toBeUndefined();
					}
				}
				for (const id of tc.expectAbsent ?? []) {
					expect(profiles[id]).toBeUndefined();
				}
				// Every pinned version is checked directly, whether or not the id is also listed above.
				for (const [id, version] of Object.entries(expectVersions)) {
					if (TS_SUPPORTED_PROFILES[id]) {
						expect(profiles[id]).toEqual({ version });
					}
				}
			});
		}
	}
});

describe('contract-advertisement client parser vectors (#1927)', () => {
	for (const tc of VECTORS.client) {
		it(tc.id, () => {
			const parsed = parseServerContract(tc.meta);
			if (tc.expect === null) {
				expect(parsed).toBeUndefined();
			} else {
				expect(parsed).toEqual(tc.expect);
			}
		});
	}
});

describe('contract-advertisement ignored vectors (#1927)', () => {
	for (const tc of VECTORS.ignored) {
		it(tc.id, async () => {
			const { url } = await serveMcp(cleanups, buildOptions({}));
			const client = await connectHttp(cleanups, url, {
				name: 'plain-mcp-client',
				version: '1.0.0',
				options: {
					versionNegotiation: {
						mode: tc.era === 'modern' ? { pin: MODERN_PROTOCOL_VERSION } : 'legacy',
					},
				},
			});

			const listed = await client.listTools();
			expect(listed.tools.some((t) => t.name === 'item-echo')).toBe(true);
			const called = await client.callTool({ name: 'item-echo', arguments: { value: 'hello' } });
			expect(toolResult(called)).toMatchObject({
				success: true,
				data: { value: 'hello' },
			});
		});
	}

	it('advertises authorization on HTTP but omits it on stdio for the same auth-configured server', async () => {
		const options = buildOptions({ authorization: true });
		for (const era of ['modern', 'legacy'] as const) {
			const httpContract = await queryHttpContract(options, era);
			const stdioContract = await queryStdioContract(options, era);
			const httpProfiles = httpContract.profiles as Record<string, unknown>;
			const stdioProfiles = stdioContract.profiles as Record<string, unknown>;
			expect(httpProfiles.authorization).toEqual({ version: '1.0' });
			expect(httpProfiles.http).toEqual({ version: '1.0' });
			expect(stdioProfiles.authorization).toBeUndefined();
			expect(stdioProfiles.http).toBeUndefined();
		}
	});
});
