/**
 * @fileoverview Lazy tab menu for `loam-editor-group` (documents specification, 5.8; menus specification,
 * sections 5 and 6; D246–D249): loaded on first menu open so the `editor` chunk stays under its
 * ceiling while shell items open immediately once loaded.
 */

import { css } from '@lushly-dev/fast-element';
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import type { MenuEntryV1 } from '@lushly-dev/loam-sdk';
import {
	appendMenuAppGroup,
	cancelContextMenu,
	closeContextMenu,
	openContextMenu,
	runDocumentMenuEntry,
} from '../elements/context-menu.js';
import { deepFocus } from '../elements/whose-focus.js';
import type { EditorTabView, LoamEditorGroup } from './editor-group.js';

type MenuAction = 'pin' | 'close' | 'close-others' | 'beside' | 'new-group' | 'move' | 'copy';

const SHELL_ITEMS: ReadonlyArray<readonly [action: MenuAction, label: string]> = [
	['pin', 'Pin'],
	['close', 'Close'],
	['close-others', 'Close others'],
	['beside', 'Open beside'],
	['new-group', 'Move to a new group'],
	['move', 'Move to a project'],
	['copy', 'Copy for an agent'],
];

const styles = css`
	.menu {
		position-area: block-end span-inline-end;
		max-block-size: 65dvh;
		overflow: auto;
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
	.menu-separator {
		margin: var(--violet-space-stack-tight) var(--violet-space-inline-group);
		border-block-start: 1px solid var(--violet-color-border-subtle);
	}
	.menu-group {
		display: grid;
	}
	.menu-heading {
		padding-inline: var(--violet-space-inline-group);
		padding-block: var(--violet-space-stack-tight) var(--violet-space-inline-hairline);
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
	}
	@media (prefers-reduced-motion: reduce) {
		.menu {
			transition: none;
		}
	}
	@media (forced-colors: active) {
		.menu {
			border-color: CanvasText;
		}
		.menu-separator {
			border-block-start-color: CanvasText;
		}
		.menu-heading {
			color: CanvasText;
		}
	}
`;

export class TabMenu {
	readonly #group: LoamEditorGroup;
	readonly element: HTMLElement;
	#menuTab: EditorTabView | null = null;
	#menuFor: string | null = null;
	#returnTo: HTMLElement | null = null;
	#generation = 0;

	constructor(group: LoamEditorGroup) {
		this.#group = group;
		group.$fastController.addStyles(styles);
		const doc = group.ownerDocument;
		const menu = doc.createElement('div');
		menu.className = 'menu';
		menu.setAttribute('role', 'menu');
		menu.setAttribute('popover', 'auto');
		for (const [action, label] of SHELL_ITEMS) {
			const button = doc.createElement('button');
			button.className = 'quiet';
			button.type = 'button';
			button.setAttribute('role', 'menuitem');
			button.tabIndex = -1;
			button.dataset.action = action;
			button.textContent = label;
			menu.append(button);
		}
		menu.addEventListener('keydown', (event) => {
			if (!this.#keydown(event)) event.preventDefault();
		});
		menu.addEventListener('click', (event) => this.#click(event));
		menu.addEventListener('toggle', this.#onToggle);
		group.shadowRoot?.append(menu);
		this.element = menu;
	}

	dispose(): void {
		this.element.removeEventListener('toggle', this.#onToggle);
		this.#generation++;
		this.#menuFor = null;
		this.#returnTo = null;
		this.#menuTab = null;
		cancelContextMenu(this.element);
		this.element.remove();
	}

	#onToggle = (event: Event): void => {
		if ((event as ToggleEvent).newState !== 'closed' || this.#menuFor === null) return;
		this.#close(true);
	};

	#items(): HTMLButtonElement[] {
		return [...this.element.querySelectorAll<HTMLButtonElement>('button')].filter(
			(item) => !item.hidden
		);
	}

	#clearAppGroup(): void {
		for (const node of this.element.querySelectorAll('.menu-separator, .menu-group')) {
			node.remove();
		}
	}

	open(tab: EditorTabView, event: Event | undefined, origin?: HTMLElement | null): void {
		const item = this.#group.tabButton(tab.id)?.parentElement;
		if (!item) return;
		const active =
			origin !== undefined
				? origin
				: ((this.#group.shadowRoot?.activeElement as HTMLElement | null) ??
					deepFocus(this.#group.ownerDocument));
		const returnTo =
			event instanceof KeyboardEvent
				? null
				: active && this.element.contains(active)
					? (this.#returnTo ??
						(this.#menuFor !== null ? this.#group.tabButton(this.#menuFor) : null))
					: active;
		openContextMenu(this.element, item, '--loam-editor-tab', event, () => {
			const current = this.#group.tabs.find((each) => each.id === tab.id) ?? tab;
			this.#menuTab = current;
			this.#menuFor = current.id;
			const generation = ++this.#generation;
			this.#clearAppGroup();
			const pin = this.element.querySelector<HTMLButtonElement>('button[data-action="pin"]');
			if (pin) pin.textContent = current.pinned ? 'Unpin' : 'Pin';
			const beside = this.element.querySelector<HTMLButtonElement>('button[data-action="beside"]');
			if (beside) beside.hidden = this.#group.compact;
			// Named before focus enters it, so a screen reader hears whose actions they are.
			this.element.setAttribute('aria-label', `Actions for ${current.title}`);
			this.#returnTo = returnTo;
			this.#group.$emit('loam-tab-menu', current);
			if (this.#group.kernel) {
				void this.#appendAppGroup(this.#group.kernel, current.document, generation);
			}
			return this.#items()[0];
		});
	}

	async #appendAppGroup(kernel: LoamKernel, document: string, generation: number): Promise<void> {
		const res = await kernel.call<{ entries: MenuEntryV1[] }>('menu-list', {
			place: 'document',
			document,
		});
		if (
			generation !== this.#generation ||
			this.#menuFor === null ||
			!this.element.matches(':popover-open')
		)
			return;
		if (!res.success) {
			console.error(res.error);
			return;
		}
		const entries = res.data?.entries ?? [];
		if (entries.length === 0) return;
		this.#clearAppGroup();
		// Appended without moving focus (menus spec §6 change 1, M-8).
		appendMenuAppGroup(this.element, entries, (entry) => this.#chooseEntry(entry.id), 'quiet');
	}

	#chooseEntry(entry: string): void {
		const tab = this.#menuTab;
		this.#close();
		if (!tab) return;
		this.#group.press({
			action: 'menu-entry',
			tab: tab.id,
			view: tab,
			entry,
		});
	}

	reconcile(live: ReadonlySet<string>): void {
		if (this.#menuFor !== null && !live.has(this.#menuFor)) {
			// Invoker tab closed: focus that was in the menu goes to this group's active tab or the area (menus spec §6, M-22).
			this.#returnTo = null;
			this.#close(true);
		}
	}

	#close(onlyIfLost = false): void {
		const tab = this.#menuFor;
		const back = this.#returnTo;
		this.#generation++;
		this.#menuFor = null;
		this.#returnTo = null;
		this.#clearAppGroup();
		const tabs = [this.#group, ...(this.#group.parentElement?.children ?? [])].map(
			(group) =>
				group.shadowRoot?.querySelector<HTMLElement>('.tab[aria-selected="true"]') ??
				group.shadowRoot?.querySelector<HTMLElement>('.tab')
		);
		closeContextMenu(
			this.element,
			[back, tab ? this.#group.tabButton(tab) : null, ...tabs],
			onlyIfLost
		);
	}

	#keydown(event: KeyboardEvent): boolean {
		const items = this.#items();
		const at = items.indexOf(this.#group.shadowRoot?.activeElement as HTMLButtonElement);
		const move = (to: number) => items[(to + items.length) % items.length]?.focus();
		if (event.key === 'ArrowDown') move(at + 1);
		else if (event.key === 'ArrowUp') move(at - 1);
		else if (event.key === 'Home') move(0);
		else if (event.key === 'End') move(items.length - 1);
		else if (event.key === 'Escape') this.#close();
		else if (event.key === 'Tab') {
			// Tab moves on, as APG's menu has it: to the next stop after the tab, its editor; Shift+Tab to the tab.
			const frame = this.#group.querySelector<HTMLElement & { focusEditor(): void }>(
				'loam-editor-frame:not([hidden])'
			);
			if (!event.shiftKey && frame) {
				this.element.hidePopover();
				frame.focusEditor();
				if (frame.matches(':focus-within')) {
					this.#generation++;
					this.#menuFor = null;
					this.#returnTo = null;
					this.#clearAppGroup();
					return false;
				}
			}
			this.#returnTo = null;
			this.#close();
		} else return true;
		return false;
	}

	#click(event: Event): void {
		const button = (event.target as Element | null)?.closest<HTMLButtonElement>('button');
		if (!button || button.dataset.menuEntry) return;
		const tab = this.#menuTab;
		const action = button.dataset.action as MenuAction | undefined;
		if (!action) return;
		this.#close();
		if (!tab) return;
		this.#group.markChosen(tab.id);
		this.#group.press({
			action: action === 'pin' && tab.pinned ? 'unpin' : action,
			tab: tab.id,
			view: tab,
		});
	}
}

export { runDocumentMenuEntry as runTabMenuEntry };
