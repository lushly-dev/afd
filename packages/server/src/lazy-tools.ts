/**
 * @fileoverview Lazy-loading discovery tools: afd-discover, afd-detail.
 */

import type {
	CommandConfirmationMode,
	CommandResult,
	IdempotencySupport,
	JsonSchema,
	OutputBudget,
	TaskSupport,
} from '@lushly-dev/afd-core';
import { approvalMode, success, truncateName } from '@lushly-dev/afd-core';
import { defaultCommandGroup, type NotFoundNext, notFoundSuggestion } from './command-routing.js';
import type { DetailInput, DiscoverInput } from './meta-tools.js';
import type { AnyZodCommandDefinition } from './schema.js';

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

const utf8 = new TextEncoder();

interface CommandSummary {
	name: string;
	description: string;
	category?: string;
	mutation?: boolean;
}

interface DiscoverResult {
	commands: CommandSummary[];
	total: number;
	filtered: number;
	returned: number;
	hasMore: boolean;
	availableCategories: string[];
	availableTags: string[];
}

interface DetailResult {
	name: string;
	found: true;
	title?: string;
	description: string;
	category?: string;
	tags?: string[];
	mutation: boolean;
	executionTime?: 'instant' | 'fast' | 'slow' | 'long-running';
	errors?: string[];
	inputSchema: JsonSchema;
	outputSchema?: JsonSchema;
	outputSchemaOmitted?: { reason: 'not-requested' | 'too-long'; bytes: number; suggestion: string };
	destructive?: boolean;
	confirmPrompt?: string;
	undoable?: boolean;
	approval?: 'not-required' | 'required' | 'conditional';
	handoff?: boolean;
	handoffProtocol?: string;
	version?: string;
	callable: boolean;
	/** Commands to call first; on an authorized server, only those that exist for the caller. */
	requires?: string[];
	/** Input examples, each valid against the input schema. */
	examples?: Array<{ title: string; input: unknown }>;
	/** The contexts the command belongs to. */
	contexts?: string[];
	/** The command's extra tool `_meta` entries (`spec/mcp-resources.md`, T1). */
	toolMeta?: Record<string, unknown>;
	/** The OAuth scopes the command needs over authorized HTTP (`spec/authorization.md`, M6). */
	scopes?: string[];
	/** Host-verified confirmation mode (`spec/confirmations.md`), reported only when set. */
	confirmationMode?: CommandConfirmationMode;
	/** MCP task support (`spec/tasks.md`), reported only when set. */
	task?: TaskSupport;
	/** What the command declares about repeats (`spec/idempotency.md`, D3), reported only when set. */
	idempotency?: IdempotencySupport;
	/** Declared output budget (`spec/output-budgets.md`, B1), reported only when set. */
	outputBudget?: OutputBudget;
}

interface DetailError {
	/** The requested name, cut to 128 characters plus `…` when longer. */
	name: string;
	found: false;
	error: { code: string; message: string; suggestion: string };
}

type DetailEntry = DetailResult | DetailError;

// ═══════════════════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

/** Milliseconds since `startTime`, to two decimals. */
function elapsedSince(startTime: number): number {
	return Math.round((performance.now() - startTime) * 100) / 100;
}

function truncateDescription(desc: string, max = 120): string {
	const firstSentence = desc.split(/\.\s/)[0] ?? desc;
	if (firstSentence.length <= max) return firstSentence;
	return `${desc.slice(0, max - 1)}\u2026`;
}

function matchesSearch(cmd: AnyZodCommandDefinition, query: string): boolean {
	const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return true;
	const target = `${cmd.name} ${cmd.description}`.toLowerCase();
	return tokens.every((token) => target.includes(token));
}

function matchesTags(cmd: AnyZodCommandDefinition, tags: string[], mode: 'all' | 'any'): boolean {
	const cmdTags = cmd.tags ?? [];
	if (cmdTags.length === 0) return false;
	if (mode === 'all') {
		return tags.every((tag) => cmdTags.includes(tag));
	}
	return tags.some((tag) => cmdTags.includes(tag));
}

// ═══════════════════════════════════════════════════════════════════════════════
// DISCOVER
// ═══════════════════════════════════════════════════════════════════════════════

export function executeDiscover(
	commands: AnyZodCommandDefinition[],
	input: DiscoverInput
): CommandResult<DiscoverResult> {
	const startTime = performance.now();
	const {
		category,
		tag,
		tagMode = 'any',
		search,
		includeMutation = false,
		limit = 50,
		offset = 0,
	} = input;

	// Collect all categories and tags (before filtering)
	const allCategories = new Set<string>();
	const allTags = new Set<string>();
	for (const cmd of commands) {
		allCategories.add(defaultCommandGroup(cmd));
		for (const t of cmd.tags ?? []) {
			allTags.add(t);
		}
	}

	// Filter
	let filtered = commands;
	if (category) {
		filtered = filtered.filter((cmd) => defaultCommandGroup(cmd) === category);
	}
	if (tag) {
		const tagArray = Array.isArray(tag) ? tag : [tag];
		filtered = filtered.filter((cmd) => matchesTags(cmd, tagArray, tagMode));
	}
	if (search) {
		filtered = filtered.filter((cmd) => matchesSearch(cmd, search));
	}

	const total = commands.length;
	const filteredCount = filtered.length;

	// Paginate
	const clampedLimit = Math.min(Math.max(limit, 1), 200);
	const clampedOffset = Math.max(offset, 0);
	const pageEnd = clampedOffset + clampedLimit;
	const page = filtered.slice(clampedOffset, pageEnd);
	const hasMore = pageEnd < filteredCount;

	// Map to summaries
	const summaries: CommandSummary[] = page.map((cmd) => ({
		name: cmd.name,
		description: truncateDescription(cmd.description),
		category: defaultCommandGroup(cmd),
		...(includeMutation && { mutation: cmd.mutation ?? false }),
	}));

	const data: DiscoverResult = {
		commands: summaries,
		total,
		filtered: filteredCount,
		returned: summaries.length,
		hasMore,
		availableCategories: Array.from(allCategories).sort(),
		availableTags: Array.from(allTags).sort(),
	};

	const executionTimeMs = elapsedSince(startTime);

	return success(data, {
		reasoning: `Returned ${summaries.length} of ${filteredCount} matching commands (${total} total)${
			category ? ` in category '${category}'` : ''
		}${hasMore ? `. Use offset: ${pageEnd} to see more.` : ''}`,
		confidence: 1.0,
		metadata: { executionTimeMs },
	}) as CommandResult<DiscoverResult>;
}

// ═══════════════════════════════════════════════════════════════════════════════
// DETAIL
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @param next - The command an entry's not-found suggestion points to, one the caller can call.
 *   The entry carries no recovery: the step is the caller's own (`spec/recovery.md`, "Engine
 *   errors"). Default: `afd-discover`, which the router that serves `afd-detail` serves too
 * @param scopeQualifier - The server's scope qualifier, prefixed to each of an entry's `scopes`
 *   (`spec/authorization.md`, M6 "Tool metadata"). Default: none, so they stay bare
 */
export function executeDetail(
	allRegisteredCommands: AnyZodCommandDefinition[],
	exposedCommandNames: Set<string>,
	input: DetailInput,
	next: NotFoundNext | null = 'afd-discover',
	scopeQualifier?: string
): CommandResult<DetailEntry[]> {
	const startTime = performance.now();
	const rawNames = Array.isArray(input.command) ? input.command : [input.command];
	// Enforce max 10 commands per detail request
	const names = rawNames.slice(0, 10);
	const commandMap = new Map(allRegisteredCommands.map((c) => [c.name, c]));
	const allNames = allRegisteredCommands.map((c) => c.name);

	const include = input.includeOutputSchema;
	let remaining = 32_768;
	function output(
		name: string,
		schema?: JsonSchema
	): Pick<DetailResult, 'outputSchema' | 'outputSchemaOmitted'> {
		if (!schema) return {};
		if (include == null || (include && names.length === 1)) return { outputSchema: schema };
		// Sorting object keys cannot change the UTF-8 length.
		const bytes = utf8.encode(JSON.stringify(schema)).length;
		if (include && bytes <= remaining) {
			remaining -= bytes;
			return { outputSchema: schema };
		}
		return {
			outputSchemaOmitted: {
				reason: include ? 'too-long' : 'not-requested',
				bytes,
				suggestion: `afd-detail ${JSON.stringify({ command: name, includeOutputSchema: true })}`,
			},
		};
	}
	const entries: DetailEntry[] = names.map((name) => {
		const cmd = commandMap.get(name);
		if (!cmd) {
			return {
				// Echo a bounded name: an unknown name is untrusted and can be huge.
				name: truncateName(name),
				found: false as const,
				error: {
					code: 'COMMAND_NOT_FOUND',
					message: `No command named '${truncateName(name)}'`,
					suggestion: notFoundSuggestion(name, allNames, next),
				},
			};
		}

		return {
			name: cmd.name,
			found: true as const,
			title: cmd.title,
			description: cmd.description,
			category: cmd.category,
			...(cmd.tags?.length && { tags: cmd.tags }),
			mutation: cmd.mutation ?? false,
			executionTime: cmd.executionTime,
			...(cmd.errors?.length && { errors: cmd.errors }),
			inputSchema: cmd.jsonSchema,
			...output(name, cmd.outputJsonSchema),
			destructive: cmd.destructive,
			confirmPrompt: cmd.confirmPrompt,
			undoable: cmd.undoable,
			approval: approvalMode(cmd.approval),
			handoff: cmd.handoff,
			handoffProtocol: cmd.handoffProtocol,
			version: cmd.version,
			callable: exposedCommandNames.has(cmd.name),
			...(cmd.requires?.length && { requires: cmd.requires }),
			...(cmd.examples?.length && { examples: cmd.examples }),
			...(cmd.contexts?.length && { contexts: cmd.contexts }),
			...(cmd.toolMeta && Object.keys(cmd.toolMeta).length > 0 && { toolMeta: cmd.toolMeta }),
			...(cmd.scopes?.length && {
				scopes: cmd.scopes.map((scope) => `${scopeQualifier ?? ''}${scope}`),
			}),
			...(cmd.confirmationMode !== undefined && { confirmationMode: cmd.confirmationMode }),
			...(cmd.task !== undefined && { task: cmd.task }),
			...(cmd.idempotency !== undefined && { idempotency: cmd.idempotency }),
			...(cmd.outputBudget && {
				outputBudget: {
					defaultBytes: cmd.outputBudget.defaultBytes,
					maxBytes: cmd.outputBudget.maxBytes,
				},
			}),
		};
	});

	const foundCount = entries.filter((e) => e.found).length;
	const executionTimeMs = elapsedSince(startTime);

	return success(entries, {
		reasoning: `Resolved ${foundCount} of ${names.length} requested commands`,
		confidence: 1.0,
		metadata: { executionTimeMs },
	}) as CommandResult<DetailEntry[]>;
}
