/**
 * @fileoverview The `documents` chunk (documents specification, 1 and 8): the documents section, shown when
 * `section-get` says `documents` and no app is active, loaded by the URL's chunk beside the editor area's,
 * which hears every change of scope and of main. Project home also loads the sidebar on its own (scope and projects
 * specification, 2.4). Its sidebar is `loam-documents-sidebar`, the tree, in the shell's sidebar part, with
 * tabs open or not; main is the editor area while the scope's editor state has tabs and the section's list,
 * `loam-documents-section`, while it has none (5.1). The section's layout is `loam.layout.~documents`, which
 * declares the sidebar; the title bar's other toggles say the section has none.
 */

import { css, type FASTElement, Updates } from '@lushly-dev/fast-element';
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { focusMain } from '../elements/events.js';
import type { LoamShell } from '../elements/shell.js';
import type { LoamTitlebar } from '../elements/titlebar.js';
import { focusEditor, syncInspector } from './documents-inspector.js';
import { documentsSectionDefinition, LoamDocumentsSection } from './documents-section.js';
import { documentsSidebarDefinition, LoamDocumentsSidebar } from './documents-sidebar.js';
import { defineTree } from './tree.js';

/** `loam-tree`, which an app's `tree` sidebar takes from this chunk (phase 2 specification, 7.2). */
export { defineTree };

const SECTION = documentsSectionDefinition.name;
const SIDEBAR = documentsSidebarDefinition.name;
const PARTS = ['inspector', 'panel'] as const;
const toggleTitle = (part: string): string => `Documents has no ${part}`;

/** Added to `loam-main` from this chunk: "Nothing here" hides the list, as it hides the editor area. */
const mainWithList = css`
	:host([route='not-found']) ::slotted(loam-documents-section) {
		display: none;
	}
`;

let defined: Promise<unknown> | undefined;
function define(): Promise<unknown> {
	defined ??= Promise.all([
		defineTree(),
		customElements.get(SECTION)
			? undefined
			: LoamDocumentsSection.define(documentsSectionDefinition),
		customElements.get(SIDEBAR)
			? undefined
			: LoamDocumentsSidebar.define(documentsSidebarDefinition),
	]);
	return defined;
}

/**
 * The title bar's inspector and panel toggles, `aria-disabled` while the section shows, but the inspector's
 * while the active tab's type has one (5.1); a mark another left stays.
 */
function markToggles(shell: LoamShell, on: boolean, inspector = false): void {
	const titlebar = shell.shadowRoot?.querySelector<LoamTitlebar>('loam-titlebar');
	for (const part of PARTS) {
		if (on && !(inspector && part === 'inspector'))
			titlebar?.setToggleReason(part, toggleTitle(part));
		else titlebar?.setToggleReason(part, '', toggleTitle(part));
	}
	// The sidebar is the section's: a mark another section left on it goes.
	if (on) titlebar?.setToggleReason('sidebar', '');
}

const queues = new WeakMap<LoamShell, Promise<void>>();

/**
 * Sidebar parts whose documents sidebar lost focus to nothing as the layout hid it: WebKit takes focus from a
 * hidden element at once, before `sync` looks for it (5.8; #6128). Focus that lands anywhere after, as on the toggle
 * when the person closes the sidebar, ends the mark.
 */
const dropped = new WeakSet<HTMLElement>();

/** Follow the state: show, update or remove the section's parts. One at a time per shell, so a later state wins. */
export function syncDocuments(shell: LoamShell): Promise<void> {
	const next = (queues.get(shell) ?? Promise.resolve()).then(() => sync(shell)).catch(reportError);
	queues.set(shell, next);
	return next;
}

async function sync(shell: LoamShell): Promise<void> {
	const kernel = shell.kernel as LoamKernel;
	const root = shell.shadowRoot;
	const main = root?.querySelector<HTMLElement & FASTElement>('loam-main');
	const part = root?.querySelector<HTMLElement>('loam-sidebar');
	if (!kernel || !main || !part) return;
	const state = await shell.readState();
	const side = part.querySelector<LoamDocumentsSidebar>(SIDEBAR);
	const held = main.querySelector<LoamDocumentsSection>(SECTION);
	const empty = part.querySelector<HTMLElement>('loam-empty-state');
	const documents = state.section === 'documents';
	const project = state.scope.project;
	// The list of projects and the account screen declare main alone. App surfaces own their own sidebar.
	const inProject =
		project &&
		state.project &&
		state.section !== 'account' &&
		!(state.section === 'projects' && state.path);
	if (state.active !== null || !(documents || inProject)) {
		if (!side && !held) return;
		// Focus is in the sidebar, or left it for nothing as the layout hid it (WebKit, #6128). Only here takes that mark.
		const hadFocus =
			dropped.delete(part) || held?.matches(':focus-within') || side?.matches(':focus-within');
		held?.remove();
		side?.remove();
		if (state.active === null) part.setAttribute('heading', 'Projects');
		// The app surfaces show it again when an app opens with no sidebar of its own.
		if (empty && state.active === null) empty.hidden = false;
		markToggles(shell, false);
		await syncInspector(shell, false, () => void syncDocuments(shell));
		if (hadFocus) focusMain(shell, main);
		return;
	}
	await define();
	// Loaded after a failure that said so: the landing says what it said before (`loam-shell`'s own text).
	if (shell.landing === 'Could not load. Reload to try again.' && !kernel.lateFailure) {
		shell.landing = shell.rail.landing;
	}
	let sidebar = side;
	if (!sidebar) {
		sidebar = shell.ownerDocument.createElement(SIDEBAR) as LoamDocumentsSidebar;
		sidebar.kernel = kernel;
		sidebar.host = shell;
		sidebar.addEventListener('focusout', (event) => {
			if (!part.hidden || event.relatedTarget) return;
			dropped.add(part);
			root?.addEventListener('focusin', () => dropped.delete(part), { capture: true, once: true });
		});
		part.prepend(sidebar);
	}
	part.setAttribute('heading', state.project?.name ?? 'Documents');
	if (empty) {
		empty.hidden = true;
		// Its own words again, after a failed load put the failure there (with a tab open).
		if (empty.getAttribute('message') === 'Could not load. Reload to try again.') {
			empty.setAttribute('message', '');
		}
	}
	void sidebar.show({ workspace: state.workspace.id, ...(project && { project }) });
	if (!documents) {
		const hadFocus = held?.matches(':focus-within');
		held?.remove();
		markToggles(shell, false);
		await syncInspector(shell, false, () => void syncDocuments(shell));
		if (hadFocus) focusMain(shell, main);
		return;
	}
	// Main: the editor area while the scope's editor state has tabs, and the list while it has none (5.1).
	const editor = await kernel.call<{ groups: Array<{ tabs: unknown[] }> }>('editor-get');
	const tabs = editor.data?.groups.some((group) => group.tabs.length > 0) ?? false;
	markToggles(shell, true, await syncInspector(shell, tabs, () => void syncDocuments(shell)));
	if (tabs) {
		// Focus on the list, as when a drawer closes back to one of its rows, goes to the editor in its place (5.8; #5558).
		const hadFocus = held?.matches(':focus-within');
		held?.remove();
		if (hadFocus) focusEditor(shell);
	} else {
		let section = held;
		if (!section) {
			section = shell.ownerDocument.createElement(SECTION) as LoamDocumentsSection;
			section.kernel = kernel;
			section.host = shell;
			if (!main.dataset.listReady) {
				main.dataset.listReady = '';
				main.$fastController.addStyles(mainWithList);
				// Focus that lands on main itself, as when the last tab closes, goes to the list's heading.
				main.addEventListener('focus', () =>
					main.querySelector<LoamDocumentsSection>(SECTION)?.focusHeading()
				);
			}
			main.append(section);
		}
		section.base = shell.base;
		section.workspace = state.workspace.id;
		const entering = !held;
		await section.read();
		if (entering && main.matches(':focus')) {
			await Updates.next();
			section.focusHeading();
		}
	}
	// The section declares the sidebar, and the inspector while the active tab's plugin has a type with one.
	await shell.readLayout();
}
