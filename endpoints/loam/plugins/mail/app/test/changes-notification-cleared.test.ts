/**
 * A settled inbox confirmation is forgotten (the F7c reviews' O5): once its answer is taken, even a failed one, it is
 * not read again.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { proposal } from './operations.js';
import { failed, ok, scripted } from './scripted.js';

describe('an inbox confirmation', () => {
	it('forgets an inbox confirmation once its answer is taken, even when the approval it released failed', async () => {
		const { client, named } = scripted({
			'mail-operation-show': [proposal(50, 'd1'), proposal(50, 'd1'), proposal(50, 'd2')],
			'mail-operation-approve': [
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n_1' } }),
			],
			'confirmation-get': [
				ok({ state: 'confirmed', result: failed('MOUNT_PREVIEW_CHANGED', 'changed') }),
			],
		});
		const changes = new Changes(client);
		await changes.offer(50);
		await changes.approve(50);
		await changes.refresh();
		expect(changes.waiting.map((each) => [each.notification, each.digest, each.note])).toEqual([
			[null, 'd2', 'This changed since you looked'],
		]);
		await changes.refresh();
		expect(named('confirmation-get')).toHaveLength(1);
	});
});
