/**
 * @fileoverview Regression test for Mail F8d finding ID 5: `updateAfterAnswer` must re-read the row
 * under lock and enforce monotonic state transitions so a slower `working` answer never reverts
 * a concurrent `finished` or `ended` state.
 */

import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { createRelayTasks, hashTaskId, RELAY_TASK_TABLE, type RelayTaskRow } from './tasks.js';

describe('Mail F8d ID 5: monotonic updateAfterAnswer under stale snapshots', () => {
	it('never reverts finished or ended rows back to running when a stale working snapshot writes later', async () => {
		const store = new MemoryAdapter();
		const now = 1_700_000_000_000;
		const tasks = createRelayTasks(store, () => now);

		// Case 1: finished row must never revert to running or re-extend ttlMs on a late working answer.
		const finishedId = 'task-monotonic-finished';
		const initialFinished = await tasks.recordCreated({
			instance: 'work',
			taskId: finishedId,
			person: 'usr_ada',
			command: 'work-rebuild',
			ttlMs: 300_000,
		});
		const staleSnapshotA = { ...initialFinished };
		const staleSnapshotB = { ...initialFinished };

		// Request B completes first and marks the row finished with tightened 60s retention.
		await tasks.updateAfterAnswer(staleSnapshotB, {
			jsonrpc: '2.0',
			id: 2,
			result: { taskId: finishedId, status: 'completed', ttlMs: 60_000 },
		});
		// Slower request A returns working with updated 240s ttlMs using its stale pre-HTTP row snapshot.
		await tasks.updateAfterAnswer(staleSnapshotA, {
			jsonrpc: '2.0',
			id: 1,
			result: { taskId: finishedId, status: 'working', ttlMs: 240_000 },
		});

		const storedFinished = await store.get<RelayTaskRow>(
			RELAY_TASK_TABLE,
			`work:${hashTaskId(finishedId)}`
		);
		expect(storedFinished?.state).toBe('finished');
		expect(storedFinished?.expiresAt).toBe(now + 60_000);

		// Case 2: ended (-32602) row must never revert to running or finished on a late answer.
		const endedId = 'task-monotonic-ended';
		const initialEnded = await tasks.recordCreated({
			instance: 'work',
			taskId: endedId,
			person: 'usr_ada',
			command: 'work-rebuild',
			ttlMs: 300_000,
		});
		await tasks.updateAfterAnswer(
			{ ...initialEnded },
			{ jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'Task not found' } }
		);
		await tasks.updateAfterAnswer(
			{ ...initialEnded },
			{ jsonrpc: '2.0', id: 4, result: { taskId: endedId, status: 'working', ttlMs: 240_000 } }
		);

		const storedEnded = await store.get<RelayTaskRow>(
			RELAY_TASK_TABLE,
			`work:${hashTaskId(endedId)}`
		);
		expect(storedEnded?.state).toBe('ended');
		expect(await tasks.lookup('work', endedId, 'usr_ada')).toBeUndefined();
	});
});
