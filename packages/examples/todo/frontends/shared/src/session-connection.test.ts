/**
 * @fileoverview What the page's connection badge says when polling finds the backend gone or back,
 * against the built TypeScript backend.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TodoSession } from './session.ts';

const SERVER = fileURLToPath(
	new URL('../../../backends/typescript/dist/server.js', import.meta.url)
);

let backend: ChildProcess;
let baseUrl: string;

function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const server = createServer();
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
	const healthy = () =>
		fetch(`${baseUrl}/health`).then(
			(answer) => answer.ok,
			() => false
		);
	for (let attempt = 0; attempt < 100 && !(await healthy()); attempt++)
		await new Promise((resolve) => setTimeout(resolve, 100));
}, 30_000);

afterAll(() => {
	backend.kill();
});

/** A connected session, and a switch that cuts it off from the backend. */
async function open() {
	const network = { down: false };
	const session = new TodoSession({
		baseUrl,
		pollMs: 0,
		fetch: (input, init) =>
			network.down ? Promise.reject(new TypeError('fetch failed')) : fetch(input, init),
	});
	await session.start();
	expect(session.snapshot.connected).toBe(true);
	return { session, network };
}

describe('the connection badge', () => {
	it('says Offline after a refresh that cannot reach the backend', async () => {
		const { session, network } = await open();
		network.down = true;
		await session.refresh();
		expect(session.snapshot.connected).toBe(false);
	});

	it('says Offline after a poll that cannot reach the backend', async () => {
		const { session, network } = await open();
		network.down = true;
		await session.poll();
		expect(session.snapshot.connected, 'still Connected with no backend').toBe(false);
	});

	it('says Connected after a poll that reaches the backend again', async () => {
		const { session, network } = await open();
		network.down = true;
		await session.refresh();
		network.down = false;
		await session.poll();
		expect(session.snapshot.connected, 'still Offline with the backend back').toBe(true);
	});

	it('says Connected, with the list, once the backend answers a page opened too early', async () => {
		const { session: other } = await open();
		await other.add('Water the seedlings');
		const network = { down: true };
		const session = new TodoSession({
			baseUrl,
			pollMs: 20,
			fetch: (input, init) =>
				network.down ? Promise.reject(new TypeError('fetch failed')) : fetch(input, init),
		});
		try {
			await session.start();
			expect(session.snapshot.connected).toBe(false);
			network.down = false;
			await vi.waitFor(() => expect(session.snapshot.todos).toHaveLength(1), 5_000);
			expect(session.snapshot).toMatchObject({ connected: true, error: undefined });
			expect(session.snapshot.remote, 'the history it opened with is not news').toBeUndefined();
		} finally {
			session.stop();
		}
	});
});
