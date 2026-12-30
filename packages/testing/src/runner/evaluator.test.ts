/**
 * Tests for step evaluator
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { describe, expect, it, vi } from 'vitest';
import { evaluateResult } from '../runner/evaluator.js';
import { evaluateStep } from '../runner/scenario-runner.js';
import type { Expectation, Step } from '../types/scenario.js';

describe('Evaluator', () => {
	describe('evaluateResult', () => {
		describe('success assertion', () => {
			it('should pass when success matches', () => {
				const actual: CommandResult<unknown> = { success: true, data: {} };
				const expected: Expectation = { success: true };

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
				expect(result.assertions).toHaveLength(1);
				expect(result.assertions.at(0)?.passed).toBe(true);
			});

			it('should fail when success does not match', () => {
				const actual: CommandResult<unknown> = { success: false };
				const expected: Expectation = { success: true };

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(false);
				expect(result.assertions.at(0)?.passed).toBe(false);
			});
		});

		describe('data assertions', () => {
			it('should validate simple data equality', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { title: 'Buy groceries', completed: false },
				};
				const expected: Expectation = {
					success: true,
					data: { title: 'Buy groceries' },
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should fail on data mismatch', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { title: 'Buy groceries' },
				};
				const expected: Expectation = {
					success: true,
					data: { title: 'Go shopping' },
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(false);
			});

			it('should handle nested data paths', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: {
						user: { name: 'John', email: 'john@example.com' },
					},
				};
				const expected: Expectation = {
					success: true,
					data: {
						user: { name: 'John' },
					},
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should treat inherited prototype properties as missing', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { items: ['a'] },
				};
				const expected: Expectation = {
					success: true,
					data: {
						toString: { notExists: true },
						'items.push': { notExists: true },
					},
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});
		});

		describe('arrays holding objects', () => {
			const violations: CommandResult<unknown> = {
				success: true,
				data: {
					violations: [
						{ number: 203, rule: 'several execution profiles: keep one execution profile' },
						{ number: 207, rule: 'execution:expert-escalation unassigned' },
					],
					ids: [1, 2],
				},
			};
			const check = (data: Record<string, unknown>) =>
				evaluateResult(violations, { success: true, data });

			it('match item by item, each object checking only the fields it names', () => {
				const result = check({
					violations: [{ number: 203, rule: { contains: 'one execution' } }, { number: 207 }],
				});

				expect(result.passed).toBe(true);
				expect(result.assertions.map((a) => a.path)).toEqual([
					'success',
					'data.violations[0].number',
					'data.violations[0].rule',
					'data.violations[1].number',
				]);
			});

			function sparseResult(length: number) {
				const getter = vi.fn(() => ({ id: 7 }));
				const prototype = Object.create(Array.prototype);
				Object.defineProperty(prototype, 0, { get: getter });
				const items = new Array(length);
				Object.setPrototypeOf(items, prototype);
				return { actual: { success: true, data: { items } }, getter };
			}

			it.each([1, 2])(
				'reject inherited items without reading them at array length %i',
				(length) => {
					const { actual, getter } = sparseResult(length);
					const indexed = evaluateResult(actual, { success: true, data: { 'items[0].id': 7 } });
					const nested = evaluateResult(actual, { success: true, data: { items: [{ id: 7 }] } });

					expect(indexed.passed).toBe(false);
					expect(nested.passed).toBe(false);
					expect(getter).not.toHaveBeenCalled();
				}
			);

			it('report a list type mismatch without reading the object', () => {
				const getter = vi.fn(() => 1);
				const object = Object.defineProperty({}, 'id', { get: getter, enumerable: true });
				const step = {
					command: 'item-list',
					expect: { success: true, data: { items: [{ id: 1 }] } },
				};
				for (const items of ['x', object]) {
					const result = evaluateStep(step, 'list', { success: true, data: { items } }, 1);
					expect(result.error?.message).toBe(
						`data.items expected an array, received ${typeof items}`
					);
				}
				expect(getter).not.toHaveBeenCalled();
			});

			it('report a step length mismatch without reading inherited items', () => {
				const { actual, getter } = sparseResult(2);
				const step = {
					command: 'item-list',
					expect: { success: true, data: { items: [{ id: 7 }] } },
				};
				expect(evaluateStep(step, 'list', actual, 1).outcome).toBe('fail');
				expect(getter).not.toHaveBeenCalled();
			});

			it('require an own slot even when the matcher accepts undefined', () => {
				const { actual, getter } = sparseResult(1);
				const expected = { success: true, data: { items: [{ exists: false }] } };
				expect(evaluateResult(actual, expected).passed).toBe(false);
				expect(getter).not.toHaveBeenCalled();
				expect(
					evaluateResult({ success: true, data: { items: [undefined] } }, expected).passed
				).toBe(true);
			});

			it('fail on a wrong field or matcher, naming the item', () => {
				const result = check({
					violations: [{ number: 203, rule: { contains: 'two' } }, { number: 207 }],
				});

				expect(result.passed).toBe(false);
				const failed = result.assertions.filter((a) => !a.passed);
				expect(failed.map((a) => a.path)).toEqual(['data.violations[0].rule']);
			});

			it('fail on a different length, still checking the items both arrays have', () => {
				const result = check({ violations: [{ number: 203 }] });

				expect(result.passed).toBe(false);
				const failed = result.assertions.filter((a) => !a.passed);
				expect(failed.map((a) => [a.path, a.matcher])).toEqual([['data.violations', 'length']]);
				expect(failed[0]?.description).toBe('✗ data.violations.length equals 1 (got 2)');
				expect(result.assertions.some((a) => a.path === 'data.violations[0].number')).toBe(true);
			});

			it.each([
				['x', 'string'],
				['none', 'string'],
				[null, 'null'],
				[1, 'number'],
				[{}, 'object'],
				[false, 'boolean'],
			] as const)('reject %j where an array of objects is expected', (items, type) => {
				const expected = [{ id: 1 }];
				const result = evaluateResult(
					{ success: true, data: { items } },
					{ success: true, data: { items: expected } }
				);
				expect(result.passed).toBe(false);
				expect(result.assertions.filter((a) => !a.passed)).toMatchObject([
					{ path: 'data.items', description: `data.items expected an array, received ${type}` },
				]);
			});

			it.each(['containsMatch', 'every'])('check list items inside %s', (matcher) => {
				const checkNested = (items: unknown) =>
					evaluateResult(
						{ success: true, data: { groups: [{ items }] } },
						{ success: true, data: { groups: { [matcher]: { items: [{ id: 1 }] } } } }
					).passed;
				for (const items of ['x', null, 1, {}, [{ id: 2 }]]) expect(checkNested(items)).toBe(false);
				expect(checkNested([{ id: 1 }])).toBe(true);
			});

			it('distinguish matching an item from checking text length', () => {
				const expected = { success: true, data: { items: [{ id: 1 }] } };
				expect(
					evaluateResult({ success: true, data: { items: [{ id: 1 }] } }, expected).passed
				).toBe(true);
				expect(
					evaluateResult({ success: true, data: { items: [{ id: 2 }] } }, expected).passed
				).toBe(false);
				expect(
					evaluateResult(
						{ success: true, data: { items: 'x' } },
						{ success: true, data: { items: { length: 1 } } }
					).passed
				).toBe(true);
			});

			it('keep comparing arrays of plain values, and equals, as a whole', () => {
				expect(check({ ids: [1, 2] }).passed).toBe(true);
				expect(check({ ids: [2, 1] }).passed).toBe(false);
				const literal = check({ violations: { equals: [{ number: 203 }, { number: 207 }] } });
				expect(literal.passed).toBe(false);
			});

			it('reject a malformed matcher inside an item', () => {
				expect(() => check({ violations: [{ rule: { contains: 1 } }, {}] })).toThrow(
					/Invalid assertion at data\.violations\[0\]\.rule: 'contains' expects a string/
				);
			});
		});

		describe('matchers', () => {
			it('should handle exists matcher', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { id: '123', createdAt: '2024-01-01' },
				};
				const expected: Expectation = {
					success: true,
					data: {
						id: { exists: true },
						createdAt: { exists: true },
					},
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should handle exists:false for missing fields', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { id: '123' },
				};
				const expected: Expectation = {
					success: true,
					data: {
						deletedAt: { exists: false },
					},
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should handle contains matcher', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { message: 'Todo created successfully' },
				};
				const expected: Expectation = {
					success: true,
					data: {
						message: { contains: 'successfully' },
					},
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should fail contains when substring not found', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { message: 'Todo created' },
				};
				const expected: Expectation = {
					success: true,
					data: {
						message: { contains: 'deleted' },
					},
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(false);
			});

			it('should handle length matcher for arrays', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { items: [1, 2, 3] },
				};
				const expected: Expectation = {
					success: true,
					data: {
						items: { length: 3 },
					},
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should handle gte matcher', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { count: 10 },
				};
				const expected: Expectation = {
					success: true,
					data: {
						count: { gte: 5 },
					},
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should handle lte matcher', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { count: 3 },
				};
				const expected: Expectation = {
					success: true,
					data: {
						count: { lte: 10 },
					},
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should handle between matcher', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { score: 75 },
				};
				const expected: Expectation = {
					success: true,
					data: {
						score: { between: [50, 100] },
					},
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should handle includes matcher for arrays', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { tags: ['urgent', 'work', 'review'] },
				};
				const expected: Expectation = {
					success: true,
					data: {
						tags: { includes: 'urgent' },
					},
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should handle matches (regex) matcher', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { id: 'todo-12345-abc' },
				};
				const expected: Expectation = {
					success: true,
					data: {
						id: { matches: '^todo-\\d+-[a-z]+$' },
					},
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			describe('arrays with empty slots', () => {
				const passes = (items: unknown[], matcher: Record<string, unknown>): boolean =>
					evaluateResult(
						{ success: true, data: { items } },
						{ success: true, data: { items: matcher } }
					).passed;
				const sparse = (length: number, own: Record<number, unknown> = {}): unknown[] =>
					Object.assign(new Array(length), own);
				/** One empty slot whose index 0 resolves to `value` through the prototype. */
				const inherited = (value: unknown): unknown[] =>
					Object.setPrototypeOf(
						new Array(1),
						Object.assign(Object.create(Array.prototype), { 0: value })
					);

				it('matches nested arrays like reported assertions, including empty slots', () => {
					const pattern = [{ id: { gte: 1, lte: 3 } }];
					for (const value of [
						sparse(1),
						inherited({ id: 2 }),
						[{ id: 2, extra: true }],
						[{ id: 4 }],
						[],
					]) {
						const full = evaluateResult(
							{ success: true, data: { value } },
							{ success: true, data: { value: pattern } }
						);
						expect(passes([value], { containsAll: [pattern] })).toBe(full.passed);
					}
				});

				it('stops at the first mismatch and formats only the reported assertion', () => {
					let formatted = 0;
					let visited = 0;
					const item = {
						id: 0,
						get later() {
							visited++;
							return true;
						},
						toJSON() {
							formatted++;
							return { id: 0 };
						},
					};
					expect(passes([item], { containsAll: [{ id: 1, later: true }] })).toBe(false);
					expect(visited).toBe(0);
					expect(passes([item], { containsAll: [{ exists: true }] })).toBe(true);
					expect(formatted).toBe(2);
				});

				it('equals an empty slot only to another empty slot', () => {
					expect(passes(sparse(2), { equals: [1, 2] })).toBe(false);
					expect(passes([1, 2], { equals: sparse(2) })).toBe(false);
					expect(passes(sparse(1), { equals: [undefined] })).toBe(false);
					expect(passes([undefined], { equals: sparse(1) })).toBe(false);
					expect(passes(inherited(1), { equals: [1] })).toBe(false);
					expect(passes(sparse(2, { 1: 'b' }), { equals: sparse(2, { 1: 'b' }) })).toBe(true);
				});

				it('fails every on an empty slot', () => {
					expect(passes(sparse(2, { 1: { ok: true } }), { every: { ok: true } })).toBe(false);
					expect(passes(inherited({ ok: true }), { every: { ok: true } })).toBe(false);
					expect(passes([], { every: { ok: true } })).toBe(true);
				});

				it('matches nothing in an empty slot', () => {
					const absent = { id: { exists: false } };
					expect(passes(sparse(1), { containsMatch: absent })).toBe(false);
					expect(passes(sparse(1), { containsAll: [absent] })).toBe(false);
					expect(passes(sparse(1), { notContainsMatch: absent })).toBe(true);
					expect(passes(sparse(2, { 1: { ok: true } }), { containsAll: [{ ok: true }] })).toBe(
						true
					);
				});

				it('ignores a value inherited through the prototype', () => {
					const item = { ok: true };
					expect(passes(inherited(item), { includes: item })).toBe(false);
					expect(passes(inherited(item), { containsMatch: item })).toBe(false);
					expect(passes(inherited(item), { containsAll: [item] })).toBe(false);
					expect(passes(inherited(item), { notContainsMatch: item })).toBe(true);
				});
			});

			it.each([
				['minLength', 1, true],
				['maxLength', 1, true],
				['minLength', 2, false],
				['maxLength', 0, false],
			])('checks %s: %i without reading the items', (matcher, limit, passed) => {
				const getter = vi.fn(() => 1);
				const item = Object.defineProperty({}, 'value', { get: getter, enumerable: true });
				const actual = { success: true, data: { items: [item] } };
				const step: Step = {
					command: 'item-list',
					expect: { success: true, data: { items: { [matcher]: limit } } },
				};

				const result = evaluateStep(step, 'list', actual, 1);

				expect(result.outcome).toBe(passed ? 'pass' : 'fail');
				if (!passed) expect(result.error?.message).toContain('(got 1)');
				expect(getter).not.toHaveBeenCalled();
			});
		});

		describe('error assertions', () => {
			it('should validate error code', () => {
				const actual: CommandResult<unknown> = {
					success: false,
					error: { code: 'NOT_FOUND', message: 'Item not found' },
				};
				const expected: Expectation = {
					success: false,
					error: { code: 'NOT_FOUND' },
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should validate error message contains', () => {
				const actual: CommandResult<unknown> = {
					success: false,
					error: { code: 'VALIDATION_ERROR', message: 'Title is required' },
				};
				const expected: Expectation = {
					success: false,
					error: { message: 'required' },
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});
		});

		describe('reasoning and confidence', () => {
			it('should validate reasoning contains', () => {
				const actual = {
					success: true,
					data: {},
					reasoning: 'Applied override from Xbox config',
				};
				const expected: Expectation = {
					success: true,
					reasoning: 'Xbox',
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should validate confidence threshold', () => {
				const actual = {
					success: true,
					data: {},
					confidence: 0.95,
				};
				const expected: Expectation = {
					success: true,
					confidence: 0.8,
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(true);
			});

			it('should fail when confidence below threshold', () => {
				const actual = {
					success: true,
					data: {},
					confidence: 0.5,
				};
				const expected: Expectation = {
					success: true,
					confidence: 0.8,
				};

				const result = evaluateResult(actual, expected);

				expect(result.passed).toBe(false);
			});
		});

		describe('assertion results', () => {
			it('should include human-readable descriptions', () => {
				const actual: CommandResult<unknown> = {
					success: true,
					data: { count: 10 },
				};
				const expected: Expectation = {
					success: true,
					data: { count: { gte: 5 } },
				};

				const result = evaluateResult(actual, expected);

				expect(result.assertions.length).toBeGreaterThan(0);
				const gteAssertion = result.assertions.find((a) => a.matcher === 'gte');
				expect(gteAssertion?.description).toBeDefined();
				expect(gteAssertion?.description).toContain('count');
			});
		});
	});
});

describe('metadata expectations (#3198)', () => {
	const replay: CommandResult<unknown> = {
		success: true,
		data: { id: 't1' },
		metadata: { idempotentReplay: true, traceId: 'abc' },
	};

	it('checks the named metadata fields and ignores the rest', () => {
		expect(
			evaluateResult(replay, { success: true, metadata: { idempotentReplay: true } }).passed
		).toBe(true);
		const miss = evaluateResult(
			{ success: true, data: {} },
			{ success: true, metadata: { idempotentReplay: true } }
		);
		expect(miss.passed).toBe(false);
		expect(miss.assertions.find((a) => a.path === 'metadata.idempotentReplay')?.passed).toBe(false);
	});

	it('checks metadata on a failure too, with matchers', () => {
		const refused: CommandResult<unknown> = {
			success: false,
			error: { code: 'BUSY', message: 'Busy' },
			metadata: { traceId: 'abc' },
		};
		expect(
			evaluateResult(refused, { success: false, metadata: { traceId: { exists: true } } }).passed
		).toBe(true);
		expect(
			evaluateResult(refused, { success: false, metadata: { idempotentReplay: { exists: true } } })
				.passed
		).toBe(false);
	});
});
