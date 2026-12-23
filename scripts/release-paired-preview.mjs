#!/usr/bin/env node
/**
 * The two-package preview: one release pull request for exactly `@lushly-dev/violet-elements` and
 * `@lushly-dev/fast-element`, from a list the owner approved (#5321).
 *
 *   node scripts/release-paired-preview.mjs dry-run [--revision <commit>] [--input <file>]
 *       Offline and read-only: the two versions, every fragment with its hash, every refusal that
 *       the source alone shows, and the input to prepare. Exits 1 when anything is refused.
 *   node scripts/release-paired-preview.mjs propose --input <file> [--revision <commit>]
 *       Builds the finished proposal in a temporary clone and prints the whole list to approve.
 *       It needs no token. The version step reads npm's public registry.
 *   node scripts/release-paired-preview.mjs check
 *       The check job of `.github/workflows/release-paired-preview.yml`, which nothing else runs.
 *
 * The input is JSON: `{ "apiDifferences": [...], "credits": [...] }`, as the dry run prints it. Both
 * become part of the approved list. `check` rebuilds the proposal on every attempt and compares it
 * to that list; only then does the next job (`scripts/release-paired-open.mjs`) get the App's
 * token, and it pushes the approved commit and no other. Publishing stays in `release.yml`. See
 * "Paired preview" in `docs/operations/platform-releases.md`.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { releaseClaim } from './release-claim.mjs';
import { intentStatus } from './release-operations/intent.mjs';
import {
	assertMainUnmoved,
	assertStart,
	expect,
	git,
	githubRequest,
	INPUT_LIMIT,
	parseList,
	plain,
} from './release-operations/paired-approval.mjs';
import { checkCredits, creditsToFill } from './release-operations/paired-credits.mjs';
import {
	checkCompatibility,
	checkPeer,
	checkVersion,
	planPair,
	resolvePair,
	selectPairedPreview,
	units,
} from './release-operations/paired-preview.mjs';
import {
	draftList,
	resolveCommit,
	withProposal,
	withSnapshots,
} from './release-operations/paired-proposal.mjs';

/** What a dry run cannot see: each needs the finished proposal, or a service outside this machine. */
export const NOT_CHECKED = Object.freeze([
	'Changelog: the version step has not run, so no entry was written or compared.',
	'Credits: nothing compares a pull request number or an author with GitHub, here or later.',
	'Provenance: the refreshed FAST-AF records exist only in a finished proposal.',
	'Release intent: `.release/npm-intent.json` was neither written nor read, so there is no intent digest.',
	'Output: there is no proposal commit, so its files and id are not in this list.',
	'npm: no published version, dist-tag or release claim was read.',
	'GitHub: whether `main` has moved since the last fetch, or a paired pull request is already open or queued.',
	'Events and behaviour: the API comparison reads declared signatures only.',
]);

/** The prepared file: the API differences to accept and the changelog credits. */
export function parseInput(text) {
	let input;
	try {
		input = JSON.parse(text);
	} catch {
		expect(false, 'the input is not JSON');
	}
	expect(
		isDeepStrictEqual(Object.keys(input ?? {}), ['apiDifferences', 'credits']),
		'the input must have exactly apiDifferences and credits, in that order'
	);
	return input;
}

/** Every refusal the source shows, with the versions, fragments and input it could work out. */
export function dryRun({ root, revision = 'refs/remotes/origin/main', input }) {
	const commit = resolveCommit(root, revision);
	const refusals = [];
	const attempt = (subject, check) => {
		try {
			return check();
		} catch (error) {
			const reason = error.message.replace(/^Paired preview refused: /, '');
			refusals.push({ subject, reason });
		}
	};
	const found = { revision: commit, fragments: [], packages: [], refusals, skipped: [] };
	return withSnapshots(root, (snapshot) => {
		const source = snapshot(commit);
		const { inventory, plan, baseline, selected } = planPair(source, commit, attempt);
		if (!selected)
			found.skipped.push(
				'Selection: it stopped at its first refusal, so its later admission and fragment rules did not run.'
			);
		if (!plan) {
			found.skipped.push(
				'Fragments, versions, peer, compatibility and credits: the source could not be read.'
			);
			return found;
		}
		found.fragments = plan.fragments;
		if (plan.unread)
			found.skipped.push(
				'Fragments: they could not be read, so no bump, version, dependent or credit was checked.'
			);
		const planned = plan.unread
			? null
			: attempt('version plan', () => resolvePair(source, plan, inventory, attempt));
		const releases = planned ?? [];
		found.packages = plan.distributions.map((distribution) => {
			const { name, version } = distribution;
			const release = releases.find((entry) => entry.name === name);
			if (planned) attempt(name, () => checkVersion(distribution, release));
			else
				found.skipped.push(
					`Version of ${name}: there is no version plan, so neither it nor its dependents were checked.`
				);
			return { name, version, newVersion: release?.newVersion, type: release?.type };
		});
		attempt('peer', () => checkPeer(source, plan));
		const baselines = Object.fromEntries(
			units.filter((unit) => baseline[unit]).map((unit) => [unit, snapshot(baseline[unit])])
		);
		const compare = () =>
			checkCompatibility(source, baselines, plan, releases, inventory, {
				approved: input?.apiDifferences,
				attempt,
			});
		const { differences: apiDifferences, compared } = attempt('compatibility', compare) ?? {
			differences: [],
			compared: [],
		};
		for (const { unit, name } of plan.distributions)
			if (!compared.includes(name))
				found.skipped.push(
					`Compatibility of ${name}: ${baseline[unit] ? 'a refusal above stopped the comparison' : 'it has no baseline to compare with'}.`
				);
		if (input && !plan.unread)
			attempt('credits', () => checkCredits(source, plan.fragments, input.credits));
		const credits = creditsToFill(source, plan.fragments);
		return { ...found, baseline, apiDifferences, credits };
	});
}

const versionLine = ({ name, version, newVersion, type }) =>
	`${name}: ${version} -> ${newVersion ?? 'not worked out'}${type ? ` (${type})` : ''}`;

export function formatDryRun(result) {
	const { revision, packages, fragments, refusals, skipped } = result;
	const { apiDifferences = [], credits = [] } = result;
	const list = (items) => (items.length ? items.map((item) => `  ${item}`) : ['  none']);
	const json = (items) => items.map((item) => `\t\t${JSON.stringify(item)}`).join(',\n');
	return [
		`Paired preview dry run at ${revision}`,
		'',
		'Versions',
		...list(packages.map(versionLine)),
		'',
		`Fragments (${fragments.length})`,
		...list(
			fragments.map(
				({ file, hash, packages }) =>
					`${hash}  ${file}  ${packages.map(({ name, type }) => `${name} ${type}`).join(', ')}`
			)
		),
		'',
		`Refusals (${refusals.length})`,
		...list(refusals.map(({ subject, reason }) => `${subject}: ${reason}`)),
		'',
		'Not checked in this dry run',
		...list([...skipped, ...NOT_CHECKED]),
		'',
		`Input to prepare (${apiDifferences.length} API differences; look up each pull request and author)`,
		`{\n\t"apiDifferences": [\n${json(apiDifferences)}\n\t],\n\t"credits": [\n${json(credits)}\n\t]\n}`,
		'',
		'This is not an approved list, and no refusal above is not a pass.',
		'',
	].join('\n');
}

/** The finished list for a reviewer. Selecting it here only proves that the list is coherent. */
export function propose({ root, revision = 'refs/remotes/origin/main', input }) {
	expect(input, 'propose needs --input, the prepared API differences and changelog credits');
	const { apiDifferences, credits } = input;
	const options = { root, revision: resolveCommit(root, revision), credits };
	const review = withProposal(options, (trees, planned) =>
		selectPairedPreview({ ...trees, review: draftList(trees, planned, apiDifferences) })
	);
	const list = parseList(JSON.stringify({ ...review, credits }));
	expect(
		JSON.stringify(list).length <= INPUT_LIMIT,
		'the list is too long to start a workflow with'
	);
	return list;
}

/**
 * An intent on `main` that npm does not have yet belongs to the run publishing it, and a new
 * version pull request would replace it: release.yml's `version-prs` job waits on the same rule.
 */
export function assertReleaseSettled({ status, claim }) {
	expect(
		status.state === 'missing' || (status.state === 'fulfilled' && claim.state === 'succeeded'),
		`main holds an npm intent that is ${status.state} (claim ${claim.state}); wait until it is published`
	);
}

const readReleaseState = (root) => ({
	claim: releaseClaim({ action: 'inspect', root, observer: true }),
	status: intentStatus({ root }),
});

/** Rebuilds the proposal, compares it with the approved list and writes its commit as a bundle. */
export async function checkApproved({
	root,
	env = process.env,
	request = githubRequest,
	releaseState = readReleaseState,
}) {
	assertStart(env);
	const { credits, ...review } = parseList(env.PAIRED_PREVIEW_LIST);
	await assertMainUnmoved(review, env, request);
	const revision = resolveCommit(root, 'HEAD');
	expect(revision === review.revision, `the checkout is at ${revision}, not ${review.revision}`);
	assertReleaseSettled(releaseState(root));
	return withProposal({ root, revision, credits }, (trees) => {
		const evidence = selectPairedPreview({ ...trees, review });
		git(trees.candidate, [
			...['bundle', 'create', '--quiet', env.PAIRED_PREVIEW_BUNDLE],
			...['HEAD', `^${revision}`],
		]);
		return { ...evidence, credits };
	});
}

export async function main(args = process.argv.slice(2), { root = process.cwd() } = {}) {
	const text = { type: 'string' };
	const { positionals, values } = parseArgs({
		args,
		allowPositionals: true,
		options: { revision: text, input: text },
	});
	const [command, ...rest] = positionals;
	expect(!rest.length, `unknown argument: ${rest.join(' ')}`);
	const { revision } = values;
	const input = values.input && parseInput(readFileSync(values.input, 'utf8'));
	if (command === 'dry-run') {
		const result = dryRun({ root, revision, input });
		process.stdout.write(formatDryRun(result));
		if (result.refusals.length) process.exitCode = 1;
	} else if (command === 'propose') {
		process.stdout.write(`${JSON.stringify(propose({ root, revision, input }))}\n`);
	} else if (command === 'check' && args.length === 1) {
		process.stdout.write(`${plain(JSON.stringify(await checkApproved({ root }), null, '\t'))}\n`);
	} else throw new Error('Expected dry-run, propose or check, with their own options');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	try {
		await main();
	} catch (error) {
		console.error(plain(`release-paired-preview: ${error.message}`));
		process.exitCode = 1;
	}
}
