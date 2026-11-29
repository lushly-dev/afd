/**
 * @fileoverview The disk behind `checkApp`'s map. A symbolic link is followed only while it stays inside
 * the root it was found under. The copies `app pack` and `deployment write` make, and the path checks, are
 * `@lushly-dev/loam-deployment`'s (#1780), re-exported here for the CLI's own modules.
 */

import { readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { isWithin, linkTarget, SKIPPED_NAMES } from '@lushly-dev/loam-deployment';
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

/**
 * Reads an app's source as `checkApp` wants it. What a link outside the root names is listed, empty
 * and unread, since the rules ask only whether it exists.
 */
export async function readAppTree(root: string): Promise<AppTree> {
	const realRoot = await realpath(root);
	const files: Record<string, string> = {};
	const symlinks: Record<string, string> = {};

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
					files[fromRoot] = (await stat(target)).isFile() ? await readFile(target, 'utf8') : '';
				}
			} else if (entry.isDirectory()) {
				if (!SKIPPED_NAMES.has(entry.name)) await walk(full);
			} else if (entry.isFile()) {
				files[path] = await readFile(full, 'utf8');
			}
		}
	};
	await walk(realRoot);
	return { files, symlinks };
}
