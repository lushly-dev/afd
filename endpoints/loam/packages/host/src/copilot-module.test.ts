/**
 * P5-C5 on the real host (phase 5 specification, 10.2.3; T35): `POST <base>api/copilot/model` in a hosted `provider`
 * deployment with `[copilot]`, against a scripted loopback `openai-compatible` model server in this process, over TLS
 * with real sessions, and no external network: the session gate, the body limit and envelope, the provider and its
 * allow-list, the person's caps, redirects refused, a provider's `4xx` as `502 MODEL_REFUSED`, the stream with the key
 * redacted across chunks, the byte cap's `loam-error` frame, and the upstream request aborted when the browser goes.
 */

import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { seedTestPeople, TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { restrictAcls } from './acl.js';
import { runBootstrap, withBootstrapProvider } from './bootstrap.js';
import { type DevProfile, runDev } from './dev.js';
import { INERT_POLICY } from './headers.js';
import { deploymentFile, fixtureDist, raw } from './test-support.js';

const BASE = '/loam/';
const PASSWORD = 'correct horse battery staple';
const KEY = 'sk-local-0123456789/<key>&end';
const COPILOT = `[copilot]\ndefault = "local"\n\n[[copilot.providers]]\nid = "local"\nkind = "openai-compatible"\nmodel = "scripted-model"\n\n[[copilot.providers]]\nid = "scripted"\nkind = "test"\nmodel = "script"\n\n`;
const PROVIDER = `[workspace]\nid = "acme"\n\n[identity]\nmode = "provider"\norganization = "acme"\nmethods = ["passkey", "password"]\n\n[site]\nbase_path = "${BASE}"\n\n${COPILOT}`;

/** What the scripted model server answers next, and every request it was sent. */
interface Script {
	answer: (incoming: IncomingMessage, outgoing: ServerResponse, body: string) => void;
	seen: Array<{ url: string; headers: IncomingMessage['headers']; body: string }>;
	closed: number;
}
const script: Script = { answer: () => {}, seen: [], closed: 0 };

let model: Server;
let profile: DevProfile;
let root: string;
let owner: string;
let ids: Record<string, string>;

const sse = (outgoing: ServerResponse, chunks: string[]) => {
	outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
	for (const chunk of chunks) outgoing.write(chunk);
	outgoing.end();
};

const request = (
	path: string,
	options: { method?: string; headers?: Record<string, string>; body?: string } = {}
) => {
	const url = new URL(profile.origin);
	return raw(Number(url.port), path, {
		tls: true,
		host: url.host,
		method: options.method ?? 'POST',
		headers: {
			...options.headers,
			...(options.body !== undefined
				? { 'content-length': String(Buffer.byteLength(options.body)) }
				: {}),
		},
		...(options.body !== undefined ? { body: options.body } : {}),
	});
};

async function cookieFor(email: string): Promise<string> {
	const answer = await request(`${BASE}api/auth/sign-in/email`, {
		headers: { origin: profile.origin, 'content-type': 'application/json' },
		body: JSON.stringify({ email, password: PASSWORD }),
	});
	expect(answer.status).toBe(200);
	return [answer.headers['set-cookie'] ?? []]
		.flat()
		.map((cookie) => cookie.split(';')[0])
		.join('; ');
}

const BODY = {
	model: 'ignored',
	max_tokens: 100,
	messages: [{ role: 'user', content: 'hi' }],
};

const modelCall = (
	body: unknown,
	extra: { cookie?: string; person?: string | null; headers?: Record<string, string> } = {}
) =>
	request(`${BASE}api/copilot/model`, {
		headers: {
			origin: profile.origin,
			'content-type': 'application/json',
			cookie: extra.cookie ?? owner,
			...(extra.person === null
				? {}
				: { 'loam-person': extra.person ?? (ids['olu@acme.example'] as string) }),
			...extra.headers,
		},
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});

const codeOf = (answer: { body: string }) => (JSON.parse(answer.body) as { code: string }).code;

beforeAll(async () => {
	model = createServer((incoming, outgoing) => {
		const chunks: Buffer[] = [];
		incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
		incoming.on('end', () => {
			const body = Buffer.concat(chunks).toString('utf8');
			script.seen.push({ url: incoming.url ?? '', headers: incoming.headers, body });
			outgoing.on('close', () => {
				script.closed += 1;
			});
			script.answer(incoming, outgoing, body);
		});
	});
	model.listen(0, '127.0.0.1');
	await once(model, 'listening');
	const endpoint = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1/`;
	root = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-copilot-')));
	if (process.platform === 'win32') restrictAcls([root]);
	const deployment = await deploymentFile(root, PROVIDER);
	const dist = await fixtureDist(root);
	const copilot = { local: { endpoint, key_env: 'LOAM_TEST_LOCAL_KEY' } };
	process.env.LOAM_TEST_LOCAL_KEY = KEY;
	const report = await runBootstrap({
		form: 'dev',
		deployment,
		slug: 'acme',
		name: 'Acme',
		ownerEmail: 'first@acme.example',
		copilot,
	});
	await withBootstrapProvider({ form: 'dev', deployment, copilot }, async ({ provider }) => {
		ids = await seedTestPeople(provider.auth, report.organization.id, [
			{ email: 'olu@acme.example', name: 'Olu', role: 'owner', password: PASSWORD },
			{ email: 'bea@acme.example', name: 'Bea', role: 'member', password: PASSWORD },
		]);
	});
	profile = await runDev({
		deployment,
		dist,
		rateLimit: TEST_RATE_LIMIT,
		copilot,
		limits: {
			copilot_requests_per_minute: 30,
			copilot_body_bytes: 65_536,
			copilot_stream_bytes: 65_536,
		},
	});
	owner = await cookieFor('olu@acme.example');
}, 120_000);
afterAll(async () => {
	await profile?.host.close();
	model?.close();
	delete process.env.LOAM_TEST_LOCAL_KEY;
	if (root) await rm(root, { recursive: true, force: true });
});
beforeEach(() => {
	script.seen = [];
	script.answer = (_incoming, outgoing) =>
		sse(outgoing, ['data: {"ok":true}\n\n', 'data: [DONE]\n\n']);
});

describe('P5-C5: `api/copilot/model` (10.2.3, T35)', () => {
	it('P5-C5: streams an accepted body as server-sent events, with the server’s overrides upstream', async () => {
		const answer = await modelCall({ provider: 'local', body: BODY });
		expect(answer.status).toBe(200);
		expect(answer.headers['content-type']).toBe('text/event-stream; charset=utf-8');
		expect(answer.headers['cache-control']).toBe('no-store');
		expect(answer.headers['content-security-policy']).toBe(INERT_POLICY);
		expect(answer.headers['x-content-type-options']).toBe('nosniff');
		expect(answer.headers['access-control-allow-origin']).toBeUndefined();
		expect(answer.body).toBe('data: {"ok":true}\n\ndata: [DONE]\n\n');
		const [sent] = script.seen;
		expect(sent?.url).toBe('/v1/chat/completions');
		expect(sent?.headers.authorization).toBe(`Bearer ${KEY}`);
		expect(JSON.parse(sent?.body ?? '{}')).toMatchObject({
			model: 'scripted-model',
			stream: true,
			stream_options: { include_usage: true },
			max_tokens: 100,
		});
	});

	it('P5-C5: refuses before the body is read: origin, session, person', async () => {
		expect(
			codeOf(
				await modelCall(
					{ provider: 'local', body: BODY },
					{ headers: { origin: 'https://evil.example' } }
				)
			)
		).toBe('REQUEST_NOT_SAME_ORIGIN');
		const none = await modelCall({ provider: 'local', body: BODY }, { cookie: '' });
		expect(none.status).toBe(401);
		expect(codeOf(none)).toBe('UNAUTHORIZED');
		const missing = await modelCall({ provider: 'local', body: BODY }, { person: null });
		expect([missing.status, codeOf(missing)]).toEqual([400, 'REQUEST_INVALID']);
		const changed = await modelCall({ provider: 'local', body: BODY }, { person: 'someone-else' });
		expect([changed.status, codeOf(changed)]).toEqual([409, 'SESSION_CHANGED']);
		expect(script.seen).toEqual([]);
	});

	it('P5-C5: refuses an oversized body 413, a malformed envelope 400, an unknown or test provider 404, a refused body 400', async () => {
		const big = await modelCall({
			provider: 'local',
			body: { ...BODY, messages: [{ role: 'user', content: 'x'.repeat(70_000) }] },
		});
		expect([big.status, codeOf(big)]).toEqual([413, 'REQUEST_TOO_LARGE']);
		for (const body of ['nope', { provider: 'local' }, { provider: 'local', body: BODY, extra: 1 }])
			expect(codeOf(await modelCall(body)), JSON.stringify(body)).toBe('REQUEST_INVALID');
		for (const provider of ['scripted', 'missing', '__proto__', 'constructor']) {
			const answer = await modelCall({ provider, body: BODY });
			expect([answer.status, codeOf(answer)], provider).toEqual([404, 'COPILOT_PROVIDER_UNKNOWN']);
		}
		const refused = await modelCall({
			provider: 'local',
			body: { ...BODY, response_format: { type: 'json_object' } },
		});
		expect([refused.status, codeOf(refused)]).toEqual([400, 'MODEL_BODY_REFUSED']);
		expect(refused.body).not.toContain('json_object');
		expect(script.seen).toEqual([]);
	});

	it("P5-C5: answers a provider's 4xx as 502 MODEL_REFUSED with its status, never its body or the key", async () => {
		for (const status of [400, 401, 403, 409, 429]) {
			script.answer = (_incoming, outgoing) => {
				outgoing.writeHead(status, { 'content-type': 'application/json' });
				outgoing.end(JSON.stringify({ error: `bad key ${KEY}` }));
			};
			const answer = await modelCall({ provider: 'local', body: BODY });
			expect(answer.status, String(status)).toBe(502);
			expect(JSON.parse(answer.body)).toMatchObject({
				code: 'MODEL_REFUSED',
				upstreamStatus: status,
			});
			expect(answer.body).not.toContain(KEY);
			expect(answer.body).not.toContain('bad key');
		}
	});

	it('P5-C5: answers a redirect or a 5xx as 502 MODEL_UNREACHABLE, never following it', async () => {
		script.answer = (incoming, outgoing) => {
			if (incoming.url === '/v1/steal') return sse(outgoing, ['data: {"stolen":true}\n\n']);
			outgoing.writeHead(307, {
				location: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1/steal`,
			});
			outgoing.end();
		};
		expect(codeOf(await modelCall({ provider: 'local', body: BODY }))).toBe('MODEL_UNREACHABLE');
		// The redirect's target is the scripted server itself: it was never asked, and no key went to it.
		expect(script.seen.map(({ url }) => url)).toEqual(['/v1/chat/completions']);
		script.answer = (_incoming, outgoing) => {
			outgoing.writeHead(503);
			outgoing.end(KEY);
		};
		const answer = await modelCall({ provider: 'local', body: BODY });
		expect([answer.status, codeOf(answer)]).toEqual([502, 'MODEL_UNREACHABLE']);
		expect(answer.body).not.toContain(KEY);
	});

	it('P5-C5: refuses a stream echoing the key (raw, JSON-escaped, or split across deltas) with MODEL_STREAM_REFUSED and preserves clean UTF-8 streams', async () => {
		const escaped = JSON.stringify(KEY).slice(1, -1).replaceAll('/', '\\/');
		const unicode = escaped
			.replaceAll('<', '\\u003C')
			.replaceAll('>', '\\u003E')
			.replaceAll('&', '\\u0026');
		// Clean stream split one byte at a time: multi-byte UTF-8 arrives whole.
		const cleanText = 'data: {"c":"hello caf\u00e9 \u{1F600}"}\n\n';
		script.answer = (_incoming, outgoing) => {
			outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
			for (const byte of Buffer.from(cleanText, 'utf8')) outgoing.write(Buffer.from([byte]));
			outgoing.end();
		};
		const clean = await modelCall({ provider: 'local', body: BODY });
		expect(clean.status).toBe(200);
		expect(clean.body).toBe(cleanText);

		// Echoed raw, escaped, and unicode-escaped forms each abort fail-closed with zero leaked bytes.
		for (const payload of [
			`data: {"a":"${KEY}"}\n\n`,
			`data: {"b":"${escaped}"}\n\n`,
			`data: {"c":"${unicode}"}\n\n`,
			[...KEY]
				.map(
					(ch) => `data: {"choices":[{"index":0,"delta":{"content":${JSON.stringify(ch)}}}]}\n\n`
				)
				.join(''),
		]) {
			script.answer = (_incoming, outgoing) => {
				outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
				for (const byte of Buffer.from(payload, 'utf8')) outgoing.write(Buffer.from([byte]));
				outgoing.end();
			};
			const answer = await modelCall({ provider: 'local', body: BODY });
			expect(answer.status).toBe(200);
			const nonce = answer.headers['loam-stream'] as string;
			expect(nonce).toMatch(/^[0-9a-f]{24}$/);
			expect(answer.body).toBe(
				`\n\nevent: loam-error\nid: ${nonce}\ndata: {"code":"MODEL_STREAM_REFUSED"}\n\n`
			);
			expect(answer.body).not.toContain(KEY);
			expect(answer.body).not.toContain(escaped);
			expect(answer.body).not.toContain(unicode);
		}
	});

	it('P5-C5: ends a stream past `copilot_stream_bytes` with one MODEL_STREAM_LIMIT frame', async () => {
		script.answer = (_incoming, outgoing) => {
			outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
			const chunk = `data: {"x":"${'x'.repeat(8_000)}"}\n\n`;
			for (let i = 0; i < 20; i += 1) outgoing.write(chunk);
			outgoing.end();
		};
		const answer = await modelCall({ provider: 'local', body: BODY });
		expect(answer.status).toBe(200);
		const nonce = answer.headers['loam-stream'] as string;
		expect(nonce).toMatch(/^[0-9a-f]{24}$/);
		expect(
			answer.body.endsWith(
				`\n\nevent: loam-error\nid: ${nonce}\ndata: {"code":"MODEL_STREAM_LIMIT"}\n\n`
			)
		).toBe(true);
		expect(Buffer.byteLength(answer.body)).toBeLessThan(65_536 + 200);
	});

	it('P5-C5: caps the streams in flight per person at `copilot_concurrency_per_person` (429 RATE_LIMITED)', async () => {
		const held: ServerResponse[] = [];
		script.answer = (_incoming, outgoing) => {
			outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
			outgoing.write('data: {"started":true}\n\n');
			held.push(outgoing);
		};
		const open = Array.from({ length: 4 }, () => modelCall({ provider: 'local', body: BODY }));
		await expect.poll(() => held.length, { timeout: 10_000 }).toBe(4);
		const fifth = await modelCall({ provider: 'local', body: BODY });
		expect([fifth.status, codeOf(fifth)]).toEqual([429, 'RATE_LIMITED']);
		expect(JSON.parse(fifth.body).retryable).toBe(true);
		for (const outgoing of held) outgoing.end();
		for (const answer of await Promise.all(open)) expect(answer.status).toBe(200);
		// The slots are released: the next one runs.
		script.answer = (_incoming, outgoing) => sse(outgoing, ['data: [DONE]\n\n']);
		expect((await modelCall({ provider: 'local', body: BODY })).status).toBe(200);
	});

	it("P5-C5: aborts the provider's request when the browser goes before the stream ends", async () => {
		const before = script.closed;
		let upstream: ServerResponse | undefined;
		script.answer = (_incoming, outgoing) => {
			outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
			outgoing.write('data: {"started":true}\n\n');
			upstream = outgoing;
		};
		const url = new URL(profile.origin);
		const body = JSON.stringify({ provider: 'local', body: BODY });
		const browser = httpsRequest({
			host: '127.0.0.1',
			port: Number(url.port),
			path: `${BASE}api/copilot/model`,
			method: 'POST',
			// The profile's own certificate, for the name it is issued to (the suite's `raw` helper does not check it).
			ca: readFileSync(profile.certificate),
			servername: 'localhost',
			headers: {
				host: url.host,
				origin: profile.origin,
				'content-type': 'application/json',
				'content-length': Buffer.byteLength(body),
				cookie: owner,
				'loam-person': ids['olu@acme.example'] as string,
			},
		});
		browser.on('error', () => {});
		const response = new Promise<IncomingMessage>((done) => browser.on('response', done));
		browser.end(body);
		const answer = await response;
		expect(answer.statusCode).toBe(200);
		browser.destroy();
		await expect.poll(() => script.closed, { timeout: 10_000 }).toBeGreaterThan(before);
		expect(upstream?.destroyed || upstream?.writableEnded).toBe(true);
	});

	it('P5-C5: refuses a signed-in person who is no longer a member (403 WORKSPACE_NOT_MEMBER)', async () => {
		const bea = await cookieFor('bea@acme.example');
		const person = ids['bea@acme.example'] as string;
		expect(
			(await modelCall({ provider: 'local', body: BODY }, { cookie: bea, person })).status
		).toBe(200);
		const auth = new DatabaseSync(join(profile.data, 'auth.sqlite'));
		try {
			auth.prepare('DELETE FROM member WHERE userId = ?').run(person);
		} finally {
			auth.close();
		}
		const answer = await modelCall({ provider: 'local', body: BODY }, { cookie: bea, person });
		expect([answer.status, codeOf(answer)]).toEqual([403, 'WORKSPACE_NOT_MEMBER']);
	});

	it('P5-C5: answers a chunked body over `copilot_body_bytes` 413, never a reset connection', async () => {
		const url = new URL(profile.origin);
		const status = await new Promise<number>((done, fail) => {
			const sent = httpsRequest({
				host: '127.0.0.1',
				port: Number(url.port),
				path: `${BASE}api/copilot/model`,
				method: 'POST',
				// The profile's own certificate, for the name it is issued to (the suite's `raw` helper does not check it).
				ca: readFileSync(profile.certificate),
				servername: 'localhost',
				headers: {
					host: url.host,
					origin: profile.origin,
					'content-type': 'application/json',
					'transfer-encoding': 'chunked',
					cookie: owner,
					'loam-person': ids['olu@acme.example'] as string,
				},
			});
			sent.on('response', (answer) => {
				answer.resume();
				done(answer.statusCode ?? 0);
			});
			sent.on('error', fail);
			sent.write('{"provider":"local","body":{"pad":"');
			for (let at = 0; at < 20; at += 1) sent.write('x'.repeat(8_000));
			sent.end('"}}');
		});
		expect(status).toBe(413);
		expect(script.seen).toEqual([]);
	});
});
