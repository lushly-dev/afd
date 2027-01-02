/**
 * Ranges a pending major would break (#3089).
 *
 * The version step does not move an explicit range on the afd-npm fixed group in the manifests
 * outside it (3.0.0 left `workspace:^2.2.0` in five Specimen and Violet manifests). When a major
 * changeset for the group is pending, such a range is satisfied today and fails after the version
 * step, and the version pull request's `pnpm install --frozen-lockfile` then fails with
 * ERR_PNPM_OUTDATED_LOCKFILE. This finds those ranges before the changeset lands. `workspace:*`,
 * `workspace:^` and `workspace:~` always resolve to the workspace version and are left alone.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';
import { DEFAULT_ROOTS, parseFragments, readDistribution } from './control.mjs';

const FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.venv', 'out']);

/**
 * Every package.json at the root and under the roots the release inventory walks, plus `spec`, a
 * workspace package outside them, as repository-relative paths.
 */
function manifests(root, inventory) {
	const found = existsSync(join(root, 'package.json')) ? ['package.json'] : [];
	const walk = (dir) => {
		const full = join(root, dir);
		if (!existsSync(full)) return;
		for (const item of readdirSync(full, { withFileTypes: true })) {
			if (SKIP.has(item.name) || item.isSymbolicLink()) continue;
			const file = `${dir}/${item.name}`;
			if (item.isDirectory()) walk(file);
			else if (item.name === 'package.json') found.push(file);
		}
	};
	for (const dir of new Set([...DEFAULT_ROOTS, ...(inventory.roots ?? []), 'spec'])) walk(dir);
	return found.sort();
}

/**
 * The next major of the afd-npm fixed group when a pending fragment asks for one, and each
 * manifest range on a group member that the current version satisfies and the next does not.
 *
 * @returns {{ current: string, next: string | null, broken: Array<{ manifest: string, field: string, name: string, range: string, suggestion: string }> }}
 */
export function pendingMajorRanges(root, inventory) {
	const group = inventory.units.find((unit) => unit.id === 'afd-npm' && unit.fixed);
	if (!group) return { current: null, next: null, broken: [] };
	const members = new Set(group.distributions.map((entry) => entry.name));
	const current = readDistribution(root, group.distributions[0]).version;
	const major = parseFragments(root, inventory).some((fragment) =>
		fragment.packages.some(({ name, type }) => members.has(name) && type === 'major')
	);
	const next = major ? semver.inc(current, 'major') : null;
	const broken = [];
	if (!next) return { current, next, broken };
	for (const manifest of manifests(root, inventory)) {
		let json;
		try {
			json = JSON.parse(readFileSync(join(root, manifest), 'utf8'));
		} catch (error) {
			throw new Error(`${manifest}: cannot read or parse manifest (${error.message})`, {
				cause: error,
			});
		}
		if (!json || typeof json !== 'object' || Array.isArray(json))
			throw new Error(`${manifest}: manifest must be a JSON object`);
		// Changesets rewrites the group's own internal ranges in the version step.
		if (members.has(json.name)) continue;
		for (const field of FIELDS) {
			for (const [name, spec] of Object.entries(json[field] ?? {})) {
				if (!members.has(name) || typeof spec !== 'string') continue;
				const workspace = spec.startsWith('workspace:');
				const range = workspace ? spec.slice('workspace:'.length) : spec;
				// `workspace:*`, `workspace:^` and `workspace:~` follow the version step.
				if (['', '*', '^', '~'].includes(range) || !semver.validRange(range)) continue;
				const admits = (version) => semver.satisfies(version, range, { includePrerelease: true });
				if (!admits(current) || admits(next)) continue;
				broken.push({
					manifest,
					field,
					name,
					range: spec,
					suggestion: `${spec} || ^${next}`,
				});
			}
		}
	}
	return { current, next, broken };
}
