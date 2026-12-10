/**
 * @fileoverview Regression test for Mail F8d finding ID 16: committing a newly created `'running'`
 * row and releasing its in-flight reservation must happen atomically inside the lock so a
 * concurrent `reserveSlot` cannot double-count the new row + `inFlight` and return a spurious
 * `429 RATE_LIMITED` below 8 tasks.
 */

import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { APPROVER_PROTOCOL } from '@lushly-dev/loam-kernel/mounted';
import type { ProjectionAppV1 } from '@lushly-dev/loam-manifest';
import { SERVER_LIMITS_V1 } from '@lushly-dev/loam-manifest/server';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import {
	CLIENT_CAPABILITIES_KEY,
	CLIENT_INFO_KEY,
	PROTOCOL_VERSION_KEY,
	TASKS_EXTENSION_ID,
} from './message.js';
import { createRelay, type Relay } from './route.js';
import { RELAY_TASK_TABLE } from './tasks.js';

const ORIGIN = 'https://loam.test';
const MODERN_TASKS_META = {
	[PROTOCOL_VERSION_KEY]: APPROVER_PROTOCOL,
	[CLIENT_INFO_KEY]: { name: 'loam', version: '1' },
	[CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION_ID]: {} } },
};

describe('Mail F8d ID 16: atomic commit and in-flight slot release prevents spurious 429 below 8 tasks', () => {
	let relay: Relay | undefined;
	let server: Server | undefined;

	afterEach(async () => {
		await relay?.close();
		relay = undefined;
		if (server) {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server?.close(() => resolve()));
			server = undefined;
		}
	});

	it('never double-counts the 7th committed row alongside its in-flight slot when the 8th create arrives concurrently', async () => {
		const store = new MemoryAdapter();
		const origBatch = store.batch.bind(store);
		let writeCount = 0;
		let seventhWritten!: () => void;
		const seventhWrittenP = new Promise<void>((resolve) => {
			seventhWritten = resolve;
		});
		let releaseSeventh!: () => void;
		const releaseSeventhP = new Promise<void>((resolve) => {
			releaseSeventh = resolve;
		});

		// Pause task #7 right AFTER its row is persisted to storage, before commit/recordCreated returns.
		store.batch = async (ops) => {
			const res = await origBatch(ops);
			if (ops.some((op) => op.method === 'PUT' && op.path.startsWith(`/${RELAY_TASK_TABLE}/`))) {
				writeCount++;
				if (writeCount === 7) {
					seventhWritten();
					await releaseSeventhP;
				}
			}
			return res;
		};

		let seq = 0;
		const fakeFetch: typeof fetch = async (_input, init) => {
			const req = JSON.parse(String(init?.body ?? '{}')) as {
				id?: number | string;
				method?: string;
				params?: { name?: string };
			};
			if (req.method === 'server/discover') {
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						result: {
							supportedVersions: [APPROVER_PROTOCOL],
							capabilities: { tools: {} },
							_meta: { 'io.modelcontextprotocol/serverInfo': { name: 'work', version: '1.0.0' } },
						},
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (req.method === 'tools/call' && req.params?.name === 'afd-help') {
				const body = {
					success: true,
					data: {
						toolStrategy: 'hybrid',
						firstClassTools: ['work-rebuild'],
						commands: [{ name: 'work-rebuild', description: 'Rebuild' }],
					},
				};
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						result: {
							resultType: 'complete',
							structuredContent: body,
							content: [{ type: 'text', text: JSON.stringify(body) }],
						},
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (req.method === 'tools/call' && req.params?.name === 'afd-detail') {
				const body = {
					success: true,
					data: [
						{
							name: 'work-rebuild',
							title: 'Rebuild',
							description: 'Rebuild',
							mutation: true,
							task: 'optional',
							found: true,
							callable: true,
							inputSchema: { type: 'object', properties: {} },
						},
					],
				};
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						result: {
							resultType: 'complete',
							structuredContent: body,
							content: [{ type: 'text', text: JSON.stringify(body) }],
						},
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response(
				JSON.stringify({
					jsonrpc: '2.0',
					id: req.id,
					result: {
						resultType: 'task',
						taskId: `atomic-task-${++seq}`,
						status: 'working',
						createdAt: '2026-12-08T09:00:00Z',
						ttlMs: 60_000,
						pollIntervalMs: 2_000,
					},
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		};

		relay = createRelay({
			origin: ORIGIN,
			workspace: 'acme',
			limits: { ...SERVER_LIMITS_V1, relay_concurrency_per_person: 16 },
			instances: [
				{
					entry: {
						instance: 'work',
						app: 'work',
						package: 'apps/work/',
						order: 1,
						transport: 'http',
						prefix: 'work',
						route: 'mounts/work/mcp',
						tasks: true,
						expose: { palette: true, agent: true },
						commands: { 'work-rebuild': { expose: { palette: true, agent: true } } },
					} as unknown as ProjectionAppV1,
					url: 'http://upstream.test/mcp',
					manifest: async () =>
						({
							manifest_version: 2,
							protocol: 1,
							plugin: {
								id: 'work',
								title: 'Work',
								version: '0.1.0',
								kind: 'mounted',
								domains: ['work'],
							},
							mount: { prefix: 'work', transport: 'http' },
						}) as never,
				},
			],
			session: async () => ({ person: 'usr_ada' }),
			membership: async () => ({
				mode: 'provider',
				members: new Map([['usr_ada', 'owner']]),
				digest: 'd',
			}),
			workspaceApp: async (id) => ({
				id,
				workspace: 'acme',
				app: 'work',
				package: '@test/work',
				listed: 'g1',
				overrides: {},
				updatedAt: 1_700_000_000_000,
				updatedBy: 'usr_ada',
			}),
			projects: async () => [],
			journal: async () => {},
			taskStore: store,
			fetch: fakeFetch,
			scheduleDiscovery: false,
		});
		await relay.catalogs.rediscover('work');

		server = createServer((req, res) => {
			void relay?.handle(req, res, (req.url ?? '/').slice(1));
		});
		await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
		const addr = server.address() as AddressInfo;

		const sendCreate = (id: number) =>
			new Promise<{ status: number; body: string }>((resolve, reject) => {
				const req = request(
					{
						hostname: '127.0.0.1',
						port: addr.port,
						path: '/mounts/work/mcp',
						method: 'POST',
						headers: { origin: ORIGIN, 'content-type': 'application/json' },
					},
					(incoming) => {
						const chunks: Buffer[] = [];
						incoming.on('data', (c: Buffer) => chunks.push(c));
						incoming.on('end', () =>
							resolve({
								status: incoming.statusCode ?? 0,
								body: Buffer.concat(chunks).toString('utf8'),
							})
						);
					}
				);
				req.on('error', reject);
				req.end(
					JSON.stringify({
						jsonrpc: '2.0',
						id,
						method: 'tools/call',
						params: { name: 'work-rebuild', arguments: {}, _meta: MODERN_TASKS_META },
					})
				);
			});

		// Create 6 running tasks sequentially.
		for (let i = 1; i <= 6; i++) {
			expect((await sendCreate(i)).status).toBe(200);
		}

		// Start task #7 and wait until its row is written to storage (still holding its inFlight slot).
		const p7 = sendCreate(7);
		await seventhWrittenP;

		// Fire task #8 concurrently during that window.
		const p8 = sendCreate(8);
		await new Promise((resolve) => setTimeout(resolve, 25));
		releaseSeventh();

		const [r7, r8] = await Promise.all([p7, p8]);
		expect(r7.status).toBe(200);
		// Task #8 is the 8th task (cap is 8): must succeed with 200, never spurious 429 RATE_LIMITED!
		expect(r8.status).toBe(200);
	});
});
