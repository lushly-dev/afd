/**
 * @fileoverview Kernel MCP Tasks (Mail F8, spec §6): the `task` store table, `task-start`, `task-get`, `task-list`,
 * `task-cancel`, and `BOOT_ONLY` `task-settle`. Keeps the upstream id strictly private to the store, enforces caller
 * ownership (§6.2), decision order (§6.3), bounds & retention (§6.4), polling cache & unreadability (§6.5), and
 * journals `task-settle` once per task at its first terminal or `unreadable` state so `events.ts` projects
 * `mount-mutated` for mutation tasks and nothing for reads.
 */

import {
	type CommandContext,
	type CommandResult,
	failure,
	type JsonSchema,
	success,
} from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import { runBatch } from '@lushly-dev/local-db';
import * as z from 'zod/mini';
import type { MountedTaskHostV1 } from '../apps-runtime.js';
import { INTERNAL_COMMANDS, SHELL_EXPOSE } from '../commands.js';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure } from '../errors.js';
import { type AccessActorV1, personOf } from '../scope/access.js';
import { archivedRefusal, canOpen, disabledRefusal } from '../scope/main-state.js';
import type { ScopeV1 } from '../scope/records.js';
import type { McpTaskInfo, McpTaskStatus } from '../types.js';
import { DOCUMENT_KIT } from './command-kit.js';
import type { LateCommandDeps } from './index.js';

export const TASK_TABLE = 'task';
export const TASK_STARTING_TIMEOUT_MS = 60_000;
export const TASK_RETENTION_MS = 24 * 60 * 60 * 1000;
export const TASK_MAX_RUNNING_PER_INSTANCE = 8;
export const TASK_MAX_PER_PERSON = 32;
export const TASK_STATUS_MESSAGE_MAX = 256;
export const TASK_LIST_DEFAULT_LIMIT = 50;
export const TASK_LIST_MAX_LIMIT = 100;

export type KernelTaskState = 'starting' | McpTaskStatus | 'unreadable';

/** Stored task record in the `task` table (spec §6.1). `upstream` NEVER leaves the store. */
export interface StoredTaskV1 {
	id: string;
	workspace: string;
	scope: ScopeV1;
	person: string;
	startedBy: string;
	instance: string;
	command: string;
	mutation: boolean;
	upstream?: string;
	state: KernelTaskState;
	statusMessage?: string;
	createdAt: number;
	lastReadAt: number;
	finishedAt?: number;
	upstreamExpiresAt?: number;
	expiresAt: number;
	pollIntervalMs?: number;
	cancelRequested: boolean;
	/** Internal guard so `task-settle` is journaled at most once per record. */
	settled?: true;
}

/** Public task record returned by `task-*` commands (spec §6.7). Never includes `upstream`. */
export interface TaskRecordV1 {
	id: string;
	instance: string;
	command: string;
	state: KernelTaskState;
	statusMessage?: string;
	startedBy: string;
	createdAt: number;
	lastReadAt: number;
	finishedAt?: number;
	expiresAt: number;
	pollIntervalMs?: number;
	cancelRequested: boolean;
}

export interface TaskPreflightSuccess {
	ok: true;
	command: string;
	input: Record<string, unknown>;
	pinnedInput: unknown;
	instance: string;
	host: MountedTaskHostV1;
	mutation: boolean;
	taskState?: string;
}

export interface TasksRuntime {
	readonly commands: readonly ZodCommandDefinition[];
	readonly settleCommand: ZodCommandDefinition;
	/** Steps 1–4 of spec §6.3, shared with `copilot/enforce.ts` so nothing confirms before eligibility. */
	preflight(
		input: unknown,
		context: CommandContext
	): Promise<TaskPreflightSuccess | { ok: false; result: CommandResult<never> }>;
	/** Refusal-only preflight for `palette-run { command, asTask: true }` before opening the form. */
	preflightCommand(
		command: string,
		context: CommandContext
	): Promise<CommandResult<never> | undefined>;
	/** Resource/ownership preflight for `task-cancel` so unowned/unknown/unreadable tasks never ask (phase 5 §6.1). */
	cancelPreflight(
		input: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined>;
	/** Startup reconciliation (spec §6.3, §6.4): drop expired rows, settle stale `starting` / expired running rows. */
	reconcile(now?: number): Promise<void>;
}

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const TASK_ID_RE = /^tsk_[a-z2-7]{26}$/;
const CURSOR_RE = /^v1\.(\d+)\.(tsk_[a-z2-7]{26})$/;
const SPECIALIST_TOOLS = Symbol.for('dev.loam/specialist-tools');
const MCP_TASK_STATUSES: ReadonlySet<string> = new Set([
	'working',
	'input_required',
	'completed',
	'failed',
	'cancelled',
]);
const isMcpTaskStatus = (value: unknown): value is McpTaskStatus =>
	typeof value === 'string' && MCP_TASK_STATUSES.has(value);

/** Generate `tsk_` + 26 lowercase base32 characters from 130 cryptographic random bits (spec §6.1). */
export function generateTaskId(): string {
	const bytes = new Uint8Array(17);
	crypto.getRandomValues(bytes);
	let bits = 0;
	let value = 0;
	let out = '';
	for (let i = 0; i < bytes.length && out.length < 26; i++) {
		value = (value << 8) | (bytes[i] as number);
		bits += 8;
		while (bits >= 5 && out.length < 26) {
			bits -= 5;
			out += BASE32_ALPHABET[(value >>> bits) & 31];
		}
	}
	return `tsk_${out}`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isRunning = (state: KernelTaskState): boolean =>
	state === 'starting' || state === 'working' || state === 'input_required';

const isFinished = (state: KernelTaskState): boolean =>
	state === 'completed' || state === 'failed' || state === 'cancelled';

const isSettledState = (state: KernelTaskState): boolean =>
	isFinished(state) || state === 'unreadable';

function cutStatusMessage(message: unknown): string | undefined {
	if (typeof message !== 'string' || message.length === 0) return undefined;
	return message.slice(0, TASK_STATUS_MESSAGE_MAX);
}

function publicTask(row: StoredTaskV1): TaskRecordV1 {
	return {
		id: row.id,
		instance: row.instance,
		command: row.command,
		state: row.state,
		...(row.statusMessage !== undefined ? { statusMessage: row.statusMessage } : {}),
		startedBy: row.startedBy,
		createdAt: row.createdAt,
		lastReadAt: row.lastReadAt,
		...(row.finishedAt !== undefined ? { finishedAt: row.finishedAt } : {}),
		expiresAt: row.expiresAt,
		...(row.pollIntervalMs !== undefined ? { pollIntervalMs: row.pollIntervalMs } : {}),
		cancelRequested: row.cancelRequested,
	};
}

/** Byte-identical `NOT_FOUND` for unknown id, dropped record, or another caller's task (spec §6.2, §6.7). */
function taskNotFound(): CommandResult<never> {
	return kernelFailure(
		'NOT_FOUND',
		'No such task for this caller',
		"Use task-list to see your tasks. For work you did not start, read its command's task_state command, which the command list shows",
		{ retryable: false, recovery: { kind: 'call', command: 'task-list' } }
	);
}

function taskNotSupported(command: string): CommandResult<never> {
	return kernelFailure(
		'HOST_LOAM_TASK_NOT_SUPPORTED',
		`'${command}' cannot run as a task here`,
		`Call ${command} directly`,
		{ retryable: false }
	);
}

function taskUnreadable(taskState: string | undefined): CommandResult<never> {
	const suggestion = taskState
		? `Read ${taskState} for whether the work runs now and how its latest run ended, before starting it again with task-start`
		: "Read the app's own state for whether the work runs now and how its latest run ended, before starting it again with task-start";
	return kernelFailure(
		'HOST_LOAM_TASK_UNREADABLE',
		'Loam can no longer read this task, and never saw it finish',
		suggestion,
		{ retryable: false }
	);
}

function resultGoneWarning(taskState: string | undefined) {
	return {
		code: 'HOST_LOAM_TASK_RESULT_GONE',
		message: taskState
			? `The instance no longer keeps this task's result; read ${taskState} for whether the work runs now and how its latest run ended`
			: "The instance no longer keeps this task's result; read the app's own state for current state",
	};
}

function startedByOf(context: CommandContext): string {
	const caller = (context as KernelFieldContext).caller;
	if (typeof caller === 'string' && caller.length > 0) return `app:${caller}`;
	if (context.actor?.kind === 'agent') return `agent:${context.actor.id}`;
	return 'person';
}

function isPersonAtShell(context: CommandContext): boolean {
	const caller = (context as KernelFieldContext).caller;
	return caller === undefined && context.actor?.kind !== 'agent';
}

function validCreateTaskInfo(info: McpTaskInfo | undefined): info is McpTaskInfo {
	if (!info || typeof info !== 'object') return false;
	if (typeof info.taskId !== 'string' || info.taskId.length < 1 || info.taskId.length > 128)
		return false;
	if (typeof info.ttlMs !== 'number' || !Number.isSafeInteger(info.ttlMs) || info.ttlMs < 0)
		return false;
	return true;
}

const taskStartInput = z.strictObject({
	command: z.string().check(z.minLength(1), z.maxLength(128)),
	input: z.optional(z.record(z.string(), z.unknown())),
});

const TASK_START_JSON: JsonSchema = {
	type: 'object',
	properties: {
		command: { type: 'string', minLength: 1, maxLength: 128 },
		input: {
			type: 'object',
			propertyNames: { type: 'string' },
			additionalProperties: {},
		} as unknown as JsonSchema,
	},
	required: ['command'],
	additionalProperties: false,
};

const taskRefInput = z.strictObject({
	task: z.string().check(z.minLength(1), z.maxLength(128)),
});

const TASK_REF_JSON: JsonSchema = {
	type: 'object',
	properties: {
		task: { type: 'string', minLength: 1, maxLength: 128 },
	},
	required: ['task'],
	additionalProperties: false,
};

const taskListInput = z.strictObject({
	state: z.optional(z.enum(['running', 'finished', 'unreadable'])),
	instance: z.optional(z.string().check(z.minLength(1), z.maxLength(64))),
	command: z.optional(z.string().check(z.minLength(1), z.maxLength(128))),
	limit: z.optional(z.int().check(z.minimum(1), z.maximum(TASK_LIST_MAX_LIMIT))),
	cursor: z.optional(z.string().check(z.maxLength(128))),
});

const TASK_LIST_JSON: JsonSchema = {
	type: 'object',
	properties: {
		state: { type: 'string', enum: ['running', 'finished', 'unreadable'] },
		instance: { type: 'string', minLength: 1, maxLength: 64 },
		command: { type: 'string', minLength: 1, maxLength: 128 },
		limit: { type: 'integer', minimum: 1, maximum: TASK_LIST_MAX_LIMIT },
		cursor: { type: 'string', maxLength: 128 },
	},
	additionalProperties: false,
};

const taskSettleInput = z.strictObject({
	task: z.string().check(z.minLength(1), z.maxLength(64)),
	instance: z.string().check(z.minLength(1), z.maxLength(64)),
	command: z.string().check(z.minLength(1), z.maxLength(128)),
	state: z.enum(['completed', 'failed', 'cancelled', 'unreadable']),
	mutation: z.optional(z.boolean()),
	scope: z.optional(
		z.strictObject({
			workspace: z.string(),
			project: z.optional(z.string()),
		})
	),
});

const TASK_SETTLE_JSON: JsonSchema = {
	type: 'object',
	properties: {
		task: { type: 'string', minLength: 1, maxLength: 64 },
		instance: { type: 'string', minLength: 1, maxLength: 64 },
		command: { type: 'string', minLength: 1, maxLength: 128 },
		state: { type: 'string', enum: ['completed', 'failed', 'cancelled', 'unreadable'] },
		mutation: { type: 'boolean' },
		scope: {
			type: 'object',
			properties: {
				workspace: { type: 'string' },
				project: { type: 'string' },
			},
			required: ['workspace'],
			additionalProperties: false,
		},
	},
	required: ['task', 'instance', 'command', 'state'],
	additionalProperties: false,
};

export interface CreateTasksDeps {
	deps: LateCommandDeps;
	definitionOf(name: string): AnyZodCommandDefinition | undefined;
}

export function createTasks({ deps, definitionOf }: CreateTasksDeps): TasksRuntime {
	const { store, scope } = deps;
	const workspaceId = () => scope.workspace.id;
	const nowOf = (context?: CommandContext): number =>
		context ? DOCUMENT_KIT.callNow(context) : (deps.clock?.now() ?? Date.now());
	const replaying = () => deps.internals?.replaying === true;

	const putTask = async (row: StoredTaskV1): Promise<void> => {
		const { summary } = await runBatch(store, [
			{ op: 'remove', table: TASK_TABLE, id: row.id },
			{
				op: 'put',
				table: TASK_TABLE,
				id: row.id,
				data: row as unknown as Record<string, unknown>,
			},
		]);
		if (summary.failed > 0) throw new Error(`Could not persist task '${row.id}'`);
	};

	const deleteTask = async (id: string): Promise<void> => {
		await store.remove(TASK_TABLE, id).catch(() => {});
	};

	const allWorkspaceTasks = async (): Promise<StoredTaskV1[]> => {
		const ws = workspaceId();
		const listed = await store.list<StoredTaskV1>(TASK_TABLE);
		return listed.data.filter((row) => row.workspace === ws && TASK_ID_RE.test(row.id));
	};

	const taskStateFor = (instance: string, command: string): string | undefined =>
		deps.apps().taskHost?.(instance)?.taskInfo(command).taskState ??
		deps.apps().owners.get(command)?.taskState;

	/** Per-person and per-task-id mutexes (lock order: person -> task, never reversed). */
	const personLocks = new Map<string, Promise<void>>();
	const taskLocks = new Map<string, Promise<void>>();

	async function withLock<T>(
		locks: Map<string, Promise<void>>,
		key: string,
		fn: () => Promise<T>
	): Promise<T> {
		const prev = locks.get(key) ?? Promise.resolve();
		let release!: () => void;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		const chained = prev.then(() => next);
		locks.set(key, chained);
		await prev;
		try {
			return await fn();
		} finally {
			release();
			if (locks.get(key) === chained) locks.delete(key);
		}
	}

	/** Journal `task-settle` once per record when it first reaches a terminal or `unreadable` state (spec §6.5). */
	async function settleOnce(row: StoredTaskV1): Promise<StoredTaskV1> {
		if (row.settled === true || !isSettledState(row.state)) return row;
		const settledRow: StoredTaskV1 = { ...row, settled: true };
		await putTask(settledRow);
		if (!replaying()) {
			await deps.runBoot('task-settle', {
				task: settledRow.id,
				instance: settledRow.instance,
				command: settledRow.command,
				state: settledRow.state,
				mutation: settledRow.mutation,
				scope: settledRow.scope,
			});
		}
		return settledRow;
	}

	/**
	 * Reconcile one row against `now` (caller MUST hold `taskLocks` for `row.id`):
	 * - past `expiresAt` -> deleted (`undefined`)
	 * - `starting` older than 60 s -> `unreadable` + settled
	 * - running past `upstreamExpiresAt` -> `unreadable` + settled
	 */
	async function reconcileLocked(
		row: StoredTaskV1,
		now: number
	): Promise<StoredTaskV1 | undefined> {
		if (now >= row.expiresAt) {
			await deleteTask(row.id);
			return undefined;
		}
		if (row.state === 'starting' && now - row.createdAt >= TASK_STARTING_TIMEOUT_MS) {
			const next: StoredTaskV1 = { ...row, state: 'unreadable', lastReadAt: now };
			return settleOnce(next);
		}
		if (
			isRunning(row.state) &&
			row.upstreamExpiresAt !== undefined &&
			now >= row.upstreamExpiresAt
		) {
			const next: StoredTaskV1 = { ...row, state: 'unreadable', lastReadAt: now };
			return settleOnce(next);
		}
		return row;
	}

	async function reconcileById(id: string, now: number): Promise<StoredTaskV1 | undefined> {
		return withLock(taskLocks, id, async () => {
			const current = await store.get<StoredTaskV1>(TASK_TABLE, id);
			if (!current || current.workspace !== workspaceId()) return undefined;
			return reconcileLocked(current, now);
		});
	}

	async function reconcileAll(now?: number): Promise<void> {
		const rows = await allWorkspaceTasks();
		if (rows.length === 0) return;
		const at = now ?? nowOf();
		for (const row of rows) {
			await reconcileById(row.id, at);
		}
	}

	/** Ownership & live access check (spec §6.2). */
	function canCallerAccess(row: StoredTaskV1, context: CommandContext): boolean {
		const person = personOf(context as { actor?: AccessActorV1 });
		if (row.person !== person) return false;
		if (!isPersonAtShell(context) && row.startedBy !== startedByOf(context)) return false;
		const specialistTools = (context as unknown as Record<symbol, unknown>)[SPECIALIST_TOOLS] as
			| ReadonlySet<string>
			| undefined;
		if (specialistTools !== undefined && !specialistTools.has(row.command)) return false;
		if (!scope.allows(context.actor as AccessActorV1, row.scope)) return false;
		const host = deps.apps().taskHost?.(row.instance);
		if (!host) return false;
		return host.canReadScope(row.scope, context.actor);
	}

	/** Steps 1–4 of spec §6.3. Shared by `copilot/enforce.ts` and `task-start`. */
	async function preflight(
		rawInput: unknown,
		context: CommandContext
	): Promise<TaskPreflightSuccess | { ok: false; result: CommandResult<never> }> {
		const arg = isRecord(rawInput) ? rawInput : {};
		const commandName = typeof arg.command === 'string' ? arg.command : '';
		const cmdInput = isRecord(arg.input) ? arg.input : {};
		const apps = deps.apps();
		const owner = apps.owners.get(commandName);
		const definition = definitionOf(commandName);
		const caller = (context as KernelFieldContext).caller;

		// Step 1: Command exists and is exposed to caller's interface.
		if (INTERNAL_COMMANDS.includes(commandName)) {
			if (caller === undefined && deps.registryLookupRefusal) {
				const iface = context.interface === 'agent' ? 'agent' : 'palette';
				const ref = await deps.registryLookupRefusal(iface, commandName);
				if (ref) return { ok: false, result: ref };
			}
			return {
				ok: false,
				result: kernelFailure(
					'COMMAND_NOT_FOUND',
					`Command '${commandName}' not found`,
					'List available commands first'
				),
			};
		}
		if (caller === undefined) {
			const iface = context.interface === 'agent' ? 'agent' : 'palette';
			if (deps.registryLookupRefusal) {
				const ref = await deps.registryLookupRefusal(iface, commandName);
				if (ref) return { ok: false, result: ref };
			} else {
				if (!definition) {
					return {
						ok: false,
						result: kernelFailure(
							'COMMAND_NOT_FOUND',
							`Command '${commandName}' not found`,
							'List available commands first'
						),
					};
				}
				if (iface === 'agent' && definition.expose?.agent === false) {
					return {
						ok: false,
						result: failure({
							code: 'COMMAND_NOT_EXPOSED',
							message: `Command '${commandName}' is not exposed to agent`,
							suggestion: 'Check the command exposure settings',
							retryable: false,
							recovery: { kind: 'external' },
						}),
					};
				}
				if (iface === 'palette' && definition.expose?.palette === false) {
					return {
						ok: false,
						result: failure({
							code: 'COMMAND_NOT_EXPOSED',
							message: `Command '${commandName}' is not exposed to palette`,
							suggestion: 'Check the command exposure settings',
							retryable: false,
							recovery: { kind: 'external' },
						}),
					};
				}
			}
		} else if (!definition) {
			return {
				ok: false,
				result: kernelFailure(
					'COMMAND_NOT_FOUND',
					`Command '${commandName}' not found`,
					'List available commands first'
				),
			};
		}
		// Shell command, worker app, native or view app -> HOST_LOAM_TASK_NOT_SUPPORTED.
		if (!owner?.recorded) {
			return { ok: false, result: taskNotSupported(commandName) };
		}

		// Step 2: Caller's grants (app [[calls]] grant + expose.apps; specialist tools checked in delegations.ts).
		if (typeof caller === 'string') {
			const granted = owner.apps === true && apps.callsGranted?.(caller, commandName) === true;
			if (!granted) {
				return {
					ok: false,
					result: kernelFailure(
						'CALL_NOT_GRANTED',
						`App '${caller}' is not granted to call '${commandName}'`,
						`Declare '${commandName}' under [[calls]] in ${caller}'s manifest and expose it to apps`
					),
				};
			}
		}

		// Step 3: Scope, enablement, archive and mapped space pin.
		const callScope: ScopeV1 = (context as KernelFieldContext).scope ?? {
			workspace: workspaceId(),
		};
		if (!scope.allows(context.actor as AccessActorV1, callScope)) {
			return { ok: false, result: DOCUMENT_KIT.projectNotFound() };
		}
		const disabled = disabledRefusal(scope, owner.instance);
		if (disabled) return { ok: false, result: disabled };
		const host = apps.taskHost?.(owner.instance);
		if (!host) return { ok: false, result: taskNotSupported(commandName) };
		const scoped = host.checkScopeAndPin(commandName, cmdInput, context);
		if (!scoped.ok) return scoped;
		const openRefusal = canOpen(apps, scope, owner.instance, callScope.project);
		if (openRefusal) return { ok: false, result: openRefusal };
		const info = host.taskInfo(commandName);
		if (callScope.project !== undefined && info.mutation) {
			const proj = scope.projects.get(callScope.project);
			if (proj?.status === 'archived') {
				return { ok: false, result: archivedRefusal(proj) };
			}
		}

		// Step 4: Whether it can be a task.
		if (!info.eligible) {
			return { ok: false, result: taskNotSupported(commandName) };
		}

		return {
			ok: true,
			command: commandName,
			input: cmdInput,
			pinnedInput: scoped.input,
			instance: owner.instance,
			host,
			mutation: info.mutation,
			...(info.taskState !== undefined ? { taskState: info.taskState } : {}),
		};
	}

	const taskStart = DOCUMENT_KIT.define<typeof taskStartInput, unknown>({
		name: 'task-start',
		title: 'Start a long-running command as a task',
		description:
			"Start a mounted command that declares task support ('optional' or 'required' in the command list) as a background MCP task; check taskState on the command list for the command that reads its work state",
		category: 'task',
		mutation: true,
		expose: SHELL_EXPOSE,
		input: taskStartInput,
		jsonSchema: TASK_START_JSON,
		async handler(input, context) {
			const pre = await preflight(input, context);
			if (!pre.ok) return pre.result;
			const now = nowOf(context);
			const person = personOf(context as { actor?: AccessActorV1 });
			const startedBy = startedByOf(context);
			const callScope: ScopeV1 = (context as KernelFieldContext).scope ?? {
				workspace: workspaceId(),
			};

			// Steps 6 & 7: Bounds (spec §6.4) + write `starting` record under per-person lock BEFORE `callToolAsTask`.
			const reserved = await withLock(
				personLocks,
				person,
				async (): Promise<
					{ ok: true; id: string } | { ok: false; result: CommandResult<never> }
				> => {
					const all = await allWorkspaceTasks();
					const mine: StoredTaskV1[] = [];
					for (const row of all) {
						if (row.person !== person) continue;
						const kept = await reconcileById(row.id, now);
						if (kept) mine.push(kept);
					}
					const runningOnInstance = mine.filter(
						(row) => row.instance === pre.instance && isRunning(row.state)
					);
					if (runningOnInstance.length >= TASK_MAX_RUNNING_PER_INSTANCE) {
						return {
							ok: false,
							result: kernelFailure(
								'RATE_LIMITED',
								`At most ${TASK_MAX_RUNNING_PER_INSTANCE} running tasks per person on '${pre.instance}'`,
								'Use task-list, and wait for one to finish',
								{ retryable: true }
							),
						};
					}
					if (mine.length >= TASK_MAX_PER_PERSON) {
						const evictable = mine
							.filter((row) => !isRunning(row.state))
							.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
						const oldest = evictable[0];
						if (!oldest) {
							return {
								ok: false,
								result: kernelFailure(
									'RATE_LIMITED',
									`At most ${TASK_MAX_PER_PERSON} tasks per person in this workspace`,
									'Use task-list, and wait for one to finish',
									{ retryable: true }
								),
							};
						}
						await withLock(taskLocks, oldest.id, () => deleteTask(oldest.id));
					}

					const id = generateTaskId();
					const starting: StoredTaskV1 = {
						id,
						workspace: workspaceId(),
						scope: { ...callScope },
						person,
						startedBy,
						instance: pre.instance,
						command: pre.command,
						mutation: pre.mutation,
						state: 'starting',
						createdAt: now,
						lastReadAt: now,
						expiresAt: now + TASK_RETENTION_MS,
						cancelRequested: false,
					};
					try {
						await putTask(starting);
					} catch {
						return {
							ok: false,
							result: failure({
								code: 'INTERNAL_ERROR',
								message: 'Could not write the task record before starting the task',
								suggestion: 'Try again; nothing was sent to the instance',
								retryable: true,
							}),
						};
					}
					return { ok: true, id };
				}
			);
			if (!reserved.ok) return reserved.result;
			const { id } = reserved;

			const dropUnsettledStarting = async (): Promise<void> => {
				await withLock(taskLocks, id, async () => {
					const current = await store.get<StoredTaskV1>(TASK_TABLE, id);
					if (current && current.settled !== true) await deleteTask(id);
				});
			};

			const started = await pre.host.startTask(pre.command, pre.pinnedInput, context);
			if (!started.ok) {
				await dropUnsettledStarting();
				return started.result;
			}
			if (started.kind === 'inline') {
				await dropUnsettledStarting();
				if (!started.result.success) return started.result;
				return success({ result: started.result });
			}

			const info = started.task;
			if (!validCreateTaskInfo(info)) {
				const rawId = (info as { taskId?: unknown } | undefined)?.taskId;
				if (typeof rawId === 'string' && rawId.length > 0 && rawId.length <= 128) {
					await pre.host.cancelTask(rawId).catch(() => {});
				}
				await dropUnsettledStarting();
				return kernelFailure(
					'MOUNT_RESULT_INVALID',
					'The server returned a malformed task handle',
					"Report this to the server's owner"
				);
			}

			return withLock(taskLocks, id, async () => {
				const current = await store.get<StoredTaskV1>(TASK_TABLE, id);
				if (current?.state !== 'starting' || current.settled === true) {
					await pre.host.cancelTask(info.taskId).catch(() => {});
					return taskUnreadable(pre.taskState);
				}
				const afterNow = nowOf(context);
				const createdMs = info.createdAt ? Date.parse(info.createdAt) : Number.NaN;
				const baseCreated = Number.isFinite(createdMs) ? createdMs : afterNow;
				const statusMessage = cutStatusMessage(info.statusMessage);
				const working: StoredTaskV1 = {
					...current,
					upstream: info.taskId,
					state: 'working',
					lastReadAt: afterNow,
					upstreamExpiresAt: baseCreated + info.ttlMs,
					...(statusMessage !== undefined ? { statusMessage } : {}),
					...(typeof info.pollIntervalMs === 'number' && info.pollIntervalMs > 0
						? { pollIntervalMs: info.pollIntervalMs }
						: {}),
				};
				try {
					await putTask(working);
				} catch {
					await pre.host.cancelTask(info.taskId).catch(() => {});
					await deleteTask(id);
					return failure({
						code: 'INTERNAL_ERROR',
						message: 'Could not save the started task record, so the upstream task was cancelled',
						suggestion: 'Try starting the task again',
						retryable: true,
					});
				}
				return success({ task: publicTask(working) });
			});
		},
	});

	const taskGet = DOCUMENT_KIT.define<typeof taskRefInput, unknown>({
		name: 'task-get',
		title: 'Read a task status or result',
		description:
			"Read a task by its Loam id; wait at least pollIntervalMs between reads while it runs (faster reads answer from the cached record). For a task you did not start or cannot read, call the command's taskState command shown in the command list",
		category: 'task',
		mutation: false,
		expose: SHELL_EXPOSE,
		input: taskRefInput,
		jsonSchema: TASK_REF_JSON,
		async handler(input, context) {
			if (!TASK_ID_RE.test(input.task)) return taskNotFound();
			return withLock(taskLocks, input.task, async () => {
				const raw = await store.get<StoredTaskV1>(TASK_TABLE, input.task);
				if (!raw || raw.workspace !== workspaceId()) return taskNotFound();
				const now = nowOf(context);
				const row = await reconcileLocked(raw, now);
				if (!row) return taskNotFound();
				if (!canCallerAccess(row, context)) return taskNotFound();
				const taskState = taskStateFor(row.instance, row.command);

				// Case 1: starting (< 60 s, reconciled above).
				if (row.state === 'starting') {
					return success({ task: publicTask(row) });
				}
				// Case 4: unreadable (or running past upstreamExpiresAt, reconciled above).
				if (row.state === 'unreadable') {
					return taskUnreadable(taskState);
				}
				// Case 3: finished and past upstreamExpiresAt.
				if (
					isFinished(row.state) &&
					row.upstreamExpiresAt !== undefined &&
					now >= row.upstreamExpiresAt
				) {
					if (row.state === 'completed' || row.state === 'failed') {
						return success({ task: publicTask(row) }, { warnings: [resultGoneWarning(taskState)] });
					}
					return success({ task: publicTask(row) });
				}
				// Case 2: running and read less than pollIntervalMs ago.
				if (
					isRunning(row.state) &&
					row.pollIntervalMs !== undefined &&
					row.pollIntervalMs > 0 &&
					now - row.lastReadAt < row.pollIntervalMs
				) {
					return success({ task: publicTask(row) });
				}

				// Otherwise send getTask (10 s deadline).
				const host = deps.apps().taskHost?.(row.instance);
				if (!host || !row.upstream) {
					const next: StoredTaskV1 = { ...row, state: 'unreadable', lastReadAt: now };
					await settleOnce(next);
					return taskUnreadable(taskState);
				}
				const got = await host.getTask(row.upstream, context.signal);
				if (!got.ok) {
					if (got.unknown) {
						if (isFinished(row.state)) {
							const tightened: StoredTaskV1 = {
								...row,
								lastReadAt: now,
								upstreamExpiresAt:
									row.upstreamExpiresAt !== undefined ? Math.min(row.upstreamExpiresAt, now) : now,
							};
							await putTask(tightened);
							if (row.state === 'completed' || row.state === 'failed') {
								return success(
									{ task: publicTask(tightened) },
									{ warnings: [resultGoneWarning(taskState)] }
								);
							}
							return success({ task: publicTask(tightened) });
						}
						const unreadable: StoredTaskV1 = { ...row, state: 'unreadable', lastReadAt: now };
						await settleOnce(unreadable);
						return taskUnreadable(taskState);
					}
					return got.result;
				}

				const { state, parsedResult } = got;
				const statusMessage = cutStatusMessage(state.statusMessage);
				const finishedNow = isFinished(state.status);
				const finishedAt = finishedNow ? (row.finishedAt ?? now) : row.finishedAt;
				let upstreamExpiresAt = row.upstreamExpiresAt;
				if (
					typeof state.ttlMs === 'number' &&
					Number.isSafeInteger(state.ttlMs) &&
					state.ttlMs >= 0
				) {
					const parsedCreated =
						typeof state.createdAt === 'string' ? Date.parse(state.createdAt) : Number.NaN;
					const baseCreated = Number.isFinite(parsedCreated) ? parsedCreated : row.createdAt;
					const candidate = baseCreated + state.ttlMs;
					if (finishedNow) {
						upstreamExpiresAt =
							upstreamExpiresAt !== undefined ? Math.min(upstreamExpiresAt, candidate) : candidate;
					} else if (upstreamExpiresAt === undefined) {
						upstreamExpiresAt = candidate;
					}
				}
				let next: StoredTaskV1 = {
					...row,
					state: state.status,
					...(statusMessage !== undefined ? { statusMessage } : {}),
					lastReadAt: now,
					...(finishedAt !== undefined ? { finishedAt } : {}),
					...(upstreamExpiresAt !== undefined ? { upstreamExpiresAt } : {}),
					...(typeof state.pollIntervalMs === 'number' && state.pollIntervalMs > 0
						? { pollIntervalMs: state.pollIntervalMs }
						: {}),
				};
				if (finishedNow) {
					next = await settleOnce(next);
				} else {
					await putTask(next);
				}

				if (state.status === 'input_required') {
					return success(
						{ task: publicTask(next) },
						{
							reasoning: 'This task is waiting on a question Loam cannot answer',
							suggestions: ['Cancel it with task-cancel'],
						}
					);
				}
				if (state.status === 'completed' || state.status === 'failed') {
					return success({ task: publicTask(next), result: parsedResult });
				}
				return success({ task: publicTask(next) });
			});
		},
	});

	const taskList = DOCUMENT_KIT.define<typeof taskListInput, unknown>({
		name: 'task-list',
		title: 'List tasks',
		description: 'List your tasks in this workspace from Loam records, newest first',
		category: 'task',
		mutation: false,
		expose: SHELL_EXPOSE,
		input: taskListInput,
		jsonSchema: TASK_LIST_JSON,
		async handler(input, context) {
			let cursorAt: number | undefined;
			let cursorId: string | undefined;
			if (input.cursor !== undefined) {
				const match = CURSOR_RE.exec(input.cursor);
				if (!match) {
					return kernelFailure(
						'VALIDATION_ERROR',
						'Invalid task-list cursor',
						'Pass the nextCursor returned by a previous task-list call'
					);
				}
				cursorAt = Number(match[1]);
				cursorId = match[2];
			}
			const now = nowOf(context);
			const rows = await allWorkspaceTasks();
			const visible: StoredTaskV1[] = [];
			for (const raw of rows) {
				const row = await reconcileById(raw.id, now);
				if (!row) continue;
				if (!canCallerAccess(row, context)) continue;
				if (input.instance !== undefined && row.instance !== input.instance) continue;
				if (input.command !== undefined && row.command !== input.command) continue;
				if (input.state === 'running' && !isRunning(row.state)) continue;
				if (input.state === 'finished' && !isFinished(row.state)) continue;
				if (input.state === 'unreadable' && row.state !== 'unreadable') continue;
				visible.push(row);
			}
			visible.sort((a, b) => b.createdAt - a.createdAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));
			const afterCursor =
				cursorAt !== undefined && cursorId !== undefined
					? visible.filter(
							(row) => row.createdAt < cursorAt || (row.createdAt === cursorAt && row.id < cursorId)
						)
					: visible;
			const limit = input.limit ?? TASK_LIST_DEFAULT_LIMIT;
			const page = afterCursor.slice(0, limit);
			const hasMore = afterCursor.length > limit;
			const last = page.at(-1);
			return success({
				tasks: page.map(publicTask),
				...(hasMore && last ? { nextCursor: `v1.${last.createdAt}.${last.id}` } : {}),
			});
		},
	});

	const taskCancel = DOCUMENT_KIT.define<typeof taskRefInput, unknown>({
		name: 'task-cancel',
		title: 'Cancel a running task',
		description: 'Ask the instance to cancel a running task by its Loam id',
		category: 'task',
		mutation: true,
		expose: SHELL_EXPOSE,
		input: taskRefInput,
		jsonSchema: TASK_REF_JSON,
		async handler(input, context) {
			if (!TASK_ID_RE.test(input.task)) return taskNotFound();
			return withLock(taskLocks, input.task, async () => {
				const raw = await store.get<StoredTaskV1>(TASK_TABLE, input.task);
				if (!raw || raw.workspace !== workspaceId()) return taskNotFound();
				const now = nowOf(context);
				const row = await reconcileLocked(raw, now);
				if (!row) return taskNotFound();
				if (!canCallerAccess(row, context)) return taskNotFound();
				const taskState = taskStateFor(row.instance, row.command);

				if (row.state === 'unreadable') return taskUnreadable(taskState);
				if (isFinished(row.state)) return success({ task: publicTask(row) });
				if (row.state === 'starting') {
					return success(
						{ task: publicTask(row) },
						{
							suggestions: [
								'This task is still starting; call task-cancel again once it is working',
							],
						}
					);
				}
				if (!row.upstream) {
					const unreadable: StoredTaskV1 = { ...row, state: 'unreadable', lastReadAt: now };
					await settleOnce(unreadable);
					return taskUnreadable(taskState);
				}

				const host = deps.apps().taskHost?.(row.instance);
				if (!host) {
					const unreadable: StoredTaskV1 = { ...row, state: 'unreadable', lastReadAt: now };
					await settleOnce(unreadable);
					return taskUnreadable(taskState);
				}
				const cancelled = await host.cancelTask(row.upstream, context.signal);
				if (!cancelled.ok) {
					if (cancelled.unknown) {
						const unreadable: StoredTaskV1 = { ...row, state: 'unreadable', lastReadAt: now };
						await settleOnce(unreadable);
						return taskUnreadable(taskState);
					}
					return cancelled.result;
				}

				const returned = cancelled.state;
				const nextStatus = isMcpTaskStatus(returned?.status) ? returned.status : row.state;
				const statusMessage = cutStatusMessage(returned?.statusMessage) ?? row.statusMessage;
				const endedNow = isFinished(nextStatus);
				const finishedAt = endedNow ? (row.finishedAt ?? now) : row.finishedAt;
				let upstreamExpiresAt = row.upstreamExpiresAt;
				if (
					endedNow &&
					typeof returned?.ttlMs === 'number' &&
					Number.isSafeInteger(returned.ttlMs) &&
					returned.ttlMs >= 0
				) {
					const parsedCreated =
						typeof returned.createdAt === 'string' ? Date.parse(returned.createdAt) : Number.NaN;
					const baseCreated = Number.isFinite(parsedCreated) ? parsedCreated : row.createdAt;
					const candidate = baseCreated + returned.ttlMs;
					upstreamExpiresAt =
						upstreamExpiresAt !== undefined ? Math.min(upstreamExpiresAt, candidate) : candidate;
				}
				let next: StoredTaskV1 = {
					...row,
					cancelRequested: true,
					state: nextStatus,
					...(statusMessage !== undefined ? { statusMessage } : {}),
					lastReadAt: now,
					...(finishedAt !== undefined ? { finishedAt } : {}),
					...(upstreamExpiresAt !== undefined ? { upstreamExpiresAt } : {}),
				};
				if (endedNow) {
					next = await settleOnce(next);
				} else {
					await putTask(next);
				}
				return success({ task: publicTask(next) });
			});
		},
	});

	const settleCommand = DOCUMENT_KIT.define<typeof taskSettleInput, unknown>({
		name: 'task-settle',
		title: 'Settle a finished or unreadable task',
		description:
			'Internal boot-only settle entry for a task reaching a finished or unreadable state',
		category: 'task',
		mutation: true,
		input: taskSettleInput,
		jsonSchema: TASK_SETTLE_JSON,
		async handler(input) {
			return success({
				task: input.task,
				instance: input.instance,
				command: input.command,
				state: input.state,
			});
		},
	});

	async function cancelPreflight(
		rawInput: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined> {
		const id = isRecord(rawInput) && typeof rawInput.task === 'string' ? rawInput.task : '';
		if (!TASK_ID_RE.test(id)) return taskNotFound();
		const now = nowOf(context);
		const row = await reconcileById(id, now);
		if (!row || row.workspace !== workspaceId() || !canCallerAccess(row, context)) {
			return taskNotFound();
		}
		if (row.state === 'unreadable') {
			return taskUnreadable(taskStateFor(row.instance, row.command));
		}
		return undefined;
	}

	return {
		commands: [taskStart, taskGet, taskList, taskCancel] as unknown as ZodCommandDefinition[],
		settleCommand: settleCommand as unknown as ZodCommandDefinition,
		preflight,
		async preflightCommand(command, context) {
			const pre = await preflight({ command, input: {} }, context);
			return pre.ok ? undefined : pre.result;
		},
		cancelPreflight,
		reconcile: reconcileAll,
	};
}
