/**
 * Stands in for `@tanstack/ai-event-client` in the sandboxed runtime worker chunks (phase 5, 3.2):
 * the `blob:` worker has no DevTools event bus, so TanStack's default `devtoolsMiddleware` and
 * `aiEventClient.emit` are no-ops there.
 */
export const aiEventClient = {
	emit() {},
};

export function devtoolsMiddleware() {
	return { name: 'devtools-noop' };
}
