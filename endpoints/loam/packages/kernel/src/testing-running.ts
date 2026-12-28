/**
 * @fileoverview What a replay (`replayKernel`, `testing.ts`) does for a question answered or withdrawn again while the
 * call its first confirm started still ran (#5834). Live, the first confirm claims the question before it runs the call,
 * so the second action changes nothing. The journal holds that action before the confirm, which has yet to finish, so a
 * replay finds no claim: it would end the question, or run the call, or answer as if the confirm were over. Here the
 * question is held for that one action as the live one was.
 */

import type { JournalEntry } from '@lushly-dev/afd-core';
import { type DataAdapter, runBatch } from '@lushly-dev/local-db';
import { RECORDED_AUTONOMY, RECORDED_TAINT, type RecordedGateV1 } from './journal-order.js';
import type { KernelPartsInternals } from './replay-internals.js';
import type { AccessActorV1, MembershipV1 } from './scope/access.js';
import { passedUnder } from './scope/passed-checks.js';
import type { KernelPrincipalV1, PrincipalInputV1 } from './scope/principal.js';
import type { ScopeV1 } from './scope/records.js';

/** The field a replay needs that the journal left out of `entry`, over its 4 KB for the context. */
export const lostEvidence = (entry: JournalEntry): string | undefined =>
	entry.contextOmitted?.find((field) => field === 'taint' || field === 'passed');

/** The checks a call run again passed (#5933): what its own entry says, and what the answers it ran under say of it. */
export function passedIn(entries: readonly JournalEntry[]): (entry: JournalEntry) => string[] {
	const byTrace = new Map(entries.map((entry) => [entry.traceId, entry]));
	const said = (one: JournalEntry | undefined) => (one?.context?.passed ?? []) as string[];
	return (entry) => {
		const passed = [...said(entry)];
		const mine = passedUnder(entry.traceId as string);
		let up = byTrace.get(entry.context?.parent as string);
		for (let depth = 0; up && depth < 16; depth++) {
			for (const check of said(up))
				if (check.startsWith(mine)) passed.push(check.slice(mine.length));
			up = byTrace.get(up.context?.parent as string);
		}
		return passed;
	};
}

/** Wraps a `DataAdapter` for replay so `testing-running` can observe `list(table)` without altering live stores (#6038). */
export function createReplayStore(
	store: DataAdapter,
	getAfterList: () => ((table: string) => Promise<void>) | undefined
): DataAdapter {
	return new Proxy(store, {
		get(target, prop) {
			if (prop === 'list') {
				return async (...args: Parameters<DataAdapter['list']>) => {
					const result = await target.list(...args);
					const hook = getAfterList();
					if (hook) await hook(args[0]);
					return result;
				};
			}
			const value = Reflect.get(target, prop, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
}

/** Wraps `internals.replayScope` so principal-gated replays admit and retire a minted principal around `allows` (#6038). */
export function createReplayScope(
	raw: KernelPartsInternals['replayScope'],
	options: {
		gate?: string;
		membership?: MembershipV1;
		admitPrincipal?: (input: PrincipalInputV1) => KernelPrincipalV1;
		retirePrincipal?: (principal: KernelPrincipalV1) => void;
	}
): KernelPartsInternals['replayScope'] {
	if (!raw) return undefined;
	if (options.gate !== 'principal' || !options.admitPrincipal) return raw;
	return {
		workspaceApps: raw.workspaceApps,
		...(raw.isAppCommand ? { isAppCommand: raw.isAppCommand } : {}),
		...(raw.experimentGate ? { experimentGate: raw.experimentGate } : {}),
		allows: (actor: AccessActorV1, at) => {
			let principal: KernelPrincipalV1 | undefined;
			if (actor?.kind === 'human' && actor.id) {
				principal = options.admitPrincipal?.({
					actor: { kind: 'human', id: actor.id },
					person: actor.id,
					role: options.membership?.members.get(actor.id) ?? null,
					digest: options.membership?.digest ?? '',
				});
			} else if (
				actor?.kind === 'agent' &&
				actor.id === 'copilot' &&
				typeof actor.onBehalfOf === 'string'
			) {
				const person = actor.onBehalfOf;
				principal = options.admitPrincipal?.({
					actor: { kind: 'agent', id: 'copilot', onBehalfOf: person },
					person,
					role: options.membership?.members.get(person) ?? null,
					digest: options.membership?.digest ?? '',
					copilot: true,
				});
			}
			if (!principal) return raw.allows(actor, at);
			try {
				return raw.allows(principal.actor, at);
			} finally {
				options.retirePrincipal?.(principal);
			}
		},
	};
}

type Row = {
	id: string;
	person?: string;
	workspace?: string;
	kind?: string;
	source?: string;
	scope?: ScopeV1;
	readAt?: number;
	cslot?: unknown;
	confirmation?: Record<string, unknown>;
} & Record<string, unknown>;

export interface RunningConfirmsDeps {
	entries: readonly JournalEntry[];
	byTrace: ReadonlyMap<string | undefined, JournalEntry>;
	store: DataAdapter;
	/** The inbox's table, given by `testing.ts`, as for `testing-asks.ts`. */
	table: string;
	/** A question a nested call asked that the replay shows no other call yet: its top-level call is journaled later. */
	hidden(id: string): object | undefined;
	/** The page the entry's call was made on. */
	page(entry: JournalEntry): unknown;
	/** The entry's place in the order its page's calls began. */
	order(entry: JournalEntry): number;
	/** Runs once after a `store.list(table)` call during replay, for two-step group confirmation overlaps (#6038). */
	onAfterList?(hook: ((table: string) => Promise<void>) | undefined): void;
	/** Live scope cache and access check, set once stage B loads (#6038). */
	replayScope?(): KernelPartsInternals['replayScope'];
	/** Whether `command` is a registered mutation (for queued document-chain detection, #6164). */
	isMutation?(command: string): boolean;
}

const PRE_CHAIN_REFUSALS = new Set([
	'PROJECT_NOT_FOUND',
	'APP_DISABLED',
	'WORKSPACE_NOT_MEMBER',
	'SCOPE_PROJECT_REQUIRED',
	'SCOPE_WORKSPACE_UNKNOWN',
	'VALIDATION_ERROR',
]);

const SHELL_DOC_CHAIN = new Set([
	'document-rename',
	'document-update',
	'document-move',
	'document-trash',
	'document-restore',
]);

function canHoldDocumentChain(
	other: JournalEntry,
	isMutation: (command: string) => boolean,
	isAppCommand: (command: string) => boolean
): boolean {
	if (!isMutation(other.command)) return false;
	if (
		typeof other.context?.instance !== 'string' &&
		!isAppCommand(other.command) &&
		!SHELL_DOC_CHAIN.has(other.command)
	)
		return false;
	if (
		other.result.success === false &&
		typeof other.result.error?.code === 'string' &&
		PRE_CHAIN_REFUSALS.has(other.result.error.code)
	)
		return false;
	return true;
}

export interface RunningConfirms {
	/** Runs `replay`, the entry's own, with each question it names held as the live one was. */
	during<T>(entry: JournalEntry | undefined, replay: () => Promise<T>): Promise<T>;
}

type Given = { notification?: unknown; confirmations?: unknown; answer?: unknown };

/** The questions a person's answer or an asker's withdrawal names. A group's decline journals those it skipped itself. */
const namedBy = ({ command, input }: JournalEntry): string[] => {
	const { notification, confirmations, answer } = (input ?? {}) as Given;
	if (command === 'notification-act' || command === 'confirmation-withdraw')
		return typeof notification === 'string' ? [notification] : [];
	return command === 'confirmation-group-act' &&
		answer === 'confirm' &&
		Array.isArray(confirmations)
		? confirmations.filter((id): id is string => typeof id === 'string')
		: [];
};

/** Whether `act` is a person's own confirm of the question `id`, alone or in its group, that succeeded. */
const confirms = (act: JournalEntry, id: string): boolean =>
	act.command !== 'confirmation-withdraw' &&
	act.context?.parent === undefined &&
	act.context?.caller === undefined &&
	act.contextDigest.interface === 'palette' &&
	act.actor?.kind !== 'agent' &&
	act.result.success === true &&
	(act.input as Given | undefined)?.answer === 'confirm' &&
	namedBy(act).includes(id);

/** The refusal of a question a group's confirm may not run, which leaves it asked. */
const INDIVIDUAL = 'CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED';
/** The error a group's answer gives for the question `id`. */
const saysOf = ({ result }: JournalEntry, id: string): string | undefined => {
	const { results } = (result.data ?? {}) as {
		results?: ReadonlyArray<{ confirmation?: unknown; error?: { code?: string } }>;
	};
	if (!Array.isArray(results)) return undefined;
	return results.find((each) => each?.confirmation === id)?.error?.code;
};

/** When the call began, and the last time it read the clock, or when it was journaled if its tape was cut short. */
const begun = ({ timestamp }: JournalEntry): number => Date.parse(timestamp) || 0;
const ended = (entry: JournalEntry): number =>
	(entry.tape?.truncated ? undefined : entry.tape?.clock.at(-1)) ??
	begun(entry) + (entry.durationMs ?? 0);
/** Wall-clock end of the entry, including time spent waiting after its last clock reading to journal (#6038). */
const finished = (entry: JournalEntry): number =>
	Math.max(ended(entry), begun(entry) + (entry.durationMs ?? 0));

/** How the question stood for one action: its state, when not the replay's own, and whether a confirm held it. */
interface Held {
	state?: string;
	claim: boolean;
}

/**
 * Tracks confirmations skipped as already claimed during a replayed change of person, and the confirming acts whose
 * runs they belong to, so replay restores the prior person's auth session without moving the new person's active scope
 * (#6126).
 */
export function createPriorPersonTracker() {
	const skippedClaims = new Set<string>();
	const skippedOrigins = new Set<string>();
	const originsByConfirmation = new Map<string, Set<string>>();
	const rememberRun = (entry: JournalEntry | undefined) => {
		const confirmation = entry?.context?.confirmation;
		const origin = entry?.context?.origin;
		if (typeof confirmation !== 'string' || typeof origin !== 'string') return;
		const origins = originsByConfirmation.get(confirmation) ?? new Set<string>();
		origins.add(origin);
		originsByConfirmation.set(confirmation, origins);
		if (skippedClaims.has(confirmation)) skippedOrigins.add(origin);
	};
	return {
		clear() {
			skippedClaims.clear();
			skippedOrigins.clear();
			originsByConfirmation.clear();
		},
		notePersonChange(entry: JournalEntry | undefined) {
			if (
				entry?.result.success !== true ||
				(entry.command !== 'auth-sign-in' &&
					entry.command !== 'auth-sign-out' &&
					entry.command !== 'session-settle')
			)
				return;
			const skipped = entry.context?.skippedClaims;
			if (!Array.isArray(skipped)) return;
			for (const id of skipped) {
				if (typeof id !== 'string') continue;
				skippedClaims.add(id);
				const origins = originsByConfirmation.get(id);
				if (origins) for (const origin of origins) skippedOrigins.add(origin);
			}
		},
		noteRecordedRun(entry: JournalEntry) {
			rememberRun(entry);
		},
		priorActorFor(entry: JournalEntry | undefined): { person?: string } | undefined {
			rememberRun(entry);
			const matched =
				(typeof entry?.context?.confirmation === 'string' &&
					skippedClaims.has(entry.context.confirmation)) ||
				(entry?.traceId !== undefined && skippedOrigins.has(entry.traceId));
			if (!matched) return undefined;
			const person =
				entry?.actor?.kind === 'human'
					? entry.actor.id
					: entry?.actor?.kind === 'agent'
						? entry.actor.onBehalfOf
						: undefined;
			return typeof person === 'string' ? { person } : {};
		},
	};
}

export function createRunningConfirms(deps: RunningConfirmsDeps): RunningConfirms {
	const { byTrace, store, table, page, order } = deps;
	/** By question, the runs its confirms started, in order: the journal's own proof that it was claimed. */
	const runs = new Map<string, JournalEntry[]>();
	/** By question, the entries that wrote how a confirm of it ended, and the state each left. */
	const settles = new Map<string, Array<{ entry: JournalEntry; state: string }>>();
	for (const entry of deps.entries) {
		const { confirmation, origin, parent } = entry.context ?? {};
		if (typeof confirmation === 'string' && typeof origin === 'string' && parent === undefined) {
			const act = byTrace.get(origin);
			// A confirm is journaled after its run. One with no entry was cut off, or its page closed, while it ran.
			if (
				!act ||
				(act.seq > entry.seq &&
					page(act) === page(entry) &&
					order(act) < order(entry) &&
					confirms(act, confirmation))
			)
				runs.set(confirmation, [...(runs.get(confirmation) ?? []), entry]);
		}
		if (entry.command !== 'prompt-settle' || entry.result.success !== true) continue;
		const { settle, preview } = (entry.input ?? {}) as {
			settle?: { id?: unknown; state?: unknown };
			preview?: { id?: unknown; fresh?: unknown };
		};
		const id = settle?.id ?? (preview?.fresh === undefined ? undefined : preview.id);
		if (typeof id !== 'string') continue;
		// A preview that changed ended the question it was read for, and asked another (`applyReshow`).
		const state = settle ? String(settle.state) : 'withdrawn';
		settles.set(id, [...(settles.get(id) ?? []), { entry, state }]);
	}

	/**
	 * How the live question stood for `entry`, or undefined when no confirm of it was running.
	 *
	 * The run stores its outcome before it is journaled, and a withdrawal says which side of that it was. One the clock
	 * puts wholly on one side is answered so, whatever its entry says. For one that was running at that moment the
	 * journal cannot tell, so its entry chooses between the two answers and no other.
	 */
	const heldAt = (entry: JournalEntry, id: string): Held | undefined => {
		const made = runs.get(id) ?? [];
		if (made.some(({ context }) => context?.origin === entry.traceId)) return undefined;
		const run = made.find(({ seq }) => seq > entry.seq) ?? made.at(-1);
		if (!run || page(entry) !== page(run)) return undefined;
		const act = byTrace.get(run.context?.origin as string);
		const settled = settles.get(id)?.find((each) => each.entry.seq > run.seq);
		// Over once the confirm is journaled, and not begun before it. With no confirm, only the run itself shows one.
		if (entry.seq > (act ?? run).seq || ended(entry) < begun(act ?? run)) return undefined;
		// A group's confirm lets go at once of a question it may not run, and settles nothing. A connected app's server may
		// answer that code too, and its answer is settled.
		const settledIn = settled !== undefined && (!act || settled.entry.seq < act.seq);
		if (entry.seq > run.seq && !settledIn && run.result.error?.code === INDIVIDUAL)
			return undefined;
		// A group that says so of the question, and did not run it, found it free.
		if (saysOf(entry, id) === INDIVIDUAL) return undefined;

		const said = (entry.result.data ?? {}) as { state?: unknown; running?: unknown };
		if (settled && entry.seq > settled.entry.seq && act?.command === 'confirmation-group-act') {
			// The group let go of it between its settle and its next run, or its own end.
			const next = deps.entries.find(
				({ context, seq }) => seq > settled.entry.seq && context?.origin === act.traceId
			);
			const over = begun(entry) > (next ? begun(next) : ended(act));
			if (over || said.state !== 'pending') return undefined;
		}

		const answers = entry.command !== 'confirmation-withdraw';
		// A run the kernel refused stores no outcome: the claim stays until the confirm settles it.
		if (settled?.state === 'declined')
			return answers || entry.seq < settled.entry.seq ? { claim: true } : undefined;
		const running: Held = { claim: true, state: 'pending' };
		const over: Held = { claim: answers, state: settled?.state ?? 'confirmed' };
		// An answer says the same on both sides, and marks an ended question read, for which it waits for the run's entry.
		if (answers) return entry.seq < run.seq ? running : over;
		const stored = ended(run);
		// Calls are numbered as they begin, which tells two in one millisecond apart: the settle follows the outcome.
		const before = begun(entry) <= stored && !(settled && order(entry) > order(settled.entry));
		const after = ended(entry) >= stored;
		return (before && after ? said.running === true : before) ? running : over;
	};

	const read = async (id: string): Promise<Row | undefined> =>
		(await store.get<Row>(table, id)) ?? undefined;
	/** Puts the row back whole: a `put` merges, and would keep a claim. */
	const write = async (id: string, row: Row | undefined): Promise<void> => {
		const { summary } = await runBatch(store, [
			{ op: 'remove', table, id },
			...(row ? [{ op: 'put' as const, table, id, data: row }] : []),
		]);
		if (summary.failed > 0) throw new Error('The replay could not write the inbox');
	};

	/** Holds the question `id` for `entry`, and answers what lets it go again. */
	const hold = async (
		entry: JournalEntry,
		id: string
	): Promise<(() => Promise<void>) | undefined> => {
		const held = heldAt(entry, id);
		if (!held) return undefined;
		const stored = await read(id);
		const row = stored ?? (deps.hidden(id) as Row | undefined);
		if (!row?.confirmation) return undefined;
		const state = row.confirmation.state;
		const as = held.state ?? state;
		await write(id, {
			...row,
			confirmation: { ...row.confirmation, state: as },
			...(held.claim ? { claim: `replay:${entry.traceId ?? ''}` } : {}),
		});
		return async () => {
			// What the action itself wrote stays, as that the person has read it — unless an overlapping later
			// `notification-read` had already marked this notice read live, so this action skipped writing `readAt`
			// and journaled ahead of it (#6038).
			const { claim: _claim, ...left } = (await read(id)) ?? row;
			const confirmation = { ...left.confirmation };
			if (confirmation.state === as) confirmation.state = state;
			if (
				stored &&
				stored.readAt === undefined &&
				left.readAt !== undefined &&
				(await readMarkedByLater(entry, stored))
			) {
				delete left.readAt;
			}
			await write(id, stored ? ({ ...left, confirmation } as Row) : undefined);
		};
	};

	/** Whether `entry` (`confirmation-list`) ran while a confirm held `id` (#6038 case 1). */
	const heldForList = (entry: JournalEntry, id: string): boolean => {
		const made = runs.get(id) ?? [];
		const run = made.find(({ seq }) => seq > entry.seq) ?? made.at(-1);
		if (!run || page(entry) !== page(run)) return false;
		const act = byTrace.get(run.context?.origin as string);
		const settled = settles.get(id)?.find((each) => each.entry.seq > run.seq);
		if (entry.seq > (act ?? run).seq || ended(entry) < begun(act ?? run)) return false;
		// In a group confirm, a later item cannot be claimed before the previous item's run ended.
		if (act?.command === 'confirmation-group-act') {
			const prev = deps.entries.findLast(
				({ context, seq }) =>
					seq < run.seq && context?.origin === act.traceId && context?.parent === undefined
			);
			if (prev && ended(entry) < ended(prev)) return false;
		}
		const settledIn = settled !== undefined && (!act || settled.entry.seq < act.seq);
		if (entry.seq > run.seq && !settledIn && run.result.error?.code === INDIVIDUAL) return false;
		if (settled && entry.seq > settled.entry.seq) return false;
		// Past `run` starting, the live confirm had already claimed the question, whatever the entry says.
		if (entry.seq > run.seq || order(entry) > order(run) || begun(entry) > begun(run)) return true;
		// Overlapping `[begun(act), begun(run)]`: the list may have read before or after the claim.
		const listed = (
			entry.result.data as { confirmations?: ReadonlyArray<{ notification?: unknown }> }
		)?.confirmations;
		return !Array.isArray(listed) || !listed.some((each) => each?.notification === id);
	};

	/** Holds questions being confirmed while an app runs `confirmation-list` (#6038 case 1). */
	const holdForList = async (entry: JournalEntry): Promise<Array<() => Promise<void>>> => {
		const releases: Array<() => Promise<void>> = [];
		for (const id of runs.keys()) {
			if (!heldForList(entry, id)) continue;
			const stored = await read(id);
			if (!stored?.confirmation) continue;
			await write(id, { ...stored, claim: `replay:${entry.traceId ?? ''}` });
			releases.push(async () => write(id, stored));
		}
		return releases;
	};

	const personOf = (entry: JournalEntry): string =>
		entry.actor?.kind === 'human'
			? (entry.actor.id ?? 'local')
			: entry.actor?.kind === 'agent'
				? (entry.actor.onBehalfOf ?? 'local')
				: 'local';
	const workspaceOf = (entry: JournalEntry): string | undefined =>
		(entry.context?.scope as { workspace?: string } | undefined)?.workspace;
	const humanOf = (entry: JournalEntry): boolean =>
		entry.actor?.kind !== 'agent' &&
		entry.context?.caller === undefined &&
		entry.contextDigest.interface === 'palette';
	const isPendingConfirm = (row: Row, at: number): boolean =>
		row.kind === 'confirmation' &&
		row.confirmation?.state === 'pending' &&
		(typeof row.confirmation.expiresAt !== 'number' || at < row.confirmation.expiresAt);
	const canMark = (
		entry: JournalEntry,
		row: Row,
		allows: ((actor: AccessActorV1, scope: ScopeV1) => boolean) | undefined
	): boolean => {
		const workspace = workspaceOf(entry);
		if (workspace !== undefined && row.workspace !== workspace) return false;
		if (allows && row.scope && !allows(entry.actor as AccessActorV1, row.scope)) return false;
		const given = (entry.input ?? {}) as {
			notification?: unknown;
			all?: unknown;
			source?: unknown;
		};
		const at = entry.tape?.clock?.[0] ?? begun(entry);
		const human = humanOf(entry);
		if (typeof given.notification === 'string') {
			return row.id === given.notification && (human || !isPendingConfirm(row, at));
		}
		if (given.all !== true) return false;
		return (
			!row.id.startsWith('sntf_') &&
			(given.source === undefined || row.source === given.source) &&
			(human || !isPendingConfirm(row, at))
		);
	};

	/**
	 * Whether an overlapping later `notification-read` marked `row` read live (so a held action that saw it
	 * already read skipped writing `readAt` and journaled ahead of the read, #6038).
	 */
	const readMarkedByLater = async (entry: JournalEntry, row: Row): Promise<boolean> => {
		const person = row.person;
		if (typeof person !== 'string') return false;
		const allows = deps.replayScope?.()?.allows;
		const laterReads = deps.entries.filter((other) => {
			if (
				other.command !== 'notification-read' ||
				other.seq <= entry.seq ||
				other.context?.parent !== undefined ||
				other.result.success !== true ||
				page(other) !== page(entry) ||
				personOf(other) !== person
			)
				return false;
			const otherRead = (other.result.data as { read?: unknown } | undefined)?.read;
			return (
				typeof otherRead === 'number' &&
				otherRead > 0 &&
				begun(other) <= finished(entry) &&
				finished(other) >= begun(entry) &&
				canMark(other, row, allows)
			);
		});
		if (laterReads.length === 0) return false;
		for (const other of laterReads) {
			if ((other.input as { notification?: unknown } | undefined)?.notification === row.id)
				return true;
		}
		const allUnread = (await store.list<Row>(table, { person } as never)).data.filter(
			(each) =>
				each.id !== row.id &&
				each.person === person &&
				each.readAt === undefined &&
				each.cslot === undefined &&
				/^(?:ntf|sntf)_/.test(each.id)
		);
		return laterReads.some((other) => {
			const otherRead = (other.result.data as { read: number }).read;
			const otherAvailable = allUnread.filter((each) => canMark(other, each, allows)).length;
			return otherRead > otherAvailable;
		});
	};

	/**
	 * Temporarily marks unread notices accounted for by overlapping later `notification-read` entries so
	 * `entry` marks the same subset it marked live, restoring them right after (#6038 case 2).
	 */
	const holdForRead = async (entry: JournalEntry): Promise<Array<() => Promise<void>>> => {
		const recordedRead = (entry.result.data as { read?: unknown } | undefined)?.read;
		if (typeof recordedRead !== 'number' || !Number.isInteger(recordedRead) || recordedRead < 0)
			return [];
		const person = personOf(entry);
		const workspace = workspaceOf(entry);
		const allows = deps.replayScope?.()?.allows;
		const unread = (await store.list<Row>(table, { person } as never)).data.filter(
			(row) =>
				row.person === person &&
				(workspace === undefined || row.workspace === workspace) &&
				row.readAt === undefined &&
				row.cslot === undefined &&
				/^(?:ntf|sntf)_/.test(row.id) &&
				canMark(entry, row, allows)
		);
		let deficit = unread.length - recordedRead;
		if (deficit <= 0) return [];
		const overlapping = deps.entries.filter((other) => {
			if (
				other.command !== 'notification-read' ||
				other.seq <= entry.seq ||
				other.context?.parent !== undefined ||
				other.result.success !== true ||
				page(other) !== page(entry) ||
				personOf(other) !== person
			)
				return false;
			const otherRead = (other.result.data as { read?: unknown } | undefined)?.read;
			return (
				typeof otherRead === 'number' &&
				otherRead > 0 &&
				begun(other) <= finished(entry) &&
				finished(other) >= begun(entry)
			);
		});
		const laterActs = deps.entries.filter((other) => {
			if (
				other.command !== 'notification-act' ||
				other.seq <= entry.seq ||
				other.context?.parent !== undefined ||
				other.result.success !== true ||
				page(other) !== page(entry) ||
				personOf(other) !== person ||
				begun(other) > finished(entry) ||
				finished(other) < begun(entry)
			)
				return false;
			const id = (other.input as { notification?: unknown } | undefined)?.notification;
			if (typeof id !== 'string') return false;
			const held = heldAt(other, id);
			return held !== undefined && held.state !== 'pending';
		});
		if (overlapping.length === 0 && laterActs.length === 0) return [];
		const picked = new Map<string, Row>();
		// Pass 1: exact named `notification-read({ notification })` entries that marked 1 notice, plus overlapping
		// later `notification-act` entries after a confirmed run whose live call marked that notice read (#6038).
		for (const other of overlapping) {
			if (deficit <= 0) break;
			const given = (other.input ?? {}) as { notification?: unknown };
			if (typeof given.notification !== 'string') continue;
			const row = unread.find(
				(each) =>
					each.id === given.notification && !picked.has(each.id) && canMark(other, each, allows)
			);
			if (row) {
				picked.set(row.id, row);
				deficit--;
			}
		}
		for (const other of laterActs) {
			if (deficit <= 0) break;
			const id = (other.input as { notification: string }).notification;
			if (picked.has(id)) continue;
			const row = unread.find((each) => each.id === id);
			if (row) {
				picked.set(row.id, row);
				deficit--;
			}
		}
		// Pass 2: bulk `notification-read({ all: true })` entries (source-filtered first so they don't starve).
		// When a subsequent `notification-list` on this page observed each notice's write-once `readAt`, match
		// notices to the overlapping bulk read whose clock stamped them so live/replay store enumeration differences
		// (e.g. IndexedDbAdapter ID order vs MemoryAdapter insertion order) reconstruct identical timestamps (#6038).
		const observedReadAt = new Map<string, number>();
		for (const later of deps.entries) {
			if (
				later.seq <= entry.seq ||
				later.command !== 'notification-list' ||
				later.result.success !== true ||
				page(later) !== page(entry)
			)
				continue;
			const list = (
				later.result.data as
					| { notifications?: ReadonlyArray<{ id?: unknown; readAt?: unknown }> }
					| undefined
			)?.notifications;
			if (!Array.isArray(list)) continue;
			for (const item of list) {
				if (
					typeof item?.id === 'string' &&
					typeof item.readAt === 'number' &&
					!observedReadAt.has(item.id)
				)
					observedReadAt.set(item.id, item.readAt);
			}
		}
		const clocksOf = (each: JournalEntry): Set<number> => {
			const clocks = each.tape?.clock;
			return new Set(clocks && clocks.length > 0 ? clocks : [begun(each)]);
		};
		const entryClocks = clocksOf(entry);
		const bulk = overlapping
			.filter((other) => (other.input as { all?: unknown } | undefined)?.all === true)
			.sort((a, b) => {
				const aFiltered =
					(a.input as { source?: unknown } | undefined)?.source !== undefined ? 0 : 1;
				const bFiltered =
					(b.input as { source?: unknown } | undefined)?.source !== undefined ? 0 : 1;
				return aFiltered - bFiltered;
			})
			.map((other) => ({
				other,
				clocks: clocksOf(other),
				remaining: (other.result.data as { read: number }).read,
			}));
		// Sub-pass 2a: rows whose observed `readAt` matches `other`'s clock (and not `entry`'s).
		if (observedReadAt.size > 0) {
			for (const slot of bulk) {
				if (deficit <= 0) break;
				for (const row of unread) {
					if (deficit <= 0 || slot.remaining <= 0) break;
					if (picked.has(row.id) || !canMark(slot.other, row, allows)) continue;
					const seen = observedReadAt.get(row.id);
					if (seen === undefined || !slot.clocks.has(seen) || entryClocks.has(seen)) continue;
					picked.set(row.id, row);
					deficit--;
					slot.remaining--;
				}
			}
		}
		// Sub-pass 2b: avoid rows whose observed `readAt` matches `entry`'s clock (and not `other`'s); pick tail-first.
		for (const slot of bulk) {
			if (deficit <= 0) break;
			for (let i = unread.length - 1; i >= 0 && deficit > 0 && slot.remaining > 0; i--) {
				const row = unread[i] as Row;
				if (picked.has(row.id) || !canMark(slot.other, row, allows)) continue;
				const seen = observedReadAt.get(row.id);
				if (seen !== undefined && entryClocks.has(seen) && !slot.clocks.has(seen)) continue;
				picked.set(row.id, row);
				deficit--;
				slot.remaining--;
			}
		}
		// Sub-pass 2c: fallback for any remaining deficit (e.g. same-millisecond timestamps).
		for (const slot of bulk) {
			if (deficit <= 0) break;
			for (let i = unread.length - 1; i >= 0 && deficit > 0 && slot.remaining > 0; i--) {
				const row = unread[i] as Row;
				if (picked.has(row.id) || !canMark(slot.other, row, allows)) continue;
				picked.set(row.id, row);
				deficit--;
				slot.remaining--;
			}
		}
		if (deficit > 0) return [];
		const releases: Array<() => Promise<void>> = [];
		for (const [id, row] of picked) {
			await write(id, { ...row, readAt: 1 });
			releases.push(async () => write(id, row));
		}
		return releases;
	};

	/**
	 * Restores `overrides.enabled` on `workspaceApps` (never `trusted`) for one instance (called app or calling app)
	 * of an in-flight confirmed run switched off while that run was already executing (#6038 case 3).
	 */
	const holdInstanceEnabled = (
		entry: JournalEntry,
		confirmation: string,
		instance: string
	): (() => Promise<void>) | undefined => {
		const workspaceApps = deps.replayScope?.()?.workspaceApps;
		const current = workspaceApps?.get(instance);
		if (!workspaceApps || !current || current.overrides.enabled !== false) return undefined;
		// Walk back through `workspace-app-set` entries touching `enabled` for `instance` on this page to the
		// transition that actually switched it off (skipping repeated no-op `enabled: false` calls).
		let transition: JournalEntry | undefined;
		for (let i = deps.entries.length - 1; i >= 0; i--) {
			const candidate = deps.entries[i] as JournalEntry;
			if (candidate.seq >= entry.seq || page(candidate) !== page(entry)) continue;
			if (candidate.command !== 'workspace-app-set' || candidate.result.success !== true) continue;
			const given = candidate.input as { instance?: unknown; enabled?: unknown } | undefined;
			if (given?.instance !== instance || given.enabled === undefined) continue;
			if (given.enabled !== false) break;
			transition = candidate;
			const prev = (candidate.result.undoArgs as { enabled?: unknown } | undefined)?.enabled;
			if (prev !== false) break;
		}
		if (!transition) return undefined;
		const prev = (transition.result.undoArgs as { enabled?: unknown } | undefined)?.enabled;
		if (prev === false) return undefined;

		let overlapping = false;
		if (confirmation.startsWith('ntf_') || confirmation.startsWith('sntf_')) {
			const origin = entry.context?.origin;
			if (typeof origin !== 'string') return undefined;
			const act = byTrace.get(origin);
			const validAct =
				!act ||
				(act.seq > entry.seq &&
					page(act) === page(entry) &&
					order(act) < order(entry) &&
					confirms(act, confirmation));
			overlapping =
				validAct &&
				order(entry) < order(transition) &&
				begun(entry) <= finished(transition) &&
				finished(entry) >= begun(transition);
		} else if (confirmation.startsWith('cnf_')) {
			const opened = deps.entries.find(
				(each) =>
					each.seq < entry.seq &&
					page(each) === page(entry) &&
					each.command === 'prompt-settle' &&
					each.result.success === true &&
					(each.input as { open?: { id?: unknown } } | undefined)?.open?.id === confirmation
			);
			const overlayId = (opened?.result.data as { overlay?: { overlayId?: unknown } } | undefined)
				?.overlay?.overlayId;
			const dismiss =
				opened && typeof overlayId === 'string'
					? deps.entries.find(
							(each) =>
								each.seq > opened.seq &&
								each.seq < entry.seq &&
								page(each) === page(entry) &&
								each.command === 'overlay-dismiss' &&
								each.result.success === true &&
								humanOf(each) &&
								(each.input as { overlayId?: unknown; result?: unknown } | undefined)?.overlayId ===
									overlayId &&
								(each.input as { result?: unknown } | undefined)?.result === 'confirm'
						)
					: undefined;
			overlapping =
				dismiss !== undefined &&
				transition.seq > dismiss.seq &&
				order(entry) < order(transition) &&
				order(dismiss) < order(transition) &&
				finished(entry) >= begun(transition);
		}
		if (!overlapping) return undefined;

		const { enabled: _dropped, ...restOverrides } = current.overrides;
		const restored = {
			...current,
			overrides: prev === true ? { ...restOverrides, enabled: true } : restOverrides,
		};
		workspaceApps.put(restored);
		return async () => {
			workspaceApps.put(current);
		};
	};

	const holdAppEnabled = (entry: JournalEntry): Array<() => Promise<void>> => {
		// Pre-dispatch refusals in `confirmations.ts` carry `replay: 'recorded'`, and middleware refusals before
		// `confirmedRun` ran settle `declined` via `prompt-settle`. Never infer refusal from the error code alone,
		// since a running handler may legitimately forward `APP_DISABLED` or `CONFIRMATION_DECLINED`.
		if (entry.context?.replay === 'recorded') return [];
		const confirmation = entry.context?.confirmation;
		if (typeof confirmation !== 'string') return [];
		const settled = settles.get(confirmation)?.find((each) => each.entry.seq > entry.seq);
		if (settled?.state === 'declined') return [];
		const targets = new Set<string>();
		if (typeof entry.context?.instance === 'string') targets.add(entry.context.instance);
		if (typeof entry.context?.caller === 'string') targets.add(entry.context.caller);
		const releases: Array<() => Promise<void>> = [];
		for (const instance of targets) {
			const release = holdInstanceEnabled(entry, confirmation, instance);
			if (release) releases.push(release);
		}
		return releases;
	};

	/**
	 * Two-step hold for a `confirmation-group-act` whose first question was confirmed or declined on its own
	 * between the group's planning check and `host.answer(first)` (#6038 case 4).
	 */
	const holdGroupFirstRace = async (
		entry: JournalEntry
	): Promise<(() => Promise<void>) | undefined> => {
		if (
			entry.command !== 'confirmation-group-act' ||
			(entry.input as Given | undefined)?.answer !== 'confirm' ||
			!deps.onAfterList
		)
			return undefined;
		const results = (
			entry.result.data as
				| {
						results?: ReadonlyArray<{
							confirmation?: unknown;
							state?: unknown;
							error?: { code?: string };
						}>;
				  }
				| undefined
		)?.results;
		if (
			!Array.isArray(results) ||
			results.length !== 1 ||
			results[0]?.state !== 'failed' ||
			results[0]?.error?.code !== 'CONFIRMATION_GROUP_CHANGED' ||
			typeof results[0]?.confirmation !== 'string'
		)
			return undefined;
		const firstId = results[0].confirmation;
		if (!namedBy(entry).includes(firstId)) return undefined;
		if (
			deps.entries.some(
				(each) => each.context?.origin === entry.traceId && each.context?.parent === undefined
			)
		)
			return undefined;
		// Require evidence that group planning could precede the individual claim/settlement: the group began
		// before the individual confirmed run (or standalone decline) began, and overlapped it in time.
		const otherRuns = (runs.get(firstId) ?? []).filter(
			(run) => run.context?.origin !== entry.traceId && page(run) === page(entry)
		);
		const overlappingConfirm = otherRuns.some((run) => {
			const act = byTrace.get(run.context?.origin as string);
			const target = act ?? run;
			return (
				order(entry) < order(run) && begun(entry) <= begun(run) && finished(entry) >= begun(target)
			);
		});
		const overlappingDecline =
			!overlappingConfirm &&
			deps.entries.some((other) => {
				if (
					other.command !== 'notification-act' ||
					other.context?.parent !== undefined ||
					other.result.success !== true ||
					page(other) !== page(entry) ||
					other.traceId === entry.traceId
				)
					return false;
				const given = (other.input ?? {}) as Given;
				const state = (other.result.data as { state?: unknown } | undefined)?.state;
				return (
					given.notification === firstId &&
					given.answer === 'decline' &&
					state === 'declined' &&
					order(entry) < order(other) &&
					begun(entry) <= begun(other) &&
					finished(entry) >= begun(other)
				);
			});
		if (!overlappingConfirm && !overlappingDecline) return undefined;
		const stored = await read(firstId);
		const row = stored ?? (deps.hidden(firstId) as Row | undefined);
		if (!row?.confirmation) return undefined;
		// Keep `firstId` pending & unclaimed during the planning `list(table)` check.
		if (!stored || row.confirmation.state !== 'pending' || row.claim !== undefined) {
			const { claim: _claim, ...clean } = row;
			await write(firstId, {
				...clean,
				confirmation: { ...clean.confirmation, state: 'pending' },
			});
		}
		deps.onAfterList(async (listedTable) => {
			if (listedTable !== table) return;
			deps.onAfterList?.(undefined);
			if (stored?.confirmation && stored.confirmation.state !== 'pending') {
				await write(firstId, stored);
				return;
			}
			const currentRow = (await read(firstId)) ?? row;
			if (!currentRow.confirmation) return;
			await write(firstId, {
				...currentRow,
				confirmation: { ...currentRow.confirmation, state: 'pending' },
				claim: `replay:${entry.traceId ?? ''}`,
			});
		});
		return async () => {
			deps.onAfterList?.(undefined);
			if (stored && stored.readAt === undefined) {
				const after = await read(firstId);
				if (after?.readAt !== undefined && !(await readMarkedByLater(entry, stored))) {
					await write(firstId, { ...stored, readAt: after.readAt });
					return;
				}
			}
			await write(firstId, stored);
		};
	};

	/**
	 * Temporarily opens an experiment-gated app's gate during replay for a single call that started before an
	 * overlapping `experiment-disable` on the same page (#6164 case 1c). Never delays live `experiment-disable`,
	 * and refuses non-overlapping, post-disable, or never-enabled entries.
	 */
	const holdExperimentGate = (entry: JournalEntry): (() => Promise<void>) | undefined => {
		if (
			entry.context?.replay === 'recorded' ||
			entry.result.error?.code === 'APP_NOT_READY' ||
			entry.result.error?.code === 'COMMAND_NOT_FOUND' ||
			typeof entry.context?.instance !== 'string'
		)
			return undefined;
		const gate = deps.replayScope?.()?.experimentGate;
		const instance = entry.context.instance;
		const expId = gate?.experimentOf(instance);
		if (!gate || !expId) return undefined;
		// Find the most recent `experiment-disable` on this page that actually turned `expId` off.
		let disable: JournalEntry | undefined;
		let disableIdx = -1;
		for (let i = deps.entries.length - 1; i >= 0; i--) {
			const candidate = deps.entries[i] as JournalEntry;
			if (candidate.seq >= entry.seq || page(candidate) !== page(entry)) continue;
			if (candidate.result.success !== true) continue;
			if (
				(candidate.command === 'experiment-enable' || candidate.command === 'experiment-disable') &&
				(candidate.input as { experiment?: unknown } | undefined)?.experiment === expId
			) {
				const on = (candidate.result.data as { on?: unknown } | undefined)?.on;
				if (candidate.command === 'experiment-disable' && on === false) {
					disable = candidate;
					disableIdx = i;
				}
				break;
			}
		}
		if (!disable) return undefined;
		// Verify `expId` was actually enabled before `disable` (so a never-enabled app cannot be forged open).
		let wasOn = false;
		for (let i = disableIdx - 1; i >= 0; i--) {
			const prior = deps.entries[i] as JournalEntry;
			if (prior.result.success !== true) continue;
			if (
				(prior.command === 'experiment-enable' || prior.command === 'experiment-disable') &&
				(prior.input as { experiment?: unknown } | undefined)?.experiment === expId
			) {
				wasOn = (prior.result.data as { on?: unknown } | undefined)?.on === true;
				break;
			}
		}
		if (!wasOn) return undefined;
		if (
			order(entry) >= order(disable) ||
			begun(entry) > finished(disable) ||
			finished(entry) < begun(disable)
		)
			return undefined;
		const docId = (entry.input as { document?: unknown } | undefined)?.document;
		const isMut = deps.isMutation ?? (() => false);
		const isApp = (cmd: string) => deps.replayScope?.()?.isAppCommand?.(cmd) === true;
		const queuedAcrossDisable =
			typeof docId === 'string' &&
			isMut(entry.command) &&
			deps.entries.some(
				(other) =>
					other.traceId !== entry.traceId &&
					other.context?.parent === undefined &&
					page(other) === page(entry) &&
					(other.input as { document?: unknown } | undefined)?.document === docId &&
					canHoldDocumentChain(other, isMut, isApp) &&
					order(other) < order(entry) &&
					finished(other) > finished(disable)
			);
		const keepReadOnly = queuedAcrossDisable || entry.result.error?.code === 'STORE_WRITE_IN_QUERY';
		const release = gate.hold(instance, keepReadOnly);
		return release ? async () => release() : undefined;
	};

	return {
		async during(entry, replay) {
			// A nested call is answered from its record.
			if (!entry || entry.context?.parent !== undefined) return replay();
			const letGo: Array<() => Promise<void>> = [];
			try {
				letGo.push(...holdAppEnabled(entry));
				const expRelease = holdExperimentGate(entry);
				if (expRelease) letGo.push(expRelease);
				// A refused action found no claim (or could not have marked notices read).
				if (entry.result.success === true) {
					if (entry.command === 'confirmation-list') {
						letGo.push(...(await holdForList(entry)));
					} else if (entry.command === 'notification-read') {
						letGo.push(...(await holdForRead(entry)));
					} else if (entry.command === 'prompt-settle') {
						const settle = (
							entry.input as { settle?: { id?: unknown; state?: unknown } } | undefined
						)?.settle;
						const settleId = settle?.id;
						if (typeof settleId === 'string') {
							const before = await read(settleId);
							const settledView =
								before?.confirmation && settle?.state === 'confirmed'
									? {
											...before,
											confirmation: { ...before.confirmation, state: 'confirmed' },
										}
									: before;
							if (
								before &&
								before.readAt === undefined &&
								settledView &&
								(await readMarkedByLater(entry, settledView))
							) {
								letGo.push(async () => {
									const after = await read(settleId);
									if (!after || after.readAt === undefined) return;
									const { readAt: _dropped, ...unread } = after;
									await write(settleId, unread as Row);
								});
							}
						}
					} else {
						const groupFirst = await holdGroupFirstRace(entry);
						if (groupFirst) {
							letGo.push(groupFirst);
						} else {
							for (const id of namedBy(entry)) {
								const release = await hold(entry, id);
								if (release) letGo.push(release);
							}
						}
					}
				}
				return await replay();
			} finally {
				for (let i = letGo.length - 1; i >= 0; i--) await letGo[i]?.();
			}
		},
	};
}

/**
 * Whether a successful `prompt-settle` entry closed or replaced a suggestion prompt for a later `palette-run` fill on
 * the same page (#6163). Spending at `prompt-settle` matches live order (before the prompt closes and before the child
 * runs), so overlapping retries, approval-health reads and second suggestion opens stay in step on replay.
 */
export async function spendSuggestionAtSettle(
	entry: JournalEntry,
	ordered: readonly JournalEntry[],
	pageOf: (traceId: string | undefined) => string | undefined,
	record: KernelPartsInternals['recordedSuggestion']
): Promise<void> {
	if (entry.command !== 'prompt-settle' || entry.result.success !== true) return;
	const settleInput = entry.input as { close?: unknown; reason?: unknown } | undefined;
	const prompt = settleInput?.close;
	if (
		typeof prompt !== 'string' ||
		(settleInput?.reason !== 'user' && settleInput?.reason !== 'replaced')
	)
		return;
	const page = pageOf(entry.traceId);
	const fill = ordered.find((candidate) => {
		if (
			candidate.seq <= entry.seq ||
			candidate.command !== 'palette-run' ||
			pageOf(candidate.traceId) !== page ||
			candidate.context?.parent !== undefined ||
			candidate.context?.caller !== undefined ||
			candidate.contextDigest.interface !== 'palette' ||
			candidate.actor?.kind === 'agent'
		)
			return false;
		const fillInput = candidate.input as
			| { command?: unknown; prompt?: unknown; suggestion?: unknown }
			| undefined;
		if (
			typeof fillInput?.command !== 'string' ||
			fillInput.command.startsWith('pack:') ||
			fillInput.prompt !== prompt ||
			fillInput.suggestion !== undefined
		)
			return false;
		return (
			typeof candidate.traceId === 'string' &&
			ordered.some(
				(child) =>
					child.context?.origin === candidate.traceId &&
					child.seq > entry.seq &&
					child.seq < candidate.seq &&
					pageOf(child.traceId) === page &&
					child.context?.parent === undefined &&
					child.context?.caller === undefined &&
					child.contextDigest.interface === 'palette' &&
					child.actor?.kind !== 'agent' &&
					(child.command === fillInput.command ||
						(child.command === 'task-start' &&
							((child.input as { command?: unknown } | undefined)?.command === fillInput.command ||
								child.context?.oversized === true)))
			)
		);
	});
	if (!fill) return;
	const command = (fill.input as { command: string }).command;
	const now = fill.tape?.clock?.[0] ?? (Date.parse(fill.timestamp) || 0);
	await record?.(prompt, now, fill.actor, command);
}

/**
 * Whether a journaled chained document mutation was refused `DOCUMENT_NOT_FOUND` after passing Line 2 and waiting
 * behind an earlier write on the same document while a concurrent `project-update` closed its project (#6164 case 4).
 * Used only during replay to let Line 2 fall through to `resources()` (`find()`); never invokes the handler.
 */
export function shouldCheckDocumentRefusal(
	entry: JournalEntry | undefined,
	ordered: readonly JournalEntry[],
	pageOf: (traceId: string | undefined) => string | undefined,
	orderOf: (entry: JournalEntry) => number,
	isMutation: (command: string) => boolean,
	isAppCommand: (command: string) => boolean = () => false
): boolean {
	if (
		entry?.result.success !== false ||
		entry.result.error?.code !== 'DOCUMENT_NOT_FOUND' ||
		entry.context?.parent !== undefined ||
		(typeof entry.context?.instance !== 'string' && !isAppCommand(entry.command)) ||
		!isMutation(entry.command)
	)
		return false;
	const projectId = (entry.context?.scope as ScopeV1 | undefined)?.project;
	const docId = (entry.input as { document?: unknown } | undefined)?.document;
	if (typeof projectId !== 'string' || typeof docId !== 'string') return false;
	const entryPage = pageOf(entry.traceId);
	const entryOrder = orderOf(entry);
	const entryBegun = begun(entry);
	const entryFinished = finished(entry);
	const person =
		entry.actor?.kind === 'human'
			? entry.actor.id
			: entry.actor?.kind === 'agent'
				? entry.actor.onBehalfOf
				: undefined;
	for (const update of ordered) {
		if (
			update.seq >= entry.seq ||
			update.command !== 'project-update' ||
			update.result.success !== true ||
			pageOf(update.traceId) !== entryPage
		)
			continue;
		const updatedId = (update.result.data as { id?: unknown } | undefined)?.id;
		const askedAccess = (
			update.input as { access?: { mode?: unknown; members?: unknown } } | undefined
		)?.access;
		if (updatedId !== projectId || askedAccess === undefined) continue;
		if (orderOf(update) <= entryOrder) continue;
		const updateBegun = begun(update);
		const updateFinished = finished(update);
		if (entryBegun > updateFinished || entryFinished < updateBegun) continue;
		// Confirm `update` actually transitioned the project from open to closed for this actor's person (#6164).
		const prevAccess = (
			update.result.undoArgs as { access?: { mode?: unknown; members?: unknown } } | undefined
		)?.access;
		const wasOpen =
			prevAccess?.mode === 'workspace' ||
			(prevAccess?.mode === 'restricted' &&
				typeof person === 'string' &&
				Array.isArray(prevAccess.members) &&
				prevAccess.members.includes(person));
		const nowClosed =
			askedAccess.mode === 'restricted' &&
			(typeof person !== 'string' ||
				!Array.isArray(askedAccess.members) ||
				!askedAccess.members.includes(person));
		if (!wasOpen || !nowClosed) continue;
		// Require an earlier overlapping document-chained mutation that could actually hold `documents.serial(docId)`.
		const heldChain = ordered.some((other) => {
			if (
				other.traceId === entry.traceId ||
				other.context?.parent !== undefined ||
				pageOf(other.traceId) !== entryPage ||
				!canHoldDocumentChain(other, isMutation, isAppCommand)
			)
				return false;
			const otherDoc = (other.input as { document?: unknown } | undefined)?.document;
			if (otherDoc !== docId) return false;
			if (orderOf(other) >= entryOrder) return false;
			return begun(other) <= entryFinished && finished(other) >= updateBegun;
		});
		if (heldChain) return true;
	}
	return false;
}

/** The commands whose recorded answer a replay reads, since what gave it is not there: `recordedResult`. */
export const RECORDED_ANSWERS: ReadonlySet<string> = new Set([
	'shell-open',
	'account-delete',
	// Phase 7's step 11 (its 10.3): the offer's server answer, after the `offered` mark it writes again.
	'app-publish-team',
	// Step 12 (its 10.3): the version an own install resolved, which the replay installs again.
	'app-install',
	// Step 13 (its 10.3): the revocation's server answer, which `route()`'s after-answer hook writes again.
	'app-revoke',
	// D266: whether a new draft's starter ran in projects, which one made before does not.
	'app-create',
	// Phase 7's step 17 (its 13.3): a check's grade, which a replay takes instead of asking a model.
	'app-check',
	// What a sync of the connected apps found once they had answered (D263), when more may have closed since.
	'document-sync',
]);

/** Whether `command` is a mutation in any of the given command registries (#6164). */
export function isMutationIn(
	registries: readonly (
		| { listCommands(): readonly { name: string; mutation?: boolean }[] }
		| undefined
	)[],
	command: string
): boolean {
	return registries.some((reg) =>
		reg?.listCommands().some((c) => c.name === command && c.mutation)
	);
}

/** Whether `entry` is eligible to carry a recorded enforcement-gate autonomy decision on replay (#6164). */
export function hasGatedAutonomy(entry: JournalEntry, gate: string | undefined): boolean {
	return (
		entry.context?.autonomy !== undefined &&
		(entry.contextDigest.interface === 'agent' ||
			(entry.contextDigest.interface === 'mcp' && gate === 'principal')) &&
		entry.context?.caller === undefined &&
		entry.context?.confirmation === undefined
	);
}

/** A replay's {@link RecordedGateV1}: the call's journaled decision and taint sources, for the enforcement gate. */
export const recordedGate: RecordedGateV1 = (context, autonomy, taint) => {
	const fields = context as Record<string | symbol, unknown>;
	// Only top-level `agent` or hosted `mcp` calls (without caller or confirmation) can hold an
	// enforcement decision (`copilot/enforce.ts`); ignore forged `autonomy` on any other interface (#6164).
	if (
		autonomy !== undefined &&
		context.parent === undefined &&
		(context.interface === 'agent' || context.interface === 'mcp') &&
		fields.caller === undefined &&
		fields.confirmation === undefined
	)
		fields[RECORDED_AUTONOMY] = autonomy;
	fields[RECORDED_TAINT] = Array.isArray(taint) ? taint : [];
};

/** What a replay takes from the kernel's late parts as they are installed. */
export function holdParts(
	internals: KernelPartsInternals,
	...[parts, scope, apps]: Parameters<NonNullable<KernelPartsInternals['installed']>>
): void {
	internals.recordedRun = parts.confirmations.recorded;
	internals.recordedReshow = parts.confirmations.recordedReshow;
	internals.recordedSuggestion = parts.confirmations.recordedSuggestion;
	internals.recordTaint = parts.copilot.recordTaint;
	internals.replayScope = {
		workspaceApps: scope.workspaceApps,
		allows: (actor, at) => scope.allows(actor, at),
		isAppCommand: (name) => apps().owners.has(name),
		experimentGate: parts.replayExperimentGate,
	};
}

/** Clear every replay-only callback from `internals` once `replayKernel` finishes, so a kept kernel goes live. */
export function clearReplayInternals(internals: KernelPartsInternals): void {
	internals.replaying = false;
	delete internals.recordedGate;
	delete internals.installed;
	delete internals.answerNested;
	delete internals.nestedUnrecorded;
	delete internals.actorOf;
	delete internals.recordedResult;
	delete internals.drive;
	delete internals.startPage;
	delete internals.recordedRun;
	delete internals.recordedReshow;
	delete internals.recordedSuggestion;
	delete internals.recordedAnswers;
	delete internals.recordTaint;
	delete internals.replayScope;
	delete internals.events;
}
