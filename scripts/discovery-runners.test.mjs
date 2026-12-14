#!/usr/bin/env node
// Pins check-test-discovery.mjs's output per runner while its analyzers move into their own
// modules (lushly-dev/afd#4911): each fixture was captured from the unsplit script, and a split
// must reproduce it exactly.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkTestDiscovery } from './check-test-discovery.mjs';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'test-discovery');
const roots = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A git repository holding `files` in its index, as the capture built it. */
function repository(files) {
	const root = mkdtempSync(join(tmpdir(), 'discovery-runners-'));
	roots.push(root);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
	);
	execFileSync('git', ['init', '-q'], { cwd: root, env });
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	execFileSync('git', ['add', '-A'], { cwd: root, env });
	return root;
}

for (const runner of [
	'pytest',
	'cargo',
	'ctest',
	'vitest',
	'playwright',
	'jest',
	'node',
	'custom',
]) {
	const { scenarios } = JSON.parse(readFileSync(join(fixtures, `${runner}.json`), 'utf8'));
	for (const scenario of scenarios) {
		test(`test discovery (${runner}): ${scenario.name}`, () => {
			const files = scenario.files ?? scenarios[scenario.filesFrom].files;
			const result = checkTestDiscovery({
				root: repository(files),
				paths: scenario.paths ?? [],
			});
			assert.deepEqual(result, scenario.expected);
		});
	}
}
