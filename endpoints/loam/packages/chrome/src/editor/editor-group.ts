/**
 * @fileoverview `loam-editor-group`: one column of the editor area (documents specification, 5.8), a
 * hand-written `role="tablist"`, not `violet-tabs`, whose fixed trigger and panel pairing does not fit a
 * closable tab, and one tab panel holding the active tab's frame, slotted. Each tab is a `button` with
 * `role="tab"`: its icon, its title, `(preview)` and its unsaved mark in its name. Its close and menu buttons
 * are siblings of it, with `tabindex="-1"` and `aria-hidden`: a button inside a `tablist` fails axe's
 * `aria-required-children`, and inside a `tab` its `nested-interactive`, so the keyboard reaches both
 * actions from the tab itself, Delete closing it and Shift+F10 or the context-menu key opening its menu,
 * which `aria-keyshortcuts` names and the tab's description says; a press on either keeps focus where it
 * was. Arrow keys, Home and End move and activate, focus staying in the strip;
 * Enter or Space activates and moves focus to the editor. A press is an event, and the editor area runs the
 * command. The tabs are built with the DOM API, by id, so a tab keeps its button and its focus across
 * renders, and FAST's `repeat` stays out of this chunk, where it would part a shared chunk (2.4).
 */

import { attr, css, FASTElement, html, observable } from '@lushly-dev/fast-element';

import { cancelContextMenu, closeContextMenu, openContextMenu } from '../elements/events.js';
import { quietButton } from '../elements/styles.js';
import { deepFocus } from '../elements/whose-focus.js';

/** One tab as the strip shows it. */
export interface EditorTabView {
	id: string;
	document: string;
	title: string;
	dirty: boolean;
	pinned: boolean;
	preview: boolean;
	active: boolean;
	/** The type's icon, from `ICONS_V1` (5.8); `system/document` when the type is unavailable. */
	icon?: string;
}

/** What a press asks for: the editor area runs it. */
export interface EditorGroupAction {
	action:
		| 'activate'
		| 'close'
		| 'pin'
		| 'unpin'
		| 'close-others'
		| 'beside'
		| 'new-group'
		| 'move'
		| 'copy';
	tab: string;
	/** The tab as its menu showed it, for what is chosen there. */
	view?: EditorTabView;
	/** Enter or Space: focus goes to the editor once the tab is active. */
	focus?: boolean;
}

export const EDITOR_GROUP_EVENT = 'loam-editor-group-action';

/** A tab's accessible name: its title, then what its look says (5.3, 5.8). */
export const tabName = (tab: EditorTabView): string =>
	`${tab.title}${tab.preview ? ' (preview)' : ''}${tab.pinned ? ', pinned' : ''}${tab.dirty ? ', unsaved' : ''}`;

type MenuAction = 'pin' | 'close' | 'close-others' | 'beside' | 'new-group' | 'move' | 'copy';

/** An item of a tab's menu whose words never change. */
const item = (action: MenuAction, words: string) =>
	html.partial(
		`<button class="quiet" type="button" role="menuitem" tabindex="-1" data-action="${action}">${words}</button>`
	);

const template = html<LoamEditorGroup>`
	<span id="keys" hidden
		>${(x) => (x.mac ? 'Delete or Backspace closes the tab.' : 'Delete closes the tab.')} Shift+F10 opens its
		menu.</span
	>
	<div class="strip" part="strip" @wheel="${(x, c) => x.scrollTabs(c.event as WheelEvent)}">
		<div class="tabs" role="tablist" aria-label="${(x) => x.label}"></div>
	</div>
	<div
		class="panel"
		id="panel"
		role="tabpanel"
		aria-labelledby="${(x) => (x.activeTab ? `tab-${x.activeTab.id}` : null)}"
		aria-label="${(x) => (x.activeTab ? null : x.label)}"
	>
		<slot></slot>
	</div>
	<div class="menu" role="menu" popover="auto"
		@keydown="${(x, c) => x.menuKeydown(c.event as KeyboardEvent)}"
		@click="${(x, c) => x.choose((c.event.target as HTMLElement).dataset.action as MenuAction)}"
	>
		<button class="quiet" type="button" role="menuitem" tabindex="-1" data-action="pin">${(x) => (x.menuTab?.pinned ? 'Unpin' : 'Pin')}</button>
		${item('close', 'Close')}
		${item('close-others', 'Close others')}
		<button class="quiet" type="button" role="menuitem" tabindex="-1" data-action="beside" ?hidden="${(x) => x.compact}">Open beside</button>
		${item('new-group', 'Move to a new group')}
		${item('move', 'Move to a project')}
		${item('copy', 'Copy for an agent')}
	</div>
`;

const styles = css`
	:host {
		position: relative;
		display: flex;
		flex-direction: column;
		min-inline-size: 0;
		min-block-size: 0;
		background: var(--violet-color-surface-page);
	}
	:host([hidden]),
	[hidden] {
		display: none;
	}
	.strip {
		flex: none;
		overflow-x: auto;
		box-sizing: border-box;
		scrollbar-width: none;
		background: var(--violet-color-surface-subtle);
	}
	.tabs {
		display: flex;
		inline-size: max-content;
		min-block-size: 100%;
	}
	.item {
		position: relative;
		display: inline-flex;
		align-items: center;
		gap: var(--violet-space-inline-hairline);
		padding-inline-end: var(--violet-space-inline-tight);
	}
	.item:not(:last-child):not(:has([aria-selected='true'])):not(:has(+ .item [aria-selected='true']))::before {
		content: '';
		position: absolute;
		inset-inline-end: 0;
		block-size: var(--violet-type-label-line);
		border-inline-end: 1px solid var(--violet-color-border-subtle);
	}
	.item:has([aria-selected='true']) {
		background: var(--violet-color-surface-page);
	}
	/* The selected tab's mark is a bar on its block-end edge, never its color alone. */
	.item:has([aria-selected='true'])::after {
		content: '';
		position: absolute;
		inset-inline: 0;
		inset-block-end: 0;
		block-size: var(--violet-space-inline-hairline);
		background: var(--violet-color-control-selected-foreground);
	}
	.tab[aria-selected='true'] {
		color: var(--violet-color-text-primary);
		font-weight: var(--violet-weight-semibold);
	}
	.tab {
		align-self: stretch;
		justify-content: start;
		max-inline-size: calc(var(--violet-shell-size-sidebar-default) * 0.8);
		padding-inline-end: var(--violet-space-inline-hairline);
	}
	.close, .more {
		--violet-icon-size: var(--violet-type-label-size);
		padding: 0;
		min-inline-size: var(--violet-size-target-compact);
		min-block-size: var(--violet-size-target-compact);
	}
	@media (hover: hover) and (pointer: fine) {
		.item:not(:hover, :focus-within, :has([aria-selected='true'])) :is(.close, .more) {
			visibility: hidden;
		}
	}
	.icon, .dirty {
		flex: none;
		--violet-icon-size: var(--violet-type-label-line);
	}
	.title {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* A preview tab's title is italic, and its name says "(preview)" too (5.3). */
	.tab[data-preview] .title {
		font-style: italic;
	}
	.dirty {
		background: var(--violet-color-control-selected-foreground);
		inline-size: var(--violet-space-inline-tight);
		block-size: var(--violet-space-inline-tight);
		border-radius: 50%;
	}
	.panel {
		position: relative;
		display: flex;
		flex: 1 1 auto;
		min-block-size: 0;
		flex-direction: column;
	}
	.menu {
		position-area: block-end span-inline-end;
		margin: 0;
		padding: var(--violet-space-inline-hairline);
		border: 1px solid transparent;
		border-radius: var(--violet-radius-floating);
		background: var(--violet-color-surface-floating);
		box-shadow: var(--violet-shadow-floating);
		color: var(--violet-color-text-primary);
		opacity: 1;
		transition: opacity var(--violet-duration-fast) var(--violet-easing-standard);
	}
	.menu:popover-open {
		display: grid;
	}
	.menu button {
		justify-content: start;
		padding-inline: var(--violet-space-inline-group);
		color: var(--violet-color-text-primary);
	}
	@media (prefers-reduced-motion: reduce) {
		.menu {
			transition: none;
		}
	}
	@media (forced-colors: active) {
		:host,
		.strip,
		.item {
			background: Canvas;
			color: CanvasText;
			border-color: CanvasText;
		}
		.dirty, .item:has([aria-selected='true'])::after {
			forced-color-adjust: none;
			background: Highlight;
		}
		.menu {
			border-color: CanvasText;
		}
	}
`;

export class LoamEditorGroup extends FASTElement {
	declare tabs: EditorTabView[];
	declare label: string;
	/** The compact class: the menu has no `Open beside` (5.2). */
	declare compact: boolean;
	declare menuTab: EditorTabView | null;
	/** The group's id in the editor state. */
	group = '';
	/** Command is `Mod` here, and the key labelled delete sends Backspace, which closes a tab too. */
	declare mac: boolean;
	#menuFor: string | null = null;
	/** Where focus goes when the menu closes: the element that had it when a pointer opened it, or the tab. */
	#returnTo: HTMLElement | null = null;
	/** The tab whose menu's action the next render shows: a pin moves it, and it stays in view (#5558). */
	#chosen: string | null = null;

	constructor() {
		super();
		this.tabs = [];
		this.label = 'Documents';
		this.compact = false;
		this.menuTab = null;
		this.mac = false;
	}

	/** The tab menu, by query: the `ref` directive would part a chunk of first paint (2.4). */
	get menu(): HTMLElement {
		return this.shadowRoot?.querySelector('.menu') as HTMLElement;
	}

	tabsChanged(): void {
		if (this.$fastController.isConnected) this.#renderTabs();
	}

	#stripSize?: ResizeObserver;

	/** A standard mouse wheel can reach off-screen tabs. Let trackpads and zoom work natively. */
	scrollTabs(event: WheelEvent): boolean {
		const strip = event.currentTarget as HTMLElement;
		if (event.ctrlKey || event.shiftKey || event.deltaX || strip.scrollWidth <= strip.clientWidth)
			return true;
		const before = strip.scrollLeft;
		const direction = getComputedStyle(strip).direction === 'rtl' ? -1 : 1;
		strip.scrollLeft += direction * event.deltaY * (event.deltaMode ? strip.clientHeight : 1);
		return strip.scrollLeft === before;
	}

	/** Reveal the whole item, the active tab's by default, with its close and menu actions, without moving the editor. */
	#reveal(
		item = this.shadowRoot?.querySelector('.tab[aria-selected="true"]')?.parentElement
	): void {
		const strip = item?.closest('.strip');
		if (!strip) return;
		const view = strip.getBoundingClientRect();
		const tab = (item as Element).getBoundingClientRect();
		strip.scrollLeft += Math.min(0, tab.left - view.left) || Math.max(0, tab.right - view.right);
	}

	override connectedCallback(): void {
		super.connectedCallback();
		this.#renderTabs();
		this.#stripSize = new ResizeObserver(() => this.#reveal());
		this.#stripSize.observe(this.shadowRoot?.querySelector('.strip') as Element);
		// A light dismiss, a press outside the menu: focus goes back to its tab, as Escape takes it.
		this.menu.addEventListener('toggle', this.#onToggle);
	}

	/**
	 * Moved by `moveBefore`, it keeps its state: without this, the move falls back to a disconnect and a
	 * connect, which would end its view (5.6; the re-check's N-B1).
	 */
	connectedMoveCallback(): void {}

	override disconnectedCallback(): void {
		this.#stripSize?.disconnect();
		this.menu?.removeEventListener('toggle', this.#onToggle);
		this.#menuFor = null;
		this.#returnTo = null;
		cancelContextMenu(this.menu);
		super.disconnectedCallback();
	}

	#onToggle = (event: Event): void => {
		if ((event as ToggleEvent).newState !== 'closed' || this.#menuFor === null) return;
		this.#closeMenu(true);
	};

	/**
	 * Close the menu, and focus goes back where it was: to the element that had it when a pointer opened the
	 * menu, or to the tab, then another visible tab, then the section's heading (5.8, #6137).
	 */
	#closeMenu(onlyIfLost = false): void {
		const tab = this.#menuFor;
		const back = this.#returnTo;
		this.#menuFor = null;
		this.#returnTo = null;
		const tabs = [this, ...(this.parentElement?.children ?? [])].map(
			(group) =>
				group.shadowRoot?.querySelector<HTMLElement>('.tab[aria-selected="true"]') ??
				group.shadowRoot?.querySelector<HTMLElement>('.tab')
		);
		closeContextMenu(this.menu, [back, tab ? this.tabButton(tab) : null, ...tabs], onlyIfLost);
	}

	/** Each tab's item, made once by id and updated in place, in the state's order. */
	#renderTabs(): void {
		const list = this.shadowRoot?.querySelector('.tabs');
		if (!list) return;
		const previous = list.querySelector('[aria-selected="true"]');
		const kept = new Map(
			[...list.children].map((item) => [
				(item as HTMLElement).dataset.tab as string,
				item as HTMLElement,
			])
		);
		const doc = this.ownerDocument;
		const button = (className: string, text: string) => {
			const made = doc.createElement('button');
			made.type = 'button';
			made.className = `quiet ${className}`;
			made.textContent = text;
			return made;
		};
		// Gone items first, so none sits between a kept one and its place; then a kept item moved keeps focus, which
		// `insertBefore` would drop to the page (`moveBefore` keeps it where the browser has it).
		const live = new Set(this.tabs.map((tab) => tab.id));
		for (const [id, item] of kept) {
			if (live.has(id)) continue;
			item.remove();
			kept.delete(id);
		}
		const focused = this.shadowRoot?.activeElement as HTMLElement | null;
		const move = (list as Element & { moveBefore?: (node: Node, child: Node | null) => void })
			.moveBefore;
		this.tabs.forEach((tab, index) => {
			let item = kept.get(tab.id);
			const existing = item !== undefined;
			kept.delete(tab.id);
			if (!item) {
				item = doc.createElement('span');
				item.className = 'item';
				item.dataset.tab = tab.id;
				const main = button('tab', '');
				main.id = `tab-${tab.id}`;
				main.dataset.tab = tab.id;
				main.setAttribute('role', 'tab');
				const icon = doc.createElement('violet-icon');
				icon.className = 'icon';
				icon.setAttribute('decorative', '');
				const title = doc.createElement('span');
				title.className = 'title';
				const dirty = doc.createElement('span');
				dirty.className = 'dirty';
				main.append(icon, title, dirty);
				main.setAttribute('aria-describedby', 'keys');
				const close = button('close', '');
				const mark = doc.createElement('violet-icon');
				mark.setAttribute('icon', 'system/close');
				mark.setAttribute('decorative', '');
				close.append(mark);
				const more = button('more', '⋯');
				for (const each of [close, more]) {
					// For the pointer alone: hidden from assistive technology, out of the Tab order, and never
					// focused, as a press on a `tabindex="-1"` button would otherwise focus it.
					each.tabIndex = -1;
					each.setAttribute('aria-hidden', 'true');
					each.addEventListener('mousedown', (event) => event.preventDefault());
				}
				const id = tab.id;
				const current = () => this.tabs.find((each) => each.id === id) as EditorTabView;
				main.addEventListener('click', () => this.press({ action: 'activate', tab: id }));
				main.addEventListener('keydown', (event) => {
					if (!this.keydown(current(), event)) event.preventDefault();
				});
				main.addEventListener('contextmenu', (event) => this.openMenu(current(), event));
				close.addEventListener('click', () => this.press({ action: 'close', tab: id }));
				more.addEventListener('click', (event) => this.openMenu(current(), event));
				item.append(main, close, more);
			}
			const [main, close, more] = item.children as unknown as HTMLElement[];
			main?.setAttribute(
				'aria-keyshortcuts',
				this.mac ? 'Delete Backspace Shift+F10' : 'Delete Shift+F10'
			);
			main?.querySelector('.icon')?.setAttribute('icon', tab.icon ?? 'system/document');
			const title = main?.querySelector('.title') as HTMLElement;
			const dirty = main?.querySelector('.dirty') as HTMLElement;
			title.textContent = tab.title;
			dirty.hidden = !tab.dirty;
			main?.setAttribute('aria-selected', tab.active ? 'true' : 'false');
			main?.setAttribute('aria-label', tabName(tab));
			if (tab.active) main?.setAttribute('aria-controls', 'panel');
			else main?.removeAttribute('aria-controls');
			main?.toggleAttribute('data-preview', tab.preview);
			if (main) main.tabIndex = tab.active ? 0 : -1;
			close?.setAttribute('title', `Close ${tab.title}`);
			more?.setAttribute('title', `More for ${tab.title}`);
			const at = list.children[index] ?? null;
			if (at === item) return;
			if (existing && move) move.call(list, item, at);
			else list.insertBefore(item, at);
			// Moved, as a pin moves it: the active tab stays in view, and so does one the person pinned from its menu,
			// which they had scrolled to (#5558). Another's pin of an inactive tab scrolls nothing.
			if (tab.active || tab.id === this.#chosen) this.#reveal(item);
		});
		this.#chosen = null;
		if (this.#menuFor !== null && this.tabs.length === 0) this.#closeMenu(true);
		else if (focused?.isConnected && this.shadowRoot?.activeElement !== focused) {
			focused.focus({ preventScroll: true });
		}
		if (previous !== list.querySelector('[aria-selected="true"]')) this.#reveal();
	}

	get activeTab(): EditorTabView | undefined {
		return this.tabs.find((tab) => tab.active);
	}

	press(action: EditorGroupAction): void {
		this.dispatchEvent(
			new CustomEvent(EDITOR_GROUP_EVENT, {
				detail: { ...action, group: this.group },
				bubbles: true,
				composed: true,
			})
		);
	}

	/** The tab button for `tab`, to focus it once the strip has rendered. */
	tabButton(tab: string): HTMLButtonElement | null {
		return (
			this.shadowRoot?.querySelector<HTMLButtonElement>(
				`button.tab[data-tab="${CSS.escape(tab)}"]`
			) ?? null
		);
	}

	keydown(tab: EditorTabView, event: KeyboardEvent): boolean {
		const index = this.tabs.indexOf(tab);
		const step = (to: number) => {
			const target = this.tabs[(to + this.tabs.length) % this.tabs.length];
			if (target) this.press({ action: 'activate', tab: target.id });
		};
		switch (event.key) {
			case 'ArrowRight':
			case 'ArrowLeft': {
				const back = event.key === 'ArrowLeft';
				step(index + ((getComputedStyle(this).direction === 'rtl') === back ? 1 : -1));
				return false;
			}
			case 'Home':
				step(0);
				return false;
			case 'End':
				step(this.tabs.length - 1);
				return false;
			case 'Enter':
			case ' ':
				this.press({ action: 'activate', tab: tab.id, focus: true });
				return false;
			case 'Backspace':
			case 'Delete':
				if (event.key === 'Backspace' && !this.mac) return true;
				this.press({ action: 'close', tab: tab.id });
				return false;
			case 'ContextMenu':
			case 'F10':
				return (event.key === 'F10' && !event.shiftKey) || this.openMenu(tab, event);
			default:
				return true;
		}
	}

	/** The tab's menu, anchored to it by CSS anchor positioning, set through CSSOM (design.md). */
	openMenu(tab: EditorTabView, event: Event): boolean {
		event.preventDefault();
		const item = this.tabButton(tab.id)?.parentElement;
		if (!item) return false;
		// A pointer's menu gives focus back to what had it; the keyboard's, to the tab (APG Menu Button).
		const active =
			(this.shadowRoot?.activeElement as HTMLElement | null) ?? deepFocus(this.ownerDocument);
		const returnTo =
			event instanceof KeyboardEvent
				? null
				: active && this.menu.contains(active)
					? (this.#returnTo ?? (this.#menuFor !== null ? this.tabButton(this.#menuFor) : null))
					: active;
		openContextMenu(this.menu, item, '--loam-editor-tab', event, () => {
			const current = this.tabs.find((each) => each.id === tab.id) ?? tab;
			this.menuTab = current;
			this.#menuFor = current.id;
			// Named before focus enters it, so a screen reader hears whose actions they are.
			this.menu.ariaLabel = `Actions for ${current.title}`;
			this.#returnTo = returnTo;
			this.$emit('loam-tab-menu', current);
			return this.#items()[0];
		});
		return false;
	}

	#items(): HTMLButtonElement[] {
		return [...this.menu.querySelectorAll<HTMLButtonElement>('button')].filter(
			(item) => !item.hidden
		);
	}

	menuKeydown(event: KeyboardEvent): boolean {
		const items = this.#items();
		const at = items.indexOf(this.shadowRoot?.activeElement as HTMLButtonElement);
		const move = (to: number) => items[(to + items.length) % items.length]?.focus();
		if (event.key === 'ArrowDown') move(at + 1);
		else if (event.key === 'ArrowUp') move(at - 1);
		else if (event.key === 'Home') move(0);
		else if (event.key === 'End') move(items.length - 1);
		else if (event.key === 'Escape') this.#closeMenu();
		else if (event.key === 'Tab') {
			// Tab moves on, as APG's menu has it: to the next stop after the tab, its editor; Shift+Tab to the tab.
			const frame = this.querySelector<HTMLElement & { focusEditor(): void }>(
				'loam-editor-frame:not([hidden])'
			);
			if (!event.shiftKey && frame) {
				this.menu.hidePopover();
				frame.focusEditor();
				if (frame.matches(':focus-within')) {
					this.#menuFor = null;
					this.#returnTo = null;
					return false;
				}
			}
			this.#returnTo = null;
			this.#closeMenu();
		} else return true;
		return false;
	}

	/** The item pressed, or undefined for a press between two of them. */
	choose(action: MenuAction | undefined): void {
		if (!action) return;
		const tab = this.menuTab;
		this.#closeMenu();
		if (!tab) return;
		this.#chosen = tab.id;
		this.press({
			action: action === 'pin' && tab.pinned ? 'unpin' : action,
			tab: tab.id,
			view: tab,
		});
	}
}
observable(LoamEditorGroup.prototype, 'tabs');
attr(LoamEditorGroup.prototype, 'label');
attr({ mode: 'boolean' })(LoamEditorGroup.prototype, 'compact');
observable(LoamEditorGroup.prototype, 'menuTab');
observable(LoamEditorGroup.prototype, 'mac');

export const editorGroupDefinition = {
	name: 'loam-editor-group',
	template,
	styles: [quietButton, styles],
} as const;
