/**
 * Review regression (F7e, section 7): approving another agent's proposal in V6 starts a new Undo set instead of
 * appending to the previous unrelated action's `Changes.last`.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { ok, scripted } from './scripted.js';

describe('Changes.settle: Undo scope for proposals approved in V6', () => {
	it('replaces last when settling a proposal not from the current action, and appends when from its own waiting list', async () => {
		const { client } = scripted({
			'mail-archive': [
				ok({ operation: 1, command: 'mail-archive', state: 'done', messages: 1, changed: 1 }),
			],
			'mail-operation-show': [
				ok({
					operation: 2,
					command: 'mail-archive',
					state: 'proposed',
					messages: 1,
					preview: { approvable: true, digest: 'A'.repeat(43) },
				}),
			],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'archive' }, [{ account: 1, messages: [1] }]);
		expect(changes.last).toEqual([1]);

		// Approving another agent's proposal (99, not in changes.waiting) replaces last with [99].
		changes.settle(99, {
			operation: 99,
			command: 'mail-trash',
			state: 'done',
			messages: 120,
			changed: 120,
		});
		expect(changes.last).toEqual([99]);

		// Settling an operation that WAS in changes.waiting appends to last.
		await changes.offer(2);
		changes.settle(2, {
			operation: 2,
			command: 'mail-archive',
			state: 'done',
			messages: 1,
			changed: 1,
		});
		expect(changes.last).toEqual([99, 2]);
	});

	it('replaces outcomes alongside last when settling another agent’s proposal not in changes.waiting', async () => {
		const { client } = scripted({
			'mail-archive': [
				ok({ operation: 1, command: 'mail-archive', state: 'done', messages: 1, changed: 1 }),
			],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'archive' }, [{ account: 1, messages: [1] }]);
		expect(changes.outcomes).toEqual([
			{ operation: 1, text: 'Archived 1 message', tone: 'success' },
		]);

		changes.settle(99, {
			operation: 99,
			command: 'mail-trash',
			state: 'done',
			messages: 120,
			changed: 120,
		});
		expect(changes.outcomes).toEqual([
			{ operation: 99, text: 'Approved: Moved to the trash 120 messages', tone: 'success' },
		]);
	});
});
