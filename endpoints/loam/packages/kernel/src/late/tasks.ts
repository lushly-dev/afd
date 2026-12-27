/**
 * @fileoverview Kernel MCP Tasks (Mail F8, spec §6): the `task` store table, `task-start`, `task-get`, `task-list`,
 * `task-cancel`, and `BOOT_ONLY` `task-settle`. Keeps the upstream id strictly private to the store, enforces caller
 * ownership (§6.2), decision order (§6.3), bounds & retention (§6.4), polling cache & unreadability (§6.5), and
 * journals `task-settle` once per task at its first terminal or `unreadable` state so `events.ts` projects
 * `mount-mutated` for mutation tasks and nothing for reads. What the first four run is `task-runs.ts`, loaded with the
 * first of them, or once a mounted app is open; the rows are `task-rows.ts`, which a boot settles by itself.
 */

import {
	type CommandContext,
	type CommandResult,
	type JsonSchema,
	success,
} from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import * as z from 'zod/mini';
import type { MountedTaskHostV1 } from '../apps-runtime.js';
import { SHELL_EXPOSE } from '../commands.js';
import type { ScopeV1 } from '../scope/records.js';
import type { McpTaskStatus } from '../types.js';
import { DOCUMENT_KIT } from './command-kit.js';
import type { LateCommandDeps } from './index.js';
import { onDemand } from './on-demand.js';
import { createTaskRows, TASK_TABLE } from './task-rows.js';
import type { TaskRuns } from './task-runs.js';

export { TASK_TABLE };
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

export type TaskPreflight = TaskPreflightSuccess | { ok: false; result: CommandResult<never> };

export interface TasksRuntime {
	/** The four a caller may run, and `task-settle`, which only the kernel's own boot does. */
	readonly commands: readonly ZodCommandDefinition[];
	/** Load what they run before it is asked for, where a mounted app may start a task. */
	begin(): void;
	/**
	 * Why `command` cannot run yet, asked before an approval or a suggestion of it is used up; undefined at once where
	 * nothing is waited for: they are here, or it needs none of them.
	 */
	unready(
		command: string,
		context: CommandContext
	): Promise<CommandResult<never> | undefined> | undefined;
	/** Steps 1–4 of spec §6.3, shared with `copilot/enforce.ts` so nothing confirms before eligibility. */
	preflight(input: unknown, context: CommandContext): Promise<TaskPreflight>;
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

const taskStartInput = z.strictObject({
	command: z.string().check(z.minLength(1), z.maxLength(128)),
	input: z.optional(z.record(z.string(), z.unknown())),
});

export type TaskStartInput = z.infer<typeof taskStartInput>;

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

export type TaskRefInput = z.infer<typeof taskRefInput>;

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

export type TaskListInput = z.infer<typeof taskListInput>;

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
	const rows = createTaskRows(deps);
	/** One for the kernel, whose locks every call shares. */
	const runtime = onDemand(deps, async () => {
		const { createTaskRuns } = await import('./task-runs.js');
		return createTaskRuns({ deps, definitionOf }, rows);
	});
	/** Why a call cannot use them, or undefined once they are here. `opens`: see `OnDemand`. */
	const unready = async (
		context: CommandContext,
		opens: boolean
	): Promise<CommandResult<never> | undefined> =>
		(await runtime.wait(context, opens)) ??
		(runtime.made ? undefined : DOCUMENT_KIT.notLoaded(context, 'Background tasks'));
	/** What `use` answers once they are here, or `refused` where the call may not go on. */
	const using = async <T>(
		context: CommandContext,
		use: (runs: TaskRuns) => Promise<T>,
		refused: (refusal: CommandResult<never>) => T,
		opens = false
	): Promise<T> => {
		const refusal = runtime.made ? undefined : await unready(context, opens);
		return refusal ? refused(refusal) : use(runtime.made as TaskRuns);
	};
	const run = (
		context: CommandContext,
		use: (runs: TaskRuns) => Promise<CommandResult<unknown>>
	): Promise<CommandResult<unknown>> => using(context, use, (refusal) => refusal);

	const preflight = (
		input: unknown,
		context: CommandContext,
		opens?: boolean
	): Promise<TaskPreflight> =>
		using<TaskPreflight>(
			context,
			(runs) => runs.preflight(input, context),
			(result) => ({ ok: false, result }),
			opens
		);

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
		handler: (input, context) => run(context, (runs) => runs.start(input, context)),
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
		handler: (input, context) => run(context, (runs) => runs.get(input, context)),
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
			// With none the caller may see, a page that never starts one loads no more, and nothing says others have any.
			if (input.cursor === undefined) {
				const all = await rows.allWorkspaceTasks();
				if (!all.some((row) => rows.canCallerAccess(row, context))) {
					if (all.length > 0) await rows.reconcile(DOCUMENT_KIT.callNow(context));
					return success({ tasks: [] });
				}
			}
			return run(context, (runs) => runs.list(input, context));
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
		handler: (input, context) => run(context, (runs) => runs.cancel(input, context)),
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

	return {
		commands: [
			taskStart,
			taskGet,
			taskList,
			taskCancel,
			settleCommand,
		] as unknown as ZodCommandDefinition[],
		begin() {
			if (deps.apps().mountedInstances().length > 0) runtime.begin();
		},
		unready: (command, context) =>
			runtime.made || !command.startsWith('task-') ? undefined : unready(context, false),
		preflight: (input, context) => preflight(input, context),
		async preflightCommand(command, context) {
			const pre = await preflight({ command, input: {} }, context, true);
			return pre.ok ? undefined : pre.result;
		},
		cancelPreflight: (input, context) =>
			using<CommandResult<never> | undefined>(
				context,
				(runs) => runs.cancelPreflight(input, context),
				(refusal) => refusal
			),
		reconcile: rows.reconcile,
	};
}
