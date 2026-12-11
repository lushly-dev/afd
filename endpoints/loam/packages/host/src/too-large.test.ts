/**
 * A `413`'s close (#3521, #3540). The client may still be sending its body. It reads its answer because the host
 * half-closes and waits for it, rather than destroying the socket on bytes unread: a reset, which on Windows discards
 * the answer. The wait is bounded: a client that never closes its side has its socket destroyed after `LINGER_MS`,
 * and the host reads at most `LINGER_BYTES` more of a body however much is sent. A pipelined request's `413`, written
 * after an earlier answer, waits the same way. Over plain HTTP on a loopback port, with only `readBody` and `tooLarge`
 * in the handler, as `api/kernel/call`, the copilot routes and the relay use them.
 */

import { createServer, request, type Server } from 'node:http';
import { type AddressInfo, connect, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	LINGER_BYTES,
	LINGER_MS,
	type LingerEnd,
	lingerEnd,
	readBody,
	tooLarge,
	unlessClosing,
} from './body.js';

const LIMIT = 64 * 1024;
const ANSWER = '{"code":"REQUEST_TOO_LARGE"}\n';
let server: Server;
let port: number;
/** How many requests reached the handler. */
let handled = 0;

interface Linger {
	/** When the answer was flushed, and when its socket closed. */
	flushed: number;
	closed: number;
	/** What the socket had read when the answer was flushed, and when it closed. */
	readAtAnswer: number;
	readAtClose: number;
	/** Why `body.ts` destroyed the socket, or `undefined` when `body.ts` did not destroy it. */
	ended: LingerEnd | undefined;
}
/** Each oversized request's linger, in the host, in order. */
const lingers: Promise<Linger>[] = [];

beforeAll(async () => {
	// Behind `unlessClosing`, as the host's listener is.
	server = createServer(
		unlessClosing(async (incoming, outgoing) => {
			handled += 1;
			if (incoming.url === '/slow') {
				await new Promise((done) => setTimeout(done, 100));
				outgoing.writeHead(200, { 'content-length': 2 });
				return void outgoing.end('ok');
			}
			const socket = incoming.socket as Socket;
			lingers.push(
				new Promise((done) => {
					const linger = { flushed: 0, closed: 0, readAtAnswer: 0, readAtClose: 0 };
					outgoing.once('finish', () => {
						linger.flushed = Date.now();
						linger.readAtAnswer = socket.bytesRead;
					});
					socket.once('close', () =>
						done({
							...linger,
							closed: Date.now(),
							readAtClose: socket.bytesRead,
							ended: lingerEnd(socket),
						})
					);
				})
			);
			const body = await readBody(incoming, LIMIT);
			if (body !== undefined) throw new Error('every request here is over the limit');
			outgoing.writeHead(413, {
				'content-type': 'application/json',
				'content-length': Buffer.byteLength(ANSWER),
				...tooLarge(outgoing),
			});
			outgoing.end(ANSWER);
		})
	);
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
	server.closeAllConnections();
	await new Promise<void>((done) => server.close(() => done()));
});

/** A POST writing `size` bytes, declared, or chunked when `declare` is false: its answer, or the client's error. */
function send(size: number, declare = true) {
	return new Promise<{ status: number; connection: string | undefined; body: string } | string>(
		(done) => {
			const outgoing = request(
				{
					host: '127.0.0.1',
					port,
					path: '/',
					method: 'POST',
					headers: declare ? { 'content-length': String(size) } : {},
				},
				(incoming) => {
					let body = '';
					incoming.on('data', (part: Buffer) => {
						body += part.toString('utf8');
					});
					incoming.on('end', () =>
						done({
							status: incoming.statusCode ?? 0,
							connection: incoming.headers.connection,
							body,
						})
					);
				}
			);
			outgoing.on('error', (cause: NodeJS.ErrnoException) => done(cause.code ?? cause.message));
			const piece = Buffer.alloc(1024 * 1024, 0x78);
			let left = size;
			const write = () => {
				while (left > 0) {
					const part = left >= piece.length ? piece : piece.subarray(0, left);
					left -= part.length;
					if (!outgoing.write(part)) return void outgoing.once('drain', write);
				}
				outgoing.end();
			};
			write();
			// A client sending far more than the host will read stops once it has the answer.
			outgoing.once('response', () => setTimeout(() => outgoing.destroy(), LINGER_MS + 500));
		}
	);
}

/** A raw, half-open connection: the host's FIN does not end the client's side, so only the host ends it. */
function halfOpen(text: string) {
	const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
	const read = { text: '' };
	socket.on('error', () => {});
	socket.on('data', (part: Buffer) => {
		read.text += part.toString('latin1');
	});
	socket.write(text);
	return { socket, read };
}

describe("a 413's close waits for its client, within bounds", () => {
	it('lets a client still writing a 2,000,000-byte body read the 413, every time, declared or chunked', async () => {
		const answers = [];
		for (let i = 0; i < 3; i++) answers.push(await send(2_000_000));
		for (let i = 0; i < 3; i++) answers.push(await send(2_000_000, false));
		// Destroyed at once, Windows reset every one of these before the client read it (#3521).
		for (const answer of answers)
			expect(answer).toEqual({ status: 413, connection: 'close', body: ANSWER });
	});

	it('destroys the socket of a client that never closes its side, `LINGER_MS` after the answer', async () => {
		const at = lingers.length;
		const { socket, read } = halfOpen(
			`POST / HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 4000000\r\n\r\n${'x'.repeat(LIMIT * 2)}`
		);
		try {
			await expect.poll(() => lingers.length > at).toBe(true);
			const { flushed, closed, ended } = (await lingers[at]) as Linger;
			expect(read.text).toMatch(/^HTTP\/1\.1 413 /);
			expect(read.text.toLowerCase()).toContain('connection: close');
			expect(ended).toBe('timeout');
			expect(closed - flushed).toBeGreaterThanOrEqual(LINGER_MS - 250);
			expect(closed - flushed).toBeLessThan(LINGER_MS + 3_000);
		} finally {
			socket.destroy();
		}
	});

	it('reads at most `LINGER_BYTES` more of a body a client keeps sending, declared or chunked', async () => {
		for (const declare of [true, false]) {
			const at = lingers.length;
			// A half-open client that writes until the host ends the connection, and never closes its side.
			const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
			let text = '';
			socket.on('error', () => {});
			socket.on('data', (part: Buffer) => {
				text += part.toString('latin1');
			});
			const piece = Buffer.alloc(1024 * 1024, 0x78);
			const framed = declare
				? piece
				: Buffer.concat([
						Buffer.from(`${piece.length.toString(16)}\r\n`),
						piece,
						Buffer.from('\r\n'),
					]);
			socket.write(
				`POST / HTTP/1.1\r\nhost: 127.0.0.1\r\n${declare ? 'content-length: 200000000' : 'transfer-encoding: chunked'}\r\n\r\n`
			);
			const flood = () => {
				while (!socket.destroyed && socket.writable) if (!socket.write(framed)) return;
			};
			socket.on('drain', flood);
			flood();
			try {
				await expect.poll(() => lingers.length > at).toBe(true);
				const { flushed, closed, readAtAnswer, readAtClose, ended } = (await lingers[at]) as Linger;
				const kind = declare ? 'declared' : 'chunked';
				expect(text, kind).toMatch(/^HTTP\/1\.1 413 /);
				expect(ended, kind).toBe('bytes');
				expect(readAtClose - readAtAnswer, kind).toBeLessThanOrEqual(LINGER_BYTES + 1024 * 1024);
				expect(closed - flushed, kind).toBeLessThan(LINGER_MS + 3_000);
			} finally {
				socket.destroy();
			}
		}
	});

	it("waits the same way for a pipelined request's 413, written after the answer before it", async () => {
		const at = lingers.length;
		const { socket, read } = halfOpen(
			'POST /slow HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 0\r\n\r\n' +
				`POST / HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 4000000\r\n\r\n${'x'.repeat(LIMIT * 2)}`
		);
		try {
			await expect.poll(() => lingers.length > at).toBe(true);
			const { flushed, closed, ended } = (await lingers[at]) as Linger;
			expect(read.text).toMatch(/^HTTP\/1\.1 200 [\s\S]*HTTP\/1\.1 413 /);
			expect(ended).toBe('timeout');
			expect(closed - flushed).toBeGreaterThanOrEqual(LINGER_MS - 250);
		} finally {
			socket.destroy();
		}
	});

	it('serves nothing pipelined after a refused request, and reads at most `LINGER_BYTES` more on its connection', async () => {
		const at = lingers.length;
		const before = handled;
		const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
		let text = '';
		socket.on('error', () => {});
		socket.on('data', (part: Buffer) => {
			text += part.toString('latin1');
		});
		// One request over the limit, sent whole, then requests each declaring `LINGER_BYTES`, written until the host ends
		// the connection: each would have brought a fresh budget, and each one under the limit would have run.
		socket.write(
			`POST / HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: ${LIMIT * 2}\r\n\r\n${'x'.repeat(LIMIT * 2)}`
		);
		const next = Buffer.concat([
			Buffer.from(`POST / HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: ${LINGER_BYTES}\r\n\r\n`),
			Buffer.alloc(LINGER_BYTES, 0x78),
			Buffer.from('POST /slow HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 0\r\n\r\n'),
		]);
		const flood = () => {
			while (!socket.destroyed && socket.writable) if (!socket.write(next)) return;
		};
		socket.on('drain', flood);
		flood();
		try {
			await expect.poll(() => lingers.length > at).toBe(true);
			const { readAtAnswer, readAtClose, ended } = (await lingers[at]) as Linger;
			// Past the connection's budget its socket is destroyed, so a client flooding this fast may lose the 413 to the
			// reset, as an abusive client may: what matters is that nothing more ran or was answered.
			expect((text.match(/HTTP\/1\.1 /g) ?? []).length).toBeLessThanOrEqual(1);
			expect(handled - before).toBe(1);
			expect(ended).toBe('bytes');
			expect(readAtClose - readAtAnswer).toBeLessThanOrEqual(LINGER_BYTES + 1024 * 1024);
		} finally {
			socket.destroy();
		}
	});
	it('cuts a connection that pipelines bodiless requests after a refused one, small or with large headers', async () => {
		const padding = 'x'.repeat(4 * 1024);
		for (const next of [
			'GET / HTTP/1.1\r\nhost: x\r\n\r\n',
			`GET / HTTP/1.1\r\nhost: x\r\nx-pad: ${padding}\r\n\r\n`,
		]) {
			const at = lingers.length;
			const before = handled;
			const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
			socket.on('error', () => {});
			socket.write(
				`POST / HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: ${LIMIT * 2}\r\n\r\n${'x'.repeat(LIMIT * 2)}`
			);
			// Bodiless requests charge no body, and none is ever answered, so Node never pauses the socket for them: with no
			// cap they piled up by the million and their teardown froze the host for over a minute (#3540's review).
			const batch = Buffer.from(next.repeat(256));
			const flood = () => {
				while (!socket.destroyed && socket.writable) if (!socket.write(batch)) return;
			};
			socket.on('drain', flood);
			flood();
			try {
				await expect.poll(() => lingers.length > at).toBe(true);
				const { readAtAnswer, readAtClose, ended } = (await lingers[at]) as Linger;
				const kind = next.includes('x-pad') ? 'padded' : 'small';
				expect(handled - before, kind).toBe(1);
				expect(readAtClose - readAtAnswer, kind).toBeLessThanOrEqual(LINGER_BYTES + 1024 * 1024);
				// Cut at once by the unserved-request cap rather than the `LINGER_MS` timer; only the socket's
				// `close` event is late under load while Node finishes parsing requests already in the buffer (#4963).
				expect(ended, kind).toBe('requests');
			} finally {
				socket.destroy();
			}
		}
	});
});
