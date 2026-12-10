/**
 * Regression test for F8e finding ID 20: hiding focused `readResultBtn`/`stateBtn` moves focus to
 * `dom.item`, and row reorder uses `moveBefore` when available or restores focus across `insertBefore`.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@lushly-dev/fast-element', () => ({
	css: () => '',
	html: () => ({}),
	observable: () => {},
	when: () => ({}),
	ref: () => ({}),
	FASTElement: class {
		shadowRoot: unknown = null;
		ownerDocument: unknown = null;
		static define() {}
	},
	Updates: { next: () => Promise.resolve() },
}));

class FakeNode {
	parentNode: FakeNode | null = null;
	childNodes: FakeNode[] = [];
	ownerDocument: unknown = null;
	getRootNode(): FakeNode {
		let cur: FakeNode = this;
		while (cur.parentNode) cur = cur.parentNode;
		return cur;
	}
	contains(other: unknown): boolean {
		let cur = other as FakeNode | null;
		while (cur) {
			if (cur === this) return true;
			cur = cur.parentNode;
		}
		return false;
	}
}

class FakeElement extends FakeNode {
	tagName: string;
	className = '';
	tabIndex = -1;
	hidden = false;
	type = '';
	textContent = '';
	dataset: Record<string, string> = {};
	attributes = new Map<string, string>();
	constructor(tag = 'div', ownerDoc?: unknown) {
		super();
		this.tagName = tag.toUpperCase();
		this.ownerDocument = ownerDoc ?? null;
	}
	get children(): FakeElement[] {
		return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
	}
	setAttribute(k: string, v: string) {
		this.attributes.set(k, v);
	}
	removeAttribute(k: string) {
		this.attributes.delete(k);
	}
	addEventListener() {}
	append(...nodes: FakeNode[]) {
		for (const node of nodes) {
			if (node.parentNode) {
				const idx = node.parentNode.childNodes.indexOf(node);
				if (idx >= 0) node.parentNode.childNodes.splice(idx, 1);
			}
			node.parentNode = this;
			this.childNodes.push(node);
		}
	}
	insertBefore(node: FakeNode, refNode: FakeNode | null): FakeNode {
		if (node.parentNode) {
			const oldIdx = node.parentNode.childNodes.indexOf(node);
			if (oldIdx >= 0) node.parentNode.childNodes.splice(oldIdx, 1);
		}
		node.parentNode = this;
		if (!refNode) this.childNodes.push(node);
		else {
			const idx = this.childNodes.indexOf(refNode);
			if (idx >= 0) this.childNodes.splice(idx, 0, node);
			else this.childNodes.push(node);
		}
		const root = this.getRootNode() as FakeNode & { activeElement?: FakeElement | null };
		if (root.activeElement && node.contains(root.activeElement)) {
			root.activeElement = null;
		}
		return node;
	}
	remove() {
		if (!this.parentNode) return;
		const idx = this.parentNode.childNodes.indexOf(this);
		if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
		this.parentNode = null;
	}
	focus() {
		const root = this.getRootNode() as FakeNode & { activeElement?: FakeElement | null };
		root.activeElement = this;
	}
	querySelector() {
		return null;
	}
}

class FakeShadowRoot extends FakeNode {
	activeElement: FakeElement | null = null;
	append(...nodes: FakeNode[]) {
		for (const n of nodes) {
			n.parentNode = this;
			this.childNodes.push(n);
		}
	}
	querySelector() {
		return null;
	}
}

vi.stubGlobal('Node', FakeNode);
vi.stubGlobal('HTMLElement', FakeElement);
vi.stubGlobal('ShadowRoot', FakeShadowRoot);

import { LoamTasksPanel } from './task-panel.js';
import type { TaskRecordV1, TaskResultCacheEntry, TasksController } from './task-watcher.js';

function makeTask(overrides: Partial<TaskRecordV1>): TaskRecordV1 {
	return {
		id: 'tsk_aaaaaaaaaaaaaaaaaaaaaaaaaa',
		instance: 'mail',
		command: 'mail-sync',
		state: 'working',
		startedBy: 'person',
		createdAt: 100,
		lastReadAt: 100,
		expiresAt: 86_500_000,
		cancelRequested: false,
		...overrides,
	};
}

describe('F8e ID 20: button hide focus fallback and row reorder focus preservation', () => {
	it('focuses dom.item when readResultBtn/stateBtn hide and preserves focus across row reorder', async () => {
		const doc = { createElement: (tag: string) => new FakeElement(tag) };
		const panel = new LoamTasksPanel();
		const shadow = new FakeShadowRoot();
		const list = new FakeElement('ul', doc);
		shadow.append(list);
		Object.assign(panel, {
			ownerDocument: doc,
			shadowRoot: shadow,
			list,
			dialog: {
				open: false,
				showModal() {
					this.open = true;
				},
				close() {
					this.open = false;
					panel.handleClose();
				},
			},
		});

		const tA = makeTask({
			id: 'tsk_aaaaaaaaaaaaaaaaaaaaaaaaaa',
			state: 'completed',
			createdAt: 100,
		});
		const tB = makeTask({
			id: 'tsk_bbbbbbbbbbbbbbbbbbbbbbbbbb',
			state: 'unreadable',
			createdAt: 200,
		});
		const tC = makeTask({ id: 'tsk_cccccccccccccccccccccccccc', state: 'working', createdAt: 150 });
		let tasks = [tB, tA];
		const results = new Map<string, TaskResultCacheEntry>();
		const listeners = new Set<() => void>();
		const controller: TasksController = {
			snapshot: () => ({ tasks, results, loading: false, error: null }),
			subscribe(fn) {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
			refresh: async () => {},
			readTask: async () => {},
			cancelTask: async () => ({ ok: true, message: '' }),
			runTaskState: async () => ({ ok: true, text: '' }),
			appTitle: () => 'Mail',
			commandTitle: (c) => c,
			taskStateOf: () => 'mail-status',
		};
		const notify = () => {
			for (const l of listeners) l();
		};

		await panel.open(controller);
		const rowB = list.children[0] as FakeElement;
		const rowA = list.children[1] as FakeElement;
		const findBtn = (row: FakeElement, cls: string) =>
			(row.children.at(-1) as FakeElement).children.find((b) =>
				b.className.includes(cls)
			) as FakeElement;

		// 1. readResultBtn hides while focused -> dom.item focused.
		const readBtnA = findBtn(rowA, 'result-action');
		readBtnA.focus();
		results.set(tA.id, { result: { success: true } });
		notify();
		expect(readBtnA.hidden).toBe(true);
		expect(shadow.activeElement).toBe(rowA);

		// 2. stateBtn hides while focused -> dom.item focused.
		const stateBtnB = findBtn(rowB, 'task-state-action');
		stateBtnB.focus();
		tasks = [{ ...tB, state: 'completed' }, tA];
		results.set(tB.id, { result: { success: true } });
		notify();
		expect(stateBtnB.hidden).toBe(true);
		expect(shadow.activeElement).toBe(rowB);

		// 3. Reorder without moveBefore -> restores focus after insertBefore.
		tasks = [tC, { ...tB, state: 'completed' }, tA];
		notify();
		expect(list.children[1]).toBe(rowB);
		expect(shadow.activeElement).toBe(rowB);

		// 4. Reorder with moveBefore -> calls moveBefore.
		const moveBefore = vi.fn((node: FakeNode, refNode: FakeNode | null) => {
			list.insertBefore(node, refNode);
		});
		(list as unknown as { moveBefore: typeof moveBefore }).moveBefore = moveBefore;
		tasks = [{ ...tB, state: 'completed' }, tC, tA];
		notify();
		expect(moveBefore).toHaveBeenCalled();

		panel.close(false);
	});
});
