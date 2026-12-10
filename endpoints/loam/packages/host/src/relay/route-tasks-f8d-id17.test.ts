/**
 * @fileoverview Regression test for Mail F8d finding ID 17: in the SSE-buffered `onTaskCreate`
 * branch, `controller.abort()` must run in a `finally` after `outgoing.end()` so `drained()`
 * backpressure waits for `'drain'` instead of immediately resolving on an already-aborted signal.
 */

import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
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

const ORIGIN = 'https://loam.test';
const MODERN_TASKS_META = {
	[PROTOCOL_VERSION_KEY]: APPROVER_PROTOCOL,
	[CLIENT_INFO_KEY]: { name: 'loam', version: '1' },
	[CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION_ID]: {} } },
};

describe('Mail F8d ID 17: SSE-buffered onTaskCreate respects drained() backpressure', () => {
	let relay: Relay | undefined;

	afterEach(async () => {
		await relay?.close();
		relay = undefined;
	});

	it('waits for outgoing drain event between buffered SSE chunks before ending the response', async () => {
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
			// Return TWO SSE events so the buffered write loop writes chunk 1, hits backpressure, and waits for drain.
			const ssePayload =
				`data: ${JSON.stringify({
					jsonrpc: '2.0',
					method: 'notifications/progress',
					params: { progress: 1 },
				})}\n\n` +
				`data: ${JSON.stringify({
					jsonrpc: '2.0',
					id: req.id,
					result: {
						resultType: 'task',
						taskId: 'backpressure-task-1',
						status: 'working',
						createdAt: '2026-12-08T09:00:00Z',
						ttlMs: 60_000,
						pollIntervalMs: 2_000,
					},
				})}\n\n`;
			return new Response(ssePayload, {
				status: 200,
				headers: { 'content-type': 'text/event-stream' },
			});
		};

		relay = createRelay({
			origin: ORIGIN,
			workspace: 'acme',
			limits: SERVER_LIMITS_V1,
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
			taskStore: new MemoryAdapter(),
			fetch: fakeFetch,
			scheduleDiscovery: false,
		});
		await relay.catalogs.rediscover('work');

		const body = JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: { name: 'work-rebuild', arguments: {}, _meta: MODERN_TASKS_META },
		});
		const incoming = Readable.from([Buffer.from(body, 'utf8')]) as unknown as IncomingMessage;
		Object.assign(incoming, {
			method: 'POST',
			url: '/mounts/work/mcp',
			headers: { origin: ORIGIN, 'content-type': 'application/json' },
			headersDistinct: { origin: [ORIGIN], 'content-type': ['application/json'] },
		});

		const chunks: string[] = [];
		let ended = false;
		let firstWriteHappened!: () => void;
		const firstWriteP = new Promise<void>((resolve) => {
			firstWriteHappened = resolve;
		});

		const outgoing = Object.assign(new EventEmitter(), {
			headersSent: false,
			destroyed: false,
			writableFinished: false,
			statusCode: 0,
			writeHead(status: number) {
				this.statusCode = status;
				this.headersSent = true;
				return this;
			},
			write(chunk: string) {
				chunks.push(chunk);
				if (chunks.length === 1) {
					firstWriteHappened();
					// Signal backpressure: consumer has not drained yet.
					return false;
				}
				return true;
			},
			end() {
				ended = true;
				this.writableFinished = true;
				return this;
			},
			destroy() {
				this.destroyed = true;
				return this;
			},
		}) as unknown as ServerResponse;

		const handlePromise = relay.handle(incoming, outgoing, 'mounts/work/mcp');
		await firstWriteP;
		await new Promise((resolve) => setTimeout(resolve, 25));

		// Must still be paused waiting for 'drain' after chunk 1, NOT finished writing chunk 2!
		expect(chunks).toHaveLength(1);
		expect(ended).toBe(false);

		outgoing.emit('drain');
		await handlePromise;
		expect(chunks).toHaveLength(2);
		expect(ended).toBe(true);
	});
});
