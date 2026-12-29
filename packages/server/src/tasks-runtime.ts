/**
 * @fileoverview MCP Tasks runtime: creation, background execution, cancellation, deadlines and
 * `tasks/get`, `tasks/update`, `tasks/cancel` handlers (`spec/tasks.md`;
 * SEP-2663).
 */

import { randomBytes } from 'node:crypto';
import type {
	Actor,
	Clock,
	CommandContext,
	CommandError,
	CommandResult,
} from '@lushly-dev/afd-core';
import { ErrorCodes, failure, systemClock, truncateName } from '@lushly-dev/afd-core';
import { MAX_TIMER_MS } from '@lushly-dev/afd-core/internal/timer';
import {
	CLIENT_CAPABILITIES_META_KEY,
	type McpRequestContext,
	ProtocolError,
	ProtocolErrorCode,
	type Server,
	type ServerContext,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { canonicalJson, canonicalOrUndefined } from './approval-crypto.js';
import {
	type ApprovalAnswers,
	approvalRelay,
	bindApprovalRelay,
	withoutApprovalRelay,
} from './approval-relay.js';
import { type ApproverCall, type ApproverPredicate, approverCall } from './approver.js';
import { confirmationBinding } from './confirmation-gate.js';
import {
	type ConfirmationMode,
	confirmationChannel,
	type HumanRelayGate,
} from './confirmations.js';
import type { ContextField } from './context-fields.js';
import { resolveContextState } from './context-scope.js';
import { type HostState, setHostStateInPlace, withHostState } from './host-state.js';
import type { HumanRelay } from './human-relay.js';
import { JsonRpcError } from './json-rpc.js';
import { OUTPUT_BUDGET_ASK } from './output-budget.js';
import { type PrincipalCredentials, principalBinding } from './principal-binding.js';
import {
	attachRelayDispatchAdmission,
	attachRelayEvidence,
	attachRelayValidatedInput,
} from './relay-evidence.js';
import type { AnyZodCommandDefinition } from './schema.js';
import { type ScopeView, scopeViewOf } from './scope-view.js';
import type { TaskDispatch, TaskDispatchMeta } from './task-dispatch.js';
import type { InputCheck } from './task-input.js';
import {
	DEFAULT_TASK_FORM_TIMEOUT_MS,
	finishedTaskTtlFor,
	InMemoryAnyTaskStore,
	isTaskExpired,
	isTerminalTaskStatus,
	type ResolvedTaskOptions,
	resolveTaskOptions,
	TASKS_EXTENSION_ID,
	type TaskCall,
	type TaskChange,
	type TaskInputRequest,
	type TaskOptions,
	type TaskRecord,
	type TaskRpcError,
	type TaskStatus,
	type TaskStore,
	TaskStoreError,
	type TaskStoreFor,
	taskOwnerMatches,
	taskTtlFor,
} from './tasks.js';
import {
	allowsRequestElicitationMode,
	confirmDeclinedError,
	confirmInputNotCanonicalError,
	confirmRequiredError,
	confirmUnansweredError,
	hasApprovalTokenInResult,
	missingElicitationCapability,
	type PreparedRelayApproval,
	stripApprovalTokenFromResult,
	taskCreationUnconfirmedScope,
	validateTaskInputResponse,
} from './tasks-input-gate.js';
import {
	type RunningTask,
	type StopReason,
	type StopStage,
	TaskInputRunner,
	type TaskJob,
	type TaskOutcome,
	type TaskRelayJob,
} from './tasks-input-runner.js';
import { resultContent, type ToolCallResult } from './tool-router.js';
import { cloneVerifiedCredentials, unbrandVerifiedCredentials } from './verified-credentials.js';

// ═══════════════════════════════════════════════════════════════════════════════
// WIRE TYPES & SIGNAL
// ═══════════════════════════════════════════════════════════════════════════════

/** Wire representation of a `tools/call` response that started a task (SEP-2663). */
export interface WireCreateTaskResult {
	resultType: 'task';
	taskId: string;
	status: 'working';
	statusMessage?: string;
	createdAt: string;
	lastUpdatedAt: string;
	ttlMs: number;
	pollIntervalMs: number;
}

/** Wire representation of a `tasks/get` result (SEP-2663; SDK adds `resultType: 'complete'`). */
export interface WireDetailedTask {
	taskId: string;
	status: TaskStatus;
	statusMessage?: string;
	createdAt: string;
	lastUpdatedAt: string;
	ttlMs: number;
	pollIntervalMs: number;
	inputRequests?: Record<string, TaskInputRequest>;
	result?: ToolCallResult;
	error?: TaskRpcError;
}

/**
 * Thrown by the task dispatch inside `tools/call` so the patched `Server._wrapHandler` returns a
 * `CreateTaskResult` without running the SDK's `CallToolResultSchema` check over it.
 */
export class CreateTaskSignal {
	constructor(readonly result: WireCreateTaskResult) {}
}

/**
 * Patch `server._wrapHandler` so a {@link CreateTaskSignal} thrown from `tools/call` returns its
 * `CreateTaskResult` straight to `Protocol._onrequest` (preserving request validation, input
 * required handling and response encoding).
 */
export function patchToolsCallForTasks(server: Server): void {
	const sdk = server as unknown as {
		_wrapHandler?: (
			method: string,
			handler: (request: unknown, ctx: unknown) => Promise<unknown>
		) => (request: unknown, extra: unknown) => Promise<unknown>;
	};
	if (typeof sdk._wrapHandler !== 'function') {
		throw new Error(
			'@modelcontextprotocol/server Server._wrapHandler is missing; MCP Tasks dispatch requires it (#1744)'
		);
	}
	const originalWrap = sdk._wrapHandler.bind(server);
	sdk._wrapHandler = (method, handler) => {
		if (method !== 'tools/call') return originalWrap(method, handler);
		const wrapped = originalWrap(method, handler);
		return async (request, extra) => {
			try {
				return await wrapped(request, extra);
			} catch (error) {
				if (error instanceof CreateTaskSignal) return error.result;
				throw error;
			}
		};
	};
}

// ═══════════════════════════════════════════════════════════════════════════════
// IDS & WIRE HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const TASK_ID_LENGTH = 26;
const TASK_ID_RE = /^[a-z2-7]{26}$/;
const utf8 = new TextEncoder();

/** Generate a 128-bit cryptographic random task id in unpadded lowercase RFC 4648 base32. */
export function newTaskId(): string {
	const bytes = randomBytes(16);
	let id = '';
	let buffer = 0;
	let bits = 0;
	for (const byte of bytes) {
		buffer = (buffer << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			id += BASE32[(buffer >>> bits) & 31];
		}
	}
	if (bits > 0) {
		id += BASE32[(buffer << (5 - bits)) & 31];
	}
	return id;
}

/** Whether `id` could be a task id issued by this server. */
export function isTaskId(id: string): boolean {
	return id.length === TASK_ID_LENGTH && TASK_ID_RE.test(id);
}

function isoTimestamp(ms: number): string {
	return new Date(ms).toISOString();
}

function wireCreateTask(record: TaskRecord): WireCreateTaskResult {
	return {
		resultType: 'task',
		taskId: record.id,
		status: 'working',
		...(record.statusMessage !== undefined && { statusMessage: record.statusMessage }),
		createdAt: isoTimestamp(record.createdAt),
		lastUpdatedAt: isoTimestamp(record.lastUpdatedAt),
		ttlMs: record.ttlMs,
		pollIntervalMs: record.pollIntervalMs,
	};
}

function wireDetailedTask(record: TaskRecord): WireDetailedTask {
	const base: WireDetailedTask = {
		taskId: record.id,
		status: record.status,
		...(record.statusMessage !== undefined && { statusMessage: record.statusMessage }),
		createdAt: isoTimestamp(record.createdAt),
		lastUpdatedAt: isoTimestamp(record.lastUpdatedAt),
		ttlMs: record.ttlMs,
		pollIntervalMs: record.pollIntervalMs,
	};
	if (record.status === 'input_required' && record.pendingInput) {
		base.inputRequests = { [record.pendingInput.key]: record.pendingInput.request };
	} else if (record.status === 'completed') {
		base.result = record.result ?? { content: [], isError: false };
	} else if (record.status === 'failed') {
		base.error = record.error ?? internalErrorObject();
	}
	return base;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Whether `ctx` is an MCP 2026-07-28 request whose envelope client capabilities declare the Tasks
 * extension. A 2025-era request never does.
 */
export function requestDeclaresTasks(era: McpRequestContext['era'], ctx: ServerContext): boolean {
	if (era !== 'modern') return false;
	const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
	const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY];
	if (!isRecord(capabilities)) return false;
	const extensions = capabilities.extensions;
	if (!isRecord(extensions)) return false;
	return isRecord(extensions[TASKS_EXTENSION_ID]);
}

function missingTasksCapability(): ProtocolError {
	return new ProtocolError(
		ProtocolErrorCode.MissingRequiredClientCapability,
		`Client does not declare required capability: ${TASKS_EXTENSION_ID}`,
		{
			requiredCapabilities: {
				extensions: { [TASKS_EXTENSION_ID]: {} },
			},
		}
	);
}

/**
 * A request-local copy of the actor: its declared fields (`kind`, `id`, `label`, `onBehalfOf`) and
 * every other enumerable field a host put on it (a workspace id, say), each read exactly once. A
 * spread alone would drop a field a class exposes through a getter, and so change the principal
 * binding the copy is made for (#3011). Declared fields left undefined are left out.
 */
function snapshotActor(actor: Actor): Actor {
	// One destructuring: each field, a getter's included, is read once, and the rest are kept.
	const { kind, id, label, onBehalfOf, ...extra } = actor as Actor & Record<string, unknown>;
	return {
		...extra,
		kind,
		...(id !== undefined ? { id } : {}),
		...(label !== undefined ? { label } : {}),
		...(onBehalfOf !== undefined ? { onBehalfOf } : {}),
	} as Actor;
}

function taskNotFound(): ProtocolError {
	return new ProtocolError(ProtocolErrorCode.InvalidParams, 'Task not found');
}

function taskInputDisabledError(): ProtocolError {
	return new ProtocolError(
		ProtocolErrorCode.InvalidRequest,
		'This server process does not accept task input responses (tasks 1.0)',
		{
			code: ErrorCodes.UNSUPPORTED_OPTION,
			suggestion:
				'The answer was not recorded and the question remains outstanding. Route tasks/update to a server process configured for tasks 1.1, or enable TaskOptions.allowInput consistently across every process sharing this TaskStore.',
			retryable: false,
		}
	);
}

function internalRpcError(): ProtocolError {
	return new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error');
}

function internalErrorObject(): TaskRpcError {
	return { code: -32603, message: 'Internal error' };
}

function taskLimitError(): CommandError {
	return {
		code: ErrorCodes.RATE_LIMITED,
		message: 'The task could not start: a task limit was reached, so nothing ran',
		suggestion: 'Wait for one of your tasks to finish or expire, then call again.',
		retryable: true,
		recovery: { kind: 'retry' },
	};
}

function compositeTaskError(tool: 'afd-batch' | 'afd-pipe', commandName: string): CommandError {
	return {
		code: tool === 'afd-batch' ? 'INVALID_BATCH_REQUEST' : 'INVALID_PIPELINE_REQUEST',
		message: `Command '${truncateName(commandName)}' requires MCP Tasks and cannot run inside ${tool}`,
		suggestion: `Call '${truncateName(commandName)}' directly or through afd-call on an MCP 2026-07-28 client declaring ${TASKS_EXTENSION_ID}`,
		retryable: false,
	};
}

function unidentifiedCallersError(command: string): CommandError {
	return {
		code: ErrorCodes.UNAUTHORIZED,
		message: `Command '${truncateName(command)}' runs only as a task, and this server cannot tell its callers apart, so it starts no task`,
		suggestion:
			"Nothing ran. The server's operator must configure authorization, or declare that the server's context hook identifies every caller; calling again will not help until then.",
		retryable: false,
		recovery: { kind: 'external' },
	};
}

// ═══════════════════════════════════════════════════════════════════════════════
// RUNNER STATE & DEADLINE HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

function createRunningTask(): RunningTask {
	const controller = new AbortController();
	const inputListeners = new Set<() => void>();
	const running: RunningTask = {
		controller,
		reason: undefined,
		stop(reason: StopReason) {
			if (running.reason === undefined) {
				running.reason = reason;
			}
			if (!controller.signal.aborted) {
				controller.abort();
			}
			for (const listener of inputListeners) listener();
		},
		notifyInput() {
			for (const listener of inputListeners) listener();
		},
		onInput(listener) {
			inputListeners.add(listener);
			return () => {
				inputListeners.delete(listener);
			};
		},
	};
	return running;
}

/** What deadline is due at `nowMs`: token expiry first, then TTL, then optional run budget. */
export function dueTaskStop(
	tokenDeadlineMs: number | undefined,
	ttlDeadlineMs: number,
	nowMs: number,
	runDeadlineMs?: number
): StopReason | undefined {
	if (tokenDeadlineMs !== undefined && nowMs >= tokenDeadlineMs) return 'token-expired';
	if (nowMs >= ttlDeadlineMs) return 'ttl-ended';
	if (runDeadlineMs !== undefined && nowMs >= runDeadlineMs) return 'run-timeout';
	return undefined;
}

/** Build `TIMEOUT` for a task whose run budget elapsed, retryable unless a mutation may have run. */
export function taskRunTimeoutError(stage: StopStage, mutation: boolean): CommandError {
	if (stage === 'not-started') {
		return {
			code: ErrorCodes.TIMEOUT,
			message: 'The task did not start before its run budget elapsed',
			suggestion:
				'Nothing ran. Increase the task run budget or simplify the request and start it again.',
			retryable: true,
			recovery: { kind: 'retry' },
		};
	}
	return {
		code: ErrorCodes.TIMEOUT,
		message: 'The task stopped because its run budget elapsed',
		suggestion: mutation
			? 'The command may have made part of its change before it stopped: check its effect before starting it again.'
			: 'Simplify or narrow the request, or increase the task run budget, and start it again.',
		retryable: !mutation,
		recovery: { kind: 'external' },
	};
}

/** Build `TASK_TOKEN_EXPIRED`, retryable unless a mutation may have started. */
export function tokenExpiredError(stage: StopStage, mutation: boolean): CommandError {
	let message: string;
	let suggestion: string;
	if (stage === 'not-started') {
		message = 'The task did not start: the access token that started it had expired';
		suggestion = 'Nothing ran. Obtain a new access token and start the task again.';
	} else if (stage === 'running') {
		message = 'The task stopped because the access token that started it expired';
		suggestion = mutation
			? 'The command may have made part of its change before it stopped: check its effect, then start it again with a new access token if it is still needed.'
			: 'Obtain a new access token and start the task again.';
	} else {
		message =
			'The task finished after the access token that started it expired, so its result is not delivered';
		suggestion = mutation
			? 'The command ran to the end and made its change: check its effect before starting it again with a new access token.'
			: 'Obtain a new access token and start the task again.';
	}
	return {
		code: ErrorCodes.TASK_TOKEN_EXPIRED,
		message,
		suggestion,
		retryable: stage === 'not-started' || !mutation,
		recovery: { kind: 'external' },
	};
}

function completionChange(
	result: CommandResult,
	maxResultBytes: number,
	at: number,
	ttlMs: number,
	approvalRefusal = false
): TaskChange {
	// A result JSON cannot hold (a BigInt, a cycle) throws in resultContent too: the task fails
	// with an internal error instead of staying `working`.
	let toolResult: ReturnType<typeof resultContent>;
	let serialized: string;
	try {
		toolResult = resultContent(result, !result.success);
		serialized = JSON.stringify(toolResult);
	} catch {
		return { kind: 'failed', error: internalErrorObject(), at, ttlMs };
	}
	const size = utf8.encode(serialized).byteLength;
	if (size <= maxResultBytes) {
		return {
			kind: 'completed',
			result: toolResult,
			at,
			ttlMs,
			...(approvalRefusal && { approvalRefusal: true }),
		};
	}
	const tooLarge: CommandError = {
		code: ErrorCodes.INTERNAL_ERROR,
		message: 'The command ran, but its result is larger than this server keeps for a task',
		suggestion:
			'The command ran: check its effect before running it again. For a read, ask for less (narrow the request or set an output budget).',
		details: { limitBytes: maxResultBytes, actualBytes: size },
		retryable: false,
	};
	return { kind: 'completed', result: resultContent(failure(tooLarge), true), at, ttlMs };
}

/** Copy string-keyed properties and only the safe symbols (`scopeView`, `contextState`, `approver`). */
function cloneTaskContext(
	context: CommandContext,
	signal: AbortSignal,
	reportProgress: (message: string) => void,
	approver?: ApproverCall
): CommandContext {
	const copy: Record<string, unknown> = {};
	for (const key of Object.keys(context)) {
		copy[key] = (context as Record<string, unknown>)[key];
	}
	// MCP Tasks are bounded by their own run budget (default 1 h), TTL and cancellation signal
	// rather than the inline server defaultTimeoutMs; keep an explicit per-request timeout if set.
	if (copy.timeout === undefined) {
		copy.timeout = 0;
	}
	copy.signal = signal;
	copy.reportProgress = reportProgress;
	const taskContext = copy as CommandContext;
	if (Object.hasOwn(context, OUTPUT_BUDGET_ASK)) {
		(taskContext as Record<symbol, unknown>)[OUTPUT_BUDGET_ASK] = (
			context as Record<symbol, unknown>
		)[OUTPUT_BUDGET_ASK];
	}
	// The idempotency step never acts on a task run, and the retry middleware counts it as carrying
	// no key (spec/idempotency.md, S11).
	const patch: {
		taskRun: true;
		scopeView?: ScopeView;
		contextState?: ReturnType<typeof resolveContextState>;
		approver?: ApproverCall;
	} = { taskRun: true };
	const view = scopeViewOf(context);
	if (view) {
		// Routing decides the view first today; this keeps a future route from asking after the answer.
		view.settle();
		patch.scopeView = view;
	}
	const state = resolveContextState(context, undefined);
	if (state !== undefined) patch.contextState = state;
	if (approver) patch.approver = approver;
	setHostStateInPlace(taskContext, patch as Partial<HostState>);
	return taskContext;
}

const taskIdParamsSchema = z.object({ taskId: z.string() });
const updateTaskParamsSchema = z.object({
	taskId: z.string(),
	inputResponses: z.record(z.string(), z.unknown()).optional(),
});

// ═══════════════════════════════════════════════════════════════════════════════
// TASK RUNTIME
// ═══════════════════════════════════════════════════════════════════════════════

export interface TaskRuntimeDeps<
	TCommand extends AnyZodCommandDefinition = AnyZodCommandDefinition,
> {
	commands: readonly TCommand[];
	executeCommand: (
		name: string,
		input: unknown,
		context?: CommandContext
	) => Promise<CommandResult>;
	/**
	 * Validate a call's input as its inline call is, once, before a task is recorded; the task
	 * runs on that validated value.
	 */
	validateCommand: (
		name: string,
		command: AnyZodCommandDefinition,
		input: unknown,
		context: CommandContext
	) => Promise<InputCheck>;
	store?: TaskStoreFor<TCommand>;
	options?: TaskOptions;
	clock?: Clock;
	hasAuth: boolean;
	hasContextHook: boolean;
	actor?: Actor;
	confirmations?: ConfirmationMode;
	humanRelay?: HumanRelay;
	humanRelayGate?: HumanRelayGate;
	approver?: ApproverPredicate;
	contextFields?: readonly ContextField[];
	listedApprovalCommands?: ReadonlySet<string>;
	devMode?: boolean;
	onError?: (error: Error) => void;
}

export interface InstallTaskHandlersOptions {
	era: McpRequestContext['era'];
	isHttp: boolean;
	requestValues?: () => Promise<Record<string, unknown>>;
	requestView?: () => ScopeView | undefined;
	internalError: (error: unknown) => ProtocolError;
}

export class TaskRuntime<TCommand extends AnyZodCommandDefinition = AnyZodCommandDefinition> {
	/** The store, but for `create`, which {@link TaskRuntime.recordTask} calls with its commands' type. */
	readonly store: Omit<TaskStore, 'create'>;
	/** Record the call to `record.command`, given as the definition registered under that name. */
	private readonly recordTask: (
		record: TaskRecord,
		call: Omit<TaskCall, 'command'>
	) => Promise<void>;
	readonly options: ResolvedTaskOptions;
	readonly servesTasks: boolean;
	private readonly clock: Clock;
	private readonly hasAuth: boolean;
	private readonly hasContextHook: boolean;
	private readonly actor: Actor | undefined;
	private readonly confirmations: ConfirmationMode;
	private readonly approver: ApproverPredicate | undefined;
	private readonly commandNames: ReadonlySet<string>;
	private readonly humanRelayGate: HumanRelayGate | undefined;
	private readonly listedApprovalCommands: ReadonlySet<string>;
	private readonly executeCommand: TaskRuntimeDeps['executeCommand'];
	private readonly validateCommand: TaskRuntimeDeps['validateCommand'];
	private readonly inputRunner: TaskInputRunner;
	private readonly running = new Map<string, RunningTask>();

	constructor(deps: TaskRuntimeDeps<TCommand>) {
		const store: TaskStoreFor<TCommand> = deps.store ?? new InMemoryAnyTaskStore();
		const commands = new Map(deps.commands.map((cmd) => [cmd.name, cmd]));
		this.store = store;
		// A dispatch is bound to a request's context, which carries no command type, so the store gets
		// the definition from here. The router resolves names among the same commands.
		this.recordTask = async (record, call) => {
			const command = commands.get(record.command);
			if (!command) throw new Error('The task names no registered command');
			await store.create(record, { ...call, command });
		};
		this.options = resolveTaskOptions(deps.options, deps.store);
		this.clock = deps.clock ?? systemClock;
		this.hasAuth = deps.hasAuth;
		this.hasContextHook = deps.hasContextHook;
		this.actor = deps.actor;
		this.confirmations = deps.confirmations ?? 'off';
		this.approver = deps.approver;
		this.commandNames = new Set(deps.commands.map((cmd) => cmd.name));
		this.humanRelayGate = deps.humanRelayGate;
		this.listedApprovalCommands = deps.listedApprovalCommands ?? new Set<string>();
		this.executeCommand = deps.executeCommand;
		this.validateCommand = deps.validateCommand;
		this.inputRunner = new TaskInputRunner({
			store: this.store,
			options: this.options,
			clock: this.clock,
			humanRelay: deps.humanRelay,
			humanRelayGate: deps.humanRelayGate,
			contextFields: deps.contextFields,
			devMode: deps.devMode === true,
			onError: deps.onError,
			dueTaskStop,
		});
		this.servesTasks = deps.commands.some(
			(cmd) => cmd.task === 'optional' || cmd.task === 'required'
		);
	}

	private isGatedTaskCommand(command: AnyZodCommandDefinition): boolean {
		return (
			command.confirmationMode === 'host-verified' ||
			(this.confirmations !== 'off' && command.confirmPrompt !== undefined) ||
			(command.approval !== undefined && command.approval !== 'not-required') ||
			this.listedApprovalCommands.has(command.name)
		);
	}

	private get hookIdentifiesCallers(): boolean {
		return this.options.callersIdentifiedByHook && this.hasContextHook;
	}

	/** Whether HTTP configuration identifies callers well enough to serve MCP Tasks. */
	get identifiesHttpCallers(): boolean {
		return this.hasAuth || this.hookIdentifiesCallers;
	}

	/** Whether this server declares the Tasks extension on this transport (`isHttp`). */
	declaresTasksTo(isHttp: boolean): boolean {
		return this.servesTasks && (!isHttp || this.identifiesHttpCallers);
	}

	/** Whether a task may be created for a request on this transport with `credentials`. */
	identifiesCaller(isHttp: boolean, credentials: unknown): boolean {
		return !isHttp || (this.hasAuth && credentials !== undefined) || this.hookIdentifiesCallers;
	}

	/** Build the {@link TaskDispatch} for one modern/stdio `tools/call`. */
	dispatchFor(
		era: McpRequestContext['era'],
		isHttp: boolean,
		ctx: ServerContext,
		credentials: unknown
	): TaskDispatch {
		return {
			dispatch: async (command, input, context, meta) => {
				if (command.task !== 'optional' && command.task !== 'required') return undefined;
				if (!this.identifiesCaller(isHttp, credentials)) {
					if (command.task === 'required') {
						return resultContent(failure(unidentifiedCallersError(command.name)), true);
					}
					return undefined;
				}
				if (!requestDeclaresTasks(era, ctx)) {
					if (command.task === 'required') throw missingTasksCapability();
					return undefined;
				}
				return this.startTask(command, input, context, meta);
			},
			refuseComposite: compositeTaskError,
		};
	}

	/** Build the {@link TaskDispatch} for the 2025-era `/message` HTTP lane. */
	legacyHttpDispatchFor(credentials: unknown): TaskDispatch {
		return {
			dispatch: async (command) => {
				if (command.task !== 'required') return undefined;
				if (!this.identifiesCaller(true, credentials)) {
					return resultContent(failure(unidentifiedCallersError(command.name)), true);
				}
				throw new JsonRpcError(
					ProtocolErrorCode.MissingRequiredClientCapability,
					`Client does not declare required capability: ${TASKS_EXTENSION_ID}`,
					`Call '${truncateName(command.name)}' over MCP 2026-07-28 declaring the ${TASKS_EXTENSION_ID} extension`,
					{ requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } }
				);
			},
			refuseComposite: compositeTaskError,
		};
	}

	/** Abort all locally running tasks without overwriting shared store state (server stop/dispose). */
	dispose(): void {
		for (const running of this.running.values()) {
			running.stop('lost');
		}
		this.running.clear();
	}

	/** Install `tasks/get`, `tasks/update` and `tasks/cancel` handlers on `server`. */
	installHandlers(server: Server, opts: InstallTaskHandlersOptions): void {
		if (!this.declaresTasksTo(opts.isHttp)) return;

		const throwInsufficientScope = (view: ScopeView, forbidden: readonly string[]): never => {
			const error = view.insufficientScope(forbidden);
			throw new ProtocolError(ProtocolErrorCode.InvalidRequest, error.message, {
				code: error.code,
				suggestion: error.suggestion,
				scopes: error.details?.scopes ?? forbidden,
			});
		};

		const resolveCaller = async (
			ctx: ServerContext
		): Promise<{ owner: string; view: ScopeView | undefined; context: CommandContext }> => {
			if (!requestDeclaresTasks(opts.era, ctx)) {
				throw missingTasksCapability();
			}
			const view = opts.requestView?.();
			const reqDecision = view?.decideRequest();
			if (view && reqDecision && reqDecision !== 'proceed') {
				throwInsufficientScope(view, reqDecision.forbidden);
			}
			let values: Record<string, unknown>;
			try {
				values = opts.requestValues ? await opts.requestValues() : {};
			} catch (error) {
				throw opts.internalError(error);
			}
			// A request-local copy, taken before the binding: the store's `getFor` then sees the
			// actor the binding was made from, whatever later happens to a shared one.
			const shared = (values.actor ?? this.actor) as Actor | undefined;
			const actor = shared ? snapshotActor(shared) : undefined;
			const credentials = (view?.credentials ?? values.credentials) as
				| PrincipalCredentials
				| undefined;
			let owner: string;
			try {
				owner = principalBinding(actor, credentials);
			} catch {
				throw internalRpcError();
			}
			// The context the caller's request runs with, which the store's `getFor` and `approver` receive.
			const context = { ...values, actor, credentials, interface: 'mcp' } as CommandContext;
			return { owner, view, context };
		};

		const findTask = async (
			caller: { owner: string; view: ScopeView | undefined; context: CommandContext },
			taskId: string,
			needsCommand: boolean
		): Promise<TaskRecord> => {
			if (!isTaskId(taskId)) throw taskNotFound();
			let record: TaskRecord | undefined;
			try {
				record = this.store.getFor
					? await this.store.getFor(taskId, caller.owner, caller.context)
					: await this.store.get(taskId, caller.owner);
			} catch {
				throw internalRpcError();
			}
			const now = this.clock.now();
			if (
				!record ||
				record.id !== taskId ||
				!taskOwnerMatches(record.owner, caller.owner) ||
				isTaskExpired(record, now) ||
				!this.commandNames.has(record.command)
			) {
				throw taskNotFound();
			}
			if (caller.view && !caller.view.known(record.command)) {
				throw taskNotFound();
			}
			if (needsCommand && caller.view) {
				const decision = caller.view.decideTask(record.command);
				if (decision !== 'proceed') {
					throwInsufficientScope(caller.view, decision.forbidden);
				}
			}
			return record;
		};

		const checkInputScope = (view: ScopeView | undefined, record: TaskRecord): void => {
			if (!view) return;
			const decision = view.decideTaskInput(record.command, record.inputSnapshot);
			if (decision !== 'proceed') {
				throwInsufficientScope(view, decision.forbidden);
			}
		};

		server.setRequestHandler('tasks/get', { params: taskIdParamsSchema }, async (params, ctx) => {
			const caller = await resolveCaller(ctx);
			const record = await findTask(caller, params.taskId, true);
			if (record.status === 'input_required' && record.pendingInput) {
				checkInputScope(caller.view, record);
				const rawCaps = (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[
					CLIENT_CAPABILITIES_META_KEY
				];
				if (!allowsRequestElicitationMode(record.pendingInput.request, rawCaps)) {
					throw missingElicitationCapability(record.pendingInput.request.params.mode);
				}
				return wireDetailedTask(record) as never;
			}
			if (
				record.status === 'completed' &&
				(record.approvalRefusal || hasApprovalTokenInResult(record.result))
			) {
				if (record.approvalRefusal && record.inputSnapshot !== undefined) {
					checkInputScope(caller.view, record);
				}
				let isApprover = false;
				if (this.approver) {
					try {
						isApprover = this.approver(caller.context) === true;
					} catch {
						throw internalRpcError();
					}
				}
				if (!isApprover && record.result) {
					return wireDetailedTask({
						...record,
						result: stripApprovalTokenFromResult(record.result),
					}) as never;
				}
			}
			return wireDetailedTask(record) as never;
		});

		server.setRequestHandler(
			'tasks/update',
			{ params: updateTaskParamsSchema },
			async (params, ctx) => {
				const caller = await resolveCaller(ctx);
				const record = await findTask(caller, params.taskId, true);
				if (
					isTerminalTaskStatus(record.status) ||
					record.cancelRequested ||
					!record.pendingInput ||
					record.pendingInput.answered === true ||
					record.answeredInput !== undefined
				) {
					return {} as never;
				}
				const mcpReq = ctx.mcpReq as {
					inputResponses?: Record<string, unknown>;
					droppedInputResponseKeys?: readonly string[];
				};
				const responses = params.inputResponses ?? mcpReq.inputResponses;
				const hasKey =
					(responses !== undefined && Object.hasOwn(responses, record.pendingInput.key)) ||
					(mcpReq.droppedInputResponseKeys?.includes(record.pendingInput.key) ?? false);
				if (!hasKey) {
					return {} as never;
				}
				checkInputScope(caller.view, record);
				if (!responses || !Object.hasOwn(responses, record.pendingInput.key)) {
					return {} as never;
				}
				const validated = validateTaskInputResponse(
					record.pendingInput.request,
					responses[record.pendingInput.key]
				);
				if (!validated) {
					return {} as never;
				}
				const now = this.clock.now();
				if (!this.options.allowInput) {
					if (now >= record.pendingInput.expiresAt) {
						return {} as never;
					}
					throw taskInputDisabledError();
				}
				let applied: boolean | undefined;
				try {
					const res = await this.store.update(record.id, caller.owner, {
						kind: 'input-answered',
						key: record.pendingInput.key,
						response: validated,
						at: now,
					});
					applied = typeof res === 'boolean' ? res : undefined;
				} catch {
					throw internalRpcError();
				}
				if (applied !== false) {
					this.running.get(record.id)?.notifyInput();
				}
				return {} as never;
			}
		);

		server.setRequestHandler(
			'tasks/cancel',
			{ params: taskIdParamsSchema },
			async (params, ctx) => {
				const caller = await resolveCaller(ctx);
				const record = await findTask(caller, params.taskId, false);
				if (isTerminalTaskStatus(record.status)) {
					this.running.get(record.id)?.stop('lost');
					return {} as never;
				}
				try {
					await this.store.update(record.id, caller.owner, { kind: 'cancel-requested' });
				} catch {
					throw internalRpcError();
				}
				this.running.get(record.id)?.stop('cancelled');
				return {} as never;
			}
		);
	}

	private async startTask(
		command: AnyZodCommandDefinition,
		input: unknown,
		context: CommandContext,
		meta?: TaskDispatchMeta
	): Promise<ToolCallResult> {
		// Validated once, as the inline call would be, before anything is recorded: an input the
		// command refuses is answered inline and gets no task. For a host-verified retry carrying a
		// pending state or pending-list entry, reuse the inline relay's stored validated input first
		// so dynamic schema defaults stay bound across the decision (`spec/tasks.md`).
		const actor = (context.actor ?? this.actor) as Actor | undefined;
		const credentials = context.credentials as
			| (PrincipalCredentials & { expiresAt?: unknown })
			| undefined;
		let pendingValidated: { success: true; data: unknown } | undefined;
		if (
			this.options.allowInput &&
			command.confirmationMode === 'host-verified' &&
			this.humanRelayGate?.resolvePendingInput
		) {
			let ownerForPending: string | undefined;
			try {
				ownerForPending = principalBinding(actor, credentials);
			} catch {
				ownerForPending = undefined;
			}
			if (ownerForPending !== undefined) {
				pendingValidated = this.humanRelayGate.resolvePendingInput(
					command,
					input,
					context,
					ownerForPending
				);
			}
		}
		const checked: InputCheck = pendingValidated
			? { ok: true, data: pendingValidated.data }
			: await this.validateCommand(command.name, command, input, context);
		if (!checked.ok) return resultContent(checked.result, true);
		let owner: string;
		try {
			owner = principalBinding(actor, credentials);
		} catch {
			throw internalRpcError();
		}

		let snapshotJson: string | undefined;
		let inputSnapshot: unknown;
		let needsConfirm = false;
		let confirmValidUntil: number | undefined;
		let preApprovedRelay: PreparedRelayApproval | undefined;
		let relayGate: TaskRelayJob | undefined;
		let initialApprovalAnswers: ApprovalAnswers | undefined;
		const creatingApprover = this.options.allowInput ? approverCall(context) : undefined;
		const canElicitForm = confirmationChannel(context)?.canElicit === true;

		if (this.options.allowInput) {
			const isHostVerified = command.confirmationMode === 'host-verified';
			const isConfirmGated =
				!isHostVerified && this.confirmations !== 'off' && command.confirmPrompt !== undefined;

			// Refusals the inline gates make first: canonical JSON for confirmation before snapshot.
			if (isConfirmGated) {
				try {
					confirmationBinding([{ command: command.name, input: input ?? {} }]);
					canonicalJson(checked.data);
				} catch {
					return resultContent(failure(confirmInputNotCanonicalError(command.name)), true);
				}
			}

			// Snapshot the validated input in `JSON.stringify` form before scope checks and `create`
			// so every check (creation, poll, update) decides on the exact same value.
			try {
				const raw = JSON.stringify(checked.data);
				if (raw === undefined) throw new TypeError('Input has no JSON form');
				snapshotJson = raw;
				inputSnapshot = JSON.parse(raw) as unknown;
			} catch {
				return resultContent(
					failure({
						code: ErrorCodes.INTERNAL_ERROR,
						message: 'The task could not be recorded, so nothing ran',
						suggestion: 'Retry later.',
						retryable: true,
					}),
					true
				);
			}

			// Before any gate is worked out, check the caller's input-specific scopes on the
			// validated snapshot (a resolver's `defer` counts as a failure).
			if (this.isGatedTaskCommand(command)) {
				const view = scopeViewOf(context);
				if (view) {
					const decision = view.decideTaskInput(command.name, inputSnapshot);
					if (decision !== 'proceed') {
						const error =
							decision.forbidden.length === 0
								? taskCreationUnconfirmedScope()
								: view.insufficientScope(decision.forbidden);
						return resultContent(failure(error), true);
					}
				}
			}

			if (isHostVerified) {
				const pre = await this.inputRunner.precheckHostVerified(
					command,
					input,
					checked.data,
					context,
					actor,
					owner
				);
				if (pre.kind === 'error') return resultContent(failure(pre.error), true);
				if (pre.kind === 'approved') {
					preApprovedRelay = pre.approval;
				} else {
					relayGate = pre.gate;
				}
			} else if (isConfirmGated) {
				const binding = confirmationBinding([{ command: command.name, input: input ?? {} }]);
				const channel = confirmationChannel(context);
				const response = channel ? await channel.response(binding) : 'missing';
				if (response === 'decline') {
					return resultContent(failure(confirmDeclinedError(command.name)), true);
				}
				if (response === 'accept') {
					confirmValidUntil =
						(await channel?.responseExpiry?.(binding)) ??
						this.clock.now() + DEFAULT_TASK_FORM_TIMEOUT_MS;
				} else {
					const ack = meta?.acknowledged;
					const covered =
						this.confirmations === 'enforce' &&
						(channel?.acknowledged === true ||
							ack === 'all' ||
							(ack instanceof Set && ack.has(command.name)));
					if (!covered) {
						if (channel?.canElicit) {
							needsConfirm = true;
						} else {
							return resultContent(
								failure(
									confirmRequiredError(
										command,
										this.confirmations,
										meta?.howToAcknowledge ?? 'repeat the call with confirm: true'
									)
								),
								true
							);
						}
					}
				}
			}

			// Carry any inline approval answer/decline from the creating call into the task run.
			const inlineApproval = approvalRelay(context);
			if (inlineApproval) {
				initialApprovalAnswers = await inlineApproval.answers();
			}
		}

		const id = newTaskId();
		const now = this.clock.now();
		await this.store.expire?.(now).catch(() => {});

		const expiresAtSeconds =
			typeof credentials?.expiresAt === 'number' ? credentials.expiresAt : undefined;
		const ttlMs = taskTtlFor(this.options, now, expiresAtSeconds);
		const gatedCommand = this.isGatedTaskCommand(command);
		const record: TaskRecord = {
			id,
			owner,
			command: command.name,
			status: 'working',
			createdAt: now,
			lastUpdatedAt: now,
			ttlMs,
			pollIntervalMs: this.options.pollIntervalMs,
			cancelRequested: false,
			...(this.options.allowInput && { handlerStarted: false }),
			...(this.options.allowInput &&
				gatedCommand &&
				snapshotJson !== undefined && {
					inputSnapshot: JSON.parse(snapshotJson) as unknown,
				}),
		};

		if (this.running.size >= this.options.maxRunning) {
			return resultContent(failure(taskLimitError()), true);
		}
		const running = createRunningTask();
		this.running.set(id, running);

		try {
			// The validated input as JSON, as `JSON.stringify` gives it: a copy of its own, so a store
			// that edits what it is given cannot change what the handler runs. A value JSON cannot
			// hold fails here, as a store that cannot record it does: nothing ran.
			// (A root `undefined` has no JSON form: `JSON.parse` throws, and nothing runs.)
			const storeInput =
				snapshotJson !== undefined
					? (JSON.parse(snapshotJson) as unknown)
					: (JSON.parse(JSON.stringify(checked.data) as string) as unknown);
			await this.recordTask(record, { input: storeInput, context });
		} catch (error) {
			this.running.delete(id);
			// The host's own refusal, answered as the inline call's failure.
			if (error instanceof TaskStoreError && error.kind === 'refused' && error.error) {
				return resultContent(failure(error.error), true);
			}
			if (
				error instanceof TaskStoreError &&
				(error.kind === 'owner-limit' || error.kind === 'total-limit')
			) {
				return resultContent(failure(taskLimitError()), true);
			}
			return resultContent(
				failure({
					code: ErrorCodes.INTERNAL_ERROR,
					message: 'The task could not be recorded, so nothing ran',
					suggestion: 'Retry later.',
					retryable: true,
				}),
				true
			);
		}

		let latestProgress: string | undefined;
		let hasProgress = false;
		const verifiedCredentials =
			context.credentials && typeof context.credentials === 'object'
				? cloneVerifiedCredentials(context.credentials)
				: undefined;
		let taskContext = cloneTaskContext(
			verifiedCredentials ? { ...context, credentials: verifiedCredentials } : context,
			running.controller.signal,
			(message) => {
				if (typeof message === 'string') {
					latestProgress = message;
					hasProgress = true;
				}
			},
			creatingApprover
		);
		const takeProgress = (): string | undefined => {
			if (!hasProgress) return undefined;
			hasProgress = false;
			const msg = latestProgress;
			latestProgress = undefined;
			return msg;
		};
		const tokenDeadlineMs = expiresAtSeconds !== undefined ? expiresAtSeconds * 1000 : undefined;
		const ttlDeadlineMs = record.createdAt + record.ttlMs;
		const runDeadlineMs = Math.min(
			Number.MAX_SAFE_INTEGER,
			record.createdAt + this.options.maxRunMs
		);

		const job: TaskJob = {
			id,
			owner,
			commandName: command.name,
			confirmPrompt: command.confirmPrompt,
			mutation: command.mutation === true,
			createdAt: record.createdAt,
			expiresAtSeconds,
			input,
			validatedData: checked.data,
			context: taskContext,
			running,
			takeProgress,
			tokenDeadlineMs,
			ttlDeadlineMs,
			runDeadlineMs,
			verifiedCredentials,
			usedKeys: new Set<string>(),
			needsConfirm,
			confirmValidUntil,
			relayGate,
			handlerStarted: false,
			waitingForInput: false,
			relayPendingWait: false,
			earlyOutcome: undefined,
		};

		if (relayGate) {
			this.inputRunner.rebindRelayGate(relayGate, taskContext, verifiedCredentials);
		}

		// Atomic `handler-started` barrier and input snapshot guard (`spec/tasks.md`): installed
		// only when `allowInput` is enabled so 1.0 custom stores never receive `handler-started`.
		if (this.options.allowInput) {
			const snapshotCanonical = canonicalOrUndefined(inputSnapshot);
			taskContext = withHostState(taskContext, {
				beforeTaskHandler: () => this.inputRunner.markHandlerStarted(job),
				...(snapshotCanonical !== undefined && {
					taskInputSnapshot: { command: command.name, canonical: snapshotCanonical },
				}),
			});
		}

		if (preApprovedRelay) {
			taskContext = {
				...withoutApprovalRelay(taskContext),
				...preApprovedRelay.extra,
			};
			attachRelayEvidence(taskContext, preApprovedRelay.evidence);
			attachRelayDispatchAdmission(taskContext, preApprovedRelay.admission);
		} else if (
			this.options.allowInput &&
			canElicitForm &&
			!creatingApprover &&
			command.confirmationMode !== 'host-verified'
		) {
			const snapshotCanonical = canonicalOrUndefined(inputSnapshot);
			taskContext = bindApprovalRelay(
				taskContext,
				this.inputRunner.createTaskApprovalRelay(job, snapshotCanonical, initialApprovalAnswers)
			);
		}

		// The input validated above, taken by the executor in place of validating it again.
		attachRelayValidatedInput(taskContext, command.name, checked.data);
		job.context = taskContext;

		void this.runTask(job);

		throw new CreateTaskSignal(wireCreateTask(record));
	}

	private async runTask(job: TaskJob): Promise<void> {
		let outcome: TaskOutcome;
		try {
			outcome = await this.driveTask(job);
		} catch {
			outcome = { kind: 'internal' };
		} finally {
			this.running.delete(job.id);
			if (job.verifiedCredentials) {
				unbrandVerifiedCredentials(job.verifiedCredentials);
			}
		}

		const now = this.clock.now();
		const finalTtlMs = finishedTaskTtlFor(this.options, job.createdAt, now, job.expiresAtSeconds);
		let change: TaskChange;
		if (outcome.kind === 'finished') {
			const errDetails = outcome.result.error?.details;
			const approvalRefusal =
				this.options.allowInput &&
				!outcome.result.success &&
				(outcome.result.error?.code === ErrorCodes.APPROVAL_REQUIRED ||
					(isRecord(errDetails) && Object.hasOwn(errDetails, 'approvalToken')));
			change = completionChange(
				outcome.result,
				this.options.maxResultBytes,
				now,
				finalTtlMs,
				approvalRefusal
			);
		} else if (outcome.kind === 'internal') {
			change = { kind: 'failed', error: internalErrorObject(), at: now, ttlMs: finalTtlMs };
		} else if (outcome.stop === 'cancelled') {
			change = { kind: 'cancelled', at: now, ttlMs: finalTtlMs };
		} else if (outcome.stop === 'token-expired') {
			change = completionChange(
				failure(tokenExpiredError(outcome.stage, job.mutation)),
				Number.MAX_SAFE_INTEGER,
				now,
				finalTtlMs
			);
		} else if (outcome.stop === 'run-timeout') {
			change = completionChange(
				failure(taskRunTimeoutError(outcome.stage, job.mutation)),
				Number.MAX_SAFE_INTEGER,
				now,
				finalTtlMs
			);
		} else if (outcome.stop === 'ttl-ended') {
			await this.store.expire?.(now).catch(() => {});
			return;
		} else {
			// 'lost': another process or server shutdown ended it; write nothing.
			return;
		}

		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				await this.store.update(job.id, job.owner, change);
				break;
			} catch {
				if (attempt < 2) {
					await new Promise<void>((resolve) =>
						setTimeout(resolve, Math.min(this.options.checkIntervalMs, MAX_TIMER_MS))
					);
				}
			}
		}
	}

	private async driveTask(job: TaskJob): Promise<TaskOutcome> {
		const initialStop =
			dueTaskStop(job.tokenDeadlineMs, job.ttlDeadlineMs, this.clock.now(), job.runDeadlineMs) ??
			job.running.reason;
		if (initialStop !== undefined) {
			return { kind: 'stopped', stop: initialStop, stage: 'not-started' };
		}

		let execSettled = false;
		let execOutcome: TaskOutcome | undefined;
		const execPromise = (async (): Promise<'exec'> => {
			try {
				// Server-owned pre-executor gates (`spec/tasks.md`, "Asking"): host relay or
				// confirmation. Run inside `execPromise` so the single watchdog loop supervises
				// hung relay callbacks with heartbeats, cancellation checks, and deadlines.
				if (job.relayGate) {
					const relayed = await this.inputRunner.runRelayGate(job, job.relayGate);
					if (relayed.kind === 'outcome') {
						execOutcome = relayed.outcome;
						return 'exec';
					}
				} else if (job.needsConfirm) {
					const confirmed = await this.inputRunner.askConfirmInTask(job);
					if (confirmed.kind === 'outcome') {
						execOutcome = confirmed.outcome;
						return 'exec';
					}
				}
				const preExecStop =
					job.running.reason ??
					dueTaskStop(job.tokenDeadlineMs, job.ttlDeadlineMs, this.clock.now(), job.runDeadlineMs);
				if (preExecStop !== undefined) {
					job.running.stop(preExecStop);
					execOutcome = { kind: 'stopped', stop: preExecStop, stage: 'not-started' };
					return 'exec';
				}
				if (!this.options.allowInput) {
					job.handlerStarted = true;
				}
				const result = await this.executeCommand(job.commandName, job.input, job.context);
				execOutcome = { kind: 'finished', result };
				return 'exec';
			} catch {
				execOutcome = { kind: 'internal' };
				return 'exec';
			} finally {
				execSettled = true;
			}
		})();

		const stoppedPromise = new Promise<'stopped'>((resolve) => {
			if (job.running.controller.signal.aborted) {
				resolve('stopped');
			} else {
				job.running.controller.signal.addEventListener('abort', () => resolve('stopped'), {
					once: true,
				});
			}
		});

		const stopReason = (): StopReason | undefined => job.running.reason;
		const currentStage = (): StopStage => (job.handlerStarted ? 'running' : 'not-started');
		for (;;) {
			if (job.earlyOutcome) return job.earlyOutcome;
			if (stopReason() === 'lost') {
				return { kind: 'stopped', stop: 'lost', stage: currentStage() };
			}
			if (execSettled) {
				if (job.earlyOutcome) return job.earlyOutcome;
				if (!execOutcome) return { kind: 'internal' };
				if (execOutcome.kind !== 'finished') return execOutcome;
				// If a pre-handler stop (cancelled / token-expired / ttl-ended) prevented the handler
				// from starting, return that stop reason rather than a synthetic COMMAND_CANCELLED.
				if (!job.handlerStarted && stopReason() !== undefined) {
					return { kind: 'stopped', stop: stopReason() as StopReason, stage: 'not-started' };
				}
				// A handler that already returned keeps its result unless the token or TTL expired.
				const due = dueTaskStop(job.tokenDeadlineMs, job.ttlDeadlineMs, this.clock.now());
				return due !== undefined
					? { kind: 'stopped', stop: due, stage: job.handlerStarted ? 'finished' : 'not-started' }
					: execOutcome;
			}

			const now = this.clock.now();
			// While an active question owns `waitingForInput`, it enforces question expiry
			// (`unanswered`), token expiry, TTL, heartbeats and cancellation directly.
			if (!job.waitingForInput) {
				const due = dueTaskStop(job.tokenDeadlineMs, job.ttlDeadlineMs, now, job.runDeadlineMs);
				if (due !== undefined) {
					job.running.stop(due);
				}

				if (stopReason() === undefined) {
					const message = job.takeProgress();
					if (message !== undefined) {
						await this.store
							.update(job.id, job.owner, { kind: 'progress', message, at: now })
							.catch(() => {});
					}
					if (this.store.heartbeat) {
						await this.store.heartbeat(job.id, job.owner, now).catch(() => {});
					}
					try {
						const current = await this.store.get(job.id, job.owner);
						if (!current || isTaskExpired(current, now)) {
							job.running.stop('ttl-ended');
						} else if (isTerminalTaskStatus(current.status)) {
							job.running.stop('lost');
						} else if (current.cancelRequested) {
							job.running.stop('cancelled');
						}
					} catch {
						// Transient store read failure: try again on the next check.
					}
				}
			}

			const reason = stopReason();
			if (reason === 'lost' || reason === 'ttl-ended') {
				return { kind: 'stopped', stop: reason, stage: currentStage() };
			}
			if (execSettled) continue;
			if (reason !== undefined) {
				if (reason === 'run-timeout' && job.relayPendingWait && !job.handlerStarted) {
					return {
						kind: 'finished',
						result: failure(confirmUnansweredError(job.commandName)),
					};
				}
				return { kind: 'stopped', stop: reason, stage: currentStage() };
			}

			const hardDeadline = Math.min(job.ttlDeadlineMs, job.runDeadlineMs);
			const nearest =
				job.tokenDeadlineMs !== undefined
					? Math.min(job.tokenDeadlineMs, hardDeadline)
					: hardDeadline;
			const until = Math.max(1, nearest - now);
			const waitMs = Math.min(this.options.checkIntervalMs, until, MAX_TIMER_MS);

			let timer: ReturnType<typeof setTimeout> | undefined;
			const tickPromise = new Promise<'tick'>((resolve) => {
				timer = setTimeout(() => resolve('tick'), waitMs);
			});
			try {
				await Promise.race([execPromise, stoppedPromise, tickPromise]);
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		}
	}
}
