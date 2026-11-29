/**
 * @fileoverview `@lushly-dev/loam-cli/deployment`: `writeDeployment` and `analyzeDeployment`, which live in
 * `@lushly-dev/loam-deployment` so the hosted server reads a deployment without this CLI (#1780). This
 * subpath keeps the names it has always had.
 */

export {
	type AnalyzeDeploymentOptions,
	analyzeDeployment,
	bootRecordOf,
	canonicalJson,
	checkedProjection,
	DESKTOP_IPC_SOURCES,
	type DeploymentAnalysis,
	type DeploymentFinding,
	type DeploymentNotice,
	desktopOrigins,
	generationOf,
	type ModelAccess,
	type MountAccess,
	projectionOf,
	type StdioMountAccess,
	type WriteDeploymentOptions,
	type WriteDeploymentResult,
	withBasePath,
	withDesktopConnectSrc,
	withFrameSrc,
	writeDeployment,
} from '@lushly-dev/loam-deployment';
