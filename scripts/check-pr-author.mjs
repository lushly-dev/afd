#!/usr/bin/env node
/**
 * ci-ok's author rule (lushly-dev/afd#4150): a pull request passes only when its head branch is in
 * this repository and its author is on the `pullRequests` list in scripts/policy/trusted-authors.json.
 * A change to a guarded path (`GUARDED_PATHS`: the list, this script, and the January round's list,
 * checker and workflow) also needs the owner's approval of the pull request's head commit, in an
 * unedited comment of the owner's own. Anything it cannot read (the author, the
 * head repository, the commits, the comments, the list) fails, never passes.
 *
 * ci-ok runs this file and the list from the commit the change is built on, so a pull request's
 * own edit to them does not judge it. ci-ok.yml itself, which calls this, runs from the change
 * under test, so a pull request that removes the step escapes it (see SECURITY.md).
 *
 * What changed is read from commits, never from a listing that can move under the run: on a pull
 * request, between the merge base of `--base` and `--head` (the event's commits; a pull request
 * whose head has moved since fails, and the run for its newer head judges it), and on a merge
 * group, between the group's base and head commits. A merge group is judged through the pull
 * request its branch names; the entries queued ahead of it are judged in their own runs, which
 * holds because the queue merges a group only when every entry's checks pass (ALLGREEN).
 *
 * Usage:
 *   node scripts/check-pr-author.mjs --pull-request <number> --base <sha> --head <sha>
 *   node scripts/check-pr-author.mjs --merge-group <gh-readonly-queue/<base>/pr-<n>-<sha>>
 *       --base <sha> --head <sha>
 * with GITHUB_TOKEN and GITHUB_REPOSITORY set (GITHUB_API_URL and GITHUB_GRAPHQL_URL optional), as ci-ok runs it.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The list's path in the repository. */
export const LIST_PATH = 'scripts/policy/trusted-authors.json';

/**
 * The paths a pull request may change only with the owner's approval: the list and this rule, and
 * the January round's list, its checker and the workflow that runs both rules from main (#5308).
 */
export const GUARDED_PATHS = [
	LIST_PATH,
	'scripts/check-pr-author.mjs',
	'scripts/policy/january-breaks.json',
	'scripts/check-january-breaks.mjs',
	'.github/workflows/author-gate.yml',
];

/** The list beside this script: the base commit's own when ci-ok runs it. */
const LIST_FILE = join(dirname(fileURLToPath(import.meta.url)), 'policy', 'trusted-authors.json');

/**
 * The owner's approval of a change to a guarded path, a line of its own in a comment on the pull
 * request, naming the full head commit the owner read. A later push needs a new approval.
 */
export const APPROVAL = /^Trusted authors change: approved at ([0-9a-f]{40})\s*$/gm;

// A merge group's branch, `gh-readonly-queue/<base>/pr-<n>-<sha>`, as findings.mjs reads it.
const QUEUE_REF = /^(?:refs\/heads\/)?gh-readonly-queue\/[^/]+(?:\/[^/]+)*\/pr-(\d+)-[0-9a-f]{40}$/;
const SHA = /^[0-9a-f]{40}$/;

const MAX_COMMENT_PAGES = 50;

export const INSTEAD =
	'What happens instead: no agent approves, queues or merges this pull request. The owner reads the change and, if they accept it, pushes it to a branch in this repository under a pull request of their own (CONTRIBUTING.md).';

const ACCOUNT_TYPES = new Set(['User', 'Bot']);

/**
 * The pull request list from the list file's text. Throws on anything it cannot read: a list that
 * does not parse is never an empty one. Other keys (the issues list, account ids) are left alone.
 */
export function parseList(text) {
	let data;
	try {
		data = JSON.parse(text);
	} catch (error) {
		throw new Error(`${LIST_PATH} does not parse: ${error.message}`);
	}
	const entries = data?.pullRequests;
	if (!Array.isArray(entries) || entries.length === 0)
		throw new Error(`${LIST_PATH} has no pullRequests list`);
	for (const [index, entry] of entries.entries()) {
		const where = `${LIST_PATH} pullRequests[${index}]`;
		if (typeof entry?.login !== 'string' || !/^[A-Za-z0-9-]+(?:\[bot\])?$/.test(entry.login))
			throw new Error(`${where} has no login GitHub could give`);
		if (!ACCOUNT_TYPES.has(entry.type))
			throw new Error(`${where} has type ${JSON.stringify(entry.type)}, not User or Bot`);
		if (entry.type === 'Bot' && !entry.login.endsWith('[bot]'))
			throw new Error(`${where} is a Bot, whose login ends in [bot]`);
		if (entry.type === 'User' && entry.login.endsWith('[bot]'))
			throw new Error(`${where} is a User, whose login has no [bot]`);
		if (typeof entry.role !== 'string' || entry.role.trim() === '')
			throw new Error(`${where} has no role`);
	}
	const owners = entries.filter((entry) => entry.role === 'owner');
	if (owners.length === 0 || owners.some((entry) => entry.type !== 'User'))
		throw new Error(`${LIST_PATH} names no owner, or an owner that is not a User`);
	return entries;
}

/** The list entry an account matches, by type and login (GitHub logins ignore case), if any. */
export function listed(list, account) {
	return list.find(
		(entry) =>
			entry.type === account?.type &&
			entry.login.toLowerCase() === String(account?.login ?? '').toLowerCase()
	);
}

const text = (value) => typeof value === 'string' && value !== '';

/**
 * Whether a comment is the owner's approval of `sha`: written by a list entry with role `owner`,
 * never edited (a repository writer can edit another's comment; GraphQL's `lastEditedAt` is null
 * only for a comment never edited), with the approval on a line of its own. `comment` is
 * `{ user: { login, type }, body, lastEditedAt }`.
 */
export function approves(comment, list, sha) {
	const owners = list.filter((entry) => entry.role === 'owner');
	return (
		SHA.test(sha ?? '') &&
		owners.some((owner) => listed([owner], comment?.user)) &&
		Object.hasOwn(comment, 'lastEditedAt') &&
		comment.lastEditedAt === null &&
		typeof comment.body === 'string' &&
		[...comment.body.matchAll(APPROVAL)].some((match) => match[1] === sha)
	);
}

/**
 * The verdict on one pull request: `pull` as REST's pull request, `changed` the guarded paths the
 * change alters, `comments` (read only when there are any) its comments as `approves` takes them,
 * `head`, on a pull request, the commit this run checks, and `unbound`, on a merge group, the
 * changed paths whose content there is not their content at the pull request's head. Returns
 * `{ ok, reasons }`; every reason is one the owner can act on.
 */
export function judge({ pull, changed, comments, list, repository, head, unbound = [] }) {
	const reasons = [];
	const user = pull?.user;
	if (!text(user?.login) || !text(user?.type))
		reasons.push('its author could not be read, so it is treated as outside');
	else if (!listed(list, user))
		reasons.push(
			`its author, ${user.login} (${user.type}), is not on the pullRequests list in ${LIST_PATH}`
		);
	const from = pull?.head?.repo;
	const into = pull?.base?.repo;
	if (
		!text(from?.full_name) ||
		!text(into?.full_name) ||
		!Number.isInteger(from?.id) ||
		!Number.isInteger(into?.id)
	)
		reasons.push(
			'its head repository could not be read (a deleted fork reads this way), so it is treated as outside'
		);
	else if (
		from.id !== into.id ||
		from.full_name.toLowerCase() !== into.full_name.toLowerCase() ||
		into.full_name.toLowerCase() !== repository.toLowerCase()
	)
		reasons.push(`its head branch is in ${from.full_name}, not in ${repository}`);
	const sha = pull?.head?.sha;
	const shown = text(sha) ? sha : '(unreadable)';
	if (head !== undefined && sha !== head)
		reasons.push(
			`its head is now ${shown}, not ${head}, the commit this run checks; the run for its newest head judges it`
		);
	if (changed.length > 0 && !(comments ?? []).some((comment) => approves(comment, list, sha)))
		reasons.push(
			`it changes ${changed.join(' and ')}, and no unedited comment of the owner's approves its head commit ${shown}. After reading the change, the owner comments "Trusted authors change: approved at <head sha>" on a line of its own and re-runs ci-ok; no agent writes that comment`
		);
	if (unbound.length > 0)
		reasons.push(
			`the merge group's ${unbound.join(' and ')} is not what the pull request's head ${shown} holds, which is what an approval names`
		);
	return { ok: reasons.length === 0, reasons };
}

function headers(token) {
	return {
		accept: 'application/vnd.github+json',
		'x-github-api-version': '2022-11-28',
		...(token ? { authorization: `Bearer ${token}` } : {}),
	};
}

/** A GET's JSON; anything but success throws. */
async function getJson(url, { token, fetchImpl }) {
	const response = await fetchImpl(url, { headers: headers(token) });
	if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
	return response.json();
}

/** A GraphQL query's data; a failed request or any error in the reply throws. */
async function graphql(github, query, variables) {
	const { graphqlUrl, token, fetchImpl } = github;
	const response = await fetchImpl(graphqlUrl, {
		method: 'POST',
		headers: { ...headers(token), 'content-type': 'application/json' },
		body: JSON.stringify({ query, variables }),
	});
	if (!response.ok) throw new Error(`${graphqlUrl}: ${response.status} ${await response.text()}`);
	const reply = await response.json();
	if (Array.isArray(reply?.errors) && reply.errors.length > 0)
		throw new Error(`GraphQL: ${reply.errors.map((error) => error?.message).join('; ')}`);
	if (reply?.data?.repository == null) throw new Error('GraphQL: no repository in the reply');
	return reply.data.repository;
}

/** Git's modes for a regular file (0o100644) and an executable one (0o100755). */
const REGULAR_FILE_MODES = [0o100644, 0o100755];

const DIRECTORIES = [...new Set(GUARDED_PATHS.map((path) => posix.dirname(path)))];

/**
 * Each guarded path's Git tree entry at `sha` as `<mode>:<object id>`, or null where it is absent,
 * so a change of mode counts as well as one of content. Throws when the commit cannot be read.
 */
export async function guardedEntries(github, sha) {
	const query = `query($owner: String!, $name: String!, $commit: String!, ${DIRECTORIES.map((_, i) => `$d${i}: String!`).join(', ')}) {
  repository(owner: $owner, name: $name) {
    commit: object(expression: $commit) { __typename }
    ${DIRECTORIES.map((_, i) => `d${i}: object(expression: $d${i}) { __typename ... on Tree { entries { name mode oid } } }`).join('\n    ')}
  }
}`;
	const variables = { owner: github.owner, name: github.name, commit: sha };
	for (const [i, directory] of DIRECTORIES.entries()) variables[`d${i}`] = `${sha}:${directory}`;
	const repository = await graphql(github, query, variables);
	if (repository.commit?.__typename !== 'Commit')
		throw new Error(`commit ${sha} could not be read`);
	const entries = new Map();
	for (const path of GUARDED_PATHS) {
		const tree = repository[`d${DIRECTORIES.indexOf(posix.dirname(path))}`];
		if (tree === null) {
			entries.set(path, null);
			continue;
		}
		if (tree?.__typename !== 'Tree' || !Array.isArray(tree.entries))
			throw new Error(`${posix.dirname(path)} at ${sha} is not a directory GitHub could list`);
		const entry = tree.entries.find((candidate) => candidate?.name === posix.basename(path));
		if (entry === undefined) entries.set(path, null);
		else if (!Number.isInteger(entry.mode) || !SHA.test(entry.oid ?? ''))
			throw new Error(`${path} at ${sha} has no mode and object id GitHub could give`);
		// A symlink's object is only its target's name, so its target could change unseen.
		else if (!REGULAR_FILE_MODES.includes(entry.mode))
			throw new Error(
				`${path} at ${sha} is not a regular file (mode ${entry.mode.toString(8)}), so its content cannot be compared`
			);
		else entries.set(path, `${entry.mode}:${entry.oid}`);
	}
	return entries;
}

/** The pull request's comments, every page, as `approves` takes them. */
async function comments(github, number) {
	const query = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      comments(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { author { __typename login } body lastEditedAt }
      }
    }
  }
}`;
	const found = [];
	let after = null;
	for (let page = 1; ; page++) {
		if (page > MAX_COMMENT_PAGES)
			throw new Error(`more than ${MAX_COMMENT_PAGES} pages of comments`);
		const repository = await graphql(github, query, {
			owner: github.owner,
			name: github.name,
			number,
			after,
		});
		const connection = repository.pullRequest?.comments;
		if (!Array.isArray(connection?.nodes) || typeof connection?.pageInfo?.hasNextPage !== 'boolean')
			throw new Error(`pull request #${number}'s comments could not be read`);
		for (const node of connection.nodes)
			found.push({
				user: node?.author ? { login: node.author.login, type: node.author.__typename } : null,
				body: node?.body,
				...(Object.hasOwn(node ?? {}, 'lastEditedAt') ? { lastEditedAt: node.lastEditedAt } : {}),
			});
		if (!connection.pageInfo.hasNextPage) return found;
		after = connection.pageInfo.endCursor;
		if (!text(after))
			throw new Error(`pull request #${number}'s comments have no next page cursor`);
	}
}

/**
 * Reads one pull request from GitHub and judges it. What changed is read between the merge base
 * of `base` and `head` and `head`, from those commits. `pullHead` is given on a pull request,
 * where it must still be the pull request's head; on a merge group, whose head is not the pull
 * request's, each changed path must hold there what it holds at the pull request's head, the
 * commit an approval names. Throws on a read that fails, which the caller turns into a failure:
 * an unreadable pull request never passes.
 */
export async function readAndJudge({ repository, number, base, head, pullHead, github, list }) {
	const root = `${github.api.replace(/\/+$/, '')}/repos/${repository}`;
	const pull = await getJson(`${root}/pulls/${number}`, github);
	const compare = await getJson(`${root}/compare/${base}...${head}?per_page=1`, github);
	const mergeBase = compare?.merge_base_commit?.sha;
	if (!SHA.test(mergeBase ?? '')) throw new Error(`${base}...${head} has no readable merge base`);
	const before = await guardedEntries(github, mergeBase);
	const after = await guardedEntries(github, head);
	const changed = GUARDED_PATHS.filter((path) => before.get(path) !== after.get(path));
	let unbound = [];
	const sha = pull?.head?.sha;
	if (changed.length > 0 && pullHead === undefined) {
		if (!SHA.test(sha ?? '')) throw new Error(`pull request #${number}'s head could not be read`);
		const approved = await guardedEntries(github, sha);
		unbound = changed.filter((path) => approved.get(path) !== after.get(path));
	}
	const found = changed.length > 0 ? await comments(github, number) : [];
	return judge({ pull, changed, comments: found, list, repository, head: pullHead, unbound });
}

const USAGE =
	'Usage: node scripts/check-pr-author.mjs (--pull-request <number> | --merge-group <queue branch>) --base <sha> --head <sha>';
const usage = (reason) => ({ code: 2, out: `pr-author: ${reason}\n${USAGE}\n\n${INSTEAD}` });

function parseArguments(argv) {
	const options = {};
	for (let i = 0; i < argv.length; i += 2) {
		const [key, value] = [argv[i], argv[i + 1]];
		const name = key?.startsWith('--') ? key.slice(2) : undefined;
		if (!['pull-request', 'merge-group', 'base', 'head'].includes(name) || value === undefined)
			return { reason: 'expected --name value pairs' };
		if (Object.hasOwn(options, name)) return { reason: `--${name} given twice` };
		options[name] = value;
	}
	return { options };
}

/**
 * The command line. `env` holds GITHUB_TOKEN, GITHUB_REPOSITORY and, optionally, GITHUB_API_URL and GITHUB_GRAPHQL_URL;
 * `readList` returns the list file's text. Returns `{ code, out }`.
 */
export async function main(
	argv,
	{ env = process.env, fetchImpl = fetch, readList = () => readFileSync(LIST_FILE, 'utf8') } = {}
) {
	const { options, reason } = parseArguments(argv);
	if (reason) return usage(reason);
	const group = options['merge-group'];
	if ((group === undefined) === (options['pull-request'] === undefined))
		return usage('takes one of --pull-request <number> or --merge-group <queue branch>');
	const number = group !== undefined ? QUEUE_REF.exec(group)?.[1] : options['pull-request'];
	if (number === undefined)
		return usage(
			`--merge-group is the merge group's branch, gh-readonly-queue/<base>/pr-<n>-<sha>: ${JSON.stringify(group)}`
		);
	if (!/^[1-9]\d*$/.test(number)) return usage("--pull-request is the pull request's number");
	for (const name of ['base', 'head'])
		if (!SHA.test(options[name] ?? '')) return usage(`--${name} is a full commit SHA`);
	const repository = env.GITHUB_REPOSITORY ?? '';
	if (!/^[\w.-]+\/[\w.-]+$/.test(repository))
		return usage('GITHUB_REPOSITORY must name the repository, as owner/name');
	let list;
	try {
		list = parseList(readList());
	} catch (error) {
		return {
			code: 1,
			out: `pr-author: the list could not be read, so nothing passes: ${error.message}\n\n${INSTEAD}`,
		};
	}
	let verdict;
	try {
		verdict = await readAndJudge({
			repository,
			number: Number(number),
			base: options.base,
			head: options.head,
			pullHead: group === undefined ? options.head : undefined,
			github: {
				api: env.GITHUB_API_URL || 'https://api.github.com',
				graphqlUrl: env.GITHUB_GRAPHQL_URL || 'https://api.github.com/graphql',
				owner: repository.split('/')[0],
				name: repository.split('/')[1],
				token: env.GITHUB_TOKEN,
				fetchImpl,
			},
			list,
		});
	} catch (error) {
		return {
			code: 1,
			out: `pr-author: pull request #${number} could not be read, so it fails: ${error.message}\n\n${INSTEAD}`,
		};
	}
	if (verdict.ok)
		return {
			code: 0,
			out: `pr-author: pull request #${number} is from a listed author, on a branch in ${repository}`,
		};
	return {
		code: 1,
		out: [
			`pr-author: pull request #${number} fails the author rule:`,
			...verdict.reasons.map((reason) => `  - ${reason}`),
			'',
			INSTEAD,
		].join('\n'),
	};
}

/** Whether node was started on this file. Real paths, so a symlink or junction cannot skip the CLI. */
function isEntry() {
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (process.argv[1] && isEntry()) {
	const { code, out } = await main(process.argv.slice(2));
	(code === 0 ? console.log : console.error)(out);
	process.exitCode = code;
}
