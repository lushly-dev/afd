import { describe, expect, it } from 'vitest';
import { clampTimerDelay, MAX_TIMER_MS } from './timer.js';

describe('clampTimerDelay', () => {
	it('keeps values within [0, MAX_TIMER_MS] unchanged', () => {
		expect(MAX_TIMER_MS).toBe(2_147_483_647);
		expect(clampTimerDelay(0)).toBe(0);
		expect(clampTimerDelay(0.5)).toBe(0.5);
		expect(clampTimerDelay(50)).toBe(50);
		expect(clampTimerDelay(MAX_TIMER_MS)).toBe(MAX_TIMER_MS);
	});

	it('clamps delays above 2^31 - 1 ms to MAX_TIMER_MS', () => {
		expect(clampTimerDelay(MAX_TIMER_MS + 1)).toBe(MAX_TIMER_MS);
		expect(clampTimerDelay(3_000_000_000)).toBe(MAX_TIMER_MS);
		expect(clampTimerDelay(Number.MAX_SAFE_INTEGER)).toBe(MAX_TIMER_MS);
		expect(clampTimerDelay(Number.MAX_VALUE)).toBe(MAX_TIMER_MS);
		expect(clampTimerDelay(Number.POSITIVE_INFINITY)).toBe(MAX_TIMER_MS);
	});

	it('clamps negative, -0, -Infinity, and NaN delays to 0', () => {
		expect(Object.is(clampTimerDelay(-0), 0)).toBe(true);
		expect(clampTimerDelay(-1)).toBe(0);
		expect(clampTimerDelay(Number.NEGATIVE_INFINITY)).toBe(0);
		expect(clampTimerDelay(Number.NaN)).toBe(0);
	});
});
