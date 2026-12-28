/**
 * @fileoverview The `editor` chunk (documents specification, 5 and 6; D80): the editor area in main when the
 * documents section shows, loaded by the URL's chunk on the first document opened, restored or routed to,
 * as the `sections` chunk is, so first paint holds none of it. `syncEditor` follows the state; the area
 * then hears the kernel itself. It renders `editor-get` of the active scope, each group a
 * `loam-editor-group` and each active tab a `loam-editor-frame`, parking up to ten native editors a group.
 * It turns every person's action into a command, and owns saving: `autosave_ms`, Mod+S, a dirty tab's
 * close, and `pagehide`. A change of scope drops every editor, after asking each dirty one to save, so
 * nothing of one scope stays under another; switching to an app keeps them, off screen, with their drafts.
 * It imports nothing first paint holds but FAST, so it splits no chunk of first paint (scope and projects
 * specification, 2.4).
 */

import { type FASTElement, Updates } from '@lushly-dev/fast-element';
import type { KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import type { DocumentTypeV1 } from '@lushly-dev/loam-sdk';
import type { AskedClose } from '../elements/events.js';
import type { LoamShell } from '../elements/shell.js';
import {
	hearModals,
	saveAll,
	saveFrame,
	saveOnce,
	settleFocus,
	stageAll,
} from './editor-actions.js';
import { editorAreaDefinition, type LoamEditorArea } from './editor-area.js';
import { editorFrameDefinition, type FrameListener, type LoamEditorFrame } from './editor-frame.js';
import {
	EDITOR_GROUP_EVENT,
	type EditorGroupAction,
	type EditorTabView,
	editorGroupDefinition,
	type LoamEditorGroup,
} from './editor-group.js';
import {
	activeTab,
	askClose,
	connected,
	defineEditorElements,
	type EditorReadV1,
	focusMain,
	type How,
	holdGroup,
	hostOf,
	keyOf,
	type Life,
	lostModals,
	mainWithEditor,
	notSaved,
	openFrame,
	PARKED_PER_GROUP,
	type Place,
	place,
	placeGroup,
	type RecordRead,
	readRecord,
	readTypes,
	releaseGroups,
	type ScopeOf,
	same,
	savesToMove,
	shellWithEditor,
	shows,
	tabIn,
} from './editor-parts.js';
import { sameClose } from './same-close.js';

export { defineEditorElements, type EditorReadV1, PARKED_PER_GROUP } from './editor-parts.js';

const controllers = new WeakMap<LoamShell, EditorController>();

/** Follow the state: show, update or hide the editor area. One at a time per shell, so a later state wins. */
export async function syncEditor(shell: LoamShell): Promise<void> {
	await defineEditorElements();
	let controller = controllers.get(shell);
	if (!controller) {
		controller = new EditorController(shell);
		controllers.set(shell, controller);
		// Where a test, or the console, finds what the area has rendered.
		(shell as LoamShell & { editor?: EditorController }).editor = controller;
	}
	return controller.sync();
}

/** The area's controller, for a test reading what it rendered. */
export function editorOf(shell: LoamShell): EditorController | undefined {
	return controllers.get(shell);
}

export class EditorController implements FrameListener {
	readonly #shell: LoamShell;
	readonly #kernel: LoamKernel;
	readonly #area: LoamEditorArea;
	readonly #groups = new Map<string, LoamEditorGroup>();
	/** Each tab's frame, by tab id, in the scope that is rendered. */
	readonly #frames = new Map<string, LoamEditorFrame>();
	/** The order frames were last shown in, per group, so the oldest parked one is dropped first. */
	readonly #shown = new Map<string, string[]>();
	readonly #records = new Map<string, RecordRead>();
	/** Each frame's autosave timer, by frame, so no frame of one scope stops another's of the same tab id. */
	readonly #timers = new Map<LoamEditorFrame, ReturnType<typeof setTimeout>>();
	/** A leave's save under way, which a move of the tab that takes its frame back waits for (#3074). */
	readonly #leaveSaves = new WeakMap<LoamEditorFrame, Promise<boolean>>();
	/**
	 * Tabs a person is closing, as `<visit> <tab>`, whose frames a render between the save and the close must
	 * not make again.
	 */
	readonly #closing = new Set<string>();
	/** Tabs whose person's close is saving or asking, as `<scope> <tab>`: their marks hold meanwhile. */
	readonly #asking = new Set<string>();
	/**
	 * By `<scope> <tab> <document>`, the tabs a leave may still owe a mark to, a closed one's among them, which no read
	 * lists. Its document too: in `provider` mode a tab id names another tab, or another document, in the records of
	 * the person signed in after the one who left it (#3087). Last, the count of changes of person when its leave began.
	 */
	readonly #owed = new Map<string, [ScopeOf, string, string, number]>();
	/** Each change of person the page has heard, a sign-in or a sign-out among them, counted. */
	#persons = 0;
	/**
	 * In `provider` mode, the person signed in as last read, whose frames the area shows (4.5; #3157), and the read,
	 * which `#sync` waits for; `#reading` while the one after a change of person runs, when no save starts.
	 */
	#person: string | null | undefined;
	#personRead: Promise<void> | undefined;
	#reading = false;
	/** The count of changes of person the sync under way began after: a render of an earlier one is dropped (#3157). */
	#syncedFor = -1;
	/** The count of changes of person `#state` was read after: a reopen reads no other person's tabs (#3157). */
	#stateFor = -1;
	/** The unsaved frames of people not signed in, off the page and unsaved, each until its person is back (#3157). */
	readonly #away = new Set<LoamEditorFrame>();
	/** The parked frames whose leave was under way at a change of person: parked again when their person is back. */
	readonly #parkedAway = new Set<LoamEditorFrame>();
	/** The leaves of a person not signed in, each waiting for them to sign in again in this page (#3157). */
	readonly #returns: Array<[string | null | undefined, () => void]> = [];
	/** The frames whose drafts are kept while the area is away, and the leaves waiting for it to show again. */
	readonly #kept = new Set<LoamEditorFrame>();
	readonly #waiting: Array<() => void> = [];
	/** The scopes the last pass could not reach, its read or a clear refused, which wait for a later sync. */
	readonly #stalled = new Set<string>();
	/** The pass of `#marks` queued and not yet begun, which any later change shares. */
	#marking: Promise<void> | undefined;
	readonly #modals = new Map<string, (result: string, asked?: AskedClose) => void>();
	#queue: Promise<void> = Promise.resolve();
	#scopeKey: string | null = null;
	/** The scope rendered, and its visit: each change of scope is a new one, so a return is not the same visit. */
	#at: ScopeOf | undefined;
	#visit = 0;
	#state: EditorReadV1 | null = null;
	#types = new Map<string, DocumentTypeV1>();
	/** The tab to focus once the strip renders, and whether focus then goes into its editor. */
	#focus: { tab: string; editor: boolean } | null = null;
	/** By tab, the parked frames still saving, which a tab shown again meanwhile takes back with their drafts. */
	readonly #parking = new Map<string, LoamEditorFrame>();
	/** Each frame's life, which only `#move` changes the place of. */
	readonly #lives = new WeakMap<LoamEditorFrame, Life>();
	/** The frames with a leave under way, one each at a time. */
	readonly #leaving = new Set<LoamEditorFrame>();
	/** By document, the frames waiting for their document's new tab, after their saves rejected (5.5). */
	readonly #adopt = new Map<string, LoamEditorFrame>();
	/** The groups kept, hidden, while a view editor in them still saves (5.6). */
	readonly #holding = new Set<LoamEditorGroup>();
	/** Documents staged by `pagehide` on this page (`doc -> person`), cleared once a live save or discard settles (#3399). */
	readonly #staged = new Map<string, string | undefined>();
	/** The tab the person's own move names, until the render that moves it. */
	#moved = false;
	/** A render once the app surfaces have registered `ICONS_V1`, when one ran before them. */
	#icons: Promise<void> | undefined;

	constructor(shell: LoamShell) {
		this.#shell = shell;
		this.#kernel = shell.kernel as LoamKernel;
		this.#area = shell.ownerDocument.createElement(editorAreaDefinition.name) as LoamEditorArea;
		const view = shell.ownerDocument.defaultView ?? window;
		this.#kernel.subscribe((event) => this.#onEvent(event));
		// Never another person's draft, which waits for them (4.5; #3157).
		view.addEventListener('pagehide', () => {
			// Nor while who is signed in is being read again: the person last read may not be the one now.
			if (this.#reading) return;
			const frames = [...this.#frames.values(), ...this.#kept].filter((frame) =>
				this.#theirs(frame)
			);
			const person = this.#shell.identity ? (this.#person ?? undefined) : undefined;
			for (const doc of stageAll(frames, this.#kernel.pagehideSaves, person)) {
				this.#staged.set(doc, person);
			}
			saveAll(frames, (frame) => this.#clearStaged(frame.documentId, frame));
		});
		view.addEventListener('pageshow', () => {
			if (this.#staged.size === 0) return;
			for (const [doc, person] of [...this.#staged]) {
				this.#staged.delete(doc);
				void this.#kernel.pagehideSaves?.clear([doc], person);
			}
		});
		shell.addEventListener(
			EDITOR_GROUP_EVENT,
			(event) =>
				void this.#onAction((event as CustomEvent<EditorGroupAction & { group: string }>).detail)
		);
		hearModals(shell, this.#modals, (asked, result) => {
			// A person's `editor-close` from the palette: its prompt's Save or Discard closes the tab here (7.3), only
			// where its scope and document are the ones shown, since a tab id repeats per project (second round, 2).
			if (result !== 'save' && result !== 'discard') return;
			if (
				!sameClose(asked, {
					tab: asked.tab,
					scope: this.#at,
					document: tabIn(this.#state, asked.tab)?.document,
				})
			) {
				void this.#kernel.call('toast-show', {
					message: 'That close was asked for a tab that is not shown here, so nothing was closed',
					tone: 'warning',
				});
				return;
			}
			void this.close(asked.tab, result);
		});
		// Save's chord, Mod+S or the person's own (phase 4 specification, 8.3), as the shell resolves each key once: the
		// editor on the key's path, else the active group's, while the area shows (5.5); the browser's when none is.
		shell.answerSave((path, repeat) => {
			const frame = shows(this.#area) ? saveFrame(path, this.#state, this.#frames) : undefined;
			if (frame && !repeat) this.saveAsked(frame);
			return frame !== undefined;
		});
	}

	/** One read at a time, so a later answer never renders under an earlier one. */
	sync(): Promise<void> {
		this.#queue = this.#queue.then(() => this.#sync()).catch(reportError);
		return this.#queue;
	}

	/**
	 * What a test reads, and its check of the frames' invariants, in this order: the visit rendered, `#frames`,
	 * `#parking`, the leaving frames, each frame's life, the tabs the person is closing, the state rendered, and
	 * the tabs whose close is saving or asking, the tabs a leave may still owe a mark, and the scopes out of reach.
	 */
	get lifecycle() {
		return [
			this.#visit,
			this.#frames,
			this.#parking,
			this.#leaving,
			this.#lives,
			this.#closing,
			this.#state,
			this.#asking,
			this.#owed,
			this.#stalled,
			this.#kept,
			this.#away,
			this.#person,
		] as const;
	}

	get idle(): Promise<void> {
		return this.#queue;
	}

	#main(): (HTMLElement & FASTElement) | null {
		return this.#shell.shadowRoot?.querySelector<HTMLElement & FASTElement>('loam-main') ?? null;
	}

	async #sync(): Promise<void> {
		const main = this.#main();
		if (!main) return;
		// In `provider` mode, who is signed in: nothing renders for a person until the last one's frames are gone.
		if (this.#shell.identity) {
			await (this.#personRead ?? this.#readPerson());
			this.#syncedFor = this.#persons;
		}
		const state = await this.#shell.readState();
		const key = `${state.workspace.id} ${state.scope.project ?? ''}`;
		if (this.#scopeKey !== null && key !== this.#scopeKey) await this.#dropAll();
		this.#scopeKey = key;
		this.#at = state.scope.project
			? { workspace: state.workspace.id, project: state.scope.project }
			: { workspace: state.workspace.id };
		const showing = state.section === 'documents' && state.active === null;
		if (!showing) {
			// No render while an app shows, yet a tab another's call closes leaves now, its editor saving at once,
			// and the marks still follow the editors.
			const read = await this.#kernel.call<EditorReadV1>('editor-get');
			if (this.#stale()) return;
			if (read.success && read.data) {
				this.#state = read.data;
				this.#stateFor = this.#syncedFor;
				this.#prune(read.data.groups.flatMap((group) => group.tabs));
			}
			void this.#reconcile();
			// Hidden, never removed: a view editor's frame would end with it (5.6).
			if (shows(this.#area)) {
				const hadFocus =
					this.#area.matches(':focus-within') ||
					[...this.#groups.values()].some((group) => group.shadowRoot?.activeElement);
				this.#area.hidden = true;
				if (main.dataset.section === 'documents') delete main.dataset.section;
				if (hadFocus) focusMain(this.#shell, main);
			}
			return;
		}
		if (!main.dataset.editorReady) {
			main.dataset.editorReady = '';
			main.$fastController.addStyles(mainWithEditor);
			this.#shell.$fastController.addStyles(shellWithEditor);
		}
		main.dataset.section = 'documents';
		this.#area.hidden = false;
		if (!this.#area.isConnected) main.append(this.#area);
		const read = await this.#kernel.call<EditorReadV1>('editor-get');
		if (!read.success || !read.data || this.#stale()) return;
		this.#state = read.data;
		this.#stateFor = this.#syncedFor;
		await this.#render(read.data);
		// The first frame held main busy for a persisted documents section (6): it shows what it shows now.
		this.#shell.releaseMain();
	}

	async #render(state: EditorReadV1): Promise<void> {
		const tabs = state.groups.flatMap((group) => group.tabs);
		if (this.#types.size === 0 || tabs.some((tab) => !this.#frames.has(tab.id))) {
			this.#types = await readTypes(this.#kernel);
		}
		const records = new Map(
			await Promise.all(
				tabs.map(
					async (tab) =>
						[tab.document, await readRecord(this.#kernel, this.#records, tab.document)] as const
				)
			)
		);
		// Read for a person since gone: the sync the change of person queued renders the next one's (#3157).
		if (this.#stale()) return;
		const titleOf = (document: string) => {
			const held = records.get(document);
			return held && 'title' in held ? held.title : 'Unavailable document';
		};
		// Blank until the app surfaces register `ICONS_V1`, then drawn again, as the rail's entries are (2.4).
		const icons = this.#shell.apps !== null;
		if (!icons) this.#icons ??= hostOf(this.#shell).then(() => this.sync());
		const iconOf = (document: string) => {
			const held = records.get(document);
			return icons
				? (held && 'type' in held && this.#types.get(held.type)?.icon) || 'system/document'
				: '';
		};
		const compact = this.#shell.dataset.layoutClass === 'compact';
		// The tab focus is on, in its strip, menu popover or editor, so focus stays with it if a change takes it (5.8).
		const had = [...this.#groups.values()].find(
			(group) => group.matches(':focus-within') || group.shadowRoot?.activeElement
		);
		const was =
			(had?.shadowRoot?.activeElement as HTMLElement | null)?.dataset.tab ?? had?.activeTab?.id;
		this.#area.empty = tabs.length === 0;
		// Groups in order, as columns; a group the state no longer has goes with its frames, once a frame of a
		// tab moved out of it has left it, so a view's moves with it where the browser can (5.6).
		const kept = new Set(state.groups.map((group) => group.id));
		const gone: LoamEditorGroup[] = [];
		for (const [id, element] of this.#groups) {
			if (kept.has(id)) continue;
			gone.push(element);
			this.#groups.delete(id);
			this.#shown.delete(id);
		}
		this.#prune(tabs);
		state.groups.forEach((group, index) => {
			let element = this.#groups.get(group.id);
			if (!element) {
				element = this.#shell.ownerDocument.createElement(
					editorGroupDefinition.name
				) as LoamEditorGroup;
				element.group = group.id;
				element.mac = this.#shell.mac;
				element.kernel = this.#kernel;
				this.#groups.set(group.id, element);
			}
			element.label = state.groups.length > 1 ? `Documents, group ${index + 1}` : 'Documents';
			element.compact = compact;
			// The compact class shows only the active group (5.2).
			element.hidden = compact && group.id !== state.activeGroup;
			element.tabs = group.tabs.map(
				(tab): EditorTabView => ({
					...tab,
					title: titleOf(tab.document),
					icon: iconOf(tab.document),
					active: tab.id === group.active,
				})
			);
			placeGroup(
				this.#area,
				element,
				index,
				(child) =>
					gone.includes(child as LoamEditorGroup) || this.#holding.has(child as LoamEditorGroup),
				(moved) => this.#restarted(moved)
			);
			for (const tab of group.tabs) {
				const frame = this.#frames.get(tab.id);
				if (frame && !this.#stays(frame, element)) place(frame, element);
			}
			const active = group.tabs.find((tab) => tab.id === group.active);
			for (const tab of group.tabs) {
				const frame = this.#frames.get(tab.id);
				const life = frame && (this.#lives.get(frame) as Life);
				frame?.show(tab.id === active?.id && !life?.moving && !life?.refused);
				// A view's editor is torn down with its tab hidden, its save first, never parked; one whose save
				// rejected stays, hidden with its draft, until an edit or its tab shown again (5.6).
				if (
					frame?.kind === 'view' &&
					tab.id !== active?.id &&
					life?.kept !== life?.edits &&
					!life?.moving
				) {
					this.#stopTimer(frame);
					this.#retire(frame, 'parked');
				}
			}
			const ids = new Set(group.tabs.map((tab) => tab.id));
			if (active && !this.#closing.has(`${this.#visit} ${active.id}`)) {
				this.#showFrame(element, group.id, active, records.get(active.document), ids);
			}
		});
		this.#moved = false;
		for (const [at, { id }] of state.groups.entries())
			this.#groups.get(id)?.toggleAttribute('data-lead', at === 0);
		for (const element of gone) holdGroup(element, this.#holding);
		releaseGroups(this.#holding);
		void this.#reconcile();
		// The drafts kept while the area was away come back now.
		for (const go of this.#waiting.splice(0)) go();
		const activeGroup = state.groups.find((group) => group.id === state.activeGroup);
		const activeTab = activeGroup?.tabs.find((tab) => tab.id === activeGroup.active);
		this.#area.heading = activeTab ? titleOf(activeTab.document) : '';
		await Updates.next();
		const focus = this.#focus;
		this.#focus = null;
		settleFocus(
			this.#shell,
			focus,
			focus && this.#frames.get(focus.tab),
			[...this.#groups.values()],
			had,
			was,
			this.#main()
		);
	}

	/** Each frame whose tab another's call closed leaves, whether the area or an app shows. */
	#prune(tabs: EditorReadV1['groups'][number]['tabs']): void {
		const live = new Set(tabs.map((tab) => tab.id));
		for (const [tab, frame] of this.#frames) {
			if (live.has(tab)) continue;
			this.#stopTimer(frame);
			// Closed by a call not the person's own close: an editor still unsaved saves first, and its save
			// clears the mark the kernel keeps for it, which holds a trash or a move until then (5.5).
			this.#retire(frame, 'closed');
		}
		// A parked one whose tab closed leaves the map; its leave, finding the tab gone, ends as a close's.
		for (const [tab, frame] of this.#parking) {
			if (live.has(tab)) continue;
			(this.#lives.get(frame) as Life).queued = undefined;
			this.#move(frame, 'leaving');
		}
	}

	/** Once the documents area shows, or at once when it does; a change of scope ends the wait too. */
	#whenShown(): Promise<void> {
		return shows(this.#area) ? Promise.resolve() : new Promise((go) => this.#waiting.push(go));
	}

	/**
	 * `wantsMark`, the one rule for a tab's mark (5.4, Status deviation 16): `tab` of `scope` holds unsaved work
	 * when its editor, shown or parked, says so; when a leave of that tab, document and scope, of any visit,
	 * still holds its draft; or while the person's own close of it saves or asks.
	 */
	#wants(scope: ScopeOf, tab: string, document?: string): boolean {
		const frame = same(scope, this.#at)
			? (this.#frames.get(tab) ?? this.#parking.get(tab))
			: undefined;
		return (
			// Its own document's editor only: a tab id of another scope may name another document.
			(!!frame?.dirty && (document ?? frame.document) === frame.document) ||
			this.#asking.has(`${keyOf(scope)} ${tab}`) ||
			[...this.#leaving].some(
				(each) =>
					this.#theirs(each) &&
					each.tab === tab &&
					(document ?? each.document) === each.document &&
					same(each.record?.scope, scope) &&
					!!this.#lives.get(each)?.draft
			)
		);
	}

	/**
	 * Bring the kernel's marks to `#wants`, one pass at a time in the queue, so a burst of changes sends each
	 * tab's last value once. Nothing in the queue awaits it: it would wait on itself.
	 */
	#reconcile(): Promise<void> {
		// A tab the last read left unmarked that `#wants` marks is marked at once, before any read: a set never
		// loses work, and an agent's trash then meets it. The queue waits for it, so `idle` does.
		for (const tab of this.#state?.groups.flatMap((group) => group.tabs) ?? []) {
			if (tab.dirty || !this.#wants(this.#at as ScopeOf, tab.id, tab.document)) continue;
			tab.dirty = true;
			const sent = this.#kernel.call(
				'editor-dirty-set',
				{ tab: tab.id, dirty: true },
				{ scope: this.#at }
			);
			this.#queue = Promise.all([this.#queue, sent]).then(() => undefined, reportError);
		}
		this.#marking ??= this.#queue = this.#queue
			.then(() => {
				this.#marking = undefined;
				return this.#marks();
			})
			.catch(reportError);
		return this.#marking;
	}

	/**
	 * The one place the chrome sets or clears a mark, always in the tab's own scope: every tab of the scope
	 * rendered, and each tab a leave may still owe, in its scope. Every mark is set before any goes, so a trash
	 * or a move meets one throughout, and a clear is asked again just before it is sent.
	 */
	async #marks(): Promise<void> {
		const at = this.#at;
		if (!at) return;
		const scopes = new Map([[keyOf(at), at]]);
		for (const [scope] of this.#owed.values()) scopes.set(keyOf(scope), scope);
		const sets: [ScopeOf, string][] = [];
		// Last, whether its success settles what is owed: not a clear of a mark the read showed, of the person signed in,
		// when the leave that owes one of that tab and document began before a change of person (#3087).
		const clears: [ScopeOf, string, string?, boolean?][] = [];
		// By `<scope> <tab>`, the tabs whose mark is known gone: read unmarked, or cleared by this pass.
		const settled = new Set<string>();
		const unreachable = this.#stalled;
		unreachable.clear();
		for (const [key, scope] of scopes) {
			const read = await this.#kernel.call<EditorReadV1>('editor-get', {}, { scope });
			// A scope it cannot read, the person signed out or no longer a member, keeps what it owes for a later
			// pass, which any sync runs, a sign-in or a return among them; this pass asks for none.
			if (!read.success) {
				unreachable.add(key);
				continue;
			}
			const tabs = read.data?.groups.flatMap((group) => group.tabs) ?? [];
			for (const tab of tabs) {
				const owed = `${key} ${tab.id} ${tab.document}`;
				const since = this.#owed.get(owed)?.[3];
				if (key !== keyOf(at) && since === undefined) continue;
				// An owed clear from before a change of person is sent even to a tab read unmarked: in `provider` mode the
				// read may be another person's tab of the same id and document, and the mark is held for the one who left
				// it (#3087).
				// In local mode a save can finish after sign-out but before the leave starts.
				// Even a clean read then says nothing about the shared tab's held mark (#5364).
				const across =
					since !== undefined &&
					(since !== this.#persons || (!this.#shell.identity && this.#persons > 0 && !tab.dirty));
				const wants = this.#wants(scope, tab.id, tab.document);
				if (!wants && !tab.dirty && !across) settled.add(owed);
				if (wants && !tab.dirty) sets.push([scope, tab.id]);
				else if (!wants && (tab.dirty || across))
					clears.push([scope, tab.id, tab.document, !(across && tab.dirty)]);
			}
			// A closed tab a leave owed, or one whose id the read gives another document: no read lists its mark, which
			// goes once nothing holds it.
			for (const [own, tab, document] of this.#owed.values())
				if (
					keyOf(own) === key &&
					!tabs.some((each) => each.id === tab && each.document === document)
				)
					clears.push([own, tab, document]);
		}
		const set = async (scope: ScopeOf, tab: string, dirty: boolean, document?: string) => {
			// A clear names its document, so it never clears another document's tab of the same id (#3087).
			const input = dirty || !document ? { tab, dirty } : { tab, dirty, document };
			const done = await this.#kernel.call('editor-dirty-set', input, { scope });
			// What the immediate set trusts, true to what was sent: typing straight after a clear marks at once.
			const shown = done.success && same(scope, this.#at) && tabIn(this.#state, tab);
			if (shown && (document === undefined || shown.document === document)) shown.dirty = dirty;
			return done.success;
		};
		for (const [scope, tab] of sets) await set(scope, tab, true);
		for (const [scope, tab, document, settles = true] of clears) {
			if (this.#wants(scope, tab, document)) continue;
			// Known gone only once the clear succeeded; a refused one leaves its scope for a later pass.
			if (await set(scope, tab, false, document)) {
				if (settles) settled.add(`${keyOf(scope)} ${tab} ${document}`);
			} else unreachable.add(keyOf(scope));
		}
		// An owed tab goes only once its mark is known gone. One nothing holds any more, whose clear this pass did
		// not send, as its leave let go during the pass, has another pass; one of a scope out of reach waits.
		for (const [key, [scope, tab, document]] of this.#owed) {
			if (this.#wants(scope, tab, document)) continue;
			if (settled.has(key)) this.#owed.delete(key);
			else if (!unreachable.has(keyOf(scope))) void this.#reconcile();
		}
	}

	/** The active tab's frame, made and opened once, and the group's oldest parked ones over ten dropped. */
	#showFrame(
		group: LoamEditorGroup,
		groupId: string,
		tab: EditorReadV1['groups'][number]['tabs'][number],
		record: RecordRead | undefined,
		ids: ReadonlySet<string>
	): void {
		let frame = this.#frames.get(tab.id);
		// One parked and still saving, taken back by its own tab; or one whose save rejected after another's
		// close, with its draft, taken by its document's new tab.
		const parking = this.#parking.get(tab.id);
		const adopted = this.#adopt.get(tab.document);
		if (!frame && parking && this.#theirs(parking)) frame = this.#take(parking, tab.id, group);
		// Never a draft the person discarded: the tab its reopen opened draws its own editor, and closes. Never another
		// person's, whose reopen waits for them (#3157).
		else if (!frame && adopted && !this.#discarded(adopted) && this.#theirs(adopted)) {
			this.#adopt.delete(tab.document);
			frame = this.#take(adopted, tab.id, group, true);
		}
		if (!frame) {
			frame = this.#shell.ownerDocument.createElement(
				editorFrameDefinition.name
			) as LoamEditorFrame;
			frame.tab = tab.id;
			frame.dataset.tab = tab.id;
			frame.document = tab.document;
			frame.listener = this;
			// A newly created frame has no unsaved edits of its own (`dirty` starts false); any in-flight leave
			// or close prompt still holds `tab.dirty` through `#wants` without poisoning the new frame (#3541).
			this.#lives.set(frame, {
				visit: this.#visit,
				place: 'leaving',
				edits: 0,
				...(this.#shell.identity ? { person: this.#person } : {}),
			});
			group.append(frame);
			this.#move(frame, 'shown');
			void openFrame(
				frame,
				record,
				this.#types,
				this.#kernel,
				() => hostOf(this.#shell),
				() => (this.#shell.appearance.resolved.endsWith('dark') ? 'dark' : 'light')
			);
		}
		if (record && 'title' in record) frame.title = record.title;
		const life = this.#lives.get(frame) as Life;
		frame.show(!life.moving && !life.refused); // Not a view held in another group (`#stays`).
		life.kept = undefined;
		// This group's tabs only: a tab moved away is the other group's to park. A connected app's page is never dropped for
		// others, since what was typed in it is lost with it, so it does not count (D270).
		const order = [
			...(this.#shown.get(groupId) ?? []).filter((id) => id !== tab.id),
			tab.id,
		].filter((id) => this.#frames.has(id) && ids.has(id) && !connected(this.#frames.get(id)));
		while (order.length > PARKED_PER_GROUP) {
			const oldest = order.shift() as string;
			const parked = this.#frames.get(oldest);
			if (parked) {
				this.#stopTimer(parked);
				this.#retire(parked, 'parked');
			}
		}
		this.#shown.set(groupId, order);
	}

	// ─── What the kernel says ──────────────────────────────────────────────────────

	#onEvent(event: KernelEvent): void {
		// A change of person, as the shell counts one (phase 3 specification, 4.4).
		const personChanged =
			event.actorChanged ||
			(event.success && (event.command === 'auth-sign-in' || event.command === 'auth-sign-out'));
		if (personChanged) {
			this.#persons++;
			if (this.#shell.identity) void this.#readPerson();
		}
		// The person's own move, from the tab's menu or an undo, may save a view editor before it (`editor-move.ts`).
		if (event.command === 'editor-move' && event.success) {
			this.#moved = event.interface === 'palette';
		}
		// Another call changed a document: every open editor of it re-reads, its own calls included (5.7).
		if (event.document !== undefined && event.success) {
			for (const frame of this.#frames.values()) {
				if (frame.document !== event.document) continue;
				frame.changed({
					document: event.document,
					command: event.command,
					...(event.seq !== undefined ? { seq: event.seq } : {}),
				});
			}
		}
		// A change of person also closes the shell’s prompts when the scope stays the same (#5471).
		if (
			this.#modals.size &&
			(personChanged || event.scopeChanged || event.command === 'overlay-dismiss')
		)
			void lostModals(this.#kernel, this.#modals);
		if (!event.scopeChanged && !event.experiments && !(event.success && event.mutation)) return;
		// A record's title, status or scope may have changed: each is read again.
		if (event.command.startsWith('document-')) this.#records.clear();
		if (event.experiments) this.#types = new Map();
		if (
			/^(editor-|document-|auth-|session-settle$)/.test(event.command) ||
			event.scopeChanged ||
			event.mainChanged ||
			event.experiments
		) {
			void this.sync();
		}
	}

	// ─── A person's actions ────────────────────────────────────────────────────────

	async #onAction(action: EditorGroupAction & { group: string }): Promise<void> {
		const kernel = this.#kernel;
		const { action: act, tab, view } = action;
		if (act === 'activate') {
			this.#focus = { tab, editor: action.focus === true };
			if (activeTab(this.#state) === tab) await this.sync();
			else await kernel.call('editor-activate', { tab });
		} else if (act === 'close') await this.close(tab);
		else if (act === 'close-others') {
			const group = this.#state?.groups.find((each) => each.id === action.group);
			const visit = this.#visit;
			// Not past a change of scope, whose tabs are another scope's.
			for (const other of group?.tabs ?? [])
				if (
					visit !== this.#visit ||
					(other.id !== tab && !other.pinned && !(await this.close(other.id)))
				)
					return;
		} else if (act === 'beside') {
			await kernel.call('document-open', { document: view?.document, group: 'beside' });
		} else if (act === 'copy') {
			await this.#shell.copyForAgent({ document: view?.document });
		} else if (act === 'move') {
			this.#shell.$emit('loam-move-document', { document: view?.document });
		} else if (act === 'menu-entry' && view && action.entry) {
			const { runTabMenuEntry } = await import('./tab-menu.js');
			await runTabMenuEntry(kernel, view.document, action.entry);
		} else {
			// Focus stays on the tab, and follows it into its new group, from wherever the menu was opened.
			this.#keepFocus(action.group, tab);
			if (act === 'new-group') {
				// From the editor too, as its tab's menu by the pointer leaves it there.
				const held = this.#focus || this.#frames.get(tab)?.matches(':focus-within');
				const { data } = await kernel.call<{ tab: string }>('editor-move', { tab, group: 'new' });
				// A tab of the same document there is the one that stays (5.2; #5558).
				if (held && data && data.tab !== tab) {
					this.#focus = { tab: data.tab, editor: false };
					await this.sync();
				}
			} else await kernel.call('editor-pin', { tab, pinned: act === 'pin' });
		}
	}

	/** When focus is on the tab, it stays on it once the strip renders, in whichever group then holds it. */
	#keepFocus(group: string, tab: string): void {
		const active = this.#groups.get(group)?.shadowRoot?.activeElement as HTMLElement | null;
		if (active?.dataset.tab === tab) this.#focus = { tab, editor: false };
	}

	/**
	 * Close a tab as a person asks (5.5): a dirty one saves first when its type autosaves; otherwise, or when the save
	 * rejects, the kernel's close prompt asks (phase 4 specification, 7.3): Save runs the editor's `save()`, Discard
	 * closes without it, Cancel keeps the tab. What they type while a save runs is saved too, by up to three saves in all;
	 * a draft still newer keeps its tab (#5557). Focus the closed tab held goes to the tab that becomes active, or main.
	 * False when the person kept editing, or a save failed or was outrun.
	 */
	async close(tab: string, answered?: 'save' | 'discard'): Promise<boolean> {
		const visit = this.#visit;
		const id = `${visit} ${tab}`;
		this.#closing.add(id);
		try {
			return await this.#close(tab, visit, this.#at, answered);
		} finally {
			this.#closing.delete(id);
		}
	}

	/** The tab of `at`, the scope rendered when the person asked, whatever scope is active by its end. */
	async #close(
		tab: string,
		visit: number,
		at: ScopeOf | undefined,
		answered?: 'save' | 'discard'
	): Promise<boolean> {
		// Its editor, shown or parked while it saves: the person's Discard is the one way its draft goes.
		const frame = this.#frames.get(tab) ?? this.#parking.get(tab);
		const life = frame && (this.#lives.get(frame) as Life);
		// A close a change of person overtakes ends: it never saves one person's draft or closes another's tab (#3157).
		const persons = this.#persons;
		const overtaken = () =>
			!!this.#shell.identity &&
			(this.#reading || persons !== this.#persons || (!!frame && !this.#theirs(frame)));
		const { ownerDocument: doc } = this.#shell;
		const onPage = () => doc.activeElement === doc.body;
		const began = onPage();
		// Saves until nothing was typed during one, or false once this close has asked for three; a rejected one throws.
		// A newer draft whose leave began meanwhile is that leave's to save, and its tab's mark the leave's to clear.
		let left = 3;
		const settle = async (frame: LoamEditorFrame) => {
			while (left && !overtaken()) {
				left--;
				const edits = life?.edits;
				await frame.save();
				this.#clearStaged(frame.documentId, frame);
				if (life?.edits === edits) return true;
				if (!this.#live(frame)) break;
			}
			return false;
		};
		if (frame?.dirty === true || tabIn(this.#state, tab)?.dirty === true) {
			const asking = `${keyOf(at)} ${tab}`;
			this.#asking.add(asking);
			try {
				let saved = false;
				if (overtaken()) return false;
				if (answered === undefined && frame?.autosaveMs !== undefined) {
					try {
						if (!(await settle(frame))) return false;
						saved = true;
					} catch {
						saved = false;
					}
				}
				if (!saved) {
					// The Discard is of the draft as the prompt found it, wherever it is by then; typed into after, kept.
					const edits = life?.edits;
					const answer =
						answered ??
						(await askClose(this.#kernel, this.#modals, tab, at && { scope: at }, {
							tab,
							scope: at,
							document: tabIn(this.#state, tab)?.document,
						}));
					if (answer === 'cancel' || overtaken()) return false;
					if (answer === 'save') {
						if (!frame) return false;
						// The person's Save always runs, even after two outrun saves and a rejected one.
						left ||= 1;
						try {
							if (!(await settle(frame))) return false;
						} catch (cause) {
							await this.#notSaved(frame, cause);
							return false;
						}
					} else if (answer === 'discard' && life) {
						life.discard = edits;
						this.#clearStaged(frame?.documentId);
					}
				}
			} finally {
				this.#asking.delete(asking);
				void this.#reconcile();
			}
		}
		if (overtaken()) return false;
		// Whether the tab or its editor holds focus: closing another tab leaves the caret where it is (5.8; #5557).
		const held =
			frame?.matches(':focus-within') || this.#groupOf(tab)?.tabButton(tab)?.matches(':focus');
		// Its own editor goes; so does one a reopen gave the discarded draft to, with the tab it opened for it.
		const mine = !!frame && (this.#frames.get(tab) ?? this.#parking.get(tab)) === frame;
		if (frame && (mine || (this.#live(frame) && this.#discarded(frame)))) {
			const other = frame.tab;
			this.#stopTimer(frame);
			await this.#move(frame, 'disposed');
			if (!mine && other === life?.opened) {
				await this.#kernel.call('editor-close', { tab: other, discard: true }, { scope: at });
			}
		}
		const closed = await this.#kernel.call<{ previous: { group: string } }>(
			'editor-close',
			{ tab, discard: true },
			{ scope: at }
		);
		if (!closed.success || visit !== this.#visit) return closed.success;
		// Focus goes to the next tab of the same group, which APG's tabs keep it in, or the active group's when
		// that one went with its last tab, or main (5.8).
		await this.idle;
		const state = this.#state;
		const own = state?.groups.find((each) => each.id === closed.data?.previous.group);
		const group = own ?? state?.groups.find((each) => each.id === state.activeGroup);
		if (held || (!began && onPage())) {
			const next = group?.active ? this.#groups.get(group.id)?.tabButton(group.active) : null;
			const main = this.#main();
			if (next) next.focus();
			else if (main) focusMain(this.#shell, main);
		}
		return true;
	}

	// ─── Saving (5.5) ──────────────────────────────────────────────────────────────

	dirty(frame: LoamEditorFrame, dirty: boolean): void {
		if (!this.#live(frame)) return;
		if (dirty) (this.#lives.get(frame) as Life).edits++;
		// Every edit restarts the timer; the kernel hears a change only.
		this.#stopTimer(frame);
		if (dirty && frame.autosaveMs !== undefined) {
			this.#timers.set(
				frame,
				setTimeout(() => {
					if (this.#live(frame)) void this.#save(frame);
				}, frame.autosaveMs)
			);
		}
		if (frame.dirty === dirty) return;
		frame.dirty = dirty;
		void this.#reconcile();
	}

	selection(frame: LoamEditorFrame, selection: unknown): void {
		if (!this.#live(frame)) return;
		void this.#kernel.call('editor-selection-set', { tab: frame.tab, selection });
	}

	/**
	 * Whether `frame` is held by its tab or parked while it saves, in the scope rendered, which only those maps
	 * hold: tab ids repeat across scopes, and a leaving frame is no tab's.
	 */
	#live(frame: LoamEditorFrame): boolean {
		const place = this.#lives.get(frame)?.place;
		return place === 'shown' || place === 'parked';
	}

	/**
	 * The one way a frame changes place: out of both maps, then into the one its place names, or disposed, once.
	 * So a frame is in one map or none, and only frames of the scope rendered are in either.
	 */
	#move(frame: LoamEditorFrame, to: Place): Promise<void> | undefined {
		const life = this.#lives.get(frame) as Life;
		if (life.place === 'disposed') return;
		const map = to === 'shown' ? this.#frames : to === 'parked' ? this.#parking : undefined;
		// A slot another frame holds is never taken over: that would lose the other one, so it is refused.
		if ((map?.get(frame.tab) ?? frame) !== frame) throw new Error(`Tab ${frame.tab} is held`);
		if (this.#frames.get(frame.tab) === frame) this.#frames.delete(frame.tab);
		if (this.#parking.get(frame.tab) === frame) this.#parking.delete(frame.tab);
		life.place = to;
		map?.set(frame.tab, frame);
		void this.#reconcile();
		return to === 'disposed' ? frame.dispose().then(() => releaseGroups(this.#holding)) : undefined;
	}

	/** Whether the person discarded `frame`'s draft, with no edit since. */
	#discarded(frame: LoamEditorFrame): boolean {
		const life = this.#lives.get(frame);
		return !!life && life.discard === life.edits;
	}

	/** Whether `frame` was made in this visit of the scope rendered: never after a change of scope, even back. */
	#here(frame: LoamEditorFrame): boolean {
		return this.#lives.get(frame)?.visit === this.#visit;
	}

	/** Whether `frame` is the signed-in person's: always in `local` mode, where the page's editors are everyone's. */
	#theirs(frame: LoamEditorFrame): boolean {
		const life = this.#lives.get(frame);
		return !this.#shell.identity || !life || life.person === this.#person;
	}

	/** Once `frame`'s person is known to be signed in, at once when they are (#3157). */
	#back(frame: LoamEditorFrame): Promise<void> {
		if (!this.#shell.identity || (!this.#reading && this.#theirs(frame))) return Promise.resolve();
		const person = this.#lives.get(frame)?.person;
		return new Promise((go) => this.#returns.push([person, go]));
	}

	/** In `provider` mode, whether `frame` is not its signed-in person's, or the tabs read are not theirs (#3157). */
	#elsewhere(frame: LoamEditorFrame): boolean {
		return (
			!!this.#shell.identity &&
			(this.#reading || !this.#theirs(frame) || this.#stateFor !== this.#persons)
		);
	}

	/** In `provider` mode, whether this sync's reads may be of a person since gone (#3157). */
	#stale(): boolean {
		return !!this.#shell.identity && (this.#reading || this.#persons !== this.#syncedFor);
	}

	/**
	 * Who is signed in, read again after a change of person (4.4). The last person's frames, shown or parked, then
	 * go off the page with no save: a clean one goes, an unsaved one is set aside, its draft and its mark held for its
	 * person. A person back finds theirs parked again in the visit they were made in, for their tabs to take back as
	 * any parked frame is, saving as them; one of a scope since left leaves as a change of scope's does (4.5; #3157).
	 */
	#readPerson(): Promise<void> {
		this.#reading = true;
		const read: Promise<void> = this.#kernel
			.call<{ status: string; user?: { id?: string } }>('auth-session-get')
			// A read that throws is no one signed in: every save waits for its own person, never for the read.
			.catch(() => undefined)
			.then((result) => {
				if (this.#personRead !== read) return;
				const session = result?.success ? result.data : undefined;
				this.#person = session?.status === 'authenticated' ? (session.user?.id ?? null) : null;
				this.#reading = false;
				for (const frame of [...this.#frames.values(), ...this.#parking.values()]) {
					if (this.#theirs(frame)) continue;
					this.#stopTimer(frame);
					frame.show(false);
					// A parked one's leave goes on, and saves once its person is back; a clean one with none goes.
					if (this.#leaving.has(frame)) {
						// Its leave goes on, and ends set aside for its person, never parked again here (#3157).
						const life = this.#lives.get(frame) as Life;
						life.queued = undefined;
						if (life.place === 'parked') this.#parkedAway.add(frame);
						void this.#move(frame, 'leaving');
					} else if (frame.dirty) {
						void this.#move(frame, 'leaving');
						this.#away.add(frame);
					} else void this.#move(frame, 'disposed');
				}
				// A reopen waiting for its tab is its own person's to finish, once they are back.
				for (const [document, frame] of this.#adopt)
					if (!this.#theirs(frame)) this.#adopt.delete(document);
				// A parked one whose leave is still under way goes back into its tab's slot, which takes it back with its
				// draft, so a save rejected on its return keeps it there as any parked editor's does.
				for (const frame of [...this.#parkedAway]) {
					if (!this.#theirs(frame)) continue;
					this.#parkedAway.delete(frame);
					// One its leave's end set aside comes back with the rest of `#away`, below.
					if (this.#away.has(frame)) continue;
					const free = !this.#frames.has(frame.tab) && !this.#parking.has(frame.tab);
					const place = this.#lives.get(frame)?.place;
					if (this.#leaving.has(frame) && place === 'leaving' && this.#here(frame) && free)
						void this.#move(frame, 'parked');
				}
				for (const frame of [...this.#away]) {
					if (!this.#theirs(frame)) continue;
					this.#away.delete(frame);
					const free = !this.#frames.has(frame.tab) && !this.#parking.has(frame.tab);
					this.#retire(frame, this.#here(frame) && free ? 'parked' : 'left');
				}
				// In the order they began to wait.
				const back = this.#returns.filter(([person]) => person === this.#person);
				this.#returns.splice(
					0,
					this.#returns.length,
					...this.#returns.filter(([person]) => person !== this.#person)
				);
				for (const [, go] of back) go();
			});
		this.#personRead = read;
		return read;
	}

	/**
	 * A frame leaving (5.5, 5.6): parked, it waits in `#parking`, where its tab can take it back; else it leaves
	 * both maps. One leave at a time: asked again while one runs, it runs once that settles, unless its tab has
	 * taken the frame back; then the frame goes. A frame of another scope than the one rendered only leaves, as
	 * `left`, and goes: it never returns to a map, reopens or reports a mark here (5.1, 7.6).
	 */
	#retire(frame: LoamEditorFrame, how: How = 'left'): void {
		const life = this.#lives.get(frame) as Life;
		if (life.place === 'disposed') return;
		const kind = this.#here(frame) ? how : 'left';
		// Off the page as it starts leaving, so nothing is typed into an editor no tab holds (5.5).
		const shown = !frame.hidden;
		frame.show(false);
		this.#move(frame, kind === 'parked' ? 'parked' : 'leaving');
		if (this.#leaving.has(frame)) {
			life.queued = kind;
			return;
		}
		this.#leaving.add(frame);
		void this.#leave(frame, kind, shown)
			.catch(reportError)
			.finally(() => {
				this.#leaving.delete(frame);
				life.busy = life.draft = false;
				const again = life.queued;
				life.queued = undefined;
				if (life.place === 'shown') return;
				if (this.#away.has(frame) || this.#aside(frame)) return;
				if (again) this.#retire(frame, again);
				else void this.#move(frame, 'disposed');
			});
	}

	/**
	 * A leave's work: a dirty frame saves first, a rejection a toast (5.5). When its save rejects while main
	 * shows its scope's area, its draft is kept for the person (Status deviation 16): a `closed` one takes a tab
	 * of its document again, and a `parked` one goes back into its tab, which its group then holds beyond ten.
	 * While it holds its draft, its tab's mark holds; `#marks` then gives each tab what `#wants` says.
	 */
	async #leave(frame: LoamEditorFrame, how: How, shown: boolean): Promise<void> {
		const life = this.#lives.get(frame) as Life;
		// Another person's frame waits for them, its draft unsaved and its mark held with their drafts (4.5; #3157).
		await this.#back(frame);
		const { tab, dirty } = frame;
		const began = life.edits;
		const scope = frame.record?.scope;
		life.busy = true;
		life.draft = dirty;
		// The earliest count: another person's leave of the same tab and document must not stamp it as theirs (#3087).
		const owed = `${keyOf(scope)} ${tab} ${frame.document}`;
		if (scope)
			this.#owed.set(owed, [
				scope,
				tab,
				frame.document,
				this.#owed.get(owed)?.[3] ?? this.#persons,
			]);
		let saved = !dirty;
		if (dirty) {
			const saving = this.#save(frame);
			this.#leaveSaves.set(frame, saving);
			saved = await saving;
			if (this.#leaveSaves.get(frame) === saving) this.#leaveSaves.delete(frame);
			// Refused as its person left (`SESSION_CHANGED`), or not sent: saved once they are back, never as the next person.
			while (!saved && this.#reading) await this.#personRead;
			if (!saved && !this.#theirs(frame)) {
				await this.#back(frame);
				saved = await this.#save(frame);
			}
		}
		if (saved) life.draft = false;
		// A parked frame whose tab another's call closed meanwhile ends as a close's.
		const closed = how === 'closed' || (how === 'parked' && !tabIn(this.#state, tab));
		const away = life.place === 'parked' || life.place === 'leaving';
		if (!saved && away && !this.#discarded(frame) && this.#here(frame)) {
			// Rejected while an app or another section shows: kept, it waits for the documents area.
			this.#kept.add(frame);
			await this.#whenShown();
			// Its person gone meanwhile, it is theirs to reopen or save once they are back (#3157).
			await this.#back(frame);
			// And the area shows again, in its own visit: a reopen's `stay` is refused while an app shows. A scope left
			// meanwhile saves once more at once, below.
			if (this.#here(frame)) await this.#whenShown();
			// Who is signed in, settled after that wait, which a change of person may have crossed.
			while (this.#reading) await this.#personRead;
			this.#kept.delete(frame);
			// Discarded meanwhile, nothing comes back. Its scope gone first, its save is tried once more, in its own
			// scope; rejected, after its toast, the draft is lost (7.6).
			if (this.#discarded(frame)) life.draft = false;
			else if (!this.#here(frame)) await this.#save(frame);
			else if (closed) {
				// A change of person during its reopen: tried again once its person is back, never in another's tab (#3157).
				for (let read = 0; !(await this.#reopen(frame, shown)); ) {
					// Taken back meanwhile by its own tab, or discarded: nothing is left to reopen.
					if (this.#discarded(frame) || life.place === 'shown') break;
					if (this.#reading || !this.#theirs(frame)) {
						// Kept meanwhile, so the page's `pagehide` saves it once its person is back.
						this.#kept.add(frame);
						await this.#back(frame);
						if (this.#here(frame)) await this.#whenShown();
						this.#kept.delete(frame);
						continue;
					}
					// Its scope left while it waited: its save is tried once more there, as a change of scope's (7.6).
					if (!this.#here(frame)) {
						await this.#save(frame);
						break;
					}
					// The tabs read are another person's: read its person's, a few times at most.
					if (this.#shell.identity && this.#stateFor !== this.#persons && read++ < 3)
						await this.sync();
					else break;
				}
			} else if (how === 'parked' && !this.#frames.has(tab) && this.#theirs(frame)) {
				// Only its own person's tab takes it back: one whose person changed during the wait above is set aside below
				// (#3157).
				life.kept = life.edits;
				this.#move(frame, 'shown');
			}
		}
		// Kept, or gone after its toast, a draft that could not be kept taking its mark with it.
		life.busy = life.draft = false;
		// Unsaved, or typed into while it saved: set aside if its person is gone.
		const unsaved = !saved || life.edits !== began;
		if (life.place !== 'shown' && !life.queued && !this.#aside(frame, unsaved))
			await this.#move(frame, 'disposed');
		await this.#reconcile();
	}

	/**
	 * A leave that ends while another person is signed in: its frame, still unsaved, is set aside for its person
	 * rather than parked or disposed on the next person's watch (#3157). Whether it was.
	 */
	#aside(frame: LoamEditorFrame, unsaved = frame.dirty): boolean {
		// Never a draft its person discarded, which no save brings back.
		if (this.#theirs(frame) || !unsaved || this.#discarded(frame)) return false;
		const life = this.#lives.get(frame) as Life;
		if (life.place === 'disposed') return false;
		if (life.place !== 'leaving') void this.#move(frame, 'leaving');
		this.#away.add(frame);
		return true;
	}

	/**
	 * `frame` held by `tab` of `group`, as its own. A view editor with unsaved work, parked while it saved or kept
	 * after a close, stays where it is when `group` is elsewhere and the browser has no `moveBefore`, as a move of
	 * its tab does (`#stays`): moving it would reload its view and lose the draft (5.6; #3074).
	 */
	#take(
		frame: LoamEditorFrame,
		tab: string,
		group: LoamEditorGroup,
		reopen = false
	): LoamEditorFrame {
		this.#move(frame, 'leaving');
		frame.tab = tab;
		frame.dataset.tab = tab;
		if (!this.#stays(frame, group, reopen)) place(frame, group);
		this.#move(frame, 'shown');
		return frame;
	}

	#groupOf(tab?: string): LoamEditorGroup | undefined {
		return [...this.#groups.values()].find((each) => each.tabs.some((held) => held.id === tab));
	}

	/**
	 * A closed tab's frame, its draft unsaved, back in a tab of its document: one whose editor is clean, or not
	 * drawn, in any group, the active one first, which takes it, the clean editor going; else a new tab, through
	 * the person's own `document-open` with `stay`, which moves no one and opens only where main shows, active
	 * when the closed tab was, else in the background, or beside when every group holding the document has an
	 * unsaved editor, or when a full group refuses it. Whichever tab takes it is marked unsaved before the
	 * closed tab's mark goes, so a trash or a move meets one throughout (Status deviation 16).
	 */
	async #reopen(frame: LoamEditorFrame, shown: boolean): Promise<boolean> {
		// Only into its own person's tabs: the state read may be another's, whose tab ids repeat (#3157).
		if (!this.#here(frame) || this.#elsewhere(frame)) return false;
		const { document } = frame;
		const at = { scope: frame.record?.scope as ScopeOf };
		const life = this.#lives.get(frame) as Life;
		const state = this.#state;
		const groups = state
			? [
					...state.groups.filter((group) => group.id === state.activeGroup),
					...state.groups.filter((group) => group.id !== state.activeGroup),
				]
			: [];
		let unsaved = false;
		for (const each of groups) {
			const held = each.tabs.find((tab) => tab.document === document);
			const group = held && this.#groups.get(each.id);
			if (!held || !group) continue;
			// A tab's editor parked and still saving is its editor too: unsaved, it is not clean.
			const parked = this.#parking.get(held.id);
			const other = this.#frames.get(held.id) ?? parked;
			if (other?.dirty) {
				unsaved = true;
				continue;
			}
			// A clean one goes: a parked one once its leave settles, a shown one now.
			if (other) void this.#move(other, parked ? 'leaving' : 'disposed');
			this.#take(frame, held.id, group, true);
			await this.#reconcile();
			if (shown) await this.#kernel.call('editor-activate', { tab: held.id }, at);
			return true;
		}
		this.#adopt.set(document, frame);
		const open = (more: object) =>
			this.#kernel.call<{ tab: string }>('document-open', { document, ...more });
		const beside = { group: 'beside', stay: 'active' };
		let opened = await open(unsaved ? beside : { stay: shown ? 'active' : 'background' });
		if (opened.error?.code === 'EDITOR_TAB_LIMIT') opened = await open(beside);
		const tab = opened.data?.tab as string;
		if (opened.undoCommand === 'editor-close') life.opened = tab;
		await this.idle;
		if (this.#adopt.get(document) === frame) this.#adopt.delete(document);
		if (!opened.success || !this.#here(frame) || this.#elsewhere(frame)) return false;
		if (this.#discarded(frame)) {
			// Discarded while its tab opened: nothing takes it, and the tab it opened closes, while its own editor
			// holds nothing typed since.
			const other = this.#frames.get(tab);
			if (
				life.opened === tab &&
				!other?.dirty &&
				!this.#lives.get(other as LoamEditorFrame)?.edits
			) {
				await this.#kernel.call('editor-close', { tab, discard: true }, at);
			}
			return false;
		}
		if (this.#frames.get(tab) !== frame) {
			// In the background its tab draws no frame, so it takes the tab where it is.
			const into = !this.#frames.has(tab) && this.#groupOf(tab);
			if (!into) return false;
			this.#take(frame, tab, into, true);
		}
		await this.#reconcile();
		return true;
	}

	/**
	 * A group re-inserted where the browser has no `moveBefore`, which holds no view editor with unsaved work: each
	 * of its views starts again on purpose, every edit saved, which invariant 15 knows by these two, as it knows a
	 * saved move's (`editor-move.ts`; #3074).
	 */
	#restarted(group: Element): void {
		for (const child of group.children) {
			const frame = child as LoamEditorFrame;
			const life = frame.kind === 'view' ? this.#lives.get(frame) : undefined;
			if (!life) continue;
			life.reloads = (life.reloads ?? 0) + 1;
			life.savedEdits = life.edits;
		}
	}

	/** A view editor with unsaved work stays put rather than move where the browser has no `moveBefore` (`editor-move.ts`). */
	#stays(frame: LoamEditorFrame, to: LoamEditorGroup, reopen = false): boolean {
		const life = this.#lives.get(frame) as Life;
		const from = frame.parentElement as LoamEditorGroup | null;
		// Held while it saves, or after its move back was refused while its tab stays there: its own tab's move frees it.
		if (life.refused === to.group) return true;
		life.refused = undefined;
		if (life.moving) return true;
		if (!from || !savesToMove(frame, from, to)) return false;
		life.moving = true;
		const person = this.#moved;
		void import('./editor-move.js').then(({ moveAfterSave }) =>
			moveAfterSave({
				place,
				notSaved,
				frame,
				from,
				life,
				kernel: this.#kernel,
				state: () => this.#state,
				sync: () => this.sync(),
				groups: this.#groups,
				holding: this.#holding,
				// A leave's save still under way answers first, so two saves of one editor never run at once; then one
				// more, which covers every edit since.
				save: async () => {
					const leaving = this.#leaveSaves.get(frame);
					if (leaving && !(await leaving)) return false;
					// Closed or gone while that save ran: nothing is left to save or move.
					if (!this.#live(frame)) return false;
					return this.#save(frame);
				},
				// A reopen is no one's move: its draft is never saved for it, only kept in place.
				person: person && !reopen,
				reopen,
				live: () => this.#live(frame),
				into: () => this.#groupOf(frame.tab),
			})
		);
		return true;
	}

	/** A frame's Close, after a failure: no editor holds a draft there. */
	closeFrame(frame: LoamEditorFrame): void {
		void this.close(frame.tab);
	}

	#stopTimer(frame: LoamEditorFrame): void {
		clearTimeout(this.#timers.get(frame));
		this.#timers.delete(frame);
	}

	#clearStaged(document: string | undefined, frame?: LoamEditorFrame): void {
		if (!document || !this.#staged.has(document)) return;
		// Do not drop a newer staged draft if an earlier save settled while the editor is still dirty.
		if (frame && (frame.dirty || frame.pendingSave() !== null)) return;
		const person = this.#staged.get(document);
		this.#staged.delete(document);
		void this.#kernel.pagehideSaves?.clear([document], person);
	}

	/** An editor's `save()`; a rejection keeps the tab dirty and is a `danger` toast with its code (5.5). */
	async #save(frame: LoamEditorFrame): Promise<boolean> {
		this.#stopTimer(frame);
		// Only ever as its own person: never as the next one signed in (4.5; #3157). It never waits for their return,
		// which a call in the queue would wait on forever; a leave waits for it before it saves.
		while (this.#reading) await this.#personRead;
		if (!this.#theirs(frame)) return false;
		try {
			await frame.save();
			this.#clearStaged(frame.documentId, frame);
			return true;
		} catch (cause) {
			// An autosave that failed while the page was hidden is unseen: it stays, and lands in the inbox (10.2).
			await this.#notSaved(frame, cause, this.#area.ownerDocument.visibilityState === 'hidden');
			return false;
		}
	}

	/**
	 * A rejected save's `danger` toast, only to its own person. One refused as its person left (`SESSION_CHANGED`, which
	 * a view's channel carries as JSON-RPC -32603 with no string code) is held for them and saved once they are back:
	 * no failure of whoever is signed in now, and its title is none of theirs (#3280).
	 */
	async #notSaved(frame: LoamEditorFrame, cause: unknown, unseen = false): Promise<void> {
		while (this.#reading) await this.#personRead;
		if (this.#theirs(frame))
			await this.#kernel.call('toast-show', notSaved(frame.title, cause, unseen));
	}

	/** Mod+S, in the page or inside a view editor's frame (5.5, 5.6): its save, said politely when it lands. */
	saveAsked(frame: LoamEditorFrame): void {
		if (this.#frames.get(frame.tab) === frame)
			saveOnce(frame, () => this.#save(frame), this.#shell);
	}

	/** A change of scope: each dirty editor is asked to save, and every one goes (7.6). */
	async #dropAll(): Promise<void> {
		for (const frame of [...this.#timers.keys()]) this.#stopTimer(frame);
		// A new visit: no frame of this one is here again, even after a return to the same scope.
		this.#visit++;
		// A draft waiting for the area is of a scope that went: its leave ends, lost after its toast (7.6).
		for (const go of this.#waiting.splice(0)) go();
		for (const frame of this.#leaving) {
			const life = this.#lives.get(frame) as Life;
			if (life.queued) life.queued = 'left';
		}
		const frames = [...this.#frames.values()];
		// Parked ones still saving leave both maps; their leaves end in `left`, as their scope went.
		for (const frame of [...this.#parking.values()]) this.#move(frame, 'leaving');
		this.#adopt.clear();
		this.#shown.clear();
		this.#records.clear();
		for (const group of this.#groups.values()) holdGroup(group, this.#holding);
		this.#groups.clear();
		this.#state = null;
		// Each dirty one saves, clearing its own scope's dirty flag, and goes; a clean one goes now.
		for (const frame of frames) this.#retire(frame);
	}
}
