/**
 * D52's measurement (phase 6 specification, 10.5 and section 14), run in the desktop's webview on the A4 reference
 * workspace (2,000 documents and 20,000 links), from step 11e on the store file through its IPC: S1, listing every
 * document record of one project, 200 times; S2, 1,000 sequential record writes; and, recorded for #1753, one list of a
 * table of 10,000 records. Through the kernel's own `DesktopStoreAdapter`, which the shell's journal sink carries, in
 * tables of its own so the shell's records are not touched.
 */
import { createReferenceWorkspace, LINK_TABLE } from '@lushly-dev/loam-kernel/testing';
import { type DataAdapter, runBatch } from '@lushly-dev/local-db';

const percentile = (values: number[], p: number) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
};

async function measure() {
	const shell = document.querySelector('loam-shell') as unknown as {
		journal?: { store?: DataAdapter };
	} | null;
	const store = shell?.journal?.store;
	if (!store) throw new Error('The shell is not on the store file');
	const workspace = createReferenceWorkspace({
		seed: 'phase-2',
		size: 1,
		documents: 2_000,
		documentType: { type: 'notes', instance: 'notes' },
		links: 20_000,
	});
	const documents = `d52-document-${Date.now()}`;
	await runBatch(store, [
		// `create` replaces by the data's id and reads nothing first, where a `put` reads each row it merges into.
		...workspace.documents.map((record) => ({
			op: 'create' as const,
			table: documents,
			data: record as unknown as Record<string, unknown>,
		})),
		...workspace.links.map((link) => ({
			op: 'create' as const,
			table: `d52-${LINK_TABLE}`,
			data: link as unknown as Record<string, unknown>,
		})),
	]);
	const project = workspace.documents.find(
		(record) => record.scope.project !== undefined
	)?.scopeKey;
	if (!project) throw new Error('The reference workspace has no project');
	const expected = workspace.documents.filter((record) => record.scopeKey === project).length;

	const s1: number[] = [];
	let listed = 0;
	for (let run = 0; run < 200; run++) {
		const began = performance.now();
		const { data } = await store.list(documents, { scopeKey: project, limit: 10_000 });
		s1.push(performance.now() - began);
		listed = data.length;
	}

	const template = workspace.documents[0] as unknown as Record<string, unknown>;
	const began = performance.now();
	for (let write = 0; write < 1_000; write++) {
		await store.create(documents, { ...template, id: `doc_d52${write}`, title: `D52 ${write}` });
	}
	const s2Ms = performance.now() - began;

	// For #1753: one table of 10,000 records, listed whole.
	const wide = `d52-wide-${Date.now()}`;
	await runBatch(
		store,
		Array.from({ length: 10_000 }, (_, index) => ({
			op: 'create' as const,
			table: wide,
			data: { id: `r${index}`, title: `Record ${index}`, body: 'x'.repeat(100) },
		}))
	);
	const listedAt = performance.now();
	const { data: rows } = await store.list(wide);
	const wideMs = performance.now() - listedAt;

	return {
		documents: workspace.documents.length,
		links: workspace.links.length,
		s1: { runs: s1.length, listed, expected, p95Ms: percentile(s1, 95) },
		s2: { writes: 1_000, totalMs: s2Ms },
		wide: { records: rows.length, listMs: wideMs },
		userAgent: navigator.userAgent,
	};
}

(window as unknown as { loamD52: typeof measure }).loamD52 = measure;
