import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as affected from './affected.mjs';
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

const { carriedSteps, parseArgs } = affected;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRIOR = 'e'.repeat(40);
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const NOW = Date.parse('2030-01-02T00:00:00Z');
const identity = { head: HEAD, tree: 'c'.repeat(40), base: 'd'.repeat(40), clean: true };
const push = (sha = HEAD) => `refs/heads/feat/x ${sha} refs/heads/feat/x ${OTHER}\n`;
const LOAM = { paths: ['endpoints/loam/**', '.github/workflows/loam.yml'], gates: new Map() };
const RUST = { paths: ['packages/rust/**', '.github/actions/setup-rust/**'], gates: new Map() };
const UMBEL = {
	paths: ['endpoints/umbel/**', 'architecture.json', '.github/workflows/umbel.yml'],
	gates: new Map(),
};
const ALFRED = {
	paths: ['alfred/**', 'architecture.json', 'botcore.toml', '.github/workflows/alfred.yml'],
	gates: new Map(),
};
const triggers = {
	'loam.yml': LOAM,
	'rust.yml': RUST,
	'umbel.yml': UMBEL,
	'alfred.yml': ALFRED,
	'every.yml': { paths: null },
};
const read = (workflow) => triggers[workflow] ?? null;
const entry = (workflow, run) => ({ suite: { workflow, steps: [] }, step: { run }, reason: '' });
const archPair = (prior, current) => (side, file) =>
	file !== 'architecture.json' ? null : side === 'prior' ? prior : current;
const BASE_ARCH = {
	schemaVersion: 1,
	discoveryRoots: ['packages', 'endpoints'],
	lanes: [
		{
			name: 'loam-hosted',
			state: 'frozen',
			reason: 'initial prose',
			packages: ['@lushly-dev/loam-host'],
			paths: ['endpoints/loam/packages/host/'],
			inputs: ['endpoints/loam/packages/web/tsconfig.json'],
		},
	],
	oneWay: [{ path: 'endpoints/loam/plugins/', reason: 'D109' }],
	units: [{ manifest: 'endpoints/umbel/Cargo.toml', publicSurfaces: ['event-4'] }],
};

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

	it('allows architecture.json when lanes are unchanged, and blocks when lanes change or cannot be read', () => {
		const prior = JSON.stringify(BASE_ARCH);
		const nonLane = JSON.stringify({
			units: [{ manifest: 'endpoints/umbel/Cargo.toml', publicSurfaces: ['event-5'] }],
			oneWay: [{ path: 'endpoints/loam/plugins/', reason: 'updated' }],
			discoveryRoots: ['packages', 'endpoints', 'foundations'],
			lanes: [
				{
					inputs: ['endpoints/loam/packages/web/tsconfig.json'],
					paths: ['endpoints/loam/packages/host/'],
					packages: ['@lushly-dev/loam-host'],
					reason: 'updated prose only',
					state: 'frozen',
					name: 'loam-hosted',
				},
			],
			schemaVersion: 1,
		});
		assert.equal(blocks('architecture.json', { readFile: archPair(prior, nonLane) }), null);
		assert.equal(
			blocks('architecture.json', {
				readFile: archPair(JSON.stringify({ units: [] }), JSON.stringify({ units: [1] })),
			}),
			null
		);
		assert.match(
			carryBlocker(['architecture.json', 'pnpm-lock.yaml'], { readFile: archPair(prior, nonLane) }),
			/pnpm-lock\.yaml/
		);

		const laneChanges = [
			['inputs changed', { ...BASE_ARCH.lanes[0], inputs: ['a.ts'] }],
			['packages changed', { ...BASE_ARCH.lanes[0], packages: ['@lushly-dev/other'] }],
			['paths changed', { ...BASE_ARCH.lanes[0], paths: ['endpoints/loam/other/'] }],
			['name changed', { ...BASE_ARCH.lanes[0], name: 'renamed' }],
			['state changed', { ...BASE_ARCH.lanes[0], state: 'active' }],
			['unknown lane field added', { ...BASE_ARCH.lanes[0], exclude: ['foo/'] }],
		];
		for (const [label, lane] of laneChanges) {
			const changed = JSON.stringify({ ...BASE_ARCH, lanes: [lane] });
			assert.match(
				blocks('architecture.json', { readFile: archPair(prior, changed) }) ?? '',
				/architecture\.json lanes changed/,
				label
			);
		}
		const protoLane = `{"lanes":[${JSON.stringify(BASE_ARCH.lanes[0]).slice(0, -1)},"__proto__":{"x":1}}]}`;
		assert.match(
			blocks('architecture.json', { readFile: archPair(prior, protoLane) }) ?? '',
			/architecture\.json lanes changed/,
			'literal __proto__ lane key'
		);
		assert.match(
			blocks('architecture.json', {
				readFile: archPair(prior, JSON.stringify({ ...BASE_ARCH, lanes: [] })),
			}) ?? '',
			/architecture\.json lanes changed/
		);

		const unreadable = [
			['missing prior', archPair(null, prior)],
			['missing current', archPair(prior, null)],
			[
				'reader throws',
				() => {
					throw new Error('git failed');
				},
			],
			['invalid JSON', archPair('{bad', prior)],
			['non-object root', archPair('[]', prior)],
			['non-array lanes', archPair(prior, JSON.stringify({ lanes: {} }))],
			['null lanes', archPair(prior, JSON.stringify({ lanes: null }))],
			['non-object lane item', archPair(prior, JSON.stringify({ lanes: ['x'] }))],
		];
		for (const [label, readFile] of unreadable) {
			assert.notEqual(blocks('architecture.json', { readFile }), null, label);
		}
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

	it('carries unreached workflows on non-lane architecture.json edits and fails closed without a reader', () => {
		const plan = [
			entry('rust.yml', 'cargo test'),
			entry('umbel.yml', 'cargo test'),
			entry('alfred.yml', 'pytest'),
		];
		const prior = JSON.stringify(BASE_ARCH);
		const nonLane = JSON.stringify({
			...BASE_ARCH,
			units: [{ manifest: 'endpoints/umbel/Cargo.toml', publicSurfaces: ['event-5'] }],
		});
		const kept = splitPlan(plan, ['architecture.json'], (suite) => read(suite.workflow), {
			readFile: archPair(prior, nonLane),
		});
		assert.equal(kept.blocker, null);
		assert.deepEqual(
			kept.plan.map((e) => e.suite.workflow),
			['umbel.yml', 'alfred.yml']
		);
		assert.deepEqual(
			kept.carried.map((c) => c.workflow),
			['rust.yml']
		);

		const withoutReader = splitPlan(plan, ['architecture.json'], (suite) => read(suite.workflow));
		assert.equal(withoutReader.carried.length, 0);
		assert.match(withoutReader.blocker ?? '', /architecture\.json moved/);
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
		assert.match(carryRefusal(null, ['a.ts'], read), /carried steps list is malformed/);
		assert.match(carryRefusal([null], ['a.ts'], read), /carried step is malformed/);
	});

	it('passes readFile options through carryRefusal and fails closed without a reader', () => {
		const prior = JSON.stringify(BASE_ARCH);
		const nonLane = JSON.stringify({
			...BASE_ARCH,
			units: [{ manifest: 'endpoints/umbel/Cargo.toml', publicSurfaces: ['event-5'] }],
		});
		assert.equal(
			carryRefusal(carried, ['architecture.json'], read, { readFile: archPair(prior, nonLane) }),
			null
		);
		assert.match(
			carryRefusal(carried, ['architecture.json'], read) ?? '',
			/nothing may be carried: architecture\.json moved/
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

	it('compares architecture.json lanes between priorHead and HEAD in real git checkouts', (t) => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-verify-carry-arch-')));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const out = realpathSync(mkdtempSync(join(tmpdir(), 'afd-verify-carry-arch-out-')));
		t.after(() => rmSync(out, { recursive: true, force: true }));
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
		write(
			'.github/workflows/umbel.yml',
			"on:\n  pull_request:\n    paths:\n      - 'endpoints/umbel/**'\n      - 'architecture.json'\n      - '.github/workflows/umbel.yml'\njobs: {}\n"
		);
		write('architecture.json', `${JSON.stringify(BASE_ARCH, null, '\t')}\n`);
		git(['add', '.']);
		git(['commit', '-q', '-m', 'base']);
		git(['branch', 'origin/main']);
		const prior = git(['rev-parse', 'HEAD']).trim();
		const priorPath = join(out, 'prior.json');
		writeRecord(
			priorPath,
			priorRecord({
				head: prior,
				results: [
					{ name: CHECK, ok: true },
					{ name: 'rust.yml: cargo test', ok: true },
					{ name: 'umbel.yml: cargo test', ok: true },
				],
			})
		);

		const checkCurrent = (file, carried, results) => {
			const head = git(['rev-parse', 'HEAD']).trim();
			const tree = git(['rev-parse', 'HEAD^{tree}']).trim();
			const base = git(['merge-base', 'origin/main', 'HEAD']).trim();
			const here = { head, tree, base, clean: true };
			const recordPath = join(out, file);
			writeRecord(
				recordPath,
				buildRecord({
					before: here,
					after: here,
					results,
					scope: 'affected',
					defaultBase: true,
					carry: { priorHead: prior, moved: ['architecture.json'], carried },
					now: NOW - 1000,
				}).record
			);
			return checkExternalRecord({
				recordPath,
				priorPath,
				priorHead: prior,
				worktree: dir,
				updates: push(head),
				now: NOW,
			});
		};

		// Non-lane architecture.json edit: carry unreached rust.yml, refuse reached umbel.yml.
		write(
			'architecture.json',
			`${JSON.stringify(
				{
					...BASE_ARCH,
					lanes: [{ ...BASE_ARCH.lanes[0], reason: 'updated prose' }],
					units: [{ manifest: 'endpoints/umbel/Cargo.toml', publicSurfaces: ['event-5'] }],
				},
				null,
				'\t'
			)}\n`
		);
		git(['commit', '-q', '-am', 'update umbel surfaces']);

		const nonLaneOk = checkCurrent('non-lane.json', carriedRust, [
			{ name: CHECK, ok: true },
			{ name: 'umbel.yml: cargo test', ok: true },
		]);
		assert.equal(nonLaneOk.code, 0, nonLaneOk.reason);

		const reachedUmbel = checkCurrent(
			'reached-umbel.json',
			[{ name: 'umbel.yml: cargo test', workflow: 'umbel.yml' }],
			[
				{ name: CHECK, ok: true },
				{ name: 'rust.yml: cargo test', ok: true },
			]
		);
		assert.equal(reachedUmbel.code, REFUSED);
		assert.match(reachedUmbel.reason, /reaches umbel\.yml/);

		// carryFileReader in affected.mjs agrees on the same checkout.
		assert.equal(typeof affected.carryFileReader, 'function');
		const reader = affected.carryFileReader(git, dir, prior);
		const plan = [entry('rust.yml', 'cargo test'), entry('umbel.yml', 'cargo test')];
		const splitOk = splitPlan(plan, ['architecture.json'], (suite) => read(suite.workflow), {
			readFile: reader,
		});
		assert.equal(splitOk.blocker, null);
		assert.deepEqual(
			splitOk.carried.map((c) => c.workflow),
			['rust.yml']
		);

		// Lane change in architecture.json: both verify-record-check and splitPlan refuse carry.
		write(
			'architecture.json',
			`${JSON.stringify(
				{
					...BASE_ARCH,
					lanes: [
						{
							...BASE_ARCH.lanes[0],
							inputs: [...BASE_ARCH.lanes[0].inputs, 'endpoints/loam/packages/web/new.ts'],
						},
					],
				},
				null,
				'\t'
			)}\n`
		);
		git(['commit', '-q', '-am', 'change lane inputs']);

		const laneBlocked = checkCurrent('lane-blocked.json', carriedRust, [
			{ name: CHECK, ok: true },
			{ name: 'umbel.yml: cargo test', ok: true },
		]);
		assert.equal(laneBlocked.code, REFUSED);
		assert.match(laneBlocked.reason, /architecture\.json lanes changed/);

		const splitBlocked = splitPlan(plan, ['architecture.json'], (suite) => read(suite.workflow), {
			readFile: reader,
		});
		assert.equal(splitBlocked.carried.length, 0);
		assert.match(splitBlocked.blocker ?? '', /architecture\.json lanes changed/);

		// Symlink on disk fails closed in carryFileReader (skip only when Windows denies file symlinks).
		const target = join(out, 'real-arch.json');
		writeFileSync(target, `${JSON.stringify(BASE_ARCH)}\n`);
		rmSync(join(dir, 'architecture.json'));
		let symlinked = false;
		try {
			symlinkSync(target, join(dir, 'architecture.json'));
			symlinked = true;
		} catch (error) {
			if (process.platform !== 'win32' || error?.code !== 'EPERM') throw error;
		}
		if (symlinked) assert.equal(reader('current', 'architecture.json'), null);
	});

	it('falls back to BOTCORE_CARRY_BASE when priorHead is absent from a Loam OS machine checkout', (t) => {
		const hostDir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-carry-host-')));
		const vmDir = realpathSync(mkdtempSync(join(tmpdir(), 'afd-carry-vm-')));
		const out = realpathSync(mkdtempSync(join(tmpdir(), 'afd-carry-vm-out-')));
		t.after(() => {
			rmSync(hostDir, { recursive: true, force: true });
			rmSync(vmDir, { recursive: true, force: true });
			rmSync(out, { recursive: true, force: true });
		});
		const gitIn = (cwd) => (args) =>
			execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], {
				cwd,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'ignore'],
			});
		const hostGit = gitIn(hostDir);
		const vmGit = gitIn(vmDir);
		const write = (cwd, file, text) => {
			mkdirSync(dirname(join(cwd, file)), { recursive: true });
			writeFileSync(join(cwd, file), text);
		};
		const setupVm = (headSha, baseSha) => {
			rmSync(vmDir, { recursive: true, force: true });
			mkdirSync(vmDir, { recursive: true });
			vmGit(['init', '-q', '-b', 'main']);
			// Mimics Loam OS checkout: only head and base (with base's ancestry) are fetched; priorHead is absent.
			vmGit(['fetch', '--quiet', '--no-tags', hostDir, headSha, baseSha]);
			vmGit(['checkout', '--quiet', '--detach', headSha]);
			vmGit(['update-ref', 'refs/heads/main', baseSha]);
			vmGit(['update-ref', 'refs/remotes/origin/main', baseSha]);
		};

		// Base 1 + folded branch commit priorHead on Base 1.
		hostGit(['init', '-q', '-b', 'main']);
		write(
			hostDir,
			'.github/workflows/rust.yml',
			"on:\n  pull_request:\n    paths:\n      - 'packages/rust/**'\njobs: {}\n"
		);
		write(
			hostDir,
			'.github/workflows/umbel.yml',
			"on:\n  pull_request:\n    paths:\n      - 'endpoints/umbel/**'\n      - 'architecture.json'\njobs: {}\n"
		);
		write(hostDir, 'architecture.json', `${JSON.stringify(BASE_ARCH, null, '\t')}\n`);
		hostGit(['add', '.']);
		hostGit(['commit', '-q', '-m', 'base 1']);
		const base1 = hostGit(['rev-parse', 'HEAD']).trim();

		hostGit(['checkout', '-q', '-b', 'feat-prior', base1]);
		write(hostDir, 'packages/core/a.ts', 'branch\n');
		hostGit(['add', '.']);
		hostGit(['commit', '-q', '-m', 'folded on base 1']);
		const priorHead = hostGit(['rev-parse', 'HEAD']).trim();

		// Main advances to Base 2 with a non-lane architecture.json edit; branch re-folds onto Base 2.
		hostGit(['checkout', '-q', 'main']);
		write(
			hostDir,
			'architecture.json',
			`${JSON.stringify(
				{
					...BASE_ARCH,
					units: [{ manifest: 'endpoints/umbel/Cargo.toml', publicSurfaces: ['event-5'] }],
				},
				null,
				'\t'
			)}\n`
		);
		hostGit(['commit', '-q', '-am', 'base 2 non-lane']);
		const base2 = hostGit(['rev-parse', 'HEAD']).trim();

		hostGit(['checkout', '-q', '-b', 'feat-rerun', base2]);
		write(hostDir, 'packages/core/a.ts', 'branch\n');
		hostGit(['add', '.']);
		hostGit(['commit', '-q', '-m', 'folded on base 2']);
		const rerunHead = hostGit(['rev-parse', 'HEAD']).trim();

		// Simulate the Loam OS VM checkout: priorHead is NOT present in vmDir's git.
		setupVm(rerunHead, base2);
		const plan = [entry('rust.yml', 'cargo test'), entry('umbel.yml', 'cargo test')];

		// Without BOTCORE_CARRY_BASE, missing priorHead fails closed.
		const noEnv = splitPlan(plan, ['architecture.json'], (suite) => read(suite.workflow), {
			readFile: affected.carryFileReader(vmGit, vmDir, priorHead, { env: {} }),
		});
		assert.equal(noEnv.carried.length, 0);
		assert.match(noEnv.blocker ?? '', /could not read both versions/);

		// With BOTCORE_CARRY_BASE pointing to base1 (strict ancestor of base2), unreached rust.yml carries.
		const withBase = splitPlan(plan, ['architecture.json'], (suite) => read(suite.workflow), {
			readFile: affected.carryFileReader(vmGit, vmDir, priorHead, {
				env: { BOTCORE_CARRY_BASE: base1 },
			}),
		});
		assert.equal(withBase.blocker, null);
		assert.deepEqual(
			withBase.carried.map((c) => c.workflow),
			['rust.yml']
		);
		assert.deepEqual(
			withBase.plan.map((e) => e.suite.workflow),
			['umbel.yml']
		);

		// Equal base (base2 === currentBase) or bogus SHA fails closed.
		for (const badBase of [base2, 'not-a-sha', 'f'.repeat(40)]) {
			const bad = splitPlan(plan, ['architecture.json'], (suite) => read(suite.workflow), {
				readFile: affected.carryFileReader(vmGit, vmDir, priorHead, {
					env: { BOTCORE_CARRY_BASE: badBase },
				}),
			});
			assert.equal(bad.carried.length, 0, badBase);
			assert.match(bad.blocker ?? '', /could not read both versions/, badBase);
		}

		// Main advances to Base 3 with a lane change; VM blocks carry even with BOTCORE_CARRY_BASE=base1.
		hostGit(['checkout', '-q', 'main']);
		write(
			hostDir,
			'architecture.json',
			`${JSON.stringify(
				{
					...BASE_ARCH,
					lanes: [{ ...BASE_ARCH.lanes[0], inputs: ['endpoints/loam/packages/web/changed.ts'] }],
				},
				null,
				'\t'
			)}\n`
		);
		hostGit(['commit', '-q', '-am', 'base 3 lane change']);
		const base3 = hostGit(['rev-parse', 'HEAD']).trim();
		hostGit(['checkout', '-q', '-b', 'feat-rerun-3', base3]);
		write(hostDir, 'packages/core/a.ts', 'branch\n');
		hostGit(['add', '.']);
		hostGit(['commit', '-q', '-m', 'folded on base 3']);
		const rerunHead3 = hostGit(['rev-parse', 'HEAD']).trim();

		setupVm(rerunHead3, base3);
		const laneBlocked = splitPlan(plan, ['architecture.json'], (suite) => read(suite.workflow), {
			readFile: affected.carryFileReader(vmGit, vmDir, priorHead, {
				env: { BOTCORE_CARRY_BASE: base1 },
			}),
		});
		assert.equal(laneBlocked.carried.length, 0);
		assert.match(laneBlocked.blocker ?? '', /architecture\.json lanes changed/);
	});
});
