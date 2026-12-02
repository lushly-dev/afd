#!/usr/bin/env node
/**
 * Documentation scenario validator: validates every `*.scenario.yaml` file
 * under `docs/` and `endpoints/<unit>/docs/` without requiring any workspace build.
 *
 * Runs straight after `pnpm install` using the `yaml` package already installed
 * for `@lushly-dev/afd-testing` (never importing built `dist/` artifacts).
 * Checks YAML syntax, strict scenario schema, unsupported fields, expectation
 * matchers, P14 fields (`clock`, `actor`, `advanceClockMs`, `alternatives`,
 * `warnings`, `sources`, `error.details`), a step's `scope`, its `meta` and an
 * expectation's `metadata`, and step-reference ordering.
 *
 * Usage:
 *   node scripts/check-doc-scenarios.mjs [<file>...]
 * Exit code 1 = violations found (or zero doc scenarios discovered).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../packages/testing/package.json', import.meta.url));
const { parse: parseYaml, YAMLError } = require('yaml');

const DOC_SCENARIO_PATTERN = /^(?:docs\/|endpoints\/.*\/docs\/).*\.scenario\.yaml$/;

const UNSUPPORTED_SCENARIO_FIELDS = {
	verify:
		"'verify' is not supported: final verification is not implemented. Add a last step that reads the state and asserts on it instead.",
	isolation:
		"'isolation' is not supported: scenarios always run against the handler's current state. Use a fixture (for example with clearFirst) to start from a known state.",
	dependsOn:
		"'dependsOn' is not supported: scenarios cannot depend on each other. Give each scenario its own fixture or setup steps.",
};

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
];
const STEP_KEYS = [
	'command',
	'input',
	'meta',
	'description',
	'expect',
	'continueOnFailure',
	'actor',
	'scope',
	'advanceClockMs',
	'follow',
];
const ACTOR_KEYS = ['kind', 'id', 'label', 'onBehalfOf'];
const ACTOR_KINDS = ['human', 'agent', 'service', 'script', 'test'];
const FOLLOW_KEYS = ['input', 'expect', 'retry'];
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
];
const EXPECT_ERROR_KEYS = ['code', 'message', 'suggestion', 'recovery', 'details'];
const FIXTURE_KEYS = ['file', 'base', 'overrides'];

const MATCHER_KEYS = new Set([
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
]);

const EXACT_STEP_REFERENCE = /^\$\{\{\s*steps\[\d+\]\.(?:(?!\}\}).)+?\s*\}\}$/;

class ScenarioValidationError extends Error {}

const failShape = (message) => {
	throw new ScenarioValidationError(message);
};

const isPlainObject = (value) =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

const isStepReferenceString = (value) =>
	typeof value === 'string' && EXACT_STEP_REFERENCE.test(value);

function checkKeys(obj, allowed, where) {
	const unknown = Object.keys(obj).filter((key) => !allowed.includes(key));
	if (unknown.length > 0) {
		const list = unknown.map((key) => `'${key}'`).join(', ');
		failShape(
			`Unknown ${unknown.length === 1 ? 'field' : 'fields'} ${list} in ${where} (allowed: ${allowed.join(', ')})`
		);
	}
}

function requireString(value, message) {
	if (typeof value !== 'string' || value.trim() === '') failShape(message);
	return value;
}

function optionalString(value, where) {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'string') failShape(`${where} must be a string`);
	return value;
}

function optionalRecord(value, where) {
	if (value === undefined || value === null) return undefined;
	if (!isPlainObject(value)) failShape(`${where} must be an object`);
	return value;
}

function isAssertionMatcher(value, path) {
	if (!isPlainObject(value)) return false;
	const keys = Object.keys(value);
	const otherKeys = keys.filter((key) => !MATCHER_KEYS.has(key));
	if (otherKeys.length === keys.length) return false;
	if (otherKeys.length > 0) {
		const matcherKeys = keys.filter((key) => MATCHER_KEYS.has(key));
		const quote = (list) => list.map((k) => `'${k}'`).join(', ');
		throw new Error(
			`Invalid assertion at ${path}: ${quote(matcherKeys)} ${matcherKeys.length === 1 ? 'is a matcher key' : 'are matcher keys'} but ${quote(otherKeys)} ${otherKeys.length === 1 ? 'is' : 'are'} not`
		);
	}
	return true;
}

function matcherValueProblem(key, value) {
	if (isStepReferenceString(value)) return undefined;
	switch (key) {
		case 'contains':
			return typeof value === 'string' ? undefined : 'expects a string';
		case 'matches':
			if (typeof value !== 'string') return 'expects a regular expression string';
			try {
				new RegExp(value);
				return undefined;
			} catch {
				return 'is not a valid regular expression';
			}
		case 'exists':
		case 'notExists':
			return typeof value === 'boolean' ? undefined : 'expects true or false';
		case 'length':
		case 'minLength':
		case 'maxLength':
			return Number.isInteger(value) && value >= 0 ? undefined : 'expects a non-negative integer';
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
			if (isStepReferenceString(min) || isStepReferenceString(max)) {
				const minOk = isFiniteNumber(min) || isStepReferenceString(min);
				const maxOk = isFiniteNumber(max) || isStepReferenceString(max);
				return minOk && maxOk ? undefined : 'expects [min, max] with min <= max';
			}
			return isFiniteNumber(min) && isFiniteNumber(max) && min <= max
				? undefined
				: 'expects [min, max] with min <= max';
		}
		default:
			return undefined;
	}
}

function collectValueProblems(value, path, problems) {
	let matcher;
	try {
		matcher = isAssertionMatcher(value, path);
	} catch (err) {
		problems.push(err instanceof Error ? err.message : String(err));
		return;
	}
	if (matcher) {
		for (const [k, v] of Object.entries(value)) {
			const problem = matcherValueProblem(k, v);
			if (problem) {
				problems.push(`Invalid assertion at ${path}: '${k}' ${problem}`);
			} else if (k === 'containsMatch' || k === 'notContainsMatch' || k === 'every') {
				collectValueProblems(v, `${path}.${k}`, problems);
			} else if (k === 'containsAll' && Array.isArray(v)) {
				v.forEach((item, index) => {
					collectValueProblems(item, `${path}.containsAll[${index}]`, problems);
				});
			}
		}
	} else if (Array.isArray(value)) {
		for (const [idx, item] of value.entries()) {
			collectValueProblems(item, `${path}[${idx}]`, problems);
		}
	} else if (isPlainObject(value)) {
		for (const [k, v] of Object.entries(value)) {
			collectValueProblems(v, `${path}.${k}`, problems);
		}
	}
}

function validateExpectation(raw, stepNum, field = 'expect') {
	if (!isPlainObject(raw)) failShape(`Step ${stepNum} '${field}' must be an object`);
	checkKeys(raw, EXPECT_KEYS, `step ${stepNum} '${field}'`);
	if (typeof raw.success !== 'boolean') {
		failShape(`Step ${stepNum} '${field}' must have a boolean 'success' field`);
	}
	const data =
		raw.data !== undefined && raw.data !== null && isStepReferenceString(raw.data)
			? raw.data
			: optionalRecord(raw.data, `Step ${stepNum} '${field}.data'`);
	const rawError = optionalRecord(raw.error, `Step ${stepNum} '${field}.error'`);
	const metadata = raw.metadata;
	if ('metadata' in raw && !isStepReferenceString(metadata) && !isPlainObject(metadata)) {
		failShape(`Step ${stepNum} '${field}.metadata' must be an object`);
	}
	optionalString(raw.reasoning, `Step ${stepNum} '${field}.reasoning'`);

	if (
		raw.confidence !== undefined &&
		raw.confidence !== null &&
		!isStepReferenceString(raw.confidence)
	) {
		if (typeof raw.confidence !== 'number' || raw.confidence < 0 || raw.confidence > 1) {
			failShape(`Step ${stepNum} '${field}.confidence' must be a number between 0 and 1`);
		}
	}

	const problems = [];
	if (data !== undefined) {
		if (!raw.success) {
			problems.push("'data' assertions are only checked when 'success' is true");
		} else if (!isStepReferenceString(data)) {
			for (const [k, v] of Object.entries(data)) collectValueProblems(v, `data.${k}`, problems);
		}
	}
	if (metadata !== undefined && !isStepReferenceString(metadata)) {
		for (const [k, v] of Object.entries(metadata))
			collectValueProblems(v, `metadata.${k}`, problems);
	}
	if (rawError) {
		checkKeys(rawError, EXPECT_ERROR_KEYS, `step ${stepNum} '${field}.error'`);
		optionalString(rawError.code, `Step ${stepNum} '${field}.error.code'`);
		optionalString(rawError.message, `Step ${stepNum} '${field}.error.message'`);
		if (raw.success) {
			problems.push("'error' assertions are only checked when 'success' is false");
		}
		if (
			rawError.recovery !== undefined &&
			rawError.recovery !== null &&
			!isStepReferenceString(rawError.recovery)
		) {
			if (!isPlainObject(rawError.recovery)) {
				problems.push("'error.recovery' must be an object of the recovery fields to check");
			} else {
				for (const [k, v] of Object.entries(rawError.recovery)) {
					collectValueProblems(v, `error.recovery.${k}`, problems);
				}
			}
		}
		if (
			rawError.details !== undefined &&
			rawError.details !== null &&
			!isStepReferenceString(rawError.details)
		) {
			if (!isPlainObject(rawError.details)) {
				problems.push("'error.details' must be an object of detail assertions or a matcher object");
			} else {
				collectValueProblems(rawError.details, 'error.details', problems);
			}
		}
		if (
			rawError.suggestion !== undefined &&
			rawError.suggestion !== null &&
			typeof rawError.suggestion !== 'string'
		) {
			const before = problems.length;
			collectValueProblems(rawError.suggestion, 'error.suggestion', problems);
			if (
				problems.length === before &&
				!isAssertionMatcher(rawError.suggestion, 'error.suggestion')
			) {
				problems.push("'error.suggestion' must be a string or a matcher object");
			}
		}
	}
	for (const collectionField of ['alternatives', 'warnings', 'sources']) {
		const val = raw[collectionField];
		if (val === undefined || val === null || isStepReferenceString(val)) continue;
		if (Array.isArray(val)) {
			collectValueProblems(val, collectionField, problems);
		} else if (isPlainObject(val)) {
			const before = problems.length;
			collectValueProblems(val, collectionField, problems);
			if (problems.length === before && !isAssertionMatcher(val, collectionField)) {
				problems.push(`'${collectionField}' must be an array or a matcher object`);
			}
		} else {
			problems.push(`'${collectionField}' must be an array or a matcher object`);
		}
	}
	if (problems.length > 0) {
		failShape(`Step ${stepNum}${field === 'expect' ? '' : ` '${field}'`}: ${problems.join('; ')}`);
	}
	return raw.success;
}

function validateActor(raw, stepNum) {
	if (raw === undefined || raw === null) return;
	if (typeof raw === 'string') {
		if (!ACTOR_KINDS.includes(raw)) {
			failShape(
				`Step ${stepNum} 'actor' must be one of ${ACTOR_KINDS.join(', ')} or an object { kind, id?, label?, onBehalfOf? }`
			);
		}
		return;
	}
	if (!isPlainObject(raw)) {
		failShape(
			`Step ${stepNum} 'actor' must be one of ${ACTOR_KINDS.join(', ')} or an object { kind, id?, label?, onBehalfOf? }`
		);
	}
	checkKeys(raw, ACTOR_KEYS, `step ${stepNum} 'actor'`);
	if (typeof raw.kind !== 'string' || !ACTOR_KINDS.includes(raw.kind)) {
		failShape(`Step ${stepNum} 'actor.kind' must be one of ${ACTOR_KINDS.join(', ')}`);
	}
	optionalString(raw.id, `Step ${stepNum} 'actor.id'`);
	optionalString(raw.label, `Step ${stepNum} 'actor.label'`);
	optionalString(raw.onBehalfOf, `Step ${stepNum} 'actor.onBehalfOf'`);
}

/**
 * A step's `scope` (spec/scenarios.md, step-level `actor` and `scope`): a non-empty string or
 * an object, as `parseStepScope` in packages/testing/src/parsers/yaml.ts reads it.
 */
function validateScope(step, stepNum) {
	if (!('scope' in step) || step.scope === undefined) return;
	const scope = step.scope;
	if (typeof scope === 'string' ? scope.trim() !== '' : isPlainObject(scope)) return;
	failShape(`Step ${stepNum} 'scope' must be a non-empty string or an object`);
}

function validateStepReferences(step, stepIndex) {
	const serialized = JSON.stringify([
		step.input,
		step.actor,
		step.scope,
		step.meta,
		step.expect,
		isPlainObject(step.follow) ? step.follow.input : undefined,
		isPlainObject(step.follow) ? step.follow.expect : undefined,
		isPlainObject(step.follow) ? step.follow.retry : undefined,
	]);
	const matches = serialized.match(/\$\{\{\s*steps\[(\d+)\]/g);
	if (!matches) return;
	for (const ref of matches) {
		const m = ref.match(/steps\[(\d+)\]/);
		if (m?.[1] !== undefined) {
			const refIndex = Number.parseInt(m[1], 10);
			if (refIndex >= stepIndex) {
				failShape(
					`Step ${stepIndex + 1}: Invalid reference to step ${refIndex} (can only reference earlier steps)`
				);
			}
		}
	}
}

/**
 * Validate a single scenario YAML string. Returns `{ valid: true, stepCount }`
 * or `{ valid: false, error }`.
 */
export function validateScenarioYaml(source) {
	let raw;
	try {
		raw = parseYaml(source, { prettyErrors: false });
	} catch (err) {
		const text = err instanceof Error ? err.message : String(err);
		const message = (text.split('\n')[0] ?? '').slice(0, 200);
		if (err instanceof YAMLError) {
			const line = source.slice(0, err.pos[0]).split('\n').length;
			return { valid: false, error: `YAML parse error at line ${line}: ${message}` };
		}
		return { valid: false, error: `YAML parse error: ${message}` };
	}

	try {
		if (!isPlainObject(raw)) failShape('Scenario file must contain a YAML object');
		for (const [field, message] of Object.entries(UNSUPPORTED_SCENARIO_FIELDS)) {
			if (field in raw) failShape(message);
		}
		checkKeys(raw, SCENARIO_KEYS, 'scenario');

		requireString(raw.name, "Scenario must have a non-empty 'name' field");
		requireString(raw.description, "Scenario must have a non-empty 'description' field");
		requireString(raw.job, "Scenario must have a non-empty 'job' field (kebab-case identifier)");
		optionalString(raw.version, "'version'");

		if (raw.tags !== undefined && raw.tags !== null) {
			if (!Array.isArray(raw.tags) || !raw.tags.every((tag) => typeof tag === 'string')) {
				failShape("'tags' must be a list of strings");
			}
		}
		if (raw.timeout !== undefined && raw.timeout !== null) {
			if (typeof raw.timeout !== 'number' || !Number.isFinite(raw.timeout) || raw.timeout <= 0) {
				failShape("'timeout' must be a positive number of milliseconds");
			}
		}
		if (raw.clock !== undefined && raw.clock !== null) {
			const ok =
				(typeof raw.clock === 'number' && Number.isFinite(raw.clock)) ||
				(typeof raw.clock === 'string' &&
					raw.clock.trim() !== '' &&
					Number.isFinite(Date.parse(raw.clock)));
			if (!ok) {
				failShape("'clock' must be a valid ISO timestamp string or finite epoch milliseconds");
			}
		}
		if (raw.fixture !== undefined && raw.fixture !== null) {
			if (!isPlainObject(raw.fixture)) failShape('Fixture must be an object');
			checkKeys(raw.fixture, FIXTURE_KEYS, 'fixture');
			requireString(raw.fixture.file, "Fixture must have a 'file' field (path to fixture JSON)");
			optionalString(raw.fixture.base, "Fixture 'base'");
			optionalRecord(raw.fixture.overrides, "Fixture 'overrides'");
		}
		if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
			failShape('Scenario must have at least one step');
		}

		raw.steps.forEach((step, index) => {
			const stepNum = index + 1;
			if (!isPlainObject(step)) failShape(`Step ${stepNum} must be an object`);
			checkKeys(step, STEP_KEYS, `step ${stepNum}`);
			requireString(step.command, `Step ${stepNum} must have a non-empty 'command' field`);
			optionalRecord(step.input, `Step ${stepNum} 'input'`);
			if ('meta' in step && !isPlainObject(step.meta)) {
				failShape(`Step ${stepNum} 'meta' must be an object`);
			}
			optionalString(step.description, `Step ${stepNum} 'description'`);
			if (step.continueOnFailure !== undefined && typeof step.continueOnFailure !== 'boolean') {
				failShape(`Step ${stepNum} 'continueOnFailure' must be true or false`);
			}
			validateActor(step.actor, stepNum);
			validateScope(step, stepNum);
			if (step.advanceClockMs !== undefined && step.advanceClockMs !== null) {
				if (
					typeof step.advanceClockMs !== 'number' ||
					!Number.isFinite(step.advanceClockMs) ||
					step.advanceClockMs < 0
				) {
					failShape(
						`Step ${stepNum} 'advanceClockMs' must be a non-negative number of milliseconds`
					);
				}
			}
			if (step.expect === undefined || step.expect === null) {
				failShape(`Step ${stepNum} must have an 'expect' block`);
			}
			const expectsSuccess = validateExpectation(step.expect, stepNum);
			if (step.follow !== undefined && step.follow !== null && step.follow !== false) {
				if (expectsSuccess) {
					failShape(
						`Step ${stepNum} 'follow' needs a refusal to follow: set 'expect.success' to false`
					);
				}
				if (step.follow !== true) {
					if (!isPlainObject(step.follow)) {
						failShape(
							`Step ${stepNum} 'follow' must be true or an object with input, expect and retry`
						);
					}
					checkKeys(step.follow, FOLLOW_KEYS, `step ${stepNum} 'follow'`);
					optionalRecord(step.follow.input, `Step ${stepNum} 'follow.input'`);
					if (step.follow.expect !== undefined && step.follow.expect !== null) {
						validateExpectation(step.follow.expect, stepNum, 'follow.expect');
					}
					if (step.follow.retry !== undefined && step.follow.retry !== null) {
						validateExpectation(step.follow.retry, stepNum, 'follow.retry');
					}
				}
			}
			validateStepReferences(step, index);
		});

		return { valid: true, stepCount: raw.steps.length };
	} catch (err) {
		if (err instanceof ScenarioValidationError) {
			return { valid: false, error: err.message };
		}
		throw err;
	}
}

/** Discover doc scenario files under `docs/` and `endpoints/** /docs/` via git. */
export function discoverDocScenarios(cwd = process.cwd(), explicitFiles = []) {
	if (explicitFiles.length > 0) {
		return explicitFiles.map((file) => file.replace(/\\/g, '/'));
	}
	const output = execFileSync(
		'git',
		['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.scenario.yaml'],
		{ cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
	);
	return output
		.split('\0')
		.map((line) => line.replace(/\\/g, '/'))
		.filter((file) => file && DOC_SCENARIO_PATTERN.test(file) && existsSync(resolve(cwd, file)))
		.sort();
}

export function checkDocScenarios(cwd = process.cwd(), explicitFiles = []) {
	let files;
	try {
		files = discoverDocScenarios(cwd, explicitFiles);
	} catch (err) {
		return {
			ok: false,
			filesChecked: 0,
			totalSteps: 0,
			problems: [
				`failed to list scenario files: ${err instanceof Error ? err.message : String(err)}`,
			],
		};
	}

	if (files.length === 0) {
		return {
			ok: false,
			filesChecked: 0,
			totalSteps: 0,
			problems: [
				'no *.scenario.yaml files found under docs/ or endpoints/**/docs/; nothing was checked',
			],
		};
	}

	const problems = [];
	let totalSteps = 0;

	for (const file of files) {
		const fullPath = resolve(cwd, file);
		if (!existsSync(fullPath)) {
			problems.push(`${file}: file not found`);
			continue;
		}
		let content;
		try {
			content = readFileSync(fullPath, 'utf8');
		} catch (err) {
			problems.push(
				`${file}: failed to read (${err instanceof Error ? err.message : String(err)})`
			);
			continue;
		}
		const result = validateScenarioYaml(content);
		if (result.valid) {
			totalSteps += result.stepCount;
		} else {
			problems.push(`${file}: ${result.error}`);
		}
	}

	return {
		ok: problems.length === 0,
		filesChecked: files.length,
		totalSteps,
		problems,
	};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const explicitFiles = process.argv.slice(2);
	const result = checkDocScenarios(process.cwd(), explicitFiles);
	if (!result.ok) {
		for (const problem of result.problems) {
			console.error(`check-doc-scenarios: ${problem}`);
		}
		process.exit(1);
	}
	console.log(
		`check-doc-scenarios: ${result.filesChecked} scenario files validated (${result.totalSteps} steps)`
	);
}
