/** The page's half of a person's own keys (app keys amendment, 5.1; #6509): what the host is asked, and what is made of its answer. */
import { describe, expect, it, vi } from 'vitest';
import { modelKeys } from './model-keys.js';
import { webPorts } from './ports.js';

const BASE = 'http://127.0.0.1:8778/tools/';
const LIST = { version: 1, services: [], apps: [] };

const pageWith = (answer: () => Promise<Response>) => {
	const fetch = vi.fn(async (_url: string, _init: RequestInit) => answer());
	const open = vi.fn();
	return { fetch, open, keys: modelKeys(BASE, { fetch, open } as unknown as Window) };
};

describe('modelKeys', () => {
	it('asks only its own address, under the deployment’s base', async () => {
		const { fetch, open, keys } = pageWith(async () => Response.json(LIST));
		expect(await keys.read()).toEqual({ success: true, data: LIST });
		await keys.choose('image/../x', 'gemini');
		await keys.choose('image', null);
		await keys.remove('gemini');
		expect(fetch.mock.calls.map(([url, init]) => [init.method, url, init.body])).toEqual([
			['GET', `${BASE}api/keys`, undefined],
			['PUT', `${BASE}api/keys/apps/image%2F..%2Fx`, '{"uses":"gemini"}'],
			['PUT', `${BASE}api/keys/apps/image`, '{"uses":null}'],
			['DELETE', `${BASE}api/keys/gemini`, undefined],
		]);
		for (const [, init] of fetch.mock.calls)
			expect(init).toMatchObject({ cache: 'no-store', redirect: 'error' });
		keys.add('openai');
		expect(open.mock.calls).toEqual([
			[`${BASE}api/keys/add/openai`, '_blank', expect.stringContaining('noopener')],
		]);
	});

	it('passes on what the host says went wrong, and has words of its own for no answer', async () => {
		const error = { code: 'KEY_UNREADABLE', message: 'It is locked.', suggestion: 'Unlock it.' };
		expect(
			await pageWith(async () => Response.json({ error }, { status: 503 })).keys.read()
		).toEqual({ success: false, error });
		for (const answer of [
			async () => {
				throw new TypeError('Failed to fetch');
			},
			async () => new Response('<!doctype html>', { status: 200 }),
			async () => Response.json({ version: 2 }),
			async () => Response.json(LIST, { status: 500 }),
		])
			expect(await pageWith(answer).keys.read()).toMatchObject({
				success: false,
				error: { code: 'KEYS_UNAVAILABLE' },
			});
	});

	it('is there only for a host that keeps keys', () => {
		const none = async (): Promise<never> => {
			throw new Error('Not here');
		};
		const ports = (keys?: boolean) =>
			webPorts({} as Document, BASE, null, none, none, false, false, null, keys);
		expect(ports().modelKeys).toBeUndefined();
		expect(ports(true).modelKeys).toBeTypeOf('function');
	});
});
