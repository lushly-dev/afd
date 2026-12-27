#!/usr/bin/env node
/**
 * Whether a push to main needs its suites run again (#4030).
 *
 * The merge queue lands a group by moving main to the commit it tested, so a push to main is
 * normally a commit that already passed `ci-ok` as a merge group head. Running the suites again
 * on that push adds no information, only runner time and flaky "failed on main" runs. A push run
 * still matters where it saves caches: those save only from main (#1683), and a key changes only
 * when one of CACHE_INPUTS does. So the suites skip a push to main when both hold:
 *   - a successful `CI verdict` run exists for `merge_group` on this exact commit;
 *   - the push changes no cache input.
 * Anything else, including an error reading either, runs them. So does a release that calls a suite
 * (full-set.yml, from release.yml's push to main): it asks for the suite on its own commit, and the
 * queue may have left part of it to the daily run (#5962).
 *
 * `.github/workflows/queue.yml` runs it on push events and writes its `run=` line to
 * GITHUB_OUTPUT. Uses Node's built-in `fetch` and GITHUB_TOKEN (`actions: read`, `contents: read`).
 *
 *   node scripts/push-tested.mjs     reads GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA, PUSH_BEFORE,
 *                                    WORKFLOW_FILE and GITHUB_WORKFLOW_REF
 */
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The verdict workflow whose `merge_group` success means the queue passed the commit. */
export const VERDICT_WORKFLOW = 'ci-ok.yml';

/**
 * Paths whose change can change a cache key that only main saves: Rust (`rust-cache` hashes
 * Cargo manifests, lockfiles, toolchain files and `.cargo` config), the pnpm store
 * (`pnpm-lock.yaml`, and Node from `.nvmrc`), uv and pip (`uv.lock`, `pyproject.toml`,
 * `requirements*.txt`), the C++ dependency cache, and the workflows and actions that name the
 * keys and the tools behind them.
 */
export const CACHE_INPUTS = [
	/(^|\/)Cargo\.(lock|toml)$/,
	/(^|\/)rust-toolchain(\.toml)?$/,
	/(^|\/)\.cargo\//,
	/^pnpm-lock\.yaml$/,
	/^\.nvmrc$/,
	/(^|\/)uv\.lock$/,
	/(^|\/)pyproject\.toml$/,
	/(^|\/)requirements[^/]*\.txt$/,
	/^packages\/cpp\/cmake\/AfdDependencies\.cmake$/,
	/^\.github\/(workflows|actions)\//,
];

/** The compare API lists at most this many files; a longer list may hide a cache input. */
export const COMPARE_FILE_LIMIT = 300;

const ZERO_SHA = /^0+$/;

/** The cache inputs among `files`. */
export function cacheInputs(files) {
	return files.filter((file) => CACHE_INPUTS.some((pattern) => pattern.test(file)));
}

/** The workflow file that called this one's suites, or null when a push started them itself. */
export function caller({ workflow, workflowRef }) {
	const [, started] = /\/\.github\/workflows\/([^/@]+)@/.exec(workflowRef ?? '') ?? [];
	return workflow && started && started !== workflow ? started : null;
}

/** Why the suites run without reading anything, or null when the verdict and diff decide it. */
export function runsUnread({ ref, before }) {
	if (ref !== 'refs/heads/main') return `${ref} is not main`;
	if (!before || ZERO_SHA.test(before)) return 'the push has no base';
	return null;
}

/**
 * Decides from what was read. `files` is null when the changed files could not be listed in full,
 * `tested` null when the verdict runs could not be read.
 * @returns {{ run: boolean, reason: string }}
 */
export function decide({ ref, before, files, tested }) {
	const unread = runsUnread({ ref, before });
	if (unread) return { run: true, reason: unread };
	if (tested === null) return { run: true, reason: 'the verdict runs could not be read' };
	if (!tested) return { run: true, reason: 'the merge queue did not pass this commit' };
	if (files === null) return { run: true, reason: 'the changed files could not be listed in full' };
	const inputs = cacheInputs(files);
	if (inputs.length > 0) {
		return { run: true, reason: `the push changes cache inputs: ${inputs.join(', ')}` };
	}
	return {
		run: false,
		reason: 'the merge queue passed this commit and the push changes no cache input',
	};
}

async function api(path, token, fetchImpl) {
	const response = await fetchImpl(`https://api.github.com/${path}`, {
		headers: {
			Accept: 'application/vnd.github+json',
			Authorization: `Bearer ${token}`,
			'X-GitHub-Api-Version': '2022-11-28',
		},
	});
	if (!response.ok) throw new Error(`GET ${path}: ${response.status}`);
	return response.json();
}

/** True when a successful merge-group verdict exists on `sha`, null when it cannot be read. */
export async function readTested({ repo, sha, token, fetchImpl = fetch }) {
	try {
		const query = new URLSearchParams({
			head_sha: sha,
			event: 'merge_group',
			status: 'success',
			per_page: '1',
		});
		const body = await api(
			`repos/${repo}/actions/workflows/${VERDICT_WORKFLOW}/runs?${query}`,
			token,
			fetchImpl
		);
		return (body.workflow_runs ?? []).some(
			(run) => run.head_sha === sha && run.conclusion === 'success'
		);
	} catch (error) {
		console.log(`::warning::push-tested: ${error.message}`);
		return null;
	}
}

/** The files `before...sha` changes, or null when they cannot be listed in full. */
export async function readFiles({ repo, before, sha, token, fetchImpl = fetch }) {
	try {
		const body = await api(
			`repos/${repo}/compare/${before}...${sha}?per_page=${COMPARE_FILE_LIMIT}`,
			token,
			fetchImpl
		);
		if (!Array.isArray(body.files) || body.files.length >= COMPARE_FILE_LIMIT) return null;
		// A rename's old path counts too: renaming a lockfile away changes the key as deleting it does.
		return body.files.flatMap((file) =>
			file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]
		);
	} catch (error) {
		console.log(`::warning::push-tested: ${error.message}`);
		return null;
	}
}

export async function main(env = process.env, fetchImpl = fetch) {
	const ref = env.GITHUB_REF ?? '';
	const before = env.PUSH_BEFORE ?? '';
	const read = {
		repo: env.GITHUB_REPOSITORY,
		sha: env.GITHUB_SHA,
		token: env.GITHUB_TOKEN,
		fetchImpl,
	};
	let decision;
	const by = caller({ workflow: env.WORKFLOW_FILE, workflowRef: env.GITHUB_WORKFLOW_REF });
	const unread = by ? `${by} calls these suites` : runsUnread({ ref, before });
	if (unread) decision = { run: true, reason: unread };
	else {
		const tested = await readTested(read);
		const files = tested ? await readFiles({ ...read, before }) : [];
		decision = decide({ ref, before, files, tested });
	}
	console.log(`push-tested: run=${decision.run}: ${decision.reason}`);
	if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `run=${decision.run}\n`);
	return decision;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	await main();
}
