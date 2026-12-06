import { defineConfig } from 'vitest/config';

/** Unit suites under Node: the allow-list against Violet's manifest, and the frame's built scripts. */
export default defineConfig({
	test: {
		include: ['test/**/*.test.ts'],
		exclude: ['test/browser/**'],
		environment: 'node',
		testTimeout: 30_000,
		hookTimeout: 30_000,
		coverage: {
			provider: 'v8',
			reporter: ['text', 'json-summary'],
			include: ['src/**/*.ts'],
		},
	},
});
