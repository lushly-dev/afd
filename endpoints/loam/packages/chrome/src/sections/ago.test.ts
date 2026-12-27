/** How long ago a project was worked on, in Node (phase 2 specification, 7.7). */

import { describe, expect, it } from 'vitest';
import { agoOf } from './ago.js';
import { dateOf } from './dom.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 24, 12);
const words = (count: number, unit: Intl.RelativeTimeFormatUnit) =>
	new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' }).format(-count, unit);

describe('agoOf (#5769)', () => {
	it('says how long ago in the largest unit that fits, and the date from a month on', () => {
		for (const [past, said] of [
			// A clock a little ahead of this one, on another device.
			[-5 * MINUTE, 'Just now'],
			[0, 'Just now'],
			[MINUTE - 1, 'Just now'],
			[MINUTE, words(1, 'minute')],
			[HOUR - 1, words(59, 'minute')],
			[HOUR, words(1, 'hour')],
			[DAY - 1, words(23, 'hour')],
			[DAY, words(1, 'day')],
			[30 * DAY - 1, words(29, 'day')],
			[30 * DAY, dateOf(NOW - 30 * DAY)],
		] as const)
			expect(agoOf(NOW - past, NOW), String(past)).toBe(said);
	});
});
