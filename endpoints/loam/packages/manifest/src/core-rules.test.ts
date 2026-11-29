/**
 * `lastSegment`, the skill rule's reading of a path (spec/plugin-manifest.md, `skills`), without the backtracking
 * pattern it replaced (code scanning #12).
 */
import { describe, expect, it } from 'vitest';
import { lastSegment } from './core-rules.js';

/** What the rule read before: the pattern code scanning flagged, kept here to hold the two to the same answers. */
const before = (path: string): string | undefined => path.replace(/\/+$/, '').split('/').at(-1);

describe('lastSegment', () => {
	it.each([
		'skills/triage',
		'skills/triage/',
		'skills/triage///',
		'triage',
		'',
		'/',
		'///',
		'/skills/triage',
		'skills//triage',
		'skills//triage//',
	])('reads %j as the replaced pattern did', (path) => {
		expect(lastSegment(path)).toBe(before(path));
	});

	it('reads a long run of slashes in linear time', () => {
		const path = `${'/'.repeat(200_000)}x/`;
		const started = performance.now();
		expect(lastSegment(path)).toBe('x');
		expect(lastSegment('/'.repeat(200_000))).toBe('');
		expect(performance.now() - started).toBeLessThan(1_000);
	});
});
