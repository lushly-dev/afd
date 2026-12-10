/**
 * F9b review regression (ID 14): `ReplySetBatchState.batchOf` checks `set` object identity in
 * addition to the cache key so two distinct `ReplySetData` objects sharing the same id, copy,
 * revision, readAt and reply states never reuse a stale `BatchV1`.
 */

import { describe, expect, it } from 'vitest';
import { ReplySetBatchState } from '../src/replyset-batch.js';
import type { ReplySetData } from '../src/replyset-data.js';
import { replysetData, written } from './replyset-fixtures.js';

describe('F9b ID 14: ReplySetBatchState.batchOf checks set identity', () => {
	it('recomputes BatchV1 for a distinct ReplySetData object at the same revision and millisecond', () => {
		const state = new ReplySetBatchState();
		const first = replysetData(1, 4, written(2), { sharedText: 'First text.' })
			.replyset as unknown as ReplySetData;
		const second = replysetData(1, 4, written(2), { sharedText: 'Second text.' })
			.replyset as unknown as ReplySetData;
		const readAt = 1_765_000_000_000;

		const batch1 = state.batchOf(first, (r) => r.state, readAt, false);
		const batch1Again = state.batchOf(first, (r) => r.state, readAt, false);
		const batch2 = state.batchOf(second, (r) => r.state, readAt, false);

		expect(batch1Again).toBe(batch1);
		expect(batch2).not.toBe(batch1);
		expect(batch1?.shared.find((f) => f.key === 'sharedText')?.text).toBe('First text.');
		expect(batch2?.shared.find((f) => f.key === 'sharedText')?.text).toBe('Second text.');
	});
});
