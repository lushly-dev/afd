/**
 * The desktop suite's harness (phase 6 specification, 10.7): a deployment written with `loam deployment write
 * --host desktop` into a data directory of its own, the debug app started on it by `tauri-driver`, and a
 * WebDriver session that drives the webview with the kernel calls `web`'s harness makes.
 *
 * - `LOAM_DESKTOP_BINARY`: the app; default `$CARGO_TARGET_DIR` or `src-tauri/target`, `debug/loam-desktop`.
 * - `LOAM_DESKTOP_TAURI_DRIVER`: `tauri-driver`; default on `PATH`.
 * - `LOAM_DESKTOP_NATIVE_DRIVER`: the platform's driver (`msedgedriver` on Windows; `WebKitWebDriver` on
 *   Linux, found on `PATH` when unset).
 *
 * The app's stderr reaches the suite's through `redactInvokeKey` (#1448): Tauri prints its expected invoke key when it
 * drops a message for its key, and on WebKitGTK that key is the copilot frame's barrier (phase 5 specification, D153),
 * so no CI log holds it. Each refusal is still counted, in `Desktop.stderr`.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { appPack } from '@lushly-dev/loam-cli';
import { writeDeployment } from '@lushly-dev/loam-cli/deployment';
import {
	activeDriverRoots,
	type DesktopBrowser,
	type DriverRoot,
	startDesktopSession,
} from './driver-lifecycle';
import { INVOKE_KEY_LINE, pipeRedactedStderr, redactInvokeKey } from './stderr-filter';

export { INVOKE_KEY_LINE, pipeRedactedStderr, redactInvokeKey };

type Browser = DesktopBrowser;

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
export const LOAM = fileURLToPath(new URL('../../..', import.meta.url));
const WEB_DIST = join(LOAM, 'packages/web/dist');
const windows = process.platform === 'win32';

/** The shell's and the sandbox's origins on this platform (10.2). */
export const ORIGINS = windows
	? { shell: 'http://loam.localhost', sandbox: 'http://loam-sandbox.localhost' }
	: { shell: 'loam://localhost', sandbox: 'loam-sandbox://localhost' };

/** The phase 0 policy `web`'s `index.html` carries, before `deployment write`. */
export const PHASE_0_POLICY =
	"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'";

export function binary(): string {
	if (process.env.LOAM_DESKTOP_BINARY) return process.env.LOAM_DESKTOP_BINARY;
	const target = process.env.CARGO_TARGET_DIR || join(PACKAGE, 'src-tauri/target');
	return join(target, 'debug', windows ? 'loam-desktop.exe' : 'loam-desktop');
}

const packed = new Map<string, Promise<string>>();

/** `loam app pack` on an app, once a run. */
export function packApp(directory: string, manifest?: string): Promise<string> {
	const key = `${directory}:${manifest ?? ''}`;
	const held = packed.get(key);
	if (held) return held;
	const pack = (async () => {
		const out = join(await mkdtemp(join(tmpdir(), 'loam-desktop-pack-')), 'package');
		const result = await appPack({ dir: directory, ...(manifest ? { manifest } : {}), out });
		if (!result.out) throw new Error(JSON.stringify(result.report.refusals));
		return out;
	})();
	packed.set(key, pack);
	return pack;
}

/** A version 4 desktop deployment with these `[apps.*]` tables. */
export function desktopDeployment(apps: string[] = []): string {
	return [
		'deployment_version = 4',
		'',
		'[host]',
		'kind = "desktop"',
		'',
		'[identity]',
		'mode = "local"',
		'',
		...(apps.length ? apps : ['[apps]']),
		'',
	].join('\n');
}

export interface CallOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface PageJobState {
	status: 'pending' | 'done' | 'failed' | 'missing';
	value?: string;
	/** Named `failureMessage`, never `error`: WebDriver treats any top-level `error` key as a protocol failure. */
	failureMessage?: string;
}

export interface Desktop {
	browser: Browser;
	/** The app's and the drivers' stderr, a line each, the invoke key redacted; and Tauri's key refusals, counted. */
	stderr: { lines: string[]; keyRefusals: number };
	/** The app's data directory: `site/`, `mounts.json` and the webview's profile. */
	data: string;
	/** Milliseconds from the session's request to stage A's paint (`data-loam-host` and `loam-stage-b`). */
	coldStartMs: number;
	call(name: string, input?: unknown, options?: CallOptions): Promise<CommandResultLike>;
	agentCall(name: string, input?: unknown, options?: CallOptions): Promise<CommandResultLike>;
	/** Waits for the shell after a reload. */
	ready(): Promise<void>;
	/** The app's process id, read from the `inbound.json` it wrote; `undefined` before it has. */
	pid(): number | undefined;
	close(): Promise<void>;
}

export interface ScriptExecutor {
	execute(script: (jobId: number) => unknown, jobId: number): Promise<unknown>;
}

/**
 * A WebDriver command that went unanswered (#4432, #4461): the start or a poll of an in-page job stayed out past the
 * time one command gets, or for most of the budget, so the session, not the page's job, is what stopped. WebKitWebDriver
 * queues every later command behind it, so a suite that keeps one session fails the rest at once on this error rather
 * than waiting each out. `boundMs` is the bound it hit: the budget, `timeoutMs`, or the time one command gets. `note`
 * says, on Linux, what the app's and the drivers' processes were doing when it was raised (`stallSample`).
 */
export class WebDriverStallError extends Error {
	constructor(
		readonly label: string,
		readonly stage: 'start' | 'poll',
		readonly timeoutMs: number,
		readonly outstandingMs: number,
		readonly note = '',
		readonly boundMs = timeoutMs
	) {
		super(
			`${label} timed out waiting on WebDriver ${stage} after ${boundMs} ms: the ${stage} had no answer for ${outstandingMs} ms${note ? `; ${note}` : ''}`
		);
		this.name = 'WebDriverStallError';
	}
}

/** The processes a stalled session involves, by `comm` (15 characters at most): the app, its web process, the drivers. */
const STALL_PROCESSES = new Set([
	'loam-desktop',
	'WebKitWebProces',
	'WebKitNetworkPr',
	'WebKitWebDriver',
	'tauri-driver',
]);

/** `/proc/<pid>/stat`'s state, lineage and CPU ticks (utime + stime), or undefined once the process is gone. */
function procStat(
	pid: string
): { comm: string; state: string; ppid: number; pgrp: number; ticks: number } | undefined {
	try {
		const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
		// `comm` is in parentheses and may hold spaces or parentheses: the fields follow the last `)`.
		const open = text.indexOf('(');
		const close = text.lastIndexOf(')');
		const fields = text.slice(close + 2).split(' ');
		return {
			comm: text.slice(open + 1, close),
			state: fields[0] ?? '?',
			ppid: Number(fields[1]),
			pgrp: Number(fields[2]),
			ticks: Number(fields[11]) + Number(fields[12]),
		};
	} catch {
		return undefined;
	}
}

/**
 * Where a process's main thread sleeps in the kernel (`/proc/<pid>/wchan`), or undefined when it is running or cannot
 * be read. An event loop that is only idle waits in a poll (`do_poll`, `ep_poll`, `poll_schedule_timeout.constprop.0`
 * and the like); one blocked on a lock or a synchronous call waits in a futex or a read (#4432).
 */
export function mainWait(pid: string): string | undefined {
	try {
		const wchan = readFileSync(`/proc/${pid}/wchan`, 'utf8').trim();
		return wchan && wchan !== '0' ? wchan : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Which PIDs in a `/proc` snapshot belong to a tracked desktop session (by detached process group or verified
 * parent-PID lineage) and match `STALL_PROCESSES` (#4432). Returns empty when `roots` is empty so stack capture
 * never attaches as root to unrelated WebKit or app processes on a shared Linux machine.
 */
export function sessionProcessIds(
	stats: ReadonlyMap<string, { comm: string; ppid: number; pgrp: number }>,
	roots: readonly DriverRoot[]
): Set<string> {
	const matched = new Set<string>();
	if (roots.length === 0) return matched;
	const rootPids = new Set<number>();
	const rootPgrps = new Set<number>();
	for (const root of roots) {
		if (Number.isInteger(root.pid) && root.pid > 0) {
			rootPids.add(root.pid);
			if (root.detached) rootPgrps.add(root.pid);
		}
		if (root.appPid !== undefined && Number.isInteger(root.appPid) && root.appPid > 0) {
			rootPids.add(root.appPid);
		}
	}
	if (rootPids.size === 0) return matched;
	for (const [pid, stat] of stats) {
		if (!STALL_PROCESSES.has(stat.comm)) continue;
		const visited = new Set<string>();
		let current: string | undefined = pid;
		while (current && !visited.has(current)) {
			visited.add(current);
			const numeric = Number(current);
			const entry = stats.get(current);
			if (rootPids.has(numeric) || (entry && rootPgrps.has(entry.pgrp))) {
				matched.add(pid);
				break;
			}
			if (!entry || !Number.isInteger(entry.ppid) || entry.ppid <= 1) break;
			current = String(entry.ppid);
		}
	}
	return matched;
}

/** The stalled session's processes on Linux by pid, each with its first CPU reading; none elsewhere. */
function stallProcesses(
	roots: readonly DriverRoot[] = activeDriverRoots()
): Map<string, { comm: string; ticks: number }> {
	const found = new Map<string, { comm: string; ticks: number }>();
	if (process.platform !== 'linux' || roots.length === 0) return found;
	let pids: string[];
	try {
		pids = readdirSync('/proc').filter((entry) => /^\d+$/.test(entry));
	} catch {
		return found;
	}
	const all = new Map<
		string,
		{ comm: string; state: string; ppid: number; pgrp: number; ticks: number }
	>();
	for (const pid of pids) {
		const stat = procStat(pid);
		if (stat) all.set(pid, stat);
	}
	for (const pid of sessionProcessIds(all, roots)) {
		const stat = all.get(pid);
		if (stat) found.set(pid, stat);
	}
	return found;
}

/**
 * On Linux, what the app, its WebKit processes and the drivers are doing, over `sampleMs`: each one's state (`R`
 * running, `S` sleeping, `D` in I/O, `Z` gone), its share of one CPU and where its main thread sleeps, with the host's
 * load average. A web process near 100% points at a page whose main thread is busy, every one asleep in its poll at a
 * driver that stopped answering, a main thread asleep elsewhere at a process blocked on a call, and a load average far
 * over the CPUs at the runner. Empty elsewhere, or when nothing is found.
 */
export async function processNote(
	sampleMs = 500,
	roots: readonly DriverRoot[] = activeDriverRoots()
): Promise<string> {
	const first = stallProcesses(roots);
	if (first.size === 0) return '';
	await new Promise((resolve) => setTimeout(resolve, sampleMs));
	// USER_HZ is 100 on every Linux the runners use.
	const rows = [...first].map(([pid, before]) => {
		const after = procStat(pid);
		if (!after) return `${before.comm}[${pid}] gone`;
		const cpu = Math.round(((after.ticks - before.ticks) / 100 / (sampleMs / 1_000)) * 100);
		const wait = mainWait(pid);
		return `${after.comm}[${pid}] ${after.state} ${cpu}% CPU${wait ? ` in ${wait}` : ''}`;
	});
	let load = '';
	try {
		load = ` load ${readFileSync('/proc/loadavg', 'utf8').split(' ').slice(0, 3).join(' ')} on ${availableParallelism()} CPUs`;
	} catch {}
	return `processes: ${rows.join(', ')};${load}`;
}

/** Where a stall's stacks are kept: `loam-desktop.yml` uploads this directory with the test results. */
const STALL_STACKS = join(PACKAGE, 'test-results');

/**
 * The main thread's innermost frames in `eu-stack -b -m`'s text, innermost first: the symbol, or the module and its
 * offset where the module exports none, which its build ID and the distribution's debug symbols name afterwards.
 */
export function mainThreadFrames(stack: string, max = 24): string[] {
	// The main thread is the first `TID` block; a frame is `#n 0xpc [symbol] - module`, then `[build id]@0xbase+0xoffset`.
	const main = stack.split(/^TID \d+:$/m)[1] ?? '';
	const frames: string[] = [];
	for (const each of main.matchAll(
		/^#\d+\s+(0x[0-9a-f]+)(?: (.+?))??(?: - (\S+)\n\s+\[[^\]]+\]@0x[0-9a-f]+\+(0x[0-9a-f]+))?$/gm
	)) {
		const [, pc, symbol, module, offset] = each;
		frames.push(
			symbol ?? (module ? `${module.slice(module.lastIndexOf('/') + 1)}+${offset}` : `${pc}`)
		);
	}
	return frames.slice(0, max);
}

/** Runs a program for its output and never rejects: `out` is empty when it failed, and `why` says how. */
function outputOf(
	command: string,
	args: string[],
	timeoutMs: number
): Promise<{ out: string; why: string }> {
	return new Promise((resolve) => {
		execFile(
			command,
			args,
			{ timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 },
			(cause, out, err) => {
				const why = cause
					? err.trim().split('\n')[0] || cause.message.split('\n')[0] || 'failed'
					: '';
				resolve({ out, why });
			}
		);
	});
}

/**
 * On Linux, every thread's native stack in the stalled processes, written to one file in `directory`, and the web
 * process's main-thread frames for the message (#4432): a wait channel says that thread is blocked, and only its stack
 * says on what. `eu-stack` (elfutils) reads them without symbols in well under a second each; Yama allows that only to
 * root, so it runs under `sudo` where that needs no password, as on GitHub's runners. Says why when it cannot.
 */
export async function stackNote(
	processes: ReadonlyMap<string, { comm: string }> = stallProcesses(),
	directory = STALL_STACKS,
	timeoutMs = 4_000,
	run: (
		command: string,
		args: string[],
		timeoutMs: number
	) => Promise<{ out: string; why: string }> = outputOf
): Promise<string> {
	if (process.platform !== 'linux' || processes.size === 0) return '';
	const stacks = await Promise.all(
		[...processes].map(async ([pid, { comm }]) => {
			const args = ['-b', '-m', '-p', pid];
			let read = await run('eu-stack', args, timeoutMs);
			if (!read.out.includes('#0')) {
				const elevated = await run('sudo', ['-n', 'eu-stack', ...args], timeoutMs);
				if (elevated.out.includes('#0') || !read.why) read = elevated;
				else if (elevated.why)
					read = { out: elevated.out, why: `${read.why}; sudo: ${elevated.why}` };
			}
			return { pid, comm, ...read };
		})
	);
	const notes = stacks
		.filter(({ comm }) => comm === 'WebKitWebProces' || processes.size === 1)
		.map(({ pid, comm, out, why }) => {
			const frames = mainThreadFrames(out);
			return `${comm}[${pid}] main thread: ${frames.length > 0 ? frames.join(' < ') : `no stack (${why || 'no frames'})`}`;
		});
	if (stacks.some(({ out }) => out.includes('#0'))) {
		const file = join(directory, `webdriver-stall-${Date.now()}.txt`);
		try {
			mkdirSync(directory, { recursive: true });
			writeFileSync(
				file,
				stacks
					.map(({ pid, comm, out, why }) => `== ${comm}[${pid}]${why ? ` (${why})` : ''}\n${out}`)
					.join('\n')
			);
			notes.push(`every thread's stack: ${file}`);
		} catch (cause) {
			const code =
				cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string'
					? cause.code
					: cause instanceof Error
						? cause.message
						: String(cause);
			notes.push(`stack file write failed (${file}: ${code})`);
		}
	}
	return notes.join('; ');
}

/** What a stall's message says of the machine: `processNote()`, then `stackNote()`. At most about 9 s. */
export async function stallSample(
	roots: readonly DriverRoot[] = activeDriverRoots()
): Promise<string> {
	const processes = await processNote(500, roots);
	return [processes, await stackNote(stallProcesses(roots)).catch(() => '')]
		.filter(Boolean)
		.join('; ');
}

/**
 * Combines `stallSample()` with the tail of the redacted driver/app stderr captured by `openDesktop`,
 * so a WebDriver `start` or `poll` stall names any driver or WebKit error alongside process state (#4461).
 */
export async function stallNote(
	stderr: { readonly lines: readonly string[] },
	sample: () => Promise<string> = stallSample,
	maxLines = 8
): Promise<string> {
	const proc = await sample().catch(() => '');
	const nonEmpty = stderr.lines.map((line) => line.trim()).filter((line) => line.length > 0);
	const tail = nonEmpty.slice(-Math.max(1, maxLines));
	const joined = tail.join(' | ');
	const clipped = joined.length > 800 ? `...${joined.slice(-797)}` : joined;
	const log = tail.length > 0 ? `stderr (last ${tail.length}/${nonEmpty.length}): ${clipped}` : '';
	return [proc, log].filter(Boolean).join('; ');
}

/**
 * Polls an in-page async job started by a synchronous `browser.execute(...)` call (`POST /execute/sync`).
 *
 * WebKitWebDriver on Linux intermittently hangs forever on `POST /execute/async` (the path WebdriverIO
 * selects whenever an `async` function is passed to `browser.execute`) and wedges every later command in
 * the session (#2656). Starting the work in one synchronous execute call and polling its slot on `window`
 * avoids `execute/async` altogether and tells a stalled kernel call apart from a hung WebDriver.
 */
export async function pollPageJob(
	browser: ScriptExecutor,
	start: () => Promise<number>,
	options: {
		label: string;
		timeoutMs?: number;
		pollMs?: number;
		/**
		 * How long one WebDriver command may go unanswered before it is a stall, however much budget is left (#4432). A
		 * start or a poll answers in milliseconds, whether the job is pending or not; one lost in WebKitWebDriver never
		 * answers, so waiting out the budget only delays the failure. Default 30 s.
		 */
		answerMs?: number;
		signal?: AbortSignal;
		/** What to add to a stall's message, read only once a stall is raised; `stallSample` when not given. */
		onStall?: () => Promise<string>;
	}
): Promise<string> {
	if (options.signal?.aborted) {
		throw new Error(`${options.label} aborted before starting in the page`);
	}
	const timeoutMs = options.timeoutMs ?? 120_000;
	const basePollMs = options.pollMs ?? 25;
	const answerMs = options.answerMs ?? 30_000;
	if (!(answerMs > 0))
		throw new RangeError(`${options.label}: answerMs must be a positive number of milliseconds`);
	// Monotonic: a runner's wall clock can be stepped back, and a stall then read out shorter than its grace.
	const now = () => performance.now();
	const deadline = now() + timeoutMs;
	// A command out this long when the budget ends is a stall of the session; one out less, a poll that happened to be
	// running as a job still pending in the page ran out of time (#4432).
	const stallMs = Math.min(5_000, timeoutMs / 2, answerMs);
	let answered = 0;
	const unsettled = (lateMs?: number) =>
		new Error(
			`${options.label} did not settle in the page within ${timeoutMs} ms: WebDriver answered ${answered} polls, each saying it was pending${
				lateMs !== undefined
					? `, and one more ${lateMs} ms after it was sent, after the budget ended, which was not read`
					: ''
			}`
		);
	// A poll still out when the budget ends gets up to `stallMs` from its sending to answer: one that does was a job still
	// pending in the page, and one that does not, a stall, however late in the budget it was sent.
	const ranOut = async (
		stage: 'start' | 'poll',
		sentAt: number,
		inFlight: Promise<unknown>,
		/** True when the command outlived `answerMs` before the budget ended: a stall, with no grace. */
		cut = false
	): Promise<Error> => {
		if (!cut && stage === 'poll' && now() - sentAt < stallMs) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			// A timer can fire up to a millisecond early by this clock, so it is re-armed until the whole grace has passed.
			const graceOver = (resolve: (answered: boolean) => void) => {
				const graceMs = stallMs - (now() - sentAt);
				if (graceMs <= 0) resolve(false);
				else timer = setTimeout(() => graceOver(resolve), graceMs);
			};
			const answeredInGrace = await Promise.race([
				inFlight.then(
					() => true,
					() => true
				),
				new Promise<boolean>(graceOver),
			]);
			clearTimeout(timer);
			if (answeredInGrace) return unsettled(Math.round(now() - sentAt));
		}
		const outstandingMs = Math.round(now() - sentAt);
		const note = await (options.onStall ?? stallSample)().catch(() => '');
		return new WebDriverStallError(
			options.label,
			stage,
			timeoutMs,
			outstandingMs,
			note,
			cut ? answerMs : timeoutMs
		);
	};
	const cleanup = (jobId: number) =>
		browser
			.execute((id: number) => {
				(window as unknown as { __loamJobs?: Map<number, PageJobState> }).__loamJobs?.delete(id);
			}, jobId)
			.catch(() => undefined);
	const raceBudget = <T>(
		promise: Promise<T>,
		stage: 'start' | 'poll',
		onCancel?: () => void
	): Promise<T> => {
		const remaining = deadline - now();
		const sentAt = now();
		if (options.signal?.aborted) {
			onCancel?.();
			return Promise.reject(
				new Error(`${options.label} aborted while waiting on WebDriver ${stage}`)
			);
		}
		if (remaining <= 0) {
			onCancel?.();
			return ranOut(stage, sentAt, promise).then((error) => Promise.reject(error));
		}
		return new Promise<T>((resolve, reject) => {
			let settled = false;
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				options.signal?.removeEventListener('abort', onAbort);
				fn();
			};
			const onAbort = () =>
				finish(() => {
					onCancel?.();
					reject(new Error(`${options.label} aborted while waiting on WebDriver ${stage}`));
				});
			// The first of the budget's end and the time one command gets: either way the command is abandoned.
			const cut = answerMs < remaining;
			const timer = setTimeout(
				() =>
					finish(() => {
						onCancel?.();
						void ranOut(stage, sentAt, promise, cut).then(reject);
					}),
				cut ? answerMs : remaining
			);
			options.signal?.addEventListener('abort', onAbort, { once: true });
			promise.then(
				(value) => finish(() => resolve(value)),
				(cause) => finish(() => reject(cause))
			);
		});
	};
	const sleepBudget = (ms: number): Promise<void> => {
		const wait = Math.min(ms, Math.max(0, deadline - now()));
		if (wait <= 0) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const onAbort = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				options.signal?.removeEventListener('abort', onAbort);
				resolve();
			}, wait);
			options.signal?.addEventListener('abort', onAbort, { once: true });
		});
	};

	let startCancelled = false;
	const startPromise = start();
	// If `start()` finishes after timeout/abort, delete the late job id best-effort.
	void startPromise.then(
		(lateId) => {
			if (startCancelled) void cleanup(lateId);
		},
		() => undefined
	);
	const id = await raceBudget(startPromise, 'start', () => {
		startCancelled = true;
	});

	let attempts = 0;
	for (;;) {
		if (options.signal?.aborted) {
			void cleanup(id);
			throw new Error(`${options.label} aborted while pending in the page`);
		}
		if (attempts > 0 && now() >= deadline) {
			await cleanup(id);
			throw unsettled();
		}
		const state = (await raceBudget(
			browser.execute((jobId: number): PageJobState => {
				const jobs = (window as unknown as { __loamJobs?: Map<number, PageJobState> }).__loamJobs;
				const entry = jobs?.get(jobId);
				if (!entry) return { status: 'missing' };
				if (entry.status !== 'pending') jobs?.delete(jobId);
				return entry;
			}, id),
			'poll',
			() => {
				void cleanup(id);
			}
		)) as PageJobState;
		answered += 1;
		if (state.status === 'done') return state.value ?? '';
		if (state.status === 'failed')
			throw new Error(state.failureMessage ?? `${options.label} failed`);
		if (state.status === 'missing') {
			throw new Error(
				`${options.label} lost its in-page job ${id} (the page reloaded or navigated while it was pending)`
			);
		}
		if (now() >= deadline) {
			await cleanup(id);
			throw unsettled();
		}
		attempts += 1;
		await sleepBudget(attempts <= 5 ? 5 : basePollMs);
	}
}

export interface CommandResultLike {
	success: boolean;
	data?: Record<string, unknown> & unknown;
	error?: { code?: string; message?: string };
}

export interface OpenOptions {
	/** The deployment file's text. */
	deployment?: string;
	/** Before the app starts, with the data directory written. */
	prepare?(data: string): Promise<void>;
	/** Skip the shell's readiness wait. */
	raw?: boolean;
	/** An earlier run's data directory, used as it is: nothing is written, as when the person restarts the app. */
	data?: string;
}

/** A new data directory with `deployment` written into it by `loam deployment write --host desktop`. */
export async function writeData(deployment = desktopDeployment()): Promise<string> {
	const data = await mkdtemp(join(tmpdir(), 'loam-desktop-data-'));
	const config = join(data, 'loam.deployment.toml');
	await writeFile(config, deployment);
	const written = await writeDeployment({
		config,
		dist: WEB_DIST,
		out: join(data, 'site'),
		mountsOut: join(data, 'mounts.json'),
		modelsOut: join(data, 'models.json'),
		host: 'desktop',
	});
	if (!written.ok) throw new Error(JSON.stringify(written.refusals));
	await mkdir(join(data, 'webview'), { recursive: true });
	return data;
}

/** Writes the deployment, starts the app under `tauri-driver`, and waits for the shell. */
export async function openDesktop(options: OpenOptions = {}): Promise<Desktop> {
	const app = binary();
	if (!existsSync(app))
		throw new Error(`${app} is not built: run \`pnpm -F @lushly-dev/loam-desktop build:app\``);

	let callerDataPrepared = false;
	const native = process.env.LOAM_DESKTOP_NATIVE_DRIVER;
	const started = await startDesktopSession({
		async prepareData() {
			if (options.data) {
				if (!callerDataPrepared) {
					callerDataPrepared = true;
					await options.prepare?.(options.data);
				}
				return { data: options.data, owned: false };
			}
			// Each retry gets a freshly written data directory and empty webview profile so cold-start
			// measurements (`boot.test.ts`) never measure a warm profile left by an earlier failed attempt.
			const data = await writeData(options.deployment);
			await options.prepare?.(data);
			return { data, owned: true };
		},
		spawnDriver(port, nativePort, data, detached) {
			return spawn(
				process.env.LOAM_DESKTOP_TAURI_DRIVER ?? 'tauri-driver',
				[
					'--port',
					String(port),
					'--native-port',
					String(nativePort),
					...(native ? ['--native-driver', native] : []),
				],
				{
					env: {
						...process.env,
						LOAM_DESKTOP_DATA_DIR: data,
						// Isolate OS login-service registration in desktop E2E runs (#4745).
						LOAM_TEST_SERVICE_DIR: process.env.LOAM_TEST_SERVICE_DIR || join(data, 'test-services'),
					},
					stdio: ['ignore', 'ignore', 'pipe'],
					detached,
				}
			);
		},
		capabilities: { 'tauri:options': { application: app } },
		onStderr: pipeRedactedStderr,
	});

	const { browser, stderr, data, began, getAppPid, close } = started;
	dataOf.set(browser, data);
	stderrOf.set(browser, stderr);
	const ready = async () => {
		await browser.waitUntil(
			async () =>
				// WebDriver answers `undefined` as `null`.
				(await browser.execute(() => document.documentElement.dataset.loamHost ?? null)) !== null,
			{ timeout: 30_000, interval: 15 }
		);
		let readyFailure: string | undefined;
		await browser.waitUntil(
			async () => {
				const state = (await browser.execute(() => {
					const shell = document.querySelector('loam-shell') as
						| (Element & {
								ready?: Promise<void>;
								booted?: boolean;
								__loamReadyHooked?: boolean;
								__loamReadyDone?: boolean;
								__loamReadyFailure?: string;
						  })
						| null;
					if (!shell || !shell.ready) return { done: true };
					if (!shell.__loamReadyHooked) {
						shell.__loamReadyHooked = true;
						void shell.ready.then(
							() => {
								shell.__loamReadyDone = true;
							},
							(cause: unknown) => {
								shell.__loamReadyFailure = cause instanceof Error ? cause.message : String(cause);
							}
						);
					}
					// Use `failureMessage` (never `error`): WebDriver treats a top-level `error` key as a protocol failure.
					if (shell.__loamReadyFailure !== undefined)
						return { done: true, failureMessage: shell.__loamReadyFailure };
					if (!shell.__loamReadyDone) return { done: false };
					return {
						done: !shell.booted || performance.getEntriesByName('loam-stage-b').length > 0,
					};
				})) as { done?: boolean; failureMessage?: string };
				if (state.failureMessage !== undefined) {
					readyFailure = state.failureMessage;
					return true;
				}
				return state.done === true;
			},
			{ timeout: 30_000, interval: 15 }
		);
		if (readyFailure !== undefined) throw new Error(readyFailure);
	};
	if (!options.raw) {
		try {
			await ready();
			getAppPid();
		} catch (cause) {
			await close();
			throw cause;
		}
	}
	const coldStartMs = performance.now() - began;
	const run =
		(agent: boolean) =>
		async (
			name: string,
			input: unknown = {},
			callOptions: CallOptions = {}
		): Promise<CommandResultLike> => {
			// As JSON text: a value with a top-level `error` reads as WebDriver's own error to its client.
			const text = await pollPageJob(
				browser,
				() =>
					browser.execute(
						(name: string, input: unknown, agent: boolean): number => {
							const holder = window as unknown as {
								__loamJobs?: Map<number, PageJobState>;
								__loamJobSeq?: number;
							};
							holder.__loamJobs ??= new Map();
							const id = (holder.__loamJobSeq ?? 0) + 1;
							holder.__loamJobSeq = id;
							const entry: PageJobState = { status: 'pending' };
							holder.__loamJobs.set(id, entry);
							const shell = document.querySelector('loam-shell') as unknown as {
								kernel: {
									call(name: string, input: unknown): Promise<unknown>;
									agent: { call(name: string, input: unknown): Promise<unknown> };
								};
							};
							// Mutate `entry` in place so a completion after cleanup never re-inserts a deleted id.
							// A call that throws answers as a failure with its code, as the console shows it.
							void Promise.resolve()
								.then(() => (agent ? shell.kernel.agent : shell.kernel).call(name, input))
								.then(
									(result) => {
										entry.status = 'done';
										entry.value = JSON.stringify(result);
									},
									(cause: unknown) => {
										const details =
											cause !== null && typeof cause === 'object'
												? (cause as { code?: unknown; message?: unknown })
												: {};
										entry.status = 'done';
										entry.value = JSON.stringify({
											success: false,
											thrown: true,
											error: {
												code: String(details.code ?? ''),
												message: String(details.message ?? cause),
											},
										});
									}
								);
							return id;
						},
						name,
						input,
						agent
					),
				{
					label: `${agent ? 'agent ' : ''}${name}`,
					...(callOptions.timeoutMs !== undefined ? { timeoutMs: callOptions.timeoutMs } : {}),
					...(callOptions.signal !== undefined ? { signal: callOptions.signal } : {}),
					onStall: () => stallNote(stderr),
				}
			);
			return JSON.parse(text) as CommandResultLike;
		};
	return {
		browser,
		stderr,
		data,
		coldStartMs,
		call: run(false),
		agentCall: run(true),
		ready,
		pid: getAppPid,
		close,
	};
}

/** What `reloadLeaving` needs of a browser: one synchronous `execute` with a JSON argument. */
export interface ReloadExecutor {
	execute(script: (delay: number | null) => void, delay: number | null): Promise<unknown>;
}

/** What `untilPageLeft` needs of a browser: one synchronous `execute`. */
export interface LeftExecutor {
	execute(script: () => boolean): Promise<unknown>;
}

/**
 * Marks the current page as leaving and reloads it, at once or after `delayMs`. `location.reload()` only schedules
 * the navigation: until it commits, the departing page still carries `data-loam-host` and its finished ready
 * signal, so `ready()` could pass on it (#3983). Pair with `untilPageLeft` before `ready()`.
 */
export async function reloadLeaving(browser: ReloadExecutor, delayMs?: number): Promise<void> {
	await browser.execute((delay: number | null) => {
		(window as unknown as { loamLeaving?: true }).loamLeaving = true;
		if (delay === null) location.reload();
		else setTimeout(() => location.reload(), delay);
	}, delayMs ?? null);
}

/**
 * Waits until the page `reloadLeaving` marked is gone. An `execute` refused mid-navigation counts as still leaving;
 * if the bound runs out, the last refusal is the error's cause, so a session that died is told apart from a slow one.
 */
export async function untilPageLeft(
	browser: LeftExecutor,
	options: { timeoutMs?: number; pollMs?: number } = {}
): Promise<void> {
	const deadline = Date.now() + (options.timeoutMs ?? 30_000);
	let refused: unknown;
	for (;;) {
		const leaving = await browser
			.execute(() => (window as unknown as { loamLeaving?: true }).loamLeaving === true)
			.then(
				(marked) => {
					// A later answer from the old page means it is slow, not gone: an earlier refusal is not the cause.
					refused = undefined;
					return marked === true;
				},
				(cause: unknown) => {
					refused = cause;
					return true;
				}
			);
		if (!leaving) return;
		if (Date.now() >= deadline) break;
		await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 50));
	}
	throw new Error('the reload never committed: the old page is still there', {
		cause: refused,
	});
}

/** Reloads the page and waits for the new page's shell, never the departing one's. */
export async function reloadPage(desktop: {
	browser: ReloadExecutor & LeftExecutor;
	ready(): Promise<void>;
}): Promise<void> {
	await reloadLeaving(desktop.browser);
	await untilPageLeft(desktop.browser);
	await desktop.ready();
}

/** Every text the page holds: the document and each shadow root, with attributes. */
export function pageText(browser: Browser): Promise<string> {
	return browser.execute(() => {
		const parts: string[] = [];
		const walk = (root: Document | ShadowRoot) => {
			parts.push(root instanceof Document ? root.documentElement.outerHTML : root.innerHTML);
			for (const element of root.querySelectorAll('*'))
				if (element.shadowRoot) walk(element.shadowRoot);
		};
		walk(document);
		return parts.join('\n');
	});
}

/** Each session's data directory, so `storedText` reads the store file beside the webview's own storage. */
const dataOf = new WeakMap<Browser, string>();
/** Each session's redacted driver/app stderr, so `webviewStoredText` attaches it to stall errors (#4461). */
const stderrOf = new WeakMap<Browser, { lines: string[]; keyRefusals: number }>();

/**
 * The store file's records and journal (phase 6 specification, 10.5), read as a tool outside the app reads them, in
 * `storedText`'s shape: what the kernel stores on the desktop from step 11d lives there, not in IndexedDB.
 */
function storeFileRows(data: string | undefined): unknown[] {
	const path = data && join(data, 'loam.sqlite');
	if (!path || !existsSync(path)) return [];
	const database = new DatabaseSync(path, { readOnly: true });
	try {
		const read = (sql: string) =>
			(database.prepare(sql).all() as Array<{ value: string }>).map(({ value }) =>
				JSON.parse(value)
			);
		return [
			{
				name: 'loam.sqlite',
				store: 'records',
				rows: read('SELECT value FROM records ORDER BY tbl, id'),
			},
			{
				name: 'loam.sqlite',
				store: 'journal',
				rows: read('SELECT entry AS value FROM journal ORDER BY seq'),
			},
		];
	} finally {
		database.close();
	}
}

/** Every record of every IndexedDB database, `localStorage`, and the store file's records and journal, as JSON. */
export async function storedText(browser: Browser, options: CallOptions = {}): Promise<string> {
	const text = await webviewStoredText(browser, options);
	const file = storeFileRows(dataOf.get(browser));
	return file.length === 0 ? text : JSON.stringify([...(JSON.parse(text) as unknown[]), ...file]);
}

/** What the webview itself stores: every IndexedDB database's object stores, and `localStorage`. */
function webviewStoredText(browser: Browser, options: CallOptions = {}): Promise<string> {
	return pollPageJob(
		browser,
		() =>
			browser.execute((): number => {
				const holder = window as unknown as {
					__loamJobs?: Map<number, PageJobState>;
					__loamJobSeq?: number;
				};
				holder.__loamJobs ??= new Map();
				const id = (holder.__loamJobSeq ?? 0) + 1;
				holder.__loamJobSeq = id;
				const entry: PageJobState = { status: 'pending' };
				holder.__loamJobs.set(id, entry);
				void (async () => {
					const out: unknown[] = [];
					for (const { name } of await indexedDB.databases()) {
						if (!name) continue;
						const db = await new Promise<IDBDatabase>((resolve, reject) => {
							const request = indexedDB.open(name);
							request.onsuccess = () => resolve(request.result);
							request.onerror = () => reject(request.error);
						});
						for (const store of Array.from(db.objectStoreNames)) {
							const rows = await new Promise<unknown[]>((resolve, reject) => {
								const request = db.transaction(store).objectStore(store).getAll();
								request.onsuccess = () => resolve(request.result);
								request.onerror = () => reject(request.error);
							});
							out.push({ name, store, rows });
						}
						db.close();
					}
					out.push({ localStorage: { ...localStorage } });
					return JSON.stringify(out);
				})().then(
					(value) => {
						entry.status = 'done';
						entry.value = value;
					},
					(cause: unknown) => {
						entry.status = 'failed';
						entry.failureMessage = cause instanceof Error ? cause.message : String(cause);
					}
				);
				return id;
			}),
		{
			label: 'storedText',
			...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
			...(options.signal !== undefined ? { signal: options.signal } : {}),
			onStall: () => stallNote(stderrOf.get(browser) ?? { lines: [] }),
		}
	);
}

/** Starts collecting CSP violations in the main frame; read them with `violations`. */
export async function watchViolations(browser: Browser): Promise<void> {
	await browser.execute(() => {
		const held = window as unknown as { loamViolations?: string[] };
		held.loamViolations = [];
		document.addEventListener('securitypolicyviolation', (event) =>
			held.loamViolations?.push(`${event.violatedDirective} ${event.blockedURI}`)
		);
	});
}

export function violations(browser: Browser): Promise<string[]> {
	return browser.execute(
		() => (window as unknown as { loamViolations?: string[] }).loamViolations ?? []
	);
}

/** `app-instance-list`'s row for `instance` once it reaches `state`. */
export async function untilInstance(
	desktop: Desktop,
	instance: string,
	state: string,
	timeoutMs = 30_000
): Promise<{ state: string; error?: { code?: string } }> {
	const until = Date.now() + timeoutMs;
	for (;;) {
		const listed = await desktop.call('app-instance-list');
		const rows = (listed.data as { instances?: { instance: string; state: string }[] } | undefined)
			?.instances;
		const row = rows?.find((candidate) => candidate.instance === instance);
		if (row?.state === state) return row as { state: string; error?: { code?: string } };
		if (Date.now() > until) throw new Error(`${instance} is ${JSON.stringify(row)}, not ${state}`);
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
}
