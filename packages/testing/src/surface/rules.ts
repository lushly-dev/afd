/**
 * @fileoverview Surface validation rules for single commands and categories.
 *
 * Each rule returns `SurfaceFinding[]`. The pairwise rules live in
 * `pair-rules.ts` and the `requires` graph rules in `prerequisite-rules.ts`.
 */

import { checkInjection, INJECTION_PATTERNS } from './injection.js';
import { computeComplexity } from './schema-complexity.js';
import type { InjectionPattern, SurfaceCommand, SurfaceFinding } from './types.js';

// ═══════════════════════════════════════════════════════════════════════════════
// DESCRIPTION VERBS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Common action verbs expected in command descriptions.
 * Keyword matching (not POS tagging) to remain dependency-free.
 */
export const DESCRIPTION_VERBS = new Set([
	'get',
	'gets',
	'fetch',
	'fetches',
	'retrieve',
	'retrieves',
	'create',
	'creates',
	'add',
	'adds',
	'insert',
	'inserts',
	'update',
	'updates',
	'modify',
	'modifies',
	'patch',
	'patches',
	'delete',
	'deletes',
	'remove',
	'removes',
	'destroy',
	'destroys',
	'list',
	'lists',
	'search',
	'searches',
	'find',
	'finds',
	'query',
	'queries',
	'send',
	'sends',
	'submit',
	'submits',
	'publish',
	'publishes',
	'validate',
	'validates',
	'check',
	'checks',
	'verify',
	'verifies',
	'connect',
	'connects',
	'disconnect',
	'disconnects',
	'start',
	'starts',
	'stop',
	'stops',
	'restart',
	'restarts',
	'enable',
	'enables',
	'disable',
	'disables',
	'export',
	'exports',
	'import',
	'imports',
	'compute',
	'computes',
	'calculate',
	'calculates',
	'return',
	'returns',
	'set',
	'sets',
	'reset',
	'resets',
	'run',
	'runs',
	'execute',
	'executes',
	'invoke',
	'invokes',
	'subscribe',
	'subscribes',
	'unsubscribe',
	'unsubscribes',
]);

/** Default naming pattern: kebab-case with domain-action separation */
const DEFAULT_NAMING_PATTERN = /^[a-z][a-z0-9]*-[a-z][a-z0-9-]*$/;

// ═══════════════════════════════════════════════════════════════════════════════
// RULE 3: NAMING CONVENTION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Validate that all command names match the naming pattern.
 */
export function checkNamingConvention(
	commands: SurfaceCommand[],
	pattern?: RegExp
): SurfaceFinding[] {
	const regex = pattern ?? DEFAULT_NAMING_PATTERN;
	const findings: SurfaceFinding[] = [];

	for (const cmd of commands) {
		if (!regex.test(cmd.name)) {
			findings.push({
				rule: 'naming-convention',
				severity: 'error',
				message: `Command "${cmd.name}" does not match the naming convention`,
				commands: [cmd.name],
				suggestion: `Rename to kebab-case domain-action format (e.g., "${suggestKebabName(cmd.name)}").`,
				evidence: { pattern: regex.source },
			});
		}
	}

	return findings;
}

/**
 * Suggest a kebab-case name from a given name.
 */
function suggestKebabName(name: string): string {
	return name
		.replace(/([a-z])([A-Z])/g, '$1-$2')
		.replace(/[_.\s]+/g, '-')
		.toLowerCase();
}

// ═══════════════════════════════════════════════════════════════════════════════
// RULE 4: NAMING COLLISION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Detect command pairs whose names differ only by separator style.
 */
export function checkNamingCollision(commands: SurfaceCommand[]): SurfaceFinding[] {
	const findings: SurfaceFinding[] = [];
	const normalized = new Map<string, string[]>();

	for (const cmd of commands) {
		const key = cmd.name.replace(/[-_.]/g, '').toLowerCase();
		const existing = normalized.get(key);
		if (existing) {
			existing.push(cmd.name);
		} else {
			normalized.set(key, [cmd.name]);
		}
	}

	for (const [, names] of normalized) {
		if (names.length > 1) {
			findings.push({
				rule: 'naming-collision',
				severity: 'error',
				message: `Commands ${names.map((n) => `"${n}"`).join(' and ')} collide when separators are normalized`,
				commands: names,
				suggestion:
					'Use a single consistent naming style. Prefer kebab-case (e.g., "user-create").',
				evidence: { normalizedNames: names },
			});
		}
	}

	return findings;
}

// ═══════════════════════════════════════════════════════════════════════════════
// RULE 5: MISSING CATEGORY
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Flag commands without a category field.
 */
export function checkMissingCategory(commands: SurfaceCommand[]): SurfaceFinding[] {
	const findings: SurfaceFinding[] = [];

	for (const cmd of commands) {
		if (!cmd.category) {
			findings.push({
				rule: 'missing-category',
				severity: 'info',
				message: `Command "${cmd.name}" has no category`,
				commands: [cmd.name],
				suggestion: 'Add a category to help agents organize and filter commands.',
			});
		}
	}

	return findings;
}

// ═══════════════════════════════════════════════════════════════════════════════
// RULE 6: DESCRIPTION INJECTION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Scan descriptions for prompt injection patterns: the built-in
 * `INJECTION_PATTERNS` plus any `additionalPatterns` (which extend, never
 * replace, the built-in ones).
 */
export function checkDescriptionInjection(
	commands: SurfaceCommand[],
	additionalPatterns: InjectionPattern[] = []
): SurfaceFinding[] {
	const findings: SurfaceFinding[] = [];
	const patterns = [...INJECTION_PATTERNS, ...additionalPatterns];

	for (const cmd of commands) {
		const matches = checkInjection(cmd.description, patterns);
		for (const match of matches) {
			findings.push({
				rule: 'description-injection',
				severity: 'error',
				message: `Command "${cmd.name}" description contains ${match.description.toLowerCase()}`,
				commands: [cmd.name],
				suggestion:
					'Remove instruction-like language from the description. Descriptions should explain what the command does, not instruct the agent how to behave.',
				evidence: {
					patternId: match.patternId,
					matchedText: match.matchedText,
				},
			});
		}
	}

	return findings;
}

// ═══════════════════════════════════════════════════════════════════════════════
// RULE 7: DESCRIPTION QUALITY
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Check description length and verb presence.
 */
export function checkDescriptionQuality(
	commands: SurfaceCommand[],
	options?: { minLength?: number; additionalVerbs?: string[] }
): SurfaceFinding[] {
	const findings: SurfaceFinding[] = [];
	const minLength = options?.minLength ?? 20;

	const verbs = new Set(DESCRIPTION_VERBS);
	if (options?.additionalVerbs) {
		for (const v of options.additionalVerbs) {
			verbs.add(v.toLowerCase());
		}
	}

	for (const cmd of commands) {
		if (cmd.description.length < minLength) {
			findings.push({
				rule: 'description-quality',
				severity: 'warning',
				message: `Command "${cmd.name}" description is too short (${cmd.description.length} chars, minimum ${minLength})`,
				commands: [cmd.name],
				suggestion:
					'Write a description of at least 20 characters explaining what the command does and when to use it.',
				evidence: {
					length: cmd.description.length,
					minLength,
				},
			});
		}

		const tokens = cmd.description.toLowerCase().split(/\s+/);
		const hasVerb = tokens.some((t) => verbs.has(t));
		if (!hasVerb) {
			findings.push({
				rule: 'description-quality',
				severity: 'warning',
				message: `Command "${cmd.name}" description is missing an action verb`,
				commands: [cmd.name],
				suggestion:
					'Start the description with an action verb (e.g., "Creates...", "Retrieves...", "Deletes...").',
				evidence: { missingVerb: true },
			});
		}
	}

	return findings;
}

// ═══════════════════════════════════════════════════════════════════════════════
// RULE 8: ORPHANED CATEGORY
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Flag categories with only one command (may indicate misclassification).
 */
export function checkOrphanedCategory(commands: SurfaceCommand[]): SurfaceFinding[] {
	const findings: SurfaceFinding[] = [];
	const categories = new Map<string, string[]>();

	for (const cmd of commands) {
		if (cmd.category) {
			const existing = categories.get(cmd.category);
			if (existing) {
				existing.push(cmd.name);
			} else {
				categories.set(cmd.category, [cmd.name]);
			}
		}
	}

	for (const [category, names] of categories) {
		if (names.length === 1) {
			findings.push({
				rule: 'orphaned-category',
				severity: 'info',
				message: `Category "${category}" contains only one command ("${names[0]}")`,
				commands: names,
				suggestion:
					'Consider moving this command to a broader category, or suppress this finding if the singleton category is intentional.',
				evidence: { category },
			});
		}
	}

	return findings;
}

// ═══════════════════════════════════════════════════════════════════════════════
// RULE 9: SCHEMA COMPLEXITY
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Score input schema complexity and flag commands exceeding the threshold.
 *
 * Tier logic:
 * - low (0-5): no finding
 * - medium (6-12): info
 * - high (13-20): warning (reduced to info if examples are present)
 * - critical (21+): warning (reduced to info if examples are present)
 *
 * Never produces `error` severity.
 */
export function checkSchemaComplexity(
	commands: SurfaceCommand[],
	threshold: number
): SurfaceFinding[] {
	const findings: SurfaceFinding[] = [];

	for (const cmd of commands) {
		if (!cmd.jsonSchema) continue;

		const result = computeComplexity(cmd.jsonSchema as unknown as Record<string, unknown>);

		if (result.tier === 'low') continue;

		const hasExamples = cmd.examples && cmd.examples.length > 0;
		const baseSeverity = result.score >= threshold ? 'warning' : 'info';
		const severity = hasExamples && baseSeverity === 'warning' ? 'info' : baseSeverity;

		findings.push({
			rule: 'schema-complexity',
			severity,
			message: hasExamples
				? `Command "${cmd.name}" has ${result.tier} schema complexity (score: ${result.score}) but provides examples`
				: `Command "${cmd.name}" has ${result.tier} schema complexity (score: ${result.score})`,
			commands: [cmd.name],
			suggestion: hasExamples
				? 'Schema is complex but examples mitigate this. Consider simplifying only if agents still struggle.'
				: result.tier === 'medium'
					? 'Consider simplifying the input schema if agents struggle with this command.'
					: 'Simplify the input schema by reducing unions, nesting depth, or splitting into multiple commands.',
			evidence: {
				score: result.score,
				tier: result.tier,
				breakdown: result.breakdown,
				...(hasExamples && { hasExamples: true }),
			},
		});
	}

	return findings;
}

// ═══════════════════════════════════════════════════════════════════════════════
// RULE 12: MISSING CONTEXT
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Flag commands without a `contexts` declaration when contexts are configured.
 * Only fires when configuredContexts is non-empty.
 */
export function checkMissingContext(
	commands: SurfaceCommand[],
	configuredContexts: string[]
): SurfaceFinding[] {
	if (configuredContexts.length === 0) return [];

	const findings: SurfaceFinding[] = [];

	for (const cmd of commands) {
		if (!cmd.contexts?.length) {
			findings.push({
				rule: 'missing-context',
				severity: 'info',
				message: `Command "${cmd.name}" has no contexts declaration`,
				commands: [cmd.name],
				suggestion:
					'Add a contexts array to scope this command, or leave it without contexts to make it universally available.',
				evidence: { configuredContexts },
			});
		}
	}

	return findings;
}

// ═══════════════════════════════════════════════════════════════════════════════
// RULE: MISSING IDEMPOTENCY
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * A command that declares `mutation: true` and no `idempotency` (`spec/idempotency.md`, D4): no
 * client or retry step may repeat it, so a caller that lost its answer cannot safely ask again.
 */
export function checkMissingIdempotency(commands: SurfaceCommand[]): SurfaceFinding[] {
	return commands
		.filter((cmd) => cmd.mutation === true && cmd.idempotency === undefined)
		.map((cmd) => ({
			rule: 'missing-idempotency' as const,
			severity: 'info' as const,
			message: `Command "${cmd.name}" declares mutation: true and no idempotency — no client or retry step may repeat it`,
			commands: [cmd.name],
			suggestion:
				"Declare idempotency: 'natural' when repeating a call leaves the same state (a set, a delete by id), or 'keyed' when the handler or the server's idempotency step answers a repeat that carries the same key.",
		}));
}

// ═══════════════════════════════════════════════════════════════════════════════
// RULE 12: MISSING OUTPUT SCHEMA
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Flag commands without an output schema declaration.
 */
export function checkMissingOutputSchema(commands: SurfaceCommand[]): SurfaceFinding[] {
	const findings: SurfaceFinding[] = [];

	for (const cmd of commands) {
		if (!cmd.outputJsonSchema && !cmd.hasOutputSchema) {
			findings.push({
				rule: 'missing-output-schema',
				severity: 'info',
				message: `Command "${cmd.name}" has no output schema — agents cannot predict response shape`,
				commands: [cmd.name],
				suggestion:
					'Add an `output` Zod schema to help agents construct pipelines and process results.',
			});
		}
	}

	return findings;
}
