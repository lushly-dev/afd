/**
 * `withoutTrailingSlashes`, the linear strip that replaced `/\/+$/` (#3358), held to that pattern's answers and to
 * linear time on the input that made it polynomial.
 */
import { describe, expect, it } from 'vitest';
import { withoutTrailingSlashes } from './file-rules.js';

/** What the callers read before: the pattern code scanning flags, kept here to hold the two to the same answers. */
const before = (value: string): string => value.replace(/\/+$/, '');

describe('withoutTrailingSlashes', () => {
	it.each([
		'',
		'/',
		'///',
		'skills/triage',
		'skills/triage/',
		'skills/triage///',
		'/skills//triage//',
		'https://models.example/v1',
		'https://models.example/v1/',
		'https://models.example/v1///',
		'http://127.0.0.1:8080//',
	])('strips %j as the replaced pattern did', (value) => {
		expect(withoutTrailingSlashes(value)).toBe(before(value));
	});

	it('reads a long run of slashes not at the end in linear time', () => {
		const started = performance.now();
		expect(withoutTrailingSlashes(`${'/'.repeat(200_000)}x`)).toBe(`${'/'.repeat(200_000)}x`);
		expect(withoutTrailingSlashes(`x${'/'.repeat(200_000)}`)).toBe('x');
		expect(performance.now() - started).toBeLessThan(1_000);
	});
});
