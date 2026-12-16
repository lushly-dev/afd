import { defineConfig } from 'vitest/config';

// test/live/ needs a running service: vitest.live.config.ts runs it (test/live/gate.mjs).
// offline-env clears the shell's deployment variables first, so the unit suite never reaches a
// database or key set it was not given (#5322).
export default defineConfig({
	test: {
		environment: 'node',
		include: ['test/**/*.test.ts'],
		exclude: ['test/live/**'],
		setupFiles: ['test/offline-env.test-support.ts', 'test/neon-local.test-support.ts'],
	},
});
