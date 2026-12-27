/**
 * @fileoverview The palette's document rows (documents specification, 8.2): title search over every active
 * record, as `palette-search`'s `kind: 'document'` rows, in the `late` chunk. One `PaletteIndex` over the
 * titles, built from the store on the first query that needs it and again after any record is written,
 * since only `check.put` writes an active one. **Each result is filtered through `decideAccess` at query
 * time,** for the caller's actor, so a sign-out or a change of members never shows an old actor's titles,
 * and what it says of a document's place is read then too.
 */

import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import { createPaletteIndex, type PaletteIndex, type PaletteItem } from '../palette-index.js';
import type { AccessActorV1 } from '../scope/access.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import { DOCUMENT_TABLE } from './document-types.js';

export interface DocumentRows {
	/** A record changed: the next query reads the store again. */
	changed(): void;
	/** The active documents `actor` may read whose title matches `query`, best first, at most `limit`. */
	search(query: string, actor: AccessActorV1, limit: number): Promise<PaletteItem[]>;
}

export function createDocumentRows(
	store: DataAdapter,
	scope: ScopeRuntime,
	titleOf: (type: string) => string | undefined
): DocumentRows {
	let built: Promise<PaletteIndex> | undefined;
	/** Raised by every write: a build that began before one is not answered from. */
	let generation = 0;
	const ws = scope.workspace.id;
	const build = async () => {
		// The equality keys, for the desktop's file to filter in SQL (phase 6 specification, 10.5).
		const { data } = await store.list<DocumentRecordV1>(DOCUMENT_TABLE, {
			workspace: ws,
			status: 'active',
		});
		return createPaletteIndex(
			data
				.filter((r) => r.workspace === ws && r.status === 'active')
				.map((r) => ({ name: r.id, title: r.title, description: '' })),
			['title']
		);
	};
	return {
		changed() {
			generation++;
			built = undefined;
		},
		async search(query, actor, limit) {
			if (query.trim() === '') return [];
			// A failed read is tried again at the next query, rather than kept; a write during a build builds again,
			// so a title just restricted, renamed or trashed never shows from the older read.
			let index: PaletteIndex;
			for (;;) {
				const at = generation;
				built ??= build().catch((cause) => {
					built = undefined;
					throw cause;
				});
				const held = built;
				index = await held;
				if (at === generation) break;
				if (built === held) built = undefined;
			}
			const matches = index.search(query, index.size);
			if (matches.length === 0) return [];
			// Re-read matched records first, then projects, so a document moved into a restricted project or trashed
			// in another window is left out even from a warm index, and access only narrows past `scope.projects` (#6170).
			const current = await Promise.all(
				matches.map((item) => store.get<DocumentRecordV1>(DOCUMENT_TABLE, item.name))
			);
			const projects = current.some(
				(r) => r?.workspace === ws && r.status === 'active' && r.scope.project !== undefined
			)
				? await scope.projectGate?.list(store)
				: undefined;
			const rows: PaletteItem[] = [];
			for (let i = 0; i < matches.length; i++) {
				const record = current[i];
				if (!record || record.workspace !== ws || record.status !== 'active') continue;
				const pid = record.scope.project;
				const project = pid === undefined ? undefined : projects?.get(pid);
				if (
					!scope.allows(actor, record.scope) ||
					(pid !== undefined && !scope.allows(actor, record.scope, project ?? null))
				)
					continue;
				rows.push({
					...(matches[i] as PaletteItem),
					title: record.title,
					kind: 'document',
					description: `${titleOf(record.type) ?? 'Document'} in ${project ? project.name : 'the workspace'}`,
				});
				if (rows.length === limit) break;
			}
			return rows;
		},
	};
}
