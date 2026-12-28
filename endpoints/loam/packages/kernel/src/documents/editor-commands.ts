/**
 * @fileoverview `document-open` and the `editor-*` commands (documents specification, 5.1 to 5.4; D80), in
 * a chunk of their own, `late-editor`, with the editor's state, which `loadLate` imports with `late-documents`
 * before stage B's last `setAppCommands` (scope and projects specification, 2.4). It imports types alone, as
 * `late-documents` does: `late` hands it what it runs with (`DOCUMENT_KIT`), since a module first paint or
 * `late` holds, imported here too, would part their chunks. Each reads and writes `context.scope`'s record, `loam.editor` or
 * `loam.editor@<project>`, not the active scope's, so a replay finds the same one; the scope middleware
 * decides that scope first (scope and projects specification, 3.4). `document-open` names a document, so
 * 4.2's check runs on it, and a document in another scope switches the scope first, by the switch's rules.
 * Through a port, `editor-get` is all an app may call here, and `document-open` only for the active app or
 * the editor owner, in its own scope (11).
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type {
	AnyZodCommandDefinition,
	JsonSchema,
	ZodCommandDefinition,
} from '@lushly-dev/afd-server/define';
import type { ViewStateRegistry } from '@lushly-dev/afd-view-state';
import type { DocumentRecordV1, PromptInputV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppsRuntime } from '../apps-runtime.js';
import type { KernelFieldContext } from '../context-fields.js';
import type { OverlayStore } from '../overlays/store.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { LateScope } from '../scope/middleware.js';
import type { ScopeV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import type { ShellState } from '../shell-state.js';
import type { DocumentCheck } from './document-types.js';
import {
	activateTab,
	activeTab,
	closeDocument,
	closeTab,
	createEditors,
	type EditorChange,
	type EditorDraftsV1,
	type EditorStateV1,
	findTab,
	keepTabs,
	moveTab,
	openDocument,
	pinTab,
	promoteTab,
	unknownTab,
} from './editor-state.js';

export interface EditorCommandDeps {
	scope: ScopeRuntime;
	viewState: ViewStateRegistry;
	state: ShellState;
	store: DataAdapter;
	overlays: OverlayStore;
	/** The person the shell is settled for, whose tabs these are. */
	shellPerson(): string | undefined;
	apps(): AppsRuntime;
	lateScope: LateScope;
	check: DocumentCheck;
	/** Whether the kernel is disposed: `ensure` reads no further document then (step 7's seventh round, 2). */
	disposed?(): boolean;
	isMutation(name: string): boolean;
	/** The dirty tabs and selections, in maps `late` makes, which a change of person moves (phase 3, 4.5). */
	drafts: EditorDraftsV1;
	/**
	 * Told the editor owner and its document's type after each call that could move them, for a binding's `when`
	 * (phase 4 specification, 8.1): `documentType == <type>` reads the type.
	 */
	editorHeld?(editor: { owner: string; type: string } | null): void;
	/** Whether `type`'s owning app is currently held out by its experiment, once gates have been read (#2113). */
	isTypeGated?(type: string): boolean;
}

/** What the rest of `late` asks of the editor area. */
export interface EditorParts {
	commands: ZodCommandDefinition[];
	/**
	 * The editor owner (5.4): the owning plugin of the active tab, while main shows the editor area in the
	 * active scope; null otherwise. The overlay rules treat it as an active app.
	 */
	owner(): Promise<string | null>;
	/**
	 * After a call that may have moved main, the active tab or the scope: an editor owner that changed gives
	 * up its overlays, as an app switch does (5.4, phase 1's section 8).
	 */
	settle(name: string, call: CommandContext): Promise<void>;
	/**
	 * Close every tab of a trashed or moved document in its scope's record (4.1), or answer
	 * `EDITOR_TAB_DIRTY` while a tab of it holds an unsaved change, in any scope's record, so the trash or the
	 * move waits for its save (Status deviation 16). Checked and closed in one step.
	 */
	closeDocument(
		document: string,
		at: ScopeV1,
		context: CommandContext
	): Promise<CommandResult<never> | undefined>;
	/**
	 * Close every open tab of `instance`'s document types across all scopes, when its experiment holds it out (#2113), or
	 * none once the person whose tabs it read has left (#6171).
	 */
	closeApp(instance: string, context?: CommandContext): Promise<{ dirty: boolean }>;
	/** `section-get`, with a document's id as the documents section's path: the active tab's (5.1). */
	sectionGet(boot: AnyZodCommandDefinition): AnyZodCommandDefinition;
	/** Register and read `project`'s record, or the workspace's: stage B's for the active scope (6). */
	ensure(project: string | undefined): Promise<unknown>;
	/** Forget the dirty tabs and selections, which live in memory, as a reload does (5.2). */
	reset(): void;
}

const isRefusal = (value: unknown): value is CommandResult<never> =>
	typeof value === 'object' && value !== null && 'success' in value;

/** A selection in the binding's shape (3.1), or null, which clears it. */
function selectionFits(selection: unknown, shape: string): boolean {
	if (selection === null) return true;
	const held = selection as Record<string, unknown>;
	if (typeof selection !== 'object' || Array.isArray(selection)) return false;
	if (shape === 'text-range') {
		const { start, end } = held;
		return (
			Object.keys(held).length === 3 &&
			held.kind === 'text-range' &&
			Number.isInteger(start) &&
			Number.isInteger(end) &&
			(start as number) >= 0 &&
			(end as number) >= (start as number)
		);
	}
	return (
		shape === 'item' &&
		Object.keys(held).length === 2 &&
		held.kind === 'item' &&
		typeof held.id === 'string' &&
		held.id.length > 0 &&
		held.id.length <= 256
	);
}

export function createEditorParts(deps: EditorCommandDeps, kit: DocumentKit): EditorParts {
	const { scope, state, store, check } = deps;
	const { kernelFailure, success, sameScope, setMain, marked, table: DOCUMENT_TABLE } = kit;
	const {
		strictObject,
		string,
		minLength,
		maxLength,
		optional,
		boolean,
		unknown,
		enum: choice,
	} = kit.z;
	const editors = createEditors(deps.viewState, deps.drafts);
	/** Every definition here is the `editor` category's, a mutation and instant unless it says otherwise. */
	const defineCommandWithSchema: DocumentKit['define'] = (definition) =>
		kit.define({ category: 'editor', executionTime: 'instant', mutation: true, ...definition });
	const callScope = (context: CommandContext) => (context as KernelFieldContext).scope as ScopeV1;
	const emptyInput = strictObject({});
	const EMPTY_INPUT_JSON: JsonSchema = {
		type: 'object',
		properties: {},
		additionalProperties: false,
	};
	const id = string().check(minLength(1), maxLength(128));
	const ID_JSON: JsonSchema = { type: 'string', minLength: 1, maxLength: 128 };
	const tabInput = strictObject({ tab: id });
	const TAB_JSON: JsonSchema = {
		type: 'object',
		properties: { tab: ID_JSON },
		required: ['tab'],
		additionalProperties: false,
	};
	const openInput = strictObject({
		document: id,
		group: optional(choice(['active', 'beside'])),
		preview: optional(boolean()),
		stay: optional(choice(['active', 'background'])),
	});
	const closeInput = strictObject({ tab: id, discard: optional(boolean()) });
	const pinInput = strictObject({ tab: id, pinned: boolean() });
	const moveInput = strictObject({ tab: id, group: id });
	const dirtyInput = strictObject({ tab: id, dirty: boolean(), document: optional(id) });
	const selectionInput = strictObject({ tab: id, selection: unknown() });

	/** A tab-and-flag input's JSON Schema. */
	const tabWith = (property: string, schema: JsonSchema, required: boolean): JsonSchema => ({
		type: 'object',
		properties: { tab: ID_JSON, [property]: schema },
		required: required ? ['tab', property] : ['tab'],
		additionalProperties: false,
	});

	/** An operation's refusal as a kernel failure. */
	const refusal = (change: EditorChange<unknown>): CommandResult<never> =>
		'code' in change
			? kernelFailure(change.code, change.message, change.suggestion)
			: (undefined as never);
	const here = (context: CommandContext) => callScope(context);
	const caller = (context: CommandContext) => (context as KernelFieldContext).caller;

	/**
	 * `EDITOR_TAB_DIRTY` for `tab`: the person's changes, which only their editor can save, so the suggestion
	 * names no type's save; an open tab's names the close that saves their editor first (5.4).
	 */
	const unsavedTab = (tab: string, open: boolean): CommandResult<never> =>
		kernelFailure(
			'EDITOR_TAB_DIRTY',
			`The person has unsaved changes in tab ${tab}`,
			open
				? `Ask the person to save it, then retry; or close it with editor-close { tab: "${tab}", discard: true }, which saves their editor first, and if that save rejects, brings their draft back in a tab`
				: 'Its tab is closed: retry once its editor saves them or reopens them in a tab'
		);
	/**
	 * The person's own page, the chrome's calls among it: never an agent's or a server's call, an app's
	 * through its port, which runs on the palette's interface too, or a call nested in another.
	 */
	const person = (context: CommandContext) => {
		const held = context as KernelFieldContext & { interface?: string; parent?: string };
		return (
			marked(context) &&
			held.interface === 'palette' &&
			held.caller === undefined &&
			held.parent === undefined
		);
	};

	/** By record, the documents already found in its scope, so each is read once. */
	const trusted = new Map<string, Set<string>>();

	/**
	 * `project`'s record, or the workspace's, registered and read before anything writes it. Whatever a read of
	 * the store put there, a persisted record as stage B or a later hydration reads it, a tab whose document is
	 * in another scope or workspace, or in the trash, is dropped, so a record tampered with names nothing
	 * outside its own scope (6). A missing document's tab stays, and its frame says so. The actor may read
	 * every document left, since the call reached this scope by `decideAccess`.
	 */
	async function ensure(project: string | undefined): Promise<void> {
		await editors.ensure(project);
		const key = project ?? '';
		const known = trusted.get(key) ?? new Set<string>();
		trusted.set(key, known);
		const at: ScopeV1 =
			project === undefined
				? { workspace: scope.workspace.id }
				: { workspace: scope.workspace.id, project };
		const unread = new Set(
			(editors.peek(project) as EditorStateV1).groups
				.flatMap((group) => group.tabs.map((tab) => tab.document))
				.filter((document) => !known.has(document))
		);
		const foreign = new Set<string>();
		for (const document of unread) {
			if (deps.disposed?.()) return;
			const record = await store.get<DocumentRecordV1>(DOCUMENT_TABLE, document);
			if (deps.disposed?.()) return;
			if (!record) continue;
			if (
				record.workspace === at.workspace &&
				sameScope(record.scope, at) &&
				record.status !== 'trashed' &&
				(record.source || !deps.isTypeGated?.(record.type))
			) {
				known.add(document);
			} else foreign.add(document);
		}
		if (foreign.size === 0) return;
		const kept = keepTabs(
			editors.peek(project) as EditorStateV1,
			(document) => !foreign.has(document)
		);
		if (kept) editors.put(project, kept);
	}

	/**
	 * The call's scope's record, registered and read before anything writes it, handed to `then` in the same
	 * step as the read: no other call's write lands between a command's read and its write. Tab ids repeat per person, so
	 * a call whose person left while it read is refused rather than run on the next person's tabs (#6171).
	 */
	async function read<T>(
		context: CommandContext,
		then: (before: EditorStateV1, project: string | undefined) => T
	): Promise<Awaited<T> | CommandResult<never>> {
		const project = here(context).project;
		await ensure(project);
		const gone = scope.left?.(context);
		if (gone) return gone;
		return then(editors.peek(project) as EditorStateV1, project) as Awaited<T>;
	}

	/** Whether main shows the editor area of `at`: the documents section, no app, and `at` active. */
	const showing = (at: ScopeV1): boolean => {
		const main = state.main();
		return main.active === null && main.section === 'documents' && sameScope(at, scope.active());
	};

	/**
	 * Write a change to the call's scope's record, or answer its refusal. The URL follows a change of the
	 * active scope's active tab with `mainChanged` (scope and projects specification, 6.3).
	 */
	function apply<T>(
		context: CommandContext,
		before: EditorStateV1,
		change: EditorChange<T>,
		history: 'push' | 'replace'
	): T | CommandResult<never> {
		if ('code' in change) return refusal(change);
		const at = here(context);
		editors.put(at.project, change.state);
		if (showing(at) && activeTab(before)?.id !== activeTab(change.state)?.id) {
			scope.note(context.traceId, { mainChanged: history });
		}
		return change.value;
	}

	/** The active tab of `at` while main shows its editor area, or null. */
	const shownTab = (at: ScopeV1) => {
		const held = showing(at) ? editors.peek(at.project) : undefined;
		return held && activeTab(held);
	};

	/**
	 * The editor owner: the instance whose type the active tab's document is, only while that document is in
	 * the active scope and its type is registered and opens there, so a disabled, failed or absent instance
	 * owns nothing (5.4, 2.2).
	 */
	async function owner(): Promise<string | null> {
		return (await ownerAndType())?.owner ?? null;
	}

	/** The editor owner, with the type of the active tab's document it owns by. */
	async function ownerAndType(
		onMove?: () => void
	): Promise<{ owner: string; type: string } | null> {
		const active = scope.active();
		const tab = shownTab(active);
		if (!tab) return null;
		const record = await store.get<DocumentRecordV1>(DOCUMENT_TABLE, tab.document);
		const still = shownTab(active);
		if (onMove && (still?.id !== tab.id || still.document !== tab.document)) {
			onMove();
			return null;
		}
		const type = record && check.types().types.get(record.type);
		return record &&
			type &&
			record.workspace === active.workspace &&
			sameScope(record.scope, active) &&
			!check.opens(type, active)
			? { owner: type.instance, type: record.type }
			: null;
	}

	/** The editor owner after the last call that could move it; undefined until first read. */
	let lastOwner: string | null | undefined;

	/** A tab's record, read by the shell, and only when it is in `at`, the scope whose record holds the tab. */
	async function recordOf(
		before: EditorStateV1,
		tab: string,
		at: ScopeV1
	): Promise<DocumentRecordV1 | undefined> {
		const found = findTab(before, tab);
		const document = found?.group.tabs[found.index]?.document;
		const record =
			document === undefined
				? undefined
				: await store.get<DocumentRecordV1>(DOCUMENT_TABLE, document);
		return record && record.workspace === at.workspace && sameScope(record.scope, at)
			? record
			: undefined;
	}

	const open = defineCommandWithSchema<
		typeof openInput,
		{ tab: string; group: string; scope?: { from: ScopeV1; to: ScopeV1 } }
	>({
		name: 'document-open',
		title: 'Open a document',
		description:
			'Open a document in the editor area, in the active group or beside it; a document in another scope switches to it first',
		category: 'document',
		undoable: true,
		input: openInput,
		jsonSchema: {
			type: 'object',
			properties: {
				document: ID_JSON,
				group: { type: 'string', enum: ['active', 'beside'] },
				preview: { type: 'boolean' },
				stay: { type: 'string', enum: ['active', 'background'] },
			},
			required: ['document'],
			additionalProperties: false,
		},
		async handler(input, context) {
			const app = caller(context);
			const from = here(context);
			const { stay } = input;
			// `stay` is the person's page's alone: its own reopen of a draft, which moves nothing but the tabs
			// (Status deviation 16).
			const stayRefused = () =>
				kernelFailure(
					'DOCUMENT_OPEN_STAY_REFUSED',
					"Only the person's page opens with stay, where main shows",
					'Open it without stay'
				);
			if (stay && !person(context)) return stayRefused();
			// An app's call answers the same bytes as a missing id for a document outside its scope, first (4.2).
			const record = await check.find(input.document, 'document-open', context);
			if (isRefusal(record)) return record;
			// A document whose app is held out by its experiment cannot open until the experiment is enabled (#2113).
			// What a connected app keeps opens a tab all the same, which says how that app stands (D270).
			if (!record.source && deps.isTypeGated?.(record.type)) {
				return kernelFailure(
					'APP_NOT_READY',
					`The app for document type '${record.type}' is held out by its experiment`,
					'Turn the experiment on with experiment-enable or in Settings > Experiments, then retry'
				);
			}
			const to = record.scope;
			// Every read comes before the first move, so a call whose person left is refused with nothing moved, and a replay,
			// which answers that refusal from its entry, moves nothing either (#6171). Asked before the editor's read too,
			// which registers the scope's record, and before the app's check, which asks what main shows.
			const left = scope.left?.(context);
			if (left) return left;
			await ensure(to.project);
			// An app never switches another's screen: only the active app or the editor owner opens one, and only
			// in the scope main shows, so it never runs scope-set (11). Once the ownership read ends, main must
			// still show the same project and tab; a refusal caused by moving on during the read is page-decided
			// so replay answers it from its entry even if the person moved to another surface of the same app (#6222).
			let raced = false;
			const inactive =
				app !== undefined &&
				(!sameScope(from, scope.active()) ||
					(app !== state.activeApp() &&
						app !==
							(
								await ownerAndType(() => {
									raced = true;
								})
							)?.owner));
			const gone = scope.left?.(context);
			if (gone) return gone;
			if (inactive) {
				return kernelFailure(
					'DOCUMENT_OPEN_NOT_ACTIVE',
					`The app '${app}' is not active, so it cannot open a document`,
					'Open it from the active app, or ask the person to open it',
					raced ? kit.pageDecided : undefined
				);
			}
			// Only a person's or an agent's call in this page has a screen to move: a server's holds no active
			// scope, so it writes the document's record alone (scope and projects specification, 3.3).
			const screen = marked(context) && !stay;
			// Where the switch computes it from, whose own note only a live call keeps: a replay answers the same.
			const held = state.scopeProject();
			const was: ScopeV1 = {
				workspace: to.workspace,
				...(held !== null ? { project: held } : {}),
			};
			let moved = false;
			if (screen) {
				// From the active scope, as the switch computes it, whatever scope the call named (4.3).
				if (!sameScope(scope.active(), to)) {
					const refused = deps.lateScope.applyScopeChange(to, 'document-open', context);
					if (refused) return refused;
					moved = !sameScope(was, to);
				}
				// As `section-open`: the active app closes, and main shows the documents section (5.1).
				const closed = deps.apps().close();
				if (!closed.success) return closed as CommandResult<never>;
				setMain(deps.viewState, { active: null, section: 'documents', path: '' });
			}
			// After the last wait: `stay` opens only where main shows, so it never moves the person.
			if (stay && !showing(to)) return stayRefused();
			const before = editors.peek(to.project) as EditorStateV1;
			// A server's call into the active scope adds its tab, activating nothing the person sees (3.3).
			const change = openDocument(
				before,
				record.id,
				{
					...input,
					background: stay ? stay === 'background' : !screen && sameScope(to, scope.active()),
				},
				(tab) => editors.dirty(to.project, tab)
			);
			if ('code' in change) return refusal(change);
			editors.put(to.project, change.state);
			// A server's tab activated in an empty area main shows moves the URL with it (6.3).
			if (screen || (showing(to) && activeTab(before)?.id !== activeTab(change.state)?.id)) {
				scope.note(context.traceId, { mainChanged: screen ? 'push' : 'replace' });
			}
			const { tab, group, existed, previous } = change.value;
			// Opening a tab already open activated it: its undo activates what was active, and closes nothing
			// the person had (5.4, as amended by step 10's deviation 15).
			const undo = !existed
				? { undoCommand: 'editor-close', undoArgs: { tab } }
				: previous !== null && previous !== activeTab(change.state)?.id
					? { undoCommand: 'editor-activate', undoArgs: { tab: previous } }
					: {};
			return success(
				{
					tab,
					group,
					...(moved ? { scope: { from: was, to } } : {}),
				},
				undo
			);
		},
	});

	const get = defineCommandWithSchema<typeof emptyInput, EditorStateV1>({
		name: 'editor-get',
		description: "Get the editor area of the call's scope: its groups and tabs, each with dirty",
		mutation: false,
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		handler: (_input, context) =>
			read(context, (held, project) =>
				success({
					...held,
					groups: held.groups.map((group) => ({
						...group,
						tabs: group.tabs.map((tab) => ({ ...tab, dirty: editors.dirty(project, tab.id) })),
					})),
				})
			),
	});

	const activate = defineCommandWithSchema<
		typeof tabInput,
		{ tab: string; previous: string | null }
	>({
		name: 'editor-activate',
		title: 'Activate a tab',
		description: 'Make a tab, and its group, the active one',
		undoable: true,
		input: tabInput,
		jsonSchema: TAB_JSON,
		handler: (input, context) =>
			read(context, (before) => {
				const done = apply(context, before, activateTab(before, input.tab), 'replace');
				if (isRefusal(done)) return done;
				return success(
					done,
					done.previous === null || done.previous === done.tab
						? {}
						: { undoCommand: 'editor-activate', undoArgs: { tab: done.previous } }
				);
			}),
	});

	const close = defineCommandWithSchema<
		typeof closeInput,
		{ closed: string; previous: { document: string; group: string; pinned: boolean } }
	>({
		name: 'editor-close',
		title: 'Close a tab',
		description:
			'Close a tab; one with unsaved changes needs discard: true, or its save from its type first',
		undoable: true,
		input: closeInput,
		jsonSchema: tabWith('discard', { type: 'boolean' }, false),
		handler: (input, context) =>
			read(context, (before, project) => {
				// The tab as shown, whose document the close prompt names: a dirty mark a closed tab kept asks nothing, and the
				// close answers EDITOR_TAB_UNKNOWN (step 6's third round, H).
				const shown = before.groups
					.flatMap((group) => group.tabs)
					.find((tab) => tab.id === input.tab);
				if (shown && editors.dirty(project, input.tab) && input.discard !== true) {
					const refused = unsavedTab(input.tab, true);
					// Only the person's own close opens the close prompt (phase 4 specification, 7.3; A-P2-1): an agent's or a
					// port's gets `EDITOR_TAB_DIRTY` alone, with no modal. Its answers are the person's: save, discard, cancel.
					if (!person(context) || context.actor?.kind === 'agent' || deps.overlays.modalOpen())
						return refused;
					const prompt = deps.overlays.open(
						{ kind: 'shell', id: 'shell' },
						'prompt',
						{
							title: 'Save your changes?',
							body: 'This tab has changes that are not saved. Closing without saving loses them.',
							actions: [
								{ id: 'save', label: 'Save', tone: 'primary', default: true },
								{ id: 'discard', label: 'Discard', tone: 'danger' },
								{ id: 'cancel', label: 'Cancel' },
							],
						} as PromptInputV1,
						// Its tab, scope and document (step 6's second round, 2): tab ids repeat per project, so the chrome acts
						// on an answer only where all three still match.
						{
							for: {
								command: 'editor-close',
								kind: 'close',
								tab: input.tab,
								scope: here(context),
								document: shown.document,
							},
						}
					);
					return {
						...refused,
						error: { ...refused.error, details: { tab: input.tab, prompt } },
					} as typeof refused;
				}
				const done = apply(context, before, closeTab(before, input.tab), 'replace');
				if (isRefusal(done)) return done;
				// The person's close has saved or discarded; another's keeps the mark until the chrome's save of the
				// open editor clears it, so a trash or a move waits for that save (Status deviation 16).
				if (person(context)) editors.setDirty(project, input.tab, false);
				editors.setSelection(project, input.tab, null);
				const { document, group, pinned, preview } = done.previous;
				return success(
					{ closed: done.closed, previous: { document, group, pinned } },
					{ undoCommand: 'document-open', undoArgs: { document, preview } }
				);
			}),
	});

	const pin = defineCommandWithSchema<typeof pinInput, { tab: string; pinned: boolean }>({
		name: 'editor-pin',
		title: 'Pin a tab',
		description: 'Pin a tab, so nothing replaces it and Close others keeps it, or unpin it',
		undoable: true,
		input: pinInput,
		jsonSchema: tabWith('pinned', { type: 'boolean' }, true),
		handler: (input, context) =>
			read(context, (before) => {
				const was = findTab(before, input.tab);
				const done = apply(context, before, pinTab(before, input.tab, input.pinned), 'push');
				if (isRefusal(done)) return done;
				return success(done, {
					undoCommand: 'editor-pin',
					undoArgs: { tab: input.tab, pinned: was?.group.tabs[was.index]?.pinned === true },
				});
			}),
	});

	const move = defineCommandWithSchema<typeof moveInput, { tab: string; group: string }>({
		name: 'editor-move',
		title: 'Move a tab',
		description: "Move a tab to another group, or to a new one with group 'new'",
		undoable: true,
		input: moveInput,
		jsonSchema: tabWith('group', ID_JSON, true),
		handler: (input, context) =>
			read(context, (before, project) => {
				const done = apply(
					context,
					before,
					moveTab(before, input.tab, input.group, (tab) => editors.dirty(project, tab)),
					'push'
				);
				if (isRefusal(done)) return done;
				const after = editors.peek(project) as EditorStateV1;
				// Back to the group it left, or a new one when that group went with it.
				const back = after.groups.some((group) => group.id === done.from) ? done.from : 'new';
				return success(
					{ tab: done.tab, group: done.group },
					done.group === done.from
						? {}
						: { undoCommand: 'editor-move', undoArgs: { tab: done.tab, group: back } }
				);
			}),
	});

	const dirty = defineCommandWithSchema<typeof dirtyInput, { tab: string; dirty: boolean }>({
		name: 'editor-dirty-set',
		description:
			"The chrome's, from its editor; to close unsaved work, use editor-close with discard: true",
		input: dirtyInput,
		jsonSchema: {
			type: 'object',
			properties: { tab: ID_JSON, dirty: { type: 'boolean' }, document: ID_JSON },
			required: ['tab', 'dirty'],
			additionalProperties: false,
		},
		handler: (input, context) =>
			read(context, (before, project) => {
				// A tab another's call closed keeps its mark, which the person's page clears, the chrome's save or its
				// leaving frame, as it may a closed tab's that holds none.
				const open = !!findTab(before, input.tab);
				if (!open && (input.dirty || !(person(context) || editors.dirty(project, input.tab)))) {
					return refusal(unknownTab(input.tab));
				}
				// A clear names the document its editor showed. In `provider` mode a tab id names a different tab in each
				// person's records, so a leave's clear sent while another person is signed in may meet a tab of theirs
				// showing another document, the same one, or none: it leaves their mark alone, and while they hold no mark
				// of it and someone not signed in holds one of that tab and document, it is refused, so the chrome keeps it
				// until that person is back (#3087).
				if (!input.dirty) {
					const found = open ? findTab(before, input.tab) : undefined;
					const mine = found
						? found.group.tabs[found.index]?.document
						: editors.dirtyDocument(project, input.tab);
					const other =
						input.document !== undefined && mine !== undefined && mine !== input.document;
					if (
						(other || !editors.dirty(project, input.tab)) &&
						editors.heldElsewhere(project, input.tab, input.document)
					)
						return refusal(unknownTab(input.tab));
					if (other) return success({ tab: input.tab, dirty: false });
				}
				// THE OWNER'S DECISION (Status deviation 16): only the person's page marks an unsaved tab saved, as its
				// editor reports. To let an agent or a server do it too, delete this check; nothing else depends on it.
				if (!input.dirty && editors.dirty(project, input.tab) && !person(context)) {
					return unsavedTab(input.tab, open);
				}
				// Only the page can settle a shared editor's held mark, even when the current
				// person has no mark and an agent's clear would otherwise be a no-op.
				editors.setDirty(
					project,
					input.tab,
					input.dirty,
					!input.dirty && person(context) ? input.document : undefined
				);
				// A first edit promotes a preview tab (5.3).
				if (input.dirty) editors.put(project, promoteTab(before, input.tab));
				return success({ tab: input.tab, dirty: input.dirty });
			}),
	});

	const select = defineCommandWithSchema<typeof selectionInput, { tab: string }>({
		name: 'editor-selection-set',
		description: "The chrome's, from its editor: a tab's selection, in its binding's shape",
		mutation: false,
		input: selectionInput,
		jsonSchema: tabWith('selection', {} as JsonSchema, true),
		async handler(input, context) {
			const record = await read(context, (before) => recordOf(before, input.tab, here(context)));
			if (!record) return refusal(unknownTab(input.tab));
			if (isRefusal(record)) return record;
			if (!selectionFits(input.selection, record.binding.selection)) {
				return kernelFailure(
					'EDITOR_SELECTION_INVALID',
					`A ${record.type} selection is ${record.binding.selection === 'none' ? 'null' : `a ${record.binding.selection}, or null`}`,
					record.binding.selection === 'text-range'
						? "Report { kind: 'text-range', start, end } in UTF-16 units, start at most end"
						: record.binding.selection === 'item'
							? "Report { kind: 'item', id }"
							: 'Report null'
				);
			}
			// Written in the step that finds the tab still open, so a close meanwhile leaves no selection behind.
			return read(context, (before, project) => {
				if (!findTab(before, input.tab)) return refusal(unknownTab(input.tab));
				editors.setSelection(project, input.tab, input.selection);
				return success({ tab: input.tab });
			});
		},
	});

	return {
		commands: [
			open,
			get,
			activate,
			close,
			pin,
			move,
			dirty,
			select,
		] as unknown as ZodCommandDefinition[],
		ensure,
		reset: () => editors.reset(),
		owner,
		async settle(name, call) {
			const seen = scope.seen.get(call.traceId as string);
			if (
				!name.startsWith('editor-') &&
				!seen?.mainChanged &&
				!seen?.scopeChanged &&
				!seen?.experiments
			)
				return;
			const held = await ownerAndType();
			deps.editorHeld?.(held);
			const now = held?.owner ?? null;
			// The owner it left gives up its overlays, unless it is the active app now, whose they are.
			if (lastOwner && lastOwner !== now && lastOwner !== state.activeApp()) {
				deps.overlays.closeForSwitch(lastOwner);
			}
			// The new owner's parked dialogs come back with its tab (phase 4 specification, 6.1).
			if (now && now !== lastOwner) deps.overlays.restore(now);
			lastOwner = now;
		},
		async closeDocument(document, at, context) {
			// Before the tabs are read and tidied, and after: they are those of whoever is signed in by then (#6171).
			const left = scope.left?.(context);
			if (left) return left;
			await ensure(at.project);
			const gone = scope.left?.(context);
			if (gone) return gone;
			// After the last wait and before the close, with nothing between, so a mark set meanwhile refuses the
			// trash or the move rather than being lost with its tab (Status deviation 16).
			const marked = editors.unsaved(document);
			if (marked) return unsavedTab(marked.tab, marked.open);
			// Trashed or moved, it is no longer this scope's to trust (6).
			trusted.get(at.project ?? '')?.delete(document);
			const before = editors.peek(at.project) as EditorStateV1;
			const after = closeDocument(before, document);
			if (!after) return;
			for (const group of before.groups)
				for (const tab of group.tabs)
					if (tab.document === document) editors.setSelection(at.project, tab.id, null);
			editors.put(at.project, after);
			// Its closed tab moves the URL, as `editor-close` does (6.3).
			if (showing(at) && activeTab(before)?.document === document) {
				scope.note(context.traceId, { mainChanged: 'replace' });
			}
		},
		async closeApp(instance, context) {
			const person = deps.shellPerson();
			let types: Set<string>;
			try {
				types = new Set(
					(deps.apps().port(instance).manifest.ui?.documents ?? []).map((each) => each.id)
				);
			} catch {
				return { dirty: false };
			}
			if (types.size === 0) return { dirty: false };
			// Visit workspace scope, every loaded project scope, and every persisted project scope so disabling and
			// re-enabling before revisiting a project cannot resurrect old tabs (#2113).
			const scopes = new Set<string | undefined>([
				undefined,
				...editors.projects(),
				...scope.projects.all().map((project) => project.id),
			]);
			const byScope = new Map<string | undefined, Set<string>>();
			const allClosing = new Set<string>();
			for (const project of scopes) {
				if (deps.disposed?.()) return { dirty: false };
				await editors.ensure(project);
				if (deps.disposed?.()) return { dirty: false };
				const before = editors.peek(project);
				if (!before) continue;
				const docs = new Set(
					before.groups.flatMap((group) => group.tabs.map((tab) => tab.document))
				);
				if (docs.size === 0) continue;
				const closing = new Set<string>();
				for (const document of docs) {
					if (deps.disposed?.()) return { dirty: false };
					const record = await store.get<DocumentRecordV1>(DOCUMENT_TABLE, document);
					if (deps.disposed?.()) return { dirty: false };
					if (record && types.has(record.type)) {
						closing.add(document);
						allClosing.add(document);
					}
				}
				if (closing.size > 0) byScope.set(project, closing);
			}
			if (allClosing.size === 0 || deps.shellPerson() !== person) return { dirty: false };
			// After the last await and before mutating any editor record, re-check dirty state so a concurrent
			// editor-dirty-set during the reads defers the unload instead of losing unsaved work (R14).
			for (const document of allClosing) {
				if (editors.unsaved(document)) return { dirty: true };
			}
			for (const [project, closing] of byScope) {
				const current = editors.peek(project);
				if (!current) continue;
				const after = keepTabs(current, (document) => !closing.has(document));
				if (!after) continue;
				const known = trusted.get(project ?? '');
				for (const group of current.groups)
					for (const tab of group.tabs)
						if (closing.has(tab.document)) {
							editors.setSelection(project, tab.id, null);
							known?.delete(tab.document);
						}
				editors.put(project, after);
				const at: ScopeV1 =
					project === undefined
						? { workspace: scope.workspace.id }
						: { workspace: scope.workspace.id, project };
				if (context && showing(at) && activeTab(current)?.id !== activeTab(after)?.id) {
					scope.note(context.traceId, { mainChanged: 'replace' });
				}
			}
			return { dirty: false };
		},
		sectionGet(boot) {
			return {
				...boot,
				async handler(input, context) {
					const result = await boot.handler(input, context);
					const data = result.data as { section: string | null; active: string | null };
					if (data?.section !== 'documents' || data.active !== null) return result;
					// The documents section's path is the active tab's document, or none with no tab (5.1); only for a
					// call in this page whose actor may enter the active scope, so a server's caller learns no id.
					const active = scope.active();
					if (!marked(context) || !scope.allows(context.actor, active)) {
						return success({ ...data, path: '' });
					}
					await ensure(active.project);
					const tab = activeTab(editors.peek(active.project) as EditorStateV1);
					return success({ ...data, path: tab?.document ?? '' });
				},
			} as AnyZodCommandDefinition;
		},
	};
}
