import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { planShards, SHARD_HEAD_START, weighFile } from './test/browser/shards.ts';

const BROWSER = fileURLToPath(new URL('./test/browser/', import.meta.url));
const idOf = (file: TestSpecification) => relative(BROWSER, file.moduleId).replaceAll('\\', '/');

/** CI runs the suite as four shards, `--shard=<index>/4`, split by measured time and not by a hash of the path (#902). */
class TimedSequencer extends BaseSequencer {
	override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
		const shard = this.ctx.config.shard;
		if (!shard) return files;
		const plan = planShards(
			files.map((file) => weighFile(idOf(file), readFileSync(file.moduleId, 'utf8'))),
			shard.count,
			SHARD_HEAD_START
		);
		return files.filter((file) => plan.get(idOf(file)) === shard.index);
	}
}

/** Chromium suites against the built `dist/index.html`; run `pnpm build` first. Run by `loam.yml` only. */
export default defineConfig({
	test: {
		// Each test's title in the log, which the exit check reads (phase 2 specification, E14). Naming a
		// reporter drops the annotations Vitest adds by default on GitHub, so they are named too.
		reporters: process.env.GITHUB_ACTIONS === 'true' ? ['verbose', 'github-actions'] : ['verbose'],
		include: ['test/browser/**/*.test.ts'],
		// The seeded walk is its own CI job, `vitest.walk.config.ts`. `engines/` holds what only Firefox and WebKit
		// run (`vitest.engines.config.ts`), whose Chromium case is already in this suite.
		exclude: ['test/browser/documents/walk.test.ts', 'test/browser/engines/**'],
		environment: 'node',
		// The suites `vitest.engines.config.ts` runs in Firefox and WebKit launch Chromium here, whatever the shell exports.
		env: { LOAM_ENGINE: 'chromium' },
		// A loaded Windows host opens a shell past 30 s (#3053); `harness.ts` gives Playwright's waits the same 60 s.
		testTimeout: 60_000,
		hookTimeout: 60_000,
		// `expect.poll` waits on the page, not the clock: a loaded lane host renders past its 1 s default (#2866).
		expect: { poll: { timeout: 10_000 } },
		fileParallelism: false,
		sequence: { sequencer: TimedSequencer },
	},
});
