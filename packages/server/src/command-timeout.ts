import type { CommandContext, CommandMiddleware, CommandResult } from '@lushly-dev/afd-core';
import { failure, truncateName } from '@lushly-dev/afd-core';
import { MAX_TIMER_MS } from '@lushly-dev/afd-core/internal/timer';

/** Normative server-level default per-command deadline in milliseconds (`spec/execution-controls.md`). */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/**
 * Validate and normalize `defaultTimeoutMs` for a server:
 * - `undefined` → {@link DEFAULT_COMMAND_TIMEOUT_MS} (`30000`)
 * - `0` or `null` → `null` (default deadline disabled)
 * - positive finite number → that millisecond value
 */
export function resolveDefaultTimeoutMs(value: number | null | undefined): number | null {
	if (value === undefined) return DEFAULT_COMMAND_TIMEOUT_MS;
	if (value === null || value === 0) return null;
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		throw new RangeError('defaultTimeoutMs must be a positive finite number, 0, or null');
	}
	return value;
}

function cancelledBeforeStart(name: string): CommandResult {
	return failure({
		code: 'COMMAND_CANCELLED',
		message: `Command '${truncateName(name)}' was cancelled before it started`,
		suggestion: 'Retry with a fresh signal if the command is still needed.',
		retryable: false,
	});
}

function timeoutFailure(name: string, effectiveTimeout: number, keyed: boolean): CommandResult {
	return failure({
		code: 'TIMEOUT',
		message: `Command '${truncateName(name)}' timed out after ${effectiveTimeout}ms`,
		suggestion: keyed
			? 'Repeat the call with the same idempotency key and input: this server answers it from the first call, so the change is not applied twice.'
			: 'Retry with a larger timeout. The command was signalled to abort but may have completed, so check its effect before retrying a mutation.',
		retryable: true,
		recovery: keyed ? { kind: 'retry' } : { kind: 'external' },
		details: { command: name, timeoutMs: effectiveTimeout },
	});
}

/**
 * Per-call deadline state backing both the lazy `context.signal` getter and the inner
 * cancellation guard, so neither allocates an `AbortController` unless `context.signal` is read.
 */
interface DeadlineState {
	timedOut: boolean;
	callerSignal: AbortSignal | undefined;
	controller: AbortController | undefined;
	effectiveSignal: AbortSignal | undefined;
	overridden: boolean;
	overrideSignal: AbortSignal | undefined;
	idempotencyActed: boolean;
	getter: () => AbortSignal | undefined;
}

const DEADLINE_STATES = new WeakMap<CommandContext, DeadlineState>();

/** Record that the idempotency step reserved the key of the call of `context` (R3). */
export function markIdempotencyStepActed(context: CommandContext): void {
	const state = DEADLINE_STATES.get(context);
	if (state) state.idempotencyActed = true;
}

function isDeadlineAborted(context: CommandContext): boolean {
	const state = DEADLINE_STATES.get(context);
	if (!state || Object.getOwnPropertyDescriptor(context, 'signal')?.get !== state.getter) {
		return Boolean(context.signal?.aborted);
	}
	if (state.overridden) return Boolean(state.overrideSignal?.aborted);
	return state.timedOut || Boolean(state.callerSignal?.aborted);
}

/** Bound middleware and handler execution by one per-command deadline. */
function withCommandTimeout(
	name: string,
	context: CommandContext,
	execute: () => Promise<CommandResult>,
	defaultTimeoutMs: number | null
): Promise<CommandResult> {
	const { timeout, signal } = context;
	if (signal?.aborted) return Promise.resolve(cancelledBeforeStart(name));

	const effectiveTimeout = timeout === undefined ? defaultTimeoutMs : timeout;
	// Match DirectClient: only positive, finite millisecond values enforce a deadline.
	if (
		typeof effectiveTimeout !== 'number' ||
		!Number.isFinite(effectiveTimeout) ||
		effectiveTimeout <= 0
	) {
		return execute();
	}

	function getSignal(): AbortSignal | undefined {
		if (state.overridden) return state.overrideSignal;
		if (state.effectiveSignal === undefined) {
			state.controller = new AbortController();
			if (state.timedOut) state.controller.abort();
			state.effectiveSignal = state.callerSignal
				? AbortSignal.any([state.callerSignal, state.controller.signal])
				: state.controller.signal;
		}
		return state.effectiveSignal;
	}

	function setSignal(this: unknown, value: AbortSignal | undefined): void {
		if (this !== context) {
			// Match standard data-property assignment on derived objects (Object.create(context)
			// or Proxy): define an own property on the receiver instead of mutating or dropping.
			if (this && (typeof this === 'object' || typeof this === 'function')) {
				Object.defineProperty(this, 'signal', {
					value,
					configurable: true,
					writable: true,
					enumerable: true,
				});
			}
			return;
		}
		state.overridden = true;
		state.overrideSignal = value;
	}

	const state: DeadlineState = {
		timedOut: false,
		callerSignal: signal,
		controller: undefined,
		effectiveSignal: undefined,
		overridden: false,
		overrideSignal: undefined,
		idempotencyActed: false,
		getter: getSignal,
	};
	DEADLINE_STATES.set(context, state);
	// Preserve Object.keys(context) when the caller supplied no signal so journal context digests
	// stay identical to un-timed contexts. Closing over `state` keeps derived contexts
	// (`Object.create(context)`, `new Proxy(context, {})`) observing the same lazy deadline signal.
	Object.defineProperty(context, 'signal', {
		get: getSignal,
		set: setSignal,
		configurable: true,
		enumerable: Boolean(signal),
	});

	return new Promise<CommandResult>((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(
			() => {
				if (settled) return;
				settled = true;
				state.timedOut = true;
				// Settle the deadline first, so a handler completing on abort cannot win the race.
				// Where the idempotency step holds the call's key, a repeat with that key is answered
				// from its store, so it is safe (spec/idempotency.md, R3); anywhere else it is not.
				resolve(timeoutFailure(name, effectiveTimeout, state.idempotencyActed));
				state.controller?.abort();
			},
			Math.min(Math.ceil(effectiveTimeout), MAX_TIMER_MS)
		);

		let pending: Promise<CommandResult>;
		try {
			pending = execute();
		} catch (error) {
			settled = true;
			clearTimeout(timer);
			reject(error);
			return;
		}
		// `Promise.resolve` returns native Promises unchanged while handling sync non-thenable
		// returns from untyped JavaScript middleware without leaking the deadline timer.
		Promise.resolve(pending).then(
			(result) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(result);
			},
			(error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(error);
			}
		);
	});
}

/**
 * The standalone server's deadline boundary: outside user middleware, with a cancellation guard
 * directly before the handler. Keep this out of `/direct`, whose callers use DirectClient's
 * deadline, so in-process hosts that never set `context.timeout` do not bundle timer machinery.
 */
export function withCommandDeadlines(
	middleware: readonly CommandMiddleware[],
	defaultTimeoutMs: number | null = null
): CommandMiddleware[] {
	const resolvedDefault =
		defaultTimeoutMs === null ? null : resolveDefaultTimeoutMs(defaultTimeoutMs);
	const outer: CommandMiddleware = (name, _input, context, next) =>
		withCommandTimeout(name, context, next, resolvedDefault);
	if (middleware.length === 0) return [outer];
	const inner: CommandMiddleware = (name, _input, context, next) => {
		// A delayed approval must never start work after its caller received a timeout or
		// cancelled the request, including an ungated step resuming after the shared plan.
		if (isDeadlineAborted(context)) {
			return Promise.resolve(cancelledBeforeStart(name));
		}
		return next();
	};
	return [outer, ...middleware, inner];
}
