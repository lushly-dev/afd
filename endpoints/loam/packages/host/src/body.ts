/**
 * A request body's reader and a `413`'s close, shared by `api/kernel/call` (6.2), the copilot routes (10.2.3) and the
 * relay (8.1): read at most the limit, and on a refusal let the client read the answer before the connection goes,
 * within one bound for the connection (#3521, #3540). Node's own modules only, so `host.ts`'s static graph stays light.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

/** How long a `413`'s connection stays open, half-closed, for its client to read the answer (#3540)... */
export const LINGER_MS = 2_000;
/** ...and how much more of the body the host reads, and drops, before it destroys the socket at once. */
export const LINGER_BYTES = 4 * 1024 * 1024;

/** Sockets a `413` is closing (`tooLarge`), each with what it had read at its first: one wait, one budget, no more served. */
const CLOSING = new WeakMap<Socket, number>();

/** Why `tooLarge` or `unlessClosing` destroyed a closing socket, when it did rather than the client closing its side. */
export type LingerEnd = 'bytes' | 'requests' | 'timeout';
/** The first reason `body.ts` destroyed each closing socket. */
const ENDED = new WeakMap<Socket, LingerEnd>();

/** Records the first reason `body.ts` destroyed `socket` and destroys it. */
function cut(socket: Socket, reason: LingerEnd): void {
	if (!ENDED.has(socket)) ENDED.set(socket, reason);
	socket.destroy();
}

/** Why `body.ts` destroyed `socket`, or `undefined` when `body.ts` did not destroy it. */
export function lingerEnd(socket: Socket): LingerEnd | undefined {
	return ENDED.get(socket);
}

/** Destroys `socket` once it has read `LINGER_BYTES` more than at its first `413`: the whole connection's budget. */
function charge(socket: Socket): () => void {
	return () => {
		if (socket.bytesRead - (CLOSING.get(socket) ?? socket.bytesRead) > LINGER_BYTES)
			cut(socket, 'bytes');
	};
}

/** How many requests pipelined after a `413` a connection may send before it is destroyed (`unlessClosing`). */
export const UNSERVED_MAX = 8;
/** Each closing socket's count of them. */
const UNSERVED = new WeakMap<Socket, number>();

/**
 * A request listener that serves nothing on a connection a `413` is closing (`tooLarge`). Node dispatches every request
 * a client pipelines after the refused one, though no answer of theirs is sent after `Connection: close`, so each would
 * run its route and a refused one would bring a fresh budget (RFC 9112's 9.6). Instead such a request is never handed
 * on or answered: its headers and body are read and dropped against the connection's one budget, while the `413` waits
 * for its client. No answer is ever owed to them, so Node never pauses the socket for them: past `UNSERVED_MAX` of them,
 * however small, the connection is destroyed, so a client cannot pile up requests the host holds until the close.
 */
export function unlessClosing<
	Listener extends (incoming: IncomingMessage, outgoing: ServerResponse) => unknown,
>(listener: Listener): (incoming: IncomingMessage, outgoing: ServerResponse) => void {
	return (incoming, outgoing) => {
		const socket = incoming.socket as Socket;
		if (!CLOSING.has(socket)) return void listener(incoming, outgoing);
		const unserved = (UNSERVED.get(socket) ?? 0) + 1;
		UNSERVED.set(socket, unserved);
		if (unserved > UNSERVED_MAX) return void cut(socket, 'requests');
		const spend = charge(socket);
		spend();
		incoming.on('data', spend);
		incoming.resume();
	};
}

/**
 * A `413`'s connection header, after making its close linger. A body over the limit is never read to its end, and its
 * client may still be sending it when the answer goes: a socket destroyed with bytes unread is reset, and on Windows the
 * reset discards the `413` before the client reads it (#3521, #3540). So the host half-closes at once, as
 * `Connection: close` has Node do, and destroys the socket when the client closes its side, when `LINGER_MS` has
 * passed, or when it has read `LINGER_BYTES` more than at the refusal, whichever is first. Node drains an unread body
 * while the socket stays open, as fast as the client sends it, so the byte bound is checked on every chunk. The wait
 * and the budget are the connection's, once: anything pipelined after is drained against the same budget, unserved
 * (`unlessClosing`).
 */
export function tooLarge(outgoing: ServerResponse): { connection: 'close' } {
	const incoming = outgoing.req as IncomingMessage | undefined;
	// A pipelined request's answer has no socket until the ones before it are written: the connection is its request's.
	const socket = (outgoing.socket ?? incoming?.socket ?? null) as
		| (Socket & { destroySoon?: () => void })
		| null;
	if (!socket || typeof socket.destroySoon !== 'function' || CLOSING.has(socket))
		return { connection: 'close' };
	CLOSING.set(socket, socket.bytesRead);
	const spend = charge(socket);
	if (incoming && !incoming.readableEnded && typeof incoming.on === 'function')
		incoming.on('data', spend);
	let timer: ReturnType<typeof setTimeout> | undefined;
	// Node ends a `Connection: close` answer's socket with `destroySoon`: `end()`, then `destroy()` as soon as the
	// answer is flushed. This socket closes anyway, so only its own `destroySoon` changes, to wait for the client. The
	// wait starts there, once this answer is written, after any pipelined answer before it. Node 22 to 26 call it only
	// for such an answer (`resOnFinish`, `res._last`); `too-large.test.ts`'s half-open cases fail if that changes.
	socket.destroySoon = () => {
		socket.end();
		timer = setTimeout(() => cut(socket, 'timeout'), LINGER_MS);
		timer.unref();
	};
	socket.once('close', () => {
		clearTimeout(timer);
		incoming?.off('data', spend);
	});
	return { connection: 'close' };
}

/** A header the request sent exactly once, or undefined; twice is never one value. */
export function single(incoming: IncomingMessage, name: string): string | undefined | null {
	const all = incoming.headersDistinct?.[name];
	if (all !== undefined) return all.length === 1 ? (all[0] as string) : null;
	const one = incoming.headers[name];
	return Array.isArray(one) ? null : one;
}

/**
 * The body, at most `limit` bytes; `undefined` when it is over, so nothing past it is kept. The request is never
 * destroyed here (an async iterator left early would reset the socket before the `413`): what follows the limit is
 * read and dropped, up to `LINGER_BYTES`, while the `413` waits for its client to read it (`tooLarge`).
 */
export function readBody(incoming: IncomingMessage, limit: number): Promise<Buffer | undefined> {
	const declared = Number(single(incoming, 'content-length'));
	if (Number.isFinite(declared) && declared > limit) return Promise.resolve(undefined);
	if (incoming.readableEnded) return Promise.resolve(Buffer.alloc(0));
	// A body that is only iterable (a test's stub) has no socket to keep: read it as given.
	if (typeof (incoming as { on?: unknown }).on !== 'function') return iterated(incoming, limit);
	return new Promise((done, fail) => {
		const chunks: Buffer[] = [];
		let size = 0;
		const stop = () => {
			incoming.off('data', onData);
			incoming.off('end', onEnd);
			incoming.off('error', onError);
			incoming.off('close', onClose);
		};
		const onData = (chunk: Buffer) => {
			size += chunk.length;
			if (size <= limit) return void chunks.push(chunk);
			stop();
			chunks.length = 0;
			// Still flowing: the rest is read and dropped, up to `tooLarge`'s `LINGER_BYTES`.
			incoming.resume();
			done(undefined);
		};
		const onEnd = () => {
			stop();
			done(Buffer.concat(chunks));
		};
		const onError = (cause: Error) => {
			stop();
			fail(cause);
		};
		const onClose = () => {
			stop();
			fail(new Error('The request closed before its body ended'));
		};
		incoming.on('data', onData);
		incoming.once('end', onEnd);
		incoming.once('error', onError);
		incoming.once('close', onClose);
	});
}

async function iterated(body: AsyncIterable<unknown> | Iterable<unknown>, limit: number) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of body as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > limit) return undefined;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}
