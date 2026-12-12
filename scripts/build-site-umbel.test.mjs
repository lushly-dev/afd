import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { resolveSource } from './build-site-umbel.mjs';
import { fixtureEnvironment } from './run-tooling-tests.mjs';

const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function write(root, rel, content) {
	mkdirSync(dirname(join(root, rel)), { recursive: true });
	writeFileSync(join(root, rel), content);
}

/** A temporary repository with `origin/main` at its initial commit and a feature branch checked out. */
function makeRepo() {
	const dir = mkdtempSync(join(tmpdir(), 'afd-umbel-record-'));
	temps.push(dir);
	const env = fixtureEnvironment();
	const git = (...args) =>
		execFileSync('git', args, {
			cwd: dir,
			env,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		}).trim();
	git('init', '-b', 'main');
	git('config', 'user.name', 'Test');
	git('config', 'user.email', 'test@example.com');
	write(dir, '.gitignore', 'endpoints/umbel/target/\n.umbel/\n');
	write(dir, 'site/specimen/pack/rules/bench.json', '{"rules":[]}\n');
	write(dir, 'site/umbel/pack/rules/bench.json', '{"rules":[]}\n');
	write(dir, 'site/umbel/runs.json', '{"runs":[]}\n');
	write(dir, 'endpoints/umbel/src/lib.rs', 'pub fn v() -> u32 { 1 }\n');
	write(dir, 'scripts/cargo-target.mjs', 'export const resolveCargoTargetDir = () => null;\n');
	git('add', '.');
	git('commit', '-m', 'base');
	const baseSha = git('rev-parse', 'HEAD');
	git('update-ref', 'refs/remotes/origin/main', baseSha);
	git('checkout', '-b', 'feature');
	return { dir, baseSha, env, git };
}

test('records origin/main merge base as clean when only site/umbel outputs change (#4851)', () => {
	const { dir, baseSha, env, git } = makeRepo();
	// Committed site-only change on the branch (which branch:squash would replace)
	write(dir, 'site/umbel/runs.json', '{"runs":["first"]}\n');
	git('add', 'site/umbel/runs.json');
	git('commit', '-m', 're-record on branch');
	// Plus uncommitted output writes like copying site/umbel/pack during build-site-umbel
	write(dir, 'site/umbel/pack/rules/bench.json', '{"rules":["updated"]}\n');
	write(dir, 'site/umbel/pack/pack.toml', 'pack_version = 1\n');

	const source = resolveSource({ root: dir, env });
	assert.deepEqual(source, { revision: baseSha, dirty: false });
});

test('marks dirty when any recording input differs from origin/main (#4851)', () => {
	const { dir, baseSha, env, git } = makeRepo();

	// Unstaged edit to an input
	write(dir, 'site/specimen/pack/rules/bench.json', '{"rules":["v2"]}\n');
	assert.deepEqual(resolveSource({ root: dir, env }), { revision: baseSha, dirty: true });

	// Committed input edit on the branch ahead of origin/main
	git('add', 'site/specimen/pack/rules/bench.json');
	git('commit', '-m', 'update specimen pack on branch');
	assert.deepEqual(resolveSource({ root: dir, env }), { revision: baseSha, dirty: true });

	// Helper script outside package directories (imported by build-site-umbel.mjs)
	git('reset', '--hard', baseSha);
	assert.deepEqual(resolveSource({ root: dir, env }), { revision: baseSha, dirty: false });
	write(dir, 'scripts/cargo-target.mjs', 'export const resolveCargoTargetDir = () => "/tmp";\n');
	assert.deepEqual(resolveSource({ root: dir, env }), { revision: baseSha, dirty: true });

	// Reset branch back to base, then add an untracked non-ignored file in an input directory
	git('reset', '--hard', baseSha);
	assert.deepEqual(resolveSource({ root: dir, env }), { revision: baseSha, dirty: false });
	write(dir, 'endpoints/umbel/src/extra.rs', 'pub fn extra() {}\n');
	assert.deepEqual(resolveSource({ root: dir, env }), { revision: baseSha, dirty: true });
});

test('ignores gitignored build artifacts inside recording inputs (#4851)', () => {
	const { dir, baseSha, env } = makeRepo();
	write(dir, 'endpoints/umbel/target/debug/umbel-first-party', 'binary');
	write(dir, '.umbel/site-run/umbel.toml', 'config_version = 10\n');
	assert.deepEqual(resolveSource({ root: dir, env }), { revision: baseSha, dirty: false });
});

test('falls back to main when origin/main is absent and refuses a clone with neither (#4851)', () => {
	const { dir, baseSha, env, git } = makeRepo();
	git('update-ref', '-d', 'refs/remotes/origin/main');
	write(dir, 'site/umbel/runs.json', '{"runs":["branch"]}\n');
	git('add', 'site/umbel/runs.json');
	git('commit', '-m', 'site only');
	assert.deepEqual(resolveSource({ root: dir, env }), { revision: baseSha, dirty: false });

	// Without origin/main or main, refusing prevents recording a feature-only SHA as clean.
	git('branch', '-D', 'main');
	assert.throws(() => resolveSource({ root: dir, env }), /git fetch origin main/);
});
