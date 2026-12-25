/**
 * @fileoverview Another client's change that lands between the shared session's two reads, the
 * history position and the list, against the built TypeScript backend (#5714).
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TodoSession } from './session.ts';

const SERVER = fileURLToPath(
	new URL('../../../backends/typescript/dist/server.js', import.meta.url)
);

let backend: ChildProcess;
let baseUrl: string;
const sessions: TodoSession[] = [];

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
		});
	});
}

beforeAll(async () => {
	const port = await freePort();
	baseUrl = `http://127.0.0.1:${port}`;
	backend = spawn(process.execPath, [SERVER], {
		env: {
			...process.env,
			TRANSPORT: 'http',
			HOST: '127.0.0.1',
			PORT: String(port),
			TODO_STORE_TYPE: 'memory',
		},
		stdio: 'ignore',
	});
	for (let attempt = 0; attempt < 160; attempt++) {
		try {
			if ((await fetch(`${baseUrl}/health`)).ok) return;
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 125));
	}
	throw new Error('The backend did not start');
}, 30_000);

afterAll(() => {
	backend?.kill();
});

afterEach(() => {
	for (const session of sessions.splice(0)) session.stop();
});

async function open(fetchWith?: typeof fetch): Promise<TodoSession> {
	const session = new TodoSession({
		baseUrl,
		pollMs: 0,
		...(fetchWith && { fetch: fetchWith }),
	});
	sessions.push(session);
	await session.start();
	return session;
}

/** Holds the next `todo-list` answer: the server has answered, and the page reads it late. */
function holdingList() {
	let armed = false;
	let answered = () => {};
	let release = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const held: typeof fetch = async (input, init) => {
		const body = typeof init?.body === 'string' ? init.body : '';
		const response = await fetch(input, init);
		if (!armed || !body.includes('"name":"todo-list"')) return response;
		armed = false;
		const text = await response.text();
		answered();
		await released;
		return new Response(text, { status: response.status, headers: response.headers });
	};
	return {
		fetch: held,
		arm(): Promise<void> {
			armed = true;
			return new Promise((resolve) => {
				answered = resolve;
			});
		},
		release: () => release(),
	};
}

const titles = (session: TodoSession) => session.snapshot.todos.map((todo) => todo.title);

describe('a change by another client', () => {
	it('control: shows at the next poll when it was made between two reads', async () => {
		const mine = await open();
		const other = await open();
		await mine.add('Mine, quiet');
		await other.add('Theirs, quiet');
		await mine.poll();
		expect(titles(mine)).toContain('Theirs, quiet');
	});

	it('shows at the next poll when it was made while my own change was refreshing', async () => {
		const slow = holdingList();
		const mine = await open(slow.fetch);
		const other = await open();
		const listed = slow.arm();
		const adding = mine.add('Mine, slow');
		await listed;
		await other.add('Theirs, meanwhile');
		slow.release();
		await adding;
		await mine.poll();
		expect(titles(mine), 'the page never learned of the other change').toContain(
			'Theirs, meanwhile'
		);
	});

	it('shows at the next poll, with a notice, when it was made while the page was starting', async () => {
		const slow = holdingList();
		const other = await open();
		const listed = slow.arm();
		const starting = open(slow.fetch);
		await listed;
		await other.add('Theirs, at the start');
		slow.release();
		const mine = await starting;
		await mine.poll();
		expect(titles(mine)).toContain('Theirs, at the start');
		expect(mine.snapshot.remote).toMatch(/1 change by agent from another client/);
	});
});
