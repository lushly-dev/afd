/**
 * @fileoverview Filesystem safety, symlink-free traversal, TOCTOU ancestor verification, and
 * deterministic SHA-256 hashing helpers for agent packs (phase 5 specification, 9.6, T42).
 * Runs ZERO code from any pack directory.
 */

import { createHash } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import { type FileHandle, lstat, open, opendir, realpath } from 'node:fs/promises';
import { join, parse, relative, resolve, sep } from 'node:path';
import { PACK_LIMITS_V1 } from '@lushly-dev/loam-manifest';
import { bundlePathProblem, foldBundlePath } from '@lushly-dev/loam-manifest/plugin';
import type { DeploymentFinding } from './deployment-analysis.js';

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ENCODER = new TextEncoder();

export const MAX_PACK_WALK_ENTRIES = 512;
export const MAX_PACK_DIR_DEPTH = 16;
export const SCRIPT_DIR_RE = /^(?:skills\/[^/]+\/)?scripts\//i;
export const SCRIPT_EXT_RE =
	/\.(sh|bash|zsh|js|mjs|cjs|ts|py|rb|ps1|bat|cmd|exe|dll|so|dylib|bin)$/i;

export const byteLength = (text: string): number => ENCODER.encode(text).length;
export const sha256 = (bytes: string | Buffer): string =>
	createHash('sha256').update(bytes).digest('hex');

export function packRefusal(
	key: string,
	message: string,
	suggestion = 'Fix the pack directory and re-run `loam pack check`.'
): DeploymentFinding {
	return { code: 'PACK_INVALID', key, message, suggestion };
}

export interface DirIdentity {
	path: string;
	dev: bigint;
	ino: bigint;
}

export interface VerifiedRoot {
	absRoot: string;
	rootReal: string;
	ancestors: readonly DirIdentity[];
}

export interface ScannedFile {
	relPath: string;
	bytes: Buffer;
	sha256: string;
	isScript: boolean;
}

/** macOS top-level OS symlinks (`/var` -> `/private/var`, `/tmp` -> `/private/tmp`, `/etc` -> `/private/etc`). */
function isMacOsRootSymlink(absPath: string): boolean {
	if (process.platform !== 'darwin') return false;
	return absPath === '/var' || absPath === '/tmp' || absPath === '/etc';
}

/** Re-verify that every directory in `chain` is still the exact same non-symlink directory (`dev`/`ino`). */
export async function verifyDirIdentities(chain: readonly DirIdentity[]): Promise<boolean> {
	for (const item of chain) {
		const st = await lstat(item.path, { bigint: true }).catch(() => undefined);
		if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
		if (st.dev !== item.dev || st.ino !== item.ino) return false;
	}
	return true;
}

/**
 * Verify NO symlink exists on the path to `absRoot` (checking every path component on the way,
 * skipping only macOS's top-level `/var`/`/tmp`/`/etc` OS symlinks so `os.tmpdir()` works),
 * and capture every ancestor directory's `(dev, ino)` identity plus `realpath(absRoot)` to guard
 * against ancestor symlink TOCTOU during traversal. Never leaks `absRoot` in `refusal.key`.
 */
export async function checkPathNoSymlinks(
	absRoot: string,
	relativeFrom: string | undefined,
	refusals: DeploymentFinding[]
): Promise<VerifiedRoot | undefined> {
	const ancestors: DirIdentity[] = [];
	const seenPaths = new Set<string>();

	const recordDir = (path: string, dev: bigint, ino: bigint) => {
		if (seenPaths.has(path)) return;
		seenPaths.add(path);
		ancestors.push({ path, dev, ino });
	};

	// First check relative chain from `relativeFrom` if provided
	if (relativeFrom !== undefined) {
		const rel = relative(resolve(relativeFrom), absRoot);
		if (rel && !rel.startsWith('..') && !parse(rel).root) {
			let cur = resolve(relativeFrom);
			for (const seg of rel.split(sep).filter(Boolean)) {
				cur = join(cur, seg);
				const st = await lstat(cur, { bigint: true }).catch(() => undefined);
				if (!st) {
					refusals.push(
						packRefusal(seg, `Pack path \`${seg}\` does not exist.`, 'Check the pack path.')
					);
					return undefined;
				}
				if (st.isSymbolicLink()) {
					refusals.push(
						packRefusal(
							seg,
							`Pack path passes through symbolic link \`${seg}\`.`,
							'Remove symbolic links on the path to the agent pack.'
						)
					);
					return undefined;
				}
				if (st.isDirectory()) recordDir(cur, st.dev, st.ino);
			}
		}
	}

	// Check every ancestor component from filesystem root down to `absRoot`
	const { root } = parse(absRoot);
	const parts = absRoot.slice(root.length).split(sep).filter(Boolean);
	let cur = root;
	for (const part of parts) {
		cur = join(cur, part);
		if (isMacOsRootSymlink(cur)) continue;
		const st = await lstat(cur, { bigint: true }).catch(() => undefined);
		if (!st) {
			refusals.push(
				packRefusal('.', 'The agent pack directory does not exist.', 'Check the directory path.')
			);
			return undefined;
		}
		if (st.isSymbolicLink()) {
			refusals.push(
				packRefusal(
					part,
					`Symbolic link \`${part}\` is not allowed on the path to an agent pack.`,
					'Point directly to a real directory without symbolic links.'
				)
			);
			return undefined;
		}
		if (st.isDirectory()) recordDir(cur, st.dev, st.ino);
	}

	const rootStat = await lstat(absRoot, { bigint: true }).catch(() => undefined);
	if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
		refusals.push(
			packRefusal(
				'.',
				'Agent pack path must be a regular directory (not a symlink or file).',
				'Pass a directory containing `pack.toml`, `pack-manifest.json`, or `SKILL.md`.'
			)
		);
		return undefined;
	}
	recordDir(absRoot, rootStat.dev, rootStat.ino);

	const rootReal = await realpath(absRoot).catch(() => undefined);
	if (!rootReal || !(await verifyDirIdentities(ancestors))) {
		refusals.push(
			packRefusal(
				'.',
				'Agent pack directory could not be verified as a stable real directory.',
				'Ensure no symbolic links or concurrent directory moves occur while checking the pack.'
			)
		);
		return undefined;
	}
	return { absRoot, rootReal, ancestors };
}

/**
 * Read a single regular file safely with `O_NOFOLLOW`, verifying `dev`/`ino`/`size` unchanged,
 * ancestor directory identities unchanged before and after read, and `realpath` matching `expectedRealPath`.
 */
export async function readRegularFileSafe(
	absPath: string,
	expected: { dev: bigint; ino: bigint; size: bigint },
	expectedRealPath: string,
	dirChain: readonly DirIdentity[]
): Promise<Buffer | undefined> {
	if (!(await verifyDirIdentities(dirChain))) return undefined;
	let handle: FileHandle;
	try {
		handle = await open(
			absPath,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
		);
	} catch {
		return undefined;
	}
	try {
		const st = await handle.stat({ bigint: true });
		if (
			!st.isFile() ||
			st.dev !== expected.dev ||
			st.ino !== expected.ino ||
			st.size !== expected.size
		) {
			return undefined;
		}
		const size = Number(st.size);
		const buf = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const { bytesRead } = await handle.read(buf, offset, size - offset, offset);
			if (bytesRead === 0) return undefined;
			offset += bytesRead;
		}
		// Check file did not grow past expected size
		const probe = Buffer.alloc(1);
		const extra = await handle.read(probe, 0, 1, size);
		if (extra.bytesRead !== 0) return undefined;

		// Re-verify ancestor directory identities and resolved realpath before accepting bytes (TOCTOU guard)
		const real = await realpath(absPath).catch(() => undefined);
		if (real !== expectedRealPath || !(await verifyDirIdentities(dirChain))) {
			return undefined;
		}
		return buf;
	} catch {
		return undefined;
	} finally {
		await handle.close();
	}
}

/**
 * Recursively walk `verifiedRoot`, refusing symlinks, ancestor swaps, non-regular files,
 * NFC/case collisions, bad paths, deep nesting, entry-count bombs, and over-budget trees.
 */
export async function walkPackFiles(
	verifiedRoot: VerifiedRoot,
	refusals: DeploymentFinding[],
	warnings: DeploymentFinding[]
): Promise<ScannedFile[]> {
	const { absRoot, rootReal, ancestors } = verifiedRoot;
	const files: ScannedFile[] = [];
	const foldedSeen = new Map<string, string>();
	let totalBytes = 0;
	let entriesVisited = 0;
	let budgetExceeded = false;

	async function visit(
		prefix: string,
		dirChain: readonly DirIdentity[],
		depth: number
	): Promise<void> {
		if (budgetExceeded) return;
		if (depth > MAX_PACK_DIR_DEPTH) {
			budgetExceeded = true;
			refusals.push(
				packRefusal(
					prefix || '.',
					`Pack directory nesting exceeds maximum depth of ${MAX_PACK_DIR_DEPTH}.`,
					`Keep directory nesting within ${MAX_PACK_DIR_DEPTH} levels.`
				)
			);
			return;
		}
		const dirPath = prefix === '' ? absRoot : join(absRoot, ...prefix.split('/'));
		const expectedDirReal = prefix === '' ? rootReal : join(rootReal, ...prefix.split('/'));
		const actualDirReal = await realpath(dirPath).catch(() => undefined);
		if (actualDirReal !== expectedDirReal || !(await verifyDirIdentities(dirChain))) {
			budgetExceeded = true;
			refusals.push(
				packRefusal(
					prefix || '.',
					`Directory \`${prefix || '.'}\` changed or resolved outside the pack root while scanning.`,
					'Remove symbolic links and avoid modifying the pack directory during inspection.'
				)
			);
			return;
		}

		const dir = await opendir(dirPath).catch(() => undefined);
		if (!dir) {
			budgetExceeded = true;
			refusals.push(packRefusal(prefix || '.', `Could not read directory \`${prefix || '.'}\`.`));
			return;
		}
		const entries: Dirent[] = [];
		try {
			for (;;) {
				let entry: Dirent | null;
				try {
					entry = await dir.read();
				} catch {
					budgetExceeded = true;
					refusals.push(
						packRefusal(prefix || '.', `Could not read directory \`${prefix || '.'}\`.`)
					);
					return;
				}
				if (entry === null) break;
				entriesVisited += 1;
				if (entriesVisited > MAX_PACK_WALK_ENTRIES) {
					budgetExceeded = true;
					refusals.push(
						packRefusal(
							prefix || '.',
							`Pack exceeds the maximum of ${MAX_PACK_WALK_ENTRIES} directory entries.`,
							`Keep at most ${MAX_PACK_WALK_ENTRIES} total files and directories in the pack.`
						)
					);
					return;
				}
				entries.push(entry);
			}
		} finally {
			await dir.close().catch(() => {});
		}
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

		for (const entry of entries) {
			if (budgetExceeded) break;
			const relPath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
			const absPath = join(absRoot, ...relPath.split('/'));
			const expectedReal = join(rootReal, ...relPath.split('/'));

			// NFC check on every segment
			if (entry.name !== entry.name.normalize('NFC')) {
				refusals.push(
					packRefusal(
						relPath,
						`Path segment \`${entry.name}\` is not Unicode NFC normalized.`,
						'Rename the file or directory using NFC Unicode normalization.'
					)
				);
				continue;
			}

			// Windows reserved names, control chars, forbidden chars, etc.
			const pathProb = bundlePathProblem(relPath);
			if (pathProb) {
				refusals.push(
					packRefusal(
						relPath,
						`Path \`${relPath}\` ${pathProb}.`,
						'Rename the file or directory to a portable, non-reserved name.'
					)
				);
				continue;
			}

			// Case-collision & NFC-collision check across all files and directories
			const folded = foldBundlePath(relPath);
			const existing = foldedSeen.get(folded);
			if (existing !== undefined) {
				refusals.push(
					packRefusal(
						relPath,
						`Path \`${relPath}\` collides case-insensitively with \`${existing}\`.`,
						'Remove or rename one of the colliding paths.'
					)
				);
				continue;
			}
			foldedSeen.set(folded, relPath);

			if (entry.isSymbolicLink()) {
				refusals.push(
					packRefusal(
						relPath,
						`Symbolic link \`${relPath}\` is not allowed inside an agent pack.`,
						'Replace or remove the symbolic link; packs hold regular files only.'
					)
				);
				continue;
			}
			const st = await lstat(absPath, { bigint: true }).catch(() => undefined);
			if (!st || st.isSymbolicLink()) {
				refusals.push(
					packRefusal(
						relPath,
						`\`${relPath}\` is a symbolic link or disappeared while scanning.`,
						'Ensure all pack entries are stable regular files or directories.'
					)
				);
				continue;
			}
			if (entry.isDirectory()) {
				if (!st.isDirectory()) {
					refusals.push(packRefusal(relPath, `\`${relPath}\` changed type while scanning.`));
					continue;
				}
				const nextChain: DirIdentity[] = [...dirChain, { path: absPath, dev: st.dev, ino: st.ino }];
				await visit(relPath, nextChain, depth + 1);
				continue;
			}
			if (!entry.isFile() || !st.isFile()) {
				refusals.push(
					packRefusal(
						relPath,
						`\`${relPath}\` is not a regular file.`,
						'Remove sockets, FIFOs, or device files from the pack directory.'
					)
				);
				continue;
			}

			const size = Number(st.size);
			if (files.length + 1 > PACK_LIMITS_V1.maxFiles) {
				budgetExceeded = true;
				refusals.push(
					packRefusal(
						relPath,
						`Pack exceeds the maximum of ${PACK_LIMITS_V1.maxFiles} files.`,
						`Keep at most ${PACK_LIMITS_V1.maxFiles} files in the pack directory.`
					)
				);
				break;
			}
			if (totalBytes + size > PACK_LIMITS_V1.maxTotalBytes) {
				budgetExceeded = true;
				refusals.push(
					packRefusal(
						relPath,
						`Pack exceeds the maximum total size of ${PACK_LIMITS_V1.maxTotalBytes} bytes (1 MiB).`,
						'Reduce pack file sizes so the total stays within 1 MiB.'
					)
				);
				break;
			}
			totalBytes += size;
			const bytes = await readRegularFileSafe(absPath, st, expectedReal, dirChain);
			if (!bytes) {
				refusals.push(
					packRefusal(
						relPath,
						`Could not read \`${relPath}\` as a regular file without following links.`
					)
				);
				continue;
			}
			const isScript = SCRIPT_DIR_RE.test(relPath);
			if (isScript) {
				warnings.push({
					code: 'PACK_SCRIPT_IGNORED',
					key: relPath,
					message: `Script/binary \`${relPath}\` is ignored and non-executable in Loam agent packs.`,
					suggestion: 'Remove unused scripts or rely on declared app commands instead.',
				});
			}
			files.push({ relPath, bytes, sha256: sha256(bytes), isScript });
		}
	}

	await visit('', ancestors, 0);
	return files;
}

/** Deterministic SHA-256 digest over sorted file paths + raw file bytes. */
export function computePackDigest(
	files: ReadonlyArray<{ relPath: string; sha256: string }>
): string {
	const lines = [...files]
		.sort((a, b) => Buffer.compare(Buffer.from(a.relPath, 'utf8'), Buffer.from(b.relPath, 'utf8')))
		.map(({ relPath, sha256: digest }) => `${digest}  ${relPath}\n`);
	return sha256(lines.join(''));
}

export function decodeUtf8Strict(
	file: ScannedFile,
	refusals: DeploymentFinding[]
): string | undefined {
	try {
		return UTF8.decode(file.bytes);
	} catch {
		refusals.push(
			packRefusal(
				file.relPath,
				`\`${file.relPath}\` is not valid UTF-8.`,
				'Save the file as strict UTF-8 without invalid byte sequences.'
			)
		);
		return undefined;
	}
}
