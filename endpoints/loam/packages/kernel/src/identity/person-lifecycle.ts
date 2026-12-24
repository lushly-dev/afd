/**
 * @fileoverview Account deletion and data export runtime (phase 3 specification, 5.4, 11; D184, #2771).
 *
 * Loaded dynamically by `account-delete` and `account-export` in `member-commands.ts` (so `late-identity`
 * pays only for the thin command definitions) and imported on the server by the hosted server via
 * `@lushly-dev/loam-kernel/account-data` to purge/export `<data>/loam.sqlite` and `<data>/journal.jsonl`.
 */

import type { AuthAdapter } from '@lushly-dev/afd-auth';
import type { CommandResult, JournalEntry, JournalSink } from '@lushly-dev/afd-core';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { type DataAdapter, runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import type { LoamKernelErrorCode } from '../errors.js';
import { redactJournalRecord } from '../journal-redact.js';
import type { AgentMemberV1, PersonaV1, ProjectV1 } from '../scope/records.js';
import { projectionBacksPort } from './hosted-host.js';
import type {
	AccountRecoveryV1,
	AccountV1,
	LoamAccountAccessV1,
	MemberCommandsDeps,
} from './member-commands.js';

/** Table names and kernel-only notification fields kept inline so this lazy chunk shares no module splits with `late-identity` or `late-settings`. */
const PERSONA_TABLE = 'persona';
const PROJECT_TABLE = 'project';
const NOTIFICATION_TABLE = 'notification';
const KERNEL_ONLY_FIELDS = [
	'ckey',
	'cdkey',
	'cactor',
	'ciface',
	'cbucket',
	'cslot',
	'claim',
	'raiserAgent',
] as const;
const SETTINGS_TABLE = 'settings';
const COPILOT_SESSION_TABLE = 'copilot-session';
const COPILOT_TURN_TABLE = 'copilot-turn';
const COPILOT_DELEGATION_TABLE = 'copilot-delegation';
const COPILOT_SUGGESTION_TABLE = 'copilot-suggestion';
const OUTCOME_LABELS_TABLE = 'copilot-outcome-labels';
const APPROVAL_HEALTH_TABLE = 'approval-health';
const PAGEHIDE_SAVE_TABLE = 'editor-pagehide-save';
const RUN_TABLE = 'run';
const APP_ARTIFACT_TABLE = 'app_artifact';
const APP_ARTIFACT_VERSION_TABLE = 'app_artifact_version';
const APP_ARTIFACT_STORE_TABLE = 'app_artifact_store';
const APP_ARTIFACT_BASELINE_TABLE = 'app_artifact_baseline';
const APP_ARTIFACT_INSTALL_TABLE = 'app_artifact_install';
/** Phase 7's step 12 (its 10.7): a team install's fetched version, `builder/records.ts`'s `TEAM_COPY_TABLE`. */
const APP_TEAM_COPY_TABLE = 'app_artifact_team_copy';

const BATCH_CHUNK = 200;

/** Per-store lock serializing project read-modify-write + cache reload during account purges (D184, #2771). */
const STORE_LOCKS = new WeakMap<DataAdapter, Promise<void>>();

async function serializeStore<R>(store: DataAdapter, work: () => Promise<R>): Promise<R> {
	const prev = STORE_LOCKS.get(store) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tail = prev.then(() => gate);
	STORE_LOCKS.set(store, tail);
	await prev;
	try {
		return await work();
	} finally {
		release();
		if (STORE_LOCKS.get(store) === tail) STORE_LOCKS.delete(store);
	}
}

function hasPersonSuffix(id: string, person: string): boolean {
	if (id.endsWith(`~${person}`)) return true;
	const encoded = encodeURIComponent(person);
	return encoded !== person && id.endsWith(`~${encoded}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function projectOfRecord(row: Record<string, unknown>): string | undefined {
	const scopeProject = (row.scope as { project?: unknown } | null | undefined)?.project;
	if (typeof scopeProject === 'string' && scopeProject !== '') return scopeProject;
	return typeof row.project === 'string' && row.project !== '' ? row.project : undefined;
}

function canExportRecord(
	row: Record<string, unknown>,
	canEnterProject?: (projectId: string) => boolean
): boolean {
	const projectId = projectOfRecord(row);
	return projectId === undefined || !canEnterProject || canEnterProject(projectId);
}

/** Provider metadata included in an `account-export` archive (D184): never secrets, tokens, hashes or keys. */
export interface AccountExportProviderV1 {
	account: {
		id: string;
		email: string;
		name: string;
		image: string | null;
		emailVerified: boolean;
		createdAt: string | null;
		updatedAt: string | null;
		recoveredAt: string | null;
		methods: string[];
		recovery: AccountRecoveryV1;
		organizations: { id: string; slug: string; name: string; role: string; bound: boolean }[];
		avatar?: {
			path: string | null;
			sourceUrl: string;
			contentType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
			hash: string;
			bytes: number;
			managedBy: 'provider' | 'user';
			updatedAt: string | null;
		} | null;
	};
	passkeys: Array<{
		id: string;
		name: string | null;
		createdAt: string;
		deviceType: string | null;
		backedUp: boolean | null;
	}>;
	sessions: Array<{
		handle: string;
		current: boolean;
		device: string | null;
		createdAt: string;
		updatedAt: string;
		expiresAt: string | null;
	}>;
	connectedAgents: Array<{
		agent: string;
		name: string;
		clientHost: string;
		scopes: string[];
		connectedAt: string;
		access: AgentMemberV1['access'];
		status: 'active' | 'suspended';
		suspended?: AgentMemberV1['suspended'];
	}>;
}

/** Personal store records and own redacted journal entries collected from one store + journal pair. */
export interface AccountExportSliceV1 {
	personal: {
		personas: PersonaV1[];
		settings: Array<{ id: string; value: unknown }>;
		notifications: NotificationV1[];
		copilot: {
			sessions: Array<Record<string, unknown>>;
			turns: Array<Record<string, unknown>>;
			delegations: Array<Record<string, unknown>>;
			suggestions: Array<Record<string, unknown>>;
		};
	};
	journal: JournalEntry[];
}

/** Provider response from `POST <authBase>/loam/account/export`. */
export interface AccountExportProviderResponseV1 {
	provider: AccountExportProviderV1;
	server?: AccountExportSliceV1;
}

/** Complete JSON archive returned by `account-export` (D184, #2771). */
export interface AccountExportV1 {
	format: 'loam-account-export';
	version: 1;
	exportedAt: string;
	workspace: string;
	provider: AccountExportProviderV1;
	personal: AccountExportSliceV1['personal'];
	journal: JournalEntry[];
}

/** Result of `account-delete` (D184, #2771). */
export interface AccountDeleteResultV1 {
	deleted: true;
	/** Set when the provider committed account deletion but server workspace cleanup is queued for automatic retry. */
	cleanupPending?: true;
}

/** Safe list helper: returns `[]` when a table has no rows yet. */
async function listTable<T extends { id: string }>(
	store: DataAdapter,
	table: string
): Promise<T[]> {
	const result = await store.list<T>(table);
	return result.data;
}

/** Run batch operations in bounded chunks. */
async function commitBatched(
	store: DataAdapter,
	ops: readonly TypedBatchOperation[]
): Promise<void> {
	for (let i = 0; i < ops.length; i += BATCH_CHUNK) {
		const slice = ops.slice(i, i + BATCH_CHUNK);
		const res = await runBatch(store, slice);
		if (res.summary.failed > 0) {
			throw new Error(`Store purge batch failed (${res.summary.failed} operation(s))`);
		}
	}
}

function projectIdOfSetting(id: string): string | undefined {
	const base = id.includes('~') ? id.slice(0, id.lastIndexOf('~')) : id;
	const at = base.indexOf('@');
	return at >= 0 && at + 1 < base.length ? base.slice(at + 1) : undefined;
}

function isPersonalSettingId(
	id: string,
	person: string,
	localMode: boolean,
	canEnterProject?: (projectId: string) => boolean
): boolean {
	const projectId = projectIdOfSetting(id);
	if (projectId !== undefined && canEnterProject && !canEnterProject(projectId)) return false;
	if (hasPersonSuffix(id, person)) return true;
	if (
		localMode &&
		id.startsWith('loam.') &&
		!id.includes('~') &&
		id !== 'loam.trust-records' &&
		id !== 'loam.appearance.last'
	) {
		return true;
	}
	return false;
}

/** Strip kernel-internal confirmation metadata and raiser-only `confirmation.result` before exporting a notification row. */
function cleanNotification(row: Record<string, unknown>): NotificationV1 {
	const out = structuredClone(row);
	for (const key of KERNEL_ONLY_FIELDS) delete out[key];
	if (isPlainObject(out.confirmation)) {
		delete out.confirmation.result;
	}
	return out as unknown as NotificationV1;
}

/** Whether a journal entry belongs to `person` (as human actor or agent acting on their behalf). */
function isOwnJournalEntry(entry: JournalEntry, person: string): boolean {
	const actor = entry.actor;
	if (!actor) return false;
	if (actor.kind === 'human') return actor.id === person;
	return actor.onBehalfOf === person;
}

/**
 * Purge a deleted person's personal records from `store` and, when `stripProjectAccess` is true,
 * remove them from restricted `project.access.members` while retaining opaque `createdBy`/`updatedBy`
 * IDs on shared records (D184, #2771). Never touches the command journal.
 */
export async function purgePersonStore(
	store: DataAdapter,
	person: string,
	options: {
		workspace?: string;
		stripProjectAccess: boolean;
		afterStrip?: () => Promise<void>;
		/** The builder's `loam-team-installs` lock (phase 7's 10.7), so no install names a copy this deletes meanwhile. */
		teamLock?: <T>(work: () => Promise<T>) => Promise<T>;
	}
): Promise<{ deletedRecords: number; updatedProjects: number }> {
	const ops: TypedBatchOperation[] = [];
	const del = (table: string, id: string) => ops.push({ op: 'remove', table, id });

	const personas = await listTable<PersonaV1>(store, PERSONA_TABLE);
	for (const row of personas) {
		if (row.person === person && (!options.workspace || row.workspace === options.workspace)) {
			del(PERSONA_TABLE, row.id);
		}
	}

	const settings = await listTable<{ id: string }>(store, SETTINGS_TABLE);
	for (const row of settings) {
		if (hasPersonSuffix(row.id, person)) del(SETTINGS_TABLE, row.id);
	}

	// The private IDs engines knew them by (`ENGINE_ACCOUNT_TABLE`, #5639).
	for (const row of await listTable<{ id: string }>(store, 'engine-account')) {
		if (hasPersonSuffix(row.id, person)) del('engine-account', row.id);
	}

	const notifications = await listTable<{ id: string; person?: string }>(store, NOTIFICATION_TABLE);
	for (const row of notifications) {
		if (row.person === person) del(NOTIFICATION_TABLE, row.id);
	}

	const sessions = await listTable<{ id: string; person?: string }>(store, COPILOT_SESSION_TABLE);
	const sessionIds = new Set<string>();
	for (const row of sessions) {
		if (row.person === person) {
			sessionIds.add(row.id);
			del(COPILOT_SESSION_TABLE, row.id);
		}
	}

	if (sessionIds.size > 0) {
		const turns = await listTable<{ id: string; session?: string }>(store, COPILOT_TURN_TABLE);
		for (const row of turns) {
			if (typeof row.session === 'string' && sessionIds.has(row.session)) {
				del(COPILOT_TURN_TABLE, row.id);
			}
		}
	}

	for (const table of [
		COPILOT_DELEGATION_TABLE,
		COPILOT_SUGGESTION_TABLE,
		OUTCOME_LABELS_TABLE,
		APPROVAL_HEALTH_TABLE,
		PAGEHIDE_SAVE_TABLE,
		// D220 with D215: a person's unfinished app imports (`app_artifact_import`).
		'app_artifact_import',
		// Phase 7's 13.2 (D230, D232): the person's app event stream, its keys, tombstones, head, rate windows and cursors.
		'app_event',
		'app_event_key',
		'app_event_tombstone',
		'app_event_head',
		'app_event_rate',
		'event_cursor',
		// Phase 7's step 16 (D220, D231): the person's automations, their state, claims, runs and ends, and the taint
		// their deletes kept for an undo.
		'automation',
		'automation_state',
		'automation_state_ver',
		'automation_slot',
		'automation_run',
		'automation_run_key',
		'automation_run_end',
		'automation_runs_head',
		'automation_deleted',
		'app_self_revoked',
		// The hosted relay's rows of the person's running tasks (`RELAY_TASK_TABLE`, #5678).
		'relay-task',
	]) {
		const rows = await listTable<{ id: string; person?: string; owner?: string }>(store, table);
		for (const row of rows) {
			if ((row.person ?? row.owner) === person) del(table, row.id);
		}
	}

	// Unshared personal runs go with the person; shared runs remain on shared projects with an opaque ID.
	const runs = await listTable<{ id: string; person?: string; sharedProjects?: unknown }>(
		store,
		RUN_TABLE
	);
	for (const row of runs) {
		const shared = Array.isArray(row.sharedProjects) && row.sharedProjects.length > 0;
		if (row.person === person && !shared) del(RUN_TABLE, row.id);
	}

	// D220: drafts, self versions and personal artifact store namespaces (installed + preview) are deleted;
	// team versions stay with their opaque publisher id.
	const artifacts = await listTable<{ id: string; owner?: string; workspace?: string }>(
		store,
		APP_ARTIFACT_TABLE
	);
	for (const row of artifacts) {
		if (row.owner === person && (!options.workspace || row.workspace === options.workspace)) {
			del(APP_ARTIFACT_TABLE, row.id);
		}
	}
	const artifactVersions = await listTable<{
		id: string;
		publishedBy?: string;
		audience?: string;
		workspace?: string;
	}>(store, APP_ARTIFACT_VERSION_TABLE);
	for (const row of artifactVersions) {
		if (
			row.publishedBy === person &&
			row.audience === 'self' &&
			(!options.workspace || row.workspace === options.workspace)
		) {
			del(APP_ARTIFACT_VERSION_TABLE, row.id);
		}
	}
	const artifactStore = await listTable<{ id: string; person?: string; workspace?: string }>(
		store,
		APP_ARTIFACT_STORE_TABLE
	);
	for (const row of artifactStore) {
		if (row.person === person && (!options.workspace || row.workspace === options.workspace)) {
			del(APP_ARTIFACT_STORE_TABLE, row.id);
		}
	}
	// A person's confirmed preview baselines (3.7) and their installs (section 10) go with them, and the team copies
	// (10.7) only their installs named, deleted once those are gone (below).
	const copies = new Map<string, boolean>();
	for (const table of [APP_ARTIFACT_BASELINE_TABLE, APP_ARTIFACT_INSTALL_TABLE]) {
		const rows = await listTable<{
			id: string;
			person?: string;
			workspace?: string;
			artifact?: string;
			version?: number;
			audience?: string;
		}>(store, table);
		for (const row of rows) {
			const gone =
				row.person === person && (!options.workspace || row.workspace === options.workspace);
			if (gone) del(table, row.id);
			if (row.audience === 'team' && row.workspace !== undefined) {
				const key = `${encodeURIComponent(row.workspace)}/${row.artifact}/${row.version}`;
				copies.set(key, (copies.get(key) ?? true) && gone);
			}
		}
	}
	const unnamed = [...copies].filter(([, unused]) => unused).map(([key]) => key);

	let deletedRecords = ops.length;
	if (ops.length > 0) await commitBatched(store, ops);
	// Under the lock every install's final write takes, read again: an install made since may name a copy now.
	if (unnamed.length > 0) {
		const sweep = async () => {
			const named = new Set<string>();
			for (const row of await listTable<{
				id: string;
				workspace?: string;
				artifact?: string;
				version?: number;
				audience?: string;
			}>(store, APP_ARTIFACT_INSTALL_TABLE))
				if (row.audience === 'team' && row.workspace !== undefined)
					named.add(`${encodeURIComponent(row.workspace)}/${row.artifact}/${row.version}`);
			const copyOps: TypedBatchOperation[] = unnamed
				.filter((key) => !named.has(key))
				.map((key) => ({ op: 'remove', table: APP_TEAM_COPY_TABLE, id: key }));
			if (copyOps.length > 0) await commitBatched(store, copyOps);
			return copyOps.length;
		};
		deletedRecords += await (options.teamLock ? options.teamLock(sweep) : sweep());
	}

	let updatedProjects = 0;
	if (options.stripProjectAccess) {
		updatedProjects = await serializeStore(store, async () => {
			const projectOps: TypedBatchOperation[] = [];
			const projects = await listTable<ProjectV1>(store, PROJECT_TABLE);
			for (const project of projects) {
				if (options.workspace && project.workspace !== options.workspace) continue;
				if (project.access?.mode !== 'restricted' || !Array.isArray(project.access.members))
					continue;
				if (!project.access.members.includes(person)) continue;
				const next: ProjectV1 = {
					...project,
					access: {
						mode: 'restricted',
						members: project.access.members.filter((member) => member !== person),
					},
					memberEpoch: (project.memberEpoch ?? 0) + 1,
				};
				projectOps.push({
					op: 'put',
					table: PROJECT_TABLE,
					id: project.id,
					data: next as unknown as Record<string, unknown>,
				});
			}
			if (projectOps.length > 0) await commitBatched(store, projectOps);
			await options.afterStrip?.();
			return projectOps.length;
		});
	}

	return { deletedRecords, updatedProjects };
}

/**
 * Collect one store's personal records and one journal's own secret-redacted entries for `person` (D184).
 */
export async function collectPersonExport(
	store: DataAdapter,
	journal: JournalSink | undefined,
	person: string,
	options: {
		workspace: string;
		localMode?: boolean;
		canEnterProject?: (projectId: string) => boolean;
	}
): Promise<AccountExportSliceV1> {
	const localMode = options.localMode === true;

	const personas = (await listTable<PersonaV1>(store, PERSONA_TABLE)).filter(
		(row) => row.person === person && row.workspace === options.workspace
	);

	const settingsRows = await listTable<{ id: string; value?: unknown }>(store, SETTINGS_TABLE);
	const settings = settingsRows
		.filter((row) => isPersonalSettingId(row.id, person, localMode, options.canEnterProject))
		.map((row) => ({ id: row.id, value: 'value' in row ? row.value : row }));

	const notifications = (
		await listTable<Record<string, unknown> & { id: string; person?: string; scope?: unknown }>(
			store,
			NOTIFICATION_TABLE
		)
	)
		.filter((row) => row.person === person && canExportRecord(row, options.canEnterProject))
		.map(cleanNotification);

	const allPersonSessions = (
		await listTable<Record<string, unknown> & { id: string; person?: string; scope?: unknown }>(
			store,
			COPILOT_SESSION_TABLE
		)
	).filter((row) => row.person === person);
	const excludedSessions = new Set<string>();
	const sessions: Array<Record<string, unknown> & { id: string }> = [];
	for (const row of allPersonSessions) {
		if (canExportRecord(row, options.canEnterProject)) sessions.push(row);
		else excludedSessions.add(row.id);
	}
	const sessionIds = new Set(sessions.map((row) => row.id));

	const turns =
		sessionIds.size > 0
			? (
					await listTable<Record<string, unknown> & { id: string; session?: string }>(
						store,
						COPILOT_TURN_TABLE
					)
				).filter((row) => typeof row.session === 'string' && sessionIds.has(row.session))
			: [];

	const delegations = (
		await listTable<
			Record<string, unknown> & { id: string; person?: string; session?: string; scope?: unknown }
		>(store, COPILOT_DELEGATION_TABLE)
	).filter(
		(row) =>
			row.person === person &&
			canExportRecord(row, options.canEnterProject) &&
			!(typeof row.session === 'string' && excludedSessions.has(row.session))
	);

	const suggestions = (
		await listTable<
			Record<string, unknown> & { id: string; person?: string; session?: string; scope?: unknown }
		>(store, COPILOT_SUGGESTION_TABLE)
	).filter(
		(row) =>
			row.person === person &&
			canExportRecord(row, options.canEnterProject) &&
			!(typeof row.session === 'string' && excludedSessions.has(row.session))
	);

	const rawEntries = journal ? await journal.read() : [];
	const ownEntries = rawEntries
		.filter((entry) => isOwnJournalEntry(entry, person))
		.map((entry) => ({
			...redactJournalRecord(entry),
			seq: entry.seq,
		})) as JournalEntry[];

	return {
		personal: {
			personas,
			settings,
			notifications,
			copilot: { sessions, turns, delegations, suggestions },
		},
		journal: ownEntries,
	};
}

function dedupeById<T extends { id: string }>(primary: readonly T[], secondary: readonly T[]): T[] {
	const seen = new Set(primary.map((item) => item.id));
	const out = [...primary];
	for (const item of secondary) {
		if (!seen.has(item.id)) {
			seen.add(item.id);
			out.push(item);
		}
	}
	return out;
}

/**
 * Merge a person's `loam.settings~<person>` row by section and key (hosted.ts ownership rules):
 * browser-only sections (such as `loam.appearance`) and `<workspace>/loam.experiments['~told']`
 * are preserved while server-owned sections/keys overlay them.
 */
function mergePersonSettingsValue(
	localValue: unknown,
	serverValue: unknown,
	workspace: string
): unknown {
	if (!isPlainObject(localValue) || !isPlainObject(serverValue)) {
		return structuredClone(serverValue);
	}
	const merged: Record<string, unknown> = structuredClone(localValue);
	const expSlot = `${workspace}/loam.experiments`;
	for (const [section, keys] of Object.entries(serverValue)) {
		if (!isPlainObject(keys)) {
			merged[section] = structuredClone(keys);
			continue;
		}
		const baseSection = isPlainObject(merged[section])
			? { ...(merged[section] as Record<string, unknown>) }
			: {};
		for (const [k, v] of Object.entries(keys)) {
			if (section === expSlot && k === '~told' && '~told' in baseSection) continue;
			baseSection[k] = structuredClone(v);
		}
		merged[section] = baseSection;
	}
	return merged;
}

function mergeSettingsRows(
	serverRows: readonly { id: string; value: unknown }[],
	localRows: readonly { id: string; value: unknown }[],
	person: string,
	workspace: string,
	canEnterProject?: (projectId: string) => boolean
): Array<{ id: string; value: unknown }> {
	const allowed = (row: { id: string }) => {
		const projectId = projectIdOfSetting(row.id);
		return projectId === undefined || !canEnterProject || canEnterProject(projectId);
	};
	const localById = new Map(localRows.filter(allowed).map((row) => [row.id, row]));
	const out: Array<{ id: string; value: unknown }> = [];
	const seen = new Set<string>();
	const isPersonSettingsRow = (id: string) =>
		id === `loam.settings~${person}` || id === `loam.settings~${encodeURIComponent(person)}`;
	for (const srv of serverRows) {
		if (!allowed(srv)) continue;
		seen.add(srv.id);
		const loc = localById.get(srv.id);
		if (loc && isPersonSettingsRow(srv.id)) {
			out.push({
				id: srv.id,
				value: mergePersonSettingsValue(loc.value, srv.value, workspace),
			});
		} else {
			out.push(srv);
		}
	}
	for (const loc of localById.values()) {
		if (!seen.has(loc.id)) out.push(loc);
	}
	return out;
}

function mergeSlices(
	local: AccountExportSliceV1,
	server: AccountExportSliceV1 | undefined,
	options: { person: string; workspace: string; canEnterProject?: (projectId: string) => boolean }
): { personal: AccountExportSliceV1['personal']; journal: JournalEntry[] } {
	if (!server) return local;
	const { canEnterProject } = options;
	const serverNotifications = (
		server.personal.notifications as unknown as Record<string, unknown>[]
	)
		.filter((row) => canExportRecord(row, canEnterProject))
		.map(cleanNotification);
	const excludedServerSessions = new Set<string>();
	const serverSessions: Array<{ id: string }> = [];
	for (const row of server.personal.copilot.sessions as Array<
		Record<string, unknown> & { id: string }
	>) {
		if (canExportRecord(row, canEnterProject)) serverSessions.push(row);
		else excludedServerSessions.add(row.id);
	}
	const serverTurns = (
		server.personal.copilot.turns as Array<{ id: string; session?: string }>
	).filter((row) => !(typeof row.session === 'string' && excludedServerSessions.has(row.session)));
	const serverDelegations = (
		server.personal.copilot.delegations as Array<
			Record<string, unknown> & { id: string; session?: string }
		>
	).filter(
		(row) =>
			canExportRecord(row, canEnterProject) &&
			!(typeof row.session === 'string' && excludedServerSessions.has(row.session))
	);
	const serverSuggestions = (
		server.personal.copilot.suggestions as Array<
			Record<string, unknown> & { id: string; session?: string }
		>
	).filter(
		(row) =>
			canExportRecord(row, canEnterProject) &&
			!(typeof row.session === 'string' && excludedServerSessions.has(row.session))
	);
	const personal: AccountExportSliceV1['personal'] = {
		personas: dedupeById(server.personal.personas, local.personal.personas),
		settings: mergeSettingsRows(
			server.personal.settings,
			local.personal.settings,
			options.person,
			options.workspace,
			canEnterProject
		),
		notifications: dedupeById(serverNotifications, local.personal.notifications),
		copilot: {
			sessions: dedupeById(
				serverSessions,
				local.personal.copilot.sessions as Array<{ id: string }>
			),
			turns: dedupeById(serverTurns, local.personal.copilot.turns as Array<{ id: string }>),
			delegations: dedupeById(
				serverDelegations,
				local.personal.copilot.delegations as Array<{ id: string }>
			),
			suggestions: dedupeById(
				serverSuggestions,
				local.personal.copilot.suggestions as Array<{ id: string }>
			),
		},
	};
	const journal = [...server.journal, ...local.journal].sort((a, b) =>
		String(a.timestamp).localeCompare(String(b.timestamp))
	);
	return { personal, journal };
}

const sessionChangedError = () =>
	Object.assign(new Error('The person signed in changed before this call ran'), {
		code: 'SESSION_CHANGED',
	});

/** Execute `account-export` in `provider` or `local` mode (D184, #2771). */
export async function executeAccountExport(args: {
	held: LoamAccountAccessV1 | undefined;
	providerMode: boolean;
	person: string;
	workspace: string;
	now: number;
	store: DataAdapter;
	journal: JournalSink | undefined;
	localAccount: () => AccountV1;
	canEnterProject?: (projectId: string) => boolean;
}): Promise<AccountExportV1> {
	if (args.providerMode) {
		if (!args.held?.exportAccount) {
			throw Object.assign(
				new Error('This deployment cannot export account data from its provider'),
				{
					code: 'IDENTITY_PROVIDER_UNAVAILABLE',
				}
			);
		}
		const fromProvider = await args.held.exportAccount(args.person);
		if (fromProvider.provider?.account?.id && fromProvider.provider.account.id !== args.person) {
			throw sessionChangedError();
		}
		const localSlice = await collectPersonExport(args.store, args.journal, args.person, {
			workspace: args.workspace,
			localMode: false,
			canEnterProject: args.canEnterProject,
		});
		const merged = mergeSlices(localSlice, fromProvider.server, {
			person: args.person,
			workspace: args.workspace,
			...(args.canEnterProject ? { canEnterProject: args.canEnterProject } : {}),
		});
		return {
			format: 'loam-account-export',
			version: 1,
			exportedAt: new Date(args.now).toISOString(),
			workspace: args.workspace,
			provider: fromProvider.provider,
			personal: merged.personal,
			journal: merged.journal,
		};
	}

	const account = args.localAccount();
	const localSlice = await collectPersonExport(args.store, args.journal, args.person, {
		workspace: args.workspace,
		localMode: true,
		canEnterProject: args.canEnterProject,
	});
	return {
		format: 'loam-account-export',
		version: 1,
		exportedAt: new Date(args.now).toISOString(),
		workspace: args.workspace,
		provider: {
			account: {
				id: account.id,
				email: account.email,
				name: account.name,
				image: account.image,
				emailVerified: false,
				createdAt: null,
				updatedAt: null,
				recoveredAt: account.recoveredAt,
				methods: account.methods,
				recovery: account.recovery,
				organizations: account.organizations,
			},
			passkeys: [],
			sessions: [],
			connectedAgents: [],
		},
		personal: localSlice.personal,
		journal: localSlice.journal,
	};
}

/** Execute `account-delete` in `provider` mode: provider deletion, local store purge, settle, refresh (D184, #2771). */
export async function executeAccountDelete(args: {
	held?: LoamAccountAccessV1;
	auth: AuthAdapter;
	person: string;
	workspace: string;
	hosted: boolean;
	store: DataAdapter;
	replaying?: boolean;
	reloadProjects?: () => Promise<void>;
	settleSponsored?: (person: string) => Promise<void>;
	clearStagedSaves?: (person: string) => Promise<void>;
	teamLock?: (<T>(work: () => Promise<T>) => Promise<T>) | undefined;
}): Promise<AccountDeleteResultV1> {
	let cleanupPending = false;
	if (!args.replaying) {
		if (!args.held?.deleteAccount) {
			throw Object.assign(new Error('This deployment cannot delete accounts at its provider'), {
				code: 'IDENTITY_PROVIDER_UNAVAILABLE',
			});
		}
		// Provider first: sole-owner (`MEMBER_LAST_OWNER`), cross-tab (`SESSION_CHANGED`), and freshness (`REAUTH_REQUIRED`) refusals leave local data untouched.
		// If the provider committed deletion and returned `503 ACCOUNT_CLEANUP_PENDING`, the user cannot retry
		// (their sessions are gone), so still purge browser-local data and sign out locally.
		try {
			const answer = await args.held.deleteAccount(args.person);
			if (
				answer &&
				typeof answer === 'object' &&
				typeof answer.userId === 'string' &&
				answer.userId !== args.person
			) {
				throw sessionChangedError();
			}
		} catch (cause) {
			if ((cause as { code?: unknown } | null)?.code === 'ACCOUNT_CLEANUP_PENDING') {
				cleanupPending = true;
			} else {
				throw cause;
			}
		}
	}
	// Purge browser/local personal store records (and synchronous pagehide mirror); on non-hosted provider deployments also strip project access and settle agents.
	await purgePersonStore(args.store, args.person, {
		workspace: args.workspace,
		stripProjectAccess: !args.hosted,
		...(!args.hosted && args.reloadProjects ? { afterStrip: args.reloadProjects } : {}),
		...(args.teamLock ? { teamLock: args.teamLock } : {}),
	});
	await args.clearStagedSaves?.(args.person);
	if (!args.hosted && !args.replaying) {
		await args.settleSponsored?.(args.person);
	}
	if (!args.replaying) {
		await args.auth.refresh?.().catch(() => undefined);
	}
	return cleanupPending ? { deleted: true, cleanupPending: true } : { deleted: true };
}

/** Command handler helper for `account-delete` (live + replay parity), kept in this lazy chunk to spare `late-identity`. */
export async function handleAccountDelete(args: {
	held: LoamAccountAccessV1 | undefined;
	auth: AuthAdapter;
	person: string | undefined;
	traceId: string | undefined;
	life: NonNullable<MemberCommandsDeps['lifecycle']>;
	success: <T>(
		data: T,
		extra?: { warnings?: Array<{ code: string; message: string }> }
	) => CommandResult<T>;
	fail: (code: LoamKernelErrorCode, message: string) => CommandResult<never>;
	kernelFailure: MemberCommandsDeps['kit']['kernelFailure'];
	noProvider: () => CommandResult<never>;
	settleSponsored?: (person: string) => Promise<void>;
}): Promise<CommandResult<AccountDeleteResultV1>> {
	const { life, person } = args;
	const { deps, clearStagedSaves, teamLock } = life;
	const workspace = deps.scope.workspace.id;
	// The routing decision's own test (#3833): a port the projection does not back routes nothing, so cleanup stays local.
	const hosted =
		(Boolean(deps.identityPorts?.serverCall) && projectionBacksPort(deps)) ||
		deps.internals?.hostedReplay === true;
	const reloadProjects = () => deps.scope.projects.load(deps.store);
	if (deps.internals?.replaying === true) {
		const recorded = deps.internals.recordedResult?.(args.traceId);
		if (!recorded) {
			return args.kernelFailure(
				'REPLAY_NOT_RECORDED',
				"The journal does not record 'account-delete' under this call, so the replay does not run it",
				'Replay the whole journal the session recorded'
			);
		}
		if (!recorded.success) return recorded as CommandResult<never>;
		if (!person) return args.fail('WORKSPACE_NOT_MEMBER', 'Sign in first');
		await executeAccountDelete({
			auth: args.auth,
			person,
			workspace,
			hosted,
			store: deps.store,
			replaying: true,
			reloadProjects,
			clearStagedSaves,
			teamLock,
		});
		const cleanupPending =
			(recorded.data as { cleanupPending?: unknown } | undefined)?.cleanupPending === true;
		const warnings = recorded.warnings as Array<{ code: string; message: string }> | undefined;
		return args.success(
			cleanupPending ? { deleted: true, cleanupPending: true } : { deleted: true },
			warnings ? { warnings } : undefined
		);
	}
	if (!args.held) return args.noProvider();
	if (!person) return args.fail('WORKSPACE_NOT_MEMBER', 'Sign in first');
	const result = await executeAccountDelete({
		held: args.held,
		auth: args.auth,
		person,
		workspace,
		hosted,
		store: deps.store,
		reloadProjects,
		clearStagedSaves,
		teamLock,
		settleSponsored: args.settleSponsored,
	});
	return args.success(
		result,
		result.cleanupPending
			? {
					warnings: [
						{
							code: 'ACCOUNT_CLEANUP_PENDING',
							message:
								'Your account was deleted at the provider; server workspace cleanup is pending automatic retry',
						},
					],
				}
			: undefined
	);
}
