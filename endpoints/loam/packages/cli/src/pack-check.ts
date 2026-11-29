/**
 * @fileoverview `@lushly-dev/loam-cli/pack-check`: standalone `loam pack check` and deployment-aware
 * pack resolution (phase 5 specification, 9.6, T42, P5-B7), backed by `@lushly-dev/loam-deployment`.
 */

export {
	checkPackDirectory,
	computePackDigest,
	type PackCheckOptions,
	type PackCheckReport,
	type ParsedMcpConnector,
	type ParsedPackSpecialist,
	type ResolvedPackEffect,
	resolvePackForDeployment,
} from '@lushly-dev/loam-deployment';
