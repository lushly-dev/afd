import { defineConfig } from 'vitest/config';

/**
 * The editor area's longer seeded walk against the built `dist/index.html`; run `pnpm build` first (#875). Run by
 * `loam.yml`'s daily and manual "Editor walk (long)" jobs (`LOAM_WALK_SHARD`), or by hand via `test:walk:long`.
 */
export default defineConfig({
	test: {
		reporters: process.env.GITHUB_ACTIONS === 'true' ? ['verbose', 'github-actions'] : ['verbose'],
		include: ['test/browser/documents/walk.test.ts'],
		environment: 'node',
		env: { LOAM_WALK_SUITE: 'long' },
		testTimeout: 1_200_000,
		hookTimeout: 120_000,
		fileParallelism: false,
	},
});
