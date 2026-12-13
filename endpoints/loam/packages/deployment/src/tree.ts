/**
 * @fileoverview The copies `deployment write` and the CLI's `app pack` make, and the path checks both
 * need. A symbolic link is followed only while it stays inside the root it was found under.
 */

import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** What no copy and no read of an app's source descends into. */
export const SKIPPED_NAMES: ReadonlySet<string> = new Set(['node_modules', '.git']);

/**
 * Marks a directory `app pack` or `deployment write` made, which is all either will replace. Its name
 * is one nobody else writes: a file with a common name must not authorize a recursive delete.
 */
export const OUTPUT_MARKER = '.loam-output';

/**
 * `value` without its trailing `/`s, as `value.replace(/\/+$/, '')` gave it, in linear time: that pattern backtracks
 * polynomially on a long run of `/` not at the end (#3358, as code scanning #12 found in the manifest's skill rule).
 */
export function withoutTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end--;
	return value.slice(0, end);
}

/** Whether `path` is `root` or below it. Both are absolute. */
export function isWithin(path: string, root: string): boolean {
	const rel = relative(root, path);
	return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** `realpath` of what exists of `path`, with the rest kept, so a path not created yet compares. */
export async function realish(path: string): Promise<string> {
	const absolute = resolve(path);
	try {
		return await realpath(absolute);
	} catch {
		const parent = dirname(absolute);
		if (parent === absolute) return absolute;
		return join(await realish(parent), relative(parent, absolute));
	}
}

/** A link's target, already followed to its end. Undefined when it leads to nothing. */
export async function linkTarget(link: string): Promise<string | undefined> {
	try {
		return await realpath(link);
	} catch {
		return undefined;
	}
}

export interface CopyOptions {
	/** Links must stay inside this directory. */
	root: string;
	/** Not copied, with everything below it. */
	skip?: string;
	/** Relative `/`-separated paths (files or directories) excluded from the copy. */
	exclude?: ReadonlySet<string>;
	/** Refuse every symbolic link (including internal ones) instead of following it. */
	noSymlinks?: boolean;
	/** Called when `noSymlinks` is true and a symbolic link is encountered. */
	onSymlink?(link: string): void;
	/** Called with a link that leaves `root`, leads to nothing or loops, which is not copied. */
	onEscape(link: string): void;
}

/** The files below `from`, each with where it really is. Nothing is written. */
export async function listCopy(
	from: string,
	options: CopyOptions
): Promise<Array<{ source: string; path: string }>> {
	const copies: Array<{ source: string; path: string }> = [];
	const excluded = options.exclude ? [...options.exclude] : [];
	const isExcludedRel = (rel: string): boolean => {
		if (rel === '' || excluded.length === 0) return false;
		for (const item of excluded) {
			if (rel === item || rel.startsWith(`${item}/`)) return true;
		}
		return false;
	};
	const isExcludedFull = (full: string): boolean => {
		if (excluded.length === 0) return false;
		const rel = relative(options.root, full).split(sep).join('/');
		return rel !== '' && !rel.startsWith('..') && isExcludedRel(rel);
	};
	const visitDir = async (full: string, path: string, within: readonly string[]): Promise<void> => {
		const here = await realpath(full);
		if (isExcludedFull(here)) return;
		const entries = await readdir(full, { withFileTypes: true });
		// Another package left in the tree, such as hello's for another manifest, is not part of this.
		if (path !== '' && entries.some((entry) => entry.name === OUTPUT_MARKER)) return;
		const nextWithin = [...within, here];
		for (const entry of entries) {
			const { name } = entry;
			if (SKIPPED_NAMES.has(name) || name === OUTPUT_MARKER) continue;
			const childFull = join(full, name);
			if (options.skip && isWithin(childFull, options.skip)) continue;
			const childPath = path ? `${path}/${name}` : name;
			if (isExcludedRel(childPath) || isExcludedFull(childFull)) continue;
			if (entry.isSymbolicLink()) {
				if (options.noSymlinks) {
					(options.onSymlink ?? options.onEscape)(childFull);
					continue;
				}
				const target = await linkTarget(childFull);
				if (
					target === undefined ||
					!isWithin(target, options.root) ||
					nextWithin.includes(target)
				) {
					options.onEscape(childFull);
					continue;
				}
				if (isExcludedFull(target)) continue;
				await visitAny(target, childPath, nextWithin);
			} else if (entry.isDirectory()) {
				await visitDir(childFull, childPath, nextWithin);
			} else if (entry.isFile()) {
				copies.push({ source: childFull, path: childPath });
			}
		}
	};
	const visitAny = async (full: string, path: string, within: readonly string[]): Promise<void> => {
		if (options.skip && isWithin(full, options.skip)) return;
		if (isExcludedRel(path) || isExcludedFull(full)) return;
		const info = await lstat(full);
		if (info.isSymbolicLink()) {
			if (options.noSymlinks) {
				(options.onSymlink ?? options.onEscape)(full);
				return;
			}
			const target = await linkTarget(full);
			if (target === undefined || !isWithin(target, options.root) || within.includes(target)) {
				options.onEscape(full);
				return;
			}
			if (isExcludedFull(target)) return;
			await visitAny(target, path, within);
		} else if (info.isDirectory()) {
			await visitDir(full, path, within);
		} else if (info.isFile()) {
			copies.push({ source: full, path });
		}
	};
	await visitAny(from, '', []);
	return copies;
}

const COPY_CONCURRENCY = 8;

/** Writes what `listCopy` listed below `to`. */
export async function copyListed(
	copies: ReadonlyArray<{ source: string; path: string }>,
	to: string
): Promise<void> {
	if (copies.length === 0) return;
	const dirs = new Set<string>();
	const targets = copies.map(({ source, path }) => {
		const target = join(to, path);
		dirs.add(dirname(target));
		return { source, target };
	});
	const dirResults = await Promise.allSettled(
		[...dirs].map((dir) => mkdir(dir, { recursive: true }))
	);
	for (const result of dirResults) {
		if (result.status === 'rejected') throw result.reason;
	}
	let cursor = 0;
	let failed = false;
	let firstError: unknown;
	const worker = async () => {
		while (!failed && cursor < targets.length) {
			const item = targets[cursor++];
			if (!item) break;
			try {
				await copyFile(item.source, item.target);
			} catch (error) {
				if (!failed) {
					failed = true;
					firstError = error;
				}
				break;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(COPY_CONCURRENCY, targets.length) }, worker));
	if (failed) throw firstError;
}

/** Whether a directory is absent, empty or one Loam's tools wrote, so replacing it loses nothing. */
export async function replaceable(directory: string): Promise<boolean> {
	if (!existsSync(directory)) return true;
	const names = await readdir(directory);
	return names.length === 0 || names.includes(OUTPUT_MARKER);
}
