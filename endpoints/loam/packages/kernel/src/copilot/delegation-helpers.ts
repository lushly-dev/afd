/**
 * @fileoverview Pure constants, output sanitization/framing, and budget clamping helpers for specialist
 * delegations (phase 5 specification, 9.5, T39, T41, D179). Kept apart from `delegations.ts` so the manager
 * stays well under the file-size ceiling.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { AppSpecialistRuntimeV1 } from '../apps-runtime.js';
import type { AgentMemberV1, ScopeV1 } from '../scope/records.js';
import type { CopilotDeps } from './deps.js';
import type {
	CopilotDelegationV1,
	CopilotTurnDelegationSummaryV1,
	CopilotTurnLimitsV1,
	CopilotTurnV1,
	DelegationBudgetV1,
	SpecialistDescriptorV1,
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
	calls: 100,
	rounds: 40,
	inputTokens: 2_000_000,
	outputTokens: 65_536,
	seconds: 1_200,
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
	// An app the owner turns off or no longer trusts takes its specialists with it, and so does one whose server no longer
	// answers or offers their commands (#5634).
	'workspace-app-set',
	'app-instance-refresh',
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

/** What a whole turn may write (4.4): `outputTokens` bounds one model request, so a turn's is that for each round. */
export const turnOutputMax = ({
	outputTokens,
	iterations,
}: Pick<CopilotTurnLimitsV1, 'outputTokens' | 'iterations'>): number => outputTokens * iterations;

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
			turnOutputMax(workspaceLimits)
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

/** Validate specialist input against compiled schema or untyped `{ prompt }` contract (9.5). */
export function validateSpecialistInput(
	specialist: AppSpecialistRuntimeV1,
	rawInput: unknown,
	fail: (
		code: Parameters<CopilotDeps['kit']['kernelFailure']>[0],
		message: string,
		suggestion: string,
		retryable?: boolean
	) => CommandResult<never>
): { ok: true; value: Record<string, unknown> } | { ok: false; error: CommandResult<never> } {
	const value = rawInput === undefined ? {} : rawInput;
	if (specialist.validateInput) {
		const checked = specialist.validateInput(value);
		if (!checked.ok) {
			return {
				ok: false,
				error: fail(
					'VALIDATION_ERROR',
					`Input for specialist '${specialist.qualifiedId}' failed validation: ${checked.message}`,
					'Pass an input object matching the specialist input_schema'
				),
			};
		}
		return { ok: true, value: checked.value };
	}
	const proto =
		value !== null && typeof value === 'object' && !Array.isArray(value)
			? Object.getPrototypeOf(value)
			: undefined;
	if (proto !== Object.prototype && proto !== null) {
		return {
			ok: false,
			error: fail(
				'VALIDATION_ERROR',
				`Input for specialist '${specialist.qualifiedId}' must be an object`,
				'Pass { "prompt": "..." }'
			),
		};
	}
	const rec = value as Record<string, unknown>;
	const keys = Object.keys(rec);
	const prompt = rec.prompt;
	if (
		keys.length !== 1 ||
		keys[0] !== 'prompt' ||
		typeof prompt !== 'string' ||
		prompt.trim().length === 0
	) {
		return {
			ok: false,
			error: fail(
				'VALIDATION_ERROR',
				`Input for untyped specialist '${specialist.qualifiedId}' must be { "prompt": "<non-empty string>" } with no extra keys`,
				'Pass { "prompt": "..." }'
			),
		};
	}
	const normalized = { prompt };
	const encoded = new TextEncoder().encode(JSON.stringify(normalized));
	if (encoded.length > DELEGATION_INPUT_MAX_BYTES) {
		return {
			ok: false,
			error: fail(
				'VALIDATION_ERROR',
				`Input for specialist '${specialist.qualifiedId}' exceeds ${DELEGATION_INPUT_MAX_BYTES} bytes`,
				'Shorten the delegated prompt or input'
			),
		};
	}
	return { ok: true, value: normalized };
}

/** Continuation note appended to a resumed parent turn when one of its waiting child delegations was stopped via `run-stop` (9.8). */
export function stoppedDelegationContinuation(specialist: string): string {
	const payload = JSON.stringify({
		success: false,
		error: {
			code: 'COPILOT_STOPPED',
			message: 'The delegation was stopped by the user',
		},
	});
	return `\n[Loam] Specialist ${specialist} finished (stopped):\n${payload}`;
}

/** Synchronously cancel one active delegation record in memory for `run-stop`, capturing its live elapsed seconds and pending ids (9.8). */
export function cancelActiveDelegationForRunStop<
	A extends {
		record: CopilotDelegationV1;
		controller: AbortController;
		revoked: boolean;
		settled: boolean;
		stoppedByRunStop?: boolean;
		timer?: ReturnType<typeof setTimeout>;
		startedMs: number;
		priorElapsedMs: number;
		pending: Map<string, number>;
		settlingPromise?: Promise<unknown>;
		turnHandle: { turn: CopilotTurnV1 };
		onSettled?: (
			record: CopilotDelegationV1,
			output: string | undefined,
			framedOutput: string | undefined
		) => void;
	},
>(
	active: A,
	stopReason: 'user-stopped' | 'parent-stopped',
	now: number,
	activeBySession: Map<string, A>,
	activeById: Map<string, A>
): { pendingIds: string[]; record: CopilotDelegationV1; waitSettling?: Promise<unknown> } {
	const priorSettling = active.settlingPromise;
	active.stoppedByRunStop = true;
	active.revoked = true;
	active.settled = true;
	if (active.timer) clearTimeout(active.timer);
	const pendingIds = [...active.pending.keys()];
	active.pending.clear();
	const elapsedMs = active.priorElapsedMs + Math.max(0, now - active.startedMs);
	active.record.spent.seconds = Number((elapsedMs / 1000).toFixed(3));
	active.record.state = 'stopped';
	active.record.stopReason = stopReason;
	active.record.finishedAt = now;
	upsertTurnDelegationSummary(active.turnHandle.turn, active.record);
	if (activeBySession.get(active.record.session) === active) {
		activeBySession.delete(active.record.session);
	}
	activeById.delete(active.record.id);
	active.settlingPromise = Promise.resolve({
		ok: false,
		state: 'stopped',
		tainted: active.record.tainted,
		error: {
			code: 'COPILOT_STOPPED',
			message:
				stopReason === 'parent-stopped'
					? 'Parent turn stopped'
					: 'The delegation was stopped by the user',
		},
	});
	if (!active.controller.signal.aborted) active.controller.abort('COPILOT_STOPPED');
	const snapshot = structuredClone(active.record);
	active.onSettled?.(snapshot, undefined, undefined);
	return {
		pendingIds,
		record: snapshot,
		...(priorSettling ? { waitSettling: priorSettling } : {}),
	};
}

interface WaitingDelegationLike {
	record: CopilotDelegationV1;
	directTurn: boolean;
	pending: Map<string, number>;
	stopped?: boolean;
	settling?: Promise<unknown>;
}

/** Synchronously cancel one active/waiting delegation in memory for `run-stop` (9.8). */
export function stopOneDelegationForRunStop<
	A extends Parameters<typeof cancelActiveDelegationForRunStop>[0] & { parentRun?: string },
	W extends WaitingDelegationLike,
>(
	maps: {
		activeBySession: Map<string, A>;
		activeById: Map<string, A>;
		waitingBySession: Map<string, W[]>;
	},
	delegationId: string | undefined,
	sessionId: string,
	seq: number,
	now: number
): {
	directTurn: boolean;
	pendingIds: string[];
	record?: CopilotDelegationV1;
	specialist?: string;
	waitSettling?: Promise<unknown>;
	commitWaitingStop?: () => void;
	rollbackWaitingStop?: () => void;
} {
	const { activeBySession, activeById, waitingBySession } = maps;
	// When `delegationId` is given, match strictly across `activeById` then `waitingBySession`;
	// NEVER fall back to stopping an arbitrary sibling active delegation in the same turn!
	const active =
		delegationId !== undefined
			? activeById.get(delegationId)
			: activeBySession.get(sessionId)?.record.turn === seq
				? activeBySession.get(sessionId)
				: undefined;
	if (active) {
		const directTurn = active.parentRun === undefined;
		const stopped = cancelActiveDelegationForRunStop(
			active,
			'user-stopped',
			now,
			activeBySession,
			activeById
		);
		return {
			directTurn,
			pendingIds: stopped.pendingIds,
			record: stopped.record,
			specialist: stopped.record.specialist,
			...(stopped.waitSettling ? { waitSettling: stopped.waitSettling } : {}),
		};
	}
	const list = waitingBySession.get(sessionId);
	if (list) {
		const idx = list.findIndex((item) =>
			delegationId !== undefined ? item.record.id === delegationId : item.record.turn === seq
		);
		const held = idx >= 0 ? list[idx] : undefined;
		if (held) {
			// Keep `held` in `waitingBySession` (with its `'waiting'` record intact) until durable stop
			// writes succeed, so a write error leaves it eligible to expire/resume with the parent turn.
			const prevStopped = held.stopped;
			held.stopped = true;
			const stoppedRecord: CopilotDelegationV1 = {
				...structuredClone(held.record),
				state: 'stopped',
				stopReason: 'user-stopped',
				finishedAt: now,
			};
			return {
				directTurn: held.directTurn,
				pendingIds: [...held.pending.keys()],
				record: stoppedRecord,
				specialist: held.record.specialist,
				...(held.settling ? { waitSettling: held.settling } : {}),
				commitWaitingStop: () => {
					const currentList = waitingBySession.get(sessionId);
					if (currentList) {
						const pos = currentList.indexOf(held);
						if (pos >= 0) currentList.splice(pos, 1);
						if (currentList.length === 0) waitingBySession.delete(sessionId);
					}
					held.stopped = true;
					held.record.state = 'stopped';
					held.record.stopReason = 'user-stopped';
					held.record.finishedAt = now;
				},
				rollbackWaitingStop: () => {
					if (prevStopped === undefined) delete held.stopped;
					else held.stopped = prevStopped;
				},
			};
		}
	}
	return { directTurn: false, pendingIds: [] };
}

/** Synchronously cancel all active/waiting delegations of a turn in memory for `run-stop` (9.8). */
export function stopTurnDelegationsForRunStopWith<
	A extends Parameters<typeof cancelActiveDelegationForRunStop>[0],
	W extends WaitingDelegationLike,
>(
	maps: {
		activeBySession: Map<string, A>;
		activeById: Map<string, A>;
		waitingBySession: Map<string, W[]>;
	},
	sessionId: string,
	seq: number,
	now: number
): { childSnapshots: Map<string, CopilotDelegationV1>; waitSettling: Promise<unknown>[] } {
	const { activeBySession, activeById, waitingBySession } = maps;
	const childSnapshots = new Map<string, CopilotDelegationV1>();
	const waitSettling: Promise<unknown>[] = [];
	const active = activeBySession.get(sessionId);
	if (active && active.record.turn === seq) {
		const stopped = cancelActiveDelegationForRunStop(
			active,
			'parent-stopped',
			now,
			activeBySession,
			activeById
		);
		childSnapshots.set(stopped.record.id, stopped.record);
		if (stopped.waitSettling) waitSettling.push(stopped.waitSettling);
	}
	const list = waitingBySession.get(sessionId);
	if (list) {
		const keep: W[] = [];
		for (const held of list) {
			if (held.record.turn === seq) {
				held.stopped = true;
				held.record.state = 'stopped';
				held.record.stopReason = 'parent-stopped';
				held.record.finishedAt = now;
				childSnapshots.set(held.record.id, structuredClone(held.record));
				if (held.settling) waitSettling.push(held.settling);
			} else {
				keep.push(held);
			}
		}
		if (keep.length > 0) waitingBySession.set(sessionId, keep);
		else waitingBySession.delete(sessionId);
	}
	return { childSnapshots, waitSettling };
}

/** Whether an app or pack specialist is visible in `scope` (9.5, 9.6). */
export function isSpecialistVisibleInScope(
	deps: Pick<CopilotDeps, 'canOpenApp' | 'projectSlugOf'>,
	specialist: AppSpecialistRuntimeV1,
	scope: ScopeV1
): boolean {
	if (!specialist.pack) {
		return deps.canOpenApp?.(specialist.instance, scope.project) !== false;
	}
	if (!specialist.pack.enabled) return false;
	if (scope.project !== undefined) {
		if (!specialist.pack.scopeLevels.includes('project')) return false;
		if (specialist.pack.projects !== undefined) {
			const slug = deps.projectSlugOf?.(scope.project);
			return (
				specialist.pack.projects.includes(scope.project) ||
				(slug !== undefined && specialist.pack.projects.includes(slug))
			);
		}
		return true;
	}
	return specialist.pack.scopeLevels.includes('workspace');
}

/** Verify live tool ownership, readiness, and scope pin for a specialist tool (9.5, 9.6, T42). */
export function isPinnedToolLiveWith(
	deps: Pick<CopilotDeps, 'instanceOf' | 'ownerOf' | 'isAppReady' | 'canOpenApp'>,
	specialist: AppSpecialistRuntimeV1,
	name: string,
	scope: ScopeV1
): boolean {
	if (!specialist.pack) {
		return deps.instanceOf(name) === specialist.instance;
	}
	const pin = specialist.pack.pinnedTools.find((entry) => entry.tool === name);
	if (!pin) return false;
	const owner = deps.ownerOf?.(name);
	if (!owner || owner.instance !== pin.instance || owner.app !== pin.app) return false;
	if (deps.isAppReady?.(pin.instance) === false) return false;
	if (deps.canOpenApp?.(pin.instance, scope.project) === false) return false;
	return true;
}

/** All eligible app and pack specialists for `scope`, app before pack, sorted deterministically and capped at 24. */
export function eligibleAppSpecialistsWith(
	deps: Pick<CopilotDeps, 'specialists' | 'canOpenApp' | 'projectSlugOf'>,
	scope: ScopeV1
): AppSpecialistRuntimeV1[] {
	const raw = deps.specialists?.() ?? [];
	const open = raw.filter((specialist) => isSpecialistVisibleInScope(deps, specialist, scope));
	open.sort(
		(a, b) =>
			Number(Boolean(a.pack)) - Number(Boolean(b.pack)) ||
			(a.qualifiedId < b.qualifiedId ? -1 : a.qualifiedId > b.qualifiedId ? 1 : 0)
	);
	return open.slice(0, SPECIALISTS_MAX);
}

export function descriptorsForWith(
	deps: Pick<CopilotDeps, 'specialists' | 'canOpenApp' | 'projectSlugOf'>,
	scope: ScopeV1,
	maxCount = SPECIALISTS_MAX
): SpecialistDescriptorV1[] {
	return eligibleAppSpecialistsWith(deps, scope)
		.slice(0, Math.min(maxCount, SPECIALISTS_MAX))
		.map((specialist) => ({
			qualifiedId: specialist.qualifiedId,
			title: specialist.title,
			description: specialist.description,
			...(specialist.inputSchema !== undefined ? { inputSchema: specialist.inputSchema } : {}),
			budget: { ...specialist.budget },
		}));
}

export function findSpecialistWith(
	deps: Pick<CopilotDeps, 'specialists' | 'canOpenApp' | 'projectSlugOf'>,
	qualifiedId: string,
	scope: ScopeV1
): AppSpecialistRuntimeV1 | undefined {
	const raw = deps.specialists?.() ?? [];
	const found = raw.find((item) => item.qualifiedId === qualifiedId);
	if (!found) return undefined;
	if (!isSpecialistVisibleInScope(deps, found, scope)) return undefined;
	return found;
}

/** Validate Phase 3 agent-member admission rules (9.5, T41, #2772). */
export function admitAgentMemberWith(
	deps: Pick<CopilotDeps, 'agentMemberOf' | 'allows' | 'kit'>,
	fail: (
		code: Parameters<CopilotDeps['kit']['kernelFailure']>[0],
		message: string,
		suggestion: string,
		retryable?: boolean
	) => CommandResult<never>,
	agentMemberId: string,
	person: string,
	scope: ScopeV1
): { ok: true; agent: AgentMemberV1 } | { ok: false; error: CommandResult<never> } {
	if (!AGENT_MEMBER_ID.test(agentMemberId)) {
		return {
			ok: false,
			error: fail(
				'AGENT_SPONSOR_MISMATCH',
				'The agent member is not active or not sponsored by you',
				'List active agent members you sponsor with agent-member-list'
			),
		};
	}
	const agent = deps.agentMemberOf?.(agentMemberId);
	if (agent?.status !== 'active' || agent.sponsor !== person) {
		return {
			ok: false,
			error: fail(
				'AGENT_SPONSOR_MISMATCH',
				'The agent member is not active or not sponsored by you',
				'List active agent members you sponsor with agent-member-list'
			),
		};
	}
	const actor = { kind: 'agent' as const, id: agent.id, onBehalfOf: agent.sponsor };
	if (deps.allows?.(actor, scope) === false) {
		return { ok: false, error: deps.kit.projectNotFound() };
	}
	return { ok: true, agent };
}

export function checkAgentLiveWith(
	deps: Pick<CopilotDeps, 'agentMemberOf' | 'allows'>,
	agentMember: string | undefined,
	sponsor: string | undefined,
	scope: ScopeV1
): 'agent-suspended' | 'sponsor-access-lost' | undefined {
	if (!agentMember || !sponsor) return undefined;
	const agent = deps.agentMemberOf?.(agentMember);
	if (agent?.status !== 'active' || agent.sponsor !== sponsor) return 'agent-suspended';
	const actor = { kind: 'agent' as const, id: agent.id, onBehalfOf: agent.sponsor };
	if (deps.allows?.(actor, scope) === false) return 'sponsor-access-lost';
	return undefined;
}

/** Why a delegation may no longer run: its agent member's standing, or a specialist its app or pack no longer has. */
export type RevokedReason = 'agent-suspended' | 'sponsor-access-lost' | 'specialist-removed';

/** The code a delegation that ended without an answer gives the agent that asked for it (9.5). */
export const endedCodeOf = (
	{ limitReason, stopReason }: CopilotDelegationV1,
	errorCode: string | undefined,
	otherwise: string
): string =>
	limitReason ??
	errorCode ??
	(stopReason === 'sponsor-access-lost'
		? 'PROJECT_NOT_FOUND'
		: stopReason === 'specialist-removed'
			? 'SPECIALIST_NOT_FOUND'
			: otherwise);

export function checkDelegationLiveWith(
	deps: Pick<
		CopilotDeps,
		'agentMemberOf' | 'allows' | 'specialists' | 'canOpenApp' | 'projectSlugOf'
	>,
	record: CopilotDelegationV1
): RevokedReason | undefined {
	return (
		checkAgentLiveWith(deps, record.agentMember, record.sponsor, record.scope) ??
		(findSpecialistWith(deps, record.specialist, record.scope) ? undefined : 'specialist-removed')
	);
}

export function checkResumeAccessWith(
	deps: Parameters<typeof checkDelegationLiveWith>[0] & Pick<CopilotDeps, 'person'>,
	record: CopilotDelegationV1
): RevokedReason | 'session-changed' | undefined {
	if (deps.person() !== record.person) return 'session-changed';
	const reason = checkDelegationLiveWith(deps, record);
	if (reason) return reason;
	if (deps.allows?.({ kind: 'human' as const, id: record.person }, record.scope) === false) {
		return 'sponsor-access-lost';
	}
	return undefined;
}
