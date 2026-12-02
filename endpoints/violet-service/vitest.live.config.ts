import { defineConfig } from 'vitest/config';

/** The live gate (#3714): run against the service `pnpm live:serve` started, with VIOLET_LIVE_URL set. */
export default defineConfig({
	test: {
		environment: 'node',
		include: ['test/live/**/*.test.ts'],
	},
});
