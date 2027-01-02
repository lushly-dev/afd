import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { checkEnvironment } from './affected.mjs';
import {
	cleanHookEnvironment,
	decide,
	onlyDeletions,
	onlyFactoryRefs,
	runPrePushChecks,
} from './pre-push.mjs';
import {
	acceptRecord,
	buildRecord,
	CHECK,
	carryRecord,
	currentIdentity,
	MAX_AGE_MS,
	PARTIAL_SCHEMA,
	readRecord,
	recordPath,
	SCHEMA,
	writeRecord,
} from './verify-record.mjs';
import { checkExternalRecord, REFUSED } from './verify-record-check.mjs';
import { runPlan } from './verify-runs.mjs';
import { localTimeoutRun, readAttempt, retryFiles, TIMEOUT_EXIT } from './verify-timeouts.mjs';
import TimeoutReporter from './verify-timeouts-reporter.mjs';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const ZERO = '0'.repeat(40);
const identity = { head: HEAD, tree: 'c'.repeat(40), base: 'd'.repeat(40), clean: true };
const passing = [
	{ name: CHECK, ok: true },
	{ name: 'rust.yml: cargo test', ok: true },
];
const NOW = Date.parse('2030-01-02T00:00:00Z');
const push = (sha = HEAD, ref = 'refs/heads/feat/x') => `${ref} ${sha} ${ref} ${OTHER}\n`;
const recordFor = (over = {}) =>
	buildRecord({
		before: identity,
		after: identity,
		results: passing,
		scope: 'affected',
		defaultBase: true,
		now: NOW - 1000,
		...over,
	}).record;

describe('buildRecord', () => {
	it('records a full pass on a clean checkout against the default base', () => {
		const record = recordFor();
		assert.equal(record.schema, SCHEMA);
		assert.equal(record.head, HEAD);
		assert.equal(record.tree, identity.tree);
		assert.equal(record.base, identity.base);
		assert.equal(record.finishedAt, new Date(NOW - 1000).toISOString());
	});

	it('keeps which steps passed only on their retry (lushly-dev/afd#3313)', () => {
		const record = recordFor({
			results: [
				{ name: CHECK, ok: true, seconds: 40 },
				{ name: 'loam.yml: pnpm test', ok: true, seconds: 12, retried: 'passed' },
			],
		});
		assert.deepEqual(record.results, [
			{ name: CHECK, ok: true },
			{ name: 'loam.yml: pnpm test', ok: true, retried: 'passed' },
		]);
		// A clean pass names no retry at all.
		assert.deepEqual(recordFor().results, passing);
	});

	const refusals = [
		[{ defaultBase: false }, /base other than the default/],
		[{ before: { ...identity, clean: false } }, /uncommitted changes when verify started/],
		[{ after: { ...identity, clean: false } }, /changed while verify ran/],
		[{ after: { ...identity, head: OTHER } }, /changed while verify ran/],
		[
			{ before: { ...identity, base: null }, after: { ...identity, base: null } },
			/no default base/,
		],
		[{ results: [{ name: 'rust.yml: cargo test', ok: true }] }, /skipped pnpm check/],
		[
			{
				results: [
					{ name: CHECK, ok: true },
					{ name: 'x', ok: false },
				],
			},
			/step failed/,
		],
	];
	for (const [over, reason] of refusals)
		it(`writes nothing when ${reason.source}`, () => {
			const built = buildRecord({
				before: identity,
				after: identity,
				results: passing,
				scope: 'affected',
				defaultBase: true,
				...over,
			});
			assert.equal(built.record, undefined);
			assert.match(built.reason, reason);
		});
});

describe('acceptRecord', () => {
	const accept = (over = {}) =>
		acceptRecord({ record: recordFor(), identity, updates: push(), now: NOW, ...over });

	it('accepts a current record for the pushed, checked-out commit', () => {
		assert.deepEqual(accept().accepted, true);
		// Deleting a remote branch alongside pushes no other commit.
		assert.equal(accept({ updates: push() + push(ZERO, 'refs/heads/old') }).accepted, true);
	});

	it('accepts a pass with a retried step and says which one passed only on its retry', () => {
		const record = recordFor({
			results: [
				{ name: CHECK, ok: true },
				{ name: 'loam.yml: pnpm test', ok: true, retried: 'passed' },
			],
		});
		const result = accept({ record });
		assert.equal(result.accepted, true);
		assert.match(result.reason, /; loam\.yml: pnpm test passed only on its retry$/);
		assert.doesNotMatch(accept().reason, /retry/);
		const two = recordFor({
			results: [
				{ name: CHECK, ok: true, retried: 'passed' },
				{ name: 'loam.yml: pnpm test', ok: true, retried: 'passed' },
			],
		});
		assert.match(
			accept({ record: two }).reason,
			/; check \(ci\.yml\), loam\.yml: pnpm test passed only on their retries$/
		);
	});

	const rejections = [
		[{ updates: '' }, /no ref being pushed/],
		[{ updates: push(OTHER) }, /not the checked-out commit/],
		[{ updates: push() + push(OTHER, 'refs/heads/other') }, /not the checked-out commit/],
		[{ record: null }, /no verify record/],
		[{ record: { ...recordFor(), schema: 0 } }, /another schema/],
		[{ record: { ...recordFor(), head: OTHER } }, /another commit/],
		[{ record: { ...recordFor(), tree: OTHER } }, /another tree/],
		[{ identity: { ...identity, clean: false } }, /uncommitted changes/],
		[{ identity: { ...identity, base: OTHER } }, /merge base with origin\/main moved/],
		[{ now: NOW + MAX_AGE_MS }, /over a day old/],
		[{ now: NOW - 60_000 }, /over a day old/],
		[
			{ record: { ...recordFor(), results: [{ name: 'x', ok: true }] } },
			/does not cover pnpm check/,
		],
		[
			{
				record: {
					...recordFor(),
					results: [
						{ name: CHECK, ok: true },
						{ name: 'x', ok: false },
					],
				},
			},
			/has a failure/,
		],
	];
	for (const [over, reason] of rejections)
		it(`runs the checks when ${reason.source}`, () => {
			const result = accept(over);
			assert.equal(result.accepted, false);
			assert.match(result.reason, reason);
		});
});

describe('carryRecord', () => {
	const folded = { ...identity, head: OTHER };
	it('restates a record for a commit with the same tree and base, which pre-push accepts', () => {
		const carried = carryRecord(recordFor(), { from: identity, to: folded });
		assert.equal(carried.head, OTHER);
		assert.equal(carried.carriedFrom, HEAD);
		assert.equal(carried.finishedAt, recordFor().finishedAt);
		assert.equal(
			acceptRecord({ record: carried, identity: folded, updates: push(OTHER), now: NOW }).accepted,
			true
		);
		const again = carryRecord(carried, { from: folded, to: { ...identity, head: 'e'.repeat(40) } });
		assert.equal(again.carriedFrom, HEAD, 'names the commit verify ran on');
	});
	const refusals = [
		['no record', { record: null }],
		['another schema', { record: { ...recordFor(), schema: SCHEMA + 1 } }],
		["another commit's record", { from: { ...identity, head: 'e'.repeat(40) } }],
		['a record of another tree', { record: { ...recordFor(), tree: OTHER } }],
		['a record against another base', { record: { ...recordFor(), base: OTHER } }],
		['a new commit with another tree', { to: { ...folded, tree: OTHER } }],
		['a new commit on another base', { to: { ...folded, base: OTHER } }],
		['a new commit with no base', { to: { ...folded, base: null } }],
		['an unclean checkout after', { to: { ...folded, clean: false } }],
		['an unclean checkout before', { from: { ...identity, clean: false } }],
	];
	for (const [what, over] of refusals)
		it(`carries nothing for ${what}`, () => {
			const { record = recordFor(), from = identity, to = folded } = over;
			assert.equal(carryRecord('record' in over ? over.record : record, { from, to }), null);
		});
});

describe('in a repository', () => {
	const repo = () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'afd-verify-record-')));
		const git = (args) =>
			execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], {
				cwd: root,
				encoding: 'utf8',
			});
		git(['init', '-q', '-b', 'main']);
		writeFileSync(join(root, 'a.txt'), 'a\n');
		git(['add', '.']);
		git(['commit', '-q', '-m', 'a']);
		git(['branch', 'origin/main']);
		git(['checkout', '-q', '-b', 'feat']);
		writeFileSync(join(root, 'b.txt'), 'b\n');
		git(['add', '.']);
		git(['commit', '-q', '-m', 'b']);
		return { root, git };
	};

	it('identifies the commit, tree, merge base and cleanliness', (t) => {
		const { root, git } = repo();
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const current = currentIdentity(git);
		assert.equal(current.head, git(['rev-parse', 'HEAD']).trim());
		assert.equal(current.base, git(['rev-parse', 'main']).trim());
		assert.equal(current.clean, true);
		writeFileSync(join(root, 'c.txt'), 'untracked\n');
		assert.equal(currentIdentity(git).clean, false);
	});

	it('keeps the record in the git directory, where it cannot be committed', (t) => {
		const { root, git } = repo();
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const path = recordPath(git, root);
		assert.equal(path, resolve(root, '.git', 'afd-verify-record.json'));
		writeRecord(path, recordFor());
		assert.deepEqual(readRecord(path), recordFor());
		assert.equal(currentIdentity(git).clean, true);
	});

	it('finds the record of the checkout git runs in, not of the root it is given (#2659)', (t) => {
		const here = repo();
		const there = repo();
		t.after(() => {
			rmSync(here.root, { recursive: true, force: true });
			rmSync(there.root, { recursive: true, force: true });
		});
		const expected = join(there.root, '.git', 'afd-verify-record.json');
		assert.equal(recordPath(there.git, here.root), expected);
		const current = currentIdentity(there.git);
		let read = null;
		decide({
			updates: push(current.head),
			git: there.git,
			read: (path) => {
				read = path;
				return null;
			},
			now: NOW,
		});
		assert.equal(read, expected);
	});

	it('pre-push accepts a record verify would write, and nothing for another commit', (t) => {
		const { root, git } = repo();
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const current = currentIdentity(git);
		const record = buildRecord({
			before: current,
			after: current,
			results: passing,
			scope: 'affected',
			defaultBase: true,
			now: NOW,
		}).record;
		const read = () => record;
		assert.equal(decide({ updates: push(current.head), git, read, now: NOW }).accepted, true);
		assert.equal(decide({ updates: push(OTHER), git, read, now: NOW }).accepted, false);
		const broken = decide({
			updates: push(current.head),
			git,
			read: () => {
				throw new Error('bad JSON');
			},
			now: NOW,
		});
		assert.equal(broken.accepted, false);
		assert.match(broken.reason, /could not be read: bad JSON/);
	});

	it('pre-push accepts a push of only factory lane refs, without a record', () => {
		const queue = 'refs/factory/queue/lush/fleet-1';
		const git = () => {
			throw new Error('git must not run for a factory ref');
		};
		const read = () => null;
		const handOff = decide({ updates: push(OTHER, queue), git, read, now: NOW });
		assert.equal(handOff.accepted, true);
		assert.match(handOff.reason, /factory lane refs/);
		assert.equal(onlyFactoryRefs(push(OTHER, 'refs/factory/hosts/air')), true);
		assert.equal(onlyFactoryRefs(push(OTHER, 'refs/factory/other/x')), false);
		assert.equal(onlyFactoryRefs(`${queue} ${ZERO} ${queue} ${OTHER}\n`), true); // a deletion
		assert.equal(onlyFactoryRefs(push(OTHER, queue) + push(OTHER)), false); // with a branch
		assert.equal(onlyFactoryRefs(push(OTHER, 'refs/factory/queue/')), false);
		assert.equal(onlyFactoryRefs(push(OTHER, 'refs/heads/factory/queue/x')), false);
		assert.equal(onlyFactoryRefs(''), false);
		assert.equal(decide({ updates: push(OTHER), git, read, now: NOW }).accepted, false);
	});

	it('pre-push accepts a push of only ref deletions, without a record (#4819)', () => {
		const del = (ref = 'refs/heads/t3/old', zero = ZERO) => `(delete) ${zero} ${ref} ${OTHER}\n`;
		const git = () => {
			throw new Error('git must not run for a deletion-only push');
		};
		const read = () => null;
		const single = decide({ updates: del(), git, read, now: NOW });
		assert.equal(single.accepted, true);
		assert.match(single.reason, /ref deletions/);
		const multiple = decide({
			updates: del('refs/heads/a') + del('refs/heads/b'),
			git,
			read,
			now: NOW,
		});
		assert.equal(multiple.accepted, true);
		// SHA-256 repositories use 64 zeros for deletions.
		assert.equal(onlyDeletions(del('refs/heads/sha256', '0'.repeat(64))), true);
		// A deletion mixed with a real branch push still requires a verify record.
		assert.equal(onlyDeletions(del() + push(OTHER)), false);
		assert.equal(decide({ updates: del() + push(OTHER), git, read, now: NOW }).accepted, false);
		// Short zeros, non-zero SHAs, malformed lines, and empty input are not deletions.
		assert.equal(onlyDeletions(`(delete) 0 refs/heads/x ${OTHER}\n`), false);
		assert.equal(onlyDeletions(push(OTHER)), false);
		assert.equal(onlyDeletions(`${del()}malformed line\n`), false);
		assert.equal(onlyDeletions(''), false);
	});

	it('pre-push strips GIT_* hook variables before running pre-push-checks so suites cannot write to a decoy repo (#2257)', (t) => {
		const cleaned = cleanHookEnvironment({
			PATH: '/usr/bin',
			GIT_DIR: '/decoy/.git',
			GIT_INDEX_FILE: '/decoy/.git/index',
			Git_Work_Tree: '/decoy',
			CUSTOM_FLAG: '1',
		});
		assert.deepEqual(cleaned, { PATH: '/usr/bin', CUSTOM_FLAG: '1' });

		// Model a real git push hook: GIT_DIR and GIT_INDEX_FILE point at the repo running lefthook.
		const decoy = repo();
		t.after(() => rmSync(decoy.root, { recursive: true, force: true }));
		decoy.git(['config', 'user.name', 'Original Owner']);
		decoy.git(['config', 'user.email', 'owner@example.invalid']);

		// A check that creates its own temp repo without scrubbing GIT_* (the #2257 failure mode).
		const marker = join(decoy.root, 'probe-ran.txt');
		writeFileSync(
			join(decoy.root, 'probe-git.mjs'),
			[
				"import { execFileSync } from 'node:child_process';",
				"import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';",
				"import { tmpdir } from 'node:os';",
				"import { join } from 'node:path';",
				"const dir = mkdtempSync(join(tmpdir(), 'afd-pre-push-probe-'));",
				'try {',
				"  const run = (args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });",
				"  run(['init', '-q', '-b', 'main']);",
				"  run(['config', 'user.name', 'Test']);",
				"  run(['config', 'user.email', 'test@example.invalid']);",
				"  writeFileSync(join(dir, 'probe.txt'), 'probe\\n');",
				"  run(['add', '.']);",
				"  run(['commit', '-q', '-m', 'probe']);",
				`  writeFileSync(${JSON.stringify(marker)}, 'ran\\n');`,
				'} finally {',
				'  rmSync(dir, { recursive: true, force: true });',
				'}',
			].join('\n')
		);
		writeFileSync(
			join(decoy.root, 'lefthook.yml'),
			'pre-push-checks:\n  parallel: false\n  commands:\n    probe:\n      run: node probe-git.mjs\n'
		);
		decoy.git(['add', 'probe-git.mjs', 'lefthook.yml']);
		decoy.git(['commit', '-q', '-m', 'add pre-push probe']);
		const decoyHeadBefore = decoy.git(['rev-parse', 'HEAD']).trim();

		const decoyGitDir = join(decoy.root, '.git');
		const baseEnv = { ...process.env };
		delete baseEnv.LEFTHOOK;
		delete baseEnv.LEFTHOOK_SKIP;
		runPrePushChecks({
			cwd: decoy.root,
			env: {
				...baseEnv,
				GIT_DIR: decoyGitDir,
				GIT_INDEX_FILE: join(decoyGitDir, 'index'),
			},
			stdio: 'pipe',
		});

		assert.equal(existsSync(marker), true, 'probe command must have executed');
		assert.equal(decoy.git(['rev-parse', 'HEAD']).trim(), decoyHeadBefore);
		assert.equal(decoy.git(['config', '--local', 'user.name']).trim(), 'Original Owner');
		assert.equal(decoy.git(['config', '--local', 'user.email']).trim(), 'owner@example.invalid');
	});

	it('verify-record-check accepts a matching external record and refuses mismatches or bad JSON (#2923)', (t) => {
		const { root, git } = repo();
		const externalDir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-verify-ext-')));
		t.after(() => {
			rmSync(root, { recursive: true, force: true });
			rmSync(externalDir, { recursive: true, force: true });
		});
		const current = currentIdentity(git);
		const record = buildRecord({
			before: current,
			after: current,
			results: passing,
			scope: 'affected',
			defaultBase: true,
			now: NOW - 1000,
		}).record;
		const externalPath = join(externalDir, 'verify-record.json');
		writeRecord(externalPath, record);

		const ok = checkExternalRecord({
			recordPath: externalPath,
			worktree: root,
			updates: push(current.head),
			now: NOW,
		});
		assert.equal(ok.code, 0);
		assert.equal(ok.accepted, true);

		const wrongUpdate = checkExternalRecord({
			recordPath: externalPath,
			worktree: root,
			updates: push(OTHER),
			now: NOW,
		});
		assert.equal(wrongUpdate.code, REFUSED);
		assert.equal(wrongUpdate.accepted, false);

		const badRecordPath = join(externalDir, 'bad.json');
		writeFileSync(badRecordPath, '{not json');
		const bad = checkExternalRecord({
			recordPath: badRecordPath,
			worktree: root,
			updates: push(current.head),
			now: NOW,
		});
		assert.equal(bad.code, REFUSED);
		assert.equal(bad.accepted, false);
		assert.match(bad.reason, /could not be parsed/);
	});

	it('verify-record-check returns REFUSED (exit 3) on malformed results or carried fields (#6787)', (t) => {
		const { root, git } = repo();
		const externalDir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-verify-malformed-')));
		t.after(() => {
			rmSync(root, { recursive: true, force: true });
			rmSync(externalDir, { recursive: true, force: true });
		});
		const current = currentIdentity(git);
		const baseRecord = buildRecord({
			before: current,
			after: current,
			results: passing,
			scope: 'affected',
			defaultBase: true,
			now: NOW - 1000,
		}).record;
		const priorPath = join(externalDir, 'prior.json');
		writeRecord(priorPath, { ...baseRecord, head: current.base });

		const malformedResultsPath = join(externalDir, 'malformed-results.json');
		writeRecord(malformedResultsPath, { ...baseRecord, results: {} });
		const badResults = checkExternalRecord({
			recordPath: malformedResultsPath,
			worktree: root,
			updates: push(current.head),
			now: NOW,
		});
		assert.equal(badResults.code, REFUSED);
		assert.equal(badResults.accepted, false);
		assert.match(badResults.reason, /results/i);

		const nullResultPath = join(externalDir, 'null-result.json');
		writeRecord(nullResultPath, { ...baseRecord, results: [null] });
		const nullResult = checkExternalRecord({
			recordPath: nullResultPath,
			worktree: root,
			updates: push(current.head),
			now: NOW,
		});
		assert.equal(nullResult.code, REFUSED);
		assert.equal(nullResult.accepted, false);

		const malformedCarriedPath = join(externalDir, 'malformed-carried.json');
		writeRecord(malformedCarriedPath, {
			...baseRecord,
			schema: PARTIAL_SCHEMA,
			priorHead: current.base,
			moved: ['b.txt'],
			carried: [null],
		});
		const badCarried = checkExternalRecord({
			recordPath: malformedCarriedPath,
			priorPath,
			priorHead: current.base,
			worktree: root,
			updates: push(current.head),
			now: NOW,
		});
		assert.equal(badCarried.code, REFUSED);
		assert.equal(badCarried.accepted, false);
		assert.match(badCarried.reason, /carried/i);

		const readRustTrigger = () => ({ paths: ['packages/rust/**'], gates: new Map() });
		const validPartialPath = join(externalDir, 'valid-partial.json');
		writeRecord(validPartialPath, {
			...baseRecord,
			schema: PARTIAL_SCHEMA,
			results: [{ name: CHECK, ok: true }],
			priorHead: current.base,
			moved: ['b.txt'],
			carried: [{ name: 'rust.yml: cargo test', workflow: 'rust.yml' }],
		});
		const validCarry = checkExternalRecord({
			recordPath: validPartialPath,
			priorPath,
			priorHead: current.base,
			worktree: root,
			updates: push(current.head),
			readTriggerOf: readRustTrigger,
			now: NOW,
		});
		assert.equal(validCarry.code, 0, validCarry.reason);
		assert.equal(validCarry.accepted, true);

		const malformedPriorPath = join(externalDir, 'malformed-prior.json');
		writeRecord(malformedPriorPath, { ...baseRecord, head: current.base, results: {} });
		const badPrior = checkExternalRecord({
			recordPath: validPartialPath,
			priorPath: malformedPriorPath,
			priorHead: current.base,
			worktree: root,
			updates: push(current.head),
			readTriggerOf: readRustTrigger,
			now: NOW,
		});
		assert.equal(badPrior.code, REFUSED);
		assert.equal(badPrior.accepted, false);
		assert.match(badPrior.reason, /earlier pass has malformed results/);

		// CLI also exits 3 with valid JSON output instead of crashing with exit 1.
		const liveRecord = buildRecord({
			before: current,
			after: current,
			results: passing,
			scope: 'affected',
			defaultBase: true,
			now: Date.now() - 1000,
		}).record;
		const liveResultsPath = join(externalDir, 'live-malformed-results.json');
		writeRecord(liveResultsPath, { ...liveRecord, results: {} });
		const cliResults = spawnSync(
			process.execPath,
			[
				join(import.meta.dirname, 'verify-record-check.mjs'),
				'--record',
				liveResultsPath,
				'--worktree',
				root,
				'--updates',
				push(current.head),
			],
			{ encoding: 'utf8' }
		);
		assert.equal(cliResults.status, REFUSED, cliResults.stderr);
		const parsedResults = JSON.parse(cliResults.stdout);
		assert.equal(parsedResults.accepted, false);
		assert.match(parsedResults.reason, /results/i);

		const livePriorPath = join(externalDir, 'live-prior.json');
		writeRecord(livePriorPath, { ...liveRecord, head: current.base });
		const liveCarriedPath = join(externalDir, 'live-malformed-carried.json');
		writeRecord(liveCarriedPath, {
			...liveRecord,
			schema: PARTIAL_SCHEMA,
			priorHead: current.base,
			moved: ['b.txt'],
			carried: [null],
		});
		const cliCarried = spawnSync(
			process.execPath,
			[
				join(import.meta.dirname, 'verify-record-check.mjs'),
				'--record',
				liveCarriedPath,
				'--prior',
				livePriorPath,
				'--prior-head',
				current.base,
				'--worktree',
				root,
				'--updates',
				push(current.head),
			],
			{ encoding: 'utf8' }
		);
		assert.equal(cliCarried.status, REFUSED, cliCarried.stderr);
		const parsedCarried = JSON.parse(cliCarried.stdout);
		assert.equal(parsedCarried.accepted, false);
		assert.match(parsedCarried.reason, /carried/i);
	});

	it('verify-record-check refuses a schema 1 prior record that has a carried field (#6787)', (t) => {
		const { root, git } = repo();
		const externalDir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-verify-prior-carried-')));
		t.after(() => {
			rmSync(root, { recursive: true, force: true });
			rmSync(externalDir, { recursive: true, force: true });
		});
		const current = currentIdentity(git);
		const baseRecord = buildRecord({
			before: current,
			after: current,
			results: passing,
			scope: 'affected',
			defaultBase: true,
			now: NOW - 1000,
		}).record;
		const readRustTrigger = () => ({ paths: ['packages/rust/**'], gates: new Map() });
		const validPartialPath = join(externalDir, 'valid-partial.json');
		writeRecord(validPartialPath, {
			...baseRecord,
			schema: PARTIAL_SCHEMA,
			results: [{ name: CHECK, ok: true }],
			priorHead: current.base,
			moved: ['b.txt'],
			carried: [{ name: 'rust.yml: cargo test', workflow: 'rust.yml' }],
		});
		for (const carried of [[null], {}]) {
			const priorWithCarriedPath = join(externalDir, 'prior-with-carried.json');
			writeRecord(priorWithCarriedPath, { ...baseRecord, head: current.base, carried });
			const decision = checkExternalRecord({
				recordPath: validPartialPath,
				priorPath: priorWithCarriedPath,
				priorHead: current.base,
				worktree: root,
				updates: push(current.head),
				readTriggerOf: readRustTrigger,
				now: NOW,
			});
			assert.equal(decision.code, REFUSED);
			assert.equal(decision.accepted, false);
			assert.match(decision.reason, /without the schema/);
		}
	});
});

describe('local timeout recovery (#6570)', () => {
	const dir = resolve('packages/example');
	const file = join(dir, 'slow.test.ts');
	const timeout = {
		name: 'TestTimeoutError',
		message:
			'Test timed out in 5000ms.\nIf this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".',
	};
	const assertion = { ...timeout, name: 'AssertionError' };
	const row = (name, errors = []) => ({
		id: name,
		name,
		errors,
		state: errors.length ? 'failed' : 'passed',
		ms: errors.length ? 5012 : 18,
		limit: 5000,
	});
	const slow = row('suite > slow', [timeout]);
	const other = row('other');
	const result = (tests = [slow, other], path = file) => ({ dir, file: path, tests });
	const passed = result([row(slow.name), other]);

	it('finishes the plan before one whole-file run and keeps the timings on the pass', async () => {
		const order = [];
		const results = await runPlan({
			steps: [{ name: CHECK, group: 'check' }, { name: 'another suite' }],
			runs: { step() {}, retry() {} },
			execute(step) {
				order.push(step.name);
				if (step.group) return { timeoutFiles: [result()] };
			},
			retryTimeouts: (files) =>
				retryFiles(files, (first) => {
					order.push(first.file);
					return passed;
				}),
		});
		assert.deepEqual(order, [CHECK, 'another suite', file]);
		const record = recordFor({ results });
		assert.equal(record.results[0].retried, 'passed');
		assert.deepEqual(record.results[0].timeouts, [
			{ file, test: slow.name, firstMs: 5012, secondMs: 18 },
		]);
	});

	it('records the test failure and the recovered command separately for the gate collector', async () => {
		const steps = [];
		const retries = [];
		const runs = {
			step(_index, data) {
				steps.push(data);
			},
			retry(_index, data) {
				retries.push(data);
			},
		};
		await runPlan({
			steps: [{ name: CHECK, group: 'check' }],
			runs,
			execute: () => ({
				timeoutFiles: [result()],
				commands: [
					['test', 'passed', 1],
					['lint', 'passed', 1],
				],
			}),
			retryTimeouts: () => retryFiles([result()], () => passed),
		});
		assert.deepEqual(steps[0].group.commands, [
			['test', 'failed', 1],
			['lint', 'passed', 1],
		]);
		assert.deepEqual(retries[0].group.commands, [
			['test', 'passed', 1],
			['lint', 'passed', 1],
		]);
	});

	it('keeps a declared platform skip but refuses a new skip on rerun', async (t) => {
		const folder = mkdtempSync(join(tmpdir(), 'afd-reporter-'));
		t.after(() => rmSync(folder, { recursive: true, force: true }));
		const path = join(folder, 'results.json');
		const moduleId = resolve('example.test.ts');
		const skipped = {
			id: 'platform',
			fullName: 'platform',
			options: { mode: 'skip', timeout: 5000 },
			result: () => ({ state: 'skipped' }),
			diagnostic: () => undefined,
		};
		const failed = {
			id: slow.id,
			fullName: slow.name,
			options: { mode: 'run', timeout: 5000 },
			result: () => slow,
			diagnostic: () => ({ duration: slow.ms }),
		};
		const module = {
			moduleId,
			state: () => 'failed',
			errors: () => [],
			children: {
				allSuites: () => [],
				allTests: (state) => (state === 'failed' ? [failed] : [failed, skipped]),
			},
		};
		const reporter = new TimeoutReporter();
		const previous = process.exitCode;
		const env = process.env;
		try {
			process.env = { ...env, AFD_VITEST_REPORT: path };
			process.exitCode = 0;
			reporter.onTestRunStart([module]);
			process.exitCode = 1;
			reporter.onTestRunEnd([module], [], 'failed');
			assert.equal(process.exitCode, TIMEOUT_EXIT);
			reporter.onProcessTimeout();
			assert.equal(process.exitCode, 1);
			process.exitCode = 0;
			reporter.onTestRunStart([module]);
			process.exitCode = 1;
			failed.diagnostic = () => ({ retryCount: 1, duration: slow.ms });
			reporter.onTestRunEnd([module], [], 'failed');
			assert.equal(process.exitCode, 1);
		} finally {
			process.env = env;
			process.exitCode = previous;
		}
		const [first] = readRecord(path);
		const second = { ...first, tests: [row(slow.name), first.tests[1]] };
		assert.equal((await retryFiles([first], () => second)).length, 1);
		await assert.rejects(async () =>
			retryFiles([first], () => ({
				...second,
				tests: [{ ...first.tests[1], id: slow.id, name: slow.name }, first.tests[1]],
			}))
		);
	});

	it('refuses a repeated timeout, a new failure or a missing sibling without a third attempt', async () => {
		for (const second of [
			result(),
			result([row(slow.name), row('other', [assertion])]),
			result([row(slow.name)]),
		]) {
			let attempts = 0;
			await assert.rejects(async () =>
				retryFiles([result()], () => {
					attempts++;
					return second;
				})
			);
			assert.equal(attempts, 1);
		}
	});

	it('refuses mixed failures across files, within a file or within a single test, and over five files', async () => {
		for (const files of [
			[result(), result([row('broken', [assertion])], join(dir, 'broken.test.ts'))],
			[result([slow, row('broken', [assertion])])],
			[result([row('both', [timeout, assertion])])],
			Array.from({ length: 6 }, (_, i) => result(undefined, join(dir, `${i}.test.ts`))),
		]) {
			let attempts = 0;
			await assert.rejects(async () =>
				retryFiles(files, () => {
					attempts++;
					return passed;
				})
			);
			assert.equal(attempts, 0);
		}
	});

	it('never retries when another gate fails', async () => {
		let attempted = false;
		const results = await runPlan({
			steps: [{ name: CHECK, group: 'check' }, { name: 'lint' }],
			runs: { step() {}, retry() {} },
			keepGoing: true,
			execute(step) {
				if (step.group) return { timeoutFiles: [result()] };
				throw new Error('lint failed');
			},
			retryTimeouts() {
				attempted = true;
			},
		});
		assert.equal(attempted, false);
		assert.equal(recordFor({ results }), undefined);
	});

	it('keeps receipt directories local to the check that created them', () => {
		const env = { AFD_TIMEOUT_RUN: 'previous', AFD_STRICT_TESTS: '1' };
		for (const cleaned of [cleanHookEnvironment(env), checkEnvironment(false, env)]) {
			assert.equal(cleaned.AFD_TIMEOUT_RUN, undefined);
			assert.equal(cleaned.AFD_STRICT_TESTS, '1');
		}
	});

	it('records a signal during the file retry as stopped', async () => {
		const [step] = await runPlan({
			steps: [{ name: CHECK, group: 'check' }],
			execute: () => ({ timeoutFiles: [result()] }),
			runs: { step() {}, retry() {} },
			retryTimeouts: async () => {
				throw Object.assign(new Error('interrupted'), { signal: 'SIGTERM' });
			},
		});
		assert.equal(step.retried, 'stopped');
		assert.equal(step.signal, 'SIGTERM');
		assert.equal(step.ok, false);
	});

	it('does not enable recovery with CI set, even to the empty string', () => {
		for (const CI of ['', 'false', 'true']) assert.equal(localTimeoutRun({ CI }), null);
		assert.equal(localTimeoutRun({ AFD_STRICT_TESTS: '1' }), null);
		const run = localTimeoutRun({});
		try {
			assert.throws(run.files, { code: 'ENOENT' });
			writeFileSync(join(run.env.AFD_TIMEOUT_RUN, 'complete.json'), '{}');
			assert.throws(run.files, /report/);
		} finally {
			run.close();
		}
	});

	it('refuses a runner crash, absent results and a later coverage failure', () => {
		for (const [status, report] of [
			[null, [result()]],
			[TIMEOUT_EXIT, undefined],
			[1, [result()]],
			[TIMEOUT_EXIT, []],
		]) {
			assert.throws(() => readAttempt(status, report));
		}
	});
});
