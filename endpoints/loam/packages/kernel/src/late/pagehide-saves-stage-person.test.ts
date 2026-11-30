import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { createPagehideSaves, PAGEHIDE_SAVE_TABLE } from './pagehide-saves.js';

const BEA = 'mock-user-bea@example.com';
const CAL = 'mock-user-cal@example.com';

describe('pagehide-saves provider person verification (#3399)', () => {
	it('rejects staging or clearing for another person in provider mode', async () => {
		const store = new MemoryAdapter();
		const ws = 'ws-1';
		const scope = { workspace: ws };
		let activePerson: string | undefined = BEA;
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
			runNow: async () => ({ success: true }) as never,
			now: () => 200,
			reportError: () => {},
		});

		await saves.stage([
			{
				document: 'doc_1',
				scope,
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc_1', text: 'spoofed' },
				person: CAL,
			},
		]);
		expect((await store.list(PAGEHIDE_SAVE_TABLE)).data).toEqual([]);

		await saves.stage([
			{
				document: 'doc_1',
				scope,
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc_1', text: 'bea draft' },
				person: BEA,
			},
		]);
		expect((await store.list(PAGEHIDE_SAVE_TABLE)).data).toHaveLength(1);

		activePerson = CAL;
		await saves.clear(['doc_1'], BEA);
		expect((await store.list(PAGEHIDE_SAVE_TABLE)).data).toHaveLength(1);
	});
});
