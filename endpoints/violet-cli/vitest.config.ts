import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		// cli.test.ts's nested beforeEach hooks each run two to four CLI commands, as its seeding
		// hook does, which a loaded lane host ran past Vitest's 10 s hook default (#2866, #2997).
		hookTimeout: 60_000,
	},
});
