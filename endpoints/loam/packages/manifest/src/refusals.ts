/**
 * @fileoverview `@lushly-dev/loam-manifest/refusals`: what a check's schema refused, as refusals (phase 1
 * specification, 2.5; phase 2 specification, 4.2). The page imports this only when `checkManifest` or
 * `checkProjection` refuses (#3143), so a healthy deployment never loads the refusal tables; `readManifest`
 * and `readProjection` map at once, for the CLI, the desktop host and the tests.
 */

import type { ManifestSchemaErrors } from './check-manifest.js';
import type { ProjectionSchemaErrors } from './check-projection.js';
import { deploymentRefusals } from './deployment-refusals.js';
import { toRefusal } from './read-common.js';
import { refusalsFrom } from './refusal-map.js';
import type { ManifestRead, ProjectionRead } from './types.js';

/** A manifest's refusals: the version findings first, then the schema's, each key once. */
export const manifestRefused = ({
	schemaErrors,
	told,
	document,
}: ManifestSchemaErrors): ManifestRead => ({
	ok: false,
	refusals: [...told.map(toRefusal), ...refusalsFrom(schemaErrors, document)],
	warnings: [],
});

/** A projection's refusals, each key once. */
export const projectionRefused = ({ schemaErrors }: ProjectionSchemaErrors): ProjectionRead => ({
	ok: false,
	refusals: deploymentRefusals(schemaErrors, 'projection'),
	warnings: [],
});
