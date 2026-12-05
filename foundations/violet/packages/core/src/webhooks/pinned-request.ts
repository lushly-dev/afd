/**
 * DNS-pinned outbound HTTP(S) transport for webhook delivery (#3798).
 *
 * Closes TOCTOU DNS rebinding between `assertWebhookUrlSafe` and the socket
 * connection: outbound webhook requests bind `node:http` / `node:https` to a
 * custom `lookup` that returns ONLY the IP addresses already validated by
 * `assertWebhookUrlSafe`, with no second unvalidated DNS lookup.
 *
 * Security invariants:
 * - For any non-dev-loopback target when `allowPrivate` is false, a non-empty
 *   list of public `addresses` is required (fail-closed) and re-verified
 *   against `classifyBlockedAddress` before dialing or invoking a test transport.
 * - Redirects are never followed (`http.request` / `https.request` return 3xx
 *   directly without following `Location`).
 * - Unexpected `101 Switching Protocols` upgrades or premature closes settle
 *   immediately instead of leaving the delivery promise hanging.
 * - Connections are never pooled across deliveries (`agent: false`), preventing
 *   stale keep-alive sockets to an older IP from being reused.
 * - TLS SNI (`servername`) and certificate verification use the original URL's
 *   hostname while the TCP socket connects to the pinned IP.
 * - Response bodies are destroyed immediately without reading or buffering.
 *
 * @module webhooks/pinned-request
 */

import type { LookupAddress, LookupOptions } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { type LookupFunction, isIP } from 'node:net';
import { type ResolvedAddress, classifyBlockedAddress, isDevLoopbackHost } from './url-policy.js';

/**
 * Request handed to an optional test transport AFTER URL protocol, abort, and
 * DNS address-pinning validation have already completed.
 */
export interface PinnedWebhookTransportRequest {
	url: URL;
	addresses?: readonly ResolvedAddress[];
	lookup?: LookupFunction;
	headers: Record<string, string>;
	body: string;
	signal?: AbortSignal;
}

/** Injectable low-level transport hook (for tests only), invoked below address pinning. */
export type PinnedWebhookTransport = (
	request: PinnedWebhookTransportRequest,
) => Promise<PinnedWebhookResponse>;

export interface PinnedWebhookRequestOptions {
	/** Destination URL (must be http: or https:, already checked by `assertWebhookUrlSafe`). */
	url: URL;
	/**
	 * Validated IP addresses returned by `assertWebhookUrlSafe`.
	 * Required whenever `!allowPrivate && !isDevLoopbackHost(url.hostname)`.
	 */
	addresses?: readonly ResolvedAddress[];
	/** Whether private/internal destinations were explicitly opted into. */
	allowPrivate?: boolean;
	/** Request headers to send. */
	headers: Record<string, string>;
	/** Serialized UTF-8 request body. */
	body: string;
	/** Optional abort signal for per-attempt timeout / dispatch deadline. */
	signal?: AbortSignal;
	/** Optional transport hook (tests only), invoked after DNS pinning validation. */
	transport?: PinnedWebhookTransport;
}

export interface PinnedWebhookResponse {
	/** HTTP status code returned by the webhook receiver. */
	status: number;
	/** True when the receiver returned a 3xx redirect (never followed). */
	redirected: boolean;
}

function normalizeHostname(hostname: string): string {
	const bare =
		hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
	return bare.toLowerCase();
}

function createAbortError(): Error {
	const error = new Error('The operation was aborted');
	error.name = 'AbortError';
	return error;
}

/**
 * Builds a Node `net.LookupFunction` pinned to `addresses` for `expectedHostname`.
 *
 * Never invokes OS DNS. Refuses mismatched hostnames and (unless `allowPrivate`
 * or dev-loopback) refuses empty or non-public address lists as defense in depth.
 */
export function createPinnedLookup(
	expectedHostname: string,
	addresses: readonly ResolvedAddress[],
	options?: { allowPrivate?: boolean },
): LookupFunction {
	const expected = normalizeHostname(expectedHostname);
	const allowPrivate = options?.allowPrivate === true || isDevLoopbackHost(expectedHostname);

	if (addresses.length === 0) {
		throw new Error('Pinned webhook lookup requires at least one validated address');
	}

	const pinned: LookupAddress[] = [];
	for (const entry of addresses) {
		const bare = normalizeHostname(entry.address);
		const detectedFamily = isIP(bare);
		if (detectedFamily !== 4 && detectedFamily !== 6) {
			throw new Error('Pinned webhook lookup received an invalid IP address');
		}
		if (!allowPrivate) {
			const blocked = classifyBlockedAddress(bare);
			if (blocked) {
				throw new Error(`Pinned webhook lookup refused non-public address: ${blocked}`);
			}
		}
		pinned.push({ address: bare, family: detectedFamily });
	}

	return (
		hostname: string,
		lookupOptions: LookupOptions,
		callback: (
			err: NodeJS.ErrnoException | null,
			address: string | LookupAddress[],
			family?: number,
		) => void,
	): void => {
		const requested = normalizeHostname(hostname);
		if (requested !== expected) {
			const mismatch = Object.assign(
				new Error('Pinned webhook lookup refused mismatched hostname'),
				{ code: 'ERR_WEBHOOK_HOST_MISMATCH' },
			) as NodeJS.ErrnoException;
			process.nextTick(() => callback(mismatch, ''));
			return;
		}

		const requestedFamily =
			lookupOptions?.family === 4 || lookupOptions?.family === 6 ? lookupOptions.family : undefined;
		const matching =
			requestedFamily === undefined
				? pinned
				: pinned.filter((entry) => entry.family === requestedFamily);

		if (matching.length === 0) {
			const notFound = Object.assign(new Error('No pinned address for requested address family'), {
				code: 'ENOTFOUND',
			}) as NodeJS.ErrnoException;
			process.nextTick(() => callback(notFound, ''));
			return;
		}

		if (lookupOptions?.all) {
			process.nextTick(() =>
				callback(
					null,
					matching.map((entry) => ({ address: entry.address, family: entry.family })),
				),
			);
			return;
		}

		const first = matching[0] as LookupAddress;
		process.nextTick(() => callback(null, first.address, first.family));
	};
}

/**
 * Sends a single webhook HTTP(S) POST using a DNS-pinned socket connection.
 * Never follows redirects, settles immediately on protocol upgrades or abrupt
 * closes, and discards the response body without reading it.
 *
 * Always rejects (never throws synchronously) on validation or network errors.
 */
export async function postPinnedWebhook(
	options: PinnedWebhookRequestOptions,
): Promise<PinnedWebhookResponse> {
	const { url, addresses, allowPrivate = false, headers, body, signal, transport } = options;

	if (signal?.aborted) {
		throw createAbortError();
	}

	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		throw new Error(`Unsupported webhook protocol: ${url.protocol}`);
	}

	const devHost = isDevLoopbackHost(url.hostname);
	let lookup: LookupFunction | undefined;
	if (addresses && addresses.length > 0) {
		lookup = createPinnedLookup(url.hostname, addresses, { allowPrivate });
	} else if (!allowPrivate && !devHost) {
		throw new Error('Refusing unpinned webhook delivery without validated DNS addresses');
	}

	if (transport) {
		return await transport({
			url,
			addresses,
			lookup,
			headers,
			body,
			signal,
		});
	}

	const bodyBuffer = Buffer.from(body, 'utf8');
	const requestHeaders: http.OutgoingHttpHeaders = {
		...headers,
		'Content-Length': String(bodyBuffer.byteLength),
	};

	const bareHost = normalizeHostname(url.hostname);
	const isHttps = url.protocol === 'https:';
	const requestOptions: https.RequestOptions = {
		method: 'POST',
		headers: requestHeaders,
		agent: false,
		signal,
		...(lookup ? { lookup } : {}),
		...(isHttps && isIP(bareHost) === 0 ? { servername: bareHost } : {}),
	};

	return await new Promise<PinnedWebhookResponse>((resolve, reject) => {
		let settled = false;
		const finishResolve = (value: PinnedWebhookResponse) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		const finishReject = (error: unknown) => {
			if (settled) return;
			settled = true;
			reject(error);
		};

		const req = isHttps
			? https.request(url, requestOptions, handleResponse)
			: http.request(url, requestOptions, handleResponse);

		function handleResponse(res: http.IncomingMessage): void {
			const status = res.statusCode ?? 0;
			// Swallow late socket errors after we intentionally destroy the unread body.
			res.on('error', () => {});
			res.destroy();
			finishResolve({
				status,
				redirected: status >= 300 && status < 400,
			});
		}

		req.on('upgrade', (_res, socket) => {
			// Swallow late socket errors after settling and closing an unexpected upgrade.
			socket.on('error', () => {});
			finishReject(
				Object.assign(new Error('Unexpected protocol upgrade'), {
					code: 'ERR_UNEXPECTED_UPGRADE',
				}),
			);
			socket.destroy();
		});

		req.on('error', (error: Error) => {
			if (signal?.aborted || error.name === 'AbortError') {
				finishReject(createAbortError());
				return;
			}
			finishReject(error);
		});

		req.on('close', () => {
			if (settled) return;
			if (signal?.aborted) {
				finishReject(createAbortError());
				return;
			}
			finishReject(
				Object.assign(new Error('Connection closed before response'), {
					code: 'ECONNRESET',
				}),
			);
		});

		req.end(bodyBuffer);
	});
}

function extractErrorCode(error: unknown): string | undefined {
	if (!error || typeof error !== 'object') return undefined;
	const causeCode = (error as { cause?: { code?: unknown } }).cause?.code;
	if (typeof causeCode === 'string') return causeCode;
	const directCode = (error as { code?: unknown }).code;
	if (typeof directCode === 'string') return directCode;
	if (error instanceof AggregateError) {
		for (const item of error.errors) {
			const nested = extractErrorCode(item);
			if (nested) return nested;
		}
	}
	return undefined;
}

/**
 * Short, non-sensitive description of a failed webhook request. Deliberately
 * excludes raw error messages, which can include resolved addresses and internals.
 */
export function describeWebhookError(error: unknown): string {
	if (error instanceof Error) {
		if (error.name === 'AbortError' || error.name === 'TimeoutError') {
			return 'Request timed out';
		}
		const code = extractErrorCode(error);
		if (typeof code === 'string' && /^[A-Z0-9_]{3,40}$/.test(code)) {
			return `Network error (${code})`;
		}
	}
	return 'Network error';
}
