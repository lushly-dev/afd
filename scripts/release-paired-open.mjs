#!/usr/bin/env node
/**
 * The second job of `.github/workflows/release-paired-preview.yml` (#5321). It installs no
 * packages, and this file loads none.
 *
 *   node scripts/release-paired-open.mjs receive
 *       Reads the check job's Git bundle and refuses any commit but the approved one. That job ran
 *       installed packages, so this happens before the release App's token exists.
 *   node scripts/release-paired-open.mjs open
 *       The only step with that token: pushes the approved id and opens or updates its pull request.
 */
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
	assertMainUnmoved,
	assertStart,
	expect,
	git,
	githubRequest,
	listDigest,
	PAIRED_BRANCH,
	PAIRED_TITLE,
	parseList,
	plain,
	RELEASE_APP,
} from './release-operations/paired-approval.mjs';
import { openVersionPr } from './release-pr-author.mjs';

const KNOWN_LIMIT =
	'The check compares declared APIs, not events. A fragment marked `minor` may change or remove an event. A pass is not proof of compatibility: approving the exact list covers those changes.';
/** GitHub's limit for a pull request's body. */
const BODY_LIMIT = 65_536;

const QUEUE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
	repository(owner: $owner, name: $name) { pullRequest(number: $number) { isInMergeQueue } }
}`;

/** The pull request's text. Nothing here proves who approved the list, so it says who started it. */
export function pairedPrBody(list, env) {
	const run = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
	const json = (entries) => ['~~~~json', ...entries.map((entry) => JSON.stringify(entry)), '~~~~'];
	return `${[
		`Release pull request for exactly two preview packages (dist-tag \`preview\`), from the list given as approved. \`${env.GITHUB_TRIGGERING_ACTOR}\` started ${run}, which checked the list and opened this. The run cannot tell who approved the list.`,
		'',
		'Nothing refreshes this pull request. If it goes stale or conflicts, make and approve a new list (`docs/operations/platform-releases.md`, "Paired preview").',
		'',
		'### Releases',
		'',
		...list.packages.map(
			({ name, version, newVersion, type }) =>
				`- \`${name}\`: ${version} -> ${newVersion} (${type})`
		),
		'',
		'### Approved list',
		'',
		`- Revision: ${list.revision}`,
		`- Output: ${list.output}`,
		`- Release intent: \`${list.intentDigest}\``,
		`- List: \`${listDigest(list)}\` (SHA-256 of the approved line)`,
		'',
		'Fragments:',
		'',
		...json(list.fragments),
		'',
		`API differences accepted by name (${list.apiDifferences.length}):`,
		'',
		...json(list.apiDifferences),
		'',
		'### Known limit',
		'',
		KNOWN_LIMIT,
		'',
		'Merging this pull request into `main` triggers `.github/workflows/release.yml` to verify and publish the reviewed `.release/npm-intent.json`.',
	].join('\n')}\n`;
}

/** Git's configuration for one push with the App's token, which never reaches a command line. */
function credentials(token, env, log) {
	const { GH_TOKEN: _read, PR_TOKEN: _app, ...rest } = process.env;
	const credential = Buffer.from(`x-access-token:${token}`).toString('base64');
	if (env.GITHUB_ACTIONS) log(`::add-mask::${credential}`);
	return {
		...rest,
		GIT_CONFIG_COUNT: '1',
		GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
		GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${credential}`,
	};
}

/**
 * Adds the check job's commit to `root` and refuses any id but the approved one. `git fetch` would
 * also read a repository at that path; `git bundle unbundle` reads only a bundle.
 */
export function receiveApproved({ root, env = process.env }) {
	const list = parseList(env.PAIRED_PREVIEW_LIST);
	const [output] = git(root, ['bundle', 'unbundle', env.PAIRED_PREVIEW_BUNDLE]).split(' ');
	expect(output === list.output, `the check job built ${output}, not the approved output`);
	return { output };
}

export async function openApproved({
	root,
	env = process.env,
	request = githubRequest,
	remote = `https://github.com/${env.GITHUB_REPOSITORY}.git`,
	log = console.log,
	wait = setTimeout,
}) {
	assertStart(env);
	const list = parseList(env.PAIRED_PREVIEW_LIST);
	const token = env.PR_TOKEN;
	expect(token, 'no release App token; a pull request GITHUB_TOKEN opens starts no checks');
	expect(`${env.APP_SLUG}[bot]` === RELEASE_APP.login, `the token is ${env.APP_SLUG}'s`);
	const { output } = list;
	const body = pairedPrBody(list, env);
	expect(body.length <= BODY_LIMIT, 'the pull request body is too long for GitHub');

	const repository = env.GITHUB_REPOSITORY;
	const branch = PAIRED_BRANCH;
	const get = (path, readToken) => request('GET', path, readToken);
	const query = { repository, base: 'main', branch, token: env.GH_TOKEN };
	const existing = await openVersionPr(query, get);
	if (existing) {
		const { number, login } = existing;
		expect(login === RELEASE_APP.login, `pull request #${number} on ${branch} is by ${login}`);
		const [owner, name] = repository.split('/');
		const inQueue = { query: QUEUE_QUERY, variables: { owner, name, number } };
		const { data } = await request('POST', '/graphql', env.GH_TOKEN, inQueue);
		const queued = data?.repository?.pullRequest?.isInMergeQueue;
		expect(queued === false, `pull request #${number} is, or may be, in the merge queue`);
	}

	const gitEnv = credentials(token, env, log);
	const ref = `refs/heads/${branch}`;
	// Git also lists refs whose name only ends like this one.
	const refs = git(root, ['ls-remote', remote, ref], { env: gitEnv }).split('\n');
	const current = refs.map((line) => line.split('\t')).find(([, name]) => name === ref)?.[0] ?? '';
	await assertMainUnmoved(list, env, request);
	if (current !== output)
		git(root, ['push', `--force-with-lease=${ref}:${current}`, remote, `${output}:${ref}`], {
			env: gitEnv,
		});

	const pulls = `/repos/${repository}/pulls`;
	const content = { title: PAIRED_TITLE, body };
	const { number } = existing
		? await request('PATCH', `${pulls}/${existing.number}`, token, content)
		: await request('POST', pulls, token, { ...content, head: branch, base: 'main' });
	const { author } = await get(`/repos/${repository}/commits/${output}`, env.GH_TOKEN);
	expect(
		author?.login === RELEASE_APP.login,
		`GitHub credits the commit to ${author?.login}, not to the release App`
	);
	// Last, and in one read, so that success always means an open pull request that holds the
	// approved commit for `main`. GitHub may show a push on its pull request a moment later. `main`
	// itself may move from here on, as under any open pull request.
	for (let tries = 1; ; tries++) {
		const { state, head, base } = await get(`${pulls}/${number}`, env.GH_TOKEN);
		expect(state === 'open', `pull request #${number} closed meanwhile; start a new run`);
		expect(base.ref === 'main', `pull request #${number} is for ${base.ref}, not main`);
		if (head.sha === output) break;
		expect(tries < 10, `pull request #${number} is at ${head.sha}, not the approved commit`);
		await wait(3000);
	}
	return { branch, number, output, status: existing ? 'updated' : 'opened' };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	try {
		const steps = { receive: receiveApproved, open: openApproved };
		const [name, ...rest] = process.argv.slice(2);
		expect(Object.hasOwn(steps, name ?? '') && !rest.length, 'expected receive or open');
		const result = await steps[name]({ root: process.cwd() });
		process.stdout.write(`${JSON.stringify(result)}\n`);
	} catch (error) {
		console.error(plain(`release-paired-open: ${error.message}`));
		process.exitCode = 1;
	}
}
