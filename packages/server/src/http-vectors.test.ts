import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { success } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApprovalMiddleware } from './approval.js';
import { defineCommand } from './schema.js';
import { createMcpHandler } from './server.js';

interface HttpVectors {
	headers: Array<{
		id: string;
		description: string;
		headers: Record<string, string>;
		body: Record<string, unknown>;
		expect: {
			status?: number;
			statusIn?: number[];
			hasResult?: boolean;
			jsonRpcErrorCode?: number;
		};
	}>;
	methods: Array<{
		id: string;
		description: string;
		method: string;
		headers: Record<string, string>;
		expect: { status: number };
	}>;
	security: Array<{
		id: string;
		description: string;
		allowedOrigins: string[];
		headers: Record<string, string>;
		expect: { statusIn: number[] };
	}>;
	bodyCap: {
		maxBodyBytes: number;
		cases: Array<{
			id: string;
			description: string;
			textLength: number;
			expect: { status: number };
		}>;
	};
	instances: Array<{
		id: string;
		description: string;
		config: {
			instances: 'single' | 'multiple';
			confirmations: 'off' | 'enforce' | 'require-human';
			confirmationKeyBytes?: number | null;
			approval: null | {
				replay: 'single-use' | 'within-ttl';
				hasNonceStore: boolean;
				relay: 'off' | 'mcp-elicitation';
			};
		};
		expect: { accepted: boolean };
	}>;
}

const VECTORS: HttpVectors = JSON.parse(
	readFileSync(new URL('../../../spec/vectors/http.json', import.meta.url), 'utf8')
);

const echoCommand = defineCommand({
	name: 'item-echo',
	description: 'Echo text',
	expose: { mcp: true },
	input: z.object({ text: z.string() }),
	async handler(input) {
		return success({ text: input.text });
	},
});

async function withServer<T>(
	options: Parameters<typeof createMcpHandler>[0],
	fn: (url: string) => Promise<T>
): Promise<T> {
	const handler = createMcpHandler(options);
	const server: Server = createServer((req, res) => {
		void handler(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	const { port } = server.address() as AddressInfo;
	try {
		return await fn(`http://127.0.0.1:${port}/mcp`);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await handler.dispose();
	}
}

describe('spec/vectors/http.json', () => {
	describe('headers', () => {
		for (const tc of VECTORS.headers) {
			it(`${tc.id}: ${tc.description}`, async () => {
				await withServer(
					{
						name: 'http-vectors',
						version: '1.0.0',
						commands: [echoCommand],
						toolStrategy: 'individual',
						instances: 'single',
					},
					async (url) => {
						const res = await fetch(url, {
							method: 'POST',
							headers: {
								'Content-Type': 'application/json',
								Accept: 'application/json, text/event-stream',
								...tc.headers,
							},
							body: JSON.stringify(tc.body),
						});
						if (tc.expect.status !== undefined) expect(res.status).toBe(tc.expect.status);
						if (tc.expect.statusIn) expect(tc.expect.statusIn).toContain(res.status);
						const json = (await res.json()) as Record<string, unknown>;
						if (tc.expect.hasResult) expect(json.result).toBeDefined();
						if (tc.expect.jsonRpcErrorCode !== undefined) {
							expect((json.error as { code?: number })?.code).toBe(tc.expect.jsonRpcErrorCode);
						}
					}
				);
			});
		}
	});

	describe('methods', () => {
		for (const tc of VECTORS.methods) {
			it(`${tc.id}: ${tc.description}`, async () => {
				await withServer(
					{
						name: 'http-vectors',
						version: '1.0.0',
						commands: [echoCommand],
						instances: 'single',
					},
					async (url) => {
						const res = await fetch(url, { method: tc.method, headers: tc.headers });
						expect(res.status).toBe(tc.expect.status);
					}
				);
			});
		}
	});

	describe('security', () => {
		for (const tc of VECTORS.security) {
			it(`${tc.id}: ${tc.description}`, async () => {
				await withServer(
					{
						name: 'http-vectors',
						version: '1.0.0',
						commands: [echoCommand],
						allowedOrigins: tc.allowedOrigins,
						instances: 'single',
					},
					async (url) => {
						const body = JSON.stringify({
							jsonrpc: '2.0',
							id: 1,
							method: 'server/discover',
							params: {
								_meta: {
									'io.modelcontextprotocol/protocolVersion': '2026-07-28',
									'io.modelcontextprotocol/clientCapabilities': {},
								},
							},
						});
						if (tc.headers.Host) {
							const { request } = await import('node:http');
							const target = new URL(url);
							const status = await new Promise<number>((resolve, reject) => {
								const req = request(
									{
										hostname: target.hostname,
										port: target.port,
										path: target.pathname,
										method: 'POST',
										headers: {
											Host: tc.headers.Host,
											'Content-Type': 'application/json',
											Accept: 'application/json',
											'MCP-Protocol-Version': '2026-07-28',
											'Mcp-Method': 'server/discover',
											'Content-Length': Buffer.byteLength(body),
										},
									},
									(res) => {
										res.resume();
										resolve(res.statusCode ?? 0);
									}
								);
								req.on('error', reject);
								req.end(body);
							});
							expect(tc.expect.statusIn).toContain(status);
						} else {
							const res = await fetch(url, {
								method: 'POST',
								headers: {
									'Content-Type': 'application/json',
									Accept: 'application/json, text/event-stream',
									'MCP-Protocol-Version': '2026-07-28',
									'Mcp-Method': 'server/discover',
									...tc.headers,
								},
								body,
							});
							expect(tc.expect.statusIn).toContain(res.status);
						}
					}
				);
			});
		}
	});

	describe('bodyCap', () => {
		for (const tc of VECTORS.bodyCap.cases) {
			it(`${tc.id}: ${tc.description}`, async () => {
				await withServer(
					{
						name: 'http-vectors',
						version: '1.0.0',
						commands: [echoCommand],
						toolStrategy: 'individual',
						maxBodyBytes: VECTORS.bodyCap.maxBodyBytes,
						instances: 'single',
					},
					async (url) => {
						const res = await fetch(url, {
							method: 'POST',
							headers: {
								'Content-Type': 'application/json',
								Accept: 'application/json, text/event-stream',
								'MCP-Protocol-Version': '2026-07-28',
								'Mcp-Method': 'tools/call',
								'Mcp-Name': 'item-echo',
							},
							body: JSON.stringify({
								jsonrpc: '2.0',
								id: 1,
								method: 'tools/call',
								params: {
									name: 'item-echo',
									arguments: { text: 'a'.repeat(tc.textLength) },
									_meta: {
										'io.modelcontextprotocol/protocolVersion': '2026-07-28',
										'io.modelcontextprotocol/clientCapabilities': {},
									},
								},
							}),
						});
						expect(res.status).toBe(tc.expect.status);
					}
				);
			});
		}
	});

	describe('instances', () => {
		for (const tc of VECTORS.instances) {
			it(`${tc.id}: ${tc.description}`, () => {
				const cfg = tc.config;
				const middleware = cfg.approval
					? [
							createApprovalMiddleware({
								secret: 'a'.repeat(32),
								replay: cfg.approval.replay,
								nonceStore: cfg.approval.hasNonceStore ? { consume: () => true } : undefined,
								relay: cfg.approval.relay === 'mcp-elicitation' ? 'mcp-elicitation' : undefined,
							}),
						]
					: [];
				const confirmationKey =
					typeof cfg.confirmationKeyBytes === 'number'
						? 'k'.repeat(cfg.confirmationKeyBytes)
						: undefined;

				const build = () =>
					createMcpHandler({
						name: 'http-vectors',
						version: '1.0.0',
						commands: [echoCommand],
						instances: cfg.instances,
						confirmations: cfg.confirmations,
						confirmationKey,
						middleware,
					});

				if (tc.expect.accepted) {
					const handler = build();
					void handler.dispose();
				} else {
					expect(build).toThrow();
				}
			});
		}
	});
});
