/**
 * MCP Tool Generator
 *
 * Auto-generates MCP tool definitions from the Violet command registry.
 * This ensures all commands are automatically exposed to AI agents.
 */

import { canonicalCommandName, registry, toJsonSchema } from '@lushly-dev/violet-afd';

/**
 * MCP Tool definition
 */
export interface McpTool {
	/** Tool name (matches command name) */
	name: string;

	/** Human-readable description */
	description: string;

	/** JSON Schema for input validation */
	inputSchema: Record<string, unknown>;
}

/**
 * Commands never exposed as MCP tools, the same ones the HTTP API leaves out
 * (`HTTP_EXCLUDED_COMMANDS` in api.ts). The CLI keeps them.
 * - `validate` shells out (`pnpm test`) on the server host.
 * - `doctor` inspects the host environment.
 */
export const MCP_EXCLUDED_COMMANDS: ReadonlySet<string> = new Set([
	'violet-system-validate',
	'violet-system-doctor',
]);

/**
 * Generate MCP tools from the command registry
 *
 * @returns Array of MCP tool definitions
 */
export function generateTools(): McpTool[] {
	const commands = registry.list().filter((cmd) => !MCP_EXCLUDED_COMMANDS.has(cmd.name));

	return commands.map((cmd) => {
		return {
			name: cmd.name,
			description: cmd.description,
			inputSchema: registry.getInputJsonSchema(cmd.name) ?? { type: 'object', properties: {} },
		};
	});
}

/**
 * Get a single tool definition by name
 */
export function getTool(name: string): McpTool | undefined {
	// An old name (#1781) is checked as the command it now runs, so it cannot reach an excluded one.
	if (MCP_EXCLUDED_COMMANDS.has(canonicalCommandName(name))) return undefined;
	const command = registry.get(name);
	if (!command) return undefined;

	return {
		name: command.name,
		description: command.description,
		inputSchema: toJsonSchema(command.inputSchema),
	};
}
