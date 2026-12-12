/**
 * HTTP surface tests for Hosted Violet Phase E2 (#3633): protected nodes, `changes:approve`,
 * proposals via `POST /api/v1/command` and `PATCH /api/v1/nodes/:id`, HTTP status mapping
 * (403 FORBIDDEN, 409 CONFLICT, 400 OPERATION_NOT_ALLOWED), and webhook delivery on apply only.
 */

import { generateKeyToken } from '@lushly-dev/violet-afd/worker';
import type { Webhook } from '@lushly-dev/violet-core/types';
import type { PinnedWebhookTransportRequest } from '@lushly-dev/violet-core/webhooks';
import type { Database } from '@lushly-dev/violet-core/worker';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { initializeApiCore } from '../src/core.js';
import { resetDatabase } from '../src/middleware/context.js';
import type { ApiKeyData, ApiKeyStore, Bindings } from '../src/types.js';

beforeAll(() => {
	initializeApiCore();
});

const TOKENS = {
	root: generateKeyToken(),
	author: generateKeyToken(),
	approver: generateKeyToken(),
	reader: generateKeyToken(),
	clientAAuthor: generateKeyToken(),
	clientAApprover: generateKeyToken(),
};

const KEY_DATA: Record<string, Omit<ApiKeyData, 'name' | 'createdAt'>> = {
	[TOKENS.root]: { id: 'root', scopes: ['*'], rateLimit: 10_000 },
	[TOKENS.author]: { id: 'author-agent', scopes: ['read', 'write'], rateLimit: 10_000 },
	[TOKENS.approver]: { id: 'design-lead', scopes: ['read', 'changes:approve'], rateLimit: 10_000 },
	[TOKENS.reader]: { id: 'reader', scopes: ['read'], rateLimit: 10_000 },
	[TOKENS.clientAAuthor]: {
		id: 'client-a-author',
		node: 'client-a',
		scopes: ['read', 'write'],
		rateLimit: 10_000,
	},
	[TOKENS.clientAApprover]: {
		id: 'client-a-approver',
		node: 'client-a',
		scopes: ['read', 'changes:approve'],
		rateLimit: 10_000,
	},
};

const KEYS: ApiKeyStore = {
	async getByToken(token) {
		const key = KEY_DATA[token];
		return key ? { name: key.id, createdAt: '2026-12-12T00:00:00.000Z', ...key } : null;
	},
};

const app = createApp();
let delivered: Array<{ event: string; url: string; body: Record<string, unknown> }> = [];

const transportMock = vi.fn(async (req: PinnedWebhookTransportRequest) => {
	delivered.push({
		event: req.headers['X-Violet-Event'] ?? '',
		url: req.url.toString(),
		body: JSON.parse(req.body),
	});
	return { status: 200, redirected: false };
});

const ENV: Bindings = {
	ENVIRONMENT: 'production',
	USE_MEMORY_DATABASE: true,
	API_KEYS: KEYS,
	WEBHOOK_TRANSPORT: transportMock,
	WEBHOOK_LOOKUP: async () => [{ address: '93.184.216.34', family: 4 }],
};

async function request(method: string, path: string, body: unknown, token: string) {
	const res = await app.request(
		path,
		{
			method,
			headers: { 'Content-Type': 'application/json', 'X-API-Key': token },
			body: body === undefined ? undefined : JSON.stringify(body),
		},
		ENV,
	);
	return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function cmd(command: string, input: Record<string, unknown>, token: string) {
	return request('POST', '/api/v1/command', { command, input }, token);
}

async function appDb(): Promise<Database> {
	const { Hono } = await import('hono');
	const { createContext, getDb } = await import('../src/middleware/context.js');
	let captured: Database | undefined;
	const probe = new Hono<{ Bindings: Bindings }>();
	probe.use('*', createContext);
	probe.get('/probe', (c) => {
		captured = getDb(c);
		return c.text('ok');
	});
	await probe.request('/probe', {}, ENV);
	if (!captured) throw new Error('Failed to obtain in-memory database');
	return captured;
}

describe('Hosted Violet Phase E2 over HTTP (#3633)', () => {
	beforeEach(async () => {
		await resetDatabase();
		delivered = [];
		transportMock.mockClear();
		await cmd('violet-node-create', { id: 'base', name: 'Base', type: 'shared' }, TOKENS.root);
		await cmd(
			'violet-node-create',
			{ id: 'client-a', name: 'Client A', parentId: 'base', type: 'custom' },
			TOKENS.root,
		);
		await cmd(
			'violet-token-add',
			{ nodeId: 'base', tokenId: 'color.brand', value: '#3355ff' },
			TOKENS.root,
		);
	});

	afterEach(async () => {
		await resetDatabase();
	});

	it('protects nodes via PATCH and command route, refuses direct REST writes, applies via second key and delivers webhooks only on apply', async () => {
		const db = await appDb();
		const hook: Webhook = {
			id: 'wh_client_a',
			url: 'https://client-a.example.com/hook',
			secret: 'secret-a',
			events: ['token.updated'],
			nodeFilter: 'client-a',
			active: true,
			createdAt: '2026-12-12T00:00:00.000Z',
			updatedAt: '2026-12-12T00:00:00.000Z',
		};
		await db.createWebhook(hook);

		// Approving key protects base via REST PATCH /api/v1/nodes/base (needs no nodes:write)
		const patched = await request(
			'PATCH',
			'/api/v1/nodes/base',
			{ protected: true },
			TOKENS.approver,
		);
		expect(patched.status).toBe(200);
		expect(patched.body.success).toBe(true);

		// Approving key cannot change name via REST PATCH (403 INSUFFICIENT_SCOPE)
		const patchName = await request(
			'PATCH',
			'/api/v1/nodes/base',
			{ name: 'Renamed' },
			TOKENS.approver,
		);
		expect(patchName.status).toBe(403);
		expect((patchName.body.error as { code: string }).code).toBe('INSUFFICIENT_SCOPE');

		// Author cannot directly override token on protected base via REST PUT
		const directPut = await request(
			'PUT',
			'/api/v1/nodes/base/tokens/color.brand',
			{ value: '#2244ee' },
			TOKENS.author,
		);
		expect(directPut.status).toBe(400);
		expect((directPut.body.error as { code: string }).code).toBe('OPERATION_NOT_ALLOWED');
		expect(delivered).toHaveLength(0);

		// Author opens proposal: delivers no webhook
		const created = await cmd(
			'violet-proposal-create',
			{
				node: 'base',
				reason: 'Darker brand blue',
				changes: [{ type: 'override', tokenId: 'color.brand', value: '#2244ee' }],
			},
			TOKENS.author,
		);
		expect(created.status).toBe(200);
		expect(created.body.success).toBe(true);
		const proposalId = (created.body.data as { id: string }).id;
		expect(delivered).toHaveLength(0);

		// Author cannot apply (403 INSUFFICIENT_SCOPE)
		const authorApply = await cmd('violet-proposal-apply', { id: proposalId }, TOKENS.author);
		expect(authorApply.status).toBe(403);
		expect((authorApply.body.error as { code: string }).code).toBe('INSUFFICIENT_SCOPE');

		// Approver applies: 200, tree updated, and webhook delivered to client-a
		const approved = await cmd('violet-proposal-apply', { id: proposalId }, TOKENS.approver);
		expect(approved.status).toBe(200);
		expect(approved.body.success).toBe(true);
		expect(delivered).toHaveLength(1);
		expect(delivered[0]?.event).toBe('token.updated');
		expect(delivered[0]?.body.affectedNodes).toEqual(['client-a']);
	});

	it('returns 403 FORBIDDEN on self-approval and 409 CONFLICT with zero webhooks on stale proposal', async () => {
		const db = await appDb();
		await db.createWebhook({
			id: 'wh_all',
			url: 'https://all.example.com/hook',
			secret: 'secret-all',
			events: ['token.updated'],
			active: true,
			createdAt: '2026-12-12T00:00:00.000Z',
			updatedAt: '2026-12-12T00:00:00.000Z',
		});

		// Root self-approval returns 403 FORBIDDEN
		const rootProp = await cmd(
			'violet-proposal-create',
			{
				node: 'base',
				changes: [{ type: 'override', tokenId: 'color.brand', value: '#111111' }],
			},
			TOKENS.root,
		);
		const rootPropId = (rootProp.body.data as { id: string }).id;
		const selfApply = await cmd('violet-proposal-apply', { id: rootPropId }, TOKENS.root);
		expect(selfApply.status).toBe(403);
		expect((selfApply.body.error as { code: string }).code).toBe('FORBIDDEN');

		// Make the proposal stale by changing client-a, then try applying as approver -> 409 CONFLICT
		await cmd(
			'violet-token-override',
			{ nodeId: 'client-a', tokenId: 'color.brand', value: '#abcdef' },
			TOKENS.root,
		);
		delivered = [];
		const staleApply = await cmd('violet-proposal-apply', { id: rootPropId }, TOKENS.approver);
		expect(staleApply.status).toBe(409);
		expect((staleApply.body.error as { code: string }).code).toBe('CONFLICT');
		expect(delivered).toHaveLength(0);
	});

	it('reports changes:approve (not nodes:write) when a read-only caller sends PATCH /api/v1/nodes/:id with protected (#3633)', async () => {
		const patchProt = await app.request(
			'/api/v1/nodes/base',
			{
				method: 'PATCH',
				headers: { 'X-API-Key': TOKENS.reader, 'Content-Type': 'application/json' },
				body: JSON.stringify({ protected: true }),
			},
			ENV,
		);
		expect(patchProt.status).toBe(403);
		const patchProtBody = (await patchProt.json()) as {
			error: { code: string; details?: { scopes?: string[] } };
		};
		expect(patchProtBody.error.code).toBe('INSUFFICIENT_SCOPE');
		expect(patchProtBody.error.details?.scopes).toEqual(['changes:approve']);
	});

	it('reports both nodes:write and changes:approve (not "or") when a read-only PATCH updates protected alongside another field (#3633)', async () => {
		const patchBoth = await app.request(
			'/api/v1/nodes/base',
			{
				method: 'PATCH',
				headers: { 'X-API-Key': TOKENS.reader, 'Content-Type': 'application/json' },
				body: JSON.stringify({ name: 'Renamed', protected: true }),
			},
			ENV,
		);
		expect(patchBoth.status).toBe(403);
		const body = (await patchBoth.json()) as {
			error: { code: string; message: string; details?: { scopes?: string[] } };
		};
		expect(body.error.code).toBe('INSUFFICIENT_SCOPE');
		expect(body.error.details?.scopes).toEqual(['nodes:write', 'changes:approve']);
		expect(body.error.message).toContain('nodes:write, changes:approve');
		expect(body.error.message).not.toContain('missing one of');
	});
});
