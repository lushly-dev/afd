#!/usr/bin/env node
/**
 * Every tracked test file must be claimed by an active test runner.
 *
 * The discovery half of the zero-tests guard: `check-test-configs.mjs` refuses runners that pass
 * on zero tests, and this check refuses test files that no active runner ever collects, or a
 * package whose suite no workflow or hook starts.
 *
 * Covers JavaScript/TypeScript (Vitest, Vite, Playwright, Jest, `node --test` and active JS
 * launcher scripts), Python (`pytest`), C++ (CMake/CTest) and Rust (Cargo). Reconciles both ways:
 *
 * - Every tracked test file must be claimed by at least one active runner, or registered under
 *   `unrun` in the policy file (default `scripts/policy/test-discovery.json`) with owner, reason
 *   (at least 20 characters) and tracking issue.
 * - Every active runner must claim at least one tracked test file; a runner whose globs or paths
 *   stopped matching anything fails.
 * - Every `unrun` exemption invalidates itself: if its files disappear or become claimed by an
 *   active runner, the entry fails as stale or recovered so it is deleted rather than left behind.
 * - Custom driver scripts listed under `runners` in the policy file must exist, be invoked by a
 *   workflow, hook or active package script (when CI configs exist), and claim at least one file:
 *   either with `include` (and optional `exclude`) globs, or with `vitest` naming a Vitest config
 *   file (optional `cwd` and `projects`) so driver scripts that build Vitest arguments in code
 *   activate that config (in list mode when listed under `vitest`, else lexically).
 * - A runner `{"script", "list": [command, ...args]}` claims what that command prints, one path
 *   per line relative to the root, so a driver reached through a chain, or one whose file list
 *   lives in code, is confirmed rather than trusted. The command runs from the root with no shell
 *   (`node` is the Node running this check; another program must be an executable, which on
 *   Windows rules out `.cmd` shims such as `pnpm`); a failure, an empty listing or a printed file
 *   that does not exist fails, and nothing falls back. Its script is not read for test paths.
 * - With `"failUntracked": true`, a test file git does not track fails even when a runner claims
 *   it, and so does any file a listed runner prints or a list-mode Vitest config lists, by the path
 *   it prints, that git does not track: untracked, ignored (#4551), outside the root or reached
 *   through an untracked link.
 * - With `"exclusive": true` in the policy file, every test file in scope must be claimed by at
 *   most one logical runner (e.g. a file claimed by both `vitest.config.ts` and `node --test`, by
 *   two different Vitest configs, or by two projects a list-mode config lists it under, fails,
 *   test-named or not; repeated invocations of the same config, project or `node --test`, and the
 *   browser instances of one project under the names Vitest gives them, count as one runner).
 * - An empty test-file set or empty active-runner set fails: the scanner stopped seeing the suite.
 * - A Vitest config listed under `vitest` in the policy file with `"mode": "list"` is not parsed:
 *   its runners claim what the repository's installed Vitest lists for them (`vitest list
 *   --filesOnly --json` with each runner's `--project` and file arguments), for configs built in
 *   code. Without the install, or when Vitest cannot list, that config fails; it never falls back
 *   to the parse. An entry whose config no active runner uses fails as stale.
 *
 * This file walks the commands and reconciles; each runner's argument reading and claims live in
 * `discovery-js.mjs` (Vitest, Playwright, Jest, `node --test`) and `discovery-native.mjs` (pytest,
 * Cargo, CTest).
 *
 * Needs only Node and git (and the install, for a list-mode config). Usage:
 *   node check-test-discovery.mjs [--root <dir>] [--register <path>] [<path>...]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_FILE } from './check-test-quarantine.mjs';
import {
	claimJest,
	claimLexicalVitest,
	claimNodeTest,
	claimPlaywright,
	followJsLaunchers,
	nodeTestTargets,
	parseJestArgs,
	parsePlaywrightArgs,
	parseVitestArgs,
	testImports,
} from './discovery-js.mjs';
import {
	cargoRunKey,
	claimCargo,
	claimCtest,
	claimPytest,
	indexCargo,
	PYTEST_CONFIG_FILES,
	parseCargoCommand,
	parseCtestCommand,
	parsePytestCommand,
	parsePytestConfig,
	pytestRunKey,
	resolveWorkspaceMembers,
} from './discovery-native.mjs';
import {
	CONFIG_NAMES,
	CPP_TEST_FILE,
	dirOf,
	extractLefthookCommands,
	extractWorkflowCommands,
	gitPath,
	globToRegExp,
	INSTALL_COMMANDS,
	joinPosix,
	listCommandFiles,
	listVitestFiles,
	loadPackages,
	loadRegister,
	parseCargoToml,
	parseCmakeTestSources,
	parseJestConfig,
	parsePlaywrightConfig,
	parseVitestConfig,
	readText,
	under,
} from './discovery-parsers.mjs';
import {
	expandShellBlock,
	launchedScript,
	PYTHON,
	stripCommandPrefixes,
	subshellGroups,
	tokenizeShell,
} from './shell-commands.mjs';

export {
	globToRegExp,
	loadRegister,
	parseCargoToml,
	parseCmakeTestSources,
	parseJestConfig,
	parsePlaywrightConfig,
	parsePytestConfig,
	parseVitestConfig,
};

export const DEFAULT_REGISTER = 'scripts/policy/test-discovery.json';

const PYTHON_TEST_FILE = /(^|\/)(?:test_[^/]*|[^/]*_test)\.py$/;
const CPP_TEST_PATH = /(^|\/)tests?\/|_test\.(?:cpp|cc|cxx)$/;
const RUST_TEST_ATTR = /#\[(?:[\w:]+::)?test\b/;

/**
 * The files git lists: `files` holds the index and the untracked, non-ignored files, so a new test
 * is checked before `git add`; `tracked` holds only the index's: what the next commit holds, and so
 * what CI checks out.
 */
function listRepoFiles(root) {
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
	const list = (...args) =>
		execFileSync('git', ['ls-files', '-z', ...args], {
			cwd: root,
			encoding: 'utf8',
			env,
			maxBuffer: 64 * 1024 * 1024,
		})
			.split('\0')
			.filter((file) => file && existsSync(resolve(root, file)));
	const tracked = list('--cached');
	return {
		files: [...tracked, ...list('--others', '--exclude-standard')],
		tracked: new Set(tracked),
	};
}

// The browsers Vitest's providers run (Playwright's and WebdriverIO's).
const BROWSER_INSTANCE = /^(?:(.+) \()?(chromium|firefox|webkit|chrome|edge|safari)\)?$/;

/**
 * The project a Vitest browser instance belongs to: Vitest names an unnamed instance
 * `<project> (<browser>)`, or `<browser>` when the project has no name, so one project run in
 * several browsers lists a file under each. Any other name is its own project. A project's own
 * name that only looks like an instance's (`web (chromium)`) is read as one too.
 */
function browserParent(project) {
	const match = BROWSER_INSTANCE.exec(project);
	if (!match) return project;
	// `web (chromium)` and a bare `chromium`; `web chromium` or `(chromium)` alone are names.
	if (match[1] !== undefined ? !project.endsWith(')') : project.endsWith(')')) return project;
	// Instances of an unnamed project stay apart from the unnamed project itself.
	return match[1] ?? 'browser instances';
}

/**
 * The part of a printed path a checkout lacks, or null: the file it resolves to must be tracked,
 * and the path as printed must be tracked too, or reach it through a tracked link to a folder
 * (`alias/one.test.mjs` where `alias` is a tracked link).
 */
function untrackedPath(tracked, file, printedAs) {
	if (!tracked.has(file)) return file;
	if (printedAs === file || tracked.has(printedAs)) return null;
	const parts = printedAs.split('/');
	for (let n = 1; n < parts.length; n++) if (tracked.has(parts.slice(0, n).join('/'))) return null;
	return printedAs;
}

/**
 * Checks that every tracked test file is claimed by an active test runner (or registered in
 * `unrun`), and reconciles in both directions.
 *
 * CI checks out committed files only, so the reconciliation runs on the index (what the next commit
 * holds) alone: an untracked file can neither keep a runner or an exemption alive, switch a runner
 * on, nor claim a committed test through an import or a `mod` (#3168). A second scan that adds the untracked, non-ignored files
 * reports an untracked test no runner claims, so a new test is checked before `git add`; it also
 * decides whether the scan saw any test or runner at all and names the untracked files a dead
 * runner or stale exemption matches.
 */
export function checkTestDiscovery({
	root = process.cwd(),
	register = DEFAULT_REGISTER,
	paths: given = [],
} = {}) {
	const scopePaths = given.map(gitPath).filter(Boolean);
	const { files, tracked } = listRepoFiles(root);
	const vitestLists = new Map();
	const local = analyzeDiscovery(root, register, scopePaths, files, undefined, vitestLists);
	// With "failUntracked", a test written but never added fails, claimed or not, and so does any
	// file a listed runner runs that git does not track (untracked, ignored or outside the root).
	const untrackedTests = new Set(local.scopedTestFiles.filter((file) => !tracked.has(file)));
	const untrackedIssues = local.failUntracked
		? [
				...[...untrackedTests].map(
					(file) =>
						`${file}: a test file git does not track, so CI never checks it out; \`git add\` it, or delete it.`
				),
				// Report a path once, however many invocations or projects of one config list it.
				...new Set(
					local.runnerFiles
						.map(({ script, label = script, file, printedAs, runs = 'its list command runs' }) => ({
							script: label,
							runs,
							missing: untrackedPath(tracked, file, printedAs),
						}))
						.filter(({ missing }) => missing && !untrackedTests.has(missing))
						.map(
							({ script, runs, missing }) =>
								`${script}: ${runs} ${missing}, which git does not track; \`git add\` it, or stop running it.`
						)
				),
			]
		: [];
	if (files.length === tracked.size)
		return { ...local.result, issues: [...local.result.issues, ...untrackedIssues] };
	const committed = analyzeDiscovery(root, register, scopePaths, [...tracked], local, vitestLists);
	// A runner only untracked files start is not in the committed scan: warn of it dead before
	// `git add` all the same.
	const untrackedDead = local.dead.filter(({ id }) => !committed.runners.has(id));
	const untrackedUnclaimed = local.failUntracked
		? []
		: local.unclaimed.filter(({ file }) => !tracked.has(file));
	const untrackedDuplicates = local.duplicates.filter(({ file }) => !tracked.has(file));
	return {
		...local.result,
		issues: [
			...local.structural,
			...committed.reconciled,
			...untrackedDead.map(({ issue }) => issue),
			...untrackedUnclaimed.map(({ issue }) => issue),
			...untrackedDuplicates.map(({ issue }) => issue),
			...untrackedIssues,
		],
	};
}

/**
 * One scan over `listed`. `local`, the scan that included untracked files, names the untracked
 * files a dead runner or stale exemption matches. Returns the `result`, the `structural` issues
 * (scope, empty scan), the `reconciled` ones, and the `dead` runners' and `unclaimed` test files'
 * issues. `vitestLists` caches `vitest list` results across the two scans.
 */
function analyzeDiscovery(root, register, scopePaths, listed, local, vitestLists) {
	const listedSet = new Set(listed);
	const inScope = (file) => scopePaths.length === 0 || scopePaths.some((p) => under(file, p));

	const policy = loadRegister(root, register);
	const issues = [...policy.issues];
	const structural = [];
	const dead = [];
	const unclaimed = [];
	for (const path of scopePaths) {
		if (!listed.some((file) => under(file, path))) {
			structural.push(`${path}: git lists no file there, so nothing was scanned.`);
		}
	}

	// 1. Collect all tracked test files per language.
	const cargo = indexCargo(root, listed);
	const { cargoInfo, ownerCrate } = cargo;

	const allTestFiles = [];
	const testFilesByLang = { JavaScript: [], Python: [], 'C++': [], Rust: [] };
	const rustUnitTestCrates = new Map();

	for (const file of listed) {
		if (TEST_FILE.test(file)) {
			testFilesByLang.JavaScript.push(file);
			allTestFiles.push({ file, lang: 'JavaScript' });
		} else if (PYTHON_TEST_FILE.test(file)) {
			testFilesByLang.Python.push(file);
			allTestFiles.push({ file, lang: 'Python' });
		} else if (CPP_TEST_FILE.test(file) && CPP_TEST_PATH.test(file)) {
			testFilesByLang['C++'].push(file);
			allTestFiles.push({ file, lang: 'C++' });
		} else if (file.endsWith('.rs')) {
			const crateDir = ownerCrate(file);
			if (crateDir === undefined) continue;
			const rel = crateDir ? file.slice(crateDir.length + 1) : file;
			if (rel.startsWith('tests/')) {
				testFilesByLang.Rust.push(file);
				allTestFiles.push({ file, lang: 'Rust', crateDir, kind: 'integration' });
			} else if (rel.startsWith('src/')) {
				const text = readText(root, file);
				if (text && RUST_TEST_ATTR.test(text)) {
					testFilesByLang.Rust.push(file);
					allTestFiles.push({ file, lang: 'Rust', crateDir, kind: 'unit' });
					const list = rustUnitTestCrates.get(crateDir) ?? [];
					list.push(file);
					rustUnitTestCrates.set(crateDir, list);
				}
			}
		}
	}

	const scopedTests = allTestFiles.filter(({ file }) => inScope(file));
	const scopedTestSet = new Set(scopedTests.map(({ file }) => file));
	const allTestSet = new Set(allTestFiles.map(({ file }) => file));

	// 2. Discover active runners from CI workflows + lefthook.yml (or standalone configs when none exist).
	const { packages, byName, byDir, hasWorkspace } = loadPackages(root, listed, listedSet);
	const workflowFiles = listed.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f));
	const lefthookFiles = listed.filter((f) => /^lefthook\.ya?ml$/.test(f));
	const hasCI = workflowFiles.length > 0 || lefthookFiles.length > 0;

	const lefthookSections = new Map();
	for (const lh of lefthookFiles) {
		const text = readText(root, lh);
		if (!text) continue;
		for (const entry of extractLefthookCommands(text, lh)) {
			const list = lefthookSections.get(entry.section) ?? [];
			list.push(entry);
			lefthookSections.set(entry.section, list);
		}
	}

	const activeRunners = [];
	const activeVitest = new Map();
	const activePlaywright = new Map();
	const activeJest = new Map();
	const activeNodeTests = new Map();
	const activeJsLaunchers = new Set();
	const activePytest = new Map();
	const activeCargo = new Map();
	const activeCmake = new Set();
	const invokedCustomRunners = new Set();

	const customRunnerScripts = new Set(policy.runners.map((r) => r.script));
	const visitedScripts = new Set();
	const visitedLefthook = new Set();

	const findConfig = (kind, dir, explicit) => {
		if (explicit) {
			const cand = joinPosix(dir, explicit);
			return listedSet.has(cand) ? cand : null;
		}
		for (const name of CONFIG_NAMES[kind]) {
			const cand = joinPosix(dir, name);
			if (listedSet.has(cand)) return cand;
		}
		return null;
	};

	// Only a list-mode config tells `--project` subsets apart; lexical runners stay keyed as before.
	const projectKey = (configFile, extra) =>
		configFile && policy.vitestList.has(configFile) ? `|${(extra.projects ?? []).join(',')}` : '';
	const recordConfigRunner = (map, kind, invokeDir, configRel, extra = {}) => {
		if (configRel) {
			const configFile = findConfig(kind, invokeDir, configRel);
			if (!configFile) {
				issues.push(
					`${joinPosix(invokeDir, configRel)}: explicit ${kind} --config file is not listed by git.`
				);
				return;
			}
			const key = `${invokeDir}|${configFile}|${(extra.explicitFiles ?? []).join(',')}${projectKey(configFile, extra)}`;
			if (!map.has(key)) map.set(key, { invokeDir, configFile, ...extra });
			return;
		}
		const configFile = findConfig(kind, invokeDir, null);
		const key = `${invokeDir}|${configFile ?? '(default)'}|${(extra.explicitFiles ?? []).join(',')}${projectKey(configFile, extra)}`;
		if (!map.has(key)) map.set(key, { invokeDir, configFile, ...extra });
	};

	const selectPackagesByFilter = (filters) => {
		const matched = new Set();
		for (const rawFilter of filters) {
			const clean = rawFilter.replace(/^\.{3}|\.{3}$/g, '');
			if (byName.has(clean)) {
				matched.add(byName.get(clean));
				continue;
			}
			const norm = gitPath(clean);
			const re = globToRegExp(norm);
			for (const pkg of packages) if (pkg.dir === norm || re.test(pkg.dir)) matched.add(pkg);
		}
		return [...matched];
	};

	const activatePackageScript = (pkg, scriptName) => {
		if (!pkg?.scripts[scriptName]) return;
		const key = `${pkg.dir}#${scriptName}`;
		if (visitedScripts.has(key)) return;
		visitedScripts.add(key);
		interpretShell(pkg.scripts[scriptName], pkg.dir);
	};

	const activateWorkspaceScript = (scriptName) => {
		for (const pkg of hasWorkspace ? packages.filter((p) => p.workspace) : packages) {
			activatePackageScript(pkg, scriptName);
		}
	};

	const activateLefthookSection = (sectionName) => {
		if (visitedLefthook.has(sectionName)) return;
		visitedLefthook.add(sectionName);
		for (const { cwd, cmd } of lefthookSections.get(sectionName) ?? []) {
			interpretShell(cmd, cwd);
		}
	};

	// A runner counts as invoked only where a command starts its script: as the command itself or
	// as the script a launcher starts, never because a token merely names it (`echo run.mjs`, #4252).
	// A path is read from the command's directory; only after `cd $VAR`, which leaves it unknown,
	// is it also read from the root.
	let cwdUnknown = false;
	const creditRunner = (tok, cwd) => {
		if (!tok || tok.includes('$')) return;
		for (const cand of cwdUnknown ? [joinPosix(cwd, tok), gitPath(tok)] : [joinPosix(cwd, tok)]) {
			if (customRunnerScripts.has(cand)) invokedCustomRunners.add(cand);
		}
	};
	const isFileAt = (cwd) => (tok) => listedSet.has(joinPosix(cwd, tok));

	function interpretShell(block, initialCwd) {
		let cwd = initialCwd;
		const outerUnknown = cwdUnknown;
		// A subshell's `cd` ends with it: `(cd pkg && node a.mjs); node run.mjs` runs from here.
		const saved = [];
		for (const segment of expandShellBlock(block)) {
			const group = subshellGroups(tokenizeShell(segment), saved.length);
			for (let k = 0; k < group.opens; k++) saved.push([cwd, cwdUnknown]);
			const args = stripCommandPrefixes(group.tokens);
			if (args[0] === 'cd' && args[1]) {
				if (args[1].includes('$')) cwdUnknown = true;
				else cwd = joinPosix(cwd, args[1]);
			} else if (args.length > 0) dispatchCommand(args, cwd);
			for (let k = 0; k < group.closes; k++) [cwd, cwdUnknown] = saved.pop();
		}
		cwdUnknown = outerUnknown;
	}

	function dispatchCommand(args, cwd) {
		const cmd = args[0];
		creditRunner(cmd, cwd);
		if (cmd === 'node') parseNode(args.slice(1), cwd);
		else if (
			['bash', 'sh', 'zsh', 'dash', 'tsx', 'ts-node', 'bun', 'deno', 'source', '.'].includes(cmd)
		) {
			const started = launchedScript(args, isFileAt(cwd));
			if (started?.code !== undefined) interpretShell(started.code, cwd);
			else if (started) creditRunner(started.script, cwd);
		} else if (cmd === 'lefthook' && args[1] === 'run' && args[2]) activateLefthookSection(args[2]);
		else if (cmd === 'pnpm' || cmd === 'npm' || cmd === 'yarn') parsePackageManager(args, cwd);
		else if (cmd === 'vitest') parseVitest(args.slice(1), cwd);
		else if (cmd === 'playwright') parsePlaywright(args.slice(1), cwd);
		else if (cmd === 'jest') parseJest(args.slice(1), cwd);
		else if (cmd === 'uv' || cmd === 'pytest' || PYTHON.test(cmd)) parsePython(args, cwd);
		else if (cmd === 'cargo') parseCargo(args.slice(1), cwd);
		else if (cmd === 'ctest') parseCtest(args.slice(1), cwd);
	}

	function parsePackageManager(args, cwd) {
		const pm = args[0];
		const filters = [];
		let dir = cwd;
		let recursive = false;
		let isExec = false;
		let i = 1;
		while (i < args.length) {
			const a = args[i];
			if ((a === '-F' || a === '--filter') && args[i + 1]) {
				filters.push(args[++i]);
				i += 1;
			} else if (a.startsWith('--filter=')) {
				filters.push(a.slice('--filter='.length));
				i += 1;
			} else if ((a === '--dir' || a === '-C') && args[i + 1]) {
				const target = args[++i];
				if (!target.includes('$')) dir = joinPosix(cwd, target);
				i += 1;
			} else if (a.startsWith('--dir=')) {
				const target = a.slice('--dir='.length);
				if (!target.includes('$')) dir = joinPosix(cwd, target);
				i += 1;
			} else if (a === '-r' || a === '--recursive') {
				recursive = true;
				i += 1;
			} else if (a === 'exec' || a === 'dlx') {
				isExec = true;
				i += 1;
				break;
			} else if (a === 'run') {
				i += 1;
				break;
			} else if (a.startsWith('-')) i += 1;
			else break;
		}
		const rest = args.slice(i);
		if (rest.length === 0) return;
		const targetPkgs = filters.length > 0 ? selectPackagesByFilter(filters) : [];
		if (isExec) {
			const nested = stripCommandPrefixes(rest);
			if (nested.length === 0) return;
			for (const d of filters.length > 0 ? targetPkgs.map((p) => p.dir) : [dir])
				dispatchCommand(nested, d);
			return;
		}
		const scriptName = rest[0];
		if (recursive) {
			activateWorkspaceScript(scriptName);
			return;
		}
		// `pnpm <bin>` and `yarn <bin>` run a binary when no package script has that name.
		const runBin = (d) => {
			if (pm === 'pnpm' || pm === 'yarn') dispatchCommand(stripCommandPrefixes(rest), d);
		};
		if (filters.length > 0) {
			for (const pkg of targetPkgs) {
				if (pkg.scripts[scriptName]) activatePackageScript(pkg, scriptName);
				else runBin(pkg.dir);
			}
			return;
		}
		const pkg = byDir.get(dir);
		if (pkg?.scripts[scriptName]) activatePackageScript(pkg, scriptName);
		else runBin(dir);
	}

	function parseNode(args, cwd) {
		const started = launchedScript(['node', ...args], isFileAt(cwd));
		if (started?.test) {
			const targets = nodeTestTargets(args);
			const key = `${cwd}|${targets.join(',')}`;
			if (!activeNodeTests.has(key)) activeNodeTests.set(key, { cwd, targets });
			return;
		}
		if (!started) return;
		creditRunner(started.script, cwd);
		const scriptPath = joinPosix(cwd, started.script);
		const argv = args.slice(started.index);
		if (
			scriptPath === 'scripts/affected.mjs' &&
			((argv[0] === 'run' && argv[1] === 'test') || argv[0] === 'check')
		) {
			activateWorkspaceScript('test');
			return;
		}
		if (listedSet.has(scriptPath)) activeJsLaunchers.add(scriptPath);
	}

	function parseVitest(args, cwd) {
		const { configRel, ...extra } = parseVitestArgs(args, cwd);
		// Only list mode reads `projects`; the lexical path does not see a `--project` subset.
		recordConfigRunner(activeVitest, 'vitest', cwd, configRel, extra);
	}

	function parsePlaywright(args, cwd) {
		const run = parsePlaywrightArgs(args);
		if (run) recordConfigRunner(activePlaywright, 'playwright', cwd, run.configRel);
	}

	function parseJest(args, cwd) {
		recordConfigRunner(activeJest, 'jest', cwd, parseJestArgs(args));
	}

	function parsePython(args, cwd) {
		const parsed = parsePytestCommand(args, cwd);
		if (parsed?.launch) creditRunner(parsed.launch, parsed.cwd);
		else if (parsed?.dispatch) dispatchCommand(parsed.dispatch, parsed.cwd);
		else if (parsed?.run) {
			const key = pytestRunKey(parsed.run);
			if (!activePytest.has(key)) activePytest.set(key, parsed.run);
		}
	}

	function parseCargo(args, cwd) {
		const run = parseCargoCommand(args, cwd);
		if (!run) return;
		const key = cargoRunKey(run);
		if (!activeCargo.has(key)) activeCargo.set(key, run);
	}

	function parseCtest(args, cwd) {
		const dir = parseCtestCommand(args, cwd, listedSet);
		if (dir !== null) activeCmake.add(dir);
	}

	if (hasCI) {
		for (const wf of workflowFiles) {
			const text = readText(root, wf);
			if (text)
				for (const { cwd, cmd } of extractWorkflowCommands(text, wf)) interpretShell(cmd, cwd);
		}
		for (const sectionName of lefthookSections.keys()) activateLefthookSection(sectionName);
	} else {
		for (const pkg of packages) {
			for (const name of Object.keys(pkg.scripts)) {
				if (name === 'test' || name.startsWith('test:')) activatePackageScript(pkg, name);
			}
			if (pkg.jest) recordConfigRunner(activeJest, 'jest', pkg.dir, null);
		}
		const coveredCargoMembers = new Set();
		for (const [dir, info] of cargoInfo.entries()) {
			if (info.members.length > 0) {
				for (const member of resolveWorkspaceMembers(cargo, dir)) {
					if (member !== dir) coveredCargoMembers.add(member);
				}
			}
		}
		for (const file of listed) {
			const base = posix.basename(file);
			const dir = dirOf(file);
			if (
				/^vitest(\.[\w-]+)?\.config(\.[\w-]+)?\.[cm]?[jt]s$|^vitest\.(workspace|projects)\.[cm]?[jt]s$/.test(
					base
				)
			) {
				const text = readText(root, file);
				if (
					policy.vitestList.has(file) ||
					(text && !parseVitestConfig(text, file, root).isStorybook)
				)
					recordConfigRunner(activeVitest, 'vitest', dir, base, { explicitFiles: [] });
			} else if (/^vite(\.[\w-]+)?\.config(\.[\w-]+)?\.[cm]?[jt]s$/.test(base)) {
				const text = readText(root, file);
				const parsed = text ? parseVitestConfig(text, file, root) : null;
				// A list-mode config is read by Vitest, so a `test` block built in code still counts.
				if (policy.vitestList.has(file) || (parsed?.hasTest && !parsed.isStorybook))
					recordConfigRunner(activeVitest, 'vitest', dir, base, { explicitFiles: [] });
			} else if (/^playwright(\.[\w-]+)?\.config\.[cm]?[jt]s$/.test(base)) {
				recordConfigRunner(activePlaywright, 'playwright', dir, base);
			} else if (/^jest(\.[\w-]+)?\.config\.[cm]?[jt]s$|^jest\.config\.json$/.test(base)) {
				recordConfigRunner(activeJest, 'jest', dir, base);
			} else if (PYTEST_CONFIG_FILES.includes(base)) {
				const parsed = parsePytestConfig(readText(root, file) ?? '', base);
				// Unrelated setup.cfg files (e.g. [flake8], [metadata]) activate pytest only when
				// they carry [tool:pytest]; otherwise a root or sibling setup.cfg would claim tests.
				if (
					parsed.configured ||
					(base !== 'setup.cfg' && testFilesByLang.Python.some((f) => under(f, dir)))
				) {
					const key = `${dir}|||`;
					if (!activePytest.has(key))
						activePytest.set(key, { cwd: dir, paths: [], ignores: [], ignoreGlobs: [] });
				}
			} else if (base === 'Cargo.toml') {
				if (coveredCargoMembers.has(dir)) continue;
				const ws = Boolean(cargoInfo.get(dir)?.members.length);
				const key = `${dir}|${ws}|false|false|||`;
				if (!activeCargo.has(key))
					activeCargo.set(key, {
						cwd: dir,
						workspace: ws,
						libOnly: false,
						testsFlag: false,
						onlyTests: [],
						packages: [],
						excludes: [],
					});
			} else if (base === 'CMakeLists.txt') {
				const text = readText(root, file);
				if (
					text &&
					/\b(?:add_test|gtest_discover_tests|catch_discover_tests|doctest_discover_tests)\s*\(/i.test(
						text
					)
				) {
					activeCmake.add(dir);
				}
			}
		}
		for (const r of policy.runners) if (listedSet.has(r.script)) invokedCustomRunners.add(r.script);
	}

	// 3. Follow active JS test-launcher scripts (`--test` drivers).
	// A listed runner's own output says what it runs, so its script is not read for paths.
	const launched = followJsLaunchers(
		{ root, listed, listedSet, allTestSet },
		activeJsLaunchers,
		policy.runners.filter((runner) => runner.kind === 'list').map((runner) => runner.script)
	);
	activeRunners.push(...launched.runners);
	const activeDirectJs = launched.direct;

	// 4. Resolve claimed files for every active runner.
	const claimedBy = new Map();
	const logicalClaimedBy = new Map();
	const recordClaim = (file, runnerId, logicalId = runnerId) => {
		const set = claimedBy.get(file) ?? new Set();
		set.add(runnerId);
		claimedBy.set(file, set);
		if (logicalId) {
			const logical = logicalClaimedBy.get(file) ?? new Set();
			logical.add(logicalId);
			logicalClaimedBy.set(file, logical);
		}
	};
	// A runner and its claims, under `claimId` when given; `logicalId` names the runner its
	// repeated invocations count as (by default, the claim's).
	const addRunner = ({ logicalId, claimId, ...runner }) => {
		activeRunners.push(runner);
		for (const f of runner.claimed) recordClaim(f, claimId ?? runner.id, logicalId);
	};

	// Activate Vitest configs driven by declared scripts before resolving Vitest runners.
	for (const runner of policy.runners) {
		if (runner.kind !== 'vitest') continue;
		if (!listedSet.has(runner.script)) {
			issues.push(`${register}: runner script ${runner.script} is not listed by git.`);
			continue;
		}
		if (hasCI && !invokedCustomRunners.has(runner.script)) {
			issues.push(
				`${register}: runner script ${runner.script} is not invoked by any workflow or hook.`
			);
			continue;
		}
		if (!listedSet.has(runner.vitest)) {
			issues.push(
				`${register}: runner script ${runner.script} references Vitest config ${runner.vitest}, which is not listed by git.`
			);
			continue;
		}
		if (
			runner.cwd !== null &&
			runner.cwd !== '' &&
			!listed.some((f) => f.startsWith(`${runner.cwd}/`))
		) {
			issues.push(
				`${register}: runner script ${runner.script} has cwd "${runner.cwd}", where git lists no file.`
			);
			continue;
		}
		if (runner.projects.length > 0 && !policy.vitestList.has(runner.vitest)) {
			issues.push(
				`${register}: runner script ${runner.script} specifies "projects" for ${runner.vitest}, which requires {"config": "${runner.vitest}", "mode": "list"} under "vitest" (lexical parsing cannot filter by project).`
			);
			continue;
		}
		const invokeDir = runner.cwd ?? dirOf(runner.vitest);
		const configRel = invokeDir ? posix.relative(invokeDir, runner.vitest) : runner.vitest;
		recordConfigRunner(activeVitest, 'vitest', invokeDir, configRel, {
			explicitFiles: [],
			projects: runner.projects,
		});
	}

	const jsTestFiles = testFilesByLang.JavaScript;

	// Every file a listed runner or a list-mode Vitest config runs, by the path it uses.
	const runnerFiles = [];
	// The projects of each list-mode config that collect each file, for files not test-named.
	const collectedBy = new Map();

	// 4a. Vitest
	const installHint =
		INSTALL_COMMANDS.find(([lockfile]) => listedSet.has(lockfile))?.[1] ?? 'npm install';
	const startedListConfigs = new Set();
	for (const run of activeVitest.values()) {
		const { invokeDir, configFile, explicitFiles, projects = [] } = run;
		const runnerId = configFile ?? `${invokeDir || '.'} (vitest default)`;
		if (configFile && policy.vitestList.has(configFile)) {
			startedListConfigs.add(configFile);
			// A scoped run lists only runners started at, above or below a scope path.
			if (
				scopePaths.length > 0 &&
				!scopePaths.some((p) => under(p, invokeDir) || under(invokeDir, p))
			)
				continue;
			// Vitest reads file arguments as filters on what the config collects, so pass them on.
			const filters = explicitFiles.map((f) => gitPath(posix.relative(invokeDir, f)));
			const key = JSON.stringify([invokeDir, configFile, filters, projects]);
			if (!vitestLists.has(key)) {
				vitestLists.set(
					key,
					listVitestFiles(root, invokeDir, configFile, installHint, filters, projects)
				);
			}
			const listing = vitestLists.get(key);
			if (listing.error) {
				issues.push(listing.error);
				continue;
			}
			const claimed = new Set(listing.files.filter((f) => allTestSet.has(f)));
			const selected = [...projects.map((name) => `--project=${name}`), ...explicitFiles];
			const id = selected.length > 0 ? `${runnerId} [${selected.join(', ')}]` : runnerId;
			activeRunners.push({ id, lang: 'JavaScript', claimed, dir: invokeDir });
			// Vitest prints a row per project and file, and runs the file once per row: each project
			// is its own logical runner, so two projects collecting one file is an overlap. A
			// browser config's instances are one project run in several browsers, and count as one.
			for (const { file, printedAs, project } of listing.rows) {
				const name = browserParent(project);
				if (claimed.has(file))
					recordClaim(file, runnerId, name ? `${runnerId} (project ${name})` : runnerId);
				// Across every listing of the config, as `--project` runs list one project each.
				const key = `${runnerId}\0${file}`;
				const seen = collectedBy.get(key) ?? { runnerId, file, names: new Set() };
				seen.names.add(name);
				collectedBy.set(key, seen);
				// A checkout must hold every file Vitest runs, test-named for this scan or not.
				runnerFiles.push({ script: id, label: runnerId, file, printedAs, runs: 'Vitest lists' });
			}
			continue;
		}
		const lexical = claimLexicalVitest({ root, listed, jsTestFiles, allTestSet }, run);
		if (lexical) addRunner(lexical);
	}

	// 4b. Playwright
	for (const run of activePlaywright.values())
		addRunner(claimPlaywright({ root, jsTestFiles }, run));

	// 4c. Jest
	for (const run of activeJest.values()) addRunner(claimJest({ root, jsTestFiles, byDir }, run));

	// 4d. Direct `node --test` invocations + JS launchers + transitive static imports between JS test files
	for (const run of activeNodeTests.values())
		addRunner(claimNodeTest({ jsTestFiles, allTestSet }, run));
	for (const f of activeDirectJs) recordClaim(f, 'js launcher', 'node --test');
	const seeds = [...claimedBy.keys()].filter((f) => TEST_FILE.test(f));
	for (const { file, importer } of testImports({ root, listedSet, allTestSet }, seeds))
		recordClaim(file, `imported by ${importer}`, null);

	// 4e. Pytest
	for (const run of activePytest.values())
		addRunner(claimPytest({ root, listedSet, pythonFiles: testFilesByLang.Python }, run));

	// 4f. CMake / CTest
	for (const projectDir of activeCmake)
		addRunner(claimCtest({ root, listedSet, allTestSet }, projectDir));

	// 4g. Cargo
	const crates = { ...cargo, root, rustFiles: testFilesByLang.Rust, rustUnitTestCrates };
	for (const run of activeCargo.values()) addRunner(claimCargo(crates, run));

	// 4h. Custom glob and listed runners declared in policy register
	for (const runner of policy.runners) {
		if (runner.kind === 'vitest') continue;
		if (!listedSet.has(runner.script)) {
			issues.push(`${register}: runner script ${runner.script} is not listed by git.`);
			continue;
		}
		if (hasCI && !invokedCustomRunners.has(runner.script)) {
			issues.push(
				`${register}: runner script ${runner.script} is not invoked by any workflow or hook.`
			);
			continue;
		}
		const claimed = new Set();
		if (runner.kind === 'list') {
			// The command's own output, not the policy, says what the runner runs.
			const key = `list:${runner.script}:${JSON.stringify(runner.list)}`;
			if (!vitestLists.has(key))
				vitestLists.set(key, listCommandFiles(root, runner.script, runner.list));
			const { files: printed, error } = vitestLists.get(key);
			if (error) {
				issues.push(error);
				continue;
			}
			const testSet = new Set(allTestFiles.map(({ file }) => file));
			for (const { file, printedAs, exists } of printed) {
				if (!exists) {
					issues.push(
						`${runner.script}: its list command prints ${printedAs}, which does not exist; fix the list it prints.`
					);
					continue;
				}
				if (testSet.has(file)) {
					claimed.add(file);
					recordClaim(file, runner.script);
				}
				// A checkout must hold both the file and the path the runner uses to reach it.
				runnerFiles.push({ script: runner.script, file, printedAs });
			}
			activeRunners.push({ id: runner.script, lang: 'custom', claimed, dir: dirOf(runner.script) });
			continue;
		}
		const inc = runner.include.map(globToRegExp);
		const exc = runner.exclude.map(globToRegExp);
		for (const { file } of allTestFiles) {
			if (inc.some((re) => re.test(file)) && !exc.some((re) => re.test(file))) {
				claimed.add(file);
				recordClaim(file, runner.script);
			}
		}
		activeRunners.push({ id: runner.script, lang: 'custom', claimed, dir: dirOf(runner.script) });
	}

	// 5. Reconcile in both directions.
	if (scopedTests.length === 0) {
		structural.push('The scan found no test file: it stopped seeing the suite it guards.');
	}
	const scopedRunners =
		scopePaths.length === 0
			? activeRunners
			: activeRunners.filter(
					(r) =>
						[...r.claimed].some((f) => scopedTestSet.has(f)) ||
						(r.dir !== undefined && scopePaths.some((p) => under(r.dir, p)))
				);
	if (scopedRunners.length === 0) {
		structural.push(
			'No active test runner was discovered: check workflow, hook and runner config parsing.'
		);
	}
	// In the committed scan, a dead runner or stale exemption may still match untracked files.
	const untrackedNote = (files) => {
		const extra = files.filter((file) => !listedSet.has(file));
		if (extra.length === 0) return '';
		const named = `${extra.slice(0, 3).join(', ')}${extra.length > 3 ? ', ...' : ''}`;
		return ` (it matches only untracked ${extra.length === 1 ? 'file' : 'files'} ${named}, which CI does not check out; \`git add\` ${extra.length === 1 ? 'it' : 'them'})`;
	};
	for (const runner of scopedRunners) {
		if (runner.claimed.size === 0) {
			const seen = local?.runners.get(runner.id) ?? [];
			const issue = `${runner.id}: active test runner matched no tracked test file${untrackedNote([...seen])}; fix its include globs or remove the dead runner.`;
			issues.push(issue);
			dead.push({ id: runner.id, issue });
		}
	}

	const unrunEntries = [...policy.unrun.entries()];
	const isExempted = (file) => unrunEntries.some(([prefix]) => under(file, prefix));
	let exemptedCount = 0;
	for (const { file, lang } of scopedTests) {
		if (claimedBy.has(file)) continue;
		if (isExempted(file)) {
			exemptedCount += 1;
			continue;
		}
		const issue = `${file} (${lang}): not claimed by any active test runner. Wire it into a runner/workflow, or register {path, owner, reason, issue} under "unrun" in ${register}.`;
		issues.push(issue);
		unclaimed.push({ file, issue });
	}

	const duplicates = [];
	if (policy.exclusive) {
		for (const { file, lang } of scopedTests) {
			const runners = [...(logicalClaimedBy.get(file) ?? [])].sort();
			if (runners.length > 1) {
				const issue = `${file} (${lang}): claimed by multiple active test runners (${runners.join(', ')}); change one runner (its include/exclude, targets or paths) so each test file has one runner.`;
				issues.push(issue);
				duplicates.push({ file, issue });
			}
		}
		// A tracked file a list-mode config collects that is not test-named is outside the claim
		// scan, but still runs once per project.
		for (const { runnerId, file, names } of collectedBy.values()) {
			if (names.size < 2 || allTestSet.has(file) || !listedSet.has(file) || !inScope(file))
				continue;
			if (duplicates.some((d) => d.file === file)) continue;
			const named = [...names]
				.sort()
				.map((name) => (name ? `${runnerId} (project ${name})` : runnerId));
			const issue = `${file} (JavaScript): collected by several projects of one Vitest config (${named.join(', ')}); change one project's include or exclude so each file has one runner.`;
			issues.push(issue);
			duplicates.push({ file, issue });
		}
	}

	for (const [prefix] of unrunEntries) {
		if (scopePaths.length > 0 && !scopePaths.some((p) => under(prefix, p) || under(p, prefix)))
			continue;
		const matching = allTestFiles.filter(({ file }) => under(file, prefix)).map(({ file }) => file);
		if (matching.length === 0) {
			const seen = (local?.testFiles ?? []).filter((file) => under(file, prefix));
			issues.push(
				`${register}: unrun entry "${prefix}" matches no tracked test file${untrackedNote(seen)}; delete or correct the stale entry.`
			);
			continue;
		}
		const recovered = matching.filter((file) => claimedBy.has(file));
		if (recovered.length > 0) {
			const sample = recovered[0];
			const runner = [...claimedBy.get(sample)][0];
			issues.push(
				`${register}: unrun entry "${prefix}" matches ${recovered.length} test file(s) already claimed by ${runner} (e.g. ${sample}); delete or narrow the exemption.`
			);
		}
	}

	for (const config of policy.vitestList.keys()) {
		if (scopePaths.length > 0 && !scopePaths.some((p) => under(config, p) || under(p, config)))
			continue;
		if (!listedSet.has(config)) {
			issues.push(
				`${register}: vitest entry ${config} is not listed by git; delete or correct the stale entry.`
			);
		} else if (!startedListConfigs.has(config)) {
			issues.push(
				`${register}: vitest entry ${config}: no active Vitest runner uses this config (no workflow, hook or test script starts Vitest with it); delete the stale entry or wire the config in.`
			);
		}
	}

	return {
		result: {
			files: scopedTests.length,
			claimed: scopedTests.filter(({ file }) => claimedBy.has(file)).length,
			runners: scopedRunners.length,
			exempted: exemptedCount,
			languages: Object.fromEntries(
				Object.entries(testFilesByLang).map(([lang, files]) => [
					lang,
					files.filter((f) => scopedTestSet.has(f)).length,
				])
			),
			issues: [...structural, ...issues],
		},
		structural,
		reconciled: issues,
		dead,
		unclaimed,
		duplicates,
		runners: new Map(activeRunners.map((r) => [r.id, r.claimed])),
		testFiles: allTestFiles.map(({ file }) => file),
		scopedTestFiles: scopedTests.map(({ file }) => file),
		// Every file a listed runner in scope runs, whatever the scan's paths.
		runnerFiles: runnerFiles.filter(({ script }) => scopedRunners.some((r) => r.id === script)),
		failUntracked: policy.failUntracked,
	};
}

function parseArguments(argv) {
	const options = { paths: [] };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--root') options.root = resolve(argv[++i]);
		else if (argv[i] === '--register') options.register = argv[++i];
		else options.paths.push(argv[i]);
	}
	return options;
}

// Compare real paths: run through a symlinked skills folder, argv names the link while
// import.meta.url names the target, and a plain comparison would skip the check and exit 0.
if (
	process.argv[1] &&
	realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
	try {
		const result = checkTestDiscovery(parseArguments(process.argv.slice(2)));
		if (result.issues.length > 0) {
			console.error(`Test discovery check failed with ${result.issues.length} issue(s):`);
			for (const issue of result.issues) console.error(`- ${issue}`);
			process.exitCode = 1;
		} else {
			console.log(
				`Test discovery check passed: ${result.files} test files (${result.claimed} claimed by ${result.runners} active runners, ${result.exempted} registered unrun).`
			);
		}
	} catch (cause) {
		console.error(cause instanceof Error ? cause.message : String(cause));
		process.exitCode = 1;
	}
}
