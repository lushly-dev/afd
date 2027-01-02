/**
 * @fileoverview afd-help bootstrap command
 *
 * List all available commands with tags and grouping.
 */

import type {
	CommandContext,
	CommandExample,
	IdempotencySupport,
	OutputBudget,
} from '@lushly-dev/afd-core';
import { AFD_CONTRACT_VERSION, success } from '@lushly-dev/afd-core';
import { z } from 'zod';
import type { ContextField } from '../context-fields.js';
import { type DescribedContextField, describeContextFields } from '../context-fields-describe.js';
import { defineCommand, type ZodCommandDefinition } from '../schema.js';
import { scopeViewOf } from '../scope-view.js';
import type { ToolStrategy } from '../server-types.js';
import {
	builtinCommand,
	type DescribedCommand,
	describableCommands,
	type GetDescribedCommands,
} from './described-command.js';

const inputSchema = z.object({
	filter: z.string().optional().describe('Tag filter: e.g., "todo" or "read"'),
	format: z.enum(['brief', 'full']).default('brief').describe('Output format'),
});

interface CommandInfo {
	name: string;
	title?: string;
	description: string;
	category?: string;
	tags?: string[];
	mutation?: boolean;
	/** What the command declares about repeats (`spec/idempotency.md`, D3), when set. */
	idempotency?: IdempotencySupport;
	destructive?: boolean;
	undoable?: boolean;
	requires?: string[];
	examples?: CommandExample[];
	outputBudget?: OutputBudget;
	/** `true` for a first-class command of a hybrid server; omitted otherwise. */
	firstClass?: true;
}

interface HelpOutput {
	/** The AFD contract version this server implements (`AFD_CONTRACT_VERSION`). */
	contractVersion: string;
	/** How the server lists its tools; omitted when `afd-help` is not served by an MCP server. */
	toolStrategy?: ToolStrategy;
	/** The first-class command names in list order; hybrid servers only. */
	firstClassTools?: string[];
	/** The declared context fields and their `_meta` keys (`spec/context-fields.md`); omitted when none. */
	contextFields?: DescribedContextField[];
	commands: CommandInfo[];
	total: number;
	filtered: boolean;
	groupedByCategory: Record<string, CommandInfo[]>;
}

/** How the server lists its tools, which `afd-help` reports (`spec/tool-strategies.md`, H8). */
export interface ToolSurface {
	/** A single host decision per command supplies both context-scoped help and the hybrid list. */
	listing?: (context: CommandContext) => {
		commands: DescribedCommand[];
		firstClassTools?: string[];
	};
	toolStrategy: ToolStrategy;
	/** The hybrid strategy's first-class command names, in list order. */
	firstClassTools?: readonly string[];
	/** The declared context fields, which `afd-help` lists so agents know what to send. */
	contextFields?: readonly ContextField[];
}

/**
 * Create the afd-help bootstrap command.
 *
 * Lists only MCP-exposed commands. `requires` is always included when set.
 * The output also carries the AFD contract version the server implements, and, given
 * `toolSurface`, the tool strategy (with the first-class set on a hybrid server).
 *
 * @param getCommands - Function to get all registered commands
 * @param toolSurface - How the MCP server lists its tools; omit when not served by one
 */
export function createAfdHelpCommand(
	getCommands: GetDescribedCommands,
	toolSurface?: ToolSurface
): ZodCommandDefinition<typeof inputSchema, HelpOutput> {
	return defineCommand({
		...builtinCommand(
			'afd-help',
			'List all available commands with tags and grouping',
			false,
			'read',
			'safe'
		),
		expose: { mcp: true },
		input: inputSchema,

		async handler(input, context) {
			const listing = toolSurface?.listing?.(context);
			const allCommands = describableCommands(
				listing ? () => listing.commands : getCommands,
				context
			);

			// Filter by tag if provided
			let commands = allCommands;
			const filtered = !!input.filter;

			if (input.filter) {
				const filterTag = input.filter.toLowerCase();
				commands = allCommands.filter(
					(cmd) =>
						cmd.tags?.some((tag) => tag.toLowerCase().includes(filterTag)) ||
						cmd.category?.toLowerCase().includes(filterTag) ||
						cmd.name.toLowerCase().includes(filterTag)
				);
			}

			// Only the first-class tools the caller's own list shows (spec/authorization.md, M6).
			const view = scopeViewOf(context);
			const shownFirstClass =
				listing?.firstClassTools ??
				(toolSurface?.firstClassTools ?? []).filter((name) => !view || view.shown(name));
			const firstClass = new Set(toolSurface?.toolStrategy === 'hybrid' ? shownFirstClass : []);

			// Map to output format and group by each command's declared category
			const commandInfos: CommandInfo[] = [];
			const groups = new Map<string, CommandInfo[]>();

			for (const cmd of commands) {
				const info: CommandInfo = {
					name: cmd.name,
					description: cmd.description,
				};

				if (cmd.requires?.length) {
					info.requires = cmd.requires;
				}

				if (firstClass.has(cmd.name)) {
					info.firstClass = true;
				}

				if (input.format === 'full') {
					info.title = cmd.title;
					info.category = cmd.category;
					// Empty lists are omitted (spec/command-metadata.md, "Reporting rules"; #1480).
					if (cmd.tags?.length) info.tags = cmd.tags;
					info.mutation = cmd.mutation;
					if (cmd.idempotency !== undefined) info.idempotency = cmd.idempotency;
					info.destructive = cmd.destructive;
					info.undoable = cmd.undoable;
					if (cmd.examples?.length) info.examples = cmd.examples;
					if (cmd.outputBudget) {
						info.outputBudget = {
							defaultBytes: cmd.outputBudget.defaultBytes,
							maxBytes: cmd.outputBudget.maxBytes,
						};
					}
				}

				commandInfos.push(info);

				const category = cmd.category || 'uncategorized';
				const group = groups.get(category);
				if (group) {
					group.push(info);
				} else {
					groups.set(category, [info]);
				}
			}

			const groupedByCategory: Record<string, CommandInfo[]> = Object.fromEntries(groups);

			const output: HelpOutput = {
				contractVersion: AFD_CONTRACT_VERSION,
				...(toolSurface && { toolStrategy: toolSurface.toolStrategy }),
				...(toolSurface?.toolStrategy === 'hybrid' && {
					firstClassTools: shownFirstClass,
				}),
				...(toolSurface?.contextFields?.length && {
					contextFields: describeContextFields(toolSurface.contextFields),
				}),
				commands: commandInfos,
				total: commandInfos.length,
				filtered,
				groupedByCategory,
			};

			return success(output, {
				reasoning: filtered
					? `Found ${commandInfos.length} commands matching "${input.filter}"`
					: `Listing all ${commandInfos.length} available commands`,
				confidence: 1.0,
			});
		},
	});
}
