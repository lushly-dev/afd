/**
 * @fileoverview Helpers for asking a person in an MCP task (`spec/tasks.md`, "Asking a person in
 * a task", pending `tasks` profile 1.1; #2507): question keys, response validation, capability
 * checks, approver token stripping, and host-verified relay helpers.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { Actor, CommandError } from '@lushly-dev/afd-core';
import { ErrorCodes } from '@lushly-dev/afd-core';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { actorJson, canonicalOrUndefined } from './approval-crypto.js';
import type { ConfirmationMode } from './confirmations.js';
import { RESERVED_CONTEXT_NAMES } from './context-fields.js';
import {
	allowsUrlElicitation,
	type HumanRelay,
	isDecisionId,
	isRelayUrl,
	type RelayCall,
	type RelayPrompt,
} from './human-relay.js';
import type { RelayDispatchAdmission, RelayEvidence } from './relay-evidence.js';
import type { AnyZodCommandDefinition } from './schema.js';
import type { TaskInputRequest, TaskInputResponse } from './tasks.js';
import type { ToolCallResult } from './tool-router.js';

const RESERVED_APPROVED_KEYS = new Set([
	...RESERVED_CONTEXT_NAMES,
	'reportProgress',
	'__proto__',
	'constructor',
	'prototype',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Generate a unique question key: `<gate>-<128 random bits in unpadded base64url>`. */
export function newQuestionKey(gate: 'confirm' | 'approval' | 'relay', used?: Set<string>): string {
	for (;;) {
		const key = `${gate}-${randomBytes(16).toString('base64url')}`;
		if (!used?.has(key)) {
			used?.add(key);
			return key;
		}
	}
}

/** Whether declared client capabilities allow form elicitation (`{}` or `{ form: ... }`). */
export function allowsFormElicitation(capabilities: unknown): boolean {
	const elicitation = isRecord(capabilities) ? capabilities.elicitation : undefined;
	if (!isRecord(elicitation)) return false;
	return Object.keys(elicitation).length === 0 || 'form' in elicitation;
}

/** JSON-RPC `-32021` naming the missing elicitation mode (`spec/tasks.md`). */
export function missingElicitationCapability(mode: 'form' | 'url'): ProtocolError {
	return new ProtocolError(
		ProtocolErrorCode.MissingRequiredClientCapability,
		`Client does not declare required capability: elicitation.${mode}`,
		{
			requiredCapabilities: {
				elicitation: { [mode]: {} },
			},
		}
	);
}

function isValidElicitContentValue(value: unknown): boolean {
	if (typeof value === 'string' || typeof value === 'boolean') return true;
	if (typeof value === 'number') return Number.isFinite(value);
	if (Array.isArray(value)) return value.every((item) => typeof item === 'string');
	return false;
}

const ALLOWED_ELICIT_RESULT_KEYS = new Set(['action', 'content', '_meta']);

/**
 * Validate a `tasks/update` entry under the outstanding question's key (`spec/tasks.md`,
 * "Recording an answer"). Returns the normalized elicitation response, or `undefined` when the
 * entry is another response kind or malformed (in which case nothing is recorded and the question
 * stays outstanding).
 */
export function validateTaskInputResponse(
	request: TaskInputRequest,
	raw: unknown
): TaskInputResponse | undefined {
	if (!isRecord(raw)) return undefined;
	for (const key of Object.keys(raw)) {
		if (!ALLOWED_ELICIT_RESULT_KEYS.has(key)) return undefined;
	}
	if (raw._meta !== undefined && !isRecord(raw._meta)) return undefined;
	const action = raw.action;
	if (action !== 'accept' && action !== 'decline' && action !== 'cancel') return undefined;
	if (action === 'decline' || action === 'cancel') {
		if (raw.content !== undefined) return undefined;
		return { action };
	}
	if (request.params.mode === 'url') {
		// A relay `accept` carries no form content (`spec/tasks.md`, "Recording an answer").
		if (raw.content !== undefined) return undefined;
		return { action: 'accept' };
	}
	if (!isRecord(raw.content)) return undefined;
	for (const val of Object.values(raw.content)) {
		if (!isValidElicitContentValue(val)) return undefined;
	}
	const schema = request.params.requestedSchema;
	const required = Array.isArray(schema.required) ? schema.required : [];
	const field = typeof required[0] === 'string' ? required[0] : undefined;
	if (!field) return undefined;
	// Enforce the requested form's exact field set (no unexpected extra keys).
	if (Object.keys(raw.content).length !== 1 || !Object.hasOwn(raw.content, field)) {
		return undefined;
	}
	if (typeof raw.content[field] !== 'boolean') {
		return undefined;
	}
	return { action: 'accept', content: { [field]: raw.content[field] } };
}

function hasApprovalTokenObj(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const err = value.error;
	if (!isRecord(err)) return false;
	const details = err.details;
	return isRecord(details) && Object.hasOwn(details, 'approvalToken');
}

/** Whether `result` carries `error.details.approvalToken` in `structuredContent` or text JSON. */
export function hasApprovalTokenInResult(result: ToolCallResult | undefined): boolean {
	if (!result) return false;
	if (hasApprovalTokenObj(result.structuredContent)) return true;
	if (Array.isArray(result.content)) {
		for (const item of result.content) {
			if (
				item &&
				typeof item === 'object' &&
				item.type === 'text' &&
				typeof item.text === 'string'
			) {
				try {
					if (hasApprovalTokenObj(JSON.parse(item.text) as unknown)) return true;
				} catch {
					// Not JSON text.
				}
			}
		}
	}
	return false;
}

/**
 * Clone `result` with `error.details.approvalToken` removed from both `structuredContent` and any
 * JSON text inside `content[].text` (`spec/tasks.md`, "Asking").
 */
export function stripApprovalTokenFromResult(result: ToolCallResult): ToolCallResult {
	const copy = structuredClone(result);
	const stripObj = (value: unknown): boolean => {
		if (!isRecord(value)) return false;
		const err = value.error;
		if (!isRecord(err)) return false;
		const details = err.details;
		if (!isRecord(details) || !Object.hasOwn(details, 'approvalToken')) return false;
		delete details.approvalToken;
		return true;
	};
	stripObj(copy.structuredContent);
	if (Array.isArray(copy.content)) {
		for (const item of copy.content) {
			if (
				item &&
				typeof item === 'object' &&
				item.type === 'text' &&
				typeof item.text === 'string'
			) {
				try {
					const parsed = JSON.parse(item.text) as unknown;
					if (stripObj(parsed)) {
						item.text = JSON.stringify(parsed);
					}
				} catch {
					// Not JSON text; keep intact.
				}
			}
		}
	}
	return copy;
}

/** `CONFIRMATION_REQUIRED` when a task's confirmation or relay wait expired unanswered. */
export function confirmUnansweredError(commandName: string): CommandError {
	return {
		code: ErrorCodes.CONFIRMATION_REQUIRED,
		message: `'${commandName}' was not confirmed in time`,
		suggestion:
			'No one answered the confirmation in time; start the task again once the person is ready.',
		retryable: false,
		recovery: { kind: 'external' },
		details: { commands: [commandName], reason: 'unanswered' },
	};
}

/** `CONFIRMATION_DECLINED` when a person declined or cancelled confirmation. */
export function confirmDeclinedError(commandName: string): CommandError {
	return {
		code: ErrorCodes.CONFIRMATION_DECLINED,
		message: `The user did not confirm '${commandName}'`,
		suggestion:
			'Do not run this again without asking the user first; the user chose not to proceed.',
		retryable: false,
		recovery: { kind: 'stop' },
		details: { commands: [commandName] },
	};
}

/** Inline `CONFIRMATION_REQUIRED` when a confirm-gated call cannot elicit. */
export function confirmRequiredError(
	command: AnyZodCommandDefinition,
	mode: ConfirmationMode,
	howToAcknowledge: string
): CommandError {
	return {
		code: ErrorCodes.CONFIRMATION_REQUIRED,
		message: `'${command.name}' needs confirmation: ${command.confirmPrompt ?? ''}`,
		suggestion:
			mode === 'enforce'
				? `Make sure the user intends this, then ${howToAcknowledge}.`
				: 'This server accepts only a confirmation from the user: use an MCP client that supports elicitation.',
		retryable: false,
		recovery: { kind: 'external' },
		details: { commands: [command.name] },
	};
}

/** Inline `VALIDATION_ERROR` (`input-not-canonical`) when a confirmation cannot bind input. */
export function confirmInputNotCanonicalError(commandName: string): CommandError {
	return {
		code: ErrorCodes.VALIDATION_ERROR,
		message: 'Confirmation input cannot be encoded as canonical JSON',
		suggestion:
			'Send plain JSON input using only finite numbers representable as exact JSON numbers, then repeat the call.',
		retryable: false,
		details: { commands: [commandName], reason: 'input-not-canonical' },
	};
}

/** Inline `CONFIRMATION_REQUIRED` when a host-verified prompt cannot be sent (no URL mode). */
export function relayUrlRequiredError(commandName: string): CommandError {
	return {
		code: ErrorCodes.CONFIRMATION_REQUIRED,
		message: `'${commandName}' needs a person's confirmation through the host`,
		suggestion: `Use an MCP client that supports URL-mode elicitation: only a person, through the link the host sends, can confirm '${commandName}'.`,
		retryable: false,
		details: { commands: [commandName] },
		recovery: { kind: 'external' },
	};
}

/** Validate and format a `HumanRelay.pendingList` `Pending` refusal (`spec/confirmations.md`). */
export function relayPendingListRefusal(commandName: string, pending: unknown): CommandError {
	if (
		!isRecord(pending) ||
		!isDecisionId(pending.decision) ||
		!isRelayUrl(pending.url) ||
		!isRelayUrl(pending.list)
	) {
		throw new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error');
	}
	const { decision, url, list } = pending;
	return {
		code: ErrorCodes.CONFIRMATION_REQUIRED,
		message: `'${commandName}' needs a person's confirmation through the host`,
		suggestion: `Ask the person to open their pending decisions at ${list} (or this one at ${url}), check that it is decision ${decision} for '${commandName}', and decide there; then send this same call again.`,
		retryable: true,
		recovery: { kind: 'external' },
		details: {
			commands: [commandName],
			reason: 'pending-list',
			decision,
			url,
			list,
		},
	};
}

/** Validate a {@link RelayPrompt} and convert it to a wire URL-mode `TaskInputRequest`. */
export function buildRelayPromptRequest(prompt: unknown): {
	prompt: RelayPrompt;
	request: TaskInputRequest;
} {
	if (
		!isRecord(prompt) ||
		!isRelayUrl(prompt.url) ||
		typeof prompt.message !== 'string' ||
		typeof prompt.state !== 'string' ||
		prompt.state.length === 0
	) {
		throw new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error');
	}
	const validated: RelayPrompt = {
		url: prompt.url,
		message: prompt.message,
		state: prompt.state,
	};
	const elicitationId = createHash('sha256').update(validated.url, 'utf8').digest('base64url');
	return {
		prompt: validated,
		request: {
			method: 'elicitation/create',
			params: {
				mode: 'url',
				message: validated.message,
				url: validated.url,
				elicitationId,
			},
		},
	};
}

/** Prepared relay approval context extras, private evidence and dispatch admission. */
export interface PreparedRelayApproval {
	extra: Record<string, unknown>;
	evidence: RelayEvidence;
	admission: RelayDispatchAdmission;
}

/** Validate a relay `Approved` outcome and build its private evidence and `approvedContext` extras. */
export async function prepareRelayApproval(
	relay: HumanRelay,
	decisionId: unknown,
	call: RelayCall,
	commandName: string,
	digest: string,
	actor: Actor | undefined,
	credsBinding: string,
	validatedCanonical: string
): Promise<PreparedRelayApproval> {
	if (!isDecisionId(decisionId)) {
		throw new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error');
	}
	if (relay.approvedContext !== undefined && typeof relay.approvedContext !== 'function') {
		throw new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error');
	}
	const rawExtra = relay.approvedContext
		? await relay.approvedContext(decisionId, call)
		: undefined;
	const extra: Record<string, unknown> = {};
	if (rawExtra !== undefined) {
		if (!isRecord(rawExtra)) {
			throw new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error');
		}
		for (const [key, value] of Object.entries(rawExtra)) {
			if (!RESERVED_APPROVED_KEYS.has(key)) extra[key] = value;
		}
	}
	return {
		extra,
		evidence: {
			command: commandName,
			inputDigest: digest,
			actor: actorJson(actor),
			credentialsBinding: credsBinding,
			decisionId,
		},
		admission: {
			command: commandName,
			canonical: validatedCanonical,
			canonicalize: canonicalOrUndefined,
		},
	};
}

/** Check whether `capabilities` allows the elicitation mode of `request`. */
export function allowsRequestElicitationMode(
	request: TaskInputRequest,
	capabilities: unknown
): boolean {
	return request.params.mode === 'url'
		? allowsUrlElicitation(capabilities)
		: allowsFormElicitation(capabilities);
}

/**
 * The `INSUFFICIENT_SCOPE` refusal for a task-creating call when no missing scope can be named
 * (whether the resolver returned `'defer'` or `{ missing: [] }`).
 */
export function taskCreationUnconfirmedScope(): CommandError {
	return {
		code: ErrorCodes.INSUFFICIENT_SCOPE,
		message:
			'Could not confirm that this token may start this task with this input; no particular scope is known to be missing',
		suggestion:
			'Check the input for fields the command does not take and values the caller cannot use. Making the same call without a task may give the exact reason, though it can run the command if it is accepted.',
		recovery: { kind: 'external' },
		details: { scopes: [] },
		retryable: false,
	};
}
