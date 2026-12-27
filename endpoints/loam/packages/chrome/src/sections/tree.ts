/**
 * @fileoverview `loam-tree` (phase 2 specification, 7.2 and 7.4; documents specification, 8.1): a tree over
 * `violet-tree`, as `loam-list` is over the listbox, with the same loading, empty and error states. It is an
 * app's `tree` sidebar, in place of `loam-list`'s indented rows, and the documents section's sidebar. APG's
 * tree view pattern is `violet-tree`'s: one Tab stop, Up and Down, Right to open or enter, Left to close or
 * leave, Home, End and type-ahead, Enter or Space to choose. A press makes the pressed row active at
 * `mousedown`, so nothing moves a row out from under the pointer (#712); `violet-tree` was read and tested
 * for that fault and does not have it.
 *
 * Its rows are built with the DOM API, by id, and updated in place, so a re-read keeps focus; every title is
 * text, never markup. A choice is `LIST_SELECT_EVENT`, as a list's, with how it was made: a press, or Enter.
 * With `menu` set, each row that has one has a pointer's `More` button, which is for the pointer alone, and
 * Shift+F10 or the context-menu key on the row, which `aria-keyshortcuts` names; what opens is the owner's
 * (`panel-menu.ts`). A row that leaves while focused hands focus on, by the one rule of `near`. Its chunk is the
 * `documents` chunk's, which an app's tree sidebar loads too.
 */

import { attr, css, FASTElement, html, observable, Updates } from '@lushly-dev/fast-element';
import { edgeMark } from '../elements/edge-mark.js';
import { holdsFocus } from '../elements/whose-focus.js';
import '@lushly-dev/violet-elements/tree/define';
import type { VioletTree } from '@lushly-dev/violet-elements/tree';
import type { VioletTreeItem } from '@lushly-dev/violet-elements/tree-item';

/** One node of a tree: an app's `tree` command returns these (7.4), and the documents sidebar builds them. */
export interface LoamTreeNode {
	id: string;
	title: string;
	/** What kind of thing it is, in a word, which its icon shows and its name says. */
	kind?: string;
	/** Something about it now, in words, which a dot shows and its name says: an agent at work in it. */
	mark?: string | undefined;
	/** Whether it can be dragged; what takes it is the tree's owner's to say. */
	drag?: boolean;
	description?: string;
	children?: LoamTreeNode[];
	/** A branch whose children are read when it opens. */
	lazy?: boolean;
	/** Its icon, `system/<name>`. */
	icon?: string;
}

/** A failed read, as a failure's message and suggestion. */
export interface LoamTreeFailure {
	message: string;
	suggestion?: string;
}

/** All a row says: what it shows as text first, in the order it shows it, so its name holds that whole (WCAG 2.5.3). */
const saysOf = ({ title, kind, mark, description }: LoamTreeNode): string[] =>
	[title, description, kind, mark].filter((each): each is string => !!each);

/** Dispatched with the chosen id, as `loam-list`'s is, and `how`: a press, or Enter. */
export const TREE_SELECT_EVENT = 'loam-list-select';
/** A branch opened or closed: `{ id, expanded }`. */
export const TREE_EXPAND_EVENT = 'loam-tree-expand';

const template = html<LoamTree>`
	<div
		class="group"
		role="${(x) => (x.heading ? 'region' : null)}"
		aria-labelledby="${(x) => (x.heading ? 'heading' : null)}"
	>
		<h3 id="heading" ?hidden="${(x) => !x.heading}">${(x) => x.heading}</h3>
		<div class="failure" role="alert" ?hidden="${(x) => x.failure === null}">
			<p>${(x) => x.failure?.message}</p>
			<p class="suggestion">${(x) => x.failure?.suggestion ?? ''}</p>
		</div>
		<p class="empty" ?hidden="${(x) => x.failure !== null || x.items.length > 0}">
			${(x) => (x.busy ? 'Loading…' : x.emptyMessage)}
		</p>
		<violet-tree
			aria-label="${(x) => x.label}"
			?hidden="${(x) => x.failure !== null || x.items.length === 0}"
		></violet-tree>
	</div>
`;

const styles = css`
	:host {
		display: block;
		--violet-tree-indent-step: var(--violet-space-inline-group);
		--violet-tree-row-padding-inline: var(--violet-space-inline-group);
	}
	:host([hidden]),
	[hidden] {
		display: none !important;
	}
	h3 {
		margin: 0 0 var(--violet-space-stack-tight);
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-weight-semibold);
	}
	:host([heading]:not([heading=''])) {
		margin-block-end: var(--violet-space-stack-section);
	}
	p {
		margin: 0;
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	.failure p {
		color: var(--violet-color-state-danger-text);
	}
	.failure .suggestion {
		margin-block-start: var(--violet-space-stack-tight);
		color: var(--violet-color-text-secondary);
	}
	violet-tree-item::part(row) {
		color: var(--violet-color-text-primary);
		border-radius: var(--violet-radius-control);
		box-shadow: none;
		transition: background-color var(--violet-duration-fast) var(--violet-easing-standard);
	}
	violet-tree-item::part(row):hover {
		background: var(--violet-color-surface-subtle);
	}
	/* Selected: the control colors and a short inset mark, since color alone is not enough. */
	violet-tree-item[selected]::part(row)::before {
		${edgeMark}
	}
	violet-tree-item[selected]::part(row) {
		position: relative;
		background: var(--violet-color-control-selected-background);
		color: var(--violet-color-control-selected-foreground);
		box-shadow: none;
	}
	violet-tree-item:focus-visible::part(row) {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: calc(-1 * var(--violet-shell-size-focus));
		box-shadow: none;
	}
	/* The chevron turns at once: only opacity and color move (design.md, motion). */
	violet-tree-item::part(toggle-icon) {
		transition: none;
	}
	violet-tree-item::part(meta) {
		color: var(--violet-color-text-secondary);
	}
	.label {
		overflow-wrap: anywhere;
	}
	/* A document gets the available column. Only its actions use the trailing slot.
	   Putting a long type beside a title can leave one character per line at 200 px. */
	violet-tree-item[aria-keyshortcuts] > .label,
	.meta:not([slot]):not(:empty) {
		display: block;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.meta:not([slot]) {
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
	}
	violet-tree-item:not([selected]) > .meta:not([slot]) {
		color: var(--violet-color-text-secondary);
	}
	/* The menus' own look comes with them (panel-menu.ts). */
	.more {
		opacity: 0;
	}
	@media (prefers-reduced-motion: reduce) {
		violet-tree-item::part(row) {
			transition: none;
		}
	}
	@media (forced-colors: active) {
		h3,
		p,
		.failure p,
		.failure .suggestion,
		violet-tree-item::part(meta) {
			color: CanvasText;
		}
		violet-tree-item::part(row) {
			color: ButtonText;
		}
		violet-tree-item[selected]::part(row) {
			background: Highlight;
			color: HighlightText;
		}
		violet-tree-item[selected]::part(meta) {
			color: HighlightText;
		}
		violet-tree-item:focus-visible::part(row) {
			outline-color: Highlight;
		}
	}
`;

/** The rows' menus, which are the tree's owner's. */
export interface TreeMenu {
	/** Whether the row has one. */
	has(id: string): boolean;
	/** Open it beside `anchor`, for the press or key `event`. */
	open(id: string, anchor: HTMLElement, event: Event): void;
}

export class LoamTree extends FASTElement {
	declare label: string;
	/** A dual-scope app's sidebar has two trees, each a `region` with this heading (7.4). */
	declare heading: string;
	/** The level its command runs at, which a selection in it carries. */
	level?: 'workspace' | 'project';
	/** The scope it was made in, which its command reads, as a queued read after a change of scope does. */
	scope?: { workspace: string; project?: string };
	/** Made before a change of scope: it reads nothing more, and what it selects is ignored (7.6). */
	stale = false;
	declare emptyMessage: string;
	declare items: LoamTreeNode[];
	declare selected: string | null;
	declare failure: LoamTreeFailure | null;
	declare busy: boolean;
	menu: TreeMenu | null = null;
	/** Whether something takes what is dragged: until then no row can be, so no drag is lost (`panel-drag.ts`). */
	drags = false;
	/** Whether choosing a branch selects it, as an app's tree does; otherwise it opens or closes. */
	branchesSelect = true;
	/** Which branches are open, by id, kept across re-reads. */
	readonly expanded = new Set<string>();
	/** The branch a row has gone to, by the row's id, where that may not show it: focus goes there in its place. */
	readonly went = new Map<string, string>();
	#viaKey = false;
	#rendering = false;

	constructor() {
		super();
		this.label = 'Items';
		this.heading = '';
		this.emptyMessage = 'Nothing here yet.';
		this.items = [];
		this.selected = null;
		this.failure = null;
		this.busy = false;
	}

	get tree(): VioletTree {
		return this.shadowRoot?.querySelector('violet-tree') as VioletTree;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		const tree = this.tree;
		if (tree.dataset.wired) return;
		tree.dataset.wired = '';
		// Before the tree's own keydown: Enter chooses as a promotion (documents specification, 5.3).
		tree.addEventListener(
			'keydown',
			(event) => {
				this.#viaKey = event.key === 'Enter';
				const item = (event.composedPath() as Element[]).find(
					(node) => node.localName === 'violet-tree-item'
				);
				if (
					this.menu &&
					item &&
					((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu')
				) {
					event.preventDefault();
					event.stopImmediatePropagation();
					this.menu.open((item as HTMLElement).dataset.id as string, item as HTMLElement, event);
				}
			},
			{ capture: true }
		);
		tree.addEventListener('pointerdown', () => {
			this.#viaKey = false;
		});
		// `activate` comes for every pick, the selected item again included, which `change` does not
		// announce; the tree's own `change` stays inside this section.
		tree.addEventListener('change', (event) => event.stopPropagation());
		tree.addEventListener('activate', (event) =>
			this.#chosen(event as CustomEvent<{ itemValue: string }>)
		);
		tree.addEventListener('expanded-change', (event) => {
			const { value, expanded } = (event as CustomEvent<{ value: string; expanded: boolean }>)
				.detail;
			if (expanded) this.expanded.add(value);
			else this.expanded.delete(value);
			const node = this.find(value);
			const item = this.#item(value);
			if (node && item) this.#name(item, node);
			this.dispatchEvent(
				new CustomEvent(TREE_EXPAND_EVENT, { detail: { id: value, expanded }, bubbles: true })
			);
		});
		this.#render();
	}

	busyChanged(): void {
		if (this.busy) this.setAttribute('aria-busy', 'true');
		else this.removeAttribute('aria-busy');
	}

	itemsChanged(): void {
		this.#render();
	}

	selectedChanged(): void {
		if (this.$fastController?.isConnected && !this.#rendering) {
			this.tree.value = this.selected ?? '';
		}
	}

	/** What the row `id` shows. */
	find(id: string, nodes = this.items): LoamTreeNode | undefined {
		for (const node of nodes) {
			if (node.id === id) return node;
			const found = node.children && this.find(id, node.children);
			if (found) return found;
		}
		return undefined;
	}

	#chosen(event: CustomEvent<{ itemValue: string }>): void {
		if (this.#rendering) return;
		const id = event.detail?.itemValue;
		const node = typeof id === 'string' ? this.find(id) : undefined;
		if (!node) return;
		const how = this.#viaKey ? 'enter' : 'press';
		this.#viaKey = false;
		if (!this.branchesSelect && (node.children || node.lazy)) {
			// A branch opens or closes, and the selection stays where it was.
			const item = this.#item(node.id);
			if (item) {
				item.expanded = !item.expanded;
				item.dispatchEvent(
					new CustomEvent('expanded-change', {
						detail: { value: node.id, expanded: item.expanded },
						bubbles: true,
					})
				);
			}
			this.tree.value = this.selected ?? '';
			return;
		}
		this.selected = id;
		this.dispatchEvent(
			new CustomEvent(TREE_SELECT_EVENT, {
				detail: { id, level: this.level, how },
				bubbles: true,
				composed: true,
			})
		);
	}

	#item(id: string): VioletTreeItem | null {
		return (
			this.shadowRoot?.querySelector<VioletTreeItem>(
				`violet-tree-item[data-id="${CSS.escape(id)}"]`
			) ?? null
		);
	}

	/** The row, or null while it is not there. */
	row(id: string): HTMLElement | null {
		return this.#item(id);
	}

	/**
	 * Where focus goes for the row `id`, best first (A-B2): the row itself, wherever it is by then; the next in its branch,
	 * else the one before; the branch; then the others, the same way.
	 */
	near(id: string): string[] {
		const rows = this.#visible();
		const at = rows.findIndex(({ dataset }) => dataset.id === id);
		const parent = rows[at]?.dataset.parent;
		const far = ({ dataset }: HTMLElement) =>
			dataset.parent === parent ? 0 : dataset.id === parent ? 1 : 2;
		return at < 0
			? [id]
			: [...rows.slice(at), ...rows.slice(0, at).reverse()]
					.sort((a, b) => far(a) - far(b))
					.map(({ dataset }) => dataset.id as string);
	}

	/** The first of the rows `ids` that is in sight, itself or the branch it went to. */
	first(ids: readonly string[]): HTMLElement | undefined {
		const rows = new Map(this.#visible().map((row) => [row.dataset.id, row]));
		return rows.get(ids.flatMap((id) => [id, this.went.get(id)]).find((id) => rows.has(id)));
	}

	/** The row that has focus. */
	get focusedRow(): string | undefined {
		return (this.shadowRoot?.activeElement as HTMLElement | null)?.dataset.id;
	}

	/**
	 * Focus the first of the rows `ids` that is in sight, after a wait: only if focus is still in the tree or was lost to the
	 * page. Answers whether it is on a row, or where the person has put it since, as in the row's menu.
	 */
	async focusFirst(ids: readonly string[], options?: FocusOptions): Promise<boolean> {
		for (let tries = 0; tries < 2; tries++) {
			if (!holdsFocus(this.tree)) return true;
			const item = this.first(ids);
			item?.focus(options);
			if (!item) return false;
			if (this.shadowRoot?.activeElement === item) return true;
			// A row of a branch that has just opened takes focus once that is drawn.
			await Updates.next();
			await Updates.next();
		}
		return false;
	}

	/** The rows, made once by id and updated in place, in order, so a re-read keeps focus and openness. */
	#render(): void {
		if (!this.$fastController?.isConnected) return;
		this.#rendering = true;
		try {
			const { focusedRow } = this;
			const near = focusedRow ? this.near(focusedRow) : [];
			this.#renderLevel(this.tree, this.items);
			this.tree.value = this.selected ?? '';
			if (near.length) void this.focusFirst(near, { preventScroll: true });
		} finally {
			this.#rendering = false;
		}
	}

	/** The rows reachable now: every row whose branches above it are open, in order. */
	#visible(): HTMLElement[] {
		const rows: HTMLElement[] = [];
		const walk = (parent: Element) => {
			for (const child of parent.children) {
				if (child.localName !== 'violet-tree-item') continue;
				rows.push(child as HTMLElement);
				if ((child as VioletTreeItem).expanded) walk(child);
			}
		};
		walk(this.tree);
		return rows;
	}

	#renderLevel(parent: Element, nodes: readonly LoamTreeNode[]): void {
		const doc = this.ownerDocument;
		const kept = new Map<string, VioletTreeItem>();
		for (const child of [...parent.children]) {
			if (child.localName === 'violet-tree-item') {
				kept.set((child as HTMLElement).dataset.id as string, child as VioletTreeItem);
			}
		}
		const live = new Set(nodes.map((node) => node.id));
		// Only a row with actions has the menu's button and its keys (A-S1), so one that has them no more is made again.
		const acts = (id: string) => this.menu?.has(id) === true;
		for (const [id, item] of kept) {
			if (!live.has(id) || acts(id) !== item.hasAttribute('aria-keyshortcuts')) {
				item.remove();
				kept.delete(id);
			}
		}
		const move = (parent as Element & { moveBefore?: (node: Node, child: Node | null) => void })
			.moveBefore;
		const items = () =>
			[...parent.children].filter((child) => child.localName === 'violet-tree-item');
		nodes.forEach((node, index) => {
			let item = kept.get(node.id);
			const existing = item !== undefined;
			if (!item) {
				item = doc.createElement('violet-tree-item') as VioletTreeItem;
				item.dataset.id = node.id;
				if (parent !== this.tree) item.dataset.parent = (parent as HTMLElement).dataset.id ?? '';
				item.value = node.id;
				const label = doc.createElement('span');
				label.className = 'label';
				const meta = doc.createElement('span');
				meta.className = 'meta';
				meta.slot = 'meta';
				item.append(label, meta);
				if (acts(node.id)) {
					meta.removeAttribute('slot');
					label.after(' ');
					// For the pointer alone: hidden from assistive technology, out of the Tab order, never focused.
					const more = doc.createElement('button');
					more.type = 'button';
					more.className = 'more';
					more.textContent = '⋯';
					more.tabIndex = -1;
					more.slot = 'meta';
					more.setAttribute('aria-hidden', 'true');
					more.addEventListener('mousedown', (event) => event.preventDefault());
					more.addEventListener('click', (event) => {
						event.stopPropagation();
						this.menu?.open(node.id, more, event);
					});
					item.append(more);
					item.setAttribute('aria-keyshortcuts', 'Shift+F10');
					item.addEventListener('contextmenu', (event) => {
						// A row in it without a menu, as `Show more`, does not open its folder's.
						if ((event.target as Element).closest('violet-tree-item') !== item) return;
						event.preventDefault();
						event.stopPropagation();
						this.menu?.open(node.id, item as HTMLElement, event);
					});
				}
			}
			// By class, not by place: an icon is put first.
			const label = item.querySelector<HTMLElement>(':scope > .label');
			const meta = item.querySelector<HTMLElement>(':scope > .meta');
			if (label) label.textContent = node.title;
			if (label && item.hasAttribute('aria-keyshortcuts')) {
				label.title = saysOf(node).join(' · ');
			}
			if (meta) meta.textContent = node.description ?? '';
			let mark = item.querySelector<HTMLElement>(':scope > .mark');
			if (node.mark) {
				if (!mark) {
					mark = doc.createElement('span');
					mark.className = 'mark';
					mark.slot = 'meta';
					meta?.after(mark);
				}
				mark.title = node.mark;
			} else mark?.remove();
			item.draggable = this.drags && node.drag === true;
			let icon = item.querySelector<HTMLElement>(':scope > violet-icon');
			if (node.icon) {
				if (!icon) {
					icon = doc.createElement('violet-icon');
					icon.slot = 'start';
					icon.setAttribute('decorative', '');
					item.prepend(icon);
				}
				icon.setAttribute('icon', node.icon);
			} else icon?.remove();
			item.expandable = node.lazy === true;
			item.expanded = this.expanded.has(node.id);
			this.#name(item, node);
			this.#renderLevel(item, node.children ?? []);
			const at = items()[index] ?? null;
			if (at === item) return;
			if (existing && move) move.call(parent, item, at);
			else parent.insertBefore(item, at);
		});
	}

	/**
	 * A row's name: its title, then what its description, its icon and its dot say. An open branch has no label and is named
	 * by its content, which is its title and leaves its group out: what it is comes after, as its description. With
	 * a label, the rows shown beneath it would count as visible text its name lacks (WCAG 2.5.3).
	 */
	#name(item: VioletTreeItem, node: LoamTreeNode): void {
		const open = item.expanded && (node.children?.length ?? 0) > 0;
		item.ariaLabel = open ? null : saysOf(node).join(', ');
		item.ariaDescription = (open && node.kind) || null;
	}
}
attr(LoamTree.prototype, 'label');
attr(LoamTree.prototype, 'heading');
attr({ attribute: 'empty-message' })(LoamTree.prototype, 'emptyMessage');
observable(LoamTree.prototype, 'items');
observable(LoamTree.prototype, 'selected');
observable(LoamTree.prototype, 'failure');
observable(LoamTree.prototype, 'busy');

export const treeDefinition = { name: 'loam-tree', template, styles } as const;

let defined: Promise<unknown> | undefined;
/** Define `loam-tree` once; `violet-tree` defines itself and its items as its module loads. */
export function defineTree(): Promise<unknown> {
	defined ??= customElements.get(treeDefinition.name)
		? Promise.resolve()
		: Promise.resolve(LoamTree.define(treeDefinition));
	return defined;
}
