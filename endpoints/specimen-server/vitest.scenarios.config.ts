import { defineConfig } from 'vitest/config';

/** The Patterns scenarios: Chromium, Specimen's native host and a built `umbel-first-party`. */
export default defineConfig({
	test: {
		include: ['scenarios/**/*.test.ts'],
		testTimeout: 240_000,
		hookTimeout: 60_000,
		fileParallelism: false,
	},
});
