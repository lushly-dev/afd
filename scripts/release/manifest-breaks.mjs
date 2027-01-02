#!/usr/bin/env node
/**
 * Breaking manifest changes need a breaking fragment, at pull request time (#4145).
 *
 * afd-npm 3.0.0 came from one manifest change: `zod` moved from `dependencies` to
 * `peerDependencies` (#2645). Manifest breaks are decidable from the diff, so this compares each
 * published package's `package.json` with the merge base and fails when one of these comes
 * without a breaking fragment that this change adds (below):
 *
 * - a `peerDependencies` entry added (an optional one, per `peerDependenciesMeta`, is not), an
 *   optional peer made required, or a peer's range narrowed so that a version the old range
 *   admitted is refused;
 * - a dependency moved from `dependencies` to `peerDependencies`;
 * - `engines.node` raised (narrowed);
 * - an `exports` subpath or condition removed, or an `exports` map added where there was none;
 * - `main`, `module` or `types` (`typings`) removed, or a `bin` command removed or renamed;
 * - `type` changed between `module` and `commonjs`.
 *
 * A breaking bump is one whose next version the caret range of the base version refuses: `major`,
 * or `minor` too on a 0.x line that is not a prerelease (`0.3.0` to `0.4.0`); on a prerelease such
 * as `0.3.0-preview.8` a minor gives `0.3.0`, which `^0.3.0-preview.8` still admits. In a
 * Changesets fixed group a breaking fragment for any member moves every member, so it counts. The
 * change must add the record: it counts when the changed fragments give the package (or its group)
 * more breaking entries than the same files did at the base, so a fragment already pending there
 * records an earlier change and renaming it records nothing new (a copy left beside it is a
 * second fragment, a second changelog entry, so it counts). A version line that no bump leaves (`4.0.0-preview.0`: every bump gives `4.0.0`) asks for `major`. A version pull
 * request has consumed its fragments, so a version that already left the range counts as the bump.
 *
 * The packages are the admitted npm distributions in `scripts/release/inventory.json`, so a new
 * package is covered the day it is listed. A package absent at the base is new and has nothing to
 * break. The base is the merge base with `AFD_BASE`, `origin/main` or `main`, as in
 * scripts/check-doc-lines.mjs; one that cannot be read fails under CI and is a note elsewhere.
 *
 * Usage: node scripts/release/manifest-breaks.mjs [--json]
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { loadInventory, parseFragments, safePath } from './control.mjs';

/** Resolves a peer or engine range for comparison; null when it cannot be read as semver. */
export function resolveRange(spec, name, versionOf = () => null) {
	if (spec === undefined) return '*';
	if (typeof spec !== 'string') return null;
	let range = spec.trim();
	if (range.startsWith('workspace:')) {
		range = range.slice('workspace:'.length);
		if (['^', '~', '*'].includes(range)) {
			const version = versionOf(name);
			if (!version) return null;
			range = range === '*' ? version : `${range}${version}`;
		}
	}
	if (range.startsWith('npm:')) range = range.slice(range.lastIndexOf('@') + 1);
	// semver reads an empty range as `*`; an empty spec says nothing, so it cannot be compared.
	if (!range.trim()) return null;
	return semver.validRange(range, { loose: false }) ? range : null;
}

const hasPrerelease = (before, after) =>
	[before, after].some((range) => /\d+\.\d+\.\d+-[0-9A-Za-z]/.test(range));

const isDynamicWorkspaceRange = (spec) =>
	typeof spec === 'string' && /^workspace:[\^~*]$/.test(spec.trim());

function rangesIntersect(before, after) {
	return semver.intersects(before, after, {
		includePrerelease: hasPrerelease(before, after),
	});
}

/** True when `after` refuses a version `before` admitted, or when either cannot be compared. */
export function narrowed(before, after) {
	if (before === after) return false;
	if (before === null || after === null) return true;
	// Only a range that names a prerelease admits prereleases; otherwise `^1` and `^1.0.0` differ.
	// (semver's own `<2.0.0-0` upper bounds are not read: only a version the range was written with.)
	return !semver.subset(before, after, { includePrerelease: hasPrerelease(before, after) });
}

/** Every exported subpath and condition as a leaf key; null when there is no `exports` field. */
export function exportKeys(exportsField) {
	if (exportsField === undefined || exportsField === null) return null;
	const keys = new Set();
	const walk = (value, path) => {
		if (value === null) return; // an explicitly blocked target exports nothing
		if (typeof value === 'string' || Array.isArray(value)) {
			keys.add(path);
			return;
		}
		if (typeof value !== 'object') return;
		for (const [condition, target] of Object.entries(value)) walk(target, `${path} > ${condition}`);
	};
	const root =
		typeof exportsField === 'object' &&
		!Array.isArray(exportsField) &&
		Object.keys(exportsField).some((key) => key.startsWith('.'))
			? exportsField
			: { '.': exportsField };
	for (const [subpath, target] of Object.entries(root)) walk(target, subpath);
	return keys;
}

function bins(manifest) {
	if (typeof manifest.bin === 'string')
		return { [String(manifest.name ?? '').replace(/^@[^/]+\//, '')]: manifest.bin };
	return manifest.bin && typeof manifest.bin === 'object' ? manifest.bin : {};
}

const optional = (manifest, name) => manifest.peerDependenciesMeta?.[name]?.optional === true;
const present = (value) => typeof value === 'string' && value.trim() !== '';

/**
 * The breaking changes from `before` to `after`, each `{ field, change }`. `versionOf(name, side)`
 * gives a workspace package's version on that side, to read `workspace:^`-style ranges.
 */
export function manifestBreaks(before, after, versionOf = () => null) {
	const breaks = [];
	const add = (field, change) => breaks.push({ field, change });
	const beforePeers = before.peerDependencies ?? {};
	const afterPeers = after.peerDependencies ?? {};
	for (const [name, spec] of Object.entries(afterPeers)) {
		const field = `peerDependencies.${name}`;
		if (!(name in beforePeers)) {
			if (before.dependencies && name in before.dependencies)
				add(field, `moved from dependencies to peerDependencies (${spec})`);
			else if (!optional(after, name)) add(field, `required peer added (${spec})`);
			continue;
		}
		if (optional(before, name) && !optional(after, name))
			add(field, `optional peer made required (${spec})`);
		const oldSpec = beforePeers[name];
		const dynamicWorkspace = oldSpec === spec && isDynamicWorkspaceRange(spec);
		if (oldSpec === spec && !dynamicWorkspace) continue;
		const old = resolveRange(oldSpec, name, (n) => versionOf(n, 'before'));
		const now = resolveRange(spec, name, (n) => versionOf(n, 'after'));
		// Routine minor/patch version PRs keep `workspace:^` within the same major line
		// (`^2.5.0` -> `^2.6.0`), so unchanged dynamic workspace peers break only when the
		// resolved ranges no longer intersect (e.g. across a major bump) or only one side
		// resolves.
		const isBreaking = dynamicWorkspace
			? old !== now && (old === null || now === null || !rangesIntersect(old, now))
			: narrowed(old, now);
		if (isBreaking)
			add(
				field,
				old === null || now === null
					? dynamicWorkspace
						? `resolved range for ${spec} changed from ${old ?? '(unknown)'} to ${now ?? '(unknown)'}, which cannot be compared`
						: `range changed from ${oldSpec} to ${spec}, which cannot be compared`
					: dynamicWorkspace
						? `range narrowed from ${oldSpec} (${old}) to ${spec} (${now})`
						: `range narrowed from ${oldSpec} to ${spec}`
			);
	}
	const oldEngine = before.engines?.node;
	const newEngine = after.engines?.node;
	if (oldEngine !== newEngine) {
		const old = resolveRange(oldEngine, 'node');
		const now = resolveRange(newEngine, 'node');
		if (narrowed(old, now))
			add('engines.node', `raised from ${oldEngine ?? '(none)'} to ${newEngine}`);
	}
	const oldExports = exportKeys(before.exports);
	const newExports = exportKeys(after.exports);
	if (oldExports === null && newExports !== null)
		add('exports', 'exports map added, which blocks every path it does not list');
	// A target that became a conditions object still resolves for every importer when it keeps
	// `default`, which matches whatever the bare target matched.
	for (const key of oldExports ?? [])
		if (!newExports?.has(key) && !newExports?.has(`${key} > default`))
			add('exports', `"${key}" removed`);
	for (const field of ['main', 'module'])
		if (present(before[field]) && !present(after[field])) add(field, `removed (${before[field]})`);
	const oldTypes = before.types ?? before.typings;
	if (present(oldTypes) && !present(after.types ?? after.typings))
		add('types', `removed (${oldTypes})`);
	const newBins = bins(after);
	for (const command of Object.keys(bins(before)))
		if (!(command in newBins)) add('bin', `command "${command}" removed or renamed`);
	const oldType = before.type ?? 'commonjs';
	const newType = after.type ?? 'commonjs';
	if (oldType !== newType) add('type', `changed from ${oldType} to ${newType}`);
	return breaks;
}

const leavesCaret = (version, next) =>
	!semver.satisfies(next, `^${version}`, { includePrerelease: true });

/** The bump types whose next version `^version` refuses: the ones that record a break. */
export function breakingBumps(version) {
	if (!semver.valid(version)) return ['major'];
	const bumps = ['patch', 'minor', 'major'].filter((type) =>
		leavesCaret(version, semver.inc(version, type))
	);
	return bumps.length ? bumps : ['major'];
}

/** True when the version itself already left the base's caret range (a version pull request). */
export function versionCrossed(before, after) {
	if (!semver.valid(before) || !semver.valid(after)) return false;
	return semver.gt(after, before) && leavesCaret(before, after);
}

/** The bump each package name gets in a fragment's front matter (npm-changesets form). */
function fragmentBumps(text) {
	const bumps = new Map();
	const match = text.match(/^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/);
	for (const line of (match?.[1] ?? '').split(/\r?\n/)) {
		const item = line.match(/^["']?([^"':\s]+)["']?:\s*(patch|minor|major)\s*$/);
		if (item) bumps.set(item[1], item[2]);
	}
	return bumps;
}

/**
 * Compares every admitted npm distribution's manifest with `readBase(path)`: the file's text at the
 * base, null when it is absent there, and a throw when it cannot be read. `unchanged(path)`, when
 * given, names a file identical at the base, which then is not read twice; `changedAtBase(dir)`
 * lists the files under `dir` at the base that this change modifies or deletes. Returns
 * `{ checked, failures }`, each failure naming the manifest, field and the fragment that is missing.
 */
export function checkManifestBreaks({
	root,
	inventory = loadInventory(root),
	readBase,
	unchanged = () => false,
	changedAtBase = () => [],
}) {
	const units = inventory.units.filter(
		(unit) => unit.state === 'admitted' && unit.protocol === 'npm-changesets'
	);
	const groupOf = new Map();
	const entries = units.flatMap((unit) => {
		const published = unit.distributions.filter(
			(entry) => entry.registry === 'npm' && entry.format === 'npm' && entry.private !== true
		);
		for (const entry of published)
			groupOf.set(entry.name, unit.fixed ? published.map(({ name }) => name) : [entry.name]);
		return published;
	});
	if (!entries.length)
		return {
			checked: [],
			failures: ['no admitted npm distribution in scripts/release/inventory.json to compare'],
		};
	const failures = [];
	const pairs = [];
	for (const entry of entries) {
		let after;
		try {
			after = JSON.parse(readFileSync(safePath(root, entry.manifest), 'utf8'));
		} catch (error) {
			failures.push(`${entry.manifest}: the published manifest cannot be read (${error.message})`);
			continue;
		}
		if (after.private === true) continue;
		if (unchanged(entry.manifest)) {
			pairs.push({ entry, before: after, after });
			continue;
		}
		const text = readBase(entry.manifest);
		if (text === null) continue; // new at this change: nothing published to break
		let before;
		try {
			before = JSON.parse(text);
		} catch (error) {
			failures.push(`${entry.manifest}: the base manifest is not JSON (${error.message})`);
			continue;
		}
		pairs.push({ entry, before, after });
	}
	if (!pairs.length && !failures.length)
		failures.push(
			`none of the ${entries.length} admitted npm manifests was found at the merge base, so nothing was compared`
		);
	const versions = {
		before: new Map(pairs.map(({ before }) => [before.name, before.version])),
		after: new Map(pairs.map(({ after }) => [after.name, after.version])),
	};
	const versionOf = (name, side) => versions[side].get(name) ?? null;
	// The bumps the changed fragments give, and those the changed or deleted files gave at the base.
	const now = parseFragments(root, inventory)
		.filter((fragment) => !unchanged(fragment.file))
		.flatMap((fragment) => fragment.packages);
	const was = (inventory.storages ?? [{ path: '.changeset', protocol: 'npm-changesets' }])
		.filter((storage) => storage.protocol === 'npm-changesets')
		.flatMap((storage) => changedAtBase(`${storage.path}/`))
		.flatMap((file) => {
			const text = readBase(file);
			return text === null ? [] : [...fragmentBumps(text)].map(([name, type]) => ({ name, type }));
		});
	const count = (list, group, bumps) =>
		list.filter(({ name, type }) => group.includes(name) && bumps.includes(type)).length;
	for (const { entry, before, after } of pairs) {
		const breaks = manifestBreaks(before, after, versionOf);
		if (!breaks.length) continue;
		if (versionCrossed(before.version, after.version)) continue;
		const bumps = breakingBumps(before.version);
		const group = groupOf.get(entry.name);
		if (count(now, group, bumps) > count(was, group, bumps)) continue;
		const wanted = bumps.map((type) => `"${type}"`).join(' or ');
		const who =
			group.length > 1 ? `"${entry.name}" (or another of its fixed group)` : `"${entry.name}"`;
		for (const { field, change } of breaks)
			failures.push(
				`${entry.manifest}: ${field}: ${change}. This breaks ${entry.name}'s consumers, and this change adds no ${wanted} fragment for ${who} in .changeset/; add one, or undo the change. A \`major\` fragment lands only while the unit's major window is open, which is the owner's decision (docs/operations/platform-releases.md#major-windows).`
			);
	}
	return { checked: pairs.map(({ entry }) => entry.manifest), failures };
}

/**
 * The merge base, a reader for files at it and the files unchanged since, or `{ unread }` with the
 * reason. Absence is read from the base's tree, so a blob that cannot be fetched (in a partial
 * clone) throws instead of passing for a file that is not there.
 */
export function resolveBase(cwd) {
	const git = (args) =>
		execFileSync('git', args, {
			cwd,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 256 * 1024 * 1024,
		});
	const named = process.env.AFD_BASE && !/^0+$/.test(process.env.AFD_BASE);
	const refs = [named ? process.env.AFD_BASE : null, 'origin/main', 'main'].filter(Boolean);
	for (const ref of refs) {
		let base;
		try {
			base = git(['merge-base', ref, 'HEAD']).trim();
		} catch {
			// CI names the base it means; falling back to origin/main there could compare main with itself.
			if (named && ref === process.env.AFD_BASE && process.env.CI)
				return { unread: `AFD_BASE ${ref} has no merge base with HEAD` };
			continue;
		}
		const present = new Set(git(['ls-tree', '-r', '--name-only', '-z', base]).split('\0'));
		// --no-renames: a renamed file is listed under both paths, and no blob is fetched to pair them.
		const changed = new Set(git(['diff', '--no-renames', '--name-only', '-z', base]).split('\0'));
		return {
			base,
			readBase: (path) => (present.has(path) ? git(['show', `${base}:${path}`]) : null),
			unchanged: (path) => present.has(path) && !changed.has(path),
			changedAtBase: (dir) =>
				[...present].filter((path) => path.startsWith(dir) && changed.has(path)),
		};
	}
	return { unread: `none of ${refs.join(', ')} has a merge base with HEAD` };
}

function main() {
	let root;
	try {
		root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
	} catch {
		root = resolve(join(fileURLToPath(import.meta.url), '..', '..', '..'));
	}
	const json = process.argv.includes('--json');
	let found;
	try {
		found = resolveBase(root);
	} catch (error) {
		console.error(`manifest-breaks: the merge base cannot be read: ${error.message}`);
		process.exitCode = 1;
		return;
	}
	if (found.unread) {
		const note = `manifests were not compared with their merge base: ${found.unread}`;
		if (process.env.CI) {
			console.error(`manifest-breaks: ${note}`);
			process.exitCode = 1;
		} else console.log(`manifest-breaks: note: ${note}`);
		return;
	}
	let result;
	try {
		result = checkManifestBreaks({
			root,
			readBase: found.readBase,
			unchanged: found.unchanged,
			changedAtBase: found.changedAtBase,
		});
	} catch (error) {
		console.error(`manifest-breaks: ${error.message}`);
		process.exitCode = 1;
		return;
	}
	if (json) console.log(JSON.stringify({ base: found.base, ...result }, null, 2));
	if (result.failures.length) {
		for (const failure of result.failures) console.error(`manifest-breaks: ${failure}`);
		process.exitCode = 1;
	} else if (!json)
		console.log(
			`manifest-breaks: ${result.checked.length} published manifests compared with ${found.base.slice(0, 8)}; no unrecorded break`
		);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
