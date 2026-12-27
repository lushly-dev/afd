/**
 * @fileoverview Dragging a row of a `loam-tree` into one of its folders, or out of them (documents specification, 8.1;
 * #6078), loaded once the panel shows. A row that can be dragged says so by `draggable`. The browser's own dragging, so a
 * drag past the edge scrolls the panel and Escape gives it up. Only the list takes a row, and what is empty below it, so
 * one let go of over the filter or New stays where it is. What a drag does, the row's menu does too.
 */

import { css } from '@lushly-dev/fast-element';
import type { LoamTree } from './tree.js';

const FOLDER = 'folder:';

/* Where a dragged row goes, by shape and color. */
const dragStyles = css`
	violet-tree-item[data-drop]::part(row),
	violet-tree[data-drop] {
		outline: var(--violet-shell-size-focus) dashed var(--violet-color-focus-ring);
		outline-offset: calc(-1 * var(--violet-shell-size-focus));
		border-radius: var(--violet-radius-control);
	}
	violet-tree-item[data-dragged] {
		opacity: 0.55;
	}
`;

/** The tree's row an event is on, whose own rows are inside it. */
const rowOf = (event: Event): HTMLElement | undefined =>
	(event.composedPath() as HTMLElement[]).find(({ localName }) => localName === 'violet-tree-item');

/** Where a row let go of there goes: a folder's row id, `null` for none, or `undefined` where nothing can go. */
function placeOf(row: HTMLElement | undefined): string | null | undefined {
	const at = row?.dataset.parent ?? row?.dataset.id;
	if (at?.startsWith(FOLDER)) return at;
	return at === 'trash' ? undefined : null;
}

/**
 * Hear drags over the panel that `tree` is in, until what it answers is called. `take` is told the row as its drag begins,
 * and what it answers the folder that row goes to, or `null`: its row may have left the list by then. A drag ends with its
 * own row, also one that is not on the page any more, so nothing dragged later is taken for it. What the drag carries cannot
 * say so: WebKit does not tell of a type of our own.
 */
export function dragInto(
	tree: LoamTree,
	take: (row: string) => (folder: string | null) => void
): () => void {
	const area = (tree.getRootNode() as ShadowRoot).host as HTMLElement;
	const stop = new AbortController();
	const { signal } = stop;
	tree.$fastController.addStyles(dragStyles);
	let dragged: HTMLElement | undefined;
	let drop: ((folder: string | null) => void) | undefined;
	let marked: Element | undefined;
	const mark = (target?: Element) => {
		if (marked === target) return;
		marked?.removeAttribute('data-drop');
		target?.setAttribute('data-drop', '');
		marked = target;
	};
	/** Where the row goes from here; `undefined` where it is already. */
	const goesTo = (event: DragEvent): string | null | undefined => {
		const path = event.composedPath();
		const below = path[0] === area && event.clientY > tree.getBoundingClientRect().bottom;
		if (!dragged || !(below || path.includes(tree))) return undefined;
		const place = placeOf(rowOf(event));
		// Where it is now: somebody may have moved it since, also into a folder that is closed, and then it may go anywhere.
		const row = tree.row(dragged.dataset.id as string);
		return row && place === (row.dataset.parent ?? null) ? undefined : place;
	};
	const end = () => {
		dragged?.removeAttribute('data-dragged');
		dragged = drop = undefined;
		mark();
	};
	area.addEventListener(
		'dragstart',
		(event) => {
			const row = rowOf(event);
			if (!row?.draggable || !event.dataTransfer) return;
			end();
			dragged = row;
			drop = take(row.dataset.id as string);
			// On the row: the event does not reach the panel from one that has left the page.
			row.addEventListener('dragend', end, { once: true, signal });
			event.dataTransfer.effectAllowed = 'move';
			// Firefox drags nothing that carries nothing. No text, which a field it is let go of over would take.
			event.dataTransfer.setData('application/x-loam-row', row.dataset.id as string);
			// After the browser has drawn what follows the pointer.
			setTimeout(() => dragged?.setAttribute('data-dragged', ''));
		},
		{ signal }
	);
	area.addEventListener(
		'dragover',
		(event) => {
			const place = goesTo(event);
			if (place === undefined) return mark();
			event.preventDefault();
			if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
			mark(place === null ? tree.tree : (tree.row(place) ?? undefined));
		},
		{ signal }
	);
	area.addEventListener(
		'dragleave',
		(event) => {
			if (!area.contains(event.relatedTarget as Node | null)) mark();
		},
		{ signal }
	);
	area.addEventListener(
		'drop',
		(event) => {
			const place = goesTo(event);
			const put = drop;
			end();
			if (place === undefined) return;
			event.preventDefault();
			put?.(place);
		},
		{ signal }
	);
	tree.drags = true;
	return () => {
		tree.drags = false;
		end();
		stop.abort();
	};
}
