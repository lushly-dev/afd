/**
 * @fileoverview Element binder for {@link ViewStateRegistry}: binds a DOM or custom element's
 * settable property (or properties) and change event(s) to a view-state ID, on the same binding
 * core used by Controls.
 */

import {
	assertBindableElement,
	assertSupportedEvent,
	assertWritableProperty,
	type BindableElement,
	createDomEvent,
	createElementBinding,
	readElementProperty,
	writeElementProperty,
} from './element-binding.js';
import { isViewStateHandlerRegistered, type ViewStateRegistry } from './registry.js';
import type { ViewStateHandler } from './types.js';

function clonePropertyValue<T>(value: T): T {
	if (value === null || typeof value !== 'object') return value;
	try {
		return structuredClone(value);
	} catch {
		return Array.isArray(value) ? ([...value] as T) : ({ ...value } as T);
	}
}

/** Options for {@link bindViewState}. */
export interface BindViewStateOptions {
	/** Single settable property on the element to bind (mutually exclusive with `properties`). */
	property?: string;
	/** Multiple settable properties on the element to bind (mutually exclusive with `property`). */
	properties?: readonly string[];
	/**
	 * Event name (or names) emitted when the element's bound state changes.
	 * The first event name is dispatched after programmatic `set` / `replace` writes when the
	 * element did not emit it synchronously.
	 *
	 * @default 'change'
	 */
	event?: string | readonly string[];
	/** Called when the element emits a bound event from outside `registry.set` / `registry.replace`. */
	onChange?: (state: Record<string, unknown>) => void;
}

function resolveProperties(options: BindViewStateOptions): string[] {
	const hasSingle = options.property !== undefined;
	const hasMany = options.properties !== undefined;
	if (hasSingle === hasMany) {
		throw new Error('bindViewState requires either `property` or `properties`');
	}
	const list = hasSingle
		? [options.property as string]
		: [...(options.properties as readonly string[])];
	if (list.length === 0) {
		throw new Error('bindViewState requires at least one property');
	}
	return [...new Set(list)];
}

function resolveEvents(event: BindViewStateOptions['event']): string[] {
	if (event === undefined) return ['change'];
	const list = typeof event === 'string' ? [event] : [...event];
	if (list.length === 0) {
		throw new Error('bindViewState requires at least one event name');
	}
	return [...new Set(list)];
}

/**
 * Bind a DOM or custom element's settable properties and change event(s) to a
 * {@link ViewStateRegistry} ID.
 *
 * - Reading via `registry.get(id)` or `view-state-get` reads the live element properties.
 * - Writing via `registry.set(id, partial)`, `registry.replace(id, state)` or `view-state-set`
 *   updates the element properties and dispatches the primary change event (unless the element
 *   already emitted it synchronously), suppressing feedback loops in the binder's own listener.
 * - When a person changes the element directly and it emits a bound event, the registry schedules
 *   persistence (if configured) and calls `options.onChange` with the live state snapshot.
 *
 * @returns A cleanup function that removes all event listeners and unregisters the ID if this
 *   binding still owns it. Idempotent.
 */
export function bindViewState(
	registry: ViewStateRegistry,
	id: string,
	element: BindableElement,
	options: BindViewStateOptions
): () => void {
	if (typeof id !== 'string' || id === '') {
		throw new Error('bindViewState requires a non-empty id');
	}
	assertBindableElement(element);
	const properties = resolveProperties(options);
	const events = resolveEvents(options.event);
	for (const prop of properties) {
		assertWritableProperty(element, prop);
	}
	for (const eventName of events) {
		assertSupportedEvent(element, eventName);
	}

	const primaryEvent = events[0] as string;
	const initialValues = new Map<string, unknown>(
		properties.map((prop) => [prop, clonePropertyValue(readElementProperty(element, prop))])
	);

	const readSnapshot = (): Record<string, unknown> => {
		const snapshot: Record<string, unknown> = {};
		for (const prop of properties) {
			snapshot[prop] = readElementProperty(element, prop);
		}
		return snapshot;
	};

	const binding = createElementBinding(element, events, () => {
		if (!isViewStateHandlerRegistered(registry, id, handler)) return;
		registry.notify(id);
		options.onChange?.(readSnapshot());
	});

	const applyWrites = (entries: Array<[string, unknown]>): void => {
		const changed: Record<string, unknown> = {};
		let anyChanged = false;
		for (const [prop, nextValue] of entries) {
			if (!Object.is(readElementProperty(element, prop), nextValue)) {
				changed[prop] = nextValue;
				anyChanged = true;
			}
		}
		if (!anyChanged) return;
		binding.write(
			() => {
				for (const [prop, nextValue] of Object.entries(changed)) {
					writeElementProperty(element, prop, nextValue);
				}
			},
			() => {
				element.dispatchEvent(createDomEvent(primaryEvent, changed));
			}
		);
	};

	const handler: ViewStateHandler = {
		get: readSnapshot,
		set(partial) {
			const entries: Array<[string, unknown]> = [];
			for (const prop of properties) {
				if (Object.hasOwn(partial, prop)) {
					entries.push([prop, partial[prop]]);
				}
			}
			applyWrites(entries);
		},
		replace(state) {
			const entries: Array<[string, unknown]> = properties.map((prop) => [
				prop,
				Object.hasOwn(state, prop) ? state[prop] : clonePropertyValue(initialValues.get(prop)),
			]);
			applyWrites(entries);
		},
	};

	try {
		registry.register(id, handler);
	} catch (error) {
		binding.dispose();
		throw error;
	}

	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		binding.dispose();
		if (isViewStateHandlerRegistered(registry, id, handler)) {
			registry.unregister(id);
		}
	};
}
