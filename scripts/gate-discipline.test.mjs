/** The gate-discipline scripts, canonical in scripts/ and mirrored into Botcore's seeded skill. */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after, describe } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { check as checkTestConfigs, findings, relativeImports } from './check-test-configs.mjs';
import { checkTestDiscovery, globToRegExp, parseVitestConfig } from './check-test-discovery.mjs';
import {
	checkTestQuarantine,
	destructuredBindingsReads,
	fileNamesReads,
	findSuppressions,
	maskSource,
} from './check-test-quarantine.mjs';
import {
	findVitestConfigForFile,
	importsNodeTest,
	interpretNodeTestEvents,
	interpretVitestJson,
	proveAddedJsFiles,
} from './prove-added-js.mjs';
import {
	addedTestCases,
	classifyAddedCasesForFile,
	compareTestFile,
	extractTestCases,
	formatAddedTestsSection,
	formatReport,
	LANGUAGES,
	matchAddedCaseToFailures,
	proveAddedTests,
	reportTestChanges,
	weighAddedTests,
} from './report-test-changes.mjs';

const scripts = dirname(fileURLToPath(import.meta.url));
const GATE_SCRIPTS = [
	'check-coverage-ratchets.mjs',
	'check-portability.mjs',
	'check-test-configs.mjs',
	'check-test-discovery.mjs',
	'check-test-quarantine.mjs',
	'discovery-parsers.mjs',
	'discovery-js.mjs',
	'discovery-native.mjs',
	'shell-commands.mjs',
	'report-coverage-measures.mjs',
	'report-test-changes.mjs',
	'report-test-changes-proof.mjs',
	'prove-added-js.mjs',
];
const roots = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/**
 * A git repository holding `files` in its index (none committed), and `untracked` files written
 * after `git add`, which git lists as untracked.
 */
function fixture(files, untracked = {}) {
	const root = mkdtempSync(join(tmpdir(), 'gate-discipline-'));
	roots.push(root);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
	);
	execFileSync('git', ['init', '-q'], { cwd: root, env });
	const write = (entries) => {
		for (const [path, text] of Object.entries(entries)) {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), text);
		}
	};
	write(files);
	execFileSync('git', ['add', '-A'], { cwd: root, env });
	write(untracked);
	return root;
}

function run(script, root, ...args) {
	return spawnSync(process.execPath, [join(scripts, script), '--root', root, ...args], {
		encoding: 'utf8',
	});
}

function spawnNode(args) {
	return new Promise((done, reject) => {
		const child = spawn(process.execPath, args, {
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let stdout = '';
		let stderr = '';
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (chunk) => {
			stdout += chunk;
		});
		child.stderr.on('data', (chunk) => {
			stderr += chunk;
		});
		child.on('error', reject);
		child.on('close', (status, signal) => done({ status, signal, stdout, stderr }));
	});
}

function runAsync(script, root, ...args) {
	return spawnNode([join(scripts, script), '--root', root, ...args]);
}

// check-test-configs.mjs

const config = (body) => `export default defineConfig({\n\ttest: {\n${body}\n\t},\n});\n`;

test('test configs: passes when no config allows an empty run', () => {
	const result = run(
		'check-test-configs.mjs',
		fixture({
			'packages/a/vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
			'packages/a/package.json': '{"scripts":{"test":"vitest run"}}',
		})
	);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /passed \(2 configs and launchers\)/);
});

test('test configs: fails on the option in a config, naming the file and line', () => {
	const result = run(
		'check-test-configs.mjs',
		fixture({ 'endpoints/x/packages/web/vitest.config.ts': config('\t\tpassWithNoTests: true,') })
	);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /endpoints\/x\/packages\/web\/vitest\.config\.ts:3: passWithNoTests/);
});

test('test configs: fails on the CLI flag in a test script and a workflow', () => {
	const result = checkTestConfigs(
		fixture({
			'packages/a/package.json': '{"scripts":{"test":"vitest run --passWithNoTests"}}',
			'.github/workflows/web.yml': 'steps:\n  - run: pnpm exec vitest run --passWithNoTests\n',
		})
	);
	assert.notEqual(result.problems.length, 0);
	assert.match(result.problems.join('\n'), /package\.json:1: --passWithNoTests/);
	assert.match(result.problems.join('\n'), /\.github\/workflows\/web\.yml:2: --passWithNoTests/);
});

test('test configs: reads the flag in a path the caller adds, and only there', () => {
	const root = fixture({
		'vitest.config.ts': config(''),
		'tools/run-suites.mjs': "spawn('vitest', ['run', '--passWithNoTests']);\n",
	});
	assert.deepEqual(checkTestConfigs(root).problems, []);
	const result = run('check-test-configs.mjs', root, 'tools/');
	assert.equal(result.status, 1);
	assert.match(result.stderr, /tools\/run-suites\.mjs:1: --passWithNoTests/);
	// Normalised as git prints paths, and a path that lists nothing fails rather than scanning less.
	assert.notEqual(checkTestConfigs(root, ['./tools']).problems.length, 0);
	const typo = checkTestConfigs(root, ['tool/']);
	assert.notEqual(typo.problems.length, 0);
	assert.match(typo.problems.join('\n'), /tool: git lists no file there/);
});

test('all check scripts run their check when started through a symlinked folder', async () => {
	const root = fixture({
		'scripts/policy/test-quarantine.json': register([]),
		'scripts/policy/test-discovery.json': JSON.stringify({ unrun: [] }),
		'scripts/policy/coverage-ratchets.json': JSON.stringify({
			units: [
				{
					path: 'src',
					include: ['*.ts'],
					groups: [{ name: 'g', paths: ['none/**'], floors: { lines: 1 } }],
				},
			],
		}),
		'src/a.test.ts': "it.only('a', () => {});\n",
		'vitest.config.ts': config("\t\tpassWithNoTests: true,\n\t\tinclude: ['other/**/*.test.ts'],"),
		'src/home.ts': `export const home = '${['C:', 'Users', 'dev'].join(String.fromCharCode(92))}';\n`,
	});
	const copy = join(root, 'skill-scripts');
	mkdirSync(copy, { recursive: true });
	for (const file of GATE_SCRIPTS) cpSync(join(scripts, file), join(copy, file));
	const link = join(root, 'linked-scripts');
	symlinkSync(copy, link, 'junction');
	const checkScripts = [
		'check-coverage-ratchets.mjs',
		'check-portability.mjs',
		'check-test-quarantine.mjs',
		'check-test-configs.mjs',
		'check-test-discovery.mjs',
	];
	const results = await Promise.all(
		checkScripts.map(async (script) => ({
			script,
			...(await spawnNode([join(link, script), '--root', root])),
		}))
	);
	for (const { script, status, stdout, stderr } of results) {
		assert.equal(status, 1, `${script} passed through the link: ${stdout}`);
		// A missing sibling module also exits 1, without running the check at all.
		assert.doesNotMatch(stderr, /ERR_MODULE_NOT_FOUND/, script);
	}
});

test('test configs: ignores files git ignores', () => {
	const result = checkTestConfigs(
		fixture({
			'vitest.config.ts': config(''),
			'.gitignore': 'node_modules/\n',
			'node_modules/dep/vitest.config.ts': config('\t\tpassWithNoTests: true,'),
		})
	);
	assert.deepEqual(result.problems, []);
});

test('test configs: reads the option in every config form, and allows only a literal false', () => {
	for (const file of [
		'vitest.config.mts',
		'vite.config.js',
		'vitest.browser.config.ts',
		'vitest.workspace.ts',
		'vitest.config.e2e.ts',
	]) {
		assert.equal(findings(file, 'passWithNoTests: true').length, 1, file);
	}
	assert.equal(findings('vitest.config.ts', "'passWithNoTests': true,").length, 1);
	assert.equal(findings('vitest.config.ts', '"passWithNoTests":true').length, 1);
	assert.equal(findings('vitest.config.ts', 'test: { passWithNoTests, include },').length, 1);
	assert.equal(findings('vitest.config.ts', 'test: { include, passWithNoTests }').length, 1);
	assert.equal(findings('vitest.config.ts', 'passWithNoTests: !0').length, 1);
	assert.equal(findings('vitest.config.ts', 'passWithNoTests: allowEmpty,').length, 1);
	assert.equal(findings('vitest.config.ts', 'passWithNoTests: false,').length, 0);
	assert.equal(findings('vitest.config.ts', 'vitest run --pass-with-no-tests').length, 1);
	assert.equal(findings('src/notes.ts', 'passWithNoTests: true').length, 0);
	// lushly-dev/afd#2942: an expression that starts with `false`, and a computed key.
	assert.equal(findings('vitest.config.ts', 'passWithNoTests: false === Boolean(ci),').length, 1);
	assert.equal(findings('vitest.config.ts', 'passWithNoTests: false || allowEmpty,').length, 1);
	assert.equal(findings('vitest.config.ts', "['passWithNoTests']: true,").length, 1);
	assert.equal(findings('vitest.config.ts', '[`passWithNoTests`]: true,').length, 1);
	assert.equal(findings('vitest.config.ts', "['passWithNoTests']: false,").length, 0);
	assert.equal(findings('vitest.config.ts', 'test: { passWithNoTests: false }').length, 0);
	assert.equal(findings('vitest.config.ts', 'passWithNoTests: false // never').length, 0);
	assert.equal(findings('vitest.config.ts', 'passWithNoTests: false').length, 0);
	assert.equal(findings('vitest.config.ts', 'passWithNoTests: false /* c */,').length, 0);
	assert.equal(findings('vitest.config.ts', 'passWithNoTests: false /* c */ || true,').length, 1);
	assert.equal(findings('vitest.config.ts', 'config.test.passWithNoTests = true;').length, 1);
	assert.equal(findings('vitest.config.ts', 'config.test.passWithNoTests = false;').length, 0);
	assert.equal(findings('vitest.config.ts', 'if (o.passWithNoTests === true) {}').length, 0);
	assert.equal(findings('vitest.config.ts', 'o.passWithNoTests ||= true;').length, 1);
	assert.equal(findings('vitest.config.ts', 'o.passWithNoTests ??= true;').length, 1);
	assert.equal(findings('vitest.config.ts', 'opts.map(passWithNoTests => 1);').length, 0);
	// A root Vitest module that is not a config by name, such as a shared factory.
	assert.equal(findings('vitest.package-config.ts', 'passWithNoTests: true').length, 1);
	assert.equal(findings('packages/a/vitest.shared.ts', 'passWithNoTests: true').length, 0);
});

// lushly-dev/afd#2942: a shared factory every package config calls sets the option for all.
const factory = (value) =>
	`export function createPackageVitestConfig() {\n\treturn defineConfig({\n\t\ttest: { passWithNoTests: ${value} },\n\t});\n}\n`;
const packageConfig = (specifier) =>
	`import { createPackageVitestConfig } from '${specifier}';\nexport default createPackageVitestConfig();\n`;

test('test configs: reads the option in a shared module a config imports, naming its line', () => {
	const sharedRoot = fixture({
		'vitest.package-config.ts': factory('true'),
		'packages/a/vitest.config.ts': packageConfig('../../vitest.package-config'),
	});
	const result = checkTestConfigs(sharedRoot);
	assert.notEqual(result.problems.length, 0);
	assert.match(result.problems.join('\n'), /vitest\.package-config\.ts:3: passWithNoTests/);
	writeFileSync(join(sharedRoot, 'vitest.package-config.ts'), factory('false'));
	assert.deepEqual(checkTestConfigs(sharedRoot).problems, []);

	// Not a root Vitest module by name: found only by following the configs' imports, through
	// a `.js` specifier for a TypeScript file, an index module and a helper the factory imports.
	const nestedRoot = fixture({
		'tools/test/shared.ts': `import { base } from './base/index.js';\nexport { base };\n`,
		'tools/test/base/index.ts': "export * from '../options';\n",
		'tools/test/options.ts': `export const options = { passWithNoTests: true };\n`,
		'packages/a/vitest.config.ts': packageConfig('../../tools/test/shared.js'),
		'src/unrelated.ts': 'export const options = { passWithNoTests: true };\n',
	});
	const deep = checkTestConfigs(nestedRoot);
	assert.notEqual(deep.problems.length, 0);
	assert.match(deep.problems.join('\n'), /tools\/test\/options\.ts:1: passWithNoTests/);
	assert.doesNotMatch(deep.problems.join('\n'), /src\/unrelated\.ts/);
	// An added path that a config imports is still followed, not only read.
	const viaAdded = checkTestConfigs(nestedRoot, ['tools/test/shared.ts']);
	assert.notEqual(viaAdded.problems.length, 0);
	assert.match(viaAdded.problems.join('\n'), /tools\/test\/options\.ts:1: passWithNoTests/);
	writeFileSync(
		join(nestedRoot, 'tools/test/options.ts'),
		'export const options = { passWithNoTests: false };\n'
	);
	assert.deepEqual(checkTestConfigs(nestedRoot).problems, []);
});

test('test configs: resolves a directory import, survives a cycle and stays inside the root', () => {
	const listed = new Set(['tools/base/index.ts', 'tools/x.mts', 'tools/x.ts', 'a.ts']);
	assert.deepEqual(relativeImports('tools/s.ts', "import './base/';", listed), [
		'tools/base/index.ts',
	]);
	assert.deepEqual(relativeImports('tools/s.ts', "import './base';", listed), [
		'tools/base/index.ts',
	]);
	assert.deepEqual(relativeImports('tools/s.ts', "import './x.mjs';", listed), ['tools/x.mts']);
	assert.deepEqual(relativeImports('vitest.config.ts', "import './';", new Set(['index.ts'])), [
		'index.ts',
	]);
	assert.deepEqual(relativeImports('vitest.config.ts', "import '../a';", listed), []);
	assert.deepEqual(relativeImports('vitest.config.ts', "import '../foo/..';", listed), []);
	const cycle = fixture({
		'vitest.config.ts': "import './tools/a';\nexport default {};\n",
		'tools/a.ts': "import './b';\n",
		'tools/b.ts': "import './a';\nexport const o = { passWithNoTests: true };\n",
	});
	const result = checkTestConfigs(cycle);
	assert.notEqual(result.problems.length, 0);
	assert.match(result.problems.join('\n'), /tools\/b\.ts:2: passWithNoTests/);
});

test('test configs: reads the option, as well as the flag, in a path the caller adds', () => {
	const root = fixture({
		'vitest.config.ts': config(''),
		'config/test-options.ts': factory('true'),
	});
	assert.deepEqual(checkTestConfigs(root).problems, []);
	const result = checkTestConfigs(root, ['config/']);
	assert.notEqual(result.problems.length, 0);
	assert.match(result.problems.join('\n'), /config\/test-options\.ts:3: passWithNoTests/);
});

// check-test-quarantine.mjs

const register = (entries) => JSON.stringify({ quarantined: entries });
const ENTRY = {
	file: 'src/a.test.ts',
	owner: 'maintainer',
	reason: 'Waits on the upstream parser fix before it can pass',
	issue: '#1',
};
const kinds = (text) => findSuppressions(text).map(({ line, kind }) => `${line}:${kind}`);
// Playwright binds `test` by import, so its conditional form needs one; its lines start at 2.
const pw = (text) => `import { test } from '@playwright/test';\n${text}`;

test('quarantine: finds .only and unconditional skips, and allows conditional ones', () => {
	assert.deepEqual(kinds("it.only('a', () => {});"), ['1:only']);
	assert.deepEqual(kinds("describe.only.each([1])('a %s', () => {});"), ['1:only']);
	assert.deepEqual(kinds("test.describe.only('a', () => {});"), ['1:only']);
	assert.deepEqual(kinds("it.skip('a', () => {});"), ['1:skip']);
	assert.deepEqual(kinds('it.skip(`case ${n}`, async () => {});'), ['1:skip']);
	assert.deepEqual(kinds('it.skip(title, () => {});'), ['1:skip']);
	assert.deepEqual(kinds('it.skip(title, async function () {});'), ['1:skip']);
	assert.deepEqual(kinds("describe.skip.each([1])('a %s', () => {});"), ['1:skip']);
	assert.deepEqual(kinds("it.todo('later');"), ['1:todo']);
	// Playwright: `test.skip()` skips the running test whatever happens.
	assert.deepEqual(kinds('test("a", () => {\n\ttest.skip();\n});'), ['2:skip']);
	assert.deepEqual(kinds("it\n\t.skip('a', () => {});"), ['2:skip']);
	// Playwright's fixme skips as surely as skip does.
	assert.deepEqual(kinds("test.fixme('a', async () => {});"), ['1:fixme']);
	assert.deepEqual(kinds("test.describe.fixme('a', () => {});"), ['1:fixme']);
	assert.deepEqual(kinds('test("a", () => {\n\ttest.fixme();\n});'), ['2:fixme']);
	// A condition that always holds is no condition; type arguments still make a call.
	assert.deepEqual(kinds("test.skip(true, 'flaky');"), ['1:skip']);
	assert.deepEqual(kinds('test.skip(true);'), ['1:skip']);
	assert.deepEqual(kinds('test.skip(!0, "x");'), ['1:skip']);
	assert.deepEqual(kinds("test.skip<Fixtures>('a', async () => {});"), ['1:skip']);
	assert.deepEqual(kinds("test.skip((true), 'x');"), ['1:skip']);
	assert.deepEqual(kinds("it.skipIf(true)('a', () => {});"), ['1:skip']);
	assert.deepEqual(kinds("describe.runIf(false)('a', () => {});"), ['1:skip']);
	assert.deepEqual(kinds("it.runIf(true)('a', () => {});"), []);

	assert.deepEqual(kinds("it.skipIf(process.platform === 'win32')('a', () => {});"), []);
	assert.deepEqual(kinds("describe.runIf(url)('a', () => {});"), []);
	assert.deepEqual(kinds(pw('test.skip(!supported, "Not supported here");')), []);
	assert.deepEqual(kinds(pw('test.skip(\n\t!!process.env.CI,\n\t"Local only",\n);')), []);
	assert.deepEqual(kinds(pw('test.skip(({ browserName }) => browserName === "webkit");')), []);
	assert.deepEqual(kinds('const d = url ? describe : describe.skip;'), []);
	assert.deepEqual(kinds('suite.skipped = true; await test.step("a", fn);'), []);
	assert.deepEqual(kinds('foo.it.only(); myit.only();'), []);
});

// The chain cases below are adapted from Lushly's scripts/check-test-quarantine-chains.test.mjs
// (MIT, lushly-dev/lushly#3105), as lushly-dev/afd#1387's decisions allow (lushly-dev/afd#2927).
test('quarantine: reads a chain on past a condition, so a later .only or .skip still counts', () => {
	assert.deepEqual(kinds("it.runIf(key).only('focused', () => {});"), ['1:only']);
	assert.deepEqual(kinds("test.runIf(key).only.each([1])('focused conditional run', () => {});"), [
		'1:only',
	]);
	assert.deepEqual(
		kinds("it.skipIf(!key).concurrent.skip('unconditional skip after condition', () => {});"),
		['1:skip']
	);
	assert.deepEqual(kinds("describe.skipIf(f(a, [b]))\n\t.todo('later');"), ['2:todo']);
	assert.deepEqual(kinds("it.skipIf(a).runIf(b).only('x', () => {});"), ['1:only']);
	assert.deepEqual(kinds("it.runIf(key)?.only('a', () => {});"), ['1:only']);
	assert.deepEqual(kinds("test.skipIf(!key).each([1])('conditional skip', () => {});"), []);
	assert.deepEqual(kinds("test.runIf(key).each([1])('conditional run', () => {});"), []);
	assert.deepEqual(kinds("it.skipIf(!key).concurrent('conditional', () => {});"), []);
	// Not a chain: a parameterizer's call ends it, and `.only` after it is not Vitest's.
	assert.deepEqual(kinds("it.each([1]).only('unsupported terminal order', () => {});"), []);
});

test('quarantine: finds a skip whose title and body are both references (#3407)', () => {
	assert.deepEqual(kinds('it.skip(title, runCase);'), ['1:skip']);
	assert.deepEqual(kinds('describe.skip(name, suiteBody);'), ['1:skip']);
	assert.deepEqual(kinds('suite.skip(name, suiteBody);'), ['1:skip']);
	assert.deepEqual(kinds('bench.skip(name, runBench);'), ['1:skip']);
	assert.deepEqual(kinds('test.describe.skip(name, suiteBody);'), ['1:skip']);
	assert.deepEqual(kinds('test.describe.fixme(name, suiteBody);'), ['1:fixme']);
	assert.deepEqual(kinds('test.concurrent.skip(title, runCase);'), ['1:skip']);
	assert.deepEqual(kinds("it.skip('t', runCase);"), ['1:skip']);
	assert.deepEqual(kinds('test.skip(name, async () => {});'), ['1:skip']);
	// Bare `test.skip(name, ref)` counts when the file imports vitest or node:test (not Playwright).
	assert.deepEqual(kinds("import { test } from 'vitest';\ntest.skip(name, runCase);"), ['2:skip']);
	assert.deepEqual(kinds("import test from 'node:test';\ntest.skip(name, runCase);"), ['2:skip']);
	assert.deepEqual(kinds("const { test } = require('vitest');\ntest.skip(name, runCase);"), [
		'2:skip',
	]);
	// Playwright's conditional `test.skip(condition, description)` and `test.fixme(condition, description)`
	// stay allowed when not a Vitest/node:test-only file, including mixed Playwright + Vitest imports.
	assert.deepEqual(kinds(pw('test.skip(isCI, skipReason);')), []);
	assert.deepEqual(kinds(pw('test.fixme(isCI, skipReason);')), []);
	assert.deepEqual(kinds("import { test } from '@playwright/test';\ntest.skip(isCI, reason);"), []);
	assert.deepEqual(
		kinds(
			"import { expect } from 'vitest';\nimport { test } from '@playwright/test';\ntest.skip(isCI, reason);"
		),
		[]
	);
	assert.deepEqual(
		kinds(
			"import { expect } from 'vitest';\nimport { test } from 'playwright/test';\ntest.skip(isCI, reason);"
		),
		[]
	);
	// Type-only statement import adds no runtime binding.
	assert.deepEqual(
		kinds(pw("import type { Mock } from 'vitest';\ntest.skip(isCI, skipReason);")),
		[]
	);
	// Comments and strings mentioning vitest never turn Playwright conditional skips into errors.
	assert.deepEqual(
		kinds(pw("// import { test } from 'vitest';\ntest.skip(isCI, skipReason);")),
		[]
	);
	assert.deepEqual(kinds(pw('const s = "from \'vitest\'";\ntest.skip(isCI, skipReason);')), []);
	// Uncalled references still pass.
	assert.deepEqual(kinds('const s = cond ? it : it.skip;'), []);
});

test('quarantine: finds a suppression on a parenthesized root', () => {
	assert.deepEqual(kinds('(test).only(title, handler);'), ['1:only']);
	assert.deepEqual(kinds("( ( it ) ).only.each([1])('focused %s', () => {});"), ['1:only']);
	assert.deepEqual(kinds('(describe).skip(name, suiteBody);'), ['1:skip']);
	assert.deepEqual(kinds("x = ((test).only('a', () => {}));"), ['1:only']);
	assert.deepEqual(kinds("(test)\n\t.todo('later');"), ['2:todo']);
	// The parenthesized bare `test.skip(cond, reason)` is still Playwright's conditional form.
	assert.deepEqual(kinds(pw('(test).skip(isCI, skipReason);')), []);
	assert.deepEqual(kinds('function f() {\n\treturn(test).only(title, handler);\n}'), ['2:only']);
	assert.deepEqual(kinds("(\n\ttest\n)\n\t.only('a', fn);"), ['4:only']);
	assert.deepEqual(kinds('export default (test).only(title, handler);'), ['1:only']);
	assert.deepEqual(kinds('new (test).only(title, handler);'), ['1:only']);
	assert.deepEqual(kinds("( /* ) */ test /* ) */ ).only('a', fn);"), ['1:only']);
	// A parenthesis that closes a call is not around the root, whatever the callee.
	assert.deepEqual(kinds("wrap(test).only('a', () => {});"), []);
	assert.deepEqual(kinds("pick(a, test).only('a', () => {});"), []);
	assert.deepEqual(kinds('(x)(test).only(title, handler);'), []);
	assert.deepEqual(kinds('wrap /* c */ (test).only(title, handler);'), []);
	assert.deepEqual(kinds("fns[0](test).only('a', fn);"), []);
	assert.deepEqual(kinds("tag`x`(test).only('a', fn);"), []);
	assert.deepEqual(kinds('x.return(test).only(title, handler);'), []);
	// A rejected match never swallows a root after it.
	assert.deepEqual(kinds('wrap(a). test.only(title, handler);'), ['1:only']);
	// A long run of parentheses stays linear.
	const started = Date.now();
	kinds(`${'('.repeat(40000)}test).only(1)`);
	assert.ok(Date.now() - started < 1000);
});

test('quarantine: ignores inline type-only specifiers and export type * when checking test.skip', () => {
	assert.deepEqual(
		kinds(pw("import { type Mock } from 'vitest';\ntest.skip(isCI, skipReason);")),
		[]
	);
	assert.deepEqual(kinds(pw("export type * from 'vitest';\ntest.skip(isCI, skipReason);")), []);
	assert.deepEqual(
		kinds(
			"import { type Page } from '@playwright/test';\nimport { test } from 'vitest';\ntest.skip(name, runCase);"
		),
		['3:skip']
	);
	assert.deepEqual(kinds("import { type Mock, test } from 'vitest';\ntest.skip(name, runCase);"), [
		'2:skip',
	]);
});

test("quarantine: a test the file does not bind is a global, never Playwright's conditional form (#3914)", () => {
	// Vitest's `globals` and Jest: `test` is not imported, so a reference title still skips.
	assert.deepEqual(kinds('test.skip(caseTitle, sharedCase);'), ['1:skip']);
	assert.deepEqual(kinds('test.fixme(isCI, skipReason);'), ['1:fixme']);
	assert.deepEqual(kinds("import { expect } from 'expect';\ntest.skip(isCI, skipReason);"), [
		'2:skip',
	]);
	// Playwright's `test` comes from an import, a fixture module or a local `base.extend`.
	assert.deepEqual(kinds("import { test } from './fixtures';\ntest.skip(isCI, reason);"), []);
	assert.deepEqual(
		kinds("import { base as test } from './fixtures';\ntest.skip(isCI, reason);"),
		[]
	);
	assert.deepEqual(kinds("import * as test from './fixtures';\ntest.skip(isCI, reason);"), []);
	assert.deepEqual(
		kinds("import test, { expect } from './fixtures';\ntest.skip(isCI, reason);"),
		[]
	);
	assert.deepEqual(kinds('export const test = base.extend({});\ntest.skip(isCI, reason);'), []);
	assert.deepEqual(kinds("const { test } = require('./fixtures');\ntest.skip(isCI, reason);"), []);
	assert.deepEqual(
		kinds("const { fixture: test } = require('./f');\ntest.skip(isCI, reason);"),
		[]
	);
	// A name that only mentions `test` binds nothing.
	assert.deepEqual(kinds("import { test as base } from './f';\ntest.skip(isCI, reason);"), [
		'2:skip',
	]);
	assert.deepEqual(kinds("import { type test } from './f';\ntest.skip(isCI, reason);"), ['2:skip']);
	assert.deepEqual(kinds("import type { test } from './f';\ntest.skip(isCI, reason);"), ['2:skip']);
	assert.deepEqual(kinds("import { testing } from './f';\ntest.skip(isCI, reason);"), ['2:skip']);
	assert.deepEqual(kinds('const testCase = 1;\ntest.skip(isCI, reason);'), ['2:skip']);
});

test('quarantine: reads optional and parenthesized chains (#3914)', () => {
	assert.deepEqual(kinds("it?.only('focused', runCase);"), ['1:only']);
	assert.deepEqual(kinds("describe ?. skip('s', fn);"), ['1:skip']);
	assert.deepEqual(kinds("test?.describe?.only('s', fn);"), ['1:only']);
	assert.deepEqual(kinds("(it.concurrent).only('focused', runCase);"), ['1:only']);
	assert.deepEqual(kinds("((it).concurrent).skip('a', fn);"), ['1:skip']);
	assert.deepEqual(kinds("( it . concurrent )\n\t.todo('later');"), ['2:todo']);
	assert.deepEqual(kinds("(it?.concurrent)?.only('a', fn);"), ['1:only']);
	// A parenthesis that closes a call ends the chain where it closes.
	assert.deepEqual(kinds("wrap(it.concurrent).only('a', fn);"), []);
	assert.deepEqual(kinds('wrap(it.only).x;'), ['1:only']);
	assert.deepEqual(kinds("pick(a, it.each).only('a', fn);"), []);
});

test('quarantine: a test parameter binds test, and an optional call still calls (#3914)', () => {
	// A shared Playwright suite takes `test` as a parameter.
	assert.deepEqual(kinds('export function define(test) {\n\ttest.skip(isWebkit, r);\n}'), []);
	assert.deepEqual(kinds('const d = (test: TestType<A, B>) => test.skip(isMobile, r);'), []);
	assert.deepEqual(kinds('const d = ({ test }) => test.skip(isMobile, r);'), []);
	assert.deepEqual(kinds('const d = (a, test?: T) => test.fixme(isMobile, r);'), []);
	assert.deepEqual(kinds('const d = test => test.skip(isMobile, r);'), []);
	assert.deepEqual(kinds("import test = require('@playwright/test');\ntest.skip(isCI, r);"), []);
	// An object key named test binds nothing.
	assert.deepEqual(kinds('const o = { test: 1 };\ntest.skip(isCI, r);'), ['2:skip']);
	assert.deepEqual(kinds("it.skip?.('t', fn);"), ['1:skip']);
	assert.deepEqual(kinds("test.describe.skip?.('s', fn);"), ['1:skip']);
	assert.deepEqual(kinds("it.skipIf?.(true)('a', fn);"), ['1:skip']);
	// Failing import, declaration and parameter matches stay linear: eight times the input
	// costs about eight times as much, where a quadratic match costs sixty-four. The ratio of
	// CPU time, taking the cheapest of a few runs, holds on a busy machine where a
	// wall-clock limit did not (#4078). The bound sits near the two's geometric mean.
	const failing = [
		(n) => `import /*${'x'.repeat(n)}*/ ;\n${'import '.repeat(n)}`,
		(n) => 'const {a '.repeat(n),
		(n) => `${'const ['.repeat(n)}${'(a'.repeat(n)}`,
	];
	// CPU time per scan: each run repeats the scan until it has spent 50 ms, far above a
	// CPU clock's tick (15.6 ms on Windows), so a small input never reads as no time at all.
	const cost = (text) => {
		let least = Number.POSITIVE_INFINITY;
		for (let run = 0; run < 3; run++) {
			const before = process.cpuUsage();
			let scans = 0;
			let spent = 0;
			do {
				kinds(text);
				scans++;
				const { user, system } = process.cpuUsage(before);
				spent = user + system;
			} while (spent < 50_000);
			least = Math.min(least, spent / scans);
		}
		return least;
	};
	for (const [index, input] of failing.entries()) {
		const [small, large] = [input(5000), input(40000)];
		kinds(small);
		kinds(large);
		const ratio = cost(large) / cost(small);
		assert.ok(ratio < 22, `input ${index}: 8x the input cost ${ratio.toFixed(1)}x the CPU time`);
	}
});

test('quarantine: binds test only by a declaration or a function parameter, and reads a condition in a group', () => {
	// Nested and array destructuring and a generator bind `test`.
	assert.deepEqual(kinds('const { a: { b }, test } = fx;\ntest.skip(isCI, r);'), []);
	assert.deepEqual(kinds('const [test] = fx;\ntest.skip(isCI, r);'), []);
	assert.deepEqual(kinds('function *test() {}\ntest.skip(isCI, r);'), []);
	// Object keys, arguments, comparisons and assignments bind nothing.
	assert.deepEqual(kinds('const cfg = { plugins, test: { globals: true } };\ntest.skip(n, run);'), [
		'2:skip',
	]);
	assert.deepEqual(kinds('const o = { a: 1, test: 2 };\ntest.skip(n, run);'), ['2:skip']);
	assert.deepEqual(kinds('foo({ a, test });\ntest.skip(n, run);'), ['2:skip']);
	assert.deepEqual(kinds('if (test === x) {}\ntest.skip(n, run);'), ['2:skip']);
	assert.deepEqual(kinds('x(test = 3);\ntest.skip(n, run);'), ['2:skip']);
	// A group closed after a condition does not end the chain; a call's parenthesis does.
	assert.deepEqual(kinds("(it.runIf(x)).only('t', fn);"), ['1:only']);
	assert.deepEqual(kinds("(it.skipIf(c)).skip('t', fn);"), ['1:skip']);
	assert.deepEqual(kinds("wrap(it.runIf(x)).only('t', fn);"), []);
});

test('quarantine: finds suppressions anywhere in concurrent and parameterized chains', () => {
	const text = [
		"it.only.each([1, 2])('focused %s', () => {});",
		"describe.only.each([1, 2])('focused suite %s', () => {});",
		"test.skip.each([1, 2])('skipped %s', () => {});",
		"it.concurrent.skip('skipped concurrent test', () => {});",
		"test.skip.concurrent('skipped concurrent test', () => {});",
		"describe.concurrent.todo('todo concurrent suite', () => {});",
		"test.fails.skip.each([1])('skipped expected failure', () => {});",
		"it.only.each`value`('focused tagged case', () => {});",
		"test.skip.for([1])('skipped %s', () => {});",
		"describe.shuffle.skip.each([1])('skipped shuffled suite %s', () => {});",
		'const fixture = <div data-test="test.skip" />;',
		"helpers.test.skip('not a Vitest root', () => {});",
	].join('\n');
	assert.deepEqual(findSuppressions(text), [
		{ line: 1, kind: 'only' },
		{ line: 2, kind: 'only' },
		{ line: 3, kind: 'skip' },
		{ line: 4, kind: 'skip' },
		{ line: 5, kind: 'skip' },
		{ line: 6, kind: 'todo' },
		{ line: 7, kind: 'skip' },
		{ line: 8, kind: 'only' },
		{ line: 9, kind: 'skip' },
		{ line: 10, kind: 'skip' },
	]);
});

test('quarantine: never reads a comment, a string, a template or a regular expression as code', () => {
	assert.deepEqual(kinds("// it.only('a', fn)\n/* it.skip('b', fn) */"), []);
	assert.deepEqual(kinds("const s = \"it.only('a')\"; const t = 'test.skip()';"), []);
	assert.deepEqual(kinds('const t = `it.only(${"it.skip()"})`;'), []);
	assert.deepEqual(kinds("expect(src).toMatch(/it\\.only\\('/);\nit.only('real', fn);"), [
		'2:only',
	]);
	assert.deepEqual(kinds('const ratio = a / b; it.todo("x"); const c = d / e;'), ['1:todo']);
	// A regular expression after a keyword, and a division after a postfix operator.
	assert.deepEqual(kinds("function f(s) { return /x'/.test(s); } it.only('a', fn);"), ['1:only']);
	assert.deepEqual(kinds("const k = typeof /`/;\nit.only('a', fn);"), ['2:only']);
	assert.deepEqual(kinds("let n = a++ / b; it.only('a', fn);"), ['1:only']);
	// A property named like a keyword is an operand, and so is a non-ASCII identifier.
	assert.deepEqual(kinds("const n = x.in / 2; it.only('a', fn);"), ['1:only']);
	assert.deepEqual(kinds("const n = obj.return / 2; it.only('a', fn);"), ['1:only']);
	assert.deepEqual(kinds("const n = ñ / 2; it.only('a', fn);"), ['1:only']);
	const masked = maskSource('const a = "x"; // c\nit.only(`y`);');
	assert.equal(masked.length, 'const a = "x"; // c\nit.only(`y`);'.length);
	assert.equal(masked.split('\n')[1], 'it.only(` `);');
});

test('quarantine: reads JSX text and closing tags as markup, never as a literal (#4079)', () => {
	// A backtick in JSX text opened a template; `</` opened a regular expression.
	assert.deepEqual(kinds("const a = <p>press ` here</p>;\nit.only('x', () => {});"), ['2:only']);
	assert.deepEqual(kinds("const a = <div>x</div>; it.only('x', () => {});"), ['1:only']);
	assert.deepEqual(kinds("const a = <></>; it.only('x', fn);"), ['1:only']);
	// Text, attribute strings and nested markup are masked; code in braces is read.
	assert.deepEqual(
		kinds(
			"render(<A b=\"it.only()\" c={x > 1 ? <B /> : null}>it.only('x') {`it.skip()`}</A>);\nit.skip('z', fn);"
		),
		['2:skip']
	);
	assert.deepEqual(kinds('const a = <A>{it.only("x", fn)}</A>;'), ['1:only']);
	assert.deepEqual(
		kinds('const a = (\n\t<ul>\n\t\t<li>don`t</li>\n\t</ul>\n);\nit.only("x", fn);'),
		['6:only']
	);
	// A `<` that is not a closed element is an operator or a generic, read as code again.
	assert.deepEqual(kinds("const f = <T,>(x: T) => x;\nit.only('a', fn);"), ['2:only']);
	assert.deepEqual(kinds("type F = <T>(x: T) => T;\nit.only('a', fn);"), ['2:only']);
	assert.deepEqual(kinds("const b = x < y && z > w; it.only('a', fn);"), ['1:only']);
	// A TypeScript file has no JSX: its `<T>value` assertion stays an operator.
	assert.deepEqual(findSuppressions("const v = <Foo>bar;\nit.only('a', fn);", { jsx: false }), [
		{ line: 2, kind: 'only' },
	]);
});

test('quarantine: a template or comment that never closes fails, since nothing after it is read (#4079)', () => {
	assert.deepEqual(findSuppressions("const t = `abc\nit.only('x', fn);"), [
		{ line: 1, kind: 'unread', what: 'template literal' },
	]);
	assert.deepEqual(findSuppressions("x;\n/* it.only('x', fn);"), [
		{ line: 2, kind: 'unread', what: 'block comment' },
	]);
	const root = fixture({
		'scripts/policy/test-quarantine.json': '{ "quarantined": [] }',
		'a.test.ts': 'const t = `open;\n',
	});
	const result = checkTestQuarantine({ root });
	assert.notEqual(result.issues.length, 0);
	assert.match(
		result.issues.join('\n'),
		/a\.test\.ts:1 opens a template literal that never closes/
	);
});

test('quarantine: a Playwright skip whose second argument names a body is a declaration (#4079)', () => {
	assert.deepEqual(kinds(pw('test.skip(c.title, c.run);')), ['2:skip']);
	assert.deepEqual(kinds(pw('test.fixme(cases.a.title, cases.a.run);')), ['2:fixme']);
	assert.deepEqual(kinds(pw('function runCase() {}\ntest.skip(title, runCase);')), ['3:skip']);
	assert.deepEqual(kinds(pw('const runCase = async ({ page }) => {};\ntest.skip(t, runCase);')), [
		'3:skip',
	]);
	assert.deepEqual(kinds(pw('const runCase = page => {};\ntest.skip(t, runCase);')), ['3:skip']);
	assert.deepEqual(kinds(pw("import { sharedCase } from './cases';\ntest.skip(t, sharedCase);")), [
		'3:skip',
	]);
	assert.deepEqual(kinds("const { test, run } = require('./fixtures');\ntest.skip(title, run);"), [
		'2:skip',
	]);
	// A test parameter binds `test`, and a body the file declares still counts.
	assert.deepEqual(
		kinds('export function define(test) {\n\tconst body = () => {};\n\ttest.skip(t, body);\n}'),
		['3:skip']
	);
	// A name the file neither declares as a function nor imports is a reason.
	assert.deepEqual(kinds(pw('test.skip(isCI, skipReason);')), []);
	assert.deepEqual(
		kinds(pw('const skipReason = `slow on ${os}`;\ntest.skip(isCI, skipReason);')),
		[]
	);
});

test('quarantine: JSX braces stay balanced, so a chain past a condition still ends (#4079 F1)', () => {
	assert.deepEqual(kinds('it.runIf(isVisible(<A value={x} disabled/>)).only("x", fn);'), [
		'1:only',
	]);
});

test('quarantine: comments and type arguments in a JSX tag never hide the rest of its line (#4079 F2)', () => {
	assert.deepEqual(kinds('const a = <A /* layout */ b="1">x</A>; it.only(\'x\', fn);'), ['1:only']);
	assert.deepEqual(kinds('const a = <A // c\n b="1">x</A>; it.only(\'x\', fn);'), ['2:only']);
	assert.deepEqual(kinds("const a = <A>{x}<B // c\n/></A>; it.only('x', fn);"), ['2:only']);
	assert.deepEqual(kinds("const a = <List<Row>>x</List>; it.only('x', fn);"), ['1:only']);
	assert.deepEqual(kinds("const f = <T extends object>(x: T) => x; it.only('a', fn);"), ['1:only']);
	// A run of unclosed tags reads as code past the depth cap, never as a stack overflow.
	assert.deepEqual(kinds(`${'<div>'.repeat(9000)}\nit.only('x', fn);`), ['2:only']);
});

test('quarantine: a typed, nested or destructured Playwright body is a declaration (#4079 F3)', () => {
	assert.deepEqual(kinds(pw('const runCase: () => void = () => {};\ntest.skip(title, runCase);')), [
		'3:skip',
	]);
	assert.deepEqual(kinds(pw('const runCase = (a = f()) => {};\ntest.skip(title, runCase);')), [
		'3:skip',
	]);
	assert.deepEqual(kinds(pw('for (const { title, run } of cases) test.skip(title, run);')), [
		'2:skip',
	]);
	assert.deepEqual(kinds(pw('cases.forEach(({ title, run }) => test.skip(title, run));')), [
		'2:skip',
	]);
	// A plain parameter is still a reason.
	assert.deepEqual(kinds(pw('function define(t, reason) { test.skip(t, reason); }')), []);
});

test('quarantine: a literal passed as an argument binds no name, so a reason stays a reason (#4079 F17)', () => {
	const reason = "const reason = 'flaky';\ntest.skip(isMobile, reason);\n";
	assert.deepEqual(
		kinds(pw(`${reason}testInfo.annotations.push({ type: 'issue', description: reason });`)),
		[]
	);
	assert.deepEqual(kinds(pw(`${reason}log({ reason }); foo([reason]); foo(map[reason]);`)), []);
	assert.deepEqual(kinds(pw('function f({ run }) { test.skip(t, run); }')), ['2:skip']);
});

test('quarantine: unclosed elements nested through expressions stay bounded (#4079 F18)', () => {
	const lines = Array.from({ length: 4000 }, () => 'x = <A b={y');
	assert.deepEqual(kinds(`${lines.join('\n')}\nit.only('a', fn);`), ['4001:only']);
	const children = Array.from({ length: 30 }, () => 'x = <A>{y');
	assert.deepEqual(kinds(`${children.join('\n')}\nconst q = '</A>';\nit.only('a', fn);`), [
		'32:only',
	]);
});

test('quarantine: type parameters after `type X =` or `const x:` are never read as JSX (#4079 F21)', () => {
	const later = "\nit.only('x', fn);\nconst c = '</Row>';";
	assert.deepEqual(kinds(`type P = <Row>(r: Row) => Row;${later}`), ['2:only']);
	assert.deepEqual(kinds(`export type P<T> = <Row>(r: Row) => Row;${later}`), ['2:only']);
	assert.deepEqual(kinds(`const f: <Row>(r: Row) => Row = g;${later}`), ['2:only']);
});

test('quarantine: a type alias with a default type argument is a type position (#4079 F23)', () => {
	assert.deepEqual(
		kinds("type P<T = string> = <Row>(r: Row) => Row;\nit.only('x', fn);\nconst c = '</Row>';"),
		['2:only']
	);
});

test('quarantine: a destructured body in any parameter position is a declaration (#4079 F24)', () => {
	assert.deepEqual(kinds(pw('function define(title, { run }) { test.skip(title, run); }')), [
		'2:skip',
	]);
	assert.deepEqual(kinds(pw('cases.forEach((c, { run }) => test.skip(c, run));')), ['2:skip']);
	assert.deepEqual(kinds(pw('const o = { define({ run }) { test.skip(t, run); } };')), ['2:skip']);
	// A block after a condition is no parameter list.
	assert.deepEqual(
		kinds(pw("const reason = 'x';\ntest.skip(isMobile, reason);\nif ({ reason }) {}")),
		[]
	);
});

test('quarantine: reaching the JSX depth cap ends every open attempt at once (#4079 F25)', () => {
	const lines = Array.from({ length: 40000 }, () => 'x = <A b={y');
	const started = process.hrtime.bigint();
	assert.deepEqual(kinds(`${lines.join('\n')}\nit.only('a', fn);`), ['40001:only']);
	// About 0.1 s here, and 13 s when each capped level read the rest of the file again.
	assert.ok(process.hrtime.bigint() - started < 5_000_000_000n, 'the capped scan took over 5 s');
});

test('quarantine #4254: a `:` in a parameter list or a type body opens type parameters, not JSX', () => {
	const later = "\nit.only('x', fn);\nconst c = '</Row>';";
	assert.deepEqual(kinds(`interface X { map: <Row>(r: Row) => Row }${later}`), ['2:only']);
	assert.deepEqual(kinds(`function g(cb: <Row>(r: Row) => Row) {}${later}`), ['2:only']);
	assert.deepEqual(kinds(`function g(cb?: <Row>(r: Row) => Row) {}${later}`), ['2:only']);
	assert.deepEqual(kinds(`const g = (cb: <Row>(r: Row) => Row) => 1;${later}`), ['2:only']);
	assert.deepEqual(kinds(`class C { map: <Row>(r: Row) => Row = (r) => r }${later}`), ['2:only']);
	// A ternary's `:`, and an object literal's, are still followed by JSX, whose text is blanked.
	const hidden = "<B>it.only('hidden')</B>";
	assert.deepEqual(kinds(`const a = (c ? x : ${hidden});\nit.only('b', fn);`), ['2:only']);
	assert.deepEqual(kinds(`const a = c ? x : ${hidden};\nit.only('b', fn);`), ['2:only']);
	assert.deepEqual(kinds(`const a = { k: ${hidden} };\nit.only('b', fn);`), ['2:only']);
});

test('quarantine #4254: an alias type-parameter group never reaches a later line', () => {
	assert.deepEqual(
		kinds("type Props<T> = { a: T }\nconst el: X<Y> = <p>see it.only( here</p>\nit('a', fn)\n"),
		[]
	);
	assert.deepEqual(
		kinds("type F<T = () => void> = <Row>(r: Row) => Row;\nit.only('x', fn);\nconst c = '</Row>';"),
		['2:only']
	);
});

test('quarantine #4254: a destructured name binds only in its own scope', () => {
	const skip =
		"const reason = 'slow';\ntest('a', async ({ isMobile }) => { test.skip(isMobile, reason); });";
	assert.deepEqual(kinds(pw(`function g({ reason }) { return reason; }\n${skip}`)), []);
	assert.deepEqual(kinds(pw('const { run } = c;\ntest.skip(title, run);')), ['3:skip']);
	assert.deepEqual(kinds(pw('{ const { run } = c; }\ntest.skip(title, run);')), []);
});

test('quarantine #4254: only a whole parameter in a member or function list binds a name', () => {
	const skip = "\ntest('a', async ({ isMobile }) => { test.skip(isMobile, reason); });";
	const reason = "const reason = 'x';\n";
	assert.deepEqual(kinds(pw(`${reason}const o = ci ? make({ reason }) : { a: 1 };${skip}`)), []);
	assert.deepEqual(
		kinds(pw(`${reason}switch (k) { case pick({ reason }): { break; } }${skip}`)),
		[]
	);
	assert.deepEqual(kinds(pw(`${reason}const f = (o = { reason }) => o;${skip}`)), []);
	assert.deepEqual(kinds(pw(`${reason}const f = (o: Array<[reason]>) => o;${skip}`)), []);
	assert.deepEqual(
		kinds(pw('class A {\n  define<T>(t: T, { run }) {\n    test.skip(t, run);\n  }\n}')),
		['4:skip']
	);
});

test('quarantine #4254: destructured names are read once per file', () => {
	// Counted, not timed: a time limit failed on machines that were busy, or merely running the
	// other tests beside it (#4531). The defect read the names once per skip, not once per file.
	const params = Array.from({ length: 50 }, (_, i) => `function f${i}(a, b, { c${i} }) {}`);
	const skips = Array.from({ length: 50 }, () => 'test.skip(isMobile, reason);');
	const text = pw(`${params.join('\n')}\nconst reason = 'x';\n${skips.join('\n')}`);
	const before = destructuredBindingsReads();
	assert.deepEqual(kinds(text), []);
	const reads = destructuredBindingsReads() - before;
	assert.equal(reads, 1, `the names were read ${reads} times, expected once`);
	// Another file's names are read afresh, once: here `reason` is a destructured body, so each
	// skip names a test and is reported, which the first file's names would not report.
	const bound = pw(`const { reason } = cases;\n${skips.join('\n')}`);
	assert.equal(kinds(bound).length, 50);
	assert.equal(destructuredBindingsReads() - before, 2);
});

test('quarantine #4600: declared and imported names are read once per file', () => {
	// Counted, not timed, as #4254's names are (#4531). The defect rebuilt the declaration
	// pattern and reread the imports for each skip, so the cost grew with skips times file size.
	const fns = Array.from({ length: 50 }, (_, i) => `function f${i}() {}`);
	const skips = Array.from({ length: 50 }, () => 'test.skip(isMobile, reason);');
	const imports = "import { helper } from './helper';\n";
	const text = pw(`${imports}${fns.join('\n')}\nconst reason = 'x';\n${skips.join('\n')}`);
	const before = fileNamesReads();
	assert.deepEqual(kinds(text), []);
	const reads = fileNamesReads() - before;
	assert.equal(reads, 1, `the names were read ${reads} times, expected once`);
	// Another file's names are read afresh: here `reason` is a function, so each skip is reported.
	const declared = pw(`function reason() {}\n${skips.join('\n')}`);
	assert.equal(kinds(declared).length, 50);
	assert.equal(fileNamesReads() - before, 2);
});

test('quarantine #4600: a declaration nested inside another, and the outer one, both name a body', () => {
	// The names are read in one pass, which must not skip a declaration inside another's match,
	// nor lose the outer one.
	const nested = 'const make = (x = function run() {}) => x;\n';
	assert.deepEqual(kinds(pw(`${nested}test.skip(title, run);`)), ['3:skip']);
	assert.deepEqual(kinds(pw(`${nested}test.skip(title, make);`)), ['3:skip']);
});

test('quarantine #4600: each declared or imported name, and only that name, names a body', () => {
	assert.deepEqual(kinds(pw('const run = async () => {};\ntest.skip(title, run);')), ['3:skip']);
	assert.deepEqual(kinds(pw("import { run } from './cases';\ntest.skip(title, run);")), ['3:skip']);
	// A `$` in a name was escaped into the old per-name pattern; the set holds it as written.
	assert.deepEqual(kinds(pw('const $run = () => {};\ntest.skip(title, $run);')), ['3:skip']);
	assert.deepEqual(kinds(pw('function a$b() {}\ntest.skip(title, a$b);')), ['3:skip']);
	// A longer or shorter name is another name.
	assert.deepEqual(kinds(pw('const runner = () => {};\ntest.skip(title, run);')), []);
	assert.deepEqual(kinds(pw('function run() {}\ntest.skip(title, runner);')), []);
});

const later4254 = "\nit.only('x', fn);\nconst s = '</Row>';\n";

test('quarantine #4254 F1: a ternary in a class field is followed by JSX', () => {
	assert.deepEqual(kinds("class C { view = ok ? a : <B>Don't stop</B>; } it.only('x', fn);"), [
		'1:only',
	]);
	assert.deepEqual(
		kinds("class A {\n  static icon = cond ? <a/> : <p>`</p>;\n}\nit.only('x', () => {});\n// `\n"),
		['4:only']
	);
});

test('quarantine #4254 F2: an alias type-parameter group nests deeper than three', () => {
	assert.deepEqual(kinds(`type F<T extends A<B<C<D>>>> = <Row>(r: Row) => Row;${later4254}`), [
		'2:only',
	]);
});

test('quarantine #4254 F3: a blank line before a method does not hang the check', () => {
	const code = `import { findSuppressions } from ${JSON.stringify(pathToFileURL(join(scripts, 'check-test-quarantine.mjs')).href)};
console.log(JSON.stringify(findSuppressions(${JSON.stringify(pw('class C {\n\n register({run}) { test.skip(title, run); } }'))})));`;
	const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
		encoding: 'utf8',
		timeout: 10_000,
	});
	assert.equal(result.status, 0, `${result.signal ?? ''} ${result.stderr}`);
	assert.deepEqual(JSON.parse(result.stdout), [{ line: 4, kind: 'skip' }]);
});

test('quarantine #4254 F4: a return annotation keeps the parameter in scope', () => {
	assert.deepEqual(kinds(pw('function register({run}): void {\n test.skip(title, run);\n}')), [
		'3:skip',
	]);
	assert.deepEqual(
		kinds(pw('const o = {\n  define({ run }): void {\n    test.skip(t, run);\n  },\n};')),
		['4:skip']
	);
});

test('quarantine #4254 F5: an expression body or a brace-less loop body spans lines', () => {
	assert.deepEqual(kinds(pw('for (const {run} of cases) if (enabled)\n test.skip(title, run);')), [
		'3:skip',
	]);
	assert.deepEqual(kinds(pw('cases.forEach(({run}) => enabled &&\n test.skip(title, run));')), [
		'3:skip',
	]);
	assert.deepEqual(
		kinds(
			pw(
				'for (const { title, run } of cases)\n  test.describe(title, () => {\n    test.skip(title, run);\n  });'
			)
		),
		['4:skip']
	);
});

test('quarantine #4254 F6: a destructured var is seen past its loop', () => {
	assert.deepEqual(
		kinds(pw('function register(rows) { for (var {run} of rows) {} test.skip(title, run); }')),
		['2:skip']
	);
});

test('quarantine #4254 F7: a function above a declaration may use it', () => {
	assert.deepEqual(
		kinds(pw('function register() { test.skip(title, run); }\nconst {run} = row;\nregister();')),
		['2:skip']
	);
});

test('quarantine #4254 F8: a comparison in a default does not hide the next parameter', () => {
	assert.deepEqual(
		kinds(pw('const register = (enabled = n > 0, {run}) => { test.skip(title, run); };')),
		['2:skip']
	);
});

test('quarantine #4254 F9: a private method binds its parameters', () => {
	assert.deepEqual(kinds(pw('class C { #register({run}) { test.skip(title, run); } }')), [
		'2:skip',
	]);
});

test('quarantine #4254 F10: an earlier interface member does not end the type body', () => {
	assert.deepEqual(kinds(`interface I { id: string; map: <Row>(r: Row) => Row }${later4254}`), [
		'2:only',
	]);
});

test('quarantine #4254 F11: an earlier parameter default does not make a type annotation JSX', () => {
	assert.deepEqual(
		kinds(`function g(active = ci ? on : off, cb: <Row>(r: Row) => Row) {}${later4254}`),
		['2:only']
	);
});

test('quarantine #4254 F12: an interface with a default type argument has a type body', () => {
	assert.deepEqual(kinds(`interface I<T = string> { map: <Row>(r: Row) => Row }${later4254}`), [
		'2:only',
	]);
});

test('test changes #4254 F13: a new .ts file reads no JSX', () => {
	const { root, git, commit } = history({ 'src/a.test.ts': SUITE }, {});
	writeFileSync(
		join(root, 'src/b.test.ts'),
		"const x = <Row>y;\nit.skip('a', fn);\nconst s = '</Row>';\n"
	);
	git('add', '-A');
	commit('add');
	const report = reportTestChanges({ root, base: 'main', head: 'work' });
	assert.deepEqual(
		report.findings.map(({ file, kind }) => `${kind} ${file}`),
		['skip-added src/b.test.ts']
	);
});

test('test changes #4254 F14: a renamed file reads its old text by its old name', () => {
	const js = LANGUAGES.find(({ name }) => name === 'JavaScript');
	const before = "const el = <p>it.skip('a', fn)</p>;\n";
	const after = "it.skip('a', fn);\n";
	const { findings } = compareTestFile('a.test.ts', js, before, after, undefined, 'a.test.tsx');
	assert.deepEqual(
		findings.map(({ kind }) => kind),
		['skip-added']
	);
});

test('quarantine #4254 F24: an alias type-parameter group is read in masked code, at any depth', () => {
	const u = "\nit.only('a', fn);\nconst s = '</U>';\n";
	assert.deepEqual(
		kinds(`type Handler<T = unknown, // event -> payload\n  R = void> = <U>(x: U) => R;${u}`),
		['3:only']
	);
	assert.deepEqual(kinds(`type F<T extends '<'> = <U>(x: U) => U;${u}`), ['2:only']);
	assert.deepEqual(
		kinds(`type F<T extends A<A<A<A<A<A<A<A<A<A<B>>>>>>>>>>> = <U>(x: U) => U;${u}`),
		['2:only']
	);
});

test('quarantine #4254 F25: an object key named class opens no class body', () => {
	assert.deepEqual(
		kinds(
			"const o = { class: k, y: { a: <p>press ` key</p> } };\nit.only('a', fn);\nconst s = `x`;\nconst r = 'a`b';\n"
		),
		['2:only']
	);
});

test('quarantine #4254 F26: a type parameter default is no initializer', () => {
	const u = "\nit.only('a', fn);\nconst s = '</U>';\n";
	assert.deepEqual(kinds(`interface I { m<T = string>(x: T): <U>(u: U) => U }${u}`), ['2:only']);
	assert.deepEqual(kinds(`type T = { <V = 1>(v: V): <U>(u: U) => U }${u}`), ['2:only']);
});

test('quarantine #4254 F28: a comparison before a ternary leaves the ternary JSX', () => {
	assert.deepEqual(
		kinds(
			"const x = (c ? d > e : <p>see /* here</p>);\nit.only('a', () => {});\nconst y = <p>end */</p>;\n"
		),
		['2:only']
	);
	assert.deepEqual(kinds("const x = (c ? d > e : <p>it.only('z')</p>);\n"), []);
	assert.deepEqual(kinds("const x = (a >= b ? d >> 1 : <p>it.only('z')</p>);\n"), []);
	assert.deepEqual(kinds("const x = (a => b, c ? d > e : <p>it.only('z')</p>);\n"), []);
});

test('quarantine #4254 F27: arrows in an alias type-parameter group do not backtrack', () => {
	const started = process.hrtime.bigint();
	kinds(`type X<${'A<'.repeat(8)}${'(a) => '.repeat(35)}\nconst el = <p>x</p>;\n`);
	kinds(`type X<<<<<<<<<${'=>'.repeat(40)}x\nconst el = <p>x</p>;\n`);
	// Tens of seconds when `=>` and a lone `=` overlapped.
	assert.ok(process.hrtime.bigint() - started < 2_000_000_000n, 'the alias pattern took over 2 s');
});

test('quarantine #4254 F23: a stray closing bracket leaves every name in scope', () => {
	assert.deepEqual(
		kinds(pw('function f({ title, run }) {\n  const r = a) ;\n  test.skip(title, run);\n}')),
		['4:skip']
	);
});

test('test changes #4254: a .ts file reads no JSX, as the check does', () => {
	const javascript = LANGUAGES.find(({ name }) => name === 'JavaScript');
	const text = "const x = <Row>y;\nit.only('a', fn);\nconst s = '</Row>';\n";
	assert.equal(javascript.measure(text, 'a.test.ts').unconditional, 1);
	assert.equal(javascript.measure(text, 'a.test.tsx').unconditional, 0);
});

test('test changes: a scan the check cannot finish is no unconditional skip (#4079 F22)', () => {
	const javascript = LANGUAGES.find(({ name }) => name === 'JavaScript');
	assert.equal(javascript.measure("const t = `open;\nit.skip('a', fn);\n").unconditional, 0);
});

test('quarantine: passes a clean suite, and fails a .only and an unregistered skip by file and line', () => {
	const clean = fixture({
		'scripts/policy/test-quarantine.json': register([]),
		'src/a.test.ts': "it.skipIf(!url)('a', () => {});\n",
	});
	const passed = run('check-test-quarantine.mjs', clean);
	assert.equal(passed.status, 0, passed.stderr);
	assert.match(passed.stdout, /passed: 1 test files, 0 quarantined/);

	const failed = run(
		'check-test-quarantine.mjs',
		fixture({
			'scripts/policy/test-quarantine.json': register([]),
			'src/a.test.ts': "\nit.only('a', () => {});\n",
			'src/b.spec.mjs': "describe.skip('b', () => {});\n",
		})
	);
	assert.equal(failed.status, 1);
	assert.match(failed.stderr, /src\/a\.test\.ts:2 uses \.only/);
	assert.match(failed.stderr, /src\/b\.spec\.mjs:1 uses \.skip with no quarantine entry/);
});

test('quarantine: a registered skip passes, a recovered entry fails, and a malformed one fails', () => {
	const root = fixture({
		'scripts/policy/test-quarantine.json': register([ENTRY]),
		'src/a.test.ts': "it.skip('a', () => {});\n",
	});
	assert.deepEqual(checkTestQuarantine({ root }).issues, []);

	writeFileSync(join(root, 'src/a.test.ts'), "it('a', () => {});\n");
	const recovered = checkTestQuarantine({ root });
	assert.notEqual(recovered.issues.length, 0);
	assert.match(
		recovered.issues.join('\n'),
		/src\/a\.test\.ts has no unconditional \.skip or \.todo left; it recovered/
	);

	writeFileSync(
		join(root, 'scripts/policy/test-quarantine.json'),
		register([{ ...ENTRY, reason: 'flaky' }])
	);
	const malformed = checkTestQuarantine({ root });
	assert.notEqual(malformed.issues.length, 0);
	assert.match(malformed.issues.join('\n'), /malformed entry/);

	writeFileSync(
		join(root, 'scripts/policy/test-quarantine.json'),
		register([{ ...ENTRY, reason: { length: 30 } }])
	);
	writeFileSync(join(root, 'src/a.test.ts'), "it.skip('a', () => {});\n");
	const notText = checkTestQuarantine({ root });
	assert.notEqual(notText.issues.length, 0);
	assert.match(notText.issues.join('\n'), /malformed entry/);
});

test('quarantine: reads paths as git prints them, so a scoped run still reports a recovered entry', () => {
	const root = fixture({
		'scripts/policy/test-quarantine.json': register([ENTRY]),
		'src/a.test.ts': "it('a', () => {});\n",
	});
	for (const path of ['src', './src', 'src/', 'src\\']) {
		const result = checkTestQuarantine({ root, paths: [path] });
		assert.notEqual(result.issues.length, 0, path);
		assert.match(result.issues.join('\n'), /it recovered/, path);
	}
});

test('quarantine: fails with no register, with no test file, and takes another register path', () => {
	const noRegister = checkTestQuarantine({
		root: fixture({ 'src/a.test.ts': "it('a', () => {});\n" }),
	});
	assert.notEqual(noRegister.issues.length, 0);
	assert.match(noRegister.issues.join('\n'), /scripts\/policy\/test-quarantine\.json is missing/);

	const empty = checkTestQuarantine({
		root: fixture({ 'scripts/policy/test-quarantine.json': register([]), 'src/a.ts': '' }),
	});
	assert.notEqual(empty.issues.length, 0);
	assert.match(empty.issues.join('\n'), /found no test file/);

	const elsewhere = run(
		'check-test-quarantine.mjs',
		fixture({ 'quarantine.json': register([ENTRY]), 'src/a.test.ts': "it.todo('a');\n" }),
		'--register',
		'quarantine.json'
	);
	assert.equal(elsewhere.status, 0, elsewhere.stderr);
});

test('quarantine: skips a deleted test file, but fails an unreadable one and an all-deleted scan (#3914)', () => {
	const files = {
		'scripts/policy/test-quarantine.json': register([]),
		'src/a.test.ts': "it('a', () => {});\n",
		'src/b.test.ts': "it('b', () => {});\n",
	};
	const deleted = fixture(files);
	rmSync(join(deleted, 'src/b.test.ts'));
	const one = checkTestQuarantine({ root: deleted });
	assert.deepEqual(one.issues, []);
	assert.equal(one.files, 1);

	rmSync(join(deleted, 'src/a.test.ts'));
	const none = checkTestQuarantine({ root: deleted });
	assert.notEqual(none.issues.length, 0);
	assert.match(
		none.issues.join('\n'),
		/Every test file git lists is missing from the working tree/
	);
	// A scoped run (a hook's staged paths) may name only deleted files: nothing to check is right.
	const scoped = run('check-test-quarantine.mjs', deleted, 'src');
	assert.equal(scoped.status, 0, scoped.stderr);

	// A tracked test path that is now a directory cannot be read, and fails rather than passing.
	mkdirSync(join(deleted, 'src/b.test.ts'));
	writeFileSync(join(deleted, 'src/a.test.ts'), files['src/a.test.ts']);
	const failed = checkTestQuarantine({ root: deleted });
	assert.notEqual(failed.issues.length, 0);
	assert.match(
		failed.issues.join('\n'),
		/src\/b\.test\.ts could not be read \(EISDIR\), so it was not checked/
	);
});

// report-test-changes.mjs

const language = (name) => LANGUAGES.find((candidate) => candidate.name === name);
const findingKinds = (result) => result.findings.map((finding) => finding.kind);

test('test changes: counts JavaScript tests, assertions, skips and matchers in code only', () => {
	const js = language('JavaScript');
	const before = [
		"describe('s', () => {",
		"\tit('a', () => { expect(a).toBe(1); expect(b).toEqual({}); });",
		"\tit.each([1])('b', (n) => { assert.equal(n, 1); });",
		"\ttest('c', () => { expect(c).toStrictEqual([]); });",
		'});',
		"// it('commented', () => { expect(x).toBe(1); });",
		`const title = "it('in a string', () => expect(y))";`,
	].join('\n');
	assert.deepEqual(js.measure(before), {
		tests: 3,
		assertions: 4,
		skips: 0,
		unconditional: 0,
		exact: 3,
		loose: 0,
	});
	const after = [
		"describe('s', () => {",
		"\tit('a', () => { expect(a).toBeDefined(); });",
		"\tit.skip('b', () => {});",
		'});',
	].join('\n');
	const result = compareTestFile('a.test.ts', js, before, after);
	assert.deepEqual(findingKinds(result), [
		'fewer-tests',
		'fewer-assertions',
		'skip-added',
		'matchers-loosened',
	]);
	assert.match(result.findings[2].detail, /skips 0 → 1, 1 more unconditional/);
	assert.deepEqual(compareTestFile('a.test.ts', js, before, before).findings, []);
	// Asymmetric matchers are values inside an assertion, so tightening one loses nothing.
	assert.equal(
		js.measure('expect(a).toEqual(expect.objectContaining({ n: expect.any(Number) }));').assertions,
		1
	);
	assert.equal(js.measure('expect.soft(a).toBe(1); assert.ok(b); assert(c);').assertions, 3);
});

test('test changes: reports a changed assertion line, but not one only moved or re-wrapped', () => {
	const js = language('JavaScript');
	const before = "it('a', () => { expect(sum(2, 2)).toBe(4); });\n";
	const changed = "it('a', () => { expect(sum(2, 2)).toBe(5); });\n";
	const diff = (removed, added) => ({
		removed: [{ line: 1, text: removed.trim() }],
		added: [{ line: 1, text: added.trim() }],
	});
	const rewritten = compareTestFile('a.test.ts', js, before, changed, diff(before, changed));
	assert.deepEqual(findingKinds(rewritten), ['assertions-rewritten']);
	assert.match(rewritten.findings[0].lines[0].text, /toBe\(4\)/);
	const skipped = before.replace("it('a'", "it.skip('a'");
	assert.deepEqual(
		findingKinds(compareTestFile('a.test.ts', js, before, skipped, diff(before, skipped))),
		['skip-added']
	);
	const wrapped = "it('a', () => {\n\texpect(sum(2, 2)).toBe(4);\n});\n";
	const rewrap = {
		removed: [{ line: 1, text: before.trim() }],
		added: wrapped.split('\n').map((text, index) => ({ line: index + 1, text: text.trim() })),
	};
	assert.deepEqual(compareTestFile('a.test.ts', js, before, wrapped, rewrap).findings, []);
});

test('test changes: sees a whole file or suite skipped', () => {
	const js = language('JavaScript');
	for (const text of [
		"test.describe.skip('s', () => { test('a', () => {}); });",
		"test.describe.only('s', () => { test('a', () => {}); });",
		"describe.skip('s', () => { it('a', () => {}); });",
	])
		assert.equal(js.measure(text).skips, 1, text);
	const python = language('Python');
	for (const text of [
		'pytestmark = pytest.mark.skip(reason="later")\n',
		'pytestmark = [pytest.mark.skipif(sys.platform == "win32", reason="r")]\n',
		'class T(TestCase):\n    def setUp(self):\n        self.skipTest("later")\n',
		'@skip("later")\ndef test_a():\n    pass\n',
		'raise unittest.SkipTest("later")\n',
		'yaml = pytest.importorskip("yaml")\n',
	])
		assert.equal(python.measure(text).skips, 1, text);
	assert.equal(
		language('Rust').measure('#[cfg_attr(windows, ignore)]\n#[test]\nfn a() {}\n').skips,
		1
	);
	assert.equal(language('C++').measure('TEST_CASE("a", "[.slow]") { CHECK(x); }\n').skips, 1);
});

test('test changes: a bare skipIf is an alias, not a test, and a called one is both', () => {
	const js = language('JavaScript');
	const measured = [
		"const linux = it.skipIf(win);\nlinux('a', () => {});",
		"it.skipIf(win)('a', () => {});",
	].map((text) => {
		const { tests, skips } = js.measure(text);
		return [tests, skips];
	});
	assert.deepEqual(measured, [
		[0, 1],
		[1, 1],
	]);
	assert.equal(js.measure("describe.skip('s', () => { it('a', () => {}); });").skips, 1);
	// A conditional skip made unconditional keeps the count but is reported.
	const made = compareTestFile(
		'a.test.ts',
		js,
		"it.skipIf(win)('a', () => {});",
		"it.skip('a', () => {});"
	);
	assert.deepEqual(findingKinds(made), ['skip-added']);
	assert.match(made.findings[0].detail, /skips 1 → 1, 1 more unconditional/);
	for (const [name, from, to] of [
		['Python', '@pytest.mark.skipif(win, reason="r")\n', '@pytest.mark.skip(reason="r")\n'],
		['Rust', '#[cfg_attr(windows, ignore)]\n#[test]\n', '#[ignore]\n#[test]\n'],
	])
		assert.deepEqual(
			findingKinds(compareTestFile('t', language(name), from, to)),
			['skip-added'],
			name
		);
	// Jasmine-style prefixes skip or focus with no condition.
	for (const text of ["xit('a', () => {});", "xdescribe('s', () => {});", "fit('a', () => {});"]) {
		const { skips, unconditional } = js.measure(text);
		assert.deepEqual([skips, unconditional], [1, 1], text);
	}
	assert.equal(js.measure("xit('a', () => {});").tests, 1);
});

test('test changes: counts tests and assertions in Python, Rust, C++ and scenarios', () => {
	const cases = [
		[
			'Python',
			'def test_a():\n    assert x == 1  # pytest.raises(E)\n\n@pytest.mark.skip(reason="r")\ndef test_b():\n    with pytest.raises(E):\n        f()\n',
			{ tests: 2, assertions: 2, skips: 1, unconditional: 1 },
		],
		[
			'Rust',
			'#[test]\nfn a() { assert_eq!(1, 1); } // assert!(x)\n#[tokio::test]\n#[ignore]\nasync fn b() { assert!(ok); }\n',
			{ tests: 2, assertions: 2, skips: 1, unconditional: 1 },
		],
		[
			'C++',
			'TEST_CASE("a") { CHECK(x); REQUIRE_FALSE(y); }\nTEST_CASE("b" * doctest::skip()) { CHECK_EQ(1, 1); } // CHECK(z)\n',
			{ tests: 2, assertions: 3, skips: 1 },
		],
		[
			'Scenario',
			'steps:\n  - command: todo-create\n    expect:\n      success: true\n  - description: x\n    command: todo-list\n# command: not-a-step\n',
			{ tests: 2, assertions: 1, skips: 0 },
		],
	];
	for (const [name, text, expected] of cases)
		assert.deepEqual(language(name).measure(text), expected, name);
	assert.ok(language('Python').owns('tests/test_lane.py', []));
	assert.ok(language('C++').owns('packages/cpp/tests/batch_test.cpp', []));
	assert.ok(!language('C++').owns('packages/cpp/src/batch.cpp', []));
	assert.ok(language('Rust').holds(['#[cfg(test)]\nmod t { #[test] fn a() {} }']));
	assert.ok(!language('Rust').holds(['fn a() {}']));
	assert.ok(language('Scenario').owns('docs/x/scenarios/01-a.scenario.yaml', []));
});

/** A repository with `files` committed on main, then `branch` applied (null deletes) uncommitted. */
function history(files, branch) {
	const root = fixture(files);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
	);
	const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' });
	const commit = (message) =>
		git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', message);
	git('add', '-A');
	commit('base');
	git('branch', '-M', 'main');
	git('switch', '-qc', 'work');
	for (const [path, text] of Object.entries(branch)) {
		if (text === null) rmSync(join(root, path));
		else {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), text);
		}
	}
	return { root, git, commit };
}

const SUITE = "it('a', () => { expect(1).toBe(1); });\nit('b', () => { expect(2).toBe(2); });\n";

test('test changes: reports a branch against its merge base, uncommitted edits included', () => {
	const { root } = history(
		{
			'src/gone.test.ts': SUITE,
			'src/shrunk.test.ts': SUITE,
			'src/kept.test.ts': SUITE,
			'src/__snapshots__/kept.test.ts.snap': 'exports[`a`] = `1`;\n',
			'vitest.config.ts': 'export default { test: { coverage: { thresholds: { lines: 90 } } } };\n',
			'src/app.ts': 'export const a = 1;\n',
		},
		{
			'src/gone.test.ts': null,
			'src/shrunk.test.ts': "it('a', () => { expect(1).toBe(1); });\n",
			'src/kept.test.ts': `${SUITE}it('c', () => { expect(3).toBe(3); });\n`,
			'src/__snapshots__/kept.test.ts.snap': 'exports[`a`] = `2`;\n',
			'vitest.config.ts': 'export default { test: { coverage: { thresholds: { lines: 60 } } } };\n',
			'src/app.ts': 'export const a = 2;\n',
			'src/new.test.ts': "it.skip('new', () => {});\n",
		}
	);
	const result = run('report-test-changes.mjs', root, '--base', 'main', '--json');
	assert.equal(result.status, 0, result.stderr);
	const report = JSON.parse(result.stdout);
	assert.equal(report.head, 'working tree');
	assert.deepEqual(report.findings.map(({ file, kind }) => `${kind} ${file}`).sort(), [
		'config-changed vitest.config.ts',
		'deleted-file src/gone.test.ts',
		'fewer-assertions src/shrunk.test.ts',
		'fewer-tests src/shrunk.test.ts',
		'snapshot-changed src/__snapshots__/kept.test.ts.snap',
	]);
	const changed = report.findings.find((finding) => finding.kind === 'config-changed');
	assert.match(changed.lines[0].text, /lines: 90/);
	assert.deepEqual(report.totals.JavaScript, {
		files: 3,
		before: { tests: 6, assertions: 6, skips: 0 },
		after: { tests: 4, assertions: 4, skips: 0 },
	});
	const markdown = run('report-test-changes.mjs', root, '--base', 'main');
	assert.match(
		markdown.stdout,
		/\*\*Fewer tests\*\* `src\/shrunk\.test\.ts`: tests 2 → 1\n {2}- 2: `it\('b'/
	);
});

test('test changes: compares a renamed file with its old self, and a commit range with --head', () => {
	const big = `${SUITE}it('c', () => { expect(3).toBe(3); });\nit('d', () => { expect(4).toBe(4); });\n`;
	const { root, git, commit } = history({ 'src/old.test.ts': big }, {});
	git('mv', 'src/old.test.ts', 'src/new.test.ts');
	writeFileSync(join(root, 'src/new.test.ts'), big.replace("it('d'", "it.skip('d'"));
	writeFileSync(join(root, 'src/added.test.ts'), SUITE); // a new file only adds
	git('add', '-A');
	commit('rename');
	writeFileSync(join(root, 'src/new.test.ts'), ''); // uncommitted, so --head must ignore it
	const result = run('report-test-changes.mjs', root, '--base', 'main', '--head', 'work', '--json');
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(
		JSON.parse(result.stdout).findings.map(({ file, kind }) => `${kind} ${file}`),
		['skip-added src/old.test.ts → src/new.test.ts']
	);
});

test('test changes: weighs added tests against added source, and lists each new test file', () => {
	const lines = (count, text) => `${text}\n`.repeat(count);
	const { root, git, commit } = history(
		{
			'src/app.ts': 'export const a = 1;\n',
			'src/app.test.ts': SUITE,
			'src/old-name.test.ts': SUITE,
			'crate/src/lib.rs': 'pub fn a() {}\n#[test]\nfn t() { assert!(true); }\n',
			'crate/src/plain.rs': 'pub fn b() {}\n',
		},
		{
			// Three source lines, against a ten-line new test file and two lines in an old one.
			'src/app.ts': `export const a = 1;\n${lines(3, 'export const b = 2;')}`,
			'src/app.test.ts': `${SUITE}${lines(2, "it('c', () => { expect(3).toBe(3); });")}`,
			'src/new.test.ts': lines(10, "it('n', () => { expect(1).toBe(1); });"),
			// A helper under a test folder is no test file, and weighs as test lines.
			'src/__mocks__/client.ts': lines(4, 'export const mock = 1;'),
			'src/types.d.ts': lines(5, 'export type T = string;'),
			'docs/notes.md': lines(6, 'text'),
			// Rust: a file holding source and tests is neither side alone.
			'crate/src/lib.rs': `pub fn a() {}\n#[test]\nfn t() { assert!(true); }\n${lines(7, '// more')}`,
			'crate/src/plain.rs': `pub fn b() {}\n${lines(2, 'pub fn c() {}')}`,
			'crate/tests/it.rs': lines(3, '#[test]\nfn i() { assert!(true); }'),
			// A new source file with inline tests is no new test file; a `tests.rs` module is one.
			'crate/src/parser.rs': `pub fn p() {}\n#[test]\nfn t() { assert!(true); }\n`,
			'crate/src/net/tests.rs': lines(2, '#[test]\nfn n() { assert!(true); }'),
			'flows/a.scenario.yaml': 'steps:\n  - command: a\n    expect: {}\n',
			// A package named `testing` ships source; a `testing` folder inside `src` holds helpers.
			'packages/testing/src/assertions.ts': lines(2, 'export const assertOk = 1;'),
			'src/testing/helpers.ts': lines(1, 'export const helper = 1;'),
		}
	);
	git('mv', 'src/old-name.test.ts', 'src/new-name.test.ts');
	// A renamed file's added line is counted under its new name.
	writeFileSync(join(root, 'src/new-name.test.ts'), `${SUITE}it('r', () => {});\n`);
	git('add', '-A');
	commit('work');
	const report = reportTestChanges({ root, base: 'main', head: 'work' });
	const { added, findings } = report;
	assert.deepEqual(findings, []);
	assert.deepEqual(added.languages, {
		JavaScript: { testLines: 18, sourceLines: 5, ratio: 3.6 },
		Rust: { testLines: 10, sourceLines: 2, mixedLines: 10, ratio: 5 },
		Scenario: { testLines: 3, sourceLines: 0, ratio: null },
	});
	// A renamed test file is not new, and neither is a helper.
	assert.deepEqual(
		added.newTestFiles.sort((a, b) => a.file.localeCompare(b.file)),
		[
			{ file: 'crate/src/net/tests.rs', language: 'Rust', lines: 4 },
			{ file: 'crate/tests/it.rs', language: 'Rust', lines: 6 },
			{ file: 'flows/a.scenario.yaml', language: 'Scenario', lines: 3 },
			{ file: 'src/new.test.ts', language: 'JavaScript', lines: 10 },
		]
	);
	const markdown = `${formatReport(report)}\n`;
	assert.match(markdown, /Nothing found: .*\n\n### Added tests\n/);
	assert.match(markdown, /- JavaScript: 18 test lines, 5 source lines \(3\.6 to 1\)\n/);
	assert.match(
		markdown,
		/- Rust: 10 test lines, 2 source lines \(5 to 1\), 10 lines in files that hold both\n/
	);
	assert.match(markdown, /- Scenario: 3 test lines, 0 source lines\n/);
	assert.match(markdown, /New test files:\n\n(?:- `[^`]+` \(\d+ lines\)\n?){4}$/);
	assert.match(markdown, /- `src\/new\.test\.ts` \(10 lines\)/);
});

test('test changes: the added-tests section follows the findings, and is absent when no code changed', () => {
	const { root, git, commit } = history(
		{ 'src/a.test.ts': SUITE, 'README.md': 'a\n' },
		{ 'src/a.test.ts': "it('a', () => { expect(1).toBe(1); });\n", 'src/a.ts': 'export {};\n' }
	);
	git('add', '-A');
	commit('work');
	const lost = `${formatReport(reportTestChanges({ root, base: 'main', head: 'work' }))}\n`;
	assert.match(
		lost,
		/Each item needs a stated reason[^\n]*\n\n### Added tests\n\n[^\n]+\n\n- JavaScript: 0 test lines, 1 source line \(0 to 1\)\n$/
	);
	assert.deepEqual(formatAddedTestsSection({ languages: {}, newTestFiles: [] }), []);
	// An empty new test file adds no line, and is still listed.
	const empty = weighAddedTests(
		[{ added: 0, to: 'src/empty.test.ts' }],
		new Map([['src/empty.test.ts', 'JavaScript']]),
		new Set(['src/empty.test.ts'])
	);
	assert.match(formatAddedTestsSection(empty).join('\n'), /`src\/empty\.test\.ts` \(0 lines\)/);
	assert.deepEqual(weighAddedTests([{ added: 9, to: 'README.md' }], new Map(), new Set()), {
		languages: {},
		newTestFiles: [],
	});
});

test('test changes: says so when nothing was lost, and fails clearly on a missing base', () => {
	const { root } = history(
		{ 'src/a.test.ts': SUITE },
		{ 'src/a.test.ts': `${SUITE}it('c', () => {});\n` }
	);
	const clean = run('report-test-changes.mjs', root, '--base', 'main');
	assert.equal(clean.status, 0, clean.stderr);
	assert.match(clean.stdout, /Nothing found: no test file deleted, .* \(1 test file compared\)/);
	const missing = run('report-test-changes.mjs', root, '--base', 'origin/nowhere');
	assert.equal(missing.status, 2);
	assert.match(missing.stderr, /Cannot find a merge base .* Fetch the base/);
});

test('test changes: reads from the merge base, nets a move into a new file, and takes literal paths', () => {
	const { root, git, commit } = history(
		{
			'src/both.test.ts': SUITE,
			'app/[id]/page.test.ts': SUITE,
			'app/i/page.test.ts': SUITE,
			'src/__snapshots__/a.snap': 'exports[`a`] = `1`;\n',
			'playwright.config.ts': 'export default { retries: 0 };\n',
			'src/__snapshots__/b.snap': 'exports[`b`] = `\n---\nkept\n`;\n',
		},
		{}
	);
	// Main adds a test after the branch starts: diffed from main itself, it would read as
	// the branch deleting it.
	git('switch', '-q', 'main');
	writeFileSync(join(root, 'src/main-new.test.ts'), SUITE);
	git('add', '-A');
	commit('main moves on');
	git('switch', '-q', 'work');
	// The branch moves test 'b' into a new file and edits only the bracketed path's file.
	writeFileSync(join(root, 'src/both.test.ts'), "it('a', () => { expect(1).toBe(1); });\n");
	writeFileSync(join(root, 'src/moved.test.ts'), "it('b', () => { expect(2).toBe(2); });\n");
	writeFileSync(join(root, 'src/born-skipped.test.ts'), "it.skip('c', () => {});\n");
	// A new file with only a conditional skip runs where it can; a new conftest can drop tests.
	mkdirSync(join(root, 'py'));
	writeFileSync(
		join(root, 'py/test_opt.py'),
		'yaml = pytest.importorskip("yaml")\n\ndef test_a():\n    assert yaml\n'
	);
	writeFileSync(join(root, 'py/conftest.py'), 'collect_ignore_glob = ["test_*.py"]\n');
	writeFileSync(join(root, 'app/[id]/page.test.ts'), "it('a', () => { expect(1).toBe(1); });\n");
	// Read as a glob, `app/[id]` would also match this file and quote its removed line.
	writeFileSync(join(root, 'app/i/page.test.ts'), SUITE.replace("it('b'", "it('b2'"));
	writeFileSync(
		join(root, 'src/__snapshots__/a.snap'),
		'exports[`a`] = `1`;\nexports[`b`] = `2`;\n'
	);
	writeFileSync(join(root, 'playwright.config.ts'), 'export default { retries: 3 };\n');
	// A removed `---` line is content, not a diff header.
	writeFileSync(join(root, 'src/__snapshots__/b.snap'), 'exports[`b`] = `\nkept\n`;\n');
	git('add', '-A');
	commit('work');
	const report = reportTestChanges({ root, base: 'main', head: 'work' });
	assert.deepEqual(report.findings.map(({ file, kind }) => `${kind} ${file}`).sort(), [
		'config-changed playwright.config.ts',
		'config-changed py/conftest.py',
		'fewer-assertions app/[id]/page.test.ts',
		'fewer-assertions src/both.test.ts',
		'fewer-tests app/[id]/page.test.ts',
		'fewer-tests src/both.test.ts',
		'skip-added src/born-skipped.test.ts',
		'snapshot-changed src/__snapshots__/b.snap',
	]);
	// Only the bracketed file's own line is quoted, not app/i's.
	const bracket = report.findings.find((finding) => finding.file === 'app/[id]/page.test.ts');
	assert.deepEqual(bracket.lines, [{ line: 2, text: "it('b', () => { expect(2).toBe(2); });" }]);
	// The new file enters the totals, so the move nets out: only app/[id]'s test is gone.
	assert.deepEqual(report.totals.JavaScript, {
		files: 5,
		before: { tests: 6, assertions: 6, skips: 0 },
		after: { tests: 6, assertions: 5, skips: 1 },
	});
	const snapshot = report.findings.find((finding) => finding.kind === 'snapshot-changed');
	assert.equal(snapshot.detail, '1 lines removed, 0 added');
	const configs = report.findings.filter((finding) => finding.kind === 'config-changed');
	assert.deepEqual(
		configs.map(({ detail, lines }) => [detail, lines[0].text]),
		[
			['1 lines removed, 1 added', 'export default { retries: 0 };'],
			['new, 1 lines', 'collect_ignore_glob = ["test_*.py"]'],
		]
	);
});

// check-test-discovery.mjs

const discoveryPolicy = (body = {}) => JSON.stringify({ unrun: [], ...body });

test('test discovery: parses arrow-function vitest configs, arrow properties inside defineConfig, projects, coverage nesting and globs', () => {
	const arrow = parseVitestConfig(`
		export default defineConfig(({ mode }) => ({
			test: {
				include: ['src/**/*.test.ts'],
				coverage: { include: ['src/**/*.ts'], exclude: ['src/**/*.test.ts'] },
			},
		}));
	`);
	assert.deepEqual(arrow.include, ['src/**/*.test.ts']);
	assert.deepEqual(arrow.exclude, []);

	// An arrow callback inside a config property must not derail findDefaultObject.
	const withInnerArrow = parseVitestConfig(`
		export default defineConfig({
			test: {
				include: ['src/**/*.test.ts'],
				exclude: ['src/e2e/**'],
				onConsoleLog: () => false,
			},
		});
	`);
	assert.deepEqual(withInnerArrow.include, ['src/**/*.test.ts']);
	assert.deepEqual(withInnerArrow.exclude, ['src/e2e/**']);

	const withProjects = parseVitestConfig(`
		export default defineConfig({
			test: {
				projects: [
					{ test: { root: 'web', include: ['tests/**/*.spec.ts'] } },
				],
			},
		});
	`);
	assert.equal(withProjects.projects.length, 1);
	assert.deepEqual(withProjects.projects[0].include, ['tests/**/*.spec.ts']);

	// Comments immediately preceding unquoted or quoted property keys must not drop the key.
	const withCommentedKeys = parseVitestConfig(`
		export default defineConfig({
			test: {
				// Primary browser specs
				'include': ['test/browser/**/*.test.ts'],
				// Walk tests run in their own job
				exclude: ['test/browser/documents/walk.test.ts'],
				/* Optional setup files */
				root: '.',
			},
		});
	`);
	assert.deepEqual(withCommentedKeys.include, ['test/browser/**/*.test.ts']);
	assert.deepEqual(withCommentedKeys.exclude, ['test/browser/documents/walk.test.ts']);

	assert.ok(globToRegExp('src/**/*.test.?(c|m)[jt]s').test('src/a/b.test.mts'));
	assert.ok(!globToRegExp('src/**/*.test.ts').test('src/a/b.spec.ts'));
});

test('test discovery: passes a clean polyglot fixture and catches planted orphans across all four languages', () => {
	const baseFiles = {
		'scripts/policy/test-discovery.json': discoveryPolicy(),
		'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
		'package.json': '{"name":"root","scripts":{"test:tooling":"node scripts/run.mjs"}}\n',
		'lefthook.yml':
			'check:\n  commands:\n    test:\n      run: pnpm -r test\n    tooling:\n      run: pnpm test:tooling\n',
		'.github/workflows/ci.yml': [
			'on: pull_request',
			'jobs:',
			'  test:',
			'    steps:',
			'      - run: pnpm check',
			'      - working-directory: py',
			'        run: uv run pytest -q',
			'      - working-directory: cpp',
			'        run: ctest --preset dev',
			'      - working-directory: rust',
			'        run: cargo test',
		].join('\n'),
		'packages/a/package.json': '{"name":"pkg-a","scripts":{"test":"vitest run"}}\n',
		'packages/a/vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
		'packages/a/src/ok.test.ts': "it('ok', () => {});\n",
		'scripts/run.mjs': "spawn('node', ['--test', 'scripts/tool.test.mjs']);\n",
		'scripts/tool.test.mjs': `${'import'} './helper.test.mjs';\n`,
		'scripts/helper.test.mjs': "test('h', () => {});\n",
		'py/pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
		'py/tests/test_ok.py': 'def test_ok():\n    assert True\n',
		'cpp/CMakeLists.txt': 'add_executable(t tests/ok_test.cpp)\nadd_test(NAME t COMMAND t)\n',
		'cpp/tests/ok_test.cpp': 'TEST_CASE("ok") {}\n',
		'rust/Cargo.toml': '[package]\nname = "demo"\n',
		'rust/src/lib.rs': '#[test]\nfn unit() {}\n',
		'rust/tests/int.rs': 'mod common;\n#[test]\nfn ok() {}\n',
		'rust/tests/common/mod.rs': 'pub fn helper() {}\n',
	};

	// Clean control passes.
	const clean = run('check-test-discovery.mjs', fixture(baseFiles));
	assert.equal(clean.status, 0, clean.stderr);
	assert.match(clean.stdout, /Test discovery check passed: 8 test files \(8 claimed/);

	// Plant one orphan in every language (including one level deeper).
	const planted = run(
		'check-test-discovery.mjs',
		fixture({
			...baseFiles,
			'packages/a/src/nested/deep/orphan.spec.ts': "it('lost', () => {});\n",
			'scripts/unlisted.test.mjs': "test('lost', () => {});\n",
			'py/extra/test_orphan.py': 'def test_lost():\n    assert True\n',
			'cpp/tests/orphan_test.cpp': 'TEST_CASE("lost") {}\n',
			'rust/tests/nested/orphan.rs': '#[test]\nfn lost() {}\n',
		})
	);
	assert.equal(planted.status, 1);
	assert.match(
		planted.stderr,
		/packages\/a\/src\/nested\/deep\/orphan\.spec\.ts \(JavaScript\): not claimed/
	);
	assert.match(planted.stderr, /scripts\/unlisted\.test\.mjs \(JavaScript\): not claimed/);
	assert.match(planted.stderr, /py\/extra\/test_orphan\.py \(Python\): not claimed/);
	assert.match(planted.stderr, /cpp\/tests\/orphan_test\.cpp \(C\+\+\): not claimed/);
	assert.match(planted.stderr, /rust\/tests\/nested\/orphan\.rs \(Rust\): not claimed/);
});

test('test discovery: catches packages and crates not started by CI, --ignore exclusions, and --lib-only cargo', () => {
	const result = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy(),
			'.github/workflows/ci.yml': [
				'on: pull_request',
				'jobs:',
				'  test:',
				'    steps:',
				'      - working-directory: py-run',
				'        run: pytest tests/ --ignore=tests/integration',
				'      - working-directory: crate-lib',
				'        run: cargo test --lib',
			].join('\n'),
			'py-run/tests/test_core.py': 'def test_ok(): pass\n',
			'py-run/tests/integration/test_ignored.py': 'def test_ig(): pass\n',
			// Exact #1359 / #1793 class: package has pyproject.toml + tests, but no workflow runs it.
			'py-unrun/pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
			'py-unrun/tests/test_never_run.py': 'def test_x(): pass\n',
			// Cargo --lib runs src/ unit tests, NOT tests/*.rs integration tests.
			'crate-lib/Cargo.toml': '[package]\nname = "crate-lib"\n',
			'crate-lib/src/lib.rs': '#[test]\nfn u() {}\n',
			'crate-lib/tests/int_unrun.rs': '#[test]\nfn i() {}\n',
			// JS package outside workspace with no workflow running it.
			'unwired/package.json': '{"name":"unwired","scripts":{"test":"vitest run"}}\n',
			'unwired/vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
			'unwired/src/never.test.ts': "it('x', () => {});\n",
		}),
	});
	const output = result.issues.join('\n');
	assert.notEqual(result.issues.length, 0);
	assert.match(output, /py-run\/tests\/integration\/test_ignored\.py \(Python\): not claimed/);
	assert.match(output, /py-unrun\/tests\/test_never_run\.py \(Python\): not claimed/);
	assert.match(output, /crate-lib\/tests\/int_unrun\.rs \(Rust\): not claimed/);
	assert.match(output, /unwired\/src\/never\.test\.ts \(JavaScript\): not claimed/);
});

test('test discovery: an untracked file neither keeps a runner alive nor an exemption current, but is still checked (#3168)', () => {
	const root = fixture(
		{
			'scripts/policy/test-discovery.json': discoveryPolicy({
				unrun: [
					{
						path: 'later/kept.test.ts',
						owner: 'maintainer',
						reason: 'kept out of every runner until the later suite lands',
						issue: '#3168',
					},
				],
			}),
			'package.json': '{"scripts":{"test":"node --test tools/a.test.mjs"}}\n',
			'vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
			'tools/a.test.mjs': "test('a', () => {});\n",
		},
		{
			'src/new.test.ts': "it('new', () => {});\n",
			'later/kept.test.ts': "it('kept', () => {});\n",
			'stray/unrun.test.mjs': "test('stray', () => {});\n",
		}
	);
	const result = checkTestDiscovery({ root });
	const output = result.issues.join('\n');
	assert.notEqual(result.issues.length, 0);
	assert.match(
		output,
		/vitest\.config\.ts: active test runner matched no tracked test file \(it matches only untracked file src\/new\.test\.ts/
	);
	assert.match(
		output,
		/unrun entry "later\/kept\.test\.ts" matches no tracked test file \(it matches only untracked file later\/kept\.test\.ts/
	);
	// A new test is still checked before `git add`.
	assert.match(output, /stray\/unrun\.test\.mjs \(JavaScript\): not claimed/);
	assert.doesNotMatch(output, /node --test.*matched no tracked/);
});

/** A committed suite with one committed test no runner claims, `orphan`, and untracked `extra`. */
function untrackedClaim(orphan, extra) {
	return checkTestDiscovery({
		root: fixture(
			{
				'scripts/policy/test-discovery.json': discoveryPolicy(),
				'package.json': '{"scripts":{"test":"node --test tools"}}\n',
				'.github/workflows/ci.yml': [
					'on: pull_request',
					'jobs:',
					'  test:',
					'    steps:',
					'      - run: pnpm test',
					'      - working-directory: rust',
					'        run: cargo test',
				].join('\n'),
				'tools/a.test.mjs': "test('a', () => {});\n",
				'rust/Cargo.toml': '[package]\nname = "demo"\n',
				'rust/src/lib.rs': '#[test]\nfn unit() {}\n',
				...orphan,
			},
			extra
		),
	});
}

test('test discovery: an untracked Rust entry cannot claim a committed test through a `mod` (#3168)', () => {
	const result = untrackedClaim(
		{ 'rust/tests/it/orphan.rs': '#[test]\nfn lost() {}\n' },
		{ 'rust/tests/it/main.rs': 'mod orphan;\n' }
	);
	const output = result.issues.join('\n');
	assert.notEqual(result.issues.length, 0);
	assert.match(output, /rust\/tests\/it\/orphan\.rs \(Rust\): not claimed/);
	assert.doesNotMatch(output, /rust\/tests\/it\/main\.rs/);
});

test('test discovery: an untracked test cannot claim a committed test through an import (#3168)', () => {
	const result = untrackedClaim(
		{ 'orphan/committed.test.mjs': "test('orphan', () => {});\n" },
		{ 'tools/new.test.mjs': `${'import'} '../orphan/committed.test.mjs';\n` }
	);
	assert.notEqual(result.issues.length, 0);
	assert.match(
		result.issues.join('\n'),
		/orphan\/committed\.test\.mjs \(JavaScript\): not claimed/
	);
});

test('test discovery: an untracked workflow switches no runner on for a committed test (#3168)', () => {
	const result = untrackedClaim(
		{
			'src/b.test.ts': "it('b', () => {});\n",
			'vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
		},
		{
			'.github/workflows/extra.yml': [
				'on: pull_request',
				'jobs:',
				'  test:',
				'    steps:',
				'      - run: npx vitest run',
			].join('\n'),
		}
	);
	assert.notEqual(result.issues.length, 0);
	assert.match(result.issues.join('\n'), /src\/b\.test\.ts \(JavaScript\): not claimed/);
});

test('test discovery: an untracked runner that matches nothing is still reported dead before `git add` (#3168)', () => {
	const result = untrackedClaim(
		{},
		{
			'vitest.config.ts': config("\t\tinclude: ['nothing/**/*.test.ts'],"),
			'.github/workflows/extra.yml':
				'on: pull_request\njobs:\n  test:\n    steps:\n      - run: npx vitest run\n',
		}
	);
	assert.notEqual(result.issues.length, 0);
	assert.match(
		result.issues.join('\n'),
		/vitest\.config\.ts: active test runner matched no tracked test file/
	);
});

test('test discovery: reconciles both ways — fails on dead runners, unwired custom drivers, and stale or recovered exemptions', () => {
	// 1. Active runner matching 0 test files fails (reverse reconciliation).
	const deadRunner = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy(),
			'vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
			'vitest.dead.config.ts': config("\t\tinclude: ['missing/**/*.test.ts'],"),
			'src/a.test.ts': "it('a', () => {});\n",
		}),
	});
	assert.notEqual(deadRunner.issues.length, 0);
	assert.match(
		deadRunner.issues.join('\n'),
		/vitest\.dead\.config\.ts: active test runner matched no tracked test file/
	);

	// 2. Valid `unrun` exemption passes; recovered exemption fails; stale exemption fails.
	const entry = {
		path: 'orphan/lost.test.ts',
		owner: 'maintainer',
		reason: 'Tracked for wiring into the browser suite once runner lands',
		issue: '#99',
	};
	const exempted = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy({ unrun: [entry] }),
			'vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
			'src/a.test.ts': "it('a', () => {});\n",
			'orphan/lost.test.ts': "it('lost', () => {});\n",
		}),
	});
	assert.deepEqual(exempted.issues, []);
	assert.equal(exempted.exempted, 1);

	const policyRoot = fixture({
		'scripts/policy/test-discovery.json': discoveryPolicy({
			unrun: [{ ...entry, path: 'src/a.test.ts' }],
		}),
		'vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
		'src/a.test.ts': "it('a', () => {});\n",
	});
	const recovered = checkTestDiscovery({ root: policyRoot });
	assert.notEqual(recovered.issues.length, 0);
	assert.match(recovered.issues.join('\n'), /already claimed by vitest\.config\.ts/);

	writeFileSync(
		join(policyRoot, 'scripts/policy/test-discovery.json'),
		discoveryPolicy({ unrun: [entry] })
	);
	const stale = checkTestDiscovery({ root: policyRoot });
	assert.notEqual(stale.issues.length, 0);
	assert.match(stale.issues.join('\n'), /matches no tracked test file/);

	// 3. Custom runner script in policy must be invoked by CI when workflows exist.
	const unwiredDriver = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy({
				runners: [{ script: 'scripts/driver.py', include: ['pkg/tests/**'] }],
			}),
			'.github/workflows/ci.yml':
				'on: pull_request\njobs:\n  ci:\n    steps:\n      - run: vitest run\n',
			'vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
			'src/a.test.ts': "it('a', () => {});\n",
			'scripts/driver.py': 'print("run")\n',
			'pkg/tests/test_a.py': 'def test_a(): pass\n',
		}),
	});
	assert.notEqual(unwiredDriver.issues.length, 0);
	assert.match(
		unwiredDriver.issues.join('\n'),
		/runner script scripts\/driver\.py is not invoked by any workflow or hook/
	);
});

test('test discovery: fails on missing register, empty suite, malformed entries, and respects excludes and Playwright', () => {
	const missing = checkTestDiscovery({
		root: fixture({ 'vitest.config.ts': config(''), 'src/a.test.ts': "it('a', () => {});\n" }),
	});
	assert.notEqual(missing.issues.length, 0);
	assert.match(missing.issues.join('\n'), /scripts\/policy\/test-discovery\.json is missing/);

	const empty = checkTestDiscovery({
		root: fixture({ 'scripts/policy/test-discovery.json': discoveryPolicy(), 'src/app.ts': '' }),
	});
	assert.notEqual(empty.issues.length, 0);
	assert.match(empty.issues.join('\n'), /found no test file/);

	// Vitest exclude via const spread hides a test unless another runner claims it.
	const excluded = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy(),
			'vitest.config.ts': [
				"const browser = ['src/b.test.ts'];",
				"export default defineConfig({ test: { include: ['src/**/*.test.ts'], exclude: [...browser] } });",
			].join('\n'),
			'src/a.test.ts': "it('a', () => {});\n",
			'src/b.test.ts': "it('b', () => {});\n",
		}),
	});
	assert.notEqual(excluded.issues.length, 0);
	assert.match(excluded.issues.join('\n'), /src\/b\.test\.ts \(JavaScript\): not claimed/);

	// Playwright testDir + testMatch catches files outside testMatch.
	const pw = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy(),
			'playwright.config.ts':
				'export default defineConfig({ testDir: ".", testMatch: "**/*.pw.spec.ts" });\n',
			'src/a.pw.spec.ts': "test('a', () => {});\n",
			'src/orphan.spec.ts': "test('b', () => {});\n",
		}),
	});
	const pwOut = pw.issues.join('\n');
	assert.notEqual(pw.issues.length, 0);
	assert.match(pwOut, /src\/orphan\.spec\.ts \(JavaScript\): not claimed/);
	assert.doesNotMatch(pwOut, /src\/a\.pw\.spec\.ts/);

	// Malformed unrun and runner entries (short reason, root path ".", missing include) fail loudly.
	const malformed = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': JSON.stringify({
				runners: [{ script: 'scripts/run.py', include: [] }],
				unrun: [
					{ path: 'src/a.test.ts', owner: 'm', reason: 'too short', issue: '#1' },
					{
						path: './',
						owner: 'maintainer',
						reason: 'Root path must be rejected so it cannot exempt everything',
						issue: '#2',
					},
				],
			}),
			'vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
			'src/a.test.ts': "it('a', () => {});\n",
		}),
	});
	const malOut = malformed.issues.join('\n');
	assert.notEqual(malformed.issues.length, 0);
	assert.match(malOut, /malformed runner entry/);
	assert.match(malOut, /malformed unrun entry/);
	assert.match(malOut, /normalizes to the repository root/);
});

test('test discovery: enforces explicit --config, portable Lefthook hooks, Jest, node --test, custom runners and report-test-changes', () => {
	// 1. Missing explicit --config fails instead of falling back to catch-all defaults.
	const badConfig = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy(),
			'package.json':
				'{"name":"app","scripts":{"test":"vitest run --config vitest.typo.config.ts"}}\n',
			'src/a.test.ts': "it('a', () => {});\n",
		}),
	});
	assert.notEqual(badConfig.issues.length, 0);
	assert.match(
		badConfig.issues.join('\n'),
		/vitest\.typo\.config\.ts: explicit vitest --config file is not listed by git/
	);

	// 2. Portable Lefthook `pre-push:` hook activates tests; removing test from `check:` makes `pnpm check` fail.
	const prePushHook = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy(),
			'lefthook.yml':
				'pre-push:\n  commands:\n    unit:\n      root: web/\n      run: pnpm vitest run\n',
			'web/vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
			'web/src/a.test.ts': "it('a', () => {});\n",
		}),
	});
	assert.deepEqual(prePushHook.issues, []);

	const checkWithoutTest = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy(),
			'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
			'package.json': '{"name":"root","scripts":{"check":"lefthook run check"}}\n',
			'lefthook.yml': 'check:\n  commands:\n    lint:\n      run: biome check .\n',
			'.github/workflows/ci.yml':
				'on: pull_request\njobs:\n  ci:\n    steps:\n      - run: pnpm check\n',
			'packages/a/package.json': '{"name":"a","scripts":{"test":"vitest run"}}\n',
			'packages/a/vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
			'packages/a/src/a.test.ts': "it('a', () => {});\n",
		}),
	});
	assert.notEqual(checkWithoutTest.issues.length, 0);
	assert.match(
		checkWithoutTest.issues.join('\n'),
		/packages\/a\/src\/a\.test\.ts \(JavaScript\): not claimed/
	);

	// 3. Jest config + direct `node --test` (directory, exact file, and dead target) + wired/dead custom driver.
	const jestAndNode = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy({
				runners: [{ script: 'scripts/py_driver.py', include: ['py/pkg/*/tests/**'] }],
			}),
			'.github/workflows/ci.yml': [
				'on: pull_request',
				'jobs:',
				'  all:',
				'    steps:',
				'      - run: jest',
				'        working-directory: web',
				'      - run: node --test tools/',
				'      - run: python scripts/py_driver.py',
			].join('\n'),
			'web/jest.config.js': 'module.exports = { testMatch: ["**/__tests__/**/*.test.ts"] };\n',
			'web/__tests__/ok.test.ts': "test('ok', () => {});\n",
			'tools/a.test.mjs': "test('t', () => {});\n",
			'scripts/py_driver.py': 'print("ok")\n',
			'py/pkg/one/tests/test_one.py': 'def test_one(): pass\n',
		}),
	});
	assert.deepEqual(jestAndNode.issues, []);

	const deadNodeTest = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy({
				runners: [{ script: 'scripts/dead_driver.py', include: ['py/missing/**'] }],
			}),
			'.github/workflows/ci.yml': [
				'on: pull_request',
				'jobs:',
				'  all:',
				'    steps:',
				'      - run: node --test tools/ok.test.mjs',
				'      - run: node --test tools/deleted.test.mjs',
				'      - run: python scripts/dead_driver.py',
			].join('\n'),
			'tools/ok.test.mjs': "test('t', () => {});\n",
			'scripts/dead_driver.py': 'print("dead")\n',
		}),
	});
	const deadOut = deadNodeTest.issues.join('\n');
	assert.notEqual(deadNodeTest.issues.length, 0);
	assert.match(
		deadOut,
		/node --test \(\. tools\/deleted\.test\.mjs\): active test runner matched no tracked test file/
	);
	assert.match(
		deadOut,
		/scripts\/dead_driver\.py: active test runner matched no tracked test file/
	);

	// 4. report-test-changes.mjs flags edits to scripts/policy/test-discovery.json.
	const { root } = history(
		{ 'scripts/policy/test-discovery.json': discoveryPolicy() },
		{
			'scripts/policy/test-discovery.json': discoveryPolicy({
				unrun: [
					{
						path: 'orphan/x.test.ts',
						owner: 'maintainer',
						reason: 'Temporary exemption while runner is being wired up',
						issue: '#10',
					},
				],
			}),
		}
	);
	const report = reportTestChanges({ root, base: 'main' });
	assert.deepEqual(
		report.findings.map(({ file, kind }) => `${kind} ${file}`),
		['config-changed scripts/policy/test-discovery.json']
	);
});

// check-test-discovery.mjs: Vitest list mode (#2928)

/**
 * A stand-in for the repository's installed Vitest: lists the `vitest-listing.json` beside the
 * config it is given (paths relative to that folder) and logs each call there.
 */
const FAKE_VITEST = `import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
const args = process.argv.slice(2);
const configPath = resolve(args[args.indexOf('--config') + 1]);
const here = dirname(configPath);
appendFileSync(resolve(here, 'vitest-calls.log'), JSON.stringify({ cwd: process.cwd(), args }) + '\\n');
const listing = JSON.parse(readFileSync(resolve(here, 'vitest-listing.json'), 'utf8'));
if (listing.exit) {
	console.error(listing.stderr);
	process.exit(listing.exit);
}
const files = listing.byConfig?.[basename(configPath)] ?? listing.files;
// A row is a path, or { file, projectName } for a config with projects. Vitest starts from the
// resolved folder and keeps a link inside it as listed, and lists only the --project selected.
const real = realpathSync(here);
const row = (item) =>
	typeof item === 'string' ? { file: resolve(real, item) } : { ...item, file: resolve(real, item.file) };
const selected = args.filter((arg) => arg.startsWith('--project=')).map((arg) => arg.slice(10));
const picked = (files ?? []).filter(
	(item) => typeof item === 'string' || !selected.length || selected.includes(item.projectName)
);
const out = listing.raw ?? JSON.stringify(picked.map(row));
const json = args.find((arg) => arg.startsWith('--json='));
if (json) writeFileSync(json.slice('--json='.length), out);
else console.log(out);
`;

/** A repository whose root Vitest config builds its projects in code, as Lushly's does. */
function computedVitestRepo({
	listing = { files: ['src/a.test.ts', 'src/b.test.ts'] },
	vitest = [{ config: 'vitest.config.ts', mode: 'list' }],
	install = true,
	extra = {},
} = {}) {
	return fixture({
		'.gitignore': 'node_modules/\nvitest-calls.log\n',
		'scripts/policy/test-discovery.json': discoveryPolicy(vitest === null ? {} : { vitest }),
		'package.json': '{"name":"root","scripts":{"test":"vitest run"}}\n',
		'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
		'.github/workflows/ci.yml': [
			'on: pull_request',
			'jobs:',
			'  test:',
			'    steps:',
			'      - run: pnpm test',
		].join('\n'),
		'vitest.config.ts': [
			"import { defineConfig } from 'vitest/config';",
			"import { projects } from './vitest.projects.mjs';",
			'export default defineConfig({ test: { projects: projects() } });',
			'',
		].join('\n'),
		'vitest.projects.mjs':
			"export const projects = () => [{ test: { include: ['src/*.test.ts'] } }];\n",
		'src/a.test.ts': "it('a', () => {});\n",
		'src/b.test.ts': "it('b', () => {});\n",
		'vitest-listing.json': JSON.stringify(listing),
		...(install
			? {
					'node_modules/vitest/package.json': '{"name":"vitest","bin":{"vitest":"./vitest.mjs"}}\n',
					'node_modules/vitest/vitest.mjs': FAKE_VITEST,
				}
			: {}),
		...extra,
	});
}

test('test discovery: list mode claims a computed config from the installed vitest, run where the runner starts', () => {
	const root = computedVitestRepo();
	const result = checkTestDiscovery({ root });
	assert.deepEqual(result.issues, []);
	assert.equal(result.files, 2);
	assert.equal(result.claimed, 2);
	assert.equal(result.runners, 1);
	const calls = readFileSync(join(root, 'vitest-calls.log'), 'utf8')
		.trim()
		.split('\n')
		.map(JSON.parse);
	assert.equal(calls.length, 1);
	assert.equal(realpathSync(calls[0].cwd), realpathSync(root));
	assert.deepEqual(calls[0].args.slice(0, 2), ['list', '--filesOnly']);
	assert.ok(calls[0].args.some((arg) => arg.startsWith('--json=')));
	const config = calls[0].args.indexOf('--config');
	assert.equal(
		realpathSync(calls[0].args[config + 1]),
		realpathSync(join(root, 'vitest.config.ts'))
	);
});

test('test discovery: with failUntracked, list mode fails a gitignored test file Vitest lists (#4551)', () => {
	const ignored = {
		'.gitignore': 'node_modules/\nvitest-calls.log\nscripts/coverage/\n',
		'scripts/coverage/probe.test.ts': "it('probe', () => {});\n",
	};
	const listing = { files: ['src/a.test.ts', 'src/b.test.ts', 'scripts/coverage/probe.test.ts'] };
	const root = computedVitestRepo({ listing, extra: ignored });
	// Control: without the option the ignored file passes, as before.
	assert.deepEqual(checkTestDiscovery({ root }).issues, []);
	writeFileSync(
		join(root, 'scripts/policy/test-discovery.json'),
		discoveryPolicy({
			vitest: [{ config: 'vitest.config.ts', mode: 'list' }],
			failUntracked: true,
		})
	);
	const strict = checkTestDiscovery({ root });
	const strictOut = strict.issues.join('\n');
	assert.notEqual(strict.issues.length, 0);
	assert.match(
		strictOut,
		/vitest\.config\.ts: Vitest lists scripts\/coverage\/probe\.test\.ts, which git does not track/
	);
	assert.doesNotMatch(strictOut, /src\/a\.test\.ts/);
});

test('test discovery: with exclusive, list mode fails a file two projects of one config collect (#4551)', () => {
	const policy = (exclusive) =>
		discoveryPolicy({ exclusive, vitest: [{ config: 'vitest.config.ts', mode: 'list' }] });
	const listing = {
		files: [
			{ file: 'src/a.test.ts', projectName: 'node' },
			{ file: 'src/b.test.ts', projectName: 'node' },
			{ file: 'src/b.test.ts', projectName: 'checks' },
		],
	};
	const root = computedVitestRepo({
		listing,
		extra: { 'scripts/policy/test-discovery.json': policy(true) },
	});
	const overlap = checkTestDiscovery({ root });
	const overlapOut = overlap.issues.join('\n');
	assert.notEqual(overlap.issues.length, 0);
	assert.match(
		overlapOut,
		/src\/b\.test\.ts \(JavaScript\): claimed by multiple active test runners \(vitest\.config\.ts \(project checks\), vitest\.config\.ts \(project node\)\)/
	);
	assert.doesNotMatch(overlapOut, /src\/a\.test\.ts/);
	// Control: one project per file, or no "exclusive", passes.
	writeFileSync(
		join(root, 'vitest-listing.json'),
		JSON.stringify({ files: listing.files.slice(0, 2) })
	);
	assert.deepEqual(checkTestDiscovery({ root }).issues, []);
	writeFileSync(join(root, 'vitest-listing.json'), JSON.stringify(listing));
	writeFileSync(join(root, 'scripts/policy/test-discovery.json'), policy(false));
	assert.deepEqual(checkTestDiscovery({ root }).issues, []);
});

test('test discovery: failUntracked reads a list-mode config through a linked root (#4551)', {
	skip: process.platform === 'win32' && 'a folder link needs privileges on Windows',
}, () => {
	const strictPolicy = discoveryPolicy({
		vitest: [{ config: 'vitest.config.ts', mode: 'list' }],
		failUntracked: true,
	});
	// Control: a tracked listing passes through a link to the root as through the root itself.
	const root = computedVitestRepo({
		extra: { 'scripts/policy/test-discovery.json': strictPolicy },
	});
	const linked = `${root}-link`;
	symlinkSync(root, linked, 'dir');
	roots.push(linked);
	assert.deepEqual(checkTestDiscovery({ root: linked }).issues, []);
	// An ignored file is still named by its path in the repository, not one outside the link.
	const ignoredRoot = computedVitestRepo({
		listing: { files: ['src/a.test.ts', 'src/b.test.ts', 'scratch/probe.test.ts'] },
		extra: {
			'.gitignore': 'node_modules/\nvitest-calls.log\nscratch/\n',
			'scratch/probe.test.ts': "it('probe', () => {});\n",
			'scripts/policy/test-discovery.json': strictPolicy,
		},
	});
	symlinkSync(ignoredRoot, `${ignoredRoot}-link`, 'dir');
	roots.push(`${ignoredRoot}-link`);
	const ignored = checkTestDiscovery({ root: `${ignoredRoot}-link` });
	assert.notEqual(ignored.issues.length, 0);
	assert.match(
		ignored.issues.join('\n'),
		/vitest\.config\.ts: Vitest lists scratch\/probe\.test\.ts, which git does not track/
	);
});

test('test discovery: failUntracked fails a file a list-mode config reaches through an untracked link (#4551)', {
	skip: process.platform === 'win32' && 'a folder link needs privileges on Windows',
}, () => {
	const root = computedVitestRepo({
		listing: { files: ['src/a.test.ts', 'src/b.test.ts', 'linked/a.test.ts'] },
		extra: {
			'scripts/policy/test-discovery.json': discoveryPolicy({
				vitest: [{ config: 'vitest.config.ts', mode: 'list' }],
				failUntracked: true,
			}),
		},
	});
	symlinkSync('src', join(root, 'linked'), 'dir');
	const result = checkTestDiscovery({ root });
	assert.notEqual(result.issues.length, 0);
	assert.match(
		result.issues.join('\n'),
		/vitest\.config\.ts: Vitest lists linked\/a\.test\.ts, which git does not track/
	);
});

test('test discovery: failUntracked names an ignored file once across invocations of a list-mode config (#4551)', () => {
	const strictPolicy = discoveryPolicy({
		vitest: [{ config: 'vitest.config.ts', mode: 'list' }],
		failUntracked: true,
	});

	// Two invocations of one config, each with its own project, list the ignored file once each.
	const twice = checkTestDiscovery({
		root: computedVitestRepo({
			listing: {
				files: [
					{ file: 'src/a.test.ts', projectName: 'node' },
					{ file: 'src/b.test.ts', projectName: 'checks' },
					{ file: 'scratch/probe.test.ts', projectName: 'node' },
					{ file: 'scratch/probe.test.ts', projectName: 'checks' },
				],
			},
			extra: {
				'.gitignore': 'node_modules/\nvitest-calls.log\nscratch/\n',
				'scratch/probe.test.ts': "it('probe', () => {});\n",
				'scripts/policy/test-discovery.json': strictPolicy,
				'.github/workflows/ci.yml': [
					'on: pull_request',
					'jobs:',
					'  test:',
					'    steps:',
					'      - run: vitest run --project node',
					'      - run: vitest run --project checks',
				].join('\n'),
			},
		}),
	});
	const twiceOut = twice.issues.join('\n');
	assert.notEqual(twice.issues.length, 0);
	assert.equal(
		twiceOut.match(/scratch\/probe\.test\.ts, which git does not track/g)?.length,
		1,
		twiceOut
	);
});

test('test discovery: with exclusive, list mode fails a collected file that is not test-named (#4551)', () => {
	const policy = discoveryPolicy({
		exclusive: true,
		vitest: [{ config: 'vitest.config.ts', mode: 'list' }],
	});
	const tested = [
		{ file: 'src/a.test.ts', projectName: 'node' },
		{ file: 'src/b.test.ts', projectName: 'node' },
	];
	const overlap = checkTestDiscovery({
		root: computedVitestRepo({
			listing: {
				files: [
					...tested,
					{ file: 'src/case.examples.js', projectName: 'node' },
					{ file: 'src/case.examples.js', projectName: 'checks' },
				],
			},
			extra: {
				'scripts/policy/test-discovery.json': policy,
				'src/case.examples.js': "it('example', () => {});\n",
			},
		}),
	});
	assert.notEqual(overlap.issues.length, 0);
	assert.match(
		overlap.issues.join('\n'),
		/src\/case\.examples\.js \(JavaScript\): collected by several projects of one Vitest config \(vitest\.config\.ts \(project checks\), vitest\.config\.ts \(project node\)\)/
	);
});

test('test discovery: with exclusive, list mode fails a file not test-named that separate --project runs both collect (#4551)', () => {
	const result = checkTestDiscovery({
		root: computedVitestRepo({
			listing: {
				files: [
					{ file: 'src/a.test.ts', projectName: 'node' },
					{ file: 'src/b.test.ts', projectName: 'checks' },
					{ file: 'src/case.examples.js', projectName: 'node' },
					{ file: 'src/case.examples.js', projectName: 'checks' },
				],
			},
			extra: {
				'scripts/policy/test-discovery.json': discoveryPolicy({
					exclusive: true,
					vitest: [{ config: 'vitest.config.ts', mode: 'list' }],
				}),
				'src/case.examples.js': "it('example', () => {});\n",
				'.github/workflows/ci.yml': [
					'on: pull_request',
					'jobs:',
					'  test:',
					'    steps:',
					'      - run: vitest run --project node',
					'      - run: vitest run --project checks',
				].join('\n'),
			},
		}),
	});
	assert.notEqual(result.issues.length, 0);
	assert.match(
		result.issues.join('\n'),
		/src\/case\.examples\.js \(JavaScript\): collected by several projects of one Vitest config \(vitest\.config\.ts \(project checks\), vitest\.config\.ts \(project node\)\)/
	);
});

test('test discovery: with exclusive, list mode counts browser instances as one project (#4551)', () => {
	const policy = discoveryPolicy({
		exclusive: true,
		vitest: [{ config: 'vitest.config.ts', mode: 'list' }],
	});
	const root = computedVitestRepo({
		listing: {
			files: [
				{ file: 'src/a.test.ts', projectName: 'web (chromium)' },
				{ file: 'src/a.test.ts', projectName: 'web (firefox)' },
				{ file: 'src/b.test.ts', projectName: 'chromium' },
				{ file: 'src/b.test.ts', projectName: 'webkit' },
			],
		},
		extra: { 'scripts/policy/test-discovery.json': policy },
	});
	// One project run in several browsers is one runner, named or not.
	assert.deepEqual(checkTestDiscovery({ root }).issues, []);
	// A browser project and a plain one still overlap.
	writeFileSync(
		join(root, 'vitest-listing.json'),
		JSON.stringify({
			files: [
				{ file: 'src/a.test.ts', projectName: 'web (chromium)' },
				{ file: 'src/a.test.ts', projectName: 'node' },
				{ file: 'src/b.test.ts', projectName: 'node' },
			],
		})
	);
	const mixed = checkTestDiscovery({ root });
	assert.notEqual(mixed.issues.length, 0);
	assert.match(
		mixed.issues.join('\n'),
		/src\/a\.test\.ts \(JavaScript\): claimed by multiple active test runners \(vitest\.config\.ts \(project node\), vitest\.config\.ts \(project web\)\)/
	);
});

test('test discovery: list mode fails a test file the listing omits, which the lexical path wrongly claims', () => {
	const root = computedVitestRepo({
		vitest: null,
		extra: { 'src/never/run.test.ts': "it('lost', () => {});\n" },
	});
	// Control: read lexically, the computed config falls back to the default include and claims it.
	assert.deepEqual(checkTestDiscovery({ root }).issues, []);
	writeFileSync(
		join(root, 'scripts/policy/test-discovery.json'),
		discoveryPolicy({ vitest: [{ config: 'vitest.config.ts', mode: 'list' }] })
	);
	const listed = checkTestDiscovery({ root });
	const listedOut = listed.issues.join('\n');
	assert.notEqual(listed.issues.length, 0);
	assert.match(listedOut, /src\/never\/run\.test\.ts \(JavaScript\): not claimed by any active/);
	assert.doesNotMatch(listedOut, /src\/a\.test\.ts/);
});

test('test discovery: list mode fails a config whose vitest lists no tracked test file', () => {
	const outside = checkTestDiscovery({
		root: computedVitestRepo({
			listing: { files: ['dist/a.test.ts', '../elsewhere/b.test.ts'] },
		}),
	});
	const out = outside.issues.join('\n');
	assert.notEqual(outside.issues.length, 0);
	assert.match(out, /vitest\.config\.ts: active test runner matched no tracked test file/);
	assert.match(out, /src\/a\.test\.ts \(JavaScript\): not claimed/);
});

test('test discovery: list mode fails loudly, never lexically, when vitest is not installed or cannot list', () => {
	const missing = checkTestDiscovery({ root: computedVitestRepo({ install: false }) });
	assert.notEqual(missing.issues.length, 0);
	assert.match(
		missing.issues.join('\n'),
		/vitest\.config\.ts: the register asks Vitest to list this config's files, but no vitest is installed[^\n]*Run `pnpm install`/
	);

	const root = computedVitestRepo({
		listing: { exit: 1, stderr: 'Cannot find module ./vitest.projects.mjs' },
	});
	const crashed = checkTestDiscovery({ root });
	assert.notEqual(crashed.issues.length, 0);
	assert.match(
		crashed.issues.join('\n'),
		/vitest\.config\.ts: `vitest list` exited 1[^\n]*Cannot find module \.\/vitest\.projects\.mjs[^\n]*Run `node node_modules\/vitest\/vitest\.mjs list --filesOnly --config vitest\.config\.ts` from \. to see why/
	);

	writeFileSync(join(root, 'vitest-listing.json'), JSON.stringify({ raw: 'not json' }));
	const garbled = checkTestDiscovery({ root });
	assert.notEqual(garbled.issues.length, 0);
	assert.match(
		garbled.issues.join('\n'),
		/vitest\.config\.ts: `vitest list` printed no JSON file list[^\n]*to see why/
	);
});

test('test discovery: a list-mode entry fails when malformed or when nothing starts its config', () => {
	const root = computedVitestRepo({
		vitest: [
			{ config: 'vitest.config.ts', mode: 'list' },
			{ config: './vitest.config.ts', mode: 'list' },
			{ config: 'vitest.config.ts', mode: 'parse' },
			{ mode: 'list' },
		],
		extra: { 'tools/vitest.config.ts': 'export default {};\n' },
	});
	const malformed = checkTestDiscovery({ root });
	const malOut = malformed.issues.join('\n');
	assert.notEqual(malformed.issues.length, 0);
	assert.match(malOut, /malformed vitest entry \{"config":"vitest\.config\.ts","mode":"parse"\}/);
	assert.match(malOut, /malformed vitest entry \{"mode":"list"\}/);
	assert.match(malOut, /vitest entry \.\/vitest\.config\.ts is listed twice/);

	writeFileSync(
		join(root, 'scripts/policy/test-discovery.json'),
		discoveryPolicy({
			vitest: [
				{ config: 'vitest.config.ts', mode: 'list' },
				{ config: 'packages/gone/vitest.config.ts', mode: 'list' },
				{ config: 'tools/vitest.config.ts', mode: 'list' },
			],
		})
	);
	const stale = checkTestDiscovery({ root });
	const staleOut = stale.issues.join('\n');
	assert.notEqual(stale.issues.length, 0);
	assert.match(staleOut, /vitest entry packages\/gone\/vitest\.config\.ts is not listed by git/);
	assert.match(
		staleOut,
		/vitest entry tools\/vitest\.config\.ts: no active Vitest runner uses this config/
	);
});

test('test discovery: list mode passes runner file arguments to vitest as filters', () => {
	const workflow = {
		'.github/workflows/ci.yml': [
			'on: pull_request',
			'jobs:',
			'  test:',
			'    steps:',
			'      - run: pnpm test',
			'      - working-directory: src',
			'        run: vitest run --config ../vitest.config.ts b.test.ts',
		].join('\n'),
	};
	const root = computedVitestRepo({
		listing: { files: ['src/a.test.ts', 'src/b.test.ts'] },
		extra: workflow,
	});
	assert.deepEqual(checkTestDiscovery({ root }).issues, []);
	const calls = readFileSync(join(root, 'vitest-calls.log'), 'utf8')
		.trim()
		.split('\n')
		.map(JSON.parse);
	const filtered = calls.find((call) => realpathSync(call.cwd) === realpathSync(join(root, 'src')));
	assert.ok(filtered, JSON.stringify(calls));
	assert.equal(filtered.args.at(-1), 'b.test.ts');

	// The config excludes the named file, so Vitest lists nothing for that runner.
	writeFileSync(join(root, 'vitest-listing.json'), JSON.stringify({ files: [] }));
	const excluded = checkTestDiscovery({ root });
	assert.notEqual(excluded.issues.length, 0);
	assert.match(
		excluded.issues.join('\n'),
		/vitest\.config\.ts \[src\/b\.test\.ts\]: active test runner matched no tracked test file/
	);

	const missing = checkTestDiscovery({
		root: computedVitestRepo({ listing: { files: [] }, install: false, extra: workflow }),
	});
	assert.notEqual(missing.issues.length, 0);
	assert.match(
		missing.issues.join('\n'),
		/no vitest is installed under node_modules from src up to/
	);
});

test('test discovery: list mode passes a --project subset on, and a scoped run lists only runners near its paths', () => {
	const withProject = computedVitestRepo({
		listing: { files: [] },
		extra: {
			'.github/workflows/ci.yml': [
				'on: pull_request',
				'jobs:',
				'  test:',
				'    steps:',
				'      - run: vitest run --project unit',
			].join('\n'),
		},
	});
	const result = checkTestDiscovery({ root: withProject });
	assert.notEqual(result.issues.length, 0);
	assert.match(
		result.issues.join('\n'),
		/vitest\.config\.ts \[--project=unit\]: active test runner matched no tracked test file/
	);
	const calls = readFileSync(join(withProject, 'vitest-calls.log'), 'utf8')
		.trim()
		.split('\n')
		.map(JSON.parse);
	assert.ok(
		calls.some((call) => call.args.includes('--project=unit')),
		JSON.stringify(calls)
	);

	const python = {
		'.github/workflows/ci.yml': [
			'on: pull_request',
			'jobs:',
			'  test:',
			'    steps:',
			'      - run: pnpm test',
			'      - working-directory: py',
			'        run: pytest',
		].join('\n'),
		'py/pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
		'py/tests/test_ok.py': 'def test_ok():\n    assert True\n',
	};
	// Unscoped, the missing install fails; scoped to py/, the root config is still listed...
	const rootWithPy = computedVitestRepo({ install: false, extra: python });
	const unscoped = checkTestDiscovery({ root: rootWithPy });
	assert.notEqual(unscoped.issues.length, 0);
	assert.match(unscoped.issues.join('\n'), /no vitest is installed/);
	const scopedRoot = checkTestDiscovery({ root: rootWithPy, paths: ['py'] });
	assert.notEqual(scopedRoot.issues.length, 0);
	assert.match(scopedRoot.issues.join('\n'), /vitest\.config\.ts: the register asks Vitest/);
	// ...but a runner started in web/ is neither above nor below py/, so it is not listed.
	const nested = {
		...python,
		'.github/workflows/ci.yml': [
			'on: pull_request',
			'jobs:',
			'  test:',
			'    steps:',
			'      - working-directory: web',
			'        run: vitest run',
			'      - working-directory: py',
			'        run: pytest',
		].join('\n'),
		'web/vitest.config.ts': 'export default defineConfig({ test: { projects: projects() } });\n',
		'web/src/w.test.ts': "it('w', () => {});\n",
	};
	const nestedRoot = computedVitestRepo({
		install: false,
		vitest: [{ config: 'web/vitest.config.ts', mode: 'list' }],
		extra: nested,
	});
	const scoped = run('check-test-discovery.mjs', nestedRoot, 'py');
	assert.equal(scoped.status, 0, scoped.stderr);
	const unscopedNested = checkTestDiscovery({ root: nestedRoot });
	assert.notEqual(unscopedNested.issues.length, 0);
	assert.match(
		unscopedNested.issues.join('\n'),
		/web\/vitest\.config\.ts: the register asks Vitest/
	);
	// A scope path below the runner's directory still lists it, as does one above it.
	const below = checkTestDiscovery({ root: nestedRoot, paths: ['web/src'] });
	assert.notEqual(below.issues.length, 0);
	assert.match(below.issues.join('\n'), /web\/vitest\.config\.ts: the register asks Vitest/);
	const above = checkTestDiscovery({
		root: computedVitestRepo({
			install: false,
			vitest: [{ config: 'apps/web/vitest.config.ts', mode: 'list' }],
			extra: {
				...python,
				'.github/workflows/ci.yml': [
					'on: pull_request',
					'jobs:',
					'  test:',
					'    steps:',
					'      - working-directory: apps/web',
					'        run: vitest run',
				].join('\n'),
				'apps/web/vitest.config.ts': nested['web/vitest.config.ts'],
				'apps/web/src/w.test.ts': nested['web/src/w.test.ts'],
			},
		}),
		paths: ['apps'],
	});
	assert.notEqual(above.issues.length, 0);
	assert.match(above.issues.join('\n'), /apps\/web\/vitest\.config\.ts: the register asks Vitest/);
});

test('test discovery: without CI, a list-mode config read lexically as no runner is still one', () => {
	const storybook = fixture({
		'.gitignore': 'node_modules/\nvitest-calls.log\n',
		'scripts/policy/test-discovery.json': discoveryPolicy({
			vitest: [{ config: 'vitest.config.ts', mode: 'list' }],
		}),
		'vitest.config.ts': 'export default defineConfig({ plugins: [storybookTest()], test: {} });\n',
		'src/a.test.ts': "it('a', () => {});\n",
		'vitest-listing.json': JSON.stringify({ files: ['src/a.test.ts'] }),
		'node_modules/vitest/package.json': '{"name":"vitest","bin":{"vitest":"./vitest.mjs"}}\n',
		'node_modules/vitest/vitest.mjs': FAKE_VITEST,
	});
	const listed = checkTestDiscovery({ root: storybook });
	assert.deepEqual(listed.issues, []);
	assert.equal(listed.files, 1);
	assert.equal(listed.claimed, 1);
	assert.equal(listed.runners, 1);

	const root = fixture({
		'.gitignore': 'node_modules/\nvitest-calls.log\n',
		'scripts/policy/test-discovery.json': discoveryPolicy({
			vitest: [{ config: 'vite.config.mjs', mode: 'list' }],
		}),
		'vite.config.mjs': "export { default } from './shared.config.mjs';\n",
		'shared.config.mjs': 'export default { test: { include: ["src/*.test.ts"] } };\n',
		'src/a.test.ts': "it('a', () => {});\n",
		'vitest-listing.json': JSON.stringify({ files: ['src/a.test.ts'] }),
		'node_modules/vitest/package.json': '{"name":"vitest","bin":{"vitest":"./vitest.mjs"}}\n',
		'node_modules/vitest/vitest.mjs': FAKE_VITEST,
	});
	const result = checkTestDiscovery({ root });
	assert.deepEqual(result.issues, []);
	assert.equal(result.files, 1);
	assert.equal(result.claimed, 1);
	assert.equal(result.runners, 1);
});

test('test discovery: Vitest driver scripts activate list-mode configs and reconcile both ways (#2928)', () => {
	const makeRepo = ({
		byConfig = {
			'vitest.config.ts': ['src/a.test.ts', 'src/b.test.ts'],
			'vitest.evals.config.ts': ['evals/e.test.ts'],
		},
		extra = {},
	} = {}) =>
		fixture({
			'.gitignore': 'node_modules/\nvitest-calls.log\n',
			'scripts/policy/test-discovery.json': discoveryPolicy({
				exclusive: true,
				vitest: [
					{ config: 'vitest.config.ts', mode: 'list' },
					{ config: 'vitest.evals.config.ts', mode: 'list' },
				],
				runners: [
					{ script: 'scripts/run-test-shard.mjs', vitest: 'vitest.config.ts' },
					{ script: 'scripts/run-evals.mjs', vitest: 'vitest.evals.config.ts' },
				],
			}),
			'package.json': '{"name":"root","scripts":{"test:evals":"node scripts/run-evals.mjs"}}\n',
			'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
			'.github/workflows/ci.yml': [
				'on: pull_request',
				'jobs:',
				'  test:',
				'    steps:',
				'      - run: node scripts/run-test-shard.mjs --shard=1/4',
				'      - run: pnpm test:evals',
			].join('\n'),
			// Mentions `--test` in a comment and `--test-timeout=5000` in code: must not double-count as a node --test launcher.
			'scripts/run-test-shard.mjs':
				"// Driver script; never uses node --test on 'src/a.test.ts'\nconst flags = ['--test-timeout=5000', 'src/a.test.ts'];\nprocess.exit(flags.length ? 0 : 1);\n",
			'scripts/run-evals.mjs': 'process.exit(0);\n',
			'vitest.config.ts': 'export default {};\n',
			'vitest.evals.config.ts': 'export default {};\n',
			'src/a.test.ts': "it('a', () => {});\n",
			'src/b.test.ts': "it('b', () => {});\n",
			'evals/e.test.ts': "it('e', () => {});\n",
			'vitest-listing.json': JSON.stringify({ byConfig }),
			'node_modules/vitest/package.json': '{"name":"vitest","bin":{"vitest":"./vitest.mjs"}}\n',
			'node_modules/vitest/vitest.mjs': FAKE_VITEST,
			...extra,
		});

	const passedRoot = makeRepo();
	const passed = checkTestDiscovery({ root: passedRoot });
	assert.deepEqual(passed.issues, []);
	assert.equal(passed.files, 3);
	assert.equal(passed.claimed, 3);
	assert.equal(passed.runners, 2);
	const calls = readFileSync(join(passedRoot, 'vitest-calls.log'), 'utf8')
		.trim()
		.split('\n')
		.map(JSON.parse);
	assert.equal(calls.length, 2);

	// Planted unclaimed file fails.
	const unclaimed = checkTestDiscovery({
		root: makeRepo({ extra: { 'src/orphan.test.ts': "it('o', () => {});\n" } }),
	});
	assert.notEqual(unclaimed.issues.length, 0);
	assert.match(
		unclaimed.issues.join('\n'),
		/src\/orphan\.test\.ts \(JavaScript\): not claimed by any active/
	);

	// Dead runner (evals config lists no tracked test file) fails.
	writeFileSync(
		join(passedRoot, 'vitest-listing.json'),
		JSON.stringify({
			byConfig: {
				'vitest.config.ts': ['src/a.test.ts', 'src/b.test.ts'],
				'vitest.evals.config.ts': [],
			},
		})
	);
	const dead = checkTestDiscovery({ root: passedRoot });
	assert.notEqual(dead.issues.length, 0);
	assert.match(
		dead.issues.join('\n'),
		/vitest\.evals\.config\.ts: active test runner matched no tracked test file/
	);
});

test('test discovery: Vitest driver entries self-invalidate, forward cwd/projects, support lexical configs and reject malformed entries (#2928)', () => {
	// Unwired script fails both as uninvoked driver and unused list-mode config.
	const unwired = checkTestDiscovery({
		root: computedVitestRepo({
			vitest: [
				{ config: 'vitest.config.ts', mode: 'list' },
				{ config: 'vitest.evals.config.ts', mode: 'list' },
			],
			extra: {
				'scripts/policy/test-discovery.json': discoveryPolicy({
					vitest: [
						{ config: 'vitest.config.ts', mode: 'list' },
						{ config: 'vitest.evals.config.ts', mode: 'list' },
					],
					runners: [{ script: 'scripts/run-evals.mjs', vitest: 'vitest.evals.config.ts' }],
				}),
				'scripts/run-evals.mjs': 'process.exit(0);\n',
				'vitest.evals.config.ts': 'export default {};\n',
			},
		}),
	});
	const unwiredOut = unwired.issues.join('\n');
	assert.notEqual(unwired.issues.length, 0);
	assert.match(
		unwiredOut,
		/runner script scripts\/run-evals\.mjs is not invoked by any workflow or hook/
	);
	assert.match(
		unwiredOut,
		/vitest entry vitest\.evals\.config\.ts: no active Vitest runner uses this config/
	);

	// Missing script, missing config, bad cwd, projects without list mode, and malformed/duplicate entries.
	const bad = checkTestDiscovery({
		root: computedVitestRepo({
			extra: {
				'scripts/policy/test-discovery.json': JSON.stringify({
					vitest: [{ config: 'vitest.config.ts', mode: 'list' }],
					runners: [
						{ script: 'scripts/missing.mjs', vitest: 'vitest.config.ts' },
						{ script: 'scripts/driver.mjs', vitest: 'vitest.missing.config.ts' },
						{ script: 'scripts/driver.mjs', vitest: 'vitest.config.ts', cwd: 'apps/gone' },
						{
							script: 'scripts/driver.mjs',
							vitest: 'vitest.lexical.config.ts',
							projects: ['unit'],
						},
						{ script: 'scripts/driver.mjs', vitest: 'vitest.config.ts', include: ['src/**'] },
						{ script: 'scripts/driver.mjs', vitest: 'vitest.config.ts', projects: [] },
						{ script: 'scripts/driver.mjs', vitest: 'vitest.config.ts', cwd: '../escape' },
						{ script: 'scripts/driver.mjs', vitest: 'vitest.config.ts' },
						{ script: './scripts/driver.mjs', vitest: 'vitest.config.ts', cwd: '.' },
					],
					unrun: [],
				}),
				'.github/workflows/ci.yml': [
					'on: pull_request',
					'jobs:',
					'  test:',
					'    steps:',
					'      - run: pnpm test',
					'      - run: node scripts/driver.mjs',
				].join('\n'),
				'scripts/driver.mjs': 'process.exit(0);\n',
				'vitest.lexical.config.ts': "export default { test: { include: ['src/*.test.ts'] } };\n",
			},
		}),
	});
	const badOut = bad.issues.join('\n');
	assert.notEqual(bad.issues.length, 0);
	assert.match(badOut, /runner script scripts\/missing\.mjs is not listed by git/);
	assert.match(
		badOut,
		/runner script scripts\/driver\.mjs references Vitest config vitest\.missing\.config\.ts, which is not listed by git/
	);
	assert.match(
		badOut,
		/runner script scripts\/driver\.mjs has cwd "apps\/gone", where git lists no file/
	);
	assert.match(
		badOut,
		/runner script scripts\/driver\.mjs specifies "projects" for vitest\.lexical\.config\.ts, which requires/
	);
	assert.match(badOut, /malformed runner entry [^\n]*"include":\["src\/\*\*"\]/);
	assert.match(badOut, /malformed runner entry [^\n]*"projects":\[\]/);
	assert.match(badOut, /malformed runner entry [^\n]*"cwd":"\.\.\/escape"/);
	assert.match(
		badOut,
		/runner entry for \.\/scripts\/driver\.mjs -> vitest\.config\.ts is listed twice/
	);

	// Explicit cwd and projects are forwarded to `vitest list`.
	const withOptsRoot = fixture({
		'.gitignore': 'node_modules/\nvitest-calls.log\n',
		'scripts/policy/test-discovery.json': discoveryPolicy({
			vitest: [{ config: 'apps/web/vitest.config.ts', mode: 'list' }],
			runners: [
				{
					script: 'scripts/run-web.mjs',
					vitest: 'apps/web/vitest.config.ts',
					cwd: '.',
					projects: ['unit'],
				},
			],
		}),
		'.github/workflows/ci.yml': [
			'on: pull_request',
			'jobs:',
			'  test:',
			'    steps:',
			'      - run: node scripts/run-web.mjs',
		].join('\n'),
		'scripts/run-web.mjs': 'process.exit(0);\n',
		'apps/web/vitest.config.ts': 'export default {};\n',
		'apps/web/src/w.test.ts': "it('w', () => {});\n",
		'apps/web/vitest-listing.json': JSON.stringify({ files: ['src/w.test.ts'] }),
		'node_modules/vitest/package.json': '{"name":"vitest","bin":{"vitest":"./vitest.mjs"}}\n',
		'node_modules/vitest/vitest.mjs': FAKE_VITEST,
	});
	assert.deepEqual(checkTestDiscovery({ root: withOptsRoot }).issues, []);
	const optCalls = readFileSync(join(withOptsRoot, 'apps/web/vitest-calls.log'), 'utf8')
		.trim()
		.split('\n')
		.map(JSON.parse);
	assert.equal(optCalls.length, 1);
	assert.equal(realpathSync(optCalls[0].cwd), realpathSync(withOptsRoot));
	assert.ok(optCalls[0].args.includes('--project=unit'), JSON.stringify(optCalls[0].args));

	// Lexical Vitest config driven by a script works without node_modules.
	const lexicalDriver = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy({
				runners: [{ script: 'scripts/run-unit.mjs', vitest: 'vitest.config.ts' }],
			}),
			'.github/workflows/ci.yml': [
				'on: pull_request',
				'jobs:',
				'  test:',
				'    steps:',
				'      - run: node scripts/run-unit.mjs',
			].join('\n'),
			'scripts/run-unit.mjs': 'process.exit(0);\n',
			'vitest.config.ts': "export default { test: { include: ['src/*.test.ts'] } };\n",
			'src/a.test.ts': "it('a', () => {});\n",
		}),
	});
	assert.deepEqual(lexicalDriver.issues, []);
	assert.equal(lexicalDriver.files, 1);
	assert.equal(lexicalDriver.claimed, 1);
	assert.equal(lexicalDriver.runners, 1);
});

test('test discovery: exclusive mode enforces one logical runner per file while allowing repeated invocations (#2928)', () => {
	const exclusivePolicy = (exclusive = true) =>
		JSON.stringify({
			...(exclusive === undefined ? {} : { exclusive }),
			vitest: [
				{ config: 'vitest.config.ts', mode: 'list' },
				{ config: 'vitest.evals.config.ts', mode: 'list' },
			],
			runners: [
				{ script: 'scripts/run-test-shard.mjs', vitest: 'vitest.config.ts' },
				{ script: 'scripts/run-coverage-shards.mjs', vitest: 'vitest.config.ts' },
				{ script: 'scripts/run-evals.mjs', vitest: 'vitest.evals.config.ts' },
			],
			unrun: [],
		});
	const root = fixture({
		'.gitignore': 'node_modules/\nvitest-calls.log\n',
		'scripts/policy/test-discovery.json': exclusivePolicy(true),
		'.github/workflows/ci.yml': [
			'on: pull_request',
			'jobs:',
			'  test:',
			'    steps:',
			'      - run: node scripts/run-test-shard.mjs',
			'      - run: node scripts/run-coverage-shards.mjs',
			'      - run: node scripts/run-evals.mjs',
			'      - run: node --test scripts/s.test.mjs',
		].join('\n'),
		'lefthook.yml': [
			'pre-push:',
			'  commands:',
			'    scripts:',
			'      run: node --test scripts/*.test.mjs',
		].join('\n'),
		'scripts/run-test-shard.mjs': 'process.exit(0);\n',
		'scripts/run-coverage-shards.mjs': 'process.exit(0);\n',
		'scripts/run-evals.mjs': 'process.exit(0);\n',
		'vitest.config.ts': 'export default {};\n',
		'vitest.evals.config.ts': 'export default {};\n',
		'src/a.test.ts': "it('a', () => {});\n",
		'evals/e.test.ts': "it('e', () => {});\n",
		'scripts/s.test.mjs': "test('s', () => {});\n",
		'vitest-listing.json': JSON.stringify({
			byConfig: {
				'vitest.config.ts': ['src/a.test.ts'],
				'vitest.evals.config.ts': ['evals/e.test.ts'],
			},
		}),
		'node_modules/vitest/package.json': '{"name":"vitest","bin":{"vitest":"./vitest.mjs"}}\n',
		'node_modules/vitest/vitest.mjs': FAKE_VITEST,
	});
	const setListing = (byConfig) =>
		writeFileSync(join(root, 'vitest-listing.json'), JSON.stringify({ byConfig }));
	const setPolicy = (exclusive) =>
		writeFileSync(join(root, 'scripts/policy/test-discovery.json'), exclusivePolicy(exclusive));

	// Repeated invocations of vitest.config.ts (two drivers) and node --test (CI + lefthook) pass.
	assert.deepEqual(checkTestDiscovery({ root }).issues, []);

	// Overlap between vitest.config.ts and node --test fails under exclusive: true.
	setListing({
		'vitest.config.ts': ['src/a.test.ts', 'scripts/s.test.mjs'],
		'vitest.evals.config.ts': ['evals/e.test.ts'],
	});
	const overlapNode = checkTestDiscovery({ root });
	const overlapNodeOut = overlapNode.issues.join('\n');
	assert.notEqual(overlapNode.issues.length, 0);
	assert.match(
		overlapNodeOut,
		/scripts\/s\.test\.mjs \(JavaScript\): claimed by multiple active test runners \(node --test, vitest\.config\.ts\)/
	);

	// Control: without exclusive (or exclusive: false), the exact same overlap passes.
	setPolicy(false);
	assert.deepEqual(checkTestDiscovery({ root }).issues, []);

	// Overlap between two Vitest configs fails under exclusive: true.
	setPolicy(true);
	setListing({
		'vitest.config.ts': ['src/a.test.ts', 'evals/e.test.ts'],
		'vitest.evals.config.ts': ['evals/e.test.ts'],
	});
	const overlapVitest = checkTestDiscovery({ root });
	assert.notEqual(overlapVitest.issues.length, 0);
	assert.match(
		overlapVitest.issues.join('\n'),
		/evals\/e\.test\.ts \(JavaScript\): claimed by multiple active test runners \(vitest\.config\.ts, vitest\.evals\.config\.ts\)/
	);

	// Untracked test file claimed by two runners fails before `git add`.
	setListing({
		'vitest.config.ts': ['src/a.test.ts', 'scripts/new.test.mjs'],
		'vitest.evals.config.ts': ['evals/e.test.ts'],
	});
	writeFileSync(join(root, 'scripts/new.test.mjs'), "test('new', () => {});\n");
	const untrackedOverlap = checkTestDiscovery({ root });
	assert.notEqual(untrackedOverlap.issues.length, 0);
	assert.match(
		untrackedOverlap.issues.join('\n'),
		/scripts\/new\.test\.mjs \(JavaScript\): claimed by multiple active test runners \(node --test, vitest\.config\.ts\)/
	);
	rmSync(join(root, 'scripts/new.test.mjs'));

	// Non-boolean `exclusive` fails as malformed.
	setPolicy('yes');
	setListing({
		'vitest.config.ts': ['src/a.test.ts'],
		'vitest.evals.config.ts': ['evals/e.test.ts'],
	});
	const badFlag = checkTestDiscovery({ root });
	assert.notEqual(badFlag.issues.length, 0);
	assert.match(badFlag.issues.join('\n'), /"exclusive" must be a boolean/);
	assert.match(
		overlapNodeOut,
		/change one runner \(its include\/exclude, targets or paths\) so each test file has one runner/
	);
});

test('test discovery: declared custom runner scripts still claim real node --test launches while ignoring comments (#2928)', () => {
	// Glob-declared `.mjs` driver that also launches `node --test scripts/x.test.mjs` keeps both claims.
	const dualGlob = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy({
				exclusive: true,
				runners: [{ script: 'scripts/run-all.mjs', include: ['src/*.test.ts'] }],
			}),
			'.github/workflows/ci.yml': [
				'on: pull_request',
				'jobs:',
				'  test:',
				'    steps:',
				'      - run: node scripts/run-all.mjs',
			].join('\n'),
			'scripts/run-all.mjs':
				"import { spawnSync } from 'node:child_process';\nspawnSync('node', ['--test', 'scripts/x.test.mjs']);\n",
			'src/a.test.ts': "it('a', () => {});\n",
			'scripts/x.test.mjs': "test('x', () => {});\n",
		}),
	});
	assert.deepEqual(dualGlob.issues, []);
	assert.equal(dualGlob.files, 2);
	assert.equal(dualGlob.claimed, 2);
	assert.equal(dualGlob.runners, 2);
});

test('test discovery: register validation rejects absolute and escaping paths and non-object/non-array roots (#2928)', () => {
	// Absolute paths (`/`, `/tmp`, `C:\foo`) and `a/../../x` fail in loadRegister for both vitest and runners.
	const badPaths = checkTestDiscovery({
		root: computedVitestRepo({
			extra: {
				'scripts/policy/test-discovery.json': JSON.stringify({
					vitest: [
						{ config: 'vitest.config.ts', mode: 'list' },
						{ config: 'a/../../outside.config.ts', mode: 'list' },
						{ config: '/etc/vitest.config.ts', mode: 'list' },
					],
					runners: [
						{ script: 'scripts/driver.mjs', vitest: 'vitest.config.ts', cwd: '/' },
						{ script: 'scripts/driver.mjs', vitest: 'vitest.config.ts', cwd: '/tmp' },
						// portability-ok: fixture verifying rejection of Windows drive paths in discovery policy
						{ script: 'scripts/driver.mjs', vitest: 'vitest.config.ts', cwd: 'C:\\outside' },
					],
					unrun: [],
				}),
				'.github/workflows/ci.yml': [
					'on: pull_request',
					'jobs:',
					'  test:',
					'    steps:',
					'      - run: pnpm test',
					'      - run: node scripts/driver.mjs',
				].join('\n'),
				'scripts/driver.mjs': 'process.exit(0);\n',
			},
		}),
	});
	const badPathsOut = badPaths.issues.join('\n');
	assert.notEqual(badPaths.issues.length, 0);
	assert.match(badPathsOut, /malformed vitest entry [^\n]*a\/\.\.\/\.\.\/outside\.config\.ts/);
	assert.match(badPathsOut, /malformed vitest entry [^\n]*\/etc\/vitest\.config\.ts/);
	assert.match(badPathsOut, /malformed runner entry [^\n]*"cwd":"\/"/);
	assert.match(badPathsOut, /malformed runner entry [^\n]*"cwd":"\/tmp"/);
	// portability-ok: fixture assertion matching rejected Windows drive path in error output
	assert.match(badPathsOut, /malformed runner entry [^\n]*"cwd":"C:\\\\outside"/);

	// Non-object root and non-array runners/unrun fail cleanly instead of throwing.
	const root = fixture({
		'scripts/policy/test-discovery.json': '[]\n',
		'vitest.config.ts': "export default { test: { include: ['src/*.test.ts'] } };\n",
		'src/a.test.ts': "it('a', () => {});\n",
	});
	const arrayRoot = checkTestDiscovery({ root });
	assert.notEqual(arrayRoot.issues.length, 0);
	assert.match(arrayRoot.issues.join('\n'), /must be a JSON object/);

	writeFileSync(
		join(root, 'scripts/policy/test-discovery.json'),
		JSON.stringify({ runners: {}, unrun: 'none' })
	);
	const badArrays = checkTestDiscovery({ root });
	const badArraysOut = badArrays.issues.join('\n');
	assert.notEqual(badArrays.issues.length, 0);
	assert.match(badArraysOut, /"runners" must be an array of runner entries/);
	assert.match(badArraysOut, /"unrun" must be an array of exemption entries/);
});

test('test discovery: Vitest driver rejects a tracked file path as cwd and supports lexical cwd and no-CI repos (#2928)', () => {
	const fileCwd = checkTestDiscovery({
		root: computedVitestRepo({
			extra: {
				'scripts/policy/test-discovery.json': JSON.stringify({
					vitest: [{ config: 'vitest.config.ts', mode: 'list' }],
					runners: [
						{ script: 'scripts/driver.mjs', vitest: 'vitest.config.ts', cwd: 'package.json' },
					],
					unrun: [],
				}),
				'.github/workflows/ci.yml': [
					'on: pull_request',
					'jobs:',
					'  test:',
					'    steps:',
					'      - run: pnpm test',
					'      - run: node scripts/driver.mjs',
				].join('\n'),
				'scripts/driver.mjs': 'process.exit(0);\n',
			},
		}),
	});
	assert.notEqual(fileCwd.issues.length, 0);
	assert.match(
		fileCwd.issues.join('\n'),
		/runner script scripts\/driver\.mjs has cwd "package\.json", where git lists no file/
	);

	// Lexical Vitest driver with explicit cwd outside config dir (exercises relative configRel).
	const lexicalWithCwd = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy({
				runners: [
					{
						script: 'scripts/run-web.mjs',
						vitest: 'apps/web/vitest.config.ts',
						cwd: 'apps/other',
					},
				],
			}),
			'.github/workflows/ci.yml': [
				'on: pull_request',
				'jobs:',
				'  test:',
				'    steps:',
				'      - run: node scripts/run-web.mjs',
			].join('\n'),
			'scripts/run-web.mjs': 'process.exit(0);\n',
			'apps/web/vitest.config.ts': "export default { test: { include: ['*.test.ts'] } };\n",
			'apps/other/o.test.ts': "it('o', () => {});\n",
		}),
	});
	assert.deepEqual(lexicalWithCwd.issues, []);
	assert.equal(lexicalWithCwd.files, 1);
	assert.equal(lexicalWithCwd.claimed, 1);
	assert.equal(lexicalWithCwd.runners, 1);

	// Driver in a repository with no workflows or hooks (hasCI === false) activates a non-standard config path.
	const noCiDriver = checkTestDiscovery({
		root: fixture({
			'scripts/policy/test-discovery.json': discoveryPolicy({
				runners: [
					{
						script: 'scripts/run-custom.mjs',
						vitest: 'configs/custom.vitest.ts',
						cwd: '.',
					},
				],
			}),
			'scripts/run-custom.mjs': 'process.exit(0);\n',
			'configs/custom.vitest.ts': "export default { test: { include: ['src/*.test.ts'] } };\n",
			'src/a.test.ts': "it('a', () => {});\n",
		}),
	});
	assert.deepEqual(noCiDriver.issues, []);
	assert.equal(noCiDriver.files, 1);
	assert.equal(noCiDriver.claimed, 1);
	assert.equal(noCiDriver.runners, 1);
});

test('test discovery: a listed runner claims what its command prints, never what the policy asserts (#4216)', () => {
	const ci =
		'on: pull_request\njobs:\n  ci:\n    steps:\n      - run: vitest run\n      - run: node scripts/selftest.mjs\n';
	// The driver prints the files it runs; the policy names only the command that asks it.
	const driver = (files) =>
		`if (process.argv.includes('--list')) console.log(${JSON.stringify(files.join('\n'))});\n`;
	const root = fixture({
		'scripts/policy/test-discovery.json': discoveryPolicy({
			runners: [
				{ script: 'scripts/selftest.mjs', list: ['node', 'scripts/selftest.mjs', '--list'] },
			],
		}),
		'.github/workflows/ci.yml': ci,
		'vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
		'src/a.test.ts': "it('a', () => {});\n",
		'scripts/selftest.mjs': driver(['scripts/one.test.mjs', 'scripts/two.test.mjs']),
		'scripts/one.test.mjs': "test('one', () => {});\n",
		'scripts/two.test.mjs': "test('two', () => {});\n",
	});
	const both = checkTestDiscovery({ root });
	assert.deepEqual(both.issues, []);
	assert.equal(both.claimed, 3);
	assert.equal(both.runners, 2);

	// A file dropped from the driver's own list is no longer counted as run.
	writeFileSync(join(root, 'scripts/selftest.mjs'), driver(['scripts/one.test.mjs']));
	const dropped = checkTestDiscovery({ root });
	assert.notEqual(dropped.issues.length, 0);
	assert.match(
		dropped.issues.join('\n'),
		/scripts\/two\.test\.mjs \(JavaScript\): not claimed by any active test runner/
	);

	// A list naming a file that does not exist fails, and so does a command that fails or prints nothing.
	writeFileSync(
		join(root, 'scripts/selftest.mjs'),
		driver(['scripts/one.test.mjs', 'scripts/two.test.mjs', 'scripts/gone.test.mjs'])
	);
	const missing = checkTestDiscovery({ root });
	assert.notEqual(missing.issues.length, 0);
	assert.match(
		missing.issues.join('\n'),
		/its list command prints scripts\/gone\.test\.mjs, which does not exist/
	);
	writeFileSync(
		join(root, 'scripts/selftest.mjs'),
		"console.error('cannot list'); process.exit(3);\n"
	);
	const failing = checkTestDiscovery({ root });
	assert.notEqual(failing.issues.length, 0);
	assert.match(
		failing.issues.join('\n'),
		/its list command `node scripts\/selftest\.mjs --list` exited 3, so the files it runs are unknown: cannot list/
	);
	writeFileSync(join(root, 'scripts/selftest.mjs'), driver([]));
	const silent = checkTestDiscovery({ root });
	assert.notEqual(silent.issues.length, 0);
	assert.match(silent.issues.join('\n'), /printed no file/);

	// The entry is checked like any runner's, and its list cannot be mixed with include globs.
	writeFileSync(join(root, 'scripts/selftest.mjs'), driver(['scripts/one.test.mjs']));
	writeFileSync(
		join(root, 'scripts/policy/test-discovery.json'),
		discoveryPolicy({
			runners: [{ script: 'scripts/selftest.mjs', list: [], include: ['scripts/**'] }],
		})
	);
	const malformed = checkTestDiscovery({ root });
	assert.notEqual(malformed.issues.length, 0);
	assert.match(malformed.issues.join('\n'), /a listed runner needs script and list/);
});

test('test discovery: with failUntracked, a test git does not track fails even when a runner claims it (#4216)', () => {
	const files = {
		'.gitignore': 'scripts/ignored.test.mjs\n',
		'.github/workflows/ci.yml':
			'on: pull_request\njobs:\n  ci:\n    steps:\n      - run: vitest run\n      - run: node scripts/selftest.mjs\n',
		'vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
		'src/a.test.ts': "it('a', () => {});\n",
		'scripts/selftest.mjs': `console.log(${JSON.stringify('scripts/one.test.mjs\nscripts/ignored.test.mjs')});\n`,
		'scripts/one.test.mjs': "test('one', () => {});\n",
	};
	const later = {
		'src/new.test.ts': "it('new', () => {});\n",
		'scripts/ignored.test.mjs': "test('ignored', () => {});\n",
	};
	const runner = { script: 'scripts/selftest.mjs', list: ['node', 'scripts/selftest.mjs'] };
	const root = fixture(
		{ ...files, 'scripts/policy/test-discovery.json': discoveryPolicy({ runners: [runner] }) },
		later
	);
	// Without the option, a claimed untracked test and an ignored one the driver runs pass.
	assert.deepEqual(checkTestDiscovery({ root }).issues, []);

	writeFileSync(
		join(root, 'scripts/policy/test-discovery.json'),
		discoveryPolicy({ runners: [runner], failUntracked: true })
	);
	const strict = checkTestDiscovery({ root });
	const strictOut = strict.issues.join('\n');
	assert.notEqual(strict.issues.length, 0);
	assert.match(strictOut, /src\/new\.test\.ts: a test file git does not track/);
	assert.match(
		strictOut,
		/scripts\/selftest\.mjs: its list command runs scripts\/ignored\.test\.mjs, which git does not track/
	);
	assert.doesNotMatch(strictOut, /src\/a\.test\.ts|scripts\/one\.test\.mjs/);

	writeFileSync(
		join(root, 'scripts/policy/test-discovery.json'),
		discoveryPolicy({ failUntracked: 'yes' })
	);
	const bad = checkTestDiscovery({ root });
	assert.notEqual(bad.issues.length, 0);
	assert.match(bad.issues.join('\n'), /"failUntracked" must be a boolean/);
});

// A driver that prints the files it runs, for the listed-runner review cases below.
const listCi =
	'on: pull_request\njobs:\n  ci:\n    steps:\n      - run: vitest run\n      - run: node scripts/selftest.mjs\n';
const printing = (lines) => `console.log(${JSON.stringify(lines.join('\n'))});\n`;
const listedFixture = (extra, untracked = {}) =>
	fixture(
		{
			'.github/workflows/ci.yml': listCi,
			'vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
			'src/a.test.ts': "it('a', () => {});\n",
			'scripts/one.test.mjs': "test('one', () => {});\n",
			...extra,
		},
		untracked
	);
const strictListPolicy = discoveryPolicy({
	runners: [{ script: 'scripts/selftest.mjs', list: ['node', 'scripts/selftest.mjs'] }],
	failUntracked: true,
});

test('test discovery: a listed runner script is not read for test paths (#4216 F4)', () => {
	// A retired test the driver still names stays unclaimed, and under "exclusive" the test it
	// lists has one runner, not two.
	const result = checkTestDiscovery({
		root: listedFixture({
			'scripts/policy/test-discovery.json': discoveryPolicy({
				exclusive: true,
				runners: [{ script: 'scripts/selftest.mjs', list: ['node', 'scripts/selftest.mjs'] }],
			}),
			'scripts/selftest.mjs': `const old = 'scripts/two.test.mjs';\nconst args = ['--test', 'scripts/one.test.mjs'];\n${printing(['scripts/one.test.mjs'])}`,
			'scripts/two.test.mjs': "test('two', () => {});\n",
		}),
	});
	const out = result.issues.join('\n');
	assert.notEqual(result.issues.length, 0);
	assert.match(out, /scripts\/two\.test\.mjs \(JavaScript\): not claimed/);
	assert.doesNotMatch(out, /multiple active test runners/);
});

test('test discovery: runners sharing a failing list command are each named (#4216 F9)', () => {
	const result = checkTestDiscovery({
		root: listedFixture({
			'scripts/policy/test-discovery.json': discoveryPolicy({
				runners: [
					{ script: 'scripts/selftest.mjs', list: ['node', 'scripts/fail.mjs'] },
					{ script: 'scripts/other.mjs', list: ['node', 'scripts/fail.mjs'] },
				],
			}),
			'.github/workflows/ci.yml': `${listCi}      - run: node scripts/other.mjs\n`,
			'scripts/selftest.mjs': '\n',
			'scripts/other.mjs': '\n',
			'scripts/fail.mjs': 'process.exit(2);\n',
		}),
	});
	const out = result.issues.join('\n');
	assert.notEqual(result.issues.length, 0);
	assert.match(
		out,
		/scripts\/selftest\.mjs: its list command `node scripts\/fail\.mjs` exited 2, so the files it runs are unknown: it printed nothing/
	);
	assert.match(out, /scripts\/other\.mjs: its list command `node scripts\/fail\.mjs` exited 2/);
});

test('test discovery: failUntracked checks the path a listed runner prints, not where a link leads (#4216 F6)', {
	skip: process.platform === 'win32' && 'a file symlink needs privileges on Windows',
}, () => {
	const root = listedFixture({
		'.gitignore': 'scripts/link.test.mjs\n',
		'scripts/policy/test-discovery.json': strictListPolicy,
		'scripts/selftest.mjs': printing(['scripts/link.test.mjs']),
	});
	symlinkSync('one.test.mjs', join(root, 'scripts/link.test.mjs'));
	const result = checkTestDiscovery({ root });
	assert.notEqual(result.issues.length, 0);
	assert.match(result.issues.join('\n'), /runs scripts\/link\.test\.mjs, which git does not track/);
});

test('test discovery: failUntracked checks all a listed runner prints in a scoped run (#4216 F7)', () => {
	const root = listedFixture(
		{
			'.gitignore': 'scratch/\n',
			'scripts/policy/test-discovery.json': strictListPolicy,
			'scripts/selftest.mjs': printing(['scripts/one.test.mjs', 'scratch/three.test.mjs']),
		},
		{ 'scratch/three.test.mjs': "test('three', () => {});\n" }
	);
	const result = checkTestDiscovery({ root, paths: ['scripts'] });
	assert.notEqual(result.issues.length, 0);
	assert.match(
		result.issues.join('\n'),
		/runs scratch\/three\.test\.mjs, which git does not track/
	);
});

test('test discovery: failUntracked fails an untracked file a listed runner prints, test-named or not (#4216 F11)', () => {
	const result = checkTestDiscovery({
		root: listedFixture(
			{
				'scripts/policy/test-discovery.json': strictListPolicy,
				'scripts/selftest.mjs': printing([
					'scripts/one.test.mjs',
					'scripts/gates/two.selftest.mjs',
				]),
			},
			{ 'scripts/gates/two.selftest.mjs': 'export {};\n' }
		),
	});
	assert.notEqual(result.issues.length, 0);
	assert.match(
		result.issues.join('\n'),
		/runs scripts\/gates\/two\.selftest\.mjs, which git does not track/
	);
});

test('test discovery: failUntracked fails a tracked link to a file git does not track (#4216 F19)', {
	skip: process.platform === 'win32' && 'a file symlink needs privileges on Windows',
}, () => {
	const root = listedFixture({
		'.gitignore': 'gen/\n',
		'scripts/policy/test-discovery.json': strictListPolicy,
		'scripts/selftest.mjs': printing(['scripts/one.test.mjs', 'scripts/helper.mjs']),
	});
	mkdirSync(join(root, 'gen'));
	writeFileSync(join(root, 'gen/helper.mjs'), 'export {};\n');
	symlinkSync('../gen/helper.mjs', join(root, 'scripts/helper.mjs'));
	execFileSync('git', ['add', 'scripts/helper.mjs'], { cwd: root });
	const result = checkTestDiscovery({ root });
	assert.notEqual(result.issues.length, 0);
	assert.match(result.issues.join('\n'), /runs gen\/helper\.mjs, which git does not track/);
});

test('test discovery: failUntracked accepts a path through a tracked folder link (#4216 F20)', {
	skip: process.platform === 'win32' && 'a symlink needs privileges on Windows',
}, () => {
	const root = listedFixture({
		'scripts/policy/test-discovery.json': strictListPolicy,
		'scripts/selftest.mjs': printing(['alias/one.test.mjs']),
	});
	symlinkSync('scripts', join(root, 'alias'));
	execFileSync('git', ['add', 'alias'], { cwd: root });
	const result = checkTestDiscovery({ root });
	assert.deepEqual(result.issues, []);
});

test('test changes proof: extracts and diffs added test cases across JS, Python, Rust, C++ and scenarios', () => {
	const lang = (name) => LANGUAGES.find((entry) => entry.name === name);

	// JavaScript: literals, escapes, each/for templates, skipIf vs unconditional skip, describe.skip, dynamic, comments.
	const jsBefore = [
		"// test('commented out', () => {});",
		"test('existing', () => {});",
		"const onlyLinux = it.skipIf(process.platform !== 'linux');",
	].join('\n');
	const jsAfter = [
		jsBefore,
		"it('catches bug\\'s edge', () => {});",
		'test.each([1, 2])("handles %i items", () => {});',
		"it.skipIf(false)('runs conditionally', () => {});",
		"test.skip('unconditional skip', () => {});",
		"describe.skip('whole skipped suite', () => { it('nested skipped', () => {}); });",
		'it(`dynamic ${x}`, () => {});',
	].join('\n');
	const jsAdded = addedTestCases('src/a.test.ts', lang('JavaScript'), jsBefore, jsAfter);
	assert.deepEqual(
		jsAdded.map(({ name, skipped, dynamic, template }) => ({
			name,
			skipped,
			...(dynamic ? { dynamic } : {}),
			...(template ? { template } : {}),
		})),
		[
			{ name: "catches bug's edge", skipped: false },
			{ name: 'handles %i items', skipped: false, template: true },
			{ name: 'runs conditionally', skipped: false },
			{ name: 'unconditional skip', skipped: true },
			{ name: 'nested skipped', skipped: true },
			{ name: '<dynamic line 9>', skipped: false, dynamic: true },
		]
	);

	// Python: top-level, async, class methods, @pytest.mark.skip vs conditional skipif.
	const pyBefore = 'def test_old():\n    assert True\n';
	const pyAfter = [
		pyBefore,
		'async def test_async_new():\n    assert True',
		'class TestSuite:',
		'    @pytest.mark.skipif(False, reason="ok")',
		'    def test_cond(self):',
		'        assert True',
		'    @pytest.mark.skip(reason="todo")',
		'    def test_skipped(self):',
		'        assert True',
	].join('\n');
	const pyAdded = addedTestCases('tests/test_a.py', lang('Python'), pyBefore, pyAfter);
	assert.deepEqual(
		pyAdded.map(({ name, skipped }) => ({ name, skipped })),
		[
			{ name: 'test_async_new', skipped: false },
			{ name: 'TestSuite::test_cond', skipped: false },
			{ name: 'TestSuite::test_skipped', skipped: true },
		]
	);

	// Rust: #[test], #[tokio::test], #[ignore] before and after #[test].
	const rsBefore = '#[test]\nfn old_case() {}\n';
	const rsAfter = [
		rsBefore,
		'#[tokio::test]\npub async fn catches_async() {}',
		'#[ignore]\n#[test]\nfn ignored_before() {}',
		'#[test]\n#[ignore = "slow"]\nfn ignored_after() {}',
	].join('\n');
	const rsAdded = addedTestCases('src/lib.rs', lang('Rust'), rsBefore, rsAfter);
	assert.deepEqual(
		rsAdded.map(({ name, skipped }) => ({ name, skipped })),
		[
			{ name: 'catches_async', skipped: false },
			{ name: 'ignored_before', skipped: true },
			{ name: 'ignored_after', skipped: true },
		]
	);

	// C++: TEST_CASE, TEST_CASE_FIXTURE, TEST, DISABLED_, Catch2 [.].
	const cppAfter = [
		'TEST_CASE("parses header") { CHECK(true); }',
		'TEST_CASE("hidden", "[.][slow]") { CHECK(true); }',
		'TEST_CASE_FIXTURE(MyFix, "with fixture") { REQUIRE(1 == 1); }',
		'TEST(MathSuite, AddsTwo) { EXPECT_EQ(2, 2); }',
		'TEST_F(MathSuite, DISABLED_Broken) { EXPECT_EQ(1, 2); }',
	].join('\n');
	const cppAdded = addedTestCases('tests/math_test.cpp', lang('C++'), undefined, cppAfter);
	assert.deepEqual(
		cppAdded.map(({ name, skipped }) => ({ name, skipped })),
		[
			{ name: 'parses header', skipped: false },
			{ name: 'hidden', skipped: true },
			{ name: 'with fixture', skipped: false },
			{ name: 'MathSuite.AddsTwo', skipped: false },
			{ name: 'MathSuite.DISABLED_Broken', skipped: true },
		]
	);

	// Scenario: new scenario adds 1 case; modified scenario adds 0.
	const yaml = 'name: Verify flow\nsteps:\n  - command: a-b\n';
	assert.equal(extractTestCases(lang('Scenario'), yaml, 'a.scenario.yaml')[0].name, 'Verify flow');
	assert.equal(addedTestCases('a.scenario.yaml', lang('Scenario'), undefined, yaml).length, 1);
	assert.equal(
		addedTestCases('a.scenario.yaml', lang('Scenario'), yaml, `${yaml}  - command: c-d\n`).length,
		0
	);
});

test('test changes proof: classifies all four verdicts per case and formats Added test proof section', async () => {
	// Per-language failure matching (JS template, Python parametrized class method, Rust module path).
	assert.equal(
		matchAddedCaseToFailures(
			{ language: 'JavaScript', file: 'src/a.test.ts', name: 'handles %i items', template: true },
			['src/a.test.ts'],
			['src/a.test.ts > suite > handles 42 items']
		),
		0
	);
	assert.equal(
		matchAddedCaseToFailures(
			{ language: 'Python', file: 'tests/test_a.py', name: 'TestSuite::test_cond' },
			['tests/test_a.py'],
			['tests/test_a.py::TestSuite::test_cond[param1]']
		),
		0
	);
	assert.equal(
		matchAddedCaseToFailures(
			{ language: 'Rust', file: 'src/lib.rs', name: 'catches_async' },
			['src/lib.rs'],
			['afd src/lib.rs: tests::catches_async']
		),
		0
	);

	// Mixed file: one added case failed, one tautology passed, one skipped -> three distinct results.
	const mixed = classifyAddedCasesForFile(
		'scripts/a.test.mjs',
		[
			{
				file: 'scripts/a.test.mjs',
				language: 'JavaScript',
				name: 'real catch',
				line: 5,
				skipped: false,
			},
			{
				file: 'scripts/a.test.mjs',
				language: 'JavaScript',
				name: 'tautology',
				line: 9,
				skipped: false,
			},
			{
				file: 'scripts/a.test.mjs',
				language: 'JavaScript',
				name: 'skipped',
				line: 13,
				skipped: true,
			},
		],
		{
			check: 'ci.yml (tooling tests)',
			result: 'failed-as-expected',
			failedCases: ['scripts/a.test.mjs:5:1: real catch'],
			rels: ['scripts/a.test.mjs'],
		}
	);
	assert.deepEqual(
		mixed.map(({ name, result }) => [name, result]),
		[
			['real catch', 'failed-as-expected'],
			['tautology', 'passed-without-the-change'],
			['skipped', 'could-not-replay'],
		]
	);

	// Pre-existing-only failure in modified file -> newly added case that didn't fail is passed-without-the-change.
	const preExistingOnly = classifyAddedCasesForFile(
		'scripts/a.test.mjs',
		[
			{
				file: 'scripts/a.test.mjs',
				language: 'JavaScript',
				name: 'new tautology',
				line: 9,
				skipped: false,
			},
		],
		{
			check: 'ci.yml (tooling tests)',
			result: 'could-not-replay',
			why: 'only cases the reviewed file already held failed',
			failedCases: ['scripts/a.test.mjs:2:1: old case'],
			rels: ['scripts/a.test.mjs'],
		}
	);
	assert.equal(preExistingOnly[0].result, 'passed-without-the-change');

	// End-to-end proveAddedTests with injected prover + graceful fallback without proof engine + default report unchanged.
	const root = fixture({
		'scripts/ok.test.mjs': "test('old', () => {});\n",
	});
	const git = (...args) =>
		execFileSync('git', args, {
			cwd: root,
			encoding: 'utf8',
			env: {
				...process.env,
				GIT_AUTHOR_NAME: 'test',
				GIT_AUTHOR_EMAIL: 'test@example.com',
				GIT_COMMITTER_NAME: 'test',
				GIT_COMMITTER_EMAIL: 'test@example.com',
			},
		});
	git('checkout', '-q', '-b', 'main');
	git('add', '-A');
	git('commit', '-q', '-m', 'base');
	git('checkout', '-q', '-b', 'work');
	writeFileSync(
		join(root, 'scripts/ok.test.mjs'),
		"test('old', () => {});\ntest('real bug', () => {});\ntest('tautology', () => {});\n"
	);
	writeFileSync(join(root, 'scripts/broken.test.mjs'), "test('fails to load', () => {});\n");
	writeFileSync(join(root, 'scripts/unowned.test.mjs'), "test('no check', () => {});\n");
	git('add', 'scripts/broken.test.mjs', 'scripts/unowned.test.mjs');

	// Default report without --prove-added stays unchanged (no addedProof key or section).
	const plain = reportTestChanges({ root, base: 'main' });
	assert.equal('addedProof' in plain, false);
	assert.doesNotMatch(formatReport(plain), /### Added test proof/);

	// CLI --with without --prove-added is rejected.
	const badCli = run('report-test-changes.mjs', root, '--base', 'main', '--with', 'scripts/a.mjs');
	assert.equal(badCli.status, 2);
	assert.match(badCli.stderr, /--with requires --prove-added/);

	// CLI --prove-added in a repo with no Vitest install and no node:test import falls back cleanly to could-not-replay and exits 0.
	const noEngine = run(
		'report-test-changes.mjs',
		root,
		'--base',
		'main',
		'--prove-added',
		'--json'
	);
	assert.equal(noEngine.status, 0, noEngine.stderr);
	const noEngineReport = JSON.parse(noEngine.stdout);
	assert.equal(noEngineReport.addedProof.summary.total, 4);
	assert.equal(noEngineReport.addedProof.summary['could-not-replay'], 4);

	// Injected prover returning all four verdicts.
	const proof = await proveAddedTests({
		root,
		base: 'main',
		prover: async () => ({
			byFile: new Map([
				[
					'scripts/ok.test.mjs',
					{
						check: 'ci.yml (tooling tests)',
						result: 'failed-as-expected',
						failedCases: ['scripts/ok.test.mjs:2:1: real bug'],
						rels: ['scripts/ok.test.mjs'],
					},
				],
				[
					'scripts/broken.test.mjs',
					{
						check: 'ci.yml (tooling tests)',
						result: 'failed-otherwise',
						why: 'a test file did not load',
						failedCases: [],
						rels: ['scripts/broken.test.mjs'],
					},
				],
				[
					'scripts/unowned.test.mjs',
					{
						check: null,
						result: 'could-not-replay',
						why: 'not in testFiles',
						failedCases: [],
						rels: ['scripts/unowned.test.mjs'],
					},
				],
			]),
			notes: [],
		}),
	});
	assert.deepEqual(proof.summary, {
		total: 4,
		'failed-as-expected': 1,
		'passed-without-the-change': 1,
		'failed-otherwise': 1,
		'could-not-replay': 1,
		'timed-out': 0,
	});
	const md = formatReport({ ...plain, addedProof: proof });
	assert.match(md, /### Added test proof/);
	assert.match(
		md,
		/1 failed-as-expected, 1 passed-without-the-change, 1 failed-otherwise, 1 could-not-replay/
	);
	assert.match(md, /\*\*passed-without-the-change\*\* `scripts\/ok\.test\.mjs:3` — `tautology`/);
	assert.match(md, /Each `passed-without-the-change` test needs a stated reason/);
});

test('test changes proof: catches prover throw and broken engine import without failing report', async () => {
	const root = fixture({ 'scripts/a.test.mjs': "test('old', () => {});\n" });
	const git = (...args) =>
		execFileSync('git', args, {
			cwd: root,
			encoding: 'utf8',
			env: {
				...process.env,
				GIT_AUTHOR_NAME: 'test',
				GIT_AUTHOR_EMAIL: 'test@example.com',
				GIT_COMMITTER_NAME: 'test',
				GIT_COMMITTER_EMAIL: 'test@example.com',
			},
		});
	git('checkout', '-q', '-b', 'main');
	git('add', '-A');
	git('commit', '-q', '-m', 'base');
	git('checkout', '-q', '-b', 'work');
	writeFileSync(
		join(root, 'scripts/a.test.mjs'),
		"test('old', () => {});\ntest('new', () => {});\n"
	);

	// Throwing prover becomes could-not-replay + note, never rejects.
	const thrown = await proveAddedTests({
		root,
		base: 'main',
		prover: async () => {
			throw new Error('EACCES: proofRoot unwritable');
		},
	});
	assert.equal(thrown.summary['could-not-replay'], 1);
	assert.match(thrown.cases[0].why, /EACCES: proofRoot unwritable/);
	assert.match(thrown.notes[0], /EACCES: proofRoot unwritable/);

	// Broken engine file still falls back cleanly and exits 0 from CLI.
	writeFileSync(join(root, 'scripts/findings-prove-added.mjs'), 'syntax error {{{{\n');
	const cli = run('report-test-changes.mjs', root, '--base', 'main', '--prove-added', '--json');
	assert.equal(cli.status, 0, cli.stderr);
	const parsed = JSON.parse(cli.stdout);
	assert.equal(parsed.addedProof.summary['could-not-replay'], 1);
	assert.match(parsed.addedProof.notes[0], /proof engine failed to load/);
});

test('test changes proof: dynamic cases never get false credit from pre-existing, multi-row or ambiguous failures', () => {
	// 1. Pre-existing strengthened case failing does not credit added dynamic test.
	const withPrior = classifyAddedCasesForFile(
		'src/a.test.ts',
		[
			{
				file: 'src/a.test.ts',
				language: 'JavaScript',
				name: '<dynamic line 5>',
				line: 5,
				skipped: false,
				dynamic: true,
			},
		],
		{
			check: 'ci.yml (pkg)',
			result: 'failed-as-expected',
			failedCases: ['src/a.test.ts > old strengthened'],
			rels: ['src/a.test.ts'],
		},
		{ beforeCases: [{ language: 'JavaScript', name: 'old strengthened', line: 1, skipped: false }] }
	);
	assert.equal(withPrior[0].result, 'could-not-replay');

	// 2. Multi-row it.each consumes ALL failing rows, so co-located dynamic test gets could-not-replay.
	const withMultiRow = classifyAddedCasesForFile(
		'src/a.test.ts',
		[
			{
				file: 'src/a.test.ts',
				language: 'JavaScript',
				name: 'handles %p',
				line: 2,
				skipped: false,
				template: true,
			},
			{
				file: 'src/a.test.ts',
				language: 'JavaScript',
				name: '<dynamic line 5>',
				line: 5,
				skipped: false,
				dynamic: true,
			},
		],
		{
			check: 'ci.yml (pkg)',
			result: 'failed-as-expected',
			failedCases: ['src/a.test.ts > handles 1', 'src/a.test.ts > handles 2'],
			addedCases: ['src/a.test.ts > handles 1', 'src/a.test.ts > handles 2'],
			rels: ['src/a.test.ts'],
		}
	);
	assert.equal(withMultiRow[0].result, 'failed-as-expected');
	assert.equal(withMultiRow[1].result, 'could-not-replay');

	// 3. Two dynamic cases with one unexplained failure -> both could-not-replay (never both credited).
	const twoDynamic = classifyAddedCasesForFile(
		'src/a.test.ts',
		[
			{
				file: 'src/a.test.ts',
				language: 'JavaScript',
				name: '<dynamic line 2>',
				line: 2,
				skipped: false,
				dynamic: true,
			},
			{
				file: 'src/a.test.ts',
				language: 'JavaScript',
				name: '<dynamic line 5>',
				line: 5,
				skipped: false,
				dynamic: true,
			},
		],
		{
			check: 'ci.yml (pkg)',
			result: 'failed-as-expected',
			failedCases: ['src/a.test.ts > only one failed'],
			addedCases: ['src/a.test.ts > only one failed'],
			rels: ['src/a.test.ts'],
		}
	);
	assert.deepEqual(
		twoDynamic.map((entry) => entry.result),
		['could-not-replay', 'could-not-replay']
	);

	// 4. Exactly one dynamic case with one unexplained added failure -> failed-as-expected.
	const oneDynamic = classifyAddedCasesForFile(
		'src/a.test.ts',
		[
			{
				file: 'src/a.test.ts',
				language: 'JavaScript',
				name: '<dynamic line 2>',
				line: 2,
				skipped: false,
				dynamic: true,
			},
		],
		{
			check: 'ci.yml (pkg)',
			result: 'failed-as-expected',
			failedCases: ['src/a.test.ts > computed title'],
			addedCases: ['src/a.test.ts > computed title'],
			rels: ['src/a.test.ts'],
		}
	);
	assert.equal(oneDynamic[0].result, 'failed-as-expected');
});

test('test changes proof: handles JS templates (%p, %$, $#), tricky titles (\\, ::, [tag]), tagged-each and skipIf.each', () => {
	const js = LANGUAGES.find((entry) => entry.name === 'JavaScript');
	const src = [
		'it.each`a | b\n1 | 2`("adds $a and $# and %p and %$", () => {});',
		'it.skipIf(false).each([1])("guarded %p", () => {});',
		'it.skipIf(false).each`a | b\n1 | 2`("guarded tagged %s", () => {});',
		"test('prefix ' + suffix, () => {});",
		"test('line \\\njoined', () => {});",
	].join('\n');
	const cases = extractTestCases(js, src);
	assert.deepEqual(
		cases.map(({ name, dynamic, template }) => ({
			name,
			...(dynamic ? { dynamic } : {}),
			...(template ? { template } : {}),
		})),
		[
			{ name: 'adds $a and $# and %p and %$', template: true },
			{ name: 'guarded %p', template: true },
			{ name: 'guarded tagged %s', template: true },
			{ name: '<dynamic line 6>', dynamic: true },
			{ name: 'line joined' },
		]
	);
	assert.equal(
		matchAddedCaseToFailures(
			{
				language: 'JavaScript',
				file: 'src/a.test.ts',
				name: 'adds $a and $# and %p and %$',
				template: true,
			},
			['src/a.test.ts'],
			['src/a.test.ts > adds 1 and 0 and 42 and 1']
		),
		0
	);
	assert.equal(
		matchAddedCaseToFailures(
			{ language: 'JavaScript', file: 'src/a.test.ts', name: 'splits dir\\sub\\r\\n paths' },
			['src/a.test.ts'],
			['src\\a.test.ts:4:1: splits dir\\sub\\r\\n paths']
		),
		0
	);
	assert.equal(
		matchAddedCaseToFailures(
			{ language: 'JavaScript', file: 'src/a.test.ts', name: 'allows 127.0.0.1 or ::1 only' },
			['src/a.test.ts'],
			['src/a.test.ts > suite > allows 127.0.0.1 or ::1 only']
		),
		0
	);
	assert.equal(
		matchAddedCaseToFailures(
			{ language: 'JavaScript', file: 'src/a.test.ts', name: 'handles [discovery]' },
			['src/a.test.ts'],
			['src/a.test.ts > handles [discovery]']
		),
		0
	);
});

test('test changes proof: handles Python multiline decorators, pytestmark and triple-quoted strings', () => {
	const py = LANGUAGES.find((entry) => entry.name === 'Python');
	const src = [
		'FIXTURE = """',
		'def test_inside_string():',
		'    assert False',
		'"""',
		'@pytest.mark.skip(',
		'    reason="long reason"',
		')',
		'def test_multiline_skip():',
		'    assert True',
		'@pytest.mark.skip(reason="skip")',
		'@pytest.mark.parametrize(',
		'    "x", [1, 2]',
		')',
		'def test_chained_multiline(x):',
		'    assert x',
		'def test_active():',
		'    assert True',
	].join('\n');
	assert.deepEqual(
		extractTestCases(py, src).map(({ name, skipped }) => [name, skipped]),
		[
			['test_multiline_skip', true],
			['test_chained_multiline', true],
			['test_active', false],
		]
	);
	const modSkipped = 'pytestmark = pytest.mark.skip(reason="all")\ndef test_one():\n    pass\n';
	assert.deepEqual(
		extractTestCases(py, modSkipped).map(({ name, skipped }) => [name, skipped]),
		[['test_one', true]]
	);
});

test('test changes proof: scans Python quotes, prefixes and comments lexically (#3866)', () => {
	const py = LANGUAGES.find((entry) => entry.name === 'Python');
	const src = [
		'def test_one_line_docstring_with_hash():',
		'    """Finding #1: hash inside one-line double-quoted docstring."""',
		'    assert True',
		'',
		'def test_after_double_docstring_hash():',
		"    '''Finding #2: hash inside one-line single-quoted docstring.'''",
		'    assert True',
		'',
		'# Comment containing """ and \'\'\' must not open a multiline string',
		'def test_after_comment_triple_quotes():',
		'    delim = \'"""\'',
		"    other = \"'''\"",
		'    empty = """"""',
		'    assert delim and other and empty == ""',
		'',
		'def test_escaped_and_raw_strings():',
		'    """Escaped \\"\\"\\" and # inside docstring."""',
		'    a = r"""Raw # docstring with \\""" inside"""',
		'    b = r"""Ends with escaped quote\\""""',
		'    c = r"trailing backslash\\\\"  # comment with """',
		"    d = rb'''bytes # with \\''' inside'''",
		'    e = f"""nested {d["""#"""]:#x} and \\N{SNOWMAN}"""',
		'    f = rf"\\{x} # raw f-string"',
		'    g = f"multiline expr {',
		'        1 + 2  # comment with """',
		'    }"',
		'    assert a and b and c and d and e and f and g',
		'',
		'FIXTURE = "color #fff" + """',
		'def test_inside_multiline_after_hash_string():',
		'    assert False',
		'"""',
		'',
		'@pytest.mark.skip(',
		'    reason="""Bug #42: ) unbalanced paren inside docstring"""',
		')',
		'def test_skipped_after_docstring_in_decorator():',
		'    assert True',
		'',
		'def test_final_active():',
		'    assert True',
	].join('\n');
	assert.deepEqual(
		extractTestCases(py, src).map(({ name, skipped }) => [name, skipped]),
		[
			['test_one_line_docstring_with_hash', false],
			['test_after_double_docstring_hash', false],
			['test_after_comment_triple_quotes', false],
			['test_escaped_and_raw_strings', false],
			['test_skipped_after_docstring_in_decorator', true],
			['test_final_active', false],
		]
	);

	// CRLF line endings with one-line docstring containing `#` and backslash continuation.
	const crlf = [
		'def test_crlf_first():',
		'    """Finding #9: CRLF docstring."""',
		'    s = "line \\',
		'continued # not a comment"',
		'    assert s',
		'def test_crlf_second():',
		'    assert True',
	].join('\r\n');
	assert.deepEqual(
		extractTestCases(py, crlf).map(({ name, line }) => [name, line]),
		[
			['test_crlf_first', 1],
			['test_crlf_second', 6],
		]
	);
});

test('test changes proof: handles backslash line continuations inside Python f-string format specs (#3866)', () => {
	const py = LANGUAGES.find((entry) => entry.name === 'Python');
	const src = [
		'def test_before_format_continuation():',
		'    t = f"{1:\\',
		'>5}" + """',
		'def test_inside_after_format_continuation():',
		'    assert False',
		'"""',
		'    assert t',
		'def test_after_format_continuation():',
		'    assert True',
	].join('\n');
	assert.deepEqual(
		extractTestCases(py, src).map(({ name, line }) => [name, line]),
		[
			['test_before_format_continuation', 1],
			['test_after_format_continuation', 8],
		]
	);
	assert.deepEqual(
		extractTestCases(py, src.replaceAll('\n', '\r\n')).map(({ name, line }) => [name, line]),
		[
			['test_before_format_continuation', 1],
			['test_after_format_continuation', 8],
		]
	);
});

test('test changes proof: handles Rust raw strings, nested comments, emojis and C++ concat/templates/TEST_P', () => {
	const rs = LANGUAGES.find((entry) => entry.name === 'Rust');
	const rsSrc = [
		'const S: &str = r#"html`<tag>` 😀"#;',
		'/* outer /* nested */ comment */',
		"const CH: char = '\"';",
		'#[tokio::test]',
		'async fn after_raw_and_emoji() {}',
	].join('\n');
	assert.deepEqual(
		extractTestCases(rs, rsSrc).map(({ name }) => name),
		['after_raw_and_emoji']
	);

	const cpp = LANGUAGES.find((entry) => entry.name === 'C++');
	const cppSrc = [
		"const int n = 1'000;",
		'const char* raw = R"(TEST_CASE("fake"))";',
		'TEST_CASE("part 1 " "part 2" * doctest::should_fail()) { CHECK(false); }',
		'TEST_CASE_TEMPLATE("tpl name", T, int, double) { CHECK(sizeof(T) > 0); }',
		'TEMPLATE_TEST_CASE("catch tpl", "[tag]", int) { REQUIRE(true); }',
		'TEST_P(ParamSuite, HandlesValue) { EXPECT_TRUE(true); }',
	].join('\n');
	const cppCases = extractTestCases(cpp, cppSrc);
	assert.deepEqual(
		cppCases.map(({ name, template, parameterized }) => ({
			name,
			...(template ? { template } : {}),
			...(parameterized ? { parameterized } : {}),
		})),
		[
			{ name: 'part 1 part 2' },
			{ name: 'tpl name', template: true },
			{ name: 'catch tpl', template: true },
			{ name: 'ParamSuite.HandlesValue', parameterized: true },
		]
	);
	assert.equal(
		matchAddedCaseToFailures(
			{ language: 'C++', file: 't.cpp', name: 'tpl name', template: true },
			['t.cpp'],
			['target: tpl name<int>']
		),
		0
	);
	assert.equal(
		matchAddedCaseToFailures(
			{ language: 'C++', file: 't.cpp', name: 'ParamSuite.HandlesValue', parameterized: true },
			['t.cpp'],
			['target: Instantiation/ParamSuite.HandlesValue/0']
		),
		0
	);
	assert.equal(
		matchAddedCaseToFailures(
			{ language: 'C++', file: 't.cpp', name: 'ParamSuite.HandlesValue', parameterized: true },
			['t.cpp'],
			['target: Instantiation/ParamSuite.HandlesValue/Alpha']
		),
		0
	);
});

test('test changes proof: carries logs into addedProof and propagates interrupted flag', async () => {
	const root = fixture({ 'scripts/a.test.mjs': "test('old', () => {});\n" });
	const git = (...args) =>
		execFileSync('git', args, {
			cwd: root,
			encoding: 'utf8',
			env: {
				...process.env,
				GIT_AUTHOR_NAME: 'test',
				GIT_AUTHOR_EMAIL: 'test@example.com',
				GIT_COMMITTER_NAME: 'test',
				GIT_COMMITTER_EMAIL: 'test@example.com',
			},
		});
	git('checkout', '-q', '-b', 'main');
	git('add', '-A');
	git('commit', '-q', '-m', 'base');
	git('checkout', '-q', '-b', 'work');
	writeFileSync(
		join(root, 'scripts/a.test.mjs'),
		"test('old', () => {});\ntest('new', () => {});\n"
	);

	const withLogs = await proveAddedTests({
		root,
		base: 'main',
		prover: async () => ({
			byFile: new Map([
				[
					'scripts/a.test.mjs',
					{ check: 'ci', result: 'failed-otherwise', why: 'boom', failedCases: [] },
				],
			]),
			logs: ['proof-logs'],
			notes: [],
		}),
	});
	assert.deepEqual(withLogs.logs, ['proof-logs']);
	const md = formatReport({ ...reportTestChanges({ root, base: 'main' }), addedProof: withLogs });
	assert.match(md, /The checks' output is in proof-logs\./);

	const interrupted = await proveAddedTests({
		root,
		base: 'main',
		prover: async () => ({
			byFile: new Map(),
			logs: [],
			notes: ['findings: prove was stopped by SIGINT'],
			interrupted: true,
		}),
	});
	assert.equal(interrupted.interrupted, true);
});

// A runner is invoked only where a command starts its script (#4252).
const RUNNER_STEP_BASE = {
	'scripts/policy/test-discovery.json': discoveryPolicy(),
	'.github/workflows/ci.yml': '',
	'vitest.config.ts': config("\t\tinclude: ['src/**/*.test.ts'],"),
	'src/a.test.ts': "it('a', () => {});\n",
	'scripts/run.py': '// runs the suite\n',
	'scripts/run.mjs': '// runs the suite\n',
	'scripts/run.ts': '// runs the suite\n',
	'scripts/run.sh': '// runs the suite\n',
	'pkg/tests/test_a.py': 'def test_a(): pass\n',
	'tsconfig.json': '{}\n',
	'.env': 'A=1\n',
	'pkg/package.json': JSON.stringify({
		name: 'pkg',
		scripts: { gate: 'node ../scripts/run.mjs' },
	}),
	'pnpm-workspace.yaml': "packages:\n  - 'pkg'\n",
};
let sharedRunnerStepRoot = null;
const runnerStep = (script, step, extra) => {
	const policy = discoveryPolicy({ runners: [{ script, include: ['pkg/tests/**'] }] });
	const workflow = `on: pull_request\njobs:\n  ci:\n    steps:\n      - run: vitest run\n      - run: ${step}\n`;
	if (extra) {
		return checkTestDiscovery({
			root: fixture({
				...RUNNER_STEP_BASE,
				'scripts/policy/test-discovery.json': policy,
				'.github/workflows/ci.yml': workflow,
				[script]: '// runs the suite\n',
				...extra,
			}),
		});
	}
	sharedRunnerStepRoot ??= fixture(RUNNER_STEP_BASE);
	writeFileSync(join(sharedRunnerStepRoot, 'scripts/policy/test-discovery.json'), policy);
	writeFileSync(join(sharedRunnerStepRoot, '.github/workflows/ci.yml'), workflow);
	return checkTestDiscovery({ root: sharedRunnerStepRoot });
};
const uninvoked = (script) =>
	new RegExp(
		`runner script ${script.replaceAll('.', '\\.')} is not invoked by any workflow or hook`
	);

// One test per command, so each can be run on its own by name.
for (const [script, step, extra] of [
	['scripts/run.py', 'echo scripts/run.py'],
	['scripts/run.py', 'ls scripts/run.py'],
	['scripts/run.py', 'git diff --exit-code scripts/run.py'],
	['scripts/run.py', 'python -c "print(1)" scripts/run.py'],
	['scripts/run.py', 'python3 -cpass scripts/run.py'],
	['scripts/run.py', 'python3 -W ignore -c scripts/run.py'],
	['scripts/run.py', 'python3 - scripts/run.py'],
	['scripts/run.py', 'python -m pydoc scripts/run.py'],
	['scripts/run.mjs', 'node -e "1" scripts/run.mjs'],
	['scripts/run.mjs', 'node --eval=0 scripts/run.mjs'],
	['scripts/run.mjs', 'node --check scripts/run.mjs'],
	['scripts/run.mjs', 'node - scripts/run.mjs'],
	['scripts/run.sh', 'bash -n scripts/run.sh'],
	['scripts/run.sh', 'bash -s scripts/run.sh'],
	['scripts/run.mjs', 'bash -nc "node scripts/run.mjs"'],
	['scripts/run.sh', 'bash -c "" scripts/run.sh'],
	['scripts/run.sh', 'command -v scripts/run.sh'],
	['scripts/run.mjs', 'x=$(cat scripts/run.mjs)'],
	// From pkg, scripts/run.mjs is pkg's own copy, not the root runner.
	['scripts/run.mjs', 'cd pkg && node scripts/run.mjs', { 'pkg/scripts/run.mjs': '\n' }],
]) {
	test(`test discovery #4252 refuses: ${step}`, () => {
		const result = runnerStep(script, step, extra);
		assert.notEqual(result.issues.length, 0, step);
		assert.match(result.issues.join('\n'), uninvoked(script), step);
	});
}

for (const [script, step] of [
	['scripts/run.py', 'python scripts/run.py'],
	['scripts/run.py', 'python3 -u scripts/run.py'],
	['scripts/run.py', 'python3.12 scripts/run.py'],
	['scripts/run.py', 'uv run --frozen python scripts/run.py'],
	['scripts/run.py', 'uv run --frozen scripts/run.py'],
	['scripts/run.py', 'scripts/run.py'],
	['scripts/run.py', './scripts/run.py'],
	['scripts/run.py', 'cd scripts && python run.py'],
	['scripts/run.mjs', 'node scripts/run.mjs'],
	['scripts/run.mjs', 'node scripts/run.mjs --test -p'],
	['scripts/run.mjs', 'node --import tsx scripts/run.mjs'],
	['scripts/run.mjs', 'node --disable-warning ExperimentalWarning scripts/run.mjs'],
	['scripts/run.mjs', 'node --env-file-if-exists .env --title t scripts/run.mjs'],
	['scripts/run.mjs', 'FOO=1 xvfb-run -a node scripts/run.mjs'],
	['scripts/run.mjs', 'env FOO=1 node scripts/run.mjs'],
	['scripts/run.mjs', 'time nice -n 5 timeout 600 node scripts/run.mjs'],
	['scripts/run.mjs', 'cat /dev/null | node scripts/run.mjs'],
	['scripts/run.mjs', 'git diff --name-only | node scripts/run.mjs -'],
	['scripts/run.mjs', 'if [ -f x ]; then node scripts/run.mjs; fi'],
	['scripts/run.mjs', 'if ! node scripts/run.mjs; then exit 1; fi'],
	['scripts/run.mjs', '! node scripts/run.mjs'],
	['scripts/run.mjs', '{ node scripts/run.mjs; }'],
	['scripts/run.mjs', '(cd scripts && node run.mjs)'],
	['scripts/run.mjs', '(cd pkg && node a.mjs); node scripts/run.mjs'],
	['scripts/run.mjs', '( node scripts/run.mjs )'],
	['scripts/run.mjs', 'x=$(node scripts/run.mjs)'],
	['scripts/run.mjs', 'out="$(node scripts/run.mjs --json)"'],
	['scripts/run.mjs', 'x=$( cd pkg && pwd ); node scripts/run.mjs'],
	['scripts/run.mjs', '(x=$(cd pkg && pwd); node scripts/run.mjs)'],
	['scripts/run.mjs', 'while read f; do node scripts/run.mjs "$f"; done'],
	['scripts/run.ts', 'yarn tsx scripts/run.ts'],
	['scripts/run.ts', 'pnpm dlx tsx scripts/run.ts'],
	['scripts/run.ts', 'deno run --inspect scripts/run.ts'],
	['scripts/run.ts', 'deno run --env-file scripts/run.ts'],
	['scripts/run.mjs', 'git diff --name-only | xargs -r node scripts/run.mjs'],
	['scripts/run.sh', 'sudo -E scripts/run.sh'],
	['scripts/run.sh', '. scripts/run.sh'],
	['scripts/run.mjs', 'pnpm exec node scripts/run.mjs'],
	['scripts/run.mjs', 'pnpm -F pkg gate'],
	['scripts/run.ts', 'pnpm exec tsx scripts/run.ts'],
	['scripts/run.ts', 'pnpm tsx scripts/run.ts'],
	['scripts/run.ts', 'npx --yes tsx scripts/run.ts'],
	['scripts/run.ts', 'tsx --tsconfig tsconfig.json scripts/run.ts'],
	['scripts/run.ts', 'tsx watch scripts/run.ts'],
	['scripts/run.ts', 'bun run scripts/run.ts'],
	['scripts/run.ts', 'deno run --config tsconfig.json scripts/run.ts'],
	['scripts/run.sh', 'bash scripts/run.sh'],
	['scripts/run.sh', 'bash -eo pipefail scripts/run.sh'],
	['scripts/run.sh', 'bash -euxo pipefail -c "scripts/run.sh"'],
	['scripts/run.sh', 'bash -c -e "bash scripts/run.sh"'],
	['scripts/run.sh', 'sh -ec "./scripts/run.sh"'],
	['scripts/run.sh', 'bash < scripts/run.sh'],
	['scripts/run.sh', 'uv run bash scripts/run.sh'],
	['scripts/run.sh', 'source scripts/run.sh'],
]) {
	test(`test discovery #4252 credits: ${step}`, () => {
		const result = runnerStep(script, step);
		assert.deepEqual(result.issues, [], `${step}\n${result.issues.join('\n')}`);
	});
}

describe('prove-added', { concurrency: 4 }, () => {
	test('prove-added built-in engine: pre-existing failure, timeout, importsNodeTest, and adapter precedence', async () => {
		assert.equal(
			importsNodeTest("// import test from 'node:test'\nimport { it } from 'vitest';\n"),
			false
		);
		assert.equal(importsNodeTest("import { describe, it } from 'node:test';\n"), true);
		assert.equal(importsNodeTest("const t = require('node:test');\n"), true);

		const root = fixture({
			'src/pre.test.mjs':
				"import { it } from 'node:test';\n" +
				"import assert from 'node:assert/strict';\n" +
				"it('already broken', () => { assert.equal(1, 2); });\n",
			'src/hang.test.mjs': "import { it } from 'node:test';\n" + "it('fast', () => {});\n",
		});
		const git = (...args) =>
			execFileSync('git', args, {
				cwd: root,
				encoding: 'utf8',
				env: {
					...process.env,
					GIT_AUTHOR_NAME: 'test',
					GIT_AUTHOR_EMAIL: 'test@example.com',
					GIT_COMMITTER_NAME: 'test',
					GIT_COMMITTER_EMAIL: 'test@example.com',
				},
			});
		git('checkout', '-q', '-b', 'main');
		git('add', '-A');
		git('commit', '-q', '-m', 'base');
		git('checkout', '-q', '-b', 'work');

		// Added passing test beside a pre-existing failing case must still report passed-without-the-change.
		writeFileSync(
			join(root, 'src/pre.test.mjs'),
			"import { it } from 'node:test';\n" +
				"import assert from 'node:assert/strict';\n" +
				"it('already broken', () => { assert.equal(1, 2); });\n" +
				"it('added tautology', () => { assert.equal(2, 2); });\n"
		);
		writeFileSync(
			join(root, 'src/hang.test.mjs'),
			"import { it } from 'node:test';\n" +
				"it('fast', () => {});\n" +
				"it('hangs forever', () => new Promise(() => { setInterval(() => {}, 10_000); }));\n"
		);

		// Only the hanging file gets the 1s limit for its verdict; the passing file keeps the default
		// limit so `node --test` startup has room on a busy machine (#6112). Passing both files
		// (hanging first) to the 1s call still checks that the engine continues past a timed-out file.
		const proof = await proveAddedTests({
			root,
			base: 'main',
			prover: async (options) => {
				const hangFile = 'src/hang.test.mjs';
				const otherFiles = options.files.filter((file) => file !== hangFile);
				const hangRun = await proveAddedJsFiles({
					...options,
					files: [hangFile, ...otherFiles],
					timeoutSeconds: 1,
				});
				for (const file of otherFiles) {
					assert.equal(hangRun.byFile.get(file)?.check, 'node --test');
				}
				const passRun = await proveAddedJsFiles({
					...options,
					files: otherFiles,
					timeoutSeconds: undefined,
				});
				return {
					byFile: new Map([[hangFile, hangRun.byFile.get(hangFile)], ...passRun.byFile]),
				};
			},
		});
		const byName = new Map(proof.cases.map((entry) => [entry.name, entry]));
		assert.equal(byName.get('added tautology')?.result, 'passed-without-the-change');
		assert.equal(byName.get('hangs forever')?.result, 'timed-out');

		// Custom adapter missing proveAddedFiles export fails closed instead of falling back.
		mkdirSync(join(root, 'scripts'), { recursive: true });
		writeFileSync(join(root, 'scripts/findings-prove-added.mjs'), 'export const other = 1;\n');
		const missingExportCli = await runAsync(
			'report-test-changes.mjs',
			root,
			'--base',
			'main',
			'--prove-added',
			'--json'
		);
		assert.equal(missingExportCli.status, 0, missingExportCli.stderr);
		const missingExport = JSON.parse(missingExportCli.stdout).addedProof;
		assert.equal(missingExport.summary['could-not-replay'], 2);
		assert.match(missingExport.notes[0], /does not export proveAddedFiles/);

		// Custom adapter takes precedence over built-in engine.
		writeFileSync(
			join(root, 'scripts/findings-prove-added.mjs'),
			'export async function proveAddedFiles({ files }) {\n' +
				'  const byFile = new Map();\n' +
				'  for (const f of files) byFile.set(f, { check: "custom-adapter", result: "passed-without-the-change", cases: [], failedCases: [], addedCases: [], rels: [f] });\n' +
				'  return { byFile, logs: [], notes: [] };\n' +
				'}\n'
		);
		const customCli = await runAsync(
			'report-test-changes.mjs',
			root,
			'--base',
			'main',
			'--prove-added',
			'--json'
		);
		assert.equal(customCli.status, 0, customCli.stderr);
		const custom = JSON.parse(customCli.stdout).addedProof;
		assert.equal(custom.cases[0].check, 'custom-adapter');
	});

	test('prove-added CLI: validates --timeout, stops hung checks with hint, and forwards timeoutSeconds to adapter (#5211)', async () => {
		const root = fixture({
			'src/hang.test.mjs': "import { it } from 'node:test';\nit('fast', () => {});\n",
		});
		const git = (...args) =>
			execFileSync('git', args, {
				cwd: root,
				encoding: 'utf8',
				env: {
					...process.env,
					GIT_AUTHOR_NAME: 'test',
					GIT_AUTHOR_EMAIL: 'test@example.com',
					GIT_COMMITTER_NAME: 'test',
					GIT_COMMITTER_EMAIL: 'test@example.com',
				},
			});
		git('checkout', '-q', '-b', 'main');
		git('add', '-A');
		git('commit', '-q', '-m', 'base');
		git('checkout', '-q', '-b', 'work');
		writeFileSync(
			join(root, 'src/hang.test.mjs'),
			"import { it } from 'node:test';\n" +
				"it('fast', () => {});\n" +
				"it('hangs forever', () => new Promise(() => { setInterval(() => {}, 10_000); }));\n"
		);

		// --timeout without --prove-added and invalid --timeout values are rejected with exit 2.
		const invalidValues = ['0', '-5', '1.5', 'soon', '1e3', '2147484'];
		const [withoutProve, ...badResults] = await Promise.all([
			runAsync('report-test-changes.mjs', root, '--base', 'main', '--timeout', '60'),
			...invalidValues.map((value) =>
				runAsync(
					'report-test-changes.mjs',
					root,
					'--base',
					'main',
					'--prove-added',
					'--timeout',
					value
				)
			),
		]);
		assert.equal(withoutProve.status, 2);
		assert.match(withoutProve.stderr, /--timeout requires --prove-added/);

		for (let i = 0; i < invalidValues.length; i++) {
			const bad = badResults[i];
			assert.equal(bad.status, 2, `expected exit 2 for --timeout ${invalidValues[i]}`);
			assert.match(bad.stderr, /--timeout takes a whole number of seconds/);
		}

		// Programmatic validation rejects invalid timeoutSeconds as well.
		await assert.rejects(
			() => proveAddedTests({ root, base: 'main', timeoutSeconds: 0 }),
			/--timeout takes a whole number of seconds/
		);

		// Built-in engine honors CLI --timeout and prints the working --timeout hint.
		const timedOut = await runAsync(
			'report-test-changes.mjs',
			root,
			'--base',
			'main',
			'--prove-added',
			'--timeout',
			'1',
			'--json'
		);
		assert.equal(timedOut.status, 0, timedOut.stderr);
		const timedOutJson = JSON.parse(timedOut.stdout);
		assert.equal(timedOutJson.addedProof.summary['timed-out'], 1);
		assert.equal(timedOutJson.addedProof.cases[0].result, 'timed-out');
		assert.match(timedOutJson.addedProof.cases[0].why ?? '', /1s.*--timeout/);

		// Custom adapter receives timeoutSeconds when --timeout is passed, and undefined otherwise.
		mkdirSync(join(root, 'scripts'), { recursive: true });
		writeFileSync(
			join(root, 'scripts/findings-prove-added.mjs'),
			'export async function proveAddedFiles({ files, timeoutSeconds }) {\n' +
				'  const byFile = new Map();\n' +
				'  for (const f of files) byFile.set(f, { check: `timeout=${String(timeoutSeconds)}`, result: "failed-as-expected", cases: [`${f}:3:1: hangs forever`], failedCases: [`${f}:3:1: hangs forever`], addedCases: [`${f}:3:1: hangs forever`], rels: [f] });\n' +
				'  return { byFile, logs: [], notes: [] };\n' +
				'}\n'
		);
		const forwarded = await runAsync(
			'report-test-changes.mjs',
			root,
			'--base',
			'main',
			'--prove-added',
			'--timeout',
			'42',
			'--json'
		);
		assert.equal(forwarded.status, 0, forwarded.stderr);
		assert.equal(JSON.parse(forwarded.stdout).addedProof.cases[0].check, 'timeout=42');

		const omitted = await runAsync(
			'report-test-changes.mjs',
			root,
			'--base',
			'main',
			'--prove-added',
			'--json'
		);
		assert.equal(omitted.status, 0, omitted.stderr);
		assert.equal(JSON.parse(omitted.stdout).addedProof.cases[0].check, 'timeout=undefined');
	});

	test('prove-added built-in engine: real Vitest execution and config selection', async () => {
		const repoRoot = dirname(scripts);
		const vitestBin = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
		const root = fixture({
			'packages/pkg/vitest.unit.config.mjs':
				"export default { test: { include: ['src/**/*.test.mjs'], exclude: ['src/**/*.browser.test.mjs'] } };\n",
			'packages/pkg/vitest.browser.config.mjs':
				"export default { test: { include: ['src/**/*.browser.test.mjs'] } };\n",
			'packages/pkg/src/math.mjs': 'export const double = (n) => n;\n',
			'packages/pkg/src/math.test.mjs':
				"import { describe, it, expect } from 'vitest';\n" +
				"import { double } from './math.mjs';\n" +
				"describe('math', () => {\n" +
				"  it('zero stays zero', () => { expect(double(0)).toBe(0); });\n" +
				'});\n',
		});
		const git = (...args) =>
			execFileSync('git', args, {
				cwd: root,
				encoding: 'utf8',
				env: {
					...process.env,
					GIT_AUTHOR_NAME: 'test',
					GIT_AUTHOR_EMAIL: 'test@example.com',
					GIT_COMMITTER_NAME: 'test',
					GIT_COMMITTER_EMAIL: 'test@example.com',
				},
			});
		git('checkout', '-q', '-b', 'main');
		git('add', '-A');
		git('commit', '-q', '-m', 'base');
		git('checkout', '-q', '-b', 'fix-double');

		// Verify config matching chooses unit vs browser config accurately.
		assert.equal(
			findVitestConfigForFile(root, 'packages/pkg/src/math.test.mjs').configFile,
			'packages/pkg/vitest.unit.config.mjs'
		);
		assert.equal(
			findVitestConfigForFile(root, 'packages/pkg/src/ui.browser.test.mjs').configFile,
			'packages/pkg/vitest.browser.config.mjs'
		);

		writeFileSync(join(root, 'packages/pkg/src/math.mjs'), 'export const double = (n) => n * 2;\n');
		writeFileSync(
			join(root, 'packages/pkg/src/math.test.mjs'),
			"import { describe, it, expect } from 'vitest';\n" +
				"import { double } from './math.mjs';\n" +
				"describe('math', () => {\n" +
				"  it('zero stays zero', () => { expect(double(0)).toBe(0); });\n" +
				"  it('doubles positive numbers', () => { expect(double(3)).toBe(6); });\n" +
				"  it('tautology', () => { expect(true).toBe(true); });\n" +
				'});\n'
		);
		writeFileSync(
			join(root, 'packages/pkg/src/load-fail.test.mjs'),
			"import { it, expect } from 'vitest';\n" +
				"import { brandNew } from './brand-new.mjs';\n" +
				"it('imports missing base file', () => { expect(brandNew()).toBe(1); });\n"
		);
		writeFileSync(
			join(root, 'packages/pkg/src/brand-new.mjs'),
			'export const brandNew = () => 1;\n'
		);
		git('add', 'packages/pkg/src/load-fail.test.mjs', 'packages/pkg/src/brand-new.mjs');

		const proof = await proveAddedTests({
			root,
			base: 'main',
			prover: (options) =>
				proveAddedJsFiles({
					...options,
					vitestBinResolver: () => vitestBin,
				}),
		});
		const byName = new Map(proof.cases.map((entry) => [entry.name, entry]));
		assert.equal(byName.get('doubles positive numbers')?.result, 'failed-as-expected');
		assert.equal(byName.get('tautology')?.result, 'passed-without-the-change');
		assert.equal(byName.get('imports missing base file')?.result, 'failed-otherwise');
		assert.equal(
			byName.get('doubles positive numbers')?.check,
			'vitest (packages/pkg/vitest.unit.config.mjs)'
		);

		const worktrees = git('worktree', 'list', '--porcelain')
			.split('\n')
			.filter((line) => line.startsWith('worktree '));
		assert.equal(worktrees.length, 1);
	});

	test('prove-added built-in engine: installs root lockfile dependencies for source-only imports and surfaces install errors', async () => {
		const root = fixture({
			'deps/dep/package.json': JSON.stringify({
				name: 'local-dep',
				version: '1.0.0',
				type: 'module',
				main: 'index.mjs',
			}),
			'deps/dep/index.mjs': 'export const tag = (s) => `[${s}]`;\n',
			'package.json': JSON.stringify({
				name: 'fixture-app',
				version: '1.0.0',
				private: true,
				type: 'module',
				dependencies: { 'local-dep': 'file:./deps/dep' },
			}),
			'package-lock.json': JSON.stringify({
				name: 'fixture-app',
				version: '1.0.0',
				lockfileVersion: 3,
				requires: true,
				packages: {
					'': {
						name: 'fixture-app',
						version: '1.0.0',
						dependencies: { 'local-dep': 'file:./deps/dep' },
					},
					'deps/dep': {
						version: '1.0.0',
					},
					'node_modules/local-dep': {
						resolved: 'deps/dep',
						link: true,
					},
				},
			}),
			'src/join.mjs':
				"import { tag } from 'local-dep';\nexport const join = (a, b) => tag(a + '-' + b);\n",
			'src/join.test.mjs':
				"import { it } from 'node:test';\n" +
				"import assert from 'node:assert/strict';\n" +
				"import { join } from './join.mjs';\n" +
				"it('base', () => { assert.equal(join('a', 'b'), '[a-b]'); });\n",
		});
		const git = (...args) =>
			execFileSync('git', args, {
				cwd: root,
				encoding: 'utf8',
				env: {
					...process.env,
					GIT_AUTHOR_NAME: 'test',
					GIT_AUTHOR_EMAIL: 'test@example.com',
					GIT_COMMITTER_NAME: 'test',
					GIT_COMMITTER_EMAIL: 'test@example.com',
				},
			});
		git('checkout', '-q', '-b', 'main');
		git('add', '-A');
		git('commit', '-q', '-m', 'base');
		git('checkout', '-q', '-b', 'fix-join');

		writeFileSync(
			join(root, 'src/join.mjs'),
			"import { tag } from 'local-dep';\nexport const join = (a, b) => tag(a + ':' + b);\n"
		);
		writeFileSync(
			join(root, 'src/join.test.mjs'),
			"import { it } from 'node:test';\n" +
				"import assert from 'node:assert/strict';\n" +
				"import { join } from './join.mjs';\n" +
				"it('base', () => { assert.equal(join('a', 'b'), '[a-b]'); });\n" +
				"it('uses colon', () => { assert.equal(join('a', 'b'), '[a:b]'); });\n" +
				"it('already true on base', () => { assert.equal(join('a', 'b').startsWith('['), true); });\n"
		);

		const proof = await proveAddedTests({ root, base: 'main' });
		const byName = new Map(proof.cases.map((e) => [e.name, e]));
		assert.equal(byName.get('uses colon')?.result, 'failed-as-expected');
		assert.equal(byName.get('already true on base')?.result, 'passed-without-the-change');

		// A broken lockfile on the base surfaces install failure as failed-otherwise for every job.
		const badRoot = fixture({
			'package.json': JSON.stringify({ name: 'bad-lock', version: '1.0.0', private: true }),
			'package-lock.json': '{not valid json',
			'src/a.test.mjs': "import { it } from 'node:test';\nit('old', () => {});\n",
		});
		const badGit = (...args) =>
			execFileSync('git', args, {
				cwd: badRoot,
				encoding: 'utf8',
				env: {
					...process.env,
					GIT_AUTHOR_NAME: 'test',
					GIT_AUTHOR_EMAIL: 'test@example.com',
					GIT_COMMITTER_NAME: 'test',
					GIT_COMMITTER_EMAIL: 'test@example.com',
				},
			});
		badGit('checkout', '-q', '-b', 'main');
		badGit('add', '-A');
		badGit('commit', '-q', '-m', 'base');
		badGit('checkout', '-q', '-b', 'work');
		writeFileSync(
			join(badRoot, 'src/a.test.mjs'),
			"import { it } from 'node:test';\nit('old', () => {});\nit('added', () => {});\n"
		);
		const badProof = await proveAddedTests({ root: badRoot, base: 'main' });
		const badCase = badProof.cases[0];
		assert.equal(badCase.result, 'failed-otherwise');
		assert.match(badCase.why ?? '', /dependencies did not install/);
	});

	test('prove-added built-in engine: Vitest multi-project aggregation, suffix config, runtime skipIf and adjacent snapshot overlay', async () => {
		const repoRoot = dirname(scripts);
		const vitestBin = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');

		// Multi-project aggregation: project 1 passes, project 2 fails -> failed-as-expected.
		const multi = interpretVitestJson({
			json: {
				testResults: [
					{
						name: '/tmp/wt/src/a.test.ts',
						status: 'passed',
						assertionResults: [{ ancestorTitles: [], title: 'catches bug', status: 'passed' }],
					},
					{
						name: '/tmp/wt/src/a.test.ts',
						status: 'failed',
						assertionResults: [{ ancestorTitles: [], title: 'catches bug', status: 'failed' }],
					},
				],
			},
			file: 'src/a.test.ts',
			absFile: '/tmp/wt/src/a.test.ts',
			rels: ['src/a.test.ts'],
			check: 'vitest',
			ran: { code: 1, stdout: '', stderr: '' },
			beforeCases: [],
			timeoutSeconds: 30,
		});
		assert.equal(multi.result, 'failed-as-expected');
		assert.deepEqual(multi.addedCases, ['src/a.test.ts > catches bug']);

		// Multi-project pass + skip for the same title must not hide a pass in skippedCases.
		const passAndSkip = interpretVitestJson({
			json: {
				testResults: [
					{
						name: '/tmp/wt/src/a.test.ts',
						status: 'passed',
						assertionResults: [{ ancestorTitles: [], title: 'tautology', status: 'passed' }],
					},
					{
						name: '/tmp/wt/src/a.test.ts',
						status: 'passed',
						assertionResults: [{ ancestorTitles: [], title: 'tautology', status: 'skipped' }],
					},
				],
			},
			file: 'src/a.test.ts',
			absFile: '/tmp/wt/src/a.test.ts',
			rels: ['src/a.test.ts'],
			check: 'vitest',
			ran: { code: 0, stdout: '', stderr: '' },
			beforeCases: [],
			timeoutSeconds: 30,
		});
		assert.equal(passAndSkip.result, 'passed-without-the-change');
		assert.deepEqual(passAndSkip.skippedCases, []);
		const classifiedPassAndSkip = classifyAddedCasesForFile(
			'src/a.test.ts',
			[
				{
					file: 'src/a.test.ts',
					language: 'JavaScript',
					name: 'tautology',
					line: 1,
					skipped: false,
				},
			],
			passAndSkip
		);
		assert.equal(classifiedPassAndSkip[0].result, 'passed-without-the-change');

		const root = fixture({
			'pkg/vitest.config.unit.mjs':
				"export default { test: { include: ['src/**/*.test.mjs'] } };\n",
			'pkg/src/val.mjs': 'export const val = () => "old";\n',
			'pkg/src/val.test.mjs':
				"import { it, expect } from 'vitest';\n" +
				"import { val } from './val.mjs';\n" +
				"it('base', () => { expect(typeof val()).toBe('string'); });\n",
		});
		const git = (...args) =>
			execFileSync('git', args, {
				cwd: root,
				encoding: 'utf8',
				env: {
					...process.env,
					GIT_AUTHOR_NAME: 'test',
					GIT_AUTHOR_EMAIL: 'test@example.com',
					GIT_COMMITTER_NAME: 'test',
					GIT_COMMITTER_EMAIL: 'test@example.com',
				},
			});
		git('checkout', '-q', '-b', 'main');
		git('add', '-A');
		git('commit', '-q', '-m', 'base');
		git('checkout', '-q', '-b', 'fix-val');

		assert.equal(
			findVitestConfigForFile(root, 'pkg/src/val.test.mjs').configFile,
			'pkg/vitest.config.unit.mjs'
		);

		writeFileSync(join(root, 'pkg/src/val.mjs'), 'export const val = () => "new";\n');
		mkdirSync(join(root, 'pkg/src/__snapshots__'), { recursive: true });
		writeFileSync(
			join(root, 'pkg/src/__snapshots__/val.test.mjs.snap'),
			'// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n\nexports[`matches new snapshot 1`] = `"new"`;\n'
		);
		writeFileSync(
			join(root, 'pkg/src/val.test.mjs'),
			"import { it, expect } from 'vitest';\n" +
				"import { val } from './val.mjs';\n" +
				"it('base', () => { expect(typeof val()).toBe('string'); });\n" +
				"it('matches new snapshot', () => { expect(val()).toMatchSnapshot(); });\n" +
				"it.skipIf(val() === 'old')('runtime skipped on base', () => { expect(val()).toBe('new'); });\n"
		);
		git('add', 'pkg/src/__snapshots__/val.test.mjs.snap');

		const proof = await proveAddedTests({
			root,
			base: 'main',
			prover: (options) =>
				proveAddedJsFiles({
					...options,
					vitestBinResolver: () => vitestBin,
				}),
		});
		const byName = new Map(proof.cases.map((e) => [e.name, e]));
		assert.equal(byName.get('matches new snapshot')?.result, 'failed-as-expected');
		assert.equal(byName.get('runtime skipped on base')?.result, 'could-not-replay');
		assert.match(byName.get('runtime skipped on base')?.why ?? '', /skipped at run time/);
	});

	test('prove-added built-in engine: node --test proves fix, flags tautology, load failure, --with and non-JS', async () => {
		const root = fixture({
			'src/calc.mjs': 'export const add = (a, b) => a - b;\n',
			'src/calc.test.mjs':
				"import { describe, it } from 'node:test';\n" +
				"import assert from 'node:assert/strict';\n" +
				"import { add } from './calc.mjs';\n" +
				"describe('calc', () => {\n" +
				"  it('base zero', () => { assert.equal(add(0, 0), 0); });\n" +
				'});\n',
		});
		const git = (...args) =>
			execFileSync('git', args, {
				cwd: root,
				encoding: 'utf8',
				env: {
					...process.env,
					GIT_AUTHOR_NAME: 'test',
					GIT_AUTHOR_EMAIL: 'test@example.com',
					GIT_COMMITTER_NAME: 'test',
					GIT_COMMITTER_EMAIL: 'test@example.com',
				},
			});
		git('checkout', '-q', '-b', 'main');
		git('add', '-A');
		git('commit', '-q', '-m', 'base');
		git('checkout', '-q', '-b', 'fix-add');

		writeFileSync(join(root, 'src/calc.mjs'), 'export const add = (a, b) => a + b;\n');
		writeFileSync(join(root, 'src/helper.mjs'), 'export const expected = 5;\n');
		writeFileSync(
			join(root, 'src/calc.test.mjs'),
			"import { describe, it } from 'node:test';\n" +
				"import assert from 'node:assert/strict';\n" +
				"import { add } from './calc.mjs';\n" +
				"import { expected } from './helper.mjs';\n" +
				"describe('calc', () => {\n" +
				"  it('base zero', () => { assert.equal(add(0, 0), 0); });\n" +
				"  it('fixes add', () => { assert.equal(add(2, 3), expected); });\n" +
				"  it('tautology passes on base', () => { assert.equal(1 + 1, 2); });\n" +
				'});\n'
		);
		writeFileSync(
			join(root, 'src/broken.test.mjs'),
			"import { it } from 'node:test';\n" +
				"import { onlyOnBranch } from './only-on-branch.mjs';\n" +
				"it('uses new module', () => { onlyOnBranch(); });\n"
		);
		writeFileSync(join(root, 'src/only-on-branch.mjs'), 'export const onlyOnBranch = () => 1;\n');
		mkdirSync(join(root, 'tests'), { recursive: true });
		writeFileSync(join(root, 'tests/test_py.py'), 'def test_py_case():\n    assert True\n');
		git(
			'add',
			'src/helper.mjs',
			'src/broken.test.mjs',
			'src/only-on-branch.mjs',
			'tests/test_py.py'
		);

		const cli = await runAsync(
			'report-test-changes.mjs',
			root,
			'--base',
			'main',
			'--prove-added',
			'--with',
			'src/helper.mjs',
			'--json'
		);
		assert.equal(cli.status, 0, cli.stderr);
		const report = JSON.parse(cli.stdout);
		const byName = new Map(report.addedProof.cases.map((entry) => [entry.name, entry]));
		assert.equal(byName.get('fixes add')?.result, 'failed-as-expected');
		assert.equal(byName.get('tautology passes on base')?.result, 'passed-without-the-change');
		assert.equal(byName.get('uses new module')?.result, 'failed-otherwise');
		assert.equal(byName.get('test_py_case')?.result, 'could-not-replay');
		assert.match(byName.get('test_py_case')?.why ?? '', /findings-prove-added\.mjs/);

		// Temp proof worktree was removed cleanly.
		const worktrees = git('worktree', 'list', '--porcelain')
			.split('\n')
			.filter((line) => line.startsWith('worktree '));
		assert.equal(worktrees.length, 1);
	});

	test('prove-added built-in engine: node:test zero active tests and before-hook throw report failed-otherwise', async () => {
		// Direct unit check for synthetic file-level test:pass emitted by node --test when zero tests register.
		const syntheticZero = interpretNodeTestEvents({
			events: [
				{
					type: 'test:pass',
					name: 'src/guarded.test.mjs',
					file: '/tmp/wt/src/guarded.test.mjs',
					line: 1,
					column: 1,
					nesting: 0,
					skip: false,
					todo: false,
					kind: 'test',
					failureType: null,
				},
			],
			file: 'src/guarded.test.mjs',
			absFile: '/tmp/wt/src/guarded.test.mjs',
			rels: ['src/guarded.test.mjs'],
			check: 'node --test',
			ran: { code: 0, stdout: '', stderr: '' },
			beforeCases: [],
			timeoutSeconds: 30,
		});
		assert.equal(syntheticZero.result, 'failed-otherwise');
		assert.match(syntheticZero.why ?? '', /zero active tests/);

		// Pre-existing failure alongside a before() hook failure still reports failed-otherwise, never masks added cases as passed.
		const priorPlusHook = interpretNodeTestEvents({
			events: [
				{
					type: 'test:fail',
					name: 'old broken',
					file: '/tmp/wt/src/hook.test.mjs',
					line: 2,
					column: 1,
					nesting: 1,
					skip: false,
					todo: false,
					kind: 'test',
					failureType: 'testCodeFailure',
				},
				{
					type: 'test:fail',
					name: 'added under hook',
					file: '/tmp/wt/src/hook.test.mjs',
					line: 5,
					column: 1,
					nesting: 1,
					skip: false,
					todo: false,
					kind: 'test',
					failureType: 'cancelledByParent',
				},
			],
			file: 'src/hook.test.mjs',
			absFile: '/tmp/wt/src/hook.test.mjs',
			rels: ['src/hook.test.mjs'],
			check: 'node --test',
			ran: { code: 1, stdout: '', stderr: '' },
			beforeCases: [{ name: 'old broken', line: 2, skipped: false }],
			timeoutSeconds: 30,
		});
		assert.equal(priorPlusHook.result, 'failed-otherwise');

		const root = fixture({
			'src/hook.test.mjs': "import { it } from 'node:test';\nit('old', () => {});\n",
			'src/guarded.test.mjs': "import { it } from 'node:test';\nit('old', () => {});\n",
		});
		const git = (...args) =>
			execFileSync('git', args, {
				cwd: root,
				encoding: 'utf8',
				env: {
					...process.env,
					GIT_AUTHOR_NAME: 'test',
					GIT_AUTHOR_EMAIL: 'test@example.com',
					GIT_COMMITTER_NAME: 'test',
					GIT_COMMITTER_EMAIL: 'test@example.com',
				},
			});
		git('checkout', '-q', '-b', 'main');
		git('add', '-A');
		git('commit', '-q', '-m', 'base');
		git('checkout', '-q', '-b', 'work');

		writeFileSync(
			join(root, 'src/hook.test.mjs'),
			"import { describe, before, it } from 'node:test';\n" +
				"describe('s', () => {\n" +
				"  before(() => { throw new Error('setup boom'); });\n" +
				"  it('old', () => {});\n" +
				"  it('empty under broken hook', () => {});\n" +
				'});\n'
		);
		writeFileSync(
			join(root, 'src/guarded.test.mjs'),
			"import { it } from 'node:test';\nif (false) it('never registers', () => {});\n"
		);

		const proof = await proveAddedTests({ root, base: 'main' });
		const byName = new Map(proof.cases.map((e) => [e.name, e]));
		assert.equal(byName.get('empty under broken hook')?.result, 'failed-otherwise');
		assert.equal(byName.get('never registers')?.result, 'failed-otherwise');
	});

	test('prove-added built-in engine: bracketed route paths run under node:test and restore cleanly', async () => {
		const root = fixture({
			'app/[id]/page.mjs': 'export const render = (id) => `old:${id}`;\n',
			'app/[id]/page.test.mjs':
				"import { it } from 'node:test';\n" +
				"import assert from 'node:assert/strict';\n" +
				"import { render } from './page.mjs';\n" +
				"it('base', () => { assert.equal(typeof render('1'), 'string'); });\n",
			'app/other.test.mjs':
				"import { it } from 'node:test';\n" +
				"import { readFileSync } from 'node:fs';\n" +
				"import assert from 'node:assert/strict';\n" +
				"it('base other', () => { assert.ok(readFileSync('app/[id]/page.test.mjs', 'utf8').includes('base')); });\n",
		});
		const git = (...args) =>
			execFileSync('git', args, {
				cwd: root,
				encoding: 'utf8',
				env: {
					...process.env,
					GIT_AUTHOR_NAME: 'test',
					GIT_AUTHOR_EMAIL: 'test@example.com',
					GIT_COMMITTER_NAME: 'test',
					GIT_COMMITTER_EMAIL: 'test@example.com',
				},
			});
		git('checkout', '-q', '-b', 'main');
		git('add', '-A');
		git('commit', '-q', '-m', 'base');
		git('checkout', '-q', '-b', 'fix-route');

		writeFileSync(join(root, 'app/[id]/page.mjs'), 'export const render = (id) => `new:${id}`;\n');
		writeFileSync(
			join(root, 'app/[id]/page.test.mjs'),
			"import { it } from 'node:test';\n" +
				"import assert from 'node:assert/strict';\n" +
				"import { render } from './page.mjs';\n" +
				"it('base', () => { assert.equal(typeof render('1'), 'string'); });\n" +
				"it('renders new prefix', () => { assert.equal(render('42'), 'new:42'); });\n"
		);
		writeFileSync(
			join(root, 'app/other.test.mjs'),
			"import { it } from 'node:test';\n" +
				"import { readFileSync } from 'node:fs';\n" +
				"import assert from 'node:assert/strict';\n" +
				"it('base other', () => { assert.ok(readFileSync('app/[id]/page.test.mjs', 'utf8').includes('base')); });\n" +
				"it('sees restored bracketed base file', () => {\n" +
				"  const content = readFileSync('app/[id]/page.test.mjs', 'utf8');\n" +
				"  assert.equal(content.includes('renders new prefix'), false);\n" +
				'});\n'
		);

		const proof = await proveAddedTests({ root, base: 'main' });
		const byName = new Map(proof.cases.map((e) => [e.name, e]));
		assert.equal(byName.get('renders new prefix')?.result, 'failed-as-expected');
		// After app/[id]/page.test.mjs is restored via --literal-pathspecs, app/other.test.mjs still finds the base copy.
		assert.equal(
			byName.get('sees restored bracketed base file')?.result,
			'passed-without-the-change'
		);
	});

	test('prove-added built-in engine: path safety guards, --head ref proving and spawn error reporting', async () => {
		// Spawn error message is surfaced rather than `exit null`.
		const spawnErr = interpretVitestJson({
			json: null,
			file: 'src/a.test.ts',
			absFile: '/tmp/wt/src/a.test.ts',
			rels: ['src/a.test.ts'],
			check: 'vitest',
			ran: { code: null, stdout: '', stderr: '', error: new Error('spawn permission denied') },
			beforeCases: [],
			timeoutSeconds: 30,
		});
		assert.equal(spawnErr.result, 'failed-otherwise');
		assert.match(spawnErr.why ?? '', /spawn permission denied/);

		const root = fixture({
			'src/add.mjs': 'export const add = (a, b) => a - b;\n',
			'src/add.test.mjs':
				"import { it } from 'node:test';\n" +
				"import assert from 'node:assert/strict';\n" +
				"import { add } from './add.mjs';\n" +
				"it('zero', () => { assert.equal(add(0, 0), 0); });\n",
		});
		const git = (...args) =>
			execFileSync('git', args, {
				cwd: root,
				encoding: 'utf8',
				env: {
					...process.env,
					GIT_AUTHOR_NAME: 'test',
					GIT_AUTHOR_EMAIL: 'test@example.com',
					GIT_COMMITTER_NAME: 'test',
					GIT_COMMITTER_EMAIL: 'test@example.com',
				},
			});
		git('checkout', '-q', '-b', 'main');
		git('add', '-A');
		git('commit', '-q', '-m', 'base');
		git('checkout', '-q', '-b', 'fix');
		writeFileSync(join(root, 'src/add.mjs'), 'export const add = (a, b) => a + b;\n');
		writeFileSync(
			join(root, 'src/add.test.mjs'),
			"import { it } from 'node:test';\n" +
				"import assert from 'node:assert/strict';\n" +
				"import { add } from './add.mjs';\n" +
				"it('zero', () => { assert.equal(add(0, 0), 0); });\n" +
				"it('adds committed ref', () => { assert.equal(add(2, 3), 5); });\n"
		);
		git('add', '-A');
		git('commit', '-q', '-m', 'fix add');
		const headSha = git('rev-parse', 'HEAD').trim();

		// --head proves against a committed ref directly.
		const headProof = await proveAddedTests({ root, base: 'main', head: headSha });
		assert.equal(headProof.cases[0].result, 'failed-as-expected');

		// --with path traversal is rejected cleanly as could-not-replay.
		const traversal = await proveAddedTests({
			root,
			base: 'main',
			head: headSha,
			withPaths: ['../outside.mjs'],
		});
		assert.equal(traversal.cases[0].result, 'could-not-replay');
		assert.match(traversal.cases[0].why ?? '', /invalid path segment/);

		// Symlink passed via --with in the working tree is rejected.
		const outside = mkdtempSync(join(tmpdir(), 'prove-outside-'));
		roots.push(outside);
		writeFileSync(join(outside, 'secret.mjs'), 'export const x = 1;\n');
		symlinkSync(join(outside, 'secret.mjs'), join(root, 'src/link.mjs'));
		const sym = await proveAddedTests({
			root,
			base: 'main',
			withPaths: ['src/link.mjs'],
		});
		assert.equal(sym.cases[0].result, 'could-not-replay');
		assert.match(sym.cases[0].why ?? '', /link or not a file/);
	});
});

test('prove-added built-in engine: importsNodeTest ignores node:test inside string literals', () => {
	assert.equal(
		importsNodeTest(
			"import { expect, it } from 'vitest';\n" +
				'it("mentions", () => { expect("import from \'node:test\'").toBeTruthy(); });\n'
		),
		false
	);
	assert.equal(
		importsNodeTest(
			"import { it } from 'vitest';\n" + 'const msg = "use require(\'node:test\')";\n'
		),
		false
	);
	assert.equal(
		importsNodeTest("import { it } from 'vitest';\n" + 'const s = `loaded from "node:test"`;\n'),
		false
	);
	assert.equal(importsNodeTest("import 'node:test';\n"), true);
	assert.equal(importsNodeTest("const mod = await import('node:test');\n"), true);
});

test('#6788: a full scan without test configs or launchers fails', () => {
	assert.equal(run('check-test-configs.mjs', fixture({})).status, 1);
});

test('#6788: a tracked launcher deleted from an extra path cannot satisfy the scan', () => {
	const root = fixture({ 'tools/run.mjs': 'export {};' });
	rmSync(join(root, 'tools/run.mjs'));
	assert.ok(checkTestConfigs(root, ['tools/']).problems.length);
});
