/**
 * @fileoverview App artifact records, store tables, limits and starter files (phase 7 specification,
 * sections 3.7, 5.1 to 5.4; D193, D194, D212, D215, D219, D221). Pure types, constants and helpers
 * with no DOM or CLI dependency (D213).
 */

import { SHELL_DOMAINS_V3 } from '@lushly-dev/loam-manifest';
import type { AffordanceGradeV1, AffordanceReportV1 } from './affordance.js';

/** Workspace store table for draft app artifacts (5.4). */
export const ARTIFACT_TABLE = 'app_artifact';

/** Workspace store table for published artifact versions (5.4). */
export const ARTIFACT_VERSION_TABLE = 'app_artifact_version';

/**
 * Workspace store table for worker app store namespaces (3.7): keyed per `(artifact, person)` for
 * installed copies and `(artifact, person, preview)` for previews.
 */
export const ARTIFACT_STORE_TABLE = 'app_artifact_store';

/** The per-person record of the last preview a person confirmed, by artifact (3.7's baseline). */
export const ARTIFACT_BASELINE_TABLE = 'app_artifact_baseline';

export interface ArtifactBaselineV1 {
	id: string;
	workspace: string;
	artifact: string;
	person: string;
	grants: string[];
	commands: string[];
	digest: string;
	at: number;
}

/** The prompt file a draft ships (5.3, 13.3): a file of the draft, not a manifest key, whose `expect` values a rename rewrites. */
export const AFFORDANCE_FILE = 'tests/affordance.json';

export const baselineId = (workspace: string, artifact: string, person: string): string =>
	`${encodeURIComponent(workspace)}/${artifact}/${encodeURIComponent(person)}`;

/**
 * Whether the copilot is shown a manifest command (phase 1's 6.2, as `apps/definitions.ts` applies it): not when its
 * `expose.agent` is `false`, nor when its `tool_meta.ui.visibility` leaves out `model`. 13.3 grades only these.
 */
export function shownToAgent(command: unknown): boolean {
	if (typeof command !== 'object' || command === null) return false;
	const { expose, tool_meta: meta } = command as {
		expose?: { agent?: unknown };
		tool_meta?: unknown;
	};
	if (expose?.agent === false) return false;
	const ui = (meta as { ui?: { visibility?: unknown } } | undefined)?.ui;
	return !Array.isArray(ui?.visibility) || ui.visibility.includes('model');
}

/** Artifact id syntax (5.1): `art_` and 20 lowercase RFC 4648 base-32 characters, never reused. */
export const ARTIFACT_ID_PATTERN = /^art_[a-z2-7]{20}$/;

/** Instance / plugin id syntax (5.3, phase 1 `INSTANCE_ID_PATTERN`). */
export const ARTIFACT_INSTANCE_PATTERN = /^[a-z][a-z0-9]{0,31}$/;

/** Draft working-copy state (5.2). */
export type AppDraftStateV1 = 'editing' | 'checked';

/** Widest live publication state (5.2). */
export type AppPublicationStateV1 = 'none' | 'self' | 'team' | 'revoked';

/**
 * One check finding in {@link AppCheckReportV1} (section 9): `checkApp`'s by the manifest `key` it names, the
 * artifact's rules by the draft file `path` and `line` (section 16), with the manifest's `key` where there is one.
 */
export interface AppCheckFindingV1 {
	code: string;
	key?: string;
	path?: string;
	line?: number;
	message: string;
	suggestion?: string;
	/** `checkApp`'s stable tag, where it gives one. */
	reason?: string;
	/** `APP_AFFORDANCE_INVALID`'s rule and the prompt's index (13.3). */
	details?: { rule: string; prompt?: number };
}

/** The trust line `checkApp` reports (phase 1, section 11; D212's worker line for an artifact). */
export interface AppCheckTrustV1 {
	code: string;
	line: string;
	notices: Array<{ code: string; message: string }>;
}

/** Check report stored on an artifact revision (section 9): `AppCheckReport` plus built bundle sizes. */
export interface AppCheckReportV1 {
	ok: boolean;
	kind?: 'native' | 'view' | 'mounted';
	manifest?: unknown;
	refusals: AppCheckFindingV1[];
	warnings: AppCheckFindingV1[];
	exposure: Record<string, Record<string, boolean>>;
	trust?: AppCheckTrustV1;
	/** Each bundle's size in UTF-8 bytes. */
	bundles: { view?: number; handlers?: number };
	/** The grade of the draft's `tests/affordance.json` (13.3), when the draft ships one and its check passes. */
	affordance?: AffordanceReportV1;
}

/** A finding as `checkApp` (`@lushly-dev/loam-cli/check`) gives it. */
export interface AppCheckPortFindingV1 {
	code: string;
	key: string;
	message: string;
	suggestion: string;
	reason?: string;
}

/** What `validateCommandSurface` (`@lushly-dev/afd-testing/browser`) reads of a command. */
export interface AppCheckSurfaceCommandV1 {
	name: string;
	description: string;
	category?: string | undefined;
	jsonSchema: unknown;
	requires?: string[] | undefined;
	examples?: unknown[] | undefined;
	contexts?: string[] | undefined;
}

/** What it reports of one finding. */
export interface AppCheckSurfaceFindingV1 {
	rule: string;
	severity: 'error' | 'warning' | 'info';
	message: string;
	commands: string[];
	suggestion: string;
}

/**
 * The check a host injects (D213): `@lushly-dev/loam-cli/check`'s `checkApp` and `parseManifestToml`, and the surface
 * check from `@lushly-dev/afd-testing/browser`, so the kernel takes no package edge to the CLI.
 */
export interface AppCheckPortV1 {
	checkApp(
		files: Readonly<Record<string, string>>,
		options: { surface?: (commands: AppCheckSurfaceCommandV1[]) => AppCheckSurfaceFindingV1[] }
	): {
		ok: boolean;
		kind?: 'native' | 'view' | 'mounted';
		manifest?: unknown;
		refusals: AppCheckPortFindingV1[];
		warnings: AppCheckPortFindingV1[];
		exposure: Record<string, Record<string, boolean>>;
		trust?: AppCheckTrustV1;
	};
	parseManifestToml(source: string): Record<string, unknown>;
	surface?(commands: AppCheckSurfaceCommandV1[]): AppCheckSurfaceFindingV1[];
}

/** How a host gives the kernel its check: loaded when `app-check` first runs (D213). */
export type AppCheckPortSource = () => Promise<AppCheckPortV1>;

/** App artifact record (5.1). */
export interface AppArtifactV1 {
	/** `art_` and 20 base-32 characters; never reused. */
	id: string;
	/** Its app's instance id and plugin id (5.3). */
	instance: string;
	title: string;
	/** The person who created it. */
	owner: string;
	/** The working copy's state at `revision` (5.2). */
	draft: AppDraftStateV1;
	/** The widest live published version (5.2). */
	publication: AppPublicationStateV1;
	/** The draft's revision, +1 per write. */
	revision: number;
	/** The draft's files, path to UTF-8 text (5.3). */
	files: Record<string, string>;
	/** The latest check of `revision`, or null. */
	check: AppCheckReportV1 | null;
	/** How many versions exist. */
	versions: number;
	createdAt: string;
	updatedAt: string;
}

/** Artifact metadata returned by `app-artifact-get` (section 6): {@link AppArtifactV1} without `files`. */
export type AppArtifactMetadataV1 = Omit<AppArtifactV1, 'files'>;

/** Artifact summary row returned by `app-artifact-list` (section 6). */
export interface AppArtifactSummaryV1 {
	id: string;
	title: string;
	draft: AppDraftStateV1;
	publication: AppPublicationStateV1;
	owner: string;
	versions: number;
	updatedAt: string;
}

/** Published immutable version snapshot (5.1, 5.2, D208). */
export interface AppVersionV1 {
	artifact: string;
	/** 1, 2, 3 … */
	version: number;
	/** `sha256-` and the base64 digest of canonical files, both bundles and the SDK remote entry's version. */
	digest: string;
	/** The check report's `manifest`. */
	manifest: unknown;
	/** The draft's files at publication, immutable. */
	files: Record<string, string>;
	/** Built by `app-check` (5.3). */
	bundles: { view?: string; handlers?: string };
	/** 1 to 2,000 characters. */
	changelog: string;
	publishedBy: string;
	audience: 'self' | 'team';
	approval: {
		state: 'none' | 'pending' | 'approved' | 'declined' | 'withdrawn';
		by?: string;
		at?: string;
		reason?: string;
		selfApproved?: true;
	};
	revoked?: { by: string; at: string; reason: string };
	at: string;
}

/** Artifact row as persisted in {@link ARTIFACT_TABLE}, scoped to its workspace. */
export interface StoredAppArtifactV1 extends AppArtifactV1 {
	workspace: string;
	/**
	 * The bundles `app-check` linked at `revision` when it passed (section 9), which `app-publish` copies into a
	 * version; never shown by a read.
	 */
	bundles?: { view?: string; handlers?: string };
	/** The remote entry's version those bundles begin with (5.3), which `app-publish`'s digest covers. */
	remote?: string;
	/**
	 * The last grade of the draft's prompts (13.3), beside `check` and not in it, so a write that clears the check keeps
	 * it; `app-check` reuses it while its digest holds. Never shown by a read.
	 */
	affordance?: AffordanceGradeV1;
}

/** Version row as persisted in {@link ARTIFACT_VERSION_TABLE}, with a store key and workspace. */
export interface StoredAppVersionV1 extends AppVersionV1 {
	id: string;
	workspace: string;
	/** The remote entry's version its bundles begin with, which its digest covers (5.3). */
	remote?: string;
	/** Set by `app-publish-team` before it sends, and never cleared (10.1, 10.5): this browser tried to offer it. */
	offered?: true;
}

/**
 * The team's versions (10.1): on the server, the record (`<workspace>/<artifact>/<version>`), its files and bundles,
 * and the instance ids claimed (`<workspace>/<instance>`); in the browser, the copy `trust-record-settle` writes
 * (`<workspace>/<artifact>/<version>`).
 */
export const TEAM_VERSION_TABLE = 'app_team_version';
export const TEAM_FILES_TABLE = 'app_team_version_files';
export const TEAM_CLAIM_TABLE = 'app_team_claim';

/** 10.2's bounds on team versions, and D206's on what an offer sends. */
export const TEAM_LIMITS = Object.freeze({
	/** `pending` offers one person holds. */
	offers: 10,
	/** Team versions an artifact holds on the server, revoked ones counted. */
	teamVersions: 20,
	/** Team versions a workspace holds on the server. */
	workspaceTeamVersions: 100,
	/** A record's canonical JSON with every later field at its largest. */
	recordBytes: 4 * 1024,
	/** A reason's characters, and its canonical JSON's bytes. */
	reasonChars: 500,
	reasonBytes: 1024,
	/** A `by`'s UTF-8 bytes. */
	byBytes: 256,
	/** The transport body's canonical JSON (phase 6's `request_body_bytes`, its default). */
	bodyBytes: 1024 * 1024,
});

/** A team version's key: the copy's and the server's, `<workspace>/<artifact>/<version>`. */
export const teamVersionKey = (workspace: string, artifact: string, version: number): string =>
	`${encodeURIComponent(workspace)}/${artifact}/${version}`;

/**
 * Workspace store table of the versions installed for a person (section 10, milestone A: `app-publish` installs its
 * version for its owner): one row per artifact and person, naming the version that person runs.
 */
export const ARTIFACT_INSTALL_TABLE = 'app_artifact_install';

/** One person's install of one artifact's version (section 10). */
export interface ArtifactInstallV1 {
	id: string;
	workspace: string;
	artifact: string;
	person: string;
	version: number;
	at: string;
	/** The call that installed it: the same version installed again is another install (D266). A row made before has none. */
	installedBy?: string;
	/** Step 12 (10.1): `team` runs the browser's team copy of the version; absent is `self`, the author's own row. */
	audience?: 'self' | 'team';
}

/** One install of a version, told apart from every other of the same version (D266). */
export const installKey = (row: Pick<ArtifactInstallV1, 'at' | 'installedBy'>): string =>
	row.installedBy ?? row.at;

/**
 * A team install's fetched version (10.1, 10.7; step 12), key `<workspace>/<artifact>/<version>`: the files and bundles
 * `app-install` proved against the approved digest, and the manifest its fresh check parsed from those files.
 */
export const TEAM_COPY_TABLE = 'app_artifact_team_copy';

export interface ArtifactTeamCopyV1 {
	id: string;
	workspace: string;
	artifact: string;
	version: number;
	instance: string;
	files: Record<string, string>;
	bundles: { view?: string; handlers?: string };
	remote?: string;
	manifest: unknown;
	digest: string;
}

/**
 * The revocations this browser knows (10.1, 10.6), key `<workspace>/<artifact>/<version>`, only ever added to: by the
 * copy's settle, for each version its snapshot holds revoked, and by `app-revoke`'s answer. The final write of
 * `app-install`, the apps runtime's load and the settle's revocation read it.
 */
export const TEAM_REVOKED_TABLE = 'app_team_revoked';
/**
 * Revoked self versions this browser knows, keyed `<workspace>/<artifact>/<version>` (#4711): tiny rows with no files,
 * so the automations executor checks revocation without scanning `app_artifact_version`.
 */
export const SELF_REVOKED_TABLE = 'app_self_revoked';

/** A row of {@link TEAM_REVOKED_TABLE}. */
export interface TeamRevokedV1 {
	id: string;
	workspace: string;
	artifact: string;
	version: number;
	/** The revocation's `at`, `by` and `reason`, as the answer or snapshot that told this browser gave them. */
	at: string;
	by: string;
	reason: string;
}

/**
 * A refused snapshot's stop (10.5), key `<workspace>`: set when `trust-record-settle` refuses a snapshot for its size,
 * and removed only by a settle of a snapshot fetched after `refusedAt`. While it stands, every team install in this
 * browser, and every self install of a version this browser tried to offer, answers `APP_TEAM_STALE`.
 */
export const TEAM_STALE_TABLE = 'app_team_stale';

/** A row of {@link TEAM_STALE_TABLE}: `refusedAt` on the kernel's clock, in milliseconds. */
export interface TeamStaleV1 {
	id: string;
	workspace: string;
	person: string | null;
	refusedAt: number;
	/** Lifted by a snapshot fetched after it: kept, so the next refusal's stamp is later still. */
	lifted?: true;
}

/** Store key of a row in {@link ARTIFACT_INSTALL_TABLE}. */
export const installId = (workspace: string, artifact: string, person: string): string =>
	`${encodeURIComponent(workspace)}/${artifact}/${encodeURIComponent(person)}`;

/** One worker-app `store` grant row in {@link ARTIFACT_STORE_TABLE} (3.7). */
export interface ArtifactStoreRecordV1 {
	id: string;
	workspace: string;
	artifact: string;
	person: string;
	copy: 'installed' | 'preview';
	scopeKey: string;
	key: string;
	value: unknown;
	updatedAt: number;
}

/** Limits of 5.3 as amended by D215. */
export const ARTIFACT_LIMITS = Object.freeze({
	/** Maximum number of files in a draft (5.3). */
	maxFiles: 200,
	/** Maximum UTF-8 bytes of a single draft file (D215: 224 KiB, fitting inside `inputBytes`). */
	maxFileBytes: 224 * 1024,
	/** Maximum total UTF-8 bytes of all files in a draft (5.3: 2 MiB). */
	maxDraftBytes: 2 * 1024 * 1024,
	/** Maximum published versions kept per artifact (5.3). */
	maxVersions: 20,
	/** Maximum character length of a draft file path. */
	maxPathLength: 256,
	/** Maximum title length for `app-create` (section 6). */
	maxTitleLength: 80,
	/** Maximum description length for `app-create` (section 6). */
	maxDescriptionLength: 500,
} as const);

/**
 * The grants whose preview runs unasked once its commands and grants match the baseline, and the only ones a draft under
 * 3.7's exemption for the builder's own loop may hold (3.7).
 */
export const NARROW_GRANTS: ReadonlySet<string> = new Set(['store', 'clock', 'random']);

/**
 * Commands bound to a builder session's artifact (D219). The copilot's `builder.ts` keeps its own copy, which step 9's
 * dispatcher reads to fill an omitted `artifact` from the session and refuse another (`APP_NOT_BOUND`).
 */
export const BUILDER_BOUND_COMMANDS: readonly string[] = Object.freeze([
	'app-artifact-get',
	'app-draft-read',
	'app-draft-write',
	'app-check',
	'app-preview',
	'app-draft-log-list',
	'app-publish',
	'app-version-list',
	'app-version-restore',
	'app-export',
	'app-artifact-delete',
]);

/** Commands not bound to a single builder session artifact (D219). */
export const BUILDER_UNBOUND_COMMANDS: readonly string[] = Object.freeze([
	'app-create',
	'app-import',
	'app-import-chunk',
	'app-import-finish',
	'app-artifact-list',
	'app-kit-list',
	'app-usage-get',
]);

/** Store key for a version row in {@link ARTIFACT_VERSION_TABLE}. */
export const artifactVersionRecordId = (artifact: string, version: number): string =>
	`${artifact}/v${version}`;

/**
 * Store key for a row in {@link ARTIFACT_STORE_TABLE} (3.7): isolated by workspace, artifact id,
 * person, copy (`installed` vs `preview`), scope key and key.
 */
export const artifactStoreRecordId = (parts: {
	workspace: string;
	artifact: string;
	person: string;
	copy: 'installed' | 'preview';
	scopeKey: string;
	key: string;
}): string =>
	`${encodeURIComponent(parts.workspace)}/${parts.artifact}/${encodeURIComponent(parts.person)}/${parts.copy}/${encodeURIComponent(parts.scopeKey)}/${encodeURIComponent(parts.key)}`;

/**
 * Whether `id` is reserved by the shell or AFD (5.3, matching `isReservedPluginName` in
 * `manifest/src/read-plugin.ts:107` without importing the validator chunk).
 */
export function isReservedArtifactInstance(id: string): boolean {
	return (
		id === 'shell' || id === 'loam' || id === 'p' || id === 'afd' || SHELL_DOMAINS_V3.includes(id)
	);
}

/**
 * Derive an instance / plugin id from `title` within {@link ARTIFACT_INSTANCE_PATTERN}, skipping any
 * reserved name or name in `taken` by appending digits starting at 2 (5.3).
 */
export function deriveInstanceId(title: string, taken: ReadonlySet<string>): string {
	const cleaned = title.toLowerCase().replace(/[^a-z0-9]/g, '');
	const base = /^[a-z]/.test(cleaned) ? cleaned.slice(0, 32) : `app${cleaned}`.slice(0, 32);
	const available = (candidate: string) =>
		ARTIFACT_INSTANCE_PATTERN.test(candidate) &&
		!isReservedArtifactInstance(candidate) &&
		!taken.has(candidate);
	if (available(base)) return base;
	for (let suffix = 2; suffix < 1_000_000; suffix++) {
		const tail = String(suffix);
		const candidate = `${base.slice(0, 32 - tail.length)}${tail}`;
		if (available(candidate)) return candidate;
	}
	throw new Error(`Could not derive a free instance id for '${title}'`);
}

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/**
 * Generate a fresh artifact id (`art_` + 20 lowercase base-32 chars, 100 bits) from `nextRandom`
 * (which defaults to `Math.random`) so journal replay reproduces the exact id.
 */
export function generateArtifactId(nextRandom: () => number = Math.random): string {
	let out = 'art_';
	// 4 groups of 5 base-32 characters (25 bits each) keep each draw well within 53-bit float precision.
	for (let group = 0; group < 4; group++) {
		let bits = Math.floor(nextRandom() * 33_554_432) >>> 0;
		for (let i = 0; i < 5; i++) {
			out += BASE32_ALPHABET[bits & 31];
			bits >>>= 5;
		}
	}
	return out;
}

function hasForbiddenPathChar(path: string): boolean {
	for (let i = 0; i < path.length; i++) {
		const code = path.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
	}
	return false;
}

/**
 * Validate `title` or `description` for `app-create`: reject ASCII control characters (including
 * NUL and DEL U+007F, forbidden unescaped in TOML basic strings) and unpaired UTF-16 surrogates
 * (which `JSON.stringify` emits as `\uD8xx`, invalid in TOML). Returns a problem message or `undefined`.
 */
export function validateMetadataText(
	value: string,
	field: 'title' | 'description'
): string | undefined {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) {
			return `Artifact ${field} must not contain control characters`;
		}
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
			if (next < 0xdc00 || next > 0xdfff) {
				return `Artifact ${field} contains an unpaired surrogate`;
			}
			i++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return `Artifact ${field} contains an unpaired surrogate`;
		}
	}
	return undefined;
}
const PROTO_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Validate a draft file path (5.3): relative POSIX path, no control characters or backslashes, no
 * `.` or `..` segments, never under `dist/`, and at most {@link ARTIFACT_LIMITS.maxPathLength} chars.
 * Returns a problem message, or `undefined` when valid.
 */
export function validateDraftPath(path: string): string | undefined {
	if (path.length === 0 || path.length > ARTIFACT_LIMITS.maxPathLength) {
		return `Draft file path must be 1 to ${ARTIFACT_LIMITS.maxPathLength} characters`;
	}
	if (hasForbiddenPathChar(path)) {
		return `Draft file path '${path}' contains a backslash or control character`;
	}
	if (path.startsWith('/') || path.endsWith('/') || path.includes('//')) {
		return `Draft file path '${path}' must be a normalized relative path`;
	}
	if (PROTO_NAMES.has(path)) {
		return `Draft file path '${path}' is reserved`;
	}
	const segments = path.split('/');
	if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
		return `Draft file path '${path}' must not contain '.' or '..' segments`;
	}
	if (segments[0]?.toLowerCase() === 'dist') {
		return `Draft file path '${path}' is under 'dist/', which app-check builds and drafts never store`;
	}
	return undefined;
}

/**
 * D221: A stored artifact loads only as a worker app: `plugin.kind === "view"` with
 * `view.runtime === "worker"`, headless or not. Any other `kind` (such as `"native"` or `"mounted"`)
 * is refused even when `view.runtime === "worker"`.
 */
export function isWorkerAppManifest(manifest: unknown): boolean {
	if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) return false;
	const root = manifest as Record<string, unknown>;
	const plugin = root.plugin;
	const view = root.view;
	if (typeof plugin !== 'object' || plugin === null || Array.isArray(plugin)) return false;
	if (typeof view !== 'object' || view === null || Array.isArray(view)) return false;
	return (
		root.manifest_version === 5 &&
		(plugin as Record<string, unknown>).kind === 'view' &&
		(view as Record<string, unknown>).runtime === 'worker'
	);
}

/** Where a new app runs (D266): in each project, where its documents are made, and outside them. */
export const STARTER_SCOPE_LEVELS: ReadonlyArray<'workspace' | 'project'> = Object.freeze([
	'workspace',
	'project',
]);

/** Whether an artifact's manifest runs in projects. One made before D266 says nothing, and does not. */
export const runsInProjects = (manifest: unknown): boolean =>
	(
		manifest as { app?: { scope_levels?: readonly string[] } } | null | undefined
	)?.app?.scope_levels?.includes('project') === true;

/**
 * Starter version 5 manifest for `app-create` (5.3, D212): full v5 manifest with `plugin.description`
 * (required by the core schema) and only `ARTIFACT_MANIFEST_KEYS`.
 */
export function starterManifest(options: {
	instance: string;
	title: string;
	description: string;
	headless: boolean;
	/** Without `[app]`, as `app-create` wrote it before D266: a replay of such a call alone. */
	workspaceOnly?: boolean | undefined;
}): string {
	const lines = [
		'manifest_version = 5',
		'protocol = 1',
		'afd_contract = "1.0"',
		'',
		'[plugin]',
		`id = ${JSON.stringify(options.instance)}`,
		`title = ${JSON.stringify(options.title)}`,
		'version = "0.1.0"',
		`description = ${JSON.stringify(options.description)}`,
		'kind = "view"',
		`domains = [${JSON.stringify(options.instance)}]`,
		'',
		...(options.workspaceOnly
			? []
			: [
					'[app]',
					`scope_levels = [${STARTER_SCOPE_LEVELS.map((level) => JSON.stringify(level)).join(', ')}]`,
					'',
				]),
		'[view]',
		'runtime = "worker"',
		'handlers = "dist/handlers.js"',
	];
	if (!options.headless) {
		lines.push(
			'',
			'[[ui.resources]]',
			`uri = ${JSON.stringify(`ui://${options.instance}/main`)}`,
			'path = "dist/view.js"'
		);
	}
	return `${lines.join('\n')}\n`;
}

/** Starter files created by `app-create` (5.3). */
export function starterFiles(options: {
	instance: string;
	title: string;
	description?: string | undefined;
	headless: boolean;
	workspaceOnly?: boolean | undefined;
}): Record<string, string> {
	const description =
		options.description !== undefined && options.description.trim().length > 0
			? options.description.trim()
			: `${options.title} workspace app.`;
	const files: Record<string, string> = {
		'loam-app.toml': starterManifest({
			instance: options.instance,
			title: options.title,
			description,
			headless: options.headless,
			workspaceOnly: options.workspaceOnly,
		}),
		'src/handlers.js': [
			"import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';",
			'',
			'serveWorkerHandlers({});',
			'',
		].join('\n'),
		'README.md': `# ${options.title}\n\n${description}\n`,
	};
	if (!options.headless) {
		files['src/view.js'] = [
			"import { connectWorkerView, h } from '@lushly-dev/loam-sdk/remote';",
			'',
			'connectWorkerView((root) => {',
			`\troot.append(h('section', {}, h('h1', {}, ${JSON.stringify(options.title)})));`,
			'});',
			'',
		].join('\n');
	}
	return files;
}
