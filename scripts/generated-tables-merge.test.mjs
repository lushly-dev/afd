import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkCapabilities } from './check-capabilities.mjs';
import { checkSpecRegistry } from './check-spec-registry.mjs';
import {
	assertSafeCheckoutPath,
	GeneratedTableConflict,
	ownedGeneratedFiles,
	resolve,
	verifyRegionDiff,
} from './generated-tables-merge.mjs';
import { resolve as resolveProvenance } from './provenance-merge.mjs';

const cleanGitEnv = () =>
	Object.fromEntries(
		Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') && k !== 'NODE_TEST_CONTEXT')
	);

function makeRepo(t) {
	const dir = mkdtempSync(join(tmpdir(), 'afd-gen-tables-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const git = (args) =>
		execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
			cwd: dir,
			env: cleanGitEnv(),
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
	git(['init', '-b', 'main']);
	git(['config', 'user.name', 'Test User']);
	git(['config', 'user.email', 'test@example.com']);
	git(['config', 'commit.gpgsign', 'false']);

	const write = (rel, content) => {
		const abs = join(dir, rel);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, content, 'utf8');
	};
	const writeJson = (rel, value) => write(rel, `${JSON.stringify(value, null, 2)}\n`);
	const commitAll = (message) => {
		git(['add', '-A']);
		git(['commit', '-q', '-m', message]);
	};

	write('spec/VERSION', '2.0\n');
	write('spec/core.md', '# Core\n');
	write(
		'spec/idempotency.md',
		'# Idempotency\n\nProfile: `idempotency`.\n\n<!-- generated:capabilities:spec.idempotency.status:start -->\n<!-- generated:capabilities:spec.idempotency.status:end -->\n'
	);
	write(
		'spec/registry.md',
		'# Registry\n\n<!-- generated:spec-registry:profiles:start -->\n<!-- generated:spec-registry:profiles:end -->\n'
	);
	write(
		'docs/language-parity.md',
		[
			'# Parity',
			'',
			'Intro prose line 1.',
			'',
			'<!-- generated:spec-registry:languages:start -->',
			'<!-- generated:spec-registry:languages:end -->',
			'',
			'Middle prose line.',
			'',
			'<!-- generated:capabilities:parity.core:start -->',
			'<!-- generated:capabilities:parity.core:end -->',
			'',
			'Footer prose line.',
			'',
		].join('\n')
	);
	write('packages/py/a.py', 'a = 1\n');
	write('packages/cpp/a.cpp', 'int a = 1;\n');
	writeJson('spec/vectors/error-codes.json', {
		codes: [{ code: 'VALIDATION_ERROR', retryable: false, profile: 'core' }],
	});
	writeJson('spec/vectors/idempotency.json', { cases: [] });
	writeJson('spec/registry.json', {
		core: {
			pages: ['spec/core.md'],
			vectors: ['spec/vectors/error-codes.json'],
			fixtures: [],
			conformance: [],
			errorCodes: ['VALIDATION_ERROR'],
			capabilities: ['core.one', 'core.two'],
		},
		profiles: [
			{
				id: 'idempotency',
				title: 'Idempotency',
				version: '1.0',
				optIn: 'opt-in',
				pages: ['spec/idempotency.md'],
				vectors: ['spec/vectors/idempotency.json'],
				fixtures: [],
				conformance: [],
				errorCodes: [],
				capabilities: ['idem.key', 'idem.step'],
			},
		],
		outsideContract: {
			files: ['spec/VERSION', 'spec/registry.json', 'spec/registry.md', 'spec/capabilities/*'],
			capabilities: [],
		},
	});
	writeJson('spec/capabilities/catalog.json', {
		version: 1,
		languages: [
			{ id: 'python', displayName: 'Python' },
			{ id: 'cpp', displayName: 'C++' },
		],
		capabilities: [
			{ id: 'core.one', label: 'Core one', section: 'core' },
			{ id: 'core.two', label: 'Core two', section: 'core' },
			{ id: 'idem.key', label: 'Idempotency key', section: 'idempotency' },
			{ id: 'idem.step', label: 'Idempotency step', section: 'idempotency' },
		],
		tables: [
			{
				id: 'parity.core',
				file: 'docs/language-parity.md',
				layout: 'matrix',
				firstColumn: 'Feature',
				rows: [
					{ capability: 'core.one' },
					{ capability: 'core.two' },
					{ capability: 'idem.key' },
					{ capability: 'idem.step' },
				],
			},
			{
				id: 'spec.idempotency.status',
				file: 'spec/idempotency.md',
				layout: 'by-language',
				firstColumn: 'Language',
				columns: [
					{ header: 'Key', capability: 'idem.key' },
					{ header: 'Step', capability: 'idem.step' },
				],
			},
		],
	});
	// Place core.one and core.two between idem.key and idem.step so two branches editing
	// idem.key vs idem.step in python.json reliably merge cleanly in git.
	writeJson('spec/capabilities/python.json', {
		version: 1,
		language: 'python',
		capabilities: {
			'idem.key': { status: 'no', note: 'todo', evidence: [] },
			'core.one': { status: 'yes', note: 'ready', evidence: ['packages/py/a.py'] },
			'core.two': { status: 'yes', note: 'ready', evidence: ['packages/py/a.py'] },
			'idem.step': { status: 'no', note: 'todo', evidence: [] },
		},
	});
	writeJson('spec/capabilities/cpp.json', {
		version: 1,
		language: 'cpp',
		capabilities: {
			'idem.key': { status: 'no', note: 'todo', evidence: [] },
			'core.one': { status: 'yes', note: 'ready', evidence: ['packages/cpp/a.cpp'] },
			'core.two': { status: 'yes', note: 'ready', evidence: ['packages/cpp/a.cpp'] },
			'idem.step': { status: 'no', note: 'todo', evidence: [] },
		},
	});

	const sync = () => {
		const cap = checkCapabilities({ root: dir, write: true });
		assert.deepEqual(cap.problems, []);
		const reg = checkSpecRegistry(dir, { write: true });
		assert.deepEqual(reg.problems, []);
	};
	sync();
	commitAll('base');
	return { dir, git, write, writeJson, commitAll, sync };
}

function startConflictMerge(git, targetBranch) {
	try {
		git(['merge', '--no-edit', targetBranch]);
		assert.fail('expected a merge conflict');
	} catch {
		const unmerged = git(['diff', '--name-only', '--diff-filter=U'])
			.trim()
			.split('\n')
			.filter(Boolean);
		assert.ok(unmerged.length > 0, 'expected unmerged files');
		return unmerged;
	}
}

describe('generated-tables-merge', () => {
	it('prints what it staged from any folder, and exits 1 with one line when it refuses', (t) => {
		const { dir, git, writeJson, commitAll, sync } = makeRepo(t);
		const record = (language, evidence) => {
			const path = `spec/capabilities/${language}.json`;
			const manifest = JSON.parse(readFileSync(join(dir, path), 'utf8'));
			manifest.capabilities['idem.key'] = { status: 'yes', note: language, evidence: [evidence] };
			writeJson(path, manifest);
			sync();
			commitAll(language);
		};
		git(['checkout', '-b', 'feat/py']);
		record('python', 'packages/py/a.py');
		git(['checkout', 'main']);
		record('cpp', 'packages/cpp/a.cpp');
		git(['checkout', 'feat/py']);
		const conflicts = startConflictMerge(git, 'main');

		const script = fileURLToPath(new URL('./generated-tables-merge.mjs', import.meta.url));
		const run = () =>
			spawnSync(process.execPath, [script], {
				cwd: join(dir, 'spec'),
				encoding: 'utf8',
				env: cleanGitEnv(),
			});
		const done = run();
		assert.equal(done.status, 0, done.stderr);
		assert.equal(done.stderr, '');
		assert.equal(
			done.stdout,
			`generated-tables-merge: regenerated and staged ${conflicts.join(', ')}\n`
		);
		// The tables are staged, so there is no conflict left to resolve.
		const refused = run();
		assert.equal(refused.status, 1);
		assert.equal(refused.stdout, '');
		assert.match(refused.stderr, /^generated-tables-merge: \S.*\n$/);
	});

	it('resolves conflicting generated tables when two branches update different languages on the same row', (t) => {
		const { dir, git, writeJson, commitAll, sync } = makeRepo(t);
		git(['checkout', '-b', 'feat/python-idem']);
		const py = JSON.parse(readFileSync(join(dir, 'spec/capabilities/python.json'), 'utf8'));
		py.capabilities['idem.key'] = { status: 'yes', note: 'py key', evidence: ['packages/py/a.py'] };
		py.capabilities['idem.step'] = {
			status: 'yes',
			note: 'py step',
			evidence: ['packages/py/a.py'],
		};
		writeJson('spec/capabilities/python.json', py);
		sync();
		commitAll('feat(python): idempotency');

		git(['checkout', 'main']);
		const cpp = JSON.parse(readFileSync(join(dir, 'spec/capabilities/cpp.json'), 'utf8'));
		cpp.capabilities['idem.key'] = {
			status: 'yes',
			note: 'cpp key',
			evidence: ['packages/cpp/a.cpp'],
		};
		cpp.capabilities['idem.step'] = {
			status: 'yes',
			note: 'cpp step',
			evidence: ['packages/cpp/a.cpp'],
		};
		writeJson('spec/capabilities/cpp.json', cpp);
		sync();
		commitAll('feat(cpp): idempotency');

		git(['checkout', 'feat/python-idem']);
		const unmerged = startConflictMerge(git, 'main');
		assert.deepEqual(unmerged, ['docs/language-parity.md', 'spec/idempotency.md']);

		const resolved = resolve(git, dir);
		assert.deepEqual(resolved, ['docs/language-parity.md', 'spec/idempotency.md']);
		assert.equal(git(['diff', '--name-only', '--diff-filter=U']).trim(), '');
		git(['commit', '--no-edit']);

		const parity = readFileSync(join(dir, 'docs/language-parity.md'), 'utf8');
		assert.match(parity, /\| `idempotency` 1\.0 \| Yes \| Yes \|/);
		assert.match(parity, /\| Idempotency key \| Yes: py key \| Yes: cpp key \|/);
		assert.match(parity, /\| Idempotency step \| Yes: py step \| Yes: cpp step \|/);
		const idemSpec = readFileSync(join(dir, 'spec/idempotency.md'), 'utf8');
		assert.match(idemSpec, /\| Python \| Yes: py key \| Yes: py step \|/);
		assert.match(idemSpec, /\| C\+\+ \| Yes: cpp key \| Yes: cpp step \|/);
		assert.deepEqual(checkCapabilities({ root: dir, write: false }).problems, []);
		assert.deepEqual(checkSpecRegistry(dir, { write: false }).problems, []);
	});

	it('resolves aggregated spec-registry:languages cells deterministically when inputs merge cleanly', (t) => {
		const { dir, git, writeJson, commitAll, sync } = makeRepo(t);
		git(['checkout', '-b', 'feat/py-step']);
		const pyBranch = JSON.parse(readFileSync(join(dir, 'spec/capabilities/python.json'), 'utf8'));
		pyBranch.capabilities['idem.step'] = {
			status: 'yes',
			note: 'py step',
			evidence: ['packages/py/a.py'],
		};
		writeJson('spec/capabilities/python.json', pyBranch);
		sync();
		commitAll('feat(python): step');

		git(['checkout', 'main']);
		const pyMain = JSON.parse(readFileSync(join(dir, 'spec/capabilities/python.json'), 'utf8'));
		pyMain.capabilities['idem.key'] = {
			status: 'yes',
			note: 'py key',
			evidence: ['packages/py/a.py'],
		};
		writeJson('spec/capabilities/python.json', pyMain);
		sync();
		commitAll('feat(python): key');

		git(['checkout', 'feat/py-step']);
		const unmerged = startConflictMerge(git, 'main');
		assert.ok(!unmerged.includes('spec/capabilities/python.json'));
		assert.ok(unmerged.includes('docs/language-parity.md'));

		const resolved = resolve(git, dir);
		assert.deepEqual(resolved, unmerged);
		assert.equal(git(['diff', '--name-only', '--diff-filter=U']).trim(), '');
		git(['commit', '--no-edit']);

		const parity = readFileSync(join(dir, 'docs/language-parity.md'), 'utf8');
		assert.match(parity, /\| `idempotency` 1\.0 \| Yes \| No \|/);
		assert.deepEqual(checkCapabilities({ root: dir, write: false }).problems, []);
		assert.deepEqual(checkSpecRegistry(dir, { write: false }).problems, []);
	});

	it('refuses when a generator input (manifest or spec/VERSION) is unmerged', (t) => {
		const { dir, git, writeJson, commitAll, sync } = makeRepo(t);
		git(['checkout', '-b', 'feat/py-key-a']);
		const pyA = JSON.parse(readFileSync(join(dir, 'spec/capabilities/python.json'), 'utf8'));
		pyA.capabilities['idem.key'] = {
			status: 'yes',
			note: 'branch a',
			evidence: ['packages/py/a.py'],
		};
		writeJson('spec/capabilities/python.json', pyA);
		sync();
		commitAll('feat(python): key a');

		git(['checkout', 'main']);
		const pyB = JSON.parse(readFileSync(join(dir, 'spec/capabilities/python.json'), 'utf8'));
		pyB.capabilities['idem.key'] = {
			status: 'partial',
			note: 'main b',
			evidence: ['packages/py/a.py'],
		};
		writeJson('spec/capabilities/python.json', pyB);
		sync();
		commitAll('feat(python): key b');

		git(['checkout', 'feat/py-key-a']);
		const unmerged = startConflictMerge(git, 'main');
		assert.ok(unmerged.includes('spec/capabilities/python.json'));
		assert.throws(
			() => resolve(git, dir, { onlyOwn: true }),
			(err) => err instanceof GeneratedTableConflict && /generator input/.test(err.message)
		);
	});

	it('preserves non-conflicting prose edits outside generated regions and refuses prose conflicts', (t) => {
		const { dir, git, write, writeJson, commitAll, sync } = makeRepo(t);
		git(['checkout', '-b', 'feat/prose-and-table']);
		const py = JSON.parse(readFileSync(join(dir, 'spec/capabilities/python.json'), 'utf8'));
		py.capabilities['idem.key'] = { status: 'yes', note: 'py key', evidence: ['packages/py/a.py'] };
		writeJson('spec/capabilities/python.json', py);
		sync();
		const branchParity = readFileSync(join(dir, 'docs/language-parity.md'), 'utf8').replace(
			'Footer prose line.',
			'Footer prose line updated by branch.'
		);
		write('docs/language-parity.md', branchParity);
		commitAll('feat: branch prose and table');

		git(['checkout', 'main']);
		const cpp = JSON.parse(readFileSync(join(dir, 'spec/capabilities/cpp.json'), 'utf8'));
		cpp.capabilities['idem.key'] = {
			status: 'yes',
			note: 'cpp key',
			evidence: ['packages/cpp/a.cpp'],
		};
		writeJson('spec/capabilities/cpp.json', cpp);
		sync();
		const mainParity = readFileSync(join(dir, 'docs/language-parity.md'), 'utf8').replace(
			'Intro prose line 1.',
			'Intro prose line updated by main.'
		);
		write('docs/language-parity.md', mainParity);
		commitAll('feat: main prose and table');

		git(['checkout', 'feat/prose-and-table']);
		startConflictMerge(git, 'main');
		resolve(git, dir);
		const merged = readFileSync(join(dir, 'docs/language-parity.md'), 'utf8');
		assert.match(merged, /Intro prose line updated by main\./);
		assert.match(merged, /Footer prose line updated by branch\./);
		assert.match(merged, /\| Idempotency key \| Yes: py key \| Yes: cpp key \|/);
		git(['commit', '--no-edit']);

		git(['checkout', '-b', 'feat/prose-conflict', 'HEAD~1']);
		const branchConflict = readFileSync(join(dir, 'docs/language-parity.md'), 'utf8').replace(
			'Intro prose line 1.',
			'Intro prose line competing edit.'
		);
		write('docs/language-parity.md', branchConflict);
		commitAll('docs: competing intro prose');
		startConflictMerge(git, 'main');
		const before = readFileSync(join(dir, 'docs/language-parity.md'), 'utf8');
		assert.throws(
			() => resolve(git, dir),
			(err) =>
				err instanceof GeneratedTableConflict && /conflict outside generated/.test(err.message)
		);
		assert.equal(readFileSync(join(dir, 'docs/language-parity.md'), 'utf8'), before);
	});

	it('refuses when main had stale generated drift outside the branch rows', (t) => {
		const { dir, git, write, writeJson, commitAll, sync } = makeRepo(t);
		git(['checkout', '-b', 'feat/py-only']);
		const py = JSON.parse(readFileSync(join(dir, 'spec/capabilities/python.json'), 'utf8'));
		py.capabilities['idem.key'] = { status: 'yes', note: 'py key', evidence: ['packages/py/a.py'] };
		writeJson('spec/capabilities/python.json', py);
		sync();
		commitAll('feat(python): idem.key');

		git(['checkout', 'main']);
		const cpp = JSON.parse(readFileSync(join(dir, 'spec/capabilities/cpp.json'), 'utf8'));
		cpp.capabilities['idem.key'] = {
			status: 'yes',
			note: 'cpp key',
			evidence: ['packages/cpp/a.cpp'],
		};
		writeJson('spec/capabilities/cpp.json', cpp);
		sync();
		const stale = readFileSync(join(dir, 'docs/language-parity.md'), 'utf8').replace(
			'| Core one | Yes: ready | Yes: ready |',
			'| Core one | Yes: stale | Yes: ready |'
		);
		write('docs/language-parity.md', stale);
		commitAll('feat(cpp): idem.key with stale core.one row');

		git(['checkout', 'feat/py-only']);
		startConflictMerge(git, 'main');
		const before = readFileSync(join(dir, 'docs/language-parity.md'), 'utf8');
		assert.throws(
			() => resolve(git, dir),
			(err) =>
				err instanceof GeneratedTableConflict &&
				/differs from main although the branch did not change it/.test(err.message)
		);
		assert.equal(readFileSync(join(dir, 'docs/language-parity.md'), 'utf8'), before);
	});

	it('enforces cell-by-cell diffs, row order, identical-edit merges, and exact aggregate rollups', () => {
		// Same-cell competing edits rejected in non-aggregate tables.
		const base = '| Feature | Python | C++ |\n| --- | --- | --- |\n| Key | No | No |';
		const ours = '| Feature | Python | C++ |\n| --- | --- | --- |\n| Key | Yes: A | No |';
		const theirs = '| Feature | Python | C++ |\n| --- | --- | --- |\n| Key | Yes: B | No |';
		const merged = '| Feature | Python | C++ |\n| --- | --- | --- |\n| Key | Yes: A | No |';
		assert.throws(
			() =>
				verifyRegionDiff(
					'docs/language-parity.md',
					'capabilities:parity.core',
					base,
					ours,
					theirs,
					merged
				),
			(err) =>
				err instanceof GeneratedTableConflict &&
				/changed on both main and the branch/.test(err.message)
		);

		// Identical Python edit on both sides + main C++ edit on same row -> merged === main is VALID.
		const sameBase = '| Feature | Python | C++ |\n| --- | --- | --- |\n| Key | No | No |';
		const sameOurs = '| Feature | Python | C++ |\n| --- | --- | --- |\n| Key | Yes: py | No |';
		const sameTheirs =
			'| Feature | Python | C++ |\n| --- | --- | --- |\n| Key | Yes: py | Yes: cpp |';
		verifyRegionDiff(
			'docs/language-parity.md',
			'capabilities:parity.core',
			sameBase,
			sameOurs,
			sameTheirs,
			sameTheirs
		);

		// Unexpected row reordering when base/ours/theirs share order -> REJECTED.
		const ordBase =
			'| Feature | Python | C++ |\n| --- | --- | --- |\n| A | No | No |\n| B | No | No |';
		const ordOurs =
			'| Feature | Python | C++ |\n| --- | --- | --- |\n| A | Yes | No |\n| B | No | No |';
		const ordTheirs =
			'| Feature | Python | C++ |\n| --- | --- | --- |\n| A | No | Yes |\n| B | No | No |';
		const ordReversed =
			'| Feature | Python | C++ |\n| --- | --- | --- |\n| B | No | No |\n| A | Yes | Yes |';
		assert.throws(
			() =>
				verifyRegionDiff(
					'docs/language-parity.md',
					'capabilities:parity.core',
					ordBase,
					ordOurs,
					ordTheirs,
					ordReversed
				),
			(err) => err instanceof GeneratedTableConflict && /reordered unexpectedly/.test(err.message)
		);

		// Aggregate rollup: valid 2-of-2 -> Yes accepted; regressed No when both advanced -> REJECTED.
		const aggBase = '|  | Python | C++ |\n| --- | --- | --- |\n| `idempotency` 1.0 | No | No |';
		const aggOurs =
			'|  | Python | C++ |\n| --- | --- | --- |\n| `idempotency` 1.0 | Partial (1 of 2) | No |';
		const aggTheirs =
			'|  | Python | C++ |\n| --- | --- | --- |\n| `idempotency` 1.0 | Partial (1 of 2) | No |';
		const aggMergedOk =
			'|  | Python | C++ |\n| --- | --- | --- |\n| `idempotency` 1.0 | Yes | No |';
		verifyRegionDiff(
			'docs/language-parity.md',
			'spec-registry:languages',
			aggBase,
			aggOurs,
			aggTheirs,
			aggMergedOk
		);

		const aggOurs3 =
			'|  | Python | C++ |\n| --- | --- | --- |\n| `idempotency` 1.0 | Partial (1 of 3) | No |';
		const aggTheirs3 =
			'|  | Python | C++ |\n| --- | --- | --- |\n| `idempotency` 1.0 | Partial (1 of 3) | No |';
		assert.throws(
			() =>
				verifyRegionDiff(
					'docs/language-parity.md',
					'spec-registry:languages',
					aggBase,
					aggOurs3,
					aggTheirs3,
					aggBase
				),
			(err) =>
				err instanceof GeneratedTableConflict &&
				/branch edit was lost|expected combined count/.test(err.message)
		);

		// With expectedAggregate: reject lost branch edit even when mc === tc === oc,
		// and accept valid superset merge when mc === tc === want (e.g., main completed both caps).
		const expectedYes = new Map([['`idempotency` 1.0\u00001', 'Yes']]);
		assert.throws(
			() =>
				verifyRegionDiff(
					'docs/language-parity.md',
					'spec-registry:languages',
					aggBase,
					aggOurs,
					aggTheirs,
					aggTheirs,
					{ expectedAggregate: expectedYes }
				),
			(err) =>
				err instanceof GeneratedTableConflict && /expected derived summary "Yes"/.test(err.message)
		);
		verifyRegionDiff(
			'docs/language-parity.md',
			'spec-registry:languages',
			aggBase,
			aggOurs,
			aggMergedOk,
			aggMergedOk,
			{ expectedAggregate: expectedYes }
		);
	});

	it('rejects traversal paths and live or dangling symlinks in catalog-supplied table paths', (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'afd-gen-tables-safe-'));
		const outside = mkdtempSync(join(tmpdir(), 'afd-gen-tables-outside-'));
		t.after(() => {
			rmSync(dir, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		});
		writeFileSync(join(outside, 'secret.md'), 'outside\n', 'utf8');
		mkdirSync(join(dir, 'spec/capabilities'), { recursive: true });
		symlinkSync(join(outside, 'secret.md'), join(dir, 'spec/link.md'));
		symlinkSync(join(outside, 'dangling-target.md'), join(dir, 'spec/dangling.md'));

		assert.throws(
			() => assertSafeCheckoutPath(dir, '../outside/secret.md'),
			(err) => err instanceof GeneratedTableConflict && /unsafe/.test(err.message)
		);
		assert.throws(
			() => assertSafeCheckoutPath(dir, 'spec/link.md'),
			(err) => err instanceof GeneratedTableConflict && /symlink/.test(err.message)
		);
		assert.throws(
			() => assertSafeCheckoutPath(dir, 'spec/dangling.md'),
			(err) => err instanceof GeneratedTableConflict && /symlink/.test(err.message)
		);
		writeFileSync(
			join(dir, 'spec/capabilities/catalog.json'),
			JSON.stringify({ tables: [{ id: 'x', file: 'spec/link.md' }] }),
			'utf8'
		);
		assert.throws(
			() => ownedGeneratedFiles(dir),
			(err) => err instanceof GeneratedTableConflict && /symlink/.test(err.message)
		);
	});

	it('composes with provenance-merge --only-own when both conflict in the same merge', (t) => {
		const { dir, git, write, writeJson, commitAll, sync } = makeRepo(t);
		write('endpoints/botcore/a.txt', 'a\n');
		write('endpoints/botcore/b.txt', 'b\n');
		const baseAdapt = {
			files: [
				{
					path: 'a.txt',
					upstream_sha256: null,
					staged_sha256: null,
					current_import_sha256: '0'.repeat(64),
					stage_classification: 'not-in-staging',
					import_classification: 'added-after-staging',
					stage_reason: 'local',
					import_reason: 'initial',
				},
			],
		};
		const baseProv = { records: { adaptations: { manifest: 'adaptations.json' } } };
		writeJson('endpoints/botcore/provenance/adaptations.json', baseAdapt);
		writeJson('endpoints/botcore/provenance/provenance.json', baseProv);
		writeJson('endpoints/botcore/src/botcore/provenance/adaptations.json', baseAdapt);
		writeJson('endpoints/botcore/src/botcore/provenance/provenance.json', baseProv);
		commitAll('chore: add provenance fixture');

		git(['checkout', '-b', 'feat/both']);
		const py = JSON.parse(readFileSync(join(dir, 'spec/capabilities/python.json'), 'utf8'));
		py.capabilities['idem.key'] = { status: 'yes', note: 'py key', evidence: ['packages/py/a.py'] };
		writeJson('spec/capabilities/python.json', py);
		sync();
		const oursAdapt = structuredClone(baseAdapt);
		oursAdapt.files.push({
			path: 'b.txt',
			upstream_sha256: null,
			staged_sha256: null,
			current_import_sha256: '1'.repeat(64),
			stage_classification: 'not-in-staging',
			import_classification: 'added-after-staging',
			stage_reason: 'local',
			import_reason: 'branch edit',
		});
		writeJson('endpoints/botcore/provenance/adaptations.json', oursAdapt);
		writeJson('endpoints/botcore/src/botcore/provenance/adaptations.json', oursAdapt);
		commitAll('feat: branch provenance + table');

		git(['checkout', 'main']);
		const cpp = JSON.parse(readFileSync(join(dir, 'spec/capabilities/cpp.json'), 'utf8'));
		cpp.capabilities['idem.key'] = {
			status: 'yes',
			note: 'cpp key',
			evidence: ['packages/cpp/a.cpp'],
		};
		writeJson('spec/capabilities/cpp.json', cpp);
		sync();
		const theirsAdapt = structuredClone(baseAdapt);
		theirsAdapt.files.push({
			path: 'c.txt',
			upstream_sha256: null,
			staged_sha256: null,
			current_import_sha256: '2'.repeat(64),
			stage_classification: 'not-in-staging',
			import_classification: 'added-after-staging',
			stage_reason: 'local',
			import_reason: 'main edit',
		});
		writeJson('endpoints/botcore/provenance/adaptations.json', theirsAdapt);
		writeJson('endpoints/botcore/src/botcore/provenance/adaptations.json', theirsAdapt);
		commitAll('feat: main provenance + table');

		git(['checkout', 'feat/both']);
		const unmerged = startConflictMerge(git, 'main');
		assert.ok(unmerged.includes('docs/language-parity.md'));
		assert.ok(unmerged.includes('endpoints/botcore/provenance/adaptations.json'));

		assert.throws(() => resolve(git, dir), GeneratedTableConflict);

		resolveProvenance(git, dir, { onlyOwn: true });
		resolve(git, dir, { onlyOwn: true });
		assert.equal(git(['diff', '--name-only', '--diff-filter=U']).trim(), '');
		git(['commit', '--no-edit']);
	});
});
