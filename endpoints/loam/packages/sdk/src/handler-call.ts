/**
 * @fileoverview Phase 1's handler protocol (6.3) as a handler's code sees it, shared by `/view`'s handler frame and
 * `/remote`'s handler worker (phase 7 specification, 3.4): a call's client over its own port, its store, its seeded
 * random and the shape of a `dev.loam/handler-call`. No DOM and no global: each takes the peer it speaks on.
 */

import type { CommandError, CommandResult } from '@lushly-dev/afd-core';
import { failure } from '@lushly-dev/afd-core/result';
import type { AppStoreV1, LoamClientV1, ScopeV1 } from './index.js';
import { RpcAborted, RpcFailure, type RpcPeer } from './rpc.js';

interface ToolsCallResult {
	content?: Array<{ type?: string; text?: string }>;
	structuredContent?: unknown;
}

export function isCommandResult(value: unknown): value is CommandResult {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as CommandResult).success === 'boolean'
	);
}

/** A host that refuses a call by JSON-RPC names the code in `data.code`, as the handler frame does. */
export function refusal(cause: RpcFailure): CommandError {
	const data = cause.data as
		| { code?: unknown; suggestion?: unknown; details?: unknown }
		| undefined;
	const details = data?.details;
	return {
		code: typeof data?.code === 'string' ? data.code : 'VIEW_CALL_REFUSED',
		message: cause.message,
		suggestion:
			typeof data?.suggestion === 'string'
				? data.suggestion
				: 'The shell answers only commands of this app and the shell commands an app may call.',
		...(typeof details === 'object' && details !== null && !Array.isArray(details)
			? { details: details as Record<string, unknown> }
			: {}),
	};
}

export function resultOf(answer: unknown): CommandResult {
	const { structuredContent, content } = (answer ?? {}) as ToolsCallResult;
	if (isCommandResult(structuredContent)) return structuredContent;
	try {
		const parsed: unknown = JSON.parse(content?.[0]?.text ?? '');
		if (isCommandResult(parsed)) return parsed;
	} catch {}
	return failure({
		code: 'VIEW_RESULT_INVALID',
		message: 'The host answered a tool call with no CommandResult.',
		suggestion: "Read the call's result in the host; this is not the view's fault.",
	});
}

/** The answer to a call whose input the platform refused to copy, so it was never sent. */
export function uncloneable(name: string): CommandResult<never> {
	return failure({
		code: 'VALIDATION_ERROR',
		message: `The input of \`${name}\` cannot be sent: it holds a value that does not copy, such as a function.`,
		suggestion:
			'Pass JSON values only: strings, numbers, booleans, null, arrays and plain objects.',
	});
}

export function clientFor(peer: RpcPeer, meta?: Record<string, unknown>): LoamClientV1 {
	return {
		async call<T>(
			name: string,
			input?: unknown,
			options?: { signal?: AbortSignal; level?: 'workspace' }
		) {
			// `dev.loam/level` is the only scope a view names: the shell binds the rest (phase 2 specification, 3.2).
			const held =
				options?.level === 'workspace' ? { ...meta, 'dev.loam/level': 'workspace' } : meta;
			const params = { name, arguments: input ?? {}, ...(held ? { _meta: held } : {}) };
			try {
				return resultOf(
					await peer.request('tools/call', params, options?.signal)
				) as CommandResult<T>;
			} catch (cause) {
				if (cause instanceof RpcFailure) return failure(refusal(cause));
				if (cause instanceof RpcAborted) {
					return failure({
						code: 'CALL_ABORTED',
						message: cause.message,
						suggestion: 'Call again if the result is still wanted.',
					});
				}
				// What is left is a failed send: the platform copies the input as it posts it.
				return uncloneable(String(name));
			}
		},
	};
}

/** The frame's `context.random()`: deterministic from one value on the journal's tape. */
export function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export interface HandlerCallParams {
	callId: string;
	command: string;
	input: unknown;
	context: {
		traceId: string;
		now?: number;
		randomSeed?: number;
		config: Readonly<Record<string, unknown>>;
		grants: string[];
		/** The call's effective scope (phase 2 specification, 3.2). */
		scope?: ScopeV1;
	};
}

export function storeFor(peer: RpcPeer, callId: string): AppStoreV1 {
	const store = (op: string, rest: Record<string, unknown>): Promise<unknown> =>
		peer.request('dev.loam/store', { callId, op, ...rest });
	return {
		async get<T>(key: string) {
			return (await store('get', { key })) as T | undefined;
		},
		async put(key, value) {
			await store('put', { key, value });
		},
		async delete(key) {
			await store('delete', { key });
		},
		async list(prefix) {
			return (await store('list', prefix === undefined ? {} : { prefix })) as Array<{
				key: string;
				value: unknown;
			}>;
		},
	};
}

/**
 * The shell's own refusal of a request a handler made, which a handler that throws it answers: an `RpcFailure` with a
 * string code (the store's `QUOTA_EXCEEDED`), or the error `publishFor` rejected with, which keeps it as its `cause`.
 */
export function shellRefusalOf(cause: unknown): RpcFailure | undefined {
	const failed = cause instanceof RpcFailure ? cause : (cause as { cause?: unknown } | null)?.cause;
	return failed instanceof RpcFailure &&
		typeof (failed.data as { code?: unknown })?.code === 'string'
		? failed
		: undefined;
}

/**
 * `ctx.events.publish` over a handler call's own port (phase 7 specification, 13.2; D230): a `dev.loam/event` request
 * bound to the call in flight, beside `dev.loam/store`. Answers `{ id }`; a refusal rejects with an error that carries
 * its `code` and `suggestion`, as `eventsOver`'s do.
 */
export function publishFor(
	peer: RpcPeer
): (event: string, payload?: Record<string, unknown>) => Promise<{ id: string }> {
	return async (event, payload) => {
		try {
			return (await peer.request('dev.loam/event', { event, payload: payload ?? {} })) as {
				id: string;
			};
		} catch (cause) {
			if (!(cause instanceof RpcFailure)) throw cause;
			const refused = refusal(cause);
			// The shell's refusal stays its `cause`, so a handler that lets it go answers that refusal (`shellRefusalOf`).
			throw Object.assign(new Error(refused.message, { cause }), {
				code: refused.code,
				suggestion: refused.suggestion,
				...(refused.details !== undefined ? { details: refused.details } : {}),
			});
		}
	};
}
