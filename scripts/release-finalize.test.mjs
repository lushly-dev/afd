import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPublishPlan, saveIntent } from './release-control.mjs';
import { finalizeRelease, TAG_READ, tagReadTimedOut } from './release-finalize.mjs';
import { notes } from './release-operations/publish.mjs';
import { run as runTool } from './release-operations/shared.mjs';

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const { packageManager: repoPackageManager } = JSON.parse(
	readFileSync(join(repository, 'package.json'), 'utf8')
);
const run = (root, command, args) =>
	execFileSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function fixture(t, { twoPackages = false } = {}) {
	const base = mkdtempSync(join(tmpdir(), 'afd-finalize-test-')),
		root = join(base, 'repo');
	mkdirSync(root);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const write = (file, value) => {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
	};
	write('package.json', { name: 'fixture', private: true, packageManager: repoPackageManager });
	write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
	write('packages/a/package.json', { name: '@fixture/a', version: '1.0.0', files: ['index.js'] });
	write('packages/a/index.js', 'export const a = true;\n');
	write(
		'packages/a/CHANGELOG.md',
		'# fixture\n\n## 1.0.0\n\nNotes with `code`, $() and "quotes".\n'
	);
	write('.changeset/config.json', {});
	write('scripts/release/inventory.json', {
		schemaVersion: 1,
		roots: ['packages'],
		units: [
			{
				id: 'a',
				family: 'a',
				protocol: 'npm-changesets',
				sourceRevision: 'fixture',
				authority: 'github: fixture/repository',
				state: 'admitted',
				routes: ['npm-main'],
				gates: ['fixture'],
				fixed: true,
				distributions: [
					{
						name: '@fixture/a',
						registry: 'npm',
						manifest: 'packages/a/package.json',
						format: 'npm',
						initialVersion: '1.0.0',
					},
				],
			},
		],
	});
	if (twoPackages) {
		write('packages/b/package.json', { name: '@fixture/b', version: '1.0.0', files: ['index.js'] });
		write('packages/b/index.js', 'export const b = true;\n');
		write('packages/b/CHANGELOG.md', '# fixture\n\n## 1.0.0\n\nSecond package notes\n');
		const path = join(root, 'scripts/release/inventory.json');
		const inventory = JSON.parse(readFileSync(path, 'utf8'));
		inventory.units[0].distributions.push({
			name: '@fixture/b',
			registry: 'npm',
			manifest: 'packages/b/package.json',
			format: 'npm',
			initialVersion: '1.0.0',
		});
		write('scripts/release/inventory.json', inventory);
	}
	run(root, 'git', ['init', '-b', 'main']);
	run(root, 'git', ['config', 'user.name', 'Fixture']);
	run(root, 'git', ['config', 'user.email', 'fixture@example.invalid']);
	run(root, 'git', ['add', '.']);
	run(root, 'git', ['commit', '-m', 'fixture']);
	run(root, 'git', ['remote', 'add', 'origin', 'https://github.com/fixture/repository.git']);
	saveIntent(root, ['a']);
	run(root, 'git', ['add', '.']);
	run(root, 'git', ['commit', '-m', 'reviewed release intent']);
	const plan = createPublishPlan({
		root,
		selectedUnits: ['a'],
		registryEvidence: [{ registry: 'npm', name: '@fixture/a', versions: [] }],
		artifactsDirectory: join(base, 'artifacts'),
	});
	const tag = '@fixture/a@1.0.0';
	for (const artifact of plan.artifacts)
		run(root, 'git', [
			'tag',
			'-a',
			`${artifact.name}@${artifact.version}`,
			'-m',
			`${artifact.name}@${artifact.version}`,
		]);
	const receipt = {
		binding: plan.binding,
		sourceRevision: plan.sourceRevision,
		intentDigest: plan.intentDigest,
		state: 'complete',
		publishedPackages: plan.artifacts.map((artifact) => ({
			name: artifact.name,
			version: artifact.version,
			tag: `${artifact.name}@${artifact.version}`,
			notes: notes(root, artifact),
		})),
	};
	const receiptFile = join(base, 'receipt.json');
	writeFileSync(receiptFile, JSON.stringify(receipt));
	const head = run(root, 'git', ['rev-parse', 'HEAD']).trim();
	return { root, base, plan, receipt, receiptFile, head, tag, write };
}
/** What an annotated tag's `ls-remote` lines look like: the tag object, then its peeled commit. */
const tagObject = 'f'.repeat(40);
function lsRemote(state, args) {
	return args
		.slice(3)
		.filter((ref) => !ref.endsWith('^{}'))
		.map((ref) => {
			const target = state.remotes?.get(ref.slice('refs/tags/'.length)) ?? state.remote;
			return target ? `${tagObject}\t${ref}\n${target}\t${ref}^{}\n` : '';
		})
		.join('');
}
/** A failed child process as execFileSync reports it. */
function failure(stderr, code) {
	const error = new Error(`Command failed: git ls-remote\n${stderr}`);
	error.stderr = stderr;
	if (code) error.code = code;
	return error;
}
const connectTimeout = () =>
	failure(
		"fatal: unable to access 'https://github.com/fixture/repository/': Connection timed out after 300000 milliseconds\n"
	);
const killedRead = () => failure('', 'ETIMEDOUT');
function spy(
	f,
	{ remote = null, release = null, badIntegrity = false, failRelease = false, reads = [] } = {}
) {
	const calls = [],
		effects = [],
		reads_ = [...reads],
		options = [],
		state = { remote, release, releases: new Map() };
	const command = (program, args, root, option) => {
		calls.push([program, ...args]);
		if (program === 'git' && args[0] === 'ls-remote') {
			options.push(option);
			const scripted = reads_.shift();
			if (typeof scripted === 'function') throw scripted();
			if (typeof scripted === 'string') return scripted;
			return lsRemote(state, args);
		}
		if (program === 'git' && args[0] === 'push') {
			effects.push(['push', ...args]);
			state.remote = f.head;
			return '';
		}
		if (program === 'gh' && args[0] === 'api') {
			const tag = decodeURIComponent(args[1].split('/').at(-1));
			const release = tag === f.tag ? state.release : state.releases.get(tag);
			if (release) return JSON.stringify(release);
			const error = new Error('not found');
			error.stderr = 'gh: Not Found (HTTP 404)';
			throw error;
		}
		if (program === 'gh' && args[0] === 'release') {
			effects.push(['release', ...args]);
			if (failRelease) throw new Error('GitHub unavailable');
			const noteFile = args[args.indexOf('--notes-file') + 1];
			assert.equal(
				readFileSync(noteFile, 'utf8'),
				f.receipt.publishedPackages.find((entry) => entry.tag === args[2]).notes
			);
			const created = {
				tag_name: args[2],
				body: readFileSync(noteFile, 'utf8'),
				draft: false,
				prerelease: false,
			};
			if (args[2] === f.tag) state.release = created;
			else state.releases.set(args[2], created);
			return '';
		}
		return run(root, program, args);
	};
	return {
		command,
		calls,
		effects,
		state,
		options,
		pauses: [],
		count: (program, verb) =>
			calls.filter(([name, first]) => name === program && first === verb).length,
		readback: (artifact) => ({
			name: artifact.name,
			version: artifact.version,
			dist: {
				integrity: badIntegrity
					? 'sha512-wrong'
					: `sha512-${createHash('sha512').update(readFileSync(artifact.file)).digest('base64')}`,
			},
		}),
	};
}
const finalize = (f, s, tagRead = { sleep: (ms) => s.pauses.push(ms) }) =>
	finalizeRelease({
		root: f.root,
		receipt: f.receipt,
		plan: f.plan,
		receiptFile: f.receiptFile,
		command: s.command,
		readback: s.readback,
		tagRead,
	});

test('verified receipt pushes exact tag then creates release through a literal notes file', (t) => {
	const f = fixture(t),
		s = spy(f);
	const result = finalize(f, s);
	assert.equal(result.state, 'complete');
	assert.equal(s.effects.length, 2);
	assert.deepEqual(s.effects[0], [
		'push',
		'push',
		'origin',
		`refs/tags/${f.tag}:refs/tags/${f.tag}`,
	]);
	assert.equal(s.effects[1].includes('--verify-tag'), true);
	const noteFile = s.effects[1][s.effects[1].indexOf('--notes-file') + 1];
	assert.equal(existsSync(noteFile), false);
	assert.equal(
		s.calls.some(([program, args]) => program === 'npm' && args === 'publish'),
		false
	);
});
test('existing proven tag and matching release finalize idempotently with no mutation commands', (t) => {
	const f = fixture(t),
		s = spy(f, {
			remote: f.head,
			release: {
				tag_name: f.tag,
				body: f.receipt.publishedPackages[0].notes,
				draft: false,
				prerelease: false,
			},
		});
	finalize(f, s);
	finalize(f, s);
	assert.deepEqual(s.effects, []);
});
test('wrong local candidate tag rejects before effects', (t) => {
	const f = fixture(t);
	run(f.root, 'git', [
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=fixture@example.invalid',
		'commit',
		'--allow-empty',
		'-m',
		'new candidate',
	]);
	const s = spy(f);
	assert.throws(() => finalize(f, s), /Stale release candidate/);
	assert.deepEqual(s.effects, []);
});
test('wrong remote tag and mismatching existing release are never overwritten', (t) => {
	const f = fixture(t),
		s = spy(f, { remote: '0'.repeat(40) });
	assert.throws(() => finalize(f, s), /Remote tag differs/);
	assert.deepEqual(s.effects, []);
	const other = spy(f, {
		remote: f.head,
		release: { tag_name: f.tag, body: 'different', draft: false, prerelease: false },
	});
	assert.throws(() => finalize(f, other), /Existing GitHub release differs/);
	assert.deepEqual(other.effects, []);
});
test('fabricated, incomplete, stale and wrong-integrity receipts fail before effects', (t) => {
	const f = fixture(t),
		s = spy(f);
	f.receipt.binding = 'fabricated';
	assert.throws(() => finalize(f, s), /Invalid.*receipt/);
	assert.deepEqual(s.effects, []);
	f.receipt.binding = f.plan.binding;
	f.receipt.state = 'publishing';
	assert.throws(() => finalize(f, s), /Invalid.*receipt/);
	f.receipt.state = 'complete';
	const integrity = spy(f, { badIntegrity: true });
	assert.throws(() => finalize(f, integrity), /readback is missing or uncertain/);
	assert.deepEqual(integrity.effects, []);
	f.receipt.publishedPackages[0].notes = 'fabricated notes';
	assert.throws(() => finalize(f, s), /outside the approved plan/);
	assert.deepEqual(s.effects, []);
});
test('partial finalization persists held error and requires reconciliation before retry', (t) => {
	const f = fixture(t),
		s = spy(f, { failRelease: true });
	assert.throws(() => finalize(f, s), /Finalization held.*reconcile/);
	assert.equal(JSON.parse(readFileSync(f.receiptFile)).finalization.state, 'held');
	assert.equal(s.effects[0][0], 'push');
	const retry = spy(f, { remote: f.head });
	assert.throws(() => finalize(f, retry), /unresolved publication receipt/);
	assert.deepEqual(retry.effects, []);
});
test('changed push authority rejects before GitHub or push effects', (t) => {
	const f = fixture(t);
	run(f.root, 'git', [
		'remote',
		'set-url',
		'--push',
		'origin',
		'https://github.com/evil/repository.git',
	]);
	const s = spy(f);
	assert.throws(() => finalize(f, s), /publisher authority/);
	assert.deepEqual(s.effects, []);
});

test('a local tag moved to another commit fails while the approved HEAD remains unchanged', (t) => {
	const f = fixture(t);
	const tree = run(f.root, 'git', ['rev-parse', 'HEAD^{tree}']).trim();
	const other = run(f.root, 'git', ['commit-tree', tree, '-m', 'other root commit']).trim();
	run(f.root, 'git', ['tag', '-fa', f.tag, other, '-m', f.tag]);
	const s = spy(f);
	assert.throws(() => finalize(f, s), /Local tag does not resolve to approved candidate/);
	assert.deepEqual(s.effects, []);
});

test('empty and duplicate completion receipts cannot finalize', (t) => {
	const f = fixture(t);
	const s = spy(f);
	for (const entries of [[], [f.receipt.publishedPackages[0], f.receipt.publishedPackages[0]]]) {
		assert.throws(
			() =>
				finalizeRelease({
					...f,
					receipt: { ...f.receipt, publishedPackages: entries },
					command: s.command,
				}),
			/Invalid/
		);
	}
	assert.deepEqual(s.effects, []);
});

test('one explicit tag batch runs from the built checkout while every target remains the frozen source', (t) => {
	const f = fixture(t, { twoPackages: true });
	const control = join(f.base, 'control');
	run(f.root, 'git', ['worktree', 'add', '--detach', control, f.head]);
	writeFileSync(join(control, 'controller.txt'), 'built checkout');
	run(control, 'git', ['add', '.']);
	run(control, 'git', ['commit', '-m', 'control tooling']);
	const hookHead = run(control, 'git', ['rev-parse', 'HEAD']).trim();
	assert.notEqual(hookHead, f.head);
	const s = spy(f),
		pushes = [];
	const result = finalizeRelease({
		...f,
		pushRoot: control,
		readback: s.readback,
		command: (program, args, directory) => {
			if (program === 'git' && args[0] === 'push') pushes.push({ args, directory });
			return s.command(program, args, directory);
		},
	});
	assert.equal(pushes.length, 1);
	assert.equal(pushes[0].directory, control);
	assert.deepEqual(pushes[0].args, [
		'push',
		'origin',
		'refs/tags/@fixture/a@1.0.0:refs/tags/@fixture/a@1.0.0',
		'refs/tags/@fixture/b@1.0.0:refs/tags/@fixture/b@1.0.0',
	]);
	assert.equal(result.head, f.head);
	assert.equal(result.hookHead, hookHead);
	assert.equal(result.tags.length, 2);
	assert.equal(s.effects.filter((entry) => entry[0] === 'release').length, 2);
});
test('a separate Git store with the same origin cannot supply the push context', (t) => {
	const f = fixture(t),
		foreign = fixture(t),
		s = spy(f);
	assert.throws(
		() =>
			finalizeRelease({ ...f, pushRoot: foreign.root, command: s.command, readback: s.readback }),
		/different Git common/
	);
	assert.deepEqual(s.effects, []);
});

// Remote tag reads (#5467): bounded recovery from a confirmed timeout, nothing else retried.
const saved = (f) => JSON.parse(readFileSync(f.receiptFile, 'utf8')).finalization;
const matching = (f) => ({
	tag_name: f.tag,
	body: f.receipt.publishedPackages[0].notes,
	draft: false,
	prerelease: false,
});
test('a post-push tag read that times out once recovers without a second push or release', (t) => {
	const f = fixture(t),
		// The 3.3.0 shape: the pre-push read finds no tag, the readback after the push times out.
		s = spy(f, { reads: [undefined, connectTimeout] });
	const result = finalize(f, s);
	assert.equal(result.state, 'complete');
	assert.equal(saved(f).state, 'complete');
	assert.equal(s.count('git', 'ls-remote'), 3);
	assert.equal(s.count('git', 'push'), 1);
	assert.equal(s.count('gh', 'release'), 1);
	assert.deepEqual(
		s.effects.map(([kind]) => kind),
		['push', 'release']
	);
	assert.deepEqual(s.pauses, [5_000]);
	assert.deepEqual(s.options, Array(3).fill({ timeout: 90_000 }));
});
test('a pre-push read this process cut short recovers and adopts the existing tag and release', (t) => {
	const f = fixture(t),
		s = spy(f, { remote: f.head, release: matching(f), reads: [killedRead] });
	assert.equal(finalize(f, s).state, 'complete');
	assert.equal(s.count('git', 'ls-remote'), 2);
	assert.deepEqual(s.effects, []);
	assert.deepEqual(s.pauses, [5_000]);
});
test('a post-push read that keeps timing out holds after its budget and is never re-pushed', (t) => {
	const f = fixture(t),
		s = spy(f, { reads: [undefined, connectTimeout, connectTimeout, connectTimeout] });
	assert.throws(() => finalize(f, s), /Finalization held.*timed out 3 times within its budget/s);
	assert.equal(saved(f).state, 'held');
	assert.equal(s.count('git', 'ls-remote'), 4);
	assert.equal(s.count('git', 'push'), 1);
	assert.equal(s.count('gh', 'release'), 0);
	assert.deepEqual(s.pauses, [5_000, 5_000]);
	const retry = spy(f, { remote: f.head });
	assert.throws(() => finalize(f, retry), /unresolved publication receipt/);
	assert.equal(retry.calls.length, 0);
});
test('a pre-push read that keeps timing out stops before any effect', (t) => {
	const f = fixture(t),
		s = spy(f, { reads: [killedRead, killedRead, killedRead, undefined] });
	assert.throws(() => finalize(f, s), /^Error: Remote tag read timed out 3 times/);
	assert.equal(s.count('git', 'ls-remote'), 3);
	assert.deepEqual(s.effects, []);
	assert.equal(saved(f), undefined);
});
test('authorization and other read failures stop at once without a retry', (t) => {
	for (const stderr of [
		"fatal: Authentication failed for 'https://github.com/fixture/repository/'\n",
		"fatal: unable to access 'https://github.com/fixture/repository/': The requested URL returned error: 403\n",
		"fatal: unable to access 'https://github.com/fixture/repository/': Could not resolve host: github.com\n",
	]) {
		const f = fixture(t),
			s = spy(f, { reads: [() => failure(stderr), undefined] });
		assert.throws(
			() => finalize(f, s),
			(error) => error.stderr === stderr
		);
		assert.equal(s.count('git', 'ls-remote'), 1);
		assert.deepEqual(s.pauses, []);
		assert.deepEqual(s.effects, []);
	}
	const f = fixture(t),
		s = spy(f, { reads: [undefined, () => failure('fatal: Authentication failed\n'), undefined] });
	assert.throws(() => finalize(f, s), /Finalization held.*Authentication failed/s);
	assert.equal(saved(f).state, 'held');
	assert.equal(s.count('git', 'ls-remote'), 2);
	assert.equal(s.count('git', 'push'), 1);
	assert.equal(s.count('gh', 'release'), 0);
});
test('malformed tag responses stop without a retry', (t) => {
	const f = fixture(t);
	const ref = `refs/tags/${f.tag}`;
	for (const response of [
		`not-a-sha\t${ref}\n`,
		`${f.head}\t${ref} trailing\n`,
		`${f.head}\trefs/tags/@fixture/other@1.0.0\n`,
		`${f.head}\t${ref}\n${f.head}\t${ref}\n`,
		`${f.head}\t${ref}^{}\n`,
		`${f.head.toUpperCase()}\t${ref}\n`,
	]) {
		const s = spy(f, { reads: [response, undefined] });
		assert.throws(() => finalize(f, s), /Unexpected remote tag response/);
		assert.equal(s.count('git', 'ls-remote'), 1);
		assert.deepEqual(s.effects, []);
	}
	const after = spy(f, { reads: [undefined, `garbage\t${ref}\n`, undefined] });
	assert.throws(() => finalize(f, after), /Finalization held.*Unexpected remote tag response/s);
	assert.equal(after.count('git', 'ls-remote'), 2);
	assert.equal(after.count('git', 'push'), 1);
	assert.equal(after.count('gh', 'release'), 0);
});
test('a tag missing after the push holds without another push or release', (t) => {
	const f = fixture(t),
		s = spy(f, { reads: [undefined, ''] });
	assert.throws(() => finalize(f, s), /Finalization held.*Remote tag readback failed/s);
	assert.equal(saved(f).state, 'held');
	assert.equal(s.count('git', 'ls-remote'), 2);
	assert.equal(s.count('git', 'push'), 1);
	assert.equal(s.count('gh', 'release'), 0);
	assert.deepEqual(s.pauses, []);
});
test('every peeled target is checked against the approved revision, before and after a push', (t) => {
	const f = fixture(t, { twoPackages: true });
	const other = '0'.repeat(40);
	const b = '@fixture/b@1.0.0';
	// An annotated tag whose own object line names the candidate still fails on its peeled commit.
	const peeledWrong = `${f.head}\trefs/tags/${b}\n${other}\trefs/tags/${b}^{}\n`;
	const before = spy(f, { reads: [peeledWrong] });
	assert.throws(() => finalize(f, before), new RegExp(`Remote tag differs; reconcile ${b}`));
	assert.equal(before.count('git', 'ls-remote'), 1);
	assert.deepEqual(before.effects, []);
	const after = spy(f, {
		reads: [
			undefined,
			`${tagObject}\trefs/tags/${f.tag}\n${f.head}\trefs/tags/${f.tag}^{}\n${peeledWrong}`,
		],
	});
	assert.throws(() => finalize(f, after), new RegExp(`Remote tag readback failed: ${b}`));
	assert.equal(after.count('git', 'ls-remote'), 2);
	assert.equal(after.count('git', 'push'), 1);
	assert.equal(after.count('gh', 'release'), 0);
	assert.equal(saved(f).state, 'held');
});
test('one batched read covers every tag before and after the push', (t) => {
	const f = fixture(t, { twoPackages: true }),
		s = spy(f);
	assert.equal(finalize(f, s).state, 'complete');
	const reads = s.calls.filter(([program, verb]) => program === 'git' && verb === 'ls-remote');
	assert.equal(reads.length, 2);
	for (const read of reads)
		assert.deepEqual(read, [
			'git',
			'ls-remote',
			'--tags',
			'origin',
			`refs/tags/${f.tag}`,
			`refs/tags/${f.tag}^{}`,
			'refs/tags/@fixture/b@1.0.0',
			'refs/tags/@fixture/b@1.0.0^{}',
		]);
	assert.equal(s.count('git', 'push'), 1);
	assert.equal(s.count('gh', 'release'), 2);
});
test('a lightweight remote tag on the candidate is accepted on its direct line', (t) => {
	const f = fixture(t),
		s = spy(f, { release: matching(f), reads: [`${f.head}\trefs/tags/${f.tag}\n`] });
	assert.equal(finalize(f, s).state, 'complete');
	assert.deepEqual(s.effects, []);
});
test('the default read budget stays under the single 300 s read that held 3.3.0', () => {
	const { attempts, timeoutMs, delayMs } = TAG_READ;
	assert.ok(attempts * timeoutMs + (attempts - 1) * delayMs < 300_000);
	assert.equal(tagReadTimedOut(connectTimeout()), true);
	assert.equal(tagReadTimedOut(killedRead()), true);
	assert.equal(
		tagReadTimedOut(
			failure("fatal: unable to access 'x': Failed to connect to github.com port 443\n")
		),
		false
	);
	// curl error 7 when the operating system's connect timeout fires first.
	assert.equal(
		tagReadTimedOut(
			failure(
				"fatal: unable to access 'x': Failed to connect to github.com port 443 after 134000 ms: Connection timed out\n"
			)
		),
		true
	);
});
test('a read the default runner cuts at its timeout is classified as one, offline', () => {
	assert.throws(
		() =>
			runTool(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], repository, {
				timeout: 200,
			}),
		(error) => tagReadTimedOut(error)
	);
});

const refusesRead = (t, response, pattern) => {
	const f = fixture(t),
		s = spy(f, { reads: [response, undefined] });
	assert.throws(() => finalize(f, s), pattern);
	assert.equal(s.count('git', 'ls-remote'), 1);
	assert.deepEqual(s.pauses, []);
	assert.deepEqual(s.effects, []);
};
test('whitespace, blank and trailing-tab records are malformed, never an absent tag', (t) => {
	const ref = '@fixture/a@1.0.0';
	const head = fixture(t).head;
	for (const response of [
		' \t\r\n',
		'\n',
		`${head}\trefs/tags/${ref}\t\n`,
		`${head}\trefs/tags/${ref}\n\n`,
	])
		refusesRead(t, response, /Unexpected remote tag response/);
});
test('a timeout beside an authorization failure is never retried', (t) => {
	for (const stderr of [
		"warning: Operation timed out after 1000 milliseconds\nfatal: Authentication failed for 'https://github.com/fixture/repository/'\n",
		"fatal: unable to access 'https://github.com/fixture/repository/': Connection timed out after 300000 milliseconds\nfatal: Authentication failed\n",
	])
		refusesRead(
			t,
			() => failure(stderr),
			(error) => error.stderr === stderr
		);
});
test('one tag response uses one object ID width', (t) => {
	const f = fixture(t);
	const ref = `refs/tags/${f.tag}`;
	refusesRead(
		t,
		`${'f'.repeat(64)}\t${ref}\n${f.head}\t${ref}^{}\n`,
		/Unexpected remote tag response/
	);
});
