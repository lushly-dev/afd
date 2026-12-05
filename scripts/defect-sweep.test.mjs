import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	buildIssueBody,
	commandReferencesTestFile,
	commandRefusal,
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

function makeTriagedTempRepo(t) {
	const dir = makeTempDir(t);
	mkdirSync(join(dir, 'scripts'), { recursive: true });
	mkdirSync(join(dir, '.github'), { recursive: true });
	copyFileSync(
		join(REPO_ROOT, 'scripts', 'issue-labels.mjs'),
		join(dir, 'scripts', 'issue-labels.mjs')
	);
	copyFileSync(join(REPO_ROOT, '.github', 'labels.json'), join(dir, '.github', 'labels.json'));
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

		// Runner-level "Could not find '...'", pytest "collected 0 items", pytest collection errors,
		// and generic ENOENT without testName must all be refused.
		const runnerErrExec = (command, args, opts) => {
			if (command === 'fake-node-missing') {
				return {
					status: 1,
					signal: null,
					stdout: '',
					stderr: `Could not find '${passingTest}'\n`,
					error: null,
				};
			}
			if (command === 'fake-pytest-zero') {
				return {
					status: 5,
					signal: null,
					stdout: 'collected 0 items\n\nno tests ran in 0.01s\n',
					stderr: '',
					error: null,
				};
			}
			if (command === 'fake-pytest-collect-err') {
				return {
					status: 2,
					signal: null,
					stdout:
						'ERROR collecting passing.test.mjs\nImportError while importing test module\nInterrupted: 1 error during collection\n',
					stderr: '',
					error: null,
				};
			}
			if (command === 'fake-generic-enoent') {
				return {
					status: 1,
					signal: null,
					stdout: '',
					stderr: 'ENOENT: no such file or directory\n',
					error: null,
				};
			}
			return exec(command, args, opts);
		};
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: missing file runner error',
						summary: 'should not count as a failing test',
						testName: 'passing.test.mjs',
						testFile: 'passing.test.mjs',
						testCommand: ['fake-node-missing', '--test', passingTest],
					},
					{ root: dir, exec: runnerErrExec }
				),
			(err) => err instanceof DefectFilingError && /missing file\/module/.test(err.message)
		);
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: zero tests collected',
						summary: 'pytest exit 5 with 0 items is not a failing test',
						testName: 'collected 0 items',
						testFile: 'passing.test.mjs',
						testCommand: ['fake-pytest-zero', 'passing.test.mjs'],
					},
					{ root: dir, exec: runnerErrExec }
				),
			(err) => err instanceof DefectFilingError && /missing file\/module/.test(err.message)
		);
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: pytest collection error',
						summary: 'collection error is not an executed failing test',
						testName: 'passing.test.mjs',
						testFile: 'passing.test.mjs',
						testCommand: ['fake-pytest-collect-err', 'passing.test.mjs'],
					},
					{ root: dir, exec: runnerErrExec }
				),
			(err) => err instanceof DefectFilingError && /missing file\/module/.test(err.message)
		);
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: unidentified ENOENT crash',
						summary: 'generic ENOENT without testName is not an executed failing test',
						testName: 'my failing test',
						testFile: 'passing.test.mjs',
						testCommand: ['fake-generic-enoent', 'passing.test.mjs'],
					},
					{ root: dir, exec: runnerErrExec }
				),
			(err) => err instanceof DefectFilingError && /missing file\/module/.test(err.message)
		);

		// Broken top-level module import (ERR_MODULE_NOT_FOUND) must be refused under both
		// spec and TAP reporters (Node 22 defaults to TAP when stdout is piped, prefixing child
		// stderr lines with `# `).
		const brokenImportTest = join(dir, 'broken-import.test.mjs');
		writeFileSync(
			brokenImportTest,
			"import './missing-dep-xyz.mjs';\nimport { test } from 'node:test';\ntest('broken-import.test.mjs', () => {});\n",
			'utf8'
		);
		for (const reporterArgs of [[], ['--test-reporter=tap']]) {
			assert.throws(
				() =>
					fileDefect(
						{
							title: 'bug: broken import',
							summary: 'fails before tests run',
							testName: 'broken-import.test.mjs',
							testFile: 'broken-import.test.mjs',
							testCommand: [process.execPath, '--test', ...reporterArgs, brokenImportTest],
						},
						{ root: dir, exec }
					),
				(err) => err instanceof DefectFilingError && /missing file\/module/.test(err.message)
			);
		}

		// Failing test whose output does not identify the named test must be refused.
		const otherFailingTest = join(dir, 'other-failing.test.mjs');
		writeFileSync(
			otherFailingTest,
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('unrelated test name', () => assert.equal(1, 2));\n",
			'utf8'
		);
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: unrelated crash',
						summary: 'output never names the test',
						testName: 'specific failing case',
						testFile: 'other-failing.test.mjs',
						testCommand: [process.execPath, '--test', otherFailingTest],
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
						testCommand: ['definitely-not-a-real-binary-xyz-12345', 'passing.test.mjs'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /could not run/.test(err.message)
		);

		assert.equal(ghCalls.length, 0);
	});

	it('refuses when the test command does not reference --test-file and matches runner path forms', (t) => {
		const dir = makeTempDir(t);
		mkdirSync(join(dir, 'tests'), { recursive: true });
		const reproTest = join(dir, 'tests', 'repro.test.mjs');
		const otherTest = join(dir, 'tests', 'other.test.mjs');
		writeFileSync(
			reproTest,
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('real repro', () => assert.equal(1, 2));\n",
			'utf8'
		);
		writeFileSync(
			otherTest,
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('real repro', () => assert.equal(1, 2));\n",
			'utf8'
		);
		const { exec, ghCalls } = makeFakeExec({ realRoot: dir });

		// Unrelated failing command that prints --test-name without referencing --test-file must be refused.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: spoofed command',
						summary: 'inline eval prints test name without running test file',
						testName: 'real repro',
						testFile: 'tests/repro.test.mjs',
						testCommand: [process.execPath, '-e', 'console.error("real repro"); process.exit(1)'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must reference --test-file/.test(err.message)
		);

		// Inline code string merely containing the filename substring must still be refused.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: substring spoof',
						summary: 'mentions filename inside inline code string',
						testName: 'real repro',
						testFile: 'tests/repro.test.mjs',
						testCommand: [
							process.execPath,
							'-e',
							'console.error("tests/repro.test.mjs real repro"); process.exit(1)',
						],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must reference --test-file/.test(err.message)
		);

		// Command targeting a different test file must be refused.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: wrong file',
						summary: 'runs a different test file',
						testName: 'real repro',
						testFile: 'tests/repro.test.mjs',
						testCommand: [process.execPath, '--test', otherTest],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must reference --test-file/.test(err.message)
		);

		// Inline-eval flags (node -e, sh -c) passing --test-file as a dummy positional arg must be refused.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: node -e trailing file spoof',
						summary: 'passes test file after -e without running it',
						testName: 'real repro',
						testFile: 'tests/repro.test.mjs',
						testCommand: [
							process.execPath,
							'-e',
							'console.error("real repro"); process.exit(1)',
							'tests/repro.test.mjs',
						],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must reference --test-file/.test(err.message)
		);
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: sh -c trailing file spoof',
						summary: 'passes test file after sh -c without running it',
						testName: 'real repro',
						testFile: 'tests/repro.test.mjs',
						testCommand: ['sh', '-c', 'echo "real repro"; exit 1', 'tests/repro.test.mjs'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must reference --test-file/.test(err.message)
		);

		// -C / --dir changing cwd must not match a root-relative path that does not resolve inside that dir.
		mkdirSync(join(dir, 'other-pkg'), { recursive: true });
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: -C dir mismatch',
						summary: '-C switches cwd so root path does not match',
						testName: 'real repro',
						testFile: 'tests/repro.test.mjs',
						testCommand: ['pnpm', '-C', 'other-pkg', 'vitest', 'run', 'tests/repro.test.mjs'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must reference --test-file/.test(err.message)
		);

		assert.equal(ghCalls.length, 0);

		// Positive path-matching checks (relative, ./, pytest ::selector, :line, --flag=, --directory, cargo --test).
		const ctx = {
			root: dir,
			realRoot: realpathSync(dir),
			realTestFile: realpathSync(reproTest),
			relPosix: 'tests/repro.test.mjs',
		};
		assert.equal(
			commandReferencesTestFile(['node', '--test', './tests/repro.test.mjs'], ctx),
			true
		);
		assert.equal(
			commandReferencesTestFile(['pytest', 'tests/repro.test.mjs::test_case'], ctx),
			true
		);
		assert.equal(
			commandReferencesTestFile(['pnpm', 'vitest', 'run', 'tests/repro.test.mjs:42'], ctx),
			true
		);
		assert.equal(commandReferencesTestFile(['runner', '--file=tests/repro.test.mjs'], ctx), true);
		assert.equal(
			commandReferencesTestFile(
				['uv', '--directory', 'tests', 'run', 'pytest', 'repro.test.mjs::test_case'],
				ctx
			),
			true
		);
		assert.equal(
			commandReferencesTestFile(['node', '-e', 'console.error("tests/repro.test.mjs")'], ctx),
			false
		);
		const rustTest = join(dir, 'tests', 'repro.rs');
		writeFileSync(rustTest, '#[test]\nfn fails() { panic!("boom"); }\n', 'utf8');
		assert.equal(
			commandReferencesTestFile(['cargo', 'test', '--test', 'repro'], {
				root: dir,
				realRoot: realpathSync(dir),
				realTestFile: realpathSync(rustTest),
				relPosix: 'tests/repro.rs',
			}),
			true
		);
	});

	/** A repository with tests/repro.test.mjs and a run.sh beside it, and the context to match. */
	function scratchRepo(t) {
		const dir = makeTempDir(t);
		mkdirSync(join(dir, 'tests'), { recursive: true });
		const reproTest = join(dir, 'tests', 'repro.test.mjs');
		writeFileSync(reproTest, "import { test } from 'node:test';\n", 'utf8');
		writeFileSync(join(dir, 'run.sh'), 'echo "real repro"; exit 1\n', 'utf8');
		const ctx = {
			root: dir,
			realRoot: realpathSync(dir),
			realTestFile: realpathSync(reproTest),
			relPosix: 'tests/repro.test.mjs',
		};
		return { dir, ctx, test: 'tests/repro.test.mjs' };
	}
	const unbound = (ctx, commands) => {
		for (const command of commands) {
			assert.equal(commandReferencesTestFile(command, ctx), false, command.join(' '));
		}
	};
	const bound = (ctx, commands) => {
		for (const command of commands) {
			assert.equal(commandRefusal(command), null, command.join(' '));
			assert.equal(commandReferencesTestFile(command, ctx), true, command.join(' '));
		}
	};
	const refusedFor = (ctx, cases, options) => {
		for (const [command, reason] of cases) {
			assert.match(commandRefusal(command, options) ?? '', reason, command.join(' '));
			assert.equal(commandReferencesTestFile(command, { ...ctx, ...options }), false);
		}
	};

	it('refuses a command that can run other code beside the test file it names', (t) => {
		const { dir, ctx, test } = scratchRepo(t);
		// A shell runs its script argument; a test file after it is only a positional argument.
		unbound(ctx, [
			['bash', 'run.sh', test],
			['bash', '-e', 'run.sh', test],
			['bash', '-ec', 'echo real repro; exit 1', test],
			['env', '-u', 'X', 'bash', '-c', 'echo real repro; exit 1', test],
			['env', 'env', 'bash', 'run.sh', test],
			['timeout', '10', 'bash', 'run.sh', test],
			['timeout', '-s', 'KILL', '10', 'sh', 'run.sh', test],
			['wsl', 'bash', 'run.sh', test],
			['nice', '-n', '5', 'bash', 'run.sh', test],
		]);
		bound(ctx, [
			['bash', test],
			['bash', '-e', '-o', 'pipefail', test],
			['bash', '-eo', 'pipefail', test],
			['bash', '--', test],
			['env', 'CI=1', 'bash', test],
			['timeout', '-s', 'KILL', '10', 'bash', test],
			['runner', 'a..b', '...', test],
			// `python -m` hands the rest to the module, whose `-c` is not Python's.
			['python3', '-m', 'pytest', '-c', 'pyproject.toml', test],
		]);
		refusedFor(ctx, [
			[['env', 'BASH_ENV=/outside/x.sh', 'bash', test], /`BASH_ENV=` can run code/],
			[['env', 'ENV=/outside/x.sh', 'sh', test], /`ENV=` can run code/],
			[['env', '-S', 'bash run.sh', test], /`-S` runs the command from another/],
			[['env', '--split-string=bash run.sh', test], /runs the command from another/],
			[['bash', 'subdir/link/../run.sh', test], /has a `\.\.` segment/],
			[['perl', 'subdir/link/../run.pl', test], /has a `\.\.` segment/],
			[['runner', '--setup=../run.sh', test], /has a `\.\.` segment/],
			[['runner', '..', test], /has a `\.\.` segment/],
			[['node', '--test', 'tests\\..\\tests\\repro.test.mjs'], /has a `\.\.` segment/],
		]);
		const { exec, ghCalls } = makeFakeExec({ realRoot: dir });
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: startup file',
						summary: 'BASH_ENV runs another file first',
						testName: 'real repro',
						testFile: test,
						testCommand: ['env', 'BASH_ENV=run.sh', 'bash', test],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /`BASH_ENV=`/.test(err.message)
		);
		assert.equal(ghCalls.length, 0);
	});

	it("reads a shell's script operand as written, without a runner's selector", (t) => {
		const { ctx, test } = scratchRepo(t);
		unbound(ctx, [['bash', `${test}::case`]]);
	});

	it("reads a wrapper's operands after the `--` that ends its options", (t) => {
		const { ctx, test } = scratchRepo(t);
		unbound(ctx, [['timeout', '--', '10', 'bash', 'run.sh', test]]);
		bound(ctx, [['timeout', '--', '10', 'bash', test]]);
	});

	it("refuses a shell's stdin and startup-file options", (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['bash', '--rcfile', 'run.sh', '-i', test], /`--rcfile` makes the shell read/],
			[['bash', '--init-file', 'run.sh', '-i', test], /`--init-file` makes the shell/],
			[['bash', '-i', test], /`-i` makes the shell read/],
			[['bash', '-l', test], /`-l` makes the shell read/],
			[['bash', '--login', test], /`--login` makes the shell read/],
			[['bash', '-s', test], /`-s` makes the shell read/],
			[['sh', '-', test], /`-` makes the shell read/],
		]);
	});

	it('refuses a root-relative path on Windows, one under the drive root included', (t) => {
		const { dir, ctx, test } = scratchRepo(t);
		const win = { platform: 'win32' };
		refusedFor(
			ctx,
			[
				[['bash', `/srv/repo/${test}`], /root-relative path/],
				[['runner', `--file=/srv/repo/${test}`], /root-relative path/],
				// A file directly under the drive's root has no second separator.
				[['bash', '/run.sh', test], /root-relative path/],
			],
			win
		);
		assert.equal(commandRefusal(['tool', '/nologo', test], win), null);
		assert.equal(commandRefusal(['bash', `/srv/repo/${test}`], { platform: 'linux' }), null);
		const { exec, ghCalls } = makeFakeExec({ realRoot: dir });
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: root-relative on win32',
						summary: 'MSYS bash reads /srv under its own root',
						testName: 'real repro',
						testFile: test,
						testCommand: ['bash', `/srv/repo/${test}`],
					},
					{ root: dir, exec, platform: 'win32' }
				),
			(err) => err instanceof DefectFilingError && /root-relative path/.test(err.message)
		);
		assert.equal(ghCalls.length, 0);
	});

	it("reads a value option that ends a wrapper's option cluster", (t) => {
		const { ctx, test } = scratchRepo(t);
		unbound(ctx, [
			['env', '-iu', 'X', 'bash', '-c', 'echo real repro; exit 1', test],
			['timeout', '-vs', 'KILL', '10', 'bash', 'run.sh', test],
		]);
		refusedFor(ctx, [
			[['env', '-iS', 'bash run.sh', test], /`-iS` runs the command from another/],
			[['env', '-iC', '/outside', 'bash', test], /`-iC` runs the command from another/],
		]);
	});

	it('refuses an assignment that can run other code', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['env', 'PATH=/outside', 'bash', test], /`PATH=` can run code/],
			[['env', 'NODE_OPTIONS=--require=/x.js', 'node', '--test', test], /`NODE_OPTIONS=`/],
			[['env', 'LD_PRELOAD=/x.so', 'bash', test], /`LD_PRELOAD=`/],
		]);
	});

	it("refuses a wrapper's change of directory", (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['env', '-C/outside', 'bash', test], /runs the command from another/],
			[['env', '--chdir', '/outside', 'bash', test], /`--chdir` runs the command/],
			[['wsl', '--cd', '/outside', 'bash', test], /`--cd` runs the command/],
		]);
	});

	it("refuses Python's -c inside an option cluster", (t) => {
		const { ctx, test } = scratchRepo(t);
		unbound(ctx, [['python3', '-Bc', 'print("real repro")', test]]);
	});

	it("reads the value of Python's -W and -X as a value, not as options", (t) => {
		const { ctx, test } = scratchRepo(t);
		unbound(ctx, [
			['python3', '-Wmodule', '-c', 'print("real repro")', test],
			['python3', '-Ximporttime', '-c', 'print("real repro")', test],
			['python3', '-W', 'ignore', '-c', 'print("real repro")', test],
			// The Windows launcher's `-V:<tag>` takes a value too, `m` included.
			['py', '-V:3.12-arm64', '-c', 'print("real repro")', test],
		]);
		bound(ctx, [
			['python3', '-Xtracemalloc', '-m', 'pytest', test],
			['python3', '-X', 'dev', '-m', 'pytest', test],
		]);
	});

	it('refuses the variables and options that point zsh or ksh at a startup file', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['env', 'ZDOTDIR=/outside', 'zsh', test], /`ZDOTDIR=` can run code/],
			[['env', 'HOME=/outside', 'zsh', test], /`HOME=` can run code/],
			[['ksh', '-E', test], /`-E` makes the shell read/],
		]);
		// Only zsh and ksh read a startup file under HOME before the script.
		bound(ctx, [
			['bash', '-E', test],
			['env', 'HOME=/elsewhere', 'node', '--test', test],
		]);
	});

	it("leaves the arguments after a shell's script to the script", (t) => {
		const { ctx, test } = scratchRepo(t);
		bound(ctx, [['bash', test, '-check']]);
	});

	it('runs the test command without a startup file named in the caller environment', (t) => {
		if (process.platform === 'win32') return t.skip('needs a POSIX bash');
		const dir = makeTempDir(t);
		mkdirSync(join(dir, 'tests'), { recursive: true });
		writeFileSync(join(dir, 'tests', 'repro.sh'), 'echo "real repro"; exit 1\n', 'utf8');
		const startup = join(makeTempDir(t, 'afd-defect-outside-'), 'startup.sh');
		writeFileSync(startup, 'echo STARTUP-SOURCED\n', 'utf8');
		const saved = process.env.BASH_ENV;
		process.env.BASH_ENV = startup;
		t.after(() => {
			if (saved === undefined) delete process.env.BASH_ENV;
			else process.env.BASH_ENV = saved;
		});
		const result = fileDefect(
			{
				title: 'bug: startup file',
				summary: 'an inherited BASH_ENV would run first',
				testName: 'real repro',
				testFile: 'tests/repro.sh',
				testCommand: ['bash', 'tests/repro.sh'],
				dryRun: true,
			},
			{ root: dir }
		);
		assert.match(result.body, /real repro/);
		assert.doesNotMatch(result.body, /STARTUP-SOURCED/);
	});

	it('confines --test-file inside the repository root in pasted mode and rejects symlinks escaping root', (t) => {
		const dir = makeTempDir(t, 'afd-defect-repo-');
		const outsideDir = makeTempDir(t, 'afd-defect-outside-');
		const outsideNested = join(outsideDir, 'nested');
		mkdirSync(outsideNested, { recursive: true });
		const outsideFile = join(outsideDir, 'secret.test.mjs');
		const outsideBenign = join(outsideDir, 'benign.test.mjs');
		writeFileSync(
			outsideFile,
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('outside', () => assert.equal(1, 2));\n",
			'utf8'
		);
		writeFileSync(
			outsideBenign,
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('outside', () => assert.equal(1, 2));\n",
			'utf8'
		);
		mkdirSync(join(dir, 'subdir'), { recursive: true });
		writeFileSync(
			join(dir, 'subdir', 'benign.test.mjs'),
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('outside', () => assert.equal(1, 2));\n",
			'utf8'
		);
		symlinkSync(outsideFile, join(dir, 'escape-file.test.mjs'));
		symlinkSync(outsideDir, join(dir, 'escape-dir'));
		symlinkSync(outsideNested, join(dir, 'subdir', 'escape-nested'));
		symlinkSync(join(outsideDir, 'missing.test.mjs'), join(dir, 'dangling.test.mjs'));

		const { exec, ghCalls } = makeFakeExec({ realRoot: dir });

		// NUL byte in --test-file is rejected without embedding raw NUL.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: nul byte',
						summary: 'nul in path',
						testName: 'outside',
						testFile: 'subdir/benign.test.mjs\0.txt',
						testCommand: [process.execPath, '--test', 'subdir/benign.test.mjs'],
					},
					{ root: dir, exec }
				),
			(err) =>
				err instanceof DefectFilingError &&
				/invalid --test-file/.test(err.message) &&
				!err.message.includes('\0')
		);

		// Through the link `..` leaves the repository; by name it stays inside. The readings
		// disagree, so the path is refused on every platform.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: symlink dotdot containment bypass',
						summary: 'escape-nested/.. resolves to outsideDir through the link',
						testName: 'outside',
						testFile: 'subdir/escape-nested/../benign.test.mjs',
						testCommand: [process.execPath, '--test', 'subdir/escape-nested/../benign.test.mjs'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must be inside the repository/.test(err.message)
		);
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: symlink dotdot command bypass',
						summary: 'command passes escape-nested/../benign.test.mjs pointing outside repo',
						testName: 'outside',
						testFile: 'subdir/benign.test.mjs',
						testCommand: [process.execPath, '--test', 'subdir/escape-nested/../benign.test.mjs'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /has a `\.\.` segment/.test(err.message)
		);

		// Windows separators: through the link the path leaves the repository, by name it
		// does not; the two readings disagree, so it is refused.
		if (process.platform === 'win32') {
			assert.throws(
				() =>
					fileDefect(
						{
							title: 'bug: backslash dotdot containment bypass',
							summary: 'escape-nested\\.. resolves to outsideDir',
							testName: 'outside',
							testFile: 'subdir\\escape-nested\\..\\benign.test.mjs',
							testCommand: [
								process.execPath,
								'--test',
								'subdir\\escape-nested\\..\\benign.test.mjs',
							],
						},
						{ root: dir, exec }
					),
				(err) =>
					err instanceof DefectFilingError && /must be inside the repository/.test(err.message)
			);
		}

		if (process.platform === 'win32') {
			assert.throws(
				() =>
					fileDefect(
						{
							title: 'bug: backslash dotdot command bypass',
							summary: 'the command names escape-nested\\.. while --test-file is inside',
							testName: 'outside',
							testFile: 'subdir/benign.test.mjs',
							testCommand: [
								process.execPath,
								'--test',
								'subdir\\escape-nested\\..\\benign.test.mjs',
							],
						},
						{ root: dir, exec }
					),
				// Since #4243 the `..` segment is refused before the reference is read.
				(err) => err instanceof DefectFilingError && /has a `\.\.` segment/.test(err.message)
			);
			// An extended-length `\\?\` path to the inside test file still names it.
			assert.equal(
				commandReferencesTestFile(
					[
						process.execPath,
						'--test',
						`\\\\?\\${join(realpathSync(dir), 'subdir', 'benign.test.mjs')}`,
					],
					{
						root: dir,
						realRoot: realpathSync(dir),
						realTestFile: realpathSync(join(dir, 'subdir', 'benign.test.mjs')),
						relPosix: 'subdir/benign.test.mjs',
					}
				),
				true
			);
		}

		// The reverse: a junction (a directory link that needs no privilege on Windows) deeper
		// inside the repository, with `..` climbing past it by name. Through the link the path
		// stays inside; read by name, as node does, it leaves. Refused on every platform.
		// Through the link the path reaches a/<beside>/x.test.mjs, which passes; by name it
		// reaches <beside>/x.test.mjs next to the repository, which fails.
		const deep = join(dir, 'a', 'b', 'c');
		mkdirSync(deep, { recursive: true });
		const beside = `${basename(dir)}-outside`;
		mkdirSync(join(dir, 'a', beside), { recursive: true });
		writeFileSync(
			join(dir, 'a', beside, 'x.test.mjs'),
			"import { test } from 'node:test';\ntest('outside', () => {});\n",
			'utf8'
		);
		const besideRepo = join(dirname(dir), beside);
		mkdirSync(besideRepo, { recursive: true });
		t.after(() => rmSync(besideRepo, { recursive: true, force: true }));
		writeFileSync(
			join(besideRepo, 'x.test.mjs'),
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('outside', () => assert.equal(1, 2));\n",
			'utf8'
		);
		symlinkSync(deep, join(dir, 'link'), 'junction');
		for (const [testFile, pattern] of [
			[`link/../../${beside}/x.test.mjs`, /must be inside the repository and name one file/],
			[`a/${beside}/x.test.mjs`, /has a `\.\.` segment/],
		]) {
			assert.throws(
				() =>
					fileDefect(
						{
							title: 'bug: junction dotdot by-name escape',
							summary: 'link/../.. leaves the repository by name',
							testName: 'outside',
							testFile,
							testCommand: [process.execPath, '--test', `link/../../${beside}/x.test.mjs`],
						},
						{ root: dir, exec }
					),
				(err) => err instanceof DefectFilingError && pattern.test(err.message)
			);
		}

		// A dir flag naming the junction: `..` from it climbs past the link by name.
		writeFileSync(join(dir, 'a', 'x.test.mjs'), 'export {};\n', 'utf8');
		assert.equal(
			commandReferencesTestFile(
				['pnpm', '-C', 'link', 'exec', 'vitest', 'run', '../../x.test.mjs'],
				{
					root: dir,
					realRoot: realpathSync.native(dir),
					realTestFile: realpathSync.native(join(dir, 'a', 'x.test.mjs')),
					relPosix: 'a/x.test.mjs',
				}
			),
			false
		);

		// Absolute path outside repo root.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: outside abs',
						summary: 'attempts to attach external file',
						testName: 'outside',
						testFile: outsideFile,
						testCommand: [process.execPath, '--test', outsideFile],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must be inside the repository/.test(err.message)
		);

		// Relative traversal escaping repo root.
		const relTraversal = join('..', basename(outsideDir), 'secret.test.mjs');
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: outside traversal',
						summary: 'attempts .. traversal',
						testName: 'outside',
						testFile: relTraversal,
						testCommand: [process.execPath, '--test', relTraversal],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must be inside the repository/.test(err.message)
		);

		// Live file symlink escaping repo root.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: escape file symlink',
						summary: 'symlink points outside root',
						testName: 'outside',
						testFile: 'escape-file.test.mjs',
						testCommand: [process.execPath, '--test', 'escape-file.test.mjs'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must be inside the repository/.test(err.message)
		);

		// Live directory symlink escaping repo root (existing target).
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: escape dir symlink',
						summary: 'dir symlink points outside root',
						testName: 'outside',
						testFile: 'escape-dir/secret.test.mjs',
						testCommand: [process.execPath, '--test', 'escape-dir/secret.test.mjs'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must be inside the repository/.test(err.message)
		);

		// Directory symlink escaping repo root (nonexistent target).
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: escape dir missing',
						summary: 'dir symlink points outside root to nonexistent file',
						testName: 'outside',
						testFile: 'escape-dir/nope.test.mjs',
						testCommand: [process.execPath, '--test', 'escape-dir/nope.test.mjs'],
					},
					{ root: dir, exec }
				),
			(err) =>
				err instanceof DefectFilingError && /escapes the repository via symlink/.test(err.message)
		);

		// Dangling symlink inside repo.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: dangling symlink',
						summary: 'dangling symlink inside repo',
						testName: 'outside',
						testFile: 'dangling.test.mjs',
						testCommand: [process.execPath, '--test', 'dangling.test.mjs'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /dangling symlink/.test(err.message)
		);

		// Directory passed as --test-file.
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: directory test file',
						summary: 'directory instead of file',
						testName: 'outside',
						testFile: 'subdir',
						testCommand: [process.execPath, '--test', 'subdir'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /regular file/.test(err.message)
		);

		assert.equal(ghCalls.length, 0);
	});

	it('accepts a real failing test whose assertion or error quotes ENOENT or Could not find', (t) => {
		const dir = makeTempDir(t);
		const enoentTest = join(dir, 'enoent.test.mjs');
		writeFileSync(
			enoentTest,
			[
				"import { test } from 'node:test';",
				"import assert from 'node:assert/strict';",
				"test('handles missing config cleanly', () => {",
				"  assert.equal(\"ENOENT: no such file or directory, open '/tmp/x' (Could not find config)\", 'CONFIG_MISSING');",
				'});',
				'',
			].join('\n'),
			'utf8'
		);
		const { exec, ghCalls } = makeFakeExec({ realRoot: dir });

		const result = fileDefect(
			{
				title: 'bug: missing config surfaces raw ENOENT',
				summary: 'Loader returns raw ENOENT instead of CONFIG_MISSING.',
				testName: 'handles missing config cleanly',
				testFile: 'enoent.test.mjs',
				expectOutput: 'ENOENT',
				testCommand: [process.execPath, '--test', 'enoent.test.mjs'],
			},
			{ root: dir, exec }
		);
		assert.equal(result.filed, true);
		assert.equal(ghCalls.length, 1);
		assert.match(result.body, /ENOENT: no such file or directory/);
		assert.match(result.body, /- \*\*File:\*\* `enoent\.test\.mjs`/);

		// A real pytest --tb=native failure whose traceback ends in ModuleNotFoundError is also accepted.
		const pytestNativeExec = (command, args, opts) => {
			if (command === 'fake-pytest-tb-native') {
				return {
					status: 1,
					signal: null,
					stdout:
						"FAILED enoent.test.mjs::test_plugin_load\nTraceback (most recent call last):\nModuleNotFoundError: No module named 'missing_plugin'\n",
					stderr: '',
					error: null,
				};
			}
			return exec(command, args, opts);
		};
		const pyResult = fileDefect(
			{
				title: 'bug: plugin load raises ModuleNotFoundError',
				summary: 'Expected structured error result instead of uncaught ModuleNotFoundError.',
				testName: 'test_plugin_load',
				testFile: 'enoent.test.mjs',
				dryRun: true,
				testCommand: ['fake-pytest-tb-native', 'enoent.test.mjs::test_plugin_load'],
			},
			{ root: dir, exec: pytestNativeExec }
		);
		assert.equal(pyResult.dryRun, true);
		assert.equal(pyResult.testExitCode, 1);
	});

	it('refuses when failing output misses --expect-output or labels fail triage rules (including via symlinked root)', (t) => {
		const dir = makeTriagedTempRepo(t);
		const linkParent = makeTempDir(t, 'afd-defect-link-');
		const symlinkedRoot = join(linkParent, 'repo-link');
		symlinkSync(dir, symlinkedRoot);
		const failingTest = join(symlinkedRoot, 'repro.test.mjs');
		writeFileSync(
			failingTest,
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('repro', () => assert.equal('actual', 'expected'));\n",
			'utf8'
		);
		const { exec, ghCalls } = makeFakeExec({ realRoot: symlinkedRoot });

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
					{ root: symlinkedRoot, exec }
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
					{ root: symlinkedRoot, exec }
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
					{ root: symlinkedRoot, exec }
				),
			(err) => err instanceof DefectFilingError && /issue-labels\.mjs/.test(err.message)
		);

		assert.equal(ghCalls.length, 0);
	});

	it('files an issue with pasted failing test and triaged labels when the test fails', (t) => {
		const dir = makeTriagedTempRepo(t);
		const failingTest = join(dir, 'repro.test.mjs');
		writeFileSync(
			failingTest,
			"import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('repro empty input', () => assert.equal('bad', 'good'));\n",
			'utf8'
		);
		const { exec, ghCalls } = makeFakeExec({ realRoot: dir });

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
			{ root: dir, exec }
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
			{ root: dir, exec }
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
		assert.match(body, /- \*\*File:\*\* `repro\.test\.mjs`/);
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

		// Containment refusals also apply in --test-branch mode (outside abs, .. traversal, escaping/dangling symlinks).
		const outsideDir = makeTempDir(t, 'afd-defect-branch-outside-');
		const outsideFile = join(outsideDir, 'outside.test.mjs');
		writeFileSync(outsideFile, committedSource, 'utf8');
		symlinkSync(outsideFile, join(dir, 'tests/escape.test.mjs'));
		symlinkSync(join(outsideDir, 'missing.test.mjs'), join(dir, 'tests/dangling.test.mjs'));

		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: branch outside abs',
						summary: 'outside abs with --test-branch',
						testName: 'fails on main',
						testBranch: 'repro/defect-1',
						testFile: outsideFile,
						testCommand: [process.execPath, '--test', outsideFile],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must be inside the repository/.test(err.message)
		);
		const relTraversal = join('..', basename(outsideDir), 'outside.test.mjs');
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: branch traversal',
						summary: '.. traversal with --test-branch',
						testName: 'fails on main',
						testBranch: 'repro/defect-1',
						testFile: relTraversal,
						testCommand: [process.execPath, '--test', relTraversal],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must be inside the repository/.test(err.message)
		);
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: branch escape symlink',
						summary: 'escaping symlink with --test-branch',
						testName: 'fails on main',
						testBranch: 'repro/defect-1',
						testFile: 'tests/escape.test.mjs',
						testCommand: [process.execPath, '--test', 'tests/escape.test.mjs'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /must be inside the repository/.test(err.message)
		);
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: branch dangling symlink',
						summary: 'dangling symlink with --test-branch',
						testName: 'fails on main',
						testBranch: 'repro/defect-1',
						testFile: 'tests/dangling.test.mjs',
						testCommand: [process.execPath, '--test', 'tests/dangling.test.mjs'],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /dangling symlink/.test(err.message)
		);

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
