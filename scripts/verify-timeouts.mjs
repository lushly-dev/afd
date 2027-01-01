// The local gate owns one private directory. Each package runs its normal test script,
// with a second reporter for Vitest. pnpm's aggregate exit cannot tell which packages
// failed, so keep the package exit and its own report together before deferring a file.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { readWorkspace } from './affected/workspace.mjs';
import { execTool, spawnTool } from './release/exec-tool.mjs';

export const TIMEOUT_EXIT = 86;
const MAX_FILES = 5;
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, data) => writeFileSync(path, JSON.stringify(data), { flag: 'wx' });
const receipt = (folder, dir) => join(folder, createHash('sha256').update(dir).digest('hex'));
const reporter = join(import.meta.dirname, 'verify-timeouts-reporter.mjs');

function requireResult(condition, where) {
	if (!condition) throw new Error(`Incomplete or non-timeout test failure: ${where}`);
}

function validate({ dir, file, tests }) {
	const path = relative(dir, file);
	requireResult(
		isAbsolute(dir) && isAbsolute(file) && path && !path.startsWith('..') && !isAbsolute(path),
		file
	);
	requireResult(
		Array.isArray(tests) && tests.length && new Set(tests.map((t) => t.id)).size === tests.length,
		file
	);
	for (const test of tests) {
		const { id, name, state, ms, errors, limit } = test;
		requireResult(
			typeof id === 'string' && id && typeof name === 'string' && name && Array.isArray(errors),
			file
		);
		requireResult(Number.isFinite(limit) && limit > 0, file);
		if (state === 'skipped' && test.declaredSkip === true && !errors.length && ms === undefined)
			continue;
		requireResult(Number.isFinite(ms) && ms >= 0, file);
		if (state === 'passed' && errors.length === 0) continue;
		const [error] = errors;
		requireResult(
			state === 'failed' &&
				errors.length === 1 &&
				error.name === 'TestTimeoutError' &&
				ms >= limit &&
				error.message ===
					`Test timed out in ${limit}ms.\nIf this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".`,
			file
		);
	}
	return tests.some((t) => t.state === 'failed');
}

export function readAttempt(status, report) {
	requireResult(
		Array.isArray(report) &&
			report.length &&
			new Set(report.map((r) => r.file)).size === report.length,
		'Vitest report'
	);
	const failed = report.filter(validate);
	requireResult(status === (failed.length ? TIMEOUT_EXIT : 0), `runner exit ${status}`);
	return failed;
}

function checkFiles(files) {
	requireResult(Array.isArray(files), 'workspace report');
	if (files.length > MAX_FILES) throw new Error(`More than ${MAX_FILES} files timed out`);
	if (files.length)
		requireResult(readAttempt(TIMEOUT_EXIT, files).length === files.length, 'timeout files');
	return files;
}

// Each file is a separate process. Preserve the package config and never replace
// whole-suite coverage with the coverage of just the rerun.
export async function retryFiles(files, rerun = rerunFile, options = {}) {
	checkFiles(files);
	if (!files.length) return [];
	const timings = [];
	for (const first of files) {
		const second = await rerun(first, options);
		readAttempt(0, [second]);
		const { file, tests } = first;
		requireResult(
			second.dir === first.dir && second.file === file && second.tests.length === tests.length,
			file
		);
		for (const [i, test] of tests.entries()) {
			const next = second.tests[i];
			requireResult(
				next.id === test.id &&
					next.name === test.name &&
					next.limit === test.limit &&
					(next.state === 'skipped') === (test.state === 'skipped'),
				file
			);
			if (test.state === 'failed')
				timings.push({ file, test: test.name, firstMs: test.ms, secondMs: next.ms });
		}
	}
	console.error('[affected] Passed only after rerunning timed-out files alone:');
	for (const { file, test, firstMs, secondMs } of timings)
		console.error(
			`  ${file} > ${JSON.stringify(test)}: ${firstMs.toFixed(1)}ms (timeout) -> ${secondMs.toFixed(1)}ms (passed)`
		);
	return timings;
}

// Match only the Vitest commands used by the workspace. On the second pass
// invoke just that command, never a pretest or an earlier suite joined with &&.
function vitestCommand(scripts) {
	if (scripts.posttest) return null;
	return scripts.test.match(/(?:^|&& )(vitest run(?: --config [\w.-]+)?)$/)?.[1].split(' ');
}

async function runVitest(dir, args, env, retry, { launch, parent = tmpdir() }) {
	const folder = mkdtempSync(join(parent, 'afd-vitest-'));
	try {
		const path = join(folder, 'results.json');
		const command = retry
			? ['exec', ...vitestCommand(read(join(dir, 'package.json')).scripts)]
			: ['run', 'test'];
		const argv = [...command, ...args, '--reporter=default', `--reporter=${reporter}`];
		const options = { cwd: dir, env: { ...env, AFD_VITEST_REPORT: path } };
		let status = 0;
		if (launch) {
			// Verify forwards termination to the current child, including its descendants.
			await launch(argv, options);
		} else {
			const child = spawnTool('pnpm', argv, { ...options, stdio: 'inherit' });
			if (child.error) throw child.error;
			status = child.status;
			requireResult(!child.signal && (status === 0 || (!retry && status === TIMEOUT_EXIT)), dir);
		}
		const report = read(path);
		if (!retry && status === 0 && report?.passed === true) return [];
		const failed = readAttempt(status, report);
		requireResult(
			report.every((r) => r.dir === dir),
			dir
		);
		if (!retry) return failed;
		requireResult(report.length === 1, dir);
		return report[0];
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

function rerunFile({ dir, file }, { env = process.env, launch }) {
	return runVitest(
		dir,
		[file, '--maxWorkers=1', '--no-file-parallelism'],
		{
			VITEST_FS_MODULE_CACHE: '0',
			...env,
			VITEST_MAX_WORKERS: '1',
			AFD_VITEST_RERUN: '1',
		},
		true,
		{ launch }
	);
}

export function localTimeoutRun(env) {
	if (env.CI !== undefined || env.AFD_STRICT_TESTS === '1') return null;
	const folder = mkdtempSync(join(tmpdir(), 'afd-check-'));
	write(join(folder, 'request.json'), import.meta.dirname);
	return {
		env: { ...env, AFD_TIMEOUT_RUN: folder },
		files: () => {
			const files = checkFiles(read(join(folder, 'complete.json')));
			if (files.length) {
				const root = resolve(import.meta.dirname, '..');
				const dirs = new Set(readWorkspace(root).map((pkg) => resolve(root, pkg.dir)));
				for (const file of files) requireResult(dirs.has(file.dir), file.dir);
			}
			return files;
		},
		close: () => rmSync(folder, { recursive: true, force: true }),
	};
}

export function runWorkspaceTests(root, packages, options, env) {
	const folder = env.AFD_TIMEOUT_RUN;
	requireResult(read(join(folder, 'request.json')) === import.meta.dirname, 'workspace request');
	const selected = packages.filter(
		({ dir }) => read(join(root, dir, 'package.json')).scripts?.test
	);
	if (selected.length) {
		execTool(
			'pnpm',
			[
				'-r',
				...(options.concurrency ? [`--workspace-concurrency=${options.concurrency}`] : []),
				...selected.flatMap(({ name }) => ['--filter', name]),
				...(options.noBail ? ['--no-bail'] : []),
				'exec',
				'node',
				import.meta.filename,
				...options.passthrough,
			],
			{ cwd: root, stdio: 'inherit', env }
		);
	}
	const files = selected.flatMap(({ dir }) => {
		const result = read(receipt(folder, resolve(root, dir)));
		requireResult(
			Array.isArray(result) && result.every((file) => file.dir === resolve(root, dir)),
			dir
		);
		return result;
	});
	write(join(folder, 'complete.json'), checkFiles(files));
	if (files.length)
		console.error(
			`[affected] ${files.length} timed-out file(s) pending. Other checks must pass before retry.`
		);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
	const dir = process.cwd();
	const { AFD_TIMEOUT_RUN: folder, ...env } = process.env;
	const args = process.argv.slice(2);
	const { scripts } = read(join(dir, 'package.json'));
	let pending = [];
	if (vitestCommand(scripts)) {
		pending = await runVitest(
			dir,
			[...args, ...(args.includes('--coverage') ? ['--coverage.reportOnFailure'] : [])],
			env,
			false,
			{ parent: folder }
		);
	} else {
		execTool('pnpm', ['run', 'test', ...args], { cwd: dir, stdio: 'inherit', env });
	}
	write(receipt(folder, dir), pending);
}
