import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	attribute,
	failureEvidence,
	parseArguments,
	reportEvidence,
	run,
} from './merge-lane-attribution.mjs';

const script = fileURLToPath(new URL('./merge-lane-attribution.mjs', import.meta.url));
const STAMP = '2030-01-02T03:04:05.6789012Z ';
const COVERAGE = {
	units: [
		{
			path: 'packages/core',
			include: ['src/**/*.ts'],
			exclude: ['src/**/*.test.ts'],
			groups: [{ name: 'core', paths: ['src/**'], floors: { lines: 80 } }],
		},
	],
};
// The base checkout's files, invented: two units share tests/test_lexer.py and src/index.ts.
const TRACKED = [
	'packages/core/package.json',
	'packages/core/src/parse.ts',
	'packages/core/src/parse.test.ts',
	'packages/core/src/format.test.ts',
	'packages/core/src/index.ts',
	'packages/server/package.json',
	'packages/server/src/serve.ts',
	'packages/server/src/index.ts',
	'endpoints/demo/pyproject.toml',
	'endpoints/demo/src/demo/lexer.py',
	'endpoints/demo/tests/test_lexer.py',
	'endpoints/other/pyproject.toml',
	'endpoints/other/tests/test_lexer.py',
	'packages/examples/todo/backends/typescript/package.json',
	'packages/examples/todo/backends/typescript/src/server.test.ts',
	'docs/guide.md',
];
// The lane's PR (12) and two queued ahead of it, with invented changes.
const ENTRIES = [
	{ pr: 10, position: 1, files: ['packages/core/src/parse.test.ts', 'docs/guide.md'] },
	{ pr: 11, position: 2, files: ['endpoints/demo/src/demo/lexer.py'] },
	{ pr: 12, position: 3, files: ['packages/server/src/serve.ts'] },
];

const verdict = (log, entries = ENTRIES) => {
	const { items, overflow } = failureEvidence(log);
	assert.equal(overflow, false);
	return attribute({ evidence: items, entries, coverage: COVERAGE, tracked: TRACKED });
};

describe('merge-lane-attribution', () => {
	it('names the entry that changed a failing Vitest file', () => {
		const log = `${STAMP}packages/core test:  FAIL  src/parse.test.ts > parse > reads a header\n`;
		const result = verdict(log);
		assert.equal(result.action, 'dequeue', result.reason);
		assert.equal(result.culprit, 10);
		assert.deepEqual(
			result.matched.map((row) => row.pr),
			[10]
		);
		assert.match(result.evidence[0], /FAIL src\/parse\.test\.ts/u);
	});

	it("reads Vitest's summary line, a project label and pnpm's shortened directory", () => {
		assert.equal(
			verdict(' ❯ |core| packages/core/src/parse.test.ts (4 tests | 1 failed)\n').culprit,
			10
		);
		const entries = [
			{ pr: 14, files: ['packages/examples/todo/backends/typescript/src/server.test.ts'] },
		];
		const log = '.../examples/todo/backends/typescript test:  FAIL  src/server.test.ts > x\n';
		assert.equal(verdict(log, entries).culprit, 14);
	});

	it('names the entry that changed a failing pytest file', () => {
		const entries = [
			{ pr: 11, files: ['endpoints/demo/tests/test_lexer.py'] },
			{ pr: 12, files: ['packages/server/src/serve.ts'] },
		];
		const log = `${STAMP}FAILED endpoints/demo/tests/test_lexer.py::test_reads - AssertionError\n`;
		const result = verdict(log, entries);
		assert.equal(result.action, 'dequeue', result.reason);
		assert.equal(result.culprit, 11);
	});

	it('names no one from a path two units share', () => {
		const entries = [
			{ pr: 11, files: ['endpoints/demo/tests/test_lexer.py'] },
			{ pr: 12, files: ['packages/server/src/serve.ts'] },
		];
		const result = verdict(`${STAMP}FAILED tests/test_lexer.py::test_reads\n`, entries);
		assert.equal(result.action, 'none');
		assert.match(result.reason, /no single file/u);
		assert.equal(verdict('src/index.ts:10:5 - error TS2322: x\n', entries).action, 'none');
	});

	it('names the entry that changed a file with a TypeScript error', () => {
		for (const line of [
			'packages/server typecheck: src/serve.ts(14,3): error TS2322: Type string is not number.',
			'packages/server/src/serve.ts:14:3 - error TS2322: Type string is not number.',
		]) {
			const result = verdict(`${STAMP}${line}\n`);
			assert.equal(result.action, 'dequeue', line);
			assert.equal(result.culprit, 12, line);
		}
	});

	it("names the entry that changed a source under a failed coverage floor's group", () => {
		const log = `${STAMP}- packages/core:core lines: 79.10% (529/669) is below its floor of 80%\n`;
		const entries = [
			{ pr: 10, files: ['packages/core/src/parse.ts'] },
			{ pr: 12, files: ['packages/server/src/serve.ts'] },
		];
		assert.equal(verdict(log, entries).culprit, 10);
		const testsOnly = [{ pr: 10, files: ['packages/core/src/parse.test.ts'] }];
		assert.equal(verdict(log, testsOnly).action, 'none');
	});

	it('names no one from a log that names no file', () => {
		const result = verdict(`${STAMP}Error: Process completed with exit code 1.\n`);
		assert.equal(result.action, 'none');
		assert.equal(result.culprit, null);
		assert.match(result.reason, /name no test/u);
	});

	it("names no one when no entry's change explains the failing file", () => {
		const log = `${STAMP}packages/core test:  FAIL  src/format.test.ts > x\n`;
		const result = verdict(log, [{ pr: 12, files: ['packages/server/src/serve.ts'] }]);
		assert.equal(result.action, 'none');
	});

	it("does not match a file in another package by pnpm's prefix", () => {
		const log = `${STAMP}packages/server test:  FAIL  src/parse.test.ts > x\n`;
		assert.equal(verdict(log).action, 'none');
	});

	it("names no one when another entry changed the failing test's unit", () => {
		// The lane's PR changed the module under test; a session PR ahead added a case.
		const entries = [
			{ pr: 10, files: ['packages/core/src/parse.test.ts'] },
			{ pr: 12, files: ['packages/core/src/parse.ts'] },
		];
		const log = 'packages/core test:  FAIL  src/parse.test.ts > x\n';
		const result = verdict(log, entries);
		assert.equal(result.action, 'none');
		assert.match(result.reason, /more than one entry/u);
	});

	it("names no one when the entry's change explains only some of the failures", () => {
		const entries = [
			{ pr: 10, files: ['packages/core/src/parse.test.ts'] },
			{ pr: 12, files: ['packages/server/src/serve.ts'] },
		];
		const log = [
			'packages/core test:  FAIL  src/parse.test.ts > x',
			'packages/core test:  FAIL  src/format.test.ts > y',
		].join('\n');
		const result = verdict(log, entries);
		assert.equal(result.action, 'none');
		assert.match(result.reason, /does not explain every failure/u);
	});

	it('names no one when more than one entry explains the failure', () => {
		const log = [
			'packages/core test:  FAIL  src/parse.test.ts > x',
			'packages/server typecheck: src/serve.ts(1,1): error TS2304: Cannot find name y.',
		].join('\n');
		const result = verdict(log);
		assert.equal(result.action, 'none');
		assert.deepEqual(
			result.matched.map((row) => row.pr),
			[10, 12]
		);
	});

	it('names no one when an entry whose change was not read might explain it', () => {
		const entries = [...ENTRIES, { pr: 9, position: 0, files: [], diff: '', unread: true }];
		const result = verdict('packages/core test:  FAIL  src/parse.test.ts > x\n', entries);
		assert.equal(result.action, 'none');
		assert.match(result.reason, /could not be read/u);
	});

	it('names no one when a job failed in too many ways, or a log was cut or left out', () => {
		const many = Array.from({ length: 41 }, (_, i) => ` FAIL  src/t${i}.test.ts > x`).join('\n');
		assert.equal(failureEvidence(many).overflow, true);
		const dir = mkdtempSync(join(tmpdir(), 'lane-attribution-'));
		try {
			writeFileSync(join(dir, '1.log'), 'packages/core test:  FAIL  src/parse.test.ts > x\n');
			writeFileSync(join(dir, '2.log'), many);
			const jobs = (ids) => ({ runs: [{ id: 5, jobs: ids.map((id) => ({ id, name: 'test' })) }] });
			assert.match(reportEvidence(jobs([1, 2]), dir).incomplete, /too many ways/u);
			assert.match(reportEvidence(jobs([1, 3]), dir).incomplete, /no log/u);
			const cut = { ...jobs([1]), truncatedLogs: [1] };
			assert.match(reportEvidence(cut, dir).incomplete, /cut the logs/u);
			const whole = reportEvidence(jobs([1]), dir);
			assert.equal(whole.incomplete, null);
			assert.equal(whole.evidence.length, 1);
			const result = attribute({
				evidence: whole.evidence,
				entries: ENTRIES,
				tracked: TRACKED,
				incomplete: 'x',
			});
			assert.equal(result.action, 'none');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('names no one from a log longer than it reads', () => {
		const filler = `${'x'.repeat(1023)}\n`.repeat(32 * 1024);
		const log = `packages/core test:  FAIL  src/format.test.ts > x\n${filler}`;
		assert.equal(failureEvidence(log).overflow, true);
	});

	it('names no one when a failed job names nothing it reads, but for the required check', () => {
		const dir = mkdtempSync(join(tmpdir(), 'lane-attribution-'));
		try {
			writeFileSync(join(dir, '1.log'), 'packages/core test:  FAIL  src/parse.test.ts > x\n');
			writeFileSync(join(dir, '2.log'), 'Found 3 errors in biome check.\n');
			const report = (name) => ({
				check: 'ci-ok',
				runs: [
					{
						id: 5,
						jobs: [
							{ id: 1, name: 'test' },
							{ id: 2, name },
						],
					},
				],
			});
			assert.match(reportEvidence(report('lint'), dir).incomplete, /lint failed with no test/u);
			assert.equal(reportEvidence(report('ci-ok'), dir).incomplete, null);
			const withSteps = (steps) => ({
				check: 'ci-ok',
				runs: [
					{
						id: 5,
						jobs: [
							{ id: 1, name: 'test' },
							{ id: 2, name: 'ci-ok', steps },
						],
					},
				],
			});
			assert.equal(
				reportEvidence(withSteps(["Wait for the head commit's workflows"]), dir).incomplete,
				null
			);
			assert.match(
				reportEvidence(withSteps(['Check Found-by lines']), dir).incomplete,
				/ci-ok failed with no test/u
			);
			writeFileSync(
				join(dir, '3.log'),
				'packages/core test:  FAIL  src/parse.test.ts > x\n  🥊  lint\n  🥊  test\n'
			);
			const both = { check: 'ci-ok', runs: [{ id: 5, jobs: [{ id: 3, name: 'TypeScript' }] }] };
			assert.match(reportEvidence(both, dir).incomplete, /also failed lint/u);
			writeFileSync(
				join(dir, '3.log'),
				'packages/core test:  FAIL  src/parse.test.ts > x\n  🥊  test\n'
			);
			assert.equal(reportEvidence(both, dir).incomplete, null);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('names no one when another entry changed a unit the failing one depends on', () => {
		const files = {
			'packages/core/package.json': JSON.stringify({ name: '@x/core' }),
			'packages/server/package.json': JSON.stringify({
				name: '@x/server',
				dependencies: { '@x/core': 'workspace:*' },
			}),
		};
		const entries = [
			{ pr: 10, files: ['packages/server/src/serve.ts'] },
			{ pr: 12, files: ['packages/core/src/parse.ts'] },
		];
		const { items } = failureEvidence('packages/server/src/serve.ts:3:1 - error TS2322: x\n');
		const judge = (read) =>
			attribute({ evidence: items, entries, coverage: COVERAGE, tracked: TRACKED, read });
		const result = judge((path) => files[path] ?? null);
		assert.equal(result.action, 'none');
		assert.match(result.reason, /depend on/u);
		assert.equal(judge(() => null).culprit, 10); // With no dependency, #10 alone explains it.
	});

	it('follows a uv path source to the unit it names', () => {
		const files = {
			'endpoints/demo/pyproject.toml':
				'[tool.uv.sources]\nother = { path = "../other", editable = true }\n',
		};
		const entries = [
			{ pr: 11, files: ['endpoints/demo/tests/test_lexer.py'] },
			{ pr: 12, files: ['endpoints/other/src/other.py'] },
		];
		const { items } = failureEvidence('FAILED endpoints/demo/tests/test_lexer.py::t\n');
		const result = attribute({
			evidence: items,
			entries,
			tracked: TRACKED,
			read: (path) => files[path] ?? null,
		});
		assert.equal(result.action, 'none');
	});

	it('scans hostile whitespace lines in linear time', () => {
		const log = `${' '.repeat(3999)}!\n`.repeat(1000);
		const started = performance.now();
		assert.deepEqual(failureEvidence(log), { items: [], overflow: false, unread: [] });
		assert.ok(performance.now() - started < 3000, 'a 4 MB log of blank lines took over 3 s');
	});

	it('quotes log lines cleaned of colour codes and backticks', () => {
		const { items } = failureEvidence('\u001b[31m FAIL \u001b[39m src/parse.test.ts > `x`\n');
		assert.equal(items[0].line, "FAIL src/parse.test.ts > 'x'");
	});

	it("reads the lane's files and the base checkout's tracked files", () => {
		const dir = mkdtempSync(join(tmpdir(), 'lane-attribution-'));
		try {
			const base = join(dir, 'base');
			mkdirSync(join(base, 'endpoints/demo/tests'), { recursive: true });
			writeFileSync(join(base, 'endpoints/demo/pyproject.toml'), '');
			writeFileSync(join(base, 'endpoints/demo/tests/test_lexer.py'), '');
			execFileSync('git', ['init', '-q', base]);
			execFileSync('git', ['-C', base, 'add', '.']);
			mkdirSync(join(dir, 'logs'));
			const report = {
				repository: 'example/repo',
				pr: 12,
				group: 'a'.repeat(40),
				check: 'ci-ok',
				runs: [{ id: 1, name: 'CI', jobs: [{ id: 77, name: 'test', steps: [] }] }],
			};
			const entries = [
				{ pr: 11, files: ['endpoints/demo/tests/test_lexer.py'] },
				{ pr: 12, files: ['packages/server/src/serve.ts'] },
			];
			writeFileSync(join(dir, 'report.json'), JSON.stringify(report));
			writeFileSync(join(dir, 'entries.json'), JSON.stringify(entries));
			writeFileSync(join(dir, 'logs', '77.log'), `${STAMP}FAILED tests/test_lexer.py::t\n`);
			const args = [
				'--report',
				join(dir, 'report.json'),
				'--logs',
				join(dir, 'logs'),
				'--entries',
				join(dir, 'entries.json'),
			];
			const result = run(parseArguments(args), base);
			assert.equal(result.action, 'dequeue', result.reason);
			assert.equal(result.culprit, 11);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('refuses missing flags', () => {
		assert.throws(() => parseArguments(['--report', 'r.json']), /--logs is required/u);
		const done = spawnSync(process.execPath, [script, '--nope'], { encoding: 'utf8' });
		assert.equal(done.status, 2);
		assert.match(done.stderr, /Unknown argument/u);
	});
});
