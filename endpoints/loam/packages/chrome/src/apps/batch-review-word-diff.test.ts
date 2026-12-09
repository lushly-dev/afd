import { describe, expect, it } from 'vitest';
import { computeWordDiff } from './batch-review-plan.js';

describe('F9a finding 23: computeWordDiff prefix/suffix stripping and complexity guard', () => {
	it('finding 23: strips common prefix/suffix before DP guard and reports too-complex below 48 KiB', () => {
		const words = Array.from({ length: 320 }, (_, i) => `word${i}`);
		const base = words.join(' ');
		const changedWords = [...words];
		changedWords[160] = 'CHANGED';
		const target = changedWords.join(' ');
		const result = computeWordDiff(base, target);
		expect(result.marked).toBe(true);
		if (result.marked) {
			expect(result.spans.some((s) => s.kind === 'del' && s.text === 'word160')).toBe(true);
			expect(result.spans.some((s) => s.kind === 'add' && s.text === 'CHANGED')).toBe(true);
		}

		const left = Array.from({ length: 400 }, (_, i) => `a${i}`).join(' ');
		const right = Array.from({ length: 400 }, (_, i) => `b${i}`).join(' ');
		expect(computeWordDiff(left, right)).toEqual({ marked: false, reason: 'too-complex' });
	});
});
