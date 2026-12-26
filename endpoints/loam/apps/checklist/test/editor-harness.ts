/**
 * Minimal DOM and `connectView` test harness for `endpoints/loam/apps/checklist/src/editor.ts`.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { vi } from 'vitest';
import type { ChecklistItemV1 } from '../src/handlers.js';

export interface Read {
	items: ChecklistItemV1[];
	done: number;
	item?: ChecklistItemV1;
}

export class FakeElement {
	readonly tagName: string;
	readonly children: FakeElement[] = [];
	readonly attributes = new Map<string, string>();
	readonly dataset: Record<string, string> = {};
	readonly style: Record<string, string> = {};
	private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
	parentNode: FakeElement | null = null;
	id = '';
	className = '';
	textContent = '';
	value = '';
	hidden = false;
	disabled = false;
	name = '';
	type = '';
	htmlFor = '';
	autocomplete = '';
	maxLength = 0;

	constructor(tagName: string) {
		this.tagName = tagName.toLowerCase();
	}

	get firstChild(): FakeElement | null {
		return this.children[0] ?? null;
	}

	get nextSibling(): FakeElement | null {
		if (!this.parentNode) return null;
		const index = this.parentNode.children.indexOf(this);
		return index === -1 ? null : (this.parentNode.children[index + 1] ?? null);
	}

	append(...nodes: FakeElement[]): void {
		for (const node of nodes) {
			node.remove();
			node.parentNode = this;
			this.children.push(node);
		}
	}

	insertBefore(node: FakeElement, reference: FakeElement | null): FakeElement {
		node.remove();
		node.parentNode = this;
		if (reference === null) {
			this.children.push(node);
			return node;
		}
		const index = this.children.indexOf(reference);
		if (index === -1) this.children.push(node);
		else this.children.splice(index, 0, node);
		return node;
	}

	remove(): void {
		if (!this.parentNode) return;
		const index = this.parentNode.children.indexOf(this);
		if (index !== -1) this.parentNode.children.splice(index, 1);
		this.parentNode = null;
	}

	setAttribute(name: string, value: string): void {
		this.attributes.set(name, value);
	}

	getAttribute(name: string): string | null {
		return this.attributes.get(name) ?? null;
	}

	removeAttribute(name: string): void {
		this.attributes.delete(name);
	}

	addEventListener(type: string, listener: (event: unknown) => void): void {
		const list = this.listeners.get(type) ?? [];
		list.push(listener);
		this.listeners.set(type, list);
	}

	trigger(type: string, event: Record<string, unknown> = {}): void {
		for (const listener of this.listeners.get(type) ?? []) {
			listener({ preventDefault() {}, ...event });
		}
	}

	matches(selector: string): boolean {
		if (selector.startsWith('#')) return this.id === selector.slice(1);
		if (selector.startsWith('.')) return this.className.split(/\s+/).includes(selector.slice(1));
		const dot = selector.indexOf('.');
		if (dot !== -1) {
			return (
				this.tagName === selector.slice(0, dot).toLowerCase() &&
				this.className.split(/\s+/).includes(selector.slice(dot + 1))
			);
		}
		return this.tagName === selector.toLowerCase();
	}

	querySelector(selector: string): FakeElement | null {
		for (const child of this.children) {
			if (child.matches(selector)) return child;
			const nested = child.querySelector(selector);
			if (nested) return nested;
		}
		return null;
	}

	closest(selector: string): FakeElement | null {
		let current: FakeElement | null = this;
		while (current) {
			if (current.matches(selector)) return current;
			current = current.parentNode;
		}
		return null;
	}

	focus(): void {}
}

export interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
}

export function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

export const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const originalDocument = globalThis.document;

export function cleanupEditorDom(): void {
	vi.resetModules();
	vi.doUnmock('@lushly-dev/loam-sdk/view');
	if (originalDocument === undefined) {
		delete (globalThis as { document?: unknown }).document;
	} else {
		globalThis.document = originalDocument;
	}
}

export async function mountEditor(
	call: (command: string, input: Record<string, unknown>) => Promise<CommandResult<Read>>
) {
	const head = new FakeElement('head');
	const body = new FakeElement('body');
	const documentElement = new FakeElement('html');
	const fakeDoc = {
		head,
		body,
		documentElement,
		title: '',
		activeElement: null as FakeElement | null,
		createElement: (name: string) => new FakeElement(name),
	};
	globalThis.document = fakeDoc as never;

	let onChanged: (() => void) | undefined;
	vi.doMock('@lushly-dev/loam-sdk/view', () => ({
		connectView: async () => ({
			hostContext: {
				theme: 'light',
				'dev.loam/document': { id: 'doc_000000000001', title: 'Groceries', readOnly: false },
			},
			client: { call },
			reportSelection: () => {},
			onHostContext: () => {},
			onDocumentChanged: (listener: () => void) => {
				onChanged = listener;
			},
		}),
	}));

	vi.resetModules();
	await import('../src/editor.js');
	await flush();

	const list = body.querySelector('#items') as FakeElement;
	const summary = body.querySelector('#summary') as FakeElement;
	const status = body.querySelector('#status') as FakeElement;
	const form = body.querySelector('#add') as FakeElement;
	const field = body.querySelector('#new-item') as FakeElement;
	const shown = () =>
		list.children.map((row) => {
			const toggle = row.querySelector('button.item') as FakeElement;
			const text = (toggle.querySelector('.text') as FakeElement).textContent;
			return `${toggle.getAttribute('aria-checked') === 'true' ? '[x]' : '[ ]'} ${text}`;
		});

	return {
		list,
		summary,
		status,
		form,
		field,
		shown,
		triggerDocumentChanged: () => onChanged?.(),
	};
}

export const milk: ChecklistItemV1 = { id: 'itm_aaaaaaaaaa', text: 'Milk', done: false };
export const milkDone: ChecklistItemV1 = { id: 'itm_aaaaaaaaaa', text: 'Milk', done: true };
export const bread: ChecklistItemV1 = { id: 'itm_bbbbbbbbbb', text: 'Bread', done: false };
export const breadDone: ChecklistItemV1 = { id: 'itm_bbbbbbbbbb', text: 'Bread', done: true };
