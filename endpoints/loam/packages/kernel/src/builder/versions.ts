/**
 * @fileoverview Step 8's commands (phase 7 specification, 5.1, 5.2, section 10's milestone A and section 12; D218):
 * `app-publish`, which makes an immutable version of a checked revision and installs it for its owner as a worker app;
 * `app-version-list`; `app-version-restore`, which makes a version's files the draft's; and `app-usage-get`, the
 * caller's own calls of an app's commands, per command and surface, read from the journal. Also the installed copies the
 * apps runtime loads at boot (`ScopeRuntime.installed`), and the taint of what an installed copy answers (3.7).
 *
 * In the builder's chunk, beside step 4's commands.
 */

import type {
	CommandContext,
	CommandResult,
	JournalEntry,
	JournalSink,
} from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { ManifestV6 } from '@lushly-dev/loam-manifest';
import { type DataAdapter, runBatch } from '@lushly-dev/local-db';
import { regex as zRegex } from 'zod/mini';
import type { AppsRuntime, ArtifactInstallSpecV1 } from '../apps-runtime.js';
import type { LoamKernelErrorCode } from '../errors.js';
import { type KernelLimits, LIMIT_DEFAULTS, measureJson } from '../limits.js';
import { type AccessActorV1, personOf } from '../scope/access.js';
import { NOTIFICATION_TABLE, type StoredConfirmation } from '../scope/phase4-records.js';
import type { ScopeV1 } from '../scope/records.js';
import { SHELL_COMMAND_NAMES } from '../shell-command-names.js';
import type { TeamVersionV1 } from '../trust-records.js';
import type { ArtifactKit } from './artifacts.js';
import type { PreviewFactsV1 } from './preview.js';
import {
	type AppVersionV1,
	ARTIFACT_ID_PATTERN,
	ARTIFACT_INSTALL_TABLE,
	ARTIFACT_LIMITS,
	ARTIFACT_TABLE,
	ARTIFACT_VERSION_TABLE,
	type ArtifactInstallV1,
	type ArtifactTeamCopyV1,
	artifactVersionRecordId,
	installId,
	installKey,
	runsInProjects,
	type StoredAppArtifactV1,
	type StoredAppVersionV1,
	shownToAgent,
	TEAM_COPY_TABLE,
	teamVersionKey,
} from './records.js';
import { sha256TextDigest } from './redact.js';
import { artifactScope, createArtifactStore } from './store.js';

/** A version as a read shows it (section 6, amended by step 8): without its files and bundles, which restore and export read. */
export type AppVersionShownV1 = Omit<AppVersionV1, 'files' | 'bundles'>;

/** One row of `app-usage-get` (section 12). */
export interface AppUsageRowV1 {
	command: string;
	surface: AppUsageSurfaceV1;
	calls: number;
	failures: number;
}

export type AppUsageSurfaceV1 = 'palette' | 'copilot' | 'mcp' | 'apps' | 'console' | 'view';

/** Section 12's surfaces in the order rows of one command are listed. */
const SURFACES: readonly AppUsageSurfaceV1[] = [
	'palette',
	'copilot',
	'mcp',
	'apps',
	'console',
	'view',
];

/** The registry a journal entry's interface names, as `app-usage-get` reports it when no `surface` was set (section 12). */
const SURFACE_OF_INTERFACE: Readonly<Record<string, AppUsageSurfaceV1>> = Object.freeze({
	palette: 'palette',
	agent: 'copilot',
	mcp: 'mcp',
	apps: 'apps',
});

/** The check's warning that a version runs elsewhere than the one it replaces (D266), and a publish's refusal of it. */
const LEVELS_CHANGED = 'APP_LEVELS_CHANGED';

/** The changelog's bounds (5.1). */
const CHANGELOG_MAX = 2_000;

/**
 * The shell's reads whose result can carry an installed copy's words (3.7's second bullet): its catalog entries, by
 * instance, command name or title, and what it set for the shell to show, its selection, notices and overlays.
 */
const RELAY_READS: ReadonlySet<string> = new Set([
	'app-command-list',
	'app-instance-list',
	'app-instance-refresh',
	'app-get',
	'app-list',
	'palette-search',
	// Phase 7's 13.1: a kit type's id and title are its author's, and each listed type names its instance.
	'document-type-list',
	'app-selection-get',
	'notification-list',
	'overlay-list',
]);

/**
 * Phase 5's identifier rule, as `app-check` holds an artifact's names to it (3.7; `check.ts`'s `ARTIFACT_IDENTIFIER`,
 * repeated here so the builder's chunk does not load the check's).
 */
const IDENTIFIER = /^[A-Za-z0-9_.-]{1,64}$/;
/** Keywords holding a map of subschemas by name; a name that breaks the identifier rule is dropped. */
const SCHEMA_MAPS: ReadonlySet<string> = new Set([
	'properties',
	'$defs',
	'definitions',
	'dependentSchemas',
]);
/** Keywords holding one subschema, or a boolean. */
const SCHEMA_ONE: ReadonlySet<string> = new Set([
	'items',
	'additionalProperties',
	'additionalItems',
	'unevaluatedProperties',
	'unevaluatedItems',
	'propertyNames',
	'contains',
	'not',
	'if',
	'then',
	'else',
]);
/** Keywords holding a list of subschemas. */
const SCHEMA_LIST: ReadonlySet<string> = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
/** Keywords holding a number (or, for the two exclusive bounds of draft 4, a boolean). */
const SCHEMA_NUMBERS: ReadonlySet<string> = new Set([
	'minimum',
	'maximum',
	'exclusiveMinimum',
	'exclusiveMaximum',
	'multipleOf',
	'minLength',
	'maxLength',
	'minItems',
	'maxItems',
	'minProperties',
	'maxProperties',
	'minContains',
	'maxContains',
]);
const SCHEMA_TYPES: ReadonlySet<string> = new Set([
	'string',
	'number',
	'integer',
	'boolean',
	'object',
	'array',
	'null',
]);
const SCHEMA_FORMATS: ReadonlySet<string> = new Set([
	'date-time',
	'date',
	'time',
	'duration',
	'email',
	'uri',
	'uri-reference',
	'uuid',
	'hostname',
	'ipv4',
	'ipv6',
	'regex',
]);
const SCHEMA_REF = /^#\/(\$defs|definitions)\/[A-Za-z0-9_.-]{1,64}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** A value of `enum` or `const` that carries no prose: a number, a boolean, null, or a string of the identifier rule. */
const plainValue = (value: unknown): boolean =>
	value === null ||
	typeof value === 'number' ||
	typeof value === 'boolean' ||
	(typeof value === 'string' && IDENTIFIER.test(value));

/**
 * A schema with only its structural keywords (3.7), at any depth: an allow-list, so an annotation, a `default`, a
 * `pattern`, an unknown or `x-` keyword, or a string outside the identifier rule never reaches a copilot. It is only
 * what a copilot reads: the manifest's own schema still validates each call (`ArtifactInstallSpecV1.describe`).
 */
export function structuralSchema(schema: unknown): unknown {
	if (typeof schema === 'boolean') return schema;
	if (!isObject(schema)) return {};
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (SCHEMA_MAPS.has(key)) {
			if (isObject(value))
				out[key] = Object.fromEntries(
					Object.entries(value)
						.filter(([name]) => IDENTIFIER.test(name))
						.map(([name, sub]) => [name, structuralSchema(sub)])
				);
		} else if (SCHEMA_ONE.has(key)) {
			out[key] = Array.isArray(value) ? value.map(structuralSchema) : structuralSchema(value);
		} else if (SCHEMA_LIST.has(key)) {
			if (Array.isArray(value)) out[key] = value.map(structuralSchema);
		} else if (SCHEMA_NUMBERS.has(key)) {
			if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
		} else if (key === 'uniqueItems') {
			if (typeof value === 'boolean') out[key] = value;
		} else if (key === 'type') {
			const types = Array.isArray(value) ? value : [value];
			if (types.length > 0 && types.every((type) => SCHEMA_TYPES.has(type as string)))
				out[key] = value;
		} else if (key === 'required') {
			if (Array.isArray(value))
				out[key] = value.filter((name) => typeof name === 'string' && IDENTIFIER.test(name));
		} else if (key === 'enum') {
			if (Array.isArray(value)) out[key] = value.filter(plainValue);
		} else if (key === 'const') {
			if (plainValue(value)) out[key] = value;
		} else if (key === 'format') {
			if (SCHEMA_FORMATS.has(value as string)) out[key] = value;
		} else if (key === '$ref') {
			if (typeof value === 'string' && SCHEMA_REF.test(value)) out[key] = value;
		}
	}
	return out;
}

/**
 * The manifest an installed copy loads with (3.7: "its commands carry no prose to a copilot"): each command described
 * by the shell's line. Its title stays, which people read, and its input schema, which validates the call; a copilot
 * reads that schema's structural keywords alone (`structuralSchema`, given to the runtime as `describe`).
 */
export function installedManifest(manifest: unknown, instance: string): ManifestV6 {
	const read = manifest as ManifestV6;
	// An artifact may not declare `ui.surfaces` (3.7's allow-list), so its view, the one resource it may have, is its
	// main surface: an installed app opens on the view its preview showed, not the console (phase 8's Trial B).
	const view = read.ui?.resources?.[0]?.uri;
	return {
		...read,
		...(view !== undefined && read.ui?.surfaces === undefined
			? { ui: { ...read.ui, surfaces: { main: { resource: view } } } }
			: {}),
		commands: (read.commands ?? []).map((command) => ({
			...command,
			description: `A command of ${instance}, an app built in this workspace`,
		})),
	};
}

/**
 * What a person is told when a version runs in projects and the one it replaces does not, or the other way (D266):
 * undefined while its levels stay, as they do in every update whose maker does not change them. It says only what holds
 * for every app, one that ran in projects before too. At most 92 characters: the install's question, with the longest
 * instance id, is held to 200 (`prompt-settle`).
 */
export function levelNote(before: unknown, after: unknown): string | undefined {
	const now = runsInProjects(after);
	return runsInProjects(before) === now ? undefined : LEVEL_NOTES[now ? 'on' : 'off'];
}
const LEVEL_NOTES = {
	on: 'This version runs in projects too. To see what it kept outside them, open it outside one.',
	off: 'This version does not run in projects. What it kept in them is not deleted.',
} as const;

/**
 * An artifact's commands as a copilot is shown them (3.7), which 13.3 grades: each the agent is shown, by its name, the
 * shell's line and its input schema's structural keywords alone, never the author's description or title.
 */
export function artifactAffordanceTools(
	manifest: unknown,
	instance: string
): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
	const commands = isObject(manifest) && Array.isArray(manifest.commands) ? manifest.commands : [];
	return (
		installedManifest({ ...(manifest as object), commands }, instance)
			.commands?.filter((command) => typeof command?.name === 'string' && shownToAgent(command))
			.map((command) => {
				const schema = structuralSchema((command as { input_schema?: unknown }).input_schema);
				return {
					name: command.name,
					description: command.description ?? '',
					inputSchema: isObject(schema) ? schema : { type: 'object' },
				};
			}) ?? []
	);
}

/**
 * A version's digest (5.1): `sha256-` and the base64 SHA-256 of the canonical file map (paths sorted), both bundles and
 * the remote entry's version, as one JSON array, so a change to any of them is a new digest.
 */
export function versionDigest(
	files: Readonly<Record<string, string>>,
	bundles: { view?: string; handlers?: string },
	remote: string | undefined
): string {
	const canonical = JSON.stringify([
		Object.keys(files)
			.sort()
			.map((path) => [path, files[path]]),
		bundles.view ?? null,
		bundles.handlers ?? null,
		remote ?? null,
	]);
	return sha256TextDigest(canonical).digest;
}

export const shownVersion = ({
	id: _id,
	workspace: _workspace,
	remote: _remote,
	files: _files,
	bundles: _bundles,
	offered: _offered,
	...version
}: StoredAppVersionV1): AppVersionShownV1 => structuredClone(version);

export interface VersionCommandDeps {
	store: DataAdapter;
	workspace: string;
	kit: ArtifactKit;
	apps(): AppsRuntime;
	limits?: KernelLimits | undefined;
	/** The kernel's journal, which `app-usage-get` reads; without one it counts nothing. */
	journal?: Pick<JournalSink, 'read'> | undefined;
	/** The person the shell is for, whose installs load at boot. */
	person(): string | undefined;
	serial<T>(work: () => Promise<T>): Promise<T>;
	findArtifact(id: string): Promise<StoredAppArtifactV1 | undefined>;
	/** The artifact's row when the caller may see it (an owner's, or a workspace owner's on the hosted lane). */
	visible(
		id: string | undefined,
		context: CommandContext
	): Promise<{ row: StoredAppArtifactV1; person: string } | { refusal: CommandResult<never> }>;
	/** The artifact's row when the caller owns it. */
	owned(
		id: string | undefined,
		context: CommandContext
	): Promise<{ row: StoredAppArtifactV1; person: string } | { refusal: CommandResult<never> }>;
	/** A restore ends the running preview (3.7). */
	endPreview(artifact: string): void;
	/** Step 11's copy of the artifact's team versions (10.1), which the version list and the drop read. */
	teamCopy?(artifact: string): Promise<TeamVersionV1[]>;
	/** Step 13's stop of an install (10.5, 10.6): why it loads stopped, or undefined while it runs. */
	stopOf?(
		row: ArtifactInstallV1,
		instance: string,
		local?: StoredAppVersionV1
	): Promise<CommandResult<never> | undefined>;
}

const READ_EXPOSE = Object.freeze({ palette: true, agent: true, mcp: true, cli: true });
const WRITE_EXPOSE = Object.freeze({ palette: true, agent: true, mcp: false, cli: false });

export function createVersionCommands(deps: VersionCommandDeps) {
	const { store, workspace, kit } = deps;
	const { z } = kit;
	const fail = (
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		details?: Record<string, unknown>
	): CommandResult<never> =>
		kit.kernelFailure(code, message, suggestion, details ? { details } : {});

	/** By installed command name, its artifact, for the taint of its answers (3.7); and by instance. */
	const installedCommands = new Map<string, string>();
	const installedInstances = new Map<string, string>();
	/** Deleted artifacts' instances by artifact, kept for {@link taintOf} while this shell runs (step 9's review). */
	const departedInstances = new Map<string, string>();

	const listVersions = async (artifact: string): Promise<StoredAppVersionV1[]> =>
		(await store.list<StoredAppVersionV1>(ARTIFACT_VERSION_TABLE)).data
			.filter((row) => row.workspace === workspace && row.artifact === artifact)
			.sort((a, b) => a.version - b.version);

	/**
	 * {@link levelNote} of `manifest` beside the version `person` has installed, self or team, which a publish or an
	 * install replaces. With none installed, beside the newest version when `newest` asks for it, else undefined.
	 */
	const levelNoteOf = async (
		artifact: string,
		person: string,
		manifest: unknown,
		newest = false
	): Promise<string | undefined> => {
		const row = await store.get<ArtifactInstallV1>(
			ARTIFACT_INSTALL_TABLE,
			installId(workspace, artifact, person)
		);
		const installed =
			row &&
			(row.audience === 'team'
				? await store.get<ArtifactTeamCopyV1>(
						TEAM_COPY_TABLE,
						teamVersionKey(workspace, artifact, row.version)
					)
				: await store.get<StoredAppVersionV1>(
						ARTIFACT_VERSION_TABLE,
						artifactVersionRecordId(artifact, row.version)
					));
		const before = installed ?? (newest ? (await listVersions(artifact)).at(-1) : undefined);
		return before && levelNote(before.manifest, manifest);
	};

	/**
	 * What the apps runtime loads for `person`'s install of `version` (section 10, 3.7): a self version, or a team install's
	 * copy (10.7), which runs only while `mine`, the row that installed it, is still the person's: not another version's,
	 * and not the same version's installed again (D266).
	 */
	const specOf = (
		version: Pick<StoredAppVersionV1, 'artifact' | 'version' | 'manifest' | 'bundles'>,
		instance: string,
		person: string,
		mine: ArtifactInstallV1
	): ArtifactInstallSpecV1 => {
		const storeOf = (
			who: string,
			scope: () => ScopeV1 | undefined,
			now: () => number,
			stopped?: () => Promise<CommandResult<never> | undefined>
		) =>
			createArtifactStore({
				adapter: store,
				workspace,
				artifact: version.artifact,
				person: who,
				copy: 'installed',
				// Each project's keys are its own, and the workspace's are where they were (D266).
				scope: () => artifactScope(version.manifest, scope() ?? { workspace }),
				now,
				limits: deps.limits,
				stopped,
			});
		// The one place that says whether what was made of this install may still be used (D266), by the store, which another
		// window may have changed (section 10): asked before each of its commands, at each call, store operation and event of
		// its port, and by a page that still shows a replaced one. Its own version's revocation first, whatever is installed
		// now (10.6), then whether its install stands, then its stop.
		const standing = async (): Promise<CommandResult<never> | undefined> => {
			const install = await store.get<ArtifactInstallV1>(
				ARTIFACT_INSTALL_TABLE,
				installId(workspace, version.artifact, person)
			);
			const stopped = await deps.stopOf?.(mine, instance);
			const revoked = stopped?.error?.code === 'APP_VERSION_REVOKED' ? stopped : undefined;
			// Removed: it leaves main, as it does where it was removed. A replaced one's view stays (5.5).
			if (!install) {
				const gone =
					revoked ??
					fail(
						'APP_VERSION_NOT_FOUND',
						`'${instance}' was removed`,
						'To use it again, install or publish it again'
					);
				deps.apps().stopArtifact?.(instance, version.artifact, gone, false);
				return gone;
			}
			if (installKey(install) !== installKey(mine))
				return (
					revoked ??
					fail(
						'APP_VERSION_NOT_FOUND',
						`'${instance}' was installed again in another window, so what this one shows of it is no longer in use`,
						'Reload the shell, which loads what is installed'
					)
				);
			if (stopped) deps.apps().stopArtifact?.(instance, version.artifact, stopped, false);
			return stopped;
		};
		const spec: ArtifactInstallSpecV1 = {
			artifact: version.artifact,
			instance,
			version: version.version,
			manifest: installedManifest(version.manifest, instance),
			bundles: { ...version.bundles },
			describe: structuralSchema,
			// The call's person's namespace (3.7): two people never share one, whoever installed it.
			storeFor: (context) =>
				storeOf(
					kit.personOf(context),
					() => (context as { scope?: ScopeV1 }).scope,
					() => kit.callNow(context)
				),
			store: (active, stopped) => storeOf(person, active, () => Date.now(), stopped),
			// Section 10: the owner alone runs a self version, and only while its install stands, which another window's
			// delete or later version may have changed.
			async admit(context) {
				if (kit.personOf(context) !== person)
					return fail(
						'APP_NOT_OWNER',
						`'${instance}' is installed for another person, who alone runs it`,
						'Build and publish your own app from the builder'
					);
				return standing();
			},
			stopNow: standing,
			loaded: () => remember(spec),
		};
		return spec;
	};

	function unload(artifact: string): void {
		for (const [instance, held] of installedInstances)
			if (held === artifact) {
				deps.apps().uninstallArtifact?.(instance);
				installedInstances.delete(instance);
				// What it wrote outlives it, a notice among them: a read naming its instance is still its (3.7).
				departedInstances.set(held, instance);
			}
		for (const [name, held] of installedCommands)
			if (held === artifact) installedCommands.delete(name);
	}

	const remember = (spec: ArtifactInstallSpecV1): void => {
		for (const [name, artifact] of installedCommands)
			if (artifact === spec.artifact) installedCommands.delete(name);
		for (const command of (spec.manifest as ManifestV6).commands ?? [])
			installedCommands.set(command.name, spec.artifact);
		installedInstances.set(spec.instance, spec.artifact);
	};

	/**
	 * The person's installed versions, as the apps runtime loads them at boot (section 10); each counts as installed once
	 * the runtime has loaded it. The person is read only once a row exists: before a session settles, reading it reads
	 * the clock.
	 */
	async function installedFor(
		personOf: () => string | undefined
	): Promise<ArtifactInstallSpecV1[]> {
		const all = (await store.list<ArtifactInstallV1>(ARTIFACT_INSTALL_TABLE)).data.filter(
			(row) => row.workspace === workspace
		);
		if (all.length === 0) return [];
		const person = personOf();
		if (person === undefined) return [];
		const rows = all.filter((row) => row.person === person);
		const specs: ArtifactInstallSpecV1[] = [];
		for (const row of rows) {
			// A stopped install loads stopped, its commands registered and refusing (10.6, 10.7's load).
			if (row.audience === 'team') {
				// A team install runs the copy its install fetched; without it there is nothing to load.
				const copy = await store.get<ArtifactTeamCopyV1>(
					TEAM_COPY_TABLE,
					teamVersionKey(workspace, row.artifact, row.version)
				);
				if (!copy) continue;
				const spec = specOf(copy, copy.instance, person, row);
				const stopped = await deps.stopOf?.(row, copy.instance);
				if (stopped) spec.stopped = stopped;
				specs.push(spec);
				continue;
			}
			const [artifact, version] = await Promise.all([
				deps.findArtifact(row.artifact),
				store.get<StoredAppVersionV1>(
					ARTIFACT_VERSION_TABLE,
					artifactVersionRecordId(row.artifact, row.version)
				),
			]);
			if (!artifact || !version || version.workspace !== workspace) continue;
			const spec = specOf(version, artifact.instance, person, row);
			const stopped = await deps.stopOf?.(row, artifact.instance, version);
			if (stopped) spec.stopped = stopped;
			specs.push(spec);
		}
		return specs;
	}

	const idSchema = z.string().check(zRegex(ARTIFACT_ID_PATTERN));
	const ID_JSON: JsonSchema = { type: 'string', pattern: ARTIFACT_ID_PATTERN.source };
	const objectSchema = (properties: Record<string, JsonSchema>, required?: string[]): JsonSchema =>
		({
			type: 'object',
			properties,
			...(required && required.length > 0 ? { required } : {}),
			additionalProperties: false,
		}) as JsonSchema;
	const REVISION_JSON = {
		type: 'integer',
		minimum: 1,
		maximum: Number.MAX_SAFE_INTEGER,
	} as JsonSchema;

	// ─── app-publish ────────────────────────────────────────────────────────────

	/**
	 * Whether the person was told, before this publish, that the version runs in other places than the one in use (D266):
	 * by the question an agent's was confirmed by, else as the caller says of what it showed them. Never read from the
	 * draft's check, which another window may have run again since. Which way it changes follows from the version.
	 */
	const toldOf = async (shown: boolean, context: CommandContext): Promise<boolean> => {
		const { confirmation } = context as { confirmation?: string };
		const asked =
			confirmation === undefined
				? undefined
				: await store.get<StoredConfirmation>(NOTIFICATION_TABLE, confirmation);
		if (!asked) return shown;
		return Object.values(LEVEL_NOTES).some((note) => asked.confirmation?.prompt.endsWith(note));
	};

	/**
	 * The refusal of a publish whose person was told another thing than would change now: the version they use changed
	 * since, or they were never told. The draft's check says it from here, for the page that reads it again.
	 */
	const levelsMoved = async (
		{ row, person }: { row: StoredAppArtifactV1; person: string },
		shown: boolean,
		context: CommandContext
	): Promise<CommandResult<never> | undefined> => {
		const { check } = row;
		const note = await levelNoteOf(row.id, person, check?.manifest, true);
		const changes = note !== undefined;
		if (!check || changes === (await toldOf(shown, context))) return undefined;
		const { levelWarning } = await import('./check.js');
		const warnings = check.warnings.filter((each) => each.code !== LEVELS_CHANGED);
		if (note !== undefined) warnings.push(levelWarning(note, row.files));
		const updated: StoredAppArtifactV1 = { ...row, check: { ...check, warnings } };
		const { summary } = await runBatch(store, [
			{ op: 'remove', table: ARTIFACT_TABLE, id: row.id },
			{
				op: 'put',
				table: ARTIFACT_TABLE,
				id: row.id,
				data: updated as unknown as Record<string, unknown>,
			},
		]);
		if (summary.failed > 0) throw new Error(`The store could not update the check of '${row.id}'`);
		return fail(
			LEVELS_CHANGED,
			`The version of '${row.instance}' in use is not the one you were told this one replaces, so nothing was published. ${note?.replace(/\.$/, '') ?? 'This version now runs in the same places as the one in use'}`,
			`If that is right, publish it again with levelsChanged: ${changes}`,
			{ levelsChanged: changes }
		);
	};

	// `levelsChanged`: whether the person was told that this version runs in other places than the one in use (5.5). An
	// agent leaves it out, since its person is told as they confirm.
	const publishInput = z.strictObject({
		artifact: z.optional(idSchema),
		revision: z.number().check(z.int(), z.minimum(1)),
		changelog: z.string().check(z.minLength(1), z.maxLength(CHANGELOG_MAX)),
		levelsChanged: z.optional(z.boolean()),
	});

	type PublishPlan =
		| { refusal: CommandResult<never> }
		| {
				row: StoredAppArtifactV1;
				person: string;
				changelog: string;
				versions: StoredAppVersionV1[];
				dropped?: StoredAppVersionV1;
		  };

	/**
	 * Section 6's order for `app-publish`: the artifact the caller owns; a stale `revision` before the check is read
	 * (`APP_REVISION_CONFLICT`); a revision with no passing check (`APP_CHECK_FAILED`); a changelog with no visible text;
	 * a shell that cannot install it (`APP_WORKER_UNAVAILABLE`) or a loaded app holding its id (`APP_INSTANCE_CONFLICT`);
	 * and 5.3's limit of 20 versions, the oldest that is not an approved team version dropped first.
	 */
	const validatePublish = async (
		input: { artifact?: string | undefined; revision: number; changelog: string },
		context: CommandContext
	): Promise<PublishPlan> => {
		const owned = await deps.owned(input.artifact, context);
		if ('refusal' in owned) return owned;
		const { row, person } = owned;
		if (row.revision !== input.revision)
			return {
				refusal: fail(
					'APP_REVISION_CONFLICT',
					`Revision ${input.revision} is not the draft's: it is at revision ${row.revision}`,
					'Read it with app-draft-read, run app-check on the current revision, and name that revision',
					{ revision: input.revision, currentRevision: row.revision }
				),
			};
		// A pass before step 8 recorded no remote entry's version, which the digest covers (5.1): check it again.
		if (
			row.draft !== 'checked' ||
			row.check?.ok !== true ||
			!row.bundles?.handlers ||
			row.remote === undefined
		)
			return {
				refusal: fail(
					'APP_CHECK_FAILED',
					`Revision ${row.revision} of '${row.instance}' has no passing check`,
					'Run app-check and fix its refusals, then publish the revision it passed'
				),
			};
		const changelog = input.changelog.trim();
		if (changelog.length === 0)
			return {
				refusal: fail(
					'VALIDATION_ERROR',
					'A changelog must contain visible characters',
					'Say what changed in 1 to 2,000 characters'
				),
			};
		// Every refusal its install would give, before anything is written (section 6).
		const apps = deps.apps();
		if (!apps.checkArtifactInstall)
			return {
				refusal: fail(
					'APP_WORKER_UNAVAILABLE',
					'This shell has not loaded its app runtime, so it cannot install a version',
					'Use a deployment that lists an app, or the desktop'
				),
			};
		const refused = apps.checkArtifactInstall({
			artifact: row.id,
			instance: row.instance,
			manifest: installedManifest(row.check.manifest, row.instance),
			bundles: row.bundles,
		});
		if (refused) return { refusal: refused };
		const versions = await listVersions(row.id);
		let dropped: StoredAppVersionV1 | undefined;
		if (versions.length >= ARTIFACT_LIMITS.maxVersions) {
			// A live approved team version is read from the copy (10.1): the author's own rows stay `self`.
			const live = new Set(
				((await deps.teamCopy?.(row.id)) ?? [])
					.filter((team) => team.approval.state === 'approved' && team.revoked === undefined)
					.map((team) => team.version)
			);
			dropped = versions.find((version) => !live.has(version.version));
			if (!dropped)
				return {
					refusal: fail(
						'APP_ARTIFACT_LIMIT',
						`All ${ARTIFACT_LIMITS.maxVersions} kept versions are approved team versions`,
						'An owner revokes one with app-revoke, so the oldest can be dropped',
						{ limit: 'versions', max: ARTIFACT_LIMITS.maxVersions }
					),
				};
		}
		return { row, person, changelog, versions, ...(dropped ? { dropped } : {}) };
	};

	const appPublish = kit.define<typeof publishInput, { version: AppVersionShownV1 }>({
		name: 'app-publish',
		title: 'Publish an app version to yourself',
		description:
			'Publish a checked revision as a new immutable version with a changelog, installed for you alone. Set levelsChanged when you were told that it runs in other places than the version in use',
		category: 'builder',
		mutation: true,
		undoable: false,
		executionTime: 'fast',
		expose: WRITE_EXPOSE,
		input: publishInput,
		jsonSchema: objectSchema(
			{
				artifact: ID_JSON,
				revision: REVISION_JSON,
				changelog: { type: 'string', minLength: 1, maxLength: CHANGELOG_MAX },
				levelsChanged: { type: 'boolean' },
			},
			['revision', 'changelog']
		),
		handler: (input, context) =>
			deps.serial(async () => {
				const plan = await validatePublish(input, context);
				if ('refusal' in plan) return plan.refusal;
				const moved = await levelsMoved(plan, input.levelsChanged === true, context);
				if (moved) return moved;
				const { row, person, changelog, versions, dropped } = plan;
				const bundles = { ...(row.bundles as { view?: string; handlers?: string }) };
				const number = (versions.at(-1)?.version ?? 0) + 1;
				const at = new Date(kit.callNow(context)).toISOString();
				const version: StoredAppVersionV1 = {
					id: artifactVersionRecordId(row.id, number),
					workspace,
					artifact: row.id,
					version: number,
					digest: versionDigest(row.files, bundles, row.remote),
					manifest: structuredClone(row.check?.manifest),
					files: { ...row.files },
					bundles,
					...(row.remote !== undefined ? { remote: row.remote } : {}),
					changelog,
					publishedBy: person,
					audience: 'self',
					approval: { state: 'none' },
					at,
				};
				const updated: StoredAppArtifactV1 = {
					...row,
					// 5.2: `self` on the first version, and again after `revoked`; a live team version keeps `team`.
					publication: row.publication === 'team' ? 'team' : 'self',
					versions: versions.length + 1 - (dropped ? 1 : 0),
					updatedAt: at,
				};
				const install: ArtifactInstallV1 = {
					id: installId(workspace, row.id, person),
					workspace,
					artifact: row.id,
					person,
					version: number,
					at,
					...(context.traceId !== undefined ? { installedBy: context.traceId } : {}),
				};
				const { summary } = await runBatch(store, [
					{ op: 'remove', table: ARTIFACT_TABLE, id: row.id },
					{
						op: 'put',
						table: ARTIFACT_TABLE,
						id: row.id,
						data: updated as unknown as Record<string, unknown>,
					},
					{
						op: 'put',
						table: ARTIFACT_VERSION_TABLE,
						id: version.id,
						data: version as unknown as Record<string, unknown>,
					},
					...(dropped
						? [{ op: 'remove' as const, table: ARTIFACT_VERSION_TABLE, id: dropped.id }]
						: []),
					{ op: 'remove', table: ARTIFACT_INSTALL_TABLE, id: install.id },
					{
						op: 'put',
						table: ARTIFACT_INSTALL_TABLE,
						id: install.id,
						data: install as unknown as Record<string, unknown>,
					},
				]);
				if (summary.failed > 0)
					throw new Error(`The store could not publish version ${number} of '${row.id}'`);
				// Installed for its owner by this command (section 10), in place of the version they ran before.
				const spec = specOf(version, row.instance, person, install);
				const installed = deps.apps().installArtifact?.(spec);
				if (!installed?.success)
					return fail(
						installed?.error?.code === undefined
							? 'APP_WORKER_UNAVAILABLE'
							: (installed.error.code as LoamKernelErrorCode),
						`Version ${number} was published, but could not be installed: ${installed?.error?.message ?? 'no app runtime'}`,
						installed?.error?.suggestion ?? 'Reload the shell, which installs it',
						{ version: number }
					);
				return kit.success({ version: shownVersion(version) });
			}),
	});

	// ─── app-version-list ───────────────────────────────────────────────────────

	const listInput = z.strictObject({ artifact: z.optional(idSchema) });

	const appVersionList = kit.define<typeof listInput, { versions: AppVersionShownV1[] }>({
		name: 'app-version-list',
		title: "List an app's versions",
		description:
			"An artifact's published versions, oldest first, with their changelogs and digests; content from the artifact",
		category: 'builder',
		mutation: false,
		executionTime: 'instant',
		expose: READ_EXPOSE,
		input: listInput,
		jsonSchema: objectSchema({ artifact: ID_JSON }),
		async handler(input, context) {
			const visible = await deps.visible(input.artifact, context);
			if ('refusal' in visible) return visible.refusal;
			// Each version with its team record's audience, approval and revocation where the copy holds one (10.1).
			const team = new Map(
				((await deps.teamCopy?.(visible.row.id)) ?? []).map((row) => [row.version, row])
			);
			return kit.success({
				versions: (await listVersions(visible.row.id)).map((version) => {
					const shown = shownVersion(version);
					const held = team.get(version.version);
					return held
						? {
								...shown,
								audience: held.audience,
								approval: structuredClone(held.approval),
								...(held.revoked ? { revoked: { ...held.revoked } } : {}),
							}
						: shown;
				}),
			});
		},
	});

	// ─── app-version-restore ────────────────────────────────────────────────────

	const restoreInput = z.strictObject({
		artifact: z.optional(idSchema),
		version: z.number().check(z.int(), z.minimum(1)),
	});

	const validateRestore = async (
		input: { artifact?: string | undefined; version: number },
		context: CommandContext
	): Promise<
		| { refusal: CommandResult<never> }
		| {
				row: StoredAppArtifactV1;
				version: StoredAppVersionV1;
				undoArgs: {
					artifact: string;
					expectedRevision: number;
					files: Record<string, string | null>;
				};
		  }
	> => {
		const owned = await deps.owned(input.artifact, context);
		if ('refusal' in owned) return owned;
		const version = await store.get<StoredAppVersionV1>(
			ARTIFACT_VERSION_TABLE,
			artifactVersionRecordId(owned.row.id, input.version)
		);
		if (!version || version.workspace !== workspace || version.artifact !== owned.row.id)
			return {
				refusal: fail(
					'APP_VERSION_NOT_FOUND',
					`'${owned.row.instance}' has no version ${input.version}`,
					'List versions with app-version-list'
				),
			};
		// Its undo writes back what the restore changes, and deletes what it adds (section 6). A restore whose undo would
		// not fit a call is refused before anything changes, so the draft's files are never lost without one.
		const row = owned.row;
		const files: Record<string, string | null> = {};
		for (const [path, text] of Object.entries(row.files))
			if (version.files[path] !== text) files[path] = text;
		for (const path of Object.keys(version.files))
			if (!Object.hasOwn(row.files, path)) files[path] = null;
		const undoArgs = { artifact: row.id, expectedRevision: row.revision + 1, files };
		const bound = deps.limits?.values().inputBytes ?? LIMIT_DEFAULTS.inputBytes;
		if (measureJson(undoArgs, bound).over)
			return {
				refusal: fail(
					'APP_INPUT_TOO_LARGE',
					`Restoring version ${version.version} would replace more of the draft than its undo can carry (${bound} bytes)`,
					'Publish the draft first with app-publish, so its files are kept as a version, or bring it closer to the version with app-draft-write, then restore',
					{ limit: 'inputBytes', max: bound }
				),
			};
		return { row, version, undoArgs };
	};

	const appVersionRestore = kit.define<typeof restoreInput, { revision: number }>({
		name: 'app-version-restore',
		title: "Restore an app's version to its draft",
		description:
			"Make a version's files the draft's, as a new revision to check again; undo restores the previous revision",
		category: 'builder',
		mutation: true,
		undoable: true,
		executionTime: 'instant',
		expose: WRITE_EXPOSE,
		input: restoreInput,
		jsonSchema: objectSchema(
			{
				artifact: ID_JSON,
				version: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
			},
			['version']
		),
		handler: (input, context) =>
			deps.serial(async () => {
				const checked = await validateRestore(input, context);
				if ('refusal' in checked) return checked.refusal;
				const { row, version, undoArgs } = checked;
				const revision = row.revision + 1;
				// A restore is a write (5.2): the draft returns to `editing`, its check and bundles gone.
				const { bundles: _bundles, remote: _remote, ...rest } = row;
				const updated: StoredAppArtifactV1 = {
					...rest,
					draft: 'editing',
					revision,
					files: { ...version.files },
					check: null,
					updatedAt: new Date(kit.callNow(context)).toISOString(),
				};
				const { summary } = await runBatch(store, [
					{ op: 'remove', table: ARTIFACT_TABLE, id: row.id },
					{
						op: 'put',
						table: ARTIFACT_TABLE,
						id: row.id,
						data: updated as unknown as Record<string, unknown>,
					},
				]);
				if (summary.failed > 0)
					throw new Error(`The store could not restore version ${version.version} of '${row.id}'`);
				// 3.7: a restore ends the running preview, as a write does.
				deps.endPreview(row.id);
				return kit.success({ revision }, { undoCommand: 'app-draft-write', undoArgs });
			}),
	});

	// ─── app-usage-get ──────────────────────────────────────────────────────────

	const usageInput = z.strictObject({
		instance: z.string().check(z.minLength(1), z.maxLength(64)),
		since: z.optional(z.string().check(z.maxLength(64))),
	});

	const sameScope = (a: unknown, b: ScopeV1): boolean =>
		isObject(a) && a.workspace === b.workspace && a.project === b.project;

	/**
	 * Whether the entry is the caller's own call: theirs as a person, or an agent's on their behalf, keyed as the kernel
	 * keys a call's person, `local` for a call with none (section 12).
	 */
	const ownCall = (entry: JournalEntry, person: string): boolean =>
		personOf({ actor: entry.actor as AccessActorV1 }) === person;

	/** The shell's commands, which a call journals with its target `instance` but no app owns (section 12). */
	const SHELL_COMMANDS: ReadonlySet<string> = new Set(SHELL_COMMAND_NAMES);

	const appUsageGet = kit.define<typeof usageInput, { since: string; rows: AppUsageRowV1[] }>({
		name: 'app-usage-get',
		title: "Get an app's usage",
		description:
			"Your own calls of an app's commands in this scope, per command and surface, with their failures",
		category: 'builder',
		mutation: false,
		executionTime: 'fast',
		expose: READ_EXPOSE,
		input: usageInput,
		jsonSchema: objectSchema(
			{
				instance: { type: 'string', minLength: 1, maxLength: 64 },
				since: { type: 'string', maxLength: 64 },
			},
			['instance']
		),
		async handler(input, context) {
			const app = deps
				.apps()
				.summaries()
				.find((each) => each.instance === input.instance);
			if (!app)
				return fail(
					'APP_INSTANCE_NOT_FOUND',
					`No app instance '${input.instance}' is visible to you`,
					'List apps with app-list'
				);
			const since = input.since === undefined ? undefined : Date.parse(input.since);
			if (since !== undefined && Number.isNaN(since))
				return fail(
					'VALIDATION_ERROR',
					`'${input.since}' is not a date`,
					'Pass since as an ISO 8601 time, such as 2026-12-01T00:00:00Z'
				);
			const person = kit.personOf(context);
			// D218: keyed by person and scope, so a private project's calls never show in another scope. A workspace-only
			// app's calls all run at the workspace (phase 2's 4.3), so they are counted from any of its projects.
			const asked = (context as { scope?: ScopeV1 }).scope ?? { workspace };
			const scope = app.scopeLevels.includes('project') ? asked : { workspace: asked.workspace };
			const entries = deps.journal ? await deps.journal.read() : [];
			const counts = new Map<string, AppUsageRowV1>();
			let first: string | undefined;
			for (const entry of entries) {
				const fields = entry.context ?? {};
				// A top-level call of one of its commands: a handler's nested call is the app's own, not the person's.
				if (
					fields.instance !== input.instance ||
					fields.parent !== undefined ||
					SHELL_COMMANDS.has(entry.command)
				)
					continue;
				if (!ownCall(entry, person) || !sameScope(fields.scope, scope)) continue;
				const at = Date.parse(entry.timestamp);
				if (since !== undefined && !(at >= since)) continue;
				const surface =
					fields.surface === 'console' || fields.surface === 'view'
						? fields.surface
						: SURFACE_OF_INTERFACE[entry.contextDigest.interface ?? ''];
				if (surface === undefined) continue;
				first ??= entry.timestamp;
				const key = `${entry.command}\u0000${surface}`;
				const row = counts.get(key) ?? { command: entry.command, surface, calls: 0, failures: 0 };
				row.calls += 1;
				if (entry.result?.success !== true) row.failures += 1;
				counts.set(key, row);
			}
			const rows = [...counts.values()].sort(
				(a, b) =>
					(a.command < b.command ? -1 : a.command > b.command ? 1 : 0) ||
					SURFACES.indexOf(a.surface) - SURFACES.indexOf(b.surface)
			);
			return kit.success({
				since: input.since ?? first ?? new Date(kit.callNow(context)).toISOString(),
				rows,
			});
		},
	});

	return {
		commands: [
			appPublish,
			appVersionList,
			appVersionRestore,
			appUsageGet,
		] as unknown as ZodCommandDefinition[],
		installedFor,
		levelNoteOf,
		/** Section 6's refusals before any question is asked of the person (the copilot's preflight). */
		async preflight(
			name: string,
			input: unknown,
			context: CommandContext
		): Promise<CommandResult<never> | undefined> {
			if (name === 'app-publish') {
				const parsed = publishInput.safeParse(input);
				if (!parsed.success) return undefined;
				const plan = await validatePublish(parsed.data, context);
				return 'refusal' in plan ? plan.refusal : undefined;
			}
			if (name === 'app-version-restore') {
				const parsed = restoreInput.safeParse(input);
				if (!parsed.success) return undefined;
				const checked = await validateRestore(parsed.data, context);
				return 'refusal' in checked ? checked.refusal : undefined;
			}
			return undefined;
		},
		/** What `app-publish`'s confirmation shows (section 6): the grants with their reasons, and the commands. */
		async confirmationFacts(
			name: string,
			input: unknown,
			context: CommandContext
		): Promise<(Pick<PreviewFactsV1, 'grants' | 'commands'> & { note?: string }) | undefined> {
			if (name !== 'app-publish') return undefined;
			const parsed = publishInput.safeParse(input);
			if (!parsed.success) return undefined;
			const plan = await validatePublish(parsed.data, context);
			if (!('row' in plan)) return undefined;
			const manifest = plan.row.check?.manifest as ManifestV6 | undefined;
			const note = await levelNoteOf(plan.row.id, kit.personOf(context), manifest, true);
			return (
				manifest && {
					...(note !== undefined ? { note } : {}),
					grants: (manifest.grants ?? []).map((grant) => ({
						name: grant.name,
						reason: grant.reason,
					})),
					commands: (manifest.commands ?? []).map((command) => ({
						name: command.name,
						...(command.title !== undefined ? { title: command.title } : {}),
					})),
				}
			);
		},
		/**
		 * The taint of step 8's results (3.7): a version's manifest and changelog are content from the artifact, and so is
		 * every answer of an installed copy's command, and a catalog read that names an installed copy's instance.
		 */
		taintOf(command: string, input: unknown, result: CommandResult): string[] {
			// Its own command's answer, a failure too: its handler may have written the error (3.7).
			const own = installedCommands.get(command);
			if (own !== undefined) return [`artifact:${own}`];
			if (!result.success) return [];
			if (command === 'app-publish' || command === 'app-version-list') {
				const id = (input as { artifact?: unknown } | null)?.artifact;
				const versions = (result.data as { versions?: Array<{ artifact?: unknown }> } | undefined)
					?.versions;
				const named =
					typeof id === 'string'
						? id
						: ((result.data as { version?: { artifact?: unknown } } | undefined)?.version
								?.artifact ?? versions?.[0]?.artifact);
				return typeof named === 'string' ? [`artifact:${named}`] : [];
			}
			if (RELAY_READS.has(command) && installedInstances.size + departedInstances.size > 0) {
				// Its instance anywhere in the result, any case: its own command names begin with it, and its title is the
				// author's. A read that names it more widely is tainted more widely, which is the safe side.
				const text = JSON.stringify(result.data ?? {}).toLowerCase();
				const asked = (input as { instance?: unknown } | null)?.instance;
				return [
					...[...departedInstances].map(([artifact, instance]) => [instance, artifact] as const),
					...installedInstances,
				]
					.filter(([instance]) => instance === asked || text.includes(instance))
					.map(([, artifact]) => `artifact:${artifact}`);
			}
			return [];
		},
		/** What the apps runtime loads for a person's install (step 12's `app-install`). */
		specFor: specOf,
		/** An installed copy's artifact by instance, so a preview of the same artifact runs beside it (7.2). */
		installedArtifactOf(instance: string): string | undefined {
			return installedInstances.get(instance);
		},
		/**
		 * Unload an artifact's installed copy: a deleted artifact's (3.7: another person's stays until they uninstall it),
		 * or one `app-uninstall` took away (10.7).
		 */
		uninstall: unload,
		unload,
	};
}

export type VersionCommands = ReturnType<typeof createVersionCommands>;
