/**
 * @fileoverview The pass-through (app keys amendment, 5.3 and 5.4): an app's server sends its request here with a token of its
 * own, and it goes on to the service with the person's key. The app is never given the key.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Agent, request as httpsRequest, type RequestOptions } from 'node:https';
import type { TLSSocket } from 'node:tls';
import type { KeyBook } from './book.js';
import { addressed, fromBrowser, sent } from './callers.js';
import { answer, answerHeaders, asKeyError, KeyError } from './errors.js';
import { badKey, type ModelService, modelService, repeats } from './services.js';

/** Sends a request to a service. A test gives one that leads to a server of its own. */
export type SendRequest = typeof httpsRequest;

/** The largest request, which is the services' own limit. */
const BODY_MAX = 100_000_000;
/** The longest error of a service that is read. */
const ERROR_MAX = 64 * 1024;
/** What an app may read of an answer beside its body. */
const ANSWERED = ['content-type', 'content-encoding', 'retry-after', 'request-id', 'x-request-id'];
/** What an app may say of its request beside the service's own headers. */
const ASKED = ['content-type', 'content-length', 'accept'];

/**
 * How a service is reached: straight, with its certificate checked, whatever the environment says of either. A connection is
 * for one request, so whether one was made says whether anything can have been sent.
 */
export const reaching = (
	service: ModelService,
	path: string,
	method: string,
	key: string,
	headers: Record<string, string>
): RequestOptions => ({
	host: service.host,
	servername: service.host,
	port: 443,
	path,
	method,
	headers: {
		...headers,
		host: service.host,
		'accept-encoding': 'identity',
		[service.header[0]]: `${service.header[1]}${key}`,
	},
	agent: new Agent({ keepAlive: false }),
	rejectUnauthorized: true,
});

/**
 * Ends `res` when all of `req` has come, dropping what is left of it. The answer is read long before then: it is a connection
 * closed under a body still on its way that can lose it.
 */
function endAfter(req: IncomingMessage, res: ServerResponse): void {
	if (req.readableEnded) return void res.end();
	req.once('end', () => res.end());
	req.unpipe();
	req.resume();
}

/** Answers with an error of Loam's own. `x-should-retry` keeps the services' own clients from trying again. */
function refuse(req: IncomingMessage, res: ServerResponse, error: KeyError): void {
	const text = JSON.stringify({ error: error.said });
	res.writeHead(error.status, {
		...answerHeaders(text),
		'x-loam-keys': 'error',
		'x-should-retry': 'false',
	});
	res.write(text);
	endAfter(req, res);
}

const digest = (token: string) => createHash('sha256').update(token).digest();

const picked = (from: IncomingMessage['headers'], names: readonly string[]) =>
	Object.fromEntries(
		names.flatMap((name) => {
			const value = from[name];
			return typeof value === 'string' ? [[name, value]] : [];
		})
	);

/** The first `most` bytes of `body` as text, or none when there are more. */
function textOf(body: IncomingMessage, most: number): Promise<string | undefined> {
	return new Promise((resolve) => {
		const parts: Buffer[] = [];
		let size = 0;
		body.on('data', (part: Buffer) => {
			size += part.length;
			if (size > most) {
				body.destroy();
				resolve(undefined);
			} else parts.push(part);
		});
		body.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
		body.on('error', () => resolve(undefined));
		body.on('aborted', () => resolve(undefined));
	});
}

export interface Lease {
	/** For the environment of the one server this is for. */
	readonly env: { readonly LOAM_KEYS_URL: string; readonly LOAM_KEYS_TOKEN: string };
	/** The token stops working. Call it when that server has ended. */
	end(): void;
}

export interface KeyPassOptions {
	readonly book: KeyBook;
	readonly send?: SendRequest;
	/** For a test. */
	readonly most?: number;
}

export class KeyPass {
	readonly server: Server;
	readonly #book: KeyBook;
	readonly #send: SendRequest;
	readonly #most: number;
	readonly #leases = new Map<string, { digest: Buffer; instance: string }>();
	#origin = '';

	constructor({ book, send = httpsRequest, most = BODY_MAX }: KeyPassOptions) {
		this.#book = book;
		this.#send = send;
		this.#most = most;
		// A picture can take five minutes, and so does Node's own limit to a request.
		this.server = createServer({ requestTimeout: 0 }, (req, res) => {
			this.#answer(req, res).catch((error) => {
				if (res.headersSent) res.destroy();
				else refuse(req, res, asKeyError(error));
			});
		});
	}

	/** Its address, once it listens. */
	set origin(origin: string) {
		this.#origin = origin;
	}

	lend(instance: string): Lease {
		const token = randomBytes(32).toString('base64url');
		const id = randomBytes(8).toString('hex');
		this.#leases.set(id, { digest: digest(token), instance });
		return {
			env: { LOAM_KEYS_URL: this.#origin, LOAM_KEYS_TOKEN: token },
			end: () => void this.#leases.delete(id),
		};
	}

	/** Whose token this is. Every one is compared, and in constant time. */
	#caller(req: IncomingMessage): string {
		const said = sent(req, 'authorization');
		const token =
			said.length === 1 ? /^Bearer ([\w-]{43})$/.exec(said[0] as string)?.[1] : undefined;
		const given = digest(token ?? '');
		let instance: string | undefined;
		for (const lease of this.#leases.values())
			if (timingSafeEqual(lease.digest, given)) instance = lease.instance;
		if (fromBrowser(req) || !addressed(req, this.#origin) || !token || instance === undefined)
			throw new KeyError(
				'CALLER_REFUSED',
				'Loam does not know who asks.',
				'Send LOAM_KEYS_TOKEN as a Bearer token to LOAM_KEYS_URL, from the server that Loam started.'
			);
		return instance;
	}

	async #answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const instance = this.#caller(req);
		if (req.method === 'GET' && req.url === '/') {
			const now = await this.#book.uses(instance).then(
				({ service }) => ({ service }),
				(error) => ({ service: null, error: asKeyError(error).said })
			);
			return answer(res, 200, { version: 1, ...now });
		}
		const [, id, target = ''] = /^\/([a-z]+)(\/.*)$/.exec(req.url ?? '') ?? [];
		const asked = modelService(id);
		const { service: uses, key } = await this.#book.uses(instance);
		if (asked && asked.id !== uses)
			throw new KeyError(
				'KEY_NOT_FOR_SERVICE',
				`This app uses ${modelService(uses)?.title} now, not ${asked.title}.`,
				'Ask GET / which service to use, and send the request there.'
			);
		// The whole raw target, so no other spelling of it, and nothing here reads it as an address again.
		if (!asked || req.method !== 'POST' || !asked.requests.some((request) => request.test(target)))
			throw new KeyError(
				'REQUEST_NOT_ALLOWED',
				'Loam does not pass this request on.',
				'Use one of the requests in Loam’s guide to keys.'
			);
		const length = Number(req.headers['content-length'] ?? 0);
		if (length > this.#most) throw this.#tooLarge();
		await this.#pass(req, res, asked, target, key);
	}

	#tooLarge = () =>
		new KeyError(
			'BODY_TOO_LARGE',
			`A request can hold ${Math.floor(this.#most / 1_000_000)} MB.`,
			'Send less at once.'
		);

	#pass(
		req: IncomingMessage,
		res: ServerResponse,
		service: ModelService,
		path: string,
		key: string
	): Promise<void> {
		return new Promise((resolve, reject) => {
			// It went away while the key was looked up, and nothing would tell of that any more.
			if (res.destroyed) return resolve();
			const up = this.#send(
				reaching(service, path, 'POST', key, picked(req.headers, [...ASKED, ...service.headers]))
			);
			let connected = false;
			let answered = false;
			const fail = (error: KeyError) => {
				if (answered) return;
				answered = true;
				req.unpipe(up);
				up.destroy();
				reject(error);
			};
			up.on('socket', (socket) => {
				const ready = (socket as TLSSocket).encrypted ? 'secureConnect' : 'connect';
				socket.once(ready, () => {
					connected = true;
					socket.setKeepAlive(true, 30_000);
				});
			});
			up.on('error', () =>
				fail(
					connected
						? new KeyError(
								'SERVICE_FAILED',
								`${service.title} ended the connection before it answered.`,
								'It may have done the work, and charged for it. Look before you try again.'
							)
						: new KeyError(
								'SERVICE_UNREACHED',
								`Loam could not reach ${service.title}.`,
								'Nothing was sent. Check the internet connection and try again.'
							)
				)
			);
			up.on('response', (from) => {
				if (answered) return void from.destroy();
				answered = true;
				this.#answered(from, req, res, service, key).then(resolve, reject);
			});
			// The app went away, so nobody waits for the answer, or hears of an error.
			res.on('close', () => {
				if (res.writableFinished) return;
				answered = true;
				up.destroy();
				resolve();
			});
			let size = 0;
			req.on('data', (part: Buffer) => {
				size += part.length;
				if (size > this.#most) fail(this.#tooLarge());
			});
			req.pipe(up);
		});
	}

	async #answered(
		from: IncomingMessage,
		req: IncomingMessage,
		res: ServerResponse,
		service: ModelService,
		key: string
	): Promise<void> {
		const status = from.statusCode ?? 502;
		if (status >= 300 && status < 400) {
			from.destroy();
			throw new KeyError(
				'SERVICE_FAILED',
				`${service.title} sent the request elsewhere, where Loam does not follow.`,
				'Try again later.'
			);
		}
		const headers = picked(from.headers, ANSWERED);
		if (status >= 400) {
			// Node takes `chunked` off, and leaves any other way it was packed for its transfer.
			const packed =
				(from.headers['content-encoding'] ?? 'identity') !== 'identity' ||
				(from.headers['transfer-encoding'] ?? 'chunked') !== 'chunked';
			const text = await textOf(from, ERROR_MAX);
			if (badKey(service.id, status, packed ? '' : (text ?? ''))) {
				this.#book.forget();
				throw new KeyError(
					'KEY_REFUSED',
					`${service.company} did not accept the key.`,
					'Replace it in Settings, then Keys, in Loam. A new key can take a minute to work.'
				);
			}
			if (text === undefined || packed || repeats(text + JSON.stringify(headers), key))
				throw new KeyError(
					'SERVICE_ERROR',
					`${service.title} answered ${status}. Loam keeps its words back: they may repeat part of the key.`,
					'Look the status up in the service’s own guide.',
					status
				);
			res.writeHead(status, { ...headers, 'content-length': Buffer.byteLength(text) });
			res.write(text);
			endAfter(req, res);
			return;
		}
		res.writeHead(status, headers);
		// At once: an answer that comes in parts begins long before its first part.
		res.flushHeaders();
		// One that breaks off breaks off for the app too, which is how it can tell.
		from.on('aborted', () => res.destroy());
		from.on('error', () => res.destroy());
		from.on('end', () => endAfter(req, res));
		from.pipe(res, { end: false });
	}
}
