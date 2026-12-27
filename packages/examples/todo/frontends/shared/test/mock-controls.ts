import type { BindableContainer, BindableEvent } from '@lushly-dev/afd-view-state/controls';

export interface MockVioletEl {
	tagName: string;
	name: string;
	label: string;
	value: string;
	supportingText: string;
	displayErrorText: string;
	effectiveDisabled: boolean;
	readonly: boolean;
	required: boolean;
	maxLength: number;
	isConnected: boolean;
	failNextWrite?: boolean;
	addEventListener(type: string, listener: (event: BindableEvent) => void): void;
	removeEventListener(type: string, listener: (event: BindableEvent) => void): void;
	dispatchEvent(event: BindableEvent): boolean;
	getAttribute(name: string): string | null;
	hasAttribute(name: string): boolean;
	querySelectorAll(selector: string): Array<{ value: string; labelText: string }>;
}

export function createMockField(
	tagName: string,
	name: string,
	label: string,
	initialValue: string,
	options: Array<{ value: string; labelText: string }> = []
): MockVioletEl {
	const listeners = new Map<string, Set<(event: BindableEvent) => void>>();
	let currentValue = initialValue;
	const el: MockVioletEl = {
		tagName: tagName.toUpperCase(),
		name,
		label,
		get value() {
			return currentValue;
		},
		set value(next: string) {
			if (el.failNextWrite) {
				el.failNextWrite = false;
				throw new Error('simulated write error');
			}
			currentValue = next;
		},
		supportingText: '',
		displayErrorText: '',
		effectiveDisabled: false,
		readonly: false,
		required: false,
		maxLength: 200,
		isConnected: true,
		addEventListener(type, listener) {
			const set = listeners.get(type) ?? new Set();
			set.add(listener);
			listeners.set(type, set);
		},
		removeEventListener(type, listener) {
			listeners.get(type)?.delete(listener);
		},
		dispatchEvent(event) {
			for (const listener of [...(listeners.get(event.type) ?? [])]) {
				listener(event);
			}
			return true;
		},
		getAttribute(attr) {
			if (attr === 'name') return name;
			return null;
		},
		hasAttribute() {
			return false;
		},
		querySelectorAll(selector) {
			return selector === 'violet-option' ? options : [];
		},
	};
	return el;
}

export function mockForm(elements: MockVioletEl[]): BindableContainer {
	return {
		querySelectorAll(selector: string) {
			const tags = new Set(
				selector
					.split(',')
					.map((s) => s.trim().toUpperCase())
					.filter(Boolean)
			);
			return elements.filter((el) => tags.has(el.tagName));
		},
	};
}
