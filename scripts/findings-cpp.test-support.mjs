/** What findings-cpp.test.mjs and findings-cpp-make.test.mjs share: two files, so their builds run side by side. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from './findings.mjs';
import { botcoreFrom } from './findings-prove.mjs';

export const repository = join(dirname(fileURLToPath(import.meta.url)), '..');
export const hasCmake =
	spawnSync('cmake', ['--version'], { stdio: 'ignore' }).status === 0 &&
	spawnSync('ctest', ['--version'], { stdio: 'ignore' }).status === 0;
export const hasUv = spawnSync('uv', ['--version'], { stdio: 'ignore' }).status === 0;
/** Honor AFD_REQUIRE_TOOLS=1 (ci.yml) so missing tools fail rather than silently skip (#3260). */
const required = process.env.AFD_REQUIRE_TOOLS === '1';
export const needs = (tools) => {
	const missing = Object.entries(tools)
		.filter(([, present]) => !present)
		.map(([name]) => name);
	return missing.length && !required ? `needs ${missing.join(' and ')}` : false;
};
export const assertTools = (tools) => {
	for (const [name, present] of Object.entries(tools))
		assert.ok(
			present,
			`${name} is missing, and AFD_REQUIRE_TOOLS asks for it (ci.yml installs it)`
		);
};

export const temporary = [];
after(() => {
	for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
});

const environment = Object.fromEntries(
	Object.entries(process.env).filter(
		([name]) => !name.startsWith('GIT_') && name !== 'NODE_TEST_CONTEXT'
	)
);

export const gitIn =
	(cwd) =>
	(args, { env, input } = {}) =>
		execFileSync('git', args, {
			cwd,
			encoding: 'utf8',
			env: { ...environment, ...env },
			input,
			stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
		});

export function treeHash(root) {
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

export function fakeBotcoreWithReader(root) {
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
export function wholeSecondMake() {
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

export function cppFixture({ make = null } = {}) {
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
