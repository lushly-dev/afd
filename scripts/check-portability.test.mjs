import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(rootDir, 'scripts', 'check-portability.mjs');
const lefthookPath = join(rootDir, 'lefthook.yml');

const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(files) {
	const dir = mkdtempSync(join(tmpdir(), 'afd-portability-'));
	temps.push(dir);
	for (const [rel, content] of Object.entries(files)) {
		const target = join(dir, rel);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content, 'utf8');
	}
	return dir;
}

function runCheck(cwd, args = [], env = process.env) {
	return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', env });
}

/** Build a spawn call string without embedding a raw shim launch literal in this test file. */
const launch = (fn, cmd, rest) => `${fn}('${cmd}', ${rest})`;

/** Extract `pre-commit -> commands -> portability -> glob` from lefthook.yml. */
function readPreCommitPortabilityGlob() {
	const lines = readFileSync(lefthookPath, 'utf8').split(/\r?\n/);
	let section = '';
	let command = '';
	for (const line of lines) {
		if (/^\S/.test(line) && !line.startsWith('#')) {
			section = line.replace(/:.*$/, '').trim();
			command = '';
			continue;
		}
		if (section !== 'pre-commit') continue;
		const cmdMatch = line.match(/^ {4}([a-z0-9-]+):/);
		if (cmdMatch) {
			command = cmdMatch[1];
			continue;
		}
		if (command === 'portability') {
			const globMatch = line.match(/^ {6}glob:\s*["']?([^"'\r\n]+)["']?/);
			if (globMatch) return globMatch[1].trim();
		}
	}
	assert.fail('pre-commit.commands.portability.glob not found in lefthook.yml');
}

/** Match a `*.{a,b,c}` lefthook extension glob against a filename. */
function matchesExtensionGlob(glob, filename) {
	const m = glob.match(/^\*\.\{([^}]+)\}$/);
	assert.ok(m, `unexpected glob format: ${glob}`);
	const exts = new Set(m[1].split(',').map((ext) => `.${ext.trim()}`));
	return [...exts].some((ext) => filename.endsWith(ext));
}

test('passes a clean fixture with no portability errors (no-op control)', () => {
	const dir = makeFixture({
		'scripts/clean.mjs':
			"import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['status']);\n",
		'endpoints/app/src/ok.ts': 'export const ok = true;\n',
		'foundations/lib/scripts/ok.mjs': `${launch('spawn', 'pnpm', "['--version'], { shell: process.platform === 'win32' }")};\n`,
	});
	const result = runCheck(dir);
	assert.equal(result.status, 0, result.stderr);
});

test('flags bare shim spawns with no shell and with explicit shell: false', () => {
	const dir = makeFixture({
		'scripts/no-shell.mjs': `${launch('execFileSync', 'npx', "['vitest', 'run']")};\n`,
		'scripts/shell-false.mjs': `${launch('spawnSync', 'pnpm', "['--version'], { stdio: 'inherit', shell: false }")};\n`,
		'scripts/shell-falsy-and-chained.mjs': [
			`const out = ${launch('execFileSync', 'npm', "['--version'], { shell: undefined }")}.toString();`,
			`${launch('spawnSync', 'yarn', "['--version'], { shell: true }")};`,
		].join('\n'),
		'scripts/shell-in-string-and-comment.mjs': [
			`${launch('execFileSync', 'pnpm', "['--note', 'shell: true']")};`,
			`${launch('spawnSync', 'npx', "['tsc'], { /* shell: true */ stdio: 'inherit' }")};`,
		].join('\n'),
		'scripts/shell-other-falsy.mjs': [
			`${launch('spawnSync', 'pnpm', "['a'], { shell: null }")};`,
			`${launch('spawnSync', 'pnpm', "['b'], { shell: 0 }")};`,
			`${launch('spawnSync', 'pnpm', "['c'], { shell: '' }")};`,
			`${launch('spawnSync', 'pnpm', "['d'], { shell: !1 }")};`,
			`${launch('spawnSync', 'pnpm', "['e'], { shell: (false) }")};`,
			`${launch('spawnSync', 'pnpm', "['f'], { shell: ((undefined)) }")};`,
			`${launch('spawnSync', 'pnpm', "['g'], { shell: !true }")};`,
		].join('\n'),
		'scripts/shell-nested-object.mjs': [
			`${launch('spawnSync', 'pnpm', "['a'], { env: { ...process.env, shell: '/bin/sh' } }")};`,
			`${launch('spawnSync', 'pnpm', "['b'], { shell: false, env: { shell: '1' } }")};`,
		].join('\n'),
		'scripts/shell-ok.mjs': [
			`${launch('execFileSync', 'pnpm', "['--version'], { shell: process.platform === 'win32' }")};`,
			`${launch('execFileSync', 'pnpm', "['--version'], { shell: (process.platform === 'win32') }")};`,
			`${launch('spawn', 'npx', "['biome'], { shell: true }")};`,
			`${launch('spawnSync', 'pnpm', "['--version'], { shell: true, env: { shell: false } }")};`,
			`${launch('spawnSync', 'npm', "['--version'], { shell: 'cmd.exe' }")};`,
			'// portability-ok: intentional test fixture',
			`${launch('execFileSync', 'pnpm', "['--version'], { shell: false }")};`,
		].join('\n'),
	});

	for (const [bad, expectedCount] of [
		['scripts/no-shell.mjs', 1],
		['scripts/shell-false.mjs', 1],
		['scripts/shell-falsy-and-chained.mjs', 1],
		['scripts/shell-in-string-and-comment.mjs', 2],
		['scripts/shell-other-falsy.mjs', 7],
		['scripts/shell-nested-object.mjs', 2],
	]) {
		const res = runCheck(dir, [bad]);
		assert.equal(res.status, 1, `expected ${bad} to fail`);
		assert.match(res.stderr, /Package manager started without a shell/, `${bad}: ${res.stderr}`);
		assert.match(
			res.stderr,
			new RegExp(`${expectedCount} portability error\\(s\\)`),
			`${bad}: ${res.stderr}`
		);
	}

	const ok = runCheck(dir, ['scripts/shell-ok.mjs']);
	assert.equal(ok.status, 0, ok.stderr);
});

test('default scan includes endpoints/, foundations/, and integrations/ and skips target/', () => {
	const winPath = ['C:', 'Users', 'dev', 'repo'].join('\\\\');
	const dir = makeFixture({
		'endpoints/demo/scripts/run.mjs': `${launch('execFileSync', 'pnpm', "['build']")};\n`,
		'foundations/fast-af/packages/demo/scripts/run.mjs': `${launch('spawnSync', 'npx', "['tsc']")};\n`,
		'integrations/demo/scripts/run.mjs': `${launch('spawn', 'npm', "['test'], { shell: false }")};\n`,
		'foundations/specimen/host/target/debug/out.json': `{"path":"${winPath}"}\n`,
	});

	const result = runCheck(dir);
	assert.equal(
		result.status,
		1,
		'expected violations in endpoints/, foundations/, integrations/ to fail'
	);
	assert.match(result.stderr, /endpoints[\\/]demo[\\/]scripts[\\/]run\.mjs/);
	assert.match(
		result.stderr,
		/foundations[\\/]fast-af[\\/]packages[\\/]demo[\\/]scripts[\\/]run\.mjs/
	);
	assert.match(result.stderr, /integrations[\\/]demo[\\/]scripts[\\/]run\.mjs/);
	assert.doesNotMatch(result.stderr, /target[\\/]debug[\\/]out\.json/);
	assert.match(result.stderr, /3 portability error\(s\)/);
});

test('pre-commit portability glob in lefthook.yml covers .mjs, .cjs, and .tsx scripts', () => {
	const glob = readPreCommitPortabilityGlob();
	for (const sample of [
		'scripts/tool.mjs',
		'scripts/tool.cjs',
		'packages/web/App.tsx',
		'packages/core/index.ts',
		'scripts/run.js',
		'package.json',
		'README.md',
		'lefthook.yml',
		'config.yaml',
	]) {
		assert.ok(
			matchesExtensionGlob(glob, sample),
			`lefthook.yml pre-commit portability glob "${glob}" does not match ${sample}`
		);
	}
});

// The converged script (#2834): one source for AFD and Lushly, each repository's scope in a config.

const backslash = String.fromCharCode(92);
const winHome = ['C:', 'Users', 'dev', 'repo'].join(backslash);

test('a config scopes the scan: include, exclude and skipped segments', () => {
	const dir = makeFixture({
		'scripts/policy/portability.json': JSON.stringify({
			include: ['src/', 'README.md'],
			exclude: ['src/vendor/'],
			skipSegments: ['generated'],
		}),
		'src/a.ts': `export const a = '${winHome}';\n`,
		'src/vendor/b.ts': `export const b = '${winHome}';\n`,
		'src/generated/c.ts': `export const c = '${winHome}';\n`,
		'other/d.ts': `export const d = '${winHome}';\n`,
	});
	const result = runCheck(dir);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /src\/a\.ts:1 {2}Windows user-home absolute path detected/);
	assert.doesNotMatch(result.stderr, /vendor|generated|other\//);
	// The drive-path and user-home patterns both match it.
	assert.match(result.stderr, /2 portability error\(s\) across 1 file\(s\)/);
	// Explicit files take the same filters, so a hook's staged files outside the scope pass.
	assert.equal(runCheck(dir, ['other/d.ts', 'src/vendor/b.ts']).status, 0);
});

test('Markdown is skipped by default and checked with markdown: "scan"', () => {
	const files = { 'docs/setup.md': `* Clone into ${winHome}\n` };
	assert.equal(runCheck(makeFixture(files), ['docs/setup.md']).status, 0);
	const scanned = makeFixture({
		...files,
		'scripts/policy/portability.json': JSON.stringify({ markdown: 'scan' }),
	});
	const result = runCheck(scanned, ['docs/setup.md']);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /docs\/setup\.md:1/);
});

test('comment lines are skipped by default and checked with comments: "scan"', () => {
	const files = {
		'src/a.ts': `// cloned into ${winHome}
export const a = 1;
`,
	};
	assert.equal(runCheck(makeFixture(files), ['src/a.ts']).status, 0);
	const scanned = makeFixture({
		...files,
		'scripts/policy/portability.json': JSON.stringify({ comments: 'scan' }),
	});
	const result = runCheck(scanned, ['src/a.ts']);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /src\/a\.ts:1 {2}Windows/);
});

test('names the configured spawn suggestion, and a --config path wins over the default', () => {
	const dir = makeFixture({
		'tools/run.mjs': `${launch('execFileSync', 'pnpm', "['build']")};\n`,
		'portability.json': JSON.stringify({ spawnSuggestion: 'Use the house helper.' }),
	});
	const result = runCheck(dir, ['--config', 'portability.json', 'tools/run.mjs']);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Use the house helper\./);
});

test('refuses a full scan that finds no file, but not a hook call whose files are all skipped', () => {
	const dir = makeFixture({ 'notes.txt': `${winHome}\n` });
	const result = runCheck(dir);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /refusing a vacuous pass/);
	assert.equal(runCheck(dir, ['notes.txt']).status, 0);
});

/** Run git inside a fixture without inherited GIT_* hook variables, failing on non-zero exit. */
function git(cwd, ...args) {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
	);
	execFileSync('git', args, { cwd, env, stdio: 'pipe' });
}

/** A git repository with an ignored build file that would fail the check if scanned. */
function gitFixture() {
	const dir = makeFixture({
		'.gitignore': 'build/\n',
		'build/out.json': JSON.stringify({ path: winHome }),
		'src/ok.ts': 'export const ok = true;\n',
	});
	git(dir, 'init', '-q');
	return dir;
}

test('lists files from git, so an ignored file is never scanned', () => {
	const result = runCheck(gitFixture());
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /across 1 file\(s\)/);
});

test("ignores a caller's GIT_DIR, so a hook's environment cannot redirect the listing", () => {
	const dir = gitFixture();
	const result = runCheck(dir, [], {
		...process.env,
		GIT_DIR: join(dir, 'no-such-git-dir'),
		GIT_WORK_TREE: join(dir, 'build'),
	});
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /across 1 file\(s\)/);
});

test('fails closed in a work tree git cannot list, instead of walking the folder', () => {
	const dir = gitFixture();
	const result = runCheck(dir, [], { ...process.env, PATH: '', Path: '' });
	assert.equal(result.status, 1, result.stdout);
	assert.match(result.stderr, /Unable to enumerate tracked files with git under .+ \(ENOENT\)/);
	assert.doesNotMatch(result.stdout, /passed/);
});

test('refuses a named file that is not there, rather than passing an empty scan', () => {
	const dir = makeFixture({ 'src/ok.ts': 'export const ok = true;\n' });
	const result = runCheck(dir, ['src/ok.ts', 'src/missing.ts']);
	assert.equal(result.status, 2, result.stdout);
	assert.match(result.stderr, /not a file: src\/missing\.ts/);
});

test('refuses an unknown config key or a bad value with exit 2', () => {
	for (const config of [
		{ includes: [] },
		{ markdown: 'yes' },
		{ comments: 'no' },
		{ include: 'src/' },
	]) {
		const dir = makeFixture({ 'portability.json': JSON.stringify(config), 'a.ts': '' });
		const result = runCheck(dir, ['--config', 'portability.json']);
		assert.equal(result.status, 2, JSON.stringify(config));
	}
});

test('a copy of the script, such as the seeded skill mirror, passes even with comments scanned', () => {
	const dir = makeFixture({
		'skills/gate-discipline/scripts/check-portability.mjs': readFileSync(script, 'utf8'),
		'scripts/policy/portability.json': JSON.stringify({ comments: 'scan' }),
		'src/ok.ts': 'export const ok = true;\n',
	});
	const result = runCheck(dir);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /across 3 file\(s\)/);
});

test('scans a same-named check-portability.mjs under another folder and skips only itself (#3408)', () => {
	const planted = `export const home = '${winHome}';\n`;
	const dir = makeFixture({
		'scripts/check-portability.mjs': `${readFileSync(script, 'utf8')}\n// ${winHome}\n`,
		'scripts/policy/portability.json': JSON.stringify({ comments: 'scan' }),
		'packages/example/check-portability.mjs': planted,
		'src/ok.ts': 'export const ok = true;\n',
	});
	// Run the fixture's own copy: it skips itself by realpath even though its comment carries a
	// planted path, while still scanning packages/example/check-portability.mjs and failing on it.
	const runOwn = (cwd, args = []) =>
		spawnSync(process.execPath, [join(cwd, 'scripts/check-portability.mjs'), ...args], {
			cwd,
			encoding: 'utf8',
		});
	const failed = runOwn(dir);
	assert.equal(failed.status, 1, failed.stdout);
	assert.match(failed.stderr, /packages\/example\/check-portability\.mjs:1/);
	assert.doesNotMatch(failed.stderr, /scripts\/check-portability\.mjs/);
	// Remove the violation in the other file: the running script's own planted line still stays skipped.
	writeFileSync(join(dir, 'packages/example/check-portability.mjs'), 'export const ok = true;\n');
	const passed = runOwn(dir);
	assert.equal(passed.status, 0, passed.stderr);
	assert.match(passed.stdout, /across 3 file\(s\)/);
});

test('counts only read files: skips deleted tracked files, refuses all-deleted, fails on read errors (#3408)', () => {
	// Tracked file deleted from working tree (ENOENT): skipped quietly and not counted.
	const deleted = makeFixture({
		'src/ok.ts': 'export const ok = true;\n',
		'src/gone.ts': 'export const gone = true;\n',
	});
	git(deleted, 'init', '-q');
	git(deleted, 'add', 'src/ok.ts', 'src/gone.ts');
	rmSync(join(deleted, 'src/gone.ts'));
	const partial = runCheck(deleted);
	assert.equal(partial.status, 0, partial.stderr);
	assert.match(partial.stdout, /across 1 file\(s\)/);

	// All tracked files deleted: refuses a vacuous pass.
	rmSync(join(deleted, 'src/ok.ts'));
	const allGone = runCheck(deleted);
	assert.equal(allGone.status, 1, allGone.stdout);
	assert.match(allGone.stderr, /refusing a vacuous pass/);

	// Unreadable tracked file replaced by a directory (EISDIR on every platform): fails and is not counted.
	const isDir = makeFixture({
		'src/ok.ts': 'export const ok = true;\n',
		'src/unreadable.ts': 'export const x = 1;\n',
	});
	git(isDir, 'init', '-q');
	git(isDir, 'add', 'src/ok.ts', 'src/unreadable.ts');
	rmSync(join(isDir, 'src/unreadable.ts'));
	mkdirSync(join(isDir, 'src/unreadable.ts'));
	const dirErr = runCheck(isDir);
	assert.equal(dirErr.status, 1, dirErr.stdout);
	assert.match(dirErr.stderr, /src\/unreadable\.ts {2}Unable to read file \(EISDIR\)/);
	assert.match(dirErr.stderr, /1 portability error\(s\) across 1 file\(s\) checked/);

	// Broken UTF-8 encoding: fails and is not counted.
	const badUtf8 = makeFixture({ 'src/ok.ts': 'export const ok = true;\n' });
	writeFileSync(join(badUtf8, 'src/broken.ts'), Buffer.from([0xff, 0xfe, 0x00]));
	const utf8Err = runCheck(badUtf8);
	assert.equal(utf8Err.status, 1, utf8Err.stdout);
	assert.match(utf8Err.stderr, /src\/broken\.ts {2}Unable to read file/);
	assert.match(utf8Err.stderr, /1 portability error\(s\) across 1 file\(s\) checked/);

	// Unreadable file permissions (EACCES) on non-root POSIX.
	if (
		process.platform !== 'win32' &&
		typeof process.getuid === 'function' &&
		process.getuid() !== 0
	) {
		const noPerm = makeFixture({
			'src/ok.ts': 'export const ok = true;\n',
			'src/secret.ts': 'export const secret = true;\n',
		});
		const secretPath = join(noPerm, 'src/secret.ts');
		chmodSync(secretPath, 0o000);
		try {
			const permErr = runCheck(noPerm);
			assert.equal(permErr.status, 1, permErr.stdout);
			assert.match(permErr.stderr, /src\/secret\.ts {2}Unable to read file \(EACCES\)/);
			assert.match(permErr.stderr, /1 portability error\(s\) across 1 file\(s\) checked/);
		} finally {
			chmodSync(secretPath, 0o644);
		}
	}
});
