import { defineConfig } from 'vitest/config';

/** `test:live`: the checks against this machine's keychain and a real terminal (#3576), never in the default suite. */
export default defineConfig({
	test: {
		include: ['src/**/*.live.test.ts'],
		environment: 'node',
		testTimeout: 30000,
		fileParallelism: false,
	},
});
