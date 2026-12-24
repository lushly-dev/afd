import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { briefArguments } from './components-brief.mjs';
import { COMMAND, markPath } from './components-brief-hook.mjs';
import { needsBuild, REPO_ROOT } from './specimen-cli.mjs';
import { LIBRARY, SPECIMEN_CLI } from './umbel-components.mjs';

const script = fileURLToPath(new URL('./components-brief.mjs', import.meta.url));
const pack = join(REPO_ROOT, LIBRARY);

test('briefs from this checkout, and leaves out the rules a consumer replaces', () => {
	assert.deepEqual(briefArguments(['button']).args, ['--packs', pack, 'button']);
	assert.deepEqual(briefArguments(['button', '--packs', 'mine']).args, [
		'button',
		'--packs',
		'mine',
	]);
	const excluded = 'violet-elements/import.root,violet-elements/theme.install';
	for (const consumer of [['--consumer', 'loam'], ['--consumer=loam']])
		assert.deepEqual(briefArguments([...consumer, 'button']).args, [
			'--packs',
			pack,
			'--exclude-rules',
			excluded,
			'button',
		]);
	const both = ['--exclude-rules', 'a', '--consumer', 'loam', '--exclude-rules=b'];
	assert.deepEqual(briefArguments(both).args.slice(2), ['--exclude-rules', `${excluded},a,b`]);
	assert.match(briefArguments(['--consumer', 'nobody']).suggestion, /--consumer loam/);
	assert.match(briefArguments(['--consumer']).error, /none given/);
});

test('builds the CLI when it is missing or older than its source, and not for a test', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'components-brief-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const put = (path, seconds) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), '');
		utimesSync(join(root, path), seconds, seconds);
	};
	for (const source of [
		'packages/core/src/a.ts',
		'packages/server/src/a.ts',
		'foundations/specimen/src/deep/a.ts',
		'integrations/specimen-afd/src/a.ts',
		'endpoints/specimen-cli/src/a.ts',
	])
		put(source, 100);
	assert.equal(needsBuild(root), true, 'nothing built');
	put(SPECIMEN_CLI, 200);
	assert.equal(needsBuild(root), true, 'a package the CLI imports is not built');
	for (const unit of [
		'packages/core',
		'packages/server',
		'foundations/specimen',
		'integrations/specimen-afd',
	])
		put(`${unit}/dist/index.js`, 200);
	assert.equal(needsBuild(root), false);
	put('foundations/specimen/src/deep/a.test.ts', 300);
	assert.equal(needsBuild(root), false);
	put('foundations/specimen/src/deep/a.ts', 300);
	assert.equal(needsBuild(root), true, 'a source file changed');
});

test('the command the hook names answers, and marks the session as briefed', (t) => {
	assert.equal(COMMAND, 'node scripts/components-brief.mjs');
	const session = `brief-${process.pid}-${Date.now()}`;
	t.after(() => rmSync(markPath(session), { force: true }));
	const run = (...args) =>
		spawnSync(process.execPath, [script, ...args], {
			cwd: REPO_ROOT,
			encoding: 'utf8',
			env: { ...process.env, CLAUDE_CODE_SESSION_ID: session },
		});
	const failed = run('no-such-thing');
	assert.equal(failed.status, 1, failed.stderr);
	assert.equal(JSON.parse(failed.stdout).error.code, 'NOT_FOUND');
	assert.equal(existsSync(markPath(session)), false, 'a failed brief is no brief');
	const help = run('button', '--help');
	assert.equal(help.status, 0, help.stderr);
	assert.equal(JSON.parse(help.stdout).data.command, 'brief');
	assert.equal(existsSync(markPath(session)), false, 'help is no brief');

	// The form page Component Briefs measured: Umbel's brief of it was 30,286 bytes, and an agent's
	// shell cuts a command's output near 30,000 characters.
	const { status, stdout, stderr } = run(
		'button',
		'checkbox',
		'radio',
		'radio-group',
		'switch',
		'text-area',
		'text-field'
	);
	assert.equal(status, 0, stderr);
	const { data } = JSON.parse(stdout);
	assert.equal(Object.keys(data.components).length, 7);
	assert.deepEqual(data.unknown, []);
	assert.ok(Buffer.byteLength(stdout) < 28_000, `the brief is ${Buffer.byteLength(stdout)} bytes`);
	assert.equal(existsSync(markPath(session)), true);
});

test('its help lists the option this script adds, whatever else the call says', () => {
	const { status, stdout, stderr } = spawnSync(
		process.execPath,
		[script, '--consumer', 'nobody', '--help'],
		{ cwd: REPO_ROOT, encoding: 'utf8' }
	);
	assert.equal(status, 0, stderr);
	const { options } = JSON.parse(stdout).data;
	assert.equal(options.find(({ flag }) => flag === '--consumer')?.value, 'loam');
});
