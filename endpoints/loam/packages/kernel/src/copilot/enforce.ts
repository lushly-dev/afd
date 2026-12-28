/**
 * @fileoverview Autonomy enforced (phase 5 specification, 6.1; D145): before every top-level call the copilot or any
 * other caller on the agent interface makes, phase 4's `resolveAutonomy` decides `act`, `ask` or `suggest`, and a
 * destructive command is at most `ask`. It runs after strict validation, line 0, the human, owner and person-session
 * checks and access (the scope middleware), and before phase 4's confirmations' gate, which holds the decline window
 * and raises the confirmation (6.1's order). `act` runs; `ask` leaves its decision on the call for that gate, which
 * asks whatever the command declares; `suggest` runs nothing, stores a suggestion record for a copilot session, and
 * answers `AUTONOMY_SUGGEST_ONLY`. Between the mode and the window, taint's lowering (5.3): a tainted session's call to
 * another mounted instance, to an app holding `http`, or to a mutation outside a `per-part` source is at most `ask`,
 * with `reason: 'taint'` and the sources, and a call nested in a copilot call (an app's, under a `calls` grant) is
 * lowered by the same rule, with the calling app as the caller (L2). A shell command that acts on a project meets that
 * project's rule beside its call's scope's, the strictest of them, and one whose project cannot be worked out is at most
 * `ask`. A trusted app's content is journaled with the call as any other is, and lowers nothing while the app is trusted
 * (#5633).
 *
 * In the `late-copilot` chunk; it imports types alone.
 */

import type { CommandContext, CommandMiddleware, CommandResult } from '@lushly-dev/afd-core';
import type { ConfirmationAskedV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { KernelFieldContext } from '../context-fields.js';
import { type LoamKernelErrorCode, PAGE_DECIDED } from '../errors.js';
import type { ScopeV1 } from '../scope/records.js';
import {
	type ChangeAskedV1,
	HOSTED_TAINT_SOURCES,
	isOutsideAgent,
	type OutsideAskV1,
	type SyncAskedV1,
} from '../trust-records.js';
import type { Health, HealthKeyV1 } from './health.js';
import type { CopilotTraceV1 } from './types.js';

/** The same keys as `late/confirmation-parts.ts`'s `ENFORCED` and `RAISED`, by `Symbol.for`: nothing of it imported. */
const ENFORCED = Symbol.for('dev.loam/enforced');
const RAISED = Symbol.for('dev.loam/raised');
/** `journal-order.ts`'s `RECORDED_AUTONOMY`: in a replay alone, the decision the entry journaled (#1936). */
const RECORDED_AUTONOMY = Symbol.for('dev.loam/recorded-autonomy');
/** `journal-order.ts`'s `RECORDED_TAINT`: in a replay alone, the taint sources the entry journaled (#2118). */
const RECORDED_TAINT = Symbol.for('dev.loam/recorded-taint');
const recordedTaint = (call: object): string[] | undefined => {
	const taint = (call as Record<symbol, unknown>)[RECORDED_TAINT];
	return Array.isArray(taint) ? taint : undefined;
};
/** Journaled with the call, as `autonomy` is. */
const noteTaint = (call: KernelFieldContext, sources: readonly string[]): void => {
	if (sources.length > 0) call.taint = [...sources];
};

/** The person's suggestion records (6.1), in the workspace store, each carrying `person`. */
export const SUGGESTION_TABLE = 'copilot-suggestion';
/** A suggestion expires after 10 minutes (6.1). */
export const SUGGESTION_TTL_MS = 600_000;
export const SUGGESTION_ID = /^sug_[0-9a-f]{16}$/;

export type AutonomyModeV1 = 'suggest' | 'ask' | 'act';

/** 6.1's suggestion record: what the copilot asked to run, as validated, which the person may run from the panel. */
export interface SuggestionV1 {
	id: string;
	workspace: string;
	person: string;
	session: string;
	turn: number;
	command: string;
	/** The validated input, as it will run. */
	input: unknown;
	scope: ScopeV1;
	reasons: Array<'policy' | 'taint' | 'unit'>;
	/** The sources a taint names (5.3); empty before step 4. */
	sources: string[];
	createdAt: number;
	expiresAt: number;
	/** When the person ran it: a suggestion runs once. */
	ranAt?: number;
	/** What a connected app would do for good, for the prompt to say (D271). */
	says?: string;
	/** Set when the suggestion came from an agent's `task-start` so running it dispatches `task-start` (Mail F8). */
	asTask?: true;
}

/** What the gate decided for one copilot call, which the agent port's half records on its turn (3.4). */
export interface DecisionV1 {
	mode: AutonomyModeV1;
	reason: 'policy' | 'taint' | 'unit';
	/** The suggestion record this call stored, for `suggest`. */
	suggestion?: string;
	/** The confirmation the confirmations' gate raised, or found pending on the key, for this very call. */
	notification?: string;
}

export interface EnforcementDeps {
	store: DataAdapter;
	workspace: string;
	/** Whether this kernel is a principal-gated hosted server (enforces `interface === 'mcp'`, phase 5, 10.1.5). */
	gated?: boolean;
	health: Health;
	/**
	 * 4.2's resolution for this call, for its person: the strictest of its scope's and each of `targets`', the projects it
	 * acts on (`null` for the workspace); undefined for a command it cannot place.
	 */
	resolve(
		name: string,
		context: CommandContext,
		targets?: ReadonlyArray<string | null>
	): Promise<{ mode: AutonomyModeV1; chain: ConfirmationAskedV1['chain'] } | undefined>;
	isMutation(name: string): boolean;
	isMounted(name: string): boolean;
	/**
	 * A command that declares itself destructive, or holds an approval (an AFD `approval` or a mounted tool's
	 * `approval: 'required'`): at most `ask` for an agent (6.1), named so in the chain. A preview's call is held by its
	 * draft too (phase 7's 5.5).
	 */
	heldBy(name: string, call?: CommandContext): 'destructive' | 'approval' | undefined;
	/** Whether a connected app's command sends something out (#5633, #6172). Absent: none does. */
	sends?(name: string): boolean;
	/**
	 * A refusal the command's own path would make before running, which no question may come before (6.1's order): a
	 * mounted instance that does not serve the call's project, or a shell command's resource checks (document of
	 * another scope, restricted/missing project, disabled/unlisted app, missing/restricted notice). Undefined for none.
	 */
	preflight(
		name: string,
		context: CommandContext
	): CommandResult<never> | undefined | Promise<CommandResult<never> | undefined>;
	/** Lazy shell resource preflight callback supplied by `late/` (#3577). */
	shellPreflight?(
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined>;
	/**
	 * The projects a shell command acts on beside its call's scope, `null` for the workspace, read after its preflight;
	 * undefined when one cannot be worked out. `late/` supplies it; absent, a call acts in its scope alone.
	 */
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
	/** Whether the journal records a call of `name`: approval health counts only what a replay sees (6.3). */
	journaled(name: string, context?: CommandContext): boolean;
	/**
	 * A ceiling of a command's own inputs (phase 7's 3.7: `app-preview` beyond the person's baseline), whether the session
	 * is tainted given: its id, which holds the call at most `ask`, or undefined.
	 */
	/**
	 * Phase 7's 13.2: whether an `automation:<id>` call may start, read after the session settled: its refusal when the
	 * executor sent no such call, for another person or past its lease. Absent, no automation call starts. `final`, the
	 * check just before the handler, marks the call started.
	 */
	automationAdmit?(
		actor: string,
		onBehalfOf: string | undefined,
		final?: boolean
	): CommandResult<never> | undefined;
	ceilingOf?(
		name: string,
		input: unknown,
		context: CommandContext,
		tainted: boolean
	): Promise<string | (SyncAskedV1 & Pick<ChangeAskedV1, 'suggests'>) | undefined>;
	/**
	 * Phase 7's 3.7: a builder session's own loop on its stored artifact, tainted by that artifact alone and with a draft
	 * granted nothing beyond `store`, `clock` and `random`, keeps its modes. True only then.
	 */
	loopExempt?(
		session: string,
		name: string,
		input: unknown,
		context: CommandContext,
		sources: readonly string[]
	): Promise<boolean>;
	/** A command that declares a `confirm_prompt`: the confirmations' gate asks for it in `act` too. */
	declares(name: string): boolean;
	/**
	 * Never asked or suggested (6.1): a human or owner command, which the chain refused before this; a person-session
	 * command; a write whose own handler hands the agent off; the confirmations' own reads; an internal command.
	 */
	exempt(name: string, input: unknown): boolean;
	/**
	 * `HUMAN_COMMANDS` and `OWNER_COMMANDS` (phase 5's 10.2.4, A6): on a principal-gated server, refused for every agent
	 * actor on every interface and depth before anything else, since the browser's session chain is not there to.
	 */
	refusesAgent?(name: string): boolean;
	/**
	 * The refusal a call's own handler makes an agent, which only a read can tell (a notice that is a pending
	 * confirmation), made here, so nothing changes between this and the handler (re-check 2, B3). Undefined for none.
	 */
	handOff(
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined>;
	/** The command's instance, or undefined for the shell's. */
	instanceOf(name: string): string | undefined;
	/** The sources a copilot session is tainted from (5.3), empty for none. */
	taintOf(session: string): Promise<string[]>;
	/** Whether a source is an app trusted now, whose content lowers no call (#5633). Absent: none is. */
	trusts?(source: string): boolean;
	/** Why an outside agent's call of a mounted command is asked for whatever the rows say, by its app's trust (#5633). */
	asksOutside?(name: string): OutsideAskV1 | undefined;
	/** A mounted command's entry `labels` (5.1), undefined for any other. */
	labelsOf(name: string): 'whole' | 'per-part' | undefined;
	/** A native or view app's command whose app holds the `http` grant, served (5.3). */
	holdsHttp(name: string): boolean;
	/** Whether an instance, a native or view app, holds the `http` grant, served (phase 5's 9.3: `shell-open`'s route). */
	instanceHoldsHttp?(instance: string): boolean;
	personOf(context: CommandContext): string | undefined;
	now(context: CommandContext): number;
	/** Recorded for a copilot call, by its trace, before its result returns to the port. */
	decided(trace: CopilotTraceV1, decision: DecisionV1): void;
	/** A confirmation a call nested in a copilot call raised, by the trace, so its turn waits for it (3.5). */
	nestedRaised(trace: CopilotTraceV1, notification: string): void;
	/** Whether the call's actor may enter the call's scope (`decideAccess`): nothing is asked or suggested otherwise. */
	enterable(context: CommandContext): boolean;
	/** Lets go of what the call has read so far: its entry waits for no write, and none for it (`journal-order.ts`). */
	letGo(context: CommandContext): void;
	/**
	 * Whether this hosted browser defers confirmation/execution to `POST <base>api/copilot/call` (phase 5, 10.2.5):
	 * `suggest` is still recorded locally; `ask` and `act` skip the local `confirmations.gate` so only one `sntf_*`
	 * confirmation is raised on the server, and `call[RAISED]` is read back into `decision.notification`.
	 */
	deferredToServer?(name: string, input: unknown, context: CommandContext): boolean;
	/** The unit a submit runs for (7.3): its source, which taints the submit. Absent, or undefined: no unit's submit. */
	unitOf?(trace: CopilotTraceV1): { source: string } | undefined;
	/** Phase 2's `PROJECT_NOT_FOUND`, byte-identical for a project that is missing and one the caller may not enter. */
	projectNotFound(): CommandResult<never>;
	kernelFailure(
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		extra?: { details?: Record<string, unknown>; retryable?: boolean }
	): CommandResult<never>;
}

/**
 * The default when a command cannot be placed (4.2 step 3, D156): never looser than it, a `per-part` instance's reads
 * acting as 6.1 says.
 */
const defaultMode = (mutation: boolean, mounted: boolean, vouched: boolean): AutonomyModeV1 =>
	mutation || (mounted && !vouched) ? 'ask' : 'act';

const RANK: readonly AutonomyModeV1[] = ['suggest', 'ask', 'act'];
const lower = (a: AutonomyModeV1, b: AutonomyModeV1): AutonomyModeV1 =>
	RANK.indexOf(a) <= RANK.indexOf(b) ? a : b;

/**
 * A unit's submit's mode (7.3): `act` in place of the default (D156's `ask` for a mutation), since it only stores
 * composed text at the server that asked for it, which the person reviews at the set's send. Every row a person or an
 * owner set still applies, a command's, an instance's or a general one, as do every ceiling and the person's cap; only
 * the default, as the mode or as a project row's bound, is replaced. A trusted app's label binds too (#5633), or its
 * server could send something out unasked by handing out a unit.
 */
export function unitMode(
	resolved: { chain: ConfirmationAskedV1['chain'] } | undefined
): AutonomyModeV1 {
	const [first, ...rest] = resolved?.chain ?? [];
	let mode: AutonomyModeV1 = first && first.id !== 'default' ? first.mode : 'act';
	for (const item of rest) if (item.id !== 'default') mode = lower(mode, item.mode);
	return mode;
}

export interface Enforcement {
	gate: CommandMiddleware;
	/** The person's own suggestion, live: not run, not expired, of this workspace. */
	suggestion(id: string, person: string, now: number): Promise<SuggestionV1 | undefined>;
	/** Mark a suggestion run, once, and count it (6.3's `ranSuggestion`). False when it was already run. */
	ran(record: SuggestionV1, now: number, person: string): Promise<boolean>;
	/** The health key of a call, for counting outside the gate. */
	keyOf(
		person: string,
		name: string,
		scope: ScopeV1 | undefined,
		reason: DecisionV1['reason'],
		at: number
	): HealthKeyV1;
}

type LateHook =
	| 'asksOutside'
	| 'shellPreflight'
	| 'shellTargets'
	| 'ceilingOf'
	| 'automationAdmit'
	| 'taskPreflight';

/** The gate's hooks from `late/` that a deployment may lack: each passed only when given, and with no word on trust none has it. */
export function gateHooksOf(
	deps: Pick<EnforcementDeps, LateHook | 'trusts'> & {
		mountOf?(name: string): { sends?: true } | undefined;
	}
): Pick<EnforcementDeps, LateHook | 'trusts' | 'sends'> {
	return {
		trusts: (source) => deps.trusts?.(source) === true,
		asksOutside: deps.asksOutside ?? ((name) => deps.mountOf?.(name) && 'outside'),
		sends: (name) => deps.mountOf?.(name)?.sends === true,
		...(deps.shellPreflight ? { shellPreflight: deps.shellPreflight } : {}),
		...(deps.shellTargets ? { shellTargets: deps.shellTargets } : {}),
		...(deps.ceilingOf ? { ceilingOf: deps.ceilingOf } : {}),
		...(deps.automationAdmit ? { automationAdmit: deps.automationAdmit } : {}),
		...(deps.taskPreflight ? { taskPreflight: deps.taskPreflight } : {}),
	};
}

/** What a confirmation keeps of the copilot call that raised it: its session, its turn's or delegation's group, and trace. */
const tracedAs = (trace: CopilotTraceV1 | undefined) =>
	trace && {
		session: trace.session,
		group: `${trace.session}/${trace.turn}${trace.delegation ? `/${trace.delegation}` : ''}`,
		trace: { ...trace },
	};

export function createEnforcement(deps: EnforcementDeps): Enforcement {
	const { store, health, shellPreflight } = deps;
	/** The sources that lower a call: each but a trusted app, read now, so an app no longer trusted counts again. */
	const counted = (sources: readonly string[]): string[] =>
		sources.filter((source) => deps.trusts?.(source) !== true);
	/**
	 * Whether `sources` lower a call. A hosted page names at most 16 of its session's, so on the server a full list may
	 * have left out one that counts, and lowers whatever it names.
	 */
	const lowering = (sources: readonly string[]): boolean =>
		counted(sources).length > 0 || (deps.gated === true && sources.length >= HOSTED_TAINT_SOURCES);

	const keyOf: Enforcement['keyOf'] = (person, name, scope, reason, at) => ({
		person,
		project: scope?.project,
		instance: deps.instanceOf(name) ?? 'shell',
		command: name,
		reason,
		at,
	});

	const newId = (context: CommandContext): string => {
		const hex = () =>
			Math.floor((context.random?.next() ?? Math.random()) * 0x100000000)
				.toString(16)
				.padStart(8, '0');
		return `sug_${hex()}${hex()}`;
	};

	/** A person's suggestions past a day go when they get a new one (the review's N2): none keeps the store growing. */
	async function sweep(person: string, now: number): Promise<void> {
		const listed = await store.list<SuggestionV1>(SUGGESTION_TABLE, { person } as never);
		for (const row of listed.data)
			if (row.person === person && row.expiresAt + 86_400_000 < now)
				await store.remove(SUGGESTION_TABLE, row.id);
	}

	/**
	 * 5.3's rule: whether a tainted session's call of `name` is lowered to at most `ask`. `sources` are those that count:
	 * a trusted app the session also read does not vouch for a call another app's content could be asking for (#5633).
	 */
	function lowers(name: string, input: unknown, sources: readonly string[]): boolean {
		// `shell-open` (9.3, T16, T31, T32): navigation, lowered only where it could carry the session's text out, a
		// mounted view of an instance outside the taint, or a route into an app that holds `http`.
		if (name === 'shell-open') {
			const target = (input as { target?: { kind?: unknown; instance?: unknown; route?: unknown } })
				?.target;
			if (target?.kind === 'mounted-ui') return !sources.includes(String(target.instance));
			return (
				target?.kind === 'app' &&
				typeof target.route === 'string' &&
				target.route.length > 0 &&
				deps.instanceHoldsHttp?.(String(target.instance)) === true
			);
		}
		const instance = deps.instanceOf(name);
		const mounted = deps.isMounted(name);
		// Another mounted instance, reads included: a mounted server may be remote, so an input can carry content out.
		if (mounted && (instance === undefined || !sources.includes(instance))) return true;
		// A `whole` source's own commands: its mutation reports are display only (phase 1's 7.4), so none of its calls can
		// be told a read, and each asks (the review's B5).
		if (mounted && deps.labelsOf(name) !== 'per-part') return true;
		// An app that holds `http`, reads included, for the same reason.
		if (!mounted && instance !== undefined && deps.holdsHttp(name)) return true;
		// A mutation anywhere, except in a taint source whose entry vouches for its labels (`per-part`).
		return (
			deps.isMutation(name) &&
			!(
				mounted &&
				instance !== undefined &&
				sources.includes(instance) &&
				deps.labelsOf(name) === 'per-part'
			)
		);
	}

	const runPreflight = async (
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined> =>
		(await deps.preflight(name, context)) ??
		(deps.instanceOf(name) === undefined ? shellPreflight?.(name, input, context) : undefined);

	/**
	 * Why an outside agent's call is asked for whatever the rows say. What that agent has read marks no session, since its
	 * model is not Loam's (phase 6's 10.8), so a mounted app that is not trusted with the command is asked for as 5.3 asks a
	 * session that has read it (#5633).
	 */
	const outsideAsks = (call: CommandContext, name: string): OutsideAskV1 | undefined =>
		isOutsideAgent(call.actor) ? deps.asksOutside?.(name) : undefined;

	/**
	 * A call an app makes while running a command the copilot called (L2, 5.3): it carries the trace, and taint lowers it
	 * by the same rule, with the calling app as the caller, so the confirmations' gate asks the person, saying why.
	 * Untainted, it runs as the app's call. A run a person confirmed runs as confirmed. One an outside agent called carries
	 * no trace, and is asked for as that agent's own call of an app that is not trusted is (phase 6's 10.8).
	 */
	async function nestedGate(
		name: string,
		input: unknown,
		call: CommandContext & KernelFieldContext & { confirmation?: string },
		trace: CopilotTraceV1 | undefined,
		next: () => Promise<CommandResult>
	): Promise<CommandResult> {
		delete call.taint;
		if (call.confirmation !== undefined) return next();
		if (deps.exempt(name, input) || !deps.journaled(name, call)) return next();
		let targetName = name;
		let targetInput = input;
		let taskTarget: { command: string; input: unknown } | undefined;
		if (name === 'task-start' && deps.taskPreflight) {
			const pre = await deps.taskPreflight(input, call);
			if (!pre.ok) return pre.result;
			targetName = pre.command;
			targetInput = pre.input;
			taskTarget = { command: pre.command, input: pre.input };
		}
		const sources = recordedTaint(call) ?? (trace ? await deps.taintOf(trace.session) : []);
		noteTaint(call, sources);
		const named = counted(sources);
		const tainted = named.length > 0 && lowers(targetName, targetInput, named);
		// A destructive or approval-held command is at most `ask` on a copilot's behalf, nested too (6.1, the review's B6).
		// So is a connected app's that sends something out, unless a person's rule names that very command (#5633, #6172).
		const held =
			deps.heldBy(targetName, call) ??
			(deps.sends?.(targetName) === true && (await deps.resolve(targetName, call))?.mode !== 'act'
				? 'sends'
				: outsideAsks(call, targetName));
		if (!tainted && held === undefined) return next();
		if (!deps.enterable(call)) return deps.projectNotFound();
		if (!taskTarget) {
			const before = await runPreflight(name, input, call);
			if (before) return before;
		}
		const asked: ConfirmationAskedV1 = {
			mode: 'ask',
			reason: tainted ? 'taint' : 'policy',
			sources: tainted ? named : [],
			chain: [
				...(held ? [{ id: held, mode: 'ask' as const, as: 'ceiling' as const }] : []),
				...(tainted ? [{ id: 'taint', mode: 'ask' as const, as: 'ceiling' as const }] : []),
			],
		};
		(call as unknown as Record<symbol, unknown>)[ENFORCED] = {
			ask: true,
			asked,
			...tracedAs(trace),
			...(taskTarget ? { taskTarget } : {}),
		};
		const result = await next();
		// The turn waits for it as for its own (3.5, the review's B8): only an id phase 4's gate issued for this very call.
		const raised = (call as unknown as Record<symbol, unknown>)[RAISED];
		if (trace && typeof raised === 'string') deps.nestedRaised(trace, raised);
		return result;
	}

	const gate: CommandMiddleware = async (name, input, context, next) => {
		const call = context as CommandContext &
			KernelFieldContext & {
				trace?: CopilotTraceV1;
				confirmation?: string;
			};
		// A6 on the server: no agent, the hosted copilot or a connected agent, runs a person's or an owner's command, on
		// any interface or depth, whatever route reached the kernel (10.2.4's defence in depth).
		if (deps.gated && call.actor?.kind === 'agent' && deps.refusesAgent?.(name) === true)
			return deps.kernelFailure(
				'HUMAN_REQUIRED',
				`'${name}' changes or lists what only the person may, so an agent cannot run it`,
				'A person must do this in the shell'
			);
		// A call nested in a copilot call, or an app's carrying its trace (L2): 5.3's rule alone.
		if (call.trace !== undefined && (call.parent !== undefined || call.caller !== undefined))
			return nestedGate(name, input, call, call.trace, next);
		// The agent interface's and hosted MCP's top-level calls (phase 5, 6.1 and 10.1.5): a nested call runs inside
		// the call this let through, and an app's port is an app's, not an agent's.
		// The decision is this gate's alone to journal (#1936): never a caller's, nor one an outer call left.
		delete call.autonomy;
		delete call.taint;
		const nested = call.parent !== undefined || call.caller !== undefined;
		if (nested && isOutsideAgent(call.actor)) return nestedGate(name, input, call, undefined, next);
		if ((call.interface !== 'agent' && !(deps.gated && call.interface === 'mcp')) || nested)
			return next();
		// The shell's run of a call a person confirmed: the confirmations' gate checks its id against the act that holds it.
		if (call.confirmation !== undefined) {
			// Phase 7's 13.2: an agent's automation outlives its session, so its record keeps the session's taint,
			// journaled with the call as a decided call's is, and read back from its entry in a replay.
			if (name === 'automation-create' && call.trace !== undefined) {
				const sources = recordedTaint(call) ?? (await deps.taintOf(call.trace.session));
				noteTaint(call, sources);
			}
			return next();
		}
		// A person's session is theirs (6.1: one needing PERSON_SESSION is never asked): signing in or out is refused.
		// afd-auth keeps `auth-sign-in` off the agent surface, so the registry refuses it before this; kept as a second
		// guard should a host expose it.
		if (name === 'auth-sign-in' || name === 'auth-sign-out') {
			return deps.kernelFailure(
				'HUMAN_REQUIRED',
				`'${name}' changes who is signed in, which only the person does`,
				'A person must do this in the shell'
			);
		}
		// What the journal leaves out (a search, the scope, a list) is a read no replay could ask again: never asked.
		if (!deps.journaled(name, call)) return next();
		const trace = call.trace;
		// The hosted copilot on the server (10.2.4): no trace here, its session and the main frame's taint the call's own
		// fields, which the host set from a validated request, and only for the reserved `copilot` actor.
		const hosted =
			deps.gated &&
			trace === undefined &&
			call.interface === 'agent' &&
			call.actor?.kind === 'agent' &&
			call.actor.id === 'copilot'
				? {
						session: (call as { copilotSession?: string }).copilotSession,
						sources:
							(call as { copilotTaint?: { sources?: string[] } }).copilotTaint?.sources ?? [],
					}
				: undefined;
		// A toast is the one overlay an agent opens, and it and a notice are exempt only while their session is untainted
		// (5.3, #4180, D200): each carries words to the person. The handlers of the other overlays refuse every agent, so no
		// question comes before that refusal.
		const toast = name === 'toast-show' || name === 'notification-push';
		if (deps.exempt(name, input)) {
			if (!toast) return next();
			const from =
				recordedTaint(call) ??
				(trace !== undefined ? await deps.taintOf(trace.session) : (hosted?.sources ?? []));
			if (!lowering(from)) return next();
		}
		const handedOff = await deps.handOff(name, input, context);
		if (handedOff) return handedOff;
		const deferred = deps.deferredToServer?.(name, input, context) === true;
		// A replay takes the decision its entry journaled, as the call was decided live (#1936), and the session's taint
		// with it (#2118): an entry that journaled none read none. A decision is journaled only once the checks below it
		// passed, so what they refuse now is not taken: a write journaled in between may have changed what they check
		// (#5769). They run all the same, for the readings of the clock some of them take.
		const recorded = (call as unknown as Record<symbol, unknown>)[RECORDED_AUTONOMY];
		const replayed = recorded === 'act' || recorded === 'ask' || recorded === 'suggest';
		let targetName = name;
		let targetInput = input;
		let taskTarget: { command: string; input: unknown } | undefined;
		if (name === 'task-start' && deps.taskPreflight) {
			const pre = await deps.taskPreflight(input, context);
			if (!pre.ok && !replayed) return pre.result;
			const asked = input as { command: string; input?: unknown };
			taskTarget = pre.ok
				? { command: pre.command, input: pre.input }
				: { command: asked.command, input: asked.input ?? {} };
			targetName = taskTarget.command;
			targetInput = taskTarget.input;
		} else if (!deferred) {
			const before = await runPreflight(name, input, context);
			if (before && !replayed) return before;
		}
		// No row governs a toast or a notice, tainted or not: taint's ask is its only bound.
		// An app's command runs in its call's scope; a shell command may act on another project, whose rule it meets too.
		const targets =
			toast || !deps.shellTargets || deps.instanceOf(targetName) !== undefined
				? []
				: await deps.shellTargets(targetName, targetInput, context).catch(() => undefined);
		const resolved = toast ? undefined : await deps.resolve(targetName, context, targets);
		const unit = trace !== undefined ? deps.unitOf?.(trace) : undefined;
		let mode: AutonomyModeV1 = unit
			? unitMode(resolved)
			: (resolved?.mode ??
				// `shell-open` is navigation, no data's: `act` unless a row says otherwise (9.3).
				(targetName === 'shell-open' || toast
					? 'act'
					: defaultMode(
							deps.isMutation(targetName),
							deps.isMounted(targetName),
							deps.labelsOf(targetName) === 'per-part' && !deps.sends?.(targetName)
						)));
		const chain: ConfirmationAskedV1['chain'] = resolved
			? structuredClone(resolved.chain)
			: [{ id: 'default', mode, as: 'mode' }];
		/** The call is at most `ask`, for the reason `id` names, whatever the rows say. */
		const atMostAsk = (id: string) => {
			chain.push({ id, mode: 'ask', as: 'ceiling' });
			if (mode === 'act') mode = 'ask';
		};
		// Destructive and approval-held commands are at most `ask` for an agent, under any row (6.1).
		const held = deps.heldBy(targetName, call);
		if (held) atMostAsk(held);
		const outsider = outsideAsks(call, targetName);
		if (outsider) atMostAsk(outsider);
		if (!targets) atMostAsk('target');
		// Taint (5.3): a tainted session's call outside what its sources vouch for is at most `ask`, whatever the rows say.
		let reason: DecisionV1['reason'] = unit ? 'unit' : 'policy';
		let sources: string[] = [];
		const journaled = recordedTaint(call) ?? [];
		if (trace !== undefined) {
			const session = replayed ? journaled : await deps.taintOf(trace.session);
			noteTaint(call, session);
			// A unit's submit is treated as tainted by the unit's source (7.3).
			const tainted = [...new Set([...session, ...(unit ? [unit.source] : [])])];
			const named = counted(tainted);
			if (
				named.length > 0 &&
				// A unit's own source vouches for its submit, trusted or not.
				lowers(targetName, targetInput, unit ? [...named, unit.source] : named) &&
				// 3.7's one exemption, as 5.3 lets a `per-part` source keep its own mutations.
				!(
					unit === undefined &&
					(await deps.loopExempt?.(trace.session, targetName, targetInput, context, named))
				)
			) {
				sources = named;
				atMostAsk('taint');
				// No setting removes a taint's ask, so it is counted apart from the policy's (6.3).
				if (mode === 'ask') reason = 'taint';
			}
		}
		// The server trusts the main frame's taint only to narrow (D142, D144): `act` becomes `ask`, never the reverse. A
		// replay reads the taint its entry journaled, as the trace's does (#2118), so a confirmation it rebuilds is the same.
		const hostedSources = hosted ? (replayed ? journaled : hosted.sources) : [];
		if (hosted && hostedSources.length > 0) {
			noteTaint(call, hostedSources);
			const named = counted(hostedSources);
			if (lowering(hostedSources) && lowers(targetName, targetInput, named)) {
				sources = named.length > 0 ? named : hostedSources;
				atMostAsk('taint');
				if (mode === 'ask') reason = 'taint';
			}
		}
		const bound = await deps.ceilingOf?.(
			targetName,
			targetInput,
			context,
			lowering(call.taint ?? [])
		);
		const { apps, outside, suggests } = Object(bound) as Partial<
			SyncAskedV1 & Pick<ChangeAskedV1, 'suggests'>
		>;
		// One of an app itself is asked as a call to it is, by {@link outsideAsks}.
		const ceiling = apps ? isOutsideAgent(call.actor) && outside : (bound as string | undefined);
		if (ceiling) {
			atMostAsk(ceiling);
			// An agent's automation is asked, never suggested (phase 7's 13.4): a person who ran a suggestion would make
			// the record theirs, without the session's taint.
			if (ceiling === 'automation' && mode === 'suggest') mode = 'ask';
		}
		if (replayed) mode = recorded;
		// An automation's call (phase 7's 13.2) is the executor's own, for the run's owner and within its lease; a replay
		// keeps the journal's.
		const executor = call.actor?.id?.startsWith('automation:');
		const automation = !replayed && executor;
		const admit = (final?: boolean) =>
			deps.automationAdmit
				? deps.automationAdmit(call.actor?.id as string, call.actor?.onBehalfOf, final)
				: deps.kernelFailure('SESSION_CHANGED', 'No automation runs here', 'Reload Loam', {
						details: { [PAGE_DECIDED]: true },
					});
		if (automation) {
			const refused = admit();
			if (refused) return refused;
		}
		// It runs only at `act`: no one watches a run, so nothing is asked or suggested.
		if (mode !== 'act' && executor) {
			call.autonomy = mode;
			return deps.kernelFailure(
				'AUTOMATION_NOT_ACT',
				`The owner's autonomy for '${targetName}' is ${mode === 'ask' ? 'Ask' : 'Suggest'}, so an automation does not run it`,
				`Set '${targetName}' to Act in the autonomy settings, or delete the automation`,
				{ details: { mode } }
			);
		}
		// A unit's text never goes into a confirmation or a suggestion record (7.3): a submit that would ask or suggest is
		// refused, and nothing is stored or counted.
		// A command that declares a `confirm_prompt` would be asked by phase 4's gate in `act` too: refused alike.
		if (unit && (mode !== 'act' || deps.declares(targetName))) {
			if (trace !== undefined) deps.decided(trace, { mode, reason });
			return deps.kernelFailure(
				'UNIT_INVALID',
				mode === 'act'
					? `'${targetName}' asks the person first, so a unit's text is not sent to it`
					: `The person's autonomy for '${targetName}' is ${mode === 'ask' ? 'Ask' : 'Suggest'}${reason === 'taint' ? ', under taint,' : ''} so a unit's text is not sent to it`,
				"None: the server's unit is malformed or not allowed; it is reported to the person"
			);
		}
		// No confirmation or suggestion for a project the caller may not enter (6.1's order): a shell command that ignores
		// its scope would otherwise put the project's name in a header, and the person in front of a call that fails.
		if (mode !== 'act' && !replayed && !deps.enterable(context)) return deps.projectNotFound();
		// A hosted browser handles `suggest` locally without calling the server, so run preflight before storing a suggestion.
		if (deferred && mode === 'suggest' && !taskTarget) {
			const before = await runPreflight(name, input, context);
			if (before && !replayed) return before;
		}
		const decision: DecisionV1 = { mode, reason };
		// Journaled with the call (#1936): a replay that answers it from its record runs this gate again all the same.
		call.autonomy = mode;
		if (trace !== undefined) deps.decided(trace, decision);
		const person = deps.personOf(context);
		const at = deps.now(context);
		const scope = call.scope as ScopeV1 | undefined;
		const count = async (field: 'acted' | 'suggested') => {
			if (person !== undefined)
				await health.bump(keyOf(person, targetName, scope, reason, at), field);
		};
		if (mode === 'suggest') {
			let id: string | undefined;
			if (trace !== undefined && person !== undefined) {
				id = newId(context);
				const record: SuggestionV1 = {
					id,
					workspace: deps.workspace,
					person,
					session: trace.session,
					turn: trace.turn,
					command: targetName,
					input: structuredClone(targetInput ?? {}),
					...suggests,
					scope: scope ?? { workspace: deps.workspace },
					reasons: sources.length > 0 ? ['policy', 'taint'] : ['policy'],
					sources: [...sources],
					createdAt: at,
					expiresAt: at + SUGGESTION_TTL_MS,
					...(taskTarget ? { asTask: true as const } : {}),
				};
				await store.create(SUGGESTION_TABLE, record);
				decision.suggestion = id;
				await sweep(person, at);
			}
			await count('suggested');
			return deps.kernelFailure(
				'AUTONOMY_SUGGEST_ONLY',
				`The person's autonomy setting for '${targetName}' is Suggest, so nothing ran`,
				id !== undefined
					? 'The person can run the suggested command from the panel'
					: `The person can run '${targetName}' themselves from the palette`,
				// With what a connected app would do for good, which a replay offers again by it (D271).
				{
					details: {
						command: targetName,
						...suggests,
						...(id !== undefined ? { suggestion: id } : {}),
					},
				}
			);
		}
		if (!deferred) {
			const asked: ConfirmationAskedV1 = {
				mode: 'ask',
				reason,
				sources: [...sources],
				chain,
				...(targets?.length === 0 ? {} : { targets: [...(targets ?? [])] }),
				...(apps && { apps }),
			};
			(call as unknown as Record<symbol, unknown>)[ENFORCED] = {
				ask: mode === 'ask',
				asked,
				...(hosted?.session !== undefined ? { session: hosted.session } : {}),
				...tracedAs(trace),
				...(taskTarget ? { taskTarget } : {}),
			};
			if (mode === 'act' && deps.isMutation(targetName) && !deps.declares(targetName))
				await count('acted');
		}
		// Checked again after the gate's own writes, so no handler starts past the run's deadline (13.2).
		if (automation) {
			const refused = admit(true);
			if (refused) return refused;
		}
		// What was read to decide it gives its entry no place (#5769): the decision is journaled, and the handler marks
		// what it reads, so no write waits while it does. A question keeps its place, since a replay asks it again.
		if (mode === 'act' && !deps.declares(targetName)) deps.letGo(context);
		const result = await next();
		const raised = (call as unknown as Record<symbol, unknown>)[RAISED];
		if (typeof raised === 'string') decision.notification = raised;
		if (
			deferred &&
			mode === 'act' &&
			deps.isMutation(targetName) &&
			!deps.declares(targetName) &&
			raised === undefined &&
			result.success
		) {
			await count('acted');
		}
		return result;
	};

	return {
		gate,
		keyOf,
		async suggestion(id, person, now) {
			if (!SUGGESTION_ID.test(id)) return undefined;
			const row = await store.get<SuggestionV1>(SUGGESTION_TABLE, id);
			if (
				!row ||
				row.person !== person ||
				row.workspace !== deps.workspace ||
				row.ranAt !== undefined ||
				now >= row.expiresAt
			)
				return undefined;
			return structuredClone(row);
		},
		async ran(record, now, person) {
			const row = await store.get<SuggestionV1>(SUGGESTION_TABLE, record.id);
			// Checked again as it is spent (the review's B9): its person, its workspace, never run, and still live.
			if (
				!row ||
				row.ranAt !== undefined ||
				row.person !== person ||
				row.workspace !== deps.workspace ||
				now >= row.expiresAt
			)
				return false;
			await store.update(SUGGESTION_TABLE, record.id, { ranAt: now } as never);
			await health.bump(
				keyOf(record.person, record.command, record.scope, 'policy', record.createdAt),
				'ranSuggestion'
			);
			return true;
		},
	};
}
