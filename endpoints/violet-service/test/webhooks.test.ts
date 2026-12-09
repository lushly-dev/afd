/**
 * Phase C1b webhook delivery tests:
 * - Tree-based affected-node computation (descendants, includes, copies; not id-prefix)
 * - Delivery to webhooks registered for descendants and never for siblings
 * - Delivery records persisted in `webhook_deliveries`
 * - HMAC-SHA256 signatures, SSRF blocking, no-redirect, and non-blocking write semantics
 */

import { createServer } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import type { Webhook } from '@lushly-dev/violet-core/types';
import {
	type PinnedWebhookTransportRequest,
	SIGNATURE_HEADER,
	verify,
} from '@lushly-dev/violet-core/webhooks';
import type { Database } from '@lushly-dev/violet-core/worker';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { initializeApiCore } from '../src/core.js';
import { resetDatabase } from '../src/middleware/context.js';
import type { Bindings } from '../src/types.js';

beforeAll(() => {
	initializeApiCore();
});

function makeWebhook(
	overrides: Partial<Webhook> & Pick<Webhook, 'id' | 'url' | 'events'>,
): Webhook {
	const now = new Date().toISOString();
	return {
		secret: `secret-${overrides.id}`,
		active: true,
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

/** Obtain the active in-memory DB instance used by `app` via a lightweight probe. */
async function getMemoryDbForApp(app: ReturnType<typeof createApp>): Promise<Database> {
	// Capture the DB by registering a one-off probe route on a fresh sub-app? No:
	// `app` uses the shared `memoryDb` singleton from `middleware/context.ts`, which
	// initializes on first request. Expose it cleanly by running a tiny Hono wrapper
	// that shares `createContext` + `getDb`.
	const { Hono } = await import('hono');
	const { createContext, getDb } = await import('../src/middleware/context.js');
	let captured: Database | undefined;
	const probe = new Hono<{ Bindings: Bindings }>();
	probe.use('*', createContext);
	probe.get('/probe', (c) => {
		captured = getDb(c);
		return c.text('ok');
	});
	await probe.request('/probe', {}, { ENVIRONMENT: 'development' });
	if (!captured) {
		throw new Error('Failed to obtain in-memory database');
	}
	// Ensure main app is referenced so caller order is explicit
	void app;
	return captured;
}

describe('Phase C1b: service webhook delivery on writes', () => {
	const app = createApp();
	let db: Database;

	const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

	const call = (
		method: string,
		path: string,
		body?: unknown,
		envOverrides: Partial<Bindings> = {},
	) =>
		app.request(
			path,
			{
				method,
				headers: { 'Content-Type': 'application/json' },
				body: body === undefined ? undefined : JSON.stringify(body),
			},
			{
				ENVIRONMENT: 'development',
				WEBHOOK_LOOKUP: publicLookup,
				...envOverrides,
			},
		);

	beforeEach(async () => {
		await resetDatabase();
		db = await getMemoryDbForApp(app);
	});

	afterEach(async () => {
		await resetDatabase();
	});

	it('delivers to a webhook registered for a descendant (non-prefix id) and never to a sibling', async () => {
		// Build tree with intentionally non-prefix IDs so id-prefix matching would fail:
		//   foundation -> division-alpha -> aurora-web
		//              -> division-beta  -> borealis-web
		for (const node of [
			{ name: 'foundation', type: 'root' },
			{ name: 'division-alpha', type: 'product', parentId: 'foundation' },
			{ name: 'aurora-web', type: 'theme', parentId: 'division-alpha' },
			{ name: 'division-beta', type: 'product', parentId: 'foundation' },
			{ name: 'borealis-web', type: 'theme', parentId: 'division-beta' },
		]) {
			const res = await call('POST', '/api/v1/nodes', node);
			expect(res.status).toBe(201);
		}

		// Seed initial token before registering webhooks
		const addRes = await call('POST', '/api/v1/nodes/foundation/tokens', {
			token: 'color.brand',
			value: '#111111',
		});
		expect(addRes.status).toBe(201);

		await db.createWebhook(
			makeWebhook({
				id: 'wh_aurora',
				url: 'https://aurora.example.com/hook',
				events: ['token.updated', 'token.added', 'token.removed'],
				nodeFilter: 'aurora-web',
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_beta',
				url: 'https://beta.example.com/hook',
				events: ['token.updated', 'token.added', 'token.removed'],
				nodeFilter: 'division-beta',
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_borealis',
				url: 'https://borealis.example.com/hook',
				events: ['token.updated', 'token.added', 'token.removed'],
				nodeFilter: 'borealis-web',
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_foundation',
				url: 'https://foundation.example.com/hook',
				events: ['token.updated'],
				nodeFilter: 'foundation',
			}),
		);

		const delivered: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
		const mockTransport = vi.fn(async (req: PinnedWebhookTransportRequest) => {
			expect(req.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
			delivered.push({
				url: req.url.toString(),
				headers: req.headers,
				body: req.body,
			});
			return { status: 200, redirected: false };
		});

		// 1. Change on `division-alpha`: hits descendant `aurora-web`, misses siblings `division-beta`/`borealis-web` and ancestor `foundation`
		const overrideRes = await call(
			'PUT',
			'/api/v1/nodes/division-alpha/tokens/color.brand',
			{ value: '#222222' },
			{ WEBHOOK_TRANSPORT: mockTransport },
		);
		expect(overrideRes.status).toBe(200);

		expect(delivered.map((d) => d.url)).toEqual(['https://aurora.example.com/hook']);

		// Verify HMAC-SHA256 signature and payload contents
		const first = delivered[0];
		expect(first.headers['X-Violet-Event']).toBe('token.updated');
		expect(first.headers['X-Violet-Delivery']).toMatch(/^del_/);
		const verified = verify({
			secret: 'secret-wh_aurora',
			payload: first.body,
			signature: first.headers[SIGNATURE_HEADER] ?? '',
		});
		expect(verified.valid).toBe(true);

		const parsed = JSON.parse(first.body);
		expect(parsed.type).toBe('token.updated');
		expect(parsed.data).toMatchObject({
			nodeId: 'division-alpha',
			tokenId: 'color.brand',
			oldValue: '#111111',
			newValue: '#222222',
		});
		// Scoped to wh_aurora's own branch (`aurora-web`), never exposing outside nodes
		expect(parsed.affectedNodes).toEqual(['aurora-web']);

		// Verify delivery persisted in `webhook_deliveries`
		const auroraDeliveries = await db.listDeliveries({ webhookId: 'wh_aurora' });
		expect(auroraDeliveries).toHaveLength(1);
		expect(auroraDeliveries[0]).toMatchObject({
			webhookId: 'wh_aurora',
			eventType: 'token.updated',
			status: 200,
			attempts: 1,
		});
		expect(auroraDeliveries[0]?.deliveredAt).toBeTruthy();
		expect(auroraDeliveries[0]?.nextRetryAt).toBeUndefined();
		expect(await db.listDeliveries({ webhookId: 'wh_beta' })).toHaveLength(0);
		expect(await db.listDeliveries({ webhookId: 'wh_borealis' })).toHaveLength(0);
		expect(await db.listDeliveries({ webhookId: 'wh_foundation' })).toHaveLength(0);

		// 2. Change on `foundation`: reaches every descendant (`aurora-web`, `division-beta`, `borealis-web`, `foundation`)
		delivered.length = 0;
		const rootOverride = await call(
			'PUT',
			'/api/v1/nodes/foundation/tokens/color.brand',
			{ value: '#333333' },
			{ WEBHOOK_TRANSPORT: mockTransport },
		);
		expect(rootOverride.status).toBe(200);
		expect(delivered.map((d) => d.url).sort()).toEqual([
			'https://aurora.example.com/hook',
			'https://beta.example.com/hook',
			'https://borealis.example.com/hook',
			'https://foundation.example.com/hook',
		]);
	});

	it('scopes affectedNodes to each filtered webhook branch without leaking sibling ids', async () => {
		for (const node of [
			{ name: 'foundation', type: 'root' },
			{ name: 'division-alpha', type: 'product', parentId: 'foundation' },
			{ name: 'aurora-web', type: 'theme', parentId: 'division-alpha' },
			{ name: 'division-beta', type: 'product', parentId: 'foundation' },
			{ name: 'borealis-web', type: 'theme', parentId: 'division-beta' },
		]) {
			expect((await call('POST', '/api/v1/nodes', node)).status).toBe(201);
		}
		expect(
			(
				await call('POST', '/api/v1/nodes/foundation/tokens', {
					token: 'color.brand',
					value: '#111111',
				})
			).status,
		).toBe(201);

		await db.createWebhook(
			makeWebhook({
				id: 'wh_aurora',
				url: 'https://aurora.example.com/hook',
				events: ['token.updated'],
				nodeFilter: 'aurora-web',
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_beta',
				url: 'https://beta.example.com/hook',
				events: ['token.updated'],
				nodeFilter: 'division-beta',
			}),
		);

		const delivered: Array<{ url: string; body: string }> = [];
		const mockTransport = vi.fn(async (req: PinnedWebhookTransportRequest) => {
			delivered.push({ url: req.url.toString(), body: req.body });
			return { status: 200, redirected: false };
		});

		const res = await call(
			'PUT',
			'/api/v1/nodes/foundation/tokens/color.brand',
			{ value: '#333333' },
			{ WEBHOOK_TRANSPORT: mockTransport },
		);
		expect(res.status).toBe(200);

		const auroraEvent = JSON.parse(
			delivered.find((d) => d.url === 'https://aurora.example.com/hook')?.body ?? '{}',
		);
		expect(auroraEvent.affectedNodes).toEqual(['aurora-web']);

		const betaEvent = JSON.parse(
			delivered.find((d) => d.url === 'https://beta.example.com/hook')?.body ?? '{}',
		);
		expect(betaEvent.affectedNodes).toEqual(['borealis-web', 'division-beta']);
	});

	it('follows transitive includes and copy edges (matching changes.impact)', async () => {
		for (const node of [
			{ name: 'palette', type: 'shared' },
			{ name: 'includer', type: 'product', includes: ['palette'] },
			{ name: 'includer-dark', type: 'theme', parentId: 'includer' },
			{ name: 'copier', type: 'product' },
			{ name: 'unrelated', type: 'product' },
		]) {
			const res = await call('POST', '/api/v1/nodes', node);
			expect(res.status).toBe(201);
		}

		await call('POST', '/api/v1/nodes/palette/tokens', {
			token: 'color.accent',
			value: '#0055ff',
		});
		const copyRes = await call('POST', '/api/v1/tokens/copy', {
			nodeId: 'copier',
			token: 'color.accent',
			fromNodeId: 'palette',
		});
		expect(copyRes.status).toBe(201);

		await db.createWebhook(
			makeWebhook({
				id: 'wh_includer_dark',
				url: 'https://includer-dark.example.com/hook',
				events: ['token.updated'],
				nodeFilter: 'includer-dark',
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_copier',
				url: 'https://copier.example.com/hook',
				events: ['token.updated'],
				nodeFilter: 'copier',
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_unrelated',
				url: 'https://unrelated.example.com/hook',
				events: ['token.updated'],
				nodeFilter: 'unrelated',
			}),
		);

		const urls: string[] = [];
		const mockTransport = vi.fn(async (req: PinnedWebhookTransportRequest) => {
			urls.push(req.url.toString());
			return { status: 204, redirected: false };
		});

		const res = await call(
			'PUT',
			'/api/v1/nodes/palette/tokens/color.accent',
			{ value: '#0077ff' },
			{ WEBHOOK_TRANSPORT: mockTransport },
		);
		expect(res.status).toBe(200);
		expect(urls.sort()).toEqual([
			'https://copier.example.com/hook',
			'https://includer-dark.example.com/hook',
		]);
	});

	it('delivers node.deleted to webhooks registered for descendants captured before delete', async () => {
		for (const node of [
			{ name: 'root', type: 'root' },
			{ name: 'branch-a', type: 'product', parentId: 'root' },
			{ name: 'leaf-a', type: 'theme', parentId: 'branch-a' },
			{ name: 'branch-b', type: 'product', parentId: 'root' },
		]) {
			expect((await call('POST', '/api/v1/nodes', node)).status).toBe(201);
		}

		await db.createWebhook(
			makeWebhook({
				id: 'wh_leaf',
				url: 'https://leaf.example.com/hook',
				events: ['node.deleted'],
				nodeFilter: 'leaf-a',
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_sibling',
				url: 'https://sibling.example.com/hook',
				events: ['node.deleted'],
				nodeFilter: 'branch-b',
			}),
		);

		const urls: string[] = [];
		const mockTransport = vi.fn(async (req: PinnedWebhookTransportRequest) => {
			urls.push(req.url.toString());
			return { status: 200, redirected: false };
		});

		const delRes = await call('DELETE', '/api/v1/nodes/branch-a?force=true', undefined, {
			WEBHOOK_TRANSPORT: mockTransport,
		});
		expect(delRes.status).toBe(200);
		expect(urls).toEqual(['https://leaf.example.com/hook']);
	});

	it('dispatches on node.update, token.subtract, token.reset, and skips inactive or unsubscribed webhooks', async () => {
		for (const node of [
			{ name: 'base', type: 'root' },
			{ name: 'child', type: 'theme', parentId: 'base' },
		]) {
			expect((await call('POST', '/api/v1/nodes', node)).status).toBe(201);
		}
		expect(
			(
				await call('POST', '/api/v1/nodes/base/tokens', {
					token: 'color.bg',
					value: '#ffffff',
				})
			).status,
		).toBe(201);
		expect(
			(
				await call('PUT', '/api/v1/nodes/child/tokens/color.bg', {
					value: '#000000',
				})
			).status,
		).toBe(200);

		await db.createWebhook(
			makeWebhook({
				id: 'wh_global',
				url: 'https://global.example.com/hook',
				events: ['node.updated', 'token.updated', 'token.removed'],
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_inactive',
				url: 'https://inactive.example.com/hook',
				events: ['node.updated', 'token.updated', 'token.removed'],
				active: false,
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_other_event',
				url: 'https://other.example.com/hook',
				events: ['node.created'],
			}),
		);

		const events: string[] = [];
		const mockTransport = vi.fn(async (req: PinnedWebhookTransportRequest) => {
			events.push(req.headers['X-Violet-Event'] ?? '');
			return { status: 200, redirected: false };
		});

		// No-op update should NOT dispatch
		expect(
			(
				await call(
					'PATCH',
					'/api/v1/nodes/base',
					{ status: 'active' },
					{ WEBHOOK_TRANSPORT: mockTransport },
				)
			).status,
		).toBe(200);
		expect(events).toEqual([]);

		// Real update dispatches node.updated
		expect(
			(
				await call(
					'PATCH',
					'/api/v1/nodes/base',
					{ status: 'deprecated' },
					{ WEBHOOK_TRANSPORT: mockTransport },
				)
			).status,
		).toBe(200);

		// Reset dispatches token.updated
		expect(
			(
				await call(
					'POST',
					'/api/v1/tokens/reset',
					{ nodeId: 'child', token: 'color.bg' },
					{ WEBHOOK_TRANSPORT: mockTransport },
				)
			).status,
		).toBe(200);

		// Subtract dispatches token.removed
		expect(
			(
				await call('DELETE', '/api/v1/nodes/child/tokens/color.bg', undefined, {
					WEBHOOK_TRANSPORT: mockTransport,
				})
			).status,
		).toBe(200);

		expect(events).toEqual(['node.updated', 'token.updated', 'token.removed']);
		expect(await db.listDeliveries({ webhookId: 'wh_inactive' })).toHaveLength(0);
		expect(await db.listDeliveries({ webhookId: 'wh_other_event' })).toHaveLength(0);
	});

	it('records failed HTTP, redirect, and SSRF-blocked deliveries without failing the write', async () => {
		expect((await call('POST', '/api/v1/nodes', { name: 'base', type: 'root' })).status).toBe(201);

		await db.createWebhook(
			makeWebhook({
				id: 'wh_500',
				url: 'https://fail.example.com/hook',
				events: ['token.added'],
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_redirect',
				url: 'https://redir.example.com/hook',
				events: ['token.added'],
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_ssrf',
				url: 'https://internal.example.com/hook',
				events: ['token.added'],
			}),
		);

		const mockTransport = vi.fn(async (req: PinnedWebhookTransportRequest) => {
			expect(req.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
			if (req.url.hostname === 'fail.example.com') {
				return { status: 500, redirected: false };
			}
			return { status: 302, redirected: true };
		});

		const lookup = async (host: string) =>
			host === 'internal.example.com'
				? [{ address: '10.0.0.5', family: 4 }]
				: [{ address: '93.184.216.34', family: 4 }];

		const res = await call(
			'POST',
			'/api/v1/nodes/base/tokens',
			{ token: 'color.primary', value: '#123456' },
			{ WEBHOOK_TRANSPORT: mockTransport, WEBHOOK_LOOKUP: lookup },
		);
		// Write still succeeds despite all three deliveries failing
		expect(res.status).toBe(201);

		// SSRF target was never passed to transport
		expect(mockTransport).toHaveBeenCalledTimes(2);

		const failDel = (await db.listDeliveries({ webhookId: 'wh_500' }))[0];
		expect(failDel).toMatchObject({ status: 500, attempts: 1, response: 'HTTP 500' });
		expect(failDel?.response).not.toContain('sensitive');
		expect(failDel?.nextRetryAt).toBeUndefined();

		const redirDel = (await db.listDeliveries({ webhookId: 'wh_redirect' }))[0];
		expect(redirDel).toMatchObject({ status: 302, attempts: 1 });
		expect(redirDel?.response).toContain('Redirect not followed');

		const ssrfDel = (await db.listDeliveries({ webhookId: 'wh_ssrf' }))[0];
		expect(ssrfDel).toMatchObject({ status: null, attempts: 1 });
		expect(ssrfDel?.response).toContain('Blocked:');
	});

	it('blocks loopback and plain HTTP webhook targets in production unless private targets are opted in', async () => {
		expect((await call('POST', '/api/v1/nodes', { name: 'base', type: 'root' })).status).toBe(201);

		await db.createWebhook(
			makeWebhook({
				id: 'wh_loopback_http',
				url: 'http://127.0.0.1:9999/hook',
				events: ['token.added'],
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_loopback_https',
				url: 'https://localhost:9999/hook',
				events: ['token.added'],
			}),
		);
		await db.createWebhook(
			makeWebhook({
				id: 'wh_loopback_v6',
				url: 'http://[::1]:9999/hook',
				events: ['token.added'],
			}),
		);

		const mockTransport = vi.fn(async () => ({ status: 200, redirected: false }));
		const prodEnv: Bindings = {
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			API_KEYS: {
				async getByToken(token: string) {
					if (token !== 'prod-key') return null;
					return {
						id: 'prod-key',
						name: 'Prod Key',
						createdAt: new Date().toISOString(),
						scopes: ['*'],
					};
				},
			},
			WEBHOOK_TRANSPORT: mockTransport,
			WEBHOOK_LOOKUP: publicLookup,
		};

		const res = await app.request(
			'/api/v1/nodes/base/tokens',
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-API-Key': 'prod-key',
				},
				body: JSON.stringify({ token: 'color.safe', value: '#abcdef' }),
			},
			prodEnv,
		);
		expect(res.status).toBe(201);
		expect(mockTransport).not.toHaveBeenCalled();

		for (const id of ['wh_loopback_http', 'wh_loopback_https', 'wh_loopback_v6']) {
			const delivery = (await db.listDeliveries({ webhookId: id }))[0];
			expect(delivery).toMatchObject({ status: null, attempts: 1 });
			expect(delivery?.response).toContain('Blocked:');
		}
	});

	it('enforces the overall dispatch deadline so slow receivers do not stall committed writes', async () => {
		expect((await call('POST', '/api/v1/nodes', { name: 'base', type: 'root' })).status).toBe(201);

		for (let i = 0; i < 6; i++) {
			await db.createWebhook(
				makeWebhook({
					id: `wh_slow_${i}`,
					url: `https://slow-${i}.example.com/hook`,
					events: ['token.added'],
				}),
			);
		}

		const mockTransport = vi.fn(
			(req: PinnedWebhookTransportRequest) =>
				new Promise<{ status: number; redirected: boolean }>((_resolve, reject) => {
					req.signal?.addEventListener('abort', () => {
						const err = new Error('aborted');
						err.name = 'AbortError';
						reject(err);
					});
				}),
		);

		const start = Date.now();
		const res = await call(
			'POST',
			'/api/v1/nodes/base/tokens',
			{ token: 'color.deadline', value: '#112233' },
			{
				WEBHOOK_TRANSPORT: mockTransport,
				WEBHOOK_TIMEOUT_MS: 5_000,
				WEBHOOK_DISPATCH_DEADLINE_MS: 60,
			},
		);
		const elapsed = Date.now() - start;

		expect(res.status).toBe(201);
		expect(elapsed).toBeLessThan(1_000);

		const deliveries = await db.listDeliveries({});
		expect(deliveries).toHaveLength(6);
		expect(
			deliveries.every(
				(d) => d.response === 'Request timed out' || d.response === 'Dispatch deadline exceeded',
			),
		).toBe(true);
	});

	it('delivers a real signed HTTP POST to a local loopback receiver over the pinned HTTP transport', async () => {
		const received: Array<{
			event: string | undefined;
			delivery: string | undefined;
			signature: string | undefined;
			body: string;
		}> = [];

		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on('data', (chunk: Buffer) => chunks.push(chunk));
			req.on('end', () => {
				received.push({
					event: req.headers['x-violet-event'] as string | undefined,
					delivery: req.headers['x-violet-delivery'] as string | undefined,
					signature: req.headers[SIGNATURE_HEADER.toLowerCase()] as string | undefined,
					body: Buffer.concat(chunks).toString('utf8'),
				});
				res.writeHead(200);
				res.end('ok');
			});
		});

		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
		const port = (server.address() as AddressInfo).port;

		try {
			for (const node of [
				{ name: 'base', type: 'root' },
				{ name: 'client-web', type: 'theme', parentId: 'base' },
			]) {
				expect((await call('POST', '/api/v1/nodes', node)).status).toBe(201);
			}

			await db.createWebhook(
				makeWebhook({
					id: 'wh_live',
					url: `http://127.0.0.1:${port}/violet-hook`,
					secret: 'live-test-secret',
					events: ['token.added'],
					nodeFilter: 'client-web',
				}),
			);

			// Real pinned HTTP transport (no WEBHOOK_TRANSPORT override)
			const res = await app.request(
				'/api/v1/nodes/base/tokens',
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ token: 'color.link', value: '#0066cc' }),
				},
				{ ENVIRONMENT: 'development' },
			);
			expect(res.status).toBe(201);

			expect(received).toHaveLength(1);
			expect(received[0]?.event).toBe('token.added');
			expect(received[0]?.delivery).toMatch(/^del_/);
			expect(
				verify({
					secret: 'live-test-secret',
					payload: received[0]?.body ?? '',
					signature: received[0]?.signature ?? '',
				}).valid,
			).toBe(true);

			const deliveries = await db.listDeliveries({ webhookId: 'wh_live' });
			expect(deliveries).toHaveLength(1);
			expect(deliveries[0]?.status).toBe(200);
			expect(deliveries[0]?.deliveredAt).toBeTruthy();
		} finally {
			await new Promise<void>((resolve, reject) =>
				server.close((err) => (err ? reject(err) : resolve())),
			);
		}
	});

	it('pins validated DNS addresses on outbound delivery so TOCTOU rebinding cannot reach an internal host (#3798)', async () => {
		expect((await call('POST', '/api/v1/nodes', { name: 'base', type: 'root' })).status).toBe(201);

		let internalConnections = 0;
		const internalServer = net.createServer((socket) => {
			internalConnections++;
			socket.destroy();
		});
		await new Promise<void>((resolve) => internalServer.listen(0, '127.0.0.1', () => resolve()));
		const port = (internalServer.address() as AddressInfo).port;

		const dialedIps: string[] = [];
		const originalConnect = net.Socket.prototype.connect;
		vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (
			this: net.Socket,
			...args: unknown[]
		) {
			this.on('lookup', (_err, address) => {
				if (typeof address === 'string') {
					dialedIps.push(address);
				}
				if (address === '198.51.100.42') {
					this.destroy(
						Object.assign(new Error('connect ECONNREFUSED 198.51.100.42'), {
							code: 'ECONNREFUSED',
						}),
					);
				}
			});
			return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
		});

		const fetchSpy = vi.spyOn(globalThis, 'fetch');
		let lookupCalls = 0;
		const rebindingLookup = vi.fn(async () => {
			lookupCalls++;
			return lookupCalls === 1
				? [{ address: '198.51.100.42', family: 4 }]
				: [{ address: '127.0.0.1', family: 4 }];
		});

		await db.createWebhook(
			makeWebhook({
				id: 'wh_rebind',
				url: `https://rebind.example.test:${port}/hook`,
				events: ['token.added'],
			}),
		);

		try {
			const res = await app.request(
				'/api/v1/nodes/base/tokens',
				{
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'X-API-Key': 'prod-key',
					},
					body: JSON.stringify({ token: 'color.pinned', value: '#335577' }),
				},
				{
					ENVIRONMENT: 'production',
					USE_MEMORY_DATABASE: true,
					API_KEYS: {
						async getByToken(token: string) {
							return token === 'prod-key'
								? {
										id: 'prod-key',
										name: 'Prod Key',
										createdAt: new Date().toISOString(),
										scopes: ['*'],
									}
								: null;
						},
					},
					WEBHOOK_LOOKUP: rebindingLookup,
					WEBHOOK_TIMEOUT_MS: 2_000,
				},
			);
			expect(res.status).toBe(201);

			expect(rebindingLookup).toHaveBeenCalledTimes(1);
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(dialedIps).toEqual(['198.51.100.42']);
			expect(internalConnections).toBe(0);

			const deliveries = await db.listDeliveries({ webhookId: 'wh_rebind' });
			expect(deliveries).toHaveLength(1);
			expect(deliveries[0]).toMatchObject({
				status: null,
				attempts: 1,
				response: 'Network error (ECONNREFUSED)',
			});
			expect(deliveries[0]?.response).not.toContain('198.51.100.42');
		} finally {
			vi.restoreAllMocks();
			await new Promise<void>((resolve, reject) =>
				internalServer.close((err) => (err ? reject(err) : resolve())),
			);
		}
	});

	it('redacts sibling branch payload when a cross-branch copy triggers a branch-filtered webhook', async () => {
		const { createMemoryKeyStore, generateKeyToken, hashKeyToken } = await import(
			'@lushly-dev/violet-afd/worker'
		);
		const { getDb } = await import('../src/middleware/context.js');
		const keys = createMemoryKeyStore();
		const now = new Date().toISOString();
		const root = generateKeyToken();
		await keys.insert(
			{ id: 'root', name: 'Root', scopes: ['*'], node: null, origins: [], createdAt: now },
			await hashKeyToken(root),
		);

		const delivered: Array<{ url: string; body: Record<string, unknown> }> = [];
		const app = createApp();
		const env = {
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			KEY_STORE: keys,
			WEBHOOK_LOOKUP: async () => [{ address: '93.184.216.34', family: 4 }],
			WEBHOOK_TRANSPORT: async (req: PinnedWebhookTransportRequest) => {
				delivered.push({
					url: req.url.toString(),
					body: JSON.parse(req.body) as Record<string, unknown>,
				});
				return { status: 200, redirected: false };
			},
		};
		const req = async (method: string, path: string, body?: unknown) =>
			app.request(
				path,
				{
					method,
					headers: {
						'X-API-Key': root,
						...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
					},
					...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				},
				env,
			);

		for (const node of [
			{ name: 'base', type: 'shared' },
			{ name: 'client-a', type: 'custom', parentId: 'base' },
			{ name: 'client-b', type: 'custom', parentId: 'base' },
		]) {
			expect((await req('POST', '/api/v1/nodes', node)).status).toBe(201);
		}
		expect(
			(
				await req('POST', '/api/v1/nodes/client-b/tokens', {
					token: 'color.canary.source',
					value: '#dead00',
				})
			).status,
		).toBe(201);
		expect(
			(
				await req('POST', '/api/v1/tokens/copy', {
					nodeId: 'client-a',
					token: 'color.canary.source',
					fromNodeId: 'client-b',
					asTokenId: 'color.a.borrowed',
				})
			).status,
		).toBe(201);

		const probe = createApp();
		let dbRef: ReturnType<typeof getDb> | undefined;
		probe.get('/__db', (c) => {
			dbRef = getDb(c);
			return c.json({ ok: true });
		});
		await probe.request('/__db', {}, env);
		await dbRef?.createWebhook({
			id: 'wh_client_a',
			url: 'https://client-a.example/hook',
			secret: 'whsec_test_secret_1234567890',
			events: ['token.updated'],
			nodeFilter: 'client-a',
			active: true,
			createdAt: now,
			updatedAt: now,
		});

		expect(
			(
				await req('PUT', '/api/v1/nodes/client-b/tokens/color.canary.source', {
					value: '#beef00',
				})
			).status,
		).toBe(200);

		expect(delivered).toHaveLength(1);
		const payload = delivered[0]?.body;
		expect(payload?.affectedNodes).toEqual(['client-a']);
		expect(payload?.data).toEqual({ nodeId: 'client-a', sourceOutsideScope: true });
		const serialized = JSON.stringify(payload);
		expect(serialized).not.toContain('client-b');
		expect(serialized).not.toContain('color.canary.source');
		expect(serialized).not.toContain('#beef00');
	});

	it('withholds an old value whose reference another branch wrote from a branch-filtered webhook (#3929)', async () => {
		const { createMemoryKeyStore, generateKeyToken, hashKeyToken } = await import(
			'@lushly-dev/violet-afd/worker'
		);
		const { getDb } = await import('../src/middleware/context.js');
		const keys = createMemoryKeyStore();
		const now = new Date().toISOString();
		const root = generateKeyToken();
		await keys.insert(
			{ id: 'root', name: 'Root', scopes: ['*'], node: null, origins: [], createdAt: now },
			await hashKeyToken(root),
		);

		const delivered: Array<{ url: string; body: Record<string, unknown> }> = [];
		const app = createApp();
		const env = {
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			KEY_STORE: keys,
			WEBHOOK_LOOKUP: async () => [{ address: '93.184.216.34', family: 4 }],
			WEBHOOK_TRANSPORT: async (req: PinnedWebhookTransportRequest) => {
				delivered.push({
					url: req.url.toString(),
					body: JSON.parse(req.body) as Record<string, unknown>,
				});
				return { status: 200, redirected: false };
			},
		};
		const req = async (method: string, path: string, body?: unknown) =>
			app.request(
				path,
				{
					method,
					headers: {
						'X-API-Key': root,
						...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
					},
					...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				},
				env,
			);

		for (const node of [
			{ name: 'base', type: 'shared' },
			{ name: 'client-a', type: 'custom', parentId: 'base' },
			{ name: 'client-b', type: 'custom', parentId: 'base' },
			{ name: 'client-b-web', type: 'product', parentId: 'client-b' },
		]) {
			expect((await req('POST', '/api/v1/nodes', node)).status).toBe(201);
		}
		// client-b's alias names a token that exists only in client-b-web, so it does not resolve
		// in client-a, where a root key copies it
		expect(
			(
				await req('POST', '/api/v1/nodes/client-b-web/tokens', {
					token: 'color.b.web-secret',
					value: '#dead00',
				})
			).status,
		).toBe(201);
		expect(
			(
				await req('POST', '/api/v1/nodes/client-b/tokens', {
					token: 'color.b.points',
					value: '{color.b.web-secret}',
				})
			).status,
		).toBe(201);
		expect(
			(
				await req('POST', '/api/v1/tokens/copy', {
					nodeId: 'client-a',
					token: 'color.b.points',
					fromNodeId: 'client-b',
					asTokenId: 'color.a.points',
				})
			).status,
		).toBe(201);

		const probe = createApp();
		let dbRef: ReturnType<typeof getDb> | undefined;
		probe.get('/__db', (c) => {
			dbRef = getDb(c);
			return c.json({ ok: true });
		});
		await probe.request('/__db', {}, env);
		for (const [id, nodeFilter] of [
			['wh_client_a', 'client-a'],
			['wh_all', undefined],
		] as const) {
			await dbRef?.createWebhook({
				id,
				url: `https://${id.replace('_', '-')}.example/hook`,
				secret: 'whsec_test_secret_1234567890',
				events: ['token.updated'],
				...(nodeFilter ? { nodeFilter } : {}),
				active: true,
				createdAt: now,
				updatedAt: now,
			});
		}

		expect(
			(
				await req('PUT', '/api/v1/nodes/client-a/tokens/color.a.points', {
					value: '#beef00',
				})
			).status,
		).toBe(200);

		expect(delivered).toHaveLength(2);
		const scoped = delivered.find((d) => d.url.includes('wh-client'))?.body;
		expect(scoped?.data).toMatchObject({
			nodeId: 'client-a',
			tokenId: 'color.a.points',
			oldValue: { unresolvedReference: true },
			newValue: '#beef00',
		});
		expect(JSON.stringify(scoped)).not.toContain('color.b.web-secret');
		// A webhook on the whole tree reads the old value as it was
		const whole = delivered.find((d) => d.url.includes('wh-all'))?.body;
		expect(JSON.stringify(whole)).toContain('color.b.web-secret');
	});

	it('redacts cross-branch fromNode/includes/replacedBy in webhook payloads when originNodeId is in branch', async () => {
		const { createMemoryKeyStore, generateKeyToken, hashKeyToken } = await import(
			'@lushly-dev/violet-afd/worker'
		);
		const { getDb } = await import('../src/middleware/context.js');
		const keys = createMemoryKeyStore();
		const now = new Date().toISOString();
		const root = generateKeyToken();
		await keys.insert(
			{ id: 'root', name: 'Root', scopes: ['*'], node: null, origins: [], createdAt: now },
			await hashKeyToken(root),
		);

		const delivered: Array<{ url: string; body: Record<string, unknown> }> = [];
		const app = createApp();
		const env = {
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			KEY_STORE: keys,
			WEBHOOK_LOOKUP: async () => [{ address: '93.184.216.34', family: 4 }],
			WEBHOOK_TRANSPORT: async (req: PinnedWebhookTransportRequest) => {
				delivered.push({
					url: req.url.toString(),
					body: JSON.parse(req.body) as Record<string, unknown>,
				});
				return { status: 200, redirected: false };
			},
		};
		const req = async (method: string, path: string, body?: unknown) =>
			app.request(
				path,
				{
					method,
					headers: {
						'X-API-Key': root,
						...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
					},
					...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				},
				env,
			);

		for (const node of [
			{ name: 'base', type: 'shared' },
			{ name: 'client-a', type: 'custom', parentId: 'base' },
			{ name: 'client-b', type: 'custom', parentId: 'base' },
		]) {
			expect((await req('POST', '/api/v1/nodes', node)).status).toBe(201);
		}
		expect(
			(
				await req('POST', '/api/v1/nodes/client-b/tokens', {
					token: 'color.canary.source',
					value: '#dead00',
				})
			).status,
		).toBe(201);

		const probe = createApp();
		let dbRef: ReturnType<typeof getDb> | undefined;
		probe.get('/__db', (c) => {
			dbRef = getDb(c);
			return c.json({ ok: true });
		});
		await probe.request('/__db', {}, env);
		await dbRef?.createWebhook({
			id: 'wh_client_a_inbranch',
			url: 'https://client-a.example/inbranch',
			secret: 'whsec_test_secret_1234567890',
			events: ['token.added', 'node.updated'],
			nodeFilter: 'client-a',
			active: true,
			createdAt: now,
			updatedAt: now,
		});

		// (a) Root copies from client-b into client-a (originNodeId === 'client-a', in branch)
		expect(
			(
				await req('POST', '/api/v1/tokens/copy', {
					nodeId: 'client-a',
					token: 'color.canary.source',
					fromNodeId: 'client-b',
					asTokenId: 'color.a.borrowed',
				})
			).status,
		).toBe(201);

		// (b) Root updates client-a with cross-branch includes and replacedBy pointing to client-b
		expect(
			(
				await req('PATCH', '/api/v1/nodes/client-a', {
					includes: ['client-b'],
					replacedBy: 'client-b',
				})
			).status,
		).toBe(200);

		expect(delivered).toHaveLength(2);
		const serialized = JSON.stringify(delivered);
		expect(serialized).not.toContain('client-b');
		expect(serialized).not.toContain('color.canary.source');
		expect(
			(delivered[0]?.body.data as { value?: { outsideScope?: boolean } })?.value?.outsideScope,
		).toBe(true);
	});
});
