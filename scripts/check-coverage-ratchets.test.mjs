/**
 * check-coverage-ratchets.mjs, canonical in scripts/ and mirrored into Botcore's seeded skill: every
 * failure mode is planted in a fixture, seen failing by name, then removed and seen passing.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXTRA_INPUTS } from './affected/scope.mjs';
import { readWorkspace } from './affected/workspace.mjs';
import { ratchetPaths } from './affected.mjs';
import {
	checkCoverageRatchets,
	loosenedRatchets,
	validateConfig,
} from './check-coverage-ratchets.mjs';
import { parseCoverageFiles } from './report-coverage-measures.mjs';
import { reportTestChanges } from './report-test-changes.mjs';

const scripts = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(scripts);
const CONFIG = 'scripts/policy/coverage-ratchets.json';
const roots = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const env = Object.fromEntries(
	Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
);
const git = (root, ...args) =>
	execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
		cwd: root,
		env,
		encoding: 'utf8',
	});

function write(root, files) {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), typeof text === 'string' ? text : JSON.stringify(text));
	}
}

/** A git repository holding `files`, none committed, with every file dated an hour back. */
function fixture(files) {
	// Real path: macOS's tmpdir is a link, and the grader compares the report with the real root.
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'coverage-ratchets-')));
	roots.push(root);
	git(root, 'init', '-q');
	write(root, files);
	const past = new Date(Date.now() - 3_600_000);
	for (const path of Object.keys(files)) utimesSync(join(root, path), past, past);
	return root;
}

/** An Istanbul `coverage-final.json` entry: `statements` hit out of `total`, one function, two branches. */
function entry(root, path, { covered = 1, total = 1, fn = 1, branches = [1, 1] } = {}) {
	const s = {};
	const statementMap = {};
	for (let i = 0; i < total; i++) {
		s[i] = i < covered ? 1 : 0;
		statementMap[i] = { start: { line: i + 1, column: 0 }, end: { line: i + 1, column: 1 } };
	}
	return { path: join(root, path), s, statementMap, f: { 0: fn }, fnMap: {}, b: { 0: branches } };
}

/** A unit `pkg` with `src/a.ts` and `src/lib/b.ts`, one group each, and a report covering both. */
function unitFixture({ groups, floors = { statements: 80 }, report, extra = {} } = {}) {
	const root = fixture({
		'.gitignore': 'pkg/coverage/\n',
		'pkg/src/a.ts': 'export const a = 1;\n',
		'pkg/src/lib/b.ts': 'export const b = 2;\n',
		'pkg/src/a.test.ts': "it('a', () => {});\n",
		[CONFIG]: {
			units: [
				{
					path: 'pkg',
					include: ['src/**/*.ts'],
					exclude: ['src/**/*.test.ts'],
					groups: groups ?? [
						{ name: 'top', paths: ['src/*.ts'], floors },
						{ name: 'lib', paths: ['src/lib/**'], floors },
					],
				},
			],
		},
		...extra,
	});
	const final = report?.(root) ?? {
		a: entry(root, 'pkg/src/a.ts', { covered: 9, total: 10 }),
		b: entry(root, 'pkg/src/lib/b.ts', { covered: 10, total: 10 }),
	};
	write(root, { 'pkg/coverage/coverage-final.json': final });
	return root;
}

const check = (root, options = {}) => checkCoverageRatchets({ root, ...options });

function run(root, ...args) {
	return spawnSync(
		process.execPath,
		[join(scripts, 'check-coverage-ratchets.mjs'), '--root', root, ...args],
		{
			encoding: 'utf8',
		}
	);
}

test('passes a unit whose files each sit in one group above its floors (the no-op control)', () => {
	const root = unitFixture();
	assert.deepEqual(check(root).failures, []);
	assert.deepEqual(check(root, { membershipOnly: true }).failures, []);
	const result = run(root);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /pkg:top, 1 files: statements 90\.00% \(floor 80%\)/);
});

test('fails a source file in no group, and passes once a group holds it', () => {
	const planted = unitFixture({
		groups: [
			{ name: 'top', paths: ['src/*.ts'], floors: { statements: 80 } },
			{ name: 'other', paths: ['src/other/**'], floors: { statements: 80 } },
		],
	});
	for (const membershipOnly of [false, true]) {
		const { failures } = check(planted, { membershipOnly });
		assert.ok(
			failures.includes('pkg/src/lib/b.ts: in no coverage group of pkg; add it to one'),
			failures.join('\n')
		);
		assert.ok(failures.includes('pkg:other: its paths match no source file'), failures.join('\n'));
	}
	const cli = run(planted, '--membership');
	assert.equal(cli.status, 1);
	assert.match(cli.stderr, /pkg\/src\/lib\/b\.ts: in no coverage group/);
	assert.deepEqual(check(unitFixture()).failures, []);
});

test('fails an untracked new file in no group before any coverage run', () => {
	const root = unitFixture();
	write(root, { 'pkg/src/new/c.ts': 'export const c = 3;\n' });
	const { failures } = check(root, { membershipOnly: true });
	assert.deepEqual(failures, ['pkg/src/new/c.ts: in no coverage group of pkg; add it to one']);
});

test('fails a source file in two groups, and passes once it is in one', () => {
	const planted = unitFixture({
		groups: [
			{ name: 'all', paths: ['src/**'], floors: { statements: 80 } },
			{ name: 'lib', paths: ['src/lib/**'], floors: { statements: 80 } },
		],
	});
	const { failures } = check(planted);
	assert.deepEqual(failures, ['pkg/src/lib/b.ts: in 2 groups (all, lib); keep it in one']);
	const fixed = unitFixture({
		groups: [
			{ name: 'all', paths: ['src/*.ts'], floors: { statements: 80 } },
			{ name: 'lib', paths: ['src/lib/**'], floors: { statements: 80 } },
		],
	});
	assert.deepEqual(check(fixed).failures, []);
});

test('fails a floor above the measured coverage, and passes once it is at or below it', () => {
	const planted = unitFixture({ floors: { statements: 95 } });
	const { failures } = check(planted);
	assert.deepEqual(failures, ['pkg:top statements: 90.00% (9/10) is below its floor of 95%']);
	const cli = run(planted);
	assert.equal(cli.status, 1);
	assert.match(cli.stderr, /pkg:top statements: 90\.00% \(9\/10\) is below its floor of 95%/);
	assert.deepEqual(check(unitFixture({ floors: { statements: 90 } })).failures, []);
});

test('grades each metric, and a group by the files it holds rather than the unit as a whole', () => {
	const root = unitFixture({
		floors: { branches: 75, functions: 100, lines: 50 },
		report: (base) => ({
			a: entry(base, 'pkg/src/a.ts', { covered: 10, total: 10, fn: 0, branches: [1, 0] }),
			b: entry(base, 'pkg/src/lib/b.ts', { covered: 10, total: 10 }),
		}),
	});
	assert.deepEqual(check(root).failures, [
		'pkg:top branches: 50.00% (1/2) is below its floor of 75%',
		'pkg:top functions: 0.00% (0/1) is below its floor of 100%',
	]);
});

test('reports a lowered floor, a dropped one and a removed group as loosened; a raise as nothing', () => {
	const config = (floors, groups = ['top']) => ({
		units: [
			{
				path: 'pkg',
				include: ['src/**'],
				groups: groups.map((name) => ({ name, paths: ['src/**'], floors })),
			},
		],
	});
	const base = config({ statements: 80, branches: 75 }, ['top', 'gone']);
	assert.deepEqual(
		loosenedRatchets(base, config({ statements: 79 })).map((item) => item.detail),
		['statements floor 80% → 79%', 'branches floor 75% removed', 'group removed, with its floors']
	);
	assert.deepEqual(
		loosenedRatchets(base, config({ statements: 85, branches: 75 }, ['top', 'gone'])),
		[]
	);
	assert.deepEqual(
		loosenedRatchets(base, { units: [] }).map((item) => item.detail),
		['unit removed, with every floor in it']
	);
	const moved = config({ statements: 80, branches: 75 }, ['top', 'gone']);
	moved.units[0].groups[0].paths = ['src/*.ts'];
	moved.units[0].report = 'other/lcov.info';
	assert.deepEqual(
		loosenedRatchets(base, moved).map((item) => item.detail),
		[
			'report changed: the floors now grade another artifact',
			'paths changed: a file may have moved under a lower floor',
		]
	);
	const narrowed = config({ statements: 80, branches: 75 }, ['top', 'gone']);
	narrowed.units[0].exclude = ['src/hard.ts'];
	assert.deepEqual(
		loosenedRatchets(base, narrowed).map((item) => item.detail),
		['include or exclude changed: the sources under its floors may shrink']
	);
});

test('report-test-changes names a lowered floor on a branch, and nothing once it is restored', () => {
	const root = unitFixture();
	git(root, 'add', '-A');
	git(root, 'commit', '-q', '-m', 'base');
	git(root, 'branch', 'base');
	const original = JSON.parse(execFileSync('git', ['show', `HEAD:${CONFIG}`], { cwd: root, env }));
	const lowered = structuredClone(original);
	lowered.units[0].groups[1].floors.statements = 60;
	write(root, { [CONFIG]: lowered });
	const report = reportTestChanges({ root, base: 'base' });
	const found = report.findings.filter((finding) => finding.kind === 'ratchet-loosened');
	assert.deepEqual(
		found.map((finding) => finding.detail),
		['pkg:lib: statements floor 80% → 60%']
	);
	const raised = structuredClone(original);
	raised.units[0].groups[1].floors.statements = 85;
	write(root, { [CONFIG]: raised });
	const again = reportTestChanges({ root, base: 'base' });
	assert.equal(again.findings.filter((finding) => finding.kind === 'ratchet-loosened').length, 0);
	// The raise is still listed as a config change, for the reviewer.
	assert.ok(
		again.findings.some((finding) => finding.kind === 'config-changed' && finding.file === CONFIG)
	);
});

test('fails a unit with no report, and one older than a file under its unit', () => {
	const root = unitFixture();
	rmSync(join(root, 'pkg/coverage'), { recursive: true });
	const missing = check(root).failures;
	assert.equal(missing.length, 1);
	assert.match(missing[0], /^pkg: no coverage report .*a failure to measure, not a pass\.$/);

	const stale = unitFixture();
	const past = new Date(Date.now() - 7_200_000);
	utimesSync(join(stale, 'pkg/coverage/coverage-final.json'), past, past);
	assert.deepEqual(check(stale).failures, [
		"pkg/coverage/coverage-final.json is older than pkg/src/a.test.ts, so it does not measure this tree. Re-run the unit's tests with coverage.",
	]);
});

test('reconciles the report with the sources both ways', () => {
	const root = unitFixture({
		report: (base) => ({
			a: entry(base, 'pkg/src/a.ts'),
			t: entry(base, 'pkg/src/a.test.ts'),
			o: entry(base, 'elsewhere/x.ts'),
		}),
	});
	assert.deepEqual(check(root).failures.sort(), [
		`pkg/coverage/coverage-final.json: measures ${join(root, 'elsewhere/x.ts')}, outside pkg`,
		'pkg/src/a.test.ts: measured by pkg/coverage/coverage-final.json but not a source of the unit; add it to include or have the runner leave it out',
		"pkg/src/lib/b.ts: a source the report does not measure; the runner's coverage include or exclude leaves it out",
	]);
});

test('reads LCOV with relative paths, and refuses a floor on a metric the format does not record', () => {
	const lcov =
		'SF:src/a.ts\nDA:1,1\nDA:2,0\nend_of_record\nSF:src/lib/b.ts\nDA:1,1\nend_of_record\n';
	const root = unitFixture({
		floors: { lines: 50, statements: 10 },
		extra: { 'pkg/coverage/lcov.info': lcov },
		report: () => undefined,
	});
	rmSync(join(root, 'pkg/coverage/coverage-final.json'));
	const failures = check(root).failures;
	assert.deepEqual(failures, [
		'pkg:top: a statements floor, but lcov records no statements; a floor that cannot fail is no floor',
		'pkg:lib: a statements floor, but lcov records no statements; a floor that cannot fail is no floor',
	]);
	const lines = unitFixture({
		floors: { lines: 60 },
		extra: { 'pkg/coverage/lcov.info': lcov },
		report: () => undefined,
	});
	rmSync(join(lines, 'pkg/coverage/coverage-final.json'));
	assert.deepEqual(check(lines).failures, [
		'pkg:top lines: 50.00% (1/2) is below its floor of 60%',
	]);
});

test('parses coverage-summary and coverage.py reports file by file', () => {
	const root = fixture({
		'summary.json': {
			total: {
				lines: { total: 4, covered: 3 },
				statements: { total: 4, covered: 3 },
				branches: { total: 0, covered: 0 },
				functions: { total: 1, covered: 1 },
			},
			'/abs/a.ts': {
				lines: { total: 4, covered: 3 },
				statements: { total: 4, covered: 3 },
				branches: { total: 0, covered: 0 },
				functions: { total: 1, covered: 1 },
			},
		},
		'coverage.json': {
			totals: { num_statements: 5, covered_lines: 4 },
			files: { 'pkg/m.py': { summary: { num_statements: 5, covered_lines: 4 } } },
		},
	});
	const summary = parseCoverageFiles(join(root, 'summary.json'));
	assert.deepEqual(
		summary.files.map((file) => [file.path, file.lines]),
		[['/abs/a.ts', { covered: 3, total: 4 }]]
	);
	const py = parseCoverageFiles(join(root, 'coverage.json'));
	assert.deepEqual(py.recorded, ['statements', 'lines']);
	assert.deepEqual(py.files[0].statements, { covered: 4, total: 5 });
});

test('refuses a config whose mistakes would pass silently', () => {
	const group = { name: 'g', paths: ['src/**'], floors: { statements: 80 } };
	const unit = { path: 'pkg', include: ['src/**'], groups: [group] };
	assert.deepEqual(validateConfig({ units: [unit] }), []);
	assert.deepEqual(
		validateConfig({ units: [{ ...unit, groups: [{ ...group, floors: { line: 80 } }] }] }),
		['pkg:g: unknown floor "line" (expected statements, branches, functions, lines)']
	);
	assert.deepEqual(validateConfig({ units: [{ ...unit, exlude: [] }] }), [
		'pkg: unknown key "exlude"',
	]);
	assert.deepEqual(validateConfig({ units: [unit, { ...unit, path: 'pkg/sub' }] }), [
		'pkg/sub: overlaps unit pkg; a file belongs to one unit',
	]);
	assert.deepEqual(validateConfig({ units: [{ ...unit, include: ['./src/**'] }] }), [
		'pkg: include[0] must be normalized (no ./, .., // or trailing /) ("./src/**")',
	]);
	assert.deepEqual(
		validateConfig({ units: [{ ...unit, groups: [{ ...group, floors: { lines: 101 } }] }] }),
		['pkg:g lines: a floor is a number above 0 and at most 100']
	);
	assert.deepEqual(
		validateConfig({ units: [{ ...unit, groups: [{ ...group, floors: { lines: 0 } }] }] }),
		['pkg:g lines: a floor is a number above 0 and at most 100']
	);
	assert.deepEqual(validateConfig({ units: [] }), [
		'the config must define at least one unit: {"units": [{"path", "include", "groups"}]}',
	]);
	const cli = run(fixture({ [CONFIG]: { units: [] } }));
	assert.equal(cli.status, 1);
	assert.match(cli.stderr, /is invalid/);
});

test('limits grading to the units at or under the given paths', () => {
	const root = unitFixture({ floors: { statements: 95 } });
	assert.equal(check(root, { paths: ['scripts'] }).units, 0);
	assert.equal(check(root, { paths: [join(root, 'pkg')] }).failures.length, 1);
	assert.throws(() => check(root, { paths: ['pkgg'] }), /pkgg: no such directory/);
	assert.throws(() => check(root, { paths: ['..'] }), /no such directory/);
	assert.equal(check(root, { paths: ['pkg'] }).failures.length, 1);
	assert.equal(check(root, { paths: ['pkg/src'] }).failures.length, 1);
	const cli = run(root, 'scripts');
	assert.equal(cli.status, 0);
	assert.match(cli.stdout, /no configured unit at or under scripts/);
	assert.equal(run(root, 'pkgg').status, 1);
});

test('a unit can be the repository root', () => {
	const root = fixture({
		'.gitignore': 'coverage/\n',
		'src/a.ts': 'export const a = 1;\n',
		[CONFIG]: {
			units: [
				{
					path: '.',
					include: ['src/**'],
					groups: [{ name: 'all', paths: ['src/**'], floors: { statements: 50 } }],
				},
			],
		},
	});
	write(root, {
		'coverage/coverage-final.json': { a: entry(root, 'src/a.ts', { covered: 1, total: 2 }) },
	});
	assert.deepEqual(check(root).failures, []);
});

test('the affected gate grades the packages its test step ran, or every unit for the whole workspace', () => {
	const packages = [
		{ name: 'a', dir: 'packages/a' },
		{ name: 'b', dir: 'packages/b' },
		{ name: 'lane', dir: 'endpoints/lane' },
	];
	const lanes = [{ name: 'l', packages: ['lane'] }];
	assert.deepEqual(ratchetPaths({ mode: 'all', affected: ['a'], lanes }, packages), []);
	assert.deepEqual(ratchetPaths({ mode: 'affected', affected: ['b', 'lane'], lanes }, packages), [
		'packages/b',
	]);
	assert.equal(ratchetPaths({ mode: 'affected', affected: ['lane'], lanes }, packages), null);
	assert.equal(ratchetPaths({ mode: 'affected', affected: [], lanes }, packages), null);
});

test("the repository's own config is valid and every ratcheted source file is in one group", () => {
	const result = run(repoRoot, '--membership');
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /every source file of \d+ units is in exactly one group/);
});

test('compares a decimal floor exactly: 264/375 is 70.4% and passes a 70.4% floor', () => {
	const report = (covered, total) => (base) => ({
		a: entry(base, 'pkg/src/a.ts', { covered, total }),
		b: entry(base, 'pkg/src/lib/b.ts', { covered: 1, total: 1 }),
	});
	assert.deepEqual(
		check(unitFixture({ floors: { statements: 70.4 }, report: report(264, 375) })).failures,
		[]
	);
	assert.deepEqual(
		check(unitFixture({ floors: { statements: 70.4 }, report: report(263, 375) })).failures,
		['pkg:top statements: 70.13% (263/375) is below its floor of 70.4%']
	);
});

test('fails a file whose record carries no counters for a floored metric, rather than reading it as covered', () => {
	const root = unitFixture({
		floors: { functions: 100 },
		report: (base) => {
			const a = entry(base, 'pkg/src/a.ts');
			delete a.f;
			return { a, b: entry(base, 'pkg/src/lib/b.ts') };
		},
	});
	assert.deepEqual(check(root).failures, [
		'pkg:top functions: pkg/coverage/coverage-final.json has no functions counters for 1 of its files (pkg/src/a.ts); a file with no evidence is not covered',
	]);
	const summary = unitFixture({
		floors: { lines: 100 },
		report: () => undefined,
		extra: {},
	});
	rmSync(join(summary, 'pkg/coverage/coverage-final.json'));
	const row = (lines) => ({
		statements: { total: 1, covered: 1 },
		branches: { total: 0, covered: 0 },
		functions: { total: 0, covered: 0 },
		...(lines ? { lines } : {}),
	});
	write(summary, {
		'pkg/coverage/coverage-summary.json': {
			total: { ...row({ total: 1, covered: 0 }) },
			[join(summary, 'pkg/src/a.ts')]: row(undefined),
			[join(summary, 'pkg/src/lib/b.ts')]: row({ total: 1, covered: 1 }),
		},
	});
	assert.deepEqual(check(summary).failures, [
		'pkg:top lines: pkg/coverage/coverage-summary.json has no lines counters for 1 of its files (pkg/src/a.ts); a file with no evidence is not covered',
	]);
});

test('fails a file the report lists twice instead of keeping the record that happens to come last', () => {
	const lcov =
		'SF:src/a.ts\nDA:1,0\nDA:2,0\nend_of_record\nSF:src/a.ts\nDA:1,1\nend_of_record\nSF:src/lib/b.ts\nDA:1,1\nend_of_record\n';
	const root = unitFixture({ floors: { lines: 100 }, report: () => undefined });
	rmSync(join(root, 'pkg/coverage/coverage-final.json'));
	write(root, { 'pkg/coverage/lcov.info': lcov });
	assert.deepEqual(check(root).failures, [
		'pkg/coverage/lcov.info: lists pkg/src/a.ts more than once; merge its records (lcov -a) before grading',
		// The first record is the one graded; the second, which hits line 1, cannot hide line 2.
		'pkg:top lines: 0.00% (0/2) is below its floor of 100%',
	]);
});

test('dates a report written beside the sources by the sources, not by its own directory', () => {
	const root = unitFixture({ report: () => undefined });
	rmSync(join(root, 'pkg/coverage'), { recursive: true });
	write(root, {
		'.gitignore': 'pkg/coverage/\npkg/coverage-final.json\n',
		'pkg/coverage-final.json': {
			a: entry(root, 'pkg/src/a.ts', { covered: 9, total: 10 }),
			b: entry(root, 'pkg/src/lib/b.ts'),
		},
	});
	assert.deepEqual(check(root).failures, []);
	const past = new Date(Date.now() - 7_200_000);
	utimesSync(join(root, 'pkg/coverage-final.json'), past, past);
	assert.match(
		check(root).failures.join('\n'),
		/pkg\/coverage-final\.json is older than pkg\/src\//
	);
});

test('grades through a root reached by a symbolic link, whose report holds real paths', () => {
	const root = unitFixture();
	const link = `${root}-link`;
	symlinkSync(root, link, 'junction');
	roots.push(link);
	assert.deepEqual(check(link).failures, []);
});

test('a change to a floor or the grader tests the ratcheted packages, so it is graded (EXTRA_INPUTS)', () => {
	const config = JSON.parse(readFileSync(join(repoRoot, CONFIG), 'utf8'));
	const byDir = new Map(readWorkspace(repoRoot).map((pkg) => [pkg.dir, pkg.name]));
	const units = config.units.map((unit) => byDir.get(unit.path)).sort();
	assert.ok(units.every(Boolean), `every unit is a workspace package: ${units}`);
	for (const prefix of [
		CONFIG,
		'scripts/check-coverage-ratchets.mjs',
		'scripts/report-coverage-measures.mjs',
		'scripts/discovery-parsers.mjs',
	]) {
		const entry = EXTRA_INPUTS.find((input) => input.prefix === prefix);
		assert.ok(entry, `${prefix} is an EXTRA_INPUTS prefix`);
		assert.deepEqual([...entry.packages].sort(), units, `${prefix} selects exactly the units`);
	}
});

test('the coverage runs grade the ratchets: pnpm check, the affected runner and test:coverage', () => {
	// Shapes, pinned because deleting any of them leaves every unit ungraded with each suite green.
	const lefthook = readFileSync(join(repoRoot, 'lefthook.yml'), 'utf8');
	const gate = lefthook.slice(lefthook.indexOf('\ncheck:'));
	assert.match(gate, /run: node scripts\/affected\.mjs run test --no-bail -- --coverage\n/);
	const affected = readFileSync(join(scripts, 'affected.mjs'), 'utf8');
	assert.match(
		affected,
		/if \(script === 'test' && options\.passthrough\.includes\('--coverage'\)\) runRatchets\(scope\);/
	);
	assert.match(affected, /'scripts\/check-coverage-ratchets\.mjs'\), \.\.\.paths\]/);
	const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
	assert.match(manifest.scripts['test:coverage'], /&& node scripts\/check-coverage-ratchets\.mjs$/);
});

test('reads coverage.py-shaped LCOV, which leaves out the counters of a metric a file has none of', () => {
	// coverage.py's lcov report: no LF/LH for an empty __init__.py, no FN for a module without
	// functions, no BRF/BRH for one without branches.
	const lcov = [
		'SF:src/__init__.py',
		'end_of_record',
		'SF:src/consts.py',
		'DA:1,1',
		'LF:1',
		'LH:1',
		'end_of_record',
		'SF:src/lib/logic.py',
		'DA:1,1',
		'DA:2,1',
		'DA:3,0',
		'LF:3',
		'LH:2',
		'FN:1,run',
		'FNDA:1,run',
		'FNF:1',
		'FNH:1',
		'BRDA:2,0,0,1',
		'BRDA:2,0,1,0',
		'BRF:2',
		'BRH:1',
		'end_of_record',
		'',
	].join('\n');
	const floors = { lines: 50, branches: 50, functions: 50 };
	const root = fixture({
		'.gitignore': 'py/coverage/\n',
		'py/src/__init__.py': '',
		'py/src/consts.py': 'A = 1\n',
		'py/src/lib/logic.py': 'def run(flag):\n    return 1 if flag else 0\n',
		[CONFIG]: {
			units: [
				{
					path: 'py',
					include: ['src/**/*.py'],
					groups: [
						{ name: 'top', paths: ['src/*.py'], floors: { lines: 50 } },
						{ name: 'lib', paths: ['src/lib/**'], floors },
					],
				},
			],
		},
	});
	write(root, { 'py/coverage/lcov.info': lcov });
	assert.deepEqual(check(root).failures, []);
});

test('dates a report kept beside sources in their own directory by those sources', () => {
	const root = unitFixture({ report: () => undefined });
	rmSync(join(root, 'pkg/coverage'), { recursive: true });
	const config = JSON.parse(readFileSync(join(root, CONFIG), 'utf8'));
	config.units[0].report = 'src/coverage-final.json';
	write(root, {
		[CONFIG]: config,
		'.gitignore': 'pkg/src/coverage-final.json\n',
		'pkg/src/coverage-final.json': {
			a: entry(root, 'pkg/src/a.ts', { covered: 9, total: 10 }),
			b: entry(root, 'pkg/src/lib/b.ts'),
		},
	});
	assert.deepEqual(check(root).failures, []);
	const past = new Date(Date.now() - 7_200_000);
	utimesSync(join(root, 'pkg/src/coverage-final.json'), past, past);
	assert.match(
		check(root).failures.join('\n'),
		/pkg\/src\/coverage-final\.json is older than pkg\/src\//
	);
});

test('grades a path given through a link to the root', () => {
	const root = unitFixture({ floors: { statements: 95 } });
	const link = `${root}-via`;
	symlinkSync(root, link, 'junction');
	roots.push(link);
	assert.equal(check(link, { paths: [join(link, 'pkg')] }).failures.length, 1);
});
