/**
 * @fileoverview Core command definitions as server definitions, for the test registries
 */

import type { CommandDefinition } from '@lushly-dev/afd-core';
import { commandToMcpTool } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/direct';
import { z } from 'zod';

/**
 * A command the server engine can run: a `defineCommand()` (classic Zod) or
 * `defineCommandWithSchema()` (Zod Mini or classic) definition as it is, or a core definition
 * with its parameters as the JSON Schema. Core definitions carry no runtime Zod schema, so their
 * input passes through unvalidated; production validation needs the original definition.
 */
export function serverCommand(
	command: CommandDefinition | AnyZodCommandDefinition
): AnyZodCommandDefinition {
	if ('inputSchema' in command) return command;
	const jsonSchema = commandToMcpTool(command).inputSchema;
	return {
		...command,
		jsonSchema,
		inputSchema: z.unknown(),
		outputJsonSchema: command.returns,
		toCommandDefinition: () => command,
	};
}
