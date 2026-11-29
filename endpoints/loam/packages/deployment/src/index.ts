/**
 * @fileoverview `@lushly-dev/loam-deployment`: reading and writing a deployment (phase 1 specification, 3.2),
 * shared by the `loam` bin (`@lushly-dev/loam-cli`, which re-exports it at `/deployment`) and the hosted
 * server (`@lushly-dev/loam-host`), so the server carries no developer tooling (#1780). `analyzeDeployment`
 * reads the file and its packages, `writeDeployment` writes the site, and `parseManifestToml` is the TOML
 * parse both share with `app check`, also at `/toml` for a reader that needs no Node.js builtin. The copilot
 * frame's header policy is at `/frame-policy`, with no imports.
 */

export * from './deployment.js';
export {
	checkPackDirectory,
	computePackDigest,
	type PackCheckOptions,
	type PackCheckReport,
	type ParsedMcpConnector,
	type ParsedPackSpecialist,
	type ResolvedPackEffect,
} from './pack-check.js';
export { resolvePackForDeployment } from './pack-resolve.js';
export { parseManifestToml } from './toml.js';
export {
	type CopyOptions,
	copyListed,
	isWithin,
	linkTarget,
	listCopy,
	OUTPUT_MARKER,
	realish,
	replaceable,
	SKIPPED_NAMES,
} from './tree.js';
