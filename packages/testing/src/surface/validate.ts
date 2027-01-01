/**
 * @fileoverview Main entry point for surface validation.
 *
 * Orchestrates all rules and produces a `SurfaceValidationResult`.
 */

import type { CommandDefinition } from '@lushly-dev/afd-core';
import { checkSchemaOverlap, checkSimilarDescriptions } from './pair-rules.js';
import { checkCircularPrerequisites, checkUnresolvedPrerequisites } from './prerequisite-rules.js';
import {
	checkDescriptionInjection,
	checkDescriptionQuality,
	checkMissingCategory,
	checkMissingContext,
	checkMissingIdempotency,
	checkMissingOutputSchema,
	checkNamingCollision,
	checkNamingConvention,
	checkOrphanedCategory,
	checkSchemaComplexity,
} from './rules.js';
import { commandParametersToJsonSchema } from './schema-overlap.js';
import type {
	SurfaceCommand,
	SurfaceFinding,
	SurfaceRule,
	SurfaceValidationOptions,
	SurfaceValidationResult,
} from './types.js';

// ═══════════════════════════════════════════════════════════════════════════════
// INPUT NORMALIZATION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Detect whether the input looks like a `ZodCommandDefinition` by duck-typing.
 */
function isZodCommand(cmd: unknown): boolean {
	return (
		typeof cmd === 'object' &&
		cmd !== null &&
		'jsonSchema' in cmd &&
		'name' in cmd &&
		'description' in cmd
	);
}

/**
 * Detect whether the input looks like a core `CommandDefinition` (has `parameters` array).
 */
function isCoreCommand(cmd: unknown): cmd is CommandDefinition {
	return (
		typeof cmd === 'object' &&
		cmd !== null &&
		'parameters' in cmd &&
		Array.isArray((cmd as CommandDefinition).parameters) &&
		'name' in cmd &&
		'description' in cmd
	);
}

/**
 * The output schema a command declares: `outputJsonSchema`, or `returns` on a core command.
 */
function outputSchemaOf(cmd: unknown): SurfaceCommand['outputJsonSchema'] {
	const { outputJsonSchema, returns } = cmd as Pick<SurfaceCommand, 'outputJsonSchema'> &
		Pick<CommandDefinition, 'returns'>;
	return outputJsonSchema ?? returns;
}

/**
 * Normalize heterogeneous input to `SurfaceCommand[]`.
 */
function normalizeCommands(commands: unknown[]): SurfaceCommand[] {
	return commands.map((cmd) => {
		const hasOutputSchema = (cmd as SurfaceCommand).hasOutputSchema === true;
		if (isZodCommand(cmd)) {
			const zod = cmd as {
				name: string;
				description: string;
				category?: string;
				jsonSchema?: Record<string, unknown>;
				requires?: string[];
				examples?: SurfaceCommand['examples'];
				contexts?: string[];
				mutation?: boolean;
				idempotency?: string;
			};
			return {
				name: zod.name,
				description: zod.description,
				category: zod.category,
				jsonSchema: zod.jsonSchema as SurfaceCommand['jsonSchema'],
				requires: zod.requires,
				examples: zod.examples,
				outputJsonSchema: outputSchemaOf(cmd),
				hasOutputSchema,
				contexts: zod.contexts,
				mutation: zod.mutation,
				idempotency: zod.idempotency,
			};
		}

		if (isCoreCommand(cmd)) {
			return {
				name: cmd.name,
				description: cmd.description,
				category: cmd.category,
				jsonSchema: commandParametersToJsonSchema(cmd.parameters),
				requires: cmd.requires,
				examples: cmd.examples,
				outputJsonSchema: outputSchemaOf(cmd),
				hasOutputSchema,
				contexts: cmd.contexts,
				mutation: cmd.mutation,
				idempotency: cmd.idempotency,
			};
		}

		// Fallback: use name + description if available
		const generic = cmd as Record<string, unknown>;
		return {
			name: String(generic.name ?? ''),
			description: String(generic.description ?? ''),
			category: generic.category as string | undefined,
			requires: generic.requires as string[] | undefined,
			examples: generic.examples as SurfaceCommand['examples'],
			outputJsonSchema: outputSchemaOf(cmd),
			hasOutputSchema,
			contexts: generic.contexts as string[] | undefined,
			mutation: typeof generic.mutation === 'boolean' ? generic.mutation : undefined,
			idempotency: typeof generic.idempotency === 'string' ? generic.idempotency : undefined,
		};
	});
}

// ═══════════════════════════════════════════════════════════════════════════════
// SUPPRESSION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Build a lookup once for all findings.
 *
 * Suppression format:
 * - `"rule"` — suppresses all findings of that rule
 * - `"rule:command"` — suppresses findings for a single command
 * - `"rule:cmdA:cmdB"` — suppresses only a finding with exactly those two commands
 *   (order-independent), never one that involves a third
 */
function indexSuppressions(suppressions: string[]) {
	const pairKey = (rule: string, a: string, b: string) =>
		JSON.stringify(a < b ? [rule, a, b] : [rule, b, a]);
	const rules = new Set<string>();
	const singles = new Set<string>();
	const pairs = new Set<string>();
	for (const entry of suppressions) {
		const parts = entry.split(':');
		if (parts.length === 1) rules.add(entry);
		if (parts.length === 2) singles.add(entry);
		if (parts.length === 3) {
			const [rule = '', a = '', b = ''] = parts;
			pairs.add(pairKey(rule, a, b));
		}
	}

	return ({ rule, commands }: SurfaceFinding): boolean => {
		if (rules.has(rule)) return true;
		if (commands.length === 1) return singles.has(`${rule}:${commands[0]}`);
		if (commands.length !== 2 || pairs.size === 0) return false;
		const [a = '', b = ''] = commands;
		return pairs.has(pairKey(rule, a, b));
	};
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN VALIDATOR
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Append without spreading: `push(...items)` passes every item as an argument
 * and overflows the stack for large rule outputs.
 */
function append(target: SurfaceFinding[], items: SurfaceFinding[]): void {
	for (const item of items) {
		target.push(item);
	}
}

/**
 * Validate the command surface for semantic quality issues.
 *
 * Performs cross-command analysis on a registered command set, detecting:
 * - Similar descriptions (cosine similarity)
 * - Schema overlap (shared input fields)
 * - Naming convention violations
 * - Naming collisions (separator-normalized)
 * - Missing categories
 * - Prompt injection in descriptions
 * - Description quality (length, verb presence)
 * - Orphaned categories (single-command)
 *
 * @param commands - Array of `ZodCommandDefinition` or `CommandDefinition`
 * @param options - Validation options and thresholds
 */
export function validateCommandSurface(
	commands: unknown[],
	options: SurfaceValidationOptions = {}
): SurfaceValidationResult {
	const start = performance.now();

	const {
		similarityThreshold = 0.7,
		schemaOverlapThreshold = 0.8,
		detectInjection = true,
		checkDescriptionQuality: checkQuality = true,
		minDescriptionLength = 20,
		enforceNaming = true,
		namingPattern,
		skipCategories = [],
		strict = false,
		suppressions = [],
		additionalInjectionPatterns,
		checkSchemaComplexity: checkComplexity = true,
		schemaComplexityThreshold = 13,
		configuredContexts = [],
	} = options;

	// Normalize input
	let normalized = normalizeCommands(commands);

	// Filter out skipped categories
	if (skipCategories.length > 0) {
		const skip = new Set(skipCategories);
		normalized = normalized.filter((c) => !c.category || !skip.has(c.category));
	}

	// Run rules
	const allFindings: SurfaceFinding[] = [];
	const rulesEvaluated: SurfaceRule[] = [];

	// Always run: similar-descriptions
	rulesEvaluated.push('similar-descriptions');
	append(allFindings, checkSimilarDescriptions(normalized, similarityThreshold));

	// Always run: schema-overlap
	rulesEvaluated.push('schema-overlap');
	append(allFindings, checkSchemaOverlap(normalized, schemaOverlapThreshold));

	// Naming convention (configurable)
	if (enforceNaming) {
		rulesEvaluated.push('naming-convention');
		append(allFindings, checkNamingConvention(normalized, namingPattern));
	}

	// Always run: naming-collision
	rulesEvaluated.push('naming-collision');
	append(allFindings, checkNamingCollision(normalized));

	// Always run: missing-category
	rulesEvaluated.push('missing-category');
	append(allFindings, checkMissingCategory(normalized));

	// Injection detection (configurable)
	if (detectInjection) {
		rulesEvaluated.push('description-injection');
		append(allFindings, checkDescriptionInjection(normalized, additionalInjectionPatterns));
	}

	// Description quality (configurable)
	if (checkQuality) {
		rulesEvaluated.push('description-quality');
		append(allFindings, checkDescriptionQuality(normalized, { minLength: minDescriptionLength }));
	}

	// Always run: orphaned-category
	rulesEvaluated.push('orphaned-category');
	append(allFindings, checkOrphanedCategory(normalized));

	// Schema complexity (configurable)
	if (checkComplexity) {
		rulesEvaluated.push('schema-complexity');
		append(allFindings, checkSchemaComplexity(normalized, schemaComplexityThreshold));
	}

	// Always run: unresolved-prerequisite
	rulesEvaluated.push('unresolved-prerequisite');
	append(allFindings, checkUnresolvedPrerequisites(normalized));

	// Always run: circular-prerequisite
	rulesEvaluated.push('circular-prerequisite');
	append(allFindings, checkCircularPrerequisites(normalized));

	// Always run: missing-output-schema
	rulesEvaluated.push('missing-output-schema');
	append(allFindings, checkMissingOutputSchema(normalized));

	// Always run: missing-idempotency (spec/idempotency.md, D4)
	rulesEvaluated.push('missing-idempotency');
	append(allFindings, checkMissingIdempotency(normalized));

	// Missing context (only when contexts are configured)
	if (configuredContexts.length > 0) {
		rulesEvaluated.push('missing-context');
		append(allFindings, checkMissingContext(normalized, configuredContexts));
	}

	// Apply suppressions
	const isSuppressed = indexSuppressions(suppressions);
	let suppressedCount = 0;
	for (const finding of allFindings) {
		if (isSuppressed(finding)) {
			finding.suppressed = true;
			suppressedCount++;
		}
	}

	// Count severities (excluding suppressed)
	let errorCount = 0;
	let warningCount = 0;
	let infoCount = 0;

	for (const f of allFindings) {
		if (f.suppressed) continue;
		switch (f.severity) {
			case 'error':
				errorCount++;
				break;
			case 'warning':
				warningCount++;
				break;
			case 'info':
				infoCount++;
				break;
		}
	}

	// Determine validity
	const valid = strict ? errorCount === 0 && warningCount === 0 : errorCount === 0;

	const durationMs = Math.round((performance.now() - start) * 100) / 100;

	return {
		valid,
		findings: allFindings,
		summary: {
			commandCount: normalized.length,
			errorCount,
			warningCount,
			infoCount,
			suppressedCount,
			rulesEvaluated,
			durationMs,
		},
	};
}
