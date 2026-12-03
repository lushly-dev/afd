import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VioletRuntime } from '../client.js';
import type { RuntimeEventData, Token } from '../types.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function tok(id: string, value: Token['value']): Token {
	return { id, value, resolvedAt: 'global' };
}

function okResponse(tokens: Token[]) {
	return {
		ok: true,
		json: () =>
			Promise.resolve({
				success: true,
				data: { tokens, nodeId: 'x', ancestry: [], tokenCount: tokens.length },
			}),
	};
}

const cssVar = (name: string) => document.documentElement.style.getPropertyValue(name);

describe('VioletRuntime caching and document application', () => {
	beforeEach(() => {
		mockFetch.mockReset();
		document.documentElement.removeAttribute('style');
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const make = (overrides: Record<string, unknown> = {}) =>
		new VioletRuntime({ nodeId: 'brand', apiUrl: 'https://api.test.com', ...overrides });

	describe('load() from cache', () => {
		it('serves a fresh cached entry without a request and emits cache:hit, not load', async () => {
			const runtime = make();
			mockFetch.mockResolvedValueOnce(okResponse([tok('color.primary', 'green')]));
			await runtime.load();

			const events: string[] = [];
			for (const type of ['load', 'cache:hit', 'cache:miss', 'cache:update'] as const) {
				runtime.on(type, (event) => events.push(event.type));
			}
			document.documentElement.removeAttribute('style');

			const tokens = await runtime.load();

			expect(mockFetch).toHaveBeenCalledOnce();
			expect(tokens).toEqual([tok('color.primary', 'green')]);
			expect(events).toEqual(['cache:hit']);
			// autoApply still applies cached tokens.
			expect(cssVar('--color-primary')).toBe('green');
		});

		it('refetches once the entry has outlived cacheTtl', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			const runtime = make({ cacheTtl: 60 });
			mockFetch
				.mockResolvedValueOnce(okResponse([tok('color.primary', 'old')]))
				.mockResolvedValueOnce(okResponse([tok('color.primary', 'new')]));
			await runtime.load();

			vi.setSystemTime(Date.now() + 61_000);
			const misses = vi.fn();
			runtime.on('cache:miss', misses);
			await runtime.load();

			expect(mockFetch).toHaveBeenCalledTimes(2);
			expect(misses).toHaveBeenCalledOnce();
			expect(runtime.getValue('color.primary')).toBe('new');
		});

		it('scopes entries by apiUrl regardless of a trailing slash', async () => {
			mockFetch.mockResolvedValueOnce(okResponse([tok('a', '1')]));
			const runtime = make({ apiUrl: 'https://api.test.com/' });
			await runtime.load();

			// Same runtime, same backend: invalidating via the slash-free key works.
			await runtime.invalidateCache();
			mockFetch.mockResolvedValueOnce(okResponse([tok('a', '2')]));
			await runtime.load();

			expect(mockFetch).toHaveBeenCalledTimes(2);
			expect(runtime.getValue('a')).toBe('2');
		});
	});

	describe('preload()', () => {
		it('skips the request when the node is already cached and fresh', async () => {
			const runtime = make();
			mockFetch.mockResolvedValueOnce(okResponse([tok('a', '1')]));
			await runtime.preload('brand-dark');

			await runtime.preload('brand-dark');

			expect(mockFetch).toHaveBeenCalledOnce();
		});

		it('does not touch the current node, tokens or document', async () => {
			const runtime = make();
			mockFetch.mockResolvedValueOnce(okResponse([tok('color.primary', 'red')]));

			await runtime.preload('brand-dark');

			expect(runtime.getCurrentNodeId()).toBe('brand');
			expect(runtime.getAll()).toEqual([]);
			expect(cssVar('--color-primary')).toBe('');
		});

		it('makes the following switchNode a cache hit', async () => {
			const runtime = make();
			mockFetch.mockResolvedValueOnce(okResponse([tok('color.primary', 'red')]));
			await runtime.preload('brand-dark');
			const loads = vi.fn();
			runtime.on('load', loads);

			await runtime.switchNode('brand-dark');

			expect(mockFetch).toHaveBeenCalledOnce();
			expect(loads).not.toHaveBeenCalled();
			expect(cssVar('--color-primary')).toBe('red');
		});

		it('always fetches and never caches when the cache is disabled', async () => {
			const runtime = make({ cacheEnabled: false });
			mockFetch.mockResolvedValue(okResponse([tok('a', '1')]));

			await runtime.preload('brand-dark');
			await runtime.preload('brand-dark');

			expect(mockFetch).toHaveBeenCalledTimes(2);
		});

		it('propagates a failed request', async () => {
			const runtime = make();
			mockFetch.mockResolvedValueOnce({ ok: false, status: 503, statusText: 'Unavailable' });

			await expect(runtime.preload('brand-dark')).rejects.toThrow('HTTP 503: Unavailable');
		});
	});

	describe('invalidateCache() and clearCache()', () => {
		it('invalidates the current node by default', async () => {
			const runtime = make();
			mockFetch.mockResolvedValue(okResponse([tok('a', '1')]));
			await runtime.load();

			await runtime.invalidateCache();
			await runtime.load();

			expect(mockFetch).toHaveBeenCalledTimes(2);
		});

		it('invalidates only the named node', async () => {
			const runtime = make();
			mockFetch.mockResolvedValue(okResponse([tok('a', '1')]));
			await runtime.load();
			await runtime.preload('other');

			await runtime.invalidateCache('other');
			await runtime.load();
			await runtime.preload('other');

			// load() hit the cache; only the invalidated node was refetched.
			expect(mockFetch).toHaveBeenCalledTimes(3);
			expect(mockFetch.mock.calls[2][0]).toBe('https://api.test.com/api/v1/nodes/other/tokens');
		});

		it('clearCache() forces every node to be refetched', async () => {
			const runtime = make();
			mockFetch.mockResolvedValue(okResponse([tok('a', '1')]));
			await runtime.load();
			await runtime.preload('other');

			await runtime.clearCache();
			await runtime.load();
			await runtime.preload('other');

			expect(mockFetch).toHaveBeenCalledTimes(4);
		});
	});

	describe('document application', () => {
		it('prefixes variables with cssPrefix and skips composite values', async () => {
			const runtime = make({ cacheEnabled: false, cssPrefix: 'vi' });
			mockFetch.mockResolvedValueOnce(
				okResponse([
					tok('color.brand.primary', '#107C10'),
					tok('space.md', 16),
					tok('typography.body', { fontFamily: 'Segoe UI', fontSize: 14 }),
				]),
			);

			await runtime.load();

			expect(cssVar('--vi-color-brand-primary')).toBe('#107C10');
			expect(cssVar('--vi-space-md')).toBe('16');
			expect(cssVar('--vi-typography-body')).toBe('');
			expect(cssVar('--color-brand-primary')).toBe('');
		});

		it('does not apply tokens when autoApply is off until asked', async () => {
			const runtime = make({ cacheEnabled: false, autoApply: false });
			mockFetch.mockResolvedValueOnce(okResponse([tok('color.primary', 'blue')]));

			await runtime.load();
			expect(cssVar('--color-primary')).toBe('');

			runtime.applyToDocument();
			expect(cssVar('--color-primary')).toBe('blue');
		});

		it('removeFromDocument() removes only the prefixed variables it set', async () => {
			const runtime = make({ cacheEnabled: false, cssPrefix: 'vi' });
			mockFetch.mockResolvedValueOnce(
				okResponse([tok('color.primary', 'blue'), tok('space.md', 4)]),
			);
			await runtime.load();
			document.documentElement.style.setProperty('--app-own', 'keep');

			runtime.removeFromDocument();

			expect(cssVar('--vi-color-primary')).toBe('');
			expect(cssVar('--vi-space-md')).toBe('');
			expect(cssVar('--app-own')).toBe('keep');
		});

		it('drops variables the new node does not define when switching', async () => {
			const runtime = make({ cacheEnabled: false });
			mockFetch
				.mockResolvedValueOnce(okResponse([tok('color.primary', 'blue'), tok('only.light', 'x')]))
				.mockResolvedValueOnce(okResponse([tok('color.primary', 'navy')]));
			await runtime.load();

			await runtime.switchNode('brand-dark');

			expect(cssVar('--color-primary')).toBe('navy');
			expect(cssVar('--only-light')).toBe('');
		});
	});

	describe('events', () => {
		it('a throwing listener does not break loading or other listeners', async () => {
			const runtime = make({ cacheEnabled: false });
			mockFetch.mockResolvedValueOnce(okResponse([tok('a', '1')]));
			const received: RuntimeEventData[] = [];
			runtime.on('load', () => {
				throw new Error('listener bug');
			});
			runtime.on('load', (event) => received.push(event));

			await expect(runtime.load()).resolves.toHaveLength(1);
			expect(received).toHaveLength(1);
			expect(received[0]).toMatchObject({ type: 'load', nodeId: 'brand' });
		});

		it('reports the target node on cache events during a switch', async () => {
			const runtime = make();
			mockFetch.mockResolvedValueOnce(okResponse([tok('a', '1')]));
			const seen: Array<[string, string]> = [];
			for (const type of ['cache:miss', 'cache:update', 'theme:change'] as const) {
				runtime.on(type, (event) => seen.push([event.type, event.nodeId]));
			}

			await runtime.switchNode('brand-dark');

			expect(seen).toEqual([
				['cache:miss', 'brand-dark'],
				['cache:update', 'brand-dark'],
				['theme:change', 'brand-dark'],
			]);
		});
	});

	describe('fetch failures', () => {
		it('reports UNKNOWN when an unsuccessful response carries no error', async () => {
			const runtime = make({ cacheEnabled: false });
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: () => Promise.resolve({ success: false }),
			});

			await expect(runtime.load()).rejects.toThrow('UNKNOWN: Unknown error');
		});

		it('treats a successful response without data as an error', async () => {
			const runtime = make({ cacheEnabled: false });
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: () =>
					Promise.resolve({ success: true, error: { code: 'EMPTY', message: 'No data' } }),
			});

			await expect(runtime.load()).rejects.toThrow('EMPTY: No data');
		});

		it('passes the underlying error through when no timeout fired', async () => {
			const runtime = make({ cacheEnabled: false });
			const networkError = new TypeError('Failed to fetch');
			mockFetch.mockRejectedValueOnce(networkError);
			const errors = vi.fn();
			runtime.on('load:error', errors);

			await expect(runtime.load()).rejects.toBe(networkError);
			expect(errors.mock.calls[0][0].data).toBe(networkError);
		});

		it('sets no timer when timeout is 0', async () => {
			const runtime = make({ cacheEnabled: false, timeout: 0 });
			const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
			mockFetch.mockResolvedValueOnce(okResponse([tok('a', '1')]));

			await runtime.load();

			expect(setTimeoutSpy).not.toHaveBeenCalled();
			setTimeoutSpy.mockRestore();
		});

		it('encodes the node ID in the request path', async () => {
			const runtime = make({ cacheEnabled: false, nodeId: 'brand/dark mode' });
			mockFetch.mockResolvedValueOnce(okResponse([]));

			await runtime.load();

			expect(mockFetch.mock.calls[0][0]).toBe(
				'https://api.test.com/api/v1/nodes/brand%2Fdark%20mode/tokens',
			);
		});
	});

	describe('init()', () => {
		it('is idempotent', async () => {
			const runtime = make({ cacheEnabled: false });
			await runtime.init();
			await expect(runtime.init()).resolves.toBeUndefined();
		});
	});

	describe('ETag and If-None-Match revalidation', () => {
		function etagResponse(tokens: Token[], etag: string, cacheControl = 'private, no-cache') {
			return {
				ok: true,
				status: 200,
				headers: new Headers({ ETag: etag, 'Cache-Control': cacheControl }),
				json: () =>
					Promise.resolve({
						success: true,
						data: { tokens, nodeId: 'x', ancestry: [], tokenCount: tokens.length },
					}),
			};
		}

		function notModifiedResponse(etag?: string, cacheControl = 'private, no-cache') {
			const headers = new Headers({ 'Cache-Control': cacheControl });
			if (etag) headers.set('ETag', etag);
			return {
				ok: false,
				status: 304,
				statusText: 'Not Modified',
				headers,
				json: () => Promise.reject(new Error('304 has no body')),
			};
		}

		it('stores ETag on load() and revalidates with If-None-Match, reusing cached tokens on 304', async () => {
			const runtime = make();
			mockFetch
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#107C10')], '"v1"'))
				.mockResolvedValueOnce(notModifiedResponse('"v1"'));

			await runtime.load();

			const events: string[] = [];
			for (const type of ['load', 'cache:hit', 'cache:miss', 'cache:update'] as const) {
				runtime.on(type, (event) => events.push(event.type));
			}

			const tokens = await runtime.load();

			expect(mockFetch).toHaveBeenCalledTimes(2);
			expect(mockFetch.mock.calls[0][1].headers).not.toHaveProperty('If-None-Match');
			expect(mockFetch.mock.calls[1][1].headers['If-None-Match']).toBe('"v1"');
			expect(tokens).toEqual([tok('color.primary', '#107C10')]);
			expect(events).toEqual(['cache:hit']);
			expect(cssVar('--color-primary')).toBe('#107C10');
		});

		it('applies updated values and stores the new ETag when revalidation answers 200', async () => {
			const runtime = make();
			mockFetch
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#107C10')], '"v1"'))
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#0078D4')], '"v2"'))
				.mockResolvedValueOnce(notModifiedResponse('"v2"'));

			await runtime.load();
			expect(cssVar('--color-primary')).toBe('#107C10');

			const events: string[] = [];
			for (const type of ['load', 'cache:hit', 'cache:miss', 'cache:update'] as const) {
				runtime.on(type, (event) => events.push(event.type));
			}

			const updated = await runtime.load();
			expect(mockFetch.mock.calls[1][1].headers['If-None-Match']).toBe('"v1"');
			expect(updated).toEqual([tok('color.primary', '#0078D4')]);
			expect(cssVar('--color-primary')).toBe('#0078D4');
			expect(events).toEqual(['cache:miss', 'cache:update', 'load']);

			// Subsequent load sends the updated ETag and gets 304
			await runtime.load();
			expect(mockFetch.mock.calls[2][1].headers['If-None-Match']).toBe('"v2"');
			expect(runtime.getValue('color.primary')).toBe('#0078D4');
		});

		it('revalidates cached nodes with If-None-Match on switchNode()', async () => {
			const runtime = make();
			mockFetch
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#111')], '"light-1"'))
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#222')], '"dark-1"'))
				.mockResolvedValueOnce(notModifiedResponse('"light-1"'))
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#333')], '"dark-2"'));

			await runtime.load();
			await runtime.switchNode('dark');
			expect(cssVar('--color-primary')).toBe('#222');

			// Switch back to 'brand': unchanged -> 304
			await runtime.switchNode('brand');
			expect(mockFetch.mock.calls[2][1].headers['If-None-Match']).toBe('"light-1"');
			expect(cssVar('--color-primary')).toBe('#111');

			// Switch back to 'dark': changed -> 200 with updated value
			await runtime.switchNode('dark');
			expect(mockFetch.mock.calls[3][1].headers['If-None-Match']).toBe('"dark-1"');
			expect(cssVar('--color-primary')).toBe('#333');
		});

		it('stores ETag from preload() and revalidates on switchNode()', async () => {
			const runtime = make();
			mockFetch
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#aaa')], '"p1"'))
				.mockResolvedValueOnce(notModifiedResponse('"p1"'));

			await runtime.preload('brand-dark');
			await runtime.switchNode('brand-dark');

			expect(mockFetch).toHaveBeenCalledTimes(2);
			expect(mockFetch.mock.calls[1][1].headers['If-None-Match']).toBe('"p1"');
			expect(cssVar('--color-primary')).toBe('#aaa');
		});

		it('does not cache responses with Cache-Control: no-store and drops prior cache entries', async () => {
			const runtime = make();
			mockFetch
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#111')], '"v1"'))
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#222')], '"v2"', 'no-store'))
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#333')], '"v3"'));

			await runtime.load();
			await runtime.load();
			await runtime.load();

			expect(mockFetch.mock.calls[1][1].headers['If-None-Match']).toBe('"v1"');
			expect(mockFetch.mock.calls[2][1].headers).not.toHaveProperty('If-None-Match');
			expect(runtime.getValue('color.primary')).toBe('#333');
		});

		it('propagates errors during revalidation and rejects unexpected 304 without If-None-Match', async () => {
			const runtime = make();
			mockFetch
				.mockResolvedValueOnce(notModifiedResponse('"unexpected"'))
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#111')], '"v1"'))
				.mockRejectedValueOnce(new TypeError('Failed to fetch'));

			await expect(runtime.load()).rejects.toThrow('HTTP 304');

			await runtime.load();
			await expect(runtime.load()).rejects.toThrow('Failed to fetch');
		});

		it('still revalidates an expired ETag entry with If-None-Match and reuses tokens on 304', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			const runtime = make({ cacheTtl: 60 });
			mockFetch
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#107C10')], '"v1"'))
				.mockResolvedValueOnce(notModifiedResponse('"v1"'));

			await runtime.load();
			vi.setSystemTime(Date.now() + 120_000);

			const hits = vi.fn();
			runtime.on('cache:hit', hits);
			const tokens = await runtime.load();

			expect(mockFetch).toHaveBeenCalledTimes(2);
			expect(mockFetch.mock.calls[1][1].headers['If-None-Match']).toBe('"v1"');
			expect(tokens).toEqual([tok('color.primary', '#107C10')]);
			expect(hits).toHaveBeenCalledOnce();
		});

		function limitedResponse() {
			return {
				ok: false,
				status: 429,
				statusText: 'Too Many Requests',
				headers: new Headers({ 'Retry-After': '30' }),
				json: () =>
					Promise.resolve({
						success: false,
						error: { code: 'RATE_LIMITED', message: 'Rate limit exceeded' },
					}),
			};
		}

		it("falls back to the cached copy when a page's key is limited (429), and asks again next time", async () => {
			const runtime = make();
			mockFetch
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#107C10')], '"v1"'))
				.mockResolvedValueOnce(limitedResponse())
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#222')], '"v2"'));

			await runtime.load();
			const hits: RuntimeEventData[] = [];
			const errors = vi.fn();
			runtime.on('cache:hit', (event) => hits.push(event));
			runtime.on('load:error', errors);

			const limited = await runtime.load();
			expect(limited).toEqual([tok('color.primary', '#107C10')]);
			expect(cssVar('--color-primary')).toBe('#107C10');
			expect(errors).not.toHaveBeenCalled();
			expect(hits.map((event) => event.data)).toEqual([
				{ tokens: [tok('color.primary', '#107C10')], limited: true },
			]);

			// The cached copy keeps its ETag, so the next load revalidates as before
			await runtime.load();
			expect(mockFetch.mock.calls[2][1].headers['If-None-Match']).toBe('"v1"');
			expect(runtime.getValue('color.primary')).toBe('#222');
		});

		it('keeps the cached copy on a limited preload() and switches to it', async () => {
			const runtime = make();
			mockFetch
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#111')], '"dark-v1"'))
				.mockResolvedValueOnce(limitedResponse())
				.mockResolvedValueOnce(limitedResponse());

			await runtime.preload('dark');
			await expect(runtime.preload('dark')).resolves.toBeUndefined();
			await runtime.switchNode('dark');
			expect(runtime.getValue('color.primary')).toBe('#111');
		});

		it('still fails a limited request when nothing is cached', async () => {
			const runtime = make();
			const errors = vi.fn();
			runtime.on('load:error', errors);
			mockFetch.mockResolvedValueOnce(limitedResponse());
			await expect(runtime.load()).rejects.toThrow('429');
			expect(errors).toHaveBeenCalledOnce();
		});

		it('evicts the cached entry when a 304 response carries Cache-Control: no-store', async () => {
			const runtime = make();
			mockFetch
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#111')], '"v1"'))
				.mockResolvedValueOnce(notModifiedResponse('"v1"', 'no-store'))
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#222')], '"v2"'));

			await runtime.load();
			await runtime.load();
			await runtime.load();

			expect(mockFetch.mock.calls[1][1].headers['If-None-Match']).toBe('"v1"');
			expect(mockFetch.mock.calls[2][1].headers).not.toHaveProperty('If-None-Match');
			expect(runtime.getValue('color.primary')).toBe('#222');
		});

		it('does not let a delayed same-node 304 overwrite a newer cached 200 value and ETag', async () => {
			const runtime = make();
			mockFetch.mockResolvedValueOnce(etagResponse([tok('color.primary', '#111')], '"v1"'));
			await runtime.load();

			let resolveSlow!: (value: unknown) => void;
			const slowPromise = new Promise((resolve) => {
				resolveSlow = resolve;
			});

			mockFetch
				.mockImplementationOnce(() => slowPromise)
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#222')], '"v2"'))
				.mockResolvedValueOnce(notModifiedResponse('"v2"'));

			const firstRevalidation = runtime.load();
			// Let firstRevalidation advance past readCache and start fetch
			await Promise.resolve();
			await Promise.resolve();

			const newerLoad = runtime.load();
			await newerLoad;
			expect(runtime.getValue('color.primary')).toBe('#222');

			// Delayed 304 for v1 resolves after v2 was already cached
			resolveSlow(notModifiedResponse('"v1"'));
			await firstRevalidation;

			// Next load must still hold v2 in cache and send If-None-Match: "v2"
			await runtime.load();
			expect(mockFetch.mock.calls[3][1].headers['If-None-Match']).toBe('"v2"');
			expect(runtime.getValue('color.primary')).toBe('#222');
		});

		it('preserves call order when an earlier async readCache resolves after a newer load starts', async () => {
			const runtime = make();
			mockFetch.mockResolvedValueOnce(etagResponse([tok('color.primary', '#111')], '"v1"'));
			await runtime.load();

			// Delay only the first cache read so a second load starts and finishes first
			const cache = (runtime as unknown as { cache: { get: (k: string) => Promise<unknown> } })
				.cache;
			const realGet = cache.get.bind(cache);
			let releaseFirstRead!: () => void;
			const firstReadGate = new Promise<void>((resolve) => {
				releaseFirstRead = resolve;
			});
			let intercepted = false;
			vi.spyOn(cache, 'get').mockImplementation(async (key: string) => {
				if (!intercepted) {
					intercepted = true;
					await firstReadGate;
				}
				return realGet(key);
			});

			mockFetch
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#222')], '"v2"'))
				.mockResolvedValueOnce(etagResponse([tok('color.primary', '#111')], '"v1"'))
				.mockResolvedValueOnce(notModifiedResponse('"v2"'));

			const olderLoad = runtime.load();
			const newerLoad = runtime.load();
			await newerLoad;
			expect(runtime.getValue('color.primary')).toBe('#222');

			releaseFirstRead();
			await olderLoad;

			// Cache must retain v2 even though olderLoad's readCache finished after newerLoad
			await runtime.load();
			expect(mockFetch.mock.calls[3][1].headers['If-None-Match']).toBe('"v2"');
			expect(runtime.getValue('color.primary')).toBe('#222');
		});
	});
});
