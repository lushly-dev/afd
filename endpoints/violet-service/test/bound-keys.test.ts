/**
 * Phase B2 of Hosted Violet (#3631): node-bound API keys enforced across every hosted HTTP route,
 * and cascade revocation of bound keys when a branch is deleted (`DELETE /api/v1/nodes/:id`).
 *
 * One leg runs on the in-memory database + key store; the second leg runs end-to-end against a
 * disposable Postgres database (`VIOLET_TEST_NEON_DATABASE_URL`, or `VIOLET_NEON_LOCAL_PROXY=1`
 * with `VIOLET_TEST_POSTGRES_URL`) through the `api_keys` table and `PostgresKeyStore.revokeByNodes`.
 */

import {
	createMemoryKeyStore,
	generateKeyToken,
	hashKeyToken,
} from '@lushly-dev/violet-afd/worker';
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { initializeApiCore } from '../src/core.js';
import { resetDatabase } from '../src/middleware/context.js';
import { runNeonMigrations } from '../src/storage/migrations.js';
import type { ApiKeySeed, Bindings } from '../src/types.js';

const baseTestNeonUrl = process.env.VIOLET_TEST_NEON_DATABASE_URL;

if (process.env.VIOLET_TEST_POSTGRES === 'required' && !baseTestNeonUrl) {
	throw new Error(
		'VIOLET_TEST_POSTGRES=required needs VIOLET_TEST_NEON_DATABASE_URL (or VIOLET_NEON_LOCAL_PROXY=1 with VIOLET_TEST_POSTGRES_URL)',
	);
}

beforeAll(() => {
	initializeApiCore();
});

afterEach(async () => {
	await resetDatabase();
});

function createClient(env: Bindings) {
	const app = createApp();

	const req = async (method: string, path: string, token: string, body?: unknown) => {
		const res = await app.request(
			path,
			{
				method,
				headers: {
					'X-API-Key': token,
					// key-a's seed lists this origin, which the service checks since phase B3; keys that
					// list none ignore it
					Origin: 'https://client-a.example',
					...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			},
			env,
		);
		return { status: res.status, body: (await res.json()) as Record<string, unknown> };
	};
	const cmd = (command: string, input: Record<string, unknown>, token: string) =>
		req('POST', '/api/v1/command', token, { command, input });
	return { req, cmd };
}

function normalizeError(body: Record<string, unknown>, target: string): Record<string, unknown> {
	const error = body.error as Record<string, unknown>;
	return JSON.parse(JSON.stringify(error).split(target).join('<TARGET>')) as Record<
		string,
		unknown
	>;
}

const CANARIES = ['client-b', 'client-b-web', 'color.canary.source', 'color.b.web'];

function assertNoCanaries(label: string, body: unknown): void {
	const text = JSON.stringify(body);
	const leaked = CANARIES.filter((c) => text.includes(c));
	expect({ label, leaked }).toEqual({ label, leaked: [] });
}

async function exerciseBoundRoutes(
	client: ReturnType<typeof createClient>,
	tokens: { root: string; keyA: string; keyAWeb: string; keyB: string; keyBase: string },
) {
	// 1. Seed tree and tokens as root
	for (const node of [
		{ name: 'base', type: 'shared' },
		{ name: 'client-a', type: 'custom', parentId: 'base' },
		{ name: 'client-a-web', type: 'product', parentId: 'client-a' },
		{ name: 'client-b', type: 'custom', parentId: 'base' },
		{ name: 'client-b-web', type: 'product', parentId: 'client-b' },
	]) {
		const created = await client.req('POST', '/api/v1/nodes', tokens.root, node);
		expect(created.status).toBe(201);
	}

	expect(
		(
			await client.req('POST', '/api/v1/nodes/base/tokens', tokens.root, {
				token: 'color.brand.primary',
				value: '#3355ff',
			})
		).status,
	).toBe(201);
	expect(
		(
			await client.req('POST', '/api/v1/nodes/client-a/tokens', tokens.root, {
				token: 'color.a.only',
				value: '#112233',
			})
		).status,
	).toBe(201);
	expect(
		(
			await client.req('POST', '/api/v1/nodes/client-b/tokens', tokens.root, {
				token: 'color.canary.source',
				value: '#dead00',
			})
		).status,
	).toBe(201);
	expect(
		(
			await client.req('POST', '/api/v1/nodes/client-b-web/tokens', tokens.root, {
				token: 'color.b.web',
				value: '#778899',
			})
		).status,
	).toBe(201);

	// Root creates cross-branch copies in both directions (acyclic: b-web -> a -> b)
	expect(
		(
			await client.req('POST', '/api/v1/tokens/copy', tokens.root, {
				nodeId: 'client-a',
				token: 'color.canary.source',
				fromNodeId: 'client-b',
				asTokenId: 'color.a.borrowed',
			})
		).status,
	).toBe(201);
	expect(
		(
			await client.req('POST', '/api/v1/tokens/copy', tokens.root, {
				nodeId: 'client-b-web',
				token: 'color.a.only',
				fromNodeId: 'client-a',
			})
		).status,
	).toBe(201);

	// Root sets a specimen map referencing both a shared token and a client-b-only token
	expect(
		(
			await client.req('PUT', '/api/v1/nodes/base/specimen', tokens.root, {
				map: {
					button: {
						background: 'color.brand.primary',
						foreground: 'color.b.web',
					},
				},
			})
		).status,
	).toBe(200);

	// 2. Lists stay in client-a's branch
	const list = await client.req('GET', '/api/v1/nodes', tokens.keyA);
	expect(list.status).toBe(200);
	expect((list.body.data as { total: number }).total).toBe(2);
	assertNoCanaries('GET /api/v1/nodes', list.body);

	const graph = await client.req('GET', '/api/v1/nodes/graph', tokens.keyA);
	expect(graph.status).toBe(200);
	assertNoCanaries('GET /api/v1/nodes/graph', graph.body);

	// 3. Out-of-scope GET/POST/export routes match missing-node 404 word-for-word
	for (const pathOf of [
		(id: string) => `/api/v1/nodes/${id}`,
		(id: string) => `/api/v1/nodes/${id}/tokens`,
		(id: string) => `/api/v1/export/${id}/json`,
		(id: string) => `/api/v1/nodes/${id}/specimen`,
		(id: string) => `/api/v1/analyze/${id}/compliance`,
		(id: string) => `/api/v1/analyze/${id}/deviations`,
		(id: string) => `/api/v1/analyze/${id}/constraints`,
	]) {
		const missing = await client.req('GET', pathOf('client-z'), tokens.keyA);
		expect(missing.status).toBe(404);
		const expectedErr = normalizeError(missing.body, 'client-z');

		for (const outside of ['client-b', 'base']) {
			const res = await client.req('GET', pathOf(outside), tokens.keyA);
			expect(res.status).toBe(404);
			expect(normalizeError(res.body, outside)).toEqual(expectedErr);
		}
	}

	// 4. Inherited & borrowed tokens resolve on client-a while source branch stays hidden
	const resolved = await client.req('GET', '/api/v1/nodes/client-a/tokens', tokens.keyA);
	expect(resolved.status).toBe(200);
	assertNoCanaries('GET /api/v1/nodes/client-a/tokens', resolved.body);

	const lineage = await client.req(
		'GET',
		'/api/v1/tokens/color.a.borrowed/lineage?node=client-a',
		tokens.keyA,
	);
	expect(lineage.status).toBe(200);
	expect(lineage.body.data).toMatchObject({ currentValue: '#dead00', outsideScope: true });
	assertNoCanaries('GET /api/v1/tokens/lineage', lineage.body);

	// 5. Matrix, catalog, audit, specimen, and analyze routes stay inside client-a
	for (const path of [
		'/api/v1/tokens/matrix',
		'/api/v1/tokens/catalog',
		'/api/v1/audit',
		'/api/v1/nodes/client-a/specimen',
		'/api/v1/analyze/violations',
		'/api/v1/analyze/health',
		'/api/v1/analyze/trends',
	]) {
		const res = await client.req('GET', path, tokens.keyA);
		expect({ path, status: res.status }).toEqual({ path, status: 200 });
		assertNoCanaries(`GET ${path}`, res.body);
	}

	const specimen = await client.req('GET', '/api/v1/nodes/client-a/specimen', tokens.keyA);
	expect((specimen.body.data as { map: Record<string, unknown> }).map).toEqual({
		button: { background: 'color.brand.primary' },
	});

	// PUT specimen below tree root is refused for a bound key
	const putSpecimen = await client.req('PUT', '/api/v1/nodes/client-a/specimen', tokens.keyA, {
		map: { button: { background: 'color.brand.primary' } },
	});
	expect(putSpecimen.status).toBe(400);
	expect((putSpecimen.body.error as { code: string }).code).toBe('OPERATION_NOT_ALLOWED');

	// Impact preview on client-a hides cross-branch copier client-b-web
	const impact = await client.req('POST', '/api/v1/analyze/impact', tokens.keyA, {
		nodeId: 'client-a',
		changes: [{ type: 'override', tokenId: 'color.a.only', value: '#223344' }],
	});
	expect(impact.status).toBe(200);
	expect((impact.body.data as { summary: { nodes: number } }).summary.nodes).toBe(2); // client-a + client-a-web only
	assertNoCanaries('POST /api/v1/analyze/impact', impact.body);

	// 6. Write routes: omitted parentId defaults to bound root; cross-branch copy refused identically
	const created = await client.req('POST', '/api/v1/nodes', tokens.keyA, {
		name: 'client-a-ios',
		type: 'product',
	});
	expect(created.status).toBe(201);
	expect((created.body.data as { node: { parentId: string } }).node.parentId).toBe('client-a');
	// A bound key's ids live under its node's prefix (#3858): the generated id carries it, and a
	// sibling's id is refused before any lookup, word for word like a free one
	expect((created.body.data as { node: { id: string } }).node.id).toBe('client-a.client-a-ios');
	const createSibling = await client.cmd(
		'violet-node-create',
		{ id: 'client-b', name: 'Probe' },
		tokens.keyA,
	);
	const createFree = await client.cmd(
		'violet-node-create',
		{ id: 'client-z', name: 'Probe' },
		tokens.keyA,
	);
	expect(createSibling.status).toBe(createFree.status);
	expect(normalizeError(createSibling.body, 'client-b')).toEqual(
		normalizeError(createFree.body, 'client-z'),
	);
	expect((createFree.body as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');

	const copyOutside = await client.req('POST', '/api/v1/tokens/copy', tokens.keyA, {
		nodeId: 'client-a',
		token: 'color.canary.source',
		fromNodeId: 'client-b',
	});
	const copyMissing = await client.req('POST', '/api/v1/tokens/copy', tokens.keyA, {
		nodeId: 'client-a',
		token: 'color.canary.source',
		fromNodeId: 'client-z',
	});
	expect(copyOutside.status).toBe(404);
	expect(normalizeError(copyOutside.body, 'client-b')).toEqual(
		normalizeError(copyMissing.body, 'client-z'),
	);

	// 6b. Real POST /api/v1/command route enforces bound keys (including import.tree nested handlers)
	const cmdOutside = await client.cmd('violet-node-get', { id: 'client-b' }, tokens.keyA);
	const cmdMissing = await client.cmd('violet-node-get', { id: 'client-z' }, tokens.keyA);
	expect(cmdOutside.status).toBe(404);
	expect(normalizeError(cmdOutside.body, 'client-b')).toEqual(
		normalizeError(cmdMissing.body, 'client-z'),
	);

	const importOutside = await client.cmd(
		'violet-import-tree',
		{
			files: [
				{
					name: 'sub.json',
					content: JSON.stringify({
						$extensions: {
							'dev.lushly.violet': { node: 'client-a.bad', type: 'product', parent: 'client-b' },
						},
					}),
				},
			],
		},
		tokens.keyA,
	);
	const importMissing = await client.cmd(
		'violet-import-tree',
		{
			files: [
				{
					name: 'sub.json',
					content: JSON.stringify({
						$extensions: {
							'dev.lushly.violet': { node: 'client-a.bad', type: 'product', parent: 'client-z' },
						},
					}),
				},
			],
		},
		tokens.keyA,
	);
	expect(importOutside.status).toBe(404);
	expect(normalizeError(importOutside.body, 'client-b')).toEqual(
		normalizeError(importMissing.body, 'client-z'),
	);

	const importInside = await client.cmd(
		'violet-import-tree',
		{
			files: [
				{
					name: 'client-a.imported.json',
					content: JSON.stringify({
						$extensions: {
							'dev.lushly.violet': {
								node: 'client-a.imported',
								type: 'product',
								parent: 'client-a',
							},
						},
						color: { imported: { $value: '#123456', $type: 'color' } },
					}),
				},
			],
		},
		tokens.keyA,
	);
	expect(importInside.status).toBe(200);
	assertNoCanaries('POST /api/v1/command import.tree', importInside.body);

	const keyListDenied = await client.cmd('violet-key-list', {}, tokens.keyA);
	expect(keyListDenied.status).toBe(403);
	expect((keyListDenied.body.error as { code: string }).code).toBe('INSUFFICIENT_SCOPE');

	// 7. Deleting client-a (cascade) revokes both key-a and key-a-web immediately; key-b and key-base stay live
	const del = await client.req('DELETE', '/api/v1/nodes/client-a?force=true', tokens.root);
	expect(del.status).toBe(200);
	expect((del.body.data as { revokedKeys?: string[] }).revokedKeys).toEqual(['key-a', 'key-a-web']);

	for (const revokedToken of [tokens.keyA, tokens.keyAWeb]) {
		const retry = await client.req('GET', '/api/v1/nodes', revokedToken);
		expect(retry.status).toBe(401);
		expect((retry.body.error as { code: string }).code).toBe('UNAUTHORIZED');
	}

	expect((await client.req('GET', '/api/v1/nodes/client-b', tokens.keyB)).status).toBe(200);
	expect((await client.req('GET', '/api/v1/nodes/base', tokens.keyBase)).status).toBe(200);
}

describe('node-bound keys on hosted HTTP routes (in-memory)', () => {
	it('enforces subtree isolation across routes and revokes bound keys on cascade delete', async () => {
		const keys = createMemoryKeyStore();
		const now = new Date().toISOString();
		const root = generateKeyToken();
		const keyA = generateKeyToken();
		const keyAWeb = generateKeyToken();
		const keyB = generateKeyToken();
		const keyBase = generateKeyToken();

		for (const [id, token, node, scopes] of [
			['root', root, null, ['*']],
			['key-a', keyA, 'client-a', ['read', 'write']],
			['key-a-web', keyAWeb, 'client-a-web', ['read']],
			['key-b', keyB, 'client-b', ['read', 'write']],
			['key-base', keyBase, 'base', ['read']],
		] as const) {
			await keys.insert(
				{ id, name: id, scopes: [...scopes], node, origins: [], createdAt: now },
				await hashKeyToken(token),
			);
		}

		const client = createClient({
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			KEY_STORE: keys,
		});
		await exerciseBoundRoutes(client, { root, keyA, keyAWeb, keyB, keyBase });
	});

	it('revokes API_KEY_BOOTSTRAP seeded bound keys on cascade delete in memory mode (no KEY_STORE)', async () => {
		const now = new Date().toISOString();
		const root = generateKeyToken();
		const keyA = generateKeyToken();
		const keyAWeb = generateKeyToken();
		const keyB = generateKeyToken();
		const keyBase = generateKeyToken();

		const seeds: ApiKeySeed[] = [
			{ token: root, data: { id: 'root', name: 'Root', createdAt: now, scopes: ['*'] } },
			{
				token: keyA,
				data: {
					id: 'key-a',
					name: 'Key A',
					createdAt: now,
					scopes: ['read', 'write'],
					node: 'client-a',
				},
			},
			{
				token: keyAWeb,
				data: {
					id: 'key-a-web',
					name: 'Key A Web',
					createdAt: now,
					scopes: ['read'],
					node: 'client-a-web',
				},
			},
			{
				token: keyB,
				data: {
					id: 'key-b',
					name: 'Key B',
					createdAt: now,
					scopes: ['read', 'write'],
					node: 'client-b',
				},
			},
			{
				token: keyBase,
				data: { id: 'key-base', name: 'Key Base', createdAt: now, scopes: ['read'], node: 'base' },
			},
		];

		const client = createClient({
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			API_KEY_BOOTSTRAP: seeds,
		});
		await exerciseBoundRoutes(client, { root, keyA, keyAWeb, keyB, keyBase });
	});
});

function withDatabaseName(connectionString: string, dbName: string): string {
	const url = new URL(connectionString);
	url.pathname = `/${dbName}`;
	return url.toString();
}

describe.skipIf(!baseTestNeonUrl)('node-bound keys on hosted HTTP routes (Postgres)', () => {
	it('persists seeded node_id/origins, enforces bound routes, and revokes keys via PostgresKeyStore.revokeByNodes', async () => {
		const dbName = `violet_bound_test_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
		const admin = createNeonPostgresClient(baseTestNeonUrl as string);
		try {
			await admin.query(`CREATE DATABASE ${dbName}`);
		} finally {
			await admin.close();
		}
		const dbUrl = withDatabaseName(baseTestNeonUrl as string, dbName);

		try {
			await runNeonMigrations(dbUrl);
			const now = new Date().toISOString();
			const root = generateKeyToken();
			const keyA = generateKeyToken();
			const keyAWeb = generateKeyToken();
			const keyB = generateKeyToken();
			const keyBase = generateKeyToken();

			const seeds: ApiKeySeed[] = [
				{ token: root, data: { id: 'root', name: 'Root', createdAt: now, scopes: ['*'] } },
				{
					token: keyA,
					data: {
						id: 'key-a',
						name: 'Key A',
						createdAt: now,
						scopes: ['read', 'write'],
						node: 'client-a',
						origins: ['https://client-a.example'],
					},
				},
				{
					token: keyAWeb,
					data: {
						id: 'key-a-web',
						name: 'Key A Web',
						createdAt: now,
						scopes: ['read'],
						node: 'client-a-web',
					},
				},
				{
					token: keyB,
					data: {
						id: 'key-b',
						name: 'Key B',
						createdAt: now,
						scopes: ['read', 'write'],
						node: 'client-b',
					},
				},
				{
					token: keyBase,
					data: {
						id: 'key-base',
						name: 'Key Base',
						createdAt: now,
						scopes: ['read'],
						node: 'base',
					},
				},
			];

			const client = createClient({
				ENVIRONMENT: 'production',
				DATABASE_URL: dbUrl,
				API_KEY_BOOTSTRAP: seeds,
			});

			await exerciseBoundRoutes(client, { root, keyA, keyAWeb, keyB, keyBase });

			// Verify Postgres api_keys table persisted node_id/origins from seeds and revoked only client-a subtree
			const verify = createNeonPostgresClient(dbUrl);
			try {
				const rows = await verify.query<{
					key_id: string;
					node_id: string | null;
					origins: string[];
					revoked_at: unknown;
				}>('SELECT key_id, node_id, origins, revoked_at FROM api_keys ORDER BY key_id');
				expect(
					rows.map((r) => ({
						id: r.key_id,
						node: r.node_id,
						origins: r.origins,
						revoked: r.revoked_at !== null,
					})),
				).toEqual([
					{ id: 'key-a', node: 'client-a', origins: ['https://client-a.example'], revoked: true },
					{ id: 'key-a-web', node: 'client-a-web', origins: [], revoked: true },
					{ id: 'key-b', node: 'client-b', origins: [], revoked: false },
					{ id: 'key-base', node: 'base', origins: [], revoked: false },
					{ id: 'root', node: null, origins: [], revoked: false },
				]);
			} finally {
				await verify.close();
			}
		} finally {
			await resetDatabase();
			const cleanup = createNeonPostgresClient(baseTestNeonUrl as string);
			try {
				await cleanup.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
			} finally {
				await cleanup.close();
			}
		}
	}, 30_000);
});
