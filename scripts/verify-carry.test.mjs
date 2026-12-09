import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { carriedSteps, parseArgs } from './affected.mjs';
import { blocks, carryBlocker, carryRefusal, reachingFile, splitPlan } from './verify-carry.mjs';
import {
	acceptRecord,
	buildRecord,
	CHECK,
	PARTIAL_SCHEMA,
	SCHEMA,
	writeRecord,
} from './verify-record.mjs';
import { checkExternalRecord, REFUSED } from './verify-record-check.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRIOR = 'e'.repeat(40);
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const NOW = Date.parse('2030-01-02T00:00:00Z');
const identity = { head: HEAD, tree: 'c'.repeat(40), base: 'd'.repeat(40), clean: true };
const push = (sha = HEAD) => `refs/heads/feat/x ${sha} refs/heads/feat/x ${OTHER}\n`;
const LOAM = { paths: ['endpoints/loam/**', '.github/workflows/loam.yml'], gates: new Map() };
const RUST = { paths: ['packages/rust/**', '.github/actions/setup-rust/**'], gates: new Map() };
const triggers = { 'loam.yml': LOAM, 'rust.yml': RUST, 'every.yml': { paths: null } };
const read = (workflow) => triggers[workflow] ?? null;
const entry = (workflow, run) => ({ suite: { workflow, steps: [] }, step: { run }, reason: '' });

describe('what blocks carrying', () => {
	it('lets ordinary files, workflows, actions and the generated suites through', () => {
		for (const file of [
			'endpoints/loam/src/a.ts',
			'.github/workflows/loam.yml',
			'.github/actions/setup-rust/action.yml',
			'scripts/affected/suites.generated.mjs',
			'alfred/uv.lock',
			'botcore.toml',
		])
			assert.equal(blocks(file), null, file);
	});

	it('blocks on scope, lockfile, toolchain, lane and verify inputs', () => {
		for (const file of [
			'package.json',
			'.github/workflows/ci.yml',
			'pnpm-lock.yaml',
			'Cargo.lock',
			'rust-toolchain.toml',
			'packages/rust/rust-toolchain.toml',
			'.cargo/config.toml',
			'packages/rust/.cargo/config.toml',
			'architecture.json',
			'scripts/affected.mjs',
			'scripts/affected/scope.mjs',
			'scripts/verify-carry.mjs',
			'scripts/verify-record.mjs',
			'scripts/ci/parse-workflow.mjs',
			'scripts/sync-ci.mjs',
			'.github/labels.json',
			'.gitattributes',
			'endpoints/loam/.gitattributes',
		])
			assert.notEqual(blocks(file), null, file);
		assert.match(carryBlocker(['a.ts', 'pnpm-lock.yaml']), /pnpm-lock\.yaml/);
		assert.equal(carryBlocker([]), null);
	});

	it('blocks on every local module verify imports, so the list cannot fall behind', () => {
		const seen = new Set();
		const visit = (file) => {
			if (seen.has(file)) return;
			seen.add(file);
			const text = readFileSync(join(root, file), 'utf8');
			for (const [, spec] of text.matchAll(/^(?:import|export)[^'"]*from '(\.{1,2}\/[^']+)'/gm))
				visit(relative(root, resolve(root, dirname(file), spec)).replaceAll('\\', '/'));
		};
		visit('scripts/affected.mjs');
		visit('scripts/verify-record-check.mjs');
		for (const file of seen)
			if (file !== 'scripts/affected/suites.generated.mjs')
				assert.notEqual(blocks(file), null, `${file} is read by verify and must block carrying`);
	});
});

describe('splitPlan', () => {
	it('carries the planned suites no moved file reaches and keeps the rest', () => {
		const plan = [entry('loam.yml', 'pnpm test'), entry('rust.yml', 'cargo test')];
		const split = splitPlan(plan, ['endpoints/loam/src/a.ts'], (suite) => read(suite.workflow));
		assert.equal(split.blocker, null);
		assert.deepEqual(
			split.plan.map((e) => e.suite.workflow),
			['loam.yml']
		);
		assert.deepEqual(
			split.carried.map((c) => c.workflow),
			['rust.yml']
		);
		assert.deepEqual(carriedSteps(split.carried), [
			{ name: 'rust.yml: cargo test', workflow: 'rust.yml' },
		]);
	});

	it('runs a suite whose action or own workflow moved, and one with no paths filter', () => {
		const plan = [entry('rust.yml', 'cargo test'), entry('every.yml', 'x')];
		const split = splitPlan(plan, ['.github/actions/setup-rust/action.yml'], (suite) =>
			read(suite.workflow)
		);
		assert.equal(split.carried.length, 0);
		assert.equal(
			reachingFile('loam.yml', LOAM, ['.github/workflows/loam.yml']),
			'.github/workflows/loam.yml'
		);
	});

	it('carries nothing when a moved file blocks', () => {
		const plan = [entry('rust.yml', 'cargo test')];
		const split = splitPlan(plan, ['a.ts', 'pnpm-lock.yaml'], (suite) => read(suite.workflow));
		assert.equal(split.plan.length, 1);
		assert.deepEqual(split.carried, []);
		assert.match(split.blocker, /pnpm-lock/);
	});
});

describe('carryRefusal', () => {
	const carried = [{ name: 'rust.yml: cargo test', workflow: 'rust.yml' }];
	it('accepts a carried suite no moved file reaches', () => {
		assert.equal(carryRefusal(carried, ['endpoints/loam/src/a.ts'], read), null);
	});
	it('refuses a carried suite a moved file reaches, a blocker, or an unknown workflow', () => {
		assert.match(carryRefusal(carried, ['packages/rust/src/lib.rs'], read), /reaches rust\.yml/);
		assert.match(carryRefusal(carried, ['package.json'], read), /nothing may be carried/);
		assert.match(
			carryRefusal([{ name: 'gone.yml: x', workflow: 'gone.yml' }], ['a.ts'], read),
			/no pull_request trigger/
		);
		assert.match(
			carryRefusal([{ name: 'x', workflow: '../x' }], ['a.ts'], read),
			/names no workflow/
		);
		assert.match(
			carryRefusal([{ name: 'rust.yml: cargo test', workflow: 'loam.yml' }], ['a.ts'], read),
			/not a step of loam\.yml/
		);
	});
});

describe('verify --carry-from', () => {
	it('parses the commit and the moved files, which come last', () => {
		const options = parseArgs([
			'verify',
			'--keep-going',
			'--carry-from',
			PRIOR,
			'--moved',
			'a.ts',
			'b.ts',
		]);
		assert.equal(options.carryFrom, PRIOR);
		assert.deepEqual(options.moved, ['a.ts', 'b.ts']);
		assert.equal(options.keepGoing, true);
		assert.deepEqual(parseArgs(['verify', '--carry-from', PRIOR, '--moved']).moved, []);
	});
	it('refuses a short commit, a lone half, a flag after --moved or another command', () => {
		assert.throws(() => parseArgs(['verify', '--carry-from', 'abc', '--moved']), /full commit/);
		assert.throws(() => parseArgs(['verify', '--carry-from', PRIOR]), /go together/);
		assert.throws(() => parseArgs(['verify', '--moved', 'a.ts']), /go together/);
		assert.throws(
			() => parseArgs(['verify', '--carry-from', PRIOR, '--moved', '--list']),
			/comes last/
		);
		assert.throws(() => parseArgs(['list', '--carry-from', PRIOR, '--moved']), /for verify/);
	});
});

const ran = [
	{ name: CHECK, ok: true },
	{ name: 'loam.yml: pnpm test', ok: true },
];
const carriedRust = [{ name: 'rust.yml: cargo test', workflow: 'rust.yml' }];
const priorRecord = (over = {}) => ({
	schema: SCHEMA,
	head: PRIOR,
	tree: 'f'.repeat(40),
	base: '1'.repeat(40),
	scope: 'affected',
	results: [
		{ name: CHECK, ok: true },
		{ name: 'loam.yml: pnpm test', ok: true },
		{ name: 'rust.yml: cargo test', ok: true },
	],
	finishedAt: new Date(NOW - 3600_000).toISOString(),
	...over,
});
const partialRecord = (over = {}) =>
	buildRecord({
		before: identity,
		after: identity,
		results: ran,
		scope: 'affected',
		defaultBase: true,
		carry: { priorHead: PRIOR, moved: ['endpoints/loam/src/a.ts'], carried: carriedRust },
		now: NOW - 1000,
		...over,
	}).record;
const accept = (over = {}) =>
	acceptRecord({
		record: partialRecord(),
		identity,
		updates: push(),
		prior: priorRecord(),
		changedSincePrior: ['endpoints/loam/src/a.ts'],
		carryRefusal: (carried, moved) => carryRefusal(carried, moved, read),
		now: NOW,
		...over,
	});

describe('partial verify records', () => {
	it('writes schema 2 with what was carried only when a step was carried', () => {
		const record = partialRecord();
		assert.equal(record.schema, PARTIAL_SCHEMA);
		assert.equal(record.priorHead, PRIOR);
		assert.deepEqual(record.moved, ['endpoints/loam/src/a.ts']);
		assert.deepEqual(record.carried, carriedRust);
		const none = partialRecord({ carry: { priorHead: PRIOR, moved: [], carried: [] } });
		assert.equal(none.schema, SCHEMA);
		assert.equal(none.carried, undefined);
	});

	it('is accepted with its full earlier pass and a carry main agrees with', () => {
		const decision = accept();
		assert.equal(decision.accepted, true, decision.reason);
		assert.match(decision.reason, /carrying 1 step from its pass on e{40}/);
	});

	it('is refused by pre-push, which gives no earlier pass', () => {
		const decision = acceptRecord({ record: partialRecord(), identity, updates: push(), now: NOW });
		assert.equal(decision.accepted, false);
		assert.match(decision.reason, /none was given/);
	});

	it('is refused when the earlier pass does not stand', () => {
		const cases = [
			[{ prior: priorRecord({ head: OTHER }) }, /another commit/],
			[{ prior: priorRecord({ schema: PARTIAL_SCHEMA }) }, /not a full verify record/],
			[
				{ prior: priorRecord({ finishedAt: new Date(NOW - 25 * 3600_000).toISOString() }) },
				/over a day old/,
			],
			[
				{ prior: priorRecord({ results: [{ name: CHECK, ok: true }] }) },
				/did not pass in the earlier pass/,
			],
			[
				{
					prior: priorRecord({
						results: [
							{ name: CHECK, ok: true },
							{ name: 'rust.yml: cargo test', ok: false },
						],
					}),
				},
				/earlier pass has a failure/,
			],
			[
				{ prior: priorRecord({ results: [{ name: 'rust.yml: cargo test', ok: true }] }) },
				/does not cover pnpm check/,
			],
		];
		for (const [over, reason] of cases) {
			const decision = accept(over);
			assert.equal(decision.accepted, false, String(reason));
			assert.match(decision.reason, reason);
		}
	});

	it('is refused when a file changed that it does not name, or main would not carry', () => {
		const unnamed = accept({
			changedSincePrior: ['endpoints/loam/src/a.ts', 'packages/rust/src/lib.rs'],
		});
		assert.match(unnamed.reason, /packages\/rust\/src\/lib\.rs changed since the earlier pass/);
		assert.match(accept({ changedSincePrior: null }).reason, /could not be read/);
		const reached = accept({
			record: partialRecord({
				carry: { priorHead: PRIOR, moved: ['packages/rust/src/lib.rs'], carried: carriedRust },
			}),
			changedSincePrior: ['packages/rust/src/lib.rs'],
		});
		assert.match(reached.reason, /reaches rust\.yml/);
		assert.match(accept({ carryRefusal: null }).reason, /no carry rule/);
		const twice = accept({
			record: { ...partialRecord(), results: [...ran, { name: 'rust.yml: cargo test', ok: true }] },
		});
		assert.match(twice.reason, /both run and carried/);
	});

	it('refuses carried steps on a schema 1 record', () => {
		const forged = { ...partialRecord(), schema: SCHEMA };
		assert.match(accept({ record: forged }).reason, /without the schema/);
	});
});

describe('verify-record-check --prior', () => {
	it('reads what changed since the earlier pass and checks the carry with this checkout', (t) => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-verify-carry-')));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const git = (args) =>
			execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], {
				cwd: dir,
				encoding: 'utf8',
			});
		const write = (file, text) => {
			mkdirSync(dirname(join(dir, file)), { recursive: true });
			writeFileSync(join(dir, file), text);
		};
		git(['init', '-q', '-b', 'main']);
		write(
			'.github/workflows/rust.yml',
			"on:\n  pull_request:\n    paths:\n      - 'packages/rust/**'\n      - '.github/workflows/rust.yml'\njobs: {}\n"
		);
		write('endpoints/loam/a.ts', 'one\n');
		git(['add', '.']);
		git(['commit', '-q', '-m', 'base']);
		git(['branch', 'origin/main']);
		const prior = git(['rev-parse', 'HEAD']).trim();
		write('endpoints/loam/a.ts', 'two\n');
		write('endpoints/loam/é.ts', 'git quotes this name\n');
		git(['add', '.']);
		git(['commit', '-q', '-am', 'main moved']);
		const head = git(['rev-parse', 'HEAD']).trim();
		const tree = git(['rev-parse', 'HEAD^{tree}']).trim();
		const base = git(['merge-base', 'origin/main', 'HEAD']).trim();
		const here = { head, tree, base, clean: true };
		const recordFor = (moved) =>
			buildRecord({
				before: here,
				after: here,
				results: ran,
				scope: 'affected',
				defaultBase: true,
				carry: { priorHead: prior, moved, carried: carriedRust },
				now: NOW - 1000,
			}).record;
		const out = realpathSync(mkdtempSync(join(tmpdir(), 'afd-verify-carry-out-')));
		t.after(() => rmSync(out, { recursive: true, force: true }));
		writeRecord(join(out, 'prior.json'), priorRecord({ head: prior }));
		writeRecord(
			join(out, 'record.json'),
			recordFor(['endpoints/loam/a.ts', 'endpoints/loam/é.ts'])
		);
		writeRecord(join(out, 'unnamed.json'), recordFor(['endpoints/loam/a.ts']));
		const check = (record, priorPath = join(out, 'prior.json'), priorHead = prior) =>
			checkExternalRecord({
				recordPath: join(out, record),
				priorPath,
				priorHead,
				worktree: dir,
				updates: push(head),
				now: NOW,
			});
		const ok = check('record.json');
		assert.equal(ok.code, 0, ok.reason);
		const unnamed = check('unnamed.json');
		assert.equal(unnamed.code, REFUSED);
		assert.match(unnamed.reason, /endpoints\/loam\/é\.ts changed since the earlier pass/);
		const otherHead = check('record.json', join(out, 'prior.json'), head);
		assert.equal(otherHead.code, REFUSED);
		assert.match(otherHead.reason, /not the head its run passed on/);
		const without = check('record.json', null);
		assert.equal(without.code, REFUSED);
		assert.match(without.reason, /none was given/);
	});
});
