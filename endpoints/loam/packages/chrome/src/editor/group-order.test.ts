/**
 * Where the editor area puts its groups with no `moveBefore` (documents specification, 5.6; #3074): a group whose
 * view editor holds unsaved work is never re-inserted, and placing every group always ends.
 */
import { describe, expect, it } from 'vitest';
import { placeGroup } from './group-order.js';

/** A group of the fake area: a name, and a view editor child that holds a draft or not. */
interface Node {
	name: string;
	children: Array<{ kind: 'view'; dirty: boolean }>;
	parent: Area | null;
	readonly isConnected: boolean;
	readonly nextSibling: Node | null;
}

/** An area with no `moveBefore`, as Firefox and WebKit have none, that counts each group it re-inserts. */
class Area {
	children: Node[] = [];
	inserted: string[] = [];
	insertBefore(node: Node, before: Node | null): Node {
		if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
		const at = before ? this.children.indexOf(before) : this.children.length;
		this.children.splice(at, 0, node);
		node.parent = this;
		this.inserted.push(node.name);
		return node;
	}
}

function group(name: string, draft = false): Node {
	return {
		name,
		children: [{ kind: 'view', dirty: draft }],
		parent: null,
		get isConnected() {
			return this.parent !== null;
		},
		get nextSibling() {
			const siblings = this.parent?.children ?? [];
			return siblings[siblings.indexOf(this) + 1] ?? null;
		},
	};
}

/** The area with `page` in it, in that order, then every group of `state` placed in turn, as a render places them. */
function render(page: Node[], state: Node[], out: Node[] = []) {
	const area = new Area();
	for (const each of page) {
		area.children.push(each);
		each.parent = area;
	}
	const restarted: string[] = [];
	state.forEach((each, index) => {
		placeGroup(
			area as unknown as HTMLElement,
			each as unknown as HTMLElement,
			index,
			(child) => out.includes(child as unknown as Node),
			(moved) => restarted.push((moved as unknown as Node).name)
		);
	});
	return {
		order: area.children.map((each) => each.name),
		inserted: area.inserted,
		restarted,
	};
}

describe('placeGroup, where the browser has no moveBefore', () => {
	it('moves the clean group in a drafted group’s place past it, and never the drafted one', () => {
		// Seed 77's step 69: a held group adopted by a move back stays first in the page, the state puts it last.
		const adopted = group('g6');
		const drafted = group('g4', true);
		const result = render([adopted, drafted], [drafted, adopted]);
		expect(result.order).toEqual(['g4', 'g6']);
		expect(result.inserted).toEqual(['g6']);
		expect(result.restarted).toEqual(['g6']);
	});

	it('leaves two drafted groups out of order rather than reload either', () => {
		const first = group('a', true);
		const second = group('b', true);
		const result = render([first, second], [second, first]);
		expect(result.order).toEqual(['a', 'b']);
		expect(result.inserted).toEqual([]);
	});

	it('ends when a drafted group is already before its place, with a clean one there (the review’s first case)', () => {
		// State [A, B, E]; page [B, E, A], B and A drafted: at index 1, B is before its place.
		const a = group('a', true);
		const b = group('b', true);
		const e = group('e');
		const result = render([b, e, a], [a, b, e]);
		expect(result.order).toEqual(['b', 'e', 'a']);
		expect(result.inserted).toEqual([]);
	});

	it('ends for four groups, never swapping two clean ones back and forth', () => {
		const a = group('a', true);
		const x = group('x');
		const b = group('b', true);
		const e = group('e');
		const result = render([b, e, a, x], [a, x, b, e]);
		expect(result.inserted.length).toBeLessThanOrEqual(4);
		expect(result.inserted).not.toContain('a');
		expect(result.inserted).not.toContain('b');
	});

	it('ends for three groups with drafts at both ends (the second review’s case)', () => {
		// Page [A, B, C], state [C, A, B], A and C drafted.
		const a = group('a', true);
		const b = group('b');
		const c = group('c', true);
		const result = render([a, b, c], [c, a, b]);
		expect(result.order).toEqual(['a', 'b', 'c']);
		expect(result.inserted).toEqual([]);
	});

	it('leaves a clean group in its place among the live groups, with a leaving group between, unreloaded', () => {
		// Page [x, g, gone, y], x and y drafted, gone leaving; state [y, x, g]. Neither drafted group moves, and g is
		// already just before y among the live groups, though its next sibling in the page is the leaving one.
		const x = group('x', true);
		const g = group('g');
		const leaving = group('gone');
		const y = group('y', true);
		const result = render([x, g, leaving, y], [y, x, g], [leaving]);
		expect(result.order).toEqual(['x', 'g', 'gone', 'y']);
		expect(result.inserted).toEqual([]);
		expect(result.restarted).toEqual([]);
	});

	it('places clean groups in the state’s order, and a new one where it goes', () => {
		const a = group('a');
		const b = group('b');
		const fresh = group('c');
		const result = render([b, a], [a, b, fresh]);
		expect(result.order).toEqual(['a', 'b', 'c']);
		// A new group is not yet in the page, so its views have nothing to start again.
		expect(result.restarted).toEqual(['a']);
	});
});
