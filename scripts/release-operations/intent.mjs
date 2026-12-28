import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import semver from 'semver';
import { assertNoReleaseHold } from '../check-january-breaks.mjs';
import { assertAdmission, loadInventory, releaseChannel, safePath } from '../release/control.mjs';
import { hash, readRegistry, run, sourceDigest } from './shared.mjs';
export const intentFile = '.release/npm-intent.json';

/** Optional record pointing to a held, never-uploaded intent that this reviewed intent replaces. */
export function validateSupersedes(record, intentDigest) {
	if (record.supersedes === undefined) return;
	const prior = record.supersedes;
	const keys =
		prior && typeof prior === 'object' && !Array.isArray(prior) ? Object.keys(prior) : [];
	if (
		!prior ||
		typeof prior !== 'object' ||
		Array.isArray(prior) ||
		keys.some((key) => !['intentDigest', 'statusId', 'runId', 'attempt', 'reason'].includes(key)) ||
		typeof prior.intentDigest !== 'string' ||
		!/^[a-f0-9]{64}$/.test(prior.intentDigest) ||
		prior.intentDigest === intentDigest ||
		!Number.isSafeInteger(prior.statusId) ||
		prior.statusId < 1 ||
		typeof prior.runId !== 'string' ||
		!/^[1-9]\d*$/.test(prior.runId) ||
		typeof prior.attempt !== 'string' ||
		!/^[1-9]\d*$/.test(prior.attempt) ||
		typeof prior.reason !== 'string' ||
		!prior.reason.trim()
	)
		throw new Error('Release intent supersedes record is invalid');
}

export function committedIntent(root, path = intentFile) {
	const absolute = safePath(root, path);
	if (!existsSync(absolute)) throw new Error('Missing reviewed release intent');
	const bytes = readFileSync(absolute);
	let committed;
	try {
		committed = run('git', ['show', `HEAD:${path}`], root);
	} catch {
		throw new Error('Release intent must be committed before planning or publication');
	}
	if (committed !== bytes.toString('utf8'))
		throw new Error('Release intent has uncommitted changes');
	const record = JSON.parse(bytes.toString('utf8'));
	const intentDigest = hash(bytes);
	validateSupersedes(record, intentDigest);
	return {
		record,
		intentDigest,
		intentPath: path,
	};
}
export function saveIntent(root, selectedUnits, path = intentFile) {
	assertNoReleaseHold(root);
	const inventory = loadInventory(root);
	const { route } = releaseChannel(inventory, selectedUnits);
	const distributions = selectedUnits.flatMap((unit) =>
		assertAdmission({ root, inventory, unit, route })
	);
	const record = {
		schemaVersion: 1,
		selectedUnits,
		inventoryHash: hash(
			JSON.stringify(inventory.units.filter((unit) => selectedUnits.includes(unit.id)))
		),
		sourceDigest: sourceDigest(
			root,
			[],
			distributions.map((distribution) => dirname(distribution.manifest))
		),
		distributions: distributions.map(({ name, version, manifest, manifestHash }) => ({
			name,
			version,
			manifest,
			manifestHash,
		})),
	};
	const destination = resolve(root, path);
	mkdirSync(dirname(destination), { recursive: true });
	writeFileSync(destination, `${JSON.stringify(record, null, '\t')}\n`);
	return record;
}
/** The release pull request commits the intent, so it has to pass the repository's lint. */
export function formatIntent(root, path = intentFile) {
	run(process.execPath, ['node_modules/@biomejs/biome/bin/biome', 'format', '--write', path], root);
}
export function readIntent(root, path = intentFile) {
	const { record, intentDigest } = committedIntent(root, path);
	const inventory = loadInventory(root);
	if (
		record.schemaVersion !== 1 ||
		!record.selectedUnits?.length ||
		record.inventoryHash !==
			hash(JSON.stringify(inventory.units.filter((unit) => record.selectedUnits.includes(unit.id))))
	)
		throw new Error('Release intent is stale or unsupported');
	const { route } = releaseChannel(inventory, record.selectedUnits);
	const current = record.selectedUnits.flatMap((unit) =>
		assertAdmission({ root, inventory, unit, route })
	);
	if (
		record.sourceDigest !==
		sourceDigest(
			root,
			[],
			current.map((distribution) => dirname(distribution.manifest))
		)
	)
		throw new Error('Release intent source changed');
	if (
		record.distributions.length !== current.length ||
		current.some(
			(distribution) =>
				!record.distributions.some(
					(entry) =>
						entry.name === distribution.name &&
						entry.version === distribution.version &&
						entry.manifest === distribution.manifest &&
						entry.manifestHash === distribution.manifestHash
				)
		)
	)
		throw new Error('Release intent manifest changed');
	return { ...record, intentDigest };
}
/**
 * The intent's origin: the first commit whose intent has these bytes, which keys the durable claim.
 * Null when no commit has them. Which run publishes is `pushBroughtIntent`'s rule (#4162).
 */
export function intentOrigin({
	root,
	path = intentFile,
	digest,
	command = run,
	fail = (message) => new Error(message),
}) {
	const history = command(
		'git',
		['log', '--reverse', '--full-history', '--format=%H', '--', path],
		root
	)
		.trim()
		.split('\n');
	const absent = new RegExp(
		`fatal: path '${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}' (?:does not exist in|exists on disk, but not in)`
	);
	for (const candidate of history) {
		if (!/^[a-f0-9]{40}$/.test(candidate)) throw fail('intent history is unknown');
		let content;
		try {
			content = command('git', ['show', `${candidate}:${path}`], root);
		} catch (error) {
			if (absent.test(error.stderr?.toString() ?? '')) continue;
			throw error;
		}
		if (hash(content) === digest) return candidate;
	}
	return null;
}
/**
 * Whether this push brought the current intent: the last commit that changed it is HEAD or lies
 * after `since`, the commit main was at before the push. The merge queue lands several pull
 * requests in one push, whose single run is on the last, so the version commit need not be HEAD.
 * Only that run publishes the intent (#4162).
 */
export function pushBroughtIntent({ root, path = intentFile, since, command = run }) {
	const head = command('git', ['rev-parse', 'HEAD'], root).trim();
	const introduced = command(
		'git',
		['log', '-1', '--full-history', '--format=%H', '--', path],
		root
	).trim();
	if (!introduced) return false;
	if (introduced === head) return true;
	if (!since) return false;
	if (/^0+$/.test(since)) return true; // A push that created the branch brought all of it.
	try {
		command('git', ['merge-base', '--is-ancestor', introduced, since], root);
		return false; // main already had it before this push.
	} catch (error) {
		if (error.status === 1) return true;
		throw new Error(
			`Publication held: main before this push (${since}) is not in this checkout's history`,
			{ cause: error }
		);
	}
}
/** A fulfilled approval is inert even after later development changes its source. */
export function intentStatus({ root, path = intentFile, registry = readRegistry, since }) {
	if (!existsSync(resolve(root, path)))
		return { publishable: false, state: 'missing', selectedUnits: [] };
	const { record } = committedIntent(root, path);
	const inventory = loadInventory(root);
	if (
		record.schemaVersion !== 1 ||
		!Array.isArray(record.selectedUnits) ||
		!record.selectedUnits.length ||
		new Set(record.selectedUnits).size !== record.selectedUnits.length ||
		!Array.isArray(record.distributions)
	)
		throw new Error('Publication held: malformed release intent');
	const expected = record.selectedUnits.flatMap((id) => {
		const unit = inventory.units.find((unit) => unit.id === id);
		if (unit?.protocol !== 'npm-changesets')
			throw new Error(`Publication held: unknown npm intent unit ${id}`);
		return unit.distributions;
	});
	if (
		expected.length !== record.distributions.length ||
		expected.some(
			(distribution) =>
				!record.distributions.some(
					(entry) =>
						distribution.registry === 'npm' &&
						entry.name === distribution.name &&
						entry.manifest === distribution.manifest &&
						semver.valid(entry.version)
				)
		)
	)
		throw new Error('Publication held: intent distribution identity changed');
	const missing = record.distributions.filter((distribution) => {
		const response = registry(distribution.name);
		if (
			response?.registry !== 'npm' ||
			response.name !== distribution.name ||
			!Array.isArray(response.versions) ||
			response.versions.some((version) => !semver.valid(version))
		)
			throw new Error(`Publication held: unknown registry outcome for ${distribution.name}`);
		return !response.versions.includes(distribution.version);
	});
	if (!missing.length)
		return { publishable: false, state: 'fulfilled', selectedUnits: record.selectedUnits };
	// The push that brought the intent publishes it; a later push's run leaves it to that one, whose
	// release job no later push can replace, and a source moved since is no hold there (#4162).
	if (!pushBroughtIntent({ root, path, since })) {
		const introduced = run('git', ['log', '-1', '--format=%H', '--', path], root).trim();
		return {
			publishable: false,
			state: 'elsewhere',
			selectedUnits: record.selectedUnits,
			introduced,
			missing: missing.map(({ name, version }) => ({ name, version })),
		};
	}
	try {
		readIntent(root, path);
	} catch (error) {
		throw new Error(`Publication held: ${error.message}`);
	}
	return {
		publishable: true,
		state: 'pending',
		selectedUnits: record.selectedUnits,
		missing: missing.map(({ name, version }) => ({ name, version })),
	};
}
/**
 * Refuses a commit that would land a stale npm intent (#4095). The version PR seals its source when
 * it is refreshed, and the queue then rebases it onto whatever lands first, so the intent can be
 * stale by the time it reaches `main`, where it holds every release until it is resealed.
 *
 * The intent is landing when this commit's bytes differ from those where it left `main`. `main` is
 * the branch's tip, not a merge group's base: a change queued behind the version PR has that PR in
 * its base, and must not move the sealed source either. Once the intent is on `main`, later changes
 * to its source pass. What npm already has excuses nothing: a claim belongs to the intent's exact
 * bytes, so bytes without a succeeded claim hold every release even when their versions exist.
 */
export function assertLandingIntent({ root, main, path = intentFile }) {
	const bytesAt = (revision) =>
		run('git', ['ls-tree', revision, '--', path], root).trim()
			? run('git', ['show', `${revision}:${path}`], root)
			: null;
	const current = bytesAt('HEAD');
	const left = run('git', ['merge-base', 'HEAD', main], root).trim();
	if (current === null || current === bytesAt(left)) return { landing: false };
	try {
		readIntent(root, path);
	} catch (stale) {
		throw new Error(
			`${stale.message}: this commit would land an npm release intent that no longer matches its source, which holds every release. Enqueue a version PR again once release.yml has refreshed it, a reseal once it is resealed on the new main, and a change queued behind either once that has landed. To withdraw a release, delete ${path} instead of restoring an older one`,
			{ cause: stale }
		);
	}
	return { landing: true };
}
