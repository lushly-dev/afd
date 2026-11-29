/**
 * @fileoverview The reader of Loam's profile: `checkManifest`, with what the schema refused mapped at once.
 * The page calls `checkManifest` and loads the mapping only on a refusal (#3143).
 */

import { checkManifest } from './check-manifest.js';
import { manifestRefused } from './refusals.js';
import type { ManifestRead } from './types.js';

export function readManifest(json: unknown): ManifestRead {
	const read = checkManifest(json);
	return 'schemaErrors' in read ? manifestRefused(read) : read;
}
