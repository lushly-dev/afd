/**
 * @fileoverview Leading-edge persistence for Loam's view-state writes (#6193): the first change to
 * a view-state record starts writing to IndexedDB at once, while repeated changes to the same
 * record within the 300 ms debounce window stay coalesced onto the trailing timer.
 *
 * Single choices (sorting the documents list, toggling a pane, releasing a pointer resize handle,
 * opening a folder) then begin their IndexedDB transaction as the command runs instead of waiting
 * 300 ms for `pagehide`, which Safari and WebKit can tear down before an unload-time write commits.
 * Repeated writes to the same record inside 300 ms (such as holding arrow keys on a resize handle,
 * or opening a folder and then changing the sort order right away) still coalesce onto the
 * trailing 300 ms timer.
 */

import type { ViewStateRegistry } from '@lushly-dev/afd-view-state';
import type { DataAdapter } from '@lushly-dev/local-db';
import { personalWrites, type QuietRunner } from '../identity/personal-writes.js';
import type { PersonalStore } from '../scope/personal.js';

/** Same 300 ms window as `ViewStateRegistry`'s default debounce. */
const VIEW_STATE_LEAD_MS = 300;

export interface LeadViewStateOptions {
	/** Whether in-memory resets during a person switch are running and must not flush or cool down. */
	isQuiet?: () => boolean;
	/** The person the shell is for; switching people clears cooldowns so one person never delays another. */
	person?: () => string | undefined;
	/** Clock for the cooldown window; defaults to `Date.now`. */
	clock?: () => number;
	/** Skip leading flushes during journal replay or on a principal-gated server kernel. */
	disabled?: boolean;
}

/**
 * Wrap `viewState.notify` so an idle record flushes immediately while repeated writes to the same
 * record inside 300 ms stay on `ViewStateRegistry`'s trailing debounce timer.
 */
export function leadViewStateWrites(
	viewState: Pick<ViewStateRegistry, 'notify' | 'flush'>,
	options: LeadViewStateOptions = {}
): void {
	if (options.disabled) return;
	const now = options.clock ?? Date.now;
	const notify = viewState.notify.bind(viewState);
	const lastWrite = new Map<string, number>();
	let lastPerson = options.person?.();

	Object.assign(viewState, {
		notify(id: string): void {
			notify(id);
			if (options.isQuiet?.()) {
				lastWrite.clear();
				return;
			}
			const currentPerson = options.person?.();
			if (currentPerson !== lastPerson) {
				lastWrite.clear();
				lastPerson = currentPerson;
			}
			const at = now();
			const previous = lastWrite.get(id);
			lastWrite.set(id, at);
			if (previous === undefined || at < previous || at - previous >= VIEW_STATE_LEAD_MS) {
				void viewState.flush();
			}
		},
	});
}

/** Wire `personalWrites` (in provider mode) and leading-edge persistence from stage B's `LateDeps`. */
export function wireLeadViewState(
	deps: {
		personal?: PersonalStore;
		store: DataAdapter;
		viewState: ViewStateRegistry;
		internals?: { replaying?: boolean };
		gated?: boolean;
	},
	shellPerson: () => string | undefined,
	settledPerson: () => string | undefined
): QuietRunner | undefined {
	const quiet =
		deps.personal && personalWrites(deps.personal, deps.store, deps.viewState, shellPerson);
	// Uses wall time (`Date.now`), matching `DebouncedPersistence`'s `setTimeout` and never consuming
	// `deps.clock`, whose ticks are pinned by deterministic journal tests.
	leadViewStateWrites(deps.viewState, {
		isQuiet: quiet?.active,
		person: settledPerson,
		disabled: deps.internals?.replaying === true || deps.gated === true,
	});
	return quiet;
}
