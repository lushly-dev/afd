/**
 * An operation undone in V7 leaves the last action's Undo (the F7c reviews' O7).
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { op } from './operations.js';
import { ok, scripted } from './scripted.js';

describe('Undo', () => {
	it("takes an operation undone in V7 out of the last action's Undo", async () => {
		const { client, named } = scripted({
			'mail-archive': [(input) => ok(op(input.account === 1 ? 70 : 71, 'done'))],
			'mail-operation-undo': [
				(input) =>
					ok(op(80, 'done', { command: 'mail-operation-undo', undoOf: Number(input.operation) })),
			],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'archive' }, [
			{ account: 1, messages: [1] },
			{ account: 2, messages: [2] },
		]);
		await changes.undoOne(70);
		expect(changes.last).toEqual([71]);
		await changes.undo();
		expect(named('mail-operation-undo').map((call) => call.input.operation)).toEqual([70, 71]);
	});
});
