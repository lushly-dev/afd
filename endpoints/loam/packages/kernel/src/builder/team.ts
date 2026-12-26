/**
 * @fileoverview The browser's half of team publication (phase 7 specification, 10.1 to 10.5; D206, D211, D223; step
 * 11): `app-publish-team`, which marks a self version offered and sends `app-version-offer`; `app-team-list`, read from
 * the copy; the browser's definitions of `app-publish-approve`, `-decline`, `-withdraw`, `app-revoke` (step 13) and
 * `app-version-files`, which phase 6's `route()` sends to the server on the hosted lane and which answer
 * `APP_TEAM_UNAVAILABLE` anywhere else; the copy's settle and its notices; and the `publication` an artifact's reads
 * show, read from the versions and the copy.
 *
 * In the builder's chunk, beside step 4's commands, so no chunk loaded before the builder pays for it.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { type DataAdapter, runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import { regex as zRegex } from 'zod/mini';
import type { LoamKernelErrorCode } from '../errors.js';
import { canonicalJson, type TeamVersionV1 } from '../trust-records.js';
import type { ArtifactKit } from './artifacts.js';
import {
	type AppPublicationStateV1,
	ARTIFACT_ID_PATTERN,
	ARTIFACT_VERSION_TABLE,
	artifactVersionRecordId,
	type StoredAppArtifactV1,
	type StoredAppVersionV1,
	TEAM_LIMITS,
	TEAM_REVOKED_TABLE,
	TEAM_VERSION_TABLE,
	type TeamRevokedV1,
	teamVersionKey,
} from './records.js';

/** What the browser's team commands read of the hosted wiring (phase 6's `HostedParts`). */
export interface TeamTransportV1 {
	/** Whether this kernel routes to the hosted server now (live, or a replay of a hosted period). */
	servesPhase4(): boolean;
	send(name: string, input: unknown, context: CommandContext): Promise<CommandResult>;
	/** Whether the copy the store holds is the shell's person's (6.3): another's answers nothing of it. */
	ownCopy(): boolean;
}

export interface TeamCommandDeps {
	store: DataAdapter;
	workspace: string;
	kit: ArtifactKit;
	/** The hosted wiring, once `late/` has built it; undefined off the hosted lane. */
	trust(): TeamTransportV1 | undefined;
	/** The shell's own notice to `person` (phase 4's 10.1), with an action. */
	notice?(
		context: CommandContext,
		person: string,
		fields: Pick<NotificationV1, 'title' | 'tone' | 'action'>
	): Promise<unknown>;
	/** The person the shell is for, whom the settle's notices are for. */
	person(): string | undefined;
	isHostedOwner(person: string | undefined, call: { actor?: unknown }): boolean;
	serial<T>(work: () => Promise<T>): Promise<T>;
	/** The artifact's row when the caller owns it. */
	owned(
		id: string | undefined,
		context: CommandContext
	): Promise<{ row: StoredAppArtifactV1; person: string } | { refusal: CommandResult<never> }>;
	/** A replay's recorded answer for this call (`testing.ts`'s `recordedResult`), and whether a replay runs. */
	internals?:
		| {
				replaying?: boolean;
				recordedResult?(traceId: string | undefined): CommandResult | undefined;
		  }
		| undefined;
	/** Step 13 (10.5): a version's `offered` mark was written, so a stop standing may now hold its self install. */
	offered?(): Promise<void>;
}

const EXPOSE = Object.freeze({ palette: true, agent: true, mcp: false, cli: false });
const ID_JSON: JsonSchema = { type: 'string', pattern: ARTIFACT_ID_PATTERN.source };
const VERSION_JSON = {
	type: 'integer',
	minimum: 1,
	maximum: Number.MAX_SAFE_INTEGER,
} as JsonSchema;
/** The Team view: every team notice's action (10.5), never a human or owner command. */
const TEAM_VIEW = Object.freeze({
	command: 'section-open',
	label: 'Open Team',
	input: { section: 'builder', path: 'team' },
});
const TEAM_STATES = ['pending', 'approved', 'declined', 'withdrawn', 'revoked'] as const;

/**
 * An artifact's `publication`, read (10.1): `team` while the copy holds an approved version of it that is not revoked;
 * else `self` while a version of it is not revoked, here or in the copy; else `revoked` when it has versions; else
 * `none`.
 */
export function publicationOf(
	local: readonly Pick<StoredAppVersionV1, 'version' | 'revoked'>[],
	copy: readonly TeamVersionV1[]
): AppPublicationStateV1 {
	if (copy.some((row) => row.approval.state === 'approved' && !row.revoked)) return 'team';
	const revoked = new Set(copy.filter((row) => row.revoked).map((row) => row.version));
	if (
		local.some((row) => !row.revoked && !revoked.has(row.version)) ||
		copy.some((row) => !row.revoked)
	)
		return 'self';
	return local.length > 0 || copy.length > 0 ? 'revoked' : 'none';
}

/** The browser's team commands, the copy's reads and its settle. */
export function createTeamCommands(deps: TeamCommandDeps) {
	const { store, workspace, kit } = deps;
	const { z } = kit;
	const REASON_JSON = {
		type: 'string',
		minLength: 1,
		maxLength: TEAM_LIMITS.reasonChars,
	} as JsonSchema;
	const fail = (
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		details?: Record<string, unknown>
	): CommandResult<never> =>
		kit.kernelFailure(code, message, suggestion, details ? { details } : {});
	/** The hosted wiring, on the hosted lane only (10.1's lane). */
	const hosted = (): TeamTransportV1 | undefined => {
		const trust = deps.trust();
		return trust?.servesPhase4() ? trust : undefined;
	};
	const unavailable = (): CommandResult<never> =>
		fail(
			'APP_TEAM_UNAVAILABLE',
			'Team publication is the hosted workspace’s: this shell has no other person to offer an app to',
			'Publish to yourself with app-publish, or use the hosted workspace'
		);

	/**
	 * The rows the store holds of this workspace, whoever's copy they are. The table is keyed by `<workspace>/<id>`, which
	 * the store gives back as the row's `id`, so each row gets the server's own id again.
	 */
	const stored = async (): Promise<TeamVersionV1[]> => {
		// What this browser knows revoked (`app_team_revoked`, step 13) shows revoked before a snapshot holds it.
		const [rows, revoked] = await Promise.all([
			store.list<TeamVersionV1>(TEAM_VERSION_TABLE),
			store.list<TeamRevokedV1>(TEAM_REVOKED_TABLE),
		]);
		const known = new Map(
			revoked.data
				.filter((row) => row.workspace === workspace)
				.map((row) => [teamVersionKey(workspace, row.artifact, row.version), row])
		);
		return rows.data
			.filter((row) => row.workspace === workspace)
			.map((row) => {
				const told = known.get(teamVersionKey(workspace, row.artifact, row.version));
				return {
					...row,
					id: `${row.artifact}/${row.version}`,
					...(row.revoked || told === undefined
						? {}
						: { revoked: { by: told.by ?? '', at: told.at, reason: told.reason ?? '' } }),
				};
			});
	};
	/**
	 * The copy of team versions `app-team-list` answers (10.1): what the server let this person see, by its last settle;
	 * none while the store holds another person's (6.3), as phase 6's copied reads answer, until the settle replaces it.
	 * The person's own artifacts' rules (`publication`, the delete and the pruning guards) read every row held of the
	 * artifact, which names nothing of another's and keeps a guard rather than drop it.
	 */
	const copy = async (): Promise<TeamVersionV1[]> => (deps.trust()?.ownCopy() ? stored() : []);
	const copyOf = async (artifact: string): Promise<TeamVersionV1[]> =>
		(await stored()).filter((row) => row.artifact === artifact);

	// The registry checks the schema before any handler runs, so off the hosted lane an input it refuses is
	// `VALIDATION_ERROR` before `APP_TEAM_UNAVAILABLE` (the specification's 14.x note on 10.4).
	const idSchema = z.string().check(zRegex(ARTIFACT_ID_PATTERN));
	const targetInput = z.strictObject({
		artifact: idSchema,
		version: z.number().check(z.int(), z.minimum(1)),
	});
	/** `baseline`: the version the owner's review compared the offer with, by `app-version-files` (5.5). */
	const approveInput = z.strictObject({
		artifact: idSchema,
		version: z.number().check(z.int(), z.minimum(1)),
		baseline: z.optional(z.number().check(z.int(), z.minimum(1))),
	});
	const declineInput = z.strictObject({
		artifact: idSchema,
		version: z.number().check(z.int(), z.minimum(1)),
		reason: z.string().check(z.minLength(1), z.maxLength(TEAM_LIMITS.reasonChars)),
	});
	const revokeInput = z.strictObject({
		artifact: idSchema,
		version: z.optional(z.number().check(z.int(), z.minimum(1))),
		reason: z.string().check(z.minLength(1), z.maxLength(TEAM_LIMITS.reasonChars)),
	});
	const listInput = z.strictObject({ state: z.optional(z.enum(TEAM_STATES)) });
	const targetJson = (more: Record<string, JsonSchema> = {}, required = true): JsonSchema =>
		({
			type: 'object',
			properties: { artifact: ID_JSON, version: VERSION_JSON, ...more },
			required: ['artifact', 'version', ...(required ? Object.keys(more) : [])],
			additionalProperties: false,
		}) as JsonSchema;

	// ─── app-publish-team ───────────────────────────────────────────────────────

	const appPublishTeam = kit.define<
		typeof targetInput,
		{ version: TeamVersionV1; existing?: true }
	>({
		name: 'app-publish-team',
		title: 'Offer an app version to the team',
		description:
			"Offer one of your own published versions to the workspace's team: it waits for an owner's approval",
		category: 'builder',
		mutation: true,
		undoable: false,
		executionTime: 'fast',
		expose: EXPOSE,
		input: targetInput,
		jsonSchema: targetJson(),
		async handler(asked, context) {
			const trust = hosted();
			if (!trust) return unavailable();
			// The browser's own checks (10.4's fourth), then the `offered` mark, written before sending and kept (10.5).
			const marked = await deps.serial(async () => {
				const owned = await deps.owned(asked.artifact, context);
				if ('refusal' in owned) return owned;
				const version = await store.get<StoredAppVersionV1>(
					ARTIFACT_VERSION_TABLE,
					artifactVersionRecordId(asked.artifact, asked.version)
				);
				if (!version || version.workspace !== workspace || version.artifact !== asked.artifact)
					return {
						refusal: fail(
							'APP_VERSION_NOT_FOUND',
							`'${owned.row.instance}' has no version ${asked.version}`,
							'List its versions with app-version-list'
						),
					};
				if (
					version.revoked ||
					(await copyOf(asked.artifact)).some((row) => row.version === asked.version && row.revoked)
				)
					return {
						refusal: fail(
							'APP_VERSION_REVOKED',
							`Version ${asked.version} of '${owned.row.instance}' was revoked`,
							'Publish a fixed version to yourself with app-publish and offer that one'
						),
					};
				const offer = {
					artifact: asked.artifact,
					version: asked.version,
					files: { ...version.files },
					changelog: version.changelog,
				};
				// D206: the transport body's canonical JSON within the server's default `request_body_bytes`: the envelope
				// `send` posts, with the workspace's scope alone, which this call sends below.
				const person = deps.person();
				const body = canonicalJson({
					command: 'app-version-offer',
					input: offer,
					scope: { workspace },
					...(person !== undefined ? { person } : {}),
				});
				if (new TextEncoder().encode(body).length > TEAM_LIMITS.bodyBytes)
					return { refusal: tooLarge() };
				if (!version.offered) {
					const { summary } = await runBatch(store, [
						{ op: 'remove', table: ARTIFACT_VERSION_TABLE, id: version.id },
						{
							op: 'put',
							table: ARTIFACT_VERSION_TABLE,
							id: version.id,
							data: { ...version, offered: true },
						},
					]);
					if (summary.failed > 0)
						throw new Error(`The store could not mark version ${version.version} offered`);
				}
				return { offer };
			});
			if ('refusal' in marked) return marked.refusal;
			// A stop standing now holds the self install of a version this browser offered, from the mark on (10.5).
			await deps.offered?.();
			// A replay takes the server's answer from this call's own entry, never a server (10.3's replay).
			if (deps.internals?.replaying === true) {
				const recorded = deps.internals.recordedResult?.(context.traceId);
				return (
					(recorded as CommandResult<{ version: TeamVersionV1 }> | undefined) ??
					kit.kernelFailure(
						'REPLAY_NOT_RECORDED',
						"The journal does not record 'app-publish-team' under this call, so the replay does not run it",
						'Replay the whole journal the session recorded'
					)
				);
			}
			const answer = (await trust.send('app-version-offer', marked.offer, {
				...context,
				scope: { workspace },
			})) as CommandResult<{
				version: TeamVersionV1;
				existing?: true;
			}>;
			// A server configured below the default answers `413 REQUEST_TOO_LARGE` (10.4's fourth).
			return !answer.success && answer.error?.code === 'REQUEST_TOO_LARGE' ? tooLarge() : answer;
		},
	});
	const tooLarge = (): CommandResult<never> =>
		fail(
			'APP_TOO_LARGE_FOR_TEAM',
			'This version is over what an offer to the team carries (1 MiB of files)',
			'Make the app smaller, below 1 MiB of files, and publish a new version to yourself first',
			{ max: TEAM_LIMITS.bodyBytes }
		);

	// ─── the commands the server answers ────────────────────────────────────────

	/** A command phase 6's `route()` sends on the hosted lane: anywhere else it is `APP_TEAM_UNAVAILABLE`. */
	const served = (
		name: string,
		title: string,
		description: string,
		mutation: boolean,
		input: unknown = targetInput,
		jsonSchema = targetJson()
	): ZodCommandDefinition =>
		kit.define<typeof declineInput, unknown>({
			name,
			title,
			description,
			category: 'builder',
			mutation,
			...(mutation ? { undoable: false } : {}),
			executionTime: 'fast',
			expose: EXPOSE,
			input: input as typeof declineInput,
			jsonSchema,
			// On the hosted lane `route()` sends it before this runs; the server reads the caller and the record (10.4).
			handler: (input, context) => {
				const trust = hosted();
				return trust ? trust.send(name, input, context) : Promise.resolve(unavailable());
			},
		}) as unknown as ZodCommandDefinition;

	/**
	 * `app-revoke` (10.3, 10.6; step 13): an owner's, sent on the hosted lane by `route()`, which writes its answer's
	 * revocations here and stops their installs before it answers (the builder's `afterAnswer`).
	 */
	const appRevoke = kit.define<typeof revokeInput, unknown>({
		name: 'app-revoke',
		title: 'Revoke a team version',
		description:
			"An owner's revocation of an approved team version, or of every live one of an app, with a reason: every install of it stops",
		category: 'builder',
		mutation: true,
		destructive: true,
		undoable: false,
		executionTime: 'fast',
		expose: EXPOSE,
		input: revokeInput,
		jsonSchema: {
			type: 'object',
			properties: { artifact: ID_JSON, version: VERSION_JSON, reason: REASON_JSON },
			required: ['artifact', 'reason'],
			additionalProperties: false,
		} as JsonSchema,
		handler: (input, context) => {
			const trust = hosted();
			return trust ? trust.send('app-revoke', input, context) : Promise.resolve(unavailable());
		},
	});

	// ─── app-team-list ──────────────────────────────────────────────────────────

	const appTeamList = kit.define<typeof listInput, { versions: TeamVersionV1[] }>({
		name: 'app-team-list',
		title: "List the team's app versions",
		description:
			"The workspace's team app versions you can see, newest offer first: approved ones, and your own and, for an owner, every offer; content from each artifact",
		category: 'builder',
		mutation: false,
		executionTime: 'instant',
		expose: EXPOSE,
		input: listInput,
		jsonSchema: {
			type: 'object',
			properties: { state: { type: 'string', enum: [...TEAM_STATES] } },
			additionalProperties: false,
		} as JsonSchema,
		async handler(input) {
			if (!hosted()) return unavailable();
			const { state } = input;
			const versions = (await copy())
				.filter((row) =>
					state === undefined
						? true
						: state === 'revoked'
							? row.revoked !== undefined
							: !row.revoked && row.approval.state === state
				)
				.sort((a, b) =>
					a.offeredAt === b.offeredAt ? (a.id < b.id ? 1 : -1) : a.offeredAt < b.offeredAt ? 1 : -1
				)
				.map((row) => structuredClone(row));
			return kit.success({ versions });
		},
	});

	// ─── the copy's settle and its notices (10.5) ───────────────────────────────

	/**
	 * The settle's part (10.5): the batch operations that replace this workspace's copy with `rows`, and its notices once
	 * written, which name the instance id and version number alone.
	 */
	async function settle(
		rows: readonly unknown[]
	): Promise<{ ops: TypedBatchOperation[]; done(context: CommandContext): Promise<void> }> {
		// Every row held, whoever's, as the settle replaces them all; notices only when the copy was this person's already,
		// as a changed person's copy is new to the shell, not news (10.5).
		const before = await stored();
		const notify = deps.trust()?.ownCopy() === true;
		const next = (rows as TeamVersionV1[]).filter((row) => row.workspace === workspace);
		const idOf = (row: TeamVersionV1) => teamVersionKey(workspace, row.artifact, row.version);
		const ops: TypedBatchOperation[] = [
			...before.map((row) => ({ op: 'remove' as const, table: TEAM_VERSION_TABLE, id: idOf(row) })),
			...next.map((row) => ({
				op: 'put' as const,
				table: TEAM_VERSION_TABLE,
				id: idOf(row),
				data: row as unknown as Record<string, unknown>,
			})),
		];
		return {
			ops,
			async done(context) {
				const person = deps.person();
				if (!person || !deps.notice || !notify) return;
				const owner = deps.isHostedOwner(person, context);
				const held = new Map(before.map((row) => [row.id, row]));
				for (const row of next) {
					const was = held.get(row.id);
					const name = `${row.instance} version ${row.version}`;
					const told = (title: string, tone: NotificationV1['tone']) =>
						deps.notice?.(context, person, { title, tone, action: { ...TEAM_VIEW } });
					if (
						owner &&
						row.approval.state === 'pending' &&
						(was?.approval.state !== 'pending' || was.offeredAt !== row.offeredAt)
					)
						await told(`${name} waits for an owner's approval`, 'info');
					if (row.publishedBy !== person) continue;
					if (row.revoked && !was?.revoked) await told(`${name} was revoked`, 'warning');
					else if (
						(row.approval.state === 'approved' || row.approval.state === 'declined') &&
						was?.approval.state !== row.approval.state
					)
						await told(
							`${name} was ${row.approval.state}`,
							row.approval.state === 'approved' ? 'success' : 'warning'
						);
				}
			},
		};
	}

	return {
		commands: [
			appPublishTeam,
			served(
				'app-publish-approve',
				'Approve a team version',
				"An owner's approval of a version offered to the team, of its exact digest: every member may then install it",
				true,
				approveInput,
				targetJson({ baseline: VERSION_JSON }, false)
			),
			served(
				'app-publish-decline',
				'Decline a team version',
				"An owner's decline of a version offered to the team, with a reason",
				true,
				declineInput,
				targetJson({ reason: REASON_JSON })
			),
			served(
				'app-publish-withdraw',
				'Withdraw a team offer',
				'Withdraw your own version offered to the team while it waits for an owner',
				true
			),
			appRevoke,
			appTeamList,
			served(
				'app-version-files',
				"Read a team version's files",
				"A team version's files, bundles and check report: an approved one for every member, any for its publisher and the owners",
				false
			),
		] as unknown as ZodCommandDefinition[],
		stored,
		copyOf,
		settle,
		hosted,
	};
}

export type TeamCommands = ReturnType<typeof createTeamCommands>;
