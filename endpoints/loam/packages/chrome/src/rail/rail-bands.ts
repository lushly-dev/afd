/**
 * @fileoverview `RailBands`, in first paint (phase 2 specification, 7.2): the controller that owns the
 * rail, tab bar and start page entries. It reads `app-list`, only when the deployment lists an app so an empty
 * shell's journal gains nothing, and `scope-get` and `section-get`, which are unjournaled, and places each
 * entry by `bandFor`. It re-reads on an event with `scopeChanged` or `mainChanged`, after `project-*` and
 * `workspace-app-set`, and when stage B ends. One element per app and variant moves between the bands:
 * with `moveBefore` where the browser has it, which keeps its focus, and otherwise re-inserted, with focus
 * given back if it held it (7.1).
 *
 * From the same reads it sets what names the scope: the status bar's left items, `document.title` (7.4),
 * and the live region's announcement of a change of scope (7.8). The app surfaces take their `app-list`
 * from {@link RailBands.fresh}, so one read serves both.
 */

import type { AppSummary, KernelEvent, ScopeChangeV2 } from '@lushly-dev/loam-kernel';
import type { LoamAppEntry, LoamSectionEntry } from '../elements/app-entry.js';
import type { LoamAppNav } from '../elements/app-nav.js';
import type { LoamMain } from '../elements/main.js';
import type { LoamProjectSwitcher } from '../elements/project-switcher.js';
import type { LoamShell } from '../elements/shell.js';
import type { MainStateV1 } from '../url-sync.js';
import { bandFor, dimmedTip, landingFor, railOrder } from './bands.js';

export interface AppListV2 {
	active: string | null;
	apps: AppSummary[];
}

const SECTIONS: Record<string, string> = {
	projects: 'Projects',
	documents: 'Documents',
	settings: 'Settings',
};
const VARIANTS = ['rail', 'tabbar', 'main'] as const;

/** Move `entry` before `before` in `list`, keeping its focus (7.1). */
function place(list: Element, entry: HTMLElement, before: Element | null): void {
	const move = (list as Element & { moveBefore?: Element['insertBefore'] }).moveBefore;
	if (move && entry.isConnected) {
		move.call(list, entry, before);
		return;
	}
	const focused = entry.matches(':focus-within');
	list.insertBefore(entry, before);
	if (focused) entry.shadowRoot?.querySelector('button')?.focus();
}

export class RailBands {
	readonly #shell: LoamShell;
	readonly #entries = new Map<string, LoamAppEntry[]>();
	/** Mutations and failures seen: a read made since the last one is fresh. */
	#changes = 0;
	#read: { at: number; done: Promise<AppListV2 | undefined> } | null = null;
	#started = 0;
	#list: AppListV2 | undefined;
	#state: MainStateV1 | undefined;
	#icons = false;
	#empty: string | false | undefined;
	/** A change of scope not yet announced: a later read that renders over this one announces it. */
	#change: ScopeChangeV2 | undefined;
	#emphasis: readonly string[] = [];
	/**
	 * The active persona's emphasized apps, first in their band and marked (phase 3 specification, 6.2). Set, the
	 * entries are placed again at once from the last read, so a change of person shows nothing of the last
	 * person's persona while the rail reads again (the step 5 review's I2).
	 */
	get emphasis(): readonly string[] {
		return this.#emphasis;
	}
	set emphasis(apps: readonly string[]) {
		this.setEmphasis(apps, true);
	}
	/** Set the active persona's emphasized apps; skip redundant renders when unchanged or when a refresh follows (#3844). */
	setEmphasis(apps: readonly string[], render = true): void {
		// Instance ids, so none has a comma.
		if (apps.join() === this.#emphasis.join()) return;
		this.#emphasis = apps;
		if (render && this.#state) this.render(this.#list, this.#state);
	}

	constructor(shell: LoamShell) {
		this.#shell = shell;
	}

	/** Discard every copy, including the light-DOM launcher, and invalidate pending refreshes. */
	disconnect(): void {
		this.#started++;
		this.#read = null;
		this.#emphasis = [];
		this.#shell.appList = [];
		this.#shell.appCount = 0;
		this.#change = this.#list = this.#state = undefined;
		for (const entries of this.#entries.values()) {
			for (const entry of entries) entry.remove();
		}
		this.#entries.clear();
	}

	/** Each kernel event, from the shell's one subscription. */
	heard(event: KernelEvent): void {
		if (event.mutation || !event.success) this.#changes++;
		if (
			event.scopeChanged ||
			event.mainChanged ||
			// The person changed with no command (phase 3 specification, 4.4): every band reads again.
			event.actorChanged ||
			// The last are what can install an app version for its person or take one away (phase 7's section 10):
			// publishing, to self or the team, with its approval, an install, an uninstall, a revocation and a deletion.
			// Publishing showed nothing in the rail until a reload (phase 8's Trial B).
			(event.success &&
				event.mutation &&
				/^(project-|workspace-app-set$|app-(publish|install|uninstall|revoke|artifact-delete))/.test(
					event.command
				))
		) {
			void this.refresh(event.scopeChanged);
		}
	}

	/** `app-list` as it is since the last change: the read in flight, or a new one. */
	fresh(): Promise<AppListV2 | undefined> {
		return this.#read?.at === this.#changes ? this.#read.done : this.refresh();
	}

	/** Read again and render; `change` is announced once read. */
	refresh(change?: ScopeChangeV2): Promise<AppListV2 | undefined> {
		// The latest change's place, and the first app any change still unannounced left (L3).
		if (change) this.#change = { ...change, left: this.#change?.left ?? change.left };
		const done = this.#refresh(++this.#started);
		this.#read = { at: this.#changes, done };
		return done;
	}

	/**
	 * `app-list`, only when the deployment lists an app, and the scope and main: what the rail shows. The
	 * shell's first frame reads it too. A read that failed, or was not made, keeps the last list.
	 */
	async read(): Promise<[AppListV2 | undefined, MainStateV1]> {
		const shell = this.#shell;
		const lists = shell.listsApps || shell.appCount > 0;
		const [listed, state] = await Promise.all([
			lists ? shell.kernel?.call<AppListV2>('app-list') : undefined,
			shell.readState(),
		]);
		return [listed?.success ? listed.data : undefined, state];
	}

	async #refresh(started: number) {
		const [list, state] = await this.read();
		// A later read renders over this one, never the reverse.
		if (started !== this.#started) return list;
		this.render(list ?? this.#list, state);
		const change = this.#change;
		this.#change = undefined;
		if (change) {
			const left = this.#list?.apps.find((app) => app.instance === change.left)?.title;
			this.#shell.announcement = `${state.project ? `Project: ${state.project.name}` : 'No project'}${left ? `. ${left} closed` : ''}`;
		}
		return list;
	}

	/** Main's heading while nothing is open, for what the rail shows. */
	get landing(): string {
		return landingFor(this.#list?.apps, this.#state?.scope.project, this.#empty);
	}

	/** What the project's panel says of a project with no document, or nothing: main says the same (#6307). */
	sayEmpty(words?: string | false): void {
		const before = this.landing;
		this.#empty = words;
		if (this.#shell.landing === before) this.#shell.landing = this.landing;
	}

	/** `ICONS_V1` has registered, with the app surfaces: entries show their icons now (2.4). */
	showIcons(): void {
		this.#icons = true;
		if (this.#state) this.render(this.#list, this.#state);
	}

	/** Place every entry for `list` and the scope `state` names. */
	render(list: AppListV2 | undefined, state: MainStateV1): void {
		const shell = this.#shell;
		// Main's heading follows what can be chosen, unless it says that something could not load.
		const before = this.landing;
		this.#list = list;
		this.#state = state;
		if (shell.landing === before) shell.landing = this.landing;
		// Publish only when committing a current read. A late response can outlive this connection.
		if (list) {
			shell.appList = list.apps;
			shell.appCount = list.apps.length;
		}
		const { project } = state;
		const active = list?.active ?? null;
		const navs = VARIANTS.map(
			(variant) =>
				shell.shadowRoot?.querySelector(`loam-${variant}`) as LoamAppNav | LoamMain | null
		);
		// The rail and tab bar own their section links.
		for (const nav of navs) {
			if (!nav?.shadowRoot) continue;
			for (const entry of nav.shadowRoot.querySelectorAll<LoamSectionEntry>('loam-section-entry')) {
				entry.current = active === null && entry.section === state.section;
				entry.tip = entry.variant === 'rail' ? entry.label : '';
			}
			const switcher = nav.shadowRoot.querySelector<LoamProjectSwitcher>('loam-project-switcher');
			if (switcher) {
				switcher.project = project?.name ?? '';
				switcher.icon = (this.#icons && project?.icon) || 'system/folder';
			}
		}
		const kept = new Set<string>();
		const bands = { top: VARIANTS.map(() => []), bottom: VARIANTS.map(() => []) } as Record<
			'top' | 'bottom',
			LoamAppEntry[][]
		>;
		for (const app of [...(list?.apps ?? [])].sort((a, b) => railOrder(a, b, this.emphasis))) {
			const placement = bandFor(app, state.scope.project);
			if (!placement) continue;
			kept.add(app.instance);
			let entries = this.#entries.get(app.instance);
			if (!entries) {
				entries = VARIANTS.map((variant) => {
					const entry = shell.ownerDocument.createElement('loam-app-entry') as LoamAppEntry;
					entry.variant = variant;
					entry.instance = app.instance;
					return entry;
				});
				this.#entries.set(app.instance, entries);
			}
			for (const [index, entry] of entries.entries()) {
				entry.label = app.title;
				// Blank until the app surfaces register `ICONS_V1` (phase 2 specification, 2.4).
				entry.icon = this.#icons ? app.icon : '';
				entry.state = app.state;
				entry.current = app.instance === active;
				entry.dimmed = placement.dimmed;
				entry.emphasized = this.emphasis.includes(app.instance);
				entry.tip = placement.dimmed
					? entry.variant === 'main'
						? project
							? `Unavailable in ${project.name}`
							: 'Choose a project first'
						: dimmedTip(app.title, project?.name)
					: entry.variant === 'rail'
						? entry.accessibleLabel
						: '';
				bands[placement.band][index]?.push(entry);
			}
		}
		for (const [instance, entries] of this.#entries) {
			if (kept.has(instance)) continue;
			for (const entry of entries) entry.remove();
			this.#entries.delete(instance);
		}
		for (const [index, nav] of navs.entries()) {
			if (!nav?.shadowRoot) continue;
			for (const band of ['top', 'bottom'] as const) {
				const ul = nav.band(band);
				if (!ul) continue;
				// The top band opens with Projects, the switcher and Documents.
				const fixed = band === 'top' && nav.variant !== 'main' ? 3 : 0;
				for (const [at, entry] of (bands[band][index] ?? []).entries()) {
					const there = ul.children[fixed + at] ?? null;
					if (there !== entry) place(ul, entry, there);
				}
			}
		}
		const main =
			list?.apps.find((app) => app.instance === state.active)?.title ??
			SECTIONS[state.section ?? ''];
		shell.workspaceName = state.workspace.name ?? state.workspace.id;
		shell.projectName = project?.name ?? '';
		shell.ownerDocument.title = [main, project?.name, shell.workspaceName]
			.filter(Boolean)
			.join(' · ');
	}
}
