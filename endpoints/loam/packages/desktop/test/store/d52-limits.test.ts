/**
 * D52 ceiling and enforcement matrix (#3592): local Windows keeps the strict 50 ms S1 ceiling,
 * while hosted `windows-latest` CI gets 75 ms headroom for 51.4–56.3 ms runner noise while still enforcing.
 */
import { describe, expect, it } from 'vitest';
import { d52Limits } from '../d52-limits.js';

describe('d52Limits (#3592)', () => {
	it('enforces 50 ms S1 on local Windows and 75 ms on hosted Windows CI', () => {
		expect(d52Limits('win32', false)).toEqual({
			s1Ceiling: 50,
			s1Enforced: true,
			s2Ceiling: 3_500,
			s2Enforced: true,
			coldStartCeiling: 2_500,
			coldStartEnforced: true,
		});
		expect(d52Limits('win32', true)).toEqual({
			s1Ceiling: 75,
			s1Enforced: true,
			s2Ceiling: 3_500,
			s2Enforced: true,
			coldStartCeiling: 2_500,
			coldStartEnforced: true,
		});
	});

	it('keeps Linux S1 recorded only and S2 enforced only off CI (#1408)', () => {
		expect(d52Limits('linux', false)).toMatchObject({
			s1Ceiling: 50,
			s1Enforced: false,
			s2Ceiling: 2_000,
			s2Enforced: true,
			coldStartEnforced: false,
		});
		expect(d52Limits('linux', true)).toMatchObject({
			s1Ceiling: 50,
			s1Enforced: false,
			s2Ceiling: 2_000,
			s2Enforced: false,
			coldStartEnforced: false,
		});
	});
});
