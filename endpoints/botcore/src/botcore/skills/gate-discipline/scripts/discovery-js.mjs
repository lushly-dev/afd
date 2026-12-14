/**
 * The JavaScript analyzers of `check-test-discovery.mjs`: reading a Vitest, Playwright, Jest or
 * `node --test` command's arguments, resolving the test files a lexically read config or a
 * `node --test` run claims, following `--test` launcher scripts, and the test files a claimed test
 * imports. Pure functions over the files git lists; Vitest's list mode stays in the check, which
 * owns the listing cache and what failUntracked checks.
 */
import { maskSource, TEST_FILE } from './check-test-quarantine.mjs';
import {
	dirOf,
	extractQuotedString,
	findMatching,
	gitPath,
	globToRegExp,
	joinPosix,
	parseJestConfig,
	parsePlaywrightConfig,
	parseVitestConfig,
	readText,
	resolveRelativeJsFile,
	splitTopLevel,
	under,
} from './discovery-parsers.mjs';
import { NODE_VALUE_FLAGS } from './shell-commands.mjs';

const DEFAULT_VITEST_INCLUDE = ['**/*.{test,spec}.?(c|m)[jt]s?(x)'];

// Commands

/** A `vitest` command's `--config`, test-file arguments (from the root) and `--project`s. */
export function parseVitestArgs(args, cwd) {
	let configRel = null;
	const explicitFiles = [];
	const projects = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === 'run' || a === '--run') continue;
		if (a === '--config' || a === '-c') configRel = args[++i];
		else if (a.startsWith('--config=')) configRel = a.slice('--config='.length);
		else if (a === '--project' || a === '-p') {
			if (args[i + 1] !== undefined) projects.push(args[++i]);
		} else if (a.startsWith('--project=')) projects.push(a.slice('--project='.length));
		else if (['--reporter', '--pool', '--maxWorkers'].includes(a)) i += 1;
		else if (!a.startsWith('-') && TEST_FILE.test(a)) explicitFiles.push(joinPosix(cwd, a));
	}
	return { configRel, explicitFiles, projects };
}

/**
 * A `playwright test` command as `{configRel}` (null without `--config`; undefined when the flag
 * ends the command, which reads as no config), or null for another subcommand.
 */
export function parsePlaywrightArgs(args) {
	if (args[0] !== 'test') return null;
	let configRel = null;
	for (let i = 1; i < args.length; i++) {
		if (args[i] === '--config' || args[i] === '-c') configRel = args[++i];
		else if (args[i].startsWith('--config=')) configRel = args[i].slice('--config='.length);
	}
	return { configRel };
}

/** A `jest` command's `--config`, or null. */
export function parseJestArgs(args) {
	let configRel = null;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--config' || args[i] === '-c') configRel = args[++i];
		else if (args[i].startsWith('--config=')) configRel = args[i].slice('--config='.length);
	}
	return configRel;
}

/** The files, folders and globs a `node --test` command names (its arguments after `node`). */
export function nodeTestTargets(args) {
	const positionals = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--test') continue;
		if (NODE_VALUE_FLAGS.has(args[i])) i += 1;
		else if (!args[i].startsWith('-')) positionals.push(args[i]);
	}
	return positionals.map(gitPath);
}

// Launchers

/**
 * Reads each active launcher script that starts `node --test` for the test files it names, and
 * follows the scripts it names in turn; `skipped` (listed runners) are not read. Returns the
 * `runners` of launchers that name a test file, and every such file as `direct`.
 */
export function followJsLaunchers({ root, listed, listedSet, allTestSet }, launchers, skipped) {
	const runners = [];
	const direct = new Set();
	const launcherQueue = [...launchers];
	const scannedLaunchers = new Set(skipped);
	while (launcherQueue.length > 0) {
		const scriptFile = launcherQueue.shift();
		if (scannedLaunchers.has(scriptFile)) continue;
		scannedLaunchers.add(scriptFile);
		const text = readText(root, scriptFile);
		if (!text) continue;
		const scriptDir = dirOf(scriptFile);
		const masked = maskSource(text);
		let hasNodeTest = false;
		const pathCandidates = new Set();
		for (const match of masked.matchAll(/(['"`])[^'"`]*\1/g)) {
			const rawLit = text.slice(match.index + 1, match.index + match[0].length - 1);
			if (/(?:^|\s)--test(?=\s|$)/.test(rawLit)) hasNodeTest = true;
			if (rawLit && !rawLit.includes('\n') && !rawLit.includes('${')) pathCandidates.add(rawLit);
		}
		if (!hasNodeTest) continue;
		for (const call of masked.matchAll(/\b(?:join|resolve)\s*\(/g)) {
			const open = call.index + call[0].length - 1;
			const close = findMatching(masked, open, '(', ')');
			if (close === -1) continue;
			const segments = [];
			let offset = 0;
			for (const part of splitTopLevel(masked.slice(open + 1, close), ',')) {
				const rawPart = text.slice(open + 1 + offset, open + 1 + offset + part.length);
				offset += part.length + 1;
				const str = extractQuotedString(rawPart, part);
				if (str !== null) segments.push(str);
			}
			if (segments.length >= 2) pathCandidates.add(segments.join('/'));
		}
		const dirCandidates = new Set(['', scriptDir]);
		for (const value of pathCandidates) {
			const norm = gitPath(value);
			if (norm && !norm.includes(' ') && listed.some((f) => f.startsWith(`${norm}/`)))
				dirCandidates.add(norm);
		}
		const launcherClaimed = new Set();
		for (const value of pathCandidates) {
			const norm = gitPath(value);
			if (!norm || norm.includes(' ')) continue;
			if (TEST_FILE.test(norm)) {
				for (const base of dirCandidates) {
					const candidate = joinPosix(base, norm);
					if (allTestSet.has(candidate)) {
						launcherClaimed.add(candidate);
						direct.add(candidate);
					}
				}
			} else if (/\.[cm]?js$/.test(norm)) {
				for (const base of dirCandidates) {
					const candidate = joinPosix(base, norm);
					if (listedSet.has(candidate) && candidate !== scriptFile) launcherQueue.push(candidate);
				}
			}
		}
		if (launcherClaimed.size > 0) {
			runners.push({
				id: scriptFile,
				lang: 'JavaScript',
				claimed: launcherClaimed,
				dir: scriptDir,
			});
		}
	}
	return { runners, direct };
}

// Claims

/**
 * A lexically read Vitest run's runner, or null for a Storybook config. `ctx` holds `root`,
 * `listed`, `jsTestFiles` and `allTestSet`.
 */
export function claimLexicalVitest({ root, listed, jsTestFiles, allTestSet }, run) {
	const { invokeDir, configFile, explicitFiles } = run;
	const runnerId = configFile ?? `${invokeDir || '.'} (vitest default)`;
	if (explicitFiles.length > 0) {
		return {
			id: `${runnerId} [${explicitFiles.join(', ')}]`,
			// Its claims name the config, as a dead or overlapping run of that config does.
			claimId: runnerId,
			lang: 'JavaScript',
			claimed: new Set(explicitFiles.filter((f) => allTestSet.has(f))),
			dir: invokeDir,
		};
	}
	const parsed = configFile
		? parseVitestConfig(readText(root, configFile) ?? '', configFile, root)
		: null;
	if (parsed?.isStorybook) return null;
	const collectGlobs = (baseDir, includePatterns, excludePatterns) => {
		const inc = (includePatterns ?? DEFAULT_VITEST_INCLUDE).map(globToRegExp);
		const exc = (excludePatterns ?? []).map(globToRegExp);
		const matches = new Set();
		for (const file of jsTestFiles) {
			if (!under(file, baseDir)) continue;
			const rel = baseDir ? file.slice(baseDir.length + 1) : file;
			if (inc.some((re) => re.test(rel)) && !exc.some((re) => re.test(rel))) matches.add(file);
		}
		return matches;
	};
	const baseDir = parsed?.root ? joinPosix(invokeDir, parsed.root) : invokeDir;
	const claimed = new Set();
	if (parsed?.projects?.length) {
		for (const proj of parsed.projects) {
			if (proj.kind === 'inline') {
				const projDir = proj.root ? joinPosix(baseDir, proj.root) : baseDir;
				for (const f of collectGlobs(projDir, proj.include ?? parsed.include, [
					...parsed.exclude,
					...proj.exclude,
				]))
					claimed.add(f);
			} else if (proj.kind === 'path') {
				const targetGlob = globToRegExp(joinPosix(baseDir, proj.value));
				for (const file of listed) {
					if (!targetGlob.test(file)) continue;
					const pParsed = parseVitestConfig(readText(root, file) ?? '', file, root);
					const pDir = pParsed.root ? joinPosix(dirOf(file), pParsed.root) : dirOf(file);
					for (const f of collectGlobs(pDir, pParsed.include, pParsed.exclude)) claimed.add(f);
				}
			}
		}
	} else {
		for (const f of collectGlobs(baseDir, parsed?.include ?? null, parsed?.exclude ?? []))
			claimed.add(f);
	}
	return { id: runnerId, lang: 'JavaScript', claimed, dir: baseDir };
}

/** A Playwright run's runner: the files under its testDir that testMatch keeps. */
export function claimPlaywright({ root, jsTestFiles }, { invokeDir, configFile }) {
	const runnerId = configFile ?? `${invokeDir || '.'} (playwright default)`;
	const parsed = configFile
		? parsePlaywrightConfig(readText(root, configFile) ?? '')
		: { testDir: '.', testMatch: null, testIgnore: [] };
	const testRoot = joinPosix(configFile ? dirOf(configFile) : invokeDir, parsed.testDir);
	const matchesRule = (rule, rel) =>
		rule.kind === 'regex' ? rule.value.test(rel) : globToRegExp(rule.value).test(rel);
	const claimed = new Set();
	for (const file of jsTestFiles) {
		if (!under(file, testRoot)) continue;
		const rel = testRoot ? file.slice(testRoot.length + 1) : file;
		const inc = parsed.testMatch
			? parsed.testMatch.some((r) => matchesRule(r, rel))
			: TEST_FILE.test(rel);
		if (inc && !parsed.testIgnore.some((r) => matchesRule(r, rel))) claimed.add(file);
	}
	return { id: runnerId, lang: 'JavaScript', claimed, dir: testRoot };
}

/** A Jest config's roots and patterns as written in JSON or package.json, `<rootDir>` removed. */
const jestFromJson = (raw) => ({
	roots: (raw.roots ?? ['.']).map((r) => r.replace(/^<rootDir>\/?/, '') || '.'),
	testMatch: raw.testMatch?.map((g) => g.replace(/^<rootDir>\/?/, '')) ?? null,
	testPathIgnorePatterns: raw.testPathIgnorePatterns ?? [],
});

/** A Jest run's runner; `byDir` maps a folder to its package, for a package.json `jest` block. */
export function claimJest({ root, jsTestFiles, byDir }, { invokeDir, configFile }) {
	const runnerId = configFile ?? `${invokeDir || '.'} (jest default)`;
	let parsed = { roots: ['.'], testMatch: null, testPathIgnorePatterns: [] };
	if (configFile?.endsWith('.json')) {
		try {
			parsed = jestFromJson(JSON.parse(readText(root, configFile) ?? '{}'));
		} catch {}
	} else if (configFile) {
		parsed = parseJestConfig(readText(root, configFile) ?? '');
	} else if (byDir.get(invokeDir)?.jest) {
		parsed = jestFromJson(byDir.get(invokeDir).jest);
	}
	const baseDir = configFile ? dirOf(configFile) : invokeDir;
	const inc = parsed.testMatch?.map(globToRegExp);
	const exc = parsed.testPathIgnorePatterns.map((p) => new RegExp(p));
	const claimed = new Set();
	for (const file of jsTestFiles) {
		if (!parsed.roots.some((r) => under(file, joinPosix(baseDir, r)))) continue;
		const rel = baseDir ? file.slice(baseDir.length + 1) : file;
		if ((!inc || inc.some((re) => re.test(rel))) && !exc.some((re) => re.test(rel)))
			claimed.add(file);
	}
	return { id: runnerId, lang: 'JavaScript', claimed, dir: baseDir };
}

/** A `node --test` run's runner: its named files, folders and globs, or every test under cwd. */
export function claimNodeTest({ jsTestFiles, allTestSet }, { cwd, targets }) {
	const claimed = new Set();
	if (targets.length === 0) {
		for (const file of jsTestFiles) if (under(file, cwd)) claimed.add(file);
	} else {
		for (const target of targets) {
			const resolved = joinPosix(cwd, target);
			if (/[*?{[]/.test(target)) {
				const re = globToRegExp(resolved);
				for (const file of jsTestFiles) if (re.test(file)) claimed.add(file);
			} else if (allTestSet.has(resolved)) {
				claimed.add(resolved);
			} else {
				for (const file of jsTestFiles) if (under(file, resolved)) claimed.add(file);
			}
		}
	}
	return {
		id: `node --test (${cwd || '.'}${targets.length ? ` ${targets.join(' ')}` : ''})`,
		logicalId: 'node --test',
		lang: 'JavaScript',
		claimed,
		dir: cwd,
	};
}

/**
 * The test files the `seeds` reach through relative static imports, breadth first, each with the
 * file that imports it: a test a claimed test imports runs with it.
 */
export function testImports({ root, listedSet, allTestSet }, seeds) {
	const found = [];
	const importQueue = [...seeds];
	const seenImports = new Set(importQueue);
	while (importQueue.length > 0) {
		const file = importQueue.shift();
		const text = readText(root, file);
		if (!text) continue;
		const masked = maskSource(text);
		for (const match of masked.matchAll(
			/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?(['"][^'"]+['"])/g
		)) {
			const q = /['"]([^'"]+)['"]\s*$/.exec(
				text.slice(match.index, match.index + match[0].length)
			)?.[1];
			if (!q?.startsWith('.')) continue;
			const target = resolveRelativeJsFile(root, file, q, listedSet);
			if (target && allTestSet.has(target) && !seenImports.has(target)) {
				seenImports.add(target);
				found.push({ file: target, importer: file });
				importQueue.push(target);
			}
		}
	}
	return found;
}
