import { defineConfig } from 'vitest/config';

// test/live/ needs a running service: vitest.live.config.ts runs it (test/live/gate.mjs).
export default defineConfig({
	test: {
		environment: 'node',
		include: ['test/**/*.test.ts'],
		exclude: ['test/live/**'],
		setupFiles: ['test/neon-local.test-support.ts'],
	},
});
