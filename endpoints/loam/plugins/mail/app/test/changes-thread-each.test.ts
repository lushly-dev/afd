/**
 * V2's thread is changed message by message in each one's account, read to its end, and a longer one is said
 * to be cut (the F7c reviews' O8).
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { op } from './operations.js';
import { ok, scripted } from './scripted.js';

describe("V2's thread", () => {
	it("changes V2's thread message by message in each one's account, and says when it is longer than the app reads", async () => {
		const pages = Array.from({ length: 20 }, (_, page) =>
			ok({
				thread: 5,
				messages: [
					{ message: page * 2 + 1, account: 1 },
					{ message: page * 2 + 2, account: 2 },
				],
				nextCursor: `c${page}`,
			})
		);
		const { client, named } = scripted({
			'mail-thread-open': pages,
			'mail-mark': [
				(input) => ok(op(input.account === 1 ? 61 : 62, 'done', { command: 'mail-mark' })),
			],
		});
		const changes = new Changes(client);
		await changes.perform({ kind: 'read' }, [{ account: null, thread: 5, each: true }]);
		expect(named('mail-thread-open')).toHaveLength(20);
		expect(
			named('mail-mark').map((call) => [
				call.input.account,
				(call.input.messages as number[]).length,
			])
		).toEqual([
			[1, 20],
			[2, 20],
		]);
		expect(changes.outcomes.at(-1)?.text).toBe(
			'1 thread is longer than the app reads: its later messages were not changed'
		);
	});
});
