/**
 * @fileoverview Client contract advertisement tests (`McpClient.getServerContract()` and
 * `StreamableHttpTransport.getServerContract()`, #1927).
 */

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AFD_CONTRACT_META_KEY, parseServerContract } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it } from 'vitest';
import { McpClient } from './client.js';
import { MODERN_PROTOCOL_VERSION, StreamableHttpTransport } from './streamable-http.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const VECTORS = JSON.parse(
	readFileSync(resolve(REPO_ROOT, 'spec/vectors/contract-advertisement.json'), 'utf8')
);

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

/** Start a minimal mock MCP HTTP server returning `meta` on `server/discover` and `initialize`. */
async function startMockServer(meta: Record<string, unknown> | null): Promise<string> {
	const server = createServer(async (req, res) => {
		if (req.method !== 'POST') {
			res.writeHead(405, { Allow: 'POST' });
			res.end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const text = Buffer.concat(chunks).toString('utf8');
		if (!text) {
			res.writeHead(202);
			res.end();
			return;
		}
		const body = JSON.parse(text) as {
			id?: string | number;
			method?: string;
		};
		if (body.id === undefined) {
			res.writeHead(202);
			res.end();
			return;
		}
		let result: Record<string, unknown>;
		if (body.method === 'server/discover') {
			result = {
				supportedVersions: [MODERN_PROTOCOL_VERSION],
				capabilities: { tools: {} },
				_meta: {
					'io.modelcontextprotocol/serverInfo': { name: 'mock', version: '1.0.0' },
					...(meta ?? {}),
				},
			};
		} else if (body.method === 'initialize') {
			result = {
				protocolVersion: '2025-11-25',
				capabilities: { tools: {} },
				serverInfo: { name: 'mock', version: '1.0.0' },
				...(meta ? { _meta: meta } : {}),
			};
		} else if (body.method === 'tools/list') {
			result = { tools: [] };
		} else {
			result = {};
		}
		res.writeHead(200, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
	});
	await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
	cleanups.push(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}

describe('Client contract advertisement vectors (#1927)', () => {
	for (const tc of VECTORS.client) {
		it(`parseServerContract: ${tc.id}`, () => {
			const parsed = parseServerContract(tc.meta);
			expect(parsed).toEqual(tc.expect ?? undefined);
			if (parsed && tc.expect) {
				expect(Object.keys(parsed.profiles)).toEqual(Object.keys(tc.expect.profiles));
				for (const key of Object.keys(tc.expect.profiles)) {
					expect(Object.hasOwn(parsed.profiles, key)).toBe(true);
				}
			}
		});
	}

	it('StreamableHttpTransport preserves __proto__ profile ID as an own property', async () => {
		const meta = JSON.parse(
			'{"dev.afd/contract":{"version":"1.0-rc","profiles":{"__proto__":{"version":"1.0"},"http":{"version":"1.0"}}}}'
		) as Record<string, unknown>;
		const url = await startMockServer(meta);
		const transport = new StreamableHttpTransport(url, {
			clientName: 'test',
			clientVersion: '1.0.0',
			mode: 'modern',
		});
		await transport.connect();
		const contract = transport.getServerContract();
		expect(contract?.version).toBe('1.0-rc');
		const protoKey = '__proto__';
		expect(Object.hasOwn(contract?.profiles ?? {}, protoKey)).toBe(true);
		expect(contract?.profiles[protoKey]).toEqual({ version: '1.0' });
		expect(contract?.profiles.http).toEqual({ version: '1.0' });
		transport.disconnect();
	});

	for (const mode of ['modern', 'legacy'] as const) {
		it(`StreamableHttpTransport and McpClient read valid contract in ${mode} era`, async () => {
			const meta = {
				[AFD_CONTRACT_META_KEY]: {
					version: '1.0-rc',
					profiles: {
						http: { version: '1.0' },
						'output-budgets': { version: '1.0' },
					},
				},
			};
			const url = await startMockServer(meta);

			const transport = new StreamableHttpTransport(url, {
				clientName: 'test',
				clientVersion: '1.0.0',
				mode,
			});
			await transport.connect();
			expect(transport.getServerContract()).toEqual({
				version: '1.0-rc',
				profiles: {
					http: { version: '1.0' },
					'output-budgets': { version: '1.0' },
				},
			});
			transport.disconnect();
			expect(transport.getServerContract()).toBeUndefined();

			const client = new McpClient({
				url,
				transport: 'streamable-http',
				protocolMode: mode,
				autoReconnect: false,
			});
			await client.connect();
			expect(client.getServerContract()).toEqual({
				version: '1.0-rc',
				profiles: {
					http: { version: '1.0' },
					'output-budgets': { version: '1.0' },
				},
			});
			await client.disconnect();
			expect(client.getServerContract()).toBeUndefined();
		});

		it(`StreamableHttpTransport and McpClient treat malformed contract as undefined in ${mode} era`, async () => {
			const url = await startMockServer({ [AFD_CONTRACT_META_KEY]: 'not-an-object' });
			const client = new McpClient({
				url,
				transport: 'streamable-http',
				protocolMode: mode,
				autoReconnect: false,
			});
			await client.connect();
			expect(client.getServerContract()).toBeUndefined();
			await client.disconnect();
		});
	}
});
