/**
 * @fileoverview Regression test: a single hanging stream revalidation is bounded by
 * `revalidateTimeoutMs` so later global passes still run on newly reserved streams.
 */

import { describe, expect, it } from 'vitest';
import { createRelaySubscriptions } from './subscriptions.js';

describe('RelaySubscriptions.revalidate timeout and wave isolation', () => {
	it('bounds a hanging stream revalidation so follow-up passes still run on other streams', async () => {
		const subscriptions = createRelaySubscriptions({ revalidateTimeoutMs: 60 });
		let checkedSecond = 0;

		// Stream 1's revalidation never settles.
		const release1 = subscriptions.reserve({
			person: 'usr_bea',
			sessionId: 'sid_bea_1',
			instance: 'work',
			project: undefined,
			terminate() {},
			revalidate: () => new Promise<void>(() => {}),
		});
		expect(release1).toBeDefined();

		try {
			const pass1 = subscriptions.revalidate();

			// Reserve stream 2 while pass 1 is stuck on stream 1, then trigger pass 2.
			const release2 = subscriptions.reserve({
				person: 'usr_olu',
				sessionId: 'sid_olu_1',
				instance: 'work',
				project: undefined,
				terminate() {},
				async revalidate() {
					checkedSecond++;
				},
			});
			expect(release2).toBeDefined();

			try {
				const pass2 = subscriptions.revalidate();

				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						Promise.all([pass1, pass2]),
						new Promise<never>((_resolve, reject) => {
							timer = setTimeout(
								() => reject(new Error('revalidate hung past revalidateTimeoutMs')),
								500
							);
						}),
					]);
				} finally {
					if (timer !== undefined) clearTimeout(timer);
				}

				expect(checkedSecond).toBe(1);
			} finally {
				release2?.();
			}
		} finally {
			release1?.();
		}
	});
});
