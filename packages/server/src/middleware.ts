/**
 * @fileoverview Command middleware utilities
 *
 * Middleware functions that can be applied to command execution
 * for logging, tracing, rate limiting, telemetry, etc.
 */

import type {
	CommandContext,
	CommandMiddleware,
	CommandResult,
	TelemetryEvent,
	TelemetrySink,
} from '@lushly-dev/afd-core';
import { createTelemetryEvent, failure, isActorKind, systemClock } from '@lushly-dev/afd-core';
import { traceIdEntropyError, tryCreateTraceId } from '@lushly-dev/afd-core/internal/dispatch-id';
import { inheritEngineNext, liveRepeatDeclaration } from './approval-admission.js';
import { carryApprovalProcessState } from './approval-process-state.js';
import { carryAuthMiddlewareMark } from './auth-middleware-check.js';
import { carryJournalMiddlewareMark } from './journal.js';

// ═══════════════════════════════════════════════════════════════════════════════
// AUTO TRACE ID MIDDLEWARE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Options for auto trace ID middleware.
 */
export interface TraceIdOptions {
	/**
	 * Function to generate trace IDs.
	 * Default: opaque 128-bit cryptographic random 32-hex ID (`spec/dispatch.md`, T1).
	 */
	generate?: () => string;
}

/**
 * Create a middleware that auto-generates `context.traceId` when not present.
 *
 * Named "Auto" to distinguish from `createTracingMiddleware` which creates
 * OpenTelemetry spans. This middleware only ensures a traceId exists in context
 * so that the base handler can propagate it to `result.metadata.traceId`.
 *
 * Must be outermost middleware so that logging and timing see the generated traceId.
 *
 * @example
 * ```typescript
 * const server = createMcpServer({
 *   middleware: [createAutoTraceIdMiddleware()],
 * });
 * ```
 */
export function createAutoTraceIdMiddleware(options: TraceIdOptions = {}): CommandMiddleware {
	const custom = options.generate;

	return async (_commandName, _input, context, next) => {
		if (!context.traceId) {
			if (custom) {
				context.traceId = custom();
			} else {
				const traceId = tryCreateTraceId();
				if (!traceId) return failure(traceIdEntropyError());
				context.traceId = traceId;
			}
		}
		return next();
	};
}

// ═══════════════════════════════════════════════════════════════════════════════
// DEFAULT MIDDLEWARE FACTORY
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Options for the default middleware bundle.
 */
export interface DefaultMiddlewareOptions {
	/**
	 * Logging options, or `false` to disable logging middleware entirely.
	 * Default: enabled with default LoggingOptions.
	 */
	logging?: LoggingOptions | false;

	/**
	 * Timing (slow-command warning) options, or `false` to disable.
	 * Default: enabled with 1000ms threshold.
	 */
	timing?: TimingOptions | false;

	/**
	 * Trace ID auto-generation options, or `false` to disable.
	 * Default: enabled with an opaque 128-bit cryptographic random 32-hex ID (`spec/dispatch.md`, T1).
	 */
	traceId?: TraceIdOptions | false;
}

/**
 * Returns a pre-configured array of middleware covering common
 * observability needs: trace ID generation, structured logging,
 * and slow-command warnings.
 *
 * Designed to complement — not duplicate — the base handler's
 * built-in executionTimeMs, commandVersion, and traceId propagation.
 *
 * **Note:** The logging/timing middleware duration measures the full
 * middleware + handler chain, which is broader than
 * `result.metadata.executionTimeMs` (handler-only).
 *
 * @example Zero-config
 * ```typescript
 * const server = createMcpServer({
 *   middleware: defaultMiddleware(),
 * });
 * ```
 *
 * @example Selective disable
 * ```typescript
 * defaultMiddleware({ timing: false, logging: false });
 * // Returns [autoTraceIdMiddleware] only
 * ```
 */
export function defaultMiddleware(options: DefaultMiddlewareOptions = {}): CommandMiddleware[] {
	const stack: CommandMiddleware[] = [];

	// 1. Trace ID (outermost — ensures ID exists for logging/timing)
	if (options.traceId !== false) {
		stack.push(
			createAutoTraceIdMiddleware(options.traceId === undefined ? undefined : options.traceId)
		);
	}

	// 2. Logging
	if (options.logging !== false) {
		stack.push(
			createLoggingMiddleware(options.logging === undefined ? undefined : options.logging)
		);
	}

	// 3. Timing (slow-command warnings)
	if (options.timing !== false) {
		stack.push(createTimingMiddleware(options.timing === undefined ? undefined : options.timing));
	}

	return stack;
}

// ═══════════════════════════════════════════════════════════════════════════════
// LOGGING MIDDLEWARE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Options for logging middleware.
 */
export interface LoggingOptions {
	/** Log function (defaults to console.error) */
	log?: (message: string, data?: unknown) => void;

	/** Include input in logs (may contain sensitive data) */
	logInput?: boolean;

	/** Include full result in logs */
	logResult?: boolean;
}

/**
 * Create a logging middleware.
 *
 * @example
 * ```typescript
 * const server = createMcpServer({
 *   // ...
 *   middleware: [
 *     createLoggingMiddleware({ logInput: true }),
 *   ],
 * });
 * ```
 */
export function createLoggingMiddleware(options: LoggingOptions = {}): CommandMiddleware {
	const { log = console.error, logInput = false, logResult = false } = options;

	return async (commandName, input, context, next) => {
		const startTime = Date.now();
		const traceId = context.traceId ?? 'no-trace';

		const startMessage = `[${traceId}] Executing: ${commandName}`;
		if (logInput) log(startMessage, { input });
		else log(startMessage);

		try {
			const result = await next();
			const duration = Date.now() - startTime;

			const endMessage = `[${traceId}] Completed: ${commandName} (${duration}ms) - ${result.success ? 'SUCCESS' : 'FAILURE'}`;
			if (logResult) log(endMessage, { result });
			else log(endMessage);

			return result;
		} catch (error) {
			const duration = Date.now() - startTime;
			log(`[${traceId}] Error: ${commandName} (${duration}ms)`, { error });
			throw error;
		}
	};
}

// ═══════════════════════════════════════════════════════════════════════════════
// TIMING MIDDLEWARE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Options for timing middleware.
 */
export interface TimingOptions {
	/** Slow threshold in ms (logs warning if exceeded) */
	slowThreshold?: number;

	/** Warning function */
	onSlow?: (commandName: string, durationMs: number) => void;
}

/**
 * Create a timing middleware that tracks execution duration.
 *
 * @example
 * ```typescript
 * const server = createMcpServer({
 *   // ...
 *   middleware: [
 *     createTimingMiddleware({
 *       slowThreshold: 500,
 *       onSlow: (name, ms) => logger.warn(`Slow command: ${name} (${ms}ms)`),
 *     }),
 *   ],
 * });
 * ```
 */
export function createTimingMiddleware(options: TimingOptions = {}): CommandMiddleware {
	const {
		slowThreshold = 1000,
		onSlow = (name, ms) => console.warn(`Slow command: ${name} took ${ms}ms`),
	} = options;

	return async (commandName, _input, _context, next) => {
		const startTime = Date.now();
		const result = await next();
		const duration = Date.now() - startTime;

		if (duration > slowThreshold) {
			onSlow(commandName, duration);
		}

		return result;
	};
}

// ═══════════════════════════════════════════════════════════════════════════════
// RETRY MIDDLEWARE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Options for retry middleware.
 */
export interface RetryOptions {
	/** Maximum number of retries after the first attempt (default: 3). */
	maxRetries?: number;

	/**
	 * Base backoff in ms (default: 100). It doubles for each retry: retry `n`
	 * backs off `min(maxDelay, retryDelay * 2 ** (n - 1))`.
	 */
	retryDelay?: number;

	/** Upper bound on the backoff of any retry in ms, before jitter (default: 5000). */
	maxDelay?: number;

	/**
	 * Randomize each wait to between half and all of the backoff, so clients
	 * that failed together do not retry in lockstep (default: true). Set
	 * `false` to wait exactly the backoff.
	 */
	jitter?: boolean;

	/** Whether to retry based on error code */
	shouldRetry?: (errorCode: string) => boolean;

	/**
	 * Retry every command, whatever it declares (default: false; `spec/idempotency.md`, R2).
	 * Without it, a command is retried only when it declares `idempotency: 'natural'`, declares
	 * `idempotency: 'keyed'` and the call carries an idempotency key, or does not declare
	 * `mutation: true` (R1). A failed mutation, such as one whose handler returned `TIMEOUT` after
	 * a downstream write, may already have applied its change, so retrying it can apply it twice.
	 * Set this only when every command the middleware wraps is safe to repeat. Where the middleware
	 * cannot read the declaration (it runs outside the execution engine), the call counts as a
	 * mutation that declares nothing.
	 */
	retryMutations?: boolean;
}

/**
 * The wait before retry `retry` (1-based): exponential from `baseMs`, capped
 * at `maxMs`, and with jitter a uniform value in `[backoff / 2, backoff]`.
 */
function retryWait(retry: number, baseMs: number, maxMs: number, jitter: boolean): number {
	const backoff = Math.min(maxMs, baseMs * 2 ** (retry - 1));
	return jitter ? backoff / 2 + Math.random() * (backoff / 2) : backoff;
}

/**
 * Whether a call may be repeated, from its command's declaration (`spec/idempotency.md`, R1), in
 * this order: a `natural` command is; a `keyed` one only when the call carries a key (and is not a
 * task run); any other unless it declares `mutation: true`. A declaration the middleware cannot
 * read counts as a mutation that declares nothing.
 */
function mayRepeat(declaration: ReturnType<typeof liveRepeatDeclaration>): boolean {
	if (!declaration) return false;
	if (declaration.idempotency === 'natural') return true;
	if (declaration.idempotency === 'keyed') return declaration.carriesKey;
	return !declaration.mutation;
}

/**
 * Create a retry middleware for transient failures.
 *
 * A failure whose error code passes `shouldRetry` is retried up to
 * `maxRetries` times with capped exponential backoff and jitter (see
 * {@link RetryOptions}). What it repeats follows the command's declaration
 * (`spec/idempotency.md`, R1): a `natural` command, a `keyed` one whose call carries an
 * idempotency key, and any other that does not declare `mutation: true`, unless `retryMutations`
 * is set. It reads the declaration from the command the engine runs, never from its name, and a
 * call whose declaration it cannot read (outside the engine) counts as a mutation. The wait ends early when `context.signal` aborts:
 * the middleware then stops retrying and returns the last failure.
 *
 * @example
 * ```typescript
 * const server = createMcpServer({
 *   // ...
 *   middleware: [
 *     createRetryMiddleware({
 *       maxRetries: 3,
 *       retryDelay: 200,
 *       shouldRetry: (code) => code === 'TRANSIENT_ERROR' || code === 'TIMEOUT',
 *     }),
 *   ],
 * });
 * ```
 */
export function createRetryMiddleware(options: RetryOptions = {}): CommandMiddleware {
	const {
		maxRetries = 3,
		retryDelay = 100,
		maxDelay = 5_000,
		jitter = true,
		shouldRetry = (code) => code === 'TRANSIENT_ERROR' || code === 'TIMEOUT',
		retryMutations = false,
	} = options;
	if (!Number.isInteger(maxRetries) || maxRetries < 0) {
		throw new Error('Retry maxRetries must be a nonnegative integer');
	}
	if (!(retryDelay >= 0 && maxDelay >= 0 && Number.isFinite(maxDelay))) {
		throw new Error('Retry retryDelay and maxDelay must be nonnegative, and maxDelay finite');
	}

	return async (_commandName, _input, context, next) => {
		// Read before the first attempt: the engine's record of the call is its own.
		const repeatable = retryMutations || mayRepeat(liveRepeatDeclaration(context, next));
		let result = await next();
		if (!repeatable) return result;
		for (let retry = 1; retry <= maxRetries; retry++) {
			if (result.success || !result.error || !shouldRetry(result.error.code)) return result;
			const waited = await sleep(retryWait(retry, retryDelay, maxDelay, jitter), context.signal);
			if (!waited) return result;
			result = await next();
		}
		return result;
	};
}

// ═══════════════════════════════════════════════════════════════════════════════
// TRACING MIDDLEWARE (OpenTelemetry-compatible)
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Span interface compatible with OpenTelemetry.
 */
export interface Span {
	setAttribute(key: string, value: string | number | boolean): void;
	setStatus(status: { code: number; message?: string }): void;
	end(): void;
}

/**
 * Tracer interface compatible with OpenTelemetry.
 */
export interface Tracer {
	startActiveSpan<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T>;
}

/**
 * Options for tracing middleware.
 */
export interface TracingOptions {
	/** OpenTelemetry tracer instance */
	tracer: Tracer;

	/** Span name prefix */
	spanPrefix?: string;
}

/**
 * Create a tracing middleware for OpenTelemetry integration.
 *
 * @example
 * ```typescript
 * import { trace } from '@opentelemetry/api';
 *
 * const tracer = trace.getTracer('my-app');
 *
 * const server = createMcpServer({
 *   // ...
 *   middleware: [
 *     createTracingMiddleware({ tracer }),
 *   ],
 * });
 * ```
 */
export function createTracingMiddleware(options: TracingOptions): CommandMiddleware {
	const { tracer, spanPrefix = 'command' } = options;

	return async (commandName, _input, context, next) => {
		return tracer.startActiveSpan(`${spanPrefix}.${commandName}`, async (span) => {
			span.setAttribute('command.name', commandName);
			span.setAttribute('command.trace_id', context.traceId ?? 'none');

			try {
				const result = await next();

				span.setAttribute('command.success', result.success);
				if (!result.success && result.error) {
					span.setAttribute('error.code', result.error.code);
					span.setStatus({ code: 2, message: result.error.message });
				} else {
					span.setStatus({ code: 1 });
				}

				if (result.confidence !== undefined) {
					span.setAttribute('command.confidence', result.confidence);
				}

				span.end();
				return result;
			} catch (error) {
				span.setAttribute('error', true);
				span.setStatus({
					code: 2,
					message: error instanceof Error ? error.message : 'Unknown error',
				});
				span.end();
				throw error;
			}
		});
	};
}

// ═══════════════════════════════════════════════════════════════════════════════
// RATE LIMITING MIDDLEWARE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Options for rate limiting middleware.
 */
export interface RateLimitOptions {
	/** Maximum requests per window */
	maxRequests: number;

	/** Window size in ms */
	windowMs: number;

	/** Maximum distinct active clients retained (default: 10000). New keys are rejected at capacity. */
	maxKeys?: number;

	/**
	 * Key function to identify clients (defaults to 'global': one budget shared by everyone).
	 * Key on a caller identity, such as a value set by the server's `createContext` option.
	 * Do not key on `traceId`, which is unique per call and never limits.
	 */
	keyFn?: (context: CommandContext) => string;
}

/**
 * Create a simple in-memory rate limiting middleware.
 *
 * @example
 * ```typescript
 * const server = createMcpServer({
 *   // ...
 *   transport: 'http',
 *   // Identify the caller per HTTP request: an authenticated user, else the socket address.
 *   createContext: (req) => ({
 *     clientId: authenticate(req)?.userId ?? req.socket.remoteAddress ?? 'unknown',
 *   }),
 *   middleware: [
 *     createRateLimitMiddleware({
 *       maxRequests: 100,
 *       windowMs: 60_000, // 100 requests per minute, per client
 *       keyFn: (ctx) => String(ctx.clientId ?? 'unknown'),
 *     }),
 *   ],
 * });
 * ```
 */
export function createRateLimitMiddleware(options: RateLimitOptions): CommandMiddleware {
	const { maxRequests, windowMs, maxKeys = 10_000, keyFn = () => 'global' } = options;
	if (!Number.isInteger(maxKeys) || maxKeys <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
		throw new Error('Rate limit maxKeys and windowMs must be positive');
	}
	const windows = new Map<string, { count: number; resetAt: number }>();

	return async (_commandName, _input, context, next) => {
		const key = keyFn(context);
		const now = Date.now();

		// Insertion order follows expiry order because every window has the same duration.
		for (const [expiredKey, entry] of windows) {
			if (entry.resetAt > now) break;
			windows.delete(expiredKey);
		}
		let window = windows.get(key);
		if (!window && windows.size >= maxKeys) {
			return {
				success: false,
				error: {
					code: 'RATE_LIMITED',
					message: 'Rate limit client capacity reached',
					retryable: true,
					suggestion: 'Retry after the current rate limit window expires',
					// When the window frees a slot is unknown, so no minimum wait.
					recovery: { kind: 'retry' },
				},
			};
		}
		if (!window || now >= window.resetAt) {
			window = { count: 0, resetAt: now + windowMs };
			windows.set(key, window);
		}

		if (window.count >= maxRequests) {
			// The suggestion and the recovery give the same whole number of seconds.
			const seconds = Math.ceil((window.resetAt - now) / 1000);
			return failure({
				code: 'RATE_LIMITED',
				message: 'Too many requests',
				suggestion: `Try again in ${seconds} seconds`,
				retryable: true,
				recovery: { kind: 'retry', afterMs: seconds * 1000 },
			});
		}

		window.count++;
		return next();
	};
}

// ═══════════════════════════════════════════════════════════════════════════════
// TELEMETRY MIDDLEWARE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Options for telemetry middleware.
 */
export interface TelemetryOptions {
	/** Telemetry sink to record events to */
	sink: TelemetrySink;

	/**
	 * Include command input in telemetry events.
	 * Warning: May contain sensitive data. Default: false.
	 */
	includeInput?: boolean;

	/**
	 * Include result metadata in telemetry events.
	 * Default: true.
	 */
	includeMetadata?: boolean;

	/**
	 * Filter function to determine which commands to track.
	 * Return true to track, false to skip.
	 * Default: track all commands.
	 */
	filter?: (commandName: string) => boolean;
}

/**
 * Create a telemetry middleware that records command execution events.
 *
 * @example
 * ```typescript
 * import { createTelemetryMiddleware, ConsoleTelemetrySink } from '@lushly-dev/afd-server';
 *
 * const server = createMcpServer({
 *   // ...
 *   middleware: [
 *     createTelemetryMiddleware({
 *       sink: new ConsoleTelemetrySink(),
 *     }),
 *   ],
 * });
 * ```
 *
 * @example
 * ```typescript
 * // Custom sink with filtering
 * const server = createMcpServer({
 *   middleware: [
 *     createTelemetryMiddleware({
 *       sink: customDatabaseSink,
 *       includeInput: false, // Don't log potentially sensitive input
 *       filter: (name) => !name.startsWith('internal.'), // Skip internal commands
 *     }),
 *   ],
 * });
 * ```
 */
export function createTelemetryMiddleware(options: TelemetryOptions): CommandMiddleware {
	const { sink, includeInput = false, includeMetadata = true, filter = () => true } = options;

	return async (commandName, input, context, next) => {
		// Skip if filtered out
		if (!filter(commandName)) {
			return next();
		}

		const clock = context.clock ?? systemClock;
		const startTime = clock.now();
		const startedAt = new Date(startTime).toISOString();

		let result: CommandResult | undefined;
		let thrownError: Error | undefined;

		try {
			result = await next();
		} catch (error) {
			thrownError = error instanceof Error ? error : new Error(String(error));
			// Re-throw after recording telemetry
			throw error;
		} finally {
			const endTime = clock.now();
			const completedAt = new Date(endTime).toISOString();
			const durationMs = endTime - startTime;

			const event: TelemetryEvent = createTelemetryEvent({
				commandName,
				startedAt,
				completedAt,
				durationMs,
				success: thrownError ? false : (result?.success ?? false),
				...(thrownError && {
					error: {
						code: 'UNHANDLED_ERROR',
						message: thrownError.message,
					},
				}),
				...(!thrownError && !result?.success && result?.error && { error: result?.error }),
				...(context.traceId && { traceId: context.traceId }),
				...(isActorKind(context.actor?.kind) && { actorKind: context.actor.kind }),
				...(includeInput && { input }),
				...(!thrownError && result?.confidence !== undefined && { confidence: result?.confidence }),
				...(!thrownError && includeMetadata && result?.metadata && { metadata: result?.metadata }),
				...(!thrownError &&
					result?.metadata?.commandVersion && {
						commandVersion: result?.metadata.commandVersion as string,
					}),
			});

			// Record asynchronously - don't block command execution
			try {
				const recordResult = sink.record(event);
				if (recordResult instanceof Promise) {
					// Fire and forget, but catch errors to prevent unhandled rejections
					recordResult.catch(() => {
						// Silently ignore sink errors to prevent affecting command execution
					});
				}
			} catch {
				// Silently ignore sink errors to prevent affecting command execution
			}
		}

		if (!result) {
			return failure({
				code: 'TELEMETRY_NO_RESULT',
				message: 'Command did not produce a result',
				suggestion: 'Check the command implementation',
			});
		}
		return result;
	};
}

// ═══════════════════════════════════════════════════════════════════════════════
// CONSOLE TELEMETRY SINK
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Options for the console telemetry sink.
 */
export interface ConsoleTelemetrySinkOptions {
	/**
	 * Log function to use.
	 * Default: console.error
	 */
	log?: (message: string) => void;

	/**
	 * Whether to format output as JSON.
	 * Default: false (human-readable format)
	 */
	json?: boolean;

	/**
	 * Prefix for log messages.
	 * Default: '[Telemetry]'
	 */
	prefix?: string;
}

/**
 * Default telemetry sink that logs events to the console.
 *
 * @example
 * ```typescript
 * // Human-readable output (default)
 * const sink = new ConsoleTelemetrySink();
 *
 * // JSON output for log aggregation
 * const jsonSink = new ConsoleTelemetrySink({ json: true });
 *
 * // Custom logger
 * const customSink = new ConsoleTelemetrySink({
 *   log: (msg) => myLogger.info(msg),
 *   prefix: '[CMD]',
 * });
 * ```
 */
export class ConsoleTelemetrySink implements TelemetrySink {
	private readonly log: (message: string) => void;
	private readonly json: boolean;
	private readonly prefix: string;

	constructor(options: ConsoleTelemetrySinkOptions = {}) {
		this.log = options.log ?? console.error;
		this.json = options.json ?? false;
		this.prefix = options.prefix ?? '[Telemetry]';
	}

	record(event: TelemetryEvent): void {
		if (this.json) {
			this.log(JSON.stringify({ ...event, _prefix: this.prefix }));
		} else {
			const status = event.success ? 'SUCCESS' : 'FAILURE';
			const traceInfo = event.traceId ? ` [${event.traceId}]` : '';
			const confidenceInfo =
				event.confidence !== undefined ? ` (confidence: ${event.confidence})` : '';
			const errorInfo = event.error ? ` - ${event.error.code}: ${event.error.message}` : '';

			this.log(
				`${this.prefix}${traceInfo} ${event.commandName} ${status} in ${event.durationMs}ms${confidenceInfo}${errorInfo}`
			);
		}
	}

	flush(): void {
		// Console sink doesn't buffer, nothing to flush
	}
}

// ═══════════════════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Wait `ms`, ending early when `signal` aborts. Resolves `true` when the full
 * time passed and `false` when aborted (immediately if already aborted).
 */
function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve(true);
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

/**
 * Compose multiple middleware functions into one.
 */
export function composeMiddleware(...middlewares: CommandMiddleware[]): CommandMiddleware {
	const composed: CommandMiddleware = async (commandName, input, context, next) => {
		const dispatch = async (index: number): Promise<CommandResult> => {
			if (index >= middlewares.length) {
				return next();
			}

			const middleware = middlewares[index];
			if (!middleware) {
				return next();
			}
			const inner = () => dispatch(index + 1);
			// A part the engine reaches through this composition is still the engine's middleware.
			inheritEngineNext(context, next, inner);
			return middleware(commandName, input, context, inner);
		};

		return dispatch(0);
	};
	// The server's `instances` check sees an approval middleware inside the composition, and its
	// `auth` check an afd-auth middleware without `isVerifiedCredentials`.
	carryApprovalProcessState(composed, middlewares);
	carryAuthMiddlewareMark(composed, middlewares);
	carryJournalMiddlewareMark(composed, middlewares);
	return composed;
}
