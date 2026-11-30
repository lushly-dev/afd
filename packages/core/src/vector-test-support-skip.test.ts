/**
 * `namedCases` skips by a section's own names only: a case named after an `Object.prototype`
 * member still runs (#3156; the shared helpers' other cases are in `vector-test-support.test.ts`).
 */
import { describe, expect, it } from 'vitest';
import { namedCases } from '../test-support/vectors.js';

describe('namedCases', () => {
	it('runs a case named after an Object.prototype member', () => {
		const [row] = namedCases([{ name: 'constructor' }], { skip: {} });
		expect(row?.skip).toBeUndefined();
	});
});
