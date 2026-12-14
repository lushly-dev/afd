/**
 * @fileoverview Regression test: overlapping global `RelaySubscriptions.revalidate()` calls
 * coalesce into a single in-flight pass plus at most one follow-up pass.
 */

import { describe, expect, it, vi } from 'vitest';
import { createRelaySubscriptions } from './subscriptions.js';

describe('RelaySubscriptions.revalidate coalescing', () => {
	it('coalesces overlapping global revalidate calls into at most one running pass plus one follow-up', async () => {
		const subscriptions = createRelaySubscriptions();
		let calls = 0;
		const releases: Array<() => void> = [];

		const release = subscriptions.reserve({
			person: 'usr_bea',
			sessionId: 'sid_bea_1',
			instance: 'work',
			project: undefined,
			terminate() {},
			async revalidate() {
				calls++;
				await new Promise<void>((resolve) => {
					releases.push(resolve);
				});
			},
		});
		expect(release).toBeDefined();

		try {
			// Fire 5 overlapping global revalidations while pass 1 is still in flight.
			const p1 = subscriptions.revalidate();
			const p2 = subscriptions.revalidate();
			const p3 = subscriptions.revalidate();
			const p4 = subscriptions.revalidate();
			const p5 = subscriptions.revalidate();

			// Only ONE pass should have started concurrently.
			expect(calls).toBe(1);
			expect(releases).toHaveLength(1);

			// Release pass 1 -> exactly ONE coalesced follow-up pass runs.
			releases.shift()?.();
			await vi.waitFor(() => expect(calls).toBe(2));
			expect(releases).toHaveLength(1);

			// Release pass 2 -> all 5 callers settle, total calls = 2 (never 5).
			releases.shift()?.();
			await Promise.all([p1, p2, p3, p4, p5]);
			expect(calls).toBe(2);
		} finally {
			release?.();
		}
	});
});
