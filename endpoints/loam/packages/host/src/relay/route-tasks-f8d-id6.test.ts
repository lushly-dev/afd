/**
 * @fileoverview Regression test for Mail F8d finding ID 6 (overlap ID 18): expired (`expiresAt <= now`)
 * and `ended` rows must be pruned from `relay-task` during `reserveSlot` and on `lookup` misses.
 */

import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { createRelayTasks, RELAY_TASK_TABLE, type RelayTaskRow } from './tasks.js';

describe('Mail F8d ID 6: pruning expired and ended rows from relay-task', () => {
	it('prunes ended rows on lookup miss and expired/ended rows during reserveSlot', async () => {
		const store = new MemoryAdapter();
		let now = 1_700_000_000_000;
		const tasks = createRelayTasks(store, () => now);

		const endedRow = await tasks.recordCreated({
			instance: 'work',
			taskId: 'prune-ended-1',
			person: 'usr_ada',
			command: 'work-rebuild',
			ttlMs: 60_000,
		});
		await tasks.updateAfterAnswer(endedRow, {
			jsonrpc: '2.0',
			id: 1,
			error: { code: -32602, message: 'Task not found' },
		});

		// lookup miss on ended row prunes it from the table.
		expect(await tasks.lookup('work', 'prune-ended-1', 'usr_ada')).toBeUndefined();
		expect((await store.list<RelayTaskRow>(RELAY_TASK_TABLE)).data).toHaveLength(0);

		// Create an expired row and an ended row plus one live running row.
		await tasks.recordCreated({
			instance: 'work',
			taskId: 'prune-expired-2',
			person: 'usr_ada',
			command: 'work-rebuild',
			ttlMs: 10_000,
		});
		const endedRow2 = await tasks.recordCreated({
			instance: 'work',
			taskId: 'prune-ended-3',
			person: 'usr_bo',
			command: 'work-rebuild',
			ttlMs: 60_000,
		});
		await tasks.updateAfterAnswer(endedRow2, {
			jsonrpc: '2.0',
			id: 2,
			error: { code: -32602, message: 'Task not found' },
		});
		const liveRow = await tasks.recordCreated({
			instance: 'work',
			taskId: 'keep-live-4',
			person: 'usr_ada',
			command: 'work-rebuild',
			ttlMs: 600_000,
		});

		// Advance clock past prune-expired-2's ttlMs, then call reserveSlot.
		now += 20_000;
		const slot = await tasks.reserveSlot('usr_ada', 'work');
		expect(slot).toBeDefined();
		slot?.release();

		// Only the live row remains in relay-task.
		const remaining = (await store.list<RelayTaskRow>(RELAY_TASK_TABLE)).data;
		expect(remaining.map((r) => r.id)).toEqual([liveRow.id]);
	});
});
