/**
 * @fileoverview Where the kernel's chain tells of an agent's calls (#5635): around a whole call, as its command is
 * reached, and as a question it asked ends. What a message says is worked out in `activity/feed.ts`, a chunk loaded with the first
 * listener, so a page where nobody listens loads and works out nothing.
 */

import type { ActivityDeps, ActivityFeed } from '../activity/feed.js';
import type { ActivityV1 } from '../types.js';
import { withConnectedApps } from './connected.js';
import type { ConnectedPageDeps } from './connected-page.js';
import type { PageWatchDeps } from './connected-watch.js';
import type { LateParts } from './types.js';

/**
 * `parts` with its two ends of the chain watched: the auth gate, first, and the confirmations' gate, last. What connected
 * apps hold is asked for from here too, by `connected.ts`.
 */
export function withActivity(
	parts: Omit<LateParts, 'activity'>,
	deps: ActivityDeps & PageWatchDeps & ConnectedPageDeps
): LateParts {
	let feed: ActivityFeed | undefined;
	const { wrappers, confirmations, copilot } = parts;
	const { observeGate } = wrappers;
	const { gate: asks } = confirmations;
	// Set in place, not copied: `late` is at its size limit (#5635).
	wrappers.observeGate = (gate, onFinally) => {
		const first = observeGate(gate, onFinally);
		return (name, input, context, next) => {
			const run = () => first(name, input, context, next);
			return feed ? feed.follow(name, input, context, run) : run();
		};
	};
	confirmations.gate = (name, input, context, next) =>
		asks(name, input, context, () => {
			feed?.reached(context);
			return next();
		});
	return Object.assign(withConnectedApps(parts, deps), {
		activity: {
			// Listeners that come together share the first's feed.
			subscribe: (listener: (message: ActivityV1) => void) =>
				import('../activity/feed.js').then((made) => {
					feed ??= made.openFeed(copilot, deps);
					return feed.subscribe(listener);
				}),
		},
	});
}
