import { defineConfig } from 'vitest/config';

/**
 * Phase 7 spike 0a (throwaway, never merged): the measurement suite, in the engine `LOAM_ENGINE` names (chromium when
 * unset), against the built `dist/`. `LOAM_ENGINE=firefox pnpm exec vitest run --config vitest.spike.config.ts`.
 */
export default defineConfig({
	test: {
		reporters: ['verbose'],
		include: ['test/browser/spike/**/*.test.ts'],
		environment: 'node',
		testTimeout: 180_000,
		hookTimeout: 180_000,
		fileParallelism: false,
	},
});
