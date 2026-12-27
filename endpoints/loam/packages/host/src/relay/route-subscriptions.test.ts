/**
 * @fileoverview Step 2b (#5068): hosted relay `subscriptions/listen` streaming over `createRelay`
 * against a real AFD `createMcpHandler` with `resourceSubscriptions` plus adversarial upstream
 * fixtures — covering method allow-list, SSE framing, per-person/per-scope authorization &
 * isolation, `dev.loam/*` & unacknowledged-URI dropping, per-session/per-person stream caps,
 * per-event 64 KiB byte limits, and immediate teardown on sign-out, project revocation, and expiry.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type JournalRecord, success } from '@lushly-dev/afd-core';
import { createMcpHandler, defineCommand, type McpHandler } from '@lushly-dev/afd-server';
import type { ProjectV1 } from '@lushly-dev/loam-kernel/mounted';
import { SERVER_LIMITS_V1 } from '@lushly-dev/loam-manifest/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type RpcId, SUBSCRIPTION_ID_META_KEY } from './message.js';
import { RELAY_REFUSAL_HEADER } from './refusals.js';
import { createRelay, type Relay, type RelayOptions, type SessionRead } from './route.js';
import { RELAY_SUBSCRIPTION_LIMITS } from './subscriptions.js';

const ORIGIN = 'https://loam.test';
const WORKSPACE = 'acme';
const BEARER = 'sub-relay-bearer-0123456789';

const makeProject = (id: string, slug: string, access: ProjectV1['access']): ProjectV1 => ({
	id,
	workspace: WORKSPACE,
	slug,
	name: slug,
	icon: 'folder',
	status: 'active',
	access,
	memberEpoch: 0,
	createdAt: 0,
	updatedAt: 0,
	createdBy: 'usr_olu',
	updatedBy: 'usr_olu',
});

let fixture: Server;
let fixtureHandler: McpHandler;
let fixtureUrl = '';
let page: Server;
let pageBase = '';
let relay: Relay;
let now = 1_700_000_000_000;

const sent: Array<{ headers: Headers; body: string }> = [];
const journal: JournalRecord[] = [];
const seenScopes: unknown[] = [];
let upstreamActiveStreams = 0;

let listed = true;
let members: Map<string, 'owner' | 'admin' | 'member'>;
let projects: ProjectV1[];
let sessions: Map<string, { person: string; sessionId: string; expiresAt?: number }>;
let instead: (body: string, init?: RequestInit) => Promise<Response> | undefined = () => undefined;

const listenBody = (
	uris: readonly string[],
	options: { id?: number | string; scope?: { workspace: string; project?: string } } = {}
) =>
	JSON.stringify({
		jsonrpc: '2.0',
		id: options.id ?? 1,
		method: 'subscriptions/listen',
		params: {
			notifications: { resourceSubscriptions: [...uris] },
			_meta: {
				'io.modelcontextprotocol/protocolVersion': '2026-07-28',
				'io.modelcontextprotocol/clientInfo': { name: 'loam', version: '1' },
				...(options.scope ? { 'dev.loam/scope': options.scope } : {}),
			},
		},
	});

async function open(
	entryExtra: Record<string, unknown> = { views: true },
	relayExtra: Partial<RelayOptions> = {},
	limitsExtra: Record<string, unknown> = {},
	identity?: RelayOptions['instances'][number]['identity']
): Promise<void> {
	await relay?.close();
	relay = createRelay({
		origin: ORIGIN,
		workspace: WORKSPACE,
		limits: { ...SERVER_LIMITS_V1, ...limitsExtra },
		instances: [
			{
				entry: {
					instance: 'work',
					app: 'notes',
					package: 'apps/notes/',
					transport: 'http',
					prefix: 'work',
					route: 'mounts/work/mcp',
					...entryExtra,
				} as never,
				url: fixtureUrl,
				bearer: BEARER,
				manifest: async () => ({ plugin: { id: 'notes', kind: 'mounted' } }) as never,
				...(identity ? { identity } : {}),
			},
		],
		session: async (incoming): Promise<SessionRead> => {
			const sid = String(incoming.headers['x-test-session'] ?? '');
			const found = sessions.get(sid);
			if (!found) return { refused: 'UNAUTHORIZED' };
			return {
				person: found.person,
				sessionId: found.sessionId,
				...(found.expiresAt !== undefined ? { expiresAt: found.expiresAt } : {}),
			};
		},
		membership: async () => ({
			mode: 'provider',
			members: new Map(members),
			digest: 'd',
		}),
		workspaceApp: async () =>
			(listed ? { id: 'work', listed: 'g1', overrides: {} } : null) as never,
		projects: async () => [...projects],
		journal: async (record) => journal.push(record),
		fetch: (async (input, init) => {
			sent.push({ headers: new Headers(init?.headers), body: String(init?.body ?? '') });
			return instead(String(init?.body ?? ''), init) ?? fetch(input, init);
		}) as typeof fetch,
		scheduleDiscovery: false,
		clock: () => now,
		...relayExtra,
	});
	await relay.catalogs.rediscover('work');
	sent.length = 0;
	journal.length = 0;
}

function useFakeRelayTimers(): () => void {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
	const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
		const controller = new AbortController();
		const timer = setTimeout(() => {
			controller.abort(
				new DOMException('The operation was aborted due to timeout', 'TimeoutError')
			);
		}, ms);
		timer.unref?.();
		return controller.signal;
	});
	return () => {
		timeoutSpy.mockRestore();
		vi.useRealTimers();
	};
}

interface SseStreamHandle {
	readonly status: number;
	readonly headers: Headers;
	readonly events: Array<Record<string, unknown>>;
	readonly done: Promise<{ cut: boolean }>;
	waitForEvents(count: number): Promise<void>;
	abort(): void;
}

async function openStream(
	body: string,
	sessionKey = 'sess_bea_1',
	extraHeaders: Record<string, string> = {}
): Promise<SseStreamHandle> {
	const controller = new AbortController();
	const response = await fetch(`${pageBase}/mounts/work/mcp`, {
		method: 'POST',
		headers: {
			origin: ORIGIN,
			'content-type': 'application/json',
			accept: 'text/event-stream, application/json',
			'x-test-session': sessionKey,
			...extraHeaders,
		},
		body,
		signal: controller.signal,
	});
	const events: Array<Record<string, unknown>> = [];
	const waiters: Array<{ count: number; resolve: () => void; reject: (err: Error) => void }> = [];
	let finished = false;
	const notifyWaiters = () => {
		for (let i = waiters.length - 1; i >= 0; i--) {
			const waiter = waiters[i];
			if (waiter && events.length >= waiter.count) {
				waiters.splice(i, 1);
				waiter.resolve();
			}
		}
	};
	let cut = false;
	const done = (async () => {
		if (!response.body) {
			finished = true;
			return { cut: false };
		}
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buf = '';
		try {
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				buf += decoder.decode(chunk.value, { stream: true });
				for (;;) {
					const idx = buf.indexOf('\n\n');
					if (idx === -1) break;
					const block = buf.slice(0, idx);
					buf = buf.slice(idx + 2);
					const data = block
						.split('\n')
						.filter((line) => line.startsWith('data:'))
						.map((line) => line.slice(5).trimStart())
						.join('\n');
					if (data) {
						events.push(JSON.parse(data) as Record<string, unknown>);
						notifyWaiters();
					}
				}
			}
		} catch {
			cut = true;
		} finally {
			finished = true;
			while (waiters.length > 0) {
				const waiter = waiters.pop();
				waiter?.reject(
					new Error(
						`SSE stream ended with ${events.length} event(s) before reaching ${waiter.count}`
					)
				);
			}
			await reader.cancel().catch(() => {});
		}
		return { cut };
	})();
	return {
		status: response.status,
		headers: response.headers,
		events,
		done,
		waitForEvents(count: number) {
			if (events.length >= count) return Promise.resolve();
			if (finished) {
				return Promise.reject(
					new Error(`SSE stream ended with ${events.length} event(s) before reaching ${count}`)
				);
			}
			return new Promise<void>((resolve, reject) => {
				waiters.push({ count, resolve, reject });
			});
		},
		abort: () => controller.abort(),
	};
}

async function postRaw(body: string, sessionKey = 'sess_bea_1') {
	const response = await fetch(`${pageBase}/mounts/work/mcp`, {
		method: 'POST',
		headers: {
			origin: ORIGIN,
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
			'x-test-session': sessionKey,
		},
		body,
	});
	return {
		status: response.status,
		headers: response.headers,
		text: await response.text(),
	};
}

beforeAll(async () => {
	fixtureHandler = createMcpHandler({
		name: 'notes-sub-fixture',
		version: '0.1.0',
		host: '127.0.0.1',
		bootstrap: true,
		toolStrategy: 'hybrid',
		firstClassTools: ['notes-ping'],
		commands: [
			defineCommand({
				name: 'notes-ping',
				description: 'Ping',
				mutation: false,
				expose: { mcp: true, palette: true, agent: true },
				input: z.object({}),
				handler: async () => success({ pong: true }),
			}),
		] as never,
		contextFields: [
			{
				name: 'scope',
				meta: 'dev.loam/scope',
				schema: z.strictObject({ workspace: z.string(), project: z.string().optional() }),
			},
		],
		resources: {
			list: () => [
				{
					uri: 'ui://notes/board',
					name: 'Board',
					mimeType: 'text/html;profile=mcp-app',
					content: '<!doctype html><p>board</p>',
				},
			],
		} as never,
		resourceSubscriptions: {
			enabled: true,
			canSubscribe(uri, caller) {
				const scope = caller.contextFields?.scope as
					| { workspace?: string; project?: string }
					| undefined;
				seenScopes.push(scope);
				if (uri === 'notes://state/workspace') {
					return scope?.workspace === WORKSPACE;
				}
				const match = /^notes:\/\/state\/project\/([a-z0-9_-]+)$/.exec(uri);
				if (match) {
					return scope?.project === match[1];
				}
				return false;
			},
		},
	});
	fixture = createServer((incoming, outgoing) => {
		const chunks: Buffer[] = [];
		incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
		incoming.on('end', () => {
			const raw = Buffer.concat(chunks).toString('utf8');
			if (raw.includes('"subscriptions/listen"')) {
				upstreamActiveStreams++;
				outgoing.once('close', () => {
					upstreamActiveStreams = Math.max(0, upstreamActiveStreams - 1);
				});
			}
			void fixtureHandler(incoming, outgoing, raw);
		});
	});
	await new Promise<void>((done) => fixture.listen(0, '127.0.0.1', done));
	fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/mcp`;

	page = createServer((incoming, outgoing) => {
		void relay.handle(incoming, outgoing, (incoming.url ?? '/').slice(1));
	});
	await new Promise<void>((done) => page.listen(0, '127.0.0.1', done));
	pageBase = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;
});

afterAll(async () => {
	await relay?.close();
	fixtureHandler?.dispose();
	for (const server of [page, fixture]) {
		if (!server) continue;
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	}
});

beforeEach(() => {
	now = 1_700_000_000_000;
	listed = true;
	seenScopes.length = 0;
	sent.length = 0;
	journal.length = 0;
	instead = () => undefined;
	members = new Map([
		['usr_bea', 'member'],
		['usr_olu', 'owner'],
	]);
	projects = [
		makeProject('prj_atlas', 'atlas', { mode: 'workspace' }),
		makeProject('prj_vault', 'vault', { mode: 'restricted', members: ['usr_olu'] }),
	];
	sessions = new Map([
		['sess_bea_1', { person: 'usr_bea', sessionId: 'sid_bea_1' }],
		['sess_bea_2', { person: 'usr_bea', sessionId: 'sid_bea_2' }],
		['sess_olu_1', { person: 'usr_olu', sessionId: 'sid_olu_1' }],
	]);
});

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await relay?.close();
});

describe('#5068 Step 2b: hosted relay subscriptions/listen streaming', () => {
	it('refuses views = false and legacy resources/subscribe without forwarding upstream', async () => {
		await open({ views: false });
		const noViews = await postRaw(listenBody(['notes://state/workspace']));
		expect(noViews.status).toBe(400);
		expect(noViews.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
		expect(JSON.parse(noViews.text).code).toBe('MOUNT_METHOD_REFUSED');
		expect(sent).toEqual([]);

		await open({ views: true });
		for (const method of ['resources/subscribe', 'resources/unsubscribe']) {
			const legacy = await postRaw(
				JSON.stringify({
					jsonrpc: '2.0',
					id: 2,
					method,
					params: { uri: 'notes://state/workspace' },
				})
			);
			expect(legacy.status).toBe(400);
			expect(legacy.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
			expect(JSON.parse(legacy.text).code).toBe('MOUNT_METHOD_REFUSED');
		}
		expect(sent).toEqual([]);
	});

	it('streams acknowledged + updated events past relay_timeout_ms without blocking concurrent tools/call', async () => {
		await open({ views: true }, {}, { relay_concurrency_per_person: 1 });
		const restoreTimers = useFakeRelayTimers();
		try {
			const stream = await openStream(
				listenBody(['notes://state/project/prj_atlas', 'SKILL://notes/SKILL.md'], {
					id: 'sub-1',
					scope: { workspace: WORKSPACE, project: 'prj_atlas' },
				})
			);
			expect(stream.status).toBe(200);
			expect(stream.headers.get('content-type')).toBe('text/event-stream');
			await stream.waitForEvents(1);
			expect(stream.events).toHaveLength(1);
			expect(stream.events[0]).toEqual({
				jsonrpc: '2.0',
				method: 'notifications/subscriptions/acknowledged',
				params: {
					notifications: { resourceSubscriptions: ['notes://state/project/prj_atlas'] },
					_meta: { 'io.modelcontextprotocol/subscriptionId': 'sub-1' },
				},
			});
			// Upstream received ONLY the server-verified scope and filtered non-skill URIs, with no Mcp-Name.
			const forwarded = sent.at(-1);
			expect(forwarded?.headers.get('mcp-method')).toBe('subscriptions/listen');
			expect(forwarded?.headers.get('mcp-name')).toBeNull();
			expect(forwarded?.headers.get('authorization')).toBe(`Bearer ${BEARER}`);
			expect(JSON.parse(forwarded?.body ?? '{}').params).toMatchObject({
				notifications: { resourceSubscriptions: ['notes://state/project/prj_atlas'] },
				_meta: { 'dev.loam/scope': { workspace: WORKSPACE, project: 'prj_atlas' } },
			});

			// Advance past the normal single-shot RPC relay_timeout_ms on fake timers so setup and
			// concurrent calls never starve under CPU load while the stream stays alive.
			const pastSingleCallLimit = SERVER_LIMITS_V1.relay_timeout_ms + 1_000;
			now += pastSingleCallLimit;
			await vi.advanceTimersByTimeAsync(pastSingleCallLimit);
			expect(relay.activeSubscriptions).toBe(1);

			// Concurrent tools/call succeeds even though relay_concurrency_per_person = 1.
			const ping = await postRaw(
				JSON.stringify({
					jsonrpc: '2.0',
					id: 99,
					method: 'tools/call',
					params: {
						name: 'notes-ping',
						arguments: {},
						_meta: {
							'io.modelcontextprotocol/protocolVersion': '2026-07-28',
							'dev.loam/scope': { workspace: WORKSPACE, project: 'prj_atlas' },
						},
					},
				})
			);
			expect(ping.status).toBe(200);
			expect(JSON.parse(ping.text).result.structuredContent).toMatchObject({
				success: true,
				data: { pong: true },
			});

			// Emit external update after relay_timeout_ms and verify delivery.
			fixtureHandler.notifyResourceUpdated?.('notes://state/project/prj_atlas');
			await stream.waitForEvents(2);
			expect(stream.events).toHaveLength(2);
			expect(stream.events[1]).toEqual({
				jsonrpc: '2.0',
				method: 'notifications/resources/updated',
				params: {
					uri: 'notes://state/project/prj_atlas',
					_meta: { 'io.modelcontextprotocol/subscriptionId': 'sub-1' },
				},
			});

			stream.abort();
			await stream.done;
		} finally {
			restoreTimers();
		}
		await vi.waitFor(() => expect(relay.activeSubscriptions).toBe(0));
		await vi.waitFor(() => expect(upstreamActiveStreams).toBe(0));
		// Journal records subscriptions/listen with scope and zero URIs or bearers.
		const subRecord = journal.find(
			(entry) => (entry.input as { command?: string }).command === 'subscriptions/listen'
		);
		expect(subRecord?.input).toEqual({
			instance: 'work',
			command: 'subscriptions/listen',
			scope: { workspace: WORKSPACE, project: 'prj_atlas' },
		});
		expect(JSON.stringify(journal)).not.toContain('notes://state/project/prj_atlas');
		expect(JSON.stringify(journal)).not.toContain(BEARER);
	});

	it("#5639: tells an instance that asks which account subscribes, and opens nothing while its ID can't be read", async () => {
		const account = {
			'dev.loam/account': { state: 'signed-in', id: `acct_${'0'.repeat(32)}`, source: 'provider' },
		} as const;
		let fail = true;
		const asked: unknown[] = [];
		await open(
			{ views: true },
			{},
			{},
			{
				async subscription(person) {
					asked.push(person);
					if (fail) throw new Error('disk');
					return account;
				},
			}
		);
		const body = listenBody(['notes://state/workspace']);
		const refused = await postRaw(body);
		expect([refused.status, JSON.parse(refused.text).code]).toEqual([
			503,
			'MOUNT_ACCOUNT_UNAVAILABLE',
		]);
		expect(sent).toEqual([]);
		fail = false;
		const stream = await openStream(body);
		expect(stream.status).toBe(200);
		expect(JSON.parse(sent[0]?.body ?? '{}').params._meta).toMatchObject(account);
		expect(asked).toEqual(['usr_bea', 'usr_bea']);
		stream.abort();
		await stream.done;
	});

	it('enforces per-person/per-scope authorization, relay canSubscribe, and cross-project isolation', async () => {
		const relayDenied: string[] = [];
		await open(
			{ views: true },
			{
				canSubscribe(uri, caller) {
					if (uri.includes('forbidden')) {
						relayDenied.push(`${caller.person}:${uri}`);
						return false;
					}
					return true;
				},
			}
		);
		// Bea cannot subscribe in restricted Vault: refused 403 PROJECT_NOT_FOUND with zero upstream calls.
		const restricted = await postRaw(
			listenBody(['notes://state/project/prj_vault'], {
				scope: { workspace: WORKSPACE, project: 'prj_vault' },
			}),
			'sess_bea_1'
		);
		expect(restricted.status).toBe(403);
		expect(restricted.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
		expect(JSON.parse(restricted.text).code).toBe('PROJECT_NOT_FOUND');
		expect(sent).toEqual([]);

		// Relay-side canSubscribe refuses forbidden URI with zero upstream calls.
		const denied = await postRaw(
			listenBody(['notes://state/forbidden'], {
				scope: { workspace: WORKSPACE, project: 'prj_atlas' },
			}),
			'sess_bea_1'
		);
		expect(denied.status).toBe(403);
		expect(JSON.parse(denied.text).code).toBe('MOUNT_COMMAND_NOT_EXPOSED');
		expect(relayDenied).toEqual(['usr_bea:notes://state/forbidden']);
		expect(sent).toEqual([]);

		// Cross-project URI in Atlas is refused by upstream canSubscribe (-32602 JSON-RPC error, no open stream).
		const cross = await postRaw(
			listenBody(['notes://state/project/prj_vault'], {
				id: 5,
				scope: { workspace: WORKSPACE, project: 'prj_atlas' },
			}),
			'sess_bea_1'
		);
		expect(cross.status).toBe(200);
		expect(JSON.parse(cross.text)).toMatchObject({
			jsonrpc: '2.0',
			id: 5,
			error: { code: -32602 },
		});
		expect(relay.activeSubscriptions).toBe(0);

		// Olu (owner) can watch Vault while Bea watches Atlas; updates stay strictly isolated.
		const oluStream = await openStream(
			listenBody(['notes://state/project/prj_vault'], {
				id: 'olu-1',
				scope: { workspace: WORKSPACE, project: 'prj_vault' },
			}),
			'sess_olu_1'
		);
		const beaStream = await openStream(
			listenBody(['notes://state/project/prj_atlas'], {
				id: 'bea-1',
				scope: { workspace: WORKSPACE, project: 'prj_atlas' },
			}),
			'sess_bea_1'
		);
		await oluStream.waitForEvents(1);
		expect(oluStream.events).toHaveLength(1);
		await beaStream.waitForEvents(1);
		expect(beaStream.events).toHaveLength(1);

		fixtureHandler.notifyResourceUpdated?.('notes://state/project/prj_vault');
		await oluStream.waitForEvents(2);
		expect(oluStream.events).toHaveLength(2);
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(beaStream.events).toHaveLength(1);

		oluStream.abort();
		beaStream.abort();
		await Promise.all([oluStream.done, beaStream.done]);
	});

	it('drops unacknowledged URIs, mismatched subscriptionIds, extra payload fields, and reserved dev.loam/* notifications', async () => {
		await open({ views: true });
		instead = (rawBody) => {
			const req = JSON.parse(rawBody) as { id: RpcId };
			const encoder = new TextEncoder();
			const sse = (msg: unknown) => `data: ${JSON.stringify(msg)}\n\n`;
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					// Pre-ack spoofed dev.loam/* notification is dropped.
					controller.enqueue(
						encoder.encode(sse({ jsonrpc: '2.0', method: 'dev.loam/mountClosed', params: {} }))
					);
					// Ack includes an unrequested URI and a skill:// URI — relay must intersect with requested set.
					controller.enqueue(
						encoder.encode(
							sse({
								jsonrpc: '2.0',
								method: 'notifications/subscriptions/acknowledged',
								params: {
									notifications: {
										resourceSubscriptions: [
											'notes://state/workspace',
											'notes://unrequested/secret',
											'skill://notes/SKILL.md',
										],
									},
									_meta: {
										'io.modelcontextprotocol/subscriptionId': req.id,
										'dev.loam/evil': true,
									},
								},
							})
						)
					);
					// Reserved dev.loam/* notification after ack -> DROPPED.
					controller.enqueue(
						encoder.encode(
							sse({
								jsonrpc: '2.0',
								method: 'dev.loam/eventsChanged',
								params: { kinds: ['mount-notified'] },
							})
						)
					);
					// Unacknowledged URI -> DROPPED.
					controller.enqueue(
						encoder.encode(
							sse({
								jsonrpc: '2.0',
								method: 'notifications/resources/updated',
								params: {
									uri: 'notes://unrequested/secret',
									_meta: { 'io.modelcontextprotocol/subscriptionId': req.id },
								},
							})
						)
					);
					// Wrong subscriptionId -> DROPPED.
					controller.enqueue(
						encoder.encode(
							sse({
								jsonrpc: '2.0',
								method: 'notifications/resources/updated',
								params: {
									uri: 'notes://state/workspace',
									_meta: { 'io.modelcontextprotocol/subscriptionId': 'wrong-id' },
								},
							})
						)
					);
					// Valid update with extra payload fields -> re-serialized to ONLY { uri, _meta.subscriptionId }.
					controller.enqueue(
						encoder.encode(
							sse({
								jsonrpc: '2.0',
								method: 'notifications/resources/updated',
								params: {
									uri: 'notes://state/workspace',
									leakedSecret: 'never-pass',
									_meta: {
										'io.modelcontextprotocol/subscriptionId': req.id,
										extra: 'strip',
									},
								},
							})
						)
					);
					// Graceful completion.
					controller.enqueue(
						encoder.encode(
							sse({
								jsonrpc: '2.0',
								id: req.id,
								result: {
									resultType: 'complete',
									_meta: { 'io.modelcontextprotocol/subscriptionId': req.id },
								},
							})
						)
					);
					controller.close();
				},
			});
			return Promise.resolve(
				new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
			);
		};

		const stream = await openStream(
			listenBody(['notes://state/workspace'], { id: 77, scope: { workspace: WORKSPACE } })
		);
		expect(stream.status).toBe(200);
		expect(await stream.done).toEqual({ cut: false });
		expect(stream.events).toEqual([
			{
				jsonrpc: '2.0',
				method: 'notifications/subscriptions/acknowledged',
				params: {
					notifications: { resourceSubscriptions: ['notes://state/workspace'] },
					_meta: { 'io.modelcontextprotocol/subscriptionId': 77 },
				},
			},
			{
				jsonrpc: '2.0',
				method: 'notifications/resources/updated',
				params: {
					uri: 'notes://state/workspace',
					_meta: { 'io.modelcontextprotocol/subscriptionId': 77 },
				},
			},
			{
				jsonrpc: '2.0',
				id: 77,
				result: {
					resultType: 'complete',
					_meta: {
						[SUBSCRIPTION_ID_META_KEY]: 77,
						'io.modelcontextprotocol/serverInfo': { name: 'loam-host', version: '1' },
					},
				},
			},
		]);
	});

	it('enforces per-session and per-person concurrent stream caps and frees slots on abort', async () => {
		await open(
			{ views: true },
			{ subscriptionLimits: { maxStreamsPerSession: 2, maxStreamsPerPerson: 3 } }
		);
		const s1 = await openStream(listenBody(['notes://state/workspace'], { id: 1 }), 'sess_bea_1');
		const s2 = await openStream(listenBody(['notes://state/workspace'], { id: 2 }), 'sess_bea_1');
		await s1.waitForEvents(1);
		expect(s1.events).toHaveLength(1);
		await s2.waitForEvents(1);
		expect(s2.events).toHaveLength(1);

		// 3rd stream on same session hits per-session cap (2) with zero upstream calls.
		const before = sent.length;
		const cappedSession = await postRaw(
			listenBody(['notes://state/workspace'], { id: 3 }),
			'sess_bea_1'
		);
		expect(cappedSession.status).toBe(429);
		expect(cappedSession.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
		expect(cappedSession.headers.get('retry-after')).toBe('1');
		expect(JSON.parse(cappedSession.text).code).toBe('MOUNT_LIMIT');
		expect(sent.length).toBe(before);

		// Second session of same person can open 1 more (total 3 = per-person cap), then 4th hits per-person cap.
		const s3 = await openStream(listenBody(['notes://state/workspace'], { id: 4 }), 'sess_bea_2');
		await s3.waitForEvents(1);
		expect(s3.events).toHaveLength(1);
		const cappedPerson = await postRaw(
			listenBody(['notes://state/workspace'], { id: 5 }),
			'sess_bea_2'
		);
		expect(cappedPerson.status).toBe(429);
		expect(JSON.parse(cappedPerson.text).code).toBe('MOUNT_LIMIT');

		// Another person (Olu) still has their own stream budget.
		const olu = await openStream(listenBody(['notes://state/workspace'], { id: 6 }), 'sess_olu_1');
		await olu.waitForEvents(1);
		expect(olu.events).toHaveLength(1);

		// Aborting s1 frees a slot for sess_bea_1 immediately.
		s1.abort();
		await s1.done;
		await vi.waitFor(() => expect(relay.activeSubscriptions).toBe(3));
		const s4 = await openStream(listenBody(['notes://state/workspace'], { id: 7 }), 'sess_bea_1');
		await s4.waitForEvents(1);
		expect(s4.events).toHaveLength(1);

		for (const handle of [s2, s3, s4, olu]) handle.abort();
		await Promise.all([s2.done, s3.done, s4.done, olu.done]);
		await vi.waitFor(() => expect(relay.activeSubscriptions).toBe(0));
	});

	it('enforces 64 KiB per-event limit while allowing cumulative events beyond 64 KiB', async () => {
		await open({ views: true }, {}, { relay_response_bytes: 32 * 1024 });
		// 1. Many small events totaling > 64 KiB (and > relay_response_bytes) pass cleanly.
		instead = (rawBody) => {
			const req = JSON.parse(rawBody) as { id: RpcId };
			const encoder = new TextEncoder();
			const ack = JSON.stringify({
				jsonrpc: '2.0',
				method: 'notifications/subscriptions/acknowledged',
				params: {
					notifications: { resourceSubscriptions: ['notes://state/workspace'] },
					_meta: { 'io.modelcontextprotocol/subscriptionId': req.id },
				},
			});
			const update = JSON.stringify({
				jsonrpc: '2.0',
				method: 'notifications/resources/updated',
				params: {
					uri: 'notes://state/workspace',
					pad: 'p'.repeat(400),
					_meta: { 'io.modelcontextprotocol/subscriptionId': req.id },
				},
			});
			const done = JSON.stringify({
				jsonrpc: '2.0',
				id: req.id,
				result: {
					resultType: 'complete',
					_meta: { 'io.modelcontextprotocol/subscriptionId': req.id },
				},
			});
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encoder.encode(`data: ${ack}\n\n`));
					for (let i = 0; i < 200; i++) {
						controller.enqueue(encoder.encode(`data: ${update}\n\n`));
					}
					controller.enqueue(encoder.encode(`data: ${done}\n\n`));
					controller.close();
				},
			});
			return Promise.resolve(
				new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
			);
		};
		const many = await openStream(listenBody(['notes://state/workspace'], { id: 10 }));
		expect(many.status).toBe(200);
		expect(await many.done).toEqual({ cut: false });
		expect(many.events).toHaveLength(202); // ack + 200 updates + complete

		// 2. Single event > 64 KiB before ack returns 502 MOUNT_RESULT_INVALID (marked).
		instead = () => {
			const encoder = new TextEncoder();
			const huge = 'x'.repeat(RELAY_SUBSCRIPTION_LIMITS.maxEventBytes + 512);
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encoder.encode(`data: {"huge":"${huge}"}\n\n`));
					controller.close();
				},
			});
			return Promise.resolve(
				new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
			);
		};
		const preAckOversized = await postRaw(listenBody(['notes://state/workspace'], { id: 11 }));
		expect(preAckOversized.status).toBe(502);
		expect(preAckOversized.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
		expect(JSON.parse(preAckOversized.text).code).toBe('MOUNT_RESULT_INVALID');

		// 3. Single event > 64 KiB after ack cuts the stream and journals MOUNT_RESULT_INVALID.
		let releaseHuge = () => {};
		const waitHuge = new Promise<void>((done) => {
			releaseHuge = done;
		});
		instead = (rawBody) => {
			const req = JSON.parse(rawBody) as { id: RpcId };
			const encoder = new TextEncoder();
			const ack = JSON.stringify({
				jsonrpc: '2.0',
				method: 'notifications/subscriptions/acknowledged',
				params: {
					notifications: { resourceSubscriptions: ['notes://state/workspace'] },
					_meta: { 'io.modelcontextprotocol/subscriptionId': req.id },
				},
			});
			const huge = 'x'.repeat(RELAY_SUBSCRIPTION_LIMITS.maxEventBytes + 512);
			const stream = new ReadableStream<Uint8Array>({
				async start(controller) {
					controller.enqueue(encoder.encode(`data: ${ack}\n\n`));
					await waitHuge;
					controller.enqueue(encoder.encode(`data: {"huge":"${huge}"}\n\n`));
					controller.close();
				},
			});
			return Promise.resolve(
				new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
			);
		};
		journal.length = 0;
		const oversized = await openStream(listenBody(['notes://state/workspace'], { id: 12 }));
		expect(oversized.status).toBe(200);
		await oversized.waitForEvents(1);
		expect(oversized.events).toHaveLength(1);
		releaseHuge();
		await oversized.done;
		expect(oversized.events).toHaveLength(1); // only ack, huge event never passed
		await vi.waitFor(() =>
			expect(
				journal.some(
					(entry) =>
						(entry.result as { error?: { code?: string } }).error?.code === 'MOUNT_RESULT_INVALID'
				)
			).toBe(true)
		);
	});

	it('tears down active streams immediately on sign-out, project revocation, delivery-time revocation, and expiresAt expiry', async () => {
		await open({ views: true });

		// 1. Immediate teardown on sign-out (`revalidateStreams`).
		const signOutStream = await openStream(
			listenBody(['notes://state/workspace'], { id: 'so-1' }),
			'sess_bea_1'
		);
		await signOutStream.waitForEvents(1);
		expect(signOutStream.events).toHaveLength(1);
		sessions.delete('sess_bea_1');
		await relay.revalidateStreams();
		expect(await signOutStream.done).toEqual({ cut: false });
		expect(signOutStream.events.at(-1)).toMatchObject({
			jsonrpc: '2.0',
			id: 'so-1',
			result: { resultType: 'complete' },
		});
		await vi.waitFor(() => expect(relay.activeSubscriptions).toBe(0));

		// Restore Bea's session for project-revocation test.
		sessions.set('sess_bea_1', { person: 'usr_bea', sessionId: 'sid_bea_1' });
		projects = [
			makeProject('prj_atlas', 'atlas', { mode: 'restricted', members: ['usr_olu', 'usr_bea'] }),
		];
		const projStream = await openStream(
			listenBody(['notes://state/project/prj_atlas'], {
				id: 'pr-1',
				scope: { workspace: WORKSPACE, project: 'prj_atlas' },
			}),
			'sess_bea_1'
		);
		await projStream.waitForEvents(1);
		expect(projStream.events).toHaveLength(1);

		// 2. Delivery-time suppression when project access is revoked out-of-band (without calling revalidateStreams).
		projects = [makeProject('prj_atlas', 'atlas', { mode: 'restricted', members: ['usr_olu'] })];
		fixtureHandler.notifyResourceUpdated?.('notes://state/project/prj_atlas');
		expect(await projStream.done).toEqual({ cut: false });
		// Update was NEVER delivered; only ack + graceful complete were sent.
		expect(projStream.events).toHaveLength(2);
		expect(projStream.events[1]).toMatchObject({
			jsonrpc: '2.0',
			id: 'pr-1',
			result: { resultType: 'complete' },
		});

		// 3. Expired session at admission (`expiresAt <= clock()`) fails closed with 401 UNAUTHORIZED (zero upstream calls).
		sessions.set('sess_bea_1', { person: 'usr_bea', sessionId: 'sid_bea_1', expiresAt: now });
		const beforeExpired = sent.length;
		const expiredAdmission = await postRaw(
			listenBody(['notes://state/workspace'], { id: 'exp-0' }),
			'sess_bea_1'
		);
		expect(expiredAdmission.status).toBe(401);
		expect(expiredAdmission.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
		expect(JSON.parse(expiredAdmission.text).code).toBe('UNAUTHORIZED');
		expect(sent.length).toBe(beforeExpired);

		// 4. Active stream closes gracefully as soon as `expiresAt` timer fires.
		const expiryMs = 60_000;
		sessions.set('sess_bea_1', {
			person: 'usr_bea',
			sessionId: 'sid_bea_1',
			expiresAt: now + expiryMs,
		});
		const restoreTimers = useFakeRelayTimers();
		let expiring: SseStreamHandle;
		try {
			expiring = await openStream(
				listenBody(['notes://state/workspace'], { id: 'exp-1' }),
				'sess_bea_1'
			);
			expect(expiring.status).toBe(200);
			await expiring.waitForEvents(1);
			expect(expiring.events).toHaveLength(1);
			// Advance clock and fake timers together so setup cannot trip ackTimeoutMs under load
			// while the expiry timer still closes the active stream deterministically.
			now += expiryMs + 1;
			await vi.advanceTimersByTimeAsync(expiryMs + 1);
			expect(await expiring.done).toEqual({ cut: false });
		} finally {
			restoreTimers();
		}
		expect(expiring.events.at(-1)).toMatchObject({
			jsonrpc: '2.0',
			id: 'exp-1',
			result: {
				resultType: 'complete',
				_meta: {
					[SUBSCRIPTION_ID_META_KEY]: 'exp-1',
					'io.modelcontextprotocol/serverInfo': { name: 'loam-host', version: '1' },
				},
			},
		});
		await vi.waitFor(() => expect(relay.activeSubscriptions).toBe(0));
		await vi.waitFor(() => expect(upstreamActiveStreams).toBe(0));
	});

	it('rejects unknown or foreign Mcp-Session-Id on subscriptions/listen with MOUNT_SESSION_UNKNOWN and zero upstream calls', async () => {
		await open({ views: true });
		// Unknown Mcp-Session-Id -> 404 MOUNT_SESSION_UNKNOWN, zero upstream calls.
		const unknownRes = await fetch(`${pageBase}/mounts/work/mcp`, {
			method: 'POST',
			headers: {
				origin: ORIGIN,
				'content-type': 'application/json',
				accept: 'text/event-stream, application/json',
				'x-test-session': 'sess_bea_1',
				'mcp-session-id': 'not-a-real-binding',
			},
			body: listenBody(['notes://state/workspace'], { id: 'bind-1' }),
		});
		expect(unknownRes.status).toBe(404);
		expect(unknownRes.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
		expect(JSON.parse(await unknownRes.text()).code).toBe('MOUNT_SESSION_UNKNOWN');
		expect(sent).toEqual([]);

		// Initialize a real relay session for Olu, then try using Olu's Mcp-Session-Id as Bea -> 404 MOUNT_SESSION_UNKNOWN.
		instead = (rawBody) => {
			const req = JSON.parse(rawBody) as { id: RpcId };
			return Promise.resolve(
				new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						result: {
							protocolVersion: '2026-07-28',
							serverInfo: { name: 'notes-sub-fixture', version: '0.1.0' },
							capabilities: { resources: { subscribe: true } },
						},
					}),
					{
						status: 200,
						headers: {
							'content-type': 'application/json',
							'mcp-session-id': 'upstream-olu-sess-1',
						},
					}
				)
			);
		};
		const initRes = await fetch(`${pageBase}/mounts/work/mcp`, {
			method: 'POST',
			headers: {
				origin: ORIGIN,
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				'x-test-session': 'sess_olu_1',
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2026-07-28',
					clientInfo: { name: 'loam', version: '1' },
					capabilities: {},
				},
			}),
		});
		instead = () => undefined;
		expect(initRes.status).toBe(200);
		const oluMcpSession = initRes.headers.get('mcp-session-id');
		expect(oluMcpSession).toBe('upstream-olu-sess-1');
		sent.length = 0;

		const foreignRes = await fetch(`${pageBase}/mounts/work/mcp`, {
			method: 'POST',
			headers: {
				origin: ORIGIN,
				'content-type': 'application/json',
				accept: 'text/event-stream, application/json',
				'x-test-session': 'sess_bea_1',
				'mcp-session-id': oluMcpSession as string,
			},
			body: listenBody(['notes://state/workspace'], { id: 'bind-2' }),
		});
		expect(foreignRes.status).toBe(404);
		expect(foreignRes.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
		expect(JSON.parse(await foreignRes.text()).code).toBe('MOUNT_SESSION_UNKNOWN');
		expect(sent).toEqual([]);
	});
});
