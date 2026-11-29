/**
 * Which check a test file belongs to, as `pnpm verify` would run it for that file: the proof's
 * planner (lushly-dev/afd#3181, docs/operations/findings-proof.md). It reuses `pnpm verify`'s own
 * planner (`scripts/affected.mjs`) on the proof's worktree, so the steps a proof runs are the ones
 * a pull request's checks would run for the same files, without their lints and type checks.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveScope } from './affected/scope.mjs';
import { SUITES } from './affected/suites.generated.mjs';
import { readWorkspace } from './affected/workspace.mjs';
import { planSuites, pnpmArgs } from './affected.mjs';
import { cmakeTestTarget } from './findings-cpp.mjs';
import { modulePath } from './findings-rust.mjs';

/** Whether `path` is `dir` or inside it; the empty folder is the repository. */
export const inside = (path, dir) =>
	dir === '' || dir === '.' || path === dir || path.startsWith(`${dir}/`);
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const JS = /\.[cm]?[jt]sx?$/;
const TOOLING = /^(?:scripts|tests\/consumers)\/.*\.test\.mjs$/;
const KINDS = [
	['setup', /^uv\s+sync\b/],
	[
		'test',
		/^cargo\s+test\b|\bpytest\b|\bctest\b|^node\s+--test\b|\bpnpm\b.*\btest(?::[\w:-]+)?(?:\s|$)|\bpython\s+\S*tests?\.py\b/,
	],
	['build', /\bpnpm\b.*\bbuild\b|^cmake\s+(?:--build|--preset|-S)\b/],
];
/** What a suite step does for a proof: `setup`, `build`, `test`, or null for a lint or format. */
export function stepKind(run) {
	if (/\b(?:lint|fmt|clippy|format|mypy|ruff|typecheck|tsc)\b/.test(run)) return null;
	return KINDS.find(([, pattern]) => pattern.test(run))?.[0] ?? null;
}

/** The suites a worktree's own generated table lists, or the session's when it has none. */
export async function suitesOf(worktree) {
	const file = join(worktree, 'scripts/affected/suites.generated.mjs');
	if (!existsSync(file)) return SUITES;
	try {
		return (await import(pathToFileURL(file).href)).SUITES ?? SUITES;
	} catch {
		return SUITES;
	}
}

/**
 * Whether a pytest command run from its step's folder collects `rel`: no `--ignore` covers it, and
 * when the command names paths, one of them holds it.
 */
const VALUED = new Set(['--deselect', '--rootdir', '--confcutdir', '--basetemp', '--maxfail']);
export function pytestRuns(run, rel) {
	if (!/\bpytest\b/.test(run)) return false;
	// A quoted value is one word: `-m "not live"`.
	const words = run.slice(run.search(/\bpytest\b/) + 6).match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
	const ignored = words
		.filter((word) => word.startsWith('--ignore='))
		.map((word) => word.slice(9).replace(/\/$/, ''));
	if (ignored.some((dir) => inside(rel, dir))) return false;
	// Paths are the words that are not options or an option's value (`-m "not live"`, `-p x`).
	const named = [];
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		if (/^-[mkpcoWn]$/.test(word) || /^--[a-z-]+$/.test(word)) {
			if (/^-[mkpcoWn]$/.test(word) || VALUED.has(word)) i += 1;
			continue;
		}
		if (word.startsWith('-') || /^["']/.test(word)) continue;
		named.push(word.replace(/\/$/, ''));
	}
	return named.length === 0 || named.some((dir) => dir === '.' || inside(rel, dir));
}

/**
 * The names cargo gives the test binaries that hold a crate file's unit tests, as Botcore's reader
 * reads them (dashes as underscores): the library's or package's, or a `src/bin` file's own.
 */
export function binariesOf(worktree, crate, within) {
	const bin = /^src\/bin\/([^/]+?)(?:\/main)?\.rs$/.exec(within);
	if (bin) return [bin[1].replaceAll('-', '_')];
	let manifest = '';
	try {
		manifest = readFileSync(join(worktree, crate, 'Cargo.toml'), 'utf8');
	} catch {}
	const section = (name) =>
		new RegExp(`^\\[${name}\\][^[]*?^name\\s*=\\s*"([^"]+)"`, 'm').exec(manifest)?.[1];
	return [
		...new Set(
			[section('lib'), section('package')].filter(Boolean).map((name) => name.replaceAll('-', '_'))
		),
	];
}

/** The nearest folder above `path` (inside the worktree) whose Cargo.toml has a [package]. */
function crateOf(worktree, path) {
	let dir = posix.dirname(path);
	for (;;) {
		const manifest = join(worktree, dir, 'Cargo.toml');
		if (existsSync(manifest) && /^\[package\]/m.test(readFileSync(manifest, 'utf8'))) return dir;
		if (dir === '.' || dir === '') return null;
		dir = posix.dirname(dir);
	}
}

/**
 * The check `path` belongs to in `worktree`: `{ id, cwd, steps, rust?, cpp? }`, where each step is
 * `{ label, kind, file, args }` or `{ label, kind, shell }` with `cwd` relative to the worktree,
 * or `{ reason }` when no check `pnpm verify` plans runs it.
 */
export function checkFor(
	worktree,
	path,
	{ suites = SUITES, platform = process.platform, tooling = null, overrides = null } = {}
) {
	const workspace = existsSync(join(worktree, 'pnpm-workspace.yaml'));
	const workflows = existsSync(join(worktree, '.github/workflows'));
	const plan = () => {
		if (!workspace || !workflows) return [];
		const scope = resolveScope({ root: worktree, files: [path] });
		return planSuites(scope, { root: worktree, suites, platform }).filter(({ suite }) =>
			existsSync(join(worktree, '.github/workflows', suite.workflow))
		);
	};
	/**
	 * The owning suite's steps for the file: every setup and build step it plans (a build in
	 * another folder is a prerequisite), then the test steps `runs` keeps.
	 */
	const fromSuite = (entries, runs) => {
		const first = entries.find(({ step }) => stepKind(step.run) === 'test' && runs(step));
		if (!first) return null;
		const steps = entries
			.filter(
				({ suite, step }) =>
					suite === first.suite &&
					(['setup', 'build'].includes(stepKind(step.run)) ||
						(stepKind(step.run) === 'test' && runs(step)))
			)
			.map(({ step }) => ({
				label: step.run,
				kind: stepKind(step.run),
				shell: step.run,
				cwd: step.cwd ?? '',
			}));
		return {
			id: `${first.suite.workflow}${first.step.cwd ? ` (${first.step.cwd})` : ''}`,
			cwd: first.step.cwd ?? '',
			steps,
		};
	};
	if (path.endsWith('.rs')) {
		const crate = crateOf(worktree, path);
		const check =
			crate === null
				? null
				: fromSuite(
						plan(),
						(step) => step.cwd && inside(path, step.cwd) && /^cargo\s+test\b/.test(step.run)
					);
		if (!check) return { reason: `no cargo test step pnpm verify plans runs ${path}` };
		const within = posix.relative(crate, path);
		const integration = /^(?:tests|benches|examples)\//.test(within);
		const module = integration ? null : modulePath(within);
		if (!integration && module === null)
			return { reason: `${path} is not under its crate's src/ or tests/` };
		return {
			...check,
			rust: { crate, integration, module, binaries: binariesOf(worktree, crate, within) },
		};
	}
	if (path.endsWith('.py')) {
		const entries = plan();
		const local = (step) => step.cwd && inside(path, step.cwd);
		const check = fromSuite(
			entries,
			(step) => local(step) && pytestRuns(step.run, posix.relative(step.cwd, path))
		);
		// A driver (scripts/package_tests.py) runs each package's pytest from its own folder, so its
		// output names a case by a path that cannot be told from another package's.
		if (!check)
			return {
				reason: entries.some(({ step }) => local(step) && stepKind(step.run) === 'test')
					? `only a test driver runs ${path}, and its output does not name the file's cases by their path`
					: `no pytest step pnpm verify plans runs ${path}`,
			};
		return { ...check, python: true };
	}
	if (/\.(?:c|cc|cpp|cxx|h|hh|hpp)$/.test(path)) {
		const check = fromSuite(
			plan(),
			(step) => step.cwd && inside(path, step.cwd) && /\bctest\b/.test(step.run)
		);
		if (!check) return { reason: `no ctest step pnpm verify plans runs ${path}` };
		const target = cmakeTestTarget(worktree, check.cwd, path, { overrides });
		if (!target)
			return {
				reason: `${path} is not a source of any CTest test target under ${check.cwd} (if it is a new test file, add its CMakeLists.txt with --with)`,
			};
		return { ...check, cpp: target };
	}
	if (!JS.test(path)) return { reason: `${path} is not a test file a proof can run` };
	if (TOOLING.test(path)) {
		// The tooling gate runs the files its list names, so an unlisted file proves nothing.
		if (tooling && !tooling.includes(path))
			return {
				reason: `${path} is not in scripts/run-tooling-tests.mjs's testFiles, so no gate runs it`,
			};
		return {
			id: 'ci.yml (tooling tests)',
			cwd: '',
			tooling: true,
			steps: [
				// The spec reporter on every Node: before 23, node:test writes TAP when its output is
				// not a terminal, whose rows name a case without its file.
				{
					label: 'node --test',
					kind: 'test',
					file: process.execPath,
					args: ['--test', '--test-reporter=spec'],
					cwd: '',
				},
			],
		};
	}
	if (!workspace) return { reason: `${path} belongs to no workspace package` };
	const owner = readWorkspace(worktree)
		.filter((pkg) => inside(path, pkg.dir))
		.sort((a, b) => b.dir.length - a.dir.length)[0];
	if (!owner) return { reason: `${path} belongs to no workspace package` };
	const scope = resolveScope({ root: worktree, files: [path] });
	const lane = scope.lanes.some((entry) => entry.packages.includes(owner.name));
	if (!lane) {
		const build = pnpmArgs(scope, 'build');
		return {
			id: `ci.yml (${owner.name})`,
			cwd: owner.dir,
			steps: [
				...(build
					? [
							{
								label: `pnpm ${build.join(' ')}`,
								kind: 'build',
								file: 'pnpm',
								args: build,
								cwd: '',
							},
						]
					: []),
				{
					label: `pnpm -r --filter ${owner.name} run --if-present test`,
					kind: 'test',
					cwd: '',
					file: 'pnpm',
					args: ['-r', '--filter', owner.name, 'run', '--if-present', 'test'],
				},
			],
		};
	}
	const named = new RegExp(
		`(?:-F|--filter)\\s+"?${escapeRegExp(owner.name)}(?:\\.\\.\\.)?"?(?:\\s|$)`
	);
	// The suite's setup and builds come along; its test steps are the ones that name the package.
	const check = fromSuite(plan(), (step) => named.test(step.run));
	if (!check) return { reason: `no step pnpm verify plans runs ${owner.name}'s tests` };
	return { ...check, cwd: owner.dir };
}
