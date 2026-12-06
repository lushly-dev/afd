import { defineConfig } from 'vitest/config';

/**
 * P7-A2 in a real engine (phase 7 specification, 19): `test/browser/`, against the built `dist/sandbox/renderer/`, in
 * the engine `LOAM_ENGINE` names, one project per engine (`--project chromium`, `firefox` or `webkit`). Run by
 * `loam.yml`'s Chromium, Firefox and WebKit jobs after `pnpm -F "@lushly-dev/loam-renderer..." build`.
 */
const engine = (name: 'chromium' | 'firefox' | 'webkit') => ({
	extends: true,
	test: { name, env: { LOAM_ENGINE: name } },
});

export default defineConfig({
	test: {
		reporters: process.env.GITHUB_ACTIONS === 'true' ? ['verbose', 'github-actions'] : ['verbose'],
		include: ['test/browser/**/*.test.ts'],
		environment: 'node',
		testTimeout: 60_000,
		hookTimeout: 60_000,
		expect: { poll: { timeout: 10_000 } },
		fileParallelism: false,
		projects: [engine('chromium'), engine('firefox'), engine('webkit')],
	},
});
