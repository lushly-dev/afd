import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Rolldown, ViteDevServer } from 'vite';

interface CacheActivityTracker {
	cacheDir: string;
	onMetadataWrite(): void;
	onRenameStart(): () => Promise<void> | undefined;
	onCleanupStart(): () => Promise<void> | undefined;
}

const LATE_WRITE_RACE_CODES = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM']);

function isLateWriteRaceError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
	return typeof code === 'string' && LATE_WRITE_RACE_CODES.has(code);
}

interface InstalledFsHooks {
	active: boolean;
	origRename: typeof fs.rename;
	origWriteFileSync: typeof fs.writeFileSync;
	origFspRm: typeof fsp.rm;
	wrappedRename: typeof fs.rename;
	wrappedWriteFileSync: typeof fs.writeFileSync;
	wrappedFspRm: typeof fsp.rm;
}

const OPTIMIZER_TEMP_DIR = /^deps(?:_[^/\\]+)?_temp_/;
const activeCacheTrackers = new Set<CacheActivityTracker>();
let installedFsHooks: InstalledFsHooks | undefined;

function isContained(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function pathLikeToString(target: fs.PathLike | number): string | undefined {
	if (typeof target === 'string') return target;
	if (typeof target === 'number') return undefined;
	if (Buffer.isBuffer(target)) return target.toString('utf8');
	if (target instanceof URL) {
		if (target.protocol !== 'file:') return undefined;
		try {
			return fileURLToPath(target);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function isInsideCache(cacheDir: string, target: fs.PathLike | number): boolean {
	const raw = pathLikeToString(target);
	if (!raw) return false;
	const resolved = resolve(raw);
	if (process.platform === 'win32') {
		return isContained(cacheDir.toLowerCase(), resolved.toLowerCase());
	}
	return isContained(cacheDir, resolved);
}

function isOptimizerMetadataFile(cacheDir: string, target: fs.PathLike | number): boolean {
	const raw = pathLikeToString(target);
	if (!raw) return false;
	const base = process.platform === 'win32' ? cacheDir.toLowerCase() : cacheDir;
	const resolved = process.platform === 'win32' ? resolve(raw).toLowerCase() : resolve(raw);
	if (!isContained(base, resolved)) return false;
	const parts = relative(base, resolved).split(sep);
	return (
		parts.length === 2 && OPTIMIZER_TEMP_DIR.test(parts[0] ?? '') && parts[1] === '_metadata.json'
	);
}

function registerCacheTracker(tracker: CacheActivityTracker): () => void {
	activeCacheTrackers.add(tracker);
	if (!installedFsHooks) {
		const origRename = fs.rename;
		const origWriteFileSync = fs.writeFileSync;
		const origFspRm = fsp.rm;
		const hooks: InstalledFsHooks = {
			active: true,
			origRename,
			origWriteFileSync,
			origFspRm,
			wrappedRename: undefined as unknown as typeof fs.rename,
			wrappedWriteFileSync: undefined as unknown as typeof fs.writeFileSync,
			wrappedFspRm: undefined as unknown as typeof fsp.rm,
		};
		hooks.wrappedRename = function specimenTrackedRename(
			this: unknown,
			oldPath: fs.PathLike,
			newPath: fs.PathLike,
			callback: fs.NoParamCallback
		) {
			if (!hooks.active || typeof callback !== 'function') {
				return origRename.call(this, oldPath, newPath, callback);
			}
			const ends: Array<() => Promise<void> | undefined> = [];
			for (const entry of activeCacheTrackers) {
				if (isInsideCache(entry.cacheDir, oldPath) || isInsideCache(entry.cacheDir, newPath)) {
					ends.push(entry.onRenameStart());
				}
			}
			if (!ends.length) return origRename.call(this, oldPath, newPath, callback);
			const finish = () => {
				for (const end of ends.splice(0)) void end();
			};
			const wrappedCallback: fs.NoParamCallback = function (this: unknown, err) {
				try {
					return callback.call(this, err);
				} finally {
					finish();
				}
			};
			try {
				return origRename.call(this, oldPath, newPath, wrappedCallback);
			} catch (error) {
				finish();
				throw error;
			}
		} as typeof fs.rename;
		hooks.wrappedWriteFileSync = function specimenTrackedWriteFileSync(
			this: unknown,
			file: fs.PathOrFileDescriptor,
			data: string | NodeJS.ArrayBufferView,
			options?: fs.WriteFileOptions
		) {
			const result = origWriteFileSync.call(this, file, data, options);
			if (hooks.active) {
				for (const entry of activeCacheTrackers) {
					if (isOptimizerMetadataFile(entry.cacheDir, file)) {
						entry.onMetadataWrite();
					}
				}
			}
			return result;
		} as typeof fs.writeFileSync;
		hooks.wrappedFspRm = function specimenTrackedFspRm(
			this: unknown,
			target: fs.PathLike,
			options?: fs.RmOptions
		) {
			if (!hooks.active) return origFspRm.call(this, target, options);
			const ends: Array<() => Promise<void> | undefined> = [];
			for (const entry of activeCacheTrackers) {
				if (isInsideCache(entry.cacheDir, target)) {
					ends.push(entry.onCleanupStart());
				}
			}
			if (!ends.length) return origFspRm.call(this, target, options);
			const finish = () => {
				for (const end of ends.splice(0)) void end();
			};
			try {
				const pending = origFspRm.call(this, target, options);
				pending.then(finish, finish);
				return pending;
			} catch (error) {
				finish();
				throw error;
			}
		} as typeof fsp.rm;
		installedFsHooks = hooks;
		fs.rename = hooks.wrappedRename;
		fs.writeFileSync = hooks.wrappedWriteFileSync;
		fsp.rm = hooks.wrappedFspRm;
	}
	let unregistered = false;
	return () => {
		if (unregistered) return;
		unregistered = true;
		activeCacheTrackers.delete(tracker);
		if (activeCacheTrackers.size === 0 && installedFsHooks) {
			const hooks = installedFsHooks;
			hooks.active = false;
			installedFsHooks = undefined;
			if (fs.rename === hooks.wrappedRename) fs.rename = hooks.origRename;
			if (fs.writeFileSync === hooks.wrappedWriteFileSync)
				fs.writeFileSync = hooks.origWriteFileSync;
			if (fsp.rm === hooks.wrappedFspRm) fsp.rm = hooks.origFspRm;
		}
	};
}

/**
 * Vite's dependency optimizer writes its bundle into `<root>/.vite/deps_temp_*` and commits it by
 * writing `_metadata.json` and renaming `deps_temp_*` to `deps` (asynchronously via `safeRename` on
 * Windows, and without any Rolldown hooks when zero dependencies are scanned), then removing any
 * replaced temp directory asynchronously. `server.close()` can resolve while any of those writes,
 * renames or cleanups are still running: cancelling a run stops it only before its write begins,
 * and a commit started by `onCrawlEnd` is not awaited by `depsOptimizer.close()`. Removing the root
 * then fails with ENOTEMPTY, or the commit recreates files after removal.
 *
 * Each optimizer build and bench-cache commit/rename/cleanup is tracked from start to completion,
 * using ref-counted process-level hooks on `fs.rename`, `fs.writeFileSync` and `fsp.rm` while any
 * bench server is open (scoped to active bench cache directories and restored when the last bench
 * disposes). Teardown removes the root only once no optimizer work is running on its cache
 * directory, and again if later work begins during removal.
 */
export function optimizerWrites(root: string): {
	plugin: Rolldown.Plugin;
	attachServer(server: Pick<ViteDevServer, 'config' | 'environments'>): void;
	dispose(): Promise<void>;
} {
	let running = 0;
	let writersStarted = 0;
	let disposed = false;
	let disposing = false;
	let idle: PromiseWithResolvers<void> | undefined;
	// One removal at a time, so a late build's cleanup never races teardown's.
	let removal: Promise<void> = Promise.resolve();
	const remove = () => {
		removal = removal
			.catch(() => undefined)
			.then(() => fsp.rm(root, { recursive: true, force: true }));
		return removal;
	};
	const beginActivity = (kind: 'write' | 'cleanup'): (() => Promise<void> | undefined) => {
		let active = true;
		running++;
		if (kind === 'write') writersStarted++;
		return () => {
			if (!active) return undefined;
			active = false;
			if (--running) return undefined;
			if (idle) {
				idle.resolve();
				idle = undefined;
				return undefined;
			}
			if (kind === 'write' && disposed && !disposing) {
				// A build that began after teardown removed the root: nobody awaits this, and
				// failing here would only fail Vite's own run, which is already discarded.
				return remove().catch(() => undefined);
			}
			return undefined;
		};
	};
	let optimizerAttached = false;
	const pendingCommits: Array<() => Promise<void> | undefined> = [];
	let detachOptimizer: (() => void) | undefined;
	const cacheTracker: CacheActivityTracker = {
		cacheDir: resolve(root, '.vite'),
		onMetadataWrite() {
			if (!optimizerAttached) return;
			pendingCommits.push(beginActivity('write'));
		},
		onRenameStart() {
			return beginActivity('write');
		},
		onCleanupStart() {
			return beginActivity('cleanup');
		},
	};
	const unregisterCacheTracker = registerCacheTracker(cacheTracker);
	const tracker = (): Rolldown.Plugin => {
		let finishBuild: (() => Promise<void> | undefined) | undefined;
		const end = async () => {
			const finish = finishBuild;
			if (!finish) return;
			finishBuild = undefined;
			await finish();
		};
		return {
			name: 'afd-specimen-optimizer-write',
			buildStart() {
				finishBuild = beginActivity('write');
			},
			// Exactly one of these ends a build; closeBundle covers a failed write.
			buildEnd: (error) => (error ? end() : undefined),
			renderError: end,
			writeBundle: end,
			closeBundle: end,
		};
	};
	return {
		plugin: {
			name: 'afd-specimen-optimizer-writes',
			// A fresh tracker per build: Rolldown's hooks do not say which build called them.
			options: (options) => ({ ...options, plugins: [options.plugins, tracker()] }),
		},
		attachServer(server) {
			if (optimizerAttached) return;
			if (server.config?.cacheDir) {
				cacheTracker.cacheDir = resolve(server.config.cacheDir);
			}
			const cleanups: Array<() => void> = [];
			const wrappedLoggers = new Set<object>();
			for (const env of Object.values(server.environments)) {
				const optimizer = env.depsOptimizer;
				if (!optimizer) continue;
				const descriptor = Object.getOwnPropertyDescriptor(optimizer, 'metadata');
				if (!descriptor?.configurable || !Object.hasOwn(descriptor, 'value')) continue;
				optimizerAttached = true;
				const endCommit = () => {
					void pendingCommits.shift()?.();
				};
				let current = optimizer.metadata;
				Object.defineProperty(optimizer, 'metadata', {
					configurable: true,
					enumerable: descriptor.enumerable ?? true,
					get: () => current,
					set: (next) => {
						current = next;
						endCommit();
					},
				});
				cleanups.push(() => {
					Object.defineProperty(optimizer, 'metadata', {
						configurable: true,
						enumerable: descriptor.enumerable ?? true,
						writable: true,
						value: current,
					});
				});
				const logger = env.logger;
				if (wrappedLoggers.has(logger)) continue;
				wrappedLoggers.add(logger);
				const origError = logger.error;
				const wrappedError: typeof logger.error = (msg, options) => {
					try {
						return origError.call(logger, msg, options);
					} finally {
						if (typeof msg === 'string' && msg.includes('error while updating dependencies:')) {
							endCommit();
						}
					}
				};
				logger.error = wrappedError;
				cleanups.push(() => {
					if (logger.error === wrappedError) logger.error = origError;
				});
			}
			detachOptimizer = () => {
				for (const cleanup of cleanups.splice(0).reverse()) cleanup();
			};
		},
		async dispose() {
			disposed = true;
			disposing = true;
			try {
				for (;;) {
					if (running) {
						idle ??= Promise.withResolvers<void>();
						await idle.promise;
					}
					const beforeWrites = writersStarted;
					try {
						await remove();
						if (writersStarted === beforeWrites) {
							if (running) {
								idle ??= Promise.withResolvers<void>();
								await idle.promise;
							}
							if (writersStarted === beforeWrites) return;
						}
					} catch (error) {
						// Only a late writer that began during removal can explain a directory-race error;
						// a cleanup-only overlap or any genuine error propagates on the first attempt.
						if (writersStarted === beforeWrites || !isLateWriteRaceError(error)) {
							throw error;
						}
					}
				}
			} finally {
				disposing = false;
				unregisterCacheTracker();
				detachOptimizer?.();
			}
		},
	};
}
