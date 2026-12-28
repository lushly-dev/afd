/**
 * @fileoverview What phase 4's confirmations (its 7.2) take from `late` and first paint (`confirmations.ts`), apart so
 * that module stays within its size: every dependency is a type or a function here, so it imports types alone (13).
 */

import type { CommandContext, CommandMiddleware, CommandResult } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { NotificationV1, PromptSchemaV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { Opener } from '../overlays/commands.js';
import type { OverlayStore } from '../overlays/store.js';
import type { AccessActorV1 } from '../scope/access.js';
import type { ScopeV1 } from '../scope/records.js';
import type { ContextField } from '../types.js';
import type {
	AskedFor,
	AskedPreviewV1,
	EnforcedV1,
	ReshowV1,
	StoredConfirmation,
} from './confirmation-parts.js';
import type { SettingsKit } from './settings.js';

/** A part of the shell's commands, loaded when first needed (made by `late/on-demand.ts`). */
export interface OnDemand<T> {
	/** What the part made, once it is here: the same for every call. */
	readonly made: T | undefined;
	/** Whether calls are waiting for it. */
	readonly loading: boolean;
	/** Start loading it. A load that fails, or takes too long, is started again when next asked for. */
	begin(): void;
	/**
	 * Wait for it to load, to fail or to take too long: `made` says which. Whoever waited is asked here, as they go on,
	 * whether they are still wanted, and answered a refusal where not: the workspace closed, the call was stopped, or
	 * somebody else is here. `opens`, said by every caller: whether it shows something where the person is, so not once
	 * they went to another project. An approval or a suggestion that ran out is refused as it is claimed.
	 */
	wait(context: CommandContext, opens: boolean): Promise<CommandResult<never> | undefined>;
}

export interface ConfirmationDeps {
	store: DataAdapter;
	workspace(): string;
	/** Whether the deployment's identity is `provider`: then a call with no person has no inbox. */
	provider: boolean;
	overlays: OverlayStore;
	/** Step 3's path of a call (6.1): the shell's for a person's gesture, an app's port, the agent interface, or none. */
	openerOf(context: CommandContext): Opener;
	/** Whether an app is active, or owns the active tab (6.1). */
	isActive(instance: string): Promise<boolean>;
	/** A command's `confirm_prompt`, or undefined for one that declares none. */
	askedFor(command: string): AskedFor | undefined;
	/** Phase 5's `ask` of a command that declares none (its 6.1): the shell's own words. Absent: none is asked. */
	genericAsked?(command: string, enforced: EnforcedV1): AskedFor | undefined;
	/** Live check whether `command` is destructive or approval-held (phase 5's 9.5, T40). */
	heldBy?(command: string): 'destructive' | 'approval' | undefined;
	/**
	 * Told, on the call's path, when a confirmation an agent raised is raised or ends (phase 5's 6.3 and 3.5): approval
	 * health counts it, and the copilot's waiting turn hears it.
	 */
	observe?(
		event: 'asked' | 'confirmed' | 'declined' | 'withdrawn',
		row: StoredConfirmation,
		replacedBy?: StoredConfirmation
	): void | Promise<void>;
	/**
	 * A command the palette lists now (7.1): its definition, whose schema checks the input, and its input's JSON Schema,
	 * whose plain fields the prompt asks for; undefined for one it does not list here.
	 */
	paletteCommand(
		command: string
	): { definition: AnyZodCommandDefinition; json: unknown } | undefined;
	/** Why `input` does not fit the command's own schema, or undefined when it does. */
	inputFault(command: AnyZodCommandDefinition, input: unknown): string | undefined;
	/** Whether the journal records a call of `command`: one it does not leaves no entry for a replay to run (11). */
	journaled(
		command: string,
		context?: {
			readonly interface?: unknown;
			readonly actor?: { readonly kind?: unknown };
			readonly caller?: unknown;
		}
	): boolean;
	/** `decideAccess` on a scope: whether the actor may enter it now, line 0 included. The entry of `call` keeps it (#5933). */
	allows(actor: AccessActorV1, scope: ScopeV1, call?: CommandContext): boolean;
	/**
	 * Whether the calling app may be told of a confirmation it raised at `scope`: one made in the builder hears of its
	 * call's scope alone (D266). Absent: it may.
	 */
	mayHear?(context: CommandContext, scope: ScopeV1): boolean;
	/**
	 * The re-check on confirm (7.2) past access: why the command's app, or the calling app, can no longer run it here, or
	 * undefined when both still can: enabled for the project, loaded, and the caller's grants.
	 */
	served(
		command: string,
		caller: string | undefined,
		scope: ScopeV1,
		input?: unknown,
		/** The call that asks, whose entry keeps that the app was on (#5933). */
		call?: CommandContext
	): string | undefined;
	/** An app's owner line title (6.6), never one that says "Loam". */
	appTitle(instance: string): string;
	/** A project's name, for the header. */
	projectName(project: string): string | undefined;
	/** The signed-in person's name, never an email; null for none. */
	personLabel(context?: CommandContext): string | null;
	/** The kernel's `execute`, past the queue: a top-level call journaled as its own (7.2's run, 7.1's). */
	runNow(
		iface: 'palette' | 'agent' | 'apps' | 'mcp',
		name: string,
		input: unknown,
		fields: Record<string | symbol, unknown>
	): Promise<CommandResult>;
	/** Prefix for inbox confirmation ids (`ntf` in browsers, `sntf` on principal-gated servers; phase 5, 10.1.5). */
	idPrefix?: 'ntf' | 'sntf';
	/** Whether this kernel is a principal-gated hosted server (phase 5, 10.1.5). */
	gated?: boolean;
	/** Whether `name` is a mutation command (for server confirmation live `loam:write` standing check). */
	isMutation?(name: string): boolean;
	/**
	 * Inactive-caller confirmation prompt for shell document mutations on `apps` (#882), and phase 7's grant review of a
	 * person's `app-install`, built from the version its checks verified (its 10.7).
	 */
	appAsk?(
		name: string,
		context: CommandContext,
		input?: unknown
	):
		| Promise<{ title: string; prompt: string; danger: boolean; instance: string } | undefined>
		| undefined;
	/** Server-only hook for confirmed MCP calls: verifies live standing and mints/retires a fresh principal. */
	runConfirmed?: import('../kernel.js').RunConfirmedHook;
	/** Boot's own: `prompt-settle`, journaled before the answer it waits for. */
	runBoot(name: string, input: unknown): Promise<CommandResult>;
	replaying(): boolean;
	/**
	 * Whether an input is over `loam.limits.inputBytes` now, or has no JSON form (phase 4's section 11): an app's raised
	 * call, measured by its port then, is measured again before its confirmed run, as the limit may have fallen since.
	 */
	inputOver(input: unknown): boolean;
	/**
	 * The person signed in now, as `personKey` keys them (`local` outside `provider` mode, signed out): a confirmed run
	 * runs only for the person it was asked of (step 6's fifth round, 2). On a principal-gated server, reads `context.actor`.
	 */
	personNow(context?: CommandContext): string | undefined;
	/** Whether `project` is archived for `call`, which refuses a mutation (line 6; step 6's second round, 4). */
	archived(project: string | undefined, call: CommandContext): boolean;
	/** Release the queue a queued call holds, as it starts waiting on a person (7.2; step 6's second round, 3). */
	releaseQueue(context: CommandContext): void;
	/**
	 * The document chain a chained call holds (the scope middleware's): given up while it waits on a person, and taken
	 * back, its resource checks repeated, before it runs (step 6's third round, A). Undefined for a call it chains to none.
	 */
	chainOf(context: CommandContext):
		| {
				release(): void;
				again(run: () => Promise<CommandResult>): Promise<CommandResult>;
				/** Lines 5 and 6 again, in place: the inbox's run, which holds its chain already (fifth round, 2). */
				check(): Promise<CommandResult | undefined>;
		  }
		| undefined;
	/** The projects a shell command acts on now (phase 5's 6.1), read again before a confirmed run. */
	targetsOf?(
		command: string,
		input: unknown,
		context: CommandContext
	): Promise<ReadonlyArray<string | null> | undefined>;
	/** Mark the call's kernel event: its inbox changed, though the call may have failed (`CONFIRMATION_PENDING`). */
	noteInbox(context: CommandContext): void;
	/** SHA-256 of canonical JSON, as the copilot's input digest (phase 5's 3.4). */
	digest(value: unknown): Promise<string>;
	/**
	 * Phase 5's 7.2: a released mounted command's preview, read as the person before it asks; a refusal when it cannot be
	 * read, so nothing is asked; undefined for any other command, and in a replay.
	 */
	previewFor?(
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<AskedPreviewV1 | CommandResult<never> | undefined>;
	/** Phase 7's section 6: what an `app-preview` would grant, shown on its confirmation; undefined for any other call. */
	factsFor?(
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<
		| {
				grants: Array<{ name: string; reason: string }>;
				commands: Array<{ name: string; title?: string }>;
				/** Said after the prompt: that the version runs at other levels than the one before (D266). */
				note?: string;
		  }
		| undefined
	>;
	/**
	 * Phase 5's 7.2: the run a person confirmed of a released command, on the instance it holds, after its preview is read
	 * again and matches `shown`, its outcome stored by `after` before the hold ends; the kernel's `RESHOW` mark when it
	 * does not match, and nothing ran (`after` not called). Any other command: `run()`, then `after`.
	 */
	release?(
		name: string,
		input: unknown,
		context: CommandContext,
		shown: AskedPreviewV1 | undefined,
		run: () => Promise<CommandResult>,
		after: (result: CommandResult) => Promise<void>
	): Promise<CommandResult | ReshowV1>;
	/** Phase 5's suggestion records (its 6.1), which `palette-run`'s "Run it" opens and runs once. */
	suggestions?: import('./palette-run.js').SuggestionReader;
	/** Preflight task eligibility (tasks/spec.md §6.3 steps 1–4) before opening a `palette-run { asTask: true }` form. */
	taskPreflight?(
		command: string,
		context: CommandContext
	): Promise<CommandResult<never> | undefined>;
	/**
	 * Why `command` cannot run yet, where it is a task's and what those run is not here: asked before an approval or a
	 * suggestion of it is used up. Undefined at once where nothing is waited for.
	 */
	taskUnready?(
		command: string,
		context: CommandContext
	): Promise<CommandResult<never> | undefined> | undefined;
	/** A part loaded when first needed (`late/on-demand.ts`). */
	onDemand<T>(load: () => Promise<T>): OnDemand<T>;
	/** Phase 5's agent pack palette prompt commands (9.6): human-confirmed prompt sent via `copilot-message-send`. */
	packCommand?(
		qualifiedId: string,
		scope: ScopeV1
	):
		| {
				title: string;
				description: string;
				template: string;
				hasParameters: boolean;
				schema: PromptSchemaV1;
				render(input: unknown): { ok: true; text: string } | { ok: false; message: string };
		  }
		| undefined;
	/** Check whether a copilot provider is configured before closing a pack prompt or starting a session (9.6). */
	checkPackPromptProvider?(): CommandResult<never> | undefined;
	/** A replay's record of a `palette-run` of a pack command, or one that opens a task's prompt, so it stays in step. */
	recordedResult?(traceId: string | undefined): CommandResult | undefined;
	/** Send a rendered pack command prompt via `copilot-message-send` (9.6, T42). */
	runPackPrompt?(
		text: string,
		scope: ScopeV1,
		fields: Record<string | symbol, unknown>
	): Promise<CommandResult>;
	/** What a call's confirmation-row reads and writes tell the journal's order (#2117). */
	recordOrder?(
		traceId: string | undefined,
		resource: string
	): import('../journal-order.js').StoreOrderV1 | undefined;
	kit: SettingsKit;
}

export interface Confirmations {
	/** The kernel chain's last middleware: 7.2's steps 4 to 6, and the run a confirmation approved. */
	gate: CommandMiddleware;
	/**
	 * `confirmation`, the id a call ran for (a slot's `cnf_`, a pending one's `ntf_`), and `origin`, the trace of the call
	 * that made a run: set by the kernel alone and journaled, so a replay finds both (7.2).
	 */
	contextFields: ContextField[];
	/** `palette-run`, `confirmation-get`, `confirmation-withdraw`, and `confirmation-group-act` (7.1, 10.2, 9.5). */
	commands: ZodCommandDefinition[];
	/** `prompt-settle`, in `BOOT_ONLY`. */
	settle: ZodCommandDefinition;
	/**
	 * A replay's: a confirmed run it answered from its record, with its command and outcome, so the act's settle may
	 * confirm the row it leaves pending, once, and no other (step 6's fifth round, 3; #1656).
	 */
	recorded(
		confirmation: string,
		command: string,
		result: CommandResult,
		origin?: string,
		preDispatchRefusal?: true
	): void;
	/** A replay's: a changed-preview confirmed run answered from its record, binding `prompt-settle`'s `preview` reshow (#3581). */
	recordedReshow(
		confirmation: string,
		fresh: string,
		command: string,
		previewCommand: string
	): void;
	/** A replay's: a suggestion fill answered from its record spends the suggestion and prompt (#6163). */
	recordedSuggestion(prompt: string, now: number, actor: unknown, command: string): Promise<void>;
	/** Forget replay credits on a session reload (#1656). */
	reset(): void;
	/** The person's chain every write to a confirmation row takes: a read or an archive of one too (fifth round, 5). */
	chain<T>(person: string, work: () => Promise<T>): Promise<T>;
	/** `notification-act { answer }` on a confirmation (10.2): only a person's gesture reaches it. */
	answer(
		row: NotificationV1,
		answer: 'confirm' | 'decline' | undefined,
		context: CommandContext
	): Promise<CommandResult>;
	/** Whether `person` has a pending confirmation `match` selects (step 9's R14 at boot). */
	pending(
		person: string,
		match: (row: StoredConfirmation) => boolean,
		now: number
	): Promise<boolean>;
	/** End as `withdrawn` every pending confirmation `match` selects (R14 or person change); never opens the decline window. */
	withdraw(
		context: CommandContext,
		match: (row: StoredConfirmation) => boolean,
		person?: string,
		personChange?: boolean
	): Promise<number>;
	/**
	 * Raise a confirmation for any call, whether or not its command declares a `confirm_prompt`: phase 5's `ask` (its
	 * 6.1), with its `group`. The call's own path decides where it waits, as for a declared one.
	 */
	ask(
		name: string,
		input: unknown,
		context: CommandContext,
		next: () => Promise<CommandResult>,
		asked: AskedFor
	): Promise<CommandResult>;
}
