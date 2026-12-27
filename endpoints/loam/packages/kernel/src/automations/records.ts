/**
 * @fileoverview Automations' records (phase 7 specification, 13.2; D217, D231, D234; step 16): the tables, the
 * record a person sees, a run's row and its projection as phase 5's `RunV1`, and the limits. The owner decided Q14 (b),
 * that an artifact's event maps constants only, and that the limits are constants, not per-workspace settings.
 *
 * Shared by the browser's `automation-commands` chunk, its executor and the server's wiring; types and pure functions
 * alone, so whichever chunk imports it pays for nothing it does not use.
 */

import type { RunCallSummaryV1, RunV1, ScopeV1 } from '@lushly-dev/loam-sdk';

/** Each person's automations (13.2), one row each, the owner's alone. */
export const AUTOMATION_TABLE = 'automation';
/** Each automation's cursor, open claim, failures in a row and why it is off, apart from its record (14.15). */
export const AUTOMATION_STATE_TABLE = 'automation_state';
/** Monotonic version keys for {@link AUTOMATION_STATE_TABLE}, inserted with `createOnly` to serialize state writes (#4711). */
export const AUTOMATION_STATE_VER_TABLE = 'automation_state_ver';
/** Per-person slot rows (0..49), inserted with `createOnly` to enforce the 50-automation limit across tabs (#4711). */
export const AUTOMATION_SLOT_TABLE = 'automation_slot';
/** Each run, a claim or a miss, by its id: `RunV1.id`. */
export const AUTOMATION_RUN_TABLE = 'automation_run';
/** A claim's `(automation, seq)`, inserted with `createOnly`, so one event runs an automation at most once. */
export const AUTOMATION_RUN_KEY_TABLE = 'automation_run_key';
/** A run's one end, inserted with `createOnly`: a settle or a lapsed claim's interruption, whichever writes first. */
export const AUTOMATION_RUN_END_TABLE = 'automation_run_end';
/** Each person's runs, oldest first, which retention prunes past {@link AUTOMATION_LIMITS}' `runs`. */
export const AUTOMATION_RUNS_HEAD_TABLE = 'automation_runs_head';
/**
 * A deleted automation's taint, kept by the store for its delete's undo (13.4): `{ id, workspace, owner, taintSources,
 * deletedAt }`, the owner's newest 50, removed once restored. No caller names a taint; an undo names the record.
 */
export const AUTOMATION_DELETED_TABLE = 'automation_deleted';

/** Phase 7's figures (13.2), constants by the owner's answer to Q14 (b): no workspace configures them. */
export const AUTOMATION_LIMITS = Object.freeze({
	/** Each person holds at most this many (`AUTOMATION_LIMIT`). */
	perPerson: 50,
	/** `inputMapping`'s keys. */
	mappingKeys: 32,
	/** A constant's JSON. */
	constantBytes: 1024,
	/** A title's characters. */
	titleChars: 80,
	/** A claim's lease: four times `HANDLER_CALL_TIMEOUT_MS`, so a call in flight ends before its lease does. */
	leaseMs: 120_000,
	/** Failures in a row that turn an automation off (`disabledReason: 'failing'`). */
	failures: 5,
	/** Each person's newest runs kept. */
	runs: 1000,
	/** Events one claim reads past the cursor for one automation before it stops and moves the cursor. */
	scan: 500,
	/** The hosted lane's poll while an executor holds automations, since another device's publish posts no channel. */
	pollMs: 30_000,
});

/** `aut_` and 20 base-32 characters, as an artifact's id is made (5.1). */
export const AUTOMATION_ID = /^aut_[a-z2-7]{20}$/;
/** A run's id, as phase 5's runs are: `run_` and 16 hexadecimal characters. */
export const AUTOMATION_RUN_ID = /^run_[0-9a-f]{16}$/;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** `aut_` and 20 base-32 characters from `next`. */
export function automationId(next: () => number): string {
	let out = 'aut_';
	for (let i = 0; i < 20; i++) out += BASE32[Math.floor(next() * 32) & 31];
	return out;
}

/** `run_` and 16 hexadecimal characters from `next`. */
export function automationRunId(next: () => number): string {
	let out = 'run_';
	for (let i = 0; i < 16; i++) out += (Math.floor(next() * 16) & 15).toString(16);
	return out;
}

/** One entry of `inputMapping` (13.2): a pointer into the payload, or a constant. */
export type AutomationMappingV1 = { event: string } | { value: unknown };

/** An automation as its owner reads it (13.2's `AutomationV1`). */
export interface AutomationV1 {
	id: string;
	owner: string;
	title?: string;
	trigger: { app: string; event: string };
	action: { instance: string; command: string; artifact?: string };
	inputMapping: Record<string, AutomationMappingV1>;
	enabled: boolean;
	createdAt: number;
	updatedAt: number;
	disabledReason?: 'failing' | 'revoked';
	/** The automation's own most recent run, so settings never loses it past a 100-run global slice (#4711). */
	lastRun?: { state: AutomationRunStateV1; at: number };
	/** True once the owner's failing notice has been written; absent while the executor still needs to send it (#4711). */
	failingNotified?: true;
	taintSources: string[];
}

/** The stored record: {@link AutomationV1} without its state, which {@link AutomationStateV1} keeps. */
export interface StoredAutomationV1
	extends Omit<AutomationV1, 'enabled' | 'disabledReason' | 'lastRun' | 'failingNotified'> {
	workspace: string;
	/** Whether the trigger's app was an artifact's at create (Q14 (b)); a run checks the event's own `source` again. */
	triggerArtifact?: string;
	/** The slot (0..49) in {@link AUTOMATION_SLOT_TABLE} held by this automation (#4711). */
	slot?: number;
}

/**
 * An automation's state, its own row, so a claim or a settle never writes the record. A delete does race with them: each
 * write takes the next `version`'s row in {@link AUTOMATION_STATE_VER_TABLE}, a delete too, so only the first of two
 * lands. A delete that loses reads again and retries, then is refused `AUTOMATION_BUSY`; a claim that loses claims
 * nothing, and a settle that loses reads again, ending its run alone once the automation is gone.
 */
export interface AutomationStateV1 {
	id: string;
	workspace: string;
	owner: string;
	/** Monotonic write version checked via {@link AUTOMATION_STATE_VER_TABLE} (#4711). */
	version?: number;
	/** The last `seq` of the owner's stream it has passed. */
	cursor: number;
	/** Runs that failed in a row; a done run sets it to 0. */
	failures: number;
	disabledReason?: 'failing' | 'revoked';
	/** Set once the owner's failing notice was written (#4711). */
	failingNotified?: true;
	/** The automation's own most recent run (#4711). */
	lastRun?: { state: AutomationRunStateV1; at: number };
	/** The claim not yet ended, which a claim reads instead of listing the runs. */
	open?: { run: string; seq: number; leaseUntil: number };
	/** Set by its first claim or miss, so `ifNoRun` (its create's undo, 13.4) refuses however old the run. */
	ran?: true;
}

export type AutomationRunStateV1 = 'claimed' | 'done' | 'failed' | 'interrupted' | 'missed';

/** A run's row (13.2): a claim, which a settle or an interruption ends, or a miss. */
export interface AutomationRunRowV1 {
	/** The run's id. */
	id: string;
	workspace: string;
	person: string;
	automation: string;
	/** The event's `seq` in the owner's stream; for a miss, the cursor it moved to. Never shown. */
	seq: number;
	/** The event's id, `null` for a miss. */
	event: string | null;
	missed?: number;
	executor: string;
	state: AutomationRunStateV1;
	leaseUntil: number;
	scope: ScopeV1;
	/** The action's command, as the run reads it. */
	command: string;
	call?: RunCallSummaryV1;
	errorCode?: string;
	taintSources: string[];
	startedAt: number;
	updatedAt: number;
	finishedAt?: number;
}

/** What a claim hands the executor (13.2): the event, which no command shows, for this run alone. */
export interface AutomationClaimV1 {
	automation: string;
	run: string;
	event: {
		id: string;
		at: number;
		scope: ScopeV1;
		payload: Record<string, unknown>;
		source: 'deployment' | 'host' | 'artifact';
		artifact?: string;
	};
}

/** `automation-claim`'s input (13.2), with what the executor knows of revocation and its own instances. */
export interface AutomationClaimInputV1 {
	executor: string;
	/** The owner's automations whose action's instance is loaded in this kernel. */
	automations: string[];
	/**
	 * Ask only whether any of these has something to claim, writing nothing: the answer's `pending` (#5991). `automations`
	 * is empty beside it, so a server from before this field claims nothing and answers no `pending`.
	 */
	check?: string[];
	/** Versions revoked: their events are passed over, the cursor moving past them with no run. */
	revoked?: Array<{ artifact: string; version: number }>;
	/** Automations whose action's instance runs a revoked version: turned off, `disabledReason: 'revoked'`. */
	disable?: string[];
	/** Failing automations whose owner notice was written: marks `failingNotified: true` on their state (#4711). */
	notified?: string[];
}

/** `automation-settle`'s input (13.2). */
export interface AutomationSettleInputV1 {
	executor: string;
	run: string;
	state: 'done' | 'failed';
	call: RunCallSummaryV1 | null;
	errorCode?: string;
}

/** `automation-settle`'s answer: whether the run's end turned its automation off. */
export interface AutomationSettledV1 {
	state: 'done' | 'failed';
	disabled?: 'failing';
}

/** What the browser's `automation-create` checked and the store writes (13.2), with the server on the hosted lane. */
export interface AutomationWriteV1 {
	title?: string;
	trigger: { app: string; event: string };
	action: { instance: string; command: string; artifact?: string };
	inputMapping: Record<string, AutomationMappingV1>;
	taintSources: string[];
	triggerArtifact?: string;
	/** A deleted automation of the owner's whose kept taint this create takes back: its delete's undo (13.4). */
	restore?: string;
}

/** The record its owner reads, from the stored row and its state. */
export function shownAutomation(
	row: StoredAutomationV1,
	state: AutomationStateV1 | null | undefined
): AutomationV1 {
	return {
		id: row.id,
		owner: row.owner,
		...(row.title !== undefined ? { title: row.title } : {}),
		trigger: { ...row.trigger },
		action: { ...row.action },
		inputMapping: structuredClone(row.inputMapping),
		enabled: state?.disabledReason === undefined,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		...(state?.disabledReason !== undefined ? { disabledReason: state.disabledReason } : {}),
		...(state?.lastRun !== undefined ? { lastRun: { ...state.lastRun } } : {}),
		...(state?.disabledReason === 'failing' && state.failingNotified
			? { failingNotified: true as const }
			: {}),
		taintSources: [...row.taintSources],
	};
}

/** The taint of an automation read: the union of the records' `taintSources` (13.2). */
export const automationTaint = (
	records: readonly Pick<AutomationV1, 'taintSources'>[]
): string[] => [...new Set(records.flatMap((record) => record.taintSources))];

const RUN_STATE: Record<AutomationRunStateV1, RunV1['state']> = {
	claimed: 'running',
	done: 'done',
	failed: 'failed',
	interrupted: 'failed',
	missed: 'failed',
};

/**
 * A run as phase 5's `RunV1` (13.2): its kind `automation`, its actor `automation:<id>`, no session or turn, a budget of
 * one call, its one call, and the run's own codes: `AUTOMATION_INTERRUPTED` and `AUTOMATION_MISSED` among them.
 */
export function projectAutomationRun(row: AutomationRunRowV1): RunV1 {
	const code =
		row.state === 'interrupted'
			? 'AUTOMATION_INTERRUPTED'
			: row.state === 'missed'
				? 'AUTOMATION_MISSED'
				: row.errorCode;
	return {
		id: row.id,
		kind: 'automation',
		state: RUN_STATE[row.state],
		actor: `automation:${row.automation}`,
		person: row.person,
		session: '',
		turn: 0,
		scope: { ...row.scope },
		sharedProjects: [],
		budget: { calls: 1, rounds: 0, inputTokens: 0, outputTokens: 0, seconds: 0 },
		spent: { calls: row.call ? 1 : 0, rounds: 0, inputTokens: 0, outputTokens: 0, seconds: 0 },
		calls: row.call ? [{ ...row.call }] : [],
		taintSources: [...row.taintSources],
		startedAt: row.startedAt,
		updatedAt: row.updatedAt,
		...(row.finishedAt !== undefined ? { finishedAt: row.finishedAt } : {}),
		...(code !== undefined && row.state !== 'done' ? { errorCode: code } : {}),
		automation: {
			id: row.automation,
			event: row.event,
			...(row.missed !== undefined ? { missed: row.missed } : {}),
		},
	};
}
