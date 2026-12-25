import { DebouncedPersistence } from './persistence.js';
import type {
	PersistedViewState,
	ViewStateEntry,
	ViewStateFlushResult,
	ViewStateHandler,
	ViewStateRegistryOptions,
} from './types.js';

/**
 * Take a snapshot that is independent from a handler's mutable state.
 * structuredClone preserves nested values and cyclic objects where supported;
 * the fallback keeps the registry usable for legacy states containing values
 * that structuredClone cannot copy (for example, functions).
 */
function cloneState<T>(state: T): T {
	try {
		return structuredClone(state);
	} catch {
		return cloneRecord(state, new WeakMap<object, unknown>());
	}
}

function cloneRecord<T>(value: T, seen: WeakMap<object, unknown>): T {
	if (value === null || typeof value !== 'object') return value;

	const objectValue = value as object;
	const existing = seen.get(objectValue);
	if (existing !== undefined) return existing as T;

	if (value instanceof Date) {
		return new Date(value) as T;
	}
	if (Array.isArray(value)) {
		const copy: unknown[] = [];
		seen.set(objectValue, copy);
		for (const item of value) copy.push(cloneRecord(item, seen));
		return copy as T;
	}

	const copy: Record<string, unknown> = {};
	seen.set(objectValue, copy);
	for (const [key, item] of Object.entries(value)) {
		copy[key] = cloneRecord(item, seen);
	}
	return copy as T;
}

function requireHandler(handlers: Map<string, ViewStateHandler>, id: string): ViewStateHandler {
	const handler = handlers.get(id);
	if (!handler) {
		throw new Error(`View state "${id}" is not registered`);
	}
	return handler;
}

function applyWrite(
	registry: ViewStateRegistry,
	id: string,
	handler: ViewStateHandler,
	write: () => void
): Record<string, unknown> {
	const previous = cloneState(handler.get());
	write();
	registry.notify(id);
	return previous;
}

/** Internal ownership check for `bindViewState`; not part of the public class surface. */
export function isViewStateHandlerRegistered(
	registry: ViewStateRegistry,
	id: string,
	handler: ViewStateHandler
): boolean {
	return (
		(registry as unknown as { handlers?: Map<string, ViewStateHandler> }).handlers?.get(id) ===
		handler
	);
}

/**
 * Central registry for UI view state handlers.
 *
 * Components register get/set handlers by ID. The registry coordinates
 * reads, writes, persistence, and hydration — making every layout
 * decision accessible through the AFD command system.
 */
export class ViewStateRegistry {
	private handlers = new Map<string, ViewStateHandler>();
	private persistence: DebouncedPersistence | null = null;
	private readonly adapter: ViewStateRegistryOptions['adapter'];
	private readonly table: string;
	private readonly category: string;

	constructor(options: ViewStateRegistryOptions = {}) {
		this.table = options.table ?? 'settings';
		this.category = options.category ?? 'view-state';
		this.adapter = options.adapter;

		if (options.adapter) {
			this.persistence = new DebouncedPersistence(
				options.adapter,
				this.table,
				this.category,
				options.debounceMs ?? 300
			);
		}
	}

	/** Register a view state handler. Throws if ID already registered. */
	register(id: string, handler: ViewStateHandler): void {
		if (this.handlers.has(id)) {
			throw new Error(`View state "${id}" is already registered`);
		}
		this.handlers.set(id, handler);
	}

	/** Remove a handler. No-op if unknown. */
	unregister(id: string): void {
		this.handlers.delete(id);
	}

	/**
	 * Schedule persistence for an ID whose state changed directly on the underlying view
	 * (for example, from a user event on a bound element) without invoking `handler.set`.
	 */
	notify(id: string): void {
		const handler = this.handlers.get(id);
		if (handler) this.persistence?.schedule(id, cloneState(handler.get()));
	}

	/** Check if a handler is registered. */
	has(id: string): boolean {
		return this.handlers.has(id);
	}

	/** Get current state for an ID. Returns null if not registered. */
	get(id: string): Record<string, unknown> | null {
		const handler = this.handlers.get(id);
		return handler ? cloneState(handler.get()) : null;
	}

	/** Check whether a handler can replace its complete state. */
	supportsReplace(id: string): boolean {
		return typeof this.handlers.get(id)?.replace === 'function';
	}

	/** Apply partial state. Returns a detached previous state snapshot. */
	set(id: string, partial: Partial<Record<string, unknown>>): Record<string, unknown> {
		const handler = requireHandler(this.handlers, id);
		return applyWrite(this, id, handler, () => handler.set(cloneState(partial)));
	}

	/**
	 * Replace complete state. Throws when the registered handler only supports
	 * the legacy partial merge operation.
	 */
	replace(id: string, state: Record<string, unknown>): Record<string, unknown> {
		const handler = requireHandler(this.handlers, id);
		if (!handler.replace) {
			throw new Error(`View state "${id}" does not support complete replacement`);
		}
		return applyWrite(this, id, handler, () => handler.replace?.(cloneState(state)));
	}

	/** List all registered view states. */
	list(): ViewStateEntry[] {
		return [...this.handlers.entries()].map(([id, handler]) => ({
			id,
			state: cloneState(handler.get()),
		}));
	}

	/**
	 * Load persisted states from adapter and hydrate registered handlers. A handler that throws on its
	 * state is logged by ID and skipped; the others still get theirs.
	 */
	async hydrate(): Promise<void> {
		await this.load(async (adapter) => {
			const result = await adapter.list<PersistedViewState>(this.table, {
				category: this.category,
			});
			return result.data;
		});
	}

	/**
	 * The same read as {@link hydrate} for one ID, so a handler registered later
	 * gets its persisted state without the others' being written over. A missing
	 * record, or one in another category, leaves the handler as it is.
	 *
	 * Await it before any `set` or `replace` on this ID: the record is applied
	 * over the handler's state, and a write scheduled for it and not yet made is
	 * dropped, so a change made first is lost. One already being written still
	 * reaches the adapter, and is not kept if it fails.
	 */
	async hydrateOne(id: string): Promise<void> {
		if (!this.handlers.has(id)) return;

		await this.load(async (adapter) => {
			const record = await adapter.get<PersistedViewState>(this.table, id);
			return record?.category === this.category ? [record] : [];
		});
	}

	/**
	 * Immediately write all pending persistence. Resolves with the IDs whose write failed, which are kept and
	 * written again by the next flush; with no adapter, none. Never rejects.
	 */
	async flush(): Promise<ViewStateFlushResult> {
		return this.persistence?.flush() ?? { failed: [] };
	}

	/** Flush pending writes and clear all handlers. */
	async destroy(): Promise<void> {
		await this.persistence?.destroy();
		this.handlers.clear();
	}

	private async load(
		read: (
			adapter: NonNullable<ViewStateRegistryOptions['adapter']>
		) => Promise<PersistedViewState[]>
	): Promise<void> {
		if (!this.adapter) return;

		try {
			for (const record of await read(this.adapter)) {
				const handler = this.handlers.get(record.id);
				if (!handler || !record.value) continue;
				// Caught per record, so a handler that refuses its state does not cost the others theirs.
				try {
					handler.set(cloneState(record.value));
					// The store's state is now the handler's: a write kept from a failed flush would overwrite it.
					this.persistence?.discard(record.id);
				} catch (err) {
					console.warn('[afd-view-state] Hydration failed for "%s":', record.id, err);
				}
			}
		} catch (err) {
			console.warn('[afd-view-state] Hydration failed:', err);
		}
	}
}
