import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { main } from '../.claude/skills/sweep-bugs/scripts/sweep-bugs.mjs';
import { fixtureEnvironment } from './run-tooling-tests.mjs';

const cli = join(import.meta.dirname, '../.claude/skills/sweep-bugs/scripts/sweep-bugs.mjs');

// Exercise real Git history and a real ledger. Only the GitHub read is a boundary.
function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), 'afd-sweep-bugs-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const git = (...args) =>
		execFileSync('git', args, {
			cwd: root,
			env: fixtureEnvironment(),
			stdio: 'pipe',
			encoding: 'utf8',
		}).trim();
	git('init', '-b', 'main');
	git('config', 'user.email', 'fixture@example.invalid');
	git('config', 'user.name', 'Fixture');
	git('config', 'commit.gpgsign', 'false');
	const write = (path, text) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	};
	const commit = (subject) => {
		git('add', '.');
		git('commit', '-m', subject);
		git('update-ref', 'refs/remotes/origin/main', 'HEAD');
	};
	for (const name of ['big', 'small', 'quiet']) write(`${name}/package.json`, '{}');
	write('big/ui.ts', 'a\n'.repeat(600));
	write('small/queue.ts', 'export const jobs = [1];\n');
	write('small/a.ts', 'export const a = 0;\n');
	write('quiet/b.py', 'x = 0\n');
	write('ignored/tests/test_x.py', 'x = 1\n');
	write('ignored/a.generated.ts', 'export const auto = true;\n');
	write('ignored/parser_tests.rs', 'fn test() {}\n');
	write('ignored/package.json', '{}');
	commit('feat: first version');
	write('small/queue.ts', 'export const jobs = [2];\n');
	commit('fix(core): queue ordering');
	const pulls = { known: true, byPath: new Map() };
	let now = Date.now();
	const run = (...args) => main(args, { root, pulls: () => pulls, now: () => now });
	const finish = (target) =>
		run(
			'record',
			'--id',
			target.id,
			'--result',
			'clean',
			'--evidence',
			'Traced enqueue and cancellation'
		);
	return {
		root,
		git,
		run,
		finish,
		pulls,
		write,
		commit,
		advance: () => {
			now += 24 * 60 * 60 * 1000;
		},
	};
}

test('preview ranks by risk across distinct areas without creating or advancing the ledger', (t) => {
	const { run, root, write, commit } = fixture(t);
	write('ignored/tests.rs', 'fn check() {}');
	write('ignored/test-support.ts', 'export const fixture = 1;');
	commit('test: add support files');
	const plan = run('check');
	assert.deepEqual(run('check'), plan);
	assert.equal(plan.total, 3);
	assert.equal(plan.targets[0].path, 'small/queue.ts');
	assert.equal(plan.targets[0].fixes, 1);
	assert.equal(new Set(plan.targets.map((target) => target.area)).size, 3);
	assert.deepEqual(run('history'), []);
	assert.equal(existsSync(join(root, '.git', 'sweep-bugs.sqlite')), false);
	assert.throws(() => run('claim', '--budget', '-1'), /budget/);
});

test('includes maintained FAST Element code without sweeping vendored JavaScript', (t) => {
	const { run, write, commit } = fixture(t);
	const element = 'foundations/fast-af/packages/element/packages/fast-element';
	write(
		'botcore.toml',
		'[sweep]\nexclude = ["foundations/fast-af/packages/element/", "site/js/vendor/"]\n'
	);
	write(`${element}/package.json`, '{}');
	write(`${element}/src/controller.ts`, 'export const id = 1;');
	write('site/js/vendor/other.js', 'var vendor = 1;');
	commit('feat: include maintained and vendored sources');
	const plan = run('check', '--budget', '10');
	assert.equal(plan.total, 4);
	assert.ok(plan.targets.some((target) => target.area === element));
});

test('independent invocations reserve disjoint work and advance only after every area was actually checked', (t) => {
	const { run, finish, pulls, root, git } = fixture(t);
	const [first, second] = run('claim', '--budget', '2').targets;
	const linked = join(root, 'linked');
	git('worktree', 'add', '-q', '--detach', linked, 'HEAD');
	const last = main(['claim'], { root: linked, pulls: () => pulls }).targets[0];
	assert.equal(new Set([first.area, second.area, last.area]).size, 3);
	assert.equal(run('check').targets.length, 0);
	finish(first);
	finish(second);
	run('release', '--id', last.id);
	pulls.byPath.set(last.path, [123]);
	const blocked = run('check');
	assert.equal(blocked.cycle, 1);
	assert.equal(blocked.checked, 2);
	assert.deepEqual(blocked.blocked, [last.area]);
	assert.equal(blocked.targets.length, 0);
	pulls.byPath.clear();
	const remaining = run('claim').targets;
	assert.deepEqual(
		remaining.map((target) => target.area),
		[last.area]
	);
	finish(remaining[0]);
	const next = run('check');
	assert.equal(next.cycle, 2);
	assert.equal(next.checked, 0);
	assert.equal(next.targets.find((target) => target.area === 'small').path, 'small/a.ts');
	assert.equal(run('history').length, 3);
});

test('abandoned work expires, stale completions are rejected and failed PR reads never reserve', (t) => {
	const { run, pulls, advance, finish } = fixture(t);
	assert.throws(() => run('release', '--id', 'unknown'), /expired/);
	assert.deepEqual(run('history'), []);
	pulls.known = false;
	assert.equal(run('check').pullRequestsKnown, false);
	assert.throws(() => run('claim'), /pull request/i);
	pulls.known = true;
	const old = run('claim', '--budget', '1').targets[0];
	advance();
	assert.throws(() => finish(old), /expired/i);
	const again = run('claim', '--budget', '1').targets[0];
	assert.equal(again.path, old.path);
	assert.notEqual(old.id, again.id);
	assert.throws(() => finish(old), /expired/i);
	assert.throws(
		() => run('record', '--id', again.id, '--result', 'filed', '--evidence', 'wrong order'),
		/issues/
	);
	run(
		'record',
		'--id',
		again.id,
		'--result',
		'filed',
		'--evidence',
		'wrong order',
		'--issues',
		'45,46'
	);
	assert.throws(() => finish(again), /expired/i);
	const [entry] = run('history');
	assert.equal(entry.issues, '45,46');
	assert.equal(entry.evidence, 'wrong order');
	assert.equal(entry.path, again.path);
});

test('when main advances, record completed work before syncing and reclaim only unfinished areas', (t) => {
	const { run, write, commit, finish, git } = fixture(t);
	const [first, other] = run('claim').targets;
	write('new/Cargo.toml', '');
	write('new/lib.rs', 'pub fn hello() {}');
	commit('feat: new area');
	// A fetch in a sibling checkout moved origin/main while our HEAD stayed put.
	git('switch', '--detach', 'HEAD~1');
	assert.throws(() => run('file', '--id', other.id, '--', 'node'), /release.*reclaim/);
	finish(first);
	git('switch', 'main');
	assert.throws(() => finish(other), /HEAD/);
	run('release', '--id', other.id);
	const plan = run('claim', '--budget', '2');
	assert.equal(plan.total, 4);
	assert.equal(plan.checked, 1);
	assert.ok(plan.targets.some((target) => target.area === 'new'));
	assert.ok(!plan.targets.some((target) => target.area === first.area));
	assert.ok(plan.targets.every((target) => target.id && target.id !== other.id));
});

test('factory cells must use the gateway even when the inherited route says session', (t) => {
	const { root, run, write } = fixture(t);
	const [{ id }] = run('claim').targets;
	const submit = (env) =>
		execFileSync(
			process.execPath,
			[
				cli,
				'file',
				'--id',
				id,
				'--submit',
				'--summary',
				'example',
				'--expect-output',
				'diagnostic',
				'--',
				'node',
			],
			{ cwd: root, env: { ...fixtureEnvironment(), ...env }, stdio: 'pipe' }
		);
	// No test file or title, so even a missing guard cannot publish from this fixture.
	assert.throws(() => submit({ FACTORY_GATEWAY_ROUTE: 'cell' }), /Factory agents/);
	assert.throws(
		() => submit({ FACTORY_GATEWAY_ROUTE: 'session', FACTORY_CELL: '1' }),
		/Factory agents/
	);
	write('.factory/cell.json', '{}');
	assert.throws(() => submit({ FACTORY_GATEWAY_ROUTE: 'session' }), /Factory agents/);
});

test('proof attaches the real failing regression and fix criteria, rejecting a pass or a different failure', async (t) => {
	const { root, run, write, commit } = fixture(t);
	write('small/queue.mjs', 'export const dequeue = () => 1;\n');
	commit('fix: dequeue');
	const { id } = run('claim', '--budget', '1').targets[0];
	const path = 'small/empty.test.mjs';
	const repro =
		"import {test} from 'node:test';\nimport assert from 'node:assert/strict';\nimport {dequeue} from './queue.mjs';\ntest('empty queue',()=>assert.equal(dequeue(),undefined,'expected an empty queue'));\n";
	write(path, repro);
	// Like a real invocation, run outside the parent's NODE_TEST_CONTEXT.
	const prove = (expected, ...extra) =>
		JSON.parse(
			execFileSync(
				process.execPath,
				[
					cli,
					'file',
					'--id',
					id,
					'--title',
					'Dequeue returns a nonexistent job',
					'--summary',
					'Reading an empty queue should return undefined. It returns 1.',
					'--labels',
					'type:bug,status:planned,execution:bounded,area:core',
					'--test-file',
					`./${path}`,
					'--test-name',
					'empty queue',
					'--expect-output',
					expected,
					'--',
					'node',
					'--test',
					...extra,
					path,
				],
				{ cwd: root, env: fixtureEnvironment(), encoding: 'utf8', stdio: 'pipe' }
			)
		);
	const proof = prove('expected an empty queue');
	assert.equal(proof.dryRun, true);
	assert.equal(proof.filed, false);
	assert.match(proof.body, /assert\.equal\(dequeue/);
	assert.match(proof.body, /Fix acceptance/);
	assert.match(proof.body, /node --test small\/empty\.test\.mjs/);
	assert.match(proof.body, /expected an empty queue/);
	assert.throws(() => prove('wrong root cause'), /expected text/);
	write(path, repro.replace('dequeue(),undefined', 'dequeue(),1'));
	assert.throws(() => prove('expected an empty queue'), /passed/);
	write(path, repro);
	write('small/queue.mjs', 'export const dequeue = () => 2;\n');
	assert.throws(() => prove('expected an empty queue'), /tracked changes/);
	write('small/queue.mjs', 'export const dequeue = () => 1;\n');
	await t.test('preserves the exact command when a flag contains spaces', () => {
		const pattern = '--test-name-pattern=empty queue';
		assert.ok(
			prove('expected an empty queue', pattern).body.includes(
				JSON.stringify(['node', '--test', pattern, path])
			)
		);
	});
	await t.test('rejects a test that only fails with a local untracked helper', () => {
		write('small/local.mjs', 'export const dequeue = () => 1;\n');
		write(path, repro.replace('./queue.mjs', './local.mjs'));
		assert.throws(() => prove('expected an empty queue'), /only the regression test/);
	});
	assert.equal(run('history')[0].checked, null);
});
