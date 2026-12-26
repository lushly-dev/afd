/**
 * Test-mode measurements for the bloat-sweeper skill (`sweep.mjs tests`).
 *
 * Ranks tracked test files (which `bloat` skips) by five objective signals:
 *   1. Size (line count, weighted past `file_size_warn`)
 *   2. Share of assertions on mock calls (`mockAssertions / totalAssertions`)
 *   3. Mock declarations per file (`vi.mock`, `vi.fn`, `patch`, `MagicMock`, etc.)
 *   4. Test cases duplicated across files (normalized case body; short cases also match title)
 *   5. File names or test titles that cite coverage (excluding tests of a coverage module)
 *
 * Read-only: reports candidates for folding or owner-approved retirement; deletes nothing.
 *
 * Masking, case extraction and the assertion, mock and coverage counts live in
 * `test-sweep-parsers.mjs`; this file selects test files and finds, scores and reports.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import {
	areaResolver,
	churnByPath,
	comparableLines,
	countLines,
	isMeasured,
	MEASURES_SCHEMA_VERSION,
	openPullRequestsByPath,
} from './sweep.mjs';
import {
	branchTestFileChanges,
	buildFileRunStats,
	evaluatePerMergeBudget,
	evaluateWhenItRuns,
	loadGateOutcomeGroupSettings,
} from './test-sweep-groups.mjs';
import {
	formatItems3To5Sections,
	formatPrCheckLines,
	mapSavedPerMergeBudget,
	mapSavedWhenItRuns,
} from './test-sweep-groups-format.mjs';
import {
	DEFAULT_COSTLY_MINUTES_PER_WEEK,
	DEFAULT_QUIET_MIN_RUNS,
	loadTestFileOutcomes,
	unknownFileOutcome,
} from './test-sweep-outcomes.mjs';
import {
	countAssertions,
	countMockDeclarations,
	extractTestCases,
	hasCoverageWord,
	maskCode,
} from './test-sweep-parsers.mjs';

export { countAssertions, countMockDeclarations, extractTestCases, hasCoverageWord, maskCode };

const MEASURE_IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** Directories holding output, dependencies, generated code or snapshots: never test targets. */
const NON_TEST_SKIPPED_SEGMENTS = new Set([
	'node_modules',
	'dist',
	'build',
	'coverage',
	'vendor',
	'generated',
	'_generated',
	'__snapshots__',
]);

const FIXTURE_SEGMENTS = new Set(['fixture', 'fixtures', '__fixtures__']);
const TEST_DIR_SEGMENTS = new Set(['test', 'tests', '__tests__']);
const IGNORED_TEST_NAME = /\.d\.[cm]?ts$|\.stories\.[^.]+$/u;
const EXPLICIT_TEST_NAME =
	/\.(?:test|spec)\.[^.]+$|(?:^|\/)test_[^/]*\.(?:py|rs|cpp|cc|cxx)$|_test\.(?:py|rs|cpp|cc|cxx)$/u;
const JS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const CPP_SOURCE_EXTS = new Set(['.cpp', '.cc', '.cxx']);
const JS_SUPPORT_STEM = /^(?:index|setup|helpers?|utils?|types|mocks?|factories|constants)$/iu;

/** Minimum comparable lines in a test case body to match duplicates without matching titles. */
export const MIN_BODY_DUPLICATE_LINES = 3;
/** Mock-assertion threshold used for the summary's mock-heavy file count. */
export const HIGH_MOCK_SHARE = 0.4;
export const HIGH_MOCK_MIN_ASSERTIONS = 3;

export function detectTestLanguage(path) {
	const ext = extname(path).toLowerCase();
	if (JS_EXTS.has(ext)) return 'js';
	if (ext === '.py') return 'python';
	if (ext === '.rs') return 'rust';
	if (
		ext === '.cpp' ||
		ext === '.cc' ||
		ext === '.cxx' ||
		ext === '.hpp' ||
		ext === '.hh' ||
		ext === '.hxx' ||
		ext === '.c' ||
		ext === '.h'
	) {
		return 'cpp';
	}
	return 'other';
}

/**
 * Whether a tracked path is a test file measured by `sweep.mjs tests`.
 * Honors `[sweep] extensions` and `exclude` (including seeded Botcore skills),
 * skips output/fixture directories, and excludes support files like `conftest.py`.
 */
export function isTestFile(path, settings) {
	if (!settings.extensions.some((extension) => path.endsWith(extension))) return false;
	if (IGNORED_TEST_NAME.test(path)) return false;
	const segments = path.split('/');
	const dirs = segments.slice(0, -1);
	if (segments.some((segment) => NON_TEST_SKIPPED_SEGMENTS.has(segment))) return false;
	if (dirs.some((segment) => FIXTURE_SEGMENTS.has(segment))) return false;
	if (
		settings.exclude.some(
			(prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)
		)
	) {
		return false;
	}
	if (EXPLICIT_TEST_NAME.test(path)) return true;
	const ext = extname(path).toLowerCase();
	if (dirs.some((segment) => TEST_DIR_SEGMENTS.has(segment))) {
		if (ext === '.rs' || CPP_SOURCE_EXTS.has(ext)) return true;
		if (dirs.includes('__tests__') && JS_EXTS.has(ext)) {
			const stem = basename(path, ext);
			return !JS_SUPPORT_STEM.test(stem);
		}
	}
	return false;
}

/** Sorted areas holding measured test files; accepted by `sweep.mjs tests --area`. */
export function testAreas(paths, settings) {
	const areaOf = areaResolver(paths);
	return [...new Set(paths.filter((path) => isTestFile(path, settings)).map(areaOf))].sort();
}

function normalizeStem(stem) {
	return stem.toLowerCase().replace(/[_-]+/gu, '-');
}

/** Subject stem of a test file with test prefixes/suffixes stripped (`branch-coverage.test.ts` -> `branch-coverage`). */
export function testSubjectStem(path) {
	const file = basename(path);
	const dotTest = /^(.+?)\.(?:test|spec)\.[^.]+$/u.exec(file);
	if (dotTest) return dotTest[1];
	const pyPrefix = /^test_(.+?)\.(?:py|rs|cpp|cc|cxx)$/u.exec(file);
	if (pyPrefix) return pyPrefix[1];
	const suffix = /^(.+?)_test\.(?:py|rs|cpp|cc|cxx)$/u.exec(file);
	if (suffix) return suffix[1];
	return basename(file, extname(file));
}

function sourceStemsByArea(paths, settings, areaOf) {
	const map = new Map();
	for (const path of paths) {
		if (!isMeasured(path, settings)) continue;
		const area = areaOf(path);
		const stem = normalizeStem(basename(path, extname(path)));
		const stems = map.get(area) ?? new Set();
		stems.add(stem);
		map.set(area, stems);
	}
	return map;
}

// ── Duplicated cases across files ────────────────────────────────────────────

function normalizeTitle(title) {
	return title.trim().toLowerCase().replace(/\s+/gu, ' ');
}

/**
 * Finds test cases duplicated across two or more distinct files.
 * Cases with >= MIN_BODY_DUPLICATE_LINES comparable lines match by body alone;
 * shorter non-empty cases match by normalized title + body to avoid false positives.
 */
export function findDuplicatedCases(analyzedFiles) {
	const buckets = new Map();
	for (const file of analyzedFiles) {
		for (const testCase of file.cases) {
			const lines = comparableLines(testCase.body);
			if (lines.length === 0) continue;
			const bodyKey = lines.map(({ text }) => text).join('\n');
			const key =
				lines.length >= MIN_BODY_DUPLICATE_LINES
					? `body:${bodyKey}`
					: `short:${normalizeTitle(testCase.name)}\n${bodyKey}`;
			const bucket = buckets.get(key) ?? {
				lines: lines.length,
				places: [],
				files: new Set(),
			};
			bucket.places.push({ path: file.path, line: testCase.line, name: testCase.name });
			bucket.files.add(file.path);
			buckets.set(key, bucket);
		}
	}

	const groups = [];
	const perFileCounts = new Map();
	for (const bucket of buckets.values()) {
		if (bucket.files.size < 2) continue;
		const files = [...bucket.files].sort();
		const places = [...bucket.places].sort(
			(a, b) => a.path.localeCompare(b.path) || a.line - b.line
		);
		groups.push({
			files,
			lines: bucket.lines,
			sampleName: places[0].name,
			places,
		});
		for (const place of bucket.places) {
			perFileCounts.set(place.path, (perFileCounts.get(place.path) ?? 0) + 1);
		}
	}

	groups.sort(
		(a, b) =>
			b.files.length - a.files.length || b.lines - a.lines || a.files[0].localeCompare(b.files[0])
	);
	return { groups, perFileCounts };
}

// ── File analysis and ranking ────────────────────────────────────────────────

export function analyzeTestFile({
	path,
	contents,
	area = '.',
	churn = 0,
	openPullRequests = [],
	isCoverageModule = false,
}) {
	const lang = detectTestLanguage(path);
	const lines = countLines(contents);
	const masked = maskCode(contents, lang);
	const { totalAssertions, mockAssertions } = countAssertions(masked, lang);
	const mockDeclarations = countMockDeclarations(masked, lang);
	const { cases, titles } = extractTestCases(contents, lang, masked);
	const mockAssertionShare =
		totalAssertions > 0 ? Math.round((mockAssertions / totalAssertions) * 1000) / 1000 : 0;
	const coverageFileName = !isCoverageModule && hasCoverageWord(testSubjectStem(path));
	const coverageTitles = isCoverageModule
		? 0
		: titles.filter((title) => hasCoverageWord(title)).length;
	return {
		path,
		area,
		lang,
		lines,
		churn,
		openPullRequests,
		totalAssertions,
		mockAssertions,
		mockAssertionShare,
		mockDeclarations,
		caseCount: cases.length,
		cases,
		coverageFileName,
		coverageTitles,
		duplicatedCases: 0,
	};
}

/**
 * Objective composite score combining all five signals so the worst test-bloat
 * candidates rank first. Every underlying signal is printed alongside the score.
 */
export function scoreTestFile(file, threshold = 500) {
	const limit = Math.max(1, threshold);
	const sizePoints = Math.min(20, (file.lines / limit) * 2 + Math.max(0, file.lines - limit) / 250);
	const mockAssertPoints =
		file.mockAssertions >= HIGH_MOCK_MIN_ASSERTIONS
			? file.mockAssertionShare * 10
			: file.mockAssertionShare * file.mockAssertions;
	const mockDeclPoints = Math.min(file.mockDeclarations, 40) * 0.5;
	const dupPoints = file.duplicatedCases * 3;
	const coveragePoints = (file.coverageFileName ? 8 : 0) + Math.min(file.coverageTitles, 10) * 1.5;
	return (
		Math.round((sizePoints + mockAssertPoints + mockDeclPoints + dupPoints + coveragePoints) * 10) /
		10
	);
}

export function rankTestFiles(analyzedFiles, threshold = 500) {
	return analyzedFiles
		.map((file) => {
			const { cases: _cases, ...summary } = file;
			return { ...summary, score: scoreTestFile(file, threshold) };
		})
		.sort((a, b) => b.score - a.score || b.lines - a.lines || a.path.localeCompare(b.path));
}

export function measureTests(
	root,
	settings,
	area,
	paths,
	{
		head = 'HEAD',
		date = new Date().toISOString().slice(0, 10),
		outcomePath,
		days = 7,
		costlyMinutesPerWeek,
		quietMinRuns,
		base,
		perMergeBudgetMinutes,
		slowNewTestSeconds,
	} = {}
) {
	const areaOf = areaResolver(paths);
	const testPaths = paths.filter(
		(path) => isTestFile(path, settings) && existsSync(join(root, path))
	);
	if (testPaths.length === 0) {
		throw new Error('Measured no test files: check [sweep] extensions and exclude.');
	}
	const churn = churnByPath(root, settings.churnDays);
	const pulls = openPullRequestsByPath(root);
	const openPullRequests = (path) => pulls.byPath.get(path) ?? [];
	const sourceStems = sourceStemsByArea(paths, settings, areaOf);

	const analyzed = testPaths.map((path) => {
		const fileArea = areaOf(path);
		const stem = normalizeStem(testSubjectStem(path));
		const isCoverageModule = hasCoverageWord(stem) && Boolean(sourceStems.get(fileArea)?.has(stem));
		return analyzeTestFile({
			path,
			contents: readFileSync(join(root, path), 'utf8'),
			area: fileArea,
			churn: churn.get(path) ?? 0,
			openPullRequests: openPullRequests(path),
			isCoverageModule,
		});
	});

	const duplicates = findDuplicatedCases(analyzed);
	for (const file of analyzed) {
		file.duplicatedCases = duplicates.perFileCounts.get(file.path) ?? 0;
	}

	const allRanked = rankTestFiles(analyzed, settings.threshold);
	const inArea = (path) => !area || areaOf(path) === area;
	const areaRanked = allRanked.filter((file) => inArea(file.path));
	const outcomeSummary = loadTestFileOutcomes(
		root,
		areaRanked.map((file) => file.path),
		{
			knownPaths: allRanked.map((file) => file.path),
			outcomePath,
			days,
			costlyMinutesPerWeek:
				costlyMinutesPerWeek ?? settings.costlyMinutesPerWeek ?? DEFAULT_COSTLY_MINUTES_PER_WEEK,
			quietMinRuns: quietMinRuns ?? settings.quietMinRuns ?? DEFAULT_QUIET_MIN_RUNS,
			areaOf,
		}
	);
	const ranked = areaRanked.map((file) => ({
		...file,
		outcome: outcomeSummary.byPath.get(file.path) ?? unknownFileOutcome(),
	}));
	const free = pulls.known ? ranked.find((file) => file.openPullRequests.length === 0) : undefined;
	const duplicatedGroups = duplicates.groups
		.filter((group) => group.files.some(inArea))
		.map((group) => ({
			...group,
			places: group.places.map((place) => ({
				...place,
				openPullRequests: openPullRequests(place.path),
			})),
		}));

	const metrics = {
		date,
		head,
		threshold: settings.threshold,
		testFiles: ranked.length,
		testLines: ranked.reduce((sum, file) => sum + file.lines, 0),
		overThreshold: ranked.filter((file) => file.lines >= settings.threshold).length,
		largestLines: ranked.reduce((most, file) => Math.max(most, file.lines), 0),
		highMockFiles: ranked.filter(
			(file) =>
				file.mockAssertions >= HIGH_MOCK_MIN_ASSERTIONS &&
				file.mockAssertionShare >= HIGH_MOCK_SHARE
		).length,
		duplicatedCases: ranked.reduce((sum, file) => sum + file.duplicatedCases, 0),
		duplicatedCaseGroups: duplicatedGroups.length,
		coverageCitedFiles: ranked.filter((file) => file.coverageFileName || file.coverageTitles > 0)
			.length,
	};

	const {
		byPath: _byPath,
		costlyAndQuiet,
		onlyFailsWhenEdited,
		samplesByFile,
		savedWhenItRuns,
		savedPerMergeBudget,
		...outcomes
	} = outcomeSummary;
	const hasThresholdOverrides =
		perMergeBudgetMinutes !== undefined || slowNewTestSeconds !== undefined;
	const baseMatchesSaved = (saved) => base === undefined || (saved && saved.base === base);
	const mappedSavedWir =
		!hasThresholdOverrides && !area && baseMatchesSaved(savedWhenItRuns)
			? mapSavedWhenItRuns(savedWhenItRuns)
			: null;
	const mappedSavedBudget =
		!hasThresholdOverrides && !area && baseMatchesSaved(savedPerMergeBudget)
			? mapSavedPerMergeBudget(savedPerMergeBudget)
			: null;
	let whenItRuns = mappedSavedWir;
	let perMergeBudget = mappedSavedBudget;
	if (!whenItRuns || !perMergeBudget) {
		const groupSettings = loadGateOutcomeGroupSettings(root, {
			perMergeBudgetMinutes,
			slowNewTestSeconds,
		});
		const branch = branchTestFileChanges(root, base, (p) => isTestFile(p, settings));
		const allCurrentScoped = [
			...new Set([...areaRanked.map((f) => f.path), ...branch.added.filter(inArea)]),
		].sort();
		const runStats = buildFileRunStats(samplesByFile, branch.baseTimeMs);
		const computed = evaluateWhenItRuns(allCurrentScoped, branch, runStats, groupSettings, areaOf);
		if (!whenItRuns) whenItRuns = computed.report;
		if (!perMergeBudget) {
			perMergeBudget = evaluatePerMergeBudget(
				allCurrentScoped,
				computed.fileGroups,
				branch,
				runStats,
				groupSettings,
				areaOf
			);
		}
	}
	return {
		metrics,
		area: area ?? free?.area ?? null,
		pullRequestsKnown: pulls.known,
		files: ranked,
		duplicatedCaseGroups: duplicatedGroups,
		outcomes,
		costlyAndQuiet,
		onlyFailsWhenEdited,
		whenItRuns,
		perMergeBudget,
	};
}

/** Build a Health `schema_version = "1.0"` measures document from a test-sweep report. */
export function toTestMeasuresDocument(report, { source = 'sweep-tests', target } = {}) {
	if (target !== undefined && !MEASURE_IDENTIFIER.test(target)) {
		throw new Error(`Invalid measure target identifier: ${target}`);
	}
	if (!MEASURE_IDENTIFIER.test(source)) {
		throw new Error(`Invalid measure source identifier: ${source}`);
	}
	const { metrics } = report;
	return {
		schema_version: MEASURES_SCHEMA_VERSION,
		source,
		...(target !== undefined ? { target } : {}),
		measures: [
			{
				key: 'test_files',
				label: 'Measured test files',
				value: metrics.testFiles,
				unit: 'files',
				direction: 'neutral',
			},
			{
				key: 'test_lines',
				label: 'Measured test lines',
				value: metrics.testLines,
				unit: 'lines',
				direction: 'neutral',
			},
			{
				key: 'test_files_over_warn',
				label: 'Test files over size warning',
				value: metrics.overThreshold,
				unit: 'files',
				direction: 'lower_is_better',
			},
			{
				key: 'largest_test_lines',
				label: 'Largest test file',
				value: metrics.largestLines,
				unit: 'lines',
				direction: 'lower_is_better',
			},
			{
				key: 'high_mock_test_files',
				label: 'Test files with >=40% mock assertions',
				value: metrics.highMockFiles,
				unit: 'files',
				direction: 'lower_is_better',
			},
			{
				key: 'duplicated_test_cases',
				label: 'Test cases duplicated across files',
				value: metrics.duplicatedCases,
				unit: 'cases',
				direction: 'lower_is_better',
			},
			{
				key: 'coverage_cited_test_files',
				label: 'Test files citing coverage in name or titles',
				value: metrics.coverageCitedFiles,
				unit: 'files',
				direction: 'lower_is_better',
			},
		],
	};
}

const heldBy = (numbers) =>
	numbers.length ? `  [open PR ${numbers.map((number) => `#${number}`).join(', ')}: skip]` : '';

function formatCoverageTag(file) {
	if (file.coverageFileName && file.coverageTitles > 0) return `name+${file.coverageTitles}t`;
	if (file.coverageFileName) return 'name';
	if (file.coverageTitles > 0) return `${file.coverageTitles}t`;
	return '-';
}

function formatMockShare(file) {
	if (file.totalAssertions === 0) return '  0% ( 0/ 0)';
	const pct = `${Math.round(file.mockAssertionShare * 100)}%`.padStart(4);
	return `${pct} (${String(file.mockAssertions).padStart(2)}/${String(file.totalAssertions).padStart(2)})`;
}

export function formatTestSweep(report, _settings, top) {
	const { metrics } = report;
	const areaLine =
		report.area ??
		(report.pullRequestsKnown
			? 'none: every measured test file has an open pull request'
			: 'unknown: open pull requests could not be completely read; decline automatic claims');
	const lines = [
		`Test sweep report @ ${metrics.head} (${metrics.date})`,
		`  area: ${areaLine}`,
		`  test files: ${metrics.testFiles} (${metrics.testLines} lines; ${metrics.overThreshold} at or over ${metrics.threshold} lines, largest ${metrics.largestLines})`,
		`  mock-heavy files (>=${Math.round(HIGH_MOCK_SHARE * 100)}% mock assertions, >=${HIGH_MOCK_MIN_ASSERTIONS} mock asserts): ${metrics.highMockFiles}`,
		`  duplicated cases across files: ${metrics.duplicatedCases} in ${metrics.duplicatedCaseGroups} groups`,
		`  coverage-cited test files: ${metrics.coverageCitedFiles}`,
		'',
		'Ranked test candidates (size, mock assertions, mock declarations, duplicated cases, coverage signals):',
		'   score  lines  mock-assert   mocks  dups  cov     path',
		...report.files.slice(0, top).map((file) => {
			const score = file.score.toFixed(1).padStart(6);
			const fileLines = String(file.lines).padStart(5);
			const mockShare = formatMockShare(file);
			const mocks = String(file.mockDeclarations).padStart(5);
			const dups = String(file.duplicatedCases).padStart(4);
			const cov = formatCoverageTag(file).padEnd(7);
			return `  ${score}  ${fileLines}  ${mockShare}  ${mocks}  ${dups}  ${cov} ${file.path}${heldBy(file.openPullRequests)}`;
		}),
	];

	if (report.duplicatedCaseGroups.length > 0) {
		lines.push('', 'Duplicated test cases across files:');
		for (const group of report.duplicatedCaseGroups.slice(0, top)) {
			lines.push(`  ${group.files.length} files (~${group.lines} lines): "${group.sampleName}"`);
			for (const place of group.places) {
				lines.push(`      ${place.path}:${place.line}${heldBy(place.openPullRequests)}`);
			}
		}
	}

	if (!report.pullRequestsKnown) {
		lines.push(
			'',
			'Open pull requests were not completely read (`gh` failed or results were truncated): decline automatic claims and check candidates by hand.'
		);
	}
	lines.push(...formatTestOutcomeSections(report, top));
	return lines.join('\n');
}

function formatTestOutcomeSections(report, top) {
	const { outcomes, costlyAndQuiet = [] } = report;
	if (!outcomes) return [];
	const { costlyMinutesPerWeek, quietMinRuns } = outcomes.settings;
	const lines = [
		'',
		`Cost and catches per test file (${outcomes.days}d window, observed ${outcomes.observedFiles}, unknown ${outcomes.unknownFiles}):`,
	];
	if (outcomes.status === 'unknown') {
		lines.push(`  unknown: ${outcomes.why}`);
	} else {
		lines.push(
			`  never failed: ${outcomes.neverFailedFiles}; had failures, no catch on record: ${outcomes.noCatchWithFailuresFiles}; real catches: ${outcomes.filesWithRealCatch}`,
			'  min/wk   runs  catches  last-catch  status              path'
		);
		const byCost = [...report.files].sort(
			(a, b) =>
				Number(b.outcome?.status === 'observed') - Number(a.outcome?.status === 'observed') ||
				(b.outcome?.minutesPerWeek ?? -1) - (a.outcome?.minutesPerWeek ?? -1) ||
				(b.outcome?.failures ?? -1) - (a.outcome?.failures ?? -1) ||
				(b.outcome?.runs ?? -1) - (a.outcome?.runs ?? -1) ||
				a.path.localeCompare(b.path)
		);
		for (const file of byCost.slice(0, top)) {
			const out = file.outcome ?? unknownFileOutcome();
			const minWk = out.minutesPerWeek === null ? 'unknown' : out.minutesPerWeek.toFixed(2);
			const runs = out.runs === null ? 'unknown' : String(out.runs);
			const catches = out.realCatches === null ? 'unknown' : String(out.realCatches);
			const last = out.lastRealCatch ? out.lastRealCatch.slice(0, 10) : '-';
			lines.push(
				`  ${minWk.padStart(7)}  ${runs.padStart(5)}  ${catches.padStart(7)}  ${last.padEnd(10)}  ${out.catchStatus.padEnd(18)}  ${file.path}`
			);
		}
	}
	if (outcomes.reportTruncated) {
		const omittedParts = [];
		if (outcomes.reportOmittedRows > 0) {
			omittedParts.push(`${outcomes.reportOmittedRows} row(s)`);
		}
		if (outcomes.reportOmittedCostlyAndQuiet > 0) {
			omittedParts.push(`${outcomes.reportOmittedCostlyAndQuiet} costly-and-quiet entry(s)`);
		}
		if (outcomes.reportOmittedOnlyFailsWhenEdited > 0) {
			omittedParts.push(
				`${outcomes.reportOmittedOnlyFailsWhenEdited} only-fails-when-edited entry(s)`
			);
		}
		lines.push(
			`  note: saved report omitted ${omittedParts.join(' and ')}; files absent from it are marked omitted-from-report`
		);
	}
	if (outcomes.sourceNote) {
		lines.push(`  note: ${outcomes.sourceNote}`);
	}
	lines.push(
		'',
		`Costly and quiet test files (>=${costlyMinutesPerWeek} min/wk, >=${quietMinRuns} runs, 0 real catches; suggests a later run, never deletion):`
	);
	if (outcomes.costlyAndQuietStatus !== 'evaluated') {
		lines.push('  unknown: no per-test-file run records available');
	} else if (costlyAndQuiet.length === 0) {
		lines.push('  none');
	} else {
		for (const item of costlyAndQuiet.slice(0, top)) {
			const tag = item.catchStatus ?? 'unknown';
			lines.push(
				`  ${`${item.minutesPerWeek.toFixed(2)} min/wk`.padStart(14)}  ${String(item.runs).padStart(4)} runs  ${tag.padEnd(18)}  ${item.path}`,
				`      suggestion: ${item.suggestion}`
			);
		}
	}
	lines.push(`  note: ${outcomes.mergeQueueNote}`);
	lines.push(...formatItems3To5Sections(report, top));
	return lines;
}

export function formatPrCheck(report, top = 10) {
	return formatPrCheckLines(report, top).join('\n').trimStart();
}
