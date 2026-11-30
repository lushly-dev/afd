import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { DOCUMENT_TABLE } from '../documents/document-types.js';
import { createPagehideSaves, PAGEHIDE_SAVE_TABLE } from './pagehide-saves.js';

describe('pagehide-saves drain failure handling (#3399)', () => {
	it('keeps retryable failures and reports non-retryable failures before removing the row', async () => {
		const store = new MemoryAdapter();
		const ws = 'ws-1';
		const scope = { workspace: ws };
		for (const id of ['doc_retry', 'doc_perm']) {
			await store.create(DOCUMENT_TABLE, {
				id,
				workspace: ws,
				type: 'probe',
				instance: 'probe',
				title: id,
				scope,
				scopeKey: 'w',
				owner: 'local',
				tags: [],
				status: 'active',
				trashedAt: null,
				trashedFrom: null,
				contentVersion: 1,
				binding: { kind: 'native', element: 'probe-editor' },
				epoch: 0,
				createdAt: 100,
				updatedAt: 100,
				createdBy: 'local',
				updatedBy: 'local',
			});
		}

		let nowTick = 200;
		const errors: unknown[] = [];
		const saves = createPagehideSaves({
			store,
			workspace: () => ws,
			provider: false,
			person: () => undefined,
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
				if (doc === 'doc_retry') {
					return {
						success: false,
						error: { code: 'STORAGE_BUSY', message: 'busy', retryable: true },
					} as never;
				}
				return {
					success: false,
					error: { code: 'VALIDATION_ERROR', message: 'too large', retryable: false },
				} as never;
			},
			now: () => ++nowTick,
			reportError: (cause) => errors.push(cause),
		});

		await saves.stage([
			{
				document: 'doc_retry',
				scope,
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc_retry', text: 'keep me' },
			},
			{
				document: 'doc_perm',
				scope,
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc_perm', text: 'report me' },
			},
		]);

		await saves.drain();
		expect(errors).toHaveLength(1);
		const remaining = (await store.list<{ document: string }>(PAGEHIDE_SAVE_TABLE)).data.map(
			(row) => row.document
		);
		expect(remaining).toEqual(['doc_retry']);
	});
});
