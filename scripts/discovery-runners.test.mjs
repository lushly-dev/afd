#!/usr/bin/env node
// Pins check-test-discovery.mjs's output per runner while its analyzers move into their own
// modules (lushly-dev/afd#4911): each fixture was captured from the unsplit script, and a split
// must reproduce it exactly.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkTestDiscovery, parsePytestConfig } from './check-test-discovery.mjs';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'test-discovery');
const roots = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A git repository holding `files` in its index, as the capture built it. */
function repository(files) {
	const root = mkdtempSync(join(tmpdir(), 'discovery-runners-'));
	roots.push(root);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
	);
	execFileSync('git', ['init', '-q'], { cwd: root, env });
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	execFileSync('git', ['add', '-A'], { cwd: root, env });
	return root;
}

for (const runner of [
	'pytest',
	'cargo',
	'ctest',
	'vitest',
	'playwright',
	'jest',
	'node',
	'custom',
]) {
	const { scenarios } = JSON.parse(readFileSync(join(fixtures, `${runner}.json`), 'utf8'));
	for (const scenario of scenarios) {
		test(`test discovery (${runner}): ${scenario.name}`, () => {
			const files = scenario.files ?? scenarios[scenario.filesFrom].files;
			const result = checkTestDiscovery({
				root: repository(files),
				paths: scenario.paths ?? [],
			});
			assert.deepEqual(result, scenario.expected);
		});
	}
}

test('test discovery (pytest #5252): setup.cfg [tool:pytest] testpaths and norecursedirs', () => {
	assert.deepEqual(parsePytestConfig('[tool:pytest]', 'setup.cfg'), {
		configured: true,
		testpaths: null,
		norecursedirs: null,
	});
	assert.deepEqual(parsePytestConfig('[tool:pytest]\n[flake8]\ntestpaths = bogus\n', 'setup.cfg'), {
		configured: true,
		testpaths: null,
		norecursedirs: null,
	});
	assert.deepEqual(parsePytestConfig('[pytest]\ntestpaths = tests\n', 'setup.cfg'), {
		configured: false,
		testpaths: null,
		norecursedirs: null,
	});
	assert.deepEqual(
		parsePytestConfig('[metadata]\ndesc = uses [tool:pytest]\n# [tool:pytest]\n', 'setup.cfg'),
		{
			configured: false,
			testpaths: null,
			norecursedirs: null,
		}
	);
	assert.deepEqual(
		parsePytestConfig(
			'[tool:pytest]\ntestpaths =\n    alpha\n    # comment\n    beta\nnorecursedirs =\n    fixtures\n    generated\n[flake8]\nmax-line-length = 100\n',
			'sub/setup.cfg'
		),
		{
			configured: true,
			testpaths: ['alpha', 'beta'],
			norecursedirs: ['fixtures', 'generated'],
		}
	);
	// Commas are not separators in pytest INI type="args" values.
	assert.deepEqual(parsePytestConfig('[tool:pytest]\ntestpaths = tests, unit\n', 'setup.cfg'), {
		configured: true,
		testpaths: ['tests,', 'unit'],
		norecursedirs: null,
	});
	// tox.ini and pytest.ini accept only [pytest], never [tool:pytest].
	assert.deepEqual(parsePytestConfig('[tool:pytest]\ntestpaths = tests\n', 'tox.ini'), {
		configured: false,
		testpaths: null,
		norecursedirs: null,
	});
	// pyproject.toml honors anchored [tool.pytest.ini_options] headers (ignoring commented ones).
	assert.deepEqual(
		parsePytestConfig('# [tool.pytest.ini_options]\ntestpaths = ["bad"]\n', 'pyproject.toml'),
		{
			configured: false,
			testpaths: null,
			norecursedirs: null,
		}
	);
	assert.deepEqual(
		parsePytestConfig(
			'[tool.pytest.ini_options] # pytest settings\ntestpaths = ["tests"]\n[tool.ruff]\ntestpaths = ["other"]\n',
			'pyproject.toml'
		),
		{
			configured: true,
			testpaths: ['tests'],
			norecursedirs: null,
		}
	);

	const result = checkTestDiscovery({
		root: repository({
			'scripts/policy/test-discovery.json': '{"unrun": []}\n',
			'.github/workflows/ci.yml': [
				'on: pull_request',
				'jobs:',
				'  test:',
				'    steps:',
				'      - working-directory: single',
				'        run: pytest',
				'      - working-directory: multi',
				'        run: uv run pytest -q',
				'      - working-directory: comma',
				'        run: pytest',
			].join('\n'),
			'single/setup.cfg': [
				'[metadata]',
				'name = single',
				'',
				'[tool:pytest]',
				'testpaths = tests unit',
				'norecursedirs = fixtures data',
				'',
				'[flake8]',
				'testpaths = ignored',
			].join('\n'),
			'single/tests/test_a.py': 'def test_a(): pass\n',
			'single/unit/test_b.py': 'def test_b(): pass\n',
			'single/tests/sub/fixtures/test_fx.py': 'def test_fx(): pass\n',
			'single/unit/data/test_data.py': 'def test_data(): pass\n',
			'single/other/test_out.py': 'def test_out(): pass\n',
			'single/ignored/test_ig.py': 'def test_ig(): pass\n',
			'multi/setup.cfg': [
				'[tool:pytest]',
				'testpaths =',
				'    alpha',
				'    beta',
				'norecursedirs =',
				'    generated',
			].join('\n'),
			'multi/alpha/test_one.py': 'def test_one(): pass\n',
			'multi/beta/test_two.py': 'def test_two(): pass\n',
			'multi/alpha/generated/test_gen.py': 'def test_gen(): pass\n',
			'multi/gamma/test_three.py': 'def test_three(): pass\n',
			// Comma stays attached to `tests,`, so pytest collects `unit/` only, not `tests/`.
			'comma/setup.cfg': '[tool:pytest]\ntestpaths = tests, unit\n',
			'comma/tests/test_skipped.py': 'def test_skipped(): pass\n',
			'comma/unit/test_kept.py': 'def test_kept(): pass\n',
		}),
	});
	assert.equal(result.files, 12);
	assert.equal(result.claimed, 5);
	assert.equal(result.runners, 3);
	const unclaimed = result.issues.map((issue) => issue.split(' ')[0]);
	assert.deepEqual(unclaimed, [
		'comma/tests/test_skipped.py',
		'multi/alpha/generated/test_gen.py',
		'multi/gamma/test_three.py',
		'single/ignored/test_ig.py',
		'single/other/test_out.py',
		'single/tests/sub/fixtures/test_fx.py',
		'single/unit/data/test_data.py',
	]);
});

test('pytest preserves quoted Windows paths in norecursedirs (#5282)', () => {
	assert.deepEqual(
		parsePytestConfig(
			String.raw`[pytest]
norecursedirs = "build\generated files" "quoted\"name" "two\\slashes"`,
			'pytest.ini'
		).norecursedirs,
		['build\\generated files', 'quoted"name', 'two\\slashes']
	);
});

test('pytest drops backwards ranges without forming new ranges (#5282)', () => {
	const result = checkTestDiscovery({
		root: repository({
			'scripts/policy/test-discovery.json': '{"unrun": []}',
			'pytest.ini': '[pytest]\nnorecursedirs = a[9z-a-0] b[0z-a-9]\n',
			'a-/test_skip.py': 'def test_skip(): pass\n',
			'b-/test_skip.py': 'def test_skip(): pass\n',
			'b5/test_keep.py': 'def test_keep(): pass\n',
		}),
	});
	assert.deepEqual(
		result.issues.map((issue) => issue.split(' ')[0]),
		['a-/test_skip.py', 'b-/test_skip.py']
	);
});

test('pytest keeps quoted norecursedirs globs with spaces intact (#5282)', () => {
	for (const [config, header] of [
		['pytest.ini', 'pytest'],
		['tox.ini', 'pytest'],
		['setup.cfg', 'tool:pytest'],
	]) {
		const result = checkTestDiscovery({
			root: repository({
				'scripts/policy/test-discovery.json': '{"unrun": []}',
				[config]: `[${header}]\nnorecursedirs = "build outputs*" .cache\n`,
				'build outputs-v2/test_skip.py': 'def test_skip(): pass\n',
				'build/test_keep.py': 'def test_keep(): pass\n',
			}),
		});
		assert.deepEqual(
			result.issues.map((issue) => issue.split(' (Python)')[0]),
			['build outputs-v2/test_skip.py'],
			config
		);
	}
});

test('pytest splits TOML scalar exclusions after decoding quotes and escapes (#5282)', () => {
	const config = '[tool.pytest.ini_options]\n';
	assert.deepEqual(
		parsePytestConfig(`${config}norecursedirs = '"generated files" build*'`, 'pyproject.toml')
			.norecursedirs,
		['generated files', 'build*']
	);
	assert.deepEqual(
		parsePytestConfig(
			`${config}testpaths = ["""\ntests"""]\nnorecursedirs = "build*\\t.*"`,
			'pyproject.toml'
		),
		{ configured: true, testpaths: ['tests'], norecursedirs: ['build*', '.*'] }
	);
});

test('pytest preserves literal character classes and TOML string exclusions (#5282)', () => {
	assert.deepEqual(
		parsePytestConfig(
			'[tool.pytest.ini_options]\nnorecursedirs = "build* .* tmp[0-9]"\n',
			'pyproject.toml'
		).norecursedirs,
		['build*', '.*', 'tmp[0-9]']
	);
});

test('pytest matches literal exclamation brackets and backslashes in classes (#5282)', () => {
	const result = checkTestDiscovery({
		root: repository({
			'scripts/policy/test-discovery.json': '{"unrun": []}',
			'pyproject.toml': String.raw`[tool.pytest.ini_options]
norecursedirs = ["[!]", '[r\]un']`,
			'!/test_keep.py': 'def test_keep(): pass\n',
			'[!]/test_literal.py': 'def test_literal(): pass\n',
			'run/test_class.py': 'def test_class(): pass\n',
		}),
	});
	assert.deepEqual(
		result.issues.map((issue) => issue.split(' ')[0]),
		['[!]/test_literal.py', 'run/test_class.py']
	);
});

test('pytest TOML quoted directory globs keep triple-quoted testpaths scoped (#5282)', () => {
	assert.deepEqual(
		parsePytestConfig(
			'[tool.pytest.ini_options]\ntestpaths = ["""tests"""]\nnorecursedirs = ["""run[0-9]"""]\n',
			'pyproject.toml'
		),
		{ configured: true, testpaths: ['tests'], norecursedirs: ['run[0-9]'] }
	);
});

test('pytest traverses explicit roots even when their names match norecursedirs (#5282)', () => {
	const result = checkTestDiscovery({
		root: repository({
			'scripts/policy/test-discovery.json': '{"unrun": []}',
			'pytest.ini': '[pytest]\ntestpaths = build1\nnorecursedirs = build[0-9] tmp[!a] [z-a]\n',
			'build1/tmpa/test_keep.py': 'def test_keep(): pass\n',
			'build1/tmpb/test_skip.py': 'def test_skip(): pass\n',
			'build1/build2/test_nested.py': 'def test_nested(): pass\n',
		}),
	});
	assert.deepEqual(
		result.issues.map((issue) => issue.split(' ')[0]),
		['build1/build2/test_nested.py', 'build1/tmpb/test_skip.py']
	);
});

test('pytest norecursedirs matches nested globs and literal brackets across config formats (#5282)', () => {
	const patterns = [
		'build*',
		'.*',
		'*.egg',
		'data',
		'cache?/out*',
		'test_*',
		'run[0-9]',
		'./rebuild*',
		'dataset/',
		'box[[]1[]]',
	];
	const ini = patterns.join(' ');
	for (const [config, settings] of Object.entries({
		'pytest.ini': `[pytest]\nnorecursedirs = ${ini}`,
		'pyproject.toml': `[tool.pytest.ini_options]\nnorecursedirs = ${JSON.stringify(patterns)}`,
		'tox.ini': `[pytest]\nnorecursedirs = ${ini}`,
		'setup.cfg': `[tool:pytest]\nnorecursedirs = ${ini}`,
	})) {
		const skipped = [
			'tests/.hidden/test_hidden.py',
			'tests/box[1]/test_box.py',
			'tests/build123/sub/test_build.py',
			'tests/data/test_data.py',
			'tests/pkg.egg/test_egg.py',
			'tests/run8/test_run.py',
			'tests/sub/cache1/output/test_out.py',
		];
		const result = checkTestDiscovery({
			root: repository({
				'scripts/policy/test-discovery.json': '{"unrun": []}',
				[config]: `${settings}\n`,
				...Object.fromEntries(skipped.map((path) => [path, 'def test_skip(): pass\n'])),
				'tests/rebuild/test_control.py': 'def test_control(): pass\n',
				'tests/dataset/test_literal.py': 'def test_literal(): pass\n',
				'tests/sub/src/output/test_path.py': 'def test_path(): pass\n',
			}),
		});
		assert.deepEqual(
			result.issues.map((issue) => issue.split(' ')[0]),
			skipped,
			config
		);
		assert.equal(result.claimed, 3, config);
	}
});

test('test discovery (pytest #5252): multiline value starting with bracket does not truncate section', () => {
	assert.deepEqual(
		parsePytestConfig(
			'[tool:pytest]\nnorecursedirs =\n    [._]*\n    fixtures\ntestpaths = tests\n[flake8]\ntestpaths = ignored\n',
			'setup.cfg'
		),
		{
			configured: true,
			testpaths: ['tests'],
			norecursedirs: ['[._]*', 'fixtures'],
		}
	);
});

test('test discovery (pytest #5252): config precedence pytest.ini > pyproject.toml > tox.ini > setup.cfg', () => {
	const result = checkTestDiscovery({
		root: repository({
			'scripts/policy/test-discovery.json': '{"unrun": []}\n',
			'.github/workflows/ci.yml': [
				'on: pull_request',
				'jobs:',
				'  test:',
				'    steps:',
				'      - working-directory: ini-wins',
				'        run: pytest',
				'      - working-directory: empty-ini',
				'        run: pytest',
				'      - working-directory: toml-wins',
				'        run: pytest',
				'      - working-directory: tox-wins',
				'        run: pytest',
				'      - working-directory: tox-wrong-section',
				'        run: pytest',
				'      - working-directory: fallthrough',
				'        run: pytest',
				'      - working-directory: no-merge',
				'        run: pytest',
			].join('\n'),
			'ini-wins/pytest.ini': '[pytest]\ntestpaths = from_ini\n',
			'ini-wins/setup.cfg': '[tool:pytest]\ntestpaths = from_cfg\n',
			'ini-wins/from_ini/test_ok.py': 'def test_ok(): pass\n',
			'ini-wins/from_cfg/test_nope.py': 'def test_nope(): pass\n',
			// An empty pytest.ini still wins over setup.cfg, so pytest uses default discovery.
			'empty-ini/pytest.ini': '',
			'empty-ini/setup.cfg': '[tool:pytest]\ntestpaths = from_cfg\n',
			'empty-ini/other/test_ok.py': 'def test_ok(): pass\n',
			'toml-wins/pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["from_toml"]\n',
			'toml-wins/setup.cfg': '[tool:pytest]\ntestpaths = from_cfg\n',
			'toml-wins/from_toml/test_ok.py': 'def test_ok(): pass\n',
			'toml-wins/from_cfg/test_nope.py': 'def test_nope(): pass\n',
			'tox-wins/tox.ini': '[pytest]\ntestpaths = from_tox\n',
			'tox-wins/setup.cfg': '[tool:pytest]\ntestpaths = from_cfg\n',
			'tox-wins/from_tox/test_ok.py': 'def test_ok(): pass\n',
			'tox-wins/from_cfg/test_nope.py': 'def test_nope(): pass\n',
			// [tool:pytest] in tox.ini is ignored by pytest, so lookup falls through to setup.cfg.
			'tox-wrong-section/tox.ini': '[tool:pytest]\ntestpaths = from_tox\n',
			'tox-wrong-section/setup.cfg': '[tool:pytest]\ntestpaths = from_cfg\n',
			'tox-wrong-section/from_tox/test_nope.py': 'def test_nope(): pass\n',
			'tox-wrong-section/from_cfg/test_ok.py': 'def test_ok(): pass\n',
			// Unconfigured pyproject.toml and tox.ini fall through to setup.cfg [tool:pytest].
			'fallthrough/pyproject.toml': '[project]\nname = "fallthrough"\n',
			'fallthrough/tox.ini': '[tox]\nenvlist = py\n',
			'fallthrough/setup.cfg': '[tool:pytest]\ntestpaths = from_cfg\nnorecursedirs = skip\n',
			'fallthrough/from_cfg/test_ok.py': 'def test_ok(): pass\n',
			'fallthrough/from_cfg/skip/test_skip.py': 'def test_skip(): pass\n',
			'fallthrough/other/test_out.py': 'def test_out(): pass\n',
			// Configured pyproject.toml without testpaths does not inherit setup.cfg testpaths.
			'no-merge/pyproject.toml': '[tool.pytest.ini_options]\nnorecursedirs = ["skip"]\n',
			'no-merge/setup.cfg': '[tool:pytest]\ntestpaths = from_cfg\n',
			'no-merge/other/test_ok.py': 'def test_ok(): pass\n',
			'no-merge/skip/test_skip.py': 'def test_skip(): pass\n',
		}),
	});
	assert.equal(result.files, 14);
	assert.equal(result.claimed, 7);
	assert.equal(result.runners, 7);
	const unclaimed = result.issues.map((issue) => issue.split(' ')[0]);
	assert.deepEqual(unclaimed, [
		'fallthrough/from_cfg/skip/test_skip.py',
		'fallthrough/other/test_out.py',
		'ini-wins/from_cfg/test_nope.py',
		'no-merge/skip/test_skip.py',
		'toml-wins/from_cfg/test_nope.py',
		'tox-wins/from_cfg/test_nope.py',
		'tox-wrong-section/from_tox/test_nope.py',
	]);
});

test('test discovery (pytest #5252): no-CI discovery activates [tool:pytest] and ignores unrelated setup.cfg', () => {
	const result = checkTestDiscovery({
		root: repository({
			'scripts/policy/test-discovery.json': '{"unrun": [], "exclusive": true}\n',
			// Unrelated root setup.cfg must not activate a root runner that claims sub-package tests.
			'setup.cfg': '[flake8]\nmax-line-length = 100\n# [tool:pytest]\n',
			'configured/setup.cfg': '[tool:pytest]\ntestpaths = tests\nnorecursedirs = fixtures\n',
			'configured/tests/test_ok.py': 'def test_ok(): pass\n',
			'configured/tests/fixtures/test_fx.py': 'def test_fx(): pass\n',
			'configured/extra/test_extra.py': 'def test_extra(): pass\n',
			// Unconfigured pyproject.toml + configured setup.cfg deduplicate to one runner using setup.cfg.
			'combo/pyproject.toml': '[project]\nname = "combo"\n',
			'combo/setup.cfg': '[tool:pytest]\ntestpaths = suite\n',
			'combo/suite/test_combo.py': 'def test_combo(): pass\n',
			'combo/other/test_other.py': 'def test_other(): pass\n',
			// Empty [tool:pytest] at EOF still activates pytest in its folder.
			'bare/setup.cfg': '[tool:pytest]',
			'bare/test_bare.py': 'def test_bare(): pass\n',
			// Configured [tool:pytest] matching no test file is caught as a dead runner.
			'dead/setup.cfg': '[tool:pytest]\ntestpaths = missing\n',
			// Unrelated setup.cfg files never activate pytest, with or without tests beneath them.
			'unrelated-tests/setup.cfg': '[metadata]\nname = pkg\n',
			'unrelated-tests/test_unrun.py': 'def test_unrun(): pass\n',
			'unrelated-empty/setup.cfg': '[mypy]\nstrict = True\n',
			'unrelated-empty/src/app.py': 'VALUE = 1\n',
			// Legacy [pytest] section in setup.cfg does not activate pytest.
			'legacy/setup.cfg': '[pytest]\ntestpaths = tests\n',
			'legacy/tests/test_legacy.py': 'def test_legacy(): pass\n',
		}),
	});
	assert.equal(result.files, 8);
	assert.equal(result.claimed, 3);
	assert.equal(result.runners, 4);
	assert.deepEqual(
		result.issues.map((issue) => issue.split(':')[0]),
		[
			'pytest (dead)',
			'combo/other/test_other.py (Python)',
			'configured/extra/test_extra.py (Python)',
			'configured/tests/fixtures/test_fx.py (Python)',
			'legacy/tests/test_legacy.py (Python)',
			'unrelated-tests/test_unrun.py (Python)',
		]
	);
});
