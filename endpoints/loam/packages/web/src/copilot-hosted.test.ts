/**
 * P5-C5's browser half (phase 5 specification, 10.2.5): the hosted model transport posts `{ provider, body }` to
 * `<base>api/copilot/model` with `Loam-Person`, maps the host's refusals (a `401` or `409` refreshes the session; a
 * provider's refusal is its status with no body, as the desktop's is), passes a `200` stream on, throws the host's
 * terminal `loam-error` frame's code, aborts with the turn, and `createHostTransport` picks it only on a hosted page.
 */

import type { CopilotProviderV1 } from '@lushly-dev/loam-kernel/copilot';
import { describe, expect, it } from 'vitest';
import { createHostedModelTransport, createHostTransport } from './copilot.js';
import { createSessionRefresh } from './session-refresh.js';

const LOCAL: CopilotProviderV1 = { id: 'local', kind: 'openai-compatible', model: 'm' };
const TEST: CopilotProviderV1 = { id: 'scripted', kind: 'test', model: 'script' };
const URL_ = 'https://loam.example/loam/api/copilot/model';

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			controller.close();
		},
	});
}

function fakeFetch(answer: () => Response) {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	return {
		calls,
		fetch: (async (url: string, init: RequestInit) => {
			calls.push({ url, init });
			if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
			return answer();
		}) as unknown as typeof globalThis.fetch,
	};
}

async function read(body: AsyncIterable<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	let text = '';
	for await (const chunk of body) text += decoder.decode(chunk, { stream: true });
	return text + decoder.decode();
}

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('P5-C5: the hosted model transport (10.2.5)', () => {
	it('P5-C5: posts { provider, body } same-origin with Loam-Person, and passes a 200 stream on whole', async () => {
		const text = `${'data: {"x":1}\n\n'.repeat(40)}data: [DONE]\n\n`;
		const fake = fakeFetch(
			() =>
				new Response(
					streamOf(
						Array.from({ length: Math.ceil(text.length / 7) }, (_, at) =>
							text.slice(at * 7, at * 7 + 7)
						)
					),
					{ status: 200 }
				)
		);
		const transport = createHostedModelTransport({
			url: URL_,
			person: () => 'usr_olu',
			refreshSession: () => {},
			fetch: fake.fetch,
		});
		const answer = await transport.send(LOCAL, { messages: [] }, new AbortController().signal);
		expect(answer.status).toBe(200);
		expect(await read(answer.body)).toBe(text);
		const [call] = fake.calls;
		expect(call?.url).toBe(URL_);
		expect(call?.init.credentials).toBe('same-origin');
		expect(call?.init.headers).toEqual({
			'content-type': 'application/json',
			'loam-person': 'usr_olu',
		});
		expect(JSON.parse(call?.init.body as string)).toEqual({
			provider: 'local',
			body: { messages: [] },
		});
	});

	const NONCE = '0123456789abcdef01234567';
	const frame = (code: string, nonce = NONCE) =>
		`\n\nevent: loam-error\nid: ${nonce}\ndata: {"code":"${code}"}\n\n`;
	const streamed = (chunks: string[], nonce: string | null = NONCE) =>
		new Response(streamOf(chunks), {
			status: 200,
			headers: nonce === null ? {} : { 'loam-stream': nonce },
		});

	it("P5-C5: a provider's event shaped as the host's frame, without the response's nonce, is passed on as text", async () => {
		for (const [nonce, id] of [
			[NONCE, 'ffffffffffffffffffffffff'],
			[null, NONCE],
		] as const) {
			const text = `data: {"x":1}${frame('MODEL_STREAM_LIMIT', id)}`;
			const transport = createHostedModelTransport({
				url: URL_,
				person: () => 'usr_olu',
				refreshSession: () => {},
				fetch: fakeFetch(() => streamed([text], nonce)).fetch,
			});
			const answer = await transport.send(LOCAL, {}, new AbortController().signal);
			expect(await read(answer.body)).toBe(text);
		}
		// A provider's event in the frame's shape with no id at all is the provider's text too.
		const bare = 'data: {"x":1}\n\nevent: loam-error\ndata: {"code":"MODEL_STREAM_LIMIT"}\n\n';
		const transport = createHostedModelTransport({
			url: URL_,
			person: () => 'usr_olu',
			refreshSession: () => {},
			fetch: fakeFetch(() => streamed([bare])).fetch,
		});
		const answer = await transport.send(LOCAL, {}, new AbortController().signal);
		expect(await read(answer.body)).toBe(bare);
	});

	it('P5-C5: never splits a character at the hold-back', async () => {
		for (let pad = 120; pad < 136; pad += 1) {
			const text = `a\u{1F600}${'x'.repeat(pad)}\u{1F600}b`;
			const transport = createHostedModelTransport({
				url: URL_,
				person: () => 'usr_olu',
				refreshSession: () => {},
				fetch: fakeFetch(() => streamed([text])).fetch,
			});
			const answer = await transport.send(LOCAL, {}, new AbortController().signal);
			expect(await read(answer.body), String(pad)).toBe(text);
		}
	});

	it("P5-C5: throws the host's terminal loam-error frame's code after the text before it", async () => {
		for (const code of ['MODEL_STREAM_LIMIT', 'MODEL_STREAM_REFUSED', 'MODEL_UNREACHABLE']) {
			const fake = fakeFetch(() => streamed(['data: {"x":1}\n\ndata: {"x', frame(code)]));
			const transport = createHostedModelTransport({
				url: URL_,
				person: () => 'usr_olu',
				refreshSession: () => {},
				fetch: fake.fetch,
			});
			const answer = await transport.send(LOCAL, {}, new AbortController().signal);
			const decoder = new TextDecoder();
			let seen = '';
			await expect(
				(async () => {
					for await (const chunk of answer.body) seen += decoder.decode(chunk);
				})()
			).rejects.toMatchObject({ code });
			expect(seen).toBe('data: {"x":1}\n\ndata: {"x');
		}
	});

	it('P5-C5: refreshes the session on a 401 or a 409 and throws its code', async () => {
		for (const [status, code] of [
			[401, 'UNAUTHORIZED'],
			[409, 'SESSION_CHANGED'],
		] as const) {
			let refreshed = 0;
			const transport = createHostedModelTransport({
				url: URL_,
				person: () => 'usr_olu',
				refreshSession: () => {
					refreshed += 1;
				},
				fetch: fakeFetch(() => json(status, { code, message: 'x', suggestion: 'y' })).fetch,
			});
			await expect(transport.send(LOCAL, {}, new AbortController().signal)).rejects.toMatchObject({
				code,
			});
			expect(refreshed).toBe(1);
		}
	});

	it("P5-C5: answers a provider's refusal as its status with no body, and any other refusal as its code", async () => {
		const refused = createHostedModelTransport({
			url: URL_,
			person: () => 'usr_olu',
			refreshSession: () => {},
			fetch: fakeFetch(() => json(502, { code: 'MODEL_REFUSED', upstreamStatus: 429 })).fetch,
		});
		const answer = await refused.send(LOCAL, {}, new AbortController().signal);
		expect(answer.status).toBe(429);
		expect(await read(answer.body)).toBe('');
		for (const [status, body, code] of [
			[502, { code: 'MODEL_UNREACHABLE' }, 'MODEL_UNREACHABLE'],
			[400, { code: 'MODEL_BODY_REFUSED' }, 'MODEL_BODY_REFUSED'],
			[429, { code: 'RATE_LIMITED' }, 'RATE_LIMITED'],
			[403, { code: 'WORKSPACE_NOT_MEMBER' }, 'WORKSPACE_NOT_MEMBER'],
			[502, { code: 'MODEL_REFUSED', upstreamStatus: 200 }, 'MODEL_REFUSED'],
			[400, { code: 'MODEL_REFUSED', upstreamStatus: 429 }, 'MODEL_REFUSED'],
			[500, 'not json', 'MODEL_UNREACHABLE'],
			[400, { code: 'not a code' }, 'MODEL_UNREACHABLE'],
		] as const) {
			const transport = createHostedModelTransport({
				url: URL_,
				person: () => 'usr_olu',
				refreshSession: () => {},
				fetch: fakeFetch(() => json(status, body)).fetch,
			});
			await expect(
				transport.send(LOCAL, {}, new AbortController().signal),
				JSON.stringify(body)
			).rejects.toMatchObject({ code });
		}
	});

	it('P5-C5: passes the turn’s signal to the request, so a stop aborts it', async () => {
		const fake = fakeFetch(() => new Response(streamOf([]), { status: 200 }));
		const transport = createHostedModelTransport({
			url: URL_,
			person: () => 'usr_olu',
			refreshSession: () => {},
			fetch: fake.fetch,
		});
		const stop = new AbortController();
		stop.abort();
		await expect(transport.send(LOCAL, {}, stop.signal)).rejects.toMatchObject({
			code: 'MODEL_UNREACHABLE',
		});
		expect(fake.calls[0]?.init.signal).toBe(stop.signal);
	});

	it('P5-C5: `createHostTransport` sends a real kind to the hosted route only when given one, and `test` in the page', async () => {
		const fake = fakeFetch(() => new Response(streamOf(['data: [DONE]\n\n']), { status: 200 }));
		const target = new EventTarget() as unknown as Window;
		const hosted = createHostTransport(target, {}, null, {
			url: URL_,
			person: () => 'usr_olu',
			refreshSession: () => {},
			fetch: fake.fetch,
		});
		expect((await hosted.send(LOCAL, {}, new AbortController().signal)).status).toBe(200);
		expect(fake.calls).toHaveLength(1);
		await expect(hosted.send(TEST, {}, new AbortController().signal)).resolves.toBeDefined();
		expect(fake.calls).toHaveLength(1);
		const plain = createHostTransport(target, {}, null);
		await expect(plain.send(LOCAL, {}, new AbortController().signal)).rejects.toMatchObject({
			code: 'COPILOT_PROVIDER_UNKNOWN',
		});
	});

	it("P5-C5: the session's model route names `<base>api/copilot/model` and shares the one refresh", () => {
		const session = createSessionRefresh('https://loam.example/loam/');
		let refreshed = 0;
		session.use({ refreshSession: () => (refreshed += 1) });
		const route = session.modelRoute(() => 'usr_olu');
		expect(route.url).toBe(URL_);
		expect(route.person()).toBe('usr_olu');
		route.refreshSession();
		expect(refreshed).toBe(1);
		const ports = session.identityPorts({}, true);
		expect(typeof ports.serverCall).toBe('function');
		expect(typeof ports.copilotCall).toBe('function');
		expect(session.identityPorts({}, false)).toEqual({});
	});
});
