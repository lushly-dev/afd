/**
 * @fileoverview afd-docs bootstrap command
 *
 * Generate markdown documentation for commands.
 */

import { approvalMode, success } from '@lushly-dev/afd-core';
import { z } from 'zod';
import { defineCommand, jsonSchemaToParameters, type ZodCommandDefinition } from '../schema.js';
import {
	builtinCommand,
	type DescribedCommand,
	describableCommands,
	type GetDescribedCommands,
} from './described-command.js';

const inputSchema = z.object({
	command: z.string().optional().describe('Specific command name, or omit for all'),
});

interface DocsOutput {
	markdown: string;
	commandCount: number;
}

/**
 * `value` as one Markdown table cell: a line break would end the row, so it becomes a space, and
 * a `|` is escaped. Backslashes just before a `|` are doubled, or they would undo its escape.
 */
function tableCell(value: unknown): string {
	let cell = '';
	let backslashes = 0;
	for (const char of String(value).replace(/\r\n|\r|\n/g, ' ')) {
		if (char === '|') {
			cell += '\\'.repeat(backslashes + 1);
		}
		backslashes = char === '\\' ? backslashes + 1 : 0;
		cell += char;
	}
	return cell;
}

/**
 * Format a parameter's `type` for the Markdown table, joining JSON Schema type arrays in schema
 * order with ` | ` before `tableCell` escapes each `|`.
 */
function formatType(type: unknown): string {
	return Array.isArray(type) ? type.map((item) => String(item)).join(' | ') : String(type);
}

/**
 * Create the afd-docs bootstrap command.
 *
 * Documents only MCP-exposed commands. Parameters come from `parameters`, or from
 * `jsonSchema` for commands built with `defineCommand`.
 *
 * @param getCommands - Function to get all registered commands
 */
export function createAfdDocsCommand(
	getCommands: GetDescribedCommands
): ZodCommandDefinition<typeof inputSchema, DocsOutput> {
	return defineCommand({
		...builtinCommand('afd-docs', 'Get detailed documentation for commands', false, 'read', 'safe'),
		expose: { mcp: true },
		input: inputSchema,

		async handler(input, context) {
			const allCommands = describableCommands(getCommands, context);

			// Filter to specific command if provided
			const commands = input.command
				? allCommands.filter((cmd) => cmd.name === input.command)
				: allCommands;

			if (input.command && commands.length === 0) {
				return success(
					{ markdown: '', commandCount: 0 },
					{ reasoning: `Command "${input.command}" not found`, confidence: 1.0 }
				);
			}

			// Generate markdown
			const lines: string[] = [];
			const paragraph = (text: string) => lines.push(text, '');
			paragraph('# Command Documentation');

			// Group by category
			const byCategory = new Map<string, DescribedCommand[]>();
			for (const cmd of commands) {
				const category = cmd.category || 'General';
				const group = byCategory.get(category);
				if (group) {
					group.push(cmd);
				} else {
					byCategory.set(category, [cmd]);
				}
			}

			for (const [category, cmds] of [...byCategory.entries()].sort(([a], [b]) =>
				a < b ? -1 : a > b ? 1 : 0
			)) {
				paragraph(`## ${category}`);

				for (const cmd of cmds.sort((a, b) => a.name.localeCompare(b.name))) {
					paragraph(`### \`${cmd.name}\``);
					paragraph(cmd.description);

					// Tags
					if (cmd.tags && cmd.tags.length > 0) {
						paragraph(`**Tags:** ${cmd.tags.map((t) => `\`${t}\``).join(', ')}`);
					}

					// Mutation info
					if (cmd.mutation !== undefined) {
						paragraph(`**Mutation:** ${cmd.mutation ? 'Yes' : 'No (read-only)'}`);
					}

					// Safety metadata
					if (cmd.destructive !== undefined) {
						paragraph(`**Destructive:** ${cmd.destructive ? 'Yes' : 'No'}`);
					}
					if (cmd.confirmPrompt) {
						paragraph(`**Confirmation prompt:** ${cmd.confirmPrompt}`);
					}
					if (cmd.undoable !== undefined) {
						paragraph(`**Undoable:** ${cmd.undoable ? 'Yes' : 'No'}`);
					}
					const approval = approvalMode(cmd.approval);
					if (approval) {
						paragraph(`**Approval:** ${approval}`);
					}
					if (cmd.outputBudget) {
						paragraph(
							`**Output budget:** default ${cmd.outputBudget.defaultBytes} bytes, max ${cmd.outputBudget.maxBytes} bytes`
						);
					}

					// Parameters
					const parameters =
						cmd.parameters ?? (cmd.jsonSchema ? jsonSchemaToParameters(cmd.jsonSchema) : []);
					if (parameters.length > 0) {
						paragraph('**Parameters:**');
						lines.push('| Name | Type | Required | Description |');
						lines.push('|------|------|----------|-------------|');
						for (const param of parameters) {
							const required = param.required ? 'Yes' : 'No';
							lines.push(
								`| ${tableCell(param.name)} | ${tableCell(formatType(param.type))} | ${required} | ${tableCell(param.description || '')} |`
							);
						}
						lines.push('');
					}

					paragraph('---');
				}
			}

			const markdown = lines.join('\n');

			return success(
				{ markdown, commandCount: commands.length },
				{
					reasoning: input.command
						? `Generated documentation for "${input.command}"`
						: `Generated documentation for ${commands.length} commands`,
					confidence: 1.0,
				}
			);
		},
	});
}
