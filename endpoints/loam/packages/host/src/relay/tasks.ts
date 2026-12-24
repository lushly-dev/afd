/**
 * @fileoverview Hosted relay MCP Tasks persistence, hashing, validation and per-person bounds
 * (Mail tasks/spec.md §7.3, R-T3, R-T4, R-T5, R-T8).
 *
 * The relay stores only the SHA-256 hash of each upstream task id in the hosted server's store
 * (`loam.sqlite`), never the raw id, so a store dump, WAL or log never leaks an upstream id.
 * Each row binds the task to its person, decided scope, effective command and calling app, and
 * bounds each person to at most 8 unexpired running tasks per instance (`429 RATE_LIMITED`).
 */

import { createHash } from 'node:crypto';
import { hasDeclaredPreview, type ScopeV1 } from '@lushly-dev/loam-kernel/mounted';
import { type DataAdapter, runBatch } from '@lushly-dev/local-db';
import type { RpcResponse } from './answer.js';
import { isRecord, isValidTaskId, TASK_ID_PATTERN } from './message.js';

export { hasDeclaredPreview, isValidTaskId, TASK_ID_PATTERN };

/** Store table in the hosted server's store holding hashed relay task ownership rows. */
export const RELAY_TASK_TABLE = 'relay-task';

/** Maximum unexpired running tasks a person may hold on one mounted instance (§6.4, §7.3 step 3). */
export const RELAY_TASK_MAX_RUNNING = 8;

/** Maximum lifetime of a relay task row: 24 hours from creation (§7.3 step 4, R-T4). */
export const RELAY_TASK_MAX_TTL_MS = 24 * 60 * 60 * 1000;

/** Minimum and maximum character length of a wire MCP task id (§7.3 steps 1 and 4). */
export const TASK_ID_MIN = 1;
export const TASK_ID_MAX = 128;

export type RelayTaskState = 'running' | 'finished' | 'ended';

const STATE_RANK: Readonly<Record<RelayTaskState, number>> = {
	running: 0,
	finished: 1,
	ended: 2,
};

/** One hashed task ownership row stored by the hosted relay (§7.3 step 4). */
export interface RelayTaskRow {
	/** Primary key: `${instance}:${taskHash}` (never contains the raw upstream id). */
	id: string;
	instance: string;
	/** Hex-encoded SHA-256 digest of the upstream task id. */
	taskHash: string;
	person: string;
	scope?: ScopeV1;
	/** Effective command tool name (`CatalogCommandV1.tool`). */
	command: string;
	/** `dev.loam/caller` app instance id when the creating call named one, else omitted. */
	caller?: string;
	state: RelayTaskState;
	/** Epoch ms when the row was recorded (used to cap subsequent `ttlMs` updates at 24 h). */
	createdAt: number;
	/** Epoch ms when the row expires (moves with `ttlMs`, never past `createdAt + 24 h`). */
	expiresAt: number;
}

const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled']);

/** Hex SHA-256 of an upstream task id. */
export function hashTaskId(taskId: string): string {
	return createHash('sha256').update(taskId).digest('hex');
}

/** Primary key in {@link RELAY_TASK_TABLE} for `(instance, taskHash)`. */
export function relayTaskKey(instance: string, taskHash: string): string {
	return `${instance}:${taskHash}`;
}

/** Whether `value` is a safe non-negative integer `ttlMs`. */
export function isValidTtlMs(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Checks a `resultType: "task"` payload from an upstream `tools/call` answer (§7.3 step 4, R-T4).
 * Returns `null` when the answer is NOT a task creation result (e.g. an inline `CallToolResult`).
 */
export function checkCreateTaskResult(
	result: unknown
): { ok: true; taskId: string; ttlMs: number } | { ok: false; cancelId?: string } | null {
	if (!isRecord(result) || result.resultType !== 'task') return null;
	const taskId = result.taskId;
	const ttlMs = result.ttlMs;
	if (isValidTaskId(taskId) && isValidTtlMs(ttlMs)) {
		return { ok: true, taskId, ttlMs };
	}
	return isValidTaskId(taskId) ? { ok: false, cancelId: taskId } : { ok: false };
}

/** Reserved in-flight slot for creating a task on one `(person, instance)`. */
export interface RelayTaskSlot {
	/**
	 * Atomically persists the newly created `'running'` row and releases the in-flight reservation
	 * under the per-instance lock so a concurrent `reserveSlot` never double-counts row + `inFlight`.
	 */
	commit(input: {
		taskId: string;
		scope?: ScopeV1;
		command: string;
		caller?: string;
		ttlMs: number;
	}): Promise<RelayTaskRow>;
	/** Releases an uncommitted in-flight slot (idempotent; no-op after `commit` succeeds). */
	release(): void;
}

export interface RelayTasks {
	/**
	 * Atomically prunes expired/ended rows for `instance`, checks the 8-running-per-person-per-instance
	 * bound, and reserves one in-flight creation slot. Returns `undefined` when at the bound.
	 */
	reserveSlot(person: string, instance: string): Promise<RelayTaskSlot | undefined>;
	/** Persists a hashed ownership row for a newly created task before any status is sent. */
	recordCreated(input: {
		instance: string;
		taskId: string;
		person: string;
		scope?: ScopeV1;
		command: string;
		caller?: string;
		ttlMs: number;
	}): Promise<RelayTaskRow>;
	/**
	 * Looks up an active (unexpired, non-ended) task row owned by `person` on `instance`, pruning
	 * expired or ended rows it encounters. Returns `undefined` for an unknown, expired, ended or
	 * foreign-person id.
	 */
	lookup(instance: string, taskId: string, person: string): Promise<RelayTaskRow | undefined>;
	/**
	 * Updates a row after an upstream `tasks/get` or `tasks/cancel` answer under the per-instance
	 * lock with monotonic state transitions (`running` -> `finished` -> `ended`): moves `expiresAt`
	 * with a valid `ttlMs` (capped at 24 h from `createdAt`), marks terminal statuses `finished`,
	 * and marks upstream `-32602` answers `ended` so they stop counting toward the bound.
	 */
	updateAfterAnswer(row: RelayTaskRow, response: RpcResponse): Promise<void>;
}

/** Creates the hosted relay's task ownership store over the server's `DataAdapter`. */
export function createRelayTasks(
	store: DataAdapter,
	clock: () => number,
	/** Whether the provider still has this person's account (#5678). */
	accountExists: (person: string) => Promise<boolean> = async () => true
): RelayTasks {
	/** Per-`(person, instance)` in-flight task creation count to prevent concurrent bound bypass. */
	const inFlight = new Map<string, number>();
	/** Per-instance async mutex tail so reserve/prune/commit/update never race on `relay-task` rows. */
	const locks = new Map<string, Promise<void>>();

	async function withLock<T>(instance: string, fn: () => Promise<T>): Promise<T> {
		const prev = locks.get(instance) ?? Promise.resolve();
		let release!: () => void;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = prev.then(() => next);
		locks.set(instance, tail);
		await prev;
		try {
			return await fn();
		} finally {
			release();
			if (locks.get(instance) === tail) locks.delete(instance);
		}
	}

	/** Atomically replaces a row via `[remove, put]` so omitted optional fields never survive taskId reuse. */
	async function writeRow(row: RelayTaskRow): Promise<void> {
		const { summary } = await runBatch(store, [
			{ op: 'remove', table: RELAY_TASK_TABLE, id: row.id },
			{
				op: 'put',
				table: RELAY_TASK_TABLE,
				id: row.id,
				data: row as unknown as Record<string, unknown>,
			},
		]);
		if (summary.failed > 0) {
			throw new Error('Failed to write relay task row');
		}
	}

	/**
	 * Writes a new row for an account that still exists, and keeps it only if the account is there afterwards (#5678).
	 * A deletion takes the account first and its rows after, so one that ends after the second read finds this row
	 * itself, and one that ended during the write is seen by it. The task is the engine's, and stays as it is. An account
	 * that cannot be read fails the write, as the store's own failure does.
	 */
	async function writeCreatedRow(row: RelayTaskRow): Promise<void> {
		if (!(await accountExists(row.person))) return;
		await writeRow(row);
		let exists = false;
		try {
			exists = await accountExists(row.person);
		} finally {
			if (!exists) await store.remove(RELAY_TASK_TABLE, row.id);
		}
	}

	/** Best-effort batch deletion of expired or ended rows. */
	async function deleteRows(ids: readonly string[]): Promise<void> {
		if (ids.length === 0) return;
		await runBatch(
			store,
			ids.map((id) => ({
				op: 'remove' as const,
				table: RELAY_TASK_TABLE,
				id,
			}))
		);
	}

	function buildCreatedRow(input: {
		instance: string;
		taskId: string;
		person: string;
		scope?: ScopeV1;
		command: string;
		caller?: string;
		ttlMs: number;
	}): RelayTaskRow {
		const now = clock();
		const taskHash = hashTaskId(input.taskId);
		return {
			id: relayTaskKey(input.instance, taskHash),
			instance: input.instance,
			taskHash,
			person: input.person,
			...(input.scope ? { scope: input.scope } : {}),
			command: input.command,
			...(input.caller !== undefined ? { caller: input.caller } : {}),
			state: 'running',
			createdAt: now,
			expiresAt: now + Math.min(input.ttlMs, RELAY_TASK_MAX_TTL_MS),
		};
	}

	return {
		async reserveSlot(person, instance) {
			const personKey = `${person}\0${instance}`;
			return withLock(instance, async () => {
				const now = clock();
				const { data } = await store.list<RelayTaskRow>(RELAY_TASK_TABLE);
				let running = 0;
				const staleIds: string[] = [];
				for (const row of data) {
					if (row.instance !== instance) continue;
					if (row.state === 'ended' || row.expiresAt <= now) {
						staleIds.push(row.id);
						continue;
					}
					if (row.person === person && row.state === 'running') {
						running++;
					}
				}
				if (staleIds.length > 0) {
					await deleteRows(staleIds).catch(() => {});
				}
				const active = inFlight.get(personKey) ?? 0;
				if (running + active >= RELAY_TASK_MAX_RUNNING) {
					return undefined;
				}
				inFlight.set(personKey, active + 1);
				let released = false;
				const release = (): void => {
					if (released) return;
					released = true;
					const current = inFlight.get(personKey) ?? 0;
					if (current <= 1) inFlight.delete(personKey);
					else inFlight.set(personKey, current - 1);
				};
				return {
					commit(input) {
						return withLock(instance, async () => {
							const row = buildCreatedRow({ ...input, instance, person });
							await writeCreatedRow(row);
							release();
							return row;
						});
					},
					release,
				};
			});
		},

		async recordCreated(input) {
			return withLock(input.instance, async () => {
				const row = buildCreatedRow(input);
				await writeCreatedRow(row);
				return row;
			});
		},

		async lookup(instance, taskId, person) {
			const id = relayTaskKey(instance, hashTaskId(taskId));
			const row = await store.get<RelayTaskRow>(RELAY_TASK_TABLE, id);
			if (!row) return undefined;
			if (row.state === 'ended' || row.expiresAt <= clock()) {
				await withLock(instance, async () => {
					const current = await store.get<RelayTaskRow>(RELAY_TASK_TABLE, id);
					if (current && (current.state === 'ended' || current.expiresAt <= clock())) {
						await deleteRows([id]);
					}
				}).catch(() => {});
				return undefined;
			}
			if (row.instance !== instance || row.person !== person) return undefined;
			return row;
		},

		async updateAfterAnswer(row, response) {
			await withLock(row.instance, async () => {
				const current = await store.get<RelayTaskRow>(RELAY_TASK_TABLE, row.id);
				if (!current) return;
				if (current.person !== row.person || current.createdAt !== row.createdAt) return;
				if (current.state === 'ended') return;

				let observedState: RelayTaskState = 'running';
				let observedTtlMs: number | undefined;
				if (response.error?.code === -32602) {
					observedState = 'ended';
				} else if (!response.error && isRecord(response.result)) {
					const { status, ttlMs } = response.result;
					if (typeof status === 'string' && TERMINAL_TASK_STATUSES.has(status)) {
						observedState = 'finished';
					}
					if (isValidTtlMs(ttlMs)) {
						observedTtlMs = ttlMs;
					}
				} else {
					return;
				}

				if (STATE_RANK[observedState] < STATE_RANK[current.state]) return;
				const nextState = observedState;
				const nextExpiresAt =
					observedTtlMs !== undefined
						? current.createdAt + Math.min(observedTtlMs, RELAY_TASK_MAX_TTL_MS)
						: current.expiresAt;
				if (nextState === current.state && nextExpiresAt === current.expiresAt) return;
				// An update, which a row deleted with its person's account since the read above refuses (#5678).
				await runBatch(store, [
					{
						op: 'update',
						table: RELAY_TASK_TABLE,
						id: current.id,
						patch: { state: nextState, expiresAt: nextExpiresAt },
					},
				]).catch(() => {});
			});
		},
	};
}
