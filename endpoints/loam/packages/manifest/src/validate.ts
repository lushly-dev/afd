/**
 * @fileoverview `@lushly-dev/loam-manifest/validate`: the readers, and the two rules a loader
 * calls directly. Each validator is generated ahead of time, so the page runs no `new Function`.
 */

export { checkManifest, type ManifestSchemaErrors } from './check-manifest.js';
export { checkProjection, type ProjectionSchemaErrors } from './check-projection.js';
export { inputSchemaProblem, needsInput } from './core-rules.js';
export { fromJsonSchema, stripOwnProto } from './json-schema.js';
export {
	callerIdentityOf,
	deriveMutation,
	isWorkspaceFolder,
	mountCommandName,
} from './naming.js';
export { keyOf } from './pointers.js';
export { readCoreManifest } from './read-core-manifest.js';
export {
	copilotEndpointAllowed,
	DEFAULT_WORKSPACE_V2,
	readDeployment,
	workspaceNameOf,
} from './read-deployment.js';
export { readManifest } from './read-manifest.js';
export { readPackManifest } from './read-pack.js';
export { readProjection } from './read-projection.js';
