/**
 * @fileoverview Whether a message sent with chat-send reaches the people connected to the room.
 */

import { createDirectRegistry } from '@lushly-dev/afd-server';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { chatConnect, chatSend } from './commands/index.js';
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

/** Join a room over a WebSocket, keeping the text of every chat message it gets. */
async function join(nickname: string, roomId = 'general', at = port) {
	const { data } = await chatConnect.handler({ roomId, nickname }, {});
	const token = (data?.credentials as { token: string } | undefined)?.token;
	const socket = new WebSocket(`ws://127.0.0.1:${at}/rooms/${roomId}?token=${token}`);
	const texts: string[] = [];
	await new Promise<void>((resolve) => {
		socket.on('message', (raw) => {
			const message = JSON.parse(raw.toString()) as { type: string; text: string };
			if (message.type === 'welcome') resolve();
			if (message.type === 'message') texts.push(message.text);
		});
	});
	return { socket, texts };
}

/** Call chat-send with its input checked first, as the server does. */
const sendAsAgent = (text: string) =>
	createDirectRegistry([chatSend]).execute('chat-send', { roomId: 'general', text });

const savedTexts = () => chatService.getMessages({ roomId: 'general' }).map((m) => m.text);

const aMoment = () => new Promise((resolve) => setTimeout(resolve, 300));

it('shows Ada what Bo sends over a WebSocket', async () => {
	const ada = await join('Ada');
	const bo = await join('Bo');
	bo.socket.send(JSON.stringify({ type: 'message', text: 'Hello' }));
	await aMoment();
	expect(ada.texts).toEqual(['Hello']);
});

it('shows Ada what an agent sends with chat-send', async () => {
	const ada = await join('Ada');
	const sent = await chatSend.handler({ roomId: 'general', text: 'Hello' }, {});
	expect(sent.success).toBe(true);
	await aMoment();
	expect(ada.texts, 'Ada never sees the agent').toEqual(['Hello']);
});

it('sends each message once to everyone in its room and to nobody else', async () => {
	const second = createWebSocketServer({ port: 0 });
	try {
		const ada = await join('Ada');
		const bo = await join('Bo', 'general', (await second.ready).port);
		const cy = await join('Cy', 'random');
		bo.socket.send(JSON.stringify({ type: 'message', text: 'from a socket' }));
		await expect.poll(() => ada.texts).toEqual(['from a socket']);
		await chatSend.handler({ roomId: 'general', text: 'from an agent' }, {});
		await aMoment();
		expect(ada.texts, 'Ada').toEqual(['from a socket', 'from an agent']);
		expect(bo.texts, 'Bo, on another server').toEqual(['from a socket', 'from an agent']);
		expect(cy.texts, 'Cy, in another room').toEqual([]);
	} finally {
		await second.close();
	}
});

it('refuses a chat-send of only spaces, tabs and line breaks', async () => {
	const ada = await join('Ada');
	const sent = await sendAsAgent(' \t\r\n');
	await aMoment();
	expect(savedTexts(), 'saved').toEqual([]);
	expect(ada.texts, 'Ada').toEqual([]);
	expect(sent.error?.code).toBe('VALIDATION_ERROR');
});

it('trims a chat-send before counting, saving and sending it', async () => {
	const ada = await join('Ada');
	const longest = 'x'.repeat(2000);
	expect((await sendAsAgent(' \tHello Ada\n ')).success).toBe(true);
	expect((await sendAsAgent(`  ${longest}  `)).success, '2,000 characters once trimmed').toBe(true);
	await expect.poll(() => ada.texts).toEqual(['Hello Ada', longest]);
	expect(savedTexts()).toEqual(['Hello Ada', longest]);
});
