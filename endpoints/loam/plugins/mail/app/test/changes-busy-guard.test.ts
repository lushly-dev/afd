/**
 * One busy guard from reading the picks to the last call (the F7c reviews' O4 and N2): a second press makes no
 * second change, and a choice changed while its picks are read changes nothing.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { answer, op } from './operations.js';
import { deferred, ok, settle } from './scripted.js';

describe('one action at a time', () => {
	it('holds the busy guard while a chosen thread is read, so a second press makes no second change', async () => {
		const held = deferred();
		const changes = new Changes(held.client);
		const first = changes.perform({ kind: 'archive' }, [{ account: 1, thread: 10 }]);
		await settle();
		expect(changes.busy).toBe(true);
		// Pressed again while the thread is read: nothing is asked.
		await changes.perform({ kind: 'archive' }, [{ account: 1, thread: 10 }]);
		await changes.approve(1);
		await changes.undo();
		expect(held.calls.map((call) => call.name)).toEqual(['mail-thread-open']);
		answer(
			held,
			'mail-thread-open',
			ok({ thread: 10, messages: [{ message: 10 }], nextCursor: null })
		);
		await settle();
		answer(held, 'mail-archive', ok(op(30, 'done')));
		await first;
		expect(held.calls.map((call) => call.name)).toEqual(['mail-thread-open', 'mail-archive']);
		expect(changes.last).toEqual([30]);
		expect(changes.busy).toBe(false);
	});

	it('changes nothing when the choice changed while its picks were read', async () => {
		const held = deferred();
		const changes = new Changes(held.client);
		const first = changes.perform({ kind: 'trash' }, [{ account: 1, thread: 10 }]);
		await settle();
		changes.forget();
		answer(
			held,
			'mail-thread-open',
			ok({ thread: 10, messages: [{ message: 10 }], nextCursor: null })
		);
		await first;
		expect(held.calls.map((call) => call.name)).toEqual(['mail-thread-open']);
		expect(changes.outcomes).toEqual([]);
	});
});
