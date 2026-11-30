/**
 * A move sends only the target mailbox's account's mail (the F7c reviews' O8, Move from V2's thread).
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { op } from './operations.js';
import { ok, scripted } from './scripted.js';

describe('Move', () => {
	it("moves only the target mailbox's account's mail", async () => {
		const { client, named } = scripted({
			'mail-label': [ok(op(90, 'done', { command: 'mail-label' }))],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'move', mailbox: 5, account: 1 }, [
			{ account: 1, messages: [1] },
			{ account: 2, messages: [2, 3] },
		]);
		expect(named('mail-label').map((call) => call.input)).toEqual([
			{ messages: [1], account: 1, mailbox: 5 },
		]);
		expect(changes.outcomes.at(-1)?.text).toBe('2 messages of another account were not moved');
	});
});
