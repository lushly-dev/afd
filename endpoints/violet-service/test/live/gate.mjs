/**
 * The live gate (#3714), as violet.yml's stores job runs it: `pnpm -F @lushly-dev/violet-api live:gate`.
 *
 * 1. Starts the service with serve.ts (a database for the run, its migrations, the seed) and
 *    waits for the `VIOLET_LIVE_URL=` line.
 * 2. Runs service.live.test.ts against it: every case must pass.
 * 3. Stops the service (SIGTERM; serve.ts drops its database) and runs the same file again:
 *    every case must fail, each on a refused connection, so a case that passes without the
 *    service, or fails for another reason, fails the gate.
 * 4. Requires both runs to name the same cases, and at least one.
 *
 * Needs VIOLET_TEST_POSTGRES_URL and VIOLET_NEON_LOCAL_PROXY=1 (or VIOLET_TEST_NEON_DATABASE_URL),
 * plus bash, curl and jq for the sync case. The service log and both reports are written to
 * VIOLET_LIVE_OUTPUT (default: a temporary directory), which the gate prints.
 */
import { spawn } from 'node:child_process';
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeRuns } from './verdict.mjs';

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(join(pkg, 'package.json'));
const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
const output = process.env.VIOLET_LIVE_OUTPUT || mkdtempSync(join(tmpdir(), 'violet-live-gate-'));
mkdirSync(output, { recursive: true });
const STARTUP_MS = 90_000;

/** The service serve.ts runs, while it runs: a failure stops it first, so it drops its database. */
let service;

async function fail(message) {
	console.error(`live gate: ${message}`);
	if (service && !service.stopped) {
		service.child.kill('SIGTERM');
		await Promise.race([service.exited, new Promise((done) => setTimeout(done, 30_000).unref())]);
	}
	console.error(`live gate: service log and reports in ${output}`);
	process.exit(1);
}

function startService() {
	const log = join(output, 'service.log');
	writeFileSync(log, '');
	const child = spawn(process.execPath, ['--import', 'tsx', 'test/live/serve.ts'], {
		cwd: pkg,
		// Any free port unless one is named: the URL serve.ts prints says which.
		env: { ...process.env, VIOLET_LIVE_PORT: process.env.VIOLET_LIVE_PORT ?? '0' },
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let stdout = '';
	const started = { child, stopped: false };
	const exited = new Promise((done) =>
		child.on('exit', (code, signal) => {
			started.stopped = true;
			done({ code, signal });
		}),
	);
	const url = new Promise((done, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`no VIOLET_LIVE_URL within ${STARTUP_MS} ms`)),
			STARTUP_MS,
		);
		const record = (chunk) => {
			process.stdout.write(chunk);
			appendFileSync(log, chunk);
		};
		// Ready once stdout holds the whole line: a chunk can end mid-URL.
		child.stdout.on('data', (chunk) => {
			record(chunk);
			stdout += chunk;
			const match = /^VIOLET_LIVE_URL=(\S+)\r?\n/m.exec(stdout);
			if (match) {
				clearTimeout(timer);
				done(match[1]);
			}
		});
		child.stderr.on('data', record);
		exited.then(({ code, signal }) => {
			clearTimeout(timer);
			reject(new Error(`the service exited before it was ready (code ${code}, signal ${signal})`));
		});
	});
	return Object.assign(started, { url, exited });
}

function runCases(url, name) {
	const report = join(output, `${name}.json`);
	// A run that writes no report must not read an earlier run's.
	rmSync(report, { force: true });
	return new Promise((done) => {
		const child = spawn(
			process.execPath,
			[
				vitest,
				'run',
				'--config',
				'vitest.live.config.ts',
				'--reporter=default',
				'--reporter=json',
				`--outputFile.json=${report}`,
			],
			{ cwd: pkg, env: { ...process.env, VIOLET_LIVE_URL: url }, stdio: 'inherit' },
		);
		child.on('exit', (code) => {
			try {
				const json = JSON.parse(readFileSync(report, 'utf8'));
				done({ code, cases: json.testResults.flatMap((file) => file.assertionResults) });
			} catch (error) {
				done({
					code,
					unreadable: `${name} run wrote no readable report (${error.message}); vitest exited ${code}`,
				});
			}
		});
	});
}

service = startService();
let url;
try {
	url = await service.url;
} catch (error) {
	await fail(error.message);
}

console.log('\nlive gate: running the cases with the service up');
const up = await runCases(url, 'up');
if (up.unreadable) await fail(up.unreadable);

service.child.kill('SIGTERM');
const stopped = await service.exited;
if (stopped.code !== 0)
	await fail(`the service did not stop cleanly (code ${stopped.code}, signal ${stopped.signal})`);

console.log('\nlive gate: running the same cases with the service stopped; each must fail');
const down = await runCases(url, 'down');
if (down.unreadable) await fail(down.unreadable);

const problems = judgeRuns(up, down);
if (problems.length > 0) await fail(problems.join('\n'));

console.log(
	`\nlive gate: ${up.cases.length} cases passed against the running service and failed on a refused connection once it stopped`,
);
