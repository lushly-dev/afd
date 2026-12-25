/**
 * @fileoverview The command shape the bootstrap tools describe.
 */

import type {
	ApprovalPolicy,
	CommandContext,
	CommandExample,
	CommandParameter,
	ExposeOptions,
	IdempotencySupport,
	JsonSchema,
	OutputBudget,
} from '@lushly-dev/afd-core';
import { isMcpExposed } from '@lushly-dev/afd-core';

/**
 * What afd-help, afd-docs and afd-schema read from a command. Both core
 * `CommandDefinition`s (with `parameters`) and `AnyZodCommandDefinition`s (with
 * `jsonSchema`) satisfy it.
 */
export interface DescribedCommand {
	name: string;
	title?: string;
	description: string;
	category?: string;
	tags?: string[];
	mutation?: boolean;
	idempotency?: IdempotencySupport;
	destructive?: boolean;
	confirmPrompt?: string;
	undoable?: boolean;
	approval?: ApprovalPolicy<never>;
	requires?: string[];
	examples?: CommandExample[];
	outputBudget?: OutputBudget;
	expose?: ExposeOptions;
	parameters?: CommandParameter[];
	jsonSchema?: JsonSchema;
}

/**
 * Supplies the commands a bootstrap tool describes. Called on every invocation with
 * that invocation's command context, so callers can scope the list per request.
 */
export type GetDescribedCommands = (context?: CommandContext) => readonly DescribedCommand[];

/**
 * The commands a bootstrap tool may describe: only MCP-exposed ones, like every
 * other discovery surface (`tools/list`, afd-discover, afd-detail).
 */
export function describableCommands(
	getCommands: GetDescribedCommands,
	context?: CommandContext
): DescribedCommand[] {
	return getCommands(context).filter((command) => isMcpExposed(command));
}

/**
 * The fields every built-in command declares alike. Each call returns new objects, so a caller that
 * edits one command's tags does not change another's.
 *
 * @param tags - The tags after `bootstrap`
 */
export function builtinCommand(
	name: string,
	description: string,
	mutation: boolean,
	...tags: string[]
) {
	return {
		name,
		description,
		category: 'bootstrap',
		tags: ['bootstrap', ...tags],
		mutation,
		version: '1.0.0',
	};
}
