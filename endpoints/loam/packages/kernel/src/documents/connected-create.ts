/**
 * @fileoverview Having a connected app make a document (D271), for `document-create`. Only one press of the same thing asks
 * at a time, and Loam keeps that it asked until it knows what came of it, or for ten minutes. So a press that was never
 * answered makes no second document: the same key goes to an app that takes one, and any other is first asked what it
 * holds. The note names the documents that Loam knew already, and each that somebody changes through Loam since: none of
 * those is the lost one.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { DocumentRecordV1, DocumentSourceV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter, TypedBatchOperation } from '@lushly-dev/local-db';
import type { ListCommandV1 } from '../apps/connected-offer.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ScopeV1 } from '../scope/records.js';
import { keepAnswer, keptFor, type ShownWords } from './connected-answer.js';
import { type Connected, listCommandOf, readsList } from './connected-asked.js';
import {
	byAgent,
	type ChangeInputV1,
	type ChangeToolsV1,
	type MakeDeps,
	type PreparedV1,
	type SignedIn,
} from './connected-change.js';
import {
	alone,
	answerKey,
	appWriter,
	connectedId,
	connectedLock,
	recordOf,
	usedBy,
} from './connected-record.js';
import { LIST_DEADLINE_MS } from './connected-sync.js';
import { newTitle } from './new-title.js';

/** How long Loam knows that it asked for a document and was never told of one. */
export const ASKED_MS = 10 * 60_000;

/** An app's clock may be a little behind this one. */
const BEHIND_MS = 60_000;

/** The documents asked for and not yet known to be made, for the windows that share the store. */
const ASKED = 'connected-asked';

interface AskedRowV1 {
	id: string;
	workspace: string;
	/** When the first of the presses that were never answered asked, and when the last did. */
	at: number;
	last: number;
	/** The key the app was sent with it, for an app that takes one. */
	request: string;
	/** The type and the project it is asked for in ({@link answerKey}). */
	of: string;
	/** Loam's documents of that type there which are not the one asked for: each it had, and each changed since. */
	known: string[];
	/** The title sent to the app, even if a sync has listed it since. Absent on older rows. */
	title?: string;
}

/** What says in the notes of what was asked for as `type` that somebody has dealt with the document `id`. */
export async function dealtWith(
	store: DataAdapter,
	at: ScopeV1,
	type: Connected,
	id: string
): Promise<TypedBatchOperation[]> {
	const of = answerKey(at, type);
	const { data } = await store.list<AskedRowV1>(ASKED, { workspace: at.workspace });
	return data
		.filter((row) => row.of === of && !row.known.includes(id))
		.map((row) => ({
			op: 'update',
			table: ASKED,
			id: row.id,
			patch: { known: [...row.known, id] },
		}));
}

/** On a result: the app had made it for an earlier press, and nothing was made now. */
export const FOUND = 'DOCUMENT_FOUND';

/** What brings a document out of Loam's trash. */
export const outOfTrash = ({ trashedFrom }: DocumentRecordV1) => ({
	status: trashedFrom ?? ('active' as const),
	trashedAt: null,
	trashedFrom: null,
});

const hashOf = async (value: unknown): Promise<string> => {
	const text = new TextEncoder().encode(JSON.stringify(value));
	const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', text), 0, 16);
	return [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};

export function creating(deps: MakeDeps, kit: DocumentKit, tools: ChangeToolsV1) {
	const { check, store, scope } = deps;
	const { callNow, kernelFailure, personOf, scopeKeyOf, success, table } = kit;
	const { named, cardOf, say, run, answerOf, asking, unwritten, refusedBy } = tools;

	/** Serialize both choices under the original key. Only choose the row once the previous press has finished. */
	const keyOf = ({ at, type, template, title }: PreparedV1, context: CommandContext) =>
		hashOf([at, personOf(context), type.instance, type.id, template, title]);

	/** The note of an earlier press of it that nobody was told of, or undefined where there is none, or no longer. */
	const unanswered = async (key: string, now: number) => {
		const held = await store.get<AskedRowV1>(ASKED, key);
		return held && held.last > now - ASKED_MS ? held : undefined;
	};

	/** Before numbering, New and a request for the template title shared a key and stored no title. */
	const previous = async (key: string, numbered: boolean | undefined, now: number) => {
		const old = await unanswered(key, now);
		if (!numbered || (old && old.title === undefined)) return old;
		return unanswered(`new:${key}`, now);
	};

	/** What is said where Loam cannot tell what became of it: an agent may not be able to look, and its person is. */
	const lostOf = ({ at, type, title }: PreparedV1, context: CommandContext) => {
		const project = scope.projects.get(at.project)?.name ?? 'the project';
		return kernelFailure(
			'DOCUMENT_OUTCOME_UNKNOWN',
			`${named(type.instance)} did not say whether it made ${title}`,
			byAgent(context)
				? `Ask the person to look in ${project}, and to make it there if it is missing`
				: `Look in ${project} before you make another`
		);
	};

	/** One press at a time of the same thing, so whoever finds a note of an earlier one knows that it has ended. */
	const inTurn = <T>(key: string, press: () => Promise<T>): Promise<T> =>
		alone(`loam-making:${key}`, false, () => check.serial(`making:${key}`, press));

	/**
	 * Whether Loam may look for an earlier one in the app's list for whoever called. An agent learns from it only what its
	 * own call of the list would tell it at once: not where that is closed to it, or asks a person first, by what is set for
	 * agents or by what its session has read. That is on the card, which such a session has for each document it makes.
	 */
	const looks = async ({ at, type }: PreparedV1, context: CommandContext): Promise<boolean> => {
		if (!byAgent(context)) return true;
		const list = listCommandOf(deps.apps(), type);
		if (
			'code' in list ||
			!(await readsList({ ...deps, apps: deps.apps() }, list, type.instance, at, context))
		)
			return false;
		const read = (await cardOf(context))?.sources ?? [];
		// As `copilot/enforce.ts` lets a session read on in an app whose own words it has, where its entry labels its parts.
		return read.length === 0 || (read.includes(type.instance) && list.owner.labels === 'per-part');
	};

	/** An agent's call, before anybody is asked: why nobody is, where Loam cannot tell what became of an earlier one. */
	async function unknown(
		prepared: PreparedV1,
		context: CommandContext
	): Promise<CommandResult<never> | undefined> {
		if (prepared.type.connected.create?.request) return undefined;
		const key = await keyOf(prepared, context);
		return inTurn(key, async () => {
			// Not the call's clock, whose readings a replay takes in order: it does not come here.
			const before = await previous(key, prepared.numbered, deps.clock?.now() ?? Date.now());
			return before && !(await looks(prepared, context))
				? lostOf({ ...prepared, title: before.title ?? prepared.title }, context)
				: undefined;
		});
	}

	/** Make what was `prepared`, or find the one that an earlier press made. */
	async function create(
		input: ChangeInputV1,
		prepared: PreparedV1,
		context: CommandContext,
		signedIn: SignedIn,
		words: ShownWords
	): Promise<CommandResult<DocumentRecordV1>> {
		const { at, type, template } = prepared;
		let title = prepared.title;
		const { instance, connected } = type;
		const { create: to } = connected;
		const app = named(instance);
		const checks = asking('document-create', prepared, context, signedIn);
		const person = personOf(context);
		const lock = await keyOf(prepared, context);
		const freshKey = prepared.numbered ? `new:${lock}` : lock;
		let key = freshKey;
		const lost = () => lostOf({ ...prepared, title }, context);

		/** Loam's record of the app's document `id`, written with the note that it was asked for taken away. */
		const written = async (
			made: Parameters<typeof recordOf>[4],
			did: ListCommandV1,
			found: boolean
		): Promise<CommandResult<DocumentRecordV1>> => {
			const id = await connectedId(at, type, made.id);
			return alone(connectedLock(at), false, () =>
				check.serial(id, async () => {
					const now = callNow(context);
					const held = await store.get<DocumentRecordV1>(table, id);
					const old = (await store.list<AskedRowV1>(ASKED, { workspace: at.workspace })).data;
					const fresh = { ...recordOf(kit, at, type, id, made, now), updatedBy: person };
					const { removed: _removed, ...source } = (held?.source ??
						fresh.source) as DocumentSourceV1;
					const changes: Partial<DocumentRecordV1> = {
						createdBy: person,
						...(input.part === undefined ? {} : { part: input.part }),
						source: { ...source, goneAt: null },
						// The app lists it, so it is in no trash.
						...(held?.status === 'trashed' ? outOfTrash(held) : {}),
					};
					const record: DocumentRecordV1 = {
						...(held ?? fresh),
						...changes,
					};
					const operations: TypedBatchOperation[] = [
						usedBy(at, type, context.traceId),
						...old
							.filter((row) => row.id === key || row.last < now - ASKED_MS)
							.map((row) => ({ op: 'remove' as const, table: ASKED, id: row.id })),
						held
							? { op: 'update', table, id, patch: { ...changes } }
							: {
									op: 'create',
									table,
									data: record as unknown as Record<string, unknown>,
									createOnly: true,
								},
					];
					const refused = await checks.stands(did);
					if (refused) return unwritten(app, refused);
					await check.write(operations, [id], context);
					scope.note(context.traceId, { document: id });
					return success(record, {
						// Only what can come back is taken back.
						...(connected.remove && connected.restore
							? { undoCommand: 'document-trash', undoArgs: { document: id } }
							: {}),
						...(found
							? {
									warnings: [
										{
											code: FOUND,
											message: `${app} had made ${title}`,
											severity: 'info' as const,
										},
									],
								}
							: {}),
					});
				})
			);
		};

		/**
		 * One of the title asked for that has appeared since `before` was noted: an earlier press asked for it, and nobody was
		 * told of it. By another title it is somebody else's, or the app gives titles of its own.
		 */
		const earlier = async (before: AskedRowV1) => {
			const list = listCommandOf(deps.apps(), type);
			if ('code' in list) return list;
			const { result } = await run(
				list,
				{},
				at,
				context,
				(answer) => keepAnswer(answer, [connected], words, at.project),
				AbortSignal.timeout(LIST_DEADLINE_MS)
			);
			const read = keptFor(result.data, type.id);
			if (!read || !('entries' in read))
				return words.rowError(result.error ?? read, `${app} could not list what it holds`);
			for (const entry of read.entries) {
				if (entry.title !== title || (connected.kinds && entry.kind !== template)) continue;
				if (entry.updatedAt !== null && entry.updatedAt < before.at - BEHIND_MS) continue;
				const id = await connectedId(at, type, entry.id);
				if (before.known.includes(id)) continue;
				const record = await store.get<DocumentRecordV1>(table, id);
				// One that Loam had the app make for somebody is not the one.
				if (record && record.createdBy !== appWriter(instance)) continue;
				return { entry, list };
			}
			return { list };
		};

		/** Note that the app is asked, as `before` had it where a press was never answered. */
		const note = (before: AskedRowV1 | undefined): Promise<AskedRowV1> =>
			alone(connectedLock(at), false, async () => {
				const held = before && (await store.get<AskedRowV1>(ASKED, key));
				const now = callNow(context);
				const fresh = async () => {
					key = freshKey;
					const { data } = await store.list<DocumentRecordV1>(table, {
						workspace: at.workspace,
						scopeKey: scopeKeyOf(at),
						type: type.id,
					});
					const of = answerKey(at, type);
					let title = prepared.title;
					if (prepared.numbered) {
						const pending = await store.list<AskedRowV1>(ASKED, { workspace: at.workspace, of });
						const reserved = pending.data.flatMap((row) =>
							row.last > now - ASKED_MS && row.title !== undefined ? [row.title] : []
						);
						title = newTitle(title, data, reserved);
					}
					return {
						id: key,
						workspace: at.workspace,
						at: now,
						last: now,
						request: `loam-${await hashOf([key, context.traceId])}`,
						of,
						known: data.map(({ id }) => id),
						title,
					};
				};
				const row = held ? { ...held, last: now } : await fresh();
				const { summary } = await check.batch([
					{ op: 'put', table: ASKED, id: key, data: { ...row } },
				]);
				if (summary.failed > 0) throw new Error('The store could not write');
				return row;
			});
		/** Take back what this press noted, since it made nothing: all of it, or that it asked too. */
		const forget = (before?: AskedRowV1) =>
			check
				.batch([
					before
						? { op: 'update', table: ASKED, id: key, patch: { last: before.last } }
						: { op: 'remove', table: ASKED, id: key },
				])
				.catch(() => undefined);

		/** Have the app make it, with the key it was sent `before` where nobody knows what came of that. */
		async function made(before?: AskedRowV1): Promise<CommandResult<DocumentRecordV1>> {
			const row = await note(before);
			title = row.title ?? prepared.title;
			// Noting it took a while, so whoever asked is looked at with nothing left to wait for.
			const did = await checks.may().catch(async (error) => {
				await forget(before);
				throw error;
			});
			if ('code' in did) {
				await forget(before);
				return say(did);
			}
			const { result, said } = await run(
				did,
				{
					[to?.title ?? 'title']: title,
					...(to?.kind === undefined ? {} : { [to.kind]: template }),
					...(to?.request === undefined ? {} : { [to.request]: row.request }),
				},
				at,
				context,
				answerOf(words, to?.id ?? 'id')
			);
			const id = (result.data as { id?: string } | undefined)?.id;
			if (id === undefined) {
				// Refused, this press made nothing, which says nothing of an earlier one that was never answered. One that
				// says it did, and not what, may have made it.
				if (!result.success && said) await forget(before);
				return refusedBy(result, said && !result.success, lost());
			}
			let record: DocumentRecordV1 | null | undefined;
			if (before) {
				const own = await connectedId(at, type, id);
				let now: AskedRowV1 | null;
				try {
					record = await store.get<DocumentRecordV1>(table, own);
					now = record && (await store.get<AskedRowV1>(ASKED, key));
				} catch {
					return unwritten(app);
				}
				// What the earlier press made was found and dealt with, or is in the app's bin: this one is for another.
				if (
					record &&
					(now?.known.includes(own) ||
						record.status === 'trashed' ||
						record.source?.goneAt !== null)
				) {
					await forget();
					return made();
				}
			}
			const entry = {
				id,
				title,
				updatedAt: null,
				...(connected.kinds ? { kind: template as string } : {}),
			};
			return written(entry, did, !!record).catch(() => unwritten(app));
		}

		return inTurn(lock, async () => {
			const before = await previous(lock, prepared.numbered, callNow(context));
			key = before?.id ?? freshKey;
			title = before?.title ?? prepared.title;
			const search = before && !to?.request;
			const seen = search && (await looks(prepared, context));
			// Last, so nothing is waited for before the app is asked for its list (#6171).
			const may = await checks.may();
			if ('code' in may) return say(may);
			if (search) {
				if (!seen) return lost();
				// What the list holds is not known either where Loam then fails to read its own records.
				const found = await earlier(before).catch(() => undefined);
				if (!found || 'code' in found) return lost();
				if (found.entry) return written(found.entry, found.list, true).catch(() => unwritten(app));
			}
			return made(before);
		});
	}

	return { create, unknown };
}
