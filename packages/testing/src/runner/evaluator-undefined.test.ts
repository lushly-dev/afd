import { success } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { evaluateResult } from './evaluator.js';

/** Whether a todo with no note, as an in-process handler returns it, passes `{ equals: expected }`. */
const passes = (expected: unknown) =>
	evaluateResult(success({ todo: { id: 't1', note: undefined } }), {
		success: true,
		data: { todo: { equals: expected } },
	}).passed;

describe('equals on a result that holds an undefined field', () => {
	it('fails when an expected field has another value', () => {
		expect(passes({ id: 't2', owner: 'sam' })).toBe(false);
	});

	it('fails when an expected field is missing', () => {
		expect(passes({ id: 't1', owner: 'sam' })).toBe(false);
	});

	it('passes when only the undefined field is left out', () => {
		expect(passes({ id: 't1' })).toBe(true);
	});

	it('does not count an item with a missing field as included', () => {
		const includes = (expected: unknown) =>
			evaluateResult(success({ todos: [{ id: 't1', note: undefined }] }), {
				success: true,
				data: { todos: { includes: expected } },
			}).passed;

		expect(includes({ id: 't1', owner: 'sam' })).toBe(false);
		expect(includes({ id: 't1' })).toBe(true);
	});
});
