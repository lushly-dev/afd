/**
 * Unit tests for `pollPageJob` in `harness.ts`: verifies that in-page async calls settle over
 * synchronous `browser.execute` (`POST /execute/sync`), never return a WebDriver-reserved `error`
 * key, surface page failures and navigations cleanly, bound stalled start/poll WebDriver requests,
 * and keep `__loamJobs` clean even when a job completes after timeout or abort (#2656, #2811).
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as harness from './harness';
import {
	type LeftExecutor,
	mainThreadFrames,
	mainWait,
	type PageJobState,
	pollPageJob,
	processNote,
	type ReloadExecutor,
	reloadLeaving,
	reloadPage,
	type ScriptExecutor,
	stackNote,
	stallNote,
	untilPageLeft,
	WebDriverStallError,
} from './harness';

interface FakeWindow {
	__loamJobs: Map<number, PageJobState>;
	__loamJobSeq: number;
}

/**
 * Mirrors WebDriver Classic's `isSuccessfulResponse` guard: a plain object with a truthy top-level
 * `error`, `stackTrace`, or `stacktrace` key is misread as a WebDriver protocol error on HTTP 200.
 */
function assertWebDriverSafeValue(value: unknown): void {
	if (value !== null && typeof value === 'object') {
		const record = value as Record<string, unknown>;
		if (record.error || record.stackTrace || record.stacktrace) {
			throw new Error(
				`WebDriverResponseError: script returned reserved top-level key (${Object.keys(record).join(', ')})`
			);
		}
	}
}

function createFakeBrowser(options: { delayPollMs?: number } = {}) {
	const fakeWindow: FakeWindow = { __loamJobs: new Map(), __loamJobSeq: 0 };
	const execute: ScriptExecutor['execute'] = async (fn, jobId) => {
		if (options.delayPollMs) {
			await new Promise((resolve) => setTimeout(resolve, options.delayPollMs));
		}
		const previous = (globalThis as { window?: unknown }).window;
		(globalThis as { window?: unknown }).window = fakeWindow;
		try {
			const result = fn(jobId);
			assertWebDriverSafeValue(result);
			return result;
		} finally {
			if (previous === undefined) delete (globalThis as { window?: unknown }).window;
			else (globalThis as { window?: unknown }).window = previous;
		}
	};
	return { fakeWindow, browser: { execute } satisfies ScriptExecutor };
}

describe('pollPageJob (sync WebDriver polling)', () => {
	it('resolves once an in-page job settles and removes its slot', async () => {
		const { fakeWindow, browser } = createFakeBrowser();
		const value = await pollPageJob(
			browser,
			async () => {
				const id = ++fakeWindow.__loamJobSeq;
				const entry: PageJobState = { status: 'pending' };
				fakeWindow.__loamJobs.set(id, entry);
				setTimeout(() => {
					entry.status = 'done';
					entry.value = '{"success":true}';
				}, 15);
				return id;
			},
			{ label: 'project-list', timeoutMs: 2_000, pollMs: 5 }
		);
		expect(value).toBe('{"success":true}');
		expect(fakeWindow.__loamJobs.size).toBe(0);
	});

	it('throws the in-page failure without using a WebDriver-reserved error key', async () => {
		const { fakeWindow, browser } = createFakeBrowser();
		await expect(
			pollPageJob(
				browser,
				async () => {
					const id = ++fakeWindow.__loamJobSeq;
					fakeWindow.__loamJobs.set(id, { status: 'failed', failureMessage: 'boom' });
					return id;
				},
				{ label: 'storedText', timeoutMs: 2_000, pollMs: 5 }
			)
		).rejects.toThrow('boom');
		expect(fakeWindow.__loamJobs.size).toBe(0);
	});

	it('fails fast when a navigation drops the job slot', async () => {
		const { fakeWindow, browser } = createFakeBrowser();
		await expect(
			pollPageJob(
				browser,
				async () => {
					const id = ++fakeWindow.__loamJobSeq;
					fakeWindow.__loamJobs.set(id, { status: 'pending' });
					setTimeout(() => {
						fakeWindow.__loamJobs.clear();
					}, 10);
					return id;
				},
				{ label: 'copilot-session-get', timeoutMs: 2_000, pollMs: 5 }
			)
		).rejects.toThrow(/lost its in-page job/);
	});

	it('times out a stalled in-page job and keeps the map empty even after late completion', async () => {
		const { fakeWindow, browser } = createFakeBrowser();
		let entry: PageJobState | undefined;
		await expect(
			pollPageJob(
				browser,
				async () => {
					const id = ++fakeWindow.__loamJobSeq;
					entry = { status: 'pending' };
					fakeWindow.__loamJobs.set(id, entry);
					return id;
				},
				{ label: 'copilot-session-get', timeoutMs: 40, pollMs: 5 }
			)
		).rejects.toThrow(/did not settle in the page within 40 ms/);
		expect(fakeWindow.__loamJobs.size).toBe(0);
		// Late in-page settlement mutates the detached entry in place and never re-inserts the deleted id.
		if (entry) {
			entry.status = 'done';
			entry.value = '{"late":true}';
		}
		expect(fakeWindow.__loamJobs.size).toBe(0);
	});

	it('does not call start when the signal is already aborted', async () => {
		const { browser } = createFakeBrowser();
		const controller = new AbortController();
		controller.abort();
		let started = false;
		await expect(
			pollPageJob(
				browser,
				async () => {
					started = true;
					return 1;
				},
				{ label: 'copilot-session-get', timeoutMs: 5_000, pollMs: 5, signal: controller.signal }
			)
		).rejects.toThrow(/aborted before starting/);
		expect(started).toBe(false);
	});

	it('stops polling and cleans up when aborted by the caller', async () => {
		const { fakeWindow, browser } = createFakeBrowser();
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 15);
		await expect(
			pollPageJob(
				browser,
				async () => {
					const id = ++fakeWindow.__loamJobSeq;
					fakeWindow.__loamJobs.set(id, { status: 'pending' });
					return id;
				},
				{ label: 'copilot-session-get', timeoutMs: 5_000, pollMs: 5, signal: controller.signal }
			)
		).rejects.toThrow(/aborted while/);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(fakeWindow.__loamJobs.size).toBe(0);
	});

	it('bounds a stalled start request within timeoutMs and cleans up a late job id', async () => {
		const { fakeWindow, browser } = createFakeBrowser();
		let resolveStart!: (id: number) => void;
		const pendingStart = new Promise<number>((resolve) => {
			resolveStart = resolve;
		});
		await expect(
			pollPageJob(browser, () => pendingStart, {
				label: 'copilot-message-send',
				timeoutMs: 40,
				pollMs: 5,
			})
		).rejects.toThrow(/timed out waiting on WebDriver start after 40 ms/);
		const lateId = ++fakeWindow.__loamJobSeq;
		fakeWindow.__loamJobs.set(lateId, { status: 'pending' });
		resolveStart(lateId);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(fakeWindow.__loamJobs.size).toBe(0);
	});

	it('names a job still pending in the page, not WebDriver, when the deadline falls during a quick poll (#4432)', async () => {
		// Polls back to back, each out 15 ms: the deadline falls during one almost every time, and it must not read as a
		// WebDriver stall, as a turn pending in the page for the whole budget once did.
		const { fakeWindow, browser } = createFakeBrowser({ delayPollMs: 15 });
		let stalled = false;
		const failure = await pollPageJob(
			browser,
			async () => {
				const id = ++fakeWindow.__loamJobSeq;
				fakeWindow.__loamJobs.set(id, { status: 'pending' });
				return id;
			},
			{
				label: 'copilot-message-send',
				timeoutMs: 200,
				pollMs: 0,
				onStall: async () => {
					stalled = true;
					return '';
				},
			}
		).catch((cause: unknown) => cause);
		expect(failure).not.toBeInstanceOf(WebDriverStallError);
		expect(String(failure)).toMatch(
			/copilot-message-send did not settle in the page within 200 ms: WebDriver answered [1-9]\d* polls, each saying it was pending/
		);
		expect(stalled).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(fakeWindow.__loamJobs.size).toBe(0);
	});

	it('raises a stalled poll as a WebDriverStallError carrying what onStall says (#4461)', async () => {
		const { fakeWindow, browser } = createFakeBrowser({ delayPollMs: 250 });
		const failure = await pollPageJob(
			browser,
			async () => {
				const id = ++fakeWindow.__loamJobSeq;
				fakeWindow.__loamJobs.set(id, { status: 'pending' });
				return id;
			},
			{
				label: 'mail-thread-list',
				timeoutMs: 40,
				pollMs: 5,
				onStall: async () => 'processes: WebKitWebDriver[7] S 0% CPU',
			}
		).catch((cause: unknown) => cause);
		expect(failure).toBeInstanceOf(WebDriverStallError);
		expect(failure).toMatchObject({ label: 'mail-thread-list', stage: 'poll', timeoutMs: 40 });
		expect(String((failure as Error).message)).toMatch(
			/^mail-thread-list timed out waiting on WebDriver poll after 40 ms: the poll had no answer for \d+ ms; processes: WebKitWebDriver\[7\] S 0% CPU$/
		);
	});

	it('raises a poll unanswered for answerMs as a stall at once, not at the end of the budget (#4432)', async () => {
		const { fakeWindow, browser } = createFakeBrowser();
		let polls = 0;
		// The start is not sent through `losing`; three polls answer and the fourth is lost, as WebKitWebDriver's are.
		const losing: ScriptExecutor = {
			execute: (script, jobId) =>
				++polls >= 4 ? new Promise(() => {}) : browser.execute(script, jobId),
		};
		const began = performance.now();
		const failure = await pollPageJob(
			losing,
			async () => {
				const id = ++fakeWindow.__loamJobSeq;
				fakeWindow.__loamJobs.set(id, { status: 'pending' });
				return id;
			},
			{
				label: 'copilot-message-send',
				timeoutMs: 10_000,
				answerMs: 60,
				pollMs: 5,
				onStall: async () => '',
			}
		).catch((cause: unknown) => cause);
		expect(failure).toBeInstanceOf(WebDriverStallError);
		expect(failure).toMatchObject({ stage: 'poll', timeoutMs: 10_000, boundMs: 60 });
		expect((failure as WebDriverStallError).outstandingMs).toBeGreaterThanOrEqual(59);
		expect(String((failure as Error).message)).toMatch(
			/^copilot-message-send timed out waiting on WebDriver poll after 60 ms: the poll had no answer for \d+ ms$/
		);
		expect(performance.now() - began).toBeLessThan(5_000);
	});

	it('raises a poll sent late in the budget that never answers as a stall, not a pending job', async () => {
		const { fakeWindow, browser } = createFakeBrowser();
		const began = performance.now();
		// Quick polls, until one sent in the budget's last 80 ms, under its 100 ms stall threshold, that never answers.
		const hanging: ScriptExecutor = {
			execute: (script, jobId) =>
				performance.now() - began >= 120 ? new Promise(() => {}) : browser.execute(script, jobId),
		};
		const failure = await pollPageJob(
			hanging,
			async () => {
				const id = ++fakeWindow.__loamJobSeq;
				fakeWindow.__loamJobs.set(id, { status: 'pending' });
				return id;
			},
			{ label: 'copilot-session-get', timeoutMs: 200, pollMs: 0, onStall: async () => '' }
		).catch((cause: unknown) => cause);
		expect(failure).toBeInstanceOf(WebDriverStallError);
		expect((failure as WebDriverStallError).outstandingMs).toBeGreaterThanOrEqual(100);
	});

	it('times a stall by a monotonic clock, so a wall clock stepped back while a poll is out cannot hold or misstate it (run 47848425449)', async () => {
		const { fakeWindow, browser } = createFakeBrowser();
		const began = performance.now();
		// The poll that never answers is sent 80 ms before the 200 ms budget ends, under its 100 ms stall threshold,
		// so the stall is decided in the grace that follows.
		const hanging: ScriptExecutor = {
			execute: (script, jobId) =>
				performance.now() - began >= 120 ? new Promise(() => {}) : browser.execute(script, jobId),
		};
		// The runner's wall clock is stepped back an hour while that poll is out, before its grace, and stays there.
		const wall = Date.now();
		const stepped = vi
			.spyOn(Date, 'now')
			.mockImplementation(() =>
				performance.now() - began >= 140 ? wall - 3_600_000 : wall + (performance.now() - began)
			);
		try {
			const failure = await pollPageJob(
				hanging,
				async () => {
					const id = ++fakeWindow.__loamJobSeq;
					fakeWindow.__loamJobs.set(id, { status: 'pending' });
					return id;
				},
				{ label: 'copilot-session-get', timeoutMs: 200, pollMs: 0, onStall: async () => '' }
			).catch((cause: unknown) => cause);
			expect(failure).toBeInstanceOf(WebDriverStallError);
			expect((failure as WebDriverStallError).outstandingMs).toBeGreaterThanOrEqual(100);
			expect((failure as WebDriverStallError).outstandingMs).toBeLessThan(1_000);
		} finally {
			stepped.mockRestore();
		}
	}, 5_000);

	it('reads the processes a stall involves without throwing, as a note or nothing', async () => {
		const note = await processNote(10);
		expect(typeof note).toBe('string');
		if (note) expect(note).toMatch(/^processes: /);
	});

	it("reads where a sleeping process's main thread waits on Linux, and nothing elsewhere or for one gone (#4432)", async () => {
		// A Node child that only sleeps, so the test needs no `sleep` program on any runner.
		const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], {
			stdio: 'ignore',
		});
		try {
			// Until the child has reached its sleep: before that it reads as running, with no wait channel.
			let wait: string | undefined;
			for (let tries = 0; tries < 300 && wait === undefined; tries += 1) {
				wait = mainWait(String(child.pid));
				if (wait === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
			}
			if (process.platform === 'linux') {
				// A kernel symbol, perhaps with a compiler's suffix (`poll_schedule_timeout.constprop.0`).
				expect(wait).toMatch(/^[\w.]+$/);
				expect(wait).not.toBe('0');
			} else {
				// No `/proc`, so no wait channel: the stall note is what it was before.
				expect(wait).toBeUndefined();
			}
		} finally {
			child.kill('SIGKILL');
		}
		expect(mainWait('0')).toBeUndefined();
	});

	it("names the main thread's frames in eu-stack's text, by module and offset where there is no symbol (#4432)", () => {
		const library = '/usr/lib/x86_64-linux-gnu';
		const stack = [
			'PID 910 - process',
			'TID 910:',
			`#0  0x00007f9d59c64d4e __poll - ${library}/libc.so.6`,
			'    [bafde70e]@0x7f9d59b3d000+0x127d4d',
			`#1  0x00007f9d5e14acd8 - ${library}/libjavascriptcoregtk-4.1.so.0.10.14`,
			'    [1a2a91b2]@0x7f9d5c7e5000+0x1965cd7',
			`#2  0x00007f9d5e14b0fa WTF::RunLoop::run() - ${library}/libjavascriptcoregtk-4.1.so.0.10.14`,
			'    [1a2a91b2]@0x7f9d5c7e5000+0x19660f9',
			// A module without an ELF build ID (`[-]`): `[vdso]` or a build-ID-less DSO.
			`#3  0x00007f9d5f001234 - ${library}/libnobuildid.so`,
			'    [-]@0x7f9d5f000000+0x1234',
			'#4  0x00007fffe0123456 __vdso_clock_gettime - [vdso]',
			'    [-]@0x7fffe0123000+0x456',
			// A frame of compiled JavaScript belongs to no module.
			'#5  0x00007f9d10000010',
			'TID 918:',
			`#0  0x00007f9d59be0462 pthread_cond_timedwait - ${library}/libc.so.6`,
			'    [bafde70e]@0x7f9d59b3d000+0xa3461',
		].join('\n');
		const main = [
			'__poll',
			'libjavascriptcoregtk-4.1.so.0.10.14+0x1965cd7',
			'WTF::RunLoop::run()',
			'libnobuildid.so+0x1234',
			'__vdso_clock_gettime',
			'0x00007f9d10000010',
		];
		expect(mainThreadFrames(stack)).toEqual(main);
		expect(mainThreadFrames(stack, 2)).toEqual(main.slice(0, 2));
		expect(mainThreadFrames('')).toEqual([]);
	});

	it('scopes stall diagnostics to tracked desktop sessions and excludes unrelated host processes (#4432)', () => {
		const stats = new Map([
			['100', { comm: 'tauri-driver', ppid: 50, pgrp: 100 }],
			['101', { comm: 'WebKitWebDriver', ppid: 100, pgrp: 100 }],
			['102', { comm: 'loam-desktop', ppid: 101, pgrp: 100 }],
			// A child that left the driver process group (`setsid`) still traces back through `ppid`.
			['103', { comm: 'WebKitWebProces', ppid: 102, pgrp: 103 }],
			// An unrelated process outside the driver's process group and parent chain.
			['900', { comm: 'WebKitWebProces', ppid: 1, pgrp: 900 }],
			['901', { comm: 'loam-desktop', ppid: 1, pgrp: 901 }],
		]);
		expect(typeof harness.sessionProcessIds).toBe('function');
		expect(
			[...harness.sessionProcessIds(stats, [{ pid: 100, detached: true, appPid: 102 }])].sort()
		).toEqual(['100', '101', '102', '103']);
		// With no active tracked driver, never scan host-wide processes.
		expect(harness.sessionProcessIds(stats, []).size).toBe(0);
	});

	it('reports the destination and error code when writing the stall stack artifact fails (#4432)', async () => {
		if (process.platform !== 'linux') return;
		const directory = await mkdtemp(join(tmpdir(), 'loam-stall-write-fail-'));
		const blockerFile = join(directory, 'not-a-directory');
		await writeFile(blockerFile, 'occupied');
		try {
			const fakeStack = [
				'PID 910 - process',
				'TID 910:',
				'#0  0x00007f9d59c64d4e __poll - /usr/lib/x86_64-linux-gnu/libc.so.6',
				'    [bafde70e]@0x7f9d59b3d000+0x127d4d',
			].join('\n');
			const note = await stackNote(
				new Map([['910', { comm: 'WebKitWebProces' }]]),
				blockerFile,
				1_000,
				async () => ({ out: fakeStack, why: '' })
			);
			expect(note).toContain('WebKitWebProces[910] main thread: __poll');
			expect(note).toContain(`stack file write failed (${blockerFile}/webdriver-stall-`);
			expect(note).toMatch(/EEXIST|ENOTDIR/);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("reads a live process's stack where the stalled run would, or says why it cannot (#4432)", async () => {
		const directory = await mkdtemp(join(tmpdir(), 'loam-stall-stacks-'));
		const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], {
			stdio: 'ignore',
		});
		try {
			const note = await stackNote(new Map([[String(child.pid), { comm: 'node' }]]), directory);
			if (process.platform !== 'linux') {
				expect(note).toBe('');
			} else if (process.env.GITHUB_ACTIONS === 'true' || !note.includes('no stack (')) {
				// CI installs `eu-stack` and lets it run as root. If it cannot read a stack here, it cannot in a stall.
				const file = /every thread's stack: (\S+)$/.exec(note)?.[1];
				expect(note).not.toContain('no stack (');
				expect(await readFile(file ?? '', 'utf8')).toMatch(/^TID \d+:\n#0 /m);
			} else {
				expect(note).toMatch(/^node\[\d+\] main thread: no stack \(.+\)$/);
			}
		} finally {
			child.kill('SIGKILL');
			await rm(directory, { recursive: true, force: true });
		}
	}, 20_000);

	it('bounds a start that is never answered by answerMs too, and refuses an answerMs that is not positive (#4432)', async () => {
		const { browser } = createFakeBrowser();
		const failure = await pollPageJob(browser, () => new Promise<number>(() => {}), {
			label: 'person:project-create',
			timeoutMs: 10_000,
			answerMs: 50,
			onStall: async () => '',
		}).catch((cause: unknown) => cause);
		expect(failure).toBeInstanceOf(WebDriverStallError);
		expect(failure).toMatchObject({ stage: 'start', timeoutMs: 10_000, boundMs: 50 });
		for (const answerMs of [0, -1, Number.NaN]) {
			await expect(
				pollPageJob(browser, async () => 1, { label: 'x', answerMs, onStall: async () => '' })
			).rejects.toThrow(/answerMs must be a positive number/);
		}
	});

	it('bounds a stalled poll execute request within timeoutMs', async () => {
		const { fakeWindow, browser } = createFakeBrowser({ delayPollMs: 250 });
		await expect(
			pollPageJob(
				browser,
				async () => {
					const id = ++fakeWindow.__loamJobSeq;
					fakeWindow.__loamJobs.set(id, { status: 'pending' });
					return id;
				},
				{ label: 'copilot-session-get', timeoutMs: 40, pollMs: 5 }
			)
		).rejects.toThrow(/timed out waiting on WebDriver poll after 40 ms/);
	});

	it('includes recent driver stderr alongside process state in a start stall note (#4461)', async () => {
		const { browser } = createFakeBrowser();
		const stderr = {
			lines: ['line 1', 'line 2', '   ', 'tauri-driver: connection reset by WebKitWebDriver'],
		};
		const failure = await pollPageJob(browser, () => new Promise<number>(() => {}), {
			label: 'mail-thread-list',
			timeoutMs: 10_000,
			answerMs: 50,
			onStall: () =>
				stallNote(stderr, async () => 'processes: WebKitWebDriver[7] S 0% CPU in ep_poll', 2),
		}).catch((cause: unknown) => cause);
		expect(failure).toBeInstanceOf(WebDriverStallError);
		expect(String((failure as Error).message)).toContain(
			'processes: WebKitWebDriver[7] S 0% CPU in ep_poll; stderr (last 2/3): line 2 | tauri-driver: connection reset by WebKitWebDriver'
		);
		// Empty stderr leaves only the process note.
		expect(await stallNote({ lines: ['  '] }, async () => 'processes: ok')).toBe('processes: ok');
		// Long stderr keeps the newest lines closest to the stall.
		const longNote = await stallNote(
			{ lines: ['a'.repeat(500), 'b'.repeat(500), 'newest-driver-error'] },
			async () => ''
		);
		expect(longNote).toContain('newest-driver-error');
		expect(longNote).toMatch(/\.\.\./);
	});
});

/**
 * A page the reload helpers drive in Node: `window` and `location` stand in for the webview's, and `commit()` is the
 * navigation committing, which replaces the marked window with a fresh one (#3983).
 */
function createFakePage(options: { refusals?: number } = {}) {
	const page = {
		window: {} as { loamLeaving?: true },
		reloads: 0,
		refusals: options.refusals ?? 0,
	};
	// `location` stays until the test ends (`afterEach` below), so a delayed reload still finds it.
	(globalThis as { location?: unknown }).location = {
		reload: () => {
			page.reloads += 1;
		},
	};
	const inPage = <T>(run: () => T): T => {
		const globals = globalThis as { window?: unknown };
		const previous = globals.window;
		globals.window = page.window;
		try {
			return run();
		} finally {
			if (previous === undefined) delete globals.window;
			else globals.window = previous;
		}
	};
	const browser: ReloadExecutor & LeftExecutor = {
		async execute(script: (delay: number | null) => unknown, delay?: number | null) {
			// A navigation in flight refuses scripts, as WebDriver does between the old page and the new.
			if (page.refusals > 0) {
				page.refusals -= 1;
				throw new Error('no such window: the page is navigating');
			}
			return inPage(() => script(delay ?? null));
		},
	};
	const commit = () => {
		page.window = {};
	};
	return { page, browser, commit };
}

describe('reload helpers (#3983)', () => {
	afterEach(() => {
		delete (globalThis as { location?: unknown }).location;
	});

	it('marks the page and reloads at once', async () => {
		const { page, browser } = createFakePage();
		await reloadLeaving(browser);
		expect(page.window.loamLeaving).toBe(true);
		expect(page.reloads).toBe(1);
	});

	it('marks the page at once and reloads after the delay', async () => {
		const { page, browser } = createFakePage();
		await reloadLeaving(browser, 20);
		expect(page.window.loamLeaving).toBe(true);
		expect(page.reloads).toBe(0);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(page.reloads).toBe(1);
	});

	it('waits while the old page is there and while scripts are refused, then returns once it is gone', async () => {
		const { page, browser, commit } = createFakePage();
		await reloadLeaving(browser);
		let left = false;
		const waiting = untilPageLeft(browser, { timeoutMs: 2_000, pollMs: 5 }).then(() => {
			left = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(left).toBe(false);
		// The navigation starts: scripts are refused for a while, and the refusals count as still leaving.
		page.refusals = 3;
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(left).toBe(false);
		commit();
		await waiting;
		expect(left).toBe(true);
	});

	it('throws when the reload never commits', async () => {
		const { browser } = createFakePage();
		await reloadLeaving(browser);
		await expect(untilPageLeft(browser, { timeoutMs: 40, pollMs: 5 })).rejects.toThrow(
			'the reload never committed: the old page is still there'
		);
	});

	it('names the refusal as the cause when every script is refused until the bound', async () => {
		const { browser } = createFakePage({ refusals: Number.POSITIVE_INFINITY });
		const failure = await untilPageLeft(browser, { timeoutMs: 40, pollMs: 5 }).catch(
			(error: unknown) => error
		);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toBe(
			'the reload never committed: the old page is still there'
		);
		expect(String((failure as Error).cause)).toContain('no such window');
	});

	it('names no cause when the old page answered after a refusal', async () => {
		const { page, browser } = createFakePage();
		await reloadLeaving(browser);
		// One refusal, then the old page answers again until the bound: slow, not a dead session.
		page.refusals = 1;
		const failure = await untilPageLeft(browser, { timeoutMs: 60, pollMs: 5 }).catch(
			(error: unknown) => error
		);
		expect(page.refusals).toBe(0);
		expect((failure as Error).message).toBe(
			'the reload never committed: the old page is still there'
		);
		expect((failure as Error).cause).toBeUndefined();
	});

	it('calls ready() only after the old page is gone', async () => {
		const { browser, commit } = createFakePage();
		const order: string[] = [];
		setTimeout(() => {
			order.push('committed');
			commit();
		}, 30);
		await reloadPage({
			browser,
			ready: async () => {
				order.push('ready');
			},
		});
		expect(order).toEqual(['committed', 'ready']);
	});
});
