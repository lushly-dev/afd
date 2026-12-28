import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readState, recordPath, run } from './findings.mjs';
import * as findingsChecks from './findings-checks.mjs';
import {
	checkFor,
	globPattern,
	pytestRuns,
	scriptCollects,
	scriptIn,
	stepKind,
	suitesOf,
	verboseVitest,
	vitestGlobs,
	vitestRuns,
} from './findings-checks.mjs';
import {
	belongsTo,
	botcoreFrom,
	cargoCasesRun,
	caseTitle,
	classifyFailure,
	clockWatch,
	commandFolders,
	commandPaths,
	commandResult,
	executeProofSession,
	LEFT,
	loadFailure,
	missingObjects,
	NOT_PROVEN,
	namesFile,
	PROOF_VERSION,
	proofRecordPath,
	proofStateDir,
	prove,
	pytestErrors,
	pythonSetupSteps,
	ranNoTest,
	readProofs,
	repositoryOf,
	runnerNotStarted,
	runsPytest,
	runsPythonTool,
	rustCases,
	rustOwn,
	slashed,
	stepSpawnSpec,
	stopProcessTree,
	taskkillCommand,
	vitestPassedFile,
	wasThere,
	writeInside,
} from './findings-prove.mjs';
import { proveAddedFiles } from './findings-prove-added.mjs';
import { driverRuns } from './findings-prove-classify.mjs';
import * as findingsRust from './findings-rust.mjs';
import {
	blank,
	declaresTestFile,
	fileCases,
	integrationTarget,
	modulePath,
	narrowCargo,
	parentFiles,
	spliceTests,
	testModule,
} from './findings-rust.mjs';
import {
	classifyAddedCasesForFile,
	formatReport,
	proveAddedTests,
	reportTestChanges,
} from './report-test-changes.mjs';
import { PROOF_VERDICTS } from './report-test-changes-proof.mjs';

const repository = join(dirname(fileURLToPath(import.meta.url)), '..');
const hasUv = spawnSync('uv', ['--version'], { stdio: 'ignore' }).status === 0;
const hasCargo = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
/**
 * A test that needs real tools skips without them on a machine that lacks them, but never where
 * `AFD_REQUIRE_TOOLS=1`: ci.yml sets it and installs uv (its runner has cargo), so there a missing
 * tool fails the test instead of passing it unrun (lushly-dev/afd#3260).
 */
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
// Every run here, in this process and in the processes it starts, takes its temporary
// directories from one of its own, so that the `afd-proof-*` log folders a proof keeps for a
// person to read are removed with it (#3989).
const ownTemporary = realpathSync(mkdtempSync(join(tmpdir(), 'afd-findings-prove-test-')));
// A compiler cache daemon can outlive this suite and retain its deleted temp root.
// Empty values also override Cargo config. Keep the real rustc and Cargo proof steps.
process.env.RUSTC_WRAPPER = '';
process.env.RUSTC_WORKSPACE_WRAPPER = '';
for (const name of ['TMPDIR', 'TMP', 'TEMP']) process.env[name] = ownTemporary;
const temporary = [];
after(() => {
	for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
	rmSync(ownTemporary, { recursive: true, force: true });
});

/** The environment for fixtures: none of the hook's GIT_ variables, and not this runner's context. */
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

// ---------------------------------------------------------------------------------------------
// Tests inside a Rust source file.

const REVIEWED = `use std::fmt;

pub fn add(a: i32, b: i32) -> i32 {
    a - b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_zero() {
        assert_eq!(add(0, 0), 0);
    }
}
`;
const FIXED = `use std::fmt;

pub fn add(a: i32, b: i32) -> i32 {
    a + b // was a - b: "}" in a comment
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_zero() {
        assert_eq!(add(0, 0), 0);
    }

    #[test]
    fn adds_two() {
        let brace = '{';
        let text = r#"a } b"#;
        assert_eq!(add(1, 2), 3, "{brace}{text}");
    }
}
`;

describe('tests inside a Rust source file', () => {
	it('blanks comments, strings and character literals but keeps offsets', () => {
		const source = `let a = "}"; // {\nlet b = '{'; let c = r#"}"#; /* { /* } */ */ x`;
		const code = blank(source);
		assert.equal(code.length, source.length);
		assert.ok(!/[{}]/.test(code), code);
		assert.match(code, /\n/);
		assert.equal(blank("fn f<'a>(x: &'a str) {}"), "fn f<'a>(x: &'a str) {}");
	});

	it('applies the current module to the reviewed file apart from the fix', () => {
		const spliced = spliceTests(REVIEWED, FIXED);
		assert.deepEqual(spliced.cases, ['adds_two']);
		assert.equal(spliced.module, 'tests');
		assert.match(spliced.source, /a - b\n/, 'the reviewed code stays');
		assert.doesNotMatch(spliced.source, /a \+ b/, 'the fix does not come along');
		assert.match(spliced.source, /fn adds_two/);
		assert.equal(spliced.source.match(/#\[cfg\(test\)\]/g).length, 1);
	});

	it('adds the module to a reviewed file that had none', () => {
		const bare = REVIEWED.slice(0, REVIEWED.indexOf('#[cfg(test)]'));
		const spliced = spliceTests(bare, FIXED);
		assert.deepEqual(spliced.cases, ['keeps_zero', 'adds_two']);
		assert.match(spliced.source, /a - b\n\}\n\n#\[cfg\(test\)\]/);
	});

	it('counts a changed case and skips a nested module', () => {
		const changed = FIXED.replace('add(0, 0), 0', 'add(0, 1), 1').replace(
			'    #[test]\n    fn adds_two',
			'    mod inner {\n        #[test]\n        fn hidden() {}\n    }\n\n    #[test]\n    fn adds_two'
		);
		assert.deepEqual(spliceTests(REVIEWED, changed).cases, ['keeps_zero', 'adds_two']);
	});

	it('says why the cases cannot be told from the fix', () => {
		assert.match(spliceTests(null, FIXED).reason, /file is new/);
		assert.match(spliceTests(REVIEWED, REVIEWED).reason, /adds or changes no case/);
		assert.match(
			spliceTests(REVIEWED, `${FIXED}\n#[cfg(test)]\nfn helper() {}\n`).reason,
			/2 #\[cfg\(test\)\] items/
		);
		assert.match(
			spliceTests(REVIEWED, `${FIXED}\n#[test]\nfn stray() {}\n`).reason,
			/a test outside its test module/
		);
		assert.match(spliceTests(REVIEWED, 'pub fn x() {}\n').reason, /no #\[cfg\(test\)\] module/);
		assert.match(testModule('#[cfg(test)]\nuse x;\n').reason, /not an inline module/);
	});

	it('ends a case at its function, so an item after it is not part of it', () => {
		const helper = FIXED.replace(
			'    #[test]\n    fn adds_two',
			'    fn helper() -> i32 {\n        1\n    }\n\n    #[test]\n    fn adds_two'
		);
		const edited = helper.replace('        1\n', '        2\n');
		// Only the helper changed: keeps_zero is the same case, adds_two is new.
		assert.deepEqual(spliceTests(REVIEWED, edited).cases, ['adds_two']);
	});

	it('takes a test module kept in a file of its own whole', () => {
		assert.deepEqual(parentFiles('src/a/tests.rs'), ['src/a.rs', 'src/a/mod.rs']);
		assert.deepEqual(parentFiles('src/tests.rs'), ['src/lib.rs', 'src/main.rs']);
		assert.ok(declaresTestFile('pub fn a() {}\n#[cfg(test)]\nmod tests;\n', 'tests'));
		assert.ok(!declaresTestFile('// #[cfg(test)] mod tests;\n', 'tests'));
		assert.ok(!declaresTestFile('#[cfg(test)]\nmod tests {\n}\n', 'tests'));
		const before = 'use super::*;\n\n#[test]\nfn old() {\n    assert!(true);\n}\n';
		const after = `${before}\n#[test]\nfn new_case() {\n    assert!(false);\n}\n`;
		assert.deepEqual(fileCases(before, after), { cases: ['new_case'] });
		assert.match(fileCases(before, before).reason, /adds or changes no case/);
		const found = rustCases({
			path: 'src/a/tests.rs',
			rust: { crate: '.', integration: false, module: 'a::tests' },
			reviewed: before,
			current: Buffer.from(after),
			covered: false,
			parent: '#[cfg(test)]\nmod tests;\n',
		});
		assert.equal(found.prefix, 'a::tests::');
		assert.deepEqual(found.cases, ['a::tests::new_case']);
		// A covered reason's cases are the reviewed module's own.
		const covered = rustCases({
			path: 'src/add.rs',
			rust: { crate: '.', integration: false, module: 'add' },
			reviewed: REVIEWED,
			current: null,
			covered: true,
			parent: null,
		});
		assert.deepEqual(covered, {
			source: null,
			prefix: 'add::tests::',
			cases: ['add::tests::keeps_zero'],
		});
	});

	it('names the module path a file has in its crate', () => {
		assert.equal(modulePath('src/lib.rs'), '');
		assert.equal(modulePath('src/main.rs'), '');
		assert.equal(modulePath('src/bin/tool.rs'), '');
		assert.equal(modulePath('src/approval/admission.rs'), 'approval::admission');
		assert.equal(modulePath('src/approval/mod.rs'), 'approval');
		assert.equal(modulePath('tests/vectors.rs'), null);
		assert.equal(modulePath('src/bad-name.rs'), null);
	});
});

// ---------------------------------------------------------------------------------------------
// Which check a file belongs to, as pnpm verify plans it here.

describe('the check a test file belongs to', () => {
	it('reads each kind of step', () => {
		assert.equal(stepKind('cargo test --locked --no-fail-fast'), 'test');
		assert.equal(stepKind('cargo clippy --locked --all-targets -- -D warnings'), null);
		assert.equal(stepKind('cargo fmt --check'), null);
		assert.equal(stepKind('uv sync --frozen --all-extras'), 'setup');
		assert.equal(stepKind('uv run --locked pytest tests/ -q'), 'test');
		assert.equal(stepKind('uv run --locked ruff check .'), null);
		assert.equal(stepKind('pnpm -F @lushly-dev/loam-web test:mounted'), 'test');
		assert.equal(stepKind('pnpm -F "@lushly-dev/loam-web..." build'), 'build');
		assert.equal(stepKind('pnpm -F @lushly-dev/violet-elements typecheck'), null);
		assert.equal(stepKind('uv run --frozen python scripts/package_tests.py'), 'test');
		assert.equal(stepKind('uv run --frozen python scripts/package_smoke.py'), null);
		assert.equal(stepKind('cmake --preset dev'), 'build');
		assert.equal(stepKind('ctest --preset dev'), 'test');
	});

	it('bounds added pytest proofs to collected files relative to the step (#5452)', () => {
		const cwd = 'endpoints/botcore/plugins/botcore-factory';
		const shell = 'uv run --frozen pytest -q';
		const step = { kind: 'test', cwd, shell, label: shell };
		const file = 'tests/test_gateway_maintenance.py';
		const added = (path) => ({ source: 'added', tests: [`${cwd}/${path}`] });
		const jobs = [added(file)];
		const run = findingsChecks.pytestProofStep(step, jobs);
		assert.equal(run.cwd, cwd);
		assert.equal(run.file, 'uv');
		assert.deepEqual(run.args, ['run', '--frozen', 'pytest', '-q', '-rA', file]);
		assert.deepEqual(
			findingsChecks.pytestProofStep(step, [added('-test.py'), added('@test.py')]).args.slice(-2),
			['./-test.py', './@test.py']
		);
		const nested = 'tests/deep/test_a b.py';
		const scoped = 'uv run --locked pytest tests/ --ignore=tests/live --ignore tests/slow -q';
		const multiple = findingsChecks.pytestProofStep({ ...step, shell: scoped }, [
			...jobs,
			added(nested),
			added('tests/live/test_a.py'),
			added('tests/slow/test_b.py'),
			added('other/test_c.py'),
		]);
		assert.deepEqual(multiple.args, [
			'run',
			'--locked',
			'pytest',
			'--ignore=tests/live',
			'--ignore',
			'tests/slow',
			'-q',
			'-rA',
			file,
			nested,
		]);
		assert.equal(
			findingsChecks.pytestProofStep({ ...step, shell: scoped }, [added('tests/live/test_a.py')]),
			null
		);
		assert.equal(
			findingsChecks.pytestProofStep(step, [{ source: 'review', tests: [file] }]).shell,
			`${shell} -rA`
		);
		assert.equal(step.shell, shell);
	});

	it('reads which files a pytest command collects', () => {
		const run = 'uv run --frozen pytest tests/ --ignore=tests/integration -q';
		assert.ok(pytestRuns(run, 'tests/test_a.py'));
		assert.ok(!pytestRuns(run, 'tests/integration/test_b.py'));
		assert.ok(!pytestRuns(run, 'packages/x/tests/test_c.py'));
		assert.ok(pytestRuns('uv run pytest -q', 'tests/test_a.py'));
		assert.ok(pytestRuns('uv run pytest -m "not live" -q', 'tests/test_a.py'));
		assert.ok(!pytestRuns('uv run python scripts/package_tests.py', 'tests/test_a.py'));
	});

	// #3696: a browser or e2e test runs in its own workflow's script, not ci.yml's `test`.
	it('maps a browser test file to the workflow step whose script runs it', () => {
		const testSteps = (check) =>
			check.steps.filter((step) => step.kind === 'test').map((step) => step.label);
		const health = checkFor(
			repository,
			'endpoints/health-dashboard/test/browser/rendering.test.ts'
		);
		assert.equal(health.id, 'health-dashboard.yml (@lushly-dev/health-dashboard: test:browser)');
		assert.deepEqual(testSteps(health), ['pnpm -F @lushly-dev/health-dashboard test:browser']);
		assert.ok(health.steps.some((step) => step.kind === 'build'));
		assert.equal(
			checkFor(repository, 'endpoints/health-dashboard/src/report/trend.test.ts').id,
			'ci.yml (@lushly-dev/health-dashboard)'
		);
		// Loam's browser config leaves the walk out; its own script runs it.
		const loam = (file) => testSteps(checkFor(repository, `endpoints/loam/packages/web/${file}`));
		assert.deepEqual(loam('test/browser/shell.test.ts'), [
			'pnpm -F @lushly-dev/loam-web test:browser',
		]);
		assert.deepEqual(loam('test/browser/documents/walk.test.ts'), [
			'pnpm -F @lushly-dev/loam-web test:walk',
		]);
		// Two scripts of one workflow are two checks, so their findings are not proven as one group.
		const loamId = (file) => checkFor(repository, `endpoints/loam/packages/web/${file}`).id;
		assert.notEqual(
			loamId('test/browser/shell.test.ts'),
			loamId('test/browser/documents/walk.test.ts')
		);
		// A script's own file filters are read: the hosted image test is test:image's alone.
		// Whether a step that runs test:image is planned depends on the machine's tools.
		const image = checkFor(
			repository,
			'endpoints/loam/packages/web/test/hosted/image/image.test.ts'
		);
		if (image.reason) assert.match(image.reason, /the script that does \(test:image\)/);
		else assert.deepEqual(testSteps(image), ['pnpm -F @lushly-dev/loam-web test:image']);
		// A `node --test` script that names the file runs it.
		assert.match(
			checkFor(
				repository,
				'foundations/fast-af/packages/violet-elements/scripts/check-attribute-taxonomy.test.mjs'
			).reason,
			/the script that does \(taxonomy:check\)/
		);
		assert.match(
			checkFor(repository, 'packages/examples/todo/dx/cleanup.test.ts').reason,
			/the script that does \(test:interop\)/
		);
		// A package with no `test` script (#3539): its suite's own script.
		const violet = checkFor(
			repository,
			'foundations/fast-af/packages/violet-elements/src/confirm-dialog/violet-confirm-dialog.cancel.spec.ts'
		);
		assert.deepEqual(testSteps(violet), ['pnpm -F @lushly-dev/violet-elements test:browser']);
		// Specimen's unit config leaves its browser suites out by a const array it spreads, and no
		// planned step runs test:browser by name: refused, naming the command that runs it.
		assert.match(
			checkFor(repository, 'foundations/specimen/src/panel-walk.browser.test.ts').reason,
			/does not run[\s\S]*pnpm -F @lushly-dev\/specimen test:browser/
		);
		assert.equal(
			checkFor(repository, 'packages/core/src/actor.test.ts').id,
			'ci.yml (@lushly-dev/afd-core)'
		);
	});

	it('reads which files a vitest config collects', () => {
		assert.ok(globPattern('test/browser/**/*.test.ts').test('test/browser/a/b.test.ts'));
		assert.ok(globPattern('test/browser/**/*.test.ts').test('test/browser/b.test.ts'));
		assert.ok(!globPattern('src/**/*.test.ts').test('test/browser/b.test.ts'));
		assert.ok(globPattern('src/**/*.{test,spec}.ts').test('src/a.spec.ts'));
		const config = `export default defineConfig({
	test: {
		// a comment naming 'test/ignored/**'
		include: [
			'test/browser/**/*.test.ts',
		],
		exclude: ['test/browser/walk.test.ts'],
		coverage: { include: ['src/**/*.ts'], exclude: ['**/*.test.ts'] },
	},
});`;
		assert.deepEqual(vitestGlobs(config), {
			include: ['test/browser/**/*.test.ts'],
			exclude: ['test/browser/walk.test.ts'],
		});
		assert.deepEqual(
			vitestGlobs("export default { test: { coverage: { include: ['src/**'] } } };"),
			{
				include: null,
				exclude: [],
			}
		);
		assert.equal(
			scriptIn('pnpm -F x test:browser', { test: '', 'test:browser': '' }),
			'test:browser'
		);
		assert.equal(scriptIn('pnpm -F x build', { test: '' }), null);
		// A glob's `/**/` is not a comment; a const array the file declares is read when spread.
		assert.deepEqual(
			vitestGlobs(`/* note */ const slow = ['test/slow/**/*.test.ts'];
export default { test: { include: ['test/**/*.test.ts'], exclude: [...configDefaults.exclude, ...slow] } };`),
			{ include: ['test/**/*.test.ts'], exclude: ['test/slow/**/*.test.ts'] }
		);
		// A coverage block before the lists is removed whole; a conditional spread is unknown.
		assert.deepEqual(
			vitestGlobs(`export default { test: { coverage: { exclude: ['src/**'] }, include: ['a/**/*.test.ts'],
	exclude: [...(process.platform === 'win32' ? ['a/[x].test.ts'] : []), 'a/b.test.ts'] } };`),
			{ include: ['a/**/*.test.ts'], exclude: null }
		);
		assert.deepEqual(vitestGlobs('export default { test: { include: [...files] } };'), {
			include: null,
			exclude: [],
		});
		// `...base.test` takes the lists the imported config names, or is unknown without it.
		const extending = `import base from './vitest.config.js';
export default { test: { ...base.test, exclude: ['test/b.test.ts'] } };`;
		assert.deepEqual(vitestGlobs(extending), { include: null, exclude: ['test/b.test.ts'] });
		assert.deepEqual(
			vitestGlobs(extending, () => ({ include: ['test/**/*.test.ts'], exclude: [] })),
			{ include: ['test/**/*.test.ts'], exclude: ['test/b.test.ts'] }
		);
		assert.deepEqual(
			vitestRuns('pnpm build && vitest run --config a.config.ts test/x && vitest --exclude "y/**"'),
			[
				{ config: 'a.config.ts', filters: ['test/x'], exclude: [], once: true },
				{ config: null, filters: [], exclude: ['y/**'], once: false },
			]
		);
		const dir = 'endpoints/health-dashboard';
		const scripts = JSON.parse(readFileSync(join(repository, dir, 'package.json'), 'utf8')).scripts;
		assert.equal(
			scriptCollects(repository, dir, scripts.test, 'test/browser/rendering.test.ts'),
			false
		);
		assert.equal(
			scriptCollects(repository, dir, scripts['test:browser'], 'test/browser/rendering.test.ts'),
			true
		);
		assert.equal(scriptCollects(repository, dir, 'node --test', 'test/a.test.ts'), null);
		// Naming the file runs it only for a `node --test` command: not a lint, not `--exclude`.
		assert.equal(
			scriptCollects(repository, dir, 'node --test test/a.test.mjs', 'test/a.test.mjs'),
			true
		);
		assert.equal(
			scriptCollects(repository, dir, 'biome check test/a.test.ts', 'test/a.test.ts'),
			null
		);
		assert.equal(
			scriptCollects(
				repository,
				dir,
				'vitest run --exclude test/browser/rendering.test.ts',
				'test/browser/rendering.test.ts'
			),
			false
		);
		// A flag not read may take a value, so the run is unknown; a `./` filter is the path.
		assert.equal(
			scriptCollects(repository, dir, 'vitest run --pool forks', 'src/report/trend.test.ts'),
			null
		);
		assert.equal(
			scriptCollects(repository, dir, 'vitest run ./src/', 'src/report/trend.test.ts'),
			true
		);
		// An escaped quote or a regular expression does not end a string early.
		assert.deepEqual(
			vitestGlobs(`const r = /'[/]/g; const s = 'it\\'s';
export default { test: { include: ['a/**/*.test.ts'], exclude: ['a/**/b.test.ts'] } };`),
			{ include: ['a/**/*.test.ts'], exclude: ['a/**/b.test.ts'] }
		);
	});

	it('maps this repository’s files to the steps pnpm verify runs for them', () => {
		const tooling = checkFor(repository, 'scripts/findings.test.mjs');
		assert.equal(tooling.id, 'ci.yml (tooling tests)');
		// node:test before 23 writes TAP to a pipe, which names a case without its file.
		assert.deepEqual(tooling.steps[0].args, ['--test', '--test-reporter=spec']);
		const core = checkFor(repository, 'packages/core/src/actor.test.ts');
		assert.equal(core.id, 'ci.yml (@lushly-dev/afd-core)');
		assert.deepEqual(
			core.steps.map((step) => step.kind),
			['build', 'test']
		);
		assert.ok(core.steps[0].args.includes('@lushly-dev/afd-core...'));
		const rust = checkFor(repository, 'packages/rust/src/approval/admission.rs');
		assert.equal(rust.id, 'rust.yml (packages/rust)');
		assert.ok(rust.steps.every((step) => step.shell.startsWith('cargo test')));
		assert.deepEqual(rust.rust, {
			binaries: ['afd'],
			crate: 'packages/rust',
			integration: false,
			module: 'approval::admission',
			package: 'afd',
		});
		assert.equal(
			checkFor(repository, 'packages/rust/tests/app_calls_vectors.rs').rust.integration,
			true
		);
		const python = checkFor(repository, 'python/tests/test_server.py');
		assert.deepEqual(
			python.steps.map((step) => step.kind),
			['setup', 'test']
		);
		assert.match(checkFor(repository, 'README.md').reason, /not a test file/);
		// The build a scenario needs is kept, and a file core pytest skips goes to its driver.
		const botcore = checkFor(repository, 'endpoints/botcore/tests/test_gate_outcome_scenarios.py');
		assert.ok(
			botcore.steps.some((step) => step.kind === 'build' && /afd-testing/.test(step.label))
		);
		assert.ok(botcore.steps.some((step) => /pytest tests\//.test(step.label)));
		// A file only the sibling packages' driver runs is a check of its own package's (#5846).
		const siblings = gitIn(repository)(['ls-files', '-z', '--', 'endpoints/botcore/**/test_*.py'])
			.split('\0')
			.filter((path) => path && !/^endpoints\/botcore\/tests\/(?!integration\/)/.test(path));
		const checks = new Map(siblings.map((path) => [path, checkFor(repository, path)]));
		assert.deepEqual(
			[...new Set([...checks.values()].map((check) => check.reason ?? check.id))].sort(),
			[
				'botcore-factory.yml (endpoints/botcore/plugins/botcore-factory)',
				'botcore.yml (endpoints/botcore/botcore-connectors: package_tests.py)',
				'botcore.yml (endpoints/botcore/packages/botcore-agents: package_tests.py)',
				'botcore.yml (endpoints/botcore/packages/botcore-llm: package_tests.py)',
				'botcore.yml (endpoints/botcore/packages/botcore-memory: package_tests.py)',
				'botcore.yml (endpoints/botcore/plugins/botcore-teams: package_tests.py)',
				'botcore.yml (endpoints/botcore: package_tests.py)',
			]
		);
		const connectors = checks.get('endpoints/botcore/botcore-connectors/tests/test_auth.py');
		assert.equal(connectors.cwd, 'endpoints/botcore/botcore-connectors');
		assert.ok(connectors.steps.some((step) => step.kind === 'setup'));
		const driver = connectors.steps.find((step) => step.driver);
		assert.equal(driver.cwd, 'endpoints/botcore');
		assert.equal(
			findingsChecks.driverProofStep(driver, [
				{ tests: ['endpoints/botcore/botcore-connectors/tests/test_auth.py'] },
			]).label,
			'uv run --frozen python scripts/package_tests.py --only botcore-connectors/tests/test_auth.py'
		);
		assert.deepEqual(checkFor(repository, 'packages/rust/src/builtin_names.rs').rust.binaries, [
			'afd',
		]);
		const cpp = checkFor(repository, 'packages/cpp/tests/command_test.cpp');
		assert.equal(cpp.id, 'cpp.yml (packages/cpp)');
		assert.equal(cpp.cpp.target, 'afd_tests');
		assert.deepEqual(cpp.cpp.ctests, ['afd_tests']);
		assert.match(
			checkFor(repository, 'packages/cpp/src/command.cpp').reason,
			/not a source of any CTest test target/
		);
		// The tooling gate runs only the files it lists.
		assert.match(
			checkFor(repository, 'scripts/unlisted.test.mjs', { tooling: ['scripts/a.test.mjs'] }).reason,
			/not in scripts\/run-tooling-tests\.mjs/
		);
	});

	it('narrows supported Vitest package steps to the target test files and leaves unsupported runners intact (#5211)', () => {
		const { narrowJsSteps, narrowVitestStep } = findingsChecks;
		assert.equal(typeof narrowJsSteps, 'function');
		assert.equal(typeof narrowVitestStep, 'function');
		const narrow = (file) => {
			const check = checkFor(repository, file);
			const rest = check.steps.filter((step) => step.kind !== 'build' && step.kind !== null);
			return narrowJsSteps(repository, rest, check.js, [{ tests: [file] }]);
		};

		// Loam web browser test: preserves build:host setup, targets only the browser file, skips conformance.
		const loamBrowser = narrow('endpoints/loam/packages/web/test/browser/shell.test.ts');
		assert.deepEqual(
			loamBrowser.map((step) => ({
				kind: step.kind,
				cwd: step.cwd,
				file: step.file,
				args: step.args,
				shell: step.shell,
			})),
			[
				{
					kind: 'setup',
					cwd: 'endpoints/loam/packages/web',
					file: 'pnpm',
					args: ['-F', '@lushly-dev/specimen', 'build:host'],
					shell: undefined,
				},
				{
					kind: 'test',
					cwd: 'endpoints/loam/packages/web',
					file: 'pnpm',
					args: [
						'exec',
						'vitest',
						'run',
						'--config',
						'vitest.browser.config.ts',
						'--coverage.enabled=false',
						'test/browser/shell.test.ts',
					],
					shell: undefined,
				},
			]
		);

		// Loam web conformance test: runs build:host setup + conformance config only, skips browser suite.
		const loamConformance = narrow(
			'endpoints/loam/packages/web/test/conformance/indexeddb.test.ts'
		);
		assert.equal(loamConformance.length, 2);
		assert.deepEqual(loamConformance[1].args, [
			'exec',
			'vitest',
			'run',
			'--config',
			'vitest.conformance.config.ts',
			'--coverage.enabled=false',
			'test/conformance/indexeddb.test.ts',
		]);

		// Both a browser file and a conformance file in the same group run each config narrowed to its own file.
		const browserCheck = checkFor(
			repository,
			'endpoints/loam/packages/web/test/browser/shell.test.ts'
		);
		const both = narrowJsSteps(
			repository,
			browserCheck.steps.filter((step) => step.kind !== 'build' && step.kind !== null),
			browserCheck.js,
			[
				{ tests: ['endpoints/loam/packages/web/test/browser/shell.test.ts'] },
				{ tests: ['endpoints/loam/packages/web/test/conformance/indexeddb.test.ts'] },
			]
		);
		assert.equal(both.length, 3);
		assert.equal(both[0].kind, 'setup');
		assert.equal(both[1].args.at(-1), 'test/browser/shell.test.ts');
		assert.equal(both[2].args.at(-1), 'test/conformance/indexeddb.test.ts');

		// Loam renderer: preserves trailing --project flags from each workflow step.
		const renderer = narrow('endpoints/loam/packages/renderer/test/browser/mount.test.ts');
		assert.ok(renderer.length >= 2);
		assert.deepEqual(renderer[0].args, [
			'exec',
			'vitest',
			'run',
			'--config',
			'vitest.browser.config.ts',
			'--project',
			'chromium',
			'--coverage.enabled=false',
			'test/browser/mount.test.ts',
		]);
		assert.deepEqual(renderer[1].args, [
			'exec',
			'vitest',
			'run',
			'--config',
			'vitest.browser.config.ts',
			'--project',
			'firefox',
			'--coverage.enabled=false',
			'test/browser/mount.test.ts',
		]);

		// Loam hosted / production / mounted: preserves --exclude, replaces folder filter, keeps build:umbel setup.
		const hosted = narrow('endpoints/loam/packages/web/test/hosted/profile.test.ts');
		assert.deepEqual(hosted[0].args, [
			'exec',
			'vitest',
			'run',
			'--config',
			'vitest.hosted.config.ts',
			'--exclude',
			'test/hosted/production/**',
			'--exclude',
			'test/hosted/mounted/**',
			'--exclude',
			'test/hosted/image/**',
			'--coverage.enabled=false',
			'test/hosted/profile.test.ts',
		]);
		const production = narrow('endpoints/loam/packages/web/test/hosted/production/tls.test.ts');
		assert.deepEqual(production[0].args, [
			'exec',
			'vitest',
			'run',
			'--config',
			'vitest.hosted.config.ts',
			'--coverage.enabled=false',
			'test/hosted/production/tls.test.ts',
		]);
		const mounted = narrow('endpoints/loam/packages/web/test/mounted/relay.test.ts');
		assert.equal(mounted[0].kind, 'setup');
		assert.equal(mounted[0].file, 'pnpm');
		assert.deepEqual(mounted[0].args, ['-F', '@lushly-dev/loam-web', 'build:umbel']);
		assert.equal(mounted[1].args.at(-1), 'test/mounted/relay.test.ts');

		// Violet elements (`vitest --run --coverage`): strips --coverage and disables thresholds on 1-file run.
		const violet = narrow(
			'foundations/fast-af/packages/violet-elements/src/button/violet-button.spec.ts'
		);
		assert.deepEqual(violet[0].args, [
			'exec',
			'vitest',
			'run',
			'--coverage.enabled=false',
			'src/button/violet-button.spec.ts',
		]);

		// Standard ci.yml Vitest package (`pnpm -r --filter <pkg> run --if-present test`).
		const core = narrow('packages/core/src/actor.test.ts');
		assert.deepEqual(core[0].args, [
			'exec',
			'vitest',
			'run',
			'--coverage.enabled=false',
			'src/actor.test.ts',
		]);
		assert.equal(core[0].cwd, 'packages/core');
		// The proof runs a narrowed step with only the verbose reporter, uncoloured (#5431).
		const verbose = verboseVitest({
			...core[0],
			args: [
				...core[0].args.slice(0, 3),
				'--reporter',
				'dot',
				'--reporter=junit',
				'--pool',
				'forks',
				'src/actor.test.ts',
			],
		});
		assert.deepEqual(verbose.args, [
			'exec',
			'vitest',
			'run',
			'--reporter=verbose',
			'--no-color',
			'--pool',
			'forks',
			'src/actor.test.ts',
		]);
		assert.equal(verbose.label, `pnpm ${verbose.args.join(' ')}`);

		// Unsupported runner (fast-element non-Vitest script): kept completely untouched.
		const fastElement = narrow(
			'foundations/fast-af/packages/element/packages/fast-element/src/dom.spec.ts'
		);
		assert.deepEqual(fastElement[0].args, [
			'-r',
			'--filter',
			'@lushly-dev/fast-element',
			'run',
			'--if-present',
			'test',
		]);

		// Synthetic unsupported shapes all return null (fail-closed fallback to unnarrowed step).
		const tmp = mkdtempSync(join(tmpdir(), 'afd-narrow-unsupported-'));
		temporary.push(tmp);
		const writePkg = (dir, pkg, configs = {}) => {
			mkdirSync(join(tmp, dir), { recursive: true });
			writeFileSync(join(tmp, dir, 'package.json'), JSON.stringify(pkg));
			for (const [name, content] of Object.entries(configs)) {
				writeFileSync(join(tmp, dir, name), content);
			}
		};
		writePkg(
			'pkg',
			{
				name: '@test/pkg',
				scripts: {
					playwright: 'playwright test --project=chromium',
					custom: 'node scripts/run-tests.mjs',
					watch: 'vitest --watch',
					unknownFlag: 'vitest run --pool forks',
					passEmpty: 'vitest run --passWithNoTests',
					overrideRoot: 'vitest run --root other',
					orChain: 'vitest run || echo fallback',
					trailingCheck: 'vitest run && node scripts/post.mjs',
					envExpand: 'vitest run $EXTRA',
					multiUnreadable: 'vitest run --config a.config.ts && vitest run --config b.config.ts',
					leadingDash: 'vitest run --config a.config.ts',
					unconstrained: 'vitest run',
				},
			},
			{
				'a.config.ts': "export default { test: { include: ['src/**/*.test.ts'] } };\n",
				'b.config.ts': 'export default { test: { include: dynamicList } };\n',
			}
		);
		for (const scriptName of [
			'playwright',
			'custom',
			'watch',
			'unknownFlag',
			'passEmpty',
			'overrideRoot',
			'orChain',
			'trailingCheck',
			'envExpand',
			'multiUnreadable',
		]) {
			const step = {
				label: `pnpm -F @test/pkg ${scriptName}`,
				kind: 'test',
				shell: `pnpm -F @test/pkg ${scriptName}`,
				cwd: '',
			};
			assert.equal(
				narrowVitestStep(tmp, step, {
					pkgName: '@test/pkg',
					pkgDir: 'pkg',
					targetFiles: ['src/a.test.ts'],
				}),
				null,
				`expected null for unsupported script ${scriptName}`
			);
		}
		// Excluded / non-matching file returns null rather than bypassing config filters.
		assert.equal(
			narrowVitestStep(
				tmp,
				{
					label: 'pnpm -F @test/pkg leadingDash',
					kind: 'test',
					shell: 'pnpm -F @test/pkg leadingDash',
					cwd: '',
				},
				{ pkgName: '@test/pkg', pkgDir: 'pkg', targetFiles: ['other/a.test.ts'] }
			),
			null
		);
		// Leading `-` file path is prefixed with `./` so Vitest never reads it as a flag.
		const dashSteps = narrowVitestStep(
			tmp,
			{
				label: 'pnpm -F @test/pkg unconstrained',
				kind: 'test',
				shell: 'pnpm -F @test/pkg unconstrained',
				cwd: '',
			},
			{ pkgName: '@test/pkg', pkgDir: 'pkg', targetFiles: ['-root.test.ts'] }
		);
		assert.equal(dashSteps[0].args.at(-1), './-root.test.ts');
		// Subdirectory `-weird.test.ts` does not start with `-` and stays unprefixed.
		const subDashSteps = narrowVitestStep(
			tmp,
			{
				label: 'pnpm -F @test/pkg leadingDash',
				kind: 'test',
				shell: 'pnpm -F @test/pkg leadingDash',
				cwd: '',
			},
			{ pkgName: '@test/pkg', pkgDir: 'pkg', targetFiles: ['src/-weird.test.ts'] }
		);
		assert.equal(subDashSteps[0].args.at(-1), 'src/-weird.test.ts');
	});

	it('skips narrowing when pre/post hooks exist and runs leading prerequisites via pnpm exec (#5211)', () => {
		const { narrowVitestStep } = findingsChecks;
		const tmp = mkdtempSync(join(tmpdir(), 'afd-narrow-hooks-'));
		temporary.push(tmp);
		mkdirSync(join(tmp, 'pkg'), { recursive: true });
		writeFileSync(
			join(tmp, 'pkg/package.json'),
			JSON.stringify({
				name: '@test/pkg',
				scripts: {
					localBinPrereq: 'tsc -b && vitest run --config a.config.ts',
					prewithHook: 'echo pre',
					withHook: 'vitest run --config a.config.ts',
					withPost: 'vitest run --config a.config.ts',
					postwithPost: 'echo post',
				},
			})
		);
		writeFileSync(
			join(tmp, 'pkg/a.config.ts'),
			"export default { test: { include: ['src/**/*.test.ts'] } };\n"
		);
		for (const scriptName of ['withHook', 'withPost']) {
			assert.equal(
				narrowVitestStep(
					tmp,
					{
						label: `pnpm -F @test/pkg ${scriptName}`,
						kind: 'test',
						shell: `pnpm -F @test/pkg ${scriptName}`,
						cwd: '',
					},
					{ pkgName: '@test/pkg', pkgDir: 'pkg', targetFiles: ['src/a.test.ts'] }
				),
				null,
				`expected null when lifecycle hook exists for ${scriptName}`
			);
		}
		const localBinSteps = narrowVitestStep(
			tmp,
			{
				label: 'pnpm -F @test/pkg localBinPrereq',
				kind: 'test',
				shell: 'pnpm -F @test/pkg localBinPrereq',
				cwd: '',
			},
			{ pkgName: '@test/pkg', pkgDir: 'pkg', targetFiles: ['src/a.test.ts'] }
		);
		assert.equal(localBinSteps[0].kind, 'setup');
		assert.equal(localBinSteps[0].file, 'pnpm');
		assert.deepEqual(localBinSteps[0].args, ['exec', 'tsc', '-b']);
		assert.equal(localBinSteps[1].args.at(-1), 'src/a.test.ts');
	});
});

// ---------------------------------------------------------------------------------------------
// Telling a job's failures apart.

describe("telling a finding's failures apart", () => {
	const job = { rels: ['scripts/a.test.mjs'] };
	const reader = (tests, reasons = []) => ({ tests, reasons });

	it('counts a case of a module of tests/it/main.rs as that module file’s (#3910)', () => {
		const has = (source) => source === 'tests/it/main.rs';
		assert.deepEqual(integrationTarget('tests/it/check.rs', has), {
			target: 'it',
			source: 'tests/it/main.rs',
			module: 'check',
		});
		assert.equal(integrationTarget('tests/it/a/b.rs', has).module, 'a::b');
		assert.equal(integrationTarget('tests/it/a/mod.rs', has).module, 'a');
		assert.equal(integrationTarget('tests/it/main.rs', has).module, '');
		assert.deepEqual(integrationTarget('tests/vectors.rs', has), {
			target: 'vectors',
			source: 'tests/vectors.rs',
			module: '',
		});
		// A helper folder with no main.rs is no target.
		assert.equal(integrationTarget('tests/common/mod.rs', has), null);
		const check = checkFor(repository, 'endpoints/umbel/plugins/components/tests/it/check.rs');
		assert.deepEqual(check.rust.target, {
			target: 'it',
			source: 'tests/it/main.rs',
			module: 'check',
		});
		assert.equal(check.rust.package, 'umbel-plugin-components');

		const path = 'endpoints/umbel/plugins/components/tests/it/check.rs';
		const job = (target, extra = {}) => ({
			tests: [path],
			rels: [path, 'plugins/components/tests/it/check.rs'],
			pairs: [{ path, rels: [path, 'plugins/components/tests/it/check.rs'], target }],
			reviewed: new Map([[path, '#[test]\nfn kept() {}\n']]),
			...extra,
		});
		const own = job({ target: 'it', source: 'tests/it/main.rs', module: 'check' });
		const failing = reader(['it tests/it/main.rs: check::lists_no_tag_as_unknown']);
		assert.equal(classifyFailure(own, failing).result, 'failed-as-expected');
		// Another module of the same target, or a case the reviewed file held, is not the added case.
		assert.equal(
			classifyFailure(own, reader(['it tests/it/main.rs: budget::caps'])).result,
			'passed-without-the-change'
		);
		assert.notEqual(
			classifyFailure(own, reader(['it tests/it/main.rs: check::kept'])).result,
			'failed-as-expected'
		);
		// A nested module: tests/it/a/b.rs is a::b.
		assert.equal(
			classifyFailure(
				job({ target: 'it', source: 'tests/it/main.rs', module: 'a::b' }),
				reader(['it tests/it/main.rs: a::b::x'])
			).result,
			'failed-as-expected'
		);
		// Cargo run across a workspace cannot tell this crate's tests/it/main.rs from another's.
		assert.equal(classifyFailure({ ...own, unnarrowed: true }, failing).result, 'could-not-replay');
	});

	it('narrows a cargo test step to the finding’s crate and target (#3910)', () => {
		const opts = { pkg: 'umbel-plugin-components', targets: ['it'], filters: ['check::'] };
		assert.deepEqual(
			narrowCargo(
				'cargo test --no-fail-fast --locked --workspace --exclude umbel-store-embedded --exclude umbel-testkit-pg',
				opts
			),
			{
				shell: 'cargo test --no-fail-fast --locked -p umbel-plugin-components --test it -- check::',
				narrowed: true,
			}
		);
		// Steps that never run the crate, or name another target, are not run.
		assert.equal(
			narrowCargo('cargo test --locked -p umbel-store -p umbel-store-embedded', opts),
			null
		);
		assert.equal(
			narrowCargo('cargo test --locked --workspace --exclude umbel-plugin-components', opts),
			null
		);
		assert.equal(
			narrowCargo('cargo test --locked -p umbel-plugin-components --test other', opts),
			null
		);
		assert.equal(narrowCargo('cargo test --locked -p umbel-plugin-components --lib', opts), null);
		// The step's own filters are kept.
		assert.equal(
			narrowCargo('cargo test --locked -p umbel-plugin-components --test it -- a::', opts).shell,
			'cargo test --locked -p umbel-plugin-components --test it -- a::'
		);
		// A step naming no package runs the crate only from its folder; elsewhere it is left whole.
		assert.deepEqual(narrowCargo('cargo test --locked', opts), {
			shell: 'cargo test --locked',
			narrowed: false,
		});
		assert.equal(
			narrowCargo('cargo test --locked', { ...opts, crateIsCwd: true }).shell,
			'cargo test --locked -p umbel-plugin-components --test it -- check::'
		);
		// Features named with other packages may not be this crate's.
		assert.equal(narrowCargo('cargo test --workspace --features x', opts).narrowed, false);
	});

	it('leaves a case of a module kept in a file of its own to that file (#3910)', () => {
		const path = 'endpoints/umbel/tests/it/schemas.rs';
		// `#[path]` or not, `mod x;` is another file's; an inline module's case is this file's.
		const schemas =
			'#[path = "../schemas/phase4.rs"]\nmod phase4;\nmod inline { #[test] fn y() {} }\n// mod fake;\n';
		const externals = findingsRust.externalModules?.(schemas) ?? [];
		assert.deepEqual(externals, ['phase4']);
		const target = { target: 'it', source: 'tests/it/main.rs', module: 'schemas', externals };
		const parent = {
			tests: [path],
			rels: [path],
			pairs: [{ path, rels: [path], target }],
			// A file new to the reviewed state: every case of its own is added.
			reviewed: new Map([[path, null]]),
		};
		assert.equal(
			classifyFailure(parent, reader(['it tests/it/main.rs: schemas::phase4::x'])).result,
			'passed-without-the-change'
		);
		assert.equal(
			classifyFailure(parent, reader(['it tests/it/main.rs: schemas::inline::y'])).result,
			'failed-as-expected'
		);
	});

	it('runs a cargo step that names the target beside the library (#3910)', () => {
		const opts = { pkg: 'afd', targets: ['batch_controls_vectors'], filters: [], crateIsCwd: true };
		// packages/rust's one step with the wasm feature.
		assert.equal(
			narrowCargo(
				'cargo test --locked --no-fail-fast --all-features --lib --test batch_controls_vectors',
				opts
			)?.shell,
			'cargo test --locked --no-fail-fast --all-features -p afd --test batch_controls_vectors'
		);
		assert.equal(narrowCargo('cargo test -p afd --lib', opts), null);
		assert.equal(narrowCargo('cargo test -p afd --bin tool --tests', opts)?.narrowed, true);
	});

	it('keeps the module filter behind a harness flag after -- (#3910)', () => {
		const opts = { pkg: 'umbel-plugin-components', targets: ['it'], filters: ['check::'] };
		assert.equal(
			narrowCargo('cargo test --workspace -- --test-threads=1', opts).shell,
			'cargo test -p umbel-plugin-components --test it -- --test-threads=1 check::'
		);
	});

	it('takes no target or package name that would reach the shell (#3910)', () => {
		assert.equal(
			integrationTarget('tests/a;b.rs', () => true),
			null
		);
		assert.equal(
			integrationTarget('tests/$(x)/check.rs', () => true),
			null
		);
		assert.equal(findingsRust.packageName('[package]\nname = "a;touch x"\n'), null);
	});

	it('reads the names the failing-test reader gives', () => {
		assert.ok(belongsTo('scripts/a.test.mjs:3:1: adds', ['scripts/a.test.mjs']));
		assert.ok(belongsTo('packages/core/src/a.test.ts > adds', ['src/a.test.ts']));
		assert.ok(belongsTo('tests/test_a.py::test_adds', ['tests/test_a.py']));
		assert.ok(!belongsTo('scripts/aa.test.mjs:3:1: adds', ['a.test.mjs']));
		assert.ok(loadFailure('scripts/a.test.mjs:1:1: scripts/a.test.mjs', 'scripts/a.test.mjs'));
		assert.ok(loadFailure('src/a.test.ts (the file failed to run)', 'src/a.test.ts'));
		assert.ok(loadFailure('tests/test_a.py', 'tests/test_a.py'));
		assert.ok(!loadFailure('scripts/a.test.mjs:3:1: adds', 'scripts/a.test.mjs'));
		// A case titled with its own file's path, not at the file's start, is a case.
		assert.ok(!loadFailure('scripts/a.test.mjs:3:1: scripts/a.test.mjs', 'scripts/a.test.mjs'));
	});

	it("reads node:test's Windows locations as git names them", () => {
		// node:test on Windows: `test at scripts\add.test.mjs:5:1`.
		assert.equal(
			slashed('scripts\\add.test.mjs:5:1: adds two'),
			'scripts/add.test.mjs:5:1: adds two'
		);
		// A drive's `:` is not a location, and a title keeps its `\`.
		const drive = ['C:', 'w', 'scripts', 'a.test.mjs'];
		assert.equal(slashed(`${drive.join('\\')}:3:1: a \\ b`), `${drive.join('/')}:3:1: a \\ b`);
		// A file that did not load is named by its own path, which is git's form too.
		assert.equal(
			slashed('scripts\\missing.test.mjs:1:1: scripts\\missing.test.mjs'),
			'scripts/missing.test.mjs:1:1: scripts/missing.test.mjs'
		);
		assert.ok(
			loadFailure(
				slashed('scripts\\missing.test.mjs:1:1: scripts\\missing.test.mjs'),
				'scripts/missing.test.mjs'
			)
		);
		// Cargo on Windows: `Running unittests src\lib.rs`.
		assert.equal(
			slashed('proof_fixture src\\lib.rs: tests::adds_two'),
			'proof_fixture src/lib.rs: tests::adds_two'
		);
		assert.deepEqual(
			[
				...cargoCasesRun(
					'     Running unittests src\\lib.rs (target\\debug\\deps\\afd-0123abcd.exe)\ntest t::x ... ok\n'
				),
			],
			['afd src/lib.rs: t::x']
		);
		// A vitest title or a pytest parameter holding `:1:2: ` is not a node:test location.
		assert.equal(
			slashed('src\\a.test.ts > at 10:20:30: a\\b'),
			'src\\a.test.ts > at 10:20:30: a\\b'
		);
		for (const parameter of [
			'tests/test_a.py::test_x[C:\\tmp:12:4: missing]',
			'tests/test_a.py::test_x[C:\\tmp.js:12:4: missing]',
		]) {
			assert.equal(slashed(parameter), parameter);
			assert.equal(
				classifyFailure(
					{ rels: ['tests/test_a.py'], tests: ['tests/test_a.py'] },
					{ tests: [parameter], reasons: [] },
					{ errors: pytestErrors(`ERROR ${parameter} - fixture 'db' not found\n`) }
				).result,
				'failed-otherwise',
				parameter
			);
		}
		// pytest on Windows, run below its root: its file with `\`, its id kept as it is.
		assert.equal(slashed('tests\\test_a.py::test_x[a\\b]'), 'tests/test_a.py::test_x[a\\b]');
		assert.equal(slashed('tests\\test_a.py'), 'tests/test_a.py');
		const setup = 'tests\\test_a.py::test_x';
		assert.equal(
			classifyFailure(
				{ rels: ['tests/test_a.py'], tests: ['tests/test_a.py'] },
				{ tests: [setup], reasons: [] },
				{ errors: pytestErrors(`ERROR ${setup} - fixture 'db' not found\n`) }
			).result,
			'failed-otherwise'
		);
		assert.equal(
			classifyFailure(
				{ rels: ['tests/test_a.py'], tests: ['tests/test_a.py'] },
				{ tests: ['tests\\test_a.py::test_y'], reasons: [] }
			).result,
			'failed-as-expected'
		);
		// A path may hold brackets.
		assert.equal(
			slashed('scripts\\[id]\\a.test.mjs:5:1: adds'),
			'scripts/[id]/a.test.mjs:5:1: adds'
		);
		assert.equal(slashed('tests\\[id]\\test_a.py::test_x'), 'tests/[id]/test_a.py::test_x');
		assert.equal(
			classifyFailure(
				{ rels: ['scripts/[id]/a.test.mjs'], tests: ['scripts/[id]/a.test.mjs'] },
				{ tests: ['scripts\\[id]\\a.test.mjs:5:1: adds'], reasons: [] }
			).result,
			'failed-as-expected'
		);
		// A case titled as a path, where node:test wrote `/`, is a case, not a file that did not load.
		const titled = 'scripts/a.test.mjs:3:1: scripts\\a.test.mjs';
		assert.equal(slashed(titled), titled);
		assert.equal(
			classifyFailure(
				{ rels: ['scripts/a.test.mjs'], tests: ['scripts/a.test.mjs'] },
				{ tests: [titled], reasons: [] }
			).result,
			'failed-as-expected'
		);
		// On Windows too: a case at 3:1 titled with its own path keeps its title, and is a case.
		const own = 'scripts\\a.test.mjs:3:1: scripts\\a.test.mjs';
		assert.equal(slashed(own), 'scripts/a.test.mjs:3:1: scripts\\a.test.mjs');
		assert.equal(
			classifyFailure(
				{ rels: ['scripts/a.test.mjs'], tests: ['scripts/a.test.mjs'] },
				{ tests: [own], reasons: [] }
			).result,
			'failed-as-expected'
		);
		// Other names are left as the reader gave them.
		assert.equal(slashed('tests/test_a.py::test_adds'), 'tests/test_a.py::test_adds');
		assert.equal(slashed('src\\a.test.ts > adds'), 'src\\a.test.ts > adds');
		assert.ok(belongsTo(slashed('scripts\\a.test.mjs:3:1: adds'), ['scripts/a.test.mjs']));
		// The result is read from names in git's form, whatever form the reader gave.
		assert.equal(
			classifyFailure(
				{ rels: ['scripts/a.test.mjs'], tests: ['scripts/a.test.mjs'] },
				{ tests: ['scripts\\a.test.mjs:3:1: adds'], reasons: [] }
			).result,
			'failed-as-expected'
		);
	});

	it('gives each result', () => {
		assert.deepEqual(classifyFailure(job, reader(['scripts/a.test.mjs:3:1: adds'])), {
			result: 'failed-as-expected',
			cases: ['scripts/a.test.mjs:3:1: adds'],
		});
		assert.equal(
			classifyFailure(job, reader(['scripts/a.test.mjs:1:1: scripts/a.test.mjs'])).result,
			'failed-otherwise'
		);
		assert.equal(
			classifyFailure(job, reader([], ['the run exited 1 and named no failing test'])).result,
			'failed-otherwise'
		);
		assert.deepEqual(classifyFailure(job, reader([], ['the disk is full: ENOSPC'])), {
			result: 'failed-otherwise',
			why: 'the disk is full',
		});
		assert.equal(
			classifyFailure(job, reader(['scripts/b.test.mjs:3:1: other'])).result,
			'passed-without-the-change'
		);
		const rust = { prefixes: ['approval::tests::'], cases: ['approval::tests::adds_two'] };
		assert.equal(
			classifyFailure(rust, reader(['afd src/lib.rs: approval::tests::adds_two'])).result,
			'failed-as-expected'
		);
		// A case that was there before failing is not the added case failing.
		assert.equal(
			classifyFailure(rust, reader(['afd src/lib.rs: approval::tests::keeps_zero'])).result,
			'passed-without-the-change'
		);
	});

	it('keeps a setup error, a file that would not load and a case already there apart', () => {
		assert.ok(loadFailure('src/a.test.ts (the file failed to run) [unit]', 'src/a.test.ts'));
		const errors = pytestErrors(
			'FAILED tests/test_a.py::test_x - assert 1\nERROR tests/test_a.py::test_y - fixture missing\n'
		);
		assert.deepEqual([...errors], ['tests/test_a.py::test_y']);
		// A parameter id with a space is still one row.
		assert.deepEqual(
			[...pytestErrors("ERROR tests/test_a.py::test_x[a b] - fixture 'db' not found\n")],
			['tests/test_a.py::test_x[a b]']
		);
		assert.ok(namesFile('✓ src/data.test.ts (3 tests)', ['src/data.test.ts']));
		assert.ok(!namesFile('✓ src/data.test.ts (3 tests)', ['a.test.ts']));
		assert.ok(namesFile('PASSED tests/test_a.py::test_x', ['tests/test_a.py']));
		// Cargo on Windows names an integration test's source with `\`.
		assert.ok(
			namesFile(
				'     Running tests\\idempotency_vectors.rs (target\\debug\\deps\\idempotency_vectors-0123abcd.exe)\ntest a ... ok\n',
				['tests/idempotency_vectors.rs']
			)
		);
		// node:test on Windows, a case that timed out: no stack line, only its `\` location.
		assert.ok(
			namesFile('test at scripts\\b.test.mjs:2:1\n✖ waits (52ms)\n', ['scripts/b.test.mjs'])
		);
		// runStep's leading `$ <label>` header is not runner output (#5211).
		assert.ok(
			!namesFile('$ pnpm exec vitest run test/browser/shell.test.ts\n', [
				'test/browser/shell.test.ts',
			])
		);
		assert.ok(
			namesFile(
				'$ pnpm exec vitest run test/browser/shell.test.ts\n\x1b[32m✓\x1b[39m test/browser/shell.test.ts (1 test)\n',
				['test/browser/shell.test.ts']
			)
		);
		// Vitest evidence is a passed mark on the file's own line, never green counts alone (#5431).
		const rels = ['src/task-input-review.test.ts'];
		const header = '$ pnpm exec vitest run --reporter=verbose src/task-input-review.test.ts\n';
		const summary = '\n Test Files  1 passed (1)\n      Tests  27 passed (27)\n';
		assert.ok(!vitestPassedFile(`${header}\n RUN  v5.1.2 /w/packages/server\n${summary}`, rels));
		assert.ok(
			vitestPassedFile(
				`${header} ✓ src/task-input-review.test.ts > review > keeps input 3ms\n${summary}`,
				rels
			)
		);
		assert.ok(vitestPassedFile(' ✓ src/task-input-review.test.ts (27 tests) 9ms\n', rels));
		assert.ok(vitestPassedFile(' √ src\\task-input-review.test.ts > a 1ms\n', rels));
		// Real `--no-color` rows: a project's `|name|` label, and a task location after the file.
		assert.ok(vitestPassedFile(' ✓ |chromium| src/task-input-review.test.ts > a 2ms\n', rels));
		assert.ok(vitestPassedFile(' ✓ src/task-input-review.test.ts:42 > a 2ms\n', rels));
		assert.ok(
			vitestPassedFile('\x1b[32m✓\x1b[39m src/task-input-review.test.ts\x1b[2m > \x1b[22ma\n', rels)
		);
		assert.ok(!vitestPassedFile(' ↓ src/task-input-review.test.ts > review > skipped\n', rels));
		assert.ok(!vitestPassedFile(' × src/task-input-review.test.ts > review > fails 2ms\n', rels));
		assert.ok(!vitestPassedFile(' ✓ src/other-review.test.ts > a 1ms\n', rels));
		assert.ok(!vitestPassedFile(' ✓ packages/x/src/task-input-review.test.ts > a\n', rels));
		assert.ok(!vitestPassedFile(' ✓ src/task-input-review.test.tsx > a\n', rels));
		assert.ok(
			!vitestPassedFile(' ✓ src/other.test.ts > runs src/task-input-review.test.ts (1)\n', rels)
		);
		assert.ok(
			!vitestPassedFile('$ pnpm exec vitest run src/task-input-review.test.ts (1)\n', rels)
		);
		const py = { rels: ['tests/test_a.py'], tests: ['tests/test_a.py'] };
		assert.equal(
			classifyFailure(py, reader(['tests/test_a.py::test_y']), { errors }).result,
			'failed-otherwise'
		);
		assert.equal(caseTitle('scripts/a.test.mjs:5:1: adds two', 'scripts/a.test.mjs'), 'adds two');
		assert.equal(
			caseTitle('packages/c/src/a.test.ts suite > adds [unit]', 'src/a.test.ts'),
			'adds'
		);
		assert.equal(caseTitle('tests/test_a.py::Case::test_x[1]', 'tests/test_a.py'), 'test_x[1]');
		assert.ok(wasThere('adds two', "test('adds two', () => {});"));
		assert.ok(wasThere('test_x[1]', 'def test_x(value):'));
		assert.ok(!wasThere('adds three', "test('adds two', () => {});"));
		// Only a case the reviewed file held failed: the added case passed.
		const job = {
			rels: ['scripts/a.test.mjs'],
			tests: ['scripts/a.test.mjs'],
			pairs: [{ path: 'scripts/a.test.mjs', rels: ['scripts/a.test.mjs'] }],
			reviewed: new Map([['scripts/a.test.mjs', "test('old', () => {});"]]),
		};
		assert.equal(
			classifyFailure(job, reader(['scripts/a.test.mjs:3:1: old'])).result,
			'passed-without-the-change'
		);
		// The same, once the check changed the file: the old case may be stricter now.
		const changed = {
			...job,
			files: new Map([['scripts/a.test.mjs', Buffer.from("test('old', () => { strict(); });")]]),
		};
		assert.equal(
			classifyFailure(changed, reader(['scripts/a.test.mjs:3:1: old'])).result,
			'could-not-replay'
		);
		assert.equal(
			classifyFailure({ ...job, covered: true }, reader(['scripts/a.test.mjs:3:1: old'])).result,
			'failed-as-expected'
		);
	});

	it('reads the cargo cases a run ran', () => {
		const seen = cargoCasesRun(
			'     Running unittests src/lib.rs (target/debug/deps/afd-0123abcd)\nrunning 2 tests\ntest a::tests::x ... ok\ntest a::tests::y ... ignored\n   Doc-tests afd\ntest src/lib.rs - x (line 3) ... ok\n'
		);
		// An ignored case did not run, and a doc-test is not a unit case.
		assert.deepEqual([...seen], ['afd src/lib.rs: a::tests::x']);
		// A same-named case of another crate's binary is not this job's.
		const job = { cases: ['tests::round_trip'], binaries: ['afd'] };
		assert.ok(rustOwn('afd src/lib.rs: tests::round_trip', job));
		assert.ok(!rustOwn('umbel_store src/lib.rs: tests::round_trip', job));
	});

	it('names the paths a command runs', () => {
		assert.deepEqual(commandPaths('node scripts/gate.mjs --strict'), ['scripts/gate.mjs']);
		assert.deepEqual(commandPaths("bash './scripts/a b.sh'"), []);
		assert.deepEqual(commandPaths('pnpm check:order'), []);
		assert.deepEqual(commandPaths('node ../outside/x.mjs'), []);
		// Windows backslash paths and .\ prefixes normalize to git's `/` form; absolute/UNC/parent paths stay out.
		assert.deepEqual(commandPaths('call scripts\\missing.cmd'), ['scripts/missing.cmd']);
		assert.deepEqual(commandPaths('call .\\scripts\\missing.cmd'), ['scripts/missing.cmd']);
		assert.deepEqual(commandPaths('call "scripts\\sub\\missing.cmd"'), ['scripts/sub/missing.cmd']);
		assert.deepEqual(commandPaths('node ..\\outside\\x.mjs'), []);
		const drivePath = ['C:', 'scripts', 'missing.cmd'].join('\\');
		assert.deepEqual(commandPaths(`call ${drivePath}`), []);
		assert.deepEqual(commandPaths('call \\\\server\\share\\missing.cmd'), []);
	});

	it('reads Windows cmd.exe missing-command and missing-file failures in commandResult', () => {
		const reader = { reasons: [] };
		assert.equal(
			commandResult(
				{ code: 1 },
				reader,
				"'scripts\\missing.cmd' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n"
			).result,
			'failed-otherwise'
		);
		assert.equal(
			commandResult({ code: 1 }, reader, 'The system cannot find the file specified.\r\n').result,
			'failed-otherwise'
		);
		assert.equal(
			commandResult({ code: 1 }, reader, 'The system cannot find the path specified.\r\n').result,
			'failed-otherwise'
		);
		assert.equal(commandResult({ code: 9009 }, reader, '').result, 'failed-otherwise');
		assert.equal(
			commandResult({ code: 1 }, reader, 'gate check failed: 1 violation\n').result,
			'failed-as-expected'
		);
	});

	// #4514: a command whose program could not start exits non-zero having run no check.
	it('reads a command whose program cannot start as failed-otherwise', () => {
		const reader = { reasons: [], tests: [] };
		const couldNotStart = [
			// uv, in an environment built without the extra that holds pytest
			'error: Failed to spawn: `pytest`\n  Caused by: No such file or directory (os error 2)\n',
			'error: Failed to spawn: pytest\n  cause: program not found\n',
			'\x1b[1;31merror\x1b[0m: Failed to spawn: pytest\n',
			'/usr/bin/python3: No module named pytest\n',
			`${['C:', 'Python312', 'python.exe'].join('\\')}: No module named pytest\r\n`,
			'/bin/sh: 1: pytest: not found\n',
			'sh: line 1: pytest: not found\n',
		];
		for (const log of couldNotStart) {
			const proof = commandResult({ code: 2 }, reader, `$ uv run pytest -k finding_2\n${log}`);
			assert.equal(proof.result, 'failed-otherwise', log);
			assert.match(proof.why, /could not start/);
		}
	});

	it('says a uv spawn failure wants its extra, and reads a spaced or unnumbered launcher line', () => {
		const reader = { reasons: [], tests: [] };
		for (const [at, log] of [
			'error: Failed to spawn: `pytest`\n  Caused by: No such file or directory (os error 2)\n',
			`${['C:', 'Program Files', 'Python312', 'python.exe'].join('\\')}: No module named pytest\r\n`,
			'sh: pytest: not found\n',
		].entries()) {
			const proof = commandResult({ code: 2 }, reader, `$ uv run pytest\n${log}`);
			assert.equal(proof.result, 'failed-otherwise', `log ${at}`);
			assert.match(proof.why, /could not start/, `log ${at}`);
		}
	});

	it('reads a quoted launcher line in a gate that named no test as its catch', () => {
		for (const [at, log] of [
			'  expected stderr to be /usr/bin/python3: No module named x\n',
			'+ /usr/bin/python3: No module named pytest\n',
		].entries())
			assert.equal(
				commandResult({ code: 1 }, { reasons: [], tests: [] }, `$ node gate.mjs\n${log}`).result,
				'failed-as-expected',
				`log ${at}`
			);
		assert.equal(
			commandResult(
				{ code: 2 },
				{ reasons: [], tests: [] },
				'$ x\n/Users/a b/.venv/bin/python3: No module named pytest\n'
			).result,
			'failed-otherwise'
		);
	});

	// #4526: a failing case's own output may quote a missing-file message; the case is the catch.
	it('reads a failing case whose output quotes a missing module or file as a catch', () => {
		const named = { reasons: [], tests: ['scripts/a.test.mjs:5:1: reads the log'] };
		for (const [at, quote] of [
			'No such file or directory',
			'ENOENT: no such file',
			'bash: x: command not found',
			"Cannot find module 'x'",
		].entries())
			assert.equal(
				commandResult(
					{ code: 1 },
					named,
					`✖ reads the log\n  AssertionError: expected '${quote}' to be ''\nℹ fail 1\n`
				).result,
				'failed-as-expected',
				`quote ${at}`
			);
		// A test file that did not load for want of a module names that file, not a case.
		assert.equal(
			commandResult(
				{ code: 1 },
				{ reasons: [], tests: ['scripts/a.test.mjs:1:1: scripts/a.test.mjs'] },
				"Error: Cannot find module './helper.mjs'\n"
			).result,
			'failed-otherwise'
		);
	});

	// #4575: a passing check may quote ERR_MODULE_NOT_FOUND; it shows nothing missing.
	it('reads a passing line quoting a missing module as no evidence of one', () => {
		const none = { reasons: [], tests: [] };
		for (const [at, pass] of [
			'ok - integration absent: @lushly-dev/violet-afd is ERR_MODULE_NOT_FOUND, core ./commands is ERR_PACKAGE_PATH_NOT_EXPORTED',
			'ok 3 - reports ERR_MODULE_NOT_FOUND for the absent package',
			' ✓ src/absent.test.ts > rejects with ERR_MODULE_NOT_FOUND 2ms',
			'packages/x test:  ✓ throws Cannot find module for the integration',
			'# Subtest: reports ERR_MODULE_NOT_FOUND\nok 1 - reports ERR_MODULE_NOT_FOUND',
			'✔ rejects with ERR_MODULE_NOT_FOUND (1.2ms)',
			'  √ rejects with ENOENT',
			'\x1b[32m✓\x1b[39m src/absent.test.ts > rejects with ERR_MODULE_NOT_FOUND',
		].entries()) {
			const log = `$ node tests/consumers/violet/verify-artifacts.mjs\n${pass}\nconsumer.ts(11,1): error TS2578: Unused '@ts-expect-error' directive.\n`;
			assert.equal(
				commandResult({ code: 1 }, none, log).result,
				'failed-as-expected',
				`line ${at}`
			);
		}
	});

	it('reads a passing line quoting a missing module beside a named failing case as a catch', () => {
		const named = { reasons: [], tests: ['src/a.test.ts > x'] };
		for (const [at, log] of [
			'ok - absent: x is ERR_MODULE_NOT_FOUND\nnot ok 1 - x\n',
			' ✓ src/b.test.ts > rejects ERR_MODULE_NOT_FOUND\n × src/a.test.ts > x\n',
			' \x1b[32m✓\x1b[39m src/b.test.ts > rejects ERR_MODULE_NOT_FOUND\n × src/a.test.ts > x\n',
		].entries())
			assert.equal(
				commandResult({ code: 1 }, named, `$ vitest\n${log}`).result,
				'failed-as-expected',
				`log ${at}`
			);
	});

	it('reads a real missing module as failed-otherwise beside a passing line', () => {
		const log = [
			'$ node tests/consumers/violet/verify-artifacts.mjs',
			'ok - core exports resolve',
			"Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@lushly-dev/violet-afd' imported from /r/consumer.mjs",
			'not ok - integration import',
		].join('\n');
		assert.match(
			commandResult({ code: 1 }, { reasons: [], tests: [] }, `${log}\n`).why ?? '',
			/want of a module or file/
		);
		// The command's own first line is output, not a second `$ <label>` header.
		assert.match(
			commandResult(
				{ code: 1 },
				{ reasons: [], tests: [] },
				'$ node t.mjs\n$ sh: Cannot find module x\n'
			).why ?? '',
			/want of a module or file/
		);
	});

	it('reads a missing module or file outside a quotation as failed-otherwise beside a named case', () => {
		for (const [at, [name, log]] of [
			// node:test's spec reporter names a file that did not load as itself; TAP, bare
			['scripts/a.test.mjs:1:1: scripts/a.test.mjs', "Error: Cannot find module './helper.mjs'\n"],
			['scripts/a.test.mjs', "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/r/helper.mjs'\n"],
			// a fixture the case could not open
			[
				'scripts/a.test.mjs:5:1: reads the log',
				"✖ reads the log\n  Error: ENOENT: no such file or directory, open 'fixtures/a.json'\n",
			],
		].entries())
			assert.match(
				commandResult({ code: 1 }, { reasons: [], tests: [name] }, log).why ?? '',
				/want of a module or file/,
				`log ${at}`
			);
	});

	it('reads a TAP missing-file code as failed-otherwise, a pytest diff line as a catch', () => {
		const tap = [
			'not ok 1 - reads the log',
			'  ---',
			'  error: "ENOENT: no such file or directory, open \'fixtures/a.json\'"',
			"  code: 'ENOENT'",
			'  ...',
		].join('\n');
		assert.equal(
			commandResult({ code: 1 }, { reasons: [], tests: ['reads the log'] }, `${tap}\n`).result,
			'failed-otherwise'
		);
		const pytest = [
			"E       AssertionError: assert 'a\\nNo such file or directory\\n' == 'a\\nb\\n'",
			'E           a',
			'E         - b',
			'E         + No such file or directory',
			'FAILED scripts/py_test.py::test_eq',
		].join('\n');
		assert.equal(
			commandResult(
				{ code: 1 },
				{ reasons: [], tests: ['scripts/py_test.py::test_eq'] },
				`${pytest}\n`
			).result,
			'failed-as-expected'
		);
	});

	it('reads an assertion about an error code as a catch, not a missing file', () => {
		// node 26's TAP and spec output, a case titled with a code failing on a compared code
		const tap = [
			'TAP version 13',
			'# Subtest: rejects with ENOENT',
			'not ok 1 - rejects with ENOENT',
			'  ---',
			"  failureType: 'testCodeFailure'",
			'  error: |-',
			'    Expected values to be strictly deep-equal:',
			'    + actual - expected',
			'      Comparison {',
			"    +   code: 'EACCES'",
			"    -   code: 'ENOENT'",
			'      }',
			"  code: 'ERR_ASSERTION'",
			'  expected:',
			"    code: 'ENOENT'",
			'  actual:',
			"    code: 'EACCES'",
			'  ...',
		].join('\n');
		const spec = [
			'▶ reads ENOENT files',
			'  ✖ compares the error (1ms)',
			'    AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:',
			'    + actual - expected',
			'      {',
			"        code: 'ENOENT',",
			"    +   path: 'a'",
			"    -   path: 'b'",
			'      }',
		].join('\n');
		for (const [at, [name, log]] of [
			['rejects with ENOENT', tap],
			['scripts/a.test.mjs:5:1: compares the error', spec],
		].entries())
			assert.equal(
				commandResult({ code: 1 }, { reasons: [], tests: [name] }, `${log}\n`).result,
				'failed-as-expected',
				`log ${at}`
			);
	});

	it('reads a missing module in a nested TAP case by its own code', () => {
		const tap = [
			'TAP version 13',
			'# Subtest: outer',
			'    # Subtest: nested missing import',
			'    not ok 1 - nested missing import',
			'      ---',
			"      failureType: 'testCodeFailure'",
			'      error: "Cannot find module \'/r/nope.mjs\' imported from /r/n.test.mjs"',
			"      code: 'ERR_MODULE_NOT_FOUND'",
			'      ...',
			'not ok 1 - outer',
			'  ---',
			"  error: '1 subtest failed'",
			"  code: 'ERR_TEST_FAILURE'",
			'  ...',
		].join('\n');
		assert.equal(
			commandResult({ code: 1 }, { reasons: [], tests: ['nested missing import'] }, `${tap}\n`)
				.result,
			'failed-otherwise'
		);
	});

	it('reads a test file the dot reporter names bare as one that did not load', () => {
		assert.equal(
			commandResult(
				{ code: 1 },
				{ reasons: [], tests: ['scripts/load.test.mjs'] },
				"X\n\nFailed tests:\n\n✖ scripts/load.test.mjs (41.2ms)\n  'test failed'\n"
			).result,
			'failed-otherwise'
		);
	});

	it('reads a quoted shell line, or a single-quoted python path, as a catch', () => {
		for (const [at, log] of [
			"'/usr/bin/python3: No module named x'\n",
			'"/bin/sh: 1: pytest: not found"\n',
		].entries())
			assert.equal(
				commandResult({ code: 1 }, { reasons: [], tests: [] }, `$ node gate.mjs\n${log}`).result,
				'failed-as-expected',
				`log ${at}`
			);
	});

	it('reads a parent-relative python path with a space, and not a quoted one', () => {
		const none = { reasons: [], tests: [] };
		assert.equal(
			commandResult({ code: 1 }, none, '$ x\n../a b/.venv/bin/python3: No module named pytest\n')
				.result,
			'failed-otherwise'
		);
		for (const [at, log] of [
			'"/usr/bin/python3: No module named x"\n',
			"'python3: No module named x'\n",
			'`/usr/bin/python3: No module named x`\n',
		].entries())
			assert.equal(
				commandResult({ code: 1 }, none, `$ node gate.mjs\n${log}`).result,
				'failed-as-expected',
				`log ${at}`
			);
	});

	it('reads a failing case that quotes a could-not-start message as a catch', () => {
		const quoted = [
			"FAILED tests/test_a.py::test_x - AssertionError: 'error: Failed to spawn: x' not in ''\n",
			"FAILED tests/test_a.py::test_x - AssertionError: assert 'tool: No module named foo' == ''\n",
			"E       AssertionError: assert '/usr/bin/python3: No module named x' == ''\nFAILED tests/test_a.py::test_x\n",
			"E       AssertionError: expected 'sh: 1: tool: not found' to be ''\nFAILED tests/test_a.py::test_x\n",
			'✖ handles uv\n  error: Failed to spawn: pytest\nFAILED tests/test_a.py::test_x\n',
			'python3: No module named foo\nFAILED tests/test_a.py::test_x\n',
		];
		for (const log of quoted)
			assert.equal(
				commandResult({ code: 1 }, { reasons: [], tests: ['tests/test_a.py::test_x'] }, log).result,
				'failed-as-expected',
				log
			);
	});

	// #3539: a command whose runner ran no test exits non-zero, which is not a catch.
	it('reads a command that ran no test as failed-otherwise, not failed-as-expected', () => {
		const reader = { reasons: [], tests: [] };
		const ranNothing = [
			// vitest given a filter it resolves from the package, not the repository root
			'\n RUN  v3.2.4 /repo/packages/a\n\nNo test files found, exiting with code 1\n',
			// vitest whose only file failed to import a package the tree had not built
			' FAIL  src/a.spec.ts [ src/a.spec.ts ]\nError: Failed to resolve import "@lushly-dev/fast-element" from "src/a.ts". Does the file exist?\n\n Test Files  1 failed (1)\n      Tests  no tests\n',
			'Error: Failed to load url /src/missing.ts (resolved id: /src/missing.ts). Does the file exist?\n',
			'No tests found, exiting with code 1\n',
			'============================ no tests ran in 0.01s =============================\n',
			'ℹ tests 0\nℹ suites 0\nℹ pass 0\nℹ fail 0\n',
			'TAP version 13\n# tests 0\n# pass 0\n',
		];
		for (const log of ranNothing) {
			const proof = commandResult({ code: 1 }, reader, `$ pnpm vitest run a.spec.ts\n${log}`);
			assert.equal(proof.result, 'failed-otherwise', log);
			assert.match(proof.why, /ran no test/);
		}
		// A run whose cases ran and failed is still a catch, even where a count holds a 0.
		assert.equal(
			commandResult(
				{ code: 1 },
				{ reasons: [], tests: ['src/a.spec.ts > cancels'] },
				' FAIL  src/a.spec.ts > cancels\n Test Files  1 failed (1)\n      Tests  1 failed (1)\nℹ tests 10\n# tests 0 skipped\n'
			).result,
			'failed-as-expected'
		);
		// The command's own text in the header is not output.
		assert.equal(
			commandResult({ code: 1 }, reader, '$ node -e "/no tests ran/"\nAssertionError\n').result,
			'failed-as-expected'
		);
	});

	it('reads a named failing case as a catch where a runner line is quoted or another run was empty', () => {
		const reader = { reasons: [], tests: ['scripts/a.test.mjs:5:1: reports No tests found'] };
		const quoted = [
			'✖ reports No tests found (2ms)\n  AssertionError: expected "No tests found" in the output\n',
			'+ No test files found, exiting with code 1\n- Tests  3 failed\n',
			'TAP version 13\n# tests 0\n# pass 0\n✖ reports No tests found\nℹ tests 1\nℹ fail 1\n',
		];
		for (const log of quoted)
			assert.equal(commandResult({ code: 1 }, reader, log).result, 'failed-as-expected', log);
	});

	it('reads a coloured vitest summary of no tests as a run that ran nothing', () => {
		const log =
			' \x1b[2m Test Files \x1b[22m \x1b[1m\x1b[31m1 failed\x1b[39m\x1b[22m\x1b[90m (1)\x1b[39m\n \x1b[2m     Tests \x1b[22m \x1b[2mno tests\x1b[22m\n';
		assert.equal(
			commandResult({ code: 1 }, { reasons: [], tests: [] }, log).result,
			'failed-otherwise'
		);
	});

	it("reads node:test's missing file and a file that did not load as runs that ran nothing", () => {
		assert.equal(
			commandResult({ code: 1 }, { reasons: [], tests: [] }, "Could not find 'absent.spec.mjs'\n")
				.result,
			'failed-otherwise'
		);
		const loadLog =
			"SyntaxError: The requested module 'node:path' does not provide an export named 'nope'\n✖ a.test.mjs (41ms)\nℹ tests 1\nℹ fail 1\n";
		for (const name of ['a.test.mjs:1:1: a.test.mjs', 'src/a.spec.ts (the file failed to run)'])
			assert.equal(
				commandResult({ code: 1 }, { reasons: [], tests: [name] }, loadLog).result,
				'failed-otherwise',
				name
			);
	});

	it('reads a pytest collection error as a run that ran nothing', () => {
		const log =
			"==================================== ERRORS ====================================\n_______________________ ERROR collecting tests/test_a.py _______________________\nImportError while importing test module 'tests/test_a.py'.\nE   ImportError: cannot import name 'new' from 'mod'\n=========================== short test summary info ============================\nERROR tests/test_a.py\n!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!\n=============================== 1 error in 0.05s ===============================\n";
		assert.equal(
			commandResult({ code: 2 }, { reasons: [], tests: [] }, log).result,
			'failed-otherwise'
		);
	});

	// #3748: three narrower "ran no test" shapes in command proof classification.
	it('reads pytest per-case setup ERROR rows as failed-otherwise in commandResult', () => {
		const setupLog =
			"=========================== short test summary info ============================\nERROR tests/test_a.py::test_x - fixture 'db' not found\n=============================== 1 error in 0.02s ===============================\n";
		assert.equal(
			commandResult({ code: 1 }, { reasons: [], tests: ['tests/test_a.py::test_x'] }, setupLog)
				.result,
			'failed-otherwise'
		);
		// pnpm-prefixed and Windows-slashed pytest setup errors match too.
		const prefixedSetupLog =
			"packages/py test: ERROR tests/test_a.py::test_x - fixture 'db' not found\n";
		assert.equal(
			commandResult(
				{ code: 1 },
				{ reasons: [], tests: ['packages/py/tests/test_a.py::test_x'] },
				prefixedSetupLog
			).result,
			'failed-otherwise'
		);
		const winSetupLog = "ERROR tests\\test_a.py::test_x - fixture 'db' not found\n";
		assert.equal(
			commandResult({ code: 1 }, { reasons: [], tests: ['tests\\test_a.py::test_x'] }, winSetupLog)
				.result,
			'failed-otherwise'
		);
		// A real FAILED case beside a setup ERROR is still a catch.
		const mixedLog =
			"FAILED tests/test_a.py::test_y - assert 1 == 2\nERROR tests/test_a.py::test_x - fixture 'db' not found\n";
		assert.equal(
			commandResult(
				{ code: 1 },
				{ reasons: [], tests: ['tests/test_a.py::test_y', 'tests/test_a.py::test_x'] },
				mixedLog
			).result,
			'failed-as-expected'
		);
		// A case that fails in its call AND also errors in teardown is still a catch.
		const teardownLog =
			'FAILED tests/test_a.py::test_x - assert 1 == 2\nERROR tests/test_a.py::test_x - RuntimeError: teardown broke\n';
		assert.equal(
			commandResult({ code: 1 }, { reasons: [], tests: ['tests/test_a.py::test_x'] }, teardownLog)
				.result,
			'failed-as-expected'
		);
	});

	it('reads pnpm-prefixed no-test lines and Playwright Error: No tests found as failed-otherwise', () => {
		const reader = { reasons: [], tests: [] };
		const logs = [
			'packages/core test: No test files found, exiting with code 1\n',
			'\x1b[36mpackages/core test:\x1b[39m No test files found, exiting with code 1\n',
			'packages/web test:browser: Error: No tests found\n',
			'Error: No tests found\n',
			'Error: No tests found.\n',
		];
		for (const log of logs) {
			assert.equal(ranNoTest(log), true, log);
			assert.equal(commandResult({ code: 1 }, reader, log).result, 'failed-otherwise', log);
		}
		// Quoted inside an assertion message or compiler/stack location is not matched.
		assert.equal(ranNoTest('AssertionError: expected "Error: No tests found" in stderr\n'), false);
		assert.equal(ranNoTest('src/foo.test.ts:42: AssertionError: No tests found\n'), false);
	});

	it('reads upper-case cd /D and CD /D in commandFolders alongside lower-case cd /d', () => {
		assert.deepEqual(commandFolders('cd /D packages/core && pnpm test'), {
			dirs: ['packages/core'],
			packages: [],
		});
		assert.deepEqual(commandFolders('CD /D packages/core && pnpm test'), {
			dirs: ['packages/core'],
			packages: [],
		});
		assert.deepEqual(commandFolders('cd /d packages/core && pnpm test'), {
			dirs: ['packages/core'],
			packages: [],
		});
	});

	it('ignores the leading $ command header when checking MISSING in commandResult', () => {
		const reader = { reasons: [] };
		assert.equal(
			commandResult(
				{ code: 1 },
				reader,
				'$ node -e "assert(!out.includes(\'ENOENT\'))"\nAssertionError: expected violation\n'
			).result,
			'failed-as-expected'
		);
		assert.equal(
			commandResult(
				{ code: 1 },
				reader,
				'$ node -e "check"\nError: ENOENT: no such file or directory\n'
			).result,
			'failed-otherwise'
		);
	});

	// #4300: runner startup failures, pytest exit 4/5 and unmatched -k/-t filters are failed-otherwise.
	it('reads runner startup failures and pytest exit 4/5 as failed-otherwise (#4300)', () => {
		const empty = { reasons: [], tests: [] };
		const startupLogs = [
			'error: Failed to spawn: pytest\r\n  cause: program not found\r\n',
			'error: Failed to spawn: `pytest`\n  Caused by: No such file or directory (os error 2)\n',
			'Error: ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL\n  × Command "vitest" not found\n',
			'ERROR: usage: pytest [options] [file_or_dir]\npytest: error: unrecognized arguments: --bogus\n',
			'ERROR: file or directory not found: tests/missing.py\n',
			'CACError: Unknown option `--bogus`\n',
		];
		for (const log of startupLogs) {
			assert.equal(runnerNotStarted(log), true, log);
			const proof = commandResult({ code: 2 }, empty, `$ cd python && uv run pytest\n${log}`);
			assert.equal(proof.result, 'failed-otherwise', log);
			assert.match(proof.why, /could not start its test runner/);
		}
		// A real failing test that quotes a spawn error stays failed-as-expected.
		assert.equal(
			commandResult(
				{ code: 1 },
				{ reasons: [], tests: ['tests/test_cli.py::test_spawn_error'] },
				'FAILED tests/test_cli.py::test_spawn_error - AssertionError: expected\nerror: Failed to spawn: pytest\n'
			).result,
			'failed-as-expected'
		);
		// Silent pytest -qq exit 4 (usage) and exit 5 (no tests collected) are failed-otherwise.
		assert.equal(
			commandResult({ code: 4 }, empty, '$ cd python && uv run pytest -qq --bogus\n').result,
			'failed-otherwise'
		);
		const exit5 = commandResult(
			{ code: 5 },
			empty,
			'$ cd python && uv run --all-extras pytest -qq -k nope\n'
		);
		assert.equal(exit5.result, 'failed-otherwise');
		assert.match(exit5.why, /ran no test/);
		// Exit 4 or 5 from non-pytest commands (e.g. findings.mjs prove itself) is still a catch.
		assert.equal(
			commandResult({ code: 4 }, empty, '$ node scripts/findings.mjs prove\nnot proven\n').result,
			'failed-as-expected'
		);
		assert.equal(
			commandResult(
				{ code: 5 },
				empty,
				'$ uv run --project pytest node -e "process.exit(5)"\nfailed\n'
			).result,
			'failed-as-expected'
		);
		// Runner detection helpers.
		assert.equal(runsPytest('cd python && uv run pytest -q tests/test_a.py'), true);
		assert.equal(runsPytest('FOO=1 .venv/Scripts/pytest.exe -qq'), true);
		assert.equal(runsPytest('uv run --frozen -- pytest -q'), true);
		assert.equal(runsPytest('python3 -m pytest -q'), true);
		assert.equal(runsPytest('uv run --project python python -m pytest'), true);
		assert.equal(runsPytest('node -e "console.log(\'pytest\')"'), false);
		assert.equal(runsPytest('pnpm exec vitest run src/pytest.test.ts'), false);
		assert.equal(runsPytest('uv run --project pytest node -e "process.exit(5)"'), false);
		assert.equal(runsPythonTool('cd python && uv run python scripts/check.py'), true);
		assert.equal(runsPythonTool('cd python && node scripts/check.mjs'), false);
	});

	it('reads unmatched -k/-t filters and all-skipped summaries as ranNoTest (#4300)', () => {
		const empty = { reasons: [], tests: [] };
		const noTestLogs = [
			// Vitest -t matching nothing or Windows single-quoted -t 'a b' (exits 0)
			' Test Files  1 skipped (1)\r\n      Tests  18 skipped (18)\r\n',
			' \x1b[2m     Tests \x1b[22m \x1b[2m18 skipped\x1b[22m\x1b[90m (18)\x1b[39m\n',
			'      Tests  17 skipped | 1 todo (18)\n',
			'      Tests  2 todo (2)\n',
			// Pytest -k matching nothing (verbose, -q, with warnings, long duration, --no-summary)
			'=========================== 26 deselected in 1.78s ============================\n',
			'26 deselected in 0.69s\r\n',
			'26 deselected, 2 warnings in 65.12s (0:01:05)\n',
			'=== 2 skipped, 10 deselected, 1 warning in 0.05s ===\n',
			'collected 26 items / 26 deselected / 0 selected\n',
			// Jest all-skipped or 0 total
			'Tests:       18 skipped, 18 total\n',
			'Tests:       0 total\n',
			// node:test all-skipped
			'ℹ tests 3\nℹ suites 0\nℹ pass 0\nℹ fail 0\nℹ skipped 3\nℹ todo 0\n',
			// pnpm -F matching no workspace project
			'Scope: 0 of 70 workspace projects\nNo projects matched the filters in "/repo"\n',
			// cargo test with every binary running 0 passed and 0 failed
			'running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 25 filtered out; finished in 0.00s\nrunning 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 3 filtered out; finished in 0.00s\n',
		];
		for (const log of noTestLogs) {
			assert.equal(ranNoTest(log), true, log);
			assert.equal(commandResult({ code: 1 }, empty, log).result, 'failed-otherwise', log);
		}
		// Partial skips / partial deselections / multi-binary cargo with a passing binary ran real tests.
		const realTestLogs = [
			'      Tests  1 passed | 17 skipped (18)\n',
			'      Tests  1 failed | 17 skipped (18)\n',
			'=== 1 passed, 25 deselected in 0.12s ===\n',
			'1 failed, 25 deselected in 0.12s\n',
			'=== 1 warning in 0.01s ===\n',
			'Tests:       1 passed, 17 skipped, 18 total\n',
			'ℹ tests 3\nℹ pass 1\nℹ fail 0\nℹ skipped 2\n',
			'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 20 filtered out;\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 5 filtered out;\n',
			'AssertionError: expected "26 deselected in 0.69s" in output\n',
		];
		for (const log of realTestLogs) assert.equal(ranNoTest(log), false, log);
	});

	it('reads uv --project/--directory in commandFolders and plans Python setup steps (#4300)', () => {
		assert.deepEqual(commandFolders('uv run --project python pytest -q'), {
			dirs: ['python'],
			packages: [],
		});
		assert.deepEqual(commandFolders('uv run --directory endpoints/botcore pytest -q'), {
			dirs: ['endpoints/botcore'],
			packages: [],
		});
		// Vitest's --project names a workspace project, not a folder.
		assert.deepEqual(commandFolders('pnpm exec vitest run --project unit src/a.test.ts'), {
			dirs: [],
			packages: [],
		});
		const dir = mkdtempSync(join(tmpdir(), 'afd-py-setup-'));
		temporary.push(dir);
		mkdirSync(join(dir, 'python'), { recursive: true });
		mkdirSync(join(dir, '.github/workflows'), { recursive: true });
		writeFileSync(join(dir, 'python/uv.lock'), '');
		writeFileSync(join(dir, '.github/workflows/python.yml'), '');
		const suites = [
			{
				workflow: 'python.yml',
				steps: [{ cwd: 'python', run: 'uv sync --frozen --all-extras' }],
			},
		];
		assert.deepEqual(pythonSetupSteps('cd python && uv run pytest -q tests/a.py', dir, suites), [
			{
				label: 'uv sync --frozen --all-extras',
				kind: 'setup',
				shell: 'uv sync --frozen --all-extras',
				cwd: 'python',
			},
		]);
		assert.deepEqual(pythonSetupSteps('uv run --project python pytest -q', dir, suites), [
			{
				label: 'uv sync --frozen --all-extras',
				kind: 'setup',
				shell: 'uv sync --frozen --all-extras',
				cwd: 'python',
			},
		]);
		assert.deepEqual(
			pythonSetupSteps('cd python && uv sync --frozen --all-extras && uv run pytest', dir, suites),
			[]
		);
		assert.deepEqual(pythonSetupSteps('cd python && uv run --no-project pytest', dir, suites), []);
		assert.deepEqual(pythonSetupSteps('cd python && node scripts/check.mjs', dir, suites), []);
	});

	it('recognizes uv run boolean -m/--script, valued -w/--no-extra and embedded quotes in runsPytest (#4300)', () => {
		assert.equal(runsPytest('uv run -w foo pytest -qq'), true);
		assert.equal(runsPytest('uv run -m --frozen pytest -qq'), true);
		assert.equal(runsPytest('uv run --module --frozen pytest -qq'), true);
		assert.equal(runsPytest('uv run --no-extra dev pytest -qq'), true);
		assert.equal(runsPytest('uv run --with="a, b" pytest -qq'), true);
		assert.equal(runsPytest('FOO="a b" uv run pytest -qq'), true);
		assert.equal(runsPytest('uv run -s --frozen pytest -qq'), true);
		assert.equal(runsPytest('uv run --script --frozen pytest -qq'), true);
		// Unclosed quotes and repeated escaped quotes must tokenize in linear time (no ReDoS).
		assert.equal(runsPytest(`uv run "${'\\!'.repeat(200)}`), false);
		assert.equal(runsPytest(`uv run ${'\\"'.repeat(2000)}`), false);
		assert.equal(ranNoTest(`${'\n'.repeat(1000)}X`), false);
		assert.equal(ranNoTest(`1 skipped in 0.1s${' '.repeat(2000)}X`), false);
		assert.equal(runnerNotStarted(`${'\n'.repeat(1000)}X`), false);
	});

	it('does not match runnerNotStarted or ranNoTest patterns across line breaks (#4300)', () => {
		assert.equal(runnerNotStarted('ERROR:\nusage: pytest\n'), false);
		assert.equal(runnerNotStarted('error:\nFailed to spawn: pytest\n'), false);
		assert.equal(ranNoTest('Tests\n18 skipped (18)\n'), false);
		assert.equal(ranNoTest('Tests:\n0 total\n'), false);
	});

	it('strips quotes from --flag="value" arguments in commandFolders (#4300)', () => {
		assert.deepEqual(commandFolders('uv run --project="python" pytest -q'), {
			dirs: ['python'],
			packages: [],
		});
		assert.deepEqual(commandFolders("uv run --directory='endpoints/botcore' pytest -q"), {
			dirs: ['endpoints/botcore'],
			packages: [],
		});
		assert.deepEqual(commandFolders('pnpm --dir="packages/core" test'), {
			dirs: ['packages/core'],
			packages: [],
		});
	});

	it('recognizes python -m pytest usage and error prefixes in runnerNotStarted (#4300)', () => {
		const logs = [
			'ERROR: usage: python -m pytest [options] [file_or_dir]\n',
			'python -m pytest: error: unrecognized arguments: --bogus\n',
			'ERROR: usage: python3.12 -m pytest [options]\n',
			'py -3 -m pytest: error: unrecognized arguments: --bogus\n',
		];
		for (const log of logs) {
			assert.equal(runnerNotStarted(log), true, log);
			assert.equal(
				commandResult({ code: 4 }, { reasons: [], tests: [] }, log).result,
				'failed-otherwise',
				log
			);
		}
	});

	it('does not misread a crashing cargo binary or cancelled node:test run as ranNoTest (#4300)', () => {
		const crashLog =
			'running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 5 filtered out; finished in 0.00s\nrunning 1 test\nfatal runtime error: stack overflow\n';
		assert.equal(ranNoTest(crashLog), false);
		assert.equal(
			commandResult({ code: 101 }, { reasons: [], tests: [] }, crashLog).result,
			'failed-as-expected'
		);
		const cancelledNodeLog =
			'ℹ tests 2\nℹ suites 0\nℹ pass 0\nℹ fail 0\nℹ cancelled 1\nℹ skipped 1\nℹ todo 0\n';
		assert.equal(ranNoTest(cancelledNodeLog), false);
	});

	// #6305: a command running a known test runner that fails without naming a failing case
	// (such as a pre-step build type error) is failed-otherwise unless --allow-build-failure is set.
	it('records a known-runner command that fails without naming a failing case as failed-otherwise (#6305)', () => {
		const empty = { reasons: [], tests: [] };
		const buildErr =
			"src/fixture.ts(12,5): error TS2339: Property 'addedByFix' does not exist on type 'State'.\n";
		const runnerCommands = [
			'(test -f dist/index.js || pnpm -F "@lushly-dev/loam-web..." build) && pnpm -F @lushly-dev/loam-kernel exec vitest run src/foo.test.ts -t "bar"',
			'pnpm -F @lushly-dev/afd-core vitest run src/a.test.ts',
			'npx vitest run src/a.test.ts',
			'npm exec -- vitest run src/a.test.ts',
			'yarn --cwd packages/core vitest run src/a.test.ts',
			'env FOO=1 vitest run src/a.test.ts',
			'cross-env NODE_ENV=test pnpm exec vitest run src/a.test.ts',
			'(cd packages/core && pnpm exec -- vitest run src/a.test.ts)',
			'if test -f dist/index.js; then (pnpm -F pkg exec vitest run src/a.test.ts); fi',
			'python build.py && uv run pytest -q tests/test_a.py',
			'pnpm build && node --test scripts/a.test.mjs',
			'pnpm build && node --import ./setup.mjs --test-reporter=spec --test scripts/a.test.mjs',
			'cargo test -p afd --test it',
			'cargo +nightly --locked test -p afd',
			'pnpm -F @lushly-dev/loam-web build && pnpm -F @lushly-dev/loam-web exec playwright test tests/a.spec.ts',
			'cmake --build build && ctest --test-dir build --output-on-failure -R afd_tests',
		];
		for (const cmd of runnerCommands) {
			const proof = commandResult({ code: 1 }, empty, `$ ${cmd}\n${buildErr}`);
			assert.equal(proof.result, 'failed-otherwise', cmd);
			assert.match(proof.why, /ended before its test runner reported a case/, cmd);
			const allowed = commandResult({ code: 1 }, empty, `$ ${cmd}\n${buildErr}`, {
				allowBuildFailure: true,
			});
			assert.equal(allowed.result, 'failed-as-expected', cmd);
		}
		// A real failing test case reported by the runner is still failed-as-expected.
		assert.equal(
			commandResult(
				{ code: 1 },
				{ reasons: [], tests: ['src/foo.test.ts > bar'] },
				`$ ${runnerCommands[0]}\n FAIL  src/foo.test.ts > bar\n`
			).result,
			'failed-as-expected'
		);
		// Non-runner commands (builds, typechecks, linters, custom gates) keep failed-as-expected.
		const nonRunnerCommands = [
			'pnpm -F @lushly-dev/loam-web build',
			'pnpm -F @lushly-dev/loam-web typecheck',
			'cargo check -p afd',
			'node scripts/gate.mjs',
			'node scripts/gate.mjs --test',
			'node -e "console.log(\'vitest\'); process.exit(1)"',
			'node --eval="process.exit(1)" --test',
			'pnpm -F vitest build',
			'pnpm -F @lushly-dev/loam-web exec playwright install',
		];
		for (const cmd of nonRunnerCommands) {
			assert.equal(
				commandResult({ code: 1 }, empty, `$ ${cmd}\n${buildErr}`).result,
				'failed-as-expected',
				cmd
			);
		}
		// --allow-build-failure does not excuse ranNoTest, runnerNotStarted, MISSING, or exit 127.
		assert.equal(
			commandResult(
				{ code: 1 },
				empty,
				'$ pnpm -F pkg exec vitest run a.test.ts\nNo test files found, exiting with code 1\n',
				{ allowBuildFailure: true }
			).result,
			'failed-otherwise'
		);
		assert.equal(
			commandResult({ code: 2 }, empty, '$ uv run pytest\nerror: Failed to spawn: pytest\n', {
				allowBuildFailure: true,
			}).result,
			'failed-otherwise'
		);
		assert.equal(
			commandResult(
				{ code: 1 },
				empty,
				"$ pnpm exec vitest run a.test.ts\nError: Cannot find module './missing.mjs'\n",
				{ allowBuildFailure: true }
			).result,
			'failed-otherwise'
		);
		assert.equal(
			commandResult({ code: 127 }, empty, '$ vitest run\n', { allowBuildFailure: true }).result,
			'failed-otherwise'
		);
	});

	it('keeps cargo test -q and --nocapture failures with a failed summary as failed-as-expected (#6305)', () => {
		const empty = { reasons: [], tests: [] };
		const quietFail =
			'running 2 tests\n.F\nfailures:\n\n---- real_case stdout ----\npanicked at src/lib.rs:9\n\nfailures:\n    real_case\n\ntest result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s\n';
		assert.equal(
			commandResult({ code: 101 }, empty, `$ cargo test -q --test it\n${quietFail}`).result,
			'failed-as-expected'
		);
		assert.equal(
			commandResult(
				{ code: 101 },
				empty,
				`$ cargo test --test it -- --test-threads=1 --nocapture\n${quietFail}`
			).result,
			'failed-as-expected'
		);
		// A compile error under cargo test -q still has no failed summary and stays failed-otherwise.
		assert.equal(
			commandResult(
				{ code: 101 },
				empty,
				'$ cargo test -q --test it\nerror[E0308]: mismatched types\nerror: could not compile `afd`\n'
			).result,
			'failed-otherwise'
		);
	});

	it('detects wrapped test runners behind bash -c, fnm exec, timeout, time, corepack and node vitest.mjs (#6305)', () => {
		const empty = { reasons: [], tests: [] };
		const buildErr = "src/a.ts(4,1): error TS2339: Property 'x' does not exist.\n";
		const wrapped = [
			'bash -o pipefail -c "pnpm build && cargo test --test it"',
			'sh -ec "pnpm build && pnpm -F pkg exec vitest run a.test.ts"',
			'fnm exec --using 24 -- pnpm exec vitest run a.test.ts',
			'fnm exec --using 24 -- node ./node_modules/vitest/vitest.mjs run a.test.ts',
			'node ./node_modules/vitest/vitest.mjs run a.test.ts',
			'timeout 600 pnpm exec vitest run a.test.ts',
			'time -p pnpm exec vitest run a.test.ts',
			'corepack pnpm exec vitest run a.test.ts',
		];
		for (const cmd of wrapped) {
			const proof = commandResult({ code: 1 }, empty, `$ ${cmd}\n${buildErr}`);
			assert.equal(proof.result, 'failed-otherwise', cmd);
			assert.match(proof.why, /ended before its test runner reported a case/, cmd);
		}
	});

	it('handles valued flags after pnpm exec and npm exec (#6305)', () => {
		const empty = { reasons: [], tests: [] };
		const buildErr = "src/a.ts(4,1): error TS2339: Property 'x' does not exist.\n";
		for (const cmd of [
			'pnpm exec -F @lushly-dev/loam-kernel vitest run src/a.test.ts',
			'pnpm exec -C packages/core vitest run src/a.test.ts',
			'npm exec -w packages/core -- vitest run src/a.test.ts',
		]) {
			const proof = commandResult({ code: 1 }, empty, `$ ${cmd}\n${buildErr}`);
			assert.equal(proof.result, 'failed-otherwise', cmd);
		}
		assert.equal(
			commandResult({ code: 1 }, empty, `$ npm exec -c "echo hi"\n${buildErr}`).result,
			'failed-as-expected'
		);
	});

	it('unwraps Linux display wrappers xvfb-run and dbus-run-session (#6305)', () => {
		const empty = { reasons: [], tests: [] };
		const buildErr = "src/a.ts(4,1): error TS2339: Property 'x' does not exist.\n";
		for (const cmd of [
			'dbus-run-session -- xvfb-run -a pnpm -F @lushly-dev/loam-desktop exec vitest run src/a.test.ts',
			'xvfb-run -a -s "-screen 0 1280x720x24" pnpm -F @lushly-dev/loam-web exec playwright test tests/a.spec.ts',
		]) {
			const proof = commandResult({ code: 1 }, empty, `$ ${cmd}\n${buildErr}`);
			assert.equal(proof.result, 'failed-otherwise', cmd);
		}
	});

	it('honors unquoted backslash line continuations in command parsing (#6305)', () => {
		const empty = { reasons: [], tests: [] };
		const buildErr = "src/a.ts(4,1): error TS2339: Property 'x' does not exist.\n";
		for (const cmd of [
			'pnpm -F @lushly-dev/loam-kernel \\\n  exec vitest run src/a.test.ts',
			'cargo \\\r\n  test -p afd',
		]) {
			const proof = commandResult({ code: 1 }, empty, buildErr, { command: cmd });
			assert.equal(proof.result, 'failed-otherwise', cmd);
		}
	});

	it('handles POSIX shell -c flag orderings with -o, -e and -- (#6305)', () => {
		const empty = { reasons: [], tests: [] };
		const buildErr = "src/a.ts(4,1): error TS2339: Property 'x' does not exist.\n";
		for (const cmd of [
			'bash -c -- "pnpm exec vitest run a.test.ts"',
			'bash -c -e "pnpm exec vitest run a.test.ts"',
			'bash -co pipefail "cargo test --test it"',
			'bash -oc pipefail "cargo test --test it"',
		]) {
			const proof = commandResult({ code: 1 }, empty, buildErr, { command: cmd });
			assert.equal(proof.result, 'failed-otherwise', cmd);
		}
	});

	it('unwraps deep multi-wrapper chains past 4 wrappers (#6305)', () => {
		const empty = { reasons: [], tests: [] };
		const buildErr = "src/a.ts(4,1): error TS2339: Property 'x' does not exist.\n";
		for (const cmd of [
			'timeout 600 dbus-run-session -- xvfb-run -a fnm exec --using 24 -- pnpm exec vitest run a.test.ts',
			'bash -c "timeout 600 dbus-run-session -- xvfb-run -a pnpm -F pkg exec vitest run a.test.ts"',
		]) {
			const proof = commandResult({ code: 1 }, empty, buildErr, { command: cmd });
			assert.equal(proof.result, 'failed-otherwise', cmd);
		}
	});

	it('preserves backslash line continuations inside double-quoted -c scripts (#6305)', () => {
		const empty = { reasons: [], tests: [] };
		const buildErr = "src/a.ts(4,1): error TS2339: Property 'x' does not exist.\n";
		const cmd = 'bash -c "pnpm -F pkg \\\n  exec vitest run a.test.ts"';
		const proof = commandResult({ code: 1 }, empty, buildErr, { command: cmd });
		assert.equal(proof.result, 'failed-otherwise', cmd);
	});

	it('spawns Windows .cmd shims through cmd.exe and stops Windows process trees with taskkill', () => {
		const install = {
			file: 'pnpm',
			args: ['install', '--frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
		};
		assert.deepEqual(stepSpawnSpec(install, 'win32'), {
			command: 'pnpm install --frozen-lockfile --prefer-offline --ignore-scripts',
			args: null,
			shell: true,
		});
		assert.deepEqual(stepSpawnSpec(install, 'linux'), {
			command: 'pnpm',
			args: install.args,
			shell: false,
		});
		const explicitCmd = {
			file: ['C:', 'tools', 'my tool.cmd'].join('\\'),
			args: ['a b'],
		};
		assert.deepEqual(stepSpawnSpec(explicitCmd, 'win32'), {
			command: `"${explicitCmd.file}" "a b"`,
			args: null,
			shell: true,
		});
		const nodeExe = ['C:', 'Program Files', 'nodejs', 'node.exe'].join('\\');
		assert.deepEqual(stepSpawnSpec({ file: nodeExe, args: ['--test'] }, 'win32'), {
			command: nodeExe,
			args: ['--test'],
			shell: false,
		});
		assert.deepEqual(stepSpawnSpec({ shell: 'cargo test' }, 'win32'), {
			command: 'cargo test',
			args: null,
			shell: true,
		});

		const sysRoot = ['C:', 'Windows'].join('\\');
		const expectedTaskkill = ['C:', 'Windows', 'System32', 'taskkill.exe'].join('\\');
		assert.equal(taskkillCommand('linux', { SystemRoot: sysRoot }), null);
		assert.equal(taskkillCommand('win32', { SystemRoot: sysRoot }), expectedTaskkill);
		assert.equal(taskkillCommand('win32', {}), 'taskkill.exe');

		const calls = [];
		const killed = [];
		stopProcessTree({ pid: 4242, kill: (sig) => killed.push(sig) }, 'SIGINT', {
			platform: 'win32',
			env: { SystemRoot: sysRoot },
			runSync: (cmd, args, opts) => {
				calls.push({ cmd, args, opts });
				return { status: 0 };
			},
		});
		assert.equal(calls.length, 1);
		assert.equal(calls[0].cmd, expectedTaskkill);
		assert.deepEqual(calls[0].args, ['/T', '/F', '/PID', '4242']);
		assert.equal(calls[0].opts.windowsHide, true);
		assert.deepEqual(killed, [], 'falls back to child.kill only when taskkill fails');

		stopProcessTree({ pid: 4243, kill: (sig) => killed.push(sig) }, 'SIGINT', {
			platform: 'win32',
			env: { SystemRoot: sysRoot },
			runSync: () => ({ status: 128 }),
		});
		assert.deepEqual(killed, ['SIGINT']);

		const groups = [];
		stopProcessTree(
			{ pid: 5150, kill: () => assert.fail('POSIX kills the process group') },
			'SIGTERM',
			{
				platform: 'linux',
				runSync: () => assert.fail('POSIX does not run taskkill'),
				killGroup: (pid, sig) => groups.push([pid, sig]),
			}
		);
		assert.deepEqual(groups, [[5150, 'SIGTERM']]);
	});

	it('writes only inside the worktree', () => {
		const worktree = realpathSync(mkdtempSync(join(tmpdir(), 'afd-prove-inside-')));
		const outside = realpathSync(mkdtempSync(join(tmpdir(), 'afd-prove-outside-')));
		temporary.push(worktree, outside);
		symlinkSync(outside, join(worktree, 'linked'));
		writeFileSync(join(outside, 'target.txt'), 'kept\n');
		symlinkSync(join(outside, 'target.txt'), join(worktree, 'file.txt'));
		assert.match(writeInside(worktree, 'linked/a.test.mjs', 'x'), /link or a file/);
		assert.match(writeInside(worktree, 'file.txt', 'x'), /link or a folder/);
		assert.equal(readFileSync(join(outside, 'target.txt'), 'utf8'), 'kept\n');
		assert.equal(existsSync(join(outside, 'a.test.mjs')), false);
		assert.equal(writeInside(worktree, 'new/dir/a.test.mjs', 'x'), null);
		assert.ok(lstatSync(join(worktree, 'new/dir/a.test.mjs')).isFile());
	});

	it('names the record by repository', () => {
		assert.equal(repositoryOf('https://github.com/Lushly-Dev/afd.git'), 'lushly-dev/afd');
		assert.equal(repositoryOf('git@github.com:lushly-dev/afd.git'), 'lushly-dev/afd');
		assert.equal(repositoryOf('https://example.com/a/b'), null);
		assert.equal(
			proofStateDir({ XDG_STATE_HOME: '/state' }, 'linux', 'unused-home'),
			join('/state', 'botcore', 'proofs')
		);
		assert.equal(proofStateDir({ BOTCORE_PROOF_STATE: '/p' }), '/p');
		assert.equal(
			proofRecordPath('/p', 'lushly-dev/afd'),
			join('/p', 'lushly-dev', 'afd', 'proofs.jsonl')
		);
	});
});

// ---------------------------------------------------------------------------------------------
// Whole proofs in fixture repositories, with Botcore stood in for: its failing-test reader reads
// node:test's list of failing tests as Botcore's does, and its proof removal removes the worktree.

/** Botcore's two commands as the proof calls them, recording each call. */
function fakeBotcore(root, calls, { onRemove, onRead, keep = false } = {}) {
	return async (args, { input } = {}) => {
		calls.push(args);
		if (args[0] === 'disk-remove-proof') {
			if (args[1] === '--repo')
				return {
					code: 0,
					stdout: JSON.stringify({ success: true, data: { removed: [], kept: [] } }),
				};
			onRemove?.();
			if (keep)
				return {
					code: 1,
					stdout: JSON.stringify({ success: false, error: { code: 'DISK_PROOF_RUNNING' } }),
				};
			gitIn(root)(['worktree', 'remove', '--force', '--force', args[1]]);
			return {
				code: 0,
				stdout: JSON.stringify({ success: true, data: { removed: [{ path: args[1] }] } }),
			};
		}
		if (args[0] === 'failing-tests-read') {
			onRead?.();
			// As Botcore's CLI: --file reads only inside the call's target, so the log comes on stdin.
			if (args.includes('--file') || input === undefined)
				return {
					code: 1,
					stdout: JSON.stringify({
						success: false,
						error: {
							code: 'PATH_OUTSIDE_TARGET',
							message: `Path is outside the selected target: ${args[args.indexOf('--file') + 1]}`,
						},
					}),
				};
			const log = String(input).split(/\r?\n/);
			const tests = [];
			let summary = false;
			let location = null;
			for (const line of log) {
				if (line === '✖ failing tests:') summary = true;
				else if (summary && line.startsWith('test at ')) location = line.slice(8);
				else if (summary && location && line.startsWith('✖ ')) {
					tests.push(`${location}: ${line.slice(2).replace(/ \([\d.]+m?s\)$/, '')}`);
					location = null;
				} else {
					const pytest = /^(?:FAILED|ERROR) (\S+?\.py(?:::.+?)?)(?: - .*)?$/.exec(line);
					if (pytest) tests.push(pytest[1]);
				}
			}
			const code = Number(args[args.indexOf('--exit-code') + 1]);
			const reasons =
				tests.length || code === 0 ? [] : [`the run exited ${code} and named no failing test`];
			return {
				code: 0,
				stdout: JSON.stringify({
					success: true,
					data: { tests, other_failure: reasons.length > 0, reasons, exit_code: code },
				}),
			};
		}
		throw new Error(`unexpected Botcore call ${args.join(' ')}`);
	};
}

const CANARY = 'CANARY-7f3a';

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'afd-prove-')));
	temporary.push(root);
	const git = gitIn(root);
	git(['init', '--quiet', '--initial-branch', 'work']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	git(['config', 'commit.gpgsign', 'false']);
	git(['remote', 'add', 'origin', 'https://github.com/fixture/repo.git']);
	mkdirSync(join(root, 'scripts'));
	// The defect: add subtracts.
	writeFileSync(join(root, 'scripts/add.mjs'), 'export const add = (a, b) => a - b;\n');
	writeFileSync(
		join(root, 'scripts/old.test.mjs'),
		"import test from 'node:test';\ntest('old', () => {});\n"
	);
	git(['add', '.']);
	git(['commit', '--quiet', '-m', 'start']);
	const cli = (argv, input) =>
		run(argv, { git, root, readInput: () => input, now: Date.parse('2030-01-02T00:00:00Z') });
	return { root, git, cli };
}

/** Every file git sees in the working tree (tracked, changed, untracked), hashed. */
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

const test = (name, body) => `import test from 'node:test';
import assert from 'node:assert/strict';
import { add } from './add.mjs';
// ${CANARY} in the file's contents
test('${name}', () => {
	console.log('${CANARY} in the output');
	${body}
});
`;

/** Records findings on the reviewed (defective) state, then fixes it and writes tests for them. */
function reviewed(fx, findings) {
	const tree = fx.cli(['snapshot']).out;
	const report = findings
		.map(
			(_, n) =>
				`BLOCKER scripts/add.mjs:1 — finding ${n + 1}. Evidence: read. Fix: plus. Class: logic`
		)
		.join('\n');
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
			findings.map(() => 'valid').join(','),
		],
		report
	);
	assert.equal(added.code, 0, added.out);
	// The fix is made before its tests are written.
	writeFileSync(join(fx.root, 'scripts/add.mjs'), 'export const add = (a, b) => a + b;\n');
	for (const [n, finding] of findings.entries()) {
		for (const [path, content] of Object.entries(finding.files ?? {}))
			writeFileSync(join(fx.root, path), content);
		const amended = fx.cli(['amend', '--finding', String(n + 1), ...finding.amend]);
		assert.equal(amended.code, 0, amended.out);
	}
	return tree;
}

async function proveIn(fx, argv, options = {}) {
	const calls = [];
	const state = join(fx.root, '..', `${basename(fx.root)}-state`);
	temporary.push(state);
	const before = treeHash(fx.root);
	const result = await prove(argv, {
		root: fx.root,
		botcore: fakeBotcore(fx.root, calls, options),
		stateDir: state,
		proofRoot: join(fx.root, '..', `${basename(fx.root)}-proofs`),
		err: () => {},
		sleep: options.sleep,
		...(options.env ? { env: options.env } : {}),
	});
	temporary.push(join(fx.root, '..', `${basename(fx.root)}-proofs`));
	const record = proofRecordPath(state, 'fixture/repo');
	return {
		result,
		calls,
		untouched: before === treeHash(fx.root),
		lines: readProofs(record),
		raw: existsSync(record) ? readFileSync(record, 'utf8') : '',
		findings: readState(recordPath(fx.git, fx.root, 'work')).findings,
	};
}

/** Whether a process lives; a Linux zombie, which still answers kill(pid, 0), has ended. */
function processLives(pid) {
	try {
		process.kill(pid, 0);
	} catch (error) {
		return error.code !== 'ESRCH';
	}
	try {
		if (process.platform === 'linux' && /\)\s+Z\b/.test(readFileSync(`/proc/${pid}/stat`, 'utf8')))
			return false;
	} catch {}
	return true;
}

describe('prove', () => {
	it('proves two findings of one check in one run, outside the working tree', async () => {
		const fx = fixture();
		const tree = reviewed(fx, [
			{
				files: { 'scripts/add.test.mjs': test('adds two', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/add.test.mjs'],
			},
			{
				files: { 'scripts/sum.test.mjs': test('sums', 'assert.equal(add(2, 2), 4);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/sum.test.mjs'],
			},
		]);
		const { result, calls, untouched, lines, raw, findings } = await proveIn(fx, []);
		assert.equal(result.code, 0, result.out);
		assert.ok(untouched, 'the working tree is not touched');
		assert.equal(lines.length, 1, 'one run for the check');
		const [line] = lines;
		assert.equal(line.v, PROOF_VERSION);
		assert.equal(line.tree, tree);
		assert.equal(line.check, 'ci.yml (tooling tests)');
		assert.equal(line.source, 'review');
		assert.deepEqual(
			line.items.map((item) => [item.finding, item.result]),
			[
				['1', 'failed-as-expected'],
				['2', 'failed-as-expected'],
			]
		);
		assert.deepEqual(line.items[0].cases, ['scripts/add.test.mjs:5:1: adds two']);
		for (const id of ['1', '2'])
			assert.deepEqual(findings.get(id).proof, { result: 'failed-as-expected', run: line.run });
		// The lines hold no output and no file contents.
		assert.ok(!raw.includes(CANARY), raw);
		assert.ok(!JSON.stringify([...findings.values()]).includes(CANARY));
		// Botcore sweeps cut-off proofs first, then removes this one's worktree.
		assert.deepEqual(calls[0], ['disk-remove-proof', '--repo', fx.root, '--json']);
		const removal = calls.find((args) => args[0] === 'disk-remove-proof' && args[1] !== '--repo');
		assert.ok(removal, 'the worktree is removed through Botcore');
		assert.equal(fx.git(['worktree', 'list', '--porcelain']).match(/^worktree /gm).length, 1);
		// A finding with its proof is not proven again unless named.
		assert.match((await proveIn(fx, [])).result.out, /no finding waits for a proof/);
	});

	// #3665: a check that hangs on the reviewed tree is stopped, with every process it started, and
	// recorded as timed-out: neither a pass nor a catch. Its worktree is removed.
	it('stops a check that hangs, with its whole process tree, and records it timed-out', async () => {
		const fx = fixture();
		const pidFile = join(realpathSync(mkdtempSync(join(tmpdir(), 'afd-prove-hang-'))), 'pid');
		temporary.push(dirname(pidFile));
		// A step whose child never ends and ignores SIGTERM, as a test worker with a SIGTERM handler
		// and a starved event loop does: on POSIX only the group's SIGKILL ends it.
		const script = join(dirname(pidFile), 'hang.cjs');
		writeFileSync(
			script,
			[
				'const worker = "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);";',
				"const c = require('child_process').spawn(process.execPath, ['-e', worker], { stdio: 'inherit' });",
				`require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
				'setInterval(() => {}, 1000);',
			].join('\n')
		);
		const command = `node "${script.replaceAll('\\', '/')}"`;
		reviewed(fx, [{ amend: ['--decision', 'check-added', '--command', command] }]);
		// A proof that does not stop the step fails here at 90 s; its tree may still hold the run open.
		let deadline;
		const { result, lines, calls, findings } = await Promise.race([
			proveIn(fx, ['--timeout', '2']),
			new Promise((_, reject) => {
				deadline = setTimeout(() => reject(new Error('prove did not stop the hung step')), 90_000);
			}),
		]).finally(() => clearTimeout(deadline));
		assert.equal(result.code, NOT_PROVEN, result.out);
		const [item] = lines[0].items;
		assert.equal(item.result, 'timed-out');
		assert.match(item.why, /did not finish within 2s and was stopped/);
		assert.deepEqual(findings.get('1').proof, { result: 'timed-out', run: lines[0].run });
		const grandchild = Number(readFileSync(pidFile, 'utf8'));
		assert.ok(!processLives(grandchild), 'the step’s child, which ignores SIGTERM, was stopped');
		assert.ok(
			calls.some((args) => args[0] === 'disk-remove-proof' && args[1] !== '--repo'),
			'the worktree is removed through Botcore'
		);
		assert.equal(fx.git(['worktree', 'list', '--porcelain']).match(/^worktree /gm).length, 1);
	});

	it('refuses a --timeout that is not a whole number of seconds', async () => {
		const fx = fixture();
		// 2147484 s is past what a timer holds, which would fire at once.
		for (const value of ['0', '-1', '1.5', 'soon', '1e3', '0x10', '2147484'])
			assert.equal((await proveIn(fx, ['--timeout', value])).result.code, 2, value);
	});

	it('keeps a timed-out proof timed-out in the added-test report', () => {
		const [entry] = classifyAddedCasesForFile(
			'a.test.mjs',
			[{ file: 'a.test.mjs', language: 'JavaScript', name: 'hangs', line: 1, skipped: false }],
			{ result: 'timed-out', why: 'stopped', cases: [], failedCases: [], addedCases: [] }
		);
		assert.equal(entry.result, 'timed-out');
		assert.ok(PROOF_VERDICTS.includes('timed-out'));
	});

	it('records nothing for a tree whose wall clock was stepped back during a group', async () => {
		const fx = fixture();
		reviewed(fx, [
			{
				files: { 'scripts/add.test.mjs': test('adds two', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/add.test.mjs'],
			},
		]);
		// The wall clock steps back 10 s while Botcore reads the group's log.
		let offset = 0;
		const calls = [];
		const state = `${fx.root}-clock-state`;
		const proofs = `${fx.root}-clock-proofs`;
		temporary.push(state, proofs);
		await assert.rejects(
			prove([], {
				root: fx.root,
				botcore: fakeBotcore(fx.root, calls, {
					onRead: () => {
						offset = -10_000;
					},
				}),
				stateDir: state,
				proofRoot: proofs,
				err: () => {},
				clock: { now: () => Date.now() + offset, elapsed: () => performance.now() },
			}),
			/wall clock fell \d+ms behind a monotonic one .* run prove again/
		);
		assert.deepEqual(readProofs(proofRecordPath(state, 'fixture/repo')), []);
		assert.equal(readState(recordPath(fx.git, fx.root, 'work')).findings.get('1').proof, null);
	});

	it('sees a step forward that only a step exit samples, and the step back after it', async () => {
		const fx = fixture();
		const flag = `${fx.root}-clock-forward`;
		temporary.push(flag);
		reviewed(fx, [
			{
				files: {
					// The command marks the clock forward as it ends; the fake clock reads that once.
					'scripts/gate.mjs': `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(flag)}, '');\n`,
				},
				amend: ['--decision', 'check-added', '--command', 'node scripts/gate.mjs'],
			},
		]);
		const state = `${fx.root}-forward-state`;
		const proofs = `${fx.root}-forward-proofs`;
		temporary.push(state, proofs);
		// The monotonic clock stands still, so no reading is ever retried and the one forward
		// reading cannot be spent on a try that is thrown away.
		const now = () => {
			if (!existsSync(flag)) return Date.now();
			rmSync(flag);
			return Date.now() + 60_000;
		};
		await assert.rejects(
			prove(['--with', 'scripts/gate.mjs'], {
				root: fx.root,
				botcore: fakeBotcore(fx.root, []),
				stateDir: state,
				proofRoot: proofs,
				err: () => {},
				clock: { now, elapsed: () => 0 },
			}),
			/wall clock fell \d+ms behind a monotonic one/
		);
		assert.equal(existsSync(flag), false, 'the step exit read the clock');
		assert.deepEqual(readProofs(proofRecordPath(state, 'fixture/repo')), []);
	});

	it('sees a step forward and back inside one step, which only its each-second samples see', async () => {
		const fx = fixture();
		const started = `${fx.root}-command-started`;
		const release = `${fx.root}-command-release`;
		const gaveUp = `${fx.root}-command-gave-up`;
		temporary.push(started, release, gaveUp);
		reviewed(fx, [
			{
				files: {
					// The command marks that it has started, then ends only when the test releases it.
					// After ten minutes it gives up, marks that and fails, which the test refuses.
					'scripts/gate.mjs': [
						"import { existsSync, writeFileSync } from 'node:fs';",
						`writeFileSync(${JSON.stringify(started)}, '');`,
						'const until = Date.now() + 600_000;',
						'const wait = () => {',
						`	if (existsSync(${JSON.stringify(release)})) return;`,
						`	if (Date.now() < until) return setTimeout(wait, 20);`,
						`	writeFileSync(${JSON.stringify(gaveUp)}, '');`,
						'	process.exitCode = 1;',
						'};',
						'wait();',
						'',
					].join('\n'),
				},
				amend: ['--decision', 'check-added', '--command', 'node scripts/gate.mjs'],
			},
		]);
		const state = `${fx.root}-tick-state`;
		const proofs = `${fx.root}-tick-proofs`;
		temporary.push(state, proofs);
		// Both clocks and the each-second timer are the test's, so no scheduling pause can move a
		// reading: the monotonic clock moves only when a tick is fired, and the wall clock is it plus
		// `offset`. Every other sample (the stamp, the step's exit) reads them as they stand.
		let monotonic = 0;
		let offset = 0;
		const reads = [];
		const now = () => {
			reads.push(offset);
			return 1_800_000_000_000 + monotonic + offset;
		};
		const tickers = [];
		const ticker = (sample, ms) => {
			const entry = { sample, ms, stopped: false };
			tickers.push(entry);
			return () => {
				entry.stopped = true;
			};
		};
		// A tick moves the monotonic clock a second on and returns the wall offsets its sample read.
		const tick = () => {
			monotonic += 1000;
			const from = reads.length;
			for (const entry of tickers) if (!entry.stopped) entry.sample();
			return reads.slice(from);
		};
		const proving = prove(['--with', 'scripts/gate.mjs'], {
			root: fx.root,
			botcore: fakeBotcore(fx.root, []),
			stateDir: state,
			proofRoot: proofs,
			err: () => {},
			clock: { now, elapsed: () => monotonic },
			ticker,
		});
		const settled = proving.then(
			() => true,
			() => true
		);
		try {
			while (!existsSync(started) && !(await Promise.race([settled, delay(20, false)]))) {}
			assert.ok(existsSync(started), 'the command started before prove ended');
			// Inside the step: a tick reads the clock, the next reads it 10 s ahead, and the next reads
			// it back, so the step back is seen by a tick and not only by the step's exit.
			const seen = [tick()];
			offset = 10_000;
			seen.push(tick());
			offset = 0;
			seen.push(tick());
			assert.deepEqual(
				seen,
				[[0], [10_000], [0]],
				'each tick read the clock once, inside the step'
			);
			assert.equal(existsSync(gaveUp), false, 'the command was still running at the last tick');
		} finally {
			// Released and waited for even when an assertion fails, so no command outlives the test.
			writeFileSync(release, '');
			await settled;
		}
		await assert.rejects(proving, /wall clock fell \d+ms behind a monotonic one/);
		assert.deepEqual(
			tickers.map(({ ms, stopped }) => [ms, stopped]),
			[[1000, true]],
			'one each-second timer, stopped when prove ended'
		);
		assert.deepEqual(readProofs(proofRecordPath(state, 'fixture/repo')), []);
	});

	it('sees a step forward that only the overlay stamp samples, and the step back after it', async () => {
		const fx = fixture();
		const started = `${fx.root}-command-started`;
		temporary.push(started);
		reviewed(fx, [
			{
				files: {
					// The command marks that it has started; the clock reads forward only before that.
					'scripts/gate.mjs': `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(started)}, '');\n`,
				},
				amend: ['--decision', 'check-added', '--command', 'node scripts/gate.mjs'],
			},
		]);
		const state = `${fx.root}-stamp-state`;
		const proofs = `${fx.root}-stamp-proofs`;
		temporary.push(state, proofs);
		// Forward from the overlay's write of scripts/gate.mjs until the command starts.
		const overlaid = () =>
			existsSync(proofs) &&
			readdirSync(proofs).some((dir) => existsSync(join(proofs, dir, 'scripts/gate.mjs')));
		let forwardReads = 0;
		const now = () => {
			if (existsSync(started) || !overlaid()) return Date.now();
			forwardReads += 1;
			return Date.now() + 10_000;
		};
		await assert.rejects(
			prove(['--with', 'scripts/gate.mjs'], {
				root: fx.root,
				botcore: fakeBotcore(fx.root, []),
				stateDir: state,
				proofRoot: proofs,
				err: () => {},
				clock: { now, elapsed: () => performance.now() },
			}),
			/wall clock fell \d+ms behind a monotonic one/
		);
		assert.ok(forwardReads > 0, 'the stamp read the clock between the overlay and the command');
		assert.deepEqual(readProofs(proofRecordPath(state, 'fixture/repo')), []);
	});

	it('records nothing for a group stopped while it read its results', async () => {
		const fx = fixture();
		reviewed(fx, [
			{
				files: { 'scripts/add.test.mjs': test('adds two', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/add.test.mjs'],
			},
		]);
		// The stop lands after the step has exited, while Botcore reads its log: readFailures sees it.
		let stopped = 0;
		const { result, lines, findings } = await proveIn(fx, [], {
			onRead: () => {
				stopped += 1;
				process.emit('SIGINT', 'SIGINT');
			},
		});
		assert.equal(stopped, 1, 'the reader ran once');
		assert.equal(result.code, 130, result.out);
		assert.match(result.out, /stopped by SIGINT/);
		assert.deepEqual(lines, []);
		assert.equal(findings.get('1').proof, null);
	});

	it('records nothing for a command group stopped while its overlay waited to be stamped', async () => {
		const fx = fixture();
		reviewed(fx, [
			{
				files: {
					'scripts/gate.mjs':
						"import { add } from './add.mjs';\nprocess.exit(add(1, 1) === 2 ? 0 : 1);\n",
				},
				amend: ['--decision', 'check-added', '--command', 'node scripts/gate.mjs'],
			},
		]);
		// A command may build, so its overlaid file waits for the next second before it is stamped
		// (#3414); the stop lands in that wait.
		const waits = [];
		const { result, lines, findings } = await proveIn(fx, ['--with', 'scripts/gate.mjs'], {
			sleep: async (ms) => {
				waits.push(ms);
				process.emit('SIGINT', 'SIGINT');
			},
		});
		assert.equal(waits.length, 1, 'the overlay waited once');
		assert.equal(result.code, 130, result.out);
		assert.match(result.out, /stopped by SIGINT/);
		assert.deepEqual(lines, []);
		assert.equal(findings.get('1').proof, null);
	});

	it('marks the worktree for Botcore as it makes it', async () => {
		const fx = fixture();
		reviewed(fx, [
			{
				files: { 'scripts/add.test.mjs': test('adds', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/add.test.mjs'],
			},
		]);
		let mark = null;
		await proveIn(fx, [], {
			onRemove: () => {
				mark = fx.git(['worktree', 'list', '--porcelain']);
			},
		});
		const started = Math.round(Date.now() / 1000 - process.uptime());
		const reason = /locked botcore-proof pid=(\d+) started=(\d+)/.exec(mark);
		assert.ok(reason, mark);
		assert.equal(Number(reason[1]), process.pid);
		assert.ok(Math.abs(Number(reason[2]) - started) <= 1);
		assert.match(mark, /\ndetached\n/);
	});

	it('tells a test that cannot fail, a missing name and gone objects apart', async () => {
		const fx = fixture();
		reviewed(fx, [
			{
				files: { 'scripts/always.test.mjs': test('always', 'assert.ok(true);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/always.test.mjs'],
			},
			{
				files: {
					'scripts/missing.test.mjs': `import test from 'node:test';\nimport { subtract } from './add.mjs';\ntest('subtracts', () => subtract(1, 1));\n`,
				},
				amend: ['--decision', 'check-added', '--tests', 'scripts/missing.test.mjs'],
			},
		]);
		const { result, lines, findings } = await proveIn(fx, []);
		assert.equal(result.code, NOT_PROVEN, result.out);
		assert.deepEqual(
			lines[0].items.map((item) => item.result),
			['passed-without-the-change', 'failed-otherwise']
		);
		assert.equal(findings.get('1').proof.result, 'passed-without-the-change');

		// A snapshot whose objects are gone: the tree object itself is deleted.
		const gone = fixture();
		// A change before the snapshot, so its tree is not the commit's, which must stay.
		writeFileSync(join(gone.root, 'notes.txt'), 'reviewed\n');
		const tree = reviewed(gone, [
			{
				files: { 'scripts/add.test.mjs': test('adds', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/add.test.mjs'],
			},
		]);
		rmSync(join(gone.root, '.git/objects', tree.slice(0, 2), tree.slice(2)));
		const lost = await proveIn(gone, []);
		assert.equal(lost.lines[0].items[0].result, 'could-not-replay');
		assert.match(lost.lines[0].items[0].why, /objects are gone|not a tree/);
		assert.equal(lost.lines[0].check, null);
		assert.ok(lost.untouched);
	});

	it('proves a covered reason, a command and an example on a named commit', async () => {
		const fx = fixture();
		// The check that covers the finding is already in the reviewed tree.
		writeFileSync(
			join(fx.root, 'scripts/cover.test.mjs'),
			test('covers', 'assert.equal(add(2, 1), 3);')
		);
		reviewed(fx, [
			{
				amend: [
					'--decision',
					'no-check',
					'--reason',
					'covered',
					'--covered-by',
					'scripts/cover.test.mjs',
				],
			},
			{
				files: {
					'scripts/gate.mjs':
						"import { add } from './add.mjs';\nprocess.exit(add(1, 1) === 2 ? 0 : 1);\n",
				},
				amend: ['--decision', 'check-added', '--command', 'node scripts/gate.mjs'],
			},
		]);
		const { result, lines, findings } = await proveIn(fx, ['--with', 'scripts/gate.mjs']);
		assert.equal(result.code, 0, result.out);
		const items = lines.flatMap((line) => line.items);
		assert.deepEqual(
			items.map((item) => [item.finding, item.kind, item.result]),
			[
				['1', 'tests', 'failed-as-expected'],
				['2', 'command', 'failed-as-expected'],
			]
		);
		assert.equal(items[0].covered, true);
		assert.deepEqual(items[1].with, ['scripts/gate.mjs']);
		assert.equal(findings.get('2').proof.result, 'failed-as-expected');

		// An escape's fix and its parent: the check is proven on the commit before the fix.
		fx.git(['add', 'scripts/add.mjs']);
		const parent = fx.git(['rev-parse', 'HEAD']).trim();
		fx.git(['commit', '--quiet', '-m', 'fix: add adds']);
		writeFileSync(
			join(fx.root, 'scripts/class.test.mjs'),
			test('class', 'assert.equal(add(3, 4), 7);')
		);
		const example = await proveIn(fx, [
			'--commit',
			'HEAD~1',
			'--tests',
			'scripts/class.test.mjs',
			'--json',
		]);
		assert.equal(example.result.code, 0, example.result.out);
		const line = example.lines.at(-1);
		assert.equal(line.source, 'example');
		assert.equal(line.commit, parent);
		assert.equal(line.items[0].finding, null);
		assert.equal(line.items[0].result, 'failed-as-expected');
		assert.equal(JSON.parse(example.result.out).runs[0].run, line.run);
		assert.ok(example.untouched);
	});

	it('finds a blob of the reviewed state that git no longer has', () => {
		const fx = fixture();
		writeFileSync(join(fx.root, 'notes.txt'), 'only in the reviewed state\n');
		const tree = fx.cli(['snapshot']).out;
		assert.equal(missingObjects(fx.git, tree), null);
		const blob = fx.git(['rev-parse', `${tree}:notes.txt`]).trim();
		rmSync(join(fx.root, '.git/objects', blob.slice(0, 2), blob.slice(2)));
		assert.equal(missingObjects(fx.git, tree), '1 of its objects are gone');
	});

	it('leaves a finding that changed while it was proven', async () => {
		const fx = fixture();
		reviewed(fx, [
			{
				files: { 'scripts/add.test.mjs': test('adds', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/add.test.mjs'],
			},
		]);
		const { result, findings, lines } = await proveIn(fx, [], {
			onRemove: () => fx.cli(['amend', '--finding', '1', '--lines', '1-2']),
		});
		assert.match(result.out, /finding 1 changed while it was proven/);
		assert.equal(findings.get('1').proof, null);
		assert.equal(lines.length, 1, 'the run is still recorded');
	});

	it('refuses what it cannot prove before anything runs', async () => {
		const fx = fixture();
		reviewed(fx, [{ amend: ['--decision', 'check-added', '--tests', 'scripts/nowhere.test.mjs'] }]);
		const { result, calls } = await proveIn(fx, []);
		assert.equal(result.code, 3);
		assert.match(result.out, /nowhere\.test\.mjs is not in the working tree/);
		assert.equal(calls.length, 0);
		assert.equal((await proveIn(fx, ['--finding', '9'])).result.code, 3);
		assert.equal((await proveIn(fx, ['--tests', 'a.test.mjs'])).result.code, 2);
		assert.equal((await proveIn(fx, ['--commit', 'HEAD'])).result.code, 2);
		assert.equal((await proveIn(fx, ['--commit', 'nope', '--command', 'true'])).result.code, 3);
	});

	it('keeps findings that share a test file apart, and an old case from proving a new one', async () => {
		const fx = fixture();
		// A case already in the reviewed file fails there too.
		writeFileSync(
			join(fx.root, 'scripts/pre.test.mjs'),
			test('was there', 'assert.equal(add(1, 1), 2);')
		);
		reviewed(fx, [
			{
				files: { 'scripts/both.test.mjs': test('adds', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/both.test.mjs'],
			},
			{ amend: ['--decision', 'check-added', '--tests', 'scripts/both.test.mjs'] },
			{
				files: {
					'scripts/pre.test.mjs': `${test('was there', 'assert.equal(add(1, 1), 2);')}\ntest('new and passing', () => {});\n`,
				},
				amend: ['--decision', 'check-added', '--tests', 'scripts/pre.test.mjs'],
			},
		]);
		const { result, lines } = await proveIn(fx, []);
		assert.equal(result.code, NOT_PROVEN, result.out);
		const items = Object.fromEntries(
			lines.flatMap((line) => line.items).map((item) => [item.finding, item])
		);
		assert.equal(items['1'].result, 'could-not-replay');
		assert.match(items['1'].why, /also finding 2's/);
		assert.equal(items['2'].result, 'could-not-replay');
		// The file changed and only its old case failed: a strengthened case cannot be told apart.
		assert.equal(items['3'].result, 'could-not-replay');
		assert.match(items['3'].why, /strengthened case/);
	});

	it('writes the proof into the branch it was started on', async () => {
		const fx = fixture();
		reviewed(fx, [
			{
				files: { 'scripts/add.test.mjs': test('adds', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/add.test.mjs'],
			},
		]);
		const { result, findings } = await proveIn(fx, [], {
			onRemove: () => fx.git(['switch', '--quiet', '-c', 'elsewhere']),
		});
		assert.equal(result.code, 0, result.out);
		assert.equal(findings.get('1').proof.result, 'failed-as-expected');
		assert.equal(existsSync(recordPath(fx.git, fx.root, 'elsewhere')), false);
	});

	it('refuses a link in the reviewed state, a file in .git and a test given as a helper', async () => {
		const fx = fixture();
		const outside = realpathSync(mkdtempSync(join(tmpdir(), 'afd-prove-away-')));
		temporary.push(outside);
		symlinkSync(outside, join(fx.root, 'away'));
		reviewed(fx, [
			{
				files: { 'scripts/add.test.mjs': test('adds', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/add.test.mjs'],
			},
		]);
		// The reviewed state holds the link; the working tree has a real folder there now.
		rmSync(join(fx.root, 'away'));
		mkdirSync(join(fx.root, 'away'));
		writeFileSync(join(fx.root, 'away/helper.mjs'), 'export {};\n');
		const linked = await proveIn(fx, ['--with', 'away/helper.mjs']);
		assert.equal(linked.lines[0].items[0].result, 'could-not-replay');
		assert.match(linked.lines[0].items[0].why, /link or a file in the reviewed state/);
		assert.deepEqual(readdirSync(outside), []);
		assert.equal((await proveIn(fx, ['--finding', '1', '--with', '.git/config'])).result.code, 2);
		assert.equal(
			(await proveIn(fx, ['--finding', '1', '--with', 'scripts/add.test.mjs'])).result.code,
			2
		);
		assert.equal((await proveIn(fx, ['--commit', 'HEAD', '--tests', ','])).result.code, 2);
	});

	it('runs only the tooling tests the gate lists, and reads a command that cannot run', async () => {
		const fx = fixture();
		writeFileSync(
			join(fx.root, 'scripts/run-tooling-tests.mjs'),
			"export const testFiles = ['scripts/listed.test.mjs'];\n"
		);
		reviewed(fx, [
			{
				files: { 'scripts/unlisted.test.mjs': test('adds', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/unlisted.test.mjs'],
			},
			{ amend: ['--decision', 'check-added', '--command', 'node scripts/new-gate.mjs'] },
			{ amend: ['--decision', 'check-added', '--command', 'call scripts\\missing.cmd'] },
			{
				amend: [
					'--decision',
					'no-check',
					'--reason',
					'covered',
					'--covered-by',
					'the `pnpm test` run in ci',
				],
			},
		]);
		writeFileSync(join(fx.root, 'scripts/new-gate.mjs'), 'process.exit(1);\n');
		const { lines, calls } = await proveIn(fx, []);
		const items = Object.fromEntries(
			lines.flatMap((line) => line.items).map((item) => [item.finding, item])
		);
		assert.equal(items['1'].result, 'could-not-replay');
		assert.match(items['1'].why, /not in scripts\/run-tooling-tests\.mjs/);
		assert.equal(items['2'].result, 'could-not-replay');
		assert.match(items['2'].why, /names scripts\/new-gate\.mjs, which the reviewed state lacks/);
		assert.equal(items['3'].result, 'could-not-replay');
		assert.match(items['3'].why, /names scripts\/missing\.cmd, which the reviewed state lacks/);
		assert.equal(items['4'].result, 'could-not-replay');
		assert.match(items['4'].why, /a command is never run from its text/);
		assert.ok(!calls.some((args) => args[0] === 'failing-tests-read'), 'nothing was run');

		// A command whose missing file is not extracted by commandPaths (e.g. a quoted path with a
		// space) still reads Windows cmd.exe's not-recognized output as failed-otherwise, never as
		// failed-as-expected. The phrase is assembled at runtime so the echoed `$ ...` header cannot
		// match MISSING on its own.
		const cmdFx = fixture();
		reviewed(cmdFx, [
			{
				amend: [
					'--decision',
					'check-added',
					'--command',
					`node -e "console.error(\\"'scripts\\\\missing file.cmd' \\" + \\"is not recognized \\" + \\"as an internal or external command,\\"); process.exit(1)"`,
				],
			},
		]);
		const cmdRes = await proveIn(cmdFx, []);
		assert.equal(cmdRes.result.code, NOT_PROVEN, cmdRes.result.out);
		assert.equal(cmdRes.lines[0].items[0].result, 'failed-otherwise');
		assert.match(cmdRes.lines[0].items[0].why, /want of a module or file/);
	});

	// #3539: a command that runs no test is not a catch, and a command run from a package's folder
	// names the --with file by its package-relative path.
	it('records a command that ran no test as failed-otherwise, and takes a package-relative path', async () => {
		const fx = fixture();
		reviewed(fx, [
			{
				amend: [
					'--decision',
					'check-added',
					'--command',
					// The runner's line is assembled at run time, so the `$ ...` header cannot match.
					`node -e "console.log('No test ' + 'files found, exiting with code 1'); process.exit(1)"`,
				],
			},
			{ amend: ['--decision', 'check-added', '--command', 'cd pkg && node gates/new.mjs'] },
		]);
		mkdirSync(join(fx.root, 'pkg/gates'), { recursive: true });
		writeFileSync(join(fx.root, 'pkg/gates/new.mjs'), 'process.exit(1);\n');
		const { result, lines } = await proveIn(fx, ['--with', 'pkg/gates/new.mjs']);
		assert.equal(result.code, NOT_PROVEN, result.out);
		const items = Object.fromEntries(
			lines.flatMap((line) => line.items).map((item) => [item.finding, item])
		);
		assert.equal(items['1'].result, 'failed-otherwise');
		assert.match(items['1'].why, /ran no test/);
		assert.equal(items['2'].result, 'failed-as-expected', items['2'].why);
	});

	it('refuses a --with file named from a folder the command does not run in', async () => {
		const fx = fixture();
		reviewed(fx, [
			{ amend: ['--decision', 'check-added', '--command', 'node gates/new.mjs'] },
			{ amend: ['--decision', 'check-added', '--command', 'cd other && node gates/new.mjs'] },
		]);
		mkdirSync(join(fx.root, 'pkg/gates'), { recursive: true });
		writeFileSync(join(fx.root, 'pkg/gates/new.mjs'), 'process.exit(1);\n');
		const { lines } = await proveIn(fx, ['--with', 'pkg/gates/new.mjs']);
		for (const item of lines.flatMap((line) => line.items)) {
			assert.equal(item.result, 'could-not-replay', item.why);
			assert.match(item.why, /names gates\/new\.mjs, which the reviewed state lacks/);
		}
	});

	it('records a command that exits 0 having run no test as failed-otherwise', async () => {
		const fx = fixture();
		reviewed(fx, [
			{
				amend: ['--decision', 'check-added', '--command', `node -e "console.log('# tests ' + 0)"`],
			},
		]);
		const { lines } = await proveIn(fx, []);
		assert.equal(lines[0].items[0].result, 'failed-otherwise', lines[0].items[0].why);
		assert.match(lines[0].items[0].why, /ran no test/);
	});

	// #4300: unmatched -t/-k filters and uv spawn failures are failed-otherwise end to end.
	it('records vitest all-skipped, pytest deselected and uv spawn failure as failed-otherwise (#4300)', async () => {
		const fx = fixture();
		reviewed(fx, [
			{
				amend: [
					'--decision',
					'check-added',
					'--command',
					`node -e "console.log(' Test Files  1 skipped (1)\\n      Tests  18 skipped (18)')"`,
				],
			},
			{
				amend: [
					'--decision',
					'check-added',
					'--command',
					`node -e "console.error('error: Failed to ' + 'spawn: pytest\\n  cause: program not found'); process.exit(2)"`,
				],
			},
			{
				amend: [
					'--decision',
					'check-added',
					'--command',
					`node -e "console.log('26 deselected in 0.69s'); process.exit(5)"`,
				],
			},
		]);
		const { result, lines } = await proveIn(fx, []);
		assert.equal(result.code, NOT_PROVEN, result.out);
		const items = Object.fromEntries(
			lines.flatMap((line) => line.items).map((item) => [item.finding, item])
		);
		assert.equal(items['1'].result, 'failed-otherwise', items['1'].why ?? '');
		assert.match(items['1'].why, /ran no test/);
		assert.equal(items['2'].result, 'failed-otherwise', items['2'].why ?? '');
		assert.match(items['2'].why, /could not start its test runner/);
		assert.equal(items['3'].result, 'failed-otherwise', items['3'].why ?? '');
		assert.match(items['3'].why, /ran no test/);
	});

	// #6305: a build that fails before a known test runner starts is failed-otherwise unless
	// --allow-build-failure is explicitly passed.
	it('records a pre-runner build failure as failed-otherwise unless --allow-build-failure is given (#6305)', async () => {
		const fx = fixture();
		mkdirSync(join(fx.root, 'src'), { recursive: true });
		writeFileSync(join(fx.root, 'src/a.test.ts'), '// placeholder test file\n');
		fx.git(['add', 'src/a.test.ts']);
		fx.git(['commit', '--quiet', '-m', 'add test file']);
		const buildFailThenVitest =
			'(node -e "console.error(\'error TS2339: missing\'); process.exit(1)") && pnpm -F @lushly-dev/loam-kernel exec vitest run src/a.test.ts';
		reviewed(fx, [
			{ amend: ['--decision', 'check-added', '--command', buildFailThenVitest] },
			{ amend: ['--decision', 'check-added', '--tests', 'scripts/a.test.mjs'] },
		]);
		const rejected = await proveIn(fx, ['--finding', '1']);
		assert.equal(rejected.result.code, NOT_PROVEN, rejected.result.out);
		assert.equal(rejected.lines[0].items[0].result, 'failed-otherwise');
		assert.match(
			rejected.lines[0].items[0].why ?? '',
			/ended before its test runner reported a case/
		);
		assert.equal(rejected.lines[0].items[0].allow_build_failure, undefined);

		const allowed = await proveIn(fx, ['--finding', '1', '--allow-build-failure']);
		assert.equal(allowed.result.code, 0, allowed.result.out);
		const allowedItem = allowed.lines.at(-1).items[0];
		assert.equal(allowedItem.result, 'failed-as-expected');
		assert.equal(allowedItem.allow_build_failure, true);

		const example = await proveIn(fx, [
			'--commit',
			'HEAD',
			'--command',
			buildFailThenVitest,
			'--allow-build-failure',
		]);
		assert.equal(example.result.code, 0, example.result.out);
		assert.equal(example.lines.at(-1).items[0].result, 'failed-as-expected');
		assert.equal(example.lines.at(-1).items[0].allow_build_failure, true);

		// Refused for --tests checks (example mode, explicit finding, and mixed pending set).
		const badExample = await proveIn(fx, [
			'--commit',
			'HEAD',
			'--tests',
			'scripts/a.test.mjs',
			'--allow-build-failure',
		]);
		assert.equal(badExample.result.code, 2, badExample.result.out);
		const badFinding = await proveIn(fx, ['--finding', '2', '--allow-build-failure']);
		assert.equal(badFinding.result.code, 3, badFinding.result.out);
		const mixedPending = await proveIn(fx, ['--allow-build-failure']);
		assert.equal(mixedPending.result.code, 3, mixedPending.result.out);
	});

	it('runs a locked Python suite setup step once per proof worktree for --command (#4300)', async () => {
		const fx = fixture();
		mkdirSync(join(fx.root, 'py'), { recursive: true });
		mkdirSync(join(fx.root, '.github/workflows'), { recursive: true });
		mkdirSync(join(fx.root, 'scripts/affected'), { recursive: true });
		writeFileSync(join(fx.root, 'py/uv.lock'), '');
		writeFileSync(join(fx.root, '.github/workflows/python.yml'), '');
		// Stand-in `uv` on PATH: `uv sync ...` writes a marker file (and increments a count);
		// `uv run pytest ...` succeeds only once the marker exists, exiting 1 as a real failure.
		const bin = mkdtempSync(join(tmpdir(), 'afd-fake-uv-'));
		temporary.push(bin);
		const fakeUvJs = join(bin, 'uv-stub.mjs');
		writeFileSync(
			fakeUvJs,
			`import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'sync') {
	if (process.env.FAIL_UV_SYNC) process.exit(2);
	appendFileSync('.synced', '1\\n');
	writeFileSync('.ready', 'ok');
	process.exit(0);
}
if (args[0] === 'run') {
	if (!existsSync('.ready')) {
		console.error('error: Failed to spawn: pytest\\n  cause: program not found');
		process.exit(2);
	}
	console.log('FAILED tests/test_a.py::test_x - assert False');
	process.exit(1);
}
process.exit(1);
`
		);
		if (process.platform === 'win32') {
			writeFileSync(join(bin, 'uv.cmd'), `@echo off\r\n"${process.execPath}" "${fakeUvJs}" %*\r\n`);
		} else {
			writeFileSync(join(bin, 'uv'), `#!/bin/sh\nexec "${process.execPath}" "${fakeUvJs}" "$@"\n`, {
				mode: 0o755,
			});
		}
		writeFileSync(
			join(fx.root, 'scripts/affected/suites.generated.mjs'),
			`export const SUITES = [{ workflow: 'python.yml', steps: [{ cwd: 'py', run: 'uv sync --frozen --all-extras' }] }];\n`
		);
		fx.git([
			'add',
			'py/uv.lock',
			'.github/workflows/python.yml',
			'scripts/affected/suites.generated.mjs',
		]);
		fx.git(['commit', '--quiet', '-m', 'add python suite']);
		reviewed(fx, [
			{ amend: ['--decision', 'check-added', '--command', 'cd py && uv run pytest -q -k one'] },
			{ amend: ['--decision', 'check-added', '--command', 'cd py && uv run pytest -q -k two'] },
		]);
		const pathSep = process.platform === 'win32' ? ';' : ':';
		const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
		const env = { ...process.env, [pathKey]: `${bin}${pathSep}${process.env[pathKey] ?? ''}` };
		const ok = await proveIn(fx, ['--json'], { env });
		assert.equal(ok.result.code, 0, ok.result.out);
		assert.deepEqual(ok.lines[0].steps, [
			'uv sync --frozen --all-extras',
			'cd py && uv run pytest -q -k one',
		]);
		// Second command group in the same worktree reuses the synced Python environment.
		assert.deepEqual(ok.lines[1].steps, ['cd py && uv run pytest -q -k two']);
		assert.equal(ok.lines[0].items[0].result, 'failed-as-expected');
		assert.equal(ok.lines[1].items[0].result, 'failed-as-expected');

		// When uv sync fails, the proof is failed-otherwise ("a setup step failed"), never failed-as-expected.
		const bad = await proveIn(fx, ['--finding', '1', '--json'], {
			env: { ...env, FAIL_UV_SYNC: '1' },
		});
		assert.equal(bad.result.code, NOT_PROVEN, bad.result.out);
		const badRun = bad.lines.at(-1);
		assert.equal(badRun.items[0].result, 'failed-otherwise');
		assert.match(badRun.items[0].why, /a setup step failed/);
	});

	it('reuses synced Python env when --with writes only test files under the suite folder (#4300)', async () => {
		const fx = fixture();
		mkdirSync(join(fx.root, 'py/tests'), { recursive: true });
		mkdirSync(join(fx.root, '.github/workflows'), { recursive: true });
		mkdirSync(join(fx.root, 'scripts/affected'), { recursive: true });
		writeFileSync(join(fx.root, 'py/uv.lock'), '');
		writeFileSync(join(fx.root, '.github/workflows/python.yml'), '');
		const bin = mkdtempSync(join(tmpdir(), 'afd-fake-uv-reuse-'));
		temporary.push(bin);
		const fakeUvJs = join(bin, 'uv-stub.mjs');
		writeFileSync(
			fakeUvJs,
			`import { existsSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'sync') { writeFileSync('.ready', 'ok'); process.exit(0); }
if (args[0] === 'run') {
	if (!existsSync('.ready')) { console.error('error: Failed to spawn: pytest'); process.exit(2); }
	console.log('FAILED tests/test_a.py::test_x - assert False');
	process.exit(1);
}
process.exit(1);
`
		);
		if (process.platform === 'win32') {
			writeFileSync(join(bin, 'uv.cmd'), `@echo off\r\n"${process.execPath}" "${fakeUvJs}" %*\r\n`);
		} else {
			writeFileSync(join(bin, 'uv'), `#!/bin/sh\nexec "${process.execPath}" "${fakeUvJs}" "$@"\n`, {
				mode: 0o755,
			});
		}
		writeFileSync(
			join(fx.root, 'scripts/affected/suites.generated.mjs'),
			`export const SUITES = [{ workflow: 'python.yml', steps: [{ cwd: 'py', run: 'uv sync --frozen --all-extras' }] }];\n`
		);
		fx.git([
			'add',
			'py/uv.lock',
			'.github/workflows/python.yml',
			'scripts/affected/suites.generated.mjs',
		]);
		fx.git(['commit', '--quiet', '-m', 'add python suite']);
		reviewed(fx, [
			{
				amend: [
					'--decision',
					'check-added',
					'--command',
					'cd py && uv run pytest -q tests/test_extra.py -k one',
				],
			},
			{
				amend: [
					'--decision',
					'check-added',
					'--command',
					'cd py && uv run pytest -q tests/test_extra.py -k two',
				],
			},
		]);
		writeFileSync(join(fx.root, 'py/tests/test_extra.py'), 'def test_x(): assert False\n');
		const pathSep = process.platform === 'win32' ? ';' : ':';
		const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
		const env = { ...process.env, [pathKey]: `${bin}${pathSep}${process.env[pathKey] ?? ''}` };
		const ok = await proveIn(fx, ['--with', 'py/tests/test_extra.py', '--json'], { env });
		assert.equal(ok.result.code, 0, ok.result.out);
		assert.deepEqual(ok.lines[0].steps, [
			'uv sync --frozen --all-extras',
			'cd py && uv run pytest -q tests/test_extra.py -k one',
		]);
		// Test file overlay inside `py/` must not invalidate the synced Python environment.
		assert.deepEqual(ok.lines[1].steps, ['cd py && uv run pytest -q tests/test_extra.py -k two']);
	});

	it('invalidates cached Python sync before spawning a failing manifest overlay sync (#4300)', async () => {
		const fx = fixture();
		mkdirSync(join(fx.root, 'py'), { recursive: true });
		mkdirSync(join(fx.root, '.github/workflows'), { recursive: true });
		mkdirSync(join(fx.root, 'scripts/affected'), { recursive: true });
		writeFileSync(join(fx.root, 'py/uv.lock'), '');
		writeFileSync(join(fx.root, 'py/pyproject.toml'), '[project]\nname = "ok"\n');
		writeFileSync(join(fx.root, '.github/workflows/python.yml'), '');
		const bin = mkdtempSync(join(tmpdir(), 'afd-fake-uv-inv-'));
		temporary.push(bin);
		const fakeUvJs = join(bin, 'uv-stub.mjs');
		writeFileSync(
			fakeUvJs,
			`import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'sync') {
	if (readFileSync('pyproject.toml', 'utf8').includes('broken')) {
		rmSync('.ready', { force: true });
		process.exit(2);
	}
	writeFileSync('.ready', 'ok');
	process.exit(0);
}
if (args[0] === 'run') {
	if (!existsSync('.ready')) { console.error('error: Failed to spawn: pytest'); process.exit(2); }
	console.log('FAILED tests/test_a.py::test_x - assert False');
	process.exit(1);
}
process.exit(1);
`
		);
		if (process.platform === 'win32') {
			writeFileSync(join(bin, 'uv.cmd'), `@echo off\r\n"${process.execPath}" "${fakeUvJs}" %*\r\n`);
		} else {
			writeFileSync(join(bin, 'uv'), `#!/bin/sh\nexec "${process.execPath}" "${fakeUvJs}" "$@"\n`, {
				mode: 0o755,
			});
		}
		writeFileSync(
			join(fx.root, 'scripts/affected/suites.generated.mjs'),
			`export const SUITES = [{ workflow: 'python.yml', steps: [{ cwd: 'py', run: 'uv sync --frozen --all-extras' }] }];\n`
		);
		fx.git([
			'add',
			'py/uv.lock',
			'py/pyproject.toml',
			'.github/workflows/python.yml',
			'scripts/affected/suites.generated.mjs',
		]);
		fx.git(['commit', '--quiet', '-m', 'add python suite']);
		const tree = fx.git(['rev-parse', 'HEAD^{tree}']).trim();
		const brokenToml = Buffer.from('[project]\nname = "broken"\n');
		const jobs = [
			{
				finding: '1',
				source: 'review',
				kind: 'command',
				tests: [],
				command: 'cd py && uv run pytest -q -k one',
				overlay: true,
				with: [],
				files: new Map(),
				tree,
				commit: null,
			},
			{
				finding: '2',
				source: 'review',
				kind: 'command',
				tests: [],
				command: 'cd py && uv run pytest -q -k two',
				overlay: true,
				with: ['py/pyproject.toml'],
				files: new Map([['py/pyproject.toml', brokenToml]]),
				tree,
				commit: null,
			},
			{
				finding: '3',
				source: 'review',
				kind: 'command',
				tests: [],
				command: 'cd py && uv run pytest -q -k three',
				overlay: true,
				with: [],
				files: new Map(),
				tree,
				commit: null,
			},
		];
		const pathSep = process.platform === 'win32' ? ';' : ':';
		const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
		const env = { ...process.env, [pathKey]: `${bin}${pathSep}${process.env[pathKey] ?? ''}` };
		const proofRoot = join(fx.root, '..', `${basename(fx.root)}-proofs`);
		temporary.push(proofRoot);
		const calls = [];
		const session = await executeProofSession(
			new Map([[`${tree}\0`, { tree, commit: null, jobs }]]),
			{
				root: fx.root,
				git: fx.git,
				botcore: fakeBotcore(fx.root, calls),
				proofRoot,
				env,
				err: () => {},
				repository: 'fixture/repo',
			}
		);
		assert.equal(session.lines[0].items[0].result, 'failed-as-expected');
		assert.equal(session.lines[1].items[0].result, 'failed-otherwise');
		// After group 2's manifest overlay broke and failed `uv sync`, group 3 must re-run `uv sync`.
		assert.deepEqual(session.lines[2].steps, [
			'uv sync --frozen --all-extras',
			'cd py && uv run pytest -q -k three',
		]);
		assert.equal(session.lines[2].items[0].result, 'failed-as-expected');
	});

	it('installs dependencies and proves a tooling test when pnpm-lock.yaml is present', async () => {
		const fx = fixture();
		writeFileSync(
			join(fx.root, 'package.json'),
			`${JSON.stringify({ name: 'proof-lockfile-fixture', private: true }, null, '\t')}\n`
		);
		writeFileSync(
			join(fx.root, 'pnpm-lock.yaml'),
			"lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n  .:\n    {}\n"
		);
		fx.git(['add', 'package.json', 'pnpm-lock.yaml']);
		fx.git(['commit', '--quiet', '-m', 'add lockfile']);
		reviewed(fx, [
			{
				files: { 'scripts/add.test.mjs': test('adds two', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/add.test.mjs'],
			},
		]);
		const { result, lines, untouched } = await proveIn(fx, ['--json']);
		assert.equal(result.code, 0, result.out);
		assert.ok(untouched, 'the working tree is not touched');
		assert.equal(lines[0].items[0].result, 'failed-as-expected');
		const parsed = JSON.parse(result.out);
		assert.equal(parsed.logs.length, 1);
		const installLog = join(parsed.logs[0], 'install.log');
		assert.ok(existsSync(installLog), 'the lockfile install step ran and wrote install.log');
		assert.match(
			readFileSync(installLog, 'utf8'),
			/^\$ pnpm install --frozen-lockfile --prefer-offline --ignore-scripts\n/
		);
	});

	it("names the reader's refusal rather than recording a result", async () => {
		const fx = fixture();
		reviewed(fx, [
			{
				files: { 'scripts/add.test.mjs': test('adds', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/add.test.mjs'],
			},
		]);
		const calls = [];
		const fake = fakeBotcore(fx.root, calls);
		// A reader that takes the log as a file outside its target, as Botcore's CLI refuses it.
		const refusing = (args, options) =>
			args[0] === 'failing-tests-read'
				? fake([...args, '--file', '/outside.log'], {})
				: fake(args, options);
		await assert.rejects(
			prove([], {
				root: fx.root,
				botcore: refusing,
				stateDir: `${fx.root}-refused-state`,
				proofRoot: `${fx.root}-refused-proofs`,
				err: () => {},
			}),
			/gave no answer \(PATH_OUTSIDE_TARGET: Path is outside the selected target: \/outside\.log\)/
		);
		temporary.push(`${fx.root}-refused-state`, `${fx.root}-refused-proofs`);
		// The worktree still went.
		assert.equal(fx.git(['worktree', 'list', '--porcelain']).match(/^worktree /gm).length, 1);
	});

	it('reports a worktree Botcore did not remove', async () => {
		const fx = fixture();
		reviewed(fx, [
			{
				files: { 'scripts/add.test.mjs': test('adds', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/add.test.mjs'],
			},
		]);
		const kept = await proveIn(fx, ['--json'], { keep: true });
		assert.equal(kept.result.code, LEFT, kept.result.out);
		const out = JSON.parse(kept.result.out);
		assert.equal(out.left.length, 1);
		assert.equal(out.left[0].why, 'DISK_PROOF_RUNNING');
		// The fixture's stand-in leaves it locked; git removes it for the test.
		gitIn(fx.root)(['worktree', 'remove', '--force', '--force', out.left[0].path]);
	});

	it('stops on a signal, ends the step process tree and still removes its worktree', async () => {
		const isAlive = (pid) => {
			try {
				process.kill(pid, 0);
			} catch (error) {
				return error.code !== 'ESRCH';
			}
			// In containers without a reaping PID 1, a killed child lingers as a zombie (`Z`) that
			// still answers kill(pid, 0). Treat Linux zombies as dead.
			if (process.platform === 'linux') {
				try {
					const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
					if (/\)\s+Z\b/.test(stat)) return false;
				} catch {}
			}
			return true;
		};
		// Windows cannot send a child SIGINT from a parent, so an IPC message asks the harness to
		// emit SIGINT and run the real handler, tree kill and cleanup there; on POSIX we cover both
		// a real OS SIGINT and the IPC path.
		const modes = process.platform === 'win32' ? ['ipc'] : ['signal', 'ipc'];
		for (const mode of modes) {
			const fx = fixture();
			const pidFile = join(fx.root, '..', `${basename(fx.root)}-${mode}.pid`);
			temporary.push(pidFile);
			// `&& echo done` prevents POSIX sh from exec-replacing itself, so on both POSIX and Windows
			// the sleeping node process is a true grandchild of the shell step.
			const sleeper = `node -e "require('node:fs').writeFileSync(process.env.AFD_TEST_PID_FILE, String(process.pid) + String.fromCharCode(10)); setTimeout(() => {}, 60000)" && echo done`;
			reviewed(fx, [
				{
					amend: ['--decision', 'check-added', '--command', sleeper],
				},
			]);
			const calls = join(fx.root, '..', `${basename(fx.root)}-${mode}-calls.jsonl`);
			temporary.push(calls, `${fx.root}-${mode}-state`, `${fx.root}-${mode}-proofs`);
			const harness = join(fx.root, '..', `${basename(fx.root)}-${mode}-harness.mjs`);
			temporary.push(harness);
			writeFileSync(
				harness,
				`import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { prove } from ${JSON.stringify(pathToFileURL(join(repository, 'scripts/findings-prove.mjs')).href)};
const root = ${JSON.stringify(fx.root)};
process.on('message', (msg) => {
	if (msg === 'sigint') {
		if (process.connected) process.disconnect();
		process.emit('SIGINT', 'SIGINT');
	}
});
const botcore = async (args) => {
	appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
	if (args[1] !== '--repo' && args[0] === 'disk-remove-proof')
		execFileSync('git', ['worktree', 'remove', '--force', '--force', args[1]], { cwd: root });
	return { code: 0, stdout: JSON.stringify({ success: true, data: { removed: [] } }) };
};
const result = await prove([], { root, botcore, stateDir: root + '-${mode}-state', proofRoot: root + '-${mode}-proofs', err: (line) => console.error(line) });
if (process.connected) process.disconnect();
console.log(result.out);
process.exitCode = result.code;
`
			);
			const child = spawn(process.execPath, [harness], {
				env: { ...environment, AFD_TEST_PID_FILE: pidFile },
				stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
			});
			let stderr = '';
			child.stderr.on('data', (chunk) => {
				stderr += chunk;
			});
			let closed = false;
			const ended = new Promise((done) =>
				child.on('close', (code) => {
					closed = true;
					done(code);
				})
			);
			let grandchildPid = null;
			try {
				const deadline = Date.now() + 15_000;
				while (Date.now() < deadline && !closed) {
					if (existsSync(pidFile)) {
						const text = readFileSync(pidFile, 'utf8');
						if (/^\d+\n$/.test(text)) {
							grandchildPid = Number(text.trim());
							break;
						}
					}
					await new Promise((r) => setTimeout(r, 25));
				}
				assert.ok(
					grandchildPid,
					`the proof step did not start its grandchild (${mode}):\n${stderr}`
				);
				assert.ok(
					isAlive(grandchildPid),
					`grandchild ${grandchildPid} should be running (${mode})`
				);
				if (mode === 'ipc') child.send('sigint');
				else child.kill('SIGINT');
				assert.equal(await ended, 130, `mode ${mode}:\n${stderr}`);
				// The grandchild must be gone once the handler finishes, so nothing locks the worktree.
				const reapDeadline = Date.now() + 2_000;
				while (Date.now() < reapDeadline && isAlive(grandchildPid))
					await new Promise((r) => setTimeout(r, 25));
				assert.equal(
					isAlive(grandchildPid),
					false,
					`grandchild ${grandchildPid} survived ${mode} stop`
				);
				const made = readFileSync(calls, 'utf8')
					.trim()
					.split('\n')
					.map((line) => JSON.parse(line));
				assert.ok(made.some((args) => args[0] === 'disk-remove-proof' && args[1] !== '--repo'));
				assert.equal(fx.git(['worktree', 'list', '--porcelain']).match(/^worktree /gm).length, 1);
			} finally {
				if (!closed) {
					if (child.connected) child.disconnect();
					try {
						child.kill('SIGKILL');
					} catch {}
				}
				if (grandchildPid && isAlive(grandchildPid)) {
					try {
						process.kill(grandchildPid, 'SIGKILL');
					} catch {}
				}
			}
		}
	});

	it('reads the names Botcore core’s failing-test reader gives', {
		skip: needs({ uv: hasUv }),
	}, () => {
		assertTools({ uv: hasUv });
		const read = (log, code = 1) => {
			const out = execFileSync(
				'uv',
				[
					'run',
					'--frozen',
					'--quiet',
					'--project',
					join(repository, 'endpoints/botcore'),
					'botcore',
					'failing-tests-read',
					'--exit-code',
					String(code),
					'--json',
				],
				{
					encoding: 'utf8',
					input: log,
					env: {
						...environment,
						UV_PROJECT_ENVIRONMENT: join(tmpdir(), `afd-prove-reader-env-${process.pid}`),
					},
				}
			);
			return JSON.parse(out).data;
		};
		temporary.push(join(tmpdir(), `afd-prove-reader-env-${process.pid}`));
		const fx = fixture();
		writeFileSync(join(fx.root, 'scripts/a.test.mjs'), test('adds', 'assert.equal(add(1, 2), 3);'));
		writeFileSync(
			join(fx.root, 'scripts/b.test.mjs'),
			"import { nope } from './add.mjs';\nnope();\n"
		);
		const ran = spawnSync(
			process.execPath,
			['--test', '--test-reporter=spec', 'scripts/a.test.mjs', 'scripts/b.test.mjs'],
			{ cwd: fx.root, encoding: 'utf8', env: environment }
		);
		const node = read(`${ran.stdout}${ran.stderr}`);
		const job = (path) => ({ rels: [path], tests: [path] });
		assert.equal(classifyFailure(job('scripts/a.test.mjs'), node).result, 'failed-as-expected');
		assert.equal(classifyFailure(job('scripts/b.test.mjs'), node).result, 'failed-otherwise');
		const cargo = read(
			'     Running unittests src/lib.rs (target/debug/deps/afd-0123abcd)\ntest builtin_names::tests::x ... FAILED\n',
			101
		);
		assert.equal(
			classifyFailure({ cases: ['builtin_names::tests::x'] }, cargo).result,
			'failed-as-expected'
		);
		const vitest = read('packages/core test:  FAIL  src/a.test.ts > adds\n');
		assert.equal(classifyFailure(job('src/a.test.ts'), vitest).result, 'failed-as-expected');
		// A vitest project's file that would not run, and a pytest setup error, are not cases.
		const project = read(' FAIL  |unit| src/a.test.ts [ src/a.test.ts ]\n');
		assert.equal(classifyFailure(job('src/a.test.ts'), project).result, 'failed-otherwise');
		const log =
			"FAILED tests/test_a.py::test_x - assert 1\nERROR tests/test_b.py::test_y[a b] - fixture 'db' not found\n";
		const pytest = read(log);
		const errors = pytestErrors(log);
		assert.equal(
			classifyFailure(job('tests/test_b.py'), pytest, { errors }).result,
			'failed-otherwise'
		);
		assert.equal(
			classifyFailure(job('tests/test_a.py'), pytest, { errors }).result,
			'failed-as-expected'
		);
	});

	it("proves through the checkout's own Botcore, its reader and its worktree removal", {
		skip: needs({ uv: hasUv }),
	}, async () => {
		assertTools({ uv: hasUv });
		const fx = fixture();
		reviewed(fx, [
			{
				files: { 'scripts/add.test.mjs': test('adds two', 'assert.equal(add(1, 2), 3);') },
				amend: ['--decision', 'check-added', '--tests', 'scripts/add.test.mjs'],
			},
		]);
		const before = treeHash(fx.root);
		const state = `${fx.root}-real-state`;
		const environment = join(tmpdir(), `afd-prove-reader-env-${process.pid}`);
		temporary.push(state, `${fx.root}-real-proofs`, environment);
		// The fixture has no Botcore of its own, so this repository's stands in for its checkout's,
		// with disk settings and state of the test's own rather than this machine's.
		const disk = `${fx.root}-real-disk`;
		temporary.push(disk);
		mkdirSync(disk);
		writeFileSync(join(disk, 'disk.toml'), `repos = [${JSON.stringify(fx.root)}]\ncaches = []\n`);
		const result = await prove([], {
			root: fx.root,
			botcore: botcoreFrom(repository, environment, {
				BOTCORE_DISK_SETTINGS: join(disk, 'disk.toml'),
				BOTCORE_DISK_STATE: join(disk, 'state'),
				BOTCORE_DISK_T3_SETTINGS: '',
			}),
			stateDir: state,
			proofRoot: `${fx.root}-real-proofs`,
			err: () => {},
		});
		assert.equal(result.code, 0, result.out);
		const [line] = readProofs(proofRecordPath(state, 'fixture/repo'));
		assert.deepEqual(line.items[0].cases, ['scripts/add.test.mjs:5:1: adds two']);
		assert.equal(line.items[0].result, 'failed-as-expected');
		assert.equal(before, treeHash(fx.root));
		assert.equal(fx.git(['worktree', 'list', '--porcelain']).match(/^worktree /gm).length, 1);
	});

	it('proves a case added to a Rust test module, apart from the fix', {
		skip: needs({ uv: hasUv, cargo: hasCargo }),
	}, async () => {
		assertTools({ uv: hasUv, cargo: hasCargo });
		const fx = fixture();
		// A crate, and the suite pnpm verify would plan for it, as this repository's own tables say.
		mkdirSync(join(fx.root, 'crate/src'), { recursive: true });
		mkdirSync(join(fx.root, '.github/workflows'), { recursive: true });
		mkdirSync(join(fx.root, 'scripts/affected'), { recursive: true });
		writeFileSync(
			join(fx.root, 'crate/Cargo.toml'),
			'[package]\nname = "proof-fixture"\nversion = "0.1.0"\nedition = "2021"\n\n[workspace]\n'
		);
		// Prove with real rustc even if Cargo config would start a persistent wrapper.
		mkdirSync(join(fx.root, 'crate/.cargo'));
		writeFileSync(
			join(fx.root, 'crate/.cargo/config.toml'),
			'[build]\nrustc-wrapper = "./missing-cache"\nrustc-workspace-wrapper = "./missing-workspace-cache"\n'
		);
		writeFileSync(join(fx.root, 'crate/src/lib.rs'), REVIEWED);
		writeFileSync(join(fx.root, 'pnpm-workspace.yaml'), 'packages:\n  - "none/*"\n');
		writeFileSync(
			join(fx.root, '.github/workflows/rust.yml'),
			"name: rust\non:\n  pull_request:\n    paths:\n      - 'crate/**'\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: cargo test --no-fail-fast\n        working-directory: crate\n"
		);
		writeFileSync(
			join(fx.root, 'scripts/affected/suites.generated.mjs'),
			"export const SUITES = [{ workflow: 'rust.yml', tools: ['cargo'], steps: [{ cwd: 'crate', run: 'cargo test --no-fail-fast' }] }];\n"
		);
		fx.git(['add', '.']);
		fx.git(['commit', '--quiet', '-m', 'a crate']);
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
				'valid',
			],
			'BLOCKER crate/src/lib.rs:4 — add subtracts. Evidence: read. Fix: plus. Class: logic'
		);
		assert.equal(added.code, 0, added.out);
		// The fix first, then the case, in the same file.
		writeFileSync(join(fx.root, 'crate/src/lib.rs'), FIXED);
		fx.cli(['amend', '--finding', '1', '--decision', 'check-added', '--tests', 'crate/src/lib.rs']);
		const before = treeHash(fx.root);
		const calls = [];
		const real = botcoreFrom(repository, join(tmpdir(), `afd-prove-reader-env-${process.pid}`));
		const fake = fakeBotcore(fx.root, calls);
		const state = `${fx.root}-rust-state`;
		temporary.push(
			state,
			`${fx.root}-rust-proofs`,
			join(tmpdir(), `afd-prove-reader-env-${process.pid}`)
		);
		const result = await prove([], {
			root: fx.root,
			botcore: (args, options) =>
				args[0] === 'failing-tests-read' ? real(args, options) : fake(args, options),
			stateDir: state,
			proofRoot: `${fx.root}-rust-proofs`,
			err: () => {},
		});
		assert.equal(result.code, 0, result.out);
		const [line] = readProofs(proofRecordPath(state, 'fixture/repo'));
		assert.equal(line.tree, tree);
		assert.equal(line.check, 'rust.yml (crate)');
		assert.deepEqual(line.steps, ['cargo test --no-fail-fast -- tests::']);
		assert.deepEqual(line.items[0].cases, ['proof_fixture src/lib.rs: tests::adds_two']);
		assert.equal(before, treeHash(fx.root));
		assert.equal(fx.git(['worktree', 'list', '--porcelain']).match(/^worktree /gm).length, 1);
	});

	/**
	 * Proves a check added to crate a's `tests/it/check.rs`, in a workspace whose crate b shares
	 * `tests/it/main.rs` and fails a same-named case; `declared` says whether the reviewed
	 * `main.rs` already declares `mod check;`.
	 */
	const proveInWorkspace = async ({ declared }) => {
		const fx = fixture();
		const files = {
			'ws/Cargo.toml': '[workspace]\nmembers = ["a", "b"]\nresolver = "2"\n',
			'ws/a/Cargo.toml': '[package]\nname = "proof-a"\nversion = "0.1.0"\nedition = "2021"\n',
			'ws/a/src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 {\n\ta - b\n}\n',
			'ws/a/tests/it/main.rs': declared ? 'mod budget;\nmod check;\n' : 'mod budget;\n',
			'ws/a/tests/it/budget.rs': '#[test]\nfn caps() {}\n',
			...(declared ? { 'ws/a/tests/it/check.rs': '#[test]\nfn kept() {}\n' } : {}),
			'ws/b/Cargo.toml': '[package]\nname = "proof-b"\nversion = "0.1.0"\nedition = "2021"\n',
			'ws/b/src/lib.rs': '',
			'ws/b/tests/it/main.rs': 'mod check;\n',
			'ws/b/tests/it/check.rs': '#[test]\nfn adds_two() {\n\tpanic!("not this crate");\n}\n',
			'pnpm-workspace.yaml': 'packages:\n  - "none/*"\n',
			'.github/workflows/rust.yml':
				"name: rust\non:\n  pull_request:\n    paths:\n      - 'ws/**'\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: cargo test --no-fail-fast --workspace\n        working-directory: ws\n",
			'scripts/affected/suites.generated.mjs':
				"export const SUITES = [{ workflow: 'rust.yml', tools: ['cargo'], steps: [{ cwd: 'ws', run: 'cargo test --no-fail-fast --workspace' }] }];\n",
		};
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(fx.root, path)), { recursive: true });
			writeFileSync(join(fx.root, path), text);
		}
		fx.git(['add', '.']);
		fx.git(['commit', '--quiet', '-m', 'a workspace']);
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
			'BLOCKER ws/a/src/lib.rs:2 — add subtracts. Evidence: read. Fix: plus. Class: logic'
		);
		assert.equal(added.code, 0, added.out);
		writeFileSync(
			join(fx.root, 'ws/a/src/lib.rs'),
			'pub fn add(a: i32, b: i32) -> i32 {\n\ta + b\n}\n'
		);
		writeFileSync(join(fx.root, 'ws/a/tests/it/main.rs'), 'mod budget;\nmod check;\n');
		writeFileSync(
			join(fx.root, 'ws/a/tests/it/check.rs'),
			'#[test]\nfn kept() {}\n\n#[test]\nfn adds_two() {\n\tassert_eq!(proof_a::add(1, 2), 3);\n}\n'
		);
		fx.cli([
			'amend',
			'--finding',
			'1',
			'--decision',
			'check-added',
			'--tests',
			'ws/a/tests/it/check.rs',
		]);
		const env = join(tmpdir(), `afd-prove-reader-env-${process.pid}`);
		const real = botcoreFrom(repository, env);
		const fake = fakeBotcore(fx.root, []);
		const state = `${fx.root}-it-state`;
		temporary.push(state, `${fx.root}-it-proofs`, env);
		const result = await prove([], {
			root: fx.root,
			botcore: (args, options) =>
				args[0] === 'failing-tests-read' ? real(args, options) : fake(args, options),
			stateDir: state,
			proofRoot: `${fx.root}-it-proofs`,
			err: () => {},
		});
		const [line] = readProofs(proofRecordPath(state, 'fixture/repo'));
		return { result, line };
	};

	it('proves a case added to a module of tests/it/main.rs in one crate of a workspace (#3910)', {
		skip: needs({ uv: hasUv, cargo: hasCargo }),
	}, async () => {
		assertTools({ uv: hasUv, cargo: hasCargo });
		const { result, line } = await proveInWorkspace({ declared: true });
		assert.equal(result.code, 0, result.out);
		// Only crate a's target runs, so crate b's failing check::adds_two is never read as this one.
		assert.deepEqual(line.steps, ['cargo test --no-fail-fast -p proof-a --test it -- check::']);
		assert.equal(line.items[0].result, 'failed-as-expected', JSON.stringify(line.items[0]));
		assert.deepEqual(line.items[0].cases, ['it tests/it/main.rs: check::adds_two']);
	});

	it('does not pass a module file the reviewed main.rs never declares (#3910)', {
		skip: needs({ uv: hasUv, cargo: hasCargo }),
	}, async () => {
		assertTools({ uv: hasUv, cargo: hasCargo });
		// Its target runs, but none of its cases: cargo never compiled the file.
		const { line } = await proveInWorkspace({ declared: false });
		assert.equal(line.items[0].result, 'failed-otherwise', JSON.stringify(line.items[0]));
	});

	it('runs from the command line', () => {
		const ran = spawnSync(
			process.execPath,
			[join(repository, 'scripts/findings.mjs'), 'prove', '--bogus', 'x'],
			{ encoding: 'utf8', env: environment }
		);
		assert.equal(ran.status, 2, ran.stderr);
		assert.match(ran.stderr, /prove takes no --bogus/);
	});
});

describe('clockWatch', () => {
	const clocks = (wall) => {
		const c = { wall, mono: 0 };
		c.now = () => c.wall;
		c.elapsed = () => c.mono;
		c.pass = (mono, wall = mono) => {
			c.mono += mono;
			c.wall += wall;
		};
		return c;
	};

	it('holds nothing against a clock that runs with the monotonic one', () => {
		const c = clocks(1_000_000);
		const watch = clockWatch(c);
		c.pass(60_000);
		assert.equal(watch.behind(), 0);
	});

	it('keeps a step back a sample saw, however long ago it was', () => {
		const c = clocks(1_000_000);
		const watch = clockWatch(c);
		c.pass(2_000, 1_800);
		// A step exits.
		watch.sample();
		c.pass(120_000);
		// Less the 12 ms a slew could have done in the 2 s.
		assert.equal(watch.behind(), 188);
	});

	it('sees a step back that a step forward before it hides from the start', () => {
		const c = clocks(0);
		const watch = clockWatch(c);
		c.pass(1_000, 13_000);
		watch.sample();
		c.pass(1_000, -7_000);
		assert.equal(watch.behind(), 8_000 - 6);
	});

	it('allows a small offset slewed back at 0.5 ms a second', () => {
		const c = clocks(0);
		const watch = clockWatch(c);
		for (let n = 0; n < 100; n++) {
			c.pass(10_000, 10_000 - 5);
			watch.sample();
		}
		assert.equal(watch.behind(), 0);
	});

	it('allows a 2 s offset slewed back at 5 ms a second, sampled each second', () => {
		const c = clocks(0);
		const watch = clockWatch(c);
		for (let n = 0; n < 400; n++) {
			c.pass(1_000, 995);
			watch.sample();
		}
		assert.equal(watch.behind(), 0);
	});

	it('allows a 10 s slew at 5 ms a second on clocks 50 ppm apart', () => {
		const c = clocks(0);
		const watch = clockWatch(c);
		for (let n = 0; n < 2_000; n++) {
			c.pass(1_000, 995 - 0.05);
			watch.sample();
		}
		assert.equal(watch.behind(), 0);
	});

	it('does not hold a step forward against the clock', () => {
		const c = clocks(0);
		const watch = clockWatch(c);
		c.pass(1_000, 3_600_000);
		assert.equal(watch.behind(), 0);
	});

	it('skips a reading whose every try is paused, rather than call it a step back', () => {
		const c = clocks(0);
		let pausing = false;
		let reads = 0;
		const watch = clockWatch({
			now: () => c.wall,
			elapsed: () => {
				// While pausing, 200 ms pass (on both clocks) before each closing monotonic read.
				reads += 1;
				if (pausing && reads % 2 === 0) c.pass(200);
				return c.mono;
			},
		});
		c.pass(1_000);
		pausing = true;
		watch.sample();
		pausing = false;
		assert.equal(watch.behind(), 0);
	});

	it('reads again when the first try is paused, and keeps the step forward it then reads', () => {
		const c = clocks(0);
		let widen = false;
		let reads = 0;
		const watch = clockWatch({
			now: () => c.wall,
			elapsed: () => {
				reads += 1;
				// The first try's closing monotonic read comes 10 ms late (on both clocks).
				if (widen && reads === 2) c.pass(10);
				return c.mono;
			},
		});
		c.pass(1_000);
		// A step forward that only this paused sample can see, then the step back after it.
		c.wall += 5_000;
		widen = true;
		reads = 0;
		watch.sample();
		widen = false;
		c.wall -= 5_000;
		c.pass(1_000);
		assert.equal(watch.behind(), 5_000 - 6);
	});

	it('sees a slow clock stepped back by 2 s after a long proof', () => {
		const c = clocks(0);
		const watch = clockWatch(c);
		// 10 ppm slow for ten minutes, sampled every two.
		for (let n = 0; n < 5; n++) {
			c.pass(120_000, 120_000 - 1.2);
			watch.sample();
		}
		c.pass(1_000, 1_000 - 2_000);
		assert.equal(watch.behind(), 2_000 - 6);
	});

	it('does not trust a 1 s drop across a 200 s gap, slew or not', () => {
		const c = clocks(0);
		const watch = clockWatch(c);
		c.pass(200_000, 200_000 - 1_000);
		assert.equal(watch.behind(), 1_000);
	});

	it('adds up drops that are each within the allowance', () => {
		const c = clocks(0);
		const watch = clockWatch(c);
		for (let n = 0; n < 10; n++) {
			c.pass(10, 10 - 40);
			watch.sample();
		}
		assert.ok(watch.behind() > 390, String(watch.behind()));
	});
});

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
			{},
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
