import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as lists from './findings-lists.mjs';
import {
	CHANNELS,
	CLASSES,
	closes,
	FOUND_BY_HELP,
	foundBy,
	foundByProblems,
	gitSubject,
	isFix,
	landingProblems,
	main,
	mergeGroupProblems,
	pullRequestProblems,
	queueEntries,
} from './found-by.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const gateOutcome = join(root, 'endpoints/botcore/src/botcore/commands/gate_outcome');

describe('found-by', () => {
	it("keeps the lists and the fix rule of Botcore's fix-commit inventory", () => {
		// findings-lists.test.mjs holds the lists to record.py; this module takes them from there
		assert.equal(CHANNELS, lists.CHANNELS);
		assert.equal(CLASSES, lists.CLASSES);
		assert.ok(!CLASSES.includes(lists.MISSING_TEST), 'a request for a test is no class');
		const main = readFileSync(join(gateOutcome, 'main.py'), 'utf8');
		assert.ok(main.includes('FIX = re.compile(r"^fix(?:\\([^)\\n]*\\))?!?:")'), 'FIX in main.py');
		assert.ok(
			main.includes(
				'FOUND_BY = re.compile(r"^found-by:[ \\t]*(.*?)[ \\t]*$", re.IGNORECASE | re.MULTILINE)'
			),
			'FOUND_BY in main.py'
		);
	});

	it('tells a fix by its subject, as the inventory does', () => {
		for (const subject of ['fix: a', 'fix(scope): a', 'fix!: a', 'fix(scope)!: a'])
			assert.ok(isFix(`${subject}\n`), subject);
		for (const subject of [
			'feat: a',
			'Fix: a',
			'fixes: a',
			'Revert "fix: a"',
			'chore: a\n\nfix: b',
		])
			assert.ok(!isFix(`${subject}\n`), subject);
	});

	it("reads each line once and names the ones off the lists, as Botcore's own test does", () => {
		// endpoints/botcore/tests/test_gate_outcome_main.py, test_found_by_lines_are_read_each_once
		const message =
			'fix: mend\n\nFound-by: use contract #27\nfound-by: Review Logic\n' +
			'Found-by: use contract #27\nFound-by: luck logic\nFound-by: use\n';
		assert.deepEqual(foundBy(message), {
			lines: [
				['use', 'contract', 27],
				['review', 'logic', null],
			],
			unread: ['Found-by: luck logic', 'Found-by: use'],
		});
		assert.deepEqual(foundBy('fix: mend\n'), { lines: [], unread: [] });
		assert.deepEqual(foundBy('fix: mend\r\n\r\nFound-by:\treview  logic \r\n').lines, [
			['review', 'logic', null],
		]);
	});

	it("gives git's subject of a message, as %s does", (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'afd-found-by-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		// No variable or setting of this machine reaches the fixture, and commit-tree needs an
		// identity, which a CI runner has none of.
		const env = {
			...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
			GIT_CONFIG_GLOBAL: join(dir, 'none'),
			GIT_CONFIG_NOSYSTEM: '1',
			GIT_AUTHOR_NAME: 'Owner',
			GIT_AUTHOR_EMAIL: 'owner@example.com',
			GIT_COMMITTER_NAME: 'Owner',
			GIT_COMMITTER_EMAIL: 'owner@example.com',
		};
		const git = (args, input) =>
			execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', input, stdio: 'pipe' });
		git(['init', '-q']);
		const tree = git(['mktree'], '').trim();
		for (const message of [
			'fix: a\n',
			'\n \t\nfix: leading blank lines\n\nbody\n',
			'fix(one\ntwo):  wrapped  \t\n\nbody\n',
			'fix: a\r\nb\n \nc\n',
			'  indented: kept\n',
			'\f\nfix: b\n',
			'fix(a\n\f\nb): x\n',
			'fix: a\v\n',
			'',
		]) {
			const commit = git(['commit-tree', tree], message).trim();
			const subject = git(['log', '-1', '--format=%s', commit]);
			assert.equal(gitSubject(message), subject.replace(/\n$/, ''), JSON.stringify(message));
		}
		assert.ok(isFix(gitSubject('\nfix(one\ntwo): x\n')));
		assert.deepEqual(foundByProblems('\nfix: missing\n').length, 1, "a fix by git's subject");
		assert.deepEqual(foundByProblems('fix: m\n', 'feat: m'), [], 'the subject given decides');
	});

	it('keeps issue numbers exact past 2^53, as Python does', () => {
		const { lines } = foundBy(
			'fix: m\n\nFound-by: use logic #9007199254740992\nFound-by: use logic #9007199254740993\n'
		);
		assert.deepEqual(lines, [
			['use', 'logic', 9007199254740992n],
			['use', 'logic', 9007199254740993n],
		]);
	});

	it('ends lines and splits words where Python does, not where JavaScript would', () => {
		// Each answer is what Botcore's found_by gave for the same message: [lines, unread].
		const cases = [
			['Found-by: use logic\u2028extra', [[], 1]],
			['Found-by: use\ufefflogic', [[], 1]],
			['Found-by: use\u0085logic', [[['use', 'logic', null]], 0]],
			['Found-by: use\u001clogic', [[['use', 'logic', null]], 0]],
			['Found-by: use logic\rFound-by: review claim', [[], 1]],
			['x\u2029Found-by: use logic', [[], 0]],
			['Found-by: use logic #0012\nFound-by: use logic #12', [[['use', 'logic', 12]], 0]],
			['FOUND-BY: SWEEP Security #7', [[['sweep', 'security', 7]], 0]],
			['  Found-by: use logic', [[], 0]],
		];
		for (const [lines, expected] of cases) {
			const { lines: read, unread } = foundBy(`fix: mend\n\n${lines}\n`);
			assert.deepEqual([read, unread.length], expected, JSON.stringify(lines));
		}
	});

	it('asks a fix for one line that reads, and refuses any that does not', () => {
		assert.deepEqual(foundByProblems('fix: mend\n\nFound-by: review logic\n'), []);
		assert.deepEqual(
			foundByProblems(
				'fix: mend\n\nAssisted-by: Claude Code\nFound-by: use contract #1\nFound-by: check parity #2\n'
			),
			[],
			'several lines, one for each issue'
		);
		assert.deepEqual(foundByProblems('fix: mend\n\nAssisted-by: Claude Code\n'), [
			'It is a fix and has no Found-by line, which says how the bug was found.',
		]);
		for (const line of [
			'Found-by: luck logic',
			'Found-by: review bug',
			'Found-by: review',
			'Found-by: review logic 12',
			'Found-by: review logic #12 more',
			'Found-by: review logic #',
		])
			assert.deepEqual(
				foundByProblems(`fix: mend\n\nFound-by: use logic\n${line}\n`),
				[`"${line}" is not a line the inventory can read: replace or remove it.`],
				line
			);
		// "Found-by :" is no line at all to the inventory, so the fix has none
		assert.equal(foundByProblems('fix: mend\n\nFound-by : review logic\n').length, 1);
	});

	it('asks nothing of a commit that is not a fix, nor of a fix listed under its subject', () => {
		assert.deepEqual(foundByProblems('feat: add\n'), []);
		assert.deepEqual(foundByProblems('feat: add\n\nFound-by: luck\n'), []);
		assert.deepEqual(foundByProblems('Revert "fix: mend"\n'), []);
		assert.deepEqual(foundByProblems('feat: add\n\n- fix: answer the review\n'), []);
	});

	it('names both lists in what to write', () => {
		const help = FOUND_BY_HELP.join('\n');
		assert.ok(help.includes(CHANNELS.join(', ')));
		assert.ok(help.includes(CLASSES.join(', ')));
	});
});

describe('found-by in ci-ok', () => {
	const repository = 'example/repo';
	const head = 'c'.repeat(40);
	const after = '2026-12-01T10:00:00Z';
	const before = '2026-11-20T10:00:00Z';
	const author = (date = after) => ({ name: 'Owner', email: 'owner@example.com', date });
	/**
	 * A fake GitHub: `pulls` maps a number to { createdAt, closes, commits }, and `group` is the
	 * merge group's comparison. It records what was asked.
	 */
	const github = ({ pulls = {}, group, fail, queue = [] } = {}) => {
		const asked = [];
		const answer = (body) => ({ ok: true, json: async () => body });
		return {
			asked,
			fetchImpl: async (url, options = {}) => {
				asked.push(url);
				const { pathname } = new URL(url);
				if (fail && pathname.includes(fail))
					return { ok: false, status: 502, text: async () => 'down', json: async () => ({}) };
				if (pathname.endsWith('/graphql')) {
					const { number } = JSON.parse(options.body).variables;
					const pull = pulls[number];
					if (!pull) return answer({ data: { repository: { pullRequest: null } } });
					const nodes = (pull.closes ?? []).map((issue) =>
						issue === null
							? null
							: typeof issue === 'number'
								? { number: issue, repository: { nameWithOwner: repository } }
								: issue
					);
					return answer({
						data: {
							repository: {
								pullRequest: {
									createdAt: pull.createdAt,
									commits: { totalCount: pull.commitCount ?? (pull.commits ?? []).length },
									closingIssuesReferences: { totalCount: pull.totalCount ?? nodes.length, nodes },
								},
							},
						},
						...(pull.errors ? { errors: pull.errors } : {}),
					});
				}
				const commits = /\/pulls\/(\d+)\/commits\?per_page=100&page=(\d+)$/.exec(url);
				if (commits) {
					const all = pulls[commits[1]].commits;
					const page = Number(commits[2]);
					return answer(all.slice((page - 1) * 100, page * 100));
				}
				if (pathname.includes('/compare/')) return answer(group);
				if (pathname.endsWith('/git/matching-refs/heads/gh-readonly-queue/main/')) {
					if (queue === 'fail')
						return { ok: false, status: 403, text: async () => 'no', json: async () => ({}) };
					return answer(
						queue.map(([oid, n]) => ({
							ref: `refs/heads/gh-readonly-queue/main/pr-${n}-${'0'.repeat(40)}`,
							object: { sha: oid },
						}))
					);
				}
				if (pathname.includes('/rules/branches/'))
					return answer([{ type: 'merge_queue', parameters: { merge_method: 'REBASE' } }]);
				throw new Error(`unexpected ${url}`);
			},
		};
	};
	const commit = (sha, message, { parents = 1, date = after } = {}) => ({
		sha,
		commit: { message, author: author(date), committer: author(date) },
		parents: Array.from({ length: parents }, (_, at) => ({ sha: `${at}`.repeat(40) })),
	});
	const inPullRequest = (pulls, number = 7, extra = {}) => {
		const fake = github({ pulls, ...extra });
		return pullRequestProblems({ repository, number, token: 't', fetchImpl: fake.fetchImpl });
	};
	const sha = (letter) => letter.repeat(40);

	it('reads the issues a message closes as gate_outcome does, this repository only', () => {
		assert.deepEqual(
			closes(
				'fix: mend (#90)\n\nCloses #1, fixes: #2 and resolved example/repo#3.\n' +
					'Fixes example/other#4. See #5. Close https://github.com/Example/Repo/issues/6\nclosesX #7\n',
				repository
			),
			[1, 2, 3, 6]
		);
	});

	it('asks a fix closing several issues for a line naming each, and one for its one issue', () => {
		const fix = (lines) => `fix: mend\n\n${lines}\n`;
		assert.deepEqual(
			landingProblems(fix('Found-by: use logic #1\nFound-by: review claim #2'), [1, 2]),
			[]
		);
		assert.deepEqual(landingProblems(fix('Found-by: use logic #1'), [1, 2]), [
			'It closes #2 among 2 issues, and no Found-by line names it: each needs its own.',
		]);
		assert.equal(
			landingProblems(fix('Found-by: use logic'), [1, 2]).length,
			2,
			'a bare line is not each'
		);
		assert.deepEqual(
			landingProblems(fix('Found-by: use logic'), [1]),
			[],
			'one issue takes a bare line'
		);
		assert.deepEqual(landingProblems(fix('Found-by: use logic #9'), [1]), [
			'It closes #1, and no Found-by line names it or leaves the number out.',
		]);
		assert.deepEqual(landingProblems(fix('Found-by: use logic'), []), []);
		assert.deepEqual(landingProblems('feat: add\n', [1, 2]), [], 'only a fix is asked');
		// a missing or unreadable line is said once, before the issues are counted
		assert.equal(landingProblems('fix: mend\n', [1, 2]).length, 1);
	});

	it('refuses a planted pull request: a fix without a line, and one missing an issue it closes', async () => {
		const found = await inPullRequest({
			7: {
				createdAt: after,
				closes: [12, 13, { number: 5, repository: { nameWithOwner: 'example/other' } }],
				commits: [
					commit(sha('a'), 'fix: mend a\n\nAssisted-by: Claude Code\n'),
					commit(sha('b'), 'Merge main into the branch\n', { parents: 2 }),
					commit(sha('d'), 'fix: mend d\n\nFound-by: use logic #12\n'),
				],
			},
		});
		assert.equal(found.checked, 2, 'a merge is dropped by the queue, so it is not asked');
		assert.deepEqual(found.problems, [
			{
				sha: sha('a'),
				problem: 'It is a fix and has no Found-by line, which says how the bug was found.',
			},
			{
				sha: sha('d'),
				problem: 'It closes #13 among 2 issues, and no Found-by line names it: each needs its own.',
			},
		]);
	});

	it('passes a pull request whose fixes say how each was found, and asks nothing of one opened before', async () => {
		const pulls = {
			7: {
				createdAt: after,
				closes: [12],
				commits: [
					commit(
						sha('a'),
						'fix: mend (#7)\n\nCloses #13.\n\nFound-by: use logic #12\nFound-by: check parity #13\n'
					),
				],
			},
			8: { createdAt: before, commits: [commit(sha('a'), 'fix: mend\n')] },
		};
		assert.deepEqual(await inPullRequest(pulls, 7), { checked: 1, problems: [] });
		const old = await inPullRequest(pulls, 8);
		assert.match(
			old.skipped,
			/^pull request #8 was opened at 2026-11-20T10:00:00Z, before the rule/
		);
	});

	it('refuses to read in part: a cut list of issues, a missing pull request, a failed read', async () => {
		const pull = { createdAt: after, closes: [12], totalCount: 101, commits: [] };
		await assert.rejects(inPullRequest({ 7: pull }), /not a whole list of the issues it closes/);
		await assert.rejects(inPullRequest({}), /pull request #7 could not be read/);
		await assert.rejects(
			inPullRequest({ 7: { createdAt: after, commits: [] } }, 7, { fail: '/commits' }),
			/502 down/
		);
		// GitHub stops at 250: pages of 100, 100 and 50 may be a list cut short
		for (const length of [250, 300]) {
			const many = Array.from({ length }, (_, at) =>
				commit(String(at % 10).repeat(40), 'feat: x\n')
			);
			await assert.rejects(
				inPullRequest({ 7: { createdAt: after, commits: many } }),
				/250 commits or more/
			);
		}
		const most = Array.from({ length: 249 }, (_, at) =>
			commit(String(at % 10).repeat(40), 'feat: x\n')
		);
		assert.equal((await inPullRequest({ 7: { createdAt: after, commits: most } })).checked, 249);
		await assert.rejects(inPullRequest({}, 'seven'), /PR_NUMBER must be/);
	});

	it('leaves out a closing issue the token cannot see, and refuses any other error or a short list', async () => {
		const hidden = {
			createdAt: after,
			closes: [12, null],
			errors: [
				{
					type: 'FORBIDDEN',
					path: ['repository', 'pullRequest', 'closingIssuesReferences', 'nodes', 1],
				},
			],
			commits: [commit(sha('a'), 'fix: mend\n\nFound-by: use logic #12\n')],
		};
		assert.deepEqual(await inPullRequest({ 7: hidden }), { checked: 1, problems: [] });
		const broken = {
			...hidden,
			errors: [{ type: 'FORBIDDEN', path: ['repository', 'pullRequest'] }],
		};
		await assert.rejects(inPullRequest({ 7: broken }), /pull request #7 could not be read/);
		const short = { createdAt: after, commitCount: 3, commits: [commit(sha('a'), 'feat: x\n')] };
		await assert.rejects(inPullRequest({ 7: short }), /listed 1 commits of the 3 it has/);
	});

	it('leaves a pull request to its merge group when the queue squashes', async () => {
		const fake = github({
			pulls: { 7: { createdAt: after, commits: [commit(sha('a'), 'fix: mend\n')] } },
		});
		const found = await pullRequestProblems({
			repository,
			number: 7,
			token: 't',
			fetchImpl: fake.fetchImpl,
			method: 'SQUASH',
		});
		assert.match(found.skipped, /the merge queue squashes/);
	});

	it('exits 1 on a planted pull request and 0 on one that says how, with GHES addresses', async () => {
		const pulls = {
			7: { createdAt: after, commits: [commit(sha('a'), 'fix: mend\n')] },
			8: { createdAt: after, commits: [commit(sha('a'), 'fix: mend\n\nFound-by: review logic\n')] },
			9: { createdAt: before, commits: [] },
		};
		const said = { log: [], fail: [] };
		const cli = (number, fake = github({ pulls })) => {
			said.log.length = 0;
			said.fail.length = 0;
			return {
				fake,
				code: main(['--pull-request'], {
					env: {
						GITHUB_REPOSITORY: repository,
						GITHUB_BASE_REF: 'main',
						GITHUB_API_URL: 'https://ghes.example/api/v3',
						PR_NUMBER: String(number),
					},
					fetchImpl: fake.fetchImpl,
					log: (line) => said.log.push(line),
					fail: (line) => said.fail.push(line),
				}),
			};
		};
		const planted = cli(7);
		assert.equal(await planted.code, 1);
		assert.match(said.fail.join('\n'), /^found-by: aaaaaaaa It is a fix and has no Found-by line/);
		assert.match(said.fail.join('\n'), /channel: review, check, daily, use, sweep, unknown/);
		// Each address is compared as a parsed URL, its origin whole and its path exactly.
		const at = planted.fake.asked.map((url) => new URL(url));
		assert.ok(
			at.some(
				({ origin, pathname }) => origin === 'https://ghes.example' && pathname === '/api/graphql'
			),
			'GHES GraphQL is /api/graphql'
		);
		assert.ok(
			at.some(
				({ origin, pathname }) =>
					origin === 'https://ghes.example' &&
					pathname === '/api/v3/repos/example/repo/rules/branches/main'
			),
			'GHES REST is /api/v3'
		);
		assert.equal(await cli(8).code, 0);
		assert.deepEqual(said.log, ['found-by: 1 commit(s) that land say how each fix was found']);
		assert.equal(await cli(9).code, 0);
		assert.match(said.log[0], /before the rule .*: not asked$/);
	});

	const queueRef = (n) => `refs/heads/gh-readonly-queue/main/pr-${n}-${'f'.repeat(40)}`;
	const groupOf = (commits) => ({
		merge_base_commit: { sha: sha('b') },
		status: 'ahead',
		behind_by: 0,
		total_commits: commits.length,
		commits,
	});
	const inGroup = async (commits, { pulls = {}, queue = [], headRef = queueRef(9) } = {}) => {
		const fake = github({ group: groupOf(commits), pulls, queue });
		const warned = [];
		const result = await mergeGroupProblems({
			repository,
			base: 'refs/heads/main',
			head,
			headRef,
			token: 't',
			fetchImpl: fake.fetchImpl,
			warn: (line) => warned.push(line),
		});
		return { ...result, asked: fake.asked, warned };
	};

	it("reads a merge group's commits by the queue branch that holds each, its own by its branch", async () => {
		const ahead = sha('e');
		const found = await inGroup(
			[
				commit(sha('1'), 'fix: from a pull request opened before\n'),
				commit(ahead, 'fix: queued ahead, without its line\n'),
				commit(head, 'fix: this group, closing two\n\nFound-by: use logic #12\n'),
			],
			{
				pulls: {
					5: { createdAt: before },
					6: { createdAt: after },
					9: { createdAt: after, closes: [12, 13] },
				},
				queue: [
					[sha('1'), 5],
					[ahead, 6],
					[head, 9],
				],
			}
		);
		assert.equal(found.checked, 2, 'the pull request opened before the rule is not asked');
		assert.deepEqual(found.problems, [
			{
				sha: ahead,
				problem: 'It is a fix and has no Found-by line, which says how the bug was found.',
				ahead: true,
			},
			{
				sha: head,
				problem: 'It closes #13 among 2 issues, and no Found-by line names it: each needs its own.',
			},
		]);
		assert.equal(
			found.asked.filter((url) => new URL(url).pathname.endsWith('/graphql')).length,
			3,
			'each pull request read once'
		);
		assert.equal(
			found.asked.filter((url) => new URL(url).pathname.includes('/git/matching-refs/')).length,
			1
		);
	});

	it('trusts no number a message gives, nor an author date: a spoofed (#n) is asked as its own pull request', async () => {
		// the group's own commit names an old pull request in its subject: its branch decides
		const spoof = await inGroup([commit(head, 'fix: dodge the rule (#5)\n', { date: before })], {
			pulls: { 5: { createdAt: before }, 9: { createdAt: after } },
		});
		assert.deepEqual(spoof.problems, [
			{
				sha: head,
				problem: 'It is a fix and has no Found-by line, which says how the bug was found.',
			},
		]);
		// a commit ahead with no queue entry, however old its author date, keeps no exemption
		const unknown = await inGroup(
			[
				commit(
					sha('e'),
					'fix: old-looking (#5)\n\nFixes #4 and fixes #5.\n\nFound-by: use logic #4\n',
					{ date: before }
				),
				commit(head, 'feat: x\n'),
			],
			{ pulls: { 5: { createdAt: before }, 9: { createdAt: after } }, queue: [[head, 9]] }
		);
		assert.deepEqual(unknown.problems, [
			{
				sha: sha('e'),
				problem: 'It closes #5 among 2 issues, and no Found-by line names it: each needs its own.',
				ahead: true,
			},
		]);
	});

	it('asks commits ahead as new when the queue cannot be read, and says so', async () => {
		const found = await inGroup(
			[commit(sha('e'), 'fix: queued ahead\n'), commit(head, 'feat: x\n')],
			{
				pulls: { 9: { createdAt: after } },
				queue: 'fail',
			}
		);
		assert.equal(found.problems.length, 1);
		assert.match(
			found.warned.join('\n'),
			/the merge queue's branches could not be read .*asked as if their pull requests were new/
		);
		await assert.rejects(
			inGroup([commit(head, 'feat: x\n')], { headRef: 'refs/heads/main' }),
			/HEAD_REF must be/
		);
		// a group of its own pull request opened before the rule asks nothing
		assert.equal(
			(await inGroup([commit(head, 'fix: old\n')], { pulls: { 9: { createdAt: before } } }))
				.checked,
			0
		);
	});

	it("tells a group's author that a commit queued ahead is that pull request's to fix", async () => {
		const ahead = sha('e');
		const fake = github({
			group: groupOf([commit(ahead, 'fix: queued ahead\n'), commit(head, 'feat: x\n')]),
			pulls: { 6: { createdAt: after }, 9: { createdAt: after } },
			queue: [[ahead, 6]],
		});
		const said = [];
		const code = await main(['--merge-group'], {
			env: {
				GITHUB_REPOSITORY: repository,
				BASE_REF: 'refs/heads/main',
				HEAD_SHA: head,
				HEAD_REF: queueRef(9),
			},
			fetchImpl: fake.fetchImpl,
			log: () => {},
			fail: (line) => said.push(line),
		});
		assert.equal(code, 1);
		const text = said.join('\n');
		assert.match(text, /^found-by: eeeeeeee \(queued ahead\) It is a fix and has no Found-by line/);
		assert.match(text, /belongs to a pull request queued ahead of this one/);
		assert.doesNotMatch(text, /git commit --amend/);
	});

	it('gives both pieces of advice when this group and one ahead are refused', async () => {
		const ahead = sha('e');
		const fake = github({
			group: groupOf([commit(ahead, 'fix: queued ahead\n'), commit(head, 'fix: this one\n')]),
			pulls: { 6: { createdAt: after }, 9: { createdAt: after } },
			queue: [[ahead, 6]],
		});
		const said = [];
		const code = await main(['--merge-group'], {
			env: {
				GITHUB_REPOSITORY: repository,
				BASE_REF: 'refs/heads/main',
				HEAD_SHA: head,
				HEAD_REF: queueRef(9),
			},
			fetchImpl: fake.fetchImpl,
			log: () => {},
			fail: (line) => said.push(line),
		});
		assert.equal(code, 1);
		const text = said.join('\n');
		assert.match(text, /git commit --amend/);
		assert.match(text, /belongs to a pull request queued ahead of this one/);
	});

	it('reads the queue branches page by page, and stops at a page that adds nothing', async () => {
		const pages = [];
		const refs = (from, count) =>
			Array.from({ length: count }, (_, at) => ({
				ref: `refs/heads/gh-readonly-queue/main/pr-${from + at}-${'0'.repeat(40)}`,
				object: { sha: (from + at).toString(16).padStart(40, '0') },
			}));
		const fetchImpl = async (url) => {
			const page = Number(/[?&]page=(\d+)/.exec(url)[1]);
			pages.push(page);
			return { ok: true, json: async () => (page === 1 ? refs(1, 100) : refs(101, 5)) };
		};
		const warned = [];
		const entries = await queueEntries({
			repository,
			branch: 'main',
			token: 't',
			fetchImpl,
			warn: (line) => warned.push(line),
		});
		assert.equal(entries.size, 105);
		assert.deepEqual(pages, [1, 2]);
		// a GitHub that gives the whole list on every page is read once more, then left
		pages.length = 0;
		const same = await queueEntries({
			repository,
			branch: 'main',
			token: 't',
			fetchImpl: async (url) => {
				pages.push(Number(/[?&]page=(\d+)/.exec(url)[1]));
				return { ok: true, json: async () => refs(1, 100) };
			},
			warn: (line) => warned.push(line),
		});
		assert.equal(same.size, 100);
		assert.deepEqual(pages, [1, 2]);
		assert.deepEqual(warned, []);
	});

	it('runs from the command line: a usage line, and a failed read is exit 2', () => {
		const script = fileURLToPath(new URL('./found-by.mjs', import.meta.url));
		const run = (args, env) =>
			spawnSync(process.execPath, [script, ...args], {
				encoding: 'utf8',
				env: { PATH: process.env.PATH, ...env },
			});
		const usage = run([], {});
		assert.equal(usage.status, 2);
		assert.match(
			usage.stderr,
			/Usage: node scripts\/found-by\.mjs --pull-request \| --merge-group/
		);
		const unnamed = run(['--pull-request'], { PR_NUMBER: '7' });
		assert.equal(unnamed.status, 2);
		assert.match(unnamed.stderr, /GITHUB_REPOSITORY must name the repository/);
		const queue = run(['--merge-group'], {
			GITHUB_REPOSITORY: repository,
			BASE_REF: 'main',
			HEAD_SHA: head,
		});
		assert.equal(queue.status, 2);
		assert.match(queue.stderr, /HEAD_REF must be the merge group's branch/);
		const based = run(['--merge-group'], {
			GITHUB_REPOSITORY: repository,
			BASE_REF: 'main',
			HEAD_SHA: head,
			HEAD_REF: queueRef(9),
		});
		assert.equal(based.status, 2);
		assert.match(based.stderr, /BASE_REF must be the merge group's target branch/);
	});
});
