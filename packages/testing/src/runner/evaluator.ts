/**
 * @lushly-dev/afd-testing - Step Evaluator
 *
 * Compares actual command results against expected values defined in scenarios.
 * Supports various matchers: equals, contains, exists, length, gte, lte, etc.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { isCommandRecovery } from '@lushly-dev/afd-core/errors';
import {
	findExpectationProblems,
	InvalidExpectationError,
	isAssertionMatcher,
} from '../types/matchers.js';
import type { AssertionResult, StepError } from '../types/report.js';
import type { AssertionMatcher, Expectation } from '../types/scenario.js';
import { getValueAtPath } from './step-references.js';

// ============================================================================
// Evaluation Result Types
// ============================================================================

export interface EvaluationResult {
	/** Whether all assertions passed */
	passed: boolean;

	/** Individual assertion results */
	assertions: AssertionResult[];

	/** Overall error if evaluation failed for unexpected reasons */
	error?: StepError;
}

// ============================================================================
// Main Evaluation Function
// ============================================================================

/**
 * Evaluate a command result against an expectation.
 *
 * @param actual - The actual CommandResult from executing a command
 * @param expected - The Expectation from the scenario
 * @returns EvaluationResult with pass/fail status and detailed assertions
 * @throws InvalidExpectationError when a data assertion is malformed, such as
 *   a matcher object mixed with other keys or a matcher given the wrong type
 */
export function evaluateResult(
	actual: CommandResult<unknown>,
	expected: Expectation
): EvaluationResult {
	const problems = findExpectationProblems(expected);
	if (problems.length > 0) {
		throw new InvalidExpectationError(problems);
	}

	const assertions: AssertionResult[] = [];
	let allPassed = true;

	// Check success status
	const successAssertion = evaluateAssertion('success', actual.success, expected.success, 'equals');
	assertions.push(successAssertion);
	if (!successAssertion.passed) {
		allPassed = false;
	}

	// If expecting success, check data assertions
	if (expected.success && expected.data) {
		const dataAssertions = evaluateDataAssertions(actual.data, expected.data, 'data');
		for (const assertion of dataAssertions) {
			assertions.push(assertion);
			if (!assertion.passed) {
				allPassed = false;
			}
		}
	}

	// Metadata is checked on a success or a failure
	if (expected.metadata) {
		const metadataAssertions = evaluateDataAssertions(
			(actual as unknown as Record<string, unknown>).metadata,
			expected.metadata,
			'metadata'
		);
		for (const assertion of metadataAssertions) {
			assertions.push(assertion);
			if (!assertion.passed) {
				allPassed = false;
			}
		}
	}

	// If expecting failure, check error assertions
	if (!expected.success && expected.error) {
		if (expected.error.code !== undefined) {
			const codeAssertion = evaluateAssertion(
				'error.code',
				(actual.error as Record<string, unknown> | undefined)?.code,
				expected.error.code,
				'equals'
			);
			assertions.push(codeAssertion);
			if (!codeAssertion.passed) {
				allPassed = false;
			}
		}

		if (expected.error.message !== undefined) {
			const messageAssertion = evaluateAssertion(
				'error.message',
				(actual.error as Record<string, unknown> | undefined)?.message,
				expected.error.message,
				'contains'
			);
			assertions.push(messageAssertion);
			if (!messageAssertion.passed) {
				allPassed = false;
			}
		}

		const expectedRecovery = expected.error.recovery;
		if (expectedRecovery !== undefined) {
			const actualRecovery = (actual.error as Record<string, unknown> | undefined)?.recovery;
			const recoveryAssertions =
				actualRecovery == null
					? [evaluateAssertion('error.recovery', actualRecovery, true, 'exists')]
					: isCommandRecovery(actualRecovery)
						? evaluateDataAssertions(actualRecovery, expectedRecovery, 'error.recovery')
						: [unreadableRecovery(actualRecovery, expectedRecovery)];
			for (const assertion of recoveryAssertions) {
				assertions.push(assertion);
				if (!assertion.passed) {
					allPassed = false;
				}
			}
		}

		const expectedDetails = expected.error.details;
		if (expectedDetails !== undefined) {
			const actualDetails = (actual.error as Record<string, unknown> | undefined)?.details;
			const detailsAssertions = isAssertionMatcher(expectedDetails, 'error.details')
				? evaluateMatcherAssertions('error.details', actualDetails, expectedDetails)
				: actualDetails == null
					? [evaluateAssertion('error.details', actualDetails, true, 'exists')]
					: evaluateDataAssertions(actualDetails, expectedDetails, 'error.details');
			for (const assertion of detailsAssertions) {
				assertions.push(assertion);
				if (!assertion.passed) {
					allPassed = false;
				}
			}
		}

		const expectedSuggestion = expected.error.suggestion;
		if (expectedSuggestion !== undefined) {
			const actualSuggestion = (actual.error as Record<string, unknown> | undefined)?.suggestion;
			const suggestionAssertions = isAssertionMatcher(expectedSuggestion, 'error.suggestion')
				? evaluateMatcherAssertions('error.suggestion', actualSuggestion, expectedSuggestion)
				: [evaluateAssertion('error.suggestion', actualSuggestion, expectedSuggestion, 'contains')];
			for (const assertion of suggestionAssertions) {
				assertions.push(assertion);
				if (!assertion.passed) {
					allPassed = false;
				}
			}
		}
	}

	// Check reasoning assertion (if specified)
	if (expected.reasoning !== undefined) {
		const reasoningAssertion = evaluateAssertion(
			'reasoning',
			(actual as unknown as Record<string, unknown>).reasoning,
			expected.reasoning,
			'contains'
		);
		assertions.push(reasoningAssertion);
		if (!reasoningAssertion.passed) {
			allPassed = false;
		}
	}

	// Check confidence threshold (if specified)
	if (expected.confidence !== undefined) {
		const confidenceAssertion = evaluateAssertion(
			'confidence',
			(actual as unknown as Record<string, unknown>).confidence,
			expected.confidence,
			'gte'
		);
		assertions.push(confidenceAssertion);
		if (!confidenceAssertion.passed) {
			allPassed = false;
		}
	}

	// Check collection result fields (alternatives, warnings, sources)
	const actualRecord = actual as unknown as Record<string, unknown>;
	for (const field of ['alternatives', 'warnings', 'sources'] as const) {
		const expectedCollection = expected[field];
		if (expectedCollection !== undefined) {
			const collectionAssertions = evaluateValue(field, actualRecord[field], expectedCollection);
			for (const assertion of collectionAssertions) {
				assertions.push(assertion);
				if (!assertion.passed) {
					allPassed = false;
				}
			}
		}
	}

	return { passed: allPassed, assertions };
}

// ============================================================================
// Data Assertion Evaluation
// ============================================================================

/**
 * Recursively evaluate data assertions using dot-notation paths.
 */
function evaluateDataAssertions(
	actual: unknown,
	expected: Record<string, unknown>,
	basePath: string
): AssertionResult[] {
	const results: AssertionResult[] = [];

	for (const [key, expectedValue] of Object.entries(expected)) {
		const path = `${basePath}.${key}`;
		for (const result of evaluateValue(path, getValueAtPath(actual, key), expectedValue)) {
			results.push(result);
		}
	}

	return results;
}

/**
 * Evaluate one expected value: a matcher, a nested object of field assertions, an array
 * holding objects (matched item by item), or a literal compared with deep equality.
 */
function evaluateValue(path: string, actual: unknown, expected: unknown): AssertionResult[] {
	if (isAssertionMatcher(expected, path)) {
		// Handle matcher objects like { contains: "foo" }
		return evaluateMatcherAssertions(path, actual, expected);
	}
	if (Array.isArray(expected) && expected.some(isObjectLike)) {
		return evaluateArrayAssertions(path, actual, expected);
	}
	if (typeof expected === 'object' && expected !== null && !Array.isArray(expected)) {
		// Nested object - recurse
		return evaluateDataAssertions(actual, expected as Record<string, unknown>, path);
	}
	// Simple equality check
	return [evaluateAssertion(path, actual, expected, 'equals')];
}

function isObjectLike(value: unknown): boolean {
	return typeof value === 'object' && value !== null;
}

/**
 * An expected array holding objects is matched item by item: the arrays must be the same
 * length, and each item is evaluated like any expected value, so an object item checks only
 * the fields it names and may use matchers. An array of plain values is compared whole, and
 * `{ equals: [...] }` compares any array literally.
 */
function evaluateArrayAssertions(
	path: string,
	actual: unknown,
	expected: unknown[]
): AssertionResult[] {
	const items = Array.isArray(actual) ? actual : [];
	const results: AssertionResult[] = [];
	if (!Array.isArray(actual) || actual.length !== expected.length) {
		results.push(evaluateAssertion(path, actual, expected.length, 'length'));
	}
	const shared = Math.min(items.length, expected.length);
	for (let index = 0; index < shared; index++) {
		const itemPath = `${path}[${index}]`;
		if (!Object.hasOwn(items, index)) {
			results.push(evaluateAssertion(itemPath, undefined, true, 'exists'));
			continue;
		}
		for (const result of evaluateValue(itemPath, items[index], expected[index])) {
			results.push(result);
		}
	}
	return results;
}

/**
 * Evaluate all matchers in an AssertionMatcher object.
 */
function evaluateMatcherAssertions(
	path: string,
	actual: unknown,
	matcher: AssertionMatcher
): AssertionResult[] {
	const results: AssertionResult[] = [];

	if ('equals' in matcher) {
		results.push(evaluateAssertion(path, actual, matcher.equals, 'equals'));
	}

	if (matcher.contains !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.contains, 'contains'));
	}

	if (matcher.matches !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.matches, 'matches'));
	}

	if (matcher.exists !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.exists, 'exists'));
	}

	if (matcher.notExists !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.notExists, 'notExists'));
	}

	if (matcher.length !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.length, 'length'));
	}

	if (matcher.minLength !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.minLength, 'minLength'));
	}

	if (matcher.maxLength !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.maxLength, 'maxLength'));
	}

	if (matcher.includes !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.includes, 'includes'));
	}

	if ('containsMatch' in matcher && matcher.containsMatch !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.containsMatch, 'containsMatch'));
	}

	if (matcher.containsAll !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.containsAll, 'containsAll'));
	}

	if ('notContainsMatch' in matcher && matcher.notContainsMatch !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.notContainsMatch, 'notContainsMatch'));
	}

	if ('every' in matcher && matcher.every !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.every, 'every'));
	}

	if (matcher.gte !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.gte, 'gte'));
	}

	if (matcher.lte !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.lte, 'lte'));
	}

	if (matcher.between !== undefined) {
		results.push(evaluateAssertion(path, actual, matcher.between, 'between'));
	}

	return results;
}

// ============================================================================
// Single Assertion Evaluation
// ============================================================================

type MatcherType =
	| 'equals'
	| 'contains'
	| 'matches'
	| 'exists'
	| 'notExists'
	| 'length'
	| 'minLength'
	| 'maxLength'
	| 'includes'
	| 'containsMatch'
	| 'containsAll'
	| 'notContainsMatch'
	| 'every'
	| 'gte'
	| 'lte'
	| 'between';

/** Whether `actual` satisfies a nested sub-expectation (partial object, matcher, array, or literal). */
function matchesExpectation(actual: unknown, expected: unknown): boolean {
	return evaluateValue('item', actual, expected).every((r) => r.passed);
}

/**
 * Maximum bipartite matching: returns true iff every pattern in `patterns` can be assigned to a
 * distinct matching element in `items`.
 */
function hasDistinctAssignment(items: unknown[], patterns: unknown[]): boolean {
	if (patterns.length === 0) return true;
	if (patterns.length > items.length) return false;
	const adj: number[][] = patterns.map((pattern, p) => {
		if (!Object.hasOwn(patterns, p)) return [];
		const edges: number[] = [];
		for (let j = 0; j < items.length; j++) {
			if (Object.hasOwn(items, j) && matchesExpectation(items[j], pattern)) {
				edges.push(j);
			}
		}
		return edges;
	});
	// itemMatch[j] = pattern index currently assigned to actual item j, or -1.
	const itemMatch = new Array<number>(items.length).fill(-1);
	const augment = (patternIdx: number, visited: boolean[]): boolean => {
		for (const itemIdx of adj[patternIdx] ?? []) {
			if (visited[itemIdx]) continue;
			visited[itemIdx] = true;
			const prev = itemMatch[itemIdx] ?? -1;
			if (prev === -1 || augment(prev, visited)) {
				itemMatch[itemIdx] = patternIdx;
				return true;
			}
		}
		return false;
	};
	for (let p = 0; p < patterns.length; p++) {
		if (!augment(p, new Array<boolean>(items.length).fill(false))) {
			return false;
		}
	}
	return true;
}

/**
 * Evaluate a single assertion.
 */
function evaluateAssertion(
	path: string,
	actual: unknown,
	expected: unknown,
	matcher: MatcherType
): AssertionResult {
	const passed = runMatcher(actual, expected, matcher);

	return {
		path,
		matcher,
		passed,
		expected,
		actual,
		description: describeAssertion(path, actual, expected, matcher, passed),
	};
}

/**
 * Run a matcher against actual and expected values.
 */
function runMatcher(actual: unknown, expected: unknown, matcher: MatcherType): boolean {
	switch (matcher) {
		case 'equals':
			return deepEqual(actual, expected);

		case 'contains':
			if (typeof actual === 'string' && typeof expected === 'string') {
				return actual.includes(expected);
			}
			return false;

		case 'matches':
			if (typeof actual === 'string' && typeof expected === 'string') {
				try {
					return new RegExp(expected).test(actual);
				} catch {
					return false;
				}
			}
			return false;

		case 'exists':
			return expected === true
				? actual !== null && actual !== undefined
				: actual === null || actual === undefined;

		case 'notExists':
			return expected === true
				? actual === null || actual === undefined
				: actual !== null && actual !== undefined;

		case 'length':
			if (Array.isArray(actual) || typeof actual === 'string') {
				return valueLength(actual) === expected;
			}
			return false;

		case 'minLength':
			if ((Array.isArray(actual) || typeof actual === 'string') && typeof expected === 'number') {
				return valueLength(actual) >= expected;
			}
			return false;

		case 'maxLength':
			if ((Array.isArray(actual) || typeof actual === 'string') && typeof expected === 'number') {
				return valueLength(actual) <= expected;
			}
			return false;

		case 'includes':
			if (Array.isArray(actual)) {
				return someItem(actual, (item) => deepEqual(item, expected));
			}
			return false;

		case 'containsMatch':
			return (
				Array.isArray(actual) && someItem(actual, (item) => matchesExpectation(item, expected))
			);

		case 'containsAll':
			return (
				Array.isArray(actual) && Array.isArray(expected) && hasDistinctAssignment(actual, expected)
			);

		case 'notContainsMatch':
			return (
				Array.isArray(actual) && !someItem(actual, (item) => matchesExpectation(item, expected))
			);

		case 'every':
			return (
				Array.isArray(actual) && everyItem(actual, (item) => matchesExpectation(item, expected))
			);

		case 'gte':
			return typeof actual === 'number' && typeof expected === 'number' && actual >= expected;

		case 'lte':
			return typeof actual === 'number' && typeof expected === 'number' && actual <= expected;

		case 'between':
			if (typeof actual === 'number' && Array.isArray(expected) && expected.length === 2) {
				const [min, max] = expected as [number, number];
				return actual >= min && actual <= max;
			}
			return false;

		default:
			return false;
	}
}

/**
 * Generate a human-readable description for an assertion.
 */
function describeAssertion(
	path: string,
	actual: unknown,
	expected: unknown,
	matcher: MatcherType,
	passed: boolean
): string {
	const status = passed ? '✓' : '✗';
	if (matcher === 'length' || matcher === 'minLength' || matcher === 'maxLength') {
		// Only the length is shown: formatting the value could run its getters.
		const comparison = { length: 'equals', minLength: '>=', maxLength: '<=' }[matcher];
		const got =
			Array.isArray(actual) || typeof actual === 'string' ? valueLength(actual) : typeof actual;
		return `${status} ${path}.length ${comparison} ${expected} (got ${got})`;
	}
	const actualStr = formatValue(actual);
	const expectedStr = formatValue(expected);

	switch (matcher) {
		case 'equals':
			return `${status} ${path} equals ${expectedStr} (got ${actualStr})`;
		case 'contains':
			return `${status} ${path} contains "${expected}" (got ${actualStr})`;
		case 'matches':
			return `${status} ${path} matches /${expected}/ (got ${actualStr})`;
		case 'exists':
			return `${status} ${path} ${expected ? 'exists' : 'does not exist'} (got ${actualStr})`;
		case 'notExists':
			return `${status} ${path} ${expected ? 'does not exist' : 'exists'} (got ${actualStr})`;
		case 'includes':
			return `${status} ${path} includes ${expectedStr} (got ${actualStr})`;
		case 'containsMatch':
			return `${status} ${path} contains an element matching ${expectedStr} (got ${actualStr})`;
		case 'containsAll':
			return `${status} ${path} contains distinct elements matching ${expectedStr} (got ${actualStr})`;
		case 'notContainsMatch':
			return `${status} ${path} contains no element matching ${expectedStr} (got ${actualStr})`;
		case 'every':
			return `${status} every element of ${path} matches ${expectedStr} (got ${actualStr})`;
		case 'gte':
			return `${status} ${path} >= ${expected} (got ${actualStr})`;
		case 'lte':
			return `${status} ${path} <= ${expected} (got ${actualStr})`;
		case 'between': {
			const [min, max] = expected as [number, number];
			return `${status} ${path} between ${min} and ${max} (got ${actualStr})`;
		}
		default:
			return `${status} ${path}: ${matcher}`;
	}
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Count array items or Unicode scalar values (code points) in a string,
 * matching Python's `len()` (`spec/scenarios.md`).
 */
function valueLength(value: string | unknown[]): number {
	return typeof value === 'string' ? [...value].length : value.length;
}

/** Whether a slot the array itself owns satisfies `test`; empty and inherited slots never do. */
function someItem(items: unknown[], test: (item: unknown) => boolean): boolean {
	for (let i = 0; i < items.length; i++) {
		if (Object.hasOwn(items, i) && test(items[i])) return true;
	}
	return false;
}

/** Whether every slot is the array's own and satisfies `test`; `Array.every` skips empty ones. */
function everyItem(items: unknown[], test: (item: unknown) => boolean): boolean {
	for (let i = 0; i < items.length; i++) {
		if (!Object.hasOwn(items, i) || !test(items[i])) return false;
	}
	return true;
}

/**
 * Deep equality check. An empty array slot equals only another empty slot.
 */
function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;

	if (typeof a !== typeof b) return false;
	if (a === null || b === null) return a === b;
	if (typeof a !== 'object') return false;

	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			const filled = Object.hasOwn(a, i);
			if (filled !== Object.hasOwn(b, i)) return false;
			if (filled && !deepEqual(a[i], b[i])) return false;
		}
		return true;
	}

	if (Array.isArray(a) !== Array.isArray(b)) return false;

	const objectA = a as Record<string, unknown>;
	const objectB = b as Record<string, unknown>;
	const keysA = definedKeys(objectA);
	if (keysA.length !== definedKeys(objectB).length) return false;

	return keysA.every((key) => Object.hasOwn(objectB, key) && deepEqual(objectA[key], objectB[key]));
}

/** An object's own keys, without those whose value is `undefined`: JSON leaves them out too. */
function definedKeys(value: Record<string, unknown>): string[] {
	return Object.keys(value).filter((key) => value[key] !== undefined);
}

/**
 * Format a value for display in assertion descriptions.
 */
function formatValue(value: unknown): string {
	if (value === undefined) return 'undefined';
	if (value === null) return 'null';
	if (typeof value === 'string')
		return `"${value.length > 50 ? `${value.slice(0, 50)}...` : value}"`;
	if (typeof value === 'object') {
		try {
			const str = JSON.stringify(value);
			return str.length > 100 ? `${str.slice(0, 100)}...` : str;
		} catch {
			return '[object]';
		}
	}
	return String(value);
}

/**
 * A recovery that breaks `$defs/recovery` is one every reader drops (`spec/recovery.md`, rule 7),
 * so asserting its fields would certify a step no caller sees.
 */
function unreadableRecovery(actual: unknown, expected: unknown): AssertionResult {
	return {
		path: 'error.recovery',
		matcher: 'readable',
		passed: false,
		expected,
		actual,
		description:
			'error.recovery is unreadable: it breaks $defs/recovery, so a reader drops it (spec/recovery.md, rule 7)',
	};
}
