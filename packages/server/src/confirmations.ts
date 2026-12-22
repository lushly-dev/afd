/**
 * @fileoverview Confirmation enforcement for commands that declare `confirmPrompt`
 * (`spec/confirmations.md`): the types, constants and plain helpers.
 *
 * The server option `confirmations` turns it on. A call that reaches a confirm-gated command runs
 * only when it carries a confirmation:
 *
 * - an accepted MCP elicitation, through the `input_required` round trip of MCP 2026-07-28 (or the
 *   SDK's server-side shim on a 2025-era stdio connection), bound by a signed `requestState` to
 *   the commands, their input and the call's principal binding (`principal-binding.ts`, #532);
 *   or
 * - under `enforce`, an acknowledgement: a `confirm` argument, or `_meta["dev.afd/confirm"]`.
 *
 * Otherwise the call fails with `CONFIRMATION_REQUIRED` or `CONFIRMATION_DECLINED` before any
 * handler runs. In-process calls (DirectClient, `server.execute`) are never gated.
 *
 * The lane that received a request describes what that request can carry with a
 * {@link ConfirmationChannel}, bound to the `CommandContext`'s host state (`host-state.ts`, as
 * context state is), so `createContext` cannot forge one.
 *
 * Module-graph rule: this module loads no Node.js built-in, because the tool router and the tool
 * list import it and `createDirectToolSurface` bundles them for the browser. The gate itself,
 * whose binding digest uses `node:crypto`, is in `confirmation-gate.ts`, which only the MCP
 * server and its HTTP handler import.
 */

import type { CommandContext, CommandError } from '@lushly-dev/afd-core';
import { hostState, withHostState } from './host-state.js';
import type { InputCompletion } from './missing-input.js';
import type { AnyZodCommandDefinition } from './schema.js';

/** How a server treats `confirmPrompt`: not at all, or as a required confirmation. */
export type ConfirmationMode = 'off' | 'enforce' | 'require-human';

/** `_meta` key a client sets to `true` to acknowledge every confirm-gated command in a call. */
export const AFD_CONFIRM_META_KEY = 'dev.afd/confirm';

/** The `inputRequests` key of the confirmation elicitation. */
export const CONFIRM_INPUT_KEY = 'confirm';

/** The elicitation form: one required boolean. */
export const CONFIRM_REQUESTED_SCHEMA = {
	type: 'object',
	properties: {
		confirm: {
			type: 'boolean',
			title: 'Confirm',
			description: 'Run the command',
		},
	},
	required: ['confirm'],
} as const;

/** One command a call would run, with its input as sent. */
export interface ConfirmationStep {
	command: string;
	input: unknown;
}

/** What the request being routed can carry, as seen by the lane that received it. */
export interface ConfirmationChannel {
	/** The request can carry a form elicitation (and the lane can deliver it). */
	canElicit: boolean;
	/** Refuse a changed or declined data round before dispatching any target. */
	checkInputRetry?(): Promise<CommandError | undefined>;
	/** Collect only missing command data on form-capable MCP calls. */
	completeInput?(
		command: AnyZodCommandDefinition,
		input: unknown,
		checkKey: () => CommandError | undefined
	): Promise<InputCompletion | undefined>;
	/** `_meta["dev.afd/confirm"]` is `true`. */
	acknowledged: boolean;
	/**
	 * The response to an earlier confirmation elicitation, if this request is its retry and its
	 * `requestState` verifies for `binding` and for this call's principal. A stale, altered or
	 * mismatched state, or one issued to another principal, is `missing`.
	 */
	response(binding: string): Promise<'accept' | 'decline' | 'missing'>;
	/**
	 * Optional: epoch ms expiry of the accepted confirmation elicitation for `binding`, if any
	 * (used by tasks with `allowInput` so an earlier confirmation's 10-minute window is exact).
	 */
	responseExpiry?(binding: string): Promise<number | undefined>;
	/** The `input_required` result that asks `message`, bound to `binding`. */
	request(message: string, binding: string): Promise<unknown>;
	/**
	 * On a lane whose acknowledgement is not a tool argument (the HTTP routes' `Afd-Confirm`
	 * header): what the request acknowledges, and how to acknowledge the gated `names`. A `confirm`
	 * argument then acknowledges nothing.
	 */
	readonly acknowledgement?: {
		readonly names: Acknowledgement;
		how(names: readonly string[]): string;
	};
}

/** What the gate decided for one call. */
export type ConfirmationOutcome =
	| { kind: 'proceed' }
	| { kind: 'error'; error: CommandError }
	| { kind: 'input-required'; result: unknown };

/**
 * Thrown by the tool router to answer a call with the MCP `input_required` result in `result`.
 * Only a channel that can elicit leads to it, and the lane that bound that channel catches it.
 */
export class InputRequiredSignal {
	constructor(readonly result: unknown) {}
}

/** How the caller acknowledges: every gated command, or the named ones. */
export type Acknowledgement = 'all' | ReadonlySet<string> | undefined;

/** Return a copy of `context` bound to `channel`. */
export function bindConfirmationChannel(
	context: CommandContext,
	channel: ConfirmationChannel
): CommandContext {
	return withHostState(context, { confirmationChannel: channel });
}

/** The channel bound to `context`, if any. */
export function confirmationChannel(
	context: CommandContext | undefined
): ConfirmationChannel | undefined {
	return hostState(context).confirmationChannel;
}

/** Whether a command's own input schema declares a `confirm` property. */
export function declaresConfirmInput(command: AnyZodCommandDefinition): boolean {
	const properties = (command.jsonSchema as { properties?: Record<string, unknown> }).properties;
	return !!properties && Object.hasOwn(properties, 'confirm');
}

export interface ConfirmationGate {
	readonly mode: ConfirmationMode;
	/** The confirm-gated commands among `steps`. */
	gated(steps: readonly ConfirmationStep[]): ConfirmationStep[];
	/**
	 * Decide whether a call may run.
	 *
	 * @param steps - Every command the call would run
	 * @param acknowledged - The call's acknowledgement (`confirm` argument)
	 * @param context - The call context, with the lane's channel bound to it
	 * @param howToAcknowledge - Recovery text for this surface, such as "repeat the call with
	 *   confirm: true"
	 */
	check(
		steps: readonly ConfirmationStep[],
		acknowledged: Acknowledgement,
		context: CommandContext | undefined,
		howToAcknowledge: string
	): Promise<ConfirmationOutcome>;
}

/** What the host-verified confirmation gate decided for one call. */
export type HumanRelayOutcome =
	| { kind: 'proceed'; context: CommandContext }
	| { kind: 'error'; error: CommandError }
	| { kind: 'input-required'; result: unknown };

/** Host-verified confirmation gate wired into `createToolRouter` on MCP servers. */
export interface HumanRelayGate {
	refuseSteps(steps: readonly ConfirmationStep[]): CommandError | undefined;
	check(
		command: AnyZodCommandDefinition,
		input: unknown,
		callContext: CommandContext
	): Promise<HumanRelayOutcome>;
	/**
	 * Restore the validated input stored for an earlier inline `input_required` or `pending-list`
	 * decision on `command`, `rawInput` and `boundPrincipal`, so dynamic defaults stay bound when
	 * a retry creates a task (`spec/tasks.md`, "Asking").
	 */
	resolvePendingInput?(
		command: AnyZodCommandDefinition,
		rawInput: unknown,
		callContext: CommandContext,
		boundPrincipal: string
	): { success: true; data: unknown } | undefined;
	/** Record a pending-list validated input from a creating task call for its subsequent retry. */
	rememberPendingList?(
		commandName: string,
		rawInput: unknown,
		boundPrincipal: string,
		validatedCanonical: string
	): void;
	/** Clear any pending inline entry consumed or declined by a creating task call. */
	forgetPending?(
		commandName: string,
		rawInput: unknown,
		callContext: CommandContext,
		boundPrincipal: string
	): void;
}
