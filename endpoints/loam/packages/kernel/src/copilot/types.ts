/**
 * @fileoverview The copilot's records, its seam with the host, and the ports' messages (phase 5 specification,
 * 3.2 to 3.5, 4.3). Types only, so `late/` and first paint import nothing of the `late-copilot` chunk.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type {
	ConfirmationAskedV1,
	ConfirmationPreviewV1,
	ResourceLinkV1,
} from '@lushly-dev/loam-sdk';
import type { ScopeV1 } from '../scope/records.js';
import type { SuggestionV1 } from './enforce.js';

/**
 * The trace every copilot call carries, set by the kernel alone (3.2): the session, the turn's `seq` and the
 * agent port's call id. The kernel accepts it only from the options object it gives the agent port's half,
 * never from a caller's options, and copies it to every call made while that call runs, nested calls included.
 */
export interface CopilotTraceV1 {
	session: string;
	turn: number;
	call: string;
	/** Present when the call runs inside a specialist delegation (`dlg_<16 hex>`, 9.5). */
	delegation?: string;
}

/** A provider kind (4.1). `test` is the scripted provider, the only kind a static deployment may name. */
export type CopilotProviderKindV1 = 'anthropic' | 'openai' | 'openai-compatible' | 'test';

/** A provider as `copilot-provider-list` gives it: never a key or an endpoint (4.1, D63). */
export interface CopilotProviderV1 {
	id: string;
	kind: CopilotProviderKindV1;
	model: string;
}

/** 3.4's session record. */
export interface CopilotSessionV1 {
	/** `cps_` and 16 hex digits. */
	id: string;
	scope: { project?: string };
	/** The person's key. */
	person: string;
	/** A provider id from the deployment, or `''` when none was configured when it started (4.1). */
	provider: string;
	/** 1 to 80 characters, the person's or "Untitled". */
	title: string;
	/** Instances or apps whose content entered (5.3), each once, with when it first did. */
	taint: Array<{ source: string; at: number }>;
	createdAt: number;
	endedAt?: number;
	/** Phase 7's section 8 (D195): the builder's own session, its tools and preamble the profile's. */
	profile?: 'builder';
	/** The artifact a builder session is bound to (D219, 3.7), stored at its start and never changed. */
	artifact?: string;
}

export type CopilotTurnStateV1 = 'running' | 'waiting' | 'done' | 'stopped' | 'failed';

/** One call a turn made, as 3.4 records it. */
export interface CopilotCallV1 {
	callId: string;
	command: string;
	instance?: string;
	/** `sha256:` and the hex SHA-256 of the input's canonical JSON. */
	inputDigest: string;
	mode: 'act' | 'ask' | 'suggest';
	reason?: 'policy' | 'taint' | 'unit';
	outcome: 'ok' | 'error' | 'pending' | 'suggested';
	code?: string;
	notification?: string;
	suggestion?: string;
	undo?: string;
	labels: { content: number; server: number; trusted: number };
	unit?: { id: string; state: 'composed' | 'failed'; reason?: string };
}

/** Per-delegation budget ceiling (9.5). */
export interface DelegationBudgetV1 {
	calls: number;
	rounds: number;
	inputTokens: number;
	outputTokens: number;
	seconds: number;
}

/** One delegation record stored in the `copilot-delegation` table beside `CopilotTurnV1` (9.5). */
export interface CopilotDelegationV1 {
	/** `dlg_<16 hex>` */
	id: string;
	/** Unified durable run id (`run_<16 hex>`, minted apart from the panel's ephemeral AG-UI `runId`). */
	runId: string;
	session: string;
	/** Parent turn sequence number (matches `CopilotTurnV1.seq`, `CopilotTraceV1.turn`). */
	turn: number;
	person: string;
	/** Qualified specialist id (`<instance>/<id>` or `pack:<packId>/<id>`). */
	specialist: string;
	/** Present when delegated to a Phase 3 AgentMemberV1. */
	agentMember?: string;
	sponsor?: string;
	scope: ScopeV1;
	state: 'running' | 'waiting' | 'done' | 'limit' | 'stopped' | 'failed';
	budget: DelegationBudgetV1;
	spent: {
		calls: number;
		rounds: number;
		inputTokens: number;
		outputTokens: number;
		seconds: number;
	};
	calls: CopilotCallV1[];
	/** Parent taint snapshot inherited before the specialist's first call. */
	inheritedTaint: string[];
	/** Taint sources added during this delegation (merged back into session.taint atomically). */
	taint: string[];
	/** True whenever the effective taint set `union(inheritedTaint, taint)` is non-empty. */
	tainted: boolean;
	limitReason?: 'DELEGATION_LIMIT_EXCEEDED';
	stopReason?:
		| 'user-stopped'
		| 'session-changed'
		| 'sponsor-access-lost'
		| 'agent-suspended'
		| 'specialist-removed'
		| 'parent-stopped';
	errorCode?: string;
	startedAt: number;
	finishedAt?: number;
}

/** Compact delegation summary embedded on `CopilotTurnV1.delegations` (9.5). */
export interface CopilotTurnDelegationSummaryV1 {
	id: string;
	runId: string;
	specialist: string;
	state: CopilotDelegationV1['state'];
	tainted: boolean;
}

/** 3.4's turn record. */
export interface CopilotTurnV1 {
	session: string;
	/** From 1. */
	seq: number;
	/** The person's message, 1 to 32,768 characters. */
	text: string;
	attach: ReadonlyArray<ResourceLinkV1>;
	state: CopilotTurnStateV1;
	calls: CopilotCallV1[];
	/** Delegations launched during this turn (9.5). */
	delegations?: CopilotTurnDelegationSummaryV1[];
	/** The model's text, at most 65,536 characters. */
	reply: string;
	usage: { inputTokens: number; outputTokens: number };
	stoppedBy?: 'person' | 'limit' | 'session-changed';
	failure?: { code: string };
}

/** A specialist eligible to take delegated work in a turn's scope, sent to the runtime worker (9.5). */
export interface SpecialistDescriptorV1 {
	qualifiedId: string;
	title: string;
	description: string;
	inputSchema?: Record<string, unknown>;
	budget?: Partial<DelegationBudgetV1>;
}

/** An active-scope skill from a deployer-installed agent pack (9.6, T42). */
export interface PackSkillContextV1 {
	pack: string;
	id: string;
	title: string;
	description: string;
	body?: string;
}

/** Host-owned child capability minted on `delegate-begin` and bound to dedicated child ports (9.5). */
export interface CopilotDelegationCapabilityV1 {
	readonly id: string;
	readonly specialist: string;
	readonly budget: DelegationBudgetV1;
	readonly tools: ToolDescriptorV1[];
	readonly instructions: string;
	readonly guidance?: string;
	/** Host-validated specialist input payload (9.5). */
	readonly input: unknown;
	readonly signal: AbortSignal;
	/** Initial spent counts when resuming a waiting delegation. */
	readonly initialSpent?: {
		rounds: number;
		inputTokens: number;
		outputTokens: number;
		elapsedMs: number;
	};
	/** True once wall-clock elapsed time reached `budget.seconds` (9.5). */
	isExpired?(): boolean;
	/** Whether its agent member or its specialist is gone, which stops it (9.5). */
	revoked?(): boolean;
	/** True once the delegation transitioned to `waiting` on a pending confirmation (9.5). */
	waiting?(): boolean;
	call(name: string, input: unknown): Promise<CommandResult>;
	confirmation(notification: string): Promise<CommandResult>;
	/** Record model rounds/tokens spent on `childModelPort`, enforcing delegation budget. */
	recordModelSpent(delta: { rounds?: number; inputTokens?: number; outputTokens?: number }): void;
	/** Force-settle the delegation on budget exhaustion or stop before `delegate-end` arrives. */
	limitExceeded(parentLimitExceeded?: boolean): Promise<void>;
	/** Settle the delegation and return bounded output (nonce-framed if tainted). */
	end(
		state: 'done' | 'limit' | 'stopped' | 'failed',
		output: string | undefined,
		errorCode: string | undefined,
		nonce: string
	): Promise<{
		ok: boolean;
		state: CopilotDelegationV1['state'];
		output?: string;
		tainted: boolean;
		error?: { code: string; message: string; suggestion?: string };
	}>;
	/** Journal a refused message on the child agent port (`COPILOT_PORT_REFUSED`). */
	refuse(reason: string, keys: readonly string[]): Promise<CommandResult>;
}

/** Direct specialist delegation payload for standalone `copilot-delegate` or waiting-delegation resume (9.5). */
export interface DirectDelegationRunV1 {
	capability: CopilotDelegationCapabilityV1;
	input: unknown;
	replyBefore?: string;
	continuationText?: string;
}

/** A tool as the copilot's model is given it (4.5). */
export interface ToolDescriptorV1 {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	/** A `per-part` instance's description: its server's claim, which the runtime blocks as one (5.2). */
	claim?: { source: string };
	/** MCP Tasks support declared by the mounted catalog (Mail F8, spec §6.7). */
	task?: 'optional' | 'required';
	/** Read-only command of the same instance that reports work state for a task (Mail F8, spec §6.7). */
	taskState?: string;
}

/** A message of the history 5.2's builder gets: the kernel's records, never the client's copy. */
export interface ContextMessageV1 {
	role: 'user' | 'assistant';
	text: string;
	/** Resolved attachments for this message when continuing a waiting turn (3.5, 5.1, 5.2). */
	attachments?: ReadonlyArray<AttachedContentV1>;
}

/** One attachment read by the kernel as the person, given to the model as content from its source (3.5, 5.1). */
export interface AttachedContentV1 {
	source: string;
	link: ResourceLinkV1;
	content: unknown;
	/** The app instances that wrote an attached document's title or tags (D200, #4363), whose taint it carries too. */
	writers?: string[];
}

/**
 * The agent port's kernel half for one turn (3.2): the only way a runtime reaches the kernel. Every call runs
 * on the agent interface as `copilot` for the person, in the session's scope, with the turn's trace. Revoked
 * when the turn settles: every method then answers `COPILOT_PORT_REFUSED`.
 */
export interface CopilotAgentCapabilityV1 {
	call(name: string, input: unknown): Promise<CommandResult>;
	listCommands(): Promise<ToolDescriptorV1[]>;
	confirmation(notification: string): Promise<CommandResult>;
	/**
	 * A unit's composed text (7.3), sent to its submit once: answers `{ unit, state }` alone, never the submit's result.
	 */
	unit(unit: string, text: unknown): Promise<CommandResult>;
	/**
	 * A unit of this turn being composed: the context its composer's requests must send, which the model port's half
	 * checks and counts toward the unit (7.3, 4.4). Undefined for none.
	 */
	composing(unit: string): { system: string; message: string } | undefined;
	/** Journals a refused port message (`COPILOT_PORT_REFUSED`), naming its keys and never its values. */
	refuse(reason: string, keys: readonly string[]): Promise<CommandResult>;
	/** Validate and open a host-owned child capability for a specialist delegation (9.5). */
	delegateBegin?(
		request: {
			specialist: string;
			input: unknown;
			budget?: Partial<DelegationBudgetV1>;
			agentMember?: string;
		},
		liveSpent: { rounds: number; inputTokens: number; outputTokens: number }
	): Promise<
		| { ok: true; child: CopilotDelegationCapabilityV1 }
		| { ok: false; error: { code: string; message: string; suggestion?: string } }
	>;
}

/** Per-turn copilot limits (phase 5 specification, 4.4 and 9.5): defaults match `TURN_LIMITS`, overridable via `copilot.turn`. */
export interface CopilotTurnLimitsV1 {
	calls: number;
	iterations: number;
	seconds: number;
	inputTokens: number;
	outputTokens: number;
	units: number;
	delegations: number;
}

/** Default per-turn copilot limits (4.4 / 9.5). */
export const COPILOT_TURN_LIMITS_DEFAULTS: Readonly<CopilotTurnLimitsV1> = Object.freeze({
	calls: 200,
	iterations: 50,
	seconds: 1_800,
	inputTokens: 4_000_000,
	outputTokens: 16_384,
	units: 100,
	delegations: 8,
});

/** A confirmation as the panel's card draws it (6.2): the kernel's record, never the runtime's word. */
export interface CopilotConfirmationCardV1 {
	id: string;
	state: 'pending' | 'confirmed' | 'declined' | 'expired' | 'withdrawn';
	title: string;
	header: string;
	prompt: string;
	command: string;
	/** The validated input as it will run, or its size past the list's bound. */
	input: unknown;
	scope: ScopeV1;
	danger: boolean;
	asked?: ConfirmationAskedV1;
	/** A mounted command's preview, the person's to read (7.2). */
	preview?: ConfirmationPreviewV1;
	expiresAt: number;
	/** The copilot session that raised it: the port and the cards take only their own session's (6.2). */
	session?: string;
	/** The confirmation group stamped by the raising turn or delegation (`<session>/<turn>`, 9.5). */
	group?: string;
	/** Live destructive/approval hold on `command`, so group controls match kernel enforcement (9.5, T40). */
	heldBy?: 'destructive' | 'approval';
	/** True when `command` declares an explicit `confirm_prompt` (always answered individually, 9.5, T40). */
	declaredPrompt?: true;
	/** The copilot call that raised it, by its turn, call id, and optional delegation id. */
	raisedBy?: { turn: number; call: string; delegation?: string };
}

/** A suggestion as the panel's card draws it: the kernel's record (6.1). */
export interface CopilotSuggestionCardV1 {
	id: string;
	command: string;
	input: unknown;
	scope: ScopeV1;
	reasons: SuggestionV1['reasons'];
	sources: string[];
	expiresAt: number;
	ran: boolean;
}

/** How a turn ended, as the panel port's main half saw the runtime's events. */
export interface CopilotTurnOutcomeV1 {
	state: 'done' | 'failed' | 'stopped';
	/** Absent when the run never started, as `usage` is: what the turn already recorded stands. */
	reply?: string;
	usage?: { inputTokens: number; outputTokens: number };
	failure?: { code: string };
	stoppedBy?: 'person' | 'limit' | 'session-changed';
	/** The model rounds the turn has used, its earlier runs' included, counted on the trusted side (4.4). */
	rounds?: number;
	/** The output tokens its unit composers used, within `usage`, apart from the turn's output limit (7.3, 4.4). */
	unitOutput?: number;
	/**
	 * When `stoppedBy === 'limit'` on a `directDelegation` run, distinguishes parent-turn budget exhaustion
	 * (`true`) from child-only delegation budget exhaustion (`false`, 9.5).
	 */
	parentLimitExceeded?: boolean;
}

/** One turn for the host to run (3.5, 4.3). */
export interface CopilotRunV1 {
	session: CopilotSessionV1;
	turn: number;
	/** The panel port's run, which `abort(runId)` stops. */
	runId: string;
	provider: CopilotProviderV1;
	history: ReadonlyArray<ContextMessageV1>;
	text: string;
	/** Resolved attachments read as the person, given to the model as content blocks (3.5, 5.1, 5.2). */
	attachments?: ReadonlyArray<AttachedContentV1>;
	agent: CopilotAgentCapabilityV1;
	/** The trusted host reports the end here; the first report wins and later ones are ignored. */
	settle(outcome: CopilotTurnOutcomeV1): void;
	/** Aborted when the person stops the turn, or the frame is removed. */
	signal: AbortSignal;
	/**
	 * What the turn spent in its earlier runs, when this run continues a turn that waited (3.5): the host counts 4.4's
	 * tokens and rounds on from it, so a continuation keeps the turn's limits.
	 */
	spent?: {
		usage: { inputTokens: number; outputTokens: number };
		rounds: number;
		unitOutput?: number;
	};
	/** Workspace owner `copilot.turn.*` limits snapshotted when the turn started (4.4 / 9.5). */
	limits?: CopilotTurnLimitsV1;
	/** Eligible specialists in this turn's scope, capped at 24 (9.5). */
	specialists?: ReadonlyArray<SpecialistDescriptorV1>;
	/** Active-scope deployer-installed pack skills (9.6, T42). */
	packSkills?: ReadonlyArray<PackSkillContextV1>;
	/** A profile's trusted preamble, after Loam's own (phase 7's section 8: the `builder` profile's skills). */
	preamble?: string;
	/** When set, runs a single specialist delegation directly over dedicated child ports (9.5). */
	directDelegation?: DirectDelegationRunV1;
	/** Registers a synchronous reader for live model round/token counters so `run-stop` captures them before aborting (9.8). */
	onLiveUsage?(
		reader: () => {
			rounds: number;
			usage: { inputTokens: number; outputTokens: number };
			unitOutput: number;
		}
	): void;
}

/**
 * Phase 7's grading request (13.3, Q13 (a)): one prompt, the app's commands as tools and a fixed system line, answered
 * by one provider request in the copilot's runtime with no tool run.
 */
export interface AffordancePickRequestV1 {
	provider: CopilotProviderV1;
	system: string;
	prompt: string;
	tools: ReadonlyArray<ToolDescriptorV1>;
	signal?: AbortSignal;
}

/** The model's first tool call (null: a text answer or none), or the code of a request that failed. */
export type AffordancePickAnswerV1 =
	| { ok: true; picked: { name: string; input: Record<string, unknown> } | null }
	| { ok: false; code: string };

/** The host that runs turns: the web host's frame, or an in-process runtime in tests. */
export interface CopilotRunnerV1 {
	start(run: CopilotRunV1): void;
	/** Phase 7's `affordance-pick` (13.3): absent, a host grades nothing (`ungraded`, `no-model`). */
	pick?(request: AffordancePickRequestV1): Promise<AffordancePickAnswerV1>;
	/**
	 * Remove every runtime, as a change of person or a sign-out does (3.2): the kernel calls it once it has stopped
	 * every running turn as `session-changed`.
	 */
	reset?(): void;
}

/**
 * The kernel's copilot option (kernel interface 5): the deployment's providers, never a key or an endpoint,
 * and the runner. Absent, no provider is configured and no turn runs (`COPILOT_PROVIDER_MISSING`).
 */
export interface CopilotOptionsV1 {
	providers: ReadonlyArray<CopilotProviderV1>;
	/** The provider a new session takes. Default: the first. */
	default?: string;
	runner?: CopilotRunnerV1;
	/**
	 * The run id for a session's next turn, when the panel's `ChatClient` already chose one. Read once by the
	 * next `copilot-message-send` of that session; otherwise the kernel makes one.
	 */
	takeRunId?(session: string): string | undefined;
}

// ─── The ports' messages (3.2) ─────────────────────────────────────────────────

/**
 * Each port message's keys, by its `key`. A main-frame half refuses any message whose `key` it does not define,
 * or which carries a key outside its row (`COPILOT_PORT_REFUSED`, journaled for the agent port).
 */
export const AGENT_PORT_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	call: Object.freeze(['id', 'key', 'name', 'input']),
	listCommands: Object.freeze(['id', 'key']),
	confirmation: Object.freeze(['id', 'key', 'notification']),
	// A unit's composed text (7.3).
	unit: Object.freeze(['id', 'key', 'unit', 'text']),
	// Specialist delegation control on the parent agent port (9.5).
	'delegate-begin': Object.freeze(['id', 'key', 'specialist', 'input', 'budget', 'agentMember']),
	'delegate-end': Object.freeze(['id', 'key', 'delegation', 'state', 'output', 'errorCode']),
});

/** Allowed messages on a dedicated child delegation agent port (9.5): `delegate-begin` is refused with `DELEGATION_DEPTH_EXCEEDED`. */
export const CHILD_AGENT_PORT_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	call: Object.freeze(['id', 'key', 'name', 'input']),
	confirmation: Object.freeze(['id', 'key', 'notification']),
	'delegate-begin': Object.freeze(['id', 'key', 'specialist', 'input', 'budget', 'agentMember']),
});

export const MODEL_PORT_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	// `unit`, optional: a unit composer's request, counted toward its unit (7.3, 4.4).
	send: Object.freeze(['id', 'key', 'provider', 'body', 'unit']),
	cancel: Object.freeze(['key', 'stream']),
});

/** What a runtime may send on a grading picker's panel port (13.3): the answer to one pick, and nothing else. */
export const PICK_PANEL_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	picked: Object.freeze(['key', 'runId', 'name', 'input', 'code']),
});

/**
 * What the runtime may send on the panel port: a run's AG-UI events, and its end. `RUN_FINISHED` repeats within a
 * run (once per model round), so the run's end is a message of its own. Its usage is never the runtime's word: the
 * model port's half counts it from the provider's stream.
 */
export const PANEL_PORT_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	event: Object.freeze(['key', 'runId', 'event']),
	end: Object.freeze(['key', 'runId', 'state', 'code']),
});

/**
 * The AG-UI events the panel port's half forwards to the panel, each with only these fields, each a string. Every
 * other type is dropped, and every other field: an interrupt (a `RUN_FINISHED` outcome), a `CUSTOM` event
 * (`ui-resource` included), a tool call's approval state and a state or messages snapshot never reach the panel
 * (3.2). A `CUSTOM` event named `loam-confirmation` only prompts the panel to read the session's records again.
 */
export const PANEL_EVENT_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	RUN_STARTED: Object.freeze(['runId', 'threadId']),
	RUN_FINISHED: Object.freeze(['runId', 'threadId']),
	RUN_ERROR: Object.freeze(['message', 'code']),
	// Never the runtime's `role`: the half sets `assistant`, so the model's text is never drawn as the person's.
	TEXT_MESSAGE_START: Object.freeze(['messageId']),
	TEXT_MESSAGE_CONTENT: Object.freeze(['messageId', 'delta']),
	TEXT_MESSAGE_END: Object.freeze(['messageId']),
	TOOL_CALL_START: Object.freeze(['toolCallId', 'toolCallName', 'parentMessageId']),
	TOOL_CALL_ARGS: Object.freeze(['toolCallId', 'delta']),
	TOOL_CALL_END: Object.freeze(['toolCallId']),
	TOOL_CALL_RESULT: Object.freeze(['toolCallId', 'messageId', 'content']),
	STEP_STARTED: Object.freeze(['stepName']),
	STEP_FINISHED: Object.freeze(['stepName']),
});

/** A message's own refusal on a port with no journal of its own (the model and panel ports). */
export interface PortRefusalV1 {
	key: 'refused';
	id?: number;
	error: { code: 'COPILOT_PORT_REFUSED'; message: string; suggestion: string };
}
