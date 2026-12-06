/**
 * @fileoverview The trust lines (D54, D212), a module of their own: only the console's app entries read them in the
 * shell, so they load with the `apps` chunk rather than with the catalogs the `late` chunk shares (D115).
 */

/** What `app check`, `app-get` and an app's README say of each kind (D54). */
export const TRUST_LINES_V1 = {
	native: {
		code: 'TRUSTED_NOT_SANDBOXED',
		line: "Trusted, not sandboxed. Native apps share the shell's page, so this app's grants are a contract, not a boundary. Ship untrusted code as a view.",
	},
	view: { code: 'SANDBOXED', line: 'Sandboxed: its grants are enforced.' },
	/** A view app with `[view] runtime = "worker"` (phase 7 specification, 3.1, D212): its kind is still `view`. */
	worker: {
		code: 'SANDBOXED_WORKER',
		line: 'Sandboxed in workers: its code has no page and no network, its view is drawn from the kit, and its grants are enforced.',
	},
	mounted: { code: 'EXTERNAL', line: 'External: its results are labeled untrusted.' },
} as const;
