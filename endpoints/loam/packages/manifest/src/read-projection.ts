/**
 * @fileoverview The browser projection's reader: `checkProjection`, with what the schema refused mapped at
 * once. The web host calls `checkProjection` and loads the mapping only on a refusal (#3143).
 */

import { checkProjection } from './check-projection.js';
import { projectionRefused } from './refusals.js';
import type { ProjectionRead } from './types.js';

export function readProjection(json: unknown): ProjectionRead {
	const read = checkProjection(json);
	return 'schemaErrors' in read ? projectionRefused(read) : read;
}
