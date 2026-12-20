/**
 * Removing an archived feature's dead `docs/features/active/<name>/scenarios/**` path filter
 * (lushly-dev/afd#4961). The workflow guard exempts the removal only when git proves a complete
 * one-for-one active-to-complete move whose every file the replacement covers on both
 * `pull_request` and `push`, with nothing tracked left under the old path. Every other case keeps
 * the standing `trigger-narrowed` decision requirement.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { checkFolder, FOLDER } from './gate-decisions.mjs';
import { proveArchivedScenarioMove } from './gate-decisions-base.mjs';
import { parseWorkflow } from './gate-decisions-workflows.mjs';

const env = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') && name !== 'CI')
);
const made = [];
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const ACTIVE = 'docs/features/active/bench/scenarios';
const COMPLETE = 'docs/features/complete/bench/scenarios';
const OLD = `${ACTIVE}/**`;
const NEW = `${COMPLETE}/**`;
const WORKFLOW = '.github/workflows/scenarios.yml';
const SCENARIOS = ['plant-a-bed.scenario.yaml', 'fixtures/bed.json'];

/** A workflow whose `pull_request` and `push` path lists are given (null drops the event). */
function workflow({ pr, push }) {
	const list = (paths) => paths.map((one) => `      - '${one}'`).join('\n');
	const events = [];
	if (pr) events.push(`  pull_request:\n    paths:\n${list(pr)}`);
	if (push) events.push(`  push:\n    branches: [main]\n    paths:\n${list(push)}`);
	return `name: Scenarios\non:\n${events.join('\n')}\njobs:\n  test:\n    name: Test\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo test\n`;
}

const both = (paths) => workflow({ pr: paths, push: paths });

function repository(dir = realpathSync(mkdtempSync(join(tmpdir(), 'archived-moves-')))) {
	made.push(dir);
	const git = (args, input) =>
		execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], {
			cwd: dir,
			encoding: 'utf8',
			env,
			input,
			stdio: 'pipe',
		});
	const write = (path, text) => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	};
	const commit = (message) => {
		git(['add', '-A']);
		git(['commit', '-q', '--allow-empty', '-m', message]);
		return git(['rev-parse', 'HEAD']).trim();
	};
	const move = (names = SCENARIOS) => {
		for (const name of names) {
			mkdirSync(dirname(join(dir, COMPLETE, name)), { recursive: true });
			git(['mv', `${ACTIVE}/${name}`, `${COMPLETE}/${name}`]);
		}
	};
	const check = (base = 'main') => checkFolder({ root: dir, git, env: { AFD_BASE: base } });
	return { dir, git, write, commit, move, check };
}

/** `main` holds the live feature: scenarios under active/ and the old glob in both events. */
function liveFeature(names = SCENARIOS) {
	const repo = repository();
	repo.git(['init', '-q', '-b', 'main']);
	repo.write(`${FOLDER}/README.md`, '# Gate decisions\n');
	repo.write('src/bed.mjs', 'export const bed = 1;\n');
	for (const name of names) repo.write(`${ACTIVE}/${name}`, `${name}\n`);
	repo.write(WORKFLOW, both(['src/**', OLD]));
	repo.commit('feat: bench');
	return repo;
}

/** `main` also holds the archive commit, which kept the old glob beside the new one. */
function archivedFeature() {
	const repo = liveFeature();
	repo.move();
	repo.write(WORKFLOW, both(['src/**', OLD, NEW]));
	repo.commit('docs: archive bench to complete/');
	return repo;
}

/** Switch to `work`, apply `change`, commit it. */
function onWork(repo, change) {
	repo.git(['switch', '-q', '-c', 'work']);
	change(repo);
	repo.commit('ci: drop the archived filter');
	return repo;
}

const narrowed = (problems, event) =>
	problems.filter((one) =>
		one.includes(`narrowed ${event}.paths by removing "docs/features/active/bench/scenarios/**"`)
	);

function assertRefused(problems, reason) {
	for (const event of ['pull_request', 'push']) {
		const hits = narrowed(problems, event);
		assert.equal(hits.length, 1, `${event} removal still needs a decision: ${problems.join('\n')}`);
		assert.match(hits[0], /with no gate decision entry/);
		assert.match(hits[0], reason);
	}
}

// The guard reads the index. Windows cannot create these names on disk. Feed the exact
// bytes to Git in the disposable repo, relaxing its path check for this index write only.
// Nothing checks out the entry or changes the repository's configuration.
function stageName(repo, name) {
	const blob = repo.git(['rev-parse', 'HEAD:src/bed.mjs']).trim();
	repo.git(
		['-c', 'core.protectNTFS=false', 'update-index', '-z', '--index-info'],
		Buffer.concat([Buffer.from(`100644 ${blob}\t${ACTIVE}/`), name, Buffer.from([0])])
	);
}

describe('archived scenario filter: proved moves', () => {
	it('drops the old glob when the move happens in the same change', () => {
		const repo = onWork(liveFeature(), (r) => {
			r.move();
			r.write(WORKFLOW, both(['src/**', NEW]));
		});
		assert.deepEqual(repo.check().problems, []);
	});

	it('drops the old glob when an earlier commit on the base made the move', () => {
		const repo = onWork(archivedFeature(), (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		const { problems, notes } = repo.check();
		assert.deepEqual(problems, []);
		assert.ok(
			notes.some((note) => note.includes(OLD) && note.includes('2 files')),
			`the proof is reported: ${notes.join('\n')}`
		);
	});

	it('pins every source to its destination and the commits it read', () => {
		const repo = archivedFeature();
		const base = repo.git(['rev-parse', 'HEAD']).trim();
		const parent = repo.git(['rev-parse', 'HEAD^']).trim();
		onWork(repo, (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		const result = proveArchivedScenarioMove({
			git: repo.git,
			base,
			pattern: OLD,
			before: parseWorkflow(both(['src/**', OLD, NEW])),
			after: parseWorkflow(both(['src/**', NEW])),
		});
		assert.equal(result.proved, true, result.reason);
		assert.equal(result.source, parent);
		assert.equal(result.destination, base);
		assert.deepEqual(result.moves, [
			[`${ACTIVE}/fixtures/bed.json`, `${COMPLETE}/fixtures/bed.json`],
			[`${ACTIVE}/plant-a-bed.scenario.yaml`, `${COMPLETE}/plant-a-bed.scenario.yaml`],
		]);
	});

	it('still requires a decision for a real narrowing beside a proved move', () => {
		const repo = onWork(archivedFeature(), (r) => r.write(WORKFLOW, both([NEW])));
		const { problems } = repo.check();
		assert.equal(narrowed(problems, 'pull_request').length, 0);
		assert.equal(narrowed(problems, 'push').length, 0);
		for (const event of ['pull_request', 'push']) {
			assert.ok(
				problems.some((one) => one.includes(`narrowed ${event}.paths by removing "src/**"`)),
				problems.join('\n')
			);
		}
	});
});

describe('archived scenario filter: refused without proof', () => {
	it('refuses when the old path never held a tracked file (an empty source)', () => {
		const repo = repository();
		repo.git(['init', '-q', '-b', 'main']);
		repo.write(`${FOLDER}/README.md`, '# Gate decisions\n');
		for (const name of SCENARIOS) repo.write(`${COMPLETE}/${name}`, `${name}\n`);
		repo.write(WORKFLOW, both(['src/**', OLD, NEW]));
		repo.commit('feat: bench, born complete');
		onWork(repo, (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		assertRefused(repo.check().problems, /no commit on the base touched/);
	});

	it('refuses when the history holding the move is missing (a shallow clone)', () => {
		const origin = archivedFeature();
		const dir = realpathSync(mkdtempSync(join(tmpdir(), 'archived-moves-shallow-')));
		rmSync(dir, { recursive: true });
		execFileSync('git', ['clone', '-q', '--depth', '1', `file://${origin.dir}`, dir], { env });
		const repo = repository(dir);
		onWork(repo, (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		assertRefused(repo.check().problems, /no commit on the base touched/);
	});

	it('refuses a partial archive when a depth-two boundary hides an earlier deletion', () => {
		const origin = liveFeature([...SCENARIOS, 'lost.scenario.yaml']);
		origin.git(['rm', '-q', `${ACTIVE}/lost.scenario.yaml`]);
		origin.commit('docs: delete one scenario');
		origin.move();
		origin.write(WORKFLOW, both(['src/**', OLD, NEW]));
		origin.commit('docs: archive the remaining scenarios');

		const repo = repository();
		repo.git(['clone', '-q', '--no-local', '--depth', '2', origin.dir, '.']);
		assert.equal(repo.git(['rev-list', '--count', 'HEAD']).trim(), '2');
		onWork(repo, (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		assertRefused(
			repo.check().problems,
			new RegExp(`the history is shallow, so earlier removals from ${ACTIVE} cannot be read`)
		);
	});

	it('refuses when the move commit has no parent to read', () => {
		const repo = archivedFeature();
		const base = repo.git(['rev-parse', 'HEAD']).trim();
		const result = proveArchivedScenarioMove({
			git: (args) => {
				// A grafted boundary: git log names the move commit but reports no parent.
				if (args[0] === 'log') return `${base}\u0000\n`;
				return repo.git(args);
			},
			base,
			pattern: OLD,
			before: parseWorkflow(both(['src/**', OLD, NEW])),
			after: parseWorkflow(both(['src/**', NEW])),
		});
		assert.equal(result.proved, false);
		assert.match(result.reason, /has no single parent/);
	});

	it('refuses a partial move: one scenario deleted instead of moved', () => {
		const repo = onWork(liveFeature(), (r) => {
			r.move([SCENARIOS[0]]);
			r.git(['rm', '-q', `${ACTIVE}/${SCENARIOS[1]}`]);
			r.write(WORKFLOW, both(['src/**', NEW]));
		});
		assertRefused(repo.check().problems, /fixtures\/bed\.json has no destination/);
	});

	it('refuses a partial move made by an earlier commit', () => {
		const repo = liveFeature();
		repo.move([SCENARIOS[0]]);
		repo.git(['rm', '-q', `${ACTIVE}/${SCENARIOS[1]}`]);
		repo.write(WORKFLOW, both(['src/**', OLD, NEW]));
		repo.commit('docs: archive bench, dropping a fixture');
		onWork(repo, (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		assertRefused(repo.check().problems, /fixtures\/bed\.json has no destination/);
	});

	it('refuses a move onto a destination that already existed', () => {
		const repo = liveFeature();
		repo.write(`${COMPLETE}/${SCENARIOS[1]}`, 'older copy\n');
		repo.commit('docs: an older copy under complete/');
		onWork(repo, (r) => {
			r.git(['rm', '-q', `${COMPLETE}/${SCENARIOS[1]}`]);
			r.move();
			r.write(WORKFLOW, both(['src/**', NEW]));
		});
		assertRefused(repo.check().problems, /already held a place under complete/);
	});

	it('refuses while a tracked file still matches the old path at HEAD', () => {
		const repo = onWork(liveFeature(), (r) => {
			r.move([SCENARIOS[0]]);
			r.write(WORKFLOW, both(['src/**', NEW]));
		});
		assertRefused(repo.check().problems, /still tracked under the old path/);
	});

	it('refuses while the index stages a file under the old path', () => {
		const repo = onWork(archivedFeature(), (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		repo.write(`${ACTIVE}/late.scenario.yaml`, 'late\n');
		repo.git(['add', ACTIVE]);
		assertRefused(repo.check().problems, /still tracked under the old path/);
	});

	it('refuses while HEAD tracks a file under the old path that the index unstages', () => {
		const repo = onWork(liveFeature(), (r) => {
			r.move([SCENARIOS[0]]);
			r.write(WORKFLOW, both(['src/**', NEW]));
		});
		repo.git(['rm', '-q', '--cached', `${ACTIVE}/${SCENARIOS[1]}`]);
		assertRefused(repo.check().problems, /still tracked under the old path/);
	});

	it('refuses a move that changes a file on the way', () => {
		const repo = onWork(liveFeature(), (r) => {
			r.move();
			r.write(`${COMPLETE}/${SCENARIOS[1]}`, 'edited in the move\n');
			r.write(WORKFLOW, both(['src/**', NEW]));
		});
		assertRefused(repo.check().problems, /fixtures\/bed\.json changed mode or content/);
	});

	it('refuses an archive split over two commits', () => {
		const repo = liveFeature();
		repo.move([SCENARIOS[1]]);
		repo.commit('docs: move the fixture first');
		repo.move([SCENARIOS[0]]);
		repo.write(WORKFLOW, both(['src/**', OLD, NEW]));
		repo.commit('docs: archive bench to complete/');
		onWork(repo, (r) => r.write(WORKFLOW, both(['src/**', `${COMPLETE}/*.scenario.yaml`])));
		assertRefused(repo.check().problems, /an earlier commit removed files/);
	});

	it('refuses when a moved file has since left its destination', () => {
		const repo = archivedFeature();
		repo.git(['mv', `${COMPLETE}/${SCENARIOS[1]}`, 'docs/bed.json']);
		repo.commit('docs: move the fixture out');
		onWork(repo, (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		assertRefused(repo.check().problems, /fixtures\/bed\.json is no longer tracked/);
	});

	it('refuses when the index unstages a moved file that HEAD still tracks', () => {
		const repo = onWork(archivedFeature(), (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		repo.git(['rm', '-q', '--cached', `${COMPLETE}/${SCENARIOS[1]}`]);
		assertRefused(repo.check().problems, /fixtures\/bed\.json is no longer tracked/);
	});

	it('refuses when HEAD dropped a moved file that only the index holds again', () => {
		const repo = onWork(archivedFeature(), (r) => {
			r.git(['rm', '-q', `${COMPLETE}/${SCENARIOS[1]}`]);
			r.write(WORKFLOW, both(['src/**', NEW]));
		});
		repo.write(`${COMPLETE}/${SCENARIOS[1]}`, `${SCENARIOS[1]}\n`);
		repo.git(['add', COMPLETE]);
		assertRefused(repo.check().problems, /fixtures\/bed\.json is no longer tracked/);
	});

	it('refuses a replacement that uses filter syntax the proof does not model', () => {
		const repo = onWork(archivedFeature(), (r) =>
			r.write(WORKFLOW, both(['src/**', NEW, `!${COMPLETE}/fixtures/[a-z]ed.json`]))
		);
		const result = proveArchivedScenarioMove({
			git: repo.git,
			base: 'main',
			pattern: OLD,
			before: parseWorkflow(both(['src/**', OLD, NEW])),
			after: parseWorkflow(both(['src/**', NEW, `!${COMPLETE}/fixtures/[a-z]ed.json`])),
		});
		assert.equal(result.proved, false);
		assert.match(result.reason, /syntax this proof does not model/);
	});

	it('refuses while the index tracks a file whose name holds a line break', () => {
		const repo = onWork(archivedFeature(), (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		stageName(repo, Buffer.from('two\nlines.yaml'));
		assertRefused(repo.check().problems, /cannot be compared/);
	});

	it('refuses a file name git cannot hand over as text', () => {
		const repo = onWork(archivedFeature(), (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		stageName(
			repo,
			Buffer.concat([Buffer.from('bad-'), Buffer.from([0xff]), Buffer.from('.yaml')])
		);
		assertRefused(repo.check().problems, /cannot be compared/);
	});

	it('refuses when an earlier commit deleted a scenario before the move', () => {
		const repo = liveFeature();
		repo.git(['rm', '-q', `${ACTIVE}/${SCENARIOS[1]}`]);
		repo.commit('docs: drop the fixture');
		repo.move([SCENARIOS[0]]);
		repo.write(WORKFLOW, both(['src/**', OLD, NEW]));
		repo.commit('docs: archive bench to complete/');
		onWork(repo, (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		assertRefused(repo.check().problems, /an earlier commit removed files/);
	});

	it('refuses an in-change move when the base already removed a scenario', () => {
		const repo = liveFeature();
		repo.git(['rm', '-q', `${ACTIVE}/${SCENARIOS[1]}`]);
		repo.commit('docs: drop the fixture');
		onWork(repo, (r) => {
			r.move([SCENARIOS[0]]);
			r.write(WORKFLOW, both(['src/**', NEW]));
		});
		assertRefused(repo.check().problems, /an earlier commit removed files/);
	});

	it('refuses while the index tracks a file whose name holds a line separator', () => {
		const repo = onWork(archivedFeature(), (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		repo.write(`${ACTIVE}/a\u2028b.yaml`, 'late\n');
		repo.git(['add', ACTIVE]);
		assertRefused(repo.check().problems, /cannot be compared/);
	});

	it('refuses when a merge commit itself deleted a scenario before the move', () => {
		const repo = liveFeature();
		repo.git(['switch', '-q', '-c', 'side']);
		repo.write('src/side.mjs', 'export const side = 1;\n');
		repo.commit('feat: side');
		repo.git(['switch', '-q', 'main']);
		repo.git(['merge', '-q', '--no-ff', '--no-commit', 'side']);
		repo.git(['rm', '-q', `${ACTIVE}/${SCENARIOS[1]}`]);
		repo.git(['commit', '-q', '-m', 'Merge side, dropping the fixture']);
		repo.move([SCENARIOS[0]]);
		repo.write(WORKFLOW, both(['src/**', OLD, NEW]));
		repo.commit('docs: archive bench to complete/');
		onWork(repo, (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		assertRefused(repo.check().problems, /an earlier commit removed files/);
	});

	it('refuses when a merge dropped a scenario its side branch never had', () => {
		const repo = repository();
		repo.git(['init', '-q', '-b', 'main']);
		repo.write(`${FOLDER}/README.md`, '# Gate decisions\n');
		repo.write(`${ACTIVE}/${SCENARIOS[0]}`, `${SCENARIOS[0]}\n`);
		repo.write(WORKFLOW, both(['src/**', OLD]));
		repo.commit('feat: bench');
		repo.git(['switch', '-q', '-c', 'side']);
		repo.write('src/side.mjs', 'export const side = 1;\n');
		repo.commit('feat: side');
		repo.git(['switch', '-q', 'main']);
		repo.write(`${ACTIVE}/${SCENARIOS[1]}`, `${SCENARIOS[1]}\n`);
		repo.commit('test: a fixture');
		// The merge matches its second parent in the old folder, which plain history hides.
		repo.git(['merge', '-q', '--no-ff', '--no-commit', 'side']);
		repo.git(['rm', '-q', `${ACTIVE}/${SCENARIOS[1]}`]);
		repo.git(['commit', '-q', '-m', 'Merge side, dropping the fixture']);
		repo.move([SCENARIOS[0]]);
		repo.write(WORKFLOW, both(['src/**', OLD, NEW]));
		repo.commit('docs: archive bench to complete/');
		onWork(repo, (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		assertRefused(repo.check().problems, /an earlier commit removed files/);
	});

	it('refuses when the replacement misses a moved file', () => {
		const repo = onWork(archivedFeature(), (r) =>
			r.write(WORKFLOW, both(['src/**', `${COMPLETE}/*.scenario.yaml`]))
		);
		assertRefused(repo.check().problems, /does not cover .*fixtures\/bed\.json/);
	});

	it('refuses when the replacement negates a moved file', () => {
		const negated = both(['src/**', NEW, `!${COMPLETE}/fixtures/**`]);
		const repo = onWork(archivedFeature(), (r) => r.write(WORKFLOW, negated));
		const { problems } = repo.check();
		for (const event of ['pull_request', 'push']) {
			assert.ok(
				problems.some((one) => one.includes(`narrowed ${event}.paths by adding negation`)),
				problems.join('\n')
			);
		}
		const result = proveArchivedScenarioMove({
			git: repo.git,
			base: 'main',
			pattern: OLD,
			before: parseWorkflow(both(['src/**', OLD, NEW])),
			after: parseWorkflow(negated),
		});
		assert.equal(result.proved, false);
		assert.match(result.reason, /does not cover .*fixtures\/bed\.json/);
	});

	it('refuses when only pull_request drops the old glob', () => {
		const repo = onWork(archivedFeature(), (r) =>
			r.write(WORKFLOW, workflow({ pr: ['src/**', NEW], push: ['src/**', OLD, NEW] }))
		);
		const hits = narrowed(repo.check().problems, 'pull_request');
		assert.equal(hits.length, 1);
		assert.match(hits[0], /push still lists it/);
	});

	it('refuses when only pull_request covers the moved files', () => {
		const repo = onWork(archivedFeature(), (r) =>
			r.write(WORKFLOW, workflow({ pr: ['src/**', NEW], push: ['src/**'] }))
		);
		const { problems } = repo.check();
		assertRefused(problems, /push\.paths does not cover/);
	});

	it('refuses when the workflow has no push trigger to verify', () => {
		const repo = liveFeature();
		repo.move();
		repo.write(WORKFLOW, workflow({ pr: ['src/**', OLD, NEW] }));
		repo.commit('docs: archive bench to complete/');
		onWork(repo, (r) => r.write(WORKFLOW, workflow({ pr: ['src/**', NEW] })));
		const hits = narrowed(repo.check().problems, 'pull_request');
		assert.equal(hits.length, 1);
		assert.match(hits[0], /push is not a trigger/);
	});

	it('refuses a glob that is not one literal feature scenarios folder', () => {
		const wildcard = 'docs/features/active/*/scenarios/**';
		const repo = liveFeature();
		repo.move();
		repo.write(WORKFLOW, both(['src/**', wildcard, NEW]));
		repo.commit('docs: archive bench to complete/');
		onWork(repo, (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		const { problems } = repo.check();
		for (const event of ['pull_request', 'push']) {
			assert.ok(
				problems.some((one) => one.includes(`${event}.paths by removing "${wildcard}"`)),
				problems.join('\n')
			);
		}
	});

	it('keeps a merge_group paths removal a narrowing even beside a proved move', () => {
		const withQueue = (paths) =>
			both(paths).replace(
				'jobs:',
				`  merge_group:\n    paths:\n${paths.map((one) => `      - '${one}'`).join('\n')}\njobs:`
			);
		const repo = liveFeature();
		repo.move();
		repo.write(WORKFLOW, withQueue(['src/**', OLD, NEW]));
		repo.commit('docs: archive bench to complete/');
		onWork(repo, (r) => r.write(WORKFLOW, withQueue(['src/**', NEW])));
		const { problems, notes } = repo.check();
		assert.ok(
			notes.some((note) => note.includes(OLD)),
			notes.join('\n')
		);
		assert.equal(narrowed(problems, 'pull_request').length, 0);
		assert.equal(narrowed(problems, 'push').length, 0);
		assert.equal(narrowed(problems, 'merge_group').length, 1, problems.join('\n'));
	});

	it('names why a wildcard feature glob cannot be proved', () => {
		const wildcard = 'docs/features/active/*/scenarios/**';
		const result = proveArchivedScenarioMove({
			git: () => '',
			base: 'main',
			pattern: wildcard,
			before: parseWorkflow(both(['src/**', wildcard, NEW])),
			after: parseWorkflow(both(['src/**', NEW])),
		});
		assert.equal(result.proved, false);
		assert.match(result.reason, /only a literal/);
	});

	it('proves each archived glob on its own', () => {
		const repo = archivedFeature();
		const ghost = 'docs/features/active/ghost/scenarios/**';
		repo.write(WORKFLOW, both(['src/**', OLD, NEW, ghost]));
		repo.commit('ci: a filter for a feature that never had scenarios');
		onWork(repo, (r) => r.write(WORKFLOW, both(['src/**', NEW])));
		const { problems } = repo.check();
		assert.equal(narrowed(problems, 'pull_request').length, 0);
		for (const event of ['pull_request', 'push']) {
			assert.ok(
				problems.some((one) => one.includes(`${event}.paths by removing "${ghost}"`)),
				problems.join('\n')
			);
		}
	});

	it('refuses without git, as unit callers of the guard do', () => {
		const result = proveArchivedScenarioMove({
			git: () => {
				throw new Error('no repository');
			},
			base: 'main',
			pattern: OLD,
			before: parseWorkflow(both(['src/**', OLD, NEW])),
			after: parseWorkflow(both(['src/**', NEW])),
		});
		assert.equal(result.proved, false);
		assert.match(result.reason, /git could not/);
	});
});
