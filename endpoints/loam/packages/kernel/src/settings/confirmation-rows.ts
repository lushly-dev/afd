/**
 * The inbox table's confirmation rows: read as one person's, and written back whole. The gate (`confirmations.ts`) decides
 * what is written.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import { runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import type { ConfirmationDeps } from './confirmation-deps.js';
import { ID, type StoredConfirmation, TABLE } from './confirmation-parts.js';

/** What reads and writes `deps.store`'s confirmation rows, in the order the journal's tracker is told of. */
export function createConfirmationRows(
	deps: Pick<ConfirmationDeps, 'store' | 'workspace' | 'recordOrder'>
) {
	const { store } = deps;

	/** The person's confirmations in this workspace, from the inbox's table (10.1). */
	async function rowsOf(person: string): Promise<StoredConfirmation[]> {
		const listed = await store.list<StoredConfirmation>(TABLE, { person } as never);
		return listed.data.filter(
			(row) =>
				row.person === person &&
				row.workspace === deps.workspace() &&
				row.kind === 'confirmation' &&
				ID.test(row.id) &&
				typeof row.ckey === 'string' &&
				typeof row.cbucket === 'string'
		);
	}

	const readOrder = (ctx: CommandContext) => {
		if (ctx.traceId !== undefined) deps.recordOrder?.(ctx.traceId, 'record:confirmation')?.read();
	};
	const wroteOrder = (ctx: CommandContext) => {
		if (ctx.traceId !== undefined) deps.recordOrder?.(ctx.traceId, 'record:confirmation')?.wrote();
	};

	const putRow = (row: { id: string }): TypedBatchOperation => ({
		op: 'put',
		table: TABLE,
		id: row.id,
		data: row as unknown as Record<string, unknown>,
	});
	async function batchConfirm(ops: readonly TypedBatchOperation[], id: string): Promise<void> {
		const { summary } = await runBatch(store, ops);
		if (summary.failed > 0) throw new Error(`The store could not write the confirmation '${id}'`);
	}

	/** A row put back whole, in one batch: a `put` merges, so a field the write drops (`claim`) would survive it. */
	async function putBack(row: StoredConfirmation, ctx?: CommandContext): Promise<void> {
		if (ctx) wroteOrder(ctx);
		await batchConfirm([{ op: 'remove', table: TABLE, id: row.id }, putRow(row)], row.id);
	}

	return { rowsOf, readOrder, wroteOrder, putRow, batchConfirm, putBack };
}
