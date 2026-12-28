/**
 * @fileoverview Step 12's install (phase 7 specification, 10.7; D211, D224, D227): `app-install` of an own self version on
 * every lane, or of a team version on the hosted lane, and `app-uninstall`. An install resolves its version, proves the
 * files and bundles against the digest, runs the fresh check on the files and takes the id rules, all before the person
 * is asked; the grant review is phase 4's slot confirmation (`installAsk`, read by the confirmations gate), built from
 * what was verified; and its final write reads the state again under a lock the copy's settle shares.
 *
 * In the builder's chunk, beside step 8's versions and step 11's team commands.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { ManifestV6 } from '@lushly-dev/loam-manifest';
import { type DataAdapter, runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import { regex as zRegex } from 'zod/mini';
import type { AppsRuntime } from '../apps-runtime.js';
import type { LoamKernelErrorCode } from '../errors.js';
import type { TeamVersionV1 } from '../trust-records.js';
import type { ArtifactKit } from './artifacts.js';
import { DEFAULT_KIT_ELEMENTS, type KitAllowListSource } from './kit-list.js';
import {
	type AppCheckPortSource,
	ARTIFACT_ID_PATTERN,
	ARTIFACT_INSTALL_TABLE,
	ARTIFACT_STORE_TABLE,
	ARTIFACT_VERSION_TABLE,
	type ArtifactInstallV1,
	type ArtifactStoreRecordV1,
	type ArtifactTeamCopyV1,
	artifactVersionRecordId,
	installId,
	type StoredAppArtifactV1,
	type StoredAppVersionV1,
	TEAM_COPY_TABLE,
	TEAM_REVOKED_TABLE,
	teamVersionKey,
} from './records.js';
import { sha256TextDigest } from './redact.js';
import type { TeamTransportV1 } from './team.js';
import { installedManifest, type VersionCommands, versionDigest } from './versions.js';

/** What `app-install` installs, once every check before the grant review has passed (10.7). */
export interface InstallPlanV1 {
	audience: 'self' | 'team';
	person: string;
	artifact: string;
	instance: string;
	version: number;
	digest: string;
	/** The manifest the fresh check parsed from the verified files: never an answer's own (10.7's fourth step). */
	manifest: ManifestV6;
	files: Record<string, string>;
	bundles: { view?: string; handlers?: string };
	remote?: string;
	/** What the review said of a change of its levels (D266), which the final write holds it to. */
	told?: string | undefined;
}

/**
 * The grant review (10.7) as the confirmations gate asks it: a short prompt, and the verified facts as the slot's preview
 * (phase 5's 7.2 shape), whose grant reasons are the author's words, so labelled as content. An uninstall's ask has none.
 */
export interface InstallAskV1 {
	prompt: string;
	instance: string;
	title: string;
	danger: boolean;
	preview?: {
		command: 'app-install';
		digest: string;
		labels: 'per-part';
		data: {
			version: number;
			audience: 'self' | 'team';
			digest: string;
			commands: string[];
			grants: Record<string, string>;
		};
	};
}

export interface InstallCommandDeps {
	store: DataAdapter;
	workspace: string;
	kit: ArtifactKit;
	apps(): AppsRuntime;
	appCheck?: AppCheckPortSource | undefined;
	kitAllowList?: KitAllowListSource | undefined;
	/** The hosted wiring when this kernel routes to the server now (10.1's lane); undefined elsewhere. */
	hosted(): TeamTransportV1 | undefined;
	/** The copy of team versions the store holds of this workspace, whoever's (`team.ts`'s `stored`). */
	teamRows(): Promise<TeamVersionV1[]>;
	listArtifacts(): Promise<StoredAppArtifactV1[]>;
	versions: Pick<VersionCommands, 'levelNoteOf' | 'specFor' | 'unload'>;
	/** The person the shell is for, whom the final write reads again (10.7). */
	person(): string | undefined;
	replaying(): boolean;
	/** A replay's recorded answer for this call (`testing.ts`'s `recordedResult`): the version an own install resolved. */
	recordedResult?(traceId: string | undefined): CommandResult | undefined;
	/** `artifacts.ts`'s `serial`: the final write holds it, so no artifact is created or renamed under its id meanwhile. */
	serial<T>(work: () => Promise<T>): Promise<T>;
	/** This builder's mark of a team install's entry, which its redaction keeps lossy (10.3's replay). */
	markTeamInstall(traceId: string): void;
	/** Step 13 (10.5): whether a refused snapshot's stop stands, which the final write reads. */
	stale?(): Promise<boolean>;
	checkUnavailable(cause?: unknown): CommandResult<never>;
}

/** One queue per store, as `artifacts.ts`'s `serial`, for the final write and the copy's settle (10.7). */
const lockQueues = new WeakMap<object, Promise<unknown>>();

export function createInstallCommands(deps: InstallCommandDeps) {
	const { store, workspace, kit } = deps;
	const { z } = kit;
	const fail = (
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		details?: Record<string, unknown>
	): CommandResult<never> =>
		kit.kernelFailure(code, message, suggestion, details ? { details } : {});
	type Resolved = { plan: InstallPlanV1 } | { refusal: CommandResult<never> };
	const refuse = (
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		details?: Record<string, unknown>
	): Resolved => ({ refusal: fail(code, message, suggestion, details) });

	/**
	 * `loam-team-installs:<workspace>` (10.7): every `app-install`'s final write and `trust-record-settle`'s write take it
	 * in turn, a queue per store and then Web Locks across tabs, skipped during a replay.
	 */
	const lockName = `loam-team-installs:${workspace}`;
	function teamLock<T>(work: () => Promise<T>): Promise<T> {
		const run = (lockQueues.get(store) ?? Promise.resolve()).then(() => {
			const locks = (
				globalThis as {
					navigator?: {
						locks?: { request<R>(name: string, callback: () => Promise<R>): Promise<R> };
					};
				}
			).navigator?.locks;
			return locks && !deps.replaying() ? locks.request(lockName, work) : work();
		});
		lockQueues.set(
			store,
			run.catch(() => undefined)
		);
		return run;
	}

	const revokedHere = async (artifact: string, version: number): Promise<boolean> =>
		Boolean(await store.get(TEAM_REVOKED_TABLE, teamVersionKey(workspace, artifact, version)));
	const sorted = (names: readonly string[]): string => JSON.stringify([...names].sort());

	/** The fresh check of 10.7's third step on `files`: the manifest it parsed, or the refusal. */
	async function freshCheck(
		files: Record<string, string>
	): Promise<{ manifest: ManifestV6 } | { refusal: CommandResult<never> }> {
		if (!deps.appCheck) return { refusal: deps.checkUnavailable() };
		let loaded: [Awaited<ReturnType<AppCheckPortSource>>, typeof import('./check.js')];
		try {
			loaded = await Promise.all([deps.appCheck(), import('./check.js')]);
		} catch (cause) {
			return { refusal: deps.checkUnavailable(cause) };
		}
		const [port, { checkArtifact }] = loaded;
		const { report } = checkArtifact(files, port, {
			kit: (deps.kitAllowList ?? (() => DEFAULT_KIT_ELEMENTS))(),
		});
		if (!report.ok || typeof report.manifest !== 'object' || report.manifest === null)
			return refuse(
				'APP_INSTALL_CHECK_FAILED',
				'This version no longer passes app-check, so it was not installed',
				'Ask its author to fix it and publish a new version',
				{ reason: 'check', refusals: report.refusals.map((finding) => finding.code) }
			) as { refusal: CommandResult<never> };
		return { manifest: report.manifest as ManifestV6 };
	}

	/** 10.7's fifth step: the apps runtime's refusals, which a team install extends by the person's own artifacts. */
	function idRefusal(
		plan: Omit<InstallPlanV1, 'person'>,
		artifacts: readonly StoredAppArtifactV1[],
		person: string
	): CommandResult<never> | undefined {
		const apps = deps.apps();
		if (!apps.checkArtifactInstall)
			return fail(
				'APP_WORKER_UNAVAILABLE',
				'This shell has not loaded its app runtime, so it cannot install a version',
				'Use a deployment that lists an app, or the desktop'
			);
		if (
			plan.audience === 'team' &&
			artifacts.some(
				(row) => row.owner === person && row.id !== plan.artifact && row.instance === plan.instance
			)
		)
			return fail(
				'APP_INSTANCE_CONFLICT',
				`One of your own apps is named '${plan.instance}'`,
				'Rename your own app: export it and import it again with app-import, which renames it'
			);
		return apps.checkArtifactInstall({
			artifact: plan.artifact,
			instance: plan.instance,
			manifest: installedManifest(plan.manifest, plan.instance),
			bundles: plan.bundles,
		});
	}

	/** An own self version (10.7's first bullet): the newest not revoked, unless `version` names one. */
	async function resolveOwn(
		row: StoredAppArtifactV1,
		named: number | undefined,
		person: string,
		artifacts: readonly StoredAppArtifactV1[]
	): Promise<Resolved> {
		const copy = (await deps.teamRows()).filter((team) => team.artifact === row.id);
		const versions = (await store.list<StoredAppVersionV1>(ARTIFACT_VERSION_TABLE)).data
			.filter((each) => each.workspace === workspace && each.artifact === row.id)
			.sort((a, b) => b.version - a.version);
		const revoked = async (each: StoredAppVersionV1) =>
			each.revoked !== undefined ||
			copy.some((team) => team.version === each.version && team.revoked !== undefined) ||
			(await revokedHere(row.id, each.version));
		let version: StoredAppVersionV1 | undefined;
		if (named !== undefined) {
			version = versions.find((each) => each.version === named);
			if (version && (await revoked(version)))
				return refuse(
					'APP_VERSION_REVOKED',
					`Version ${named} of '${row.instance}' was revoked`,
					'Install another version with app-install, or publish a fixed one with app-publish'
				);
		} else
			for (const each of versions)
				if (!(await revoked(each))) {
					version = each;
					break;
				}
		if (!version)
			return refuse(
				'APP_VERSION_NOT_FOUND',
				named === undefined
					? `'${row.instance}' has no version to install`
					: `'${row.instance}' has no version ${named}`,
				'List its versions with app-version-list, or publish one with app-publish'
			);
		const bundles = { ...version.bundles };
		if (versionDigest(version.files, bundles, version.remote) !== version.digest)
			return refuse(
				'APP_INSTALL_CHECK_FAILED',
				`Version ${version.version} of '${row.instance}' does not match its digest`,
				'Publish the draft again with app-publish',
				{ reason: 'digest' }
			);
		const checked = await freshCheck(version.files);
		if ('refusal' in checked) return checked;
		const plan: InstallPlanV1 = {
			audience: 'self',
			person,
			artifact: row.id,
			instance: row.instance,
			version: version.version,
			digest: version.digest,
			manifest: checked.manifest,
			files: { ...version.files },
			bundles,
			...(version.remote !== undefined ? { remote: version.remote } : {}),
		};
		const held = idRefusal(plan, artifacts, person);
		return held ? { refusal: held } : { plan };
	}

	/** A team version (10.7's third bullet), proved against the copy's approved digest. */
	async function resolveTeam(
		trust: TeamTransportV1,
		artifact: string,
		named: number | undefined,
		person: string,
		artifacts: readonly StoredAppArtifactV1[],
		context: CommandContext
	): Promise<Resolved> {
		// The copy is the person's (6.3): another person's answers nothing of it.
		const copy = trust.ownCopy()
			? (await deps.teamRows())
					.filter((row) => row.artifact === artifact)
					.sort((a, b) => b.version - a.version)
			: [];
		const live = (row: TeamVersionV1) =>
			row.approval.state === 'approved' && row.revoked === undefined;
		let row: TeamVersionV1 | undefined;
		if (named !== undefined) {
			row = copy.find((each) => each.version === named);
			if (row && (row.revoked !== undefined || (await revokedHere(artifact, named))))
				return refuse(
					'APP_VERSION_REVOKED',
					`Version ${named} of '${row.instance}' was revoked`,
					"Install the newest approved version: list them with app-team-list's approved state"
				);
			if (row && !live(row)) row = undefined;
		} else
			for (const each of copy)
				if (live(each) && !(await revokedHere(artifact, each.version))) {
					row = each;
					break;
				}
		if (!row)
			return refuse(
				'APP_VERSION_NOT_FOUND',
				'No approved team version of that app is there to install',
				"List the team's apps with app-team-list"
			);
		// 1. Its files, read from the server for this person.
		const answer = await trust.send(
			'app-version-files',
			{ artifact, version: row.version },
			{ ...context, scope: { workspace } }
		);
		if (!answer.success) return { refusal: answer as CommandResult<never> };
		const read = answer.data as {
			files?: unknown;
			bundles?: unknown;
			remote?: unknown;
		};
		const files = read.files as Record<string, string>;
		const bundles = read.bundles as { view?: string; handlers?: string };
		const remote = typeof read.remote === 'string' ? read.remote : undefined;
		const textMap = (value: unknown, keys?: readonly string[]) =>
			typeof value === 'object' &&
			value !== null &&
			!Array.isArray(value) &&
			Object.entries(value).every(
				([key, text]) => typeof text === 'string' && (!keys || keys.includes(key))
			);
		// 2. The digest: what it answered must be what the owner approved, byte for byte (D224).
		if (
			!textMap(files) ||
			!textMap(bundles, ['view', 'handlers']) ||
			versionDigest(files, bundles, remote) !== row.digest
		)
			return refuse(
				'APP_INSTALL_CHECK_FAILED',
				`What the server sent for version ${row.version} of '${row.instance}' is not what was approved`,
				'Try again; if it persists, ask an owner to check the version',
				{ reason: 'digest' }
			);
		// 3. The fresh check, on the verified files (D49).
		const checked = await freshCheck(files);
		if ('refusal' in checked) return checked;
		// 4. Its manifest: the files', which must name the grants and commands the copy shows.
		const manifest = checked.manifest;
		if (
			manifest.plugin?.id !== row.instance ||
			sorted((manifest.grants ?? []).map((grant) => grant.name)) !== sorted(row.grants) ||
			sorted((manifest.commands ?? []).map((command) => command.name)) !== sorted(row.commands)
		)
			return refuse(
				'APP_INSTALL_CHECK_FAILED',
				`The files of version ${row.version} of '${row.instance}' name other grants or commands than its record`,
				'Ask an owner to check the version',
				{ reason: 'manifest' }
			);
		const plan: InstallPlanV1 = {
			audience: 'team',
			person,
			artifact,
			instance: row.instance,
			version: row.version,
			digest: row.digest,
			manifest,
			files: { ...files },
			bundles: { ...bundles },
			...(remote !== undefined ? { remote } : {}),
		};
		// 5. The id.
		const held = idRefusal(plan, artifacts, person);
		return held ? { refusal: held } : { plan };
	}

	/** Everything 10.7 checks before the grant review, in its order. */
	async function resolve(
		input: { artifact: string; version?: number | undefined },
		context: CommandContext
	): Promise<Resolved> {
		const person = kit.personOf(context);
		const artifacts = (await deps.listArtifacts()).filter((row) => row.workspace === workspace);
		const own = artifacts.find((row) => row.id === input.artifact && row.owner === person);
		// A replay installs the version the person reviewed, which its entry records, never a newer one (10.3's replay).
		// A refusal at the final write names it in its details.
		const entry = deps.replaying() ? deps.recordedResult?.(context.traceId) : undefined;
		const recorded =
			(entry?.data as { version?: unknown } | undefined)?.version ??
			(entry?.error?.details as { version?: unknown } | undefined)?.version;
		const named = input.version ?? (typeof recorded === 'number' ? recorded : undefined);
		if (own) return resolveOwn(own, named, person, artifacts);
		const trust = deps.hosted();
		if (!trust)
			return refuse(
				'APP_ARTIFACT_NOT_FOUND',
				'No app artifact with that id is visible to you',
				'List artifacts with app-artifact-list'
			);
		// A team install is never replayed (10.3): its entry is kept lossy, whatever it answers.
		if (context.traceId !== undefined) deps.markTeamInstall(context.traceId);
		return resolveTeam(trust, input.artifact, named, person, artifacts, context);
	}

	/** By call: what `installAsk` resolved, which the handler installs once the person confirmed it. */
	const resolvedFor = new WeakMap<object, Resolved>();

	/**
	 * 10.7's final write, under the artifacts' lock and then this one, so neither an artifact taking the id nor a settle
	 * runs between its reads and the load: the state read again, the id rules again, one batch, then the load.
	 */
	function install(
		plan: InstallPlanV1,
		context: CommandContext
	): Promise<CommandResult<{ instance: string; version: number; audience: 'self' | 'team' }>> {
		return deps.serial(() => teamLock(() => installLocked(plan, context)));
	}

	async function installLocked(
		plan: InstallPlanV1,
		context: CommandContext
	): Promise<CommandResult<{ instance: string; version: number; audience: 'self' | 'team' }>> {
		const team = plan.audience === 'team';
		if (deps.person() !== plan.person)
			return fail(
				'SESSION_CHANGED',
				'The person changed while this install waited, so it installed nothing',
				'Install it again as the person who should have it',
				{ version: plan.version }
			);
		const held = (await deps.teamRows()).find(
			(row) => row.artifact === plan.artifact && row.version === plan.version
		);
		const local = team
			? undefined
			: await store.get<StoredAppVersionV1>(
					ARTIFACT_VERSION_TABLE,
					artifactVersionRecordId(plan.artifact, plan.version)
				);
		if (
			held?.revoked !== undefined ||
			local?.revoked !== undefined ||
			(await revokedHere(plan.artifact, plan.version))
		)
			return fail(
				'APP_VERSION_REVOKED',
				`Version ${plan.version} of '${plan.instance}' was revoked, so it was not installed`,
				'Install the newest approved version with app-install',
				{ version: plan.version }
			);
		// A refused snapshot's stop (10.5): the copy may not show a revocation, so a team version, or a self version this
		// browser tried to offer, does not install until a later snapshot settles.
		if ((team || local?.offered) && (await deps.stale?.()))
			return fail(
				'APP_TEAM_STALE',
				"Loam could not refresh the team's apps, so it installed nothing",
				'Reload the page; if it persists, ask an operator',
				{ version: plan.version }
			);
		if (team ? held?.approval.state !== 'approved' : local?.workspace !== workspace)
			return fail(
				'APP_VERSION_NOT_FOUND',
				`Version ${plan.version} of '${plan.instance}' is no longer there to install`,
				team
					? "List the team's apps with app-team-list"
					: 'List its versions with app-version-list',
				{ version: plan.version }
			);
		// The id rules again: an artifact made or renamed while the review was open may hold the id now.
		const artifacts = (await deps.listArtifacts()).filter((each) => each.workspace === workspace);
		const taken = idRefusal(plan, artifacts, plan.person);
		if (taken) return taken;
		// What the person agreed to of its levels must be what changes now (D266): another window may have installed another
		// version while the review was open. The gate shows the review again.
		if ((await deps.versions.levelNoteOf(plan.artifact, plan.person, plan.manifest)) !== plan.told)
			return fail(
				'APP_LEVELS_CHANGED',
				`The version of '${plan.instance}' you use changed while its review was open, so nothing was installed`,
				'Install it again, and read where it runs before you confirm',
				{ version: plan.version }
			);
		const id = installId(workspace, plan.artifact, plan.person);
		const before = await store.get<ArtifactInstallV1>(ARTIFACT_INSTALL_TABLE, id);
		const row: ArtifactInstallV1 = {
			id,
			workspace,
			artifact: plan.artifact,
			person: plan.person,
			version: plan.version,
			at: new Date(kit.callNow(context)).toISOString(),
			...(context.traceId !== undefined ? { installedBy: context.traceId } : {}),
			audience: plan.audience,
		};
		const ops: TypedBatchOperation[] = [
			{ op: 'remove', table: ARTIFACT_INSTALL_TABLE, id },
			{
				op: 'put',
				table: ARTIFACT_INSTALL_TABLE,
				id,
				data: row as unknown as Record<string, unknown>,
			},
		];
		const copyKey = teamVersionKey(workspace, plan.artifact, plan.version);
		if (team) {
			const copy: ArtifactTeamCopyV1 = {
				id: copyKey,
				workspace,
				artifact: plan.artifact,
				version: plan.version,
				instance: plan.instance,
				files: plan.files,
				bundles: plan.bundles,
				...(plan.remote !== undefined ? { remote: plan.remote } : {}),
				manifest: plan.manifest,
				digest: plan.digest,
			};
			ops.push(
				{ op: 'remove', table: TEAM_COPY_TABLE, id: copyKey },
				{
					op: 'put',
					table: TEAM_COPY_TABLE,
					id: copyKey,
					data: copy as unknown as Record<string, unknown>,
				}
			);
		}
		// The team copy the replaced install ran goes when no other install in this browser names it.
		if (
			before?.audience === 'team' &&
			(!team || before.version !== plan.version) &&
			!(await namedElsewhere(before))
		)
			ops.push({
				op: 'remove',
				table: TEAM_COPY_TABLE,
				id: teamVersionKey(workspace, before.artifact, before.version),
			});
		const { summary } = await runBatch(store, ops);
		if (summary.failed > 0)
			throw new Error(`The store could not install version ${plan.version} of '${plan.artifact}'`);
		const spec = deps.versions.specFor(plan, plan.instance, plan.person, row);
		const loaded = deps.apps().installArtifact?.(spec);
		if (!loaded?.success)
			return fail(
				(loaded?.error?.code as LoamKernelErrorCode | undefined) ?? 'APP_WORKER_UNAVAILABLE',
				`Version ${plan.version} was installed, but could not be loaded: ${loaded?.error?.message ?? 'no app runtime'}`,
				loaded?.error?.suggestion ?? 'Reload the shell, which loads it',
				{ version: plan.version }
			);
		return kit.success({ instance: plan.instance, version: plan.version, audience: plan.audience });
	}

	/** Whether an install row other than `row` names its artifact's team copy of that version. */
	async function namedElsewhere(row: ArtifactInstallV1): Promise<boolean> {
		return (await store.list<ArtifactInstallV1>(ARTIFACT_INSTALL_TABLE)).data.some(
			(each) =>
				each.id !== row.id &&
				each.workspace === workspace &&
				each.audience === 'team' &&
				each.artifact === row.artifact &&
				each.version === row.version
		);
	}

	/** The person's install whose app is `instance`, if any. */
	async function installOf(
		person: string,
		instance: string
	): Promise<ArtifactInstallV1 | undefined> {
		const artifacts = await deps.listArtifacts();
		const rows = (await store.list<ArtifactInstallV1>(ARTIFACT_INSTALL_TABLE)).data.filter(
			(row) => row.workspace === workspace && row.person === person
		);
		let found: ArtifactInstallV1 | undefined;
		for (const each of rows) {
			const named =
				each.audience === 'team'
					? (
							await store.get<ArtifactTeamCopyV1>(
								TEAM_COPY_TABLE,
								teamVersionKey(workspace, each.artifact, each.version)
							)
						)?.instance
					: artifacts.find((artifact) => artifact.id === each.artifact)?.instance;
			if (named === instance) found = each;
		}
		return found;
	}

	/** By call: the install the gate asked the person to confirm removing, or `null` when it found nothing to ask. */
	const uninstallAsked = new WeakMap<object, string | null>();

	const EXPOSE = Object.freeze({ palette: true, agent: true, mcp: false, cli: false });
	const installInput = z.strictObject({
		artifact: z.string().check(zRegex(ARTIFACT_ID_PATTERN)),
		version: z.optional(z.number().check(z.int(), z.minimum(1))),
	});
	const uninstallInput = z.strictObject({
		instance: z.string().check(z.minLength(1), z.maxLength(64)),
	});

	const appInstall = kit.define<
		typeof installInput,
		{ instance: string; version: number; audience: 'self' | 'team' }
	>({
		name: 'app-install',
		title: 'Install an app',
		description:
			'Install a version of one of your own apps, or an approved team version, after its grant review',
		category: 'builder',
		mutation: true,
		undoable: false,
		executionTime: 'fast',
		expose: EXPOSE,
		input: installInput,
		jsonSchema: {
			type: 'object',
			properties: {
				artifact: { type: 'string', pattern: ARTIFACT_ID_PATTERN.source },
				version: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
			},
			required: ['artifact'],
			additionalProperties: false,
		} as JsonSchema,
		async handler(_input, context) {
			const resolved = resolvedFor.get(context);
			resolvedFor.delete(context);
			// The gate asked the person first, on every human path; a path that asked nothing installs nothing.
			if (!resolved)
				return fail(
					'HUMAN_REQUIRED',
					'app-install shows the person its grant review before it installs, which this path cannot',
					'Install it from the palette or the builder’s Team view'
				);
			return 'refusal' in resolved ? resolved.refusal : install(resolved.plan, context);
		},
	});

	const appUninstall = kit.define<typeof uninstallInput, Record<string, never>>({
		name: 'app-uninstall',
		title: 'Uninstall an app',
		description:
			'Uninstall an app you installed from the builder or the team, with the data it kept for you',
		category: 'builder',
		mutation: true,
		destructive: true,
		undoable: false,
		executionTime: 'fast',
		expose: EXPOSE,
		input: uninstallInput,
		jsonSchema: {
			type: 'object',
			properties: { instance: { type: 'string', minLength: 1, maxLength: 64 } },
			required: ['instance'],
			additionalProperties: false,
		} as JsonSchema,
		async handler(input, context) {
			const person = kit.personOf(context);
			const asked = uninstallAsked.get(context);
			uninstallAsked.delete(context);
			// Destructive (3.7): the gate asked the person first, on every human path; a path that asked nothing deletes nothing.
			if (asked === undefined)
				return fail(
					'HUMAN_REQUIRED',
					'app-uninstall asks the person before it deletes the app’s data, which this path cannot',
					'Uninstall it from the palette'
				);
			const removed = await teamLock(async () => {
				// The install the person was asked about, and no other that took its instance since.
				const row = await installOf(person, input.instance);
				if (!row || row.id !== asked) return undefined;
				const ops: TypedBatchOperation[] = [
					{ op: 'remove', table: ARTIFACT_INSTALL_TABLE, id: row.id },
				];
				// The person's installed namespace goes with it (3.7); the author's and every other person's stay.
				for (const kept of (await store.list<ArtifactStoreRecordV1>(ARTIFACT_STORE_TABLE)).data)
					if (
						kept.workspace === workspace &&
						kept.artifact === row.artifact &&
						kept.person === person &&
						kept.copy === 'installed'
					)
						ops.push({ op: 'remove', table: ARTIFACT_STORE_TABLE, id: kept.id });
				if (row.audience === 'team' && !(await namedElsewhere(row)))
					ops.push({
						op: 'remove',
						table: TEAM_COPY_TABLE,
						id: teamVersionKey(workspace, row.artifact, row.version),
					});
				const { summary } = await runBatch(store, ops);
				if (summary.failed > 0)
					throw new Error(`The store could not uninstall '${input.instance}'`);
				// Unloaded under the lock, so an install that follows loads after it.
				deps.versions.unload(row.artifact);
				return row;
			});
			if (!removed)
				return fail(
					'APP_INSTANCE_NOT_FOUND',
					`You have no app '${input.instance}' installed`,
					'List your apps with app-list'
				);
			return kit.success({});
		},
	});

	return {
		commands: [appInstall, appUninstall] as unknown as ZodCommandDefinition[],
		teamLock,
		/**
		 * The grant review (10.7), as the confirmations gate asks it of a person's `app-install`: every check before it
		 * runs here, and the words are built from what passed. A refusal asks nothing: the handler answers it. And a
		 * person's `app-uninstall`, which deletes their data, is confirmed as destructive (10.7's table).
		 */
		async installAsk(
			name: string,
			input: unknown,
			context: CommandContext
		): Promise<InstallAskV1 | undefined> {
			if (context.actor?.kind === 'agent') return undefined;
			if (name === 'app-uninstall') {
				const parsed = uninstallInput.safeParse(input);
				if (!parsed.success) return undefined;
				const row = await installOf(kit.personOf(context), parsed.data.instance);
				uninstallAsked.set(context, row?.id ?? null);
				if (!row) return undefined;
				const { instance } = parsed.data;
				return {
					title: `Uninstall ${instance}`,
					instance,
					danger: true,
					prompt: `${instance} and the data it keeps for you here are deleted. This cannot be undone.`,
				};
			}
			if (name !== 'app-install') return undefined;
			const parsed = installInput.safeParse(input);
			if (!parsed.success) return undefined;
			const resolved = await resolve(parsed.data, context);
			resolvedFor.set(context, resolved);
			if ('refusal' in resolved) return undefined;
			const { plan } = resolved;
			const grants: Record<string, string> = { trust: 'content' };
			for (const grant of plan.manifest.grants ?? []) grants[grant.name] = grant.reason;
			const data = {
				version: plan.version,
				audience: plan.audience,
				digest: plan.digest,
				commands: (plan.manifest.commands ?? []).map((command) => command.name),
				grants,
			};
			const note = await deps.versions.levelNoteOf(plan.artifact, plan.person, plan.manifest);
			plan.told = note;
			return {
				title: `Install ${plan.instance} version ${plan.version}`,
				instance: plan.instance,
				danger: false,
				prompt: `${plan.audience === 'team' ? 'An approved team version' : 'Your own version'} of ${plan.instance}, checked again: it runs with the grants below.${note === undefined ? '' : ` ${note}`}`,
				preview: {
					command: 'app-install',
					digest: sha256TextDigest(JSON.stringify(data)).digest,
					labels: 'per-part',
					data,
				},
			};
		},
	};
}

export type InstallCommands = ReturnType<typeof createInstallCommands>;
