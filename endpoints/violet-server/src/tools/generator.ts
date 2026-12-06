/**
 * MCP Tool Generator
 *
 * Auto-generates MCP tool definitions from the Violet command registry.
 * This ensures all commands are automatically exposed to AI agents.
 */

import { registry } from '@lushly-dev/violet-afd';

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
 * Whether a command is served as an MCP tool: only when its `expose.mcp` offers it, so a host-only
 * command (`violet-system-validate` runs `pnpm test` on the host, `violet-system-doctor` inspects
 * it) stays out. The HTTP API serves the same set. An old name (#1781) is checked as the command it
 * now runs, so it cannot reach one left out.
 */
export function isServedOverMcp(name: string): boolean {
	return registry.isExposed(name, 'mcp');
}

/**
 * Generate MCP tools from the command registry
 *
 * @returns Array of MCP tool definitions
 */
export function generateTools(): McpTool[] {
	const commands = registry.list().filter((cmd) => isServedOverMcp(cmd.name));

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
	if (!isServedOverMcp(name)) return undefined;
	const command = registry.get(name);
	if (!command) return undefined;

	return {
		name: command.name,
		description: command.description,
		inputSchema: registry.getInputJsonSchema(command.name) ?? { type: 'object', properties: {} },
	};
}
