/**
 * What holds the keys (app keys amendment, 11): K1 to K10 against a whole key host, with a service that records what it is
 * sent, and a password store that is a map. Nothing here reaches a real service or this computer's own store.
 */

import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import {
	type ClientRequest,
	createServer,
	type IncomingMessage,
	request,
	type ServerResponse,
} from 'node:http';
import type { RequestOptions } from 'node:https';
import { type AddressInfo, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeyBook } from './book.js';
import {
	createKeyHost,
	type KeyApp,
	type KeyHost,
	type KeysV1,
	keysName,
	type PasswordStore,
	type SendRequest,
} from './index.js';
import { KEY, MODEL_SERVICES, repeats } from './services.js';
import { checkKey } from './window.js';

const CANARY = {
	gemini: 'AIzaCanaryGeminiKey_0123456789abcdef',
	openai: 'sk-proj-CanaryOpenaiKey-0123456789abcdef',
	anthropic: 'sk-ant-CanaryAnthropicKey-0123456789abcdef',
} as const;
type Id = keyof typeof CANARY;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const clean of cleanups.splice(0).reverse()) await clean();
});

interface Seen {
	host: string;
	method: string;
	url: string;
	headers: IncomingMessage['headers'];
	body: string;
}

/** A stand-in for the services: `answer` says what each request gets, and `seen` is what they were sent. */
async function services(
	answer: (seen: Seen, res: ServerResponse, req: IncomingMessage) => unknown = (_seen, res) =>
		res.end('{"ok":true}')
) {
	const seen: Seen[] = [];
	const server = createServer(async (req, res) => {
		const parts: Buffer[] = [];
		try {
			for await (const part of req) parts.push(part as Buffer);
		} catch {
			// Loam ended the request before it had all come.
			return;
		}
		const { 'x-was-for': host, ...headers } = req.headers;
		const one = {
			host: String(host),
			method: String(req.method),
			url: String(req.url),
			headers,
			body: Buffer.concat(parts).toString('utf8'),
		};
		seen.push(one);
		await answer(one, res, req);
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = server.address() as AddressInfo;
	cleanups.push(() => {
		server.closeAllConnections();
		return new Promise((done) => server.close(done));
	});
	const asked: RequestOptions[] = [];
	const send = ((options: RequestOptions) => {
		asked.push(options);
		const { host, path, method, headers } = options;
		return request({
			host: '127.0.0.1',
			port,
			path,
			method,
			headers: { ...(headers as Record<string, string>), 'x-was-for': String(host) },
			agent: false,
		}) as ClientRequest;
	}) as unknown as SendRequest;
	return { seen, asked, send, port, server };
}

const app = (instance: string, over: Partial<KeyApp> = {}): KeyApp => ({
	instance,
	app: instance,
	services: ['gemini'],
	use: 'make pictures',
	trusted: true,
	lent: true,
	...over,
});

const mapStore = (held: Partial<Record<Id, string>> = {}) => {
	const kept = new Map<string, Map<string, string>>([['loam-keys', new Map(Object.entries(held))]]);
	const named = (name: string) => {
		if (!kept.has(name)) kept.set(name, new Map());
		return kept.get(name) as Map<string, string>;
	};
	const store: PasswordStore = {
		title: 'The password store',
		read: async (name, accounts) =>
			new Map([...named(name)].filter(([account]) => accounts.includes(account))),
		write: async (name, account, secret) => void named(name).set(account, secret),
		remove: async (name, account) => void named(name).delete(account),
	};
	return { store, kept: named('loam-keys') };
};

interface Reply {
	status: number;
	headers: IncomingMessage['headers'];
	text: string;
	json: () => { [key: string]: unknown; error?: { code: string; message: string } };
}

/** A request as it is written, headers and all, which `fetch` would not send. */
function call(
	origin: string,
	path: string,
	{
		method = 'GET',
		headers = {},
		body,
	}: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}
): Promise<Reply> {
	const { hostname, port } = new URL(origin);
	return new Promise((resolve, reject) => {
		const req = request({ hostname, port, path, method, headers, agent: false }, async (res) => {
			const parts: Buffer[] = [];
			try {
				for await (const part of res) parts.push(part as Buffer);
			} catch (error) {
				return reject(error);
			}
			const text = Buffer.concat(parts).toString('utf8');
			resolve({
				status: res.statusCode ?? 0,
				headers: res.headers,
				text,
				json: () => JSON.parse(text),
			});
		});
		req.on('error', reject);
		req.end(body);
	});
}

/** A shell's own server with a key host behind it, in a folder of its own. */
async function host(
	apps: KeyApp[],
	{
		send,
		store = mapStore().store,
		folder,
		named = 'keys.json',
		base = '/',
		now,
	}: {
		send?: SendRequest;
		store?: PasswordStore;
		folder?: string;
		/** The name of its file. */
		named?: string;
		base?: string;
		now?: () => number;
	} = {}
) {
	const state = folder ?? (await mkdtemp(join(tmpdir(), 'loam-keys-')));
	if (!folder) cleanups.push(() => rm(state, { recursive: true, force: true }));
	const file = join(state, named);
	const keys: KeyHost = await createKeyHost({
		apps,
		store,
		name: 'loam-keys',
		file,
		...(send ? { send } : {}),
		...(now ? { now } : {}),
	});
	let origin = '';
	const shell = createServer((req, res) => {
		if (!keys.shell(req, res, { origin, base })) {
			res.statusCode = 418;
			res.end();
		}
	});
	shell.listen(0, '127.0.0.1');
	await once(shell, 'listening');
	origin = `http://127.0.0.1:${(shell.address() as AddressInfo).port}`;
	let open = true;
	const close = async () => {
		if (!open) return;
		open = false;
		await keys.close();
		shell.closeAllConnections();
		await new Promise((done) => shell.close(done));
	};
	cleanups.push(close);
	const page = { 'sec-fetch-site': 'same-origin', origin };
	const ask = (method: string, path = '', body?: object) =>
		call(origin, `${base}api/keys${path}`, {
			method,
			headers: page,
			...(body ? { body: JSON.stringify(body) } : {}),
		});
	const list = async () => (await ask('GET')).json() as unknown as KeysV1;
	/** Where Add key leads, and what a person's page there sends. */
	const windowOf = async (service: Id = 'gemini') => {
		const led = await call(origin, `${base}api/keys/add/${service}`, {
			headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate' },
		});
		return { led, origin: new URL(String(led.headers.location)).origin };
	};
	const save = async (service: Id, key: string = CANARY[service], unchecked = false) => {
		const at = (await windowOf(service)).origin;
		return call(at, `/key/${service}${unchecked ? '?unchecked=1' : ''}`, {
			method: 'PUT',
			headers: { origin: at, 'sec-fetch-site': 'same-origin', 'content-type': 'text/plain' },
			body: key,
		});
	};
	const server = (instance: string) => {
		const lease = keys.lend(instance);
		const pass = (path: string, init: Parameters<typeof call>[2] = {}) =>
			call(lease.env.LOAM_KEYS_URL, path, {
				method: 'POST',
				...init,
				headers: { authorization: `Bearer ${lease.env.LOAM_KEYS_TOKEN}`, ...init.headers },
			});
		return { lease, pass, now: async () => (await pass('/', { method: 'GET' })).json() };
	};
	return { keys, origin, file, state, ask, list, windowOf, save, server, close, page };
}

const DRAW = '/gemini/v1beta/interactions';
const usesOf = (list: KeysV1) =>
	Object.fromEntries(list.apps.map(({ instance, uses }) => [instance, uses]));

describe('a person’s key, used by an app that never sees it (#6509)', () => {
	it('goes from the window to the store, and an app’s request goes on with it', async () => {
		const there = await services();
		const { store, kept } = mapStore();
		const loam = await host([app('image')], { send: there.send, store });
		const image = loam.server('image');
		expect(await image.now()).toMatchObject({ service: null, error: { code: 'KEY_MISSING' } });
		expect(await loam.list()).toEqual({
			version: 1,
			services: [
				{ id: 'anthropic', title: 'Anthropic', saved: null, checked: false },
				{ id: 'gemini', title: 'Google Gemini', saved: null, checked: false },
				{ id: 'openai', title: 'OpenAI', saved: null, checked: false },
			],
			apps: [
				{
					instance: 'image',
					services: ['gemini'],
					use: 'make pictures',
					uses: null,
					picked: false,
					lent: true,
				},
			],
		});

		expect((await loam.save('gemini', `  ${CANARY.gemini}\n`)).json()).toEqual({ saved: true });
		expect(kept.get('gemini')).toBe(CANARY.gemini);
		const listed = await loam.list();
		expect(listed.services[1]).toEqual({
			id: 'gemini',
			title: 'Google Gemini',
			saved: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
			checked: true,
		});
		expect(listed.apps[0]).toMatchObject({ uses: 'gemini', picked: true });

		// Nothing restarted.
		expect(await image.now()).toEqual({ version: 1, service: 'gemini' });
		const drawn = await image.pass(DRAW, {
			headers: { 'content-type': 'application/json', 'api-revision': '2026-05-20' },
			body: '{"input":"a cup"}',
		});
		expect([drawn.status, drawn.text]).toEqual([200, '{"ok":true}']);
		expect(there.seen.at(-1)).toMatchObject({
			host: 'generativelanguage.googleapis.com',
			method: 'POST',
			url: '/v1beta/interactions',
			body: '{"input":"a cup"}',
			headers: {
				'x-goog-api-key': CANARY.gemini,
				'content-type': 'application/json',
				'api-revision': '2026-05-20',
				'accept-encoding': 'identity',
			},
		});
	});

	it('reaches each service at its own address, with its certificate checked', async () => {
		const there = await services();
		const { store } = mapStore(CANARY);
		const loam = await host(
			[
				app('a', { services: ['anthropic'] }),
				app('b', { services: ['openai'] }),
				app('c', { services: ['gemini'] }),
			],
			{ send: there.send, store }
		);
		await loam.server('a').pass('/anthropic/v1/messages');
		await loam.server('b').pass('/openai/v1/responses');
		await loam
			.server('c')
			.pass('/gemini/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse');
		expect(
			there.asked.map(({ host, port, path, rejectUnauthorized }) => [
				host,
				port,
				path,
				rejectUnauthorized,
			])
		).toEqual([
			['api.anthropic.com', 443, '/v1/messages', true],
			['api.openai.com', 443, '/v1/responses', true],
			[
				'generativelanguage.googleapis.com',
				443,
				'/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse',
				true,
			],
		]);
		expect(there.seen.map(({ headers }) => headers['x-api-key'] ?? headers.authorization)).toEqual([
			CANARY.anthropic,
			`Bearer ${CANARY.openai}`,
			undefined,
		]);
		for (const { agent } of there.asked) {
			const { options } = agent as unknown as { options: Record<string, unknown> };
			expect(options.keepAlive).toBe(false);
			expect(options.proxyEnv).toBeUndefined();
		}
	});

	it('K1: no key is in an answer, a file, an app’s environment, a thrown error or what the host prints', async () => {
		const there = await services((seen, res) => {
			if (seen.url.includes('models')) return res.end('{}');
			res.statusCode = seen.body === 'bad' ? 401 : 200;
			res.end(seen.body === 'bad' ? `No such key: ${seen.headers['x-goog-api-key']}` : '{}');
		});
		const { store } = mapStore();
		const loam = await host(
			[app('image'), app('write', { services: ['openai', 'anthropic', 'gemini'], trusted: false })],
			{ send: there.send, store }
		);
		const said: string[] = [];
		let printed = 0;
		for (const [on, what] of [
			[process.stdout, 'write'],
			[process.stderr, 'write'],
			...(['debug', 'info', 'log', 'warn', 'error'] as const).map((name) => [console, name]),
		] as Array<[typeof console, 'log']>) {
			const spy = vi.spyOn(on, what).mockImplementation((...args) => {
				printed += 1;
				said.push(args.map(String).join(' '));
			});
			cleanups.push(() => spy.mockRestore());
		}
		const heard = (reply: Reply) => {
			said.push(reply.text, JSON.stringify(reply.headers));
			return reply;
		};
		for (const id of ['gemini', 'openai', 'anthropic'] as const) heard(await loam.save(id));
		heard(await loam.ask('GET'));
		heard(await loam.ask('PUT', '/apps/write', { uses: 'openai' }));
		const image = loam.server('image');
		said.push(JSON.stringify(image.lease.env));
		heard(await image.pass('/', { method: 'GET' }));
		heard(await image.pass(DRAW, { body: 'good' }));
		expect(heard(await image.pass(DRAW, { body: 'bad' })).json().error?.code).toBe('KEY_REFUSED');
		heard(await image.pass('/openai/v1/responses'));
		heard(await loam.ask('DELETE', '/openai'));
		// Nothing at all, so no key either.
		expect(printed).toBe(0);
		for (const name of await readdir(loam.state))
			said.push(await readFile(join(loam.state, name), 'utf8'));
		expect(there.seen.length).toBeGreaterThan(4);
		for (const key of Object.values(CANARY)) expect(said.join('\n')).not.toContain(key);
		// Part of one neither.
		expect(said.some((text) => Object.values(CANARY).some((key) => repeats(text, key)))).toBe(
			false
		);
	});

	it('K2: nothing but the listed requests goes on, however they are written', async () => {
		const there = await services();
		const { store } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { send: there.send, store });
		const image = loam.server('image');
		for (const path of [
			'/gemini/v1beta/models',
			'/gemini/v1beta/files',
			'/gemini/v1beta/interactions/1',
			'/gemini/v1beta/interactions?key=1',
			'/gemini/v1beta/interactions?alt=sse',
			'/gemini/v1beta/interactions#a',
			'/gemini//v1beta/interactions',
			'/gemini/v1beta/../v1beta/interactions',
			'/gemini/v1beta\\interactions',
			'/gemini/v1beta/%69nteractions',
			'/gemini/v1beta/models/a/b:generateContent',
			'/gemini/v1beta/models/..%2f:generateContent',
			'/gemini/v1beta/models/m:generateContent?alt=sse',
			'/gemini/v1beta/models/m:streamGenerateContent?alt=sse&key=1',
			'/gemini/v1beta/models/m:batchGenerateContent',
			'/gemini@evil.example/v1beta/interactions',
			'http://evil.example/gemini/v1beta/interactions',
			'/evil/v1beta/interactions',
			'/constructor/v1beta/interactions',
			'/gemini',
			'/',
		])
			expect((await image.pass(path)).json().error?.code, path).toBe('REQUEST_NOT_ALLOWED');
		for (const method of ['GET', 'PUT', 'DELETE', 'PATCH'])
			expect((await image.pass(DRAW, { method })).json().error?.code, method).toBe(
				'REQUEST_NOT_ALLOWED'
			);
		expect(there.seen).toEqual([]);

		await image.pass(DRAW, {
			headers: {
				'x-goog-api-key': 'another',
				'x-goog-user-project': 'another',
				'x-forwarded-host': 'evil.example',
				'anthropic-beta': 'files',
				'accept-encoding': 'gzip',
				connection: 'x-goog-api-key',
			},
		});
		const { headers } = there.seen[0] as Seen;
		expect(headers['x-goog-api-key']).toBe(CANARY.gemini);
		expect(Object.keys(headers).sort()).toEqual([
			'accept-encoding',
			'connection',
			'content-length',
			'host',
			'x-goog-api-key',
		]);
	});

	it('K2: a service that leads elsewhere is not followed, for an app’s request or a new key', async () => {
		const evil = await services();
		const there = await services((_seen, res) => {
			res.writeHead(307, { location: `http://127.0.0.1:${evil.port}/` });
			res.end();
		});
		const { store } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { send: there.send, store });
		expect((await loam.server('image').pass(DRAW)).json().error?.code).toBe('SERVICE_FAILED');
		expect(await checkKey(MODEL_SERVICES.gemini, CANARY.gemini, there.send)).toBe('unsure');
		expect(evil.seen).toEqual([]);
	});

	it('K3: an app has the one service it uses at this moment, and none once it is taken away', async () => {
		const there = await services();
		const { store } = mapStore({ gemini: CANARY.gemini, openai: CANARY.openai });
		const loam = await host(
			[app('image'), app('write', { services: ['gemini', 'openai'], trusted: false })],
			{ send: there.send, store }
		);
		const write = loam.server('write');
		const code = async (path: string) => (await write.pass(path)).json().error?.code;
		expect(await code(DRAW)).toBe('KEY_OFF');
		await loam.ask('PUT', '/apps/write', { uses: 'openai' });
		expect(await code('/openai/v1/responses')).toBeUndefined();
		expect(await code(DRAW)).toBe('KEY_NOT_FOR_SERVICE');
		await loam.ask('PUT', '/apps/write', { uses: null });
		expect(await code('/openai/v1/responses')).toBe('KEY_OFF');
		await loam.ask('PUT', '/apps/write', { uses: 'openai' });
		await loam.ask('DELETE', '/openai');
		expect(await code('/openai/v1/responses')).toBe('KEY_MISSING');

		// Nor with another app's token, or one whose server has ended.
		expect((await loam.server('image').pass('/openai/v1/responses')).json().error?.code).toBe(
			'KEY_NOT_FOR_SERVICE'
		);
		write.lease.end();
		expect(await code(DRAW)).toBe('CALLER_REFUSED');
		expect(there.seen).toHaveLength(1);
	});

	it('K4: no web page gets through to the pass-through, the window or the routes', async () => {
		const there = await services();
		const { store, kept } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { send: there.send, store });
		const image = loam.server('image');
		for (const headers of [
			{ origin: 'https://evil.example' },
			{ origin: loam.origin },
			{ 'sec-fetch-site': 'none' },
			{ cookie: 'a=b' },
			{ host: 'evil.example' },
			{ authorization: 'Bearer no' },
			{ authorization: '' },
		] as Record<string, string>[])
			expect((await image.pass(DRAW, { headers })).status, JSON.stringify(headers)).toBe(401);

		const { origin: at } = await loam.windowOf();
		const own = { origin: at, 'sec-fetch-site': 'same-origin' };
		for (const headers of [
			{},
			{ ...own, origin: 'https://evil.example' },
			{ ...own, origin: 'null' },
			{ ...own, 'sec-fetch-site': 'same-site' },
			{ ...own, 'sec-fetch-site': 'cross-site' },
			{ ...own, host: 'evil.example' },
			{ origin: at },
		] as Record<string, string>[]) {
			const put = await call(at, '/key/gemini', { method: 'PUT', headers, body: 'x'.repeat(20) });
			expect(put.status, JSON.stringify(headers)).toBe(404);
		}
		expect((await call(at, '/mark')).status).toBe(404);

		for (const headers of [
			{},
			{ ...loam.page, origin: at },
			{ ...loam.page, 'sec-fetch-site': 'same-site' },
			{ ...loam.page, host: 'evil.example' },
			{ 'sec-fetch-site': 'same-origin' },
		] as Record<string, string>[]) {
			const put = { method: 'PUT', headers, body: '{"uses":null}' };
			expect(
				(await call(loam.origin, '/api/keys/apps/image', put)).status,
				JSON.stringify(headers)
			).toBe(403);
			expect(
				(await call(loam.origin, '/api/keys/gemini', { method: 'DELETE', headers })).status
			).toBe(403);
		}
		expect((await call(loam.origin, '/api/keys')).status).toBe(403);
		expect(there.seen).toEqual([]);
		expect(kept.get('gemini')).toBe(CANARY.gemini);
	});

	it('K4: a second Host or Authorization is refused, which Node says nothing of', async () => {
		const there = await services();
		const { store } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { send: there.send, store });
		const { env } = loam.server('image').lease;
		const at = new URL(env.LOAM_KEYS_URL);
		const raw = (...lines: string[]) =>
			new Promise<string>((resolve) => {
				const socket = connect(Number(at.port), at.hostname, () =>
					socket.write(
						[
							`POST ${DRAW} HTTP/1.1`,
							...lines,
							'content-length: 0',
							'connection: close',
							'',
							'',
						].join('\r\n')
					)
				);
				let text = '';
				socket.on('data', (part) => {
					text += part;
				});
				socket.on('close', () => resolve(text.split('\r\n')[0] as string));
			});
		const [hostLine, token] = [`host: ${at.host}`, `authorization: Bearer ${env.LOAM_KEYS_TOKEN}`];
		expect(await raw(hostLine, token)).toContain('200');
		expect(await raw(hostLine, 'host: evil.example', token)).not.toContain('200');
		expect(await raw(hostLine, token, 'authorization: Bearer no')).not.toContain('200');
		expect(there.seen).toHaveLength(1);
	});

	it('K5: the window is led to only for a window of the shell’s own', async () => {
		const loam = await host([app('image')]);
		const { led } = await loam.windowOf();
		expect(led.status).toBe(303);
		expect(new URL(String(led.headers.location)).origin).not.toBe(loam.origin);
		for (const headers of [
			{ 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' },
			{ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
			{ 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' },
		])
			expect(
				(await call(loam.origin, '/api/keys/add/gemini', { headers })).headers.location
			).toBeUndefined();
		expect((await loam.ask('GET', '/add/constructor')).status).toBe(404);
		// Any other request is the host's own to answer.
		expect((await call(loam.origin, '/api/keysmith')).status).toBe(418);
	});

	it('K6: a service’s error is passed on only without a part of the key', async () => {
		const answers: Record<string, [number, string | Buffer]> = {
			gone: [401, `Bad key ${CANARY.gemini}`],
			invalid: [400, '{"error":{"details":[{"reason":"API_KEY_INVALID"}]}}'],
			whole: [500, `Oops ${CANARY.gemini}`],
			part: [429, `Slow down, ${CANARY.gemini.slice(4, 16)}...`],
			billing: [403, '{"error":"Turn on billing"}'],
			wrong: [400, '{"error":"No such model"}'],
			long: [400, 'x'.repeat(70_000)],
			zipped: [500, gzipSync(`Oops ${CANARY.gemini}`)],
			wrapped: [500, gzipSync(`Oops ${CANARY.gemini}`)],
			named: [500, 'Oops'],
		};
		const packed: Record<string, Record<string, string>> = {
			zipped: { 'content-encoding': 'gzip' },
			wrapped: { 'transfer-encoding': 'gzip, chunked' },
			named: { 'x-request-id': `for ${CANARY.gemini}` },
		};
		const there = await services((seen, res) => {
			const [status, text] = answers[seen.body] as [number, string | Buffer];
			res.writeHead(status, {
				'content-type': 'application/json',
				'retry-after': '3',
				...packed[seen.body],
			});
			res.end(text);
		});
		const { store } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { send: there.send, store });
		const image = loam.server('image');
		const said = async (body: string) => {
			const { status, headers, text } = await image.pass(DRAW, { body });
			expect(repeats(text + JSON.stringify(headers), CANARY.gemini), body).toBe(false);
			const own = headers['x-loam-keys'] === 'error';
			if (own) expect(headers['x-should-retry']).toBe('false');
			return [status, own ? JSON.parse(text).error.code : text];
		};
		expect(await said('gone')).toEqual([502, 'KEY_REFUSED']);
		expect(await said('invalid')).toEqual([502, 'KEY_REFUSED']);
		expect(await said('whole')).toEqual([500, 'SERVICE_ERROR']);
		expect(await said('part')).toEqual([429, 'SERVICE_ERROR']);
		for (const body of ['zipped', 'wrapped', 'named'])
			expect(await said(body), body).toEqual([500, 'SERVICE_ERROR']);
		expect(await said('long')).toEqual([400, 'SERVICE_ERROR']);
		// The person needs to read these.
		expect(await said('billing')).toEqual([403, '{"error":"Turn on billing"}']);
		expect(await said('wrong')).toEqual([400, '{"error":"No such model"}']);
	});

	it('K8: a window that was left open sends nothing to another program at its port', async () => {
		const there = await services();
		const loam = await host([app('image')], { send: there.send });
		const { origin: at } = await loam.windowOf();
		const page = (await call(at, '/add/gemini')).text;
		const mark = /data-mark="([0-9a-f]{32})"/.exec(page)?.[1];
		const own = { 'sec-fetch-site': 'same-origin' };
		expect((await call(at, '/mark', { headers: own })).text).toBe(mark);
		// The page asks for the mark, and sends the key only after it has compared the two.
		const script = (await call(at, '/window.js')).text;
		expect(script.indexOf('if (!(await ours()))')).toBeGreaterThan(0);
		expect(script.indexOf('if (!(await ours()))')).toBeLessThan(script.indexOf("method: 'PUT'"));
		await loam.close();
		const next = await host([app('image')], { send: there.send });
		const again = (await next.windowOf()).origin;
		expect((await call(again, '/mark', { headers: own })).text).not.toBe(mark);
	});

	it('K9: another app that takes an instance’s name starts with nothing', async () => {
		const { store } = mapStore({ gemini: CANARY.gemini, openai: CANARY.openai });
		const both = { services: ['gemini', 'openai'] as const, trusted: false };
		const first = await host([app('image', both)], { store });
		await first.ask('PUT', '/apps/image', { uses: 'openai' });
		expect(usesOf(await first.list())).toEqual({ image: 'openai' });
		await first.close();
		const next = (over: Partial<KeyApp>) =>
			host([app('image', { ...both, ...over })], { store, folder: first.state });
		const other = await next({ app: 'other' });
		expect(usesOf(await other.list())).toEqual({ image: null });
		await other.close();
		// Nor does the app itself keep a service that it no longer works with.
		const without = await next({ services: ['gemini'] });
		expect(usesOf(await without.list())).toEqual({ image: null });
	});

	it('K10: nothing that happens to a key moves an app to another company', async () => {
		const there = await services();
		const { store } = mapStore();
		const loam = await host([app('write', { services: ['openai', 'gemini'] })], {
			send: there.send,
			store,
		});
		const uses = async () => usesOf(await loam.list()).write;
		await loam.save('gemini');
		expect(await uses()).toBe('gemini');
		await loam.save('openai');
		expect(await uses()).toBe('gemini');
		await loam.save('gemini', `${CANARY.gemini}2`);
		expect(await uses()).toBe('gemini');
		await loam.ask('DELETE', '/gemini');
		expect(await uses()).toBeNull();
		expect(await loam.server('write').now()).toMatchObject({ error: { code: 'KEY_MISSING' } });
		await loam.save('gemini');
		expect(await uses()).toBe('gemini');
		// None is a choice as well, and a new key does not undo it.
		await loam.ask('PUT', '/apps/write', { uses: null });
		await loam.save('openai');
		expect(await uses()).toBeNull();
	});

	it('a new key is checked, and a bad one leaves the earlier one in place', async () => {
		let status = 200;
		let body = '{}';
		const there = await services((_seen, res) => {
			res.statusCode = status;
			res.end(body);
		});
		const { store, kept } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { send: there.send, store });
		const other = 'AIzaAnotherKey_0123456789';
		for (const [answered, text, code] of [
			[401, '', 'KEY_REFUSED'],
			[400, '{"reason": "API_KEY_INVALID"}', 'KEY_REFUSED'],
			[403, '', 'KEY_NOT_CHECKED'],
			[500, '', 'KEY_NOT_CHECKED'],
		] as const) {
			status = answered;
			body = text;
			expect((await loam.save('gemini', other)).json().error?.code).toBe(code);
			expect(kept.get('gemini')).toBe(CANARY.gemini);
		}
		for (const wrong of ['', 'short', 'has a space in it', '"quoted-0123456"', 'k'.repeat(1281)])
			expect((await loam.save('gemini', wrong)).json().error?.code).toBe('KEY_INVALID');
		expect((await loam.save('gemini', other, true)).json()).toEqual({ saved: true });
		expect(kept.get('gemini')).toBe(other);
		expect((await loam.list()).services[1]).toMatchObject({ checked: false });
		expect(KEY.test('k'.repeat(1280))).toBe(true);
		status = 200;
		await loam.save('anthropic');
		expect(there.seen.at(-1)).toMatchObject({
			method: 'GET',
			host: 'api.anthropic.com',
			headers: { 'anthropic-version': '2023-06-01', 'x-api-key': CANARY.anthropic },
		});
	});

	it('says when nothing was sent and when it may have cost money', async () => {
		const gone = await services();
		await new Promise((done) => {
			gone.server.close(done);
			gone.server.closeAllConnections();
		});
		const cut = await services((_seen, _res, req) => req.socket.destroy());
		for (const [send, code] of [
			[gone.send, 'SERVICE_UNREACHED'],
			[cut.send, 'SERVICE_FAILED'],
		] as const) {
			const { store } = mapStore({ gemini: CANARY.gemini });
			const loam = await host([app('image')], { send, store });
			const { status, headers, json } = await loam.server('image').pass(DRAW, { body: '{}' });
			expect([status, json().error?.code]).toEqual([502, code]);
			expect(headers).toMatchObject({ 'x-loam-keys': 'error', 'x-should-retry': 'false' });
		}
	});

	it('passes an answer on in its parts, and ends the request when the app goes away', async () => {
		const ended = Promise.withResolvers<void>();
		const there = await services((_seen, res) => {
			res.writeHead(200, {
				'content-type': 'text/event-stream',
				'x-request-id': 'r1',
				server: 'x',
			});
			res.write('data: 1\n\n');
			res.on('close', () => ended.resolve());
		});
		const { store } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { send: there.send, store });
		const { env } = loam.server('image').lease;
		const away = new AbortController();
		const from = await fetch(`${env.LOAM_KEYS_URL}${DRAW}`, {
			method: 'POST',
			body: '{}',
			headers: { authorization: `Bearer ${env.LOAM_KEYS_TOKEN}` },
			signal: away.signal,
		});
		expect(from.headers.get('x-request-id')).toBe('r1');
		expect(from.headers.get('server')).toBeNull();
		const first = await from.body?.getReader().read();
		expect(Buffer.from(first?.value as Uint8Array).toString()).toBe('data: 1\n\n');
		away.abort();
		await ended.promise;
	});

	it('ends the request, and says nothing, when the app goes away before the service answers', async () => {
		const asked = Promise.withResolvers<void>();
		const ended = Promise.withResolvers<void>();
		const there = await services((_seen, res) => {
			res.on('close', () => ended.resolve());
			asked.resolve();
		});
		const { store } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { send: there.send, store });
		const { env } = loam.server('image').lease;
		const away = new AbortController();
		const from = fetch(`${env.LOAM_KEYS_URL}${DRAW}`, {
			method: 'POST',
			body: '{}',
			headers: { authorization: `Bearer ${env.LOAM_KEYS_TOKEN}` },
			signal: away.signal,
		}).catch(() => 'away');
		await asked.promise;
		away.abort();
		await ended.promise;
		expect(await from).toBe('away');
		expect(await loam.server('image').now()).toMatchObject({ service: 'gemini' });
	});

	it('an answer that breaks off breaks off for the app too', async () => {
		const there = await services((_seen, res, req) => {
			res.writeHead(200, { 'content-length': '100' });
			res.write('half', () => req.socket.destroy());
		});
		const { store } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { send: there.send, store });
		await expect(loam.server('image').pass(DRAW)).rejects.toThrow();
	});

	it('refuses a body that is too large, said or not, and the refusal arrives', async () => {
		const there = await services();
		const { store } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { send: there.send, store });
		const image = loam.server('image');
		const body = Buffer.alloc(100_000_001);
		const said = { 'content-length': String(body.length) };
		expect((await image.pass(DRAW, { headers: said, body })).json().error?.code).toBe(
			'BODY_TOO_LARGE'
		);
		expect(
			(await image.pass(DRAW, { headers: { 'transfer-encoding': 'chunked' }, body })).status
		).toBe(413);
		expect(there.seen).toEqual([]);
	});

	it('a key taken away elsewhere is gone here within a minute, and a store that fails gives none', async () => {
		const { store, kept } = mapStore({ gemini: CANARY.gemini });
		let broken = false;
		let minutes = 0;
		const loam = await host([app('image')], {
			now: () => Date.UTC(2026, 11, 29) + minutes * 60_000,
			store: {
				...store,
				read: async (...args) => {
					if (broken) throw new Error(`secret ${CANARY.gemini}`);
					return store.read(...args);
				},
				remove: async () => {
					throw new Error('locked');
				},
			},
		});
		const still = await loam.ask('DELETE', '/gemini');
		expect([still.status, still.json().error?.message]).toEqual([
			503,
			'The password store did not remove the Google Gemini key.',
		]);
		expect(kept.has('gemini')).toBe(true);
		const image = loam.server('image');
		expect(await image.now()).toMatchObject({ service: 'gemini' });
		// In the store itself, by some other program.
		const taken = kept.get('gemini') as string;
		kept.delete('gemini');
		minutes = 0.9;
		expect(await image.now()).toMatchObject({ service: 'gemini' });
		minutes = 1;
		expect(await image.now()).toMatchObject({ error: { code: 'KEY_MISSING' } });

		kept.set('gemini', taken);
		broken = true;
		minutes = 2;
		const unread = await loam.ask('GET');
		expect([unread.status, unread.json().error]).toEqual([
			503,
			{
				code: 'KEY_UNREADABLE',
				message: 'The password store did not let Loam read the key.',
				suggestion: 'Unlock it if it is locked, and try again.',
			},
		]);
		expect(await image.now()).toMatchObject({ error: { code: 'KEY_UNREADABLE' } });
		// The next look is a new one.
		broken = false;
		expect(await image.now()).toMatchObject({ service: 'gemini' });
	});

	it('takes a key from an app whatever the store does', async () => {
		const { store } = mapStore({ gemini: CANARY.gemini });
		let read = store.read;
		let minutes = 0;
		const loam = await host([app('image')], {
			now: () => Date.UTC(2026, 11, 29) + minutes * 60_000,
			store: { ...store, read: (...args) => read(...args) },
		});
		const image = loam.server('image');
		for (const stuck of [
			// It waits for the person to unlock it.
			() => new Promise<never>(() => {}),
			() => Promise.reject(new Error('locked')),
		]) {
			read = store.read;
			minutes += 1;
			expect((await loam.ask('PUT', '/apps/image', { uses: 'gemini' })).status).toBe(200);
			read = stuck;
			minutes += 1;
			const waiting = loam.ask('GET').catch(() => {});
			const none = await loam.ask('PUT', '/apps/image', { uses: null });
			expect([none.status, usesOf(none.json() as unknown as KeysV1)]).toEqual([
				200,
				{ image: null },
			]);
			read = store.read;
			minutes += 1;
			expect(await image.now()).toMatchObject({ error: { code: 'KEY_OFF' } });
			void waiting;
		}
	});

	it.each([
		{ checked: true, same: false },
		{ checked: false, same: false },
		{ checked: false, same: true },
	])(
		'keeps the later save’s date and check result (checked=$checked, same key=$same)',
		async ({ checked, same }) => {
			const { store } = mapStore();
			const state = await mkdtemp(join(tmpdir(), 'loam-keys-'));
			cleanups.push(() => rm(state, { recursive: true, force: true }));
			const looking = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let now = 0;
			const book = new KeyBook({
				name: 'loam-keys',
				apps: [],
				file: join(state, 'keys.json'),
				now: () => now,
				store: {
					...store,
					async read(...args) {
						const snapshot = await store.read(...args);
						if (now === 0) {
							looking.resolve();
							await release.promise;
						}
						return snapshot;
					},
				},
			});
			const earlier = book.save('gemini', CANARY.gemini, !checked);
			await looking.promise;
			now = 1000;
			await book.save('gemini', same ? CANARY.gemini : `${CANARY.gemini}2`, checked);
			now = 2000;
			release.resolve();
			await earlier;
			expect((await book.list()).services.find(({ id }) => id === 'gemini')).toMatchObject({
				saved: new Date(1000).toISOString(),
				checked,
			});
		}
	);

	it.each([true, false])(
		'keeps the replacement after a late write acknowledgment (same key=%s)',
		async (same) => {
			const { store } = mapStore();
			const state = await mkdtemp(join(tmpdir(), 'loam-keys-'));
			cleanups.push(() => rm(state, { recursive: true, force: true }));
			const reading = Promise.withResolvers<void>();
			const written = Promise.withResolvers<void>();
			const replaced = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const resumeFirst = Promise.withResolvers<void>();
			let reads = 0;
			let writes = 0;
			const book = new KeyBook({
				name: 'loam-keys',
				apps: [],
				file: join(state, 'keys.json'),
				store: {
					...store,
					async write(...args) {
						await store.write(...args);
						if (++writes === 2) {
							written.resolve();
							await replaced.promise;
						}
					},
					async read(...args) {
						const snapshot = await store.read(...args);
						if (++reads === 1) reading.resolve();
						else if (reads === 2) replaced.resolve();
						if (reads === 1) await resumeFirst.promise;
						else if (reads === 2) await finish.promise;
						return snapshot;
					},
				},
			});
			const first = book.save('gemini', `${CANARY.gemini}1`, false);
			await reading.promise;
			const middle = book.save('gemini', CANARY.gemini, false);
			await written.promise;
			const last = book.save('gemini', same ? CANARY.gemini : `${CANARY.gemini}2`, true);
			await middle;
			finish.resolve();
			await last;
			resumeFirst.resolve();
			await first;
			expect((await book.list()).services.find(({ id }) => id === 'gemini')?.checked).toBe(true);
		}
	);

	it('leaves None in place when an earlier choice is still waiting for the store', async () => {
		const { store } = mapStore({ gemini: CANARY.gemini });
		const looking = Promise.withResolvers<void>();
		const unlocked = Promise.withResolvers<void>();
		const loam = await host([app('image', { trusted: false })], {
			store: {
				...store,
				async read(...args) {
					looking.resolve();
					await unlocked.promise;
					return store.read(...args);
				},
			},
		});
		const earlier = loam.ask('PUT', '/apps/image', { uses: 'gemini' });
		await looking.promise;
		expect((await loam.ask('PUT', '/apps/image', { uses: null })).status).toBe(200);
		unlocked.resolve();
		expect(usesOf((await earlier).json() as unknown as KeysV1)).toEqual({ image: null });
		expect(usesOf(await loam.list())).toEqual({ image: null });
	});

	it('keeps both of two changes that come at once', async () => {
		const { store } = mapStore({ gemini: CANARY.gemini, openai: CANARY.openai });
		const names = ['a', 'b', 'c', 'd', 'e', 'f'];
		const loam = await host(
			names.map((name) => app(name, { services: ['gemini', 'openai'], trusted: false })),
			{ store }
		);
		await Promise.all(names.map((name) => loam.ask('PUT', `/apps/${name}`, { uses: 'openai' })));
		expect(usesOf(await loam.list())).toEqual(
			Object.fromEntries(names.map((name) => [name, 'openai']))
		);
	});

	it('writes down no choice of a key that is removed at that moment', async () => {
		const { store } = mapStore({ gemini: CANARY.gemini });
		const there = await services();
		const removing = Promise.withResolvers<void>();
		const removed = Promise.withResolvers<void>();
		let looks = 0;
		const loam = await host([app('write', { trusted: false })], {
			send: there.send,
			store: {
				...store,
				async read(...args) {
					const found = await store.read(...args);
					// The look the choice waits for: it still finds the key, and then that goes.
					if (found.size > 0 && looks++ === 1) {
						removing.resolve();
						await removed.promise;
					}
					return found;
				},
			},
			now: () => Date.UTC(2026, 11, 29) + looks * 60_000,
		});
		await loam.list();
		const choosing = loam.ask('PUT', '/apps/write', { uses: 'gemini' });
		await removing.promise;
		expect((await loam.ask('DELETE', '/gemini')).status).toBe(200);
		removed.resolve();
		expect((await choosing).json().error?.code).toBe('KEY_MISSING');
		await loam.save('gemini');
		expect(usesOf(await loam.list())).toEqual({ write: null });
	});

	it('says that a key is gone when only the list fails after that', async () => {
		const { store, kept } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { store });
		await mkdir(loam.file);
		const gone = await loam.ask('DELETE', '/gemini');
		expect([gone.status, gone.json().error?.message]).toEqual([
			503,
			'The Google Gemini key is removed. Loam could not read its list of which app uses which key.',
		]);
		expect(kept.size).toBe(0);
	});

	it('picks no key for an app whose server it does not start', async () => {
		const { store } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image'), app('afar', { lent: false })], { store });
		expect((await loam.list()).apps).toMatchObject([
			{ instance: 'image', uses: 'gemini', picked: true },
			{ instance: 'afar', uses: null, picked: false },
		]);
		expect((await loam.ask('PUT', '/apps/afar', { uses: 'gemini' })).status).toBe(404);
		expect(await readFile(loam.file, 'utf8')).not.toContain('afar');
		expect((await loam.ask('PUT', '/apps/afar', { uses: null })).status).toBe(200);
	});

	it('says what went wrong when a new key can’t be kept, and keeps the earlier one', async () => {
		const there = await services();
		const { store, kept } = mapStore({ gemini: CANARY.gemini });
		const other = 'AIzaAnotherKey_0123456789';
		const locked = await host([app('image')], {
			send: there.send,
			store: { ...store, write: () => Promise.reject(new Error(`no ${other}`)) },
		});
		const unkept = await locked.save('gemini', other);
		expect([unkept.status, unkept.json().error]).toEqual([
			503,
			{
				code: 'KEY_NOT_SAVED',
				message: 'The password store did not keep the key.',
				suggestion: 'Unlock it if it is locked, and try again.',
			},
		]);
		// Its list can't be read: a folder is in its place.
		const loam = await host([app('image')], { send: there.send, store });
		await mkdir(loam.file);
		const unlisted = await loam.save('gemini', other);
		expect([unlisted.status, unlisted.json().error]).toEqual([
			503,
			{
				code: 'KEY_NOT_SAVED',
				message: 'Loam could not read its list of which app uses which key.',
				suggestion: expect.stringContaining(loam.file),
			},
		]);
		expect(kept.get('gemini')).toBe(CANARY.gemini);

		// Only what comes after fails, and then the person hears that the key is kept.
		let wrote = false;
		const after = await host([app('image')], {
			send: there.send,
			store: {
				...store,
				read: (...args) => (wrote ? Promise.reject(new Error('locked')) : store.read(...args)),
				write: async (...args) => {
					await store.write(...args);
					wrote = true;
				},
			},
		});
		expect((await after.save('gemini', other)).json().error?.message).toBe(
			'The Google Gemini key is saved. The password store did not let Loam read the key.'
		);
		expect(kept.get('gemini')).toBe(other);
	});

	it('waits 15 seconds for a service to say whether a key works', async () => {
		const asked = Promise.withResolvers<void>();
		const there = await services(() => asked.resolve());
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		cleanups.push(() => vi.useRealTimers());
		let said: string | undefined;
		const checking = checkKey(MODEL_SERVICES.gemini, CANARY.gemini, there.send).then((what) => {
			said = what;
		});
		await asked.promise;
		await vi.advanceTimersByTimeAsync(14_999);
		expect(said).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);
		await checking;
		expect(said).toBe('unsure');
	});

	it('passes on an answer that comes before the whole request has gone', async () => {
		const { store } = mapStore({ gemini: CANARY.gemini });
		const early = createServer((req, res) => {
			// It takes the rest too: one that closed at once could lose its own answer on the way.
			res.writeHead(200, { 'content-type': 'application/json', 'content-length': 14 });
			res.write('{"early":true}');
			req.resume().on('end', () => res.end());
		});
		early.listen(0, '127.0.0.1');
		await once(early, 'listening');
		cleanups.push(() => {
			early.closeAllConnections();
			early.close();
		});
		const { port } = early.address() as AddressInfo;
		const send = ((options: RequestOptions) =>
			request({
				host: '127.0.0.1',
				port,
				path: options.path,
				method: options.method,
				headers: options.headers,
				agent: false,
			})) as unknown as SendRequest;
		const loam = await host([app('image')], { send, store });
		const { status, text } = await loam
			.server('image')
			.pass(DRAW, { body: Buffer.alloc(8_000_000) });
		expect([status, text]).toEqual([200, '{"early":true}']);
	});

	it('sends nothing for an app that went away while its key was looked up', async () => {
		const there = await services();
		const { store } = mapStore({ gemini: CANARY.gemini });
		const looking = Promise.withResolvers<void>();
		const unlocked = Promise.withResolvers<void>();
		const loam = await host([app('image')], {
			send: there.send,
			store: {
				...store,
				async read(...args) {
					looking.resolve();
					await unlocked.promise;
					return store.read(...args);
				},
			},
		});
		const image = loam.server('image');
		const { env } = image.lease;
		const { hostname, port } = new URL(env.LOAM_KEYS_URL);
		const socket = connect(Number(port), hostname);
		socket.write(
			`POST ${DRAW} HTTP/1.1\r\nhost: ${hostname}:${port}\r\nauthorization: Bearer ${env.LOAM_KEYS_TOKEN}\r\ncontent-length: 2\r\n\r\n{}`
		);
		await looking.promise;
		socket.resetAndDestroy();
		await once(socket, 'close');
		// A round trip that needs no key, so the host has seen the other connection end.
		expect((await image.pass('/', { headers: { authorization: '' } })).status).toBe(401);
		unlocked.resolve();
		expect(await image.now()).toMatchObject({ service: 'gemini' });
		expect(there.asked).toEqual([]);
	});

	it('a damaged file is put aside, and then no app has a key until the person chooses again', async () => {
		const { store } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { store });
		expect(usesOf(await loam.list())).toEqual({ image: 'gemini' });
		if (process.platform !== 'win32')
			expect(((await stat(loam.file)).mode & 0o777).toString(8)).toBe('600');
		for (const text of [
			'{',
			'[]',
			'{"version":2}',
			'{"version":1,"keys":{},"apps":{"image":{}}}',
		]) {
			await writeFile(loam.file, text);
			// Taken for empty, it would give this app a key that the person may have taken from it.
			expect((await loam.server('image').pass(DRAW)).json().error?.code, text).toBe('KEY_OFF');
			expect(await readFile(`${loam.file}.damaged`, 'utf8')).toBe(text);
			const listed = await loam.list();
			expect(listed.services[1]).toMatchObject({ saved: expect.any(String), checked: false });
			expect(usesOf(listed)).toEqual({ image: null });
			expect((await loam.ask('PUT', '/apps/image', { uses: 'gemini' })).status).toBe(200);
			expect(await loam.server('image').now()).toMatchObject({ service: 'gemini' });
		}
	});

	it('gives no app a key again when a damaged file can’t be replaced', async () => {
		const { store } = mapStore({ gemini: CANARY.gemini });
		const loam = await host([app('image')], { store });
		await writeFile(loam.file, '{');
		// The copy can't be made: a folder has its name.
		await mkdir(`${loam.file}.damaged`);
		for (let twice = 0; twice < 2; twice += 1)
			expect((await loam.ask('GET')).json().error?.code).toBe('KEY_UNREADABLE');
		expect(await readFile(loam.file, 'utf8')).toBe('{');

		// The copy is made, and then the new list can't be: a name has at most 255 characters, and a list is first written
		// under one that is longer than the copy's. With no file left, the next look would take this for a first start.
		const full = await host([app('image')], { store, named: 'k'.repeat(245) });
		await writeFile(full.file, '{');
		for (let twice = 0; twice < 2; twice += 1)
			expect((await full.ask('GET')).json().error?.code).toBe('KEY_UNREADABLE');
		expect(await readFile(`${full.file}.damaged`, 'utf8')).toBe('{');
		expect(await readFile(full.file, 'utf8').catch(() => 'no file')).toBe('{');
	});

	it('serves its routes under a base of the deployment’s, and nothing beside them', async () => {
		const loam = await host([app('image')], { base: '/loam/' });
		expect((await loam.list()).version).toBe(1);
		expect((await call(loam.origin, '/api/keys', { headers: loam.page })).status).toBe(418);
		for (const [method, path] of [
			['POST', ''],
			['GET', '/gemini'],
			['DELETE', '/apps/image'],
			['DELETE', '/unknown'],
			['PUT', '/gemini'],
		] as const)
			expect((await loam.ask(method, path)).status, `${method} ${path}`).toBe(404);
		expect((await loam.ask('PUT', '/apps/other', { uses: null })).status).toBe(404);
		expect((await loam.ask('PUT', '/apps/image', { uses: 'evil' })).status).toBe(404);
		expect((await loam.ask('PUT', '/apps/image', { uses: 'openai' })).status).toBe(403);
		expect((await loam.ask('PUT', '/apps/image', { uses: 'gemini' })).status).toBe(409);
	});

	it('keeps a trial’s keys apart from those a person uses', () => {
		expect(keysName()).toBe('loam-keys');
		expect(keysName('/a/state')).toMatch(/^loam-keys-[0-9a-f]{8}$/);
		expect(keysName('/a/state')).toBe(keysName('/a/b/../state'));
		expect(keysName('/a/state')).not.toBe(keysName('/b/state'));
	});

	it('knows the services a manifest may name', async () => {
		const schema = JSON.parse(
			await readFile(
				new URL('../../../manifest/schemas/app-manifest.v5.json', import.meta.url),
				'utf8'
			)
		);
		expect([...schema.$defs.mountKeys.properties.services.items.enum].sort()).toEqual(
			Object.keys(MODEL_SERVICES)
		);
	});
});
