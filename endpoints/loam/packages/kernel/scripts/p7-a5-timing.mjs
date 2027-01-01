#!/usr/bin/env node
/**
 * P7-A5's timing, uninstrumented (phase 7 specification, section 9; #4489). `loam.yml` and `pnpm check` run the
 * kernel's suite under V8's coverage, which slows `app-check` several times over, so there the timing test holds only
 * a 30 s backstop. This runs that one test with coverage off, where it holds the spec's bound on CI (`CI=true`) and,
 * elsewhere, records it and holds the local backstop (#4570, #6665). The step fails unless that
 * test, in its own file and no other, ran and passed on its uninstrumented branch (`p7-a5-report.mjs`): a renamed,
 * skipped or filtered-out test, a same-titled test elsewhere, or one that fell back to the coverage backstop, cannot
 * pass the step.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { P7_A5_FILE as FILE, judgeP7A5Report, P7_A5_TITLE as TITLE } from './p7-a5-report.mjs';

const kernel = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'loam-p7-a5-'));
const results = join(dir, 'results.json');
let failure;
let timings;
try {
	const run = spawnSync(
		process.execPath,
		[
			join(kernel, 'node_modules', 'vitest', 'vitest.mjs'),
			'run',
			FILE,
			'--testNamePattern',
			`${TITLE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
			'--coverage.enabled=false',
			'--reporter=verbose',
			'--hideSkippedTests',
			...(process.env.GITHUB_ACTIONS === 'true' ? ['--reporter=github-actions'] : []),
			'--reporter=json',
			`--outputFile.json=${results}`,
		],
		{ cwd: kernel, stdio: 'inherit' }
	);
	if (run.error) failure = `Vitest did not start: ${run.error.message}`;
	else if (run.status !== 0) failure = `Vitest exited ${run.status ?? run.signal}`;
	else {
		const verdict = judgeP7A5Report(JSON.parse(readFileSync(results, 'utf8')), kernel);
		if (verdict.ok) timings = verdict.runs.map(Math.round).join(', ');
		else failure = verdict.failure;
	}
} catch (cause) {
	failure = `Could not read Vitest's results: ${cause instanceof Error ? cause.message : String(cause)}`;
} finally {
	rmSync(dir, { recursive: true, force: true });
}
if (failure) {
	console.error(`P7-A5 timing: ${failure}`);
	process.exit(1);
}
console.log(
	process.env.CI === 'true'
		? `P7-A5 timing: '${TITLE}' ran uninstrumented and held the spec's 2 s (${timings} ms).`
		: `P7-A5 timing: '${TITLE}' ran uninstrumented and passed its local backstop off CI; the spec's 2 s is recorded, not asserted (${timings} ms).`
);
