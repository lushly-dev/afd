/**
 * @fileoverview Built-in meta-tools (afd-call, afd-batch, afd-pipe, afd-discover,
 * afd-detail): Zod argument schemas, argument validation, and the MCP tool
 * definitions generated from those schemas, so what is advertised in `tools/list`
 * is exactly what the router validates.
 */

import type {
	CommandError,
	CommandResult,
	CommandToolAnnotations,
	CommandToolMeta,
} from '@lushly-dev/afd-core';
import { AFD_META_TOOL_NAMES, failure } from '@lushly-dev/afd-core';
import { z } from 'zod';
import { isRecord } from './is-record.js';
import { zodToJsonSchema } from './schema.js';
import type { ValidationError } from './validation.js';
import { formatEnhancedValidationError, validateInputEnhanced } from './validation.js';

// ═══════════════════════════════════════════════════════════════════════════════
// ARGUMENT SCHEMAS
// ═══════════════════════════════════════════════════════════════════════════════

const nonBlankString = z
	.string()
	.refine((value) => value.trim().length > 0, { message: 'Must be a nonblank string' });

/**
 * A command input. Each command validates its own input, so any value is accepted
 * here and advertised as an object (MCP tool arguments are always objects).
 */
const commandInput = (description: string) =>
	z.unknown().optional().meta({ type: 'object', description });

/** An optional argument with its description. */
const optional = <T extends z.ZodType>(schema: T, description: string) =>
	schema.optional().describe(description);
const optionalText = (description: string) => optional(z.string(), description);

/** Acknowledgement fields (`spec/confirmations.md`). */
const confirmFlag = optional(
	z.boolean(),
	'Set to true to confirm a command that asks for confirmation, once the user intends it (only on servers that enforce confirmations)'
);
const confirmNames = optional(
	z.array(z.string()),
	'Names of the commands that ask for confirmation and are confirmed, once the user intends them (only on servers that enforce confirmations)'
);

/** The `meta` argument (`meta-argument.ts`): `_meta` values for clients that cannot set `_meta`. */
const metaArgument = z.unknown().optional().meta({
	type: 'object',
	description:
		"Request values for clients that cannot set _meta: dev.afd/context, dev.afd/outputBudget, dev.afd/idempotencyKey and the server's declared context fields' _meta keys, applied as if sent in _meta",
});

export const callArgsSchema = z.object({
	command: z.string().min(1).describe('Command name to invoke'),
	input: commandInput("Command input (validated against the command's own schema at runtime)"),
	confirm: confirmFlag,
	meta: metaArgument,
});

export const batchArgsSchema = z.object({
	commands: z
		.array(
			z.object({
				id: optionalText('Optional client-provided ID for correlating results'),
				command: nonBlankString.describe('The command name to execute'),
				input: commandInput('Input parameters for the command'),
			})
		)
		.describe('Array of commands to execute'),
	options: optional(
		z.object({
			stopOnError: optional(z.boolean(), 'Stop execution on first error'),
			timeout: optional(z.number().min(0), 'Timeout in milliseconds for entire batch'),
			parallelism: optional(
				z.number().int().min(1),
				'Maximum commands to run concurrently (default 1)'
			),
		}),
		'Batch execution options'
	),
	confirm: confirmNames,
	meta: metaArgument,
});

export const pipeArgsSchema = z.object({
	input: optional(
		z.unknown(),
		'Optional pipeline input (any JSON value), available to steps as $input and $input.<path>'
	),
	steps: z
		.array(
			z.object({
				command: nonBlankString.describe('Command name to execute'),
				input: optional(
					z.record(z.string(), z.unknown()),
					'Input parameters. A string value that is exactly $prev, $first, $steps[n], $steps.alias or $input, optionally followed by .path (e.g. $prev.items[0].id), is replaced by that data; unresolved references are omitted. Other strings are literals; start one with $$ to send a literal $ (e.g. $$prev).'
				),
				as: optionalText("Optional alias for referencing this step's output"),
				when: optional(
					z.record(z.string(), z.unknown()),
					"Optional condition for running this step (e.g., { $exists: '$prev.id' })"
				),
			})
		)
		.describe('Ordered list of pipeline steps to execute'),
	options: optional(
		z.object({
			continueOnFailure: optional(z.boolean(), 'Continue on failure or stop immediately'),
			timeoutMs: optional(z.number().min(0), 'Timeout for entire pipeline in milliseconds'),
		}),
		'Pipeline execution options'
	),
	confirm: confirmNames,
	meta: metaArgument,
});

export const discoverArgsSchema = z.object({
	category: optionalText('Filter commands by category'),
	tag: optional(
		z.union([z.string(), z.array(z.string())], {
			error: 'Expected a tag (string) or an array of tags',
		}),
		'Filter by tag(s). String for single, array for multiple.'
	),
	tagMode: optional(z.enum(['all', 'any']), 'Tag matching mode (default: any)'),
	search: optionalText('Text search across names and descriptions'),
	includeMutation: optional(z.boolean(), 'Include mutation classification'),
	limit: optional(z.number(), 'Max results (1-200, default 50)'),
	offset: optional(z.number(), 'Results to skip for pagination'),
	meta: metaArgument,
});

export const detailArgsSchema = z.object({
	command: z
		.union([z.string(), z.array(z.string())], {
			error: 'Expected a command name (string) or an array of command names',
		})
		.describe(
			'Command name or names (exact match, kebab-case). String or array of strings (max 10).'
		),
	includeOutputSchema: z
		.boolean()
		.optional()
		.describe(
			'False omits output schemas. True returns one in full or up to 32768 bytes across several. Omit for all.'
		),
	meta: metaArgument,
});

export type DiscoverInput = z.infer<typeof discoverArgsSchema>;
export type DetailInput = z.infer<typeof detailArgsSchema>;

// ═══════════════════════════════════════════════════════════════════════════════
// VALIDATION
// ═══════════════════════════════════════════════════════════════════════════════

type MetaArgsCheck<T> =
	| { success: true; data: T }
	| { success: false; errors: ValidationError[]; suggestion: string };

/**
 * Validate meta-tool arguments against their schema. Missing arguments are `{}`.
 */
export function checkMetaArgs<T>(schema: z.ZodType<T>, args: unknown): MetaArgsCheck<T> {
	const validation = validateInputEnhanced(schema, args ?? {});
	if (validation.success) return { success: true, data: validation.data as T };
	return {
		success: false,
		errors: validation.errors,
		// Unknown keys are ignored rather than rejected, so they are not reported.
		suggestion: formatEnhancedValidationError(validation.errors, {
			missingFields: validation.missingFields,
			expectedFields: validation.expectedFields,
		}),
	};
}

/**
 * Validate the arguments of afd-call, afd-discover or afd-detail. Top-level `null`
 * values count as omitted, since agents often send `null` for optional fields.
 * Invalid arguments become a `VALIDATION_ERROR` result instead of a thrown error.
 */
export function parseMetaArgs<T>(
	toolName: string,
	schema: z.ZodType<T>,
	args: unknown,
	usage: string
): { success: true; data: T } | { success: false; result: CommandResult } {
	const check = checkMetaArgs(schema, withoutNulls(args));
	if (check.success) return check;
	const error: CommandError = {
		code: 'VALIDATION_ERROR',
		message: `Invalid ${toolName} arguments`,
		suggestion: `${check.suggestion}. ${usage}`,
		details: { errors: check.errors },
	};
	return { success: false, result: failure(error) };
}

function withoutNulls(args: unknown): unknown {
	if (!isRecord(args)) return args;
	return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== null));
}

// ═══════════════════════════════════════════════════════════════════════════════
// TOOL DEFINITIONS
// ═══════════════════════════════════════════════════════════════════════════════

/** A tool's `inputSchema`: a JSON Schema object. */
export type ToolInputSchema = { type: 'object'; [key: string]: unknown };

export type { CommandToolMeta } from '@lushly-dev/afd-core';

/** One action of a grouped tool, as listed in its `_meta.actions`. */
export type GroupedToolAction = CommandToolMeta & {
	/** Value of the grouped tool's `action` argument */
	action: string;
	/** Full command name (usable with afd-call and afd-detail) */
	command: string;
	description: string;
	/** Schema of the grouped tool's `params` argument for this action */
	inputSchema: ToolInputSchema;
};

/** An MCP tool as listed by `tools/list`. */
export type McpToolDefinition = {
	name: string;
	/** Display label (`spec/command-metadata.md`, "Tool titles"); never derived from the name. */
	title?: string;
	description: string;
	inputSchema: ToolInputSchema;
	/** MCP annotations derived from `mutation`/`destructive` (individual command tools only). */
	annotations?: CommandToolAnnotations;
	/** The CommandResult envelope with typed `data` (individual command tools with an output schema). */
	outputSchema?: Record<string, unknown>;
	_meta?: CommandToolMeta & { actions?: GroupedToolAction[] };
};

function metaTool(
	name: string,
	title: string,
	description: string,
	schema: z.ZodType
): McpToolDefinition {
	const { type: _type, ...rest } = zodToJsonSchema(schema, { io: 'input' });
	return { name, title, description, inputSchema: { type: 'object', ...rest } };
}

export const callTool = metaTool(
	'afd-call',
	'Call a command',
	'Invoke any command by name with runtime input validation. Works in all server strategies.',
	callArgsSchema
);

export const batchTool = metaTool(
	'afd-batch',
	'Run commands in a batch',
	'Execute multiple commands in a single batch request with partial success semantics',
	batchArgsSchema
);

export const pipeTool = metaTool(
	'afd-pipe',
	'Run a command pipeline',
	'Execute a pipeline of chained commands where the output of one becomes the input of the next',
	pipeArgsSchema
);

export const discoverTool = metaTool(
	'afd-discover',
	'Discover commands',
	'List available commands with optional filtering by category, tag, or search text. Returns compact summaries.',
	discoverArgsSchema
);

export const detailTool = metaTool(
	'afd-detail',
	'Describe commands',
	'Get input schemas and metadata by name. For several commands, set includeOutputSchema to false.',
	detailArgsSchema
);

/**
 * Tool names handled by the router before any command lookup. The list lives in
 * afd-core so clients (such as `afd validate --surface`) can tell these tools
 * apart from commands; meta-tools.test.ts checks it matches the tools above.
 */
export const META_TOOL_NAMES: readonly string[] = AFD_META_TOOL_NAMES;
