/**
 * Offline only. Compare a trusted, independently reviewed proposal to a source checkout
 * and a proposed child commit in a second checkout. No CLI, registry, App or write path.
 * The caller supplies the compatibility baseline and the review from outside both trees.
 * A match is evidence for review, never authority to release.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import semver from 'semver';
import { generateReport, reportPath, reportTargets } from '../release/api-report.mjs';
import {
	compareReports,
	parseReport,
	requiredBumps,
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
import { hash, json, run } from './shared.mjs';

// Use the planner and config parser installed with the pinned Changesets CLI.
const cli = createRequire(createRequire(import.meta.url).resolve('@changesets/cli/package.json'));
const { assembleReleasePlan } = cli('@changesets/assemble-release-plan');
const { validateConfig } = cli('@changesets/config');
const { parseChangesetFile } = createRequire(cli.resolve('@changesets/read'))('@changesets/parse');
const { getPackagesSync } = cli('@manypkg/get-packages');

const provenance = `${PROVENANCE_FAMILIES['fast-af'].directory}/adaptations.json`;
const units = ['fast-element', 'violet-elements'];
const fast = '@lushly-dev/fast-element';
const names = [fast, VIOLET_PACKAGE];
const shared = '.changeset/violet-data-grid-virtualization-perf.md';
const channel = { route: 'npm-prerelease', distTag: 'preview' };
const git = (root, ...args) => run('git', ['--no-optional-locks', ...args], root);
const read = (root, file) => readFileSync(safePath(root, file), 'utf8');
function expect(condition, reason) {
	if (!condition) throw new Error(`Paired preview refused: ${reason}`);
}
function exact(actual, expected, reason) {
	expect(isDeepStrictEqual(actual, expected), reason);
}
function cleanHead(root) {
	// At the top level Git prints only a newline. Never trim a caller's pathname.
	exact(git(root, 'rev-parse', '--show-prefix'), '\n', 'expected a checkout root');
	expect(!git(root, 'status', '--porcelain', '--untracked-files=all'), 'dirty checkout');
	return git(root, 'rev-parse', 'HEAD').trim();
}

function resolvePair(root, plan, inventory) {
	const changesets = plan.fragments.map(({ file, packages }) => {
		expect(/^\.changeset\/[^/]+\.md$/.test(file), 'unexpected fragment path');
		for (const { name, type } of packages) {
			expect(
				names.includes(name) &&
					(type === 'patch' || (name === VIOLET_PACKAGE && type === 'minor' && file !== shared)),
				'incompatible bump'
			);
		}
		const parsed = parseChangesetFile(read(root, file));
		exact(parsed.releases, packages, 'ambiguous changeset');
		return { ...parsed, id: file.slice('.changeset/'.length, -3) };
	});
	const grid = plan.fragments.find(({ file }) => file === shared);
	exact(grid?.units, units, 'missing or split shared patch');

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
	exact(bumped.map(({ name }) => name).sort(), names, 'missing or extra dependent');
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

function checkCompatibility(root, baselines, plan, releases, inventory) {
	const targets = reportTargets(root, inventory, units);
	const cache = { files: new Map(), paths: null };
	for (const { unit, name, manifest, version } of plan.distributions) {
		const base = baselines[unit];
		const before = json(safePath(base, manifest));
		const current = json(safePath(root, manifest));
		expect(before.name === name && before.version === version, 'wrong compatibility baseline');
		exact(manifestBreaks(before, current), [], 'breaking manifest change');
		const file = reportPath(name);
		// The original previews predate committed API reports.
		const original = reportTargets(base, inventory, units);
		const previous = parseReport(
			generateReport(
				base,
				original.find((entry) => entry.name === name),
				original
			)
		);
		const target = targets.find((entry) => entry.name === name);
		expect(target, 'missing API target');
		const report = generateReport(root, target, targets, cache);
		exact(read(root, file).replace(/\r\n/g, '\n'), report, 'stale API report');
		const changes = compareReports(previous, parseReport(report));
		const { level } = requiredBumps(changes, { packageName: name });
		const { type } = releases.find((release) => release.name === name);
		expect(!level || (level === 'minor' && type === 'minor'), 'incompatible API change');
	}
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
	const inventory = loadInventory(root);
	const holds = checkMajorWindows({ root, inventory, fragments: parseFragments(root, inventory) });
	expect(!holds.length, 'major window hold');
	exact(releaseChannel(inventory, units), channel, 'wrong channel');
	const options = { selectedUnits: units, route: channel.route };
	const plan = selectRelease({ root, ...options });
	exact(
		plan.distributions.map(({ unit, name }) => [unit, name]),
		units.map((id, i) => [id, names[i]]),
		'wrong package ownership'
	);
	assertChannelVersions(plan.distributions, channel);
	const baseline = Object.fromEntries(
		plan.distributions.map((dist) => [dist.unit, versionOrigin(root, revision, dist)])
	);
	exact(review.baseline, baseline, 'wrong compatibility baseline');
	const checkBases = () => {
		for (const unit of units)
			exact(cleanHead(baselines[unit]), baseline[unit], 'wrong baseline checkout');
	};
	checkBases();
	const releases = resolvePair(root, plan, inventory);
	const fragments = plan.fragments.map(({ file, hash }) => ({ file, hash }));
	exact(fragments, review.fragments, 'unreviewed fragments');

	const after = selectRelease({ root: candidate, ...options });
	assertChannelVersions(after.distributions, channel);
	exact(after.fragments, [], 'unconsumed fragment');
	const packages = plan.distributions.map(({ name, manifest, version }, i) => {
		const release = releases.find((entry) => entry.name === name);
		const { newVersion, type } = release;
		expect(
			release.oldVersion === version &&
				semver.gt(newVersion, version) &&
				semver.satisfies(newVersion, `^${version}`) &&
				(name !== fast || type === 'patch'),
			'incompatible version'
		);
		const current = json(safePath(root, manifest));
		exact(
			json(safePath(candidate, manifest)),
			{ ...current, version: newVersion },
			'unexpected manifest output'
		);
		expect(after.distributions[i]?.version === newVersion, 'version mismatch');
		return { name, version, newVersion, type };
	});
	const peer = json(safePath(root, plan.distributions[1].manifest)).peerDependencies?.[fast];
	exact(peer, 'workspace:^', 'unexpected FAST peer');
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
	};
	exact(evidence, review, 'review mismatch');
	checkCompatibility(root, baselines, plan, releases, inventory);
	checkBases();
	exact(cleanHead(root), revision, 'source moved');
	exact(cleanHead(candidate), output, 'candidate moved');
	return structuredClone(evidence);
}
