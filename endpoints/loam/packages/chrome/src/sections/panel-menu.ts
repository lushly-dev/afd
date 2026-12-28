/**
 * @fileoverview The menus of the project panel's rows (documents specification, 8.1; #6078), loaded once the panel shows, or
 * by the first that is asked for: what each row offers, and how they look. The `More` button is on the row the pointer or
 * the keyboard is on, so a list of names stays one, and takes no width from the other names. Without a pointer that hovers
 * it is on every row.
 *
 * APG's menu: focus goes to its first item, and back to the row as it closes, or with that gone, near it, unless the person
 * has put it elsewhere (#6137). `panel-actions.ts` does what is chosen.
 */

import { css } from '@lushly-dev/fast-element';
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import type { DocumentRecordV1, MenuEntryV1 } from '@lushly-dev/loam-sdk';
import {
	appendMenuAppGroup,
	closeContextMenu,
	openContextMenu,
	runDocumentMenuEntry,
} from '../elements/context-menu.js';
import { CHANGES, type ChangeV1, changesOf, comesBack, isKept } from './connected-can.js';
import type { Held, LoamDocumentsSidebar, Shown } from './documents-sidebar.js';
import { el } from './dom.js';

const styles = css`
	.more {
		min-inline-size: var(--violet-size-target-compact);
		min-block-size: var(--violet-size-target-compact);
		padding: 0;
		border: 0;
		border-radius: var(--violet-radius-inset);
		background: transparent;
		color: var(--violet-color-text-secondary);
		font: inherit;
		cursor: pointer;
		opacity: 1;
	}
	@media (hover: hover) {
		violet-tree-item:not(:hover, :focus) > .more,
		violet-tree-item:not(:focus):has(violet-tree-item:hover) > .more {
			margin-inline-start: calc(-1 * var(--violet-size-target-compact));
			opacity: 0;
		}
	}
	.more:hover {
		background: var(--violet-color-action-secondary-hover);
		color: var(--violet-color-text-primary);
	}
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
	}
	.menu:popover-open {
		display: grid;
	}
	.menu button {
		min-block-size: var(--violet-size-target-natural);
		padding-inline: var(--violet-space-inline-group);
		border: 0;
		border-radius: var(--violet-radius-control);
		background: transparent;
		color: var(--violet-color-text-primary);
		font: inherit;
		text-align: start;
		cursor: pointer;
	}
	.menu button:hover {
		background: var(--violet-color-surface-subtle);
	}
	.menu button:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: calc(-1 * var(--violet-shell-size-focus));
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
	@media (forced-colors: active) {
		.menu button:focus-visible {
			outline-color: Highlight;
		}
		.menu {
			border-color: CanvasText;
		}
		.menu-separator {
			border-block-start-color: CanvasText;
		}
		.menu-heading {
			color: CanvasText;
		}
		.more,
		.menu button {
			color: ButtonText;
		}
	}
`;

const LABELS: Readonly<Record<string, string>> = {
	beside: 'Open beside',
	rename: 'Rename',
	put: 'Put in a folder',
	move: 'Move to a project',
	links: 'Links',
	trash: 'Trash',
	restore: 'Restore',
	delete: CHANGES.delete,
	page: 'Show on the project’s page',
	unpage: 'Take off the project’s page',
	remove: 'Remove folder',
};

export class PanelMenu {
	readonly #panel: LoamDocumentsSidebar;
	readonly #menu: HTMLElement;
	/** The row it is open for, as it was then: what is chosen is about that one, and focus goes near it if it goes meanwhile. */
	#held: Held | undefined;
	/** Monotonic counter guarding async `menu-list` answers against stale or closed menus. */
	#generation = 0;

	constructor(panel: LoamDocumentsSidebar) {
		const { tree } = panel;
		this.#panel = panel;
		tree.$fastController.addStyles(styles);
		this.#menu = el('div', { class: 'menu', role: 'menu', popover: 'auto' });
		tree.shadowRoot?.append(this.#menu);
		this.#menu.addEventListener('keydown', (event) => this.#key(event));
		this.#menu.addEventListener('toggle', (event) => {
			// A light dismiss.
			if ((event as ToggleEvent).newState === 'closed') this.#close(true);
		});
	}

	/** What the row offers now, with what its app does with the document, where one keeps it. */
	#actions({ shown, scope }: Held, changes: readonly string[]): string[] {
		const { archived, host } = this.#panel;
		let actions: string[] = [];
		if (shown?.kind === 'folder')
			actions = ['rename', shown.folder.onPage === false ? 'page' : 'unpage', 'remove'];
		else if (shown?.kind === 'doc') {
			const { source, status } = shown.record;
			actions =
				status === 'trashed'
					? [...(comesBack(shown.record) ? ['restore'] : []), 'links']
					: [
							// None in the compact class (5.2), read as the menu opens, so a resize since counts (#5558).
							...(host?.presentation.layoutClass === 'compact' ? [] : ['beside']),
							'rename',
							...(scope?.project ? ['put'] : []),
							'move',
							'links',
							'trash',
						];
			// Its app has the title and the document (D263), and changes them (D271): only one the app has no longer is Loam's
			// own to put in the trash.
			if (source && status !== 'trashed')
				actions = [
					...actions.filter(
						(action) =>
							/^(beside|put|links)$/.test(action) ||
							(action === 'trash' && source.goneAt !== null) ||
							(action === 'rename' && changes.includes(action))
					),
					...changes.filter((action) => action !== 'rename'),
				];
		}
		return actions.filter((action) => !archived || action === 'beside' || action === 'links');
	}

	/** Open the menu of the row `id`, once the button is let go of, while `goesOn`: on its row as it is then, if made again. */
	async open(
		id: string,
		pressed: HTMLElement,
		event: Event | undefined,
		goesOn: () => boolean
	): Promise<void> {
		const { tree } = this.#panel;
		let press = event;
		let changes: string[] = [];
		const { shown } = this.#panel.hold(id);
		const call = this.#panel.kernel?.personCall();
		if (call && shown?.kind === 'doc' && isKept(shown.record)) {
			// A button let go of while its app's part is read is waited for no more (#5789).
			const read = new AbortController();
			window.addEventListener(
				'pointerup',
				() => {
					press = undefined;
				},
				{ capture: true, signal: read.signal }
			);
			changes = await changesOf(call, shown.record);
			read.abort();
			if (!goesOn()) return;
		}
		const anchor = () => (pressed.isConnected ? pressed : tree.row(id));
		openContextMenu(this.#menu, anchor, '--loam-tree-menu', press, () => {
			if (!goesOn()) return false;
			const held = this.#panel.hold(id);
			const kept = held.shown?.kind === 'doc' && isKept(held.shown.record);
			const items = this.#actions(held, kept ? changes : []).map((action) => {
				const item = el(
					'button',
					{ type: 'button', role: 'menuitem', tabindex: '-1' },
					(kept && CHANGES[action as ChangeV1]) || (LABELS[action] as string)
				);
				item.dataset.action = action;
				item.addEventListener('click', () => this.#choose(held, action));
				return item;
			});
			if (items.length === 0) return false;
			this.#held = held;
			const generation = ++this.#generation;
			// Named before focus enters it, so a screen reader hears whose actions they are.
			this.#menu.setAttribute('aria-label', `Actions for ${tree.find(id)?.title ?? ''}`);
			this.#menu.replaceChildren(...items);
			if (held.shown?.kind === 'doc' && held.shown.record.status === 'active') {
				void this.#appendAppGroup(held, held.shown.record.id, generation);
			}
			return items[0];
		});
	}

	async #appendAppGroup(held: Held, document: string, generation: number): Promise<void> {
		const { kernel } = this.#panel;
		if (!kernel) return;
		const res = await kernel.call<{ entries: MenuEntryV1[] }>('menu-list', {
			place: 'document',
			document,
		});
		if (!res.success) {
			console.error(res.error);
			return;
		}
		const entries = res.data?.entries ?? [];
		if (
			generation !== this.#generation ||
			this.#held !== held ||
			!this.#menu.matches(':popover-open') ||
			entries.length === 0
		)
			return;
		// Appended without moving focus (menus spec §6 change 1, M-8).
		appendMenuAppGroup(this.#menu, entries, (entry) => this.#chooseEntry(held, entry));
	}

	#choose(held: Held, action: string): void {
		this.#close();
		void this.#panel.act(held, action);
	}

	#chooseEntry(held: Held, entry: MenuEntryV1): void {
		this.#close();
		if (held.scope !== this.#panel.scope || !this.#panel.kernel) return;
		void runDocumentMenuEntry(this.#panel.kernel, entry.input.document, entry.id);
	}

	#key(event: KeyboardEvent): void {
		const items = [...this.#menu.querySelectorAll<HTMLElement>('button[role="menuitem"]')];
		const at = items.indexOf(event.target as HTMLElement);
		const go = (index: number) => items[(index + items.length) % items.length]?.focus();
		const { key } = event;
		if (key === 'ArrowDown') go(at + 1);
		else if (key === 'ArrowUp') go(at - 1);
		else if (key === 'Home') go(0);
		else if (key === 'End') go(-1);
		else if (key === 'Escape' || key === 'Tab') this.#close();
		else return;
		// Tab moves on from the row, so focus leaves the tree in the Tab order rather than landing on the page. With no row left
		// to go back to, it stays where closing put it.
		if (key !== 'Tab' || !this.#panel.tree.tree.matches(':focus-within')) event.preventDefault();
	}

	/**
	 * Close it; focus goes back to its row, or with that gone, near it, or with no row left, to the section's heading. With
	 * `onlyIfLost`, not from where the person has put it since.
	 */
	#close(onlyIfLost = false, near = this.#held?.near): void {
		this.#generation++;
		if (!near) return;
		this.#held = undefined;
		closeContextMenu(this.#menu, [this.#panel.tree.first(near)], onlyIfLost);
	}

	/**
	 * Before the list shows what it read: where the row that has focus went, or the one this is open for, since that may be a
	 * folder that is closed. Then focus goes to the folder.
	 */
	async follow(kernel: LoamKernel, rows: ReadonlyMap<string, Shown>): Promise<void> {
		const { tree } = this.#panel;
		for (const id of new Set([tree.focusedRow, this.#held?.id])) {
			const was = rows.get(id ?? '');
			if (!id || was?.kind !== 'doc') continue;
			const { data } = await kernel.call<DocumentRecordV1>('document-get', {
				document: was.record.id,
			});
			if (data && data.part !== was.record.part) tree.went.set(id, `folder:${data.part}`);
		}
	}

	/** Its row's project or person has gone, and it goes with them, if it is open. */
	hide(): void {
		if (this.#held) this.#close(true, []);
	}
}
