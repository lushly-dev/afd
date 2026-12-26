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
import { scopeKeyOf } from '../scope/store-id.js';
import type { FrameAdmit, HandlerFrame, KernelPorts, McpToolCallResult } from '../types.js';
import { type AppEventCallV1, type AppEventsV1, commitEvents } from './app-event-port.js';
import { visibilityOf } from './definitions.js';
import { claimsIdentity, refuseIdentityClaim } from './engine-account.js';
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
/** Workers an app made in the builder keeps open, one per scope, past those with a call running (D266). */
export const HANDLER_SCOPES_KEPT = 3;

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
	/**
	 * A worker app's handler worker in place of D61's frame (phase 7 specification, 3.4; D192): opens it with the
	 * instance's gate. Absent, `ports.openHandlerFrame` with `readHandlersHtml`'s text.
	 */
	open?(admit: FrameAdmit): Promise<HandlerFrame>;
	/** A worker app's name for a command, without its domain (4.7). Absent, the full name. */
	handlerName?(name: string): string;
	/** A worker app's command a call names without its domain, by its manifest; undefined for any other name. */
	ownName?(name: string): string | undefined;
	/** A call's store, in place of the instance's: an artifact's namespace (phase 7 specification, 3.7). */
	storeFor?(context: CommandContext, mutation: boolean): AppStoreV1;
	/** The app holds no project level, so its handlers learn the workspace alone (phase 2 specification, 4.3). */
	workspaceOnly?: boolean;
	/**
	 * A worker of its own for each scope (D266): an app made in the builder is untrusted code, so what it holds in memory
	 * in one project or outside them is in no other. The workers of the {@link HANDLER_SCOPES_KEPT} scopes last called are
	 * kept, and an older one is closed once no call of it runs.
	 */
	perScope?: boolean;
	/**
	 * The instance's publisher (phase 7 specification, 13.2): a `dev.loam/event` request on the call's channel. Absent,
	 * the `events` grant publishes nothing (`GRANT_REQUIRED`).
	 */
	events?: AppEventsV1;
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
		/** The call's publishes, held until it succeeds (13.2). */
		published?: AppEventCallV1;
	}
	/** The frame of one scope, or the app's one frame; `running`, its calls not yet answered. */
	interface Slot {
		opening?: Promise<HandlerFrame> | undefined;
		current?: HandlerFrame | undefined;
		calls: number;
		running: number;
	}
	/** By scope key, the scope last called at the end; one entry for an app that is not `perScope`. */
	const slots = new Map<string, Slot>();
	/** Disposed: a frame still opening is closed as it arrives, and no call reaches one. */
	let disposed = false;
	const scopeIn = (context: Parameters<typeof scopeOf>[0]): ScopeV1 => {
		const scope = scopeOf(context);
		return options.workspaceOnly ? { workspace: scope.workspace } : scope;
	};
	const ended = (): LoamKernelError =>
		new LoamKernelError({
			code: 'APP_NOT_READY',
			message: `'${record.instance}' has ended`,
			suggestion: 'Open it again',
		});

	/** Close `frame`, and open another on the next call if it is the slot's current one. */
	const discard = (slot: Slot, frame: HandlerFrame | undefined = slot.current): void => {
		frame?.close();
		if (frame !== slot.current) return;
		slot.current = undefined;
		slot.opening = undefined;
	};

	/** The slot a call runs in, made the last called. */
	function slotFor(context: CommandContext): Slot {
		const key = options.perScope ? scopeKeyOf(scopeIn(context)) : '';
		const slot = slots.get(key) ?? { calls: 0, running: 0 };
		slots.delete(key);
		slots.set(key, slot);
		return slot;
	}

	/** Close the workers of the scopes called longest ago, past those kept, each once it is idle. */
	function trim(): void {
		let over = slots.size - HANDLER_SCOPES_KEPT;
		for (const [key, slot] of slots) {
			if (over-- <= 0) return;
			if (slot.running > 0) continue;
			slots.delete(key);
			discard(slot);
		}
	}

	function storeFor(context: CommandContext, mutation: boolean): AppStoreV1 {
		if (options.storeFor) return options.storeFor(context, mutation);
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
		const store = storeFor(call.context, call.mutation);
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
		const own = options.ownName?.(name) ?? name;
		if (commands.includes(own) && !options.visibleToApp(own)) {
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
			.nestedClient(call.traceId ?? '', scopeIn(call), call.actor)
			.call(name, input.value, level);
		return toolCallResult(result);
	}

	/** `ctx.events.publish` (phase 7 specification, 13.2): checked now, written when the call succeeds. */
	async function eventRequest(
		bound: InFlightCall | undefined,
		params: Record<string, unknown>
	): Promise<unknown> {
		if (!granted.has('events') || !options.events) {
			throw refuseRequest({
				code: 'GRANT_REQUIRED',
				rpcCode: -32601,
				message: 'This app declares no `events` grant',
				suggestion: 'Declare the `events` grant in the manifest',
			});
		}
		// Bound by the per-call channel alone, as a store request is (#860).
		const call = activeCall(bound);
		call.published ??= options.events.call(call.context, call.mutation);
		try {
			return await call.published.publish(params.event, params.payload);
		} catch (cause) {
			if (!(cause instanceof LoamKernelError)) throw cause;
			throw refuseRequest({
				code: cause.code,
				rpcCode: -32602,
				message: cause.message,
				suggestion: cause.suggestion,
				...(cause.retryable ? { details: { retryable: true } } : {}),
			});
		}
	}

	async function handleRequest(
		bound: InFlightCall | undefined,
		method: string,
		params: unknown
	): Promise<unknown> {
		const fields = (params ?? {}) as Record<string, unknown>;
		if (claimsIdentity(fields)) {
			if (method === 'tools/call') guard.charge();
			throw refuseIdentityClaim();
		}
		if (method === 'tools/call') return toolsCall(bound, fields);
		if (method === 'dev.loam/store') return storeRequest(bound, fields);
		if (method === 'dev.loam/event') return eventRequest(bound, fields);
		return Promise.reject(
			refuseRequest({
				code: 'VIEW_CALL_REFUSED',
				rpcCode: -32601,
				message: `The shell answers no '${method}' from a handler frame`,
				suggestion: 'Use tools/call, dev.loam/store or dev.loam/event',
			})
		);
	}

	async function open(slot: Slot): Promise<HandlerFrame> {
		// Every message the frame sends passes the instance's gate first (phase 4 specification, section 11).
		const frame = options.open
			? await options.open(guard.admit)
			: await ports.openHandlerFrame(
					record.instance,
					await options.readHandlersHtml(),
					guard.admit
				);
		// Disposed while it opened (a preview that ended): closed at once, never current.
		if (disposed) {
			frame.close();
			throw ended();
		}
		// Requests on the shared frame channel are never bound to any in-flight call (#860).
		frame.onRequest((method, params) => handleRequest(undefined, method, params));
		slot.current = frame;
		let names: string[];
		try {
			names = namesOf(await withDeadline(frame.ready, HANDLER_READY_TIMEOUT_MS));
		} catch (cause) {
			discard(slot, frame);
			// The page could not start the worker (3.6): the app is unavailable here, not slow.
			if ((cause as { code?: unknown } | null)?.code === 'APP_WORKER_UNAVAILABLE') {
				const error = markFailed(
					record,
					'APP_WORKER_UNAVAILABLE',
					'This page could not start the app’s handler worker',
					'Use another browser or the desktop'
				);
				throw new LoamKernelError({
					code: 'APP_WORKER_UNAVAILABLE',
					message: error.message,
					suggestion: error.suggestion ?? '',
				});
			}
			throw cause;
		}
		const served = commands.map((name) => options.handlerName?.(name) ?? name);
		const missing = served.filter((name) => !names.includes(name));
		const extra = names.filter((name) => !served.includes(name));
		if (missing.length > 0 || extra.length > 0) {
			const error = markFailed(
				record,
				'APP_HANDLER_MISSING',
				`The handler frame does not match the manifest: ${[...missing, ...extra].join(', ').slice(0, 512)}`,
				'Add the handler, or remove the command from the manifest'
			);
			discard(slot, frame);
			throw new LoamKernelError({
				code: 'APP_HANDLER_MISSING',
				message: error.message,
				suggestion: error.suggestion ?? '',
			});
		}
		return frame;
	}

	async function frame(slot: Slot): Promise<HandlerFrame> {
		slot.opening ??= open(slot);
		try {
			return await slot.opening;
		} catch (cause) {
			slot.opening = undefined;
			throw cause;
		}
	}

	return {
		async invoke(name, input, context) {
			const slot = slotFor(context);
			slot.running++;
			try {
				return await invokeIn(slot, name, input, context);
			} finally {
				slot.running--;
				trim();
			}
		},
		dispose: () => {
			disposed = true;
			for (const slot of slots.values()) discard(slot);
		},
	};

	async function invokeIn(
		slot: Slot,
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult> {
		let target: HandlerFrame;
		try {
			target = await frame(slot);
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
		if (disposed) {
			const { code, message, suggestion } = ended();
			return failure({ code, message, suggestion, retryable: false });
		}
		// Not the trace ID, which counts every call in the kernel (9.7). `parent` is still that. Counted per frame, so an
		// app made in the builder does not learn how often it was called elsewhere (D266).
		const callId = `${record.instance}-${++slot.calls}`;
		const bound: InFlightCall = { context, mutation: host.isMutation(name), active: true };
		// `copilot/labels.ts`'s `APP_ANSWERED`: the app's own code runs from here, so the answer is no gate's of the kernel (5.3).
		(context as unknown as Record<symbol, unknown>)[Symbol.for('dev.loam/app-answered')] = true;
		try {
			const result: unknown = await withDeadline(
				target.call(
					{
						callId,
						// A worker app's handlers serve their commands without the domain (4.7).
						command: options.handlerName?.(name) ?? name,
						input,
						context: {
							traceId: callId,
							config,
							grants: [...granted],
							scope: scopeIn(context),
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
			if (!isCommandResult(answer)) return resultInvalid(name);
			// The call's events, only now that it answered success (13.2).
			bound.active = false;
			if (answer.success) await commitEvents(bound.published);
			return withoutPageDecided(answer);
		} catch (cause) {
			if (cause instanceof FrameDeadline) {
				discard(slot, target);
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
	}
}
