import { describe, expect, it } from 'vitest';
import { statusForErrorCode } from '../src/respond.js';

describe('a command CONFLICT over HTTP', () => {
	it('answers 409, as the service maps 409 back to CONFLICT', () => {
		// violet-key-revoke refuses to revoke the calling key with CONFLICT (#3716)
		expect(statusForErrorCode('CONFLICT')).toBe(409);
	});
});
