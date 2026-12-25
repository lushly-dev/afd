import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NEW_FILE_LIMIT, staleEntries } from './check-new-file-size.mjs';

const script = fileURLToPath(new URL('./check-new-file-size.mjs', import.meta.url));
const lines = (count, tag = 'x') =>
	Array.from({ length: count }, (_, i) => `export const ${tag}${i} = ${i};\n`).join('');

/** Hooks export GIT_* variables and CI sets AFD_BASE: a temporary repository must see neither. */
function cleanEnv(extra = {}) {
	const kept = Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'));
	return { ...Object.fromEntries(kept), AFD_BASE: '', ...extra };
}

/** A repository on `feature`, cut from a `main` holding one short and one long file. */
function repo(t, { commit = true } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'new-file-size-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const git = (...args) =>
		execFileSync('git', args, { cwd: root, env: cleanEnv(), stdio: 'pipe', encoding: 'utf8' });
	const write = (path, text) => {
		mkdirSync(join(root, dirname(path)), { recursive: true });
		writeFileSync(join(root, path), text);
		git('add', path);
	};
	git('init', '-q', '-b', 'main');
	for (const [key, value] of [
		['user.email', 'test@example.invalid'],
		['user.name', 'test'],
		['commit.gpgsign', 'false'],
		['core.autocrlf', 'false'],
	])
		git('config', key, value);
	write('packages/short.ts', lines(10, 'short'));
	write('packages/long.ts', lines(900, 'long'));
	if (commit) {
		git('commit', '-q', '-m', 'base');
		git('switch', '-q', '-c', 'feature');
	}
	const check = (args = [], env = {}) =>
		new Promise((done) => {
			const options = { cwd: root, env: cleanEnv(env), encoding: 'utf8' };
			execFile(process.execPath, [script, '--root', root, ...args], options, (error, out, err) =>
				done({ status: error ? error.code : 0, stdout: out, stderr: err })
			);
		});
	return { root, git, write, check };
}

describe('check-new-file-size', { concurrency: true }, () => {
	test('a new file fails at the limit and passes one line under it, in every mode', async (t) => {
		const { git, write, check } = repo(t);
		const modes = [['--staged'], [], ['--head', 'HEAD']];
		const all = (list) => Promise.all(list.map((mode) => check(mode)));
		for (const { status } of await all(modes)) assert.equal(status, 0, 'control: nothing added');

		write('packages/deep/er/new.ts', lines(NEW_FILE_LIMIT));
		for (const result of await all(modes.slice(0, 2))) {
			assert.equal(result.status, 1, result.stderr);
			assert.match(result.stderr, /packages\/deep\/er\/new\.ts: 800 lines/);
			assert.doesNotMatch(result.stderr, /packages\/long\.ts/, 'a file already there is not named');
		}
		git('commit', '-q', '-m', 'too long');
		// Pre-push reads the commit: shortening the file without committing hides nothing.
		write('packages/deep/er/new.ts', lines(NEW_FILE_LIMIT - 1));
		assert.equal((await check(['--head', 'HEAD'])).status, 1);
		for (const { status } of await all(modes.slice(0, 2))) assert.equal(status, 0);
		git('commit', '-q', '-m', 'shorter');
		const passed = await check(['--head', 'HEAD']);
		assert.equal(passed.status, 0, passed.stderr);
		assert.match(passed.stdout, /1 new source file/);
	});

	test('growth, a move and an unmeasured file are not new source files', async (t) => {
		const { git, write, check } = repo(t);
		write('packages/short.ts', lines(1200, 'short'));
		git('mv', 'packages/long.ts', 'packages/moved.ts');
		write('packages/moved.ts', `${lines(900, 'long')}export const edited = 1;\n`);
		for (const path of ['new.test.ts', 'src/tests.rs', 'src/mounts_tests.rs', 'new.generated.ts'])
			write(`packages/${path}`, lines(1200, 'unmeasured'));
		write('docs/new.ts', lines(1200, 'docs'));
		const moved = await check(['--staged']);
		assert.equal(moved.status, 0, moved.stderr);
		assert.match(moved.stdout, /0 new source file/);

		// The old path stays, holding a shim: git pairs the two only once it breaks the old file.
		write('packages/long.ts', "export * from './moved.ts';\n");
		const shimmed = await check(['--staged']);
		assert.equal(shimmed.status, 0, shimmed.stderr);
	});

	test('a file moved in from a path that was not measured is new', async (t) => {
		const { git, write, check } = repo(t);
		write('packages/big.test.ts', lines(850, 'big'));
		git('commit', '-q', '-m', 'a long test');
		git('mv', 'packages/big.test.ts', 'packages/big.ts');
		const result = await check(['--staged']);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /packages\/big\.ts: 850 lines/);
	});

	test('a file git calls binary is still counted', async (t) => {
		const { write, check } = repo(t);
		write('.gitattributes', '*.ts binary\n');
		write('packages/new.ts', lines(850));
		const result = await check(['--staged']);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /packages\/new\.ts: 850 lines/);
	});

	test('a cohesive entry, read on the side checked, exempts a file until it grows by a fifth', async (t) => {
		const { root, git, write, check } = repo(t);
		write('packages/table.ts', lines(900));
		const entry = { 'packages/table.ts': { lines: 900, reason: 'One table' } };
		writeFileSync(join(root, 'sweep-cohesive.json'), JSON.stringify(entry));
		assert.equal((await check(['--staged'])).status, 1, 'the commit would not carry the entry');
		git('add', '.');
		for (const result of await Promise.all([check(['--staged']), check()]))
			assert.equal(result.status, 0, result.stderr);
		write('packages/table.ts', lines(1081));
		assert.match((await check(['--staged'])).stderr, /packages\/table\.ts: 1081 lines/);
		write('packages/table.ts', lines(400));
		const stale = await check(['--staged']);
		assert.equal(stale.status, 1);
		assert.match(stale.stderr, /packages\/table\.ts: is under 500 lines now: remove the entry/);
	});

	test('an entry that is malformed, missing its file or not measured is refused', () => {
		const files = { 'a.ts': lines(600), 'a.md': lines(600) };
		const rules = {
			measured: (path) => path.endsWith('.ts'),
			read: (p) => files[p],
			threshold: 500,
		};
		const of = (path, verdict) => staleEntries({ [path]: verdict }, rules);
		assert.deepEqual(of('a.ts', { lines: 600, reason: 'one job' }), []);
		for (const whole of [[], null, 42, 'text'])
			assert.match(staleEntries(whole, rules).join(), /must be an object/);
		assert.match(of('a.ts', { lines: '600', reason: 'one job' }).join(), /"lines"/);
		assert.match(of('a.ts', { lines: 600, reason: ' ' }).join(), /"reason"/);
		assert.match(of('gone.ts', { lines: 600, reason: 'one job' }).join(), /no longer exists/);
		assert.match(of('a.md', { lines: 600, reason: 'one job' }).join(), /not source the sweep/);
	});

	test('a first commit checks every file, and a merge does not blame the files it brings in', async (t) => {
		const first = await repo(t, { commit: false }).check(['--staged']);
		assert.equal(first.status, 1, first.stderr);
		assert.match(first.stderr, /packages\/long\.ts: 900 lines/);

		const { git, write, check } = repo(t);
		write('packages/ours.ts', lines(5));
		git('commit', '-q', '-m', 'ours');
		git('switch', '-q', 'main');
		write('packages/theirs.ts', lines(900));
		git('commit', '-q', '-m', 'theirs');
		git('switch', '-q', 'feature');
		git('merge', '-q', '--no-commit', '--no-ff', 'main');
		const merge = await check(['--staged']);
		assert.equal(merge.status, 0, merge.stderr);
		assert.match(merge.stdout, /1 new source file/);
	});

	test('it does not pass when it cannot measure or has no base', async (t) => {
		const { write, check } = repo(t);
		const noBase = await check([], { AFD_BASE: 'deadbeef'.repeat(5) });
		assert.equal(noBase.status, 2, noBase.stderr);
		assert.match(noBase.stderr, /AFD_BASE/);
		write('botcore.toml', '[sweep]\nextensions = [".absent"]\n');
		const empty = await check(['--staged']);
		assert.equal(empty.status, 2, empty.stderr);
		assert.match(empty.stderr, /no tracked file is measured source/);
	});
});
