/**
 * @fileoverview Command execution engine — single, batch, pipeline, and streaming execution.
 *
 * Single commands run here (validation, context, middleware, hooks). Batch,
 * pipeline and stream execution delegate to the core executors
 * (`executeBatch`, `executePipeline`, `executeStream`) with this engine's
 * `executeCommand` as the callback, so their semantics are shared with the
 * core registry and DirectClient.
 *
 * Each dynamic import targets a narrow re-export. Importing the core barrel
 * dynamically would also pull unrelated exports into browser bundles. Only
 * the Node engine needs the atomic-capable batch runner and HTTP streaming.
 */

import type {
	BatchRequest,
	BatchResult,
	CommandContext,
	CommandError,
	CommandMiddleware,
	CommandResult,
	ContextDefaults,
	PipelineRequest,
	PipelineResult,
	StreamChunk,
} from '@lushly-dev/afd-core';
import {
	executionFailure,
	failure,
	invalidIdempotencyKeyError,
	isActorKind,
	withContextDefaults,
} from '@lushly-dev/afd-core';
import { commandNotAllowed } from '@lushly-dev/afd-core/internal/direct-allow';
import { setDispatchId, takeDispatchId } from '@lushly-dev/afd-core/internal/dispatch-id';
import {
	deliverIdempotencyKey,
	IDEMPOTENCY_KEY_SET_BY_ENGINE,
	requestIdempotencyContext,
	resolveIdempotencyKey,
} from '@lushly-dev/afd-core/internal/idempotency';
import {
	type AdmissionCommand,
	beginAdmission,
	markEngineNext,
	needsAdmission,
	snapshotAdmissionCommand,
	takeAdmission,
} from './approval-admission.js';
import { filterAllowed, isCommandAllowed } from './command-allow.js';
import {
	type CallableSurface,
	canCall,
	filterByContext,
	isAccessibleInContext,
	notFoundError,
	notFoundNext,
	notInContextError,
} from './command-routing.js';
import { applyContextFields, type ContextField } from './context-fields.js';
import { type ContextState, resolveContextState } from './context-scope.js';
import { hostState, setHostStateInPlace } from './host-state.js';
import type { IdempotencyCall, IdempotencyStep } from './idempotency-step.js';
import { offTape } from './journal-off-tape.js';
import {
	applyOutputBudget,
	checkOutputBudgetResult,
	EFFECTIVE_OUTPUT_BUDGET,
	SKIP_OUTPUT_BUDGET,
} from './output-budget.js';
import type { AnyZodCommandDefinition } from './schema.js';
import type { EnhancedValidationResult } from './validation.js';
import {
	formatEnhancedValidationError,
	validateInputEnhanced,
	validationRecovery,
} from './validation.js';

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

export interface ExecutionDeps {
	commandMap: Map<string, AnyZodCommandDefinition>;
	middleware: CommandMiddleware[];
	/** Context state used when the command context carries none (stdio). */
	contextState?: ContextState;
	devMode: boolean;
	onCommand?: (command: string, input: unknown, result: CommandResult) => void;
	onError?: (error: Error) => void;
	/** `clock`, `random` and `actor` for contexts that do not set them. */
	contextDefaults?: ContextDefaults;
	/** Declared context fields, validated on each call's context (`spec/context-fields.md`). */
	contextFields?: readonly ContextField[];
	/**
	 * Whether the host serves the meta-tools (`afd-discover` and the rest) to the callers of this
	 * engine. A refusal names a command, in its suggestion and in its recovery, only where the
	 * caller can call it (`spec/recovery.md`, "Engine errors"): a meta-tool only when this is set,
	 * and any other command only when it is in `commandMap`, allowed in the active context, admitted
	 * by the call's `allow` list and shown under MCP authorization. Default `true`: the MCP server's
	 * router serves them. A direct registry without a tool surface, and in-process calls that reach
	 * the engine without the router, set `false`.
	 */
	metaTools?: boolean;
	/** Whether a command is hidden from the caller of `context` (MCP authorization, M6). */
	hidden?: (name: string, context: CommandContext) => boolean;
	/**
	 * Whether the caller of `context` is shown the command `name` (M6), so a refusal names it only
	 * then ({@link canCall}). The server passes the request's scope view here, so the engine, which
	 * `/direct` bundles, never loads `scope-view`. Default: every command is shown.
	 */
	isShown?: (name: string, context: CommandContext | undefined) => boolean;
	/** The commands the caller of `context` may be shown, for suggestions (M6). */
	shown?: (
		commands: AnyZodCommandDefinition[],
		context: CommandContext
	) => AnyZodCommandDefinition[];
	/**
	 * The validation of this run of `name` on `input`, when something other than the schema
	 * alone decides its data. The MCP server answers for a step of an `afd-batch` or `afd-pipe`
	 * approved up front, which runs on the input the human was shown (#1414).
	 */
	validated?: (
		name: string,
		input: unknown,
		context: CommandContext
	) => Promise<EnhancedValidationResult<unknown> | undefined> | undefined;
	/**
	 * The idempotency step (`spec/idempotency.md`, S1 to S13), shared by every engine of one server
	 * or registry. Without it, keys are still validated and delivered (K1 to K6).
	 */
	idempotency?: IdempotencyStep;
	/**
	 * The deadline the server gives a call that sets no `timeout` (`null` or unset: none), from
	 * which the step dates a reservation's lease (S7).
	 */
	defaultTimeoutMs?: number | null;
	/** Called when the idempotency step reserves a key, so server timeouts can advise retry (R3). */
	onReserved?: (context: CommandContext) => void;
	/** Maximum commands accepted in a single batch (default: 500). */
	maxBatchSize?: number;
	/** Maximum parallelism accepted in a single batch (default: 16). */
	maxBatchParallelism?: number;
	/** Maximum validation issues reported in a single `VALIDATION_ERROR` (default: 100). */
	maxValidationIssues?: number;
	/**
	 * Optional host-verified relay hooks passed only by the Node MCP server (`server.ts`), keeping
	 * `relay-evidence.ts` out of browser `/direct` first-paint bundles.
	 */
	relay?: {
		transfer(from: CommandContext, to: CommandContext): void;
		takeDispatch(
			context: CommandContext,
			commandName: string,
			data: unknown
		): CommandError | undefined | Promise<CommandError | undefined>;
		clear(context: CommandContext): void;
	};
}

// ═══════════════════════════════════════════════════════════════════════════════
// EXECUTION ENGINE FACTORY
// ═══════════════════════════════════════════════════════════════════════════════

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

/**
 * Run an observer hook so that a throw or a rejected promise from it can never
 * change the command result or escape as an unhandled rejection.
 */
function runHook(hook: () => unknown, onHookError: (error: unknown) => void): void {
	try {
		const returned = hook();
		if (returned instanceof Promise) returned.catch(onHookError);
	} catch (error) {
		onHookError(error);
	}
}

export function createDirectExecutionEngine(deps: ExecutionDeps, admission?: boolean) {
	const { commandMap, devMode, onCommand, onError } = deps;
	// Copy once so later mutation of a caller-owned array cannot desynchronize `recordAdmission`.
	const middleware = [...deps.middleware];
	const recordAdmission = admission ?? middleware.length > 0;
	const admissionCommands = new Map<string, AdmissionCommand>();
	for (const [name, cmd] of commandMap) {
		admissionCommands.set(name, snapshotAdmissionCommand(cmd));
	}
	const surface: CallableSurface = {
		metaTools: deps.metaTools ?? true,
		command: (name: string) => commandMap.get(name),
		shown: deps.isShown,
	};

	/** Report to `onError`. A failing `onError` has nowhere left to report, so it is ignored. */
	function reportError(error: unknown): void {
		runHook(
			() => onError?.(toError(error)),
			() => {}
		);
	}

	/**
	 * Execute a command with validation and middleware.
	 */
	async function executeCommand(
		commandName: string,
		input: unknown,
		callerContext: CommandContext = {}
	): Promise<CommandResult> {
		// A direct registry call's `allow` option covers every command the call runs, however it
		// is reached (afd-call, batch items, pipeline steps, grouped tools). Checked before the
		// lookup, as DirectClient does, so a refused name gives the same answer whether it exists.
		if (!isCommandAllowed(callerContext, commandName)) {
			return failure(commandNotAllowed(commandName));
		}

		// One context object flows through every middleware into the handler.
		// Read the non-enumerable stream marker from callerContext before spreading defaults,
		// so it never leaks into middleware or handlers.
		const skipOutputBudget = Boolean(
			(callerContext as unknown as Record<symbol, unknown>)[SKIP_OUTPUT_BUDGET]
		);
		const step = deps.idempotency;
		// An atomic batch's guard comes off here, so nothing middleware or the handler runs carries it.
		const { atomicGuard } = hostState(callerContext);
		const context = withContextDefaults(callerContext, deps.contextDefaults);
		if (atomicGuard) setHostStateInPlace(context, { atomicGuard: undefined });
		// This dispatch's id (spec/dispatch.md, "The dispatch id"): made here (or by the surface's
		// own check before this engine, such as an app call's grant), never taken from the caller,
		// and fixed on this context for every middleware and the handler (I3).
		setDispatchId(context, takeDispatchId(context));
		deps.relay?.transfer(callerContext, context);
		const key = resolveIdempotencyKey(callerContext);
		deliverIdempotencyKey(context, key);
		// A command hidden from the caller (MCP authorization, M6) is looked up as a name that
		// does not exist, before validation, middleware or the handler.
		const command = deps.hidden?.(commandName, callerContext)
			? undefined
			: commandMap.get(commandName);
		const activeContext = resolveContextState(context, deps.contextState)?.getActive();

		/** Whether this caller can call `name` here, decided once for the suggestion and recovery. */
		const can = (name: string) => canCall(surface, name, callerContext, activeContext);
		if (!command) {
			// A few close matches, never the whole list: in lazy mode that would load
			// every command name into the agent's context on a single typo. Never one the call's
			// `allow` option refuses, nor one the caller is not shown.
			const listed = [...commandMap.values()];
			const candidates = filterAllowed(
				filterByContext(deps.shown?.(listed, callerContext) ?? listed, activeContext),
				callerContext
			);
			return failure(
				notFoundError(
					commandName,
					candidates.map((candidate) => candidate.name),
					notFoundNext(can)
				)
			);
		}

		if (activeContext && !isAccessibleInContext(command, activeContext)) {
			return failure(notInContextError(commandName, activeContext, command.contexts, can));
		}
		// The key, between the context check and validation (spec/dispatch.md, "The idempotency
		// step"): a malformed one fails the call before any middleware or handler (K2).
		if (key.kind === 'invalid') return failure(invalidIdempotencyKeyError());
		// A task run carries no key for the step or the retry middleware (S11).
		const taskRun = hostState(callerContext).taskRun === true;
		const admissionSnapshot = admissionCommands.get(commandName) ?? command;
		const stepKey =
			step && key.kind === 'key' && admissionSnapshot.idempotency === 'keyed' && !taskRun
				? key.key
				: undefined;
		// The step acts only where it can tell this caller apart (S3).
		let principal: string | undefined;
		if (step && stepKey !== undefined) {
			const decided = step.principal(context);
			if (decided.kind === 'refused') return failure(decided.error);
			if (decided.kind === 'internal') return failure(step.internalError());
			principal = decided.principal;
		}
		// Validate input with enhanced error messages. Schema callbacks (.refine,
		// .superRefine, .transform, .preprocess) run here, so an exception they throw
		// becomes a VALIDATION_ERROR result instead of rejecting.
		let validation: EnhancedValidationResult<unknown>;
		try {
			// The MCP server validates a step of an afd-batch or afd-pipe approved up front itself,
			// to run it on the input the human was shown (#1414).
			validation =
				(await deps.validated?.(commandName, input, context)) ??
				validateInputEnhanced(command.inputSchema, input, deps.maxValidationIssues);
		} catch (error) {
			const err = toError(error);
			reportError(err);
			return failure({
				code: 'VALIDATION_ERROR',
				message: 'Input validation failed',
				suggestion: devMode
					? `Input validation threw: ${err.message}`
					: `Check the input against the input schema of '${commandName}' (afd-detail returns it) and retry`,
			});
		}
		if (!validation.success) {
			return failure({
				code: 'VALIDATION_ERROR',
				message: 'Input validation failed',
				suggestion: formatEnhancedValidationError(validation.errors, {
					expectedFields: validation.expectedFields,
					unexpectedFields: validation.unexpectedFields,
					missingFields: validation.missingFields,
					truncated: validation.truncated,
					limit: validation.limit,
				}),
				recovery: validationRecovery({
					errors: validation.errors,
					missingFields: validation.missingFields,
					unexpectedFields: validation.unexpectedFields,
				}),
				details: {
					errors: validation.errors,
					expectedFields: validation.expectedFields,
					unexpectedFields: validation.unexpectedFields,
					missingFields: validation.missingFields,
					...(validation.truncated
						? {
								truncated: true,
								limit: validation.limit,
								totalErrors: validation.totalErrors,
							}
						: {}),
				},
			});
		}

		const invalidField = applyContextFields(deps.contextFields ?? [], context, commandName, {
			devMode,
			onError: reportError,
		});
		if (invalidField) return invalidField;

		const invalidBudget = applyOutputBudget(command, context);
		if (invalidBudget) return invalidBudget;

		const effectiveBudget = context.outputBudget;
		if (effectiveBudget !== undefined) {
			Object.defineProperty(context, EFFECTIVE_OUTPUT_BUDGET, { value: effectiveBudget });
		}
		const data = validation.data;

		// The call as the step compares it: its declared context fields and validated input (S4).
		let stepCall: IdempotencyCall | undefined;
		if (step && stepKey !== undefined && principal !== undefined) {
			const prepared = await step.prepare({
				command: commandName,
				key: stepKey,
				fields: deps.contextFields?.map((field) => field.name) ?? [],
				input: data,
				context,
				defaultTimeoutMs: deps.defaultTimeoutMs,
			});
			if (prepared.kind === 'refused') return failure(prepared.error);
			stepCall = prepared.call;
		}

		// When the chain, and the deadline the server's outermost link enforces, start on the step's
		// clock: a reservation's lease counts from that deadline (S7).
		let chainStartedAt = 0;

		// Record the call's command snapshot only when external middleware is installed; without
		// it, nothing can inspect admission or chain records and dispatch checks the snapshot.
		if (recordAdmission) {
			beginAdmission(context, admissionSnapshot, key.kind === 'key' && !taskRun);
		}

		// Build middleware chain
		const runHandler = async (): Promise<CommandResult> => {
			// A declared approval policy holds without the approval middleware: a command whose
			// policy is not 'not-required' runs only when an approval step admitted this call. A
			// policy function is not evaluated here; declaring one needs an approval step. The same
			// holds for a policy given only in the middleware's `commands` list, once the middleware
			// recorded that it gates this call.
			// The admission must name this command and this validated input, and is taken here, so a
			// second dispatch on the same context (a retry inside the chain) needs a second admission.
			const admission = needsAdmission(context, admissionSnapshot)
				? takeAdmission(context, commandName, data)
				: 'admitted';
			if (admission !== 'admitted') {
				// 'mismatch': an approval step ran, but this dispatch is not the one it admitted (a
				// retry placed after it, or the input changed after it), so the operator fixes the order.
				return failure({
					code: 'APPROVAL_UNAVAILABLE',
					message: `${commandName} needs a person's approval, and this server cannot ask for it`,
					suggestion:
						admission === 'missing'
							? `Tell the user that ${commandName} needs their approval and this server has no approval step; do not retry. The operator adds the approval middleware (createApprovalMiddleware) or removes the command's approval policy.`
							: `Do not retry: this call is not the one approved. The operator moves middleware that retries or changes input before the approval middleware.`,
					retryable: false,
					// The operator fixes the approval setup.
					recovery: { kind: 'external' },
					details: { reason: admission === 'missing' ? 'no-approval-step' : 'admission-mismatch' },
				});
			}
			const relayMismatch = await deps.relay?.takeDispatch(context, commandName, data);
			if (relayMismatch) return failure(relayMismatch);
			// Clear private relay evidence before the handler runs so nested in-process calls never see it.
			deps.relay?.clear(context);
			const { clock } = context;
			const startTime = clock.now();
			// Whose atomic batch this is, now that middleware has named the caller (A13).
			const refusal = await atomicGuard?.(context, commandName);
			if (refusal) return failure(refusal);
			// The idempotency step sits here, between the admission check and the handler (S1).
			const rawResult = step
				? await step.run(stepCall, {
						context,
						commandName,
						startedAt: chainStartedAt,
						handler: () => command.handler(data, context),
						onReserved: () => deps.onReserved?.(context),
						reportError,
					})
				: await command.handler(data, context);
			// Post-handler output budget check (spec/output-budgets.md, B5 & B6): runs before
			// metadata stamping and before middleware or the journal see the result; skipped on
			// buffered executeStream (B7).
			const result =
				effectiveBudget !== undefined && !skipOutputBudget
					? checkOutputBudgetResult(command, effectiveBudget, rawResult)
					: rawResult;

			// Build a new result rather than mutating the handler's (possibly frozen) object.
			// Read the actor after the handler: middleware (auth) may have refined it.
			return {
				...result,
				metadata: {
					...result.metadata,
					executionTimeMs: Math.max(0, clock.now() - startTime),
					commandVersion: command.version,
					...(context.traceId ? { traceId: context.traceId } : {}),
					...(isActorKind(context.actor?.kind) ? { actorKind: context.actor.kind } : {}),
				},
			};
		};

		// Apply middleware in reverse order
		let next = runHandler;
		for (let i = middleware.length - 1; i >= 0; i--) {
			const mw = middleware[i];
			if (!mw) continue;
			const currentNext = next;
			// The journal and retry middlewares read command declarations only from a middleware
			// the engine invoked; skip marking continuations when no external middleware exists.
			if (recordAdmission) {
				markEngineNext(context, currentNext);
			}
			next = () => mw(commandName, data, context, currentNext);
		}

		let result: CommandResult;
		if (step) chainStartedAt = step.clock.now();
		try {
			// A call to a command declaring `secret` reads off every recording parent's tape, with or
			// without a journal in this chain (`spec/journal.md`).
			result = await (admissionSnapshot.secret === true ? offTape(context, next) : next());
		} catch (error) {
			reportError(error);
			// The raw message and stack only in devMode, to prevent information leakage.
			return executionFailure(error, devMode);
		}

		// Outside the try: a failing onCommand must not turn a completed command
		// (possibly a committed write) into COMMAND_EXECUTION_ERROR.
		runHook(() => onCommand?.(commandName, input, result), reportError);
		return result;
	}

	/**
	 * Execute multiple commands in a batch with partial success semantics.
	 *
	 * Delegates to the core `executeBatch()` with {@link executeCommand} as the
	 * callback, so every entry gets the same validation, middleware, context and
	 * error handling as a single call.
	 */
	function executeBatch(request: BatchRequest, context: CommandContext = {}): Promise<BatchResult> {
		// Each item runs under the key derived from the request's (spec/idempotency.md, K4).
		const keyed = requestIdempotencyContext(context);
		const start = batchStart();
		return import('./batch-runner.js').then(({ executeOrdinaryBatch }) =>
			executeOrdinaryBatch(
				request,
				executeCommand,
				keyed,
				{
					devMode,
					maxBatchSize: deps.maxBatchSize,
					maxBatchParallelism: deps.maxBatchParallelism,
				},
				start
			)
		);
	}

	/**
	 * Execute a pipeline of chained commands with variable resolution.
	 * `$input` resolves to `request.input`; `context` is passed to commands, never to references.
	 */
	async function executePipeline(
		request: PipelineRequest,
		context: CommandContext = {}
	): Promise<PipelineResult> {
		// The core runner resolves `$input` against the context it is given, so it only gets the
		// trace ID and signal. Request values (for example from `createContext`) must not be
		// readable, or copyable into step inputs, by the pipeline author.
		const runnerContext: CommandContext = {};
		if (context.traceId !== undefined) runnerContext.traceId = context.traceId;
		if (context.signal !== undefined) runnerContext.signal = context.signal;
		// The request's key, from which each step's is derived (spec/idempotency.md, K4).
		const keyed = requestIdempotencyContext(context);
		if (keyed.idempotencyKey !== undefined) {
			runnerContext.idempotencyKey = keyed.idempotencyKey;
			const marked = (keyed as Record<symbol, unknown>)[IDEMPOTENCY_KEY_SET_BY_ENGINE];
			if (marked !== undefined) {
				(runnerContext as Record<symbol, unknown>)[IDEMPOTENCY_KEY_SET_BY_ENGINE] = marked;
			}
		}
		const startTime = performance.now();
		const { executePipeline: executeCorePipeline } = await import('./pipeline-runner.js');
		return executeCorePipeline(
			request,
			(name, input, stepContext) => executeCommand(name, input, { ...context, ...stepContext }),
			runnerContext,
			startTime
		);
	}

	return { executeCommand, executeBatch, executePipeline };
}

// Loading a runner counts against the same deadline as executing its commands.
function batchStart() {
	return { startedAt: new Date().toISOString(), startTime: performance.now() };
}

export interface ServerExecutionDeps extends ExecutionDeps {
	/** Whether to record per-call admission/chain state for middleware (defaults to whether any middleware is installed). */
	admission?: boolean;
}

export function createExecutionEngine(deps: ServerExecutionDeps) {
	const base = createDirectExecutionEngine(deps, deps.admission);
	const { devMode } = deps;
	function executeBatch(request: BatchRequest, context: CommandContext = {}): Promise<BatchResult> {
		const keyed = requestIdempotencyContext(context);
		const start = batchStart();
		return import('./server-batch-runner.js').then(({ executeBatch }) =>
			executeBatch(
				request,
				base.executeCommand,
				keyed,
				{
					devMode: deps.devMode,
					...(deps.maxBatchSize !== undefined && { maxBatchSize: deps.maxBatchSize }),
					...(deps.maxBatchParallelism !== undefined && {
						maxBatchParallelism: deps.maxBatchParallelism,
					}),
				},
				start
			)
		);
	}

	/**
	 * Execute a command and stream its result.
	 *
	 * Delegates to the core `executeStream()` with the engine as the
	 * callback. This is not incremental streaming: the handler runs to
	 * completion first, then an array result is emitted as one data chunk per
	 * item, any other result as a single data chunk, followed by a complete
	 * chunk. `context.signal` cancels the stream with a `STREAM_ABORTED` error
	 * chunk.
	 */
	function executeStream(
		commandName: string,
		input: unknown,
		context: CommandContext = {}
	): AsyncGenerator<StreamChunk, void, unknown> {
		// B7: a streamed command's chunks are not checked by B5 in this version.
		// Non-enumerable symbol keeps `context` structurally equal to the caller's object.
		const streamContext: CommandContext = { ...context };
		Object.defineProperty(streamContext, SKIP_OUTPUT_BUDGET, { value: true });
		return run();

		async function* run() {
			const { executeStream } = await import('./stream-runner.js');
			yield* executeStream(commandName, input, base.executeCommand, streamContext, { devMode });
		}
	}

	return { ...base, executeBatch, executeStream };
}
