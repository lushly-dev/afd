import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { DOCUMENT_TABLE } from '../documents/document-types.js';
import { createPagehideSaves, PAGEHIDE_SAVE_TABLE } from './pagehide-saves.js';

const BEA = 'mock-user-bea@example.com';
const CAL = 'mock-user-cal@example.com';

describe('pagehide-saves mid-drain person switch (#3399)', () => {
	it('re-checks active person before each row and keeps rows on SESSION_CHANGED without running under another person', async () => {
		const store = new MemoryAdapter();
		const ws = 'ws-1';
		const scope = { workspace: ws };
		for (const id of ['doc_1', 'doc_2']) {
			await store.create(DOCUMENT_TABLE, {
				id,
				workspace: ws,
				type: 'probe',
				instance: 'probe',
				title: id,
				scope,
				scopeKey: 'w',
				owner: BEA,
				tags: [],
				status: 'active',
				trashedAt: null,
				trashedFrom: null,
				contentVersion: 1,
				binding: { kind: 'native', element: 'probe-editor' },
				epoch: 0,
				createdAt: 100,
				updatedAt: 100,
				createdBy: BEA,
				updatedBy: BEA,
			});
		}

		let activePerson: string | undefined = BEA;
		let nowTick = 200;
		const executed: string[] = [];
		const saves = createPagehideSaves({
			store,
			workspace: () => ws,
			provider: true,
			person: () => activePerson,
			disabled: false,
			documents: {
				chained: (_command: string, input: unknown) => (input as { document?: string }).document,
			} as never,
			apps: () =>
				({
					summaries: () => [{ instance: 'probe', state: 'ready' }],
					owners: new Map([['probe-content-set', { instance: 'probe' }]]),
				}) as never,
			runNow: async (_iface, _name, input) => {
				const doc = (input as { document: string }).document;
				executed.push(`${activePerson ?? 'none'}:${doc}`);
				if (doc === 'doc_1') {
					activePerson = CAL;
					return {
						success: false,
						error: { code: 'SESSION_CHANGED', message: 'switched', retryable: false },
					} as never;
				}
				return { success: true } as never;
			},
			now: () => ++nowTick,
			reportError: () => {},
		});

		for (const doc of ['doc_1', 'doc_2']) {
			await saves.stage([
				{
					document: doc,
					scope,
					instance: 'probe',
					command: 'probe-content-set',
					input: { document: doc, text: `draft-${doc}` },
					person: BEA,
				},
			]);
		}

		await saves.drain();
		expect(executed).toEqual([`${BEA}:doc_1`]);
		const remaining = (await store.list<{ document: string }>(PAGEHIDE_SAVE_TABLE)).data
			.map((row) => row.document)
			.sort();
		expect(remaining).toEqual(['doc_1', 'doc_2']);
	});
});
