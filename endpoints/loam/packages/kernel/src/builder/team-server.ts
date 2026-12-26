/**
 * @fileoverview The hosted server's team versions (phase 7 specification, 10.1 to 10.5; D206, D208 to D210, D223,
 * D226; step 11): `app-version-offer`, `app-publish-approve`, `-decline`, `-withdraw` and `app-version-files`, the
 * snapshot's `teamVersions`, and the member-removed settle. Registered on the server's kernel in a hosted `provider`
 * deployment only (`late/trust-wiring.ts`, through `late/server-parts.ts`), where its definitions of the names the browser also defines replace the
 * builder chunk's. The server never runs an artifact's code: its check parses and links, as the browser's does.
 *
 * Every transition, the claim and the member-removed settle run in one serial queue per store and workspace, each
 * reading the record and writing it in one store batch, and each reading the caller from the provider again first.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type {
	AnyZodCommandDefinition,
	JsonSchema,
	ZodCommandDefinition,
} from '@lushly-dev/afd-server/define';
import { type DataAdapter, runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import { regex as zRegex } from 'zod/mini';
import type { LoamKernelErrorCode } from '../errors.js';
import type { AccessActorV1, MemberRoleV1 } from '../scope/access.js';
import type { DocumentKit } from '../scope/command-kit.js';
import { canonicalJson, type TeamVersionV1 } from '../trust-records.js';
import type { AppCheckPortSource, AppCheckReportV1 } from './records.js';
import {
	ARTIFACT_ID_PATTERN,
	ARTIFACT_LIMITS,
	isReservedArtifactInstance,
	TEAM_CLAIM_TABLE,
	TEAM_FILES_TABLE,
	TEAM_LIMITS,
	TEAM_VERSION_TABLE,
	teamVersionKey,
	validateDraftPath,
} from './records.js';

/** The files, bundles and check of one team version, in `app_team_version_files` (10.1). */
export interface TeamVersionFilesV1 {
	id: string;
	workspace: string;
	files: Record<string, string>;
	bundles: { view?: string; handlers?: string };
	remote: string;
	manifest: unknown;
	report: AppCheckReportV1;
}

/** An instance id's claim (D209), in `app_team_claim`: never deleted. */
export interface TeamClaimV1 {
	id: string;
	workspace: string;
	instance: string;
	artifact: string;
	person: string;
	at: string;
}

/** What `app-version-files` answers (10.3). */
export interface TeamVersionFilesResultV1 {
	version: TeamVersionV1;
	manifest: unknown;
	report: AppCheckReportV1;
	files: Record<string, string>;
	bundles: { view?: string; handlers?: string };
	remote: string;
	/** A pending offer's: the version it is compared with ({@link teamBaselineOf}), whose levels `report` warns of. */
	baseline?: number;
}

/**
 * The version an offer of `artifact` is compared with, for the warning of its levels (D266) and for the owner's view of
 * its files alike: the app's last approved one by its approval's time, whatever its number, never revoked.
 */
export const teamBaselineOf = (
	versions: readonly TeamVersionV1[],
	artifact: string
): TeamVersionV1 | undefined => {
	const at = (row: TeamVersionV1) => row.approval.at ?? '';
	return versions
		.filter((row) => row.artifact === artifact && row.approval.state === 'approved' && !row.revoked)
		.sort((a, b) => (at(a) === at(b) ? b.version - a.version : at(a) < at(b) ? 1 : -1))[0];
};

/** The roster the provider holds now: each member's role by person, agents never among them. */
export type TeamRosterV1 = ReadonlyMap<string, MemberRoleV1>;

export interface TeamVersionDeps {
	store: DataAdapter;
	workspace: string;
	kit: Pick<DocumentKit, 'define' | 'success' | 'kernelFailure' | 'z' | 'callNow'>;
	personKey(actor: AccessActorV1): string | undefined;
	/**
	 * The workspace's members, read from the provider at the call as `person` (10.2's "the caller is read again"):
	 * undefined where the provider gives no account access, which refuses every transition.
	 */
	roster(person: string): Promise<TeamRosterV1> | undefined;
	/** The host's check (D213); absent, an offer is `APP_CHECK_UNAVAILABLE`. */
	appCheck?: AppCheckPortSource | undefined;
	/** The kit elements a view may use (section 9). */
	kitAllowList?: import('./kit-list.js').KitAllowListSource | undefined;
	/** The deployment's own app instances, which an artifact's id never takes (5.3). */
	deploymentInstances(): readonly string[];
}

export interface TeamVersionParts {
	/** The six commands the server serves (10.3). */
	commands: ZodCommandDefinition[];
	/** The snapshot's `teamVersions` for `person` (10.5): approved ones for every member, others for their publisher and owners. */
	visibleTo(person: string, owner: boolean): Promise<TeamVersionV1[]>;
	/** The member-removed settle (10.2): each `pending` offer of `person` becomes `withdrawn`. */
	memberRemoved(person: string, now: number): Promise<number>;
}

/** One serial queue per store and workspace (10.2), shared by the kernel's commands and the host's hooks. */
const queues = new WeakMap<DataAdapter, Map<string, Promise<unknown>>>();
const serialOn = <T>(store: DataAdapter, workspace: string, work: () => Promise<T>): Promise<T> => {
	let byWorkspace = queues.get(store);
	if (!byWorkspace) {
		byWorkspace = new Map();
		queues.set(store, byWorkspace);
	}
	const run = (byWorkspace.get(workspace) ?? Promise.resolve()).then(work, work);
	byWorkspace.set(
		workspace,
		run.catch(() => undefined)
	);
	return run;
};

const OWNER_ROLES: ReadonlySet<string> = new Set(['owner', 'admin']);
/** A thrown error's code: its own, or its body's (an `APIError`). */
const codeOf = (error: unknown): unknown => {
	const held = error as { code?: unknown; body?: { code?: unknown } } | null;
	return held?.code ?? held?.body?.code;
};
const utf8 = (text: string): number => new TextEncoder().encode(text).length;
/** The longest ISO timestamp a record holds, for 10.2's bound at its largest. */
const LONGEST_AT = '+275760-09-13T00:00:00.000Z';

/**
 * A record as the copy shows it: a fresh object with its own id, `<artifact>/<version>` (10.2), never the store's key,
 * which the store writes in its place.
 */
const shown = (record: TeamVersionV1): TeamVersionV1 => ({
	...structuredClone(record),
	id: `${record.artifact}/${record.version}`,
});

/**
 * The record at its largest (10.2): an approval's and a revocation's `by` and `at` at their bounds, `selfApproved`, and
 * one reason whose canonical JSON is 1 KiB. Its canonical JSON must fit 4 KiB.
 */
export const largestRecordBytes = (record: TeamVersionV1): number => {
	const by = 'x'.repeat(TEAM_LIMITS.byBytes);
	const reason = 'x'.repeat(TEAM_LIMITS.reasonBytes - 2);
	return utf8(
		canonicalJson({
			...record,
			approval: { state: 'withdrawn', by, at: LONGEST_AT, selfApproved: true },
			revoked: { by, at: LONGEST_AT, reason },
		})
	);
};

/** Withdraw every `pending` offer of `person` (10.2's member-removed row), in the workspace's queue. */
export const settleRemovedMember = (
	store: DataAdapter,
	workspace: string,
	person: string,
	now: number
): Promise<number> =>
	serialOn(store, workspace, async () => {
		const at = new Date(now).toISOString();
		const pending = (
			await store.list<TeamVersionV1 & { key?: string }>(TEAM_VERSION_TABLE)
		).data.filter(
			(row) =>
				row.workspace === workspace &&
				row.publishedBy === person &&
				row.approval.state === 'pending'
		);
		if (pending.length === 0) return 0;
		const operations: TypedBatchOperation[] = pending.flatMap((row) => {
			const id = teamVersionKey(workspace, row.artifact, row.version);
			return [
				{ op: 'remove' as const, table: TEAM_VERSION_TABLE, id },
				{
					op: 'put' as const,
					table: TEAM_VERSION_TABLE,
					id,
					data: {
						...row,
						approval: { state: 'withdrawn', by: person, at, reason: 'Member removed' },
					},
				},
			];
		});
		const { summary } = await runBatch(store, operations);
		if (summary.failed > 0)
			throw new Error('The store could not withdraw the removed member’s offers');
		return pending.length;
	});

/** The server's team commands and reads (10.2 to 10.5). */
export function createTeamVersions(deps: TeamVersionDeps): TeamVersionParts {
	const { store, workspace, kit } = deps;
	const { z } = kit;
	const serial = <T>(work: () => Promise<T>): Promise<T> => serialOn(store, workspace, work);
	const fail = (
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		details?: Record<string, unknown>
	): CommandResult<never> =>
		kit.kernelFailure(code, message, suggestion, details ? { details } : {});
	const notFound = (artifact: string, version: number): CommandResult<never> =>
		fail(
			'APP_VERSION_NOT_FOUND',
			`The team has no version ${version} of '${artifact}' you can see`,
			"List the team's apps with app-team-list"
		);
	const notPending = (record: TeamVersionV1): CommandResult<never> =>
		fail(
			'APP_VERSION_NOT_PENDING',
			`Version ${record.version} of '${record.instance}' is not waiting for an answer: it is ${record.revoked ? 'revoked' : record.approval.state}`,
			"List the team's versions with app-team-list to see its state"
		);

	const records = async (): Promise<TeamVersionV1[]> =>
		(await store.list<TeamVersionV1>(TEAM_VERSION_TABLE)).data.filter(
			(row) => row.workspace === workspace
		);
	const recordOf = (artifact: string, version: number) =>
		store.get<TeamVersionV1>(TEAM_VERSION_TABLE, teamVersionKey(workspace, artifact, version));
	/** Whether `person` may see `record` (10.1, 10.5): an approved one, or their own, or any for an owner. */
	const sees = (record: TeamVersionV1, person: string, owner: boolean): boolean =>
		owner || record.publishedBy === person || record.approval.state === 'approved';

	/**
	 * The caller read from the provider again, inside the queue (10.2): not a member, `WORKSPACE_NOT_MEMBER`; for an owner
	 * command, not an owner or admin, `OWNER_REQUIRED`. Also the count of owners, for D208.
	 */
	async function caller(
		context: CommandContext,
		ownerOnly: boolean
	): Promise<
		{ person: string; owner: boolean; owners: number } | { refusal: CommandResult<never> }
	> {
		const person = deps.personKey(context.actor as AccessActorV1);
		const read = person === undefined ? undefined : deps.roster(person);
		if (person === undefined || read === undefined)
			return {
				refusal: fail(
					'WORKSPACE_NOT_MEMBER',
					'The server could not read your membership of this workspace',
					'Sign in again, or ask an owner of the workspace to invite you'
				),
			};
		let roster: TeamRosterV1;
		try {
			roster = await read;
		} catch (error) {
			// The provider refuses a person who is no longer a member (`readMembers`): that is 10.2's refusal, not an outage.
			if (codeOf(error) === 'WORKSPACE_NOT_MEMBER')
				return {
					refusal: fail(
						'WORKSPACE_NOT_MEMBER',
						'You are no longer a member of this workspace',
						'Ask an owner of the workspace to invite you again'
					),
				};
			return {
				refusal: kit.kernelFailure(
					'IDENTITY_PROVIDER_UNAVAILABLE',
					'The server could not read the workspace’s members',
					'Try again in a moment',
					{ retryable: true }
				),
			};
		}
		const role = roster.get(person);
		if (role === undefined)
			return {
				refusal: fail(
					'WORKSPACE_NOT_MEMBER',
					'You are no longer a member of this workspace',
					'Ask an owner of the workspace to invite you again'
				),
			};
		const owner = OWNER_ROLES.has(role);
		if (ownerOnly && !owner)
			return {
				refusal: fail(
					'OWNER_REQUIRED',
					'Only an owner of the workspace can do this',
					'Ask an owner of the workspace to do this'
				),
			};
		let owners = 0;
		for (const each of roster.values()) if (OWNER_ROLES.has(each)) owners++;
		return { person, owner, owners };
	}

	/** Write `record` in place of what its key holds, with whatever else the batch carries. */
	const write = async (
		record: TeamVersionV1,
		more: readonly TypedBatchOperation[] = []
	): Promise<void> => {
		const id = teamVersionKey(workspace, record.artifact, record.version);
		const { summary } = await runBatch(store, [
			{ op: 'remove', table: TEAM_VERSION_TABLE, id },
			{
				op: 'put',
				table: TEAM_VERSION_TABLE,
				id,
				data: record as unknown as Record<string, unknown>,
			},
			...more,
		]);
		if (summary.failed > 0)
			throw new Error(
				`The store could not write version ${record.version} of '${record.artifact}'`
			);
	};

	const idSchema = z.string().check(zRegex(ARTIFACT_ID_PATTERN));
	const versionSchema = z.number().check(z.int(), z.minimum(1));
	const ID_JSON: JsonSchema = { type: 'string', pattern: ARTIFACT_ID_PATTERN.source };
	const VERSION_JSON = {
		type: 'integer',
		minimum: 1,
		maximum: Number.MAX_SAFE_INTEGER,
	} as JsonSchema;
	const EXPOSE = Object.freeze({ palette: true, agent: true, mcp: false, cli: false });
	/** A reason's bound at its largest (10.2): 500 characters and 1 KiB of canonical JSON, escapes included. */
	const badReason = (reason: string): CommandResult<never> | undefined =>
		reason.trim().length === 0 ||
		reason.length > TEAM_LIMITS.reasonChars ||
		utf8(canonicalJson(reason)) > TEAM_LIMITS.reasonBytes
			? fail(
					'VALIDATION_ERROR',
					'A reason is 1 to 500 characters, within 1 KiB as JSON',
					'Say briefly why, in plain text'
				)
			: undefined;
	// Measured as JSON holds it, escapes included, as `largestRecordBytes` reserves it.
	const badBy = (person: string): CommandResult<never> | undefined =>
		utf8(JSON.stringify(person)) - 2 > TEAM_LIMITS.byBytes
			? fail('VALIDATION_ERROR', 'Your id is over what a record holds', 'Ask an operator')
			: undefined;

	// ─── app-version-offer ──────────────────────────────────────────────────────

	const offerInput = z.strictObject({
		artifact: idSchema,
		version: versionSchema,
		files: z.record(z.string(), z.string()),
		changelog: z.string().check(z.minLength(1), z.maxLength(2_000)),
	});

	/** 5.3's file rules and counts (`APP_ARTIFACT_LIMIT`, `VALIDATION_ERROR` for a path). */
	const filesRefusal = (files: Record<string, string>): CommandResult<never> | undefined => {
		const paths = Object.keys(files);
		if (paths.length > ARTIFACT_LIMITS.maxFiles)
			return fail(
				'APP_ARTIFACT_LIMIT',
				`An app holds at most ${ARTIFACT_LIMITS.maxFiles} files`,
				'Remove some with app-draft-write, then publish and offer it again',
				{ limit: 'files', max: ARTIFACT_LIMITS.maxFiles }
			);
		let total = 0;
		for (const path of paths) {
			const problem = validateDraftPath(path);
			if (problem) return fail('VALIDATION_ERROR', problem, 'Offer the files app-publish kept');
			const bytes = utf8(files[path] as string);
			total += bytes;
			if (bytes > ARTIFACT_LIMITS.maxFileBytes)
				return fail(
					'APP_ARTIFACT_LIMIT',
					`'${path}' is over ${ARTIFACT_LIMITS.maxFileBytes} bytes`,
					'Make the file smaller, then publish and offer it again',
					{ limit: 'fileBytes', max: ARTIFACT_LIMITS.maxFileBytes }
				);
		}
		return total > ARTIFACT_LIMITS.maxDraftBytes
			? fail(
					'APP_ARTIFACT_LIMIT',
					`An app's files are at most ${ARTIFACT_LIMITS.maxDraftBytes} bytes`,
					'Make the app smaller, then publish and offer it again',
					{ limit: 'draftBytes', max: ARTIFACT_LIMITS.maxDraftBytes }
				)
			: undefined;
	};

	const LIMIT_SUGGESTIONS = {
		offers:
			"Withdraw one of your pending offers with app-publish-withdraw, or wait for an owner's answer",
		teamVersions:
			"This app's team versions are kept, revoked ones too, until pruning is built, so offer it as a new app: export it, change plugin.id in its manifest and import it with app-import",
		workspaceTeamVersions:
			'The workspace holds the most team versions phase 7 keeps, and no offer can succeed until pruning is built, so ask an operator',
		teamRecord: "Shorten the app's title or changelog, or remove commands or grants",
	} as const;
	const limitRefusal = (limit: keyof typeof LIMIT_SUGGESTIONS, max: number): CommandResult<never> =>
		fail(
			'APP_ARTIFACT_LIMIT',
			limit === 'teamRecord'
				? `This version's team record would be over ${max} bytes`
				: `The ${limit === 'offers' ? 'pending offers you hold' : limit === 'teamVersions' ? "app's team versions" : "workspace's team versions"} are at their limit of ${max}`,
			LIMIT_SUGGESTIONS[limit],
			{ limit, max }
		);

	const appVersionOffer = kit.define<
		typeof offerInput,
		{ version: TeamVersionV1; existing?: true }
	>({
		name: 'app-version-offer',
		title: 'Offer a version to the team',
		description:
			"The server's half of app-publish-team: check an app version's files, claim its id and record it pending",
		category: 'builder',
		mutation: true,
		undoable: false,
		executionTime: 'fast',
		expose: EXPOSE,
		input: offerInput,
		jsonSchema: {
			type: 'object',
			properties: {
				artifact: ID_JSON,
				version: VERSION_JSON,
				files: {
					type: 'object',
					propertyNames: { type: 'string' },
					additionalProperties: { type: 'string' },
				},
				changelog: { type: 'string', minLength: 1, maxLength: 2_000 },
			},
			required: ['artifact', 'version', 'files', 'changelog'],
			additionalProperties: false,
		} as JsonSchema,
		async handler(input, context) {
			const invalid = filesRefusal(input.files);
			if (invalid) return invalid;
			const changelog = input.changelog.trim();
			if (changelog.length === 0)
				return fail(
					'VALIDATION_ERROR',
					'A changelog must contain visible characters',
					'Say what changed in 1 to 2,000 characters'
				);
			// The host's check and section 9's rules on the files, linked into bundles (D213): parsed, never run.
			if (!deps.appCheck)
				return fail(
					'APP_CHECK_UNAVAILABLE',
					'This server was started without app-check',
					'Ask an operator to update the hosted server'
				);
			const [port, { checkArtifact }, { versionDigest }] = await Promise.all([
				deps.appCheck(),
				import('./check.js'),
				import('./versions.js'),
			]);
			const { DEFAULT_KIT_ELEMENTS } = await import('./kit-list.js');
			const { report, bundles, remote } = checkArtifact(input.files, port, {
				kit: deps.kitAllowList?.() ?? DEFAULT_KIT_ELEMENTS,
			});
			if (!report.ok || remote === undefined || !bundles.handlers)
				return fail(
					'APP_CHECK_FAILED',
					`The server's check refused this version: ${report.refusals.length} refusal${report.refusals.length === 1 ? '' : 's'}`,
					'Fix the refusals app-check shows, publish a new version to yourself and offer that one',
					{
						refusals: report.refusals.length,
						warnings: report.warnings.length,
						codes: [...new Set(report.refusals.map((each) => each.code))],
					}
				);
			const manifest = report.manifest as {
				plugin?: { id?: unknown; title?: unknown };
				grants?: Array<{ name?: unknown }>;
				commands?: Array<{ name?: unknown }>;
			};
			const instance = String(manifest.plugin?.id ?? '');
			if (isReservedArtifactInstance(instance) || deps.deploymentInstances().includes(instance))
				return fail(
					'APP_INSTANCE_CONFLICT',
					`'${instance}' is the id of an app this workspace's deployment holds, or one the shell reserves`,
					'Rename your app: export it and import it again with app-import, which renames it'
				);
			const handlers = bundles.handlers;
			const digest = versionDigest(input.files, bundles, remote);
			return serial(async () => {
				const who = await caller(context, false);
				if ('refusal' in who) return who.refusal;
				const { person } = who;
				const by = badBy(person);
				if (by) return by;
				const now = kit.callNow(context);
				const at = new Date(now).toISOString();
				// The claim (D209): the id is this artifact's and this person's, and this artifact holds no other id. Its
				// message names neither artifact nor person.
				const claims = (await store.list<TeamClaimV1>(TEAM_CLAIM_TABLE)).data.filter(
					(row) => row.workspace === workspace
				);
				const claim = claims.find((row) => row.instance === instance);
				if (
					(claim && (claim.artifact !== input.artifact || claim.person !== person)) ||
					claims.some((row) => row.artifact === input.artifact && row.instance !== instance)
				)
					return fail(
						'APP_ID_TAKEN',
						`The id '${instance}' is taken in this workspace's team apps`,
						'Rename the app: export it and import it again with app-import, which renames it, then publish and offer the copy'
					);
				const all = await records();
				const held = all.find(
					(row) => row.artifact === input.artifact && row.version === input.version
				);
				if (held) {
					if (held.digest !== digest)
						return fail(
							'APP_VERSION_EXISTS',
							`The team holds version ${input.version} of '${instance}' with other files`,
							'Publish a new version to yourself with app-publish and offer that one'
						);
					if (held.revoked)
						return fail(
							'APP_VERSION_REVOKED',
							`Version ${input.version} of '${instance}' was revoked`,
							'Publish a fixed version to yourself with app-publish and offer that one'
						);
					if (held.approval.state === 'pending' || held.approval.state === 'approved')
						return kit.success({ version: shown(held), existing: true as const });
				}
				const pending = all.filter(
					(row) => row.publishedBy === person && row.approval.state === 'pending' && row !== held
				).length;
				if (pending >= TEAM_LIMITS.offers) return limitRefusal('offers', TEAM_LIMITS.offers);
				if (!held) {
					if (
						all.filter((row) => row.artifact === input.artifact).length >= TEAM_LIMITS.teamVersions
					)
						return limitRefusal('teamVersions', TEAM_LIMITS.teamVersions);
					if (all.length >= TEAM_LIMITS.workspaceTeamVersions)
						return limitRefusal('workspaceTeamVersions', TEAM_LIMITS.workspaceTeamVersions);
				}
				const names = (list: Array<{ name?: unknown }> | undefined) =>
					(list ?? []).map((each) => String(each.name));
				const record: TeamVersionV1 = held
					? {
							...held,
							changelog,
							approval: { state: 'pending' },
							offeredAt: at,
						}
					: {
							id: `${input.artifact}/${input.version}`,
							workspace,
							artifact: input.artifact,
							version: input.version,
							digest,
							changelog,
							publishedBy: person,
							audience: 'team',
							approval: { state: 'pending' },
							at,
							instance,
							title: String(manifest.plugin?.title ?? instance),
							grants: names(manifest.grants),
							commands: names(manifest.commands),
							sizes: {
								files: utf8(canonicalJson(input.files)),
								...(bundles.view !== undefined ? { view: utf8(bundles.view) } : {}),
								handlers: utf8(handlers),
							},
							offeredAt: at,
						};
				const key = teamVersionKey(workspace, input.artifact, input.version);
				// As the store holds it: with its key for an id.
				if (largestRecordBytes({ ...record, id: key }) > TEAM_LIMITS.recordBytes)
					return limitRefusal('teamRecord', TEAM_LIMITS.recordBytes);
				const filesRow: TeamVersionFilesV1 = {
					id: key,
					workspace,
					files: { ...input.files },
					bundles: { ...bundles },
					remote,
					manifest: structuredClone(report.manifest),
					report: structuredClone(report),
				};
				const claimRow: TeamClaimV1 = {
					id: `${encodeURIComponent(workspace)}/${instance}`,
					workspace,
					instance,
					artifact: input.artifact,
					person,
					at,
				};
				await write(record, [
					{ op: 'remove', table: TEAM_FILES_TABLE, id: key },
					{
						op: 'put',
						table: TEAM_FILES_TABLE,
						id: key,
						data: filesRow as unknown as Record<string, unknown>,
					},
					...(claim
						? []
						: [
								{
									op: 'put' as const,
									table: TEAM_CLAIM_TABLE,
									id: claimRow.id,
									data: claimRow as unknown as Record<string, unknown>,
								},
							]),
				]);
				return kit.success({ version: shown(record) });
			});
		},
	});

	// ─── approve, decline, withdraw ─────────────────────────────────────────────

	const answerInput = z.strictObject({ artifact: idSchema, version: versionSchema });
	const approveInput = z.strictObject({
		artifact: idSchema,
		version: versionSchema,
		baseline: z.optional(versionSchema),
	});
	const declineInput = z.strictObject({
		artifact: idSchema,
		version: versionSchema,
		reason: z.string().check(z.minLength(1), z.maxLength(TEAM_LIMITS.reasonChars)),
	});
	const answerJson = (reason: boolean, baseline = false): JsonSchema =>
		({
			type: 'object',
			properties: {
				artifact: ID_JSON,
				version: VERSION_JSON,
				...(reason
					? { reason: { type: 'string', minLength: 1, maxLength: TEAM_LIMITS.reasonChars } }
					: {}),
				...(baseline ? { baseline: VERSION_JSON } : {}),
			},
			required: ['artifact', 'version', ...(reason ? ['reason'] : [])],
			additionalProperties: false,
		}) as JsonSchema;

	const filesOf = (artifact: string, version: number) =>
		store.get<TeamVersionFilesV1>(TEAM_FILES_TABLE, teamVersionKey(workspace, artifact, version));
	/** What approving `record` changes of where its app runs, beside version `before` of it (D266): undefined for nothing. */
	const levelNoteOf = async (
		record: TeamVersionV1,
		before: number | undefined
	): Promise<string | undefined> => {
		if (before === undefined) return undefined;
		const [old, held] = await Promise.all([
			filesOf(record.artifact, before),
			filesOf(record.artifact, record.version),
		]);
		if (!old || !held) return undefined;
		return (await import('./versions.js')).levelNote(old.manifest, held.manifest);
	};

	/**
	 * One transition (10.2, 10.4): the caller, then the record they may see (`APP_VERSION_NOT_FOUND`), then `decide`'s
	 * state codes and the record it writes.
	 */
	const transition = (
		input: { artifact: string; version: number; reason?: string },
		context: CommandContext,
		ownerOnly: boolean,
		decide: (
			record: TeamVersionV1,
			who: { person: string; owners: number },
			at: string
		) => TeamVersionV1 | CommandResult<never> | Promise<TeamVersionV1 | CommandResult<never>>
	): Promise<CommandResult<{ version: TeamVersionV1 }>> => {
		const invalid = input.reason !== undefined ? badReason(input.reason) : undefined;
		if (invalid) return Promise.resolve(invalid);
		return serial(async () => {
			const who = await caller(context, ownerOnly);
			if ('refusal' in who) return who.refusal;
			const by = badBy(who.person);
			if (by) return by;
			const record = await recordOf(input.artifact, input.version);
			if (!record || record.workspace !== workspace || !sees(record, who.person, who.owner))
				return notFound(input.artifact, input.version);
			const next = await decide(record, who, new Date(kit.callNow(context)).toISOString());
			if ('success' in next) return next;
			await write(next);
			return kit.success({ version: shown(next) });
		});
	};

	const appPublishApprove = kit.define<typeof approveInput, { version: TeamVersionV1 }>({
		name: 'app-publish-approve',
		title: 'Approve a team version',
		description:
			"An owner's approval of a version offered to the team, of its exact digest: every member may then install it",
		category: 'builder',
		mutation: true,
		undoable: false,
		executionTime: 'fast',
		expose: EXPOSE,
		input: approveInput,
		jsonSchema: answerJson(false, true),
		handler: (input, context) =>
			transition(input, context, true, async (record, who, at) => {
				if (record.approval.state !== 'pending' || record.revoked) return notPending(record);
				// D208: another owner approves where one exists; the only owner may approve their own, recorded as such.
				const self = record.publishedBy === who.person;
				if (self && who.owners !== 1)
					return fail(
						'APP_APPROVER_IS_PUBLISHER',
						`You offered version ${record.version} of '${record.instance}', and the workspace has another owner`,
						'Ask another owner to approve it'
					);
				// The review showed its files and its levels beside `baseline`, or beside none (D266). Another owner may have
				// approved or revoked a version since they opened it, so they would approve a change they never saw.
				const now = teamBaselineOf(await records(), record.artifact)?.version;
				if (now !== input.baseline) {
					const note = await levelNoteOf(record, now);
					return fail(
						'APP_LEVELS_CHANGED',
						`Version ${record.version} of '${record.instance}' is not approved yet: ${now === undefined ? 'no other version is approved any more, so there is none to compare it with' : `the version to compare it with is now ${now}`}${note ? `. ${note.replace(/\.$/, '')}` : ''}`,
						`Read its files again with app-version-files, then approve it ${now === undefined ? 'without a baseline' : `with baseline ${now}`}`,
						{ ...(now === undefined ? {} : { baseline: now }) }
					);
				}
				return {
					...record,
					approval: {
						state: 'approved',
						by: who.person,
						at,
						...(self ? { selfApproved: true as const } : {}),
					},
				};
			}),
	});

	const appPublishDecline = kit.define<typeof declineInput, { version: TeamVersionV1 }>({
		name: 'app-publish-decline',
		title: 'Decline a team version',
		description: "An owner's decline of a version offered to the team, with a reason",
		category: 'builder',
		mutation: true,
		undoable: false,
		executionTime: 'fast',
		expose: EXPOSE,
		input: declineInput,
		jsonSchema: answerJson(true),
		handler: (input, context) =>
			transition(input, context, true, (record, who, at) =>
				record.approval.state !== 'pending' || record.revoked
					? notPending(record)
					: {
							...record,
							approval: { state: 'declined', by: who.person, at, reason: input.reason.trim() },
						}
			),
	});

	const appPublishWithdraw = kit.define<typeof answerInput, { version: TeamVersionV1 }>({
		name: 'app-publish-withdraw',
		title: 'Withdraw a team offer',
		description: 'Withdraw your own version offered to the team while it waits for an owner',
		category: 'builder',
		mutation: true,
		undoable: false,
		executionTime: 'fast',
		expose: EXPOSE,
		input: answerInput,
		jsonSchema: answerJson(false),
		handler: (input, context) =>
			transition(input, context, false, (record, who, at) =>
				record.publishedBy !== who.person
					? fail(
							'APP_NOT_OWNER',
							`Only the person who offered version ${record.version} of '${record.instance}' withdraws it`,
							'An owner declines an offer with app-publish-decline instead'
						)
					: record.approval.state !== 'pending' || record.revoked
						? notPending(record)
						: { ...record, approval: { state: 'withdrawn', by: who.person, at } }
			),
	});

	// ─── app-revoke (10.2, 10.6; D207, D225) ────────────────────────────────────

	const revokeInput = z.strictObject({
		artifact: idSchema,
		version: z.optional(versionSchema),
		reason: z.string().check(z.minLength(1), z.maxLength(TEAM_LIMITS.reasonChars)),
	});

	/**
	 * An owner's revocation of an approved version, or with no `version` of every approved one of the artifact that is
	 * not revoked, in one batch inside the queue: a revocation is final, and the approval it ends is kept as it was.
	 */
	const appRevoke = kit.define<typeof revokeInput, { versions: TeamVersionV1[] }>({
		name: 'app-revoke',
		title: 'Revoke a team version',
		description:
			"An owner's revocation of an approved team version, or of every live one of an app: every copy stops at once where it is revoked and at each browser's next refresh",
		category: 'builder',
		mutation: true,
		destructive: true,
		undoable: false,
		executionTime: 'fast',
		expose: EXPOSE,
		input: revokeInput,
		jsonSchema: {
			type: 'object',
			properties: {
				artifact: ID_JSON,
				version: VERSION_JSON,
				reason: { type: 'string', minLength: 1, maxLength: TEAM_LIMITS.reasonChars },
			},
			required: ['artifact', 'reason'],
			additionalProperties: false,
		} as JsonSchema,
		async handler(input, context) {
			const invalid = badReason(input.reason);
			if (invalid) return invalid;
			return serial(async () => {
				const who = await caller(context, true);
				if ('refusal' in who) return who.refusal;
				const by = badBy(who.person);
				if (by) return by;
				const held = (await records()).filter((row) => row.artifact === input.artifact);
				const named =
					input.version === undefined ? held : held.filter((row) => row.version === input.version);
				if (named.length === 0)
					return input.version === undefined
						? fail(
								'APP_VERSION_NOT_FOUND',
								`The team has no version of '${input.artifact}'`,
								"List the team's apps with app-team-list"
							)
						: notFound(input.artifact, input.version);
				const live = named.filter((row) => row.approval.state === 'approved' && !row.revoked);
				if (live.length === 0) {
					const [first] = named;
					return fail(
						'APP_VERSION_NOT_REVOCABLE',
						input.version === undefined
							? `'${first?.instance}' has no approved version that is not revoked`
							: `Version ${input.version} of '${first?.instance}' is ${first?.revoked ? 'revoked already' : first?.approval.state}, not approved`,
						first?.approval.state === 'pending'
							? 'Decline a pending offer with app-publish-decline, or its publisher withdraws it with app-publish-withdraw'
							: "List the team's versions with app-team-list to see each one's state"
					);
				}
				const at = new Date(kit.callNow(context)).toISOString();
				const reason = input.reason.trim();
				const next = live.map(
					(row): TeamVersionV1 => ({ ...row, revoked: { by: who.person, at, reason } })
				);
				const [first, ...rest] = next as [TeamVersionV1, ...TeamVersionV1[]];
				await write(
					first,
					rest.flatMap((row) => {
						const id = teamVersionKey(workspace, row.artifact, row.version);
						return [
							{ op: 'remove' as const, table: TEAM_VERSION_TABLE, id },
							{
								op: 'put' as const,
								table: TEAM_VERSION_TABLE,
								id,
								data: row as unknown as Record<string, unknown>,
							},
						];
					})
				);
				return kit.success(
					{ versions: next.map(shown) },
					{ reasoning: `Revoked ${next.length} version${next.length === 1 ? '' : 's'}` }
				);
			});
		},
	});

	// ─── app-version-files ──────────────────────────────────────────────────────

	const appVersionFiles = kit.define<typeof answerInput, TeamVersionFilesResultV1>({
		name: 'app-version-files',
		title: "Read a team version's files",
		description:
			"A team version's files, bundles and check report: an approved one for every member, any for its publisher and the owners",
		category: 'builder',
		mutation: false,
		executionTime: 'fast',
		expose: EXPOSE,
		input: answerInput,
		jsonSchema: answerJson(false),
		async handler(input, context) {
			const who = await caller(context, false);
			if ('refusal' in who) return who.refusal;
			const record = await recordOf(input.artifact, input.version);
			// A member asking about another person's offer hears what a missing one says (10.4's seventh).
			if (
				!record ||
				record.workspace !== workspace ||
				!(
					who.owner ||
					record.publishedBy === who.person ||
					(record.approval.state === 'approved' && !record.revoked)
				)
			)
				return notFound(input.artifact, input.version);
			const held = await filesOf(input.artifact, input.version);
			if (!held) return notFound(input.artifact, input.version);
			const report = structuredClone(held.report);
			// What an approval would change now (D266), read here and never kept: another approval, or a revocation, changes
			// what a waiting offer follows.
			const baseline =
				record.approval.state === 'pending' && !record.revoked
					? teamBaselineOf(await records(), input.artifact)
					: undefined;
			const note = await levelNoteOf(record, baseline?.version);
			if (note) report.warnings.push((await import('./check.js')).levelWarning(note, held.files));
			return kit.success({
				...(baseline ? { baseline: baseline.version } : {}),
				version: shown(record),
				manifest: structuredClone(held.manifest),
				report,
				files: { ...held.files },
				bundles: { ...held.bundles },
				remote: held.remote,
			});
		},
	});

	return {
		commands: [
			appVersionOffer,
			appPublishApprove,
			appPublishDecline,
			appPublishWithdraw,
			appRevoke,
			appVersionFiles,
		] as unknown as ZodCommandDefinition[],
		async visibleTo(person, owner) {
			return (await records())
				.filter((row) => sees(row, person, owner))
				.map(shown)
				.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		},
		memberRemoved: (person, now) => settleRemovedMember(store, workspace, person, now),
	};
}

/** What the server's wiring reads of the late deps (`late/trust-wiring.ts`), kept here so the late chunk pays for none. */
interface TeamWiringDeps {
	store: DataAdapter;
	scope: {
		workspace: { id: string };
		membershipOf(call: CommandContext): import('../scope/access.js').MembershipV1;
	};
	auth: unknown;
	appCheck?: AppCheckPortSource | undefined;
	kitAllowList?: import('./kit-list.js').KitAllowListSource | undefined;
	deployment?: { apps: ReadonlyArray<{ instance: string }> } | undefined;
}

/** One person's view of the provider's members (`LoamAccountAccessV1.members`), paged. */
type MemberPages = (page: { limit?: number; offset?: number }) => Promise<{
	people: Array<{ id: string; role: MemberRoleV1 }>;
	total: number;
}>;

/**
 * Register the server's team commands in `byName`, in place of the builder chunk's definitions of the same names, and
 * answer the snapshot's `teamVersions` for a call (10.5).
 */
export function wireTeamVersions(
	byName: Map<string, AnyZodCommandDefinition>,
	deps: TeamWiringDeps,
	personKey: (actor: AccessActorV1) => string | undefined,
	kit: TeamVersionDeps['kit']
): (context: CommandContext) => Promise<TeamVersionV1[]> {
	const auth = deps.auth as { accountFor?(person: string): { members: MemberPages } };
	const team = createTeamVersions({
		store: deps.store,
		workspace: deps.scope.workspace.id,
		kit,
		personKey,
		roster: (person) => {
			const access = auth.accountFor?.(person);
			if (!access) return undefined;
			return (async () => {
				const roster = new Map<string, MemberRoleV1>();
				for (let offset = 0, total = 1; offset < total; offset += 200) {
					const page = await access.members({ limit: 200, offset });
					for (const each of page.people) roster.set(each.id, each.role);
					total = page.total;
				}
				return roster;
			})();
		},
		appCheck: deps.appCheck,
		kitAllowList: deps.kitAllowList,
		deploymentInstances: () => (deps.deployment?.apps ?? []).map((app) => app.instance),
	});
	for (const command of team.commands) byName.set(command.name, command);
	return (context) => {
		const person = personKey(context.actor as AccessActorV1);
		if (person === undefined) return Promise.resolve([]);
		const membership = deps.scope.membershipOf(context);
		const role = membership.mode === 'provider' ? membership.members.get(person) : 'owner';
		return team.visibleTo(person, role === 'owner' || role === 'admin');
	};
}
