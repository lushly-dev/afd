/**
 * @fileoverview Unit tests for `bindViewState` (the view-state element binder, #2275 / #2488).
 */

import { createDirectRegistry, type ZodCommandDefinition } from '@lushly-dev/afd-server';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it, vi } from 'vitest';
import { bindViewState } from './bind.js';
import { createViewStateCommands } from './commands.js';
import type { BindableElement, BindableEvent } from './element-binding.js';
import { createElementBinding } from './element-binding.js';
import { ViewStateRegistry } from './registry.js';

interface FakeElement extends BindableElement, Record<string, unknown> {
	emit(type: string, detail?: unknown): void;
	listenerCount(type: string): number;
}

function fakeElement(
	props: Record<string, unknown>,
	options: { emitOnWrite?: boolean; declaredEvents?: string[] } = {}
): FakeElement {
	const listeners = new Map<string, Set<(event: BindableEvent) => void>>();
	const el: Record<string, unknown> = {
		addEventListener(type: string, listener: (event: BindableEvent) => void) {
			const set = listeners.get(type) ?? new Set();
			set.add(listener);
			listeners.set(type, set);
		},
		removeEventListener(type: string, listener: (event: BindableEvent) => void) {
			listeners.get(type)?.delete(listener);
		},
		dispatchEvent(event: BindableEvent) {
			for (const listener of [...(listeners.get(event.type) ?? [])]) {
				listener(event);
			}
			return true;
		},
		emit(type: string, detail?: unknown) {
			(this as unknown as BindableElement).dispatchEvent({ type, bubbles: true, detail });
		},
		listenerCount(type: string) {
			return listeners.get(type)?.size ?? 0;
		},
	};
	if (options.declaredEvents) {
		el.observedEvents = options.declaredEvents;
	}
	for (const [key, initial] of Object.entries(props)) {
		let current = initial;
		Object.defineProperty(el, key, {
			enumerable: true,
			configurable: true,
			get: () => current,
			set: (next: unknown) => {
				current = next;
				if (options.emitOnWrite) {
					(el as unknown as FakeElement).emit('change', { [key]: next });
				}
			},
		});
	}
	return el as FakeElement;
}

describe('bindViewState', () => {
	it('reads and writes a single bound property and dispatches its change event without a loop', () => {
		const registry = new ViewStateRegistry();
		const panel = fakeElement({ open: false });
		const appEvents: BindableEvent[] = [];
		const onChange = vi.fn();
		panel.addEventListener('change', (event) => appEvents.push(event));

		const unbind = bindViewState(registry, 'sidebar', panel, {
			property: 'open',
			event: 'change',
			onChange,
		});

		expect(registry.get('sidebar')).toEqual({ open: false });

		// Writing via the registry updates the element, notifies app listeners once, and does not
		// trigger the binder's own external-change callback.
		const previous = registry.set('sidebar', { open: true });
		expect(previous).toEqual({ open: false });
		expect(panel.open).toBe(true);
		expect(appEvents).toHaveLength(1);
		expect(appEvents[0]?.type).toBe('change');
		expect(onChange).not.toHaveBeenCalled();

		// Writing the same value again dispatches no redundant event.
		registry.set('sidebar', { open: true });
		expect(appEvents).toHaveLength(1);

		// A person changing the element externally updates live reads and calls onChange.
		panel.open = false;
		panel.emit('change', { open: false });
		expect(registry.get('sidebar')).toEqual({ open: false });
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange).toHaveBeenCalledWith({ open: false });

		unbind();
		expect(registry.has('sidebar')).toBe(false);
		expect(panel.listenerCount('change')).toBe(1); // only the app listener remains
	});

	it('supports multiple properties, replace, and undo through view-state commands', async () => {
		const registry = new ViewStateRegistry();
		const drawer = fakeElement({ open: false, tab: 'info' });
		const unbind = bindViewState(registry, 'drawer', drawer, {
			properties: ['open', 'tab'],
			event: 'change',
		});
		const direct = createDirectRegistry(
			createViewStateCommands(registry) as ZodCommandDefinition[]
		);

		const setResult = await direct.execute('view-state-set', {
			id: 'drawer',
			state: { open: true, tab: 'settings' },
		});
		expect(setResult.success).toBe(true);
		expect(drawer.open).toBe(true);
		expect(drawer.tab).toBe('settings');
		expect(setResult.undoCommand).toBe('view-state-set');

		// Replace restores omitted keys to their initial bound values.
		registry.replace('drawer', { open: true });
		expect(drawer.open).toBe(true);
		expect(drawer.tab).toBe('info');

		// Undo command puts back the snapshot before setResult.
		const undoResult = await direct.execute(
			setResult.undoCommand as string,
			setResult.undoArgs as Record<string, unknown>
		);
		expect(undoResult.success).toBe(true);
		expect(drawer.open).toBe(false);
		expect(drawer.tab).toBe('info');

		unbind();
	});

	it('does not dispatch a duplicate event when a non-Quiet element emits during property assignment', () => {
		const registry = new ViewStateRegistry();
		const panel = fakeElement({ open: false }, { emitOnWrite: true });
		const appEvents: BindableEvent[] = [];
		const onChange = vi.fn();
		panel.addEventListener('change', (event) => appEvents.push(event));

		const unbind = bindViewState(registry, 'panel', panel, {
			property: 'open',
			onChange,
		});

		registry.set('panel', { open: true });
		expect(appEvents).toHaveLength(1);
		expect(onChange).not.toHaveBeenCalled();

		unbind();
	});

	it('schedules persistence when an external element event fires', async () => {
		const adapter = new MemoryAdapter();
		const registry = new ViewStateRegistry({ adapter, debounceMs: 10 });
		const panel = fakeElement({ open: false });
		const unbind = bindViewState(registry, 'panel', panel, { property: 'open' });

		panel.open = true;
		panel.emit('change');
		const flushed = await registry.flush();
		expect(flushed.failed).toEqual([]);

		const stored = await adapter.get<{ value: Record<string, unknown> }>('settings', 'panel');
		expect(stored?.value).toEqual({ open: true });

		unbind();
		await registry.destroy();
	});

	it('teardown is idempotent and does not unregister a re-registered handler', () => {
		const registry = new ViewStateRegistry();
		const el = fakeElement({ open: false });
		const unbind = bindViewState(registry, 'panel', el, { property: 'open' });

		registry.unregister('panel');
		registry.register('panel', { get: () => ({ open: true }), set: () => {} });

		unbind();
		unbind();

		expect(registry.has('panel')).toBe(true);
		expect(registry.get('panel')).toEqual({ open: true });
		expect(el.listenerCount('change')).toBe(0);
	});

	it('fails at bind time for invalid options, missing or read-only properties, undeclared events, and duplicates', () => {
		const registry = new ViewStateRegistry();
		const el = fakeElement({ open: false }, { declaredEvents: ['change'] });
		Object.defineProperty(el, 'readOnlyProp', { get: () => 'fixed', enumerable: true });
		Object.defineProperty(el, 'frozenProp', { value: 'fixed', writable: false, enumerable: true });

		expect(() => bindViewState(registry, '', el, { property: 'open' })).toThrow(/non-empty id/);
		expect(() => bindViewState(registry, 'p', {} as BindableElement, { property: 'open' })).toThrow(
			/addEventListener/
		);
		expect(() => bindViewState(registry, 'p', el, {})).toThrow(/property.*properties/);
		expect(() =>
			bindViewState(registry, 'p', el, { property: 'open', properties: ['open'] })
		).toThrow(/property.*properties/);
		expect(() => bindViewState(registry, 'p', el, { properties: [] })).toThrow(/at least one/);
		expect(() => bindViewState(registry, 'p', el, { property: 'missing' })).toThrow(
			/does not have property "missing"/
		);
		expect(() => bindViewState(registry, 'p', el, { property: 'readOnlyProp' })).toThrow(
			/not writable/
		);
		expect(() => bindViewState(registry, 'p', el, { property: 'frozenProp' })).toThrow(
			/not writable/
		);
		expect(() => bindViewState(registry, 'p', el, { property: 'open', event: 'toggle' })).toThrow(
			/does not declare event "toggle"/
		);
		expect(() => bindViewState(registry, 'p', el, { property: 'open', event: '' })).toThrow(
			/Invalid event name/
		);

		// Duplicate registration throws and cleans up listeners on the second element.
		const first = fakeElement({ open: false });
		const second = fakeElement({ open: false });
		const unbind = bindViewState(registry, 'dup', first, { property: 'open' });
		expect(() => bindViewState(registry, 'dup', second, { property: 'open' })).toThrow(
			/already registered/
		);
		expect(second.listenerCount('change')).toBe(0);
		expect(registry.has('dup')).toBe(true);
		unbind();
	});

	it('keeps handler ownership internal on ViewStateRegistry', () => {
		const registry = new ViewStateRegistry();
		expect('isRegistered' in registry).toBe(false);
	});

	it('clones initial values so in-place mutation does not corrupt replace defaults', () => {
		const registry = new ViewStateRegistry();
		const el = fakeElement({ items: ['a'] });
		const unbind = bindViewState(registry, 'list', el, { property: 'items' });

		(el.items as string[]).push('mutated');
		registry.replace('list', {});
		expect(el.items).toEqual(['a']);

		unbind();
	});

	it('ignores events from an unregistered element after another handler takes its id', async () => {
		const adapter = new MemoryAdapter();
		const registry = new ViewStateRegistry({ adapter, debounceMs: 10 });
		const oldEl = fakeElement({ items: ['a'] });
		const oldOnChange = vi.fn();
		const unbind = bindViewState(registry, 'list', oldEl, {
			property: 'items',
			onChange: oldOnChange,
		});

		registry.unregister('list');
		registry.register('list', { get: () => ({ items: ['replacement'] }), set: () => {} });
		oldEl.items = ['stale'];
		oldEl.emit('change');
		expect(oldOnChange).not.toHaveBeenCalled();
		await registry.flush();
		expect(await adapter.get('settings', 'list')).toBeNull();

		unbind();
		await registry.destroy();
	});

	it('preserves outer emittedDuringWrite across re-entrant createElementBinding writes', () => {
		const el = fakeElement({ a: 1, b: 1 });
		const dispatched: BindableEvent[] = [];
		const binding = createElementBinding(el, ['change'], () => {});
		el.addEventListener('change', (event) => {
			dispatched.push(event);
			if (el.b === 1) {
				binding.write(
					() => {
						el.b = 2;
					},
					() => el.dispatchEvent({ type: 'change', bubbles: true })
				);
			}
		});

		binding.write(
			() => {
				el.a = 2;
				// Non-Quiet element emits synchronously during apply(), triggering the re-entrant write above.
				el.dispatchEvent({ type: 'change', bubbles: true });
			},
			() => el.dispatchEvent({ type: 'change', bubbles: true })
		);

		// One event from outer apply() + one event from inner dispatch(); outer dispatch() must NOT run.
		expect(dispatched).toHaveLength(2);
		binding.dispose();
	});
});
