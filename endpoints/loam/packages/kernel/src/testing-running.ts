/**
 * @fileoverview What a replay (`replayKernel`, `testing.ts`) does for a question answered or withdrawn again while the
 * call its first confirm started still ran (#5834). Live, the first confirm claims the question before it runs the call,
 * so the second action changes nothing. The journal holds that action before the confirm, which has yet to finish, so a
 * replay finds no claim: it would end the question, or run the call, or answer as if the confirm were over. Here the
 * question is held for that one action as the live one was.
 */

import type { JournalEntry } from '@lushly-dev/afd-core';
import { type DataAdapter, runBatch } from '@lushly-dev/local-db';

type Row = { id: string; confirmation?: Record<string, unknown> } & Record<string, unknown>;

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
			// What the action itself wrote stays, as that the person has read it.
			const { claim: _claim, ...left } = (await read(id)) ?? row;
			const confirmation = { ...left.confirmation };
			if (confirmation.state === as) confirmation.state = state;
			await write(id, stored ? ({ ...left, confirmation } as Row) : undefined);
		};
	};

	return {
		async during(entry, replay) {
			// A nested call is answered from its record, and one that was refused found no claim.
			if (!entry || entry.context?.parent !== undefined || entry.result.success !== true)
				return replay();
			const letGo: Array<() => Promise<void>> = [];
			try {
				for (const id of namedBy(entry)) {
					const release = await hold(entry, id);
					if (release) letGo.push(release);
				}
				return await replay();
			} finally {
				for (const release of letGo) await release();
			}
		},
	};
}
