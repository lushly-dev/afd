/**
 * The largest semver bump the pending release fragments give each npm package. Shared by the
 * gates that ask whether a change is released at the level it needs (#4145, #4146).
 */
import { loadInventory, parseFragments } from './control.mjs';

const RANK = { patch: 1, minor: 2, major: 3 };

/**
 * @param {Set<string> | null} only the fragment paths (repo-relative, as git prints them) to count,
 *   such as the ones a branch adds; null counts every pending fragment
 * @returns {Map<string, 'patch' | 'minor' | 'major'>} package name to its largest pending bump
 */
export function fragmentBumps(root, inventory = loadInventory(root), only = null) {
	const bumps = new Map();
	for (const fragment of parseFragments(root, inventory)) {
		if (fragment.protocol !== 'npm-changesets') continue;
		if (only && !only.has(fragment.file)) continue;
		for (const { name, type } of fragment.packages) {
			const have = bumps.get(name);
			if (!have || RANK[type] > RANK[have]) bumps.set(name, type);
		}
	}
	return bumps;
}
