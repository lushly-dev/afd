import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		globals: false,
		environment: 'node',
		include: ['src/**/*.test.ts'],
		// A loaded lane host (Windows, with other suites building) runs past Vitest's 5 s default (#3124).
		testTimeout: 30_000,
		hookTimeout: 30_000,
		coverage: {
			provider: 'v8',
			reporter: ['text', 'json', 'html'],
			include: ['src/**/*.ts'],
			exclude: ['src/**/*.test.ts', 'src/index.ts'],
			// Floors live in scripts/policy/coverage-ratchets.json, which check-coverage-ratchets.mjs
			// applies to this report: one place for a floor, per group of files.
		},
	},
});
