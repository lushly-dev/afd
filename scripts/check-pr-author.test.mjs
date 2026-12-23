import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
// A namespace import, so each test loads against an older script and fails on its own assertion.
import * as author from './check-pr-author.mjs';
import * as upkeepScript from './dependency-upkeep.mjs';

const { approves, GUARDED_PATHS, INSTEAD, judge, LIST_PATH, listed, main, parseList } = author;

const here = dirname(fileURLToPath(import.meta.url));
const listText = readFileSync(join(here, 'policy', 'trusted-authors.json'), 'utf8');
const list = parseList(listText);
const REPOSITORY = 'lushly-dev/afd';
const SCRIPT = 'scripts/check-pr-author.mjs';
const JANUARY = [
	'scripts/policy/january-breaks.json',
	'scripts/check-january-breaks.mjs',
	'.github/workflows/author-gate.yml',
];
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const MERGE_BASE = 'c'.repeat(40);
const GROUP_HEAD = 'd'.repeat(40);
const OTHER = 'e'.repeat(40);
const env = { GITHUB_REPOSITORY: REPOSITORY, GITHUB_TOKEN: 'token' };
// The only jobs besides release.yml's whose token may write pull requests (#5111).
const UPKEEP_WRITERS = ['dependabot-auto-merge.yml:policy', 'dependency-upkeep-weekly.yml:upkeep'];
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

// Every workflow names its token's scopes, so none inherits the repository default unseen. An empty
// `permissions:` (null) falls back to that default too. A workflow only another can call takes its
// caller's grant, which the calling job or its workflow declares and overAsks reads.
function undeclared(workflows) {
	const declared = (permissions) =>
		(typeof permissions === 'object' && permissions !== null) ||
		['read-all', 'write-all'].includes(permissions);
	return Object.entries(workflows)
		.filter(([, workflow]) => {
			const on = workflow?.on;
			const triggers =
				typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
			return !(
				triggers.join() === 'workflow_call' ||
				declared(workflow?.permissions) ||
				Object.values(workflow?.jobs ?? {}).every((job) => declared(job?.permissions))
			);
		})
		.map(([name]) => name);
}

// A called workflow can only narrow its caller's grant, and GitHub validates a called job's
// permissions against it before the run starts. Assuming, as a precaution, that it does so whatever
// the job's `if`, one asking for more would fail every run of that caller. So each caller grants at
// least what each job it calls asks for: per scope, and an -all ask only from an -all grant as wide.
function overAsks(workflows) {
	const rank = { none: 0, read: 1, write: 2 };
	const level = (grant, scope) =>
		typeof grant === 'string' ? (grant.split('-')[0] ?? 'none') : (grant?.[scope] ?? 'none');
	const problems = [];
	for (const [name, caller] of Object.entries(workflows)) {
		for (const [job, body] of Object.entries(caller?.jobs ?? {})) {
			const target = String(body?.uses ?? '').match(/^\.\/\.github\/workflows\/(.+\.ya?ml)$/)?.[1];
			if (!target) continue;
			// A job without its own block takes its workflow's.
			const granted = body.permissions ?? caller?.permissions;
			const asks = [
				['(workflow)', workflows[target]?.permissions],
				...Object.entries(workflows[target]?.jobs ?? {}).map(([n, j]) => [n, j?.permissions]),
			].filter(([, p]) => p !== undefined);
			for (const [asker, permissions] of asks) {
				const over =
					typeof permissions === 'string'
						? typeof granted !== 'string' || rank[level(granted)] < rank[level(permissions)]
							? [permissions]
							: []
						: Object.entries(permissions ?? {})
								.filter(([scope, l]) => rank[l] > rank[level(granted, scope)])
								.map(([scope, l]) => `${scope}: ${l}`);
				for (const ask of over)
					problems.push(`${target}:${asker} asks ${ask}, more than ${name}:${job} grants`);
			}
		}
	}
	return problems;
}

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

	it('trusts GITHUB_TOKEN as an author only because the named jobs alone may write pull requests', () => {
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
		const writers = files.flatMap((name) =>
			grants(readFileSync(join(workflows, name), 'utf8')).map((job) => `${name}:${job}`)
		);
		const parsed = Object.fromEntries(
			files.map((name) => [name, parse(readFileSync(join(workflows, name), 'utf8'))])
		);
		assert.deepEqual(undeclared(parsed), []);
		assert.deepEqual(overAsks(parsed), []);
		// The readings themselves, on shapes no workflow here uses yet.
		const wf = (text) => parse(text);
		const called = (text) => ({ 'called.yml': wf(text) });
		const caller = (permissions, jobPermissions) =>
			wf(
				`on: push\n${permissions ? `permissions: ${permissions}\n` : ''}jobs:\n  call:\n${jobPermissions ? `    permissions: ${jobPermissions}\n` : ''}    uses: ./.github/workflows/called.yml\n`
			);
		const job = 'jobs:\n  build:\n    runs-on: u\n';
		// A workflow only another calls inherits, in any spelling of `on`; one that can also run on
		// its own does not.
		assert.deepEqual(undeclared(called(`on: workflow_call\n${job}`)), []);
		assert.deepEqual(undeclared(called(`on: [workflow_call]\n${job}`)), []);
		assert.deepEqual(undeclared(called(`on: [workflow_call, push]\n${job}`)), ['called.yml']);
		assert.deepEqual(undeclared(called(`on: push\npermissions:\n${job}`)), ['called.yml']);
		const asking = (asks) => called(`on: workflow_call\npermissions: ${asks}\n${job}`);
		// A job's grant may come from its workflow.
		assert.deepEqual(
			overAsks({ ...asking('{ contents: read }'), 'a.yml': caller('{ contents: read }') }),
			[]
		);
		assert.deepEqual(
			overAsks({ ...asking('{ contents: write }'), 'a.yml': caller('{ contents: read }') }),
			['called.yml:(workflow) asks contents: write, more than a.yml:call grants']
		);
		// A job's own block wins over its workflow's.
		assert.deepEqual(
			overAsks({ ...asking('{ contents: read }'), 'a.yml': caller('write-all', '{}') }),
			['called.yml:(workflow) asks contents: read, more than a.yml:call grants']
		);
		// An -all ask needs an -all grant as wide; an -all grant covers any one scope.
		assert.deepEqual(
			overAsks({ ...asking('read-all'), 'a.yml': caller('{ contents: write, checks: write }') }),
			['called.yml:(workflow) asks read-all, more than a.yml:call grants']
		);
		assert.deepEqual(overAsks({ ...asking('write-all'), 'a.yml': caller('read-all') }), [
			'called.yml:(workflow) asks write-all, more than a.yml:call grants',
		]);
		assert.deepEqual(overAsks({ ...asking('read-all'), 'a.yml': caller('write-all') }), []);
		assert.deepEqual(
			overAsks({ ...asking('{ issues: write }'), 'a.yml': caller('write-all') }),
			[]
		);
		// No grant at all is none.
		assert.deepEqual(overAsks({ ...asking('{ issues: read }'), 'a.yml': caller() }), [
			'called.yml:(workflow) asks issues: read, more than a.yml:call grants',
		]);
		// Exactly these jobs, by name: release.yml's two, and the Dependabot upkeep jobs (#5111),
		// which the next test holds to never opening or approving a pull request.
		assert.deepEqual(writers, [
			...UPKEEP_WRITERS,
			'release.yml:release',
			'release.yml:version-prs',
		]);
	});

	it('holds the Dependabot upkeep writers to base code, the narrowest grant and no new pull requests', () => {
		// Every key of the three upkeep workflows is pinned, not only the run lines: a step's `if`,
		// `env`, `shell` or a job's `container` can change what runs with the write token as surely
		// as its command can. A change to these files changes this test, in review.
		const require = createRequire(join(here, '..', 'packages', 'testing', 'package.json'));
		const { parse } = require('yaml');
		const workflows = join(here, '..', '.github', 'workflows');
		const read = (name) => parse(readFileSync(join(workflows, name), 'utf8'));
		const merge = { contents: 'write', 'pull-requests': 'write' };
		const upkeep = { contents: 'read', checks: 'read', issues: 'write', 'pull-requests': 'write' };
		const token = '${{ github.token }}';
		// The checkout ci.yml pins, so Dependabot's actions bump moves this with it and still passes.
		const checkoutPin = readFileSync(join(workflows, 'ci.yml'), 'utf8').match(
			/uses: (actions\/checkout@[0-9a-f]{40})/
		)[1];
		const number = '${{ inputs.pull-request }}';
		// This repository at the caller's commit (the base branch), the one script, no credential.
		const checkout = (ref) => ({
			uses: checkoutPin,
			with: {
				...ref,
				'persist-credentials': false,
				'sparse-checkout': 'scripts/dependency-upkeep.mjs\n',
				'sparse-checkout-cone-mode': false,
			},
		});
		const strip = (workflow) => ({ ...workflow, name: undefined });

		assert.deepEqual(strip(read('dependency-upkeep.yml')), {
			name: undefined,
			on: {
				workflow_call: {
					inputs: {
						task: { description: 'auto-merge or weekly', type: 'string', required: true },
						'pull-request': {
							description: 'The pull request number (auto-merge only)',
							type: 'number',
							default: 0,
						},
						'head-sha': {
							description: 'The head the event named (auto-merge only)',
							type: 'string',
							default: '',
						},
					},
				},
			},
			jobs: {
				'auto-merge': {
					name: 'Auto-merge routine Dependabot update',
					if: "inputs.task == 'auto-merge'",
					'runs-on': 'ubuntu-latest',
					'timeout-minutes': 5,
					steps: [
						checkout({ ref: '${{ github.sha }}' }),
						{
							name: 'Decide',
							id: 'decide',
							env: {
								GITHUB_TOKEN: token,
								GITHUB_REPOSITORY: '${{ github.repository }}',
								PR_NUMBER: number,
								HEAD_SHA: '${{ inputs.head-sha }}',
							},
							run: 'node scripts/dependency-upkeep.mjs auto-merge',
						},
						{
							name: 'Enable auto-merge (enters the merge queue once required checks pass)',
							if: "steps.decide.outputs.eligible == 'true'",
							env: {
								GH_TOKEN: token,
								PR_NUMBER: number,
								HEAD: '${{ steps.decide.outputs.head-sha }}',
							},
							run: 'gh pr merge "$PR_NUMBER" --repo "$GITHUB_REPOSITORY" --auto --match-head-commit "$HEAD"',
						},
						{
							name: 'Disable auto-merge unless this head was found routine',
							if: "failure() || steps.decide.outputs.eligible != 'true'",
							env: { GH_TOKEN: token, PR_NUMBER: number },
							run: [
								`armed=$(gh pr view "$PR_NUMBER" --repo "$GITHUB_REPOSITORY" --json autoMergeRequest --jq '.autoMergeRequest != null')`,
								'if [ "$armed" = true ]; then',
								'  gh pr merge "$PR_NUMBER" --repo "$GITHUB_REPOSITORY" --disable-auto',
								'fi',
								'',
							].join('\n'),
						},
					],
				},
				weekly: {
					name: 'Weekly dependency upkeep',
					if: "inputs.task == 'weekly'",
					'runs-on': 'ubuntu-latest',
					'timeout-minutes': 15,
					concurrency: { group: 'dependency-upkeep-weekly', 'cancel-in-progress': false },
					steps: [
						checkout({}),
						{
							name: 'Recreate, close superseded, report',
							env: {
								GITHUB_TOKEN: token,
								GITHUB_REPOSITORY: '${{ github.repository }}',
								RUN_URL:
									'${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}',
							},
							run: 'node scripts/dependency-upkeep.mjs weekly',
						},
					],
				},
			},
		});

		// The callers: Dependabot's own pull requests from this repository, run from the base branch,
		// the event's exact head handed on; and the Wednesday schedule. One job each.
		assert.deepEqual(strip(read('dependabot-auto-merge.yml')), {
			name: undefined,
			on: {
				pull_request_target: { types: ['opened', 'reopened', 'synchronize', 'ready_for_review'] },
			},
			permissions: {},
			concurrency: {
				group: 'dependabot-auto-merge-${{ github.event.pull_request.number }}',
				'cancel-in-progress': true,
			},
			jobs: {
				policy: {
					if: "github.event.pull_request.user.login == 'dependabot[bot]' && github.event.pull_request.head.repo.full_name == github.repository",
					permissions: merge,
					uses: './.github/workflows/dependency-upkeep.yml',
					with: {
						task: 'auto-merge',
						'pull-request': '${{ github.event.pull_request.number }}',
						'head-sha': '${{ github.event.pull_request.head.sha }}',
					},
				},
			},
		});
		assert.deepEqual(strip(read('dependency-upkeep-weekly.yml')), {
			name: undefined,
			on: { schedule: [{ cron: '23 7 * * 3' }], workflow_dispatch: null },
			permissions: {},
			jobs: {
				upkeep: {
					permissions: upkeep,
					uses: './.github/workflows/dependency-upkeep.yml',
					with: { task: 'weekly' },
				},
			},
		});
		// No other workflow calls the reusable one.
		const callers = readdirSync(workflows)
			.filter((name) => /\.ya?ml$/.test(name))
			.filter((name) =>
				readFileSync(join(workflows, name), 'utf8').includes('dependency-upkeep.yml')
			);
		assert.deepEqual(callers, ['dependabot-auto-merge.yml', 'dependency-upkeep-weekly.yml']);

		// The script's reach. Its one network call is githubApi's fetch, behind allowedRequest: reads,
		// and only the listed writes (a comment, closing a superseded pull request, the report issue),
		// none at all for the auto-merge task. The source scan below is a tripwire for the plain ways
		// past that call (another module, a process, the step environment), not a sandbox: the
		// guard, the pinned workflow and the repository's token settings are what hold.
		const script = readFileSync(join(here, 'dependency-upkeep.mjs'), 'utf8');
		assert.deepEqual(script.match(/^import .*$/gm), [
			"import { appendFileSync } from 'node:fs';",
			"import { resolve } from 'node:path';",
			"import { pathToFileURL } from 'node:url';",
		]);
		assert.doesNotMatch(
			script,
			/\bimport\(|\brequire\b|\beval\b|\bFunction\b|getBuiltinModule|child_process|\bprocess\s*(\.\s*(binding|dlopen)|\[)|\bglobal(This)?\b|\bReflect\b|\bmodule\b|\bWebSocket\b|graphql|GITHUB_(ENV|PATH|STEP_SUMMARY)|BASH_ENV/
		);
		assert.equal(script.match(/\bfetch\b/g)?.length, 1);
		// The one file it writes is the step's outputs.
		assert.deepEqual(script.match(/\bappendFileSync\b.*$/gm), [
			"appendFileSync } from 'node:fs';",
			'appendFileSync(env.GITHUB_OUTPUT, `${text}\\n`);',
		]);
		assert.deepEqual(upkeepScript.TASK_WRITES, { 'auto-merge': [], weekly: upkeepScript.WRITES });
		assert.match(
			script,
			/const writes = TASK_WRITES\[task\] \?\? \[\];\s+const api = \(path, options\) =>\s+githubApi\(env\.GITHUB_REPOSITORY, env\.GITHUB_TOKEN, path, options, writes\);/
		);
		assert.match(
			upkeepScript.githubApi.toString(),
			/^async function githubApi\(repository, token, path, options = \{\}, writes = WRITES\) \{\s+if \(!allowedRequest\(options\.method, path, options\.body, writes\)\)\s+throw new Error\(\s+`refused [^`]*`\s+\);\s+const response = await fetch\(`https:\/\/api\.github\.com\/repos\/\$\{repository\}\$\{path\}`/
		);
		assert.deepEqual(
			upkeepScript.WRITES.map(
				([method, path, body]) => `${method} ${path.source}${body ? ' (body checked)' : ''}`
			),
			[
				'POST ^\\/issues\\/\\d+\\/comments$ (body checked)',
				'PATCH ^\\/pulls\\/\\d+$ (body checked)',
				'POST ^\\/issues$',
				'PATCH ^\\/issues\\/\\d+$ (body checked)',
				'POST ^\\/issues\\/\\d+\\/labels$',
			]
		);
	});

	it('sends only the upkeep requests it lists, refusing any other before it leaves', async () => {
		const sent = [];
		const original = globalThis.fetch;
		globalThis.fetch = async (url, options) => {
			sent.push(`${options.method ?? 'GET'} ${url}`);
			return { ok: true, status: 204 };
		};
		const call = (method, path, body, writes) =>
			upkeepScript.githubApi(
				REPOSITORY,
				'token',
				path,
				{ method, body: body === undefined ? undefined : JSON.stringify(body) },
				writes
			);
		try {
			const refused = [
				['POST', '/pulls', { title: 't', head: 'h', base: 'main' }],
				['POST', '/pulls/1/reviews', { event: 'APPROVE' }],
				['PUT', '/pulls/1/reviews/2/events', { event: 'APPROVE' }],
				['PUT', '/pulls/1/merge', {}],
				['POST', '/merges', {}],
				['POST', '/dispatches', {}],
				['DELETE', '/issues/1'],
				['PATCH', '/pulls/1', { base: 'other' }],
				['PATCH', '/pulls/1', { state: 'closed', base: 'other' }],
				['PATCH', '/pulls/1', { state: 'open' }],
				['POST', '/issues/1/comments/../../../pulls', {}],
				['GET', '/../../user'],
				// Dot segments URL parsing would resolve: %2e, a backslash.
				['GET', '/%2e%2e/%2e%2e/user'],
				['GET', '/.%2E/user'],
				['GET', '/..\\..\\user'],
				// Dependabot takes commands from comments: only recreate.
				['POST', '/issues/1/comments', { body: '@dependabot merge' }],
				['POST', '/issues/1/comments', { body: 'ok\n\n@Dependabot squash and merge' }],
				// The issue endpoint takes pull requests too: no reopening, no other fields.
				['PATCH', '/issues/1', { state: 'open' }],
				['PATCH', '/issues/1', { title: 't', base: 'other' }],
				['PATCH', '/issues/1', { state_reason: 'reopened' }],
				['POST', '/issues/1/comments', { body: '@dependabot recreate\n@dependabot merge' }],
				// A write's parameters are its body alone.
				['PATCH', '/pulls/1?base=other', { state: 'closed' }],
				['PATCH', '/issues/1?state=open', { title: 't' }],
			];
			for (const [method, path, body] of refused)
				await assert.rejects(call(method, path, body), /refused/, `${method} ${path}`);
			assert.deepEqual(sent, []);
			await call('GET', '/pulls?state=open&per_page=100&page=1');
			await call('POST', '/issues/1/comments', { body: 'b' });
			await call('POST', '/issues/1/comments', {
				body: '@dependabot recreate\n\n<!-- dependency-upkeep-recreate x -->',
			});
			await call('PATCH', '/pulls/1', { state: 'closed' });
			await call('POST', '/issues', { title: 't', body: 'b', labels: [] });
			// The report's update, close and duplicate close, as runWeekly sends them.
			await call('PATCH', '/issues/2', { title: 't', body: 'b' });
			await call('PATCH', '/issues/2', {
				title: 't',
				body: 'b',
				state: 'closed',
				state_reason: 'completed',
			});
			await call('PATCH', '/issues/2', { state: 'closed', state_reason: 'not_planned' });
			await call('POST', '/issues/2/labels', { labels: ['area:ci'] });
			assert.equal(sent.length, 9);
			// The auto-merge task only reads.
			await call('GET', '/pulls/1', undefined, upkeepScript.TASK_WRITES['auto-merge']);
			await assert.rejects(
				call('POST', '/issues/1/comments', { body: 'b' }, upkeepScript.TASK_WRITES['auto-merge']),
				/refused/
			);
			assert.equal(sent.length, 10);
		} finally {
			globalThis.fetch = original;
		}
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
		// One queued behind an approved January change is refused, so the list it is judged by is
		// always the one it lands on.
		const behind = group(pull(), {
			atGroup: { [JANUARY[0]]: changedBlob },
			atPull: {},
			comments: [approval(OWNER)],
		});
		assert.match(
			(await run(args, behind)).out,
			/the merge group's scripts\S+january\S+ is not what/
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
	it("guards the list, this script and the January round's list, checker and workflow", () => {
		assert.deepEqual(GUARDED_PATHS, [LIST_PATH, SCRIPT, ...JANUARY]);
	});

	// #5308. A revert deletes the round's files and restores the others, so it takes the same approval.
	it('lets each January file change, or be reverted, only with approval at that head', async () => {
		const revert = Object.fromEntries(
			GUARDED_PATHS.filter((path) => path !== LIST_PATH).map((path) => [
				path,
				path.includes('january') ? { mode: undefined, oid: undefined } : changedBlob,
			])
		);
		for (const changes of [...JANUARY.map((path) => ({ [path]: changedBlob })), revert]) {
			const trees = { [MERGE_BASE]: entries(), [HEAD]: entries(changes) };
			for (const [path, change] of Object.entries(changes))
				if (change.oid === undefined) trees[HEAD][path] = null;
			const judged = (comments) => run(PULL_ARGS, site({ comments, extra: { trees } }));
			for (const comments of [[], [approval(OWNER, OTHER)], [approval(GATEWAY)]]) {
				const { code, out } = await judged(comments);
				assert.equal(code, 1, out);
				for (const path of Object.keys(changes)) assert.ok(out.includes(path), out);
			}
			const { code, out } = await judged([approval(OWNER)]);
			assert.equal(code, 0, out);
		}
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
