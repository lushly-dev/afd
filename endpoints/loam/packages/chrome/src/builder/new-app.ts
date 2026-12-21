/** @fileoverview New app opens Builder directly from either navigation bar. */

import type { LoamShell } from '../elements/shell.js';

/**
 * New app (phase 7 specification, 7.1): the builder opens, focus on the title the new app is created with, which
 * `app-create` takes when the person submits it. A failure is a `danger` toast. True when it opened.
 */
export async function runApp(host: LoamShell): Promise<boolean> {
	const kernel = host.kernel;
	if (!kernel) return false;
	const opened = await kernel.call('section-open', { section: 'builder' });
	if (!opened.success) {
		void kernel.call('toast-show', {
			tone: 'danger',
			durationMs: 30_000,
			message: `The builder could not open: ${opened.error?.message ?? 'it failed'}`.slice(0, 200),
		});
		return false;
	}
	const view = host.ownerDocument.defaultView ?? window;
	// The builder's chunk loads after the state changes: its title field once it is there, for up to 10 s of a slow load
	// (the section's own focus leaves focus already in it alone).
	const deadline = view.performance.now() + 10_000;
	while (view.performance.now() < deadline) {
		const main = host.shadowRoot?.querySelector('loam-main');
		const builder = main?.querySelector<HTMLElement & { focusTitle?(): void }>('loam-builder');
		if (builder?.isConnected && builder.focusTitle) {
			builder.focusTitle();
			return true;
		}
		await new Promise((resolve) => view.requestAnimationFrame(resolve));
	}
	return true;
}
