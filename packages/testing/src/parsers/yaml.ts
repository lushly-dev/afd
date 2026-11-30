/**
 * @lushly-dev/afd-testing - YAML Scenario Parser
 *
 * Parses .scenario.yaml files into typed Scenario objects.
 *
 * The parser is strict: a field it would otherwise ignore is an error, so a
 * typo or an unimplemented feature can never produce a green run that checked
 * nothing. YAML syntax errors report the line but never echo the source.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { type Actor, isActorKind } from '@lushly-dev/afd-core';
import { parse as parseYaml, YAMLError } from 'yaml';
import { findExpectationProblems, isStepReferenceString } from '../types/matchers.js';
import type {
	AssertionMatcher,
	CollectionExpectation,
	Expectation,
	FixtureConfig,
	FollowExpectation,
	Scenario,
	Step,
	StepScope,
} from '../types/scenario.js';
import { UNSUPPORTED_SCENARIO_FIELDS } from '../types/scenario.js';

// ============================================================================
// Parser Result Types
// ============================================================================

export interface ParseSuccess {
	success: true;
	scenario: Scenario;
}

export interface ParseError {
	success: false;
	error: string;
	path?: string;
	line?: number;
}

export type ParseResult = ParseSuccess | ParseError;

// ============================================================================
// Schema
// ============================================================================

const SCENARIO_KEYS = [
	'name',
	'description',
	'job',
	'tags',
	'version',
	'fixture',
	'timeout',
	'clock',
	'steps',
] as const;
const STEP_KEYS = [
	'command',
	'input',
	'meta',
	'description',
	'actor',
	'scope',
	'expect',
	'continueOnFailure',
	'advanceClockMs',
	'follow',
] as const;
const ACTOR_KEYS = ['kind', 'id', 'label', 'onBehalfOf'] as const;
const FOLLOW_KEYS = ['input', 'expect', 'retry'] as const;
const EXPECT_KEYS = [
	'success',
	'data',
	'metadata',
	'error',
	'reasoning',
	'confidence',
	'alternatives',
	'warnings',
	'sources',
] as const;
const EXPECT_ERROR_KEYS = ['code', 'message', 'suggestion', 'recovery', 'details'] as const;
const FIXTURE_KEYS = ['file', 'base', 'overrides'] as const;

/** A shape problem found while validating the parsed YAML. */
class ScenarioShapeError extends Error {}

function fail(message: string): never {
	throw new ScenarioShapeError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
	const unknown = Object.keys(obj).filter((key) => !allowed.includes(key));
	if (unknown.length > 0) {
		const list = unknown.map((key) => `'${key}'`).join(', ');
		fail(
			`Unknown ${unknown.length === 1 ? 'field' : 'fields'} ${list} in ${where} (allowed: ${allowed.join(', ')})`
		);
	}
}

function requireString(value: unknown, message: string): string {
	if (typeof value !== 'string' || value.trim() === '') {
		fail(message);
	}
	return value;
}

function optionalString(value: unknown, where: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'string') fail(`${where} must be a string`);
	return value;
}

function optionalRecord(value: unknown, where: string): Record<string, unknown> | undefined {
	if (value === undefined || value === null) return undefined;
	if (!isRecord(value)) fail(`${where} must be an object`);
	return value;
}

// ============================================================================
// Validation
// ============================================================================

/**
 * Validate and transform raw YAML into a Scenario object.
 */
function toScenario(raw: unknown): Scenario {
	if (!isRecord(raw)) {
		fail('Scenario file must contain a YAML object');
	}

	for (const [field, message] of Object.entries(UNSUPPORTED_SCENARIO_FIELDS)) {
		if (field in raw) fail(message);
	}
	checkKeys(raw, SCENARIO_KEYS, 'scenario');

	const name = requireString(raw.name, "Scenario must have a non-empty 'name' field");
	const description = requireString(
		raw.description,
		"Scenario must have a non-empty 'description' field"
	);
	const job = requireString(
		raw.job,
		"Scenario must have a non-empty 'job' field (kebab-case identifier)"
	);

	if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
		fail('Scenario must have at least one step');
	}

	let tags: string[] = [];
	if (raw.tags !== undefined && raw.tags !== null) {
		if (!Array.isArray(raw.tags) || !raw.tags.every((tag) => typeof tag === 'string')) {
			fail("'tags' must be a list of strings");
		}
		tags = raw.tags;
	}

	let timeout: number | undefined;
	if (raw.timeout !== undefined && raw.timeout !== null) {
		if (typeof raw.timeout !== 'number' || !Number.isFinite(raw.timeout) || raw.timeout <= 0) {
			fail("'timeout' must be a positive number of milliseconds");
		}
		timeout = raw.timeout;
	}

	const clock = parseClock(raw.clock);

	return {
		name,
		description,
		job,
		tags,
		version: optionalString(raw.version, "'version'"),
		fixture: parseFixture(raw.fixture),
		timeout,
		...(clock !== undefined ? { clock } : {}),
		steps: raw.steps.map((item, index) => parseStep(item, index + 1)),
	};
}

/**
 * Parse a scenario's initial `clock` instant (ISO 8601 string or finite epoch ms).
 */
function parseClock(raw: unknown): string | number | undefined {
	if (raw === undefined || raw === null) {
		return undefined;
	}
	if (typeof raw === 'number') {
		if (!Number.isFinite(raw)) {
			fail("'clock' must be a valid ISO timestamp string or finite epoch milliseconds");
		}
		return raw;
	}
	if (typeof raw === 'string') {
		if (raw.trim() === '' || !Number.isFinite(Date.parse(raw))) {
			fail("'clock' must be a valid ISO timestamp string or finite epoch milliseconds");
		}
		return raw;
	}
	fail("'clock' must be a valid ISO timestamp string or finite epoch milliseconds");
}

/**
 * Parse one step.
 */
function parseStep(raw: unknown, stepNum: number): Step {
	if (!isRecord(raw)) {
		fail(`Step ${stepNum} must be an object`);
	}
	checkKeys(raw, STEP_KEYS, `step ${stepNum}`);

	const command = requireString(
		raw.command,
		`Step ${stepNum} must have a non-empty 'command' field`
	);

	if (raw.expect === undefined || raw.expect === null) {
		fail(`Step ${stepNum} must have an 'expect' block`);
	}

	const continueOnFailure = raw.continueOnFailure;
	if (continueOnFailure !== undefined && typeof continueOnFailure !== 'boolean') {
		fail(`Step ${stepNum} 'continueOnFailure' must be true or false`);
	}

	let advanceClockMs: number | undefined;
	if (raw.advanceClockMs !== undefined && raw.advanceClockMs !== null) {
		if (
			typeof raw.advanceClockMs !== 'number' ||
			!Number.isFinite(raw.advanceClockMs) ||
			raw.advanceClockMs < 0
		) {
			fail(`Step ${stepNum} 'advanceClockMs' must be a non-negative number of milliseconds`);
		}
		advanceClockMs = raw.advanceClockMs;
	}

	const expect = parseExpectation(raw.expect, stepNum);
	const follow = parseFollow(raw.follow, stepNum);
	if (follow && expect.success) {
		fail(`Step ${stepNum} 'follow' needs a refusal to follow: set 'expect.success' to false`);
	}
	const actor = 'actor' in raw ? parseStepActor(raw.actor, stepNum) : undefined;
	const scope = 'scope' in raw ? parseStepScope(raw.scope, stepNum) : undefined;
	// Present means an object: `meta: null` (or a bare `meta:`) is refused, not dropped
	if ('meta' in raw && !isRecord(raw.meta)) fail(`Step ${stepNum} 'meta' must be an object`);
	const meta = raw.meta as Record<string, unknown> | undefined;

	return {
		command,
		input: optionalRecord(raw.input, `Step ${stepNum} 'input'`),
		...(meta !== undefined ? { meta } : {}),
		description: optionalString(raw.description, `Step ${stepNum} 'description'`),
		...(actor !== undefined ? { actor } : {}),
		...(scope !== undefined ? { scope } : {}),
		expect,
		continueOnFailure: continueOnFailure === true,
		...(advanceClockMs !== undefined ? { advanceClockMs } : {}),
		...(follow ? { follow } : {}),
	};
}

/**
 * Parse a step's `actor`: shorthand `ActorKind` string or `{ kind, id?, label?, onBehalfOf? }`.
 */
function parseStepActor(raw: unknown, stepNum: number): Actor {
	if (typeof raw === 'string') {
		if (!isActorKind(raw)) {
			fail(
				`Step ${stepNum} 'actor' must be a valid ActorKind ('human', 'agent', 'service', 'script', 'test') or an actor object`
			);
		}
		return { kind: raw };
	}
	if (!isRecord(raw)) {
		fail(`Step ${stepNum} 'actor' must be an ActorKind string or an actor object`);
	}
	checkKeys(raw, ACTOR_KEYS, `step ${stepNum} 'actor'`);
	if (!isActorKind(raw.kind)) {
		fail(
			`Step ${stepNum} 'actor.kind' must be one of 'human', 'agent', 'service', 'script', 'test'`
		);
	}
	const strictOptionalString = (field: 'id' | 'label' | 'onBehalfOf'): string | undefined => {
		if (!(field in raw)) return undefined;
		if (typeof raw[field] !== 'string') {
			fail(`Step ${stepNum} 'actor.${field}' must be a string`);
		}
		return raw[field];
	};
	const id = strictOptionalString('id');
	const label = strictOptionalString('label');
	const onBehalfOf = strictOptionalString('onBehalfOf');
	return {
		kind: raw.kind,
		...(id !== undefined ? { id } : {}),
		...(label !== undefined ? { label } : {}),
		...(onBehalfOf !== undefined ? { onBehalfOf } : {}),
	};
}

/**
 * Parse a step's `scope`: non-empty string or plain JSON object.
 */
function parseStepScope(raw: unknown, stepNum: number): StepScope | undefined {
	if (raw === undefined) {
		return undefined;
	}
	if (typeof raw === 'string') {
		if (raw.trim() === '') {
			fail(`Step ${stepNum} 'scope' must be a non-empty string or an object`);
		}
		return raw;
	}
	if (isRecord(raw)) {
		return raw;
	}
	fail(`Step ${stepNum} 'scope' must be a non-empty string or an object`);
}

/**
 * Parse a step's `follow`: `true` (follow with the defaults) or `{ input, expect, retry }`.
 */
function parseFollow(raw: unknown, stepNum: number): FollowExpectation | undefined {
	if (raw === undefined || raw === null || raw === false) {
		return undefined;
	}
	if (raw === true) {
		return {};
	}
	if (!isRecord(raw)) {
		fail(`Step ${stepNum} 'follow' must be true or an object with input, expect and retry`);
	}
	checkKeys(raw, FOLLOW_KEYS, `step ${stepNum} 'follow'`);
	return {
		...(raw.input != null
			? { input: optionalRecord(raw.input, `Step ${stepNum} 'follow.input'`) }
			: {}),
		...(raw.expect != null
			? { expect: parseExpectation(raw.expect, stepNum, 'follow.expect') }
			: {}),
		...(raw.retry != null ? { retry: parseExpectation(raw.retry, stepNum, 'follow.retry') } : {}),
	};
}

/**
 * Parse the expectation of a step.
 */
function parseExpectation(raw: unknown, stepNum: number, field = 'expect'): Expectation {
	if (!isRecord(raw)) {
		fail(`Step ${stepNum} '${field}' must be an object`);
	}
	checkKeys(raw, EXPECT_KEYS, `step ${stepNum} '${field}'`);

	if (typeof raw.success !== 'boolean') {
		fail(`Step ${stepNum} '${field}' must have a boolean 'success' field`);
	}

	let error: Expectation['error'];
	const rawError = optionalRecord(raw.error, `Step ${stepNum} '${field}.error'`);
	if (rawError) {
		checkKeys(rawError, EXPECT_ERROR_KEYS, `step ${stepNum} '${field}.error'`);
		const suggestion = rawError.suggestion;
		const recovery = rawError.recovery;
		const details = rawError.details;
		error = {
			code: optionalString(rawError.code, `Step ${stepNum} '${field}.error.code'`),
			message: optionalString(rawError.message, `Step ${stepNum} '${field}.error.message'`),
			// Checked with the other assertions by findExpectationProblems below
			...(suggestion !== undefined && suggestion !== null
				? { suggestion: suggestion as string | AssertionMatcher }
				: {}),
			...(recovery !== undefined && recovery !== null
				? { recovery: recovery as Record<string, unknown> }
				: {}),
			...(details !== undefined && details !== null
				? { details: details as Record<string, unknown> | AssertionMatcher }
				: {}),
		};
	}

	let confidence: number | undefined;
	if (raw.confidence !== undefined && raw.confidence !== null) {
		if (isStepReferenceString(raw.confidence)) {
			confidence = raw.confidence as unknown as number;
		} else {
			if (typeof raw.confidence !== 'number' || raw.confidence < 0 || raw.confidence > 1) {
				fail(`Step ${stepNum} '${field}.confidence' must be a number between 0 and 1`);
			}
			confidence = raw.confidence;
		}
	}

	const rawData =
		raw.data !== undefined && raw.data !== null && isStepReferenceString(raw.data)
			? (raw.data as unknown as Record<string, unknown>)
			: optionalRecord(raw.data, `Step ${stepNum} '${field}.data'`);

	// Passed through as written, null included, so findExpectationProblems refuses a non-object
	const rawMetadata = raw.metadata as Record<string, unknown> | undefined;

	const expectation: Expectation = {
		success: raw.success,
		data: rawData,
		// Checked with the other assertions by findExpectationProblems below
		...('metadata' in raw ? { metadata: rawMetadata } : {}),
		error,
		reasoning: optionalString(raw.reasoning, `Step ${stepNum} '${field}.reasoning'`),
		confidence,
		...(raw.alternatives !== undefined && raw.alternatives !== null
			? { alternatives: raw.alternatives as CollectionExpectation }
			: {}),
		...(raw.warnings !== undefined && raw.warnings !== null
			? { warnings: raw.warnings as CollectionExpectation }
			: {}),
		...(raw.sources !== undefined && raw.sources !== null
			? { sources: raw.sources as CollectionExpectation }
			: {}),
	};

	const problems = findExpectationProblems(expectation, { allowStepReferences: true });
	if (problems.length > 0) {
		fail(`Step ${stepNum}${field === 'expect' ? '' : ` '${field}'`}: ${problems.join('; ')}`);
	}

	return expectation;
}

/**
 * Parse the fixture configuration: `file` (required), `base`, `overrides`.
 */
function parseFixture(raw: unknown): FixtureConfig | undefined {
	if (raw === undefined || raw === null) {
		return undefined;
	}
	if (!isRecord(raw)) {
		fail('Fixture must be an object');
	}
	checkKeys(raw, FIXTURE_KEYS, 'fixture');

	return {
		file: requireString(raw.file, "Fixture must have a 'file' field (path to fixture JSON)"),
		base: optionalString(raw.base, "Fixture 'base'"),
		overrides: optionalRecord(raw.overrides, "Fixture 'overrides'"),
	};
}

/**
 * Convert a YAML syntax error to a message and line without echoing the source.
 */
function describeYamlError(err: unknown, source: string): { message: string; line?: number } {
	const text = err instanceof Error ? err.message : String(err);
	// Keep only the first line and cap the length: never echo file contents.
	const message = (text.split('\n')[0] ?? '').slice(0, 200);
	if (err instanceof YAMLError) {
		const offset = err.pos[0];
		const line = source.slice(0, offset).split('\n').length;
		return { message, line };
	}
	return { message };
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Parse a scenario from a YAML string.
 */
export function parseScenarioString(yaml: string, filePath = '<string>'): ParseResult {
	let raw: unknown;
	try {
		raw = parseYaml(yaml, { prettyErrors: false });
	} catch (err) {
		const { message, line } = describeYamlError(err, yaml);
		return {
			success: false,
			error: `YAML parse error${line ? ` at line ${line}` : ''}: ${message}`,
			path: filePath,
			line,
		};
	}

	try {
		return { success: true, scenario: toScenario(raw) };
	} catch (err) {
		if (err instanceof ScenarioShapeError) {
			return { success: false, error: err.message, path: filePath };
		}
		throw err;
	}
}

/**
 * Parse a scenario from a file path. The result records the file's absolute
 * path as `scenario.sourcePath`, so relative fixture paths resolve against
 * the scenario file rather than the process working directory.
 */
export async function parseScenarioFile(filePath: string): Promise<ParseResult> {
	let content: string;
	try {
		content = await readFile(filePath, 'utf-8');
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			success: false,
			error: `Failed to read file: ${message}`,
			path: filePath,
		};
	}

	const result = parseScenarioString(content, filePath);
	if (result.success) {
		result.scenario.sourcePath = resolve(filePath);
	}
	return result;
}

/**
 * Parse multiple scenario files
 */
export async function parseScenarioFiles(filePaths: string[]): Promise<ParseResult[]> {
	return Promise.all(filePaths.map(parseScenarioFile));
}
