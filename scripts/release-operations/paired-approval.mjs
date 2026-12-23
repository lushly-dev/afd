/**
 * What both jobs of `.github/workflows/release-paired-preview.yml` read: the approved list, the
 * rules for a start, and the names the pull request uses. The job that holds the App's token
 * installs no packages, so this module and `scripts/release-paired-open.mjs` import only Node's
 * own modules and files of this repository that do the same (a test follows the imports).
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { releaseBranch } from '../release-pr-author.mjs';

/** The release App's bot user, which opens the pull request and so must author its commit. */
export const RELEASE_APP = Object.freeze({ login: 'lushly-afd-release-tags[bot]', id: 355159762 });
export const PAIRED_TITLE = 'chore: release the paired preview packages';
/** Its own branch: neither automatic route nor the stable release reads or writes it. */
export const PAIRED_BRANCH = releaseBranch('main', 'npm-paired-preview');

export function expect(condition, reason) {
	if (!condition) throw new Error(`Paired preview refused: ${reason}`);
}

/** Git without the repository's hooks. Git is never a Windows `.cmd` shim, so no shell starts it. */
export const git = (root, args, options = {}) =>
	execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
		cwd: root,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 64 * 1024 * 1024,
		...options,
	});

/** GitHub refuses a manual start whose inputs are longer than this. */
export const INPUT_LIMIT = 65_535;
const sha = /^[a-f0-9]{40}$/;

/** The approved list, exactly as `propose` printed it: one line, so no key is hidden or repeated. */
export function parseList(text) {
	const source = (text ?? '').trim();
	expect(source, 'no approved list; pass the one line `propose` printed');
	let list;
	try {
		list = JSON.parse(source);
	} catch {
		expect(false, 'the approved list is not JSON');
	}
	expect(JSON.stringify(list) === source, 'the approved list is not the line `propose` printed');
	expect(sha.test(list?.revision) && sha.test(list.output), 'the approved list names no commits');
	expect(
		Array.isArray(list.apiDifferences) && Array.isArray(list.credits),
		'the approved list has no API differences or no changelog credits'
	);
	return list;
}

/** The digest that names one approved line, credits and API differences included. */
export const listDigest = (list) => createHash('sha256').update(JSON.stringify(list)).digest('hex');

/** Text for a run's log. A refusal may quote the list, and the runner obeys commands it reads there. */
export function plain(text, env = process.env) {
	if (!env.GITHUB_ACTIONS) return text;
	const end = randomUUID();
	return `::stop-commands::${end}\n${text}\n::${end}::`;
}

export function assertStart(env) {
	expect(env.GITHUB_EVENT_NAME === 'workflow_dispatch', 'only a manual start may run this');
	expect(env.GITHUB_REF === 'refs/heads/main', `started from ${env.GITHUB_REF}, not main`);
	expect(env.GITHUB_REPOSITORY && env.GH_TOKEN, 'GITHUB_REPOSITORY and GH_TOKEN must be set');
}

/** The one GitHub client both jobs use. */
export async function githubRequest(method, path, token, body) {
	const response = await fetch(`${process.env.GITHUB_API_URL || 'https://api.github.com'}${path}`, {
		method,
		headers: {
			authorization: `Bearer ${token}`,
			accept: 'application/vnd.github+json',
			'x-github-api-version': '2022-11-28',
		},
		...(body && { body: JSON.stringify(body) }),
	});
	const result = await response.json().catch(() => ({}));
	if (!response.ok || result.errors)
		throw new Error(
			`${method} ${path}: ${response.status} ${JSON.stringify(result.errors ?? result.message)}`
		);
	return result;
}

export async function assertMainUnmoved(list, env, request) {
	const path = `/repos/${env.GITHUB_REPOSITORY}/git/ref/heads/main`;
	const { object } = await request('GET', path, env.GH_TOKEN);
	expect(
		object?.sha === list.revision,
		`main is at ${object?.sha}, and the list was approved at ${list.revision}; review it again`
	);
}
