import { defineConfig } from 'vitest/config';

/**
 * The suites that run in Firefox and WebKit as well as Chromium (#706), against the built `dist/index.html`: the mount
 * and its scoped registry (E1, and in Firefox the support floor's case, D174), the sandboxed
 * view in real frames (E2, with 9.7's navigation and WebRTC cases), phase 4's I8 chord, New's menu by pointer (#4572),
 * right-click menus (#5789), the project panel's dragging and menus (#6078), focus leaving the documents sidebar
 * (#6128), what an app asks for in a question (#6490), the copilot's code asked for again after it did not load (#5855), phase 7's renderer boundary (P7-A3) and
 * its worker apps (P7-A4). One project per engine,
 * which sets `LOAM_ENGINE` (`test/browser/harness.ts`): run one with `--project`, as `test:firefox` and `test:webkit`
 * do, after `pnpm build`. Run by `loam.yml`'s Firefox and WebKit jobs.
 */
const engine = (name: 'firefox' | 'webkit') => ({
	extends: true,
	test: { name, env: { LOAM_ENGINE: name } },
});

export default defineConfig({
	test: {
		// Each test's title in the log, as `vitest.browser.config.ts` gives it.
		reporters: process.env.GITHUB_ACTIONS === 'true' ? ['verbose', 'github-actions'] : ['verbose'],
		include: [
			// The content frame's policy and sizing (D267), which each engine applies its own way.
			'test/browser/apps/content-frame.test.ts',
			'test/browser/apps/native.test.ts',
			// A download after a read that outlasts the click (D275), which each engine may refuse its own way.
			'test/browser/apps/save-file.test.ts',
			'test/browser/apps/view.test.ts',
			'test/browser/apps/worker-app.test.ts',
			'test/browser/copilot-load.test.ts',
			'test/browser/documents/folders.test.ts',
			'test/browser/documents/folders-late.test.ts',
			'test/browser/documents/sidebar-focus.test.ts',
			'test/browser/engines/**/*.test.ts',
			// What an app asks for (#6490): each engine orders text of two directions, and finds an emoji, its own way.
			'test/browser/input-words.test.ts',
			'test/browser/renderer.test.ts',
		],
		environment: 'node',
		// A loaded host can take longer than the 1 s default to render the page (#2866).
		expect: { poll: { timeout: 10_000 } },
		testTimeout: 60_000,
		hookTimeout: 60_000,
		fileParallelism: false,
		projects: [engine('firefox'), engine('webkit')],
	},
});
