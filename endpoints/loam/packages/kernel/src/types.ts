/**
 * @fileoverview Loam's internal kernel interface (current shape, version 5): the surface shared
 * between `@lushly-dev/loam-kernel` and its in-repository consumers (`chrome`, `web`, `host`,
 * `desktop`, `testing`). External wire/manifest/SDK/persisted contracts (`ScopeV1`, `IdentityV1`,
 * `ManifestV3`, `ResourceLinkV1`, etc.) keep their explicit version tags.
 */

import type { AuthAdapter } from '@lushly-dev/afd-auth';
import type {
	CommandError,
	CommandMiddleware,
	CommandResult,
	JournalSink,
} from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { DirectRegistryOptions } from '@lushly-dev/afd-server/direct';
import type {
	BootProjectionV2,
	IdentityV1,
	ManifestRefusal,
	ManifestV6,
	ProjectionMountedV1,
	ProjectionV4,
	ProjectionV5,
	SpecialistBudgetV1,
} from '@lushly-dev/loam-manifest';
import type {
	ActivityHintV1,
	AppDefinitionV1,
	AppProjectV1,
	AppStoreV1,
	EventHintV1,
	EventKindV1,
	EventV1,
	FilesV1,
	LoamClientV1,
	OverlayAnchorV1,
	OverlayResultV1,
	ProjectSummaryV1,
	ResourceLinkV1,
	ResourceLinkV2,
	RunCallSummaryV1,
	RunKindV1,
	RunOwnerViewV1,
	RunStateV1,
	RunSummaryV1,
	RunV1,
	RunViewerViewV1,
	ScopeV1,
} from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { ResultLabelsV1 } from './copilot/labels.js';
import type { CopilotOptionsV1, CopilotTraceV1 } from './copilot/types.js';
import type { KeybindingInForceV1 } from './keybindings.js';
import type { MembershipV1 } from './scope/access.js';
import type { ProjectV1, ScopeChangeV2 } from './scope/records.js';
import type { ServerCallV1 } from './trust-records.js';

export type { MemberRoleV1, MembershipV1 } from './scope/access.js';
export type {
	AgentMemberV1,
	PersonaV1,
	ProjectAccessV1,
	ProjectV1,
	ScopeChangeV2,
	WorkspaceAppV1,
	WorkspaceV1,
} from './scope/records.js';
export type {
	ActivityHintV1,
	EventHintV1,
	EventKindV1,
	EventV1,
	IdentityV1,
	ProjectSummaryV1,
	ResourceLinkV1,
	ResourceLinkV2,
	RunCallSummaryV1,
	RunKindV1,
	RunOwnerViewV1,
	RunStateV1,
	RunSummaryV1,
	RunV1,
	RunViewerViewV1,
	ScopeV1,
};

/** Input to {@link PagehideSaveStoreV1.stage} for one dirty editor on `pagehide` (#3399). */
export interface StageEditorSaveInputV1 {
	readonly document: string;
	readonly scope: ScopeV1;
	readonly instance: string;
	readonly command: string;
	readonly input: Record<string, unknown>;
	/** In `provider` mode, the signed-in person who owned the draft (#3157). */
	readonly person?: string;
}

/**
 * Blind-write staging store for dirty editors on `pagehide`, replayed through the real command
 * pipeline on the next boot (#3399). Lives in `late/` so first paint carries no staging logic.
 */
export interface PagehideSaveStoreV1 {
	/** Synchronously request and commit blind-write POSTs for dirty editors on `pagehide`. */
	stage(entries: readonly StageEditorSaveInputV1[]): Promise<void>;
	/** Delete staged saves once a live save succeeds, on `pageshow`, or on explicit discard. */
	clear(documents: readonly string[], person?: string): Promise<void>;
	/** Replay any staged saves for the current workspace and signed-in person through the command pipeline. */
	drain(): Promise<void>;
	/** Remove all synchronously mirrored staged saves for `person` on account deletion (D184, #2771). */
	purge?(person: string): Promise<void>;
}

/** Current kernel interface version reported by `kernel.version` and `shell-info-get`. */
export const KERNEL_INTERFACE_VERSION = 8;

export interface LoamKernel {
	/** Stage A's switch, for the shell to restore if the URL's app cannot open (6.3). */
	readonly bootChange?: { scopeChanged: Pick<ScopeChangeV2, 'from' | 'to'> };
	/** Bind the local chrome that can perform reserved keyboard actions. */
	bindShellKeys?(
		perform: (action: import('./keybindings.js').ShellKeyAction) => boolean
	): () => void;
	readonly version: typeof KERNEL_INTERFACE_VERSION;
	call<T = unknown>(
		name: string,
		input?: unknown,
		options?: CallOptions
	): Promise<CommandResult<T>>;
	/**
	 * {@link call} for the person signed in now, for work of theirs that takes several calls: once they have left, each
	 * is refused, as `SESSION_CHANGED` when somebody else is here, also before the page has heard of it (#5769).
	 */
	personCall(): LoamKernel['call'];
	listCommands(): CommandSummary[];
	subscribe(listener: (event: KernelEvent) => void): () => void;
	readonly agent: Pick<LoamKernel, 'call' | 'listCommands'>;
	/** Runs stage B once. The chrome calls it after the first frame; a call may start it sooner. */
	startApps(): Promise<void>;
	/** Resolves when stage B has ended, however it ended. Never rejects. */
	readonly appsReady: Promise<void>;
	/** Set when the late commands could not load. */
	readonly lateFailure?: CommandError;
	/**
	 * The port for one instance, for the chrome to give an app.
	 *
	 * @throws LoamKernelError `APP_NOT_FOUND` for an unknown instance, `APP_NOT_READY` for a refused
	 *   one, which has no manifest to render from
	 */
	appPort(instance: string): AppPort;
	/**
	 * The builder stage's view of an open preview of `artifact` (phase 7 specification, 7.2), whose calls run in `scope`:
	 * its worker view's broker, or why not (`APP_NOT_READY` with none open, `APP_PREVIEW_UNCONFIRMED` before the person
	 * confirms it, `VIEW_RESOURCE_UNAVAILABLE` for a headless draft); undefined before stage B, when no preview can be.
	 */
	previewView(
		artifact: string,
		scope: ScopeV1
	): WorkerViewBroker | CommandResult<never> | undefined;
	/** The person left the builder's stage, or ran another artifact there (7.2): the open preview of `artifact` ends. */
	previewEnd(artifact: string): void;
	/**
	 * The bindings in force, first to last by precedence (phase 4 specification, 8.1): a person's
	 * overrides, the reserved chords, the active app's, then the active tab owner's, each `when` the
	 * kernel decides holding.
	 */
	listKeybindings(): KeybindingInForceV1[];
	/** Calls `app-instance-refresh` for each mounted instance. The chrome calls it after first paint. */
	startInstances(): Promise<void>;
	/**
	 * Write pending view-state persistence now, without waiting for the debounce. The chrome calls it
	 * on `pagehide` and `visibilitychange` to hidden.
	 */
	flush(): Promise<void>;
	/**
	 * Stage dirty editors' pending saves synchronously on `pagehide` and clear/drain them (#3399).
	 * Available once stage B has loaded `late/`.
	 */
	readonly pagehideSaves?: PagehideSaveStoreV1;
	/** How each agent's calls go, as they go (#5635). Available once stage B has loaded `late/`. */
	readonly activity?: ActivityFeedV1;
	/**
	 * What the tab of a document that a connected app keeps shows (D270), as its app is asked for the person who looks at
	 * it. With `look`, only how it stands, and nobody is asked. Available once stage B has loaded `late/`, on a page.
	 */
	readonly documentPage?: (
		document: string,
		options?: { look?: boolean }
	) => Promise<DocumentPageV1>;
	/** The person's own keys for AI services (#6509). Absent before stage B, and where the host keeps none. */
	readonly modelKeys?: KernelPorts['modelKeys'];
	dispose(): Promise<void>;
}

/** Which services have a key, and which key each app uses (app keys amendment, 5.1). No key is ever in it. */
export interface ModelKeyListV1 {
	version: 1;
	/** `saved` is an ISO date while there is a key. `checked` is false for one its service was not asked about. */
	services: Array<{ id: string; title: string; saved: string | null; checked: boolean }>;
	/** `use` completes "Asks for a key to …". `picked` is true for the host's own first pick, which no person chose. `lent` is false for an app whose server the host does not start. */
	apps: Array<{
		instance: string;
		services: string[];
		use: string;
		uses: string | null;
		picked: boolean;
		lent: boolean;
	}>;
}

/**
 * The person's own keys, which the host keeps: what the Keys section of Settings does with them. It is the chrome's alone. No
 * command, app or agent reaches it, and the journal has no entry of it.
 */
export interface ModelKeysV1 {
	read(): Promise<CommandResult<ModelKeyListV1>>;
	/** Which service's key an app uses, or null for none. */
	choose(instance: string, uses: string | null): Promise<CommandResult<ModelKeyListV1>>;
	remove(service: string): Promise<CommandResult<ModelKeyListV1>>;
	/** Opens the host's own window for a key. Call it while the person's click is handled, or the browser may stop it. */
	add(service: string): void;
}

/**
 * Which agent made a call (#5635). `client` is the name the agent gives itself, so it proves nothing.
 * `connection` (#6152) is a page-local, per-person opaque handle meaningless outside `connection-list`.
 */
export type ActivityAgentV1 =
	| { kind: 'copilot' }
	| { kind: 'specialist'; delegation: string; member?: string }
	| { kind: 'member'; member: string }
	| { kind: 'outside'; client?: string; connection?: string };

/** An app's page hears of a call that reached the app; a listener here, of one that waits or was stopped too. */
export type ActivityStateV1 = ActivityHintV1['state'] | 'asked' | 'refused';

/** One word on one call an agent made itself (#5635): never what it was given or what it answered. */
export interface ActivityV1 {
	/** The call's trace id, which its journal entry has. It stays the same once a person has let the call run. */
	call: string;
	state: ActivityStateV1;
	at: number;
	/** The command, or the one `task-start` starts. */
	command: string;
	/** The command's title, or words made from its name. */
	title: string;
	agent: ActivityAgentV1;
	/** The app whose command it is. Absent for the shell's own. */
	instance?: string;
	scope?: ScopeV1;
	/** The Loam document it acts on, by id. */
	document?: string;
	/** What it acts on in the app, by the app's own id: `app.resource_keys`, or a mounted tool's `acts_on`. */
	item?: string;
	/** The question a person answers, with `asked` and with the `refused` that ends it. */
	notification?: string;
	expiresAt?: number;
	/** The task it goes on as, with `working` and with what ends it. */
	task?: string;
	/** Why the kernel stopped it, with `refused`. */
	code?: string;
}

/** Nothing is loaded or worked out while nobody listens. */
export interface ActivityFeedV1 {
	/** Hear each word from now on. Resolves, once it listens, with what ends it. */
	subscribe(listener: (message: ActivityV1) => void): Promise<() => void>;
}

export interface CallOptions {
	signal?: AbortSignal;
	/** Default: the active scope. `'workspace'` is the active workspace with no project. */
	scope?: ScopeV1 | 'workspace';
	/**
	 * The agent interface's agent: 1 to 64 characters of `^[a-z0-9][a-z0-9-]*$`, default `shell-agent`,
	 * so it can never spell an `agt_` id; `local`, `signed-out` and `shell-agent` are reserved
	 * (`AGENT_NAME_RESERVED`). Read by `agent.call` alone: the palette's calls are the person's.
	 */
	agent?: string;
	/**
	 * The page-local opaque handle of the outside connection that made this call (#6152), or a resolver called
	 * synchronously beside the activity feed's person check: carried on `ActivityV1.agent.connection` alone, read
	 * by `agent.call` on top-level calls, never journaled or stored.
	 */
	connection?: string | ((person: string | undefined) => string | undefined);
	/**
	 * The copilot's trace. Read only from the options object the kernel made for the agent port's
	 * half: on any other call it is ignored, so no caller can claim a session or a turn.
	 */
	trace?: CopilotTraceV1;
	/**
	 * Told the 5.1 labels of a top-level agent call's result once it has one (phase 5 specification, 5.1; #4181): what of
	 * it is content and from which sources, as the copilot's gate reads them. The desktop's inbound endpoint gives them
	 * to an outside agent. Not called when the call ended before the copilot's gate, or the labels could not be read.
	 */
	onLabels?(labels: ResultLabelsV1): void;
	/**
	 * The person's preview copy of a draft (phase 7 specification, 7.2): the call runs on the open preview's commands,
	 * which no registry by name holds, as the builder's console does. Read by `call` alone.
	 */
	copy?: 'preview';
	/**
	 * The console's form submission (phase 7 specification, section 12): journaled as the call's `surface`, which
	 * `app-usage-get` counts. Read by `call` alone.
	 */
	surface?: 'console';
}

export interface CommandSummary {
	name: string;
	title?: string;
	description: string;
	mutation: boolean;
	needsInput: boolean;
	keybinding?: string;
	/** The owning instance. Absent for a shell command. */
	instance?: string;
	/** Whether this mounted command can run as an MCP task (Mail step F8, 6.7). */
	task?: 'optional' | 'required';
	/** The same instance's read command that reports the work's own state (Mail step F8, 7.4). */
	taskState?: string;
}

export interface KernelEvent {
	command: string;
	interface: 'palette' | 'agent' | 'apps';
	success: boolean;
	mutation: boolean;
	seq?: number;
	caller?: string;
	instance?: string;
	/** The call's effective scope. */
	scope?: ScopeV1;
	/** The active scope changed in this call, by `applyScopeChange`. */
	scopeChanged?: ScopeChangeV2;
	/** Kernel interface 6 (phase 5 specification, 9.4): reserved for the shell's chrome; an app hears events only through its port's `onBusEvent`. */
	busEvent?: true;
	/** What main shows changed, and how the URL should follow. */
	mainChanged?: 'push' | 'replace';
	/**
	 * `shell-open`'s mounted-ui slot changed (phase 5 specification, 9.3): the view it now shows, or `null` once
	 * another call moved main or the scope and so replaced it. Absent: the slot is as it was.
	 */
	mountedUi?: MountedUiSlotV1 | null;
	/**
	 * The document an instance command that is a mutation changed, when it succeeded, so every open
	 * editor of it re-reads.
	 */
	document?: string;
	/** The person or membership the kernel decides for changed, by `session-settle`. */
	actorChanged?: true;
	/** The person signed in changed (not a same-person membership settle; #3834, #3844). */
	personChanged?: true;
	/** The active persona changed. */
	personaChanged?: true;
	/** The settings sections whose values this call changed, by full id. */
	settings?: string[];
	/**
	 * A confirmation in the inbox was raised, answered or ended by this call, which may itself have
	 * failed, as a call answered `CONFIRMATION_PENDING` has: the Inbox count reads again.
	 */
	inbox?: true;
	/**
	 * An experiment's state for the person changed (`experimentsChanged`): the chrome renders the
	 * apps, their surfaces and the settings tree again, as gates decide what is present.
	 */
	experiments?: true;
}

export interface KernelEnvironment {
	matches(query: string): boolean;
	onChange(query: string, listener: () => void): () => void;
}

/** A tool as MCP lists it, as far as a mounted instance's discovery reads one. */
export interface McpTool {
	name: string;
	title?: string;
	description?: string;
	inputSchema?: unknown;
	_meta?: Record<string, unknown>;
	/** The server's `annotations.destructiveHint`, the one hint a transport keeps (#5633). */
	destructiveHint?: boolean;
	/** Set by a transport when the raw `inputSchema` exceeded `PLAIN_MCP_DISCOVERY_LIMITS` and was dropped before leaving the transport. */
	schemaUnusable?: true;
}

/** A list of MCP tools returned by `listTools`, optionally carrying a transport truncation marker. */
export type McpToolList = McpTool[] & {
	/** Set by a transport when `PLAIN_MCP_DISCOVERY_LIMITS` (`commands` or `pages`) truncated the catalog. */
	truncated?: boolean;
};

/** A tool's result as MCP returns it. */
export interface McpToolCallResult {
	content?: Array<{ type: string; text?: string }>;
	structuredContent?: unknown;
	isError?: boolean;
}

/** An MCP task's status (`spec/tasks.md`). */
export type McpTaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

/** `CreateTaskResult`'s task metadata (`spec/tasks.md`, Mail step F8, 5.1). */
export interface McpTaskInfo {
	taskId: string;
	status: McpTaskStatus;
	statusMessage?: string;
	createdAt: string;
	lastUpdatedAt?: string;
	ttlMs: number;
	pollIntervalMs?: number;
}

/** `tasks/get`'s answer (`DetailedTask`, Mail step F8, 5.1). */
export interface McpTaskState extends McpTaskInfo {
	result?: McpToolCallResult;
	error?: { code: number; message: string; data?: unknown };
}

/** In the kernel: a mounted-instance transport port supplied by the host, carrying `_meta`. */
export interface MountResourceSubscription {
	readonly acknowledged: readonly string[];
	close(): Promise<void>;
}

export interface MountResourceSubscribeOptions {
	readonly meta?: Record<string, unknown>;
	readonly signal?: AbortSignal;
	onUpdate(uri: string): void;
	onClose(info: { graceful: boolean }): void;
}

export interface MountTransport {
	/**
	 * The handshake. `approvals: true` is the transport's own word, never the server's, that this
	 * lane carries a person's approval to the server: only the desktop's `stdio` and `http` lanes
	 * and the hosted relay's, opened on MCP 2026-07-28, say it. `resourcesSubscribe: true` is set
	 * only when the server advertised `capabilities.resources.subscribe === true` on a lane that
	 * supports subscriptions (modern HTTP/stdio or legacy stdio; never legacy HTTP, #4861).
	 */
	connect(signal?: AbortSignal): Promise<{
		protocolVersion: string;
		approvals?: true;
		resourcesSubscribe?: true;
	}>;
	listTools(signal?: AbortSignal): Promise<McpToolList>;
	callTool(
		name: string,
		args: unknown,
		signal?: AbortSignal,
		meta?: Record<string, unknown>
	): Promise<McpToolCallResult>;
	close(): Promise<void>;
	/** Kernel interface 6's (`MountTransportV3`, phase 5 specification, 9.3): the server's resources, `resources/list`. */
	listResources?(signal?: AbortSignal): Promise<Array<{ uri: string; mimeType?: string }>>;
	/**
	 * The server's resource templates, `resources/templates/list`, by which a mounted view reads its instance's images
	 * (phase 5 specification, 9.3's amendment for #4859). Absent on a lane that lists none.
	 */
	listResourceTemplates?(
		signal?: AbortSignal
	): Promise<Array<{ uriTemplate: string; mimeType?: string }>>;
	/** And one resource's contents, `resources/read`: a view's `text`, or an image's base64 `blob`. Absent on a lane that reads none. */
	readResource?(
		uri: string,
		signal?: AbortSignal
	): Promise<{
		contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }>;
	}>;
	/** Kernel interface 8's (`MountTransportV4`, Mail step F8, 5.1): `tools/call` declaring the Tasks extension. */
	callToolAsTask?(
		name: string,
		args: unknown,
		signal?: AbortSignal,
		meta?: Record<string, unknown>
	): Promise<{ task: McpTaskInfo } | { result: McpToolCallResult }>;
	/** `tasks/get`, declaring the Tasks extension. */
	getTask?(taskId: string, signal?: AbortSignal): Promise<McpTaskState>;
	/** `tasks/cancel`, declaring the Tasks extension. */
	cancelTask?(
		taskId: string,
		signal?: AbortSignal
	): Promise<Partial<McpTaskState> | undefined> | Promise<void>;
	/**
	 * Subscribe to resource URIs for external change wakeups (`mount-notified`, phase 5 §9.3 #4861).
	 * Modern `2026-07-28` uses `subscriptions/listen` (HTTP SSE or stdio); legacy `2025-11-25` stdio
	 * uses `resources/subscribe` and `resources/unsubscribe`. Absent on lanes that do not subscribe.
	 */
	subscribeResources?(
		uris: readonly string[],
		options: MountResourceSubscribeOptions
	): Promise<MountResourceSubscription>;
}

/** Kernel interface 6's name for the transport with its resource reads (phase 5 specification, 9.4). */
export type MountTransportV3 = MountTransport;

/** Kernel interface 8's name for the transport with MCP Tasks methods (Mail step F8, 5.1). */
export type MountTransportV4 = MountTransport;

/**
 * A message a frame sent that the kernel refused at the boundary, before anything read it: what a
 * request is answered with, `data: { code, suggestion, details }` and the JSON-RPC code.
 */
export interface FrameRefusal {
	code: string;
	message: string;
	suggestion: string;
	rpcCode: number;
	details?: Record<string, unknown>;
}

/**
 * The kernel's admission of each message a frame sends, as it arrives: undefined admits it; a
 * refusal drops it, answering a request with it and failing a reply's waiting request with it.
 */
export type FrameAdmit = (message: unknown) => FrameRefusal | undefined;

export interface HandlerFrame {
	/** Resolves with the frame's command names, from `dev.loam/handlers-ready`. */
	readonly ready: Promise<string[]>;
	/**
	 * Invoke one handler in the frame. `onRequest`, when given, answers that call's own `tools/call`
	 * and `dev.loam/store` requests over a per-call channel (e.g. a transferred `MessagePort`, #860),
	 * ignoring any caller-supplied `callId`, refusing requests on the shared frame channel, and
	 * closing the per-call binding as soon as the call settles.
	 */
	call(
		request: { callId: string; command: string; input: unknown; context: unknown },
		signal?: AbortSignal,
		onRequest?: (method: string, params: unknown) => Promise<unknown>
	): Promise<CommandResult>;
	/**
	 * Requests sent on the shared frame channel outside any per-call port. A refusal rejects with a
	 * `LoamKernelError`; its `details.rpcCode` is the JSON-RPC code to answer with, and its `code`
	 * and `suggestion` go in the error's `data`.
	 */
	onRequest(handler: (method: string, params: unknown) => Promise<unknown>): void;
	close(): void;
}

/** Every URL a port receives is absolute, resolved by the kernel against `baseUrl`. */
export interface KernelPorts {
	/** The document's base, which a package's relative path resolves against. */
	readonly baseUrl: string;
	fetchJson(url: string): Promise<unknown>;
	fetchText(url: string, options?: { signal?: AbortSignal; maxBytes?: number }): Promise<string>;
	/** Raw bounded byte fetch (phase 5 specification, 9.6): preserves exact published bytes (including BOM) for SHA-256 verification before UTF-8 decoding. */
	fetchBytes?(
		url: string,
		options?: { signal?: AbortSignal; maxBytes?: number }
	): Promise<Uint8Array<ArrayBuffer>>;
	importNative(url: string): Promise<AppDefinitionV1>;
	/** `admit`, the kernel's gate on every message the frame sends. */
	openHandlerFrame(instance: string, html: string, admit?: FrameAdmit): Promise<HandlerFrame>;
	/**
	 * A worker app's handler worker (phase 7 specification, 3.4; D192): a hidden renderer frame on the sandbox origin,
	 * `sandbox/renderer/handlers.html`, sent `{ kind: 'loam.worker-handlers', code }` with one port, the app port, over
	 * which the worker speaks phase 1's 6.3 protocol: each `dev.loam/handler-call` with its own transferred port (D201).
	 * `admit` gates every JSON-RPC message on the app port and on each call's port; each `{ log }` message the worker
	 * posts on the app port goes to `onLog` raw, and the kernel cuts, counts and keeps it (3.3). Absent, or rejecting,
	 * a worker app is not offered: `APP_WORKER_UNAVAILABLE` (3.6).
	 */
	openHandlerWorker?(
		instance: string,
		code: string,
		options: { admit?: FrameAdmit; onLog?(line: unknown): void }
	): Promise<HandlerFrame>;
	/** Mounted transport whose command calls carry `_meta`. */
	mountTransport(entry: ProjectionMountedV1, url: string): Promise<MountTransport>;
	/** Gives the person a file a native app read, to save where they choose (D275). */
	saveFile?: FilesV1['save'];
	/**
	 * Saves a file that a mounted app's page made, under a name the kernel made safe, as a browser does a download (#6471).
	 * Absent where the host has no such way, and then no page is told that it may save one.
	 */
	download?:
		| ((name: string, file: Blob) => Promise<void>)
		| {
				maxBytes: number;
				/** A visible frame can still belong to a hidden desktop window. */
				hidden(): boolean;
				/** The shell alone asks the system. Recheck the page after reading the bytes, just before IPC. */
				save(
					name: string,
					file: Blob,
					instance: string,
					recheck: () => void
				): Promise<CommandResult<{ saved: boolean }>>;
		  }
		| undefined;
	/** The person's own keys, where this host keeps them (app keys amendment, #6509). It loads with the first use. */
	modelKeys?: (() => Promise<ModelKeysV1>) | undefined;
	/**
	 * Run `fn` at `at` on the kernel's clock, for the session's expiry timer and the membership
	 * read's timeout; tests with a fake. Absent, `identity/` uses `setTimeout`.
	 */
	schedule?(at: number, fn: () => void): () => void;
	/**
	 * The signed-in person's membership of the bound organization now, null for none, which the
	 * kernel reads again before an owner's command and on a change of person.
	 */
	readMembership?(): Promise<{ role: 'owner' | 'admin' | 'member'; digest: string } | null>;
	/**
	 * The host tells the kernel its membership may have changed, and the kernel reads it again.
	 * Returns an unsubscribe.
	 */
	watchMembership?(listener: () => void): () => void;
	/**
	 * Hosted trust-record transport: a trust-record command run on the hosted server, answered with
	 * the server's `CommandResult` unchanged and the person's snapshot digest after it.
	 */
	serverCall?: ServerCallV1;
	/**
	 * Hosted copilot transport (phase 5, 10.2.5): a copilot-routed server command run on `POST <base>api/copilot/call`
	 * as the reserved `copilot` principal for the session's person.
	 */
	copilotCall?: ServerCallV1;
}

/** What stage B reads: the validated projection and the ports, or why the reader refused it. */
export type AppsLoad =
	| { deployment: ProjectionV4 | ProjectionV5; ports: KernelPorts }
	| {
			/** The reader's message: each entry is listed `failed` with `DEPLOYMENT_INVALID`. */
			refused: string;
	  };

/** Whether the page holds `data-loam-anchor="<anchor>"` inside `owner`'s surface. */
export interface OverlayAnchors {
	/** `owner` by kind, so an instance id never passes for the shell's own surface. */
	resolve?(owner: { kind: 'shell' | 'app'; id: string }, anchor: OverlayAnchorV1): boolean;
}

export interface LocalWorkspaceBackup {
	persistence: Promise<'persistent' | 'best-effort' | 'unavailable'>;
	/** Every record the workspace holds; `workspace-export` chooses which of them its file has. */
	snapshot(): Promise<readonly unknown[]>;
	save(filename: string, contents: string): void | Promise<void>;
}

export interface KernelOptions {
	/** Backup and storage status are supplied by the local browser host. */
	localWorkspace?: LocalWorkspaceBackup;
	store: DataAdapter;
	/** `sqlite` is the hosted server's `SqliteAdapter`. */
	storeKind: 'memory' | 'indexeddb' | 'sqlite';
	journal: JournalSink;
	auth: AuthAdapter;
	environment: KernelEnvironment;
	host: 'browser' | 'desktop' | 'hosted' | 'test';
	commands?: ZodCommandDefinition[];
	clock?: () => number;
	random?: () => number;
	/** Required when `deployment` lists an app. */
	ports?: KernelPorts;
	/** With no `boot`: the validated projection, and `createKernel` runs stage B before it resolves. */
	deployment?: ProjectionV4 | ProjectionV5;
	/** What `readBoot` read. With it, `createKernel` resolves after stage A. */
	boot?: BootProjectionV2;
	/** What stage B reads. Required with `boot` when it lists an app. */
	appsLoader?: () => Promise<AppsLoad>;
	/** The URL's project, by slug, for the first frame, or `null` for a workspace-level URL. */
	initialScope?: { project: string | null };
	/** The workspace when no `boot` or `deployment` names one. Default `{ id: 'personal', name: 'Personal' }`. */
	workspace?: { id: string; name: string };
	/** The deployment's identity. Default: the projection's, or `local`. */
	identity?: IdentityV1;
	/**
	 * Stage A's membership, from the probe. Read only when its `mode` is the identity's; a `provider`
	 * kernel given none decides with no members, so line 0 refuses every gated call until it has one.
	 */
	membership?: MembershipV1;
	/**
	 * The identity ports of a host whose apps' ports come from stage B's loader, as the web host's
	 * do: the expiry timer's `schedule`, the membership read and its watch. `ports` serves when absent.
	 */
	identityPorts?: Pick<
		KernelPorts,
		'schedule' | 'readMembership' | 'watchMembership' | 'serverCall' | 'copilotCall'
	>;
	/** The deployment's copilot providers, never a key or an endpoint, and the host's runner. */
	copilot?: CopilotOptionsV1;
	/**
	 * The page's anchors for `popover-open`: the chrome sets `resolve` once it renders. Given and
	 * not yet set, no anchor resolves. Absent, as in a kernel with no page, every anchor does.
	 */
	overlayAnchors?: OverlayAnchors;
	/**
	 * Injected worker-view kit allow-list for `app-kit-list` (phase 7 specification, 4.2 and 6):
	 * wired to `@lushly-dev/loam-renderer`'s generated allow-list once step 2 lands.
	 */
	kitAllowList?: import('./builder/kit-list.js').KitAllowListSource;
	/**
	 * The check `app-check` runs (phase 7 specification, section 9; D213): the host loads `@lushly-dev/loam-cli/check`
	 * and `@lushly-dev/afd-testing/browser`'s surface check when it first runs, so the kernel takes no edge to the CLI.
	 * Absent, `app-check` answers `APP_CHECK_UNAVAILABLE`.
	 */
	appCheck?: import('./builder/records.js').AppCheckPortSource;
}

/** A call of one of a view app's commands, for the view its `tool_meta.ui.resourceUri` names. */
export interface LinkedCall {
	command: string;
	input: unknown;
	result: McpToolCallResult;
	/** The call's own signal, so the view that started a bound call can tell that call from another. */
	signal?: AbortSignal;
}

/**
 * The view `shell-open` opened in main's mounted-ui slot (phase 5 specification, 9.3, T32), held in memory alone, so a
 * reload shows none and fetches nothing. Its HTML is read only through `source`, and its broker calls its own instance's
 * tools alone (9.3's amendment for #4860).
 */
export interface MountedUiSlotV1 {
	readonly instance: string;
	readonly uri: string;
	readonly scope: ScopeV1;
	readonly source: { read(uri: string): Promise<{ html: string }> };
	readonly view: ViewBroker;
	/**
	 * Told when a call the view did not make changed its instance's state, until the slot drops: that it changed, and
	 * nothing of what (9.3's amendment for #4861). The view reads again through its tools.
	 */
	onChange(listener: (hint: Pick<EventHintV1, 'kinds'>) => void): void;
}

/** What the tab of a document that a connected app keeps shows (D270). */
export interface DocumentPageV1 {
	/**
	 * - `page`: the app's own page for it, in `slot`, until `end`.
	 * - `preview`: the app has no page for it, or this deployment shows none.
	 * - `waiting`: the app has not connected yet; `lost`: it could not be reached.
	 * - `off`: it is turned off, or kept out of the document's project; `removed`: no app here keeps the document.
	 * - `gone`: the app no longer has the document.
	 * - `failed`: the app did not open it, or Loam did not ask, with why in `error`.
	 */
	state: 'page' | 'preview' | 'waiting' | 'lost' | 'off' | 'removed' | 'gone' | 'failed';
	title: string;
	/** The app's name, or its instance where no app is left. */
	app: string;
	/** What the app calls such a document. */
	type: string;
	/** When the app says it last changed. */
	changedAt: number | null;
	/** The app's words about it, as plain text. */
	summary?: string;
	error?: { message: string; suggestion?: string | undefined };
	slot?: MountedUiSlotV1;
	end?(): void;
}

/**
 * What a view's requests reach, and the boundary they cross (D54). Each runs in the kernel, since a
 * view's input is untrusted. A refusal rejects as a frame's does ({@link HandlerFrame.onRequest}).
 */
export interface ViewBroker {
	/** `deployment.sandbox_origin`. Null only for an app that is `failed` with `VIEW_SANDBOX_ORIGIN_INVALID`. */
	readonly sandboxOrigin: string | null;
	/** `tools/call`, through the port's checks. */
	toolsCall(params: unknown): Promise<McpToolCallResult>;
	/**
	 * `resources/read`: only the app's own `ui.resources`; for a mounted view, its instance's listed `ui://` views as
	 * `text`, and its instance's images as `blob` (phase 5 specification, 9.3 and its amendment for #4859).
	 */
	resourcesRead(params: unknown): Promise<{
		contents: Array<{ uri: string; mimeType: string; text?: string; blob?: string }>;
	}>;
	/** The main surface's bound command, with `{}`, as the app, so its result carries no `seq`. */
	runBound(command: string, signal: AbortSignal): Promise<McpToolCallResult>;
	/** Hear each finished call of a command linked to `uri`, from any interface. */
	onLinkedCall(uri: string, listener: (call: LinkedCall) => void): () => void;
	/**
	 * `dev.loam/overlay-result`, `{ overlayId }`: the answer to one of this app's own overlays, once
	 * it closes; another owner's is refused `OVERLAY_NOT_OWNER`.
	 */
	overlayResult?(params: unknown): Promise<OverlayResultV1>;
	/**
	 * `resources/subscribe`, `{ uri }`: watch a resource URI on this mounted view's own instance
	 * for external changes (`mount-notified`, phase 5 §9.3 #4861). Absent on non-mounted views.
	 */
	resourcesSubscribe?(params: unknown): Promise<Record<string, never>>;
	/**
	 * `resources/unsubscribe`, `{ uri }`: stop watching a resource URI on this mounted view's own
	 * instance (phase 5 §9.3 #4861). Absent on non-mounted views.
	 */
	resourcesUnsubscribe?(params: unknown): Promise<Record<string, never>>;
	/**
	 * MCP Apps' `ui/download-file`, `{ contents }`: save a file for the person, a mounted view's alone (phase 5's 9.3,
	 * #6471). `pressed`: the person pressed something in this page a moment ago, as the sandbox's proxy says. `seen`: whether
	 * the page is in sight now. Absent where this host saves none, and then the page is not told that it may.
	 */
	readonly downloadFile?:
		| ((params: unknown, pressed: boolean, seen: () => boolean) => Promise<Record<string, never>>)
		| undefined;
	/**
	 * `dev.loam/open-keys`: open the Keys section for the person, a mounted view's alone (app keys amendment, 9). `pressed`
	 * and `seen` as `downloadFile` has them. Absent where the host keeps no keys, and then the page is not told that it may.
	 */
	readonly openKeys?:
		| ((params: unknown, pressed: boolean, seen: () => boolean) => Promise<Record<string, never>>)
		| undefined;
	/** The kernel's gate on every message the view's frame sends, which the chrome's channel calls first. */
	readonly admit?: FrameAdmit;
}

/** A surface's port: fixed to the scope it was created in (D83). */
export interface SurfaceOptions {
	/** Fixed for this surface's life. Only the chrome calls `surface`; an app never holds a port. */
	scope: ScopeV1;
	/** An embed: every mutation is `EMBED_READ_ONLY`. */
	readOnly?: boolean;
	/**
	 * A tab's editor: in `provider` mode bound to the person signed in when it was made, so any call it makes while
	 * another person is signed in is `SESSION_CHANGED`; theirs again once they are back (phase 3 specification, 4.5; #3157).
	 */
	person?: boolean;
}

export interface SurfacePort {
	readonly scope: ScopeV1;
	readonly readOnly: boolean;
	/** `options.level: 'workspace'` is the only widening. Any other scope is `SCOPE_NOT_GRANTED`. */
	call<T = unknown>(
		name: string,
		input?: unknown,
		options?: { signal?: AbortSignal; level?: 'workspace' }
	): Promise<CommandResult<T>>;
	/** The view's broker, closed over this surface. Absent for any other kind. */
	readonly view?: ViewBroker;
	/** A worker app's view broker, closed over this surface (phase 7 specification, 3.3). Absent for any other app. */
	readonly worker?: WorkerViewBroker;
}

/**
 * What the chrome needs to run a worker app's view (phase 7 specification, 3.2 and 3.3): the view's bundle, which it
 * sends the renderer frame with `loam.worker-view`, and the shell's end of the app port. Everything that arrives on the
 * app port is the author's and untrusted: the chrome passes each message here as it came, and the kernel decides.
 */
export interface WorkerViewBroker {
	/** `deployment.sandbox_origin`, whose `/sandbox/renderer/index.html` the renderer frame loads. */
	readonly sandboxOrigin: string | null;
	/** The view bundle a resource names (`ui.resources[].uri`), text. Rejects for any other uri. */
	code(uri: string): Promise<string>;
	/**
	 * A `{ id, call: { name, input, level? } }` message's call, answered with the `result` the chrome posts back as
	 * `{ id, result }`. A name the manifest declares (without its domain) is the app's own command; any other is a
	 * shell command, under the app's grants (the owner's decision of 2026-12-06).
	 */
	call(
		name: unknown,
		input: unknown,
		options?: { level?: unknown },
		/** The whole message the frame posted, held to `messageBytes` (section 11). */
		message?: unknown
	): Promise<CommandResult>;
	/** A `{ log }` message, raw: the kernel cuts it, counts what is over the rate, and keeps it for a preview (3.3). */
	log(line: unknown): void;
}

/** The kernel's object for one app instance, which the chrome turns into the SDK's objects. */
export interface AppPort {
	readonly instance: string;
	/** The validated manifest: what the chrome renders from. */
	readonly manifest: ManifestV6;
	readonly config: Readonly<Record<string, unknown>>;
	readonly packageUrl: string;
	/** The deployment's sandbox origin, for a kit element that shows a frame on it (D267). Absent: none. */
	readonly sandboxOrigin?: string;
	/** The host's way to give the person a file (D275), for a native app's `context.files`. Absent: none. */
	readonly saveFile?: FilesV1['save'];
	/** Imports the native module once. Rejects with `APP_HANDLER_MISSING` and sets `failed`. */
	load(): Promise<AppDefinitionV1>;
	/** Reads a file of the package, for a view's HTML. Only `ui.resources` paths and `view.handlers`. */
	readResource(uri: string): Promise<string>;
	/** The chrome's report that `activate` threw, since `activate` needs the DOM. */
	reportActivationFailed(message: string): void;
	call: LoamClientV1['call'];
	surface(options: SurfaceOptions): SurfacePort;
	waitOverlay(overlayId: string): Promise<OverlayResultV1>;
	/** For the chrome and tests, never given to an app's surface: a write here is not journaled. */
	readonly store?: AppStoreV1;
	/** Set for an app made in the builder, whose calls in a project reach nothing outside it (D266). */
	readonly artifact?: true;
	/**
	 * For an app made in the builder: why what was made with this port may no longer be used, as every call through it
	 * would answer, or undefined while its install stands (phase 7 specification, 5.5, 10.6). A page that still shows a
	 * replaced version asks it whether that version was revoked since.
	 */
	stopped?(): Promise<CommandResult<never> | undefined>;
	/** A view app's broker. Absent for any other kind. */
	readonly view?: ViewBroker;
	/** A worker app's view broker, unbound; the chrome uses a surface's (phase 7 specification, 3.3). */
	readonly worker?: WorkerViewBroker;
	/**
	 * Kernel interface 6 (phase 5 specification, 9.2): a wakeup when events this app may read are projected, filtered
	 * by `canSeeEvent` in the kernel and coalesced within a microtask, carrying only its readable kinds, instances and
	 * cursor; never called for an app without the `events` grant. `boundScope`, a surface's: another project's
	 * events are not its. Returns the unsubscribe.
	 */
	onBusEvent(listener: (hint: EventHintV1) => void, boundScope?: ScopeV1): () => void;
}

/** Base shell commands every app may call, passed by the app port into `appCallable`. */
export const APP_CALLABLE_SHELL_COMMANDS_BASE = [
	'toast-show',
	'modal-open',
	'overlay-dismiss',
	'overlay-list',
	'status-item-set',
	'app-selection-get',
	'app-selection-set',
	'appearance-get',
	'shell-info-get',
] as const;

/** All shell commands an app may call besides its own commands (subject to declared grants). */
export const APP_CALLABLE_SHELL_COMMANDS = [
	...APP_CALLABLE_SHELL_COMMANDS_BASE,
	'setting-get',
	'setting-list',
	'popover-open',
	'dialog-open',
	'prompt-open',
	'notification-push',
	'confirmation-get',
	'confirmation-withdraw',
	// Listed while they wait, so an app finds its own again after a reload (#4358).
	'confirmation-list',
	'experiment-check',
] as const;

/**
 * Kernel interface 6's (phase 5 specification, 9.4): interface 4's, `event-list` and `shell-open`, whatever the grants,
 * and phase 7's `event-ack` (its 13.4), which its handler refuses without `events` as `event-list`'s does.
 */
export const APP_CALLABLE_SHELL_COMMANDS_V3 = [
	...APP_CALLABLE_SHELL_COMMANDS,
	'event-list',
	'shell-open',
	'event-ack',
] as const;

/**
 * Kernel interface 8's (Mail step F8, 6.7): interface 6's plus the four `task-*` commands,
 * callable by an app whose manifest declares a `[[calls]]` table.
 */
export const APP_CALLABLE_SHELL_COMMANDS_V4 = [
	...APP_CALLABLE_SHELL_COMMANDS_V3,
	'task-start',
	'task-get',
	'task-list',
	'task-cancel',
] as const;

export type AppBaseState = 'ready' | 'loading' | 'failed' | 'refused' | 'gated';
export type AppState = AppBaseState | 'disabled';
export type AppKind = 'native' | 'view' | 'mounted';

export interface AppSummary {
	instance: string;
	app: string;
	title: string;
	kind: AppKind;
	icon: string;
	order: number;
	state: AppState;
	scopeLevels: Array<'workspace' | 'project'>;
	rail: boolean;
	/** Whether it can open in the active scope, as the rail shows. */
	available: boolean;
	/** Its place in the person's own rail order, `loam.rail.order`, from 0, when the list names it. */
	railRank?: number;
	/** Set when `state` is `failed` or `refused`. */
	error?: CommandError;
}

/** A manifest specialist summary returned by `app-get` for ready apps (phase 5 specification, 9.5). */
export interface AppSpecialistV1 {
	id: string;
	qualifiedId: string;
	title: string;
	description: string;
	tools: string[];
	budget: Required<SpecialistBudgetV1>;
	hasInputSchema: boolean;
}

export interface AppDetail extends Omit<AppSummary, 'state'> {
	state: AppBaseState;
	version: string;
	/** "Trusted, not sandboxed", "Sandboxed", or "External". */
	trust: 'trusted' | 'sandboxed' | 'external';
	trustLine: string;
	surfaces: string[];
	compositions: string[];
	grants: Array<{ name: string; required: boolean; served: boolean; reason: string }>;
	contexts: string[];
	skills: string[];
	/** Its specialists when the app is ready, empty otherwise: declared (`[[agents]]`), or a trusted mounted app's own (9.5). */
	specialists: AppSpecialistV1[];
	warnings: ManifestRefusal[];
	notices: Array<{ code: string; message: string }>;
	/** Each status item's value, for the ones the app has set. */
	statusItems: Record<string, string>;
	/**
	 * Each gate the manifest declares on the app or a surface, with whether it is open for the person.
	 * A closed surface is left out of `surfaces`, so the chrome never creates it.
	 */
	gates: Record<string, { experiment: string; open: boolean }>;
}

/** Never a location, a credential or a command line. */
export interface AppInstance {
	instance: string;
	app: string;
	prefix: string;
	audience: 'team' | 'person';
	transport: 'http' | 'stdio';
	state: AppBaseState;
	protocolVersion?: string;
	toolStrategy?: string;
	plainMcp?: true;
	views?: Array<{ uri: string; mimeType?: string }>;
	/** The deployment or an owner says agents may use it as an approved app (#5633). */
	trusted?: true;
	commands: number;
	hidden: number;
	discoveredAt?: string;
	error?: CommandError;
	warnings: Array<{ code: string; message: string }>;
	notices: Array<{ code: string; message: string }>;
}

/** What the hosted lane passes to `createMcpHandlerFor`. */
export interface KernelMcpOptions {
	/** Every registered command but `BOOT_ONLY` and `INTERNAL_COMMANDS`. */
	commands: readonly AnyZodCommandDefinition[];
	/** The auth middleware, the journal's, then the scope middleware: the kernel's own chain. */
	middleware: readonly CommandMiddleware[];
	/** `scope` alone: the other fields are set by trusted code, and a caller must not claim them. */
	contextFields: readonly ContextField[];
}

/** A declared context field, as `createMcpHandler` takes one. */
export type ContextField = NonNullable<DirectRegistryOptions['contextFields']>[number];

/** `app-selection-get`'s answer: the selected id and the level it was made at. */
export interface AppSelection {
	id: string | null;
	level: 'workspace' | 'project';
}

/** One app's row of `project-summary-get`: its summary, or why there is none. */
export interface ProjectSummaryRow {
	instance: string;
	title: string;
	icon: string;
	summary?: ProjectSummaryV1;
	/** How many of the summary's entries were malformed or over a bound, and dropped. */
	dropped?: number;
	error?: { code: string; message: string; suggestion: string };
}

/** `project-summary-get`'s answer: the project, through a port as an app sees it, and its rows. */
export interface ProjectSummaryResult {
	project: ProjectV1 | AppProjectV1;
	summaries: ProjectSummaryRow[];
}

/** What `shell-info-get` returns. */
export interface ShellInfo {
	kernelInterface: typeof KERNEL_INTERFACE_VERSION;
	layoutState: 0;
	storeInterface: 1;
	tokenContract: 1;
	manifestVersion: 4;
	appProtocol: 1;
	surfaceCatalog: 1;
	compositionLibrary: 1;
	sdk: 1;
	host: KernelOptions['host'];
	store: KernelOptions['storeKind'];
	/** The deployment's identity mode, and its bound organization's slug in `provider` mode. */
	identity: { mode: IdentityV1['mode']; organization: string | null };
}

/** Kernel interface 7's `shell-info-get` shape (phase 5 specification, 9.5, Step 11a). */
export type ShellInfoV7 = ShellInfo;

/** Kernel interface 8's `shell-info-get` shape (Mail step F8c). */
export type ShellInfoV8 = ShellInfo;
