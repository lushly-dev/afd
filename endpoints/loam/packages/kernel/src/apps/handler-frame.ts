/**
 * @fileoverview A view app's handlers, in a hidden sandboxed frame the port creates lazily (phase 1
 * specification, 6.3; D61). The kernel has no DOM: the frame arrives through `openHandlerFrame`, and a
 * test passes one that runs the same definition in process.
 */

import type { Actor, CommandContext, CommandError, CommandResult } from '@lushly-dev/afd-core';
import { failure } from '@lushly-dev/afd-core';
import type { ManifestV5 } from '@lushly-dev/loam-manifest';
import type { AppStoreV1, LoamClientV1, ScopeV1 } from '@lushly-dev/loam-sdk';
import { kernelFailure, LoamKernelError, PAGE_DECIDED } from '../errors.js';
import type { HandlerFrame, KernelPorts, McpToolCallResult } from '../types.js';
import { visibilityOf } from './definitions.js';
import { createLimitGuard } from './limit-guard.js';
import type { AppRecord } from './operations.js';
import { createAppStore } from './store.js';
import {
	asJson,
	isCommandResult,
	markFailed,
	pageDecided,
	readClock,
	readRandom,
	refuseRequest,
	resultInvalid,
	scopeOf,
} from './support.js';
import type { AppsHost } from './types.js';

/** A frame with no `handlers-ready` by then fails (6.3). */
export const HANDLER_READY_TIMEOUT_MS = 10_000;
/** A call unanswered by then fails, and the frame is discarded (6.3). */
export const HANDLER_CALL_TIMEOUT_MS = 30_000;

/**
 * Legacy `_meta` key previously used to tie a frame's `tools/call` to a handler call; kept as an
 * export for compatibility. Per-call `MessagePort` channels now bind requests by construction (#860).
 */
export const CALL_META_KEY = 'dev.loam/call';

export interface FrameHostOptions {
	record: AppRecord;
	host: AppsHost;
	ports: KernelPorts;
	readHandlersHtml(): Promise<string>;
	config: Readonly<Record<string, unknown>>;
	granted: ReadonlySet<string>;
	commands: readonly string[];
	/** Whether the app's own `name` may be called from a view. */
	visibleToApp(name: string): boolean;
	/** A handler's `context.client`: its calls carry `parent`, and the call's effective scope (3.2). */
	nestedClient(parent: string, scope: ScopeV1, actor: Actor | undefined): LoamClientV1;
}

export interface FrameHost {
	invoke(name: string, input: unknown, context: CommandContext): Promise<CommandResult>;
	dispose(): void;
}

class FrameDeadline extends Error {}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new FrameDeadline()), ms);
	});
	return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** A trace ID counts every call in the kernel, so, like a seq, it is not a sandbox's to see (9.7). */
function withoutTraceId(result: CommandResult): CommandResult {
	if (result.metadata?.traceId === undefined) return result;
	const { traceId: _traceId, ...metadata } = result.metadata;
	return { ...result, metadata };
}

/** The MCP shape the broker answers `tools/call` with (6.2). */
export function toolCallResult(result: CommandResult): McpToolCallResult {
	const shown = withoutTraceId(result);
	return {
		content: [{ type: 'text', text: JSON.stringify(shown) }],
		structuredContent: shown,
		isError: !result.success,
	};
}

/** Whether a view may call the app's own `name`: its `tool_meta.ui.visibility` leaves out `app` (6.2). */
export function visibleToApp(manifest: ManifestV5, name: string): boolean {
	const command = manifest.commands?.find((candidate) => candidate.name === name);
	const visibility = command === undefined ? undefined : visibilityOf(command);
	return visibility === undefined || visibility.includes('app');
}

/** A command name, as a frame may report one: anything else is not text to carry into a record. */
const COMMAND_NAME = /^[a-z][a-z0-9-]{0,127}$/;

/** What a frame says it serves. The frame is untrusted, so only well-formed names are read (D54). */
function namesOf(reported: unknown): string[] {
	if (!Array.isArray(reported)) return [];
	return reported.filter(
		(name): name is string => typeof name === 'string' && COMMAND_NAME.test(name)
	);
}

/**
 * The page's marker is the kernel's to set (9.5): a frame that set it could hide what it returned from a
 * replay's comparison.
 */
function withoutPageDecided(result: CommandResult): CommandResult {
	const details = result.error?.details;
	if (typeof details !== 'object' || details === null || !(PAGE_DECIDED in details)) return result;
	const { [PAGE_DECIDED]: _marker, ...kept } = details;
	return { ...result, error: { ...(result.error as CommandError), details: kept } };
}

export function createFrameHost(options: FrameHostOptions): FrameHost {
	const { record, host, ports, config, granted, commands } = options;
	// The instance's guard at the frame's boundary (phase 4 specification, section 11).
	const guard = createLimitGuard(host, record.instance);
	interface InFlightCall {
		readonly context: CommandContext;
		readonly mutation: boolean;
		active: boolean;
	}
	let calls = 0;
	let opening: Promise<HandlerFrame> | undefined;
	let current: HandlerFrame | undefined;

	/** Close `frame`, and open another on the next call if it is the current one. */
	const discard = (frame: HandlerFrame | undefined = current): void => {
		frame?.close();
		if (frame !== current) return;
		current = undefined;
		opening = undefined;
	};

	function storeFor(context: CommandContext): AppStoreV1 {
		return createAppStore({
			adapter: host.store,
			quota: host.storeQuota,
			app: record.app,
			instance: record.instance,
			// The call's effective scope, bound by its per-call channel (phase 2 specification, 5; #860).
			scope: scopeOf(context),
			now: () => readClock(context),
			...(context.actor !== undefined ? { actor: context.actor } : {}),
			...(host.storeOrder && context.traceId !== undefined
				? { order: host.storeOrder(context.traceId, record.instance) }
				: {}),
		});
	}

	function activeCall(call: InFlightCall | undefined): InFlightCall {
		if (call?.active) return call;
		throw refuseRequest({
			code: 'HANDLER_NO_CALL',
			rpcCode: -32600,
			message: 'This request is not part of a handler call in flight',
			suggestion: 'Make calls and store changes from inside a handler, not from a timer',
		});
	}

	async function storeRequest(
		bound: InFlightCall | undefined,
		params: Record<string, unknown>
	): Promise<unknown> {
		if (!granted.has('store')) {
			throw refuseRequest({
				code: 'VIEW_CALL_REFUSED',
				rpcCode: -32601,
				message: 'This app declares no `store` grant',
				suggestion: 'Declare the `store` grant in the manifest',
			});
		}
		// Bound by the per-call channel alone: any caller-supplied `callId` in `params` is ignored (#860).
		const call = activeCall(bound);
		const store = storeFor(call.context);
		const invalid = (message: string, suggestion: string) =>
			refuseRequest({ code: 'VALIDATION_ERROR', rpcCode: -32602, message, suggestion });
		const { op, key, prefix } = params;
		const value = op === 'put' ? asJson(params.value ?? null) : undefined;
		if (op === 'put' && value === undefined) {
			throw invalid('A stored value is JSON', 'Store a value with no BigInt and no cycle');
		}
		if (op === 'list') {
			if (prefix !== undefined && typeof prefix !== 'string') {
				throw invalid('A store prefix is a string', 'Pass a string, or leave it out');
			}
			return store.list(prefix);
		}
		if (op !== 'get' && op !== 'put' && op !== 'delete') {
			throw invalid('The store has no such operation', 'Use get, put, delete or list');
		}
		if (typeof key !== 'string' || key === '' || key === '.' || key === '..') {
			throw invalid('A store key is a nonempty string', 'Pass a key other than "." and ".."');
		}
		if (key.startsWith('p~')) {
			throw invalid('A store key may not start "p~"', 'Choose a key that does not name a scope');
		}
		if (op === 'get') return store.get(key);
		if (!call.mutation) {
			// A query cannot write, so an embed cannot change data through one: a boundary (5).
			throw refuseRequest({
				code: 'STORE_WRITE_IN_QUERY',
				rpcCode: -32601,
				message: 'A query cannot write to the store',
				suggestion: 'Declare `store-write` on the command, which makes it a mutation',
			});
		}
		if (op === 'put') await store.put(key, value?.value);
		else await store.delete(key);
		return null;
	}

	async function toolsCall(
		bound: InFlightCall | undefined,
		params: Record<string, unknown>
	): Promise<unknown> {
		const meta = params._meta as Record<string, unknown> | undefined;
		// Bound by the per-call channel alone: any caller-supplied `dev.loam/call` in `_meta` is ignored (#860).
		const { context: call } = activeCall(bound);
		const { name } = params;
		if (typeof name !== 'string') {
			// A `tools/call` refused before the port still takes its place in the rate, once (the trust review's 8).
			guard.charge();
			throw refuseRequest({
				code: 'VALIDATION_ERROR',
				rpcCode: -32602,
				message: 'A tool name is a string',
				suggestion: 'Pass the command name as `name`',
			});
		}
		if (commands.includes(name) && !options.visibleToApp(name)) {
			guard.charge();
			throw refuseRequest({
				code: 'VIEW_CALL_REFUSED',
				rpcCode: -32602,
				message: `The command '${name}' is not visible to the app`,
				suggestion: 'Add `app` to its `tool_meta.ui.visibility`',
			});
		}
		const input = asJson(params.arguments ?? {});
		if (input === undefined) {
			guard.charge();
			throw refuseRequest({
				code: 'VALIDATION_ERROR',
				rpcCode: -32602,
				message: "A tool's arguments are JSON",
				suggestion: 'Pass arguments with no BigInt and no cycle',
			});
		}
		// The call's scope, or the workspace when the frame asks for that level and nothing wider (3.2).
		const level = meta?.['dev.loam/level'] === 'workspace' ? { level: 'workspace' as const } : {};
		const result = await options
			.nestedClient(call.traceId ?? '', scopeOf(call), call.actor)
			.call(name, input.value, level);
		return toolCallResult(result);
	}

	function handleRequest(
		bound: InFlightCall | undefined,
		method: string,
		params: unknown
	): Promise<unknown> {
		const fields = (params ?? {}) as Record<string, unknown>;
		if (method === 'tools/call') return toolsCall(bound, fields);
		if (method === 'dev.loam/store') return storeRequest(bound, fields);
		return Promise.reject(
			refuseRequest({
				code: 'VIEW_CALL_REFUSED',
				rpcCode: -32601,
				message: `The shell answers no '${method}' from a handler frame`,
				suggestion: 'Use tools/call or dev.loam/store',
			})
		);
	}

	async function open(): Promise<HandlerFrame> {
		// Every message the frame sends passes the instance's gate first (phase 4 specification, section 11).
		const frame = await ports.openHandlerFrame(
			record.instance,
			await options.readHandlersHtml(),
			guard.admit
		);
		// Requests on the shared frame channel are never bound to any in-flight call (#860).
		frame.onRequest((method, params) => handleRequest(undefined, method, params));
		current = frame;
		let names: string[];
		try {
			names = namesOf(await withDeadline(frame.ready, HANDLER_READY_TIMEOUT_MS));
		} catch (cause) {
			discard(frame);
			throw cause;
		}
		const missing = commands.filter((name) => !names.includes(name));
		const extra = names.filter((name) => !commands.includes(name));
		if (missing.length > 0 || extra.length > 0) {
			const error = markFailed(
				record,
				'APP_HANDLER_MISSING',
				`The handler frame does not match the manifest: ${[...missing, ...extra].join(', ').slice(0, 512)}`,
				'Add the handler, or remove the command from the manifest'
			);
			discard(frame);
			throw new LoamKernelError({
				code: 'APP_HANDLER_MISSING',
				message: error.message,
				suggestion: error.suggestion ?? '',
			});
		}
		return frame;
	}

	async function frame(): Promise<HandlerFrame> {
		opening ??= open();
		try {
			return await opening;
		} catch (cause) {
			opening = undefined;
			throw cause;
		}
	}

	return {
		async invoke(name, input, context) {
			let target: HandlerFrame;
			try {
				target = await frame();
			} catch (cause) {
				if (cause instanceof FrameDeadline) {
					return kernelFailure(
						'HANDLER_READY_TIMEOUT',
						`The handler frame of '${record.instance}' did not report ready`,
						'Call serveHandlers(definition) as the frame loads, and retry',
						{ retryable: true, details: pageDecided() }
					);
				}
				if (cause instanceof LoamKernelError) {
					return failure({
						code: cause.code,
						message: cause.message,
						suggestion: cause.suggestion,
						retryable: false,
					});
				}
				return kernelFailure(
					'HANDLER_READY_TIMEOUT',
					`The handler frame of '${record.instance}' could not open: ${cause instanceof Error ? cause.message : String(cause)}`,
					'Check that `view.handlers` was built and packed, and retry',
					{ retryable: true, details: pageDecided() }
				);
			}
			// Not the trace ID, which counts every call in the kernel (9.7). `parent` is still that.
			const callId = `${record.instance}-${++calls}`;
			const bound: InFlightCall = { context, mutation: host.isMutation(name), active: true };
			// `copilot/labels.ts`'s `APP_ANSWERED`: the app's own code runs from here, so the answer is no gate's of the kernel (5.3).
			(context as unknown as Record<symbol, unknown>)[Symbol.for('dev.loam/app-answered')] = true;
			try {
				const result: unknown = await withDeadline(
					target.call(
						{
							callId,
							command: name,
							input,
							context: {
								traceId: callId,
								config,
								grants: [...granted],
								scope: scopeOf(context),
								...(granted.has('clock') ? { now: readClock(context) } : {}),
								...(granted.has('random')
									? { randomSeed: Math.floor(readRandom(context) * 2 ** 32) }
									: {}),
							},
						},
						context.signal,
						(method, params) => handleRequest(bound, method, params)
					),
					HANDLER_CALL_TIMEOUT_MS
				);
				const answer = asJson(result)?.value;
				return isCommandResult(answer) ? withoutPageDecided(answer) : resultInvalid(name);
			} catch (cause) {
				if (cause instanceof FrameDeadline) {
					discard(target);
					return kernelFailure(
						'HANDLER_TIMEOUT',
						`The handler of '${name}' did not answer in time`,
						'The frame is discarded and re-created on the next call; retry',
						{ retryable: true, details: pageDecided() }
					);
				}
				return kernelFailure(
					'CALL_ABORTED',
					`The call of '${name}' did not finish`,
					'Retry the call',
					{ retryable: true, details: pageDecided() }
				);
			} finally {
				bound.active = false;
			}
		},
		dispose: () => discard(),
	};
}
