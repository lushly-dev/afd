import { defineConfig } from 'vitest/config';

/**
 * P6-D8's Node suite (phase 6 specification, 10.5): `DesktopStoreAdapter` and `DesktopJournalSink` from `web` against
 * the real Rust store, through `store_harness` over stdio. It needs no WebDriver, so every `loam-desktop.yml` job runs
 * it after `cargo test`, macOS included. `test/store/setup.ts` builds the harness first.
 */
export default defineConfig({
	test: {
		reporters: process.env.GITHUB_ACTIONS === 'true' ? ['verbose', 'github-actions'] : ['verbose'],
		include: ['test/store/**/*.test.ts'],
		globalSetup: ['test/store/setup.ts'],
		environment: 'node',
		testTimeout: 60_000,
		hookTimeout: 600_000,
	},
});
