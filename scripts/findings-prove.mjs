/**
 * `node scripts/findings.mjs prove`: proves that a check added for a finding fails on the state the
 * reviewer read, without touching the session's working tree (lushly-dev/afd#3181).
 *
 * For each reviewed tree it makes a temporary worktree, marked for Botcore's `disk-remove-proof`,
 * installs its dependencies, builds what `pnpm verify` would build for the check's files, adds the
 * check (the test files as they are now, the cases of a Rust test module applied to the reviewed
 * file apart from the fix, or a named command), runs it as `pnpm verify` would run it, reads the
 * failing tests with Botcore core's reader, and has Botcore remove the worktree. All of a tree's
 * findings whose tests belong to one check are proven in one run. Each run is a line in the
 * proof's own record on the machine (docs/operations/findings-proof.md), and each finding's
 * `proof` slot names that line.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
	appendFileSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
	writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, posix, resolve, sep, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readWorkspace } from './affected/workspace.mjs';
import {
	checkPath,
	currentBranch,
	REFUSED,
	readState,
	recordPath,
	USAGE_ERROR,
	withLock,
} from './findings.mjs';
import { checkFor, suitesOf } from './findings-checks.mjs';
import { ensureNewerMtimes, overlayCppJob, runCppGroup } from './findings-cpp.mjs';
import {
	belongsTo,
	bounded,
	cargoCasesRun,
	caseTitle,
	classifyFailure,
	commandFolders,
	commandPaths,
	commandResult,
	gitPath,
	loadFailure,
	namesFile,
	pytestErrors,
	ranNoTest,
	rustOwn,
	slashed,
	wasThere,
} from './findings-prove-classify.mjs';
import {
	declaresTestFile,
	fileCases,
	moduleCases,
	parentFiles,
	spliceTests,
	testModule,
} from './findings-rust.mjs';
import { toolCommand, windowsCommandLine } from './release/exec-tool.mjs';

export {
	belongsTo,
	cargoCasesRun,
	caseTitle,
	classifyFailure,
	commandPaths,
	commandResult,
	loadFailure,
	namesFile,
	pytestErrors,
	rustOwn,
	slashed,
	wasThere,
};

/** The version of a line in the proof's record (docs/operations/findings-proof.md). */
export const PROOF_VERSION = 1;
/** The exit code when every proof ran and at least one result is not `failed-as-expected`. */
export const NOT_PROVEN = 4;
/** The exit code when every proof failed as expected but Botcore left a proof's worktree. */
export const LEFT = 5;
/** Overrides the folder of the proof's record. */
export const STATE_ENV = 'BOTCORE_PROOF_STATE';
/** Overrides the folder the proof's worktrees are made in. */
export const ROOT_ENV = 'AFD_PROOF_ROOT';
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const PROVE_USAGE = `  node scripts/findings.mjs prove [--finding <id,id>] [--with <path,path>] [--json]
  node scripts/findings.mjs prove (--commit <rev> | --tree <id>) (--tests <path,path> | --command <command>)
      [--with <path,path>] [--json]`;

const list = (words) => words.join(', ');
const short = (id) => id.slice(0, 12);
const withoutKeys = (object, keys) =>
	Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));

// ---------------------------------------------------------------------------------------------
// Where the proof keeps its record, and what a line holds.

/** Botcore's state folder for proofs: beside its gate-outcome folder, never inside it. */
export function proofStateDir(env = process.env, platform = process.platform, home = homedir()) {
	if (env[STATE_ENV]) return env[STATE_ENV];
	const base =
		platform === 'win32'
			? env.LOCALAPPDATA || join(home, 'AppData', 'Local')
			: env.XDG_STATE_HOME || join(home, '.local', 'state');
	return join(base, 'botcore', 'proofs');
}

const PART = /^[a-z0-9_][a-z0-9._-]{0,99}$/;

/** `owner/name` of a GitHub remote URL, lower case, or null. */
export function repositoryOf(url) {
	const match = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
	if (!match) return null;
	const [owner, name] = [match[1].toLowerCase(), match[2].toLowerCase()];
	return PART.test(owner) && PART.test(name) && !owner.endsWith('.') && !name.endsWith('.')
		? `${owner}/${name}`
		: null;
}

/** The record file for a repository: `<state>/<owner>/<name>/proofs.jsonl`. */
export const proofRecordPath = (state, repository) =>
	join(state, ...repository.split('/'), 'proofs.jsonl');

/** Each proof line of a record file, oldest first; lines it cannot read are skipped. */
export function readProofs(file) {
	if (!existsSync(file)) return [];
	return readFileSync(file, 'utf8')
		.split('\n')
		.filter((line) => line.trim() !== '')
		.flatMap((line) => {
			try {
				const entry = JSON.parse(line);
				return entry.v === PROOF_VERSION && entry.type === 'proof' ? [entry] : [];
			} catch {
				return [];
			}
		});
}

// ---------------------------------------------------------------------------------------------
// Running things.

/** Variables that would point a step at the session's checkout or environments. */
const SESSION_ONLY = new Set(['NODE_TEST_CONTEXT', 'UV_PROJECT_ENVIRONMENT', 'VIRTUAL_ENV']);

/**
 * The environment a proof's steps run in: none of a hook's GIT_ variables, which could name the
 * session's index or repository, no test context and no Python environment of the session's.
 */
export function stepEnvironment(env = process.env) {
	return Object.fromEntries(
		Object.entries(env).filter(([name]) => !name.startsWith('GIT_') && !SESSION_ONLY.has(name))
	);
}

// `clock`: the clockWatch of the tree being proven.
const state = { child: null, interrupted: null, clock: null };

/**
 * A watch on the wall clock against a monotonic one for a tree's proof. Each `sample()` reads how
 * far the wall clock is ahead of the monotonic one; between two readings, a drop beyond what a
 * slew can do (0.6% of the interval: macOS slews by at most 5 ms a second, plus room for the two
 * clocks' rate difference) is added to a running excess, which a rise pays back but never below
 * zero. An excess over 50 ms is a step back. `behind()` samples and returns the largest excess, or
 * 0. A slew at up to 5 ms a second never trips it while readings come each second; small steps
 * back add up; a step forward then back trips it as a step back alone would.
 *
 * A step back (during a build, between steps, in a stamping wait, after a step forward) leaves
 * make comparing sources and objects across it, so a verdict could rest on a stale build
 * (#3414). It is sampled each second through the proof (when the event loop is free), at each
 * step's exit, before each stamp and after each group; a drop of more than 50 ms across a gap of
 * over 5 s (a blocked event loop) counts as a step back too, since it may be one. Not seen: a step
 * back within 50 ms plus 0.6% of the time between two samples (about 56 ms at one a second), and
 * two steps between samples that net to no step back (forward, then back by less: #3442). Each
 * reading takes the wall clock between two monotonic reads and is taken again when they are more
 * than 5 ms apart; after five wide tries it is skipped.
 */
export function clockWatch({ now = Date.now, elapsed = () => performance.now() } = {}) {
	// A reading whose monotonic reads stay more than 5 ms apart is inconclusive: null.
	const read = () => {
		for (let tries = 0; tries < 5; tries++) {
			const before = elapsed();
			const wall = now();
			const after = elapsed();
			if (after - before <= 5)
				return { ahead: wall - (before + after) / 2, at: (before + after) / 2 };
		}
		return null;
	};
	let last = null;
	let excess = 0;
	let seen = 0;
	const sample = () => {
		const reading = read();
		if (!reading) return;
		if (last) {
			const drop = last.ahead - reading.ahead;
			const gap = reading.at - last.at;
			excess = Math.max(0, excess + drop - gap * SLEW);
			if (excess > 50) seen = Math.max(seen, excess);
			// Over a gap of more than 5 s a drop could be a slew or a step back: it is not trusted.
			if (gap > LONG_GAP_MS && drop > 50) seen = Math.max(seen, drop);
		}
		last = reading;
	};
	/** The largest step back any sample saw (one is taken now), or 0. */
	const behind = () => {
		sample();
		return seen;
	};
	sample();
	return { sample, behind };
}

/** The share of an interval a slew may take back: macOS's 5 ms a second, and room for drift. */
const SLEW = 0.006;

/** How often clockWatch is sampled during a proof. */
export const CLOCK_SAMPLE_MS = 1000;

/** A gap between clockWatch readings longer than this cannot tell a drop's slew from a step. */
export const LONG_GAP_MS = 5000;

/** Calls `sample` each `ms` until the returned function is called, without holding the process open. */
function intervalTicker(sample, ms) {
	const ticks = setInterval(sample, ms);
	ticks.unref?.();
	return () => clearInterval(ticks);
}

/**
 * Stamps `paths` past `since` with #3410's ensureNewerMtimes, which waits for the next second
 * (`sleep`, a test's stand-in) and stops for an interrupt.
 */
function stamp(worktree, paths, since, { sleep }) {
	state.clock?.sample();
	return ensureNewerMtimes(worktree, paths, since, {
		sleep,
		interrupted: () => state.interrupted,
	});
}

/**
 * How `runStep` starts a step on `platform`: `{ command, args, shell }`.
 * On Windows, `.cmd` shims (`pnpm`, `npm`, `npx`, etc., or explicit `.cmd`/`.bat` paths) must run
 * through cmd.exe (`shell: true`) with quoted arguments via `windowsCommandLine` rather than
 * `spawn(file, args)`, which fails with ENOENT/EINVAL.
 */
export function stepSpawnSpec(step, platform = process.platform, exists = existsSync) {
	if (step.shell) return { command: step.shell, args: null, shell: true };
	const args = step.args ?? [];
	if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(step.file))
		return { command: windowsCommandLine(step.file, args), args: null, shell: true };
	const { file, shell } = toolCommand(step.file, platform, exists);
	if (shell) return { command: windowsCommandLine(file, args), args: null, shell: true };
	return { command: file, args, shell: false };
}

/** The system `taskkill.exe` on Windows, matching `tarCommand` in `scripts/release/exec-tool.mjs`. */
export function taskkillCommand(platform = process.platform, environment = process.env) {
	if (platform !== 'win32') return null;
	const root = environment.SystemRoot ?? environment.windir;
	return root ? win32.join(root, 'System32', 'taskkill.exe') : 'taskkill.exe';
}

/** Runs one step with its output to `log`; resolves `{ code, error }`, never rejects. */
export function runStep(step, { cwd, env, log }) {
	if (state.interrupted) return Promise.resolve({ code: null, error: state.interrupted });
	return new Promise((done) => {
		const fd = openSync(log, 'a');
		writeSync(fd, `$ ${step.label}\n`);
		const options = {
			cwd,
			env,
			stdio: ['ignore', fd, fd],
			detached: process.platform !== 'win32',
		};
		let child;
		try {
			const spec = stepSpawnSpec(step);
			child = spec.shell
				? spawn(spec.command, { ...options, shell: true })
				: spawn(spec.command, spec.args, options);
		} catch (error) {
			closeSync(fd);
			done({ code: null, error });
			return;
		}
		state.child = child;
		let settled = false;
		const finish = (result) => {
			if (settled) return;
			settled = true;
			state.child = null;
			state.clock?.sample();
			closeSync(fd);
			done(result);
		};
		child.on('error', (error) => finish({ code: null, error }));
		child.on('close', (code, signal) => finish({ code: code ?? (signal ? 128 : 1), signal }));
	});
}

/**
 * Stops a running step and every process it spawned.
 * On POSIX, steps run in their own process group (`detached: true`), so `-pid` signals the whole
 * group. On Windows, `child.kill()` only ends `cmd.exe` and leaves its children running with their
 * working directory inside the proof's worktree, so `taskkill /T /F /PID <pid>` terminates the
 * whole tree synchronously before cleanup runs.
 */
export function stopProcessTree(
	child,
	signal,
	{
		platform = process.platform,
		env = process.env,
		runSync = spawnSync,
		killGroup = (pid, sig) => process.kill(-pid, sig),
	} = {}
) {
	if (!child?.pid) return;
	if (platform === 'win32') {
		let killed = false;
		try {
			const res = runSync(taskkillCommand(platform, env), ['/T', '/F', '/PID', String(child.pid)], {
				stdio: 'ignore',
				timeout: 15_000,
				windowsHide: true,
			});
			killed = !res?.error && res?.status === 0;
		} catch {}
		if (!killed) {
			try {
				child.kill(signal);
			} catch {}
		}
		return;
	}
	try {
		killGroup(child.pid, signal);
	} catch {}
}

function stopChild(signal) {
	stopProcessTree(state.child, signal);
}

/**
 * Calls the checkout's own Botcore: `uv run --project endpoints/botcore botcore <args>`, in a
 * Python environment of the proof's own (`environment`), so the session's `.venv` is never synced.
 * `input` goes to its standard input; `extra` adds variables (a test's own disk settings).
 */
export function botcoreFrom(root, environment, extra = {}) {
	return (args, { input } = {}) =>
		new Promise((done) => {
			const child = spawn(
				'uv',
				[
					'run',
					'--frozen',
					'--quiet',
					'--project',
					join(root, 'endpoints/botcore'),
					'botcore',
					...args,
				],
				{
					cwd: root,
					env: { ...stepEnvironment(), ...extra, UV_PROJECT_ENVIRONMENT: environment },
					stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
				}
			);
			// A reader that exits before reading all of it closes the pipe; its answer says why.
			child.stdin?.on('error', () => {});
			child.stdin?.end(input);
			let stdout = '';
			let stderr = '';
			child.stdout.on('data', (chunk) => {
				stdout += chunk;
			});
			child.stderr.on('data', (chunk) => {
				stderr += chunk;
			});
			child.on('error', (error) => done({ code: null, stdout, stderr: String(error.message) }));
			child.on('close', (code) => done({ code, stdout, stderr }));
		});
}

/** A Botcore answer's JSON, or null. */
function answer(result) {
	try {
		return JSON.parse(result.stdout);
	} catch {
		return null;
	}
}

export const gitIn =
	(cwd) =>
	(args, { env, input } = {}) =>
		execFileSync('git', args, {
			cwd,
			encoding: 'utf8',
			env: { ...stepEnvironment(), ...env },
			input,
			stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
			maxBuffer: 64 * 1024 * 1024,
		});

/** Why the tree's objects are not all there, or null. */
export function missingObjects(git, tree) {
	try {
		if (git(['cat-file', '-t', tree]).trim() !== 'tree') return `${tree} is not a tree`;
		// Blobs only: a submodule's commit is not this repository's to hold.
		const ids = git(['ls-tree', '-r', '-z', tree])
			.split('\0')
			.filter((entry) => / blob [0-9a-f]+\t/.test(entry))
			.map((entry) => entry.split(' ')[2].split('\t')[0])
			.join('\n');
		if (!ids) return null;
		const missing = git(['cat-file', '--batch-check'], { input: `${ids}\n` })
			.split('\n')
			.filter((line) => line.endsWith(' missing'));
		return missing.length ? `${missing.length} of its objects are gone` : null;
	} catch {
		return 'its objects are gone';
	}
}

// ---------------------------------------------------------------------------------------------
// One reviewed tree: its worktree, the checks its jobs belong to, a run for each check.

/**
 * Proves every job on one tree. Returns one record line for each check run (or one for the tree
 * when it could not be replayed), each with its items' results.
 */
async function proveTree({ tree, commit, jobs }, context) {
	const { root, git, botcore, now, err, proofRoot, env, sleep } = context;
	state.clock = clockWatch(context.clock);
	const started = now();
	const line = (check, items, steps = [], began = started) => ({
		v: PROOF_VERSION,
		type: 'proof',
		run: randomUUID(),
		at: new Date(started).toISOString(),
		repository: context.repository,
		tree,
		commit: commit ?? null,
		source:
			jobs[0].source === 'example' ? 'example' : jobs[0].source === 'added' ? 'added' : 'review',
		check,
		steps,
		seconds: Math.round((now() - began) / 1000),
		items,
	});
	const item = (job, result) => ({
		finding: job.finding,
		kind: job.kind,
		...(job.kind === 'command' ? { command: job.command } : { tests: job.tests }),
		...(job.with.length ? { with: job.with } : {}),
		...(job.covered ? { covered: true } : {}),
		cases: result.cases ?? [],
		failedCases:
			result.failedAll ?? (result.result === 'failed-as-expected' ? (result.cases ?? []) : []),
		addedCases:
			result.addedAll ?? (result.result === 'failed-as-expected' ? (result.cases ?? []) : []),
		result: result.result,
		...(result.why ? { why: result.why } : {}),
		job,
	});
	const gone = missingObjects(git, tree);
	if (gone)
		return [
			line(
				null,
				jobs.map((job) =>
					item(job, {
						result: 'could-not-replay',
						why: `the reviewed state cannot be rebuilt: ${gone}`,
					})
				)
			),
		];
	const base =
		commit ??
		git(['commit-tree', tree, '-m', 'afd findings proof'], {
			env: {
				GIT_AUTHOR_NAME: 'afd proof',
				GIT_AUTHOR_EMAIL: 'proof@localhost',
				GIT_COMMITTER_NAME: 'afd proof',
				GIT_COMMITTER_EMAIL: 'proof@localhost',
			},
		}).trim();
	mkdirSync(proofRoot, { recursive: true });
	const worktree = resolve(proofRoot, `${basename(root)}-${randomUUID().slice(0, 8)}`);
	const since = Math.round(Date.now() / 1000 - process.uptime());
	const lines = [];
	try {
		try {
			git([
				...NO_HOOKS,
				'worktree',
				'add',
				'--detach',
				'--lock',
				'--reason',
				`botcore-proof pid=${process.pid} started=${since}`,
				worktree,
				base,
			]);
		} catch (error) {
			const why = 'the worktree of the reviewed state could not be made';
			err(`findings: ${why}: ${String(error.stderr || error.message).split('\n')[0]}`);
			return [
				line(
					null,
					jobs.map((job) => item(job, { result: 'failed-otherwise', why }))
				),
			];
		}
		err(`findings: proving on tree ${short(tree)} in ${worktree}`);
		const wtGit = gitIn(worktree);
		const suites = await suitesOf(worktree);
		// Each job's check; a job whose files have none, or more than one, is answered here.
		const groups = new Map();
		const answered = [];
		for (const job of jobs) {
			if (job.refusal) {
				answered.push({ job, result: { result: 'could-not-replay', why: job.refusal } });
				continue;
			}
			if (job.kind === 'command') {
				const key = `command\0${job.command}\0${job.with.join(',')}`;
				if (!groups.has(key))
					groups.set(key, {
						id: `command: ${job.command}`,
						cwd: '',
						command: true,
						steps: [{ label: job.command, kind: 'test', shell: job.command, cwd: '' }],
						jobs: [],
					});
				groups.get(key).jobs.push(job);
				continue;
			}
			const checks = job.tests.map((path) => ({
				path,
				check: checkFor(worktree, path, {
					suites,
					tooling: context.tooling,
					overrides: job.files,
				}),
			}));
			const none = checks.find(({ check }) => check.reason);
			if (none) {
				answered.push({
					check: null,
					job,
					result: { result: 'could-not-replay', why: none.check.reason },
				});
				continue;
			}
			const ids = [...new Set(checks.map(({ check }) => check.id))];
			if (ids.length > 1) {
				answered.push({
					check: null,
					job,
					result: {
						result: 'failed-otherwise',
						why: `its tests belong to more than one check (${list(ids)}): prove each as its own finding`,
					},
				});
				continue;
			}
			const cppTargets = [
				...new Set(checks.flatMap(({ check }) => check.cpp?.targets ?? [])),
			].sort();
			const key = `${ids[0]}\0${job.overlay}${cppTargets.length ? `\0${cppTargets.join(',')}` : ''}`;
			if (!groups.has(key)) groups.set(key, { ...checks[0].check, jobs: [] });
			const group = groups.get(key);
			job.checks = checks.map(({ path, check }) => ({ path, rust: check.rust, cpp: check.cpp }));
			group.jobs.push(job);
		}
		if (answered.length)
			lines.push(
				line(
					null,
					answered.map(({ job, result }) => item(job, result))
				)
			);
		const needsNode = [...groups.values()].some((group) =>
			group.steps.some(
				(step) => step.file || /^(?:pnpm|node|npx)\b/.test(step.shell ?? '') || group.command
			)
		);
		let installed = { code: 0 };
		const logs = mkdtempSync(join(tmpdir(), 'afd-proof-'));
		context.logs.push(logs);
		if (needsNode && existsSync(join(worktree, 'pnpm-lock.yaml'))) {
			err('findings: installing dependencies');
			installed = await runStep(
				{
					label: 'pnpm install --frozen-lockfile --prefer-offline --ignore-scripts',
					file: 'pnpm',
					args: ['install', '--frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
				},
				{ cwd: worktree, env, log: join(logs, 'install.log') }
			);
			if (state.interrupted) throw state.interrupted;
		}
		let index = 0;
		const worktreeBuild = { restored: [], builtAt: null };
		for (const group of groups.values()) {
			index += 1;
			const began = now();
			const result = await runGroup(group, {
				worktree,
				wtGit,
				base,
				env,
				botcore,
				err,
				installed,
				worktreeBuild,
				sleep,
				log: (name) => join(logs, `${index}-${name}.log`),
			});
			const lag = state.clock.behind();
			if (lag)
				throw new Error(
					`the wall clock fell ${Math.round(lag)}ms behind a monotonic one during the proof, so a rebuild may have reused objects from before it: run prove again`
				);
			lines.push(
				line(
					group.id,
					result.items.map(({ job, result: r }) => item(job, r)),
					result.steps,
					began
				)
			);
		}
		return lines;
	} finally {
		await removeWorktree(worktree, context);
	}
}

/** Removes a proof's worktree through Botcore, which also unlocks it; a failure is reported. */
async function removeWorktree(worktree, context) {
	const { botcore, err, git } = context;
	const listed = (() => {
		try {
			// Git for Windows lists a worktree with `/`, and `join` made this one with `\`.
			return git(['worktree', 'list', '--porcelain']).includes(`worktree ${gitPath(worktree)}\n`);
		} catch {
			return true;
		}
	})();
	if (!listed && !existsSync(worktree)) return;
	const removed = await botcore(['disk-remove-proof', worktree, '--json']);
	const reply = answer(removed);
	if (removed.code === 0 && reply?.success) return;
	const code = reply?.error?.code ?? `exit ${removed.code}`;
	context.left.push({ path: worktree, why: code });
	err(
		`findings: Botcore did not remove the proof's worktree ${worktree} (${code}); the next prove, or the hourly disk job, removes it`
	);
}

/**
 * git's options for a checkout the proof makes: no hook of the repository's runs, since the hooks
 * are the session's (a folder that does not exist holds none).
 */
const NO_HOOKS = ['-c', `core.hooksPath=${join(tmpdir(), `afd-proof-no-hooks-${randomUUID()}`)}`];

/** A file of the commit the worktree holds, or null when it has none there. */
function blobAt(wtGit, base, path) {
	try {
		return wtGit(['cat-file', '-p', `${base}:${path}`]);
	} catch {
		return null;
	}
}

/**
 * Writes `content` at `path` inside the worktree, or says why not: a folder on the way, or the file
 * itself, that is a link (or not a folder) in the reviewed state would take the write elsewhere.
 */
export function writeInside(worktree, path, content) {
	// A volume that does not tell case apart would take .GIT for the worktree's own .git.
	if (path.split('/').some((part) => part.toLowerCase() === '.git'))
		return `${path} is inside the worktree's .git`;
	let dir = worktree;
	for (const part of path.split('/').slice(0, -1)) {
		dir = join(dir, part);
		let stat = null;
		try {
			stat = lstatSync(dir);
		} catch {}
		if (!stat) mkdirSync(dir);
		else if (!stat.isDirectory())
			return `${path}: ${posix.relative('.', dir.slice(worktree.length + 1))} is a link or a file in the reviewed state`;
	}
	const target = join(worktree, path);
	try {
		if (!lstatSync(target).isFile()) return `${path} is a link or a folder in the reviewed state`;
	} catch {}
	writeFileSync(target, content);
	return null;
}

/**
 * A Rust source file's cases for a job: `{ source, prefix, cases }` with the file to write (null to
 * leave the reviewed one) and the full names of the cases to look for, or `{ reason }`. A covered
 * reason's cases are the reviewed module's own; a check added is the current module's new or
 * changed cases, applied to the reviewed file apart from the fix, or a test module kept in a file
 * of its own, copied whole.
 */
export function rustCases({ path, rust, reviewed, current, covered, parent }) {
	const within = rust.module ? `${rust.module}::` : '';
	if (covered) {
		const module =
			reviewed === null
				? { reason: 'the file is not in the reviewed state' }
				: testModule(reviewed);
		if (module.reason) return { reason: `${path}: ${module.reason}` };
		const names = moduleCases(reviewed, module).map((testCase) => testCase.name);
		if (names.length === 0) return { reason: `${path}: its test module has no case` };
		const prefix = `${within}${module.name}::`;
		return { source: null, prefix, cases: names.map((name) => `${prefix}${name}`) };
	}
	const text = current.toString('utf8');
	const stem = path.slice(path.lastIndexOf('/') + 1, -3);
	if (
		testModule(text).reason === 'it has no #[cfg(test)] module' &&
		declaresTestFile(parent, stem)
	) {
		const found = fileCases(reviewed, text);
		if (found.reason) return { reason: `${path}: ${found.reason}` };
		return {
			source: current,
			prefix: `${within}`,
			cases: found.cases.map((name) => `${within}${name}`),
		};
	}
	const spliced = spliceTests(reviewed, text);
	if (spliced.reason) return { reason: `${path}: ${spliced.reason}` };
	const prefix = `${within}${spliced.module}::`;
	return { source: spliced.source, prefix, cases: spliced.cases.map((name) => `${prefix}${name}`) };
}

/** Writes each job's files into the worktree; returns the paths written and the jobs refused. */
function overlay(jobs, { worktree, wtGit, base }) {
	const written = [];
	const refused = [];
	for (const job of jobs) {
		const writes = [];
		const why = (() => {
			for (const path of job.tests) {
				const entry = job.checks?.find((check) => check.path === path);
				const rust = entry?.rust;
				const cpp = entry?.cpp;
				if (cpp) {
					const refusal = overlayCppJob(job, {
						path,
						cpp,
						reviewed: blobAt(wtGit, base, path),
						current: job.files.get(path) ?? null,
						writes,
					});
					if (refusal) return refusal;
					continue;
				}
				if (!rust || rust.integration) {
					if (job.overlay) writes.push([path, job.files.get(path)]);
					continue;
				}
				// The reviewed files come from the commit, never from what an earlier write left.
				const parents = parentFiles(posix.relative(rust.crate, path)).map((file) =>
					blobAt(wtGit, base, posix.join(rust.crate, file))
				);
				const found = rustCases({
					path,
					rust,
					reviewed: blobAt(wtGit, base, path),
					current: job.files.get(path) ?? null,
					covered: !job.overlay,
					parent: parents.find((parent) => parent !== null) ?? null,
				});
				if (found.reason) return found.reason;
				if (found.source !== null) writes.push([path, found.source]);
				job.prefixes = [...(job.prefixes ?? []), found.prefix];
				job.binaries = [...new Set([...(job.binaries ?? []), ...(rust.binaries ?? [])])];
				job.cases = [...(job.cases ?? []), ...found.cases];
			}
			for (const path of job.with) writes.push([path, job.files.get(path)]);
			for (const [path, content] of writes) {
				const refusal = writeInside(worktree, path, content);
				if (refusal) return refusal;
				written.push(path);
			}
			// A command that names a file the reviewed state lacks would fail for that alone. A
			// command run from a folder (`cd <dir> &&`, `--root <dir>`, `pnpm -F <pkg> exec`) may
			// name it by its path there.
			const folders = job.kind === 'command' ? commandRunsIn(job.command, worktree) : [];
			for (const named of job.kind === 'command' ? commandPaths(job.command) : [])
				if (!['', ...folders].some((folder) => existsSync(join(worktree, folder, named))))
					return `the command names ${named}, which the reviewed state lacks: add it with --with`;
			return null;
		})();
		if (why) refused.push({ job, why });
	}
	return { written, refused };
}

/** The folders of the worktree a command runs in besides its root (`commandFolders`). */
function commandRunsIn(command, worktree) {
	const { dirs, packages } = commandFolders(command);
	if (packages.length === 0 || !existsSync(join(worktree, 'pnpm-workspace.yaml'))) return dirs;
	let workspace = [];
	try {
		workspace = readWorkspace(worktree);
	} catch {}
	return [
		...dirs,
		...workspace.filter((entry) => packages.includes(entry.name)).map((entry) => entry.dir),
	];
}

/** Puts the reviewed state's files back where a group's overlay wrote. */
function restore(written, { worktree, wtGit, base }) {
	for (const path of new Set(written)) {
		try {
			wtGit(['cat-file', '-e', `${base}:${path}`]);
			wtGit([...NO_HOOKS, 'checkout', base, '--', path]);
		} catch {
			rmSync(join(worktree, path), { force: true });
		}
	}
}

/** Runs one check for its jobs and answers each. */
async function runGroup(
	group,
	{ worktree, wtGit, base, env, botcore, err, installed, worktreeBuild, sleep, log }
) {
	const steps = [];
	const items = [];
	const settle = (job, result) => items.push({ job, result });
	if (installed.code !== 0) {
		for (const job of group.jobs)
			settle(job, { result: 'failed-otherwise', why: 'the dependencies did not install' });
		return { items, steps };
	}
	err(`findings: ${group.id}: ${group.jobs.length} finding(s) in one run`);
	const builds = group.steps.filter((step) => step.kind === 'build');
	const rest = group.steps.filter((step) => step.kind !== 'build' && step.kind !== null);
	// A build step or a command may build from the files an overlay writes or a restore puts back,
	// and a build tool with one-second timestamps (macOS's make 3.81) trusts a write in the second
	// it last built, so those files are stamped past it (#3394, #3414).
	const mayBuild = builds.length > 0 || Boolean(group.command);
	if (worktreeBuild?.restored.length && mayBuild) {
		await stamp(worktree, worktreeBuild.restored, worktreeBuild.builtAt, { sleep });
		worktreeBuild.restored = [];
	}
	// The reviewed state is built before the check is added, so "does not build" is about it.
	for (const [n, step] of builds.entries()) {
		steps.push(step.label);
		const ran = await runStep(step, {
			cwd: join(worktree, step.cwd ?? group.cwd ?? ''),
			env,
			log: log(`build-${n}`),
		});
		if (state.interrupted) throw state.interrupted;
		if (ran.code !== 0) {
			for (const job of group.jobs)
				settle(job, {
					result: 'could-not-replay',
					why: `the reviewed state does not build: ${step.label} exited ${ran.code ?? 'without starting'}`,
				});
			return { items, steps };
		}
	}
	// Two findings naming one test file cannot be told apart by the reader's names.
	const owners = new Map();
	for (const job of group.jobs)
		for (const path of job.kind === 'tests' ? job.tests : [])
			owners.set(path, [...(owners.get(path) ?? []), job]);
	const open = [];
	for (const job of group.jobs) {
		const path = job.tests.find((test) => owners.get(test).length > 1);
		if (!path) {
			open.push(job);
			continue;
		}
		const others = owners
			.get(path)
			.filter((other) => other !== job)
			.map((other) => other.finding ?? 'the example');
		settle(job, {
			result: 'could-not-replay',
			why: `its test file ${path} is also finding ${list(others)}'s, so their cases cannot be told apart: give each finding its own test file`,
		});
	}
	for (const job of open)
		job.reviewed = new Map(job.tests.map((path) => [path, blobAt(wtGit, base, path)]));
	const { written, refused } = overlay(open, { worktree, wtGit, base });
	for (const { job, why } of refused) settle(job, { result: 'could-not-replay', why });
	const jobs = open.filter((job) => !refused.some((entry) => entry.job === job));
	try {
		if (jobs.length === 0) return { items, steps };
		if (mayBuild) await stamp(worktree, written, Date.now(), { sleep });
		for (const job of jobs) {
			job.pairs = job.tests.map((path) => ({
				path,
				rels: [...new Set([path, posix.relative(group.cwd || '.', path)])],
			}));
			job.rels = job.pairs.flatMap((pair) => pair.rels);
		}
		if (jobs.some((job) => job.cpp)) {
			await runCppGroup(
				{ builds, rest, jobs, written, worktree, groupCwd: group.cwd, env, log, steps },
				{ runStep, readFailures, botcore, interrupted: () => state.interrupted, settle, notRun }
			);
			return { items, steps };
		}
		const rustModules = jobs.every((job) => job.cases);
		const filters = rustModules ? [...new Set(jobs.flatMap((job) => job.prefixes))] : [];
		const tooling = group.tooling ? [...new Set(jobs.flatMap((job) => job.tests))] : [];
		const pending = new Set(jobs);
		const seen = new Set(); // cargo cases that ran
		const shown = new Set(); // jobs whose test file the output names
		for (const [n, step] of rest.entries()) {
			if (pending.size === 0) break;
			let run = step;
			if (tooling.length)
				run = {
					...step,
					args: [...step.args, ...tooling],
					label: `node --test ${tooling.join(' ')}`,
				};
			else if (filters.length && /^cargo\s+test\b/.test(step.shell ?? ''))
				run = {
					...step,
					shell: `${step.shell}${/\s--(?:\s|$)/.test(step.shell) ? '' : ' --'} ${filters.join(' ')}`,
				};
			// pytest -q names only failures: -rA lists each case that passed as well.
			else if (step.kind === 'test' && /\bpytest\b/.test(step.shell ?? ''))
				run = { ...step, shell: `${step.shell} -rA` };
			if (run.shell) run.label = run.shell;
			steps.push(run.label);
			const file = log(`step-${n}`);
			const ran = await runStep(run, {
				cwd: join(worktree, step.cwd ?? group.cwd ?? ''),
				env,
				log: file,
			});
			if (state.interrupted) throw state.interrupted;
			// Read once: decoded here for the proof's own checks, and given to Botcore's reader whole.
			const bytes = readFileSync(file);
			const text = bytes.toString('utf8');
			if (step.kind === 'test') {
				for (const name of cargoCasesRun(text)) seen.add(name);
				for (const job of pending) if (namesFile(text, job.rels)) shown.add(job);
			}
			const allRan = (job) =>
				job.cases.every((name) => [...seen].some((run) => rustOwn(run, { ...job, cases: [name] })));
			// A command that exits 0 having run no test has not run the check either.
			if (ran.code === 0 && group.command && ranNoTest(text)) {
				for (const job of pending)
					settle(job, {
						result: 'failed-otherwise',
						why: 'the command exited 0 and ran no test: its runner found no test file',
					});
				pending.clear();
				break;
			}
			if (ran.code === 0) {
				// A Rust job is answered once every added case has run; the others at the end.
				for (const job of [...pending])
					if (job.cases && allRan(job)) {
						settle(job, passed(job, group));
						pending.delete(job);
					}
				continue;
			}
			if (step.kind === 'setup' || group.command) {
				const result = group.command
					? commandResult(ran, await readFailures(botcore, bytes, ran), text)
					: {
							result: 'failed-otherwise',
							why: `a setup step failed: ${run.label} exited ${ran.code ?? 'without starting'}`,
						};
				for (const job of pending) settle(job, result);
				pending.clear();
				break;
			}
			const reader = await readFailures(botcore, bytes, ran);
			const errors = pytestErrors(text);
			for (const job of [...pending]) {
				const result = classifyFailure(job, reader, {
					errors,
					includeAll: job.source === 'added',
				});
				// A Rust job whose cases have not all run yet goes on to the next step.
				if (job.cases && result.result === 'passed-without-the-change' && !allRan(job)) continue;
				// A file this step did not run may be a later step's: it goes on as well.
				if (
					!job.cases &&
					result.result === 'passed-without-the-change' &&
					!tooling.length &&
					!shown.has(job)
				)
					continue;
				settle(job, result);
				pending.delete(job);
			}
		}
		for (const job of pending) {
			if (group.command)
				settle(job, {
					result: 'passed-without-the-change',
					why: 'the command exited 0 on the reviewed state',
				});
			else if (job.cases) {
				const unseen = job.cases.filter(
					(name) => ![...seen].some((run) => rustOwn(run, { ...job, cases: [name] }))
				);
				settle(
					job,
					unseen.length
						? {
								result: 'failed-otherwise',
								why: `the added cases did not run (${bounded(unseen).join(', ')}): a missing name, or a feature no step turns on`,
							}
						: passed(job, group)
				);
			} else settle(job, tooling.length || shown.has(job) ? passed(job, group) : notRun(job));
		}
		return { items, steps };
	} finally {
		restore(written, { worktree, wtGit, base });
		if (worktreeBuild && written.length > 0 && mayBuild) {
			worktreeBuild.restored = [...new Set([...worktreeBuild.restored, ...written])];
			worktreeBuild.builtAt = Date.now();
		}
	}
}

const passed = (job) => ({
	result: 'passed-without-the-change',
	why: 'the check passed on the reviewed state',
	cases: job.cases ? bounded(job.cases) : [],
});

const notRun = (job) => ({
	result: 'failed-otherwise',
	why: `nothing in the check's output shows that ${list(job.tests)} ran`,
});

/**
 * Botcore's failing-test reader on a step's log. The log goes on standard input: the reader's
 * `--file` reads only inside the call's target, and the log lives outside both trees.
 */
async function readFailures(botcore, log, ran) {
	const reply = await botcore(
		['failing-tests-read', '--exit-code', String(ran.code ?? 1), '--json'],
		{ input: log }
	);
	if (state.interrupted) throw state.interrupted;
	const parsed = answer(reply);
	if (!parsed?.success || !parsed.data) {
		const why = parsed?.error
			? `${parsed.error.code}: ${parsed.error.message}`
			: String(reply.stderr || reply.stdout || `exit ${reply.code}`)
					.trim()
					.split('\n')[0];
		throw new Error(`Botcore's failing-test reader gave no answer (${why})`);
	}
	return parsed.data;
}

// ---------------------------------------------------------------------------------------------
// The command.

const SINGLE = ['finding', 'commit', 'tree', 'tests', 'command', 'with'];
const FLAGS = ['json'];

function parseOptions(argv) {
	const options = {};
	for (let i = 0; i < argv.length; i++) {
		const key = argv[i];
		if (!key.startsWith('--'))
			return { reason: `findings: prove takes --name value pairs\n${PROVE_USAGE}` };
		const name = key.slice(2);
		if (FLAGS.includes(name)) {
			options[name] = true;
			continue;
		}
		if (!SINGLE.includes(name))
			return { reason: `findings: prove takes no --${name}\n${PROVE_USAGE}` };
		if (name in options) return { reason: `findings: --${name} is given twice` };
		const value = argv[++i];
		if (value === undefined) return { reason: `findings: --${name} needs a value\n${PROVE_USAGE}` };
		options[name] = value;
	}
	return { options };
}

const paths = (value) =>
	value
		.split(',')
		.map((path) => path.trim())
		.filter(Boolean);

/**
 * The jobs a `prove` call names: the branch's findings that wait for a proof (or those `--finding`
 * names), or one example on a named commit or tree. `{ jobs }` or `{ code, out }`.
 */
function selectJobs(options, { root, git }) {
	const withPaths = options.with ? paths(options.with) : [];
	const refuse = (out) => ({ code: REFUSED, out: `findings: ${out}` });
	const usage = (out) => ({ code: USAGE_ERROR, out: `findings: ${out}\n${PROVE_USAGE}` });
	const example = options.commit !== undefined || options.tree !== undefined;
	if (example) {
		if (options.finding !== undefined)
			return usage('--finding proves a finding; --commit and --tree prove an example');
		if (options.commit !== undefined && options.tree !== undefined)
			return usage('give --commit or --tree, not both');
		if ((options.tests === undefined) === (options.command === undefined))
			return usage('an example names its check: --tests or --command');
		if (options.tests !== undefined && paths(options.tests).length === 0)
			return usage('--tests names at least one test file');
		if (options.command !== undefined && options.command.trim() === '')
			return usage('--command is the command that must fail');
	} else if (options.tests !== undefined || options.command !== undefined)
		return usage(
			"a finding's check is the one its record names: amend it, or prove an example with --commit"
		);
	let tree = options.tree;
	let commit = null;
	if (options.commit !== undefined) {
		try {
			commit = git(['rev-parse', '--verify', '--quiet', `${options.commit}^{commit}`]).trim();
			tree = git(['rev-parse', `${commit}^{tree}`]).trim();
		} catch {
			return refuse(`${options.commit} is not a commit in this repository`);
		}
	} else if (tree !== undefined && !OBJECT_ID.test(tree)) return usage('--tree is a full tree id');
	let jobs;
	let record = null;
	if (example) {
		const job = {
			finding: null,
			source: 'example',
			kind: options.tests !== undefined ? 'tests' : 'command',
			tests: options.tests !== undefined ? paths(options.tests) : [],
			command: options.command,
			overlay: true,
			with: withPaths,
			tree,
			commit,
		};
		jobs = [job];
	} else {
		const branch = currentBranch(git);
		if (!branch)
			return refuse(
				'HEAD is detached: findings are kept for each branch, so switch to the branch first'
			);
		// The record is kept with the jobs, so a branch switched meanwhile cannot take the results.
		record = recordPath(git, root, branch);
		const state = withLock(record, () => readState(record));
		const trees = new Map(state.passes.map((pass) => [pass.pass, pass.tree]));
		const provable = (finding) =>
			!finding.withdrawn &&
			finding.disposition === 'valid' &&
			(finding.decision === 'check-added' ||
				(finding.decision === 'no-check' && finding.reason === 'covered'));
		const findings = [...state.findings.values()].sort((a, b) => Number(a.id) - Number(b.id));
		let chosen;
		if (options.finding !== undefined) {
			chosen = [];
			for (const id of paths(options.finding)) {
				const finding = state.findings.get(id);
				if (!finding) return refuse(`no finding ${id} is recorded for this branch`);
				if (!provable(finding))
					return refuse(
						`finding ${id} has no check to prove: a valid finding with decision check-added, or no-check with reason covered, has one`
					);
				chosen.push(finding);
			}
		} else {
			chosen = findings.filter((finding) => provable(finding) && !finding.proof);
			if (chosen.length === 0)
				return refuse(
					'no finding waits for a proof: amend a valid finding to check-added (--tests or --command), or name one with --finding to prove it again'
				);
		}
		jobs = chosen.map((finding) => {
			const covered = finding.decision === 'no-check';
			const job = {
				finding: finding.id,
				rev: finding.rev,
				source: 'review',
				covered,
				tree: trees.get(finding.pass),
				commit: null,
				with: withPaths,
				overlay: !covered,
				tests: [],
			};
			if (covered) {
				// covered_by names the check: test files in the reviewed tree, or a command.
				const named = paths(finding.covered_by);
				const files =
					named.length > 0 &&
					named.every((path) => {
						if (checkPath(path)) return false;
						try {
							git(['cat-file', '-e', `${job.tree}:${path}`]);
							return true;
						} catch {
							return false;
						}
					});
				if (files) return { ...job, kind: 'tests', tests: named };
				// covered_by is free text: a command is never run from it.
				return {
					...job,
					kind: 'tests',
					tests: [],
					refusal:
						'its covered_by names no test files of the reviewed tree, and a command is never run from its text: amend covered_by to the covering test files',
				};
			}
			return finding.added.tests
				? { ...job, kind: 'tests', tests: finding.added.tests }
				: { ...job, kind: 'command', command: finding.added.command };
		});
	}
	// A --with file that is also a test would put the fix back beside a Rust module's cases.
	const tests = new Set(jobs.flatMap((job) => job.tests));
	const both = withPaths.filter((path) => tests.has(path));
	if (both.length) return usage(`--with names a test file of the check: ${list(both)}`);
	// The files a check adds are read now, as they are: later edits do not reach the proof.
	const realRoot = realpathSync(root);
	for (const job of jobs) {
		job.files = new Map();
		for (const path of [...(job.overlay ? job.tests : []), ...job.with]) {
			const reason =
				checkPath(path) ??
				(path.split('/').some((part) => part.toLowerCase() === '.git')
					? `${path} is inside .git`
					: null);
			if (reason) return usage(reason);
			const file = join(root, path);
			const whose = job.finding ? `finding ${job.finding}'s` : "the example's";
			if (!existsSync(file)) return refuse(`${whose} file ${path} is not in the working tree`);
			if (!lstatSync(file).isFile() || !realpathSync(file).startsWith(`${realRoot}${sep}`))
				return refuse(`${whose} file ${path} is a link or not a file: name the file itself`);
			job.files.set(path, readFileSync(file));
		}
	}
	return { jobs, record };
}

const describeItem = (item) =>
	`${item.finding ? `finding ${item.finding}` : 'example'} ${item.result}${item.why ? ` (${item.why})` : ''}`;

/**
 * Runs `proveTree` over each entry in `byTree`, handling Botcore bootstrap, cut-off proof sweeping,
 * signals, and clock monitoring. `onTree(lines)` runs after each tree completes. A test may pass
 * `context.ticker(sample, ms)`, which returns a stop function, in place of the each-second timer.
 */
export async function executeProofSession(byTree, context, { onTree } = {}) {
	const { root } = context;
	const git = context.git ?? gitIn(root);
	const err = context.err ?? ((line) => console.error(line));
	const now = context.now ?? Date.now;
	const env = context.env ?? process.env;
	const proofRoot = resolve(
		context.proofRoot ?? env[ROOT_ENV] ?? join(dirname(root), '.afd-proofs')
	);
	const botcore =
		context.botcore ??
		botcoreFrom(
			root,
			join(proofRoot, `botcore-env-${createHash('sha256').update(root).digest('hex').slice(0, 12)}`)
		);
	// The tooling gate's list in the working tree (or caller-provided for --head).
	let tooling = context.tooling ?? null;
	if (context.tooling === undefined) {
		const runner = join(root, 'scripts/run-tooling-tests.mjs');
		if (existsSync(runner)) tooling = (await import(pathToFileURL(runner).href)).testFiles ?? null;
	}
	// Worktrees left by proofs that were cut off go first; this also shows Botcore can run.
	const swept = await botcore(['disk-remove-proof', '--repo', root, '--json']);
	const sweptReply = answer(swept);
	if (!sweptReply)
		return {
			error: `findings: the checkout's own Botcore did not run (uv run --project endpoints/botcore): ${
				String(swept.stderr || swept.stdout)
					.trim()
					.split('\n')[0]
			}`,
		};
	if (sweptReply.success === false)
		err(
			`findings: Botcore could not sweep the worktrees of cut-off proofs (${sweptReply.error?.code ?? 'an error'}); going on`
		);
	for (const removed of sweptReply.data?.removed ?? [])
		err(`findings: removed the worktree a cut-off proof left: ${removed.path}`);
	const run = {
		root,
		git,
		botcore,
		now,
		err,
		repository: context.repository ?? null,
		logs: [],
		left: [],
		tooling,
		// A test's stand-ins for the wait before a write is stamped (ensureNewerMtimes) and for the
		// wall and monotonic clocks clockWatch reads ({ now, elapsed }).
		sleep: context.sleep,
		clock: context.clock,
		// Cargo's intermediate output stays in the worktree, so Botcore's removal of it takes the
		// build too: a machine's build-dir elsewhere would keep a cold build for every proof.
		env: {
			...withoutKeys(stepEnvironment(env), ['CARGO_BUILD_TARGET_DIR']),
			CARGO_TARGET_DIR: 'target',
			CARGO_BUILD_BUILD_DIR: '{workspace-root}/target',
		},
		proofRoot,
	};
	const onSignal = (signal) => {
		state.interrupted ??= Object.assign(new Error(`findings: prove was stopped by ${signal}`), {
			signal,
		});
		stopChild(signal);
	};
	process.on('SIGINT', onSignal);
	process.on('SIGTERM', onSignal);
	// The clock is read each second for the whole run, so no gap between readings is long enough
	// for a step back to pass as a slew (clockWatch). A test passes its own `ticker` to fire them.
	const stopTicks = (context.ticker ?? intervalTicker)(
		() => state.clock?.sample(),
		CLOCK_SAMPLE_MS
	);
	const allLines = [];
	try {
		for (const entry of byTree.values()) {
			if (state.interrupted) throw state.interrupted;
			const lines = await proveTree(entry, run);
			allLines.push(...lines);
			if (onTree) onTree(lines);
		}
	} catch (error) {
		if (error === state.interrupted) return { interrupted: error.message };
		throw error;
	} finally {
		process.off('SIGINT', onSignal);
		process.off('SIGTERM', onSignal);
		stopTicks();
		state.interrupted = null;
		state.clock = null;
	}
	return { lines: allLines, logs: run.logs, left: run.left };
}

/**
 * Runs `prove`; returns `{ code, out }`. `botcore(args)` resolves `{ code, stdout }` from the
 * checkout's own Botcore; `err(line)` reports progress.
 */
export async function prove(argv, context) {
	const parsed = parseOptions(argv);
	if (parsed.reason) return { code: USAGE_ERROR, out: parsed.reason };
	const { options } = parsed;
	const { root } = context;
	// git for the session's checkout, without a hook's GIT_ variables, which could name its index.
	const git = gitIn(root);
	const now = context.now ?? Date.now;
	let url = '';
	try {
		url = git(['remote', 'get-url', 'origin']).trim();
	} catch {}
	const repository = repositoryOf(url);
	if (!repository)
		return {
			code: REFUSED,
			out: 'findings: origin does not name a GitHub repository, so the proof cannot name its record',
		};
	const selected = selectJobs(options, { root, git });
	if (!selected.jobs) return selected;
	const env = context.env ?? process.env;
	const recordFile = proofRecordPath(context.stateDir ?? proofStateDir(env), repository);
	const byTree = new Map();
	for (const job of selected.jobs) {
		const key = `${job.tree}\0${job.commit ?? ''}`;
		if (!byTree.has(key)) byTree.set(key, { tree: job.tree, commit: job.commit, jobs: [] });
		byTree.get(key).jobs.push(job);
	}
	const stored = [];
	const notes = [];
	// Each tree's lines are kept as soon as its runs end, so a later tree cut off loses no earlier one.
	const session = await executeProofSession(
		byTree,
		{ ...context, git, repository },
		{
			onTree(lines) {
				const kept = lines.map(({ items, ...rest }) => ({
					...rest,
					items: items.map(({ job, failedCases, addedCases, ...item }) => item),
				}));
				withLock(recordFile, () =>
					appendFileSync(recordFile, kept.map((line) => `${JSON.stringify(line)}\n`).join(''))
				);
				stored.push(...kept);
				notes.push(...writeFindings(lines, { record: selected.record, now }));
			},
		}
	);
	if (session.error) return { code: 1, out: session.error };
	if (session.interrupted) return { code: 130, out: session.interrupted };
	const proven = stored.every((line) =>
		line.items.every((item) => item.result === 'failed-as-expected')
	);
	for (const { path, why } of session.left)
		notes.push(
			`the proof's worktree ${path} was left (${why}): the next prove, or the hourly disk job, removes it`
		);
	const out = options.json
		? JSON.stringify(
				{ record: recordFile, logs: session.logs, runs: stored, left: session.left, notes },
				null,
				'\t'
			)
		: [
				...stored.map(
					(line) =>
						`findings: proof ${line.run} (${line.check ?? 'no check run'}) on tree ${short(line.tree)}${line.commit ? ` at ${short(line.commit)}` : ''}: ${line.items.map(describeItem).join('; ')}`
				),
				...notes.map((note) => `findings: ${note}`),
				`findings: recorded in ${recordFile}${session.logs.length ? `; the checks' output is in ${list(session.logs)}` : ''}`,
			].join('\n');
	return { code: !proven ? NOT_PROVEN : session.left.length ? LEFT : 0, out };
}

/**
 * Writes each finding's result into its `proof` slot, as a newer line of the finding, unless the
 * finding changed while it was proven. Returns a note for each one left alone.
 */
function writeFindings(lines, { record, now }) {
	const results = lines.flatMap((entry) =>
		entry.items
			.filter(({ job }) => job.finding)
			.map(({ job, result }) => ({ job, result, run: entry.run }))
	);
	if (results.length === 0 || !record) return [];
	const notes = [];
	withLock(record, () => {
		const state = readState(record);
		const entries = [];
		for (const { job, result, run } of results) {
			const current = state.findings.get(job.finding);
			if (!current || current.rev !== job.rev || current.withdrawn) {
				notes.push(
					`finding ${job.finding} changed while it was proven, so its proof slot is left as it was: prove it again`
				);
				continue;
			}
			entries.push({
				...current,
				rev: current.rev + 1,
				proof: { result, run },
				at: new Date(now()).toISOString(),
			});
		}
		if (entries.length)
			appendFileSync(record, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
	});
	return notes;
}
