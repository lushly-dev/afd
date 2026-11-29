import { describe, expect, it } from 'vitest';
import { caseCaptureOptions } from './pack-run.js';

describe('a pack case capture', () => {
	it('runs the accessibility check a pass asks for', () => {
		expect(caseCaptureOptions(true)).toEqual({ accessibility: true });
		expect(caseCaptureOptions(false)).toEqual({ accessibility: false });
	});

	it('skips it on a remount, which is compared on its elements alone (#2910)', () => {
		expect(caseCaptureOptions(true, '<x-a></x-a>')).toEqual({
			accessibility: false,
			remount: '<x-a></x-a>',
		});
	});
});
