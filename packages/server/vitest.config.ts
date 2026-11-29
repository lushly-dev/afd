import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		globals: false,
		environment: 'node',
		include: ['src/**/*.test.ts'],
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
