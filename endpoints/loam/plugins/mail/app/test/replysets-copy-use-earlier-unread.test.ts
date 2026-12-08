// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): writing from an earlier copy, reopened with no read of the set
 * that succeeds. One finding of the third review of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { type ReplySetFields, resetReplysets, syncReplysets } from '../src/replysets-element.js';
import { anew, DAY, row, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { failed, ok } from './scripted.js';

describe('V9: "Use this writing" is offered only on a set read (#4453)', () => {
	it('review 31: with no set read it is not offered; once the other copy is read it is', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		view.typeShared('Friday instead.');
		mail.list = ok({ replysets: [row(MADE + DAY)], nextCursor: null });
		await view.openList();
		mail.now = failed('STORE_FAILED', 'busy');
		await view.openSet(1);
		expect(view.set).toBeNull();
		expect(view.earlier).toBe(true);
		const host = {} as ReplySetFields;
		resetReplysets(host);
		syncReplysets(host, view, '');
		expect(host.replysetCanUseEarlier).toBe(false);
		mail.now = ok(anew(1, 4, written(3)));
		await view.retry(1);
		syncReplysets(host, view, '');
		expect(host.replysetCanUseEarlier).toBe(true);
	});
});
