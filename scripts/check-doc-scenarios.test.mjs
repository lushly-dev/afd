import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverDocScenarios, validateScenarioYaml } from './check-doc-scenarios.mjs';

const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const script = join(here, 'check-doc-scenarios.mjs');

const cleanEnv = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
);

const git = (root, ...args) =>
	execFileSync(
		'git',
		[
			'-c',
			'user.name=t',
			'-c',
			'user.email=t@example.invalid',
			'-c',
			'commit.gpgsign=false',
			'-c',
			'core.hooksPath=/dev/null',
			...args,
		],
		{ cwd: root, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
	).trim();

function fixtureRepo(files) {
	const root = tempDir('afd-doc-scenarios-');
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	git(root, 'init', '-q', '-b', 'main');
	git(root, 'add', '-A');
	return root;
}

const run = (cwd, args = []) =>
	spawnSync(process.execPath, [script, ...args], {
		cwd,
		encoding: 'utf8',
		env: cleanEnv,
		timeout: 30_000,
	});

const VALID_SCENARIO = `
name: Valid P14 scenario
description: Exercises P14 fields cleanly
job: valid-p14
tags: [smoke]
clock: "2026-06-01T00:00:00Z"
steps:
  - command: item-create
    actor: agent
    input: { title: "Alpha" }
    expect:
      success: true
      data: { id: { exists: true } }
      warnings: { length: 0 }
  - command: item-review
    actor: { kind: human, id: "u1", label: "Owner" }
    advanceClockMs: 5000
    input: { id: "\${{ steps[0].data.id }}" }
    expect:
      success: true
      data: { id: "\${{ steps[0].data.id }}" }
      alternatives:
        - reason: { contains: "tone" }
      sources:
        - type: document
          id: "\${{ steps[0].data.id }}"
  - command: item-delete
    expect:
      success: false
      error:
        code: FORBIDDEN
        details: { id: "\${{ steps[0].data.id }}" }
`;

test('passing case: valid scenarios under docs/ and nested endpoints/**/docs/ pass', () => {
	const root = fixtureRepo({
		'docs/features/sample/scenarios/01-basic.scenario.yaml': VALID_SCENARIO,
		'endpoints/umbel/docs/plugins/ideas/scenarios/02-deep.scenario.yaml': VALID_SCENARIO,
		'docs/a/b/c/d/deeper.scenario.yaml': VALID_SCENARIO,
	});
	const result = run(root);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /3 scenario files validated \(9 steps\)/);
});

test('violating fixtures fail with specific file and reason', () => {
	// 1. Broken YAML syntax
	const badYaml = fixtureRepo({
		'docs/scenarios/broken.scenario.yaml': 'name: Broken\nsteps:\n  - command: [unclosed\n',
	});
	const resYaml = run(badYaml);
	assert.equal(resYaml.status, 1);
	assert.match(resYaml.stderr, /docs\/scenarios\/broken\.scenario\.yaml: YAML parse error at line/);

	// 2. Unknown field typo in expectation
	const typo = fixtureRepo({
		'docs/scenarios/ok.scenario.yaml': VALID_SCENARIO,
		'endpoints/demo/docs/scenarios/typo.scenario.yaml': `
name: Typo
description: Bad expect key
job: typo
steps:
  - command: a-b
    expect:
      success: true
      datta: { id: 1 }
`,
	});
	const resTypo = run(typo);
	assert.equal(resTypo.status, 1);
	assert.match(
		resTypo.stderr,
		/endpoints\/demo\/docs\/scenarios\/typo\.scenario\.yaml: Unknown field 'datta'/
	);
	assert.doesNotMatch(resTypo.stderr, /ok\.scenario\.yaml/);

	// 3. Forward step reference in expect
	const forwardRef = fixtureRepo({
		'docs/scenarios/forward.scenario.yaml': `
name: Forward ref
description: References future step
job: forward-ref
steps:
  - command: a-b
    expect:
      success: true
      data: { id: "\${{ steps[1].data.id }}" }
  - command: c-d
    expect: { success: true }
`,
	});
	const resForward = run(forwardRef);
	assert.equal(resForward.status, 1);
	assert.match(resForward.stderr, /Invalid reference to step 1/);

	// 4. Invalid actor and negative advanceClockMs
	const badActor = fixtureRepo({
		'docs/scenarios/actor.scenario.yaml': `
name: Bad actor
description: Invalid actor kind
job: bad-actor
steps:
  - command: a-b
    actor: robot
    expect: { success: true }
`,
	});
	const resActor = run(badActor);
	assert.equal(resActor.status, 1);
	assert.match(resActor.stderr, /Step 1 'actor' must be one of/);

	// 5. Deeply nested violating scenario
	const deeper = fixtureRepo({
		'endpoints/x/y/docs/sub/deeper/bad.scenario.yaml': `
name: Deep bad
description: Unsupported verify field
job: deep-bad
verify: { assertions: ["x"] }
steps:
  - command: a-b
    expect: { success: true }
`,
	});
	const resDeeper = run(deeper);
	assert.equal(resDeeper.status, 1);
	// 6. Unicode filename (Git quotes non-ASCII paths unless -z is used)
	const unicode = fixtureRepo({
		'docs/café.scenario.yaml': `
name: Café bad
description: Invalid expectation field under Unicode filename
job: cafe-bad
steps:
  - command: a-b
    expect:
      success: true
      datta: { id: 1 }
`,
	});
	const resUnicode = run(unicode);
	assert.equal(resUnicode.status, 1);
	assert.match(resUnicode.stderr, /docs\/café\.scenario\.yaml: Unknown field 'datta'/);
});

test('empty population fails loudly instead of passing unchecked', () => {
	const root = fixtureRepo({ 'README.md': '# empty\n' });
	const result = run(root);
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/no \*\.scenario\.yaml files found under docs\/ or endpoints\/\*\*\/docs\//
	);
});

test('no-op control: invalid scenario outside docs/ and endpoints/**/docs/ does not trigger false positives', () => {
	const root = fixtureRepo({
		'docs/scenarios/valid.scenario.yaml': VALID_SCENARIO,
		'packages/example/scenarios/unrelated.scenario.yaml': 'not: [valid: yaml\n',
	});
	const result = run(root);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /1 scenario files validated/);
});

test('real repository doc scenarios validate cleanly and include Ideas scenarios', () => {
	const files = discoverDocScenarios(repoRoot);
	assert.ok(files.length >= 100, `expected >= 100 doc scenarios, found ${files.length}`);
	assert.ok(
		files.some((f) => f.startsWith('docs/features/complete/ideas/scenarios/')),
		'includes archived Ideas draft scenarios'
	);
	assert.ok(
		files.some((f) => f.startsWith('endpoints/umbel/docs/plugins/ideas/scenarios/')),
		'includes Umbel Ideas plugin scenarios'
	);

	const result = run(repoRoot);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /scenario files validated/);
});

test("a step's meta and an expectation's metadata are checked like the runner checks them (#3198)", () => {
	const scenario = (step) =>
		`name: Keyed\ndescription: A keyed repeat\njob: keyed\nsteps:\n  - command: todo-create\n${step}`;
	assert.deepEqual(
		validateScenarioYaml(
			scenario(
				'    meta: { dev.afd/idempotencyKey: k1 }\n    expect:\n      success: true\n      metadata: { idempotentReplay: true }\n'
			)
		),
		{ valid: true, stepCount: 1 }
	);
	assert.match(
		validateScenarioYaml(scenario('    meta: k1\n    expect: { success: true }\n')).error,
		/Step 1 'meta' must be an object/
	);
	assert.match(
		validateScenarioYaml(scenario('    expect: { success: true, metadata: yes }\n')).error,
		/Step 1 'expect.metadata' must be an object/
	);
	assert.match(
		validateScenarioYaml(scenario('    meta: null\n    expect: { success: true }\n')).error,
		/Step 1 'meta' must be an object/
	);
	assert.match(
		validateScenarioYaml(scenario('    expect: { success: true, metadata: null }\n')).error,
		/Step 1 'expect.metadata' must be an object/
	);
});

test("a step's scope is checked like the runner checks it, and its references too", () => {
	const scenario = (steps) =>
		`name: Scoped\ndescription: Two callers\njob: scoped\nsteps:\n  - command: note-create\n    expect: { success: true }\n${steps}`;
	const second = (fields) => `  - command: note-get\n${fields}    expect: { success: true }\n`;
	assert.deepEqual(validateScenarioYaml(scenario(second('    scope: workspace:personal\n'))), {
		valid: true,
		stepCount: 2,
	});
	assert.deepEqual(
		validateScenarioYaml(
			scenario(second('    scope: { key: "${{ steps[0].data.id }}", scopes: [read] }\n'))
		),
		{ valid: true, stepCount: 2 }
	);
	for (const bad of [
		'    scope: ""\n',
		'    scope: "   "\n',
		'    scope: true\n',
		'    scope: false\n',
		'    scope: 3\n',
		'    scope: [read]\n',
		'    scope: null\n',
	]) {
		assert.match(
			validateScenarioYaml(scenario(second(bad))).error,
			/Step 2 'scope' must be a non-empty string or an object/
		);
	}
	assert.match(
		validateScenarioYaml(scenario(second('    scope: { key: "${{ steps[1].data.id }}" }\n'))).error,
		/Step 2: Invalid reference to step 1 \(can only reference earlier steps\)/
	);
	// The misspelling is still refused, so the allowed key did not loosen the check.
	assert.match(
		validateScenarioYaml(scenario(second('    scopes: workspace:personal\n'))).error,
		/Unknown field 'scopes' in step 2/
	);
});

test('list matchers and actor step references are checked like the runner checks them (#3647)', () => {
	const scenario = (steps) =>
		`name: Matchers and actor refs\ndescription: Parity with runner\njob: matchers-actor-refs\nsteps:\n${steps}`;

	// Valid combinations of all six list matchers with other matchers and nested matchers
	assert.deepEqual(
		validateScenarioYaml(
			scenario(`  - command: items-list
    expect:
      success: true
      data:
        items:
          length: 2
          minLength: 1
          maxLength: 5
          containsAll:
            - { id: { exists: true } }
            - { name: { contains: "alpha" } }
          containsMatch: { status: "active" }
          notContainsMatch: { status: "deleted" }
          every: { score: { gte: 0 } }
`)
		),
		{ valid: true, stepCount: 1 }
	);

	// Invalid minLength / maxLength values are refused
	assert.match(
		validateScenarioYaml(
			scenario(`  - command: items-list
    expect:
      success: true
      data:
        items: { minLength: -1, maxLength: two }
`)
		).error,
		/'minLength' expects a non-negative integer.*'maxLength' expects a non-negative integer/
	);

	// Non-array containsAll is refused
	assert.match(
		validateScenarioYaml(
			scenario(`  - command: items-list
    expect:
      success: true
      data:
        items: { containsAll: "not-an-array" }
`)
		).error,
		/'containsAll' expects an array of expectations/
	);

	// Misspelt list matcher beside a valid list matcher is refused
	assert.match(
		validateScenarioYaml(
			scenario(`  - command: items-list
    expect:
      success: true
      data:
        items: { minLength: 2, containsAl: [a] }
`)
		).error,
		/'minLength' is a matcher key but 'containsAl' is not/
	);

	// Nested malformed matchers inside containsMatch, notContainsMatch, every, containsAll are refused
	for (const [label, body, pattern] of [
		[
			'containsMatch',
			'containsMatch: { count: { gte: "nope" } }',
			/data\.items\.containsMatch\.count: 'gte' expects a number/,
		],
		[
			'notContainsMatch',
			'notContainsMatch: { id: { exists: "yes" } }',
			/data\.items\.notContainsMatch\.id: 'exists' expects true or false/,
		],
		[
			'every',
			'every: { name: { matches: "[" } }',
			/data\.items\.every\.name: 'matches' is not a valid regular expression/,
		],
		[
			'containsAll',
			'containsAll: [{ count: { minLength: -2 } }]',
			/data\.items\.containsAll\[0\]\.count: 'minLength' expects a non-negative integer/,
		],
	]) {
		const res = validateScenarioYaml(
			scenario(`  - command: items-list
    expect:
      success: true
      data:
        items: { ${body} }
`)
		);
		assert.equal(res.valid, false, `expected ${label} nested bad matcher to fail`);
		assert.match(res.error, pattern);
	}

	// Forward step reference in actor is refused; backward reference is accepted
	assert.match(
		validateScenarioYaml(
			scenario(`  - command: note-create
    actor: { kind: agent, id: "\${{ steps[3].data.id }}" }
    expect: { success: true }
`)
		).error,
		/Step 1: Invalid reference to step 3 \(can only reference earlier steps\)/
	);
	assert.deepEqual(
		validateScenarioYaml(
			scenario(`  - command: user-create
    expect: { success: true }
  - command: note-create
    actor: { kind: agent, id: "\${{ steps[0].data.id }}" }
    expect: { success: true }
`)
		),
		{ valid: true, stepCount: 2 }
	);
});
