import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
	assertTools,
	cppFixture,
	fakeBotcoreWithReader,
	hasCmake,
	hasUv,
	needs,
	temporary,
	wholeSecondMake,
} from './findings-cpp.test-support.mjs';
import { prove } from './findings-prove.mjs';

describe('prove C++ end-to-end with a make that misreads timestamps', () => {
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
