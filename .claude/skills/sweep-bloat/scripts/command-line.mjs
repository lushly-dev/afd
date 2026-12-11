/**
 * How `defect-sweep.mjs file` reads a test command: the program it starts past wrappers and
 * package runners, the script a shell or interpreter runs, and the options and variables that
 * could run code other than the test file. A binding guardrail, not a sandbox (lushly-dev/afd#4231).
 */
import { basename } from 'node:path';

const INLINE_EVAL_FLAGS = new Map([
	['node', new Set(['-e', '--eval', '-p', '--print'])],
	['nodejs', new Set(['-e', '--eval', '-p', '--print'])],
	['bun', new Set(['-e', '--eval', '-p', '--print'])],
	['deno', new Set(['eval'])],
	['python', new Set(['-c'])],
	['python3', new Set(['-c'])],
	['py', new Set(['-c'])],
	['sh', new Set(['-c'])],
	['bash', new Set(['-c'])],
	['zsh', new Set(['-c'])],
	['dash', new Set(['-c'])],
	['ksh', new Set(['-c'])],
	['pwsh', new Set(['-c', '-command', '--command'])],
	['powershell', new Set(['-c', '-command'])],
	['cmd', new Set(['/c', '/k'])],
]);

export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish']);
const PYTHONS = new Set(['python', 'python3', 'py']);
/**
 * Programs that start the command after them. `value` lists the options that take the next
 * argument (single letters may end a cluster such as `-iu X`); `chdir` the options that run the
 * command elsewhere, and `split` those that make a new command line out of one argument, both
 * refused; `operands` the arguments the wrapper reads before the command (timeout's duration).
 */
const WRAPPERS = new Map([
	['env', { value: ['u', '--unset'], chdir: ['C', '--chdir'], split: ['S', '--split-string'] }],
	['timeout', { value: ['s', 'k', '--signal', '--kill-after'], operands: 1 }],
	['nice', { value: ['n', '--adjustment'] }],
	['nohup', {}],
	['time', { value: ['f', 'o', '--format', '--output'] }],
	['command', {}],
	['wsl', { value: ['d', 'u', '--distribution', '--user', '--shell-type'], chdir: ['--cd'] }],
	['stdbuf', { value: ['i', 'o', 'e', '--input', '--output', '--error'] }],
	['setsid', {}],
	['busybox', {}],
]);
/**
 * Programs that run the command as someone else, or with arguments read from elsewhere: no
 * failing test needs one, so they are refused rather than read.
 */
const REFUSED_WRAPPERS = new Set(['sudo', 'doas', 'su', 'runuser', 'chroot', 'xargs']);
/** npm and pnpm settings that run a shell or load code, given as options; `--config.` takes any key. */
const NPM_CONFIG = [
	'--script-shell',
	'--shell',
	'--node-options',
	'--userconfig',
	'--globalconfig',
	'--config.',
];
/**
 * Package runners, read in order: options (`value` lists those that take the next argument),
 * then `verbs`, then the command they run. `inline` options run their argument as shell code,
 * `refuse` options load variables, and a `loads` option with a local path installs or loads that
 * package before the command: all three are refused.
 */
const RUNNERS = new Map([
	[
		'uv',
		{
			verbs: ['run'],
			value: [
				'-p',
				'--python',
				'--with',
				'--with-editable',
				'--with-requirements',
				'--project',
				'--directory',
				'--package',
				'--extra',
				'--group',
				'--index',
				'--default-index',
				'--index-url',
				'--extra-index-url',
				'-f',
				'--find-links',
				'--config-file',
				'--cache-dir',
				'--python-preference',
				'--color',
				'--env-file',
			],
			loads: ['-p', '--python', '--with', '--with-editable', '--with-requirements'],
			refuse: ['--env-file'],
		},
	],
	[
		'uvx',
		{
			verbs: [],
			value: [
				'--from',
				'-p',
				'--python',
				'--with',
				'--with-editable',
				'--with-requirements',
				'--index',
				'--default-index',
				'--index-url',
				'--extra-index-url',
				'-f',
				'--find-links',
				'--config-file',
				'--cache-dir',
				'--env-file',
			],
			loads: ['--from', '-p', '--python', '--with', '--with-editable', '--with-requirements'],
			refuse: ['--env-file'],
		},
	],
	[
		'pnpm',
		{
			verbs: ['exec', 'dlx'],
			value: ['-C', '--dir', '-F', '--filter', '--reporter', '--loglevel', '--package'],
			inline: ['-c', '--shell-mode'],
			loads: ['--package'],
			config: NPM_CONFIG,
		},
	],
	[
		'pnpx',
		{
			verbs: [],
			value: ['--package'],
			inline: ['-c', '--shell-mode'],
			loads: ['--package'],
			config: NPM_CONFIG,
		},
	],
	[
		'npx',
		{
			verbs: [],
			value: ['-p', '--package', '-w', '--workspace', '--prefix'],
			inline: ['-c', '--call'],
			loads: ['-p', '--package'],
			config: NPM_CONFIG,
		},
	],
	[
		'npm',
		{
			verbs: ['exec', 'x'],
			value: ['-p', '--package', '-w', '--workspace', '--prefix'],
			inline: ['-c', '--call'],
			loads: ['-p', '--package'],
			config: NPM_CONFIG,
		},
	],
	['yarn', { verbs: ['exec', 'run'], value: ['--cwd'] }],
	['bunx', { verbs: [], value: ['-p', '--package'], loads: ['-p', '--package'] }],
	['poetry', { verbs: ['run'], value: ['-C', '--directory', '-P', '--project'] }],
	['pipenv', { verbs: ['run'], value: [] }],
	['pdm', { verbs: ['run'], value: ['-p', '--project'] }],
	['hatch', { verbs: ['run'], value: ['-e', '--env'] }],
]);
const NODES = new Set(['node', 'nodejs', 'bun', 'tsx', 'ts-node']);
/** Interpreters whose script argument must be the test file. */
export const SCRIPT_INTERPRETERS = new Set([
	...NODES,
	...PYTHONS,
	'perl',
	'ruby',
	'pwsh',
	'powershell',
	'deno',
]);
const INTERPRETERS = new Set([...SHELLS, ...SCRIPT_INTERPRETERS]);
/** A script file a runner can run by itself. */
export const SCRIPT_FILE = /\.(?:[cm]?[jt]s|py|sh|bash|ps1|rb|pl)$/i;
/** node and bun options that take the next argument when not written `--name=value`. */
const NODE_VALUE = new Set([
	'-r',
	'--require',
	'--import',
	'--loader',
	'--experimental-loader',
	'--preload',
	'--config',
	'-C',
	'--conditions',
	'--input-type',
	'--experimental-default-type',
	'--test-reporter',
	'--test-reporter-destination',
	'--test-name-pattern',
	'--test-skip-pattern',
	'--test-concurrency',
	'--test-timeout',
	'--test-shard',
	'--test-isolation',
	'--experimental-test-isolation',
	'--test-random-seed',
	// tsx
	'--tsconfig',
	'--test-coverage-include',
	'--test-coverage-exclude',
	'--test-coverage-branches',
	'--test-coverage-functions',
	'--test-coverage-lines',
	'--test-global-setup',
	'--inspect-port',
	'--title',
	'--redirect-warnings',
	'--watch-path',
	'--disable-warning',
	'--localstorage-file',
	'--diagnostic-dir',
	'--report-dir',
	'--report-directory',
	'--report-filename',
	'--cpu-prof-dir',
	'--heap-prof-dir',
	'--unhandled-rejections',
	'--dns-result-order',
	'--run',
	'--env-file',
	'--env-file-if-exists',
	'--experimental-config-file',
	'--snapshot-blob',
	'--openssl-config',
	// bun test
	'-t',
	'--timeout',
	'--rerun-each',
	'--coverage-reporter',
	'--coverage-dir',
	'--reporter',
	'--reporter-outfile',
]);
/**
 * node and bun options known to take no value. Any other option written without `=` right before
 * the script might take the script as its value, leaving the next argument to run instead.
 */
const NODE_FLAGS = new Set([
	// Inline code, which INLINE_EVAL_FLAGS refuses.
	'-e',
	'--eval',
	'-p',
	'--print',
	'-c',
	'--check',
	'-i',
	'--interactive',
	'--test',
	'--test-only',
	'--test-force-exit',
	'--test-update-snapshots',
	'--watch',
	'--watch-preserve-output',
	'--enable-source-maps',
	'--expose-gc',
	'--inspect',
	'--inspect-brk',
	'--inspect-wait',
	'--trace-warnings',
	'--trace-uncaught',
	'--trace-deprecation',
	'--trace-exit',
	'--trace-sigint',
	'--throw-deprecation',
	'--pending-deprecation',
	'--preserve-symlinks',
	'--preserve-symlinks-main',
	'--abort-on-uncaught-exception',
	'--frozen-intrinsics',
	'--permission',
	'--bun',
	'--hot',
	'--smol',
	'--silent',
	'--only',
	'--todo',
	'--coverage',
	'--update-snapshots',
	'-u',
	'--bail',
	'--test-randomize',
	'--harmony',
	'--experimental-eventsource',
	'--experimental-permission',
	'--experimental-print-required-tla',
	'--experimental-vm-modules',
	'--experimental-test-coverage',
	'--experimental-test-module-mocks',
	'--experimental-test-snapshots',
	'--experimental-strip-types',
	'--experimental-transform-types',
	'--experimental-require-module',
	'--experimental-detect-module',
	'--experimental-wasm-modules',
	'--experimental-json-modules',
	'--experimental-import-meta-resolve',
	'--experimental-sqlite',
	'--experimental-websocket',
	'--experimental-global-webcrypto',
	'--experimental-network-inspection',
]);
/** node and bun options whose path or URL value is loaded and run before the test. */
const NODE_PRELOAD = new Set([
	'-r',
	'--require',
	'--import',
	'--loader',
	'--experimental-loader',
	'--test-reporter',
	'--preload',
	'--config',
]);
/** node options that always load code or variables from somewhere besides the test. */
const NODE_REFUSED = new Set([
	'--env-file',
	'--env-file-if-exists',
	'--test-global-setup',
	'--run',
	'--experimental-config-file',
	'--experimental-default-config-file',
	'--snapshot-blob',
	'--build-snapshot',
	'--openssl-config',
]);
/**
 * deno run and test options that take a value. Only a file-loading one (`DENO_LOADS`) may take it
 * as the next argument; any other must be written `--name=value`, so a wrong guess at its arity
 * can never leave a second file for `deno test` to run.
 */
const DENO_VALUE = new Set([
	'-c',
	'--config',
	'--import-map',
	'--preload',
	'--import',
	'--require',
	'--cert',
	'--location',
	'--seed',
	'--ext',
	'-L',
	'--log-level',
	'--filter',
	'--reporter',
	'--junit-path',
]);
/**
 * deno options known to take no value, or a value only after `=`: they never take the next
 * argument. deno reads any other option written alone as one that might, so it is refused.
 */
const DENO_FLAGS = new Set([
	'-A',
	'--allow-all',
	'-q',
	'--quiet',
	'-r',
	'--reload',
	'-R',
	'-W',
	'-N',
	'-E',
	'-S',
	'--check',
	'--cached-only',
	'--inspect',
	'--inspect-brk',
	'--inspect-wait',
	'--watch',
	'--watch-hmr',
	'--coverage',
	'--shuffle',
	'--fail-fast',
	'--parallel',
	'--doc',
	'--trace-leaks',
	'--permit-no-files',
	'--clean',
	'--hide-stacktraces',
]);
/** deno options whose value is a file deno reads first: a config, an import map or a preload. */
const DENO_LOADS = new Set([
	'-c',
	'--config',
	'--import-map',
	'--preload',
	'--import', // deno's alias for --preload
	'--require',
]);
/** deno options that load variables before the test. */
const DENO_REFUSED = new Set(['--env-file', '--env']);
/**
 * PowerShell's switches in the order its host matches them, each with its shortest prefix: the
 * first whose name starts with what was typed, at least that long, is the one it runs.
 */
const PWSH_SWITCHES = [
	['version', 'v', 'flag'],
	['help', 'h', 'flag'],
	['login', 'l', 'flag'],
	['noexit', 'noe', 'flag'],
	['noprofile', 'nop', 'flag'],
	['nologo', 'nol', 'flag'],
	['noninteractive', 'noni', 'flag'],
	['socketservermode', 'so', 'flag'],
	['servermode', 's', 'flag'],
	['namedpipeservermode', 'nam', 'flag'],
	['sshservermode', 'sshs', 'flag'],
	['interactive', 'i', 'flag'],
	['configurationfile', 'configurationfile', 'value'],
	['configurationname', 'config', 'value'],
	['custompipename', 'cus', 'value'],
	['command', 'c', 'inline'],
	['commandwithargs', 'commandwithargs', 'inline'],
	['cwa', 'cwa', 'inline'],
	['file', 'f', 'file'],
	['executionpolicy', 'ex', 'value'],
	['ep', 'ep', 'value'],
	['encodedcommand', 'e', 'inline'],
	['ec', 'ec', 'inline'],
	['encodedarguments', 'encodeda', 'value'],
	['ea', 'ea', 'value'],
	['settingsfile', 'settings', 'value'],
	['sta', 'sta', 'flag'],
	['mta', 'mta', 'flag'],
	['workingdirectory', 'wo', 'chdir'],
	['wd', 'wd', 'chdir'],
	['inputformat', 'inp', 'value'],
	['if', 'if', 'value'],
	['outputformat', 'o', 'value'],
	['of', 'of', 'value'],
	['windowstyle', 'w', 'value'],
];
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/**
 * A variable that makes a shell, the loader or an interpreter run other code first, or makes
 * the command name another program: an assignment of one runs code besides the test.
 */
const CODE_ENV =
	/^(?:BASH_ENV|ENV|ZDOTDIR|PATH|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|BASH_FUNC_[^=]*|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*|NODE_OPTIONS|NODE_PATH|PYTHON[A-Z0-9_]*|PERL5OPT|PERL5LIB|PERLLIB|PERL5DB|RUBYOPT|RUBYLIB|UV_[A-Z0-9_]*|[Nn][Pp][Mm]_[Cc][Oo][Nn][Ff][Ii][Gg]_[^=]*)=/;
/** Inherited variables of `CODE_ENV` the test command must not see: each sources a file first. */
export const STARTUP_VARIABLES = ['BASH_ENV', 'ENV', 'ZDOTDIR'];
/** A `..` path segment, alone or after a separator or `=` (`--setup=../x`), not `a..b` or `...`. */
const PARENT_SEGMENT = /(?:^|[\\/=])\.\.(?:[\\/]|$)/;
/** A root-relative POSIX path such as `/Users/x/a.test.mjs`, which MSYS bash reads under its own root. */
const ROOT_RELATIVE = /^(?:--?[^=\s]+=)?[\\/](?![\\/])[^\\/]*[\\/]/;
/** A path that starts at the root of the current drive on Windows: `/run.sh` or `\run.sh`. */
const DRIVE_ROOT_RELATIVE = /^[\\/](?![\\/])/;

function binaryName(arg) {
	const name = basename(arg ?? '')
		.replace(/\.(?:exe|cmd|bat)$/i, '')
		.toLowerCase()
		.replace(/@[^@]*$/, '');
	// A versioned interpreter is the interpreter: python3.12, pypy3, perl5.36, ruby3.3, node@20.
	if (/^(?:python|pypy)[\d.]*m?$/.test(name)) return name === 'python3' ? name : 'python';
	if (/^perl[\d.]+$/.test(name)) return 'perl';
	if (/^ruby[\d.]+$/.test(name)) return 'ruby';
	return name;
}

/**
 * The program a command runs, past wrappers such as `env`, `timeout` and `wsl` and their
 * options, with the index of its first argument. `refused` names a wrapper option that hides
 * the program or runs it elsewhere.
 */
export function commandBinary(testCommand) {
	let idx = 0;
	let bin = binaryName(testCommand[0]);
	for (;;) {
		if (REFUSED_WRAPPERS.has(bin)) {
			return {
				bin,
				argStart: idx + 1,
				refused: testCommand[idx],
				why: 'runs the command as another user, or with arguments from elsewhere; run the test command directly.',
			};
		}
		if (RUNNERS.has(bin)) {
			const runner = RUNNERS.get(bin);
			const refuse = (arg, why) => ({ bin, argStart: idx + 1, refused: arg, why });
			let verbDone = runner.verbs.length === 0;
			let commandAt = -1;
			for (let at = idx + 1; at < testCommand.length; at++) {
				const arg = testCommand[at];
				if (arg === '--') {
					commandAt = at + 1;
					break;
				}
				if (arg.startsWith('-') && arg.length > 1) {
					const eq = arg.indexOf('=');
					const name = eq > 0 ? arg.slice(0, eq) : arg;
					if (runner.inline?.includes(name)) {
						return refuse(
							arg,
							'runs its argument as shell code; give the command as separate arguments.'
						);
					}
					if (runner.refuse?.includes(name)) {
						return refuse(arg, 'loads variables that can run code other than the test.');
					}
					if (
						runner.config?.some(
							(key) => name === key || (key.endsWith('.') && name.startsWith(key))
						)
					) {
						return refuse(arg, 'sets a shell or code the runner loads first; leave it out.');
					}
					if (bin === 'uv' && (name === '-m' || name === '--module')) {
						// `uv run -m <module>` runs `python -m <module>`.
						return { bin: 'python', argStart: at };
					}
					let value = eq > 0 ? arg.slice(eq + 1) : null;
					if (value === null && runner.value.includes(name)) value = testCommand[++at];
					if (runner.loads?.includes(name) && isPathLike(value)) {
						return refuse(
							arg,
							'installs or loads a local package before the command; leave it out.'
						);
					}
					continue;
				}
				if (!verbDone && runner.verbs.includes(arg)) {
					verbDone = true;
					continue;
				}
				commandAt = at;
				break;
			}
			if (commandAt === -1 || commandAt >= testCommand.length) {
				return { bin, argStart: idx + 1, runner: true };
			}
			const name = binaryName(testCommand[commandAt]);
			const bare = !/[\\/]/.test(testCommand[commandAt]);
			if (
				bare &&
				(INTERPRETERS.has(name) ||
					WRAPPERS.has(name) ||
					REFUSED_WRAPPERS.has(name) ||
					RUNNERS.has(name))
			) {
				// The runner starts a program this check reads: read on from there.
				idx = commandAt;
				bin = name;
				continue;
			}
			return { bin, argStart: idx + 1, runner: true, commandAt };
		}
		if (!WRAPPERS.has(bin)) break;
		const { value = [], chdir = [], split = [], operands: wanted = 0 } = WRAPPERS.get(bin);
		let operands = wanted;
		let optionsDone = false;
		idx++;
		while (idx < testCommand.length) {
			const arg = testCommand[idx];
			if (!optionsDone && arg === '--') {
				optionsDone = true;
				idx++;
				continue;
			}
			if (!optionsDone && arg.startsWith('--')) {
				const name = arg.split('=')[0];
				if (chdir.includes(name) || split.includes(name)) return { bin, refused: arg };
				idx += value.includes(name) && !arg.includes('=') ? 2 : 1;
				continue;
			}
			if (!optionsDone && /^-[^-]/.test(arg)) {
				// A cluster: each letter is an option, and one that takes a value takes the rest
				// of the cluster, or the next argument when it ends the cluster.
				let skip = 1;
				for (let at = 1; at < arg.length; at++) {
					const letter = arg[at];
					if (chdir.includes(letter) || split.includes(letter)) return { bin, refused: arg };
					if (value.includes(letter)) {
						if (at === arg.length - 1) skip = 2;
						break;
					}
				}
				idx += skip;
				continue;
			}
			if (bin === 'env' && ENV_ASSIGNMENT.test(arg)) {
				idx++;
				continue;
			}
			if (operands > 0) {
				operands--;
				idx++;
				continue;
			}
			break;
		}
		bin = binaryName(testCommand[idx]);
	}
	return { bin, argStart: idx + 1 };
}

/**
 * How a shell reads its command line: the script it runs (its first argument that is not an
 * option, or the one after `--`), whether an option evaluates an argument (`-c`, alone or in a
 * cluster such as `-ec`), and `refused` for an option that reads commands from elsewhere first:
 * stdin (`-s`, `-`), an interactive or login shell's startup files (`-i`, `-l`, `--login`, ksh's
 * `-E`) or a named one (`--rcfile`, `--init-file`). `-o` and `-O` take the next argument. Arguments after
 * the script are the script's own.
 */
export function shellCommandLine(testCommand, argStart, bin) {
	for (let i = argStart; i < testCommand.length; i++) {
		const arg = testCommand[i];
		if (arg === '--') return { script: testCommand[i + 1] ?? null };
		if (arg === '-') return { refused: arg };
		if (arg.startsWith('--')) {
			if (/^--(?:rcfile|init-file|login)(?:=|$)/.test(arg)) return { refused: arg };
			// fish runs the text of `--command` and `--init-command`.
			if (bin === 'fish' && /^--(?:command|init-command)(?:=|$)/.test(arg)) return { inline: true };
			continue;
		}
		if (/^[-+][A-Za-z]+$/.test(arg)) {
			const letters = arg.slice(1);
			if (arg[0] === '-' && letters.includes('c')) return { inline: true };
			if (arg[0] === '-' && bin === 'fish' && letters.includes('C')) return { inline: true };
			if (arg[0] === '-' && /[sil]/.test(letters)) return { refused: arg };
			// ksh's `-E` reads `$HOME/.kshrc` (bash's `-E` only traces errors).
			if (arg[0] === '-' && /ksh$/.test(bin) && letters.includes('E')) return { refused: arg };
			i += (letters.match(/[oO]/g) ?? []).length;
			continue;
		}
		return { script: arg };
	}
	return { script: null };
}

export function usesInlineEvalFlag(testCommand) {
	const { bin, argStart } = commandBinary(testCommand);
	if (SHELLS.has(bin)) return Boolean(shellCommandLine(testCommand, argStart, bin).inline);
	const flags = INLINE_EVAL_FLAGS.get(bin);
	if (!flags) return false;
	for (let i = argStart; i < testCommand.length; i++) {
		const arg = testCommand[i];
		if (arg === '--') break;
		if (PYTHONS.has(bin) && /^-[A-Za-z]/.test(arg)) {
			// Python's letters in order: `-c` (alone or in a cluster such as `-Bc`) evaluates its
			// argument; `-m <module>` hands the rest to the module, whose `-c` is its own; `-W` and
			// `-X` take the rest of the cluster, or the next argument, as their value.
			let module = false;
			for (let at = 1; at < arg.length; at++) {
				const letter = arg[at];
				// The rest of the argument after a character that is not a letter is a value
				// (`py -V:3.12-arm64`), never more options.
				if (!/[A-Za-z]/.test(letter)) break;
				if (letter === 'c') return true;
				if (letter === 'm') {
					module = true;
					break;
				}
				if (letter === 'W' || letter === 'X') {
					if (at === arg.length - 1) i++;
					break;
				}
			}
			if (module) break;
			continue;
		}
		const eq = arg.indexOf('=');
		const token = (eq > 0 ? arg.slice(0, eq) : arg).toLowerCase();
		if (flags.has(token)) return true;
	}
	return false;
}

/** A value that names a file or URL rather than a package: `./x`, `/x`, `~/x`, `C:\x`, `data:`. */
export function isPathLike(value) {
	return (
		typeof value === 'string' &&
		(/^[.~\\/]/.test(value) ||
			/^[A-Za-z]:[\\/]/.test(value) ||
			/^(?:data|file|https?|blob):/i.test(value))
	);
}

/**
 * How an interpreter that runs a script reads its command line: `scripts`, the files it runs
 * (its first argument that is not an option; under `node --test` or `bun test` every such
 * argument); `module` for `python -m <module>`, which hands the rest to the module; `inline` for
 * code given as an argument; `refused` and `why` for an option that loads other code first.
 */
export function scriptCommandLine(testCommand, argStart, bin) {
	const refuse = (arg, why) => ({ refused: arg, why, scripts: [] });
	const inline = { inline: true, scripts: [] };
	const scripts = [];
	if (NODES.has(bin)) {
		let test = false;
		let unknown = null;
		for (let i = argStart; i < testCommand.length; i++) {
			const arg = testCommand[i];
			if (arg === '--') {
				const rest = testCommand.slice(i + 1);
				return { scripts: test ? rest : rest.slice(0, 1) };
			}
			if (arg.startsWith('-') && arg.length > 1) {
				const eq = arg.indexOf('=');
				let name = eq > 0 ? arg.slice(0, eq) : arg;
				if (bin === 'bun' && name === '-c') name = '--config';
				let value = eq > 0 ? arg.slice(eq + 1) : null;
				if (value === null && NODE_VALUE.has(name)) value = testCommand[++i] ?? null;
				if (NODE_REFUSED.has(name)) {
					return refuse(arg, 'loads code or variables from somewhere besides the test.');
				}
				if (NODE_PRELOAD.has(name) && isPathLike(value)) {
					return refuse(arg, 'loads a file besides the test; name a package, or leave it out.');
				}
				if (name === '--test') test = true;
				const known = eq > 0 || NODE_VALUE.has(name) || NODE_FLAGS.has(name) || /^--no-/.test(name);
				unknown = known ? null : arg;
				continue;
			}
			if (bin === 'bun' && scripts.length === 0 && !test) {
				if (arg === 'exec') return inline;
				if (arg === 'test' || arg === 'run') {
					test = arg === 'test';
					continue;
				}
			}
			// `bun test` reads a bare operand as a filter matching any test path that contains it.
			if (bin === 'bun' && test && !/^(?:\.[\\/]|[\\/]|[A-Za-z]:[\\/])/.test(arg)) {
				return refuse(
					arg,
					'is a filter to `bun test`, which runs every test whose path contains it; write the file as ./<path>.'
				);
			}
			if (unknown) {
				return refuse(
					unknown,
					'may take the next argument as its value; write it `--name=value` (`--name=true` for a node flag), or leave it out.'
				);
			}
			scripts.push(arg);
			if (!test) break;
		}
		return { scripts };
	}
	if (bin === 'deno') return denoCommandLine(testCommand, argStart);
	if (PYTHONS.has(bin)) {
		for (let i = argStart; i < testCommand.length; i++) {
			const arg = testCommand[i];
			if (arg === '--') return { scripts: testCommand.slice(i + 1, i + 2) };
			// The Windows launcher's version selector: `py -3.12`, `py -3-64`, `py -V:3.12`.
			if (bin === 'py' && /^-(?:\d[\w.-]*|V:.+)$/.test(arg)) continue;
			if (arg === '--module') return { module: testCommand[i + 1] || '', scripts: [] };
			if (arg.startsWith('--module=')) return { module: arg.slice(9), scripts: [] };
			if (arg.startsWith('--')) {
				if (arg === '--check-hash-based-pycs') i++;
				continue;
			}
			if (/^-[A-Za-z]/.test(arg)) {
				for (let at = 1; at < arg.length; at++) {
					const letter = arg[at];
					if (!/[A-Za-z]/.test(letter)) break;
					if (letter === 'c') return inline;
					if (letter === 'm') {
						return { module: arg.slice(at + 1) || testCommand[i + 1] || '', scripts: [] };
					}
					if (letter === 'W' || letter === 'X') {
						if (at === arg.length - 1) i++;
						break;
					}
				}
				continue;
			}
			return { scripts: [arg] };
		}
		return { scripts };
	}
	if (bin === 'perl' || bin === 'ruby') {
		// ruby searches every -I directory for a -r library, wherever on the line either appears.
		const options = testCommand.slice(argStart).filter((arg) => /^-[A-Za-z]/.test(arg));
		const libraryPath = options.some((arg) => /^-[a-zA-Z]*I/.test(arg));
		for (let i = argStart; i < testCommand.length; i++) {
			const arg = testCommand[i];
			if (arg === '--') return { scripts: testCommand.slice(i + 1, i + 2) };
			if (arg.startsWith('--')) continue;
			if (/^-[A-Za-z]/.test(arg)) {
				for (let at = 1; at < arg.length; at++) {
					const letter = arg[at];
					const rest = arg.slice(at + 1);
					if (letter === 'e' || (bin === 'perl' && letter === 'E')) return inline;
					if (bin === 'perl' && (letter === 'M' || letter === 'm')) {
						return refuse(arg, 'loads a module before the test; leave it out.');
					}
					if (bin === 'perl' && letter === 'd') {
						return refuse(arg, 'loads a debugger before the test; leave it out.');
					}
					if (bin === 'ruby' && letter === 'C') {
						return refuse(arg, 'runs the script from another directory; leave it out.');
					}
					if (letter === 'I' || (bin === 'ruby' && letter === 'r')) {
						const value = rest || testCommand[++i];
						if (letter === 'I' && /^(?:[~\\/]|[A-Za-z]:[\\/])/.test(value ?? '')) {
							return refuse(
								arg,
								'adds a directory outside the repository to the module path; use a path from the repository root.'
							);
						}
						if (letter === 'r' && libraryPath) {
							return refuse(
								arg,
								'loads a library that -I can point at a repository file; require it in the test.'
							);
						}
						if (letter === 'r' && isPathLike(value)) {
							return refuse(arg, 'loads a file besides the test; name a library, or leave it out.');
						}
						break;
					}
				}
				continue;
			}
			return { scripts: [arg] };
		}
		return { scripts };
	}
	// pwsh and powershell: a switch is any prefix of its name at least as long as its shortest
	// form, matched in the host's order; a value may follow a colon. Windows PowerShell 5.1 runs a
	// positional argument as a command, so it needs -File.
	for (let i = argStart; i < testCommand.length; i++) {
		const arg = testCommand[i];
		if (!arg.startsWith('-') || arg.length < 2) return bin === 'pwsh' ? { scripts: [arg] } : inline;
		const colon = arg.indexOf(':');
		const typed = (colon > 0 ? arg.slice(0, colon) : arg).replace(/^-+/, '').toLowerCase();
		const value = colon > 0 ? arg.slice(colon + 1) : null;
		const match = PWSH_SWITCHES.find(
			([name, shortest]) => name.startsWith(typed) && typed.length >= shortest.length
		);
		const kind = match?.[2] ?? 'flag';
		if (kind === 'file') return { scripts: [value ?? testCommand[i + 1]].filter(Boolean) };
		if (kind === 'inline') return inline;
		if (kind === 'chdir')
			return refuse(arg, 'runs the script from another directory; leave it out.');
		if (kind === 'value' && value === null) i++;
	}
	return { scripts };
}

/**
 * How deno reads `deno run`, `deno test` and a bare `deno <file>`: the script, or under `deno
 * test` every file named before `--`. Every other subcommand (`eval`, `task`, `x`, `serve`,
 * `bench`...) is refused, and so is the script `-`, read from stdin.
 */
function denoCommandLine(testCommand, argStart) {
	const refuse = (arg, why) => ({ refused: arg, why, scripts: [] });
	const scripts = [];
	let mode = null;
	for (let i = argStart; i < testCommand.length; i++) {
		const arg = testCommand[i];
		if (arg === '--') {
			if (mode === 'test') return { scripts };
			return { scripts: testCommand.slice(i + 1, i + 2) };
		}
		if (arg === '-') return refuse(arg, 'reads the script from stdin; name the test file.');
		if (arg.startsWith('-')) {
			const eq = arg.indexOf('=');
			const name = eq > 0 ? arg.slice(0, eq) : arg;
			if (DENO_REFUSED.has(name)) {
				return refuse(arg, 'loads code or variables from somewhere besides the test.');
			}
			let value = eq > 0 ? arg.slice(eq + 1) : null;
			if (value === null && DENO_LOADS.has(name)) value = testCommand[++i] ?? null;
			else if (value === null && DENO_VALUE.has(name)) {
				return refuse(arg, 'takes a value; write it `--name=value`.');
			}
			if (DENO_LOADS.has(name) && !/^(?:npm|jsr):/.test(value ?? '')) {
				return refuse(arg, 'loads a file besides the test; leave it out.');
			}
			// Known by name, never by its `=`: an option deno has that this list lacks may load a file.
			const known =
				DENO_VALUE.has(name) || DENO_FLAGS.has(name) || /^--(?:no|unstable|allow|deny)-/.test(name);
			if (!known) {
				return refuse(
					arg,
					'may take the next argument as its value; write it `--name=value`, or leave it out.'
				);
			}
			continue;
		}
		if (mode === null && scripts.length === 0) {
			if (arg === 'eval') return { inline: true, scripts: [] };
			if (arg === 'run' || arg === 'test') {
				mode = arg;
				continue;
			}
			// A subcommand or task name rather than a file: only run and test run the test file.
			if (/^[a-z][a-z0-9-]*$/.test(arg)) {
				return refuse(
					arg,
					'is not a deno subcommand that runs the test file; use `deno run` or `deno test`.'
				);
			}
		}
		scripts.push(arg);
		if (mode !== 'test') break;
	}
	return { scripts };
}

/**
 * Why a test command cannot be shown to run the test file it names, or null. Each form can
 * run other code while one argument still resolves to the test file.
 */
export function commandRefusal(testCommand, { platform = process.platform } = {}) {
	const { bin, argStart, refused, why } = commandBinary(testCommand);
	if (refused && why) return `\`${refused}\` ${why}`;
	if (refused) {
		return `\`${refused}\` runs the command from another directory or out of one argument; give the command as separate arguments, run from the repository root.`;
	}
	for (const arg of testCommand) {
		// zsh reads `$HOME/.zshenv`, and ksh `-E` `$HOME/.kshrc`, before the script.
		if (CODE_ENV.test(arg) || (/^HOME=/.test(arg) && /^(?:zsh|ksh|mksh)$/.test(bin))) {
			return `\`${arg.slice(0, arg.indexOf('='))}=\` can run code other than the test; leave it out.`;
		}
		if (PARENT_SEGMENT.test(arg)) {
			return `"${arg}" has a \`..\` segment, which a runner can read through a link to another file; name the path from the repository root.`;
		}
		if (platform === 'win32' && ROOT_RELATIVE.test(arg)) {
			return `"${arg}" is a root-relative path, which a POSIX runner on Windows reads under its own root; use a drive path or a path from the repository root.`;
		}
	}
	if (SCRIPT_INTERPRETERS.has(bin)) {
		const line = scriptCommandLine(testCommand, argStart, bin);
		if (line.refused) return `\`${line.refused}\` ${line.why}`;
	}
	if (SHELLS.has(bin)) {
		const line = shellCommandLine(testCommand, argStart, bin);
		if (line.refused) {
			return `\`${line.refused}\` makes the shell read commands from somewhere besides the test file; run the test file as the shell's script.`;
		}
		if (platform === 'win32' && line.script && DRIVE_ROOT_RELATIVE.test(line.script)) {
			return `"${line.script}" is a root-relative path, which a POSIX runner on Windows reads under its own root; use a drive path or a path from the repository root.`;
		}
	}
	return null;
}
