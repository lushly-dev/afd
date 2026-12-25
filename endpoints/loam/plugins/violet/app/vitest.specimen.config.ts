import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		reporters: process.env.GITHUB_ACTIONS === 'true' ? ['verbose', 'github-actions'] : ['verbose'],
		// The suites that need Chromium, which CI installs after `test` and before `test:specimen`.
		include: ['test/inspector-number.test.ts', 'test/specimen.test.ts'],
		environment: 'node',
		testTimeout: 120_000,
		hookTimeout: 120_000,
		fileParallelism: false,
	},
});
