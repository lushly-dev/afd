/**
 * The pytest, Cargo and CTest analyzers of `check-test-discovery.mjs`: each reads a command that
 * starts the runner into a run, and resolves the test files a run claims. Pure functions over the
 * files git lists; the check owns the shell walk that finds the commands and the reconciliation.
 */
import { posix, resolve } from 'node:path';
import {
	dirOf,
	gitPath,
	globToRegExp,
	joinPosix,
	PYTEST_VALUE_FLAGS,
	parseCargoToml,
	parseCmakeTestSources,
	readText,
	UV_VALUE_FLAGS,
	under,
} from './discovery-parsers.mjs';
import { launchedScript, PYTHON, tokenizeShell } from './shell-commands.mjs';

// Pytest

function extractIniSection(text, headerRe, nextSectionRe) {
	const lines = text.split(/\r?\n/);
	const start = lines.findIndex((line) => headerRe.test(line));
	if (start === -1) return null;
	const body = [];
	for (let i = start + 1; i < lines.length; i++) {
		if (nextSectionRe.test(lines[i])) break;
		body.push(lines[i]);
	}
	return body;
}

export function parsePytestConfig(text, filename) {
	if (filename.endsWith('.toml')) {
		const body = extractIniSection(
			text,
			/^[ \t]*\[tool\.pytest\.ini_options\][ \t]*(?:#.*)?$/,
			/^[ \t]*\[+[^\]"'=,\s]+\]+[ \t]*(?:#.*)?$/
		);
		if (!body) return { configured: false, testpaths: null, norecursedirs: null };
		const section = body.join('\n');
		const readList = (key) => {
			const start = new RegExp(`^\\s*${key}\\s*=\\s*`, 'm').exec(section);
			if (!start) return null;
			// A quoted glob can itself contain ']', so only stop outside strings and comments.
			const tail = section.slice(start.index + start[0].length);
			const array = tail.startsWith('[');
			if (!array && (key !== 'norecursedirs' || !/^["']/.test(tail))) return null;
			const items = [];
			const tokens = /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'[^']*'|#[^\n]*|\]/g;
			for (const [token] of tail.matchAll(tokens)) {
				if (token === ']') return key === 'testpaths' ? items.map(gitPath) : items;
				if (token.startsWith('#')) continue;
				const quotes = token.startsWith('"""') || token.startsWith("'''") ? 3 : 1;
				const raw = token.slice(quotes, -quotes).replace(/^\r?\n/, '');
				const value = token.startsWith('"')
					? raw.replace(/\\(?:["\\bfnrt]|u[\da-fA-F]{4})/g, (sequence) =>
							JSON.parse(`"${sequence}"`)
						)
					: raw;
				if (!array) return tokenizeShell(value, { pythonShlex: true });
				items.push(value);
			}
			return null;
		};
		return {
			configured: true,
			testpaths: readList('testpaths'),
			norecursedirs: readList('norecursedirs'),
		};
	}
	// pytest reads `[tool:pytest]` only in setup.cfg (rejecting legacy `[pytest]` there) and
	// `[pytest]` only in pytest.ini / tox.ini.
	const headerRe =
		posix.basename(filename) === 'setup.cfg'
			? /^[ \t]*\[tool:pytest\][ \t]*(?:[#;].*)?$/
			: /^[ \t]*\[pytest\][ \t]*(?:[#;].*)?$/;
	const body = extractIniSection(text, headerRe, /^\[[^\]]+\][ \t]*(?:[#;].*)?$/);
	if (!body) return { configured: false, testpaths: null, norecursedirs: null };
	const readIniList = (key) => {
		const keyRe = new RegExp(`^([ \\t]*)${key}[ \\t]*=[ \\t]*(.*)$`);
		const idx = body.findIndex((line) => keyRe.test(line));
		if (idx === -1) return null;
		const [, indent, first] = keyRe.exec(body[idx]);
		const chunks = [first];
		for (let i = idx + 1; i < body.length; i++) {
			const line = body[i];
			if (!line.trim() || /^[ \t]*[#;]/.test(line)) continue;
			if (/^[ \t]*/.exec(line)[0].length <= indent.length) break;
			chunks.push(line);
		}
		// pytest reads norecursedirs as shell-style arguments, including quoted spaces.
		const value = chunks.join(' ').trim();
		const items =
			key === 'norecursedirs'
				? tokenizeShell(value, { pythonShlex: true })
				: value.split(/\s+/).filter(Boolean);
		if (!items.length) return null;
		return key === 'testpaths' ? items.map(gitPath) : items;
	};
	return {
		configured: true,
		testpaths: readIniList('testpaths'),
		norecursedirs: readIniList('norecursedirs'),
	};
}

/** Pytest's config lookup order: the first configured file wins. */
export const PYTEST_CONFIG_FILES = ['pytest.ini', 'pyproject.toml', 'tox.ini', 'setup.cfg'];

/**
 * Reads a `uv`, `pytest` or `python` command. Returns `{run}` for a pytest run, `{launch, cwd}`
 * for a Python script it starts, `{dispatch, cwd}` for another command `uv run` starts, or null.
 */
export function parsePytestCommand(args, cwd) {
	let runCwd = cwd;
	let i = 0;
	if (args[0] === 'uv') {
		if (args[1] !== 'run') return null;
		i = 2;
		while (i < args.length && args[i].startsWith('-')) {
			const a = args[i];
			if (a.startsWith('--project=') || a.startsWith('--directory=')) {
				const val = a.slice(a.indexOf('=') + 1);
				if (val && !val.includes('$')) runCwd = joinPosix(cwd, val);
				i += 1;
				continue;
			}
			if (UV_VALUE_FLAGS.has(a)) {
				const val = args[++i];
				if ((a === '--project' || a === '--directory') && val && !val.includes('$')) {
					runCwd = joinPosix(cwd, val);
				}
			}
			i += 1;
		}
	}
	if (PYTHON.test(args[i] ?? '')) {
		if (args[i + 1] === '-m' && args[i + 2] === 'pytest') i += 3;
		else {
			const started = launchedScript(args.slice(i));
			return started ? { launch: started.script, cwd: runCwd } : null;
		}
	} else if (args[i] === 'pytest') i += 1;
	else {
		// `uv run` starts its command (`uv run bash s.sh`, `uv run node s.mjs`) or a script itself.
		return args[0] === 'uv' && args[i] ? { dispatch: args.slice(i), cwd: runCwd } : null;
	}

	const paths = [];
	const ignores = [];
	const ignoreGlobs = [];
	for (; i < args.length; i++) {
		const a = args[i];
		if (a === '--ignore' && args[i + 1]) ignores.push(gitPath(args[++i]));
		else if (a.startsWith('--ignore=')) ignores.push(gitPath(a.slice('--ignore='.length)));
		else if (a === '--ignore-glob' && args[i + 1]) ignoreGlobs.push(gitPath(args[++i]));
		else if (a.startsWith('--ignore-glob='))
			ignoreGlobs.push(gitPath(a.slice('--ignore-glob='.length)));
		else if (PYTEST_VALUE_FLAGS.has(a)) i += 1;
		else if (!a.startsWith('-')) paths.push(gitPath(a));
	}
	return { run: { cwd: runCwd, paths, ignores, ignoreGlobs } };
}

/** One key per distinct pytest run, so a repeated command counts once. */
export const pytestRunKey = ({ cwd, paths, ignores, ignoreGlobs }) =>
	`${cwd}|${paths.join(',')}|${ignores.join(',')}|${ignoreGlobs.join(',')}`;

// pytest's fnmatch_ex checks a basename unless the pattern contains a separator.
// Path patterns match a suffix of the collection path and '*' can span separators.
function pytestDirectoryPattern(pattern) {
	if (process.platform === 'win32') pattern = pattern.replaceAll('\\', '/');
	const pathPattern = pattern.includes('/');
	const prefix = pathPattern && !posix.isAbsolute(pattern) ? '(?:^|/)' : '^';
	let source = prefix;
	for (const [token] of pattern.matchAll(/\*+|\[(?:!.|[^!])[^\]]*\]|./gsu)) {
		if (token.startsWith('*')) source += '.*';
		else if (token === '?') source += '.';
		else if (token.length > 1 && token.startsWith('[')) {
			const negated = token.startsWith('[!') && token.length > 3;
			const chars = token.slice(negated ? 2 : 1, -1);
			// Discard backwards ranges without turning an adjacent literal '-' into a range.
			const literal = (c) => c.replace(/[\\\]^-]/g, '\\$&');
			const group = chars.replace(/(.)-(.)|./gsu, (part, lo, hi) => {
				if (lo === undefined) return literal(part);
				return lo.codePointAt(0) <= hi.codePointAt(0) ? `${literal(lo)}-${literal(hi)}` : '';
			});
			source += `[${negated ? '^' : ''}${group}]`;
		} else source += token.replace(/[.+^$()|[\]{}\\]/g, '\\$&');
	}
	const re = new RegExp(`${source}$`, process.platform === 'win32' ? 'isu' : 'su');
	return (dir) => re.test(pathPattern ? dir : posix.basename(dir));
}

/** A run's runner: the Python test files under its paths or configured testpaths. */
export function claimPytest(
	{ root, listedSet, pythonFiles },
	{ cwd, paths, ignores, ignoreGlobs }
) {
	let cfgTestpaths = null;
	let norecursedirs = [];
	for (const cfgName of PYTEST_CONFIG_FILES) {
		const cfgPath = joinPosix(cwd, cfgName);
		if (!listedSet.has(cfgPath)) continue;
		const parsed = parsePytestConfig(readText(root, cfgPath) ?? '', cfgName);
		// pytest always uses pytest.ini when present, even without a [pytest] section.
		if (!parsed.configured) {
			if (cfgName === 'pytest.ini') break;
			continue;
		}
		if (parsed.norecursedirs) norecursedirs = parsed.norecursedirs;
		if (parsed.testpaths?.length) cfgTestpaths = parsed.testpaths;
		break;
	}
	const searchRoots = paths.length > 0 ? paths : (cfgTestpaths ?? ['']);
	const resolvedRoots = searchRoots.map((p) => joinPosix(cwd, p));
	const resolvedIgnores = ignores.map((p) => joinPosix(cwd, p));
	const ignoreGlobRes = ignoreGlobs.map((g) => globToRegExp(joinPosix(cwd, g)));
	const excludedDirs = norecursedirs.map(pytestDirectoryPattern);
	const claimed = new Set();
	for (const file of pythonFiles) {
		if (resolvedIgnores.some((ig) => under(file, ig))) continue;
		if (ignoreGlobRes.some((re) => re.test(file))) continue;
		// Only directories traversed below a collection root can stop recursion.
		const reachable = resolvedRoots.some((start) => {
			if (!under(file, start)) return false;
			if (!excludedDirs.length || file === start) return true;
			for (let dir = dirOf(file); dir && dir !== start; dir = dirOf(dir)) {
				const absolute = gitPath(resolve(root, dir));
				if (excludedDirs.some((matches) => matches(absolute))) return false;
			}
			return true;
		});
		if (!reachable) continue;
		claimed.add(file);
	}
	return {
		id: `pytest (${cwd || '.'}${paths.length ? ` ${paths.join(' ')}` : ''})`,
		logicalId: `pytest (${cwd || '.'})`,
		lang: 'Python',
		claimed,
		dir: cwd,
	};
}

// Cargo

/** The crates git lists: each `Cargo.toml` parsed by its folder, and the crate owning a file. */
export function indexCargo(root, listed) {
	const cargoFiles = listed.filter((f) => posix.basename(f) === 'Cargo.toml');
	const cargoDirs = cargoFiles.map(dirOf).sort((a, b) => b.length - a.length);
	const cargoInfo = new Map();
	for (const cf of cargoFiles) {
		const text = readText(root, cf);
		if (text) cargoInfo.set(dirOf(cf), { file: cf, ...parseCargoToml(text) });
	}
	const ownerCrate = (file) => cargoDirs.find((dir) => under(file, dir));
	return { cargoDirs, cargoInfo, ownerCrate };
}

/** Reads `cargo [+toolchain] test ...` into a run, or null for another subcommand or a doc run. */
export function parseCargoCommand(rawArgs, cwd) {
	const args = rawArgs[0]?.startsWith('+') ? rawArgs.slice(1) : rawArgs;
	if (args[0] !== 'test') return null;
	let manifestCwd = cwd;
	let workspace = false;
	let libOnly = false;
	let testsFlag = false;
	let docOrNonTestTarget = false;
	const pkgs = [];
	const excludes = [];
	const onlyTests = [];
	for (let i = 1; i < args.length; i++) {
		const a = args[i];
		if (a === '--') break;
		if (a === '--workspace' || a === '--all') workspace = true;
		else if (a === '--lib') libOnly = true;
		else if (a === '--tests') testsFlag = true;
		else if (['--doc', '--bins', '--examples', '--benches'].includes(a)) docOrNonTestTarget = true;
		else if (['--bin', '--example', '--bench'].includes(a)) {
			docOrNonTestTarget = true;
			i += 1;
		} else if (/^--(?:bin|example|bench)=/.test(a)) docOrNonTestTarget = true;
		else if (a === '--test' && args[i + 1]) onlyTests.push(args[++i]);
		else if (a.startsWith('--test=')) onlyTests.push(a.slice('--test='.length));
		else if ((a === '-p' || a === '--package') && args[i + 1]) pkgs.push(args[++i]);
		else if (a.startsWith('--package=')) pkgs.push(a.slice('--package='.length));
		else if (a === '--exclude' && args[i + 1]) excludes.push(args[++i]);
		else if (a.startsWith('--exclude=')) excludes.push(a.slice('--exclude='.length));
		else if (a === '--manifest-path' && args[i + 1] && !args[i + 1].includes('$'))
			manifestCwd = dirOf(joinPosix(cwd, args[++i]));
		else if (a.startsWith('--manifest-path=') && !a.includes('$'))
			manifestCwd = dirOf(joinPosix(cwd, a.slice('--manifest-path='.length)));
	}
	if (docOrNonTestTarget && !libOnly && !testsFlag && onlyTests.length === 0) return null;
	return {
		cwd: manifestCwd,
		workspace,
		libOnly,
		testsFlag,
		onlyTests,
		packages: pkgs,
		excludes,
	};
}

/** One key per distinct Cargo run; sorts the run's lists in place, as its label reads them. */
export const cargoRunKey = (run) =>
	`${run.cwd}|${run.workspace}|${run.libOnly}|${run.testsFlag}|${run.onlyTests.sort().join(',')}|${run.packages.sort().join(',')}|${run.excludes.sort().join(',')}`;

/** The member crate folders of the workspace at `wsDir`, or `[wsDir]` for a lone crate. */
export function resolveWorkspaceMembers({ cargoInfo, cargoDirs }, wsDir) {
	const ws = cargoInfo.get(wsDir);
	if (!ws || ws.members.length === 0) return [wsDir];
	const memberRes = ws.members.map((m) => globToRegExp(joinPosix(wsDir, m)));
	const excludeRes = ws.exclude.map((e) => globToRegExp(joinPosix(wsDir, e)));
	const members = cargoDirs.filter(
		(dir) =>
			under(dir, wsDir) &&
			memberRes.some((re) => re.test(dir)) &&
			!excludeRes.some((re) => re.test(dir))
	);
	if (ws.name && !members.includes(wsDir) && !excludeRes.some((re) => re.test(wsDir))) {
		members.push(wsDir);
	}
	return members;
}

/** The unit-test sources and the integration-test targets, with the modules they reach. */
function collectRustCrateTests(cargo, crateDir, { libOnly, testsFlag, onlyTests }) {
	const { root, cargoInfo, ownerCrate, rustUnitTestCrates, rustFiles } = cargo;
	const info = cargoInfo.get(crateDir);
	const claimed = new Set();
	const runAll = !libOnly && !testsFlag && onlyTests.length === 0;
	if (runAll || libOnly || testsFlag) {
		for (const f of rustUnitTestCrates.get(crateDir) ?? []) claimed.add(f);
	}
	if (libOnly && !testsFlag && onlyTests.length === 0) return claimed;

	const crateTests = rustFiles.filter((f) => {
		if (!under(f, crateDir) || ownerCrate(f) !== crateDir) return false;
		return (crateDir ? f.slice(crateDir.length + 1) : f).startsWith('tests/');
	});
	const crateTestSet = new Set(crateTests);
	const entries = [];
	const targetNames = onlyTests.length > 0 ? new Set(onlyTests) : null;
	if (info?.autotests !== false) {
		for (const f of crateTests) {
			const rel = crateDir ? f.slice(crateDir.length + 1) : f;
			const top = /^tests\/([^/]+)\.rs$/.exec(rel);
			const sub = /^tests\/([^/]+)\/main\.rs$/.exec(rel);
			const targetName = top?.[1] ?? sub?.[1];
			if (targetName && (!targetNames || targetNames.has(targetName))) entries.push(f);
		}
	}
	for (const explicit of info?.explicitTests ?? []) {
		const full = joinPosix(crateDir, explicit.path);
		if (crateTestSet.has(full) && (!targetNames || targetNames.has(explicit.name)))
			entries.push(full);
	}
	const queue = [...entries];
	while (queue.length > 0) {
		const file = queue.shift();
		if (claimed.has(file)) continue;
		claimed.add(file);
		const text = readText(root, file);
		if (!text) continue;
		const fDir = dirOf(file);
		const baseName = posix.basename(file, '.rs');
		const searchDirs =
			baseName === 'mod' || baseName === 'main' ? [fDir] : [fDir, joinPosix(fDir, baseName)];
		for (const m of text.matchAll(/#\[path\s*=\s*"([^"]+)"\]/g)) {
			const target = joinPosix(fDir, m[1]);
			if (crateTestSet.has(target) && !claimed.has(target)) queue.push(target);
		}
		const stripped = text.replace(/\/\/[^\n]*/g, '');
		for (const m of stripped.matchAll(/\b(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/g)) {
			for (const sDir of searchDirs) {
				for (const cand of [joinPosix(sDir, `${m[1]}.rs`), joinPosix(sDir, `${m[1]}/mod.rs`)]) {
					if (crateTestSet.has(cand) && !claimed.has(cand)) queue.push(cand);
				}
			}
		}
	}
	return claimed;
}

/**
 * A run's runner. `cargo` holds `indexCargo`'s result with `root`, `rustFiles` (the Rust test
 * files) and `rustUnitTestCrates` (each crate's `src/` files holding a test).
 */
export function claimCargo(cargo, run) {
	const { cargoInfo } = cargo;
	const excludeSet = new Set(run.excludes);
	const wsInfo = cargoInfo.get(run.cwd);
	const allMembers = resolveWorkspaceMembers(cargo, run.cwd);
	let targetCrates = [];
	if (run.packages.length > 0) {
		const want = new Set(run.packages);
		targetCrates = allMembers.filter(
			(dir) => want.has(cargoInfo.get(dir)?.name) && !excludeSet.has(cargoInfo.get(dir)?.name)
		);
	} else if (run.workspace || (wsInfo && !wsInfo.name && wsInfo.members.length > 0)) {
		targetCrates = allMembers.filter((dir) => !excludeSet.has(cargoInfo.get(dir)?.name));
	} else if (wsInfo) {
		targetCrates = [run.cwd];
	}
	const claimed = new Set();
	for (const crateDir of targetCrates) {
		for (const f of collectRustCrateTests(cargo, crateDir, run)) claimed.add(f);
	}
	const id = run.packages.length
		? `cargo test (${run.cwd || '.'} -p ${run.packages.join(',')})`
		: `cargo test (${run.cwd || '.'}${run.workspace ? ' --workspace' : ''})`;
	return { id, logicalId: `cargo test (${run.cwd || '.'})`, lang: 'Rust', claimed, dir: run.cwd };
}

// CTest

/** The CMake project folder a `ctest` command runs, or null when a variable names it. */
export function parseCtestCommand(args, cwd, listedSet) {
	let dir = cwd;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--test-dir' && args[i + 1]) {
			const target = args[++i];
			if (target.includes('$')) return null;
			const candidate = joinPosix(cwd, target);
			// Out-of-source build dirs (e.g. `--test-dir build`) hold no tracked CMakeLists.txt.
			if (listedSet.has(joinPosix(candidate, 'CMakeLists.txt'))) dir = candidate;
		}
	}
	return dir.includes('$') ? null : dir;
}

/** A CMake project's runner: the test files its test targets build. */
export function claimCtest({ root, listedSet, allTestSet }, projectDir) {
	const { hasTest, sources } = parseCmakeTestSources(root, projectDir, listedSet);
	const claimed = hasTest ? new Set([...sources].filter((f) => allTestSet.has(f))) : new Set();
	return { id: `ctest (${projectDir || '.'})`, lang: 'C++', claimed, dir: projectDir };
}
