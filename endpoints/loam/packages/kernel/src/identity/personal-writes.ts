/**
 * @fileoverview A `provider` deployment's view-state writes, each under its person's record id (phase 3
 * specification, 4.5): first paint's `personalStore` reads, and stage B, where the first write happens,
 * attaches these (13).
 */

import type { ViewStateRegistry } from '@lushly-dev/afd-view-state';
import {
	type BatchOperation,
	type BatchResult,
	type DataAdapter,
	runBatch,
	type TypedBatchOperation,
} from '@lushly-dev/local-db';
import { normalizeBatchOperation } from '@lushly-dev/local-db/support';
import type { PersonalStore } from '../scope/personal.js';

/** A queued write's key while a person leaves: stored under no one's (phase 3 specification, 4.4). */
const DROPPED = '';

/**
 * Give `personal` its writes over `store`. A record's key is fixed when the registry queues its write, by
 * its `set` or `replace`, not when the debounced write is flushed, so a change made as one person is never
 * stored as the next person's (the step 1 review's I1). The scope's `auth-*` commands flush before they run,
 * so no write is pending when the person changes by a command. The returned `quiet` runs `fn` with each write
 * it queues dropped: what a change of person does to the shell's records in memory, after the adapter already
 * names the next person, is neither the leaving person's change nor the next one's (4.4). From here on every
 * read and write is keyed by `person`, the person the shell is for (4.4; the review of step 2's B2).
 */
export interface QuietRunner {
	(fn: () => void): void;
	/** Whether `quiet` is active right now, so `writeThrough` skips flushing dropped resets. */
	active(): boolean;
}

export function personalWrites(
	personal: PersonalStore,
	store: DataAdapter,
	viewState: Pick<ViewStateRegistry, 'set' | 'replace'>,
	person: () => string | undefined
): QuietRunner {
	// First paint's key tells a person's record from the profile's: it suffixes only theirs (4.5).
	const firstKey = personal.key;
	const isPersonal = (id: string) => firstKey(id) !== id;
	// `personalRecordId`'s shape, for `person`: the one the shell is for, never the adapter's live one, so a
	// change of person reads and writes the next person's records only once it is settled (4.4). Held equal to
	// `personalRecordId` by a unit.
	const suffix = () => `~${person() ?? 'signed-out'}`;
	const keyOf = (id: string) => (isPersonal(id) ? `${id}${suffix()}` : id);
	const queued = new Map<string, string>();
	let quiet = false;
	for (const method of ['set', 'replace'] as const) {
		const write = viewState[method].bind(viewState) as (id: string, value: object) => object;
		Object.assign(viewState, {
			[method]: (id: string, value: object) => {
				queued.set(id, quiet ? DROPPED : keyOf(id));
				return write(id, value);
			},
		});
	}
	const key = (id: string) => queued.get(id) ?? keyOf(id);
	// The registry's flush: one create per record, each keyed as `create` keys it, and a dropped one not sent.
	const batchTyped = async (operations: readonly TypedBatchOperation[]): Promise<BatchResult> => {
		const sent: TypedBatchOperation[] = [];
		const at: number[] = [];
		const bodies: unknown[] = [];
		for (const [index, operation] of operations.entries()) {
			const id = operation.op === 'create' ? operation.data?.id : undefined;
			if (operation.op !== 'create' || typeof id !== 'string') {
				throw new TypeError(
					"The personal store's batch takes only a create of a record with its id"
				);
			}
			bodies.push(operation.data);
			if (key(id) === DROPPED) continue;
			sent.push({ ...operation, data: { ...operation.data, id: key(id) } });
			at.push(index);
		}
		// The store's batch is called before anything is awaited, so a flush in `pagehide` lands (#660).
		const stored = sent.length > 0 ? await runBatch(store, sent) : undefined;
		const failed = stored !== undefined && stored.summary.failed > 0;
		// One result per operation, as the store's: with a failed batch, a dropped record is rolled back too.
		const failedAt = at[stored?.results.findIndex((result) => result.status !== 424) ?? -1] ?? 0;
		const results: BatchResult['results'] = bodies.map((body) =>
			failed
				? {
						status: 424,
						error: `Not applied: operation ${failedAt} failed, so the batch was rolled back`,
					}
				: { status: 201, data: body }
		);
		for (const [index, result] of (stored?.results ?? []).entries()) {
			const of = at[index];
			// A rolled-back result keeps the 424 above, which names the failed operation by its index here.
			if (of === undefined || (failed && result.status === 424)) continue;
			results[of] = failed ? result : { ...result, data: bodies[of] };
		}
		const total = bodies.length;
		return {
			results,
			summary: { total, success: failed ? 0 : total, failed: failed ? total : 0 },
		};
	};
	Object.assign(personal, {
		key: keyOf,
		orderedWrites: store.orderedWrites,
		get: async (table: string, id: string) => {
			const at = keyOf(id);
			const row = await store.get<object>(table, at);
			// Read for a person who left meanwhile: it is no record of the one here now (#6171).
			return row && at === keyOf(id) ? { ...row, id } : null;
		},
		async list(table: string, params?: Parameters<DataAdapter['list']>[1]) {
			const listed = await store.list<{ id: string }>(table, params);
			const own = suffix();
			// Another person's row, or a `local` deployment's unsuffixed one, is not this person's record.
			const data = listed.data.flatMap((row) =>
				!isPersonal(row.id)
					? [row]
					: row.id.endsWith(own)
						? [{ ...row, id: row.id.slice(0, -own.length) }]
						: []
			);
			return { data, total: data.length };
		},
		create: (table: string, data: { id: string }) =>
			key(data.id) === DROPPED ? data : store.create(table, { ...data, id: key(data.id) }),
		update: async (table: string, id: string, patch: object) =>
			key(id) === DROPPED
				? { ...patch, id }
				: { ...(await store.update<object>(table, key(id), patch)), id },
		remove: async (table: string, id: string) => {
			if (key(id) !== DROPPED) await store.remove(table, key(id));
		},
		// Kept for 3.x `ViewStateRegistry`, which flushes one `POST` per record: each is read as local-db reads it
		// (path and `createOnly`) and goes through `batchTyped`. One local-db refuses goes on with no table, so the
		// store answers it 400 and rolls the batch back, as `store.batch` did.
		batch: (operations: BatchOperation[]): Promise<BatchResult> => {
			const typed: TypedBatchOperation[] = [];
			for (const operation of operations) {
				if (
					operation.method !== 'POST' ||
					typeof (operation.body as { id?: unknown })?.id !== 'string'
				) {
					return Promise.reject(
						new TypeError("The personal store's batch takes only a POST of a record with its id")
					);
				}
				let read: TypedBatchOperation | undefined;
				try {
					read = normalizeBatchOperation(operation);
				} catch {}
				typed.push({
					op: 'create',
					table: read?.table ?? '',
					data: operation.body as Record<string, unknown>,
					...(read?.op === 'create' && read.createOnly ? { createOnly: true } : {}),
				});
			}
			return batchTyped(typed);
		},
		batchTyped,
	});
	const run = (fn: () => void): void => {
		quiet = true;
		try {
			fn();
		} finally {
			quiet = false;
		}
	};
	return Object.assign(run, { active: () => quiet });
}
