import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { readTrigger } from './affected/suites.mjs';
import { validateWorkflowYaml } from './ci/check-workflow-yaml.mjs';
import { hasMergeGroup } from './ci-verdict.mjs';
import { findMissingTarget, parseWorkflow } from './gate-decisions-workflows.mjs';
import {
	AFD_BASE,
	AFD_SCOPE,
	GATE,
	mergeGroupProblems,
	PULL_REQUEST_ONLY,
	queueJob,
	readWorkflow,
	readWorkflows,
	SAVE_IF,
	UV_SAVE_CACHE,
} from './merge-group-contract.mjs';

const root = join(import.meta.dirname, '..');

/** A path-filtered workflow that holds the contract: a scope job behind `queue`, a suite behind it. */
const filtered = (file = 'unit.yml') => `name: Unit

on:
  push:
    branches: [main]
    paths: ['unit/**']
  # The merge queue.
  merge_group:
  pull_request:
    branches: [main]
    paths:
      - 'unit/**'
  workflow_dispatch:

concurrency:
  group: \${{ github.workflow }}-\${{ github.event.pull_request.number || github.sha }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

jobs:
${queueJob(file)}

  scope:
    name: Affected units
    needs: queue
    if: ${GATE}
    runs-on: ubuntu-latest
    env:
      ${AFD_BASE}
      ${AFD_SCOPE}
    steps:
      - id: run
        run: node scripts/affected.mjs gate --path unit/

  suite:
    needs: scope
    if: needs.scope.outputs.run == 'true'
    runs-on: ubuntu-latest
    steps:
      - run: make test

  nightly:
    needs: queue
    if: ${GATE} && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')
    runs-on: ubuntu-latest
    steps:
      - run: make slow
`;

/** A workflow with no path filter, as ci.yml is. */
const unfiltered = `on:
  pull_request:
    branches: [main]
  merge_group:

concurrency:
  group: \${{ github.workflow }}-\${{ github.event.pull_request.number || github.sha }}

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - run: make check
`;

const problems = (text, file = 'unit.yml') => mergeGroupProblems({ [file]: text });
/** Replaces exactly one occurrence, so a fixture that stops matching fails its test. */
const edit = (text, from, to) => {
	assert.equal(text.split(from).length - 1, 1, `the fixture has one "${from}"`);
	return text.replace(from, to);
};

describe('the merge-group contract', () => {
	it('holds for a gated path-filtered workflow, an unfiltered one and one pull requests never start', () => {
		assert.deepEqual(problems(filtered()), []);
		assert.deepEqual(problems(unfiltered, 'plain.yml'), []);
		assert.deepEqual(
			problems(
				'on:\n  push:\n    branches: [main]\njobs:\n  job:\n    runs-on: x\n',
				'release.yml'
			),
			[]
		);
		// A pull request into another branch is not what the queue for main merges.
		assert.deepEqual(
			problems('on:\n  pull_request:\n    branches: [next]\njobs:\n  job:\n    runs-on: x\n'),
			[]
		);
	});

	it('names a pull-request workflow without the trigger, and the trigger without pull requests', () => {
		assert.deepEqual(problems(edit(unfiltered, '  merge_group:\n', '')), [
			'unit.yml: runs on pull requests to main but has no merge_group trigger, so a merge queue would not run it',
		]);
		// No `branches` means every branch, main included; a block list does too.
		const everyBranch = 'on:\n  pull_request:\njobs:\n  job:\n    runs-on: x\n';
		assert.match(problems(everyBranch)[0], /has no merge_group trigger/);
		const listed =
			'on:\n  pull_request:\n    branches:\n      - next\n      - main\njobs:\n  job:\n    runs-on: x\n';
		assert.match(problems(listed)[0], /has no merge_group trigger/);
		assert.deepEqual(
			problems(edit(unfiltered, '  pull_request:\n    branches: [main]\n', '  push:\n')),
			[
				'unit.yml: has the merge_group trigger without a pull_request trigger on main to take its paths from',
			]
		);
		assert.match(
			problems(edit(unfiltered, 'branches: [main]', 'branches: [next]'))[0],
			/without a pull_request trigger on main/
		);
		assert.match(
			problems(edit(unfiltered, '  merge_group:\n', '  merge_group:\n    branches: [next]\n'))[0],
			/filters merge_group by branch/
		);
	});

	it('names a path-filtered workflow whose queue job is missing, altered, misnamed or not first', () => {
		const missing = edit(filtered(), `${queueJob('unit.yml')}\n\n`, '');
		assert.ok(
			problems(missing).includes(
				'unit.yml: its `queue` job is missing or differs from the one scripts/merge-group-contract.mjs gives'
			)
		);
		// Another workflow's file name would read another workflow's paths.
		assert.match(problems(filtered('other.yml'))[0], /`queue` job is missing or differs/);
		// The job must run on every event: skipped, it would skip what needs it.
		const conditional = edit(
			filtered(),
			'    name: Merge queue paths\n',
			"    name: Merge queue paths\n    if: github.event_name == 'merge_group'\n"
		);
		assert.match(problems(conditional)[0], /`queue` job is missing or differs/);
		const moved = filtered().replace(`${queueJob('unit.yml')}\n\n`, '');
		assert.deepEqual(problems(`${moved}\n${queueJob('unit.yml')}\n`), [
			'unit.yml: `queue` is not its first job',
		]);
	});

	it('names each job that would run for every merge group', () => {
		const ungated = (text) =>
			problems(text).map((problem) => /job (\S+) runs for every merge group/.exec(problem)?.[1]);
		// A root job with no needs at all.
		assert.deepEqual(
			ungated(
				edit(filtered(), `    name: Affected units\n    needs: queue\n    if: ${GATE}\n`, '')
			),
			['scope', 'suite']
		);
		// It needs queue but does not read its answer.
		assert.deepEqual(
			ungated(
				edit(
					filtered(),
					`    needs: queue\n    if: ${GATE}\n    runs-on`,
					'    needs: queue\n    runs-on'
				)
			),
			['scope', 'suite']
		);
		// The gate beside an `or` is no gate.
		assert.deepEqual(
			ungated(
				edit(
					filtered(),
					`${GATE} && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')`,
					`${GATE} && github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'`
				)
			),
			['nightly']
		);
		assert.deepEqual(
			ungated(
				edit(filtered(), `    if: ${GATE}\n    runs-on`, `    if: ${GATE} || always()\n    runs-on`)
			),
			['scope', 'suite']
		);
		// A status function runs a job although the job it needs was skipped.
		for (const call of ['always()', '!cancelled()', 'success() || failure()'])
			assert.deepEqual(
				ungated(
					edit(
						filtered(),
						"if: needs.scope.outputs.run == 'true'",
						`if: \${{ ${call} && needs.scope.outputs.run == 'true' }}`
					)
				),
				['suite'],
				call
			);
		// Folded onto the next lines, it is read all the same.
		assert.deepEqual(
			ungated(
				edit(
					filtered(),
					"if: needs.scope.outputs.run == 'true'",
					"if: >-\n      always() &&\n      needs.scope.outputs.run == 'true'"
				)
			),
			['suite']
		);
		// A job that needs only an ungated job is ungated; one that also needs a gated job is not.
		const extra = `${filtered()}\n  loose:\n    runs-on: x\n\n  after:\n    needs: [loose]\n    runs-on: x\n\n  both:\n    needs:\n      - loose\n      - suite\n    runs-on: x\n`;
		assert.deepEqual(ungated(extra), ['loose', 'after']);
	});

	it('names an unfiltered workflow with a queue job, and a filter the queue job cannot read', () => {
		const withQueue = edit(unfiltered, 'jobs:\n', `jobs:\n${queueJob('plain.yml')}\n\n`);
		assert.deepEqual(problems(withQueue, 'plain.yml'), [
			'plain.yml: has a `queue` job but no pull_request.paths for it to read',
		]);
		assert.deepEqual(
			problems(
				edit(unfiltered, 'branches: [main]\n', "branches: [main]\n    paths-ignore: ['docs/**']\n")
			),
			[
				'unit.yml: filters pull requests with paths-ignore, which the queue job cannot read: use paths',
			]
		);
	});

	it('names a concurrency group every merge group would share', () => {
		for (const group of [
			'${{ github.workflow }}-${{ github.event.pull_request.number }}',
			'${{ github.workflow }}-${{ github.ref }}',
			'verdict',
		])
			assert.deepEqual(
				problems(
					edit(
						unfiltered,
						'${{ github.workflow }}-${{ github.event.pull_request.number || github.sha }}',
						group
					)
				),
				[
					'unit.yml: its concurrency group is the same for every merge group: fall back to github.sha where there is no pull request number',
				],
				group
			);
		assert.deepEqual(
			problems(
				edit(unfiltered, 'concurrency:\n  group: ', 'concurrency: ').replace(
					'|| github.sha }}',
					'}}'
				)
			),
			[
				'unit.yml: its concurrency group is the same for every merge group: fall back to github.sha where there is no pull request number',
			]
		);
		// No concurrency at all is no collision.
		assert.deepEqual(problems(unfiltered.replace(/concurrency:\n.*\n\n/, '')), []);
	});

	it('names an AFD_BASE or AFD_SCOPE that leaves the merge group without its base', () => {
		const old =
			"AFD_BASE: ${{ github.event_name == 'pull_request' && 'HEAD^1' || github.event.before }}";
		assert.deepEqual(problems(filtered().replaceAll(AFD_BASE, old)), [
			`unit.yml: AFD_BASE is not \`${AFD_BASE}\``,
		]);
		const queueFile = readWorkflows(root)['queue.yml'];
		assert.deepEqual(problems(queueFile.replaceAll(AFD_BASE, old), 'queue.yml'), [
			`queue.yml: AFD_BASE is not \`${AFD_BASE}\``,
		]);
		// Disconnecting the reusable queue workflow's output chain fails loudly.
		const disconnected = queueFile.replace(
			'value: ${{ jobs.queue.outputs.run }}',
			'value: ${{ jobs.queue.outputs.missing }}'
		);
		assert.match(
			problems(disconnected, 'queue.yml').join('\n'),
			/must map `workflow_call\.outputs\.run` to `\$\{\{ jobs\.queue\.outputs\.run \}\}`/
		);
		assert.deepEqual(
			problems(
				edit(filtered(), " || github.event_name == 'merge_group') && 'affected'", ") && 'affected'")
			),
			[`unit.yml: AFD_SCOPE is not \`${AFD_SCOPE}\``]
		);
	});

	it('reports a workflow it cannot read instead of passing it', () => {
		assert.deepEqual(problems('on: [push, pull_request]\njobs:\n  job:\n    runs-on: x\n'), [
			'unit.yml: unreadable (`on:` is not a block of triggers)',
		]);
		assert.deepEqual(problems('on:\n  pull_request:\n'), ['unit.yml: unreadable (no jobs)']);
		assert.throws(() => readWorkflow('name: x\n'), /`on:` is not a block/);

		// Invalid YAML inside a job step (the #3304 `exit_hosted:: --skip` bug) fails instead of passing.
		const brokenStep = edit(
			filtered(),
			'      - run: make test',
			'      - run: cargo test -- exit_hosted:: --skip slow'
		);
		const yamlErrors = problems(brokenStep);
		assert.equal(yamlErrors.length, 1);
		assert.match(yamlErrors[0], /^unit\.yml: invalid YAML \(/);
		// Control: the same command in a YAML block scalar passes cleanly.
		assert.deepEqual(
			problems(
				edit(
					filtered(),
					'      - run: make test',
					'      - run: |\n          cargo test -- exit_hosted:: --skip slow'
				)
			),
			[]
		);
	});
});

describe("this repository's workflows", () => {
	const workflows = readWorkflows(root);
	const names = Object.keys(workflows);

	it('hold the contract', () => {
		assert.deepEqual(mergeGroupProblems(workflows), []);
	});

	it('are the ones expected: the population has not emptied', () => {
		assert.ok(names.length >= 26, `${names.length} workflows read`);
		const queued = names.filter((file) =>
			readWorkflow(workflows[file]).triggers.has('merge_group')
		);
		const gatedOnes = queued.filter((file) => readWorkflow(workflows[file]).jobs.has('queue'));
		assert.ok(queued.length >= 20, `${queued.length} workflows have merge_group`);
		assert.ok(gatedOnes.length >= 18, `${gatedOnes.length} workflows have the queue job`);
		assert.deepEqual(
			queued.filter((file) => !gatedOnes.includes(file)),
			['author-gate.yml', 'ci-ok.yml', 'ci.yml']
		);
		// Every gated job is found: a parse that saw no jobs would pass everything.
		for (const file of gatedOnes)
			assert.ok(readWorkflow(workflows[file]).jobs.size >= 2, `${file} has a job behind queue`);
	});

	it('agree with the two other readers of a workflow, in both directions', () => {
		for (const file of names) {
			const { triggers } = readWorkflow(workflows[file]);
			// scripts/ci-verdict.mjs expects a merge-group run of exactly these workflows.
			assert.equal(hasMergeGroup(workflows[file]), triggers.has('merge_group'), file);
			// scripts/affected.mjs trigger reads paths with readTrigger, as `pnpm verify` does.
			const trigger = readTrigger(workflows[file]);
			assert.equal(trigger !== null, triggers.has('pull_request'), file);
			if (trigger) {
				const { jobs } = readWorkflow(workflows[file]);
				assert.equal(trigger.paths !== null, jobs.has('queue'), file);
				if (trigger.paths) assert.ok(trigger.paths.length > 0, file);
			}
		}
	});

	it('splits Umbel PostgreSQL only for pull requests and their merge groups', () => {
		const queue = validateWorkflowYaml(workflows['queue.yml']).value;
		const { scope, backends } = validateWorkflowYaml(workflows['umbel.yml']).value.jobs;
		// The shared output crosses two workflow boundaries as a string. A truthy
		// "false" would also split pushes, scheduled runs and release callers.
		assert.equal(
			queue.jobs.queue.outputs.is_review,
			"${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' }}"
		);
		assert.equal(
			queue.on.workflow_call.outputs.is_review.value,
			'${{ jobs.queue.outputs.is_review }}'
		);
		assert.equal(scope.outputs.is_review, '${{ needs.queue.outputs.is_review }}');
		assert.equal(
			backends.strategy.matrix.slice,
			`\${{ fromJSON(needs.scope.outputs.is_review == 'true' && '["debug","release"]' || '["all"]') }}`
		);
	});

	it('keeps the Umbel store check addressable and assigns each backend command to one slice', () => {
		const workflow = 'umbel.yml';
		const inventory = new Map([[workflow, parseWorkflow(workflows[workflow])]]);
		const { backends } = validateWorkflowYaml(workflows[workflow]).value.jobs;
		for (const pg of ['16', '18', '19']) {
			const job = `Umbel backends (ubuntu-latest, PostgreSQL ${pg})`;
			assert.equal(findMissingTarget({ workflow, job, check: 'Test' }, inventory), null);
		}
		const commands = backends.steps.filter(
			(step) => step.run?.startsWith('cargo ') && !step.if?.includes('github.event_name')
		);
		assert.equal(commands.length, 9);
		for (const step of commands) {
			const excluded = step.run.includes('--release') ? 'debug' : 'release';
			assert.equal(step.if, `matrix.slice != '${excluded}'`, step.name);
		}
	});

	it('name themselves in the queue job, and as a path, so an edit to one runs it in the queue', () => {
		assert.ok(Object.hasOwn(workflows, 'queue.yml'), 'reusable queue.yml exists');
		for (const file of names) {
			if (file === 'queue.yml') continue;
			const { jobs } = readWorkflow(workflows[file]);
			if (!jobs.has('queue')) continue;
			assert.ok(jobs.get('queue').block.includes(`workflow: ${file}`), file);
			const paths = readTrigger(workflows[file]).paths;
			assert.ok(paths.includes(`.github/workflows/${file}`), file);
			assert.ok(paths.includes('.github/workflows/queue.yml'), file);
		}
	});
});

describe('what the contract cannot read, or reads two ways', () => {
	const bare = (trigger) => `on:\n${trigger}jobs:\n  job:\n    runs-on: x\n`;

	it('reaches main through a branch pattern, a comment or a list, and names the missing trigger', () => {
		for (const branches of [
			'    branches: [main] # only main\n',
			"    branches: ['**']\n",
			"    branches: ['mai*']\n",
			'    branches:\n      # the default branch\n      - main # ours\n',
			"    branches: ['releases/**', '!releases/old', main]\n",
		])
			assert.match(
				problems(bare(`  pull_request:\n${branches}`))[0] ?? '',
				/has no merge_group trigger/,
				branches
			);
		// A branch the patterns leave out is still left out.
		assert.deepEqual(
			problems(bare("  pull_request:\n    branches: ['releases/**', '!main']\n")),
			[]
		);
		assert.deepEqual(problems(bare("  pull_request:\n    branches: [main, '!main']\n")), []);
	});

	it('refuses a trigger or a job written in a form it would skip', () => {
		for (const [text, message] of [
			[
				bare("  'pull_request':\n    branches: [main]\n"),
				/a key this check cannot read: "'pull_request':"/,
			],
			[bare('  "pull_request":\n'), /a key this check cannot read/],
			[bare('  pull_request: { branches: [main] }\n'), /pull_request: is not a block/],
			[bare('  merge_group: {}\n  pull_request:\n'), /merge_group: is not a block/],
			[bare('  pull_request:\n    branches:\n'), /pull_request\.branches lists nothing/],
			[
				bare('  pull_request:\n    branches:\n      main\n'),
				/a list this check cannot read: "main"/,
			],
			[`${unfiltered}\n  'loose':\n    runs-on: x\n`, /a key this check cannot read: "'loose':"/],
			[`${filtered()}\n  ? loose\n  : runs-on: x\n`, /a key this check cannot read/],
		]) {
			const found = problems(text);
			assert.equal(found.length, 1, text);
			assert.match(found[0], /^unit\.yml: unreadable \(/);
			assert.match(found[0], message);
		}
		// A quoted key inside a job hides its needs or its if.
		assert.match(
			problems(edit(filtered(), `    needs: scope\n`, `    'needs': scope\n`))[0],
			/unreadable \(a key this check cannot read: "'needs': scope"\)/
		);
	});

	it('names paths the queue job reads differently, or cannot interpret', () => {
		// The queue job's reader stops at a mapping in the list; this one refuses it.
		const differs = (found) => found.some((problem) => /read two ways differ/.test(problem));
		assert.ok(
			differs(
				mergeGroupProblems({
					'unit.yml': filtered(),
					'other.yml': edit(
						filtered('other.yml'),
						"      - 'unit/**'\n",
						"      - 'unit/**'\n        - 'docs/**'\n"
					),
				})
			)
		);
		for (const pattern of ['docs/*.md?', 'src/[ab]/**', 'docs/+(a|b)', 'a/{b,c}/**', 'docs\\\\x'])
			assert.deepEqual(
				problems(
					edit(filtered(), "      - 'unit/**'\n", `      - 'unit/**'\n      - '${pattern}'\n`)
				),
				[
					`unit.yml: its path ${pattern} uses pattern syntax the queue job does not implement: only *, ** and a leading !`,
				],
				pattern
			);
		// A blank line or a comment inside the list is still one list, read the same both ways.
		assert.deepEqual(
			problems(
				edit(
					filtered(),
					"      - 'unit/**'\n",
					"      - 'unit/**'\n\n      # prose\n      - '!unit/docs/**'\n"
				)
			),
			[]
		);
	});

	it('names every way a job can tell a pull request from its merge group', () => {
		const told = (text, file = 'unit.yml') =>
			problems(text, file).filter((problem) =>
				/can tell a pull request from its merge group/.test(problem)
			);
		const suite = "    needs: scope\n    if: needs.scope.outputs.run == 'true'";
		const condition = (extra) => edit(filtered(), suite, `${suite} && ${extra}`);
		for (const extra of [
			"github.event_name != 'merge_group'",
			"github.event_name == 'pull_request'",
			"'pull_request' == github.event_name",
			"github.event_name != 'push'",
			'github.event.pull_request',
			'github.event.pull_request.number > 0',
			"github.head_ref != ''",
			"github.base_ref == 'main'",
			'contains(fromJSON(\'["pull_request"]\'), github.event_name)',
		])
			assert.deepEqual(
				told(condition(extra)),
				[
					`unit.yml: job suite can tell a pull request from its merge group: "if: needs.scope.outputs.run == 'true' && ${extra}". Drop that, or list the job in PULL_REQUEST_ONLY with its reason`,
				],
				extra
			);
		// Naming the event is also reported for what it is.
		assert.ok(
			problems(condition("github.event_name != 'merge_group'")).includes(
				`unit.yml: names the merge_group event outside its queue job: "if: needs.scope.outputs.run == 'true' && github.event_name != 'merge_group'"`
			)
		);
		// Folded onto the next line, in a step, in a matrix or in a script: the whole job is read.
		for (const [from, to] of [
			[
				suite,
				"    needs: scope\n    if: >-\n      needs.scope.outputs.run == 'true' &&\n      github.event_name ==\n      'pull_request'",
			],
			[
				'      - run: make test',
				"      - if: github.event_name == 'pull_request'\n        run: make test",
			],
			['      - run: make test', '      - if: github.event.pull_request\n        run: make test'],
			[
				'      - run: make test',
				'      - run: test "$GITHUB_EVENT_NAME" = pull_request && make test',
			],
			['      - run: make test', '      - run: test -n "$GITHUB_HEAD_REF" && make test'],
			[
				'      - run: make test',
				"      - run: make test\n        env:\n          ONLY: ${{ github.event_name == 'pull_request' }}",
			],
		])
			assert.equal(told(edit(filtered(), from, to)).length, 1, to);
		assert.equal(
			told(
				edit(
					unfiltered,
					'      - run: make check',
					"      - run: make check\n        if: ${{ github.event_name != 'merge_group' }}"
				),
				'ci.yml'
			).length,
			1
		);
		// What is false, or true, for both alike sets neither apart: a nightly job, and its negation.
		assert.deepEqual(problems(filtered()), []);
		assert.deepEqual(
			problems(
				edit(
					filtered(),
					'      - run: make test',
					"      - if: ${{ !(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') }}\n        run: make test"
				)
			),
			[]
		);
	});

	it('holds PULL_REQUEST_ONLY to the jobs that still need it', () => {
		for (const [file, jobs] of Object.entries(PULL_REQUEST_ONLY)) {
			const real = readWorkflows(root)[file];
			for (const [id, entry] of Object.entries(jobs)) {
				assert.ok(entry.reason.length > 20, `${file} ${id}: the entry gives its reason`);
				const block = readWorkflow(real).jobs.get(id).block;
				assert.ok(block.includes(entry.reads), `${file} ${id} reads ${entry.reads}`);
				// Without its entry the real job is named, once for each line that tells the events apart.
				const unlisted = mergeGroupProblems({ 'other.yml': real.replaceAll(file, 'other.yml') });
				assert.ok(unlisted.length >= 2, `${file} ${id}: ${unlisted.join('\n')}`);
				for (const problem of unlisted)
					assert.match(
						problem,
						new RegExp(`^other.yml: job ${id} can tell a pull request from its merge group: `)
					);
				// The entry is stale once the job no longer reads what made it pull-request-only, though
				// it still names the event; and once the job is gone.
				const stale = `${file}: job ${id} is listed in PULL_REQUEST_ONLY but no longer reads ${entry.reads}: remove the entry`;
				assert.deepEqual(
					mergeGroupProblems({
						[file]: real.replaceAll(entry.reads, 'github.event.inputs.statement'),
					}),
					[stale]
				);
				const renamed = mergeGroupProblems({
					[file]: edit(real, `\n  ${id}:\n`, '\n  renamed:\n'),
				});
				assert.equal(
					renamed.at(-1),
					`${file}: PULL_REQUEST_ONLY lists job ${id}, which it does not have: remove the entry`
				);
				assert.ok(renamed.length >= 3);
				for (const problem of renamed.slice(0, -1))
					assert.match(
						problem,
						new RegExp(
							`^${file.replace('.', '\\.')}: job renamed can tell a pull request from its merge group: `
						)
					);
			}
		}
	});

	it('reads a comment that holds a quote, and refuses an alias, an anchor and a mis-indented block', () => {
		const bare = (trigger) => `on:\n${trigger}jobs:\n  job:\n    runs-on: x\n`;
		for (const branches of [
			"    branches: [main] # main's only\n",
			'    branches:\n      - main # it\'s "ours"\n',
			"    branches: ['main'] # the queue's branch\n",
		])
			assert.match(
				problems(bare(`  pull_request:\n${branches}`))[0] ?? '',
				/has no merge_group trigger/,
				branches
			);
		// A # inside quotes is part of the value, not a comment.
		assert.deepEqual(problems(bare("  pull_request:\n    branches: ['release#1']\n")), []);
		for (const [text, message] of [
			[
				bare('  push:\n    branches: &b [main]\n  pull_request:\n    branches: *b\n'),
				/a list item this check cannot read: "\*b"/,
			],
			[
				bare('  pull_request:\n    branches: &b [main]\n'),
				/a list item this check cannot read: "&b \[main\]"/,
			],
			[
				bare('  pull_request:\n    branches:\n      - *b\n'),
				/a list item this check cannot read: "\*b"/,
			],
			[
				bare('  pull_request:\n    branches: main next\n'),
				/a list item this check cannot read: "main next"/,
			],
			[
				bare("  pull_request:\n    branches: ['ma[a-z]n']\n"),
				/the branch pattern ma\[a-z\]n uses syntax/,
			],
			[bare("  pull_request:\n    branches: ['mai+n']\n"), /the branch pattern mai\+n uses syntax/],
			[
				'on:\n    pull_request:\n        branches: [main]\njobs:\n  job:\n    runs-on: x\n',
				/content this check cannot place: "pull_request:"/,
			],
			[
				'on:\n  push:\njobs:\n    job:\n        runs-on: x\n',
				/content this check cannot place: "job:"/,
			],
		]) {
			const found = problems(text);
			assert.equal(found.length, 1, text);
			assert.match(found[0], /^unit\.yml: unreadable \(/);
			assert.match(found[0], message);
		}
	});

	it("runs ci-ok's author step from a base-only checkout in the author gate (#4230)", () => {
		const workflows = readWorkflows(root);
		const gate = workflows['author-gate.yml'];
		const checkouts = gate.split('uses: actions/checkout@').slice(1);
		// One checkout, of the base: the rule and its list never come from the change under test.
		assert.equal(checkouts.length, 1, 'author-gate.yml checks out the base alone');
		assert.match(
			checkouts[0],
			/ref: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.merge_group\.base_sha \}\}/
		);
		const sparse = /sparse-checkout: \|\n((?: {12}.*\n)+)/
			.exec(checkouts[0])?.[1]
			.split('\n')
			.map((line) => line.trim())
			.filter(Boolean);
		assert.deepEqual(sparse, [
			'scripts/check-pr-author.mjs',
			'scripts/policy/trusted-authors.json',
			'scripts/check-january-breaks.mjs',
			'scripts/policy/january-breaks.json',
		]);
		// The step is ci-ok's, word for word, so the two judge every change alike.
		const step = (text) => {
			const start = text.indexOf("      - name: Check the pull request's author");
			assert.ok(start >= 0, 'the author step is present');
			const end = text.indexOf('\n\n', start);
			return text.slice(start, end < 0 ? undefined : end).trimEnd();
		};
		assert.equal(step(gate), step(workflows['ci-ok.yml']));
		for (const event of ['pull_request', 'merge_group'])
			assert.ok(readWorkflow(gate).triggers.has(event), `author-gate.yml runs on ${event}`);
	});

	// #5398: a sparse checkout without a filter is fetched `blob:none`, and `git checkout` then
	// reaches GitHub again for .gitattributes and the two files, a connection the action never
	// retries. The gate's own checkout is replayed against a synthetic base whose remote is gone
	// once the fetch is done, as the pinned action runs it, and so is the step that must stop a
	// checkout of any other commit before the rule runs.
	it('reads nothing from GitHub after the fetch, and runs the rule only from the base (#5398)', () => {
		const gate = readWorkflows(root)['author-gate.yml'];
		const [checkout] = gate.split('uses: actions/checkout@').slice(1);
		const filter = /^ {10}filter: (\S+)$/m.exec(checkout)?.[1];
		assert.equal(filter, 'blob:limit=1m', "the base checkout's filter");
		const sparse = /sparse-checkout: \|\n((?: {12}.*\n)+)/
			.exec(checkout)[1]
			.split('\n')
			.map((line) => line.trim())
			.filter(Boolean);
		// Checking out reads the root .gitattributes and the listed files: a blob over the limit would
		// leave the fetch and be read lazily again.
		for (const path of ['.gitattributes', ...sparse])
			assert.ok(
				statSync(join(root, path)).size < 1024 * 1024,
				`${path} is under the filter's limit`
			);
		const base = '${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}';
		const title = "      - name: Check the rule's checkout is the base commit";
		const at = gate.indexOf(title);
		assert.ok(at >= 0, 'the base commit step is present');
		assert.ok(
			at < gate.indexOf("      - name: Check the pull request's author"),
			'the base commit is checked before the rule runs'
		);
		const block = gate.slice(at, gate.indexOf('\n\n', at));
		assert.ok(block.includes(`BASE_SHA: ${base}`), 'it compares with the base the checkout took');
		const script = /^ {8}run: \|\n((?: {10}.*\n?)+)/m
			.exec(block)[1]
			.split('\n')
			.map((line) => line.slice(10))
			.join('\n');

		const dir = mkdtempSync(join(tmpdir(), 'author-gate-'));
		// Git reads neither the machine's nor the user's configuration, and runs no hook.
		const hooks = join(dir, 'hooks');
		mkdirSync(hooks);
		writeFileSync(join(dir, 'gitconfig'), '');
		const env = {
			...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
			GIT_CONFIG_NOSYSTEM: '1',
			GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'),
		};
		const isolated = ['-c', `core.hooksPath=${hooks}`, '-c', 'core.autocrlf=false'];
		const run = (file, args, options = {}) =>
			spawnSync(file, args, { encoding: 'utf8', ...options, env: { ...env, ...options.env } });
		const git = (cwd, ...args) => {
			const result = run('git', [...isolated, ...args], { cwd });
			assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
			return result.stdout.trim();
		};
		try {
			// The base: the rule, its list and .gitattributes, a file over the limit and another
			// outside the sparse paths, then a later commit the checkout must not stand for.
			const source = join(dir, 'source');
			mkdirSync(join(source, 'scripts', 'policy'), { recursive: true });
			const files = {
				'.gitattributes': '* text=auto eol=lf\n',
				'scripts/check-pr-author.mjs': 'export const rule = 1;\n',
				'scripts/policy/trusted-authors.json': '{ "pullRequests": [] }\n',
				'scripts/check-january-breaks.mjs': 'export const checker = 1;\n',
				'scripts/policy/january-breaks.json': '{ "merge": false }\n',
				'README.md': 'outside the sparse paths\n',
			};
			for (const [path, text] of Object.entries(files)) writeFileSync(join(source, path), text);
			writeFileSync(join(source, 'large.bin'), Buffer.alloc(1536 * 1024, 7));
			git(source, 'init', '-q');
			git(source, 'config', 'uploadpack.allowFilter', 'true');
			git(source, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
			git(source, 'add', '-A');
			const commit = (message) => {
				git(source, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', message);
				return git(source, 'rev-parse', 'HEAD');
			};
			const baseSha = commit('base');
			writeFileSync(join(source, 'scripts/check-pr-author.mjs'), 'export const rule = 2;\n');
			git(source, 'add', '-A');
			const laterSha = commit('later');

			// actions/checkout v7.0.1's commands for a sparse, non-cone checkout of a commit given by
			// its SHA, fetched at depth 1 with no ref of its own; the remote then points nowhere, so
			// any read after the fetch fails.
			const replay = (name, sha, fetchFilter) => {
				const work = join(dir, name);
				mkdirSync(work);
				git(work, 'init', '-q');
				git(work, 'remote', 'add', 'origin', pathToFileURL(source).href);
				git(
					work,
					'-c',
					'protocol.version=2',
					'fetch',
					'--no-tags',
					'--prune',
					'--no-recurse-submodules',
					`--filter=${fetchFilter}`,
					'--depth=1',
					'origin',
					sha
				);
				git(work, 'config', 'core.sparseCheckout', 'true');
				writeFileSync(join(work, '.git', 'info', 'sparse-checkout'), `${sparse.join('\n')}\n`);
				git(work, 'remote', 'set-url', 'origin', pathToFileURL(join(dir, 'gone')).href);
				const args = [...isolated, 'checkout', '--progress', '--force', sha];
				const result = run('git', args, { cwd: work });
				return { work, result };
			};

			// The filter the action takes without one reads again after the fetch, and fails here.
			const lazy = replay('lazy', baseSha, 'blob:none');
			assert.notEqual(lazy.result.status, 0, 'blob:none reads after the fetch');
			assert.match(lazy.result.stderr, /promisor remote/);

			const { work, result } = replay('verdict', baseSha, filter);
			assert.equal(result.status, 0, result.stderr);
			for (const path of sparse)
				assert.equal(readFileSync(join(work, path), 'utf8'), files[path], path);
			assert.ok(!existsSync(join(work, 'README.md')), 'the checkout stays sparse');

			// The step, as the runner's bash runs it, in a job folder whose .verdict is the
			// checkout above. On Windows, Git for Windows' bash runs it.
			const job = join(dir, 'job');
			mkdirSync(job);
			renameSync(work, join(job, '.verdict'));
			const bash =
				process.platform === 'win32'
					? resolve(git(dir, '--exec-path'), '..', '..', '..', 'bin', 'bash.exe')
					: 'bash';
			const step = (sha) => run(bash, ['-e', '-c', script], { cwd: job, env: { BASE_SHA: sha } });
			const pass = step(baseSha);
			assert.equal(pass.status, 0, pass.stdout + pass.stderr);
			// A checkout of any other commit than the event's base stops the job before the rule.
			const wrong = step(laterSha);
			assert.equal(wrong.status, 1, 'a checkout of another commit stops the job');
			assert.match(wrong.stdout, /::error::\.verdict is at [0-9a-f]+, not the event's base/);
			const empty = step('');
			assert.equal(empty.status, 1, 'no base stops the job');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("checks out every workflow file for the verdict's list, whatever its extension", () => {
		const verdict = readWorkflows(root)['ci-ok.yml'];
		const checkouts = verdict.split('uses: actions/checkout@').slice(1);
		assert.equal(checkouts.length, 2, 'ci-ok.yml checks out the commit under test, then the base');
		const sparse = (step) => {
			const block = /sparse-checkout: \|\n((?: {12}.*\n)+)/.exec(step)?.[1];
			assert.ok(block, 'each ci-ok.yml checkout is sparse');
			return block
				.split('\n')
				.map((line) => line.trim())
				.filter(Boolean);
		};
		// The path assertions below read the patterns as git's non-cone mode does.
		for (const step of checkouts)
			assert.match(step, /^ {10}sparse-checkout-cone-mode: false$/m, 'each checkout is non-cone');
		const [head, base] = checkouts.map(sparse);
		// A directory pattern takes everything under it; `*.yml` would leave a `.yaml` workflow out.
		const taken = (patterns, path) =>
			patterns.some((pattern) =>
				pattern.endsWith('/') ? path.startsWith(pattern) : path === pattern
			);
		for (const path of [
			...Object.keys(readWorkflows(root)).map((file) => `.github/workflows/${file}`),
			'.github/workflows/future.yaml',
		])
			assert.ok(taken(head, path), `${path} is not in ci-ok.yml's checkout of the commit`);
		const run = [
			'scripts/ci-verdict.mjs',
			'scripts/check-pr-author.mjs',
			'scripts/commit-credit.mjs',
			'scripts/found-by.mjs',
			'scripts/findings.mjs',
		];
		// The author check's list is the base's too, so a pull request cannot list its own author.
		for (const path of [
			...run,
			'scripts/findings-lists.mjs',
			'scripts/policy/trusted-authors.json',
		]) {
			assert.ok(taken(base, path), `${path} is not in ci-ok.yml's checkout of the base`);
			assert.ok(!taken(head, path), `${path} must come from the base, not the commit under test`);
		}
		for (const path of run)
			assert.match(verdict, new RegExp(`run: node \\.verdict/${path.replace('.', '\\.')}`));
		// The base checkout holds the scripts alone, so every module a script imports must be one
		// of them. Read as node reads it, not by pattern: the listed files alone, in a folder of
		// their own, and each script imported there, so a static import of anything else fails to
		// load. An import() loads only when its command runs, so it is not reached that way: each
		// is named here with the command that loads it, which no ci-ok step may run, so a new one
		// is a choice made in this file. One named with null is in the base checkout itself, so
		// any command may load it, and it must load there alone too.
		const lazy = {
			'scripts/findings.mjs': { './findings-prove.mjs': 'prove', './findings-parts.mjs': null },
		};
		const loadedAlone = [...run];
		for (const [path, imports] of Object.entries(lazy))
			for (const [name, command] of Object.entries(imports)) {
				const target = `${dirname(path)}/${name.replace('./', '')}`;
				if (command === null) {
					assert.ok(taken(base, target), `${target} is not in ci-ok.yml's checkout of the base`);
					loadedAlone.push(target);
				} else assert.ok(!taken(base, target), `${target} loads for ${command} alone: keep it out`);
			}
		const alone = mkdtempSync(join(tmpdir(), 'ci-ok-base-'));
		try {
			for (const path of base) {
				mkdirSync(join(alone, dirname(path)), { recursive: true });
				copyFileSync(join(root, path), join(alone, path));
			}
			for (const path of loadedAlone) {
				const loaded = spawnSync(
					process.execPath,
					[
						'--input-type=module',
						'-e',
						`await import(${JSON.stringify(pathToFileURL(join(alone, path)).href)})`,
					],
					{ cwd: alone, encoding: 'utf8' }
				);
				assert.equal(
					loaded.status,
					0,
					`${path} does not load from ci-ok's base checkout alone:\n${loaded.stderr}`
				);
			}
		} finally {
			rmSync(alone, { recursive: true, force: true });
		}
		for (const path of base) {
			const text = readFileSync(join(root, path), 'utf8');
			const calls = [...text.matchAll(/\bimport\s*\(\s*(['"]([^'"]+)['"])?/g)];
			for (const call of calls)
				assert.ok(call[2], `${path} has an import() whose name this test cannot read: ${call[0]}`);
			assert.deepEqual(
				[...new Set(calls.map((call) => call[2]))].sort(),
				Object.keys(lazy[path] ?? {}).sort(),
				`${path}'s import() calls are not the ones this test names`
			);
		}
		// What ci-ok.yml runs, without its comments and its lists of files: each run of a script
		// with an import() never names the command that loads it, whatever the whitespace before
		// the command (a folded step puts it on the next line), and findings.mjs runs check-body.
		const steps = verdict
			.replace(/^\s*#.*$/gm, '')
			.replace(/sparse-checkout: \|\n(?: {12}.*\n)+/g, '');
		const runs = (path) =>
			[
				...steps.matchAll(
					new RegExp(`${path.split('/').pop().replaceAll('.', '\\.')}\\b\\s*(\\S*)`, 'g')
				),
			].map((match) => match[1]);
		for (const [path, commands] of Object.entries(lazy))
			for (const command of runs(path))
				assert.ok(
					!Object.values(commands).includes(command),
					`ci-ok.yml runs ${path} ${command}, whose import() the base checkout lacks`
				);
		const findings = runs('scripts/findings.mjs');
		assert.ok(findings.length > 0, 'ci-ok.yml runs findings.mjs');
		for (const command of findings)
			assert.equal(command, 'check-body', `ci-ok.yml runs findings.mjs ${command}`);
		assert.match(
			verdict,
			/^ {10}PR_NUMBER: \$\{\{ github\.event\.pull_request\.number \}\}\n {10}HEAD_REF: \$\{\{ github\.event\.merge_group\.head_ref \}\}\n {8}run: node \.verdict\/scripts\/findings\.mjs check-body \$\{\{ github\.event_name == 'merge_group' && '--merge-group "\$HEAD_REF"' \|\| '--pull-request "\$PR_NUMBER"' \}\}$/m,
			'the findings step reads the merge group by its branch and the pull request by its number'
		);
		assert.match(
			verdict,
			/^ {10}GITHUB_TOKEN: \$\{\{ github\.token \}\}\n {10}PR_NUMBER: \$\{\{ github\.event\.pull_request\.number \}\}\n {10}HEAD_REF: \$\{\{ github\.event\.merge_group\.head_ref \}\}\n {10}BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.merge_group\.base_sha \}\}\n {10}HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.event\.merge_group\.head_sha \}\}\n {8}run: node \.verdict\/scripts\/check-pr-author\.mjs \$\{\{ github\.event_name == 'merge_group' && '--merge-group "\$HEAD_REF"' \|\| '--pull-request "\$PR_NUMBER"' \}\} --base "\$BASE_SHA" --head "\$HEAD_SHA"$/m,
			'the author step reads the pull request or the merge group, and the two commits of the event, with the job token'
		);
		// The verdict's code is main's: the base of the pull request, or of the merge group.
		assert.match(
			checkouts[1],
			/^ {10}ref: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.merge_group\.base_sha \}\}$/m
		);
		assert.match(checkouts[1], /^ {10}path: \.verdict$/m);
		assert.doesNotMatch(checkouts[0], /^ {10}ref:/m);
		assert.ok(
			![...head, ...base].some((pattern) => /[*?[]/.test(pattern)),
			'plain paths only, so this test reads them as git does'
		);
	});
});

describe('the merge-group contract, after the review of its last fix', () => {
	const suite = "    needs: scope\n    if: needs.scope.outputs.run == 'true'";

	it('refuses any condition in the verdict, on a job or on a step', () => {
		const verdict = (text) => problems(text, 'ci-ok.yml');
		// The verdict may read the event in a step: that is how it knows which commits to check.
		const reads = edit(
			unfiltered,
			'      - run: make check',
			"      - run: node check.mjs ${{ github.event_name == 'merge_group' && '--merge-group' || '' }}"
		);
		assert.deepEqual(verdict(reads), []);
		assert.deepEqual(
			verdict(
				edit(
					unfiltered,
					'  check:\n    runs-on',
					"  check:\n    if: github.event_name == 'pull_request'\n    runs-on"
				)
			),
			[
				'ci-ok.yml: job check of required check ci-ok.yml has a condition: "if: github.event_name == \'pull_request\'". The required check runs every step for a pull request and for its merge group',
			]
		);
		// The author gate reads the event as the verdict does, and is held to the same rule (#4230).
		const conditional = edit(
			unfiltered,
			'  check:\n    runs-on',
			"  check:\n    if: github.event_name == 'pull_request'\n    runs-on"
		);
		assert.deepEqual(problems(reads, 'author-gate.yml'), []);
		assert.deepEqual(problems(conditional, 'author-gate.yml'), [
			'author-gate.yml: job check of required check author-gate.yml has a condition: "if: github.event_name == \'pull_request\'". The required check runs every step for a pull request and for its merge group',
		]);
		const [step] = verdict(
			edit(
				unfiltered,
				'      - run: make check',
				"      - if: github.event_name != 'merge_group'\n        run: make check"
			)
		);
		assert.match(
			step,
			/job check of required check ci-ok\.yml has a condition: "- if: github\.event_name != 'merge_group'"/
		);
	});

	it('names the other readings that tell a pull request from its merge group', () => {
		const told = (text) =>
			problems(text).filter((problem) =>
				/can tell a pull request from its merge group/.test(problem)
			);
		for (const extra of [
			'github.event.number',
			"startsWith(github.ref, 'refs/pull/')",
			"github.event.action != 'checks_requested'",
			"github['event']['pull_request']",
			"github.ref_name != 'main'",
		]) {
			const found = told(edit(filtered(), suite, `${suite} && ${extra}`));
			assert.equal(found.length, 1, `${extra}: ${found.join('\n')}`);
		}
		for (const run of [
			'jq .pull_request "$GITHUB_EVENT_PATH"',
			'test "$GITHUB_REF" = refs/heads/main',
		])
			assert.equal(
				told(edit(filtered(), '      - run: make test', `      - run: ${run}`)).length,
				1,
				run
			);
		// The control: the same fixture, unedited, tells nothing apart.
		assert.deepEqual(told(filtered()), []);
	});

	it('does not count a parenthesis inside a string as closing the group beside the gate', () => {
		const ungated = (text) =>
			problems(text).map((problem) => /job (\S+) runs for every merge group/.exec(problem)?.[1]);
		const nightly = `    if: ${GATE} && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')`;
		// GitHub reads this as (gate && false) || true.
		assert.deepEqual(
			ungated(edit(filtered(), nightly, `    if: ${GATE} && (github.sha == '(') || ('x' != ')')`)),
			['nightly']
		);
		// A string holding a parenthesis inside one group is still one group.
		assert.deepEqual(
			ungated(
				edit(filtered(), nightly, `    if: ${GATE} && (github.sha == ')' || github.sha == '(')`)
			),
			[]
		);
	});

	it('reads a status function whatever its case', () => {
		const found = problems(edit(filtered(), suite, '    needs: scope\n    if: Always()'));
		assert.ok(
			found.some((problem) => /job suite runs for every merge group/.test(problem)),
			found.join('\n')
		);
	});
});

describe('the verdict, held against a failure that passes', () => {
	const verdict = (text) => problems(text, 'ci-ok.yml');
	const step = '      - run: make check';

	it('refuses continue-on-error and a condition in flow form', () => {
		for (const [to, named] of [
			[
				`${step}\n        continue-on-error: \${{ github.event_name == 'merge_group' }}`,
				/continue-on-error:/,
			],
			[`      - { if: "github.event_name != 'merge_group'", run: make check }`, /- \{ if:/],
			['      -  if: false\n         run: make check', /- {2}if: false/],
			['      - { run: make check, continue-on-error: true }', /continue-on-error: true/],
		]) {
			const found = verdict(edit(unfiltered, step, to));
			assert.equal(found.length, 1, found.join('\n'));
			assert.match(found[0], /job check of required check ci-ok\.yml has a condition/);
			assert.match(found[0], named);
		}
		// The control: a step named for what it does, holding the words but not the keys.
		assert.deepEqual(
			verdict(
				edit(
					unfiltered,
					step,
					'      - name: Check, or continue on error if asked\n        run: make check'
				)
			),
			[]
		);
	});
});

describe('rust-cache saves only from main (#1683)', () => {
	const told = (text) =>
		problems(text).filter((problem) =>
			/can tell a pull request from its merge group/.test(problem)
		);
	const unsaved = (text) => problems(text).filter((problem) => /rust-cache step/.test(problem));
	const step = '      - run: make test';
	const cache = (inputs) =>
		`      - name: Cache cargo\n        uses: Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 # v2.9.3\n        with:\n${inputs}\n${step}`;
	const cached = (inputs = `          ${SAVE_IF}\n          workspaces: unit`) =>
		edit(filtered(), step, cache(inputs));

	it('holds for a rust-cache step that saves only from main, and for a job with none', () => {
		assert.deepEqual(problems(cached()), []);
		assert.deepEqual(problems(cached(`          workspaces: unit\n          ${SAVE_IF}`)), []);
		// The control: the same workflow with no rust-cache step needs no SAVE_IF.
		assert.deepEqual(problems(filtered()), []);
	});

	it('names a rust-cache step that would save from a pull request or a merge group', () => {
		const missing = `unit.yml: job suite has a rust-cache step without \`${SAVE_IF}\` under its \`with:\`: "uses: Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 # v2.9.3". A pull request or merge group would save a cache only it can restore`;
		assert.deepEqual(problems(cached('          workspaces: unit')), [missing]);
		assert.deepEqual(
			problems(
				edit(
					filtered(),
					step,
					`      - uses: Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0\n${step}`
				)
			),
			[missing.replace(' # v2.9.3', '')]
		);
		// Another expression is not SAVE_IF, whether it reads the ref, the event or nothing.
		for (const other of [
			"save-if: ${{ github.ref != 'refs/heads/main' }}",
			"save-if: ${{ github.event_name == 'push' }}",
			"save-if: ${{ github.ref == 'refs/heads/main' || github.event_name == 'merge_group' }}",
			'save-if: true',
			`# ${SAVE_IF}`,
		])
			assert.ok(
				unsaved(cached(`          ${other}\n          workspaces: unit`)).length === 1,
				other
			);
		// SAVE_IF outside the step's `with:` does not count, and is read as the ref it is.
		const outside = edit(
			filtered(),
			step,
			`${cache('          workspaces: unit')}\n        env:\n          ${SAVE_IF}`
		);
		assert.equal(unsaved(outside).length, 1);
		assert.equal(told(outside).length, 1);
		// Nor under another key of the rust-cache step itself, past its `with:`.
		const sameStep = cached(`          workspaces: unit\n        env:\n          ${SAVE_IF}`);
		assert.equal(unsaved(sameStep).length, 1);
		assert.equal(told(sameStep).length, 1);
	});

	it('still names every other read of the ref in a job that caches', () => {
		for (const [from, to] of [
			[step, `      - if: github.ref == 'refs/heads/main'\n        run: make test`],
			[step, '      - run: test "$GITHUB_REF" = refs/heads/main && make test'],
			[step, `      - run: make test\n        env:\n          ${SAVE_IF}`],
			[
				"    needs: scope\n    if: needs.scope.outputs.run == 'true'",
				"    needs: scope\n    if: needs.scope.outputs.run == 'true' && github.ref == 'refs/heads/main'",
			],
		])
			assert.equal(told(edit(cached(), from, to)).length, 1, to);
		// SAVE_IF under another action's `with:` is not exempt: only rust-cache's input is.
		const elsewhere = edit(
			filtered(),
			step,
			`      - uses: actions/cache@v4\n        with:\n          ${SAVE_IF}\n          path: target\n${step}`
		);
		assert.deepEqual(told(elsewhere), [
			`unit.yml: job suite can tell a pull request from its merge group: "${SAVE_IF}". Drop that, or list the job in PULL_REQUEST_ONLY with its reason`,
		]);
		// Nor does the action's name inside another step's input make that step a rust-cache step.
		const named = edit(
			filtered(),
			step,
			`      - uses: ./custom-action\n        with:\n          ${SAVE_IF}\n          payload: |\n            uses: Swatinem/rust-cache@v2\n${step}`
		);
		assert.equal(told(named).length, 1, problems(named).join('\n'));
	});

	it('names a rust-cache step it cannot place instead of passing it', () => {
		const unplaced = (text) =>
			problems(text).filter((problem) =>
				/outside a step's own `uses:`, where this check cannot read it/.test(problem)
			);
		for (const to of [
			`${step}\n      - { uses: Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 }`,
			`${step}\n      - name: Cache\n        uses: >-\n          Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0`,
		])
			assert.equal(unplaced(edit(filtered(), step, to)).length, 1, to);
		// A comment that names the action is not a step.
		assert.deepEqual(
			problems(
				edit(
					filtered(),
					step,
					`      # Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0\n${step}`
				)
			),
			[]
		);
	});

	it("names a job's second rust-cache step that would delete the first's cargo (#902)", () => {
		const second = (inputs = '') =>
			edit(cached(), step, cache(`          ${SAVE_IF}\n          workspaces: other${inputs}`));
		const named = [
			"unit.yml: job suite has 2 rust-cache steps, and 1 after the first without `cache-bin: 'false'`: its cleanup deletes `cargo`, and the step before it then saves an empty cache",
		];
		assert.deepEqual(problems(second()), named);
		assert.deepEqual(problems(second("\n          cache-bin: 'true'")), named);
		assert.deepEqual(problems(second("\n          cache-bin: 'false'")), []);
		assert.deepEqual(problems(second('\n          cache-bin: false')), []);
	});

	it("holds in this repository's workflows, every one of whose rust-cache steps is counted", () => {
		const workflows = readWorkflows(root);
		let caches = 0;
		for (const [file, text] of Object.entries(workflows)) {
			const steps = text.split(/^ {8}uses: Swatinem\/rust-cache@/m).length - 1;
			const saving = text.split(`\n        with:\n          ${SAVE_IF}\n`).length - 1;
			if (readWorkflow(text).triggers.has('merge_group'))
				assert.equal(saving, steps, `${file}: every rust-cache step carries SAVE_IF first`);
			caches += steps;
		}
		// The population has not emptied: 17 steps in 7 workflows when #1683 landed.
		assert.ok(caches >= 17, `${caches} rust-cache steps read`);
		assert.deepEqual(mergeGroupProblems(workflows), []);
	});
});

describe('setup-uv saves only from main (#1683)', () => {
	const told = (text) =>
		problems(text).filter((problem) =>
			/can tell a pull request from its merge group/.test(problem)
		);
	const unsaved = (text) => problems(text).filter((problem) => /setup-uv step/.test(problem));
	const step = '      - run: make test';
	const uvStep = (inputs) =>
		`      - name: Set up uv\n        uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d # v10.4.0\n        with:\n${inputs}\n${step}`;
	const cached = (inputs = `          enable-cache: true\n          ${UV_SAVE_CACHE}`) =>
		edit(filtered(), step, uvStep(inputs));

	it('holds for a setup-uv step that saves only from main or disables caching', () => {
		assert.deepEqual(problems(cached()), []);
		assert.deepEqual(
			problems(cached(`          ${UV_SAVE_CACHE}\n          enable-cache: true`)),
			[]
		);
		assert.deepEqual(problems(cached('          enable-cache: false')), []);
		assert.deepEqual(problems(cached("          enable-cache: 'false'")), []);
		assert.deepEqual(problems(cached('          enable-cache: "false" # no cache')), []);
	});

	it('names a setup-uv step that would save from a pull request', () => {
		const missing = `unit.yml: job suite has a setup-uv step without \`${UV_SAVE_CACHE}\` or \`enable-cache: false\` under its \`with:\`: "uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d # v10.4.0". A pull request would save a cache only it can restore`;
		assert.deepEqual(problems(cached('          enable-cache: true')), [missing]);
		assert.deepEqual(
			problems(
				edit(
					filtered(),
					step,
					`      - uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d\n${step}`
				)
			),
			[missing.replace(' # v10.4.0', '')]
		);
		for (const other of [
			"save-cache: ${{ github.ref != 'refs/heads/main' }}",
			"save-cache: ${{ github.event_name == 'push' }}",
			'save-cache: auto',
			'save-cache: true',
			`# ${UV_SAVE_CACHE}`,
		])
			assert.ok(
				unsaved(cached(`          enable-cache: true\n          ${other}`)).length === 1,
				other
			);
		// UV_SAVE_CACHE or enable-cache: false outside `with:` does not count.
		const outside = cached(
			`          enable-cache: true\n        env:\n          ${UV_SAVE_CACHE}`
		);
		assert.equal(unsaved(outside).length, 1);
		assert.equal(told(outside).length, 1);
		const disabledInEnv = cached(
			'          enable-cache: true\n        env:\n          enable-cache: false'
		);
		assert.equal(unsaved(disabledInEnv).length, 1);
		// A second unprotected setup-uv step in the same job is still reported.
		const twoSteps = edit(
			cached(),
			step,
			`      - name: Second uv\n        uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d # v10.4.0\n        with:\n          enable-cache: true\n${step}`
		);
		assert.equal(unsaved(twoSteps).length, 1);
	});

	it('still names every other read of the ref in a job that uses setup-uv', () => {
		assert.equal(
			told(
				edit(cached(), step, `      - if: github.ref == 'refs/heads/main'\n        run: make test`)
			).length,
			1
		);
		// UV_SAVE_CACHE under another action's `with:` is not exempt.
		const elsewhere = edit(
			filtered(),
			step,
			`      - uses: actions/cache@v4\n        with:\n          ${UV_SAVE_CACHE}\n          path: .venv\n${step}`
		);
		assert.deepEqual(told(elsewhere), [
			`unit.yml: job suite can tell a pull request from its merge group: "${UV_SAVE_CACHE}". Drop that, or list the job in PULL_REQUEST_ONLY with its reason`,
		]);
		// Nor does embedding astral-sh/setup-uv@ in another step's payload spoof the exemption.
		const spoofed = edit(
			filtered(),
			step,
			`      - uses: ./custom-action\n        with:\n          ${UV_SAVE_CACHE}\n          payload: |\n            uses: astral-sh/setup-uv@v10\n${step}`
		);
		assert.equal(told(spoofed).length, 1, problems(spoofed).join('\n'));
		// Disabling cache does not exempt an unrelated ref read in save-cache.
		const bogus = cached(
			"          enable-cache: false\n          save-cache: ${{ github.ref != 'refs/heads/main' }}"
		);
		assert.equal(told(bogus).length, 1);
	});

	it('detects case-varied setup-uv and rust-cache action references', () => {
		const mixedUv = edit(
			filtered(),
			step,
			`      - name: Set up uv\n        uses: Astral-Sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d\n        with:\n          enable-cache: true\n${step}`
		);
		assert.equal(unsaved(mixedUv).length, 1, problems(mixedUv).join('\n'));
		const mixedRust = edit(
			filtered(),
			step,
			`      - name: Cache cargo\n        uses: swatinem/Rust-Cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0\n        with:\n          workspaces: unit\n${step}`
		);
		assert.equal(
			problems(mixedRust).filter((problem) => /rust-cache step/.test(problem)).length,
			1,
			problems(mixedRust).join('\n')
		);
	});

	it('rejects block-scalar enable-cache false inside another setup-uv input', () => {
		const smuggled = edit(
			filtered(),
			step,
			`      - name: Set up uv\n        uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d # v10.4.0\n        with:\n         enable-cache: true\n         cache-dependency-glob: |\n          enable-cache: false\n${step}`
		);
		assert.equal(unsaved(smuggled).length, 1, problems(smuggled).join('\n'));
	});

	it('rejects block-scalar save-cache inside another setup-uv input and flags its ref read', () => {
		const smuggled = edit(
			filtered(),
			step,
			`      - name: Set up uv\n        uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d # v10.4.0\n        with:\n         cache-suffix: |\n          ${UV_SAVE_CACHE}\n${step}`
		);
		assert.equal(unsaved(smuggled).length, 1, problems(smuggled).join('\n'));
		assert.equal(told(smuggled).length, 1, problems(smuggled).join('\n'));
	});

	it('detects setup-uv steps referenced via YAML alias or mixed case', () => {
		const aliased = edit(
			`x-uv: &uv astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d\n${filtered()}`,
			step,
			`      - name: Set up uv\n        uses: *uv\n        with:\n          enable-cache: true\n${step}`
		);
		assert.equal(unsaved(aliased).length, 1, problems(aliased).join('\n'));
		const mixed = edit(
			filtered(),
			step,
			`      - name: Set up uv\n        uses: astral-sh/Setup-UV@1db35dd8eee11c5894872e0b383ae6c406cf738d\n        with:\n          enable-cache: true\n${step}`
		);
		assert.equal(unsaved(mixed).length, 1, problems(mixed).join('\n'));
	});

	it('accepts a trailing comment on with in a setup-uv step', () => {
		const commented = edit(
			filtered(),
			step,
			`      - name: Set up uv\n        uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d # v10.4.0\n        with: # Cache options\n          enable-cache: false\n${step}`
		);
		assert.deepEqual(problems(commented), []);
	});

	it('does not exempt ref reads reached through or exported by YAML anchors or aliases', () => {
		// Another step's `env: &evil` aliased into `setup-uv`'s `with: *evil` must still trip settingApart.
		const envToWith = edit(
			filtered(),
			step,
			`      - run: make test\n        env: &evil\n          ${UV_SAVE_CACHE}\n      - name: Set up uv\n        uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d # v10.4.0\n        with: *evil`
		);
		assert.equal(told(envToWith).length, 1, problems(envToWith).join('\n'));
		// Same for `Swatinem/rust-cache` with `env: &evil` / `with: *evil`.
		const rustEnvToWith = edit(
			filtered(),
			step,
			`      - run: make test\n        env: &evil\n          ${SAVE_IF}\n      - name: Cache cargo\n        uses: Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 # v2.9.3\n        with: *evil`
		);
		assert.equal(told(rustEnvToWith).length, 1, problems(rustEnvToWith).join('\n'));
		// Anchoring `with: &uv_with` on `setup-uv` and reusing it in another step's `env: *uv_with` must trip settingApart.
		const withToEnv = edit(
			filtered(),
			step,
			`      - name: Set up uv\n        uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d # v10.4.0\n        with: &uv_with\n          enable-cache: true\n          ${UV_SAVE_CACHE}\n      - run: make test\n        env: *uv_with`
		);
		assert.equal(told(withToEnv).length, 1, problems(withToEnv).join('\n'));
		// Anchoring the scalar value `save-cache: &sc ...` and reusing `*sc` in `env:` must also trip settingApart.
		const scalarAnchor = edit(
			filtered(),
			step,
			`      - name: Set up uv\n        uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d # v10.4.0\n        with:\n          enable-cache: true\n          save-cache: &sc \${{ github.ref == 'refs/heads/main' }}\n      - run: make test\n        env:\n          LEAK: *sc`
		);
		assert.equal(told(scalarAnchor).length, 1, problems(scalarAnchor).join('\n'));
	});

	it('names a setup-uv step it cannot place instead of passing it', () => {
		const unplaced = (text) =>
			problems(text).filter((problem) =>
				/outside a step's own `uses:`, where this check cannot read it/.test(problem)
			);
		for (const to of [
			`${step}\n      - { uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d }`,
			`${step}\n      - name: uv\n        uses: >-\n          astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d`,
		])
			assert.equal(unplaced(edit(filtered(), step, to)).length, 1, to);
		assert.deepEqual(
			problems(
				edit(
					filtered(),
					step,
					`      # astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d\n${step}`
				)
			),
			[]
		);
	});

	it("holds in this repository's workflows, every queued setup-uv step counted", () => {
		const workflows = readWorkflows(root);
		let uvSteps = 0;
		for (const [, text] of Object.entries(workflows)) {
			if (!readWorkflow(text).triggers.has('merge_group')) continue;
			uvSteps += text.split(/^(?: {6}- | {8})uses:\s*['"]?astral-sh\/setup-uv@/m).length - 1;
		}
		assert.ok(uvSteps >= 10, `${uvSteps} queued setup-uv steps read`);
		assert.deepEqual(mergeGroupProblems(workflows), []);
	});
});

it('#6788: queue workflow names are exempt from event checks on CRLF', () => {
	const file = 'merge_group_unit.yml';
	const text = filtered(file);
	assert.deepEqual(problems(text, file), []);
	assert.deepEqual(problems(text.replaceAll('\n', '\r\n'), file), []);
});
