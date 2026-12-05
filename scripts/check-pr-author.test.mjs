import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
// A namespace import, so each test loads against an older script and fails on its own assertion.
import * as author from './check-pr-author.mjs';

const { approves, GUARDED_PATHS, INSTEAD, judge, LIST_PATH, listed, main, parseList } = author;

const here = dirname(fileURLToPath(import.meta.url));
const listText = readFileSync(join(here, 'policy', 'trusted-authors.json'), 'utf8');
const list = parseList(listText);
const REPOSITORY = 'lushly-dev/afd';
const SCRIPT = 'scripts/check-pr-author.mjs';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const MERGE_BASE = 'c'.repeat(40);
const GROUP_HEAD = 'd'.repeat(40);
const OTHER = 'e'.repeat(40);
const env = { GITHUB_REPOSITORY: REPOSITORY, GITHUB_TOKEN: 'token' };
const repo = { id: 1, full_name: REPOSITORY };
const fork = { id: 2, full_name: 'someone/afd' };

const OWNER = { login: 'Falkicon', type: 'User' };
const GATEWAY = { login: 'lushly-factory-gateway[bot]', type: 'Bot' };
const DEPENDABOT = { login: 'dependabot[bot]', type: 'Bot' };
const RELEASE = { login: 'lushly-afd-release-tags[bot]', type: 'Bot' };
const ACTIONS = { login: 'github-actions[bot]', type: 'Bot' };
const OUTSIDER = { login: 'someone', type: 'User' };
const TRUSTED = [OWNER, GATEWAY, DEPENDABOT, RELEASE, ACTIONS];

/** A pull request as GitHub's REST API gives one. */
const pull = ({ user = OWNER, head = repo, base = repo, sha = HEAD } = {}) => ({
	number: 7,
	user,
	head: { sha, repo: head },
	base: { repo: base },
});

/** A comment as `approves` takes it: never edited unless `extra` says so. */
const approval = (user, sha = HEAD, extra = {}) => ({
	user,
	body: `Read it.\nTrusted authors change: approved at ${sha}\n`,
	lastEditedAt: null,
	...extra,
});

const FILE = 33188;
/** The guarded paths' tree entries at a commit: each the same blob, but `changes` (path to entry). */
const entries = (changes = {}) =>
	Object.fromEntries(
		GUARDED_PATHS.map((path) => [path, { mode: FILE, oid: '1'.repeat(40), ...changes[path] }])
	);
const changedBlob = { oid: '2'.repeat(40) };

/**
 * A fake GitHub answering what readAndJudge asks. REST: `pulls` and `compares` (`<base>...<head>`
 * to a merge base). GraphQL: `trees` (a commit to its guarded paths' entries, a path left out or
 * set to null being absent; a commit left out does not exist; a `<sha>:<directory>` key set to
 * null is a directory that does not exist, and to a value, that value) and `comments` (a pull
 * request number to its comments, as `approves` takes them). `fail` lists URL or query fragments
 * that fail, and `errors` query fragments answered with GraphQL errors.
 */
function github({
	pulls = {},
	compares = {},
	trees = {},
	comments = {},
	fail = [],
	errors = [],
} = {}) {
	const asked = [];
	const reply = (status, body) => ({
		ok: status === 200,
		status,
		json: async () => body,
		text: async () => JSON.stringify(body),
	});
	const tree = (expression) => {
		if (Object.hasOwn(trees, expression)) return trees[expression];
		const [sha, directory] = expression.split(':');
		if (!trees[sha]) return null;
		const found = Object.entries(trees[sha])
			.filter(([path, entry]) => entry && posix.dirname(path) === directory)
			.map(([path, entry]) => ({ name: posix.basename(path), ...entry }));
		return {
			__typename: 'Tree',
			entries: [{ name: 'neighbour.mjs', mode: FILE, oid: 'f'.repeat(40) }, ...found],
		};
	};
	const graphql = ({ query, variables }) => {
		if (query.includes('pullRequest(number')) {
			const all = comments[variables.number];
			if (all === undefined) return { pullRequest: null };
			const start = variables.after === null ? 0 : Number(variables.after);
			const nodes = all.slice(start, start + 100).map((comment) => ({
				author: comment.user
					? { __typename: comment.user.type, login: comment.user.login.replace('[bot]', '') }
					: null,
				body: comment.body,
				...(Object.hasOwn(comment, 'lastEditedAt') ? { lastEditedAt: comment.lastEditedAt } : {}),
			}));
			const hasNextPage = start + 100 < all.length;
			return {
				pullRequest: {
					comments: { pageInfo: { hasNextPage, endCursor: String(start + 100) }, nodes },
				},
			};
		}
		const repository = { commit: trees[variables.commit] ? { __typename: 'Commit' } : null };
		for (const [name, value] of Object.entries(variables))
			if (/^d\d+$/.test(name)) repository[name] = tree(value);
		return repository;
	};
	const fetchImpl = async (url, init = {}) => {
		asked.push(url);
		if (url.endsWith('/graphql')) {
			const request = JSON.parse(init.body);
			if (fail.some((pattern) => request.query.includes(pattern)))
				return reply(502, { message: 'boom' });
			// GitHub answers a partly failed query with errors beside what it could read, here every
			// object nulled but the commit: read alone, that would look like guarded paths absent.
			if (errors.some((pattern) => request.query.includes(pattern))) {
				const partial = Object.fromEntries(
					Object.entries(graphql(request)).map(([key, value]) => [
						key,
						key === 'commit' ? value : null,
					])
				);
				return reply(200, { data: { repository: partial }, errors: [{ message: 'nope' }] });
			}
			return reply(200, { data: { repository: graphql(request) } });
		}
		if (fail.some((pattern) => url.includes(pattern))) return reply(500, { message: 'boom' });
		const { pathname } = new URL(url);
		const prefix = '/repos/lushly-dev/afd';
		const rest = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : '';
		let match = /^\/pulls\/(\d+)$/.exec(rest);
		if (match && pulls[match[1]]) return reply(200, pulls[match[1]]);
		match = /^\/compare\/([0-9a-f]{40}\.\.\.[0-9a-f]{40})$/.exec(rest);
		if (match && compares[match[1]] !== undefined)
			return reply(200, { merge_base_commit: { sha: compares[match[1]] } });
		return reply(404, { message: 'Not Found' });
	};
	return { fetchImpl, asked };
}

/** A GitHub holding pull request 7 at HEAD, branched from MERGE_BASE, changing `changes`. */
const site = ({ pr = pull(), changes = {}, comments = [], extra = {} } = {}) =>
	github({
		pulls: { 7: pr },
		compares: { [`${BASE}...${HEAD}`]: MERGE_BASE },
		trees: { [MERGE_BASE]: entries(), [HEAD]: entries(changes) },
		comments: { 7: comments },
		...extra,
	});

const PULL_ARGS = ['--pull-request', '7', '--base', BASE, '--head', HEAD];
const run = (argv, gh, options = {}) =>
	main(argv, { env, fetchImpl: gh.fetchImpl, readList: () => listText, ...options });

describe('check-pr-author: the list', () => {
	it('holds the owner, the gateway App, Dependabot and the release Apps', () => {
		for (const account of TRUSTED) assert.ok(listed(list, account), `${account.login} is listed`);
		assert.equal(listed(list, OUTSIDER), undefined);
	});

	it('matches by type as well as login, ignoring case', () => {
		assert.ok(listed(list, { login: 'falkicon', type: 'User' }));
		// A user who registers an App's slug is not the App.
		assert.equal(listed(list, { login: 'lushly-factory-gateway', type: 'User' }), undefined);
		assert.equal(listed(list, { login: 'dependabot[bot]', type: 'User' }), undefined);
		assert.equal(listed(list, { login: 'Falkicon', type: 'Bot' }), undefined);
		assert.equal(listed(list, { login: 'Falkicon', type: 'Mannequin' }), undefined);
		assert.equal(listed(list, undefined), undefined);
	});

	it('refuses a list it cannot read rather than reading it as empty', () => {
		const bad = [
			'not json',
			'{}',
			'{"pullRequests": []}',
			'{"pullRequests": [{"login": "a", "type": "Organization", "role": "owner"}]}',
			'{"pullRequests": [{"login": "a", "type": "Bot", "role": "owner"}]}',
			'{"pullRequests": [{"login": "a[bot]", "type": "Bot", "role": "app"}]}',
			'{"pullRequests": [{"login": "a b", "type": "User", "role": "owner"}]}',
			'{"pullRequests": [{"login": "a", "type": "User"}]}',
		];
		for (const text of bad) assert.throws(() => parseList(text), new RegExp(LIST_PATH));
	});

	it('leaves other keys (the issues list, account ids) alone', () => {
		const entries = parseList(
			JSON.stringify({
				issues: [{ anything: true }],
				pullRequests: [{ login: 'a', type: 'User', role: 'owner', id: 1 }],
			})
		);
		assert.equal(entries.length, 1);
	});

	it('trusts GITHUB_TOKEN as an author only because release.yml alone may open pull requests', () => {
		// github-actions[bot] is listed for release.yml's fallback; any other workflow whose token may
		// write pull requests could open one as that author. Read as YAML, at the workflow and each job.
		const require = createRequire(join(here, '..', 'packages', 'testing', 'package.json'));
		const { parse } = require('yaml');
		const writes = (permissions) =>
			permissions === 'write-all' ||
			(typeof permissions === 'object' && permissions?.['pull-requests'] === 'write');
		const grants = (text) => {
			const workflow = parse(text);
			return [
				['(workflow)', workflow?.permissions],
				...Object.entries(workflow?.jobs ?? {}).map(([name, job]) => [name, job?.permissions]),
			]
				.filter(([, permissions]) => writes(permissions))
				.map(([name]) => name);
		};
		// The reading itself: a quoted value, write-all, a job's grant and an action input.
		assert.deepEqual(grants('permissions:\n  \'pull-requests\': "write"\n'), ['(workflow)']);
		assert.deepEqual(grants('permissions: write-all\n'), ['(workflow)']);
		assert.deepEqual(grants('jobs:\n  check:\n    permissions:\n      pull-requests: write\n'), [
			'check',
		]);
		assert.deepEqual(
			grants(
				'jobs:\n  check:\n    steps:\n      - with:\n          permission-pull-requests: write\n'
			),
			[]
		);
		const workflows = join(here, '..', '.github', 'workflows');
		const files = readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name));
		assert.ok(files.length > 10, `read ${files.length} workflows`);
		const writers = files.filter(
			(name) => grants(readFileSync(join(workflows, name), 'utf8')).length > 0
		);
		assert.deepEqual(writers, ['release.yml']);
	});
});

describe('check-pr-author: judging a pull request', () => {
	const verdict = (options, changed = [], comments = [], head, unbound) =>
		judge({ pull: pull(options), changed, comments, list, repository: REPOSITORY, head, unbound });

	it("passes the owner's, the gateway App's, Dependabot's and the release Apps'", () => {
		for (const user of TRUSTED)
			assert.deepEqual(verdict({ user }), { ok: true, reasons: [] }, user.login);
	});

	it('fails a head branch in another repository, even from a listed author', () => {
		const { ok, reasons } = verdict({ head: fork });
		assert.equal(ok, false);
		assert.deepEqual(reasons, [`its head branch is in someone/afd, not in ${REPOSITORY}`]);
		// The same name with another id (a repository deleted and created again) is another one.
		assert.equal(verdict({ head: { id: 3, full_name: REPOSITORY } }).ok, false);
		// A pull request in another repository altogether is not this one's.
		const elsewhere = { id: 9, full_name: 'other/repo' };
		assert.equal(verdict({ head: elsewhere, base: elsewhere }).ok, false);
	});

	it('fails an author not on the list', () => {
		const { ok, reasons } = verdict({ user: OUTSIDER });
		assert.equal(ok, false);
		assert.match(reasons[0], /its author, someone \(User\), is not on the pullRequests list/);
	});

	it('fails an author or head repository it cannot read', () => {
		for (const user of [
			null,
			{},
			{ login: 'Falkicon' },
			{ type: 'User' },
			{ login: '', type: 'User' },
		])
			assert.match(verdict({ user }).reasons[0], /its author could not be read/);
		for (const head of [null, {}, { full_name: REPOSITORY }, { id: 1 }])
			assert.match(verdict({ head }).reasons[0], /its head repository could not be read/);
		assert.match(verdict({ base: null }).reasons[0], /its head repository could not be read/);
		assert.equal(
			judge({ pull: null, changed: [], list, repository: REPOSITORY }).reasons.length,
			2
		);
	});

	it('fails a pull request whose head moved from the commit the run checks', () => {
		assert.equal(verdict({}, [], [], HEAD).ok, true);
		assert.match(verdict({}, [], [], OTHER).reasons[0], /its head is now a+, not e+/);
		assert.equal(verdict({ sha: null }, [], [], HEAD).ok, false);
	});

	it('fails a change to a guarded path without the owner approving its head commit', () => {
		for (const changed of [[LIST_PATH], [SCRIPT], GUARDED_PATHS]) {
			const { ok, reasons } = verdict({}, changed);
			assert.equal(ok, false);
			assert.match(reasons[0], new RegExp(`it changes ${changed.join(' and ')}.*${HEAD}`));
			assert.equal(verdict({}, changed, [approval(OWNER)]).ok, true);
		}
		// On a merge group, an approval does not cover content the pull request's head lacks.
		const unbound = verdict({}, [LIST_PATH], [approval(OWNER)], undefined, [LIST_PATH]);
		assert.equal(unbound.ok, false);
		assert.match(unbound.reasons[0], /is not what the pull request's head a+ holds/);
	});

	it('takes only an unedited approval of the head, by the owner, on a line of its own', () => {
		const ok = (comment, sha = HEAD) => approves(comment, list, sha);
		assert.equal(ok(approval(OWNER)), true);
		assert.equal(ok(approval({ login: 'falkicon', type: 'User' })), true);
		// Only the owner: not an App, not another listed account, not an outsider.
		for (const user of [GATEWAY, DEPENDABOT, OUTSIDER, { login: 'Falkicon', type: 'Bot' }])
			assert.equal(ok(approval(user)), false, user.login);
		// An approval of an earlier head does not carry to a later push.
		assert.equal(ok(approval(OWNER, OTHER)), false);
		assert.equal(ok(approval(OWNER), null), false);
		// A writer can edit another's comment: an edited one, or one whose edit time is unread, does not count.
		assert.equal(ok(approval(OWNER, HEAD, { lastEditedAt: '2026-12-05T00:00:00Z' })), false);
		const { lastEditedAt, ...unread } = approval(OWNER);
		assert.equal(lastEditedAt, null);
		assert.equal(ok(unread), false);
		// The approval is a line of its own: text before it, or after it, is not one.
		const line = `Trusted authors change: approved at ${HEAD}`;
		for (const body of [`> ${line}`, `${line} please`, `x${line}`, `${line}x`])
			assert.equal(ok({ ...approval(OWNER), body }), false, body);
		assert.equal(ok({ ...approval(OWNER), body: `first\n${line}  \nlast` }), true);
		assert.equal(ok({ ...approval(OWNER), body: null }), false);
		assert.equal(ok(null), false);
	});

	it('reports every reason at once', () => {
		const { reasons } = verdict({ user: OUTSIDER, head: fork }, [LIST_PATH]);
		assert.equal(reasons.length, 3);
	});
});

describe('check-pr-author: the command ci-ok runs', () => {
	it('passes a pull request from the owner on a branch here', async () => {
		const gh = site();
		const { code, out } = await run(PULL_ARGS, gh);
		assert.equal(code, 0, out);
		assert.match(out, /pull request #7 is from a listed author/);
		assert.equal(gh.asked.filter((url) => url.endsWith('/graphql')).length, 2, 'no comments read');
	});

	it('fails a fork with the reason and what happens instead', async () => {
		const gh = site({ pr: pull({ user: OUTSIDER, head: fork }) });
		const { code, out } = await run(PULL_ARGS, gh);
		assert.equal(code, 1);
		assert.match(out, /its head branch is in someone\/afd/);
		assert.match(out, /its author, someone \(User\)/);
		assert.ok(out.endsWith(INSTEAD));
		assert.match(
			INSTEAD,
			/The owner reads the change and, if they accept it, pushes it to a branch in this repository under a pull request of their own/
		);
	});

	it('reads what changed from the commits, between the merge base and the head', async () => {
		for (const path of GUARDED_PATHS) {
			const { code, out } = await run(PULL_ARGS, site({ changes: { [path]: changedBlob } }));
			assert.equal(code, 1);
			assert.match(out, new RegExp(`it changes ${path}`));
		}
		// A change of mode alone is a change.
		const mode = await run(PULL_ARGS, site({ changes: { [LIST_PATH]: { mode: 33261 } } }));
		assert.equal(mode.code, 1);
		assert.match(mode.out, new RegExp(`it changes ${LIST_PATH}`));
		// Absent at one commit and present at the other is a change; absent at both is none.
		const added = { [MERGE_BASE]: { ...entries(), [LIST_PATH]: null }, [HEAD]: entries() };
		assert.equal((await run(PULL_ARGS, site({ extra: { trees: added } }))).code, 1);
		const noDirectory = {
			[MERGE_BASE]: entries(),
			[HEAD]: entries(),
			[`${MERGE_BASE}:scripts/policy`]: null,
		};
		assert.equal((await run(PULL_ARGS, site({ extra: { trees: noDirectory } }))).code, 1);
		const newDirectory = site({ comments: [approval(OWNER)], extra: { trees: noDirectory } });
		const approvedDirectory = await run(PULL_ARGS, newDirectory);
		assert.equal(approvedDirectory.code, 0, approvedDirectory.out);
		const neither = {
			[MERGE_BASE]: { ...entries(), [LIST_PATH]: null },
			[HEAD]: { ...entries(), [LIST_PATH]: null },
		};
		assert.equal((await run(PULL_ARGS, site({ extra: { trees: neither } }))).code, 0);
		// A file absent at the merge base reads as absent, not unreadable: approved, it passes.
		const addedApproved = site({ comments: [approval(OWNER)], extra: { trees: added } });
		const approvedAdd = await run(PULL_ARGS, addedApproved);
		assert.equal(approvedAdd.code, 0, approvedAdd.out);
		// The approval on the second page of comments is read.
		const approved = site({
			changes: { [LIST_PATH]: changedBlob },
			comments: [
				...Array.from({ length: 100 }, () => ({ user: OUTSIDER, body: 'hi', lastEditedAt: null })),
				approval(OWNER),
			],
		});
		const paged = await run(PULL_ARGS, approved);
		assert.equal(paged.code, 0, paged.out);
		// An edited approval does not count.
		const edited = site({
			changes: { [LIST_PATH]: changedBlob },
			comments: [approval(OWNER, HEAD, { lastEditedAt: '2026-12-05T00:00:00Z' })],
		});
		assert.equal((await run(PULL_ARGS, edited)).code, 1);
	});

	it('fails a guarded path that is not a regular file, even approved', async () => {
		// A symlink's blob is only its target's name, so its target could change unseen.
		const symlink = { mode: 0o120000 };
		const approvedLink = site({ changes: { [LIST_PATH]: symlink }, comments: [approval(OWNER)] });
		const link = await run(PULL_ARGS, approvedLink);
		assert.equal(link.code, 1, link.out);
		assert.match(link.out, /is not a regular file \(mode 120000\)/);
		// A symlink already at the merge base fails too, though nothing changed it.
		const both = {
			[MERGE_BASE]: entries({ [LIST_PATH]: symlink }),
			[HEAD]: entries({ [LIST_PATH]: symlink }),
		};
		assert.equal((await run(PULL_ARGS, site({ extra: { trees: both } }))).code, 1);
		// An executable file is a regular file.
		const executable = site({
			changes: { [LIST_PATH]: { mode: 0o100755 } },
			comments: [approval(OWNER)],
		});
		const passed = await run(PULL_ARGS, executable);
		assert.equal(passed.code, 0, passed.out);
	});

	it('fails a pull request whose head moved since the event', async () => {
		const gh = site({ pr: pull({ sha: OTHER }) });
		const { code, out } = await run(PULL_ARGS, gh);
		assert.equal(code, 1);
		assert.match(out, /its head is now e+, not a+/);
	});

	it('judges a merge group by its own commits and the pull request its branch names', async () => {
		const branch = `gh-readonly-queue/main/pr-12-${BASE}`;
		const args = ['--merge-group', branch, '--base', BASE, '--head', GROUP_HEAD];
		const changed = { [LIST_PATH]: changedBlob };
		const group = (pr, { atGroup = {}, atPull = atGroup, comments = [] } = {}) =>
			github({
				pulls: { 12: pr },
				compares: { [`${BASE}...${GROUP_HEAD}`]: BASE },
				trees: { [BASE]: entries(), [GROUP_HEAD]: entries(atGroup), [HEAD]: entries(atPull) },
				comments: { 12: comments },
			});
		const outside = await run(args, group(pull({ user: OUTSIDER })));
		assert.equal(outside.code, 1);
		assert.match(outside.out, /pull request #12 fails the author rule/);
		assert.equal((await run(args, group(pull({ user: DEPENDABOT })))).code, 0);
		// The group's head is not the pull request's: the approval names the pull request's head,
		// whose guarded content must be what the group lands.
		const bound = await run(args, group(pull(), { atGroup: changed, comments: [approval(OWNER)] }));
		assert.equal(bound.code, 0, bound.out);
		const moved = group(pull(), {
			atGroup: changed,
			atPull: { [LIST_PATH]: { oid: '3'.repeat(40) } },
			comments: [approval(OWNER)],
		});
		const unbound = await run(args, moved);
		assert.equal(unbound.code, 1);
		assert.match(
			unbound.out,
			/the merge group's scripts\/policy\/trusted-authors\.json is not what/
		);
		const wrong = group(pull(), {
			atGroup: changed,
			comments: [approval(OWNER, GROUP_HEAD)],
		});
		assert.equal((await run(args, wrong)).code, 1);
		assert.equal((await run(args, group(pull(), { atGroup: changed }))).code, 1);
		// The pull request's head must be readable to bind an approval to it.
		const lost = group(pull({ sha: OTHER }), { atGroup: changed, comments: [approval(OWNER)] });
		const unreadable = await run(args, lost);
		assert.equal(unreadable.code, 1);
		assert.match(unreadable.out, /could not be read, so it fails/);
	});

	it('fails when GitHub cannot be read, never passes', async () => {
		const listChange = { [LIST_PATH]: changedBlob };
		const cases = [
			site({ extra: { pulls: {} } }),
			site({ extra: { compares: {} } }),
			site({ extra: { compares: { [`${BASE}...${HEAD}`]: 'not a sha' } } }),
			site({ extra: { fail: ['/compare/'] } }),
			site({ extra: { fail: ['object(expression'] } }),
			site({ extra: { errors: ['object(expression'] } }),
			site({ extra: { trees: { [MERGE_BASE]: entries() } } }),
			site({
				extra: {
					trees: {
						[MERGE_BASE]: entries(),
						[HEAD]: entries(),
						[`${HEAD}:scripts/policy`]: { __typename: 'Blob' },
					},
				},
			}),
			site({ changes: { [LIST_PATH]: { mode: 'x' } } }),
			site({ changes: listChange, extra: { fail: ['pullRequest(number'] } }),
			site({ changes: listChange, extra: { errors: ['pullRequest(number'] } }),
			site({ changes: listChange, extra: { comments: {} } }),
		];
		for (const [index, gh] of cases.entries()) {
			const { code, out } = await run(PULL_ARGS, gh);
			assert.equal(code, 1, `case ${index}: ${out}`);
			assert.match(out, /could not be read, so it fails/, `case ${index}`);
			assert.ok(out.endsWith(INSTEAD), 'an unreadable pull request also says what happens instead');
		}
	});

	it('fails on a list it cannot read', async () => {
		const { code, out } = await run(PULL_ARGS, site(), { readList: () => '{}' });
		assert.equal(code, 1);
		assert.match(out, /the list could not be read, so nothing passes/);
		assert.ok(out.endsWith(INSTEAD));
		const missing = await run(PULL_ARGS, site(), {
			readList: () => {
				throw new Error('ENOENT');
			},
		});
		assert.equal(missing.code, 1);
	});

	it('refuses arguments it cannot use, and still says what happens instead', async () => {
		const gh = github();
		for (const argv of [
			[],
			['--pull-request', '7'],
			['--pull-request', '7', '--base', BASE],
			['--pull-request', 'x', '--base', BASE, '--head', HEAD],
			['--pull-request', '0', '--base', BASE, '--head', HEAD],
			['--pull-request', '7', '--base', 'main', '--head', HEAD],
			['--pull-request', '7', '--base', BASE, '--head', ''],
			['--merge-group', 'main', '--base', BASE, '--head', HEAD],
			['--other', '7', '--base', BASE, '--head', HEAD],
			['--pull-request', '7', '--merge-group', `gh-readonly-queue/main/pr-7-${BASE}`],
			['--pull-request', '7', '--pull-request', '8', '--base', BASE, '--head', HEAD],
		]) {
			const { code, out } = await run(argv, gh);
			assert.equal(code, 2, JSON.stringify(argv));
			assert.ok(out.endsWith(INSTEAD), JSON.stringify(argv));
		}
		assert.equal((await main(PULL_ARGS, { env: {}, fetchImpl: gh.fetchImpl })).code, 2);
		assert.equal(gh.asked.length, 0);
	});

	it('runs from the command line and exits non-zero on a usage error', () => {
		const result = spawnSync(process.execPath, [join(here, 'check-pr-author.mjs')], {
			encoding: 'utf8',
		});
		assert.equal(result.status, 2);
		assert.match(result.stderr, /Usage: node scripts\/check-pr-author\.mjs/);
	});
});

describe('check-pr-author: what may edit the rule', () => {
	it('guards the list and this script', () => {
		assert.deepEqual(GUARDED_PATHS, [LIST_PATH, SCRIPT]);
	});

	it("puts the list and this script in the factory's gate_paths", () => {
		const toml = readFileSync(join(here, '..', 'botcore.toml'), 'utf8');
		const block = /^gate_paths = \[\n([\s\S]*?)^\]/m.exec(toml)?.[1];
		assert.ok(block, 'botcore.toml has a gate_paths list');
		const globs = [...block.matchAll(/^\s*"([^"]+)",?\s*(?:#.*)?$/gm)].map((match) => match[1]);
		assert.ok(globs.length > 10, `gate_paths read as ${globs.length} globs`);
		for (const path of GUARDED_PATHS)
			assert.ok(
				globs.some((glob) => posix.matchesGlob(path, glob)),
				`${path} is not in botcore.toml's gate_paths`
			);
		assert.ok(!globs.some((glob) => posix.matchesGlob('README.md', glob)), 'a control path is not');
	});
});
