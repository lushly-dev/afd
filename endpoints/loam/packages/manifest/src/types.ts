/**
 * @fileoverview The readers' result types and every code a refusal or warning can carry (phase 1
 * specification, 2.5).
 */

import type {
	DeploymentV1,
	DeploymentV2,
	DeploymentV3,
	DeploymentV4,
	DeploymentV5,
	ManifestV1,
	ManifestV2,
	ManifestV3,
	ManifestV4,
	ManifestV5,
	ManifestV6,
	PackManifestV1,
	ProjectionV1,
	ProjectionV2,
	ProjectionV3,
	ProjectionV4,
	ProjectionV5,
} from './_generated/types.js';
import type { IdentityV1 } from './read-boot.js';

export type {
	DeploymentV1,
	DeploymentV2,
	DeploymentV3,
	DeploymentV4,
	DeploymentV5,
	ManifestV1,
	ManifestV2,
	ManifestV3,
	ManifestV4,
	ManifestV5,
	ManifestV6,
	PackManifestV1,
	ProjectionV1,
	ProjectionV2,
	ProjectionV3,
	ProjectionV4,
	ProjectionV5,
};

/** One entry of `[packs.<id>]` in a version 5 deployment file (phase 5 specification, 9.6). */
export type PackEntryV1 = NonNullable<DeploymentV5['packs']>[string];

/** One lightweight pack index row in a version 5 projection (phase 5 specification, 9.6). */
export type ProjectionPackV5 = NonNullable<ProjectionV5['packs']>[number];

/** One skill inside a stage-B `PackManifestV1` (phase 5 specification, 9.6). */
export type PackSkillV1 = PackManifestV1['skills'][number];

/** One prompt command parameter inside a stage-B `PackManifestV1` (phase 5 specification, 9.6). */
export type PackCommandParameterV1 = NonNullable<
	PackManifestV1['commands'][number]['parameters']
>[number];

/** One palette prompt command inside a stage-B `PackManifestV1` (phase 5 specification, 9.6). */
export type PackCommandV1 = PackManifestV1['commands'][number];

/** One pinned tool identity `{ tool, instance, app }` on a pack specialist (phase 5 specification, 9.6, T42). */
export type PackPinnedToolV1 = PackManifestV1['specialists'][number]['tools'][number];

/** One specialist inside a stage-B `PackManifestV1` (phase 5 specification, 9.6). */
export type PackSpecialistV1 = PackManifestV1['specialists'][number];

/** Strictly 4-field sanitized candidate connector from `.mcp.json` (phase 5 specification, 9.6, T42). */
export type CandidateConnectorV1 = PackManifestV1['candidateConnectors'][number];

/** Detailed agent pack shape returned by `pack-get` (phase 5 specification, 9.6). */
export interface PackDetailV1 {
	id: string;
	title: string;
	version: string;
	description: string;
	bundleSha256: string;
	enabled: boolean;
	scopeLevels: Array<'workspace' | 'project'>;
	projects?: string[];
	skills: Array<{ id: string; title: string; description: string }>;
	commands: Array<{
		id: string;
		qualifiedId: string;
		title: string;
		description: string;
		parameters?: PackCommandParameterV1[];
	}>;
	specialists: Array<{
		id: string;
		qualifiedId: string;
		title: string;
		description: string;
		tools: string[];
		budget: Required<SpecialistBudgetV1>;
		hasInputSchema: boolean;
	}>;
	candidateConnectors: CandidateConnectorV1[];
}

/** Which host serves a deployment (phase 6 specification, 3.3): a file before version 4 reads as `static`. */
export type HostKindV1 = 'static' | 'hosted' | 'desktop';

/** One entry of a projection. Version 2's entry is version 1's with its boot record. */
export type ProjectionAppV1 = ProjectionV1['apps'][number];

/** One entry of a version 2 projection (phase 2 specification, 2.2). */
export type ProjectionAppV2 = ProjectionV2['apps'][number];

/**
 * One entry of a version 4 projection: a mounted entry's `labels` and `approvals`, and a command's `expose.apps` and
 * `preview` (phase 5, 5.1, 7.2 and 7.5).
 */
export type ProjectionAppV4 = ProjectionV4['apps'][number];

/** What an entry's boot record says, for display only. */
export type ProjectionBootV2 = NonNullable<ProjectionAppV2['boot']>;

/** A projection entry of a mounted instance. */
export type ProjectionMountedV1 = ProjectionAppV1 & { prefix: string; transport: 'http' | 'stdio' };

/** A specialist declared under `[[agents]]` in a version 4 manifest (phase 5 specification, 9.5). */
export type SpecialistManifestV1 = NonNullable<ManifestV5['agents']>[number];

/** Per-delegation budget ceiling for a manifest specialist (phase 5 specification, 9.5). */
export type SpecialistBudgetV1 = NonNullable<SpecialistManifestV1['budget']>;

/** Default per-delegation budget for a manifest specialist (phase 5 specification, 9.5). */
export const SPECIALIST_BUDGET_DEFAULTS_V1: Readonly<Required<SpecialistBudgetV1>> = Object.freeze({
	calls: 100,
	rounds: 40,
	inputTokens: 2_000_000,
	outputTokens: 65_536,
	seconds: 1_200,
});

/** A code a manifest's refusal or warning can carry. */
export type ManifestRefusalCode =
	| 'BINDING_MODEL_UNAVAILABLE'
	| 'DOCUMENT_COMMAND_INVALID'
	| 'DOCUMENT_SCOPE_INVALID'
	| 'DOCUMENT_TEMPLATE_INVALID'
	| 'DOCUMENT_TYPE_ID_INVALID'
	| 'MANIFEST_ACCOUNT_LEVEL'
	| 'MANIFEST_ACCOUNT_LIMIT'
	| 'MANIFEST_ACCOUNT_MOUNTED'
	| 'MANIFEST_ACCOUNT_SURFACE_UNKNOWN'
	| 'MANIFEST_AFD_CONTRACT'
	| 'MANIFEST_AGENTS_MOUNTED_FORBIDDEN'
	| 'MANIFEST_APPROVAL_UNAVAILABLE'
	| 'MANIFEST_BUDGET_INVALID'
	| 'MANIFEST_BUDGET_UNAVAILABLE'
	| 'MANIFEST_COMMAND_NEEDS_INPUT'
	| 'MANIFEST_COMMAND_UNKNOWN'
	| 'MANIFEST_COMPOSITION_INCOMPLETE'
	| 'MANIFEST_COMPOSITION_UNAVAILABLE'
	| 'MANIFEST_COMPOSITION_UNKNOWN'
	| 'MANIFEST_CONFIG_SCHEMA_INVALID'
	| 'MANIFEST_CONFIRM_UNAVAILABLE'
	| 'MANIFEST_CONTEXT_UNDECLARED'
	| 'MANIFEST_DOCUMENT_BINDING'
	| 'MANIFEST_DOMAIN_INVALID'
	| 'MANIFEST_DUPLICATE'
	| 'MANIFEST_EFFECT_REFUSED'
	| 'MANIFEST_ELEMENT_INVALID'
	// Phase 4 specification, 12.1 (step 9): experiments and their gates.
	| 'MANIFEST_EXPERIMENT_DATE'
	| 'MANIFEST_EXPERIMENT_UNKNOWN'
	| 'MANIFEST_EXPERIMENTS_LIMIT'
	| 'MANIFEST_FILE_MISSING'
	| 'MANIFEST_ID_RESERVED'
	| 'MANIFEST_INPUT_SCHEMA_INVALID'
	| 'MANIFEST_INVALID'
	| 'MANIFEST_KEY_REFUSED'
	| 'MANIFEST_KIT_KEY_REFUSED'
	| 'MANIFEST_KIT_SCHEMA_REFUSED'
	| 'MANIFEST_KIND_UNKNOWN'
	| 'MANIFEST_LAYOUT_INVALID'
	| 'MANIFEST_MENU_LIMIT'
	| 'MANIFEST_MENU_NOT_INSTANCE'
	| 'MANIFEST_MENU_TYPE_UNKNOWN'
	| 'MANIFEST_MOUNT_PREFIX'
	| 'MANIFEST_NAME_DOMAIN'
	| 'MANIFEST_NOT_PACKED'
	| 'MANIFEST_PATH_ESCAPE'
	| 'MANIFEST_REQUIRES_UNKNOWN'
	| 'MANIFEST_RESERVED_KEY'
	| 'MANIFEST_RESOURCE_KEY_INVALID'
	| 'MANIFEST_RESOURCE_UNKNOWN'
	| 'MANIFEST_ROUTE_READER_INVALID'
	| 'MANIFEST_SECTION_KIND'
	| 'MANIFEST_SETTING_DEFAULT'
	| 'MANIFEST_SETTING_SCHEMA'
	| 'MANIFEST_SETTING_SECRET'
	| 'MANIFEST_SETTINGS_LIMIT'
	| 'MANIFEST_SETTINGS_MOUNTED'
	| 'MANIFEST_SKILL_NAME'
	| 'SKILL_NAME_RESERVED'
	| 'MANIFEST_SPECIALIST_TOOL_INVALID'
	| 'MANIFEST_SUMMARY_INVALID'
	| 'MANIFEST_SURFACE_KIND'
	| 'MANIFEST_SURFACE_UNAVAILABLE'
	| 'MANIFEST_TEXT_INVALID'
	| 'MANIFEST_TITLE_RESERVED'
	| 'MANIFEST_TOOL_META_INVALID'
	| 'MANIFEST_UNKNOWN_KEY'
	| 'MANIFEST_UNKNOWN_SURFACE'
	| 'MANIFEST_VERSION_UNSUPPORTED'
	| 'GRANT_NOT_APPLICABLE'
	| 'GRANT_REQUIRED'
	| 'GRANT_UNAVAILABLE'
	| 'GRANT_UNKNOWN'
	| 'KEYBINDING_RESERVED'
	// Phase 4 specification, 12.1 (step 7): a sequence's first chord without Mod, and a `when` outside 8.1's terms.
	| 'MANIFEST_KEYBINDING_KEYS'
	| 'MANIFEST_KEYBINDING_WHEN'
	| 'VIEW_CSP_IGNORED';

/** A code a deployment file's or a projection's refusal can carry. */
export type DeploymentRefusalCode =
	| 'COPILOT_PROVIDER_HOST'
	| 'DEPLOYMENT_AUDIENCE_REQUIRED'
	| 'DEPLOYMENT_BASE_PATH_INVALID'
	| 'DEPLOYMENT_COPILOT_INVALID'
	| 'DEPLOYMENT_CREDENTIAL_CONFLICT'
	| 'DEPLOYMENT_DESKTOP_PROVIDER'
	| 'DEPLOYMENT_EXPOSE_UNAVAILABLE'
	| 'DEPLOYMENT_INSTANCE_MISMATCH'
	| 'DEPLOYMENT_IDENTITY_INVALID'
	| 'DEPLOYMENT_INSTANCE_RESERVED'
	| 'DEPLOYMENT_TITLE_RESERVED'
	| 'DEPLOYMENT_INVALID'
	| 'DEPLOYMENT_KEYS_UNAVAILABLE'
	| 'DEPLOYMENT_PREVIEW_INVALID'
	| 'DEPLOYMENT_PREVIEW_REQUIRED'
	| 'DEPLOYMENT_PROJECT_INVALID'
	| 'DEPLOYMENT_PROVIDER_NEEDS_HOST'
	| 'DEPLOYMENT_STDIO_TEAM'
	| 'DEPLOYMENT_TASKS_UNAVAILABLE'
	| 'DEPLOYMENT_CALLER_IDENTITY_UNAVAILABLE'
	| 'DEPLOYMENT_TEAM_NEEDS_HTTP'
	| 'DEPLOYMENT_TRANSPORT_KEYS'
	| 'DEPLOYMENT_URL_INVALID'
	| 'DEPLOYMENT_VERSION_UNSUPPORTED'
	| 'DEPLOYMENT_WORKSPACE_INVALID'
	| 'PACK_INVALID';

/** One refusal or warning. It names the key and gives a suggestion (P5). */
export interface Refusal<Code extends string> {
	code: Code;
	/** The key as an author reads it: 'ui.surfaces.tray', 'commands[0].expose.pallete'. */
	key: string;
	message: string;
	suggestion: string;
}

export type ManifestRefusal = Refusal<ManifestRefusalCode>;
export type DeploymentRefusal = Refusal<DeploymentRefusalCode>;

export type ManifestRead =
	| { ok: true; manifest: ManifestV6; warnings: ManifestRefusal[] }
	| { ok: false; refusals: ManifestRefusal[]; warnings: ManifestRefusal[] };

/** A deployment's workspace (phase 2 specification, 4.2). */
export interface DeploymentWorkspaceV2 {
	id: string;
	name: string;
}

export type DeploymentRead =
	| {
			ok: true;
			deployment: DeploymentV1 | DeploymentV2 | DeploymentV3 | DeploymentV4 | DeploymentV5;
			/** The file's, or `personal` for a version 1 file or one that names none. */
			workspace: DeploymentWorkspaceV2;
			/** Version 3's `[identity]` with its defaults, or `local` (phase 3 specification, 2.2). */
			identity: IdentityV1;
			/** `site.base_path`, or `/`. */
			basePath: string;
			/** Version 4's `[host] kind`, or `static` (phase 6 specification, 3.3). */
			host: HostKindV1;
			warnings: DeploymentRefusal[];
	  }
	| { ok: false; refusals: DeploymentRefusal[]; warnings: DeploymentRefusal[] };

export type ProjectionRead =
	| { ok: true; projection: ProjectionV5; warnings: DeploymentRefusal[] }
	| { ok: false; refusals: DeploymentRefusal[]; warnings: DeploymentRefusal[] };
