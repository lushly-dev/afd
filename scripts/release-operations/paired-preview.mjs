/**
 * Offline only. Compare a trusted, independently reviewed proposal to a source checkout
 * and a proposed child commit in a second checkout. No CLI, registry, App or write path.
 * The caller supplies the compatibility baseline and the review from outside both trees.
 * A match is evidence for review, never authority to release.
 *
 * The checks that read only the source (`planPair`, `resolvePair`, `checkVersion`, `checkPeer`,
 * `checkCompatibility`) each take `attempt`. The selector's throws at the first refusal; the dry
 * run (`scripts/release-paired-preview.mjs`) passes one that collects every refusal instead.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import semver from 'semver';
import { generateReport, reportPath, reportTargets } from '../release/api-report.mjs';
import {
	classifyChanges,
	compareReports,
	inside,
	parseReport,
	VIOLET_PACKAGE,
} from '../release/api-report-diff.mjs';
import {
	assertChannelVersions,
	loadInventory,
	parseFragments,
	releaseChannel,
	safePath,
} from '../release/control.mjs';
import { checkMajorWindows } from '../release/major-windows.mjs';
import { manifestBreaks } from '../release/manifest-breaks.mjs';
import { manifestShape, PROVENANCE_FAMILIES } from '../release/provenance.mjs';
import { selectRelease } from '../release-control.mjs';
import { intentFile, readIntent } from './intent.mjs';
import { expect, git as plainGit } from './paired-approval.mjs';
import { hash, json } from './shared.mjs';

// Use the planner and config parser installed with the pinned Changesets CLI.
const cli = createRequire(createRequire(import.meta.url).resolve('@changesets/cli/package.json'));
const { assembleReleasePlan } = cli('@changesets/assemble-release-plan');
const { validateConfig } = cli('@changesets/config');
const { parseChangesetFile } = createRequire(cli.resolve('@changesets/read'))('@changesets/parse');
const { getPackagesSync } = cli('@manypkg/get-packages');

const provenance = `${PROVENANCE_FAMILIES['fast-af'].directory}/adaptations.json`;
export const units = ['fast-element', 'violet-elements'];
const fast = '@lushly-dev/fast-element';
const names = [fast, VIOLET_PACKAGE];
const shared = '.changeset/violet-data-grid-virtualization-perf.md';
export const channel = { route: 'npm-prerelease', distTag: 'preview' };
const git = (root, ...args) => plainGit(root, ['--no-optional-locks', ...args]);
const read = (root, file) => readFileSync(safePath(root, file), 'utf8');
const strict = (_subject, check) => check();
function exact(actual, expected, reason) {
	expect(isDeepStrictEqual(actual, expected), reason);
}
export function cleanHead(root) {
	// At the top level Git prints only a newline. Never trim a caller's pathname.
	exact(git(root, 'rev-parse', '--show-prefix'), '\n', 'expected a checkout root');
	expect(!git(root, 'status', '--porcelain', '--untracked-files=all'), 'dirty checkout');
	return git(root, 'rev-parse', 'HEAD').trim();
}

/**
 * The pair's fragments and versions as the source has them, whether or not they may be released.
 * What cannot be read is refused already by the selection, or here by name. `unread` says that no
 * fragment could be parsed.
 */
function sourcePlan(root, inventory, attempt) {
	const distributions = units.flatMap((id) =>
		inventory.units
			.find((unit) => unit.id === id)
			.distributions.flatMap((dist) => {
				const manifest = attempt(dist.name, () => json(safePath(root, dist.manifest)));
				return manifest ? [{ ...dist, unit: id, version: manifest.version }] : [];
			})
	);
	try {
		const fragments = parseFragments(root, inventory).filter((fragment) =>
			fragment.units.some((unit) => units.includes(unit))
		);
		return { fragments, distributions };
	} catch {
		return { fragments: [], distributions, unread: true };
	}
}

/** The bump a package gets, or its own fragments ask for when no version plan could be made. */
function bumpOf({ fragments }, releases, name) {
	const release = releases.find((entry) => entry.name === name);
	const types = fragments.flatMap(({ packages }) =>
		packages.filter((entry) => entry.name === name).map(({ type }) => type)
	);
	return release?.type ?? ['major', 'minor', 'patch'].find((type) => types.includes(type));
}

/** Admission, holds, channel, exact ownership and each version's origin, from the source alone. */
export function planPair(root, revision, attempt = strict) {
	const inventory = loadInventory(root);
	attempt('major windows', () => {
		const holds = checkMajorWindows({
			root,
			inventory,
			fragments: parseFragments(root, inventory),
		});
		expect(!holds.length, `major window hold: ${holds.map(({ message }) => message).join('; ')}`);
	});
	attempt('channel', () => exact(releaseChannel(inventory, units), channel, 'wrong channel'));
	const select = () => selectRelease({ root, selectedUnits: units, route: channel.route });
	const selected = attempt('selection', select);
	// Only a dry run gets past a failed selection, to report what else it can.
	const plan = selected ?? attempt('source', () => sourcePlan(root, inventory, attempt));
	if (!plan) return { inventory };
	attempt('selection', () =>
		exact(
			plan.distributions.map(({ unit, name }) => [unit, name]),
			units.map((id, i) => [id, names[i]]),
			'wrong package ownership'
		)
	);
	attempt('channel', () => assertChannelVersions(plan.distributions, channel));
	const baseline = Object.fromEntries(
		plan.distributions.map((dist) => [
			dist.unit,
			attempt(dist.name, () => versionOrigin(root, revision, dist)),
		])
	);
	return { inventory, plan, baseline, selected: Boolean(selected) };
}

/** The versions Changesets would write for these fragments over the whole workspace graph. */
export function resolvePair(root, plan, inventory, attempt = strict) {
	const changesets = plan.fragments.map(({ file, packages }) => {
		attempt(file, () => {
			expect(/^\.changeset\/[^/]+\.md$/.test(file), 'unexpected fragment path');
			for (const { name, type } of packages) {
				expect(
					names.includes(name) &&
						(type === 'patch' || (name === VIOLET_PACKAGE && type === 'minor' && file !== shared)),
					`incompatible bump: ${name} ${type}`
				);
			}
		});
		const parsed = parseChangesetFile(read(root, file));
		attempt(file, () => exact(parsed.releases, packages, 'ambiguous changeset'));
		return { ...parsed, id: file.slice('.changeset/'.length, -3) };
	});
	attempt(shared, () => {
		const grid = plan.fragments.find(({ file }) => file === shared);
		exact(grid?.units, units, 'missing or split shared patch');
	});

	// Restrict fragments, never the dependency graph. A third package that Changesets
	// would bump must be visible before any worktree or intent could be prepared.
	const workspace = getPackagesSync(root);
	exact(resolve(workspace.rootDir), resolve(root), 'foreign workspace');
	const { config, errors } = validateConfig(
		json(safePath(root, '.changeset/config.json')),
		workspace
	);
	expect(config && !errors, 'invalid Changesets config');
	const manifests = new Map(workspace.packages.map((pkg) => [pkg.packageJson.name, pkg.dir]));
	exact(manifests.size, workspace.packages.length, 'duplicate workspace name');
	for (const unit of inventory.units) {
		if (unit.state !== 'admitted') continue;
		for (const dist of unit.distributions) {
			if (dist.registry === 'npm' && !dist.private)
				exact(
					manifests.get(dist.name),
					dirname(safePath(root, dist.manifest)),
					'missing workspace package'
				);
		}
	}
	const { releases } = assembleReleasePlan(changesets, workspace, config, {
		mode: 'pre',
		tag: channel.distTag,
	});
	const bumped = releases.filter(({ type }) => type !== 'none');
	attempt('dependents', () => {
		const found = bumped.map(({ name }) => name).sort();
		exact(found, names, `missing or extra dependent: ${found.join(', ')}`);
	});
	return bumped;
}

// A later commit can have the same version but already contain the break.
// Walk changes to this manifest back to the start of its current version.
function versionOrigin(root, revision, { manifest, version }) {
	const commits = git(root, 'log', '--first-parent', '--format=%H', revision, '--', manifest);
	let origin;
	for (const commit of commits.trim().split('\n')) {
		if (JSON.parse(git(root, 'show', `${commit}:${manifest}`)).version !== version) break;
		origin = commit;
	}
	expect(origin && origin !== revision, 'missing prior version origin');
	return origin;
}

/** The version npm would get: up, inside `^current`, and only a patch for FAST. */
export function checkVersion({ name, version }, release) {
	expect(
		release?.oldVersion === version &&
			semver.gt(release.newVersion, version) &&
			semver.satisfies(release.newVersion, `^${version}`) &&
			(name !== fast || release.type === 'patch'),
		'incompatible version'
	);
}

export function checkPeer(root, plan) {
	const { manifest } = plan.distributions.find(({ name }) => name === VIOLET_PACKAGE);
	const peer = json(safePath(root, manifest)).peerDependencies?.[fast];
	exact(peer, 'workspace:^', 'unexpected FAST peer');
}

/** A declaration's own text and, when all of it came or went, everything declared inside it. */
function declaration({ entries }, change, key) {
	const own = entries.get(key);
	if (!own) return null;
	if (change === 'changed' || own.kind === 'member') return own.text;
	const parts = [...entries.values()].filter(({ at }) => inside(at, own.at));
	const lines = parts.map(({ kind, text }) =>
		kind === 'member' ? text.replace(/^/gm, '\t') : text
	);
	return [own.text, ...lines].join('\n');
}

/** One API difference as the approved list names it, from a change between two reports. */
function difference(name, item, previous, current) {
	const { change, key } = item;
	const [entryPoint, ...parts] = (item.before ?? item.after).at;
	return {
		package: name,
		entryPoint,
		member: parts.join('.') || null,
		change,
		before: declaration(previous, change, key),
		after: declaration(current, change, key),
	};
}
const differenceKeys = ['package', 'entryPoint', 'member', 'change', 'before', 'after'];
const differenceName = (entry) =>
	[entry.package, entry.entryPoint, entry.member].filter(Boolean).join(' ');

/**
 * Accepts a package's API differences only when the approved ones are exactly those, and names
 * each that is not. `approved` comes from the reviewed list, never from this repository.
 */
function checkDifferences(found, approved, need) {
	const problems = [];
	const listed = new Map();
	for (const entry of approved) {
		const name = differenceName(entry);
		if (listed.has(name)) problems.push(`listed twice: ${name}`);
		listed.set(name, entry);
	}
	for (const { entry, reason } of found) {
		const name = differenceName(entry);
		if (!listed.has(name)) problems.push(approved.length ? `not listed: ${reason}` : reason);
		else if (!isDeepStrictEqual(listed.get(name), entry))
			problems.push(`listed differently: ${name}: ${reason}`);
		listed.delete(name);
	}
	for (const name of listed.keys()) problems.push(`listed but not found: ${name}`);
	expect(!problems.length, [`incompatible API change: ${need}`, ...problems].join('\n    - '));
}

/** The approved differences as data: known packages and exactly the six named fields. */
function readDifferences(approved) {
	expect(Array.isArray(approved), 'the API differences are not a list');
	for (const entry of approved) {
		const text = JSON.stringify(entry);
		expect(
			isDeepStrictEqual(Object.keys(entry ?? {}), differenceKeys),
			`an API difference must have exactly ${differenceKeys.join(', ')}: ${text}`
		);
		expect(names.includes(entry.package), `an API difference names another package: ${text}`);
	}
	return approved;
}

/**
 * Compares each package with its baseline. A difference that the package's own bump does not cover
 * is refused unless `approved` names it, and so is then each unexported declaration that joined or
 * left, because the others may refer to it. Returns every one in the list's own form, and the
 * packages whose comparison ran.
 */
export function checkCompatibility(
	root,
	baselines,
	plan,
	releases,
	inventory,
	{ approved = [], attempt = strict } = {}
) {
	const targets = reportTargets(root, inventory, units);
	const cache = { files: new Map(), paths: null };
	const differences = [];
	const compared = [];
	const listed = attempt('API differences', () => readDifferences(approved)) ?? [];
	for (const { unit, name, manifest, version } of plan.distributions) {
		const base = baselines[unit];
		attempt(name, () => {
			if (!base) return;
			const before = json(safePath(base, manifest));
			expect(before.name === name && before.version === version, 'wrong compatibility baseline');
			const breaks = manifestBreaks(before, json(safePath(root, manifest)));
			exact(breaks, [], `breaking manifest change: ${JSON.stringify(breaks)}`);
		});
		// Each report on its own: neither one's failure hides what the other shows.
		const now = attempt(name, () => {
			const target = targets.find((entry) => entry.name === name);
			expect(target, 'missing API target');
			const report = generateReport(root, target, targets, cache);
			attempt(name, () =>
				exact(read(root, reportPath(name)).replace(/\r\n/g, '\n'), report, 'stale API report')
			);
			return parseReport(report);
		});
		if (!base) continue;
		const previous = attempt(name, () => {
			// The original previews predate committed API reports.
			const original = reportTargets(base, inventory, units);
			const target = original.find((entry) => entry.name === name);
			return parseReport(generateReport(base, target, original));
		});
		if (!now || !previous) continue;
		attempt(name, () => {
			const changes = compareReports(previous, now);
			const options = { packageName: name, exact: true };
			const { major, minor, other } = classifyChanges(changes, options);
			const bump = bumpOf(plan, releases, name);
			// Any other bump is refused as such. The differences are then those the pair never allows.
			const known = ['patch', 'minor'].includes(bump);
			const type = known ? bump : name === fast ? 'patch' : 'minor';
			const uncovered = [...major, ...(type === 'minor' ? [] : minor)];
			const found = (uncovered.length ? [...uncovered, ...other] : []).map(({ item, reason }) => ({
				entry: difference(name, item, previous, now),
				reason,
			}));
			compared.push(name);
			differences.push(...found.map(({ entry }) => entry));
			checkDifferences(
				found,
				listed.filter((entry) => entry.package === name),
				`needs ${major.length ? 'major' : 'at most minor'}, ${known ? 'has' : 'may have at most'} ${type}`
			);
		});
	}
	return { differences, compared };
}

// Only FAST is an imported package. Mirror the two existing modified-after-staging
// records that recordReleaseProvenance refreshes, without calling a writer.
function checkProvenance(root, candidate, manifest) {
	const expected = json(safePath(root, provenance));
	const reason = `Versioned for release by pnpm version-packages (${units.join(', ')})`;
	for (const path of [manifest, `${dirname(manifest)}/CHANGELOG.md`]) {
		const rows = expected.files.filter((file) => file.path === path);
		expect(
			rows.length === 1 && rows[0].import_classification === 'modified-after-staging',
			'ambiguous FAST provenance'
		);
		const row = rows[0];
		const bytes = readFileSync(safePath(candidate, path));
		row.current_import_sha256 = hash(bytes);
		if (path === manifest) row.manifest_shape_sha256 = manifestShape(bytes);
		if (!row.import_reason.includes(reason)) row.import_reason += `; ${reason}`;
	}
	exact(json(safePath(candidate, provenance)), expected, 'unexpected FAST provenance');
}

function checkOutput(root, candidate, revision, output, plan, packages) {
	const expected = new Map([
		[intentFile, ['A', 'M']],
		[provenance, ['M']],
	]);
	for (const { file } of plan.fragments) expected.set(file, ['D']);
	for (const { manifest } of plan.distributions) {
		expected.set(manifest, ['M']);
		expected.set(`${dirname(manifest)}/CHANGELOG.md`, ['M']);
	}
	const delta = git(candidate, 'diff', '--raw', '--no-renames', '-z', revision, output).split('\0');
	for (let i = 0; i < delta.length - 1; i += 2) {
		const [, mode, , , status] = delta[i].split(' ');
		const file = delta[i + 1];
		expect(
			expected.get(file)?.includes(status) && (status === 'D' || mode === '100644'),
			'unexpected candidate files'
		);
		expected.delete(file);
	}
	expect(expected.size === 0, 'unexpected candidate files');
	for (const [i, { manifest }] of plan.distributions.entries()) {
		const path = `${dirname(manifest)}/CHANGELOG.md`;
		const before = read(root, path).replace(/\r\n/g, '\n');
		const after = read(candidate, path).replace(/\r\n/g, '\n');
		const split = before.indexOf(`\n## ${packages[i].version}\n`);
		expect(
			split >= 0 && after.startsWith(before.slice(0, split)) && after.endsWith(before.slice(split)),
			'changed changelog history'
		);
		const entry = after.slice(split, after.length - before.length + split).trim();
		expect(
			entry.startsWith(`## ${packages[i].newVersion}\n`) &&
				/^- \S/m.test(entry) &&
				!entry.includes('\n## '),
			'missing or ambiguous changelog entry'
		);
	}
}

/** Re-run every check on every attempt. Neither a previous match nor a route is an input. */
export function selectPairedPreview({ root, candidate, baselines, review }) {
	root = realpathSync(root);
	candidate = realpathSync(candidate);
	baselines = Object.fromEntries(units.map((unit) => [unit, realpathSync(baselines[unit])]));
	const revision = cleanHead(root);
	const output = cleanHead(candidate);
	exact(revision, review?.revision, 'unreviewed revision');
	exact(output, review.output, 'unreviewed output');
	exact(git(candidate, 'show', '-s', '--format=%P', 'HEAD').trim(), revision, 'wrong parent');
	exact(git(root, 'rev-parse', '--is-shallow-repository').trim(), 'false', 'shallow history');
	const { inventory, plan, baseline } = planPair(root, revision);
	exact(review.baseline, baseline, 'wrong compatibility baseline');
	const checkBases = () => {
		for (const unit of units)
			exact(cleanHead(baselines[unit]), baseline[unit], 'wrong baseline checkout');
	};
	checkBases();
	const releases = resolvePair(root, plan, inventory);
	const fragments = plan.fragments.map(({ file, hash }) => ({ file, hash }));
	exact(fragments, review.fragments, 'unreviewed fragments');

	const after = selectRelease({ root: candidate, selectedUnits: units, route: channel.route });
	assertChannelVersions(after.distributions, channel);
	exact(after.fragments, [], 'unconsumed fragment');
	const packages = plan.distributions.map(({ name, manifest, version }, i) => {
		const release = releases.find((entry) => entry.name === name);
		checkVersion({ name, version }, release);
		const { newVersion, type } = release;
		const current = json(safePath(root, manifest));
		exact(
			json(safePath(candidate, manifest)),
			{ ...current, version: newVersion },
			'unexpected manifest output'
		);
		expect(after.distributions[i]?.version === newVersion, 'version mismatch');
		return { name, version, newVersion, type };
	});
	checkPeer(root, plan);
	checkOutput(root, candidate, revision, output, plan, packages);
	checkProvenance(root, candidate, plan.distributions[0].manifest);
	const intent = readIntent(candidate);
	exact(intent.selectedUnits, units, 'wrong intent units');
	exact(
		intent.distributions,
		after.distributions.map(({ name, version, manifest, manifestHash }) => ({
			name,
			version,
			manifest,
			manifestHash,
		})),
		'wrong intent packages'
	);
	exact(
		Object.keys(intent).sort(),
		[
			'distributions',
			'intentDigest',
			'inventoryHash',
			'schemaVersion',
			'selectedUnits',
			'sourceDigest',
		],
		'unexpected intent fields'
	);
	const evidence = {
		revision,
		baseline,
		output,
		...channel,
		selectedUnits: units,
		fragments,
		packages,
		peer: `^${packages[0].newVersion}`,
		intentDigest: intent.intentDigest,
		// Compared below with what the source has. Without a list, every such difference is refused.
		...(review.apiDifferences && { apiDifferences: review.apiDifferences }),
	};
	exact(evidence, review, 'review mismatch');
	checkCompatibility(root, baselines, plan, releases, inventory, {
		approved: review.apiDifferences,
	});
	checkBases();
	exact(cleanHead(root), revision, 'source moved');
	exact(cleanHead(candidate), output, 'candidate moved');
	return structuredClone(evidence);
}
