/**
 * @fileoverview The rows of the `task` table: read, written under each task's lock, and settled where Loam can no
 * longer read one (Mail F8, spec §6.3 to §6.5). Apart from what the commands run (`task-runs.ts`), which loads on
 * demand, so a boot settles the tasks left behind without waiting for that.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import { runBatch } from '@lushly-dev/local-db';
import type { KernelFieldContext } from '../context-fields.js';
import { type AccessActorV1, personOf } from '../scope/access.js';
import type { LateCommandDeps } from './index.js';
import type { KernelTaskState, StoredTaskV1 } from './tasks.js';

export const TASK_TABLE = 'task';
const TASK_STARTING_TIMEOUT_MS = 60_000;
export const TASK_ID_RE = /^tsk_[a-z2-7]{26}$/;

const SPECIALIST_TOOLS = Symbol.for('dev.loam/specialist-tools');

export const isRunning = (state: KernelTaskState): boolean =>
	state === 'starting' || state === 'working' || state === 'input_required';

export const isFinished = (state: KernelTaskState): boolean =>
	state === 'completed' || state === 'failed' || state === 'cancelled';

export const isSettledState = (state: KernelTaskState): boolean =>
	isFinished(state) || state === 'unreadable';

export function startedByOf(context: CommandContext): string {
	const caller = (context as KernelFieldContext).caller;
	if (typeof caller === 'string' && caller.length > 0) return `app:${caller}`;
	if (context.actor?.kind === 'agent') return `agent:${context.actor.id}`;
	return 'person';
}

function isPersonAtShell(context: CommandContext): boolean {
	const caller = (context as KernelFieldContext).caller;
	return caller === undefined && context.actor?.kind !== 'agent';
}

/** Run `fn` once every earlier one under `key` has ended. */
export async function withLock<T>(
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

export type TaskRows = ReturnType<typeof createTaskRows>;

export function createTaskRows(deps: LateCommandDeps) {
	const { store, scope } = deps;
	/** One for each task, held by whoever reads its row to write it. */
	const taskLocks = new Map<string, Promise<void>>();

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
		const ws = deps.scope.workspace.id;
		const listed = await store.list<StoredTaskV1>(TASK_TABLE);
		return listed.data.filter((row) => row.workspace === ws && TASK_ID_RE.test(row.id));
	};

	/** Journal `task-settle` once per record when it first reaches a terminal or `unreadable` state (spec §6.5). */
	async function settleOnce(row: StoredTaskV1): Promise<StoredTaskV1> {
		if (row.settled === true || !isSettledState(row.state)) return row;
		const settledRow: StoredTaskV1 = { ...row, settled: true };
		await putTask(settledRow);
		if (deps.internals?.replaying !== true) {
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
			// Nothing is written once the workspace has closed.
			if (deps.disposed?.()) return undefined;
			if (!current || current.workspace !== deps.scope.workspace.id) return undefined;
			return reconcileLocked(current, now);
		});
	}

	/** Every row of the workspace, as it opens. */
	async function reconcile(now?: number): Promise<void> {
		const rows = await allWorkspaceTasks();
		if (rows.length === 0) return;
		const at = now ?? deps.clock?.now() ?? Date.now();
		for (const row of rows) await reconcileById(row.id, at);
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

	return {
		taskLocks,
		putTask,
		deleteTask,
		allWorkspaceTasks,
		settleOnce,
		reconcileLocked,
		reconcileById,
		reconcile,
		canCallerAccess,
	};
}
