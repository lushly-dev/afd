import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BASES as SCOPE_BASES } from './affected/scope.mjs';
import {
	BLOCK_VERSION,
	checkBody,
	checkFinding,
	checkPullRequestBody,
	DEFAULT_BASES,
	FENCE,
	FINDINGS_SINCE,
	FORM,
	main,
	PART_BUDGET,
	PART_FENCE,
	parseBlock,
	parseReport,
	REFUSED,
	readState,
	recordPath,
	renderBlock,
	run,
	USAGE_ERROR,
	withLock,
} from './findings.mjs';
import { FINDING_WORDS } from './findings-lists.mjs';
import * as partsModule from './findings-parts.mjs';
import { checkBodyParts, parsePart, renderParts } from './findings-parts.mjs';

const script = join(dirname(fileURLToPath(import.meta.url)), 'findings.mjs');
const NOW = Date.parse('2030-01-02T00:00:00Z');
const temporary = [];
after(() => {
	for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
});

/** The environment for fixture repositories: none of the hook's GIT_ variables. */
const environment = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
);

const gitIn =
	(cwd) =>
	(args, { env } = {}) =>
		execFileSync('git', args, {
			cwd,
			encoding: 'utf8',
			env: { ...environment, ...env },
			stdio: ['ignore', 'pipe', 'pipe'],
		});

/** One repository with one commit on branch `work`, made once and copied for each test. */
let template = null;
function makeTemplate() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'afd-findings-template-')));
	temporary.push(root);
	const git = gitIn(root);
	git(['init', '--quiet', '--initial-branch', 'work']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	git(['config', 'commit.gpgsign', 'false']);
	writeFileSync(join(root, '.gitignore'), 'ignored.txt\n');
	writeFileSync(join(root, 'kept.txt'), 'kept\n');
	writeFileSync(join(root, 'edited.txt'), 'before\n');
	writeFileSync(join(root, 'removed.txt'), 'removed\n');
	// The files the sample reports name, so add finds each in the reviewed tree.
	mkdirSync(join(root, 'scripts'));
	for (const name of ['a', 'b', 'c', 'd', 'z'])
		writeFileSync(join(root, `scripts/${name}.mjs`), '\n');
	git(['add', '.']);
	git(['commit', '--quiet', '-m', 'start']);
	git(['branch', 'main']);
	return root;
}

/** A copy of the template repository, and a runner for this script inside it. */
function fixture() {
	template ??= makeTemplate();
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'afd-findings-')));
	temporary.push(root);
	cpSync(template, root, { recursive: true });
	const git = gitIn(root);
	const inputs = {};
	const call = (...argv) =>
		run(argv, {
			git,
			root,
			now: NOW,
			parts: partsModule,
			readInput: (name) => inputs[name] ?? readFileSync(name, 'utf8'),
		});
	const state = () => readState(recordPath(git, root, git(['branch', '--show-current']).trim()));
	return { root, git, inputs, call, state };
}

const report = (...lines) =>
	['Review of the change.', '', ...lines, '', 'Verdict: revise.'].join('\n');
const BLOCKER =
	'BLOCKER scripts/a.mjs:12 — the guard is inverted. Evidence: read it. Fix: flip it. Class: logic';
const IMPROVEMENT =
	'IMPROVEMENT scripts/b.mjs:3-9 — the TypeScript port differs. Evidence: read. Fix: match it. Class: parity';
const TEST_ASK =
	'IMPROVEMENT scripts/c.mjs:1 — the new reader has no test. Fix: add one. Class: missing-test';

/** A recorded snapshot and one pass with the three lines above, valid, declined and valid. */
function withPass() {
	const repo = fixture();
	assert.equal(repo.call('snapshot').code, 0);
	repo.inputs.r1 = report(BLOCKER, IMPROVEMENT, TEST_ASK);
	const added = repo.call(
		'add',
		'--report',
		'r1',
		'--reviewer',
		'Claude Opus 5.5',
		'--effort',
		'high',
		'--dispositions',
		'valid,declined,valid',
		'--reason',
		'2=the port follows in its own issue'
	);
	assert.equal(added.code, 0, added.out);
	return repo;
}

it('reads the same default bases as pnpm verify', () => {
	assert.deepEqual(DEFAULT_BASES, SCOPE_BASES);
});

describe('parseReport', () => {
	const roots = ['/repo'];

	it('reads the label, file, line or range, class and summary from review-code lines', () => {
		const { findings, refused } = parseReport(report(BLOCKER, IMPROVEMENT, TEST_ASK), roots);
		assert.deepEqual(refused, []);
		assert.deepEqual(
			findings.map(({ label, file, lines, class: cls }) => [label, file, lines, cls]),
			[
				['blocker', 'scripts/a.mjs', '12', 'logic'],
				['improvement', 'scripts/b.mjs', '3-9', 'parity'],
				['improvement', 'scripts/c.mjs', '1', 'missing-test'],
			]
		);
		assert.match(findings[0].summary, /^the guard is inverted\. .*Fix: flip it\.$/);
	});

	it('takes list markers, emphasis, backticks, an absolute path inside the repository and no line', () => {
		const { findings, refused } = parseReport(
			[
				'- **BLOCKER** `/repo/src/x.ts:4` — wrong. Class: `security`.',
				'1. IMPROVEMENT: docs/a.md -- stale. Class: Claim',
				'> BLOCKER /repo/src/y.ts:2-2 — off by one. (Class: logic)',
				'IMPROVEMENT src/z.ts:8: unclear name. Class: other',
			].join('\n'),
			roots
		);
		assert.deepEqual(refused, []);
		assert.deepEqual(
			findings.map(({ file, lines, class: cls }) => [file, lines, cls]),
			[
				['src/x.ts', '4', 'security'],
				['docs/a.md', null, 'claim'],
				['src/y.ts', '2-2', 'logic'],
				['src/z.ts', '8', 'other'],
			]
		);
	});

	// #4495: a reviewer started through delegate_task writes its location as a Markdown link.
	it('reads a Markdown-link location as its target, relative to the repository', () => {
		const { findings, refused } = parseReport(
			[
				'BLOCKER [violet-gantt.ts:1107](/repo/src/gantt/violet-gantt.ts:1107) — races. Class: concurrency',
				'- **IMPROVEMENT** [b.ts](src/b.ts:3-9) — slow. Class: parity',
				'IMPROVEMENT: [c.ts](<file:///repo/src/c.ts#L4-L6>) - stale. Class: claim',
				'BLOCKER [`d.ts`](src/d.ts) — wrong. Class: logic',
				'BLOCKER [e.ts](src/e.ts#L3C5-L4C2) — columns. Class: logic',
				'BLOCKER [e.ts:2](/elsewhere/e.ts:2) — outside. Class: logic',
			].join('\n'),
			roots
		);
		assert.deepEqual(
			findings.map(({ file, lines, class: cls, summary }) => [file, lines, cls, summary]),
			[
				['src/gantt/violet-gantt.ts', '1107', 'concurrency', 'races.'],
				['src/b.ts', '3-9', 'parity', 'slow.'],
				['src/c.ts', '4-6', 'claim', 'stale.'],
				['src/d.ts', null, 'logic', 'wrong.'],
				['src/e.ts', '3-4', 'logic', 'columns.'],
			]
		);
		assert.deepEqual(
			refused.map(({ line, reason }) => [line, reason]),
			[[6, '/elsewhere/e.ts is outside the repository']]
		);
	});

	it('reads a Windows file URL location as its drive path, not a rooted one', () => {
		const { findings, refused } = parseReport(
			'BLOCKER [c.ts](file:///C:/repo/src/c.ts:4) — stale. Class: claim',
			[['C:', 'repo'].join('\\')]
		);
		if (process.platform === 'win32') {
			assert.deepEqual(refused, []);
			assert.deepEqual(
				findings.map(({ file, lines }) => [file, lines]),
				[['src/c.ts', '4']]
			);
		} else
			assert.deepEqual(
				refused.map(({ reason }) => reason),
				['C:/repo/src/c.ts is not relative to the repository']
			);
	});

	it('skips prose, PRAISE, a verdict, "none" and fence lines', () => {
		const { findings, refused } = parseReport(
			[
				'```text',
				'PRAISE scripts/a.mjs:1 — tidy.',
				'PRAISE scripts/a.mjs:2 — a class on praise records nothing. Class: other',
				'- **PRAISE:** scripts/a.mjs:3 — bold praise. Class: logic',
				'BLOCKERS: none.',
				'IMPROVEMENT: none',
				'IMPROVEMENT: none found.',
				'No BLOCKER found; the Improvements are minor.',
				'```',
				'Verdict: approve.',
			].join('\n'),
			roots
		);
		assert.deepEqual([findings, refused], [[], []]);
	});

	it('reads a heading, a bracketed label, a colon after the line and backticks round the path', () => {
		const { findings, refused } = parseReport(
			[
				'### BLOCKER `scripts/a.mjs`:12 — inverted. Class: logic',
				'- [IMPROVEMENT] scripts/b.mjs:3: unclear. Class: other',
				'BLOCKER none.mjs:1 — a file named none is still a finding. Class: logic',
				'- **BLOCKER:** scripts/c.mjs:5 — bold with its colon. **Class: security**',
			].join('\n'),
			roots
		);
		assert.deepEqual(refused, []);
		assert.deepEqual(
			findings.map(({ file, lines, class: cls }) => [file, lines, cls]),
			[
				['scripts/a.mjs', '12', 'logic'],
				['scripts/b.mjs', '3', 'other'],
				['none.mjs', '1', 'logic'],
				['scripts/c.mjs', '5', 'security'],
			]
		);
	});

	const refusals = [
		['BLOCKER the guard is inverted. Class: logic', /expected "<LABEL> <path>:<line>/],
		['BLOCKER: None of the callers check scripts/a.mjs:40.', /expected "<LABEL> <path>:<line>/],
		[
			'BLOCKER none.mjs:1 — a file named none, class forgotten.',
			/does not end with "Class: <class>"/,
		],
		[
			'| BLOCKER | scripts/a.mjs:42 | inverted | Class: logic |',
			/names a class but does not start/,
		],
		['Blocker scripts/a.mjs:42 — inverted. Class: logic', /names a class but does not start/],
		['PRAISEWORTHY scripts/a.mjs:42 — inverted. Class: logic', /names a class but does not start/],
		['BLOCKER scripts/a.mjs:12 — inverted.', /does not end with "Class: <class>"/],
		[
			'BLOCKER scripts/a.mjs:12 — inverted. Class: logik',
			/"logik" is not a class: use one of logic/,
		],
		['BLOCKER /elsewhere/a.mjs:12 — inverted. Class: logic', /outside the repository/],
		['BLOCKER scripts/../a.mjs:12 — inverted. Class: logic', /not a plain repository path/],
		['BLOCKER scripts/a.mjs:12-4 — inverted. Class: logic', /ends before it starts/],
	];
	for (const [line, reason] of refusals)
		it(`refuses ${JSON.stringify(line)}`, () => {
			const { findings, refused } = parseReport(report(line), roots);
			assert.equal(findings.length, 0);
			assert.equal(refused.length, 1);
			assert.equal(refused[0].line, 3);
			assert.match(refused[0].reason, reason);
		});

	it('offers every class word in a refusal, missing-test among them', () => {
		const { refused } = parseReport('BLOCKER a.mjs:1 — x. Class: bug', roots);
		for (const word of FINDING_WORDS) assert.match(refused[0].reason, new RegExp(word));
	});
});

describe('snapshot', () => {
	it('records the dirty tree a reviewer reads and leaves the index, working tree and refs alone', () => {
		const { root, git, call, state } = fixture();
		writeFileSync(join(root, 'edited.txt'), 'after\n');
		writeFileSync(join(root, 'staged.txt'), 'staged\n');
		git(['add', 'staged.txt']);
		writeFileSync(join(root, 'staged.txt'), 'staged, then edited\n');
		writeFileSync(join(root, 'untracked.txt'), 'untracked\n');
		writeFileSync(join(root, 'ignored.txt'), 'ignored\n');
		rmSync(join(root, 'removed.txt'));
		const indexFile = git(['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim();
		// Read without the index refresh git status and git diff may write (status with optional
		// locks off, the diffs through plumbing), so only the snapshot could change the index.
		const look = (args) => git(args, { env: { GIT_OPTIONAL_LOCKS: '0' } });
		const reading = () => ({
			index: createHash('sha256').update(readFileSync(indexFile)).digest('hex'),
			status: look(['status', '--porcelain', '--untracked-files=all']),
			staged: look(['diff-index', '--cached', '--binary', '-p', 'HEAD']),
			unstaged: look(['diff-files', '--binary', '-p']),
			files: ['edited.txt', 'staged.txt', 'untracked.txt', 'ignored.txt'].map((name) =>
				readFileSync(join(root, name), 'utf8')
			),
			refs: git(['for-each-ref']),
			head: git(['rev-parse', 'HEAD']),
		});
		const before = reading();
		assert.deepEqual(reading(), before, 'the readings themselves change nothing');
		const result = call('snapshot');
		assert.equal(result.code, 0, result.out);
		assert.deepEqual(reading(), before);
		const tree = result.out;
		assert.match(tree, /^[0-9a-f]{40}$/);
		const show = (path) => git(['show', `${tree}:${path}`]);
		assert.equal(show('edited.txt'), 'after\n');
		assert.equal(show('staged.txt'), 'staged, then edited\n');
		assert.equal(show('untracked.txt'), 'untracked\n');
		const names = git(['ls-tree', '--name-only', tree]).split('\n').filter(Boolean);
		assert.deepEqual(names.sort(), [
			'.gitignore',
			'edited.txt',
			'kept.txt',
			'scripts',
			'staged.txt',
			'untracked.txt',
		]);
		assert.deepEqual(
			state().snapshots.map((snapshot) => snapshot.tree),
			[tree]
		);
		assert.equal(call('snapshot').out, tree, 'the same tree again');
		assert.equal(state().snapshots.length, 1, 'is recorded once');
		const leftovers = readdirSync(dirname(indexFile)).filter((entry) =>
			entry.includes('afd-findings-index')
		);
		assert.deepEqual(leftovers, []);
	});

	it('refuses a detached HEAD, since the record is kept for each branch', () => {
		const { git, call } = fixture();
		git(['checkout', '--quiet', '--detach']);
		const result = call('snapshot');
		assert.equal(result.code, REFUSED);
		assert.match(result.out, /detached/);
	});
});

describe('add', () => {
	it('records a pass and its findings with the dispositions given', () => {
		const { state } = withPass();
		const { passes, findings } = state();
		assert.equal(passes.length, 1);
		assert.deepEqual(
			[passes[0].pass, passes[0].reviewer, passes[0].effort],
			[1, 'Claude Opus 5.5', 'high']
		);
		assert.match(passes[0].tree, /^[0-9a-f]{40}$/);
		const [one, two, three] = [...findings.values()];
		assert.deepEqual([one.id, one.disposition, one.decision], ['1', 'valid', 'open']);
		assert.deepEqual(
			[two.disposition, two.reason, two.decision],
			['declined', 'the port follows in its own issue', undefined]
		);
		assert.deepEqual(
			[three.class, three.disposition, three.decision],
			['missing-test', 'valid', undefined]
		);
	});

	it('adds a second pass to the first and replaces nothing', () => {
		const { call, inputs, state } = withPass();
		inputs.r2 = report('BLOCKER scripts/d.mjs:7 — races. Class: concurrency', BLOCKER);
		const added = call(
			'add',
			'--report',
			'r2',
			'--reviewer',
			'Gemini 4 Neon',
			'--effort',
			'high',
			'--dispositions',
			'valid,overlap'
		);
		assert.equal(added.code, 0, added.out);
		assert.match(added.out, /pass 2 .* ids 4 to 5/);
		const { passes, findings } = state();
		assert.deepEqual(
			passes.map((pass) => pass.reviewer),
			['Claude Opus 5.5', 'Gemini 4 Neon']
		);
		assert.deepEqual(
			[...findings.values()].map((finding) => [finding.id, finding.pass, finding.disposition]),
			[
				['1', 1, 'valid'],
				['2', 1, 'declined'],
				['3', 1, 'valid'],
				['4', 2, 'valid'],
				['5', 2, 'overlap'],
			]
		);
	});

	it('refuses the same report from the same reviewer on the same tree, even once amended', () => {
		const { call, inputs, state } = withPass();
		assert.equal(call('amend', '--finding', '1', '--class', 'contract').code, 0);
		const again = call(
			'add',
			'--report',
			'r1',
			'--reviewer',
			'Claude Opus 5.5',
			'--effort',
			'high',
			'--dispositions',
			'valid,declined,valid',
			'--reason',
			'2=the port follows in its own issue'
		);
		assert.equal(again.code, REFUSED);
		assert.match(again.out, /already recorded as pass 1/);
		assert.equal(state().passes.length, 1);
		inputs.r2 = inputs.r1;
		const other = call(
			'add',
			'--report',
			'r2',
			'--reviewer',
			'Gemini 4 Neon',
			'--effort',
			'high',
			'--dispositions',
			'overlap,noise,overlap'
		);
		assert.equal(other.code, 0, 'another reviewer may report the same lines');
	});

	it('refuses a file that is in neither the reviewed tree nor HEAD, and takes one deleted since HEAD', () => {
		const { root, call, inputs, state } = fixture();
		rmSync(join(root, 'removed.txt'));
		call('snapshot');
		const base = ['add', '--reviewer', 'm', '--effort', 'high', '--dispositions', 'valid'];
		inputs.word = report('BLOCKER 1: scripts/a.mjs:1 — x. Class: logic');
		inputs.anchor = report('BLOCKER scripts/a.mjs#L40 — x. Class: logic');
		for (const name of ['word', 'anchor']) {
			const added = call(...base, '--report', name);
			assert.equal(added.code, REFUSED, name);
			assert.match(added.out, /neither in the reviewed tree nor in HEAD/);
		}
		assert.equal(state().passes.length, 0);
		inputs.deleted = report('BLOCKER removed.txt — its readers still import it. Class: contract');
		assert.equal(call(...base, '--report', 'deleted').code, 0);
	});

	it('takes a file deleted by an earlier commit on the branch, through the merge base', () => {
		const { git, call, inputs } = fixture();
		git(['rm', '--quiet', 'removed.txt']);
		git(['commit', '--quiet', '-m', 'remove']);
		call('snapshot');
		inputs.r = report('BLOCKER removed.txt — its readers still import it. Class: contract');
		const base = ['add', '--reviewer', 'm', '--effort', 'high', '--dispositions', 'valid'];
		const added = call(...base, '--report', 'r');
		assert.equal(added.code, 0, added.out);
		git(['branch', '--quiet', '-D', 'main']);
		inputs.r2 = report('BLOCKER removed.txt — still imported. Class: contract');
		const without = call(...base, '--report', 'r2');
		assert.equal(without.code, REFUSED, 'with no base to read, nothing names it');
	});

	it('refuses an empty pass added again by the same reviewer on the same tree', () => {
		const { call, inputs, state } = fixture();
		call('snapshot');
		inputs.r = 'Verdict: approve.';
		const base = [
			'add',
			'--report',
			'r',
			'--reviewer',
			'm',
			'--effort',
			'high',
			'--dispositions',
			'none',
		];
		assert.equal(call(...base).code, 0);
		const again = call(...base);
		assert.equal(again.code, REFUSED);
		assert.match(again.out, /already recorded as pass 1/);
		assert.equal(state().passes.length, 1);
	});

	it('records a report with no findings as a pass', () => {
		const { call, inputs, state } = fixture();
		call('snapshot');
		inputs.r = 'No findings.\n\nVerdict: approve.';
		const base = ['add', '--report', 'r', '--reviewer', 'Claude Opus 5.5', '--effort', 'high'];
		const unconfirmed = call(...base);
		assert.equal(unconfirmed.code, REFUSED, 'an empty pass is confirmed, never assumed');
		assert.match(unconfirmed.out, /confirm the empty pass with --dispositions none/);
		assert.equal(state().passes.length, 0);
		const added = call(...base, '--dispositions', 'none');
		assert.equal(added.code, 0, added.out);
		assert.deepEqual([state().passes.length, state().findings.size], [1, 0]);
	});

	it('refuses a line it cannot read, with the lists, and records nothing', () => {
		const { call, inputs, state } = fixture();
		call('snapshot');
		inputs.r = report(BLOCKER, 'IMPROVEMENT scripts/b.mjs:3 — vague. Class: style');
		const added = call(
			'add',
			'--report',
			'r',
			'--reviewer',
			'm',
			'--effort',
			'high',
			'--dispositions',
			'valid,valid'
		);
		assert.equal(added.code, REFUSED);
		assert.match(added.out, /line 4: "style" is not a class/);
		assert.match(added.out, /disposition: valid, overlap, noise, declined/);
		assert.match(added.out, /nothing was recorded/);
		assert.deepEqual([state().passes.length, state().findings.size], [0, 0]);
	});

	const refusals = [
		[
			[],
			/holds 3 finding\(s\); give one disposition each.*\n {2}1\. BLOCKER scripts\/a\.mjs:12 logic/s,
		],
		[['--dispositions', 'valid,valid'], /holds 3 finding/],
		[
			['--dispositions', 'valid,fine,valid'],
			/disposition 2 "fine" is not one of valid, overlap, noise, declined/,
		],
		[['--dispositions', 'valid,declined,valid'], /finding 2 is declined and needs its reason/],
		[['--dispositions', 'declined,valid,valid'], /finding 1 is declined and needs its reason/],
		[
			['--dispositions', 'valid,valid,valid', '--reason', '1=no'],
			/names finding 1, which is valid, not declined/,
		],
		[
			['--dispositions', 'valid,valid,valid', '--reason', '4=no'],
			/names finding 4; the report holds 3/,
		],
	];
	for (const [extra, reason] of refusals)
		it(`refuses ${extra.join(' ') || 'no dispositions'} and records nothing`, () => {
			const { call, inputs, state } = fixture();
			call('snapshot');
			inputs.r = report(BLOCKER, IMPROVEMENT, TEST_ASK);
			const added = call('add', '--report', 'r', '--reviewer', 'm', '--effort', 'high', ...extra);
			assert.equal(added.code, REFUSED, added.out);
			assert.match(added.out, reason);
			assert.deepEqual([state().passes.length, state().findings.size], [0, 0]);
		});

	it('records a declined blocker with its reason, which the block keeps', () => {
		const { call, inputs, state } = fixture();
		call('snapshot');
		inputs.r = report(BLOCKER);
		const added = call(
			'add',
			'--report',
			'r',
			'--reviewer',
			'm',
			'--effort',
			'high',
			'--dispositions',
			'declined',
			'--reason',
			'1=needs a clock that runs backwards; not reachable here'
		);
		assert.equal(added.code, 0, added.out);
		const one = state().findings.get('1');
		assert.deepEqual(
			[one.label, one.disposition, one.reason, one.decision],
			['blocker', 'declined', 'needs a clock that runs backwards; not reachable here', undefined]
		);
		const rendered = call('render');
		assert.equal(rendered.code, 0, rendered.out);
		assert.match(
			rendered.out,
			/"label":"blocker"[^\n]*"disposition":"declined","reason":"needs a clock/
		);
	});

	it('amends a blocker to declined with its reason', () => {
		const { call, state } = withPass();
		const amended = call(
			'amend',
			'--finding',
			'1',
			'--disposition',
			'declined',
			'--reason',
			'unsupported setup'
		);
		assert.equal(amended.code, 0, amended.out);
		const one = state().findings.get('1');
		assert.deepEqual(
			[one.label, one.disposition, one.reason, one.decision],
			['blocker', 'declined', 'unsupported setup', undefined]
		);
	});

	it('refuses a report with no snapshot, and a tree that is not one', () => {
		const { call, inputs } = fixture();
		inputs.r = report(BLOCKER);
		const base = [
			'add',
			'--report',
			'r',
			'--reviewer',
			'm',
			'--effort',
			'high',
			'--dispositions',
			'valid',
		];
		assert.match(call(...base).out, /no snapshot is recorded/);
		assert.match(call(...base, '--tree', 'e'.repeat(40)).out, /is not a tree in this repository/);
	});

	it('keeps each branch its own record', () => {
		const { git, state } = withPass();
		git(['checkout', '--quiet', '-b', 'other']);
		assert.deepEqual([state().passes.length, state().findings.size], [0, 0]);
		git(['checkout', '--quiet', 'work']);
		assert.equal(state().findings.size, 3);
	});
});

describe('amend', () => {
	it('writes a newer line for the same finding, and the newest wins', () => {
		const { root, git, call, state } = withPass();
		const result = call(
			'amend',
			'--finding',
			'1',
			'--decision',
			'check-added',
			'--tests',
			'scripts/a.test.mjs'
		);
		assert.equal(result.code, 0, result.out);
		const finding = state().findings.get('1');
		assert.deepEqual(
			[finding.rev, finding.decision, finding.added, finding.proof],
			[2, 'check-added', { tests: ['scripts/a.test.mjs'] }, null]
		);
		const lines = readFileSync(recordPath(git, root, 'work'), 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line))
			.filter((line) => line.type === 'finding' && line.id === '1');
		assert.deepEqual(
			lines.map((line) => line.rev),
			[1, 2]
		);
	});

	it('records each decision with what it needs', () => {
		const { call, state } = withPass();
		const cases = [
			[
				['--decision', 'check-added', '--command', 'pnpm check:a'],
				{ decision: 'check-added', added: { command: 'pnpm check:a' } },
			],
			[
				[
					'--decision',
					'no-check',
					'--reason',
					'covered',
					'--covered-by',
					'ci.yml / test / pnpm test',
				],
				{ reason: 'covered', covered_by: 'ci.yml / test / pnpm test', proof: null },
			],
			[['--decision', 'no-check', '--reason', 'one-off'], { reason: 'one-off' }],
			[['--decision', 'deferred', '--issue', '#4321'], { decision: 'deferred', issue: 4321 }],
			[['--decision', 'open'], { decision: 'open' }],
		];
		for (const [options, expected] of cases) {
			const result = call('amend', '--finding', '1', ...options);
			assert.equal(result.code, 0, result.out);
			const finding = state().findings.get('1');
			for (const [key, value] of Object.entries(expected))
				assert.deepEqual(finding[key], value, key);
			const keys = Object.keys(finding);
			if (expected.decision === 'open')
				for (const gone of ['added', 'reason', 'covered_by', 'issue', 'proof'])
					assert.ok(!keys.includes(gone), gone);
		}
	});

	it('corrects a class, file and lines, and a disposition clears the decision', () => {
		const { call, state } = withPass();
		call('amend', '--finding', '1', '--decision', 'deferred', '--issue', '7');
		assert.equal(
			call(
				'amend',
				'--finding',
				'1',
				'--class',
				'contract',
				'--file',
				'scripts/z.mjs',
				'--lines',
				'-'
			).code,
			0
		);
		let finding = state().findings.get('1');
		assert.deepEqual(
			[finding.class, finding.file, finding.lines, finding.issue],
			['contract', 'scripts/z.mjs', null, 7]
		);
		assert.equal(call('amend', '--finding', '1', '--disposition', 'noise').code, 0);
		finding = state().findings.get('1');
		assert.deepEqual(
			[finding.disposition, finding.decision, finding.issue],
			['noise', undefined, undefined]
		);
		assert.equal(call('amend', '--finding', '1', '--disposition', 'valid').code, 0);
		assert.equal(state().findings.get('1').decision, 'open');
	});

	const refusals = [
		[['--finding', '9', '--class', 'logic'], /no finding 9/],
		[['--finding', '1', '--class', 'bug'], /class must be one of logic, .*missing-test/],
		[
			['--finding', '1', '--decision', 'fixed'],
			/needs a decision: one of check-added, no-check, deferred, open/,
		],
		[['--finding', '1', '--decision', 'check-added'], /check-added needs added/],
		[
			['--finding', '1', '--decision', 'no-check'],
			/no-check needs a reason: one of covered, judgment, one-off/,
		],
		[
			['--finding', '1', '--decision', 'no-check', '--reason', 'covered'],
			/covered and needs covered_by/,
		],
		[['--finding', '1', '--decision', 'deferred'], /deferred and needs issue/],
		[['--finding', '1', '--issue', '5'], /takes no --issue/],
		[['--finding', '1', '--decision', 'open', '--tests', 'a.test.mjs'], /takes no --tests/],
		[['--finding', '2', '--decision', 'open'], /finding 2 is declined: only a valid finding/],
		[
			['--finding', '3', '--decision', 'open'],
			/\(missing-test\): only a valid finding of a defect/,
		],
		[['--finding', '1', '--file', '/abs/a.mjs'], /not relative to the repository/],
		[['--finding', '1', '--disposition', 'declined'], /declined and needs its reason/],
	];
	for (const [options, reason] of refusals)
		it(`refuses ${options.join(' ')}`, () => {
			const { call, state } = withPass();
			const before = JSON.stringify([...state().findings.values()]);
			const result = call('amend', ...options);
			assert.equal(result.code, REFUSED, result.out);
			assert.match(result.out, reason);
			assert.equal(JSON.stringify([...state().findings.values()]), before);
		});

	it('refuses an amendment that names nothing, and a withdrawal with another change', () => {
		const { call } = withPass();
		assert.equal(call('amend', '--finding', '1').code, USAGE_ERROR);
		assert.equal(
			call('amend', '--finding', '1', '--withdraw', 'misread', '--class', 'logic').code,
			USAGE_ERROR
		);
	});

	it('withdraws a finding, which leaves the block and cannot be amended', () => {
		const { call } = withPass();
		assert.equal(
			call('amend', '--finding', '1', '--withdraw', 'the reviewer misread the diff').code,
			0
		);
		const block = call('render').out;
		assert.doesNotMatch(block, /"id":"1",/);
		assert.match(block, /"findings":1,"missing_tests":1/);
		assert.match(
			call('amend', '--finding', '1', '--class', 'logic').out,
			/was withdrawn: restore it/
		);
	});

	it('restores a withdrawn finding as a newer line, and refuses one that is not withdrawn', () => {
		const { call, state } = withPass();
		assert.match(call('amend', '--finding', '1', '--restore', 'no').out, /is not withdrawn/);
		call('amend', '--finding', '1', '--withdraw', 'misread');
		const restored = call('amend', '--finding', '1', '--restore', 'it was right after all');
		assert.equal(restored.code, 0, restored.out);
		const finding = state().findings.get('1');
		assert.deepEqual([finding.rev, finding.withdrawn, finding.decision], [3, undefined, 'open']);
		assert.match(call('render').out, /"id":"1",/);
		call('amend', '--finding', '1', '--withdraw', 'misread after all');
		const again = state().findings.get('1');
		assert.deepEqual([again.withdrawn, again.restored], ['misread after all', undefined]);
	});

	it('refuses a class change that would lose a decision, and names a decision a disposition drops', () => {
		const { call, state } = withPass();
		call('amend', '--finding', '1', '--decision', 'deferred', '--issue', '77');
		const lost = call('amend', '--finding', '1', '--class', 'missing-test');
		assert.equal(lost.code, REFUSED);
		assert.match(lost.out, /is deferred; as missing-test it would take no decision/);
		assert.equal(state().findings.get('1').issue, 77);
		const dropped = call('amend', '--finding', '1', '--disposition', 'noise');
		assert.match(dropped.out, /its decision, deferred, no longer applies/);
	});
});

describe('render', () => {
	it('prints a block that check-body reads back', () => {
		const { call } = withPass();
		call('amend', '--finding', '1', '--decision', 'check-added', '--tests', 'scripts/a.test.mjs');
		const rendered = call('render');
		assert.equal(rendered.code, 0, rendered.out);
		const lines = rendered.out.split('\n');
		assert.equal(lines[0], `\`\`\`${FENCE}`);
		assert.equal(lines.at(-1), '```');
		const header = JSON.parse(lines[1]);
		assert.deepEqual(
			[header.format, header.version, header.findings, header.missing_tests, header.passes.length],
			[FENCE, BLOCK_VERSION, 2, 1, 1]
		);
		assert.deepEqual(JSON.parse(lines[2]), {
			id: '1',
			pass: 1,
			label: 'blocker',
			class: 'logic',
			file: 'scripts/a.mjs',
			lines: '12',
			disposition: 'valid',
			decision: 'check-added',
			added: { tests: ['scripts/a.test.mjs'] },
			proof: null,
		});
		assert.doesNotMatch(rendered.out, /guard is inverted/, 'no prose in the block');
		const body = `## Summary\n\nWhy.\n\n## Review\n\n- Opus: pass.\n\n${rendered.out}\n\n## Test plan\n\nRan it.\n`;
		const checked = checkBody(body);
		assert.ok(checked.ok, checked.reason);
		assert.match(checked.reason, /1 passes, 2 findings, 1 missing tests/);
	});

	it('is one line inside the fence when there were no findings', () => {
		const { call, inputs } = fixture();
		call('snapshot');
		inputs.r = 'Verdict: approve.';
		call('add', '--report', 'r', '--reviewer', 'm', '--effort', 'high', '--dispositions', 'none');
		const lines = call('render').out.split('\n');
		assert.equal(lines.length, 3);
		assert.match(lines[1], /"findings":0,"missing_tests":0}$/);
	});

	it('refuses when no pass is recorded', () => {
		const { call } = fixture();
		call('snapshot');
		const rendered = call('render');
		assert.equal(rendered.code, REFUSED);
		assert.match(rendered.out, /no review pass is recorded/);
		assert.match(renderBlock({ passes: [], findings: new Map() }).reason, /add each reviewer/);
	});
});

describe('check-body', () => {
	const TREE = 'f'.repeat(40);
	const header = (over = {}) =>
		JSON.stringify({
			format: FENCE,
			version: BLOCK_VERSION,
			passes: [{ pass: 1, reviewer: 'm', effort: 'high', tree: TREE }],
			findings: 1,
			missing_tests: 0,
			...over,
		});
	const finding = (over = {}) =>
		JSON.stringify({
			id: '1',
			pass: 1,
			label: 'blocker',
			class: 'logic',
			file: 'a.mjs',
			lines: '4',
			disposition: 'valid',
			decision: 'open',
			...over,
		});
	const body = (...block) =>
		`## Summary\n\nWhy.\n\n## Review\n\nPasses.\n\n\`\`\`${FENCE}\n${block.join('\n')}\n\`\`\`\n`;

	it('passes a body with no Review section, and one whose block parses', () => {
		assert.ok(checkBody('## Summary\n\nA release.\n').ok);
		assert.ok(checkBody(body(header(), finding())).ok);
		assert.ok(checkBody(body(header({ findings: 0 }))).ok);
	});

	const refusals = [
		['## Review\n\nTwo passes, no findings.\n', /Review section has no afd-findings block/],
		['### **Review** (two passes)\n\nNo findings.\n', /Review section has no afd-findings block/],
		[
			'## Review\n\nPasses.\n\n## Test plan\n\n```afd-findings\n' +
				header() +
				'\n' +
				finding() +
				'\n```\n',
			/has no afd-findings block/,
		],
		['## Review\n\n```text\n## Review\n```\n', /has no afd-findings block/],
		[body(header(), '{"id":1,'), /line 2 of the block is not JSON/],
		[body(header({ version: 2 }), finding()), /version 2; this script reads version 1/],
		[body(header({ findings: 2 }), finding()), /header counts 2 findings/],
		[body(header(), finding({ class: 'bug' })), /class must be one of/],
		[body(header(), finding({ decision: undefined })), /needs a decision/],
		[body(header(), finding({ pass: 2 })), /names pass 2, which the header lacks/],
		[body(header({ findings: 2 }), finding(), finding()), /finding 1 appears twice/],
		[body(header({ passes: [] }), finding()), /at least one review pass/],
		[body(header(), finding({ disposition: 'noise' })), /keys its state does not take: decision/],
		[
			`${body(header(), finding())}\n\`\`\`${FENCE}\n${header()}\n\`\`\`\n`,
			/2 afd-findings blocks/,
		],
		[`## Review\n\n\`\`\`${FENCE}\n${header()}\n`, /not closed/],
		[`## Review\n\n~~~${FENCE}\n${header()}\n~~~\n`, /opens with "~~~afd-findings"/],
		[`## Review\n\n\`\`\`\`${FENCE}\n${header()}\n\`\`\`\`\n`, /open it with exactly/],
		[`## Review\n\n  \`\`\`${FENCE}\n${header()}\n\`\`\`\n`, /open it with exactly/],
		[`## Review\n\n\`\`\`${FENCE} v1\n${header()}\n\`\`\`\n`, /open it with exactly/],
		[`## Review\n\n\`\`\`${FENCE}  \n${header()}\n\`\`\`\n`, /open it with exactly/],
		[`## Review\n\n\`\`\`${FENCE}\n${header()}\n\`\`\`\`\n`, /close it with exactly/],
		[`## Review\n\n\`\`\`${FENCE}\n${header()}\n   \`\`\`\n`, /close it with exactly/],
		[
			body(
				header({ passes: [{ pass: 1, reviewer: 'm', effort: 'high', tree: [TREE] }] }),
				finding()
			),
			/tree is not a tree id/,
		],
	];
	for (const [text, reason] of refusals)
		it(`refuses ${reason.source}`, () => {
			const result = checkBody(text);
			assert.equal(result.ok, false);
			assert.match(result.reason, reason);
		});

	it('prints the form and the lists with a refusal, and exits REFUSED from the command line', () => {
		const out = spawnSync(process.execPath, [script, 'check-body', '--body-file', '-'], {
			input: '## Review\n\nNo block.\n',
			encoding: 'utf8',
			env: environment,
		});
		assert.equal(out.status, REFUSED);
		assert.match(out.stderr, /has no afd-findings block/);
		assert.match(out.stderr, /```afd-findings\n\{"format":"afd-findings","version":1/);
		assert.match(out.stderr, /disposition: valid, overlap, noise, declined/);
		const ok = spawnSync(process.execPath, [script, 'check-body', '--body-file', '-'], {
			input: '## Summary\n\nNo review.\n',
			encoding: 'utf8',
			env: environment,
		});
		assert.equal(ok.status, 0, ok.stderr);
		assert.match(ok.stdout, /no Review section/);
	});

	it('reads a Review heading nested in the Review section as part of it', () => {
		const nested = `${body(header(), finding())}\n### Review notes\n\nMore.\n`;
		assert.ok(checkBody(nested).ok, checkBody(nested).reason);
	});

	it('prints a form whose block parses once its placeholder tree id is filled in', () => {
		const block = /```afd-findings\n([\s\S]*?)\n```/
			.exec(FORM)[1]
			.replace('<tree id>', 'a'.repeat(40));
		const parsed = parseBlock(block);
		assert.equal(parsed.reason, undefined, parsed.reason);
		assert.equal(parsed.findings[0].id, '1');
	});

	it('takes a proof slot once the proof fills it, and refuses a result off its list', () => {
		const added = { decision: 'check-added', added: { tests: ['a.test.mjs'] } };
		assert.equal(checkFinding(JSON.parse(finding({ ...added, proof: null }))), null);
		assert.equal(
			checkFinding(
				JSON.parse(finding({ ...added, proof: { result: 'failed-as-expected', run: 'r1' } }))
			),
			null
		);
		assert.match(
			checkFinding(JSON.parse(finding({ ...added, proof: { result: 'passed', run: 'r1' } }))),
			/proof.result must be one of failed-as-expected/
		);
		assert.match(parseBlock(header()).reason ?? '', /header counts 1 findings/);
	});
});

describe('withLock', () => {
	const lockFor = () => {
		const directory = realpathSync(mkdtempSync(join(tmpdir(), 'afd-findings-lock-')));
		temporary.push(directory);
		const path = join(directory, 'work.jsonl');
		return { path, lock: `${path}.lock` };
	};

	it('runs the work and leaves no lock behind', () => {
		const { path, lock } = lockFor();
		assert.equal(
			withLock(path, () => readFileSync(lock, 'utf8').startsWith(`${process.pid} `)),
			true
		);
		assert.ok(!existsSync(lock));
	});

	it('takes over a lock whose process is gone, and an old lock that names none', () => {
		const { path, lock } = lockFor();
		const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
			encoding: 'utf8',
		}).stdout;
		writeFileSync(lock, `${gone} token`);
		assert.equal(
			withLock(path, () => 'ran', { timeoutMs: 500 }),
			'ran'
		);
		writeFileSync(lock, '');
		const old = new Date(Date.now() - 60_000);
		utimesSync(lock, old, old);
		assert.equal(
			withLock(path, () => 'ran', { timeoutMs: 500 }),
			'ran'
		);
	});

	it('waits for a live holder, then refuses with who holds it', () => {
		const { path, lock } = lockFor();
		writeFileSync(lock, `${process.ppid} token`);
		assert.throws(() => withLock(path, () => 'ran', { timeoutMs: 200 }), /locked by process \d+/);
		writeFileSync(lock, '');
		assert.throws(
			() => withLock(path, () => 'ran', { timeoutMs: 200 }),
			/locked by another process/,
			'a fresh empty lock is a holder still writing its name'
		);
	});

	it('leaves a lock alone that another caller took after it was judged stale', () => {
		const { path, lock } = lockFor();
		writeFileSync(`${lock}.reap`, `${process.ppid} reaping`);
		writeFileSync(lock, '');
		const old = new Date(Date.now() - 60_000);
		utimesSync(lock, old, old);
		assert.throws(
			() => withLock(path, () => 'ran', { timeoutMs: 200 }),
			/locked/,
			'a live reaper holds the reaping, so this caller removes nothing'
		);
		assert.ok(existsSync(lock));
		rmSync(`${lock}.reap`);
		assert.equal(
			withLock(path, () => 'ran', { timeoutMs: 500 }),
			'ran'
		);
	});

	it('releases only a lock that still holds its own token', () => {
		const { path, lock } = lockFor();
		withLock(path, () => writeFileSync(lock, `${process.ppid} someone-else`));
		assert.equal(readFileSync(lock, 'utf8'), `${process.ppid} someone-else`);
	});

	it('keeps passes and ids apart when reports are added at once', async () => {
		const { root, call, state } = fixture();
		const reports = realpathSync(mkdtempSync(join(tmpdir(), 'afd-findings-reports-')));
		temporary.push(reports);
		call('snapshot');
		const count = 4;
		const runs = [];
		for (let n = 1; n <= count; n += 1) {
			const file = join(reports, `report-${n}.txt`);
			writeFileSync(file, report(`BLOCKER scripts/a.mjs:${n} — finding ${n}. Class: logic`));
			runs.push(
				new Promise((done) => {
					const child = spawn(
						process.execPath,
						[
							script,
							'add',
							'--report',
							file,
							'--reviewer',
							`m${n}`,
							'--effort',
							'high',
							'--dispositions',
							'valid',
						],
						{ cwd: root, env: environment }
					);
					child.on('exit', done);
				})
			);
		}
		assert.deepEqual(await Promise.all(runs), Array(count).fill(0));
		const { passes, findings } = state();
		assert.deepEqual(
			passes.map((pass) => pass.pass),
			[1, 2, 3, 4]
		);
		assert.deepEqual([...findings.keys()].sort(), ['1', '2', '3', '4']);
	});
});

describe('the command line', () => {
	it('refuses an unknown command or option with the usage', () => {
		const { call } = fixture();
		assert.equal(call('list').code, USAGE_ERROR);
		const unknown = call('render', '--format', 'json');
		assert.equal(unknown.code, USAGE_ERROR);
		assert.match(unknown.out, /render takes no --format/);
	});

	it('runs from the checkout the caller stands in', () => {
		const { root, git } = fixture();
		const out = spawnSync(process.execPath, [script, 'snapshot'], {
			cwd: root,
			encoding: 'utf8',
			env: environment,
		});
		assert.equal(out.status, 0, out.stderr);
		assert.ok(existsSync(recordPath(git, root, 'work')));
	});
});

/** A parts header's digest of its findings' lines, as docs/operations/findings-block.md has it. */
const bound = (...lines) => `sha256:${createHash('sha256').update(lines.join('\n')).digest('hex')}`;

describe('check-body on GitHub, as ci-ok runs it', () => {
	const TREE = 'e'.repeat(40);
	const BLOCK = `\`\`\`${FENCE}\n${JSON.stringify({ format: FENCE, version: BLOCK_VERSION, passes: [{ pass: 1, reviewer: 'm', effort: 'high', tree: TREE }], findings: 0, missing_tests: 0 })}\n\`\`\``;
	const GOOD = `## Summary\n\nWhy.\n\n## Review\n\nOne pass.\n\n${BLOCK}\n`;
	const NO_BLOCK = '## Summary\n\nWhy.\n\n## Review\n\nOne pass, no findings.\n';
	const BROKEN = `## Review\n\n\`\`\`${FENCE}\n{"format":"${FENCE}","version":2}\n\`\`\`\n`;
	const PARTED = GOOD.replace(
		'"missing_tests":0}',
		`"missing_tests":0,"parts":1,"digest":"${bound()}"}`
	);
	const PART = `\`\`\`${PART_FENCE}\n{"format":"${PART_FENCE}","version":1,"part":1,"of":1}\n\`\`\``;
	const AFTER = '2026-12-02T10:00:00Z';
	const env = { GITHUB_REPOSITORY: 'lushly-dev/afd', GITHUB_TOKEN: 'tok' };
	const github =
		(pulls, asked = []) =>
		async (url, init) => {
			asked.push({ url, init });
			const number = /\/pulls\/(\d+)$/.exec(url)?.[1];
			const pull = pulls[number];
			if (!pull) return new Response('Not Found', { status: 404 });
			return Response.json({ number: Number(number), ...pull });
		};
	const check = (options, pulls, asked) =>
		checkPullRequestBody(options, { env, fetchImpl: github(pulls, asked) });

	it('refuses a Review section without a block, and a block that does not parse', async () => {
		for (const [body, reason] of [
			[NO_BLOCK, /pull request #7: the Review section has no afd-findings block/],
			[BROKEN, /pull request #7: the block is version 2/],
		]) {
			const asked = [];
			const result = await check(
				{ 'pull-request': '7' },
				{ 7: { body, created_at: AFTER } },
				asked
			);
			assert.equal(result.code, REFUSED);
			assert.match(result.out, reason);
			assert.match(result.out, /node scripts\/findings\.mjs render/); // The form.
			assert.equal(asked[0].url, 'https://api.github.com/repos/lushly-dev/afd/pulls/7');
			assert.equal(asked[0].init.headers.authorization, 'Bearer tok');
		}
	});

	it('passes a block that parses, a body with no Review section and an empty body', async () => {
		for (const body of [GOOD, '## Summary\n\nA release.\n', null, ''])
			assert.equal(
				(await check({ 'pull-request': '7' }, { 7: { body, created_at: AFTER } })).code,
				0
			);
	});

	it('does not ask a pull request opened before the rule', async () => {
		const before = new Date(Date.parse(FINDINGS_SINCE) - 1000).toISOString();
		const result = await check(
			{ 'pull-request': '7' },
			{ 7: { body: NO_BLOCK, created_at: before } }
		);
		assert.equal(result.code, 0);
		assert.match(result.out, /before the rule .*: not asked/);
		const at = await check(
			{ 'pull-request': '7' },
			{ 7: { body: NO_BLOCK, created_at: FINDINGS_SINCE } }
		);
		assert.equal(at.code, REFUSED, "a pull request opened at the rule's time is asked");
	});

	it('reads a merge group through the pull request its branch names', async () => {
		const asked = [];
		const ref = `refs/heads/gh-readonly-queue/main/pr-41-${'a'.repeat(40)}`;
		const result = await check(
			{ 'merge-group': ref },
			{ 41: { body: NO_BLOCK, created_at: AFTER } },
			asked
		);
		assert.equal(result.code, REFUSED);
		assert.match(result.out, /pull request #41/);
		assert.match(asked[0].url, /\/pulls\/41$/);
		const bare = await check(
			{ 'merge-group': ref.replace('refs/heads/', '') },
			{ 41: { body: GOOD, created_at: AFTER } }
		);
		assert.equal(bare.code, 0);
		const wrong = await check({ 'merge-group': 'refs/heads/main' }, {});
		assert.equal(wrong.code, USAGE_ERROR);
	});

	it('fails, never passes, when the pull request cannot be read', async () => {
		const missing = await check({ 'pull-request': '8' }, {});
		assert.equal(missing.code, 1);
		assert.match(missing.out, /404/);
		const odd = await check({ 'pull-request': '7' }, { 7: { body: 3, created_at: AFTER } });
		assert.equal(odd.code, 1);
		const undated = await check({ 'pull-request': '7' }, { 7: { body: GOOD } });
		assert.equal(undated.code, 1);
	});

	it('fails on a reply without a body field, and takes null or empty as no body', async () => {
		const bodiless = await check({ 'pull-request': '7' }, { 7: { created_at: AFTER } });
		assert.equal(bodiless.code, 1);
		assert.match(bodiless.out, /no body field/);
		for (const body of [null, ''])
			assert.equal(
				(await check({ 'pull-request': '7' }, { 7: { body, created_at: AFTER } })).code,
				0
			);
	});

	it('refuses a call it cannot place as a usage error', async () => {
		assert.equal((await check({ 'pull-request': '0' }, {})).code, USAGE_ERROR);
		assert.equal((await check({ 'pull-request': 'x7' }, {})).code, USAGE_ERROR);
		const noRepository = await checkPullRequestBody(
			{ 'pull-request': '7' },
			{ env: {}, fetchImpl: github({}) }
		);
		assert.equal(noRepository.code, USAGE_ERROR);
		const both = await main(['check-body', '--pull-request', '7', '--merge-group', 'x'], {
			env,
			fetchImpl: github({}),
		});
		assert.equal(both.code, USAGE_ERROR);
		const three = run(['check-body', '--body-file', '-', '--pull-request', '7'], {
			readInput: () => GOOD,
		});
		assert.equal(three.code, USAGE_ERROR);
		const none = run(['check-body'], { readInput: () => GOOD });
		assert.equal(none.code, USAGE_ERROR);
	});

	it('runs from the command line against GITHUB_API_URL, also from a folder holding only what ci-ok checks out', async () => {
		const server = createServer((request, response) => {
			const number = /\/repos\/lushly-dev\/afd\/pulls\/(\d+)$/.exec(request.url)?.[1];
			const listed = /\/repos\/lushly-dev\/afd\/issues\/10\/comments\?per_page=100&page=1$/.test(
				request.url
			);
			const body = { 5: NO_BLOCK, 6: GOOD, 10: PARTED }[number];
			if ((body === undefined && !listed) || request.headers.authorization !== 'Bearer tok') {
				response.writeHead(404).end('Not Found');
				return;
			}
			response.writeHead(200, { 'content-type': 'application/json' });
			const comments = [{ id: 1, user: { login: 'author' }, body: PART }];
			response.end(
				JSON.stringify(listed ? comments : { body, created_at: AFTER, user: { login: 'author' } })
			);
		});
		await new Promise((done) => server.listen(0, '127.0.0.1', done));
		const api = `http://127.0.0.1:${server.address().port}`;
		// ci-ok's checkout of the base holds the scripts it names and nothing else, outside any
		// repository: check-body must need no other module and no git.
		const alone = mkdtempSync(join(tmpdir(), 'findings-alone-'));
		mkdirSync(join(alone, 'scripts'));
		for (const name of ['findings.mjs', 'findings-lists.mjs', 'findings-parts.mjs'])
			cpSync(join(dirname(script), name), join(alone, 'scripts', name));
		const cli = (...args) =>
			new Promise((done) => {
				const [file, rest] =
					args[0] === 'alone'
						? [join(alone, 'scripts', 'findings.mjs'), args.slice(1)]
						: [script, args];
				const child = spawn(process.execPath, [file, 'check-body', ...rest], {
					cwd: args[0] === 'alone' ? alone : undefined,
					env: { ...environment, ...env, GITHUB_API_URL: api },
				});
				let out = '';
				child.stdout.on('data', (chunk) => {
					out += chunk;
				});
				child.stderr.on('data', (chunk) => {
					out += chunk;
				});
				child.on('close', (status) => done({ status, out }));
			});
		try {
			const refused = await cli('--pull-request', '5');
			assert.equal(refused.status, REFUSED, refused.out);
			assert.match(refused.out, /pull request #5: the Review section has no afd-findings block/);
			const passed = await cli('--merge-group', `gh-readonly-queue/main/pr-6-${'b'.repeat(40)}`);
			assert.equal(passed.status, 0, passed.out);
			assert.match(passed.out, /pull request #6: the Review block parses/);
			const unread = await cli('--pull-request', '9');
			assert.equal(unread.status, 1, unread.out);
			const lone = await cli('alone', '--pull-request', '5');
			assert.equal(lone.status, REFUSED, lone.out);
			assert.match(lone.out, /pull request #5: the Review section has no afd-findings block/);
			assert.equal((await cli('alone', '--pull-request', '6')).status, 0);
			// A header with parts loads findings-parts.mjs, which ci-ok checks out beside it.
			const parted = await cli('alone', '--pull-request', '10');
			assert.equal(parted.status, 0, parted.out);
			assert.match(parted.out, /pull request #10: the Review block parses: .*in 1 parts/);
		} finally {
			await new Promise((done) => server.close(done));
			rmSync(alone, { recursive: true, force: true });
		}
	});
});

describe('a long record in parts', () => {
	const TREE = 'c'.repeat(40);
	const PASSES = [{ pass: 1, reviewer: 'm', effort: 'high', tree: TREE }];
	/** A finding as the record holds it, with an added command to make its line long. */
	const recorded = (id) => ({
		v: 1,
		type: 'finding',
		rev: 1,
		id: String(id),
		pass: 1,
		label: 'improvement',
		class: id % 7 === 0 ? 'missing-test' : 'logic',
		file: 'scripts/a.mjs',
		lines: String(id),
		disposition: 'valid',
		...(id % 7 === 0
			? {}
			: {
					decision: 'check-added',
					added: { command: `node --test x ${'y'.repeat(250)}` },
					proof: null,
				}),
		summary: 'prose',
		at: '2030-01-01T00:00:00.000Z',
	});
	const stateOf = (count) => ({
		passes: PASSES,
		findings: new Map(Array.from({ length: count }, (_, i) => [String(i + 1), recorded(i + 1)])),
	});
	const body = (block) =>
		`## Summary\n\nWhy.\n\n## Review\n\nPasses.\n\n${block}\n\n## Test plan\n\nRan.\n`;
	const files = (parts) => parts.map((text, i) => ({ name: `part-${i + 1}.md`, text }));
	const header = (over = {}) =>
		JSON.stringify({
			format: FENCE,
			version: BLOCK_VERSION,
			passes: PASSES,
			findings: 2,
			missing_tests: 0,
			parts: 2,
			digest: bound(line(1), line(2)),
			...over,
		});
	const line = (id, over = {}) =>
		JSON.stringify({
			id: String(id),
			pass: 1,
			label: 'blocker',
			class: 'logic',
			file: 'a.mjs',
			lines: '4',
			disposition: 'valid',
			decision: 'open',
			...over,
		});
	const part = (k, of, ...lines) =>
		[
			`\`\`\`${PART_FENCE}`,
			JSON.stringify({ format: PART_FENCE, version: 1, part: k, of }),
			...lines,
			'```',
		].join('\n');
	const headerBody = (over) => body(`\`\`\`${FENCE}\n${header(over)}\n\`\`\``);
	const GOOD_PARTS = [part(1, 2, line(1)), part(2, 2, line(2))];

	it('splits the findings into parts within the budget, whole lines, and joins back to the same record', () => {
		const state = stateOf(40);
		const whole = renderBlock(state).block;
		const split = renderParts(state, 2_000);
		assert.equal(split.reason, undefined, split.reason);
		assert.ok(split.parts.length > 3, `${split.parts.length} parts`);
		for (const text of split.parts) assert.ok(text.length <= 2_000, `a part of ${text.length}`);
		const headerLine = JSON.parse(split.block.split('\n')[1]);
		assert.equal(headerLine.parts, split.parts.length);
		assert.deepEqual(
			[headerLine.findings, headerLine.missing_tests],
			[JSON.parse(whole.split('\n')[1]).findings, JSON.parse(whole.split('\n')[1]).missing_tests]
		);
		const lines = split.parts.flatMap((text) => text.split('\n').slice(2, -1));
		assert.deepEqual(lines, whole.split('\n').slice(2, -1), 'every finding once, in order, whole');
		for (const [index, text] of split.parts.entries())
			assert.deepEqual(parsePart(text), {
				part: index + 1,
				of: split.parts.length,
				lines: text.split('\n').slice(2, -1),
			});
		const checked = checkBodyParts(body(split.block), files(split.parts));
		assert.ok(checked.ok, checked.reason);
		assert.match(checked.reason, /35 findings, 5 missing tests, 0 open, in \d+ parts/);
	});

	it('renders one part with only its header for a record with no findings', () => {
		const split = renderParts(stateOf(0));
		assert.equal(split.parts.length, 1);
		assert.ok(checkBodyParts(body(split.block), files(split.parts)).ok);
	});

	it('writes the parts from the command line, warns of a block too long, and the files check', () => {
		const { root, git, call } = fixture();
		call('snapshot');
		const path = recordPath(git, root, 'work');
		const lines = [
			{ v: 1, type: 'pass', pass: 1, reviewer: 'm', effort: 'high', tree: TREE, at: 'x' },
		];
		for (let id = 1; id <= 300; id += 1) lines.push(recorded(id));
		writeFileSync(
			path,
			`${readFileSync(path, 'utf8')}${lines.map((l) => JSON.stringify(l)).join('\n')}\n`
		);
		const plain = call('render');
		assert.equal(plain.code, 0);
		assert.ok(plain.out.length > PART_BUDGET, `${plain.out.length}`);
		assert.match(plain.warn, /render it with --parts <dir>/);
		const out = spawnSync(process.execPath, [script, 'render'], {
			cwd: root,
			encoding: 'utf8',
			env: environment,
		});
		assert.equal(out.status, 0, out.stderr);
		assert.match(out.stderr, /more than a pull request body carries.*--parts <dir>/);
		const folder = join(root, 'out');
		mkdirSync(folder);
		writeFileSync(join(folder, 'part-9.md'), 'left by a longer render');
		const written = call('render', '--parts', folder);
		assert.equal(written.code, 0, written.out);
		assert.match(written.out, /removed part-9\.md/);
		assert.match(written.out, /post each part-<k>.md as its own comment/);
		const names = readdirSync(folder).sort();
		assert.deepEqual(names, ['body-block.md', 'part-1.md', 'part-2.md', 'part-3.md']);
		for (const name of names)
			assert.ok(readFileSync(join(folder, name), 'utf8').length <= PART_BUDGET, name);
		assert.equal(call('render').warn, plain.warn, 'plain render is unchanged');
		const bodyFile = join(folder, 'body.md');
		writeFileSync(bodyFile, body(readFileSync(join(folder, 'body-block.md'), 'utf8')));
		const partArgs = ['part-1.md', 'part-2.md', 'part-3.md'].flatMap((n) => [
			'--part-file',
			join(folder, n),
		]);
		const checked = call('check-body', '--body-file', bodyFile, ...partArgs);
		assert.equal(checked.code, 0, checked.out);
		assert.match(checked.out, /258 findings, 42 missing tests.*in 3 parts/);
		const short = call('check-body', '--body-file', bodyFile, ...partArgs.slice(0, 4));
		assert.equal(short.code, REFUSED);
		assert.match(short.out, /part 3 is not given: pass each part's file with --part-file/);
		const none = call('check-body', '--body-file', bodyFile);
		assert.equal(none.code, REFUSED);
		assert.match(none.out, /"parts":3: .*pass each part's file with --part-file/);
	});

	it('loads findings-parts.mjs through main, and run alone refuses the options that need it', async () => {
		const readInput = (name) => ({ b: headerBody(), p1: GOOD_PARTS[0], p2: GOOD_PARTS[1] })[name];
		const argv = ['check-body', '--body-file', 'b', '--part-file', 'p1', '--part-file', 'p2'];
		const loaded = await main(argv, { readInput });
		assert.equal(loaded.code, 0, loaded.out);
		assert.match(loaded.out, /in 2 parts/);
		assert.equal(run(argv, { readInput }).code, USAGE_ERROR);
		const { git, root } = fixture();
		const bare = run(['render', '--parts', join(root, 'out')], { git, root, readInput });
		assert.equal(bare.code, USAGE_ERROR);
		assert.match(bare.out, /run it through main\(\)/);
	});

	it('takes a header with parts and its part files', () => {
		const checked = checkBodyParts(headerBody(), files(GOOD_PARTS));
		assert.ok(checked.ok, checked.reason);
		assert.ok(checkBodyParts(headerBody(), files([...GOOD_PARTS].reverse())).ok, 'in any order');
		assert.ok(
			checkBodyParts(headerBody({ parts: 1 }), files([part(1, 1, line(1), '', line(2))])).ok
		);
	});

	const refusals = [
		[
			'no part files',
			headerBody(),
			undefined,
			/"parts":2: .*pass each part's file with --part-file/,
		],
		['a part missing', headerBody(), [GOOD_PARTS[0]], /part 2 is not given/],
		[
			'two parts missing',
			headerBody({ parts: 3 }),
			[part(1, 3, line(1), line(2))],
			/parts 2, 3 are not given/,
		],
		[
			'a part twice',
			headerBody(),
			[...GOOD_PARTS, GOOD_PARTS[1]],
			/part 2 of 2 is given twice, in part-2\.md and part-3\.md/,
		],
		[
			'of disagreeing with the header',
			headerBody(),
			[part(1, 3, line(1)), part(2, 3, line(2))],
			/part-1\.md is part 1 of 3, but the header has "parts":2/,
		],
		[
			'a file that is no part',
			headerBody(),
			[GOOD_PARTS[0], 'just text'],
			/part-2\.md holds no afd-findings-part block/,
		],
		[
			'a part opened loosely',
			headerBody(),
			[
				GOOD_PARTS[0],
				`~~~${PART_FENCE}\n{"format":"${PART_FENCE}","version":1,"part":2,"of":2}\n${line(2)}\n~~~`,
			],
			/part-2\.md is not a part that parses: its block opens with "~~~afd-findings-part"/,
		],
		[
			'a part not closed',
			headerBody(),
			[GOOD_PARTS[0], GOOD_PARTS[1].slice(0, -4)],
			/its block is not closed/,
		],
		[
			'a part with prose',
			headerBody(),
			[GOOD_PARTS[0], `Part two.\n\n${GOOD_PARTS[1]}`],
			/holds more than its block/,
		],
		[
			'two blocks in one part',
			headerBody(),
			[`${GOOD_PARTS[0]}\n${GOOD_PARTS[1]}`],
			/holds 2 afd-findings-part blocks/,
		],
		[
			'a part header not JSON',
			headerBody(),
			[GOOD_PARTS[0], `\`\`\`${PART_FENCE}\n{part 2\n\`\`\``],
			/its first line is not JSON/,
		],
		[
			'a part of version 2',
			headerBody(),
			[GOOD_PARTS[0], GOOD_PARTS[1].replace('"version":1', '"version":2')],
			/it is version 2; this script reads version 1/,
		],
		[
			'a part past its of',
			headerBody(),
			[GOOD_PARTS[0], part(3, 2, line(2))],
			/part no more than of/,
		],
		[
			'a part header with an unknown key',
			headerBody(),
			[GOOD_PARTS[0], GOOD_PARTS[1].replace('"of":2', '"of":2,"extra":1')],
			/unknown keys: extra/,
		],
		[
			'counts the parts disagree with',
			headerBody({ findings: 3 }),
			GOOD_PARTS,
			/joined from its 2 parts: the header counts 3 findings/,
		],
		[
			'an id in two parts',
			headerBody({ digest: bound(line(1), line(1)) }),
			[part(1, 2, line(1)), part(2, 2, line(1))],
			/joined from its 2 parts: finding 1 appears twice/,
		],
		[
			'a finding that does not parse',
			headerBody({ digest: bound(line(1), line(2, { class: 'bug' })) }),
			[part(1, 2, line(1)), part(2, 2, line(2, { class: 'bug' }))],
			/joined from its 2 parts: finding 2's class must be one of/,
		],
		[
			'a pass the header lacks',
			headerBody({ digest: bound(line(1), line(2, { pass: 2 })) }),
			[part(1, 2, line(1)), part(2, 2, line(2, { pass: 2 }))],
			/names pass 2, which the header lacks/,
		],
		[
			'findings in the header block itself',
			body(`\`\`\`${FENCE}\n${header()}\n${line(1)}\n\`\`\``),
			GOOD_PARTS,
			/a header with parts holds no findings/,
		],
		[
			'parts that are not a count',
			headerBody({ parts: 0 }),
			GOOD_PARTS,
			/parts is the number of parts/,
		],
		['parts as text', headerBody({ parts: '2' }), GOOD_PARTS, /parts is the number of parts/],
		[
			'finding 1: a part edited after render',
			headerBody(),
			[GOOD_PARTS[0], part(2, 2, line(2, { decision: 'deferred', issue: 9 }))],
			/the findings its 2 parts hold do not match the header's digest: a part was edited after render/,
		],
		[
			'finding 1: a header with parts and no digest',
			headerBody({ digest: undefined }),
			GOOD_PARTS,
			/a header with parts has the digest of its parts' findings/,
		],
		[
			'finding 1: a digest that is not one',
			headerBody({ digest: bound(line(1), line(2)).replace('sha256:', 'md5:') }),
			GOOD_PARTS,
			/a header with parts has the digest of its parts' findings/,
		],
		[
			'finding 1: a digest without parts',
			body(`\`\`\`${FENCE}\n${header({ parts: undefined, findings: 1 })}\n${line(1)}\n\`\`\``),
			GOOD_PARTS,
			/one without parts has none/,
		],
		[
			'finding 8: a part closed with four backticks',
			headerBody(),
			[GOOD_PARTS[0], `${GOOD_PARTS[1].slice(0, -3)}\`\`\`\``],
			/part-2\.md is not a part that parses: its block closes with "````": close it with exactly ```/,
		],
		[
			'finding 8: an empty part block',
			headerBody(),
			[GOOD_PARTS[0], `\`\`\`${PART_FENCE}\n\n\`\`\``],
			/part-2\.md is not a part that parses: its block is empty: its first line is the part's header/,
		],
		[
			'finding 8: a part header of another format',
			headerBody(),
			[GOOD_PARTS[0], GOOD_PARTS[1].replace(`"format":"${PART_FENCE}"`, `"format":"${FENCE}"`)],
			/part-2\.md is not a part that parses: its first line is the part's header, with "format":"afd-findings-part"/,
		],
		[
			'part files for a header without parts',
			body(
				`\`\`\`${FENCE}\n${header({ parts: undefined, digest: undefined, findings: 1 })}\n${line(1)}\n\`\`\``
			),
			GOOD_PARTS,
			/has no "parts", so it takes no part files/,
		],
	];
	for (const [name, text, parts, reason] of refusals)
		it(`refuses ${name}`, () => {
			const result = parts ? checkBodyParts(text, files(parts)) : checkBody(text);
			assert.equal(result.ok, false);
			assert.match(result.reason, reason);
		});

	it("finding 3: the lane's body_check refuses a parts header without --part-file and accepts it with its part files", () => {
		const toml = readFileSync(join(dirname(script), '..', 'botcore.toml'), 'utf8');
		const argv = [.../^body_check = \[([\s\S]*?)\]/m.exec(toml)[1].matchAll(/"([^"]*)"/g)].map(
			(m) => m[1]
		);
		assert.deepEqual(argv, [
			'node',
			'scripts/findings.mjs',
			'check-body',
			'--body-file',
			'{body_file}',
		]);
		const directory = realpathSync(mkdtempSync(join(tmpdir(), 'afd-findings-lane-')));
		temporary.push(directory);
		const file = join(directory, 'body.md');
		const rendered = renderParts(stateOf(30), 4_000);
		writeFileSync(file, body(rendered.block));
		const partFiles = rendered.parts.map((part, index) => {
			const partPath = join(directory, `part-${index + 1}.md`);
			writeFileSync(partPath, `${part}\n`);
			return partPath;
		});
		const lane = spawnSync(
			process.execPath,
			[script, ...argv.slice(2).map((a) => a.replace('{body_file}', file))],
			{ encoding: 'utf8', env: environment }
		);
		assert.equal(lane.status, REFUSED, lane.stderr);
		assert.match(lane.stderr, /pass each part's file with --part-file.*part_files/);
		const laneWithParts = spawnSync(
			process.execPath,
			[
				script,
				...argv.slice(2).map((a) => a.replace('{body_file}', file)),
				...partFiles.flatMap((partPath) => ['--part-file', partPath]),
			],
			{ encoding: 'utf8', env: environment }
		);
		assert.equal(laneWithParts.status, 0, laneWithParts.stderr);
		const unknown = run(['check-body', '--body-file', 'b', '--parts-from', 'comments'], {
			readInput: () => headerBody(),
		});
		assert.equal(unknown.code, USAGE_ERROR, 'no --parts-from: the lane passes the part files');
	});

	it('finding 1: a part edited after render is refused', () => {
		// Two renders that differ only in one finding's class have different headers, and the old
		// part does not pass under the new header, nor an edited part under its own.
		const state = stateOf(30);
		const before = renderParts(state, 4_000);
		const changed = stateOf(30);
		changed.findings.set('3', { ...recorded(3), class: 'contract' });
		const after = renderParts(changed, 4_000);
		assert.equal(before.parts.length, after.parts.length);
		assert.notEqual(before.block, after.block, 'the header binds the findings');
		assert.ok(checkBodyParts(body(after.block), files(after.parts)).ok);
		const stale = checkBodyParts(
			body(after.block),
			files([before.parts[0], ...after.parts.slice(1)])
		);
		assert.equal(stale.ok, false);
		assert.match(stale.reason, /do not match the header's digest/);
		const edited = after.parts[0].replace('"lines":"1",', '"lines":"7",');
		assert.notEqual(edited, after.parts[0]);
		const forged = checkBodyParts(body(after.block), files([edited, ...after.parts.slice(1)]));
		assert.equal(forged.ok, false);
		assert.match(forged.reason, /a part was edited after render, or is of another render/);
		const header = JSON.parse(after.block.split('\n')[1]);
		const lines = after.parts.flatMap((text) => text.split('\n').slice(2, -1));
		assert.equal(header.digest, bound(...lines), 'over the lines as the parts hold them, in order');
	});

	it('finding 4: render --parts refuses an oversized header', () => {
		const passes = Array.from({ length: 700 }, (_, i) => ({
			pass: i + 1,
			reviewer: 'Some Reviewer Model',
			effort: 'high',
			tree: TREE,
		}));
		const rendered = renderParts({ passes, findings: new Map() });
		assert.match(
			rendered.reason ?? '',
			/the body's block, its header alone, is \d+ characters, more than the 60000 a body carries/
		);
		const { root, git, call } = fixture();
		call('snapshot');
		const path = recordPath(git, root, 'work');
		const added = passes.map((pass) => ({ v: 1, type: 'pass', ...pass, at: 'x' }));
		writeFileSync(
			path,
			`${readFileSync(path, 'utf8')}${added.map((l) => JSON.stringify(l)).join('\n')}\n`
		);
		const folder = join(root, 'out');
		const written = call('render', '--parts', folder);
		assert.equal(written.code, REFUSED, written.out);
		assert.match(written.out, /its header alone/);
		assert.equal(existsSync(folder), false, 'nothing is written');
	});

	it("finding 4b: check-body refuses a body over GitHub's limit", () => {
		const long = body(`Notes ${'x'.repeat(66_000)}`);
		const result = run(['check-body', '--body-file', 'b'], { readInput: () => long });
		assert.equal(result.code, REFUSED, result.out);
		assert.match(
			result.out,
			/b is \d+ characters, and GitHub takes no body or comment over 65536: render the block with --parts <dir>/
		);
		const part = run(['check-body', '--body-file', 'b', '--part-file', 'p'], {
			readInput: (name) => (name === 'b' ? headerBody() : long),
			parts: partsModule,
		});
		assert.equal(part.code, REFUSED, part.out);
		assert.match(part.out, /p is \d+ characters/);
	});
});

describe('parts on GitHub, as ci-ok reads them', () => {
	const TREE = 'd'.repeat(40);
	const AFTER = '2026-12-02T10:00:00Z';
	const env = { GITHUB_REPOSITORY: 'lushly-dev/afd', GITHUB_TOKEN: 'tok' };
	const line = (id) =>
		JSON.stringify({
			id: String(id),
			pass: 1,
			label: 'blocker',
			class: 'logic',
			file: 'a.mjs',
			lines: '4',
			disposition: 'valid',
			decision: 'open',
		});
	const headerOf = (digest) =>
		JSON.stringify({
			format: FENCE,
			version: BLOCK_VERSION,
			passes: [{ pass: 1, reviewer: 'm', effort: 'high', tree: TREE }],
			findings: 2,
			missing_tests: 0,
			parts: 2,
			digest,
		});
	const HEADER = headerOf(bound(line(1), line(2)));
	const bodyOf = (header) => `## Review\n\nTwo passes.\n\n\`\`\`${FENCE}\n${header}\n\`\`\`\n`;
	const BODY = bodyOf(HEADER);
	const part = (k, of = 2, id = k) =>
		[
			`\`\`\`${PART_FENCE}`,
			JSON.stringify({ format: PART_FENCE, version: 1, part: k, of }),
			line(id),
			'```',
		].join('\n');
	let next = 1;
	const comment = (body, login = 'author') => {
		const id = next++;
		return {
			id,
			html_url: `https://github.com/lushly-dev/afd/pull/7#issuecomment-${id}`,
			user: { login },
			body,
		};
	};
	const chatter = (count) => Array.from({ length: count }, (_, i) => comment(`Note ${i}.`));
	/** GitHub with one pull request, #7, and its comments a page of 100 at a time. */
	const github =
		(comments, { body = BODY, user = { login: 'author' } } = {}, asked = []) =>
		async (url) => {
			asked.push(url);
			const listed = /\/issues\/7\/comments\?per_page=(\d+)&page=(\d+)$/.exec(url);
			if (listed) {
				const [size, page] = [Number(listed[1]), Number(listed[2])];
				return Response.json(comments.slice((page - 1) * size, page * size));
			}
			if (/\/pulls\/7$/.test(url))
				return Response.json({ number: 7, body, created_at: AFTER, user });
			return new Response('Not Found', { status: 404 });
		};
	const check = (comments, pull, asked) =>
		checkPullRequestBody(
			{ 'pull-request': '7' },
			{ env, fetchImpl: github(comments, pull, asked) }
		);

	it("joins the author's parts across pages of comments, passing over other comments", async () => {
		const asked = [];
		const comments = [comment(part(1)), ...chatter(150), comment(part(2)), ...chatter(48)];
		const result = await check(comments, undefined, asked);
		assert.equal(result.code, 0, result.out);
		assert.match(result.out, /pull request #7: the Review block parses: .*2 findings.*in 2 parts/);
		assert.deepEqual(
			asked.filter((url) => url.includes('/comments')),
			[1, 2, 3].map(
				(page) =>
					`https://api.github.com/repos/lushly-dev/afd/issues/7/comments?per_page=100&page=${page}`
			)
		);
	});

	it('reads no comments for a body without parts', async () => {
		const asked = [];
		const plain = `## Review\n\n\`\`\`${FENCE}\n${HEADER.replace(/,"parts":2,"digest":"[^"]+"/, '').replace('"findings":2', '"findings":0')}\n\`\`\`\n`;
		const result = await check([comment(part(1))], { body: plain }, asked);
		assert.equal(result.code, 0, result.out);
		assert.deepEqual(asked, ['https://api.github.com/repos/lushly-dev/afd/pulls/7']);
	});

	const refusals = [
		[
			'a part missing',
			() => [comment(part(1))],
			/part 2 is not among the pull request author's comments: post each part-<k>.md as its own comment/,
		],
		[
			'a part posted by someone else, which does not count',
			() => [comment(part(1)), comment(part(2), 'someone')],
			/part 2 is not among the pull request author's comments/,
		],
		[
			'a part posted twice',
			() => [comment(part(1)), comment(part(2)), comment(part(2))],
			/part 2 of 2 is posted twice, in comment \S+issuecomment-(\d+) and comment \S+: delete the older one, comment \S+issuecomment-\1$/m,
		],
		[
			'of disagreeing with the header',
			() => [comment(part(1, 3)), comment(part(2))],
			/is part 1 of 3, but the header has "parts":2/,
		],
		[
			'a part that does not parse',
			() => [comment(part(1)), comment(`${part(2)}\nThanks!`)],
			/issuecomment-\d+ is not a part that parses: it holds more than its block/,
		],
		[
			'finding 1: a part of another render, or edited',
			() => [comment(part(1)), comment(part(2, 2, 1))],
			/do not match the header's digest: a part was edited after render, or is of another render\. Edit each part comment back to the part files/,
		],
	];
	for (const [name, comments, reason] of refusals)
		it(`refuses ${name}`, async () => {
			const result = await check(comments());
			assert.equal(result.code, REFUSED, result.out);
			assert.match(result.out, reason);
			assert.match(result.out, /pull request #7: /);
		});

	it('refuses a joined record that does not parse, its digest matching', async () => {
		const twice = bodyOf(headerOf(bound(line(1), line(1))));
		const result = await check([comment(part(1)), comment(part(2, 2, 1))], { body: twice });
		assert.equal(result.code, REFUSED, result.out);
		assert.match(result.out, /joined from its 2 parts: finding 1 appears twice/);
	});

	it("a foreign author's part cannot stand in for the author's or forge a duplicate", async () => {
		const forged = await check([
			comment(part(1)),
			comment(part(2)),
			comment(part(2, 2, 1), 'someone'),
		]);
		assert.equal(forged.code, 0, forged.out);
	});

	it('fails, never passes, when the comments or the author cannot be read', async () => {
		const failing = async (url) =>
			url.includes('/comments')
				? new Response('boom', { status: 502 })
				: Response.json({ number: 7, body: BODY, created_at: AFTER, user: { login: 'author' } });
		const unread = await checkPullRequestBody({ 'pull-request': '7' }, { env, fetchImpl: failing });
		assert.equal(unread.code, 1);
		assert.match(unread.out, /502/);
		const anonymous = await check([comment(part(1)), comment(part(2))], { user: null });
		assert.equal(anonymous.code, 1);
		assert.match(anonymous.out, /no user\.login/);
	});

	it('refuses --part-file beside --pull-request', async () => {
		for (const extra of [['--part-file', 'p']]) {
			const result = await main(['check-body', '--pull-request', '7', ...extra], {
				env,
				fetchImpl: github([]),
			});
			assert.equal(result.code, USAGE_ERROR, result.out);
		}
	});
});
