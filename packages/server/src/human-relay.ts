/**
 * @fileoverview Host-verified confirmation (`spec/confirmations.md`, "Host-verified
 * confirmation"; `spec/approvals.md`, "Relay evidence"): the {@link HumanRelay} a host installs with
 * `createMcpServer({ humanRelay })` or `createMcpHandler({ humanRelay })`, `inputDigest`, and the
 * gate that enforces it on every MCP and HTTP surface regardless of `confirmations`.
 *
 * Node-only (uses `node:crypto` and `@modelcontextprotocol/server`); never imported by `/direct`
 * or `/define`.
 */

import { createHash } from 'node:crypto';
import type { Actor, Clock, CommandContext, CommandError } from '@lushly-dev/afd-core';
import { ErrorCodes, systemClock } from '@lushly-dev/afd-core';
import { inputRequired, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { actorJson, canonicalJson } from './approval-crypto.js';
import { withoutApprovalRelay } from './approval-relay.js';
import type { ConfirmationStep, HumanRelayGate, HumanRelayOutcome } from './confirmations.js';
import { applyContextFields, type ContextField, RESERVED_CONTEXT_NAMES } from './context-fields.js';
import { hostState, withHostState } from './host-state.js';
import type { Credentials } from './mcp-auth-rules.js';
import {
	credentialsBinding,
	type PrincipalCredentials,
	principalBinding,
} from './principal-binding.js';
import {
	attachRelayDispatchAdmission,
	attachRelayEvidence,
	attachRelayValidatedInput,
	type RelayEvidence,
} from './relay-evidence.js';
import type { ZodCommandDefinition } from './schema.js';
import { scopeViewOf } from './scope-view.js';
import {
	type EnhancedValidationResult,
	formatEnhancedValidationError,
	validateInputEnhanced,
	validationRecovery,
} from './validation.js';

/** The `inputRequests` key of the URL-mode elicitation a {@link HumanRelay} prompt becomes. */
export const RELAY_INPUT_KEY = 'relay';

/** What an MCP lane carries for host-verified confirmation (`spec/confirmations.md`). */
export interface HumanRelayChannel {
	readonly modern: boolean;
	readonly clientCapabilities?: Record<string, unknown>;
	readonly requestState?: string;
	readonly relayAction?: 'accept' | 'decline' | 'cancel';
}

/** Return a copy of `context` carrying the lane's host-verified relay channel. */
export function bindHumanRelayChannel(
	context: CommandContext,
	channel: HumanRelayChannel
): CommandContext {
	return withHostState(context, { humanRelayChannel: channel });
}

/** The host-verified relay channel bound to `context`, if any. */
export function humanRelayChannel(
	context: CommandContext | undefined
): HumanRelayChannel | undefined {
	return hostState(context).humanRelayChannel;
}

/**
 * Compute the relay input digest (`spec/confirmations.md`, "Host-verified confirmation",
 * step 2): unpadded base64url SHA-256 of the canonical JSON (`spec/approvals.md`,
 * "Approvals", rule 3) of `input`. `spec/vectors/authorization.json` (`inputDigests`) pins it.
 *
 * @throws TypeError when `input` has no exact canonical JSON form (e.g. `bigint`, non-finite
 *   number, cycle, `Map`, `Set`, class instance)
 */
export function inputDigest(input: unknown): string {
	return createHash('sha256').update(canonicalJson(input), 'utf8').digest('base64url');
}

function canonicalOrUndefined(value: unknown): string | undefined {
	try {
		return canonicalJson(value);
	} catch {
		return undefined;
	}
}

/** One call a {@link HumanRelay} is asked about. */
export interface RelayCall {
	/** The command's name. */
	readonly command: string;
	/** {@link inputDigest} of the validated input (defaults applied): what the person decides on. */
	readonly inputDigest: string;
	/** The actor the command runs with (after `createContext` and verified credentials). */
	readonly actor?: Actor;
	/** The call's verified credentials, on an authorized server (or from `createContext`). */
	readonly credentials?: Credentials | PrincipalCredentials;
	/** The client capabilities declared on the request. */
	readonly clientCapabilities?: Record<string, unknown>;
	/** The validated input that {@link inputDigest} names, so the host can show it to the person. */
	readonly input: unknown;
	/**
	 * The context the command would run with: after `createContext` and declared context fields,
	 * with verified credentials and actor. Relay evidence is never on it.
	 */
	readonly context: CommandContext;
	/**
	 * The call's principal binding (`spec/authorization.md`, M8), which the relay's state must
	 * bind.
	 */
	principalBinding(): string;
	/**
	 * Whether the client declared URL-mode elicitation, without which the server never sends the
	 * relay's prompt.
	 */
	supportsUrlElicitation(): boolean;
}

/** What the person is asked to open, and the state that names the pending decision. */
export interface RelayPrompt {
	/** An absolute `https` URL that holds no identity and is not pre-authenticated. */
	url: string;
	/** The elicitation's message: ids, never content. */
	message: string;
	/** The `requestState`: integrity-protected by the relay (expires within 24 hours). */
	state: string;
}

/** Result of {@link HumanRelay.begin}: a prompt to send, or a refusal error. */
export type RelayBeginResult =
	| { ok: true; prompt: RelayPrompt }
	| { ok: false; error: CommandError };

/** What {@link HumanRelay.resume} found for the pending decision. */
export type RelayOutcome =
	| { kind: 'approved'; decisionId: string }
	| { kind: 'declined' }
	| { kind: 'pending'; prompt: RelayPrompt }
	| { kind: 'invalid' };

/** A pending decision's address, for a client without URL-mode elicitation. */
export interface RelayPending {
	/** The decision's id: 1 to 128 ASCII letters, digits, `_` and `-`. */
	decision: string;
	/** The decision's page: an absolute `https` URL with no identity, as {@link RelayPrompt.url}. */
	url: string;
	/**
	 * The page listing the person's pending decisions, the same kind of URL. A fixed address the
	 * person can learn, so the refusal's suggestion names it first.
	 */
	list: string;
}

/** What {@link HumanRelay.pendingList} found for a call from a client without URL-mode elicitation. */
export type PendingListOutcome =
	| { kind: 'approved'; decisionId: string }
	| { kind: 'declined' }
	| ({ kind: 'pending' } & RelayPending)
	| { kind: 'error'; error: CommandError };

/**
 * The host's way to prove that a person decided a call to a host-verified command
 * (`spec/confirmations.md`, "Host-verified confirmation").
 *
 * A relay guarantees:
 * - Its `state` is integrity-protected, expires within 24 hours, and binds the decision, the
 *   command, `inputDigest` and `call.principalBinding()` (M8). `resume` returns
 *   `{ kind: 'invalid' }` for a state that does not verify, has expired, or names another
 *   command, input or principal.
 * - `{ kind: 'approved', decisionId }` is returned at most once per decision, atomically, with
 *   a `decisionId` of 1 to 128 ASCII letters, digits, `_` and `-`, and only for a decision the
 *   person made after `begin`.
 * - Its `url` (and `list` in `pendingList`) is an absolute `https` URL with a valid ASCII DNS
 *   host or bracketed IPv6 address, optional port 1–65535, holding no identity and not
 *   pre-authenticated.
 */
export interface HumanRelay {
	/** Start a decision for `call`, or refuse it with a `CommandError`. */
	begin(call: RelayCall): Promise<RelayBeginResult> | RelayBeginResult;
	/** Check what became of the decision `state` names for `call`. */
	resume(state: string, call: RelayCall): Promise<RelayOutcome> | RelayOutcome;
	/**
	 * Optional host-owned context fields for an approved call, merged onto the call's context
	 * before middleware and the handler run (replacing any request-supplied field of the same
	 * name, never reserved AFD keys). Not evidence: stays on context across nested in-process
	 * calls.
	 */
	approvedContext?(
		decisionId: string,
		call: RelayCall
	): Promise<Record<string, unknown>> | Record<string, unknown>;
	/**
	 * Optional pending-list fallback for a call from a client that did not declare URL-mode
	 * elicitation (`spec/confirmations.md`, "The pending list"). Returning `undefined` (or
	 * omitting the method) keeps the default refusal; answering `pending` fails with a retryable
	 * `CONFIRMATION_REQUIRED` naming the decision, its page and the pending list, and `approved`
	 * runs the command through the same relay evidence and `approvedContext` path as `resume`.
	 */
	pendingList?(
		call: RelayCall
	): Promise<PendingListOutcome | undefined> | PendingListOutcome | undefined;
}

/** Reserved context keys that `approvedContext` must never replace. */
const RESERVED_APPROVED_KEYS = new Set([
	...RESERVED_CONTEXT_NAMES,
	'reportProgress',
	'__proto__',
	'constructor',
	'prototype',
]);

const MAX_PENDING_INPUTS = 4096;
const MAX_PENDING_INPUT_CHARS = 32_768;
const PENDING_INPUT_TTL_MS = 24 * 60 * 60_000;

interface PendingInput {
	command: string;
	rawCanonical: string;
	principal: string;
	canonical: string;
	expiresAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Whether declared client capabilities include URL-mode elicitation (`elicitation.url`).
 * `elicitation: {}` (form only) and `elicitation: { form: {} }` return `false`.
 */
export function allowsUrlElicitation(capabilities: unknown): boolean {
	if (!isRecord(capabilities)) return false;
	const elicitation = capabilities.elicitation;
	if (!isRecord(elicitation)) return false;
	return isRecord(elicitation.url);
}

const DNS_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const PORT_RE = /^[0-9]{1,5}$/;
const IPV6_CHARS_RE = /^[0-9A-Fa-f:.]+$/;
const DECISION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function isValidPort(port: string): boolean {
	if (!PORT_RE.test(port)) return false;
	const num = Number(port);
	return num >= 1 && num <= 65_535;
}

function isValidDnsHost(host: string): boolean {
	if (host.length === 0 || host.length > 253) return false;
	return host.split('.').every((label) => DNS_LABEL_RE.test(label));
}

/**
 * Whether `id` is a valid relay decision id: 1 to 128 ASCII letters, digits, `_` and `-`
 * (`spec/confirmations.md`, "Host-verified confirmation"), so it carries no sentence, markup
 * or link into a refusal suggestion.
 */
export function isDecisionId(id: unknown): id is string {
	return typeof id === 'string' && DECISION_ID_RE.test(id);
}

/**
 * Whether `url` is an absolute `https` URL with a valid host (DNS labels of ASCII letters, digits
 * and `-`, or a bracketed IPv6 address), an optional port from 1 to 65535, no user information,
 * and no whitespace, control character or unpaired surrogate.
 */
export function isRelayUrl(url: unknown): url is string {
	if (typeof url !== 'string' || url.length <= 8) return false;
	if (!url.slice(0, 8).toLowerCase().startsWith('https://')) return false;
	for (let i = 0; i < url.length; i++) {
		const code = url.charCodeAt(i);
		if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = url.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				i += 1;
				continue;
			}
			return false;
		}
		if (code >= 0xdc00 && code <= 0xdfff) return false;
		if (/\s/.test(url[i] ?? '')) return false;
	}
	if (url.includes('\\')) return false;
	const rest = url.slice(8);
	const authority = rest.split(/[/?#]/, 1)[0] ?? '';
	if (authority.length === 0 || authority.includes('@')) return false;
	if (authority.startsWith('[')) {
		const closeIdx = authority.indexOf(']');
		if (closeIdx === -1) return false;
		const addr = authority.slice(1, closeIdx);
		if (addr.length === 0 || !addr.includes(':') || !IPV6_CHARS_RE.test(addr)) return false;
		const after = authority.slice(closeIdx + 1);
		if (after.length > 0 && (!after.startsWith(':') || !isValidPort(after.slice(1)))) {
			return false;
		}
	} else {
		if (authority.includes('[') || authority.includes(']')) return false;
		const colonIdx = authority.indexOf(':');
		const host = colonIdx === -1 ? authority : authority.slice(0, colonIdx);
		const port = colonIdx === -1 ? undefined : authority.slice(colonIdx + 1);
		if (!isValidDnsHost(host)) return false;
		if (port !== undefined && !isValidPort(port)) return false;
	}
	try {
		const parsed = new URL(url);
		return (
			parsed.protocol === 'https:' &&
			parsed.hostname.length > 0 &&
			parsed.username === '' &&
			parsed.password === ''
		);
	} catch {
		return false;
	}
}

function quoted(names: readonly string[]): string {
	return names.map((name) => `'${name}'`).join(', ');
}

function requiredError(names: readonly string[], suggestion: string): CommandError {
	return {
		code: ErrorCodes.CONFIRMATION_REQUIRED,
		message:
			names.length === 1
				? `'${names[0]}' needs a person's confirmation through the host`
				: `${quoted(names)} need a person's confirmation through the host`,
		suggestion,
		retryable: false,
		details: { commands: [...names] },
		// A person confirms through the host (`spec/recovery.md`, "Engine errors").
		recovery: { kind: 'external' },
	};
}

function declinedError(names: readonly string[]): CommandError {
	return {
		code: ErrorCodes.CONFIRMATION_DECLINED,
		message: `The user did not confirm ${quoted(names)}`,
		suggestion:
			'Do not run this again without asking the user first; the user chose not to proceed.',
		retryable: false,
		details: { commands: [...names] },
		recovery: { kind: 'stop' },
	};
}

/**
 * Refusal for a host-verified command the server cannot relay: no relay is installed, or the call
 * is a batch/pipeline step, a 2025-era request, or an HTTP `/rpc`, `/batch` or `/stream` route.
 */
export function hostVerifiedUnrelayable(names: readonly string[], hasRelay: boolean): CommandError {
	const suggestion = !hasRelay
		? `This server cannot confirm ${quoted(names)} over MCP: only the host can, and it has no way to ask the person here. Do not retry; ask the user to run it through the application.`
		: `Call ${quoted(names)} on its own (its own tool, a grouped tool or afd-call) from an MCP 2026-07-28 client, so the host can ask the person.`;
	return requiredError(names, suggestion);
}

function pendingRefusal(name: string, pending: unknown): HumanRelayOutcome {
	if (
		!isRecord(pending) ||
		!isDecisionId(pending.decision) ||
		!isRelayUrl(pending.url) ||
		!isRelayUrl(pending.list)
	) {
		throw relayInternalError();
	}
	const { decision, url, list } = pending;
	const suggestion = `Ask the person to open their pending decisions at ${list} (or this one at ${url}), check that it is decision ${decision} for '${name}', and decide there; then send this same call again.`;
	return {
		kind: 'error',
		error: {
			...requiredError([name], suggestion),
			retryable: true,
			details: {
				commands: [name],
				reason: 'pending-list',
				decision,
				url,
				list,
			},
		},
	};
}

function relayInternalError(): ProtocolError {
	return new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error');
}

function filterApprovedExtra(extra: unknown): Record<string, unknown> {
	if (extra === undefined) return {};
	if (!isRecord(extra)) throw relayInternalError();
	const filtered: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(extra)) {
		if (!RESERVED_APPROVED_KEYS.has(key)) filtered[key] = value;
	}
	return filtered;
}

function stateKey(state: string): string {
	return createHash('sha256').update(state, 'utf8').digest('base64url');
}

export interface HumanRelayGateOptions {
	relay?: HumanRelay;
	commands: readonly ZodCommandDefinition[];
	actor: Actor;
	devMode: boolean;
	contextFields?: readonly ContextField[];
	clock?: Clock;
	maxValidationIssues?: number;
	onError?: (error: Error) => void;
}

/**
 * Create the host-verified confirmation gate wired into `createToolRouter` on MCP servers.
 * Enforced on every MCP surface regardless of `confirmations` (`'off'` included).
 */
export function createHumanRelayGate(options: HumanRelayGateOptions): HumanRelayGate {
	const {
		relay,
		actor: defaultActor,
		devMode,
		contextFields,
		clock = systemClock,
		maxValidationIssues,
		onError,
	} = options;
	const hostVerifiedNames = new Set(
		options.commands
			.filter((command) => command.confirmationMode === 'host-verified')
			.map((command) => command.name)
	);
	// Keeps the initial validated input across `begin` -> `resume` (and across pending-list
	// retries, which carry no `requestState`) when a Zod schema computes a dynamic default (e.g. a
	// generated id or timestamp), without altering the relay's `state` on the wire. Re-validated
	// through the command's schema on retry (#1414 semantics).
	const pendingInputs = new Map<string, PendingInput>();
	const pendingListInputs = new Map<string, PendingInput>();

	function prunePendingMap(store: Map<string, PendingInput>, now: number): void {
		for (const [key, entry] of store) {
			if (entry.expiresAt <= now) store.delete(key);
		}
		while (store.size >= MAX_PENDING_INPUTS) {
			const oldest = store.keys().next().value;
			if (oldest === undefined) break;
			store.delete(oldest);
		}
	}

	function pendingListKey(command: string, rawCanonical: string, principal: string): string {
		return stateKey(JSON.stringify([command, rawCanonical, principal]));
	}

	function rememberInStore(
		store: Map<string, PendingInput>,
		key: string,
		command: string,
		rawCanonical: string | undefined,
		principal: string,
		canonical: string
	): void {
		if (rawCanonical === undefined || canonical.length > MAX_PENDING_INPUT_CHARS) return;
		const now = clock.now();
		prunePendingMap(store, now);
		store.set(key, {
			command,
			rawCanonical,
			principal,
			canonical,
			expiresAt: now + PENDING_INPUT_TTL_MS,
		});
	}

	function rememberPending(
		state: string,
		command: string,
		rawCanonical: string | undefined,
		principal: string,
		canonical: string
	): void {
		rememberInStore(pendingInputs, stateKey(state), command, rawCanonical, principal, canonical);
	}

	function rememberPendingList(
		command: string,
		rawCanonical: string | undefined,
		principal: string,
		canonical: string
	): void {
		if (rawCanonical === undefined) return;
		rememberInStore(
			pendingListInputs,
			pendingListKey(command, rawCanonical, principal),
			command,
			rawCanonical,
			principal,
			canonical
		);
	}

	function readFromStore(
		store: Map<string, PendingInput>,
		key: string,
		command: ZodCommandDefinition,
		rawCanonical: string | undefined,
		principal: string
	): EnhancedValidationResult<unknown> | undefined {
		if (rawCanonical === undefined) return undefined;
		const entry = store.get(key);
		if (!entry) return undefined;
		if (entry.expiresAt <= clock.now()) {
			store.delete(key);
			return undefined;
		}
		if (
			entry.command !== command.name ||
			entry.rawCanonical !== rawCanonical ||
			entry.principal !== principal
		) {
			return undefined;
		}
		try {
			const parsed = JSON.parse(entry.canonical) as unknown;
			const rechecked = validateInputEnhanced(command.inputSchema, parsed, maxValidationIssues);
			if (rechecked.success && canonicalOrUndefined(rechecked.data) === entry.canonical) {
				return rechecked;
			}
		} catch {
			// Fall back to validating the raw request input as sent.
		}
		return undefined;
	}

	function readPending(
		state: string,
		command: ZodCommandDefinition,
		rawCanonical: string | undefined,
		principal: string
	): EnhancedValidationResult<unknown> | undefined {
		return readFromStore(pendingInputs, stateKey(state), command, rawCanonical, principal);
	}

	function readPendingList(
		command: ZodCommandDefinition,
		rawCanonical: string | undefined,
		principal: string
	): EnhancedValidationResult<unknown> | undefined {
		if (rawCanonical === undefined) return undefined;
		return readFromStore(
			pendingListInputs,
			pendingListKey(command.name, rawCanonical, principal),
			command,
			rawCanonical,
			principal
		);
	}

	function forgetPendingIfMatching(
		state: string | undefined,
		command: string,
		rawCanonical: string | undefined,
		principal: string
	): void {
		if (!state || rawCanonical === undefined) return;
		const key = stateKey(state);
		const entry = pendingInputs.get(key);
		if (
			entry &&
			entry.command === command &&
			entry.rawCanonical === rawCanonical &&
			entry.principal === principal
		) {
			pendingInputs.delete(key);
		}
	}

	function forgetPendingList(
		command: string,
		rawCanonical: string | undefined,
		principal: string
	): void {
		if (rawCanonical === undefined) return;
		pendingListInputs.delete(pendingListKey(command, rawCanonical, principal));
	}

	function present(
		commandName: string,
		capabilities: Record<string, unknown> | undefined,
		prompt: RelayPrompt,
		rawCanonical: string | undefined,
		principal: string,
		validatedCanonical: string
	): HumanRelayOutcome {
		if (!allowsUrlElicitation(capabilities)) {
			return {
				kind: 'error',
				error: requiredError(
					[commandName],
					`Use an MCP client that supports URL-mode elicitation: only a person, through the link the host sends, can confirm '${commandName}'.`
				),
			};
		}
		if (
			!isRecord(prompt) ||
			!isRelayUrl(prompt.url) ||
			typeof prompt.message !== 'string' ||
			typeof prompt.state !== 'string' ||
			prompt.state.length === 0
		) {
			throw relayInternalError();
		}
		rememberPending(prompt.state, commandName, rawCanonical, principal, validatedCanonical);
		// One id per URL, so a pending decision keeps one id.
		const elicitationId = createHash('sha256').update(prompt.url, 'utf8').digest('base64url');
		return {
			kind: 'input-required',
			result: inputRequired({
				inputRequests: {
					[RELAY_INPUT_KEY]: {
						method: 'elicitation/create',
						params: {
							mode: 'url',
							message: prompt.message,
							url: prompt.url,
							elicitationId,
						},
					},
				},
				requestState: prompt.state,
			}),
		};
	}

	return {
		refuseSteps(steps: readonly ConfirmationStep[]): CommandError | undefined {
			const names: string[] = [];
			for (const step of steps) {
				if (hostVerifiedNames.has(step.command) && !names.includes(step.command)) {
					names.push(step.command);
				}
			}
			return names.length > 0 ? hostVerifiedUnrelayable(names, Boolean(relay)) : undefined;
		},

		resolvePendingInput(
			command: ZodCommandDefinition,
			rawInput: unknown,
			callContext: CommandContext,
			boundPrincipal: string
		): { success: true; data: unknown } | undefined {
			if (!relay) return undefined;
			const channel = humanRelayChannel(callContext);
			if (!channel?.modern) return undefined;
			const isStopAnswer =
				channel.requestState !== undefined &&
				(channel.relayAction === 'decline' || channel.relayAction === 'cancel');
			const rawCanonical = canonicalOrUndefined(rawInput);
			const found =
				channel.relayAction === 'accept' && channel.requestState
					? readPending(channel.requestState, command, rawCanonical, boundPrincipal)
					: !isStopAnswer &&
							!allowsUrlElicitation(channel.clientCapabilities) &&
							relay.pendingList !== undefined
						? readPendingList(command, rawCanonical, boundPrincipal)
						: undefined;
			return found?.success ? { success: true, data: found.data } : undefined;
		},

		rememberPendingList(
			commandName: string,
			rawInput: unknown,
			boundPrincipal: string,
			validatedCanonical: string
		): void {
			rememberPendingList(
				commandName,
				canonicalOrUndefined(rawInput),
				boundPrincipal,
				validatedCanonical
			);
		},

		forgetPending(
			commandName: string,
			rawInput: unknown,
			callContext: CommandContext,
			boundPrincipal: string
		): void {
			const channel = humanRelayChannel(callContext);
			const rawCanonical = canonicalOrUndefined(rawInput);
			forgetPendingIfMatching(channel?.requestState, commandName, rawCanonical, boundPrincipal);
			forgetPendingList(commandName, rawCanonical, boundPrincipal);
		},

		async check(
			command: ZodCommandDefinition,
			input: unknown,
			callContext: CommandContext
		): Promise<HumanRelayOutcome> {
			const name = command.name;
			if (!relay) {
				return { kind: 'error', error: hostVerifiedUnrelayable([name], false) };
			}
			const channel = humanRelayChannel(callContext);
			if (!channel?.modern) {
				return { kind: 'error', error: hostVerifiedUnrelayable([name], true) };
			}

			// M8: credentials that cannot be bound never reach the relay, on first call or retry.
			const actor = (callContext.actor ?? defaultActor) as Actor | undefined;
			const credentials = callContext.credentials as Credentials | PrincipalCredentials | undefined;
			let credsBinding: string;
			let boundPrincipal: string;
			try {
				credsBinding = credentialsBinding(credentials);
				boundPrincipal = principalBinding(actor, credentials);
			} catch {
				throw relayInternalError();
			}

			// Step 2: validate first, as the execution engine will, so the person decides on
			// exactly what will run. On an `accept` retry for the same raw input, command and
			// principal — or a pending-list retry (which carries no `requestState`) — reuse the
			// initial validated input if it still validates to the same canonical JSON (so dynamic
			// Zod defaults stay bound across `begin` -> `resume` and across pending-list retries).
			const isStopAnswer =
				channel.requestState !== undefined &&
				(channel.relayAction === 'decline' || channel.relayAction === 'cancel');
			const rawCanonical = canonicalOrUndefined(input);
			const pendingValidation =
				channel.relayAction === 'accept' && channel.requestState
					? readPending(channel.requestState, command, rawCanonical, boundPrincipal)
					: !isStopAnswer &&
							!allowsUrlElicitation(channel.clientCapabilities) &&
							relay.pendingList !== undefined
						? readPendingList(command, rawCanonical, boundPrincipal)
						: undefined;
			let validation: EnhancedValidationResult<unknown> | undefined = pendingValidation;
			if (!validation) {
				try {
					validation = validateInputEnhanced(command.inputSchema, input, maxValidationIssues);
				} catch (err) {
					const error = err instanceof Error ? err : new Error(String(err));
					try {
						onError?.(error);
					} catch {}
					return {
						kind: 'error',
						error: {
							code: ErrorCodes.VALIDATION_ERROR,
							message: 'Input validation failed',
							suggestion: devMode
								? `Input validation threw: ${error.message}`
								: `Check the input against the input schema of '${name}' (afd-detail returns it) and retry`,
						},
					};
				}
			}
			if (!validation.success) {
				return {
					kind: 'error',
					error: {
						code: ErrorCodes.VALIDATION_ERROR,
						message: 'Input validation failed',
						suggestion: formatEnhancedValidationError(validation.errors, {
							expectedFields: validation.expectedFields,
							unexpectedFields: validation.unexpectedFields,
							missingFields: validation.missingFields,
							truncated: validation.truncated,
							limit: validation.limit,
						}),
						recovery: validationRecovery({
							errors: validation.errors,
							missingFields: validation.missingFields,
							unexpectedFields: validation.unexpectedFields,
						}),
						details: {
							errors: validation.errors,
							expectedFields: validation.expectedFields,
							unexpectedFields: validation.unexpectedFields,
							missingFields: validation.missingFields,
							...(validation.truncated
								? {
										truncated: true,
										limit: validation.limit,
										totalErrors: validation.totalErrors,
									}
								: {}),
						},
					},
				};
			}

			// Re-check scopes on the validated input (M6) before asking anyone.
			const view = scopeViewOf(callContext);
			const scopeDecision = view?.decideExecution(name, validation.data);
			if (view && scopeDecision && scopeDecision !== 'proceed') {
				return { kind: 'error', error: view.insufficientScope(scopeDecision.forbidden) };
			}

			let validatedCanonical: string;
			let digest: string;
			try {
				validatedCanonical = canonicalJson(validation.data);
				digest = createHash('sha256').update(validatedCanonical, 'utf8').digest('base64url');
			} catch (err) {
				return {
					kind: 'error',
					error: {
						code: ErrorCodes.VALIDATION_ERROR,
						message: err instanceof Error ? err.message : 'Input has no canonical JSON form',
						suggestion: 'Pass plain JSON input: integers within ±2^53',
						retryable: false,
					},
				};
			}

			const capabilities = channel.clientCapabilities;
			const relayContext: CommandContext = {
				...withoutApprovalRelay(callContext),
				...(actor ? { actor: { ...actor } } : {}),
			};
			// Validate declared context fields before asking a person, so `call.context` matches
			// what the command runs with and invalid `_meta` context fields fail fast.
			if (contextFields?.length) {
				const invalidField = applyContextFields(contextFields, relayContext, name, {
					devMode,
					// Guarded here: a hook that throws or rejects must not change the answer.
					onError: (error) => {
						try {
							const returned: unknown = onError?.(
								error instanceof Error ? error : new Error(String(error))
							);
							if (returned instanceof Promise) returned.catch(() => {});
						} catch {}
					},
				});
				if (invalidField?.error) {
					return { kind: 'error', error: invalidField.error };
				}
			}

			const call: RelayCall = {
				command: name,
				inputDigest: digest,
				...(actor ? { actor: { ...actor } } : {}),
				...(credentials !== undefined ? { credentials } : {}),
				...(capabilities !== undefined ? { clientCapabilities: capabilities } : {}),
				input: validation.data,
				context: relayContext,
				principalBinding: () => boundPrincipal,
				supportsUrlElicitation: () => allowsUrlElicitation(capabilities),
			};

			const approved = async (decisionId: unknown): Promise<HumanRelayOutcome> => {
				if (!isDecisionId(decisionId)) {
					throw relayInternalError();
				}
				if (relay.approvedContext !== undefined && typeof relay.approvedContext !== 'function') {
					throw relayInternalError();
				}
				const extra = relay.approvedContext
					? filterApprovedExtra(await relay.approvedContext(decisionId, call))
					: {};
				const evidence: RelayEvidence = {
					command: name,
					inputDigest: digest,
					actor: actorJson(actor),
					credentialsBinding: credsBinding,
					decisionId,
				};
				// Build execution context: strip form-mode approval relay, merge host-owned
				// approvedContext fields, attach private relay evidence, validated input,
				// and one-shot host-verified dispatch admission (off-object WeakMap).
				const execContext: CommandContext = {
					...withoutApprovalRelay(callContext),
					...extra,
				};
				attachRelayEvidence(execContext, evidence);
				attachRelayValidatedInput(execContext, name, validation.data);
				attachRelayDispatchAdmission(execContext, {
					command: name,
					canonical: validatedCanonical,
					canonicalize: canonicalOrUndefined,
				});
				return { kind: 'proceed', context: execContext };
			};

			// Ending the elicitation is an answer only to stop: nothing is asked of the relay,
			// whatever the client declared.
			if (isStopAnswer) {
				forgetPendingIfMatching(channel.requestState, name, rawCanonical, boundPrincipal);
				forgetPendingList(name, rawCanonical, boundPrincipal);
				return { kind: 'error', error: declinedError([name]) };
			}

			// A client that cannot open a URL elicitation is never sent one: the relay's pending
			// list, if it keeps one, is its only way (`spec/confirmations.md`, "The pending list").
			if (!call.supportsUrlElicitation() && relay.pendingList !== undefined) {
				if (typeof relay.pendingList !== 'function') {
					throw relayInternalError();
				}
				const found: unknown = await relay.pendingList(call);
				if (found === undefined) {
					forgetPendingList(name, rawCanonical, boundPrincipal);
				} else {
					if (!isRecord(found) || typeof found.kind !== 'string') {
						throw relayInternalError();
					}
					switch (found.kind) {
						case 'approved': {
							const outcome = await approved(found.decisionId);
							forgetPendingIfMatching(channel.requestState, name, rawCanonical, boundPrincipal);
							forgetPendingList(name, rawCanonical, boundPrincipal);
							return outcome;
						}
						case 'declined':
							forgetPendingIfMatching(channel.requestState, name, rawCanonical, boundPrincipal);
							forgetPendingList(name, rawCanonical, boundPrincipal);
							return { kind: 'error', error: declinedError([name]) };
						case 'pending': {
							const outcome = pendingRefusal(name, found);
							rememberPendingList(name, rawCanonical, boundPrincipal, validatedCanonical);
							return outcome;
						}
						case 'error':
							if (
								!isRecord(found.error) ||
								typeof found.error.code !== 'string' ||
								typeof found.error.message !== 'string'
							) {
								throw relayInternalError();
							}
							return { kind: 'error', error: found.error as unknown as CommandError };
						default:
							throw relayInternalError();
					}
				}
			}

			// Step 4: retry carrying inputResponses.relay (accept) and requestState.
			if (channel.relayAction === 'accept' && channel.requestState) {
				const outcome = await relay.resume(channel.requestState, call);
				if (!isRecord(outcome) || typeof outcome.kind !== 'string') {
					throw relayInternalError();
				}
				switch (outcome.kind) {
					case 'approved':
						forgetPendingIfMatching(channel.requestState, name, rawCanonical, boundPrincipal);
						return approved(outcome.decisionId);
					case 'declined':
						forgetPendingIfMatching(channel.requestState, name, rawCanonical, boundPrincipal);
						return { kind: 'error', error: declinedError([name]) };
					case 'pending':
						if (outcome.prompt?.state !== channel.requestState) {
							forgetPendingIfMatching(channel.requestState, name, rawCanonical, boundPrincipal);
						}
						return present(
							name,
							capabilities,
							outcome.prompt,
							rawCanonical,
							boundPrincipal,
							validatedCanonical
						);
					case 'invalid':
						if (pendingValidation) {
							forgetPendingIfMatching(channel.requestState, name, rawCanonical, boundPrincipal);
						}
						// State is not an answer: begin again (step 3).
						break;
					default:
						throw relayInternalError();
				}
			}

			// Step 3: begin.
			const begun = await relay.begin(call);
			if (!isRecord(begun) || typeof begun.ok !== 'boolean') {
				throw relayInternalError();
			}
			if (!begun.ok) {
				if (
					!isRecord(begun.error) ||
					typeof begun.error.code !== 'string' ||
					typeof begun.error.message !== 'string'
				) {
					throw relayInternalError();
				}
				return { kind: 'error', error: begun.error };
			}
			return present(
				name,
				capabilities,
				begun.prompt,
				rawCanonical,
				boundPrincipal,
				validatedCanonical
			);
		},
	};
}
