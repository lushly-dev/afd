/**
 * @fileoverview `@lushly-dev/loam-sdk`: the whole contract an app codes against (phase 1
 * specification, 5.2; D21, D68). Transports and the kernel do not appear in it. Sandboxed code uses
 * `/view`.
 */

import type { Actor, CommandResult } from '@lushly-dev/afd-core';
import type { ManifestV6 } from '@lushly-dev/loam-manifest';

export type { Actor, CommandError, CommandResult } from '@lushly-dev/afd-core';
export { failure, success } from '@lushly-dev/afd-core/result';
export type {
	ManifestV1,
	ManifestV2,
	ManifestV3,
	ManifestV4,
	ManifestV5,
	ManifestV6,
	SpecialistBudgetV1,
	SpecialistManifestV1,
} from '@lushly-dev/loam-manifest';

export type {
	BatchCeilingV1,
	BatchFieldV1,
	BatchItemStateV1,
	BatchItemV1,
	BatchNoticeV1,
	BatchOutcomeKindV1,
	BatchOutcomeV1,
	BatchPreviewV1,
	BatchV1,
	BatchVerbsV1,
} from './batch-review.js';
export { LOAM_CODES } from './codes.js';
export {
	measurePreview,
	PREVIEW_LIMITS_V1,
	type PreviewLimitsV1,
	type PreviewMeasureV1,
} from './preview.js';

export const SDK_VERSION = 1;

export function defineApp(definition: AppDefinitionV1): AppDefinitionV1 {
	return definition;
}

export interface AppDefinitionV1 {
	readonly sdk: 1;
	/** One per command in the manifest, by its full name. `never` so a handler may type its input. */
	handlers: Record<string, AppCommandHandlerV1<never>>;
	/** Runs once, before the first surface renders. Not for commands, which run without it. */
	activate?(context: AppContextV1): void | Promise<void>;
	deactivate?(): void | Promise<void>;
}

export type AppCommandHandlerV1<I = unknown, T = unknown> = (
	input: I,
	context: AppCallContextV1
) => Promise<CommandResult<T>>;

export interface AppCallContextV1 {
	readonly traceId: string;
	readonly actor?: Actor;
	/** Present with the `clock` grant; the same reading for the whole call in a view. */
	now?(): number;
	/** Present with the `random` grant. */
	random?(): number;
	/** Present with the `store` grant. */
	readonly store?: AppStoreV1;
	readonly config: Readonly<Record<string, unknown>>;
	/**
	 * Aborted when the caller gives up on the call, as a project summary's deadline does (phase 2
	 * specification, 7.7). Optional to an app: a handler that ignores it runs on, and its result is unused.
	 */
	readonly signal?: AbortSignal;
	/** For queries only: a nested mutation answers NESTED_MUTATION_REFUSED (5.3). */
	readonly client: LoamClientV1;
	/** The call's effective scope (phase 2 specification, 3.2). */
	readonly scope: ScopeV1;
	/** Present with the `projects` grant (phase 2 specification, 5). */
	readonly projects?: ProjectsV1;
	/** Present with the `settings` grant: this app's own sections (phase 4 specification, 3.8). */
	readonly settings?: SettingsV1;
	/**
	 * Present with the `events` grant: what changed since a cursor (phase 5 specification, 9.2), and the call's own
	 * publishes (phase 7 specification, 13.2).
	 */
	readonly events?: HandlerEventsV1;
}

/** Where a call runs: a workspace, and a project in it (phase 2 specification, 3.1). Ids, never names. */
export interface ScopeV1 {
	/** The workspace's id. */
	readonly workspace: string;
	/** A project's `id`, when the call runs in one. */
	readonly project?: string;
}

/**
 * {@link ProjectsV1} over a client that may call `project-list` and `project-get`, as the `projects`
 * grant lets it: what a view's handler frame gives a handler.
 */
export function projectsOver(client: LoamClientV1, active: string | undefined): ProjectsV1 {
	const get = async (ref: string): Promise<AppProjectV1 | null> => {
		const result = await client.call<AppProjectV1>('project-get', { project: ref });
		return result.success && result.data ? result.data : null;
	};
	return {
		active: () => (active === undefined ? Promise.resolve(null) : get(active)),
		async list() {
			const result = await client.call<{ projects: AppProjectV1[] }>('project-list', {});
			return result.success && result.data ? result.data.projects : [];
		},
		get,
	};
}

/**
 * What the `settings` grant gives an app (phase 4 specification, 3.8): its own sections' resolved values, for the
 * call's person and scope, read through `setting-get` and `setting-list`. Another app's section is
 * `SETTING_NOT_OWNED`; no app writes a setting.
 */
export interface SettingsV1 {
	/** A key's resolved value. Rejects with the refusal's code, `SETTING_NOT_FOUND` or `SETTING_NOT_OWNED` among them. */
	get<T = unknown>(section: string, key: string): Promise<T>;
	/** A section's resolved values, by key. */
	section(section: string): Promise<Record<string, unknown>>;
}

/** {@link SettingsV1} over a client that may call `setting-get` and `setting-list`, as the `settings` grant lets it. */
export function settingsOver(client: LoamClientV1): SettingsV1 {
	const refused = (error: { code?: string; message?: string; suggestion?: string } | undefined) =>
		Object.assign(new Error(error?.message ?? 'The setting could not be read'), {
			code: error?.code,
			suggestion: error?.suggestion,
		});
	return {
		async get<T>(section: string, key: string): Promise<T> {
			const result = await client.call<{ value: T }>('setting-get', { section, key });
			if (!result.success || !result.data) throw refused(result.error);
			return result.data.value;
		},
		async section(section: string) {
			const result = await client.call<{ values: Array<{ key: string; value: unknown }> }>(
				'setting-list',
				{ section }
			);
			if (!result.success || !result.data) throw refused(result.error);
			return Object.fromEntries(result.data.values.map((row) => [row.key, row.value]));
		},
	};
}

/**
 * A notice in the person's inbox (phase 4 specification, 10.1). `source` is derived from the path that pushed it,
 * never given: the pushing app's instance, `agent:<id>`, or `shell`. A confirmation (`kind: 'confirmation'`) is raised
 * by the kernel alone.
 */
export interface NotificationV1 {
	/** `ntf_` and 16 of `[a-z0-9]`. */
	id: string;
	workspace: string;
	person: string;
	source: string;
	kind: 'notice' | 'confirmation';
	/** 1 to 120 characters, plain text. */
	title: string;
	/** 1 to 1,000 characters, plain text; `notification-list` gives it only with `body: true`. */
	body?: string;
	tone: 'info' | 'success' | 'warning' | 'danger';
	/** Where the notice leads: navigation, never execution (10.1), in this workspace. */
	link?: ResourceLinkV1;
	/** One of the source app's own palette commands, which the person runs with `notification-act`. */
	action?: NotificationActionV1;
	/**
	 * A notice whose action ran (`done`), or is running or ran with no outcome recorded (`acting`): claimed before it
	 * runs, so it never runs twice.
	 */
	state?: 'acting' | 'done';
	/** A confirmation's (`kind: 'confirmation'`): set by the kernel alone (phase 4 specification, 7.2). */
	confirmation?: ConfirmationRecordV1;
	scope: ScopeV1;
	createdAt: number;
	readAt?: number;
	archivedAt?: number;
	/** Whose it is, as the shell shows it (6.6), set by the kernel when it lists the notice; never stored. */
	from?: OverlayFromV1;
}

/** Where a confirmation stands (phase 4 specification, 7.2): only `pending` waits for the person. */
export type ConfirmationStateV1 = 'pending' | 'confirmed' | 'declined' | 'expired' | 'withdrawn';

/**
 * A confirmation as the inbox keeps it (10.1, 7.2): the command and input asked for, who asked, and how it ended. Raised
 * by the kernel alone, for a command whose manifest declares a `confirm_prompt`, when an agent or an app that is not
 * active calls it. `input`, and a preview's `data`, are listed only with `notification-list { body: true }` (#2801).
 */
export interface ConfirmationRecordV1 {
	command: string;
	/** Who asked: an app's instance, or `agent:<id>`. */
	caller: string;
	input?: unknown;
	/** The agent's run, which phase 5 sets; answering a whole group is phase 5's. */
	group?: string;
	/** The shell's header, "Requested by <agent> for <person>, in <project>", or "<app> asks to run <command> …". */
	header: string;
	/** The app's `confirm_prompt`, shown beneath the header. */
	prompt: string;
	/** The command's title, which Confirm and Decline name (section 15). */
	title: string;
	/** Whether the command declares itself destructive. */
	danger?: boolean;
	expiresAt: number;
	state: ConfirmationStateV1;
	/** Why it ended as it did: `person`, the person's answer; `access`, the access re-checked on confirm failed. */
	reason?: 'person' | 'access';
	/** The result of the one run the shell made, once confirmed. */
	result?: unknown;
	/** When the person answered it. */
	answeredAt?: number;
	/** How many calls on the same key the shell refused without asking, after the decline ("Declined automatically"). */
	declinedAgain?: number;
	/**
	 * Why an agent was asked (phase 5 specification, 6.2): the mode the kernel resolved, why (`policy`, the person's
	 * autonomy or a destructive command; `taint`; `unit`), the sources a taint names, and the chain of rows that decided
	 * it, as `autonomy-get` gives it. Set by the kernel alone, for an agent's call.
	 */
	asked?: ConfirmationAskedV1;
	/**
	 * A mounted command's preview, which the confirmation re-checks on confirm (phase 5 specification, 7.2): the read, its
	 * canonical digest (SHA-256, base64url), `changed` when it differed from what the person saw before, and for the
	 * person alone its data with its instance's labels (5.1), which no agent's read carries.
	 */
	preview?: ConfirmationPreviewV1;
	/** The copilot session that raised it (phase 5 specification, 6.2): its key holds the session too. */
	session?: string;
	/** The copilot call's trace, which the shell's run carries (phase 5 specification, 3.2, 6.2). */
	trace?: { session: string; turn: number; call: string };
	/**
	 * An `app-preview`'s grants, with the reasons its manifest gives (phase 7 specification, section 6). The reasons and
	 * titles are the draft author's words, so an agent reads only the names (3.7).
	 */
	grants?: Array<{ name: string; reason?: string }>;
	/** An `app-preview`'s commands, as its manifest declares them (phase 7 specification, section 6). */
	commands?: Array<{ name: string; title?: string }>;
}

/** A mounted command's preview on its confirmation (phase 5 specification, 7.2). */
export interface ConfirmationPreviewV1 {
	command: string;
	digest: string;
	changed?: true;
	/**
	 * The preview's data as its server returned it: the person's alone. A list gives it only with `body: true`, and
	 * past 8,192 bytes gives `truncated` and `bytes` in its place (#2801); a read by id gives it whole.
	 */
	data?: unknown;
	/** Whose word labels its parts: `per-part` reads each part's `"trust": "content"`, `whole` is content throughout. */
	labels?: 'whole' | 'per-part';
	/**
	 * Set by a list read whose data was too long to list (#2801): `data` is left out and `bytes` is its size, which a
	 * read by id (`notification-list` with `notification`) shows whole.
	 */
	truncated?: true;
	bytes?: number;
}

/** Why the kernel asked an agent's call (phase 5 specification, 6.2). */
export interface ConfirmationAskedV1 {
	mode: 'ask';
	reason: 'policy' | 'taint' | 'unit';
	sources: string[];
	/** The autonomy rows that decided the mode, a ceiling or the cap, and `destructive` when the command capped it. */
	chain: Array<{ id: string; mode: 'suggest' | 'ask' | 'act'; as: 'mode' | 'ceiling' | 'cap' }>;
	/** The projects a shell command acts on, `null` for the workspace, when it names any; empty when Loam cannot tell. */
	targets?: Array<string | null>;
	/** The connected apps a yes has asked what they hold, and no others, for `document-sync` (D263). */
	apps?: string[];
}

/** What `confirmation-get` answers its caller (7.2). An expired one's `result` is `CONFIRMATION_EXPIRED`. */
export interface ConfirmationV1 {
	state: ConfirmationStateV1;
	reason?: 'person' | 'access';
	result?: CommandResult;
	expiresAt: number;
}

/** One confirmation `confirmation-list` gives its caller (#4358): one it raised that still waits for the person. */
export interface ConfirmationListedV1 {
	notification: string;
	command: string;
	/** The input the command was asked with, as the caller gave it. */
	input?: unknown;
	expiresAt: number;
}

/**
 * The confirmations an app raised, as it reads them (phase 4 specification, 12): `get` reads one's state and outcome,
 * `withdraw` ends one still pending, which never opens the decline window, and `list` gives those still waiting for
 * the person, so an app finds them again after a reload (#4358). An app reads only its own.
 */
export interface ConfirmationsV1 {
	get(notification: string): Promise<ConfirmationV1>;
	withdraw(notification: string): Promise<{ state: 'withdrawn' }>;
	list(): Promise<ConfirmationListedV1[]>;
}

/** {@link ConfirmationsV1} over a caller that may call `confirmation-get`, `-withdraw` and `-list`, as every app may. */
export function confirmationsOver(client: LoamClientV1): ConfirmationsV1 {
	const read = async <T>(name: string, notification?: string): Promise<T> => {
		const result = await client.call<T>(name, notification === undefined ? {} : { notification });
		if (!result.success || !result.data) {
			const error = result.error;
			throw Object.assign(new Error(error?.message ?? 'The confirmation could not be read'), {
				code: error?.code,
				suggestion: error?.suggestion,
			});
		}
		return result.data;
	};
	return {
		get: (notification) => read<ConfirmationV1>('confirmation-get', notification),
		withdraw: (notification) => read<{ state: 'withdrawn' }>('confirmation-withdraw', notification),
		list: async () =>
			(await read<{ confirmations: ConfirmationListedV1[] }>('confirmation-list')).confirmations,
	};
}

/** A notice's action (10.1): one of the pushing app's own palette commands, never a human or owner command. */
export interface NotificationActionV1 {
	command: string;
	label: string;
	input?: Record<string, unknown>;
}

/** What `notification-push` takes (10.2). An agent's notice carries no `action`, but may carry a `link`. */
export interface NotificationInputV1 {
	title: string;
	body?: string;
	tone?: NotificationV1['tone'];
	link?: ResourceLinkV1;
	action?: NotificationActionV1;
}

/**
 * The inbox, as an app reaches it (phase 4 specification, 12): it pushes notices to the person, at its own rate of 10
 * a minute, and never reads them, which are the person's and their agents'.
 */
export interface NotificationsV1 {
	/** Rejects with the refusal's code: `RATE_LIMITED`, `QUOTA_EXCEEDED`, `NOTIFICATION_ACTION_FOREIGN` among them. */
	push(input: NotificationInputV1): Promise<NotificationV1>;
}

/** {@link NotificationsV1} over a caller that may call `notification-push`, as every app may (12). */
export function notificationsOver(client: LoamClientV1): NotificationsV1 {
	return {
		async push(input) {
			const result = await client.call<{ notification: NotificationV1 }>(
				'notification-push',
				input
			);
			if (!result.success || !result.data) {
				const error = result.error;
				throw Object.assign(new Error(error?.message ?? 'The notice was not pushed'), {
					code: error?.code,
					suggestion: error?.suggestion,
				});
			}
			return result.data.notification;
		},
	};
}

/**
 * A link to a resource (documents specification, 9.1): navigation, never execution, so it names no command.
 * An app gives one as data, as in a project summary, and it does nothing until a person follows it.
 */
export type ResourceLinkV1 =
	| { kind: 'document'; document: string; scope: ScopeV1; anchor?: unknown }
	| { kind: 'app'; instance: string; route?: string; scope: ScopeV1 };

/**
 * A place in the shell (phase 5 specification, 9.3): {@link ResourceLinkV1}'s two kinds and four shell targets, so every
 * `ResourceLinkV1` is a `ResourceLinkV2`. An external URL is never one: no kind holds a `url`, and `mounted-ui`'s `uri`
 * is a `ui://` resource its instance advertised.
 */
export type ResourceLinkV2 =
	| ResourceLinkV1
	| { kind: 'project'; project: string; scope: ScopeV1 }
	| {
			kind: 'section';
			section: 'projects' | 'documents' | 'account' | 'settings' | 'inbox' | 'builder';
			/** An artifact, when `section` is `builder` (phase 7's section 8). */
			path?: string;
			/** A settings section or key, when `section` is `settings`. */
			target?: string;
			scope: ScopeV1;
	  }
	| { kind: 'mounted-ui'; instance: string; uri: string; scope: ScopeV1 }
	| { kind: 'confirmation'; notification: string; scope: ScopeV1 };

/** What changed, by kind (phase 5 specification, 9.2's table and 9.8). `mount-notified` is reserved. */
export type EventKindV1 =
	| 'project-created'
	| 'project-updated'
	| 'project-archived'
	| 'project-restored'
	| 'document-created'
	| 'document-updated'
	| 'document-trashed'
	| 'document-restored'
	| 'setting-changed'
	| 'experiment-changed'
	| 'autonomy-changed'
	| 'app-changed'
	| 'notification-pushed'
	| 'confirmation-raised'
	| 'confirmation-answered'
	| 'call-refused'
	| 'app-mutated'
	| 'mount-mutated'
	| 'mount-notified'
	| 'run-started'
	| 'run-updated'
	| 'run-shared'
	| 'run-stopped';

/** Durable run kind (phase 5 specification, 9.8); `automation` is phase 7's (its 13.2), each claim or miss of one. */
export type RunKindV1 = 'copilot-turn' | 'delegation' | 'automation';

/** Durable run lifecycle state (phase 5 specification, 9.8; Agent Engine section 13). */
export type RunStateV1 = 'running' | 'waiting' | 'done' | 'limit' | 'stopped' | 'failed';

/** Call summary recorded on a run (phase 5 specification, 9.8): zero raw inputs, results or content. */
export interface RunCallSummaryV1 {
	command: string;
	mode?: 'act' | 'ask' | 'suggest';
	reason?: 'policy' | 'taint' | 'unit';
	outcome: 'ok' | 'error' | 'pending' | 'suggested';
	code?: string;
}

/** Stored in the `run` table; returned whole as `RunOwnerViewV1` to `person` or `sponsor` (phase 5 specification, 9.8). */
export interface RunV1 {
	/** Durable id (`run_<16 hex>`), minted by the kernel apart from the panel's ephemeral AG-UI `runId`. */
	id: string;
	kind: RunKindV1;
	state: RunStateV1;
	/** Starting actor: `agent:copilot` or `agent:<agentMemberId>`. */
	actor: string;
	/** Person key who initiated/owns the run. */
	person: string;
	/** Present for agent-member delegations (`AgentMemberV1.sponsor`). */
	sponsor?: string;
	agentMember?: string;
	/** Present for `kind: 'delegation'`. */
	specialist?: string;
	session: string;
	/** Turn sequence number (matches `CopilotTurnV1.seq`). */
	turn: number;
	delegation?: string;
	/** Parent turn's durable `RunV1.id` when `kind: 'delegation'`. */
	parentRun?: string;
	scope: ScopeV1;
	/** Canonical project ids (`prj_...`) this run has been explicitly shared into via `run-share`. */
	sharedProjects: string[];
	budget: {
		calls: number;
		rounds: number;
		inputTokens: number;
		outputTokens: number;
		seconds: number;
	};
	spent: {
		calls: number;
		rounds: number;
		inputTokens: number;
		outputTokens: number;
		seconds: number;
	};
	calls: RunCallSummaryV1[];
	/** Source ids that tainted this run (e.g. `['mailfix']`), never content bodies. */
	taintSources: string[];
	startedAt: number;
	updatedAt: number;
	finishedAt?: number;
	stopReason?:
		| 'user-stopped'
		| 'session-changed'
		| 'sponsor-access-lost'
		| 'agent-suspended'
		| 'specialist-removed'
		| 'parent-stopped';
	errorCode?: string;
	/**
	 * Present for `kind: 'automation'` (phase 7 specification, 13.2): the automation, the event's id (`null` for a miss)
	 * and how many events a miss passed.
	 */
	automation?: { id: string; event: string | null; missed?: number };
}

/** Full run view returned by `run-get` to `person` or `sponsor` (phase 5 specification, 9.8). */
export type RunOwnerViewV1 = RunV1;

/** Redacted view returned by `run-get` to a shared-project viewer who is neither `person` nor `sponsor` (9.8, T44). */
export interface RunViewerViewV1 {
	id: string;
	kind: RunKindV1;
	state: RunStateV1;
	/** `'agent:copilot'`, or redacted to `'agent:member'` when started by a scoped `agt_*` agent member. */
	actor: string;
	/** Redacted to `'human:person'` in `provider` mode; `'local'` in `local` mode. */
	person: string;
	specialist?: string;
	/** Filtered strictly to canonical project ids in `sharedProjects` that `decideAccess` admits this viewer to. */
	sharedProjects: string[];
	/** Included only when `parentRun` is itself readable by this viewer. */
	parentRun?: string;
	budget: RunV1['budget'];
	spent: RunV1['spent'];
	calls: RunCallSummaryV1[];
	taintSources: string[];
	startedAt: number;
	updatedAt: number;
	finishedAt?: number;
	stopReason?: RunV1['stopReason'];
	errorCode?: string;
}

/** Summary row returned by `run-list` (with owner vs viewer filtering on `sharedProjects`, `scope` and `actor`, 9.8). */
export interface RunSummaryV1 {
	id: string;
	kind: RunKindV1;
	state: RunStateV1;
	/** For non-owner viewers, `agent:<agentMemberId>` is redacted to `'agent:member'`. */
	actor: string;
	specialist?: string;
	/** Present for owner/sponsor only; omitted for shared-project viewers. */
	scope?: ScopeV1;
	sharedProjects: string[];
	startedAt: number;
	updatedAt: number;
	finishedAt?: number;
	stopReason?: RunV1['stopReason'];
}

/**
 * One event (phase 5 specification, 9.2; Umbel D10's `id` and `seq`): what changed, who changed it and where, never an
 * input, a result or content. An app reads its own positions in the stream, so a gap tells it nothing.
 */
export interface EventV1 {
	/** `ev_<seq>`. */
	id: string;
	/** The stream's position, from 1: the workspace's for a person or an agent, the app's own for an app. */
	seq: number;
	/** `v1.<seq>`: as `since`, the events after this one. */
	cursor: string;
	/** Epoch milliseconds, the journal entry's. */
	at: number;
	kind: EventKindV1;
	/** The command whose journal entry it came from. */
	command: string;
	/** `human:<person>`, `agent:<id>`, `app:<instance>` or `system:shell`; to an app, every person is `human:person`. */
	actor: string;
	/** `human:<person>`, when an agent acted for one; never given to an app. */
	onBehalfOf?: string;
	scope: ScopeV1;
	/** The app or mounted instance it belongs to. */
	instance?: string;
	/** Where it happened, to open with `shell-open`. */
	subject: ResourceLinkV2;
}

/** A wakeup (principle 14): what kinds a surface may read changed, never a delivery; read them with `events.list`. */
export interface EventHintV1 {
	kinds: EventKindV1[];
	instances?: string[];
	/** The surface's readable head, `v1.<seq>`. */
	cursor: string;
}

/**
 * How an agent's call of one of this app's commands goes, while it goes (#5635): enough to show where the agent works,
 * and nothing of what the call was given or answered. A page hears of a call once it reached the app, so never of one a
 * person was asked about or a rule stopped.
 */
export interface ActivityHintV1 {
	/** The call, the same in each word of it. */
	call: string;
	/**
	 * `working` goes on as a task. `stopped` is a task somebody ended, or a call that turned out to need the person first:
	 * when they agree, the same `call` starts again.
	 */
	state: 'started' | 'working' | 'done' | 'failed' | 'stopped';
	command: string;
	/** Loam's own agent, a specialist it gave the task to, an agent member of the workspace, or an agent outside Loam. */
	agent: 'copilot' | 'specialist' | 'member' | 'outside';
	/** The name an agent outside Loam gives itself. */
	client?: string;
	/** The Loam document it acts on. */
	document?: string;
	/** The app's own id of what it acts on: the input the manifest names for the command. */
	item?: string;
}

/** `event-list`'s input. */
export interface EventsListOptionsV1 {
	/**
	 * A cursor `event-list` gave; omitted, the latest events and the head. `'acked'` reads after the cursor `consumer` last
	 * stored with `event-ack` (phase 7 specification, 13.2; D232), from the oldest kept when it stored none.
	 */
	since?: string;
	/** 1 to 32 kinds; an unknown kind matches nothing. */
	kinds?: string[];
	instance?: string;
	/** 1 to 200, default 50. */
	limit?: number;
	/** Whose acknowledged cursor `since: 'acked'` reads, `^[a-z][a-z0-9-]{0,31}$`, default `default` (D232). */
	consumer?: string;
}

/** What the `events` grant gives an app (phase 5 specification, 9.2): `event-list`, as a promise. */
export interface EventsV1 {
	list(
		options?: EventsListOptionsV1
	): Promise<{ events: EventV1[]; cursor: string; hasMore: boolean }>;
}

/**
 * What the `events` grant gives a handler (phase 7 specification, 13.2; D230): `event-list`, and `publish`, an event
 * its manifest declares under `[[ui.automations.triggers]]`, named within the app (`'item-added'`), with a payload its
 * schema admits. A mutation's handler alone publishes; the shell holds the call's events and writes them only when the
 * call succeeds. Answers a random id, which orders and counts nothing; rejects with the refusal's `code` and
 * `suggestion` (`EVENT_PUBLISH_IN_QUERY`, `EVENT_NOT_DECLARED`, `EVENT_PAYLOAD_INVALID`, `EVENT_PUBLISH_RATE`,
 * `EVENT_STREAM_UNAVAILABLE`, `APP_PREVIEW_GRANT_REFUSED`).
 */
export interface HandlerEventsV1 extends EventsV1 {
	publish(event: string, payload?: Record<string, unknown>): Promise<{ id: string }>;
}

/**
 * {@link EventsV1} over a client that may call `event-list`: rejects with the refusal's code and suggestion,
 * `GRANT_REQUIRED`, `EVENT_CURSOR_INVALID` and `EVENT_CURSOR_EXPIRED` among them.
 */
export function eventsOver(client: LoamClientV1): EventsV1 {
	return {
		async list(options) {
			const result = await client.call<{ events: EventV1[]; cursor: string; hasMore: boolean }>(
				'event-list',
				options ?? {}
			);
			if (!result.success || !result.data)
				throw Object.assign(new Error(result.error?.message ?? 'The events could not be read'), {
					code: result.error?.code,
					suggestion: result.error?.suggestion,
				});
			return result.data;
		},
	};
}

/**
 * What an app's `ui.project_summary` command returns, for a project's home (phase 2 specification, 7.7).
 * Text, rendered as text. The shell drops what is over a bound.
 */
export interface ProjectSummaryV1 {
	/** At most 8; a label of 1 to 40 characters. */
	counts?: Array<{ label: string; value: number }>;
	/** At most 10; a title of 1 to 120 characters. */
	recent?: Array<{ title: string; updatedAt?: number; link?: ResourceLinkV1 }>;
	/** At most 6. */
	links?: Array<{ label: string; link: ResourceLinkV1 }>;
}

/**
 * What an app's `ui.route_reader` command returns when resolving a routed `kind: 'app'` attachment
 * payload for the copilot (#3586). Must be plain JSON; the kernel enforces the attachment size cap.
 */
export interface RouteReaderResultV1 {
	content: unknown;
}

/**
 * One of an app's `ui.account` sections (phase 3 specification, 5.5 and 12): a tab of the account section, at workspace
 * level, showing the declared surface `surface` (a native app's `main`, `inspector` or custom `sidebar` element, or a
 * view app's `main` resource) through a surface port fixed to the workspace. Its handlers see the caller as
 * `context.actor`, never an email, a session or a credential.
 */
export type AccountSectionV1 = NonNullable<NonNullable<ManifestV6['ui']>['account']>[number];

/** One app entry listed in a shell-owned document menu (menus specification, section 4, D246). */
export interface MenuEntryV1 {
	id: string;
	label: string;
	command: string;
	instance: string;
	app: string;
	input: { document: string };
}

/** A project as an app sees it: no members, and no one who wrote it (phase 2 specification, 4.3). */
export interface AppProjectV1 {
	id: string;
	workspace: string;
	slug: string;
	name: string;
	icon: string;
	status: 'active' | 'archived';
	createdAt: number;
	updatedAt: number;
}

/**
 * How a document type binds to collaboration (documents specification, 3.1; D46): required on every type
 * and copied to each record. `crdt` is refused until the collaboration specification chooses a library.
 */
export interface BindingV1 {
	model: 'command';
	selection: 'none' | 'text-range' | 'item';
	locator: 'none' | 'text-range' | 'item';
	/** Per-property last-writer-wins is D46's default, and the only value until that specification. */
	conflict: 'last-writer-wins';
}

/**
 * A document's record, the shell's (documents specification, 3; D79). Its content is the type's, in the
 * owning plugin's `store` under the document's scope, at {@link documentContentKey}.
 */
export interface DocumentRecordV1 {
	/** `doc_` and 12 characters, from the command's random. */
	id: string;
	workspace: string;
	type: string;
	/** The owning plugin when created. */
	instance: string;
	/** 1 to 200 characters. */
	title: string;
	/** Exactly one scope. */
	scope: ScopeV1;
	/** `w` or `p:<project>`. */
	scopeKey: string;
	/** The actor's id, or `local`. */
	owner: string;
	/** At most 20, each 1 to 40 characters. */
	tags: string[];
	status: 'active' | 'archived' | 'trashed';
	trashedAt: number | null;
	/** The status it had when trashed, which a restore brings back; null when it is not in the trash. */
	trashedFrom: 'active' | 'archived' | null;
	/** The type's, when written last. */
	contentVersion: number;
	/** Copied from the type when created (D46). */
	binding: BindingV1;
	/** 0, raised when it moves between projects; the collaboration service reads it. */
	epoch: number;
	/** The part of its project it is in. One the project does not have, as after a move, is none. */
	part?: string | null;
	createdAt: number;
	updatedAt: number;
	createdBy: string;
	updatedBy: string;
	/**
	 * The app instance that wrote each field last, when an app did (phase 5's 5.3, D200): a copilot read of the record
	 * carries that instance's taint. A person's later write of a field clears its writer and leaves the other's; once
	 * both are cleared it is `{}`. Absent on a record no app wrote either field of. The title of one that a connected app
	 * keeps is that app's own word, `mount:<instance>` (D263).
	 */
	writers?: { title?: string; tags?: string };
	/** Where a connected app keeps it (D263): the record only points there. Absent on a document Loam keeps. */
	source?: DocumentSourceV1;
}

/** A document a connected app keeps, as its own list command last told of it (D263). */
export interface DocumentSourceV1 {
	/** The app's own id for it: any text, compared exactly, and never a path or part of a Loam id. */
	id: string;
	/** When the app says it last changed, by its own clock, which may be ahead of this one; null where it does not say. */
	updatedAt: number | null;
	/** When the app first listed the project without it, or null while it lists it. */
	goneAt: number | null;
	/** Which of its type's kinds it is, by the kind's id, where the app says (D271). */
	kind?: string;
	/** Loam had the app remove it (D271): `trash` where the app can bring it back, `deleted` where it cannot. */
	removed?: 'trash' | 'deleted';
}

/** One registered document type, as `document-type-list` answers it: no content (documents specification, 2.2). */
export interface DocumentTypeV1 {
	id: string;
	title: string;
	icon: string;
	instance: string;
	app: string;
	scopeLevels: Array<'workspace' | 'project'>;
	contentVersion: number;
	/** What `document-create` starts one from. A connected app's are the kinds its type makes, or the type itself (D271). */
	templates: Array<{ id: string; title: string; icon?: string }>;
	surfaces: Array<'editor' | 'embed' | 'inspector'>;
	binding: BindingV1;
	instanceCommands: string[];
	/**
	 * `kit` for a type whose content and editor are the shell's (phase 7 specification, 13.1; D229); `mounted` for a
	 * connected app's, which keeps the document and has no editor here yet (D263).
	 */
	editorKind: 'native' | 'view' | 'kit' | 'mounted';
	/** A kit type's editor: the shell's text or table editor (13.1). */
	kit?: 'text' | 'table';
	/** A table kit type's row, a flat schema (13.1). */
	rowSchema?: KitRowSchemaV1;
	/** What Loam may have a connected app do with one (D271). `delete`, and not `trash`, where it cannot be brought back. */
	can?: Array<'create' | 'rename' | 'trash' | 'delete'>;
}

/** A table kit type's row (phase 7 specification, 13.1): a flat object of up to 32 typed properties. Nothing nests. */
export interface KitRowSchemaV1 {
	type: 'object';
	properties: Record<
		string,
		{
			type: 'string' | 'number' | 'integer' | 'boolean';
			title?: string;
			enum?: Array<string | number | boolean>;
			minimum?: number;
			maximum?: number;
			maxLength?: number;
		}
	>;
	required?: string[];
	additionalProperties: false;
}

/** A kit document's content (13.1): a text type's string, or a table type's rows. */
export type KitContentV1 =
	| string
	| { rows: Array<Record<string, string | number | boolean | null>> };

/**
 * One row of `new-list` (documents specification, 7): a type's template, created by `document-create`, or an
 * app's `ui.new` creator, whose command needs no input.
 */
export type NewItemV1 =
	| {
			kind: 'document';
			type: string;
			template: string;
			title: string;
			icon: string;
			recent: boolean;
			/** Why it is not made now, in a few words: its app is not connected (D271). */
			unavailable?: string;
	  }
	| { kind: 'creator'; instance: string; command: string; title: string; icon: string };

/**
 * One reference between two documents of a workspace (documents specification, 9.3; D81): from a document,
 * to one, by a kind, with an anchor in the from document's locator. Links cross projects freely, and a reader
 * sees only those whose other end it may read.
 */
export interface DocumentLinkV1 {
	/** `lnk_` and 12 characters, from the command's random. */
	id: string;
	workspace: string;
	/** A document's id. */
	from: string;
	/** A document's id. */
	to: string;
	/** JSON, at most 1 KiB: the from document's locator, under its binding. */
	anchor: unknown;
	/** `reference` by default, or `embed`; `^[a-z][a-z-]{0,31}$`. */
	kind: string;
	createdAt: number;
	createdBy: string;
}

/** One row of `document-link-list`: the link, and the other document as the reader may see it (9.3). */
export interface LinkRowV1 {
	link: DocumentLinkV1;
	document: {
		id: string;
		title: string;
		type: string;
		status: DocumentRecordV1['status'];
		scope: ScopeV1;
	};
}

/**
 * What the `documents` grant gives a surface (documents specification, 11): metadata, references and
 * backlinks of the documents the caller may read, within its scope, and opening one. Content is read only
 * through the type's editor and commands, under `store`.
 */
export interface DocumentsV1 {
	get(document: string): Promise<DocumentRecordV1 | null>;
	list(options?: {
		type?: string;
		tag?: string;
		query?: string;
		limit?: number;
	}): Promise<DocumentRecordV1[]>;
	links(document: string): Promise<{ out: LinkRowV1[]; in: LinkRowV1[] }>;
	/** Refused unless this app is the active app or the editor owner, `DOCUMENT_OPEN_NOT_ACTIVE`. */
	open(document: string, options?: { group?: 'active' | 'beside' }): Promise<void>;
}

/** The store key of a document's content, in its type's `store` (documents specification, 3). */
export function documentContentKey(document: string): string {
	return `doc/${document}`;
}

/** What the `projects` grant gives a handler: reads only, never a member (phase 2 specification, 5). */
export interface ProjectsV1 {
	/** The call's effective project, so `null` for a workspace-only app. */
	active(): Promise<AppProjectV1 | null>;
	list(): Promise<AppProjectV1[]>;
	/** By `id` or slug. */
	get(ref: string): Promise<AppProjectV1 | null>;
}

export interface AppContextV1 {
	readonly instance: string;
	readonly app: string;
	readonly version: string;
	readonly config: Readonly<Record<string, unknown>>;
	readonly client: LoamClientV1;
	/** The app's scoped registry: define the app's own elements here. Native only. */
	readonly registry: CustomElementRegistry;
	readonly kit: KitV1;
	readonly overlays: OverlaysV1;
	/** A surface's, with the `documents` grant (documents specification, 11). */
	readonly documents?: DocumentsV1;
	/** With the `settings` grant: this app's own sections (phase 4 specification, 3.8). */
	readonly settings?: SettingsV1;
	/** With the `events` grant: what changed since a cursor (phase 5 specification, 9.2). */
	readonly events?: EventsV1;
	/** The person's inbox, to push a notice to (phase 4 specification, 10.2). */
	readonly notifications?: NotificationsV1;
	/** The confirmations this app raised, read and withdrawn (phase 4 specification, 7.2, 12). */
	readonly confirmations?: ConfirmationsV1;
	/** Gives the person a file to save (D275). Native only. */
	readonly files?: FilesV1;
	/**
	 * Moves this app's route, by `app-route-set`, so the URL follows (phase 2 specification, 11.3). Native
	 * only: a view calls `app-route-set` through its client.
	 */
	navigate?(route: string): Promise<void>;
}

/** A file for the person to save (D275). */
export interface SaveFileV1 {
	/** The name to suggest, in anyone's words: Loam makes it a plain file name, and the person may change it. */
	name: string;
	/** The file's bytes, at most 64 MiB. Loam asks for them once. */
	read(): Promise<Uint8Array>;
}

export interface FilesV1 {
	/**
	 * Gives the person a file to save. Call it as the person's click is handled, before anything is awaited: Loam
	 * refuses a save nobody clicked for (`FILE_SAVE_NOT_ASKED`), and only then calls `read`, so a slow read does not
	 * outlast the click. On the desktop the system asks where, and Loam marks the file as downloaded from the internet
	 * on Windows and macOS; in a browser it is a download. `saved` is false when the person cancelled; in a browser it
	 * is true once the browser has the file, which does not say what the person did with the download. An app is never
	 * told where the file went. It rejects with what `read` rejects with.
	 */
	save(file: SaveFileV1): Promise<CommandResult<{ saved: boolean }>>;
}

export interface LoamClientV1 {
	call<T = unknown>(
		name: string,
		input?: unknown,
		options?: {
			signal?: AbortSignal;
			/** `workspace` runs the call at workspace level, the only widening (phase 2 specification, 3.2). */
			level?: 'workspace';
		}
	): Promise<CommandResult<T>>;
}

export interface AppStoreV1 {
	get<T = unknown>(key: string): Promise<T | undefined>;
	put(key: string, value: unknown): Promise<void>;
	delete(key: string): Promise<void>;
	list(prefix?: string): Promise<Array<{ key: string; value: unknown }>>;
}

/** The elements `kit.define` can load. More join by a new SDK minor, as apps need them. */
export const KIT_ELEMENT_NAMES_V1 = [
	'violet-alert',
	'violet-badge',
	'violet-button',
	'violet-checkbox',
	'violet-dialog',
	'violet-divider',
	'violet-empty-state',
	'violet-icon',
	'violet-icon-button',
	'violet-option',
	'violet-segment',
	'violet-segmented-control',
	'violet-select',
	'violet-slider',
	'violet-spinner',
	'violet-switch',
	'violet-text-area',
	'violet-text-field',
	'loam-list',
	'loam-status-item',
	'loam-embed',
	'loam-batch-review',
	'loam-content-frame',
] as const;

export type KitElementNameV1 = (typeof KIT_ELEMENT_NAMES_V1)[number];

/**
 * The kit elements a worker view may draw (phase 7 specification, 4.2): `KIT_ELEMENT_NAMES_V1`'s 18 Violet elements,
 * without `loam-list`, `loam-status-item`, `loam-embed`, `loam-batch-review` and `loam-content-frame` (0.5; F9 BR1;
 * D267). The renderer's allow-list holds exactly these; one joins by an SDK minor, after a check that each of its
 * inputs has an attribute or JSON form.
 */
export const WORKER_KIT_ELEMENT_NAMES_V1 = [
	'violet-alert',
	'violet-badge',
	'violet-button',
	'violet-checkbox',
	'violet-dialog',
	'violet-divider',
	'violet-empty-state',
	'violet-icon',
	'violet-icon-button',
	'violet-option',
	'violet-segment',
	'violet-segmented-control',
	'violet-select',
	'violet-slider',
	'violet-spinner',
	'violet-switch',
	'violet-text-area',
	'violet-text-field',
] as const satisfies readonly KitElementNameV1[];

export type WorkerKitElementNameV1 = (typeof WORKER_KIT_ELEMENT_NAMES_V1)[number];

/**
 * `loam-content-frame` (D267): shows HTML someone else wrote, such as a mail message, where it runs no script, sends no
 * request, follows no link and reaches nothing outside its frame. It is as tall as its content. It fires
 * `loam-content-ready` once the content is on screen, or `loam-content-unavailable` when it cannot show it, as in a
 * deployment with no sandbox origin: then show the content's text. Neither event bubbles.
 */
export interface ContentFrameElementV1 extends HTMLElement {
	/** What the content is, which names the frame. */
	heading: string;
	/** The HTML to show, set as a property. */
	html: string;
}

export interface KitV1 {
	/** Defines the named kit elements in this app's scoped registry. */
	define(names: readonly KitElementNameV1[]): Promise<void>;
}

export interface OverlaysV1 {
	toast(input: ToastInputV1): Promise<CommandResult<OverlayRefV1>>;
	/**
	 * A popover anchored on an element of this app's own surface that carries `data-loam-anchor` (phase 4
	 * specification, 6.3, 6.4): light dismiss, one per invoker, closed on an app switch. Only while the app is active.
	 */
	popover?(input: PopoverInputV1): Promise<CommandResult<OverlayRefV1>>;
	/** Resolves when the modal closes, for whatever reason. */
	modal(input: ModalInputV1): Promise<OverlayResultV1>;
	/**
	 * A non-modal dialog (phase 4 specification, 6.1, 6.4): parked while another app is active and restored when this
	 * one is again, or cancelled on leaving with `cancelOnLeave`; at most three per instance. Resolves when it closes.
	 */
	dialog?(input: DialogInputV1): Promise<OverlayResultV1>;
	/** A prompt in the overlay slot (6.1, 6.4): resolves when it is answered, a confirm with the person's `value`. */
	prompt?(input: PromptInputV1): Promise<OverlayResultV1>;
}

/** What a surface's element receives. Assigned before it connects. */
export interface LoamSurfaceElementV1 extends HTMLElement {
	context?: AppContextV1;
	/** The selection, for `main` and `inspector` under `list-detail`. */
	selection?: string | null;
	/** The scope the surface was created in, fixed for its life (phase 2 specification, 7.6). */
	scope?: ScopeV1;
	/** The app's route, the URL's rest. */
	route?: string;
	/** The level the selection was made at, in a dual-scope app's sidebar. */
	selectionLevel?: 'workspace' | 'project';
	/**
	 * With the `settings` grant: called when this app's own sections changed, by full id (phase 4 specification, 3.8).
	 * Read them again with `context.settings`.
	 */
	settingsChanged?(sections: string[]): void;
	/**
	 * With the `events` grant: a wakeup when events this app may read were projected (phase 5 specification, 9.2),
	 * coalesced, never a delivery. Catch up with `context.events.list({ since })`.
	 */
	eventsChanged?(hint: EventHintV1): void;
	/**
	 * Called as an agent works in this app, in this surface's scope (#5635). Show its place on the page, by `item` or
	 * `document`, until the call ends. A page that opens in the middle of a call may hear its end alone.
	 */
	activityChanged?(activity: ActivityHintV1): void;
}

/**
 * The document an editor renders (documents specification, 5.6). Assigned before the element connects; a
 * new title is a new object.
 */
export interface DocumentRefV1 {
	readonly id: string;
	readonly type: string;
	readonly title: string;
	readonly scope: ScopeV1;
	readonly contentVersion: number;
	readonly binding: BindingV1;
	/** True in an embed. */
	readonly readOnly: boolean;
}

/** Another call changed a document: an instance command that is a mutation succeeded (5.7). */
export interface DocumentChangeV1 {
	readonly document: string;
	readonly command: string;
	readonly seq?: number;
}

/**
 * A document-instance mutation command the shell can stage synchronously on `pagehide` so an
 * IndexedDB reload does not lose unsaved edits before the async `save()` finishes (#3399).
 */
export interface EditorPendingSaveV1 {
	readonly command: string;
	readonly input: Record<string, unknown>;
}

/**
 * A document type's native editor (documents specification, 5.6). Every hook is optional, and all are called
 * by the shell. Its `context.client` is a surface port created with the document's scope.
 */
export interface LoamEditorElementV1 extends LoamSurfaceElementV1 {
	document?: DocumentRefV1;
	/** Write through the type's own commands. Rejecting keeps the tab dirty. */
	save?(): Promise<void>;
	/**
	 * Synchronous snapshot of the save command to stage on `pagehide`, or `null` when clean or
	 * nothing can be staged yet (#3399).
	 */
	pendingSave?(): EditorPendingSaveV1 | null;
	/** Called before the element is dropped. Not given a time limit. */
	dispose?(): void | Promise<void>;
	/**
	 * Another call changed this document: re-read it. Called on every open editor of it, this one's own calls
	 * included (5.7).
	 */
	documentChanged?(change: DocumentChangeV1): void;
}

/**
 * What an editor dispatches, bubbling and composed, from its element, on each edit, not only when its state
 * changes: `detail` is `{ dirty: boolean }`. The shell's autosave timer restarts on each, and a leaving editor
 * counts them to know of an edit made after its save began (documents specification, 5.5).
 */
export const EDITOR_DIRTY_EVENT = 'loam-editor-dirty';

/** What an editor dispatches, bubbling and composed, from its element: `detail` is the selection, or null. */
export const EDITOR_SELECTION_EVENT = 'loam-editor-selection';

export type OverlayKindV1 = 'toast' | 'modal' | 'popover' | 'dialog' | 'prompt' | 'global';

export interface OverlayRefV1 {
	overlayId: string;
	owner: string;
	kind: OverlayKindV1;
	lifetime: 'transient' | 'session';
	/**
	 * A toast that also landed in the inbox, as a sticky one does (phase 4 specification, 6.1): the notice's id, so a
	 * sticky toast's "Open inbox" opens the inbox at it (6.7).
	 */
	notification?: string;
}

export interface ToastInputV1 {
	message: string;
	tone?: 'info' | 'success' | 'warning' | 'danger';
	durationMs?: number;
	/** Never times out: it stays until it is dismissed (phase 4 specification, 6.1). */
	sticky?: boolean;
	/**
	 * Where the toast leads, navigation and never execution (documents specification, 9.1): a document, or an app with
	 * no `route`, which is what `toast-show` takes.
	 */
	link?: ToastLinkV1;
}

export interface ModalInputV1 {
	title: string;
	body: string;
	confirmLabel?: string;
	cancelLabel?: string;
	danger?: boolean;
	/** Up to three answers in place of confirm (phase 4 specification, 6.4); cancel stays. */
	actions?: OverlayActionV1[];
	/** A native app's own element, defined in its registry, shown under the body; never a view's (6.4). */
	element?: string;
}

/**
 * An answer an overlay offers (6.4): its `id` is the result it closes with. One may be the `default`, focused first;
 * `danger` marks a destructive one. An `id` of `cancel` is a cancel.
 */
export interface OverlayActionV1 {
	id: string;
	label: string;
	tone?: 'primary' | 'danger';
	default?: boolean;
}

/** A non-modal dialog (6.4). */
export interface DialogInputV1 {
	title: string;
	body?: string;
	actions?: OverlayActionV1[];
	/** As a modal's: a native app's own element. */
	element?: string;
	/** Cancelled, not parked, when its app stops being active (6.1). */
	cancelOnLeave?: boolean;
}

/**
 * A field of a prompt's value (6.4): text, a number, a choice or a switch. No pattern: an app gives the shell no regular
 * expression (section 17).
 */
export interface PromptFieldV1 {
	type: 'string' | 'number' | 'integer' | 'boolean';
	title?: string;
	description?: string;
	enum?: Array<string | number>;
	minLength?: number;
	maxLength?: number;
	minimum?: number;
	maximum?: number;
}

/** What a prompt asks for: one field, or an object of named fields with the ones it requires. */
export type PromptSchemaV1 =
	| PromptFieldV1
	| {
			type: 'object';
			properties: Record<string, PromptFieldV1>;
			required?: string[];
	  };

/**
 * A prompt in the slot (6.4). With no `schema`, it asks for one line of text. The input has no `for`: the kernel alone
 * sets that on its own prompts.
 */
export interface PromptInputV1 {
	title: string;
	body?: string;
	schema?: PromptSchemaV1;
	/** The value it starts with. */
	value?: unknown;
	confirmLabel?: string;
	cancelLabel?: string;
	danger?: boolean;
	/** The shell's close prompt only (phase 4 specification, 7.3): Save, Discard and Cancel. `prompt-open` refuses it. */
	actions?: OverlayActionV1[];
}

/** The shell's strip under the title bar (6.1), set by the kernel alone, one per id. */
export interface GlobalInputV1 {
	id: string;
	message: string;
	tone?: 'info' | 'warning' | 'danger';
}

/** A toast's link (6.4): a resource link with no document `anchor` and no app `route`. */
export type ToastLinkV1 =
	| { kind: 'document'; document: string; scope: ScopeV1 }
	| { kind: 'app'; instance: string; scope: ScopeV1 };

/** Where a popover is anchored: a `data-loam-anchor` value inside one of the owner's surfaces (6.3). */
export interface OverlayAnchorV1 {
	/** The surface, as the manifest names it: `main`, `sidebar`, `inspector` or `panel`; the shell's own is `shell`. */
	surface: string;
	anchor: string;
}

/** A menu popover's item: one of the owner's own palette commands, run as the person when they pick it (6.4). */
export interface PopoverItemV1 {
	command: string;
	label: string;
	input?: Record<string, unknown>;
}

/** A popover (6.4): an info popover's text, or a menu of the owner's own commands. */
export type PopoverInputV1 =
	| { anchor: OverlayAnchorV1; kind: 'info'; title?: string; body: string }
	| { anchor: OverlayAnchorV1; kind: 'menu'; label?: string; items: PopoverItemV1[] };

/**
 * Whose an overlay is, as the shell shows it, set by the kernel alone (6.6): an app's "From <app>", an agent's toast
 * "From <agent>, for <person>" (`person` null for a page no one is signed in to). The shell's own carries none.
 */
export type OverlayFromV1 =
	| { kind: 'app'; title: string }
	| { kind: 'agent'; agent: string; person: string | null };

export interface OverlayV1 extends OverlayRefV1 {
	input:
		| ToastInputV1
		| ModalInputV1
		| PopoverInputV1
		| DialogInputV1
		| PromptInputV1
		| GlobalInputV1;
	/** Absent on the shell's own (6.6). */
	from?: OverlayFromV1;
	/**
	 * A muted app's toast (phase 4 specification, 3.7): the shell runs its timer and never shows it. Only the shell's
	 * own list says so; the app's never does.
	 */
	hidden?: true;
	/** `parked` for a dialog whose app is not active (6.2); absent while open. */
	state?: 'parked';
	/**
	 * On the kernel's own prompts only (6.1): the command it asks for, and the caller that raised it. Step 6 adds what the
	 * prompt is: the palette's `input` prompt (7.1), a `confirmation` with the input it would run (7.2), or the `close`
	 * prompt (7.3).
	 */
	for?: {
		command: string;
		caller?: string;
		kind?: 'input' | 'confirmation' | 'close';
		/** A confirmation's input as it will run, or the one a copilot suggested, shown beneath the prompt (7.1's R15, 7.2). */
		input?: unknown;
		/** A released mounted command's preview, for the person (phase 5 specification, 7.2). */
		preview?: ConfirmationPreviewV1;
		/** The palette's input prompt: the scope it opened in, which its fill runs in (7.1). */
		scope?: ScopeV1;
		/** The close prompt: the tab whose close it asks about (7.3), and its document. */
		tab?: string;
		document?: string;
	};
	/** On an app's dialog, modal or prompt: the scope it was opened in, which its element's mount keeps (D83). */
	scope?: ScopeV1;
}

/**
 * Why an overlay moved (6.2). Toasts and popovers move by `user`, `timeout`, `app-switch`, `cap`, `person`, `replaced`,
 * `inbox` (a sticky toast's Open inbox, the shell's alone) and `anchor` (a popover whose anchor left the page, phase 4's
 * step 3); the rest are the dialogs', prompts' and confirmations' (steps 4 to 6).
 */
export type OverlayReasonV1 =
	| 'user'
	| 'timeout'
	| 'app-switch'
	| 'cap'
	| 'park'
	| 'restore'
	| 'person'
	| 'replaced'
	| 'inbox'
	| 'withdrawn'
	| 'anchor';

export interface OverlayResultV1 {
	overlayId: string;
	/** `confirm`, `cancel`, `dismissed`, or the `id` of the action the person chose (6.4). */
	result: 'confirm' | 'cancel' | 'dismissed' | (string & {});
	reason: OverlayReasonV1;
	/** A menu popover's picked item, by index, or a prompt's value (6.4). */
	value?: unknown;
}
