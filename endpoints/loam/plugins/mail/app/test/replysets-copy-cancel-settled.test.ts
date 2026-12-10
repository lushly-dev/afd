// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): shared text typed on one copy, then a send on another copy
 * cancelled, Cancel's save holding the same shared text. One finding of the eighth review of #4453, in a file of its own
 * so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

const onA = () => ok(replysetData(1, 4, written(3), { sharedText: 'Old shared on A.' }));

describe('V9: a Cancel on another copy lets go no draft of this one (#4453)', () => {
	it('review 75: the shared text typed on the first copy stays', async () => {
		const { view, mail } = viewOf({
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
			],
			'mail-replyset-update': [ok(anew(1, 5, written(3)))],
		});
		mail.now = onA();
		await view.openSet(1);
		view.typeShared('');
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		expect(view.earlier).toBe(true);
		await previewIds(view, [1]);
		await actIds(view, [1]);
		await view.cancelSend();
		mail.now = onA();
		await view.recheck();
		expect(view.shared).toBe('');
		expect(view.sharedChanged).toBe(true);
	});
});
