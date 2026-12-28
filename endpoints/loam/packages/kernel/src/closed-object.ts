/**
 * @fileoverview The JSON Schema of an object that takes the fields it names and no others, as nearly every input of a
 * shell command is: said once, since the commands that load after the first page have some two dozen.
 */

import type { JsonSchema } from '@lushly-dev/afd-core';

export const closedObject = (
	properties: Record<string, JsonSchema>,
	required?: string[]
): JsonSchema => ({
	type: 'object',
	properties,
	...(required ? { required } : {}),
	additionalProperties: false,
});
