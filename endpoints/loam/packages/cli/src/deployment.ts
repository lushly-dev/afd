/**
 * @fileoverview `@lushly-dev/loam-cli/deployment`: `writeDeployment` and `analyzeDeployment`, which live in
 * `@lushly-dev/loam-deployment` so the hosted server reads a deployment without this CLI (#1780). This
 * subpath keeps the names it has always had.
 */

export {
	type AnalyzeDeploymentOptions,
	analyzeDeployment,
	approvalsDiscoveryFindings,
	bootRecordOf,
	canonicalJson,
	checkedProjection,
	checkPackDirectory,
	computePackDigest,
	DESKTOP_IPC_SOURCES,
	type DeploymentAnalysis,
	type DeploymentFinding,
	type DeploymentNotice,
	type DiscoveredCommand,
	type DiscoverInstanceFailureCode,
	type DiscoverInstanceRequest,
	type DiscoverInstanceResult,
	type DiscoveryPort,
	desktopOrigins,
	discoverMountedInstance,
	generationOf,
	type ModelAccess,
	type MountAccess,
	type PackCheckOptions,
	type PackCheckReport,
	type ParsedMcpConnector,
	type ParsedPackSpecialist,
	projectionOf,
	type ResolvedPackEffect,
	resolvePackForDeployment,
	type StdioMountAccess,
	type WriteDeploymentOptions,
	type WriteDeploymentResult,
	withBasePath,
	withDesktopConnectSrc,
	withFrameSrc,
	writeDeployment,
} from '@lushly-dev/loam-deployment';
