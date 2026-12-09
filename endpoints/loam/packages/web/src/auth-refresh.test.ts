/**
 * The provider page's refresh (phase 3's 4.3): every 60 seconds while the page is visible, and at once when it
 * becomes visible or comes online, it tells the kernel membership may have changed, which runs the team snapshot's
 * settle. Phase 7's P7-B4 (10.6) rests on it: another browser hears of a revocation within 60 seconds while visible,
 * which `kernel/src/builder/revoke.test.ts` drives through the same watcher.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProviderAdapter, REFRESH_EVERY_MS } from './auth';

afterEach(() => {
	vi.unstubAllGlobals();
});

/** A page whose timers and events the test drives. */
function fakeView() {
	const events = new EventTarget();
	const documentEvents = new EventTarget();
	const intervals: Array<{ run: () => void; every: number }> = [];
	const document = Object.assign(documentEvents, {
		visibilityState: 'visible' as DocumentVisibilityState,
	});
	const view = Object.assign(events, {
		document,
		setInterval: (run: () => void, every: number) => intervals.push({ run, every }),
	});
	return { view: view as unknown as Window, document, intervals };
}

describe('the provider page’s refresh', () => {
	it('tells the kernel every 60 seconds while visible, not while hidden, and at once on becoming visible or online', () => {
		// The adapter's own session reads go nowhere in this test.
		vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
		const { view, document, intervals } = fakeView();
		const membershipMayHaveChanged = vi.fn();
		createProviderAdapter(
			'https://loam.example/auth',
			{ status: 'unauthenticated', session: null, user: null },
			{ membershipMayHaveChanged },
			view
		);

		expect(REFRESH_EVERY_MS).toBe(60_000);
		expect(intervals.map((interval) => interval.every)).toEqual([60_000]);
		const tick = () => {
			for (const interval of intervals) interval.run();
		};

		tick();
		expect(membershipMayHaveChanged).toHaveBeenCalledTimes(1);

		document.visibilityState = 'hidden';
		tick();
		expect(membershipMayHaveChanged).toHaveBeenCalledTimes(1);

		document.visibilityState = 'visible';
		document.dispatchEvent(new Event('visibilitychange'));
		expect(membershipMayHaveChanged).toHaveBeenCalledTimes(2);

		view.dispatchEvent(new Event('online'));
		expect(membershipMayHaveChanged).toHaveBeenCalledTimes(3);
	});
});
