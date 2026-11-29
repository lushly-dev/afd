/**
 * @fileoverview Pure helpers for `afd scenario validate --commands` and `afd scenario coverage`.
 */

import { readFile, stat } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import type { Scenario, ScenarioCoverageCheckResult } from '@lushly-dev/afd-testing';
import {
	checkScenarioCoverage,
	parseScenarioFile,
	validateScenario,
} from '@lushly-dev/afd-testing';
import { findScenarioFiles } from './scenario-files.js';

const LOOKS_LIKE_FILE_PATH = /(?:[/\\]|\.(?:json|txt|ya?ml|list|csv)$)/i;

function extractNameList(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const names: string[] = [];
	for (const item of raw) {
		if (typeof item === 'string') {
			names.push(item);
		} else if (
			typeof item === 'object' &&
			item !== null &&
			typeof (item as { name?: unknown }).name === 'string'
		) {
			names.push((item as { name: string }).name);
		} else {
			return undefined;
		}
	}
	return names;
}

function dedupeCommands(rawList: string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const entry of rawList) {
		const trimmed = entry.trim();
		if (trimmed && !seen.has(trimmed)) {
			seen.add(trimmed);
			out.push(trimmed);
		}
	}
	return out;
}

/**
 * Load an expected command list from either a comma-separated CLI string or a
 * file on disk (JSON array, `{ commands: [...] }`, `{ tools: [...] }`, or plain
 * newline/comma-separated text with `#` comments).
 */
export async function loadExpectedCommands(spec: string, cwd: string): Promise<string[]> {
	const trimmed = spec.trim();
	if (!trimmed) {
		throw new Error('Expected command list cannot be empty');
	}

	const candidate = resolve(cwd, trimmed);
	let isFile = false;
	try {
		const info = await stat(candidate);
		isFile = info.isFile();
	} catch {
		isFile = false;
	}

	let rawNames: string[];
	if (isFile) {
		const content = await readFile(candidate, 'utf-8');
		const stripped = content.trim();
		if (
			candidate.toLowerCase().endsWith('.json') ||
			stripped.startsWith('[') ||
			stripped.startsWith('{')
		) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(stripped);
			} catch (err) {
				throw new Error(
					`Failed to parse commands JSON file '${spec}': ${err instanceof Error ? err.message : String(err)}`
				);
			}
			const fromArray = extractNameList(parsed);
			const fromCommands =
				typeof parsed === 'object' && parsed !== null
					? extractNameList((parsed as { commands?: unknown }).commands)
					: undefined;
			const fromTools =
				typeof parsed === 'object' && parsed !== null
					? extractNameList((parsed as { tools?: unknown }).tools)
					: undefined;
			const resolved = fromArray ?? fromCommands ?? fromTools;
			if (!resolved) {
				throw new Error(
					`Commands JSON file '${spec}' must be a string array, { commands: [...] }, or { tools: [...] }`
				);
			}
			rawNames = resolved;
		} else {
			rawNames = content
				.split(/\r?\n/)
				.map((line) => line.replace(/#.*$/, '').trim())
				.filter(Boolean)
				.flatMap((line) => line.split(','));
		}
	} else {
		if (LOOKS_LIKE_FILE_PATH.test(trimmed)) {
			throw new Error(`Commands file not found: ${spec}`);
		}
		rawNames = trimmed.split(',');
	}

	const commands = dedupeCommands(rawNames);
	if (commands.length === 0) {
		throw new Error(`No command names found in '${spec}'`);
	}
	return commands;
}

/** Parse and validate `--fail-under <pct>` (0–100). */
export function parseFailUnder(raw: string): number {
	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0 || value > 100) {
		throw new Error(`--fail-under must be a number between 0 and 100 (got '${raw}')`);
	}
	return value;
}

export interface ValidatedScenarioEntry {
	path: string;
	valid: boolean;
	errors: string[];
	scenario?: Scenario;
}

export interface ScenarioValidationSummary {
	entries: ValidatedScenarioEntry[];
	validCount: number;
	invalidCount: number;
	coverage?: ScenarioCoverageCheckResult;
	passed: boolean;
	failureReasons: string[];
}

/**
 * Validate scenario files at `targetPath` and optionally check command coverage
 * against `expectedCommands`.
 */
export async function evaluateScenarioValidation(
	targetPath: string,
	options: {
		cwd: string;
		expectedCommands?: string[];
		requireCoverage?: boolean;
	}
): Promise<ScenarioValidationSummary> {
	const files = await findScenarioFiles(resolve(options.cwd, targetPath));
	const entries: ValidatedScenarioEntry[] = [];
	const validScenarios: Scenario[] = [];
	let validCount = 0;
	let invalidCount = 0;

	for (const file of files) {
		const relPath = relative(options.cwd, file);
		const parsed = await parseScenarioFile(file);
		if (!parsed.success) {
			invalidCount++;
			entries.push({ path: relPath, valid: false, errors: [parsed.error] });
			continue;
		}
		const validation = await validateScenario(parsed.scenario, { checkFixtures: false });
		if (!validation.valid) {
			invalidCount++;
			entries.push({ path: relPath, valid: false, errors: validation.errors });
			continue;
		}
		validCount++;
		validScenarios.push(parsed.scenario);
		entries.push({ path: relPath, valid: true, errors: [], scenario: parsed.scenario });
	}

	const failureReasons: string[] = [];
	if (files.length === 0) {
		failureReasons.push('No scenario files found');
	}
	if (invalidCount > 0) {
		failureReasons.push(`${invalidCount} scenario(s) failed validation`);
	}

	let coverage: ScenarioCoverageCheckResult | undefined;
	if (options.expectedCommands !== undefined) {
		coverage = checkScenarioCoverage(validScenarios, options.expectedCommands);
		if (options.requireCoverage) {
			if (coverage.uncovered.length > 0) {
				failureReasons.push(
					`${coverage.uncovered.length} expected command(s) not covered: ${coverage.uncovered.join(', ')}`
				);
			}
			if (coverage.unknown.length > 0) {
				failureReasons.push(
					`${coverage.unknown.length} unknown command(s) referenced in scenarios: ${coverage.unknown.join(', ')}`
				);
			}
		}
	}

	return {
		entries,
		validCount,
		invalidCount,
		...(coverage !== undefined ? { coverage } : {}),
		passed: failureReasons.length === 0,
		failureReasons,
	};
}

export interface ScenarioCoverageEvaluation {
	scenarioCount: number;
	parseErrors: Array<{ path: string; error: string }>;
	coverage: ScenarioCoverageCheckResult;
	hasExpectedCommands: boolean;
	passed: boolean;
	failureReasons: string[];
}

/**
 * Evaluate scenario command coverage at `targetPath`, optionally against an
 * expected command list and coverage thresholds (`--fail-under`, `--require-full`).
 */
export async function evaluateScenarioCoverage(
	targetPath: string,
	options: {
		cwd: string;
		expectedCommands?: string[];
		failUnder?: number;
		requireFull?: boolean;
		discoveryWarnings?: string[];
	}
): Promise<ScenarioCoverageEvaluation> {
	const files = await findScenarioFiles(resolve(options.cwd, targetPath));
	const scenarios: Scenario[] = [];
	const parseErrors: Array<{ path: string; error: string }> = [];

	for (const file of files) {
		const relPath = relative(options.cwd, file);
		const parsed = await parseScenarioFile(file);
		if (parsed.success) {
			scenarios.push(parsed.scenario);
		} else {
			parseErrors.push({ path: relPath, error: parsed.error });
		}
	}

	const hasExpectedCommands = options.expectedCommands !== undefined;
	const rawCoverage = checkScenarioCoverage(scenarios, options.expectedCommands ?? []);
	const coverage = hasExpectedCommands ? rawCoverage : { ...rawCoverage, unknown: [] };
	const failureReasons: string[] = [];

	if (files.length === 0) {
		failureReasons.push('No scenario files found');
	}
	if (parseErrors.length > 0) {
		failureReasons.push(`${parseErrors.length} scenario file(s) failed to parse`);
	}
	const discoveryWarnings = options.discoveryWarnings ?? [];
	if (discoveryWarnings.length > 0 && (options.requireFull || options.failUnder !== undefined)) {
		failureReasons.push(`Server command discovery was incomplete: ${discoveryWarnings.join('; ')}`);
	}
	if (hasExpectedCommands) {
		if (options.requireFull) {
			if (coverage.uncovered.length > 0) {
				failureReasons.push(
					`Full coverage required: ${coverage.uncovered.length} uncovered command(s): ${coverage.uncovered.join(', ')}`
				);
			}
			if (coverage.unknown.length > 0) {
				failureReasons.push(
					`Unknown command(s) referenced in scenarios: ${coverage.unknown.join(', ')}`
				);
			}
		}
		if (options.failUnder !== undefined && coverage.coveragePercent < options.failUnder) {
			failureReasons.push(
				`Command coverage ${coverage.coveragePercent}% is below --fail-under ${options.failUnder}%`
			);
		}
	}

	return {
		scenarioCount: scenarios.length,
		parseErrors,
		coverage,
		hasExpectedCommands,
		passed: failureReasons.length === 0,
		failureReasons,
	};
}
