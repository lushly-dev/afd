import { initializeWorkerCore } from '@lushly-dev/violet-afd/worker';

let initialized = false;

/**
 * Initialize the shared command registry for API runtimes.
 *
 * The registry is global, so Vercel and Worker entrypoints both need an
 * idempotent initializer.
 */
export function initializeApiCore(): void {
	if (initialized) {
		return;
	}

	initializeWorkerCore();
	initialized = true;
}
