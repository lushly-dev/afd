import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from './findings.mjs';
import { checkFor } from './findings-checks.mjs';
import * as cppModule from './findings-cpp.mjs';
import {
	blankCpp,
	canIsolateCppGroup,
	classifyCppResult,
	cmakeBuildStep,
	cmakeConfigureStep,
	cmakeRebuildStep,
	cmakeTestTarget,
	cppBuildEnv,
	cppCaseMatches,
	cppCases,
	cppFailedCases,
	cppFailureEntries,
	cppJobCases,
	cppRunCompleted,
	ctestNameRegex,
	ctestTargetStep,
	ensureNewerMtimes,
	isCmakeBuildStep,
	isCmakeConfigureStep,
	parseCmakeCommands,
	parseCtestJson,
	parseListedCppCases,
	prepareCppBaseline,
	readCmakePreset,
	rebuildCppTargets,
	runCppGroup,
	runCppTestStep,
	splitCommandArgs,
} from './findings-cpp.mjs';
import { botcoreFrom, NOT_PROVEN, proofRecordPath, prove, readProofs } from './findings-prove.mjs';

const repository = join(dirname(fileURLToPath(import.meta.url)), '..');
const hasCmake =
	spawnSync('cmake', ['--version'], { stdio: 'ignore' }).status === 0 &&
	spawnSync('ctest', ['--version'], { stdio: 'ignore' }).status === 0;
const hasUv = spawnSync('uv', ['--version'], { stdio: 'ignore' }).status === 0;
/** Honor AFD_REQUIRE_TOOLS=1 (ci.yml) so missing tools fail rather than silently skip (#3260). */
const required = process.env.AFD_REQUIRE_TOOLS === '1';
const needs = (tools) => {
	const missing = Object.entries(tools)
		.filter(([, present]) => !present)
		.map(([name]) => name);
	return missing.length && !required ? `needs ${missing.join(' and ')}` : false;
};
const assertTools = (tools) => {
	for (const [name, present] of Object.entries(tools))
		assert.ok(
			present,
			`${name} is missing, and AFD_REQUIRE_TOOLS asks for it (ci.yml installs it)`
		);
};

const temporary = [];
after(() => {
	for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
});

const environment = Object.fromEntries(
	Object.entries(process.env).filter(
		([name]) => !name.startsWith('GIT_') && name !== 'NODE_TEST_CONTEXT'
	)
);

const gitIn =
	(cwd) =>
	(args, { env, input } = {}) =>
		execFileSync('git', args, {
			cwd,
			encoding: 'utf8',
			env: { ...environment, ...env },
			input,
			stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
		});

function treeHash(root) {
	const git = gitIn(root);
	const files = git(['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
		.split('\0')
		.filter(Boolean)
		.sort();
	const hash = createHash('sha256');
	for (const file of files) {
		hash.update(file);
		hash.update(existsSync(join(root, file)) ? readFileSync(join(root, file)) : 'gone');
	}
	hash.update(git(['status', '--porcelain=v1', '-z']));
	return hash.digest('hex');
}

// ---------------------------------------------------------------------------------------------
// Blanking and parsing C++ test cases.

describe('C++ test case parsing', () => {
	it('blanks comments, raw strings, strings and char literals while keeping digit separators', () => {
		const source = [
			'int n = 1\'000\'000; // TEST_CASE("ignored") \\',
			'continued comment {',
			'/* TEST_CASE("block") { } */',
			'const char* a = R"({"k":"}"})";',
			'const char* b = R"tag( TEST_CASE("raw") } )tag";',
			"char c = '{';",
			'const char* d = "escaped \\" }";',
		].join('\n');
		const code = blankCpp(source);
		assert.equal(code.length, source.length);
		assert.ok(!/[{}]/.test(code), code);
		assert.ok(!code.includes('TEST_CASE'), code);
		assert.match(code, /1'000'000/);
	});

	it('extracts doctest, Catch2 and GoogleTest cases across forms', () => {
		const source = `
#define TEST_CASE(x) ignored
TEST_CASE("simple case") {
    const auto json = R"({"a": 1})";
    CHECK(json != nullptr);
}
TEST_CASE(
    "multiline "
    "concatenated name" * doctest::description("d")) {
    CHECK(true);
}
TEST_SUITE("grouped") {
    TEST_CASE_FIXTURE(MyFixture, "fixture case") {
        CHECK(1 == 1);
    }
    SCENARIO("user signs in") {
        CHECK(true);
    }
    TEST_CASE_TEMPLATE("templated", T, int, double) {
        CHECK(sizeof(T) > 0);
    }
}
TEST(MathSuite, AddsTwo) {
    EXPECT_EQ(1 + 1, 2);
}
TEST_P(ParamFixture, HandlesValue) {
    EXPECT_GT(GetParam(), 0);
}
`;
		const cases = cppCases(source);
		assert.deepEqual(
			cases.map((c) => [c.name, c.template, c.scenario, c.parameterized, c.framework]),
			[
				['simple case', false, false, false, 'doctest'],
				['multiline concatenated name', false, false, false, 'doctest'],
				['fixture case', false, false, false, 'doctest'],
				['user signs in', false, true, false, 'doctest'],
				['templated', true, false, false, 'doctest'],
				['MathSuite.AddsTwo', false, false, false, 'gtest'],
				['ParamFixture.HandlesValue', false, false, true, 'gtest'],
			]
		);
		// Catch2 is detected by its header include or by Catch2's `[tag]` second argument.
		const catchByInclude = cppCases(
			'#include <catch2/catch_test_macros.hpp>\nTEST_CASE("c2") {}\n'
		);
		assert.equal(catchByInclude[0].framework, 'catch2');
		const catchByTag = cppCases('TEST_CASE("c2 tag", "[unit]") {}\n');
		assert.equal(catchByTag[0].framework, 'catch2');
	});

	it('diffs reviewed vs current cases and handles covered reasons', () => {
		const reviewed = `
TEST_CASE("existing") {
    CHECK(1 == 1);
}
`;
		const withNew = `${reviewed}\nTEST_CASE("added") {\n    CHECK(2 == 2);\n}\n`;
		assert.deepEqual(
			cppJobCases({
				path: 't.cpp',
				reviewed,
				current: Buffer.from(withNew),
				covered: false,
			}).cases.map((c) => c.name),
			['added']
		);
		// Editing an existing case's body (e.g. adding a SUBCASE) counts that case as changed.
		const changed = reviewed.replace('CHECK(1 == 1);', 'CHECK(1 == 1);\n    CHECK(2 == 2);');
		assert.deepEqual(
			cppJobCases({
				path: 't.cpp',
				reviewed,
				current: Buffer.from(changed),
				covered: false,
			}).cases.map((c) => c.name),
			['existing']
		);
		assert.match(
			cppJobCases({ path: 't.cpp', reviewed, current: Buffer.from(reviewed), covered: false })
				.reason,
			/adds or changes no test case/
		);
		// A brand-new file takes every case it defines.
		assert.deepEqual(
			cppJobCases({
				path: 'new.cpp',
				reviewed: null,
				current: Buffer.from(reviewed),
				covered: false,
			}).cases.map((c) => c.name),
			['existing']
		);
		// A covered reason reads the reviewed file's own cases.
		assert.deepEqual(
			cppJobCases({ path: 't.cpp', reviewed, current: null, covered: true }).cases.map(
				(c) => c.name
			),
			['existing']
		);
		assert.match(
			cppJobCases({ path: 't.cpp', reviewed: null, current: null, covered: true }).reason,
			/not in the reviewed state/
		);
		assert.match(
			cppJobCases({ path: 'main.cpp', reviewed: 'int main() {}\n', current: null, covered: true })
				.reason,
			/has no C\+\+ test case/
		);
	});
});

// ---------------------------------------------------------------------------------------------
// CMake target mapping and command builders.

describe('CMake target mapping and step builders', () => {
	it('parses CMake commands including comments, quotes and bracket arguments', () => {
		const cmds = parseCmakeCommands(`
#[[ block comment
add_executable(ignored a.cpp)
]]
add_executable(my_tests # line comment
    "a.cpp"
    b.cpp)
target_sources(my_tests PRIVATE c.cpp)
add_test(NAME my_tests COMMAND $<TARGET_FILE:my_tests>)
`);
		assert.deepEqual(
			cmds.map((c) => [c.name, c.args]),
			[
				['add_executable', ['my_tests', 'a.cpp', 'b.cpp']],
				['target_sources', ['my_tests', 'PRIVATE', 'c.cpp']],
				['add_test', ['NAME', 'my_tests', 'COMMAND', '$<TARGET_FILE:my_tests>']],
			]
		);
	});

	it('maps real repository C++ sources to their CTest target and supports overrides', () => {
		const cmd = cmakeTestTarget(repository, 'packages/cpp', 'packages/cpp/tests/command_test.cpp');
		assert.equal(cmd.target, 'afd_tests');
		assert.deepEqual(cmd.ctests, ['afd_tests']);
		assert.equal(cmd.discovered, false);
		// Conditional target_sources entries are mapped too.
		assert.equal(
			cmakeTestTarget(repository, 'packages/cpp', 'packages/cpp/tests/frontmatter_test.cpp').target,
			'afd_tests'
		);
		assert.equal(
			cmakeTestTarget(repository, 'packages/cpp', 'packages/cpp/tests/journal_file_test.cpp')
				.target,
			'afd_tests'
		);
		// Library and object-library sources are not CTest targets.
		assert.equal(cmakeTestTarget(repository, 'packages/cpp', 'packages/cpp/src/command.cpp'), null);
		assert.equal(
			cmakeTestTarget(repository, 'packages/cpp', 'packages/cpp/tests/macro_hygiene_check.cpp'),
			null
		);
		// A brand-new test file maps when its updated CMakeLists.txt is passed via overrides.
		const origLists = readFileSync(join(repository, 'packages/cpp/tests/CMakeLists.txt'), 'utf8');
		const updatedLists = origLists.replace(
			'smoke_test.cpp',
			'smoke_test.cpp\n    brand_new_test.cpp'
		);
		assert.equal(
			cmakeTestTarget(repository, 'packages/cpp', 'packages/cpp/tests/brand_new_test.cpp'),
			null
		);
		const withOverride = cmakeTestTarget(
			repository,
			'packages/cpp',
			'packages/cpp/tests/brand_new_test.cpp',
			{ overrides: new Map([['packages/cpp/tests/CMakeLists.txt', Buffer.from(updatedLists)]]) }
		);
		assert.equal(withOverride.target, 'afd_tests');
		// Todo C++ backend has no planned ctest step locally.
		assert.match(
			checkFor(repository, 'packages/examples/todo/backends/cpp/tests/store_test.cpp').reason,
			/no ctest step/
		);
	});

	it('recognizes *_discover_tests registrations', () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-cmake-')));
		temporary.push(dir);
		writeFileSync(
			join(dir, 'CMakeLists.txt'),
			'add_executable(unit_tests a_test.cpp)\ndoctest_discover_tests(unit_tests)\n'
		);
		const found = cmakeTestTarget(dir, '', 'a_test.cpp');
		assert.equal(found.target, 'unit_tests');
		assert.equal(found.discovered, true);
		assert.equal(found.framework, 'doctest');
		assert.deepEqual(found.ctests, []);
	});

	it('builds targeted cmake rebuild and ctest steps without shell operators', () => {
		assert.deepEqual(splitCommandArgs('cmake --build --preset "dev"'), [
			'cmake',
			'--build',
			'--preset',
			'dev',
		]);
		// Quoted shell metacharacters (such as a CTest regex with `|`) stay literal.
		assert.deepEqual(splitCommandArgs('ctest --preset dev -E "slow|flaky"'), [
			'ctest',
			'--preset',
			'dev',
			'-E',
			'slow|flaky',
		]);
		assert.equal(splitCommandArgs('cmake --build build && ctest'), null);
		assert.equal(splitCommandArgs('ctest --test-dir "$RUNNER_TEMP/build"'), null);
		const rebuild = cmakeRebuildStep(
			{ shell: 'cmake --build --preset dev --target old', cwd: 'packages/cpp' },
			['afd_tests']
		);
		assert.equal(rebuild.file, 'cmake');
		assert.deepEqual(rebuild.args, ['--build', '--preset', 'dev', '--target', 'afd_tests']);
		assert.equal(ctestNameRegex(['afd_tests']), '^afd_tests$');
		assert.equal(ctestNameRegex(['a.test', 'b_test']), '^(a\\.test|b_test)$');
		const testStep = ctestTargetStep({ shell: 'ctest --preset dev', cwd: 'packages/cpp' }, [
			'afd_tests',
		]);
		assert.equal(testStep.file, 'ctest');
		assert.deepEqual(testStep.args, [
			'--preset',
			'dev',
			'-R',
			'^afd_tests$',
			'--output-on-failure',
		]);
		// Discovered CTest targets do not filter by the target's executable name.
		const discoveredStep = ctestTargetStep({ shell: 'ctest --preset dev' }, [], {
			discovered: true,
		});
		assert.deepEqual(discoveredStep.args, ['--preset', 'dev', '--output-on-failure']);
	});

	it('rewrites CMake configure, build and CTest steps onto fresh proof build directories (#3442)', () => {
		const cppDir = join(repository, 'packages/cpp');
		assert.deepEqual(readCmakePreset(cppDir, 'buildPresets', 'dev'), {
			configurePreset: 'dev',
			configuration: 'Debug',
		});
		assert.deepEqual(readCmakePreset(cppDir, 'testPresets', 'dev'), {
			configurePreset: 'dev',
			configuration: 'Debug',
			noTestsAction: 'error',
		});

		// Preset inheritance, cycle safety and CMakeUserPresets.json override in a synthetic presets dir.
		const presetDir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-presets-')));
		temporary.push(presetDir);
		writeFileSync(
			join(presetDir, 'CMakePresets.json'),
			JSON.stringify({
				version: 6,
				buildPresets: [
					{ name: 'a', inherits: 'b', configuration: 'Release' },
					{ name: 'b', inherits: 'a' },
				],
				testPresets: [
					{ name: 'base', hidden: true, execution: { noTestsAction: 'error' } },
					{ name: 'ci', inherits: ['base'], configuration: 'RelWithDebInfo' },
				],
			})
		);
		writeFileSync(
			join(presetDir, 'CMakeUserPresets.json'),
			JSON.stringify({
				version: 6,
				testPresets: [{ name: 'ci', inherits: ['base'], configuration: 'Debug' }],
			})
		);
		assert.deepEqual(readCmakePreset(presetDir, 'buildPresets', 'a'), { configuration: 'Release' });
		assert.deepEqual(readCmakePreset(presetDir, 'testPresets', 'ci'), {
			configuration: 'Debug',
			noTestsAction: 'error',
		});

		const cfgPreset = cmakeConfigureStep(
			{ shell: 'cmake --preset dev -DAFD_BUILD_BENCHMARKS=ON', cwd: 'packages/cpp' },
			'.afd-proof-base-1234',
			{ extraArgs: ['-DFETCHCONTENT_SOURCE_DIR_DOCTEST=/work/base/_deps/doctest-src'] }
		);
		assert.deepEqual(cfgPreset.args, [
			'--preset',
			'dev',
			'-DAFD_BUILD_BENCHMARKS=ON',
			'-B',
			'.afd-proof-base-1234',
			'-DFETCHCONTENT_SOURCE_DIR_DOCTEST=/work/base/_deps/doctest-src',
		]);

		const cfgExplicit = cmakeConfigureStep(
			{ shell: 'cmake -S . -B build -G Ninja', cwd: 'cpp' },
			'.afd-proof-overlay-1',
			{ extraArgs: ['-DFETCHCONTENT_SOURCE_DIR_DOCTEST=/tmp/base/_deps/doctest-src'] }
		);
		assert.deepEqual(cfgExplicit.args, [
			'-S',
			'.',
			'-G',
			'Ninja',
			'-B',
			'.afd-proof-overlay-1',
			'-DFETCHCONTENT_SOURCE_DIR_DOCTEST=/tmp/base/_deps/doctest-src',
		]);
		// Existing FETCHCONTENT_SOURCE_DIR_<DEP> is preserved rather than duplicated.
		const cfgCustomDeps = cmakeConfigureStep(
			{
				shell: 'cmake -S . -B build -DFETCHCONTENT_SOURCE_DIR_DOCTEST=/custom/src',
				cwd: 'cpp',
			},
			'.afd-proof-overlay-1',
			{ extraArgs: ['-DFETCHCONTENT_SOURCE_DIR_DOCTEST=/tmp/base/_deps/doctest-src'] }
		);
		assert.ok(
			!cfgCustomDeps.args.includes('-DFETCHCONTENT_SOURCE_DIR_DOCTEST=/tmp/base/_deps/doctest-src')
		);
		assert.equal(isCmakeConfigureStep({ shell: 'cmake --build build' }), false);
		assert.equal(isCmakeBuildStep({ shell: 'cmake --build --preset dev' }), true);

		const buildFromPreset = cmakeBuildStep(
			{ shell: 'cmake --build --preset dev', cwd: 'packages/cpp' },
			{ buildDir: '.afd-proof-overlay-1', targets: ['afd_tests'], presetDir: cppDir }
		);
		assert.deepEqual(buildFromPreset.args, [
			'--build',
			'.afd-proof-overlay-1',
			'--config',
			'Debug',
			'--target',
			'afd_tests',
		]);

		const buildFromDir = cmakeBuildStep(
			{ shell: 'cmake --build build --config Release', cwd: 'cpp' },
			{ buildDir: '.afd-proof-base-abcd' }
		);
		assert.deepEqual(buildFromDir.args, ['--build', '.afd-proof-base-abcd', '--config', 'Release']);

		const testFromPreset = ctestTargetStep(
			{ shell: 'ctest --preset dev', cwd: 'packages/cpp' },
			['afd_tests'],
			{ buildDir: '.afd-proof-overlay-1', presetDir: cppDir }
		);
		assert.deepEqual(testFromPreset.baseArgs, [
			'--test-dir',
			'.afd-proof-overlay-1',
			'-C',
			'Debug',
			'--no-tests=error',
		]);
		assert.deepEqual(testFromPreset.args, [
			'--test-dir',
			'.afd-proof-overlay-1',
			'-C',
			'Debug',
			'--no-tests=error',
			'-R',
			'^afd_tests$',
			'--output-on-failure',
		]);

		assert.equal(
			canIsolateCppGroup(
				[
					{ shell: 'cmake --preset dev', cwd: 'packages/cpp', kind: 'build' },
					{ shell: 'cmake --build --preset dev', cwd: 'packages/cpp', kind: 'build' },
				],
				[{ shell: 'ctest --preset dev', cwd: 'packages/cpp', kind: 'test' }],
				'packages/cpp',
				{ worktree: repository }
			),
			true
		);
		// Shell-chained steps or mismatched working directories stay on the fallback path.
		assert.equal(
			canIsolateCppGroup(
				[
					{ shell: 'cmake -S . -B build && echo ok', cwd: 'cpp', kind: 'build' },
					{ shell: 'cmake --build build', cwd: 'cpp', kind: 'build' },
				],
				[{ shell: 'ctest --test-dir build', cwd: 'cpp', kind: 'test' }],
				'cpp'
			),
			false
		);
		assert.equal(
			canIsolateCppGroup(
				[
					{ shell: 'cmake -S . -B build', cwd: 'a', kind: 'build' },
					{ shell: 'cmake --build build', cwd: 'b', kind: 'build' },
				],
				[{ shell: 'ctest --test-dir build', cwd: 'b', kind: 'test' }],
				'b'
			),
			false
		);

		assert.equal(cppBuildEnv({ CMAKE_BUILD_PARALLEL_LEVEL: '3' }).CMAKE_BUILD_PARALLEL_LEVEL, '3');
		const defaulted = Number(cppBuildEnv({}).CMAKE_BUILD_PARALLEL_LEVEL);
		assert.ok(defaulted >= 1 && defaulted <= 8, String(defaulted));
	});

	it('reuses FetchContent sources without sharing FETCHCONTENT_BASE_DIR across builds', async () => {
		const wt = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-fc-')));
		temporary.push(wt);
		mkdirSync(join(wt, 'cpp'), { recursive: true });
		const builds = [
			{ shell: 'cmake -S . -B build', cwd: 'cpp', kind: 'build' },
			{ shell: 'cmake --build build', cwd: 'cpp', kind: 'build' },
		];
		const baseCalls = [];
		const base = await prepareCppBaseline(
			{
				builds,
				worktree: wt,
				groupCwd: 'cpp',
				env: {},
				log: (name) => join(wt, `${name}.log`),
				steps: [],
				worktreeBuild: { cppBases: new Map() },
			},
			{
				runStep: async (step) => {
					baseCalls.push(step);
					const bIdx = step.args.indexOf('-B');
					if (bIdx !== -1) {
						mkdirSync(join(wt, 'cpp', step.args[bIdx + 1], '_deps', 'doctest-src'), {
							recursive: true,
						});
						mkdirSync(join(wt, 'cpp', step.args[bIdx + 1], '_deps', 'doctest-build'), {
							recursive: true,
						});
					}
					return { code: 0 };
				},
				interrupted: () => null,
			}
		);
		assert.equal(base.ok, true);
		assert.ok(
			!baseCalls[0].args.some((arg) => arg.startsWith('-DFETCHCONTENT_BASE_DIR=')),
			baseCalls[0].args.join(' ')
		);

		const overlayCalls = [];
		const failOverlay = await rebuildCppTargets(
			{
				builds,
				jobs: [{ cppTargets: ['afd_tests'] }],
				written: ['cpp/tests/a.cpp'],
				worktree: wt,
				groupCwd: 'cpp',
				env: {},
				log: (name) => join(wt, `${name}.log`),
				steps: [],
				baseDir: base.dir,
				overlayDir: '.afd-proof-overlay-1',
			},
			{
				runStep: async (step) => {
					overlayCalls.push(step);
					return { code: 0 };
				},
				readFailures: async () => ({ tests: [], reasons: [] }),
				botcore: null,
				interrupted: () => null,
			}
		);
		assert.equal(failOverlay, null);
		assert.ok(
			!overlayCalls[0].args.some((arg) => arg.startsWith('-DFETCHCONTENT_BASE_DIR=')),
			overlayCalls[0].args.join(' ')
		);
		const expectedSrc = join(wt, 'cpp', base.dir, '_deps', 'doctest-src').replaceAll('\\', '/');
		assert.ok(
			overlayCalls[0].args.includes(`-DFETCHCONTENT_SOURCE_DIR_DOCTEST=${expectedSrc}`),
			overlayCalls[0].args.join(' ')
		);
		assert.ok(
			!overlayCalls[0].args.some((arg) => arg.includes('doctest-build')),
			overlayCalls[0].args.join(' ')
		);
		assert.deepEqual(cppModule.fetchContentSourceArgs(join(wt, 'cpp', base.dir)), [
			`-DFETCHCONTENT_SOURCE_DIR_DOCTEST=${expectedSrc}`,
		]);

		// When CMakeLists.txt is overlaid, cached FetchContent source overrides are omitted.
		const cmakeCalls = [];
		await rebuildCppTargets(
			{
				builds,
				jobs: [{ cppTargets: ['afd_tests'] }],
				written: ['cpp/CMakeLists.txt'],
				worktree: wt,
				groupCwd: 'cpp',
				env: {},
				log: (name) => join(wt, `${name}.log`),
				steps: [],
				baseDir: base.dir,
				overlayDir: '.afd-proof-overlay-2',
			},
			{
				runStep: async (step) => {
					cmakeCalls.push(step);
					return { code: 0 };
				},
				readFailures: async () => ({ tests: [], reasons: [] }),
				botcore: null,
				interrupted: () => null,
			}
		);
		assert.ok(
			!cmakeCalls[0].args.some((arg) => arg.startsWith('-DFETCHCONTENT_SOURCE_DIR_')),
			cmakeCalls[0].args.join(' ')
		);
	});

	it('rejects isolating C++ groups with multiple CMake configure steps', () => {
		assert.equal(
			canIsolateCppGroup(
				[
					{ shell: 'cmake --preset dev', cwd: 'packages/cpp', kind: 'build' },
					{ shell: 'cmake --build --preset dev', cwd: 'packages/cpp', kind: 'build' },
					{ shell: 'cmake --preset asan', cwd: 'packages/cpp', kind: 'build' },
					{ shell: 'cmake --build --preset asan', cwd: 'packages/cpp', kind: 'build' },
				],
				[{ shell: 'ctest --preset dev', cwd: 'packages/cpp', kind: 'test' }],
				'packages/cpp'
			),
			false
		);
		assert.equal(
			canIsolateCppGroup(
				[
					{ shell: 'cmake -S a -B ba', cwd: 'cpp', kind: 'build' },
					{ shell: 'cmake -S b -B bb', cwd: 'cpp', kind: 'build' },
					{ shell: 'cmake --build ba', cwd: 'cpp', kind: 'build' },
				],
				[{ shell: 'ctest --test-dir ba', cwd: 'cpp', kind: 'test' }],
				'cpp'
			),
			false
		);
	});

	it('preserves omitted cwd in CMake step builders so rebuildCppTargets falls back to groupCwd', async () => {
		assert.equal(
			cmakeConfigureStep({ shell: 'cmake -S . -B build' }, '.afd-proof-base-1').cwd,
			undefined
		);
		assert.equal(
			cmakeBuildStep({ shell: 'cmake --build build' }, { buildDir: '.afd-proof-base-1' }).cwd,
			undefined
		);
		assert.equal(
			ctestTargetStep({ shell: 'ctest --test-dir build' }, ['t'], {
				buildDir: '.afd-proof-base-1',
			}).cwd,
			undefined
		);

		const wt = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-cwd-')));
		temporary.push(wt);
		mkdirSync(join(wt, 'cpp'), { recursive: true });
		const seenCwds = [];
		const failed = await rebuildCppTargets(
			{
				builds: [
					{ shell: 'cmake -S . -B build', kind: 'build' },
					{ shell: 'cmake --build build', kind: 'build' },
				],
				jobs: [{ cppTargets: ['afd_tests'] }],
				written: ['cpp/tests/a.cpp'],
				worktree: wt,
				groupCwd: 'cpp',
				env: {},
				log: (name) => join(wt, `${name}.log`),
				steps: [],
				overlayDir: '.afd-proof-overlay-1',
			},
			{
				runStep: async (_step, opts) => {
					seenCwds.push(opts.cwd);
					return { code: 0 };
				},
				readFailures: async () => ({ tests: [], reasons: [] }),
				botcore: null,
				interrupted: () => null,
			}
		);
		assert.equal(failed, null);
		assert.deepEqual(seenCwds, [join(wt, 'cpp'), join(wt, 'cpp')]);
	});

	it('honors earlier-wins inherits precedence and diamond inheritance in readCmakePreset', () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-inherits-')));
		temporary.push(dir);
		writeFileSync(
			join(dir, 'CMakePresets.json'),
			JSON.stringify({
				version: 6,
				buildPresets: [
					{ name: 'first', hidden: true, configuration: 'Debug' },
					{ name: 'second', hidden: true, configuration: 'Release' },
					{ name: 'both', inherits: ['first', 'second'] },
					{ name: 'common', hidden: true, configuration: 'Common' },
					{ name: 'left', hidden: true, inherits: ['common'] },
					{ name: 'right', hidden: true, inherits: ['common'], configuration: 'Right' },
					{ name: 'diamond', inherits: ['left', 'right'] },
				],
			})
		);
		assert.equal(readCmakePreset(dir, 'buildPresets', 'both').configuration, 'Debug');
		assert.equal(readCmakePreset(dir, 'buildPresets', 'diamond').configuration, 'Common');
	});

	it('inserts --config and --target before the -- native-tool separator in cmakeBuildStep', () => {
		const cppDir = join(repository, 'packages/cpp');
		const step = cmakeBuildStep(
			{ shell: 'cmake --build --preset dev -- -k -t foo', cwd: 'packages/cpp' },
			{ buildDir: '.afd-proof-overlay-1', targets: ['afd_tests'], presetDir: cppDir }
		);
		assert.deepEqual(step.args, [
			'--build',
			'.afd-proof-overlay-1',
			'--config',
			'Debug',
			'--target',
			'afd_tests',
			'--',
			'-k',
			'-t',
			'foo',
		]);
	});

	it('keeps settled C++ group results when overlay cleanup fails in runCppGroup', async () => {
		const wt = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-cleanup-')));
		temporary.push(wt);
		const projectDir = join(wt, 'cpp');
		mkdirSync(projectDir, { recursive: true });
		const logDir = join(wt, 'logs');
		mkdirSync(logDir, { recursive: true });
		let holder = null;
		let chmodLocked = false;
		const settled = [];
		const warnings = [];
		const job = {
			cpp: { target: 'fixture_tests', targets: ['fixture_tests'], ctests: ['fixture_tests'] },
			cppTargets: ['fixture_tests'],
			cppCtests: ['fixture_tests'],
			cppDiscovered: false,
			cppCases: [{ target: 'fixture_tests', path: 'cpp/tests/a.cpp', name: 'adds two' }],
		};
		try {
			await runCppGroup(
				{
					builds: [
						{ shell: 'cmake -S . -B build', cwd: 'cpp', kind: 'build' },
						{ shell: 'cmake --build build', cwd: 'cpp', kind: 'build' },
					],
					rest: [{ shell: 'ctest --test-dir build', cwd: 'cpp', kind: 'test' }],
					jobs: [job],
					written: ['cpp/tests/a.cpp'],
					worktree: wt,
					groupCwd: 'cpp',
					env: {},
					log: (name) => join(logDir, `${name}.log`),
					steps: [],
					baseDir: '.afd-proof-base-12345678',
					groupIndex: 1,
				},
				{
					runStep: async (step, opts) => {
						if (step.kind === 'test') {
							writeFileSync(
								opts.log,
								'1: cpp/tests/a.cpp(10):\n1: TEST CASE:  adds two\n1: cpp/tests/a.cpp(11): ERROR: CHECK(false)\n1: [doctest] Status: FAILURE!\n'
							);
							const overlayPath = join(projectDir, '.afd-proof-overlay-1');
							if (process.platform === 'win32') {
								// An open file handle does not stop the removal on Windows (Node opens files
								// with share-delete, #3894); a process whose working directory is the folder does.
								// Wait for the child to report in: 'spawn' fires before it holds the folder.
								const child = spawn(
									process.execPath,
									['-e', "process.stdout.write('ready'); setInterval(() => {}, 1e9)"],
									{ cwd: overlayPath, stdio: ['ignore', 'pipe', 'ignore'] }
								);
								holder = {
									child,
									gone: new Promise((resolve) => {
										child.once('exit', resolve);
										child.once('error', resolve);
									}),
								};
								await new Promise((resolve, reject) => {
									child.stdout.once('data', resolve);
									child.once('error', reject);
									child.once('exit', () => reject(new Error('the folder holder exited early')));
								});
							} else if (process.getuid?.() !== 0) {
								chmodSync(projectDir, 0o555);
								chmodLocked = true;
							}
							return { code: 1 };
						}
						return { code: 0 };
					},
					readFailures: async () => ({ tests: [], reasons: [] }),
					botcore: null,
					interrupted: () => null,
					settle: (_job, result) => settled.push(result),
					notRun: () => ({ result: 'failed-otherwise', why: 'not run' }),
					err: (msg) => warnings.push(msg),
				}
			);
			assert.equal(settled.length, 1);
			assert.equal(settled[0].result, 'failed-as-expected');
			if (holder !== null || chmodLocked) {
				assert.ok(
					warnings.some((msg) => msg.includes('.afd-proof-overlay-1')),
					warnings.join('\n')
				);
			}
		} finally {
			if (holder !== null) {
				const { child, gone } = holder;
				if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
					child.kill();
					await gone;
				}
			}
			if (chmodLocked) chmodSync(projectDir, 0o755);
		}
	});

	it('marks proof build folders gitignored so git status stays clean', async () => {
		const repo = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-gitignore-')));
		temporary.push(repo);
		const git = gitIn(repo);
		git(['init', '--quiet', '--initial-branch', 'work']);
		git(['config', 'user.name', 'Fixture']);
		git(['config', 'user.email', 'fixture@example.invalid']);
		git(['config', 'commit.gpgsign', 'false']);
		mkdirSync(join(repo, 'cpp'), { recursive: true });
		writeFileSync(join(repo, 'cpp/CMakeLists.txt'), 'project(x)\n');
		git(['add', '.']);
		git(['commit', '--quiet', '-m', 'init']);

		const base = await prepareCppBaseline(
			{
				builds: [
					{ shell: 'cmake -S . -B build', cwd: 'cpp', kind: 'build' },
					{ shell: 'cmake --build build', cwd: 'cpp', kind: 'build' },
				],
				worktree: repo,
				groupCwd: 'cpp',
				env: {},
				log: (name) => join(tmpdir(), `afd-cpp-gi-${name}.log`),
				steps: [],
				worktreeBuild: { cppBases: new Map() },
			},
			{
				runStep: async (step) => {
					const bIdx = step.args.indexOf('-B');
					if (bIdx !== -1) {
						const outDir = join(repo, 'cpp', step.args[bIdx + 1]);
						mkdirSync(outDir, { recursive: true });
						writeFileSync(join(outDir, 'compile_commands.json'), '[]');
					}
					return { code: 0 };
				},
				interrupted: () => null,
			}
		);
		assert.equal(base.ok, true);
		const ignoreFile = join(repo, 'cpp', base.dir, '.gitignore');
		assert.equal(existsSync(ignoreFile), true, 'proof build folder must contain .gitignore');
		assert.equal(readFileSync(ignoreFile, 'utf8'), '*\n');
		assert.equal(git(['status', '--porcelain']), '');
	});

	it('rejects multi-line commands and mismatched build or test directories in canIsolateCppGroup', () => {
		assert.equal(splitCommandArgs('cmake -S . -B build\ncmake --build build'), null);
		assert.equal(
			canIsolateCppGroup(
				[
					{ shell: 'cmake -S . -B build\ncmake --build build', cwd: 'cpp', kind: 'build' },
					{ shell: 'cmake --build build', cwd: 'cpp', kind: 'build' },
				],
				[{ shell: 'ctest --test-dir build', cwd: 'cpp', kind: 'test' }],
				'cpp'
			),
			false
		);
		assert.equal(
			canIsolateCppGroup(
				[
					{ shell: 'cmake -S . -B build', cwd: 'cpp', kind: 'build' },
					{ shell: 'cmake --build build', cwd: 'cpp', kind: 'build' },
				],
				[{ shell: 'ctest --test-dir build/tests', cwd: 'cpp', kind: 'test' }],
				'cpp'
			),
			false
		);
		assert.equal(
			canIsolateCppGroup(
				[
					{ shell: 'cmake -S . -B build', cwd: 'cpp', kind: 'build' },
					{ shell: 'cmake --build other', cwd: 'cpp', kind: 'build' },
				],
				[{ shell: 'ctest --test-dir build', cwd: 'cpp', kind: 'test' }],
				'cpp'
			),
			false
		);
	});

	it('falls back when CMakePresets.json uses include', () => {
		const wt = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-include-')));
		temporary.push(wt);
		mkdirSync(join(wt, 'cpp'), { recursive: true });
		writeFileSync(
			join(wt, 'cpp', 'CMakePresets.json'),
			JSON.stringify({
				version: 6,
				include: ['other.json'],
				buildPresets: [{ name: 'dev', configurePreset: 'dev', configuration: 'Debug' }],
				testPresets: [{ name: 'dev', configurePreset: 'dev', configuration: 'Debug' }],
			})
		);
		assert.ok(
			readCmakePreset(join(wt, 'cpp'), 'buildPresets', 'dev').unsupported?.includes('include')
		);
		assert.equal(
			canIsolateCppGroup(
				[
					{ shell: 'cmake --preset dev', cwd: 'cpp', kind: 'build' },
					{ shell: 'cmake --build --preset dev', cwd: 'cpp', kind: 'build' },
				],
				[{ shell: 'ctest --preset dev', cwd: 'cpp', kind: 'test' }],
				'cpp',
				{ worktree: wt }
			),
			false
		);
	});

	it('falls back when a CMake preset uses fields dropped by redirection', () => {
		const checkPreset = (presets, expectedField) => {
			const wt = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-unsupported-')));
			temporary.push(wt);
			mkdirSync(join(wt, 'cpp'), { recursive: true });
			writeFileSync(
				join(wt, 'cpp', 'CMakePresets.json'),
				JSON.stringify({ version: 6, ...presets })
			);
			const isolated = canIsolateCppGroup(
				[
					{ shell: 'cmake --preset dev', cwd: 'cpp', kind: 'build' },
					{ shell: 'cmake --build --preset dev', cwd: 'cpp', kind: 'build' },
				],
				[{ shell: 'ctest --preset dev', cwd: 'cpp', kind: 'test' }],
				'cpp',
				{ worktree: wt }
			);
			if (expectedField) {
				assert.equal(isolated, false, `expected fallback for ${expectedField}`);
			} else {
				assert.equal(isolated, true, 'expected isolation when no unsupported fields are active');
			}
		};

		checkPreset(
			{
				buildPresets: [{ name: 'dev', configurePreset: 'dev', targets: ['only_one'] }],
				testPresets: [{ name: 'dev', configurePreset: 'dev' }],
			},
			'targets'
		);
		checkPreset(
			{
				buildPresets: [{ name: 'dev', configurePreset: 'dev', environment: { FOO: '1' } }],
				testPresets: [{ name: 'dev', configurePreset: 'dev' }],
			},
			'build.environment'
		);
		checkPreset(
			{
				buildPresets: [{ name: 'dev', configurePreset: 'dev', nativeToolOptions: ['-k'] }],
				testPresets: [{ name: 'dev', configurePreset: 'dev' }],
			},
			'nativeToolOptions'
		);
		checkPreset(
			{
				buildPresets: [{ name: 'dev', configurePreset: 'dev' }],
				testPresets: [{ name: 'dev', configurePreset: 'dev', environment: { BAR: '2' } }],
			},
			'test.environment'
		);
		checkPreset(
			{
				buildPresets: [{ name: 'dev', configurePreset: 'dev' }],
				testPresets: [
					{ name: 'dev', configurePreset: 'dev', filter: { include: { label: 'fast' } } },
				],
			},
			'filter'
		);
		checkPreset(
			{
				configurePresets: [{ name: 'dev', environment: { CC: 'clang' } }],
				buildPresets: [{ name: 'dev', configurePreset: 'dev' }],
				testPresets: [{ name: 'dev', configurePreset: 'dev' }],
			},
			'configurePreset.environment'
		);
		// Opting out of inherited configure environment keeps isolation available.
		checkPreset(
			{
				configurePresets: [{ name: 'dev', environment: { CC: 'clang' } }],
				buildPresets: [{ name: 'dev', configurePreset: 'dev', inheritConfigureEnvironment: false }],
				testPresets: [{ name: 'dev', configurePreset: 'dev', inheritConfigureEnvironment: false }],
			},
			null
		);
		// Build preset targeting a different configurePreset falls back.
		checkPreset(
			{
				buildPresets: [{ name: 'dev', configurePreset: 'other' }],
				testPresets: [{ name: 'dev', configurePreset: 'dev' }],
			},
			'configurePreset mismatch'
		);
	});

	it('shallow-merges nested execution, environment and filter across multiple inherits parents', () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-nested-inherits-')));
		temporary.push(dir);
		writeFileSync(
			join(dir, 'CMakePresets.json'),
			JSON.stringify({
				version: 6,
				testPresets: [
					{ name: 'early', hidden: true, execution: { jobs: 2 }, environment: {} },
					{
						name: 'late',
						hidden: true,
						execution: { noTestsAction: 'error' },
						environment: { SECRET: '1' },
					},
					{ name: 'combined', inherits: ['early', 'late'] },
				],
			})
		);
		const resolved = readCmakePreset(dir, 'testPresets', 'combined');
		assert.equal(resolved.noTestsAction, 'error');
		assert.ok(resolved.unsupported?.includes('environment'));
	});

	it('treats CMakeUserPresets.json as a CMake change and falls back on malformed CMakePresets.json', async () => {
		const wt = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-user-presets-')));
		temporary.push(wt);
		mkdirSync(join(wt, 'cpp', '.afd-proof-base-1', '_deps', 'doctest-src'), { recursive: true });
		const calls = [];
		await rebuildCppTargets(
			{
				builds: [
					{ shell: 'cmake -S . -B build', cwd: 'cpp', kind: 'build' },
					{ shell: 'cmake --build build', cwd: 'cpp', kind: 'build' },
				],
				jobs: [{ cppTargets: ['afd_tests'] }],
				written: ['cpp/CMakeUserPresets.json'],
				worktree: wt,
				groupCwd: 'cpp',
				env: {},
				log: (name) => join(wt, `${name}.log`),
				steps: [],
				baseDir: '.afd-proof-base-1',
				overlayDir: '.afd-proof-overlay-1',
			},
			{
				runStep: async (step) => {
					calls.push(step);
					return { code: 0 };
				},
				readFailures: async () => ({ tests: [], reasons: [] }),
				botcore: null,
				interrupted: () => null,
			}
		);
		assert.ok(
			!calls[0].args.some((arg) => arg.startsWith('-DFETCHCONTENT_SOURCE_DIR_')),
			calls[0].args.join(' ')
		);

		writeFileSync(join(wt, 'cpp', 'CMakePresets.json'), '{ invalid json');
		assert.ok(
			readCmakePreset(join(wt, 'cpp'), 'buildPresets', 'dev').unsupported?.includes('invalid-json')
		);
		assert.equal(
			canIsolateCppGroup(
				[
					{ shell: 'cmake --preset dev', cwd: 'cpp', kind: 'build' },
					{ shell: 'cmake --build --preset dev', cwd: 'cpp', kind: 'build' },
				],
				[{ shell: 'ctest --preset dev', cwd: 'cpp', kind: 'test' }],
				'cpp',
				{ worktree: wt }
			),
			false
		);
	});
});

// ---------------------------------------------------------------------------------------------
// Output parsing and failure classification.

// #3665: a C++ step stopped at prove's time limit is neither a pass nor a catch.
describe('C++ steps stopped at the time limit', () => {
	// The step's log is written, as runStep writes it, so the code reads what it would.
	const logs = mkdtempSync(join(tmpdir(), 'afd-cpp-stopped-'));
	after(() => rmSync(logs, { recursive: true, force: true }));
	const stopped = async (_step, { log }) => {
		writeFileSync(log, '');
		return { code: null, timedOut: 2 };
	};
	const never = () => {
		throw new Error('nothing is read from a stopped step');
	};
	const io = { runStep: stopped, readFailures: never, botcore: never, interrupted: () => null };

	it('reads a rebuild that did not finish as could-not-replay', async () => {
		const result = await rebuildCppTargets(
			{
				builds: [{ label: 'cmake --build build', shell: 'cmake --build build', kind: 'build' }],
				jobs: [{ cppTargets: ['afd_tests'] }],
				written: ['tests/a_test.cpp'],
				worktree: '.',
				groupCwd: '',
				env: {},
				log: (name) => join(logs, name),
				steps: [],
			},
			io
		);
		assert.equal(result.result, 'could-not-replay');
		assert.match(result.why, /did not finish within 2s and was stopped/);
	});

	it('reads a ctest step that did not finish as timed-out', async () => {
		const job = { cpp: { framework: 'doctest' }, cppCtests: ['afd_tests'], cppCases: [] };
		const pending = new Set([job]);
		const settled = [];
		await runCppTestStep(
			{
				step: { label: 'ctest --test-dir build', shell: 'ctest --test-dir build', kind: 'test' },
				stepIndex: 0,
				moreCtest: false,
				pending,
				worktree: '.',
				groupCwd: '',
				env: {},
				log: (name) => join(logs, name),
				steps: [],
			},
			{ ...io, settle: (entry, result) => settled.push([entry, result]) }
		);
		assert.equal(settled.length, 1);
		assert.equal(settled[0][1].result, 'timed-out');
		assert.equal(pending.size, 0);
	});
});

describe('C++ output parsing and classification', () => {
	it('parses doctest failures and ignores MESSAGE/WARNING and allowed-to-fail blocks', () => {
		const log = `
1: [doctest] doctest version is "2.5.3"
1: ===============================================================================
1: packages/cpp/tests/smoke_test.cpp(10):
1: TEST CASE:  just a warning
1:
1: packages/cpp/tests/smoke_test.cpp(11): WARNING: ERROR: CHECK( 1 == 2 )
1: ===============================================================================
1: packages/cpp/tests/smoke_test.cpp(20):
1: TEST CASE:  logs error text
1:
1: packages/cpp/tests/smoke_test.cpp(21): MESSAGE: ERROR: expected validation failure
1: ===============================================================================
1: packages/cpp/tests/smoke_test.cpp(30):
1: TEST CASE:  may fail case
1:
1: packages/cpp/tests/smoke_test.cpp(31): ERROR: CHECK( false ) is NOT correct!
1: Allowed to fail so marking it as not failed
1: ===============================================================================
1: packages/cpp/tests/command_test.cpp(42):
1: TEST CASE:  adds two numbers
1:   SUBCASE:  positive inputs
1:
1: packages/cpp/tests/command_test.cpp(45): ERROR: CHECK( add(1, 2) == 3 ) is NOT correct!
1:   values: CHECK( -1 == 3 )
1: ===============================================================================
1: [doctest] test cases: 4 | 3 passed | 1 failed | 0 skipped
1: [doctest] Status: FAILURE!
`;
		assert.deepEqual([...cppFailedCases(log)], ['adds two numbers']);
		assert.deepEqual(cppFailureEntries(log), [
			{ name: 'adds two numbers', file: 'packages/cpp/tests/command_test.cpp' },
		]);
		assert.equal(cppRunCompleted(log), true);
	});

	it('parses Catch2 (with SECTIONs), GoogleTest (with TEST_P) and ANSI active listings', () => {
		const catchLog = `
-------------------------------------------------------------------------------
catch case fails
  nested section
    leaf section
-------------------------------------------------------------------------------
tests/a.cpp:10
...............................................................................

tests/a.cpp:12: FAILED:
  REQUIRE( 1 == 2 )
test cases: 1 | 0 passed | 1 failed
`;
		assert.deepEqual([...cppFailedCases(catchLog)], ['catch case fails']);
		assert.deepEqual(cppFailureEntries(catchLog), [
			{ name: 'catch case fails', file: 'tests/a.cpp' },
		]);
		assert.equal(cppRunCompleted(catchLog), true);

		const gtestLog = `
[  FAILED  ] MathSuite.AddsTwo (0 ms)
[  FAILED  ] Inst/ParamFixture.HandlesValue/0, where GetParam() = -1 (0 ms)
[==========] 2 tests from 2 test suites ran.
[  FAILED  ] 2 tests, listed below:
[  FAILED  ] MathSuite.AddsTwo
[  FAILED  ] Inst/ParamFixture.HandlesValue/0, where GetParam() = -1
`;
		assert.deepEqual(
			[...cppFailedCases(gtestLog)],
			['MathSuite.AddsTwo', 'Inst/ParamFixture.HandlesValue/0']
		);
		assert.equal(cppRunCompleted(gtestLog), true);

		assert.deepEqual(
			[...cppFailedCases('', { readerTests: ['ctest: discovered case'], discovered: true })],
			['discovered case']
		);

		const esc = String.fromCharCode(0x1b);
		assert.deepEqual(
			[
				...parseListedCppCases(
					`${esc}[36m[doctest]${esc}[0m listing all test case names\n${esc}[33m===============================================================================${esc}[0m\ncase a\ncase b\n===============================================================================\n[doctest] unskipped test cases passing the current filters: 2\n`
				),
			],
			['case a', 'case b']
		);
		assert.deepEqual(
			[
				...parseListedCppCases(
					'All available test cases:\n  catch one\n    [tag]\n  catch two\n2 test cases\n'
				),
			],
			['catch one', 'catch two']
		);
		assert.deepEqual(
			[
				...parseListedCppCases(
					'MathSuite.\n  AddsTwo\nInst/ParamFixture.\n  HandlesValue/0  # GetParam() = 1\n'
				),
			],
			['MathSuite.AddsTwo', 'Inst/ParamFixture.HandlesValue/0']
		);
	});

	it('matches plain, scenario, template, TEST_P and file-scoped cases and classifies every outcome', () => {
		assert.ok(cppCaseMatches('Scenario: signs in', { name: 'signs in', scenario: true }));
		assert.ok(cppCaseMatches('templated<int>', { name: 'templated', template: true }));
		assert.ok(!cppCaseMatches('other', { name: 'templated', template: true }));
		assert.ok(
			cppCaseMatches('Inst/ParamFixture.HandlesValue/0', {
				name: 'ParamFixture.HandlesValue',
				parameterized: true,
			})
		);
		// File-scoped matching rejects a same-named failure from another file.
		assert.ok(
			cppCaseMatches(
				'adds two',
				{ name: 'adds two', path: 'packages/cpp/tests/command_test.cpp' },
				{ file: '/worktree/packages/cpp/tests/command_test.cpp' }
			)
		);
		assert.ok(
			!cppCaseMatches(
				'adds two',
				{ name: 'adds two', path: 'packages/cpp/tests/command_test.cpp' },
				{ file: '/worktree/packages/cpp/tests/other_test.cpp' }
			)
		);

		const job = {
			cppCases: [
				{
					target: 'afd_tests',
					path: 'packages/cpp/tests/command_test.cpp',
					name: 'adds two',
					template: false,
					scenario: false,
				},
			],
		};
		// A passing CTest exit (code 0) must never return failed-as-expected, even with failedCases.
		assert.equal(
			classifyCppResult(job, {
				failedCases: [{ name: 'adds two', file: 'packages/cpp/tests/command_test.cpp' }],
				completed: true,
				activeCases: new Set(['adds two']),
				passedExit: true,
			}).result,
			'passed-without-the-change'
		);
		// Same-named failure in a different file does not prove this finding's file.
		assert.equal(
			classifyCppResult(job, {
				failedCases: [{ name: 'adds two', file: 'packages/cpp/tests/other_test.cpp' }],
				completed: true,
				activeCases: new Set(['adds two']),
				passedExit: false,
			}).result,
			'passed-without-the-change'
		);
		assert.deepEqual(
			classifyCppResult(job, {
				failedCases: [{ name: 'adds two', file: 'packages/cpp/tests/command_test.cpp' }],
				completed: true,
				activeCases: new Set(),
				passedExit: false,
			}),
			{ result: 'failed-as-expected', cases: ['afd_tests: adds two'] }
		);
		// Pre-existing failure while added case passes -> passed-without-the-change.
		assert.equal(
			classifyCppResult(job, {
				failedCases: new Set(['old case']),
				completed: true,
				activeCases: new Set(['old case', 'adds two']),
				passedExit: false,
			}).result,
			'passed-without-the-change'
		);
		// Binary crashed before finishing -> failed-otherwise.
		assert.equal(
			classifyCppResult(job, {
				failedCases: new Set(['old case']),
				completed: false,
				activeCases: new Set(['old case', 'adds two']),
				passedExit: false,
			}).result,
			'failed-otherwise'
		);
		// Added case skipped / compiled out -> failed-otherwise.
		assert.match(
			classifyCppResult(job, {
				failedCases: new Set(),
				completed: true,
				activeCases: new Set(['old case']),
				passedExit: true,
			}).why,
			/did not run \(adds two\)/
		);
		// Clean pass with added case active -> passed-without-the-change.
		assert.deepEqual(
			classifyCppResult(job, {
				failedCases: new Set(),
				completed: true,
				activeCases: new Set(['old case', 'adds two']),
				passedExit: true,
			}),
			{
				result: 'passed-without-the-change',
				why: 'the check passed on the reviewed state',
				cases: ['afd_tests: adds two'],
			}
		);
		// Disk full -> failed-otherwise.
		assert.deepEqual(
			classifyCppResult(job, {
				failedCases: new Set(),
				completed: false,
				activeCases: new Set(),
				reader: { tests: [], reasons: ['the disk is full: ENOSPC'] },
				passedExit: false,
			}),
			{ result: 'failed-otherwise', why: 'the disk is full' }
		);
	});

	it('recognizes CTest 4.x summaries and reports unreadable ctest JSON plainly (#3394)', () => {
		assert.equal(cppRunCompleted('100% tests passed out of 1\n', { discovered: true }), true);
		assert.equal(
			cppRunCompleted('100% tests passed, 0 tests failed out of 1\n', { discovered: true }),
			true
		);
		assert.equal(
			cppRunCompleted('50% tests passed, 1 tests failed out of 2\n', { discovered: true }),
			true
		);
		assert.equal(cppRunCompleted('100% tests passed out of 1\n', { discovered: false }), false);

		assert.match(parseCtestJson('not json').error, /returned no JSON/);
		assert.match(parseCtestJson('{}').error, /unrecognized format \(missing tests array\)/);
		assert.match(
			parseCtestJson('{"tests":[{"name":"a","command":[]}]}').error,
			/no runnable test command/
		);
		assert.match(
			parseCtestJson('{"tests":[{"command":["/bin/t"]}]}', { discovered: true }).error,
			/listed tests with no names/
		);
		const valid = parseCtestJson(
			JSON.stringify({
				kind: 'ctestInfo',
				version: { major: 1, minor: 0 },
				tests: [
					{
						name: 'disabled_case',
						command: ['/bin/t'],
						properties: [{ name: 'DISABLED', value: true }],
					},
					{ name: 'active_case', command: ['/bin/t', '--flag'], properties: [] },
				],
			})
		);
		assert.equal(valid.error, null);
		assert.deepEqual(
			valid.tests.map((entry) => entry.name),
			['active_case']
		);

		const sampleJob = {
			cppCases: [{ target: 'afd_tests', path: 't.cpp', name: 'adds two' }],
		};
		const badJsonRes = classifyCppResult(sampleJob, {
			failedCases: [],
			completed: true,
			activeCases: new Set(),
			activeError: parseCtestJson('not json').error,
			passedExit: true,
		});
		assert.equal(badJsonRes.result, 'failed-otherwise');
		assert.match(badJsonRes.why, /could not confirm the added cases ran.*returned no JSON/);
	});

	it('treats empty or all-DISABLED ctest JSON lists as no active cases without error (#3394)', () => {
		assert.deepEqual(parseCtestJson('{"tests":[]}'), { tests: [], error: null });
		assert.deepEqual(
			parseCtestJson(
				JSON.stringify({
					tests: [{ name: 'only_disabled', properties: [{ name: 'DISABLED', value: true }] }],
				})
			),
			{ tests: [], error: null }
		);
		const sampleJob = {
			cppCases: [{ target: 'afd_tests', path: 't.cpp', name: 'adds two' }],
		};
		const emptyTestsRes = classifyCppResult(sampleJob, {
			failedCases: [],
			completed: true,
			activeCases: new Set(),
			activeError: parseCtestJson('{"tests":[]}').error,
			passedExit: true,
		});
		assert.equal(emptyTestsRes.result, 'failed-otherwise');
		assert.match(emptyTestsRes.why, /the added cases did not run \(adds two\)/);
	});

	it('advances overlaid file mtimes past the build second for 1-second Make tools (#3394)', async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-mtime-')));
		temporary.push(dir);
		const file = join(dir, 'test.cpp');
		writeFileSync(file, '// v1\n');
		const baseSec = 1_700_000_100;
		const sameSecStamp = new Date(baseSec * 1000 + 200);
		utimesSync(file, sameSecStamp, sameSecStamp);

		// Same integer second as the build -> waits for next second and advances mtime.
		const slept = [];
		let clock = baseSec * 1000 + 400;
		await ensureNewerMtimes(dir, ['test.cpp'], baseSec * 1000 + 350, {
			now: () => clock,
			sleep: async (ms) => {
				slept.push(ms);
				clock += ms;
			},
		});
		assert.equal(slept.length, 1);
		assert.ok(slept[0] > 0 && slept[0] <= 1200, `unexpected wait: ${slept[0]}`);
		assert.ok(
			Math.floor(statSync(file).mtimeMs / 1000) >= baseSec + 1,
			'mtime must move to a strictly later whole second'
		);

		// Already in a strictly later second -> no wait and no touch.
		const sleptAgain = [];
		await ensureNewerMtimes(dir, ['test.cpp'], baseSec * 1000 + 900, {
			now: () => (baseSec + 2) * 1000,
			sleep: async (ms) => {
				sleptAgain.push(ms);
			},
		});
		assert.deepEqual(sleptAgain, []);

		// Backward clock jump -> does not hang sleeping, still advances mtime past sinceMs.
		utimesSync(file, sameSecStamp, sameSecStamp);
		const sleptBack = [];
		await ensureNewerMtimes(dir, ['test.cpp'], baseSec * 1000 + 500, {
			now: () => (baseSec - 60) * 1000,
			sleep: async (ms) => {
				sleptBack.push(ms);
			},
		});
		assert.deepEqual(sleptBack, []);
		assert.ok(Math.floor(statSync(file).mtimeMs / 1000) >= baseSec + 1);

		// Interruption during wait propagates immediately.
		utimesSync(file, sameSecStamp, sameSecStamp);
		const sig = new Error('interrupted');
		await assert.rejects(
			ensureNewerMtimes(dir, ['test.cpp'], baseSec * 1000 + 350, {
				now: () => baseSec * 1000 + 400,
				sleep: async () => {},
				interrupted: () => sig,
			}),
			sig
		);
	});
});

// ---------------------------------------------------------------------------------------------
// End-to-end C++ proof in a real CMake + CTest fixture repository.

/** Minimal offline header implementing doctest's TEST_CASE macro, --list-test-cases and output format. */
const MINI_DOCTEST_H = `#pragma once
#include <cstring>
#include <iostream>
#include <string>
#include <vector>

struct MiniCase {
    const char* name;
    const char* file;
    int line;
    void (*fn)(int&);
};
inline std::vector<MiniCase>& mini_cases() {
    static std::vector<MiniCase> cases;
    return cases;
}
struct MiniReg {
    MiniReg(const char* name, const char* file, int line, void (*fn)(int&)) {
        mini_cases().push_back({name, file, line, fn});
    }
};
#define MINI_JOIN2(a, b) a##b
#define MINI_JOIN(a, b) MINI_JOIN2(a, b)
#define TEST_CASE(name) \\
    static void MINI_JOIN(mini_fn_, __LINE__)(int& mini_fails); \\
    static MiniReg MINI_JOIN(mini_reg_, __LINE__)(name, __FILE__, __LINE__, MINI_JOIN(mini_fn_, __LINE__)); \\
    static void MINI_JOIN(mini_fn_, __LINE__)(int& mini_fails)
#define CHECK(expr) \\
    do { \\
        if (!(expr)) { \\
            mini_fails++; \\
            std::cout << __FILE__ << "(" << __LINE__ << "): ERROR: CHECK( " #expr " ) is NOT correct!\\n"; \\
        } \\
    } while (0)
`;

const MINI_MAIN_CPP = `#include "mini_doctest.h"

int main(int argc, char** argv) {
    for (int i = 1; i < argc; ++i) {
        if (std::strcmp(argv[i], "--list-test-cases") == 0) {
            std::cout << "[doctest] listing all test case names\\n";
            std::cout << "===============================================================================\\n";
            for (const auto& c : mini_cases()) std::cout << c.name << "\\n";
            std::cout << "===============================================================================\\n";
            std::cout << "[doctest] unskipped test cases passing the current filters: " << mini_cases().size() << "\\n";
            return 0;
        }
    }
    int failed = 0;
    for (const auto& c : mini_cases()) {
        int fails = 0;
        std::cout << "===============================================================================\\n";
        std::cout << c.file << "(" << c.line << "):\\nTEST CASE:  " << c.name << "\\n\\n";
        c.fn(fails);
        if (fails > 0) failed++;
    }
    std::cout << "===============================================================================\\n";
    std::cout << "[doctest] test cases: " << mini_cases().size()
              << " | " << (mini_cases().size() - failed) << " passed | " << failed << " failed | 0 skipped\\n";
    std::cout << "[doctest] Status: " << (failed == 0 ? "SUCCESS!" : "FAILURE!") << "\\n";
    return failed == 0 ? 0 : 1;
}
`;

function fakeBotcoreWithReader(root) {
	const envDir = join(tmpdir(), `afd-cpp-botcore-env-${process.pid}`);
	temporary.push(envDir);
	const real = botcoreFrom(repository, envDir);
	return async (args, options = {}) => {
		if (args[0] === 'disk-remove-proof') {
			if (args[1] === '--repo')
				return {
					code: 0,
					stdout: JSON.stringify({ success: true, data: { removed: [], kept: [] } }),
				};
			gitIn(root)(['worktree', 'remove', '--force', '--force', args[1]]);
			return {
				code: 0,
				stdout: JSON.stringify({ success: true, data: { removed: [{ path: args[1] }] } }),
			};
		}
		if (args[0] === 'failing-tests-read') return real(args, options);
		throw new Error(`unexpected Botcore call ${args.join(' ')}`);
	};
}

/**
 * A `make` that sees whole-second timestamps, as macOS's /usr/bin/make (GNU Make 3.81) does: it
 * rounds every file under the CMake project (the build folder's parent) down to its second, runs
 * the real make, then stamps what that build wrote with the time it ended. The stamp puts the
 * objects in the second a write straight after the build lands in, so a Linux runner's make 4.x
 * trusts that write on nearly every run, not only when the compile and the write share a second.
 */
function wholeSecondMake() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-make-')));
	temporary.push(dir);
	const stamp = join(dir, 'stamp.mjs');
	writeFileSync(
		stamp,
		`import { lstatSync, readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
const [mode, root, since] = process.argv.slice(2);
const end = Date.now() / 1000;
const walk = (dir) => {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === '.git') continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) walk(path);
		else if (entry.isFile()) {
			const stat = lstatSync(path);
			if (mode === 'round') utimesSync(path, stat.atime, Math.floor(stat.mtimeMs / 1000));
			else if (stat.mtimeMs >= Number(since)) utimesSync(path, stat.atime, end);
		}
	}
};
walk(root);
`
	);
	const node = JSON.stringify(process.execPath);
	const make = join(dir, 'make');
	writeFileSync(
		make,
		[
			'#!/bin/sh',
			'root="$(pwd)/.."',
			`since=$(${node} -p 'Date.now()')`,
			`${node} ${JSON.stringify(stamp)} round "$root" || exit 1`,
			'make "$@"',
			'code=$?',
			`${node} ${JSON.stringify(stamp)} stamp "$root" "$since" || exit 1`,
			'exit $code',
			'',
		].join('\n')
	);
	chmodSync(make, 0o755);
	return make;
}

function cppFixture({ make = null } = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-prove-')));
	temporary.push(root);
	const configure = make
		? `cmake -S . -B build -G "Unix Makefiles" -DCMAKE_MAKE_PROGRAM="${make}"`
		: 'cmake -S . -B build';
	const git = gitIn(root);
	git(['init', '--quiet', '--initial-branch', 'work']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	git(['config', 'commit.gpgsign', 'false']);
	git(['remote', 'add', 'origin', 'https://github.com/fixture/repo.git']);
	mkdirSync(join(root, 'cpp/tests'), { recursive: true });
	mkdirSync(join(root, '.github/workflows'), { recursive: true });
	mkdirSync(join(root, 'scripts/affected'), { recursive: true });
	writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "none/*"\n');
	writeFileSync(
		join(root, '.github/workflows/cpp.yml'),
		`name: C++\non:\n  pull_request:\n    paths:\n      - 'cpp/**'\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${configure}\n        working-directory: cpp\n      - run: cmake --build build\n        working-directory: cpp\n      - run: ctest --test-dir build -C Debug --output-on-failure\n        working-directory: cpp\n`
	);
	writeFileSync(
		join(root, 'scripts/affected/suites.generated.mjs'),
		`export const SUITES = [{ workflow: 'cpp.yml', tools: ['cmake'], steps: [{ cwd: 'cpp', run: ${JSON.stringify(configure)} }, { cwd: 'cpp', run: 'cmake --build build' }, { cwd: 'cpp', run: 'ctest --test-dir build -C Debug --output-on-failure' }] }];\n`
	);
	writeFileSync(
		join(root, 'cpp/CMakeLists.txt'),
		`cmake_minimum_required(VERSION 3.20)
project(cpp_fixture LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 17)
enable_testing()
add_library(calc STATIC calc.cpp)
add_subdirectory(tests)
`
	);
	writeFileSync(join(root, 'cpp/calc.hpp'), 'int add(int a, int b);\n');
	// Planted defect: add subtracts.
	writeFileSync(
		join(root, 'cpp/calc.cpp'),
		'#include "calc.hpp"\nint add(int a, int b) { return a - b; }\n'
	);
	writeFileSync(join(root, 'cpp/tests/mini_doctest.h'), MINI_DOCTEST_H);
	writeFileSync(join(root, 'cpp/tests/main.cpp'), MINI_MAIN_CPP);
	writeFileSync(
		join(root, 'cpp/tests/CMakeLists.txt'),
		`add_executable(fixture_tests main.cpp add_test.cpp pass_test.cpp skipped_test.cpp)
target_include_directories(fixture_tests PRIVATE \${CMAKE_CURRENT_SOURCE_DIR}/..)
target_link_libraries(fixture_tests PRIVATE calc)
add_test(NAME fixture_tests COMMAND fixture_tests)
`
	);
	writeFileSync(
		join(root, 'cpp/tests/add_test.cpp'),
		'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("keeps zero") { CHECK(add(0, 0) == 0); }\n'
	);
	writeFileSync(
		join(root, 'cpp/tests/pass_test.cpp'),
		'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("baseline pass") { CHECK(add(5, 0) == 5); }\n'
	);
	writeFileSync(
		join(root, 'cpp/tests/skipped_test.cpp'),
		'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("baseline skipped") { CHECK(true); }\n'
	);
	git(['add', '.']);
	git(['commit', '--quiet', '-m', 'start']);
	const cli = (argv, input) =>
		run(argv, { git, root, readInput: () => input, now: Date.parse('2030-01-02T00:00:00Z') });
	return { root, git, cli };
}

describe('prove C++ end-to-end', () => {
	it('proves added, passing, compiled-out, compile-error and new-file C++ tests', {
		skip: needs({ cmake: hasCmake, uv: hasUv }),
	}, async () => {
		assertTools({ cmake: hasCmake, uv: hasUv });
		const fx = cppFixture();
		const tree = fx.cli(['snapshot']).out;
		const added = fx.cli(
			[
				'add',
				'--report',
				'-',
				'--reviewer',
				'Claude Opus 5.5',
				'--effort',
				'high',
				'--dispositions',
				'valid,valid,valid',
			],
			[
				'BLOCKER cpp/calc.cpp:2 — add subtracts. Evidence: read. Fix: plus. Class: logic',
				'BLOCKER cpp/calc.cpp:2 — tautology check. Evidence: read. Fix: assert. Class: logic',
				'BLOCKER cpp/calc.cpp:2 — compiled-out check. Evidence: read. Fix: enable. Class: logic',
			].join('\n')
		);
		assert.equal(added.code, 0, added.out);

		// Fix the defect before writing the tests.
		writeFileSync(
			join(fx.root, 'cpp/calc.cpp'),
			'#include "calc.hpp"\nint add(int a, int b) { return a + b; }\n'
		);
		writeFileSync(
			join(fx.root, 'cpp/tests/add_test.cpp'),
			'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("keeps zero") { CHECK(add(0, 0) == 0); }\nTEST_CASE("adds two") { CHECK(add(1, 2) == 3); }\n'
		);
		writeFileSync(
			join(fx.root, 'cpp/tests/pass_test.cpp'),
			'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("baseline pass") { CHECK(add(5, 0) == 5); }\nTEST_CASE("cannot fail") { CHECK(true); }\n'
		);
		writeFileSync(
			join(fx.root, 'cpp/tests/skipped_test.cpp'),
			'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("baseline skipped") { CHECK(true); }\n#ifdef NEVER_DEFINED\nTEST_CASE("never compiled") { CHECK(false); }\n#endif\n'
		);
		fx.cli([
			'amend',
			'--finding',
			'1',
			'--decision',
			'check-added',
			'--tests',
			'cpp/tests/add_test.cpp',
		]);
		fx.cli([
			'amend',
			'--finding',
			'2',
			'--decision',
			'check-added',
			'--tests',
			'cpp/tests/pass_test.cpp',
		]);
		fx.cli([
			'amend',
			'--finding',
			'3',
			'--decision',
			'check-added',
			'--tests',
			'cpp/tests/skipped_test.cpp',
		]);

		const state = join(dirname(fx.root), `${basename(fx.root)}-state`);
		const proofRoot = join(dirname(fx.root), `${basename(fx.root)}-proofs`);
		temporary.push(state, proofRoot);
		const before = treeHash(fx.root);
		const res = await prove([], {
			root: fx.root,
			botcore: fakeBotcoreWithReader(fx.root),
			stateDir: state,
			proofRoot,
			err: () => {},
		});
		assert.equal(res.code, NOT_PROVEN, res.out);
		assert.equal(before, treeHash(fx.root), 'working tree stays untouched');
		const [line] = readProofs(proofRecordPath(state, 'fixture/repo'));
		assert.equal(line.tree, tree);
		assert.equal(line.check, 'cpp.yml (cpp)');
		assert.ok(
			line.steps.some((s) => s.includes('--target fixture_tests')),
			line.steps.join('\n')
		);
		assert.ok(
			line.steps.some((s) => s.includes('-R ^fixture_tests$')),
			line.steps.join('\n')
		);
		const byFinding = Object.fromEntries(line.items.map((item) => [item.finding, item]));
		assert.equal(byFinding['1'].result, 'failed-as-expected', byFinding['1'].why);
		assert.deepEqual(byFinding['1'].cases, ['fixture_tests: adds two']);
		assert.equal(byFinding['2'].result, 'passed-without-the-change', byFinding['2'].why);
		assert.deepEqual(byFinding['2'].cases, ['fixture_tests: cannot fail']);
		assert.equal(byFinding['3'].result, 'failed-otherwise', byFinding['3'].why);
		assert.match(byFinding['3'].why, /did not run \(never compiled\)/);

		// Example with a newly added C++ test file + --with cpp/tests/CMakeLists.txt.
		writeFileSync(
			join(fx.root, 'cpp/tests/extra_test.cpp'),
			'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("extra adds") { CHECK(add(2, 3) == 5); }\n'
		);
		const origLists = readFileSync(join(fx.root, 'cpp/tests/CMakeLists.txt'), 'utf8');
		writeFileSync(
			join(fx.root, 'cpp/tests/CMakeLists.txt'),
			origLists.replace('skipped_test.cpp)', 'skipped_test.cpp extra_test.cpp)')
		);
		const newFileRes = await prove(
			[
				'--tree',
				tree,
				'--tests',
				'cpp/tests/extra_test.cpp',
				'--with',
				'cpp/tests/CMakeLists.txt',
				'--json',
			],
			{
				root: fx.root,
				botcore: fakeBotcoreWithReader(fx.root),
				stateDir: state,
				proofRoot,
				err: () => {},
			}
		);
		assert.equal(newFileRes.code, 0, newFileRes.out);
		const newFileRun = JSON.parse(newFileRes.out).runs[0];
		assert.equal(newFileRun.items[0].result, 'failed-as-expected', newFileRun.items[0].why);
		assert.deepEqual(newFileRun.items[0].cases, ['fixture_tests: extra adds']);

		// Example whose added test fails to compile on the reviewed state -> failed-otherwise.
		writeFileSync(
			join(fx.root, 'cpp/tests/add_test.cpp'),
			'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("calls missing symbol") { CHECK(missing_fn_not_in_reviewed(1) == 1); }\n'
		);
		const compileErr = await prove(
			['--tree', tree, '--tests', 'cpp/tests/add_test.cpp', '--json'],
			{
				root: fx.root,
				botcore: fakeBotcoreWithReader(fx.root),
				stateDir: state,
				proofRoot,
				err: () => {},
			}
		);
		assert.equal(compileErr.code, NOT_PROVEN, compileErr.out);
		const compileRun = JSON.parse(compileErr.out).runs[0];
		assert.equal(compileRun.items[0].result, 'failed-otherwise');
		assert.match(compileRun.items[0].why, /test target did not build with the added check/);

		// Covered reason on a reviewed tree whose existing test fails -> failed-as-expected without rebuild.
		writeFileSync(
			join(fx.root, 'cpp/tests/add_test.cpp'),
			'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("covers add") { CHECK(add(1, 2) == 3); }\n'
		);
		writeFileSync(
			join(fx.root, 'cpp/calc.cpp'),
			'#include "calc.hpp"\nint add(int a, int b) { return a - b; }\n'
		);
		fx.cli(['snapshot']);
		fx.cli(
			[
				'add',
				'--report',
				'-',
				'--reviewer',
				'Claude Opus 5.5',
				'--effort',
				'high',
				'--dispositions',
				'valid',
			],
			'BLOCKER cpp/calc.cpp:2 — covered bug. Evidence: read. Fix: plus. Class: logic'
		);
		writeFileSync(
			join(fx.root, 'cpp/calc.cpp'),
			'#include "calc.hpp"\nint add(int a, int b) { return a + b; }\n'
		);
		fx.cli([
			'amend',
			'--finding',
			'4',
			'--decision',
			'no-check',
			'--reason',
			'covered',
			'--covered-by',
			'cpp/tests/add_test.cpp',
		]);
		const coveredRes = await prove(['--finding', '4', '--json'], {
			root: fx.root,
			botcore: fakeBotcoreWithReader(fx.root),
			stateDir: state,
			proofRoot,
			err: () => {},
		});
		assert.equal(coveredRes.code, 0, coveredRes.out);
		const coveredRun = JSON.parse(coveredRes.out).runs[0];
		assert.equal(coveredRun.items[0].result, 'failed-as-expected', coveredRun.items[0].why);
		assert.deepEqual(coveredRun.items[0].cases, ['fixture_tests: covers add']);
		assert.ok(
			!coveredRun.steps.some((step) => step.includes('--target')),
			'covered proof runs without rebuilding the target'
		);

		// Reviewed state that fails to build -> could-not-replay.
		writeFileSync(join(fx.root, 'cpp/calc.cpp'), 'broken syntax {{{{\n');
		const brokenTree = fx.cli(['snapshot']).out;
		writeFileSync(
			join(fx.root, 'cpp/calc.cpp'),
			'#include "calc.hpp"\nint add(int a, int b) { return a + b; }\n'
		);
		writeFileSync(
			join(fx.root, 'cpp/tests/add_test.cpp'),
			'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("covers add") { CHECK(add(1, 2) == 3); }\nTEST_CASE("extra") { CHECK(add(2, 2) == 4); }\n'
		);
		const brokenRes = await prove(
			['--tree', brokenTree, '--tests', 'cpp/tests/add_test.cpp', '--json'],
			{
				root: fx.root,
				botcore: fakeBotcoreWithReader(fx.root),
				stateDir: state,
				proofRoot,
				err: () => {},
			}
		);
		assert.equal(brokenRes.code, NOT_PROVEN, brokenRes.out);
		const brokenRun = JSON.parse(brokenRes.out).runs[0];
		assert.equal(brokenRun.items[0].result, 'could-not-replay');
		assert.match(brokenRun.items[0].why, /reviewed state does not build/);
	});

	it('recompiles restored C++ files between groups in one worktree (#3394)', {
		skip: needs({ cmake: hasCmake, uv: hasUv }),
	}, async () => {
		assertTools({ cmake: hasCmake, uv: hasUv });
		const fx = cppFixture();
		const tree = fx.cli(['snapshot']).out;
		const added = fx.cli(
			[
				'add',
				'--report',
				'-',
				'--reviewer',
				'Claude Opus 5.5',
				'--effort',
				'high',
				'--dispositions',
				'valid,valid',
			],
			[
				'BLOCKER cpp/calc.cpp:2 — add subtracts. Evidence: read. Fix: plus. Class: logic',
				'BLOCKER cpp/calc.cpp:2 — covered baseline. Evidence: read. Fix: none. Class: logic',
			].join('\n')
		);
		assert.equal(added.code, 0, added.out);

		// Finding 1 overlays a failing case; Finding 2 is a second group (covered, overlay=false)
		// sharing fixture_tests in the same worktree. After Group 1 restores add_test.cpp, Group 2
		// must recompile it so Group 1's overlaid failure never leaks into Group 2's run.
		writeFileSync(
			join(fx.root, 'cpp/calc.cpp'),
			'#include "calc.hpp"\nint add(int a, int b) { return a + b; }\n'
		);
		writeFileSync(
			join(fx.root, 'cpp/tests/add_test.cpp'),
			'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("keeps zero") { CHECK(add(0, 0) == 0); }\nTEST_CASE("adds two") { CHECK(add(1, 2) == 3); }\n'
		);
		fx.cli([
			'amend',
			'--finding',
			'1',
			'--decision',
			'check-added',
			'--tests',
			'cpp/tests/add_test.cpp',
		]);
		fx.cli([
			'amend',
			'--finding',
			'2',
			'--decision',
			'no-check',
			'--reason',
			'covered',
			'--covered-by',
			'cpp/tests/pass_test.cpp',
		]);

		const state = join(dirname(fx.root), `${basename(fx.root)}-state`);
		const proofRoot = join(dirname(fx.root), `${basename(fx.root)}-proofs`);
		temporary.push(state, proofRoot);
		const res = await prove([], {
			root: fx.root,
			botcore: fakeBotcoreWithReader(fx.root),
			stateDir: state,
			proofRoot,
			err: () => {},
		});
		assert.equal(res.code, NOT_PROVEN, res.out);
		const runs = readProofs(proofRecordPath(state, 'fixture/repo'));
		assert.equal(runs.length, 2, 'overlay and covered findings run as two groups on one tree');
		assert.equal(runs[0].tree, tree);
		assert.equal(runs[1].tree, tree);
		const byFinding = Object.fromEntries(
			runs.flatMap((entry) => entry.items).map((item) => [item.finding, item])
		);
		assert.equal(byFinding['1'].result, 'failed-as-expected', byFinding['1'].why);
		assert.equal(byFinding['2'].result, 'passed-without-the-change', byFinding['2'].why);
		assert.equal(byFinding['2'].why, 'the check passed on the reviewed state');
		// Group 1 builds the cached baseline and its isolated overlay; Group 2 (covered) reuses the
		// cached baseline without configuring or building again.
		assert.ok(
			runs[0].steps.some((step) => step.includes('-B .afd-proof-base-')),
			runs[0].steps.join('\n')
		);
		assert.ok(
			runs[0].steps.some((step) => step.includes('-B .afd-proof-overlay-1')),
			runs[0].steps.join('\n')
		);
		assert.ok(
			!runs[1].steps.some((step) => step.startsWith('cmake ')),
			`covered group must reuse cached baseline instead of rebuilding:\n${runs[1].steps.join('\n')}`
		);
		assert.ok(
			runs[1].steps.some((step) => step.includes('--test-dir .afd-proof-base-')),
			runs[1].steps.join('\n')
		);
	});

	// A make that compares whole seconds (macOS's 3.81, emulated here so a Linux runner fails the
	// same way) trusts a source written in the second its object was built (#3394).
	const wholeSeconds = {
		skip:
			needs({ cmake: hasCmake, uv: hasUv }) ||
			(process.platform === 'win32' && 'the whole-second make is a POSIX shell script'),
	};

	it(
		'rebuilds the overlaid C++ test even when make compares whole seconds',
		wholeSeconds,
		async () => {
			assertTools({ cmake: hasCmake, uv: hasUv });
			const fx = cppFixture({ make: wholeSecondMake() });
			fx.cli(['snapshot']);
			const added = fx.cli(
				[
					'add',
					'--report',
					'-',
					'--reviewer',
					'Claude Opus 5.5',
					'--effort',
					'high',
					'--dispositions',
					'valid',
				],
				'BLOCKER cpp/calc.cpp:2 — add subtracts. Evidence: read. Fix: plus. Class: logic'
			);
			assert.equal(added.code, 0, added.out);
			writeFileSync(
				join(fx.root, 'cpp/calc.cpp'),
				'#include "calc.hpp"\nint add(int a, int b) { return a + b; }\n'
			);
			writeFileSync(
				join(fx.root, 'cpp/tests/add_test.cpp'),
				'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("adds two") { CHECK(add(1, 2) == 3); }\n'
			);
			const amended = fx.cli([
				'amend',
				'--finding',
				'1',
				'--decision',
				'check-added',
				'--tests',
				'cpp/tests/add_test.cpp',
			]);
			assert.equal(amended.code, 0, amended.out);
			const stateDir = `${fx.root}-state`;
			const proofRoot = `${fx.root}-proofs`;
			temporary.push(stateDir, proofRoot);
			// The overlay misses the build's second by chance on some runs, so three runs, not one.
			for (let run = 0; run < 3; run++) {
				const res = await prove(['--finding', '1', '--json'], {
					root: fx.root,
					botcore: fakeBotcoreWithReader(fx.root),
					stateDir,
					proofRoot,
					err: () => {},
				});
				const [item] = JSON.parse(res.out).runs.flatMap((r) => r.items);
				assert.equal(item.result, 'failed-as-expected', JSON.stringify(item));
				assert.deepEqual(item.cases, ['fixture_tests: adds two']);
			}
		}
	);

	// An earlier group's command can build the same objects in the second before this group's
	// restore, and the next group's reviewed build would then reuse them.
	it(
		'proves a C++ finding the same after a command that built its library',
		wholeSeconds,
		async () => {
			assertTools({ cmake: hasCmake, uv: hasUv });
			const make = wholeSecondMake();
			const fx = cppFixture({ make });
			const header = 'cpp/private.hpp';
			writeFileSync(join(fx.root, header), '#error the reviewed state does not build\n');
			writeFileSync(
				join(fx.root, 'cpp/calc.cpp'),
				'#include "private.hpp"\n#include "calc.hpp"\nint add(int a, int b) { return a - b; }\n'
			);
			fx.git(['add', 'cpp']);
			fx.git(['commit', '--quiet', '-m', 'reviewed state does not build']);
			fx.cli(['snapshot']);
			const added = fx.cli(
				[
					'add',
					'--report',
					'-',
					'--reviewer',
					'Claude Opus 5.5',
					'--effort',
					'high',
					'--dispositions',
					'valid,valid',
				],
				[
					'BLOCKER cpp/calc.cpp:3 — custom command. Evidence: read. Fix: plus. Class: logic',
					'BLOCKER cpp/calc.cpp:3 — add subtracts. Evidence: read. Fix: plus. Class: logic',
				].join('\n')
			);
			assert.equal(added.code, 0, added.out);
			writeFileSync(join(fx.root, header), '// builds\n');
			writeFileSync(
				join(fx.root, 'cpp/tests/add_test.cpp'),
				'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("adds correctly") { CHECK(add(2, 3) == 5); }\n'
			);
			for (const [finding, flag, value] of [
				[
					'1',
					'--command',
					`cmake -S cpp -B cpp/build -G "Unix Makefiles" -DCMAKE_MAKE_PROGRAM="${make}" && cmake --build cpp/build --target calc`,
				],
				['2', '--tests', 'cpp/tests/add_test.cpp'],
			]) {
				const amended = fx.cli([
					'amend',
					'--finding',
					finding,
					'--decision',
					'check-added',
					flag,
					value,
				]);
				assert.equal(amended.code, 0, amended.out);
			}
			const stateDir = `${fx.root}-state`;
			const proofRoot = `${fx.root}-proofs`;
			temporary.push(stateDir, proofRoot);
			const results = async (findings) => {
				const res = await prove(['--finding', findings, '--with', header, '--json'], {
					root: fx.root,
					botcore: fakeBotcoreWithReader(fx.root),
					stateDir,
					proofRoot,
					err: () => {},
				});
				return Object.fromEntries(
					JSON.parse(res.out)
						.runs.flatMap((r) => r.items)
						.map((item) => [item.finding, item])
				);
			};
			const alone = await results('2');
			assert.equal(alone['2'].result, 'could-not-replay', JSON.stringify(alone));
			assert.match(alone['2'].why, /reviewed state does not build/);
			// The restore misses the command's second by chance on some runs, so three runs, not one.
			for (let run = 0; run < 3; run++) {
				const batched = await results('1,2');
				assert.equal(batched['1'].result, 'passed-without-the-change', JSON.stringify(batched));
				assert.equal(batched['2'].result, alone['2'].result, JSON.stringify(batched));
			}
		}
	);

	it('returns unbounded failedAll for added-source C++ jobs without truncating at 50', () => {
		const cppCases = Array.from({ length: 55 }, (_, i) => ({
			name: `case_${i}`,
			target: 'fixture_tests',
			file: 'cpp/tests/many_test.cpp',
		}));
		const failedCases = cppCases.map((entry) => entry.name);
		const added = classifyCppResult(
			{ source: 'added', cppCases },
			{ failedCases, completed: true, activeCases: new Set(failedCases), passedExit: false }
		);
		assert.equal(added.result, 'failed-as-expected');
		assert.equal(added.cases.length, 50);
		assert.equal(added.failedAll.length, 55);
		assert.equal(added.addedAll.length, 55);

		const review = classifyCppResult(
			{ source: 'review', cppCases },
			{ failedCases, completed: true, activeCases: new Set(failedCases), passedExit: false }
		);
		assert.equal('failedAll' in review, false);
	});

	// Simulates a build whose outputs carry mtimes 60 s in the future (e.g. two canceling wall-clock
	// steps inside a single build step: +30 s then -20 s). An in-place rebuild would trust the
	// future-stamped baseline objects and skip recompiling the overlaid test; fresh proof build
	// folders (#3442) never reuse objects, never sleep to stamp mtimes, and never fail on clock steps.
	it(
		'proves C++ findings from fresh build outputs even with future-stamped objects and clock steps (#3442)',
		wholeSeconds,
		async () => {
			assertTools({ cmake: hasCmake, uv: hasUv });
			const makeDir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-cpp-future-make-')));
			temporary.push(makeDir);
			const stamper = join(makeDir, 'stamp-future.mjs');
			writeFileSync(
				stamper,
				`import { lstatSync, readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
const [dir] = process.argv.slice(2);
const future = Date.now() / 1000 + 60;
const walk = (d) => {
	for (const entry of readdirSync(d, { withFileTypes: true })) {
		const p = join(d, entry.name);
		if (entry.isDirectory()) walk(p);
		else if (entry.isFile() && lstatSync(p).isFile()) utimesSync(p, future, future);
	}
};
walk(dir);
`
			);
			const futureMake = join(makeDir, 'make');
			writeFileSync(
				futureMake,
				[
					'#!/bin/sh',
					'make "$@"',
					'code=$?',
					`${JSON.stringify(process.execPath)} ${JSON.stringify(stamper)} "$(pwd)" || exit 1`,
					'exit $code',
					'',
				].join('\n')
			);
			chmodSync(futureMake, 0o755);

			const fx = cppFixture({ make: futureMake });
			fx.cli(['snapshot']);
			const added = fx.cli(
				[
					'add',
					'--report',
					'-',
					'--reviewer',
					'Claude Opus 5.5',
					'--effort',
					'high',
					'--dispositions',
					'valid',
				],
				'BLOCKER cpp/calc.cpp:2 — add subtracts. Evidence: read. Fix: plus. Class: logic'
			);
			assert.equal(added.code, 0, added.out);
			writeFileSync(
				join(fx.root, 'cpp/calc.cpp'),
				'#include "calc.hpp"\nint add(int a, int b) { return a + b; }\n'
			);
			writeFileSync(
				join(fx.root, 'cpp/tests/add_test.cpp'),
				'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("adds two") { CHECK(add(1, 2) == 3); }\n'
			);
			fx.cli([
				'amend',
				'--finding',
				'1',
				'--decision',
				'check-added',
				'--tests',
				'cpp/tests/add_test.cpp',
			]);

			const stateDir = `${fx.root}-future-state`;
			const proofRoot = `${fx.root}-future-proofs`;
			temporary.push(stateDir, proofRoot);
			let slept = 0;
			let wallOffset = 0;
			let reads = 0;
			const res = await prove(['--finding', '1', '--json'], {
				root: fx.root,
				botcore: fakeBotcoreWithReader(fx.root),
				stateDir,
				proofRoot,
				err: () => {},
				sleep: async () => {
					slept += 1;
				},
				// Simulate a wall clock stepping forward 30 s then back 20 s during the proof.
				clock: {
					now: () => {
						reads += 1;
						if (reads === 2) wallOffset = 30_000;
						else if (reads >= 3) wallOffset = 10_000;
						return Date.now() + wallOffset;
					},
					elapsed: () => performance.now(),
				},
			});
			assert.equal(res.code, 0, res.out);
			assert.equal(slept, 0, 'isolated C++ proof must not sleep to stamp mtimes');
			const [runEntry] = JSON.parse(res.out).runs;
			assert.equal(runEntry.items[0].result, 'failed-as-expected', runEntry.items[0].why);
			assert.deepEqual(runEntry.items[0].cases, ['fixture_tests: adds two']);
			assert.ok(
				runEntry.steps.some((step) => step.includes('-B .afd-proof-base-')),
				runEntry.steps.join('\n')
			);
			assert.ok(
				runEntry.steps.some((step) => step.includes('-B .afd-proof-overlay-1')),
				runEntry.steps.join('\n')
			);
			assert.ok(
				!runEntry.steps.some((step) => step.includes('-DFETCHCONTENT_BASE_DIR=')),
				runEntry.steps.join('\n')
			);
		}
	);

	it('proves C++ findings using CMakePresets.json presets end-to-end (#3442)', {
		skip: needs({ cmake: hasCmake, uv: hasUv }),
	}, async () => {
		assertTools({ cmake: hasCmake, uv: hasUv });
		const fx = cppFixture();
		writeFileSync(
			join(fx.root, 'cpp/CMakePresets.json'),
			JSON.stringify({
				version: 6,
				configurePresets: [
					{
						name: 'dev',
						binaryDir: '${sourceDir}/build/dev',
						cacheVariables: { CMAKE_BUILD_TYPE: 'Debug' },
					},
				],
				buildPresets: [{ name: 'dev', configurePreset: 'dev', configuration: 'Debug' }],
				testPresets: [
					{
						name: 'dev',
						configurePreset: 'dev',
						configuration: 'Debug',
						execution: { noTestsAction: 'error' },
					},
				],
			})
		);
		writeFileSync(
			join(fx.root, 'scripts/affected/suites.generated.mjs'),
			`export const SUITES = [{ workflow: 'cpp.yml', tools: ['cmake'], steps: [{ cwd: 'cpp', run: 'cmake --preset dev' }, { cwd: 'cpp', run: 'cmake --build --preset dev' }, { cwd: 'cpp', run: 'ctest --preset dev' }] }];\n`
		);
		fx.git(['add', '.']);
		fx.git(['commit', '--quiet', '-m', 'use cmake presets']);
		fx.cli(['snapshot']);
		const added = fx.cli(
			[
				'add',
				'--report',
				'-',
				'--reviewer',
				'Claude Opus 5.5',
				'--effort',
				'high',
				'--dispositions',
				'valid',
			],
			'BLOCKER cpp/calc.cpp:2 — add subtracts. Evidence: read. Fix: plus. Class: logic'
		);
		assert.equal(added.code, 0, added.out);
		writeFileSync(
			join(fx.root, 'cpp/calc.cpp'),
			'#include "calc.hpp"\nint add(int a, int b) { return a + b; }\n'
		);
		writeFileSync(
			join(fx.root, 'cpp/tests/add_test.cpp'),
			'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("preset adds") { CHECK(add(1, 2) == 3); }\n'
		);
		fx.cli([
			'amend',
			'--finding',
			'1',
			'--decision',
			'check-added',
			'--tests',
			'cpp/tests/add_test.cpp',
		]);

		const stateDir = `${fx.root}-preset-state`;
		const proofRoot = `${fx.root}-preset-proofs`;
		temporary.push(stateDir, proofRoot);
		const res = await prove(['--finding', '1', '--json'], {
			root: fx.root,
			botcore: fakeBotcoreWithReader(fx.root),
			stateDir,
			proofRoot,
			err: () => {},
		});
		assert.equal(res.code, 0, res.out);
		const [runEntry] = JSON.parse(res.out).runs;
		assert.equal(runEntry.items[0].result, 'failed-as-expected', runEntry.items[0].why);
		assert.deepEqual(runEntry.items[0].cases, ['fixture_tests: preset adds']);
		assert.ok(
			runEntry.steps.some((step) => step.includes('--preset dev -B .afd-proof-base-')),
			runEntry.steps.join('\n')
		);
		assert.ok(
			runEntry.steps.some((step) =>
				step.includes('--build .afd-proof-overlay-1 --config Debug --target fixture_tests')
			),
			runEntry.steps.join('\n')
		);
		assert.ok(
			runEntry.steps.some((step) =>
				step.includes('--test-dir .afd-proof-overlay-1 -C Debug --no-tests=error')
			),
			runEntry.steps.join('\n')
		);
	});

	it(
		'exercises the in-place C++ fallback path with mtime stamping when isolation declines',
		wholeSeconds,
		async () => {
			assertTools({ cmake: hasCmake, uv: hasUv });
			const make = wholeSecondMake();
			const fx = cppFixture({ make });
			// Chaining `&& true` on configure causes canIsolateCppGroup to decline isolation so the
			// in-place rebuild + mtime stamping fallback (#3394, #3414) runs end-to-end.
			const chainedConfigure = `cmake -S . -B build -G "Unix Makefiles" -DCMAKE_MAKE_PROGRAM="${make}" && true`;
			writeFileSync(
				join(fx.root, 'scripts/affected/suites.generated.mjs'),
				`export const SUITES = [{ workflow: 'cpp.yml', tools: ['cmake'], steps: [{ cwd: 'cpp', run: ${JSON.stringify(chainedConfigure)} }, { cwd: 'cpp', run: 'cmake --build build' }, { cwd: 'cpp', run: 'ctest --test-dir build -C Debug --output-on-failure' }] }];\n`
			);
			fx.git(['add', '.']);
			fx.git(['commit', '--quiet', '-m', 'non-isolated configure']);
			fx.cli(['snapshot']);
			const added = fx.cli(
				[
					'add',
					'--report',
					'-',
					'--reviewer',
					'Claude Opus 5.5',
					'--effort',
					'high',
					'--dispositions',
					'valid',
				],
				'BLOCKER cpp/calc.cpp:2 — add subtracts. Evidence: read. Fix: plus. Class: logic'
			);
			assert.equal(added.code, 0, added.out);
			writeFileSync(
				join(fx.root, 'cpp/calc.cpp'),
				'#include "calc.hpp"\nint add(int a, int b) { return a + b; }\n'
			);
			writeFileSync(
				join(fx.root, 'cpp/tests/add_test.cpp'),
				'#include "calc.hpp"\n#include "mini_doctest.h"\nTEST_CASE("fallback adds") { CHECK(add(1, 2) == 3); }\n'
			);
			fx.cli([
				'amend',
				'--finding',
				'1',
				'--decision',
				'check-added',
				'--tests',
				'cpp/tests/add_test.cpp',
			]);

			const stateDir = `${fx.root}-fallback-state`;
			const proofRoot = `${fx.root}-fallback-proofs`;
			temporary.push(stateDir, proofRoot);
			let slept = 0;
			for (let attempt = 0; attempt < 3; attempt++) {
				const res = await prove(['--finding', '1', '--json'], {
					root: fx.root,
					botcore: fakeBotcoreWithReader(fx.root),
					stateDir,
					proofRoot,
					err: () => {},
					// A real wait: without it both builds can end in one second, and Apple's make 3.81,
					// which compares whole seconds, then recompiles the test and never relinks it.
					sleep: async (ms) => {
						slept += 1;
						await new Promise((done) => setTimeout(done, ms));
					},
				});
				assert.equal(res.code, 0, res.out);
				const [runEntry] = JSON.parse(res.out).runs;
				assert.equal(runEntry.items[0].result, 'failed-as-expected', runEntry.items[0].why);
				assert.deepEqual(runEntry.items[0].cases, ['fixture_tests: fallback adds']);
				assert.ok(
					!runEntry.steps.some((step) => step.includes('.afd-proof-base-')),
					runEntry.steps.join('\n')
				);
				assert.ok(
					runEntry.steps.some((step) =>
						step.includes('cmake --build build --target fixture_tests')
					),
					runEntry.steps.join('\n')
				);
			}
			assert.ok(slept > 0, 'in-place fallback must call ensureNewerMtimes under whole-second make');
		}
	);
});
