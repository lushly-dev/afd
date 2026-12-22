/**
 * @fileoverview Where the editor area puts its groups, apart from the editor's DOM so a unit reads it (documents
 * specification, 5.6; #3074): in the state's order, never re-inserting a group whose view editor holds unsaved
 * work where the browser has no `moveBefore`, since that would reload the view and lose the draft.
 */

import type { LoamEditorFrame } from './editor-frame.js';

/** Whether `group` holds a view editor with unsaved work, which re-inserting the group would reload (5.6). */
export const holdsDraft = (group: Element): boolean =>
	[...group.children].some(
		(each) => (each as LoamEditorFrame).kind === 'view' && (each as LoamEditorFrame).dirty
	);

/**
 * `group` at `index` among the area's live groups, those `out` does not name: a group leaving or held is no
 * place to count, so a group that stays never moves past one. A move is by `moveBefore` where the browser has
 * it, which keeps a view editor's frame (5.6). Where it has not, a group holding a view editor with unsaved
 * work is never re-inserted: the group in its place moves past it instead, as a held group the area adopts
 * keeps its place in the page though the state puts it last; when that one holds such an editor too, or the
 * group is already before its place, they stay as they are until one saves (#3074). `restarts` hears each group
 * re-inserted so, whose views, all saved, start again.
 */
export function placeGroup(
	area: HTMLElement,
	group: HTMLElement,
	index: number,
	out: (child: Element) => boolean,
	restarts: (group: Element) => void = () => undefined
): void {
	const move = (area as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void })
		.moveBefore;
	for (;;) {
		const live = [...area.children].filter((child) => !out(child));
		if (live[index] === group) return;
		const before = live[index] ?? null;
		if (move && group.isConnected) {
			move.call(area, group, before);
			return;
		}
		if (!group.isConnected || !holdsDraft(group)) {
			// Already there among the live groups, whatever `out` names between: re-inserting it would only
			// reload its views.
			const at = live.indexOf(group);
			if (at !== -1 && (live[at + 1] ?? null) === before) return;
			if (group.isConnected) restarts(group);
			area.insertBefore(group, before);
			return;
		}
		// Only a group after its place can have another moved past it, which brings it one nearer; one before its
		// place waits there, so the loop always ends.
		if (!before || holdsDraft(before) || live.indexOf(group) < index) return;
		restarts(before);
		area.insertBefore(before, group.nextSibling);
	}
}

/** The deepest focused element, through shadow roots, or null on the page itself. */
export function deepFocus(document: Document): HTMLElement | null {
	let active = document.activeElement;
	while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
	return active === document.body ? null : (active as HTMLElement | null);
}
