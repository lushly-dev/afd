/**
 * CMakeLists.txt parsing, CMakePresets.json resolution, and CMake/CTest step rewriting for C++
 * findings proof runs (lushly-dev/afd#3249, #3442).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, posix } from 'node:path';

// ---------------------------------------------------------------------------------------------
// Parsing CMakeLists.txt to map a C++ test source file to its target and CTest entries.

/**
 * Parses top-level CMake command invocations from a `CMakeLists.txt`: `[{ name, args }]`, handling
 * line comments, bracket comments (`#[[...]]`), bracket arguments (`[[...]]`) and quoted strings.
 */
export function parseCmakeCommands(source) {
	const commands = [];
	let i = 0;
	const n = source.length;
	const bracketEnd = (pos) => {
		if (source[pos] !== '[') return -1;
		let eq = 0;
		let j = pos + 1;
		while (j < n && source[j] === '=') {
			eq++;
			j++;
		}
		if (source[j] !== '[') return -1;
		const close = `]${'='.repeat(eq)}]`;
		const end = source.indexOf(close, j + 1);
		return end === -1 ? n : end + close.length;
	};
	const skipSpaceAndComments = () => {
		while (i < n) {
			if (/\s/.test(source[i])) {
				i++;
			} else if (source[i] === '#') {
				const bracket = bracketEnd(i + 1);
				if (bracket !== -1) i = bracket;
				else {
					const nl = source.indexOf('\n', i + 1);
					i = nl === -1 ? n : nl + 1;
				}
			} else break;
		}
	};
	while (i < n) {
		skipSpaceAndComments();
		if (i >= n) break;
		const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i, i + 128));
		if (!id) {
			i++;
			continue;
		}
		const name = id[0].toLowerCase();
		i += id[0].length;
		skipSpaceAndComments();
		if (source[i] !== '(') continue;
		i++;
		const args = [];
		let depth = 1;
		while (i < n && depth > 0) {
			skipSpaceAndComments();
			if (i >= n) break;
			if (source[i] === '(') {
				depth++;
				i++;
				continue;
			}
			if (source[i] === ')') {
				depth--;
				i++;
				continue;
			}
			const bracket = bracketEnd(i);
			if (bracket !== -1) {
				const openEnd = source.indexOf('[', i + 1);
				const eq = openEnd - i - 1;
				const content = source.slice(openEnd + 1, bracket - eq - 2);
				args.push(content);
				i = bracket;
				continue;
			}
			if (source[i] === '"') {
				let j = i + 1;
				let value = '';
				while (j < n && source[j] !== '"') {
					if (source[j] === '\\' && j + 1 < n) value += source[++j];
					else value += source[j];
					j++;
				}
				args.push(value);
				i = Math.min(n, j + 1);
				continue;
			}
			let j = i;
			while (j < n && !/[\s()#"]/.test(source[j])) {
				if (source[j] === '\\' && j + 1 < n) j += 2;
				else j++;
			}
			args.push(source.slice(i, j));
			i = j;
		}
		commands.push({ name, args });
	}
	return commands;
}

const EXECUTABLE_FLAGS = new Set(['WIN32', 'MACOSX_BUNDLE', 'EXCLUDE_FROM_ALL']);
const SOURCE_SCOPES = new Set(['PRIVATE', 'PUBLIC', 'INTERFACE']);
const DISCOVER_FRAMEWORK = new Map([
	['doctest_discover_tests', 'doctest'],
	['catch_discover_tests', 'catch2'],
	['gtest_discover_tests', 'gtest'],
]);

/** Resolves a CMake source or subdirectory path relative to `dir` (inside `projectDir`), or null. */
function resolveCmakePath(raw, dir, projectDir) {
	if (!raw || raw.startsWith('-')) return null;
	const slash = raw.replaceAll('\\', '/');
	const fromRoot =
		slash.startsWith('${PROJECT_SOURCE_DIR}/') || slash.startsWith('${CMAKE_SOURCE_DIR}/');
	const value = slash
		.replace(/^\$\{CMAKE_CURRENT_SOURCE_DIR\}\//, '')
		.replace(/^\$\{(?:PROJECT|CMAKE)_SOURCE_DIR\}\//, projectDir ? `${projectDir}/` : '');
	if (value.includes('${') || value.includes('$<')) return null;
	const joined = fromRoot ? value : posix.join(dir, value);
	const normalized = posix.normalize(joined);
	if (normalized === '..' || normalized.startsWith('../') || posix.isAbsolute(normalized))
		return null;
	return normalized;
}

/** Reads a file from `overrides` (e.g. `--with` files) first, else from `worktree`. */
function readProjectFile(worktree, rel, overrides) {
	if (overrides?.has(rel)) return overrides.get(rel).toString('utf8');
	const full = join(worktree, rel);
	return existsSync(full) ? readFileSync(full, 'utf8') : null;
}

/**
 * Walks `CMakeLists.txt` files under `projectDir` (following `add_subdirectory` within the project)
 * and collects executable targets, their sources, CTest `add_test` registrations and `*_discover_tests`
 * targets.
 */
export function cmakeTestTargets(worktree, projectDir, { overrides = null } = {}) {
	const targets = new Map();
	const tests = [];
	const discovered = new Map();
	const visited = new Set();

	const addSource = (target, src) => {
		if (!targets.has(target)) targets.set(target, new Set());
		targets.get(target).add(src);
	};

	const walk = (dir) => {
		const norm = dir === '.' ? '' : dir;
		if (visited.has(norm)) return;
		visited.add(norm);
		const file = norm ? `${norm}/CMakeLists.txt` : 'CMakeLists.txt';
		const content = readProjectFile(worktree, file, overrides);
		if (content === null) return;
		for (const { name, args } of parseCmakeCommands(content)) {
			if (name === 'add_executable' && args.length >= 2) {
				const target = args[0];
				const rest = args.slice(1);
				if (rest.includes('IMPORTED') || rest.includes('ALIAS')) continue;
				if (!targets.has(target)) targets.set(target, new Set());
				for (const item of rest) {
					if (EXECUTABLE_FLAGS.has(item)) continue;
					const resolved = resolveCmakePath(item, norm, projectDir);
					if (resolved) addSource(target, resolved);
				}
			} else if (name === 'target_sources' && args.length >= 2) {
				const target = args[0];
				let skippingFileSet = false;
				for (const item of args.slice(1)) {
					if (SOURCE_SCOPES.has(item)) {
						skippingFileSet = false;
						continue;
					}
					if (item === 'FILE_SET') {
						skippingFileSet = true;
						continue;
					}
					if (skippingFileSet) {
						if (item === 'FILES') skippingFileSet = false;
						continue;
					}
					const resolved = resolveCmakePath(item, norm, projectDir);
					if (resolved) addSource(target, resolved);
				}
			} else if (name === 'add_test' && args.length >= 2) {
				if (args[0].toUpperCase() === 'NAME') {
					const testName = args[1];
					const cmdIndex = args.findIndex(
						(arg, idx) => idx >= 2 && arg.toUpperCase() === 'COMMAND'
					);
					if (cmdIndex !== -1 && cmdIndex + 1 < args.length) {
						const cmdArgs = args.slice(cmdIndex + 1);
						const targetFile = cmdArgs
							.map((arg) => /^\$<TARGET_FILE:([^>]+)>$/.exec(arg)?.[1])
							.find(Boolean);
						tests.push({ name: testName, target: targetFile ?? cmdArgs[0] });
					}
				} else {
					const targetFile = /^\$<TARGET_FILE:([^>]+)>$/.exec(args[1])?.[1];
					tests.push({ name: args[0], target: targetFile ?? args[1] });
				}
			} else if (DISCOVER_FRAMEWORK.has(name) && args.length >= 1) {
				discovered.set(args[0], DISCOVER_FRAMEWORK.get(name));
			} else if (name === 'add_subdirectory' && args.length >= 1) {
				const sub = resolveCmakePath(args[0], norm, projectDir);
				if (sub !== null) walk(sub);
			}
		}
	};

	walk(projectDir);
	return { targets, tests, discovered };
}

/**
 * Maps `sourcePath` (repository-relative POSIX path) to the CTest-registered target(s) under
 * `projectDir` that build it, or null when no CTest target builds it.
 */
export function cmakeTestTarget(worktree, projectDir, sourcePath, { overrides = null } = {}) {
	const { targets, tests, discovered } = cmakeTestTargets(worktree, projectDir, { overrides });
	const matched = [];
	for (const [target, sources] of targets) {
		if (!sources.has(sourcePath)) continue;
		const ctests = tests.filter((entry) => entry.target === target).map((entry) => entry.name);
		const framework = discovered.get(target) ?? null;
		if (ctests.length === 0 && !framework) continue;
		matched.push({ target, ctests, discovered: framework !== null, framework });
	}
	if (matched.length === 0) return null;
	const first = matched[0];
	return {
		project: projectDir,
		target: first.target,
		targets: matched.map((entry) => entry.target),
		ctests: [...new Set(matched.flatMap((entry) => entry.ctests))],
		discovered: matched.some((entry) => entry.discovered),
		framework: first.framework,
	};
}

// ---------------------------------------------------------------------------------------------
// Command construction for CMake target rebuild and CTest target execution.

/**
 * Splits a simple command line into argv tokens (handling single and double quotes), or returns
 * null when unquoted shell operators (`&&`, `||`, `;`, `|`, `>`, `<`, `` ` ``) or variable
 * expansions (`$VAR`, `$(...)`) are present.
 */
export function splitCommandArgs(command) {
	if (!command || /[\r\n]/.test(command)) return null;
	const tokens = [];
	let i = 0;
	while (i < command.length) {
		while (i < command.length && /\s/.test(command[i])) i++;
		if (i >= command.length) break;
		let token = '';
		while (i < command.length && !/\s/.test(command[i])) {
			const ch = command[i];
			if (ch === "'" || ch === '"') {
				const quote = ch;
				i++;
				while (i < command.length && command[i] !== quote) {
					if (quote === '"' && (command[i] === '$' || command[i] === '`')) return null;
					if (quote === '"' && command[i] === '\\' && i + 1 < command.length) token += command[++i];
					else token += command[i];
					i++;
				}
				if (i >= command.length) return null;
				i++;
			} else {
				if (/[;|><`$]/.test(ch) || (ch === '&' && command[i + 1] === '&')) return null;
				token += ch;
				i++;
			}
		}
		tokens.push(token);
	}
	return tokens.length ? tokens : null;
}

/** Escapes a CTest test name for CTest's POSIX/KWSys regex (`-R`). */
export const escapeCtestRegex = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Builds the anchored CTest `-R` regex matching only `names` (POSIX ERE, no `(?:...)`). */
export function ctestNameRegex(names) {
	const unique = [...new Set(names)];
	if (unique.length === 0) return null;
	if (unique.length === 1) return `^${escapeCtestRegex(unique[0])}$`;
	return `^(${unique.map(escapeCtestRegex).join('|')})$`;
}

const UNSUPPORTED_BUILD_PRESET_FIELDS = ['targets', 'environment', 'nativeToolOptions'];
const UNSUPPORTED_TEST_PRESET_FIELDS = ['environment', 'filter'];

const hasNonEmptyField = (value) => {
	if (value === undefined || value === null) return false;
	if (Array.isArray(value)) return value.length > 0;
	if (typeof value === 'object') return Object.keys(value).length > 0;
	return true;
};

/**
 * Reads a preset's inherited `configuration` and `noTestsAction` from `CMakePresets.json` (and
 * `CMakeUserPresets.json`, when present) in `dir`, following CMake's precedence (earlier entries
 * in `inherits` win). Records `unsupported` when the preset files use `include` or the resolved
 * preset sets fields (`targets`, `environment`, `nativeToolOptions`, `filter`, or an inherited
 * configure preset `environment`) that redirecting `--preset` to `--build`/`--test-dir` would drop.
 */
export function readCmakePreset(dir, section, name) {
	if (!dir || !name) return {};
	const sections = {
		configurePresets: new Map(),
		buildPresets: new Map(),
		testPresets: new Map(),
	};
	let hasInclude = false;
	let hasInvalidJson = false;
	for (const file of ['CMakePresets.json', 'CMakeUserPresets.json']) {
		const full = join(dir, file);
		if (!existsSync(full)) continue;
		try {
			const parsed = JSON.parse(readFileSync(full, 'utf8'));
			if (Array.isArray(parsed?.include) && parsed.include.length > 0) hasInclude = true;
			for (const key of Object.keys(sections)) {
				for (const entry of parsed?.[key] ?? []) {
					if (typeof entry?.name === 'string') sections[key].set(entry.name, entry);
				}
			}
		} catch {
			hasInvalidJson = true;
		}
	}
	const mergePresetInto = (target, source) => {
		for (const [k, v] of Object.entries(source)) {
			if (k === 'name' || k === 'inherits' || k === 'hidden') continue;
			if (
				(k === 'execution' || k === 'environment' || k === 'filter') &&
				v &&
				typeof v === 'object'
			) {
				target[k] = { ...(target[k] ?? {}), ...v };
			} else {
				target[k] = v;
			}
		}
	};
	const resolveSection = (sec, presetName, seen = new Set()) => {
		if (seen.has(presetName)) return {};
		const nextSeen = new Set(seen);
		nextSeen.add(presetName);
		const entry = sections[sec]?.get(presetName);
		if (!entry) return {};
		const parents = Array.isArray(entry.inherits)
			? entry.inherits
			: typeof entry.inherits === 'string'
				? [entry.inherits]
				: [];
		const merged = {};
		// CMake gives earlier entries in `inherits` precedence over later entries.
		for (const parent of [...parents].reverse())
			mergePresetInto(merged, resolveSection(sec, parent, nextSeen));
		mergePresetInto(merged, entry);
		return merged;
	};

	const resolved = resolveSection(section, name);
	const out = {};
	if (typeof resolved.configurePreset === 'string' && resolved.configurePreset)
		out.configurePreset = resolved.configurePreset;
	if (typeof resolved.configuration === 'string' && resolved.configuration)
		out.configuration = resolved.configuration;
	if (typeof resolved.execution?.noTestsAction === 'string' && resolved.execution.noTestsAction)
		out.noTestsAction = resolved.execution.noTestsAction;

	const unsupported = [];
	if (hasInvalidJson) unsupported.push('invalid-json');
	if (hasInclude) unsupported.push('include');
	const fields =
		section === 'buildPresets'
			? UNSUPPORTED_BUILD_PRESET_FIELDS
			: section === 'testPresets'
				? UNSUPPORTED_TEST_PRESET_FIELDS
				: [];
	for (const field of fields) {
		if (hasNonEmptyField(resolved[field])) unsupported.push(field);
	}
	if (
		(section === 'buildPresets' || section === 'testPresets') &&
		resolved.inheritConfigureEnvironment !== false &&
		typeof resolved.configurePreset === 'string'
	) {
		const cfg = resolveSection('configurePresets', resolved.configurePreset);
		if (hasNonEmptyField(cfg.environment)) unsupported.push('configurePreset.environment');
	}
	if (unsupported.length > 0) out.unsupported = unsupported;
	return out;
}

const normRelDir = (raw) => posix.normalize(raw.replaceAll('\\', '/'));

/** Extracts `{ mode: 'preset', preset }` or `{ mode: 'dir', dir }` from a configure step, or null. */
function configureTarget(step) {
	const tokens = splitCommandArgs(step?.shell ?? step?.label);
	if (tokens?.[0] !== 'cmake') return null;
	const args = tokens.slice(1);
	if (args.includes('--build') || args.includes('--install')) return null;
	let preset = null;
	let dir = null;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--preset' && i + 1 < args.length) preset = args[++i];
		else if (arg.startsWith('--preset=')) preset = arg.slice('--preset='.length);
		else if ((arg === '-B' || arg === '--binary-dir') && i + 1 < args.length) dir = args[++i];
		else if (arg.startsWith('--binary-dir=')) dir = arg.slice('--binary-dir='.length);
		else if (arg.startsWith('-B') && arg.length > 2) dir = arg.slice(2);
	}
	if (dir) return { mode: 'dir', dir: normRelDir(dir) };
	if (preset) return { mode: 'preset', preset };
	return null;
}

/** Extracts `{ mode: 'preset', preset }` or `{ mode: 'dir', dir }` from a `cmake --build` step. */
function buildTarget(step) {
	const tokens = splitCommandArgs(step?.shell ?? step?.label);
	if (tokens?.[0] !== 'cmake') return null;
	const dashDash = tokens.indexOf('--');
	const args = (dashDash === -1 ? tokens : tokens.slice(0, dashDash)).slice(1);
	const buildIndex = args.indexOf('--build');
	if (buildIndex === -1) return null;
	let preset = null;
	let dir = null;
	const next = args[buildIndex + 1];
	if (next && !next.startsWith('-')) dir = next;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--preset' && i + 1 < args.length) preset = args[++i];
		else if (args[i].startsWith('--preset=')) preset = args[i].slice('--preset='.length);
	}
	if (preset) return { mode: 'preset', preset };
	if (dir) return { mode: 'dir', dir: normRelDir(dir) };
	return null;
}

/** Extracts `{ mode: 'preset', preset }` or `{ mode: 'dir', dir }` from a `ctest` step. */
function ctestTarget(step) {
	const tokens = splitCommandArgs(step?.shell ?? step?.label);
	if (tokens?.[0] !== 'ctest') return null;
	let preset = null;
	let dir = null;
	for (let i = 1; i < tokens.length; i++) {
		const arg = tokens[i];
		if (arg === '--preset' && i + 1 < tokens.length) preset = tokens[++i];
		else if (arg.startsWith('--preset=')) preset = arg.slice('--preset='.length);
		else if (arg === '--test-dir' && i + 1 < tokens.length) dir = tokens[++i];
		else if (arg.startsWith('--test-dir=')) dir = arg.slice('--test-dir='.length);
	}
	if (preset) return { mode: 'preset', preset };
	if (dir) return { mode: 'dir', dir: normRelDir(dir) };
	return null;
}

/** Whether a planned step is a simple, rewritable CMake configure invocation (`cmake --preset`/`-S`/`-B`). */
export function isCmakeConfigureStep(step) {
	const tokens = splitCommandArgs(step?.shell ?? step?.label);
	if (tokens?.[0] !== 'cmake') return false;
	const args = tokens.slice(1);
	if (args.includes('--build') || args.includes('--install')) return false;
	return args.some(
		(arg) =>
			arg === '--preset' ||
			arg.startsWith('--preset=') ||
			arg === '-S' ||
			arg.startsWith('-S') ||
			arg === '-B' ||
			arg.startsWith('-B') ||
			arg === '--binary-dir' ||
			arg.startsWith('--binary-dir=')
	);
}

/** Whether a planned step is a simple, rewritable `cmake --build ...` invocation. */
export function isCmakeBuildStep(step) {
	const tokens = splitCommandArgs(step?.shell ?? step?.label);
	if (tokens?.[0] !== 'cmake') return false;
	const dashDash = tokens.indexOf('--');
	return (dashDash === -1 ? tokens : tokens.slice(0, dashDash)).includes('--build');
}

/**
 * Discovers `-DFETCHCONTENT_SOURCE_DIR_<UPPER_DEP>=<path>` overrides from a completed baseline
 * build's `_deps/*-src` folders so overlay builds reuse downloaded sources without sharing
 * `<dep>-build` or `<dep>-subbuild` directories.
 */
export function fetchContentSourceArgs(baseBuildDir) {
	const depsRoot = join(baseBuildDir, '_deps');
	if (!existsSync(depsRoot)) return [];
	const args = [];
	try {
		for (const entry of readdirSync(depsRoot, { withFileTypes: true })) {
			if (!entry.isDirectory() || !entry.name.endsWith('-src')) continue;
			const dep = entry.name.slice(0, -4).toUpperCase();
			if (!/^[A-Z0-9_]+$/.test(dep)) continue;
			const srcPath = join(depsRoot, entry.name).replaceAll('\\', '/');
			args.push(`-DFETCHCONTENT_SOURCE_DIR_${dep}=${srcPath}`);
		}
	} catch {}
	return args.sort();
}

/**
 * Rewrites a planned CMake configure step to write into `buildDir` (leaving presets and flags
 * intact) and optionally appends `extraArgs` (such as `FETCHCONTENT_SOURCE_DIR_*` source caches).
 */
export function cmakeConfigureStep(step, buildDir, { extraArgs = [] } = {}) {
	if (!isCmakeConfigureStep(step) || !buildDir) return null;
	const tokens = splitCommandArgs(step.shell ?? step.label);
	const args = [];
	for (let i = 1; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === '-B' || token === '--binary-dir') {
			i++;
			continue;
		}
		if (token.startsWith('-B') || token.startsWith('--binary-dir=')) continue;
		args.push(token);
	}
	args.push('-B', buildDir);
	for (const extra of extraArgs) {
		const key = extra.split('=')[0];
		if (!args.some((arg) => arg.startsWith(`${key}=`) || arg.startsWith(`${key}:`)))
			args.push(extra);
	}
	return {
		label: `cmake ${args.join(' ')}`,
		kind: 'build',
		file: 'cmake',
		args,
		...(step.cwd !== undefined ? { cwd: step.cwd } : {}),
	};
}

/**
 * Rewrites a planned `cmake --build ...` step, optionally redirecting it to `buildDir` (replacing
 * `--preset <name>` with `<buildDir>` and carrying `configuration` from `CMakePresets.json` under
 * `presetDir`) and/or narrowing it to `targets`, while leaving any `-- <native tool args>` tail
 * untouched at the end.
 */
export function cmakeBuildStep(
	buildStep,
	{ buildDir = null, targets = [], presetDir = null } = {}
) {
	const tokens = splitCommandArgs(buildStep?.shell ?? buildStep?.label);
	if (tokens?.[0] !== 'cmake') return null;
	const dashDash = tokens.indexOf('--');
	const cmakeTokens = dashDash === -1 ? tokens.slice(1) : tokens.slice(1, dashDash);
	const nativeTail = dashDash === -1 ? [] : tokens.slice(dashDash);
	if (!cmakeTokens.includes('--build')) return null;
	const uniqueTargets = [...new Set(targets)];
	const args = [];
	let presetName = null;
	let replacedDir = false;
	for (let i = 0; i < cmakeTokens.length; i++) {
		const token = cmakeTokens[i];
		if (uniqueTargets.length > 0 && (token === '--target' || token === '-t')) {
			i++;
			continue;
		}
		if (uniqueTargets.length > 0 && token.startsWith('--target=')) continue;
		if (token === '--build') {
			args.push(token);
			const next = cmakeTokens[i + 1];
			if (buildDir) {
				if (next === '--preset' && i + 2 < cmakeTokens.length) {
					presetName = cmakeTokens[i + 2];
					args.push(buildDir);
					replacedDir = true;
					i += 2;
					continue;
				}
				if (next?.startsWith('--preset=')) {
					presetName = next.slice('--preset='.length);
					args.push(buildDir);
					replacedDir = true;
					i++;
					continue;
				}
				if (next && !next.startsWith('-')) {
					args.push(buildDir);
					replacedDir = true;
					i++;
					continue;
				}
			}
			continue;
		}
		if (buildDir && token === '--preset' && i + 1 < cmakeTokens.length) {
			presetName = cmakeTokens[i + 1];
			i++;
			continue;
		}
		if (buildDir && token.startsWith('--preset=')) {
			presetName = token.slice('--preset='.length);
			continue;
		}
		args.push(token);
	}
	if (buildDir && !replacedDir) {
		const buildIndex = args.indexOf('--build');
		args.splice(buildIndex + 1, 0, buildDir);
	}
	if (presetName) {
		const preset = readCmakePreset(presetDir, 'buildPresets', presetName);
		const hasConfig = args.some((arg) => arg === '--config' || arg.startsWith('--config='));
		if (preset.configuration && !hasConfig) args.push('--config', preset.configuration);
	}
	if (uniqueTargets.length > 0)
		args.push(...uniqueTargets.flatMap((target) => ['--target', target]));
	args.push(...nativeTail);
	return {
		label: `cmake ${args.join(' ')}`,
		kind: 'build',
		file: 'cmake',
		args,
		...(buildStep.cwd !== undefined ? { cwd: buildStep.cwd } : {}),
	};
}

/**
 * Turns a planned `cmake --build ...` step into a direct step that rebuilds only `targets`,
 * replacing any existing `--target` / `-t` flags.
 */
export function cmakeRebuildStep(buildStep, targets) {
	return cmakeBuildStep(buildStep, { targets });
}

/**
 * Turns a planned `ctest ...` step into a direct argv step (no shell, avoiding Windows cmd.exe
 * escaping of `^` and `|`) filtered to `ctestNames` with `--output-on-failure`, optionally
 * redirecting it to `buildDir` (carrying `configuration` and `noTestsAction` from `CMakePresets.json`).
 */
export function ctestTargetStep(
	testStep,
	ctestNames,
	{ discovered = false, buildDir = null, presetDir = null } = {}
) {
	const tokens = splitCommandArgs(testStep?.shell ?? testStep?.label);
	if (tokens?.[0] !== 'ctest') return null;
	const baseArgs = [];
	let presetName = null;
	let hasTestDir = false;
	for (let i = 1; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === '-R' || token === '--tests-regex') {
			i++;
			continue;
		}
		if (token.startsWith('--tests-regex=')) continue;
		if (buildDir && token === '--preset' && i + 1 < tokens.length) {
			presetName = tokens[i + 1];
			baseArgs.push('--test-dir', buildDir);
			hasTestDir = true;
			i++;
			continue;
		}
		if (buildDir && token.startsWith('--preset=')) {
			presetName = token.slice('--preset='.length);
			baseArgs.push('--test-dir', buildDir);
			hasTestDir = true;
			continue;
		}
		if (buildDir && token === '--test-dir' && i + 1 < tokens.length) {
			baseArgs.push('--test-dir', buildDir);
			hasTestDir = true;
			i++;
			continue;
		}
		if (buildDir && token.startsWith('--test-dir=')) {
			baseArgs.push('--test-dir', buildDir);
			hasTestDir = true;
			continue;
		}
		baseArgs.push(token);
	}
	if (buildDir && !hasTestDir) baseArgs.push('--test-dir', buildDir);
	if (presetName) {
		const preset = readCmakePreset(presetDir, 'testPresets', presetName);
		const hasConfig = baseArgs.some(
			(arg) => arg === '-C' || arg === '--build-config' || arg.startsWith('--build-config=')
		);
		if (preset.configuration && !hasConfig) baseArgs.push('-C', preset.configuration);
		const hasNoTests = baseArgs.some(
			(arg) => arg === '--no-tests' || arg.startsWith('--no-tests=')
		);
		if (preset.noTestsAction === 'error' && !hasNoTests) baseArgs.push('--no-tests=error');
	}
	const regex = !discovered ? ctestNameRegex(ctestNames) : null;
	const args = [...baseArgs];
	if (regex) args.push('-R', regex);
	if (!args.includes('--output-on-failure')) args.push('--output-on-failure');
	return {
		label: `ctest ${args.join(' ')}`,
		kind: 'test',
		file: 'ctest',
		args,
		baseArgs,
		regex,
		...(testStep.cwd !== undefined ? { cwd: testStep.cwd } : {}),
	};
}

/**
 * Whether a C++ group has one CMake configure step followed by build and CTest steps in the same
 * project folder targeting the same preset or binary directory, with no unsupported preset fields,
 * so every phase can be redirected to a fresh proof-keyed build folder (#3442).
 */
export function canIsolateCppGroup(builds, rest, groupCwd = '', { worktree = null } = {}) {
	if (builds.length < 2) return false;
	if (!isCmakeConfigureStep(builds[0])) return false;
	const buildSteps = builds.slice(1);
	if (!buildSteps.every(isCmakeBuildStep)) return false;
	const cfg = configureTarget(builds[0]);
	if (!cfg) return false;
	const ctests = rest.filter((step) => step.kind === 'test' && /\bctest\b/.test(step.shell ?? ''));
	if (ctests.length === 0) return false;
	const cwds = new Set([...builds, ...ctests].map((step) => step.cwd ?? groupCwd ?? ''));
	if (cwds.size !== 1) return false;
	const projectDir = worktree ? join(worktree, [...cwds][0]) : null;
	for (const step of buildSteps) {
		const target = buildTarget(step);
		if (!target || target.mode !== cfg.mode) return false;
		if (cfg.mode === 'dir' && target.dir !== cfg.dir) return false;
		if (cfg.mode === 'preset' && projectDir) {
			const preset = readCmakePreset(projectDir, 'buildPresets', target.preset);
			if (preset.unsupported || (preset.configurePreset && preset.configurePreset !== cfg.preset))
				return false;
		}
	}
	for (const step of ctests) {
		const target = ctestTarget(step);
		if (!target || target.mode !== cfg.mode) return false;
		if (cfg.mode === 'dir' && target.dir !== cfg.dir) return false;
		if (cfg.mode === 'preset' && projectDir) {
			const preset = readCmakePreset(projectDir, 'testPresets', target.preset);
			if (preset.unsupported || (preset.configurePreset && preset.configurePreset !== cfg.preset))
				return false;
		}
	}
	return true;
}

/**
 * Adds a bounded default `CMAKE_BUILD_PARALLEL_LEVEL` when unset so fresh C++ proof builds compile
 * in parallel without oversubscribing shared developer machines, while honoring any explicit setting.
 */
export function cppBuildEnv(env = {}) {
	if (env.CMAKE_BUILD_PARALLEL_LEVEL) return env;
	const jobs = Math.max(1, Math.min(availableParallelism(), 8));
	return { ...env, CMAKE_BUILD_PARALLEL_LEVEL: String(jobs) };
}
