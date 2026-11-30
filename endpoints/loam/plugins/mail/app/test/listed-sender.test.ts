/**
 * @fileoverview A listed sender with no address (F7b's review): a thread whose newest message is being derived
 * again, or an engine before E6, gives an empty or missing address, and the row shows the value alone, escaped,
 * never "(no address)" beside an address.
 */

import { describe, expect, it } from 'vitest';
import { whoListed } from '../src/text.js';

const RLO = '‮';

describe('a listed sender with an empty or missing address', () => {
	it('shows the value alone, escaped', () => {
		expect(whoListed('bare@example.com', '')).toBe('bare@example.com');
		expect(whoListed(`Ada${RLO}`, '')).toBe('Ada[U+202E]');
		expect(whoListed('Ada', undefined)).toBe('Ada');
		expect(whoListed('Ada', '   ')).toBe('Ada');
	});
});
