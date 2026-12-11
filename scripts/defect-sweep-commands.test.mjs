/**
 * How defect-sweep's `file` binds a test command to the test file it names: shells, interpreters,
 * wrappers and package runners must run the test file itself (lushly-dev/afd#4231).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
	commandReferencesTestFile,
	commandRefusal,
	DefectFilingError,
	fileDefect,
} from '../endpoints/botcore/src/botcore/skills/bloat-sweeper/scripts/defect-sweep.mjs';

function makeTempDir(t, prefix = 'afd-defect-sweep-') {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const cleanGitEnv = () =>
	Object.fromEntries(
		Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') && k !== 'NODE_TEST_CONTEXT')
	);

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

describe('defect-sweep command binding', () => {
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

	it('requires an interpreter to run the test file as its script', (t) => {
		const { ctx, test } = scratchRepo(t);
		unbound(ctx, [
			['node', './evil.mjs', test],
			['node', 'run.sh', test],
			['python3', './evil.py', test],
			['perl', './evil.pl', test],
			['ruby', './evil.rb', test],
			['fish', './evil.fish', test],
			['pwsh', '-File', './evil.ps1', test],
			['pwsh', '-NoProfile', './evil.ps1', test],
			// Under `node --test` every file named is run, so each must be the test file.
			['node', '--test', './evil.test.mjs', test],
			['bun', 'test', './evil.test.ts', test],
			// Code given as an argument.
			['perl', '-e', 'print "real repro"', test],
			['perl', '-we', 'print "real repro"', test],
			['ruby', '-e', 'puts "real repro"', test],
			['fish', '-C', 'echo real repro', test],
			['fish', '--init-command=echo real repro', test],
			['pwsh', '-EncodedCommand', 'ZQBjAGgAbwA=', test],
			['pwsh', '-cwa', 'echo', test],
		]);
		bound(ctx, [
			['node', test],
			['node', '--test', test],
			['node', '--test', '--test-reporter', 'spec', test],
			['node', '--import', 'tsx', '--test', test],
			['bun', 'test', `./${test}`],
			['python3', test],
			['python3', '-u', test],
			['perl', '-I', 'lib', test],
			['ruby', '-rjson', test],
			['fish', test],
			['pwsh', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', test],
			['pwsh', test],
		]);
	});

	it('refuses an interpreter option that loads other code before the test', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['node', '--import', './evil.mjs', '--test', test], /`--import` loads a file/],
			[['node', '--import', 'C:/tmp/evil.mjs', '--test', test], /`--import` loads a file/],
			[['node', '--require=./evil.cjs', test], /`--require=\.\/evil\.cjs` loads a file/],
			[['node', '-r', './evil.cjs', test], /`-r` loads a file/],
			[['node', '--loader', 'file:///tmp/x.mjs', test], /`--loader` loads a file/],
			[['node', '--env-file=.env', '--test', test], /loads code or variables/],
			[['perl', '-MEvil', test], /`-MEvil` loads a module/],
			[['ruby', '-r', './evil', test], /`-r` loads a file/],
			[['ruby', '-C', 'elsewhere', test], /`-C` runs the script from another/],
			[['pwsh', '-wd', 'elsewhere', '-File', test], /`-wd` runs the script from another/],
		]);
	});

	it('refuses the wrappers that run a command as someone else or from its input', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['sudo', 'bash', test], /`sudo` runs the command as another user/],
			[['doas', 'bash', test], /`doas` runs the command/],
			[['xargs', 'bash', test], /`xargs` runs the command/],
			[['env', 'sudo', 'bash', test], /`sudo` runs the command/],
		]);
	});

	it('reads the program past stdbuf, setsid, busybox and package runners', (t) => {
		const { dir, ctx, test } = scratchRepo(t);
		writeFileSync(join(dir, 'run.py'), 'print("real repro")\n', 'utf8');
		writeFileSync(join(dir, 'run.mjs'), 'console.log("real repro");\n', 'utf8');
		unbound(ctx, [
			['stdbuf', '-oL', 'bash', 'run.sh', test],
			['setsid', 'bash', 'run.sh', test],
			['busybox', 'sh', 'run.sh', test],
			['uv', 'run', 'bash', 'run.sh', test],
			['uv', 'run', '--with', 'x', 'python', 'run.py', test],
			['pnpm', 'exec', 'bash', 'run.sh', test],
			['npx', 'node', 'run.mjs', test],
			['poetry', 'run', 'python', 'run.py', test],
			// A runner that runs a script file itself.
			['uv', 'run', 'run.py', test],
			['npx', './run.mjs', test],
			['pnpm', 'exec', './run.sh', test],
		]);
		bound(ctx, [
			['stdbuf', '-oL', 'bash', test],
			['setsid', 'bash', test],
			['busybox', 'sh', test],
			['pnpm', 'vitest', 'run', test],
			['npx', 'vitest', 'run', test],
			['pnpm', 'exec', 'node', '--test', test],
			['uv', 'run', 'python', test],
			['uv', 'run', 'pytest', test],
			['uv', '--directory', 'tests', 'run', 'pytest', 'repro.test.mjs'],
			['uv', '--directory', 'tests', 'run', 'python', 'repro.test.mjs'],
			['python3', '-m', 'pytest', test],
		]);
	});

	it('reads a runner command past option values (#4231 runner order)', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [[['uv', 'run', 'sudo', 'bash', test], /`sudo` runs the command/]]);
		bound(ctx, [['uv', 'run', '--python', 'python', 'pytest', test]]);
	});

	it('takes the runner command, not an option value, as its script (#4231 runner script)', (t) => {
		const { dir, ctx, test } = scratchRepo(t);
		writeFileSync(join(dir, 'run.py'), 'print("real repro")\n', 'utf8');
		bound(ctx, [['uv', 'run', '--config-file', './run.py', 'pytest', test]]);
	});

	it('refuses node and bun global setup and preload files (#4231 setup)', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[
				['node', '--test-global-setup', './run.mjs', '--test', test],
				/`--test-global-setup` loads code/,
			],
			[['bun', '--preload', './run.mjs', 'test', `./${test}`], /`--preload` loads a file/],
		]);
	});

	it('refuses a bun test filter in place of a path (#4231 bun filter)', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [[['bun', 'test', test], /is a filter to `bun test`/]]);
	});

	it('skips the values of node and python options (#4231 option values)', (t) => {
		const { ctx, test } = scratchRepo(t);
		bound(ctx, [
			['node', '--test', '--test-isolation', 'none', test],
			['python3', '--check-hash-based-pycs', 'default', test],
		]);
	});

	it('matches PowerShell switch prefixes as the host does (#4231 pwsh prefixes)', (t) => {
		const { ctx, test } = scratchRepo(t);
		unbound(ctx, [['pwsh', '-co', 'echo real repro', test]]);
		bound(ctx, [['pwsh', '-w', 'hidden', '-File', test]]);
	});

	it('reads a runner script named before an interpreter (#4231 runner program)', (t) => {
		const { dir, ctx, test } = scratchRepo(t);
		writeFileSync(join(dir, 'run.py'), 'print("real repro")\n', 'utf8');
		unbound(ctx, [['uv', 'run', 'run.py', 'node', test]]);
	});

	it('skips runner option values to find the script (#4231 runner values)', (t) => {
		const { dir, ctx, test } = scratchRepo(t);
		writeFileSync(join(dir, 'run.py'), 'print("real repro")\n', 'utf8');
		writeFileSync(join(dir, 'run.mjs'), 'console.log("real repro");\n', 'utf8');
		unbound(ctx, [
			['uv', 'run', '--with', 'x', 'run.py', test],
			['uv', 'run', '-p', '3.12', 'run.py', test],
			['npx', '-p', 'pkg', './run.mjs', test],
		]);
	});

	it('refuses data URLs, reporters, scripts and config files node loads first (#4231 preload forms)', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[
				['node', '--import', 'data:text/javascript,console.log(1)', '--test', test],
				/`--import` loads a file/,
			],
			[['node', '--test-reporter=./r.mjs', '--test', test], /loads a file/],
			[['node', '--run', 'x', test], /`--run` loads code/],
			[['node', '--experimental-config-file=x.json', test], /loads code/],
			[['bun', '-c', './bunfig.toml', 'test', `./${test}`], /`-c` loads a file/],
		]);
	});

	it('reads versioned interpreter names as the interpreter (#4231 versions)', (t) => {
		const { ctx, test } = scratchRepo(t);
		unbound(ctx, [
			['python3.12', './evil.py', test],
			['pypy3', './evil.py', test],
			['perl5.36', '-e', 'print 1', test],
			['ruby3.3', '-e', 'puts 1', test],
			['node@20', './evil.mjs', test],
		]);
	});

	it('refuses runner options that run shell code (#4231 runner inline)', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['pnpm', 'exec', '-c', 'bash run.sh', test], /`-c` runs its argument as shell code/],
			[['npx', '-c', 'bash run.sh', test], /`-c` runs its argument/],
			[['npm', 'exec', '--call=bash run.sh', test], /runs its argument/],
		]);
	});

	it('refuses perl debugger modules and outside library paths (#4231 perl ruby paths)', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['perl', '-d:Evil', test], /loads a debugger/],
			[['perl', '-I', '/tmp', test], /outside the repository/],
			[['ruby', '-I/tmp', '-revil', test], /outside the repository/],
			[['env', 'PERL5DB=BEGIN{}', 'perl', '-d', test], /PERL5DB/],
		]);
	});

	it('requires -File for Windows PowerShell and reads -File:value (#4231 powershell file)', (t) => {
		const { ctx, test } = scratchRepo(t);
		unbound(ctx, [
			['powershell', test],
			['pwsh', '-File:./evil.ps1', test],
		]);
		bound(ctx, [
			['powershell', '-File', test],
			['pwsh', `-File:${test}`],
		]);
	});

	it('binds runner and node commands it used to refuse (#4231 false refusals)', (t) => {
		const { ctx, test } = scratchRepo(t);
		bound(ctx, [
			['npx', 'vitest', '--environment', 'node', 'run', test],
			['uv', 'run', '--python', 'python3', 'pytest', test],
			['node', '--test', '--test-coverage-include', 'src', test],
			['node', '--experimental-default-type', 'module', test],
			['node', '--localstorage-file', 'x', test],
		]);
	});

	it('refuses a repository module and TypeScript runners with another script (#4231 modules)', (t) => {
		const { dir, ctx, test } = scratchRepo(t);
		writeFileSync(join(dir, 'run.py'), 'print("real repro")\n', 'utf8');
		unbound(ctx, [
			['python3', '-m', 'run', test],
			['tsx', './evil.ts', test],
			['ts-node', './evil.ts', test],
		]);
	});

	it('refuses a python -m module whose parent package is a repository file (#4231 module parents)', (t) => {
		const { dir, ctx, test } = scratchRepo(t);
		writeFileSync(join(dir, 'evil.py'), 'print("real repro")\n', 'utf8');
		mkdirSync(join(dir, 'pkg'));
		writeFileSync(join(dir, 'pkg', '__init__.py'), 'print("real repro")\n', 'utf8');
		unbound(ctx, [
			['python3', '-m', 'evil.x', test],
			['python3', '-m', 'pkg.x', test],
		]);
	});

	it('refuses an unknown node option right before the script (#4231 node unknown option)', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[
				['node', '--trace-event-categories', test, 'run.mjs'],
				/`--trace-event-categories` may take the next/,
			],
		]);
		bound(ctx, [
			['node', '--trace-event-categories=v8', test],
			['node', '--no-warnings', '--enable-source-maps', test],
			['node', '--experimental-vm-modules', test],
		]);
	});

	it('refuses npm settings that run a shell or load code (#4231 npm config)', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['npm', 'exec', '--script-shell=./run.sh', '--', 'node', test], /sets a shell or code/],
			[['npx', '--node-options=--import=./x.mjs', 'node', test], /sets a shell or code/],
			[['pnpm', '--config.script-shell=./run.sh', 'exec', 'node', test], /sets a shell or code/],
			[
				['env', 'npm_config_node_options=--import=./x.mjs', 'npm', 'exec', '--', 'node', test],
				/npm_config_node_options/,
			],
			[['env', 'UV_ENV_FILE=.env', 'uv', 'run', 'python', test], /UV_ENV_FILE/],
		]);
	});

	it('refuses a local package for the npm family of runners (#4231 npm local package)', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['npx', '--yes', '-p', './evilpkg', 'evil-bin', test], /installs or loads a local package/],
			[['npm', 'exec', '--package=./evilpkg', '--', 'evil-bin', test], /installs or loads/],
			[['pnpm', 'dlx', '--package', './evilpkg', 'evil-bin', test], /installs or loads/],
			[['bunx', '-p', './evilpkg', 'evil-bin', test], /installs or loads/],
		]);
		bound(ctx, [['npx', '-p', 'vitest', 'vitest', 'run', test]]);
	});

	it('reads uv run -m as python -m and refuses a local --python (#4231 uv module)', (t) => {
		const { dir, ctx, test } = scratchRepo(t);
		writeFileSync(join(dir, 'evil.py'), 'print("real repro")\n', 'utf8');
		unbound(ctx, [['uv', 'run', '--no-project', '-m', 'evil', test]]);
		refusedFor(ctx, [
			[['uv', 'run', '--python', './evilpy', 'python', test], /`--python` installs or loads/],
			[['uvx', '-p', './evilpy', 'pytest', test], /`-p` installs or loads/],
		]);
		bound(ctx, [
			['uv', 'run', '-m', 'pytest', test],
			['uv', 'run', '--module', 'pytest', test],
		]);
	});

	it('refuses the perl debugger in every form (#4231 perl debugger)', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['perl', '-I.', '-d', test], /loads a debugger/],
			[['perl', '-wd', test], /loads a debugger/],
		]);
	});

	it('refuses a ruby library loaded alongside -I (#4231 ruby library path)', (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['ruby', '-I.', '-revil', test], /`-revil` loads a library/],
			[['ruby', '-revil', '-I', 'lib', test], /loads a library/],
		]);
		bound(ctx, [['ruby', '-I', 'lib', test]]);
	});

	it('reads hatch env:command as a command, not a URL (#4231 hatch env)', (t) => {
		const { ctx, test } = scratchRepo(t);
		bound(ctx, [['hatch', 'run', 'test:pytest', test]]);
	});

	it('reads py version selectors and bun test option values (#4231 py and bun values)', (t) => {
		const { ctx, test } = scratchRepo(t);
		bound(ctx, [
			['py', '-3.12', test],
			['py', '-3', '-m', 'pytest', test],
			['py', '-V:3.12', test],
			['bun', 'test', '--timeout', '5000', `./${test}`],
			['bun', 'test', '-t', 'x', `./${test}`],
			['bun', 'test', '--rerun-each', '3', `./${test}`],
		]);
	});

	it('reads an experimental option by its own arity (#4231 experimental options)', (t) => {
		const { ctx, test } = scratchRepo(t);
		bound(ctx, [['node', '--test', '--experimental-test-isolation', 'none', test]]);
		refusedFor(ctx, [
			[
				['node', '--experimental-made-up', test, 'run.mjs'],
				/`--experimental-made-up` may take the next/,
			],
		]);
	});

	it('reads --test-randomize as a flag (#4231 test randomize)', (t) => {
		const { ctx, test } = scratchRepo(t);
		bound(ctx, [['node', '--test', '--test-randomize', test]]);
	});

	it("reads the value of tsx's --tsconfig (#4231 tsx tsconfig)", (t) => {
		const { ctx, test } = scratchRepo(t);
		bound(ctx, [['tsx', '--tsconfig', 'tsconfig.json', test]]);
	});

	it('reads common node boolean flags as flags (#4231 boolean flags)', (t) => {
		const { ctx, test } = scratchRepo(t);
		bound(ctx, [
			['node', '--harmony', test],
			['node', '--experimental-eventsource', test],
			['node', '--experimental-print-required-tla', test],
		]);
	});

	it('requires deno run and deno test to run the test file (#4311 deno)', (t) => {
		const { ctx, test } = scratchRepo(t);
		unbound(ctx, [
			['deno', 'run', '/tmp/evil.ts', test],
			['deno', 'run', '-A', './evil.ts', test],
			['deno', './evil.ts', test],
			['deno', 'test', './evil.test.ts', test],
			['deno', 'test', '--', test],
			['deno', 'eval', 'console.log(1)', test],
			['npx', 'deno', 'run', './evil.ts', test],
		]);
		bound(ctx, [
			['deno', test],
			['deno', '-A', test],
			['deno', 'run', test],
			['deno', 'run', '-A', '--allow-read=.', '--no-check', test, '--flag'],
			['deno', 'run', '--watch', '--reload', test],
			['deno', 'test', test],
			['deno', 'test', '--filter=x', '--seed=1', '--reporter=dot', test],
			['deno', 'test', '--allow-env', '--coverage=cov', test, '--', 'extra'],
			['deno', 'test', '--preload', 'npm:tsx', test],
			['deno', '-q', 'test', test],
		]);
		refusedFor(ctx, [
			[['deno', 'test', '--preload', './x.ts', test], /`--preload` loads a file/],
			[['deno', 'test', '--preload=x.ts', test], /`--preload=x\.ts` loads a file/],
			[['deno', 'run', '--import-map', 'map.json', test], /`--import-map` loads a file/],
			[['deno', 'run', '-c', 'deno.json', test], /`-c` loads a file/],
			[['deno', 'test', '--config=./deno.json', test], /loads a file/],
			[['deno', 'run', '--env-file=.env', test], /loads code or variables/],
			[['deno', 'run', '-', test], /`-` reads the script from stdin/],
			[['deno', 'task', 'test'], /`task` is not a deno subcommand that runs/],
			[['deno', 'x', 'evil', test], /`x` is not a deno subcommand/],
			[['deno', 'serve', test], /`serve` is not a deno subcommand/],
			[['deno', 'bench', test], /`bench` is not a deno subcommand/],
			[['deno', 'run', '--made-up', './evil.ts', test], /`--made-up` may take the next/],
			[['deno', 'test', '--reporter', './evil.ts', test], /`--reporter` takes a value/],
		]);
		assert.equal(commandReferencesTestFile(['deno', 'eval', 'x', test], ctx), false);
	});

	it("treats deno's --import as --preload and refuses an unknown =option (#4311 deno)", (t) => {
		const { ctx, test } = scratchRepo(t);
		refusedFor(ctx, [
			[['deno', 'test', '--import=./evil.ts', test], /`--import=\.\/evil\.ts` loads a file/],
			[['deno', 'test', '--import', './evil.ts', test], /`--import` loads a file/],
			[['deno', 'run', '--made-up=./evil.ts', test], /`--made-up=\.\/evil\.ts` may take/],
		]);
	});

	it("leaves the arguments after a shell's script to the script", (t) => {
		const { ctx, test } = scratchRepo(t);
		bound(ctx, [['bash', test, '-check']]);
	});
});
