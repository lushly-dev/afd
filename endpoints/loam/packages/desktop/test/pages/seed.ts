/**
 * P6-D8's move cases (phase 6 specification, 10.5): records in the webview's IndexedDB, written while the shell runs on
 * IndexedDB, for the next page load to move. `loamSeed('a4')` writes the A4 reference workspace (2,000 documents and
 * 20,000 links) into `loam-store` and answers, for its two tables, the counts and digests the move should commit, by
 * 10.5's rule; `loamSeed('later')` adds one record after a move, as an older bundle would. The journal is the kernel's
 * own, already in `loam-journal`.
 */
import { createReferenceWorkspace, LINK_TABLE } from '@lushly-dev/loam-kernel/testing';
import { runBatch } from '@lushly-dev/local-db';
import { IndexedDbAdapter } from '@lushly-dev/local-db/indexeddb';
import { storeDigest } from '../../../web/src/desktop-move.ts';
import { wellFormed } from '../../../web/src/desktop-store.ts';

async function seed(kind: 'a4' | 'later') {
	const store = new IndexedDbAdapter({ name: 'loam-store' });
	try {
		if (kind === 'later') {
			await store.create('settings', { id: 'written-after-the-move', value: 'kept' });
			return { added: 1 };
		}
		const workspace = createReferenceWorkspace({
			seed: 'phase-2',
			size: 1,
			documents: 2_000,
			documentType: { type: 'notes', instance: 'notes' },
			links: 20_000,
		});
		const tables = ['d52-a4-document', `d52-a4-${LINK_TABLE}`] as const;
		await runBatch(store, [
			...workspace.documents.map((record) => ({
				op: 'put' as const,
				table: tables[0],
				id: record.id,
				data: record as unknown as Record<string, unknown>,
			})),
			...workspace.links.map((link) => ({
				op: 'put' as const,
				table: tables[1],
				id: link.id,
				data: link as unknown as Record<string, unknown>,
			})),
		]);
		const rows = (await store.snapshot())
			.filter(({ table }) => (tables as readonly string[]).includes(table))
			.map(({ table, id, row }) => ({
				table: wellFormed(table),
				id: wellFormed(id),
				value: JSON.stringify(row),
			}));
		const counts: Record<string, number> = {};
		const digests: Record<string, string> = {};
		for (const table of tables) {
			const own = rows.filter((row) => row.table === table);
			counts[table] = own.length;
			digests[table] = await storeDigest(own);
		}
		return { counts, digests };
	} finally {
		await store.close();
	}
}

(window as unknown as { loamSeed: typeof seed }).loamSeed = seed;
