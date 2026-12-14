import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	actionPinProblems,
	discoverWorkflowYamlFiles,
	validateWorkflowYaml,
	workflowYamlProblems,
} from './check-workflow-yaml.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../..');
const script = join(here, 'check-workflow-yaml.mjs');

const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function fixture(files) {
	const root = mkdtempSync(join(tmpdir(), 'afd-workflow-yaml-'));
	temps.push(root);
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, 'utf8');
	}
	return root;
}

const VALID_WORKFLOW = `name: Sample
on:
  pull_request:
    branches: [main]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - name: Run hosted exit tests
        run: |
          cargo test --locked -- exit_hosted:: --skip slow
`;

const VALID_ACTION = `name: Setup
description: Composite action
runs:
  using: composite
  steps:
    - shell: bash
      run: echo ok
`;

describe('validateWorkflowYaml', () => {
	it('accepts valid workflow and composite action YAML', () => {
		assert.equal(validateWorkflowYaml(VALID_WORKFLOW).valid, true);
		assert.equal(validateWorkflowYaml(VALID_ACTION).valid, true);
	});

	it('rejects the #3304 unquoted colon-space inside a plain run scalar and accepts the block-scalar fix', () => {
		const broken = VALID_WORKFLOW.replace(
			'        run: |\n          cargo test --locked -- exit_hosted:: --skip slow\n',
			'        run: cargo test --locked -- exit_hosted:: --skip slow\n'
		);
		const bad = validateWorkflowYaml(broken);
		assert.equal(bad.valid, false);
		assert.match(bad.errors[0], /line 10/i);
		assert.match(bad.errors[0], /mapping/i);

		// Control: the same workflow with a block scalar passes.
		assert.equal(validateWorkflowYaml(VALID_WORKFLOW).valid, true);
	});

	it('rejects literal forbidden control characters while allowing valid quoted YAML escapes', () => {
		const literalNul = validateWorkflowYaml('name: a\u0000b\n');
		assert.equal(literalNul.valid, false);
		assert.match(literalNul.errors[0], /line 1, column 8: forbidden control character U\+0000/);

		const secondLineBell = validateWorkflowYaml('name: ok\nother: x\u0007y\n');
		assert.equal(secondLineBell.valid, false);
		assert.match(secondLineBell.errors[0], /line 2, column 9: forbidden control character U\+0007/);

		// Control: an escaped NUL inside a double-quoted YAML scalar uses only printable source bytes.
		assert.equal(validateWorkflowYaml('name: "a\\0b"\n').valid, true);
	});

	const invalidCases = [
		['duplicate mapping keys', 'name: A\nname: B\n', /unique/i],
		['tab indentation', 'on:\n\tpush:\n', /tab/i],
		['multi-document stream', 'name: A\n---\nname: B\n', /multiple documents/i],
		['unclosed flow sequence', 'on:\n  push:\n    branches: [main\n', /flow sequence/i],
		['unresolved alias', 'on:\n  pull_request:\n    branches:\n      - *missing\n', /alias/i],
		['empty file', '', /top-level mapping/],
		['comment-only file', '# nothing here\n', /top-level mapping/],
		['top-level scalar', 'just a string\n', /top-level mapping/],
		['top-level sequence', '- item\n', /top-level mapping/],
		['tagged timestamp scalar', '!!timestamp 2026-01-01\n', /top-level mapping/],
		['tagged binary scalar', '!!binary dGVzdA==\n', /top-level mapping/],
		['tagged YAML set', '!!set\n? a\n', /top-level mapping/],
		['tagged YAML omap', '!!omap\n- a: 1\n', /top-level mapping/],
	];

	for (const [label, source, pattern] of invalidCases) {
		it(`rejects ${label}`, () => {
			const result = validateWorkflowYaml(source);
			assert.equal(result.valid, false, label);
			assert.ok(result.errors.length > 0, label);
			assert.match(result.errors.join('\n'), pattern);
		});
	}
});

describe('workflowYamlProblems', () => {
	it('passes on a clean repository fixture and checks nested action YAML recursively', () => {
		const root = fixture({
			'.github/workflows/ci.yml': VALID_WORKFLOW,
			'.github/actions/setup/action.yml': VALID_ACTION,
			'.github/actions/nested/deep/action.yaml': VALID_ACTION,
		});
		assert.deepEqual(workflowYamlProblems(root), []);

		// Plant invalid YAML one level deeper under .github/actions to prove recursive scanning.
		writeFileSync(
			join(root, '.github/actions/nested/deep/action.yaml'),
			'runs:\n  steps:\n    - run: cargo test -- exit_hosted:: --skip slow\n',
			'utf8'
		);
		const problems = workflowYamlProblems(root);
		assert.equal(problems.length, 1);
		assert.match(problems[0], /^\.github\/actions\/nested\/deep\/action\.yaml: invalid YAML \(/);
	});

	it('validates symlinked workflow and composite action manifests and reports broken symlinks', () => {
		const root = fixture({
			'.github/workflows/ci.yml': VALID_WORKFLOW,
			'shared/bad-action.yml':
				'runs:\n  steps:\n    - run: cargo test -- exit_hosted:: --skip slow\n',
			'shared/good-action.yml': VALID_ACTION,
		});
		mkdirSync(join(root, '.github/actions/linked'), { recursive: true });
		symlinkSync(
			join(root, 'shared/bad-action.yml'),
			join(root, '.github/actions/linked/action.yml')
		);
		const badProblems = workflowYamlProblems(root);
		assert.equal(badProblems.length, 1, badProblems.join('\n'));
		assert.match(badProblems[0], /^\.github\/actions\/linked\/action\.yml: invalid YAML \(/);

		// Control: symlink to valid YAML passes.
		rmSync(join(root, '.github/actions/linked/action.yml'));
		symlinkSync(
			join(root, 'shared/good-action.yml'),
			join(root, '.github/actions/linked/action.yml')
		);
		assert.deepEqual(workflowYamlProblems(root), []);

		// Broken symlink fails instead of being skipped silently.
		rmSync(join(root, '.github/actions/linked/action.yml'));
		symlinkSync(
			join(root, 'shared/missing-action.yml'),
			join(root, '.github/actions/linked/action.yml')
		);
		const brokenProblems = workflowYamlProblems(root);
		assert.equal(brokenProblems.length, 1, brokenProblems.join('\n'));
		assert.match(
			brokenProblems[0],
			/^\.github\/actions\/linked\/action\.yml: unreadable symlink \(/
		);
	});

	it('walks symlinked directories, allows shared non-cyclic targets, and reports cyclic directory symlinks', () => {
		const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
		const root = fixture({
			'.github/workflows/ci.yml': VALID_WORKFLOW,
			'shared-action/action.yml':
				'runs:\n  steps:\n    - run: cargo test -- exit_hosted:: --skip slow\n',
		});
		mkdirSync(join(root, '.github/actions'), { recursive: true });
		symlinkSync(join(root, 'shared-action'), join(root, '.github/actions/linked-a'), dirLinkType);

		const badProblems = workflowYamlProblems(root);
		assert.equal(badProblems.length, 1, badProblems.join('\n'));
		assert.match(badProblems[0], /^\.github\/actions\/linked-a\/action\.yml: invalid YAML \(/);

		// Control + shared non-cyclic target: two sibling symlinks to the same valid directory pass.
		writeFileSync(join(root, 'shared-action/action.yml'), VALID_ACTION, 'utf8');
		symlinkSync(join(root, 'shared-action'), join(root, '.github/actions/linked-b'), dirLinkType);
		assert.deepEqual(workflowYamlProblems(root), []);

		// Cyclic directory symlink pointing to an ancestor is reported as a cycle.
		symlinkSync(join(root, '.github/actions'), join(root, 'shared-action/loop'), dirLinkType);
		const cycleProblems = workflowYamlProblems(root);
		assert.equal(cycleProblems.length, 1, cycleProblems.join('\n'));
		assert.match(cycleProblems[0], /symlink directory cycle$/);
	});

	it('fails when no workflow files exist under .github/workflows/', () => {
		const root = fixture({ '.github/actions/setup/action.yml': VALID_ACTION });
		assert.deepEqual(workflowYamlProblems(root), [
			'no workflow YAML files found under .github/workflows/; nothing was checked',
		]);
	});

	it('validates every workflow and composite action in this repository', () => {
		const { workflows, actions } = discoverWorkflowYamlFiles(repoRoot);
		assert.ok(workflows.length >= 26, `expected >= 26 workflows, found ${workflows.length}`);
		assert.ok(actions.length >= 3, `expected >= 3 actions, found ${actions.length}`);
		assert.deepEqual(workflowYamlProblems(repoRoot), []);
	});

	it('exits 0 on valid fixtures and 1 with file and line details on invalid YAML from the CLI', () => {
		const good = fixture({ '.github/workflows/ci.yml': VALID_WORKFLOW });
		const ok = spawnSync(process.execPath, [script, good], { encoding: 'utf8' });
		assert.equal(ok.status, 0, ok.stderr);
		assert.match(ok.stdout, /1 workflow\/action YAML file\(s\) valid/);

		const bad = fixture({
			'.github/workflows/umbel.yml': VALID_WORKFLOW.replace(
				'        run: |\n          cargo test --locked -- exit_hosted:: --skip slow\n',
				'        run: cargo test --locked -- exit_hosted:: --skip slow\n'
			),
		});
		const failed = spawnSync(process.execPath, [script, bad], { encoding: 'utf8' });
		assert.equal(failed.status, 1);
		assert.match(failed.stderr, /\.github\/workflows\/umbel\.yml: invalid YAML \(.*line 10/i);
	});
});

describe('actionPinProblems', () => {
	const SHA_A = '8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce';
	const SHA_B = '949feb2413d6458794dcd2491c4babbbce0c15c1';
	const CACHE_SHA = '55cc8345863c7cc4c66a329aec7e433d2d1c52a9';
	const CACHE_OLD = '1111111111111111111111111111111111111111';

	it('accepts aligned SHA pins across workflows, composite actions, subpaths, and job-level uses while ignoring local refs and run scripts', () => {
		const root = fixture({
			'.github/workflows/ci.yml': `name: CI
on: [push]
jobs:
  queue:
    uses: ./.github/workflows/queue.yml
  reusable:
    uses: org/shared/.github/workflows/check.yml@${SHA_A} # v7.2.0
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/setup-node-pnpm
      - uses: actions/setup-node@${SHA_A} # v7.2.0
      - uses: actions/cache@${CACHE_SHA} # v6.1.0
      - name: Script mentioning uses
        run: |
          echo "uses: actions/setup-node@v4"
`,
			'.github/actions/setup-node-pnpm/action.yml': `name: Setup
runs:
  using: composite
  steps:
    - uses: actions/setup-node@${SHA_A} # v7.2.0
    - uses: actions/setup-node@${SHA_A} # v7.2.0
    - uses: actions/cache/restore@${CACHE_SHA} # v6.1.0
`,
			'.github/actions/nested/deep/action.yaml': `name: Deep
runs:
  using: composite
  steps:
    - uses: "actions/setup-node@${SHA_A}" # v7.2.0
`,
		});
		assert.deepEqual(actionPinProblems(root), []);
	});

	it('rejects unpinned, missing-comment, and non-scalar uses references', () => {
		const root = fixture({
			'.github/workflows/ci.yml': `name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v7
      - uses: actions/setup-node@${SHA_A}
      - uses:
          nested: bad
`,
		});
		const problems = actionPinProblems(root);
		assert.equal(problems.length, 3, problems.join('\n'));
		assert.match(problems[0], /^\.github\/workflows\/ci\.yml:7: pin "actions\/setup-node@v7"/);
		assert.match(problems[1], /^\.github\/workflows\/ci\.yml:8: pin "actions\/setup-node@8fccf151/);
		assert.match(problems[2], /^\.github\/workflows\/ci\.yml:9: uses must be a string scalar/);
	});

	it('detects drifted pins between workflows and composite actions, including nested actions', () => {
		const root = fixture({
			'.github/workflows/release.yml': `name: Release
on: [push]
jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@${SHA_A} # v7.2.0
`,
			'.github/actions/setup-node-pnpm/action.yml': `name: Setup
runs:
  using: composite
  steps:
    - uses: actions/setup-node@${SHA_B} # v7.1.0
    - uses: actions/setup-node@${SHA_B} # v7.1.0
`,
		});
		const problems = actionPinProblems(root);
		assert.equal(problems.length, 1, problems.join('\n'));
		assert.match(problems[0], /^actions\/setup-node: drifted pins/);
		assert.match(problems[0], /\.github\/workflows\/release\.yml:7/);
		assert.match(problems[0], /\.github\/actions\/setup-node-pnpm\/action\.yml:5/);
		assert.match(problems[0], /\.github\/actions\/setup-node-pnpm\/action\.yml:6/);

		// Plant drift one level deeper under .github/actions to prove recursive scanning.
		writeFileSync(
			join(root, '.github/actions/setup-node-pnpm/action.yml'),
			`name: Setup\nruns:\n  using: composite\n  steps:\n    - uses: actions/setup-node@${SHA_A} # v7.2.0\n`,
			'utf8'
		);
		mkdirSync(join(root, '.github/actions/nested/deep'), { recursive: true });
		writeFileSync(
			join(root, '.github/actions/nested/deep/action.yaml'),
			`name: Deep\nruns:\n  using: composite\n  steps:\n    - uses: actions/setup-node@${SHA_B} # v7.1.0\n`,
			'utf8'
		);
		const deepProblems = actionPinProblems(root);
		assert.equal(deepProblems.length, 1, deepProblems.join('\n'));
		assert.match(deepProblems[0], /\.github\/actions\/nested\/deep\/action\.yaml:5/);
	});

	it('detects drift within a single composite action, across subpaths, on version comments, and across repo casing', () => {
		const root = fixture({
			'.github/workflows/ci.yml': `name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/cache@${CACHE_SHA} # v6.1.0
      - uses: pnpm/action-setup@${SHA_A} # v6.1.1
`,
			'.github/actions/setup-node-pnpm/action.yml': `name: Setup
runs:
  using: composite
  steps:
    - uses: actions/setup-node@${SHA_A} # v7.2.0
    - uses: Actions/Setup-Node@${SHA_B} # v7.1.0
    - uses: actions/cache/restore@${CACHE_OLD} # v6.0.0
    - uses: pnpm/action-setup@${SHA_A} # v6.1.0
`,
		});
		const problems = actionPinProblems(root);
		assert.equal(problems.length, 3, problems.join('\n'));
		assert.match(problems[0], /^actions\/cache: drifted pins/);
		assert.match(problems[1], /^actions\/setup-node: drifted pins/);
		assert.match(problems[2], /^pnpm\/action-setup: drifted pins/);
	});

	it('unwraps YAML aliases on jobs, steps, and uses entries so aliased unpinned or drifted actions are caught', () => {
		const root = fixture({
			'.github/workflows/ci.yml': `name: CI
on: [push]
x-steps: &shared_steps
  - uses: actions/setup-node@${SHA_B} # v7.1.0
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@${SHA_A} # v7.2.0
  b:
    runs-on: ubuntu-latest
    steps: *shared_steps
`,
		});
		const problems = actionPinProblems(root);
		assert.equal(problems.length, 1, problems.join('\n'));
		assert.match(problems[0], /^actions\/setup-node: drifted pins/);
		assert.match(problems[0], /\.github\/workflows\/ci\.yml:4/);
		assert.match(problems[0], /\.github\/workflows\/ci\.yml:9/);
	});

	it('fails when no workflows or no external action pins exist', () => {
		const noWorkflows = fixture({ '.github/actions/setup/action.yml': VALID_ACTION });
		assert.deepEqual(actionPinProblems(noWorkflows), [
			'no workflow YAML files found under .github/workflows/; nothing was checked',
		]);

		const noExternalPins = fixture({
			'.github/workflows/ci.yml': VALID_WORKFLOW,
			'.github/actions/setup/action.yml': VALID_ACTION,
		});
		assert.deepEqual(actionPinProblems(noExternalPins), [
			'no external GitHub Actions pins found; nothing was checked',
		]);
	});
});
