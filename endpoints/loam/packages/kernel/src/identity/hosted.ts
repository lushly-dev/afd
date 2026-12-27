/**
 * @fileoverview The kernel's `late-hosted` chunk (phase 6 specification, 6.1, 6.3 and 6.4; D103; step 5; phase 5
 * specification, 10.1): in a hosted `provider` deployment the browser runs server-authoritative trust-record commands
 * on the hosted server and keeps a scoped copy of what the server's records show its person. Loaded in stage B only
 * when the host gives `serverCall`, or when a replay's journal says its deployment was hosted (A5), so a `local` shell
 * and a static `provider` shell never request it (P6-E9).
 *
 * - **Routing (6.1, 10.1.1).** Each routed write keeps its definition, so line 0, the auth gate and the scope
 *   middleware run as in phase 3; only its handler is replaced, checking `isRoutedNow(command, input)` so input-dependent
 *   commands (`setting-set`/`setting-reset` at `workspace`/`project`, `notification-*` on `sntf_*`) route to `serverCall`
 *   while browser-local inputs run locally.
 * - **The agent interface (A6).** An agent's routed write (including nested agent actors on `palette`) is `HUMAN_REQUIRED`
 *   before any request; its reads are the copy's. An agent changes these records over MCP, as its own connected agent.
 * - **The copy (6.3, 10.1.2).** `trust-record-settle` atomically replaces workspace-scoped tables (`project`,
 *   `workspace-app`, `agent-member`, `setting`, `experiment-enablement`, `autonomy`), merges `personCap` and
 *   `personExperiments` into `loam.settings~<person>` preserving all browser-local sections and `'~told'`, replaces only
 *   `sntf_*` rows in `notification` preserving `ntf_*`, and optionally records the one-time migration marker.
 * - **Replay (6.4, A5, 10.1.7).** Routing-version gating preserves pre-step-16 hosted journal replay (version 1 routes
 *   only `ROUTED_WRITES_V1`; version 2 routes all step-16 rules).
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type {
	AnyZodCommandDefinition,
	JsonSchema,
	ZodCommandDefinition,
} from '@lushly-dev/afd-server/define';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { type DataAdapter, runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import type { RecordCache } from '../scope/cache.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { PersonSettingsV1, StoredSettingV1 } from '../scope/phase4-records.js';
import type { ClosedProjectsV1 } from '../scope/project-closed.js';
import type { ProjectV1, ScopeV1, WorkspaceAppV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import { AGENT_MEMBER_TABLE } from '../scope/tables.js';
import {
	canonicalJson,
	HOSTED_TAINT_SOURCES,
	isServerRoutedCall,
	ROUTED_WRITES,
	ROUTED_WRITES_V1,
	SERVER_NOTIFICATION_ID,
	type ServerCallAnswerV1,
	type ServerCallV1,
	TRUST_RECORDS_MAX_BYTES,
	type TrustRecordAgentV1,
	type TrustRecordSettleInputV1,
	type TrustRecordSettleReasonV1,
	type TrustRecordSnapshotV1,
	type TrustRecordUnchangedV1,
} from '../trust-records.js';

export interface HostedDeps {
	store: DataAdapter;
	scope: {
		workspace: { id: string };
		projects: RecordCache<ProjectV1>;
		workspaceApps: RecordCache<WorkspaceAppV1>;
		/** The names the server told of, beside the projects it did (#5769). */
		closed?: ScopeRuntime['closed'];
		active(): ScopeV1;
	};
	/** The kernel's `agent-member` cache, reloaded after a settle (phase 3 specification, 8). */
	agents: { load(store: DataAdapter): Promise<void> };
	/** The host's transport (6.1); absent in a replay, which never reaches a server. */
	serverCall?: ServerCallV1 | undefined;
	/** The host's copilot call transport (`POST <base>api/copilot/call`, phase 5, 10.2.5); absent in a replay. */
	copilotCall?: ServerCallV1 | undefined;
	/** Read the copilot session's current taint sources (phase 5, 10.2.5). */
	taintOf?: ((session: string) => Promise<string[]>) | undefined;
	/** Mark `inbox: true` on the settle event when `snapshot.confirmations` updates the copy (10.2.5). */
	noteInbox?: ((context: CommandContext) => void) | undefined;
	/** Boot's own: never queued, top-level and journaled, which the settle runs as. */
	runBoot(name: string, input: unknown): Promise<{ success: boolean }>;
	replaying(): boolean;
	/** After a call, top-level on the settles' chain, the next call waiting for it (phase 3's 4.4). Never in a replay. */
	follow(job: () => Promise<unknown>): void;
	/** The person the shell is for. */
	person(): string | undefined;
	/** The one function that changes the active scope (phase 2 specification, 3.4). */
	leave(context: CommandContext): void;
	/** The host's notice that its periodic session read ran (phase 3's 4.3): the copy is refreshed with it. */
	watch?: ((listener: () => void) => () => void) | undefined;
	/** The shell's global strip, with its polite live region: a refused copy says so there (6.3, section 16). */
	strip?: ((message: string | null) => void) | undefined;
	/** `loam.limits.journalEntryBytes`: a settle the journal could not keep whole is refused, so a replay never stops at it. */
	journalBytes?: (() => number) | undefined;
	/** Serialize `loam.settings~<person>` read-modify-writes against `settings`'s own write lock (phase 5, 10.1.2). */
	serializeSettings?: (<T>(work: () => Promise<T>) => Promise<T>) | undefined;
	/** Called once the copy's `workspace-app` records are read again: each mounted app opens or closes as they say (#5633). */
	followTrust?: (() => void) | undefined;
	/** Called after a step 16 settle updated settings/experiments so limits and experiment gates reload (10.1.2). */
	onSettled?: (() => Promise<void>) | undefined;
	/** Called when a settled `sntf_*` confirmation first enters the copy (`asked`) or transitions from `pending` to terminal (10.1.2, 10.2.5). */
	onConfirmationSettled?:
		| ((
				state: 'asked' | 'confirmed' | 'declined' | 'withdrawn' | 'expired',
				row: NotificationV1
		  ) => void | Promise<void>)
		| undefined;
	/** Called with every refreshed `snapshot.confirmations` slice to wake locally waiting turns across tabs without double-counting health (10.2.5). */
	onConfirmationsRefreshed?: ((rows: readonly NotificationV1[]) => void) | undefined;
	/**
	 * Phase 7's team copy (its 10.5): the batch operations that replace this workspace's `app_team_version` rows with the
	 * snapshot's, written in the settle's one batch, and what runs once it is written (the shell's notices).
	 */
	team?:
		| ((
				rows: readonly unknown[],
				staleSince?: number
		  ) => Promise<{ ops: TypedBatchOperation[]; done(context: CommandContext): Promise<void> }>)
		| undefined;
	/** Phase 7's step 12: the workspace's team-install lock (its 10.7), held while the settle replaces the team copy. */
	teamLock?: (<T>(work: () => Promise<T>) => Promise<T>) | undefined;
	/**
	 * Phase 7's step 13 (its 10.5): a refused snapshot's stop. `since` reads when the stop standing now was set, which a
	 * refresh reads before it fetches, so only a snapshot fetched after it lifts it; `refused` sets it.
	 */
	teamStale?:
		| { since(): Promise<number | undefined>; refused(context: CommandContext): Promise<void> }
		| undefined;
	/**
	 * Phase 7's step 13 (its 10.3, 10.6): `route()`'s after-answer hook, which answers `app-revoke` from `send`, or in a
	 * replay from its own entry's recorded answer, and writes what that answer revoked before the call answers.
	 */
	afterAnswer?:
		| ((
				name: string,
				input: unknown,
				context: CommandContext,
				send: () => Promise<CommandResult>
		  ) => Promise<CommandResult>)
		| undefined;
	kit: Pick<DocumentKit, 'define' | 'success' | 'kernelFailure' | 'z' | 'callNow'>;
}

export interface HostedParts {
	/** `trust-record-settle`, boot-only: run by this chunk, or re-run by a replay from its entry. */
	settle: ZodCommandDefinition;
	/** A routed write's definition, its handler the server's when `isRoutedNow(name, input)` holds; any other as it is. */
	route(command: AnyZodCommandDefinition): AnyZodCommandDefinition;
	/**
	 * Send `name` to the server as `route()` does, the settle following a changed `generation` (6.1, 6.3): phase 7's
	 * `app-publish-team` sends `app-version-offer` through it (its 10.1).
	 */
	send(name: string, input: unknown, context: CommandContext): Promise<CommandResult>;
	/** Whether the copy the store holds is the shell's person's (6.3), as `fromCopy` reads it. */
	ownCopy(): boolean;
	/** Whether a replay answers `(name, input, context)` from its entry (A5, 10.1.7). */
	recorded(name: string, input?: unknown, context?: CommandContext): boolean;
	/** Whether `(name, input)` skips browser-side preparation: the server decides it, so nothing here reads or writes. */
	routed(name: string, input?: unknown): boolean;
	/** Whether this hosted kernel currently routes step 16's phase 4 trust records (live, or replay version >= 2). */
	servesPhase4(): boolean;
	/** Whether this hosted kernel currently routes browser copilot calls to `api/copilot/call` (live with `copilotCall`, or replay version >= 3). */
	servesCopilot(): boolean;
	/** Whether `(name, input, context)` is a browser copilot call deferred to `POST <base>api/copilot/call` (10.2.5). */
	copilotRouted(name: string, input: unknown, context: CommandContext): boolean;
	/** A6: an agent's routed write, refused `HUMAN_REQUIRED` before line 0, any gate or any request; else undefined. */
	agentRefusal(
		call: CommandContext,
		name: string,
		input?: unknown
	): CommandResult<never> | undefined;
	/** After every call, once its entry is journaled: a change of person settles the copy for the next one (6.3). */
	after(name: string): void;
	/** Stage B's first copy, after phase 3's first `session-settle` and before any queued call (6.3). */
	begin(): Promise<void>;
	/** Connected agents, held in memory for display: phase 3 keeps them in the provider's database (its 9.2). */
	connected(): readonly TrustRecordAgentV1[];
	/** In a replay, `workspace-deployment-apply`'s own: whether the period it begins was hosted and its routing version (A5, 10.1.7). */
	applied(input: unknown): void;
	stop(): void;
}

const routedAllSet: ReadonlySet<string> = new Set(ROUTED_WRITES);
const routedV1Set: ReadonlySet<string> = new Set(ROUTED_WRITES_V1);
/**
 * Phase 7's step 13 (its 10.3): routed calls whose answer `afterAnswer` reads before they answer, live or replayed, so a
 * replay runs them from their own entry's recorded answer, never the recorded path.
 */
const AFTER_ANSWER: ReadonlySet<string> = new Set(['app-revoke']);

/**
 * The thirteen commands a hosted browser's copilot routes to `POST <base>api/copilot/call` (phase 5, 10.2.5):
 * the four agent-callable server writes, the seven server-authoritative reads, and the two `sntf_*` confirmation commands.
 */
export const COPILOT_ROUTED_COMMANDS = Object.freeze([
	'project-create',
	'project-update',
	'project-archive',
	'project-restore',
	'project-list',
	'project-get',
	'workspace-get',
	'workspace-app-list',
	'member-list',
	'agent-member-list',
	'agent-member-get',
	'confirmation-get',
	'confirmation-withdraw',
] as const);

const COPILOT_ALWAYS_ROUTED: ReadonlySet<string> = new Set(
	COPILOT_ROUTED_COMMANDS.filter(
		(name) => name !== 'confirmation-get' && name !== 'confirmation-withdraw'
	)
);
const COPILOT_ROUTED_SET: ReadonlySet<string> = new Set(COPILOT_ROUTED_COMMANDS);
const COPILOT_SESSION_ID = /^cps_[0-9a-f]{16}$/;
const RAISED = Symbol.for('dev.loam/raised');

/** Whether a hosted browser copilot call to `(command, input)` routes to `POST <base>api/copilot/call` (phase 5, 10.2.5). */
export function isCopilotRoutedCall(command: string, input?: unknown): boolean {
	if (COPILOT_ALWAYS_ROUTED.has(command)) return true;
	if (command === 'confirmation-get' || command === 'confirmation-withdraw') {
		const id =
			typeof input === 'object' && input !== null
				? (input as { notification?: unknown }).notification
				: undefined;
		return typeof id === 'string' && SERVER_NOTIFICATION_ID.test(id);
	}
	return false;
}

function copilotSessionOf(context: CommandContext): string | undefined {
	if (context.interface !== 'agent') return undefined;
	const fields = context as CommandContext & {
		parent?: unknown;
		caller?: unknown;
		confirmation?: unknown;
		copilotSession?: unknown;
		trace?: { session?: unknown; delegation?: unknown };
	};
	if (
		fields.parent !== undefined ||
		fields.caller !== undefined ||
		fields.confirmation !== undefined ||
		fields.trace?.delegation !== undefined
	)
		return undefined;
	if (context.actor?.kind !== 'agent' || context.actor.id !== 'copilot') return undefined;
	const session =
		typeof fields.copilotSession === 'string' ? fields.copilotSession : fields.trace?.session;
	return typeof session === 'string' && COPILOT_SESSION_ID.test(session) ? session : undefined;
}

/**
 * Table names kept as string constants here (never imported as values from first-paint or `late-settings`), so the
 * bundler never splits those modules into shared chunks for `late-hosted` (phase 3 specification, 13).
 */
export const COPY_TABLES = Object.freeze({
	project: 'project',
	workspaceApp: 'workspace-app',
	setting: 'setting',
	experiment: 'experiment-enablement',
	autonomy: 'autonomy',
	notification: 'notification',
});

/** Whose copy the store holds and of which generation, in the `settings` table, written in the settle's own batch. */
export const COPY_HOLDER = Object.freeze({ table: 'settings', id: 'loam.trust-records' });

/** Prefix of the per-person one-time migration marker in the `settings` table (phase 5, 10.1.3). */
export const MIGRATION_MARKER_PREFIX = 'loam.trust-records-migrated~';

const AUTONOMY_SECTION = 'loam.autonomy';
const CAP_KEY = 'cap';
const EXPERIMENTS_SECTION = 'loam.experiments';
const TOLD_KEY = '~told';
const EXPERIMENT_ID = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]{0,39}$/;
const AUTONOMY_MODES: ReadonlySet<string> = new Set(['suggest', 'ask', 'act']);

/** The journal's own margin over an entry's input (its context, result and digests), kept under its bound. */
const ENTRY_MARGIN_BYTES = 64 * 1024;

/** Empty snapshot clearing all server-authoritative workspace tables (signed-out or person switch). */
const EMPTY: TrustRecordSnapshotV1 = Object.freeze({
	generation: '',
	projects: [],
	workspaceApps: [],
	agents: [],
	settings: [],
	workspaceExperiments: [],
	autonomy: [],
	personCap: null,
	personExperiments: {},
	confirmations: [],
}) as TrustRecordSnapshotV1;

/** Empty snapshot clearing workspace tables without touching `loam.settings~<person>` (used when migration failed). */
const EMPTY_PRESERVING_PERSON: TrustRecordSnapshotV1 = Object.freeze({
	generation: '',
	projects: [],
	workspaceApps: [],
	agents: [],
	settings: [],
	workspaceExperiments: [],
	autonomy: [],
	confirmations: [],
}) as TrustRecordSnapshotV1;

/** The UTF-8 bytes of `value` as JSON, or none for a value with no JSON form. */
const jsonBytes = (value: unknown): number => {
	try {
		return new TextEncoder().encode(JSON.stringify(value) ?? '').length;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
};

/** A row the copy can hold: an object with a string `id`. */
const row = (value: unknown): value is { id: string } =>
	typeof value === 'object' &&
	value !== null &&
	typeof (value as { id?: unknown }).id === 'string' &&
	(value as { id: string }).id !== '';

function storedOf(entry: unknown): StoredSettingV1 | undefined {
	if (typeof entry !== 'object' || entry === null || !('value' in entry)) return undefined;
	const { value, updatedAt, updatedBy } = entry as Record<string, unknown>;
	return typeof updatedAt === 'number' && typeof updatedBy === 'string'
		? { value, updatedAt, updatedBy }
		: undefined;
}

const isStep16Snapshot = (snapshot: TrustRecordSnapshotV1): boolean =>
	snapshot.settings !== undefined ||
	snapshot.workspaceExperiments !== undefined ||
	snapshot.autonomy !== undefined ||
	snapshot.personCap !== undefined ||
	snapshot.personExperiments !== undefined ||
	snapshot.confirmations !== undefined;

export function createHostedParts(deps: HostedDeps): HostedParts {
	const { kit } = deps;
	const z = kit.z;
	const workspace = deps.scope.workspace.id;
	const workspacePrefix = `${workspace}/`;
	const expSlot = `${workspace}/${EXPERIMENTS_SECTION}`;
	const settingsRecordId = (person: string) => `loam.settings~${person}`;
	const migrationMarkerId = (person: string) => `${MIGRATION_MARKER_PREFIX}${person}`;

	/** The generation the copy was last settled to; undefined before one this page knows of. */
	let generation: string | undefined;
	/**
	 * The snapshot the copy was settled from, or found the same as, since the page loaded: what an `unchanged` answer
	 * stands for (#5992). It is what the copy keeps, and is replaced with it.
	 */
	let last: TrustRecordSnapshotV1 | undefined;
	/** Whether this page's server refused `known`, as one from before #5992 does: not named again until a reload. */
	let older = false;
	/**
	 * The person the copy is for, from its holder record or the last settle: `UNKNOWN` until one is read, so any person the
	 * shell is for settles it first (6.3: one person's copy never serves another).
	 */
	const UNKNOWN = Symbol();
	let heldFor: string | null | typeof UNKNOWN = UNKNOWN;
	let connected: TrustRecordAgentV1[] = [];
	let stopped = false;
	let unwatch: (() => void) | undefined;
	/** Whether stage B's first settle has run: before it, a change of person is that settle's to see. */
	let begun = false;
	/** A settle for a change of person queued or running: one is enough, the person read when it runs. */
	let sessionQueued = false;
	/** In a replay, whether the period the journal is in was hosted, from its last apply (A5); live, always. */
	let replayHosted = false;
	/** What the server last told of the projects closed to the copy's person: undefined before it said, or from an old one. */
	let told: ScopeRuntime['closed'];
	const tell = (closed: ClosedProjectsV1 | null | undefined, person: string | null) => {
		deps.scope.closed = told = closed ? { ...closed, person } : undefined;
	};
	/**
	 * In a replay, the routing version active for the current hosted period (10.1.7): version 1 routes only
	 * `ROUTED_WRITES_V1` (pre-step-16 journals); version 2 routes all step 16 input-aware rules.
	 */
	let replayRoutingVersion = 1;
	const active = () => !deps.replaying() || replayHosted;
	const servesPhase4 = () => active() && (!deps.replaying() || replayRoutingVersion >= 2);
	const servesCopilot = () =>
		active() && (deps.replaying() ? replayRoutingVersion >= 3 : deps.copilotCall !== undefined);
	const isRoutedNow = (command: string, input?: unknown): boolean => {
		if (!active()) return false;
		if (deps.replaying() && replayRoutingVersion < 2) return routedV1Set.has(command);
		return isServerRoutedCall(command, input);
	};
	const isCopilotRoutedNow = (context: CommandContext, command: string, input?: unknown): boolean =>
		servesCopilot() &&
		copilotSessionOf(context) !== undefined &&
		isCopilotRoutedCall(command, input);
	/** The largest snapshot the copy takes: 2 MiB, or less, so the journal keeps the settle's input whole (6.3, 6.4). */
	const maxBytes = () =>
		Math.min(TRUST_RECORDS_MAX_BYTES, (deps.journalBytes?.() ?? Infinity) - ENTRY_MARGIN_BYTES);

	const runSerialized = <T>(work: () => Promise<T>): Promise<T> =>
		deps.serializeSettings ? deps.serializeSettings(work) : work();

	/**
	 * Atomically settle all trust-record tables, the scoped phase 4 copy, the person's merged `loam.settings` cap and
	 * experiments (preserving browser-local sections and `'~told'`), the `sntf_*` slice of `notification` (preserving
	 * `ntf_*`), the optional one-time migration marker, and the holder record in one store batch (6.3, 10.1.2, 10.1.3).
	 */
	async function applySettleBatch(
		snapshot: TrustRecordSnapshotV1,
		person: string | null,
		migratedPerson: string | undefined,
		now: number,
		operations: TypedBatchOperation[]
	): Promise<{ prevIds: Set<string>; prevPending: Map<string, NotificationV1> }> {
		const prevIds = new Set<string>();
		const prevPending = new Map<string, NotificationV1>();
		/** Put a record of the `settings` table in place of the one with its id. */
		const keep = (id: string, data: Record<string, unknown>) => {
			const { table } = COPY_HOLDER;
			operations.push({ op: 'remove', table, id }, { op: 'put', table, id, data: { id, ...data } });
		};
		const stamp = { category: 'settings', updatedAt: new Date(now).toISOString() };

		// 1. Original three workspace tables (replaced whole, matching phase 6 step 5).
		const installed = snapshot.agents.filter((agent) => agent.kind === 'installed');
		const fullTables: ReadonlyArray<[string, readonly { id: string }[]]> = [
			[COPY_TABLES.project, snapshot.projects],
			[COPY_TABLES.workspaceApp, snapshot.workspaceApps],
			[AGENT_MEMBER_TABLE, installed],
		];
		for (const [table, rows] of fullTables) {
			const held = (await deps.store.list<{ id: string }>(table)).data;
			operations.push(
				...held.map((each) => ({ op: 'remove' as const, table, id: each.id })),
				...rows.map((each) => ({
					op: 'put' as const,
					table,
					id: each.id,
					data: each as unknown as Record<string, unknown>,
				}))
			);
		}

		// 2 to 4. The scoped `setting`, `experiment-enablement` and `autonomy` tables: replace ONLY rows of this workspace.
		const scoped = async <T extends { id: string }>(
			table: string,
			rows: readonly T[] | undefined,
			stored: (each: T) => { id: string } = (each) => each
		) => {
			if (rows === undefined) return;
			const held = (await deps.store.list<{ id: string; workspace?: string }>(table)).data;
			for (const { id, workspace: of } of held) {
				if (of === workspace || id.startsWith(workspacePrefix))
					operations.push({ op: 'remove', table, id });
			}
			for (const each of rows) {
				const data = stored(each);
				operations.push({
					op: 'put',
					table,
					id: data.id,
					data: data as unknown as Record<string, unknown>,
				});
			}
		};
		await scoped(COPY_TABLES.setting, snapshot.settings);
		await scoped(COPY_TABLES.experiment, snapshot.workspaceExperiments);
		// Stored in the PhysicalRow form.
		await scoped(COPY_TABLES.autonomy, snapshot.autonomy, (each) => ({
			...each,
			id: `${workspacePrefix}${each.id}`,
			rowId: each.id,
			workspace,
		}));

		// 5. Scoped `notification` table: replace ONLY `sntf_*` rows of this workspace, preserving all `ntf_*` rows.
		if (snapshot.confirmations !== undefined) {
			const held = (await deps.store.list<NotificationV1>(COPY_TABLES.notification)).data;
			for (const each of held) {
				if (
					(each.workspace === workspace || each.workspace === undefined) &&
					SERVER_NOTIFICATION_ID.test(each.id)
				) {
					prevIds.add(each.id);
					if (each.kind === 'confirmation' && each.confirmation?.state === 'pending')
						prevPending.set(each.id, each);
					operations.push({ op: 'remove', table: COPY_TABLES.notification, id: each.id });
				}
			}
			for (const each of snapshot.confirmations) {
				operations.push({
					op: 'put',
					table: COPY_TABLES.notification,
					id: each.id,
					data: each as unknown as Record<string, unknown>,
				});
			}
		}

		// 6. Merge `personCap` and `personExperiments` into `loam.settings~<person>`, preserving all other sections and `~told`.
		if (
			person !== null &&
			(snapshot.personCap !== undefined || snapshot.personExperiments !== undefined)
		) {
			const recordId = settingsRecordId(person);
			const existing = await deps.store.get<{ value?: unknown }>(COPY_HOLDER.table, recordId);
			const nextRecord: PersonSettingsV1 = {};
			if (
				existing &&
				typeof existing.value === 'object' &&
				existing.value !== null &&
				!Array.isArray(existing.value)
			) {
				for (const [section, keys] of Object.entries(existing.value)) {
					if (typeof keys !== 'object' || keys === null) continue;
					nextRecord[section] = structuredClone(keys as Record<string, StoredSettingV1>);
				}
			}
			if (snapshot.personCap !== undefined) {
				const autonomySection = { ...(nextRecord[AUTONOMY_SECTION] ?? {}) };
				if (snapshot.personCap === null) delete autonomySection[CAP_KEY];
				else autonomySection[CAP_KEY] = structuredClone(snapshot.personCap);
				if (Object.keys(autonomySection).length === 0) delete nextRecord[AUTONOMY_SECTION];
				else nextRecord[AUTONOMY_SECTION] = autonomySection;
			}
			if (snapshot.personExperiments !== undefined) {
				const heldTold = nextRecord[expSlot]?.[TOLD_KEY];
				const mergedSlot: Record<string, StoredSettingV1> = {};
				for (const [key, entry] of Object.entries(snapshot.personExperiments)) {
					if (key === TOLD_KEY) continue;
					const stored = storedOf(entry);
					if (stored) mergedSlot[key] = structuredClone(stored);
				}
				if (heldTold !== undefined) mergedSlot[TOLD_KEY] = structuredClone(heldTold);
				if (Object.keys(mergedSlot).length === 0) delete nextRecord[expSlot];
				else nextRecord[expSlot] = mergedSlot;
			}
			keep(recordId, { ...stamp, value: nextRecord });
		}

		// 7. One-time migration marker (atomically committed with the post-migration snapshot).
		if (migratedPerson !== undefined) {
			keep(migrationMarkerId(migratedPerson), {
				...stamp,
				value: { migratedAt: now, workspace },
			});
		}

		// 8. Holder record.
		keep(COPY_HOLDER.id, {
			person,
			generation: snapshot.generation,
			closed: snapshot.closedProjects ?? null,
		});

		const { summary } = await runBatch(deps.store, operations);
		if (summary.failed > 0) throw new Error('The store could not replace the copy');
		return { prevIds, prevPending };
	}

	const rows = z.array(z.unknown());
	const someRows = z.optional(rows);
	const settleInput = z.strictObject({
		reason: z.enum(['boot', 'call', 'refresh', 'session']),
		snapshot: z.strictObject({
			generation: z.string(),
			projects: rows,
			workspaceApps: rows,
			agents: rows,
			settings: someRows,
			workspaceExperiments: someRows,
			autonomy: someRows,
			personCap: z.optional(z.nullable(z.unknown())),
			personExperiments: z.optional(z.record(z.string(), z.unknown())),
			confirmations: someRows,
			teamVersions: someRows,
			closedProjects: z.optional(z.strictObject({ names: z.array(z.string()), total: z.number() })),
		}),
		// A snapshot refused for its size is journaled by its size alone, never itself: the journal keeps the entry whole,
		// so a replay never stops at it (step 5's re-check).
		oversized: z.optional(z.int().check(z.minimum(0))),
		// Phase 7's 10.5: the refused snapshot's stop this refresh read before it fetched, which only it may lift.
		staleSince: z.optional(z.number()),
		migratedPerson: z.optional(z.string().check(z.minLength(1), z.maxLength(256))),
	});
	const ROWS = { type: 'array' };
	const settle = kit.define<typeof settleInput, { generation: string; projects: number }>({
		name: 'trust-record-settle',
		description:
			"The kernel's own: the copy of the hosted server's trust records, replaced from its snapshot",
		category: 'project',
		mutation: true,
		executionTime: 'fast',
		input: settleInput,
		jsonSchema: {
			type: 'object',
			properties: {
				reason: { type: 'string', enum: ['boot', 'call', 'refresh', 'session'] },
				oversized: { type: 'integer', minimum: 0 },
				staleSince: { type: 'number' },
				migratedPerson: { type: 'string', minLength: 1, maxLength: 256 },
				snapshot: {
					type: 'object',
					properties: {
						generation: { type: 'string' },
						projects: ROWS,
						workspaceApps: ROWS,
						agents: ROWS,
						settings: ROWS,
						workspaceExperiments: ROWS,
						autonomy: ROWS,
						personCap: {},
						personExperiments: { type: 'object' },
						confirmations: ROWS,
						teamVersions: ROWS,
						closedProjects: { type: 'object' },
					},
					required: ['generation', 'projects', 'workspaceApps', 'agents'],
					additionalProperties: false,
				},
			},
			required: ['reason', 'snapshot'],
			additionalProperties: false,
		} as unknown as JsonSchema,
		async handler(input, context) {
			const snapshot = input.snapshot as unknown as TrustRecordSnapshotV1;
			if (input.oversized !== undefined || jsonBytes(snapshot) > maxBytes()) {
				deps.strip?.(
					"This workspace's projects and apps are over what this page keeps, so they may be out of date"
				);
				// Phase 7's 10.5: the copy cannot show a revocation, so team installs stop until a later snapshot settles.
				await deps.teamStale?.refused(context);
				return kit.kernelFailure(
					'TRUST_RECORDS_TOO_LARGE',
					"The server's records for you are over what this page keeps, so this copy was left as it was",
					'Archive projects you no longer use; the limit is 2 MiB'
				);
			}
			const rows: Array<readonly unknown[]> = [
				snapshot.projects,
				snapshot.workspaceApps,
				snapshot.agents,
				...(snapshot.settings !== undefined ? [snapshot.settings] : []),
				...(snapshot.workspaceExperiments !== undefined ? [snapshot.workspaceExperiments] : []),
				...(snapshot.autonomy !== undefined ? [snapshot.autonomy] : []),
				...(snapshot.confirmations !== undefined ? [snapshot.confirmations] : []),
				snapshot.teamVersions ?? [],
			];
			const refuse = (held: string) =>
				kit.kernelFailure(
					'REQUEST_INVALID',
					`The snapshot holds a ${held}, so this copy was left as it was`,
					'Reload the shell; the hosted server answered a snapshot it should not have'
				);
			if (!rows.every((each) => each.every(row))) return refuse('row with no id');
			if (snapshot.confirmations?.some((each) => !SERVER_NOTIFICATION_ID.test(each.id)))
				return refuse('confirmation without an sntf_ id');
			if (deps.replaying() && isStep16Snapshot(snapshot)) {
				replayRoutingVersion = Math.max(replayRoutingVersion, 2);
			}
			const person = deps.person() ?? null;
			const now = kit.callNow(context);
			// Phase 7's team copy (its 10.5): none in a snapshot is none held, as a change of person empties it.
			// Read in the same serialized step as the batch, so another tab's settle never writes between the two.
			let team: Awaited<ReturnType<NonNullable<HostedDeps['team']>>> | undefined;
			const settle = async () => {
				team = await deps.team?.(snapshot.teamVersions ?? [], input.staleSince);
				return applySettleBatch(snapshot, person, input.migratedPerson, now, team?.ops ?? []);
			};
			const { prevIds, prevPending } = await runSerialized(
				() => deps.teamLock?.(settle) ?? settle()
			);
			await team?.done(context);
			deps.strip?.(null);
			tell(snapshot.closedProjects, person);
			await Promise.all([
				deps.scope.projects.load(deps.store),
				deps.scope.workspaceApps.load(deps.store),
				deps.agents.load(deps.store),
			]);
			deps.followTrust?.();
			connected = snapshot.agents.filter((agent) => agent.kind === 'connected');
			generation = snapshot.generation;
			last = snapshot;
			heldFor = person;
			if (
				snapshot.settings !== undefined ||
				snapshot.workspaceExperiments !== undefined ||
				snapshot.personExperiments !== undefined
			) {
				await deps.onSettled?.();
			}
			if (snapshot.confirmations !== undefined) {
				deps.noteInbox?.(context);
				if (deps.onConfirmationSettled) {
					for (const nextRow of snapshot.confirmations) {
						const state = nextRow.confirmation?.state;
						const terminal =
							state === 'confirmed' ||
							state === 'declined' ||
							state === 'withdrawn' ||
							state === 'expired';
						if (!prevIds.has(nextRow.id)) {
							if (nextRow.kind === 'confirmation' && nextRow.confirmation?.asked !== undefined) {
								await deps.onConfirmationSettled('asked', nextRow);
							}
							if (terminal) {
								await deps.onConfirmationSettled(state, nextRow);
							}
						} else if (prevPending.has(nextRow.id) && terminal) {
							await deps.onConfirmationSettled(state, nextRow);
						}
					}
				}
				deps.onConfirmationsRefreshed?.(snapshot.confirmations);
			}
			// A project the person may no longer see leaves the copy, and the active scope leaves it (6.3).
			const activeScope = deps.scope.active();
			if (activeScope.project !== undefined && !deps.scope.projects.get(activeScope.project))
				deps.leave(context);
			return kit.success({
				generation: snapshot.generation,
				projects: snapshot.projects.length,
			});
		},
	}) as unknown as ZodCommandDefinition;

	/**
	 * The snapshot for the person now, or undefined when the server did not give one. Given the one the copy was settled
	 * from as `known`, a server that still has it says so alone, and it is answered as if sent again (#5992).
	 */
	async function snapshotNow(
		known: TrustRecordSnapshotV1 | undefined
	): Promise<TrustRecordSnapshotV1 | undefined> {
		if (!deps.serverCall) return undefined;
		// The person it is for travels with it: the server refuses it for any other (6.2, step 5's trust review).
		const person = deps.person();
		let held = known;
		try {
			// A server from before #5992 takes no `known`, nor does one whose `request_body_bytes` has no room for it; one from
			// before #5769 takes nothing with it, and tells of no closed names.
			for (const input of [
				...(held ? [{ closed: true, known: held.generation }] : []),
				{ closed: true },
				{},
			]) {
				const { result } = await deps.serverCall({
					command: 'trust-record-snapshot',
					input,
					scope: { workspace },
					...(person !== undefined ? { person } : {}),
				});
				if (result.success) {
					// The closed names are worth less than the rest: what a page does not know of them, as a later server may
					// add, is left out, and never costs it the records.
					const {
						closedProjects: closed,
						unchanged,
						...rest
					} = result.data as TrustRecordSnapshotV1 & Partial<TrustRecordUnchangedV1>;
					if (unchanged) {
						if (held && rest.generation === held.generation) return held;
						// Not asked for, or of another generation, it vouches for nothing this page holds: a failed refresh, and
						// the next one asks for the whole.
						last = undefined;
						break;
					}
					return closed?.names?.every?.((name) => typeof name === 'string') && closed.total >= 0
						? { ...rest, closedProjects: { names: closed.names, total: closed.total } }
						: rest;
				}
				if (!/^(VALIDATION_ERROR|REQUEST_TOO_LARGE)$/.test(result.error?.code ?? '')) break;
				if (held) older = true;
				held = undefined;
			}
		} catch {
			// None, as from a server that refuses.
		}
		return undefined;
	}

	const MIGRATE_BATCH_MAX = 200;

	/**
	 * One-time browser-local migration of `loam.autonomy.cap` and `<workspace>/loam.experiments` (10.1.3).
	 * Returns `'done'` (already migrated), `'migrated'` (mark atomically on settle), `'failed'` (leave marker unset
	 * and preserve browser-local cap/experiments), or `'aborted'` (stopped or person changed mid-flight).
	 */
	async function migrateLocalFor(
		person: string
	): Promise<'done' | 'migrated' | 'failed' | 'aborted'> {
		if (!deps.serverCall) return 'done';
		let marker: unknown;
		let held: { value?: unknown } | null;
		try {
			marker = await deps.store.get(COPY_HOLDER.table, migrationMarkerId(person));
			if (marker !== null) return 'done';
			held = await deps.store.get<{ value?: unknown }>(COPY_HOLDER.table, settingsRecordId(person));
		} catch {
			return 'failed';
		}
		if (
			held !== null &&
			(typeof held.value !== 'object' || held.value === null || Array.isArray(held.value))
		) {
			return 'failed';
		}
		const record = held !== null ? (held.value as Record<string, Record<string, unknown>>) : {};

		let cap: StoredSettingV1 | undefined;
		const autonomySec = record[AUTONOMY_SECTION];
		if (autonomySec !== undefined) {
			if (typeof autonomySec !== 'object' || autonomySec === null || Array.isArray(autonomySec)) {
				return 'failed';
			}
			if (Object.hasOwn(autonomySec, CAP_KEY)) {
				const rawCap = storedOf(autonomySec[CAP_KEY]);
				if (
					!rawCap ||
					typeof rawCap.value !== 'string' ||
					!AUTONOMY_MODES.has(rawCap.value) ||
					!Number.isFinite(rawCap.updatedAt) ||
					rawCap.updatedAt < 0 ||
					rawCap.updatedBy.length === 0
				) {
					return 'failed';
				}
				cap = rawCap;
			}
		}

		const experiments: Array<[string, StoredSettingV1]> = [];
		const localSlot = record[expSlot];
		if (localSlot !== undefined) {
			if (typeof localSlot !== 'object' || localSlot === null || Array.isArray(localSlot)) {
				return 'failed';
			}
			for (const key of Object.keys(localSlot).sort()) {
				if (key === TOLD_KEY) continue;
				if (!EXPERIMENT_ID.test(key)) return 'failed';
				const stored = storedOf(localSlot[key]);
				const val = stored?.value as
					| { on?: unknown; digest?: unknown; told?: unknown; at?: unknown }
					| undefined;
				if (
					!stored ||
					!Number.isFinite(stored.updatedAt) ||
					stored.updatedAt < 0 ||
					stored.updatedBy.length === 0 ||
					typeof val !== 'object' ||
					val === null ||
					Array.isArray(val) ||
					typeof val.on !== 'boolean' ||
					typeof val.digest !== 'string' ||
					val.digest.length === 0 ||
					(val.told !== undefined && (typeof val.told !== 'string' || val.told.length === 0)) ||
					(val.at !== undefined &&
						(typeof val.at !== 'number' || !Number.isFinite(val.at) || val.at < 0))
				) {
					return 'failed';
				}
				experiments.push([
					key,
					{
						value: {
							on: val.on,
							digest: val.digest,
							...(typeof val.told === 'string' ? { told: val.told } : {}),
							...(typeof val.at === 'number' ? { at: val.at } : {}),
						},
						updatedAt: stored.updatedAt,
						updatedBy: stored.updatedBy,
					},
				]);
			}
		}

		if (cap === undefined && experiments.length === 0) {
			return stopped || person !== deps.person() ? 'aborted' : 'migrated';
		}

		// Chunk large experiment sets into bounded idempotent batches (`INSERT IF ABSENT`).
		const chunks: Array<Array<[string, StoredSettingV1]>> = [];
		if (experiments.length === 0) {
			chunks.push([]);
		} else {
			for (let offset = 0; offset < experiments.length; offset += MIGRATE_BATCH_MAX) {
				chunks.push(experiments.slice(offset, offset + MIGRATE_BATCH_MAX));
			}
		}

		for (let i = 0; i < chunks.length; i += 1) {
			const chunk = chunks[i] ?? [];
			const input: Record<string, unknown> = {};
			if (i === 0 && cap !== undefined) input.cap = cap;
			if (chunk.length > 0) input.experiments = Object.fromEntries(chunk);
			let answer: ServerCallAnswerV1;
			try {
				answer = await deps.serverCall({
					command: 'trust-record-migrate',
					input,
					scope: { workspace },
					person,
				});
			} catch {
				return 'failed';
			}
			if (stopped || person !== deps.person()) return 'aborted';
			if (!answer.result.success) return 'failed';
		}
		return 'migrated';
	}

	/** Whose copy the store holds, from its holder record, once per page. */
	async function readHolder(): Promise<void> {
		if (heldFor !== UNKNOWN) return;
		const held = await deps.store
			.get<{ person?: unknown; generation?: unknown; closed?: ClosedProjectsV1 | null }>(
				COPY_HOLDER.table,
				COPY_HOLDER.id
			)
			.catch(() => null);
		if (held && (typeof held.person === 'string' || held.person === null)) {
			heldFor = held.person;
			tell(held.closed, heldFor);
			if (typeof held.generation === 'string') generation = held.generation;
		}
	}

	let refreshing: Promise<void> = Promise.resolve();
	/**
	 * Serialize refreshes so a direct copilot `CONFIRMATION_PENDING` settle never races an older `follow` refresh.
	 * Returns `true` only when a fresh snapshot was verified against or settled into the browser copy.
	 */
	function refresh(reason: TrustRecordSettleReasonV1): Promise<boolean> {
		const run = () => doRefresh(reason);
		const mine = refreshing.then(run, run);
		refreshing = mine.then(
			() => undefined,
			() => undefined
		);
		return mine;
	}

	/** Settle the copy for `reason` (6.3, 10.1.3): migrate once, fetch snapshot, settle atomically. */
	async function doRefresh(reason: TrustRecordSettleReasonV1): Promise<boolean> {
		if (stopped || deps.replaying()) return false;
		await readHolder();
		const person = deps.person();
		const another = heldFor !== (person ?? null);

		let migratedPerson: string | undefined;
		if (person !== undefined) {
			const migrated = await migrateLocalFor(person);
			if (migrated === 'aborted' || stopped || person !== deps.person()) return false;
			if (migrated === 'failed') {
				// Preserve unmigrated browser-local cap/experiments and leave marker unset so the next refresh retries.
				// If another person's workspace copy was held, clear only workspace tables (never touching this person's settings).
				if (another) {
					await deps.runBoot('trust-record-settle', { reason, snapshot: EMPTY_PRESERVING_PERSON });
				}
				return false;
			}
			if (migrated === 'migrated') migratedPerson = person;
		}

		// Phase 7's 10.5: the stop standing before this fetch, which only a snapshot fetched after it may lift.
		const staleSince = person === undefined ? undefined : await deps.teamStale?.since();
		// What the page holds is named only on an ordinary refresh of its own person's settled copy (#5992).
		const ordinary =
			reason === 'refresh' &&
			!older &&
			!another &&
			migratedPerson === undefined &&
			staleSince === undefined &&
			!!last?.generation;
		// Signed out, nobody's copy is shown: the next person's settle replaces it.
		let snapshot = person === undefined ? EMPTY : await snapshotNow(ordinary ? last : undefined);
		if (stopped || person !== deps.person()) return false;
		// A copy held for another person, or for no one known, never stays for this one (6.3): with no snapshot to replace it,
		// or one too large to keep, it is settled empty rather than kept.
		let bytes = snapshot ? jsonBytes(snapshot) : 0;
		if (snapshot?.closedProjects && bytes > maxBytes()) {
			// The names of closed projects are worth less than the rest: with no room for all of it, their number alone, and
			// with no room for that either, nothing of them.
			const { closedProjects, ...rest } = snapshot;
			snapshot = { ...rest, closedProjects: { ...closedProjects, names: [] } };
			if (jsonBytes(snapshot) > maxBytes()) snapshot = rest;
			bytes = jsonBytes(snapshot);
		}
		if (snapshot && bytes > maxBytes()) {
			// Refused, journaled by its size: the copy stays for its own person, and for another it is settled empty below.
			await deps.runBoot('trust-record-settle', {
				reason,
				snapshot: EMPTY_PRESERVING_PERSON,
				oversized: bytes,
			});
			snapshot = undefined;
		}
		if (!snapshot) {
			// Snapshot failed or oversized: do not mark migration done or overwrite this person's local cap/experiments.
			if (another) {
				await deps.runBoot('trust-record-settle', { reason, snapshot: EMPTY_PRESERVING_PERSON });
			}
			return false;
		}
		if (
			!another &&
			migratedPerson === undefined &&
			staleSince === undefined &&
			snapshot.generation === generation &&
			// An answer that tells of closed projects for the first time is news, though its generation is not.
			(told || !snapshot.closedProjects) &&
			reason !== 'boot'
		) {
			last = snapshot;
			if (snapshot.confirmations !== undefined) {
				deps.onConfirmationsRefreshed?.(snapshot.confirmations);
			}
			return true;
		}
		const input: TrustRecordSettleInputV1 = {
			reason,
			snapshot,
			...(migratedPerson !== undefined ? { migratedPerson } : {}),
			...(staleSince !== undefined ? { staleSince } : {}),
		};
		const settled = await deps.runBoot('trust-record-settle', input);
		return settled.success === true;
	}

	/**
	 * `agent-member-list` and `-get` answered from the copy (A6, 6.3): the snapshot's rows, filtered for this person by the
	 * server, installed ones from the table and connected ones from memory; in a period of a replay that was not hosted,
	 * as phase 3 answers them.
	 */
	function fromCopy(command: AnyZodCommandDefinition): AnyZodCommandDefinition {
		return {
			...command,
			async handler(input: unknown, context: CommandContext): Promise<CommandResult> {
				if (!active()) return command.handler(input, context) as Promise<CommandResult>;
				// A copy that is not known to be this person's answers nothing of it: the settle after this call replaces it
				// (step 5's re-check: another tab's sign-in reaches the shell before a call does).
				const own = heldFor !== UNKNOWN && heldFor === (deps.person() ?? null);
				const installed = own
					? (await deps.store.list<TrustRecordAgentV1>(AGENT_MEMBER_TABLE)).data
					: [];
				// Phase 3's order: oldest first, then by id.
				const rows = [...installed, ...(own ? connected : [])].sort(
					(a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0) || (a.id < b.id ? -1 : 1)
				);
				if (command.name === 'agent-member-get') {
					const id = (input as { agent?: unknown } | undefined)?.agent;
					const found = rows.find((each) => each.id === id);
					return found
						? kit.success(found)
						: kit.kernelFailure(
								'AGENT_MEMBER_NOT_FOUND',
								'The workspace has no agent member with this id that you can see',
								'List the agent members with agent-member-list and name one of them'
							);
				}
				const status = (input as { status?: string } | undefined)?.status ?? 'all';
				return kit.success({
					agents: status === 'all' ? rows : rows.filter((each) => each.status === status),
				});
			},
		} as AnyZodCommandDefinition;
	}

	/** One call on the server (6.1): the transport, then the settle when its answer's `generation` differs (6.3). */
	async function send(
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult> {
		if (!deps.serverCall) {
			return kit.kernelFailure(
				'SERVER_UNAVAILABLE',
				'This page has no connection to the hosted server',
				'Try again; the hosted server did not answer',
				{ retryable: true }
			);
		}
		const scope = (context.scope as ScopeV1 | undefined) ?? { workspace };
		// The person the shell made the call as: the server refuses it if the session is now another's (6.2).
		const person = deps.person();
		const answer = await deps.serverCall({
			command: name,
			input,
			scope,
			...(person !== undefined ? { person } : {}),
		});
		// The copy follows the server's answer, top-level after this call's entry, when it says it changed (6.3).
		if (
			answer.generation !== undefined &&
			answer.generation !== '' &&
			answer.generation !== generation
		)
			deps.follow(() => refresh('call'));
		return answer.result;
	}

	/** A6: the agent interface's (and any nested agent actor's) routed writes are a person's alone, except copilot-routed calls (10.2.5). */
	const agentRefusal = (
		call: CommandContext,
		name: string,
		input?: unknown
	): CommandResult<never> | undefined =>
		isRoutedNow(name, input) &&
		!isCopilotRoutedNow(call, name, input) &&
		(call.interface === 'agent' || call.actor?.kind === 'agent')
			? kit.kernelFailure(
					'HUMAN_REQUIRED',
					`In a hosted workspace '${name}' is a person's, made in the shell`,
					"Connect over MCP as the person's agent to change it, or ask the person"
				)
			: undefined;

	/**
	 * Dispatch one browser copilot call to `POST <base>api/copilot/call` (phase 5, 10.2.5): carries the session id and
	 * non-empty taint sources (1..16 unique); on `CONFIRMATION_PENDING` with an `sntf_*` id, awaits a snapshot refresh
	 * and sets `RAISED` only once the settled row is verified in the browser store for this workspace, person and session.
	 */
	async function dispatchCopilotCall(
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult> {
		const session = copilotSessionOf(context);
		if (!deps.copilotCall || session === undefined) {
			return kit.kernelFailure(
				'SERVER_UNAVAILABLE',
				'This page has no connection to the hosted copilot endpoint',
				'Try again; the hosted server did not answer',
				{ retryable: true }
			);
		}
		const scope = (context.scope as ScopeV1 | undefined) ?? { workspace };
		const person = deps.person();
		const rawTaint = (await deps.taintOf?.(session)) ?? [];
		const sources = [...new Set(rawTaint)].slice(0, HOSTED_TAINT_SOURCES);
		const answer = await deps.copilotCall({
			command: name,
			input: input ?? {},
			scope,
			session,
			...(person !== undefined ? { person } : {}),
			...(sources.length > 0 ? { taint: { sources } } : {}),
		});
		const pendingId =
			!answer.result.success && answer.result.error?.code === 'CONFIRMATION_PENDING'
				? (answer.result.error.details as { notification?: unknown } | undefined)?.notification
				: undefined;
		if (typeof pendingId === 'string' && SERVER_NOTIFICATION_ID.test(pendingId)) {
			const refreshed = await refresh('call');
			if (refreshed && person !== undefined && person === deps.person()) {
				const settled = await deps.store.get<NotificationV1>(COPY_TABLES.notification, pendingId);
				if (
					settled &&
					settled.workspace === workspace &&
					settled.person === person &&
					settled.kind === 'confirmation' &&
					settled.confirmation?.command === name &&
					settled.confirmation.session === session &&
					settled.confirmation.state === 'pending' &&
					settled.scope.workspace === scope.workspace &&
					settled.scope.project === scope.project &&
					canonicalJson(settled.confirmation.input ?? {}) === canonicalJson(input ?? {})
				) {
					(context as unknown as Record<symbol, unknown>)[RAISED] = pendingId;
				}
			}
		} else if (
			answer.generation !== undefined &&
			answer.generation !== '' &&
			answer.generation !== generation
		) {
			if (name === 'confirmation-withdraw') {
				await refresh('call');
			} else {
				deps.follow(() => refresh('call'));
			}
		}
		return answer.result;
	}

	return {
		settle,
		agentRefusal,
		servesPhase4,
		servesCopilot,
		copilotRouted: (name, input, context) => isCopilotRoutedNow(context, name, input),
		send,
		ownCopy: () => heldFor !== UNKNOWN && heldFor === (deps.person() ?? null),
		route(command) {
			if (command.name === 'agent-member-list' || command.name === 'agent-member-get') {
				const copy = fromCopy(command);
				return {
					...copy,
					async handler(input: unknown, context: CommandContext): Promise<CommandResult> {
						if (isCopilotRoutedNow(context, command.name, input))
							return dispatchCopilotCall(command.name, input, context);
						return copy.handler(input, context) as Promise<CommandResult>;
					},
				} as AnyZodCommandDefinition;
			}
			if (routedAllSet.has(command.name)) {
				return {
					...command,
					async handler(input: unknown, context: CommandContext): Promise<CommandResult> {
						if (isCopilotRoutedNow(context, command.name, input))
							return dispatchCopilotCall(command.name, input, context);
						// Browser-local inputs (e.g. person-level settings, `ntf_*` notices, `{ all: true }`) and non-hosted
						// replay periods run the command's own local handler (A5, 10.1.1).
						if (!isRoutedNow(command.name, input))
							return command.handler(input, context) as Promise<CommandResult>;
						// A6 again, at the handler: no path reaches the server for an agent.
						const refused = agentRefusal(context, command.name, input);
						if (refused) return refused;
						const sent = () => send(command.name, input, context);
						// Phase 7's `app-revoke` (its 10.3): its answer, live or a replay's recorded one, is written here first.
						return AFTER_ANSWER.has(command.name) && deps.afterAnswer
							? deps.afterAnswer(command.name, input, context, sent)
							: sent();
					},
				} as AnyZodCommandDefinition;
			}
			if (COPILOT_ROUTED_SET.has(command.name)) {
				return {
					...command,
					async handler(input: unknown, context: CommandContext): Promise<CommandResult> {
						if (isCopilotRoutedNow(context, command.name, input))
							return dispatchCopilotCall(command.name, input, context);
						return command.handler(input, context) as Promise<CommandResult>;
					},
				} as AnyZodCommandDefinition;
			}
			return command;
		},
		recorded: (name, input, context) =>
			(isRoutedNow(name, input) && !AFTER_ANSWER.has(name)) ||
			(context !== undefined && isCopilotRoutedNow(context, name, input)),
		routed: (name, input) => isRoutedNow(name, input),
		after(name) {
			if (!begun || stopped || deps.replaying() || name === 'trust-record-settle') return;
			// Any person the copy is not known to be for, after any call: the next call waits for the settle (6.3).
			if (sessionQueued || (heldFor !== UNKNOWN && (deps.person() ?? null) === heldFor)) return;
			sessionQueued = true;
			deps.follow(() =>
				refresh('session').finally(() => {
					sessionQueued = false;
				})
			);
		},
		applied(input) {
			replayHosted = (input as { host?: { kind?: unknown } } | undefined)?.host?.kind === 'hosted';
			deps.scope.closed = replayHosted ? told : undefined;
			const ver = (input as { hostedRoutingVersion?: unknown } | undefined)?.hostedRoutingVersion;
			replayRoutingVersion = typeof ver === 'number' && Number.isInteger(ver) && ver >= 1 ? ver : 1;
		},
		async begin() {
			if (stopped || deps.replaying()) return;
			await refresh('boot');
			begun = true;
			unwatch = deps.watch?.(() => deps.follow(() => refresh('refresh')));
		},
		connected: () => connected,
		stop() {
			stopped = true;
			unwatch?.();
			unwatch = undefined;
		},
	};
}
