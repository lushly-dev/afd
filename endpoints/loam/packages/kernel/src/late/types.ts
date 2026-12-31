/**
 * @fileoverview Types for the late chunk's dependency contract and returned parts
 * (phase 2 specification, 2.2, 2.3 and 3.4).
 */

import type { AuthAdapter } from '@lushly-dev/afd-auth';
import type { CommandMiddleware, CommandResult } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { DirectCommandRegistry } from '@lushly-dev/afd-server/direct';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppCommandDeps } from '../apps/app-commands.js';
import type { AppsRuntime } from '../apps-runtime.js';
import type { InboundFactsV1 } from '../commands.js';
import type { KernelCallFields } from '../context-fields.js';
import type { CopilotParts } from '../copilot/commands.js';
import type { CopilotOptionsV1, CopilotTraceV1 } from '../copilot/types.js';
import type { agentActor } from '../identity/auth-gate.js';
import type { StoreOrderV1 } from '../journal-order.js';
import type { JournalFilterContext } from '../journal-redact.js';
import type { KernelInterface } from '../kernel.js';
import type { KeybindingRegistry, ShellKeyAction } from '../keybindings.js';
import type { KernelLimits } from '../limits.js';
import type { AccessActorV1 } from '../scope/access.js';
import type { LateScope } from '../scope/middleware.js';
import type { PersonalStore } from '../scope/personal.js';
import type { ProjectSummaryDeps } from '../scope/project-summary.js';
import type { ScopeV1 } from '../scope/records.js';
import type { QueuedTicket } from '../scope/runtime.js';
import type { Confirmations } from '../settings/confirmations.js';
import type {
	AppSummary,
	AppsLoad,
	CallOptions,
	KernelEvent,
	KernelMcpOptions,
	KernelOptions,
	KernelPorts,
	WorkerViewBroker,
} from '../types.js';
import type { AppliedProjection } from './apply-deployment.js';
import type { Bus } from './events.js';
import type { JournalWrappers } from './journal-wrappers.js';
import type { LateScopeDeps } from './scope-change.js';
import type { ShellCommandDeps } from './shell-commands.js';

export type LateCommandDeps = Omit<ShellCommandDeps, 'check'> &
	AppCommandDeps & {
		auth: AuthAdapter;
		/** The limits the kernel enforces from boot, which `late-settings` reads into (phase 4 specification, section 11). */
		limits?: KernelLimits;
		/** The kernel's keybindings, which `late-settings` gives the person's overrides (phase 4 specification, 8.3). */
		keybindings?: KeybindingRegistry;
		performShellKey?(action: ShellKeyAction): boolean;
		localWorkspace?: KernelOptions['localWorkspace'];
		/**
		 * Whether a command's advertised JSON Schema needs input: first paint's `needsInput`, given here so this chunk
		 * imports none of it. A mounted command's runtime input is loose, so its advertised schema decides (8.3).
		 */
		needsInput?(schema: unknown): boolean;
		store: DataAdapter;
		/** The projection's generation this page booted with. */
		generation(): string;
		isMutation(name: string): boolean;
		/** What only a replay sets: its recorded actor by trace ID, and `replaying` (phase 2 specification, 10). */
		internals?: LateScopeDeps['internals'];
		/** The kernel's clock, for stage B's trash expiry (documents specification, 4.1). */
		clock?: { now(): number };
		/** The deployment's identity (phase 3 specification, 2.1). Absent: `local`. */
		identity?: IdentityV1;
		/** A `provider` deployment's view-state store, whose writes this chunk attaches (4.5). */
		personal?: PersonalStore | undefined;
		/** Boot's own: never queued, top-level and journaled, which `session-settle` runs as (4.4). */
		runBoot(name: string, input: unknown): Promise<{ success: boolean }>;
		/** The host's ports: the expiry timer's `schedule` and `readMembership` (4.4). */
		ports?: KernelPorts | undefined;
		/** `run`'s `auth-*` call queued last on each interface, which this chunk clears as it ends (4.4). */
		pending: Partial<Record<string, QueuedTicket>>;
		/** The symbol `run` keeps a queued call's ticket under: the kernel's own, so first paint shares no new one. */
		queued: symbol;
		/** The actor stage A chose the scope for, undefined in it signed out; none before it has (4.4, B1). */
		stageA?: [AccessActorV1] | undefined;
		/** The kernel's map of each person's active persona when not `default` (phase 3 specification, 6.1). */
		personas?: Map<string, string>;
		/** The deployment's copilot providers and the host's runner (phase 5 specification, 3.2, 4.1). */
		copilot?: CopilotOptionsV1 | undefined;
		/** A registered command's definition, a host's own included (phase 5's 6.1 reads `destructive`). */
		definitionOf?(name: string): AnyZodCommandDefinition | undefined;
		/**
		 * Exact registry step-1 refusal (`COMMAND_NOT_FOUND` / `COMMAND_NOT_EXPOSED`) for `name` on `iface`,
		 * or `undefined` if `name` is registered and exposed on that interface (Mail F8, spec §6.3 step 1).
		 */
		registryLookupRefusal?(
			iface: 'palette' | 'agent',
			name: string
		): Promise<CommandResult<never> | undefined>;
		/** The kernel's minted call as `copilot`, with the turn's trace: the only path that sets it (3.2). */
		callAsCopilot?(
			name: string,
			input: unknown,
			trace: CopilotTraceV1,
			scope: ScopeV1 | 'workspace',
			agent?: { id: string; onBehalfOf: string },
			specialistTools?: ReadonlySet<string>
		): Promise<CommandResult>;
		/** The agent registry's commands, with their input schemas (4.5). */
		agentCommands?(): Array<{ name: string; description: string; inputSchema?: unknown }>;
		/** Every registered command's name, the live registry's (phase 4's step 8, R4). */
		commandNames?(): readonly string[];
		/** Whether the journal records a call of `command` (`UNJOURNALED_COMMANDS` and per-caller rules; #2105). */
		journaled?(command: string, context?: JournalFilterContext): boolean;
		/** The palette registry's commands, with their input schemas: `palette-run`'s prompt (phase 4's 7.1). */
		paletteCommands?(): Array<{ name: string; inputSchema?: unknown }>;
		/** The kernel's `execute`, past the queue: a top-level call journaled as its own (phase 4's 7.1, 7.2). */
		runNow?(
			iface: 'palette' | 'agent' | 'apps' | 'mcp',
			name: string,
			input: unknown,
			fields: Record<string | symbol, unknown>,
			/** The call's options: step 6's preview names `copy: 'preview'` (7.2). */
			options?: CallOptions
		): Promise<CommandResult>;
		/** Server-only hook for confirmed MCP runs (`notification-act` on `sntf_*`, phase 5, 10.1.5). */
		runConfirmed?: import('../kernel.js').RunConfirmedHook;
		/**
		 * Whether the kernel is disposed, perhaps before the late load installed its hook: what it makes after stops at
		 * once (step 7's fifth round, 1).
		 */
		disposed?(): boolean;
		/** Bounded retry wrapper for stage B dynamic chunk imports under transient load failures (#5210). */
		loadChunk?<T>(load: () => Promise<T>): Promise<T>;
		/** An app's experiment gate opened or closed: the kernel registers the apps' commands again (phase 4's 5.3). */
		regate?(): void;
		/** The server's kernel (9.5): principalGate, no adapter session, no page-event middleware. */
		gated?: boolean;
		/** The symbol `execute` marks the kernel's own calls under, for line 0's exemption on the server (9.5). */
		own?: symbol;
		/** `startInstances`' refresh's fields, which the principal gate passes for `app-instance-refresh` alone (9.5). */
		instanceFields?: KernelCallFields;
		/** Record-level journal ordering for confirmations, documents and projects (#2117). */
		recordOrder?(traceId: string, resource: string): StoreOrderV1;
		/** Drop pre-wait reads when a call suspends for human confirmation (#2117), or the gate's when it is `decided`. */
		suspendOrder?(traceId: string, decided?: boolean): void;
		/** Emit a kernel event to subscribers (cross-tab sync, #2108). */
		emit?(event: KernelEvent): void;
		/** The kernel's journal sink, optional for unit fixtures that omit it (D184, #2771). */
		journal?: KernelOptions['journal'] | undefined;
	} & Pick<ProjectSummaryDeps, 'summaries' | 'run' | 'deadlineMs'> &
	/** What stage B reads of the apps, from the kernel's options (phase 2 specification, 2.2). */
	Pick<
		KernelOptions,
		| 'boot'
		| 'appsLoader'
		| 'deployment'
		| 'identityPorts'
		| 'overlayAnchors'
		| 'kitAllowList'
		| 'appCheck'
	>;

/** What the late chunk gives the kernel (phase 2 specification, 2.2 and 3.4). */
export interface LateParts {
	mcpJournalFields: typeof import('./mcp-options.js').mcpJournalFields;
	/** The shell commands with `boot`, in the order `SHELL_COMMAND_NAMES` lists. */
	shell: AnyZodCommandDefinition[];
	/** The port's refusals, which `INTERNAL_COMMANDS` keeps out of every list. */
	internal: AnyZodCommandDefinition[];
	/** `BOOT_ONLY`'s commands, in a registry of their own that only `BOOT_FIELDS` reaches. */
	bootOnly: AnyZodCommandDefinition[];
	/** What the scope middleware calls once this chunk has loaded. */
	lateScope: LateScope;
	/**
	 * The kernel's auth gate over `held` (phase 3 specification, 2.1 and 3.2): a new instance each time, as
	 * afd-auth's middleware closes over its `exclude` list.
	 */
	authGate(held: readonly AnyZodCommandDefinition[]): CommandMiddleware;
	/**
	 * The registry `copy: 'preview'` reaches (phase 7's 7.2): the open previews' commands, built with the kernel's chain,
	 * again after a preview opens or ends. Undefined on the `apps` interface, which no preview is on.
	 */
	preview(
		iface: KernelInterface,
		build: (
			iface: Exclude<KernelInterface, 'apps'>,
			held: readonly AnyZodCommandDefinition[]
		) => PreviewRegistry
	): PreviewRegistry | undefined;
	/** The stage's view of an open preview (phase 7's 7.2), its calls in `scope`, or why not: the builder's `previewView`. */
	previewView(artifact: string, scope: ScopeV1): WorkerViewBroker | CommandResult<never>;
	/** The person left the builder's stage (7.2): its preview of `artifact` ends. */
	previewEnd(artifact: string): void;
	/** The agent interface's actor for `options.agent`, or its refusal (phase 3 specification, 3.1). */
	agentActor: typeof agentActor;
	/**
	 * The copilot's gate, last in the kernel's chain; its context fields, declared on both registries from stage B; and
	 * its stop of every running turn (phase 5 specification, 3.2, 6.1).
	 */
	copilot: Pick<
		CopilotParts,
		'gate' | 'contextFields' | 'stopAll' | 'onCommitted' | 'recordTaint' | 'observe' | 'recheck'
	>;
	/** Phase 4's confirmations (its 7.2): the chain's last gate, after the copilot's, and their context fields. */
	confirmations: Pick<
		Confirmations,
		'gate' | 'contextFields' | 'recorded' | 'recordedReshow' | 'recordedSuggestion'
	>;
	bus: Bus;
	/** Injected wrapper provenance and redaction (#2107): loaded with `late/` so first paint stays lean. */
	wrappers: JournalWrappers;
	/**
	 * Right inside the journal, before the scope middleware, whose own changes of person and scope it must see too:
	 * `loam.apps` and `loam.scope` written through before the journal records the call that changed them (#861).
	 */
	writeThrough: CommandMiddleware;
	/** Phase 6's `createMcpHandlerFor` options (2.3, 3.3, 5.4): filtered commands, middleware chain and `scope`. */
	mcpOptions(
		current: {
			commands: readonly AnyZodCommandDefinition[];
			middleware: readonly CommandMiddleware[];
		},
		listeners: ReadonlySet<(event: KernelEvent) => void>
	): KernelMcpOptions;
	/** A reload, for a replay: forgets session state (10). */
	reload(): Promise<void>;
	/** Stage B's first act before queued calls: first `session-settle`, adapter listener and expiry timer (4.4). */
	begin(): Promise<void>;
	/** Stage B's app loader (phase 3 spec 13). */
	readApps(): Promise<AppsLoad | { unavailable: string }>;
	/** Install stage-B loaded agent packs (phase 5 spec 9.6). */
	setPacks(items: readonly import('../apps/packs-loader.js').LoadedPackData[]): void;
	/** `app-instance-refresh` for each mounted instance (13). */
	startInstances(): Promise<void>;
	/** Stage B's journaled boot work (deployment apply, trash expiry, settles; skipped in replay). */
	apply(
		projection: AppliedProjection,
		run: (name: string, input: unknown) => Promise<{ success: boolean }>,
		settle?: boolean
	): Promise<void>;
	/** Boot's `app-settle` after hydration/apply; skipped in replay (F3). */
	settle(run: (name: string, input: unknown) => Promise<{ success: boolean }>): Promise<void>;
	/** Instances hidden from palette and `listCommands` (11.2). */
	hidden(apps: readonly AppSummary[]): ReadonlySet<string>;
	/** `InboundCommandsV1.facts`: what an outside agent's calls are decided from (phase 6's 10.8). */
	inboundFacts(apps: Pick<AppsRuntime, 'owners' | 'summaries'>): InboundFactsV1;
	/** Whether an experiment is on for the shell's person (5.3). */
	experimentOpen(experiment: string): boolean;
	/** Whether an instance's app gate holds it out (5.3, R14). */
	appGated(instance: string): boolean;
	/** Replay-only: read an app's experiment gate and hold it open for an overlapping in-flight call (#6164). */
	replayExperimentGate?: {
		experimentOf(instance: string): string | undefined;
		hold(instance: string, keepReadOnly?: boolean): (() => void) | undefined;
		readOnly(instance: string | undefined): boolean;
	};
	/** Migrate legacy `loam.appearance` into `loam.settings` via `setting-set` (3.6; skipped in replay). */
	migrate(run: (name: string, input: unknown) => Promise<CommandResult>): Promise<void>;
	/** Blind-write staging store for dirty editors on `pagehide`, drained on boot (#3399). */
	pagehideSaves: import('../types.js').PagehideSaveStoreV1;
	/** How each agent's calls go, as they go (#5635). */
	activity: import('../types.js').ActivityFeedV1;
	/** Told of each finished call, to ask the connected apps what they hold when it may have changed (D263). */
	heard?(event: KernelEvent): void;
	/** What the tab of a document that a connected app keeps shows (D270); none on a server or in a replay. */
	documentPage?: import('../types.js').LoamKernel['documentPage'];
}

/** What a layout read shows of the inspector: whether it is open, and the compact class's drawer. */
export interface Presented {
	inspector: { open: boolean };
	compact: { drawer: string | null };
}

/** Keep the schemas that built this registry for matching nested calls during replay. */
export interface PreviewRegistry {
	registry: DirectCommandRegistry;
	commands: readonly AnyZodCommandDefinition[];
}
