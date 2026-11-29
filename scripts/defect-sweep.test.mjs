import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	buildIssueBody,
	DefectFilingError,
	fileDefect,
	formatTargets,
	main,
	rankHotspots,
} from '../endpoints/botcore/src/botcore/skills/bloat-sweeper/scripts/defect-sweep.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const cleanGitEnv = () =>
	Object.fromEntries(
		Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') && k !== 'NODE_TEST_CONTEXT')
	);

function makeTempDir(t, prefix = 'afd-defect-sweep-') {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeFakeExec({ ghResult, realRoot }) {
	const ghCalls = [];
	const exec = (command, args, opts) => {
		if (command === 'gh') {
			ghCalls.push({ command, args, cwd: opts?.cwd });
			return (
				ghResult ?? {
					status: 0,
					signal: null,
					stdout: 'https://github.com/lushly-dev/afd/issues/9999\n',
					stderr: '',
					error: null,
				}
			);
		}
		const result = spawnSync(command, args, {
			cwd: opts?.cwd ?? realRoot,
			env: cleanGitEnv(),
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		return {
			status: result.status,
			signal: result.signal ?? null,
			stdout: result.stdout ?? '',
			stderr: result.stderr ?? '',
			error: result.error ?? null,
		};
	};
	return { exec, ghCalls };
}

describe('defect-sweep', () => {
	it('ranks churned files even below the size threshold alongside oversized files', () => {
		const ranked = rankHotspots(
			[
				{ path: 'a.ts', area: 'pkg', lines: 120, churn: 0, openPullRequests: [] },
				{ path: 'b.ts', area: 'pkg', lines: 200, churn: 8, openPullRequests: [] },
				{ path: 'c.ts', area: 'pkg', lines: 600, churn: 0, openPullRequests: [] },
				{ path: 'd.ts', area: 'pkg', lines: 550, churn: 4, openPullRequests: [] },
			],
			500
		);
		assert.deepEqual(
			ranked.map((f) => f.path),
			['d.ts', 'b.ts', 'c.ts']
		);
	});

	it('refuses to file without a real executed failing test and never calls gh', (t) => {
		const dir = makeTempDir(t);
		const passingTest = join(dir, 'passing.test.mjs');
		writeFileSync(
			passingTest,
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('passes', () => assert.equal(1, 1));\n",
			'utf8'
		);
		const { exec, ghCalls } = makeFakeExec({ realRoot: dir });

		// Missing --test-file.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: broken parser',
						summary: 'fails on empty input',
						testName: 'parser handles empty input',
						testCommand: [process.execPath, '--test', passingTest],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /--test-file/.test(err.message)
		);

		// Missing test command.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: broken parser',
						summary: 'fails on empty input',
						testName: 'parser handles empty input',
						testFile: 'passing.test.mjs',
						testCommand: [],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /failing test command/.test(err.message)
		);

		// Passing test (exit 0) must be refused.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: broken parser',
						summary: 'fails on empty input',
						testName: 'passes',
						testFile: 'passing.test.mjs',
						testCommand: [process.execPath, '--test', passingTest],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /passed \(exit 0\)/.test(err.message)
		);

		// Missing file passed to runner (Node exits non-zero with "Could not find") must be refused.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: missing file runner error',
						summary: 'should not count as a failing test',
						testName: 'does-not-exist.test.mjs',
						testFile: 'passing.test.mjs',
						testCommand: [process.execPath, '--test', join(dir, 'does-not-exist.test.mjs')],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /missing file\/module/.test(err.message)
		);

		// Non-zero command whose output does not identify the named test must be refused.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: unrelated crash',
						summary: 'output never names the test',
						testName: 'specific failing case',
						testFile: 'passing.test.mjs',
						testCommand: [
							process.execPath,
							'-e',
							'console.error("generic error"); process.exit(1)',
						],
					},
					{ root: dir, exec }
				),
			(err) =>
				err instanceof DefectFilingError &&
				/did not identify the named failing test/.test(err.message)
		);

		// Nonexistent binary (spawn error) must be refused.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: broken parser',
						summary: 'fails on empty input',
						testName: 'passes',
						testFile: 'passing.test.mjs',
						testCommand: ['definitely-not-a-real-binary-xyz-12345'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /could not run/.test(err.message)
		);

		assert.equal(ghCalls.length, 0);
	});

	it('refuses when failing output misses --expect-output or labels fail triage rules', (t) => {
		const dir = makeTempDir(t);
		const failingTest = join(dir, 'repro.test.mjs');
		writeFileSync(
			failingTest,
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('repro', () => assert.equal('actual', 'expected'));\n",
			'utf8'
		);
		const { exec, ghCalls } = makeFakeExec({ realRoot: REPO_ROOT });

		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: parser mismatch',
						summary: 'returns actual instead of expected',
						testName: 'repro',
						testFile: failingTest,
						labels: 'status:planned,execution:bounded,type:bug,area:botcore',
						expectOutput: 'SOME_UNRELATED_ERROR_CODE',
						testCommand: [process.execPath, '--test', failingTest],
					},
					{ root: REPO_ROOT, exec }
				),
			(err) => err instanceof DefectFilingError && /did not contain expected text/.test(err.message)
		);

		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: parser mismatch',
						summary: 'returns actual instead of expected',
						testName: 'repro',
						testFile: failingTest,
						labels: 'status:planned,execution:bounded,area:botcore',
						testCommand: [process.execPath, '--test', failingTest],
					},
					{ root: REPO_ROOT, exec }
				),
			(err) => err instanceof DefectFilingError && /type:bug/.test(err.message)
		);

		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: parser mismatch',
						summary: 'returns actual instead of expected',
						testName: 'repro',
						testFile: failingTest,
						labels: 'status:triage,type:bug',
						testCommand: [process.execPath, '--test', failingTest],
					},
					{ root: REPO_ROOT, exec }
				),
			(err) => err instanceof DefectFilingError && /issue-labels\.mjs/.test(err.message)
		);

		assert.equal(ghCalls.length, 0);
	});

	it('files an issue with pasted failing test and triaged labels when the test fails', (t) => {
		const dir = makeTempDir(t);
		const failingTest = join(dir, 'repro.test.mjs');
		writeFileSync(
			failingTest,
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('repro empty input', () => assert.equal('bad', 'good'));\n",
			'utf8'
		);
		const { exec, ghCalls } = makeFakeExec({ realRoot: REPO_ROOT });

		const dry = fileDefect(
			{
				title: 'bug(botcore): repro empty input',
				summary: 'Returns bad instead of good on empty input.',
				testName: 'repro empty input',
				testFile: failingTest,
				labels: 'status:planned,execution:bounded,type:bug,area:botcore',
				expectOutput: 'repro empty input',
				dryRun: true,
				testCommand: [process.execPath, '--test', failingTest],
			},
			{ root: REPO_ROOT, exec }
		);
		assert.equal(dry.dryRun, true);
		assert.equal(dry.filed, false);
		assert.equal(ghCalls.length, 0);

		const filed = fileDefect(
			{
				title: 'bug(botcore): repro empty input',
				summary: 'Returns bad instead of good on empty input.',
				testName: 'repro empty input',
				testFile: failingTest,
				labels: 'status:planned,execution:bounded,type:bug,area:botcore',
				expectOutput: 'repro empty input',
				testCommand: [process.execPath, '--test', failingTest],
			},
			{ root: REPO_ROOT, exec }
		);
		assert.equal(filed.filed, true);
		assert.equal(filed.url, 'https://github.com/lushly-dev/afd/issues/9999');
		assert.equal(ghCalls.length, 1);
		const args = ghCalls[0].args;
		assert.equal(args[0], 'issue');
		assert.equal(args[1], 'create');
		assert.ok(args.includes('type:bug'));
		assert.ok(args.includes('status:planned'));
		const body = args[args.indexOf('--body') + 1];
		assert.match(body, /repro empty input/);
		assert.match(body, /assert\.equal\('bad', 'good'\)/);
		assert.match(body, /Observed failure/);
	});

	it('validates --test-branch commit, flag injection, and exact byte match with disk', (t) => {
		const dir = makeTempDir(t);
		const git = (args) =>
			execFileSync('git', args, {
				cwd: dir,
				env: cleanGitEnv(),
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
			});
		git(['init', '-b', 'main']);
		git(['config', 'user.name', 'Test User']);
		git(['config', 'user.email', 'test@example.com']);
		git(['config', 'commit.gpgsign', 'false']);
		writeFileSync(join(dir, 'README.md'), 'hello\n', 'utf8');
		git(['add', 'README.md']);
		git(['commit', '-q', '-m', 'init']);

		git(['checkout', '-b', 'repro/defect-1']);
		mkdirSync(join(dir, 'tests'), { recursive: true });
		const committedSource =
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fails on main', () => assert.fail('boom'));\n";
		writeFileSync(join(dir, 'tests/repro.test.mjs'), committedSource, 'utf8');
		git(['add', 'tests/repro.test.mjs']);
		git(['commit', '-q', '-m', 'test: failing repro']);

		const { exec, ghCalls } = makeFakeExec({ realRoot: dir });

		// Flag-like branch name refused.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: boom',
						summary: 'boom on main',
						testName: 'fails on main',
						testBranch: '--all',
						testFile: 'tests/repro.test.mjs',
						testCommand: [process.execPath, '--test', join(dir, 'tests/repro.test.mjs')],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /invalid --test-branch/.test(err.message)
		);

		// Nonexistent branch refused.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: boom',
						summary: 'boom on main',
						testName: 'fails on main',
						testBranch: 'repro/does-not-exist',
						testFile: 'tests/repro.test.mjs',
						testCommand: [process.execPath, '--test', join(dir, 'tests/repro.test.mjs')],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /does not resolve/.test(err.message)
		);

		// Uncommitted local modification that differs from branch blob must be refused.
		writeFileSync(
			join(dir, 'tests/repro.test.mjs'),
			`${committedSource}// local unpushed change\n`,
			'utf8'
		);
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: boom',
						summary: 'boom on main',
						testName: 'fails on main',
						testBranch: 'repro/defect-1',
						testFile: 'tests/repro.test.mjs',
						testCommand: [process.execPath, '--test', join(dir, 'tests/repro.test.mjs')],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /differs from committed blob/.test(err.message)
		);
		assert.equal(ghCalls.length, 0);

		// Restore exact committed bytes: filing succeeds and records immutable SHA + source.
		writeFileSync(join(dir, 'tests/repro.test.mjs'), committedSource, 'utf8');
		const filed = fileDefect(
			{
				title: 'bug: boom',
				summary: 'boom on main',
				testName: 'fails on main',
				testBranch: 'repro/defect-1',
				testFile: 'tests/repro.test.mjs',
				testCommand: [process.execPath, '--test', join(dir, 'tests/repro.test.mjs')],
			},
			{ root: dir, exec }
		);
		assert.equal(filed.filed, true);
		assert.equal(ghCalls.length, 1);
		assert.match(filed.body, /`repro\/defect-1` @ `[0-9a-f]{12}` \(`tests\/repro\.test\.mjs`\)/);
		assert.match(filed.body, /assert\.fail\('boom'\)/);
	});

	it('uses dynamic backtick fences and exercises CLI main() for targets and file', (t) => {
		const body = buildIssueBody({
			summary: 'fenced test',
			testName: 'fenced',
			testCommand: ['node', '--test', 'a.mjs'],
			testFile: 'a.mjs',
			testBranch: null,
			branchSha: null,
			testSource: 'const md = "```js\\ncode\\n```";\n',
			baseSha: 'abc1234',
			exitCode: 1,
			output: 'failed with ```triple``` ticks',
		});
		assert.match(body, /````js\nconst md = "```js/);
		assert.match(body, /````text\nfailed with ```triple``` ticks\n````/);

		// formatTargets reports skipped open-PR count alongside free hotspots.
		const formatted = formatTargets(
			{
				head: 'abc1234',
				date: '2026-11-28',
				churnDays: 90,
				threshold: 500,
				area: 'pkg',
				hotspots: [{ path: 'pkg/src/free.ts', area: 'pkg', lines: 300, churn: 5 }],
				skippedOpenPrCount: 2,
				pullRequestsKnown: true,
			},
			1
		);
		assert.match(formatted, /pkg\/src\/free\.ts/);
		assert.match(formatted, /2 hotspot\(s\) skipped due to open pull requests/);

		// CLI main('targets') and main('file --dry-run ... -- ...') on a temp git repo.
		const dir = makeTempDir(t);
		const git = (args) =>
			execFileSync('git', args, {
				cwd: dir,
				env: cleanGitEnv(),
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
			});
		git(['init', '-b', 'main']);
		git(['config', 'user.name', 'Test User']);
		git(['config', 'user.email', 'test@example.com']);
		git(['config', 'commit.gpgsign', 'false']);
		mkdirSync(join(dir, 'pkg/src'), { recursive: true });
		writeFileSync(join(dir, 'pkg/package.json'), '{"name":"pkg"}\n', 'utf8');
		writeFileSync(join(dir, 'pkg/src/hot.ts'), 'export const x = 1;\n'.repeat(20), 'utf8');
		const reproPath = join(dir, 'repro.test.mjs');
		writeFileSync(
			reproPath,
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('cli repro', () => assert.equal(1, 2));\n",
			'utf8'
		);
		git(['add', 'pkg']);
		git(['commit', '-q', '-m', 'init pkg']);

		const targetsJson = JSON.parse(main(['targets', '--top', '5', '--json'], dir));
		assert.equal(targetsJson.area, 'pkg');
		assert.equal(targetsJson.hotspots[0].path, 'pkg/src/hot.ts');

		const { exec, ghCalls } = makeFakeExec({ realRoot: dir });
		const dryOut = main(
			[
				'file',
				'--title',
				'bug: cli repro',
				'--summary',
				'1 is not 2',
				'--test-name',
				'cli repro',
				'--test-file',
				reproPath,
				'--dry-run',
				'--',
				process.execPath,
				'--test',
				reproPath,
			],
			dir,
			exec
		);
		assert.match(dryOut, /Verified failing test/);
		assert.equal(ghCalls.length, 0);
	});
});
