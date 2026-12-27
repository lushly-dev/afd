/**
 * @fileoverview The view-state handlers on one `ViewStateRegistry` that both registries' commands
 * close over (phase 0 specification, 6.1): `loam.layout`, one `loam.layout.<instance>` per app
 * instance, `loam.appearance` and `loam.apps` (phase 1 specification, 4.5).
 *
 * From phase 4's step 1 the appearance is the person's `loam.appearance` settings section (phase 4 specification,
 * 3.6): `loam.appearance` stays a view-state id, an alias of its two keys, and its record is the old one, which
 * `hydrate` reads and stage B moves into `loam.settings`. Stage A paints from the person's own values, over the
 * old record until it moves, and, signed out in `provider` mode, from `loam.appearance.last`.
 *
 * Each handler's `set` and `replace` go through the shared validator, so a caller of the registry
 * or of `view-state-set` can bypass nothing. A refusal throws a {@link LoamKernelError}; the
 * guarded `view-state-set` checks first, so it returns the refusal as a result instead.
 */

import type { ViewStateHandler, ViewStateRegistry } from '@lushly-dev/afd-view-state';
import {
	APPEARANCE_VIEW_STATE_ID,
	type AppearanceStateV0,
	createDefaultAppearance,
	validateAppearancePatch,
} from './appearance.js';
import { LoamKernelError } from './errors.js';
import {
	appLayoutId,
	cloneLayout,
	createDefaultLayout,
	LAYOUT_VIEW_STATE_ID,
	type LayoutPart,
	type LayoutStateV0,
	validateLayoutPatch,
	validateLayoutState,
} from './layout.js';

/** The view-state id of the active app, which only `app-open` and `app-close` write. */
export const APPS_VIEW_STATE_ID = 'loam.apps';

/** The persisted active project, by id, which only `scope-set` writes (phase 2 specification, 6.3). */
export const SCOPE_VIEW_STATE_ID = 'loam.scope';

/**
 * The projects list's layout record, registered in stage A, declaring main alone (phase 2 specification,
 * 7.6 and 7.7). One loop over both sections, with a lookup by section, was measured at 30 to 50 bytes more
 * of first paint than step 7's allowance held (2.4).
 */
export const PROJECTS_LAYOUT_ID = 'loam.layout.~projects';

/**
 * Project home and its document editors share this record and the sidebar that holds the project tree
 * (documents specification, 5.1 and 8.1). The inspector joins its declared parts with the first type that
 * has one, step 12's.
 */
export const DOCUMENTS_LAYOUT_ID = 'loam.layout.~documents';

/** What main shows: the active app, or a section, and its route (phase 2 specification, 4.3). */
export interface MainStateV2 {
	active: string | null;
	section: string | null;
	path: string;
}

export interface ShellState {
	/** The layout of the active owner: the active app's record, or the no-app record. */
	layout(): LayoutStateV0;
	/** The id of the active owner's layout record. */
	layoutId(): string;
	/** The layout record `id` holds, if it is one. */
	layoutOf(id: string): LayoutStateV0 | undefined;
	/**
	 * What `layout-reset` restores for the active owner, or for the record `id`: its first shape, which a change
	 * of person resets a record to before reading the next person's (phase 3 specification, 4.4).
	 */
	layoutInitial(id?: string): LayoutStateV0;
	/** The parts the record `id` may open: all of them with no app. */
	declaredParts(id: string): ReadonlySet<LayoutPart>;
	/**
	 * Register an instance's record. A second registration, as stage B's manifest after stage A's boot
	 * record, replaces its `initial` and `declared` and keeps what `hydrate` loaded (phase 2
	 * specification, 2.2). One registered after `hydrate` is read by {@link ShellState.hydrateLate}.
	 */
	registerAppLayout(instance: string, initial: LayoutStateV0, declared: Set<LayoutPart>): void;
	activeApp(): string | null;
	setActiveApp(instance: string | null): void;
	/** `loam.apps` whole: the active app, the section and the route. */
	main(): MainStateV2;
	/** The persisted active project's id (`loam.scope`). */
	scopeProject(): string | null;
	/**
	 * The layout record a call's scope reads (phase 2 specification, 3.4 and 7.6): the active app's, at
	 * `loam.layout.<instance>@<project>` when the app takes a project and the call has one, registered from
	 * the app's preset on first use and read from the store before anything writes it.
	 */
	scopedLayoutId(
		project: string | undefined,
		takesProject: (instance: string) => boolean
	): Promise<string>;
	/** The appearance the shell paints: the person's own keys, over the old record or, signed out, `.last` (3.6). */
	appearance(): AppearanceStateV0;
	/** The person's own `loam.appearance` keys, from their `loam.settings` (phase 4 specification, 3.6). */
	setOwnAppearance(values: Partial<AppearanceStateV0>): void;
	/** The profile's `loam.appearance.last`, which a signed-out `provider` page paints with (3.6, R4). */
	setLastAppearance(values: Partial<AppearanceStateV0> | undefined): void;
	/** The old `loam.appearance` record `hydrate` read, until stage B moves it (3.6). */
	legacyAppearance(): Partial<AppearanceStateV0> | undefined;
	dropLegacyAppearance(): void;
	/** Resolves once a record registered on first use has been read, so no write lands before it (0b). */
	whenRead(id: string): Promise<void>;
	/** Load the persisted records. An invalid record is ignored and its defaults kept. */
	hydrate(): Promise<void>;
	/** Load each record registered since `hydrate`, one by one, as stage B's new instances. */
	hydrateLate(): Promise<void>;
	/** An active app that stage B does not list is no active app: its layout record goes, as no list has one for it. */
	forgetUnlisted(listed: ReadonlySet<string>): void;
}

const ALL_PARTS: ReadonlySet<LayoutPart> = new Set<LayoutPart>(['sidebar', 'inspector', 'panel']);

interface LayoutRecord {
	state: LayoutStateV0;
	initial: LayoutStateV0;
	declared: ReadonlySet<LayoutPart>;
	/** Written by `hydrate` or a command, so a later registration keeps it. */
	written?: boolean;
}

export interface ShellStateOptions {
	/** Whether the page paints `loam.appearance.last` first: signed out in `provider` mode (phase 4 specification, 3.6). */
	lastFirst?(): boolean;
}

export function registerShellState(
	viewState: ViewStateRegistry,
	options: ShellStateOptions = {}
): ShellState {
	const layouts = new Map<string, LayoutRecord>();
	/** The old `loam.appearance` record, which the alias's handler holds until stage B moves it (3.6). */
	let appearance: AppearanceStateV0 | undefined;
	let own: Partial<AppearanceStateV0> = {};
	let last: Partial<AppearanceStateV0> | undefined;
	const painted = (): AppearanceStateV0 => ({
		...createDefaultAppearance(),
		...appearance,
		...(options.lastFirst?.() ? last : undefined),
		...own,
	});
	let active: string | null = null;
	/** Reads in progress, which may overlap: while any is, an invalid record is ignored. */
	let hydrating = 0;
	let hydrated = false;
	/** Records registered after `hydrate`, for `hydrateLate`. */
	const unread = new Set<string>();

	/** What a layout reads as: the owner's own parts, and the agents' pane, which `loam.layout` holds for every owner (#5767). */
	const read = (state: LayoutStateV0): LayoutStateV0 => ({
		...cloneLayout(state),
		agents: { ...record(LAYOUT_VIEW_STATE_ID).state.agents },
	});

	const registerLayout = (id: string, record: LayoutRecord): void => {
		layouts.set(id, record);
		const handler: ViewStateHandler<Record<string, unknown>> = {
			// What is saved: only `loam.layout`'s own record holds the pane, and another's writes leave it alone.
			get() {
				const { agents, ...own } = cloneLayout(record.state);
				return id === LAYOUT_VIEW_STATE_ID ? { ...own, agents } : own;
			},
			set(partial) {
				const checked = validateLayoutPatch(record.state, partial);
				if (checked.valid) {
					record.state = checked.state;
					record.written = true;
				} else if (!hydrating) throw LoamKernelError.fromCommandError(checked.error);
			},
			replace(state) {
				const checked = validateLayoutState({ agents: record.state.agents, ...state });
				if (!checked.valid) throw LoamKernelError.fromCommandError(checked.error);
				record.state = checked.state;
				record.written = true;
			},
		};
		viewState.register(id, handler as unknown as ViewStateHandler);
	};

	registerLayout(LAYOUT_VIEW_STATE_ID, {
		state: createDefaultLayout(),
		initial: createDefaultLayout(),
		declared: ALL_PARTS,
	});
	// The projects list declares main alone, so its record has every other part closed (7.7). One object
	// for both: a write replaces `state`, and `initial` is read as a copy.
	const closed = createDefaultLayout();
	closed.sidebar.open = false;
	registerLayout(PROJECTS_LAYOUT_ID, { state: closed, initial: closed, declared: new Set() });
	const sidebar = createDefaultLayout();
	registerLayout(DOCUMENTS_LAYOUT_ID, {
		state: sidebar,
		initial: sidebar,
		declared: new Set(['sidebar']),
	});

	// The alias reads what the shell paints; a write through the registry itself, as `hydrate`'s, is the old record's.
	// The commands write the person's settings instead, so nothing writes this record again (3.6).
	const appearanceHandler: ViewStateHandler<AppearanceStateV0 & Record<string, unknown>> = {
		get: () => painted() as AppearanceStateV0 & Record<string, unknown>,
		set(partial) {
			const checked = validateAppearancePatch(appearance ?? createDefaultAppearance(), partial);
			if (checked.valid) appearance = checked.state;
			else if (!hydrating) throw LoamKernelError.fromCommandError(checked.error);
		},
		replace(state) {
			const checked = validateAppearancePatch(createDefaultAppearance(), state, true);
			if (!checked.valid) throw LoamKernelError.fromCommandError(checked.error);
			appearance = checked.state;
		},
	};

	let section: string | null = null;
	let path = '';
	/**
	 * The active app, if it is listed: each one that is has its layout record. The persisted record keeps an unlisted one
	 * until the person opens something else, so a plugin the desktop left out (#5670) comes back open.
	 */
	const shown = (): string | null =>
		active !== null && layouts.has(appLayoutId(active)) ? active : null;
	const main = (): MainStateV2 => ({ active: shown(), section, path });
	// A persisted record with fewer keys reads their defaults.
	const appsHandler: ViewStateHandler<MainStateV2 & Record<string, unknown>> = {
		get: () => ({ active, section, path }),
		set(partial) {
			const next = partial as Partial<Record<keyof MainStateV2, unknown>>;
			if (next.active === null || typeof next.active === 'string') active = next.active;
			if (next.section === null || typeof next.section === 'string') section = next.section;
			if (typeof next.path === 'string') path = next.path;
		},
	};
	let scopeProject: string | null = null;
	const scopeHandler: ViewStateHandler<{ project: string | null } & Record<string, unknown>> = {
		get: () => ({ project: scopeProject }),
		set(partial) {
			const next = (partial as { project?: unknown }).project;
			if (next === null || typeof next === 'string') scopeProject = next;
		},
	};
	/** Reads of records registered on first use, so no write lands before the read (step 0b's note). */
	const reading = new Map<string, Promise<void>>();
	/** One record from the store, an invalid one ignored as `hydrate` ignores it. */
	const readOne = async (id: string): Promise<void> => {
		hydrating++;
		try {
			await viewState.hydrateOne(id);
		} finally {
			hydrating--;
		}
	};

	viewState.register(APPEARANCE_VIEW_STATE_ID, appearanceHandler as unknown as ViewStateHandler);
	viewState.register(APPS_VIEW_STATE_ID, appsHandler as unknown as ViewStateHandler);
	viewState.register(SCOPE_VIEW_STATE_ID, scopeHandler as unknown as ViewStateHandler);

	const activeId = (): string =>
		shown() !== null
			? appLayoutId(active as string)
			: // Keep the project's navigation in place when opening a document and returning home.
				section === 'documents' || (section === 'projects' && scopeProject && !path)
				? DOCUMENTS_LAYOUT_ID
				: section === 'projects' || section === 'account'
					? PROJECTS_LAYOUT_ID
					: LAYOUT_VIEW_STATE_ID;
	const record = (id: string): LayoutRecord => layouts.get(id) as LayoutRecord;

	return {
		layout: () => read(record(activeId()).state),
		layoutId: activeId,
		layoutOf(id) {
			const held = layouts.get(id);
			return held && read(held.state);
		},
		layoutInitial: (id = activeId()) => cloneLayout(record(id).initial),
		declaredParts: (id) => layouts.get(id)?.declared ?? ALL_PARTS,
		registerAppLayout(instance, initial, declared) {
			const id = appLayoutId(instance);
			const held = layouts.get(id);
			if (held) {
				// The handler closes over this record, so it is replaced in place. What `hydrate` loaded, or a
				// command wrote, stays, and `reconcileLayouts` closes a part the new manifest dropped. A record
				// nothing wrote takes the new first shape. A project's record is `<instance>@<project>`, which
				// `apps/` corrects this way too (phase 2 specification, 2.2).
				held.initial = cloneLayout(initial);
				held.declared = declared;
				if (!held.written) held.state = cloneLayout(initial);
				return;
			}
			registerLayout(id, {
				state: cloneLayout(initial),
				initial: cloneLayout(initial),
				declared,
			});
			if (hydrated) unread.add(id);
		},
		activeApp: shown,
		setActiveApp(instance) {
			viewState.set(APPS_VIEW_STATE_ID, { active: instance });
		},
		main,
		scopeProject: () => scopeProject,
		async scopedLayoutId(project, takesProject) {
			const base = activeId();
			if (project === undefined || shown() === null || !takesProject(active as string)) return base;
			const id = `${base}@${project}`;
			if (!layouts.has(id)) {
				const { initial, declared } = record(base);
				registerLayout(id, { state: cloneLayout(initial), initial, declared });
				// Silent on an invalid record, as `hydrate` is: its defaults are kept.
				// Reconcile the hydrated project record against base's current declared parts (#2112).
				reading.set(
					id,
					readOne(id).then(() => {
						const held = layouts.get(id);
						if (!held) return;
						const dec = record(base).declared;
						held.declared = dec;
						const st = held.state;
						const patch: Record<string, unknown> = {};
						for (const part of ['sidebar', 'inspector', 'panel'] as const)
							if (!dec.has(part) && st[part].open) patch[part] = { open: false };
						const compact: Record<string, unknown> = {};
						const { drawer } = st.compact;
						if (drawer !== null && drawer !== 'agents' && !dec.has(drawer)) compact.drawer = null;
						if (st.compact.sheet && !dec.has('panel')) compact.sheet = false;
						if (Object.keys(compact).length) patch.compact = compact;
						if (Object.keys(patch).length) viewState.set(id, patch);
					})
				);
			}
			await reading.get(id);
			return id;
		},
		appearance: painted,
		setOwnAppearance(values) {
			own = { ...values };
		},
		setLastAppearance(values) {
			last = values && { ...values };
		},
		legacyAppearance: () => appearance && { ...appearance },
		dropLegacyAppearance() {
			appearance = undefined;
		},
		whenRead: async (id) => reading.get(id),
		async hydrate() {
			hydrating++;
			try {
				await viewState.hydrate();
			} finally {
				hydrating--;
				hydrated = true;
			}
		},
		async hydrateLate() {
			const ids = [...unread];
			unread.clear();
			for (const id of ids) await readOne(id);
		},
		forgetUnlisted(listed) {
			if (active === null || listed.has(active)) return;
			layouts.delete(appLayoutId(active));
			viewState.unregister(appLayoutId(active));
		},
	};
}
