/**
 * @fileoverview The trust records on the hosted lane (phase 6 specification, section 6; D103; step 5): the commands a
 * browser runs on the hosted server in a hosted `provider` deployment, and the snapshot its copy is settled from. Shared
 * by the browser's kernel, the server's and `loam-host`; nothing here runs at import, so first paint pays for none of
 * it unless a module it already loads names it.
 */

import type { Actor, CommandResult } from '@lushly-dev/afd-core';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import type { ClosedProjectsV1 } from './scope/project-closed.js';
import type { ProjectV1, WorkspaceAppV1 } from './scope/records.js';
import type { AutonomyResolutionV1, AutonomyRowV1 } from './settings/autonomy-rules.js';
import type { StoredSettingV1 } from './settings/setting-rules.js';
import type { SettingRowV1 } from './settings/types.js';

/** Prefix and id patterns for server-owned confirmations (`sntf_`) vs browser-local notices (`ntf_`) (phase 5, 10.1). */
export const SERVER_NOTIFICATION_PREFIX = 'sntf_';
export const SERVER_NOTIFICATION_ID = /^sntf_[a-z0-9]{16}$/;
export const ANY_NOTIFICATION_ID = /^s?ntf_[a-z0-9]{16}$/;

/**
 * Whether `actor` is an agent on the desktop's inbound endpoint (phase 6, 10.8), `inbound/index.ts`'s `INBOUND_AGENT` or a
 * named client's: whose calls to an app nobody trusted always ask, and whose questions are its client's alone.
 */
export const isOutsideAgent = (actor: Actor | undefined): actor is Actor & { kind: 'agent' } =>
	actor?.kind === 'agent' && /^loam-inbound(?:-|$)/.test(actor.id ?? '');

/** Why an outside agent is asked for: the app is not `trusted`, or it is, and its manifest does not list the command. */
export type OutsideAskV1 = 'outside' | 'unlisted';

/**
 * Why an outside agent's own call of a mounted app's command is asked for whatever the rows say (#5633), or undefined where
 * it is not: the app's entry vouches for the `labels` of its parts, or the app is trusted with that command, whose `trust` its
 * manifest's list gives it. What Loam has the app do for the agent is asked for by the same check (D271).
 */
export const asksOutside = (
	{ labels, trust }: { labels?: string | undefined; trust?: unknown },
	trusted: boolean | undefined
): OutsideAskV1 | undefined =>
	labels === 'per-part' || (trusted && trust !== undefined)
		? undefined
		: trusted
			? 'unlisted'
			: 'outside';

/** What an agent's `document-sync` would ask (D263): the connected apps, for its card to name, and why an outside agent asks. */
export interface SyncAskedV1 {
	apps: string[];
	outside?: OutsideAskV1 | undefined;
	/** What a card says of them, by the names they have as it is written. */
	says: string;
}

/** Where an agent's `document-sync` holds its {@link SyncAskedV1}, as {@link CHANGE_ASKED} is held. */
export const SYNC_ASKED = Symbol.for('dev.loam/sync-asked');

/**
 * What an agent's `document-create`, `-rename`, `-trash` or `-restore` would have a connected app do (D271): one question
 * is asked for both, by the rule of the app's own command and of Loam's, whichever is stricter.
 */
export interface ChangeAskedV1 {
	instance: string;
	/** What a card says that the app does, and why it is asked about one that the app marks and can bring back. */
	says: string;
	marked?: string;
	/** The app's own command, and why an outside agent's own call of it is asked for ({@link asksOutside}). */
	command: string;
	outside?: OutsideAskV1 | undefined;
	/** It cannot be brought back, so an agent always asks. */
	deletes: boolean;
	/** What a suggestion of one that cannot be brought back holds in place of the call's own input, and says. */
	suggests?: { input: object; says: string };
	/** The rule of the app's command, once the call is decided, and what it is always asked for, or null. */
	rule?: AutonomyResolutionV1;
	held?: 'destructive' | 'approval' | null;
}

/** Where an agent's call holds its {@link ChangeAskedV1}, once it has been checked: no input or `_meta` carries a symbol. */
export const CHANGE_ASKED = Symbol.for('dev.loam/change-asked');

/**
 * Either of the two in the metadata of an answer that the app had no part in, a question among them: the journal holds it,
 * and a replay asks the same by it, whatever the app is by then.
 */
export const CHANGE_KEPT = 'dev.loam/change-asked';

export const changeAskedOf = (context: object | undefined): ChangeAskedV1 | undefined =>
	(context as { [CHANGE_ASKED]?: ChangeAskedV1 } | undefined)?.[CHANGE_ASKED];
export const syncAskedOf = (context: object): SyncAskedV1 | undefined =>
	(context as { [SYNC_ASKED]?: SyncAskedV1 })[SYNC_ASKED];

/** The app that raised the confirmation in `bucket`: its own, or one it raised for an agent outside Loam (`clientOpener`). */
export const raisingApp = (bucket: string | undefined): string | undefined =>
	` ${bucket ?? ''}`.split(' app:').slice(1).pop();

/** The eleven phase 6 step 5 / #2781 writes routed unconditionally before step 16 (phase 5, 10.1.7). */
export const ROUTED_WRITES_V1: readonly string[] = Object.freeze([
	'project-create',
	'project-update',
	'project-archive',
	'project-restore',
	'workspace-app-set',
	'agent-member-add',
	'agent-member-update',
	'agent-member-remove',
	'agent-member-confirm',
	'agent-member-decline',
	'agent-member-withdraw',
]);

/**
 * Phase 7's team commands the server serves (its 10.1, 10.3; step 11): routed whatever their input, and refused by
 * `HostModule.callAs`; `app-revoke` is step 13's.
 */
export const TEAM_SERVER_COMMANDS = Object.freeze([
	'app-version-offer',
	'app-version-files',
	'app-publish-approve',
	'app-publish-decline',
	'app-publish-withdraw',
	'app-revoke',
] as const);

/**
 * Phase 7's automations on the hosted lane (its 13.2; step 16): the records' writes and reads, and the internal
 * `app-event-append`, `automation-claim`, `automation-settle` and `automation-run-list`, which take the person from the
 * session. Served by `api/kernel/call` but never routed: the browser's own commands check what needs the person's apps
 * and send the rest, so an agent's call is decided in the browser as any other. Refused by `HostModule.callAs`.
 */
export const AUTOMATION_SERVER_COMMANDS = Object.freeze([
	'app-event-append',
	'automation-claim',
	'automation-settle',
	'automation-run-list',
	'automation-create',
	'automation-list',
	'automation-delete',
] as const);

/** The internal ones (13.2): no `expose.agent`, never journaled, and in no command list. */
export const AUTOMATION_INTERNAL_COMMANDS: readonly string[] = Object.freeze([
	'app-event-append',
	'automation-claim',
	'automation-settle',
	'automation-run-list',
]);

/** Run on the hosted server from a browser, in a hosted provider deployment (phase 6, 6.1; phase 5, 10.1). */
export const SERVER_COMMANDS = Object.freeze([
	'project-create',
	'project-update',
	'project-archive',
	'project-restore',
	'workspace-app-set',
	'agent-member-add',
	'agent-member-update',
	'agent-member-remove',
	'agent-member-confirm',
	'agent-member-decline',
	'agent-member-withdraw',
	'trust-record-snapshot',
	'trust-record-migrate',
	'autonomy-set',
	'experiment-enable',
	'experiment-disable',
	'setting-set',
	'setting-reset',
	'notification-act',
	'notification-read',
	'notification-archive',
	...TEAM_SERVER_COMMANDS,
	...AUTOMATION_SERVER_COMMANDS,
] as const);

export type ServerCommandV1 = (typeof SERVER_COMMANDS)[number];

/** The routed writes: every server command but the two transport-only commands (`snapshot` and `migrate`). */
export const ROUTED_WRITES: readonly string[] = Object.freeze(
	SERVER_COMMANDS.filter(
		(name) =>
			name !== 'trust-record-snapshot' &&
			name !== 'trust-record-migrate' &&
			!(AUTOMATION_SERVER_COMMANDS as readonly string[]).includes(name)
	)
);

const ALWAYS_ROUTED: ReadonlySet<string> = new Set([
	...ROUTED_WRITES_V1,
	'autonomy-set',
	'experiment-enable',
	'experiment-disable',
	...TEAM_SERVER_COMMANDS,
]);

/**
 * Whether a browser call to `command` with `input` routes to the hosted server in a hosted `provider` deployment
 * (phase 5 specification, 10.1.1). Transport-only commands (`trust-record-snapshot`, `trust-record-migrate`) return
 * false here; see {@link isServerCommandCall} for what `/loam/kernel/call` admits.
 */
export function isServerRoutedCall(command: string, input?: unknown): boolean {
	if (ALWAYS_ROUTED.has(command)) return true;
	if (command === 'setting-set' || command === 'setting-reset') {
		const level =
			typeof input === 'object' && input !== null
				? (input as { level?: unknown }).level
				: undefined;
		return level === 'workspace' || level === 'project';
	}
	if (
		command === 'notification-act' ||
		command === 'notification-read' ||
		command === 'notification-archive'
	) {
		const id =
			typeof input === 'object' && input !== null
				? (input as { notification?: unknown }).notification
				: undefined;
		return typeof id === 'string' && SERVER_NOTIFICATION_ID.test(id);
	}
	return false;
}

/**
 * Whether `/loam/kernel/call` serves `(command, input)` (phase 5 specification, 10.1.1): the two transport-only commands,
 * phase 7's automations (its 13.2), plus every routed write whose input matches the routing rule. Any other pair is refused `404 SERVER_COMMAND_NOT_SERVED`.
 */
export function isServerCommandCall(command: string, input?: unknown): boolean {
	return (
		command === 'trust-record-snapshot' ||
		command === 'trust-record-migrate' ||
		(AUTOMATION_SERVER_COMMANDS as readonly string[]).includes(command) ||
		isServerRoutedCall(command, input)
	);
}

/** One agent member as `agent-member-list` answers it, filtered for the caller (phase 3 specification, 8.2). */
export interface TrustRecordAgentV1 {
	id: string;
	kind: 'installed' | 'connected';
	sponsor: string;
	status: 'pending' | 'active' | 'suspended';
	[field: string]: unknown;
}

/** One row of the `experiment-enablement` table for a workspace (phase 4, 5.2; phase 5, 10.1.2). */
export interface WorkspaceExperimentRecordV1 {
	id: string;
	workspace: string;
	[field: string]: unknown;
}

/** What `trust-record-snapshot` answers (6.1, 10.1.2): what the session's person sees of the server's trust records. */
export interface TrustRecordSnapshotV1 {
	/** SHA-256 of this snapshot's canonical JSON, without this field: a digest of what this person sees, never a global counter. */
	generation: string;
	/** Only those `project-list` shows this person. */
	projects: ProjectV1[];
	/**
	 * The names of those closed to them (D260), given to a page that asks with `closed: true`; `generation` covers them
	 * either way. Absent from a server before #5769, read as none.
	 */
	closedProjects?: ClosedProjectsV1;
	workspaceApps: WorkspaceAppV1[];
	/** Filtered for the caller, as phase 3's 8.2; installed and connected. */
	agents: TrustRecordAgentV1[];
	/** Workspace- and enterable-project-level rows of `setting` for this workspace (phase 5, 10.1.2). */
	settings?: SettingRowV1[];
	/** Workspace-level `experiment-enablement` rows (enablements, removals, declared) for this workspace. */
	workspaceExperiments?: WorkspaceExperimentRecordV1[];
	/** Logical `AutonomyRowV1` rows for this workspace (workspace rows and enterable project rows). */
	autonomy?: AutonomyRowV1[];
	/** The caller's own `loam.autonomy.cap` entry, or null when unset. */
	personCap?: StoredSettingV1 | null;
	/** The caller's own `<workspace>/loam.experiments` entries, excluding browser-local `'~told'`. */
	personExperiments?: Record<string, StoredSettingV1>;
	/** The caller's own `sntf_*` confirmation rows for enterable scopes, stripped of `KERNEL_ONLY_FIELDS`. */
	confirmations?: NotificationV1[];
	/**
	 * Phase 7's team versions (its 10.5): every approved one for every member, any other only for its publisher and the
	 * owners. Absent from a server before phase 7's step 11, read as none.
	 */
	teamVersions?: TeamVersionV1[];
}

/**
 * What `trust-record-snapshot` answers a page whose `known` generation is still the current one (#5992): the server read
 * and checked everything a snapshot takes, and what it would send is what the page holds.
 */
export interface TrustRecordUnchangedV1 {
	generation: string;
	unchanged: true;
}

/**
 * A version offered to the team (phase 7 specification, 10.2), as the server holds it and each copy shows it: an app
 * version without its files, bundles and manifest, which only `app-version-files` reads.
 */
export interface TeamVersionV1 {
	/** `<artifact>/<version>`: the copy's row id. */
	id: string;
	workspace: string;
	artifact: string;
	version: number;
	/** The server's digest of the offered files, the bundles its check linked and its remote entry's version (5.3). */
	digest: string;
	changelog: string;
	/** The offering person. */
	publishedBy: string;
	audience: 'team';
	approval: {
		state: 'pending' | 'approved' | 'declined' | 'withdrawn';
		by?: string;
		at?: string;
		reason?: string;
		selfApproved?: true;
	};
	revoked?: { by: string; at: string; reason: string };
	/** When the server first recorded the offer, on its clock: it never reads the author's self version. */
	at: string;
	/** The manifest's `plugin.id`, claimed (D209). */
	instance: string;
	/** The manifest's `plugin.title`. */
	title: string;
	/** The manifest's grant names. */
	grants: string[];
	/** The manifest's command names, with the domain. */
	commands: string[];
	/** UTF-8 bytes: the files' JSON envelope, each bundle. */
	sizes: { files: number; view?: number; handlers?: number };
	offeredAt: string;
}

/** What `trust-record-migrate` accepts (phase 5, 10.1.3): browser-local cap and experiment entries to copy once. */
export interface TrustRecordMigrateInputV1 {
	cap?: StoredSettingV1;
	experiments?: Record<string, StoredSettingV1>;
}

/** What `trust-record-migrate` answers (phase 5, 10.1.3). */
export interface TrustRecordMigrateResultV1 {
	migratedCap: boolean;
	migratedExperiments: string[];
	skippedExperiments: string[];
}

/** Why the copy is settled (6.3). */
export type TrustRecordSettleReasonV1 = 'boot' | 'call' | 'refresh' | 'session';

/** `trust-record-settle`'s input (6.3, 10.1.3): journaled as data, so a replay re-runs it. */
export interface TrustRecordSettleInputV1 {
	reason: TrustRecordSettleReasonV1;
	snapshot: TrustRecordSnapshotV1;
	/** A snapshot refused for its size, by its size: `snapshot` is then empty, so the journal keeps the entry whole. */
	oversized?: number;
	/** Person whose one-time browser-local migration completed; written as `loam.trust-records-migrated~<person>` atomically. */
	migratedPerson?: string;
	/** Phase 7's 10.5: the refused snapshot's stop this refresh read before fetching, which only its settle may lift. */
	staleSince?: number;
}

/** The largest snapshot the copy takes, as JSON (6.3): a larger one is `TRUST_RECORDS_TOO_LARGE`. */
export const TRUST_RECORDS_MAX_BYTES = 2 * 1024 * 1024;

/** The most of its session's taint sources a hosted page names for one call (phase 5's 10.2.4). */
export const HOSTED_TAINT_SOURCES = 16;

/** What one routed call sends (6.1): the command, its input and the call's scope. */
export interface ServerCallRequestV1 {
	command: string;
	input: unknown;
	scope: { workspace: string; project?: string };
	/**
	 * The person the shell made the call as, sent beside the body (the `Loam-Person` header), never in it: the server
	 * refuses the call `SESSION_CHANGED` when the session is now another person's, and takes the principal only from the
	 * session (6.2, step 5's trust review).
	 */
	person?: string;
	/** Copilot session id (`cps_*`), set only for `POST <base>api/copilot/call` (phase 5, 10.2.4, 10.2.5). */
	session?: string;
	/** Main-frame session taint sources (1..`HOSTED_TAINT_SOURCES`, unique), sent only on `POST <base>api/copilot/call` when non-empty. */
	taint?: { sources: string[] };
}

/**
 * What the transport answers (6.2), as `server-call.ts` maps it: the server's `CommandResult` unchanged, and the
 * person's snapshot digest after the call when the server answered `200`.
 */
export interface ServerCallAnswerV1 {
	result: CommandResult;
	generation?: string;
}

/** The host's port to the transport (6.1): only a hosted `provider` deployment's browser host gives it. */
export type ServerCallV1 = (request: ServerCallRequestV1) => Promise<ServerCallAnswerV1>;

/** JSON with object keys sorted at every level: the snapshot's digest is over this form (6.1). */
export function canonicalJson(value: unknown): string {
	const sort = (item: unknown): unknown =>
		Array.isArray(item)
			? item.map(sort)
			: item && typeof item === 'object'
				? Object.fromEntries(
						Object.keys(item)
							.sort()
							.map((key) => [key, sort((item as Record<string, unknown>)[key])])
					)
				: item;
	return JSON.stringify(sort(value)) ?? 'null';
}
