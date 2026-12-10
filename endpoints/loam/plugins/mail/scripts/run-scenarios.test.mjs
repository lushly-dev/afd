/**
 * How `run-scenarios.mjs` chooses its files: a folder stands for its scenario files, `--tag` keeps those whose
 * top-level `tags` (a flow or a block list) name one of the tags, and each tag asked for must name a file.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	DEFAULT_SEED,
	jobOf,
	parseArgs,
	seedFor,
	selectScenarios,
	tagsOf,
} from './run-scenarios.mjs';

const folder = mkdtempSync(join(tmpdir(), 'mail-run-scenarios-'));
after(() => rmSync(folder, { recursive: true, force: true }));

const write = (name, text) => {
	const path = join(folder, name);
	writeFileSync(path, text);
	return path;
};

write('a.scenario.yaml', 'name: A\ntags: [slice, mail-app]\nsteps: []\n');
write('b.scenario.yaml', "name: B\ntags:\n  - f7c # the PR\n  - 'mail-app'\nsteps: []\n");
write('c.scenario.yaml', 'name: C\nsteps: []\n');
write('notes.yaml', 'tags: [slice]\n');

test('tagsOf reads a flow list and a block list, quoted or not', () => {
	assert.deepEqual(tagsOf('tags: [slice, "mail-app", \'mail-engine\']\n'), [
		'slice',
		'mail-app',
		'mail-engine',
	]);
	assert.deepEqual(tagsOf('name: x\ntags:\n  - slice\n\n  - f7c\nsteps:\n  - command: y\n'), [
		'slice',
		'f7c',
	]);
	assert.deepEqual(tagsOf('name: x\nsteps: []\n'), []);
	// A step's own `tags:` is indented, so it is not the file's.
	assert.deepEqual(tagsOf('steps:\n  - tags: [slice]\n'), []);
});

test('tagsOf refuses a top-level tags it cannot read, so no file is left out unseen', () => {
	assert.throws(() => tagsOf('tags: slice\n'), /not a single value/);
	assert.throws(() => tagsOf('tags: [slice,\n  f7c]\n'), /must close on its line/);
	assert.throws(() => tagsOf('tags:\nsteps: []\n'), /empty or not a block list/);
});

test('a folder stands for its scenario files, sorted; other files in it are not scenarios', () => {
	assert.deepEqual(
		selectScenarios([folder], []).map((file) => basename(file)),
		['a.scenario.yaml', 'b.scenario.yaml', 'c.scenario.yaml']
	);
});

test('--tag keeps the files naming one of the tags, from flow and block lists alike', () => {
	const names = (tags) => selectScenarios([folder], tags).map((file) => basename(file));
	assert.deepEqual(names(['slice']), ['a.scenario.yaml']);
	assert.deepEqual(names(['f7c']), ['b.scenario.yaml']);
	assert.deepEqual(names(['slice', 'f7c']), ['a.scenario.yaml', 'b.scenario.yaml']);
	assert.deepEqual(names(['mail-app']), ['a.scenario.yaml', 'b.scenario.yaml']);
});

test('each tag asked for must name a file, even beside one that does', () => {
	assert.throws(() => selectScenarios([folder], ['nope']), /no scenario file is tagged nope/);
	assert.throws(
		() => selectScenarios([folder], ['slice', 'f7x']),
		/no scenario file is tagged f7x$/
	);
	assert.throws(() => selectScenarios([join(folder, 'missing.scenario.yaml')], []), /not found/);
});

test('parseArgs takes --bin, repeated --tag and paths', () => {
	const parsed = parseArgs(['--tag', 'slice', 'x', '--tag', 'f7c', '--bin', 'b']);
	assert.deepEqual(parsed.tags, ['slice', 'f7c']);
	assert.deepEqual(parsed.scenarios, [resolve('x')]);
	assert.equal(parsed.bin, resolve('b'));
	assert.throws(() => parseArgs(['--tag']), /requires a value/);
});

test("the mail app's scenario files all read, and `slice` names jobs 7, 10 and 12", () => {
	const app = fileURLToPath(new URL('../docs/scenarios/app/', import.meta.url));
	assert.deepEqual(
		selectScenarios([app], ['slice']).map((file) => basename(file)),
		[
			'find-a-message.scenario.yaml',
			'no-agent-approves.scenario.yaml',
			'what-needs-me.scenario.yaml',
		]
	);
	for (const tag of ['f7c', 'f7e', 'f7g', 'f7i', 'f7k', 'f7m', 'f9'])
		assert.ok(selectScenarios([app], [tag]).length > 0, tag);
});

test('jobOf and seedFor map F9 batch-review jobs to their seeds and default to mail-f-base', () => {
	assert.equal(
		jobOf('name: X\njob: review-a-batch-in-sends\ntags: [f9]\n'),
		'review-a-batch-in-sends'
	);
	assert.equal(jobOf("job: 'send-the-rest-after-a-break' # B3\n"), 'send-the-rest-after-a-break');
	assert.equal(jobOf('name: NoJob\nsteps: []\n'), null);
	const app = fileURLToPath(new URL('../docs/scenarios/app/', import.meta.url));
	assert.equal(seedFor(join(app, 'review-a-batch-in-sends.scenario.yaml')), 'mail-f9-forty');
	assert.equal(seedFor(join(app, 'send-the-rest-after-a-break.scenario.yaml')), 'mail-f9-partial');
	assert.equal(seedFor(join(app, 'agent-proposes-a-batch.scenario.yaml')), DEFAULT_SEED);
	assert.equal(seedFor(join(app, 'review-reply-set.scenario.yaml')), DEFAULT_SEED);
});
