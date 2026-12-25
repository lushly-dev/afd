import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientFor } from './handler-call.js';
import { createPeer, createPortPeer } from './rpc.js';

const closers: Array<() => void> = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
	vi.unstubAllGlobals();
});

/** A handler's `ctx.client`, over a port whose other end answers every call with success. */
function handlerClient() {
	const { port1, port2 } = new MessageChannel();
	const host = createPortPeer(port2);
	host.handle('tools/call', () => ({ structuredContent: { success: true, data: 'answered' } }));
	const peer = createPortPeer(port1);
	closers.push(
		() => peer.close(),
		() => host.close()
	);
	return clientFor(peer);
}

describe("a client call's input", () => {
	it('control: plain JSON is sent and answered', async () => {
		await expect(handlerClient().call('note-add', { text: 'hello' })).resolves.toMatchObject({
			success: true,
		});
	});

	it('answers a failure when the input cannot be copied', async () => {
		const answer = await handlerClient()
			.call('note-add', { text: 'hello', onDone: () => {} })
			.catch((cause: unknown) => `call() rejected instead of answering: ${String(cause)}`);
		expect(answer).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } });
	});

	it("answers a view's call the same way, over its parent window", async () => {
		vi.stubGlobal('window', {
			parent: { postMessage: (message: unknown) => void structuredClone(message) },
			addEventListener: () => {},
		});
		await expect(
			clientFor(createPeer()).call('note-add', { text: 'hello', onDone: () => {} })
		).resolves.toMatchObject({
			success: false,
			error: {
				code: 'VALIDATION_ERROR',
				message: expect.stringContaining('note-add'),
				suggestion: expect.stringContaining('JSON values'),
			},
		});
	});

	it('forgets a call it could not send, and the client still answers the next', async () => {
		const client = handlerClient();
		const { signal } = new AbortController();
		await client.call('note-add', { onDone: () => {} }, { signal }).catch(() => {});
		expect(getEventListeners(signal, 'abort')).toHaveLength(0);
		await expect(client.call('note-add', { text: 'hello' })).resolves.toMatchObject({
			success: true,
		});
	});
});
