/**
 * When-it-runs check (item 4), per-merge time budget (item 5), and formatting helpers
 * for `test-sweep` (`lushly-dev/afd#5971`). Report only: nothing blocks, moves, or deletes.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_PER_MERGE_BUDGET_MINUTES = 15.0;
export const DEFAULT_SLOW_NEW_TEST_SECONDS = 10.0;
export const TEST_GROUPS = ['every-merge', 'daily', 'before-release'];
export const SLOW_NEW_SUGGESTION =
	'Slow new test defaults to the daily group rather than every-merge (report only).';
export const MULTI_GROUP_SUGGESTION =
	'Keep each test file in exactly one group: every-merge, daily, or before-release.';

/** Strip inline comments while respecting quoted strings. */
function stripTomlComment(line) {
	let quote;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (quote) {
			if (ch === '\\' && quote === '"') i++;
			else if (ch === quote) quote = undefined;
		} else if (ch === '"' || ch === "'") quote = ch;
		else if (ch === '#') return line.slice(0, i);
	}
	return line;
}

/** True when `open`/`close` delimiters balance outside quoted strings. */
function isBalancedOutsideQuotes(text, open, close) {
	let quote;
	let depth = 0;
	let sawOpen = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote) {
			if (ch === '\\' && quote === '"') i++;
			else if (ch === quote) quote = undefined;
		} else if (ch === '"' || ch === "'") quote = ch;
		else if (ch === open) {
			depth++;
			sawOpen = true;
		} else if (ch === close) depth--;
	}
	return sawOpen && depth <= 0;
}

function parseTomlListStrict(raw) {
	const text = raw.trim();
	if (!text.startsWith('[') || !text.endsWith(']')) return null;
	const inner = text.slice(1, -1).trim();
	if (!inner) return [];
	const items = [];
	let i = 0;
	while (i < inner.length) {
		while (i < inner.length && /[\s,]/u.test(inner[i])) i++;
		if (i >= inner.length) break;
		const quote = inner[i];
		if (quote !== '"' && quote !== "'") return null;
		i++;
		let value = '';
		let closed = false;
		while (i < inner.length) {
			const ch = inner[i++];
			if (quote === '"' && ch === '\\' && i < inner.length) value += inner[i++];
			else if (ch === quote) {
				closed = true;
				break;
			} else value += ch;
		}
		if (!closed) return null;
		items.push(value);
		while (i < inner.length && /\s/u.test(inner[i])) i++;
		if (i < inner.length && inner[i] !== ',') return null;
	}
	return items;
}

function parseTomlPositiveNumber(raw) {
	const text = raw.trim();
	if (!/^\d[\d_]*(?:\.\d[\d_]*)?$/u.test(text)) return null;
	const num = Number(text.replaceAll('_', ''));
	return Number.isFinite(num) && num > 0 ? num : null;
}

function validatePatternList(patterns) {
	if (!Array.isArray(patterns)) return null;
	const cleaned = [];
	for (const raw of patterns) {
		if (typeof raw !== 'string') return null;
		const text = raw.trim();
		if (!text || text.includes('\\') || text.startsWith('/') || text.split('/').includes('..')) {
			return null;
		}
		cleaned.push(text);
	}
	return cleaned;
}

function parseInlineTestGroups(raw) {
	const text = raw.trim();
	if (!text.startsWith('{') || !text.endsWith('}')) return null;
	const inner = text.slice(1, -1).trim();
	if (!inner) return {};
	const out = {};
	let i = 0;
	while (i < inner.length) {
		while (i < inner.length && /[\s,]/u.test(inner[i])) i++;
		if (i >= inner.length) break;
		const eq = inner.indexOf('=', i);
		if (eq < 0) return null;
		const key = inner
			.slice(i, eq)
			.trim()
			.replace(/^["']|["']$/gu, '');
		if (!TEST_GROUPS.includes(key)) return null;
		let j = eq + 1;
		while (j < inner.length && /\s/u.test(inner[j])) j++;
		if (inner[j] !== '[') return null;
		const start = j;
		let quote;
		let depth = 0;
		while (j < inner.length) {
			const ch = inner[j++];
			if (quote) {
				if (ch === '\\' && quote === '"') j++;
				else if (ch === quote) quote = undefined;
			} else if (ch === '"' || ch === "'") quote = ch;
			else if (ch === '[') depth++;
			else if (ch === ']') {
				depth--;
				if (depth === 0) break;
			}
		}
		if (depth !== 0) return null;
		const parsed = validatePatternList(parseTomlListStrict(inner.slice(start, j)));
		if (parsed === null) return null;
		out[key] = parsed;
		i = j;
	}
	return out;
}

/** Read `[gate_outcome]` and `[gate_outcome.test_groups]` with `pyproject.toml` before `botcore.toml`. */
export function loadGateOutcomeGroupSettings(
	root,
	{ perMergeBudgetMinutes, slowNewTestSeconds } = {}
) {
	const files = [
		{ path: join(root, 'pyproject.toml'), prefix: 'tool.botcore.', label: 'pyproject.toml' },
		{ path: join(root, 'botcore.toml'), prefix: '', label: 'botcore.toml' },
	];
	let cfgBudget = DEFAULT_PER_MERGE_BUDGET_MINUTES;
	let cfgSlowNew = DEFAULT_SLOW_NEW_TEST_SECONDS;
	let testGroups = {};
	let fromConfig = false;
	const warnings = [];

	for (const { path, prefix, label } of files) {
		if (!existsSync(path)) continue;
		const text = readFileSync(path, 'utf8');
		if (prefix && !/^\[tool\.botcore(?:\.|\])/mu.test(text)) continue;
		const mainSec = `${prefix}gate_outcome`;
		const groupSec = `${prefix}gate_outcome.test_groups`;
		let section = '';
		let invalidReason = null;
		let localBudget = DEFAULT_PER_MERGE_BUDGET_MINUTES;
		let localSlowNew = DEFAULT_SLOW_NEW_TEST_SECONDS;
		const localGroups = {};
		let localFromConfig = false;
		const lines = text.split(/\r?\n/u);
		for (let i = 0; i < lines.length; i++) {
			const clean = stripTomlComment(lines[i]).trim();
			if (!clean) continue;
			if (/^\[\[[^\]]+\]\]$/u.test(clean)) {
				section = '';
				continue;
			}
			const hdr = /^\[([^\]]+)\]$/u.exec(clean);
			if (hdr) {
				section = hdr[1].trim();
				continue;
			}
			if (section !== mainSec && section !== groupSec) continue;
			const eq = clean.indexOf('=');
			if (eq < 1) {
				invalidReason = `malformed line in [${section}]`;
				break;
			}
			const rawKey = clean.slice(0, eq).trim();
			let rhs = clean.slice(eq + 1).trim();
			if (rhs.startsWith('[')) {
				while (!isBalancedOutsideQuotes(rhs, '[', ']') && i + 1 < lines.length) {
					i++;
					rhs += ` ${stripTomlComment(lines[i]).trim()}`;
				}
			} else if (rhs.startsWith('{')) {
				while (!isBalancedOutsideQuotes(rhs, '{', '}') && i + 1 < lines.length) {
					i++;
					rhs += ` ${stripTomlComment(lines[i]).trim()}`;
				}
			}
			if (section === mainSec) {
				const key = rawKey.replace(/^["']|["']$/gu, '');
				if (key === 'per_merge_budget_minutes') {
					const val = parseTomlPositiveNumber(rhs);
					if (val === null) {
						invalidReason = 'per_merge_budget_minutes must be a positive number';
						break;
					}
					localBudget = val;
					localFromConfig = true;
				} else if (key === 'slow_new_test_seconds') {
					const val = parseTomlPositiveNumber(rhs);
					if (val === null) {
						invalidReason = 'slow_new_test_seconds must be a positive number';
						break;
					}
					localSlowNew = val;
					localFromConfig = true;
				} else if (key === 'test_groups') {
					const parsed = parseInlineTestGroups(rhs);
					if (parsed === null) {
						invalidReason = 'test_groups inline table is invalid';
						break;
					}
					Object.assign(localGroups, parsed);
					localFromConfig = true;
				} else if (rawKey.startsWith('test_groups.')) {
					const subKey = rawKey
						.slice('test_groups.'.length)
						.trim()
						.replace(/^["']|["']$/gu, '');
					if (!TEST_GROUPS.includes(subKey)) {
						invalidReason = `unknown test_groups key ${subKey}`;
						break;
					}
					const parsed = validatePatternList(parseTomlListStrict(rhs));
					if (parsed === null) {
						invalidReason = `test_groups.${subKey} must be a list of relative forward-slash globs`;
						break;
					}
					localGroups[subKey] = parsed;
					localFromConfig = true;
				}
			} else if (section === groupSec) {
				const key = rawKey.replace(/^["']|["']$/gu, '');
				if (!TEST_GROUPS.includes(key)) {
					invalidReason = `unknown test_groups key ${key}`;
					break;
				}
				const parsed = validatePatternList(parseTomlListStrict(rhs));
				if (parsed === null) {
					invalidReason = `test_groups.${key} must be a list of relative forward-slash globs`;
					break;
				}
				localGroups[key] = parsed;
				localFromConfig = true;
			}
		}
		if (invalidReason) {
			warnings.push(
				`${label}'s [gate_outcome] is not valid (${invalidReason}): using stated defaults (${DEFAULT_PER_MERGE_BUDGET_MINUTES} min budget, ${DEFAULT_SLOW_NEW_TEST_SECONDS}s slow-new)`
			);
		} else {
			cfgBudget = localBudget;
			cfgSlowNew = localSlowNew;
			testGroups = localGroups;
			fromConfig = localFromConfig;
		}
		break;
	}
	const hasOverride = perMergeBudgetMinutes !== undefined || slowNewTestSeconds !== undefined;
	return {
		perMergeBudgetMinutes: perMergeBudgetMinutes ?? cfgBudget,
		slowNewTestSeconds: slowNewTestSeconds ?? cfgSlowNew,
		testGroups,
		source: hasOverride ? 'override' : fromConfig ? 'botcore.toml' : 'default',
		warnings,
	};
}

/** Linear-time glob matching for one segment (`*` and `?`; `[...]` treated literally). */
function matchSegment(text, pattern) {
	let ti = 0;
	let pi = 0;
	let star = -1;
	let match = 0;
	while (ti < text.length) {
		if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
			ti++;
			pi++;
		} else if (pi < pattern.length && pattern[pi] === '*') {
			star = pi++;
			match = ti;
		} else if (star !== -1) {
			pi = star + 1;
			ti = ++match;
		} else {
			return false;
		}
	}
	while (pi < pattern.length && pattern[pi] === '*') pi++;
	return pi === pattern.length;
}

/** Linear-time POSIX path glob matching with `**` zero-or-more segments. */
export function matchGlob(filePath, pattern) {
	const pathParts = filePath.split('/').filter(Boolean);
	const patParts = pattern.split('/').filter(Boolean);
	const memo = new Map();
	const match = (pi, gi) => {
		const key = `${pi}:${gi}`;
		if (memo.has(key)) return memo.get(key);
		let res = false;
		if (gi === patParts.length) res = pi === pathParts.length;
		else if (patParts[gi] === '**')
			res = match(pi, gi + 1) || (pi < pathParts.length && match(pi + 1, gi));
		else if (pi < pathParts.length && matchSegment(pathParts[pi], patParts[gi]))
			res = match(pi + 1, gi + 1);
		memo.set(key, res);
		return res;
	};
	return match(0, 0);
}

export function groupsForFile(filePath, testGroups) {
	return TEST_GROUPS.filter((g) => (testGroups[g] ?? []).some((pat) => matchGlob(filePath, pat)));
}

function tryGit(root, args) {
	try {
		return execFileSync('git', args, {
			cwd: root,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
	} catch {
		return null;
	}
}

export function branchTestFileChanges(root, baseRef, isTrackedTestFn) {
	if (baseRef !== undefined) {
		if (typeof baseRef !== 'string' || !baseRef.trim() || baseRef.startsWith('-')) {
			throw new Error(
				`Invalid --base ref '${baseRef}'. Pass a branch, tag, or commit SHA (for example origin/main), or omit --base.`
			);
		}
	}
	const candidates = baseRef
		? [baseRef]
		: [
				'refs/remotes/origin/HEAD',
				'refs/remotes/origin/main',
				'refs/remotes/origin/master',
				'refs/heads/main',
				'refs/heads/master',
			];
	let resolvedRef = null;
	let commit = null;
	for (const ref of candidates) {
		const out = tryGit(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
		if (out?.trim()) {
			resolvedRef = ref;
			commit = out.trim();
			break;
		}
	}
	if (!commit) {
		if (baseRef !== undefined) {
			throw new Error(
				`Base ref '${baseRef}' not found. Run 'git fetch origin' or pass an existing branch, tag, or commit SHA with --base.`
			);
		}
		return {
			baseRef: null,
			baseCommit: null,
			baseTimeMs: null,
			added: [],
			modified: [],
			deleted: [],
			error: 'the checkout has no default branch (origin/HEAD, origin/main, or main)',
		};
	}
	const mergeBase = tryGit(root, ['merge-base', commit, 'HEAD'])?.trim() || commit;
	const isoStamp = tryGit(root, ['show', '-s', '--format=%cI', mergeBase])?.trim() || null;
	const baseTimeMs = isoStamp ? Date.parse(isoStamp) : null;
	const added = new Set();
	const modified = new Set();
	const deleted = new Set();
	const diff = tryGit(root, ['diff', '--name-status', '-z', '--no-renames', mergeBase]);
	if (diff === null) {
		return {
			baseRef: resolvedRef,
			baseCommit: mergeBase,
			baseTimeMs: Number.isFinite(baseTimeMs) ? baseTimeMs : null,
			added: [],
			modified: [],
			deleted: [],
			error: `git diff against ${resolvedRef} failed`,
		};
	}
	if (diff) {
		const fields = diff.split('\0').filter(Boolean);
		for (let i = 0; i + 1 < fields.length; i += 2) {
			const status = fields[i].slice(0, 1);
			const p = fields[i + 1].replaceAll('\\', '/').replace(/^\.\//u, '');
			if (!isTrackedTestFn(p)) continue;
			if (status === 'A') added.add(p);
			else if (status === 'D') deleted.add(p);
			else modified.add(p);
		}
	}
	const untracked = tryGit(root, ['ls-files', '--others', '--exclude-standard', '-z']);
	if (untracked) {
		for (const raw of untracked.split('\0')) {
			if (!raw) continue;
			const p = raw.replaceAll('\\', '/').replace(/^\.\//u, '');
			if (isTrackedTestFn(p)) added.add(p);
		}
	}
	return {
		baseRef: resolvedRef,
		baseCommit: mergeBase,
		baseTimeMs: Number.isFinite(baseTimeMs) ? baseTimeMs : null,
		added: [...added].sort(),
		modified: [...modified].sort(),
		deleted: [...deleted].sort(),
		error: null,
	};
}

export function buildFileRunStats(samplesByFile, baseTimeMs) {
	const stats = new Map();
	for (const [path, samples] of samplesByFile ?? []) {
		const list = samples instanceof Map ? [...samples.values()] : samples;
		if (!list || list.length === 0) continue;
		const ordered = [...list].sort((a, b) => a[0] - b[0]);
		const all = ordered.map((s) => s[1]);
		const avg = all.reduce((sum, v) => sum + v, 0) / all.length;
		let baseline = null;
		let current = null;
		if (baseTimeMs !== null) {
			const before = ordered.filter(([ts]) => ts <= baseTimeMs).map(([, v]) => v);
			const after = ordered.filter(([ts]) => ts > baseTimeMs).map(([, v]) => v);
			if (before.length > 0) baseline = before.reduce((s, v) => s + v, 0) / before.length;
			if (after.length > 0) current = after.reduce((s, v) => s + v, 0) / after.length;
		}
		stats.set(path, {
			avgSeconds: avg,
			baselineSeconds: baseline,
			currentSeconds: current ?? avg,
			timedRuns: all.length,
		});
	}
	return stats;
}

export function evaluateWhenItRuns(allFiles, branch, runStats, settings, areaOf) {
	const configured = TEST_GROUPS.some((g) => (settings.testGroups[g]?.length ?? 0) > 0);
	const branchOk = !branch.error;
	const fileGroups = new Map();
	const counts = {
		'every-merge': 0,
		daily: 0,
		'before-release': 0,
		ungrouped: 0,
		multipleGroups: 0,
	};
	const ungrouped = [];
	const multipleGroups = [];
	const slowNewTests = [];
	const newFilesWithoutTiming = [];
	const addedSet = branchOk ? new Set(branch.added) : new Set();

	for (const file of allFiles) {
		const matched = configured ? groupsForFile(file, settings.testGroups) : [];
		fileGroups.set(file, matched);
		const stat = runStats.get(file);
		const sec = stat ? Math.round(stat.currentSeconds * 100) / 100 : null;
		const isNew = addedSet.has(file);

		if (isNew) {
			if (!stat) newFilesWithoutTiming.push(file);
			else if (
				stat.currentSeconds >= settings.slowNewTestSeconds &&
				(matched.length === 0 || matched.includes('every-merge'))
			) {
				slowNewTests.push({
					file,
					area: areaOf(file),
					secondsPerRun: sec,
					thresholdSeconds: settings.slowNewTestSeconds,
					currentGroups: matched,
					defaultGroup: 'daily',
					suggestion: SLOW_NEW_SUGGESTION,
				});
			}
		}

		if (!configured) continue;
		if (matched.length === 1) counts[matched[0]] += 1;
		else if (matched.length === 0) {
			ungrouped.push({
				file,
				area: areaOf(file),
				secondsPerRun: sec,
				suggestedGroup:
					isNew && stat && stat.currentSeconds >= settings.slowNewTestSeconds
						? 'daily'
						: 'every-merge',
				reason: 'matches no configured [gate_outcome.test_groups] pattern',
			});
		} else {
			multipleGroups.push({
				file,
				area: areaOf(file),
				groups: matched,
				suggestion: MULTI_GROUP_SUGGESTION,
			});
		}
	}

	slowNewTests.sort(
		(a, b) => (b.secondsPerRun ?? 0) - (a.secondsPerRun ?? 0) || a.file.localeCompare(b.file)
	);
	counts.ungrouped = configured ? ungrouped.length : allFiles.length;
	counts.multipleGroups = multipleGroups.length;
	const status = !configured
		? 'unconfigured'
		: ungrouped.length || multipleGroups.length || slowNewTests.length
			? 'issues'
			: !branchOk
				? 'unknown'
				: 'ok';
	const note = !configured
		? 'No [gate_outcome.test_groups] patterns configured in botcore.toml; every test file is currently ungrouped.'
		: status === 'issues'
			? `${ungrouped.length} ungrouped, ${multipleGroups.length} in multiple groups, ${slowNewTests.length} slow new test(s) defaulting to daily.`
			: !branchOk
				? `Branch diff unknown (${branch.error}); group membership checked on tracked files.`
				: 'Every test file belongs to exactly one group and no slow new tests are in every-merge.';
	return {
		report: {
			configured,
			status,
			branchStatus: branchOk ? 'read' : 'unknown',
			groups: [...TEST_GROUPS],
			counts,
			ungrouped,
			multipleGroups,
			slowNewTests,
			newFilesWithoutTiming,
			settings: { slowNewTestSeconds: settings.slowNewTestSeconds, source: settings.source },
			warnings: settings.warnings ?? [],
			note,
			base: branch.baseRef,
		},
		fileGroups,
	};
}

export function evaluatePerMergeBudget(allFiles, fileGroups, branch, runStats, settings, areaOf) {
	const configured = TEST_GROUPS.some((g) => (settings.testGroups[g]?.length ?? 0) > 0);
	const branchOk = !branch.error;
	const perMergeFiles = configured
		? allFiles.filter((p) => (fileGroups.get(p) ?? []).includes('every-merge'))
		: [...allFiles];
	const deletedPerMerge = configured
		? (branch.deleted ?? []).filter((p) =>
				groupsForFile(p, settings.testGroups).includes('every-merge')
			)
		: [...(branch.deleted ?? [])];
	const addedSet = branchOk ? new Set(branch.added) : new Set();
	const modifiedSet = branchOk ? new Set(branch.modified) : new Set();
	const budgetSeconds = settings.perMergeBudgetMinutes * 60;

	let totalSeconds = 0;
	let baseTotalSeconds = 0;
	let measuredFiles = 0;
	let unknownFiles = 0;
	const branchAdders = [];
	const allMeasured = [];

	for (const file of perMergeFiles) {
		const stat = runStats.get(file);
		const isAdded = addedSet.has(file);
		const isModified = modifiedSet.has(file);
		if (!stat) {
			unknownFiles += 1;
			if (isAdded || isModified) {
				branchAdders.push({
					file,
					area: areaOf(file),
					change: isAdded ? 'added' : 'modified',
					addedSeconds: null,
					currentSeconds: null,
					baselineSeconds: null,
					timingStatus: 'unknown',
				});
			}
			continue;
		}
		measuredFiles += 1;
		const cur = stat.currentSeconds;
		totalSeconds += cur;
		let baseSec = cur;
		let delta = 0;
		let timingStatus = 'measured';
		if (isAdded) {
			baseSec = 0;
			delta = cur;
		} else if (isModified) {
			if (stat.baselineSeconds !== null) {
				baseSec = stat.baselineSeconds;
				delta = cur - baseSec;
			} else {
				timingStatus = 'no-baseline';
			}
		}
		baseTotalSeconds += baseSec;
		const entry = {
			file,
			area: areaOf(file),
			change: isAdded ? 'added' : isModified ? 'modified' : 'unchanged',
			addedSeconds: timingStatus === 'measured' ? Math.round(delta * 100) / 100 : null,
			currentSeconds: Math.round(cur * 100) / 100,
			baselineSeconds: timingStatus === 'measured' ? Math.round(baseSec * 100) / 100 : null,
			timingStatus,
		};
		if (isAdded || isModified) branchAdders.push(entry);
		allMeasured.push(entry);
	}

	if (branchOk) {
		for (const file of deletedPerMerge) {
			const stat = runStats.get(file);
			if (stat) baseTotalSeconds += stat.avgSeconds;
		}
	}

	if (measuredFiles === 0) {
		return {
			status: 'unknown',
			branchStatus: branchOk ? 'read' : 'unknown',
			groupsConfigured: configured,
			budgetMinutes: settings.perMergeBudgetMinutes,
			totalMinutes: null,
			baseTotalMinutes: null,
			addedMinutes: null,
			overBudget: null,
			pushedOverBudget: null,
			perMergeFiles: perMergeFiles.length,
			measuredFiles: 0,
			unknownFiles,
			topAdders: branchAdders,
			base: branch.baseRef,
			settingsSource: settings.source,
			message: 'unknown: no per-test-file timing records available for the per-merge run',
		};
	}

	const addedTotalSeconds = totalSeconds - baseTotalSeconds;
	const totalMinutes = Math.round((totalSeconds / 60) * 100) / 100;
	const baseTotalMinutes = Math.round((baseTotalSeconds / 60) * 100) / 100;
	const addedMinutes = Math.round((addedTotalSeconds / 60) * 100) / 100;
	const ranked = (branchAdders.length > 0 ? branchAdders : allMeasured).sort(
		(a, b) =>
			Number(a.addedSeconds === null) - Number(b.addedSeconds === null) ||
			(b.addedSeconds ?? 0) - (a.addedSeconds ?? 0) ||
			Number(a.currentSeconds === null) - Number(b.currentSeconds === null) ||
			(b.currentSeconds ?? 0) - (a.currentSeconds ?? 0) ||
			a.file.localeCompare(b.file)
	);
	const positiveAdders = ranked.filter((r) => r.addedSeconds !== null && r.addedSeconds > 0);
	let overBudget = null;
	let pushedOverBudget = null;
	if (totalSeconds > budgetSeconds) {
		overBudget = true;
		pushedOverBudget = !branchOk
			? null
			: addedTotalSeconds > 0 && baseTotalSeconds <= budgetSeconds && positiveAdders.length > 0;
	} else if (unknownFiles === 0) {
		overBudget = false;
		pushedOverBudget = branchOk ? false : null;
	}
	const sign = addedMinutes >= 0 ? '+' : '';
	const message =
		overBudget === true && pushedOverBudget === true
			? `Per-merge run exceeds the ${settings.perMergeBudgetMinutes.toFixed(2)} min budget (${totalMinutes.toFixed(2)} min; ${sign}${addedMinutes.toFixed(2)} min vs ${branch.baseRef ?? 'base'}). Added most: ${positiveAdders
					.slice(0, 3)
					.map((r) => r.file)
					.join(', ')}. Report only; never blocks.`
			: overBudget === true
				? `Per-merge run is over the ${settings.perMergeBudgetMinutes.toFixed(2)} min budget (${totalMinutes.toFixed(2)} min; ${sign}${addedMinutes.toFixed(2)} min vs ${branch.baseRef ?? 'base'}). Report only; never blocks.`
				: overBudget === null
					? `unknown: ${unknownFiles} per-merge test file(s) lack timing records (measured ${measuredFiles} file(s) total ${totalMinutes.toFixed(2)} min vs ${settings.perMergeBudgetMinutes.toFixed(2)} min budget).`
					: `Per-merge run is within the ${settings.perMergeBudgetMinutes.toFixed(2)} min budget (${totalMinutes.toFixed(2)} min; ${sign}${addedMinutes.toFixed(2)} min vs ${branch.baseRef ?? 'base'}).`;
	return {
		status: unknownFiles === 0 ? 'measured' : 'partial',
		branchStatus: branchOk ? 'read' : 'unknown',
		groupsConfigured: configured,
		budgetMinutes: settings.perMergeBudgetMinutes,
		totalMinutes,
		baseTotalMinutes: branchOk ? baseTotalMinutes : null,
		addedMinutes: branchOk ? addedMinutes : null,
		overBudget,
		pushedOverBudget,
		perMergeFiles: perMergeFiles.length,
		measuredFiles,
		unknownFiles,
		topAdders: ranked,
		base: branch.baseRef,
		settingsSource: settings.source,
		message,
	};
}
