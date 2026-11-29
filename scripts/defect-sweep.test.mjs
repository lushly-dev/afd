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
		// default reporter and TAP reporter (which Node 22 uses when stdout/stderr are piped).
		const brokenImportTest = join(dir, 'broken-import.test.mjs');
		writeFileSync(
			brokenImportTest,
			"import './missing-dep-xyz.mjs';\nimport { test } from 'node:test';\ntest('broken-import.test.mjs', () => {});\n",
			'utf8'
		);
		for (const testCommand of [
			[process.execPath, '--test', brokenImportTest],
			[process.execPath, '--test', '--test-reporter=tap', brokenImportTest],
		]) {
			assert.throws(
				() =>
					fileDefect(
						{
							title: 'bug: broken import',
							summary: 'fails before tests run',
							testName: 'broken-import.test.mjs',
							testFile: 'broken-import.test.mjs',
							testCommand,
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
			(err) => err instanceof DefectFilingError && /must reference --test-file/.test(err.message)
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
				(err) => err instanceof DefectFilingError && /must reference --test-file/.test(err.message)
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
			[`a/${beside}/x.test.mjs`, /must reference --test-file/],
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

		// A real failing test under TAP that catches/logs an optional missing import
		// (`# Error [ERR_MODULE_NOT_FOUND]`) and then fails an assertion (`code: 'ERR_ASSERTION'`)
		// must be accepted and filed cleanly on every Node version.
		const caughtImportTest = join(dir, 'caught-import.test.mjs');
		writeFileSync(
			caughtImportTest,
			[
				"import { test } from 'node:test';",
				"import assert from 'node:assert/strict';",
				"test('reports fallback', async () => {",
				'  try {',
				"    await import('./missing-optional-dep-xyz.mjs');",
				'  } catch (err) {',
				'    console.error(err);',
				'  }',
				"  assert.equal('raw', 'fallback');",
				'});',
				'',
			].join('\n'),
			'utf8'
		);
		const tapCaughtResult = fileDefect(
			{
				title: 'bug: optional import fallback returns raw output',
				summary: 'Logs optional ERR_MODULE_NOT_FOUND and fails assertion on fallback value.',
				testName: 'reports fallback',
				testFile: 'caught-import.test.mjs',
				expectOutput: 'ERR_ASSERTION',
				testCommand: [process.execPath, '--test', '--test-reporter=tap', 'caught-import.test.mjs'],
			},
			{ root: dir, exec }
		);
		assert.equal(tapCaughtResult.filed, true);
		assert.equal(ghCalls.length, 2);
		assert.match(tapCaughtResult.body, /# Error \[ERR_MODULE_NOT_FOUND\]/);
		assert.match(tapCaughtResult.body, /code: 'ERR_ASSERTION'/);

		// In a two-file TAP transcript where File A catches/logs ERR_MODULE_NOT_FOUND and fails
		// an assertion while File B exits non-zero (ERR_TEST_FAILURE) without a missing import,
		// File A's diagnostic must not cross-pair with File B's file-level failure.
		const crashExitTest = join(dir, 'crash-exit.test.mjs');
		writeFileSync(crashExitTest, 'process.exit(3);\n', 'utf8');
		const mixedTapResult = fileDefect(
			{
				title: 'bug: optional import fallback fails alongside unrelated crashing test file',
				summary: 'File A logs optional ERR_MODULE_NOT_FOUND and fails assertion; File B exits 3.',
				testName: 'reports fallback',
				testFile: 'caught-import.test.mjs',
				expectOutput: 'ERR_ASSERTION',
				testCommand: [
					process.execPath,
					'--test',
					'--test-reporter=tap',
					'caught-import.test.mjs',
					'crash-exit.test.mjs',
				],
			},
			{ root: dir, exec }
		);
		assert.equal(mixedTapResult.filed, true);
		assert.equal(ghCalls.length, 3);
		assert.match(mixedTapResult.body, /# Error \[ERR_MODULE_NOT_FOUND\]/);
		assert.match(mixedTapResult.body, /exitCode: 3/);
		assert.match(mixedTapResult.body, /code: 'ERR_ASSERTION'/);

		// Delayed-timer carry-over: File A fails ERR_ASSERTION first, then a timer in File A
		// catches/logs ERR_MODULE_NOT_FOUND after File A's YAML terminator (`...`), directly
		// before File B exits 3 (ERR_TEST_FAILURE). File attribution must keep File A accepted.
		const delayedTimerTest = join(dir, 'delayed-timer.test.mjs');
		writeFileSync(
			delayedTimerTest,
			[
				"import { test } from 'node:test';",
				"import assert from 'node:assert/strict';",
				'setTimeout(async () => {',
				'  try {',
				"    await import('./missing-optional-timer-xyz.mjs');",
				'  } catch (err) {',
				'    console.error(err);',
				'  }',
				'}, 20);',
				"test('reports delayed fallback', () => {",
				"  assert.equal('raw', 'fallback');",
				'});',
				'',
			].join('\n'),
			'utf8'
		);
		const delayedTapResult = fileDefect(
			{
				title: 'bug: delayed optional import timer precedes unrelated crashing file',
				summary:
					'File A fails assertion, timer logs ERR_MODULE_NOT_FOUND after YAML end, File B exits 3.',
				testName: 'reports delayed fallback',
				testFile: 'delayed-timer.test.mjs',
				expectOutput: 'ERR_ASSERTION',
				testCommand: [
					process.execPath,
					'--test',
					'--test-reporter=tap',
					'delayed-timer.test.mjs',
					'crash-exit.test.mjs',
				],
			},
			{ root: dir, exec }
		);
		assert.equal(delayedTapResult.filed, true);
		assert.equal(ghCalls.length, 4);
		assert.match(delayedTapResult.body, /# Error \[ERR_MODULE_NOT_FOUND\]/);
		assert.match(delayedTapResult.body, /exitCode: 3/);
		assert.match(delayedTapResult.body, /code: 'ERR_ASSERTION'/);

		// Conversely, when a second file genuinely fails to load with a top-level broken import,
		// its own TAP section pairs # Error [ERR_MODULE_NOT_FOUND] with ERR_TEST_FAILURE and is refused.
		const brokenSecondTest = join(dir, 'broken-second.test.mjs');
		writeFileSync(
			brokenSecondTest,
			"import './missing-top-xyz.mjs';\nimport { test } from 'node:test';\ntest('never runs', () => {});\n",
			'utf8'
		);
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: mixed transcript with real broken import file',
						summary: 'Second file fails at top-level import before tests run.',
						testName: 'reports fallback',
						testFile: 'caught-import.test.mjs',
						testCommand: [
							process.execPath,
							'--test',
							'--test-reporter=tap',
							'caught-import.test.mjs',
							'broken-second.test.mjs',
						],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /missing file\/module/.test(err.message)
		);

		// Transitive broken import (test file -> helper.mjs -> missing.mjs) prints
		// `imported from .../helper.mjs` while the TAP block names the test file; must be refused.
		writeFileSync(join(dir, 'broken-helper.mjs'), "import './missing-nested-xyz.mjs';\n", 'utf8');
		writeFileSync(
			join(dir, 'broken-transitive.test.mjs'),
			"import './broken-helper.mjs';\nimport { test } from 'node:test';\ntest('broken-transitive.test.mjs', () => {});\n",
			'utf8'
		);
		assert.throws(
			() =>
				fileDefect(
					{
						title: 'bug: transitive broken import',
						summary: 'Test file imports helper that fails to resolve a missing module.',
						testName: 'broken-transitive.test.mjs',
						testFile: 'broken-transitive.test.mjs',
						testCommand: [
							process.execPath,
							'--test',
							'--test-reporter=tap',
							'broken-transitive.test.mjs',
						],
					},
					{ root: dir, exec }
				),
			(err) => err instanceof DefectFilingError && /missing file\/module/.test(err.message)
		);
		assert.equal(ghCalls.length, 4);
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
