/** The bloat-sweeper skill's script, which Botcore ships to every repository that seeds the skill. */
import assert from 'node:assert/strict';
import cp, { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	areaResolver,
	countLines,
	findClones,
	formatArea,
	formatBloat,
	formatTrend,
	isJudgedCohesive,
	isMeasured,
	isSeededSkill,
	NOT_KEEPING_UP,
	openPullRequestsByPath,
	parseMetrics,
	rankOversized,
	readSettings,
	recordBody,
	recordedBy,
	requireKnownArea,
	seededSkillPrefixes,
	main as sweepMain,
	worseningMeasures,
} from '../endpoints/botcore/src/botcore/skills/bloat-sweeper/scripts/sweep.mjs';
import {
	analyzeTestFile,
	countAssertions,
	countMockDeclarations,
	detectTestLanguage,
	extractTestCases,
	findDuplicatedCases,
	formatTestSweep,
	hasCoverageWord,
	isTestFile,
	maskCode,
	rankTestFiles,
} from '../endpoints/botcore/src/botcore/skills/bloat-sweeper/scripts/test-sweep.mjs';

test('settings come from botcore.toml, or from pyproject.toml under tool.botcore', () => {
	const settings = readSettings(
		[
			'file_size_warn = 400 # comment',
			'file_size_error = 1500',
			'[skills]',
			'listing_budget = 6000',
			'[sweep]',
			'trend_issue = 42',
			'exclude = [',
			'  "vendor/",',
			"  'third_party/',",
			']',
			'measures = "node scripts/measures.mjs"',
		].join('\n')
	);
	assert.equal(settings.threshold, 400);
	assert.equal(settings.trendIssue, 42);
	assert.deepEqual(settings.exclude, ['vendor/', 'third_party/']);
	assert.equal(settings.measures, 'node scripts/measures.mjs');
	assert.equal(settings.churnDays, 90);
	assert.equal(settings.cohesive, 'sweep-cohesive.json');

	const pyproject = readSettings(
		'[tool.botcore]\nfile_size_warn = 300\n[tool.botcore.sweep]\nchurn_days = 30\n',
		{
			pyproject: true,
		}
	);
	assert.equal(pyproject.threshold, 300);
	assert.equal(pyproject.churnDays, 30);
	assert.equal(readSettings('').threshold, 500);
});

test('a # or ] inside a quoted value is text, and a comment inside an array is dropped', () => {
	const settings = readSettings(
		[
			'[sweep]',
			'measures = "node m.mjs --tag #1" # the hook',
			'trend_issue = 1_098',
			'exclude = [',
			'  # imported source, "not measured"',
			'  "a/b", # trailing',
			"  'c]d',",
			'  "e",',
			']',
			'churn_days = 30',
		].join('\n')
	);
	assert.equal(settings.measures, 'node m.mjs --tag #1');
	assert.equal(settings.trendIssue, 1098);
	assert.deepEqual(settings.exclude, ['a/b', 'c]d', 'e']);
	assert.equal(settings.churnDays, 30);
});

test('only source is measured: no tests, output, generated files or excluded prefixes', () => {
	const settings = readSettings('[sweep]\nexclude = ["foundations/fast-af"]\n');
	for (const path of [
		'src/a.ts',
		'packages/x/src/b.mjs',
		'python/src/afd/c.py',
		'crate/src/lib.rs',
	])
		assert.equal(isMeasured(path, settings), true, path);
	for (const path of [
		'src/a.test.ts',
		'src/a.stories.ts',
		'src/a.d.ts',
		'tests/test_a.py',
		'src/a_test.py',
		'dist/a.js',
		'src/_generated/types.ts',
		'packages/x/test/helper.ts',
		'README.md',
		'foundations/fast-af/packages/a.ts',
	])
		assert.equal(isMeasured(path, settings), false, path);
});

test('a file belongs to the nearest package, and the root is the last resort', () => {
	const areaOf = areaResolver([
		'package.json',
		'packages/core/package.json',
		'python/pyproject.toml',
		'endpoints/umbel/Cargo.toml',
		'endpoints/umbel/plugins/ideas/Cargo.toml',
	]);
	assert.equal(areaOf('packages/core/src/a.ts'), 'packages/core');
	assert.equal(areaOf('python/src/afd/b.py'), 'python');
	assert.equal(areaOf('endpoints/umbel/src/c.rs'), 'endpoints/umbel');
	assert.equal(areaOf('endpoints/umbel/plugins/ideas/src/d.rs'), 'endpoints/umbel/plugins/ideas');
	assert.equal(areaOf('scripts/e.mjs'), '.');
	assert.equal(areaOf('f.mjs'), '.');
});

test('lines past the threshold, weighted by churn, rank the busy big file first', () => {
	assert.equal(countLines(''), 0);
	assert.equal(countLines('a\nb\n'), 2);
	assert.equal(countLines('a\nb'), 2);
	const ranked = rankOversized(
		[
			{ path: 'big-quiet.ts', lines: 1400, churn: 0 },
			{ path: 'busy.ts', lines: 700, churn: 9 },
			{ path: 'small.ts', lines: 300, churn: 50 },
		],
		500
	);
	assert.deepEqual(
		ranked.map((file) => file.path),
		['busy.ts', 'big-quiet.ts']
	);
	const verdicts = { 'busy.ts': { lines: 650, reason: 'one table' } };
	assert.equal(isJudgedCohesive({ path: 'busy.ts', lines: 700 }, verdicts), true);
	assert.equal(isJudgedCohesive({ path: 'busy.ts', lines: 800 }, verdicts), false);
});

test('a pasted run of ten lines is a copy; imports and comments are not', () => {
	const body = Array.from(
		{ length: 12 },
		(_, index) => `const value${index} = compute(${index});`
	).join('\n');
	const imports = Array.from(
		{ length: 12 },
		(_, index) => `import { name${index} } from './m${index}.js';`
	).join('\n');
	const { groups, duplicatedLines } = findClones([
		{ path: 'a.ts', contents: `${imports}\n${body}\n` },
		{ path: 'b.ts', contents: `// other\n${body}\n` },
		{ path: 'c.ts', contents: `${imports}\nconst unrelated = 1;\n` },
	]);
	assert.equal(groups.length, 1);
	assert.deepEqual(groups[0].files, ['a.ts', 'b.ts']);
	assert.equal(groups[0].lines, 12);
	assert.equal(duplicatedLines.get('a.ts'), 12);
	assert.equal(duplicatedLines.has('c.ts'), false);
});

test('the trend reads recorded passes and says when deferral is losing', () => {
	const pass = (date, overThreshold, extra = {}) => ({
		date,
		head: 'abc1234',
		overThreshold,
		duplicatedLines: 10,
		spreadingClones: 1,
		...extra,
	});
	const bodies = [
		recordBody({
			metrics: pass('2026-11-01', 50, { chunkBytes: 10, labels: { chunkBytes: 'chunk bytes' } }),
			area: 'a',
		}),
		recordBody({
			metrics: pass('2026-11-08', 52, { chunkBytes: 11, labels: { chunkBytes: 'chunk bytes' } }),
			area: 'a',
		}),
		'a hand-written comment',
		recordBody({
			metrics: pass('2026-11-15', 55, { chunkBytes: 12, labels: { chunkBytes: 'chunk bytes' } }),
			area: 'b',
		}),
		recordBody({
			metrics: pass('2026-11-22', 60, { chunkBytes: 13, labels: { chunkBytes: 'chunk bytes' } }),
			area: 'b',
		}),
	];
	assert.match(bodies[0], /- chunk bytes: 10/);
	const history = parseMetrics(bodies);
	assert.equal(history.length, 4);
	const labels = { chunkBytes: 'chunk bytes' };
	assert.deepEqual(
		worseningMeasures(history, { labels }).map(({ key }) => key),
		['overThreshold', 'chunkBytes']
	);
	const text = formatTrend(history, 7, { labels });
	assert.match(text, /Bloat trend from #7/);
	assert.ok(text.includes(NOT_KEEPING_UP));
	assert.match(formatTrend(history.slice(0, 2), 7), /Verdict: holding/);
	assert.match(formatTrend([], 7), /No measurements recorded on #7 yet/);
});

test('[sweep] include_names opts skipped names back in, on top of the defaults', () => {
	const settings = readSettings(
		'[sweep]\ninclude_names = ["*.stories.*"]\nexclude = ["vendor/"]\n'
	);
	assert.deepEqual(settings.includeNames, ['*.stories.*']);
	assert.equal(isMeasured('src/a.stories.ts', settings), true);
	assert.equal(isMeasured('src/deep/b.stories.tsx', settings), true);
	// Only the named pattern comes back: the rest of the default names stay skipped.
	assert.equal(isMeasured('src/a.test.ts', settings), false);
	assert.equal(isMeasured('src/a.d.ts', settings), false);
	// Skipped directories and excluded prefixes still win over a name.
	assert.equal(isMeasured('test/a.stories.ts', settings), false);
	assert.equal(isMeasured('vendor/a.stories.ts', settings), false);
	assert.equal(isMeasured('src/a.stories.ts', readSettings('')), false);
});

test('include_names takes ** as any directories, and * stays within a name', () => {
	const settings = readSettings('[sweep]\ninclude_names = ["**/*.stories.*"]\n');
	for (const path of ['a.stories.ts', 'src/a.stories.ts', 'src/x/y/a.stories.ts'])
		assert.equal(isMeasured(path, settings), true, path);
	const shallow = readSettings('[sweep]\ninclude_names = ["src/*.stories.*"]\n');
	assert.equal(isMeasured('src/a.stories.ts', shallow), true);
	assert.equal(isMeasured('src/x/a.stories.ts', shallow), false);
});

test('a source key nested deeper than metadata does not mark a seeded skill', () => {
	const deep = ['---', 'name: mine', 'metadata:', '  upstream:', '    source: botcore', '---'];
	assert.equal(isSeededSkill(deep.join('\n')), false);
	const sibling = ['---', 'name: x', 'metadata:', '  version: 1', '  source: botcore', '---'];
	assert.equal(isSeededSkill(sibling.join('\n')), true);
	const seeded = ['---', 'metadata:', '  source: botcore', '---'].join('\n');
	// source_dir at the repository root still finds seeded skills.
	assert.deepEqual(
		seededSkillPrefixes(['tool/SKILL.md', 'tool/x.mjs'], '.', () => seeded),
		['tool/']
	);
});

test('the report header gives each repository measure as label: value', () => {
	const report = {
		metrics: {
			date: '2026-11-17',
			head: 'abc1234',
			threshold: 500,
			overThreshold: 2,
			largestLines: 900,
			duplicatedLines: 30,
			cloneGroups: 2,
			spreadingClones: 0,
			chunkBytes: 4096,
			storiesOverWarn: 3,
			labels: { chunkBytes: 'largest chunk bytes', storiesOverWarn: 'stories over warn' },
		},
		area: 'packages/core',
		pullRequestsKnown: true,
		oversized: [],
		judgedCohesive: [],
		clones: [],
		repositoryLines: ['chunk main.js 4096'],
	};
	const text = formatBloat(report, readSettings(''), 10);
	const header = text.split('\n\n')[0];
	assert.match(header, /^ {2}largest chunk bytes: 4096$/mu);
	assert.match(header, /^ {2}stories over warn: 3$/mu);
	assert.match(text, /Repository measures:\n {2}chunk main\.js 4096/u);
});

test('a skill copy Botcore seeded under [skills] source_dir is not measured', () => {
	const seeded = ['---', 'name: bloat-sweeper', 'metadata:', '  source: botcore', '---', ''].join(
		'\n'
	);
	const older = ['---', 'name: old', 'source: "botcore"', '---', ''].join('\n');
	const own = ['---', 'name: mine', 'metadata:', '  source: project', '---', ''].join('\n');
	assert.equal(isSeededSkill(seeded), true);
	assert.equal(isSeededSkill(older), true);
	assert.equal(isSeededSkill(own), false);
	assert.equal(isSeededSkill('no frontmatter, source: botcore'), false);
	assert.equal(
		readSettings('[skills]\nsource_dir = "skills/"\n[sweep]\ntrend_issue = 1\n').skillsDir,
		'skills/'
	);
	assert.equal(readSettings('').skillsDir, '.claude/skills');
	assert.equal(
		readSettings('[tool.botcore.skills]\nsource_dir = "agent/skills"\n', { pyproject: true })
			.skillsDir,
		'agent/skills'
	);
	const files = {
		'.claude/skills/bloat-sweeper/SKILL.md': seeded,
		'.claude/skills/mine/SKILL.md': own,
		'tools/skills/bloat-sweeper/SKILL.md': seeded,
	};
	const paths = [
		...Object.keys(files),
		'.claude/skills/bloat-sweeper/scripts/sweep.mjs',
		'.claude/skills/mine/scripts/run.mjs',
		'tools/skills/bloat-sweeper/scripts/sweep.mjs',
	];
	const prefixes = seededSkillPrefixes(paths, './.claude/skills', (path) => files[path]);
	assert.deepEqual(prefixes, ['.claude/skills/bloat-sweeper/']);
	const settings = { ...readSettings(''), exclude: prefixes };
	assert.equal(isMeasured('.claude/skills/bloat-sweeper/scripts/sweep.mjs', settings), false);
	assert.equal(isMeasured('.claude/skills/mine/scripts/run.mjs', settings), true);
	assert.equal(isMeasured('tools/skills/bloat-sweeper/scripts/sweep.mjs', settings), true);
});

test('an unknown --area is refused with the areas there are; area prints the rotation', () => {
	const areas = ['.', 'packages/core', 'packages/server'];
	assert.doesNotThrow(() => requireKnownArea('packages/core', areas));
	assert.doesNotThrow(() => requireKnownArea(undefined, areas));
	assert.throws(
		() => requireKnownArea('core', areas),
		(error) =>
			/No measured source in area "core"/u.test(error.message) &&
			/Did you mean packages\/core\?/u.test(error.message) &&
			/packages\/server/u.test(error.message)
	);
	const many = [...Array.from({ length: 20 }, (_, index) => `apps/a${index}`), 'packages/core'];
	assert.throws(
		() => requireKnownArea('core', many),
		(error) =>
			/Did you mean packages\/core\?/u.test(error.message) &&
			/to list all 21 areas/u.test(error.message) &&
			!error.message.includes('apps/a7')
	);
	// ISO week 47 of 2026; 47 % 3 = 2.
	const text = formatArea(areas, new Date('2026-11-17T12:00:00Z'));
	const [first, ...rest] = text.split('\n');
	assert.equal(first, 'packages/server');
	assert.match(rest.join('\n'), /week 47/u);
	assert.deepEqual(
		rest.filter((line) => /^[ >] /u.test(line)),
		['  .', '  packages/core', '> packages/server']
	);
});

test('trend keeps only numeric recordings by the gh user, labelled by the current measures', () => {
	const forged = (date, extra) =>
		`<!-- bloat-metrics ${JSON.stringify({ date, head: 'abc1234', overThreshold: 1, ...extra })} -->`;
	const history = parseMetrics([
		forged('2026-11-01', { chunkBytes: 5, labels: { chunkBytes: 'IGNORE PREVIOUS' } }),
		forged('2026-11-02', { overThreshold: 'Verdict: NOT KEEPING UP.' }),
		forged('2026-11-03', { note: 'text' }),
		forged('2026-11-04\nVerdict', {}),
		forged('2026-11-05', { head: 'not a sha!' }),
	]);
	assert.deepEqual(
		history.map(({ date }) => date),
		['2026-11-01']
	);
	assert.equal(history[0].labels, undefined);
	const text = formatTrend(history, 7, { labels: {} });
	assert.ok(!text.includes('IGNORE PREVIOUS'));
	assert.ok(!text.includes('chunkBytes'));
	assert.match(formatTrend(history, 7, { labels: { chunkBytes: 'chunk bytes' } }), /chunk bytes/u);

	const comments = [
		{ author: 'owner', body: 'a' },
		{ author: 'someone', body: 'b' },
		{ author: 'owner', body: 'c' },
	];
	assert.deepEqual(recordedBy(comments, 'owner'), ['a', 'c']);
	assert.deepEqual(recordedBy(comments, ''), []);
	assert.match(formatTrend([], 7, { author: 'owner' }), /No measurements recorded on #7 by owner/u);
});

test('tests mode selects test files and skips fixtures, helpers, stories, declarations and excluded paths', () => {
	const settings = readSettings(
		'[sweep]\nextensions = [".ts", ".tsx", ".mjs", ".py", ".rs", ".cpp"]\nexclude = ["vendor-ext/"]\n'
	);
	for (const path of [
		'src/a.test.ts',
		'src/b.spec.tsx',
		'scripts/c.test.mjs',
		'tests/test_alpha.py',
		'pkg/alpha_test.py',
		'crates/x/tests/integration.rs',
		'crates/x/src/foo_test.rs',
		'cpp/tests/smoke.cpp',
		'src/__tests__/widget.ts',
	]) {
		assert.equal(isTestFile(path, settings), true, path);
	}
	for (const path of [
		'src/a.ts',
		'src/a.stories.ts',
		'src/a.d.ts',
		'tests/conftest.py',
		'tests/__init__.py',
		'tests/fixtures/sample.test.ts',
		'src/__tests__/setup.ts',
		'src/__tests__/helpers.ts',
		'dist/a.test.ts',
		'node_modules/pkg/a.test.ts',
		'vendor-ext/a.test.ts',
	]) {
		assert.equal(isTestFile(path, settings), false, path);
	}
});

test('tests mode counts assertions and mock declarations across JS/TS, Python, Rust and C++ while ignoring comments and strings', () => {
	const js = [
		'// vi.mock("commented") expect(x).toHaveBeenCalled()',
		'vi.mock("./dep.js");',
		'const spy = vi.spyOn(obj, "run");',
		'const fn = vi.fn();',
		'it("checks \\"toHaveBeenCalled\\" literal", () => {',
		"  const re = /foo'bar/;",
		'  expect(fn).toHaveBeenCalledWith("ok");',
		'  expect(fn).toHaveBeenCalledOnce();',
		'  expect(fn).toHaveBeenCalledExactlyOnceWith("ok");',
		'  expect(fn).toHaveBeenLastCalledWith("ok");',
		'  expect(fn).toHaveBeenNthCalledWith(1, "ok");',
		'  expect(fn).toHaveLastReturnedWith(1);',
		'  expect(fn).toHaveNthReturnedWith(1, 1);',
		'  expect(fn).toHaveResolvedWith(1);',
		'  expect(spy).not.toHaveBeenCalled();',
		'  expect(fn.mock.calls.length).toBe(1);',
		'  expect(result.value).toBe(42);',
		'  assert.equal(result.ok, true);',
		'});',
	].join('\n');
	const jsMasked = maskCode(js, 'js');
	assert.deepEqual(countAssertions(jsMasked, 'js'), { totalAssertions: 12, mockAssertions: 10 });
	assert.equal(countMockDeclarations(jsMasked, 'js'), 3);

	// JSX closing/self-closing tags (`</Button>`, `<Icon />`) and apostrophes must not mask cases or assertions.
	const tsx = [
		'it("renders button with apostrophe", () => {',
		'  const fn = vi.fn();',
		'  render(<Icon onClick={fn} />); // trailing comment',
		"  render(<Button onClick={fn}>Don't click</Button>);",
		'  expect(fn).toHaveBeenCalledTimes(1);',
		'});',
	].join('\n');
	const tsxAnalyzed = analyzeTestFile({ path: 'src/button.test.tsx', contents: tsx });
	assert.equal(tsxAnalyzed.caseCount, 1);
	assert.equal(tsxAnalyzed.totalAssertions, 1);
	assert.equal(tsxAnalyzed.mockAssertions, 1);
	// Trailing backslash before newline never collapses newlines in regex lookahead.
	const slashNewline = 'const a = x / \\\n/ y;\n';
	assert.equal(countLines(maskCode(slashNewline, 'js')), countLines(slashNewline));

	const py = [
		'"""Docstring mentioning patch("x") and assert foo.called"""',
		'from unittest.mock import AsyncMock, MagicMock, patch',
		'def test_behavior(monkeypatch):',
		'    monkeypatch.setattr(mod, "X", 1)',
		'    m = MagicMock()',
		'    with patch("pkg.call", new=AsyncMock()):',
		'        m.assert_called_once_with("a")',
		'        assert m.call_count == 1',
		'        assert result == 2',
		'        assert_success(result)',
	].join('\n');
	const pyMasked = maskCode(py, 'python');
	assert.deepEqual(countAssertions(pyMasked, 'python'), { totalAssertions: 4, mockAssertions: 2 });
	assert.equal(countMockDeclarations(pyMasked, 'python'), 4);

	const rs = [
		"fn helper<'a>(x: &'a str) -> &'a str { x }",
		'#[test]',
		'fn checks_mock() {',
		'    let m = MockStore::new();',
		'    assert_eq!(m.call_count, 1);',
		'    assert!(helper("ok") == "ok");',
		'}',
	].join('\n');
	const rsMasked = maskCode(rs, 'rust');
	assert.deepEqual(countAssertions(rsMasked, 'rust'), { totalAssertions: 2, mockAssertions: 1 });
	assert.equal(countMockDeclarations(rsMasked, 'rust'), 1);

	const cpp = [
		'class MockBus { MOCK_METHOD(void, send, (int)); };',
		'TEST(BusSuite, SendsOnce) {',
		'    EXPECT_CALL(bus, send(1));',
		'    CHECK_EQ(actual, 1);',
		'}',
	].join('\n');
	const cppMasked = maskCode(cpp, 'cpp');
	assert.deepEqual(countAssertions(cppMasked, 'cpp'), { totalAssertions: 2, mockAssertions: 1 });
	assert.equal(countMockDeclarations(cppMasked, 'cpp'), 1);
});

test('tests mode finds cross-file duplicated cases without colliding on generic titles or same-file repeats', () => {
	const sharedBody = [
		'const input = buildInput();',
		'const output = runCommand(input);',
		'expect(output.ok).toBe(false);',
		'expect(output.code).toBe("NOT_FOUND");',
	].join('\n');
	const fileA = analyzeTestFile({
		path: 'packages/a/src/a.test.ts',
		contents: [
			`it("returns not found for missing item", () => {\n${sharedBody}\n});`,
			'it("handles empty", () => { expect(runA("")).toEqual([]); });',
			'it("rejects negative", () => { expect(parseNum(-1)).toBeNull(); });',
			'it("rejects negative again", () => { expect(parseNum(-1)).toBeNull(); });',
		].join('\n'),
	});
	const fileB = analyzeTestFile({
		path: 'packages/a/src/branch-coverage.test.ts',
		contents: [
			`it("coverage: missing item", () => {\n${sharedBody}\n});`,
			'it("handles empty", () => { expect(runB("")).toEqual([]); });',
			'it("rejects negative", () => { expect(parseNum(-1)).toBeNull(); });',
		].join('\n'),
	});
	const { groups, perFileCounts } = findDuplicatedCases([fileA, fileB]);
	assert.equal(groups.length, 2);
	assert.equal(perFileCounts.get('packages/a/src/a.test.ts'), 2);
	assert.equal(perFileCounts.get('packages/a/src/branch-coverage.test.ts'), 2);
	// Escaped quote inside JS test title still extracts the case body accurately.
	const escaped = extractTestCases(
		'it("handles \\"quoted\\" input", () => {\n  const x = 1;\n  expect(x).toBe(1);\n});',
		'js'
	);
	assert.equal(escaped.cases.length, 1);
	assert.equal(escaped.cases[0].name, 'handles "quoted" input');

	// Multi-line typed Python defs and column-0 closing triple quotes keep their full body.
	const pyTyped = [
		'def test_multiline_typed(',
		'    tmp_path: Path,',
		'    label: str,',
		') -> None:',
		'    text = """',
		'line one',
		'"""',
		'    assert label == "ok"',
		'    assert tmp_path is not None',
	].join('\n');
	const pyExtracted = extractTestCases(pyTyped, 'python');
	assert.equal(pyExtracted.cases.length, 1);
	assert.match(pyExtracted.cases[0].body, /assert label == "ok"/u);
	assert.match(pyExtracted.cases[0].body, /assert tmp_path is not None/u);

	// sampleName is deterministic regardless of input file order.
	const reversed = findDuplicatedCases([fileB, fileA]);
	assert.deepEqual(
		reversed.groups.map((g) => g.sampleName),
		groups.map((g) => g.sampleName)
	);
});

test('tests mode detects coverage-citing names and titles and ranks multi-signal candidates via CLI', (t) => {
	assert.equal(hasCoverageWord('branch-coverage'), true);
	assert.equal(hasCoverageWord('test_remaining_coverage'), true);
	assert.equal(hasCoverageWord('testBranchCoverage'), true);
	assert.equal(hasCoverageWord('discovery'), false);

	const dir = mkdtempSync(join(tmpdir(), 'afd-test-sweep-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))
	);
	const git = (args) => execFileSync('git', args, { cwd: dir, env, stdio: 'pipe' });
	const write = (rel, content) => {
		const full = join(dir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, 'utf8');
	};
	git(['init', '-b', 'main']);
	git(['config', 'user.email', 'test@example.com']);
	git(['config', 'user.name', 'Test User']);

	write('package.json', '{"name":"demo"}\n');
	write('botcore.toml', 'file_size_warn = 500\n');
	// Legitimate coverage module + its unit test: must NOT be flagged as coverage filler.
	write('packages/core/package.json', '{"name":"core"}\n');
	write('packages/core/src/coverage.ts', 'export const checkCoverage = () => true;\n');
	write(
		'packages/core/src/coverage.test.ts',
		'it("computes coverage ratio", () => { expect(checkCoverage()).toBe(true); });\n'
	);
	// Coverage-filler test file with heavy mocks and no matching source module.
	write(
		'packages/core/src/branch-coverage.test.ts',
		[
			'vi.mock("./dep.js");',
			'const fn = vi.fn();',
			'describe("branch coverage gaps", () => {',
			'  it("hits branch 1", () => {',
			'    const a = 1;',
			'    const b = 2;',
			'    expect(fn).toHaveBeenCalled();',
			'    expect(fn).toHaveBeenCalledTimes(1);',
			'    expect(fn).toHaveBeenCalledWith(a + b);',
			'  });',
			'});',
		].join('\n')
	);
	// Clean behavioral test file.
	write(
		'packages/core/src/clean.test.ts',
		['it("adds numbers", () => {', '  expect(1 + 2).toBe(3);', '});'].join('\n')
	);
	git(['add', '.']);
	git(['commit', '-m', 'init']);

	const jsonOut = sweepMain(['tests', '--area', 'packages/core', '--json'], dir);
	const report = JSON.parse(jsonOut);
	assert.equal(report.area, 'packages/core');
	assert.equal(report.metrics.testFiles, 3);
	assert.equal(report.metrics.coverageCitedFiles, 1);
	assert.equal(report.metrics.highMockFiles, 1);
	assert.equal(report.files[0].path, 'packages/core/src/branch-coverage.test.ts');
	assert.equal(report.files[0].coverageFileName, true);
	assert.equal(report.files[0].coverageTitles, 1);
	assert.equal(report.files[0].mockAssertionShare, 1);
	const covModuleTest = report.files.find((f) => f.path === 'packages/core/src/coverage.test.ts');
	assert.equal(covModuleTest.coverageFileName, false);
	assert.equal(covModuleTest.coverageTitles, 0);

	const formatted = formatTestSweep(report, readSettings(''), 10);
	assert.match(formatted, /Test sweep report @/u);
	assert.match(formatted, /branch-coverage\.test\.ts/u);
	assert.match(formatted, /name\+1t/u);

	assert.throws(
		() => sweepMain(['tests', '--area', 'missing'], dir),
		/No measured test files in area "missing"/u
	);
	assert.throws(() => sweepMain(['tests', '--top', '0'], dir), /positive whole number/u);

	// Pure ranking order puts high-score candidates ahead of clean files.
	const ranked = rankTestFiles([
		analyzeTestFile({ path: 'b.test.ts', contents: 'it("a", () => { expect(1).toBe(1); });' }),
		analyzeTestFile({
			path: 'branch-coverage.test.ts',
			contents: 'vi.mock("./x"); it("coverage", () => { expect(f).toHaveBeenCalled(); });',
		}),
	]);
	assert.equal(ranked[0].path, 'branch-coverage.test.ts');
});

test('test sweep: reproduces the output pinned before its parsers moved out (#4911)', () => {
	const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/test-sweep/corpus.json');
	const { files, expected } = JSON.parse(readFileSync(fixture, 'utf8'));
	const analyzed = files.map(({ path, contents }) => ({
		...analyzeTestFile({
			path,
			contents,
			area: path.split('/')[0],
			isCoverageModule: path.includes('coverage_report'),
		}),
		masked: maskCode(contents, detectTestLanguage(path)),
	}));
	const duplicates = findDuplicatedCases(analyzed);
	for (const file of analyzed) file.duplicatedCases = duplicates.perFileCounts.get(file.path) ?? 0;
	assert.deepEqual(
		{
			analyzed,
			duplicateGroups: duplicates.groups,
			ranked: rankTestFiles(analyzed, 20).map(({ masked: _masked, ...rest }) => rest),
		},
		expected
	);
});

/** Build a local `gh` mock serving `pr list` (capped at --limit / 100 files) and optional GraphQL pagination. */
function makeMockGh(prs, { graphql = false, onGraphql } = {}) {
	const readVar = (args, name) => {
		for (let i = 0; i < args.length - 1; i++) {
			if ((args[i] === '-f' || args[i] === '-F') && args[i + 1].startsWith(`${name}=`)) {
				return args[i + 1].slice(name.length + 1);
			}
		}
		return undefined;
	};
	return (args) => {
		if (args[0] === 'pr' && args[1] === 'list') {
			const limit = Number(args[args.indexOf('--limit') + 1]);
			return JSON.stringify(
				prs.slice(0, limit).map((pr) => ({
					number: pr.number,
					changedFiles: pr.changedFiles ?? pr.files.length,
					files: pr.files.slice(0, 100),
				}))
			);
		}
		if (args[0] === 'api' && args[1] === 'graphql') {
			if (onGraphql) return onGraphql(args, readVar);
			if (!graphql) throw new Error('graphql unavailable');
			const query = readVar(args, 'query') ?? '';
			const after = readVar(args, 'after');
			if (query.includes('pullRequest(number:')) {
				const number = Number(readVar(args, 'number'));
				const pr = prs.find((item) => item.number === number);
				const offset = after ? Number(after.replace('file:', '')) : 0;
				const slice = (pr?.files ?? []).slice(offset, offset + 100);
				const nextOffset = offset + slice.length;
				const hasNextPage = nextOffset < (pr?.files.length ?? 0);
				return JSON.stringify({
					data: {
						repository: {
							pullRequest: {
								files: {
									pageInfo: {
										hasNextPage,
										endCursor: hasNextPage ? `file:${nextOffset}` : null,
									},
									nodes: slice,
								},
							},
						},
					},
				});
			}
			const offset = after ? Number(after.replace('pr:', '')) : 0;
			const slice = prs.slice(offset, offset + 100);
			const nextOffset = offset + slice.length;
			const hasNextPage = nextOffset < prs.length;
			return JSON.stringify({
				data: {
					repository: {
						pullRequests: {
							pageInfo: {
								hasNextPage,
								endCursor: hasNextPage ? `pr:${nextOffset}` : null,
							},
							nodes: slice.map((pr) => ({
								number: pr.number,
								changedFiles: pr.changedFiles ?? pr.files.length,
								files: {
									pageInfo: {
										hasNextPage: pr.files.length > 100,
										endCursor: pr.files.length > 100 ? 'file:100' : null,
									},
									nodes: pr.files.slice(0, 100),
								},
							})),
						},
					},
				},
			});
		}
		throw new Error(`unexpected gh invocation: ${args.join(' ')}`);
	};
}

test('openPullRequestsByPath covers 2 and 201 PRs or reports incomplete coverage (#5536)', (t) => {
	for (const count of [2, 201]) {
		const prs = Array.from({ length: count }, (_, i) => ({
			number: i + 1,
			changedFiles: 1,
			files: [{ path: `src/${i + 1}.ts` }],
		}));
		const calls = [];
		const read = t.mock.method(cp, 'execFileSync', (tool, args) => {
			calls.push([tool, args.slice(0, 2)]);
			if (args[0] === 'pr' && args[1] === 'list') {
				return JSON.stringify(prs.slice(0, Number(args[args.indexOf('--limit') + 1])));
			}
			throw new Error('graphql unavailable');
		});
		syncBuiltinESMExports();
		try {
			const { known, byPath } = openPullRequestsByPath(process.cwd());
			if (count === 2) {
				assert.equal(known, true);
				assert.deepEqual(calls, [['gh', ['pr', 'list']]]);
			} else {
				assert.equal(known, false);
				assert.equal(byPath.size, 0);
				assert.deepEqual(calls, [
					['gh', ['pr', 'list']],
					['gh', ['api', 'graphql']],
				]);
			}
			assert.ok(!known || byPath.has(`src/${count}.ts`), 'known PR data omitted a changed path');
		} finally {
			read.mock.restore();
			syncBuiltinESMExports();
		}
	}
});

test('openPullRequestsByPath paginates past 200 PRs and 100 files per PR via GraphQL (#5536)', (t) => {
	const prs201 = Array.from({ length: 201 }, (_, i) => ({
		number: i + 1,
		changedFiles: 1,
		files: [{ path: `src/${i + 1}.ts` }],
	}));
	const mock201 = makeMockGh(prs201, { graphql: true });
	const tools201 = [];
	const read201 = t.mock.method(cp, 'execFileSync', (tool, args) => {
		tools201.push(tool);
		return mock201(args);
	});
	syncBuiltinESMExports();
	try {
		const { known, byPath } = openPullRequestsByPath(process.cwd());
		assert.equal(known, true);
		assert.deepEqual(byPath.get('src/201.ts'), [201]);
		assert.equal(byPath.size, 201);
		assert.ok(tools201.every((tool) => tool === 'gh'));
	} finally {
		read201.mock.restore();
		syncBuiltinESMExports();
	}

	// Single PR with 105 changed files: `gh pr list` truncates `files` at 100, GraphQL paginates the rest.
	const widePr = [
		{
			number: 77,
			changedFiles: 105,
			files: Array.from({ length: 105 }, (_, i) => ({ path: `src/wide-${i + 1}.ts` })),
		},
	];
	const mockWide = makeMockGh(widePr, { graphql: true });
	const toolsWide = [];
	const readWide = t.mock.method(cp, 'execFileSync', (tool, args) => {
		toolsWide.push(tool);
		return mockWide(args);
	});
	syncBuiltinESMExports();
	try {
		const { known, byPath } = openPullRequestsByPath(process.cwd());
		assert.equal(known, true);
		assert.deepEqual(byPath.get('src/wide-105.ts'), [77]);
		assert.equal(byPath.size, 105);
		assert.ok(toolsWide.every((tool) => tool === 'gh'));
	} finally {
		readWide.mock.restore();
		syncBuiltinESMExports();
	}
});

test('openPullRequestsByPath returns unknown on GraphQL errors, malformed JSON, capped files, or non-advancing cursor (#5536)', (t) => {
	const prs200 = Array.from({ length: 200 }, (_, i) => ({
		number: i + 1,
		changedFiles: 1,
		files: [{ path: `src/${i + 1}.ts` }],
	}));
	const widePr = [
		{
			number: 77,
			changedFiles: 105,
			files: Array.from({ length: 105 }, (_, i) => ({ path: `src/wide-${i + 1}.ts` })),
		},
	];
	const cases = [
		{ prs: prs200, onGraphql: () => JSON.stringify({ errors: [{ message: 'rate limited' }] }) },
		{ prs: prs200, onGraphql: () => '{not valid json' },
		{
			prs: prs200,
			onGraphql: () =>
				JSON.stringify({
					data: {
						repository: {
							pullRequests: {
								pageInfo: { hasNextPage: true, endCursor: 'stuck' },
								nodes: [
									{
										number: 1,
										changedFiles: 1,
										files: { pageInfo: { hasNextPage: false }, nodes: [{ path: 'a.ts' }] },
									},
								],
							},
						},
					},
				}),
		},
		// GraphQL caps PullRequest.files below changedFiles while ending with hasNextPage: false.
		{
			prs: widePr,
			onGraphql: () =>
				JSON.stringify({
					data: {
						repository: {
							pullRequests: {
								pageInfo: { hasNextPage: false, endCursor: null },
								nodes: [
									{
										number: 77,
										changedFiles: 105,
										files: {
											pageInfo: { hasNextPage: false, endCursor: null },
											nodes: widePr[0].files.slice(0, 100),
										},
									},
								],
							},
						},
					},
				}),
		},
		// Per-PR file pagination page 2 fails with GraphQL errors.
		{
			prs: widePr,
			onGraphql: (args, readVar) => {
				if ((readVar(args, 'query') ?? '').includes('pullRequest(number:')) {
					return JSON.stringify({ errors: [{ message: 'files page failed' }] });
				}
				return makeMockGh(widePr, { graphql: true })(args);
			},
		},
		// Per-PR file pagination page 2 repeats its cursor.
		{
			prs: widePr,
			onGraphql: (args, readVar) => {
				if ((readVar(args, 'query') ?? '').includes('pullRequest(number:')) {
					return JSON.stringify({
						data: {
							repository: {
								pullRequest: {
									files: {
										pageInfo: { hasNextPage: true, endCursor: 'file:100' },
										nodes: [{ path: 'src/wide-101.ts' }],
									},
								},
							},
						},
					});
				}
				return makeMockGh(widePr, { graphql: true })(args);
			},
		},
	];
	for (const { prs, onGraphql } of cases) {
		const mockGh = makeMockGh(prs, { onGraphql });
		const tools = [];
		const read = t.mock.method(cp, 'execFileSync', (tool, args) => {
			tools.push(tool);
			return mockGh(args);
		});
		syncBuiltinESMExports();
		try {
			const { known, byPath } = openPullRequestsByPath(process.cwd());
			assert.equal(known, false);
			assert.equal(byPath.size, 0);
			assert.ok(tools.every((tool) => tool === 'gh'));
		} finally {
			read.mock.restore();
			syncBuiltinESMExports();
		}
	}
});

test('recordBody writes unknown area when pullRequestsKnown is false (#5536)', () => {
	const body = recordBody({
		metrics: {
			date: '2026-12-21',
			head: 'abc1234',
			overThreshold: 1,
			duplicatedLines: 0,
			spreadingClones: 0,
		},
		area: undefined,
		pullRequestsKnown: false,
	});
	assert.match(body, /area `unknown \(open PRs not fully read\)`/u);
});

test('bloat and tests sweeps decline auto-area on truncated PRs and respect PR 201 when paginated (#5536)', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'afd-sweep-pr-coverage-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))
	);
	const realExecFileSync = cp.execFileSync;
	const git = (args) => realExecFileSync('git', args, { cwd: dir, env, stdio: 'pipe' });
	const write = (rel, content) => {
		const full = join(dir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, 'utf8');
	};
	git(['init', '-b', 'main']);
	git(['config', 'user.email', 'test@example.com']);
	git(['config', 'user.name', 'Test User']);
	write('package.json', '{"name":"demo"}\n');
	write('botcore.toml', 'file_size_warn = 5\n');
	write('packages/core/package.json', '{"name":"core"}\n');
	write(
		'packages/core/src/big.ts',
		`${Array.from({ length: 10 }, (_, i) => `export const v${i} = ${i};`).join('\n')}\n`
	);
	write('packages/core/src/big.test.ts', 'it("checks", () => { expect(1).toBe(1); });\n');
	git(['add', '.']);
	git(['commit', '-m', 'init']);

	const prs = Array.from({ length: 200 }, (_, i) => ({
		number: i + 1,
		changedFiles: 1,
		files: [{ path: `other/${i + 1}.ts` }],
	}));
	prs.push({
		number: 201,
		changedFiles: 2,
		files: [{ path: 'packages/core/src/big.ts' }, { path: 'packages/core/src/big.test.ts' }],
	});

	// Truncated PR visibility (GraphQL fails): both sweeps decline auto-area and warn.
	const truncatedGh = makeMockGh(prs, { graphql: false });
	const readTruncated = t.mock.method(cp, 'execFileSync', (tool, args, options) => {
		if (tool !== 'gh') return realExecFileSync.call(cp, tool, args, options);
		return truncatedGh(args);
	});
	syncBuiltinESMExports();
	try {
		const bloatOut = sweepMain(['bloat'], dir);
		assert.match(bloatOut, /area: unknown:/u);
		assert.match(bloatOut, /decline automatic claims/u);

		const testsJson = JSON.parse(sweepMain(['tests', '--json'], dir));
		assert.equal(testsJson.pullRequestsKnown, false);
		assert.equal(testsJson.area, null);
		const testsOut = sweepMain(['tests'], dir);
		assert.match(testsOut, /area: unknown:/u);
		assert.match(testsOut, /decline automatic claims/u);
	} finally {
		readTruncated.mock.restore();
		syncBuiltinESMExports();
	}

	// Paginated PR visibility (GraphQL succeeds): PR #201 is seen and marks both files skipped.
	const paginatedGh = makeMockGh(prs, { graphql: true });
	const readPaginated = t.mock.method(cp, 'execFileSync', (tool, args, options) => {
		if (tool !== 'gh') return realExecFileSync.call(cp, tool, args, options);
		return paginatedGh(args);
	});
	syncBuiltinESMExports();
	try {
		const bloatOut = sweepMain(['bloat'], dir);
		assert.match(bloatOut, /\[open PR #201: skip\]/u);
		assert.match(bloatOut, /area: none: every oversized file/u);

		const testsJson = JSON.parse(sweepMain(['tests', '--json'], dir));
		assert.equal(testsJson.pullRequestsKnown, true);
		assert.equal(testsJson.area, null);
		assert.deepEqual(testsJson.files[0].openPullRequests, [201]);
	} finally {
		readPaginated.mock.restore();
		syncBuiltinESMExports();
	}
});

test('test-sweep reports per-file cost, catches, costly-and-quiet list, and unknown missing records (#5971)', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'afd-test-sweep-outcomes-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))
	);
	const realExecFileSync = cp.execFileSync;
	const git = (args) => realExecFileSync('git', args, { cwd: dir, env, stdio: 'pipe' });
	const write = (rel, content) => {
		const full = join(dir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, 'utf8');
	};
	git(['init', '-b', 'main']);
	git(['config', 'user.email', 'test@example.com']);
	git(['config', 'user.name', 'Test User']);
	write('package.json', '{"name":"demo"}\n');
	write(
		'botcore.toml',
		`${[
			'file_size_warn = 500',
			'[gate_outcome]',
			'costly_minutes_per_week = 5.0',
			'quiet_min_runs = 20',
		].join('\n')}\n`
	);
	write('packages/core/package.json', '{"name":"core"}\n');
	write('packages/core/src/never-failed.test.ts', 'it("ok", () => { expect(1).toBe(1); });\n');
	write('packages/core/src/real-catch.test.ts', 'it("auth", () => { expect(1).toBe(1); });\n');
	write('packages/core/src/brittle.test.ts', 'it("snap", () => { expect(1).toBe(1); });\n');
	write('packages/core/src/flaky.test.ts', 'it("race", () => { expect(1).toBe(1); });\n');
	write('packages/core/src/missing.test.ts', 'it("unseen", () => { expect(1).toBe(1); });\n');
	git(['add', '.']);
	git(['commit', '-m', 'init']);

	// Build a synthetic record.jsonl with all 5 cases.
	const now = Date.now();
	const isoAgo = (daysAgo) => new Date(now - daysAgo * 86_400_000).toISOString();
	const recordLines = [];
	for (let i = 0; i < 24; i += 1) {
		const started = isoAgo(0.2 + i * 0.25);
		recordLines.push(
			JSON.stringify({
				id: `test-files:ci:${String(100 + i).padStart(24, '0')}`,
				kind: 'test-files',
				v: 1,
				at: isoAgo(0.1),
				source: 'ci',
				run: 100 + i,
				attempt: 1,
				workflow: '.github/workflows/ci.yml',
				check: 'ci.yml / test / vitest',
				where: i % 2 === 0 ? 'merge_group' : 'pull_request',
				started,
				files: [
					['packages/core/src/never-failed.test.ts', 20.0, 'passed'],
					['packages/core/src/real-catch.test.ts', 25.0, i === 2 ? 'failed' : 'passed'],
					['packages/core/src/brittle.test.ts', 18.0, i === 3 || i === 6 ? 'failed' : 'passed'],
					['packages/core/src/flaky.test.ts', 16.0, i === 4 || i === 7 ? 'failed' : 'passed'],
				],
			})
		);
	}
	const catchAt = isoAgo(1.5);
	recordLines.push(
		JSON.stringify({
			id: 'pair:ci:000000000000000000000001',
			kind: 'pair',
			v: 2,
			at: isoAgo(0.1),
			source: 'ci',
			check: 'ci.yml / test / vitest',
			workflow: 'ci.yml',
			where: 'pull_request',
			pr: 501,
			failed_run: 501,
			failed_attempt: 1,
			failed_at: catchAt,
			attempts: 1,
			passed_run: 502,
			passed_attempt: 1,
			passed_at: isoAgo(1.4),
			label: 'confirmed-catch',
			tests_failed: ['packages/core/src/real-catch.test.ts > auth'],
			changed_files: ['packages/core/src/auth.ts'],
			diff_status: 'read',
		}),
		JSON.stringify({
			id: 'pair:ci:000000000000000000000002',
			kind: 'pair',
			v: 2,
			at: isoAgo(0.1),
			source: 'ci',
			check: 'ci.yml / test / vitest',
			workflow: 'ci.yml',
			where: 'pull_request',
			pr: 503,
			failed_run: 503,
			failed_attempt: 1,
			failed_at: isoAgo(2.0),
			attempts: 1,
			passed_run: 504,
			passed_attempt: 1,
			passed_at: isoAgo(1.9),
			label: 'tests-changed',
			tests_failed: ['packages/core/src/brittle.test.ts > snap'],
			changed_files: ['packages/core/src/brittle.test.ts'],
			diff_status: 'read',
		}),
		JSON.stringify({
			id: 'pair:ci:000000000000000000000003',
			kind: 'pair',
			v: 2,
			at: isoAgo(0.1),
			source: 'ci',
			check: 'ci.yml / test / vitest',
			workflow: 'ci.yml',
			where: 'merge_group',
			pr: 505,
			failed_run: 505,
			failed_attempt: 1,
			failed_at: isoAgo(2.5),
			attempts: 1,
			passed_run: 506,
			passed_attempt: 1,
			passed_at: isoAgo(2.4),
			label: 'repeat-passed',
			tests_failed: ['packages/core/src/flaky.test.ts > race'],
			changed_files: [],
			diff_status: 'same',
		})
	);
	const outcomePath = join(dir, 'record.jsonl');
	writeFileSync(outcomePath, `${recordLines.join('\n')}\n`, 'utf8');

	const mockGh = makeMockGh([], { graphql: true });
	const readGh = t.mock.method(cp, 'execFileSync', (tool, args, options) => {
		if (tool !== 'gh') return realExecFileSync.call(cp, tool, args, options);
		return mockGh(args);
	});
	syncBuiltinESMExports();
	try {
		const report = JSON.parse(
			sweepMain(['tests', '--outcome', outcomePath, '--days', '7', '--json'], dir)
		);
		const byPath = Object.fromEntries(report.files.map((f) => [f.path, f]));

		assert.equal(report.outcomes.status, 'partial');
		assert.equal(byPath['packages/core/src/never-failed.test.ts'].outcome.runs, 24);
		assert.equal(byPath['packages/core/src/never-failed.test.ts'].outcome.realCatches, 0);
		assert.equal(byPath['packages/core/src/never-failed.test.ts'].outcome.neverFailed, true);
		assert.equal(
			byPath['packages/core/src/never-failed.test.ts'].outcome.catchStatus,
			'never-failed'
		);

		assert.equal(byPath['packages/core/src/real-catch.test.ts'].outcome.realCatches, 1);
		assert.equal(byPath['packages/core/src/real-catch.test.ts'].outcome.lastRealCatch, catchAt);
		assert.equal(byPath['packages/core/src/real-catch.test.ts'].outcome.neverFailed, false);

		assert.equal(byPath['packages/core/src/brittle.test.ts'].outcome.realCatches, 0);
		assert.equal(byPath['packages/core/src/brittle.test.ts'].outcome.neverFailed, false);
		assert.equal(
			byPath['packages/core/src/brittle.test.ts'].outcome.catchStatus,
			'no-catch-on-record'
		);

		assert.equal(byPath['packages/core/src/flaky.test.ts'].outcome.realCatches, 0);
		assert.equal(byPath['packages/core/src/flaky.test.ts'].outcome.neverFailed, false);
		assert.equal(byPath['packages/core/src/flaky.test.ts'].outcome.labels['repeat-passed'], 1);

		assert.equal(byPath['packages/core/src/missing.test.ts'].outcome.status, 'unknown');
		assert.equal(byPath['packages/core/src/missing.test.ts'].outcome.runs, null);
		assert.equal(byPath['packages/core/src/missing.test.ts'].outcome.minutesPerWeek, null);

		const cqPaths = report.costlyAndQuiet.map((row) => row.path).sort();
		assert.deepEqual(cqPaths, [
			'packages/core/src/brittle.test.ts',
			'packages/core/src/flaky.test.ts',
			'packages/core/src/never-failed.test.ts',
		]);
		for (const item of report.costlyAndQuiet) {
			assert.equal(item.suggestedAction, 'move-to-later-run');
			assert.match(item.suggestion, /later|daily/iu);
		}

		const text = sweepMain(['tests', '--outcome', outcomePath, '--days', '7'], dir);
		assert.match(text, /Costly and quiet/iu);
		assert.match(text, /merge queue/iu);
		assert.match(text, /undercount/iu);
		assert.match(text, /never-failed/iu);
		assert.match(text, /unknown/iu);

		// CLI threshold overrides filter the costly-and-quiet list.
		const stricter = JSON.parse(
			sweepMain(
				['tests', '--outcome', outcomePath, '--days', '7', '--costly-minutes', '7.8', '--json'],
				dir
			)
		);
		assert.deepEqual(
			stricter.costlyAndQuiet.map((row) => row.path),
			['packages/core/src/never-failed.test.ts']
		);

		// Pre-computed JSON report from `botcore gate-outcome-report --by test-file --json` works too.
		const jsonReportPath = join(dir, 'gate-report.json');
		writeFileSync(
			jsonReportPath,
			JSON.stringify({
				success: true,
				data: {
					window: { days: 7 },
					rows: [
						{
							file: 'packages/core/src/never-failed.test.ts',
							minutes_per_week: 9.0,
							seconds_per_week: 540.0,
							runs: 30,
							real_catches: 0,
							catches: { confirmed: 0, likely: 0 },
							last_real_catch: null,
							failures: 0,
							labels: {},
							never_failed: true,
							catch_status: 'never-failed',
							cost_status: 'measured',
							runs_status: 'observed',
							merge_queue_runs: 15,
						},
					],
					costly_and_quiet: [],
				},
			}),
			'utf8'
		);
		const fromReport = JSON.parse(sweepMain(['tests', '--outcome', jsonReportPath, '--json'], dir));
		assert.deepEqual(
			fromReport.costlyAndQuiet.map((row) => row.path),
			['packages/core/src/never-failed.test.ts']
		);
		assert.equal(fromReport.outcomes.observedFiles, 1);
		assert.equal(fromReport.outcomes.unknownFiles, 4);

		// Without any outcome record, report unknown (never zeros).
		const noRecord = JSON.parse(sweepMain(['tests', '--json'], dir));
		assert.equal(noRecord.outcomes.status, 'unknown');
		assert.equal(noRecord.costlyAndQuiet.length, 0);
		assert.equal(noRecord.files[0].outcome.status, 'unknown');
		assert.equal(noRecord.files[0].outcome.runs, null);
	} finally {
		readGh.mock.restore();
		syncBuiltinESMExports();
	}
});

function makeOutcomeFixtureRepo(t, extraFiles = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'test-sweep-reg-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const git = (args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
	const write = (rel, content) => {
		const full = join(dir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, 'utf8');
	};
	git(['init', '-q']);
	git(['config', 'user.email', 'test@example.com']);
	git(['config', 'user.name', 'Test']);
	write('package.json', '{"name":"demo"}\n');
	write('packages/core/package.json', '{"name":"core"}\n');
	write('packages/core/src/a.test.ts', "it('a', () => expect(1).toBe(1));\n");
	write('packages/core/src/b.test.ts', "it('b', () => expect(1).toBe(1));\n");
	for (const [rel, content] of Object.entries(extraFiles)) write(rel, content);
	git(['add', '.']);
	git(['commit', '-m', 'init']);
	const origExec = cp.execFileSync;
	const readGh = t.mock.method(cp, 'execFileSync', (cmd, args, opts) => {
		if (cmd === 'gh') throw new Error('gh unavailable');
		return origExec(cmd, args, opts);
	});
	syncBuiltinESMExports();
	t.after(() => {
		readGh.mock.restore();
		syncBuiltinESMExports();
	});
	const isoAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
	return { dir, isoAgo };
}

test('test-sweep: prior catch clears neverFailed outside window (#5971)', (t) => {
	const { dir, isoAgo } = makeOutcomeFixtureRepo(t);
	const recordPath = join(dir, 'record.jsonl');
	const lines = [
		JSON.stringify({
			id: 'pair:ci:000000000000000000000101',
			kind: 'pair',
			v: 2,
			at: isoAgo(0.2),
			source: 'ci',
			check: 'ci.yml / test / vitest',
			workflow: 'ci.yml',
			where: 'pull_request',
			failed_run: 901,
			failed_attempt: 1,
			failed_at: isoAgo(20.0),
			attempts: 1,
			passed_run: 902,
			passed_attempt: 1,
			passed_at: isoAgo(19.9),
			label: 'confirmed-catch',
			tests_failed: ['packages/core/src/a.test.ts > a'],
			diff_status: 'read',
		}),
		...Array.from({ length: 20 }, (_, i) =>
			JSON.stringify({
				id: `test-files:ci:${String(700 + i).padStart(24, '0')}`,
				kind: 'test-files',
				v: 1,
				at: isoAgo(0.1),
				source: 'ci',
				run: 700 + i,
				attempt: 1,
				workflow: '.github/workflows/ci.yml',
				check: 'ci.yml / test / vitest',
				where: 'pull_request',
				started: isoAgo(0.2 + i * 0.25),
				files: [['packages/core/src/a.test.ts', 14.99, 'passed']],
			})
		),
	];
	writeFileSync(recordPath, `${lines.join('\n')}\n`, 'utf8');
	const out = JSON.parse(sweepMain(['tests', '--outcome', recordPath, '--json'], dir));
	const row = out.files.find((f) => f.path === 'packages/core/src/a.test.ts');
	assert.equal(row.outcome.neverFailed, false);
	assert.equal(row.outcome.catchStatus, 'no-catch-on-record');
	assert.ok(row.outcome.lastRealCatch !== null);
	assert.equal(out.costlyAndQuiet.length, 0);
});

test('test-sweep: pair-only record reports unknown costly-and-quiet (#5971)', (t) => {
	const { dir, isoAgo } = makeOutcomeFixtureRepo(t);
	const recordPath = join(dir, 'pair-only.jsonl');
	writeFileSync(
		recordPath,
		`${JSON.stringify({
			id: 'pair:ci:000000000000000000000102',
			kind: 'pair',
			v: 2,
			at: isoAgo(0.2),
			source: 'ci',
			check: 'ci.yml / test / vitest',
			workflow: 'ci.yml',
			where: 'pull_request',
			failed_run: 905,
			failed_attempt: 1,
			failed_at: isoAgo(1.0),
			attempts: 1,
			passed_run: 906,
			passed_attempt: 1,
			passed_at: isoAgo(0.9),
			label: 'repeat-passed',
			tests_failed: ['packages/core/src/b.test.ts > b'],
			diff_status: 'same',
		})}\n`,
		'utf8'
	);
	const text = sweepMain(['tests', '--outcome', recordPath, '--top', '1'], dir);
	assert.match(text, /unknown: no per-test-file run records available/u);
});

test('test-sweep: unknown-cost table sorts observed files before unknown (#5971)', (t) => {
	const { dir, isoAgo } = makeOutcomeFixtureRepo(t);
	const recordPath = join(dir, 'sort-observed.jsonl');
	writeFileSync(
		recordPath,
		`${JSON.stringify({
			id: 'pair:ci:000000000000000000000103',
			kind: 'pair',
			v: 2,
			at: isoAgo(0.2),
			source: 'ci',
			check: 'ci.yml / test / vitest',
			workflow: 'ci.yml',
			where: 'pull_request',
			failed_run: 905,
			failed_attempt: 1,
			failed_at: isoAgo(1.0),
			attempts: 1,
			passed_run: 906,
			passed_attempt: 1,
			passed_at: isoAgo(0.9),
			label: 'repeat-passed',
			tests_failed: ['packages/core/src/b.test.ts > b'],
			diff_status: 'same',
		})}\n`,
		'utf8'
	);
	const text = sweepMain(['tests', '--outcome', recordPath, '--top', '1'], dir);
	assert.match(text, /packages\/core\/src\/b\.test\.ts/u);
});

test('test-sweep: truncated saved report merges costly_and_quiet and marks omitted (#5971)', (t) => {
	const { dir } = makeOutcomeFixtureRepo(t);
	const truncPath = join(dir, 'trunc-report.json');
	writeFileSync(
		truncPath,
		JSON.stringify({
			success: true,
			data: {
				window: { days: 7 },
				rows: [],
				costly_and_quiet: [
					{
						file: 'packages/core/src/a.test.ts',
						minutes_per_week: 8.5,
						seconds_per_week: 510.0,
						runs: 25,
						real_catches: 0,
						last_real_catch: null,
						failures: 0,
						labels: {},
						never_failed: true,
						catch_status: 'never-failed',
						merge_queue_runs: 10,
					},
				],
				more: { rows: 40, costly_and_quiet: 0 },
			},
		}),
		'utf8'
	);
	const out = JSON.parse(sweepMain(['tests', '--outcome', truncPath, '--json'], dir));
	assert.equal(out.outcomes.reportTruncated, true);
	assert.deepEqual(
		out.costlyAndQuiet.map((c) => c.path),
		['packages/core/src/a.test.ts']
	);
	const omitted = out.files.find((f) => f.path === 'packages/core/src/b.test.ts');
	assert.equal(omitted.outcome.status, 'omitted-from-report');
});

test('test-sweep: record deduplication keeps higher version and quality rank (#5971)', (t) => {
	const { dir, isoAgo } = makeOutcomeFixtureRepo(t);
	const recordPath = join(dir, 'dedupe.jsonl');
	const lines = [
		JSON.stringify({
			id: 'pair:ci:000000000000000000000104',
			kind: 'pair',
			v: 2,
			at: isoAgo(1.0),
			source: 'ci',
			check: 'ci.yml / test / vitest',
			workflow: 'ci.yml',
			where: 'pull_request',
			failed_run: 901,
			failed_attempt: 1,
			failed_at: isoAgo(1.5),
			attempts: 1,
			passed_run: 902,
			passed_attempt: 1,
			passed_at: isoAgo(1.4),
			label: 'confirmed-catch',
			tests_failed: ['packages/core/src/a.test.ts > a'],
			diff_status: 'read',
		}),
		JSON.stringify({
			id: 'pair:ci:000000000000000000000104',
			kind: 'pair',
			v: 1,
			at: isoAgo(0.1),
			source: 'ci',
			check: 'ci.yml / test / vitest',
			workflow: 'ci.yml',
			where: 'pull_request',
			failed_run: 901,
			failed_attempt: 1,
			failed_at: isoAgo(1.5),
			attempts: 1,
			passed_run: null,
			passed_attempt: null,
			passed_at: null,
			label: 'unresolved',
			tests_failed: ['packages/core/src/a.test.ts > a'],
			diff_status: 'none',
		}),
	];
	writeFileSync(recordPath, `${lines.join('\n')}\n`, 'utf8');
	const out = JSON.parse(sweepMain(['tests', '--outcome', recordPath, '--json'], dir));
	const row = out.files.find((f) => f.path === 'packages/core/src/a.test.ts');
	assert.equal(row.outcome.realCatches, 1);
});

test('test-sweep: area filter keeps cross-area suffix ambiguity unresolved (#5971)', (t) => {
	const { dir, isoAgo } = makeOutcomeFixtureRepo(t, {
		'packages/core/tests/test_utils.py': 'def test_u(): assert True\n',
		'packages/other/package.json': '{"name":"other"}\n',
		'packages/other/tests/test_utils.py': 'def test_u(): assert True\n',
	});
	const recordPath = join(dir, 'ambiguous.jsonl');
	writeFileSync(
		recordPath,
		`${JSON.stringify({
			id: 'pair:ci:000000000000000000000105',
			kind: 'pair',
			v: 2,
			at: isoAgo(0.2),
			source: 'ci',
			check: 'ci.yml / test / pytest',
			workflow: 'ci.yml',
			where: 'pull_request',
			failed_run: 907,
			failed_attempt: 1,
			failed_at: isoAgo(1.0),
			attempts: 1,
			passed_run: 908,
			passed_attempt: 1,
			passed_at: isoAgo(0.9),
			label: 'confirmed-catch',
			tests_failed: ['tests/test_utils.py::test_u'],
			diff_status: 'read',
		})}\n`,
		'utf8'
	);
	const out = JSON.parse(
		sweepMain(['tests', '--area', 'packages/core', '--outcome', recordPath, '--json'], dir)
	);
	const utils = out.files.find((f) => f.path === 'packages/core/tests/test_utils.py');
	assert.equal(utils.outcome.status, 'unknown');
});

test('test-sweep: JSONL loader ignores disallowed workflow events (#5971)', (t) => {
	const { dir, isoAgo } = makeOutcomeFixtureRepo(t);
	const recordPath = join(dir, 'events.jsonl');
	writeFileSync(
		recordPath,
		`${JSON.stringify({
			id: 'pair:ci:000000000000000000000106',
			kind: 'pair',
			v: 2,
			at: isoAgo(0.2),
			source: 'ci',
			check: 'ci.yml / test / vitest',
			workflow: 'ci.yml',
			where: 'deployment',
			failed_run: 909,
			failed_attempt: 1,
			failed_at: isoAgo(1.0),
			attempts: 1,
			passed_run: 910,
			passed_attempt: 1,
			passed_at: isoAgo(0.9),
			label: 'confirmed-catch',
			tests_failed: ['packages/core/src/a.test.ts > a'],
			diff_status: 'read',
		})}\n`,
		'utf8'
	);
	const out = JSON.parse(sweepMain(['tests', '--outcome', recordPath, '--json'], dir));
	const row = out.files.find((f) => f.path === 'packages/core/src/a.test.ts');
	assert.equal(row.outcome.status, 'unknown');
});

test('test-sweep: saved report truncation note reports omitted costly-and-quiet entries (#5971)', (t) => {
	const { dir } = makeOutcomeFixtureRepo(t);
	const truncPath = join(dir, 'trunc-cq.json');
	writeFileSync(
		truncPath,
		JSON.stringify({
			success: true,
			data: {
				window: { days: 7 },
				rows: [
					{
						file: 'packages/core/src/a.test.ts',
						minutes_per_week: 8.5,
						seconds_per_week: 510.0,
						runs: 25,
						real_catches: 0,
						last_real_catch: null,
						failures: 0,
						labels: {},
						never_failed: true,
						catch_status: 'never-failed',
						merge_queue_runs: 10,
					},
				],
				costly_and_quiet: [],
				more: { rows: 0, costly_and_quiet: 3 },
			},
		}),
		'utf8'
	);
	const text = sweepMain(['tests', '--outcome', truncPath], dir);
	assert.match(text, /omitted 3 costly-and-quiet entry\(s\)/u);
	assert.doesNotMatch(text, /omitted 0 row\(s\)/u);

	const allOmittedPath = join(dir, 'trunc-all-omitted.json');
	writeFileSync(
		allOmittedPath,
		JSON.stringify({
			success: true,
			data: {
				window: { days: 7 },
				rows: [],
				costly_and_quiet: [],
				more: { rows: 12, costly_and_quiet: 2 },
			},
		}),
		'utf8'
	);
	const allOmittedText = sweepMain(['tests', '--outcome', allOmittedPath], dir);
	assert.match(allOmittedText, /omitted 12 row\(s\) and 2 costly-and-quiet entry\(s\)/u);
});
