/**
 * @fileoverview What every change that a connected app makes to its documents shares (D271), for `connected-make.ts` and
 * `connected-create.ts`: what is known before anybody is asked, the one check of whether an app may be asked and its
 * answer used, the call to the app, and what its answer comes to.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { ConfirmationAskedV1, DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { NamedRegistryV1 } from '../app-call-registry.js';
import {
	type ChangeV1,
	type ListCommandV1,
	titleOf,
	writeCommandOf,
} from '../apps/connected-offer.js';
import type { KernelCallFields, KernelFieldContext } from '../context-fields.js';
import type { LoamKernelErrorCode } from '../errors.js';
import type { AccessActorV1 } from '../scope/access.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ScopeV1 } from '../scope/records.js';
import { changeAskedOf } from '../trust-records.js';
import { isId, LIST_LIMITS, type ShownWords, shownText } from './connected-answer.js';
import {
	type AskV1,
	type Connected,
	mayAsk,
	mayRead,
	type Refused,
	type StandingV1,
	standingOf,
	stillAsks,
	turnedOff,
} from './connected-asked.js';
import { LISTING } from './connected-sync.js';
import type { DocumentCommandDeps } from './documents.js';

/** What this does of the kernel's commands. */
export type ChangeCommandV1 =
	| 'document-create'
	| 'document-rename'
	| 'document-trash'
	| 'document-restore';

const CHANGE: Readonly<Record<ChangeCommandV1, ChangeV1>> = Object.freeze({
	'document-create': 'create',
	'document-rename': 'rename',
	'document-trash': 'remove',
	'document-restore': 'restore',
});

export interface ChangeInputV1 {
	document?: string;
	type?: string;
	template?: string;
	title?: string;
	recent?: boolean;
	project?: string | null;
	part?: string;
	forever?: boolean;
}

/** A change with everything known that needs nobody's answer. */
export interface PreparedV1 {
	change: ChangeV1;
	at: Required<ScopeV1>;
	type: Connected;
	/** The document, but for one that is to be made. */
	record?: DocumentRecordV1 & Required<Pick<DocumentRecordV1, 'source'>>;
	/** The kind to make, and what it is called. */
	template?: string;
	title: string;
	numbered?: boolean;
	deletes: boolean;
}

/** Loam's own words that nothing is known of what the app did: it was sent the call, and no answer came that can be read. */
const NEVER_SAID =
	/^(MOUNT_(UNREACHABLE|TIMEOUT|RESULT_INVALID)|CALL_ABORTED|COMMAND_EXECUTION_ERROR|INTERNAL_ERROR)$/;

/** `app-call-registry.ts`' own: the command was checked here, whatever its entry shows to whom. */
const NAMED_CALL = Symbol.for('dev.loam/named-call');

/** The registry of every command, whatever each is shown to: built on the first call after each change of commands. */
const namedRegistry: NamedRegistryV1 = (registries, { commands, middleware }, build) => {
	registries.named ??= build(
		'palette',
		commands.map((command) => ({ ...command, expose: { palette: true } })),
		middleware
	);
	return registries.named;
};

export const byAgent = (context: CommandContext): boolean => context.actor?.kind === 'agent';

export const isRefusal = (value: object): value is CommandResult<never> => 'success' in value;

export interface MakeDeps extends DocumentCommandDeps {
	/** A server's kernel, which reaches no app. */
	gated?: boolean | undefined;
}

/** Whether the person signed in as the call began still is: an app is asked, and a tab closed, in nobody else's name. */
export type SignedIn = () => boolean;

/** The tools of `deps` and `kit` for a change. */
export function changeTools(deps: MakeDeps, kit: DocumentKit) {
	const { check, store, scope } = deps;
	const { kernelFailure, projectNotFound } = kit;
	const named = (instance: string) => titleOf(deps.apps(), instance);
	const say = (error: Refused, fallback = 'Try again'): CommandResult<never> =>
		kernelFailure(error.code as LoamKernelErrorCode, error.message, error.suggestion ?? fallback);
	const invalid = (message: string, suggestion: string) =>
		kernelFailure('VALIDATION_ERROR', message, suggestion);

	/** The type `id`, as its connected app has it here, or undefined where that app is off or gone. */
	const typeOf = (id: string | undefined, context?: CommandContext): Connected | undefined => {
		const found = check.types(context).types.get(id ?? '');
		return found?.connected ? (found as Connected) : undefined;
	};

	/** Where a document is made, or undefined at the workspace, where an app keeps none. */
	const placeOf = (
		input: ChangeInputV1,
		context: CommandContext
	): Required<ScopeV1> | undefined => {
		const { project: here, workspace } = (context as KernelFieldContext).scope as ScopeV1;
		const project =
			input.project === undefined ? here : input.project && scope.project(input.project)?.id;
		return project ? { workspace, project } : undefined;
	};

	/** Whether whoever called may still see the project, by the store (#6170): who may not is told nothing of its app. */
	const readable = async (at: Required<ScopeV1>, context: CommandContext): Promise<boolean> =>
		mayRead(scope, { at, context }, await check.project(at.project, context));

	/**
	 * What `name` would do, checked for all that can be known before anybody is asked: first, that its project is open. The
	 * title is what a list would show of the one asked for, by `words`, so the app, Loam's note and its record have the same.
	 */
	async function prepare(
		name: ChangeCommandV1,
		input: ChangeInputV1,
		context: CommandContext,
		words: ShownWords
	): Promise<PreparedV1 | CommandResult<never>> {
		const change = CHANGE[name];
		const asks = byAgent(context) ? 'agent' : 'person';
		const shown = (title: string) =>
			title.length > LIST_LIMITS.title ? undefined : shownText(title, LIST_LIMITS.title, words);
		const badTitle = () =>
			invalid(
				`A document title is 1 to ${LIST_LIMITS.title} characters`,
				'Give the document a shorter, nonempty title'
			);
		const runs = (type: Connected, which: ChangeV1): CommandResult<never> | undefined => {
			if (deps.gated)
				return kernelFailure(
					'DOCUMENT_COMMAND_UNAVAILABLE',
					`Only Loam in a person's browser reaches ${named(type.instance)}, and this server does not`,
					`Open Loam and do it there, or use ${named(type.instance)} itself`
				);
			const found = writeCommandOf(deps.apps(), type, which, asks);
			return 'code' in found ? say(found) : undefined;
		};
		if (change === 'create') {
			const at = placeOf(input, context);
			if (at && !(await check.allows(context.actor as AccessActorV1, at, context)))
				return projectNotFound();
			const type = typeOf(input.type, context);
			if (!type) return say(turnedOff(String(input.type), name));
			if (!at)
				return kernelFailure(
					'SCOPE_PROJECT_REQUIRED',
					'A connected app keeps its documents in projects',
					'Name a project'
				);
			const template =
				input.template === undefined
					? type.templates[0]
					: type.templates.find(({ id }) => id === input.template);
			if (!template)
				return kernelFailure(
					'DOCUMENT_TEMPLATE_UNKNOWN',
					`The type '${type.id}' has no template '${input.template}'`,
					'List its templates with document-type-list'
				);
			if (
				input.part !== undefined &&
				!scope.projects.get(at.project)?.parts?.some(({ id }) => id === input.part)
			)
				return kernelFailure(
					'PROJECT_PART_NOT_FOUND',
					'The project has no such folder',
					"Call project-get for the project's parts, which are its folders"
				);
			const title = shown(input.title ?? template.title);
			if (title === undefined) return badTitle();
			return (
				runs(type, change) ?? {
					change,
					at,
					type,
					template: template.id,
					title,
					numbered: input.recent === true && input.title === undefined,
					deletes: false,
				}
			);
		}
		const record = await check.find(input.document, name, context);
		if (isRefusal(record)) return record;
		const { source, instance } = record;
		const app = named(instance);
		if (change === 'rename' && source && source.goneAt !== null)
			return kernelFailure(
				'DOCUMENT_HELD_BY_APP',
				`No longer in ${app}`,
				'Bring it back there, or move it to the trash'
			);
		// It is Loam's own to do now: the app has let go of it since the call was looked at.
		if (!source || (change === 'restore' ? !source.removed : source.goneAt !== null))
			return kernelFailure(
				'DOCUMENT_HELD_BY_APP',
				`${app} changed this document in the meantime`,
				'Try again'
			);
		if (change === 'restore' && source.removed === 'deleted')
			return kernelFailure('DOCUMENT_HELD_BY_APP', `Deleted in ${app}`, "Loam can't bring it back");
		const type = typeOf(record.type, context);
		if (type?.instance !== instance) return say(turnedOff(app, name));
		const deletes = change === 'remove' && !type.connected.restore;
		const title = change === 'rename' ? shown(input.title ?? '') : record.title;
		if (title === undefined) return badTitle();
		return (
			runs(type, change) ??
			// Not put in a trash it could not come out of.
			(change === 'remove' && !deletes ? runs(type, 'restore') : undefined) ?? {
				change,
				at: record.scope as Required<ScopeV1>,
				type,
				record: { ...record, source },
				title,
				deletes,
			}
		);
	}

	/**
	 * Run one of the app's commands for whoever called, in the document's project: one that changes something, or its list,
	 * which alone is given `until`. The journal keeps `keep`'s part of the answer.
	 */
	async function run(
		{ name }: ListCommandV1,
		input: Record<string, unknown>,
		at: ScopeV1,
		context: CommandContext,
		keep: (result: CommandResult) => CommandResult,
		until?: AbortSignal
	): Promise<{ result: CommandResult; said: boolean }> {
		const key = `${context.traceId} ${name}`;
		let said = false;
		// Read once, whichever comes first, the journal or this call, so both hold the same.
		let kept: CommandResult | undefined;
		const once = (result: CommandResult) => {
			said = result.success || !NEVER_SAID.test(String(result.error?.code)) || theirs(result);
			kept ??= keep(result);
			return kept;
		};
		scope.kept ??= new Map();
		scope.kept.set(key, once);
		const signals = [until, context.signal].filter((each) => each !== undefined);
		try {
			const result = once(
				await deps
					.run(
						'palette',
						name,
						input,
						signals.length > 0 ? { signal: AbortSignal.any(signals) } : {},
						{
							parent: context.traceId ?? '',
							scope: at,
							...(context.actor ? { actor: context.actor } : {}),
							// What an agent was asked is Loam's own command, by this one's rule.
							[LISTING]: true,
							...(until ? {} : { [NAMED_CALL]: namedRegistry }),
						} as KernelCallFields
					)
					// It may have been sent all the same.
					.catch(() => kernelFailure('CALL_ABORTED', 'The call ended early', 'Try again'))
			);
			return { result, said };
		} finally {
			scope.kept.delete(key);
		}
	}

	/** Whether a failure is the app's own, whatever code it names: only Loam's says that nothing is known. */
	const theirs = ({ metadata }: CommandResult) => metadata?.['dev.loam/trust'] !== undefined;

	/** What is kept of a command's answer: that it did it, with the id of what it made, or what it says went wrong. */
	const answerOf =
		(words: ShownWords, id?: string) =>
		(result: CommandResult): CommandResult => {
			const metadata = Object.fromEntries(
				// The kernel's own marks (`apps/mounted.ts`): a server's never have this name.
				Object.entries(result.metadata ?? {}).filter(([key]) => key.startsWith('dev.loam/'))
			);
			if (!result.success)
				return {
					success: false,
					error: words.rowError(result.error, 'It did not say why'),
					metadata,
				};
			const data = result.data as Record<string, unknown> | null;
			const made =
				id !== undefined && typeof data === 'object' && data && Object.hasOwn(data, id)
					? data[id]
					: undefined;
			return { success: true, data: isId(made) ? { id: made } : {}, metadata };
		};

	/** What the person said yes to, on a card, for the agent that called. */
	async function cardOf(context: CommandContext): Promise<ConfirmationAskedV1 | undefined> {
		const { confirmation } = context as { confirmation?: string };
		if (confirmation === undefined) return undefined;
		const row = await store.get<{ confirmation?: { asked?: ConfirmationAskedV1 } }>(
			'notification',
			confirmation
		);
		return row?.confirmation?.asked;
	}

	/** The one check, before the app is asked and before what it said is used, and what has the app asked for. */
	function asking(
		name: ChangeCommandV1,
		{ change, at, type, deletes }: PreparedV1,
		context: CommandContext,
		signedIn: SignedIn
	) {
		const app = named(type.instance);
		const ask = (approved: boolean, command: () => ReturnType<typeof writeCommandOf>): AskV1 => ({
			at,
			context,
			types: [type],
			approved,
			change: { call: name, command },
		});
		/** How the project and the app stand in the store, or that somebody else has signed in. Nothing is waited for after it. */
		const standing = async (): Promise<StandingV1 | Refused> => {
			const stored = await standingOf({ check, store }, { at, context }, type.instance);
			return signedIn()
				? stored
				: {
						code: 'SESSION_CHANGED',
						message: 'Who is signed in changed in the meantime',
						suggestion: 'Do it again as the person now signed in',
					};
		};
		const decide = (stored: StandingV1, held: AskV1) =>
			mayAsk({ apps: deps.apps(), scope, check }, kit, held, stored);
		const asks = byAgent(context) ? 'agent' : 'person';
		const command = () => writeCommandOf(deps.apps(), type, change, asks);
		return {
			/** The app's command, if whoever called may have it run now. */
			async may(): Promise<ListCommandV1 | Refused> {
				const card = await cardOf(context);
				const approved = card?.apps?.includes(type.instance) === true;
				const stored = await standing();
				if ('code' in stored) return stored;
				// The project first, then the app and its command: only then what an agent has to be asked for.
				const open = decide(stored, ask(true, command));
				if ('code' in open || asks === 'person') return open;
				const again = {
					code: 'HUMAN_REQUIRED',
					suggestion: `Ask again with ${name}, and a person is asked first`,
				};
				// The app may say so only since the call was looked at.
				const marked =
					deps.apps().commands.find(({ name }) => name === open.name)?.destructive === true;
				if (
					(deletes || marked) &&
					!(approved && card?.chain.some(({ id }) => id === 'destructive'))
				)
					return {
						...again,
						message: `An agent asks before ${app} ${deletes ? 'deletes' : 'removes'} a document`,
					};
				// Trusted with it as the call was looked at, and not now.
				const was = changeAskedOf(context);
				const why =
					!approved &&
					was &&
					!was.outside &&
					stillAsks(deps.apps(), type.instance, stored.app, open);
				if (why)
					return {
						...again,
						message: `${app} ${why === 'outside' ? 'is no longer trusted' : 'no longer lists the command'}`,
					};
				return decide(stored, ask(approved, command));
			},
			/** Whether what the app did may be written: its connection may have gone since, and the work is done. */
			async stands(did: ListCommandV1): Promise<Refused | undefined> {
				const stored = await standing();
				const now =
					'code' in stored
						? stored
						: decide(
								stored,
								ask(true, () => did)
							);
				return 'code' in now ? now : undefined;
			},
		};
	}

	/** The app did it, and Loam's own record of it could not follow. */
	const unwritten = (app: string, why?: Refused): CommandResult<never> =>
		// Of a project that is closed to them nothing more is said.
		why?.code === 'PROJECT_NOT_FOUND'
			? say(why)
			: kernelFailure(
					'DOCUMENT_LIST_UNSAVED',
					`${app} did it, and Loam could not note it here${why ? `: ${why.message}` : ''}`,
					why?.suggestion ?? 'Loam shows it once it has asked the app for its list'
				);

	/** What the app said against it, as its own words, or that it never said. */
	const refusedBy = (result: CommandResult, said: boolean, lost: CommandResult<never>) =>
		!said
			? lost
			: theirs(result)
				? say({ ...(result.error as Refused), code: 'DOCUMENT_REFUSED_BY_APP' })
				: say(result.error as Refused);

	return {
		named,
		cardOf,
		say,
		typeOf,
		placeOf,
		readable,
		prepare,
		run,
		answerOf,
		asking,
		unwritten,
		refusedBy,
	};
}

export type ChangeToolsV1 = ReturnType<typeof changeTools>;
