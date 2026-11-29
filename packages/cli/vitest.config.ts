import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		globals: false,
		include: ['src/**/*.test.ts'],
		// Rebuilds dist when it is older than src: the e2e tests run dist/bin.js.
		globalSetup: ['./vitest.global-setup.ts'],
		// Output assertions check for escape sequences; keep chalk's colors out of them.
		env: { FORCE_COLOR: '0' },
		// A loaded lane host (Windows, with other suites building) runs past Vitest's 5 s default (#2866).
		testTimeout: 30_000,
		hookTimeout: 30_000,
		coverage: {
			provider: 'v8',
			reporter: ['text', 'json', 'html'],
			include: ['src/**/*.ts'],
			exclude: ['src/**/*.test.ts', 'src/index.ts', 'src/bin.ts'],
			// Floors live in scripts/policy/coverage-ratchets.json, which check-coverage-ratchets.mjs
			// applies to this report: one place for a floor, per group of files.
		},
	},
});
