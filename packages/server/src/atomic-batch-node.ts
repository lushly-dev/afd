/**
 * @fileoverview Node-server outer wrappers for atomic batch execution (`spec/atomic-batch.md`).
 *
 * Imported only by Node server modules (`server.ts`, `http-handler.ts`), never by `/direct`.
 * Wraps the engine, the tool router, and the tools list from the outside so `/direct` and
 * browser hosts pay zero bundle bytes for atomic batches while Node servers support them by
 * default across the execution engine, `afd-batch`, and `POST /batch`.
 */

import type {
	BatchRequest,
	BatchResult,
	CommandContext,
	CommandError,
	CommandResult,
	ContextDefaults,
	ExecutorOptions,
} from '@lushly-dev/afd-core';
import {
	executeBatch as executeCoreBatch,
	invalidIdempotencyKeyError,
	isBatchRequest,
	withContextDefaults,
} from '@lushly-dev/afd-core';
import { commandNotAllowed } from '@lushly-dev/afd-core/internal/direct-allow';
import {
	requestIdempotencyContext,
	resolveIdempotencyKey,
} from '@lushly-dev/afd-core/internal/idempotency';
import { reserveAtomicBatch } from './atomic-batch-guard.js';
import { batchTool as atomicBatchTool } from './atomic-meta-tool.js';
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
import {
	type ConfirmationGate,
	confirmationChannel,
	type HumanRelayGate,
} from './confirmations.js';
import { applyContextFields } from './context-fields.js';
import { type ContextState, resolveContextState } from './context-scope.js';
import type { ExecutionDeps } from './execution.js';
import { hostState, withHostState } from './host-state.js';
import type { McpToolDefinition } from './meta-tools.js';
import { applyOutputBudget } from './output-budget.js';
import type { AnyZodCommandDefinition } from './schema.js';
import { knownOnly } from './scope-view.js';
import { checkTaskInput } from './task-input.js';
import type { ToolRouter } from './tool-router.js';

/** Module-private symbol carrying atomic-call state across the unmodified router. */
const ATOMIC_CALL = Symbol('afd.nodeAtomicBatch');

/** Binding marker placed on stripped options so up-front approval hashes distinguish atomic calls. */
const ATOMIC_BINDING_KEY = 'dev.afd/atomic';

interface AtomicCallState {
	readonly checkUndo?: NonNullable<ExecutorOptions['checkUndo']>;
}

type ContextWithAtomic = CommandContext & { [ATOMIC_CALL]?: AtomicCallState };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a raw batch request explicitly opted into `options.atomic: true`. */
export function isAtomicOptionRequested(value: unknown): boolean {
	return isRecord(value) && isRecord(value.options) && value.options.atomic === true;
}

/** Stamp A2 atomic summary fields onto a pre-execution failed `BatchResult`. */
export function stampAtomicFailureResult(result: BatchResult): BatchResult {
	return {
		...result,
		summary: {
			...result.summary,
			atomic: true,
			rolledBack: 0,
			notRolledBack: [],
		},
	};
}

/** Envelope check for Node HTTP `/batch`, accepting both ordinary and `atomic: true` requests. */
export function isAtomicOrOrdinaryBatchRequest(value: unknown): value is BatchRequest {
	if (isBatchRequest(value)) return true;
	if (!isRecord(value) || !isRecord(value.options) || value.options.atomic !== true) return false;
	return isBatchRequest({ ...value, options: { ...value.options, atomic: false } });
}

const swappedLists = new WeakMap<readonly McpToolDefinition[], readonly McpToolDefinition[]>();

/** Swap `afd-batch` in a Node server's tool list with the atomic-capable definition. */
export function swapAtomicBatchTool(
	tools: readonly McpToolDefinition[]
): readonly McpToolDefinition[] {
	const cached = swappedLists.get(tools);
	if (cached) return cached;
	const index = tools.findIndex((tool) => tool.name === 'afd-batch');
	if (index < 0) return tools;
	const next = tools.slice();
	next[index] = atomicBatchTool;
	swappedLists.set(tools, next);
	return next;
}

export interface AtomicEngineWrapOptions {
	readonly deps: ExecutionDeps;
	readonly checkExecutionScope?: (
		name: string,
		input: unknown,
		context: CommandContext
	) => CommandError | undefined;
}

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

function namedConfirmSet(value: unknown): ReadonlySet<string> | undefined {
	return Array.isArray(value)
		? new Set(value.filter((item): item is string => typeof item === 'string'))
		: undefined;
}

async function validateCommandForAtomic(
	deps: ExecutionDeps,
	surface: CallableSurface,
	reportError: (error: unknown) => void,
	checkExecutionScope: AtomicEngineWrapOptions['checkExecutionScope'],
	commandName: string,
	input: unknown,
	callerContext: CommandContext = {}
): Promise<CommandError | undefined> {
	if (!isCommandAllowed(callerContext, commandName)) {
		return commandNotAllowed(commandName);
	}
	const context = withContextDefaults(callerContext, deps.contextDefaults as ContextDefaults);
	const key = resolveIdempotencyKey(callerContext);
	const command = deps.hidden?.(commandName, callerContext)
		? undefined
		: deps.commandMap.get(commandName);
	const activeContext = resolveContextState(context, deps.contextState)?.getActive();
	const can = (name: string) => canCall(surface, name, callerContext, activeContext);

	if (!command) {
		const listed = [...deps.commandMap.values()];
		const candidates = filterAllowed(
			filterByContext(deps.shown?.(listed, callerContext) ?? listed, activeContext),
			callerContext
		);
		return notFoundError(
			commandName,
			candidates.map((candidate) => candidate.name),
			notFoundNext(can)
		);
	}

	if (activeContext && !isAccessibleInContext(command, activeContext)) {
		return notInContextError(commandName, activeContext, command.contexts, can);
	}
	if (key.kind === 'invalid') return invalidIdempotencyKeyError();

	const taskRun = hostState(callerContext).taskRun === true;
	const step = deps.idempotency;
	const stepKey =
		step && key.kind === 'key' && command.idempotency === 'keyed' && !taskRun ? key.key : undefined;
	if (step && stepKey !== undefined) {
		const decided = step.principal(context);
		if (decided.kind === 'refused') return decided.error;
		if (decided.kind === 'internal') return step.internalError();
	}

	// Validate against the command schema directly via checkTaskInput (without `validated`)
	// so preflight never consumes single-use prevalidated inputs reserved for forward execution.
	const checked = await checkTaskInput(
		{
			maxValidationIssues: deps.maxValidationIssues,
			devMode: deps.devMode,
			onError: deps.onError,
		},
		commandName,
		command,
		input,
		context
	);
	if (!checked.ok) {
		return checked.result.error;
	}

	const invalidField = applyContextFields(deps.contextFields ?? [], context, commandName, {
		devMode: deps.devMode,
		onError: reportError,
	});
	if (invalidField) return invalidField.error;

	const invalidBudget = applyOutputBudget(command, context);
	if (invalidBudget) return invalidBudget.error;

	return checkExecutionScope?.(commandName, checked.data, callerContext);
}

/**
 * Wrap a Node execution engine from the outside so `options.atomic: true` runs through core's
 * atomic executor with up-front validation and reverse-order undo rollback while ordinary batches
 * pass straight through.
 */
export function wrapEngineForAtomic<
	TEngine extends {
		executeCommand: (
			name: string,
			input: unknown,
			context?: CommandContext
		) => Promise<CommandResult>;
		executeBatch: (request: BatchRequest, context?: CommandContext) => Promise<BatchResult>;
	},
>(engine: TEngine, options: AtomicEngineWrapOptions): TEngine {
	const { deps, checkExecutionScope } = options;
	const surface: CallableSurface = {
		metaTools: deps.metaTools ?? true,
		command: (name: string) => deps.commandMap.get(name),
		shown: deps.isShown,
	};
	const reportError = (error: unknown) => {
		try {
			deps.onError?.(toError(error));
		} catch {
			// Ignore throwing onError hooks.
		}
	};

	const executeBatch = (
		request: BatchRequest,
		context: CommandContext = {}
	): Promise<BatchResult> => {
		const state = (context as ContextWithAtomic)[ATOMIC_CALL];
		const isAtomic = state !== undefined || request?.options?.atomic === true;
		if (!isAtomic) {
			return engine.executeBatch(request, context);
		}
		const reqOptions = isRecord(request?.options) ? request.options : {};
		const { [ATOMIC_BINDING_KEY]: _binding, ...cleanOptions } = reqOptions;
		const atomicRequest: BatchRequest = {
			...request,
			options: { ...cleanOptions, atomic: true },
		};
		const { [ATOMIC_CALL]: _strippedState, ...cleanContext } = context as ContextWithAtomic;
		const keyed = requestIdempotencyContext(cleanContext);
		const step = deps.idempotency;
		return executeCoreBatch(atomicRequest, engine.executeCommand, keyed, {
			devMode: deps.devMode,
			...(deps.maxBatchSize !== undefined && { maxBatchSize: deps.maxBatchSize }),
			...(deps.maxBatchParallelism !== undefined && {
				maxBatchParallelism: deps.maxBatchParallelism,
			}),
			validateCommand: (name, input, callerContext) =>
				validateCommandForAtomic(
					deps,
					surface,
					reportError,
					checkExecutionScope,
					name,
					input,
					callerContext
				),
			...(step && {
				reserveBatch: (batchContext: CommandContext, timeoutMs: number | undefined) =>
					reserveAtomicBatch(
						step,
						batchContext,
						withContextDefaults(batchContext, deps.contextDefaults as ContextDefaults),
						timeoutMs,
						reportError
					),
			}),
			isReadOnly: (name: string) => deps.commandMap.get(name)?.mutation === false,
			idempotencyOf: (name: string) => deps.commandMap.get(name)?.idempotency,
			prepareUndoContext: (callerContext: CommandContext) => {
				const {
					approval: _approval,
					[ATOMIC_CALL]: _undoState,
					...rest
				} = callerContext as ContextWithAtomic;
				const stripped = withHostState(rest, {
					upFrontApproval: undefined,
					taskRun: undefined,
					beforeTaskHandler: undefined,
					taskInputSnapshot: undefined,
				});
				deps.relay?.clear(stripped);
				return stripped;
			},
			...((checkExecutionScope || state?.checkUndo) && {
				checkUndo: async (undoName, undoArgs, undoContext) => {
					const scopeErr = checkExecutionScope?.(undoName, undoArgs, undoContext);
					if (scopeErr) return scopeErr;
					return state?.checkUndo?.(undoName, undoArgs, undoContext);
				},
			}),
		});
	};

	return { ...engine, executeBatch };
}

export interface AtomicRouterWrapDeps {
	readonly commands: AnyZodCommandDefinition[];
	readonly confirmations?: ConfirmationGate;
	readonly humanRelay?: HumanRelayGate;
	readonly contextState?: ContextState;
}

/**
 * Wrap a Node `ToolRouter` from the outside so `afd-batch` with `options.atomic: true` passes
 * through the unmodified router (reusing schema/limit checks, confirmations, up-front approvals,
 * humanRelay, scope checks, and idempotency checks) and activates atomic execution in the wrapped
 * engine with confirmation/host-verified undo enforcement.
 */
export function wrapRouterForAtomic(router: ToolRouter, deps: AtomicRouterWrapDeps): ToolRouter {
	const commandsByName = new Map(deps.commands.map((cmd) => [cmd.name, cmd]));

	const buildCheckUndo = (
		callContext: CommandContext,
		confirmArg: unknown
	): NonNullable<ExecutorOptions['checkUndo']> | undefined => {
		const gate = deps.confirmations;
		if ((!gate || gate.mode === 'off') && !deps.humanRelay) return undefined;
		const channel = confirmationChannel(callContext);
		const acknowledged = channel?.acknowledged
			? 'all'
			: (channel?.acknowledgement?.names ?? namedConfirmSet(confirmArg));
		const visible = new Set(knownOnly(deps.commands, callContext).map((cmd) => cmd.name));
		return async (undoName, undoInput) => {
			if (!visible.has(undoName)) return undefined;
			const undoCmd = commandsByName.get(undoName);
			if (!undoCmd) return undefined;
			const hv = deps.humanRelay?.refuseSteps([{ command: undoName, input: undoInput }]);
			if (hv) return hv;
			if (gate && gate.mode !== 'off' && undoCmd.confirmPrompt) {
				if (gate.mode === 'require-human') {
					return {
						code: 'CONFIRMATION_REQUIRED',
						message: `Undo '${undoName}' requires human confirmation`,
						suggestion: `Confirm and run '${undoName}' manually`,
						retryable: false,
					};
				}
				if (
					acknowledged !== 'all' &&
					!(acknowledged instanceof Set && acknowledged.has(undoName))
				) {
					return {
						code: 'CONFIRMATION_REQUIRED',
						message: `Undo '${undoName}' requires confirmation: ${undoCmd.confirmPrompt}`,
						suggestion: `Include '${undoName}' in confirm or run it manually`,
						retryable: false,
					};
				}
			}
			return undefined;
		};
	};

	const prepare = (
		toolName: string,
		args: unknown,
		callContext: CommandContext = {}
	): { args: unknown; context: CommandContext } => {
		if (toolName !== 'afd-batch' || !isRecord(args) || !isRecord(args.options)) {
			return { args, context: callContext };
		}
		if (args.options.atomic === true) {
			const { atomic: _atomic, ...restOptions } = args.options;
			const strippedArgs = {
				...args,
				options: { ...restOptions, [ATOMIC_BINDING_KEY]: true },
			};
			const checkUndo = buildCheckUndo(callContext, args.confirm);
			const wrappedContext: ContextWithAtomic = {
				...callContext,
				[ATOMIC_CALL]: { checkUndo },
			};
			return { args: strippedArgs, context: wrappedContext };
		}
		if (Object.hasOwn(args.options, ATOMIC_BINDING_KEY)) {
			const { [ATOMIC_BINDING_KEY]: _spoofed, ...restOptions } = args.options;
			return { args: { ...args, options: restOptions }, context: callContext };
		}
		return { args, context: callContext };
	};

	const stampRouteOutcome = (
		outcome: Awaited<ReturnType<ToolRouter['route']>>,
		atomicRequested: boolean
	): Awaited<ReturnType<ToolRouter['route']>> => {
		if (!atomicRequested || outcome.kind !== 'value') return outcome;
		const payload = outcome.value;
		if (
			isRecord(payload) &&
			payload.success === false &&
			Array.isArray(payload.results) &&
			isRecord(payload.summary) &&
			payload.summary.atomic !== true
		) {
			return {
				...outcome,
				value: stampAtomicFailureResult(payload as unknown as BatchResult),
			};
		}
		return outcome;
	};

	const stampToolResult = (
		result: Awaited<ReturnType<ToolRouter>>,
		atomicRequested: boolean
	): Awaited<ReturnType<ToolRouter>> => {
		if (!atomicRequested || !isRecord(result)) return result;
		const structured = result.structuredContent;
		if (
			isRecord(structured) &&
			structured.success === false &&
			Array.isArray(structured.results) &&
			isRecord(structured.summary) &&
			structured.summary.atomic !== true
		) {
			const stamped = stampAtomicFailureResult(structured as unknown as BatchResult);
			return {
				...result,
				content: [{ type: 'text', text: JSON.stringify(stamped, null, 2) }],
				structuredContent: stamped as unknown as Record<string, unknown>,
			};
		}
		return result;
	};

	const route: ToolRouter['route'] = async (toolName, args, callContext = {}, run) => {
		const atomicRequested = toolName === 'afd-batch' && isAtomicOptionRequested(args);
		const next = prepare(toolName, args, callContext);
		return stampRouteOutcome(
			await router.route(toolName, next.args, next.context, run),
			atomicRequested
		);
	};

	const wrapped = async (toolName: string, args: unknown, callContext?: CommandContext) => {
		const atomicRequested = toolName === 'afd-batch' && isAtomicOptionRequested(args);
		const next = prepare(toolName, args, callContext);
		return stampToolResult(await router(toolName, next.args, next.context), atomicRequested);
	};

	return Object.assign(wrapped, { route });
}
