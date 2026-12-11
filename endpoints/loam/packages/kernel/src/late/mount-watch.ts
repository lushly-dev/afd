/**
 * @fileoverview What tells a mounted view that its app changed (phase 5 specification, 9.3's amendment for #4861, D239):
 * each journal entry this page appends, through the bus's own projection. It reads the entry and not the event table, so
 * it works on a hosted page, which projects none.
 */

import type { JournalEntry } from '@lushly-dev/afd-core';
import type { EventKindV1 } from '@lushly-dev/loam-sdk';
import type { ScopeV1 } from '../scope/records.js';

export interface MountWatch {
	/**
	 * Hear that `instance` changed, whoever changed it, in a scope the person signed in may enter. `scope` is the view's:
	 * one open in a project hears no other project's. Answers what ends it.
	 */
	watch(instance: string, scope: ScopeV1, listener: () => void): () => void;
	/**
	 * The page appended `entry`: tell its `mount-mutated`, but not a call a view of the instance made itself, whose answer
	 * the view has. One whose view closed before its answer came is `changed`'s.
	 */
	tell(entry: JournalEntry): void;
	/** `instance` changed in `scope`. */
	changed(instance: string, scope: ScopeV1): void;
}

export function createMountWatch(
	project: (
		entry: JournalEntry
	) => ReadonlyArray<{ kind: EventKindV1; instance?: string; scope: ScopeV1 }>,
	allows: (scope: ScopeV1) => boolean
): MountWatch {
	const watchers = new Set<{ instance: string; project?: string; listener: () => void }>();
	const changed: MountWatch['changed'] = (instance, scope) => {
		if (watchers.size === 0 || !allows(scope)) return;
		for (const held of [...watchers]) {
			if (held.instance !== instance) continue;
			if (
				held.project !== undefined &&
				scope.project !== undefined &&
				held.project !== scope.project
			)
				continue;
			// Inside the append: a listener that throws fails neither the call nor its record.
			try {
				held.listener();
			} catch (cause) {
				(globalThis as { reportError?(error: unknown): void }).reportError?.(cause);
			}
		}
	};
	return {
		watch(instance, { project }, listener) {
			const held = { instance, ...(project !== undefined ? { project } : {}), listener };
			watchers.add(held);
			return () => void watchers.delete(held);
		},
		tell(entry) {
			if (watchers.size === 0) return;
			const { caller, surface, confirmation } = entry.context ?? {};
			for (const { kind, instance, scope } of project(entry)) {
				if (kind !== 'mount-mutated' || instance === undefined) continue;
				// A call its view made, unless a person's later answer ran it: the view was told only that it waits.
				if (surface === 'view' && caller === instance && confirmation === undefined) continue;
				changed(instance, scope);
			}
		},
		changed,
	};
}
