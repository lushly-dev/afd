/**
 * @fileoverview `McpClient.stream()` over HTTP (`POST <base>/stream/<command>`) and in process.
 *
 * Every stream ends with exactly one terminal chunk the caller can rely on: the server's
 * `complete` or `error` chunk, or a client-made error chunk that says why the stream stopped
 * (`STREAM_TRUNCATED`, `STREAM_TIMEOUT`, `STREAM_CANCELLED`, `STREAM_EVENT_TOO_LARGE`, ...).
 */

import type { CommandError, ErrorChunk, StreamChunk } from '@lushly-dev/afd-core';
import {
	executeStream,
	isCommandError,
	isCompleteChunk,
	isErrorChunk,
	isStreamChunk,
} from '@lushly-dev/afd-core';
import { toCommandError } from './client-errors.js';
import type { DirectRegistry } from './direct-types.js';
import { raceWithAbort } from './request-abort.js';
import { readSseEvents, SseEventTooLargeError } from './sse-parser.js';
import type { McpAuthProvider } from './types.js';

/**
 * The `/stream/<command>` URL for a server URL. A trailing `/sse`, `/message` or `/messages` is
 * replaced and any other base path is kept, so `http://host/api/mcp/sse` streams from
 * `http://host/api/mcp/stream/<command>` (the same rule as the Python client).
 */
export function deriveStreamUrl(serverUrl: string, commandName: string): string {
	const url = new URL(serverUrl);
	const base = url.pathname.replace(/\/+$/, '').replace(/\/(?:sse|messages?)$/, '');
	url.pathname = `${base}/stream/${encodeURIComponent(commandName)}`;
	url.search = '';
	url.hash = '';
	return url.toString();
}

/**
 * The base URL `/stream/<command>` is derived from. An AFD server serves `/mcp` and `/stream`
 * side by side, so a `streamable-http` URL ending in `/mcp` streams from the sibling path; other
 * transports keep the `/sse`, `/message` rule of {@link deriveStreamUrl}.
 */
export function streamBaseUrl(serverUrl: string, transport: string): string {
	if (transport !== 'streamable-http') return serverUrl;
	const url = new URL(serverUrl);
	url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/mcp$/, '');
	return url.toString();
}

/** A client-made terminal error chunk. */
export function streamErrorChunk(
	error: CommandError,
	chunksBeforeError: number,
	recoverable = false
): ErrorChunk {
	return { type: 'error', error, chunksBeforeError, recoverable };
}

/** Why a stream's signal was aborted. */
export interface StreamAbortState {
	/** The stream's own timeout fired. */
	timedOut: boolean;
	/** The caller's signal, if any. */
	callerSignal?: AbortSignal;
	/** The signal the client aborts on `disconnect()` or timeout. */
	controller: AbortController;
}

function abortChunk(state: StreamAbortState, timeoutMs: number | undefined, chunks: number) {
	if (state.timedOut) {
		return streamErrorChunk(
			{
				code: 'STREAM_TIMEOUT',
				message: `Stream did not finish within ${timeoutMs}ms`,
				suggestion:
					'Retry with a larger timeout. The command may still have run, so check its effect before retrying a mutation.',
				retryable: true,
			},
			chunks
		);
	}
	const byCaller = state.callerSignal?.aborted === true;
	const reason: unknown = state.controller.signal.reason;
	return streamErrorChunk(
		{
			code: 'STREAM_CANCELLED',
			message: byCaller
				? 'Stream was cancelled by the caller'
				: reason instanceof Error
					? `Stream was cancelled: ${reason.message}`
					: 'Stream was cancelled',
			suggestion: byCaller
				? 'The request was aborted by the client'
				: 'Reconnect the client and start the stream again if the result is still needed',
		},
		chunks
	);
}

const TRUNCATED: CommandError = {
	code: 'STREAM_TRUNCATED',
	message: 'The stream ended without a complete or error chunk',
	suggestion:
		'The connection closed before the command reported its result. Check whether the command took effect before running it again.',
	retryable: false,
};

async function httpFailure(response: Response): Promise<CommandError> {
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		body = undefined;
	}
	if (typeof body === 'object' && body !== null && 'error' in body && isCommandError(body.error)) {
		return body.error;
	}
	if (response.status === 401 || response.status === 403) {
		// The same code `call()` gives a refused request, with advice about credentials.
		return {
			code: `HTTP_${response.status}`,
			message: `HTTP ${response.status}: ${response.statusText}`,
			suggestion:
				response.status === 401
					? 'The server needs credentials: give the client an authProvider or an Authorization header, or refresh the token'
					: 'The credentials lack the scope this command needs: sign in with a token that grants it',
			retryable: false,
		};
	}
	return {
		code: 'STREAM_ERROR',
		message: `HTTP ${response.status}: ${response.statusText}`,
		suggestion: 'Check the command name and arguments, and that the server supports streaming',
		retryable: response.status >= 500,
	};
}

/** The client's MCP session, as its transport exposes it. */
export interface StreamSession {
	/** Sent as `Mcp-Session-Id` when set. */
	readonly sessionId?: string;
	/** Start a new session after the server rejected this one; `false` when it cannot. */
	renewSession?(signal?: AbortSignal, rejectedRevision?: number): Promise<boolean>;
	/** Snapshots that bind a retry to the connection and renewal attempt that sent it. */
	readonly sessionGeneration?: number;
	readonly sessionRevision?: number;
}

/** Options for {@link streamOverHttp}. */
export interface HttpStreamRequest {
	url: string;
	args: Record<string, unknown> | undefined;
	headers: Record<string, string>;
	/** `_meta` values, sent as the body's `_meta` member. */
	meta?: Record<string, unknown>;
	/** Command names sent as the `Afd-Confirm` header. */
	confirm?: readonly string[];
	/** Bearer token source, asked before each POST; a 401 calls its `onUnauthorized` and retries once. */
	authProvider?: McpAuthProvider;
	/** The `fetch` to POST with. Default: the global `fetch`. */
	fetch?: typeof fetch;
	/** The client's MCP endpoint, given to `onUnauthorized` as `serverUrl`. */
	serverUrl: string;
	/** The session the stream runs in, so it sees the session's active context. */
	session?: StreamSession;
	signal: AbortSignal;
	abort: StreamAbortState;
	timeoutMs: number | undefined;
	maxEventSize: number;
	debug: (message: string, data?: unknown) => void;
}

async function postStream(
	request: HttpStreamRequest,
	sessionId: string | undefined
): Promise<Response> {
	const provider = request.authProvider;
	const send = async () => {
		// A hung provider must not outlive the stream's timeout, abort or disconnect.
		const token = provider
			? await raceWithAbort(request.signal, () => provider.token())
			: undefined;
		// Headers set() replaces a caller's header whatever its case.
		const headers = new Headers({
			'Content-Type': 'application/json',
			Accept: 'text/event-stream',
		});
		for (const [name, value] of Object.entries(request.headers)) headers.set(name, value);
		if (request.confirm && request.confirm.length > 0) {
			headers.set('Afd-Confirm', request.confirm.join(', '));
		}
		// As the SDK transport does: an empty token sends no Authorization of its own.
		if (token) headers.set('Authorization', `Bearer ${token}`);
		if (sessionId) headers.set('Mcp-Session-Id', sessionId);
		const body =
			request.meta !== undefined ? { ...request.args, _meta: request.meta } : (request.args ?? {});
		return (request.fetch ?? fetch)(request.url, {
			method: 'POST',
			headers,
			body: JSON.stringify(body),
			signal: request.signal,
		});
	};
	const response = await send();
	const onUnauthorized = provider?.onUnauthorized;
	if (response.status !== 401 || !onUnauthorized) return response;
	// As the SDK transport does: let the provider refresh, then retry once. The provider is told
	// the MCP endpoint, not `/stream/<command>`, since that is the resource its token is bound to.
	try {
		await raceWithAbort(request.signal, () =>
			onUnauthorized.call(provider, {
				response,
				serverUrl: new URL(request.serverUrl),
				fetchFn: request.fetch ?? fetch,
			})
		);
	} finally {
		// The provider may have read or locked the body; releasing it must not fail the retry.
		await response.body?.cancel().catch(() => {});
	}
	request.signal.throwIfAborted();
	return send();
}

/**
 * POST the stream request in the client's session. A 404 to a request that carried a session
 * means the server expired or forgot it: renew the session and retry once, as `/message`
 * requests do. The server ran nothing for the rejected request.
 */
async function openStream(request: HttpStreamRequest): Promise<Response> {
	const sessionId = request.session?.sessionId;
	const generation = request.session?.sessionGeneration;
	const revision = request.session?.sessionRevision;
	const isCurrent = () => request.session?.sessionGeneration === generation;
	const response = await postStream(request, sessionId);
	if (response.status !== 404 || !sessionId || !isCurrent()) return response;
	// Another request may already have replaced the rejected session while this 404 was delayed.
	if (
		request.session?.sessionId === sessionId &&
		!(await request.session?.renewSession?.(request.signal, revision))
	)
		return response;
	const renewedId = request.session?.sessionId;
	if (!renewedId || !isCurrent()) return response;
	await response.body?.cancel();
	request.signal.throwIfAborted();
	if (!isCurrent() || request.session?.sessionId !== renewedId) return response;
	return postStream(request, renewedId);
}

/**
 * Stream a command from an AFD server's `/stream/<command>` endpoint.
 */
export async function* streamOverHttp<T>(
	request: HttpStreamRequest
): AsyncGenerator<StreamChunk<T>, void, unknown> {
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let chunks = 0;
	try {
		const response = await openStream(request);
		if (!response.ok) {
			yield streamErrorChunk(await httpFailure(response), 0);
			return;
		}
		reader = response.body?.getReader();
		if (!reader) {
			yield streamErrorChunk(
				{
					code: 'STREAM_ERROR',
					message: 'Response body is not readable',
					suggestion: 'The server does not support streaming',
				},
				0
			);
			return;
		}

		for await (const event of readSseEvents(reader, request.maxEventSize)) {
			if (request.signal.aborted || event.data === '[DONE]') break;
			let chunk: unknown;
			try {
				chunk = JSON.parse(event.data);
			} catch {
				request.debug('Malformed stream chunk:', event.data);
				continue;
			}
			if (!isStreamChunk(chunk)) {
				request.debug('Ignoring a stream event that is not a chunk:', event.data);
				continue;
			}
			const typed = chunk as StreamChunk<T>;
			yield typed;
			if (isCompleteChunk(typed) || isErrorChunk(typed)) return;
			chunks++;
		}
		yield request.signal.aborted
			? abortChunk(request.abort, request.timeoutMs, chunks)
			: streamErrorChunk(TRUNCATED, chunks);
	} catch (error) {
		if (request.signal.aborted) {
			yield abortChunk(request.abort, request.timeoutMs, chunks);
		} else if (error instanceof SseEventTooLargeError) {
			yield streamErrorChunk(
				{
					code: 'STREAM_EVENT_TOO_LARGE',
					message: error.message,
					suggestion:
						'Have the command emit smaller chunks, or raise maxStreamEventSize in the client config',
					retryable: false,
				},
				chunks
			);
		} else {
			yield streamErrorChunk(toCommandError(error), chunks, true);
		}
	} finally {
		if (reader) {
			try {
				await reader.cancel();
			} catch {
				// The underlying fetch may already have released the reader.
			}
			reader.releaseLock();
		}
	}
}

/**
 * Stream a command in process through a registry, with the stream semantics of core's
 * `executeStream()`.
 */
export async function* streamDirect<T>(
	registry: DirectRegistry,
	name: string,
	args: Record<string, unknown> | undefined,
	signal: AbortSignal,
	abort: StreamAbortState,
	timeoutMs: number | undefined
): AsyncGenerator<StreamChunk<T>, void, unknown> {
	let chunks = 0;
	for await (const chunk of executeStream<T>(
		name,
		args ?? {},
		async (command, input, context) => {
			const executionSignal = context.signal as AbortSignal;
			try {
				return await raceWithAbort(executionSignal, () =>
					registry.execute(command, input, context)
				);
			} catch (error) {
				// Let core emit its terminal abort chunk, including when execution ignores cancellation.
				if (executionSignal.aborted) return { success: false };
				throw error;
			}
		},
		{ signal },
		{ timeout: timeoutMs }
	)) {
		if (isErrorChunk(chunk) && chunk.error.code === 'STREAM_ABORTED' && signal.aborted) {
			yield abortChunk(abort, timeoutMs, chunks);
			return;
		}
		yield chunk;
		chunks++;
	}
}
