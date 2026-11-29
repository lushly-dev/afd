import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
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

	it('refuses the kinds phase 4 builds, and ones no phase has', () => {
		const repo = repository();
		refused(() => repo.add('trigger-narrowed', common), /phase 4's and not built yet/);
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
			JSON.stringify({ ...entry, id: 'later', format: 2 })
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
		assert.match(problems, /later.json: "format" is 2; this script reads format 1/);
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
		assert.match(validateEntry({ ...entry, kind: 'kept' }).join(), /not built yet \(phase 4\)/);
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
