import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
// Names added after a test that uses them, read from the namespace so the file still loads where
// they are missing (findings.mjs prove runs these tests on the tree the review read).
import * as issueLabels from './issue-labels.mjs';
import {
	authorIdentity,
	dispatchOrder,
	issueViolations,
	isTrustedAuthor,
	isUntriaged,
	labelDifferences,
	loadDefinitions,
	loadTrustedAuthors,
	parseDefinitions,
	parseTrustedAuthors,
	RULE_LABELS,
	run,
} from './issue-labels.mjs';

const DEFINITIONS = loadDefinitions();

/** A list of its own, so the rules' tests do not depend on who the checked-in list names. */
const TRUST = parseTrustedAuthors(
	JSON.stringify({
		schemaVersion: 1,
		issues: [
			{ kind: 'user', login: 'owner-person', id: 1 },
			{ kind: 'app', login: 'factory-bot', id: 2 },
		],
	})
);
const OWNER = { kind: 'user', login: 'owner-person', id: 1 };
const GH_OWNER = { login: 'owner-person', is_bot: false };
/** What GraphQL gives for each fixture author: its actor type and numeric id (#4168). */
const ACTORS = {
	'owner-person': { __typename: 'User', login: 'owner-person', databaseId: 1 },
	'factory-bot': { __typename: 'Bot', login: 'factory-bot', databaseId: 2 },
	mallory: { __typename: 'User', login: 'mallory', databaseId: 66 },
};
/** What `gh api users/<login>` gives. */
const USERS = {
	'owner-person': { login: 'owner-person', id: 1, type: 'User' },
	'factory-bot[bot]': { login: 'factory-bot[bot]', id: 2, type: 'Bot' },
	mallory: { login: 'mallory', id: 66, type: 'User' },
};

/** GraphQL's answer to the aliased author read: each `i<n>` issue's actor. */
function graphqlAuthors(issues, args) {
	const query = args.find((arg) => arg.startsWith('query=')) ?? '';
	const repository = {};
	for (const [, n] of query.matchAll(/i(\d+): issue\(number: \d+\)/g)) {
		const found = issues.find((i) => `${i.number}` === n);
		const login = found?.author?.login?.replace(/^app\//, '');
		const actor = found && 'actor' in found ? found.actor : (ACTORS[login] ?? null);
		repository[`i${n}`] = found ? { author: actor } : null;
	}
	return JSON.stringify({ data: { repository } });
}

const violations = (labels, assigned = false, author = OWNER) =>
	issueViolations({ labels, assigned, author }, DEFINITIONS, TRUST);

/** A fake `gh` that answers reads from fixtures and records every call. */
function fakeGh({ issues = [], prs = [], labels = [], fail = false } = {}) {
	const calls = [];
	const gh = (args) => {
		calls.push(args);
		if (fail) throw new Error('HTTP 502');
		const key = `${args[0]} ${args[1]}`;
		if (key === 'issue list') return JSON.stringify(issues);
		if (key === 'issue view') return JSON.stringify(issues.find((i) => `${i.number}` === args[2]));
		if (key === 'pr list') return JSON.stringify(prs);
		if (key === 'label list') return JSON.stringify(labels);
		if (key === 'label create') return '';
		if (key === 'api graphql') return graphqlAuthors(issues, args);
		if (args[0] === 'api' && args[1].startsWith('users/')) {
			const user = USERS[args[1].slice(6)];
			if (!user) throw new Error('HTTP 404');
			return JSON.stringify(user);
		}
		throw new Error(`unexpected gh call: ${args.join(' ')}`);
	};
	return { gh, calls };
}

/** An acceptance added after the last edit: it stands. */
const STANDS = { at: '2030-01-02T00:00:00Z', editedAt: '2030-01-01T00:00:00Z' };

/**
 * A fake of the gateway's `issue-get`: each number's `accepted` (null when the label is off),
 * with its labels from `labels` or the planned set plus `intake:accepted`. Records each read.
 */
function gatewayReads(accepted, labels = {}) {
	const read = [];
	const get = async (number) => {
		read.push(number);
		if (!(number in accepted)) throw new Error(`unexpected issue-get ${number}`);
		const names = labels[number] ?? ['status:planned', 'execution:bounded', 'intake:accepted'];
		return { number, labels: names, ...(accepted[number] ? { accepted: accepted[number] } : {}) };
	};
	get.read = read;
	return get;
}

/** The gateway's one-issue read is unconfigured unless a test supplies it. */
const NO_GATEWAY = async () => {
	throw new Error('MISSING_CONFIG: no gateway in this test');
};

async function exec(argv, gh, trust = TRUST, gatewayIssue = NO_GATEWAY) {
	const out = [];
	const err = [];
	const code = await run(argv, {
		gh,
		gatewayIssue,
		trust,
		log: (line) => out.push(line),
		error: (line) => err.push(line),
	});
	return { code, out: out.join('\n'), err: err.join('\n') };
}

const issue = (
	number,
	names,
	assignees = [],
	createdAt = `2030-01-01T${10 + (number % 10)}:00:00Z`,
	author = GH_OWNER
) => ({
	number,
	title: `Issue ${number}`,
	state: 'OPEN',
	labels: names.map((name) => ({ name })),
	assignees: assignees.map((login) => ({ login })),
	createdAt,
	author,
	url: `https://github.com/lushly-dev/afd/issues/${number}`,
});

const isRead = ([group, action]) =>
	(group === 'api' && (action === 'graphql' || action.startsWith('users/'))) ||
	(group === 'issue' && (action === 'list' || action === 'view')) ||
	(group === 'pr' && action === 'list') ||
	(group === 'label' && action === 'list');

describe('.github/labels.json', () => {
	it('defines every label a rule names, none of them legacy', () => {
		const byName = new Map(DEFINITIONS.map((entry) => [entry.name, entry]));
		for (const name of RULE_LABELS) {
			assert.ok(byName.get(name), name);
			assert.equal(byName.get(name).legacy, undefined, name);
		}
		const executions = DEFINITIONS.filter((e) => e.name.startsWith('execution:') && !e.legacy);
		assert.equal(executions.length, 5);
	});

	it('rejects duplicate names and malformed entries', () => {
		const one = { name: 'a', color: 'ffffff', description: 'x' };
		assert.throws(() => parseDefinitions(JSON.stringify([one, one])), /defined twice/);
		assert.throws(() => parseDefinitions(JSON.stringify([{ ...one, color: 'red' }])), /color/);
		assert.throws(
			() => parseDefinitions(JSON.stringify([{ name: 'a', color: 'ffffff' }])),
			/description/
		);
		assert.throws(() => parseDefinitions(JSON.stringify(one)), /list/);
	});
});

describe('issueViolations', () => {
	it('accepts a planned issue with one profile and gate labels', () => {
		assert.deepEqual(
			violations([
				'status:planned',
				'execution:bounded',
				'needs:approach',
				'risk:high',
				'type:bug',
			]),
			[]
		);
		assert.deepEqual(violations(['status:deferred', 'needs:decision'], true), []);
		assert.deepEqual(violations(['status:in-progress', 'execution:deep']), []);
	});

	it('accepts an owner-parked issue or epic as the owner leaves it, profile and question included', () => {
		assert.deepEqual(violations(['status:parked', 'type:feature']), []);
		assert.deepEqual(violations(['status:parked', 'execution:bounded']), []);
		assert.deepEqual(violations(['status:parked', 'needs:decision'], true), []);
	});

	const cases = [
		[['status:planned', 'status:deferred', 'execution:bounded'], /2 status labels/],
		[['status:parked', 'status:deferred'], /2 status labels \(status:deferred, status:parked\)/],
		[['status:planned', 'status:parked', 'execution:bounded'], /2 status labels/],
		[['status:parked', 'status:triage'], /2 status labels/],
		[['status:in-progress', 'status:parked'], /2 status labels/],
		[['status:in-progress', 'status:triage'], /status:triage left beside/],
		[['status:triage', 'priority:medium'], /legacy label priority:medium/],
		[['status:triage', 'status:needs-info'], /legacy label status:needs-info/],
		[['status:triage', 'made-up'], /made-up is not defined/],
		[['status:triage', 'priority:0', 'priority:1'], /both priority:0 and priority:1/],
		[['status:triage', 'priority:0'], /priority:0 unassigned/],
		[['status:triage', 'risk:high', 'risk:medium'], /both risk:high and risk:medium/],
		[['status:planned'], /status:planned without an execution profile/],
		[
			['status:planned', 'execution:bounded', 'execution:deep'],
			/several execution profiles \(execution:bounded, execution:deep\): keep one execution profile/,
		],
		[['status:deferred', 'blocked', 'execution:deep'], /status:deferred keeps execution:deep/],
		[['status:planned', 'execution:expert-escalation'], /expert-escalation unassigned/],
		[['status:deferred', 'needs:decision'], /needs:decision unassigned/],
		[['status:deferred', 'needs:operator'], /needs:operator unassigned/],
		[['status:planned', 'execution:bounded', 'blocked'], /status:planned with blocked/],
	];
	for (const [labels, message] of cases) {
		it(`flags ${JSON.stringify(labels)}`, () => {
			assert.match(violations(labels).join('\n'), message);
		});
	}

	it('lets an assignee satisfy the rules that need the owner', () => {
		assert.deepEqual(violations(['status:triage', 'priority:0'], true), []);
		assert.deepEqual(violations(['status:planned', 'execution:expert-escalation'], true), []);
		assert.deepEqual(violations(['status:planned', 'execution:bounded', 'needs:operator'], true), [
			'status:planned with needs:operator',
		]);
	});
});

describe('isUntriaged', () => {
	it('counts no status or only status:triage, never a claimed issue', () => {
		assert.equal(isUntriaged([]), true);
		assert.equal(isUntriaged(['status:triage', 'type:bug']), true);
		assert.equal(isUntriaged(['status:accepted']), true);
		assert.equal(isUntriaged(['status:in-progress', 'status:triage']), false);
		assert.equal(isUntriaged(['status:planned']), false);
		assert.equal(isUntriaged(['status:parked']), false);
	});
});

describe('breaking issues', () => {
	const planned = ['status:planned', 'execution:bounded', 'breaking'];
	const issue = (number, parent) => ({
		number,
		labels: planned,
		assigned: false,
		createdAt: '2030-01-01T00:00:00Z',
		author: OWNER,
		parent,
	});
	const windows = (entry) => ({
		schemaVersion: 1,
		minimumGapDays: 56,
		units: { 'afd-npm': { lastMajor: { version: '3.0.0', date: '2026-11-29' }, ...entry } },
	});
	const reasons = (issues, file) =>
		dispatchOrder(issues, DEFINITIONS, new Set(), TRUST, file).held.map((h) => [
			h.number,
			h.reasons,
		]);

	it('accepts the label set: breaking is a planned issue like any other', () => {
		assert.deepEqual(
			issueViolations({ labels: planned, assigned: false, author: OWNER }, DEFINITIONS, TRUST),
			[]
		);
	});

	it("holds a breaking issue under its unit's epic while the window is closed, naming the day", () => {
		assert.deepEqual(reasons([issue(1, 4321)], windows({ epic: 4321 })), [
			[1, ["breaking: afd-npm's major window is closed; it may open from 2027-01-24"]],
		]);
	});

	it('lists it once the window that names the epic is open', () => {
		const open = windows({ epic: 4321, open: { major: 4, epic: 4321 } });
		const { dispatchable, held } = dispatchOrder(
			[issue(1, 4321)],
			DEFINITIONS,
			new Set(),
			TRUST,
			open
		);
		assert.deepEqual(
			dispatchable.map((i) => i.number),
			[1]
		);
		assert.deepEqual(held, []);
		// Another unit's issue, or one with no epic for it, still waits.
		assert.deepEqual(reasons([issue(2, 99)], open), [
			[
				2,
				[
					"breaking: file it under its unit's next-major epic (units.<unit>.epic in scripts/release/major-windows.json)",
				],
			],
		]);
	});

	it('holds a breaking issue with no parent, or with no window file to read, failing closed', () => {
		assert.match(reasons([issue(3, null)], windows({ epic: 4321 }))[0][1][0], /file it under/);
		assert.deepEqual(reasons([issue(4, 4321)], null), [
			[
				4,
				[
					'breaking: scripts/release/major-windows.json cannot be read, so every breaking issue waits',
				],
			],
		]);
		// A unit with no last major gives no day: opening it is the owner's call.
		const fresh = { schemaVersion: 1, minimumGapDays: 56, units: { specimen: { epic: 5 } } };
		assert.deepEqual(reasons([issue(5, 5)], fresh), [
			[5, ["breaking: specimen's major window is closed; opening it is the owner's decision"]],
		]);
	});

	it("holds an outside account's breaking issue for both its author and its closed window", () => {
		const outside = { ...issue(6, 4321), author: { kind: 'user', login: 'mallory', id: 66 } };
		assert.deepEqual(reasons([outside], windows({ epic: 4321 })), [
			[
				6,
				[
					'breaks a rule: status:planned from outside account user mallory without intake:accepted, which only the owner adds',
					"breaking: afd-npm's major window is closed; it may open from 2027-01-24",
				],
			],
		]);
	});

	it('reads a file the release check would refuse without throwing, and never as open', () => {
		const closed = /major window is closed|file it under|must name one/;
		for (const file of [
			{ units: [{ epic: 1, open: { epic: 1, major: 2 } }] },
			{ units: { a: { epic: 1, open: { epic: true, major: 2 } } } },
			{ units: { a: { epic: 1, open: { epic: 1, major: 0 } } } },
			{ minimumGapDays: 1e9, units: { a: { epic: 1, lastMajor: { date: '2026-11-29' } } } },
		])
			assert.match(reasons([issue(1, 1)], file)[0][1][0], closed);
		// A day that is not real, or not YYYY-MM-DD, gives no day to open from.
		for (const date of ['2026-02-30', '20261201'])
			assert.deepEqual(reasons([issue(1, 1)], { units: { a: { epic: 1, lastMajor: { date } } } }), [
				[1, ["breaking: a's major window is closed; opening it is the owner's decision"]],
			]);
		// Two units naming one epic: which unit is the issue's would depend on key order.
		assert.deepEqual(reasons([issue(1, 1)], { units: { a: { epic: 1 }, b: { epic: 1 } } }), [
			[
				1,
				[
					'breaking: #1 is the next-major epic of a and b; scripts/release/major-windows.json must name one',
				],
			],
		]);
	});

	it('leaves an issue without the label alone, whatever its parent', () => {
		const plain = { ...issue(6, 4321), labels: ['status:planned', 'execution:bounded'] };
		assert.deepEqual(reasons([plain], null), []);
	});

	it('reads the parent from gh and the windows file through dispatch', async () => {
		const logs = [];
		const gh = (args) =>
			args[0] === 'api'
				? graphqlAuthors(
						[7, 8].map((number) => ({ number, author: GH_OWNER })),
						args
					)
				: args[0] === 'issue'
					? JSON.stringify([
							{
								number: 7,
								title: 'Remove the old export',
								state: 'OPEN',
								labels: planned.map((name) => ({ name })),
								assignees: [],
								createdAt: '2030-01-01T00:00:00Z',
								author: GH_OWNER,
								url: 'https://github.com/lushly-dev/afd/issues/7',
								parent: { number: 4321, url: 'https://github.com/lushly-dev/afd/issues/4321' },
							},
							{
								number: 8,
								title: 'Under another repository epic of the same number',
								state: 'OPEN',
								labels: planned.map((name) => ({ name })),
								assignees: [],
								createdAt: '2030-01-01T00:00:00Z',
								author: GH_OWNER,
								url: 'https://github.com/lushly-dev/afd/issues/8',
								parent: { number: 4321, url: 'https://github.com/lushly-dev/lushly/issues/4321' },
							},
						])
					: '[]';
		const code = await run(['dispatch'], {
			gh,
			trust: TRUST,
			log: (line) => logs.push(line),
			windows: windows({ epic: 4321 }),
		});
		assert.equal(code, 0);
		assert.match(logs.join('\n'), /held #7: breaking: afd-npm's major window is closed/);
		// Another repository's epic is no parent here, so #8 waits to be filed under this one's.
		assert.match(logs.join('\n'), /held #8: breaking: file it under its unit's next-major epic/);
		// With the window open, #7 is listed and #8 still waits.
		logs.length = 0;
		await run(['dispatch'], {
			gh,
			trust: TRUST,
			log: (line) => logs.push(line),
			windows: windows({ epic: 4321, open: { major: 4, epic: 4321 } }),
		});
		assert.match(logs.join('\n'), /^#7 bounded/m);
		assert.match(logs.join('\n'), /held #8: breaking: file it under/);
	});
});

describe('dispatchOrder', () => {
	const flat = (number, labels, { assigned = false, createdAt = '2030-01-01T09:00:00Z' } = {}) => ({
		number,
		labels,
		assigned,
		createdAt,
		author: OWNER,
	});

	it('orders priority:0, then priority:1, then the rest, oldest first', () => {
		const planned = ['status:planned', 'execution:bounded'];
		const { dispatchable } = dispatchOrder(
			[
				flat(1, planned, { createdAt: '2030-01-03T00:00:00Z' }),
				flat(2, planned, { createdAt: '2030-01-01T00:00:00Z' }),
				flat(3, [...planned, 'priority:1'], { createdAt: '2030-01-05T00:00:00Z' }),
				flat(4, [...planned, 'priority:1'], { createdAt: '2030-01-04T00:00:00Z' }),
				flat(5, planned, { createdAt: '2030-01-01T00:00:00Z' }),
			],
			DEFINITIONS,
			new Set(),
			TRUST
		);
		assert.deepEqual(
			dispatchable.map((i) => i.number),
			[4, 3, 2, 5, 1]
		);
	});

	it("holds back the owner's lane, claims, open PRs and rule breakers, with reasons", () => {
		const { dispatchable, held } = dispatchOrder(
			[
				flat(10, ['status:planned', 'execution:bounded']),
				flat(11, ['status:planned', 'execution:expert-escalation'], { assigned: true }),
				flat(12, ['status:planned', 'execution:deep'], { assigned: true }),
				flat(13, ['status:planned', 'execution:bounded']),
				flat(14, ['status:planned']),
				flat(15, ['status:deferred', 'needs:decision'], { assigned: true }),
				flat(16, ['status:triage']),
				flat(17, ['status:parked', 'execution:bounded']),
				flat(18, ['status:planned', 'status:parked', 'execution:bounded']),
			],
			DEFINITIONS,
			new Set([13]),
			TRUST
		);
		assert.deepEqual(
			dispatchable.map((i) => i.number),
			[10]
		);
		assert.deepEqual(
			held.map((h) => [h.number, h.reasons.join('; ')]),
			[
				[11, "execution:expert-escalation: the owner's lane"],
				[12, "assigned: the owner's lane"],
				[13, 'an open PR would close it'],
				[14, 'breaks a rule: status:planned without an execution profile'],
				[18, 'breaks a rule: 2 status labels (status:planned, status:parked): keep exactly one'],
			]
		);
	});
});

describe('check', () => {
	it('reports violations and untriaged issues from one read, exit 1', async () => {
		const { gh, calls } = fakeGh({
			issues: [
				issue(1, ['status:planned', 'execution:bounded']),
				issue(2, ['status:deferred', 'needs:operator']),
				issue(3, ['type:bug']),
			],
		});
		const { code, out } = await exec(['check'], gh);
		assert.equal(code, 1);
		assert.ok(out.includes('#2 Issue 2\n  - needs:operator unassigned'));
		assert.ok(out.includes('Untriaged: #3'));
		assert.ok(out.includes('Checked 3 issue(s): 1 with violations, 1 untriaged.'));
		assert.ok(calls.every(isRead));
	});

	it('exits 0 for a clean backlog and emits JSON on request', async () => {
		const { gh } = fakeGh({ issues: [issue(4, ['status:planned', 'execution:deep'])] });
		const { code, out } = await exec(['check', '--json'], gh);
		assert.equal(code, 0);
		assert.deepEqual(JSON.parse(out), { checked: 1, untriaged: [], accepted: [], violations: [] });
	});

	it('reads only the numbered issues when given numbers', async () => {
		const { gh, calls } = fakeGh({ issues: [issue(5, ['status:planned']), issue(6, [])] });
		const { code, out } = await exec(['check', '#5'], gh);
		assert.equal(code, 1);
		assert.ok(out.includes('status:planned without an execution profile'));
		assert.deepEqual(calls[0], [
			'issue',
			'view',
			'5',
			'--json',
			'number,title,state,labels,assignees,createdAt,author,url,parent',
		]);
		// The author's id and type come from GraphQL, which gh --json author leaves out.
		assert.deepEqual(
			calls.slice(1).map((args) => args.slice(0, 2)),
			[['api', 'graphql']]
		);
		assert.match(calls[1][3], /i5: issue\(number: 5\)/);
		assert.deepEqual(calls[1].slice(4), ['-f', 'owner=lushly-dev', '-f', 'name=afd']);
	});

	it('checks a proposed label set without calling GitHub but to read the author', async () => {
		const { gh, calls } = fakeGh();
		const planned = ['check', '--labels', 'status:planned,execution:bounded'];
		assert.equal((await exec([...planned, '--author', 'owner-person'], gh)).code, 0);
		assert.deepEqual(calls.splice(0), [['api', 'users/owner-person']]);
		const failing = await exec(['check', '--labels', 'status:deferred,needs:decision'], gh);
		assert.equal(failing.code, 1);
		assert.equal(failing.out, '- needs:decision unassigned');
		assert.equal(
			(await exec(['check', '--labels', 'status:deferred,needs:decision', '--assigned'], gh)).code,
			0
		);
		assert.equal(
			(await exec(['check', '--labels', 'status:parked,execution:bounded'], gh)).code,
			0
		);
		const parkedAndPlanned = await exec(
			['check', '--labels', 'status:parked,status:planned,execution:bounded'],
			gh
		);
		assert.equal(parkedAndPlanned.code, 1);
		assert.equal(
			parkedAndPlanned.out,
			'- 2 status labels (status:planned, status:parked): keep exactly one'
		);
		const statusless = await exec(['check', '--labels', 'type:bug'], gh);
		assert.equal(statusless.code, 1);
		assert.equal(statusless.out, '- no status label other than status:triage');
		assert.deepEqual(calls, []);
	});

	it('treats a failed or truncated read as an error, not a clean result', async () => {
		const failed = await exec(['check'], fakeGh({ fail: true }).gh);
		assert.equal(failed.code, 2);
		assert.equal(failed.out, '');
		assert.match(failed.err, /HTTP 502/);
		const many = Array.from({ length: 2000 }, (_, i) => issue(i + 1, []));
		assert.equal((await exec(['check'], fakeGh({ issues: many }).gh)).code, 2);
	});

	it('rejects bad arguments with exit 2', async () => {
		const { gh } = fakeGh();
		assert.equal((await exec(['check', 'seven'], gh)).code, 2);
		assert.equal((await exec(['triage'], gh)).code, 2);
		assert.equal((await exec(['check', '--bogus'], gh)).code, 2);
		assert.equal((await exec(['dispatch', '7'], gh)).code, 2);
	});
});

describe('dispatch', () => {
	it('reads issues and open PRs, and lists dispatchable and held issues without writing', async () => {
		const { gh, calls } = fakeGh({
			issues: [
				issue(20, ['status:planned', 'execution:bounded', 'priority:1']),
				issue(21, ['status:planned', 'execution:integrative']),
				issue(22, ['status:planned', 'execution:bounded']),
			],
			prs: [{ number: 900, closingIssuesReferences: [{ number: 22 }] }],
		});
		const { code, out } = await exec(['dispatch', '--json'], gh);
		assert.equal(code, 0);
		const result = JSON.parse(out);
		assert.deepEqual(
			result.dispatchable.map((i) => i.number),
			[20, 21]
		);
		assert.deepEqual(result.held, [{ number: 22, reasons: ['an open PR would close it'] }]);
		assert.ok(calls.every(isRead));
	});

	it('never offers an owner-parked issue, and holds one left beside status:planned', async () => {
		const { gh } = fakeGh({
			issues: [
				issue(24, ['status:parked', 'execution:bounded', 'priority:0'], ['owner-person']),
				issue(25, ['status:planned', 'status:parked', 'execution:bounded']),
				issue(26, ['status:planned', 'execution:bounded']),
			],
		});
		const json = await exec(['dispatch', '--json'], gh);
		assert.equal(json.code, 0);
		const result = JSON.parse(json.out);
		assert.deepEqual(
			result.dispatchable.map((i) => i.number),
			[26]
		);
		assert.deepEqual(result.held, [
			{
				number: 25,
				reasons: [
					'breaks a rule: 2 status labels (status:planned, status:parked): keep exactly one',
				],
			},
		]);
		const text = await exec(['dispatch'], gh);
		assert.equal(text.code, 0);
		assert.doesNotMatch(text.out, /^#24\b/m);
		assert.doesNotMatch(text.out, /^#25\b/m);
		assert.match(text.out, /^#26\b/m);
	});

	it('treats a failed PR read as an error', async () => {
		const { gh: base } = fakeGh({ issues: [issue(23, ['status:planned', 'execution:bounded'])] });
		const gh = (args) => {
			if (args[0] === 'pr') throw new Error('HTTP 502');
			return base(args);
		};
		const { code, out } = await exec(['dispatch'], gh);
		assert.equal(code, 2);
		assert.equal(out, '');
	});
});

describe('labels', () => {
	const live = DEFINITIONS.filter((entry) => entry.name !== 'needs:repro').map(
		({ name, color, description }) => ({ name, color: color.toLowerCase(), description })
	);

	it('matches the file against an identical repository', async () => {
		const all = DEFINITIONS.map(({ name, color, description }) => ({ name, color, description }));
		assert.equal((await exec(['labels'], fakeGh({ labels: all }).gh)).code, 0);
	});

	it('reports missing, extra and changed labels without writing', async () => {
		const changed = live.map((label) =>
			label.name === 'blocked' ? { ...label, description: 'Stuck' } : label
		);
		const { gh, calls } = fakeGh({ labels: [...changed, { name: 'stray', color: '000000' }] });
		const { code, out } = await exec(['labels'], gh);
		assert.equal(code, 1);
		assert.ok(out.includes('missing from GitHub: needs:repro'));
		assert.ok(out.includes('not in .github/labels.json: stray'));
		assert.ok(out.includes('blocked: description differs from GitHub ("Stuck")'));
		assert.ok(calls.every(isRead));
	});

	it('creates only the missing labels when asked', async () => {
		const { gh, calls } = fakeGh({ labels: live });
		assert.equal((await exec(['labels', '--create-missing'], gh)).code, 0);
		const writes = calls.filter((call) => !isRead(call));
		const repro = DEFINITIONS.find((entry) => entry.name === 'needs:repro');
		assert.deepEqual(writes, [
			[
				'label',
				'create',
				'needs:repro',
				'--color',
				repro.color,
				'--description',
				repro.description,
			],
		]);
	});

	it('never recreates a legacy label', async () => {
		const current = live.filter((label) => label.name !== 'priority:medium');
		const { gh, calls } = fakeGh({ labels: current });
		const { code, out } = await exec(['labels', '--create-missing'], gh);
		assert.equal(code, 1);
		assert.ok(out.includes('legacy priority:medium is gone from GitHub: remove it'));
		assert.deepEqual(
			calls.filter((call) => !isRead(call)).map((call) => call[2]),
			['needs:repro']
		);
	});

	it('compares colors without regard to case', () => {
		const [entry] = DEFINITIONS;
		const upper = { ...entry, color: entry.color.toUpperCase() };
		assert.deepEqual(labelDifferences([entry], [upper]).changed, []);
	});
});

describe('the author rule (#4149)', () => {
	const MALLORY = { login: 'mallory', is_bot: false };
	const MALLORY_ID = { kind: 'user', login: 'mallory', id: 66 };
	const planned = ['status:planned', 'execution:bounded'];

	it('check fails an outside account planned issue and names the account', async () => {
		const { gh } = fakeGh({ issues: [issue(30, planned, [], undefined, MALLORY)] });
		const { code, out } = await exec(['check', '30'], gh);
		assert.equal(code, 1);
		assert.ok(
			out.includes(
				'  - status:planned from outside account user mallory without intake:accepted, which only the owner adds'
			),
			out
		);
	});

	it('check fails an outside account in-progress issue too', () => {
		assert.deepEqual(violations(['status:in-progress', 'execution:deep'], false, MALLORY_ID), [
			'status:in-progress from outside account user mallory without intake:accepted, which only the owner adds',
		]);
		assert.deepEqual(violations(['status:triage'], false, MALLORY_ID), []);
		assert.deepEqual(violations(['status:deferred', 'needs:decision'], true, MALLORY_ID), []);
	});

	it('dispatch leaves out an outside account planned issue until intake:accepted', async () => {
		const held = fakeGh({ issues: [issue(31, planned, [], undefined, MALLORY)] });
		const before = JSON.parse((await exec(['dispatch', '--json'], held.gh)).out);
		assert.deepEqual(before.dispatchable, []);
		assert.match(before.held[0].reasons.join('; '), /from outside account user mallory/);
		const accepted = fakeGh({
			issues: [issue(31, [...planned, 'intake:accepted'], [], undefined, MALLORY)],
		});
		const after = JSON.parse(
			(await exec(['dispatch', '--json'], accepted.gh, TRUST, gatewayReads({ 31: STANDS }))).out
		);
		assert.deepEqual(
			after.dispatchable.map((i) => i.number),
			[31]
		);
		assert.deepEqual(after.held, []);
	});

	it('check and dispatch date the acceptance through the gateway, as cell-register does (#4343)', async () => {
		const accepted = [...planned, 'intake:accepted'];
		const { gh } = fakeGh({ issues: [issue(36, accepted, [], undefined, MALLORY)] });
		const edited = { at: '2030-01-02T00:00:00Z', editedAt: '2030-01-03T00:00:00Z' };
		const reads = gatewayReads({ 36: edited });
		const checked = await exec(['check', '36'], gh, TRUST, reads);
		assert.equal(checked.code, 1);
		assert.match(checked.out, /edited after intake:accepted/);
		const dispatched = JSON.parse((await exec(['dispatch', '--json'], gh, TRUST, reads)).out);
		assert.deepEqual(dispatched.dispatchable, []);
		assert.match(dispatched.held[0].reasons.join('; '), /edited after intake:accepted/);
		assert.deepEqual(reads.read, [36, 36]);
	});

	it('a gateway that cannot be read holds the accepted outside issue and says why', async () => {
		const { gh } = fakeGh({
			issues: [issue(37, [...planned, 'intake:accepted'], [], undefined, MALLORY)],
		});
		const { code, out, err } = await exec(['dispatch', '--json'], gh);
		assert.equal(code, 0);
		assert.deepEqual(JSON.parse(out).dispatchable, []);
		assert.match(err, /#37's intake:accepted could not be dated .*MISSING_CONFIG.*it is held/);
	});

	it('JSON names an issue whose dated read failed, as issue-check does (#4343)', async () => {
		const { gh } = fakeGh({
			issues: [issue(37, [...planned, 'intake:accepted'], [], undefined, MALLORY)],
		});
		const { out } = await exec(['dispatch', '--json'], gh);
		const [read] = JSON.parse(out).undatedReads;
		assert.equal(read.number, 37);
		assert.match(read.reason, /^the gateway's dated read failed: .*MISSING_CONFIG/);
		const checked = JSON.parse((await exec(['check', '37', '--json'], gh)).out);
		assert.deepEqual(
			checked.undatedReads.map((r) => r.number),
			[37]
		);
	});

	it('takes the repository only from a github.com issue URL', () => {
		const { issueRepository } = issueLabels;
		assert.equal(issueRepository('https://github.com/lushly-dev/afd/issues/7'), 'lushly-dev/afd');
		for (const url of [
			'https://example.com/lushly-dev/afd/issues/7',
			'https://github.com/lushly-dev/afd/pull/7',
			'https://github.com.evil/lushly-dev/afd/issues/7',
			'',
			undefined,
		]) {
			assert.equal(issueRepository(url), null, String(url));
		}
	});

	it('asks the gateway for the given repository and number, and fails without a repository', async () => {
		const sent = [];
		const call = async (command, args) => {
			sent.push([command, args]);
			return { success: true, data: { number: args.number, labels: [] } };
		};
		const { defaultGatewayIssue } = issueLabels;
		assert.deepEqual(await defaultGatewayIssue(7, 'cli/cli', call), { number: 7, labels: [] });
		assert.deepEqual(sent, [['issue-get', { repo: 'cli/cli', number: 7 }]]);
		await assert.rejects(defaultGatewayIssue(7, null, call), /names no github.com repository/);
		const refused = async () => ({ success: false, error: { code: 'NOT_FOUND', message: 'no' } });
		await assert.rejects(defaultGatewayIssue(7, 'cli/cli', refused), /NOT_FOUND: no/);
	});

	it('check refuses a numbered read that returns another issue', async () => {
		const { gh } = fakeGh({ issues: [issue(310, planned)] });
		const wrong = (args) =>
			args[1] === 'view' ? gh([...args.slice(0, 2), '310', ...args.slice(3)]) : gh(args);
		const { code, err } = await exec(['check', '309'], wrong);
		assert.equal(code, 2);
		assert.match(err, /gh read #310 for #309/);
		// A number that only reads the same as text names no issue.
		const listed = (args) =>
			args[1] === 'view' ? JSON.stringify({ ...issue(309, planned), number: [309] }) : gh(args);
		assert.equal((await exec(['check', '309'], listed)).code, 2);
	});

	it("reads the gateway for the repository the listed issue's own URL names", async () => {
		const row = {
			...issue(44, [...planned, 'intake:accepted'], [], undefined, MALLORY),
			url: 'https://github.com/cli/cli/issues/44',
		};
		const asked = [];
		const read = async (number, repo) => {
			asked.push([number, repo]);
			return { number, labels: [...planned, 'intake:accepted'], accepted: STANDS };
		};
		await exec(['dispatch'], fakeGh({ issues: [row] }).gh, TRUST, read);
		assert.deepEqual(asked, [[44, 'cli/cli']]);
	});

	it("holds the issue when the gateway's read names another issue", async () => {
		const { gh } = fakeGh({
			issues: [issue(42, [...planned, 'intake:accepted'], [], undefined, MALLORY)],
		});
		const other = async () => ({ number: 43, labels: ['intake:accepted'], accepted: STANDS });
		const { out, err } = await exec(['dispatch', '--json'], gh, TRUST, other);
		assert.deepEqual(JSON.parse(out).dispatchable, []);
		assert.match(err, /issue-get for issue 42 answered for 43/);
	});

	it("words a read of another issue as the plugin's gateway port does (#4343)", async () => {
		const { gh } = fakeGh({
			issues: [issue(42, [...planned, 'intake:accepted'], [], undefined, MALLORY)],
		});
		const other = async () => ({ number: 43, labels: ['intake:accepted'], accepted: STANDS });
		const { out } = await exec(['dispatch', '--json'], gh, TRUST, other);
		assert.deepEqual(JSON.parse(out).undatedReads, [
			{
				number: 42,
				reason: "the gateway's dated read failed: issue-get for issue 42 answered for 43",
			},
		]);
	});

	it('a label taken off since the list is judged as the gateway reads it now', async () => {
		const { gh } = fakeGh({
			issues: [issue(38, [...planned, 'intake:accepted'], [], undefined, MALLORY)],
		});
		const reads = gatewayReads({ 38: null }, { 38: planned });
		const { out } = await exec(['check', '38'], gh, TRUST, reads);
		assert.match(out, /without intake:accepted, which only the owner adds/);
	});

	it('reads the gateway only for open outside issues carrying intake:accepted', async () => {
		const accepted = [...planned, 'intake:accepted'];
		const closed = { ...issue(41, accepted, [], undefined, MALLORY), state: 'CLOSED' };
		const { gh } = fakeGh({
			issues: [issue(39, accepted), issue(40, planned, [], undefined, MALLORY), closed],
		});
		const reads = gatewayReads({});
		await exec(['check', '39', '40', '41'], gh, TRUST, reads);
		await exec(['dispatch'], gh, TRUST, reads);
		assert.deepEqual(reads.read, []);
	});

	it('an author that cannot be read is outside', async () => {
		const unreadable = [
			null,
			undefined,
			{},
			{ login: null, is_bot: false },
			{ login: '', is_bot: false },
			{ login: 'owner-person', is_bot: true },
			{ login: 'owner-person', is_bot: 'false' },
			{ login: 'owner-person', type: 'Organization' },
			{ login: 'app/factory-bot', is_bot: false },
			{ login: 'app/', is_bot: true },
			{ login: 'owner person' },
			'-owner-person',
		];
		for (const raw of unreadable) {
			assert.equal(authorIdentity(raw), null, JSON.stringify(raw));
			assert.deepEqual(
				violations(planned, false, authorIdentity(raw)),
				[
					'status:planned from an author that cannot be read without intake:accepted, which only the owner adds',
				],
				JSON.stringify(raw)
			);
		}
		const { gh } = fakeGh({ issues: [issue(32, planned, [], undefined, null)] });
		assert.equal((await exec(['check', '32'], gh)).code, 1);
	});

	it('an App and a user of the same name are different identities', () => {
		assert.deepEqual(authorIdentity({ login: 'app/factory-bot', is_bot: true }), {
			kind: 'app',
			login: 'factory-bot',
			id: null,
		});
		assert.deepEqual(authorIdentity({ login: 'factory-bot[bot]', type: 'Bot', id: 2 }), {
			kind: 'app',
			login: 'factory-bot',
			id: 2,
		});
		assert.deepEqual(authorIdentity('factory-bot[bot]'), {
			kind: 'app',
			login: 'factory-bot',
			id: null,
		});
		const bot = { login: 'factory-bot[bot]', type: 'Bot', id: 2 };
		assert.equal(isTrustedAuthor(TRUST, authorIdentity(bot)), true);
		// The user account named like the App, and an App named like the owner, are outside.
		assert.equal(
			isTrustedAuthor(TRUST, authorIdentity({ login: 'factory-bot', is_bot: false })),
			false
		);
		assert.equal(
			isTrustedAuthor(TRUST, authorIdentity({ login: 'app/owner-person', is_bot: true })),
			false
		);
		assert.equal(isTrustedAuthor(TRUST, authorIdentity('owner-person[bot]')), false);
		// GitHub logins ignore case, so the list does too.
		const shouted = { login: 'Owner-Person', __typename: 'User', databaseId: 1 };
		assert.equal(isTrustedAuthor(TRUST, authorIdentity(shouted)), true);
	});

	it('trusts an author only by kind, login and account id together (#4168)', () => {
		const planned = ['status:planned', 'execution:bounded'];
		// A login with no id or type read (gh's own author, a bare login) is never trusted.
		for (const raw of ['owner-person', GH_OWNER, { login: 'owner-person', id: 1 }]) {
			assert.equal(isTrustedAuthor(TRUST, authorIdentity(raw)), false, JSON.stringify(raw));
			assert.deepEqual(violations(planned, false, authorIdentity(raw)), [
				'status:planned from account user owner-person, whose id or type cannot be read without intake:accepted, which only the owner adds',
			]);
		}
		// Someone who registered a listed login freed by a rename has another id.
		const squatter = authorIdentity({ login: 'owner-person', type: 'User', id: 99 });
		assert.deepEqual(violations(planned, false, squatter), [
			'status:planned from outside account user owner-person without intake:accepted, which only the owner adds',
		]);
		// The listed account under its new login is held, and named, until the list is updated.
		const renamed = authorIdentity({ login: 'new-name', __typename: 'User', databaseId: 1 });
		assert.deepEqual(violations(planned, false, renamed), [
			'status:planned from account user new-name (id 1), which the trusted-author list names user owner-person: a renamed account is trusted again once the list names its new login without intake:accepted, which only the owner adds',
		]);
		// The listed id under the other kind is not the listed account.
		const kind = authorIdentity({ login: 'owner-person[bot]', type: 'Bot', id: 1 });
		assert.equal(isTrustedAuthor(TRUST, kind), false);
	});

	it('a mannequin, or any actor but a user or a bot, with a listed login is outside', async () => {
		const planned = ['status:planned', 'execution:bounded'];
		const mannequin = { __typename: 'Mannequin', login: 'owner-person', databaseId: 1 };
		assert.equal(authorIdentity(mannequin), null);
		const { gh } = fakeGh({
			issues: [{ ...issue(37, planned), actor: mannequin }, issue(38, planned)],
		});
		const checked = JSON.parse((await exec(['check', '--json'], gh)).out);
		assert.deepEqual(
			checked.violations.map(({ number, problems }) => ({ number, problems })),
			[
				{
					number: 37,
					problems: [
						'status:planned from an author that cannot be read without intake:accepted, which only the owner adds',
					],
				},
			]
		);
		const dispatched = JSON.parse((await exec(['dispatch', '--json'], gh)).out);
		assert.deepEqual(
			dispatched.dispatchable.map((i) => i.number),
			[38]
		);
		assert.deepEqual(dispatched.held[0].number, 37);
		// An actor GraphQL did not give, or gave without an id, is outside too.
		const lost = fakeGh({
			issues: [
				{ ...issue(39, planned), actor: null },
				{ ...issue(40, planned), actor: { __typename: 'User', login: 'owner-person' } },
			],
		});
		const out = JSON.parse((await exec(['dispatch', '--json'], lost.gh)).out);
		assert.deepEqual(out.dispatchable, []);
		assert.deepEqual(
			out.held.map((row) => row.number),
			[39, 40]
		);
	});

	it('the checked-in list gives every entry an account id', () => {
		const trust = loadTrustedAuthors();
		assert.deepEqual([...trust.accounts.values()].map(({ login, id }) => [login, id]).sort(), [
			['Falkicon', 943328],
			['github-actions', 41898282],
			['lushly-factory-gateway', 357175431],
		]);
	});

	it('a missing, unreadable or misshapen list trusts no one', async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'afd-trusted-authors-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const owner = { kind: 'user', login: 'owner-person', id: 1 };
		const cases = {
			missing: null,
			'not JSON': '{',
			'a list': JSON.stringify([owner]),
			'no version': JSON.stringify({ issues: [owner] }),
			'another version': JSON.stringify({ schemaVersion: 2, issues: [owner] }),
			'an unknown key': JSON.stringify({ schemaVersion: 1, issues: [owner], extra: [] }),
			'a comment that is no string': JSON.stringify({
				schemaVersion: 1,
				issues: [owner],
				$comment: 1,
			}),
			'pullRequests not a list': JSON.stringify({
				schemaVersion: 1,
				issues: [owner],
				pullRequests: {},
			}),
			'a nested pullRequests entry': JSON.stringify({
				schemaVersion: 1,
				issues: [owner],
				pullRequests: [{ login: { a: 'b' } }],
			}),
			'an unknown entry key': JSON.stringify({
				schemaVersion: 1,
				issues: [{ ...owner, name: 'Owner' }],
			}),
			'no id': JSON.stringify({
				schemaVersion: 1,
				issues: [{ kind: 'user', login: 'owner-person' }],
			}),
			'a node id': JSON.stringify({ schemaVersion: 1, issues: [{ ...owner, id: 'MDQ6VXNlcjE=' }] }),
			'not UTF-8': Buffer.from('{"schemaVersion": 1, "issues": [], "$comment": "\xff"}', 'latin1'),
			'a byte order mark': `\ufeff${JSON.stringify({ schemaVersion: 1, issues: [owner] })}`,
			'an id listed twice': JSON.stringify({
				schemaVersion: 1,
				issues: [owner, { kind: 'app', login: 'factory-bot', id: 1 }],
			}),
			'a bare login': JSON.stringify({ schemaVersion: 1, issues: ['owner-person'] }),
			'no kind': JSON.stringify({ schemaVersion: 1, issues: [{ login: 'owner-person' }] }),
			'a bad kind': JSON.stringify({ schemaVersion: 1, issues: [{ ...owner, kind: 'bot' }] }),
			'a spelt App': JSON.stringify({
				schemaVersion: 1,
				issues: [{ kind: 'app', login: 'factory-bot[bot]', id: 2 }],
			}),
			'a duplicate': JSON.stringify({ schemaVersion: 1, issues: [owner, owner] }),
		};
		for (const [name, text] of Object.entries(cases)) {
			const path = join(dir, `${name}.json`);
			if (text !== null) writeFileSync(path, text);
			const trust = loadTrustedAuthors(path);
			assert.equal(trust.keys.size, 0, name);
			assert.match(trust.problem, /^cannot use the trusted-author list: /, name);
			assert.equal(isTrustedAuthor(trust, OWNER), false, name);
			const { gh } = fakeGh({ issues: [issue(33, planned)] });
			const { code, err } = await exec(['check', '33'], gh, trust);
			assert.equal(code, 1, name);
			assert.match(err, /every author reads as outside/, name);
		}
	});

	it('check --labels judges the author only when --author names one', async () => {
		const { gh, calls } = fakeGh();
		const labels = ['check', '--labels', 'status:planned,execution:bounded'];
		// A label set proposed before the issue exists (the defect sweep's filing) has no author.
		assert.equal((await exec(labels, gh)).code, 0);
		const outside = await exec([...labels, '--author', 'mallory'], gh);
		assert.equal(outside.code, 1);
		assert.match(outside.out, /from outside account user mallory/);
		const unread = await exec([...labels, '--author', 'not a login'], gh);
		assert.equal(unread.code, 1);
		assert.match(unread.out, /from an author that cannot be read/);
		assert.equal((await exec([...labels, '--author', 'app/factory-bot'], gh)).code, 0);
		// A login GitHub does not answer for has no id, so it is outside.
		const unknown = await exec([...labels, '--author', 'nobody-here'], gh);
		assert.match(unknown.out, /account user nobody-here, whose id or type cannot be read/);
		assert.equal(
			(
				await exec(
					[
						'check',
						'--labels',
						'status:planned,execution:bounded,intake:accepted',
						'--author',
						'mallory',
					],
					gh
				)
			).code,
			0
		);
		assert.ok(calls.every(([group, path]) => group === 'api' && path.startsWith('users/')));
	});

	it('issueViolations refuses to run without the trusted authors', () => {
		assert.throws(() => issueViolations({ labels: [], assigned: false }, DEFINITIONS), TypeError);
		const one = {
			number: 1,
			labels: ['status:planned'],
			assigned: false,
			createdAt: '',
			author: OWNER,
		};
		assert.throws(() => dispatchOrder([one], DEFINITIONS, new Set()), TypeError);
	});

	it('the checked-in list names the owner, the factory gateway App and github-actions', () => {
		const trust = loadTrustedAuthors();
		assert.equal(trust.problem, null);
		assert.deepEqual([...trust.keys].sort(), [
			'app:github-actions',
			'app:lushly-factory-gateway',
			'user:falkicon',
		]);
	});

	it('a key given twice, or a backslash, makes the list trust no one', () => {
		const entry = '{ "kind": "user", "login": "owner-person", "id": 1 }';
		const cases = {
			'issues twice': `{ "schemaVersion": 1, "issues": [], "issues": [${entry}] }`,
			'schemaVersion twice': `{ "schemaVersion": 2, "schemaVersion": 1, "issues": [${entry}] }`,
			'login twice': `{ "schemaVersion": 1, "issues": [{ "kind": "user", "login": "x", "login": "owner-person", "id": 1 }] }`,
			'an escaped key': `{ "schemaVersion": 1, "issues": [], "\\u0069ssues": [${entry}] }`,
			'a pullRequests key twice': `{ "schemaVersion": 1, "issues": [${entry}], "pullRequests": [{ "login": "a", "login": "b" }] }`,
		};
		for (const [name, text] of Object.entries(cases)) {
			assert.throws(() => parseTrustedAuthors(text), /given twice|backslash/, name);
		}
		assert.deepEqual(
			[...parseTrustedAuthors(`{ "schemaVersion": 1, "issues": [${entry}] }`).keys],
			['user:owner-person']
		);
	});

	it("takes a comment and ci-ok's pullRequests list beside the issues list", () => {
		// #4150's ci-ok reads pullRequests from the same file and judges its entries.
		const text = JSON.stringify({
			$comment: 'Who is trusted.',
			schemaVersion: 1,
			issues: [{ kind: 'user', login: 'owner-person', id: 1 }],
			pullRequests: [{ login: 'owner-person', type: 'User', role: 'owner', id: 7, x: null }],
		});
		assert.deepEqual([...parseTrustedAuthors(text).keys], ['user:owner-person']);
	});

	it('check --json and dispatch --json say why the list cannot be used', async () => {
		const broken = { keys: new Set(), problem: 'cannot use the trusted-author list: x' };
		const { gh } = fakeGh({ issues: [issue(34, planned)] });
		const checked = JSON.parse((await exec(['check', '34', '--json'], gh, broken)).out);
		assert.deepEqual(checked.trustedAuthors, { problem: broken.problem });
		const dispatched = JSON.parse((await exec(['dispatch', '--json'], gh, broken)).out);
		assert.deepEqual(dispatched.trustedAuthors, { problem: broken.problem });
		assert.equal(
			'trustedAuthors' in JSON.parse((await exec(['dispatch', '--json'], gh)).out),
			false
		);
	});

	it("check --labels --author '' warns that every author reads as outside", async () => {
		const broken = { keys: new Set(), problem: 'cannot use the trusted-author list: x' };
		const { gh } = fakeGh();
		const labels = ['check', '--labels', 'status:planned,execution:bounded'];
		assert.match(
			(await exec([...labels, '--author', ''], gh, broken)).err,
			/every author reads as outside/
		);
		assert.equal((await exec(labels, gh, broken)).err, '');
	});

	it('check lists a deferred issue the owner has since accepted, for triage to classify', async () => {
		const deferral = ['status:deferred', 'needs:decision', 'intake:accepted'];
		const stranger = { login: 'mallory', is_bot: false };
		const { gh } = fakeGh({
			issues: [issue(35, deferral, ['owner-person'], undefined, stranger), issue(36, planned)],
		});
		const reads = gatewayReads({ 35: STANDS }, { 35: deferral });
		const out = JSON.parse((await exec(['check', '--json'], gh, TRUST, reads)).out);
		assert.deepEqual(out.accepted, [35]);
		const listed = (await exec(['check'], gh, TRUST, reads)).out;
		assert.match(listed, /Deferred, then accepted, to classify: #35/);
		// Undated (no gateway) or edited since, the owner has not accepted it yet (#4343).
		assert.deepEqual(JSON.parse((await exec(['check', '--json'], gh)).out).accepted, []);
		const edited = gatewayReads(
			{ 35: { at: STANDS.at, editedAt: '2030-01-03T00:00:00Z' } },
			{ 35: deferral }
		);
		assert.deepEqual(
			JSON.parse((await exec(['check', '--json'], gh, TRUST, edited)).out).accepted,
			[]
		);
		assert.equal(issueLabels.isAcceptedDeferral(['status:deferred', 'needs:decision']), false);
	});

	it('an acceptance older than the last edit, or undated, does not count', () => {
		const mallory = { kind: 'user', login: 'mallory', id: 66 };
		const labels = [...planned, 'intake:accepted'];
		const judged = (acceptance) =>
			issueViolations({ labels, assigned: false, author: mallory, acceptance }, DEFINITIONS, TRUST);
		assert.deepEqual(judged(undefined), []); // gh does not date it: the label alone counts.
		assert.deepEqual(judged({ at: '2030-01-02T00:00:00Z', editedAt: '2030-01-01T00:00:00Z' }), []);
		assert.deepEqual(judged({ at: '2030-01-02T00:00:00Z', editedAt: null }), []);
		for (const acceptance of [
			{ at: '2030-01-02T00:00:00Z', editedAt: '2030-01-03T00:00:00Z' },
			{ at: null, editedAt: null },
			{},
		]) {
			assert.deepEqual(judged(acceptance), [
				'status:planned from outside account user mallory, edited after intake:accepted or with an acceptance that cannot be dated: the owner adds it again after reading the edit',
			]);
		}
	});

	it('an edit in the same second as the acceptance voids it', () => {
		const labels = [...planned, 'intake:accepted'];
		const same = { at: '2030-01-02T00:00:00Z', editedAt: '2030-01-02T00:00:00Z' };
		const author = { kind: 'user', login: 'mallory', id: 66 };
		const problems = issueViolations(
			{ labels, assigned: false, author, acceptance: same },
			DEFINITIONS,
			TRUST
		);
		assert.match(problems.join('\n'), /edited after intake:accepted/);
	});
});
