/**
 * @fileoverview The disk behind `checkApp`'s map. A symbolic link is followed only while it stays inside
 * the root it was found under. The copies `app pack` and `deployment write` make, and the path checks, are
 * `@lushly-dev/loam-deployment`'s (#1780), re-exported here for the CLI's own modules.
 */

import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
	isWithin,
	linkTarget,
	normalizeSkillRelPath,
	parseManifestToml,
	SKILL_FILE_MAX_BYTES,
	SKIPPED_NAMES,
} from '@lushly-dev/loam-deployment';
import type { AppTree } from './file-rules.js';

export {
	copyListed,
	isWithin,
	listCopy,
	OUTPUT_MARKER,
	realish,
	replaceable,
} from '@lushly-dev/loam-deployment';

const slash = (path: string): string => path.split(sep).join('/');

/** Pre-scans the app's manifest (TOML or JSON) to identify declared `[[skills]]` roots for bounded reads. */
async function declaredSkillRoots(realRoot: string, manifestPath?: string): Promise<string[]> {
	const candidates = manifestPath ? [manifestPath] : ['loam-app.toml', 'app-manifest.json'];
	for (const rel of candidates) {
		const full = join(realRoot, rel);
		let text: string;
		try {
			const info = await lstat(full);
			if (info.isSymbolicLink() || !info.isFile() || info.size > 1_048_576) continue;
			text = await readFile(full, 'utf8');
		} catch {
			continue;
		}
		let parsed: unknown;
		if (rel.endsWith('.json')) {
			try {
				parsed = JSON.parse(text);
			} catch {
				return [];
			}
		} else {
			try {
				parsed = parseManifestToml(text);
			} catch {
				return [];
			}
		}
		const skills =
			parsed && typeof parsed === 'object' ? (parsed as { skills?: unknown }).skills : undefined;
		if (!Array.isArray(skills)) return [];
		const roots: string[] = [];
		for (const item of skills) {
			if (
				item &&
				typeof item === 'object' &&
				typeof (item as { path?: unknown }).path === 'string'
			) {
				const norm = normalizeSkillRelPath((item as { path: string }).path);
				if (norm) roots.push(norm);
			}
		}
		return roots;
	}
	return [];
}

/**
 * Reads an app's source as `checkApp` wants it. What a link outside the root names is listed, empty
 * and unread, since the rules ask only whether it exists. Files inside declared `[[skills]]` directories
 * are read with a bounded `<= 64 KiB` reader so oversized skill files never exhaust memory.
 */
export async function readAppTree(root: string, manifestPath?: string): Promise<AppTree> {
	const realRoot = await realpath(root);
	const files: Record<string, string> = {};
	const symlinks: Record<string, string> = {};
	const invalidUtf8 = new Set<string>();
	const fileSizes: Record<string, number> = {};
	const skillRoots = await declaredSkillRoots(realRoot, manifestPath);
	const isInSkillRoot = (relPath: string): boolean =>
		skillRoots.some((dir) => relPath === dir || relPath.startsWith(`${dir}/`));
	const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

	const readBoundedSkillFile = async (full: string, key: string): Promise<void> => {
		const info = await lstat(full);
		if (info.size > SKILL_FILE_MAX_BYTES) {
			fileSizes[key] = info.size;
			files[key] = '';
			return;
		}
		const flags =
			fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
		let handle: Awaited<ReturnType<typeof open>> | undefined;
		try {
			handle = await open(full, flags);
			const fstat = await handle.stat();
			if (fstat.size > SKILL_FILE_MAX_BYTES) {
				fileSizes[key] = fstat.size;
				files[key] = '';
				return;
			}
			const cap = SKILL_FILE_MAX_BYTES + 1;
			const buf = Buffer.allocUnsafe(cap);
			let offset = 0;
			while (offset < cap) {
				const { bytesRead } = await handle.read(buf, offset, cap - offset, offset);
				if (bytesRead === 0) break;
				offset += bytesRead;
			}
			fileSizes[key] = offset;
			if (offset > SKILL_FILE_MAX_BYTES) {
				files[key] = '';
				return;
			}
			const slice = buf.subarray(0, offset);
			try {
				files[key] = strictUtf8.decode(slice);
			} catch {
				invalidUtf8.add(key);
				files[key] = slice.toString('utf8');
			}
		} finally {
			await handle?.close().catch(() => {});
		}
	};

	const readStrict = async (full: string, key: string): Promise<void> => {
		if (isInSkillRoot(key)) {
			await readBoundedSkillFile(full, key);
			return;
		}
		const raw = await readFile(full);
		fileSizes[key] = raw.byteLength;
		try {
			files[key] = strictUtf8.decode(raw);
		} catch {
			invalidUtf8.add(key);
			files[key] = raw.toString('utf8');
		}
	};

	const walk = async (directory: string): Promise<void> => {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const full = join(directory, entry.name);
			const path = slash(relative(realRoot, full));
			if (entry.isSymbolicLink()) {
				const target = await linkTarget(full);
				if (target === undefined) {
					const written = await readlink(full);
					symlinks[path] = isAbsolute(written)
						? slash(relative(directory, written))
						: slash(written);
					continue;
				}
				symlinks[path] = slash(relative(directory, target));
				const fromRoot = slash(relative(realRoot, target));
				if (!isWithin(target, realRoot)) files[fromRoot] = '';
				else if (fromRoot.split('/').some((part) => SKIPPED_NAMES.has(part))) {
					if ((await stat(target)).isFile()) await readStrict(target, fromRoot);
					else files[fromRoot] = '';
				}
			} else if (entry.isDirectory()) {
				if (!SKIPPED_NAMES.has(entry.name)) await walk(full);
			} else if (entry.isFile()) {
				await readStrict(full, path);
			}
		}
	};
	await walk(realRoot);
	return { files, symlinks, invalidUtf8, fileSizes };
}
