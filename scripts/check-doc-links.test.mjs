import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

/** Fixture folders, removed once this file's tests finish so no git fixture outlives the run. */
const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const script = join(dirname(fileURLToPath(import.meta.url)), 'check-doc-links.mjs');

/** The environment without a hook's `GIT_*` variables, which would point git at this repository. */
const env = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
);

/** A git repository holding `files` by path, all tracked. */
function fixture(files) {
	const root = mkdtempSync(join(tmpdir(), 'afd-doc-links-'));
	temps.push(root);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	execFileSync('git', ['init', '-q'], { cwd: root, env });
	execFileSync('git', ['add', '-A'], { cwd: root, env });
	return root;
}

function run(root) {
	return spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8', env });
}

test('links to files and folders that exist pass, with anchors, URLs and code ignored', () => {
	const result = run(
		fixture({
			'README.md': [
				'[guide](docs/guide.md#setup) [folder](docs/) [site](https://example.com/x.md)',
				'[here](#top) [mail](mailto:a@b.c) `[code](missing.md)`',
				'```md',
				'[fenced](missing.md)',
				'```',
			].join('\n'),
			'docs/guide.md': '[back](../README.md) [space](my%20file.md)\n',
			'docs/my file.md': 'x\n',
			'.changeset/entry.md': '[changelog-relative](./spec.md)\n',
		})
	);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /Relative links resolve in 3 Markdown files/);
});

test('a link to a missing file fails with its file, line and target', () => {
	const result = run(
		fixture({
			'README.md': 'intro\n\nSee [the roadmap](ROADMAP.md) and ![logo](img/logo.png).\n',
			'docs/a.md': '[moved](../active/x/plan.md#out-of-scope)\n',
		})
	);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /README\.md:3: ROADMAP\.md/);
	assert.match(result.stderr, /README\.md:3: img\/logo\.png/);
	assert.match(result.stderr, /docs\/a\.md:1: \.\.\/active\/x\/plan\.md#out-of-scope/);
	assert.match(result.stderr, /3 broken relative link/);
});

test('a longer fence is closed only by a fence at least as long', () => {
	const result = run(
		fixture({
			'README.md': ['````md', '```', '[inside](missing.md)', '````', '[after](gone.md)'].join('\n'),
		})
	);
	assert.equal(result.status, 1);
	assert.doesNotMatch(result.stderr, /missing\.md/);
	assert.match(result.stderr, /README\.md:5: gone\.md/);
});

test('wrapped link text, angle destinations, images in links and case are all checked', () => {
	const result = run(
		fixture({
			'README.md': [
				'A [link whose text',
				'wraps](gone-wrapped.md) and [spaced](<missing guide.md> "title").',
				'[![badge](docs/guide.md)](gone-outer.md) and [cased](docs/GUIDE.md).',
				'[good](<docs/my guide.md>) [up](../outside.md)',
			].join('\n'),
			'docs/guide.md': 'x\n',
			'docs/my guide.md': 'x\n',
		})
	);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /README\.md:2: gone-wrapped\.md/);
	assert.match(result.stderr, /README\.md:2: missing guide\.md/);
	assert.match(result.stderr, /README\.md:3: gone-outer\.md/);
	assert.match(result.stderr, /README\.md:3: docs\/GUIDE\.md/);
	assert.match(result.stderr, /README\.md:4: \.\.\/outside\.md/);
	assert.doesNotMatch(result.stderr, /my guide|docs\/guide\.md/);
	assert.match(result.stderr, /5 broken relative link/);
});

test('a scan that finds no Markdown file fails', () => {
	const result = run(fixture({ 'notes.txt': '[x](gone.md)\n' }));
	assert.equal(result.status, 1);
	assert.match(result.stderr, /No tracked Markdown file/);
});
