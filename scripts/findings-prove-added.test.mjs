import assert from 'node:assert/strict';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { checkFor, suitesOf } from './findings-checks.mjs';
import { botcoreFrom } from './findings-prove.mjs';
import {
	assertTools,
	fakeBotcore,
	fixture,
	hasCargo,
	hasUv,
	needs,
	repository,
	temporary,
} from './findings-prove.test-support.mjs';
import { proveAddedFiles } from './findings-prove-added.mjs';
import { driverRuns } from './findings-prove-classify.mjs';
import {
	classifyAddedCasesForFile,
	formatReport,
	proveAddedTests,
	reportTestChanges,
} from './report-test-changes.mjs';

describe('proveAddedFiles & report-test-changes --prove-added', () => {
	it('limits a bare pytest replay to added files within configured testpaths (#5452)', async () => {
		const fx = fixture();
		const files = ['py/tests/deep/test_a.py', 'py/examples/test_b.py'];
		const base = {
			'pnpm-workspace.yaml': 'packages: []\n',
			'.github/workflows/python.yml': 'on:\n  pull_request:\n    paths:\n      - "py/**"\n',
			'scripts/affected/suites.generated.mjs': `export const SUITES = [{
				workflow: 'python.yml', tools: [], steps: [{ cwd: 'py', run: 'node runner.mjs pytest -q' }]
			}];`,
			'py/pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
			'py/runner.mjs': `import assert from 'node:assert/strict';
				assert.deepEqual(process.argv.slice(2), ['pytest', '-q', '-rA', 'tests/deep/test_a.py']);
				console.log('PASSED tests/deep/test_a.py::test_x[1]');`,
		};
		for (const [path, text] of Object.entries(base)) {
			mkdirSync(dirname(join(fx.root, path)), { recursive: true });
			writeFileSync(join(fx.root, path), text);
		}
		fx.git(['add', '.']);
		fx.git(['commit', '-qm', 'base pytest suite']);
		for (const path of files) {
			mkdirSync(dirname(join(fx.root, path)), { recursive: true });
			writeFileSync(join(fx.root, path), 'def test_x(): assert True\n');
		}
		const proofRoot = `${fx.root}-pytest-proofs`;
		temporary.push(proofRoot);
		const { byFile } = await proveAddedFiles({
			root: fx.root,
			mergeBase: 'HEAD',
			files,
			proofRoot,
			botcore: fakeBotcore(fx.root, []),
		});
		assert.equal(byFile.get(files[0]).result, 'passed-without-the-change');
		assert.equal(byFile.get(files[1]).result, 'failed-otherwise');
	});

	/** Proves the cases a branch adds in a two-crate cargo workspace, with real cargo (#6408). */
	const proveRustAdded = async (base, change, steps) => {
		const fx = fixture();
		const write = (files) => {
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(dirname(join(fx.root, path)), { recursive: true });
				writeFileSync(join(fx.root, path), text);
			}
		};
		write({
			'ws/Cargo.toml': '[workspace]\nmembers = ["a", "b"]\nresolver = "2"\n',
			'ws/a/Cargo.toml':
				'[package]\nname = "proof-a"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ndefault = ["std"]\nstd = []\nextra = []\nhidden = []\n\n[[test]]\nname = "needs"\nrequired-features = ["hidden"]\n',
			'ws/a/src/lib.rs': 'pub mod sum;\n',
			'ws/a/src/sum.rs': RUST_SUM('a - b', ''),
			'ws/a/tests/needs.rs': '#[test]\nfn kept() {}\n',
			'ws/a/tests/solo.rs': '#[test]\nfn kept() {}\n',
			'ws/a/tests/it/main.rs':
				'mod check;\n#[cfg(all(feature = "extra", feature = "std"))]\nmod gated;\n#[cfg(feature = "hidden")]\nmod hidden;\n',
			'ws/a/tests/it/check.rs': '#[test]\nfn kept() {}\n',
			'ws/a/tests/it/gated.rs': '#[test]\nfn kept() {}\n',
			'ws/a/tests/it/hidden.rs': '#[test]\nfn kept() {}\n',
			'ws/b/Cargo.toml': '[package]\nname = "proof-b"\nversion = "0.1.0"\nedition = "2021"\n',
			'ws/b/src/lib.rs': '#[test]\nfn other_crate() {\n\tpanic!("the workspace suite ran");\n}\n',
			'pnpm-workspace.yaml': 'packages: []\n',
			'.github/workflows/rust.yml': 'on:\n  pull_request:\n    paths:\n      - "ws/**"\n',
			'scripts/affected/suites.generated.mjs': `export const SUITES = [{ workflow: 'rust.yml', tools: ['cargo'], steps: ${JSON.stringify(
				steps.map((run) => ({ cwd: 'ws', run }))
			)} }];\n`,
			...base,
		});
		fx.git(['add', '.']);
		fx.git(['commit', '--quiet', '-m', 'a workspace']);
		write(change);
		fx.git(['add', '.']);
		const env = join(tmpdir(), `afd-prove-reader-env-${process.pid}`);
		const real = botcoreFrom(repository, env);
		const fake = fakeBotcore(fx.root, []);
		temporary.push(env, `${fx.root}-rust-added-proofs`);
		const { mergeBase } = reportTestChanges({ root: fx.root, base: 'HEAD' });
		const proof = await proveAddedTests({
			root: fx.root,
			base: 'HEAD',
			mergeBase,
			prover: (options) =>
				proveAddedFiles({
					...options,
					proofRoot: `${fx.root}-rust-added-proofs`,
					botcore: (args, more) =>
						args[0] === 'failing-tests-read' ? real(args, more) : fake(args, more),
				}),
		});
		const commands = proof.logs.flatMap((dir) =>
			readdirSync(dir)
				.filter((name) => /-step-\d+\.log$/.test(name))
				.sort()
				.map((name) => readFileSync(join(dir, name), 'utf8').split('\n')[0].slice(2))
		);
		temporary.push(...proof.logs);
		const byName = Object.fromEntries(
			proof.cases.flatMap((entry) => [
				[entry.name, entry],
				[`${entry.file} ${entry.name}`, entry],
			])
		);
		return { proof, commands, byName };
	};
	const RUST_SUM = (body, cases) =>
		`pub fn add(a: i32, b: i32) -> i32 {\n\t${body}\n}\n\n#[cfg(test)]\nmod tests {\n\tuse super::*;\n\n\t#[test]\n\tfn kept() {}\n${cases}}\n`;
	const RUST_FAILS = (name) =>
		`\n#[test]\nfn ${name}() {\n\tassert_eq!(proof_a::sum::add(1, 2), 3);\n}\n`;

	it('runs an added Rust case by its crate, target and name, not the workspace suite (#6408)', {
		skip: needs({ uv: hasUv, cargo: hasCargo }),
	}, async () => {
		assertTools({ uv: hasUv, cargo: hasCargo });
		// One branch adds cases in a source file, a target of its own and a module of tests/it.
		const { commands, proof } = await proveRustAdded(
			// The proof worktree checks out CRLF while the candidate files below use LF.
			{ '.gitattributes': '*.rs text eol=crlf\n' },
			{
				'ws/a/src/sum.rs': RUST_SUM(
					'a + b',
					'\n\t#[test]\n\tfn src_adds() {\n\t\tassert_eq!(add(1, 2), 3);\n\t}\n\n\t#[test]\n\tfn src_vacuous() {}\n'
				),
				'ws/a/tests/solo.rs': `#[test]\nfn kept() {}\n${RUST_FAILS('solo_adds')}`,
				'ws/a/tests/it/check.rs': `#[test]\nfn kept() {}\n${RUST_FAILS('it_adds')}\nmod inner {\n\t#[test]\n\tfn it_nested() {}\n}\n`,
			},
			['cargo test --no-fail-fast --workspace', 'cargo test -p proof-b']
		);
		assert.deepEqual(commands.sort(), [
			'cargo test --no-fail-fast -p proof-a --lib -- sum::tests::src_adds sum::tests::src_vacuous',
			'cargo test --no-fail-fast -p proof-a --test it -- check::it_adds check::inner::it_nested',
			'cargo test --no-fail-fast -p proof-a --test solo -- solo_adds',
		]);
		const results = Object.fromEntries(proof.cases.map(({ name, result }) => [name, result]));
		assert.deepEqual(results, {
			src_adds: 'failed-as-expected',
			src_vacuous: 'passed-without-the-change',
			solo_adds: 'failed-as-expected',
			it_adds: 'failed-as-expected',
			it_nested: 'passed-without-the-change',
		});
	});

	it('never passes a Rust case its filter did not run, and names the command to run (#6408)', {
		skip: needs({ uv: hasUv, cargo: hasCargo }),
	}, async () => {
		assertTools({ uv: hasUv, cargo: hasCargo });
		const { commands, byName } = await proveRustAdded(
			{},
			{
				'ws/a/src/sum.rs': RUST_SUM(
					'a + b',
					'\n\t#[cfg(feature = "hidden")]\n\t#[test]\n\tfn src_hidden() {}\n'
				),
				'ws/a/tests/it/gated.rs': `#[test]\nfn kept() {}\n${RUST_FAILS('gated_adds')}`,
				'ws/a/tests/it/hidden.rs': `#[test]\nfn kept() {}\n${RUST_FAILS('hidden_adds')}`,
				// One case of the file fails; the other is never compiled, so it did not pass.
				'ws/a/tests/it/check.rs': `#[test]\nfn kept() {}\n${RUST_FAILS('shown')}\n#[cfg(not(feature = "std"))]${RUST_FAILS('odd')}`,
				'ws/a/tests/it/undeclared.rs': RUST_FAILS('undeclared_adds'),
				'ws/a/tests/needs.rs': `#[test]\nfn kept() {}\n${RUST_FAILS('needs_adds')}`,
			},
			[
				'cargo test --workspace',
				'cargo test -p proof-a --features extra --test it -- gated:: --nocapture',
				'cargo test -p proof-a --features extra --test it -- check::kept',
			]
		);
		// The step that turns a case's feature on proves it; a step whose own filter leaves the
		// case out is not run for it.
		assert.equal(byName.gated_adds.result, 'failed-as-expected', JSON.stringify(byName));
		assert.ok(
			commands.includes('cargo test --features extra -p proof-a --test it -- gated::gated_adds'),
			commands.join('\n')
		);
		assert.ok(commands.every((command) => !/--workspace|kept/.test(command)));
		assert.equal(byName.shown.result, 'failed-as-expected');
		for (const [name, command] of [
			[
				'src_hidden',
				'cd ws && cargo test -p proof-a --lib --features hidden -- sum::tests::src_hidden',
			],
			[
				'hidden_adds',
				'cd ws && cargo test -p proof-a --test it --features hidden -- hidden::hidden_adds',
			],
			['needs_adds', 'cd ws && cargo test -p proof-a --test needs --features hidden -- needs_adds'],
			['odd', 'cd ws && cargo test -p proof-a --test it --features <feature> -- check::odd'],
			[
				'undeclared_adds',
				'cd ws && cargo test -p proof-a --test it -- undeclared::undeclared_adds',
			],
		]) {
			assert.equal(byName[name].result, 'could-not-replay', JSON.stringify(byName[name]));
			assert.ok(byName[name].why.includes(`\`${command}\``), byName[name].why);
		}
		assert.match(byName.undeclared_adds.why, /--with ws\/a\/tests\/it\/main\.rs/);
	});

	it('finds an added Rust case through its module tree and runs every feature step (#6408)', {
		skip: needs({ uv: hasUv, cargo: hasCargo }),
	}, async () => {
		assertTools({ uv: hasUv, cargo: hasCargo });
		const kept = '#[test]\nfn kept() {}\n';
		const { commands, byName } = await proveRustAdded(
			{
				'ws/a/tests/it/main.rs':
					'mod check;\nmod other;\n#[path = "match.rs"]\nmod r#match;\nmod shapes;\nmod outer;\n',
				'ws/a/tests/it/outer.rs': 'mod leaf;\n',
				'ws/a/tests/it/shapes.rs': '#[path = "../shapes/phase.rs"]\nmod phase;\n',
				'ws/a/tests/it/outer/leaf.rs': kept,
				'ws/a/tests/it/match.rs': kept,
				'ws/a/tests/it/other.rs': kept,
				'ws/a/tests/shapes/phase.rs': kept,
				'ws/a/tests/stray/helper.rs': kept,
				'ws/a/src/lib.rs': 'pub mod sum;\n#[path = "sum_units.rs"]\nmod units;\n',
				'ws/a/src/sum_units.rs': '#[cfg(test)]\nmod tests {\n\t#[test]\n\tfn kept() {}\n}\n',
				'ws/a/src/bin/one.rs': 'fn main() {}\n',
				'ws/a/src/bin/two.rs': 'fn main() {}\n',
			},
			{
				'ws/a/tests/it/outer/leaf.rs': `${kept}${RUST_FAILS('leaf_adds')}`,
				'ws/a/tests/it/match.rs': `${kept}${RUST_FAILS('match_adds')}`,
				'ws/a/tests/shapes/phase.rs': `${kept}${RUST_FAILS('phase_adds')}`,
				'ws/a/tests/stray/helper.rs': `${kept}${RUST_FAILS('stray_adds')}`,
				'ws/a/tests/fresh/main.rs': RUST_FAILS('fresh_adds'),
				'ws/a/tests/it/check.rs': `${kept}
#[test]\n#[should_panic]\nfn panics() {\n\tpanic!("yes");\n}\n
#[test]\n#[should_panic]\nfn stays() {\n\tassert_eq!(proof_a::sum::add(1, 2), -1);\n}\n`,
				// Behind a feature beside files that fail without it, and failing only with one.
				'ws/a/tests/it/other.rs': `${kept}\n#[cfg(feature = "extra")]${RUST_FAILS('other_gated')}\n#[test]\nfn other_with_extra() {\n\tassert!(!cfg!(feature = "extra"));\n}\n`,
				'ws/a/src/sum_units.rs':
					'#[cfg(test)]\nmod tests {\n\t#[test]\n\tfn kept() {}\n\n\t#[test]\n\tfn units_add() {\n\t\tassert_eq!(crate::sum::add(1, 2), 3);\n\t}\n}\n',
				'ws/a/tests/solo.rs': `${kept}\n#[test]\nfn fails_with_extra() {\n\tassert!(!cfg!(feature = "extra"));\n}\n`,
				'ws/a/src/bin/one.rs':
					'fn main() {}\n\n#[cfg(test)]\nmod tests {\n\t#[cfg(feature = "hidden")]\n\t#[test]\n\tfn same() {}\n}\n',
				'ws/a/src/bin/two.rs':
					'fn main() {}\n\n#[cfg(test)]\nmod tests {\n\t#[test]\n\tfn same() {}\n}\n',
			},
			['cargo test --workspace', 'cargo test -p proof-a --features extra']
		);
		assert.ok(commands.every((command) => !/--workspace|kept/.test(command)));
		for (const name of ['leaf', 'match', 'phase', 'fresh'].map((stem) => `${stem}_adds`))
			assert.equal(byName[name].result, 'failed-as-expected', JSON.stringify(byName[name]));
		assert.equal(byName.panics.result, 'passed-without-the-change', JSON.stringify(byName.panics));
		assert.equal(byName.stays.result, 'failed-as-expected', JSON.stringify(byName.stays));
		assert.equal(byName.other_gated.result, 'failed-as-expected', JSON.stringify(byName));
		assert.equal(byName.fails_with_extra.result, 'failed-as-expected');
		assert.equal(byName.units_add.result, 'failed-as-expected', JSON.stringify(byName.units_add));
		assert.equal(byName.other_with_extra.result, 'failed-as-expected');
		assert.equal(byName['ws/a/src/bin/one.rs same'].result, 'could-not-replay');
		assert.equal(byName['ws/a/src/bin/two.rs same'].result, 'passed-without-the-change');
		// No target declares it: nothing runs, rather than the workspace.
		assert.equal(byName.stray_adds.result, 'could-not-replay');
		assert.match(byName.stray_adds.why, /cd ws\/a && cargo test -p proof-a -- stray_adds/);
	});

	it('keeps same-named Rust cases of sibling modules apart, in a source file as well (#6408)', {
		skip: needs({ uv: hasUv, cargo: hasCargo }),
	}, async () => {
		assertTools({ uv: hasUv, cargo: hasCargo });
		const twins = (adds) =>
			`\nmod one {\n\t#[test]\n\tfn pass() {}\n\n\t#[test]\n\tfn fail() {\n\t\tassert_eq!(${adds}(1, 2), 3);\n\t}\n}\n
#[cfg(feature = "hidden")]\nmod two {\n\t#[test]\n\tfn pass() {}\n\n\t#[test]\n\tfn fail() {}\n}\n`;
		const { proof } = await proveRustAdded(
			{},
			{
				'ws/a/src/sum.rs': RUST_SUM(
					'a + b',
					`\n\t#[test]\n\tfn top() {}\n${twins('crate::sum::add')}`
				),
				'ws/a/tests/it/check.rs': `#[test]\nfn kept() {}\n${twins('proof_a::sum::add')}`,
			},
			['cargo test --workspace']
		);
		for (const [file, first] of [
			['ws/a/src/sum.rs', ['passed-without-the-change']],
			['ws/a/tests/it/check.rs', []],
		])
			assert.deepEqual(
				proof.cases.filter((entry) => entry.file === file).map((entry) => entry.result),
				[
					...first,
					'passed-without-the-change',
					'failed-as-expected',
					'could-not-replay',
					'could-not-replay',
				],
				JSON.stringify(proof.cases)
			);
	});

	it('reads the cases a test driver ran from its summary alone, on any platform (#5846)', () => {
		const ran = (log) =>
			driverRuns(log, [{ rels: ['tests/test_a.py'] }]).map((job) => job.casesRun);
		const summary = '=== short test summary info ===\r\n';
		assert.deepEqual(ran(`${summary}PASSED tests\\test_a.py::test_ok\r\n`), [
			['tests/test_a.py::test_ok'],
		]);
		assert.deepEqual(ran('PASSED tests/test_a.py::test_printed\n'), []);
		assert.deepEqual(
			ran(`PASSED tests/test_a.py::test_printed\n${summary}SKIPPED [1] tests/test_a.py:3: no\n`),
			[]
		);
	});

	it('replays the tests of Botcore’s sibling packages through their own driver (#5846)', {
		skip: needs({ uv: hasUv }),
	}, async () => {
		assertTools({ uv: hasUv });
		const fx = fixture();
		const write = (files) => {
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(dirname(join(fx.root, path)), { recursive: true });
				writeFileSync(join(fx.root, path), text);
			}
		};
		// One package of each kind the driver runs, the integration scenarios and a gate of its own.
		const siblings = ['botcore-connectors', 'packages/botcore-llm', 'plugins/botcore-teams'];
		const at = (path) => `endpoints/botcore/${path}`;
		const source = (dir) => at(`${dir}/src/pkg_${dir.split('-').at(-1)}.py`);
		const driver = at('scripts/package_tests.py');
		const kept = 'def test_kept():\n    pass\n';
		write({
			'pnpm-workspace.yaml': 'packages: []\n',
			'.github/workflows/botcore.yml':
				'on:\n  pull_request:\n    paths:\n      - "endpoints/botcore/**"\n',
			'scripts/affected/suites.generated.mjs': `export const SUITES = [{
				workflow: 'botcore.yml', tools: ['uv'], steps: [
					'pytest tests/ --ignore=tests/integration -q', 'python scripts/package_tests.py',
				].map((run) => ({ cwd: 'endpoints/botcore',
					run: 'uv run --no-project --with pytest==8.4.2 ' + run }))
			}];`,
			[driver]: readFileSync(join(repository, driver), 'utf8'),
			[at('plugins/botcore-factory/tests/test_own.py')]: kept,
			[at('plugins/botcore-teams/pyproject.toml')]:
				'[tool.pytest.ini_options]\n[tool.coverage.report]\nfail_under = 80\n',
			[at('tests/integration/conftest.py')]:
				'def pytest_configure(config):\n    config.addinivalue_line("markers", "live: real LLM")\n',
		});
		for (const dir of siblings)
			write({ [source(dir)]: 'LIMIT = 1\n', [at(`${dir}/tests/test_same.py`)]: kept });
		fx.git(['add', '.']);
		fx.git(['commit', '--quiet', '-m', 'siblings']);

		const live = '@pytest.mark.live\ndef test_live():\n    raise AssertionError\n';
		write({
			[at('plugins/botcore-factory/tests/test_own.py')]: `${kept}\n\ndef test_other():\n    pass\n`,
			[at('tests/integration/test_mixed.py')]:
				`import pytest\n\ndef test_mocked():\n    pass\n\n${live}`,
			[at('tests/integration/test_real.py')]: `import pytest\n\n${live}`,
			// The core tests' own pytest step runs in the scenarios' folder: two checks, not one.
			[at('tests/test_core.py')]: 'def test_core():\n    pass\n',
			[at('scripts/test_stray.py')]: 'def test_stray():\n    pass\n',
			[at('botcore-connectors/tests/test_new.py')]: 'def test_new_file():\n    pass\n',
		});
		for (const dir of siblings) {
			const name = source(dir).split('/').at(-1).slice(0, -3);
			write({
				[source(dir)]: 'LIMIT = 2\n',
				// Every package's file has this name, so only its folder tells the cases apart.
				[at(`${dir}/tests/test_same.py`)]: `import pytest\nimport ${name}\n\n${kept}
def test_fixed():\n    assert ${name}.LIMIT == 2\n
def test_vacuous():\n    assert ${name}.LIMIT\n
@pytest.mark.skipif(True, reason="never here")\ndef test_absent():\n    pass\n`,
			});
		}
		fx.git(['add', '.']);

		const env = join(tmpdir(), `afd-prove-reader-env-${process.pid}`);
		const real = botcoreFrom(repository, env);
		const fake = fakeBotcore(fx.root, []);
		temporary.push(env, `${fx.root}-siblings-proofs`);
		const { mergeBase } = reportTestChanges({ root: fx.root, base: 'HEAD' });
		const prover = (args) =>
			proveAddedFiles({
				...args,
				botcore: (argv, options) =>
					argv[0] === 'failing-tests-read' ? real(argv, options) : fake(argv, options),
				proofRoot: `${fx.root}-siblings-proofs`,
				err: () => {},
			});
		const proof = await proveAddedTests({ root: fx.root, base: 'HEAD', mergeBase, prover });
		const found = Object.fromEntries(
			proof.cases.map((entry) => [`${entry.file.slice(18)}::${entry.name}`, entry])
		);
		const results = Object.fromEntries(
			Object.entries(found).map(([name, entry]) => [name, entry.result])
		);
		assert.deepEqual(results, {
			...Object.fromEntries(
				siblings.flatMap((dir) => [
					[`${dir}/tests/test_same.py::test_fixed`, 'failed-as-expected'],
					[`${dir}/tests/test_same.py::test_vacuous`, 'passed-without-the-change'],
					[`${dir}/tests/test_same.py::test_absent`, 'could-not-replay'],
				])
			),
			'botcore-connectors/tests/test_new.py::test_new_file': 'passed-without-the-change',
			'plugins/botcore-factory/tests/test_own.py::test_other': 'could-not-replay',
			'tests/integration/test_mixed.py::test_mocked': 'passed-without-the-change',
			'tests/integration/test_mixed.py::test_live': 'could-not-replay',
			'tests/integration/test_real.py::test_live': 'could-not-replay',
			'tests/test_core.py::test_core': 'passed-without-the-change',
			'scripts/test_stray.py::test_stray': 'could-not-replay',
		});
		assert.match(found['scripts/test_stray.py::test_stray'].why, /scripts\/test_stray\.py/);
		assert.match(
			found['plugins/botcore-factory/tests/test_own.py::test_other'].why,
			/not supported: plugins\/botcore-factory/
		);
		// Alone, a file of live cases leaves pytest nothing to run (exit 5): not a pass either.
		const alone = at('tests/integration/test_real.py');
		const { byFile } = await prover({ root: fx.root, mergeBase, files: [alone] });
		assert.equal(byFile.get(alone).result, 'could-not-replay');
		assert.match(byFile.get(alone).why, /tests\/integration \(not live\)/);

		// A reviewed state whose driver cannot run named files would run every package instead.
		write({ [driver]: 'raise SystemExit("ran everything")\n' });
		const named = checkFor(fx.root, at('botcore-connectors/tests/test_new.py'), {
			suites: await suitesOf(fx.root),
		});
		assert.match(named.reason, /cannot run named files/);
		assert.match(named.reason, /botcore-connectors\/tests\/test_new\.py/);
	});

	it('proves real added cases and catches a planted tautology in the same file against base', async () => {
		const fx = fixture();
		const write = (files) => {
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(dirname(join(fx.root, path)), { recursive: true });
				writeFileSync(join(fx.root, path), text);
			}
		};
		fx.git(['checkout', '-q', '-b', 'main']);
		write({
			'scripts/math.mjs': 'export const add = (a, b) => a - b;\n',
			'scripts/math.test.mjs': [
				"import assert from 'node:assert/strict';",
				"import test from 'node:test';",
				"import { add } from './math.mjs';",
				"test('zero stays zero', () => assert.equal(add(0, 0), 0));",
				'',
			].join('\n'),
			'scripts/run-tooling-tests.mjs':
				"export const testFiles = ['scripts/math.test.mjs', 'scripts/broken.test.mjs'];\n",
		});
		fx.git(['add', '.']);
		fx.git(['commit', '--quiet', '-m', 'base math']);
		fx.git(['checkout', '-q', '-b', 'fix-add']);

		const calls = [];
		const proofs = `${fx.root}-added-proofs`;
		temporary.push(proofs);

		// Branch fixes add(), adds a real catching test AND a planted tautology in the same file,
		// plus a file that fails to load on base and an unlisted file.
		write({
			'scripts/math.mjs': 'export const add = (a, b) => a + b;\n',
			'scripts/math.test.mjs': [
				"import assert from 'node:assert/strict';",
				"import test from 'node:test';",
				"import { add } from './math.mjs';",
				"test('zero stays zero', () => assert.equal(add(0, 0), 0));",
				"test('adds positive numbers', () => assert.equal(add(2, 3), 5));",
				"test('planted tautology', () => assert.equal(1, 1));",
				'',
			].join('\n'),
			'scripts/broken.test.mjs': [
				"import test from 'node:test';",
				"import './missing-on-base.mjs';",
				"test('cannot load on base', () => {});",
				'',
			].join('\n'),
			'scripts/unlisted.test.mjs': [
				"import test from 'node:test';",
				"test('not in gate list', () => {});",
				'',
			].join('\n'),
		});
		fx.git(['add', '.']);
		fx.git(['commit', '--quiet', '-m', 'fix add with mixed tests']);
		const branchHead = fx.git(['rev-parse', 'HEAD']).trim();

		// Switch back to main so --head proves the merged/committed change rather than the worktree!
		fx.git(['checkout', '-q', 'main']);

		const baseReport = reportTestChanges({ root: fx.root, base: 'main', head: branchHead });
		const addedProof = await proveAddedTests({
			root: fx.root,
			base: 'main',
			head: branchHead,
			mergeBase: baseReport.mergeBase,
			prover: (args) =>
				proveAddedFiles({
					...args,
					botcore: fakeBotcore(fx.root, calls),
					proofRoot: proofs,
					err: () => {},
				}),
		});

		assert.deepEqual(addedProof.summary, {
			total: 4,
			'failed-as-expected': 1,
			'passed-without-the-change': 1,
			'failed-otherwise': 1,
			'could-not-replay': 1,
			'timed-out': 0,
		});
		const byName = new Map(addedProof.cases.map((entry) => [entry.name, entry]));
		assert.equal(byName.get('adds positive numbers').result, 'failed-as-expected');
		assert.equal(byName.get('planted tautology').result, 'passed-without-the-change');
		assert.equal(byName.get('cannot load on base').result, 'failed-otherwise');
		assert.equal(byName.get('not in gate list').result, 'could-not-replay');

		// Worktree was cleaned up through Botcore's disk-remove-proof.
		assert.ok(
			calls.some((args) => args[0] === 'disk-remove-proof' && args[1] !== '--repo'),
			'expected disk-remove-proof cleanup call'
		);
		const markdown = formatReport({ ...baseReport, addedProof });
		assert.match(markdown, /### Added test proof/);
		assert.match(
			markdown,
			/\*\*failed-as-expected\*\* `scripts\/math\.test\.mjs:5` — `adds positive numbers`/
		);
		assert.match(
			markdown,
			/\*\*passed-without-the-change\*\* `scripts\/math\.test\.mjs:6` — `planted tautology`/
		);
	});

	it('writes no proofs.jsonl or afd-findings, reads run-tooling-tests from --head, supports --with and rejects symlinks at --head', async () => {
		const fx = fixture();
		const write = (files) => {
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(dirname(join(fx.root, path)), { recursive: true });
				writeFileSync(join(fx.root, path), text);
			}
		};
		fx.git(['checkout', '-q', '-b', 'main']);
		write({
			'scripts/calc.mjs': 'export const mul = (a, b) => a + b;\n',
			'scripts/run-tooling-tests.mjs': "export const testFiles = ['scripts/old.test.mjs'];\n",
		});
		fx.git(['add', '.']);
		fx.git(['commit', '--quiet', '-m', 'base calc']);
		fx.git(['checkout', '-q', '-b', 'feat-mul']);

		// New test file is ONLY registered in feat-mul's run-tooling-tests.mjs (NOT main's),
		// and uses a shared helper passed via --with.
		write({
			'scripts/calc.mjs': 'export const mul = (a, b) => a * b;\n',
			'scripts/helper.mjs': 'export const EXPECTED = 6;\n',
			'scripts/calc.test.mjs': [
				"import assert from 'node:assert/strict';",
				"import test from 'node:test';",
				"import { mul } from './calc.mjs';",
				"import { EXPECTED } from './helper.mjs';",
				"test('multiplies numbers', () => assert.equal(mul(2, 3), EXPECTED));",
				'',
			].join('\n'),
			'scripts/run-tooling-tests.mjs':
				"export const testFiles = ['scripts/old.test.mjs', 'scripts/calc.test.mjs'];\n",
		});
		symlinkSync('calc.mjs', join(fx.root, 'scripts/link-helper.mjs'));
		fx.git(['add', '.']);
		fx.git(['commit', '--quiet', '-m', 'add mul test and helper']);
		const featHead = fx.git(['rev-parse', 'HEAD']).trim();

		// Checkout main so working tree lacks scripts/calc.test.mjs in run-tooling-tests.mjs.
		fx.git(['checkout', '-q', 'main']);
		const proofState = `${fx.root}-isolated-state`;
		const proofs = `${fx.root}-head-proofs`;
		temporary.push(proofState, proofs);
		const calls = [];
		const env = { ...process.env, BOTCORE_PROOF_STATE: proofState };

		const baseReport = reportTestChanges({ root: fx.root, base: 'main', head: featHead });
		const addedProof = await proveAddedTests({
			root: fx.root,
			base: 'main',
			head: featHead,
			mergeBase: baseReport.mergeBase,
			withPaths: ['scripts/helper.mjs'],
			prover: (args) =>
				proveAddedFiles({
					...args,
					botcore: fakeBotcore(fx.root, calls),
					proofRoot: proofs,
					env,
					err: () => {},
				}),
		});
		assert.equal(addedProof.summary['failed-as-expected'], 1);
		assert.equal(addedProof.cases[0].name, 'multiplies numbers');
		assert.equal(addedProof.cases[0].result, 'failed-as-expected');
		// Criterion 4: zero writes to proofs.jsonl or .git/afd-findings.
		assert.equal(
			existsSync(proofState),
			false,
			'must not create BOTCORE_PROOF_STATE / proofs.jsonl'
		);
		assert.equal(
			existsSync(join(fx.root, '.git', 'afd-findings')),
			false,
			'must not create .git/afd-findings'
		);

		// Symlink at --head passed via --with must be refused cleanly as could-not-replay.
		const linkProof = await proveAddedTests({
			root: fx.root,
			base: 'main',
			head: featHead,
			mergeBase: baseReport.mergeBase,
			withPaths: ['scripts/link-helper.mjs'],
			prover: (args) =>
				proveAddedFiles({
					...args,
					botcore: fakeBotcore(fx.root, calls),
					proofRoot: proofs,
					env,
					err: () => {},
				}),
		});
		assert.equal(linkProof.summary['could-not-replay'], 1);
		assert.match(linkProof.cases[0].why, /link or not a regular file/);
	});

	it('matches real Botcore failing-tests-read output on Vitest titles with backslashes, :: and [tag]', {
		skip: needs({ uv: hasUv }),
	}, async () => {
		assertTools({ uv: hasUv });
		const proofEnv = `${mkdtempSync(join(tmpdir(), 'afd-botcore-vitest-'))}`;
		temporary.push(proofEnv);
		const botcore = botcoreFrom(repository, join(proofEnv, 'venv'));
		const vitestLog = [
			' FAIL  src/a.test.ts > suite > allows 127.0.0.1 or ::1 only',
			' FAIL  src/a.test.ts > handles [discovery]',
			' FAIL  src/a.test.ts > splits dir\\sub paths',
			'AssertionError: expected false to be true',
			'',
		].join('\n');
		const reply = await botcore(['failing-tests-read', '--exit-code', '1', '--json'], {
			input: vitestLog,
		});
		assert.equal(reply.code, 0, reply.stderr);
		const parsed = JSON.parse(reply.stdout);
		assert.equal(parsed.success, true);
		const results = classifyAddedCasesForFile(
			'src/a.test.ts',
			[
				{
					file: 'src/a.test.ts',
					language: 'JavaScript',
					name: 'allows 127.0.0.1 or ::1 only',
					line: 1,
					skipped: false,
				},
				{
					file: 'src/a.test.ts',
					language: 'JavaScript',
					name: 'handles [discovery]',
					line: 2,
					skipped: false,
				},
				{
					file: 'src/a.test.ts',
					language: 'JavaScript',
					name: 'splits dir\\sub paths',
					line: 3,
					skipped: false,
				},
				{
					file: 'src/a.test.ts',
					language: 'JavaScript',
					name: 'tautology',
					line: 4,
					skipped: false,
				},
			],
			{
				check: 'ci.yml (pkg)',
				result: 'failed-as-expected',
				failedCases: parsed.data.tests,
				addedCases: parsed.data.tests,
				rels: ['src/a.test.ts'],
			}
		);
		assert.deepEqual(
			results.map(({ name, result }) => [name, result]),
			[
				['allows 127.0.0.1 or ::1 only', 'failed-as-expected'],
				['handles [discovery]', 'failed-as-expected'],
				['splits dir\\sub paths', 'failed-as-expected'],
				['tautology', 'passed-without-the-change'],
			]
		);
	});

	it('forwards --timeout through proveAddedFiles so timed-out checks honor the documented flag (#5211)', async () => {
		const fx = fixture();
		const write = (files) => {
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(dirname(join(fx.root, path)), { recursive: true });
				writeFileSync(join(fx.root, path), text);
			}
		};
		fx.git(['checkout', '-q', '-b', 'main']);
		write({
			'scripts/slow.mjs': 'export const ok = () => false;\n',
			'scripts/slow.test.mjs': "import test from 'node:test';\ntest('existing', () => {});\n",
			'scripts/run-tooling-tests.mjs': "export const testFiles = ['scripts/slow.test.mjs'];\n",
		});
		fx.git(['add', '.']);
		fx.git(['commit', '--quiet', '-m', 'base slow']);
		fx.git(['checkout', '-q', '-b', 'fix-slow']);
		write({
			'scripts/slow.mjs': 'export const ok = () => true;\n',
			'scripts/slow.test.mjs': [
				"import assert from 'node:assert/strict';",
				"import test from 'node:test';",
				"import { setTimeout as delay } from 'node:timers/promises';",
				"import { ok } from './slow.mjs';",
				"test('existing', () => {});",
				"test('fails after 2s', async () => { await delay(2200); assert.equal(ok(), true); });",
				'',
			].join('\n'),
		});
		const calls = [];
		const proofs = `${fx.root}-timeout-proofs`;
		temporary.push(proofs);

		// 1 s limit stops the 2.2 s test and emits the documented --timeout hint.
		const timedOut = await proveAddedTests({
			root: fx.root,
			base: 'main',
			timeoutSeconds: 1,
			prover: (args) =>
				proveAddedFiles({
					...args,
					botcore: fakeBotcore(fx.root, calls),
					proofRoot: proofs,
					err: () => {},
				}),
		});
		assert.equal(timedOut.summary['timed-out'], 1);
		assert.match(
			timedOut.cases[0].why ?? '',
			/did not finish within 1s and was stopped \(raise it with --timeout\)/
		);

		// Raising timeoutSeconds lets the same proof finish and classify failed-as-expected.
		const raised = await proveAddedTests({
			root: fx.root,
			base: 'main',
			timeoutSeconds: 15,
			prover: (args) =>
				proveAddedFiles({
					...args,
					botcore: fakeBotcore(fx.root, calls),
					proofRoot: proofs,
					err: () => {},
				}),
		});
		assert.equal(raised.summary['failed-as-expected'], 1);
		assert.equal(raised.cases[0].result, 'failed-as-expected');
	});

	it('captures narrowed argv for a one-file Loam-style browser proof, keeps baseline strict, and leaves unsupported runners intact (#5211)', async () => {
		const fx = fixture();
		const write = (files) => {
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(dirname(join(fx.root, path)), { recursive: true });
				writeFileSync(join(fx.root, path), text);
			}
		};
		fx.git(['checkout', '-q', '-b', 'main']);
		write({
			'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
			'.github/workflows/loam.yml':
				'name: Loam\non:\n  pull_request:\n    paths:\n      - "packages/**"\n',
			'scripts/affected/suites.generated.mjs': `export const SUITES = [
	{
		workflow: 'loam.yml',
		tools: [],
		steps: [
			{ run: 'pnpm -F "@test/loam-web..." build' },
			{ run: 'pnpm -F @test/loam-web test:browser' },
			{ run: 'pnpm -F @test/unsupported test:playwright' },
		],
	},
];\n`,
			'packages/loam-web/package.json': JSON.stringify({
				name: '@test/loam-web',
				scripts: {
					build: 'echo build',
					test: 'vitest run --config vitest.config.ts',
					'test:browser':
						'pnpm -F @test/specimen build:host && vitest run --config vitest.browser.config.ts && vitest run --config vitest.conformance.config.ts',
				},
			}),
			'packages/loam-web/vitest.config.ts':
				"export default { test: { include: ['src/**/*.test.ts'] } };\n",
			'packages/loam-web/vitest.browser.config.ts':
				"export default { test: { include: ['test/browser/**/*.test.ts'] } };\n",
			'packages/loam-web/vitest.conformance.config.ts':
				"export default { test: { include: ['test/conformance/**/*.test.ts'] } };\n",
			'packages/loam-web/test/browser/shell.test.ts':
				"import { it } from 'vitest';\nit('existing browser case', () => {});\n",
			'packages/unsupported/package.json': JSON.stringify({
				name: '@test/unsupported',
				scripts: {
					test: 'playwright test --project=chromium',
				},
			}),
			'packages/unsupported/test/e2e.spec.ts':
				"import { test } from '@playwright/test';\ntest('existing e2e', () => {});\n",
		});
		fx.git(['add', '.']);
		fx.git(['commit', '--quiet', '-m', 'base loam workspace']);
		fx.git(['checkout', '-q', '-b', 'fix-loam']);

		// Add one Chromium browser case in loam-web and one case in the unsupported Playwright package.
		write({
			'packages/loam-web/test/browser/shell.test.ts':
				"import { it } from 'vitest';\n" +
				"it('existing browser case', () => {});\n" +
				"it('new browser regression', () => {});\n",
			'packages/unsupported/test/e2e.spec.ts':
				"import { test } from '@playwright/test';\n" +
				"test('existing e2e', () => {});\n" +
				"test('new playwright regression', () => {});\n",
		});

		// Fake `pnpm` binary capturing every invocation's argv & cwd.
		const fakeBin = mkdtempSync(join(tmpdir(), 'afd-fake-pnpm-'));
		temporary.push(fakeBin);
		const captureFile = join(fakeBin, 'argv.jsonl');
		const pnpmScript = join(fakeBin, 'pnpm-impl.mjs');
		writeFileSync(
			pnpmScript,
			`import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ cwd: process.cwd(), args }) + '\\n');
const mode = process.env.FAKE_PNPM_MODE ?? 'fail-added';
if (args[0] === 'install' || args.includes('build')) process.exit(0);
if (args.includes('build:host')) {
	if (mode === 'fail-setup') {
		console.error('host build failed');
		process.exit(1);
	}
	process.exit(0);
}
if (args[0] === 'exec' && args[1] === 'vitest') {
	const file = args.at(-1);
	if (mode === 'pass-silent') process.exit(0);
	if (mode === 'pass-tautology') {
		console.log('✓ ' + file + ' (2 tests)');
		process.exit(0);
	}
	// Vitest 5.1.2 when its output is not a terminal: the default reporter prints the summary
	// alone for a passing file; only the verbose reporter names each case under its file (#5431).
	const verbose = args.includes('--reporter=verbose');
	const summary = (files, tests) =>
		console.log('\\n Test Files  ' + files + '\\n      Tests  ' + tests + '\\n');
	console.log('\\n RUN  v5.1.2 ' + process.cwd() + '\\n');
	if (mode === 'pass-v5') {
		if (verbose) {
			console.log(' ✓ ' + file + ' > existing browser case 1ms');
			console.log(' ✓ ' + file + ' > new browser regression 1ms');
		}
		summary('1 passed (1)', '2 passed (2)');
		process.exit(0);
	}
	if (mode === 'pass-quiet') {
		summary('1 passed (1)', '2 passed (2)');
		process.exit(0);
	}
	if (mode === 'pass-wrong-file') {
		console.log(' ✓ test/browser/other.test.ts > existing browser case 1ms');
		summary('1 passed (1)', '1 passed (1)');
		process.exit(0);
	}
	if (mode === 'pass-skipped') {
		console.log(' ↓ ' + file + ' > existing browser case');
		console.log(' ↓ ' + file + ' > new browser regression');
		summary('1 skipped (1)', '2 skipped (2)');
		process.exit(0);
	}
	if (mode === 'empty') {
		console.error('No test files found, exiting with code 1');
		process.exit(1);
	}
	if (mode === 'fail-unrelated' || mode === 'fail-unrelated-silent') {
		if (mode === 'fail-unrelated') {
			console.log(' ✓ ' + file + ' > existing browser case 1ms');
			console.log(' ✓ ' + file + ' > new browser regression 1ms');
		}
		console.log(' FAIL  test/browser/other.test.ts > unrelated case');
		summary('1 failed | 1 passed (2)', '1 failed | 2 passed (3)');
		process.exit(1);
	}
	console.log(' FAIL  ' + file + ' > new browser regression');
	process.exit(1);
}
if (args.includes('@test/unsupported') && args.includes('test')) {
	console.log(' FAIL  test/e2e.spec.ts > new playwright regression');
	process.exit(1);
}
process.exit(0);
`
		);
		if (process.platform === 'win32') {
			writeFileSync(
				join(fakeBin, 'pnpm.cmd'),
				`@echo off\r\n"${process.execPath}" "${pnpmScript}" %*\r\n`
			);
		} else {
			const sh = join(fakeBin, 'pnpm');
			writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${pnpmScript}" "$@"\n`, {
				mode: 0o755,
			});
		}

		const calls = [];
		const baseBotcore = fakeBotcore(fx.root, calls);
		const vitestBotcore = async (args, opts) => {
			if (args[0] === 'failing-tests-read') {
				const tests = [];
				for (const line of String(opts?.input ?? '').split('\n')) {
					const m = /^\s*FAIL\s+(.+)$/.exec(line);
					if (m) tests.push(m[1].trim());
				}
				const code = Number(args[args.indexOf('--exit-code') + 1]);
				return {
					code: 0,
					stdout: JSON.stringify({
						success: true,
						data: {
							tests,
							other_failure: tests.length === 0 && code !== 0,
							reasons: [],
							exit_code: code,
						},
					}),
				};
			}
			return baseBotcore(args, opts);
		};

		const proofs = `${fx.root}-loam-proofs`;
		temporary.push(proofs);
		const pathSep = process.platform === 'win32' ? ';' : ':';
		const runWithMode = (mode) => {
			rmSync(captureFile, { force: true });
			return proveAddedTests({
				root: fx.root,
				base: 'main',
				prover: (args) =>
					proveAddedFiles({
						...args,
						botcore: vitestBotcore,
						// Fake pnpm builds nothing, so no make process needs the clock to catch up.
						sleep: async () => {},
						proofRoot: proofs,
						env: {
							...process.env,
							PATH: `${fakeBin}${pathSep}${process.env.PATH ?? ''}`,
							FAKE_PNPM_MODE: mode,
						},
						err: () => {},
					}),
			});
		};

		// 1. Supported Loam browser file targets only shell.test.ts (with build:host setup, no conformance),
		// while unsupported Playwright runner stays unnarrowed.
		const proven = await runWithMode('fail-added');
		assert.equal(proven.summary['failed-as-expected'], 2);
		const captured = readFileSync(captureFile, 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line));
		const vitestCalls = captured.filter(
			(entry) => entry.args[0] === 'exec' && entry.args[1] === 'vitest'
		);
		assert.equal(vitestCalls.length, 1);
		assert.deepEqual(vitestCalls[0].args, [
			'exec',
			'vitest',
			'run',
			'--reporter=verbose',
			'--no-color',
			'--config',
			'vitest.browser.config.ts',
			'--coverage.enabled=false',
			'test/browser/shell.test.ts',
		]);
		assert.match(vitestCalls[0].cwd.replaceAll('\\', '/'), /\/packages\/loam-web$/);
		assert.ok(
			captured.some((entry) => entry.args.includes('build:host')),
			'expected leading build:host prerequisite to run'
		);
		assert.equal(
			captured.some((entry) => entry.args.includes('vitest.conformance.config.ts')),
			false,
			'must not invoke unrelated conformance vitest config'
		);
		assert.ok(
			captured.some(
				(entry) =>
					entry.args.includes('@test/unsupported') &&
					entry.args.includes('test') &&
					!entry.args.includes('vitest')
			),
			'expected unsupported Playwright runner to run unnarrowed'
		);

		// 2. Strict baseline: failing build:host setup -> failed-otherwise (never failed-as-expected).
		const setupFail = await runWithMode('fail-setup');
		const browserSetupCase = setupFail.cases.find((c) => c.name === 'new browser regression');
		assert.equal(browserSetupCase.result, 'failed-otherwise');
		assert.match(browserSetupCase.why ?? '', /setup step failed/);

		// 3. Strict baseline: exit 0 without naming the target file -> failed-otherwise (notRun).
		const silentPass = await runWithMode('pass-silent');
		const browserSilentCase = silentPass.cases.find((c) => c.name === 'new browser regression');
		assert.equal(browserSilentCase.result, 'failed-otherwise');
		assert.match(browserSilentCase.why ?? '', /nothing in the check's output shows/);

		// 4. Strict baseline: passing tautology naming the file -> passed-without-the-change.
		const tautology = await runWithMode('pass-tautology');
		const browserTautCase = tautology.cases.find((c) => c.name === 'new browser regression');
		assert.equal(browserTautCase.result, 'passed-without-the-change');

		// 5. Vitest 5 out of a terminal (#5431): each mode's result for the added browser case.
		const browserCase = async (mode) =>
			(await runWithMode(mode)).cases.find((c) => c.name === 'new browser regression');
		// A quiet single-file pass, named by the verbose reporter: the check misses the defect.
		const v5 = await browserCase('pass-v5');
		assert.equal(v5.result, 'passed-without-the-change', v5.why);
		// Green counts alone, another file's pass, a skipped run or an empty run show nothing.
		for (const mode of ['pass-quiet', 'pass-wrong-file', 'pass-skipped']) {
			const item = await browserCase(mode);
			assert.equal(item.result, 'failed-otherwise', mode);
			assert.match(item.why ?? '', /nothing in the check's output shows/, mode);
		}
		const empty = await browserCase('empty');
		assert.equal(empty.result, 'failed-otherwise');
		assert.match(empty.why ?? '', /named no failing test/);
		// Another file's failure: this file's passed marks still show it ran and passed.
		const unrelated = await browserCase('fail-unrelated');
		assert.equal(unrelated.result, 'passed-without-the-change', unrelated.why);
		// ...and without them, the other file's failure is no evidence that this file ran.
		const unrelatedSilent = await browserCase('fail-unrelated-silent');
		assert.equal(unrelatedSilent.result, 'failed-otherwise');
		assert.match(unrelatedSilent.why ?? '', /nothing in the check's output shows/);
		// The added case failing is still caught.
		assert.equal((await browserCase('fail-added')).result, 'failed-as-expected');
	});
});
