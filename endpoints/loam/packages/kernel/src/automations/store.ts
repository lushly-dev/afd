/**
 * @fileoverview Automations' store operations (phase 7 specification, 13.2; D217, D231; step 16): the same on every
 * lane, run by the browser's kernel against its own store on the local and desktop lanes and by the server's on the
 * hosted lane. Each takes the person from its caller, never from an input, and reads and writes that person's rows
 * alone, so no operation answers anything of another person's stream.
 *
 * What stops an event running an automation twice is the claim: a row keyed by `(automation, seq)` inserted with
 * `createOnly` in the batch that writes the run. What decides a run's end is one row, `automation_run_end`, inserted
 * with `createOnly` by a settle or by a lapsed claim's interruption, whichever writes first; the other conflicts and
 * changes nothing. The cursor only moves forward, as `max(cursor, seq)`.
 */

import type { ScopeV1 } from '@lushly-dev/loam-sdk';
import { type DataAdapter, runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import {
	AUTOMATION_DELETED_TABLE,
	AUTOMATION_LIMITS,
	AUTOMATION_RUN_END_TABLE,
	AUTOMATION_RUN_KEY_TABLE,
	AUTOMATION_RUN_TABLE,
	AUTOMATION_RUNS_HEAD_TABLE,
	AUTOMATION_SLOT_TABLE,
	AUTOMATION_STATE_TABLE,
	AUTOMATION_STATE_VER_TABLE,
	AUTOMATION_TABLE,
	type AutomationClaimInputV1,
	type AutomationClaimV1,
	type AutomationRunRowV1,
	type AutomationSettledV1,
	type AutomationSettleInputV1,
	type AutomationStateV1,
	type AutomationV1,
	type AutomationWriteV1,
	automationId,
	automationRunId,
	type StoredAutomationV1,
	shownAutomation,
} from './records.js';

/**
 * `app-events.ts`' table names and row id, written here so the chunks that import this module never import that one,
 * which loads with an instance's first publish (14.13).
 */
const APP_EVENT_TABLE = 'app_event';
const APP_EVENT_HEAD_TABLE = 'app_event_head';
const streamId = (workspace: string, person: string): string => `${workspace}\u0000${person}`;
const eventRowId = (workspace: string, person: string, seq: number): string =>
	`${streamId(workspace, person)}\u0000${String(seq).padStart(15, '0')}`;

/** An event row as the store holds it (`app-events.ts`' `AppEventRowV1`), the fields a claim reads. */
interface EventRowV1 {
	seq: number;
	eventId: string;
	at: number;
	app: string;
	event: string;
	payload: Record<string, unknown>;
	scope: ScopeV1;
	source: 'deployment' | 'host' | 'artifact';
	artifact?: string;
	version?: number;
	cause?: string;
}

const keyOf = (automation: string, seq: number) => `${automation}\u0000${seq}`;
const slotId = (workspace: string, person: string, slot: number) =>
	`${streamId(workspace, person)}\u0000${slot}`;
const stateVerId = (automation: string, version: number) => `${automation}\u0000${version}`;
const isConflict = (cause: unknown): boolean => (cause as { status?: number })?.status === 409;

/**
 * Versioned `automation_state` write via `createOnly` on `automation_state_ver` (#4711); uses `create` (without
 * `createOnly`) for full-row replacement so cleared optional fields such as `open` are removed rather than merged.
 */
function stateOps(state: AutomationStateV1, expectedVersion: number): TypedBatchOperation[] {
	const nextVersion = expectedVersion + 1;
	const ops: TypedBatchOperation[] = [
		{
			op: 'create',
			table: AUTOMATION_STATE_VER_TABLE,
			data: {
				id: stateVerId(state.id, nextVersion),
				workspace: state.workspace,
				owner: state.owner,
			},
			createOnly: true,
		},
		{
			op: 'create',
			table: AUTOMATION_STATE_TABLE,
			data: { ...state, version: nextVersion },
		},
	];
	if (expectedVersion >= 32)
		ops.push({
			op: 'remove',
			table: AUTOMATION_STATE_VER_TABLE,
			id: stateVerId(state.id, expectedVersion - 32),
		});
	return ops;
}

/** Write `ops` in one batch: true when written, false when a `createOnly` row conflicted, which changed nothing. */
async function written(store: DataAdapter, ops: readonly TypedBatchOperation[]): Promise<boolean> {
	try {
		const result = await runBatch(store, ops);
		if (result.summary.failed === 0) return true;
		if (result.results.some((each) => each.status === 409)) return false;
		throw new Error(
			result.results.find((each) => each.status >= 400 && each.status !== 424)?.error ??
				'The automations could not be written'
		);
	} catch (cause) {
		if (isConflict(cause)) return false;
		throw cause;
	}
}

const gone = (): AutomationRefusal =>
	new AutomationRefusal(
		'AUTOMATION_NOT_FOUND',
		'This undo’s automation can no longer be restored: its record was restored already or is too old',
		'Create it again from the shell'
	);

/** Every try lost to another write: the one refusal whose same call may succeed when sent again (#5818). */
const busy = (message: string, suggestion: string): AutomationRefusal =>
	new AutomationRefusal('AUTOMATION_BUSY', message, suggestion);

/** A refusal the operation answers, which the caller turns into a `CommandResult` with a suggestion. */
export class AutomationRefusal extends Error {
	constructor(
		readonly code:
			| 'AUTOMATION_NOT_FOUND'
			| 'AUTOMATION_LIMIT'
			| 'AUTOMATION_CLAIM_LOST'
			| 'AUTOMATION_BUSY'
			| 'VALIDATION_ERROR',
		message: string,
		readonly suggestion?: string
	) {
		super(message);
	}
}

export interface AutomationStoreV1 {
	/** `idRandom`, the call's own, makes a replayed create's id the one it first made. */
	create(
		person: string,
		write: AutomationWriteV1,
		now: number,
		idRandom?: () => number
	): Promise<AutomationV1>;
	list(person: string): Promise<AutomationV1[]>;
	/**
	 * Delete the owner's automation; `ifNoRun` refuses one with a run (`automation-create`'s undo). Its taint is kept
	 * for its own undo, a create that names it in `restore`.
	 */
	remove(
		person: string,
		automation: string,
		ifNoRun?: boolean,
		now?: number
	): Promise<AutomationV1>;
	claim(person: string, input: AutomationClaimInputV1, now: number): Promise<AutomationClaimV1[]>;
	/** {@link claim}'s round with the automations it turned off `failing` (an interruption as the fifth failure). */
	claimRound(
		person: string,
		input: AutomationClaimInputV1,
		now: number
	): Promise<AutomationClaimRoundV1>;
	settle(person: string, input: AutomationSettleInputV1, now: number): Promise<AutomationSettledV1>;
	runs(person: string): Promise<AutomationRunRowV1[]>;
}

/** What `automation-claim` answers: its claims, and the automations its interruptions turned off `failing` (13.2). */
export interface AutomationClaimRoundV1 {
	claims: AutomationClaimV1[];
	failing: string[];
	/** A scan stopped at its bound with events left, so another round reads on. */
	more?: true;
	/** The earliest live lease it skipped, when a claim past it would interrupt that run. */
	retryAt?: number;
	/** The answer to a `check`: whether a claim has an event to read or a run to end. */
	pending?: boolean;
}

interface HeadRowV1 {
	head: number;
	oldest: number;
}

interface RunsHeadV1 {
	id: string;
	workspace: string;
	person: string;
	runs: string[];
}

/** The store operations for one workspace's automations, on `store`, with `random` for ids. */
export function createAutomationStore(
	store: DataAdapter,
	workspace: string,
	random: () => number = Math.random
): AutomationStoreV1 {
	const own = (row: { workspace?: string; owner?: string } | null, person: string) =>
		row !== null && row.workspace === workspace && row.owner === person;

	/** The person's stream's head and oldest kept `seq`, `{ 0, 1 }` before any event. */
	async function headOf(person: string): Promise<HeadRowV1> {
		const row = await store.get<HeadRowV1>(APP_EVENT_HEAD_TABLE, streamId(workspace, person));
		return row ?? { head: 0, oldest: 1 };
	}

	async function ownedRows(person: string): Promise<StoredAutomationV1[]> {
		return (await store.list<StoredAutomationV1>(AUTOMATION_TABLE, { owner: person })).data.filter(
			(row) => own(row, person)
		);
	}

	async function create(
		person: string,
		write: AutomationWriteV1,
		now: number,
		idRandom: () => number = random
	) {
		const limitError = () =>
			new AutomationRefusal(
				'AUTOMATION_LIMIT',
				`You hold ${AUTOMATION_LIMITS.perPerson} automations, the most one person may`
			);
		const slotsLost = () =>
			busy(
				'Your other automations kept changing, so this one was not created',
				'Create it again with automation-create'
			);
		// A delete's undo takes back the deleted record's taint, which the store kept: no caller names a taint (13.2).
		const kept =
			write.restore === undefined
				? null
				: await store.get<{ workspace?: string; owner?: string; taintSources?: string[] }>(
						AUTOMATION_DELETED_TABLE,
						write.restore
					);
		// An undo whose record is gone (pruned, or restored already) would make it again untainted: refused.
		if (write.restore !== undefined && (!own(kept, person) || !Array.isArray(kept?.taintSources)))
			throw gone();
		const restored = kept?.taintSources ?? [];
		let id = automationId(idRandom);
		while (await store.get(AUTOMATION_TABLE, id)) id = automationId(idRandom);
		const taken = new Set<number>();
		for (let attempt = 0; attempt < AUTOMATION_LIMITS.perPerson; attempt++) {
			const owned = await ownedRows(person);
			if (owned.length >= AUTOMATION_LIMITS.perPerson) throw limitError();
			const used = new Set(
				owned.map((each) => each.slot).filter((s): s is number => typeof s === 'number')
			);
			let slot: number | undefined;
			for (let s = 0; s < AUTOMATION_LIMITS.perPerson; s++) {
				if (!used.has(s) && !taken.has(s)) {
					slot = s;
					break;
				}
			}
			if (slot === undefined) throw slotsLost();
			const row: StoredAutomationV1 = {
				id,
				workspace,
				owner: person,
				slot,
				...(write.title !== undefined ? { title: write.title } : {}),
				trigger: { ...write.trigger },
				action: { ...write.action },
				inputMapping: structuredClone(write.inputMapping),
				createdAt: now,
				updatedAt: now,
				taintSources: [...new Set([...write.taintSources, ...restored])],
				...(write.triggerArtifact !== undefined ? { triggerArtifact: write.triggerArtifact } : {}),
			};
			// Its cursor at the head of the owner's stream: only later events trigger it (13.4).
			const state: AutomationStateV1 = {
				id,
				workspace,
				owner: person,
				version: 0,
				cursor: (await headOf(person)).head,
				failures: 0,
			};
			if (
				await written(store, [
					{
						op: 'create',
						table: AUTOMATION_TABLE,
						data: row as unknown as Record<string, unknown>,
						createOnly: true,
					},
					{
						op: 'create',
						table: AUTOMATION_SLOT_TABLE,
						data: { id: slotId(workspace, person, slot), workspace, owner: person, automation: id },
						createOnly: true,
					},
					{
						op: 'put',
						table: AUTOMATION_STATE_TABLE,
						id,
						data: state as unknown as Record<string, unknown>,
					},
					...(write.restore !== undefined
						? [
								{
									op: 'remove' as const,
									table: AUTOMATION_DELETED_TABLE,
									id: write.restore,
								},
								// Taken once: a second tab's restore of the same record conflicts here, and its batch rolls back.
								{
									op: 'create' as const,
									table: AUTOMATION_DELETED_TABLE,
									data: {
										id: `${write.restore}/restored`,
										workspace,
										owner: person,
										deletedAt: now,
									},
									createOnly: true,
								},
							]
						: []),
				])
			)
				return shownAutomation(row, state);
			if (
				write.restore !== undefined &&
				(await store.get(AUTOMATION_DELETED_TABLE, `${write.restore}/restored`))
			)
				throw gone();
			taken.add(slot);
		}
		throw slotsLost();
	}

	async function list(person: string): Promise<AutomationV1[]> {
		const rows = await ownedRows(person);
		const states = await Promise.all(
			rows.map((row) => store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, row.id))
		);
		return rows
			.map((row, index) => shownAutomation(row, states[index]))
			.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
	}

	async function remove(person: string, automation: string, ifNoRun?: boolean, now = Date.now()) {
		// A claim or settle that moves the state first conflicts, and nothing is deleted: read it all again (#5771).
		for (let attempt = 0; attempt < 8; attempt++) {
			const row = await store.get<StoredAutomationV1>(AUTOMATION_TABLE, automation);
			if (!own(row, person))
				throw new AutomationRefusal('AUTOMATION_NOT_FOUND', 'You have no automation with that id');
			const state = await store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, automation);
			if (ifNoRun && (state?.open || state?.ran))
				throw new AutomationRefusal(
					'VALIDATION_ERROR',
					'This automation has run, so creating it is not undone'
				);
			// Its runs stay, as history (13.4), and its taint, for its undo: the owner's newest 50 deleted.
			const record = row as StoredAutomationV1;
			const deleted = (
				await store.list<{ id: string; workspace?: string; owner?: string; deletedAt?: number }>(
					AUTOMATION_DELETED_TABLE,
					{ owner: person }
				)
			).data
				.filter((each) => own(each, person))
				.sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
			const stateVer = state?.version ?? 0;
			const deleteOps: TypedBatchOperation[] = [
				{ op: 'remove', table: AUTOMATION_TABLE, id: automation },
				{ op: 'remove', table: AUTOMATION_STATE_TABLE, id: automation },
				...(state
					? [
							{
								op: 'create' as const,
								table: AUTOMATION_STATE_VER_TABLE,
								data: { id: stateVerId(automation, stateVer + 1), workspace, owner: person },
								createOnly: true,
							},
						]
					: []),
				...(record.slot !== undefined
					? [
							{
								op: 'remove' as const,
								table: AUTOMATION_SLOT_TABLE,
								id: slotId(workspace, person, record.slot),
							},
						]
					: []),
				...(record.taintSources.length > 0
					? [
							{
								op: 'put' as const,
								table: AUTOMATION_DELETED_TABLE,
								id: automation,
								data: {
									id: automation,
									workspace,
									owner: person,
									taintSources: [...record.taintSources],
									deletedAt: now,
								},
							},
							...deleted.slice(AUTOMATION_LIMITS.perPerson - 1).map((each) => ({
								op: 'remove' as const,
								table: AUTOMATION_DELETED_TABLE,
								id: each.id,
							})),
						]
					: []),
			];
			if (await written(store, deleteOps)) return shownAutomation(record, state);
		}
		throw busy(
			'This automation’s runs kept changing it, so it was not deleted',
			'Delete it again with automation-delete'
		);
	}

	async function runsHead(person: string): Promise<RunsHeadV1> {
		const id = streamId(workspace, person);
		return (
			(await store.get<RunsHeadV1>(AUTOMATION_RUNS_HEAD_TABLE, id)) ?? {
				id,
				workspace,
				person,
				runs: [],
			}
		);
	}

	/**
	 * The head's operations for runs `added`: the person's newest {@link AUTOMATION_LIMITS}' `runs`, the older ended
	 * ones dropped with their end rows; a claim not yet ended is kept past the limit until it ends.
	 */
	async function retain(person: string, added: string[]): Promise<TypedBatchOperation[]> {
		const head = await runsHead(person);
		const runs = [...head.runs, ...added];
		const ops: TypedBatchOperation[] = [];
		const kept: string[] = [];
		let over = runs.length - AUTOMATION_LIMITS.runs;
		for (const run of runs) {
			if (over > 0 && !added.includes(run)) {
				const row = await store.get<AutomationRunRowV1>(AUTOMATION_RUN_TABLE, run);
				if (row?.state !== 'claimed') {
					over--;
					ops.push(
						{ op: 'remove', table: AUTOMATION_RUN_TABLE, id: run },
						{ op: 'remove', table: AUTOMATION_RUN_END_TABLE, id: run }
					);
					continue;
				}
			}
			kept.push(run);
		}
		ops.push({
			op: 'put',
			table: AUTOMATION_RUNS_HEAD_TABLE,
			id: head.id,
			data: { ...head, runs: kept } satisfies RunsHeadV1,
		});
		return ops;
	}

	const failedState = (state: AutomationStateV1): AutomationStateV1 => {
		const failures = state.failures + 1;
		return {
			...state,
			failures,
			...(failures >= AUTOMATION_LIMITS.failures && state.disabledReason === undefined
				? { disabledReason: 'failing' as const }
				: {}),
		};
	};

	/** The operations that end `run` as `ended`: its end row, first or conflicting, then its row and the state. */
	const endOps = (
		row: AutomationRunRowV1,
		ended: Omit<AutomationRunRowV1, 'id'>,
		state: AutomationStateV1 | undefined,
		expectedVersion: number
	): TypedBatchOperation[] => [
		{
			op: 'create',
			table: AUTOMATION_RUN_END_TABLE,
			data: { id: row.id, person: row.person, state: ended.state },
			createOnly: true,
		},
		{ op: 'put', table: AUTOMATION_RUN_TABLE, id: row.id, data: { ...ended, id: row.id } },
		...(state ? stateOps(state, expectedVersion) : []),
	];

	/**
	 * End a lapsed claim `interrupted` (13.2): its end row inserted, the cursor past its `seq`. Undefined when a settle
	 * ended it first, whose state stands. When the run row is no longer `claimed` (for example, an already-ended run
	 * pruned by retention), clears `open` without counting a failure so `claimRound` persists it once.
	 */
	async function interrupt(
		state: AutomationStateV1,
		open: NonNullable<AutomationStateV1['open']>,
		now: number
	): Promise<{ state: AutomationStateV1; persisted: boolean } | undefined> {
		const row = await store.get<AutomationRunRowV1>(AUTOMATION_RUN_TABLE, open.run);
		const expectedVersion = state.version ?? 0;
		const { open: _, ...rest } = state;
		const cleared: AutomationStateV1 = { ...rest, cursor: Math.max(state.cursor, open.seq) };
		if (row?.state !== 'claimed') return { state: cleared, persisted: false };
		const next = failedState({
			...cleared,
			lastRun: { state: 'interrupted', at: now },
		});
		const ended: AutomationRunRowV1 = {
			...row,
			state: 'interrupted',
			updatedAt: now,
			finishedAt: now,
			errorCode: 'AUTOMATION_INTERRUPTED',
		};
		return (await written(store, endOps(row, ended, next, expectedVersion)))
			? { state: { ...next, version: expectedVersion + 1 }, persisted: true }
			: undefined;
	}

	async function claim(person: string, input: AutomationClaimInputV1, now: number) {
		return (await claimRound(person, input, now)).claims;
	}

	async function claimRound(
		person: string,
		input: AutomationClaimInputV1,
		now: number
	): Promise<AutomationClaimRoundV1> {
		const claims: AutomationClaimV1[] = [];
		const failing: string[] = [];
		let more = false;
		let retryAt: number | undefined;
		let eventHead: HeadRowV1 | undefined;
		const { check } = input;
		let pending = false;
		const revoked = new Set(
			(input.revoked ?? []).map((each) => `${each.artifact}@${each.version}`)
		);
		const disable = new Set(input.disable ?? []);
		/** Whether `automation`'s failing notice is recorded, or has nothing left to record; false when every try lost. */
		const recordNotice = async (automation: string): Promise<boolean> => {
			for (let attempt = 0; attempt < 4; attempt++) {
				const st = await store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, automation);
				if (!own(st, person) || st?.disabledReason !== 'failing' || st.failingNotified) return true;
				if (await written(store, stateOps({ ...st, failingNotified: true }, st.version ?? 0)))
					return true;
			}
			return false;
		};
		let unrecorded = false;
		for (const automation of new Set(input.notified ?? []))
			if (!(await recordNotice(automation))) unrecorded = true;
		// The rest are recorded, and nothing is claimed yet, so the same claim may be sent again.
		if (unrecorded)
			throw busy(
				'An automation kept changing, so its failing notice was not recorded',
				'Send the claim again'
			);
		for (const automation of new Set(check ?? [...input.automations, ...disable])) {
			const row = await store.get<StoredAutomationV1>(AUTOMATION_TABLE, automation);
			if (!own(row, person)) continue;
			const record = row as StoredAutomationV1;
			let state =
				(await store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, automation)) ??
				({
					id: automation,
					workspace,
					owner: person,
					version: 0,
					cursor: 0,
					failures: 0,
				} as AutomationStateV1);
			let baseVersion = state.version ?? 0;
			let stateDirty = false;
			if (disable.has(automation)) {
				// Its action's instance runs a revoked version (section 10's "its automations are disabled").
				if (state.disabledReason === undefined)
					await written(store, stateOps({ ...state, disabledReason: 'revoked' }, baseVersion));
				continue;
			}
			if (state.disabledReason !== undefined) continue;
			if (state.open) {
				// One at a time, in order: a live lease skips it; a lapsed one is interrupted, never run again.
				const open = state.open;
				const over = await store.get(AUTOMATION_RUN_END_TABLE, open.run);
				if (check && (over || open.leaseUntil <= now)) {
					pending = true;
					break;
				}
				if (over) {
					const { open: _, ...rest } = state;
					state = { ...rest, cursor: Math.max(state.cursor, open.seq) };
					stateDirty = true;
				} else if (open.leaseUntil > now) {
					retryAt = Math.min(retryAt ?? open.leaseUntil, open.leaseUntil);
					continue;
				} else {
					const interrupted = await interrupt(state, open, now);
					if (!interrupted) continue;
					state = interrupted.state;
					if (interrupted.persisted) {
						baseVersion = state.version ?? baseVersion + 1;
						if (state.disabledReason !== undefined) {
							failing.push(automation);
							continue;
						}
					} else {
						stateDirty = true;
					}
				}
			}
			eventHead ??= await headOf(person);
			const { head, oldest } = eventHead;
			if (check) {
				pending = state.cursor < head || state.cursor + 1 < oldest;
				if (pending) break;
				continue;
			}
			const ops: TypedBatchOperation[] = [];
			const added: string[] = [];
			// Events pruned unseen: one run `missed` says how many, and the cursor moves to `oldest - 1`.
			if (state.cursor + 1 < oldest) {
				const missed = oldest - 1 - state.cursor;
				const run = automationRunId(random);
				const miss: AutomationRunRowV1 = {
					id: run,
					workspace,
					person,
					automation,
					seq: oldest - 1,
					event: null,
					missed,
					executor: input.executor,
					state: 'missed',
					leaseUntil: now,
					scope: { workspace },
					command: record.action.command,
					errorCode: 'AUTOMATION_MISSED',
					taintSources: [],
					startedAt: now,
					updatedAt: now,
					finishedAt: now,
				};
				ops.push(
					{
						op: 'create',
						table: AUTOMATION_RUN_KEY_TABLE,
						data: { id: `${keyOf(automation, oldest - 1)}\u0000missed`, person, run },
						createOnly: true,
					},
					{
						op: 'create',
						table: AUTOMATION_RUN_TABLE,
						data: miss as unknown as Record<string, unknown>,
						createOnly: true,
					},
					{
						op: 'create',
						table: AUTOMATION_RUN_END_TABLE,
						data: { id: run, person, state: 'missed' },
						createOnly: true,
					}
				);
				added.push(run);
				state = { ...state, cursor: oldest - 1, ran: true, lastRun: { state: 'missed', at: now } };
				stateDirty = true;
			}
			// The next event the trigger matches: its app and event, published outside any run, by no revoked version.
			let found: EventRowV1 | undefined;
			let seq = state.cursor;
			const stop = Math.min(head, state.cursor + AUTOMATION_LIMITS.scan);
			while (seq < stop) {
				const event = await store.get<EventRowV1>(
					APP_EVENT_TABLE,
					eventRowId(workspace, person, seq + 1)
				);
				if (
					event &&
					event.event === record.trigger.event &&
					event.app === record.trigger.app &&
					event.cause === undefined &&
					!(event.artifact !== undefined && revoked.has(`${event.artifact}@${event.version}`))
				) {
					found = event;
					break;
				}
				seq += 1;
			}
			// Passed over: what it read and did not run, so the next claim starts after them.
			const nextCursor = Math.max(state.cursor, seq);
			if (nextCursor !== state.cursor) {
				state = { ...state, cursor: nextCursor };
				stateDirty = true;
			}
			if (!found && seq < head) more = true;
			let claimed: AutomationClaimV1 | undefined;
			if (found) {
				const run = automationRunId(random);
				const leaseUntil = now + AUTOMATION_LIMITS.leaseMs;
				const taint = [
					...new Set([
						...(found.source === 'artifact' && found.artifact
							? [`artifact:${found.artifact}`]
							: []),
						...(record.action.artifact ? [`artifact:${record.action.artifact}`] : []),
					]),
				];
				const claimRow: AutomationRunRowV1 = {
					id: run,
					workspace,
					person,
					automation,
					seq: found.seq,
					event: found.eventId,
					executor: input.executor,
					state: 'claimed',
					leaseUntil,
					scope: { ...found.scope },
					command: record.action.command,
					taintSources: taint,
					startedAt: now,
					updatedAt: now,
				};
				ops.push(
					{
						op: 'create',
						table: AUTOMATION_RUN_KEY_TABLE,
						data: { id: keyOf(automation, found.seq), person, run },
						createOnly: true,
					},
					{
						op: 'create',
						table: AUTOMATION_RUN_TABLE,
						data: claimRow as unknown as Record<string, unknown>,
						createOnly: true,
					}
				);
				added.push(run);
				state = {
					...state,
					open: { run, seq: found.seq, leaseUntil },
					ran: true,
					lastRun: { state: 'claimed', at: now },
				};
				stateDirty = true;
				claimed = {
					automation,
					run,
					event: {
						id: found.eventId,
						at: found.at,
						scope: { ...found.scope },
						payload: structuredClone(found.payload),
						source: found.source,
						...(found.artifact !== undefined ? { artifact: found.artifact } : {}),
					},
				};
			}
			if (!stateDirty) continue;
			ops.push(...stateOps(state, baseVersion));
			if (added.length > 0) ops.push(...(await retain(person, added)));
			// A conflict: another executor claimed this `(automation, seq)` first, and it runs it, this one does not.
			if ((await written(store, ops)) && claimed) claims.push(claimed);
		}
		return {
			claims,
			failing,
			...(more ? { more: true as const } : {}),
			...(retryAt !== undefined ? { retryAt } : {}),
			...(check ? { pending } : {}),
		};
	}

	async function settle(
		person: string,
		input: AutomationSettleInputV1,
		now: number
	): Promise<AutomationSettledV1> {
		const lost = () =>
			new AutomationRefusal(
				'AUTOMATION_CLAIM_LOST',
				'This claim is no longer this executor’s: its lease lapsed and it was ended interrupted'
			);
		const row = await store.get<AutomationRunRowV1>(AUTOMATION_RUN_TABLE, input.run);
		if (
			!row ||
			row.workspace !== workspace ||
			row.person !== person ||
			row.state !== 'claimed' ||
			row.executor !== input.executor
		)
			throw lost();
		if (input.call && input.call.command !== row.command)
			throw new AutomationRefusal(
				'VALIDATION_ERROR',
				'A run’s call is the command its claim named',
				'Send the shell’s call'
			);
		const ended: AutomationRunRowV1 = {
			...row,
			state: input.state,
			updatedAt: now,
			finishedAt: now,
			...(input.call ? { call: { ...input.call } } : {}),
			...(input.state === 'failed' && input.errorCode !== undefined
				? { errorCode: input.errorCode }
				: {}),
		};
		for (let attempt = 0; attempt < 8; attempt++) {
			const held = await store.get<AutomationStateV1>(AUTOMATION_STATE_TABLE, row.automation);
			const base: AutomationStateV1 = held ?? {
				id: row.automation,
				workspace,
				owner: person,
				version: 0,
				cursor: 0,
				failures: 0,
			};
			const { open, ...rest } = base;
			const moved = {
				...rest,
				cursor: Math.max(base.cursor, row.seq),
				lastRun: { state: input.state, at: now },
			};
			const next =
				input.state === 'done'
					? { ...moved, failures: 0 }
					: failedState(moved as AutomationStateV1);
			// The open claim is this run's, or another's that a later claim made after it lapsed: kept then.
			if (open && open.run !== row.id) (next as AutomationStateV1).open = open;
			const ops = endOps(
				row,
				ended,
				held ? (next as AutomationStateV1) : undefined,
				base.version ?? 0
			);
			if (await written(store, ops)) {
				return {
					state: input.state,
					...(held &&
					held.disabledReason === undefined &&
					(next as AutomationStateV1).disabledReason === 'failing'
						? { disabled: 'failing' as const }
						: {}),
				};
			}
			if (await store.get(AUTOMATION_RUN_END_TABLE, row.id)) throw lost();
		}
		throw busy(
			'This run’s automation kept changing, so the run was not settled',
			'Send the settle again'
		);
	}

	async function runs(person: string): Promise<AutomationRunRowV1[]> {
		const head = await runsHead(person);
		const rows = await Promise.all(
			head.runs.map((run) => store.get<AutomationRunRowV1>(AUTOMATION_RUN_TABLE, run))
		);
		return rows.filter(
			(row): row is AutomationRunRowV1 =>
				row !== null && row.workspace === workspace && row.person === person
		);
	}

	return { create, list, remove, claim, claimRound, settle, runs };
}
