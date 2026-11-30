import type { ViewStateFlushResult, ViewStateRegistryOptions } from './types.js';

/**
 * Whether an adapter error means the record does not exist yet: an HTTP 404
 * (`HttpAdapter` throws `Error('HTTP 404: ...')`), a `status`/`statusCode` of
 * 404, or a `code` ending in `NOT_FOUND`.
 */
function isNotFoundError(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false;
	const { status, statusCode, code, message } = error as Record<string, unknown>;
	if (status === 404 || statusCode === 404) return true;
	if (typeof code === 'string' && /NOT_FOUND$/i.test(code)) return true;
	return typeof message === 'string' && /^HTTP 404\b/.test(message);
}

/**
 * Batches rapid state changes into debounced adapter writes.
 * Internal module — not exported from the package.
 *
 * Flushes are single-flight: each flush is chained after the previous one, so
 * writes for an ID never overlap and the last state scheduled is the last one
 * written, whatever order the network completes requests in. A flush requested
 * while another is running re-runs afterwards for the state that changed
 * meanwhile. `destroy()` waits for every queued flush.
 *
 * A flush writes every pending record in one `batch` of `POST`s, which replace each record whole and read
 * nothing first, so `IndexedDbAdapter` requests them all at once and a flush started in `pagehide` lands
 * although the page gets no more events (#660). When the batch fails, each record is written on its own, by
 * `update` and, for a missing record, `create`, so one bad record does not hold back the others.
 *
 * A write that fails is kept, unless a newer state for its ID was scheduled meanwhile, and tried again by the
 * next flush; the flush that failed reports its ID.
 */
export class DebouncedPersistence {
	private pending = new Map<string, Record<string, unknown>>();
	/** Per ID, renewed by every `schedule` and `discard`: a failed write is kept only while it is unchanged. */
	private generation = new Map<string, number>();
	private changes = 0;
	/** IDs whose failure is logged: each is logged once, until a write of it succeeds. */
	private logged = new Set<string>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private destroyed = false;
	/** The end of the flush chain. Never rejects. */
	private tail: Promise<unknown> = Promise.resolve();
	/** A flush that is queued but has not taken its snapshot of `pending` yet. */
	private queued: Promise<ViewStateFlushResult> | null = null;

	constructor(
		private readonly adapter: NonNullable<ViewStateRegistryOptions['adapter']>,
		private readonly table: string,
		private readonly category: string,
		private readonly debounceMs: number
	) {}

	schedule(id: string, state: Record<string, unknown>): void {
		if (this.destroyed) return;
		this.generation.set(id, ++this.changes);
		this.pending.set(id, state);
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.flush();
		}, this.debounceMs);
	}

	/**
	 * Write everything scheduled so far. Resolves once those writes, and any
	 * flush already running, have finished, with the IDs whose write failed.
	 * Never rejects: failed writes are logged, and kept for the next flush.
	 */
	flush(): Promise<ViewStateFlushResult> {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		// A queued flush has not read `pending` yet, so it will include this state.
		if (this.queued) return this.queued;

		const run = this.tail.then(() => {
			this.queued = null;
			return this.drain();
		});
		this.queued = run;
		this.tail = run;
		return run;
	}

	/** Forget a write not yet made for `id`, as a hydrate that applied the stored state does. */
	discard(id: string): void {
		this.generation.set(id, ++this.changes);
		this.pending.delete(id);
	}

	async destroy(): Promise<ViewStateFlushResult> {
		this.destroyed = true;
		return this.flush();
	}

	private async drain(): Promise<ViewStateFlushResult> {
		const entries = [...this.pending.entries()].map(
			([id, value]) => [id, value, this.generation.get(id)] as const
		);
		this.pending.clear();
		if (entries.length === 0) return { failed: [] };
		if (await this.writeAll(entries)) {
			for (const [id] of entries) this.logged.delete(id);
			return { failed: [] };
		}
		const failed: string[] = [];
		for (const [id, value, generation] of entries) {
			if (await this.write(id, value)) continue;
			failed.push(id);
			// Kept for the next flush, unless a newer state or a hydrate replaced it while it was being written.
			if (this.generation.get(id) === generation) this.pending.set(id, value);
		}
		return { failed };
	}

	/** The stored record for `value`, without its ID. */
	private record(value: Record<string, unknown>): Record<string, unknown> {
		return { category: this.category, value, updatedAt: new Date().toISOString() };
	}

	/** Whether one batch stored every entry. A batch that fails or rejects writes nothing. */
	private async writeAll(
		entries: readonly (readonly [string, Record<string, unknown>, unknown])[]
	): Promise<boolean> {
		const path = `/${encodeURIComponent(this.table)}`;
		try {
			const result = await this.adapter.batch(
				entries.map(([id, value]) => ({
					method: 'POST',
					path,
					body: { id, ...this.record(value) },
				}))
			);
			return result?.summary?.failed === 0 && result.summary.success === entries.length;
		} catch {
			return false;
		}
	}

	/**
	 * Whether the store now holds `value` for `id`. A failure is logged once until a write of `id` succeeds, since a
	 * kept write is tried again by every flush.
	 */
	private async write(id: string, value: Record<string, unknown>): Promise<boolean> {
		const record = this.record(value);
		let saved = false;
		let error: unknown;
		try {
			await this.adapter.update(this.table, id, record);
			saved = true;
		} catch (updateError) {
			error = updateError;
		}
		if (!saved && (await this.isMissing(id, error))) {
			try {
				await this.adapter.create(this.table, { id, ...record });
				saved = true;
			} catch (createError) {
				error = createError;
			}
		}
		if (saved) return this.logged.delete(id) || true;
		if (!this.logged.has(id)) {
			this.logged.add(id);
			console.warn(`[afd-view-state] Failed to persist "${id}":`, error);
		}
		return false;
	}

	/**
	 * Whether a failed update failed because the record does not exist. When
	 * the error does not say so, ask the adapter: `get` returns null for a
	 * missing record.
	 */
	private async isMissing(id: string, updateError: unknown): Promise<boolean> {
		if (isNotFoundError(updateError)) return true;
		try {
			const existing = await this.adapter.get(this.table, id);
			return existing === null || existing === undefined;
		} catch {
			return false;
		}
	}
}
