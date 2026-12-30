/**
 * @lushly-dev/loam-kernel: the registries with name refusal, current kernel interface (version 5),
 * shell and domain commands organized by domain (`scope/`, `overlays/`, `apps/`, `documents/`,
 * `identity/`, `settings/`, `copilot/`, `inbound/`, `server/`, `builder/`), the layout model, the palette index
 * and the journal options. Replay, the journal diff and the reference workspace are in
 * `@lushly-dev/loam-kernel/testing`. No DOM dependency.
 */

export {
	APPEARANCE_DENSITIES,
	APPEARANCE_QUERIES,
	APPEARANCE_THEMES,
	APPEARANCE_VIEW_STATE_ID,
	type AppearanceDensityV0,
	type AppearanceStateV0,
	type AppearanceThemeV0,
	type AppearanceV0,
	type AppearanceValidation,
	createDefaultAppearance,
	type ResolvedThemeV0,
	resolveTheme,
	validateAppearancePatch,
} from './appearance.js';
export { type AppCommandRowV1, type BootAppsOptions, bootApps } from './apps-runtime.js';
export type {
	AppArtifactMetadataV1,
	AppArtifactSummaryV1,
	AppArtifactV1,
	AppCheckFindingV1,
	AppCheckPortSource,
	AppCheckPortV1,
	AppCheckReportV1,
	AppCheckTrustV1,
	AppDraftStateV1,
	AppPublicationStateV1,
	AppVersionV1,
	ArtifactStoreRecordV1,
	KitAllowListSource,
	KitElementV1,
} from './builder/index.js';
export {
	BOOT_ONLY,
	INTERNAL_COMMANDS,
	type InboundConnectionRowV1,
	PALETTE_SEARCH_LIMIT,
	SHELL_EXPOSE,
} from './commands.js';
export { KERNEL_CONTEXT_FIELDS } from './context-fields.js';
export {
	kernelFailure,
	LoamKernelError,
	type LoamKernelErrorCode,
	type LoamKernelErrorInit,
} from './errors.js';
export type {
	AccountDeleteResultV1,
	AccountExportProviderResponseV1,
	AccountExportProviderV1,
	AccountExportSliceV1,
	AccountExportV1,
	AccountRecoveryV1,
	AccountV1,
	AgentMemberRowV1,
	LoamAccountAccessV1,
	LoamAuthAdapter,
	MemberInvitationV1,
	MemberV1,
	OwnInvitationV1,
} from './identity/member-commands.js';
export {
	COMMAND_NAME_SUGGESTION,
	createKernel,
	// The server's kernel (phase 3 specification, 9.5): `loam-identity`'s `createServerKernel` builds it with
	// `gate: 'principal'`; a browser builds its kernel with `createKernel`.
	createKernelParts,
	type KernelInterface,
	type KernelParts,
	type KernelPartsOptions,
	kernelJournalOptions,
	NEEDS_STAGE_B,
	type RunConfirmedHook,
	redactJournalRecord,
	UNJOURNALED_COMMANDS,
} from './kernel.js';
export {
	type AppKeybinding,
	createKeybindings,
	type KeybindingContextV1,
	type KeybindingEntryV1,
	type KeybindingInForceV1,
	type KeybindingInfoV1,
	type KeybindingOverrideV1,
	type KeybindingRegistry,
	type KeybindingResolverV1,
	type KeybindingSourceV1,
	type KeybindingV1,
	keybindingFor,
	type ResolvedKeybindingsV1,
	SHELL_KEY_ACTIONS,
	SHELL_KEYBINDINGS_V0,
	type ShellKeyAction,
	type ShellKeybindingV0,
} from './keybindings.js';
export {
	appLayoutId,
	createDefaultLayout,
	firstLayoutOf,
	LAYOUT_DEFAULTS_V0,
	LAYOUT_VIEW_STATE_ID,
	type LayoutPart,
	type LayoutPatchV0,
	type LayoutStateV0,
	type LayoutValidation,
	validateLayoutPatch,
	validateLayoutState,
} from './layout.js';
export { SHELL_OWNER, TOAST_CAP } from './overlays/owner.js';
// The index's values are late-only, so they are `@lushly-dev/loam-kernel/palette`'s, out of the root's graph;
// its types stay here.
export type {
	PaletteEntry,
	PaletteField,
	PaletteIndex,
	PaletteItem,
} from './palette-index.js';
export {
	type AccessActorV1,
	type AccessDecisionV2,
	type AccessInputV2,
	decideAccess,
	LOCAL_ACTOR,
	type MemberRoleV1,
	type MembershipV1,
	personKey,
} from './scope/access.js';
export { MCP_CONTEXT_FIELDS, SCOPE_V1 } from './scope/field.js';
export { personalRecordId } from './scope/personal.js';
export type {
	KernelPrincipalV1,
	PrincipalInputV1,
} from './scope/principal.js';
export type { ProjectPartChangeV1 } from './scope/project-parts.js';
export type { ProjectPartReviewV1, ProjectReviewV1 } from './scope/project-review-rows.js';
export type { ProjectCustomerV1 } from './scope/project-search.js';
export type {
	ProjectLatestV1,
	ProjectWorkListV1,
	ProjectWorkV1,
} from './scope/project-work-rows.js';
export type { ProjectPersonV1 } from './scope/project-work-search.js';
export type { ProjectPartV1 } from './scope/records.js';
// `SHELL_COMMAND_NAMES` is late-only and used inside the kernel only, so it is not re-exported from the root.
export { APPS_VIEW_STATE_ID, type MainStateV2, SCOPE_VIEW_STATE_ID } from './shell-state.js';
// Phase 6's trust records: runtime values are on `@lushly-dev/loam-kernel/trust-records`, out of the root's graph;
// their types stay here.
export type {
	ServerCallAnswerV1,
	ServerCallRequestV1,
	ServerCallV1,
	ServerCommandV1,
	TeamVersionV1,
	TrustRecordMigrateInputV1,
	TrustRecordMigrateResultV1,
	TrustRecordSettleInputV1,
	TrustRecordSnapshotV1,
	WorkspaceExperimentRecordV1,
} from './trust-records.js';
// `APP_CALLABLE_SHELL_COMMANDS*` are no longer re-exported from the root; used inside the kernel only.
export {
	type ActivityAgentV1,
	type ActivityFeedV1,
	type ActivityHintV1,
	type ActivityStateV1,
	type ActivityV1,
	type AgentMemberV1,
	type AppBaseState,
	type AppDetail,
	type AppInstance,
	type AppKind,
	type AppPort,
	type AppSelection,
	type AppSpecialistV1,
	type AppState,
	type AppSummary,
	type AppsLoad,
	type CallOptions,
	type CommandSummary,
	type ContextField,
	type DocumentPageV1,
	type EventHintV1,
	type EventKindV1,
	type EventV1,
	type FrameAdmit,
	type FrameRefusal,
	type HandlerFrame,
	type IdentityV1,
	KERNEL_INTERFACE_VERSION,
	type KernelEnvironment,
	type KernelEvent,
	type KernelMcpOptions,
	type KernelOptions,
	type KernelPorts,
	type LinkedCall,
	type LoamKernel,
	type LocalWorkspaceBackup,
	type McpTaskInfo,
	type McpTaskState,
	type McpTaskStatus,
	type McpTool,
	type McpToolCallResult,
	type McpToolList,
	type ModelKeyListV1,
	type ModelKeysV1,
	type MountedUiSlotV1,
	type MountResourceSubscribeOptions,
	type MountResourceSubscription,
	type MountTransport,
	type MountTransportV3,
	type MountTransportV4,
	type OverlayAnchors,
	type PagehideSaveStoreV1,
	type PersonaV1,
	type ProjectAccessV1,
	type ProjectSummaryResult,
	type ProjectSummaryRow,
	type ProjectSummaryV1,
	type ProjectV1,
	type ResourceLinkV1,
	type ResourceLinkV2,
	type RunCallSummaryV1,
	type RunKindV1,
	type RunOwnerViewV1,
	type RunStateV1,
	type RunSummaryV1,
	type RunV1,
	type RunViewerViewV1,
	type ScopeChangeV2,
	type ScopeV1,
	type ShellInfo,
	type ShellInfoV7,
	type ShellInfoV8,
	type StageEditorSaveInputV1,
	type SurfaceOptions,
	type SurfacePort,
	type ViewBroker,
	type WorkerViewBroker,
	type WorkspaceAppV1,
	type WorkspaceV1,
} from './types.js';
