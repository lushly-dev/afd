/**
 * @fileoverview What `document-trash-expire` does (documents specification, 4.1), in a chunk of its own that a boot with
 * trash to delete loads. `documents.ts` holds its definition, and hands this what its other commands use too, so this
 * imports types alone (`late/command-kit.ts` says why).
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { TypedBatchOperation } from '@lushly-dev/local-db';
import type { AppStoreRecord } from '../apps/store.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ScopeV1 } from '../scope/records.js';
import type { DocumentCommandDeps } from './documents.js';

interface ExpireShared {
	deps: DocumentCommandDeps;
	kit: DocumentKit;
	/** A document's content row table and id in its type's `store`, at the document's scope (3). */
	contentTarget(instance: string, at: ScopeV1, document: string): { table: string; id: string };
}

/** Delete each document trashed before `before`, with its content and its links. */
export async function expireTrash(
	{ deps, kit, contentTarget }: ExpireShared,
	trashedBefore: (
		records: DocumentRecordV1[],
		workspace: string,
		before: number
	) => DocumentRecordV1[],
	before: number,
	context: CommandContext
): Promise<CommandResult<{ deleted: string[] }>> {
	const { check, store } = deps;
	const { callNow, contentBytes, success, table } = kit;
	const workspace = deps.scope.workspace.id;
	const { data } = await store.list<DocumentRecordV1>(table, { workspace, status: 'trashed' });
	const expired = trashedBefore(data, workspace, before);
	const ids = expired.map((record) => record.id);
	// What each content row was charged, read before the delete, refunded after it (section 11): never read inside
	// the content, only its charge.
	const refunds = new Map<string, number>();
	for (const record of expired) {
		const content = contentTarget(record.instance, record.scope, record.id);
		const held = await store.get<AppStoreRecord>(content.table, content.id);
		if (!held || (held.workspace !== undefined && held.workspace !== workspace)) continue;
		const charged =
			typeof held.bytes === 'number' ? held.bytes : contentBytes(held.key, held.value);
		refunds.set(
			record.instance,
			(refunds.get(record.instance) ?? 0) + (Number.isFinite(charged) ? charged : 0)
		);
	}
	// A kit document's content row and its revision claims (13.1), named before the batch.
	const kitPurges = new Map<string, TypedBatchOperation[]>();
	if (deps.kit)
		for (const record of expired) kitPurges.set(record.id, await deps.kit.purge(record.id));
	// The record, its content, deleted without reading the content (3), and every link from or to it, in
	// one batch, so none is left alone (4.1, 9.3).
	const expire = async (links: readonly TypedBatchOperation[]): Promise<void> => {
		if (expired.length > 0) {
			check.order(context)?.wrote();
			for (const record of expired) {
				check.order(context, `doc:${record.id}`)?.wrote();
				check.order(context, `doc-stamp:${record.id}`)?.wrote();
			}
			if (links.length > 0) check.order(context, 'record:document-link')?.wrote();
			for (const instance of new Set(expired.map((record) => record.instance)))
				check.order(context, `app:${instance}`)?.wrote();
		}
		const { summary } = await check.batch([
			...expired.flatMap((record) => [
				{ op: 'remove' as const, ...contentTarget(record.instance, record.scope, record.id) },
				{ op: 'remove' as const, table, id: record.id },
				// A kit document's content goes with its record (13.1); a native one's has none.
				...(kitPurges.get(record.id) ?? []),
			]),
			...links,
		]);
		if (summary.failed > 0) throw new Error('The store could not expire the trash');
	};
	await (deps.links ? deps.links.expire(ids, expire) : expire([]));
	// After the delete: a refund that does not land leaves the count high, never low, until the daily count corrects
	// it (14), and never fails an expiry whose deletion has happened.
	for (const [instance, bytes] of refunds) {
		try {
			await check.quota()?.refund(instance, workspace, bytes, callNow(context));
		} catch (cause) {
			(globalThis as { reportError?: (error: unknown) => void }).reportError?.(cause);
		}
	}
	return success({ deleted: ids });
}
