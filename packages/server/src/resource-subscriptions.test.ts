/**
 * @fileoverview Live transport, security, revocation, audience-isolation, custom-bus, and
 * slow-reader backpressure tests for MCP resource subscriptions
 * (`spec/resource-subscriptions.md`, RS1 to RS5).
 */

import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { fixedClock, success } from '@lushly-dev/afd-core';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { listen, postModern, useCleanups } from '../../core/test-support/mcp-http.js';
import { connectHttp, connectStdio, serveMcp } from '../test-support/mcp-clients.js';
import type { ContextField } from './context-fields.js';
import type { TokenVerifier } from './mcp-auth-jwt.js';
import { type Credentials, createTokenRules } from './mcp-auth-rules.js';
import { serveModernStdio } from './mcp-modern.js';
import {
	effectiveStreamLifetimeMs,
	type ResourceSubscriptionBus,
	type ResourceSubscriptionBusEvent,
	type ResourceUpdateAudienceDescriptor,
	validateAudienceDescriptor,
} from './resource-subscriptions-types.js';
import type { ResourceAuthorizer, ResourceProvider } from './resources.js';
import { defineCommand } from './schema.js';
import { createMcpHandler, createMcpServer, createSharedHttpRuntime } from './server.js';

const cleanups = useCleanups();
const RESOURCE_AUDIENCE = 'https://subscriptions.example.test/mcp';
const ISSUER = 'https://idp.example.test';
const MODERN_VERSION = '2026-07-28';
const MODERN_META = {
	'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
	'io.modelcontextprotocol/clientCapabilities': {},
};

const echo = defineCommand({
	name: 'sub-echo',
	description: 'Echo',
	expose: { mcp: true },
	input: z.object({ text: z.string() }),
	handler: async ({ text }) => success({ text }),
});

function makeProvider(
	uris: readonly string[] = ['doc://shared/1', 'doc://shared/2']
): ResourceProvider {
	return {
		list: () =>
			uris.map((uri, i) => ({
				uri,
				name: `Doc ${i + 1}`,
				mimeType: 'text/plain',
				content: `secret-body-for-${uri}`,
			})),
		read: (uri) => ({ content: `secret-body-for-${uri}`, mimeType: 'text/plain' }),
	};
}

function makeCredentials(
	subject: string,
	overrides: Partial<Credentials> = {},
	nowMs = Date.now()
): Credentials {
	const nowS = Math.floor(nowMs / 1000);
	return {
		issuer: ISSUER,
		subject,
		clientId: `client-${subject}`,
		scopes: ['doc:read'],
		resource: RESOURCE_AUDIENCE,
		issuedAt: nowS - 10,
		expiresAt: nowS + 3600,
		...overrides,
	};
}

function makeMockAuth(tokens: Record<string, Credentials>, clockSkewS = 0) {
	const verifier: TokenVerifier = {
		issuers: [ISSUER],
		rules: createTokenRules({ resource: RESOURCE_AUDIENCE, clockSkewS }),
		async verify(token) {
			const creds = tokens[token];
			if (!creds) return { ok: false, rule: 'signature', issuer: ISSUER };
			return { ok: true, credentials: creds };
		},
	};
	return {
		resource: RESOURCE_AUDIENCE,
		authorizationServers: [ISSUER],
		verifier,
	};
}

interface RawSseStream {
	readonly status: number;
	readonly headers: Headers;
	readonly events: Array<Record<string, unknown>>;
	readonly closed: Promise<void>;
	waitForEvent(
		predicate: (event: Record<string, unknown>) => boolean,
		timeoutMs?: number
	): Promise<Record<string, unknown>>;
	abort(): void;
}

async function openRawHttpListen(
	url: string,
	params: Record<string, unknown>,
	options: { token?: string; id?: string | number } = {}
): Promise<RawSseStream> {
	const controller = new AbortController();
	const id = options.id ?? 1;
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		Accept: 'application/json, text/event-stream',
		'MCP-Protocol-Version': MODERN_VERSION,
		'Mcp-Method': 'subscriptions/listen',
	};
	if (options.token) headers.Authorization = `Bearer ${options.token}`;

	const res = await fetch(url, {
		method: 'POST',
		headers,
		body: JSON.stringify({
			jsonrpc: '2.0',
			id,
			method: 'subscriptions/listen',
			params: {
				...params,
				_meta: {
					...MODERN_META,
					...(typeof params._meta === 'object' && params._meta !== null
						? (params._meta as Record<string, unknown>)
						: {}),
				},
			},
		}),
		signal: controller.signal,
	});

	const events: Array<Record<string, unknown>> = [];
	let resolveClosed!: () => void;
	const closed = new Promise<void>((r) => {
		resolveClosed = r;
	});

	const contentType = res.headers.get('content-type') ?? '';
	if (contentType.includes('text/event-stream') && res.body) {
		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let buf = '';
		void (async () => {
			try {
				while (true) {
					const chunk = await reader.read();
					if (chunk.done) break;
					buf += decoder.decode(chunk.value, { stream: true });
					while (true) {
						const sep = buf.indexOf('\n\n');
						if (sep < 0) break;
						const frame = buf.slice(0, sep);
						buf = buf.slice(sep + 2);
						const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
						if (dataLine) {
							events.push(
								JSON.parse(dataLine.slice('data:'.length).trim()) as Record<string, unknown>
							);
						}
					}
				}
			} catch {
				// Aborted stream
			} finally {
				resolveClosed();
			}
		})();
		cleanups.push(() => {
			controller.abort();
			void reader.cancel().catch(() => {});
		});
	} else {
		events.push((await res.json()) as Record<string, unknown>);
		resolveClosed();
	}

	return {
		status: res.status,
		headers: res.headers,
		events,
		closed,
		async waitForEvent(predicate, timeoutMs = 2000) {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				const found = events.find(predicate);
				if (found) return found;
				await new Promise((r) => setTimeout(r, 10));
			}
			throw new Error(`Timed out waiting for SSE event; got: ${JSON.stringify(events)}`);
		},
		abort: () => controller.abort(),
	};
}

async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error('Timed out waiting for condition');
}

describe('modern HTTP SSE subscriptions with @modelcontextprotocol/client', () => {
	it('acks, delivers minimal notifications/resources/updated via Client.listen(), and frees slot on abort', async () => {
		const { url, handler } = await serveMcp(cleanups, {
			name: 'client-listen-http',
			version: '1.2.3',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://shared/1']),
			resourceSubscriptions: { enabled: true, maxSubscriptions: 1 },
		});

		const client = await connectHttp(cleanups, url, { era: 'modern' });
		const updates: Array<Record<string, unknown>> = [];
		client.setNotificationHandler('notifications/resources/updated', (notification) => {
			updates.push(notification as unknown as Record<string, unknown>);
		});

		const sub = await client.listen({ resourceSubscriptions: ['doc://shared/1'] });
		handler.notifyResourceUpdated?.('doc://shared/1');

		await waitUntil(() => updates.length === 1);
		expect(updates[0]?.method).toBe('notifications/resources/updated');
		const params = updates[0]?.params as Record<string, unknown>;
		expect(params.uri).toBe('doc://shared/1');
		// RS4: wire notification MUST NOT carry resource contents, diffs, actor, or audience.
		expect(Object.keys(params).sort()).toEqual(['_meta', 'uri']);
		expect(JSON.stringify(updates[0])).not.toContain('secret-body');

		// Closing the client subscription immediately releases the single slot so a second listen succeeds.
		await sub.close();
		const sub2 = await client.listen({ resourceSubscriptions: ['doc://shared/1'] });
		await sub2.close();
	});

	it('closes gracefully with SubscriptionsListenResult on maxStreamLifetimeMs expiry and frees slot', async () => {
		const { url } = await serveMcp(cleanups, {
			name: 'lifetime-http',
			version: '2.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://shared/1']),
			resourceSubscriptions: {
				enabled: true,
				maxSubscriptions: 1,
				maxStreamLifetimeMs: 80,
			},
		});

		const stream = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ id: 'listen:7' }
		);
		await stream.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');

		const completion = await stream.waitForEvent((e) => e.id === 'listen:7');
		expect(completion).toEqual({
			jsonrpc: '2.0',
			id: 'listen:7',
			result: {
				resultType: 'complete',
				_meta: {
					'io.modelcontextprotocol/subscriptionId': 'listen:7',
					'io.modelcontextprotocol/serverInfo': { name: 'lifetime-http', version: '2.0.0' },
				},
			},
		});
		await stream.closed;

		// Slot is free immediately after graceful expiry.
		const stream2 = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ id: 2 }
		);
		await stream2.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');
		stream2.abort();
	});
});

describe('protected HTTP audience isolation, revocation, and token expiry (RS3, RS4, RS5)', () => {
	it('isolates two authorized readers of the same URI using audience descriptor and function predicate', async () => {
		const alice = makeCredentials('alice', { scopes: ['doc:read', 'team:a'] });
		const bob = makeCredentials('bob', { scopes: ['doc:read', 'team:b'] });
		const errors: Error[] = [];

		const { url, handler } = await serveMcp(cleanups, {
			name: 'audience-iso',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://shared/me']),
			auth: makeMockAuth({ 'tok-alice': alice, 'tok-bob': bob }),
			resourceSubscriptions: { enabled: true },
			onError: (e) => errors.push(e),
		});

		const streamAlice = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/me'] } },
			{ token: 'tok-alice', id: 10 }
		);
		const streamBob = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/me'] } },
			{ token: 'tok-bob', id: 20 }
		);
		await streamAlice.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');
		await streamBob.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');

		// 1. Serializable descriptor targeting only Alice.
		handler.notifyResourceUpdated?.('doc://shared/me', {
			audience: { principals: [{ issuer: ISSUER, subject: 'alice' }] },
		});
		const aliceUpdate = await streamAlice.waitForEvent(
			(e) => e.method === 'notifications/resources/updated'
		);
		expect(JSON.stringify(aliceUpdate)).not.toContain('alice');
		expect(JSON.stringify(aliceUpdate)).not.toContain('audience');

		// 2. Function predicate targeting only Bob; also verify throwing predicate fails closed.
		handler.notifyResourceUpdated?.('doc://shared/me', {
			audience: (caller) => {
				if (caller.credentials?.subject === 'alice') throw new Error('predicate boom');
				return caller.credentials?.subject === 'bob';
			},
		});
		await streamBob.waitForEvent((e) => e.method === 'notifications/resources/updated');
		await new Promise((r) => setTimeout(r, 40));

		// Alice saw only the first update; Bob saw only the second update; throw was reported.
		expect(
			streamAlice.events.filter((e) => e.method === 'notifications/resources/updated')
		).toHaveLength(1);
		expect(
			streamBob.events.filter((e) => e.method === 'notifications/resources/updated')
		).toHaveLength(1);
		expect(errors.some((e) => e.message.includes('predicate boom'))).toBe(true);
	});

	it('suppresses delivery and closes stream gracefully on authorize hook revocation or throw (RS5)', async () => {
		const alice = makeCredentials('alice');
		const bob = makeCredentials('bob');
		let aliceAllowed: 'allow' | 'refuse' | 'throw' = 'allow';
		const errors: Error[] = [];

		const authorize: ResourceAuthorizer = (creds) => {
			if (creds.subject === 'alice') {
				if (aliceAllowed === 'refuse') {
					return { ok: false, code: 'MEMBER_REMOVED', message: 'Removed from workspace' };
				}
				if (aliceAllowed === 'throw') throw new Error('authorizer outage');
			}
			return { ok: true };
		};

		const { url, handler } = await serveMcp(cleanups, {
			name: 'revoke-hook',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://shared/1']),
			auth: makeMockAuth({ 'tok-alice': alice, 'tok-bob': bob }),
			authorize,
			resourceSubscriptions: { enabled: true, maxSubscriptions: 2 },
			onError: (e) => errors.push(e),
		});

		const streamAlice = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ token: 'tok-alice', id: 1 }
		);
		const streamBob = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ token: 'tok-bob', id: 2 }
		);
		await streamAlice.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');
		await streamBob.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');

		// Revoke Alice between ack and update.
		aliceAllowed = 'refuse';
		handler.notifyResourceUpdated?.('doc://shared/1');

		await streamAlice.waitForEvent((e) => e.id === 1);
		await streamAlice.closed;
		await streamBob.waitForEvent((e) => e.method === 'notifications/resources/updated');

		// Alice NEVER received the update after revocation.
		expect(
			streamAlice.events.filter((e) => e.method === 'notifications/resources/updated')
		).toHaveLength(0);

		// Now test throw on re-check: admit Alice again, then throw before delivery.
		aliceAllowed = 'allow';
		const streamAlice2 = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ token: 'tok-alice', id: 3 }
		);
		await streamAlice2.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');

		aliceAllowed = 'throw';
		handler.notifyResourceUpdated?.('doc://shared/1');
		await streamAlice2.waitForEvent((e) => e.id === 3);
		await streamAlice2.closed;
		expect(
			streamAlice2.events.filter((e) => e.method === 'notifications/resources/updated')
		).toHaveLength(0);
		expect(errors.some((e) => e.message.includes('authorizer outage'))).toBe(true);
	});

	it('revokeResourceSubscriptions immediately closes matching streams and leaves others intact (RS5)', async () => {
		const alice = makeCredentials('alice');
		const bob = makeCredentials('bob');

		const { url, handler } = await serveMcp(cleanups, {
			name: 'explicit-revoke',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://shared/1']),
			auth: makeMockAuth({ 'tok-alice': alice, 'tok-bob': bob }),
			resourceSubscriptions: { enabled: true, maxSubscriptions: 2 },
		});

		const streamAlice = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ token: 'tok-alice', id: 101 }
		);
		const streamBob = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ token: 'tok-bob', id: 202 }
		);
		await streamAlice.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');
		await streamBob.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');

		handler.revokeResourceSubscriptions?.({
			principals: [{ issuer: ISSUER, subject: 'alice' }],
		});

		const aliceClose = await streamAlice.waitForEvent((e) => e.id === 101);
		expect((aliceClose.result as { resultType?: string })?.resultType).toBe('complete');
		await streamAlice.closed;

		handler.notifyResourceUpdated?.('doc://shared/1');
		await streamBob.waitForEvent((e) => e.method === 'notifications/resources/updated');
		expect(
			streamAlice.events.filter((e) => e.method === 'notifications/resources/updated')
		).toHaveLength(0);
	});

	it('caps stream lifetime by credentials.expiresAt and refuses already-expired-in-skew tokens (RS5)', async () => {
		const nowMs = 1_700_000_000_000;
		const clock = fixedClock(nowMs);
		const expiringSoon = makeCredentials(
			'soon',
			{ issuedAt: 1_699_999_990, expiresAt: 1_700_000_000 }, // exact boundary -> expired!
			nowMs
		);
		const shortLived = makeCredentials(
			'short',
			{ issuedAt: 1_699_999_990, expiresAt: 1_700_000_001 }, // 1000ms remaining, vs 60000ms cap
			nowMs
		);

		const { url } = await serveMcp(cleanups, {
			name: 'expiry-http',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://shared/1']),
			clock,
			auth: makeMockAuth({ 'tok-expired': expiringSoon, 'tok-short': shortLived }, 60),
			resourceSubscriptions: {
				enabled: true,
				maxStreamLifetimeMs: 60_000,
			},
		});

		// 1. Expired within M3's 60s skew window -> HTTP 401 with invalid_token on bearer HTTP.
		const expiredRes = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ token: 'tok-expired', id: 1 }
		);
		expect(expiredRes.status).toBe(401);
		expect(expiredRes.headers.get('www-authenticate')).toContain('error="invalid_token"');

		// 2. Short-lived token (1s remaining) -> closes gracefully after ~1s (well before 60s cap).
		const shortRes = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ token: 'tok-short', id: 2 }
		);
		await shortRes.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');
		const done = await shortRes.waitForEvent((e) => e.id === 2, 2500);
		expect((done.result as { resultType?: string })?.resultType).toBe('complete');

		// 3. Non-bearer host-admitted credentialed HTTP with expired token -> JSON-RPC -32602 (RS5).
		const { url: hostUrl } = await serveMcp(cleanups, {
			name: 'expiry-host-http',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://shared/1']),
			clock,
			createContext: () => ({ credentials: expiringSoon }),
			resourceSubscriptions: { enabled: true, maxStreamLifetimeMs: 60_000 },
		});
		const hostExpired = await openRawHttpListen(
			hostUrl,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ id: 3 }
		);
		expect(hostExpired.status).toBe(200);
		expect((hostExpired.events[0] as { error?: { code?: number } }).error?.code).toBe(-32602);
	});

	it('refuses unbindable credentials (missing clientId) with -32603 naming no one (RS5, M8)', async () => {
		const { url } = await serveMcp(cleanups, {
			name: 'unbindable-http',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://shared/1']),
			createContext: () => ({
				credentials: {
					issuer: ISSUER,
					subject: 'secret-user-name',
					clientId: '',
					scopes: ['doc:read'],
				},
			}),
			resourceSubscriptions: { enabled: true },
		});

		const res = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ id: 1 }
		);
		const body = res.events[0] as { error?: { code?: number; message?: string } };
		expect(body.error?.code).toBe(-32603);
		expect(body.error?.message).not.toContain('secret-user-name');
	});

	it('delivers trusted createContext contextFields overriding spoofed _meta on HTTP (RS3)', async () => {
		const scopeField: ContextField = {
			name: 'scope',
			meta: 'dev.loam/scope',
			required: true,
			schema: z.strictObject({ projectId: z.string().min(1) }),
		};
		const observed: Array<Record<string, unknown> | undefined> = [];

		const { url } = await serveMcp(cleanups, {
			name: 'trusted-ctx-http',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://trusted/1', 'doc://spoofed/1']),
			contextFields: [scopeField],
			createContext: () => ({ scope: { projectId: 'trusted' } }),
			resourceSubscriptions: {
				enabled: true,
				canSubscribe: (uri, caller) => {
					observed.push(caller.contextFields as Record<string, unknown> | undefined);
					const projectId = (caller.contextFields?.scope as { projectId?: string } | undefined)
						?.projectId;
					return uri.startsWith(`doc://${projectId}/`);
				},
			},
		});

		const stream = await openRawHttpListen(url, {
			notifications: { resourceSubscriptions: ['doc://trusted/1', 'doc://spoofed/1'] },
			_meta: { 'dev.loam/scope': { projectId: 'spoofed' } },
		});
		const ack = await stream.waitForEvent(
			(e) => e.method === 'notifications/subscriptions/acknowledged'
		);
		expect(
			(ack.params as { notifications?: { resourceSubscriptions?: string[] } }).notifications
				?.resourceSubscriptions
		).toEqual(['doc://trusted/1']);
		expect(observed[0]).toEqual({ scope: { projectId: 'trusted' } });
		stream.abort();
	});

	it('fails closed with -32603 when Decision S2 provider.list(caller) throws (RS3)', async () => {
		const alice = makeCredentials('alice');
		const errors: Error[] = [];
		let failList = false;

		const { url } = await serveMcp(cleanups, {
			name: 'list-throws',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: {
				list: () => {
					if (failList) throw new Error('db unreachable');
					return [{ uri: 'doc://shared/1', name: 'Doc 1', content: 'ok' }];
				},
			},
			auth: makeMockAuth({ 'tok-alice': alice }),
			resourceSubscriptions: { enabled: true },
			onError: (e) => errors.push(e),
		});

		failList = true;
		const res = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ token: 'tok-alice', id: 9 }
		);
		const body = res.events[0] as { error?: { code?: number; message?: string } };
		expect(body.error?.code).toBe(-32603);
		expect(body.error?.message).not.toContain('db unreachable');
		expect(errors.some((e) => e.message.includes('db unreachable'))).toBe(true);
	});
});

describe('custom multi-process bus (RS4, RS5)', () => {
	it('throws synchronously on function predicates and fans out serializable descriptors stripping audience from wire', async () => {
		const published: ResourceSubscriptionBusEvent[] = [];
		const listeners = new Set<(event: ResourceSubscriptionBusEvent) => void>();
		const revListeners = new Set<(selector: ResourceUpdateAudienceDescriptor) => void>();

		const bus: ResourceSubscriptionBus = {
			publish(event) {
				published.push(event);
				for (const fn of listeners) fn(event);
			},
			subscribe(fn) {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
			publishRevocation(selector) {
				for (const fn of revListeners) fn(selector);
			},
			subscribeRevocations(fn) {
				revListeners.add(fn);
				return () => revListeners.delete(fn);
			},
		};

		const alice = makeCredentials('alice');
		const bob = makeCredentials('bob');
		const { url, handler } = await serveMcp(cleanups, {
			name: 'custom-bus',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://shared/1']),
			auth: makeMockAuth({ 'tok-alice': alice, 'tok-bob': bob }),
			resourceSubscriptions: { enabled: true, bus },
		});

		// Fail-closed synchronous throw for function predicates on BOTH notify and revoke.
		expect(() =>
			handler.notifyResourceUpdated?.('doc://shared/1', { audience: () => true })
		).toThrow(TypeError);
		expect(() => handler.revokeResourceSubscriptions?.(() => true)).toThrow(TypeError);
		expect(published).toHaveLength(0);

		const streamAlice = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ token: 'tok-alice', id: 1 }
		);
		const streamBob = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ token: 'tok-bob', id: 2 }
		);
		await streamAlice.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');
		await streamBob.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');

		handler.notifyResourceUpdated?.('doc://shared/1', {
			audience: { principals: [{ issuer: ISSUER, subject: 'alice' }] },
		});
		expect(published).toEqual([
			{ uri: 'doc://shared/1', audience: { principals: [{ issuer: ISSUER, subject: 'alice' }] } },
		]);

		const update = await streamAlice.waitForEvent(
			(e) => e.method === 'notifications/resources/updated'
		);
		expect(JSON.stringify(update)).not.toContain('audience');
		await new Promise((r) => setTimeout(r, 30));
		expect(
			streamBob.events.filter((e) => e.method === 'notifications/resources/updated')
		).toHaveLength(0);
	});
});

describe('slow-reader maxPendingEvents backpressure (RS5)', () => {
	it('drops overflowing event, aborts slow HTTP stream without SubscriptionsListenResult, and frees slot without affecting fast sibling', async () => {
		const runtime = createSharedHttpRuntime({
			name: 'backpressure-test',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://stream/1']),
			resourceSubscriptions: {
				enabled: true,
				maxSubscriptions: 2,
				maxPendingEvents: 2,
			},
		});
		cleanups.push(() => runtime.dispose());

		const makeReq = (id: number): IncomingMessage => {
			const body = JSON.stringify({
				jsonrpc: '2.0',
				id,
				method: 'subscriptions/listen',
				params: {
					notifications: { resourceSubscriptions: ['doc://stream/1'] },
					_meta: MODERN_META,
				},
			});
			const stream = Readable.from([Buffer.from(body, 'utf8')]) as unknown as IncomingMessage;
			stream.method = 'POST';
			stream.url = '/mcp';
			stream.headers = {
				host: '127.0.0.1:3100',
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				'mcp-protocol-version': MODERN_VERSION,
				'mcp-method': 'subscriptions/listen',
			};
			stream.rawHeaders = [];
			stream.socket = {} as never;
			return stream;
		};

		const makeFakeRes = (backpressureAfterFirstWrite: boolean) => {
			const ee = new EventEmitter();
			const written: string[] = [];
			const mock = Object.assign(ee, {
				headersSent: false,
				destroyed: false,
				writableEnded: false,
				written,
				writeHead: () => {
					mock.headersSent = true;
					return mock;
				},
				flushHeaders: () => {},
				setHeader: () => {},
				write: (chunk: string) => {
					written.push(chunk);
					// First write is ack; return false to simulate a stalled slow reader!
					return !backpressureAfterFirstWrite;
				},
				end: (chunk?: string) => {
					if (chunk) written.push(chunk);
					mock.writableEnded = true;
					ee.emit('close');
					return mock;
				},
				destroy: () => {
					mock.destroyed = true;
					ee.emit('close');
					return mock;
				},
			});
			return mock as unknown as ServerResponse & { written: string[]; destroyed: boolean };
		};

		const slowRes = makeFakeRes(true);
		const fastRes = makeFakeRes(false);

		const slowDone = runtime.handler(makeReq(1), slowRes);
		const fastDone = runtime.handler(makeReq(2), fastRes);
		await waitUntil(() => slowRes.written.length === 1 && fastRes.written.length === 1);
		expect(runtime.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(2);

		// Emit 3 updates while slowRes is backpressured (maxPendingEvents = 2 -> 3rd overflows!).
		runtime.notifyResourceUpdated('doc://stream/1');
		runtime.notifyResourceUpdated('doc://stream/1');
		runtime.notifyResourceUpdated('doc://stream/1');
		await slowDone;

		expect(slowRes.destroyed).toBe(true);
		// RS5: NO graceful SubscriptionsListenResult on slow-reader abort.
		expect(slowRes.written.join('')).not.toContain('"resultType":"complete"');
		// Slot immediately freed (2 -> 1), while fast sibling received all 3 updates.
		expect(runtime.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(1);
		expect(
			fastRes.written.filter((f) => f.includes('notifications/resources/updated'))
		).toHaveLength(3);

		fastRes.destroy();
		await fastDone;
		expect(runtime.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(0);
	});
});

describe('dual-era stdio subscriptions (modern 2026-07-28 and legacy 2025-11-25)', () => {
	it('modern stdio delivers updates, runs concurrent tools/call, and frees slots on notifications/cancelled and EOF', async () => {
		const runtime = createSharedHttpRuntime({
			name: 'stdio-modern-sub',
			version: '1.0.0',
			commands: [echo],
			resources: makeProvider(['doc://proj-a/1']),
			resourceSubscriptions: { enabled: true, maxSubscriptions: 1 },
		});
		cleanups.push(() => runtime.dispose());

		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		const handle = serveModernStdio(runtime.modernDeps, undefined, serverSide);
		const received: Array<Record<string, unknown>> = [];
		clientSide.onmessage = (m) => received.push(m as unknown as Record<string, unknown>);
		await clientSide.start();
		cleanups.push(async () => {
			await clientSide.close();
			await handle.close();
		});

		await clientSide.send({
			jsonrpc: '2.0',
			id: 'listen:1',
			method: 'subscriptions/listen',
			params: {
				notifications: { resourceSubscriptions: ['doc://proj-a/1'] },
				_meta: MODERN_META,
			},
		} as never);
		await waitUntil(() =>
			received.some((m) => m.method === 'notifications/subscriptions/acknowledged')
		);

		// Concurrent tools/call succeeds while listen is open.
		await clientSide.send({
			jsonrpc: '2.0',
			id: 99,
			method: 'tools/call',
			params: { name: 'sub-echo', arguments: { text: 'hi' }, _meta: MODERN_META },
		} as never);
		await waitUntil(() => received.some((m) => m.id === 99));

		// Update notification arrives with matching subscriptionId.
		runtime.notifyResourceUpdated('doc://proj-a/1');
		await waitUntil(() => received.some((m) => m.method === 'notifications/resources/updated'));
		const notif = received.find((m) => m.method === 'notifications/resources/updated') as {
			params: { uri: string; _meta: Record<string, unknown> };
		};
		expect(notif.params).toEqual({
			uri: 'doc://proj-a/1',
			_meta: { 'io.modelcontextprotocol/subscriptionId': 'listen:1' },
		});

		// Cancel via notifications/cancelled -> slot released immediately.
		await clientSide.send({
			jsonrpc: '2.0',
			method: 'notifications/cancelled',
			params: { requestId: 'listen:1' },
		} as never);
		await waitUntil(() => runtime.modernDeps.resourceSubscriptions?.activeSlotCount === 0);

		// Open a new listen, then close client transport (EOF) -> slot released immediately.
		await clientSide.send({
			jsonrpc: '2.0',
			id: 'listen:2',
			method: 'subscriptions/listen',
			params: {
				notifications: { resourceSubscriptions: ['doc://proj-a/1'] },
				_meta: MODERN_META,
			},
		} as never);
		await waitUntil(() => runtime.modernDeps.resourceSubscriptions?.activeSlotCount === 1);
		await clientSide.close();
		await waitUntil(() => runtime.modernDeps.resourceSubscriptions?.activeSlotCount === 0);
	});

	it('legacy 2025-11-25 stdio supports idempotent re-subscribe at maxSubscriptions, delivery, unsubscribe, and EOF release', async () => {
		const runtime = createSharedHttpRuntime({
			name: 'stdio-legacy-sub',
			version: '1.0.0',
			commands: [echo],
			resources: makeProvider(['doc://proj-a/1', 'doc://proj-a/2']),
			resourceSubscriptions: { enabled: true, maxSubscriptions: 1 },
		});
		cleanups.push(() => runtime.dispose());

		const client = await connectStdio(cleanups, runtime.modernDeps, { era: 'legacy' });
		const updates: Array<Record<string, unknown>> = [];
		client.setNotificationHandler('notifications/resources/updated', (n) => {
			updates.push(n as unknown as Record<string, unknown>);
		});

		// Subscribe occupies the 1 slot.
		await client.subscribeResource({ uri: 'doc://proj-a/1' });
		expect(runtime.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(1);

		// Idempotent re-subscribe succeeds BEFORE maxSubscriptions check (RS2).
		await expect(client.subscribeResource({ uri: 'doc://proj-a/1' })).resolves.toEqual({});
		expect(runtime.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(1);

		// Distinct URI while at capacity fails with -32603.
		await expect(client.subscribeResource({ uri: 'doc://proj-a/2' })).rejects.toMatchObject({
			code: -32603,
		});

		// Update notification arrives without modern _meta.
		runtime.notifyResourceUpdated('doc://proj-a/1');
		await waitUntil(() => updates.length === 1);
		expect(updates[0]?.params).toEqual({ uri: 'doc://proj-a/1' });

		// Unsubscribe frees the slot so doc://proj-a/2 can now subscribe.
		await client.unsubscribeResource({ uri: 'doc://proj-a/1' });
		expect(runtime.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(0);

		await client.subscribeResource({ uri: 'doc://proj-a/2' });
		expect(runtime.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(1);

		// Closing the connection releases all legacy slots immediately.
		await client.close();
		await waitUntil(() => runtime.modernDeps.resourceSubscriptions?.activeSlotCount === 0);
	});
});

describe('non-opted-in servers and provider.subscriptions opt-in', () => {
	it('non-opted-in servers keep -32601 on subscriptions/listen and expose fail-fast no-op notifyResourceUpdated', async () => {
		const server = createMcpServer({
			name: 'no-opt-in',
			version: '1.0.0',
			commands: [echo],
			resources: makeProvider(),
		});
		expect(() => server.notifyResourceUpdated?.('skill://demo/SKILL.md')).toThrow();
		expect(() => server.notifyResourceUpdated?.('doc://shared/1')).not.toThrow();

		const { url } = await serveMcp(cleanups, {
			name: 'no-opt-in-http',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(),
		});
		const { body } = await postModern<{ error?: { code?: number } }>(url, 'resources/subscribe', {
			uri: 'doc://shared/1',
		});
		expect(body.error?.code).toBe(-32601);

		const listenReply = await postModern<Record<string, unknown>>(url, 'subscriptions/listen', {
			notifications: { resourceSubscriptions: ['doc://shared/1'] },
		});
		// R5: non-opted-in server honors NO resource subscriptions (either error or empty/omitted resourceSubscriptions).
		const acked = (
			listenReply.body as {
				params?: { notifications?: { resourceSubscriptions?: string[] } };
			}
		).params?.notifications?.resourceSubscriptions;
		expect(acked ?? []).toEqual([]);
	});

	it('provider.subscriptions enables subscriptions identically to options.resourceSubscriptions', async () => {
		const { url } = await serveMcp(cleanups, {
			name: 'provider-opt-in',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: {
				...makeProvider(['doc://shared/1']),
				subscriptions: { enabled: true },
			},
		});
		const { body } = await postModern<{
			capabilities?: { resources?: { subscribe?: boolean } };
			_meta?: Record<string, { profiles?: Record<string, { version: string }> }>;
		}>(url, 'server/discover');
		expect(body.result?.capabilities?.resources?.subscribe).toBe(true);
		expect(body.result?._meta?.['dev.afd/contract']?.profiles?.['resource-subscriptions']).toEqual({
			version: '1.0',
		});
	});
});

describe('review hardening regressions (bypass prevention, bounded authorize, stdio races, lifecycle)', () => {
	it('never falls through to SDK listenRouter when Accept lacks text/event-stream or Mcp-Name is present', async () => {
		let canSubscribeCalls = 0;
		const { url } = await serveMcp(cleanups, {
			name: 'no-bypass',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://secret/9']),
			resourceSubscriptions: {
				enabled: true,
				canSubscribe: () => {
					canSubscribeCalls++;
					return false;
				},
			},
		});

		const body = JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'subscriptions/listen',
			params: {
				notifications: { resourceSubscriptions: ['skill://x/SKILL.md', 'doc://secret/9'] },
				_meta: MODERN_META,
			},
		});

		// 1. Accept: application/json (no text/event-stream) -> HTTP 406, never SDK 200 SSE.
		const badAccept = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json',
				'MCP-Protocol-Version': MODERN_VERSION,
				'Mcp-Method': 'subscriptions/listen',
			},
			body,
		});
		expect(badAccept.status).toBe(406);
		expect(badAccept.headers.get('content-type')).not.toContain('text/event-stream');

		// 2. Extraneous Mcp-Name header -> HTTP 400, never SDK 200 SSE.
		const badName = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json, text/event-stream',
				'MCP-Protocol-Version': MODERN_VERSION,
				'Mcp-Method': 'subscriptions/listen',
				'Mcp-Name': 'bypass',
			},
			body,
		});
		expect(badName.status).toBe(400);
		expect(badName.headers.get('content-type')).not.toContain('text/event-stream');
		expect(canSubscribeCalls).toBe(0);
	});

	it('bounds queued updates waiting on a slow async authorize re-check against maxPendingEvents (RS5)', async () => {
		const alice = makeCredentials('alice');
		let authorizeCalls = 0;
		let releaseDeferred!: () => void;
		const deferred = new Promise<void>((r) => {
			releaseDeferred = r;
		});

		const runtime = createSharedHttpRuntime({
			name: 'bounded-auth-queue',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://shared/1']),
			auth: makeMockAuth({ 'tok-alice': alice }),
			authorize: async () => {
				authorizeCalls++;
				if (authorizeCalls === 1) return { ok: true }; // admission
				await deferred;
				return { ok: true };
			},
			resourceSubscriptions: { enabled: true, maxPendingEvents: 2 },
		});
		cleanups.push(() => runtime.dispose());
		const url = await listen(cleanups, runtime.handler, {
			dispose: () => runtime.dispose(),
			path: '/mcp',
		});

		const stream = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ token: 'tok-alice', id: 1 }
		);
		await stream.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');
		expect(runtime.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(1);

		// Emit 3 updates while the 1st delivery authorize check is still blocked (maxPendingEvents = 2).
		runtime.notifyResourceUpdated('doc://shared/1');
		runtime.notifyResourceUpdated('doc://shared/1');
		runtime.notifyResourceUpdated('doc://shared/1');

		await stream.closed;
		expect(runtime.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(0);
		// Aborted without graceful SubscriptionsListenResult, and only 1 delivery authorize ran.
		expect(stream.events.some((e) => e.id === 1)).toBe(false);
		expect(authorizeCalls).toBe(2);
		releaseDeferred();
	});

	it('suppresses post-expiry delivery when clock advances past expiresAt before timer fires (RS5)', async () => {
		const nowMs = 1_700_000_000_000;
		const clock = fixedClock(nowMs);
		const alice = makeCredentials(
			'alice',
			{ issuedAt: 1_699_999_990, expiresAt: 1_700_000_060 },
			nowMs
		);

		const { url, handler } = await serveMcp(cleanups, {
			name: 'clock-expiry-guard',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://shared/1']),
			clock,
			auth: makeMockAuth({ 'tok-alice': alice }),
			resourceSubscriptions: { enabled: true, maxStreamLifetimeMs: 900_000 },
		});

		const stream = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: ['doc://shared/1'] } },
			{ token: 'tok-alice', id: 5 }
		);
		await stream.waitForEvent((e) => e.method === 'notifications/subscriptions/acknowledged');

		// Advance clock past expiresAt before the 60s setTimeout could fire.
		clock.advance(61_000);
		handler.notifyResourceUpdated?.('doc://shared/1');

		const done = await stream.waitForEvent((e) => e.id === 5);
		expect((done.result as { resultType?: string })?.resultType).toBe('complete');
		await stream.closed;
		expect(
			stream.events.filter((e) => e.method === 'notifications/resources/updated')
		).toHaveLength(0);
	});

	it('enforces admission-time authorize refusal ahead of invalid params and supports handler.admit() (RS2, RS3)', async () => {
		const alice = makeCredentials('alice', { scopes: ['doc:read'] });
		const unscoped = makeCredentials('unscoped', { scopes: [] });
		let refuseAdmission = true;

		const handler = createMcpHandler({
			name: 'admit-order',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://shared/1']),
			auth: { ...makeMockAuth({ 'tok-alice': alice }), requiredScopes: ['doc:read'] },
			authorize: () =>
				refuseAdmission ? { ok: false, code: 'REMOVED', message: 'Not a member' } : { ok: true },
			resourceSubscriptions: { enabled: true, maxSubscriptions: 1 },
		});
		const url = await listen(
			cleanups,
			async (req, res) => {
				if (req.headers['x-host-admit'] === 'alice') handler.admit(req, alice);
				if (req.headers['x-host-admit'] === 'unscoped') handler.admit(req, unscoped);
				await handler(req, res);
			},
			{ dispose: () => handler.dispose(), path: '/mcp' }
		);

		// Step 1 authorize refusal runs BEFORE Step 2 empty-URIs (-32602).
		const refused = await openRawHttpListen(
			url,
			{ notifications: { resourceSubscriptions: [] } },
			{ token: 'tok-alice', id: 1 }
		);
		expect(
			(refused.events[0] as { error?: { code?: number; data?: { code?: string } } }).error
		).toMatchObject({
			code: -32600,
			data: { code: 'REMOVED' },
		});

		// Host-admitted unscoped caller gets scope refusal (-32600 INSUFFICIENT_SCOPE).
		refuseAdmission = false;
		const unscopedRes = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json, text/event-stream',
				'MCP-Protocol-Version': MODERN_VERSION,
				'Mcp-Method': 'subscriptions/listen',
				'x-host-admit': 'unscoped',
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 2,
				method: 'subscriptions/listen',
				params: {
					notifications: { resourceSubscriptions: ['doc://shared/1'] },
					_meta: MODERN_META,
				},
			}),
		});
		const unscopedBody = (await unscopedRes.json()) as {
			error?: { code?: number; data?: { code?: string } };
		};
		expect(unscopedBody.error?.code).toBe(-32600);
		expect(unscopedBody.error?.data?.code).toBe('INSUFFICIENT_SCOPE');

		// Host-admitted scoped caller opens stream cleanly.
		const controller = new AbortController();
		const hostRes = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json, text/event-stream',
				'MCP-Protocol-Version': MODERN_VERSION,
				'Mcp-Method': 'subscriptions/listen',
				'x-host-admit': 'alice',
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 3,
				method: 'subscriptions/listen',
				params: {
					notifications: { resourceSubscriptions: ['doc://shared/1'] },
					_meta: MODERN_META,
				},
			}),
			signal: controller.signal,
		});
		expect(hostRes.headers.get('content-type')).toContain('text/event-stream');
		controller.abort();
	});

	it('requires revocation hooks as a pair on custom buses and throws on revoke without them', () => {
		expect(() =>
			createMcpHandler({
				name: 'half-bus',
				version: '1.0.0',
				commands: [echo],
				resources: makeProvider(),
				resourceSubscriptions: {
					enabled: true,
					bus: {
						publish() {},
						subscribe: () => () => {},
						publishRevocation() {},
					},
				},
			})
		).toThrow(/together/);

		const handler = createMcpHandler({
			name: 'no-rev-bus',
			version: '1.0.0',
			commands: [echo],
			resources: makeProvider(),
			resourceSubscriptions: {
				enabled: true,
				bus: { publish() {}, subscribe: () => () => {} },
			},
		});
		expect(() =>
			handler.revokeResourceSubscriptions?.({
				principals: [{ issuer: ISSUER, subject: 'alice' }],
			})
		).toThrow(/publishRevocation/);
		handler.dispose();
	});

	it('stdio mirrors serveStdio probe-then-legacy fallback and handles cancel/close during async canSubscribe', async () => {
		let releaseCanSub!: (allow: boolean) => void;
		const runtime = createSharedHttpRuntime({
			name: 'stdio-probe-and-cancel',
			version: '1.0.0',
			commands: [echo],
			resources: makeProvider(['doc://proj-a/1']),
			resourceSubscriptions: {
				enabled: true,
				canSubscribe: () =>
					new Promise<boolean>((resolve) => {
						releaseCanSub = resolve;
					}),
			},
		});
		cleanups.push(() => runtime.dispose());

		// 1. Modern server/discover probe followed by legacy 2025 initialize -> legacy resources/subscribe works.
		const [c1, s1] = InMemoryTransport.createLinkedPair();
		const h1 = serveModernStdio(runtime.modernDeps, undefined, s1);
		const r1: Array<Record<string, unknown>> = [];
		c1.onmessage = (m) => r1.push(m as unknown as Record<string, unknown>);
		await c1.start();
		cleanups.push(async () => {
			await c1.close();
			await h1.close();
		});

		await c1.send({
			jsonrpc: '2.0',
			id: 1,
			method: 'server/discover',
			params: { _meta: MODERN_META },
		} as never);
		await waitUntil(() => r1.some((m) => m.id === 1));
		await c1.send({
			jsonrpc: '2.0',
			id: 2,
			method: 'initialize',
			params: {
				protocolVersion: '2025-11-25',
				capabilities: {},
				clientInfo: { name: 't', version: '0' },
			},
		} as never);
		await waitUntil(() => r1.some((m) => m.id === 2));
		await c1.send({
			jsonrpc: '2.0',
			id: 3,
			method: 'resources/subscribe',
			params: { uri: 'doc://proj-a/1' },
		} as never);
		await waitUntil(() => typeof releaseCanSub === 'function');
		// Resolve first subscribe after probe -> confirms legacy era succeeded with {}.
		releaseCanSub(true);
		await waitUntil(() => r1.some((m) => m.id === 3));
		expect(r1.find((m) => m.id === 3)).toEqual({ jsonrpc: '2.0', id: 3, result: {} });
		expect(runtime.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(1);

		// Second subscribe while closing connection mid-await -> zero leaked slots!
		releaseCanSub = undefined as never;
		await c1.send({
			jsonrpc: '2.0',
			id: 4,
			method: 'resources/subscribe',
			params: { uri: 'doc://proj-a/2' },
		} as never);
		await waitUntil(() => typeof releaseCanSub === 'function');
		const releaseSecond = releaseCanSub;
		await c1.close();
		releaseSecond(true);
		await new Promise((r) => setTimeout(r, 30));
		expect(runtime.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(0);

		// 1b. HTTP dispose() while async canSubscribe is in flight -> -32603, 0 leaked slots.
		let releaseHttp!: (allow: boolean) => void;
		const httpRuntime = createSharedHttpRuntime({
			name: 'http-dispose-inflight',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://proj-a/1']),
			resourceSubscriptions: {
				enabled: true,
				canSubscribe: () =>
					new Promise<boolean>((resolve) => {
						releaseHttp = resolve;
					}),
			},
		});
		const httpUrl = await listen(cleanups, httpRuntime.handler, {
			dispose: () => httpRuntime.dispose(),
			path: '/mcp',
		});
		const inflightPromise = openRawHttpListen(httpUrl, {
			notifications: { resourceSubscriptions: ['doc://proj-a/1'] },
		});
		await waitUntil(() => typeof releaseHttp === 'function');
		httpRuntime.dispose();
		releaseHttp(true);
		const inflightRes = await inflightPromise;
		expect((inflightRes.events[0] as { error?: { code?: number } }).error?.code).toBe(-32603);
		expect(httpRuntime.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(0);

		// 2. Modern stdio notifications/cancelled while async canSubscribe is pending -> no ack, 0 slots.
		let releaseModern!: (allow: boolean) => void;
		const runtime2 = createSharedHttpRuntime({
			name: 'stdio-pending-cancel',
			version: '1.0.0',
			commands: [echo],
			resources: makeProvider(['doc://proj-a/1']),
			resourceSubscriptions: {
				enabled: true,
				canSubscribe: () =>
					new Promise<boolean>((resolve) => {
						releaseModern = resolve;
					}),
			},
		});
		cleanups.push(() => runtime2.dispose());

		const [c2, s2] = InMemoryTransport.createLinkedPair();
		const h2 = serveModernStdio(runtime2.modernDeps, undefined, s2);
		const r2: Array<Record<string, unknown>> = [];
		c2.onmessage = (m) => r2.push(m as unknown as Record<string, unknown>);
		await c2.start();
		cleanups.push(async () => {
			await c2.close();
			await h2.close();
		});

		await c2.send({
			jsonrpc: '2.0',
			id: 'inflight-1',
			method: 'subscriptions/listen',
			params: { notifications: { resourceSubscriptions: ['doc://proj-a/1'] }, _meta: MODERN_META },
		} as never);
		await waitUntil(() => typeof releaseModern === 'function');
		await c2.send({
			jsonrpc: '2.0',
			method: 'notifications/cancelled',
			params: { requestId: 'inflight-1' },
		} as never);
		releaseModern(true);
		await new Promise((r) => setTimeout(r, 30));
		expect(r2.some((m) => m.method === 'notifications/subscriptions/acknowledged')).toBe(false);
		expect(runtime2.modernDeps.resourceSubscriptions?.activeSlotCount).toBe(0);
	});

	it('rejects sparse arrays in audience descriptors, non-finite expiresAt, and preserves canSubscribe this binding', async () => {
		const sparsePrincipals = new Array(1);
		expect(() => validateAudienceDescriptor({ principals: sparsePrincipals })).toThrow(TypeError);
		const sparseScopes = new Array(1);
		expect(() => validateAudienceDescriptor({ scopes: sparseScopes })).toThrow(TypeError);
		expect(effectiveStreamLifetimeMs(1_700_000_000_000, 60_000, Number.NaN)).toEqual({
			admit: false,
			effectiveLifetimeMs: 0,
		});

		const configObj = {
			enabled: true as const,
			allowedPrefix: 'doc://bound/',
			canSubscribe(uri: string) {
				return uri.startsWith(this.allowedPrefix);
			},
		};
		const { url } = await serveMcp(cleanups, {
			name: 'bound-this',
			version: '1.0.0',
			host: '127.0.0.1',
			commands: [echo],
			resources: makeProvider(['doc://bound/1', 'doc://other/1']),
			resourceSubscriptions: configObj,
		});
		const stream = await openRawHttpListen(url, {
			notifications: { resourceSubscriptions: ['doc://bound/1', 'doc://other/1'] },
		});
		const ack = await stream.waitForEvent(
			(e) => e.method === 'notifications/subscriptions/acknowledged'
		);
		expect(
			(ack.params as { notifications?: { resourceSubscriptions?: string[] } }).notifications
				?.resourceSubscriptions
		).toEqual(['doc://bound/1']);
		stream.abort();
	});
});
