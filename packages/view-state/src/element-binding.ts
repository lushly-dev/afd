/**
 * @fileoverview Shared element-binding core used by both `bindViewState` and `bindControl` /
 * `bindControls`.
 *
 * Keeps structural DOM types so `@lushly-dev/afd-view-state` needs no DOM `lib` in its emitted
 * declarations (Node-only consumers typecheck cleanly) while every real browser `HTMLElement`,
 * `HTMLFormElement`, `HTMLInputElement`, `HTMLSelectElement`, `HTMLTextAreaElement`, and custom
 * element satisfies these interfaces directly.
 */

/** Minimal event shape satisfied by browser `Event` and `CustomEvent`. */
export interface BindableEvent {
	readonly type: string;
	readonly bubbles?: boolean;
	readonly composed?: boolean;
	readonly detail?: unknown;
}

/** Minimal event-target shape satisfied by browser DOM and custom elements. */
export interface BindableElement {
	addEventListener(type: string, listener: (event: BindableEvent) => void): void;
	removeEventListener(type: string, listener: (event: BindableEvent) => void): void;
	dispatchEvent(event: BindableEvent): boolean;
}

/** Minimal container shape satisfied by browser `Element`, `HTMLFormElement`, `Document`, and `ShadowRoot`. */
export interface BindableContainer {
	querySelectorAll(selectors: string): ArrayLike<BindableElement>;
}

const NATIVE_FORM_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION']);

/** Whether `element` is a native HTML form control element. */
export function isNativeFormElement(element: object): boolean {
	const tagName = (element as { tagName?: unknown }).tagName;
	return typeof tagName === 'string' && NATIVE_FORM_TAGS.has(tagName.toUpperCase());
}

/** Assert that `element` implements the EventTarget methods needed to bind it. */
export function assertBindableElement(element: unknown): asserts element is BindableElement {
	if (typeof element !== 'object' || element === null) {
		throw new TypeError('Expected an element to bind');
	}
	const candidate = element as Record<string, unknown>;
	if (
		typeof candidate.addEventListener !== 'function' ||
		typeof candidate.removeEventListener !== 'function' ||
		typeof candidate.dispatchEvent !== 'function'
	) {
		throw new TypeError(
			'Element must implement addEventListener, removeEventListener and dispatchEvent'
		);
	}
}

/** Find a property descriptor on `target` or its prototype chain. */
function findPropertyDescriptor(target: object, property: string): PropertyDescriptor | undefined {
	let current: object | null = target;
	while (current !== null) {
		const descriptor = Object.getOwnPropertyDescriptor(current, property);
		if (descriptor !== undefined) return descriptor;
		current = Object.getPrototypeOf(current) as object | null;
	}
	return undefined;
}

/** Find a setter on the prototype chain of `target`, skipping own-property wrappers (e.g. React's `_valueTracker`). */
function findPrototypeSetter(
	target: object,
	property: string
): ((this: unknown, value: unknown) => void) | undefined {
	let proto = Object.getPrototypeOf(target) as object | null;
	while (proto !== null) {
		const descriptor = Object.getOwnPropertyDescriptor(proto, property);
		if (typeof descriptor?.set === 'function') return descriptor.set;
		proto = Object.getPrototypeOf(proto) as object | null;
	}
	return undefined;
}

/** Assert that `property` exists on `element`. */
export function assertPropertyExists(element: object, property: string): void {
	if (typeof property !== 'string' || property === '') {
		throw new Error('A bound property name must not be empty');
	}
	if (!(property in element)) {
		throw new Error(`Element does not have property "${property}"`);
	}
}

/** Assert that `property` exists on `element` and can be written to. */
export function assertWritableProperty(element: object, property: string): void {
	assertPropertyExists(element, property);
	const descriptor = findPropertyDescriptor(element, property);
	if (descriptor === undefined) return;
	if ('get' in descriptor || 'set' in descriptor) {
		if (descriptor.set === undefined) {
			throw new Error(`Property "${property}" on element is not writable`);
		}
		return;
	}
	if (descriptor.writable === false) {
		throw new Error(`Property "${property}" on element is not writable`);
	}
}

/**
 * Assert that `eventName` is a well-formed event name (non-empty, no whitespace) and, when the
 * element or its constructor declares an explicit list of supported events (`observedEvents` or
 * `events`), that `eventName` is among them. Note that DOM elements without such a declared list
 * cannot be introspected for arbitrary custom events at bind time.
 */
export function assertSupportedEvent(element: object, eventName: string): void {
	if (typeof eventName !== 'string' || eventName.trim() === '' || /\s/.test(eventName)) {
		throw new Error(`Invalid event name "${String(eventName)}"`);
	}
	const declared = declaredEventsOf(element);
	if (declared !== undefined && !declared.includes(eventName)) {
		throw new Error(`Element does not declare event "${eventName}"`);
	}
}

function declaredEventsOf(element: object): readonly string[] | undefined {
	const instance = element as { observedEvents?: unknown; events?: unknown };
	if (isStringArray(instance.observedEvents)) return instance.observedEvents;
	if (isStringArray(instance.events)) return instance.events;
	const ctor = (element as { constructor?: { observedEvents?: unknown; events?: unknown } })
		.constructor;
	if (ctor && isStringArray(ctor.observedEvents)) return ctor.observedEvents;
	if (ctor && isStringArray(ctor.events)) return ctor.events;
	return undefined;
}

function isStringArray(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** Read a property value from `element`. */
export function readElementProperty(element: object, property: string): unknown {
	return (element as Record<string, unknown>)[property];
}

/**
 * Write a property value on `element`.
 *
 * For native HTML form elements (`input`, `textarea`, `select`, `option`), calls the prototype
 * setter when one exists so frameworks that install an own-property value tracker on the
 * instance (such as React) still observe the change when the subsequent event is dispatched.
 * For custom elements, assigns the property directly so element reactivity runs normally.
 */
export function writeElementProperty(element: object, property: string, value: unknown): void {
	if (isNativeFormElement(element)) {
		const setter = findPrototypeSetter(element, property);
		if (setter !== undefined) {
			setter.call(element, value);
			return;
		}
	}
	(element as Record<string, unknown>)[property] = value;
}

/** Construct a bubbling, composed DOM event (or a plain fallback when DOM globals are absent). */
export function createDomEvent(type: string, detail?: Record<string, unknown>): BindableEvent {
	if (detail !== undefined && typeof globalThis.CustomEvent === 'function') {
		return new globalThis.CustomEvent(type, {
			bubbles: true,
			composed: true,
			detail,
		}) as unknown as BindableEvent;
	}
	if (typeof globalThis.Event === 'function') {
		return new globalThis.Event(type, {
			bubbles: true,
			composed: true,
		}) as unknown as BindableEvent;
	}
	return detail !== undefined
		? { type, bubbles: true, composed: true, detail }
		: { type, bubbles: true, composed: true };
}

/** A live property/event binding on one element, suppressing feedback loops on programmatic writes. */
export interface ElementBinding {
	/**
	 * Run `apply()` while suppressing the binder's own listeners. If `apply()` did not
	 * synchronously emit a bound event, run `dispatch()` (still while suppressing the binder's
	 * own listeners) so application listeners observe the change once.
	 */
	write(apply: () => void, dispatch?: () => void): void;
	/** Remove all event listeners attached by this binding. Idempotent. */
	dispose(): void;
}

/**
 * Attach event listeners to `element` for `events`, forwarding external changes to
 * `onExternalChange` and suppressing any events emitted during `write(...)`.
 */
export function createElementBinding(
	element: BindableElement,
	events: readonly string[],
	onExternalChange: (event: BindableEvent) => void
): ElementBinding {
	const uniqueEvents = [...new Set(events)];
	let writing = false;
	let emittedDuringWrite = false;
	let disposed = false;

	const listener = (event: BindableEvent): void => {
		if (disposed) return;
		if (writing) {
			emittedDuringWrite = true;
			return;
		}
		onExternalChange(event);
	};

	for (const eventName of uniqueEvents) {
		element.addEventListener(eventName, listener);
	}

	return {
		write(apply: () => void, dispatch?: () => void): void {
			const outerWriting = writing;
			const outerEmitted = emittedDuringWrite;
			writing = true;
			emittedDuringWrite = false;
			try {
				apply();
				if (!emittedDuringWrite && dispatch !== undefined) {
					dispatch();
				}
			} finally {
				writing = outerWriting;
				emittedDuringWrite = outerEmitted;
			}
		},
		dispose(): void {
			if (disposed) return;
			disposed = true;
			for (const eventName of uniqueEvents) {
				element.removeEventListener(eventName, listener);
			}
		},
	};
}
