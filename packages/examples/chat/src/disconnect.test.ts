/**
 * @fileoverview What chat-disconnect does to the room and to the session's WebSocket.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { chatConnect, chatDisconnect } from './commands/index.js';
import { chatService } from './services/chat.js';
import { type ChatRealtimeServer, createWebSocketServer } from './ws-server.js';

let realtime: ChatRealtimeServer;
let port: number;

beforeEach(async () => {
	chatService.clear();
	realtime = createWebSocketServer({ port: 0 });
	port = (await realtime.ready).port;
});
afterEach(() => realtime.close());

async function session(nickname: string) {
	const { data } = await chatConnect.handler({ roomId: 'general', nickname }, {});
	return data?.credentials as { token: string; sessionId: string };
}

/** Open the session's WebSocket, once the server has welcomed it. */
async function join({ token }: { token: string }): Promise<WebSocket> {
	const socket = new WebSocket(`ws://127.0.0.1:${port}/rooms/general?token=${token}`);
	await new Promise((resolve, reject) => {
		socket.once('message', resolve);
		socket.once('error', reject);
	});
	return socket;
}

/** Close a WebSocket, once the server has handled the close. */
async function leave(socket: WebSocket): Promise<void> {
	const open = realtime.wss.clients.size;
	socket.close();
	await expect.poll(() => realtime.wss.clients.size).toBe(open - 1);
}

const people = () => chatService.getRoom('general')?.participants;

describe('chat-disconnect', () => {
	it('starts from a room with one person in it', async () => {
		await join(await session('Ada'));
		expect(people()).toBe(1);
	});

	it('leaves the count alone for a session that never joined', async () => {
		await join(await session('Ada'));
		const { sessionId } = await session('Bo');
		await chatDisconnect.handler({ sessionId }, {});
		expect(people(), 'Ada is in the room and nobody is counted').toBe(1);
	});

	it('takes a session that is ended twice off the count once', async () => {
		await join(await session('Ada'));
		const bo = await session('Bo');
		await join(bo);
		await chatDisconnect.handler({ sessionId: bo.sessionId }, {});
		await chatDisconnect.handler({ sessionId: bo.sessionId }, {});
		expect(people()).toBe(1);
	});

	it('takes a session that is ended and then closes its WebSocket off the count once', async () => {
		await join(await session('Ada'));
		const bo = await session('Bo');
		const socket = await join(bo);
		await chatDisconnect.handler({ sessionId: bo.sessionId }, {});
		await leave(socket);
		expect(people()).toBe(1);
	});

	it('counts a session that reconnects before its old WebSocket closes', async () => {
		const ada = await session('Ada');
		const old = await join(ada);
		const current = await join(ada);
		await leave(old);
		expect(people(), 'the new WebSocket is still open').toBe(1);
		await leave(current);
		expect(people(), 'nobody is left').toBe(0);
	});

	it("closes the session's WebSocket", async () => {
		const ada = await session('Ada');
		const socket = await join(ada);
		const closed = new Promise((resolve) => socket.once('close', () => resolve('closed')));
		await chatDisconnect.handler({ sessionId: ada.sessionId }, {});
		const waited = new Promise((resolve) => setTimeout(resolve, 500, 'still open'));
		expect(await Promise.race([closed, waited]), 'the WebSocket stays open').toBe('closed');
	});

	it('closes every WebSocket of the ended session and no other', async () => {
		const ada = await join(await session('Ada'));
		const bo = await session('Bo');
		const sockets = [await join(bo), await join(bo)];
		await chatDisconnect.handler({ sessionId: bo.sessionId }, {});
		await expect.poll(() => realtime.wss.clients.size).toBe(1);
		await expect
			.poll(() => sockets.map((s) => s.readyState))
			.toEqual([WebSocket.CLOSED, WebSocket.CLOSED]);
		expect(ada.readyState, 'Ada is still connected').toBe(WebSocket.OPEN);
		expect(people()).toBe(1);
	});

	it('drops a message that arrives once the session has ended', async () => {
		const ada = await session('Ada');
		const socket = await join(ada);
		await chatDisconnect.handler({ sessionId: ada.sessionId }, {});
		socket.send(JSON.stringify({ type: 'message', text: 'too late' }));
		await expect.poll(() => realtime.wss.clients.size).toBe(0);
		expect(chatService.getMessages({ roomId: 'general' })).toEqual([]);
	});

	it('lets a dropped session reconnect, and refuses it once it has ended', async () => {
		const ada = await session('Ada');
		await leave(await join(ada));
		const socket = await join(ada);
		expect(people(), 'a dropped session may come back').toBe(1);

		await chatDisconnect.handler({ sessionId: ada.sessionId }, {});
		const again = new WebSocket(`ws://127.0.0.1:${port}/rooms/general?token=${ada.token}`);
		const reply = new Promise((resolve) =>
			again.once('message', (data) => resolve(JSON.parse(String(data))))
		);
		expect(await reply).toMatchObject({
			type: 'error',
			message: expect.stringContaining('chat-connect'),
		});
		await expect
			.poll(() => [socket.readyState, again.readyState])
			.toEqual([WebSocket.CLOSED, WebSocket.CLOSED]);
		expect(people(), 'nobody is in the room').toBe(0);
	});
});
