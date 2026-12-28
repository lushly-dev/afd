/**
 * @fileoverview What the tab of a document that a connected app keeps shows (D270): the app's page for it, a preview where
 * the app has none, or why it cannot be shown. A tab asks once a person's window shows it, so nothing here is a command:
 * an agent that opens such a document makes its tab, and the app is asked by whoever looks at it, as that person. A
 * server's kernel and a replay have no such window, and never ask. In the chunk of `connected-sync.ts`.
 *
 * The app's `open` command runs with the app's own id for the document, in the document's project, once for each time the
 * page starts. The page itself is the one the app's server names on that command, and may do what the app's page in the
 * rail may (`mounted-slot.ts`). The journal keeps that the command ran and how it ended, and none of its answer.
 */

import type { AuthAdapter } from '@lushly-dev/afd-auth';
import type { CommandContext, CommandError, CommandResult } from '@lushly-dev/afd-core';
import type { ConnectedDocumentType } from '@lushly-dev/loam-manifest';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppsRuntime } from '../apps-runtime.js';
import {
	isOn,
	type ListCommandV1,
	mayRead,
	readCommandOf,
	standingOf,
	unreached,
} from '../documents/connected-asked.js';
import { titleOf } from '../documents/connected-open.js';
import type { DocumentCheck } from '../documents/document-types.js';
import { type AccessActorV1, personKey } from '../scope/access.js';
import { archivedRefusal } from '../scope/main-state.js';
import { projectNotFound, sessionActor } from '../scope/middleware.js';
import type { ScopeV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import { DOCUMENT_TABLE } from '../scope/tables.js';
import type { DocumentPageV1, LinkedCall, McpToolCallResult } from '../types.js';
import type { Bus } from './events.js';
import { type MountedSlotDeps, openSlot } from './mounted-slot.js';

/** How long an app may take to answer about one document. */
export const OPEN_DEADLINE_MS = 15_000;
/** The most of an app's words about a document that its tab shows, in UTF-16 units. */
export const SUMMARY_MAX = 500;

export interface ConnectedPageDeps extends MountedSlotDeps {
	scope: ScopeRuntime;
	store: DataAdapter;
	auth: AuthAdapter;
	/** Reads the project as the store has it (#6170). */
	check: DocumentCheck;
}

type Why = Pick<CommandError, 'message' | 'suggestion'>;
type Shown = Omit<DocumentPageV1, 'state'>;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** What a refusal of a page itself says, where it is not that this deployment shows none (D169). */
const NO_PAGES = /^(MOUNT_VIEWS_DISABLED|VIEW_SANDBOX_ORIGIN_INVALID)$/;
/** A code as Loam and its apps write one: any other text is the app's words. */
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** What the journal keeps of an answer about a document: that it came, or the code of what went wrong. */
const endedAs = ({ success, error, metadata }: CommandResult): CommandResult => ({
	...(success
		? { success, data: {} }
		: {
				success,
				error: {
					code: CODE.test(String(error?.code)) ? String(error?.code) : 'MOUNT_TOOL_ERROR',
					message: 'The app did not open the document',
					suggestion: 'Open the document in its tab to see why',
				},
			}),
	metadata: Object.fromEntries(
		// The kernel's own marks (`apps/mounted.ts`): a server's never have this name.
		Object.entries(metadata ?? {}).filter(([key]) => key.startsWith('dev.loam/'))
	),
});

/** How many calls of a command wait for {@link endedAs}, by the key `apps.redact` looks it up by. */
const WAITING = new WeakMap<ScopeRuntime, Map<string, number>>();

/** Run `call`, whose answer the journal keeps none of. A page's own call of the same command meanwhile is kept the same. */
async function unkept<T>(scope: ScopeRuntime, name: string, call: () => Promise<T>): Promise<T> {
	const key = `view ${name}`;
	scope.kept ??= new Map();
	const waiting = WAITING.get(scope) ?? new Map<string, number>();
	WAITING.set(scope, waiting);
	waiting.set(key, (waiting.get(key) ?? 0) + 1);
	scope.kept.set(key, endedAs);
	try {
		return await call();
	} finally {
		const left = (waiting.get(key) ?? 1) - 1;
		waiting.set(key, left);
		if (left === 0) {
			waiting.delete(key);
			scope.kept.delete(key);
		}
	}
}

/** The data of a tool's answer: a `CommandResult`'s, what the tool gave as structured, or the JSON it wrote as text. */
function dataOf({ structuredContent, content }: McpToolCallResult): unknown {
	const said = isRecord(structuredContent) ? structuredContent : undefined;
	if (said) return typeof said.success === 'boolean' ? said.data : said;
	try {
		const read: unknown = JSON.parse(content?.[0]?.text ?? '');
		return isRecord(read) && typeof read.success === 'boolean' ? read.data : read;
	} catch {
		return undefined;
	}
}

/** What went wrong, from an answer that says it did. */
const errorOf = ({ structuredContent, content }: McpToolCallResult) =>
	isRecord(structuredContent) && isRecord(structuredContent.error)
		? structuredContent.error
		: { message: content?.[0]?.text };

/** The document as Loam's records and the store have it now, and the command that may be asked about it. */
interface StandsV1 {
	shown: Shown;
	at: ScopeV1;
	/** The app's own id for the document. */
	id: string;
	open: NonNullable<ConnectedDocumentType['open']>;
	command: ListCommandV1;
}

/** Why a page is told nothing more, where its tab says no more than that. */
const CLOSED: Why = {
	message: 'This page may not ask its app now',
	suggestion: 'Look at the tab of its document, which says why, or open the document again',
};

/**
 * What the tab of `document` shows. With `look`, only how it stands: the app is not asked and no page is made, so a tab
 * that shows one can tell whether it still may. `pages` holds what ends the watches of each open page whose app no longer
 * takes them.
 */
export async function documentPage(
	deps: ConnectedPageDeps,
	mounts: Bus['mounts'],
	document: string,
	/** Who looks at it. */
	looks: AccessActorV1,
	{ look = false } = {},
	pages = new Set<() => void>()
): Promise<DocumentPageV1> {
	const { scope, store } = deps;
	const actor = () => sessionActor(deps.auth, deps.clock);
	const person = () => personKey(actor());
	const opener = personKey(looks);
	const stayed = () => person() === opener;
	/** The document as it was first asked about: its app's id for it, and its project. */
	let asked: string | undefined;
	/** Why nothing in its project may change, where that was archived when it was last looked at. */
	let archived: Why | undefined;

	/**
	 * The one check, made before the app is asked, again before its answer is used, and before each thing its page asks
	 * for. Another window may meanwhile have closed the project to the person, turned the app off or sent it to another
	 * address, or found the document gone, and no event comes of that, so it reads the store. It ends with nothing left to
	 * wait for, so what follows at once holds. Who may not read the project is told nothing of the document.
	 */
	const standing = async (): Promise<DocumentPageV1 | StandsV1> => {
		const record = await store.get<DocumentRecordV1>(DOCUMENT_TABLE, document);
		const { source, instance = '', scope: at } = record ?? {};
		const asker = at?.project !== undefined && {
			at,
			context: { actor: actor() } as CommandContext,
		};
		// Before the last look at the store, since it is waited for too.
		const notices =
			look && asker
				? await scope.listNotices?.(instance, { ...asker.context, scope: at })
				: undefined;
		const stored = asker && (await standingOf(deps, asker, instance));
		const refused = (
			error: Partial<Why> | undefined,
			shown: Shown = { title: '', app: '', type: '', changedAt: null }
		): DocumentPageV1 => ({ ...shown, state: 'failed', error: whyOf(error) });
		// Another who signed in since is told nothing, and nothing is asked in their name.
		if (!stayed())
			return refused({
				message: 'Who is signed in changed before the document opened',
				suggestion: 'Try again',
			});
		if (!record || !source || !at || !asker || !stored || record.workspace !== scope.workspace.id)
			return refused({
				message: 'No document with that id is available to you',
				suggestion: 'Open it from the list of documents',
			});
		const { project, app: setting } = stored;
		if (!mayRead(scope, asker, project)) return refused(projectNotFound().error);
		const is = JSON.stringify([source.id, at.project]);
		asked ??= is;
		// What was asked is about that one, in the project it was in.
		if (asked !== is)
			return refused({ message: 'It was moved while it was open', suggestion: 'Try again' });
		archived = project.status === 'archived' ? archivedRefusal(project).error : undefined;
		const apps = deps.apps();
		const app = apps.summaries().find((each) => each.instance === instance);
		const type = apps
			.mountedManifest?.(instance)
			?.ui?.documents?.find((each) => each.id === record.type);
		const shown: Shown = {
			title: record.title,
			app: app?.title ?? titleOf(apps, instance),
			type: type?.title ?? 'Document',
			changedAt: source.updatedAt,
		};
		if (source.goneAt !== null) return { ...shown, state: 'gone' };
		if (!app || setting?.listed === null) return { ...shown, state: 'removed' };
		if (app.state === 'refused') return refused(app.error, shown);
		if (
			app.state === 'gated' ||
			!scope.opensIn(instance, app.scopeLevels, at.project) ||
			!isOn(setting, scope.workspaceApps.get(instance), project.slug)
		)
			return { ...shown, state: 'off' };
		if (app.state === 'loading') return { ...shown, state: 'waiting' };
		if (
			app.state === 'failed' ||
			// It keeps its commands, and the last ask of what it holds did not reach it.
			notices?.some(({ code }) => code === 'MOUNT_UNREACHABLE')
		)
			return { ...shown, state: 'lost' };
		const open = type?.open;
		if (!open) return { ...shown, state: 'preview' };
		const command = readCommandOf(apps, instance, open.command, 'show');
		return 'code' in command
			? refused(command, shown)
			: { shown, at, id: source.id, open, command };
	};

	const found = await standing();
	if ('state' in found) return found;
	const { at, id, open, command } = found;
	const { instance, page } = command.owner;
	if (look) return { ...found.shown, state: page ? 'page' : 'preview' };
	const input = { [open.id ?? 'id']: id };
	const { app } = found.shown;
	/** The app's answer about the document, as the person's own call, or why there is none. */
	const ask = async ({ name, owner }: ListCommandV1): Promise<McpToolCallResult> => {
		const signal = AbortSignal.timeout(OPEN_DEADLINE_MS);
		const call = { name: owner.tool, arguments: input };
		let answer: McpToolCallResult | undefined;
		try {
			answer = await unkept(scope, name, async () =>
				deps.apps().mountedCall?.(instance, call, at, { signal })
			);
		} catch (cause) {
			answer = saying(cause as Why);
		}
		if (answer && !(answer.isError && signal.aborted)) return answer;
		return saying({
			message: `${app} did not answer within ${OPEN_DEADLINE_MS / 1000} seconds`,
			suggestion: `Check that ${app} is not busy, then try again`,
		});
	};
	// With no page to show it in and no summary to read from it, an answer has no use.
	const [answer, view, words] = await Promise.all([
		page || open.summary ? ask(command) : undefined,
		page ? deps.apps().mountedView?.(instance, page, at) : undefined,
		import('../scope/project-summary-rows.js'),
	]);
	const now = await standing();
	if ('state' in now) return now;
	const { shown } = now;
	const failed = (error: Partial<Why>): DocumentPageV1 => ({
		...shown,
		state: 'failed',
		error: whyOf(error),
	});
	// What came is another page than its server names now.
	if (now.command.owner.page !== page)
		return failed({ message: 'It changed while it was opened', suggestion: 'Try again' });
	if (answer?.isError)
		return unreached(answer.structuredContent)
			? { ...shown, state: 'lost' }
			: failed(words.rowError(errorOf(answer), `${app} did not say why`));
	const { html, origin } = (view?.data ?? {}) as { html?: unknown; origin?: string };
	if (!page || !view || (!view.success && NO_PAGES.test(String(view.error?.code)))) {
		const summary = answer && open.summary ? summaryOf(dataOf(answer), open.summary, words) : '';
		return { ...shown, state: 'preview', ...(summary ? { summary } : {}) };
	}
	if (!view.success || typeof html !== 'string')
		return failed({
			message: `${app} did not send its page for the document`,
			suggestion: `Check that ${app} runs, then try again. If it goes on, tell who makes ${app}`,
		});
	/** The answer the first host of the page is given. One that starts the page again is given a new one. */
	let first = answer;
	/** What the app says of the document now, or why it may not be asked. Nothing is asked for a slot that has ended. */
	const again = async (live: () => boolean): Promise<McpToolCallResult> => {
		let result: McpToolCallResult | undefined;
		for (;;) {
			const stands = await standing();
			if ('state' in stands || !live())
				return saying(('error' in stands && stands.error) || CLOSED);
			if (result) return result;
			result = await ask(stands.command);
		}
	};
	const { slot, end, recheck } = openSlot(deps, mounts, {
		instance,
		uri: page,
		scope: at,
		html,
		origin: origin ?? null,
		stayed,
		person,
		async refusal(tool) {
			// One that cannot be read may not be asked either.
			const stands = await standing().catch(() => undefined);
			if (!stands) return CLOSED;
			// With its app not connected the page stays, and the kernel answers for the app.
			if ('state' in stands && !/^(lost|waiting|preview)$/.test(stands.state)) return CLOSED;
			// Another window archived the project: what it holds can still be read (#6170).
			return archived && changes(deps.apps(), instance, tool)
				? { ...archived, only: true }
				: undefined;
		},
		linked(listener, live) {
			let listening = true;
			const hears = () => listening && live();
			const hand = (result: McpToolCallResult) => {
				if (hears()) listener({ command: command.name, input, result } satisfies LinkedCall);
			};
			if (first) {
				hand(first);
				first = undefined;
			} else
				again(hears).then(hand, () =>
					hand(saying({ ...CLOSED, message: 'Loam could not read how this document stands' }))
				);
			return () => {
				listening = false;
			};
		},
	});
	pages.add(recheck);
	return {
		...shown,
		state: 'page',
		slot,
		end() {
			pages.delete(recheck);
			end();
		},
	};
}

/** Whether the server's `tool` changes something, as the kernel takes one that says nothing of it. */
function changes(apps: AppsRuntime, instance: string, tool: unknown): boolean {
	const [name] = [...apps.owners].find(
		([, owner]) => owner.instance === instance && owner.tool !== undefined && owner.tool === tool
	) ?? [undefined];
	return name !== undefined && apps.commands.find((each) => each.name === name)?.mutation !== false;
}

const whyOf = (error: Partial<Why> | undefined): Why => ({
	message: error?.message ?? 'It is not known why',
	suggestion: error?.suggestion,
});

/** A refusal of Loam's as a tool's answer, for a page that waits for one. */
const saying = ({ message, suggestion }: Why): McpToolCallResult => ({
	content: [{ type: 'text', text: message }],
	structuredContent: { success: false, error: { message, suggestion } },
	isError: true,
});

/** The app's own words about a document, as plain text on one line, or nothing where it gave none. */
function summaryOf(
	data: unknown,
	key: string,
	{ BLANK, clean }: Pick<typeof import('../scope/project-summary-rows.js'), 'BLANK' | 'clean'>
): string {
	const said = isRecord(data) && Object.hasOwn(data, key) ? data[key] : undefined;
	if (typeof said !== 'string') return '';
	// Read no further than could be shown, however long it is.
	const line = said.slice(0, SUMMARY_MAX * 8).replace(/\s+/g, ' ');
	const cut = clean(line, SUMMARY_MAX).slice(0, SUMMARY_MAX);
	return BLANK.test(cut) ? '' : cut.replace(/[\ud800-\udbff]$/, '').trim();
}
