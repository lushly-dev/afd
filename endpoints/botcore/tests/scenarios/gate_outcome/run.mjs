#!/usr/bin/env node
/**
 * Runs Botcore's gate outcome jobs (the test effectiveness plan's scenarios) through AFD's
 * TypeScript scenario runner (`ScenarioExecutor` and `CliWrapper` from @lushly-dev/afd-testing),
 * as the factory plugin's `scenarios/run.mjs` runs its jobs.
 *
 * Usage: node run.mjs <scenario.yaml>...
 *
 * Each scenario gets its own empty run directory and runs up to four concurrently, preserving
 * input order in the JSON report. `harness.py prepare` fills each run directory with the
 * scenario's world: a git checkout of the invented repository (the working directory of every
 * step) and the recorded GitHub answers. Every step then runs `cli.mjs call <command> <json>
 * --format json`, which hands it to `harness.py call` with the run directory in
 * GATE_OUTCOME_RUN, so the record is the run's own. GATE_OUTCOME_PYTHON names the interpreter
 * that has Botcore installed (default: python), and GATE_OUTCOME_HARNESS overrides the harness
 * script (default: `harness.py` beside this file).
 *
 * Prints one JSON report: each scenario's outcome and every assertion that did not pass. Exit 0
 * when every scenario passed, 1 when one did not, 2 when the runner could not start.
 */
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_CONCURRENCY = 4;

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../../../../..');
const testingEntry = join(root, 'packages/testing/dist/index.js');
const harness = process.env.GATE_OUTCOME_HARNESS
	? resolve(process.env.GATE_OUTCOME_HARNESS)
	: join(here, 'harness.py');
const python = process.env.GATE_OUTCOME_PYTHON || 'python';

function fail(message) {
	process.stderr.write(`${message}\n`);
	process.exit(2);
}

const files = process.argv.slice(2);
if (files.length === 0) fail('Usage: node run.mjs <scenario.yaml>...');
if (!existsSync(testingEntry)) {
	fail(
		'@lushly-dev/afd-testing is not built. Run: pnpm install --frozen-lockfile && pnpm -F "@lushly-dev/afd-testing..." build'
	);
}

// afd-testing is a workspace package Botcore does not depend on through npm, so it is loaded
// from its build output rather than resolved by name.
const testing = await import(pathToFileURL(testingEntry).href);

/** The CLI the runner spawns. POSIX runs it directly, so a temporary copy gets the exec bit. */
function launcher(runDir) {
	const source = join(here, 'cli.mjs');
	if (process.platform === 'win32') return source; // CliWrapper runs a .mjs CLI with Node.
	const copy = join(runDir, 'cli.mjs');
	copyFileSync(source, copy);
	chmodSync(copy, 0o755);
	return copy;
}

function failures(step) {
	return step.assertions
		.filter((assertion) => !assertion.passed)
		.map(({ path, matcher, description }) => ({ path, matcher, description }));
}

function prepareScenario(runDir, file) {
	return new Promise((resolvePrepare) => {
		const child = spawn(python, [harness, 'prepare', runDir, basename(file)], {
			stdio: ['ignore', 'ignore', 'pipe'],
			windowsHide: true,
		});
		let stderr = '';
		child.stderr.setEncoding('utf-8');
		child.stderr.on('data', (chunk) => {
			stderr += chunk;
		});
		child.on('error', (error) => {
			resolvePrepare({ status: null, stderr, error });
		});
		child.on('close', (code, signal) => {
			resolvePrepare({
				status: code,
				stderr: stderr || (signal ? `prepare terminated by signal ${signal}` : ''),
				error: null,
			});
		});
	});
}

async function runOne(file) {
	const runDir = mkdtempSync(join(tmpdir(), 'gate-outcome-scenario-'));
	try {
		const prepared = await prepareScenario(runDir, file);
		if (prepared.status !== 0) {
			return {
				file,
				outcome: 'error',
				error:
					prepared.stderr || prepared.error?.message || `prepare exited with ${prepared.status}`,
				steps: [],
			};
		}
		const parsed = await testing.parseScenarioFile(resolve(file));
		if (!parsed.success) return { file, outcome: 'error', error: parsed.error, steps: [] };
		const executor = new testing.ScenarioExecutor({
			cliPath: launcher(runDir),
			cwd: join(runDir, 'repository'),
			env: {
				GATE_OUTCOME_RUN: runDir,
				GATE_OUTCOME_HARNESS: harness,
				GATE_OUTCOME_PYTHON: python,
			},
			timeout: 120_000,
			stopOnFailure: false,
		});
		const result = await executor.execute(parsed.scenario);
		return {
			file,
			job: result.jobName,
			outcome: result.outcome,
			error: result.error?.message,
			steps: result.stepResults.map((step, index) => ({
				index,
				command: step.command,
				outcome: step.outcome,
				error: step.error?.message,
				failed: failures(step),
			})),
		};
	} finally {
		rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
}

const scenarios = new Array(files.length);
const workers = Math.min(
	files.length,
	Math.max(1, Math.min(availableParallelism(), MAX_CONCURRENCY))
);
let next = 0;
await Promise.all(
	Array.from({ length: workers }, async () => {
		while (next < files.length) {
			const index = next++;
			const file = files[index];
			try {
				scenarios[index] = await runOne(file);
			} catch (error) {
				scenarios[index] = {
					file,
					outcome: 'error',
					error: error instanceof Error ? error.message : String(error),
					steps: [],
				};
			}
		}
	})
);
process.stdout.write(`${JSON.stringify({ scenarios }, null, 2)}\n`);
process.exitCode = scenarios.every((scenario) => scenario.outcome === 'pass') ? 0 : 1;
