/**
 * @fileoverview `@lushly-dev/loam-manifest`: the catalogs and the types. The root imports no
 * validator, so the shell can read them before first paint; the readers are at `/validate`.
 */

export { AFD_CONTRACT } from './_generated/facts.js';
export {
	COMPOSITIONS_V1,
	type CompositionEntry,
	GRANT_CATALOG_V1,
	type GrantEntry,
	ICONS_V1,
	keybindingWhenProblem,
	NOTICES_V1,
	SERVED_GRANTS_V2,
	SHELL_DOMAINS_V1,
	SHELL_DOMAINS_V2,
	SHELL_DOMAINS_V3,
	SHELL_RESERVED_CHORDS_V1,
	SURFACE_CATALOG_V1,
	type SurfaceEntry,
} from './catalogs.js';
// Phase 7's kit document types (its 13.1, D229): a declared type is a kit type or a native or view one.
export type {
	ConnectedDocumentType,
	KitDocumentType,
	NativeDocumentType,
} from './document-rules.js';
// Phase 4's experiments (its 5.1, 5.3): the declaration, the gated surfaces and every gate a manifest declares.
export {
	type ExperimentStageV1,
	type ExperimentV1,
	GATED_SURFACES_V1,
	gatesOf,
	isExperimentDate,
	MANIFEST_EXPERIMENTS_MAX,
} from './experiments.js';
export { inRail, typeHolders } from './in-rail.js';
export { LAYOUT_DEFAULTS_V0, type LayoutDefaultsV0 } from './layout-defaults.js';
export { mountToolKey } from './naming.js';
export { mountedKeyOf, nativeEntryProblem } from './narrowing.js';
export { needsInputShape } from './needs-input.js';
export { type CommandFactsV1, notPlainRead, notPlainWrite } from './plain-read.js';
// Stage A's reader, in first paint: it holds no validator (phase 2 specification, 2.2).
export {
	type BootAppV2,
	type BootProjectionV2,
	type BootRefusalV2,
	type CopilotProjectionProviderV1,
	type CopilotProjectionV1,
	copilotOf,
	type IdentityMethodV1,
	type IdentityV1,
	readBoot,
} from './read-boot.js';
export {
	FORBIDDEN_SPECIALIST_DOMAINS,
	findReservedInputFields,
	isForbiddenSpecialistTool,
	isReservedInstanceId,
	isReservedPackId,
	PACK_ID_PATTERN,
	PACK_LIMITS_V1,
	PACK_SEMVER_PATTERN,
	type PackManifestRead,
	type PackRefusal,
	readPackManifest,
} from './read-pack.js';
// Phase 4's settings (its 3.1): the types, and the check of a value the kernel's `late-settings` chunk shares.
export {
	checkSettingValue,
	keyLevels,
	MANIFEST_SETTINGS_MAX,
	SETTING_LEVELS_V1,
	SETTING_SECTION_MAX_BYTES,
	type SettingKeyV1,
	type SettingLevelV1,
	type SettingSchemaV1,
	type SettingSectionV1,
} from './settings.js';
export { saysShellName } from './shell-name.js';
export { TRUST_LINES_V1 } from './trust-lines.js';
export {
	type CandidateConnectorV1,
	type DeploymentRead,
	type DeploymentRefusal,
	type DeploymentRefusalCode,
	type DeploymentV1,
	type DeploymentV2,
	type DeploymentV3,
	type DeploymentV4,
	type DeploymentV5,
	type DeploymentWorkspaceV2,
	type HostKindV1,
	type ManifestRead,
	type ManifestRefusal,
	type ManifestRefusalCode,
	type ManifestV1,
	type ManifestV2,
	type ManifestV3,
	type ManifestV4,
	type ManifestV5,
	type ManifestV6,
	type PackCommandParameterV1,
	type PackCommandV1,
	type PackDetailV1,
	type PackEntryV1,
	type PackManifestV1,
	type PackPinnedToolV1,
	type PackSkillV1,
	type PackSpecialistV1,
	type ProjectionAppV1,
	type ProjectionAppV2,
	type ProjectionAppV4,
	type ProjectionBootV2,
	type ProjectionMountedV1,
	type ProjectionPackV5,
	type ProjectionRead,
	type ProjectionV1,
	type ProjectionV2,
	type ProjectionV3,
	type ProjectionV4,
	type ProjectionV5,
	type Refusal,
	SPECIALIST_BUDGET_DEFAULTS_V1,
	type SpecialistBudgetV1,
	type SpecialistManifestV1,
} from './types.js';
