#!/usr/bin/env node
/**
 * Defect-mode helper for the bloat-sweeper skill.
 *
 * Re-derived under MIT from Lushly's `do-sweep` defect mode (lushly-dev/afd#1387, #2832).
 *
 *   targets [--area <name>] [--top <n>] [--json]
 *       Rank free hotspot source files by size and recent git churn for defect inspection.
 *
 *   file --title <t> --summary <s> --test-name <name> --test-file <path>
 *        [--test-branch <branch>] [--labels <a,b,...>] [--expect-output <text>]
 *        [--dry-run] [--json] -- <test-command...>
 *       Verify that the attached test actually executes and fails on the current checkout,
 *       validate issue labels against `scripts/issue-labels.mjs` when present, and file a
 *       `type:bug` issue with `gh issue create`. Refuses to file without a verified failing test.
 *
 * Exit: 0 done, 1 refused or error (reason on stderr).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
	areaResolver,
	churnByPath,
	countLines,
	isMeasured,
	loadSettings,
	measuredAreas,
	openPullRequestsByPath,
	requireKnownArea,
	trackedFiles,
	withSeededSkillsExcluded,
} from './sweep.mjs';

const MAX_TEST_SOURCE_CHARS = 20_000;
const MAX_OUTPUT_CHARS = 4_000;
const MAX_OUTPUT_LINES = 60;
const WIN_SHIMS = new Set([
	'pnpm',
	'npm',
	'npx',
	'pnpx',
	'corepack',
	'yarn',
	'lefthook',
	'changeset',
]);
const WIN_UNSAFE = /["%^&|<>\r\n]/;
const NON_EXEC_RE =
	/\b(?:Could not find|ENOENT|No such file or directory|Cannot find module|ERR_MODULE_NOT_FOUND|file or directory not found|collected 0 items|no test files found)\b/i;
const LANG_BY_EXT = {
	'.ts': 'ts',
	'.tsx': 'ts',
	'.mts': 'ts',
	'.cts': 'ts',
	'.js': 'js',
	'.jsx': 'js',
	'.mjs': 'js',
	'.cjs': 'js',
	'.py': 'python',
	'.rs': 'rust',
	'.cpp': 'cpp',
	'.hpp': 'cpp',
	'.cc': 'cpp',
	'.h': 'cpp',
};
const USAGE =
	'Usage: defect-sweep.mjs targets [--area <name>] [--top <n>] [--json] | file --title <t> --summary <s> --test-name <name> --test-file <path> [--test-branch <branch>] [--labels <csv>] [--expect-output <text>] [--dry-run] [--json] -- <test-cmd...>';

export class DefectFilingError extends Error {}

function resolveExec(command, args) {
	if (process.platform !== 'win32' || win32.extname(command) !== '') {
		return { file: command, args, shell: false };
	}
	const isPath = /[\\/]/.test(command);
	const needsShell = isPath ? existsSync(`${command}.cmd`) : WIN_SHIMS.has(command);
	if (!needsShell) return { file: command, args, shell: false };
	const file = isPath ? `${command}.cmd` : command;
	const line = [file, ...args]
		.map((arg) => {
			const text = String(arg);
			if (WIN_UNSAFE.test(text)) {
				throw new DefectFilingError(`Refusing to pass ${JSON.stringify(text)} through cmd.exe.`);
			}
			return text === '' || /\s/.test(text) ? `"${text}"` : text;
		})
		.join(' ');
	return { file: line, args: [], shell: true };
}

function defaultExec(command, args, { cwd }) {
	const target = resolveExec(command, args);
	const result = spawnSync(target.file, target.args, {
		cwd,
		shell: target.shell,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 16 * 1024 * 1024,
	});
	return {
		status: result.status,
		signal: result.signal ?? null,
		stdout: result.stdout ?? '',
		stderr: result.stderr ?? '',
		error: result.error ?? null,
	};
}

/** Hotspot ranking score: size weighted by recent churn so active complex files rank first. */
export function hotspotScore(lines, churn) {
	return lines * (1 + churn);
}

/** Rank measured files as defect-inspection hotspots: churned or oversized files first. */
export function rankHotspots(files, threshold) {
	return files
		.filter((file) => file.churn > 0 || file.lines >= threshold)
		.map((file) => ({ ...file, score: hotspotScore(file.lines, file.churn) }))
		.sort(
			(a, b) =>
				b.score - a.score || b.churn - a.churn || b.lines - a.lines || a.path.localeCompare(b.path)
		);
}

export function measureTargets(root, settings, area, paths) {
	const areaOf = areaResolver(paths);
	const measured = paths.filter(
		(path) => isMeasured(path, settings) && existsSync(join(root, path))
	);
	if (measured.length === 0) {
		throw new DefectFilingError('Measured no source files: check [sweep] extensions and exclude.');
	}
	const churn = churnByPath(root, settings.churnDays);
	const pulls = openPullRequestsByPath(root);
	const files = measured.map((path) => ({
		path,
		area: areaOf(path),
		lines: countLines(readFileSync(join(root, path), 'utf8')),
		churn: churn.get(path) ?? 0,
		openPullRequests: pulls.byPath.get(path) ?? [],
	}));
	const inArea = rankHotspots(files, settings.threshold).filter((f) => !area || f.area === area);
	const hotspots = inArea.filter((file) => file.openPullRequests.length === 0);
	const skippedOpenPrCount = inArea.length - hotspots.length;
	const headResult = defaultExec('git', ['rev-parse', '--short', 'HEAD'], { cwd: root });
	const head = headResult.status === 0 ? headResult.stdout.trim() : 'unknown';
	return {
		head,
		date: new Date().toISOString().slice(0, 10),
		churnDays: settings.churnDays,
		threshold: settings.threshold,
		area: area ?? hotspots[0]?.area ?? null,
		hotspots,
		skippedOpenPrCount,
		pullRequestsKnown: pulls.known,
	};
}

export function formatTargets(report, top) {
	const lines = [
		`Defect sweep hotspots @ ${report.head} (${report.date})`,
		`  area: ${report.area ?? 'none: no free hotspot candidates'}`,
		`  window: ${report.churnDays} days, size threshold: ${report.threshold} lines`,
		'',
		`Hotspots, by lines x (1 + commits in ${report.churnDays} days):`,
		...report.hotspots
			.slice(0, top)
			.map(
				(file) =>
					`  ${String(file.lines).padStart(5)} lines ${String(file.churn).padStart(3)} commits  ${file.path}  (${file.area})`
			),
	];
	if (report.hotspots.length === 0) {
		lines.push('  (no free files with recent churn or above threshold)');
	}
	if (report.skippedOpenPrCount > 0) {
		lines.push(`  (${report.skippedOpenPrCount} hotspot(s) skipped due to open pull requests)`);
	}
	if (!report.pullRequestsKnown) {
		lines.push('', 'Open pull requests were not read (`gh` failed): check candidates by hand.');
	}
	return lines.join('\n');
}

function backtickFence(text) {
	let longest = 2;
	for (const match of text.matchAll(/`+/g)) {
		if (match[0].length > longest) longest = match[0].length;
	}
	return '`'.repeat(longest + 1);
}

function boundOutput(text) {
	const lines = text.trim().split('\n');
	let out = (lines.length > MAX_OUTPUT_LINES ? lines.slice(-MAX_OUTPUT_LINES) : lines).join('\n');
	if (out.length > MAX_OUTPUT_CHARS) out = `...\n${out.slice(-MAX_OUTPUT_CHARS)}`;
	return out;
}

function normalizeLabels(rawLabels, hasIssueLabelsScript) {
	const raw =
		typeof rawLabels === 'string' && rawLabels.trim()
			? rawLabels
					.split(',')
					.map((item) => item.trim())
					.filter(Boolean)
			: hasIssueLabelsScript
				? []
				: ['type:bug'];
	const labels = [...new Set(raw)];
	if (labels.length === 0) {
		throw new DefectFilingError(
			'Refusing to file: provide triaged --labels (including `type:bug`) that satisfy scripts/issue-labels.mjs.'
		);
	}
	if (!labels.includes('type:bug')) {
		throw new DefectFilingError(
			`Refusing to file: defect issues must include the \`type:bug\` label (got: ${labels.join(', ')}).`
		);
	}
	return labels;
}

export function buildIssueBody({
	summary,
	testName,
	testCommand,
	testFile,
	testBranch,
	branchSha,
	testSource,
	baseSha,
	exitCode,
	output,
}) {
	const sections = [
		'## Defect',
		'',
		summary.trim(),
		'',
		'## Failing test',
		'',
		`- **Test:** \`${testName.trim()}\``,
		`- **Base:** \`${baseSha}\``,
		`- **Command:** \`${testCommand.join(' ')}\``,
	];
	if (testBranch) {
		sections.push(`- **Branch:** \`${testBranch}\` @ \`${branchSha}\` (\`${testFile}\`)`);
	} else {
		sections.push(`- **File:** \`${testFile}\``);
	}
	if (testSource !== null) {
		const src = testSource.trimEnd();
		const fence = backtickFence(src);
		const lang = LANG_BY_EXT[extname(testFile).toLowerCase()] ?? '';
		sections.push('', `${fence}${lang}`, src, fence);
	}
	const bounded = boundOutput(output);
	const outFence = backtickFence(bounded);
	sections.push(
		'',
		'## Observed failure',
		'',
		`Exited with status \`${exitCode}\`:`,
		'',
		`${outFence}text`,
		bounded,
		outFence,
		'',
		`_Filed by sweep defect mode (verified failing on \`${baseSha}\`)._`
	);
	return `${sections.join('\n')}\n`;
}

/**
 * Verify a failing test and file a GitHub bug issue (or return the verified payload under dryRun).
 * Throws `DefectFilingError` and never invokes `gh issue create` if any invariant fails.
 */
export function fileDefect(options, { root = process.cwd(), exec = defaultExec } = {}) {
	const title = typeof options.title === 'string' ? options.title.trim() : '';
	const summary = typeof options.summary === 'string' ? options.summary.trim() : '';
	const testName = typeof options.testName === 'string' ? options.testName.trim() : '';
	const testFile = typeof options.testFile === 'string' ? options.testFile.trim() : '';
	const testBranch = typeof options.testBranch === 'string' ? options.testBranch.trim() : '';
	const expectOutput = typeof options.expectOutput === 'string' ? options.expectOutput : undefined;
	const testCommand = Array.isArray(options.testCommand)
		? options.testCommand.filter((part) => typeof part === 'string' && part.length > 0)
		: [];

	if (!title) throw new DefectFilingError('Refusing to file: --title is required.');
	if (!summary) throw new DefectFilingError('Refusing to file: --summary is required.');
	if (!testName) {
		throw new DefectFilingError(
			'Refusing to file: --test-name is required to name the failing test.'
		);
	}
	if (!testFile) {
		throw new DefectFilingError(
			'Refusing to file: attach a failing test file via --test-file <path> (with optional --test-branch <branch>).'
		);
	}
	if (testCommand.length === 0) {
		throw new DefectFilingError(
			'Refusing to file: provide the failing test command after `--` so it can be verified failing.'
		);
	}

	const absTestFile = resolve(root, testFile);
	if (!existsSync(absTestFile)) {
		throw new DefectFilingError(`Refusing to file: --test-file "${testFile}" does not exist.`);
	}
	const diskContent = readFileSync(absTestFile, 'utf8');
	if (!diskContent.trim()) {
		throw new DefectFilingError(`Refusing to file: --test-file "${testFile}" is empty.`);
	}

	let testSource = null;
	let branchSha = null;
	if (testBranch) {
		if (testBranch.startsWith('-')) {
			throw new DefectFilingError(`Refusing to file: invalid --test-branch "${testBranch}".`);
		}
		const relPosix = relative(root, absTestFile).replaceAll('\\', '/');
		if (!relPosix || relPosix.startsWith('..') || isAbsolute(relPosix)) {
			throw new DefectFilingError(
				`Refusing to file: --test-file "${testFile}" must be inside the repository when using --test-branch.`
			);
		}
		const verifyBranch = exec(
			'git',
			['rev-parse', '--verify', '--end-of-options', `${testBranch}^{commit}`],
			{ cwd: root }
		);
		if (verifyBranch.error || verifyBranch.status !== 0 || !verifyBranch.stdout.trim()) {
			throw new DefectFilingError(
				`Refusing to file: --test-branch "${testBranch}" does not resolve to a commit.`
			);
		}
		branchSha = verifyBranch.stdout.trim();
		const kind = exec('git', ['cat-file', '-t', '--end-of-options', `${branchSha}:${relPosix}`], {
			cwd: root,
		});
		if (kind.error || kind.status !== 0 || kind.stdout.trim() !== 'blob') {
			throw new DefectFilingError(
				`Refusing to file: "${relPosix}" is not a committed file blob on branch "${testBranch}".`
			);
		}
		const blob = exec('git', ['cat-file', '-p', '--end-of-options', `${branchSha}:${relPosix}`], {
			cwd: root,
		});
		if (blob.error || blob.status !== 0 || !blob.stdout.trim()) {
			throw new DefectFilingError(
				`Refusing to file: committed test file "${relPosix}" on "${testBranch}" is empty or unreadable.`
			);
		}
		if (blob.stdout !== diskContent) {
			throw new DefectFilingError(
				`Refusing to file: "${relPosix}" on disk differs from committed blob on "${testBranch}". Commit the exact failing test first.`
			);
		}
		if (diskContent.length <= MAX_TEST_SOURCE_CHARS) testSource = diskContent;
	} else {
		if (diskContent.length > MAX_TEST_SOURCE_CHARS) {
			throw new DefectFilingError(
				`Refusing to file: --test-file "${testFile}" is ${diskContent.length} chars (over ${MAX_TEST_SOURCE_CHARS}); commit it on a branch and pass --test-branch instead.`
			);
		}
		testSource = diskContent;
	}

	const labelsScript = join(root, 'scripts', 'issue-labels.mjs');
	const hasLabelsScript = existsSync(labelsScript);
	const labels = normalizeLabels(options.labels, hasLabelsScript);
	if (hasLabelsScript) {
		const check = exec(process.execPath, [labelsScript, 'check', '--labels', labels.join(',')], {
			cwd: root,
		});
		if (check.error || check.status !== 0) {
			const detail = (check.stderr || check.stdout || check.error?.message || '').trim();
			throw new DefectFilingError(
				`Refusing to file: labels (${labels.join(', ')}) failed scripts/issue-labels.mjs check: ${detail}`
			);
		}
	}

	const runResult = exec(testCommand[0], testCommand.slice(1), { cwd: root });
	if (runResult.error || runResult.status === null) {
		const why = runResult.error
			? runResult.error.message
			: `terminated by signal ${runResult.signal}`;
		throw new DefectFilingError(
			`Refusing to file: test command could not run (${why}). A missing tool or crashed harness is not a failing test.`
		);
	}
	if (runResult.status === 0) {
		throw new DefectFilingError(
			'Refusing to file: test command passed (exit 0). Defect mode files an issue only with a failing test.'
		);
	}
	const combinedOutput = [runResult.stdout, runResult.stderr].filter(Boolean).join('\n').trim();
	if (!combinedOutput) {
		throw new DefectFilingError(
			`Refusing to file: test command exited ${runResult.status} with no diagnostic output.`
		);
	}
	if (NON_EXEC_RE.test(combinedOutput)) {
		throw new DefectFilingError(
			'Refusing to file: test runner reported a missing file/module or zero tests executed instead of a failing test.'
		);
	}
	if (!combinedOutput.includes(testName)) {
		throw new DefectFilingError(
			`Refusing to file: test output did not identify the named failing test "${testName}".`
		);
	}
	if (expectOutput !== undefined && !combinedOutput.includes(expectOutput)) {
		throw new DefectFilingError(
			`Refusing to file: failing test output did not contain expected text "${expectOutput}".`
		);
	}

	const headResult = exec('git', ['rev-parse', '--short', 'HEAD'], { cwd: root });
	const baseSha =
		headResult.status === 0 && headResult.stdout.trim() ? headResult.stdout.trim() : 'HEAD';

	const body = buildIssueBody({
		summary,
		testName,
		testCommand,
		testFile,
		testBranch,
		branchSha: branchSha ? branchSha.slice(0, 12) : null,
		testSource,
		baseSha,
		exitCode: runResult.status,
		output: combinedOutput,
	});

	if (options.dryRun) {
		return {
			filed: false,
			dryRun: true,
			title,
			labels,
			baseSha,
			testName,
			testExitCode: runResult.status,
			body,
		};
	}

	const ghArgs = [
		'issue',
		'create',
		'--title',
		title,
		'--body',
		body,
		...labels.flatMap((label) => ['--label', label]),
	];
	const created = exec('gh', ghArgs, { cwd: root });
	if (created.error || created.status !== 0) {
		const why = (
			created.stderr ||
			created.stdout ||
			created.error?.message ||
			'unknown error'
		).trim();
		throw new DefectFilingError(`gh issue create failed: ${why}`);
	}
	return {
		filed: true,
		dryRun: false,
		url: created.stdout.trim(),
		title,
		labels,
		baseSha,
		testName,
		testExitCode: runResult.status,
		body,
	};
}

export function main(args, root, exec = defaultExec) {
	const [command, ...rest] = args;
	const resolvedRoot =
		root ??
		(() => {
			const top = exec('git', ['rev-parse', '--show-toplevel'], { cwd: process.cwd() });
			if (top.status !== 0 || !top.stdout.trim()) {
				throw new DefectFilingError('Could not find git repository root.');
			}
			return top.stdout.trim();
		})();

	if (command === 'targets') {
		const { values } = parseArgs({
			args: rest,
			options: { area: { type: 'string' }, top: { type: 'string' }, json: { type: 'boolean' } },
		});
		const top = values.top === undefined ? 10 : Number(values.top);
		if (!Number.isInteger(top) || top < 1) {
			throw new DefectFilingError(`--top takes a positive whole number.\n${USAGE}`);
		}
		const configured = loadSettings(resolvedRoot);
		const paths = trackedFiles(resolvedRoot);
		const settings = withSeededSkillsExcluded(resolvedRoot, paths, configured);
		requireKnownArea(values.area, measuredAreas(paths, settings));
		const report = measureTargets(resolvedRoot, settings, values.area, paths);
		if (values.json) {
			return JSON.stringify({ ...report, hotspots: report.hotspots.slice(0, top) }, null, 2);
		}
		return formatTargets(report, top);
	}

	if (command === 'file') {
		const sepIndex = rest.indexOf('--');
		const flagArgs = sepIndex === -1 ? rest : rest.slice(0, sepIndex);
		const testCommand = sepIndex === -1 ? [] : rest.slice(sepIndex + 1);
		const { values } = parseArgs({
			args: flagArgs,
			options: {
				title: { type: 'string' },
				summary: { type: 'string' },
				'test-name': { type: 'string' },
				'test-file': { type: 'string' },
				'test-branch': { type: 'string' },
				labels: { type: 'string' },
				'expect-output': { type: 'string' },
				'dry-run': { type: 'boolean' },
				json: { type: 'boolean' },
			},
		});
		const result = fileDefect(
			{
				title: values.title,
				summary: values.summary,
				testName: values['test-name'],
				testFile: values['test-file'],
				testBranch: values['test-branch'],
				labels: values.labels,
				expectOutput: values['expect-output'],
				dryRun: Boolean(values['dry-run']),
				testCommand,
			},
			{ root: resolvedRoot, exec }
		);
		if (values.json) return JSON.stringify(result, null, 2);
		if (result.dryRun) {
			return `Verified failing test (exit ${result.testExitCode}) on ${result.baseSha}; dry-run would file "${result.title}" with labels [${result.labels.join(', ')}].`;
		}
		return `Filed ${result.url} (verified failing test "${result.testName}", exit ${result.testExitCode} on ${result.baseSha}).`;
	}

	throw new DefectFilingError(USAGE);
}

function isEntry() {
	try {
		return (
			Boolean(process.argv[1]) &&
			realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
		);
	} catch {
		return false;
	}
}

if (isEntry()) {
	try {
		console.log(main(process.argv.slice(2)));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
