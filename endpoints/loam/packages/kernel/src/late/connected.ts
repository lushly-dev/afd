/**
 * @fileoverview When Loam asks connected apps what they hold (D263), told of each finished call by the kernel. What
 * decides it is `connected-watch.ts`, loaded once an app that declares a document type has connected, so a page with no
 * such app loads and does nothing. A tab that shows such a document loads the same chunk (D270).
 */

import { sessionActor } from '../scope/middleware.js';
import type { KernelEvent } from '../types.js';
import { connectedParts } from './command-kit.js';
import type { ConnectedPageDeps } from './connected-page.js';
import type { ConnectedWatch, PageWatchDeps } from './connected-watch.js';
import type { LateParts } from './types.js';

/** `parts` with its ear for finished calls, and what a document's tab shows. */
export function withConnectedApps<T extends Pick<LateParts, 'bus'>>(
	parts: T,
	deps: PageWatchDeps & ConnectedPageDeps
): T & Pick<LateParts, 'heard' | 'documentPage'> {
	let watch: ConnectedWatch | undefined;
	/** What ends the watches of each open page of a document whose app no longer takes them. */
	const pages = new Set<() => void>();
	return Object.assign(parts, {
		// Asked for the person whose window shows the tab: a server and a replay have none.
		documentPage:
			deps.gated || deps.internals?.replaying
				? undefined
				: async (document: string, options?: { look?: boolean }) => {
						// Before this chunk is waited for, so whoever signs in meanwhile is not the one who looked (#6171).
						const looks = sessionActor(deps.auth, deps.clock);
						const made = await connectedParts();
						return made.documentPage(deps, parts.bus.mounts, document, looks, options, pages);
					},
		heard(event: KernelEvent) {
			for (const recheck of pages) recheck();
			// Every other reason to ask comes after an app that could be asked has connected.
			if (
				watch ||
				(event.command === 'app-instance-refresh' &&
					event.success &&
					deps.apps().mountedManifest?.(event.instance as string)?.ui?.documents)
			)
				// Where it does not load, that is reported, and the next event tries again.
				connectedParts()
					.then((made) => {
						watch ??= made.pageWatch(deps);
						watch.heard(event);
					})
					.catch((cause) =>
						(globalThis as { reportError?(error: unknown): void }).reportError?.(cause)
					);
		},
	});
}
