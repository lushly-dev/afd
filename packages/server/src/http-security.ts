/** HTTP request validation and bounded body parsing shared by all remote routes. */
import type { IncomingMessage } from 'node:http';
import { TLSSocket } from 'node:tls';

export class HttpRequestError extends Error {
	/** JSON-RPC error code used when the route speaks JSON-RPC (default: -32000 server error). */
	readonly rpcCode: number;
	/** Recovery guidance; a generic one is used when omitted. */
	readonly suggestion?: string;

	constructor(
		readonly status: number,
		message: string,
		options: { rpcCode?: number; suggestion?: string } = {}
	) {
		super(message);
		this.rpcCode = options.rpcCode ?? -32000;
		this.suggestion = options.suggestion;
	}
}

export interface HttpSecurityOptions {
	host: string;
	allowedHosts?: string[];
	allowedOrigins?: string[];
	maxBodyBytes?: number;
}

/**
 * Refuse an `allowedOrigins` entry that is not a serialized http(s) origin, as a browser sends it:
 * `scheme://host[:port]`, lower case, with no path, no trailing slash and no default port. `*`
 * and `null` are refused: neither names one origin.
 */
export function assertAllowedOrigins(origins: readonly unknown[] | undefined): void {
	if (origins === undefined) return;
	if (!Array.isArray(origins)) throw new Error('allowedOrigins must be an array of origins');
	for (const origin of origins) {
		let valid = false;
		if (typeof origin === 'string') {
			try {
				const url = new URL(origin);
				valid = (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === origin;
			} catch {}
		}
		if (!valid) {
			throw new Error(
				`allowedOrigins entry ${JSON.stringify(origin)} must be an exact http(s) origin such as http://localhost:5173: scheme, host and port only, with no path or trailing slash ("*" and "null" are not allowed)`
			);
		}
	}
}

/**
 * Validate `req`'s `Host` against `allowedHosts` and return the request's base URL: HTTP 400 for
 * a missing or malformed `Host` (userinfo, a non-numeric port) and HTTP 403 for a host
 * not allowed. Origin checks are {@link validateHttpRequest}'s.
 */
export function validateRequestHost(
	req: IncomingMessage,
	options: Pick<HttpSecurityOptions, 'host' | 'allowedHosts'>
): URL {
	const host = req.headers.host;
	if (!host || /[\s/@\\?#]/.test(host)) throw new HttpRequestError(400, 'Invalid Host header');
	let base: URL;
	try {
		base = new URL(`${req.socket instanceof TLSSocket ? 'https' : 'http'}://${host}`);
	} catch {
		throw new HttpRequestError(400, 'Invalid Host header');
	}
	const allowedHosts = options.allowedHosts ?? [options.host, 'localhost', '127.0.0.1', '[::1]'];
	if (!allowedHosts.some((allowed) => allowed.toLowerCase() === base.hostname.toLowerCase())) {
		throw new HttpRequestError(403, 'Host is not allowed; configure allowedHosts for this host');
	}
	return base;
}

/** Refuse a request target that is not origin-form (`/path`), with HTTP 400. */
export function validateRequestTarget(req: IncomingMessage): string {
	const target = req.url ?? '/';
	if (!target.startsWith('/') || target.startsWith('//'))
		throw new HttpRequestError(400, 'Invalid request target');
	return target;
}

export function validateHttpRequest(req: IncomingMessage, options: HttpSecurityOptions): URL {
	const base = validateRequestHost(req, options);
	// `devMode` relaxes none of these checks and sends no CORS header: a browser origin other
	// than the server's own is refused unless it is listed in `allowedOrigins`, in either mode.
	const origin = req.headers.origin;
	if (origin && origin !== base.origin && !options.allowedOrigins?.includes(origin)) {
		throw new HttpRequestError(
			403,
			'Origin is not allowed; configure allowedOrigins for browser access'
		);
	}
	// Covers navigation and no-cors GET requests that omit Origin, including legacy streams.
	const fetchSite = req.headers['sec-fetch-site'];
	if (!origin && fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
		throw new HttpRequestError(403, 'Cross-origin browser requests require an allowed Origin');
	}
	return new URL(validateRequestTarget(req), base);
}

/** Bodies read before routing (by the authorization layer, or a host's own layer). */
const prereadBodies = new WeakMap<IncomingMessage, Buffer>();

/** Record `body` as `req`'s, already read: the routes read it instead of the stream. */
export function setPrereadBody(req: IncomingMessage, body: Buffer): void {
	prereadBodies.set(req, body);
}

/** The body read before routing, if any. */
export function prereadBody(req: IncomingMessage): Buffer | undefined {
	return prereadBodies.get(req);
}

/** Whether `req` declares a JSON body. */
export function isJsonContent(req: IncomingMessage): boolean {
	return req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

/** Read at most `maxBytes` of `req`'s body, or `undefined` when it is longer. */
export async function readBodyBytes(
	req: IncomingMessage,
	maxBytes: number
): Promise<Buffer | undefined> {
	const length = Number(req.headers['content-length']);
	if (Number.isFinite(length) && length > maxBytes) return undefined;
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > maxBytes) return undefined;
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks);
}

function parseJson(bytes: Buffer): unknown {
	try {
		return JSON.parse(bytes.toString('utf8'));
	} catch {
		throw new HttpRequestError(400, 'Request body must be valid JSON', {
			rpcCode: -32700,
			suggestion: 'Send a UTF-8 JSON body',
		});
	}
}

export function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
	const preread = prereadBodies.get(req);
	if (!preread && (req.destroyed || req.aborted))
		throw new HttpRequestError(400, 'Request body was interrupted');
	if (!isJsonContent(req)) {
		throw new HttpRequestError(415, 'Content-Type must be application/json');
	}
	if (preread) {
		if (preread.length > maxBytes) throw new HttpRequestError(413, 'Request body is too large');
		return Promise.resolve().then(() => parseJson(preread));
	}
	const length = req.headers['content-length'];
	if (length && Number(length) > maxBytes)
		throw new HttpRequestError(413, 'Request body is too large');
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		const cleanup = () => {
			req.off('data', onData);
			req.off('end', onEnd);
			req.off('aborted', onAborted);
		};
		const fail = (error: Error) => {
			cleanup();
			reject(error);
		};
		const onData = (chunk: Buffer) => {
			size += chunk.length;
			if (size > maxBytes) {
				fail(new HttpRequestError(413, 'Request body is too large'));
				return;
			}
			chunks.push(chunk);
		};
		const onEnd = () => {
			cleanup();
			try {
				resolve(parseJson(Buffer.concat(chunks)));
			} catch (error) {
				reject(error);
			}
		};
		const onError = () => fail(new HttpRequestError(400, 'Request body could not be read'));
		const onAborted = () => fail(new HttpRequestError(400, 'Request body was interrupted'));
		req.on('data', onData);
		req.once('end', onEnd);
		req.on('error', onError);
		req.once('close', () => req.off('error', onError));
		req.once('aborted', onAborted);
	});
}
