/**
 * P5-C5's limits and lifecycle (phase 5 specification, 10.2.3 steps 4 to 6), on the copilot module alone with stand-in
 * services and a scripted loopback provider: the per-person sliding minute and its pruning, the stream's deadline
 * (`MODEL_STREAM_LIMIT`, as the desktop's), the provider's headers timeout, `close()` ending a live stream, the key's
 * shape and every form JSON writes it in.
 */

import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SERVER_LIMITS_V1 } from '@lushly-dev/loam-manifest/server';
import { afterEach, describe, expect, it } from 'vitest';
import { keyShaped } from './check.js';
import { copilotLimitsOf, createCopilotModule, PersonLimits } from './copilot-module.js';
import { ModelStreamGuard } from './copilot-stream-guard.js';
import type { HostModule, HostServices, ModulePrincipal } from './module.js';

const servers: Server[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	}
});

async function listen(handler: (incoming: IncomingMessage, outgoing: ServerResponse) => void) {
	const server = createServer(handler);
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Services whose session is always `person`'s, a member's, with `limits` over the defaults. */
function services(limits: Partial<typeof SERVER_LIMITS_V1> = {}): HostServices {
	return {
		origin: 'https://loam.example',
		base: '/',
		workspace: 'acme',
		limits: { ...SERVER_LIMITS_V1, ...limits },
		sessionPrincipal: async () => ({
			ok: true,
			principal: { person: 'usr_olu', role: 'member', digest: '' } as unknown as ModulePrincipal,
		}),
		callAs: async () => {
			throw new Error('not used');
		},
	};
}

/** The module mounted on a plain HTTP server, as the host mounts it, and a call to its `/model`. */
async function mounted(module: HostModule, limits: Partial<typeof SERVER_LIMITS_V1> = {}) {
	const handler = module.register(services(limits));
	const base = await listen((incoming, outgoing) => void handler(incoming, outgoing, '/model'));
	return (body: unknown = { provider: 'local', body: { max_tokens: 10, messages: [] } }) =>
		fetch(`${base}/`, { method: 'POST', body: JSON.stringify(body) });
}

describe('P5-C5: the per-person sliding minute (10.2.3 step 4)', () => {
	it('P5-C5: takes requests up to the limit, refuses the next, frees one as the oldest leaves the minute', () => {
		const limits = new PersonLimits();
		for (let at = 0; at < 3; at += 1) {
			expect(limits.take('olu', 1_000 + at, 3, 16), String(at)).toBe(true);
			limits.release('olu');
		}
		expect(limits.take('olu', 2_000, 3, 16)).toBe(false);
		// Another person has an allowance of their own.
		expect(limits.take('bea', 2_000, 3, 16)).toBe(true);
		limits.release('bea');
		// The oldest leaves the window 60 s after it was taken.
		expect(limits.take('olu', 60_999, 3, 16)).toBe(false);
		expect(limits.take('olu', 61_000, 3, 16)).toBe(true);
		limits.release('olu');
	});

	it('P5-C5: counts streams in flight apart from the minute, and holds no one past their minute', () => {
		const limits = new PersonLimits();
		expect(limits.take('olu', 0, 60, 2)).toBe(true);
		expect(limits.take('olu', 1, 60, 2)).toBe(true);
		expect(limits.take('olu', 2, 60, 2)).toBe(false);
		limits.release('olu');
		expect(limits.take('olu', 3, 60, 2)).toBe(true);
		limits.release('olu');
		limits.release('olu');
		expect(limits.take('bea', 10, 60, 2)).toBe(true);
		limits.release('bea');
		expect(limits.size).toBe(2);
		// A minute later, a request from anyone drops every window that has passed.
		expect(limits.take('ada', 70_011, 60, 2)).toBe(true);
		limits.release('ada');
		expect(limits.size).toBe(1);
	});
});

describe('P5-C5: the stream’s lifecycle (10.2.3 steps 5 and 6)', () => {
	it('P5-C5: ends a stream past `copilot_stream_ms` with MODEL_STREAM_LIMIT, and frees the slot', async () => {
		let upstreamClosed = false;
		const endpoint = await listen((_incoming, outgoing) => {
			outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
			outgoing.write('data: {"x":1}\n\n');
			outgoing.on('close', () => {
				upstreamClosed = true;
			});
		});
		const module = createCopilotModule({
			providers: [{ id: 'local', kind: 'openai-compatible', model: 'm', endpoint }],
		});
		const call = await mounted(module, { copilot_stream_ms: 5_000 });
		const started = Date.now();
		const answer = await call();
		const text = await answer.text();
		const nonce = answer.headers.get('loam-stream');
		expect(
			text.endsWith(`event: loam-error\nid: ${nonce}\ndata: {"code":"MODEL_STREAM_LIMIT"}\n\n`)
		).toBe(true);
		expect(Date.now() - started).toBeLessThan(15_000);
		await expect.poll(() => upstreamClosed).toBe(true);
		// The slot is free again: a take at a cap of one stream in flight succeeds.
		await expect
			.poll(() => {
				const limits = copilotLimitsOf(module);
				const free = limits?.take('usr_olu', Date.now(), 1_000, 1) === true;
				if (free) limits?.release('usr_olu');
				return free;
			})
			.toBe(true);
	}, 30_000);

	it('P5-C5: ends the request at `copilot_stream_ms` even when the browser stops reading, freeing its slot', async () => {
		let upstreamClosed = false;
		const endpoint = await listen((_incoming, outgoing) => {
			outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
			// Far more than any socket buffers, sent as fast as the host takes it.
			const chunk = `data: ${'x'.repeat(64 * 1024)}\n\n`;
			const pump = () => {
				while (outgoing.write(chunk)) {}
			};
			outgoing.on('drain', pump);
			pump();
			outgoing.on('close', () => {
				upstreamClosed = true;
			});
		});
		const module = createCopilotModule({
			providers: [{ id: 'local', kind: 'openai-compatible', model: 'm', endpoint }],
		});
		const handler = module.register(
			services({ copilot_stream_ms: 5_000, copilot_stream_bytes: 16_777_216 })
		);
		const base = new URL(
			await listen((incoming, outgoing) => void handler(incoming, outgoing, '/model'))
		);
		// A browser that sends its request and never reads the answer.
		const { connect } = await import('node:net');
		const socket = connect(Number(base.port), '127.0.0.1');
		await once(socket, 'connect');
		const body = JSON.stringify({ provider: 'local', body: { max_tokens: 10, messages: [] } });
		socket.write(
			`POST / HTTP/1.1\r\nHost: ${base.host}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
		);
		socket.pause();
		socket.on('error', () => {});
		try {
			await expect.poll(() => upstreamClosed, { timeout: 15_000 }).toBe(true);
			// The response is destroyed after the grace period, and the slot freed with it.
			const limits = copilotLimitsOf(module);
			await expect
				.poll(
					() => {
						const free = limits?.take('usr_olu', Date.now(), 1_000, 1) === true;
						if (free) limits?.release('usr_olu');
						return free;
					},
					{ timeout: 15_000 }
				)
				.toBe(true);
		} finally {
			socket.destroy();
		}
	}, 30_000);

	it("P5-C5: answers 502 MODEL_UNREACHABLE when the provider's headers do not come in time", async () => {
		const endpoint = await listen(() => {});
		const module = createCopilotModule({
			providers: [{ id: 'local', kind: 'openai-compatible', model: 'm', endpoint }],
			headersTimeoutMs: 200,
		});
		const answer = await (await mounted(module))();
		expect(answer.status).toBe(502);
		expect(((await answer.json()) as { code: string }).code).toBe('MODEL_UNREACHABLE');
	});

	it('P5-C5: `close()` ends a live stream and refuses what comes after it', async () => {
		let upstreamClosed = false;
		const endpoint = await listen((_incoming, outgoing) => {
			outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
			outgoing.write(`data: ${'x'.repeat(200)}\n\n`);
			outgoing.on('close', () => {
				upstreamClosed = true;
			});
		});
		const module = createCopilotModule({
			providers: [{ id: 'local', kind: 'openai-compatible', model: 'm', endpoint }],
		});
		const call = await mounted(module);
		const answer = await call();
		expect(answer.status).toBe(200);
		const reading = answer.text();
		await module.close?.();
		expect(await reading).toContain('"code":"MODEL_UNREACHABLE"');
		await expect.poll(() => upstreamClosed).toBe(true);
		const after = await call();
		expect([after.status, ((await after.json()) as { code: string }).code]).toEqual([
			503,
			'SERVER_UNAVAILABLE',
		]);
	});
});

describe('P5-C5: the key, its shape and its forms (10.2.3 step 6)', () => {
	it("P5-C5: takes only keys the redactor can match: `models.rs`' `key_shaped`", () => {
		for (const key of ['sk-ant-0123456789', 'a'.repeat(8), 'x/<y>&z-01', 'a'.repeat(4096)])
			expect(keyShaped(key), key).toBe(true);
		for (const key of [
			'short',
			'a'.repeat(4097),
			'has space',
			'quote"key-x',
			'back\\slash-x',
			'café-key-x',
			'tab\tkey-xx',
		])
			expect(keyShaped(key), key).toBe(false);
	});

	it('P5-C5: refuses the key as written, with `/` escaped or not, and `<`, `>`, `&` as escapes in either case', () => {
		const key = 'sk-a/b<c>d&e-0123';
		const slashed = key.replaceAll('/', '\\/');
		const lower = (text: string) =>
			text.replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
		const upper = (text: string) =>
			text.replaceAll('<', '\\u003C').replaceAll('>', '\\u003E').replaceAll('&', '\\u0026');
		for (const form of [key, slashed, lower(key), lower(slashed), upper(key), upper(slashed)]) {
			const guard = new ModelStreamGuard(key);
			let out = '';
			let outcome: 'ok' | 'refused' | 'limit' = 'ok';
			for (const c of `x ${form} y`) {
				const step = guard.take(c);
				if (step.kind === 'emit') out += step.text;
				else {
					outcome = step.kind;
					break;
				}
			}
			if (outcome === 'ok') {
				const fin = guard.finish('');
				if (fin.kind === 'emit') out += fin.text;
				else outcome = fin.kind;
			}
			expect(outcome, form).toBe('refused');
			expect(out, form).toBe('');
		}
	});

	it('P5-C5: hosted api/copilot/model aborts split-delta key echo with MODEL_STREAM_REFUSED, zero leaked prefix, and cancels upstream', async () => {
		const key = 'sk-hosted-01234567';
		let upstreamClosed = false;
		const endpoint = await listen((_incoming, outgoing) => {
			outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
			for (const ch of key) {
				outgoing.write(
					`data: {"choices":[{"index":0,"delta":{"content":${JSON.stringify(ch)}}}]}\n\n`
				);
			}
			// Keep connection open so we prove the host cancels upstream on refusal.
			outgoing.on('close', () => {
				upstreamClosed = true;
			});
		});
		const module = createCopilotModule({
			providers: [{ id: 'local', kind: 'openai-compatible', model: 'm', endpoint, key }],
		});
		const call = await mounted(module);
		const res = await call();
		expect(res.status).toBe(200);
		const nonce = res.headers.get('loam-stream');
		expect(nonce).toMatch(/^[0-9a-f]{24}$/);
		const body = await res.text();
		expect(body).toBe(
			`\n\nevent: loam-error\nid: ${nonce}\ndata: {"code":"MODEL_STREAM_REFUSED"}\n\n`
		);
		await expect.poll(() => upstreamClosed).toBe(true);
	});

	it("P5-C6: `api/copilot/call` answers 404 when the module holds only a caller's services, with no `callAsCopilot`", async () => {
		const module = createCopilotModule({ providers: [] });
		const handler = module.register(services());
		const base = await listen((incoming, outgoing) => void handler(incoming, outgoing, '/call'));
		const answer = await fetch(`${base}/`, { method: 'POST', body: '{}' });
		expect(answer.status).toBe(404);
	});
});
