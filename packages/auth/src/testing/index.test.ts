import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	allocateLoopbackPort,
	listenTestHttpServer,
	openTestSqliteDatabase,
	runTestHostChild,
	startManagedTestHost,
	startTestHostChild,
	stopTestHostChild,
	type TestHostChildRuntime,
	type TestHostReadyMessage,
} from './index.js';

const tlsFixturesDir = fileURLToPath(new URL('../../test-fixtures/tls', import.meta.url));

let fixturesDir: string;
let goodChildPath: string;
let slowRestartChildPath: string;
let failChildPath: string;
let failSilentChildPath: string;
let exitChildPath: string;
let hangChildPath: string;
let ignoreTermChildPath: string;

beforeAll(async () => {
	fixturesDir = await mkdtemp(join(tmpdir(), 'afd-auth-testing-unit-'));

	goodChildPath = join(fixturesDir, 'good-child.mjs');
	await writeFile(
		goodChildPath,
		`import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
const config = JSON.parse(process.env.TEST_HOST_CFG ?? '');
delete process.env.TEST_HOST_CFG;
const db = new DatabaseSync(config.databasePath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec('CREATE TABLE IF NOT EXISTS boot (id INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER NOT NULL);');
db.prepare('INSERT INTO boot (pid) VALUES (?)').run(process.pid);
const count = db.prepare('SELECT COUNT(*) AS n FROM boot').get().n;
const server = createServer((_req, res) => {
	res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ pid: process.pid, count }));
});
await new Promise((resolve) => server.listen(config.port, '127.0.0.1', resolve));
const stop = () => {
	server.closeAllConnections();
	server.close(() => {
		db.close();
		process.exit(0);
	});
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
process.send?.({ ready: true, pid: process.pid, count });
`
	);

	// First boot reports ready immediately; second boot hangs until SIGTERM so tests can close mid-restart.
	slowRestartChildPath = join(fixturesDir, 'slow-restart-child.mjs');
	await writeFile(
		slowRestartChildPath,
		`import { existsSync, writeFileSync } from 'node:fs';
const config = JSON.parse(process.env.TEST_HOST_CFG ?? '');
delete process.env.TEST_HOST_CFG;
const stop = () => process.exit(0);
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
if (!existsSync(config.markerPath)) {
	writeFileSync(config.markerPath, 'booted');
	process.send?.({ ready: true, boot: 1 });
}
setInterval(() => {}, 60_000);
`
	);

	failChildPath = join(fixturesDir, 'fail-child.mjs');
	await writeFile(
		failChildPath,
		`process.send?.({ ready: false, message: 'bad config' });
process.exitCode = 1;
`
	);

	failSilentChildPath = join(fixturesDir, 'fail-silent-child.mjs');
	await writeFile(
		failSilentChildPath,
		`process.send?.({ ready: false });
process.exitCode = 1;
`
	);

	exitChildPath = join(fixturesDir, 'exit-child.mjs');
	await writeFile(exitChildPath, `process.exit(1);\n`);

	hangChildPath = join(fixturesDir, 'hang-child.mjs');
	await writeFile(hangChildPath, `setInterval(() => {}, 60_000);\n`);

	ignoreTermChildPath = join(fixturesDir, 'ignore-term-child.mjs');
	await writeFile(
		ignoreTermChildPath,
		`process.on('SIGTERM', () => {});
process.send?.({ ready: true, stubborn: true });
setInterval(() => {}, 60_000);
`
	);
});

afterAll(async () => {
	if (fixturesDir) await rm(fixturesDir, { recursive: true, force: true });
});

describe('@lushly-dev/afd-auth/testing', () => {
	it('allocates a free loopback port', async () => {
		const port = await allocateLoopbackPort();
		expect(port).toBeGreaterThan(0);
		expect(port).toBeLessThan(65_536);
	});

	it('starts, restarts against persistent SQLite state, and cleans up a managed test host', async () => {
		interface GoodPayload {
			pid: number;
			count: number;
		}
		let closedHookCalls = 0;
		const host = await startManagedTestHost<{ port: number; databasePath: string }, GoodPayload>({
			scratchPrefix: 'afd-test-managed-',
			entryPath: goodChildPath,
			envVar: 'TEST_HOST_CFG',
			timeoutMs: 10_000,
			prepare: ({ port, databasePath }) => ({ port, databasePath }),
			onClose: () => {
				closedHookCalls++;
			},
		});

		const scratch = host.scratch;
		expect(existsSync(scratch)).toBe(true);
		expect(host.ready.count).toBe(1);
		const firstPid = host.ready.pid;

		const firstAnswer = (await (await fetch(`http://127.0.0.1:${host.port}/`)).json()) as {
			pid: number;
			count: number;
		};
		expect(firstAnswer).toEqual({ pid: firstPid, count: 1 });

		const restarted = await host.restart();
		expect(restarted.pid).not.toBe(firstPid);
		expect(restarted.count).toBe(2);
		expect(host.ready.pid).toBe(restarted.pid);

		const secondAnswer = (await (await fetch(`http://127.0.0.1:${host.port}/`)).json()) as {
			pid: number;
			count: number;
		};
		expect(secondAnswer).toEqual({ pid: restarted.pid, count: 2 });

		// Concurrent close() calls share one shutdown promise.
		await Promise.all([host.close(), host.close()]);
		expect(closedHookCalls).toBe(1);
		expect(existsSync(scratch)).toBe(false);
		await expect(host.restart()).rejects.toThrow('Test host is closed');
	});

	it('aborts an in-flight restart when close() is called and rejects concurrent restarts', async () => {
		let onCloseCalled = false;
		const host = await startManagedTestHost<{ markerPath: string }, { boot: number }>({
			scratchPrefix: 'afd-test-close-restart-',
			entryPath: slowRestartChildPath,
			envVar: 'TEST_HOST_CFG',
			timeoutMs: 10_000,
			graceMs: 100,
			prepare: ({ scratch }) => ({ markerPath: join(scratch, 'booted.txt') }),
			onClose: () => {
				onCloseCalled = true;
			},
		});
		const scratch = host.scratch;

		const firstRestart = host.restart(10_000);
		await expect(host.restart(10_000)).rejects.toThrow('Test host restart already in progress');

		// Allow the replacement child to spawn and hang, then close mid-restart.
		await new Promise((resolve) => setTimeout(resolve, 100));
		const closing = host.close();
		await expect(firstRestart).rejects.toThrow(/interrupted|closed/);
		await closing;

		expect(onCloseCalled).toBe(true);
		expect(existsSync(scratch)).toBe(false);
	});

	it('cleans up scratch directory and calls onClose when prepare or child startup fails', async () => {
		let observedPrepareScratch = '';
		let prepareOnCloseCalled = false;

		await expect(
			startManagedTestHost({
				scratchPrefix: 'afd-test-prep-fail-',
				entryPath: goodChildPath,
				envVar: 'TEST_HOST_CFG',
				timeoutMs: 5_000,
				prepare: ({ scratch }) => {
					observedPrepareScratch = scratch;
					throw new Error('prepare boom');
				},
				onClose: () => {
					prepareOnCloseCalled = true;
				},
			})
		).rejects.toThrow('prepare boom');

		expect(prepareOnCloseCalled).toBe(true);
		expect(observedPrepareScratch).not.toBe('');
		expect(existsSync(observedPrepareScratch)).toBe(false);

		let observedChildScratch = '';
		let childOnCloseCalled = false;
		await expect(
			startManagedTestHost({
				scratchPrefix: 'afd-test-child-fail-',
				entryPath: failChildPath,
				envVar: 'TEST_HOST_CFG',
				timeoutMs: 5_000,
				errorPrefix: 'Child startup',
				prepare: ({ scratch }) => {
					observedChildScratch = scratch;
					return {};
				},
				onClose: () => {
					childOnCloseCalled = true;
				},
			})
		).rejects.toThrow('Child startup: bad config');

		expect(childOnCloseCalled).toBe(true);
		expect(observedChildScratch).not.toBe('');
		expect(existsSync(observedChildScratch)).toBe(false);
	});

	it('handles child failure messages, silent failures, early exits, timeouts, launch errors and aborts', async () => {
		await expect(
			startTestHostChild({
				entryPath: failChildPath,
				envVar: 'TEST_HOST_CFG',
				config: {},
				timeoutMs: 5_000,
				errorPrefix: 'Auth host startup',
			})
		).rejects.toThrow('Auth host startup: bad config');

		await expect(
			startTestHostChild({
				entryPath: failSilentChildPath,
				envVar: 'TEST_HOST_CFG',
				config: {},
				timeoutMs: 5_000,
			})
		).rejects.toThrow('Test host startup failed');

		await expect(
			startTestHostChild({
				entryPath: exitChildPath,
				envVar: 'TEST_HOST_CFG',
				config: {},
				timeoutMs: 5_000,
			})
		).rejects.toThrow('Test host startup exited before ready');

		await expect(
			startTestHostChild({
				entryPath: hangChildPath,
				envVar: 'TEST_HOST_CFG',
				config: {},
				timeoutMs: 150,
				graceMs: 100,
			})
		).rejects.toThrow('Test host startup deadline');

		const preAborted = new AbortController();
		preAborted.abort();
		await expect(
			startTestHostChild({
				entryPath: hangChildPath,
				envVar: 'TEST_HOST_CFG',
				config: {},
				timeoutMs: 5_000,
				signal: preAborted.signal,
			})
		).rejects.toThrow('Test host startup interrupted');

		const midAbort = new AbortController();
		setTimeout(() => midAbort.abort(), 80);
		await expect(
			startTestHostChild({
				entryPath: hangChildPath,
				envVar: 'TEST_HOST_CFG',
				config: {},
				timeoutMs: 5_000,
				signal: midAbort.signal,
				graceMs: 100,
			})
		).rejects.toThrow('Test host startup interrupted');

		await expect(
			startTestHostChild({
				entryPath: goodChildPath,
				cwd: join(fixturesDir, 'does-not-exist'),
				envVar: 'TEST_HOST_CFG',
				config: {},
				timeoutMs: 5_000,
			})
		).rejects.toThrow(/Test host startup (launch failed|exited before ready)/);
	});

	it('escalates stopTestHostChild to SIGKILL when SIGTERM is ignored and is idempotent afterwards', async () => {
		const { child } = await startTestHostChild<{ stubborn: boolean }>({
			entryPath: ignoreTermChildPath,
			envVar: 'TEST_HOST_CFG',
			config: {},
			timeoutMs: 5_000,
		});
		await stopTestHostChild(child, 80);
		expect(child.signalCode ?? child.exitCode).not.toBeNull();
		// Second stop is a no-op.
		await stopTestHostChild(child, 80);
	});

	it('opens SQLite in WAL mode with foreign keys enabled', () => {
		const dbPath = join(fixturesDir, 'wal-test.sqlite');
		const db = openTestSqliteDatabase(dbPath);
		try {
			const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
			const fk = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
			expect(mode.journal_mode.toLowerCase()).toBe('wal');
			expect(fk.foreign_keys).toBe(1);
		} finally {
			db.close();
		}
	});

	it('listens over HTTP and HTTPS and drains connections on close', async () => {
		const httpPort = await allocateLoopbackPort();
		const httpServer = await listenTestHttpServer({
			port: httpPort,
			handler: (_req, res) => {
				res.writeHead(200).end('ok-http');
			},
		});
		try {
			expect(await (await fetch(`http://127.0.0.1:${httpPort}/`)).text()).toBe('ok-http');
		} finally {
			await httpServer.close();
		}

		const httpsPort = await allocateLoopbackPort();
		const cert = await readFile(join(tlsFixturesDir, 'server.cert.pem'));
		const key = await readFile(join(tlsFixturesDir, 'server.key.pem'));
		const httpsServer = await listenTestHttpServer({
			port: httpsPort,
			tls: { cert, key },
			handler: (_req, res) => {
				res.writeHead(200).end('ok-https');
			},
		});
		try {
			const body = await new Promise<string>((resolveBody, rejectBody) => {
				const req = httpsRequest(
					{ host: '127.0.0.1', port: httpsPort, path: '/', ca: cert },
					(res) => {
						let text = '';
						res.on('data', (chunk) => {
							text += chunk;
						});
						res.on('end', () => resolveBody(text));
					}
				);
				req.once('error', rejectBody);
				req.end();
			});
			expect(body).toBe('ok-https');
		} finally {
			await httpsServer.close();
		}
	});

	it('bootstraps a child via runTestHostChild, scrubs its env var, preserves ready: true, handles shutdown errors and redacts IPC errors by default', async () => {
		const messages: TestHostReadyMessage[] = [];
		const signals = new Map<'SIGTERM' | 'SIGINT', () => void>();
		const exits: number[] = [];
		const exitCodes: number[] = [];
		let closeCalls = 0;

		const makeRuntime = (env: NodeJS.ProcessEnv): TestHostChildRuntime => ({
			env,
			send: (message) => messages.push(message),
			onSignal: (signal, listener) => {
				signals.set(signal, listener);
			},
			exit: (code) => exits.push(code),
			setExitCode: (code) => exitCodes.push(code),
		});

		const env: NodeJS.ProcessEnv = { MY_CFG: JSON.stringify({ secret: 'top-secret' }) };
		await runTestHostChild<{ secret: string }, { ok: true; ready?: boolean }>({
			envVar: 'MY_CFG',
			runtime: makeRuntime(env),
			async start(config) {
				expect(config.secret).toBe('top-secret');
				expect(env.MY_CFG).toBeUndefined();
				return {
					// Even if payload contains ready: false, ready: true wins.
					payload: { ok: true, ready: false },
					async close() {
						closeCalls++;
					},
				};
			},
		});

		expect(messages).toEqual([{ ok: true, ready: true }]);
		// Triggering both SIGTERM and SIGINT closes once and exits 0.
		signals.get('SIGTERM')?.();
		signals.get('SIGINT')?.();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(closeCalls).toBe(1);
		expect(exits).toEqual([0]);

		// Sync throw and async rejection in started.close() still reach exit(0) without unhandled rejection.
		for (const failClose of [
			() => {
				throw new Error('sync close boom');
			},
			async () => {
				throw new Error('async close boom');
			},
		]) {
			signals.clear();
			exits.length = 0;
			await runTestHostChild({
				envVar: 'MY_CFG',
				runtime: makeRuntime({ MY_CFG: '{}' }),
				async start() {
					return { payload: {}, close: failClose };
				},
			});
			signals.get('SIGTERM')?.();
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(exits).toEqual([0]);
		}

		// Redacted failure by default.
		messages.length = 0;
		exitCodes.length = 0;
		await runTestHostChild({
			envVar: 'MY_CFG',
			runtime: makeRuntime({ MY_CFG: '{}' }),
			async start() {
				throw new Error('sensitive detail');
			},
		});
		expect(messages).toEqual([{ ready: false }]);
		expect(exitCodes).toEqual([1]);

		// Explicit includeErrorMessage reports the error string.
		messages.length = 0;
		exitCodes.length = 0;
		await runTestHostChild({
			envVar: 'MY_CFG',
			includeErrorMessage: true,
			runtime: makeRuntime({ MY_CFG: '{}' }),
			async start() {
				throw 'plain string failure';
			},
		});
		expect(messages).toEqual([{ ready: false, message: 'plain string failure' }]);
		expect(exitCodes).toEqual([1]);

		// Missing env var fails cleanly.
		messages.length = 0;
		exitCodes.length = 0;
		await runTestHostChild({
			envVar: 'MY_CFG',
			includeErrorMessage: true,
			runtime: makeRuntime({}),
			async start() {
				return { payload: {}, close() {} };
			},
		});
		expect(messages[0]?.ready).toBe(false);
		expect(exitCodes).toEqual([1]);
	});
});
