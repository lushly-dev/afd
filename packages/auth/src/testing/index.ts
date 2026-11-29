/**
 * @fileoverview Shared Node-only test-host primitives for Better Auth fixtures (`@lushly-dev/afd-auth/testing`).
 *
 * Used by both `packages/auth/hosted/better-auth` and `@lushly-dev/loam-identity/testing` to manage
 * disposable child-process auth servers, scratch directories, loopback ports, SQLite databases and
 * HTTP/HTTPS listeners. Never imported from browser entries.
 */

import { type ChildProcess, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import {
	createServer as createHttpServer,
	type Server as HttpServer,
	type RequestListener,
} from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const requireModule = createRequire(import.meta.url);

/** IPC message sent by a test-host child once startup settles. */
export type TestHostReadyMessage<TPayload extends object = Record<string, unknown>> =
	| ({ ready: true } & TPayload)
	| { ready: false; message?: string };

/** Options for starting a single test-host child process and awaiting its IPC ready message. */
export interface StartTestHostChildOptions {
	/** Absolute path to the child entry script. */
	entryPath: string;
	/** Environment variable name used to pass the serialized JSON configuration to the child. */
	envVar: string;
	/** JSON-serializable configuration passed to the child via `envVar`. */
	config: unknown;
	/** Maximum milliseconds to wait for the child's ready message. */
	timeoutMs: number;
	/** Optional abort signal to cancel startup. */
	signal?: AbortSignal;
	/** Optional working directory for the child process. */
	cwd?: string;
	/** Optional Node execArgv passed to `fork`. */
	execArgv?: string[];
	/** Base environment for the child process. Defaults to `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** Prefix for startup error messages (never includes config or secrets). */
	errorPrefix?: string;
	/** Grace period in milliseconds between SIGTERM and SIGKILL when stopping a failed child. */
	graceMs?: number;
}

/** Context supplied to {@link StartManagedTestHostOptions.prepare}. */
export interface ManagedTestHostContext {
	readonly port: number;
	readonly scratch: string;
	readonly databasePath: string;
}

/** Options for {@link startManagedTestHost}. */
export interface StartManagedTestHostOptions<TConfig> {
	/** Prefix passed to `mkdtemp` in the OS temporary directory. */
	scratchPrefix: string;
	/** Filename of the SQLite database inside the scratch directory. Defaults to `auth.sqlite`. */
	databaseFilename?: string;
	/** Loopback host for port allocation. Defaults to `127.0.0.1`. */
	host?: string;
	/** Absolute path to the child entry script. */
	entryPath: string;
	/** Environment variable name used to pass the serialized JSON configuration to the child. */
	envVar: string;
	/** Maximum milliseconds to wait for the child's ready message. */
	timeoutMs: number;
	/** Optional abort signal to cancel preparation, startup or restart. */
	signal?: AbortSignal;
	/** Optional working directory for the child process. */
	cwd?: string;
	/** Optional Node execArgv passed to `fork`. */
	execArgv?: string[];
	/** Base environment for the child process. Defaults to `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** Prefix for startup error messages (never includes config or secrets). */
	errorPrefix?: string;
	/** Grace period in milliseconds between SIGTERM and SIGKILL when stopping the child. */
	graceMs?: number;
	/** Build the child configuration once the scratch directory and loopback port are allocated. */
	prepare(context: ManagedTestHostContext): Promise<TConfig> | TConfig;
	/** Optional cleanup hook run in `close()` (and on startup failure) before removing the scratch directory. */
	onClose?: () => Promise<void> | void;
}

/** Running test host with restart and idempotent scratch cleanup. */
export interface ManagedTestHost<TPayload extends object = Record<string, unknown>> {
	readonly port: number;
	readonly scratch: string;
	readonly databasePath: string;
	readonly ready: { ready: true } & TPayload;
	/** Stop the current child and start a new one against the same scratch directory and config. */
	restart(timeoutMs?: number): Promise<{ ready: true } & TPayload>;
	/** Stop the child, invoke `onClose`, and remove the scratch directory. Idempotent. */
	close(): Promise<void>;
}

/** Options for {@link listenTestHttpServer}. */
export interface ListenTestHttpServerOptions {
	port: number;
	host?: string;
	handler: RequestListener;
	tls?: { cert: Buffer | string; key: Buffer | string };
}

/** Listening HTTP or HTTPS test server with connection-draining shutdown. */
export interface ListeningTestServer {
	readonly server: HttpServer | HttpsServer;
	close(): Promise<void>;
}

/** Runtime hooks for {@link runTestHostChild}, exposed so tests can exercise signal and IPC branches in-process. */
export interface TestHostChildRuntime {
	env: NodeJS.ProcessEnv;
	send(message: TestHostReadyMessage): void;
	onSignal(signal: 'SIGTERM' | 'SIGINT', listener: () => void): void;
	exit(code: number): void;
	setExitCode(code: number): void;
}

/** Options for {@link runTestHostChild}. */
export interface RunTestHostChildOptions<
	TConfig,
	TPayload extends object = Record<string, unknown>,
> {
	/** Environment variable holding the JSON-serialized configuration. Deleted immediately after reading. */
	envVar: string;
	/** Start the child server and return its ready payload and shutdown callback. */
	start(config: TConfig): Promise<{ payload: TPayload; close(): Promise<void> | void }>;
	/**
	 * Whether to include the caught error message in `{ ready: false, message }`.
	 * Defaults to `false` so fixtures that handle sensitive config cannot leak it over IPC.
	 */
	includeErrorMessage?: boolean;
	/** Optional process hooks, for unit testing. */
	runtime?: TestHostChildRuntime;
}

/** Reserve an ephemeral TCP port on loopback (default `127.0.0.1`) and release it for the child to bind. */
export async function allocateLoopbackPort(host = '127.0.0.1'): Promise<number> {
	const socket = createNetServer();
	socket.listen(0, host);
	await once(socket, 'listening');
	const address = socket.address();
	await new Promise<void>((done) => socket.close(() => done()));
	if (!address || typeof address === 'string') throw new Error('Port allocation failed');
	return address.port;
}

/** Stop a child process with SIGTERM, escalating to SIGKILL after `graceMs` (default 1,000 ms). */
export async function stopTestHostChild(child: ChildProcess, graceMs = 1_000): Promise<void> {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
	const exited = once(child, 'exit');
	child.kill('SIGTERM');
	const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
	try {
		await exited;
	} finally {
		clearTimeout(timer);
	}
}

/** Fork a test-host child process, wait for its IPC ready message, and stop it if startup fails. */
export async function startTestHostChild<TPayload extends object = Record<string, unknown>>(
	options: StartTestHostChildOptions
): Promise<{ child: ChildProcess; ready: { ready: true } & TPayload }> {
	const prefix = options.errorPrefix ?? 'Test host startup';
	if (options.signal?.aborted) throw new Error(`${prefix} interrupted`);

	const child = fork(options.entryPath, [], {
		...(options.cwd ? { cwd: options.cwd } : {}),
		...(options.execArgv ? { execArgv: options.execArgv } : {}),
		env: { ...(options.env ?? process.env), [options.envVar]: JSON.stringify(options.config) },
		stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
	});

	try {
		const ready = await new Promise<{ ready: true } & TPayload>((resolveReady, reject) => {
			let settled = false;
			const finish = (action: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				options.signal?.removeEventListener('abort', onAbort);
				child.off('error', onError);
				child.off('exit', onExit);
				child.off('message', onMessage);
				action();
			};
			const onAbort = () => finish(() => reject(new Error(`${prefix} interrupted`)));
			const onError = () => finish(() => reject(new Error(`${prefix} launch failed`)));
			const onExit = () => finish(() => reject(new Error(`${prefix} exited before ready`)));
			const onMessage = (message: TestHostReadyMessage<TPayload>) => {
				finish(() => {
					if (message?.ready) {
						resolveReady(message);
						return;
					}
					const detail =
						message && !message.ready && typeof message.message === 'string' && message.message
							? `: ${message.message}`
							: ' failed';
					reject(new Error(`${prefix}${detail}`));
				});
			};
			const timer = setTimeout(
				() => finish(() => reject(new Error(`${prefix} deadline`))),
				options.timeoutMs
			);
			options.signal?.addEventListener('abort', onAbort, { once: true });
			child.once('error', onError);
			child.once('exit', onExit);
			child.once('message', onMessage);
		});
		return { child, ready };
	} catch (error) {
		const ignoreLateError = () => {};
		child.on('error', ignoreLateError);
		try {
			await stopTestHostChild(child, options.graceMs);
		} finally {
			child.off('error', ignoreLateError);
		}
		throw error;
	}
}

/**
 * Allocate a scratch directory and loopback port, prepare a child configuration, fork the test-host
 * child, and return a handle with `restart()` and idempotent `close()`. Any failure during
 * preparation or startup stops the child, runs `onClose`, and removes the scratch directory.
 */
export async function startManagedTestHost<
	TConfig,
	TPayload extends object = Record<string, unknown>,
>(options: StartManagedTestHostOptions<TConfig>): Promise<ManagedTestHost<TPayload>> {
	options.signal?.throwIfAborted();
	const scratch = await mkdtemp(resolve(tmpdir(), options.scratchPrefix));
	const databasePath = join(scratch, options.databaseFilename ?? 'auth.sqlite');
	const closeController = new AbortController();
	const startSignal = options.signal
		? AbortSignal.any([options.signal, closeController.signal])
		: closeController.signal;
	let child: ChildProcess | undefined;
	let pendingRestart: Promise<unknown> | undefined;
	let closePromise: Promise<void> | undefined;
	let config: TConfig;

	const close = () => {
		closePromise ??= (async () => {
			closeController.abort();
			try {
				await pendingRestart?.catch(() => {});
				if (child) {
					const running = child;
					child = undefined;
					await stopTestHostChild(running, options.graceMs);
				}
			} finally {
				try {
					await options.onClose?.();
				} finally {
					await rm(scratch, { recursive: true, force: true });
				}
			}
		})();
		return closePromise;
	};

	try {
		const port = await allocateLoopbackPort(options.host);
		options.signal?.throwIfAborted();
		config = await options.prepare({ port, scratch, databasePath });
		options.signal?.throwIfAborted();

		const start = (timeoutMs: number) =>
			startTestHostChild<TPayload>({
				entryPath: options.entryPath,
				envVar: options.envVar,
				config,
				timeoutMs,
				signal: startSignal,
				...(options.cwd ? { cwd: options.cwd } : {}),
				...(options.execArgv ? { execArgv: options.execArgv } : {}),
				...(options.env ? { env: options.env } : {}),
				...(options.errorPrefix ? { errorPrefix: options.errorPrefix } : {}),
				...(options.graceMs !== undefined ? { graceMs: options.graceMs } : {}),
			});

		const started = await start(options.timeoutMs);
		child = started.child;
		options.signal?.throwIfAborted();
		let currentReady = started.ready;

		return {
			port,
			scratch,
			databasePath,
			get ready() {
				return currentReady;
			},
			restart(timeoutMs = options.timeoutMs) {
				if (closePromise) return Promise.reject(new Error('Test host is closed'));
				if (pendingRestart) {
					return Promise.reject(new Error('Test host restart already in progress'));
				}
				const run = (async () => {
					try {
						if (child) {
							const previous = child;
							child = undefined;
							await stopTestHostChild(previous, options.graceMs);
						}
						if (closePromise) throw new Error('Test host is closed');
						const restarted = await start(timeoutMs);
						if (closePromise) {
							await stopTestHostChild(restarted.child, options.graceMs);
							throw new Error('Test host is closed');
						}
						child = restarted.child;
						currentReady = restarted.ready;
						return currentReady;
					} finally {
						pendingRestart = undefined;
					}
				})();
				pendingRestart = run;
				return run;
			},
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

/**
 * Open a test SQLite database via `node:sqlite`, enabling WAL mode and foreign keys.
 * Loaded lazily so other helpers in this module work on Node 22.12; calling this helper
 * requires Node 22.13+ (or 24+ without experimental warnings).
 */
export function openTestSqliteDatabase(databasePath: string): DatabaseSync {
	const { DatabaseSync: SqliteDatabaseSync } = requireModule(
		'node:sqlite'
	) as typeof import('node:sqlite');
	const database = new SqliteDatabaseSync(databasePath);
	try {
		database.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
		return database;
	} catch (error) {
		database.close();
		throw error;
	}
}

/** Start an HTTP or HTTPS test server and return a handle whose `close()` drains all connections. */
export async function listenTestHttpServer(
	options: ListenTestHttpServerOptions
): Promise<ListeningTestServer> {
	const server = options.tls
		? createHttpsServer(options.tls, options.handler)
		: createHttpServer(options.handler);
	await new Promise<void>((resolveListening, reject) => {
		server.once('error', reject);
		server.listen(options.port, options.host ?? '127.0.0.1', () => {
			server.off('error', reject);
			resolveListening();
		});
	});
	return {
		server,
		async close() {
			server.closeAllConnections();
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		},
	};
}

const defaultChildRuntime: TestHostChildRuntime = {
	env: process.env,
	send: (message) => {
		process.send?.(message);
	},
	onSignal: (signal, listener) => {
		process.once(signal, listener);
	},
	exit: (code) => {
		process.exit(code);
	},
	setExitCode: (code) => {
		process.exitCode = code;
	},
};

/**
 * Bootstrap a forked test-host child process: read and immediately scrub its JSON config from
 * `envVar`, run `start(config)`, register idempotent SIGTERM/SIGINT shutdown handlers, and notify
 * the parent via IPC.
 */
export async function runTestHostChild<TConfig, TPayload extends object = Record<string, unknown>>(
	options: RunTestHostChildOptions<TConfig, TPayload>
): Promise<void> {
	const runtime = options.runtime ?? defaultChildRuntime;
	try {
		const raw = runtime.env[options.envVar] ?? '';
		delete runtime.env[options.envVar];
		const config = JSON.parse(raw) as TConfig;
		const started = await options.start(config);
		let closing = false;
		const shutdown = () => {
			if (closing) return;
			closing = true;
			void Promise.resolve()
				.then(() => started.close())
				.catch(() => {})
				.finally(() => runtime.exit(0));
		};
		runtime.onSignal('SIGTERM', shutdown);
		runtime.onSignal('SIGINT', shutdown);
		runtime.send({ ...started.payload, ready: true });
	} catch (cause) {
		runtime.send(
			options.includeErrorMessage
				? { ready: false, message: String((cause as Error)?.message ?? cause) }
				: { ready: false }
		);
		runtime.setExitCode(1);
	}
}
