/**
 * @fileoverview What a replay (`replayKernel`, `testing.ts`) does for a question an app's nested call raised (#5694).
 * The nested call is answered from its record, so its confirmation would never be in the replay's inbox, and a later
 * read or answer of it would diverge. Here its gates run again, with its handler answered from the record.
 */

import type { CommandContext, CommandResult, JournalEntry } from '@lushly-dev/afd-core';
import { createAppCallRegistry, type DirectCommandRegistry } from '@lushly-dev/afd-server/direct';
import type { ProjectionV4, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { type DataAdapter, runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import { appCallGranted } from './call-grant.js';
import { RECORDED_ANSWER, type RecordedAnswerV1 } from './journal-order.js';
import type { KernelParts } from './kernel.js';

type BusNotes = { raised?: { notification?: string } };

const raisedIn = (context: { bus?: unknown } | undefined): boolean =>
	(context?.bus as BusNotes | undefined)?.raised !== undefined;

const declined = ({ result }: JournalEntry): boolean =>
	result.error?.code === 'CONFIRMATION_DECLINED';

export interface NestedAsksDeps {
	parts: Pick<KernelParts, 'kernel' | 'mcpOptions' | 'registries'>;
	entries: readonly JournalEntry[];
	byTrace: ReadonlyMap<string | undefined, JournalEntry>;
	deployment: ProjectionV4 | ProjectionV5 | undefined;
	store: DataAdapter;
	/** The inbox's table, given by `testing.ts`: the kernel's core imports nothing of `settings/`. */
	table: string;
	/** Runs a call on `registry`, or on the one its entry was recorded on. */
	run(
		name: string,
		input: unknown,
		context: CommandContext,
		entry: JournalEntry,
		registry?: DirectCommandRegistry
	): Promise<CommandResult>;
	/** Whether `result` is the entry's, less what every replay ignores. */
	same(result: CommandResult, entry: JournalEntry): boolean;
	/** Whether two JSON values are equal. */
	equal(a: unknown, b: unknown): boolean;
	/** The page the entry's call was made on. */
	page(entry: JournalEntry): unknown;
	/** Reports the call as diverged. */
	differs(traceId: string, problem: string): void;
}

export interface NestedAsks {
	/** The replay is past `entry`, on `context`: asks again what it asked, and shows what its nested calls asked. */
	replayed(entry: JournalEntry, context: CommandContext): Promise<void>;
	/** A question no other call sees yet, by its id, as it stands. */
	hidden(id: string): object | undefined;
	/**
	 * The entries ended: a call still waiting for an earlier question's end diverges, unless a page may have closed, or the
	 * journal stopped, before that end was journaled.
	 */
	end(): void;
}

type Row = { id: string } & Record<string, unknown>;

export function createNestedAsks(deps: NestedAsksDeps): NestedAsks {
	const { parts, byTrace, store, table } = deps;
	const asked = new Set(deps.entries.map(({ context }) => context?.parent));
	const last = new Map<string | undefined, number>();
	for (const { traceId, seq } of deps.entries) last.set(traceId, seq);
	/** Calls asked after an earlier question (`on`) ended, whose end the journal holds later, in order. */
	let waiting: Array<{ entry: JournalEntry; context: CommandContext; on: string }> = [];
	/** The `seq` of the entry the replay is at. */
	let at = 0;
	/** By row, what a nested question changed that no other call sees yet, and the top-level call it waits for. */
	const hidden = new Map<string, { root: string; was?: Row; now?: Row }>();

	/** The entries `entry` ran under, the nearest first: none twice, whatever a changed journal says. */
	const above = (entry: JournalEntry): JournalEntry[] => {
		const chain: JournalEntry[] = [];
		let next = byTrace.get(entry.context?.parent as string | undefined);
		while (next && next !== entry && !chain.includes(next)) {
			chain.push(next);
			next = byTrace.get(next.context?.parent as string | undefined);
		}
		return chain;
	};

	/**
	 * Whether the confirmations' gate wrote to the inbox for this nested call: it raised a confirmation, which the
	 * entry's `bus` names, or refused a declined call again, which counts on the declined one. A question the slot asked
	 * is neither: the entry's `confirmation` names it, and its own `prompt-settle` entries write it. Nor is a refusal its
	 * handler passed on from a call of its own.
	 */
	const asks = (entry: JournalEntry): boolean =>
		entry.traceId !== undefined &&
		entry.context?.parent !== undefined &&
		entry.context.confirmation === undefined &&
		(raisedIn(entry.context) || (declined(entry) && !asked.has(entry.traceId)));

	/**
	 * The registry a call an app made runs on: undefined for the one its entry was recorded on, whose grant check is the
	 * live one, and `false` for a call the app could not make. A replay connects to no mounted instance, so the live check
	 * would refuse every call to one: for those the grant's rule is asked here (phase 5 specification, 9.1), over the
	 * catalog the journal holds, and only the connection is left out. The chain is the kernel's own.
	 */
	const admitted = (entry: JournalEntry): DirectCommandRegistry | undefined | false => {
		const name = entry.command;
		const caller = entry.context?.caller;
		if (entry.contextDigest.interface !== 'apps') {
			const owner = parts.kernel.listCommands().find((command) => command.name === name)?.instance;
			return typeof caller === 'string' && owner !== undefined && owner !== caller
				? false
				: undefined;
		}
		const refreshed = deps.entries.findLast(({ command, seq, result }) => {
			const { catalog } = (result.data ?? {}) as { catalog?: { commands?: unknown } };
			return (
				command === 'app-instance-refresh' &&
				seq < entry.seq &&
				Array.isArray(catalog?.commands) &&
				catalog.commands.some((each) => each?.name === name)
			);
		});
		if (!refreshed) return undefined;
		const { instance } = refreshed.result.data as { instance: string };
		const app = deps.deployment?.apps.find((each) => each.instance === instance)?.app;
		const served = parts.mcpOptions();
		const command = served?.commands.find((each) => each.name === name);
		if (typeof caller !== 'string' || app === undefined || !served || !command) return false;
		let manifest: ReturnType<typeof parts.kernel.appPort>['manifest'];
		try {
			manifest = parts.kernel.appPort(caller).manifest;
		} catch {
			return false;
		}
		const callee = {
			app,
			instance,
			...(command.expose?.apps === true ? { apps: true as const } : {}),
		};
		const grants = new Set((manifest.grants ?? []).map((grant) => grant.name as string));
		const calls = (manifest as { calls?: Parameters<typeof appCallGranted>[4] }).calls;
		if (!appCallGranted(callee, name, caller, grants, calls)) return false;
		return createAppCallRegistry([command], {
			middleware: [...served.middleware],
			contextFields: parts.registries.palette.contextFields,
			callGrant: () => true,
		});
	};

	const rows = async (): Promise<Map<string, Row>> =>
		new Map((await store.list<Row>(table)).data.map((row) => [row.id, row]));
	/** Puts rows back whole: a `put` merges. */
	const write = async (changes: ReadonlyArray<[string, Row | undefined]>): Promise<void> => {
		if (changes.length === 0) return;
		const { summary } = await runBatch(
			store,
			changes.flatMap(([id, data]): TypedBatchOperation[] => [
				{ op: 'remove', table, id },
				...(data ? [{ op: 'put' as const, table, id, data }] : []),
			])
		);
		if (summary.failed > 0) throw new Error('The replay could not write the inbox');
	};

	/**
	 * Asks again at the entry's own turn, in the state the live call was asked in, and hides what it wrote until its
	 * top-level call has replayed: the journal's order counts a nested write as that call's (`journal-order.ts`), so a
	 * read that did not see the question may be journaled between the two. It answers the
	 * earlier question that still waits here and did not live, when that one's end is not replayed yet.
	 */
	async function ask(entry: JournalEntry, given: CommandContext): Promise<string | undefined> {
		const traceId = entry.traceId as string;
		const differs = () => {
			deps.differs(
				traceId,
				`The nested call '${entry.command}' asked the person other than its entry`
			);
			return undefined;
		};
		const registry = admitted(entry);
		if (registry === false) return differs();
		const top = above(entry).at(-1);
		// One whose top-level call left no entry, or an earlier one (it did not wait for this), is seen from here.
		const later = top?.context?.parent === undefined && (last.get(top?.traceId) ?? 0) > at;
		const root = later ? top?.traceId : undefined;
		await write([...hidden].map(([id, { now }]) => [id, now]));
		const before = await rows();
		// On the entry's own context and tape, as for a top-level call the gates decided (#1936), and a copy for each
		// time, as the gates take what they read from it.
		const answer: RecordedAnswerV1 = { result: entry.result, answered: false };
		const context: CommandContext = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(given)
		);
		(context as Record<symbol, unknown>)[RECORDED_ANSWER] = answer;
		const result = await deps.run(
			entry.command,
			entry.input,
			context,
			entry,
			registry || undefined
		);
		const after = await rows();
		const wrote = [...new Set([...before.keys(), ...after.keys()])].filter(
			(id) => !deps.equal(before.get(id), after.get(id))
		);
		for (const id of root === undefined ? [] : wrote) {
			const held = hidden.get(id);
			const was = held ? held.was : before.get(id);
			const now = after.get(id);
			hidden.set(id, { root: root as string, ...(was ? { was } : {}), ...(now ? { now } : {}) });
		}
		await write([...hidden].map(([id, { was }]) => [id, was]));
		// A handler that was reached was not asked about: the gates let through what the record says they held.
		if (raisedIn(entry.context) && answer.answered) return differs();
		if (deps.same(result, entry)) return undefined;
		// An earlier question still waits here, and did not live: its answer or withdrawal, made while the app's call ran, is
		// journaled after that call.
		const { notification } = (result.error?.details ?? {}) as { notification?: unknown };
		return result.error?.code === 'CONFIRMATION_PENDING' &&
			wrote.length === 0 &&
			typeof notification === 'string'
			? notification
			: differs();
	}

	/** Whether the question still waits for the person, a hidden one too. */
	const waits = (row: Row | undefined): boolean =>
		(row?.confirmation as { state?: unknown } | undefined)?.state === 'pending';

	/**
	 * Whether the page's entries may lack an answer or withdrawal made there, which is journaled after every call that
	 * still ran: a nested call is here and its top-level one is not, or nothing on the page follows the two.
	 */
	const cut = (page: unknown): boolean => {
		const made = deps.entries.filter((each) => deps.page(each) === page);
		const end = made.at(-1)?.seq ?? 0;
		return made.some((each) => {
			if (each.context?.parent === undefined) return false;
			const top = above(each).at(-1);
			if (!top || top.context?.parent !== undefined) return true;
			return Math.max(each.seq, last.get(top.traceId) ?? 0) >= end;
		});
	};

	/** The pages from the one that asked the question `on` to the entry's: it ended on one of them. */
	const pages = (on: string, { seq }: JournalEntry): Set<unknown> => {
		const from = deps.entries.find(
			({ context }) => (context?.bus as BusNotes | undefined)?.raised?.notification === on
		);
		return new Set(
			deps.entries
				.filter((each) => each.seq >= (from?.seq ?? seq) && each.seq <= seq)
				.map(deps.page)
		);
	};

	return {
		async replayed(entry, context) {
			at = entry.seq;
			if (asks(entry)) {
				const on = await ask(entry, context);
				if (on !== undefined) waiting.push({ entry, context, on });
			}
			if (entry.context?.parent !== undefined) return;
			const shown = [...hidden].filter(([, { root }]) => root === entry.traceId);
			for (const [id] of shown) hidden.delete(id);
			await write(shown.map(([id, { now }]) => [id, now]));
			const again = waiting;
			waiting = [];
			for (const each of again) {
				const row = hidden.get(each.on)?.now ?? (await rows()).get(each.on);
				const on = waits(row) ? each.on : await ask(each.entry, each.context);
				if (on !== undefined) waiting.push({ ...each, on });
			}
		},
		hidden: (id) => hidden.get(id)?.now,
		end() {
			for (const { entry, on } of waiting) {
				if ([...pages(on, entry)].some(cut)) continue;
				deps.differs(
					entry.traceId as string,
					`The nested call '${entry.command}' came after an answer or withdrawal the journal lacks`
				);
			}
		},
	};
}
