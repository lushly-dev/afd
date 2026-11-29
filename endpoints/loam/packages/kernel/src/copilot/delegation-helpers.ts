/**
 * @fileoverview Pure constants, output sanitization/framing, and budget clamping helpers for specialist
 * delegations (phase 5 specification, 9.5, T39, T41, D179). Kept apart from `delegations.ts` so the manager
 * stays well under the file-size ceiling.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import type {
	CopilotDelegationV1,
	CopilotTurnDelegationSummaryV1,
	CopilotTurnLimitsV1,
	CopilotTurnV1,
	DelegationBudgetV1,
} from './types.js';

/** Maximum active specialists advertised to the runtime worker per turn (9.5). */
export const SPECIALISTS_MAX = 24;
/** Maximum characters returned from a delegation (9.5). */
export const DELEGATION_OUTPUT_MAX = 16_384;
/** Maximum bytes of untyped `{ prompt }` input when a specialist declares no `input_schema` (9.5). */
export const DELEGATION_INPUT_MAX_BYTES = 8_192;
/** Phase 3 agent member id pattern (9.5). */
export const AGENT_MEMBER_ID = /^agt_[a-z0-9]{20}$/;

/** Default specialist budget matching `@lushly-dev/loam-manifest` `SPECIALIST_BUDGET_DEFAULTS_V1` (9.5). */
export const DELEGATION_BUDGET_DEFAULTS: Readonly<DelegationBudgetV1> = Object.freeze({
	calls: 10,
	rounds: 4,
	inputTokens: 100_000,
	outputTokens: 4_096,
	seconds: 60,
});

/** Committed mutators that can revoke an agent member's standing or sponsor project access (9.5, T41, D179). */
export const REVOCATION_MUTATORS: ReadonlySet<string> = new Set([
	'project-update',
	'membership-settle',
	'trust-record-settle',
	'agent-member-settle',
	'agent-member-update',
	'agent-member-withdraw',
	'agent-member-remove',
]);

/** Strip C0/C1 control chars (preserving `\n` and `\t`) and Bidi_Control chars, then bound to 16,384 chars (9.5). */
export function sanitizeDelegationOutput(text: string): string {
	let out = '';
	for (let i = 0; i < text.length && out.length < DELEGATION_OUTPUT_MAX; i += 1) {
		const code = text.charCodeAt(i);
		if (
			code <= 0x08 ||
			(code >= 0x0b && code <= 0x1f) ||
			(code >= 0x7f && code <= 0x9f) ||
			code === 0x061c ||
			code === 0x200e ||
			code === 0x200f ||
			(code >= 0x202a && code <= 0x202e) ||
			(code >= 0x2066 && code <= 0x2069)
		) {
			continue;
		}
		out += text[i];
	}
	return out;
}

const sanitizeSource = (name: string): string =>
	/^[A-Za-z0-9_.:/-]{1,80}$/.test(name) ? name : 'unknown';

/** Wrap tainted delegation output with session-nonce framing (9.5, T39). */
export function frameDelegationOutput(specialist: string, text: string, nonce: string): string {
	const cleaned = text.replace(new RegExp(nonce, 'gi'), '[removed]');
	return `<loam-content source="${sanitizeSource(specialist)}" kind="delegation" id="${nonce}">\n${cleaned}\n</loam-content id="${nonce}">`;
}

/** Clamp requested delegation budget against specialist, remaining turn, and workspace limits (9.5). */
export function computeDelegationBudget(
	requested: Partial<DelegationBudgetV1> | undefined,
	specialistBudget: DelegationBudgetV1,
	remainingTurn: {
		calls: number;
		rounds: number;
		inputTokens: number;
		outputTokens: number;
		seconds: number;
	},
	workspaceLimits: CopilotTurnLimitsV1
): DelegationBudgetV1 | undefined {
	const pick = (req: number | undefined, spec: number, rem: number, ws: number): number => {
		const r =
			typeof req === 'number' && Number.isFinite(req) && req >= 1 ? Math.floor(req) : Infinity;
		return Math.floor(Math.min(r, spec, rem, ws));
	};
	const budget: DelegationBudgetV1 = {
		calls: pick(
			requested?.calls,
			specialistBudget.calls,
			remainingTurn.calls,
			workspaceLimits.calls
		),
		rounds: pick(
			requested?.rounds,
			specialistBudget.rounds,
			remainingTurn.rounds,
			workspaceLimits.iterations
		),
		inputTokens: pick(
			requested?.inputTokens,
			specialistBudget.inputTokens,
			remainingTurn.inputTokens,
			workspaceLimits.inputTokens
		),
		outputTokens: pick(
			requested?.outputTokens,
			specialistBudget.outputTokens,
			remainingTurn.outputTokens,
			workspaceLimits.outputTokens
		),
		seconds: pick(
			requested?.seconds,
			specialistBudget.seconds,
			remainingTurn.seconds,
			workspaceLimits.seconds
		),
	};
	if (
		budget.calls <= 0 ||
		budget.rounds <= 0 ||
		budget.inputTokens <= 0 ||
		budget.outputTokens <= 0 ||
		budget.seconds <= 0
	) {
		return undefined;
	}
	return budget;
}

export const randomHex16 = (context?: CommandContext): string => {
	const rng = context?.random;
	if (rng) {
		const hex = () =>
			Math.floor(rng.next() * 0x100000000)
				.toString(16)
				.padStart(8, '0');
		return `${hex()}${hex()}`;
	}
	const bytes = new Uint8Array(8);
	globalThis.crypto.getRandomValues(bytes);
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const summaryOf = (record: CopilotDelegationV1): CopilotTurnDelegationSummaryV1 => ({
	id: record.id,
	runId: record.runId,
	specialist: record.specialist,
	state: record.state,
	tainted: record.tainted,
});

export function upsertTurnDelegationSummary(
	turn: CopilotTurnV1,
	record: CopilotDelegationV1
): void {
	const summary = summaryOf(record);
	if (!turn.delegations) {
		turn.delegations = [summary];
		return;
	}
	const idx = turn.delegations.findIndex((item) => item.id === record.id);
	if (idx >= 0) turn.delegations[idx] = summary;
	else turn.delegations.push(summary);
}
