/**
 * @fileoverview Regression test for Mail F8d finding ID 14: `writeRow` must atomically replace
 * existing `relay-task` rows (`[DELETE, PUT]`) so stale `scope` and `caller` fields never survive
 * when an upstream `taskId` is reused.
 */

import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { createRelayTasks, hashTaskId, RELAY_TASK_TABLE, type RelayTaskRow } from './tasks.js';

describe('Mail F8d ID 14: atomic row replacement on taskId reuse', () => {
	it('clears omitted scope and caller fields when an upstream taskId is reused', async () => {
		const store = new MemoryAdapter();
		let now = 1_700_000_000_000;
		const tasks = createRelayTasks(store, () => now);
		const reusedId = 'reused-upstream-task-001';

		// First task creation carries both scope and caller.
		await tasks.recordCreated({
			instance: 'work',
			taskId: reusedId,
			person: 'usr_ada',
			scope: { workspace: 'acme', project: 'prj_vault' },
			command: 'work-rebuild',
			caller: 'workapp',
			ttlMs: 60_000,
		});

		// Later, the upstream server reuses the same taskId for a workspace-level call with no scope or caller.
		now += 120_000;
		await tasks.recordCreated({
			instance: 'work',
			taskId: reusedId,
			person: 'usr_bo',
			command: 'work-rebuild',
			ttlMs: 60_000,
		});

		const row = await store.get<RelayTaskRow>(RELAY_TASK_TABLE, `work:${hashTaskId(reusedId)}`);
		expect(row).not.toBeNull();
		expect(row?.person).toBe('usr_bo');
		expect(row?.scope).toBeUndefined();
		expect(row?.caller).toBeUndefined();
		expect('scope' in (row ?? {})).toBe(false);
		expect('caller' in (row ?? {})).toBe(false);
	});
});
