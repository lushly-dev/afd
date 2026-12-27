import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it, vi } from 'vitest';
import type { LateCommandDeps } from './index.js';
import { createTaskRows, TASK_TABLE } from './task-rows.js';
import type { StoredTaskV1 } from './tasks.js';

const AT = Date.parse('2026-12-08T09:00:00Z');
const row = (letter: string, more: Partial<StoredTaskV1>) => ({
	id: `tsk_${letter.repeat(26)}`,
	workspace: 'personal',
	scope: { workspace: 'personal' },
	instance: 'mail',
	command: 'mail-sync',
	state: 'starting',
	createdAt: AT - 120_000,
	expiresAt: AT + 600_000,
	...more,
});

describe('the rows a boot settles', () => {
	it('are left as they are once the workspace closes, whichever one it had reached', async () => {
		const settledBefore = async (closesAt: number) => {
			const store = new MemoryAdapter({
				[TASK_TABLE]: [row('a', {}), row('b', {}), row('c', { expiresAt: AT - 1 })],
			});
			let reads = 0;
			const get = store.get.bind(store);
			store.get = ((table: string, id: string) => {
				reads++;
				return get(table, id);
			}) as typeof store.get;
			const runBoot = vi.fn(async () => {});
			const rows = createTaskRows({
				store,
				scope: { workspace: { id: 'personal' } },
				disposed: () => reads >= closesAt,
				runBoot,
			} as unknown as LateCommandDeps);
			await rows.reconcile(AT);
			const { data } = await store.list<StoredTaskV1>(TASK_TABLE);
			return {
				journaled: runBoot.mock.calls.length,
				kept: data.map(({ id, state }) => `${id[4]} ${state}`).sort(),
			};
		};
		expect(await settledBefore(1)).toEqual({
			journaled: 0,
			kept: ['a starting', 'b starting', 'c starting'],
		});
		expect(await settledBefore(2)).toEqual({
			journaled: 1,
			kept: ['a unreadable', 'b starting', 'c starting'],
		});
		expect(await settledBefore(99)).toEqual({
			journaled: 2,
			kept: ['a unreadable', 'b unreadable'],
		});
	});
});
