/** scripts/check-store-capabilities.mjs: a register entry stops being accepted once its issue closes (#4547). */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { check, DEFAULT_REGISTER, registerIssues, run } from './check-store-capabilities.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const register = (answers) => ({
	backends: ['a', 'b'],
	capabilities: [{ id: 'x', methods: [], answers }],
});
const states = (map) => (issue) => {
	if (!(issue in map)) throw new Error(`no such issue ${issue}`);
	return map[issue];
};

test('the checked-in register parses and its reader finds issue entries in its real shape', () => {
	const real = JSON.parse(readFileSync(join(root, DEFAULT_REGISTER), 'utf8'));
	assert.ok(real.capabilities.length > 0);
	// Every open ("supports": false without a permanent decision) entry is reported, and an issue
	// placed in the checked-in register's shape is never missed vacuously (#4544 closed the last
	// open entry).
	const expected = real.capabilities.flatMap((c) =>
		Object.entries(c.answers ?? {})
			.filter(([, a]) => a.issue !== undefined)
			.map(([backend, a]) => ({ capability: c.id, backend, issue: a.issue }))
	);
	assert.deepEqual(registerIssues(real), expected);
	const withIssue = structuredClone(real);
	withIssue.capabilities[0].answers.postgres = { supports: false, issue: 99999 };
	assert.equal(registerIssues(withIssue).length, expected.length + 1);
	assert.ok(registerIssues(withIssue).some((e) => e.issue === 99999));
});

test('an open issue is accepted, and each issue is asked once', () => {
	const asked = [];
	const result = check(
		register({ a: { supports: false, issue: 7 }, b: { supports: false, issue: 7 } }),
		(issue) => {
			asked.push(issue);
			return 'OPEN';
		}
	);
	assert.deepEqual(result, { problems: [], issues: 1 });
	assert.deepEqual(asked, [7]);
});

test('a closed issue is refused', () => {
	const { problems } = check(
		register({ a: { supports: true }, b: { supports: false, issue: 8 } }),
		states({ 8: 'CLOSED' })
	);
	assert.equal(problems.length, 1);
	assert.match(problems[0], /x \(b\): #8 is closed/);
});

test('an unreadable state and a malformed number are refused, never taken as open', () => {
	const { problems } = check(
		register({ a: { supports: false, issue: 9 }, b: { supports: false, issue: '9' } }),
		states({})
	);
	assert.equal(problems.length, 2);
	assert.match(problems[0], /state of #9 could not be read/);
	assert.match(problems[1], /"9" is not an issue number/);
});

test('a register with no issue entries passes and says so', () => {
	const dir = mkdtempSync(join(tmpdir(), 'store-capabilities-'));
	dirs.push(dir);
	const path = join(dir, 'capabilities.json');
	writeFileSync(path, JSON.stringify(register({ a: { supports: true }, b: { supports: true } })));
	const lines = [];
	assert.equal(run(['--register', path], { issueState: states({}), log: (l) => lines.push(l) }), 0);
	assert.match(lines[0], /0 issue\(s\)/);
	writeFileSync(path, '{');
	assert.equal(run(['--register', path], { issueState: states({}), error: () => {} }), 1);
});
