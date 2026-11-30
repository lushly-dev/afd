/**
 * An approval never interleaves with an action (the F7c reviews' O3): none starts while an action runs, and no
 * action starts while an approval waits for the person.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { answer, op, proposal } from './operations.js';
import { deferred, ok, settle } from './scripted.js';

describe('an approval and an action', () => {
	it('does not start an approval while an action runs, nor an action while an approval waits for the person', async () => {
		const held = deferred();
		const changes = new Changes(held.client);
		const offered = changes.offer(50);
		await settle();
		answer(held, 'mail-operation-show', proposal(50, 'd1'));
		await offered;
		const action = changes.apply({ kind: 'archive' }, [{ account: 1, messages: [7] }]);
		await settle();
		await changes.approve(50);
		expect(held.waiting('mail-operation-show')).toEqual([]);
		answer(held, 'mail-archive', ok(op(31, 'done')));
		await action;
		const approval = changes.approve(50);
		await settle();
		answer(held, 'mail-operation-show', proposal(50, 'd1'));
		await settle();
		expect(held.waiting('mail-operation-approve')).toHaveLength(1);
		await changes.apply({ kind: 'archive' }, [{ account: 1, messages: [8] }]);
		expect(held.calls.filter((call) => call.name === 'mail-archive')).toHaveLength(1);
		answer(held, 'mail-operation-approve', ok(op(50, 'running')));
		await approval;
		// The approval joins the last action, which is still the archive's: nothing was reset under it.
		expect(changes.last).toEqual([31, 50]);
	});
});
