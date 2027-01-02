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
 * By default flushes are single-flight: each flush is chained after the previous
 * one, so writes for an ID never overlap and the last state scheduled is the last
 * one written, whatever order the network completes requests in. When the adapter
 * sets `orderedWrites: true` (for example `IndexedDbAdapter`), a flush with pending
 * changes starts its `batch` immediately without waiting for an in-flight batch's
 * completion event, relying on the adapter's FIFO write order and `flushedGeneration`
 * so a `pagehide` flush lands on unload (#3403). `destroy()` waits for every queued
 * or in-flight flush.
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
	/** Per ID, the latest generation already sent to `writeAll` or discarded, so an earlier fallback never overwrites it. */
	private flushedGeneration = new Map<string, number>();
	private changes = 0;
	/** IDs whose failure is logged: each is logged once, until a write of it succeeds. */
	private logged = new Set<string>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private destroyed = false;
	/** The end of the flush chain. Never rejects. */
	private tail: Promise<ViewStateFlushResult> = Promise.resolve({ failed: [] });
	/** A flush that is queued but has not taken its snapshot of `pending` yet. */
	private queued: Promise<ViewStateFlushResult> | null = null;
	/** IDs pending when `queued` was created or coalesced into, in case an ordered flush takes them first. */
	private queuedIds: Set<string> | null = null;
	/** True while a failed batch's per-record fallback is running, so no flush overlaps it. */
	private fallingBack = false;
	/**
	 * Latest ordered batch still owned by an uncompleted `flushOrdered`, keyed by ID, so an
	 * earlier flush covering a failed record waits for or retries it instead of resolving early.
	 */
	private inFlight = new Map<
		string,
		{
			value: Record<string, unknown>;
			generation: number | undefined;
			written: Promise<boolean>;
		}
	>();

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
		// When the adapter guarantees FIFO batch order (e.g. IndexedDB's readwrite transactions),
		// start the batch immediately instead of waiting for an in-flight flush's completion event,
		// which a page unloading in `pagehide` never receives (#3403). When nothing is pending, fall
		// through to the chain so any failure still re-queuing in `tail` is drained and reported,
		// without setting `queued` to block a later `pagehide` flush.
		if (this.adapter.orderedWrites && this.pending.size > 0 && !this.fallingBack) {
			return this.flushOrdered();
		}
		// A queued flush has not read `pending` yet, so it will include this state (or wait on any
		// ordered batch that takes these IDs once fallback ends).
		if (this.queued) {
			if (this.queuedIds) {
				for (const id of this.pending.keys()) this.queuedIds.add(id);
			}
			return this.queued;
		}

		const coveredIds = new Set(this.pending.keys());
		const run = this.tail.then((prev) => {
			if (this.queued === run) {
				this.queued = null;
				this.queuedIds = null;
			}
			return this.drain(prev.failed, coveredIds);
		});
		if (!this.adapter.orderedWrites || this.fallingBack) {
			this.queued = run;
			this.queuedIds = coveredIds;
		}
		this.tail = run;
		return run;
	}

	/** Forget a write not yet made for `id`, as a hydrate that applied the stored state does. */
	discard(id: string): void {
		const next = ++this.changes;
		this.generation.set(id, next);
		this.flushedGeneration.set(id, next);
		this.pending.delete(id);
		this.inFlight.delete(id);
	}

	async destroy(): Promise<ViewStateFlushResult> {
		this.destroyed = true;
		return this.flush();
	}

	private takePending(
		onlyIds?: ReadonlySet<string>
	): ReadonlyArray<readonly [string, Record<string, unknown>, number | undefined]> {
		const entries: Array<readonly [string, Record<string, unknown>, number | undefined]> = [];
		for (const [id, value] of this.pending.entries()) {
			if (onlyIds && !onlyIds.has(id)) continue;
			const gen = this.generation.get(id);
			if (gen !== undefined) this.flushedGeneration.set(id, gen);
			entries.push([id, value, gen] as const);
			this.pending.delete(id);
		}
		return entries;
	}

	private flushOrdered(): Promise<ViewStateFlushResult> {
		this.queued = null;
		this.queuedIds = null;
		const entries = this.takePending();
		const previous = this.tail;
		const written = this.writeAll(entries);
		for (const [id, value, generation] of entries) {
			this.inFlight.set(id, { value, generation, written });
		}
		const run = previous.then(async (prev): Promise<ViewStateFlushResult> => {
			let failed: string[] = [];
			let skipped: string[] = [];
			try {
				if (await written) {
					for (const [id] of entries) this.logged.delete(id);
				} else {
					({ failed, skipped } = await this.fallback(entries));
				}
			} finally {
				for (const [id] of entries) {
					if (this.inFlight.get(id)?.written === written) {
						this.inFlight.delete(id);
					}
				}
			}
			const idsToCheck = this.uncoveredIds(entries, failed, skipped, prev.failed);
			if (idsToCheck.size > 0) {
				const retryFailed = await this.ensureSaved(idsToCheck);
				if (retryFailed.length > 0) {
					failed = [...new Set([...failed, ...retryFailed])];
				}
			}
			return { failed };
		});
		this.tail = run;
		return run;
	}

	private async drain(
		prevFailed: readonly string[] = [],
		coveredIds: ReadonlySet<string> = new Set()
	): Promise<ViewStateFlushResult> {
		const entries = this.takePending();
		let failed: string[] = [];
		let skipped: string[] = [];
		if (entries.length > 0) {
			if (await this.writeAll(entries)) {
				for (const [id] of entries) this.logged.delete(id);
			} else {
				({ failed, skipped } = await this.fallback(entries));
			}
		}
		const idsToCheck = this.uncoveredIds(entries, failed, skipped, prevFailed, coveredIds);
		if (idsToCheck.size > 0) {
			const retryFailed = await this.ensureSaved(idsToCheck);
			if (retryFailed.length > 0) {
				failed = [...new Set([...failed, ...retryFailed])];
			}
		}
		return { failed };
	}

	/**
	 * IDs that this flush must still wait for or retry: earlier failures and queued IDs not
	 * satisfied by this flush's own entries, plus entries skipped in fallback because a newer
	 * ordered batch still owns them.
	 */
	private uncoveredIds(
		entries: readonly (readonly [string, Record<string, unknown>, number | undefined])[],
		failed: readonly string[],
		skipped: readonly string[],
		prevFailed: readonly string[],
		coveredIds?: ReadonlySet<string>
	): Set<string> {
		const failedSet = new Set(failed);
		const skippedSet = new Set(skipped);
		const attempted = new Set<string>();
		const satisfied = new Set<string>();
		for (const [id, , generation] of entries) {
			if (failedSet.has(id) || skippedSet.has(id)) continue;
			attempted.add(id);
			if (
				this.flushedGeneration.get(id) === generation &&
				!(this.pending.has(id) && this.generation.get(id) === generation)
			) {
				satisfied.add(id);
			}
		}
		const ids = new Set<string>();
		for (const id of prevFailed) {
			if (!failedSet.has(id) && !satisfied.has(id)) ids.add(id);
		}
		if (coveredIds) {
			for (const id of coveredIds) {
				if (!failedSet.has(id) && !attempted.has(id)) ids.add(id);
			}
		}
		for (const id of skipped) {
			if (!failedSet.has(id) && this.inFlight.has(id)) ids.add(id);
		}
		return ids;
	}

	private async ensureSaved(idsToCheck: ReadonlySet<string>): Promise<string[]> {
		const failed: string[] = [];
		const done = new Set<string>();

		// First, batch-retry any checked IDs sitting in `pending` that are not already owned by
		// an in-flight ordered batch, without touching unrelated pending records.
		const pendingOnlyIds = new Set<string>();
		for (const id of idsToCheck) {
			if (!this.inFlight.has(id) && this.pending.has(id)) pendingOnlyIds.add(id);
		}
		const pendingEntries = pendingOnlyIds.size > 0 ? this.takePending(pendingOnlyIds) : [];
		if (pendingEntries.length > 0) {
			if (await this.writeAll(pendingEntries)) {
				for (const [id] of pendingEntries) {
					this.logged.delete(id);
					done.add(id);
				}
			} else {
				const retry = await this.fallback(pendingEntries);
				const skippedSet = new Set(retry.skipped);
				failed.push(...retry.failed);
				for (const [id] of pendingEntries) {
					if (!skippedSet.has(id)) done.add(id);
				}
			}
		}

		// Next, for any remaining checked ID owned by a newer ordered batch, wait for that
		// batch; if it fails, retry the record here so this flush neither resolves early nor
		// hides a failure. Re-check any ID superseded by another ordered batch while awaiting.
		let remainingIds = [...idsToCheck].filter((id) => !done.has(id));
		while (remainingIds.length > 0) {
			const toFallback: Array<readonly [string, Record<string, unknown>, number | undefined]> = [];
			for (const id of remainingIds) {
				while (true) {
					const active = this.inFlight.get(id);
					if (active) {
						if (await active.written) {
							this.logged.delete(id);
							break;
						}
						// The ordered batch failed (wrote nothing). If a newer ordered batch replaced
						// it or a discard cleared it while we awaited, recheck; if superseded, stop.
						if (this.inFlight.get(id) !== active) continue;
						if (this.flushedGeneration.get(id) !== active.generation) break;
						this.inFlight.delete(id);
						toFallback.push([id, active.value, active.generation]);
						break;
					}
					const pendingValue = this.pending.get(id);
					if (pendingValue !== undefined) {
						const generation = this.generation.get(id);
						if (generation !== undefined) this.flushedGeneration.set(id, generation);
						this.pending.delete(id);
						toFallback.push([id, pendingValue, generation]);
					}
					break;
				}
			}
			if (toFallback.length === 0) break;
			const retry = await this.fallback(toFallback, { advanceOnSuccess: true });
			failed.push(...retry.failed);
			remainingIds = retry.skipped.filter((id) => this.inFlight.has(id));
		}
		return failed;
	}

	private async fallback(
		entries: readonly (readonly [string, Record<string, unknown>, number | undefined])[],
		options?: { advanceOnSuccess?: boolean }
	): Promise<{ failed: string[]; skipped: string[] }> {
		const failed: string[] = [];
		const skipped: string[] = [];
		this.fallingBack = true;
		try {
			for (const [id, value, generation] of entries) {
				// Skip entries already superseded by a newer dispatched batch or discard.
				if (this.flushedGeneration.get(id) !== generation) {
					skipped.push(id);
					continue;
				}
				if (await this.write(id, value)) {
					if (this.generation.get(id) === generation) this.pending.delete(id);
					if (options?.advanceOnSuccess && this.flushedGeneration.get(id) === generation) {
						this.flushedGeneration.set(id, ++this.changes);
					}
					continue;
				}
				failed.push(id);
				// Kept for the next flush, unless a newer state or a hydrate replaced it while it was being written.
				if (this.generation.get(id) === generation) this.pending.set(id, value);
			}
		} finally {
			this.fallingBack = false;
		}
		return { failed, skipped };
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
