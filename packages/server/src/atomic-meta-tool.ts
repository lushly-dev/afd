/**
 * @fileoverview `afd-batch` schema and tool definition with `options.atomic`.
 *
 * Kept in its own module so `/direct` hosts without `createAtomicBatchStep()` never
 * bundle the `atomic` option schema or advertise `atomic` on `afd-batch`.
 */

import { z } from 'zod';
import type { McpToolDefinition } from './meta-tools.js';
import { zodToJsonSchema } from './schema.js';

const nonBlankString = z
	.string()
	.refine((value) => value.trim().length > 0, { message: 'Must be a nonblank string' });

const commandInput = (description: string) =>
	z.unknown().optional().meta({ type: 'object', description });

const confirmNames = z
	.array(z.string())
	.optional()
	.describe(
		'Names of the commands that ask for confirmation and are confirmed, once the user intends them (only on servers that enforce confirmations)'
	);

const metaArgument = z.unknown().optional().meta({
	type: 'object',
	description:
		"Request values for clients that cannot set _meta: dev.afd/context, dev.afd/outputBudget, dev.afd/idempotencyKey and the server's declared context fields' _meta keys, applied as if sent in _meta",
});

export const batchArgsSchema = z.object({
	commands: z
		.array(
			z.object({
				id: z.string().optional().describe('Optional client-provided ID for correlating results'),
				command: nonBlankString.describe('The command name to execute'),
				input: commandInput('Input parameters for the command'),
			})
		)
		.describe('Array of commands to execute'),
	options: z
		.object({
			stopOnError: z.boolean().optional().describe('Stop execution on first error'),
			timeout: z.number().min(0).optional().describe('Timeout in milliseconds for entire batch'),
			parallelism: z
				.number()
				.int()
				.min(1)
				.optional()
				.describe('Maximum commands to run concurrently (default 1)'),
			atomic: z
				.boolean()
				.optional()
				.describe(
					'Execute sequentially with up-front validation and reverse-order undo rollback on first failure'
				),
		})
		.optional()
		.describe('Batch execution options'),
	confirm: confirmNames,
	meta: metaArgument,
});

const { type: _type, ...batchSchemaRest } = zodToJsonSchema(batchArgsSchema, { io: 'input' });

export const batchTool: McpToolDefinition = {
	name: 'afd-batch',
	title: 'Run commands in a batch',
	description: 'Execute multiple commands in a single batch request with partial success semantics',
	inputSchema: { type: 'object', ...batchSchemaRest },
};
