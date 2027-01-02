#!/usr/bin/env node
/**
 * Runs workspace tasks only for the packages a change affects (see scripts/affected/scope.mjs).
 *
 *   node scripts/affected.mjs list [--json]           describe the scope
 *   node scripts/affected.mjs run <script> [--no-bail] [-- args]
 *                                                     run a package script over the scope; `build`
 *                                                     also builds the dependencies of the scope;
 *                                                     `test -- --coverage` then runs `ratchets`
 *   node scripts/affected.mjs gate [--package <name>...] [--path <prefix>...] [--except <prefix>...]
 *                                  [--lane <name>...]
 *                                                     CI: write run=true|false to $GITHUB_OUTPUT;
 *                                                     a file under an --except prefix opens no --path;
 *                                                     --lane adds a lane's packages, paths and
 *                                                     inputs (architecture.json `lanes`)
 *   node scripts/affected.mjs trigger <workflow.yml>   CI, on a merge group: write run=true|false to
 *                                                     $GITHUB_OUTPUT, true when a changed file
 *                                                     matches the workflow's own pull_request.paths
 *   node scripts/affected.mjs ratchets                grade the coverage `run test -- --coverage`
 *                                                     wrote against the floors of the units of
 *                                                     scripts/policy/coverage-ratchets.json in scope
 *   node scripts/affected.mjs check [--all]           run the lefthook `check` gate over the scope
 *   node scripts/affected.mjs verify [--list] [--skip-check] [--keep-going] [--retry-failed]
 *                                                     run `check`, then the local equivalent of every
 *                                                     path-filtered workflow the change would trigger
 *                                                     (scripts/affected/suites.mjs); --retry-failed
 *                                                     implies --keep-going and runs each failed step
 *                                                     once more, reporting it (scripts/verify-steps.mjs)
 *   node scripts/affected.mjs verify ... --carry-from <commit> --moved <file>...
 *                                                     the factory lane's rerun after main moved: run
 *                                                     `check` and the planned suites a moved file
 *                                                     reaches, and carry the rest from <commit>'s
 *                                                     pass (scripts/verify-carry.mjs); --moved
 *                                                     comes last
 *
 * Scope options (every command):
 *   --all            the whole workspace (also AFD_SCOPE=all)
 *   --base <ref>     diff against the merge base with <ref> (also AFD_BASE); default origin/main
 *   --files <f>...   treat these files as the change, compared with HEAD (pre-commit)
 *   --pre-commit     in an open merge of the base, scope to staged changes vs MERGE_HEAD and build
 *                    affected dependencies before typecheck (#3228)
 *
 * AFD_WORKSPACE_CONCURRENCY=<n> runs `run`'s package scripts n at a time instead of pnpm's
 * default: 1 on a loaded machine, where parallel suites time out (#3055).
 * AFD_SHARED_MACHINE=1 shares a local CPU budget across those packages during tests (#6541).
 */
import { execFileSync } from 'node:child_process';
import {
	accessSync,
	appendFileSync,
	constants,
	lstatSync,
	readFileSync,
	realpathSync,
	statSync,
} from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BASES, gitPath, resolveScope } from './affected/scope.mjs';
import { CHECK } from './affected/suites.generated.mjs';
import { matchesFilters, readSuiteTrigger, SUITES } from './affected/suites.mjs';
import { readWorkspace } from './affected/workspace.mjs';
import {
	checkRustDiskFloor,
	formatRustDiskFloorError,
	rustOutputDirsForPlan,
} from './cargo-target.mjs';
import { bashCommand, windowsCommandLine } from './release/exec-tool.mjs';
import { defaultTargets, sweep } from './rust-sweep.mjs';
import { splitPlan } from './verify-carry.mjs';
import { buildRecord, currentIdentity, recordPath, writeRecord } from './verify-record.mjs';
import {
	failUnlessReported,
	groupCommands,
	RUN_ID_ENV,
	repositoryOf,
	runGroup,
	runRecorded,
	runsFolder,
	spawnStep,
	startRun,
	stopVerifyChild,
	workingTree,
	writeStderrBestEffort,
	writeSummary,
} from './verify-runs.mjs';
import { summaryLines } from './verify-steps.mjs';
import { localTimeoutRun, retryFiles, runWorkspaceTests } from './verify-timeouts.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const windows = process.platform === 'win32';
const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const gitQuiet = (args) =>
	execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/** AFD_WORKSPACE_CONCURRENCY as a positive integer, or undefined when unset. */
function concurrencyOf(value) {
	if (value === undefined || value === '') return undefined;
	if (!/^[1-9]\d*$/.test(value))
		throw new Error(`AFD_WORKSPACE_CONCURRENCY must be a positive integer, not "${value}"`);
	return Number(value);
}

export function parseArgs(argv, env = process.env) {
	const options = {
		command: argv[0],
		positional: [],
		all: env.AFD_SCOPE === 'all',
		bases: env.AFD_BASE ? [env.AFD_BASE] : DEFAULT_BASES,
		files: undefined,
		packages: [],
		paths: [],
		except: [],
		lanes: [],
		noBail: false,
		json: false,
		list: false,
		preCommit: false,
		skipCheck: false,
		keepGoing: false,
		retryFailed: false,
		carryFrom: undefined,
		moved: undefined,
		passthrough: [],
		concurrency: concurrencyOf(env.AFD_WORKSPACE_CONCURRENCY),
	};
	const requireValue = (flag, value) => {
		if (value === undefined || value === '' || value.startsWith('--'))
			throw new Error(`${flag} requires a value`);
		return value;
	};
	for (let index = 1; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === '--') {
			options.passthrough = argv.slice(index + 1);
			break;
		} else if (arg === '--all') options.all = true;
		else if (arg === '--json') options.json = true;
		else if (arg === '--no-bail') options.noBail = true;
		else if (arg === '--list') options.list = true;
		else if (arg === '--pre-commit') options.preCommit = true;
		else if (arg === '--skip-check') options.skipCheck = true;
		else if (arg === '--keep-going') options.keepGoing = true;
		else if (arg === '--retry-failed') options.retryFailed = true;
		else if (arg === '--base') options.bases = [requireValue(arg, argv[++index])];
		else if (arg === '--carry-from') {
			options.carryFrom = argv[++index];
			if (!/^[0-9a-f]{40}$/.test(options.carryFrom ?? ''))
				throw new Error('--carry-from needs the full commit that passed');
		} else if (arg === '--moved') {
			options.moved = argv.slice(index + 1);
			if (options.moved.some((file) => file.startsWith('--')))
				throw new Error('--moved takes file paths only and comes last');
			break;
		} else if (arg === '--package') options.packages.push(requireValue(arg, argv[++index]));
		else if (arg === '--path') options.paths.push(requireValue(arg, argv[++index]));
		else if (arg === '--except') options.except.push(requireValue(arg, argv[++index]));
		else if (arg === '--lane') options.lanes.push(requireValue(arg, argv[++index]));
		else if (arg === '--files') {
			options.files = [];
			while (index + 1 < argv.length && !argv[index + 1].startsWith('--'))
				options.files.push(argv[++index]);
		} else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
		else options.positional.push(arg);
	}
	if ((options.carryFrom === undefined) !== (options.moved === undefined))
		throw new Error('--carry-from and --moved go together');
	if (options.carryFrom !== undefined && options.command !== 'verify')
		throw new Error('--carry-from is for verify');
	return options;
}

function describe(scope, selected) {
	if (scope.mode === 'all') return `all ${scope.total} packages: ${scope.reason}`;
	if (selected.length === 0) return `no packages affected (${scope.reason})`;
	return `${selected.length} of ${scope.total} packages (${scope.reason}): ${selected.join(', ')}`;
}

/** What `affected.mjs run` (the TypeScript gate) runs over, naming the lane packages its jobs run instead. */
function describeRun(scope, selected) {
	const lane = leftToLanes(scope);
	const left = selected.filter((name) => lane.has(name)).sort();
	const text = describe(
		scope,
		selected.filter((name) => !lane.has(name))
	);
	return left.length === 0 ? text : `${text}; left to their lane's job: ${left.join(', ')}`;
}

/** The packages of the scope's lanes (architecture.json `lanes`), which their own workflow jobs gate. */
const lanePackages = (scope) => new Set((scope.lanes ?? []).flatMap((lane) => lane.packages));

/**
 * The lane packages a scope leaves to their own job: all of them for a change's scope, none for the
 * whole workspace. A change gates a lane by its paths, inputs and imports (`gate --lane`); a global
 * file (the root tsconfig.json, .nvmrc), `check:all` and the daily run reach every package, and no
 * lane job's paths name those files, so there `pnpm check` builds and tests the lane too.
 */
const leftToLanes = (scope) => (scope.mode === 'all' ? new Set() : lanePackages(scope));

/**
 * pnpm arguments that run `script` over the scope, or null when nothing is selected. A change's
 * scope leaves its lane packages out, even as a dependency of a selected package (a devDependency
 * the lane's own paths use): the lane's job builds and tests them (Loam's hosted lane, D162).
 */
export function pnpmArgs(scope, script, { noBail = false, passthrough = [], concurrency } = {}) {
	const lane = leftToLanes(scope);
	const selected = (script === 'build' ? scope.build : scope.affected).filter(
		(name) => !lane.has(name)
	);
	if (selected.length === 0) return null;
	const filters =
		scope.mode === 'all'
			? []
			: selected.flatMap((name) => ['--filter', script === 'build' ? `${name}...` : name]);
	return [
		'-r',
		...(concurrency ? [`--workspace-concurrency=${concurrency}`] : []),
		...filters,
		...[...lane].sort().flatMap((name) => ['--filter', `!${name}`]),
		...(noBail ? ['--no-bail'] : []),
		'run',
		'--if-present',
		script,
		...passthrough,
	];
}

/**
 * The directories `check-coverage-ratchets.mjs` grades after `run test`: those of the packages that
 * step tested, or none (every configured unit) for the whole workspace. Null when it tested nothing.
 */
export function ratchetPaths(scope, packages) {
	if (scope.mode === 'all') return [];
	const lane = leftToLanes(scope);
	const tested = new Set(scope.affected.filter((name) => !lane.has(name)));
	if (tested.size === 0) return null;
	return packages
		.filter((pkg) => tested.has(pkg.name))
		.map((pkg) => pkg.dir)
		.sort();
}

/** A gate's packages and paths with each `--lane`'s packages, paths and inputs added; a lane architecture.json lacks fails. */
export function laneGate(scope, { packages = [], paths = [], except = [], lanes = [] }) {
	const added = lanes.map((name) => {
		const lane = (scope.lanes ?? []).find((candidate) => candidate.name === name);
		if (!lane) throw new Error(`architecture.json has no lane named ${name}`);
		return lane;
	});
	return {
		packages: [...packages, ...added.flatMap((lane) => lane.packages)],
		// Its paths, and its inputs: the files outside it that it reads (scripts/check-boundaries.mjs).
		paths: [...paths, ...added.flatMap((lane) => [...lane.paths, ...(lane.inputs ?? [])])],
		except,
	};
}

/** Whether a gated workflow must run: whole-workspace scope, a listed path, or a listed package. */
export function gate(scope, options) {
	const { packages, paths, except } = laneGate(scope, options);
	if (scope.mode === 'all') return { run: true, reason: scope.reason };
	const file = scope.files.find(
		(candidate) =>
			paths.some((path) => candidate.startsWith(path)) &&
			!except.some((prefix) => candidate.startsWith(prefix))
	);
	if (file) return { run: true, reason: `${file} changed` };
	const hit = packages.find((name) => scope.affected.includes(name));
	if (hit)
		return {
			run: true,
			reason: `${hit} is affected (${scope.reasons.get(hit) ?? 'a dependency changed'})`,
		};
	return {
		run: false,
		reason: `none of ${[...packages, ...paths].join(', ')} is affected or changed`,
	};
}

/**
 * Whether a change starts a workflow by its own `pull_request.paths`. A merge group starts every
 * workflow whatever its paths, so each asks this of itself. A scope with no file list (no base to
 * diff against, or the whole workspace asked for) runs it: unknown is not unaffected.
 * @param {ReturnType<typeof import('./affected/suites.mjs').readTrigger>} trigger
 */
export function workflowTrigger(scope, trigger) {
	if (!trigger) throw new Error('the workflow has no pull_request trigger to read paths from');
	if (trigger.paths === null)
		return { run: true, reason: 'its pull_request trigger has no path filter' };
	if (scope.mode === 'all' && scope.files.length === 0) return { run: true, reason: scope.reason };
	const file = scope.files.find((candidate) => matchesFilters(trigger.paths, candidate));
	if (file) return { run: true, reason: `${file} changed` };
	return {
		run: false,
		reason: `none of the ${scope.files.length} changed file(s) matches its pull_request.paths`,
	};
}

/** Whether a step's `platform` restriction (string or list) includes `platform`. */
function matchesPlatform(step, platform) {
	if (!step.platform) return true;
	return Array.isArray(step.platform)
		? step.platform.includes(platform)
		: step.platform === platform;
}

/**
 * Whether an optional local tool is usable on this host. For `docker`, probes the daemon (`docker info`)
 * rather than PATH alone so a host with the CLI installed and the daemon stopped treats the step as
 * remote-only instead of failing `pnpm verify`.
 */
export function hasOptionalTool(tool, { isWindows = windows, exec = execFileSync } = {}) {
	try {
		if (tool === 'docker') {
			exec('docker', ['info'], { stdio: 'ignore', timeout: 5000 });
			return true;
		}
		exec(isWindows ? 'where' : 'which', [tool], { stdio: 'ignore', timeout: 5000 });
		return true;
	} catch {
		return false;
	}
}

/** Optional tools a step declares that are missing on this host. */
function missingOptionalTools(step, hasTool) {
	if (!step.optionalTools?.length) return [];
	return step.optionalTools.filter((tool) => !hasTool(tool));
}

/**
 * The local suite steps a change selects, in order: a suite whose workflow's pull-request path
 * filter matches a changed file, minus the steps whose `Affected units` gate would not pass,
 * whose `platform` does not match the current host (#2366), or whose optional tools (such as
 * `docker`) are absent locally.
 */
export function planSuites(
	scope,
	{
		root,
		suites = SUITES,
		read = readSuiteTrigger,
		platform = process.platform,
		hasTool = hasOptionalTool,
	} = {}
) {
	const plan = [];
	for (const suite of suites) {
		const trigger = read(root, suite);
		if (!trigger) continue;
		// --all has no changed files and selects every suite; a change that selects the whole
		// workspace still triggers only the workflows its files match.
		const every = scope.mode === 'all' && scope.files.length === 0;
		const file =
			every || trigger.paths === null
				? null
				: scope.files.find((candidate) => matchesFilters(trigger.paths, candidate));
		if (!every && trigger.paths !== null && !file) continue;
		const reason = file ? `${file} changed` : scope.reason;
		const gates = new Map();
		for (const step of suite.steps) {
			if (!matchesPlatform(step, platform)) continue;
			if (missingOptionalTools(step, hasTool).length > 0) continue;
			if (!step.gate) {
				plan.push({ suite, step, reason });
				continue;
			}
			const args = trigger.gates.get(step.gate);
			if (!args) throw new Error(`${suite.workflow} has no gate step with id ${step.gate}`);
			if (!gates.has(step.gate))
				gates.set(step.gate, gate(scope, parseArgs(['gate', ...args], {})));
			const result = gates.get(step.gate);
			if (result.run) plan.push({ suite, step, reason: result.reason });
		}
	}
	return plan;
}

/** What a suite leaves to remote CI on `platform`: its `remote` note plus any steps skipped for platform or missing optional tools. */
export function suiteRemoteOnly(
	suite,
	platform = process.platform,
	{ hasTool = hasOptionalTool } = {}
) {
	const skipped = [];
	for (const step of suite.steps) {
		if (!matchesPlatform(step, platform)) {
			const label = Array.isArray(step.platform) ? step.platform.join(', ') : step.platform;
			skipped.push(`${step.run} (${label} only)`);
			continue;
		}
		const absent = missingOptionalTools(step, hasTool);
		if (absent.length > 0) {
			skipped.push(`${step.run} (needs ${absent.join(', ')})`);
		}
	}
	return [suite.remote, ...skipped].filter(Boolean).join('; ');
}

// The tools verify checks for before it runs anything. `chromium` is not one: no `which` finds
// Playwright's browser, so a missing one fails its step.
const TOOLS = {
	cargo: 'cargo',
	cmake: 'cmake',
	initdb: 'initdb',
	openssl: 'openssl',
	pg_dump: 'pg_dump',
	postgres: 'postgres',
	psql: 'psql',
	'softhsm2-util': 'softhsm2-util',
	uv: 'uv',
};

// Environment overrides accepted by `umbel-testkit-pg` (phase 6 step 3, D147): when set, they
// replace PATH lookup and fail closed if the named path is not an executable regular file.
const TOOL_OVERRIDES = {
	initdb: (env) => env.UMBEL_PG_BIN_DIR && join(env.UMBEL_PG_BIN_DIR, 'initdb'),
	pg_dump: (env) => env.UMBEL_PG_BIN_DIR && join(env.UMBEL_PG_BIN_DIR, 'pg_dump'),
	postgres: (env) => env.UMBEL_PG_BIN_DIR && join(env.UMBEL_PG_BIN_DIR, 'postgres'),
	psql: (env) => env.UMBEL_PG_BIN_DIR && join(env.UMBEL_PG_BIN_DIR, 'psql'),
	'softhsm2-util': (env) => env.UMBEL_SOFTHSM2_UTIL || undefined,
};

function isExecutableFile(path, isWindows) {
	try {
		if (!statSync(path).isFile()) return false;
		if (!isWindows) accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** The tools a plan's steps need, each with the workflows that need it: a step's own, or its suite's. */
export function plannedTools(plan) {
	const needed = new Map();
	for (const { suite, step } of plan)
		for (const tool of step.tools ?? suite.tools)
			needed.set(tool, [...new Set([...(needed.get(tool) ?? []), suite.workflow])]);
	return needed;
}

const SHELL_META = /[&|;<>"'`$%^*?[\]{}()!\r\n]/;
const UNQUOTED_SHELL_META = /[&|;<>(){}$`*?[\]~#!]/;
const DOUBLE_QUOTE_EXPAND = /[$`]/;
const DOUBLE_QUOTE_ESCAPABLE = new Set(['$', '`', '"', '\\']);
// Executables that exist as native binaries on Windows (never `.cmd`/`.bat` shims such as
// `pnpm` or `npx`, which ENOENT under `shell: false`) and can launch directly via `execFile`.
const DIRECT_EXECUTABLES = new Set([
	'cargo',
	'cmake',
	'ctest',
	'git',
	'node',
	'rustc',
	'rustup',
	'uv',
]);

/**
 * Parses a single simple POSIX-quoted command into `{ file, args, hasSingleQuotes }`, or returns
 * `null` when the command uses shell features that require a shell (operators, pipelines,
 * redirects, expansions, globs, comments, line breaks, or unclosed quotes).
 */
function parsePosixSimpleCommand(run) {
	if (typeof run !== 'string' || run.includes('\r') || run.includes('\n')) return null;
	const tokens = [];
	let current = '';
	let quote = null;
	let hasToken = false;
	let hasSingleQuotes = false;

	for (let i = 0; i < run.length; i++) {
		const ch = run[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = null;
				continue;
			}
			if (ch === '\\') {
				if (i + 1 >= run.length) return null;
				const next = run[i + 1];
				if (DOUBLE_QUOTE_ESCAPABLE.has(next)) {
					current += next;
					i += 1;
				} else {
					current += '\\';
				}
				continue;
			}
			if (DOUBLE_QUOTE_EXPAND.test(ch)) return null;
			current += ch;
			continue;
		}
		if (ch === ' ' || ch === '\t') {
			if (hasToken) {
				tokens.push(current);
				current = '';
				hasToken = false;
			}
			continue;
		}
		if (ch === "'") {
			quote = "'";
			hasToken = true;
			hasSingleQuotes = true;
			continue;
		}
		if (ch === '"') {
			quote = '"';
			hasToken = true;
			continue;
		}
		if (ch === '\\') {
			if (i + 1 >= run.length) return null;
			current += run[++i];
			hasToken = true;
			continue;
		}
		if (UNQUOTED_SHELL_META.test(ch)) return null;
		current += ch;
		hasToken = true;
	}

	if (quote !== null) return null;
	if (hasToken) tokens.push(current);
	if (tokens.length === 0) return null;
	return { file: tokens[0], args: tokens.slice(1), hasSingleQuotes };
}

/**
 * How a verify step is launched.
 *
 * - On Windows, `cargo fmt --all ...` passes every workspace file to `rustfmt` on one command line
 *   and hits the OS command-line limit (os error 206) in large workspaces such as Umbel (#1636).
 *   Expand it into one `cargo fmt -p <crate> ...` call per workspace member from `cargo metadata`.
 * - On Windows, a leading `bash <script> [args...]` step resolves a non-WSL `bash.exe` (such as
 *   Git Bash) so `cmd.exe` does not invoke `System32\bash.exe` (the WSL relay) when it precedes
 *   Git Bash on PATH (#2171). Simple `bash <args...>` invocations launch `bash.exe` directly via
 *   `execFileSync` (avoiding `cmd.exe` metacharacter parsing on the resolved path); compound shell
 *   lines quote the resolved executable for `cmd.exe`.
 * - Simple POSIX single-quoted invocations of direct native executables (`cargo`, `cmake`,
 *   `ctest`, `git`, `node`, `rustc`, `rustup`, `uv`) parse into direct `execFile` argv on all
 *   platforms so Windows `cmd.exe` never receives POSIX single quotes as literals or strips inner
 *   double quotes (#5247), while Windows `.cmd`/`.bat` shims (`pnpm`, `npx`) and compound shell
 *   commands stay on the shell path.
 */
export function stepExecution(
	run,
	{
		platform = process.platform,
		bash = bashCommand,
		cwd = root,
		workspaceCrates = cargoWorkspaceCrates,
	} = {}
) {
	if (platform === 'win32' && /^cargo\s+fmt\b/.test(run) && /\s--all(?:\s|$)/.test(run)) {
		const rest = run.replace(/^cargo\s+fmt\b/, '').trim();
		if (!SHELL_META.test(rest)) {
			const args = rest.split(/\s+/).filter((arg) => arg !== '--all');
			const crates = workspaceCrates(cwd);
			if (crates.length === 0) {
				throw new Error(`cargo metadata in ${cwd} reported no workspace crates`);
			}
			return {
				kind: 'execFiles',
				commands: crates.map((crate) => ({ file: 'cargo', args: ['fmt', '-p', crate, ...args] })),
			};
		}
	}
	if (platform === 'win32' && /^bash(?:\s|$)/.test(run)) {
		const file = bash();
		const rest = run.replace(/^bash\b/, '').trim();
		if (!SHELL_META.test(rest)) {
			return { kind: 'execFile', file, args: rest ? rest.split(/\s+/) : [] };
		}
		if (/["%\r\n]/.test(file))
			throw new Error(`Refusing to pass ${JSON.stringify(file)} through cmd.exe`);
		return { kind: 'shell', command: run.replace(/^bash\b/, () => `"${file}"`) };
	}
	const parsed = parsePosixSimpleCommand(run);
	if (parsed?.hasSingleQuotes && DIRECT_EXECUTABLES.has(parsed.file)) {
		// Resolve `node` to the running binary so Windows version-manager `.cmd` shims never ENOENT.
		const file = parsed.file === 'node' ? process.execPath : parsed.file;
		return { kind: 'execFile', file, args: parsed.args };
	}
	return { kind: 'shell', command: run };
}

/** Workspace member package names in `cwd`, from `cargo metadata --no-deps --format-version 1`. */
export function cargoWorkspaceCrates(cwd) {
	const output = execFileSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {
		cwd,
		encoding: 'utf8',
		maxBuffer: 16 * 1024 * 1024,
	});
	const metadata = JSON.parse(output);
	return (metadata.packages ?? []).map((pkg) => pkg.name).sort();
}

/**
 * Checks whether every tool a verify plan needs is available before running anything, failing
 * closed (never skipping) when one is absent.
 */
export function missingTools(
	plan,
	{
		env = process.env,
		isWindows = windows,
		which = (binary) => execFileSync(isWindows ? 'where' : 'which', [binary], { stdio: 'ignore' }),
		executableExists = (path) => isExecutableFile(path, isWindows),
	} = {}
) {
	const needed = new Map([...plannedTools(plan)].filter(([tool]) => TOOLS[tool]));
	const missing = [];
	for (const [tool, workflows] of needed) {
		const override = TOOL_OVERRIDES[tool]?.(env);
		if (override) {
			if (!executableExists(override)) missing.push(`${tool} (for ${workflows.join(', ')})`);
			continue;
		}
		try {
			which(TOOLS[tool]);
		} catch {
			missing.push(`${tool} (for ${workflows.join(', ')})`);
		}
	}
	const bashWorkflows = [
		...new Set(
			plan.filter(({ step }) => /^bash(?:\s|$)/.test(step.run)).map(({ suite }) => suite.workflow)
		),
	];
	if (bashWorkflows.length > 0) {
		try {
			if (isWindows) bashCommand();
			else which('bash');
		} catch {
			missing.push(`bash (for ${bashWorkflows.join(', ')})`);
		}
	}
	return missing;
}

/**
 * `LEFTHOOK=0` turns lefthook off entirely, `lefthook run check` included, which then exits 0
 * having run nothing. Release sets it so Changesets' push skips the git hooks, so the gate drops it.
 */
export function checkEnvironment(all, environment = process.env) {
	const { LEFTHOOK, LEFTHOOK_EXCLUDE, AFD_TIMEOUT_RUN, ...rest } = environment;
	return { ...rest, AFD_SCOPE: all ? 'all' : (environment.AFD_SCOPE ?? '') };
}
function runCheck(all) {
	execFileSync('npx', ['lefthook', 'run', 'check'], {
		cwd: root,
		stdio: 'inherit',
		shell: windows,
		env: checkEnvironment(all),
	});
}

/**
 * Preflights a verify plan's Cargo-invoking steps: runs `rust-sweep` to reclaim stale target
 * artifacts, then refuses to start if any target or build volume is still below
 * `AFD_VERIFY_MIN_DISK_GB` (#2241). Emits diagnostic lines via `onMessage` before throwing so
 * sweep context is never lost on a disk-floor refusal. A `ceiling` (a test's scratch root) stops
 * the Cargo config walk there, so a `~/.cargo/config.toml` above it is not read (#3000).
 */
export function preflightRustVerify(
	plan,
	{
		root: dir = root,
		env = process.env,
		homeDir,
		ceiling,
		statfs,
		minGb,
		onMessage = () => {},
		runSweep = () =>
			sweep(
				defaultTargets(dir, env, {
					...(homeDir !== undefined ? { homeDir } : {}),
					...(ceiling !== undefined ? { ceiling } : {}),
				}),
				{
					days: 3,
					maxGb: 60,
				}
			),
	} = {}
) {
	const messages = [];
	const outputDirs = rustOutputDirsForPlan(plan, {
		root: dir,
		env,
		...(homeDir !== undefined ? { homeDir } : {}),
		...(ceiling !== undefined ? { ceiling } : {}),
	});
	if (outputDirs.length === 0) return messages;
	const emit = (line) => {
		messages.push(line);
		onMessage(line);
	};
	try {
		for (const line of runSweep()) emit(`[verify] rust-sweep: ${line}`);
	} catch (error) {
		emit(`[verify] rust-sweep: ${error.message}`);
	}
	const disk = checkRustDiskFloor(plan, {
		root: dir,
		env,
		...(homeDir !== undefined ? { homeDir } : {}),
		...(ceiling !== undefined ? { ceiling } : {}),
		...(statfs !== undefined ? { statfs } : {}),
		...(minGb !== undefined ? { minGb } : {}),
	});
	if (!disk.ok) throw new Error(formatRustDiskFloorError(disk));
	return messages;
}

const COMMIT_SHA = /^[0-9a-f]{40}$/;

function readGitFile(runGit, ref, file) {
	try {
		return runGit(['show', `${ref}:${file}`]);
	} catch {
		return null;
	}
}

function hasCommit(runGit, commit) {
	try {
		runGit(['cat-file', '-e', `${commit}^{commit}`]);
		return true;
	} catch {
		return false;
	}
}

function resolveCommit(runGit, refs) {
	for (const ref of refs) {
		if (/^0+$/.test(ref)) continue;
		try {
			const sha = runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
			if (COMMIT_SHA.test(sha)) return sha;
		} catch {}
	}
	return null;
}

function isStrictAncestor(runGit, ancestor, descendant) {
	if (ancestor === descendant) return false;
	try {
		runGit(['merge-base', '--is-ancestor', ancestor, descendant]);
		return true;
	} catch {
		return false;
	}
}

/**
 * Reads `file` at `priorHead` (from git) and in the current working tree (regular file only —
 * stricter than `readLanes`, refusing symlinks on purpose). When `priorHead` is absent from git
 * (inside a Loam OS machine, which bundles `head` and `base` with `base`'s ancestry, not an
 * earlier folded `priorHead`), falls back to comparing `BOTCORE_CARRY_BASE` against the resolved
 * base commit once `BOTCORE_CARRY_BASE` is verified to be a strict ancestor of it; `main`'s
 * `verify-record-check.mjs` still reads `priorHead` and `HEAD` directly from the slot's git.
 * Returns null on any failure so carry checks fail closed.
 */
export function carryFileReader(
	runGit,
	dir,
	priorHead,
	{ env = process.env, bases = DEFAULT_BASES } = {}
) {
	let mode = null;
	let priorBase = null;
	let currentBase = null;
	const resolveMode = () => {
		if (mode !== null) return mode;
		if (hasCommit(runGit, priorHead)) {
			mode = 'head';
			return mode;
		}
		const candidate = env?.BOTCORE_CARRY_BASE;
		if (typeof candidate === 'string' && COMMIT_SHA.test(candidate)) {
			const base = resolveCommit(runGit, bases);
			if (base && isStrictAncestor(runGit, candidate, base)) {
				priorBase = candidate;
				currentBase = base;
				mode = 'base';
				return mode;
			}
		}
		mode = 'none';
		return mode;
	};
	return (side, file) => {
		const active = resolveMode();
		if (active === 'head') {
			if (side === 'prior') return readGitFile(runGit, priorHead, file);
			if (side === 'current') {
				try {
					const target = join(dir, file);
					if (!lstatSync(target).isFile()) return null;
					return readFileSync(target, 'utf8');
				} catch {
					return null;
				}
			}
			return null;
		}
		if (active === 'base') {
			if (side === 'prior') return readGitFile(runGit, priorBase, file);
			if (side === 'current') return readGitFile(runGit, currentBase, file);
			return null;
		}
		return null;
	};
}

async function verify(scope, options) {
	const planned = planSuites(scope, { root });
	const { plan, carried, blocker } = options.carryFrom
		? splitPlan(planned, options.moved, (suite) => readSuiteTrigger(root, suite), {
				readFile: carryFileReader(gitQuiet, root, options.carryFrom, { bases: options.bases }),
			})
		: { plan: planned, carried: [], blocker: null };
	console.error(`[verify] check (ci.yml): ${describeRun(scope, scope.affected)}`);
	let workflow = null;
	for (const { suite, step, reason } of plan) {
		if (suite.workflow !== workflow) {
			workflow = suite.workflow;
			console.error(`[verify] ${workflow} (${reason})`);
			const remote = suiteRemoteOnly(suite);
			if (remote) console.error(`           remote only: ${remote}`);
		}
		console.error(`           ${step.cwd ? `(${step.cwd}) ` : ''}${step.run}`);
	}
	if (planned.length === 0) console.error('[verify] no path-filtered workflow is triggered');
	if (options.carryFrom) {
		const files = `${options.moved.length} file${options.moved.length === 1 ? '' : 's'}`;
		if (blocker) console.error(`[verify] nothing carried from ${options.carryFrom}: ${blocker}`);
		else console.error(`[verify] ${files} moved since ${options.carryFrom} passed`);
		for (const { workflow, steps } of carried)
			console.error(
				`[verify] ${workflow} carried from ${options.carryFrom}: no moved file reaches it (${steps.length} step${steps.length === 1 ? '' : 's'})`
			);
	}
	if (options.list) return;
	let activeChild = null;
	const onChild = (child) => {
		activeChild = child;
	};
	// Guard before preflight so a signal or early exit 0 during tool checks or rust-sweep cannot pass.
	const guard = failUnlessReported({
		onSignal: (signal) => stopVerifyChild(activeChild, signal),
	});
	const missing = missingTools(plan);
	if (missing.length > 0) throw new Error(`missing tools: ${missing.join('; ')}`);
	preflightRustVerify(plan, { root, onMessage: (line) => console.error(line) });

	const before = currentIdentity(git);
	const steps = verifySteps(plan, options);
	const runs = startRun({
		...runsLocation(),
		identity: before,
		tree: workingTree(root),
		scope: { mode: scope.mode, packages: scope.affected },
		options: { ...options, defaultBase: options.bases === DEFAULT_BASES },
		steps,
		warn: (line) => console.error(`[verify] ${line}`),
	});
	guard.attachRuns(runs);
	// Consume AFD_VERIFY_RUN_ID so child steps, tooling tests and nested verify calls never
	// inherit the parent run's id.
	delete process.env[RUN_ID_ENV];
	let results;
	try {
		results = await runRecorded({
			steps,
			execute: (step) =>
				executeStep(step, {
					onChild,
					isInterrupted: guard.interrupted,
					retryFailed: options.retryFailed,
				}),
			runs,
			keepGoing: options.keepGoing,
			retryFailed: options.retryFailed,
			retryTimeouts: (files) =>
				retryFiles(files, undefined, {
					launch: (args, opts) => {
						const signal = guard.interrupted();
						if (signal) throw Object.assign(new Error('verify stopped'), { signal });
						return windows
							? spawnStep(windowsCommandLine('pnpm', args), null, { ...opts, shell: true, onChild })
							: spawnStep('pnpm', args, { ...opts, onChild });
					},
				}),
			interrupted: guard.interrupted,
			treeAtEnd: () => workingTree(root),
			report: async (ran) => {
				await writeSummary(summaryLines(ran));
				guard.reported();
			},
		});
	} finally {
		if (runs.file) writeStderrBestEffort(`[verify] run ${runs.id} recorded in ${runs.file}`);
	}
	if (results.length < steps.length || results.some((result) => !result.ok))
		throw Object.assign(new Error('verify failed'), { status: 1 });
	// The record lets pre-push accept this exact commit without running its checks again.
	const { record: passed, reason } = buildRecord({
		before,
		after: currentIdentity(git),
		results,
		scope: scope.mode,
		defaultBase: options.bases === DEFAULT_BASES,
		carry: options.carryFrom
			? {
					priorHead: options.carryFrom,
					moved: options.moved,
					carried: carriedSteps(carried),
				}
			: null,
	});
	if (passed) {
		writeRecord(recordPath(git, root), passed);
		console.error(`[verify] recorded the pass for ${passed.head}; pre-push will accept it`);
	} else console.error(`[verify] no record for pre-push: ${reason}`);
}

/** Where this repository's verify runs are recorded on this machine (scripts/verify-runs.mjs). */
function runsLocation() {
	let url = '';
	try {
		url = git(['remote', 'get-url', 'origin']);
	} catch {}
	const repository = repositoryOf(url);
	if (!repository) return { folder: null, reason: 'origin names no GitHub repository' };
	return { folder: runsFolder(repository) };
}

/** The carried suites' steps as the record names them, each with its workflow. */
export function carriedSteps(carried) {
	return carried.flatMap(({ workflow, steps }) =>
		verifySteps(steps, { skipCheck: true }).map(({ name }) => ({ name, workflow }))
	);
}

/**
 * The steps verify runs, in order, as its run record names them: `pnpm check` first (the hook
 * group `check`, standing in for ci.yml's quality gate), then each planned suite step.
 */
export function verifySteps(plan, { skipCheck = false, all = false } = {}) {
	const steps = [];
	if (!skipCheck)
		steps.push({
			name: 'check (ci.yml)',
			workflow: CHECK.workflow,
			run: CHECK.run,
			origin: CHECK.origin,
			group: 'check',
			all,
		});
	for (const { suite, step } of plan)
		steps.push({
			name: `${suite.workflow}: ${step.run}`,
			workflow: suite.workflow,
			run: step.run,
			cwd: step.cwd,
			origin: step.origin,
		});
	return steps;
}

async function executeStep(
	step,
	{ onChild = () => {}, isInterrupted = () => null, retryFailed } = {}
) {
	if (step.group) return runCheckGroup(step.all, { onChild, retryFailed });
	console.error(`\n[verify] ${step.name}`);
	const cwd = join(root, step.cwd ?? '.');
	const exec = stepExecution(step.run, { cwd });
	if (exec.kind === 'execFile') await spawnStep(exec.file, exec.args, { cwd, onChild });
	else if (exec.kind === 'execFiles') {
		for (const cmd of exec.commands) {
			if (isInterrupted()) break;
			await spawnStep(cmd.file, cmd.args, { cwd, onChild });
		}
	} else await spawnStep(exec.command, null, { cwd, shell: true, onChild });
}

/**
 * `lefthook run check` with its output passed through, and what its closing summary says of
 * each of the group's commands in lefthook.yml.
 */
async function runCheckGroup(all, { onChild, retryFailed }) {
	const commands = groupCommands(readFileSync(join(root, 'lefthook.yml'), 'utf8'), 'check');
	const env = checkEnvironment(all);
	// The factory's explicit whole-step retry is a separate mode. Never stack retries.
	const run = !retryFailed && commands.includes('test') ? localTimeoutRun(env) : null;
	try {
		const group = await runGroup('npx', ['lefthook', 'run', 'check'], {
			cwd: root,
			shell: windows,
			env: run?.env ?? env,
			commands,
			onChild,
		});
		if (run) group.timeoutFiles = run.files();
		return group;
	} catch (error) {
		// Another command may have failed after the package tests deferred a file.
		// Keep the original failure even when no complete test report exists.
		if (run && error.group) {
			try {
				error.group.timeoutFiles = run.files();
			} catch {}
		}
		throw error;
	} finally {
		run?.close();
	}
}

/** Grade the coverage the scope's test run wrote (scripts/check-coverage-ratchets.mjs). */
function runRatchets(scope) {
	const paths = ratchetPaths(scope, readWorkspace(root));
	if (!paths) {
		console.error('[affected] ratchets: no packages tested, so no coverage to grade');
		return;
	}
	console.error(`[affected] ratchets: ${paths.length === 0 ? 'every unit' : paths.join(', ')}`);
	execFileSync(process.execPath, [join(root, 'scripts/check-coverage-ratchets.mjs'), ...paths], {
		cwd: root,
		stdio: 'inherit',
	});
}

/** Staged paths that trigger pre-commit `typecheck` outside a merge. */
const PRE_COMMIT_TS_FILE = /\.(?:[cm]?ts|tsx)$|(?:^|[\\/])tsconfig[^\\/]*\.json$/;

/**
 * Resolves the scope for `lefthook`'s pre-commit `typecheck` hook. Outside a merge, only staged
 * TypeScript files (`.ts`, `.tsx`, `.mts`, `.cts`, including `.d.*` declarations) and
 * `tsconfig*.json` files trigger typecheck (retaining the ordinary commit filter). During an open
 * merge (`MERGE_HEAD` exists):
 * - Ancestry is checked only against the first resolvable configured base (`origin/main`, else
 *   `main`), matching `mergeBase` in `scope.mjs` so an unpublished local `main` never masks
 *   `origin/main`.
 * - When `MERGE_HEAD` is an ancestor of that base, it has already passed CI, so all staged files
 *   differing from `MERGE_HEAD` (any extension) are scoped — a `scripts/`-only branch no longer
 *   typechecks every package `origin/main` changed, while a branch with committed TS edits still
 *   typechecks even when `origin/main` changed only `tsconfig.json` (#3228).
 * - Whenever packages are still selected during any open merge, `buildFirst` is true so stale
 *   `dist/` from the merged side is built before `typecheck` runs.
 */
export function resolvePreCommitScope({
	root: dir = root,
	all = false,
	bases = DEFAULT_BASES,
	files,
	git: runGit = git,
} = {}) {
	const rev = (ref) => {
		try {
			return runGit(['rev-parse', '-q', '--verify', `${ref}^{commit}`]).trim();
		} catch {
			return null;
		}
	};
	const mergeHead = rev('MERGE_HEAD');
	if (!mergeHead) {
		const tsFiles = Array.isArray(files)
			? files.filter((file) => PRE_COMMIT_TS_FILE.test(file))
			: files;
		return {
			scope: resolveScope({ root: dir, all, bases, files: tsFiles, git: runGit }),
			mergeHead: null,
			mergeOfBase: false,
			buildFirst: false,
		};
	}
	const baseRef = bases.find((ref) => rev(ref) !== null);
	let mergeOfBase = false;
	if (baseRef) {
		try {
			runGit(['merge-base', '--is-ancestor', mergeHead, baseRef]);
			mergeOfBase = true;
		} catch {
			mergeOfBase = false;
		}
	}
	if (mergeOfBase) {
		const mergeFiles = runGit(['diff', '--cached', '--name-only', '--no-renames', 'MERGE_HEAD'])
			.split('\n')
			.filter(Boolean)
			.map(gitPath);
		const scope = resolveScope({
			root: dir,
			all,
			bases,
			files: mergeFiles,
			filesBase: 'MERGE_HEAD',
			git: runGit,
		});
		return { scope, mergeHead, mergeOfBase: true, buildFirst: true };
	}
	const scope = resolveScope({ root: dir, all, bases, files, git: runGit });
	return { scope, mergeHead, mergeOfBase: false, buildFirst: true };
}

function lockfileStaged(runGit) {
	try {
		runGit(['diff', '--cached', '--quiet', 'HEAD', '--', 'pnpm-lock.yaml']);
		return false;
	} catch {
		return true;
	}
}

/**
 * The environment a scope's `script` runs in. Tests run without Vitest's on-disk module cache
 * (`fsModuleCache`, at `node_modules/.vitest-cache`): a test run beside a build of its
 * dependencies can store a failed resolution there, which then fails every later run for a
 * reason its output does not name (#3453). A config that sets the option, or a caller that sets
 * `VITEST_FS_MODULE_CACHE`, still decides. Only this step is covered (`pnpm check` and `ci.yml`):
 * a workflow suite that runs `vitest` itself, such as Loam's, still uses the cache.
 * For shared local tests, vitest-workers.mjs keeps each package’s ceiling within the CPU budget.
 */
export function scriptEnvironment(
	script,
	environment = process.env,
	cpus = availableParallelism(),
	scope
) {
	if (script !== 'test') return environment;
	const env = { VITEST_FS_MODULE_CACHE: '0', ...environment };
	if (env.AFD_SHARED_MACHINE !== '1' || env.CI || env.VITEST_MAX_WORKERS !== undefined) return env;

	// pnpm defaults to four slots. Only count packages this run sends to pnpm.
	const slots = concurrencyOf(env.AFD_WORKSPACE_CONCURRENCY) ?? 4;
	let parallel = slots;
	if (scope && scope.mode !== 'all') {
		const lane = leftToLanes(scope);
		const count = scope.affected.filter((name) => !lane.has(name)).length;
		if (count) parallel = Math.min(slots, count);
	}
	const workers = Math.max(1, Math.floor(cpus / (3 * parallel)));
	env.VITEST_MAX_WORKERS = String(workers);
	if (workers > 1) {
		// Only pnpm's children know their package name. Clamp before Vitest reads its environment.
		const preload = new URL('./vitest-workers.mjs', import.meta.url);
		env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${preload.href}`].filter(Boolean).join(' ');
	}
	return env;
}

/**
 * Runs a workspace package script over `scope`, honoring pre-commit merge pre-build and lockfile
 * failure hints (#3228). Injectable `runPnpm` / `runGit` / `log` keep the entry point testable.
 */
export function runAffectedScript({
	scope,
	script,
	options = {},
	preCommit = null,
	root: dir = root,
	git: runGit = git,
	runPnpm = (args) =>
		execFileSync('pnpm', args, {
			cwd: dir,
			stdio: 'inherit',
			shell: windows,
			env: scriptEnvironment(script, process.env, availableParallelism(), scope),
		}),
	log = (line) => console.error(line),
}) {
	const args = pnpmArgs(scope, script, options);
	const selected = script === 'build' ? scope.build : scope.affected;
	if (preCommit?.mergeOfBase && !args) {
		log(
			`[affected] ${script} (merge of ${preCommit.mergeHead.slice(0, 12)}): no packages affected beyond MERGE_HEAD`
		);
		return false;
	}
	log(`[affected] ${script}: ${describeRun(scope, selected)}`);
	if (!args) return false;
	try {
		if (preCommit?.buildFirst && script === 'typecheck') {
			const buildArgs = pnpmArgs(scope, 'build', {
				noBail: options.noBail,
				concurrency: options.concurrency,
			});
			if (buildArgs) {
				log(`[affected] build (merge dependencies): ${describeRun(scope, scope.build)}`);
				runPnpm(buildArgs);
			}
		}
		runPnpm(args);
	} catch (error) {
		if (preCommit?.mergeHead && lockfileStaged(runGit)) {
			log(
				'[affected] pnpm-lock.yaml changed in this merge: run pnpm install --frozen-lockfile first'
			);
		}
		throw error;
	}
	return true;
}

async function main(argv) {
	const options = parseArgs(argv);
	// The lefthook steps diff the branch themselves; a narrower --files scope would disagree.
	if (
		(options.files || options.preCommit) &&
		(options.command === 'check' || (options.command === 'verify' && !options.list))
	)
		throw new Error(
			`${options.command} uses the branch diff; --files is for list, run, gate and verify --list`
		);
	const preCommit = options.preCommit
		? resolvePreCommitScope({
				root,
				all: options.all,
				bases: options.bases,
				files: options.files,
				git,
			})
		: null;
	const scope = preCommit
		? preCommit.scope
		: resolveScope({
				root,
				all: options.all,
				bases: options.bases,
				files: options.files,
			});
	switch (options.command) {
		case 'list': {
			if (!options.json) {
				console.log(describe(scope, scope.affected));
				if (scope.mode === 'affected')
					for (const name of scope.changed)
						console.log(`  ${name}: ${scope.reasons.get(name) ?? scope.reason}`);
				return;
			}
			const { reasons, ...rest } = scope;
			console.log(JSON.stringify({ ...rest, reasons: Object.fromEntries(reasons) }, null, '\t'));
			return;
		}
		case 'run': {
			const [script] = options.positional;
			if (!script) throw new Error('run needs a package script name');
			if (
				script === 'test' &&
				process.env.CI === undefined &&
				process.env.AFD_STRICT_TESTS !== '1' &&
				process.env.AFD_TIMEOUT_RUN
			) {
				console.error(`[affected] test: ${describeRun(scope, scope.affected)}`);
				const lane = leftToLanes(scope);
				const selected = readWorkspace(root).filter(
					(pkg) => scope.affected.includes(pkg.name) && !lane.has(pkg.name)
				);
				runWorkspaceTests(
					root,
					selected,
					options,
					scriptEnvironment(script, process.env, availableParallelism(), scope)
				);
			} else if (!runAffectedScript({ scope, script, options, preCommit })) return;
			// The coverage floors live in the ratchets config, not in Vitest's thresholds, so the
			// run that wrote the reports grades them, over the same scope (#2831).
			if (script === 'test' && options.passthrough.includes('--coverage')) runRatchets(scope);
			return;
		}
		case 'ratchets':
			runRatchets(scope);
			return;
		case 'gate': {
			if (options.packages.length + options.paths.length + options.lanes.length === 0)
				throw new Error('gate needs a --package, a --path or a --lane');
			const result = gate(scope, options);
			console.log(`run=${result.run}: ${result.reason}`);
			if (process.env.GITHUB_OUTPUT)
				appendFileSync(process.env.GITHUB_OUTPUT, `run=${result.run}\n`);
			return;
		}
		case 'trigger': {
			const [workflow] = options.positional;
			if (!/^[\w.-]+\.ya?ml$/.test(workflow ?? ''))
				throw new Error('trigger needs a workflow file name, such as rust.yml');
			const trigger = readSuiteTrigger(root, { workflow });
			if (!trigger) throw new Error(`${workflow} has no pull_request trigger`);
			const result = workflowTrigger(scope, trigger);
			console.log(`run=${result.run}: ${result.reason}`);
			if (process.env.GITHUB_OUTPUT)
				appendFileSync(process.env.GITHUB_OUTPUT, `run=${result.run}\n`);
			return;
		}
		case 'check': {
			console.error(`[affected] check: ${describeRun(scope, scope.affected)}`);
			runCheck(options.all);
			return;
		}
		case 'verify':
			await verify(scope, options);
			return;
		default:
			throw new Error('expected list, run, ratchets, gate, trigger, check or verify');
	}
}

function isEntry() {
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

// Awaited at the top level, never left to a `.catch()`: Node ends a process whose event loop is
// empty, and a `main` still pending would then exit 0 having run nothing. A top-level await that
// never settles exits 13 instead. This closes one way a validate step could read as passed with
// only the plan printed (#3475); `verify`'s own guard (`failUnlessReported`) covers the others
// inside this process.
if (process.argv[1] && isEntry()) {
	try {
		await main(process.argv.slice(2));
	} catch (error) {
		if (error.status === undefined) writeStderrBestEffort(`affected: ${error.message}`);
		process.exitCode = error.status || 1;
	}
}
