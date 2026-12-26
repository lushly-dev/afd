/**
 * @fileoverview Revocation in the browser (phase 7 specification, 10.5, 10.6; D207, D225; step 13): which installs stop
 * and why, `app-revoke-self`, `app-revoke`'s answer written here before it answers, the copy's settle's revocation and
 * its notices to installers, and a refused snapshot's stop (`APP_TEAM_STALE`).
 *
 * An install stops, and its commands stay registered and refuse, when `app_team_revoked` or the copy holds its version
 * revoked, a self version is revoked here, or a team install's version is not approved in the copy (`APP_VERSION_REVOKED`);
 * or, while a refused snapshot's stop stands, for a team install or a self install of a version this browser tried to
 * offer (`APP_TEAM_STALE`). The rules read the store's state, not a change, so each load, settle and answer applies them
 * alike, and an install whose state turns live again is loaded live again.
 *
 * In the builder's chunk, beside step 12's install.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { type DataAdapter, runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import { regex as zRegex } from 'zod/mini';
import type { AppsRuntime } from '../apps-runtime.js';
import type { LoamKernelErrorCode } from '../errors.js';
import type { TeamVersionV1 } from '../trust-records.js';
import type { ArtifactKit } from './artifacts.js';
import {
	ARTIFACT_ID_PATTERN,
	ARTIFACT_INSTALL_TABLE,
	ARTIFACT_VERSION_TABLE,
	type ArtifactInstallV1,
	artifactVersionRecordId,
	SELF_REVOKED_TABLE,
	type StoredAppArtifactV1,
	type StoredAppVersionV1,
	TEAM_LIMITS,
	TEAM_REVOKED_TABLE,
	TEAM_STALE_TABLE,
	TEAM_VERSION_TABLE,
	type TeamRevokedV1,
	type TeamStaleV1,
	teamVersionKey,
} from './records.js';
import { type AppVersionShownV1, shownVersion, type VersionCommands } from './versions.js';

export interface RevokeDeps {
	store: DataAdapter;
	workspace: string;
	kit: ArtifactKit;
	apps(): AppsRuntime;
	/** The person the shell is for, whose installs stop and whom the installers' notices are for. */
	person(): string | undefined;
	/** The copy the store holds of this workspace, whoever's (`team.ts`'s `stored`). */
	teamRows(): Promise<TeamVersionV1[]>;
	/** Whether the copy the store holds is the shell's person's (6.3): another's change is not news. */
	ownCopy(): boolean;
	versions: Pick<VersionCommands, 'installedFor'>;
	/** `artifacts.ts`'s `serial`, which `app-install`'s final write holds too. */
	serial<T>(work: () => Promise<T>): Promise<T>;
	/** Step 12's `loam-team-installs:<workspace>` lock, which the final write and the settle hold. */
	teamLock<T>(work: () => Promise<T>): Promise<T>;
	owned(
		id: string | undefined,
		context: CommandContext
	): Promise<{ row: StoredAppArtifactV1; person: string } | { refusal: CommandResult<never> }>;
	notice?(
		context: CommandContext,
		person: string,
		fields: Pick<NotificationV1, 'title' | 'tone' | 'action'>
	): Promise<unknown>;
	/** Whether a replay runs, and its recorded answer for a call (`testing.ts`'s `recordedResult`). */
	internals?:
		| {
				replaying?: boolean;
				recordedResult?(traceId: string | undefined): CommandResult | undefined;
		  }
		| undefined;
}

const EXPOSE = Object.freeze({ palette: true, agent: true, mcp: false, cli: false });
const ID_JSON: JsonSchema = { type: 'string', pattern: ARTIFACT_ID_PATTERN.source };
const VERSION_JSON = {
	type: 'integer',
	minimum: 1,
	maximum: Number.MAX_SAFE_INTEGER,
} as JsonSchema;
/** The Team view, every team notice's action (10.5). */
const TEAM_VIEW = Object.freeze({
	command: 'section-open',
	label: 'Open Team',
	input: { section: 'builder', path: 'team' },
});
/** The codes a stop answers (10.5, 10.6). */
const STOPS: ReadonlySet<string> = new Set(['APP_VERSION_REVOKED', 'APP_TEAM_STALE']);

export function createRevocation(deps: RevokeDeps) {
	const { store, workspace, kit } = deps;
	const { z } = kit;
	const fail = (
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		details?: Record<string, unknown>
	): CommandResult<never> =>
		kit.kernelFailure(code, message, suggestion, details ? { details } : {});
	const revokedStop = (instance: string, version: number): CommandResult<never> =>
		fail(
			'APP_VERSION_REVOKED',
			`Version ${version} of '${instance}' was revoked, so it no longer runs`,
			'Install the newest approved version with app-install, or uninstall it with app-uninstall',
			{ version }
		);
	const staleStop = (): CommandResult<never> =>
		fail(
			'APP_TEAM_STALE',
			"Loam could not refresh the team's apps, so they do not run until it can",
			'Reload the page; if it persists, ask an operator'
		);
	/** The stamp of the last refusal, lifted or not. */
	const staleStamp = async (): Promise<TeamStaleV1 | undefined> =>
		(await store.get<TeamStaleV1>(TEAM_STALE_TABLE, workspace)) ?? undefined;
	/** The stop standing now. */
	const staleRow = async (): Promise<TeamStaleV1 | undefined> => {
		const row = await staleStamp();
		return row?.lifted ? undefined : row;
	};
	const revokedHere = async (artifact: string, version: number): Promise<boolean> =>
		Boolean(await store.get(TEAM_REVOKED_TABLE, teamVersionKey(workspace, artifact, version)));

	/**
	 * Why `row` stops (10.5, 10.6), or undefined while it runs: `local` is the self version's row when the caller has read
	 * it already.
	 */
	async function stopOf(
		row: ArtifactInstallV1,
		instance: string,
		local?: StoredAppVersionV1
	): Promise<CommandResult<never> | undefined> {
		// Read by key: each call through the install's port reads this (`stopNow`).
		const held = await store.get<TeamVersionV1>(
			TEAM_VERSION_TABLE,
			teamVersionKey(workspace, row.artifact, row.version)
		);
		const revoked = held?.revoked !== undefined || (await revokedHere(row.artifact, row.version));
		const stale = (await staleRow()) !== undefined;
		if (row.audience === 'team') {
			if (revoked) return revokedStop(instance, row.version);
			if (stale) return staleStop();
			return held?.approval.state === 'approved' ? undefined : revokedStop(instance, row.version);
		}
		const version =
			local ??
			(await store.get<StoredAppVersionV1>(
				ARTIFACT_VERSION_TABLE,
				artifactVersionRecordId(row.artifact, row.version)
			));
		if (revoked || version?.revoked) return revokedStop(instance, row.version);
		return stale && version?.offered ? staleStop() : undefined;
	}

	/**
	 * Apply each install's stop to what the apps runtime holds (10.6): a newly stopped one stops, at once for the
	 * versions `now` names (the revoking browser's), else its running calls finish; one whose state turned live again
	 * loads live again. One at a time, each reading the store after the last applied its own, so an earlier read never
	 * undoes a later stop.
	 */
	let reconciling: Promise<void> = Promise.resolve();
	function reconcile(now: ReadonlySet<string> = new Set()): Promise<void> {
		const run = reconciling.then(() => reconcileNow(now));
		reconciling = run.catch(() => undefined);
		return run;
	}

	/**
	 * `reconcile`, then word of a revocation saved here to the automations' executors, this tab's own included (#5991): its
	 * app has stopped by then, so that one leaves the automation on for the person's other devices, and a stop that fails
	 * still tells the rest. It names no version and never throws, so it neither fails nor delays the revocation.
	 */
	async function stopAndTell(saved: boolean, now?: ReadonlySet<string>): Promise<void> {
		try {
			await reconcile(now);
		} finally {
			if (saved && !deps.internals?.replaying) tell();
		}
	}
	/** On the channel `automations/automation-executor.ts` listens on, named here as the builder imports nothing of it. */
	function tell(): void {
		try {
			const channel = new BroadcastChannel(`loam-automations:${workspace}`);
			try {
				channel.postMessage('revoked');
			} finally {
				channel.close();
			}
		} catch {
			// An executor reads again when its tab is next shown, and before every claim.
		}
	}

	async function reconcileNow(now: ReadonlySet<string>): Promise<void> {
		const apps = deps.apps();
		if (!apps.stopArtifact || !apps.installArtifact) return;
		const specs = await deps.versions.installedFor(() => deps.person());
		const loaded = new Map(apps.summaries().map((app) => [app.instance, app]));
		for (const spec of specs) {
			const app = loaded.get(spec.instance);
			if (!app) continue;
			const was = app.state === 'refused' ? app.error?.code : undefined;
			const at = now.has(teamVersionKey(workspace, spec.artifact, spec.version));
			if (spec.stopped) {
				if (was !== spec.stopped.error?.code || at)
					apps.stopArtifact(spec.instance, spec.artifact, spec.stopped, at);
			} else if (was !== undefined && STOPS.has(was)) apps.installArtifact(spec);
		}
		// One another window replaced or removed is no install's row here: it is asked itself.
		for (const app of loaded.values())
			if (app.error?.code === 'APP_VERSION_NOT_FOUND') await apps.recheckArtifact?.(app.instance);
	}

	/** Add `rows` to `app_team_revoked` (only ever added to), as batch operations, each at its revocation's time. */
	async function revokedOps(
		rows: readonly Pick<TeamVersionV1, 'artifact' | 'version' | 'revoked'>[]
	): Promise<TypedBatchOperation[]> {
		const ops: TypedBatchOperation[] = [];
		for (const row of rows) {
			const key = teamVersionKey(workspace, row.artifact, row.version);
			if (await store.get(TEAM_REVOKED_TABLE, key)) continue;
			const body: TeamRevokedV1 = {
				id: key,
				workspace,
				artifact: row.artifact,
				version: row.version,
				at: row.revoked?.at ?? '',
				by: row.revoked?.by ?? '',
				reason: row.revoked?.reason ?? '',
			};
			ops.push({
				op: 'put',
				table: TEAM_REVOKED_TABLE,
				id: key,
				data: body as unknown as Record<string, unknown>,
			});
		}
		return ops;
	}

	// ─── app-revoke's answer (10.3, 10.6) ───────────────────────────────────────

	/**
	 * `route()`'s after-answer hook for `app-revoke`: its answer is the server's, or in a replay its own entry's recorded
	 * one, never a server's (10.3); then the versions it revoked join `app_team_revoked`, and their installs here stop at
	 * once, whatever the answer's `generation`.
	 */
	async function afterAnswer(
		name: string,
		_input: unknown,
		context: CommandContext,
		send: () => Promise<CommandResult>
	): Promise<CommandResult> {
		const result =
			deps.internals?.replaying === true
				? (deps.internals.recordedResult?.(context.traceId) ??
					fail(
						'REPLAY_NOT_RECORDED',
						`The journal does not record '${name}' under this call, so the replay does not run it`,
						'Replay the whole journal the session recorded'
					))
				: await send();
		if (name === 'app-revoke' && result.success) await revoked(result);
		return result;
	}

	/** Write the versions `result` revoked here, and stop their installs at once (10.6's revoking browser). */
	async function revoked(result: CommandResult): Promise<void> {
		const versions = ((result.data as { versions?: unknown } | undefined)?.versions ??
			[]) as TeamVersionV1[];
		const named = versions.filter(
			(row) =>
				row?.workspace === workspace &&
				typeof row.artifact === 'string' &&
				Number.isSafeInteger(row.version)
		);
		if (named.length === 0) return;
		const saved = await deps.teamLock(async () => {
			const ops = await revokedOps(named);
			if (ops.length === 0) return false;
			const { summary } = await runBatch(store, ops);
			if (summary.failed > 0) throw new Error('The store could not record the revocation');
			return true;
		});
		await stopAndTell(
			saved,
			new Set(named.map((row) => teamVersionKey(workspace, row.artifact, row.version)))
		);
	}

	// ─── a refused snapshot's stop (10.5) ───────────────────────────────────────

	const teamStale = {
		/**
		 * When the stop standing now was set, which a refresh reads before it fetches. Each refresh also brings this tab's
		 * installs to the stops the store holds, so a revocation or a lifted stop another tab wrote reaches this one's open
		 * views and palette within a refresh, not at its next own command.
		 */
		async since(): Promise<number | undefined> {
			const row = await staleRow();
			await reconcile();
			return row?.refusedAt;
		},
		/** `trust-record-settle` refused a snapshot for its size: team installs stop until a later one settles. */
		async refused(context: CommandContext): Promise<void> {
			await deps.teamLock(async () => {
				// Each refusal its own stamp, later than the last, so a refresh that read an earlier one never lifts it.
				const before = (await staleStamp())?.refusedAt;
				const at = kit.callNow(context);
				const row: TeamStaleV1 = {
					id: workspace,
					workspace,
					person: deps.person() ?? null,
					refusedAt: before !== undefined && before >= at ? before + 1 : at,
				};
				const { summary } = await runBatch(store, [
					{ op: 'remove', table: TEAM_STALE_TABLE, id: workspace },
					{
						op: 'put',
						table: TEAM_STALE_TABLE,
						id: workspace,
						data: row as unknown as Record<string, unknown>,
					},
				]);
				if (summary.failed > 0) throw new Error('The store could not record the refused snapshot');
			});
			await reconcile();
		},
	};

	// ─── the settle's revocation (10.5's second) ────────────────────────────────

	/**
	 * The settle's part of revocation, read under the team lock before its batch: the snapshot's revoked versions join
	 * `app_team_revoked`, and the stop of a refused snapshot is lifted when this settle's snapshot was fetched after it
	 * (`staleSince`, the stop the refresh read before it fetched). Once written, the installers' notices and the stops.
	 */
	async function settle(
		rows: readonly unknown[],
		staleSince: number | undefined
	): Promise<{ ops: TypedBatchOperation[]; done(context: CommandContext): Promise<void> }> {
		const before = new Map(
			(await deps.teamRows()).map((row) => [`${row.artifact}/${row.version}`, row])
		);
		const notify = deps.ownCopy();
		const next = (rows as TeamVersionV1[]).filter((row) => row.workspace === workspace);
		const ops = await revokedOps(next.filter((row) => row.revoked !== undefined));
		const recorded = ops.length > 0;
		const stale = await staleRow();
		if (stale !== undefined && staleSince !== undefined && stale.refusedAt === staleSince)
			ops.push(
				{ op: 'remove', table: TEAM_STALE_TABLE, id: workspace },
				{ op: 'put', table: TEAM_STALE_TABLE, id: workspace, data: { ...stale, lifted: true } }
			);
		const newly = next.filter(
			(row) => row.revoked !== undefined && !before.get(`${row.artifact}/${row.version}`)?.revoked
		);
		return {
			ops,
			async done(context) {
				// The stops first, so a notice that cannot be written never leaves a revoked install running.
				await stopAndTell(recorded);
				const person = deps.person();
				if (person && notify && deps.notice && newly.length > 0) {
					// Each person with an install naming a newly revoked version, once: the publisher heard already (`team.ts`).
					const installs = (
						await store.list<ArtifactInstallV1>(ARTIFACT_INSTALL_TABLE)
					).data.filter((row) => row.workspace === workspace && row.person === person);
					for (const row of newly) {
						if (row.publishedBy === person) continue;
						if (
							!installs.some(
								(each) => each.artifact === row.artifact && each.version === row.version
							)
						)
							continue;
						await deps.notice(context, person, {
							title: `${row.instance} version ${row.version} was revoked`,
							tone: 'warning',
							action: { ...TEAM_VIEW },
						});
					}
				}
			},
		};
	}

	// ─── app-revoke-self (10.2's last row) ──────────────────────────────────────

	const revokeSelfInput = z.strictObject({
		artifact: z.string().check(zRegex(ARTIFACT_ID_PATTERN)),
		version: z.number().check(z.int(), z.minimum(1)),
		reason: z.string().check(z.minLength(1), z.maxLength(TEAM_LIMITS.reasonChars)),
	});

	const appRevokeSelf = kit.define<typeof revokeSelfInput, { version: AppVersionShownV1 }>({
		name: 'app-revoke-self',
		title: 'Revoke your own app version',
		description:
			'Revoke a version you published to yourself: every install of it in this browser stops, yours included',
		category: 'builder',
		mutation: true,
		destructive: true,
		undoable: false,
		executionTime: 'fast',
		expose: EXPOSE,
		input: revokeSelfInput,
		jsonSchema: {
			type: 'object',
			properties: {
				artifact: ID_JSON,
				version: VERSION_JSON,
				reason: { type: 'string', minLength: 1, maxLength: TEAM_LIMITS.reasonChars },
			},
			required: ['artifact', 'version', 'reason'],
			additionalProperties: false,
		} as JsonSchema,
		async handler(input, context) {
			const reason = input.reason.trim();
			if (reason.length === 0)
				return fail(
					'VALIDATION_ERROR',
					'A revocation needs a reason',
					'Say why it is revoked, in 1 to 500 characters'
				);
			const done = await deps.serial(async () => {
				const owned = await deps.owned(input.artifact, context);
				if ('refusal' in owned) return owned;
				const version = await store.get<StoredAppVersionV1>(
					ARTIFACT_VERSION_TABLE,
					artifactVersionRecordId(input.artifact, input.version)
				);
				if (!version || version.workspace !== workspace || version.artifact !== input.artifact)
					return {
						refusal: fail(
							'APP_VERSION_NOT_FOUND',
							`'${owned.row.instance}' has no version ${input.version}`,
							'List its versions with app-version-list'
						),
					};
				const held = (await deps.teamRows()).find(
					(row) => row.artifact === input.artifact && row.version === input.version
				);
				const name = `Version ${input.version} of '${owned.row.instance}'`;
				if (version.revoked || held?.revoked || (await revokedHere(input.artifact, input.version)))
					return {
						refusal: fail(
							'APP_VERSION_NOT_REVOCABLE',
							`${name} is revoked already`,
							'Publish a fixed version with app-publish'
						),
					};
				// An offer whose answer this browser never heard may stand on the server: its state decides (10.2).
				if (version.offered && !held)
					return {
						refusal: fail(
							'APP_VERSION_NOT_REVOCABLE',
							`${name} was offered to the team, and Loam has not heard what became of the offer`,
							'Offer it again with app-publish-team to learn its state, and withdraw it with app-publish-withdraw if it waits'
						),
					};
				if (held?.approval.state === 'pending')
					return {
						refusal: fail(
							'APP_VERSION_NOT_REVOCABLE',
							`${name} waits for an owner's approval`,
							'Withdraw it first with app-publish-withdraw'
						),
					};
				if (held?.approval.state === 'approved')
					return {
						refusal: fail(
							'APP_VERSION_NOT_REVOCABLE',
							`${name} is approved for the team, so an owner revokes it`,
							'Ask an owner to revoke it with app-revoke'
						),
					};
				const revokedAt = new Date(kit.callNow(context)).toISOString();
				const next: StoredAppVersionV1 = {
					...version,
					revoked: {
						by: owned.person,
						at: revokedAt,
						reason,
					},
				};
				const key = teamVersionKey(workspace, input.artifact, input.version);
				const { summary } = await runBatch(store, [
					{ op: 'remove', table: ARTIFACT_VERSION_TABLE, id: version.id },
					{
						op: 'put',
						table: ARTIFACT_VERSION_TABLE,
						id: version.id,
						data: next as unknown as Record<string, unknown>,
					},
					{
						op: 'put',
						table: SELF_REVOKED_TABLE,
						id: key,
						data: {
							id: key,
							workspace,
							owner: owned.person,
							artifact: input.artifact,
							version: input.version,
							at: revokedAt,
						},
					},
				]);
				if (summary.failed > 0)
					throw new Error(`The store could not revoke version ${input.version}`);
				return { version: next };
			});
			if ('refusal' in done) return done.refusal;
			// The author's own install of it stops here at once (10.6).
			await stopAndTell(true, new Set([teamVersionKey(workspace, input.artifact, input.version)]));
			return kit.success(
				{ version: shownVersion(done.version) },
				{ reasoning: `Revoked version ${input.version}` }
			);
		},
	});

	/** Whether a refused snapshot's stop stands now (10.5), which `app-install`'s final write reads. */
	const isStale = async (): Promise<boolean> => (await staleRow()) !== undefined;

	return {
		commands: [appRevokeSelf] as unknown as ZodCommandDefinition[],
		stopOf,
		reconcile,
		afterAnswer,
		teamStale,
		settle,
		isStale,
	};
}

export type Revocation = ReturnType<typeof createRevocation>;
