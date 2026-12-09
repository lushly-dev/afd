/**
 * @fileoverview The runtime adapter's interface (phase 5 specification, 4.3) and the ports as the runtime sees them
 * (3.2). This package never imports the kernel: the shapes here are the runtime's own, and the kernel's halves check
 * every message they receive.
 */

/** A provider as the runtime is told it: never a key or an endpoint (4.1). */
export interface CopilotProviderV1 {
	id: string;
	kind: 'anthropic' | 'openai' | 'openai-compatible' | 'test';
	model: string;
}

/** The session as the runtime needs it: its id is `ChatClient`'s thread id. */
export interface CopilotSessionRefV1 {
	id: string;
}

/** A message of the history, built from the kernel's records (5.2), never the panel's copy. */
export interface ContextMessageV1 {
	role: 'user' | 'assistant';
	text: string;
	/** Resolved attachments for this message when continuing a waiting turn (3.5, 5.1, 5.2). */
	attachments?: ReadonlyArray<AttachedContentV1>;
}

/** One attachment read by the kernel as the person, given to the model as content from its source (3.5, 5.1). */
export interface AttachedContentV1 {
	source: string;
	link: Record<string, unknown>;
	content: unknown;
}

/** A tool the model is offered (4.5). */
export interface ToolDescriptorV1 {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	/** A `per-part` instance's description: its server's claim, given in a claim block (5.2). */
	claim?: { source: string };
}

/** A specialist eligible to take delegated work in the current scope (9.5). */
export interface SpecialistDescriptorV1 {
	/** Qualified specialist id (`<instance>/<id>` or `pack:<packId>/<id>`). */
	qualifiedId: string;
	title: string;
	description: string;
	inputSchema?: Record<string, unknown>;
	budget?: {
		calls?: number;
		rounds?: number;
		inputTokens?: number;
		outputTokens?: number;
		seconds?: number;
	};
}

/** An active-scope skill from a deployer-installed agent pack (9.6, T42). */
export interface PackSkillContextV1 {
	pack: string;
	id: string;
	title: string;
	description: string;
	/** Non-empty body when the skill is attached for this turn (<= 16 KiB each, <= 64 KiB total). */
	body?: string;
}

/** Effective delegation budget returned by the trusted host on `delegate-begin` (9.5). */
export interface EffectiveDelegationBudgetV1 {
	calls: number;
	rounds: number;
	inputTokens: number;
	outputTokens: number;
	seconds: number;
}

/** Result of opening a child delegation on the parent agent port (9.5). */
export type DelegationBeginResultV1 =
	| {
			ok: true;
			delegation: string;
			budget: EffectiveDelegationBudgetV1;
			tools: ToolDescriptorV1[];
			instructions: string;
			guidance?: string;
			input?: unknown;
			agentPort: PortLike;
			modelPort: PortLike;
	  }
	| {
			ok: false;
			error: { code: string; message?: string; suggestion?: string };
	  };

/** Result of ending a child delegation on the parent agent port (9.5). */
export interface DelegationEndResultV1 {
	ok: boolean;
	state?: 'done' | 'waiting' | 'limit' | 'stopped' | 'failed';
	output?: string;
	tainted?: boolean;
	error?: { code: string; message?: string; suggestion?: string };
}

/** Direct specialist delegation payload sent over the panel port for standalone or resumed delegations (9.5). */
export interface DirectDelegationRunV1 {
	delegation: string;
	specialist: string;
	instructions: string;
	guidance?: string;
	input: unknown;
	budget: EffectiveDelegationBudgetV1;
	tools: ToolDescriptorV1[];
	/** Present when continuing a waiting delegation after confirmations settle. */
	replyBefore?: string;
	continuationText?: string;
}

/** A command's result, as the agent port returns it. */
export interface CommandResultLike {
	success: boolean;
	data?: unknown;
	error?: { code: string; message?: string; suggestion?: string };
	[key: string]: unknown;
}

/** The agent port's runtime half (3.2, 9.5). */
export interface AgentPortV1 {
	call(name: string, input: unknown): Promise<CommandResultLike>;
	listCommands(): Promise<ToolDescriptorV1[]>;
	confirmation(notification: string): Promise<CommandResultLike>;
	/** A unit's composed text, for the kernel to send to its submit (7.3); `''` when the composer gave none. */
	unit(unit: string, text: string): Promise<CommandResultLike>;
	/** Request host-owned child capability and dedicated child ports for a specialist delegation (9.5). */
	delegateBegin?(request: {
		specialist: string;
		input: unknown;
		budget?: Partial<EffectiveDelegationBudgetV1>;
		agentMember?: string;
	}): Promise<DelegationBeginResultV1>;
	/** Settle an active child delegation and unpause parent dispatch (9.5). */
	delegateEnd?(request: {
		delegation: string;
		state: 'done' | 'limit' | 'stopped' | 'failed';
		output?: string;
		errorCode?: string;
	}): Promise<DelegationEndResultV1>;
}

/** The model port's runtime half (4.2): a `fetch` that keeps only the body and sends it to the trusted host. */
export interface ModelPortV1 {
	/** `unit`: a unit composer's request, which the kernel counts toward the unit, never the turn's rounds (7.3, 4.4). */
	fetchFor(provider: CopilotProviderV1, options?: { unit?: string }): typeof fetch;
}

/** An AG-UI event, as TanStack AI emits it. */
export type AgUiEventV1 = { type: string; [key: string]: unknown };

/**
 * Phase 7's affordance grading (13.3, Q13 (a)): one prompt, the app's commands as tools, a fixed system line. The
 * runtime makes one provider request through the model port and answers the model's first tool call; no tool runs.
 */
export interface AffordancePickInputV1 {
	provider: CopilotProviderV1;
	system: string;
	prompt: string;
	tools: ReadonlyArray<ToolDescriptorV1>;
}

/** The model's first tool call, by name with its input, or null when it answered in text or called nothing. */
export type AffordancePickedV1 = { name: string; input: Record<string, unknown> } | null;

/** 4.3's runtime adapter. TanStack AI is behind it, its types kept inside the adapter. */
export interface CopilotRuntimeV1 {
	turn(
		input: {
			session: CopilotSessionRefV1;
			runId: string;
			provider: CopilotProviderV1;
			history: ReadonlyArray<ContextMessageV1>;
			text: string;
			attachments?: ReadonlyArray<AttachedContentV1>;
			tools: ReadonlyArray<ToolDescriptorV1>;
			/** Eligible specialists available for delegation in this turn's scope (9.5). */
			specialists?: ReadonlyArray<SpecialistDescriptorV1>;
			/** Active-scope deployer-installed pack skills (9.6, T42). */
			packSkills?: ReadonlyArray<PackSkillContextV1>;
			/** A profile's trusted preamble, the kernel's own text (phase 7's section 8: the `builder` profile's skills). */
			preamble?: string;
			/** Session-scoped 128-bit nonce shared with the trusted host for content framing (5.2, 9.5). */
			nonce?: string;
			/** Effective turn loop limits from the kernel's `copilot.turn` settings (4.4, 9.5). */
			limits?: {
				iterations?: number;
				outputTokens?: number;
				delegations?: number;
				seconds?: number;
			};
		},
		ports: { agent: AgentPortV1; model: ModelPortV1; signal: AbortSignal }
	): AsyncIterable<AgUiEventV1>;
	/** Direct specialist execution over dedicated child ports (for `copilot-delegate` and waiting continuations, 9.5). */
	delegate?(
		input: {
			session: CopilotSessionRefV1;
			runId: string;
			provider: CopilotProviderV1;
			nonce?: string;
			delegation: DirectDelegationRunV1;
		},
		ports: { agent: AgentPortV1; model: ModelPortV1; signal: AbortSignal }
	): AsyncIterable<AgUiEventV1>;
	/** Phase 7's `affordance-pick` (13.3): one provider request, nothing run. Throws when the request fails. */
	pick?(
		input: AffordancePickInputV1,
		ports: { model: ModelPortV1; signal: AbortSignal }
	): Promise<AffordancePickedV1>;
}

/** A `MessagePort`, as the DOM, a worker and Node give one. */
export interface PortLike {
	postMessage(message: unknown, transfer?: unknown[]): void;
	onmessage: ((event: { data: unknown; ports?: readonly PortLike[] }) => void) | null;
	close?(): void;
}

/** A session's three ports, the runtime's halves. */
export interface RuntimePortsV1 {
	agent: PortLike;
	model: PortLike;
	panel: PortLike;
}
