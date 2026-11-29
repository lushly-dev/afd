/**
 * @fileoverview Shared vector suite for `_meta["dev.afd/contract"]`
 * (`spec/vectors/contract-advertisement.json`, #1927).
 */

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	AFD_CONTRACT_META_KEY,
	AFD_CONTRACT_VERSION,
	buildServerContract,
	MemoryJournalSink,
	parseServerContract,
	success,
	TS_SUPPORTED_PROFILES,
} from '@lushly-dev/afd-core';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApprovalMiddleware } from './approval.js';
import { createJournalMiddleware } from './journal.js';
import { MODERN_PROTOCOL_VERSION, serveModernStdio } from './mcp-modern.js';
import { defineCommand } from './schema.js';
import { createMcpHandler, createSharedHttpRuntime, type McpHandlerOptions } from './server.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const VECTORS = JSON.parse(
	readFileSync(
		new URL('../../../spec/vectors/contract-advertisement.json', import.meta.url),
		'utf8'
	)
);
const REGISTRY = JSON.parse(readFileSync(resolve(REPO_ROOT, 'spec/registry.json'), 'utf8')) as {
	profiles: Array<{ id: string; version: string; capabilities: string[] }>;
};
const TS_CAPS = JSON.parse(
	readFileSync(resolve(REPO_ROOT, 'spec/capabilities/typescript.json'), 'utf8')
) as { capabilities: Record<string, { status: string }> };
const SPEC_VERSION = readFileSync(resolve(REPO_ROOT, 'spec/VERSION'), 'utf8').trim();

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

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
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	const handle = serveModernStdio(runtime.modernDeps, runtime.contextState, serverSide);
	const received: Array<Record<string, unknown>> = [];
	clientSide.onmessage = (msg) => {
		received.push(msg as Record<string, unknown>);
	};
	await clientSide.start();
	cleanups.push(async () => {
		await clientSide.close();
		await handle.close();
		runtime.dispose();
	});

	if (era === 'modern') {
		await clientSide.send({
			jsonrpc: '2.0',
			id: 1,
			method: 'server/discover',
			params: {
				_meta: {
					'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
					'io.modelcontextprotocol/clientCapabilities': {},
					'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
				},
			},
		} as never);
	} else {
		await clientSide.send({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2025-11-25',
				capabilities: {},
				clientInfo: { name: 'test', version: '0' },
			},
		} as never);
	}

	const deadline = Date.now() + 2_000;
	let response: Record<string, unknown> | undefined;
	while (Date.now() < deadline) {
		response = received.find((m) => m.id === 1);
		if (response) break;
		await new Promise((r) => setTimeout(r, 10));
	}
	expect(response).toBeDefined();
	const result = response?.result as { _meta?: Record<string, unknown> };
	expect(result?._meta?.[AFD_CONTRACT_META_KEY]).toBeDefined();
	return result._meta?.[AFD_CONTRACT_META_KEY] as Record<string, unknown>;
}

async function queryHttpContract(
	options: McpHandlerOptions,
	era: 'modern' | 'legacy' | 'message-2024'
): Promise<Record<string, unknown>> {
	const handler = createMcpHandler(options);
	const httpServer = createServer(handler);
	await new Promise<void>((resolveListen) => httpServer.listen(0, '127.0.0.1', resolveListen));
	cleanups.push(async () => {
		handler.dispose();
		httpServer.closeAllConnections();
		await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
	});
	const base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
	const authHeader = options.auth ? { Authorization: 'Bearer valid-token' } : {};

	if (era === 'modern') {
		const res = await fetch(`${base}/mcp`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json, text/event-stream',
				'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
				'Mcp-Method': 'server/discover',
				...authHeader,
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'server/discover',
				params: {
					_meta: {
						'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
						'io.modelcontextprotocol/clientCapabilities': {},
						'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
					},
				},
			}),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { result?: { _meta?: Record<string, unknown> } };
		return body.result?._meta?.[AFD_CONTRACT_META_KEY] as Record<string, unknown>;
	}

	const endpoint = era === 'message-2024' ? `${base}/message` : `${base}/mcp`;
	const res = await fetch(endpoint, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			...authHeader,
		},
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: era === 'message-2024' ? '2024-11-05' : '2025-11-25',
				capabilities: {},
				clientInfo: { name: 'test', version: '0' },
			},
		}),
	});
	expect(res.status).toBe(200);
	const text = await res.text();
	const dataLine = /^data: (.*)$/m.exec(text)?.[1];
	const body = JSON.parse(dataLine ?? text) as { result?: { _meta?: Record<string, unknown> } };
	return body.result?._meta?.[AFD_CONTRACT_META_KEY] as Record<string, unknown>;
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

				for (const id of tc.expectPresent ?? []) {
					expect(profiles[id]).toEqual({ version: TS_SUPPORTED_PROFILES[id] });
				}
				for (const id of tc.expectIfSupported ?? []) {
					if (TS_SUPPORTED_PROFILES[id]) {
						expect(profiles[id]).toEqual({ version: TS_SUPPORTED_PROFILES[id] });
					} else {
						expect(profiles[id]).toBeUndefined();
					}
				}
				for (const id of tc.expectAbsent ?? []) {
					expect(profiles[id]).toBeUndefined();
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
			const handler = createMcpHandler(buildOptions({}));
			const httpServer = createServer(handler);
			await new Promise<void>((resolveListen) => httpServer.listen(0, '127.0.0.1', resolveListen));
			cleanups.push(async () => {
				handler.dispose();
				httpServer.closeAllConnections();
				await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
			});
			const url = new URL(`http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`);
			const client = new Client(
				{ name: 'plain-mcp-client', version: '1.0.0' },
				{
					versionNegotiation: {
						mode: tc.era === 'modern' ? { pin: MODERN_PROTOCOL_VERSION } : 'legacy',
					},
				}
			);
			await client.connect(new StreamableHTTPClientTransport(url));
			cleanups.push(() => client.close());

			const listed = await client.listTools();
			expect(listed.tools.some((t) => t.name === 'item-echo')).toBe(true);
			const called = await client.callTool({ name: 'item-echo', arguments: { value: 'hello' } });
			const content = (called as { content: Array<{ text: string }> }).content;
			expect(JSON.parse(content[0]?.text ?? '{}')).toMatchObject({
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
