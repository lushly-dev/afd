/**
 * Builds what `selectPairedPreview` checks: disposable clones of one revision, of the proposed
 * version commit on it and of each package's compatibility baseline. The caller's checkout is only
 * read. The commit is reproducible (fixed author, message and dates), so its id names the exact
 * output a reviewer approved: a later build of anything else has another id and is refused.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assertNoReleaseHold } from '../check-january-breaks.mjs';
import { linkBaselineDependencies } from '../release/api-report.mjs';
import { loadInventory } from '../release/control.mjs';
import { identity } from '../release-pr-author.mjs';
import { readIntent } from './intent.mjs';
import { expect, git, PAIRED_TITLE, RELEASE_APP } from './paired-approval.mjs';
import { assertCredited, checkCredits, creditEnvironment } from './paired-credits.mjs';
import { channel, planPair, resolvePair, units } from './paired-preview.mjs';

export const resolveCommit = (root, revision) =>
	git(root, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`]).trim();

/**
 * Passes `callback` a function that clones `root` at a commit; every clone goes when it returns.
 * The API reports read each package's third-party types, so a clone links the pair's installed
 * dependencies. An older revision that needs one no longer installed is refused by the report.
 */
export function withSnapshots(root, callback) {
	expect(git(root, ['rev-parse', '--is-shallow-repository']).trim() === 'false', 'shallow history');
	const directory = mkdtempSync(join(tmpdir(), 'afd-paired-preview-'));
	let count = 0;
	try {
		return callback((commit, { linked = true } = {}) => {
			const clone = join(directory, String(count++));
			git(root, ['clone', '--quiet', '--shared', '--no-checkout', root, clone]);
			git(clone, ['checkout', '--quiet', '--detach', commit]);
			if (linked) {
				const pair = loadInventory(clone).units.filter(({ id }) => units.includes(id));
				const manifests = pair.flatMap((unit) => unit.distributions.map((dist) => dist.manifest));
				linkBaselineDependencies(root, clone, manifests.map(dirname));
			}
			return clone;
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/**
 * The guarded version step every npm route uses, for exactly the pair. It runs Changesets and the
 * formatter, so it gets none of this process's tokens and not the approved list.
 */
function versionPair(candidate, credits) {
	const secret = /TOKEN|SECRET|PASSWORD|^ACTIONS_|^PAIRED_PREVIEW_/i;
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !secret.test(name))
	);
	execFileSync(
		process.execPath,
		[
			join(candidate, 'scripts/release-control.mjs'),
			'version',
			'--units',
			units.join(','),
			'--route',
			channel.route,
		],
		{
			cwd: candidate,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...env, LEFTHOOK: '0', ...creditEnvironment(candidate, credits) },
		}
	);
}

function commitProposal(candidate, revision) {
	const { name, email } = identity(RELEASE_APP);
	const date = git(candidate, ['show', '-s', '--format=%cI', revision]).trim();
	const env = {
		...process.env,
		GIT_AUTHOR_NAME: name,
		GIT_AUTHOR_EMAIL: email,
		GIT_AUTHOR_DATE: date,
		GIT_COMMITTER_NAME: name,
		GIT_COMMITTER_EMAIL: email,
		GIT_COMMITTER_DATE: date,
	};
	git(candidate, ['add', '-A']);
	git(
		candidate,
		[
			...['-c', 'commit.gpgSign=false', '-c', 'i18n.commitEncoding=UTF-8'],
			...['commit', '--quiet', '--cleanup=strip', '-m', PAIRED_TITLE],
		],
		{ env }
	);
}

/**
 * Versions the pair on `revision` and passes `callback` the trees the selector takes, with the
 * plan. The changelog credits are checked before the version step and read back after it.
 */
export function withProposal({ root, revision, credits }, callback) {
	assertNoReleaseHold(root);
	// The version step runs this checkout's installed Changesets, so it must be the revision's.
	const lock = (commit) => git(root, ['rev-parse', `${commit}:pnpm-lock.yaml`]).trim();
	expect(lock('HEAD') === lock(revision), 'installed dependencies are not those of the revision');
	return withSnapshots(root, (snapshot) => {
		const source = snapshot(revision);
		const planned = planPair(source, revision);
		checkCredits(source, planned.plan.fragments, credits);
		const candidate = snapshot(revision, { linked: false });
		if (existsSync(join(root, 'node_modules'))) {
			// `.gitignore` names a directory, which a link is not.
			appendFileSync(join(candidate, '.git/info/exclude'), '\n/node_modules\n');
			const type = process.platform === 'win32' ? 'junction' : 'dir';
			symlinkSync(join(root, 'node_modules'), join(candidate, 'node_modules'), type);
		}
		versionPair(candidate, credits);
		assertCredited(source, candidate, planned.plan, credits);
		commitProposal(candidate, revision);
		const baselines = Object.fromEntries(
			units.map((unit) => [unit, snapshot(planned.baseline[unit])])
		);
		return callback({ root: source, candidate, baselines }, planned);
	});
}

/** The list a reviewer approves, for the selector to check: writing it here approves nothing. */
export function draftList({ root, candidate }, { inventory, plan, baseline }, apiDifferences) {
	const releases = resolvePair(root, plan, inventory);
	const packages = plan.distributions.map(({ name, version }) => {
		const { newVersion, type } = releases.find((release) => release.name === name);
		return { name, version, newVersion, type };
	});
	return {
		revision: resolveCommit(root, 'HEAD'),
		baseline,
		output: resolveCommit(candidate, 'HEAD'),
		...channel,
		selectedUnits: units,
		fragments: plan.fragments.map(({ file, hash }) => ({ file, hash })),
		packages,
		peer: `^${packages[0].newVersion}`,
		intentDigest: readIntent(candidate).intentDigest,
		apiDifferences,
	};
}
