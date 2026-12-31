/**
 * Violet API route -> command input mapping and error handling tests
 */

import { registry } from '@lushly-dev/violet-afd/worker';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { initializeApiCore } from '../src/core.js';
import { resetDatabase } from '../src/middleware/context.js';

const DEV_ENV = { ENVIRONMENT: 'development' };

const PROD_ENV = {
	ENVIRONMENT: 'production',
	USE_MEMORY_DATABASE: true,
	API_KEYS: {
		async getByToken(key: string) {
			if (key !== 'test-key') return null;
			return {
				id: 'test-key',
				name: 'Test Key',
				createdAt: new Date().toISOString(),
				scopes: ['*'],
			};
		},
	},
};

beforeAll(() => {
	initializeApiCore();
});

describe('REST routes build the right command input', () => {
	const app = createApp();

	const call = (method: string, path: string, body?: unknown) =>
		app.request(
			path,
			{
				method,
				headers: { 'Content-Type': 'application/json' },
				body: body === undefined ? undefined : JSON.stringify(body),
			},
			DEV_ENV,
		);

	const json = (res: Response) => res.json();

	beforeAll(async () => {
		await resetDatabase();

		for (const node of [
			{ name: 'rt-root', type: 'root' },
			{ name: 'rt-child', type: 'product', parentId: 'rt-root' },
			{ name: 'rt-sibling', type: 'platform', parentId: 'rt-root' },
			{ name: 'rt-theme', type: 'theme', parentId: 'rt-root' },
		]) {
			const res = await call('POST', '/api/v1/nodes', node);
			expect(res.status).toBe(201);
		}

		const added = await call('POST', '/api/v1/nodes/rt-root/tokens', {
			token: 'color.primary',
			value: '#111111',
			description: 'Primary brand color',
		});
		expect(added.status).toBe(201);
	});

	it('POST /nodes/:id/tokens keeps the description', async () => {
		const res = await call('POST', '/api/v1/nodes/rt-sibling/tokens', {
			token: 'color.accent',
			value: '#ff0000',
			description: 'Accent color',
		});
		expect(res.status).toBe(201);

		const resolved = await json(await call('GET', '/api/v1/nodes/rt-root/tokens'));
		const primary = resolved.data.tokens.find((t: { id: string }) => t.id === 'color.primary');
		expect(primary.metadata?.description).toBe('Primary brand color');
	});

	it('accepts layered shadows on token POST and PUT', async () => {
		const value = [{ color: '#111111' }, { color: '#222222', inset: true }];
		const added = await call('POST', '/api/v1/nodes/rt-root/tokens', {
			token: 'shadow.card',
			value,
		});
		expect(added.status).toBe(201);
		const reversed = [...value].reverse();
		const updated = await call('PUT', '/api/v1/nodes/rt-child/tokens/shadow.card', {
			value: reversed,
		});
		expect(updated.status).toBe(200);
		expect((await json(updated)).data.newValue).toEqual(reversed);
	});

	it('GET /nodes?type= filters by type', async () => {
		const res = await call('GET', '/api/v1/nodes?type=theme');
		expect(res.status).toBe(200);
		const body = await json(res);
		const names = body.data.nodes.map((n: { name: string }) => n.name);
		expect(names).toEqual(['rt-theme']);
	});

	it('GET /nodes?parent= filters by parent', async () => {
		const body = await json(await call('GET', '/api/v1/nodes?parent=rt-root'));
		const names = body.data.nodes.map((n: { name: string }) => n.name).sort();
		expect(names).toEqual(['rt-child', 'rt-sibling', 'rt-theme']);
	});

	it('GET /nodes with an unknown view is a 400, not a 200', async () => {
		const res = await call('GET', '/api/v1/nodes?view=bogus');
		expect(res.status).toBe(400);
		const body = await json(res);
		expect(body.success).toBe(false);
		expect(body.error.code).toBe('VALIDATION_ERROR');
	});

	it('PATCH /nodes/:id updates the node', async () => {
		const res = await call('PATCH', '/api/v1/nodes/rt-theme', {
			status: 'deprecated',
			tags: ['legacy'],
		});
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.success).toBe(true);
		expect(body.data.node.status).toBe('deprecated');
		expect(body.data.changedFields).toEqual(expect.arrayContaining(['status', 'tags']));
	});

	it('PATCH /nodes/:id returns 404 for an unknown node', async () => {
		const res = await call('PATCH', '/api/v1/nodes/nope', { status: 'deprecated' });
		expect(res.status).toBe(404);
	});

	it('PUT /nodes/:id/tokens/:token overrides a token', async () => {
		const res = await call('PUT', '/api/v1/nodes/rt-child/tokens/color.primary', {
			value: '#222222',
		});
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.success).toBe(true);
		expect(body.data.tokenId).toBe('color.primary');
		expect(body.data.newValue).toBe('#222222');
	});

	it('GET /analyze/:nodeId/deviations?from= compares against the ancestor', async () => {
		const res = await call('GET', '/api/v1/analyze/rt-child/deviations?from=rt-root');
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.success).toBe(true);
		expect(JSON.stringify(body.data)).toContain('color.primary');
	});

	it('GET /tokens/:token/lineage returns the lineage chain', async () => {
		const res = await call('GET', '/api/v1/tokens/color.primary/lineage?node=rt-child');
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.success).toBe(true);
		expect(body.data.tokenId).toBe('color.primary');
		expect(body.data.currentValue).toBe('#222222');
	});

	it('GET /tokens/catalog searches tokens and maps query parameters', async () => {
		const res = await call('GET', '/api/v1/tokens/catalog?q=primary&sort=customized&limit=5');
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.success).toBe(true);
		const primary = body.data.tokens.find((t: { id: string }) => t.id === 'color.primary');
		expect(primary.definedAt).toBe('rt-root');
		expect(primary.description).toBe('Primary brand color');
		expect(body.data.tokens.every((t: { id: string }) => t.id.includes('primary'))).toBe(true);
	});

	it('GET /analyze/violations lists violations across a subtree', async () => {
		const execute = vi.spyOn(registry, 'execute');
		const res = await call('GET', '/api/v1/analyze/violations?root=rt-root&severity=error');
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.success).toBe(true);
		expect(body.data.summary).toMatchObject({ total: expect.any(Number), unresolved: [] });
		expect(execute).toHaveBeenLastCalledWith(
			'violet-analyze-violations',
			{ rootId: 'rt-root', severity: 'error' },
			expect.anything(),
		);
		execute.mockRestore();
	});

	it('GET /analyze/health reports drift, flags and owners per node', async () => {
		const execute = vi.spyOn(registry, 'execute');
		const res = await call(
			'GET',
			'/api/v1/analyze/health?root=rt-root&baseline=root&sort=drift&violations=false',
		);
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.success).toBe(true);
		expect(body.data.baseline).toBe('root');
		expect(body.data.nodes.map((node: { id: string }) => node.id)).toContain('rt-child');
		expect(body.data.summary.violations).toBeUndefined();
		expect(execute).toHaveBeenLastCalledWith(
			'violet-analyze-health',
			{ rootId: 'rt-root', baseline: 'root', sort: 'drift', includeViolations: false },
			expect.anything(),
		);
		execute.mockRestore();
	});

	it('GET /analyze/health returns 404 for an unknown baseline', async () => {
		const res = await call('GET', '/api/v1/analyze/health?baseline=nope');
		expect(res.status).toBe(404);
		expect((await json(res)).error.code).toBe('NODE_NOT_FOUND');
	});

	it('GET /analyze/trends maps the range to analyze.trends', async () => {
		const execute = vi.spyOn(registry, 'execute');
		const res = await call('GET', '/api/v1/analyze/trends?root=rt-root&since=7d&violations=false');
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.success).toBe(true);
		expect(body.data.days).toHaveLength(8);
		expect(body.data.summary.changes).toBeGreaterThan(0);
		expect(body.data.summary.violations).toBeUndefined();
		expect(execute).toHaveBeenLastCalledWith(
			'violet-analyze-trends',
			{
				rootId: 'rt-root',
				since: '7d',
				until: undefined,
				includeViolations: false,
				includeHistory: true,
			},
			expect.anything(),
		);
		execute.mockRestore();

		const backwards = await call('GET', '/api/v1/analyze/trends?since=2026-10-02&until=2026-10-01');
		expect(backwards.status).toBe(400);
	});

	it('GET /audit maps filters and paging to audit.list', async () => {
		const execute = vi.spyOn(registry, 'execute');
		const res = await call(
			'GET',
			'/api/v1/audit?node=rt-root&subtree=true&type=node_created,%20token_created&since=30d&limit=2&offset=1',
		);
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.success).toBe(true);
		expect(body.data.summary.nodes).toEqual(
			expect.arrayContaining(['rt-root', 'rt-child', 'rt-sibling', 'rt-theme']),
		);
		expect(body.data.page).toMatchObject({ offset: 1, limit: 2, returned: 2 });
		expect(body.data.days[0]).toMatchObject({ count: body.data.summary.total });
		expect(execute).toHaveBeenLastCalledWith(
			'violet-audit-list',
			{
				nodeId: 'rt-root',
				subtree: true,
				tokenId: undefined,
				eventTypes: ['node_created', 'token_created'],
				actor: undefined,
				since: '30d',
				until: undefined,
				limit: 2,
				offset: 1,
			},
			expect.anything(),
		);
		execute.mockRestore();
	});

	it('GET /audit rejects an unreadable time or page size', async () => {
		const since = await call('GET', '/api/v1/audit?since=yesterday');
		expect(since.status).toBe(400);
		expect((await json(since)).error.code).toBe('VALIDATION_ERROR');

		expect((await call('GET', '/api/v1/audit?limit=abc')).status).toBe(400);
		expect((await call('GET', '/api/v1/audit?limit=501')).status).toBe(400);
	});

	it('POST /analyze/impact previews a change without writing it', async () => {
		const res = await call('POST', '/api/v1/analyze/impact', {
			nodeId: 'rt-root',
			changes: [{ type: 'override', tokenId: 'color.primary', value: '#C50F1F' }],
		});
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.success).toBe(true);
		const effects = Object.fromEntries(
			body.data.nodes.map((node: { id: string; effect: string }) => [node.id, node.effect]),
		);
		expect(effects).toMatchObject({ 'rt-root': 'changes', 'rt-sibling': 'changes' });
		expect(body.data.apply[0].command).toBe('violet-token-override');

		const resolved = await json(await call('GET', '/api/v1/nodes/rt-root/tokens'));
		const primary = resolved.data.tokens.find((t: { id: string }) => t.id === 'color.primary');
		expect(primary.value).toBe('#111111');
	});

	it('POST /analyze/impact rejects invalid bodies and changes', async () => {
		const notJson = await app.request(
			'/api/v1/analyze/impact',
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' },
			DEV_ENV,
		);
		expect(notJson.status).toBe(400);

		const empty = await call('POST', '/api/v1/analyze/impact', { nodeId: 'rt-root', changes: [] });
		expect(empty.status).toBe(400);
		expect((await json(empty)).error.code).toBe('VALIDATION_ERROR');

		const unknown = await call('POST', '/api/v1/analyze/impact', {
			nodeId: 'rt-root',
			changes: [{ type: 'subtract', tokenId: 'color.nope' }],
		});
		expect(unknown.status).toBe(404);
		expect((await json(unknown)).error.code).toBe('TOKEN_NOT_FOUND');
	});

	it('GET /tokens/catalog rejects an unknown category', async () => {
		const res = await call('GET', '/api/v1/tokens/catalog?category=bogus');
		expect(res.status).toBe(400);
	});

	it('POST /tokens/reset resets a token to its ancestor value', async () => {
		const res = await call('POST', '/api/v1/tokens/reset', {
			nodeId: 'rt-child',
			token: 'color.primary',
		});
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.success).toBe(true);
		expect(body.data.tokenId).toBe('color.primary');
		expect(body.data.toAncestor).toBe('rt-root');
	});

	it('POST /tokens/copy copies a token between nodes', async () => {
		const res = await call('POST', '/api/v1/tokens/copy', {
			nodeId: 'rt-child',
			token: 'color.accent',
			fromNodeId: 'rt-sibling',
		});
		expect(res.status).toBe(201);
		const body = await json(res);
		expect(body.success).toBe(true);
		expect(body.data.tokenId).toBe('color.accent');
		expect(body.data.fromNode).toBe('rt-sibling');
	});

	it('DELETE /nodes/:id/tokens/:token subtracts a token', async () => {
		const res = await call('DELETE', '/api/v1/nodes/rt-child/tokens/color.accent');
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.success).toBe(true);
		expect(body.data.tokenId).toBe('color.accent');
	});

	it('DELETE /nodes/:id with children is 409 unless force=true', async () => {
		const blocked = await call('DELETE', '/api/v1/nodes/rt-root');
		expect(blocked.status).toBe(409);

		const forced = await call('DELETE', '/api/v1/nodes/rt-root?force=true');
		expect(forced.status).toBe(200);
	});
});

describe('Error handling', () => {
	const app = createApp();

	afterEach(() => {
		vi.restoreAllMocks();
	});

	const list = (env: Record<string, unknown>) =>
		app.request('/api/v1/nodes', { headers: { 'X-API-Key': 'test-key' } }, env);

	it('maps INTERNAL_ERROR command results to 500 and masks the message', async () => {
		vi.spyOn(registry, 'execute').mockResolvedValueOnce({
			success: false,
			error: { code: 'INTERNAL_ERROR', message: 'connection to db.internal:5432 refused' },
		});

		const res = await list(PROD_ENV);
		expect(res.status).toBe(500);
		const body = await res.json();
		expect(body.error.code).toBe('INTERNAL_ERROR');
		expect(body.error.message).toBe('Internal server error');
		expect(JSON.stringify(body)).not.toContain('db.internal');
	});

	it('masks INTERNAL_ERROR results when the environment is unknown', async () => {
		vi.spyOn(registry, 'execute').mockResolvedValueOnce({
			success: false,
			error: { code: 'INTERNAL_ERROR', message: 'secret detail' },
		});

		const res = await list({ ...PROD_ENV, ENVIRONMENT: 'staging' });
		expect(res.status).toBe(500);
		expect(JSON.stringify(await res.json())).not.toContain('secret detail');
	});

	it('shows INTERNAL_ERROR details only in explicit development', async () => {
		vi.spyOn(registry, 'execute').mockResolvedValueOnce({
			success: false,
			error: { code: 'INTERNAL_ERROR', message: 'secret detail' },
		});

		const res = await app.request('/api/v1/nodes', undefined, DEV_ENV);
		expect(res.status).toBe(500);
		const body = await res.json();
		expect(body.error.message).toBe('secret detail');
	});

	it('masks thrown errors unless the environment is explicitly development', async () => {
		vi.spyOn(registry, 'execute').mockRejectedValue(new Error('kaboom with secrets'));

		for (const env of [
			PROD_ENV,
			{ ...PROD_ENV, ENVIRONMENT: 'preview' },
			{ ...PROD_ENV, ENVIRONMENT: '' },
		]) {
			const res = await list(env);
			expect(res.status).toBe(500);
			const body = await res.json();
			expect(body.error.message).toBe('Internal server error');
		}

		const dev = await app.request('/api/v1/nodes', undefined, DEV_ENV);
		expect(dev.status).toBe(500);
		expect((await dev.json()).error.message).toBe('kaboom with secrets');
	});

	it('keeps NODE_NOT_FOUND as 404', async () => {
		const res = await app.request('/api/v1/nodes/missing-node', undefined, DEV_ENV);
		expect(res.status).toBe(404);
		expect((await res.json()).error.code).toBe('NODE_NOT_FOUND');
	});
});

describe('GET /tokens/matrix', () => {
	const app = createApp();

	const get = (path: string, env: Record<string, unknown> = DEV_ENV, headers?: HeadersInit) =>
		app.request(path, { headers }, env);

	const scopedEnv = (scopes: string[]) => ({
		ENVIRONMENT: 'production',
		USE_MEMORY_DATABASE: true,
		API_KEYS: {
			async getByToken(key: string) {
				if (key !== 'matrix-key') return null;
				return {
					id: 'matrix-key',
					name: 'Matrix Key',
					createdAt: new Date().toISOString(),
					scopes,
				};
			},
		},
	});

	beforeAll(async () => {
		await resetDatabase();

		for (const node of [
			{ name: 'mx-root', type: 'root' },
			{ name: 'mx-a', type: 'product', parentId: 'mx-root' },
			{ name: 'mx-b', type: 'product', parentId: 'mx-root' },
		]) {
			expect((await app.request('/api/v1/nodes', post(node), DEV_ENV)).status).toBe(201);
		}
		for (const token of [
			{ token: 'color.primary', value: '#111111' },
			{ token: 'space.sm', value: '4px' },
		]) {
			expect((await app.request('/api/v1/nodes/mx-root/tokens', post(token), DEV_ENV)).status).toBe(
				201,
			);
		}
		const override = await app.request(
			'/api/v1/nodes/mx-a/tokens/color.primary',
			{
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ value: '#222222' }),
			},
			DEV_ENV,
		);
		expect(override.status).toBe(200);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function post(body: unknown): RequestInit {
		return {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		};
	}

	it('maps query params to the tokens.matrix input', async () => {
		const execute = vi.spyOn(registry, 'execute');

		const res = await get(
			'/api/v1/tokens/matrix?nodes=mx-a,%20mx-b&filter=color.*&category=color&varying=true&violations=true',
		);
		expect(res.status).toBe(200);
		expect(execute).toHaveBeenCalledWith(
			'violet-token-matrix',
			{
				rootId: undefined,
				nodeIds: ['mx-a', 'mx-b'],
				filter: 'color.*',
				category: 'color',
				onlyVarying: true,
				includeViolations: true,
				onlyViolating: false,
				groupBy: undefined,
				sort: undefined,
				summaryOnly: false,
				limit: undefined,
				cursor: undefined,
			},
			expect.anything(),
		);

		await get('/api/v1/tokens/matrix?root=mx-root');
		expect(execute).toHaveBeenLastCalledWith(
			'violet-token-matrix',
			{
				rootId: 'mx-root',
				nodeIds: undefined,
				filter: undefined,
				category: undefined,
				onlyVarying: false,
				includeViolations: false,
				onlyViolating: false,
				groupBy: undefined,
				sort: undefined,
				summaryOnly: false,
				limit: undefined,
				cursor: undefined,
			},
			expect.anything(),
		);

		await get('/api/v1/tokens/matrix?group=tier&sort=token-desc&summary=true&limit=50&cursor=abc');
		expect(execute).toHaveBeenLastCalledWith(
			'violet-token-matrix',
			expect.objectContaining({
				groupBy: 'tier',
				sort: 'token-desc',
				summaryOnly: true,
				limit: 50,
				cursor: 'abc',
			}),
			expect.anything(),
		);
	});

	it('returns per-group counts without rows in summary mode', async () => {
		const res = await get('/api/v1/tokens/matrix?root=mx-root&group=category&summary=true');
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.tokens).toEqual([]);
		expect(body.data.summary.tokens).toBe(2);
		expect(body.data.groups).toEqual([
			{ id: 'custom', tokens: 2, varyingTokens: 1, violations: 0 },
		]);
	});

	it('pages rows with limit and cursor', async () => {
		const first = await (await get('/api/v1/tokens/matrix?root=mx-root&limit=1')).json();
		expect(first.data.tokens.map((t: { id: string }) => t.id)).toEqual(['color.primary']);
		expect(first.data.page).toMatchObject({ limit: 1, returned: 1 });

		const cursor = encodeURIComponent(first.data.page.nextCursor);
		const second = await (
			await get(`/api/v1/tokens/matrix?root=mx-root&limit=1&cursor=${cursor}`)
		).json();
		expect(second.data.tokens.map((t: { id: string }) => t.id)).toEqual(['space.sm']);
		expect(second.data.page.nextCursor).toBeNull();
	});

	it('returns the page holding a token with around, and pages back with prevCursor', async () => {
		const page = await (
			await get('/api/v1/tokens/matrix?root=mx-root&limit=1&around=space.sm')
		).json();
		expect(page.data.tokens.map((t: { id: string }) => t.id)).toEqual(['space.sm']);
		expect(page.data.page).toMatchObject({ offset: 1, nextCursor: null });

		const cursor = encodeURIComponent(page.data.page.prevCursor);
		const back = await (
			await get(`/api/v1/tokens/matrix?root=mx-root&limit=1&cursor=${cursor}`)
		).json();
		expect(back.data.tokens.map((t: { id: string }) => t.id)).toEqual(['color.primary']);
		expect(back.data.page).toMatchObject({ offset: 0, prevCursor: null });

		const missing = await get('/api/v1/tokens/matrix?root=mx-root&limit=1&around=nope.token');
		expect(missing.status).toBe(404);
		expect((await missing.json()).error.code).toBe('TOKEN_NOT_FOUND');
	});

	it('sorts token ids in reverse with sort=token-desc', async () => {
		const body = await (await get('/api/v1/tokens/matrix?root=mx-root&sort=token-desc')).json();
		expect(body.data.tokens.map((t: { id: string }) => t.id)).toEqual([
			'space.sm',
			'color.primary',
		]);
	});

	it('rejects a bad limit or cursor with 400', async () => {
		for (const path of [
			'/api/v1/tokens/matrix?limit=0',
			'/api/v1/tokens/matrix?limit=abc',
			'/api/v1/tokens/matrix?cursor=nope',
			'/api/v1/tokens/matrix?group=owner',
			'/api/v1/tokens/matrix?sort=newest',
			'/api/v1/tokens/matrix?around=color.primary',
		]) {
			const res = await get(path);
			expect(res.status, path).toBe(400);
			expect((await res.json()).error.code).toBe('VALIDATION_ERROR');
		}
	});

	it('returns the matrix for a subtree', async () => {
		const res = await get('/api/v1/tokens/matrix?root=mx-root');
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.meta.requestId).toEqual(expect.any(String));
		expect(body.data.nodes.map((n: { id: string }) => n.id)).toEqual(['mx-root', 'mx-a', 'mx-b']);

		const primary = body.data.tokens.find((t: { id: string }) => t.id === 'color.primary');
		expect(primary.varies).toBe(true);
		expect(primary.cells['mx-root'].state).toBe('add');
		expect(primary.cells['mx-a']).toMatchObject({ state: 'override', value: '#222222' });
		expect(primary.cells['mx-b']).toMatchObject({ state: 'inherited', source: 'mx-root' });
	});

	it('keeps column order and narrows with filter and varying', async () => {
		const res = await get('/api/v1/tokens/matrix?nodes=mx-b,mx-a&varying=true');
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.nodes.map((n: { id: string }) => n.id)).toEqual(['mx-b', 'mx-a']);
		expect(body.data.tokens.map((t: { id: string }) => t.id)).toEqual(['color.primary']);

		const filtered = await (await get('/api/v1/tokens/matrix?root=mx-root&filter=space.*')).json();
		expect(filtered.data.tokens.map((t: { id: string }) => t.id)).toEqual(['space.sm']);
	});

	it('passes NODE_NOT_FOUND through as 404', async () => {
		for (const path of [
			'/api/v1/tokens/matrix?root=missing-node',
			'/api/v1/tokens/matrix?nodes=mx-a,missing-node',
		]) {
			const res = await get(path);
			expect(res.status).toBe(404);
			expect((await res.json()).error.code).toBe('NODE_NOT_FOUND');
		}
	});

	it('rejects root and nodes together with 400', async () => {
		const res = await get('/api/v1/tokens/matrix?root=mx-root&nodes=mx-a');
		expect(res.status).toBe(400);
		expect((await res.json()).error.code).toBe('VALIDATION_ERROR');
	});

	it('requires the tokens:read scope', async () => {
		const headers = { 'X-API-Key': 'matrix-key' };
		const path = '/api/v1/tokens/matrix?root=mx-root';

		expect((await get(path, scopedEnv(['tokens:read']), headers)).status).toBe(200);
		expect((await get(path, scopedEnv(['read']), headers)).status).toBe(200);

		const denied = await get(path, scopedEnv(['nodes:read', 'tokens:write']), headers);
		expect(denied.status).toBe(403);
		expect((await denied.json()).error.code).toBe('INSUFFICIENT_SCOPE');

		expect((await get(path, scopedEnv(['tokens:read']))).status).toBe(401);
	});

	it('compares nodes with GET /tokens/compare', async () => {
		const execute = vi.spyOn(registry, 'execute');
		const res = await get(
			'/api/v1/tokens/compare?nodes=mx-a,%20mx-b&filter=color.*&category=color',
		);
		expect(res.status).toBe(200);
		expect(execute).toHaveBeenCalledWith(
			'violet-token-compare',
			{ nodeIds: ['mx-a', 'mx-b'], filter: 'color.*', category: 'color', onlyDifferent: true },
			expect.anything(),
		);

		const body = await (await get('/api/v1/tokens/compare?nodes=mx-a,mx-b')).json();
		expect(body.data.baseline).toBe('mx-a');
		expect(body.data.tokens.map((t: { id: string }) => t.id)).toEqual(['color.primary']);
		expect(body.data.tokens[0].cells['mx-b']).toMatchObject({
			resolvedValue: '#111111',
			differs: true,
		});
		expect(body.data.summary).toMatchObject({ compared: 2, different: 1, identical: 1 });

		const all = await (await get('/api/v1/tokens/compare?nodes=mx-a,mx-b&all=true')).json();
		expect(all.data.tokens).toHaveLength(2);
	});

	it('rejects a compare of too few or too many nodes, and unknown nodes', async () => {
		for (const path of [
			'/api/v1/tokens/compare',
			'/api/v1/tokens/compare?nodes=mx-a',
			'/api/v1/tokens/compare?nodes=mx-a,mx-a',
			'/api/v1/tokens/compare?nodes=a,b,c,d,e',
		]) {
			const res = await get(path);
			expect(res.status, path).toBe(400);
			expect((await res.json()).error.code).toBe('VALIDATION_ERROR');
		}
		const missing = await get('/api/v1/tokens/compare?nodes=mx-a,missing-node');
		expect(missing.status).toBe(404);

		const headers = { 'X-API-Key': 'matrix-key' };
		const denied = await get(
			'/api/v1/tokens/compare?nodes=mx-a,mx-b',
			scopedEnv(['nodes:read']),
			headers,
		);
		expect(denied.status).toBe(403);
	});

	it('does not shadow /tokens/:token/lineage', async () => {
		const res = await get('/api/v1/tokens/color.primary/lineage?node=mx-a');
		expect(res.status).toBe(200);
		expect((await res.json()).data.tokenId).toBe('color.primary');
	});
});

describe('GET /nodes/graph', () => {
	const app = createApp();

	const get = (path: string, env: Record<string, unknown> = DEV_ENV, headers?: HeadersInit) =>
		app.request(path, { headers }, env);

	const scopedEnv = (scopes: string[]) => ({
		ENVIRONMENT: 'production',
		USE_MEMORY_DATABASE: true,
		API_KEYS: {
			async getByToken(key: string) {
				if (key !== 'graph-key') return null;
				return {
					id: 'graph-key',
					name: 'Graph Key',
					createdAt: new Date().toISOString(),
					scopes,
				};
			},
		},
	});

	function post(body: unknown): RequestInit {
		return {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		};
	}

	beforeAll(async () => {
		await resetDatabase();

		for (const node of [
			{ name: 'gr-root', type: 'root' },
			{ name: 'gr-a', type: 'product', parentId: 'gr-root' },
			{ name: 'gr-b', type: 'product', parentId: 'gr-root' },
		]) {
			expect((await app.request('/api/v1/nodes', post(node), DEV_ENV)).status).toBe(201);
		}
		const add = await app.request(
			'/api/v1/nodes/gr-root/tokens',
			post({ token: 'color.primary', value: '#111111' }),
			DEV_ENV,
		);
		expect(add.status).toBe(201);
		const override = await app.request(
			'/api/v1/nodes/gr-a/tokens/color.primary',
			{
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ value: '#222222' }),
			},
			DEV_ENV,
		);
		expect(override.status).toBe(200);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('maps query params to the nodes.graph input', async () => {
		const execute = vi.spyOn(registry, 'execute');

		const res = await get('/api/v1/nodes/graph?root=gr-root&token=color.primary&ops=true');
		expect(res.status).toBe(200);
		expect(execute).toHaveBeenCalledWith(
			'violet-node-graph',
			{ rootId: 'gr-root', token: 'color.primary', includeOperations: true },
			expect.anything(),
		);

		await get('/api/v1/nodes/graph');
		expect(execute).toHaveBeenLastCalledWith(
			'violet-node-graph',
			{ rootId: undefined, token: undefined, includeOperations: false },
			expect.anything(),
		);
	});

	it('returns the graph with change counts and edges', async () => {
		const res = await get('/api/v1/nodes/graph?root=gr-root');
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.meta.requestId).toEqual(expect.any(String));
		expect(body.data.roots).toEqual(['gr-root']);
		expect(body.data.nodes.map((n: { id: string }) => n.id).sort()).toEqual([
			'gr-a',
			'gr-b',
			'gr-root',
		]);
		expect(body.data.edges).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: 'parent', from: 'gr-root', to: 'gr-a' }),
			]),
		);
		const a = body.data.nodes.find((n: { id: string }) => n.id === 'gr-a');
		expect(a.changes.override).toBe(1);
		expect(a.operations).toBeUndefined();
		expect(body.data.trace).toBeUndefined();
	});

	it('includes operations and a token trace when asked', async () => {
		const res = await get('/api/v1/nodes/graph?root=gr-root&token=color.primary&ops=true');
		const body = await res.json();
		const a = body.data.nodes.find((n: { id: string }) => n.id === 'gr-a');
		expect(a.operations).toEqual([
			expect.objectContaining({ type: 'override', tokenId: 'color.primary' }),
		]);
		expect(body.data.trace).toMatchObject({ tokenId: 'color.primary', found: true, varies: true });
		expect(body.data.trace.cells['gr-a']).toMatchObject({ state: 'override', value: '#222222' });
		expect(body.data.trace.cells['gr-b']).toMatchObject({ state: 'inherited', source: 'gr-root' });
	});

	it("lists the tokens a node subtracts, and one node's operations from /nodes/:id?ops=true", async () => {
		const graph = await (await get('/api/v1/nodes/graph?root=gr-root&ops=true')).json();
		const a = graph.data.nodes.find((n: { id: string }) => n.id === 'gr-a');

		const res = await get('/api/v1/nodes/gr-a?ops=true');
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.node.id).toBe('gr-a');
		expect(body.data.operations).toEqual(a.operations);
		expect((await (await get('/api/v1/nodes/gr-a')).json()).data.operations).toBeUndefined();
	});

	it('passes NODE_NOT_FOUND through as 404', async () => {
		const res = await get('/api/v1/nodes/graph?root=missing-node');
		expect(res.status).toBe(404);
		expect((await res.json()).error.code).toBe('NODE_NOT_FOUND');
	});

	it('requires the tokens:read scope', async () => {
		const headers = { 'X-API-Key': 'graph-key' };
		const path = '/api/v1/nodes/graph?root=gr-root';

		expect((await get(path, scopedEnv(['tokens:read']), headers)).status).toBe(200);
		expect((await get(path, scopedEnv(['read']), headers)).status).toBe(200);

		const denied = await get(path, scopedEnv(['nodes:read', 'tokens:write']), headers);
		expect(denied.status).toBe(403);
		expect((await denied.json()).error.code).toBe('INSUFFICIENT_SCOPE');

		expect((await get(path, scopedEnv(['tokens:read']))).status).toBe(401);
	});

	it('does not shadow /nodes/:id', async () => {
		const res = await get('/api/v1/nodes/gr-a');
		expect(res.status).toBe(200);
		expect((await res.json()).data.node.id).toBe('gr-a');
	});
});

describe('Request body validation error envelope', () => {
	const app = createApp();

	it('returns VALIDATION_ERROR with error.code, suggestion, and meta.requestId on invalid JSON body', async () => {
		const res = await app.request(
			'/api/v1/nodes',
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({}),
			},
			DEV_ENV,
		);
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.error?.code).toBe('VALIDATION_ERROR');
		expect(typeof body.error?.message).toBe('string');
		expect(body.error?.message.length).toBeGreaterThan(0);
		expect(typeof body.error?.suggestion).toBe('string');
		expect(typeof body.meta?.requestId).toBe('string');
		expect(body.meta.requestId.length).toBeGreaterThan(0);
	});
});
