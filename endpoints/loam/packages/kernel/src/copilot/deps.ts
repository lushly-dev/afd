/**
 * @fileoverview Dependency and public-surface interfaces for the copilot kernel chunk (`commands.ts`).
 */

import type { CommandContext, CommandMiddleware, CommandResult } from '@lushly-dev/afd-core';
import type { ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { ConfirmationAskedV1, ResourceLinkV1, RunV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppSpecialistRuntimeV1, AppsRuntime } from '../apps-runtime.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { AgentMemberV1, ScopeV1 } from '../scope/records.js';
import type { ChangeAskedV1, OutsideAskV1, SyncAskedV1 } from '../trust-records.js';
import type { ContextField } from '../types.js';
import type { AutonomyModeV1, Enforcement } from './enforce.js';
import type { HealthReasonV1 } from './health.js';
import type { listTools } from './labels.js';
import type { TaintDeps } from './taint.js';
import type {
	AttachedContentV1,
	CopilotConfirmationCardV1,
	CopilotOptionsV1,
	CopilotTraceV1,
	CopilotTurnLimitsV1,
	PackSkillContextV1,
} from './types.js';

/** What the copilot chunk needs from the kernel. */
export interface CopilotDeps {
	/** Custom suggestion getter when no provider is configured (desktop no-terminal amendment, 8.3). */
	providerMissing?: (() => string | undefined) | undefined;
	/** The workspace store: the person's sessions and turns, each carrying `person`. */
	store: DataAdapter;
	workspace: string;
	options?: CopilotOptionsV1 | undefined;
	kit: Pick<
		DocumentKit,
		'define' | 'success' | 'kernelFailure' | 'personOf' | 'callNow' | 'z' | 'projectNotFound'
	>;
	/** Whether the call's actor may enter its scope (6.1's order: access before the mode). Absent: every scope. */
	enterable?(context: CommandContext): boolean;
	/** Lets go of what a call has read so far, by its trace ID (`journal-order.ts`'s `suspend`). */
	suspendOrder?(traceId: string, decided: true): void;
	isMutation(name: string): boolean;
	/** A mounted instance's command: its result is the server's, `content` whole unless its entry says `per-part` (5.1). */
	isMounted(name: string): boolean;
	/** Mounted command metadata: instance, `labels`, whether named, and deployer text (4.5, 5.1). */
	mountOf?(name: string):
		| {
				instance: string;
				labels: 'whole' | 'per-part';
				named: boolean;
				deployerText: string;
				task?: 'optional' | 'required';
				taskState?: string;
				/** Its app is trusted and its manifest lists it (#5633). */
				trusted?: true;
				/** It is a connected app's and sends something out (#5633, #6172). */
				sends?: true;
		  }
		| undefined;
	/** Whether an instance is an app trusted now (#5633). Absent: none is. */
	trusts?(instance: string): boolean;
	/** Why an outside agent's call of a mounted command is asked for whatever the rows say (#5633). Absent: each is, as `outside`. */
	asksOutside?(name: string): OutsideAskV1 | undefined;
	/** A native or view app's command whose app holds the `http` grant (5.3). Absent: none does. */
	holdsHttp?(name: string): boolean;
	/** Whether an instance holds the `http` grant (9.3: `shell-open`'s route under taint). */
	instanceHoldsHttp?(instance: string): boolean;
	/** The mounted instances whose servers' words a shell read's result can carry (a catalog, B1). Absent: none. */
	mountWordsOf?(
		name: string,
		input: unknown,
		result: CommandResult
	): { whole: string[]; vouched: string[] };
	/** The app instances whose own words a shell read's `data` gives back (T20, D200). Absent: none. */
	appWordsOf?: TaintDeps['appWordsOf'];
	/** The owning instance of an app's command. */
	instanceOf(name: string): string | undefined;
	/** The shell's name for a mounted instance's own tool, as its server names it (7.3's submit). Absent: none. */
	commandOfTool?(instance: string, tool: string): string | undefined;
	/** The agent interface's commands with their input schemas, as its registry lists them. */
	agentCommands(): Array<{ name: string; description: string; inputSchema?: unknown }>;
	/**
	 * Run `name` on the agent interface as `copilot` for the person, in `scope`, with `trace`: the kernel's minted
	 * options, the only path that sets the trace (3.2).
	 */
	callAsCopilot(
		name: string,
		input: unknown,
		trace: CopilotTraceV1,
		scope: ScopeV1 | 'workspace',
		agent?: { id: string; onBehalfOf: string },
		specialistTools?: ReadonlySet<string>
	): Promise<CommandResult>;
	/** The kernel's own journaled work, for `copilot-turn-settle`. */
	runBoot(name: string, input: unknown): Promise<CommandResult>;
	/** Commands no agent may run: `HUMAN_COMMANDS` and `OWNER_COMMANDS`, never listed for the copilot. */
	humanOnly(name: string): boolean;
	/** Writes whose own handler refuses agents with `HUMAN_REQUIRED` hand-off (phase 4's 3.2). */
	handlerRefuses?(name: string, input: unknown): boolean;
	/** Commands `listCommands` never reports. */
	internal(name: string): boolean;
	/** `sha256:` and the hex SHA-256 of canonical JSON. */
	digest(value: unknown): Promise<string>;
	/** The kernel's clock. */
	now(): number;
	/** The person the kernel decides for now: a turn acts only while it is still its session's person (3.2). */
	person(): string;
	/** 4.2's resolution for one call (6.1), phase 4's `resolveAutonomy` over the rows and the person's cap. */
	resolve?(
		name: string,
		context: CommandContext,
		targets?: ReadonlyArray<string | null>
	): Promise<{ mode: AutonomyModeV1; chain: ConfirmationAskedV1['chain'] } | undefined>;
	/** A destructive or approval-held command, at most `ask` for an agent (6.1), by which. */
	heldBy?(name: string, call?: CommandContext): 'destructive' | 'approval' | undefined;
	/** A refusal a command's own path makes before it runs, which no question may precede (6.1's order). */
	preflight?(name: string, context: CommandContext): CommandResult<never> | undefined;
	/** Lazy shell resource preflight callback supplied by `late/` (#3577), keeping `copilot/` free of `late/` imports. */
	shellPreflight?(
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined>;
	/** The projects a shell command acts on beside its call's scope (6.1), supplied by `late/` as `shellPreflight` is. */
	shellTargets?(
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<ReadonlyArray<string | null> | undefined>;
	/** Mail F8 (spec §6.3 steps 1–4): preflight `task-start` before autonomy and confirmation. */
	taskPreflight?(
		input: unknown,
		context: CommandContext
	): Promise<
		{ ok: true; command: string; input: unknown } | { ok: false; result: CommandResult<never> }
	>;
	/** Phase 7's 13.2: whether an automation's call may start (the gate's `automationAdmit`), from `late/`'s automations. */
	automationAdmit?(
		actor: string,
		onBehalfOf: string | undefined,
		final?: boolean
	): CommandResult<never> | undefined;
	/** Phase 7's 3.7: a ceiling of a command's own inputs (`app-preview` past the baseline), from `late/`'s builder. */
	ceilingOf?(
		name: string,
		input: unknown,
		context: CommandContext,
		tainted: boolean
	): Promise<string | (SyncAskedV1 & Pick<ChangeAskedV1, 'suggests'>) | undefined>;
	/** Whether the journal records a call of `name` (approval health counts what a replay sees). Absent: all. */
	journaled?(name: string, context?: CommandContext): boolean;
	/** A command that declares a `confirm_prompt` (phase 4's 7.2). */
	declares?(name: string): boolean;
	/** Never asked or suggested (6.1), beside `humanOnly`, `handlerRefuses` and `internal`: person-session commands. */
	personSession?(name: string): boolean;
	/** A confirmation of the person's, as a card draws it and the waiting turn reads its state (3.5, 6.2). */
	confirmationOf?(
		id: string,
		person: string,
		/** `reader`: a caller reading it, whose access to its scope is checked, an absent actor included. */
		options?: { now?: number; reader?: { actor: unknown }; traceId?: string | undefined }
	): Promise<CopilotConfirmationCardV1 | undefined>;
	/** `decideAccess` on a record's scope, for the actor reading it now (the inbox's rule). Absent: every scope. */
	allows?(actor: unknown, scope: ScopeV1): boolean;
	/** The person's confirmations an agent raised that still wait, for approval health's `expired` (6.3). */
	pendingAsked?(
		person: string,
		traceId?: string
	): Promise<Array<{ command: string; scope: ScopeV1; reason: HealthReasonV1; createdAt: number }>>;
	/** Withdraw the person's pending confirmations a turn or delegation raised, by session+turn(+delegation) or id (3.5, 9.8). */
	withdraw?(
		context: CommandContext | undefined,
		match: { session: string; turn: number; delegation?: string } | { id: string },
		person: string
	): Promise<number>;
	/** Read one attached resource link as the calling person under `decideAccess` (3.5, 5.1). */
	readAttachment?(
		link: ResourceLinkV1,
		context?: CommandContext,
		signal?: AbortSignal
	): Promise<AttachedContentV1 | CommandResult<never>>;
	/** Current workspace `copilot.turn.*` limits (4.4 / 9.5); defaults when absent. */
	turnLimits?(): CopilotTurnLimitsV1 | undefined;
	/** Ready apps' specialists with instructions and compiled input validators (9.5). */
	specialists?(): AppSpecialistRuntimeV1[];
	/** A full list of the copilot's, less the commands of apps that give way to their specialists (4.5). Absent: none do. */
	giveWay?: AppsRuntime['giveWay'];
	/** Whether an app instance is enabled and may open in `project` (9.5). Absent: allowed. */
	canOpenApp?(instance: string, project?: string): boolean;
	/** Resolve a project reference (id or slug) to its project id, or undefined if missing (9.5). */
	resolveProject?(ref: string): string | undefined;
	/** Whether a project id exists and is active (not archived) for shared-run visibility (9.8, T44). Absent: active. */
	isProjectActive?(id: string): boolean;
	/** Whether the deployment runs in `provider` identity mode (redacts `RunViewerViewV1.person` to `'human:person'`, 9.8). */
	provider?: boolean;
	/** Whether `person` is a workspace owner on the membership `call` reads (9.8, D181 `run-stop`). Absent: false in provider mode, true in local. */
	isOwner?(person: string | undefined, call: { actor?: unknown }): boolean;
	/** Whether `name` is a registered shell, app, or mounted command (9.8 zero-payload sanitization). */
	knownCommand?(name: string): boolean;
	/** Retention window in days for runs (`copilot.sessions.days`, default 30, 9.8). */
	runRetentionDays?(): number | undefined;
	/** Look up an installed Phase 3 `AgentMemberV1` by id from `scope.agents` (9.5, T41). */
	agentMemberOf?(id: string): AgentMemberV1 | undefined;
	/** Live `{ instance, app }` owner of `name`, for pack specialist pin verification (9.6, T42). */
	ownerOf?(name: string): { instance: string; app: string } | undefined;
	/** Whether an app instance is currently `ready` (9.6, T42). Absent: ready. */
	isAppReady?(instance: string): boolean;
	/** Project slug for `projectId`, for pack `projects` scope checks (9.6). */
	projectSlugOf?(projectId: string): string | undefined;
	/** Active-scope deployer-installed pack skills for a turn (9.6, T42). */
	packSkills?(scope: ScopeV1, text: string): PackSkillContextV1[];
	/** Phase 7's builder (section 8, 3.7), from `late/`: a builder session's artifact, and its loop's third condition. */
	builder?:
		| {
				startRefusal(
					input: { profile?: 'builder' | undefined; artifact?: string | undefined },
					context: CommandContext
				): Promise<CommandResult<never> | undefined>;
				narrowLoop(name: string, input: unknown, context: CommandContext): Promise<boolean>;
		  }
		| undefined;
	/** Phase 7's automation runs (13.2), from `late/`: the person's own, projected as `RunV1`, newest first. */
	automations?: { runs(person: string): Promise<RunV1[]> } | undefined;
	/** Whether this kernel is a principal-gated hosted server (enforces MCP agent calls, phase 5, 10.1.5). */
	gated?: boolean;
	/** Hosted browser: defers confirmation/execution to `POST <base>api/copilot/call` (phase 5, 10.2.5). */
	deferredToServer?(name: string, input: unknown, context: CommandContext): boolean;
	/** True only on a live hosted browser with `copilotCall` (false during replay): permits server `sntf_*` withdrawal from `run-stop`. */
	canWithdrawServer?(): boolean;
}

export interface CopilotParts {
	/** The projects a shell command acts on (6.1), which a confirmed run reads again; `late/` adds it. */
	targetsOf?: CopilotDeps['shellTargets'];
	/** The copilot commands (3.5 and 9.5 `copilot-delegate`). */
	commands: ZodCommandDefinition[];
	/** `copilot-port-refuse`, which `INTERNAL_COMMANDS` keeps out of every list. */
	internal: ZodCommandDefinition[];
	/** Mounted commands as 4.5 lists them for the copilot, for an agent outside Loam (phase 6's 10.8). */
	listed(commands: Parameters<typeof listTools>[0]): ReturnType<typeof listTools>;
	/** A run's code as 9.8 keeps a call's: a known code, else `COMMAND_FAILED` (`MOUNT_TOOL_ERROR` when mounted). */
	sanitizeCode(command: string, code: string | undefined): string | undefined;
	/** `copilot-turn-settle`, in `BOOT_ONLY`. */
	bootOnly: ZodCommandDefinition[];
	/** `copilotSession`, `turn` and `trace`, declared on both registries from stage B (3.2). */
	contextFields: ContextField[];
	/**
	 * After access, before the confirmations' gate (6.1's order): the mode of every top-level call on the agent interface,
	 * the copilot's and any other agent's, from phase 4's `resolveAutonomy` (`enforce.ts`).
	 */
	gate: CommandMiddleware;
	/** Stop every running turn, as a change of person or sign-out does (3.2). */
	stopAll(stoppedBy: 'session-changed' | 'person'): Promise<void>;
	/**
	 * Live revocation hook called after committed commands (9.5, T41, D179): returns a Promise only for the 6
	 * revocation mutators (`project-update`, `membership-settle`, `agent-member-settle`, `agent-member-update`,
	 * `agent-member-withdraw`, `agent-member-remove`, `workspace-app-set`, `app-instance-refresh`), stopping affected delegations.
	 */
	onCommitted?(command: string, success?: boolean): Promise<void> | undefined;
	/** Told by phase 4's confirmations when an agent's confirmation is raised or ends (6.3, 3.5, 10.1.2). */
	observe(
		event: 'asked' | 'confirmed' | 'declined' | 'withdrawn' | 'expired',
		row: {
			id: string;
			person: string;
			scope: ScopeV1;
			createdAt: number;
			confirmation: { command: string; asked?: ConfirmationAskedV1; session?: string };
		},
		replacedBy?: {
			id: string;
			confirmation: { expiresAt: number };
		}
	): Promise<void>;
	/** The person's live suggestion, and its run, for `palette-run`'s "Run it" (6.1). */
	suggestions: Pick<Enforcement, 'suggestion' | 'ran'>;
	/** The taint sources currently recorded on a copilot session (5.3, 10.2.5). */
	taintOf(session: string): Promise<string[]>;
	/** Rebuild taint and `copilot-outcome-labels` for a recorded confirmed run, or what a recorded call gave an app, during replay (#3581). */
	recordTaint(
		name: string,
		input: unknown,
		context: CommandContext,
		result: CommandResult
	): Promise<void>;
	/**
	 * Wake any locally waiting turn whose tracked `sntf_*` confirmation is now terminal in a refreshed snapshot
	 * without touching shared approval-health counters (cross-tab settlement, phase 5, 10.2.5).
	 */
	recheck(
		rows: ReadonlyArray<{ id: string; confirmation?: { session?: string; state?: string } }>
	): void;
}
