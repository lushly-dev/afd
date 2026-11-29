/**
 * The `Found-by:` line a landing `fix` commit carries: how its bug was found and its class, so
 * that escapes and review findings can be grouped together (docs/features/active/
 * test-effectiveness, "Fix commits and escapes").
 *
 *   Found-by: <channel> <class> [#issue]
 *
 * One line per issue where a commit closes several. The line is read here exactly as Botcore's
 * fix-commit inventory reads it (`found_by` and `FIX` in
 * endpoints/botcore/src/botcore/commands/gate_outcome/main.py, the lists in its record.py): a
 * line whose key is `found-by:` in any case, anywhere in the message, and two or three words,
 * each in any case, split and ended as Python splits and ends them. A line the inventory could
 * not read is refused here, so a missing or mistyped line is never counted as `absent` or
 * `unknown` on main. One difference is left: `#issue` takes ASCII digits only, where Python's
 * `\d` takes any decimal digit, so a number in another script is refused here.
 *
 * A fix that closes issues names each in a line of its own when it closes several, and names its
 * one issue, or none, when it closes one: the inventory gives an issue the line that names it,
 * else a line that names none (`Fix.found` in gate_outcome/report_areas.py). The issues are those
 * its message closes with GitHub's closing words (`closes` in main.py) and those its pull request
 * closes (`closingIssuesReferences`), so only `ci-ok`, which reads the pull request, asks this.
 *
 * The inventory tells a fix by git's subject (`%s`) and reads the lines from the whole message
 * (`%B`), so a caller passes both as git reads them from the commit that lands; `gitSubject` gives
 * git's subject of a message that is not a commit yet. Only the commit that lands is asked:
 * `pnpm branch:squash` checks the commit it would move the branch to, and the factory lane's fold
 * checks its own (botcore-factory's `squash.py`). A branch's own `fix` commits that answer its
 * review carry none.
 *
 * `ci-ok` runs this module from the base, on pull requests opened from FOUND_BY_SINCE on:
 *
 *   node scripts/found-by.mjs --pull-request   every commit of its own the pull request holds, when
 *                                              the base's queue rebases; GITHUB_TOKEN,
 *                                              GITHUB_REPOSITORY, GITHUB_BASE_REF and PR_NUMBER set
 *   node scripts/found-by.mjs --merge-group    every commit the merge group holds that its target
 *                                              branch does not, as the queue will land them: its
 *                                              own by the pull request HEAD_REF names, one ahead by
 *                                              the queue branch that holds it; GITHUB_TOKEN,
 *                                              GITHUB_REPOSITORY, BASE_REF, HEAD_SHA and HEAD_REF set
 *
 * Exit 0 when every fix that lands says how it was found (or the pull request predates the rule),
 * 1 when one does not, 2 on a failed read. Its base checkout holds only the scripts ci-ok names,
 * so it imports only scripts/findings-lists.mjs and scripts/commit-credit.mjs, which ci-ok also
 * fetches.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeGroupCommits, queueMergeMethod } from './commit-credit.mjs';
import { CHANNELS, CLASSES } from './findings-lists.mjs';

// The channel and class lists live in findings-lists.mjs, which findings-lists.test.mjs holds to
// Botcore's record.py. ci-ok's step two fetches it with this module from the base.
export { CHANNELS, CLASSES };

const FIX = /^fix(?:\([^)\n]*\))?!?:/;
// One line of a message as Python's `re.MULTILINE` sees it: lines end at `\n` alone, so `.`
// takes a `\r`, a U+2028 or a U+2029 as it does, which JavaScript's `m` flag would end a line at.
const FOUND_BY = /^found-by:[ \t]*(.*?)[ \t]*$/is;
// The characters Python's `str.split()` breaks words at, where `\s` differs (U+FEFF is not one;
// U+001C to U+001F and U+0085 are).
// biome-ignore lint/suspicious/noControlCharactersInRegex: Python's str.split() breaks at U+001C to U+001F
const SPACE = /[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;
const ISSUE = /^#(\d+)$/;

/** Whether a subject is of type `fix` (`fix:`, `fix(scope):`, either with `!`). */
export function isFix(subject) {
	return FIX.test(subject);
}

/** git's own `isspace`, which git trims and skips lines by: no vertical tab or form feed. */
const GIT_SPACE = /^[\t\n\r ]*$/;

/**
 * A message's subject as git's `%s` gives it: blank lines at the start skipped, then the first
 * paragraph's lines, each without its trailing white space, joined by single spaces.
 */
export function gitSubject(message) {
	const lines = message.split('\n');
	let at = 0;
	while (at < lines.length && GIT_SPACE.test(lines[at])) at += 1;
	const subject = [];
	for (; at < lines.length && !GIT_SPACE.test(lines[at]); at += 1)
		subject.push(lines[at].replace(/[\t\n\r ]+$/, ''));
	return subject.join(' ');
}

/**
 * A message's `Found-by:` lines: `lines` as `[channel, class, issue or null]`, each once, and
 * `unread`, the text of each line not on the lists.
 */
export function foundBy(message) {
	const lines = [];
	const unread = [];
	for (const text of message.split('\n')) {
		const match = FOUND_BY.exec(text);
		if (match === null) continue;
		const words = match[1].split(SPACE).filter(Boolean);
		const issue = words.length === 3 ? ISSUE.exec(words[2]) : null;
		if (
			(words.length !== 2 && words.length !== 3) ||
			!CHANNELS.includes(words[0].toLowerCase()) ||
			!CLASSES.includes(words[1].toLowerCase()) ||
			(words.length === 3 && issue === null)
		) {
			unread.push(match[0]);
			continue;
		}
		// Python's int has no limit: a number past 2^53 stays exact, and two such lines stay two.
		const number = issue ? BigInt(issue[1]) : null;
		const line = [
			words[0].toLowerCase(),
			words[1].toLowerCase(),
			number === null || number > BigInt(Number.MAX_SAFE_INTEGER) ? number : Number(number),
		];
		if (!lines.some((seen) => seen.every((part, at) => part === line[at]))) lines.push(line);
	}
	return { lines, unread };
}

/** What to write, with both lists, for a refusal's last lines. */
export const FOUND_BY_HELP = [
	'Write one line for each issue it closes: Found-by: <channel> <class> [#issue],',
	`  channel: ${CHANNELS.join(', ')}`,
	`  class: ${CLASSES.join(', ')}`,
	'as in "Found-by: use contract #123". A fix that no issue tracks leaves the number out.',
];

/**
 * Why a commit whose whole message is `message` cannot land: empty for one whose subject is not a
 * `fix`, or a `fix` whose every `Found-by:` line reads and that has at least one. `subject` is
 * git's `%s` of that commit; without it, `gitSubject(message)`.
 */
export function foundByProblems(message, subject = gitSubject(message)) {
	if (!isFix(subject)) return [];
	const { lines, unread } = foundBy(message);
	const problems = unread.map(
		(line) => `"${line}" is not a line the inventory can read: replace or remove it.`
	);
	if (lines.length === 0 && unread.length === 0)
		problems.push('It is a fix and has no Found-by line, which says how the bug was found.');
	return problems;
}

/**
 * The rule's date: `ci-ok` asks pull requests opened from then on, so one opened before the rule
 * reached `ci-ok` is not refused for a commit written before it.
 */
export const FOUND_BY_SINCE = '2026-11-30T00:00:00Z';

// GitHub's closing words, then the issue, as gate_outcome's `CLOSING` reads them.
const CLOSING =
	/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?[ \t]+(?:([\w.-]+\/[\w.-]+)#(\d+)|#(\d+)|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+))/gi;
// A merge group's branch names its pull request.
const QUEUE_REF = /^refs\/heads\/gh-readonly-queue\/[^/]+(?:\/[^/]+)*\/pr-(\d+)-[0-9a-f]{40}$/;

/** The issues of `repository` a message closes with GitHub's closing words, each once, sorted. */
export function closes(message, repository) {
	const found = new Set();
	for (const match of message.matchAll(CLOSING)) {
		const other = match[1] ?? match[4];
		if (other !== undefined && other.toLowerCase() !== repository.toLowerCase()) continue;
		found.add(Number(match[2] ?? match[3] ?? match[5]));
	}
	return [...found].sort((a, b) => a - b);
}

/**
 * Why a commit cannot land, `foundByProblems` and, for a fix whose lines all read, each issue it
 * closes (`closed`) that no line gives a class: several need a line each, naming it; one takes the
 * line that names it or a line that names none.
 */
export function landingProblems(message, closed = [], subject = gitSubject(message)) {
	const found = foundByProblems(message, subject);
	if (found.length > 0 || !isFix(subject)) return found;
	const { lines } = foundBy(message);
	const named = new Set(
		lines
			.map(([, , issue]) => issue)
			.filter((issue) => issue !== null)
			.map(String)
	);
	const bare = lines.some(([, , issue]) => issue === null);
	const issues = [...new Set(closed)].sort((a, b) => a - b);
	for (const issue of issues)
		if (!named.has(String(issue)) && !(issues.length === 1 && bare))
			found.push(
				issues.length === 1
					? `It closes #${issue}, and no Found-by line names it or leaves the number out.`
					: `It closes #${issue} among ${issues.length} issues, and no Found-by line names it: each needs its own.`
			);
	return found;
}

async function request(url, { token, fetchImpl, method = 'GET', body }) {
	const response = await fetchImpl(url, {
		method,
		headers: {
			accept: 'application/vnd.github+json',
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...(body ? { 'content-type': 'application/json' } : {}),
		},
		...(body ? { body: JSON.stringify(body) } : {}),
	});
	if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
	return response.json();
}

/** GitHub's GraphQL root for its REST root: the same host, or GHES's `/api` for `/api/v3`. */
const graphqlUrl = (api) => api.replace(/\/+$/, '').replace(/\/api\/v3$/, '/api');

const PULL_REQUEST = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    createdAt commits { totalCount }
    closingIssuesReferences(first: 100) { totalCount nodes { number repository { nameWithOwner } } }
  } } }`;

/**
 * When a pull request was opened, how many commits it has and the issues of `repository` it
 * closes, from GitHub's GraphQL API; a list that may be cut short is refused rather than read in
 * part. An issue the token cannot see, in another repository, comes back as an empty node with an
 * error under the list: it is left out, as gate_outcome leaves out a node it cannot read, since
 * only this repository's issues count.
 */
export async function pullRequestFacts({
	repository,
	number,
	token,
	api = 'https://api.github.com',
	fetchImpl = fetch,
}) {
	const [owner, name] = repository.split('/');
	const body = await request(`${graphqlUrl(api)}/graphql`, {
		token,
		fetchImpl,
		method: 'POST',
		body: { query: PULL_REQUEST, variables: { owner, name, number } },
	});
	const pull = body?.data?.repository?.pullRequest;
	const errors = (body?.errors ?? []).filter(
		(error) => !(Array.isArray(error?.path) && error.path.includes('closingIssuesReferences'))
	);
	if (errors.length > 0 || !pull || typeof pull.createdAt !== 'string')
		throw new Error(
			`pull request #${number} could not be read: ${JSON.stringify(errors.length > 0 ? errors : body)}`
		);
	const refs = pull.closingIssuesReferences;
	if (!Array.isArray(refs?.nodes) || refs.nodes.length !== refs.totalCount)
		throw new Error(`pull request #${number}: not a whole list of the issues it closes`);
	const issues = refs.nodes
		.filter(
			(node) =>
				Number.isInteger(node?.number) &&
				(node.repository?.nameWithOwner ?? repository).toLowerCase() === repository.toLowerCase()
		)
		.map((node) => node.number);
	return { createdAt: pull.createdAt, commits: pull.commits?.totalCount, closes: issues };
}

/**
 * A pull request's commits, oldest first, merges marked by their parents. GitHub lists at most
 * 250, so a list that does not hold every commit GraphQL counts (`total`) is refused.
 */
async function pullRequestCommits({ repository, number, total, token, api, fetchImpl }) {
	const commits = [];
	for (let page = 1; page <= 3; page++) {
		const url = `${api}/repos/${repository}/pulls/${number}/commits?per_page=100&page=${page}`;
		const batch = await request(url, { token, fetchImpl });
		for (const item of batch)
			commits.push({
				sha: item.sha,
				message: item.commit.message,
				parents: (item.parents ?? []).map((parent) => parent.sha),
			});
		if (batch.length < 100) break;
	}
	// GitHub lists at most 250, so a list of 250 may be cut short.
	if (commits.length < 250 && commits.length === total) return commits;
	if (commits.length < 250)
		throw new Error(
			`pull request #${number} listed ${commits.length} commits of the ${total} it has: run the check again`
		);
	throw new Error(
		`pull request #${number} lists 250 commits or more, more than GitHub returns: check it by hand`
	);
}

const opened = (facts, since) => Date.parse(facts.createdAt) >= Date.parse(since);

/**
 * What `ci-ok` finds in a pull request: `skipped` with why, or the problems of each commit of its
 * own, by its message and the issues it and the pull request close. `method` is how the base's
 * merge queue lands it (commit-credit's `queueMergeMethod`): a rebase lands each commit of its own
 * and drops its merges, so those are asked; a squash lands a commit only the merge group holds.
 */
export async function pullRequestProblems({
	repository,
	number,
	token,
	api = 'https://api.github.com',
	fetchImpl = fetch,
	since = FOUND_BY_SINCE,
	method = 'REBASE',
}) {
	if (!/^[1-9]\d*$/.test(String(number ?? '')))
		throw new Error("PR_NUMBER must be the pull request's number");
	const facts = await pullRequestFacts({
		repository,
		number: Number(number),
		token,
		api,
		fetchImpl,
	});
	if (!opened(facts, since))
		return {
			skipped: `pull request #${number} was opened at ${facts.createdAt}, before the rule (${since})`,
		};
	// A queue that squashes lands a commit GitHub writes, which only the merge group holds.
	if (method === 'SQUASH')
		return { skipped: 'the merge queue squashes, so its merge group checks the commit it builds' };
	const commits = await pullRequestCommits({
		repository,
		number,
		total: facts.commits,
		token,
		api,
		fetchImpl,
	});
	const found = [];
	let checked = 0;
	for (const commit of commits) {
		if (commit.parents.length > 1) continue;
		checked += 1;
		const closed = [...closes(commit.message, repository), ...facts.closes];
		for (const problem of landingProblems(commit.message, closed))
			found.push({ sha: commit.sha, problem });
	}
	return { checked, problems: found };
}

/**
 * The pull request each commit the merge queue built belongs to, by the commit's id, from the
 * queue's own branches: each group is `gh-readonly-queue/<base>/pr-<n>-<sha>`, at the commit the
 * queue made for pull request n (on 2026-11-29 the one branch's tip was the commit GraphQL's
 * `mergeQueue` entry named). The map rests on GitHub's ids, never on what a message says, and it
 * trusts that the queue alone writes there, as GitHub's "read-only" name for those branches says.
 * Reading it needs only `contents: read`; GraphQL's `mergeQueue` is not read, since a workflow's
 * token is not known to reach it. Where the branches cannot be read, the commits ahead are asked
 * with no pull request, which takes away only their exemption. So does a group ahead that lands,
 * its branch gone, between the comparison and this read: a race of seconds that refuses at worst,
 * and queueing again mends.
 */
export async function queueEntries({
	repository,
	branch,
	token,
	api = 'https://api.github.com',
	fetchImpl = fetch,
	warn = console.error,
}) {
	const entries = new Map();
	try {
		for (let page = 1; ; page++) {
			if (page > 10) throw new Error('more than 1,000 queue branches');
			const url = `${api}/repos/${repository}/git/matching-refs/heads/gh-readonly-queue/${branch}/?per_page=100&page=${page}`;
			const refs = await request(url, { token, fetchImpl });
			if (!Array.isArray(refs)) throw new Error(`${url}: not a list of refs`);
			const known = entries.size;
			for (const ref of refs) {
				const number = QUEUE_REF.exec(ref?.ref ?? '')?.[1];
				if (number !== undefined && /^[0-9a-f]{40}$/.test(ref.object?.sha ?? ''))
					entries.set(ref.object.sha, number);
			}
			// A short page ends the list; so does one that adds nothing, should GitHub not page it.
			if (refs.length < 100 || entries.size === known) break;
		}
	} catch (error) {
		warn(
			`found-by: the merge queue's branches could not be read (${error.message}): commits ahead are asked as if their pull requests were new`
		);
	}
	return entries;
}

/**
 * What `ci-ok` finds in a merge group: each commit it holds that its target branch does not, as
 * the queue will land it. The group's own commit is read with the pull request its branch names
 * (`HEAD_REF`), and a commit queued ahead with the pull request whose queue branch holds it. A
 * commit whose pull request was opened before the rule is not asked; one whose pull request cannot
 * be told is asked, with the issues its message closes. A problem of a commit ahead says so
 * (`ahead`): it is that pull request's to fix, not this one's.
 */
export async function mergeGroupProblems({
	repository,
	base,
	head,
	headRef,
	token,
	api = 'https://api.github.com',
	fetchImpl = fetch,
	since = FOUND_BY_SINCE,
	warn = console.error,
}) {
	const own = QUEUE_REF.exec(headRef ?? '')?.[1];
	if (own === undefined)
		throw new Error(
			"HEAD_REF must be the merge group's branch, refs/heads/gh-readonly-queue/<base>/pr-<n>-<sha>"
		);
	const commits = await mergeGroupCommits({ repository, base, head, token, api, fetchImpl });
	const branch = base.replace(/^refs\/heads\//, '');
	const entries =
		commits.length > 1
			? await queueEntries({ repository, branch, token, api, fetchImpl, warn })
			: new Map();
	const facts = new Map();
	const found = [];
	let checked = 0;
	for (const commit of commits) {
		const number = commit.sha === head ? own : entries.get(commit.sha);
		let pull = null;
		if (number !== undefined) {
			if (!facts.has(number))
				facts.set(
					number,
					await pullRequestFacts({ repository, number: Number(number), token, api, fetchImpl })
				);
			pull = facts.get(number);
			if (!opened(pull, since)) continue;
		}
		checked += 1;
		const closed = [...closes(commit.message, repository), ...(pull?.closes ?? [])];
		for (const problem of landingProblems(commit.message, closed))
			found.push({ sha: commit.sha, problem, ...(commit.sha === head ? {} : { ahead: true }) });
	}
	return { checked, problems: found };
}

/** What a refusal of only commits queued ahead says: they are another pull request's. */
export const AHEAD_FIX = [
	'A commit marked "(queued ahead)" belongs to a pull request queued ahead of this one, not to it:',
	'that pull request has to correct it. Queue this one again once that one has landed or left.',
];

/** What a refusal in `ci-ok` says to do, after the problems and FOUND_BY_HELP. */
export const CI_FIX = [
	'Correct the commit that lands: git commit --amend, then pnpm branch:squash --pr <number> and',
	'the push it prints. In the merge queue, the pull request has left it: fix it and queue it again.',
];

/**
 * The command line: `env` as `ci-ok` sets it, GitHub through `fetchImpl`, and what it says through
 * `log` and `fail`. Returns the exit code.
 */
export async function main(
	argv,
	{ env = process.env, fetchImpl = fetch, log = console.log, fail = console.error } = {}
) {
	const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL, GITHUB_BASE_REF } = env;
	const { PR_NUMBER, BASE_REF, HEAD_SHA, HEAD_REF } = env;
	const api = GITHUB_API_URL || 'https://api.github.com';
	const inQueue = argv.includes('--merge-group');
	if (!inQueue && !argv.includes('--pull-request')) {
		fail('Usage: node scripts/found-by.mjs --pull-request | --merge-group');
		return 2;
	}
	let result;
	try {
		if (!/^[\w.-]+\/[\w.-]+$/.test(GITHUB_REPOSITORY ?? ''))
			throw new Error('GITHUB_REPOSITORY must name the repository, as owner/name');
		const repository = GITHUB_REPOSITORY;
		const token = GITHUB_TOKEN;
		result = inQueue
			? await mergeGroupProblems({
					repository,
					base: BASE_REF,
					head: HEAD_SHA,
					headRef: HEAD_REF,
					token,
					api,
					fetchImpl,
					warn: fail,
				})
			: await pullRequestProblems({
					repository,
					number: PR_NUMBER,
					token,
					api,
					fetchImpl,
					method: await queueMergeMethod({
						repository,
						branch: GITHUB_BASE_REF,
						token,
						api,
						fetchImpl,
					}),
				});
	} catch (error) {
		fail(`found-by: ${error.message}`);
		return 2;
	}
	if (result.skipped) {
		log(`found-by: ${result.skipped}: not asked`);
		return 0;
	}
	for (const { sha, problem, ahead } of result.problems)
		fail(`found-by: ${sha.slice(0, 8)}${ahead ? ' (queued ahead)' : ''} ${problem}`);
	if (result.problems.length > 0) {
		const own = result.problems.some((found) => !found.ahead);
		const ahead = result.problems.some((found) => found.ahead);
		fail([...FOUND_BY_HELP, ...(own ? CI_FIX : []), ...(ahead ? AHEAD_FIX : [])].join('\n'));
		return 1;
	}
	log(`found-by: ${result.checked} commit(s) that land say how each fix was found`);
	return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exitCode = await main(process.argv.slice(2));
}
