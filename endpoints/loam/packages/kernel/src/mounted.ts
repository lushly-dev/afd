/**
 * @fileoverview `@lushly-dev/loam-kernel/mounted` (phase 6 specification, 8.2): the parts of the mounted kind the hosted
 * relay runs in Node, so it decides exactly as the browser's kernel does, without the kernel root's other modules, which
 * assume a page. Each is the kernel's own, never a copy: discovery, the meta-tool filter, the projects and the pinned
 * space, the scope's schema, discovery's limits, the access decision, the account ID an instance is told, and what a
 * released approval, a mounted view and the templates of its images are.
 */

export {
	claimsIdentity,
	createEngineIdentity,
	ENGINE_ACCOUNT_TABLE,
	type EngineIdentity,
	type EngineIdentityMeta,
} from './apps/engine-account.js';
export {
	type CatalogCommandV1,
	DISCOVERY_LIMITS,
	discoverInstance,
	type InstanceCatalogV1,
	isMetaTool,
	MOUNT_FAILURE_CODES,
	MOUNTED_VIEW_LIMITS,
	type MountFailureCode,
	type MountWarningV1,
	type PinnedInput,
	PLAIN_MCP_DISCOVERY_LIMITS,
	pinMountedInput,
	unlistedProject,
} from './apps/mounted.js';
export { assetTemplateOf, MOUNTED_ASSET_LIMITS } from './apps/mounted-asset.js';
export {
	APPROVAL_META_KEY,
	APPROVER_PROTOCOL,
	HOLD_MS,
	holdsApprovalKey,
	previewReady,
	previewSpecOf,
	takeToken,
	withoutTokens,
} from './apps/mounted-release.js';
export { hasDeclaredPreview } from './apps/mounted-tasks.js';
export { MOUNTED_VIEWS_MAX, UI_VIEW_URI } from './apps/plain-mcp.js';
export { openToAgents, trustedApp } from './apps/trusted-app.js';
export { appCallGranted, type CalleeV1, type CallsV1 } from './call-grant.js';
export {
	type AccessActorV1,
	type AccessDecisionV2,
	decideAccess,
	type MemberRoleV1,
	type MembershipV1,
} from './scope/access.js';
export { SCOPE_V1 } from './scope/field.js';
export type { ProjectV1, ScopeV1, WorkspaceAppV1 } from './scope/records.js';
export { canonicalJson } from './trust-records.js';
export type { McpTool, McpToolCallResult, McpToolList, MountTransport } from './types.js';
