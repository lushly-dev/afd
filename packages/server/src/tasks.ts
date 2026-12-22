/**
 * @fileoverview MCP Tasks store, record model and options (`spec/tasks.md`;
 * MCP 2026-07-28 Tasks extension, SEP-2663).
 *
 * Keeps the store contract and in-memory default separate from the MCP transport runtime
 * (`tasks-runtime.ts`) so custom stores and unit tests can import the data model directly.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { CommandContext, CommandError, TaskSupport } from '@lushly-dev/afd-core';
import { failure } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition, ZodCommandDefinition } from './schema.js';
import { resultContent, type ToolCallResult } from './tool-router.js';

// ═══════════════════════════════════════════════════════════════════════════════
// CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════

/** Extension identifier for MCP Tasks (SEP-2663). */
export const TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';

/** A task's default post-completion retention (`TaskOptions.ttlMs`): one hour. */
export const DEFAULT_TASK_TTL_MS = 3_600_000;

/** A task's default execution run budget (`TaskOptions.maxRunMs`): one hour. */
export const DEFAULT_TASK_MAX_RUN_MS = 3_600_000;

/** A task's default `pollIntervalMs`: one second. */
export const DEFAULT_TASK_POLL_INTERVAL_MS = 1_000;

/** How often a running task checks deadlines, progress and store cancellation by default. */
export const DEFAULT_TASK_CHECK_INTERVAL_MS = 1_000;

/** Largest serialized `CallToolResult` a task keeps by default: 1 MiB. */
export const DEFAULT_MAX_TASK_RESULT_BYTES = 1024 * 1024;

/** Default per-owner limit for {@link InMemoryTaskStore}. */
export const DEFAULT_MAX_TASKS_PER_OWNER = 32;

/** Default total limit across all owners for {@link InMemoryTaskStore}. */
export const DEFAULT_MAX_TASKS = 256;

/** Default maximum number of concurrently running tasks in one server process. */
export const DEFAULT_MAX_RUNNING_TASKS = 64;

/** How long a form question (confirmation or approval) waits in a task: ten minutes (`spec/tasks.md`). */
export const DEFAULT_TASK_FORM_TIMEOUT_MS = 10 * 60_000;

// ═══════════════════════════════════════════════════════════════════════════════
// RECORD & STATE MODEL
// ═══════════════════════════════════════════════════════════════════════════════

/** A task's status (SEP-2663). */
export type TaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

/** Wire `elicitation/create` entry inside a task's `inputRequests`. */
export type TaskInputRequest =
	| {
			method: 'elicitation/create';
			params: {
				mode: 'form';
				message: string;
				requestedSchema: Record<string, unknown>;
			};
	  }
	| {
			method: 'elicitation/create';
			params: {
				mode: 'url';
				message: string;
				url: string;
				elicitationId: string;
			};
	  };

/** A validated elicitation response recorded by `tasks/update` (`input-answered`). */
export interface TaskInputResponse {
	action: 'accept' | 'decline' | 'cancel';
	content?: Record<string, unknown>;
}

/**
 * One question waiting for a person's answer in a task (`spec/tasks.md`, "Asking a person in a
 * task"). Only `request` goes on the wire under `inputRequests[key]`; `privateState` stays in the
 * store.
 */
export interface TaskPendingInput {
	/** Gate name, hyphen, and >=128 random bits in unpadded base64url (e.g. `confirm-...`). */
	key: string;
	/** The wire `elicitation/create` request sent under `inputRequests[key]`. */
	request: TaskInputRequest;
	/** Server-private state for this question (never sent on the wire). */
	privateState?: Record<string, unknown>;
	/** Epoch milliseconds when this question expires on the server's clock. */
	expiresAt: number;
	/**
	 * Set once `input-answered` consumes the question so a second `tasks/update` cannot match it,
	 * while a `tasks/get` just after the update can still observe the stale question until the
	 * runner resumes `working`.
	 */
	answered?: boolean;
}

/** The first valid response recorded for a task's outstanding question. */
export interface TaskAnsweredInput {
	key: string;
	response: TaskInputResponse;
	at: number;
}

/** JSON-RPC error object stored on a `failed` task. */
export interface TaskRpcError {
	code: number;
	message: string;
	data?: unknown;
}

/** Whether a task status is terminal (`completed`, `failed` or `cancelled`). */
export function isTerminalTaskStatus(status: TaskStatus): boolean {
	return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/**
 * One task as a {@link TaskStore} keeps it.
 *
 * Holds no token or credentials: only the owner's principal binding, the command name, the status,
 * timestamps, the result or error once finished, and (when `allowInput` is enabled) the validated
 * input snapshot and active question/answer state needed for `input_required` across processes.
 * Times are epoch milliseconds from the server's clock.
 */
export interface TaskRecord {
	/** 128-bit cryptographic random id in unpadded lowercase RFC 4648 base32 (26 chars). */
	id: string;
	/** Principal binding of the caller who owns this task. Never sent on the wire or logged. */
	owner: string;
	/** Name of the command this task executes. Never sent on the wire. */
	command: string;
	/** Current lifecycle status. */
	status: TaskStatus;
	/** Latest progress or waiting message, if any. */
	statusMessage?: string;
	/** Creation time, epoch milliseconds. */
	createdAt: number;
	/** Last update time, epoch milliseconds. */
	lastUpdatedAt: number;
	/** Lifetime from `createdAt` in milliseconds; past `createdAt + ttlMs`, the task is gone. */
	ttlMs: number;
	/** Suggested client polling interval in milliseconds. */
	pollIntervalMs: number;
	/** Whether `tasks/cancel` requested cooperative cancellation. */
	cancelRequested: boolean;
	/** Whether the runner atomically passed `handler-started` before invoking the handler. */
	handlerStarted?: boolean;
	/**
	 * Immutable JSON-form snapshot of the validated input taken before `create`, used by
	 * `tasks/get` and `tasks/update` input-specific scope checks on any process. Never sent on
	 * the wire.
	 */
	inputSnapshot?: unknown;
	/** Outstanding (or just-answered) question while `status === 'input_required'`. */
	pendingInput?: TaskPendingInput;
	/** First accepted response recorded by `input-answered`, waiting for the runner. Never sent on the wire. */
	answeredInput?: TaskAnsweredInput;
	/**
	 * Whether the stored `result` is an approval-step refusal (`APPROVAL_REQUIRED`), which requires
	 * input-specific scope checks on `tasks/get` and approver-only token delivery. Never sent on
	 * the wire.
	 */
	approvalRefusal?: boolean;
	/** MCP `CallToolResult` when `status === 'completed'`. */
	result?: ToolCallResult;
	/** JSON-RPC error object when `status === 'failed'`. */
	error?: TaskRpcError;
}

/** A change applied atomically to a non-terminal task record. */
export type TaskChange =
	| { kind: 'progress'; message: string; at: number }
	| {
			kind: 'input-requested';
			key: string;
			request: TaskInputRequest;
			privateState?: Record<string, unknown>;
			expiresAt: number;
			statusMessage: string;
			at: number;
	  }
	| {
			kind: 'input-answered';
			key: string;
			response: TaskInputResponse;
			at: number;
	  }
	| { kind: 'working'; at: number }
	| { kind: 'handler-started'; at: number }
	| { kind: 'cancel-requested' }
	| {
			kind: 'completed';
			result: ToolCallResult;
			at: number;
			ttlMs?: number;
			approvalRefusal?: boolean;
	  }
	| { kind: 'failed'; error: TaskRpcError; at: number; ttlMs?: number }
	| { kind: 'cancelled'; at: number; ttlMs?: number };

/** Whether `record`'s `ttlMs` has elapsed at `now` (epoch milliseconds). */
export function isTaskExpired(
	record: Pick<TaskRecord, 'createdAt' | 'ttlMs'>,
	now: number
): boolean {
	return now >= record.createdAt + record.ttlMs;
}

/**
 * Compare two owner bindings in constant time (via SHA-256 digest + `timingSafeEqual`) so neither
 * content nor length leaks through timing.
 */
export function taskOwnerMatches(a: string, b: string): boolean {
	const digestA = createHash('sha256').update(a, 'utf8').digest();
	const digestB = createHash('sha256').update(b, 'utf8').digest();
	return timingSafeEqual(digestA, digestB);
}

/**
 * Apply `change` to `record` in place following the store rules: a finished task is unchanged,
 * and only the changed fields move. Returns `true` if `record` was updated.
 */
export function applyTaskChange(record: TaskRecord, change: TaskChange): boolean {
	if (isTerminalTaskStatus(record.status)) return false;
	switch (change.kind) {
		case 'progress':
			record.statusMessage = change.message;
			record.lastUpdatedAt = change.at;
			return true;
		case 'input-requested':
			if (record.cancelRequested) return false;
			record.status = 'input_required';
			record.statusMessage = change.statusMessage;
			record.lastUpdatedAt = change.at;
			record.pendingInput = {
				key: change.key,
				request: change.request,
				...(change.privateState !== undefined ? { privateState: change.privateState } : {}),
				expiresAt: change.expiresAt,
			};
			record.answeredInput = undefined;
			return true;
		case 'input-answered':
			if (
				record.cancelRequested ||
				!record.pendingInput ||
				record.pendingInput.answered === true ||
				record.answeredInput !== undefined ||
				record.pendingInput.key !== change.key ||
				change.at >= record.pendingInput.expiresAt
			) {
				return false;
			}
			record.pendingInput = { ...record.pendingInput, answered: true };
			record.answeredInput = {
				key: change.key,
				response: change.response,
				at: change.at,
			};
			return true;
		case 'working':
			if (record.cancelRequested) return false;
			record.status = 'working';
			record.statusMessage = undefined;
			record.pendingInput = undefined;
			record.answeredInput = undefined;
			record.lastUpdatedAt = change.at;
			return true;
		case 'handler-started':
			if (record.cancelRequested || record.handlerStarted === true) return false;
			record.handlerStarted = true;
			record.status = 'working';
			record.statusMessage = undefined;
			record.pendingInput = undefined;
			record.answeredInput = undefined;
			record.lastUpdatedAt = change.at;
			return true;
		case 'cancel-requested':
			record.cancelRequested = true;
			if (record.status === 'input_required') {
				record.status = 'working';
				record.statusMessage = undefined;
				record.pendingInput = undefined;
				record.answeredInput = undefined;
			}
			return true;
		case 'completed': {
			const hadInput = record.pendingInput !== undefined || record.status === 'input_required';
			if (record.cancelRequested && record.handlerStarted === false) {
				record.status = 'cancelled';
				if (hadInput) record.statusMessage = undefined;
				record.pendingInput = undefined;
				record.answeredInput = undefined;
				record.lastUpdatedAt = change.at;
				if (change.ttlMs !== undefined) {
					record.ttlMs = Math.min(record.ttlMs, Math.max(1, change.ttlMs));
				}
				return true;
			}
			record.status = 'completed';
			record.result = change.result;
			if (hadInput) record.statusMessage = undefined;
			record.pendingInput = undefined;
			record.answeredInput = undefined;
			record.approvalRefusal = change.approvalRefusal === true ? true : undefined;
			record.lastUpdatedAt = change.at;
			if (change.ttlMs !== undefined) {
				record.ttlMs = Math.min(record.ttlMs, Math.max(1, change.ttlMs));
			}
			return true;
		}
		case 'failed': {
			const hadInput = record.pendingInput !== undefined || record.status === 'input_required';
			record.status = 'failed';
			record.error = change.error;
			if (hadInput) record.statusMessage = undefined;
			record.pendingInput = undefined;
			record.answeredInput = undefined;
			record.lastUpdatedAt = change.at;
			if (change.ttlMs !== undefined) {
				record.ttlMs = Math.min(record.ttlMs, Math.max(1, change.ttlMs));
			}
			return true;
		}
		case 'cancelled': {
			const hadInput = record.pendingInput !== undefined || record.status === 'input_required';
			record.status = 'cancelled';
			if (hadInput) record.statusMessage = undefined;
			record.pendingInput = undefined;
			record.answeredInput = undefined;
			record.lastUpdatedAt = change.at;
			if (change.ttlMs !== undefined) {
				record.ttlMs = Math.min(record.ttlMs, Math.max(1, change.ttlMs));
			}
			return true;
		}
	}
}

/**
 * Build the `CallToolResult` an inline call returns for a failed command (`completed`, `isError:
 * true`): useful for a host's custom store that ends an orphaned task on its own.
 */
export function taskFailureResult(error: CommandError): ToolCallResult {
	return resultContent(failure(error), true);
}

// ═══════════════════════════════════════════════════════════════════════════════
// STORE CONTRACT & DEFAULT IN-MEMORY STORE
// ═══════════════════════════════════════════════════════════════════════════════

/** Failure kind returned by a {@link TaskStore}. */
export type TaskStoreErrorKind =
	| 'owner-limit'
	| 'total-limit'
	| 'duplicate-id'
	| 'unavailable'
	| 'refused';

/**
 * Error thrown by a {@link TaskStore} when an operation cannot be completed.
 *
 * `'refused'`, from `create` only, carries `error`: the host refuses the call as a task for a
 * reason of its own, such as a caller who may not read the space it runs in. The call then fails
 * inline with that error, as though the command had refused it; nothing is recorded and nothing
 * runs (`spec/tasks.md`, "The store").
 */
export class TaskStoreError extends Error {
	constructor(
		readonly kind: TaskStoreErrorKind,
		message: string,
		readonly error?: CommandError
	) {
		super(message);
		this.name = 'TaskStoreError';
	}
}

/** The call that created a task, passed to {@link TaskStore.create} so host stores may inspect it. */
export interface TaskCall {
	readonly command: ZodCommandDefinition;
	/**
	 * The input as the command's schema validated it (defaults applied), as JSON (`JSON.stringify`'s
	 * form, a copy of its own): what the command runs with, a transform's output as JSON gives it.
	 */
	readonly input: unknown;
	readonly context: CommandContext;
}

/**
 * Durable store for MCP task records (`spec/tasks.md`).
 *
 * Implementations must uphold:
 * - `create` is durable before resolving, rejects duplicate ids (`duplicate-id`), and may reject
 *   capacity limits with `owner-limit` or `total-limit`, or the call itself with `refused`.
 * - `get` and `update` are scoped by `owner` using constant-time matching (`taskOwnerMatches`).
 *   `update` is a no-op for another owner, an unknown id, or an already terminal record, and
 *   applies changes as {@link applyTaskChange} does.
 * - `expire(now)` removes every record with `isTaskExpired(record, now)` and returns the count.
 */
export interface TaskStore {
	/**
	 * Whether this store keeps what asking a person in a task needs (`spec/tasks.md`, tasks 1.1):
	 * every {@link TaskRecord} field, `inputSnapshot`, `pendingInput`, `answeredInput`,
	 * `handlerStarted` and `approvalRefusal` included, where every process reads them, and every
	 * {@link TaskChange} applied as {@link applyTaskChange} does. When `taskOptions.allowInput` is
	 * unset, the server asks only when this is `true`; otherwise the store is a 1.0 store, never
	 * receives the input changes, and gated task commands are refused at registration. The server
	 * reads it once, when it is built. {@link InMemoryTaskStore} sets it for itself, not for a
	 * subclass, which declares it when its own persistence keeps every field.
	 */
	readonly keepsInput?: boolean;
	create(record: TaskRecord, call: TaskCall): Promise<void>;
	get(id: string, owner: string): Promise<TaskRecord | undefined>;
	/**
	 * Optional: the task `id` for the caller of a `tasks/get`, `tasks/update` or `tasks/cancel`
	 * request, as `get` finds it, with the context the caller's request runs with (its actor,
	 * verified credentials and the context hook's values). A host's store implements it to apply a
	 * check of its own to that caller, such as whether it may still read the task's space, and
	 * resolves `undefined` to refuse, which the server answers as an unknown task
	 * (`spec/tasks.md`). Without it the server calls `get`.
	 */
	getFor?(id: string, owner: string, caller: CommandContext): Promise<TaskRecord | undefined>;
	/**
	 * Apply `change` atomically as {@link applyTaskChange} does. Returning `boolean` reports
	 * whether the change was applied (`false` when refused, e.g. `handler-started` after
	 * `cancel-requested` or `input-answered` for a withdrawn/expired key); stores returning `void`
	 * remain supported and are re-read by the runtime when needed. After `handler-started` such a
	 * store must keep `handlerStarted: true` and answer the re-read, or the task fails with
	 * JSON-RPC `-32603` before its handler runs.
	 */
	update(id: string, owner: string, change: TaskChange): Promise<boolean> | Promise<void>;
	expire(now: number): Promise<number>;
	/** Optional lease renewal called periodically by the runner while the task executes. */
	heartbeat?(id: string, owner: string, now: number): Promise<void>;
}

/** A {@link TaskCall} of `TCommand`, which may be Zod Mini. */
export interface TaskCallFor<TCommand extends AnyZodCommandDefinition>
	extends Omit<TaskCall, 'command'> {
	readonly command: TCommand;
}

/**
 * A {@link TaskStore} for calls to `TCommand`: what `taskStore` is on a server with Zod Mini
 * commands. `create` is a property, not a method, so TypeScript compares its parameters strictly and
 * refuses a store that reads classic schemas, which a Mini command does not have.
 */
export interface TaskStoreFor<TCommand extends AnyZodCommandDefinition>
	extends Omit<TaskStore, 'create'> {
	create: (record: TaskRecord, call: TaskCallFor<TCommand>) => Promise<void>;
}

/** Options for {@link InMemoryTaskStore}. */
export interface InMemoryTaskStoreOptions {
	/** Maximum tasks held at once per owner (working + finished until TTL). Default: 32. */
	maxPerOwner?: number;
	/** Maximum tasks held at once across all owners. Default: 256. */
	maxTotal?: number;
}

function cloneRecord(record: TaskRecord): TaskRecord {
	return {
		...record,
		...(record.inputSnapshot !== undefined && {
			inputSnapshot: structuredClone(record.inputSnapshot),
		}),
		...(record.pendingInput !== undefined && {
			pendingInput: structuredClone(record.pendingInput),
		}),
		...(record.answeredInput !== undefined && {
			answeredInput: structuredClone(record.answeredInput),
		}),
		...(record.result !== undefined && { result: structuredClone(record.result) }),
		...(record.error !== undefined && { error: structuredClone(record.error) }),
	};
}

/**
 * Default in-process {@link TaskStore}, bounded per owner and globally.
 *
 * When a limit is reached, finished tasks are evicted before their TTL (oldest finished for the
 * owner limit; oldest finished of the owner holding the most finished tasks for the total limit).
 * Only when all tasks blocking capacity are still `working` is creation refused with
 * {@link TaskStoreError} (`'owner-limit'` or `'total-limit'`).
 */
export class InMemoryTaskStore implements TaskStore {
	/**
	 * `true` for this class itself, which keeps every record field, a task's input included, so its
	 * server asks a person by default. `false` for a subclass, whose own persistence may keep only
	 * 1.0's fields; a subclass that keeps them all declares `override readonly keepsInput = true`.
	 */
	readonly keepsInput: boolean;
	private readonly records = new Map<string, TaskRecord>();
	private readonly maxPerOwner: number;
	private readonly maxTotal: number;

	constructor(options: InMemoryTaskStoreOptions = {}) {
		const maxPerOwner = options.maxPerOwner ?? DEFAULT_MAX_TASKS_PER_OWNER;
		const maxTotal = options.maxTotal ?? DEFAULT_MAX_TASKS;
		if (!Number.isSafeInteger(maxPerOwner) || maxPerOwner < 1) {
			throw new RangeError('InMemoryTaskStore maxPerOwner must be a positive integer');
		}
		if (!Number.isSafeInteger(maxTotal) || maxTotal < 1) {
			throw new RangeError('InMemoryTaskStore maxTotal must be a positive integer');
		}
		this.maxPerOwner = maxPerOwner;
		this.maxTotal = maxTotal;
		this.keepsInput = new.target === InMemoryTaskStore;
	}

	async create(record: TaskRecord, _call?: TaskCall): Promise<void> {
		this.purgeExpired(record.createdAt);
		if (this.records.has(record.id)) {
			throw new TaskStoreError('duplicate-id', 'Task id already exists');
		}

		// Per-owner capacity check, evicting this owner's oldest finished task (by lastUpdatedAt).
		let ownerCount = 0;
		let oldestOwnerFinished: TaskRecord | undefined;
		for (const existing of this.records.values()) {
			if (!taskOwnerMatches(existing.owner, record.owner)) continue;
			ownerCount += 1;
			if (isTerminalTaskStatus(existing.status)) {
				if (
					!oldestOwnerFinished ||
					existing.lastUpdatedAt < oldestOwnerFinished.lastUpdatedAt ||
					(existing.lastUpdatedAt === oldestOwnerFinished.lastUpdatedAt &&
						existing.id < oldestOwnerFinished.id)
				) {
					oldestOwnerFinished = existing;
				}
			}
		}
		if (ownerCount >= this.maxPerOwner) {
			if (!oldestOwnerFinished) {
				throw new TaskStoreError('owner-limit', 'Owner task limit reached');
			}
			this.records.delete(oldestOwnerFinished.id);
		}

		// Global capacity check, evicting the oldest finished task of the owner with the most finished.
		if (this.records.size >= this.maxTotal) {
			const finishedByOwner = new Map<string, { count: number; oldest: TaskRecord }>();
			for (const existing of this.records.values()) {
				if (!isTerminalTaskStatus(existing.status)) continue;
				const bucket = finishedByOwner.get(existing.owner);
				if (!bucket) {
					finishedByOwner.set(existing.owner, { count: 1, oldest: existing });
				} else {
					bucket.count += 1;
					if (
						existing.lastUpdatedAt < bucket.oldest.lastUpdatedAt ||
						(existing.lastUpdatedAt === bucket.oldest.lastUpdatedAt &&
							existing.id < bucket.oldest.id)
					) {
						bucket.oldest = existing;
					}
				}
			}
			let victim: { count: number; oldest: TaskRecord } | undefined;
			for (const bucket of finishedByOwner.values()) {
				if (
					!victim ||
					bucket.count > victim.count ||
					(bucket.count === victim.count &&
						(bucket.oldest.lastUpdatedAt < victim.oldest.lastUpdatedAt ||
							(bucket.oldest.lastUpdatedAt === victim.oldest.lastUpdatedAt &&
								bucket.oldest.id < victim.oldest.id)))
				) {
					victim = bucket;
				}
			}
			if (!victim) {
				throw new TaskStoreError('total-limit', 'Global task limit reached');
			}
			this.records.delete(victim.oldest.id);
		}

		this.records.set(record.id, cloneRecord(record));
	}

	async get(id: string, owner: string): Promise<TaskRecord | undefined> {
		const existing = this.records.get(id);
		if (!existing || !taskOwnerMatches(existing.owner, owner)) return undefined;
		return cloneRecord(existing);
	}

	async update(id: string, owner: string, change: TaskChange): Promise<boolean> {
		const existing = this.records.get(id);
		if (!existing || !taskOwnerMatches(existing.owner, owner)) return false;
		return applyTaskChange(existing, change);
	}

	async expire(now: number): Promise<number> {
		return this.purgeExpired(now);
	}

	/** Current number of stored records (useful in tests). */
	get size(): number {
		return this.records.size;
	}

	private purgeExpired(now: number): number {
		let removed = 0;
		for (const [id, record] of this.records) {
			if (isTaskExpired(record, now)) {
				this.records.delete(id);
				removed += 1;
			}
		}
		return removed;
	}
}

/**
 * {@link InMemoryTaskStore} for a server with Zod Mini commands, alone or beside classic ones: the
 * same store, whose `create` accepts a call to any command. A subclass that overrides `create` must
 * accept them all too, so type its call `TaskCallFor<AnyZodCommandDefinition>`. `create` is a method
 * here, so TypeScript lets an override narrow the call, and a variable typed as this class hides
 * that; type the variable {@link TaskStoreFor} and the narrowed store is refused.
 */
export class InMemoryAnyTaskStore extends InMemoryTaskStore {
	/** As {@link InMemoryTaskStore.keepsInput}: `true` for this class itself, `false` for a subclass. */
	override readonly keepsInput: boolean;

	constructor(options: InMemoryTaskStoreOptions = {}) {
		super(options);
		this.keepsInput = new.target === InMemoryAnyTaskStore;
	}

	override create(record: TaskRecord, _call?: TaskCallFor<AnyZodCommandDefinition>): Promise<void> {
		return super.create(record);
	}
}

// ═══════════════════════════════════════════════════════════════════════════════
// OPTIONS & VALIDATION
// ═══════════════════════════════════════════════════════════════════════════════

/** Server-level MCP Tasks configuration (`McpServerOptions.taskOptions`). */
export interface TaskOptions {
	/** Post-completion retention in ms (counted from finish; at least 1; default: 3,600,000). */
	ttlMs?: number;
	/** Maximum execution run budget in ms (counted from creation; at least 1; default: 3,600,000). */
	maxRunMs?: number;
	/** Suggested polling interval in ms (at least 1; default: 1,000). */
	pollIntervalMs?: number;
	/** How often a running task checks deadlines, progress and cancellation in ms (default: 1,000). */
	checkIntervalMs?: number;
	/** Largest serialized `CallToolResult` kept for a task in bytes (default: 1 MiB). */
	maxResultBytes?: number;
	/** Maximum tasks running concurrently in this process (default: 64). */
	maxRunning?: number;
	/**
	 * When set (including `0`), cap each task's `ttlMs` at `tokenExpiresAt * 1000 + graceMs`.
	 * Unset by default (TTL is `maxRunMs + ttlMs` while working, tightened to elapsed + `ttlMs`
	 * on finish).
	 */
	tokenExpiryGraceMs?: number;
	/**
	 * Security declaration: the server's `createContext` hook identifies every HTTP caller with a
	 * distinct verified actor, allowing MCP Tasks over HTTP without `auth`. Counted only when
	 * `createContext` is configured.
	 */
	callersIdentifiedByHook?: boolean;
	/**
	 * `tasks` profile 1.1 (#2507): let gated commands (`confirmPrompt`, `approval`,
	 * `confirmationMode: 'host-verified'`) run as MCP tasks and ask a person through
	 * `input_required` and `tasks/update`. Unset, it is on when the task store keeps a task's input
	 * ({@link TaskStore.keepsInput}, which {@link InMemoryTaskStore} sets), so the default server
	 * asks and a custom 1.0 store keeps 1.0 behavior. `true` with a store that does not say so
	 * vouches that it does. The server advertises `tasks` at 1.1 when this is on and 1.0 when off.
	 * Processes sharing a {@link TaskStore} should use the same setting; a process with it off
	 * refuses valid `tasks/update` answers with `UNSUPPORTED_OPTION`.
	 */
	allowInput?: boolean;
}

/** Resolved task options with all defaults applied. */
export interface ResolvedTaskOptions {
	readonly ttlMs: number;
	readonly maxRunMs: number;
	readonly pollIntervalMs: number;
	readonly checkIntervalMs: number;
	readonly maxResultBytes: number;
	readonly maxRunning: number;
	readonly tokenExpiryGraceMs: number | undefined;
	readonly callersIdentifiedByHook: boolean;
	readonly allowInput: boolean;
}

function positiveInt(value: number | undefined, fallback: number, name: string): number {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new Error(`taskOptions.${name} must be a positive integer`);
	}
	return value;
}

/**
 * Whether a server with these options and this store asks a person in a task (`spec/tasks.md`,
 * tasks 1.1): `allowInput` when set, otherwise whether the store keeps a task's input. No store
 * means the server's default {@link InMemoryTaskStore}, which does.
 */
export function taskInputAllowed(
	options: Pick<TaskOptions, 'allowInput'> | undefined,
	store: Pick<TaskStore, 'keepsInput'> | undefined
): boolean {
	if (options?.allowInput !== undefined) return options.allowInput === true;
	return store === undefined || store.keepsInput === true;
}

/** Validate and normalize `TaskOptions` for `store` (`undefined`: the default in-memory store). */
export function resolveTaskOptions(
	options: TaskOptions = {},
	store?: Pick<TaskStore, 'keepsInput'>
): ResolvedTaskOptions {
	const ttlMs = positiveInt(options.ttlMs, DEFAULT_TASK_TTL_MS, 'ttlMs');
	const maxRunMs = positiveInt(options.maxRunMs, DEFAULT_TASK_MAX_RUN_MS, 'maxRunMs');
	const pollIntervalMs = positiveInt(
		options.pollIntervalMs,
		DEFAULT_TASK_POLL_INTERVAL_MS,
		'pollIntervalMs'
	);
	const checkIntervalMs = positiveInt(
		options.checkIntervalMs,
		DEFAULT_TASK_CHECK_INTERVAL_MS,
		'checkIntervalMs'
	);
	const maxResultBytes = positiveInt(
		options.maxResultBytes,
		DEFAULT_MAX_TASK_RESULT_BYTES,
		'maxResultBytes'
	);
	const maxRunning = positiveInt(options.maxRunning, DEFAULT_MAX_RUNNING_TASKS, 'maxRunning');
	let tokenExpiryGraceMs: number | undefined;
	if (options.tokenExpiryGraceMs !== undefined) {
		if (!Number.isSafeInteger(options.tokenExpiryGraceMs) || options.tokenExpiryGraceMs < 0) {
			throw new Error('taskOptions.tokenExpiryGraceMs must be a non-negative integer');
		}
		tokenExpiryGraceMs = options.tokenExpiryGraceMs;
	}
	return {
		ttlMs,
		maxRunMs,
		pollIntervalMs,
		checkIntervalMs,
		maxResultBytes,
		maxRunning,
		tokenExpiryGraceMs,
		callersIdentifiedByHook: options.callersIdentifiedByHook === true,
		allowInput: taskInputAllowed(options, store),
	};
}

function capTtlAtTokenExpiry(
	options: ResolvedTaskOptions,
	createdAtMs: number,
	uncappedTtlMs: number,
	expiresAtSeconds?: number
): number {
	if (options.tokenExpiryGraceMs === undefined || expiresAtSeconds === undefined) {
		return Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, uncappedTtlMs));
	}
	const endMs = expiresAtSeconds * 1000 + options.tokenExpiryGraceMs;
	const remaining = Math.max(0, endMs - createdAtMs);
	return Math.max(1, Math.min(uncappedTtlMs, remaining));
}

/**
 * Compute initial `ttlMs` (counted from `createdAt`) for a task created at `nowMs` with optional
 * token `expiresAtSeconds`: `maxRunMs + ttlMs`, capped at token expiry plus grace when configured.
 */
export function taskTtlFor(
	options: ResolvedTaskOptions,
	nowMs: number,
	expiresAtSeconds?: number
): number {
	const total = Math.min(Number.MAX_SAFE_INTEGER, options.maxRunMs + options.ttlMs);
	return capTtlAtTokenExpiry(options, nowMs, total, expiresAtSeconds);
}

/**
 * Compute final `ttlMs` (counted from `createdAtMs`) for a task that reached a terminal state at
 * `finishedAtMs`: `min(options.maxRunMs, max(0, finishedAtMs - createdAtMs)) + options.ttlMs`,
 * capped at token expiry plus grace when configured (never wider than initial `ttlMs`).
 */
export function finishedTaskTtlFor(
	options: ResolvedTaskOptions,
	createdAtMs: number,
	finishedAtMs: number,
	expiresAtSeconds?: number
): number {
	const elapsed = Math.min(options.maxRunMs, Math.max(0, finishedAtMs - createdAtMs));
	const total = Math.min(Number.MAX_SAFE_INTEGER, elapsed + options.ttlMs);
	return capTtlAtTokenExpiry(options, createdAtMs, total, expiresAtSeconds);
}

const VALID_TASK_SUPPORT = new Set<TaskSupport>(['never', 'optional', 'required']);

/**
 * Validate `task` metadata on every registered command (`spec/tasks.md`):
 * without `allowInput`, a command whose `task` is `'optional'` or `'required'` cannot also declare
 * `confirmPrompt`, `approval` (other than `'not-required'`), or `confirmationMode`.
 */
export function assertValidTaskCommands(
	commands: readonly AnyZodCommandDefinition[],
	options?: { allowInput?: boolean; listedApprovalCommands?: ReadonlySet<string> }
): void {
	const allowInput = options?.allowInput === true;
	const listedApproval = options?.listedApprovalCommands;
	for (const cmd of commands) {
		if (cmd.confirmationMode !== undefined && cmd.confirmationMode !== 'host-verified') {
			throw new Error(
				`command "${cmd.name}": invalid confirmationMode "${String(cmd.confirmationMode)}" (expected "host-verified")`
			);
		}
		const task = cmd.task;
		if (task === undefined) continue;
		if (!VALID_TASK_SUPPORT.has(task)) {
			throw new Error(
				`command "${cmd.name}": invalid task support "${String(task)}" (expected "never", "optional" or "required")`
			);
		}
		if (allowInput || (task !== 'optional' && task !== 'required')) continue;
		const conflicts: string[] = [];
		if (cmd.confirmPrompt !== undefined) conflicts.push('confirmPrompt');
		if (
			(cmd.approval !== undefined && cmd.approval !== 'not-required') ||
			listedApproval?.has(cmd.name)
		) {
			conflicts.push('approval');
		}
		if (cmd.confirmationMode !== undefined) conflicts.push('confirmationMode');
		if (conflicts.length > 0) {
			throw new Error(
				`command "${cmd.name}": task: "${task}" cannot be combined with ${conflicts.join(', ')} ` +
					'unless the server asks a person in a task: its task store must keep a task’s input ' +
					'(TaskStore.keepsInput), or taskOptions.allowInput must be true (spec/tasks.md)'
			);
		}
	}
}
