/**
 * @fileoverview Taint (phase 5 specification, 5.3; D144): the mark a copilot session carries once content entered its
 * context. A middleware sees every call that carries a copilot trace, the copilot's own and every call nested in one
 * (an app's under a `calls` grant included), and the shell's run of a call a person confirmed, which carries the
 * trace its confirmation stored (6.2). Whatever result would put content before the model taints the session from its
 * source, the first time, whatever the model then does: a part labelled `"trust": "content"`, a mounted result its
 * entry does not label per part, and a confirmation's stored outcome, by the labels of the run it was.
 *
 * What it keeps:
 *
 * - on the session's record, `taint`, each source once with when it first entered (3.4), for the session's life;
 * - by trace, until the agent port's half reads it, the labels of a top-level call and of every call nested in it;
 * - by confirmation, the labels of a confirmed run (`copilot-outcome-labels`), so reading its outcome back taints as
 *   that run did (5.1's row for a stored outcome);
 * - by app instance, the mounts whose content it received on any call, the copilot's or not (`copilot-app-taint`, T20):
 *   its answer to a traced call is that content whole, since it may return what it read by its activation client or
 *   keeps in a cache, its own store included, which outlives the page.
 *
 * In the `late-copilot` chunk; it imports types alone.
 */

import type { CommandContext, CommandMiddleware, CommandResult } from '@lushly-dev/afd-core';
import { type BatchPutOperation, type DataAdapter, runBatch } from '@lushly-dev/local-db';
import type { KernelFieldContext } from '../context-fields.js';
import {
	APP_ANSWERED,
	type LabelledCommandV1,
	labelResult,
	mergeLabels,
	mountOf,
	type ResultLabelsV1,
	STORED,
} from './labels.js';

/** Set by the kernel on an outside agent's top-level call (`CallOptions.onLabels`); by `Symbol.for`, as first paint sets it. */
const LABEL_SINK = Symbol.for('dev.loam/label-sink');

import type {
	CopilotCallV1,
	CopilotDelegationV1,
	CopilotSessionV1,
	CopilotTraceV1,
} from './types.js';
import { marksUnit } from './units.js';

/** A confirmed run's labels, by its confirmation's id (5.1, 6.2). */
export const OUTCOME_LABELS_TABLE = 'copilot-outcome-labels';

/** The mounts whose content an app instance received (T20), one row for each pair, kept for the store's life. */
export const APP_TAINT_TABLE = 'copilot-app-taint';

/** One mount's content received by one app instance. No person's: an app's own store is the workspace's too. */
export interface AppTaintV1 {
	/** `<instance>~<source>`: one row a pair, so two tabs writing at once lose none. */
	id: string;
	instance: string;
	source: string;
	at: number;
}

/** Specialist delegation records table (9.5). */
export const COPILOT_DELEGATION_TABLE = 'copilot-delegation';

/** One confirmed run's labels, kept with the confirmation's id. Each carries `person`, as every row of the store. */
export interface OutcomeLabelsV1 {
	id: string;
	person: string;
	session: string;
	labels: ResultLabelsV1;
	/** When the run kept them: a row past {@link OUTCOME_LABELS_DAYS} goes when its person's next one is kept (I13). */
	at: number;
}

/** A stored outcome's labels are kept as long as a session (3.4's default 90 days). */
export const OUTCOME_LABELS_DAYS = 90;

export interface TaintDeps {
	store: DataAdapter;
	/** The copilot's session table (3.4). */
	sessionTable: string;
	/** The copilot's delegation table (9.5): atomically updated beside `sessionTable` on delegation taint. */
	delegationTable?: string;
	/** Notified when taint sources are added to an active delegation so live memory matches the store (9.5). */
	onDelegationTainted?(delegation: string, sources: readonly string[]): void;
	/** What 5.1 needs of a command. */
	commandOf(name: string): LabelledCommandV1;
	/**
	 * The mounted instances whose servers' words a shell read's result can carry (a catalog listing, B1): `whole` ones,
	 * content, and `per-part` ones, their claims.
	 */
	mountWordsOf(
		name: string,
		input: unknown,
		result: CommandResult
	): { whole: string[]; vouched: string[] };
	/**
	 * The app instances whose own words a shell read's `data` gives back (T20, D200): its notices, its selection, and the
	 * shell records it wrote. Anything not an instance's name is dropped. Absent: none.
	 */
	appWordsOf?:
		| ((name: string, input: unknown, data: Record<string, unknown>) => unknown[])
		| undefined;
	personOf(context: CommandContext): string | undefined;
	now(context: CommandContext): number;
	/** A unit's submit (7.3), whose result never reaches the parent. Absent: none. */
	submitting?(trace: CopilotTraceV1): boolean;
}

export interface Taint {
	/** Outermost in the copilot's gate: records what each traced call's result puts before the model. */
	record: CommandMiddleware;
	/** The sources a session is tainted from, in the order they entered. */
	sourcesOf(session: string): Promise<string[]>;
	/** The mounts whose content an app instance has received (T20). */
	heldBy(instance: string): Promise<string[]>;
	/**
	 * Atomically commit a new turn row, optional initial run row, and any attachment taint sources on the session row,
	 * serialized on the session's taint queue (3.5, 5.1, 5.3, 9.8).
	 */
	commitTurn(
		session: string,
		sources: readonly string[],
		at: number,
		turnTable: string,
		turnId: string,
		turnRow: Record<string, unknown>,
		runWrite?: { table: string; id: string; row: Record<string, unknown> }
	): Promise<CopilotSessionV1 | undefined>;
	/** Atomically persist a delegation record (and optional initial run row) serialized on the session's taint queue (9.5, 9.8). */
	writeDelegation(
		session: string,
		delegation: CopilotDelegationV1,
		runWrite?: { table: string; id: string; row: Record<string, unknown> }
	): Promise<CopilotDelegationV1>;
	/** Replace a withdrawn confirmation id on persisted turn and delegation call entries inside the session queue (#3584). */
	replaceNotification(
		session: string,
		turnTable: string,
		oldId: string,
		nextId: string
	): Promise<void>;
	/** The labels of a top-level traced call, once, for the agent port's half (3.4). */
	take(trace: CopilotTraceV1): ResultLabelsV1 | undefined;
}

const keyOf = (trace: CopilotTraceV1) =>
	`${trace.session}/${trace.turn}/${trace.delegation ?? ''}/${trace.call}`;

/** A stored outcome whose run kept no labels: content whole, tainting from `confirmation` (the review's B9). */
const UNLABELLED: ResultLabelsV1 = Object.freeze({
	mode: 'whole',
	source: 'confirmation',
	counts: { content: 1, server: 0, trusted: 0 },
	sources: ['confirmation'],
}) as ResultLabelsV1;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const mergeSources = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];

/** An app's result as the content, whole, of the mounts it may carry: which of its fields do, the kernel cannot tell. */
const givenWhole = (labels: ResultLabelsV1, from: readonly string[]): ResultLabelsV1 => ({
	...labels,
	mode: 'whole',
	source: from[0] as string,
	counts: { content: Math.max(1, labels.counts.content), server: 0, trusted: 0 },
	sources: mergeSources(labels.sources, from),
});

const putOp = (table: string, id: string, data: unknown): BatchPutOperation => ({
	op: 'put',
	table,
	id,
	data: data as Record<string, unknown>,
});

/** `documents/kit-content.ts`' `KIT_GIVEN_BY`: the registered symbol, so this chunk imports nothing of that one. */
const KIT_GIVEN_BY = Symbol.for('loam.kit-given-by');

/**
 * Before the instance in a writer that is a connected app itself (`documents/connected-record.ts`' `mountWriter`; D263): a
 * source of its own, named as one, so its words stay marked once it is off or removed.
 */
const MOUNT_WRITER = /^mount:/;

export function createTaint(deps: TaintDeps): Taint {
	const { store } = deps;
	const dlgTable = deps.delegationTable ?? COPILOT_DELEGATION_TABLE;
	/** The sources nested calls added while a top-level call runs, by its trace (5.3). */
	const nested = new Map<string, Set<string>>();
	/** The sources an outside agent's call and the calls nested in it added, by each one's trace ID (#4181). */
	const outside = new Map<string, Set<string>>();
	/** A top-level call's labels until the port's half reads them; bounded, as a refused path may never read. */
	const taken = new Map<string, ResultLabelsV1>();
	/** One write at a time per session, so two sources entering together both land. */
	const writing = new Map<string, Promise<unknown>>();

	async function sourcesOf(session: string): Promise<string[]> {
		const row = await store.get<CopilotSessionV1>(deps.sessionTable, session);
		return (row?.taint ?? []).map((each) => each.source);
	}

	/** The mounts whose content `instance` has received (T20), or the mount a writer is (D263). */
	async function heldBy(instance: string): Promise<string[]> {
		if (MOUNT_WRITER.test(instance)) return [instance.replace(MOUNT_WRITER, '')];
		const rows = (await store.list<AppTaintV1>(APP_TAINT_TABLE, { instance } as never)).data;
		return rows.filter((row) => row.instance === instance).map((row) => row.source);
	}

	/** What an app's own answer may carry: nothing for a mounted command's, or for the kernel's refusal of it. */
	const heldIn = async (command: LabelledCommandV1, context: CommandContext): Promise<string[]> =>
		command.instance !== undefined &&
		!command.mounted &&
		(context as unknown as Record<symbol, unknown>)[APP_ANSWERED] === true
			? heldBy(command.instance)
			: [];

	/**
	 * Keep the mounts whose content `caller` is about to be given (T20). Written before it has the result, so no answer it
	 * makes from it comes first; a write that fails fails the call.
	 */
	async function keep(
		caller: unknown,
		sources: readonly string[],
		context: CommandContext
	): Promise<void> {
		if (typeof caller !== 'string' || sources.length === 0) return;
		const known = await heldBy(caller);
		const added = sources.filter((source) => !known.includes(source));
		if (added.length === 0) return;
		const { summary } = await runBatch(
			store,
			added.map((source) => {
				const id = `${caller}~${source}`;
				return putOp(APP_TAINT_TABLE, id, {
					id,
					instance: caller,
					source,
					at: deps.now(context),
				});
			})
		);
		if (summary.failed > 0) throw new Error(`The store could not keep what '${caller}' received`);
	}

	/**
	 * Run a call, keeping what its caller receives: a mount's result, whatever its labels, or an answer of another app
	 * that holds some. A confirmed run's outcome is stored, for its caller to read back, before the call returns, so what
	 * it may carry is kept before it runs.
	 */
	async function receiving(
		context: CommandContext & KernelFieldContext & { confirmation?: string },
		command: LabelledCommandV1,
		next: () => Promise<CommandResult>,
		name: string,
		input: unknown
	): Promise<CommandResult> {
		const { caller } = context;
		// An app's call to its own command gives it nothing it did not hold: no read, whose failure would fail it.
		if (caller === undefined || command.instance === caller) return next();
		if (context.confirmation !== undefined && command.instance !== undefined)
			await keep(
				caller,
				command.mounted ? [command.instance] : await heldBy(command.instance),
				context
			);
		const result = await next();
		const mount = mountOf(result, command);
		if (mount) {
			await keep(caller, [mount], context);
		} else {
			const data = (result as { data?: unknown }).data;
			const taskSources = new Set<string>();
			if (result.success && isRecord(data)) {
				if (isRecord(data.task) && typeof data.task.instance === 'string') {
					taskSources.add(data.task.instance);
				}
				if (isRecord(data.result)) {
					const innerMount = mountOf(data.result as unknown as CommandResult, { mounted: true });
					if (innerMount) taskSources.add(innerMount);
				}
				if (Array.isArray(data.tasks)) {
					for (const row of data.tasks) {
						if (
							isRecord(row) &&
							typeof row.instance === 'string' &&
							typeof row.statusMessage === 'string' &&
							row.statusMessage
						) {
							taskSources.add(row.instance);
						}
					}
				}
			}
			await keep(
				caller,
				// With the titles of a connected app's documents, in Loam's own read of them (D263).
				[
					...(taskSources.size ? taskSources : await heldIn(command, context)),
					...(await heldInWords(name, input, result, context, MOUNT_WRITER)),
				],
				context
			);
		}
		return result;
	}

	/** The mounts held by each app whose own words a shell read gives back (T20, D200; `appWordsOf`): `only` some of them. */
	async function heldInWords(
		name: string,
		input: unknown,
		result: CommandResult,
		context: CommandContext,
		only = /./
	): Promise<string[]> {
		const data = (result as { data?: unknown }).data;
		if (!isRecord(data)) return [];
		// Reads that give documents' titles or tags without their records (#4363): an export, a document's links and the
		// palette. Each document their result names (`doc_` and twelve base-36 characters), or an export its input, is
		// marked from its stored record, which names who wrote them; a link list's asked document with them, though its
		// title is not given. The result was cut to what its caller may read.
		const written = /^(document-(export|link-list)|palette-search)$/.test(name)
			? await Promise.all(
					[
						...new Set(
							JSON.stringify(name === 'document-export' ? input : data).match(/doc_\w{12}/g)
						),
					].map((id) => store.get<{ writers?: object }>('document', id))
				)
			: [];
		// A kit document's content keeps who wrote it last (phase 7's 13.1): an artifact is its own source, until a person's
		// write replaces the whole, and another app passes on what it holds. The handler names the writer of the very row it
		// gave on the call's context (`KIT_GIVEN_BY` in `documents/kit-content.ts`), so a later write cannot hide it.
		const given = (context as unknown as Record<symbol, unknown>)[KIT_GIVEN_BY];
		const kit =
			/^document-(content-get|export)$/.test(name) && typeof given === 'string' ? given : '';
		const own = kit.startsWith('artifact:') ? [kit] : [];
		const apps = [
			...(deps.appWordsOf?.(name, input, data) ?? []),
			...written.flatMap((row) => Object.values(row?.writers ?? {})),
			own.length ? '' : kit,
			// What gives many titles, as `project-work-list`, names the writer of each (`scope/project-work-rows.ts`; #5769).
			...(Array.isArray(given) ? given : []),
		].filter((app): app is string => typeof app === 'string' && only.test(app));
		return own.concat(...(await Promise.all([...new Set(apps)].map(heldBy))));
	}

	function serialize<T>(session: string, run: () => Promise<T>): Promise<T> {
		const mine = (writing.get(session) ?? Promise.resolve()).then(run);
		const settled = mine.catch(() => {});
		writing.set(session, settled);
		void settled.then(() => {
			if (writing.get(session) === settled) writing.delete(session);
		});
		return mine;
	}

	function taint(
		session: string,
		sources: readonly string[],
		at: number,
		delegationId?: string
	): Promise<unknown> {
		return serialize(session, async () => {
			const row = await store.get<CopilotSessionV1>(deps.sessionTable, session);
			const dlg =
				delegationId !== undefined
					? await store.get<CopilotDelegationV1>(dlgTable, delegationId)
					: undefined;
			const knownSession = new Set((row?.taint ?? []).map((each) => each.source));
			const addedSession = row
				? [...new Set(sources.filter((source) => !knownSession.has(source)))]
				: [];
			const knownDlg = new Set(dlg?.taint ?? []);
			const addedDlg = dlg ? [...new Set(sources.filter((source) => !knownDlg.has(source)))] : [];
			if (addedSession.length === 0 && addedDlg.length === 0) return;
			const ops: BatchPutOperation[] = [];
			if (row && addedSession.length > 0) {
				ops.push(
					putOp(deps.sessionTable, session, {
						...row,
						taint: [...row.taint, ...addedSession.map((source) => ({ source, at }))],
					})
				);
			}
			if (dlg && addedDlg.length > 0) {
				const nextTaint = [...dlg.taint, ...addedDlg];
				ops.push(
					putOp(dlgTable, dlg.id, {
						...dlg,
						taint: nextTaint,
						tainted: dlg.inheritedTaint.length > 0 || nextTaint.length > 0,
					})
				);
			}
			if (ops.length === 1) {
				const [op] = ops;
				if (op && row && addedSession.length > 0) {
					await store.update(deps.sessionTable, session, {
						taint: (op.data as unknown as CopilotSessionV1).taint,
					} as never);
				} else if (op && dlg && addedDlg.length > 0) {
					await store.update(dlgTable, dlg.id, op.data as never);
				}
			} else if (ops.length > 1) {
				const { summary } = await runBatch(store, ops);
				if (summary.failed > 0)
					throw new Error(`The store could not update taint for '${session}'`);
			}
			if (delegationId !== undefined && addedDlg.length > 0) {
				deps.onDelegationTainted?.(delegationId, addedDlg);
			}
		});
	}

	function writeDelegation(
		session: string,
		delegation: CopilotDelegationV1,
		runWrite?: { table: string; id: string; row: Record<string, unknown> }
	): Promise<CopilotDelegationV1> {
		return serialize(session, async () => {
			const existing = await store.get<CopilotDelegationV1>(dlgTable, delegation.id);
			// Never let a stale in-flight `'waiting'`/`'running'` write overwrite a terminal `'stopped'` delegation.
			if (existing?.state === 'stopped' && delegation.state !== 'stopped') {
				return existing;
			}
			const mergedTaint = mergeSources(existing?.taint ?? [], delegation.taint);
			const next: CopilotDelegationV1 = {
				...delegation,
				taint: mergedTaint,
				tainted: delegation.inheritedTaint.length > 0 || mergedTaint.length > 0,
			};
			if (runWrite && !existing) {
				const { summary } = await runBatch(store, [
					putOp(dlgTable, delegation.id, next),
					putOp(runWrite.table, runWrite.id, runWrite.row),
				]);
				if (summary.failed > 0)
					throw new Error(`The store could not write delegation '${delegation.id}'`);
				return next;
			}
			if (existing) await store.update(dlgTable, delegation.id, next as never);
			else await store.create(dlgTable, next as never);
			return next;
		});
	}

	/** A stored outcome read back (`confirmation-get`): the labels of the run it was, kept with its id. */
	async function storedLabels(
		input: unknown,
		result: CommandResult,
		session: string | undefined
	): Promise<ResultLabelsV1 | undefined> {
		const data = (result as { data?: unknown }).data;
		if (
			!result.success ||
			!isRecord(data) ||
			data.state !== 'confirmed' ||
			data.result === undefined
		)
			return undefined;
		const id = isRecord(input) ? input.notification : undefined;
		if (typeof id !== 'string') return undefined;
		const row = await store.get<OutcomeLabelsV1>(OUTCOME_LABELS_TABLE, id);
		// A run with no labels kept (one the copilot did not raise) is given as content whole and taints the session from
		// `confirmation`: a stored outcome is never laundered into the shell's own words (T17, the review's B9).
		if (!row || row.session !== session) return UNLABELLED;
		return structuredClone(row.labels);
	}

	/**
	 * The confirmations' stored outcomes an inbox read returns (`notification-list` with their
	 * bodies): each by the labels its run kept, as `confirmation-get` reads one (the review's B9).
	 */
	async function inboxLabels(
		result: CommandResult,
		session: string | undefined
	): Promise<ResultLabelsV1 | undefined> {
		const data = (result as { data?: unknown }).data;
		const rows = isRecord(data)
			? Array.isArray(data.notifications)
				? data.notifications
				: [data.notification ?? data]
			: [];
		let found: ResultLabelsV1 | undefined;
		for (const row of rows) {
			if (!isRecord(row) || !isRecord(row.confirmation) || row.confirmation.result === undefined)
				continue;
			const kept =
				typeof row.id === 'string'
					? await store.get<OutcomeLabelsV1>(OUTCOME_LABELS_TABLE, row.id)
					: undefined;
			const labels = kept && kept.session === session ? kept.labels : UNLABELLED;
			// The shell's own outcome stays its own, as `confirmation-get` reads it.
			if (labels.mode === 'trusted' && labels.sources.length === 0) continue;
			// A confirmed unit's mark is kept whichever row holds it (7.3, the re-check's B1).
			found = found
				? {
						...found,
						mode: 'whole',
						sources: [...new Set([...found.sources, ...labels.sources])],
						...(found.unit || labels.unit ? { unit: true as const } : {}),
					}
				: { ...labels, mode: 'whole' };
		}
		return found;
	}

	/**
	 * What a call's result carries beyond its own labels: a mounted catalog's words, a stored outcome's kept labels, and
	 * what the answering app holds (5.1, T20). `session` is the copilot's; without one (an outside agent's call, #4181),
	 * no kept row is its own, so a stored outcome is content whole from `confirmation`.
	 */
	async function widen(
		labels: ResultLabelsV1,
		name: string,
		input: unknown,
		context: CommandContext,
		command: LabelledCommandV1,
		result: CommandResult,
		session?: string
	): Promise<ResultLabelsV1> {
		// A shell read that lists a mounted catalog carries its server's words: content whole from each (the review's B1).
		// A `per-part` instance's words alone are its claims, which taint nothing (5.1, the re-check).
		// Read whatever the labels: a draft's answer (phase 7's 3.7) keeps its artifact's source even when its result was
		// already content, or past the label walker's depth.
		const words = deps.mountWordsOf(name, input, result);
		if (words.whole.length > 0) {
			labels =
				labels.mode === 'trusted'
					? {
							mode: 'whole',
							source: words.whole[0] as string,
							counts: { content: 1, server: 0, trusted: 0 },
							sources: [...new Set([...labels.sources, ...words.whole])],
						}
					: { ...labels, mode: 'whole', sources: mergeSources(labels.sources, words.whole) };
		} else if (labels.mode === 'trusted' && words.vouched.length > 0) {
			labels = {
				mode: 'per-part',
				source: words.vouched[0] as string,
				counts: { content: labels.counts.content, server: 1, trusted: 0 },
				sources: labels.sources,
			};
		}
		if (name === 'notification-list') {
			const kept = await inboxLabels(result, session);
			if (kept) labels = { ...kept, sources: mergeSources(labels.sources, kept.sources) };
		}
		const stored = (result as unknown as Record<symbol, unknown>)[STORED];
		// A stored outcome answered again (phase 4's confirmations mark it with its confirmation): the labels its run kept,
		// as `confirmation-get` reads them, whatever command answered (the second re-check, #3584).
		if (typeof stored === 'string') {
			const kept = await store.get<OutcomeLabelsV1>(OUTCOME_LABELS_TABLE, stored);
			const again = kept && kept.session === session ? kept.labels : UNLABELLED;
			const wasUnit = labels.unit === true || again.unit === true;
			if (again.mode !== 'trusted' || again.sources.length > 0 || wasUnit)
				labels = {
					...again,
					sources: mergeSources(labels.sources, again.sources),
					...(wasUnit ? { unit: true as const, confirmed: true as const } : {}),
				};
		}
		if (name === 'confirmation-get') {
			const read = await storedLabels(input, result, session);
			if (read) {
				labels =
					read.mode === 'trusted' && read.sources.length === 0
						? labels
						: { ...read, sources: mergeSources(labels.sources, read.sources) };
			}
		}
		if ((name === 'task-get' || name === 'task-start') && result.success) {
			const data = (result as { data?: unknown }).data;
			if (isRecord(data) && isRecord(data.result)) {
				const targetCommand =
					name === 'task-get'
						? isRecord(data.task) && typeof data.task.command === 'string'
							? data.task.command
							: undefined
						: isRecord(input) && typeof input.command === 'string'
							? input.command
							: undefined;
				if (targetCommand) {
					const inner = labelResult(
						data.result as unknown as CommandResult,
						deps.commandOf(targetCommand)
					);
					labels =
						labels.mode === 'trusted'
							? { ...inner, sources: mergeSources(labels.sources, inner.sources) }
							: {
									...labels,
									mode: labels.mode === 'whole' || inner.mode === 'whole' ? 'whole' : inner.mode,
									counts: {
										content: labels.counts.content + inner.counts.content,
										server: labels.counts.server + inner.counts.server,
										trusted: labels.counts.trusted,
									},
									sources: mergeSources(labels.sources, inner.sources),
								};
				}
			}
		}
		// An app that received a mount's content, in this call or long before it, gives it whole (T20).
		const held = [
			...(await heldIn(command, context)),
			...(await heldInWords(name, input, result, context)),
		];
		if (held.length > 0) labels = givenWhole(labels, held);
		return labels;
	}

	const record: CommandMiddleware = async (name, input, context, next) => {
		const call = context as CommandContext &
			KernelFieldContext & { trace?: CopilotTraceV1; confirmation?: string };
		const trace = call.trace;
		if (trace === undefined) {
			// An app's call outside any copilot call taints no session, but the app holds what it gave it (T20).
			const sink =
				call.parent === undefined && call.caller === undefined && call.interface === 'agent'
					? ((context as unknown as Record<symbol, unknown>)[LABEL_SINK] as
							| ((labels: ResultLabelsV1) => void)
							| undefined)
					: undefined;
			// An outside agent's call on the desktop's inbound endpoint (#4181): its sources, and its nested calls' by their
			// parent, as a traced call's are gathered by its trace.
			const command = deps.commandOf(name);
			const own = call.traceId as string;
			const into = sink ? new Set<string>() : outside.get(call.parent as string);
			if (into) outside.set(own, into);
			try {
				const result = await (call.caller === undefined
					? next()
					: receiving(call, command, next, name, input));
				if (into)
					try {
						const labels = await widen(
							labelResult(result, command),
							name,
							input,
							context,
							command,
							result
						);
						// What its nested calls added, read once its own reads are done.
						const added = [...into];
						for (const source of labels.sources) into.add(source);
						// The labels a copilot call would have had, told to its caller. A read that fails tells it nothing, and a
						// nested one marks the call `unlabelled`: either way, its caller gives the result as content whole.
						sink?.(
							added.length > 0 && labels.mode === 'trusted'
								? givenWhole(labels, added)
								: mergeLabels(labels, added)
						);
					} catch {
						into.add('unlabelled');
					}
				return result;
			} finally {
				if (into) outside.delete(own);
			}
		}
		const key = keyOf(trace);
		const top = call.parent === undefined;
		if (top) nested.set(key, new Set());
		// Who answers is read before the call: a discovery that runs meanwhile cannot make it the shell's (the review's B3).
		const command = deps.commandOf(name);
		let result: CommandResult;
		try {
			result = await receiving(call, command, next, name, input);
		} catch (cause) {
			if (top) nested.delete(key);
			throw cause;
		}
		let labels = labelResult(result, command);
		// A stored outcome answered again (phase 4's confirmations mark it with its confirmation): read before the unit
		// branch so a confirmed run's stored outcome never opens as a fresh unit (#3584).
		const stored = (result as unknown as Record<symbol, unknown>)[STORED];
		const fromStored = typeof stored === 'string';
		// A unit (7.3): the port's own call whose vouched result marks one is given to the composer, never the parent, so
		// its content taints nothing; nor does a unit's submit, whose result the parent never gets. A call an app makes,
		// a confirmed run, or a stored outcome answered again is never composed.
		const unit = top && marksUnit(result, labels, command.instance);
		// A confirmed run's or stored outcome's unit is given to no composer: it taints as its content does, and its kept
		// labels say it was a unit, so its outcome read back is never given to the parent either (7.3, #3584).
		if (unit && (call.confirmation !== undefined || fromStored))
			labels = { ...labels, unit: true, confirmed: true };
		else if (top && call.caller === undefined && (deps.submitting?.(trace) === true || unit)) {
			labels = { ...labels, sources: [], unit: true };
			taken.set(key, labels);
			if (taken.size > 256) taken.delete(taken.keys().next().value as string);
			nested.delete(key);
			return result;
		}
		labels = await widen(labels, name, input, context, command, result, trace.session);
		if (!top) {
			const into = nested.get(key);
			for (const source of labels.sources) into?.add(source);
		} else {
			const added = [...(nested.get(key) ?? [])];
			nested.delete(key);
			// A native app that returns its mount's text, labelled or not, is given as that content whole (5.3, T17): the
			// kernel cannot tell which of its fields came from the mount (the review's B11).
			labels =
				added.length > 0 && labels.mode === 'trusted'
					? givenWhole(labels, added)
					: mergeLabels(labels, added);
			taken.set(key, labels);
			if (taken.size > 256) taken.delete(taken.keys().next().value as string);
			// A run a person confirmed: its outcome keeps the labels it ran with, nested calls included (5.1, 6.2).
			if (
				call.confirmation !== undefined &&
				(call.confirmation.startsWith('ntf_') || call.confirmation.startsWith('sntf_')) &&
				result.success !== undefined
			) {
				const person = deps.personOf(context);
				if (person !== undefined) {
					const row: OutcomeLabelsV1 = {
						id: call.confirmation,
						person,
						session: trace.session,
						labels,
						at: deps.now(context),
					};
					const old = deps.now(context) - OUTCOME_LABELS_DAYS * 86_400_000;
					const listed = await store.list<OutcomeLabelsV1>(OUTCOME_LABELS_TABLE, {
						person,
					} as never);
					for (const each of listed.data)
						if (each.person === person && (each.at ?? 0) < old)
							await store.remove(OUTCOME_LABELS_TABLE, each.id);
					const found = await store.get(OUTCOME_LABELS_TABLE, call.confirmation);
					if (found) await store.update(OUTCOME_LABELS_TABLE, call.confirmation, row as never);
					else await store.create(OUTCOME_LABELS_TABLE, row);
				}
			}
		}
		if (labels.sources.length > 0)
			await taint(trace.session, labels.sources, deps.now(context), trace.delegation);
		return result;
	};

	function commitTurn(
		session: string,
		sources: readonly string[],
		at: number,
		turnTable: string,
		turnId: string,
		turnRow: Record<string, unknown>,
		runWrite?: { table: string; id: string; row: Record<string, unknown> }
	): Promise<CopilotSessionV1 | undefined> {
		return serialize(session, async () => {
			const row = await store.get<CopilotSessionV1>(deps.sessionTable, session);
			if (!row) return undefined;
			const known = new Set(row.taint.map((each) => each.source));
			const added = [...new Set(sources.filter((source) => !known.has(source)))];
			const updated: CopilotSessionV1 =
				added.length > 0
					? {
							...row,
							taint: [...row.taint, ...added.map((source) => ({ source, at }))],
						}
					: row;
			if (added.length === 0 && !runWrite) {
				await store.create(turnTable, turnRow);
				return row;
			}
			const ops: BatchPutOperation[] = [];
			if (added.length > 0) ops.push(putOp(deps.sessionTable, session, updated));
			ops.push(putOp(turnTable, turnId, turnRow));
			if (runWrite) ops.push(putOp(runWrite.table, runWrite.id, runWrite.row));
			const { summary } = await runBatch(store, ops);
			if (summary.failed > 0) throw new Error(`The store could not write turn '${turnId}'`);
			return updated;
		});
	}

	function replaceNotification(
		session: string,
		turnTable: string,
		oldId: string,
		nextId: string
	): Promise<void> {
		return serialize(session, async () => {
			for (const table of [turnTable, dlgTable]) {
				const rows = (
					await store.list<{ id: string; session: string; calls: CopilotCallV1[] }>(table, {
						session,
					} as never)
				).data;
				for (const item of rows) {
					if (item.session !== session || !item.calls.some((c) => c.notification === oldId))
						continue;
					await store.update(table, item.id, {
						calls: item.calls.map((c) =>
							c.notification === oldId ? { ...c, notification: nextId } : c
						),
					} as never);
				}
			}
		});
	}

	return {
		record,
		heldBy,
		sourcesOf,
		commitTurn,
		writeDelegation,
		replaceNotification,
		take(trace) {
			const key = keyOf(trace);
			const labels = taken.get(key);
			taken.delete(key);
			return labels;
		},
	};
}
