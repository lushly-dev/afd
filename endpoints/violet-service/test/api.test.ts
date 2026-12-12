/**
 * Violet API Tests
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { initializeApiCore } from '../src/core.js';
import { resetDatabase } from '../src/middleware/context.js';
import { codeForHttpStatus } from '../src/respond.js';
import { runNeonMigrations } from '../src/storage/migrations.js';
import type { ApiKeyData, ApiKeyStore } from '../src/types.js';

// Initialize core before tests
beforeAll(() => {
	initializeApiCore();
});

function createStaticApiKeyStore(token: string, data: ApiKeyData): ApiKeyStore {
	return {
		async getByToken(candidate: string) {
			if (candidate !== token) {
				return null;
			}

			return data;
		},
	};
}

/** The dev auth bypass only applies when ENVIRONMENT is explicitly 'development'. */
const DEV_ENV = { ENVIRONMENT: 'development' };

function createDevApp() {
	const app = createApp();
	return {
		request: (path: string, init?: RequestInit) => app.request(path, init, DEV_ENV),
	};
}

describe('API Health', () => {
	const app = createApp();

	beforeAll(async () => await resetDatabase());

	it('should return healthy status', async () => {
		const res = await app.request('/api/v1/health', undefined, DEV_ENV);
		expect(res.status).toBe(200);

		const json = await res.json();
		expect(json.success).toBe(true);
		expect(json.data.status).toBe('healthy');
		expect(json.data.commands).toBeGreaterThan(0);
	});

	it('should list available commands', async () => {
		const res = await app.request('/api/v1/health/commands');
		expect(res.status).toBe(200);

		const json = await res.json();
		expect(json.success).toBe(true);
		expect(json.data.total).toBeGreaterThan(0);
		expect(json.data.commands).toBeInstanceOf(Array);
	});
});

describe('API OpenAPI', () => {
	const app = createApp();

	beforeAll(async () => await resetDatabase());

	it('should return OpenAPI spec', async () => {
		const res = await app.request('/api/v1/openapi');
		expect(res.status).toBe(200);

		const json = await res.json();
		expect(json.success).toBe(true);
		expect(json.data.openapi).toBe('3.1.0');
		expect(json.data.info.title).toBe('Violet Design API');
	});

	it('should return raw spec.json', async () => {
		const res = await app.request('/api/v1/openapi/spec.json');
		expect(res.status).toBe(200);

		const json = await res.json();
		expect(json.openapi).toBe('3.1.0');
		expect(json.paths).toBeDefined();
	});

	it('lists only the local server unless VIOLET_API_URL is set', async () => {
		const unset = await (await app.request('/api/v1/openapi/spec.json')).json();
		expect(unset.servers.map((s: { url: string }) => s.url)).toEqual(['http://localhost:3000']);
		expect(JSON.stringify(unset)).not.toContain('violet.design');

		const configured = await (
			await app.request('/api/v1/openapi/spec.json', undefined, {
				VIOLET_API_URL: 'https://violet.example.com/',
			})
		).json();
		expect(configured.servers.map((s: { url: string }) => s.url)).toEqual([
			'https://violet.example.com',
			'http://localhost:3000',
		]);

		const rejected = await (
			await app.request('/api/v1/openapi/spec.json', undefined, {
				VIOLET_API_URL: 'javascript:alert(1)',
			})
		).json();
		expect(rejected.servers).toHaveLength(1);
	});

	it('documents the hosted export formats and the RATE_LIMITED response', async () => {
		const spec = await (await app.request('/api/v1/openapi/spec.json')).json();
		const exportOp = spec.paths['/api/v1/export/{nodeId}/{format}'].get;
		const format = exportOp.parameters.find((p: { name: string }) => p.name === 'format');
		expect(format.schema.enum).toEqual(
			expect.arrayContaining(['json', 'css', 'scss', 'typescript', 'swift', 'kotlin', 'dart']),
		);
		expect(exportOp.responses['429']).toEqual({ $ref: '#/components/responses/RateLimited' });
		expect(spec.components.responses.RateLimited.headers['Retry-After']).toBeDefined();
		expect(JSON.stringify(spec.components.responses.RateLimited)).toContain('RATE_LIMITED');
		// Public routes are not rate limited
		expect(spec.paths['/api/v1/health'].get.responses['429']).toBeUndefined();
	});
});

describe('Node Endpoints', () => {
	const app = createDevApp();

	beforeAll(async () => await resetDatabase());

	it('should list nodes (empty initially)', async () => {
		const res = await app.request('/api/v1/nodes', {
			headers: { 'X-API-Key': 'violet-dev-key' },
		});
		expect(res.status).toBe(200);

		const json = await res.json();
		expect(json.success).toBe(true);
	});

	it('should create a root node', async () => {
		const res = await app.request('/api/v1/nodes', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-API-Key': 'violet-dev-key',
			},
			body: JSON.stringify({
				name: 'test-root',
				type: 'root',
			}),
		});
		expect(res.status).toBe(201);

		const json = await res.json();
		expect(json.success).toBe(true);
		expect(json.data.node.name).toBe('test-root');
		expect(json.data.node.type).toBe('root');
	});

	it('should get a node by ID', async () => {
		// First create a node
		await app.request('/api/v1/nodes', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-API-Key': 'violet-dev-key',
			},
			body: JSON.stringify({
				name: 'get-test',
				type: 'root',
			}),
		});

		const res = await app.request('/api/v1/nodes/get-test', {
			headers: { 'X-API-Key': 'violet-dev-key' },
		});
		expect(res.status).toBe(200);

		const json = await res.json();
		expect(json.success).toBe(true);
		expect(json.data.node.name).toBe('get-test');
	});

	it('should return 404 for non-existent node', async () => {
		const res = await app.request('/api/v1/nodes/does-not-exist', {
			headers: { 'X-API-Key': 'violet-dev-key' },
		});
		expect(res.status).toBe(404);

		const json = await res.json();
		expect(json.success).toBe(false);
		expect(json.error.code).toBe('NODE_NOT_FOUND');
	});

	it('should reject invalid node creation', async () => {
		const res = await app.request('/api/v1/nodes', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-API-Key': 'violet-dev-key',
			},
			body: JSON.stringify({
				// Missing required 'name'
				type: 'root',
			}),
		});
		expect(res.status).toBe(400);
	});
});

describe('Token Endpoints', () => {
	const app = createDevApp();

	beforeAll(async () => await resetDatabase());

	it('should add a token to a node', async () => {
		const nodeName = `token-test-${Date.now()}`;

		// Create node first
		const createRes = await app.request('/api/v1/nodes', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-API-Key': 'violet-dev-key',
			},
			body: JSON.stringify({
				name: nodeName,
				type: 'root',
			}),
		});
		expect(createRes.status).toBe(201);

		// Add token
		const res = await app.request(`/api/v1/nodes/${nodeName}/tokens`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-API-Key': 'violet-dev-key',
			},
			body: JSON.stringify({
				token: 'color.primary',
				value: '#0078D4',
			}),
		});
		expect(res.status).toBe(201);

		const json = await res.json();
		expect(json.success).toBe(true);
	});

	it('should get resolved tokens', async () => {
		const nodeName = `resolve-test-${Date.now()}`;

		// Create node and add token
		await app.request('/api/v1/nodes', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-API-Key': 'violet-dev-key',
			},
			body: JSON.stringify({
				name: nodeName,
				type: 'root',
			}),
		});

		await app.request(`/api/v1/nodes/${nodeName}/tokens`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-API-Key': 'violet-dev-key',
			},
			body: JSON.stringify({
				token: 'color.accent',
				value: '#FF5500',
			}),
		});

		// Get resolved tokens
		const res = await app.request(`/api/v1/nodes/${nodeName}/tokens`, {
			headers: { 'X-API-Key': 'violet-dev-key' },
		});
		expect(res.status).toBe(200);

		const json = await res.json();
		expect(json.success).toBe(true);
		expect(json.data.tokens).toBeDefined();
	});
});

describe('Export Endpoints', () => {
	const app = createDevApp();
	const exportNodeName = `export-test-${Date.now()}`;

	beforeAll(async () => {
		// Reset database for isolation
		await resetDatabase();

		// Create node with tokens for export
		await app.request('/api/v1/nodes', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-API-Key': 'violet-dev-key',
			},
			body: JSON.stringify({
				name: exportNodeName,
				type: 'root',
			}),
		});

		await app.request(`/api/v1/nodes/${exportNodeName}/tokens`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-API-Key': 'violet-dev-key',
			},
			body: JSON.stringify({
				token: 'color.brand',
				value: '#107C10',
			}),
		});
	});

	it('should export as JSON', async () => {
		const res = await app.request(`/api/v1/export/${exportNodeName}/json`, {
			headers: { 'X-API-Key': 'violet-dev-key' },
		});
		expect(res.status).toBe(200);

		const json = await res.json();
		expect(json.success).toBe(true);
	});

	it('should export as CSS', async () => {
		const res = await app.request(`/api/v1/export/${exportNodeName}/css`, {
			headers: { 'X-API-Key': 'violet-dev-key' },
		});
		expect(res.status).toBe(200);

		const json = await res.json();
		expect(json.success).toBe(true);
	});

	it.each([
		['swift', 'struct VioletTokens'],
		['kotlin', 'object VioletTokens'],
		['dart', 'class VioletTokens'],
	])('should export as %s with the core export command', async (format, marker) => {
		const res = await app.request(`/api/v1/export/${exportNodeName}/${format}`, {
			headers: { 'X-API-Key': 'violet-dev-key' },
		});
		expect(res.status).toBe(200);

		const json = await res.json();
		expect(json.success).toBe(true);
		expect(json.data.format).toBe(format);
		expect(json.data.tokenCount).toBe(1);
		expect(json.data.content).toContain(marker);
	});

	it.each(['json', 'css', 'scss', 'typescript', 'ts', 'swift', 'kotlin', 'dart'])(
		'should return 404 NODE_NOT_FOUND for an unknown node (%s)',
		async (format) => {
			const res = await app.request(`/api/v1/export/no-such-node/${format}`, {
				headers: { 'X-API-Key': 'violet-dev-key' },
			});
			expect(res.status).toBe(404);

			const json = await res.json();
			expect(json.success).toBe(false);
			expect(json.error.code).toBe('NODE_NOT_FOUND');
		},
	);

	it('requires the export:read scope for native formats', async () => {
		const token = `no-export-scope-${Date.now()}`;
		const res = await createApp().request(
			`/api/v1/export/${exportNodeName}/swift`,
			{ headers: { 'X-API-Key': token } },
			{
				ENVIRONMENT: 'production',
				USE_MEMORY_DATABASE: true,
				API_KEYS: createStaticApiKeyStore(token, {
					id: token,
					name: 'Nodes only',
					createdAt: new Date().toISOString(),
					scopes: ['nodes:read'],
				}),
			},
		);
		expect(res.status).toBe(403);
	});
});

describe('Authentication', () => {
	const app = createApp();

	beforeAll(async () => await resetDatabase());

	// Note: In dev mode, auth is relaxed. These tests verify the middleware exists.

	it('should accept dev API key in explicit development mode', async () => {
		const res = await app.request(
			'/api/v1/nodes',
			{ headers: { 'X-API-Key': 'violet-dev-key' } },
			DEV_ENV,
		);
		expect(res.status).toBe(200);
	});

	it('should work without API key in dev mode', async () => {
		const res = await app.request('/api/v1/nodes', undefined, DEV_ENV);
		expect(res.status).toBe(200);
	});

	it('should require a configured key in production mode', async () => {
		const res = await app.request(
			'/api/v1/nodes',
			{
				headers: { 'X-API-Key': 'prod-key' },
			},
			{
				ENVIRONMENT: 'production',
				USE_MEMORY_DATABASE: true,
				API_KEYS: createStaticApiKeyStore('prod-key', {
					id: 'prod-key',
					name: 'Production Key',
					createdAt: new Date().toISOString(),
					scopes: ['*'],
				}),
			},
		);

		expect(res.status).toBe(200);
	});

	it('should reject invalid keys in production mode', async () => {
		const res = await app.request(
			'/api/v1/nodes',
			{
				headers: { 'X-API-Key': 'wrong-key' },
			},
			{
				ENVIRONMENT: 'production',
				USE_MEMORY_DATABASE: true,
				API_KEYS: {
					async getByToken() {
						return null;
					},
				},
			},
		);

		expect(res.status).toBe(401);
	});

	it('should protect export routes outside development mode', async () => {
		const res = await app.request('/api/v1/export/does-not-matter/json', undefined, {
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			API_KEYS: {
				async getByToken() {
					return null;
				},
			},
		});

		expect(res.status).toBe(401);
	});

	it('should protect analyze routes outside development mode', async () => {
		const res = await app.request('/api/v1/analyze/does-not-matter/compliance', undefined, {
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			API_KEYS: {
				async getByToken() {
					return null;
				},
			},
		});

		expect(res.status).toBe(401);
	});

	it('should reject the dev key in preview by default', async () => {
		const res = await app.request(
			'/api/v1/nodes',
			{
				headers: { 'X-API-Key': 'violet-dev-key' },
			},
			{
				ENVIRONMENT: 'preview',
				USE_MEMORY_DATABASE: true,
				VERCEL_ENV: 'preview',
				API_KEYS: {
					async getByToken() {
						return null;
					},
				},
			},
		);

		expect(res.status).toBe(401);
	});

	it('should allow the dev key in preview when explicitly enabled', async () => {
		const res = await app.request(
			'/api/v1/nodes',
			{
				headers: { 'X-API-Key': 'violet-dev-key' },
			},
			{
				ENVIRONMENT: 'preview',
				USE_MEMORY_DATABASE: true,
				VERCEL_ENV: 'preview',
				ALLOW_DEV_API_KEY: 'true',
			},
		);

		expect(res.status).toBe(200);
	});

	it('should refuse ALLOW_DEV_API_KEY in production, unset, and VERCEL_ENV=production vetoed environments', async () => {
		const emptyStore: ApiKeyStore = {
			async getByToken() {
				return null;
			},
		};
		for (const env of [
			{
				ENVIRONMENT: 'production',
				USE_MEMORY_DATABASE: true,
				ALLOW_DEV_API_KEY: 'true',
				API_KEYS: emptyStore,
			},
			{ USE_MEMORY_DATABASE: true, ALLOW_DEV_API_KEY: 'true', API_KEYS: emptyStore },
			{
				ENVIRONMENT: 'preview',
				VERCEL_ENV: 'production',
				USE_MEMORY_DATABASE: true,
				ALLOW_DEV_API_KEY: 'true',
				API_KEYS: emptyStore,
			},
		]) {
			const res = await app.request(
				'/api/v1/nodes',
				{ headers: { 'X-API-Key': 'violet-dev-key' } },
				env,
			);
			expect(res.status).toBe(401);
		}
	});

	it('should enforce read-only scopes on write routes', async () => {
		const res = await app.request(
			'/api/v1/nodes',
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-API-Key': 'read-only-key',
				},
				body: JSON.stringify({
					name: 'scope-test-node',
					type: 'root',
				}),
			},
			{
				ENVIRONMENT: 'production',
				USE_MEMORY_DATABASE: true,
				API_KEYS: createStaticApiKeyStore('read-only-key', {
					id: 'read-only-key',
					name: 'Read Only Key',
					createdAt: new Date().toISOString(),
					scopes: ['nodes:read'],
				}),
			},
		);

		expect(res.status).toBe(403);
	});

	it('still requires a key when preview dev-key support is enabled', async () => {
		const res = await app.request('/api/v1/nodes', undefined, {
			ENVIRONMENT: 'preview',
			USE_MEMORY_DATABASE: true,
			ALLOW_DEV_API_KEY: 'true',
		});
		expect(res.status).toBe(401);
	});

	it('keeps resource scopes isolated and rejects revoked keys', async () => {
		const token = 'isolated-key';
		const data = {
			id: 'isolated-key-id',
			name: 'Isolated key',
			createdAt: new Date().toISOString(),
			scopes: ['nodes:read'],
		};
		const env = {
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			API_KEYS: createStaticApiKeyStore(token, data),
		};
		const headers = { 'X-API-Key': token };
		expect((await app.request('/api/v1/nodes', { headers }, env)).status).toBe(200);
		expect((await app.request('/api/v1/nodes/anything/tokens', { headers }, env)).status).toBe(403);
		expect((await app.request('/api/v1/export/anything/json', { headers }, env)).status).toBe(403);
		const revokedEnv = {
			...env,
			API_KEYS: createStaticApiKeyStore(token, { ...data, revokedAt: new Date().toISOString() }),
		};
		expect((await app.request('/api/v1/nodes', { headers }, revokedEnv)).status).toBe(401);
	});

	it('should allow matching scopes on protected routes', async () => {
		const app = createApp();
		const token = 'scoped-writer-key';
		const env = {
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			API_KEYS: createStaticApiKeyStore(token, {
				id: token,
				name: 'Scoped Writer Key',
				createdAt: new Date().toISOString(),
				scopes: ['nodes:read', 'nodes:write', 'tokens:read', 'tokens:write'],
			}),
		};

		const createRes = await app.request(
			'/api/v1/nodes',
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-API-Key': token,
				},
				body: JSON.stringify({
					name: `scoped-node-${Date.now()}`,
					type: 'root',
				}),
			},
			env,
		);

		expect(createRes.status).toBe(201);
	});
});

describe('Authentication fails closed', () => {
	const app = createApp();

	beforeAll(async () => await resetDatabase());

	const post = (env: Record<string, string> | undefined, key?: string) =>
		app.request(
			'/api/v1/nodes',
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					...(key ? { 'X-API-Key': key } : {}),
				},
				body: JSON.stringify({ name: 'fail-closed-node', type: 'root' }),
			},
			env,
		);

	it.each([
		['no bindings', undefined],
		['empty bindings', {}],
		['empty ENVIRONMENT', { ENVIRONMENT: '' }],
		['empty ENVIRONMENT and VERCEL_ENV', { ENVIRONMENT: '', VERCEL_ENV: '' }],
		['unknown ENVIRONMENT', { ENVIRONMENT: 'staging' }],
	])('rejects unauthenticated writes with %s', async (_label, env) => {
		const res = await post(env);
		expect(res.status).toBe(401);
	});

	it('rejects unauthenticated DELETE when environment is unset', async () => {
		const res = await app.request('/api/v1/nodes/anything', { method: 'DELETE' });
		expect(res.status).toBe(401);
	});

	it('does not accept the dev key when environment is unset', async () => {
		const res = await post({}, 'violet-dev-key');
		expect(res.status).toBe(500); // no key store configured, never a 2xx
	});

	it('does not let ENVIRONMENT=development override a non-development VERCEL_ENV', async () => {
		const res = await post({ ENVIRONMENT: 'development', VERCEL_ENV: 'production' });
		expect(res.status).toBe(401);
	});

	it('maps VERCEL_ENV=development to the dev bypass', async () => {
		const res = await post({ VERCEL_ENV: 'development' });
		expect(res.status).toBe(201);
	});

	it('does not bypass auth for VERCEL_ENV=production or preview', async () => {
		expect((await post({ VERCEL_ENV: 'production' })).status).toBe(401);
		expect((await post({ VERCEL_ENV: 'preview' })).status).toBe(401);
	});
});

describe('Preview environment', () => {
	const app = createApp();
	const previewKeys = createStaticApiKeyStore('preview-key', {
		id: 'preview-key',
		name: 'Preview Key',
		createdAt: new Date().toISOString(),
		scopes: ['*'],
	});

	it('does not accept the hardcoded dev key in preview', async () => {
		const res = await app.request(
			'/api/v1/nodes',
			{ headers: { 'X-API-Key': 'violet-dev-key' } },
			{ ENVIRONMENT: 'preview', VERCEL_ENV: 'preview', API_KEYS: previewKeys },
		);
		expect(res.status).toBe(401);
	});

	it('does not accept the hardcoded dev key in preview without a key store', async () => {
		const res = await app.request(
			'/api/v1/nodes',
			{ headers: { 'X-API-Key': 'violet-dev-key' } },
			{ ENVIRONMENT: 'preview' },
		);
		expect(res.status).toBe(500);
	});

	it('accepts keys from the key store in preview', async () => {
		const res = await app.request(
			'/api/v1/nodes',
			{ headers: { 'X-API-Key': 'preview-key' } },
			{ ENVIRONMENT: 'preview', API_KEYS: previewKeys, USE_MEMORY_DATABASE: true },
		);
		expect(res.status).toBe(200);
	});
});

describe('API key scopes', () => {
	const app = createApp();

	beforeAll(async () => await resetDatabase());

	function envFor(scopes: string[]) {
		return {
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			API_KEYS: createStaticApiKeyStore('scoped-key', {
				id: 'scoped-key',
				name: 'Scoped Key',
				createdAt: new Date().toISOString(),
				scopes,
			}),
		};
	}

	const call = (method: string, scopes: string[], path = '/api/v1/nodes') =>
		app.request(
			path,
			{
				method,
				headers: { 'Content-Type': 'application/json', 'X-API-Key': 'scoped-key' },
				body: ['GET', 'HEAD'].includes(method)
					? undefined
					: JSON.stringify({ name: 'scope-node', type: 'root' }),
			},
			envFor(scopes),
		);

	it('allows GET with a read-only key', async () => {
		expect((await call('GET', ['read'])).status).toBe(200);
	});

	it('rejects POST and DELETE with a read-only key (403)', async () => {
		const post = await call('POST', ['read']);
		expect(post.status).toBe(403);
		const json = await post.json();
		expect(json.success).toBe(false);
		// The registry's code for the same refusal, with the scope it needs and how to get it (#3785)
		expect(json.error).toMatchObject({
			code: 'INSUFFICIENT_SCOPE',
			details: { scopes: ['nodes:write'] },
			suggestion: expect.stringContaining('violet-key-create'),
		});

		expect((await call('DELETE', ['read'], '/api/v1/nodes/scope-node')).status).toBe(403);
		expect((await call('PATCH', ['read'], '/api/v1/nodes/scope-node')).status).toBe(403);
		expect((await call('PUT', ['read'], '/api/v1/nodes/x/tokens/y')).status).toBe(403);
	});

	it('rejects GET with a write-only key', async () => {
		expect((await call('GET', ['write'])).status).toBe(403);
	});

	it('guards the audit log with audit:read, which analyze:read does not grant', async () => {
		expect((await call('GET', ['analyze:read'], '/api/v1/audit')).status).toBe(403);
		expect((await call('GET', ['analyze:read'], '/api/v1/analyze/health')).status).toBe(200);
		expect((await call('GET', ['analyze:read'], '/api/v1/analyze/trends')).status).toBe(200);
		expect((await call('GET', ['audit:read'], '/api/v1/audit')).status).toBe(200);
		expect((await call('GET', ['read'], '/api/v1/audit')).status).toBe(200);
	});

	it('records rule check snapshots only with analyze:write as well as analyze:read', async () => {
		const path = '/api/v1/analyze/snapshots';
		expect((await call('POST', ['analyze:read'], path)).status).toBe(403);
		expect((await call('POST', ['analyze:write'], path)).status).toBe(403);
		expect((await call('POST', ['analyze:read', 'analyze:write'], path)).status).toBe(201);
		expect((await call('POST', ['read', 'write'], path)).status).toBe(201);
	});

	it('reads specimen maps with tokens:read and writes them with tokens:write', async () => {
		// The scope check runs first; with it, the missing node is a 404
		const path = '/api/v1/nodes/no-such-node/specimen';
		expect((await call('GET', ['nodes:read'], path)).status).toBe(403);
		expect((await call('GET', ['tokens:read'], path)).status).toBe(404);
		const put = (scopes: string[]) =>
			app.request(
				path,
				{
					method: 'PUT',
					headers: { 'Content-Type': 'application/json', 'X-API-Key': 'scoped-key' },
					body: JSON.stringify({ map: {}, replace: true }),
				},
				envFor(scopes),
			);
		expect((await put(['tokens:read', 'nodes:write'])).status).toBe(403);
		expect((await put(['tokens:write'])).status).toBe(404);
	});

	it('allows POST with a write key and everything with a wildcard key', async () => {
		expect((await call('POST', ['write'])).status).toBe(201);
		expect((await call('GET', ['*'])).status).toBe(200);
		expect((await call('DELETE', ['*'], '/api/v1/nodes/scope-node')).status).toBe(200);
	});

	it('rejects keys with no scopes', async () => {
		expect((await call('GET', [])).status).toBe(403);
	});
});

describe('Lens follow-up endpoints (#117, #118)', () => {
	const app = createDevApp();
	const headers = { 'Content-Type': 'application/json', 'X-API-Key': 'violet-dev-key' };
	const send = (path: string, method: string, body?: unknown) =>
		app.request(path, {
			method,
			headers,
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});

	beforeAll(async () => {
		await resetDatabase();
		await send('/api/v1/nodes', 'POST', { name: 'lens-root', type: 'root' });
		await send('/api/v1/nodes', 'POST', { name: 'lens-next', parentId: 'lens-root' });
		await send('/api/v1/nodes/lens-root/tokens', 'POST', { token: 'btn.bg', value: '#0F6CBD' });
	});

	it('stores a deprecation plan through POST and PATCH, with warnings', async () => {
		const created = await send('/api/v1/nodes', 'POST', {
			name: 'lens-old',
			parentId: 'lens-root',
			status: 'deprecated',
			sunsetAt: '2027-03-31',
		});
		expect(created.status).toBe(201);
		const createdJson = await created.json();
		expect(createdJson.data.node).toMatchObject({ status: 'deprecated', sunsetAt: '2027-03-31' });
		expect(createdJson.warnings?.[0]?.code).toBe('SUNSET_WITHOUT_REPLACEMENT');

		const patched = await send('/api/v1/nodes/lens-old', 'PATCH', { replacedBy: 'lens-next' });
		expect((await patched.json()).data.node.replacedBy).toBe('lens-next');

		expect((await send('/api/v1/nodes/lens-old', 'PATCH', { sunsetAt: '2027-02-30' })).status).toBe(
			400,
		);
		expect((await send('/api/v1/nodes/lens-old', 'PATCH', { replacedBy: 'missing' })).status).toBe(
			404,
		);

		const health = await (await send('/api/v1/analyze/health?root=lens-root', 'GET')).json();
		expect(health.data.summary.sunsets).toEqual([
			expect.objectContaining({ id: 'lens-old', replacedBy: 'lens-next' }),
		]);
	});

	it('records a snapshot that trends reads back', async () => {
		const recorded = await send('/api/v1/analyze/snapshots?root=lens-root', 'POST');
		expect(recorded.status).toBe(201);
		expect((await recorded.json()).data.snapshot).toMatchObject({ rootId: 'lens-root' });

		const trends = await (
			await send('/api/v1/analyze/trends?root=lens-root&since=1d', 'GET')
		).json();
		expect(trends.data.summary.history.days).toBe(1);
		const off = await (
			await send('/api/v1/analyze/trends?root=lens-root&since=1d&history=false', 'GET')
		).json();
		expect(off.data.summary.history).toBeUndefined();
		expect((await send('/api/v1/analyze/snapshots?root=missing', 'POST')).status).toBe(404);
	});

	it('maps specimen roles through PUT and reads them through GET', async () => {
		const put = await send('/api/v1/nodes/lens-next/specimen', 'PUT', {
			map: { button: { background: 'btn.bg' } },
		});
		expect(put.status).toBe(200);
		expect((await put.json()).data).toMatchObject({ rootId: 'lens-root' });

		const got = await (await send('/api/v1/nodes/lens-next/specimen', 'GET')).json();
		expect(got.data).toMatchObject({ stored: true, map: { button: { background: 'btn.bg' } } });
		expect(got.data.components[0]).toMatchObject({ component: 'button', drawn: true });

		const unknown = await send('/api/v1/nodes/lens-next/specimen', 'PUT', {
			map: { button: { background: 'nope' } },
		});
		expect(unknown.status).toBe(404);
		expect((await unknown.json()).error.code).toBe('TOKEN_NOT_FOUND');
		const badRole = await send('/api/v1/nodes/lens-next/specimen', 'PUT', {
			map: { button: { glow: 'btn.bg' } },
		});
		expect(badRole.status).toBe(400);
	});

	it('documents the new routes and fields in OpenAPI', async () => {
		const spec = await (await app.request('/api/v1/openapi/spec.json')).json();
		expect(spec.paths['/api/v1/nodes/{id}/specimen'].get).toBeDefined();
		expect(spec.paths['/api/v1/nodes/{id}/specimen'].put.requestBody).toBeDefined();
		expect(spec.paths['/api/v1/analyze/snapshots'].post.description).toContain('analyze:write');
		expect(spec.components.schemas.UpdateNodeInput.properties.sunsetAt).toBeDefined();
		expect(spec.components.schemas.CreateNodeInput.properties.replacedBy).toBeDefined();
	});

	it('documents impact pagination, protected nodes, and FORBIDDEN/CONFLICT codes in OpenAPI (#3633)', async () => {
		const spec = await (await app.request('/api/v1/openapi/spec.json')).json();
		expect(spec.components.schemas.UpdateNodeInput.properties.protected).toBeDefined();
		expect(spec.components.schemas.ImpactInput.properties.limit).toBeDefined();
		expect(spec.components.schemas.ImpactInput.properties.offset).toBeDefined();
		expect(
			spec.components.schemas.CommandResult.properties.error.properties.code.description,
		).toContain('FORBIDDEN');
		expect(
			spec.components.schemas.CommandResult.properties.error.properties.code.description,
		).toContain('CONFLICT');
	});
});

describe('Error Handling', () => {
	const app = createApp();

	beforeAll(async () => await resetDatabase());

	it('should return 404 for unknown routes', async () => {
		const res = await app.request('/api/v1/does-not-exist', undefined, DEV_ENV);
		expect(res.status).toBe(404);

		const json = await res.json();
		expect(json.success).toBe(false);
		expect(json.error.code).toBe('NOT_FOUND');
	});

	it('maps HTTP statuses so INTERNAL_ERROR only means a 5xx', () => {
		expect(codeForHttpStatus(429)).toBe('RATE_LIMITED');
		expect(codeForHttpStatus(401)).toBe('UNAUTHORIZED');
		expect(codeForHttpStatus(403)).toBe('FORBIDDEN');
		expect(codeForHttpStatus(503)).toBe('SERVICE_UNAVAILABLE');
		expect(codeForHttpStatus(418)).toBe('BAD_REQUEST');
		expect(codeForHttpStatus(500)).toBe('INTERNAL_ERROR');
		expect(codeForHttpStatus(502)).toBe('INTERNAL_ERROR');
	});

	it('should include request ID in responses', async () => {
		const res = await app.request('/api/v1/health');
		const json = await res.json();

		expect(json.meta).toBeDefined();
		expect(json.meta.requestId).toBeDefined();
		expect(typeof json.meta.requestId).toBe('string');
	});
});

describe('Rate Limiting', () => {
	const app = createApp();

	beforeAll(async () => await resetDatabase());

	it('allows up to the configured limit and rejects the next request', async () => {
		const token = `rate-limit-key-${Date.now()}`;
		const env = {
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			API_KEYS: createStaticApiKeyStore(token, {
				id: token,
				name: 'Rate Limited Key',
				createdAt: new Date().toISOString(),
				scopes: ['nodes:read'],
				rateLimit: 2,
			}),
		};

		const firstRes = await app.request(
			'/api/v1/nodes',
			{
				headers: { 'X-API-Key': token },
			},
			env,
		);
		expect(firstRes.status).toBe(200);
		expect(firstRes.headers.get('X-RateLimit-Remaining')).toBe('1');

		const secondRes = await app.request(
			'/api/v1/nodes',
			{
				headers: { 'X-API-Key': token },
			},
			env,
		);
		expect(secondRes.status).toBe(200);
		expect(secondRes.headers.get('X-RateLimit-Remaining')).toBe('0');

		const thirdRes = await app.request(
			'/api/v1/nodes',
			{
				headers: { 'X-API-Key': token },
			},
			env,
		);
		expect(thirdRes.status).toBe(429);
		expect(Number(thirdRes.headers.get('Retry-After'))).toBeGreaterThan(0);

		const json = await thirdRes.json();
		expect(json.success).toBe(false);
		expect(json.error.code).toBe('RATE_LIMITED');
		expect(json.error.message).toMatch(/Rate limit exceeded/);
	});

	it('applies the shared limit across all protected route groups', async () => {
		const token = `rate-limit-cross-route-${Date.now()}`;
		const env = {
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			API_KEYS: createStaticApiKeyStore(token, {
				id: token,
				name: 'Cross Route Limit Key',
				createdAt: new Date().toISOString(),
				scopes: ['nodes:read', 'export:read', 'analyze:read'],
				rateLimit: 2,
			}),
		};

		const listRes = await app.request(
			'/api/v1/nodes',
			{
				headers: { 'X-API-Key': token },
			},
			env,
		);
		expect(listRes.status).toBe(200);

		const exportRes = await app.request(
			'/api/v1/export/missing-node/json',
			{
				headers: { 'X-API-Key': token },
			},
			env,
		);
		expect(exportRes.status).toBe(404);

		const analyzeRes = await app.request(
			'/api/v1/analyze/missing-node/compliance',
			{
				headers: { 'X-API-Key': token },
			},
			env,
		);
		expect(analyzeRes.status).toBe(429);
	});
});

function toFetchHeaders(raw: Record<string, string | string[] | undefined>): Headers {
	const headers = new Headers();
	for (const [k, v] of Object.entries(raw)) {
		if (typeof v === 'string') headers.set(k, v);
		else if (Array.isArray(v)) headers.set(k, v.join(', '));
	}
	return headers;
}

function startFetchServer(
	fetchFn: (req: Request) => Response | Promise<Response>,
): ReturnType<typeof createServer> {
	return createServer(async (req, res) => {
		try {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
			const url = new URL(req.url ?? '/', 'http://127.0.0.1');
			const headers = toFetchHeaders(req.headers);
			const response = await fetchFn(new Request(url, { method: req.method, headers, body }));
			res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
			res.end(Buffer.from(await response.arrayBuffer()));
		} catch {
			res.writeHead(500);
			res.end('Internal server error');
		}
	});
}

function withDatabaseName(connectionString: string, dbName: string): string {
	const url = new URL(connectionString);
	url.pathname = `/${dbName}`;
	return url.toString();
}

describe('Neon Runtime Path', () => {
	const app = createApp();
	// Only a dedicated test database URL may be targeted; ambient VIOLET_NEON_DATABASE_URL is ignored.
	const baseTestNeonUrl = process.env.VIOLET_TEST_NEON_DATABASE_URL;

	if (process.env.VIOLET_TEST_POSTGRES === 'required' && !baseTestNeonUrl) {
		throw new Error(
			'VIOLET_TEST_POSTGRES=required needs VIOLET_TEST_NEON_DATABASE_URL (or VIOLET_NEON_LOCAL_PROXY=1 with VIOLET_TEST_POSTGRES_URL)',
		);
	}

	describe.skipIf(!baseTestNeonUrl)('with Neon env bindings', () => {
		const disposableDb = `violet_api_test_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
		let neonConnectionString = '';

		beforeAll(async () => {
			await resetDatabase();
			const admin = createNeonPostgresClient(baseTestNeonUrl as string);
			try {
				await admin.query(`CREATE DATABASE ${disposableDb}`);
			} finally {
				await admin.close();
			}
			neonConnectionString = withDatabaseName(baseTestNeonUrl as string, disposableDb);
			await runNeonMigrations(neonConnectionString);
		});

		afterAll(async () => {
			await resetDatabase();
			const admin = createNeonPostgresClient(baseTestNeonUrl as string);
			try {
				await admin.query(`DROP DATABASE IF EXISTS ${disposableDb} WITH (FORCE)`);
			} finally {
				await admin.close();
			}
		});

		it('uses the Neon-backed context path', async () => {
			const nodeName = `neon-api-${Date.now()}`;
			const previewKey = `neon-preview-key-${Date.now()}`;
			const env = {
				ENVIRONMENT: 'preview',
				VERCEL_ENV: 'preview',
				VIOLET_NEON_DATABASE_URL: neonConnectionString as string,
				API_KEY_BOOTSTRAP: [
					{
						token: previewKey,
						data: {
							id: previewKey,
							name: 'Neon Preview Key',
							createdAt: new Date().toISOString(),
							scopes: ['read', 'write'],
						},
					},
				],
			};

			const createRes = await app.request(
				'/api/v1/nodes',
				{
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'X-API-Key': previewKey,
					},
					body: JSON.stringify({
						name: nodeName,
						type: 'root',
					}),
				},
				env,
			);
			expect(createRes.status).toBe(201);

			const tokensRes = await app.request(
				`/api/v1/nodes/${nodeName}/tokens`,
				{
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'X-API-Key': previewKey,
					},
					body: JSON.stringify({
						token: 'color.primary',
						value: '#8844FF',
					}),
				},
				env,
			);
			expect(tokensRes.status).toBe(201);

			const resolveRes = await app.request(
				`/api/v1/nodes/${nodeName}/tokens`,
				{
					headers: { 'X-API-Key': previewKey },
				},
				env,
			);
			expect(resolveRes.status).toBe(200);

			const json = await resolveRes.json();
			expect(json.success).toBe(true);
			expect(json.data.tokens).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						id: 'color.primary',
						value: '#8844FF',
					}),
				]),
			);
		});

		it('uses Neon-backed API keys in production mode', async () => {
			const nodeName = `neon-auth-${Date.now()}`;
			const token = `neon-prod-key-${Date.now()}`;
			const env = {
				ENVIRONMENT: 'production',
				VIOLET_NEON_DATABASE_URL: neonConnectionString as string,
				API_KEY_BOOTSTRAP: [
					{
						token,
						data: {
							id: token,
							name: 'Neon Production Key',
							createdAt: new Date().toISOString(),
							scopes: ['read', 'write'],
						},
					},
				],
			};

			const createRes = await app.request(
				'/api/v1/nodes',
				{
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'X-API-Key': token,
					},
					body: JSON.stringify({
						name: nodeName,
						type: 'root',
					}),
				},
				env,
			);

			expect(createRes.status).toBe(201);
		});

		it('skips a seed the database rejects and keeps the other keys working (#70)', async () => {
			const stamp = Date.now();
			const tokenA = `neon-seed-a-${stamp}`;
			const tokenB = `neon-seed-b-${stamp}`;
			const key = (token: string, id: string) => ({
				token,
				data: { id, name: id, createdAt: new Date().toISOString(), scopes: ['nodes:read'] },
			});
			const envWith = (seeds: ReturnType<typeof key>[]) => ({
				ENVIRONMENT: 'preview',
				VIOLET_NEON_DATABASE_URL: neonConnectionString as string,
				API_KEY_BOOTSTRAP: seeds.map((seed, index) => ({ entry: index + 1, ...seed })),
			});
			const listNodes = (env: object, token: string) =>
				app.request('/api/v1/nodes', { headers: { 'X-API-Key': token } }, env);

			const first = envWith([key(tokenA, `seed-a-${stamp}`)]);
			expect((await listNodes(first, tokenA)).status).toBe(200);

			// A new id reusing key A's token violates the unique token_hash.
			const second = envWith([key(tokenA, `seed-copy-${stamp}`), key(tokenB, `seed-b-${stamp}`)]);
			expect((await listNodes(second, tokenB)).status).toBe(200);
			expect((await listNodes(second, tokenA)).status).toBe(200);

			const health = await app.request('/api/v1/health', {}, second);
			const body = await health.json();
			expect(body.data.status).toBe('degraded');
			expect(body.data.issues).toEqual([
				expect.objectContaining({ code: 'SEED_REJECTED', entry: 1, keyId: `seed-copy-${stamp}` }),
			]);
			expect(JSON.stringify(body)).not.toContain(tokenA);
		});

		it('starts over live HTTP against Postgres and serves /api/v1/nodes/{id}/tokens', async () => {
			await resetDatabase();
			const stamp = Date.now();
			const nodeName = `neon-http-${stamp}`;
			const token = `neon-http-key-${stamp}`;
			const env = {
				ENVIRONMENT: 'preview',
				VERCEL_ENV: 'preview',
				VIOLET_NEON_DATABASE_URL: neonConnectionString as string,
				API_KEY_BOOTSTRAP: [
					{
						token,
						data: {
							id: token,
							name: 'Neon HTTP Key',
							createdAt: new Date().toISOString(),
							scopes: ['read', 'write'],
						},
					},
				],
			};

			const server = startFetchServer((request) => app.fetch(request, env));

			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
			const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			try {
				const healthRes = await fetch(`${baseUrl}/api/v1/health`);
				expect(healthRes.status).toBe(200);
				const healthJson = await healthRes.json();
				expect(healthJson.data.status).toBe('healthy');
				expect(healthJson.data.storage).toBe('neon');

				const createRes = await fetch(`${baseUrl}/api/v1/nodes`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', 'X-API-Key': token },
					body: JSON.stringify({ name: nodeName, type: 'root' }),
				});
				expect(createRes.status).toBe(201);

				const tokenRes = await fetch(`${baseUrl}/api/v1/nodes/${nodeName}/tokens`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', 'X-API-Key': token },
					body: JSON.stringify({ token: 'color.surface', value: '#FFFFFF' }),
				});
				expect(tokenRes.status).toBe(201);

				const resolveRes = await fetch(`${baseUrl}/api/v1/nodes/${nodeName}/tokens`, {
					headers: { 'X-API-Key': token },
				});
				expect(resolveRes.status).toBe(200);
				const resolveJson = await resolveRes.json();
				expect(resolveJson.data.tokens).toEqual(
					expect.arrayContaining([
						expect.objectContaining({ id: 'color.surface', value: '#FFFFFF' }),
					]),
				);
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		});
	});
});
