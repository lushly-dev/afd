/**
 * @fileoverview What the kernel knows of its apps, in the first-paint chunk (phase 1 specification,
 * 9.1). `apps/` implements it in stage B when a deployment lists an app, and it is imported dynamically,
 * so no first paint loads the readers or the validators (phase 2 specification, 2.2). Before then, and
 * when it cannot load, {@link bootApps} answers from the boot records.
 */

import {
	type Actor,
	type CommandError,
	type CommandMiddleware,
	type CommandResult,
	type JournalRecord,
	success,
} from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { AppCallRegistryOptions, DirectCommandRegistry } from '@lushly-dev/afd-server/direct';
import type { BootProjectionV2, ManifestV6 } from '@lushly-dev/loam-manifest';
import type { AppStoreV1 } from '@lushly-dev/loam-sdk';
import type { MountReleaseV1 } from './apps/mounted-release.js';
import type { StoreQuota } from './apps/store.js';
import type { KernelFieldContext } from './context-fields.js';
import { kernelFailure, LoamKernelError } from './errors.js';
import type { AppKeybinding } from './keybindings.js';
import type { TrustedCallV1 } from './scope/phase4-records.js';
import type { ScopeV1, WorkspaceAppV1 } from './scope/records.js';
import type {
	AppDetail,
	AppInstance,
	AppPort,
	AppSelection,
	AppSummary,
	CommandSummary,
	KernelPorts,
	McpToolCallResult,
} from './types.js';

/**
 * A version of a workspace artifact installed for a person (phase 7 specification, section 10, 3.1 and 3.7): loaded as
 * a worker app of source `artifact`, whose files are the version's and whose store is the artifact's and person's.
 */
export interface ArtifactInstallSpecV1 {
	artifact: string;
	instance: string;
	version: number;
	/** The version's manifest, as its check read it. */
	manifest: unknown;
	bundles: { view?: string; handlers?: string };
	/** Its `store` grant's namespace for a call: the artifact's, the call's person's, installed (3.7). */
	storeFor(context: import('@lushly-dev/afd-core').CommandContext): AppStoreV1;
	/**
	 * The same for the chrome's port, at the scope `active` reads at each operation; each is refused with what `stopped`
	 * answers, as the port's calls are.
	 */
	store(
		active: () => ScopeV1,
		stopped?: () => Promise<CommandResult<never> | undefined>
	): AppStoreV1;
	/**
	 * Asked before each call of its commands: a refusal when the call's person is not the one it is installed for, or
	 * its install is gone (deleted or replaced in another window), so only its owner runs it (section 10).
	 */
	admit?(
		context: import('@lushly-dev/afd-core').CommandContext
	): Promise<CommandResult<never> | undefined>;
	/** Told once the runtime has loaded it, so the builder counts it installed only then. */
	loaded?(): void;
	/**
	 * Why it may no longer be used, as the store holds it now (phase 7's 5.5, 10.6), read at each call, store operation
	 * and event of its port, so what another tab did ends it here too, its running calls finishing.
	 */
	stopNow?(): Promise<CommandResult<never> | undefined>;
	/**
	 * Set when its version is revoked, or the team's records are stale (phase 7's 10.5, 10.6): it loads stopped, its
	 * commands registered and each answering this refusal, with no worker started.
	 */
	stopped?: CommandResult<never>;
	/**
	 * The input schema a copilot reads for a command, in place of its manifest's (3.7: no author prose). The manifest's
	 * own schema still validates the call, so the handler reads the input its author described.
	 */
	describe?(schema: unknown): unknown;
}

/** What the kernel's own call beside a view's differs in: how long it waits, and that it needs no view (D270). */
export interface OwnCallV1 {
	signal: AbortSignal;
}

/** Who owns a command, for the context fields. */
export interface CommandOwner {
	app: string;
	instance: string;
	/** A mounted command: its call is recorded, and a replay does not reach the server (7.6). */
	recorded?: true;
	/** A mounted command's tool, as its server names it (phase 5 specification, 7.3's submit). */
	tool?: string;
	/** A mounted command whose advertised schema discovery replaced: no chord runs it (step 7's R11). */
	replaced?: true;
	/** A mounted command's labels, by its instance entry: `per-part` only when it says so (phase 5 specification, 5.1). */
	labels?: 'whole' | 'per-part';
	/** A mounted instance's manifest description, for `whole` deployer text (#3579). */
	description?: string;
	/** A mounted command the entry names under `commands`, the deployer's own choice (phase 5 specification, 4.5). */
	named?: true;
	/** A mounted command the entry lets other apps call, `expose.apps` (phase 5 specification, 7.5). */
	apps?: true;
	/** The page a mounted command's server names for it, which a document's tab shows (D270). */
	page?: string;
	/** A mounted command its server holds for a person's approval (`approval: 'required'`), for 6.1's bound. */
	approval?: 'required';
	/** What an agent's call of a mounted command does, while its app is trusted and its manifest lists it (#5633). */
	trust?: TrustedCallV1;
	/** Whether a mounted command sends something out, by its manifest or deployer (#5633, #6172). */
	sends?: true;
	/** A mounted command only a person may run (#6402), as what anyone else is answered. */
	peopleOnly?: CommandError;
	/** A mounted command the shell may release for a person, by its entry's preview (phase 5 specification, 7.2). */
	release?: MountReleaseV1;
	/** Whether this mounted command supports MCP Tasks (`optional` | `required`), from `afd-detail` (F8, spec §6.7). */
	task?: 'optional' | 'required';
	/** Read-only command on the same instance that reports this command's work state (`task_state`, spec §7.4). */
	taskState?: string;
	/**
	 * Whether it needs input, by its shape and the validator's parse of `{}`, as New and a chord decide it:
	 * the palette's flag reads it, and falls back to the shape alone for a command with none (documents
	 * specification, 2.1). Set where the validator is, the `apps` chunk.
	 */
	needsInput?: boolean;
}

/** What the kernel's `task-*` commands need from one mounted instance (F8, spec §6.3–§6.5). */
export interface MountedTaskHostV1 {
	readonly instance: string;
	/** Whether `command` can run as a task on this instance right now (spec §6.3 step 4). */
	taskInfo(command: string): {
		eligible: boolean;
		mutation: boolean;
		task?: 'optional' | 'required';
		taskState?: string;
	};
	/** Step 3 of §6.3: project listing and mapped space pin for `command` and `input`. */
	checkScopeAndPin(
		command: string,
		input: unknown,
		context: import('@lushly-dev/afd-core').CommandContext
	): { ok: true; input: unknown } | { ok: false; result: CommandResult<never> };
	/** Step 2 of §6.2: whether this instance is ready and serves the given scope for the actor. */
	canReadScope(scope: ScopeV1, actor: Actor | undefined): boolean;
	/** Send `callToolAsTask` for a previously pinned input (60 s deadline, spec §6.3 step 7). */
	startTask(
		command: string,
		pinnedInput: unknown,
		context: import('@lushly-dev/afd-core').CommandContext
	): Promise<
		| { ok: true; kind: 'task'; task: import('./types.js').McpTaskInfo }
		| { ok: true; kind: 'inline'; result: CommandResult }
		| { ok: false; result: CommandResult<never> }
	>;
	/** Send `getTask` for `upstreamId` (10 s deadline, spec §6.5). */
	getTask(
		upstreamId: string,
		signal?: AbortSignal
	): Promise<
		| { ok: true; state: import('./types.js').McpTaskState; parsedResult?: CommandResult }
		| { ok: false; unknown: true }
		| { ok: false; unknown?: false; result: CommandResult<never> }
	>;
	/** Send `cancelTask` for `upstreamId` (10 s deadline, spec §6.5). */
	cancelTask(
		upstreamId: string,
		signal?: AbortSignal
	): Promise<
		| { ok: true; state?: Partial<import('./types.js').McpTaskState> }
		| { ok: false; unknown: true }
		| { ok: false; unknown?: false; result: CommandResult<never> }
	>;
}

/** One row of `app-command-list`. */
export type AppCommandRowV1 = CommandSummary & {
	inputSchema: unknown;
	destructive?: boolean;
	replay?: 'recorded';
	/** Reported by a mounted server. Displayed: enforcement is the server's own until phase 5 (7.4). */
	approval?: 'required';
	/** Only a person may run it (#6402), so no autonomy is set for it. */
	peopleOnly?: true;
};

/** Full runtime specialist descriptor for a ready app (phase 5 specification, 9.5). */
export interface AppSpecialistRuntimeV1 {
	id: string;
	qualifiedId: string;
	instance: string;
	title: string;
	description: string;
	instructions: string;
	tools: string[];
	budget: {
		calls: number;
		rounds: number;
		inputTokens: number;
		outputTokens: number;
		seconds: number;
	};
	inputSchema?: Record<string, unknown>;
	/** Validates against the manifest's `input_schema` (compiled via `fromJsonSchema` in the `apps` chunk). */
	validateInput?(
		input: unknown
	): { ok: true; value: Record<string, unknown> } | { ok: false; message: string };
	/** Present for deployer-installed agent pack specialists (`pack:<packId>/<id>`, 9.6, T42). */
	pack?: {
		id: string;
		enabled: boolean;
		scopeLevels: ReadonlyArray<'workspace' | 'project'>;
		projects?: readonly string[];
		pinnedTools: ReadonlyArray<{ tool: string; instance: string; app: string }>;
	};
}

/** Slot-scoped resource subscription session for an open `mounted-ui` view (phase 5 §9.3 #4861). */
export interface MountedSlotSubscriptionsV1 {
	subscribe(uri: string): Promise<void>;
	unsubscribe(uri: string): Promise<void>;
	/** Re-check live/eligibility predicates; disposes immediately and returns `false` when no longer allowed. */
	recheck?(): boolean;
	dispose(): void;
}

/** What the app commands do, once `apps/` has loaded. */
export interface AppsRuntime {
	readonly commands: readonly AnyZodCommandDefinition[];
	readonly owners: ReadonlyMap<string, CommandOwner>;
	readonly keybindings: readonly AppKeybinding[];
	/** Ready apps' declared specialists with instructions and compiled input validators (9.5). */
	specialists?(): AppSpecialistRuntimeV1[];
	/** `listed` less the commands of apps that give way to their specialists, as `max` needs; `first` always stays (4.5). */
	giveWay?<T extends { name: string }>(
		listed: readonly T[],
		specialists: ReadonlyArray<Pick<AppSpecialistRuntimeV1, 'tools' | 'pack'>>,
		max: number,
		first: readonly string[]
	): T[];
	/**
	 * The port of `instance`.
	 *
	 * @throws LoamKernelError `APP_NOT_FOUND` or `APP_NOT_READY`
	 */
	port(instance: string): AppPort;
	/** The levels of the app owning `name`, or undefined for a command no app owns (phase 2 specification, 3.4). */
	scopeLevelsOf(name: string): ReadonlyArray<'workspace' | 'project'> | undefined;
	/** The input property `app.resource_keys` names for `name`, with its owner (3.5). */
	resourceKeyOf(name: string): { instance: string; property: string } | undefined;
	/** The input property that says what `name` acts on: `app.resource_keys`, or a mounted tool's `acts_on` (#5635). */
	actsOn?(name: string): string | undefined;
	/** A change of scope clears every selection (4.3). */
	clearSelections(): void;
	/** After hydration: close what a record persisted before its manifest dropped a part. */
	reconcileLayouts(): void;
	/**
	 * A mounted instance's `ui://` view for `shell-open` (phase 5 specification, 9.3): the deployer's `views = true`, the
	 * sandbox origin, the advertised URI and the fetch's bounds, read through its transport. Absent: none is served.
	 */
	mountedView?(instance: string, uri: string, scope: ScopeV1): Promise<CommandResult>;
	/**
	 * An image of that instance for its open view (9.3's amendment for #4859): the same instance checks, then its host's
	 * asset read, by a template the instance advertises and within its bounds. Absent: none is served.
	 */
	mountedAsset?(instance: string, uri: string, scope: ScopeV1): Promise<CommandResult>;
	/**
	 * A `tools/call` from that instance's open view to the instance itself (9.3's amendment for #4860): the same instance
	 * checks, then the person's own call of its command. A call the view may not make rejects; absent, none is served.
	 */
	mountedCall?(
		instance: string,
		params: unknown,
		scope: ScopeV1,
		/** The kernel's own, for the page it opens. */
		own?: OwnCallV1
	): Promise<McpToolCallResult>;
	/**
	 * Slot-scoped resource subscriptions for an open `mounted-ui` view (9.3's amendment for #4861): binds upstream
	 * watches to `(instance, scope)` via `_meta["dev.loam/scope"]`, coalesces external notifications into `onNotify`,
	 * reconnects with backoff + re-read wakeup, and tears down on `dispose`. Absent: none is served.
	 */
	mountedSubscriptions?(
		instance: string,
		scope: ScopeV1,
		/** `person` is the one the slot was opened for, whom a declaring engine is told of (#5639). */
		options: { live(): boolean; onNotify(): void; person: string | undefined }
	): MountedSlotSubscriptionsV1 | CommandResult<never>;
	/** The mounted instances, for `startInstances`. */
	mountedInstances(): string[];
	/** A mounted instance's manifest, which no port gives, reached or not; undefined for a refused one (D263). */
	mountedManifest?(instance: string): ManifestV6 | undefined;
	/** Task operations for a mounted instance (F8, spec §6.3–§6.5). Absent before `apps/` loads or for non-mounted apps. */
	taskHost?(instance: string): MountedTaskHostV1 | undefined;
	/**
	 * The `apps` registry over `commands` (phase 5 specification, 9.1): AFD's `createAppCallRegistry`, whose grant check
	 * is `call-grant.ts`'s rule over these apps, read live. Absent before `apps/` loads, when no app can call another.
	 */
	appCallRegistry?(
		commands: AnyZodCommandDefinition[],
		options: Omit<AppCallRegistryOptions, 'callGrant'>
	): DirectCommandRegistry;
	/** Per-call grant and scope gate for shell document mutations on `interface: 'apps'` (#882). */
	documentAppsGate?: CommandMiddleware;
	/** What `context` is told of `command` where only a person may run it and none may be behind it (#6402). */
	keptFrom?(
		command: string,
		context: import('@lushly-dev/afd-core').CommandContext
	): CommandError | undefined;
	/** Whether `caller` holds a live `[[calls]].documents` grant for shell `command` in `scope` (#882), for `call`. */
	documentCallAllowed?(
		caller: string,
		command: string,
		scope: ScopeV1,
		input?: unknown,
		call?: import('@lushly-dev/afd-core').CommandContext
	): boolean;
	/** Inactive-caller confirmation prompt for shell document mutations on `interface: 'apps'` (#882). */
	documentAppAsk?(
		command: string,
		context: import('@lushly-dev/afd-core').CommandContext,
		isActive: (instance: string) => Promise<boolean>
	): Promise<{ title: string; prompt: string; danger: boolean; instance: string } | undefined>;
	/** Whether `caller` holds a live `calls` grant for another app's `command` (B7). */
	callsGranted?(caller: string, command: string): boolean;
	summaries(): AppSummary[];
	/** `statusItems` answer for `project`, the call's scope, as `setStatusItem` keys them (7.6). */
	detail(instance: string, project?: string): CommandResult<AppDetail>;
	open(instance: string): CommandResult<{ active: string | null; previous: string | null }>;
	close(): CommandResult<{ active: null; previous: string | null }>;
	commandList(instance: string): CommandResult<{ commands: AppCommandRowV1[]; hidden: number }>;
	instances(): AppInstance[];
	/** `app-instance-refresh`: a mounted instance's discovery, or why it cannot run. */
	refreshInstance(instance: string, person?: string): Promise<CommandResult>;
	/**
	 * After `workspace-app-set` enabled `instance`: a mounted one's `app-instance-refresh`, nested in the
	 * call `parent`, and its answer, or nothing (phase 2 specification, 4.1). Absent until stage B has
	 * loaded `apps/`.
	 */
	refreshEnabled?(
		instance: string,
		parent: string,
		actor: Actor | undefined
	): Promise<CommandResult> | undefined;
	/** After `workspace-app-set` disabled `instance`: a mounted one's discovery that still runs answers now (#5933). */
	stopRefresh?(instance: string): void;
	/** What a call of `name` carries in its context: who owns it, and whether it is recorded (7.6). */
	contextOf(name: string, input: unknown): KernelFieldContext;
	/** The `store` grant's quota, for `limit-usage-get` and `store-usage-settle` (phase 4 specification, section 11). */
	storeQuota?: StoreQuota;
	/** A journal entry as it is kept: a mounted server's result is bounded (7.6). */
	redact(record: JournalRecord): JournalRecord;
	/** Register a catalog a journal recorded, with no network. Only a replay has one. */
	applyCatalog(instance: string, catalog: unknown): void;
	/**
	 * Whether a mounted instance is trusted now (#5633), by its record here or by `held`, as the store has it. Absent before
	 * `apps/` loads, when none is.
	 */
	trusted?(instance: string, held?: WorkspaceAppV1): boolean;
	/** The host's way to save a file that a mounted app's page made (#6471). */
	readonly download?: KernelPorts['download'];
	/** The person's own keys, where the host keeps them (#6509). */
	readonly modelKeys?: KernelPorts['modelKeys'];
	/** Open or close each mounted instance's commands to agents after a change of trust, with no network (#5633). */
	followTrust?(): void;
	/** The selected id in `project`'s scope, the call's, and the level it was made at (7.4). */
	selection(instance: string, project?: string): CommandResult<AppSelection>;
	/** Refused for a level the app does not take, or `project` with no project in the call's scope. */
	setSelection(
		instance: string,
		id: string | null,
		level: AppSelection['level'],
		project?: string
	): CommandResult<AppSelection>;
	/** A value is per instance and scope: `project` is the call's, for an app that takes one (7.6). */
	setStatusItem(
		caller: string | undefined,
		id: string,
		value: string,
		project?: string
	): CommandResult<{ id: string; value: string }>;
	/** Forget each app's selection and status values, as a reload does. */
	resetSession(): void;
	/** Each handler frame closed. `deactivate` is the chrome's, since `activate` is (9.5). */
	dispose(): Promise<void>;
	/**
	 * Load an artifact's version as a worker app, in place of an earlier version of it (phase 7 specification, section
	 * 10): refused when its id, a domain or a command is another app's. Absent before `apps/` loads.
	 */
	installArtifact?(spec: ArtifactInstallSpecV1): CommandResult<{ instance: string }>;
	/** `installArtifact`'s refusals, decided without loading it, so `app-publish` refuses before it writes. */
	checkArtifactInstall?(
		spec: Pick<ArtifactInstallSpecV1, 'instance' | 'manifest' | 'bundles'> & { artifact?: string }
	): CommandResult<never> | undefined;
	/** Unload an installed artifact's instance; false when none is loaded under that id. */
	uninstallArtifact?(instance: string): boolean;
	/**
	 * Stop a loaded artifact's instance (phase 7's 10.6): its view closes and every new call answers `refusal`; `now`
	 * also ends its workers at once and answers its running calls with `refusal`, else they finish and its handler
	 * worker ends after the last. False when none of `artifact` is loaded under that id, as when another app made since
	 * has it.
	 */
	stopArtifact?(
		instance: string,
		artifact: string,
		refusal: CommandResult<never>,
		now: boolean
	): boolean;
	/** Ask again why a loaded artifact's instance may no longer be used, so one replaced and then revoked says so (10.6). */
	recheckArtifact?(instance: string): Promise<unknown>;
	/** Whether `instance` came with the deployment, shipped or connected, and was not made in the builder. */
	deployed?(instance: string): boolean;
}

/** The rail's order: `order`, then the instance (phase 2 specification, 7.3). */
export const byOrder = (a: AppSummary, b: AppSummary): number =>
	a.order - b.order || (a.instance < b.instance ? -1 : 1);

/** The answer for an instance no deployment lists. */
export function unknownApp(instance: string): CommandResult<never> {
	return kernelFailure(
		'APP_NOT_FOUND',
		`No app instance '${instance}' is deployed`,
		'List the instances with app-list'
	);
}

/** No deployment, or one that lists no app. */
export const EMPTY_APPS: AppsRuntime = Object.freeze({
	commands: [],
	owners: new Map(),
	keybindings: [],
	port(instance: string): never {
		throw new LoamKernelError({
			code: 'APP_NOT_FOUND',
			message: `No app instance '${instance}' is deployed`,
			suggestion: 'List the instances with app-list',
		});
	},
	reconcileLayouts() {},
	scopeLevelsOf: () => undefined,
	resourceKeyOf: () => undefined,
	clearSelections() {},
	mountedInstances: () => [],
	summaries: () => [],
	detail: unknownApp,
	open: unknownApp,
	close: () => success({ active: null, previous: null }),
	commandList: unknownApp,
	instances: () => [],
	refreshInstance: (instance: string) => Promise.resolve(unknownApp(instance)),
	contextOf: () => ({}),
	redact: (record: JournalRecord) => record,
	applyCatalog() {},
	selection: unknownApp,
	setSelection: unknownApp,
	setStatusItem: () =>
		kernelFailure(
			'STATUS_ITEM_UNKNOWN',
			'No app is deployed, and only the app that declares a status item may set it',
			'Declare the item under `ui.surfaces.status.items`, and set it from that app'
		),
	resetSession() {},
	dispose: () => Promise.resolve(),
});

/** Why stage B could not read the apps: `APP_RUNTIME_UNAVAILABLE`, retryable, for a chunk that failed. */
export function runtimeUnavailable(reason: string): CommandError {
	return {
		code: 'APP_RUNTIME_UNAVAILABLE',
		message: `The app runtime could not load: ${reason}`,
		suggestion: 'Reload the page; if it persists, check that the deployment serves its assets',
		retryable: true,
	};
}

/** The reader refused `deployment.json` in stage B: the shell is on screen, so the rail says so (D66). */
export function deploymentRefused(message: string): CommandError {
	return {
		code: 'DEPLOYMENT_INVALID',
		message,
		suggestion: 'Run loam deployment write',
		retryable: false,
	};
}

/** How `bootApps` lists the entries. */
export interface BootAppsOptions {
	/** Every entry is `failed` with this, as stage B could not read the apps. */
	failure?: CommandError;
}

/**
 * What the kernel knows of its apps from their boot records alone (phase 2 specification, 2.2): before
 * stage B reads the manifests, or after it could not. In the first-paint chunk. Each entry is listed,
 * `refused` with its record's refusal or `loading`, or `failed` with `failure`. A record is display:
 * nothing here grants a command, a module or a surface. `port` answers `APP_NOT_READY`, retryable.
 * `detail`, `open` and `close` are answered only through late commands, so `late/boot-actions.ts` adds
 * them when stage B falls back to this.
 */
export function bootApps(boot: BootProjectionV2, options: BootAppsOptions = {}): AppsRuntime {
	const { failure } = options;
	const entries: AppSummary[] = boot.apps
		.map((app): AppSummary => {
			const refusal =
				failure === undefined && app.refusal !== null
					? { ...app.refusal, retryable: false }
					: undefined;
			const error = failure ?? refusal;
			return {
				instance: app.instance,
				app: app.app,
				title: app.title,
				kind: app.kind,
				icon: app.icon,
				order: app.order,
				state: failure ? 'failed' : refusal ? 'refused' : app.gated ? 'gated' : 'loading',
				...(error !== undefined ? { error } : {}),
				scopeLevels: [...app.scopeLevels],
				rail: app.rail,
				// The kernel reads it against the active scope (phase 2 specification, 7.1).
				available: true,
			};
		})
		.sort(byOrder);
	return {
		...EMPTY_APPS,
		port(instance) {
			if (!entries.some((entry) => entry.instance === instance)) return EMPTY_APPS.port(instance);
			throw new LoamKernelError({
				code: 'APP_NOT_READY',
				message: `The app '${instance}' has not loaded`,
				suggestion: 'Ask again once the apps have loaded',
				retryable: failure === undefined,
			});
		},
		summaries: () => entries,
	};
}
