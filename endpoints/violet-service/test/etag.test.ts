/**
 * Phase C2 tests for deterministic ETag, cache headers, and If-None-Match 304
 * revalidation on GET /api/v1/nodes/:id/tokens.
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { initializeApiCore } from '../src/core.js';
import { computeTokensEtag, ifNoneMatchMatches } from '../src/etag.js';
import { resetDatabase } from '../src/middleware/context.js';

const DEV_ENV = {
	ENVIRONMENT: 'development',
	VIOLET_CORS_ORIGINS: 'https://theme-switcher.example.com',
};

beforeAll(() => {
	initializeApiCore();
});

describe('ETag and If-None-Match helpers', () => {
	it('produces the same weak ETag regardless of token or key insertion order', () => {
		const a = computeTokensEtag({
			nodeId: 'n',
			ancestryChain: ['root'],
			total: 2,
			tokens: [
				{ id: 'b', value: '#222', resolvedAt: 'n', metadata: { z: 1, a: 2 } },
				{ id: 'a', value: '#111', resolvedAt: 'root', metadata: { a: 1 } },
			],
		});
		const b = computeTokensEtag({
			tokens: [
				{ metadata: { a: 1 }, resolvedAt: 'root', value: '#111', id: 'a' },
				{ metadata: { a: 2, z: 1 }, resolvedAt: 'n', value: '#222', id: 'b' },
			],
			total: 2,
			ancestryChain: ['root'],
			nodeId: 'n',
		});

		expect(a).toMatch(/^W\/"[0-9a-f]{64}"$/);
		expect(a).toBe(b);
	});

	it('matches exact, weak, comma-separated, and wildcard If-None-Match values', () => {
		const tag = '"abcdef0123456789"';
		expect(ifNoneMatchMatches(tag, tag)).toBe(true);
		expect(ifNoneMatchMatches(`W/${tag}`, tag)).toBe(true);
		expect(ifNoneMatchMatches(`"other", ${tag}, "third"`, tag)).toBe(true);
		expect(ifNoneMatchMatches('*', tag)).toBe(true);
		expect(ifNoneMatchMatches('"different"', tag)).toBe(false);
		expect(ifNoneMatchMatches(undefined, tag)).toBe(false);
	});
});

describe('GET /api/v1/nodes/:id/tokens ETag and cache headers', () => {
	const app = createApp();

	const call = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
		app.request(
			path,
			{
				method,
				headers: {
					...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
					...headers,
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			},
			DEV_ENV,
		);

	beforeEach(async () => {
		await resetDatabase();
		expect((await call('POST', '/api/v1/nodes', { name: 'base', type: 'root' })).status).toBe(201);
		expect(
			(await call('POST', '/api/v1/nodes', { name: 'dark', type: 'theme', parentId: 'base' }))
				.status,
		).toBe(201);
		expect(
			(
				await call('POST', '/api/v1/nodes/base/tokens', {
					token: 'color.primary',
					value: '#107C10',
				})
			).status,
		).toBe(201);
		expect(
			(
				await call('POST', '/api/v1/nodes/base/tokens', {
					token: 'space.md',
					value: '16px',
				})
			).status,
		).toBe(201);
	});

	afterEach(async () => {
		await resetDatabase();
	});

	it('returns deterministic ETag, Cache-Control, Vary, and answers 304 on matching If-None-Match', async () => {
		const first = await call('GET', '/api/v1/nodes/dark/tokens');
		expect(first.status).toBe(200);
		const etag1 = first.headers.get('ETag');
		expect(etag1).toMatch(/^W\/"[0-9a-f]{64}"$/);
		expect(first.headers.get('Cache-Control')).toBe('private, no-cache');
		expect(first.headers.get('Vary')).toContain('X-API-Key');

		// Repeated unconditional load yields the exact same ETag despite a new X-Request-Id
		const second = await call('GET', '/api/v1/nodes/dark/tokens');
		expect(second.status).toBe(200);
		expect(second.headers.get('ETag')).toBe(etag1);
		expect(second.headers.get('X-Request-Id')).not.toBe(first.headers.get('X-Request-Id'));

		// Conditional load with matching ETag returns 304 Not Modified with empty body
		const notModified = await call('GET', '/api/v1/nodes/dark/tokens', undefined, {
			'If-None-Match': etag1 as string,
		});
		expect(notModified.status).toBe(304);
		expect(await notModified.text()).toBe('');
		expect(notModified.headers.get('ETag')).toBe(etag1);
		expect(notModified.headers.get('Cache-Control')).toBe('private, no-cache');
		expect(notModified.headers.get('Vary')).toContain('X-API-Key');

		// Tag list and strong form also match under RFC 9110 weak comparison
		const bareTag = (etag1 as string).replace(/^W\//, '');
		const weakRes = await call('GET', '/api/v1/nodes/dark/tokens', undefined, {
			'If-None-Match': `"stale", ${bareTag}`,
		});
		expect(weakRes.status).toBe(304);
	});

	it('changes ETag after an inherited or direct write and returns 200 with updated values', async () => {
		const initial = await call('GET', '/api/v1/nodes/dark/tokens');
		const oldEtag = initial.headers.get('ETag') as string;
		expect(oldEtag).toBeTruthy();

		// Write on ancestor `base` changes resolved tokens on descendant `dark`
		const write = await call('PUT', '/api/v1/nodes/base/tokens/color.primary', {
			value: '#0078D4',
		});
		expect(write.status).toBe(200);

		const afterWrite = await call('GET', '/api/v1/nodes/dark/tokens', undefined, {
			'If-None-Match': oldEtag,
		});
		expect(afterWrite.status).toBe(200);
		const newEtag = afterWrite.headers.get('ETag') as string;
		expect(newEtag).toMatch(/^W\/"[0-9a-f]{64}"$/);
		expect(newEtag).not.toBe(oldEtag);

		const body = (await afterWrite.json()) as {
			data: { tokens: Array<{ id: string; value: string }> };
		};
		expect(body.data.tokens.find((t) => t.id === 'color.primary')?.value).toBe('#0078D4');

		// Revalidating with the new ETag returns 304 again
		const revalidated = await call('GET', '/api/v1/nodes/dark/tokens', undefined, {
			'If-None-Match': newEtag,
		});
		expect(revalidated.status).toBe(304);

		// Renaming the node updates sources[].title and invalidates the ETag
		expect((await call('PATCH', '/api/v1/nodes/dark', { name: 'Dark Theme' })).status).toBe(200);
		const afterRename = await call('GET', '/api/v1/nodes/dark/tokens', undefined, {
			'If-None-Match': newEtag,
		});
		expect(afterRename.status).toBe(200);
		expect(afterRename.headers.get('ETag')).not.toBe(newEtag);
	});

	it('varies ETag by filter query and omits ETag on 404', async () => {
		const all = await call('GET', '/api/v1/nodes/dark/tokens');
		const colors = await call('GET', '/api/v1/nodes/dark/tokens?filter=color.*');
		expect(all.status).toBe(200);
		expect(colors.status).toBe(200);
		expect(colors.headers.get('ETag')).not.toBe(all.headers.get('ETag'));

		const missing = await call('GET', '/api/v1/nodes/does-not-exist/tokens');
		expect(missing.status).toBe(404);
		expect(missing.headers.get('ETag')).toBeNull();
	});

	it('allows If-None-Match and exposes ETag in CORS headers for approved origins', async () => {
		const preflight = await call('OPTIONS', '/api/v1/nodes/dark/tokens', undefined, {
			Origin: 'https://theme-switcher.example.com',
			'Access-Control-Request-Method': 'GET',
			'Access-Control-Request-Headers': 'X-API-Key, If-None-Match',
		});
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('If-None-Match');

		const res = await call('GET', '/api/v1/nodes/dark/tokens', undefined, {
			Origin: 'https://theme-switcher.example.com',
		});
		expect(res.status).toBe(200);
		expect(res.headers.get('Access-Control-Expose-Headers')).toContain('ETag');
		const vary = res.headers.get('Vary') ?? '';
		expect(vary).toContain('Origin');
		expect(vary).toContain('X-API-Key');
	});

	it('serves 304 Not Modified over real HTTP and returns updated tokens after a write', async () => {
		const server = createServer(async (req, res) => {
			const url = `http://127.0.0.1${req.url ?? '/'}`;
			const chunks: Buffer[] = [];
			for await (const chunk of req) {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			}
			const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && chunks.length > 0;
			const response = await app.fetch(
				new Request(url, {
					method: req.method,
					headers: req.headers as Record<string, string>,
					body: hasBody ? Buffer.concat(chunks) : undefined,
				}),
				DEV_ENV,
			);
			const headersObj: Record<string, string> = {};
			response.headers.forEach((value, key) => {
				headersObj[key] = value;
			});
			res.writeHead(response.status, headersObj);
			const buf = Buffer.from(await response.arrayBuffer());
			res.end(buf);
		});

		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
		const port = (server.address() as AddressInfo).port;
		const baseUrl = `http://127.0.0.1:${port}`;

		try {
			const res1 = await fetch(`${baseUrl}/api/v1/nodes/dark/tokens`);
			expect(res1.status).toBe(200);
			const etag1 = res1.headers.get('etag');
			expect(etag1).toMatch(/^W\/"[0-9a-f]{64}"$/);

			const res2 = await fetch(`${baseUrl}/api/v1/nodes/dark/tokens`, {
				headers: { 'If-None-Match': etag1 as string },
			});
			expect(res2.status).toBe(304);
			expect(await res2.text()).toBe('');

			const write = await fetch(`${baseUrl}/api/v1/nodes/base/tokens/color.primary`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ value: '#FF5500' }),
			});
			expect(write.status).toBe(200);

			const res3 = await fetch(`${baseUrl}/api/v1/nodes/dark/tokens`, {
				headers: { 'If-None-Match': etag1 as string },
			});
			expect(res3.status).toBe(200);
			const etag3 = res3.headers.get('etag');
			expect(etag3).not.toBe(etag1);
			const json = (await res3.json()) as {
				data: { tokens: Array<{ id: string; value: string }> };
			};
			expect(json.data.tokens.find((t) => t.id === 'color.primary')?.value).toBe('#FF5500');
		} finally {
			await new Promise<void>((resolve, reject) =>
				server.close((err) => (err ? reject(err) : resolve())),
			);
		}
	});
});
