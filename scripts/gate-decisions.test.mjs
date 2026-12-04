import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as lists from './findings-lists.mjs';
import { foundBy } from './found-by.mjs';
import * as decisions from './gate-decisions.mjs';
import {
	addDecision,
	CHANNELS,
	CLASSES,
	checkFolder,
	digestOf,
	FOLDER,
	foundByLines,
	isDate,
	parseExample,
	parseFileRef,
	parseFoundByLine,
	readDecisions,
	readFolder,
	seal,
	validateEntry,
} from './gate-decisions.mjs';
import {
	isEventWideningOrSame,
	parseWorkflow,
	parseWorkflowFallback,
	patternSubsumes,
} from './gate-decisions-workflows.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ON = '2026-11-28';
const env = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') && name !== 'CI')
);
const made = [];
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A repository with the folder on `main` and a branch `work` checked out. */
function repository() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gate-decisions-')));
	made.push(dir);
	const git = (args) =>
		execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], {
			cwd: dir,
			encoding: 'utf8',
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
	git(['init', '-q', '-b', 'main']);
	mkdirSync(join(dir, FOLDER), { recursive: true });
	writeFileSync(join(dir, FOLDER, 'README.md'), '# Gate decisions\n');
	mkdirSync(join(dir, 'packages/beds/src'), { recursive: true });
	writeFileSync(join(dir, 'packages/beds/src/rows.ts'), 'export const rows = 1;\n');
	git(['add', '.']);
	git(['commit', '-q', '-m', 'chore: start']);
	writeFileSync(join(dir, 'packages/beds/src/rows.ts'), 'export const rows = 2;\n');
	git([
		'commit',
		'-q',
		'-am',
		'fix(beds): count rows\n\nFound-by: review logic\nFound-by: nope words',
	]);
	const fix = git(['rev-parse', 'HEAD']).trim();
	writeFileSync(join(dir, 'packages/beds/src/cols.ts'), 'export const cols = 1;\n');
	git(['add', '.']);
	git(['commit', '-q', '-m', 'feat(beds): columns']);
	const feat = git(['rev-parse', 'HEAD']).trim();
	git(['switch', '-q', '-c', 'work']);
	// A finding entry states the whole state; a test that is not about those flags gets a valid one.
	const state = (kind, args) =>
		kind !== 'finding'
			? args
			: [
					...(args.includes('--class') ? [] : ['--class', 'logic']),
					...(args.includes('--disposition') ? [] : ['--disposition', 'valid']),
					...args,
				];
	const add = (kind, args, on = ON) =>
		addDecision({ root: dir, kind, args: state(kind, args), git, on });
	const check = () => checkFolder({ root: dir, git, env: { AFD_BASE: 'main' } });
	const folder = join(dir, FOLDER);
	return { dir, git, add, check, folder, fix, feat };
}

const common = ['--evidence', 'the reviewer read it', '--expected', 'no test is added'];
const lookAgain = ['--look-again', '90d'];
const noCheck = (pr = '21', finding = '1', more = []) => [
	'--pull-request',
	pr,
	'--finding',
	finding,
	'--class',
	'logic',
	'--disposition',
	'valid',
	'--decision',
	'no-check',
	'--reason',
	'one-off',
	'--file',
	'packages/beds/src/rows.ts:40-52',
	...common,
	...lookAgain,
	...more,
];
const refused = (fn, pattern) => assert.throws(fn, pattern);

describe('the lists', () => {
	it('are findings-lists.mjs\u2019s own, not a copy', () => {
		// findings-lists.test.mjs holds that module to Botcore's record.py.
		const shared = [
			'CHANNELS',
			'CLASSES',
			'DECISIONS',
			'DISPOSITIONS',
			'MISSING_TEST',
			'NO_CHECK_REASONS',
			'PROOF_RESULTS',
		];
		const ours = Object.fromEntries(Object.entries(decisions));
		const theirs = Object.fromEntries(Object.entries(lists));
		for (const name of shared) assert.equal(ours[name], theirs[name], name);
		assert.ok(CLASSES.length > 0 && CHANNELS.length > 0);
	});

	it('reads file references, dates and examples, and refuses what they are not', () => {
		assert.deepEqual(parseFileRef('a/b.ts:40-52'), { path: 'a/b.ts', first: 40, last: 52 });
		assert.deepEqual(parseFileRef('a/b.ts'), { path: 'a/b.ts', first: null, last: null });
		for (const bad of ['/abs.ts', '../up.ts', 'a/./b.ts', 'a\\b.ts', 'a.ts:0', 'a.ts:9-3', ''])
			assert.equal(parseFileRef(bad), null, bad);
		assert.equal(isDate('2027-02-29'), false);
		assert.equal(isDate('2028-02-29'), true);
		assert.deepEqual(
			parseExample(
				'pr=12,finding=1,proof=failed-as-expected,run=11111111-1111-4111-8111-111111111111'
			),
			{
				pull_request: 12,
				finding: '1',
				proof: { result: 'failed-as-expected', run: '11111111-1111-4111-8111-111111111111' },
			}
		);
		assert.deepEqual(parseExample('issue=27,commit=abc'), {
			issue: 27,
			commit: 'abc',
			proof: null,
		});
		assert.match(parseExample('pr=12,proof=x,run=y'), /is not pr=<n>,finding=<id>/);
		assert.match(parseExample('pr=12,finding=1,proof=x'), /gives proof alone/);
		assert.deepEqual(foundByLines('fix: x\n\nFound-by: use contract #12\nFound-by: bad x\n'), [
			{ channel: 'use', class: 'contract', issue: 12 },
		]);
		// Read as Botcore reads it (found-by.mjs): words split where Python's str.split() splits.
		const message = 'fix: y\n\nFOUND-BY:\tReview\u00a0Logic #7\nFound-by: use parity\r\n';
		assert.deepEqual(
			foundByLines(message),
			foundBy(message).lines.map(([channel, cls, issue]) => ({ channel, class: cls, issue }))
		);
		assert.deepEqual(foundByLines(message)[0], { channel: 'review', class: 'logic', issue: 7 });
		assert.deepEqual(parseFoundByLine('use contract #12'), {
			channel: 'use',
			class: 'contract',
			issue: 12,
		});
		assert.match(parseFoundByLine('use contract #0'), /"#0" is not an issue/);
		assert.match(parseFoundByLine('use contract\nFound-by: x y'), /is not "<channel> <class>/);
	});
});

describe('add finding', () => {
	it('writes one entry the check accepts, and the read finds it by area', () => {
		const repo = repository();
		const { entry, path } = repo.add('finding', noCheck());
		assert.equal(path, `${FOLDER}/pr21-finding-1.json`);
		assert.equal(entry.kind, 'finding');
		assert.deepEqual(entry.target, { pull_request: 21, finding: '1' });
		assert.deepEqual(entry.sets, {
			class: 'logic',
			disposition: 'valid',
			decision: 'no-check',
			reason: 'one-off',
		});
		assert.equal(entry.date, ON);
		assert.equal(entry.look_again, '2027-02-26');
		assert.equal(entry.digest, digestOf(entry));
		assert.deepEqual(JSON.parse(readFileSync(join(repo.dir, path), 'utf8')), entry);
		assert.deepEqual(repo.check().problems, []);
	});

	it('refuses a word off a list with the list, and a field its decision does not take', () => {
		const repo = repository();
		refused(
			() =>
				repo.add(
					'finding',
					noCheck('21', '1').map((a) => (a === 'logic' ? 'paritty' : a))
				),
			/"paritty" is not one of logic, .*missing-test/
		);
		refused(
			() => repo.add('finding', [...noCheck('21', '1'), '--issue', '41']),
			/a "deferred" decision, and only that, has the issue/
		);
		refused(
			() =>
				repo.add('finding', [
					...noCheck('21', '1').filter((_, i) => i < 4),
					'--disposition',
					'noise',
					'--decision',
					'open',
					'--file',
					'a.ts',
					...common,
					...lookAgain,
				]),
			/only a valid finding has a decision/
		);
		refused(
			() =>
				repo.add(
					'finding',
					noCheck().filter((a) => a !== '90d' && a !== '--look-again')
				),
			/--look-again is required/
		);
		assert.equal(readFolder(repo.folder).entries.length, 0);
	});

	it('takes a check added with its test, citing no proof until one is run', () => {
		const repo = repository();
		refused(
			() => repo.add('finding', noCheck('30', 'B.2')),
			/"target".finding "B.2" is not a finding id/
		);
		const { entry } = repo.add('finding', [
			'--pull-request',
			'30',
			'--finding',
			'2',
			'--decision',
			'check-added',
			'--test',
			'packages/beds/src/rows.test.ts',
			'--file',
			'packages/beds/src/rows.ts',
			...common,
			...lookAgain,
		]);
		assert.equal(entry.id, 'pr30-finding-2');
		assert.deepEqual(entry.sets, {
			class: 'logic',
			disposition: 'valid',
			decision: 'check-added',
			added: { tests: ['packages/beds/src/rows.test.ts'] },
			proof: null,
		});
		const read = readDecisions(readFolder(repo.folder), { pullRequest: 30, on: ON });
		assert.equal(read[0].proof_state, 'unproven');
	});

	it('cites a proof for a covered reason, and refuses one where nothing was proven', () => {
		const repo = repository();
		const covered = [
			'--pull-request',
			'15',
			'--finding',
			'1',
			'--decision',
			'no-check',
			'--reason',
			'covered',
			'--covered-by',
			'shed.yml / browser / pnpm test:browser',
			'--file',
			'endpoints/shed/src/panel.ts:12-30',
			...common,
			...lookAgain,
		];
		refused(
			() => repo.add('finding', [...covered, '--proof', 'failed-as-expected']),
			/--proof-run/
		);
		const { entry } = repo.add('finding', [
			...covered,
			'--proof',
			'failed-as-expected',
			'--proof-run',
			'15151515-1515-4151-8151-151515151515',
		]);
		assert.deepEqual(entry.sets.proof, {
			result: 'failed-as-expected',
			run: '15151515-1515-4151-8151-151515151515',
		});
		refused(
			() =>
				repo.add('finding', [
					...noCheck('16'),
					'--proof',
					'failed-as-expected',
					'--proof-run',
					'x',
				]),
			/--proof goes with a check-added decision or a covered reason/
		);
		refused(
			() => repo.add('finding', [...noCheck('18'), '--test', 'x.test.ts']),
			/--test and --command say what a check-added decision added; this one adds none/
		);
		refused(
			() =>
				repo.add('finding', [
					'--pull-request',
					'17',
					'--finding',
					'1',
					'--disposition',
					'declined',
					'--file',
					'a.ts',
					...common,
					...lookAgain,
				]),
			/a "declined" disposition or a "no-check" decision, and only those, has a reason/
		);
	});
});

describe('replacing an entry', () => {
	it('refuses a second standing entry for one finding, and takes one that replaces it', () => {
		const repo = repository();
		repo.add('finding', noCheck());
		refused(
			() => repo.add('finding', noCheck()),
			/already stands for the same finding; replace it/
		);
		const { entry } = repo.add(
			'finding',
			[
				'--pull-request',
				'21',
				'--finding',
				'1',
				'--class',
				'parity',
				'--decision',
				'open',
				'--file',
				'packages/beds/src/rows.ts:40-52',
				...common,
				...lookAgain,
				'--replaces',
				'pr21-finding-1',
			],
			'2026-12-01'
		);
		assert.equal(entry.id, 'pr21-finding-1-2');
		assert.equal(entry.replaces, 'pr21-finding-1');
		assert.deepEqual(repo.check().problems, []);
		const read = readDecisions(readFolder(repo.folder), {
			area: 'packages/beds',
			on: '2026-12-02',
		});
		assert.deepEqual(
			read.map((one) => [one.id, one.replaced_by]),
			[
				['pr21-finding-1-2', null],
				['pr21-finding-1', 'pr21-finding-1-2'],
			]
		);
		refused(
			() => repo.add('finding', [...noCheck(), '--replaces', 'pr21-finding-1']),
			/already replaced by "pr21-finding-1-2"; replace that one/
		);
		refused(
			() => repo.add('finding', [...noCheck('22', '1'), '--replaces', 'pr21-finding-1-2']),
			/about another target/
		);
		refused(
			() => repo.add('finding', [...noCheck('23', '1'), '--replaces', 'gone']),
			/not in the folder/
		);
	});
});

describe('add found-by', () => {
	it('reads the commit’s lines and files, and writes the corrected ones', () => {
		const repo = repository();
		const { entry } = repo.add('found-by', [
			'--commit',
			repo.fix.slice(0, 10),
			'--line',
			'use contract #41',
			...common,
			...lookAgain,
		]);
		assert.equal(entry.id, `found-by-${repo.fix.slice(0, 12)}`);
		assert.deepEqual(entry.target, { commit: repo.fix });
		assert.deepEqual(entry.was, [{ channel: 'review', class: 'logic', issue: null }]);
		assert.deepEqual(entry.lines, [{ channel: 'use', class: 'contract', issue: 41 }]);
		assert.deepEqual(entry.files, ['packages/beds/src/rows.ts']);
		assert.deepEqual(repo.check().problems, []);
	});

	it('refuses when it cannot tell the commit landed, and a commit too wide to list', () => {
		const repo = repository();
		const args = ['--commit', repo.fix, '--line', 'use contract', ...common, ...lookAgain];
		repo.git(['branch', '-q', '-m', 'main', 'trunk']);
		const saved = process.env.AFD_BASE;
		delete process.env.AFD_BASE;
		try {
			refused(() => repo.add('found-by', args), /cannot tell whether .* has landed/);
			repo.git(['branch', '-q', '-m', 'trunk', 'main']);
			repo.git(['switch', '-q', 'main']);
			for (let n = 0; n < 101; n++)
				writeFileSync(join(repo.dir, `packages/beds/src/f${n}.ts`), `${n}\n`);
			repo.git(['add', '.']);
			repo.git(['commit', '-q', '-m', 'fix(beds): many files']);
			const wide = repo.git(['rev-parse', 'HEAD']).trim();
			repo.git(['switch', '-q', 'work']);
			repo.git(['merge', '-q', '--ff-only', 'main']);
			const wideArgs = ['--commit', wide, '--line', 'use contract', ...common, ...lookAgain];
			refused(() => repo.add('found-by', wideArgs), /changes 101 files, more than an entry lists/);
			const { entry } = repo.add('found-by', [...wideArgs, '--file', 'packages/beds/src/f100.ts']);
			assert.deepEqual(entry.files, ['packages/beds/src/f100.ts']);
		} finally {
			if (saved !== undefined) process.env.AFD_BASE = saved;
		}
	});

	it('refuses a commit that is no fix, one not landed, and a line off the lists', () => {
		const repo = repository();
		const args = (commit, line = 'use contract') => [
			'--commit',
			commit,
			'--line',
			line,
			...common,
			...lookAgain,
		];
		refused(() => repo.add('found-by', args(repo.feat)), /is not a fix commit/);
		writeFileSync(join(repo.dir, 'packages/beds/src/rows.ts'), 'export const rows = 3;\n');
		repo.git(['commit', '-q', '-am', 'fix(beds): again']);
		refused(() => repo.add('found-by', args('HEAD')), /is not on main/);
		// AFD_BASE names a diff's base (HEAD^1 in CI), never where a commit lands.
		const saved = process.env.AFD_BASE;
		process.env.AFD_BASE = 'HEAD^1';
		try {
			refused(() => repo.add('found-by', args('HEAD')), /is not on main/);
		} finally {
			if (saved === undefined) delete process.env.AFD_BASE;
			else process.env.AFD_BASE = saved;
		}
		refused(() => repo.add('found-by', args(repo.fix, 'use contract #0')), /"#0" is not an issue/);
		refused(
			() => repo.add('found-by', args(repo.fix, 'luck contract')),
			/use one of review, check, daily/
		);
		refused(() => repo.add('found-by', args(repo.fix, 'review logic')), /nothing to correct/);
		refused(() => repo.add('found-by', args('0'.repeat(40))), /no commit/);
	});
});

describe('add check-added', () => {
	const base = [
		'--id',
		'beds-parity-vectors',
		'--class',
		'parity',
		'--area',
		'packages/beds',
		'--command',
		'pnpm check:beds-vectors',
		...common,
		...lookAgain,
	];

	it('writes a check proven against its examples', () => {
		const repo = repository();
		const { entry } = repo.add('check-added', [
			...base,
			'--example',
			'pr=12,finding=1,proof=failed-as-expected,run=12121212-1212-4121-8121-121212121212',
			'--example',
			`issue=27,commit=${repo.fix},proof=could-not-replay,run=27272727-2727-4272-8272-272727272727`,
		]);
		assert.deepEqual(entry.target, { class: 'parity', area: 'packages/beds' });
		assert.deepEqual(entry.added, { command: 'pnpm check:beds-vectors' });
		assert.deepEqual(entry.examples[0].proof, {
			result: 'failed-as-expected',
			run: '12121212-1212-4121-8121-121212121212',
		});
		assert.equal(entry.examples.length, 2);
		assert.deepEqual(repo.check().problems, []);
		assert.equal(readDecisions(readFolder(repo.folder), { on: ON })[0].proof_state, 'cited');
	});

	it('resolves an example\u2019s commit as prove does, so the record\u2019s commit is what is written', () => {
		const repo = repository();
		const { entry } = repo.add('check-added', [
			...base,
			'--example',
			`issue=27,commit=${repo.feat}~1`,
			'--example',
			`issue=28,commit=${repo.fix.slice(0, 10)}`,
		]);
		assert.deepEqual(
			entry.examples.map((one) => one.commit),
			[repo.fix, repo.fix]
		);
		// A full id the clone lacks is kept (an old escape's commit may be gone); a tree's is no commit.
		const gone = 'a'.repeat(40);
		const kept = repo.add('check-added', [
			...base.map((a) => (a === 'beds-parity-vectors' ? 'kept-ids' : a)),
			'--example',
			`issue=29,commit=${gone}`,
			'--example',
			`pr=30,finding=1,tree=${gone}`,
		]);
		assert.equal(kept.entry.examples[0].commit, gone);
		assert.equal(kept.entry.examples[1].tree, gone);
		const tree = repo.git(['rev-parse', `${repo.fix}^{tree}`]).trim();
		refused(
			() => repo.add('check-added', [...base, '--example', `issue=31,commit=${tree}`]),
			/is not a commit/
		);
		// A tree is taken as prove takes --tree: a full tree id. A commit's id would only ever be
		// could-not-replay there, so it is refused; the commit's own tree is kept as given.
		refused(
			() => repo.add('check-added', [...base, '--example', `pr=32,finding=1,tree=${repo.fix}`]),
			/is a commit, not a tree/
		);
		const asTree = repo.add('check-added', [
			...base.map((a) => (a === 'beds-parity-vectors' ? 'tree-ids' : a)),
			'--example',
			`pr=32,finding=1,tree=${tree}`,
		]);
		assert.equal(asTree.entry.examples[0].tree, tree);
	});

	it('says a short id is ambiguous when several objects start with it', () => {
		const repo = repository();
		// Write enough objects that two share a 4-character prefix (about 300 are needed), then name it.
		const dir = join(repo.dir, 'blobs');
		mkdirSync(dir);
		const files = [];
		for (let n = 0; n < 1500; n++) {
			files.push(join('blobs', `${n}.txt`));
			writeFileSync(join(repo.dir, files.at(-1)), `blob ${n}\n`);
		}
		const ids = repo
			.git(['hash-object', '-w', ...files])
			.trim()
			.split('\n');
		const seen = new Set();
		const prefix = ids
			.map((id) => id.slice(0, 4))
			.find((head) => seen.has(head) || !seen.add(head));
		assert.ok(prefix, 'no two objects shared a prefix');
		refused(
			() => repo.add('check-added', [...base, '--example', `issue=3,commit=${prefix}`]),
			/is ambiguous: several objects start with it/
		);
	});

	it('reads a check with no proof that failed as unproven', () => {
		const repo = repository();
		repo.add('check-added', [
			...base,
			'--example',
			'pr=12,finding=1',
			'--example',
			'pr=13,finding=1,proof=passed-without-the-change,run=13131313-1313-4131-8131-131313131313',
		]);
		assert.deepEqual(repo.check().problems, []);
		const [decision] = readDecisions(readFolder(repo.folder), { on: ON });
		assert.equal(decision.examples[0].proof, null);
		assert.equal(decision.proof_state, 'unproven');
	});

	it('refuses an area with no files, a missing id, no example and a result off the list', () => {
		const repo = repository();
		refused(() => repo.add('check-added', base), /"examples" is empty/);
		refused(
			() =>
				repo.add('check-added', [
					...base,
					'--example',
					'pr=1,finding=1,proof=failed-as-expected,run=x1',
				]),
			/is not a proof run's id/
		);
		refused(
			() => repo.add('check-added', [...base, '--example', 'issue=3,commit=nope']),
			/no commit nope here/
		);
		refused(
			() =>
				repo.add('check-added', [
					...base,
					'--example',
					'pr=1,finding=1',
					'--example',
					'pr=1,finding=1',
				]),
			/"examples"\[1\] repeats/
		);
		refused(
			() =>
				repo.add('check-added', [
					...base.map((a) => (a === 'packages/beds' ? 'packages/none' : a)),
					'--example',
					'pr=1,finding=1',
				]),
			/holds no tracked file/
		);
		refused(
			() => repo.add('check-added', [...base.slice(2), '--example', 'pr=1,finding=1']),
			/--id names a check-added entry/
		);
		refused(
			() =>
				repo.add('check-added', [
					...base,
					'--example',
					'pr=1,finding=1,proof=maybe,run=11111111-1111-4111-8111-111111111111',
				]),
			/"maybe" is not one of failed-as-expected/
		);
	});

	it('refuses unknown kinds', () => {
		const repo = repository();
		refused(
			() => repo.add('vibes', common),
			/no kind "vibes"; use one of check-added, finding, found-by/
		);
	});
});

describe('the check', () => {
	/** An entry written as the script would, then put on `main` as a landed decision. */
	function landed(repo) {
		repo.add('finding', noCheck());
		repo.git(['add', '.']);
		repo.git(['commit', '-q', '-m', 'docs: decide']);
		repo.git(['switch', '-q', 'main']);
		repo.git(['merge', '-q', '--ff-only', 'work']);
		repo.git(['switch', '-q', 'work']);
		return join(repo.folder, 'pr21-finding-1.json');
	}

	it('passes an empty folder and an entry whose date to look again has passed (controls)', () => {
		const repo = repository();
		assert.deepEqual(repo.check(), { problems: [], notes: [], count: 0 });
		repo.add(
			'finding',
			[
				...noCheck().filter((a) => a !== '90d' && a !== '--look-again'),
				'--look-again',
				'2026-11-29',
			],
			'2025-01-01'
		);
		const result = repo.check();
		assert.deepEqual(result.problems, []);
		assert.equal(result.count, 1);
	});

	it('refuses a missing folder', () => {
		const repo = repository();
		rmSync(repo.folder, { recursive: true });
		assert.deepEqual(repo.check().problems, [`${FOLDER} does not exist`]);
	});

	it('refuses a hand-written entry, even one in the right shape', () => {
		const repo = repository();
		const { entry } = repo.add('finding', noCheck());
		const path = join(repo.folder, 'pr21-finding-1.json');
		writeFileSync(path, JSON.stringify({ ...entry, sets: { decision: 'open' } }, null, '\t'));
		assert.match(
			repo.check().problems.join('\n'),
			/pr21-finding-1.json: its digest does not match its content/
		);
		writeFileSync(path, JSON.stringify({ ...entry, digest: undefined }, null, '\t'));
		assert.match(repo.check().problems.join('\n'), /written or edited by hand/);
	});

	it('accepts an entry reformatted by Biome, since its content is what is checked', () => {
		const repo = repository();
		const { entry } = repo.add('finding', noCheck());
		const path = join(repo.folder, 'pr21-finding-1.json');
		writeFileSync(path, JSON.stringify(entry).replace(/,"/g, ', "'));
		assert.deepEqual(repo.check().problems, []);
	});

	it('refuses a hidden entry or folder, and passes a system dotfile', () => {
		const repo = repository();
		writeFileSync(join(repo.folder, '.DS_Store'), 'x');
		assert.deepEqual(repo.check().problems, []);
		writeFileSync(join(repo.folder, '.hidden.json'), '{');
		mkdirSync(join(repo.folder, '.cache'));
		const problems = repo.check().problems.join('\n');
		assert.match(problems, /\.hidden\.json: not a decision file/);
		assert.match(problems, /\.cache: not a decision file/);
	});

	it('refuses a broken file, a stray file, a subfolder, a wrong name, an unknown field and a later format', () => {
		const repo = repository();
		const { entry } = repo.add('finding', noCheck());
		writeFileSync(join(repo.folder, 'broken.json'), '{ "format": 1,');
		writeFileSync(join(repo.folder, 'notes.txt'), 'hello');
		mkdirSync(join(repo.folder, 'deeper'));
		writeFileSync(join(repo.folder, 'deeper', 'x.json'), '{}');
		writeFileSync(join(repo.folder, 'other-name.json'), JSON.stringify(entry));
		writeFileSync(
			join(repo.folder, 'extra.json'),
			JSON.stringify({
				...seal({ ...entry, id: 'extra', target: { pull_request: 9, finding: '1' } }),
				note: 'x',
			})
		);
		writeFileSync(
			join(repo.folder, 'later.json'),
			JSON.stringify({ ...entry, id: 'later', format: 3 })
		);
		const problems = repo.check().problems.join('\n');
		assert.match(problems, /broken.json: is not JSON/);
		assert.match(problems, /notes.txt: not a decision file/);
		assert.match(problems, /deeper: not a decision file/);
		assert.match(
			problems,
			/other-name.json: its id is "pr21-finding-1", so its file is pr21-finding-1.json/
		);
		assert.match(problems, /extra.json: the entry has "note", which the format does not have/);
		assert.match(problems, /later.json: "format" is 3; this script reads format 1 or 2/);
	});

	it('refuses an entry changed or removed since the merge base', () => {
		const repo = repository();
		const path = landed(repo);
		assert.deepEqual(repo.check().problems, []);
		const text = readFileSync(path, 'utf8');
		const entry = JSON.parse(text);
		writeFileSync(path, JSON.stringify(seal({ ...entry, expected: 'something else' }), null, '\t'));
		assert.match(
			repo.check().problems.join('\n'),
			/pr21-finding-1.json: changed since the merge base .*--replaces pr21-finding-1/
		);
		unlinkSync(path);
		assert.match(
			repo.check().problems.join('\n'),
			/pr21-finding-1.json: removed since the merge base/
		);
		writeFileSync(path, text);
		assert.deepEqual(repo.check().problems, []);
	});

	it('notes, and under CI refuses, a missing merge base', () => {
		const repo = repository();
		const bare = (ci) =>
			checkFolder({ root: repo.dir, git: repo.git, env: { AFD_BASE: 'nowhere', ...ci } });
		repo.git(['branch', '-q', '-m', 'main', 'trunk']);
		const local = bare({});
		assert.deepEqual(local.problems, []);
		assert.match(local.notes.join('\n'), /not compared with the merge base/);
		assert.match(bare({ CI: 'true' }).problems.join('\n'), /not compared with the merge base/);
	});

	it('refuses, under CI, a base whose entries git cannot read, and notes it locally', () => {
		const repo = repository();
		landed(repo);
		for (const failing of ['ls-tree', 'show']) {
			const git = (args) => {
				if (args[0] === failing) throw new Error(`${failing} failed`);
				return repo.git(args);
			};
			const run = (ci) => checkFolder({ root: repo.dir, git, env: { AFD_BASE: 'main', ...ci } });
			assert.match(
				run({ CI: 'true' }).problems.join('\n'),
				new RegExp(`git could not .*${failing} failed`)
			);
			assert.deepEqual(run({}).problems, []);
			assert.match(run({}).notes.join('\n'), /not compared with the merge base/);
		}
	});

	it('refuses replacements that loop, which leave no entry standing', () => {
		const repo = repository();
		const { entry } = repo.add('finding', noCheck());
		const a = seal({ ...entry, id: 'loop-a', replaces: 'loop-b' });
		const b = seal({ ...entry, id: 'loop-b', replaces: 'loop-a' });
		unlinkSync(join(repo.folder, 'pr21-finding-1.json'));
		writeFileSync(join(repo.folder, 'loop-a.json'), JSON.stringify(a));
		writeFileSync(join(repo.folder, 'loop-b.json'), JSON.stringify(b));
		const problems = repo.check().problems;
		assert.equal(problems.length, 1, problems.join('\n'));
		assert.match(
			problems[0],
			/loop-a.json: its replacements loop \(loop-a -> loop-b -> loop-a\), so no entry stands/
		);
	});

	it('validates every field an entry can break', () => {
		const repo = repository();
		const { entry } = repo.add('finding', noCheck());
		const broken = (change) => validateEntry(seal({ ...entry, ...change })).join('\n');
		assert.match(
			broken({ sets: { class: 'logic', disposition: 'valid' } }),
			/a valid finding of a defect needs its decision here too/
		);
		assert.match(
			broken({ sets: { class: 'logic', decision: 'open' } }),
			/must give the finding's class and disposition/
		);
		assert.equal(broken({ sets: { disposition: 'valid', class: 'missing-test' } }), '');
		assert.match(broken({ files: ['a b.ts'] }), /"files"\[0\] is not a path/);
		assert.match(broken({ expected: 'two\nlines' }), /"expected" does not say/);
		assert.match(
			broken({
				sets: {
					class: 'logic',
					disposition: 'valid',
					decision: 'no-check',
					reason: 'covered',
					covered_by: 'x'.repeat(301),
					proof: null,
				},
			}),
			/covered_by is not a check's name/
		);
		assert.match(broken({ id: 'Bad_Id' }), /"id" "Bad_Id" is not lowercase words/);
		assert.match(broken({ look_again: '2026-01-01' }), /is before the entry's date/);
		assert.match(broken({ evidence: [] }), /"evidence" is empty/);
		assert.match(broken({ files: [] }), /"files" is empty/);
		assert.match(broken({ files: ['../x.ts'] }), /"files"\[0\] is not a path/);
		assert.match(broken({ sets: {} }), /must give the finding's class and disposition/);
		assert.match(
			validateEntry({ ...entry, format: 1, kind: 'kept' }).join(),
			/requires format 2, not format 1/
		);
		assert.match(
			broken({ target: { pull_request: 0, finding: '' } }),
			/pull_request is not a number[\s\S]*is not a finding id/
		);
	});
});

describe('the check reads found-by commits again', () => {
	const args = (commit) => [
		'--commit',
		commit,
		'--line',
		'use contract #41',
		...common,
		...lookAgain,
	];

	it('refuses a sealed entry for a commit that is no fix, or whose lines are not its was', () => {
		const repo = repository();
		const { entry } = repo.add('found-by', args(repo.fix));
		const path = join(repo.folder, `${entry.id}.json`);
		writeFileSync(path, JSON.stringify(seal({ ...entry, target: { commit: repo.feat } })));
		assert.match(repo.check().problems.join('\n'), /is not a fix commit/);
		writeFileSync(path, JSON.stringify(seal({ ...entry, was: [] })));
		assert.match(repo.check().problems.join('\n'), /"was" is not the Found-by lines/);
		writeFileSync(join(repo.dir, 'packages/beds/src/rows.ts'), 'export const rows = 9;\n');
		repo.git(['commit', '-q', '-am', 'fix(beds): unlanded\n\nFound-by: review logic']);
		const unlanded = repo.git(['rev-parse', 'HEAD']).trim();
		writeFileSync(path, JSON.stringify(seal({ ...entry, target: { commit: unlanded } })));
		assert.match(
			repo.check().problems.join('\n'),
			/is not on main; only a landed commit's line is corrected/
		);
		writeFileSync(path, JSON.stringify(entry));
		assert.deepEqual(repo.check().problems, []);
		// Landed is read from the default branch, whatever AFD_BASE names as a diff's base.
		const before = `${repo.fix}^`;
		const atBase = checkFolder({
			root: repo.dir,
			git: repo.git,
			env: { AFD_BASE: before, CI: 'true' },
		});
		assert.deepEqual(atBase.problems, []);
	});

	it('refuses, under CI, a commit missing from the clone, and notes it locally', () => {
		const repo = repository();
		const { entry } = repo.add('found-by', args(repo.fix));
		const path = join(repo.folder, `${entry.id}.json`);
		writeFileSync(path, JSON.stringify(seal({ ...entry, target: { commit: 'e'.repeat(40) } })));
		const run = (ci) =>
			checkFolder({ root: repo.dir, git: repo.git, env: { AFD_BASE: 'main', ...ci } });
		assert.match(
			run({ CI: 'true' }).problems.join('\n'),
			/found-by commits were not read again: .*not in this clone/
		);
		assert.deepEqual(run({}).problems, []);
		assert.match(run({}).notes.join('\n'), /not in this clone/);
	});

	it('keeps a commit\u2019s own #0 line in was, as Botcore reads it', () => {
		const repo = repository();
		repo.git(['switch', '-q', 'main']);
		writeFileSync(join(repo.dir, 'packages/beds/src/rows.ts'), 'export const rows = 4;\n');
		repo.git(['commit', '-q', '-am', 'fix(beds): zero\n\nFound-by: use contract #0']);
		const zero = repo.git(['rev-parse', 'HEAD']).trim();
		repo.git(['switch', '-q', 'work']);
		repo.git(['merge', '-q', '--ff-only', 'main']);
		const { entry } = repo.add('found-by', args(zero));
		assert.deepEqual(entry.was, [{ channel: 'use', class: 'contract', issue: 0 }]);
		assert.deepEqual(repo.check().problems, []);
	});

	it('refuses a commit whose issue is past 2^53 when writing, and names it when checking', () => {
		const repo = repository();
		repo.git(['switch', '-q', 'main']);
		writeFileSync(join(repo.dir, 'packages/beds/src/rows.ts'), 'export const rows = 5;\n');
		repo.git([
			'commit',
			'-q',
			'-am',
			'fix(beds): huge\n\nFound-by: use contract #99999999999999999999',
		]);
		const huge = repo.git(['rev-parse', 'HEAD']).trim();
		repo.git(['switch', '-q', 'work']);
		repo.git(['merge', '-q', '--ff-only', 'main']);
		refused(() => repo.add('found-by', args(huge)), /past 2\^53/);
		const { entry } = repo.add('found-by', args(repo.fix));
		const sealed = seal({ ...entry, target: { commit: huge }, was: [] });
		writeFileSync(join(repo.folder, `${entry.id}.json`), JSON.stringify(sealed));
		assert.match(repo.check().problems.join('\n'), /"was" is not the Found-by lines/);
	});
});

describe('replacing other kinds', () => {
	it('replaces a found-by entry only with one about the same commit', () => {
		const repo = repository();
		const first = repo.add('found-by', [
			'--commit',
			repo.fix,
			'--line',
			'use contract',
			...common,
			...lookAgain,
		]);
		const next = repo.add('found-by', [
			'--commit',
			repo.fix,
			'--line',
			'check parity',
			...common,
			...lookAgain,
			'--replaces',
			first.entry.id,
		]);
		assert.equal(next.entry.id, `${first.entry.id}-2`);
		assert.deepEqual(repo.check().problems, []);
		const other = seal({
			...next.entry,
			id: 'other-commit',
			target: { commit: repo.feat },
			replaces: next.entry.id,
		});
		writeFileSync(join(repo.folder, 'other-commit.json'), JSON.stringify(other));
		assert.match(
			repo.check().problems.join('\n'),
			/other-commit.json: it replaces .*, which is about another target/
		);
	});

	it('follows a chain of three check-added entries to the one that stands, and refuses one dated before what it replaces', () => {
		const repo = repository();
		const check = (id, replaces, on) =>
			repo.add(
				'check-added',
				[
					'--id',
					id,
					'--class',
					'parity',
					'--area',
					'packages/beds',
					'--command',
					`pnpm check:${id}`,
					'--example',
					'pr=12,finding=1',
					...common,
					...lookAgain,
					...(replaces ? ['--replaces', replaces] : []),
				],
				on
			);
		check('one', null, '2026-11-01');
		check('two', 'one', '2026-11-10');
		check('three', 'two', '2026-11-20');
		assert.deepEqual(repo.check().problems, []);
		const read = readDecisions(readFolder(repo.folder), { area: 'packages/beds', on: ON });
		assert.deepEqual(
			read.map((one) => [one.id, one.replaced_by]),
			[
				['three', null],
				['two', 'three'],
				['one', 'two'],
			]
		);
		refused(
			() => check('early', 'three', '2026-11-05'),
			/it replaces "three", which is dated later \(2026-11-20\)/
		);
	});
});

describe('read by area', () => {
	it('gives every decision about the area however old, newest first, and nothing else', () => {
		const repo = repository();
		repo.add('finding', noCheck('3', '1'), '2025-05-01');
		repo.add(
			'finding',
			[
				...noCheck('16', '2').map((a) =>
					a.startsWith('packages/') ? 'endpoints/shed/src/menu.ts:88-90' : a
				),
			],
			'2026-11-20'
		);
		repo.add('check-added', [
			'--id',
			'beds-parity-vectors',
			'--class',
			'parity',
			'--area',
			'packages/beds',
			'--command',
			'pnpm check:beds-vectors',
			'--example',
			'pr=12,finding=1,proof=failed-as-expected,run=12121212-1212-4121-8121-121212121212',
			...common,
			...lookAgain,
		]);
		const read = readFolder(repo.folder);
		const beds = readDecisions(read, { area: 'packages/beds/', on: ON });
		assert.deepEqual(
			beds.map((one) => [one.id, one.age_days]),
			[
				['beds-parity-vectors', 0],
				['pr3-finding-1', 576],
			]
		);
		assert.deepEqual(beds[1].files, ['packages/beds/src/rows.ts:40-52']);
		assert.equal(beds[1].path, `${FOLDER}/pr3-finding-1.json`);
		assert.equal(beds[1].due, true);
		assert.deepEqual(
			readDecisions(read, { area: 'packages/beds/src', on: ON }).map((one) => one.id),
			['beds-parity-vectors', 'pr3-finding-1']
		);
		assert.deepEqual(
			readDecisions(read, { area: 'endpoints/shed', on: ON }).map((one) => one.id),
			['pr16-finding-2']
		);
		assert.deepEqual(readDecisions(read, { area: 'packages/bedside', on: ON }), []);
		assert.deepEqual(
			readDecisions(read, { pullRequest: 12, on: ON }).map((one) => one.id),
			['beds-parity-vectors']
		);
	});
});

describe('the command line', () => {
	/** The script copied into a scratch repository, run there as `pnpm check` runs it. */
	function cli(repo) {
		mkdirSync(join(repo.dir, 'scripts'), { recursive: true });
		for (const file of [
			'gate-decisions.mjs',
			'gate-decisions-workflows.mjs',
			'findings-lists.mjs',
			'found-by.mjs',
			'commit-credit.mjs',
		])
			copyFileSync(join(here, file), join(repo.dir, 'scripts', file));
		return (...args) =>
			spawnSync(process.execPath, ['scripts/gate-decisions.mjs', ...args], {
				cwd: repo.dir,
				encoding: 'utf8',
				env: { ...env, AFD_BASE: 'main' },
			});
	}

	it('writes, reads and checks, and exits 1 naming a hand-edited file', () => {
		const repo = repository();
		const run = cli(repo);
		const wrote = run('add', 'finding', ...noCheck());
		assert.equal(wrote.status, 0, wrote.stderr);
		assert.match(wrote.stdout, /wrote scripts\/policy\/gate-decisions\/pr21-finding-1.json/);
		const read = run('read', '--area', 'packages/beds', '--json');
		assert.equal(read.status, 0, read.stderr);
		assert.deepEqual(
			JSON.parse(read.stdout).decisions.map((one) => one.id),
			['pr21-finding-1']
		);
		const good = run('check');
		assert.equal(good.status, 0, good.stderr);
		assert.match(good.stdout, /1 decision\(s\), all well formed/);
		const path = join(repo.folder, 'pr21-finding-1.json');
		writeFileSync(path, readFileSync(path, 'utf8').replace('one-off', 'judgment'));
		const bad = run('check');
		assert.equal(bad.status, 1);
		assert.match(bad.stderr, /pr21-finding-1.json: its digest does not match its content/);
		const usage = run('add', 'finding', '--bogus', 'x');
		assert.equal(usage.status, 1);
		assert.match(usage.stderr, /--bogus is not an option here/);
	});
});

describe('format 2 workflow decisions and workflow-change guard', () => {
	const SHED_WORKFLOW = `name: Shed
on:
  pull_request:
    branches: [main]
    paths:
      - 'endpoints/shed/**'
      - 'packages/beds/**'
  merge_group:
  schedule:
    - cron: '17 6 * * *'

jobs:
  queue:
    name: Merge queue paths
    uses: ./.github/workflows/queue.yml
    with:
      workflow: shed.yml
  browser:
    name: Browser tests
    needs: queue
    if: needs.queue.outputs.run == 'true'
    steps:
      - name: Run browser tests
        run: pnpm test:browser
`;

	const NO_SCHEDULE_WORKFLOW = `name: Specimen
on:
  pull_request:
    paths:
      - 'foundations/specimen/**'
  merge_group:

jobs:
  unit:
    name: Unit tests
    steps:
      - name: Run unit tests
        run: pnpm test:specimen
`;

	function workflowRepo(
		workflows = { 'shed.yml': SHED_WORKFLOW, 'specimen.yml': NO_SCHEDULE_WORKFLOW }
	) {
		const repo = repository();
		repo.git(['switch', '-q', 'main']);
		mkdirSync(join(repo.dir, '.github/workflows'), { recursive: true });
		for (const [name, text] of Object.entries(workflows)) {
			writeFileSync(join(repo.dir, '.github/workflows', name), text);
		}
		repo.git(['add', '.github/workflows']);
		repo.git(['commit', '-q', '-m', 'ci: add workflows']);
		repo.git(['switch', '-q', 'work']);
		repo.git(['merge', '-q', '--ff-only', 'main']);
		return repo;
	}

	const approval = ['--approved-by', 'owner', '--approved-at', ON, '--approved-how', 'direct'];

	it('remains backwards-compatible with format 1 entries while writing format 2', () => {
		const repo = workflowRepo();
		const { entry: f2 } = repo.add('finding', noCheck());
		assert.equal(f2.format, 2);
		const f1 = seal({
			...f2,
			format: 1,
			id: 'legacy-f1',
			target: { pull_request: 99, finding: '2' },
		});
		writeFileSync(join(repo.folder, 'legacy-f1.json'), `${JSON.stringify(f1, null, '\t')}\n`);
		assert.deepEqual(repo.check().problems, []);
		assert.match(
			validateEntry(seal({ ...f1, kind: 'kept' })).join('\n'),
			/requires format 2, not format 1/
		);
	});

	it('writes and validates all format 2 workflow kinds, approval metadata, replay, and replaces', () => {
		const repo = workflowRepo();
		const replayJson = JSON.stringify({
			days: 60,
			runs_considered: 320,
			runs_skipped: 48,
			minutes: 610,
			failures: 0,
			not_replayed: 3,
			paths: ['endpoints/shed/**', 'packages/beds/**', '!packages/beds/**/*.md'],
		});

		// Narrowing kinds require approval metadata.
		refused(
			() => repo.add('trigger-narrowed', ['--workflow', 'shed.yml', ...common, ...lookAgain]),
			/requires owner approval metadata/
		);
		refused(
			() =>
				repo.add('moved-to-daily', [
					'--workflow',
					'shed.yml',
					'--job',
					'browser',
					'--schedule',
					'17 6 * * *',
					...common,
					...lookAgain,
				]),
			/requires owner approval metadata/
		);
		refused(
			() => repo.add('retired', ['--workflow', 'shed.yml', ...common, ...lookAgain]),
			/requires owner approval metadata/
		);

		// Replay validation rejects non-integer minutes and runs_skipped > runs_considered.
		refused(
			() =>
				repo.add('trigger-narrowed', [
					'--workflow',
					'shed.yml',
					...approval,
					'--replay',
					JSON.stringify({ days: 60, runs_considered: 10, runs_skipped: 5, minutes: 12.5 }),
					...common,
					...lookAgain,
				]),
			/"replay"\.minutes is not a non-negative whole number/
		);
		refused(
			() =>
				repo.add('trigger-narrowed', [
					'--workflow',
					'shed.yml',
					...approval,
					'--replay',
					JSON.stringify({ days: 60, runs_considered: 10, runs_skipped: 11, minutes: 12 }),
					...common,
					...lookAgain,
				]),
			/runs_skipped exceeds/
		);

		// Valid trigger-narrowed with replay.
		const narrowed = repo.add('trigger-narrowed', [
			'--id',
			'shed-docs-trigger',
			'--workflow',
			'shed.yml',
			...approval,
			'--replay',
			replayJson,
			...common,
			...lookAgain,
		]);
		assert.equal(narrowed.entry.format, 2);
		assert.equal(narrowed.entry.approved.by, 'owner');
		assert.equal(narrowed.entry.replay.minutes, 610);

		// Valid kept (no approval required).
		const kept = repo.add('kept', [
			'--id',
			'specimen-unit-kept',
			'--workflow',
			'specimen.yml',
			'--job',
			'unit',
			...common,
			...lookAgain,
		]);
		assert.equal(kept.entry.kind, 'kept');
		assert.equal(kept.entry.replay, null);

		// Valid moved-to-daily + restored replacing it.
		const moved = repo.add('moved-to-daily', [
			'--id',
			'shed-browser-daily',
			'--workflow',
			'shed.yml',
			'--job',
			'browser',
			'--schedule',
			'17 6 * * *',
			...approval,
			...common,
			...lookAgain,
		]);
		assert.equal(moved.entry.schedule, '17 6 * * *');

		// restored requires --replaces and must match target.
		refused(
			() =>
				repo.add('restored', [
					'--workflow',
					'shed.yml',
					'--job',
					'browser',
					...common,
					...lookAgain,
				]),
			/--replaces <id> is required/
		);
		const restored = repo.add('restored', [
			'--id',
			'shed-browser-restored',
			'--workflow',
			'shed.yml',
			'--job',
			'browser',
			'--replaces',
			'shed-browser-daily',
			...common,
			...lookAgain,
		]);
		assert.equal(restored.entry.replaces, 'shed-browser-daily');

		assert.deepEqual(repo.check().problems, []);
		const byWf = readDecisions(readFolder(repo.folder), { workflow: 'shed.yml', on: ON });
		assert.deepEqual(byWf.map((d) => d.id).sort(), [
			'shed-browser-daily',
			'shed-browser-restored',
			'shed-docs-trigger',
		]);
	});

	it('refuses unrecorded path narrowing and passes once trigger-narrowed is added (and allows widening)', () => {
		const repo = workflowRepo();
		const wfPath = join(repo.dir, '.github/workflows/shed.yml');

		// Widening (adding a new path pattern) passes with no decision entry.
		writeFileSync(
			wfPath,
			SHED_WORKFLOW.replace(
				"- 'packages/beds/**'",
				"- 'packages/beds/**'\n      - 'scripts/new.mjs'"
			)
		);
		assert.deepEqual(repo.check().problems, []);

		// Planted violation 1: removing a path pattern.
		writeFileSync(wfPath, SHED_WORKFLOW.replace("      - 'packages/beds/**'\n", ''));
		assert.match(
			repo.check().problems.join('\n'),
			/shed\.yml: narrowed pull_request\.paths by removing "packages\/beds\/\*\*" with no gate decision entry/
		);

		// Planted violation 2: adding a negation pattern.
		writeFileSync(
			wfPath,
			SHED_WORKFLOW.replace(
				"- 'packages/beds/**'",
				"- 'packages/beds/**'\n      - '!packages/beds/**/*.md'"
			)
		);
		assert.match(
			repo.check().problems.join('\n'),
			/shed\.yml: narrowed pull_request\.paths by adding negation "!packages\/beds\/\*\*\/\*\.md" with no gate decision entry/
		);

		// Recording a trigger-narrowed decision clears the violation.
		repo.add('trigger-narrowed', ['--workflow', 'shed.yml', ...approval, ...common, ...lookAgain]);
		assert.deepEqual(repo.check().problems, []);
	});

	it('refuses unrecorded event removal and unrecorded schedule conditions on jobs and steps', () => {
		const repo = workflowRepo();
		const wfPath = join(repo.dir, '.github/workflows/shed.yml');

		// Planted violation: removing an event from on:.
		writeFileSync(wfPath, SHED_WORKFLOW.replace('  merge_group:\n', ''));
		assert.match(
			repo.check().problems.join('\n'),
			/shed\.yml: removed event "merge_group" from on: with no gate decision entry/
		);

		// Restore and plant violation: adding schedule event condition on a job.
		writeFileSync(
			wfPath,
			SHED_WORKFLOW.replace(
				"if: needs.queue.outputs.run == 'true'",
				"if: needs.queue.outputs.run == 'true' && github.event_name == 'schedule'"
			)
		);
		assert.match(
			repo.check().problems.join('\n'),
			/shed\.yml: job "browser" added or narrowed event condition .* with no gate decision entry/
		);

		// Adding a moved-to-daily entry for browser clears it.
		repo.add('moved-to-daily', [
			'--workflow',
			'shed.yml',
			'--job',
			'browser',
			'--schedule',
			'17 6 * * *',
			...approval,
			...common,
			...lookAgain,
		]);
		assert.deepEqual(repo.check().problems, []);
	});

	it('refuses moving a job to a schedule its workflow does not have', () => {
		const repo = workflowRepo();
		// add refuses immediately when specimen.yml has no on.schedule.
		refused(
			() =>
				repo.add('moved-to-daily', [
					'--workflow',
					'specimen.yml',
					'--job',
					'unit',
					'--schedule',
					'17 6 * * *',
					...approval,
					...common,
					...lookAgain,
				]),
			/specimen\.yml has no schedule "17 6 \* \* \*"/
		);

		// check also refuses a sealed entry whose cron does not exist in on.schedule.
		const bad = seal({
			format: 2,
			id: 'specimen-unit-daily',
			kind: 'moved-to-daily',
			date: ON,
			target: { workflow: 'specimen.yml', job: 'unit' },
			schedule: '17 6 * * *',
			approved: { by: 'owner', at: ON, how: 'direct' },
			replay: null,
			files: ['.github/workflows/specimen.yml'],
			evidence: ['Tested schedule check.'],
			expected: 'Runs daily.',
			look_again: '2027-02-26',
			replaces: null,
		});
		writeFileSync(
			join(repo.folder, 'specimen-unit-daily.json'),
			`${JSON.stringify(bad, null, '\t')}\n`
		);
		assert.match(
			repo.check().problems.join('\n'),
			/specimen-unit-daily\.json: moved-to-daily names schedule "17 6 \* \* \*", which specimen\.yml does not have/
		);

		// And check refuses a workflow job `if:` gating on schedule when workflow lacks on.schedule.
		unlinkSync(join(repo.folder, 'specimen-unit-daily.json'));
		writeFileSync(
			join(repo.dir, '.github/workflows/specimen.yml'),
			NO_SCHEDULE_WORKFLOW.replace(
				'    steps:',
				"    if: github.event_name == 'schedule'\n    steps:"
			)
		);
		assert.match(
			repo.check().problems.join('\n'),
			/specimen\.yml: job "unit" restricts to the schedule event, but specimen\.yml has no on\.schedule trigger/
		);
	});

	it('refuses renaming or removing a check named by a standing entry until replaced', () => {
		const repo = workflowRepo();
		repo.add('kept', [
			'--id',
			'shed-browser-kept',
			'--workflow',
			'shed.yml',
			'--job',
			'browser',
			'--check',
			'shed.yml / Browser tests / Run browser tests',
			...common,
			...lookAgain,
		]);
		repo.git(['add', '.']);
		repo.git(['commit', '-q', '-m', 'docs: keep shed browser']);
		repo.git(['switch', '-q', 'main']);
		repo.git(['merge', '-q', '--ff-only', 'work']);
		repo.git(['switch', '-q', 'work']);
		assert.deepEqual(repo.check().problems, []);

		// Planted violation: rename step in shed.yml without replacing the standing entry.
		const wfPath = join(repo.dir, '.github/workflows/shed.yml');
		writeFileSync(
			wfPath,
			SHED_WORKFLOW.replace('name: Run browser tests', 'name: Run e2e browser tests')
		);
		assert.match(
			repo.check().problems.join('\n'),
			/shed-browser-kept\.json: standing kept entry names check .* which is no longer present; replace it \(--replaces shed-browser-kept\)/
		);

		// Replacing the standing entry with the new check name clears the failure.
		repo.add('kept', [
			'--id',
			'shed-browser-kept-renamed',
			'--workflow',
			'shed.yml',
			'--job',
			'browser',
			'--check',
			'shed.yml / Browser tests / Run e2e browser tests',
			'--replaces',
			'shed-browser-kept',
			...common,
			...lookAgain,
		]);
		assert.deepEqual(repo.check().problems, []);
	});

	it('does not let a pre-existing narrowing entry from base cover a new narrowing in this branch', () => {
		const repo = workflowRepo();
		repo.add('trigger-narrowed', [
			'--id',
			'shed-old-narrow',
			'--workflow',
			'shed.yml',
			...approval,
			...common,
			...lookAgain,
		]);
		repo.git(['add', '.']);
		repo.git(['commit', '-q', '-m', 'docs: prior narrowing']);
		repo.git(['switch', '-q', 'main']);
		repo.git(['merge', '-q', '--ff-only', 'work']);
		repo.git(['switch', '-q', 'work']);

		// A new narrowing on work cannot reuse shed-old-narrow from main.
		writeFileSync(
			join(repo.dir, '.github/workflows/shed.yml'),
			SHED_WORKFLOW.replace("      - 'packages/beds/**'\n", '')
		);
		assert.match(
			repo.check().problems.join('\n'),
			/shed\.yml: narrowed pull_request\.paths by removing "packages\/beds\/\*\*" with no gate decision entry/
		);

		// Replacing shed-old-narrow with a new decision entry clears it.
		repo.add('trigger-narrowed', [
			'--id',
			'shed-new-narrow',
			'--workflow',
			'shed.yml',
			'--replaces',
			'shed-old-narrow',
			...approval,
			...common,
			...lookAgain,
		]);
		assert.deepEqual(repo.check().problems, []);
	});

	it('handles re-included paths after negation without false positives', () => {
		const loamLike = `name: Loam
on:
  pull_request:
    paths:
      - 'endpoints/loam/**'
      - '!endpoints/loam/docs/**'
      - 'endpoints/loam/docs/phases/*/scenarios/**'
  merge_group:
jobs:
  unit:
    steps:
      - run: pnpm test
`;
		const repo = workflowRepo({ 'loam.yml': loamLike });
		// Widening by appending a new path must pass.
		writeFileSync(
			join(repo.dir, '.github/workflows/loam.yml'),
			loamLike.replace(
				"- 'endpoints/loam/docs/phases/*/scenarios/**'",
				"- 'endpoints/loam/docs/phases/*/scenarios/**'\n      - 'scripts/extra.mjs'"
			)
		);
		assert.deepEqual(repo.check().problems, []);
		// Removing the re-inclusion narrows it and fails.
		writeFileSync(
			join(repo.dir, '.github/workflows/loam.yml'),
			loamLike.replace("      - 'endpoints/loam/docs/phases/*/scenarios/**'\n", '')
		);
		assert.match(repo.check().problems.join('\n'), /loam\.yml: narrowed pull_request\.paths/);
	});

	it('refuses zero-indent YAML sequences, list-to-map on, flow mappings, and multiline if', () => {
		for (const parse of [parseWorkflow, parseWorkflowFallback]) {
			const zeroIndent = parse(`name: Z
on:
  pull_request:
    paths-ignore:
    - '**'
jobs:
  t:
    steps:
    - name: Run
      if: github.event_name == 'schedule'
      run: pnpm test
`);
			assert.deepEqual(zeroIndent.filters.pull_request.pathsIgnore, ['**']);
			assert.equal(zeroIndent.jobs.get('t').steps.length, 1);
			assert.equal(zeroIndent.jobs.get('t').steps[0].if, "github.event_name == 'schedule'");

			const flow = parse(`name: F
on:
  pull_request: { branches: [main], paths: [only.txt] }
jobs:
  t:
    steps:
      - run: pnpm test
`);
			assert.deepEqual(flow.filters.pull_request.paths, ['only.txt']);

			const multi = parse(`name: M
on: [pull_request, merge_group]
jobs:
  t:
    if: true &&
      github.event_name == 'schedule'
    steps:
      - run: pnpm test
`);
			assert.ok(multi.filters.pull_request);
			assert.match(multi.jobs.get('t').if, /github\.event_name == 'schedule'/);
		}

		const baseListOn = `name: ListOn
on: [pull_request, merge_group]
jobs:
  t:
    steps:
      - name: Run
        run: pnpm test
`;
		const repo = workflowRepo({ 'liston.yml': baseListOn });
		writeFileSync(
			join(repo.dir, '.github/workflows/liston.yml'),
			`name: ListOn
on:
  pull_request: { paths: [only.txt] }
  merge_group:
jobs:
  t:
    if: true &&
      github.event_name == 'schedule'
    steps:
    - name: Run
      if:
        github.event_name == 'schedule'
      run: pnpm test
`
		);
		const problems = repo.check().problems.join('\n');
		assert.match(problems, /liston\.yml: added pull_request\.paths filter/);
		assert.match(problems, /liston\.yml: job "t" added or narrowed event condition/);
		assert.match(problems, /liston\.yml: job "t" step "Run" added or narrowed event condition/);
	});

	it('matches steps that share a key by their place, not by the first of them', () => {
		const twoCheckouts = (secondIf) => `name: Queue
on: [push, merge_group]
jobs:
  queue:
    runs-on: ubuntu-latest
    steps:
      - if: github.event_name == 'merge_group'
        uses: actions/checkout@v7
      - if: ${secondIf}
        uses: actions/checkout@v7
      - run: node queue.mjs
`;
		const before = twoCheckouts("github.event_name == 'push'");
		const unchanged = workflowRepo({ 'queue.yml': before });
		writeFileSync(
			join(unchanged.dir, '.github/workflows/queue.yml'),
			before.replace('node queue.mjs', 'node queue.mjs --quiet')
		);
		assert.deepEqual(unchanged.check().problems, []);

		const narrowed = workflowRepo({ 'queue.yml': before });
		writeFileSync(
			join(narrowed.dir, '.github/workflows/queue.yml'),
			twoCheckouts("github.event_name == 'push' && github.ref == 'refs/heads/main'")
		);
		assert.match(
			narrowed.check().problems.join('\n'),
			/queue\.yml: job "queue" step .* added or narrowed event condition/
		);
	});

	it('refuses renamed job/step with event if, types narrowing, and enforces check scope', () => {
		const repo = workflowRepo();
		const wfPath = join(repo.dir, '.github/workflows/shed.yml');

		writeFileSync(
			wfPath,
			SHED_WORKFLOW.replace(
				"  browser:\n    name: Browser tests\n    needs: queue\n    if: needs.queue.outputs.run == 'true'",
				"  browser-daily:\n    name: Browser tests\n    needs: queue\n    if: needs.queue.outputs.run == 'true' && github.event_name == 'schedule'"
			)
		);
		assert.match(
			repo.check().problems.join('\n'),
			/shed\.yml: job "browser-daily" added or narrowed event condition/
		);

		writeFileSync(
			wfPath,
			SHED_WORKFLOW.replace('  pull_request:\n', '  pull_request:\n    types: [opened]\n')
		);
		assert.match(
			repo.check().problems.join('\n'),
			/shed\.yml: narrowed pull_request\.types by removing "synchronize"/
		);

		const twoSteps = `${SHED_WORKFLOW}      - name: Run visual check
        run: pnpm test:visual
`;
		const scopedRepo = workflowRepo({ 'shed.yml': twoSteps });
		writeFileSync(
			join(scopedRepo.dir, '.github/workflows/shed.yml'),
			twoSteps.replace(
				'      - name: Run visual check\n        run: pnpm test:visual',
				"      - name: Run visual check\n        if: github.event_name == 'schedule'\n        run: pnpm test:visual"
			)
		);
		scopedRepo.add('moved-to-daily', [
			'--id',
			'shed-browser-step-one',
			'--workflow',
			'shed.yml',
			'--job',
			'browser',
			'--check',
			'Run browser tests',
			'--schedule',
			'17 6 * * *',
			...approval,
			...common,
			...lookAgain,
		]);
		assert.match(
			scopedRepo.check().problems.join('\n'),
			/shed\.yml: job "browser" step "Run visual check" added or narrowed event condition/
		);
	});

	it('rejects narrower glob subsumption and paths-ignore negation removal', () => {
		assert.equal(patternSubsumes('packages/core/a/**', 'packages/core/**'), false);
		assert.equal(patternSubsumes('**/a/**', 'packages/core/**'), false);
		assert.equal(patternSubsumes('packages/**', 'packages/core/**'), true);

		const withIgnore = `name: Ign
on:
  pull_request:
    paths-ignore:
      - 'docs/**'
      - '!docs/important.md'
  merge_group:
jobs:
  t:
    steps:
      - run: pnpm test
`;
		const repo = workflowRepo({ 'ign.yml': withIgnore });
		writeFileSync(
			join(repo.dir, '.github/workflows/ign.yml'),
			withIgnore.replace(
				"- '!docs/important.md'",
				"- '!docs/important.md'\n      - '!docs/extra.md'"
			)
		);
		assert.deepEqual(repo.check().problems, []);

		writeFileSync(
			join(repo.dir, '.github/workflows/ign.yml'),
			withIgnore.replace("      - '!docs/important.md'\n", '')
		);
		assert.match(
			repo.check().problems.join('\n'),
			/ign\.yml: narrowed trigger by (?:overriding|removing) pull_request\.paths-ignore re-inclusion "!docs\/important\.md"/
		);
	});

	it('validates unchanged schedule refs on cron removal, reversed schedule order, and allows restored widening', () => {
		const multiCron = `name: Multi
on:
  pull_request:
  merge_group:
  schedule:
    - cron: '29 6 * * *'
    - cron: '17 6 * * 0'
jobs:
  weekly:
    if: github.event.schedule == '17 6 * * 0' || github.event_name == 'workflow_dispatch'
    steps:
      - run: pnpm test
`;
		const repo = workflowRepo({ 'multi.yml': multiCron });
		writeFileSync(
			join(repo.dir, '.github/workflows/multi.yml'),
			multiCron.replace("    - cron: '17 6 * * 0'\n", '')
		);
		repo.add('trigger-narrowed', ['--workflow', 'multi.yml', ...approval, ...common, ...lookAgain]);
		assert.match(
			repo.check().problems.join('\n'),
			/multi\.yml: job "weekly" names schedule "17 6 \* \* 0", which is not in multi\.yml's on\.schedule/
		);

		const noSched = workflowRepo();
		writeFileSync(
			join(noSched.dir, '.github/workflows/specimen.yml'),
			NO_SCHEDULE_WORKFLOW.replace(
				'    steps:',
				"    if: ${{ 'schedule' == github.event_name }}\n    steps:"
			)
		);
		assert.match(
			noSched.check().problems.join('\n'),
			/specimen\.yml: job "unit" restricts to the schedule event, but specimen\.yml has no on\.schedule trigger/
		);

		const dailyFirst = SHED_WORKFLOW.replace(
			"if: needs.queue.outputs.run == 'true'",
			"if: needs.queue.outputs.run == 'true' && github.event_name == 'schedule'"
		);
		const restoreRepo = workflowRepo({ 'shed.yml': dailyFirst });
		restoreRepo.add('moved-to-daily', [
			'--id',
			'shed-browser-daily',
			'--workflow',
			'shed.yml',
			'--job',
			'browser',
			'--schedule',
			'17 6 * * *',
			...approval,
			...common,
			...lookAgain,
		]);
		restoreRepo.git(['add', '.']);
		restoreRepo.git(['commit', '-q', '-m', 'ci: daily browser']);
		restoreRepo.git(['switch', '-q', 'main']);
		restoreRepo.git(['merge', '-q', '--ff-only', 'work']);
		restoreRepo.git(['switch', '-q', 'work']);

		writeFileSync(
			join(restoreRepo.dir, '.github/workflows/shed.yml'),
			dailyFirst.replace(
				"github.event_name == 'schedule'",
				"(github.event_name == 'schedule' || github.event_name == 'pull_request' || github.event_name == 'merge_group')"
			)
		);
		restoreRepo.add('restored', [
			'--id',
			'shed-browser-restored',
			'--workflow',
			'shed.yml',
			'--job',
			'browser',
			'--replaces',
			'shed-browser-daily',
			...common,
			...lookAgain,
		]);
		assert.deepEqual(restoreRepo.check().problems, []);

		refused(
			() =>
				restoreRepo.add('kept', [
					'--workflow',
					'shed.yml',
					'--replay',
					JSON.stringify({ days: 60, runs_considered: 1e21, runs_skipped: 0, minutes: 0 }),
					...common,
					...lookAgain,
				]),
			/runs_considered is not a non-negative integer/
		);
	});

	it('validates reusable workflow steps, 4-part hook commands, symlinks, and colon target keys', () => {
		const calledWf = `name: Called
on:
  workflow_call:
jobs:
  inner:
    name: Inner job
    steps:
      - name: Real step
        run: pnpm check
`;
		const callerWf = `name: Caller
on:
  pull_request:
  merge_group:
jobs:
  call:
    name: Caller job
    uses: ./.github/workflows/called.yml
  direct:
    name: Direct
    steps:
      - name: Run hooks
        run: pnpm lefthook run check
`;
		const repo = workflowRepo({ 'called.yml': calledWf, 'caller.yml': callerWf });
		writeFileSync(
			join(repo.dir, 'lefthook.yml'),
			`check:\n  commands:\n    real-cmd:\n      run: echo ok\n`
		);

		repo.add('kept', [
			'--id',
			'caller-bogus-step',
			'--workflow',
			'caller.yml',
			'--check',
			'caller.yml / Caller job / Inner job / Missing step',
			...common,
			...lookAgain,
		]);
		assert.match(
			repo.check().problems.join('\n'),
			/caller-bogus-step\.json: standing kept entry names check .* which is no longer present/
		);
		unlinkSync(join(repo.folder, 'caller-bogus-step.json'));

		repo.add('kept', [
			'--id',
			'hook-missing-cmd',
			'--workflow',
			'caller.yml',
			'--check',
			'caller.yml / Direct / Run hooks / gone-cmd',
			...common,
			...lookAgain,
		]);
		assert.match(
			repo.check().problems.join('\n'),
			/hook-missing-cmd\.json: standing kept entry names check .* which is no longer present/
		);
		unlinkSync(join(repo.folder, 'hook-missing-cmd.json'));

		repo.add('kept', [
			'--id',
			'hook-real-cmd',
			'--workflow',
			'caller.yml',
			'--check',
			'caller.yml / Direct / Run hooks / real-cmd',
			...common,
			...lookAgain,
		]);
		assert.deepEqual(repo.check().problems, []);

		const e1 = seal({
			format: 2,
			id: 'colon-one',
			kind: 'kept',
			date: ON,
			target: { workflow: 'caller.yml', job: 'a:b', check: 'c' },
			replay: null,
			files: ['.github/workflows/caller.yml'],
			evidence: ['x'],
			expected: 'y',
			look_again: '2027-02-26',
			replaces: null,
		});
		const e2 = seal({
			format: 2,
			id: 'colon-two',
			kind: 'kept',
			date: ON,
			target: { workflow: 'caller.yml', job: 'a', check: 'b:c' },
			replay: null,
			files: ['.github/workflows/caller.yml'],
			evidence: ['x'],
			expected: 'y',
			look_again: '2027-02-26',
			replaces: null,
		});
		assert.deepEqual(
			decisions.checkEntries({
				missing: false,
				strays: [],
				entries: [
					{ file: 'colon-one.json', entry: e1, text: '' },
					{ file: 'colon-two.json', entry: e2, text: '' },
				],
			}),
			[]
		);

		const outside = realpathSync(mkdtempSync(join(tmpdir(), 'gate-decisions-symlink-')));
		made.push(outside);
		rmSync(repo.folder, { recursive: true, force: true });
		symlinkSync(outside, repo.folder);
		assert.match(
			repo.check().problems.join('\n'),
			/is a symbolic link; decision files must live in a real directory/
		);
	});

	it('catches boolean, negation, and schedule-cron narrowing bypasses in job if: conditions', () => {
		const repo = workflowRepo();
		const wfPath = join(repo.dir, '.github/workflows/shed.yml');

		// 1. Adding `false || github.event_name == 'schedule'` to an unguarded job must fail.
		writeFileSync(
			wfPath,
			SHED_WORKFLOW.replace(
				"    if: needs.queue.outputs.run == 'true'\n",
				"    if: false || github.event_name == 'schedule'\n"
			)
		);
		assert.match(
			repo.check().problems.join('\n'),
			/shed\.yml: job "browser" added or narrowed event condition/
		);

		// 2. Adding `github.event.schedule != '17 6 * * *'` to an unguarded job must fail.
		writeFileSync(
			wfPath,
			SHED_WORKFLOW.replace(
				"    if: needs.queue.outputs.run == 'true'\n",
				"    if: github.event.schedule != '17 6 * * *'\n"
			)
		);
		assert.match(
			repo.check().problems.join('\n'),
			/shed\.yml: job "browser" added or narrowed event condition/
		);

		// 3. Narrowing `!cancelled() && github.event_name != 'schedule'` to `github.event_name == 'schedule'` must fail.
		const negatedBase = SHED_WORKFLOW.replace(
			"    if: needs.queue.outputs.run == 'true'\n",
			"    if: !cancelled() && github.event_name != 'schedule'\n"
		);
		const repo2 = workflowRepo({ 'shed.yml': negatedBase });
		const wfPath2 = join(repo2.dir, '.github/workflows/shed.yml');
		writeFileSync(
			wfPath2,
			negatedBase.replace(
				"    if: !cancelled() && github.event_name != 'schedule'\n",
				"    if: github.event_name == 'schedule'\n"
			)
		);
		assert.match(
			repo2.check().problems.join('\n'),
			/shed\.yml: job "browser" added or narrowed event condition/
		);

		// Legitimate widening under `!cancelled()` still passes cleanly.
		writeFileSync(
			wfPath2,
			negatedBase.replace(
				"    if: !cancelled() && github.event_name != 'schedule'\n",
				"    if: !cancelled() && (github.event_name != 'schedule' || github.event_name == 'schedule')\n"
			)
		);
		assert.deepEqual(repo2.check().problems, []);

		// 4. Narrowing `github.event_name == 'schedule'` to a single cron must fail.
		const schedBase = SHED_WORKFLOW.replace(
			"    if: needs.queue.outputs.run == 'true'\n",
			"    if: github.event_name == 'schedule'\n"
		);
		const repo3 = workflowRepo({ 'shed.yml': schedBase });
		writeFileSync(
			join(repo3.dir, '.github/workflows/shed.yml'),
			schedBase.replace(
				"    if: github.event_name == 'schedule'\n",
				"    if: github.event.schedule == '17 6 * * *'\n"
			)
		);
		assert.match(
			repo3.check().problems.join('\n'),
			/shed\.yml: job "browser" added or narrowed event condition/
		);
	});

	it('does not let a 4-part hook command entry cover narrowing the entire runner step', () => {
		const wf = `name: Hooks
on:
  pull_request:
  merge_group:
  schedule:
    - cron: '17 6 * * *'
jobs:
  direct:
    name: Direct
    steps:
      - name: Run hooks
        run: pnpm lefthook run check
`;
		const repo = workflowRepo({ 'hooks.yml': wf });
		writeFileSync(
			join(repo.dir, 'lefthook.yml'),
			`check:\n  commands:\n    real-cmd:\n      run: echo ok\n`
		);
		writeFileSync(
			join(repo.dir, '.github/workflows/hooks.yml'),
			wf.replace(
				'        run: pnpm lefthook run check',
				"        if: github.event_name == 'schedule'\n        run: pnpm lefthook run check"
			)
		);
		// A narrowing entry scoped to one hook command must not cover narrowing the whole step.
		repo.add('moved-to-daily', [
			'--id',
			'hooks-single-cmd',
			'--workflow',
			'hooks.yml',
			'--check',
			'hooks.yml / Direct / Run hooks / real-cmd',
			'--schedule',
			'17 6 * * *',
			...approval,
			...common,
			...lookAgain,
		]);
		assert.match(
			repo.check().problems.join('\n'),
			/hooks\.yml: job "direct" step "Run hooks" added or narrowed event condition/
		);
	});

	it('resolves standing entries naming both a caller job and a reusable-workflow check', () => {
		const calledWf = `name: Called
on:
  workflow_call:
jobs:
  inner:
    name: Inner job
    steps:
      - name: Real step
        run: pnpm check
`;
		const callerWf = `name: Caller
on:
  pull_request:
  merge_group:
jobs:
  call:
    name: Caller job
    uses: ./.github/workflows/called.yml
`;
		const repo = workflowRepo({ 'called.yml': calledWf, 'caller.yml': callerWf });
		repo.add('kept', [
			'--id',
			'caller-with-job-and-check',
			'--workflow',
			'caller.yml',
			'--job',
			'Caller job',
			'--check',
			'caller.yml / Caller job / Inner job / Real step',
			...common,
			...lookAgain,
		]);
		assert.deepEqual(repo.check().problems, []);
	});

	it('respects unary ! precedence over == and != in event expressions', () => {
		assert.equal(
			isEventWideningOrSame("github.event_name != 'schedule'", "!github.event_name == 'schedule'", [
				'pull_request',
				'schedule',
			]),
			false
		);
		assert.equal(
			isEventWideningOrSame(
				"github.event_name == 'schedule'",
				"!!github.event_name == 'schedule'",
				['pull_request', 'schedule']
			),
			false
		);
		assert.equal(
			isEventWideningOrSame(
				"github.event.schedule != '17 6 * * *'",
				"!github.event.schedule == '17 6 * * *'",
				['pull_request', 'schedule']
			),
			false
		);
		assert.equal(
			isEventWideningOrSame(
				"!(needs.q.outputs.run == 'true') && github.event_name == 'pull_request'",
				"!needs.q.outputs.run == 'true' && github.event_name == 'pull_request'",
				['pull_request']
			),
			false
		);
		// Parenthesized negation remains equivalent to `!=`.
		assert.equal(
			isEventWideningOrSame(
				"github.event_name != 'schedule'",
				"!(github.event_name == 'schedule')",
				['pull_request', 'schedule']
			),
			true
		);
	});

	it('catches mixed-case and bracket-indexed event and schedule conditions', () => {
		const repo = workflowRepo();
		const wfPath = join(repo.dir, '.github/workflows/shed.yml');

		writeFileSync(
			wfPath,
			SHED_WORKFLOW.replace(
				"    if: needs.queue.outputs.run == 'true'\n",
				"    if: github.EVENT_NAME == 'schedule'\n"
			)
		);
		assert.match(
			repo.check().problems.join('\n'),
			/shed\.yml: job "browser" added or narrowed event condition/
		);

		writeFileSync(
			wfPath,
			SHED_WORKFLOW.replace(
				"    if: needs.queue.outputs.run == 'true'\n",
				"    if: github['event']['schedule'] == '17 6 * * *'\n"
			)
		);
		assert.match(
			repo.check().problems.join('\n'),
			/shed\.yml: job "browser" added or narrowed event condition/
		);

		const specPath = join(repo.dir, '.github/workflows/specimen.yml');
		writeFileSync(
			specPath,
			NO_SCHEDULE_WORKFLOW.replace(
				'    steps:',
				"    if: github[ 'event_name' ] == 'SCHEDULE'\n    steps:"
			)
		);
		assert.match(
			repo.check().problems.join('\n'),
			/specimen\.yml: job "unit" restricts to the schedule event, but specimen\.yml has no on\.schedule trigger/
		);
	});

	it('avoids sentinel collision and preserves implicit success() status semantics', () => {
		assert.equal(
			isEventWideningOrSame(
				"github.event_name == 'schedule'",
				"github.event.schedule == '__other_cron__'",
				['schedule']
			),
			false
		);
		assert.equal(
			isEventWideningOrSame(
				"always() && github.event_name == 'schedule'",
				"github.event_name == 'schedule'",
				['schedule']
			),
			false
		);
		assert.equal(
			isEventWideningOrSame(
				"failure() && github.event_name == 'pull_request'",
				"github.event_name == 'pull_request'",
				['pull_request']
			),
			false
		);
		// Prototype keys like `constructor` are treated as opaque atoms, not STATUS_NODES entries.
		assert.equal(
			isEventWideningOrSame('constructor', "github.event_name == 'schedule'", [
				'pull_request',
				'schedule',
			]),
			false
		);
		// Widening from implicit success() to always() is allowed.
		assert.equal(
			isEventWideningOrSame(
				"github.event_name == 'schedule'",
				"always() && github.event_name == 'schedule'",
				['schedule']
			),
			true
		);
	});

	it('allows drafting with pending-owner via add, while checkFolder refuses pending-owner', () => {
		const repo = workflowRepo();
		const wrote = repo.add('trigger-narrowed', [
			'--id',
			'shed-draft',
			'--workflow',
			'shed.yml',
			'--evidence',
			'Replay skipped 10 runs',
			'--expected',
			'Skip docs runs',
			'--look-again',
			'90d',
			'--approved-by',
			'pending-owner',
			'--approved-at',
			ON,
			'--approved-how',
			'drafted by gate-outcome-replay',
		]);
		assert.equal(wrote.entry.approved.by, 'pending-owner');
		const checked = checkFolder({ root: repo.dir, git: repo.git, env });
		assert.ok(
			checked.problems.some((p) => p.includes('shed-draft.json') && p.includes('pending-owner')),
			`expected pending-owner refusal, got: ${checked.problems.join('; ')}`
		);
	});
});
