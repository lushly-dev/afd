/**
 * @fileoverview Matcher detection and validation for scenario data assertions.
 *
 * An expected value is either a literal (compared with deep equality), a
 * matcher object whose keys are all matcher keys, or a nested object of field
 * assertions. Anything ambiguous is rejected instead of silently ignored.
 */

import type { AssertionMatcher, Expectation } from './scenario.js';

/** Matcher keys in assertion report order. */
export const MATCHER_ORDER = [
	'equals',
	'contains',
	'matches',
	'exists',
	'notExists',
	'length',
	'minLength',
	'maxLength',
	'includes',
	'containsMatch',
	'containsAll',
	'notContainsMatch',
	'every',
	'gte',
	'lte',
	'between',
] as const;

const MATCHER_KEYS: ReadonlySet<string> = new Set(MATCHER_ORDER);

/**
 * Thrown when a scenario expectation is malformed (for example a matcher
 * object mixed with field keys, or a matcher given the wrong type of value).
 */
export class InvalidExpectationError extends Error {
	readonly problems: string[];

	constructor(problems: string[]) {
		super(problems.join('; '));
		this.name = 'InvalidExpectationError';
		this.problems = problems;
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function quoteList(keys: string[]): string {
	return keys.map((key) => `'${key}'`).join(', ');
}

/**
 * Check whether an expected value is an `AssertionMatcher`.
 *
 * An object is a matcher only when every one of its keys is a matcher key
 * (`equals`, `contains`, `matches`, `exists`, `notExists`, `length`,
 * `includes`, `gte`, `lte`, `between`). An object that mixes matcher keys with
 * other keys is ambiguous: the other keys would be ignored, and a typo such as
 * `matchs` next to a real matcher would pass. This function throws for it.
 *
 * @param value - The expected value
 * @param path - Location used in the error message, such as `data.user`
 * @throws Error when matcher keys and other keys are mixed
 */
export function isAssertionMatcher(value: unknown, path = 'value'): value is AssertionMatcher {
	if (!isPlainObject(value)) {
		return false;
	}
	const keys = Object.keys(value);
	const otherKeys = keys.filter((key) => !MATCHER_KEYS.has(key));
	if (otherKeys.length === keys.length) {
		return false;
	}
	if (otherKeys.length > 0) {
		const matcherKeys = keys.filter((key) => MATCHER_KEYS.has(key));
		throw new Error(
			`Invalid assertion at ${path}: ${quoteList(matcherKeys)} ${matcherKeys.length === 1 ? 'is a matcher key' : 'are matcher keys'} but ${quoteList(otherKeys)} ${otherKeys.length === 1 ? 'is' : 'are'} not. ` +
				`Use only matcher keys (${[...MATCHER_KEYS].join(', ')}), or nest field assertions in their own object. ` +
				`To compare against a literal object, use { equals: ... }.`
		);
	}
	return true;
}

function isValidRegex(source: string): boolean {
	try {
		return RegExp(source) instanceof RegExp;
	} catch {
		return false;
	}
}

const EXACT_STEP_REFERENCE = /^\$\{\{\s*steps\[\d+\]\.(?:(?!\}\}).)+?\s*\}\}$/;

export function isStepReferenceString(value: unknown): boolean {
	return typeof value === 'string' && EXACT_STEP_REFERENCE.test(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

export interface FindExpectationProblemsOptions {
	/**
	 * When true (parse / static validation time), exact `${{ steps[i]... }}`
	 * strings are accepted for typed matcher values (such as `gte`, `lte`,
	 * `length`, `exists`, `notExists`, `between`, `matches`) because they will
	 * resolve to typed values before `evaluateResult` runs.
	 */
	allowStepReferences?: boolean;
}

/**
 * Describe what is wrong with a matcher value, or return undefined when it is valid.
 */
function matcherValueProblem(
	key: string,
	value: unknown,
	allowStepReferences: boolean
): string | undefined {
	if (allowStepReferences && isStepReferenceString(value)) {
		return undefined;
	}
	switch (key) {
		case 'contains':
			return typeof value === 'string' ? undefined : 'expects a string';
		case 'matches':
			if (typeof value !== 'string') return 'expects a regular expression string';
			return isValidRegex(value) ? undefined : 'is not a valid regular expression';
		case 'exists':
		case 'notExists':
			return typeof value === 'boolean' ? undefined : 'expects true or false';
		case 'length':
		case 'minLength':
		case 'maxLength':
			return Number.isInteger(value) && (value as number) >= 0
				? undefined
				: 'expects a non-negative integer';
		case 'containsAll':
			return Array.isArray(value) ? undefined : 'expects an array of expectations';
		case 'gte':
		case 'lte':
			return isFiniteNumber(value) ? undefined : 'expects a number';
		case 'between': {
			if (!Array.isArray(value) || value.length !== 2) {
				return 'expects [min, max] with min <= max';
			}
			const [min, max] = value;
			if (allowStepReferences && (isStepReferenceString(min) || isStepReferenceString(max))) {
				const minOk = isFiniteNumber(min) || isStepReferenceString(min);
				const maxOk = isFiniteNumber(max) || isStepReferenceString(max);
				return minOk && maxOk ? undefined : 'expects [min, max] with min <= max';
			}
			return isFiniteNumber(min) && isFiniteNumber(max) && min <= max
				? undefined
				: 'expects [min, max] with min <= max';
		}
		default:
			// `equals` and `includes` accept any value
			return undefined;
	}
}

function collectProblems(
	expected: Record<string, unknown>,
	basePath: string,
	problems: string[],
	allowStepReferences: boolean
): void {
	for (const [key, value] of Object.entries(expected)) {
		collectValueProblems(value, `${basePath}.${key}`, problems, allowStepReferences);
	}
}

function collectValueProblems(
	value: unknown,
	path: string,
	problems: string[],
	allowStepReferences: boolean
): void {
	let matcher: boolean;
	try {
		matcher = isAssertionMatcher(value, path);
	} catch (err) {
		problems.push(err instanceof Error ? err.message : String(err));
		return;
	}
	if (matcher) {
		for (const [matcherKey, matcherValue] of Object.entries(value as Record<string, unknown>)) {
			const problem = matcherValueProblem(matcherKey, matcherValue, allowStepReferences);
			if (problem) {
				problems.push(`Invalid assertion at ${path}: '${matcherKey}' ${problem}`);
			} else if (
				matcherKey === 'containsMatch' ||
				matcherKey === 'notContainsMatch' ||
				matcherKey === 'every'
			) {
				collectValueProblems(matcherValue, `${path}.${matcherKey}`, problems, allowStepReferences);
			} else if (matcherKey === 'containsAll' && Array.isArray(matcherValue)) {
				matcherValue.forEach((item, index) => {
					collectValueProblems(
						item,
						`${path}.containsAll[${index}]`,
						problems,
						allowStepReferences
					);
				});
			}
		}
	} else if (Array.isArray(value)) {
		// Items of an array that holds objects are evaluated item by item, so check them too.
		value.forEach((item, index) => {
			collectValueProblems(item, `${path}[${index}]`, problems, allowStepReferences);
		});
	} else if (isPlainObject(value)) {
		collectProblems(value, path, problems, allowStepReferences);
	}
}

/**
 * List every problem in an expectation that would otherwise be silently
 * ignored (empty when valid): malformed data assertions, `data` assertions on
 * an expected failure, and `error` assertions on an expected success.
 */
export function findExpectationProblems(
	expectation: Pick<
		Expectation,
		| 'success'
		| 'data'
		| 'error'
		| 'reasoning'
		| 'confidence'
		| 'alternatives'
		| 'warnings'
		| 'sources'
		| 'metadata'
	>,
	options: FindExpectationProblemsOptions = {}
): string[] {
	const allowStepReferences = options.allowStepReferences === true;
	const problems: string[] = [];
	if (expectation.data !== undefined) {
		if (!expectation.success) {
			problems.push("'data' assertions are only checked when 'success' is true");
		} else if (allowStepReferences && isStepReferenceString(expectation.data)) {
			// Resolved at runtime before evaluation
		} else if (!isPlainObject(expectation.data)) {
			problems.push("'data' must be an object");
		} else {
			collectProblems(expectation.data, 'data', problems, allowStepReferences);
		}
	}
	if (expectation.metadata !== undefined) {
		if (allowStepReferences && isStepReferenceString(expectation.metadata)) {
			// Resolved at runtime before evaluation
		} else if (!isPlainObject(expectation.metadata)) {
			problems.push("'metadata' must be an object");
		} else {
			collectProblems(expectation.metadata, 'metadata', problems, allowStepReferences);
		}
	}
	if (expectation.error !== undefined && expectation.success) {
		problems.push("'error' assertions are only checked when 'success' is false");
	}
	if (expectation.error !== undefined) {
		if (!isPlainObject(expectation.error)) {
			problems.push("'error' must be an object");
		} else {
			if (expectation.error.code !== undefined && typeof expectation.error.code !== 'string') {
				problems.push("'error.code' must be a string");
			}
			if (
				expectation.error.message !== undefined &&
				typeof expectation.error.message !== 'string'
			) {
				problems.push("'error.message' must be a string");
			}
		}
	}
	const recovery = isPlainObject(expectation.error) ? expectation.error.recovery : undefined;
	if (recovery !== undefined) {
		if (allowStepReferences && isStepReferenceString(recovery)) {
			// Resolved at runtime before evaluation
		} else if (!isPlainObject(recovery)) {
			problems.push("'error.recovery' must be an object of the recovery fields to check");
		} else {
			collectProblems(recovery, 'error.recovery', problems, allowStepReferences);
		}
	}
	const details = isPlainObject(expectation.error) ? expectation.error.details : undefined;
	if (details !== undefined) {
		if (allowStepReferences && isStepReferenceString(details)) {
			// Resolved at runtime before evaluation
		} else if (!isPlainObject(details)) {
			problems.push("'error.details' must be an object of detail assertions or a matcher object");
		} else {
			collectValueProblems(details, 'error.details', problems, allowStepReferences);
		}
	}
	const suggestion = isPlainObject(expectation.error) ? expectation.error.suggestion : undefined;
	if (suggestion !== undefined && typeof suggestion !== 'string') {
		const before = problems.length;
		collectProblems({ suggestion }, 'error', problems, allowStepReferences);
		if (problems.length === before && !isAssertionMatcher(suggestion)) {
			problems.push("'error.suggestion' must be a string or a matcher object");
		}
	}
	if (expectation.reasoning !== undefined && typeof expectation.reasoning !== 'string') {
		problems.push("'reasoning' must be a string");
	}
	if (expectation.confidence !== undefined) {
		if (allowStepReferences && isStepReferenceString(expectation.confidence)) {
			// Resolved at runtime before evaluation
		} else if (
			!isFiniteNumber(expectation.confidence) ||
			expectation.confidence < 0 ||
			expectation.confidence > 1
		) {
			problems.push("'confidence' must be a number between 0 and 1");
		}
	}
	for (const field of ['alternatives', 'warnings', 'sources'] as const) {
		const expected = expectation[field];
		if (expected === undefined) continue;
		if (allowStepReferences && isStepReferenceString(expected)) {
			continue;
		}
		if (Array.isArray(expected)) {
			collectValueProblems(expected, field, problems, allowStepReferences);
		} else if (isPlainObject(expected)) {
			const before = problems.length;
			collectValueProblems(expected, field, problems, allowStepReferences);
			if (problems.length === before && !isAssertionMatcher(expected, field)) {
				problems.push(`'${field}' must be an array or a matcher object`);
			}
		} else {
			problems.push(`'${field}' must be an array or a matcher object`);
		}
	}
	return problems;
}
