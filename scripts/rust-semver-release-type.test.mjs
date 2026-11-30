import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { python3 } from './release/exec-tool.mjs';

const script = resolve('scripts/rust-semver-release-type.py');

function runScript(manifestVersion, baselineVersion, changesetFiles = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'afd-rust-semver-'));
	try {
		const manifest = join(dir, 'Cargo.toml');
		writeFileSync(manifest, `[package]\nname = "afd"\nversion = "${manifestVersion}"\n`, 'utf8');
		for (const [name, content] of Object.entries(changesetFiles)) {
			writeFileSync(join(dir, name), content, 'utf8');
		}
		const { file, args } = python3();
		const result = spawnSync(
			file,
			[...args, script, '--manifest', manifest, '--changesets', dir, '--baseline', baselineVersion],
			{ encoding: 'utf8' }
		);
		assert.equal(result.status, 0, result.stderr || result.stdout);
		return result.stdout.trim();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('manifest ahead of crates.io with pending patch stays major for 0.x', () => {
	assert.equal(
		runScript('0.4.0', '0.3.0', { 'fix.md': '---\n"afd-rust": patch\n---\n\nFix.\n' }),
		'--release-type=major'
	);
});

test('manifest ahead of crates.io with no changeset is major for 0.x', () => {
	assert.equal(runScript('0.4.0', '0.3.0'), '--release-type=major');
});

test('same 0.x version maps pending minor to major and pending patch to patch', () => {
	assert.equal(
		runScript('0.3.0', '0.3.0', { 'feat.md': '---\n"afd-rust": minor\n---\n\nFeat.\n' }),
		'--release-type=major'
	);
	assert.equal(
		runScript('0.3.0', '0.3.0', { 'fix.md': '---\n"afd-rust": patch\n---\n\nFix.\n' }),
		'--release-type=patch'
	);
});

test('same version with no pending changeset omits --release-type override', () => {
	assert.equal(runScript('0.3.0', '0.3.0'), '');
});

test('post-1.0 versions derive major, minor, and patch from baseline to projected version', () => {
	assert.equal(
		runScript('1.1.0', '1.0.0', { 'fix.md': '---\n"afd-rust": patch\n---\n' }),
		'--release-type=minor'
	);
	assert.equal(
		runScript('2.0.0', '1.4.0', { 'fix.md': '---\n"afd-rust": patch\n---\n' }),
		'--release-type=major'
	);
	assert.equal(
		runScript('1.0.0', '1.0.0', { 'feat.md': '---\n"afd-rust": minor\n---\n' }),
		'--release-type=minor'
	);
	assert.equal(
		runScript('1.0.0', '1.0.0', { 'fix.md': '---\n"afd-rust": patch\n---\n' }),
		'--release-type=patch'
	);
	assert.equal(
		runScript('1.0.0', '1.0.0', { 'break.md': '---\n"afd-rust": major\n---\n' }),
		'--release-type=major'
	);
});

test('frontmatter parser ignores README.md and body text and supports single quotes', () => {
	assert.equal(
		runScript('0.3.0', '0.3.0', {
			'README.md': '---\n"afd-rust": major\n---\n',
			'a.md': '---\n"afd-rust": patch\n---\n\nBody with "afd-rust": major\n',
		}),
		'--release-type=patch'
	);
	assert.equal(
		runScript('0.3.0', '0.3.0', {
			'a.md': '---\n"afd-rust": patch\n---\n',
			'b.md': "---\n'afd-rust': minor\n---\n",
		}),
		'--release-type=major'
	);
});

test('latest_published_version skips yanked releases and prereleases', () => {
	const { file, args } = python3();
	const check = spawnSync(
		file,
		[
			...args,
			'-c',
			`import importlib.util, sys
spec = importlib.util.spec_from_file_location('m', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
lines = [
    '{"vers":"0.2.0","yanked":false}',
    '{"vers":"0.3.0","yanked":false}',
    '{"vers":"0.4.0-rc.1","yanked":false}',
    '{"vers":"0.4.0","yanked":true}',
]
assert mod.latest_published_version(lines) == '0.3.0'`,
			script,
		],
		{ encoding: 'utf8' }
	);
	assert.equal(check.status, 0, check.stderr || check.stdout);
});
