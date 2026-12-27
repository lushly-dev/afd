/**
 * @fileoverview Zod schema to JSON Schema. Its own module, since `toJSONSchema` is half of what a
 * browser bundle can save: only `defineCommand` and discovery reach it.
 */

import type { JsonSchema } from '@lushly-dev/afd-core';
import { type $ZodType, toJSONSchema } from 'zod/v4/core';

/**
 * Options for {@link zodToJsonSchema}.
 */
export interface ZodToJsonSchemaOptions {
	/**
	 * Which side of the schema to describe.
	 *
	 * - `'input'` (default): what a caller may send. Fields with `.default()` are
	 *   optional, and `.transform()`/`.pipe()` are described by their input type.
	 *   Adds `type: 'object'` when the root has no `type`, because MCP tools must
	 *   take an object. Use this for command inputs and MCP tool `inputSchema`s.
	 * - `'output'`: what parsing produces. Defaulted fields are required, a
	 *   `.transform()` cannot be represented (Zod throws), and root schemas without
	 *   a single `type` (such as nullable objects or unions) are returned without an
	 *   added `type: 'object'`. Use this for output schemas.
	 */
	io?: 'input' | 'output';
}

/**
 * Convert a Zod schema to JSON Schema (draft-7).
 *
 * @param schema - Zod schema to convert
 * @param options - Conversion options; `io` defaults to `'input'`
 * @returns JSON Schema representation. For `io: 'output'`, `type` may be absent at runtime when
 *   the root schema has no single type (such as `anyOf`, `oneOf`, or `{}`).
 */
export function zodToJsonSchema(
	schema: $ZodType,
	options: ZodToJsonSchemaOptions = {}
): JsonSchema {
	const io = options.io ?? 'input';
	const result = toJSONSchema(schema, { target: 'draft-7', io });

	if (typeof result === 'object' && result !== null) {
		const { $schema, ...rest } = result as Record<string, unknown>;
		const jsonSchema = rest as unknown as JsonSchema;
		if (io === 'input' && !jsonSchema.type) {
			return { type: 'object', ...rest } as JsonSchema;
		}
		return jsonSchema;
	}

	return (io === 'input' ? { type: 'object' } : {}) as JsonSchema;
}
