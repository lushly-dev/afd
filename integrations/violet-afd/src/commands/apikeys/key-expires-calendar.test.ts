/**
 * Regression test for rejecting impossible calendar dates in `parseExplicitUtcTimestamp` (#3785):
 * V8 `Date.parse` silently rolls over dates like Feb 30 to Mar 2.
 */

import { describe, expect, it } from 'vitest';
import { parseExplicitUtcTimestamp } from './store.js';

describe('parseExplicitUtcTimestamp calendar date validation (#3785)', () => {
	it('rejects impossible calendar dates instead of rolling them over', () => {
		expect(parseExplicitUtcTimestamp('2027-02-30T00:00:00Z')).toBeNull();
		expect(parseExplicitUtcTimestamp('2026-02-29T00:00:00Z')).toBeNull();
		expect(parseExplicitUtcTimestamp('2027-04-31T12:00:00+02:00')).toBeNull();
		expect(parseExplicitUtcTimestamp('2028-02-29T00:00:00Z')).toBe('2028-02-29T00:00:00.000Z');
	});
});
