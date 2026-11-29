import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as lists from './findings-lists.mjs';
import {
	CHANNELS,
	CLASSES,
	FOUND_BY_HELP,
	foundBy,
	foundByProblems,
	gitSubject,
	isFix,
} from './found-by.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const gateOutcome = join(root, 'endpoints/botcore/src/botcore/commands/gate_outcome');

describe('found-by', () => {
	it("keeps the lists and the fix rule of Botcore's fix-commit inventory", () => {
		// findings-lists.test.mjs holds the lists to record.py; this module takes them from there
		assert.equal(CHANNELS, lists.CHANNELS);
		assert.equal(CLASSES, lists.CLASSES);
		assert.ok(!CLASSES.includes(lists.MISSING_TEST), 'a request for a test is no class');
		const main = readFileSync(join(gateOutcome, 'main.py'), 'utf8');
		assert.ok(main.includes('FIX = re.compile(r"^fix(?:\\([^)\\n]*\\))?!?:")'), 'FIX in main.py');
		assert.ok(
			main.includes(
				'FOUND_BY = re.compile(r"^found-by:[ \\t]*(.*?)[ \\t]*$", re.IGNORECASE | re.MULTILINE)'
			),
			'FOUND_BY in main.py'
		);
	});

	it('tells a fix by its subject, as the inventory does', () => {
		for (const subject of ['fix: a', 'fix(scope): a', 'fix!: a', 'fix(scope)!: a'])
			assert.ok(isFix(`${subject}\n`), subject);
		for (const subject of [
			'feat: a',
			'Fix: a',
			'fixes: a',
			'Revert "fix: a"',
			'chore: a\n\nfix: b',
		])
			assert.ok(!isFix(`${subject}\n`), subject);
	});

	it("reads each line once and names the ones off the lists, as Botcore's own test does", () => {
		// endpoints/botcore/tests/test_gate_outcome_main.py, test_found_by_lines_are_read_each_once
		const message =
			'fix: mend\n\nFound-by: use contract #27\nfound-by: Review Logic\n' +
			'Found-by: use contract #27\nFound-by: luck logic\nFound-by: use\n';
		assert.deepEqual(foundBy(message), {
			lines: [
				['use', 'contract', 27],
				['review', 'logic', null],
			],
			unread: ['Found-by: luck logic', 'Found-by: use'],
		});
		assert.deepEqual(foundBy('fix: mend\n'), { lines: [], unread: [] });
		assert.deepEqual(foundBy('fix: mend\r\n\r\nFound-by:\treview  logic \r\n').lines, [
			['review', 'logic', null],
		]);
	});

	it("gives git's subject of a message, as %s does", (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'afd-found-by-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		// No variable or setting of this machine reaches the fixture, and commit-tree needs an
		// identity, which a CI runner has none of.
		const env = {
			...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
			GIT_CONFIG_GLOBAL: join(dir, 'none'),
			GIT_CONFIG_NOSYSTEM: '1',
			GIT_AUTHOR_NAME: 'Owner',
			GIT_AUTHOR_EMAIL: 'owner@example.com',
			GIT_COMMITTER_NAME: 'Owner',
			GIT_COMMITTER_EMAIL: 'owner@example.com',
		};
		const git = (args, input) =>
			execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', input, stdio: 'pipe' });
		git(['init', '-q']);
		const tree = git(['mktree'], '').trim();
		for (const message of [
			'fix: a\n',
			'\n \t\nfix: leading blank lines\n\nbody\n',
			'fix(one\ntwo):  wrapped  \t\n\nbody\n',
			'fix: a\r\nb\n \nc\n',
			'  indented: kept\n',
			'\f\nfix: b\n',
			'fix(a\n\f\nb): x\n',
			'fix: a\v\n',
			'',
		]) {
			const commit = git(['commit-tree', tree], message).trim();
			const subject = git(['log', '-1', '--format=%s', commit]);
			assert.equal(gitSubject(message), subject.replace(/\n$/, ''), JSON.stringify(message));
		}
		assert.ok(isFix(gitSubject('\nfix(one\ntwo): x\n')));
		assert.deepEqual(foundByProblems('\nfix: missing\n').length, 1, "a fix by git's subject");
		assert.deepEqual(foundByProblems('fix: m\n', 'feat: m'), [], 'the subject given decides');
	});

	it('keeps issue numbers exact past 2^53, as Python does', () => {
		const { lines } = foundBy(
			'fix: m\n\nFound-by: use logic #9007199254740992\nFound-by: use logic #9007199254740993\n'
		);
		assert.deepEqual(lines, [
			['use', 'logic', 9007199254740992n],
			['use', 'logic', 9007199254740993n],
		]);
	});

	it('ends lines and splits words where Python does, not where JavaScript would', () => {
		// Each answer is what Botcore's found_by gave for the same message: [lines, unread].
		const cases = [
			['Found-by: use logic\u2028extra', [[], 1]],
			['Found-by: use\ufefflogic', [[], 1]],
			['Found-by: use\u0085logic', [[['use', 'logic', null]], 0]],
			['Found-by: use\u001clogic', [[['use', 'logic', null]], 0]],
			['Found-by: use logic\rFound-by: review claim', [[], 1]],
			['x\u2029Found-by: use logic', [[], 0]],
			['Found-by: use logic #0012\nFound-by: use logic #12', [[['use', 'logic', 12]], 0]],
			['FOUND-BY: SWEEP Security #7', [[['sweep', 'security', 7]], 0]],
			['  Found-by: use logic', [[], 0]],
		];
		for (const [lines, expected] of cases) {
			const { lines: read, unread } = foundBy(`fix: mend\n\n${lines}\n`);
			assert.deepEqual([read, unread.length], expected, JSON.stringify(lines));
		}
	});

	it('asks a fix for one line that reads, and refuses any that does not', () => {
		assert.deepEqual(foundByProblems('fix: mend\n\nFound-by: review logic\n'), []);
		assert.deepEqual(
			foundByProblems(
				'fix: mend\n\nAssisted-by: Claude Code\nFound-by: use contract #1\nFound-by: check parity #2\n'
			),
			[],
			'several lines, one for each issue'
		);
		assert.deepEqual(foundByProblems('fix: mend\n\nAssisted-by: Claude Code\n'), [
			'It is a fix and has no Found-by line, which says how the bug was found.',
		]);
		for (const line of [
			'Found-by: luck logic',
			'Found-by: review bug',
			'Found-by: review',
			'Found-by: review logic 12',
			'Found-by: review logic #12 more',
			'Found-by: review logic #',
		])
			assert.deepEqual(
				foundByProblems(`fix: mend\n\nFound-by: use logic\n${line}\n`),
				[`"${line}" is not a line the inventory can read: replace or remove it.`],
				line
			);
		// "Found-by :" is no line at all to the inventory, so the fix has none
		assert.equal(foundByProblems('fix: mend\n\nFound-by : review logic\n').length, 1);
	});

	it('asks nothing of a commit that is not a fix, nor of a fix listed under its subject', () => {
		assert.deepEqual(foundByProblems('feat: add\n'), []);
		assert.deepEqual(foundByProblems('feat: add\n\nFound-by: luck\n'), []);
		assert.deepEqual(foundByProblems('Revert "fix: mend"\n'), []);
		assert.deepEqual(foundByProblems('feat: add\n\n- fix: answer the review\n'), []);
	});

	it('names both lists in what to write', () => {
		const help = FOUND_BY_HELP.join('\n');
		assert.ok(help.includes(CHANNELS.join(', ')));
		assert.ok(help.includes(CLASSES.join(', ')));
	});
});
