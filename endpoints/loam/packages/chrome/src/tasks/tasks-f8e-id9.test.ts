/**
 * Regression test for F8e finding ID 9: `trapTab` moves Tab / Shift+Tab from a focused non-tabbable
 * row `li` to the next/previous tabbable element in DOM order rather than jumping to the top/bottom.
 */
import { describe, expect, it, vi } from 'vitest';

class FakeNode {
	static DOCUMENT_POSITION_DISCONNECTED = 1;
	static DOCUMENT_POSITION_PRECEDING = 2;
	static DOCUMENT_POSITION_FOLLOWING = 4;
	static DOCUMENT_POSITION_CONTAINS = 8;
	static DOCUMENT_POSITION_CONTAINED_BY = 16;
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
	compareDocumentPosition(other: FakeNode): number {
		if (this === other) return 0;
		const root = this.getRootNode();
		if (root !== other.getRootNode()) return 1;
		const order: FakeNode[] = [];
		const walk = (n: FakeNode) => {
			order.push(n);
			for (const c of n.childNodes) walk(c);
		};
		walk(root);
		const a = order.indexOf(this);
		const b = order.indexOf(other);
		let mask = a < b ? 4 : 2;
		if (this.contains(other)) mask |= 16;
		if (other.contains(this)) mask |= 8;
		return mask;
	}
}

class FakeElement extends FakeNode {
	tagName: string;
	tabIndex = -1;
	hidden = false;
	inert = false;
	focusCalls = 0;
	constructor(tag: string, ownerDoc: unknown) {
		super();
		this.tagName = tag.toUpperCase();
		this.ownerDocument = ownerDoc;
		if (tag === 'button') this.tabIndex = 0;
	}
	append(...nodes: FakeNode[]) {
		for (const n of nodes) {
			n.parentNode = this;
			this.childNodes.push(n);
		}
	}
	matches(selector: string) {
		return selector.includes('button') && this.tagName === 'BUTTON';
	}
	getClientRects() {
		return this.hidden ? [] : [{}];
	}
	focus() {
		this.focusCalls++;
	}
}

vi.stubGlobal('Node', FakeNode);
vi.stubGlobal('HTMLElement', FakeElement);
vi.stubGlobal('HTMLSlotElement', class extends FakeElement {});
vi.stubGlobal('ShadowRoot', class extends FakeNode {});
vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible' }));

import { trapTab } from '../elements/focus.js';

describe('F8e ID 9: trapTab DOM order from focused row li', () => {
	it('moves Tab forward to row2 button and Shift+Tab backward to close button', () => {
		const doc: { activeElement: FakeElement | null } = { activeElement: null };
		const dialog = new FakeElement('dialog', doc);
		const refreshBtn = new FakeElement('button', doc);
		const closeBtn = new FakeElement('button', doc);
		const row1 = new FakeElement('li', doc);
		const row1HiddenBtn = new FakeElement('button', doc);
		row1HiddenBtn.hidden = true;
		row1.append(row1HiddenBtn);
		const row2 = new FakeElement('li', doc);
		const row2Btn = new FakeElement('button', doc);
		row2.append(row2Btn);
		dialog.append(refreshBtn, closeBtn, row1, row2);

		const makeKey = (shiftKey: boolean) =>
			({
				key: 'Tab',
				shiftKey,
				altKey: false,
				ctrlKey: false,
				metaKey: false,
				preventDefault: vi.fn(),
			}) as unknown as KeyboardEvent;

		doc.activeElement = row1;
		const fwd = makeKey(false);
		trapTab(fwd, dialog as unknown as Node);
		expect(fwd.preventDefault).toHaveBeenCalled();
		expect(row2Btn.focusCalls).toBe(1);
		expect(refreshBtn.focusCalls).toBe(0);

		doc.activeElement = row1;
		const back = makeKey(true);
		trapTab(back, dialog as unknown as Node);
		expect(back.preventDefault).toHaveBeenCalled();
		expect(closeBtn.focusCalls).toBe(1);
	});
});
