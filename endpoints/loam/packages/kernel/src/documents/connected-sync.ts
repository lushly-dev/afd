/**
 * @fileoverview What `document-sync` does (D263): it asks each connected app that opens in a project what it holds there,
 * and makes the project's records say the same. The app keeps the documents; a record has the app's own id for one, its
 * title and its time. In a chunk of its own, which the first call loads.
 *
 * An app may take seconds to answer. Its answer is used whole or not at all, and only if everything it was asked under
 * still holds as its records are written: the project, open to the person and not archived; the app, on and connected as
 * it was; the command, still a plain read. That is decided once, with all else ready and nothing waited for after it. A
 * record another window may have made newer than the answer stays as it is.
 *
 * An app's list command runs as a nested query, so the journal holds what was read of its answer. A replay takes that and
 * what the call itself found after the wait from the journal, decides neither again, and makes the same records, whatever
 * its apps have registered by then. A record's id is worked out from the app's own, so two pages asking at once make one
 * record.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { ConfirmationAskedV1, DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { TypedBatchOperation } from '@lushly-dev/local-db';
import type { KernelCallFields, KernelFieldContext } from '../context-fields.js';
import type { LoamKernelErrorCode } from '../errors.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ScopeV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import { keepAnswer, keptFor, type ReadListV1, type ShownWords } from './connected-answer.js';
import {
	type AskV1,
	type Connected,
	closedToAgent,
	connectedIn,
	type ListCommandV1,
	listCommandOf,
	mayAsk,
	mayRead,
	nobody,
	type Problem,
	type Refused,
	type StandingV1,
	standingOf,
	stateOf,
	UNREAD,
} from './connected-asked.js';
import { titleOf } from './connected-open.js';
import type { RegisteredTypeV1 } from './document-types.js';
import type { DocumentCommandDeps } from './documents.js';

export { syncAsked } from './connected-asked.js';
export { heldRefusal, openHeld } from './connected-open.js';

/** What the commands do with a document that a connected app keeps, handed to them by `DocumentKit.connected`. */
export type ConnectedCommands = { connectedSync: typeof connectedSync } & Pick<
	typeof import('./connected-open.js'),
	'heldRefusal' | 'openHeld'
>;

/** How long an app may take to list what it holds. */
export const LIST_DEADLINE_MS = 15_000;

/** What came of asking for one type, in numbers of documents. */
export interface SyncedTypeV1 {
	type: string;
	instance: string;
	/** How many the app holds; absent with an `error`. */
	listed?: number;
	added: number;
	/** Whose title or time changed. */
	changed: number;
	/** That the app no longer holds. */
	gone: number;
	/** That it holds again. */
	returned: number;
	/** The app could not look everywhere, so none was marked as gone. */
	incomplete?: true;
	/** The documents left as they are, since another window has used an answer that may be newer than this one. */
	skipped?: string[];
	/** Why nothing was changed. */
	error?: Problem;
}

export interface DocumentSyncV1 {
	project: string;
	types: SyncedTypeV1[];
}

type Notice = { code: string; message: string };

/** What this window has found of the connected apps. */
interface FoundV1 {
	/** By person, project and app, what was wrong with the last list each gave them: `app-get` says it, by `listNotices`. */
	problems: Map<string, Notice>;
	/** By app, the list command that could not reach it, as it was registered: it counts until the app connects again. */
	lost: Map<string, ListCommandV1>;
	/** By app, whose `lost` command this window's lists were last told of. */
	told: Map<string, ListCommandV1['owner'] | undefined>;
	/** By project and type, its records as this window's lists and search were last told of them. */
	seen: Map<string, string>;
}

const FOUND = new WeakMap<ScopeRuntime, FoundV1>();

/** Which call's answer was used last, by project and type, in the store the windows share. */
const ANSWERS = 'connected-answer';

/** What a record says that only its app does: another window that asked it later has written another. */
const saidOf = ({ title, source }: DocumentRecordV1): string => JSON.stringify([title, source]);

/** As `document-types.ts` registers a connected type, for a record a replay makes with its app no longer registered. */
const BINDING: DocumentRecordV1['binding'] = {
	model: 'command',
	selection: 'none',
	locator: 'none',
	conflict: 'last-writer-wins',
};

/** What says nothing of the app's list: it says so itself, or it was never at fault. */
const UNSAID =
	/^(MOUNT_UNREACHABLE|CALL_ABORTED|HUMAN_REQUIRED|DOCUMENT_(TYPE_UNAVAILABLE|LIST_UNSAVED)|PROJECT_(ARCHIVED|NOT_FOUND))$/;

/** Where the gate leaves what it asked about an agent's call (`settings/confirmation-parts.ts`). */
const ENFORCED = Symbol.for('dev.loam/enforced');

/** `copilot-wiring.ts` knows by it that a call nested here is Loam's own read, which the sync was asked for already. */
const LISTING = Symbol.for('dev.loam/listing');

/** The id a connected app writes under: no person's, which holds no colon at its start. */
export const appWriter = (instance: string): string => `app:${instance}`;

/** Who wrote a title that came from a connected app: a source of its own for `copilot/taint.ts`, its app gone too. */
export const mountWriter = (instance: string): string => `mount:${instance}`;

/** A record's id from the app's own: the same whoever asks, and holding none of the app's text. */
export async function connectedId(
	{ workspace, project }: ScopeV1,
	type: Pick<RegisteredTypeV1, 'id' | 'instance'>,
	id: string
): Promise<string> {
	const text = JSON.stringify([workspace, project, type.instance, type.id, id]);
	const hash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	const number = new Uint8Array(hash, 0, 10).reduce((sum, byte) => sum * 256n + BigInt(byte), 0n);
	return `doc_${number.toString(36).padStart(12, '0').slice(-12)}`;
}

export function connectedSync(deps: DocumentCommandDeps, kit: DocumentKit) {
	const { callNow, kernelFailure } = kit;
	const { personOf, sameScope, scopeKeyOf, success, table } = kit;
	const { check, store, scope, internals } = deps;
	const named = (instance: string) => titleOf(deps.apps(), instance);
	const problemOf = (context: CommandContext, project: string | undefined, instance: string) =>
		JSON.stringify([personOf(context), project, instance]);
	const found: FoundV1 = FOUND.get(scope) ?? {
		problems: new Map(),
		lost: new Map(),
		told: new Map(),
		seen: new Map(),
	};
	FOUND.set(scope, found);
	const { problems, lost, told, seen } = found;
	scope.listNotices ??= async (instance, context) => {
		const at = (context as KernelFieldContext).scope as ScopeV1;
		const said = problems.get(problemOf(context, at.project, instance));
		// It may tell of the project, which another window may have closed to them since (#6170).
		const held = said && (await check.allows(context.actor, at, context)) ? said : undefined;
		const { name, owner } = lost.get(instance) ?? {};
		return [
			...(held ? [held] : []),
			// An app that failed says so itself, and one that connected since is there again.
			...(owner &&
			stateOf(deps.apps(), instance) === 'ready' &&
			deps.apps().owners.get(name as string) === owner
				? [
						{
							code: 'MOUNT_UNREACHABLE',
							message: `${named(instance)} could not be reached for the list of what it holds. Check that it runs, then connect it again with app-instance-refresh.`,
						},
					]
				: []),
		];
	};

	/** Run a list command as a person's page would, whoever asked for the sync: it is Loam that reads the answer. */
	const run = (name: string, at: ScopeV1, context: CommandContext, signal?: AbortSignal) =>
		deps.run('palette', name, {}, signal ? { signal } : {}, {
			parent: context.traceId ?? '',
			scope: at,
			...(context.actor ? { actor: context.actor } : {}),
			[LISTING]: true,
		} as KernelCallFields);

	/** An app's answer or what went wrong, and the command it was asked with, or none where Loam did not ask. */
	type AnswerV1 = { list?: ListCommandV1 } & ({ data: unknown } | { why: Refused });

	/** {@link mayAsk}, as things stand now. */
	const may = (asking: AskV1, stored: StandingV1, was?: ListCommandV1) =>
		mayAsk({ apps: deps.apps(), scope, check }, kit, asking, stored, was);

	/** What was read of the app's answer to `asking`, or why it was not asked. */
	async function ask(asking: AskV1, words: ShownWords): Promise<AnswerV1> {
		const { at, context, types } = asking;
		const [{ instance }] = types;
		const app = named(instance);
		// An agent's own call of the command is decided first, since that is waited for. It holds for as long as the command
		// stays registered as it is, which `may` looks at last.
		const own = context.actor?.kind === 'agent' && listCommandOf(deps.apps(), types[0]);
		const first = own && 'name' in own ? own : undefined;
		const closed = first && (await closedToAgent(deps, first));
		const stored = await standingOf(deps, asking, instance);
		const list = may(asking, stored, first);
		if ('code' in list) return { why: list };
		if (closed) return { why: closed };
		const { name } = list;
		const deadline = AbortSignal.timeout(LIST_DEADLINE_MS);
		// Read once, whichever comes first, the journal or this call, so both hold the same.
		let kept: CommandResult | undefined;
		const keep = (result: CommandResult) =>
			(kept ??= keepAnswer(
				result,
				types.map(({ connected }) => connected),
				words,
				at.project
			));
		const key = `${context.traceId} ${name}`;
		scope.kept ??= new Map();
		scope.kept.set(key, keep);
		let result: CommandResult;
		try {
			result = keep(
				await run(
					name,
					at,
					context,
					context.signal ? AbortSignal.any([deadline, context.signal]) : deadline
				)
			);
		} finally {
			scope.kept.delete(key);
		}
		// What an earlier connection answers, or failed to, says nothing of the one there is now.
		if (deps.apps().owners.get(name) === list.owner) {
			if (result.error?.code === 'MOUNT_UNREACHABLE') lost.set(instance, list);
			else if (result.success) lost.delete(instance);
		}
		if (result.success) return { list, data: result.data };
		const why =
			deadline.aborted && !context.signal?.aborted
				? {
						code: 'DOCUMENT_LIST_UNAVAILABLE',
						message: `${app} did not list what it holds within ${LIST_DEADLINE_MS / 1000} seconds`,
						suggestion: `Check that ${app} is not busy, then ask again with document-sync`,
					}
				: words.rowError(result.error, `${app} could not list what it holds`);
		return { list, why };
	}

	/** The records of what `instance` keeps as `type` in `at`. */
	const heldOf = async (
		{ type, instance }: Pick<SyncedTypeV1, 'type' | 'instance'>,
		at: ScopeV1
	): Promise<DocumentRecordV1[]> =>
		(
			await store.list<DocumentRecordV1>(table, {
				workspace: at.workspace,
				scopeKey: scopeKeyOf(at),
				type,
			})
		).data.filter(
			(record) =>
				record.workspace === at.workspace &&
				record.type === type &&
				record.instance === instance &&
				record.source !== undefined &&
				sameScope(record.scope, at)
		);

	/** One at a time among the windows that share the store, so none writes between another's look and its write. */
	const apart = <T>(at: ScopeV1, work: () => Promise<T>): Promise<T> => {
		const { locks } =
			(
				globalThis as {
					navigator?: { locks?: { request(name: string, work: () => Promise<T>): Promise<T> } };
				}
			).navigator ?? {};
		return locks && !internals?.replaying
			? locks.request(`loam-connected:${at.workspace}:${at.project}`, work)
			: work();
	};

	/** What an answer changes of a type's records, worked out before any is written. */
	interface PlanV1 {
		done: SyncedTypeV1;
		changes: Map<string, (held: DocumentRecordV1) => Partial<DocumentRecordV1>>;
		added: DocumentRecordV1[];
		/** Says that this answer was used. */
		mark: TypedBatchOperation | undefined;
	}

	/**
	 * What makes the records of a type in `at` say what `entries` do; what an incomplete list leaves out stays as it was,
	 * and so does each of `skipped`. Only the fields its app gives are written, never a tag, a part or a link. An answer
	 * that was `overtaken` by another window's changes nothing, and what it would have changed is skipped too.
	 */
	async function planned(
		{ type, instance }: Pick<SyncedTypeV1, 'type' | 'instance'>,
		at: ScopeV1,
		{ entries, incomplete }: Extract<ReadListV1, { entries: unknown }>,
		skipped: Set<string>,
		context: CommandContext,
		{ overtaken = false, mark }: { overtaken?: boolean; mark?: TypedBatchOperation } = {}
	): Promise<PlanV1> {
		const { workspace } = at;
		const now = callNow(context);
		const by = appWriter(instance);
		const writer = mountWriter(instance);
		const done: SyncedTypeV1 = {
			type,
			instance,
			listed: entries.length,
			added: 0,
			changed: 0,
			gone: 0,
			returned: 0,
			...(incomplete ? { incomplete: true as const } : {}),
		};
		const leave = (id: string) => overtaken && skipped.add(id);
		const known = new Map(
			(await heldOf({ type, instance }, at)).map((record) => [record.source?.id, record])
		);

		const changes = new Map<string, (held: DocumentRecordV1) => Partial<DocumentRecordV1>>();
		const added: DocumentRecordV1[] = [];
		for (const entry of entries) {
			const record = known.get(entry.id);
			known.delete(entry.id);
			const id = record?.id ?? (await connectedId(at, { id: type, instance }, entry.id));
			if (skipped.has(id)) continue;
			// A clock ahead of this one would keep it the latest of its project until then.
			const at_ = entry.updatedAt === null ? now : Math.min(entry.updatedAt, now);
			if (!record) {
				if (leave(id)) continue;
				added.push({
					id,
					workspace,
					type,
					instance,
					title: entry.title,
					scope: at,
					scopeKey: scopeKeyOf(at),
					owner: by,
					tags: [],
					status: 'active',
					trashedAt: null,
					trashedFrom: null,
					contentVersion: 1,
					binding: { ...BINDING },
					epoch: 0,
					createdAt: now,
					createdBy: by,
					updatedAt: at_,
					updatedBy: by,
					writers: { title: writer },
					source: { id: entry.id, updatedAt: entry.updatedAt, goneAt: null },
				});
				continue;
			}
			const { title, source } = record;
			// What the app holds is never in the trash: another window may have put it there as the app listed it again.
			const back = source?.goneAt !== null || record.status === 'trashed';
			const renamed = title !== entry.title;
			const moved = entry.updatedAt !== null && entry.updatedAt !== source?.updatedAt;
			if ((!back && !renamed && !moved) || leave(id)) continue;
			if (back) done.returned += 1;
			if (renamed || moved) done.changed += 1;
			changes.set(id, (held) => {
				// The app's own time, or now for a new title it gives no new time for. A later change here stays the latest.
				const time = moved ? at_ : renamed ? now : 0;
				return {
					title: entry.title,
					writers: { ...held.writers, title: writer },
					source: {
						id: entry.id,
						updatedAt: entry.updatedAt ?? held.source?.updatedAt ?? null,
						goneAt: null,
					},
					...(time > held.updatedAt ? { updatedAt: time, updatedBy: by } : {}),
					// One put in the trash once it was gone comes back out with it.
					...(back && held.status === 'trashed'
						? { status: held.trashedFrom ?? 'active', trashedAt: null, trashedFrom: null }
						: {}),
				};
			});
		}
		// What is left of the known ones the app did not name.
		for (const { id, source } of incomplete ? [] : known.values()) {
			if (!source || source.goneAt !== null || skipped.has(id) || leave(id)) continue;
			done.gone += 1;
			changes.set(id, (held) => ({
				source: { ...(held.source as typeof source), goneAt: now },
			}));
		}
		done.added = added.length;
		if (skipped.size) done.skipped = [...skipped];
		return { done, changes, added, mark };
	}

	/**
	 * Write `plans`, all that one answer changes, as one batch with their marks. A store that cannot write leaves none of
	 * it, and this throws, so no record is ever there without its mark, nor half an answer that a replay could not make
	 * again. `refusal` is asked once, when only the batch is left to do, whether the answer may still be used: it reads the
	 * store, and then decides with nothing left to wait for.
	 */
	async function save(
		plans: readonly PlanV1[],
		context: CommandContext,
		refusal?: () => Promise<Refused | undefined>
	): Promise<SyncedTypeV1[]> {
		const ids: string[] = [];
		const write = async (): Promise<Refused | undefined> => {
			const operations: TypedBatchOperation[] = [];
			for (const { changes, added, mark } of plans) {
				if (mark) operations.push(mark);
				for (const [id, next] of changes) {
					// Read again, so no earlier change to it is lost.
					const held = await store.get<DocumentRecordV1>(table, id);
					// Another window has emptied the trash of it: part of an answer is never written.
					if (!held?.source) throw new Error(`The document '${id}' has gone`);
					ids.push(id);
					operations.push({ op: 'update', table, id, patch: { ...next(held) } });
				}
				for (const record of added) {
					ids.push(record.id);
					// Only where there is none yet: one that another window made is never written over.
					const data = record as unknown as Record<string, unknown>;
					operations.push({ op: 'create', table, data, createOnly: true });
				}
			}
			const refused = await refusal?.();
			if (refused) return refused;
			if (ids.length > 0) await check.write(operations, ids, context);
			else if (operations.length > 0 && (await check.batch(operations)).summary.failed > 0)
				throw new Error('The store could not write');
			return undefined;
		};
		// After every earlier change to each record it changes.
		const refused = await plans
			.flatMap(({ changes }) => [...changes.keys()])
			.reduce((work, id) => () => check.serial(id, work), write)();
		if (refused) return plans.map(({ done }) => unchanged(done, refused));
		// Said only of a real change, so a page reads its lists again for no other.
		if (ids[0] !== undefined) scope.note(context.traceId, { document: ids[0] });
		return plans.map(({ done }) => done);
	}

	/** The store failed before anything of the app's answer was written. */
	const unsaved = (instance: string): Problem => ({
		code: 'DOCUMENT_LIST_UNSAVED',
		message: `Loam could not save what ${named(instance)} holds`,
		suggestion: 'What was listed stays as it was. Ask again with document-sync',
	});

	/** A type nothing was changed for. */
	const unchanged = (
		{ type, instance }: Pick<SyncedTypeV1, 'type' | 'instance'>,
		error: Refused
	): SyncedTypeV1 => ({
		type,
		instance,
		added: 0,
		changed: 0,
		gone: 0,
		returned: 0,
		error: {
			code: error.code,
			message: error.message,
			suggestion:
				error.suggestion ??
				`What Loam already lists of ${named(instance)} stays as it was. Report this to who makes it`,
		},
	});

	/** What was wrong with the list `instance` gave, once `rows` say what came of the ask. */
	function problemAfter(
		rows: SyncedTypeV1[],
		instance: string,
		key: string,
		{ actor }: CommandContext
	): Notice | undefined {
		const error = rows.find((row) => row.instance === instance && row.error)?.error;
		// One that was not heard out leaves what was said before as it is, and so does one that is closed to agents alone.
		const closed = actor?.kind === 'agent' && error?.code === 'COMMAND_NOT_EXPOSED';
		if (error && (closed || UNSAID.test(error.code))) return problems.get(key);
		return error && { code: error.code, message: `${error.message}. ${error.suggestion}.` };
	}

	/** Say what was wrong where each app is shown in this project, and answer with what came of each type. */
	function answered(asked: DocumentSyncV1, context: CommandContext): CommandResult<DocumentSyncV1> {
		const { project, types } = asked;
		for (const { instance } of types) {
			const key = problemOf(context, project, instance);
			const problem = problemAfter(types, instance, key, context);
			if (problem) problems.set(key, problem);
			else problems.delete(key);
		}
		const errors = types.flatMap(({ error }) => (error ? [error] : []));
		const [first] = errors;
		if (first && errors.length === types.length) {
			// Nothing was written, and what the store said of the project is in no entry here (#6170). It names no app.
			if (errors.every(({ code }) => /^PROJECT_(ARCHIVED|NOT_FOUND)$/.test(code))) {
				(context as KernelFieldContext).replay = 'recorded';
				return kernelFailure(first.code as LoamKernelErrorCode, first.message, first.suggestion);
			}
			// It may be the app's own code. A replay reads from `asked` what came of each.
			return kernelFailure(first.code as LoamKernelErrorCode, first.message, first.suggestion, {
				details: { asked },
			});
		}
		return success(
			asked,
			errors.length > 0
				? { warnings: errors.map((error) => ({ ...error, severity: 'warning' as const })) }
				: {}
		);
	}

	/** In a replay: the same records from what the journal holds, whatever has closed or gone since. */
	async function again(
		recorded: CommandResult<DocumentSyncV1>,
		context: CommandContext
	): Promise<CommandResult<DocumentSyncV1>> {
		const read = {};
		for (const { data } of internals?.recordedAnswers?.(context.traceId) ?? [])
			Object.assign(read, (data as { read?: object } | undefined)?.read);
		const asked =
			recorded.data ?? (recorded.error?.details as { asked?: DocumentSyncV1 } | undefined)?.asked;
		if (!asked) return recorded;
		const at = { workspace: scope.workspace.id, project: asked.project };
		const types: SyncedTypeV1[] = [];
		for (const row of asked.types) {
			const list = row.error ? undefined : keptFor({ read }, row.type);
			types.push(
				...(list && 'entries' in list
					? await save([await planned(row, at, list, new Set(row.skipped), context)], context)
					: [row])
			);
		}
		return answered({ project: asked.project, types }, context);
	}

	/** `place` gives the project to ask about, or why this caller may not change it. */
	return async (
		place: () => Promise<ScopeV1 | CommandResult<never>>,
		instance: string | undefined,
		context: CommandContext
	): Promise<CommandResult<DocumentSyncV1>> => {
		const recorded = internals?.replaying
			? (internals.recordedResult?.(context.traceId) as CommandResult<DocumentSyncV1> | undefined)
			: undefined;
		if (recorded) return again(recorded, context);
		const at = await place().catch(() =>
			kernelFailure(UNREAD.code as LoamKernelErrorCode, UNREAD.message, UNREAD.suggestion)
		);
		if ('success' in at) return at;
		const { project } = at;
		if ((context as KernelFieldContext).caller !== undefined)
			return kernelFailure(
				'CALL_NOT_GRANTED',
				'An app cannot ask the other apps what they hold',
				'Call document-list for the documents in this scope'
			);
		if (project === undefined)
			return kernelFailure(
				'SCOPE_PROJECT_REQUIRED',
				'A connected app keeps its documents in projects',
				'Name a project'
			);
		// Once a person has said yes, the apps their card named, and no other that has connected since.
		const { confirmation } = context as { confirmation?: string };
		const card =
			confirmation === undefined
				? undefined
				: (
						await store.get<{ confirmation?: { asked?: ConfirmationAskedV1 } }>(
							'notification',
							confirmation
						)
					)?.confirmation?.asked?.apps;
		// An agent's call that asked nobody was let through for these.
		const checked = (context as { [ENFORCED]?: { asked?: Partial<ConfirmationAskedV1> } })[ENFORCED]
			?.asked?.apps;
		const types = connectedIn(check, at, instance).filter(
			(type) => !card || card.includes(type.instance)
		);
		if (types.length === 0) {
			const { code, message, suggestion } = nobody(instance);
			return kernelFailure(code as LoamKernelErrorCode, message, suggestion);
		}
		// Every app at once, and a command that lists two types once.
		const lists = new Map<string, { asking: AskV1; left: Refused | undefined }>();
		for (const type of types) {
			const { instance: of } = type;
			const list = listCommandOf(deps.apps(), type);
			const key = JSON.stringify([of, 'name' in list ? list.name : type.connected.list.command]);
			const held = lists.get(key)?.asking;
			// Which apps this call may ask is known now. One that comes back while it waits its turn is asked by the next.
			const left =
				'code' in list
					? list
					: checked && !checked.includes(of)
						? ((await closedToAgent(deps, list)) ?? {
								code: 'DOCUMENT_TYPE_UNAVAILABLE',
								message: `${named(of)} was off or not connected when this call was checked, so Loam did not ask it`,
								suggestion: 'Ask again with document-sync',
							})
						: undefined;
			lists.set(key, {
				asking: { at, context, types: [...(held?.types ?? []), type] as never, approved: !!card },
				left,
			});
		}
		// Not imported above: another part of the page loads it too, and a second one that did would cost it more.
		const words = await import('../scope/project-summary-rows.js').catch(() => undefined);
		if (!words) return kit.notLoaded(context, 'What reads their lists');
		// One at a time in a project, so an older answer never lands after a newer one.
		return check.serial(`connected:${project}`, async () => {
			const rowOf = ({ id, instance }: Connected) => ({ type: id, instance });
			const keyOf = ({ id, instance }: Connected) =>
				[at.workspace, project, instance, id].join(':');
			const usedOf = async (type: Connected) =>
				(await store.get<{ call: string }>(ANSWERS, keyOf(type)))?.call;
			const used = new Map<string, string | undefined>();
			const before = new Map<string, string>();
			try {
				for (const type of types) {
					used.set(type.id, await usedOf(type));
					for (const record of await heldOf(rowOf(type), at)) before.set(record.id, saidOf(record));
				}
			} catch {
				const rows = types.map((type) => unchanged(rowOf(type), unsaved(type.instance)));
				return answered({ project, types: rows }, context);
			}
			const answers = await Promise.all(
				[...lists.values()].map(
					async ({ asking, left }) =>
						[
							asking,
							left
								? { why: left }
								: await ask(asking, words).catch(() => ({
										why: unsaved(asking.types[0].instance),
									})),
						] as [AskV1, AnswerV1]
				)
			);
			/**
			 * Have this window read again what another has stored, and which apps could not be reached: only where the store says,
			 * read last, that who called may still read the project. A sync refused for that tells nobody anything.
			 */
			const freshen = async (
				made: ReadonlyMap<string, SyncedTypeV1>,
				standing: ReadonlyMap<Connected, DocumentRecordV1[]>
			): Promise<void> => {
				const wrote = ({ id }: Connected) => {
					const { added = 0, changed = 0, gone = 0, returned = 0 } = made.get(id) ?? {};
					return added + changed + gone + returned > 0;
				};
				const now = new Map<Connected, DocumentRecordV1[]>();
				for (const [type, held] of standing)
					now.set(type, wrote(type) ? await heldOf(rowOf(type), at) : held);
				if (!mayRead(scope, { at, context }, await check.project(project, context))) return;
				const front = scope.active().project;
				let again: string | undefined;
				for (const [type, held] of now) {
					const last = seen.get(keyOf(type));
					const text = JSON.stringify(held);
					if (last === text) continue;
					seen.set(keyOf(type), text);
					// What another window stored is found here too, and shown.
					check.changed();
					// At the first look this page may have read the rows before it, where it shows them.
					if (last !== undefined || (held.length > 0 && (front ?? project) === project))
						again ??= held[0]?.id ?? '';
				}
				// The rows say whether their app could be reached, and its page what is wrong with its list.
				for (const { instance } of types) {
					const owner = lost.get(instance)?.owner;
					const key = problemOf(context, project, instance);
					const problem = problemAfter([...made.values()], instance, key, context);
					if (told.get(instance) === owner && problem?.message === problems.get(key)?.message)
						continue;
					told.set(instance, owner);
					again ??= [...now.values()].flat()[0]?.id ?? '';
				}
				// A write has said so already, naming what it changed.
				if (again !== undefined && !types.some(wrote))
					scope.note(context.traceId, { document: again });
			};
			const rows = await apart(at, async () => {
				const made = new Map<string, SyncedTypeV1>();
				const standing = new Map<Connected, DocumentRecordV1[]>();
				for (const [asking, answer] of answers) {
					const [{ instance }] = asking.types;
					// Why this answer may no longer be used: the same question it was asked under, with the store read again.
					const refusal = async () => {
						const stored = await standingOf(deps, asking, instance);
						const now = may(asking, stored, answer.list);
						return 'code' in now ? now : undefined;
					};
					let done: SyncedTypeV1[] | undefined;
					let why: Refused | undefined = 'why' in answer ? answer.why : undefined;
					// A store that fails here fails this answer alone: another's may be written already.
					try {
						const plans: PlanV1[] = [];
						for (const type of asking.types) {
							const row = rowOf(type);
							const held = await heldOf(row, at);
							standing.set(type, held);
							const read = 'data' in answer ? keptFor(answer.data, type.id) : undefined;
							// One answer: what is wrong with a part of it is wrong with it all.
							if (!read || !('entries' in read)) {
								why ??= read as Refused;
								continue;
							}
							// What another window has written since the app was asked may be newer than its answer.
							const skipped = new Set(
								held
									.filter((record) => before.get(record.id) !== saidOf(record))
									.map(({ id }) => id)
							);
							const id = keyOf(type);
							const data = { id, workspace: at.workspace, call: context.traceId };
							// A newer answer may have changed nothing, and still say that this one is out of date.
							const overtaken = (await usedOf(type)) !== used.get(type.id);
							const how = overtaken
								? { overtaken }
								: { mark: { op: 'put' as const, table: ANSWERS, id, data } };
							plans.push(await planned(row, at, read, skipped, context, how));
						}
						// What has closed since is said first: it is no fault of the app's list.
						if (why) why = (answer.list && (await refusal())) ?? why;
						else done = await save(plans, context, refusal);
					} catch {
						why = unsaved(instance);
					}
					done ??= asking.types.map((type) => unchanged(rowOf(type), why as Refused));
					for (const each of done) made.set(each.type, each);
				}
				// It is written, or refused, whatever becomes of this.
				await freshen(made, standing).catch(() => {});
				return types.map(({ id }) => made.get(id) as SyncedTypeV1);
			});
			return answered({ project, types: rows }, context);
		});
	};
}
