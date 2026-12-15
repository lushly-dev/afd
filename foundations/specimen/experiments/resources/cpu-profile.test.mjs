import { spawn } from 'node:child_process';
import { access, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCpuProfileControl } from './cpu-profile-control.mjs';

// The bounded fallback kills the fixture's POSIX process group.
it.skipIf(process.platform === 'win32')(
	'profiles coordinator and execArgv-empty fork through inherited NODE_OPTIONS and both barriers',
	async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-cpu-profile-test-')));
		const preload = new URL('./cpu-profile-preload.mjs', import.meta.url).href;
		const control = new URL('./cpu-profile-control.mjs', import.meta.url).href;
		const coordinatorPath = join(root, 'run-batches.mjs');
		let child;
		let exited;
		let deadline;
		let stderr = '';
		try {
			await writeFile(join(root, 'package.json'), '{"type":"module"}');
			await writeFile(
				join(root, 'bench-worker.js'),
				`
import { performance } from 'node:perf_hooks';
process.on('message', () => {
  const until = performance.now() + 50;
  let total = 0;
  while (performance.now() < until) total += Math.sqrt(total + 1);
  process.send({ pid: process.pid, execArgv: process.execArgv, total });
});
`
			);
			await writeFile(
				coordinatorPath,
				`
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { createCpuProfileControl } from ${JSON.stringify(control)};
const child = fork(new URL('./bench-worker.js', import.meta.url), [], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
const exited = once(child, 'exit');
try {
  const control = createCpuProfileControl(process.env.SPECIMEN_CPU_PROFILE_DIRECTORY, 'process');
  const started = await control.start();
  assert.equal(started.length, 2);
  const message = once(child, 'message');
  child.send('work');
  const until = performance.now() + 50;
  let total = 0;
  while (performance.now() < until) total += Math.sqrt(total + 1);
  const [worker] = await message;
  const stopped = await control.stop();
  await writeFile(new URL('./job.json', import.meta.url), JSON.stringify({ started, stopped, worker, total }));
} finally {
  child.kill();
  await exited;
}
`
			);
			child = spawn(process.execPath, [coordinatorPath], {
				detached: true,
				stdio: ['ignore', 'ignore', 'pipe'],
				env: {
					...process.env,
					NODE_OPTIONS: `--import=${JSON.stringify(preload)}`,
					SPECIMEN_CPU_PROFILE_DIRECTORY: root,
				},
			});
			child.stderr.setEncoding('utf8');
			child.stderr.on('data', (chunk) => {
				stderr = (stderr + chunk).slice(-10_000);
			});
			exited = new Promise((resolveExit, rejectExit) => {
				child.once('error', rejectExit);
				child.once('close', (code, signal) => resolveExit({ code, signal }));
			});
			deadline = setTimeout(() => {
				try {
					process.kill(-child.pid, 'SIGKILL');
				} catch {
					/* The fixture may already have exited. */
				}
			}, 15_000);
			const outcome = await exited;
			clearTimeout(deadline);
			expect(outcome, stderr).toEqual({ code: 0, signal: null });
			const job = JSON.parse(await readFile(join(root, 'job.json'), 'utf8'));
			expect(job.worker.execArgv).toEqual([]);
			expect(job.started.map((row) => row.role)).toEqual(['coordinator', 'worker']);
			const start = JSON.parse(await readFile(join(root, 'start.json'), 'utf8'));
			const stop = JSON.parse(await readFile(join(root, 'stop.json'), 'utf8'));
			expect(stop.nonce).toBe(start.nonce);
			for (const row of job.stopped) {
				const expectedPid = row.role === 'coordinator' ? child.pid : job.worker.pid;
				expect(row.pid).toBe(expectedPid);
				expect(row.ppid).toBe(row.role === 'coordinator' ? process.pid : child.pid);
				expect(row.node).toBe(process.version);
				expect(row.nonce).toBe(start.nonce);
				expect(row.profilePath).toBe(join(root, `${row.role}-${expectedPid}.cpuprofile`));
				expect(pathToFileURL(row.argv1).pathname).toBe(
					pathToFileURL(
						join(root, row.role === 'coordinator' ? 'run-batches.mjs' : 'bench-worker.js')
					).pathname
				);
				const started = job.started.find((entry) => entry.pid === row.pid);
				expect(started.nonce).toBe(row.nonce);
				expect(started.samplingIntervalUs).toBe(1000);
				expect(row.timestampMs).toBeGreaterThanOrEqual(started.timestampMs);
				const profile = JSON.parse(await readFile(row.profilePath, 'utf8'));
				expect(profile.samples.length).toBeGreaterThan(0);
				expect(row.sampleCount).toBe(profile.samples.length);
				expect(profile.endTime).toBeGreaterThan(profile.startTime);
				expect(
					profile.nodes.some((node) =>
						node.callFrame.url.endsWith(
							row.role === 'coordinator' ? 'run-batches.mjs' : 'bench-worker.js'
						)
					)
				).toBe(true);
			}
			const files = await readdir(root);
			expect(files.filter((name) => name.endsWith('.ready.json'))).toHaveLength(2);
			expect(files.filter((name) => name.endsWith('.error.json') || name.endsWith('.tmp'))).toEqual(
				[]
			);
		} finally {
			clearTimeout(deadline);
			if (child?.pid) {
				try {
					process.kill(-child.pid, 'SIGKILL');
				} catch {
					/* No fixture processes remain. */
				}
			}
			if (exited) await exited;
			await rm(root, { recursive: true, force: true });
		}
	},
	20_000
);

describe.skipIf(process.platform === 'win32')('synthetic POSIX receipt barriers', () => {
	const BASE_TIME_MS = 1_700_000_000_000;
	const WORKER_PID = process.pid + 10_000;
	const REPLACEMENT_WORKER_PID = WORKER_PID + 100;
	const WRONG_COORDINATOR_PID = process.pid + 1;
	const WRONG_WORKER_PPID = process.pid + 2;
	const CHANGED_WORKER_PID = WORKER_PID + 1;

	afterEach(() => {
		vi.useRealTimers();
	});

	async function withSyntheticDir(run) {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-cpu-profile-synthetic-')));
		try {
			vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
			vi.setSystemTime(BASE_TIME_MS);
			return await run(root);
		} finally {
			vi.useRealTimers();
			await rm(root, { recursive: true, force: true });
		}
	}

	function track(promise) {
		const state = { settled: false };
		const mark = () => {
			state.settled = true;
		};
		promise.then(mark, mark);
		return state;
	}

	async function waitForPause(state) {
		const deadline = performance.now() + 5_000;
		while (!state.settled && vi.getTimerCount() === 0) {
			if (performance.now() > deadline) {
				throw new Error('Timed out waiting for profiler barrier poll to pause');
			}
			await new Promise((resolve) => setImmediate(resolve));
		}
	}

	async function writeRoleReceipt(root, role, event, options = {}) {
		const {
			pid = role === 'coordinator' ? process.pid : WORKER_PID,
			ppid = role === 'coordinator' ? process.ppid : process.pid,
			stem = `${role}-${pid}`,
			...extra
		} = options;
		const payload = {
			role,
			pid,
			ppid,
			event,
			node: process.version,
			timestampMs: Date.now(),
			...extra,
		};
		await writeFile(join(root, `${stem}.${event}.json`), `${JSON.stringify(payload)}\n`);
	}

	async function writeValidPair(root, event, { workerPid = WORKER_PID, nonce } = {}) {
		const nonceField = nonce === undefined ? {} : { nonce };
		await writeRoleReceipt(root, 'coordinator', event, nonceField);
		await writeRoleReceipt(root, 'worker', event, { pid: workerPid, ...nonceField });
	}

	const readMarker = async (root, name) =>
		JSON.parse(await readFile(join(root, `${name}.json`), 'utf8'));

	const summarizeReceipts = (rows) => rows.map((row) => [row.role, row.pid, row.ppid, row.nonce]);

	async function fileExists(filePath) {
		try {
			await access(filePath);
			return true;
		} catch (error) {
			if (error?.code === 'ENOENT') return false;
			throw error;
		}
	}

	async function assertRejectsImmediately(promise, expected) {
		const state = track(promise);
		await waitForPause(state);
		expect(state.settled).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
		await expect(promise).rejects.toThrow(expected);
	}

	async function assertIgnoredUntilDeadline(promise, state, event, startedAt, onPending) {
		const deadline = startedAt + 10_000;
		const checkStillPending = async () => {
			await waitForPause(state);
			expect(state.settled).toBe(false);
			expect(vi.getTimerCount()).toBe(1);
			if (onPending) await onPending();
		};
		await checkStillPending();
		vi.advanceTimersByTime(20);
		await checkStillPending();
		const beforeDeadline = deadline - Date.now() - 20;
		expect(beforeDeadline).toBeGreaterThan(0);
		vi.advanceTimersByTime(beforeDeadline);
		await checkStillPending();
		vi.advanceTimersByTime(20);
		await expect(promise).rejects.toThrow(`CPU profiler ${event} barrier exceeded 10000ms`);
		if (onPending) await onPending();
	}

	async function startPastReady(root, workerPid = WORKER_PID) {
		await writeValidPair(root, 'ready', { workerPid });
		const control = createCpuProfileControl(root, 'process');
		const startedAt = Date.now();
		const starting = control.start();
		const state = track(starting);
		await waitForPause(state);
		expect(state.settled).toBe(false);
		const { nonce } = await readMarker(root, 'start');
		return { control, starting, state, nonce, startedAt };
	}

	async function completeStart(root, workerPid = WORKER_PID) {
		const { control, starting, nonce } = await startPastReady(root, workerPid);
		await writeValidPair(root, 'started', { workerPid, nonce });
		vi.advanceTimersByTime(20);
		const started = await starting;
		expect(summarizeReceipts(started)).toEqual([
			['coordinator', process.pid, process.ppid, nonce],
			['worker', workerPid, process.pid, nonce],
		]);
		return { control, nonce };
	}

	async function assertReadyMismatch({ writeMismatched, writeValid, expectedWorkerPid }) {
		await withSyntheticDir(async (root) => {
			await writeMismatched(root);
			const control = createCpuProfileControl(root, 'process');
			const startedAt = Date.now();
			const starting = control.start();
			const state = track(starting);
			await assertIgnoredUntilDeadline(starting, state, 'ready', startedAt, async () => {
				expect(await fileExists(join(root, 'start.json'))).toBe(false);
			});
		});

		await withSyntheticDir(async (root) => {
			await writeMismatched(root);
			const control = createCpuProfileControl(root, 'process');
			const starting = control.start();
			const state = track(starting);
			await waitForPause(state);
			vi.advanceTimersByTime(20);
			await waitForPause(state);
			expect(state.settled).toBe(false);
			expect(await fileExists(join(root, 'start.json'))).toBe(false);

			await writeValid(root);
			vi.advanceTimersByTime(20);
			await waitForPause(state);
			expect(state.settled).toBe(false);
			const { nonce } = await readMarker(root, 'start');

			await writeValidPair(root, 'started', { workerPid: expectedWorkerPid, nonce });
			vi.advanceTimersByTime(20);
			const started = await starting;
			expect(summarizeReceipts(started)).toEqual([
				['coordinator', process.pid, process.ppid, nonce],
				['worker', expectedWorkerPid, process.pid, nonce],
			]);
		});
	}

	async function assertPostReadyMismatch(event, { writeMismatched, writeValid }) {
		const enterBarrier = async (root) => {
			if (event === 'started') {
				const { starting, state, nonce, startedAt } = await startPastReady(root);
				return { promise: starting, state, nonce, enteredAt: startedAt };
			}
			const { control, nonce } = await completeStart(root);
			const enteredAt = Date.now();
			const stopping = control.stop();
			const state = track(stopping);
			await waitForPause(state);
			expect((await readMarker(root, 'stop')).nonce).toBe(nonce);
			return { promise: stopping, state, nonce, enteredAt };
		};

		await withSyntheticDir(async (root) => {
			const { promise, state, nonce, enteredAt } = await enterBarrier(root);
			await writeMismatched(root, nonce);
			vi.advanceTimersByTime(20);
			await assertIgnoredUntilDeadline(promise, state, event, enteredAt);
		});

		await withSyntheticDir(async (root) => {
			const { promise, state, nonce } = await enterBarrier(root);
			await writeMismatched(root, nonce);
			vi.advanceTimersByTime(20);
			await waitForPause(state);
			vi.advanceTimersByTime(20);
			await waitForPause(state);
			expect(state.settled).toBe(false);

			await writeValid(root, nonce);
			vi.advanceTimersByTime(20);
			const result = await promise;
			expect(summarizeReceipts(result)).toEqual([
				['coordinator', process.pid, process.ppid, nonce],
				['worker', WORKER_PID, process.pid, nonce],
			]);
		});
	}

	it('ignores a coordinator ready receipt with the wrong PID until valid or deadline', async () => {
		await assertReadyMismatch({
			expectedWorkerPid: WORKER_PID,
			async writeMismatched(root) {
				await writeRoleReceipt(root, 'coordinator', 'ready', { pid: WRONG_COORDINATOR_PID });
				await writeRoleReceipt(root, 'worker', 'ready');
			},
			async writeValid(root) {
				await writeRoleReceipt(root, 'coordinator', 'ready');
			},
		});
	});

	it('ignores a worker ready receipt with the wrong parent PID until valid or deadline', async () => {
		await assertReadyMismatch({
			expectedWorkerPid: REPLACEMENT_WORKER_PID,
			async writeMismatched(root) {
				await writeRoleReceipt(root, 'coordinator', 'ready');
				await writeRoleReceipt(root, 'worker', 'ready', { ppid: WRONG_WORKER_PPID });
			},
			async writeValid(root) {
				await writeRoleReceipt(root, 'worker', 'ready', { pid: REPLACEMENT_WORKER_PID });
			},
		});
	});

	it('ignores a started receipt whose worker PID changed despite matching parent PID and nonce', async () => {
		await assertPostReadyMismatch('started', {
			async writeMismatched(root, nonce) {
				await writeRoleReceipt(root, 'coordinator', 'started', { nonce });
				await writeRoleReceipt(root, 'worker', 'started', { pid: CHANGED_WORKER_PID, nonce });
			},
			async writeValid(root, nonce) {
				await writeRoleReceipt(root, 'worker', 'started', { nonce });
			},
		});
	});

	it('ignores a started receipt with the wrong nonce despite matching PIDs', async () => {
		await assertPostReadyMismatch('started', {
			async writeMismatched(root, nonce) {
				await writeRoleReceipt(root, 'coordinator', 'started', { nonce });
				await writeRoleReceipt(root, 'worker', 'started', {
					stem: `worker-${WORKER_PID}-wrong-nonce`,
					nonce: `${nonce}-wrong`,
				});
			},
			async writeValid(root, nonce) {
				await writeRoleReceipt(root, 'worker', 'started', { nonce });
			},
		});
	});

	it('ignores a stopped receipt whose worker PID changed despite matching parent PID and nonce', async () => {
		await assertPostReadyMismatch('stopped', {
			async writeMismatched(root, nonce) {
				await writeRoleReceipt(root, 'coordinator', 'stopped', { nonce });
				await writeRoleReceipt(root, 'worker', 'stopped', { pid: CHANGED_WORKER_PID, nonce });
			},
			async writeValid(root, nonce) {
				await writeRoleReceipt(root, 'worker', 'stopped', { nonce });
			},
		});
	});

	it('ignores a stopped receipt with the wrong nonce despite matching PIDs', async () => {
		await assertPostReadyMismatch('stopped', {
			async writeMismatched(root, nonce) {
				await writeRoleReceipt(root, 'coordinator', 'stopped', {
					stem: `coordinator-${process.pid}-wrong-nonce`,
					nonce: `${nonce}-wrong`,
				});
				await writeRoleReceipt(root, 'worker', 'stopped', { nonce });
			},
			async writeValid(root, nonce) {
				await writeRoleReceipt(root, 'coordinator', 'stopped', { nonce });
			},
		});
	});

	it.each([
		{
			label: 'worker',
			async writeDuplicate(root) {
				await writeValidPair(root, 'ready');
				await writeRoleReceipt(root, 'worker', 'ready', { pid: CHANGED_WORKER_PID });
			},
		},
		{
			label: 'coordinator',
			async writeDuplicate(root) {
				await writeValidPair(root, 'ready');
				await writeRoleReceipt(root, 'coordinator', 'ready', {
					stem: `coordinator-${process.pid}-duplicate`,
				});
			},
		},
	])('rejects immediately on duplicate matching $label receipts', async ({ writeDuplicate }) => {
		await withSyntheticDir(async (root) => {
			await writeDuplicate(root);
			await assertRejectsImmediately(
				createCpuProfileControl(root, 'process').start(),
				'Multiple CPU profilers match one role'
			);
			expect(await fileExists(join(root, 'start.json'))).toBe(false);
		});
	});

	it.each([
		{
			stage: 'ready',
			async run(root, error) {
				await writeValidPair(root, 'ready');
				await writeRoleReceipt(root, 'worker', 'error', { error });
				await assertRejectsImmediately(
					createCpuProfileControl(root, 'process').start(),
					new RegExp(`CPU profiler failed:.*${error}`)
				);
				expect(await fileExists(join(root, 'start.json'))).toBe(false);
			},
		},
		{
			stage: 'started',
			async run(root, error) {
				const { starting, nonce } = await startPastReady(root);
				await writeValidPair(root, 'started', { nonce });
				await writeRoleReceipt(root, 'worker', 'error', { nonce, error });
				vi.advanceTimersByTime(20);
				await assertRejectsImmediately(starting, new RegExp(`CPU profiler failed:.*${error}`));
			},
		},
		{
			stage: 'stopped',
			async run(root, error) {
				const { control, nonce } = await completeStart(root);
				await writeValidPair(root, 'stopped', { nonce });
				await writeRoleReceipt(root, 'coordinator', 'error', { nonce, error });
				await assertRejectsImmediately(
					control.stop(),
					new RegExp(`CPU profiler failed:.*${error}`)
				);
			},
		},
	])(
		'fails immediately with the profiler error when *.error.json coexists with valid $stage receipts',
		async ({ stage, run }) => {
			await withSyntheticDir((root) => run(root, `synthetic ${stage} profiler error`));
		}
	);
});
