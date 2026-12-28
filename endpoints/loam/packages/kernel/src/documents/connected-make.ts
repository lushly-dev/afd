/**
 * @fileoverview Making, renaming, trashing and restoring a document that a connected app keeps (D271): Loam's own
 * `document-*` commands, done by the command the app's type names for it. The app does the work first, as whoever asked
 * and in the document's project, and Loam's record follows only what the app said it did. In the chunk of
 * `connected-sync.ts`; `documents.ts` hands a call over once Loam's own checks of it have passed.
 *
 * An app may take a minute, or never say. After every wait who is signed in, the project and the app are looked at again,
 * by the store, before the app is asked and before its answer is used. An answer that never came is not a refusal: the
 * app may have done it, so Loam keeps that it asked to make one, says so, and the page asks the app for its list.
 *
 * The journal holds the call with what came of it, marked with its app, and a replay writes the same record from that. It
 * asks no app and decides nothing again.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { type ChangeV1, writeCommandOf } from '../apps/connected-offer.js';
import { personKey } from '../scope/access.js';
import type { DocumentKit } from '../scope/command-kit.js';
import { sessionActor } from '../scope/middleware.js';
import type { ScopeV1 } from '../scope/records.js';
import { CHANGE_ASKED, type ChangeAskedV1 } from '../trust-records.js';
import type { ShownWords } from './connected-answer.js';
import { mayAsk, standingOf, stillAsks } from './connected-asked.js';
import {
	byAgent,
	type ChangeCommandV1,
	type ChangeInputV1,
	changeTools,
	isRefusal,
	type MakeDeps,
	type PreparedV1,
	type SignedIn,
} from './connected-change.js';
import { creating, dealtWith, outOfTrash } from './connected-create.js';
import { heldRefusal } from './connected-open.js';
import { alone, connectedLock, mountWriter, usedBy } from './connected-record.js';

export type { ChangeCommandV1, MakeDeps } from './connected-change.js';

/** What the app is said to have done, or not. */
const DID = Object.freeze({ rename: 'renamed', remove: 'removed', restore: 'restored' } as const);

/** On a result, the connected app it came of: a replay takes it as it is, and an agent's reading of it is that app's. */
export const KEPT_BY = 'dev.loam/kept-by';

export function connectedMake(deps: MakeDeps, kit: DocumentKit) {
	const { check, store, scope, internals } = deps;
	const { callNow, kernelFailure, personOf, projectNotFound, success, table } = kit;
	const tools = changeTools(deps, kit);
	const { named, say, typeOf, placeOf, readable, prepare, run, answerOf, asking } = tools;
	const { unwritten, refusedBy } = tools;
	const { create, unknown } = creating(deps, kit, tools);

	/** What of a record follows, once its app has done it. */
	function followed(
		{ change, title, deletes, type }: PreparedV1,
		held: DocumentRecordV1,
		context: CommandContext
	): Partial<DocumentRecordV1> {
		const now = callNow(context);
		const { removed: _removed, ...source } = held.source as NonNullable<typeof held.source>;
		return {
			updatedAt: now,
			updatedBy: personOf(context),
			...(change === 'rename'
				? // The app has it now, and may give it another at its next list.
					{ title, writers: { ...held.writers, title: mountWriter(type.instance) } }
				: change === 'remove'
					? {
							...(held.status === 'trashed'
								? {}
								: { status: 'trashed' as const, trashedAt: now, trashedFrom: held.status }),
							source: {
								...source,
								goneAt: source.goneAt ?? now,
								removed: deletes ? ('deleted' as const) : ('trash' as const),
							},
						}
					: { ...outOfTrash(held), source: { ...source, goneAt: null } }),
		};
	}

	const undoOf = (change: ChangeV1, record: DocumentRecordV1, before: DocumentRecordV1) => {
		const undoArgs = { document: record.id };
		if (change === 'rename')
			return {
				undoCommand: 'document-rename',
				undoArgs: { ...undoArgs, title: before.title },
			};
		if (change === 'restore') return { undoCommand: 'document-trash', undoArgs };
		return record.source?.removed === 'trash' ? { undoCommand: 'document-restore', undoArgs } : {};
	};

	async function changed(
		name: ChangeCommandV1,
		input: ChangeInputV1,
		context: CommandContext,
		signedIn: SignedIn,
		words: ShownWords
	): Promise<CommandResult<DocumentRecordV1>> {
		const id = input.document as string;
		// The same thing done twice at once, here or in another window: the second finds it done.
		return alone(`loam-changing:${id}`, false, () =>
			check.serial(`changing:${id}`, async () => {
				const now = await check.find(id, name, context);
				if (isRefusal(now)) return now;
				if (
					name !== 'document-rename' &&
					(now.status === 'trashed') === (name === 'document-trash')
				)
					return success(now);
				const prepared = await prepare(name, input, context, words);
				if (isRefusal(prepared)) return prepared;
				const { change, at, type, record, title, deletes } = prepared;
				const app = named(type.instance);
				// Told "Move to trash", nobody has said that it may go for good.
				if (deletes && !byAgent(context) && input.forever !== true)
					return kernelFailure(
						'DOCUMENT_REMOVE_FOREVER',
						`${app} deletes it, and Loam can't bring it back`,
						'To delete it all the same, run document-trash with forever: true'
					);
				const checks = asking(name, prepared, context, signedIn);
				const did = await checks.may();
				if ('code' in did) return say(did);
				const { rename } = type.connected;
				const { id: input_ = 'id' } = type.connected[change] ?? {};
				const { result, said } = await run(
					did,
					{
						[input_]: record?.source.id,
						...(change === 'rename' ? { [rename?.title ?? 'title']: title } : {}),
					},
					at,
					context,
					answerOf(words)
				);
				if (!result.success)
					return refusedBy(
						result,
						said,
						kernelFailure(
							'DOCUMENT_OUTCOME_UNKNOWN',
							`${app} did not say whether it ${DID[change as keyof typeof DID]} the document`,
							`Loam asks ${app} for its list, and shows how it stands`
						)
					);
				return alone(connectedLock(at), false, () =>
					check.serial(id, async (): Promise<CommandResult<DocumentRecordV1>> => {
						const held = await store.get<DocumentRecordV1>(table, id);
						const dealt = await dealtWith(store, at, type, id);
						const refused = await checks.stands(did);
						if (refused || !held?.source) return unwritten(app, refused);
						const patch = followed(prepared, held, context);
						await check.write(
							[
								usedBy(at, type, context.traceId),
								...dealt,
								{ op: 'update', table, id, patch: { ...patch } },
							],
							[id],
							context
						);
						scope.note(context.traceId, { document: id });
						const next = { ...held, ...patch };
						return success(next, undoOf(change, next, held));
					})
				).then(
					async (done) => {
						// Its tabs close only now that it has gone, and not in what somebody else sees since.
						if (change === 'remove' && done.success && signedIn())
							await deps.editor?.closeDocument(id, at, context).catch(() => undefined);
						return done;
					},
					() => unwritten(app)
				);
			})
		);
	}

	/** In a replay, the record as the call left it, whatever its app is by now. */
	async function again(
		name: ChangeCommandV1,
		recorded: CommandResult<DocumentRecordV1>,
		context: CommandContext,
		signedIn: SignedIn
	): Promise<CommandResult<DocumentRecordV1>> {
		// What the app was asked, and answered, is taken from the journal with it.
		internals?.recordedAnswers?.(context.traceId);
		const { data } = recorded;
		if (!data) return recorded;
		const { id } = data;
		const patch: Partial<DocumentRecordV1> = Object.fromEntries(
			FOLLOWS[name].flatMap((field) => (data[field] === undefined ? [] : [[field, data[field]]]))
		);
		await check.serial(id, async () => {
			const held = await store.get<DocumentRecordV1>(table, id);
			await check.write(
				[
					held
						? { op: 'update', table, id, patch: { ...patch } }
						: { op: 'create', table, data: data as unknown as Record<string, unknown> },
				],
				[id],
				context
			);
		});
		scope.note(context.traceId, { document: id });
		if (name === 'document-trash' && signedIn())
			await deps.editor?.closeDocument(id, data.scope, context);
		return recorded;
	}

	/** The app that keeps what `name` is about, and the project it is in. */
	async function keptBy(
		name: ChangeCommandV1,
		input: ChangeInputV1,
		context: CommandContext
	): Promise<{ instance?: string | undefined; at?: ScopeV1 | undefined }> {
		if (name === 'document-create')
			return { instance: typeOf(input.type)?.instance, at: placeOf(input, context) };
		const record = await store.get<DocumentRecordV1>(table, input.document as string);
		return { instance: record?.instance, at: record?.scope };
	}

	/**
	 * `result`, marked with its app, so a replay takes it as it was: with none where the caller may not see the project, or
	 * where the app is off by now or could not be read.
	 */
	const marked = <T>(result: CommandResult<T>, instance = '') => ({
		...result,
		metadata: {
			...result.metadata,
			[KEPT_BY]: /^(DOCUMENT|PROJECT)_NOT_FOUND$/.test(String(result.error?.code)) ? '' : instance,
		},
	});

	/** Not imported above: another part of the page loads it too, and a second one that did would cost it more. */
	const wordsOf = () => import('../scope/project-summary-rows.js').catch(() => undefined);
	const wordless = (context: CommandContext) =>
		kit.notLoaded(context, "What reads a connected app's answer");

	return {
		/** Do it, once Loam's own checks have passed, or do in a replay what `recorded` says was done. */
		async run(
			name: ChangeCommandV1,
			input: ChangeInputV1,
			context: CommandContext
		): Promise<CommandResult<DocumentRecordV1>> {
			const past = internals?.replaying ? internals.recordedResult?.(context.traceId) : undefined;
			const recorded = past?.metadata?.[KEPT_BY] === undefined ? undefined : past;
			/** Whether who called is still the one signed in. A replay's page may have another by the time it writes. */
			const signedIn = () =>
				recorded
					? personKey(sessionActor(deps.auth, deps.clock)) === personKey(context.actor)
					: !scope.left?.(context);
			if (recorded)
				return again(name, recorded as CommandResult<DocumentRecordV1>, context, signedIn);
			const unread = () =>
				kernelFailure(
					'DOCUMENT_LIST_UNSAVED',
					'Loam could not read or write how the document stands, so it asked nobody',
					'Nothing changed. Try again'
				);
			const held = await keptBy(name, input, context).catch(() => undefined);
			if (!held) return marked(unread());
			const { instance, at } = held;
			// A journal from before Loam had an app do it: it was refused, and is again.
			if (internals?.replaying) return heldRefusal(kit, deps.apps(), instance ?? '', OLD[name]);
			const words = await wordsOf();
			if (!words) return wordless(context);
			let result: CommandResult<DocumentRecordV1>;
			try {
				if (name === 'document-create') {
					const prepared = await prepare(name, input, context, words);
					result = isRefusal(prepared)
						? prepared
						: await create(input, prepared, context, signedIn, words);
				} else result = await changed(name, input, context, signedIn, words);
			} catch {
				// Thrown only before the app was asked: what it did is answered for where it was.
				result = unread();
			}
			// The app took its time to refuse, or never said, and another window may have closed the project since (#6170).
			if (!result.success && at) {
				const open = await readable(at as Required<ScopeV1>, context).catch(() => undefined);
				// With no word on that, neither the app nor what came of it is told.
				if (open === undefined)
					return marked(
						kernelFailure(
							'DOCUMENT_OUTCOME_UNKNOWN',
							'Loam could not read who may see the project, so it does not say what came of it',
							'Look in the project before you try again'
						)
					);
				if (!open) result = projectNotFound();
			}
			return marked(result, instance);
		},

		/** An agent's call, before anybody is asked: why it is refused, or nothing, and then `changeAskedOf` has it. */
		async asked(
			name: ChangeCommandV1,
			input: ChangeInputV1,
			context: CommandContext
		): Promise<CommandResult<never> | undefined> {
			const { instance: kept } = await keptBy(name, input, context);
			const words = await wordsOf();
			if (!words) return wordless(context);
			const prepared = await prepare(name, input, context, words);
			if (isRefusal(prepared)) return marked(prepared, kept);
			const { change, at, type, deletes } = prepared;
			const { instance } = type;
			const lost = change === 'create' && (await unknown(prepared, context));
			const stored = await standingOf({ check, store }, { at, context }, instance);
			const command = mayAsk(
				{ apps: deps.apps(), scope, check },
				kit,
				{
					at,
					context,
					types: [type],
					approved: true,
					change: {
						call: name,
						command: () => writeCommandOf(deps.apps(), type, change, 'agent'),
					},
				},
				stored
			);
			if ('code' in command) return marked(say(command), kept);
			// Only now, with nothing waited for since whoever called was looked at.
			if (lost) return marked(lost, kept);
			const says = `${named(instance)} ${deletes ? 'deletes the document, and Loam can’t bring it back' : SAYS[name]}.`;
			const asks: ChangeAskedV1 = {
				instance,
				says,
				// The person who runs it has said by then that it may go for good.
				...(deletes ? { suggests: { input: { ...input, forever: true }, says } } : {}),
				...(change === 'remove' && !deletes
					? { marked: 'Agents always ask before a command that its app marks as destructive.' }
					: {}),
				command: command.name,
				outside: stillAsks(deps.apps(), instance, stored.app, command),
				deletes,
			};
			Object.assign(context, { [CHANGE_ASKED]: asks });
			return undefined;
		},
	};
}

/** What a card says that the app does with the document. */
const SAYS = Object.freeze({
	'document-create': 'makes the document',
	'document-rename': 'renames the document',
	'document-trash': 'removes the document, and can bring it back',
	'document-restore': 'brings the document back',
} as const);

const OLD = Object.freeze({
	'document-create': 'Make',
	'document-rename': 'Rename',
	'document-trash': 'Remove',
	'document-restore': 'Remove',
} as const);

/** The fields of a record that each command writes, which is what a replay writes of one that is there. */
const FOLLOWS: Readonly<Record<ChangeCommandV1, ReadonlyArray<keyof DocumentRecordV1>>> = {
	'document-create': ['createdBy', 'part', 'source', 'status', 'trashedAt', 'trashedFrom'],
	'document-rename': ['title', 'writers', 'updatedAt', 'updatedBy'],
	'document-trash': ['status', 'trashedAt', 'trashedFrom', 'source', 'updatedAt', 'updatedBy'],
	'document-restore': ['status', 'trashedAt', 'trashedFrom', 'source', 'updatedAt', 'updatedBy'],
};
