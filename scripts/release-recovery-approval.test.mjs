import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	restoreRecoveryArtifacts,
	validateOriginalAttempt,
	validateRecoveryApproval,
	validateRecoveryEvidence,
} from './release-operations/recovery-approval.mjs';
import { hash } from './release-operations/shared.mjs';

const approval = {
	schemaVersion: 1,
	runId: '123',
	attempt: '1',
	sourceRevision: 'a'.repeat(40),
	planBinding: 'b'.repeat(64),
	intentDigest: 'c'.repeat(64),
	failedStatusId: 12345,
};
const bytes = JSON.stringify(approval);
const environment = {
	GITHUB_EVENT_NAME: 'workflow_dispatch',
	GITHUB_REF: 'refs/heads/main',
	RECOVERY_APPROVAL: hash(bytes),
};
const original = {
	id: 123,
	head_sha: approval.sourceRevision,
	event: 'push',
	path: '.github/workflows/release.yml',
	conclusion: 'failure',
	status: 'completed',
	run_attempt: 1,
	repository: { full_name: 'lushly-dev/afd' },
};
const plan = {
	binding: approval.planBinding,
	sourceRevision: approval.sourceRevision,
	intentDigest: approval.intentDigest,
};
const failed = {
	statusId: approval.failedStatusId,
	state: 'failure',
	targetUrl: 'https://github.com/lushly-dev/afd/actions/runs/123/attempts/1',
};
test('only the exact main manual approval and failed original attempt authorize restoration', () => {
	validateRecoveryApproval(approval, bytes, environment, approval.intentDigest);
	validateOriginalAttempt(approval, original);
	validateRecoveryEvidence(approval, plan, failed);
	for (const delta of [
		{ GITHUB_EVENT_NAME: 'push' },
		{ GITHUB_REF: 'refs/heads/other' },
		{ RECOVERY_APPROVAL: 'wrong' },
	])
		assert.throws(
			() =>
				validateRecoveryApproval(
					approval,
					bytes,
					{ ...environment, ...delta },
					approval.intentDigest
				),
			/reviewed main/
		);
	assert.throws(
		() => validateRecoveryApproval(approval, bytes, environment, 'wrong'),
		/reviewed main/
	);
	for (const delta of [
		{ id: 124 },
		{ head_sha: 'wrong' },
		{ event: 'pull_request' },
		{ path: 'another.yml' },
		{ conclusion: 'success' },
		{ status: 'in_progress' },
		{ run_attempt: 2 },
		{ repository: { full_name: 'foreign/repo' } },
	])
		assert.throws(
			() => validateOriginalAttempt(approval, { ...original, ...delta }),
			/Original workflow/
		);
	for (const delta of [
		{ binding: 'wrong' },
		{ sourceRevision: 'wrong' },
		{ intentDigest: 'wrong' },
	])
		assert.throws(
			() => validateRecoveryEvidence(approval, { ...plan, ...delta }, failed),
			/Retained release/
		);
	for (const delta of [{ statusId: 12346 }, { state: 'pending' }, { targetUrl: 'foreign' }])
		assert.throws(
			() => validateRecoveryEvidence(approval, plan, { ...failed, ...delta }),
			/Retained release/
		);
});
function fixture(t) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), 'afd-recovery-restore-')));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const retained = join(base, 'retained'),
		temporary = join(base, 'runner');
	mkdirSync(retained);
	mkdirSync(temporary);
	const relative = 'npm-plan.json.artifacts/0/package-1.0.0.tgz';
	const source = join(retained, relative);
	mkdirSync(join(retained, 'npm-plan.json.artifacts', '0'), { recursive: true });
	writeFileSync(source, 'exact original artifact');
	const artifact = {
		name: '@fixture/package',
		filename: 'package-1.0.0.tgz',
		file: join(temporary, relative),
		artifactHash: hash(readFileSync(source)),
	};
	return { retained, temporary, artifact, source };
}
test('restoration preserves sealed paths and bytes without modifying the plan', (t) => {
	const f = fixture(t);
	const plan = { artifacts: [f.artifact] },
		before = JSON.stringify(plan);
	restoreRecoveryArtifacts(plan, f.retained, f.temporary);
	assert.equal(readFileSync(f.artifact.file, 'utf8'), 'exact original artifact');
	assert.equal(JSON.stringify(plan), before);
	assert.throws(
		() => restoreRecoveryArtifacts(plan, f.retained, f.temporary),
		/destination already exists/
	);
});
test('escaping paths, mismatched bytes, source symlinks and destination symlinks reject before copies', (t) => {
	const f = fixture(t);
	const run = (artifact) =>
		restoreRecoveryArtifacts({ artifacts: [artifact] }, f.retained, f.temporary);
	assert.throws(() => run({ ...f.artifact, file: join(f.temporary, 'escape.tgz') }), /outside/);
	assert.throws(() => run({ ...f.artifact, filename: '../escape.tgz' }), /outside/);
	assert.throws(() => run({ ...f.artifact, artifactHash: 'wrong' }), /differs/);
	const bytes = readFileSync(f.source);
	rmSync(f.source);
	symlinkSync(join(f.temporary, 'target'), f.source);
	assert.throws(() => run(f.artifact), /Symlink/);
	rmSync(f.source);
	writeFileSync(f.source, bytes);
	const other = join(f.temporary, 'other');
	mkdirSync(other);
	symlinkSync(other, join(f.temporary, 'npm-plan.json.artifacts'));
	assert.throws(() => run(f.artifact), /Symlink/);
});

test('a failed recovery is pinned separately from original artifact authority', async () => {
	const { validateFailureAttempt } = await import('./release-operations/recovery-approval.mjs');
	const next = {
		...approval,
		failedStatusId: 98765,
		failure: { runId: '456', attempt: '2', sourceRevision: 'd'.repeat(40) },
	};
	const nextBytes = JSON.stringify(next);
	validateRecoveryApproval(
		next,
		nextBytes,
		{ ...environment, RECOVERY_APPROVAL: hash(nextBytes) },
		next.intentDigest
	);
	const run = {
		...original,
		id: 456,
		run_attempt: 2,
		head_sha: next.failure.sourceRevision,
		event: 'workflow_dispatch',
	};
	validateFailureAttempt(next, run);
	const claim = {
		...failed,
		statusId: 98765,
		targetUrl: 'https://github.com/lushly-dev/afd/actions/runs/456/attempts/2',
	};
	validateRecoveryEvidence(next, plan, claim);
	for (const delta of [
		{ head_sha: approval.sourceRevision },
		{ event: 'push' },
		{ id: 123 },
		{ run_attempt: 1 },
		{ conclusion: 'success' },
	])
		assert.throws(() => validateFailureAttempt(next, { ...run, ...delta }), /Failed recovery/);
	assert.throws(() => validateRecoveryEvidence(next, plan, failed), /Retained release/);
	assert.equal(next.sourceRevision, approval.sourceRevision);
	assert.equal(next.planBinding, approval.planBinding);
});

test('recovery checks the intent source at the frozen revision, not on a main that has moved on', () => {
	// A dependency bump inside a released package's directory lands on main within hours, which makes
	// readIntent(main) fail its source digest. The approval still has to match main's committed intent
	// bytes, and validatePlan reads the intent with its source digest in the frozen checkout.
	const script = readFileSync(new URL('./release-recover.mjs', import.meta.url), 'utf8');
	assert.doesNotMatch(script, /readIntent\(/);
	assert.match(
		script,
		/validateRecoveryApproval\(approval, approvalBytes, process\.env, committedIntent\(root\)\.intentDigest\)/
	);
	assert.match(script, /validatePlan\(frozen, plan, plan\.core\.registryEvidence\)/);
});

/**
 * Write a fake `gh` CommonJS script and an ESM preload that redirects only non-shell
 * `child_process.execFileSync('gh', ...)` calls to `node <gh.cjs> ...args`. This keeps tests from
 * reaching a real GitHub CLI on Windows, where `execFileSync` ignores `.cmd` shims.
 */
function writeGhPreload(directory, body) {
	const ghScript = join(directory, 'gh.cjs');
	const preload = join(directory, 'gh-preload.mjs');
	writeFileSync(ghScript, body);
	writeFileSync(
		preload,
		`import { createRequire, syncBuiltinESMExports } from 'node:module';
const childProcess = createRequire(import.meta.url)('node:child_process');
const originalExecFileSync = childProcess.execFileSync;
const ghScript = ${JSON.stringify(ghScript)};
childProcess.execFileSync = function execFileSync(file, args, options) {
	const hasArgs = Array.isArray(args);
	const resolvedOptions = hasArgs ? options : args;
	if (file === 'gh' && !resolvedOptions?.shell) {
		return originalExecFileSync.call(
			this,
			process.execPath,
			[ghScript, ...(hasArgs ? args : [])],
			resolvedOptions
		);
	}
	return originalExecFileSync.apply(this, arguments);
};
syncBuiltinESMExports();
`
	);
	return pathToFileURL(preload).href;
}

test('manual recovery rejects malformed intent supersedes before querying GitHub', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'afd-recover-supersedes-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const intentBytes = `${JSON.stringify({ schemaVersion: 1, selectedUnits: ['afd-npm'], supersedes: null })}\n`;
	const approvalBytes = `${JSON.stringify({ ...approval, intentDigest: hash(intentBytes) })}\n`;
	mkdirSync(join(root, '.release'), { recursive: true });
	writeFileSync(join(root, '.release/npm-intent.json'), intentBytes);
	writeFileSync(join(root, '.release/npm-recovery.json'), approvalBytes);
	const git = (args) =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	git(['init', '-b', 'main']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	git(['add', '.']);
	git(['commit', '-m', 'fixture']);
	const bin = join(root, 'bin');
	const marker = join(root, 'gh-called');
	mkdirSync(bin);
	const record = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called'); process.exit(99);\n`;
	const ghPreload = writeGhPreload(bin, record);
	const result = spawnSync(
		process.execPath,
		['--import', ghPreload, fileURLToPath(new URL('./release-recover.mjs', import.meta.url))],
		{
			cwd: root,
			encoding: 'utf8',
			env: {
				...process.env,
				GITHUB_EVENT_NAME: 'workflow_dispatch',
				GITHUB_REF: 'refs/heads/main',
				RECOVERY_APPROVAL: hash(approvalBytes),
			},
		}
	);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /supersedes/);
	assert.equal(
		existsSync(marker),
		false,
		'release-recover must not invoke gh on invalid supersedes'
	);
});

// A run cancelled after its uploads (release.yml's job timeout, run 47423749420, #4161) leaves its
// claim pending and retains no evidence; this approval names that claim instead of a plan binding.
const stranded = {
	schemaVersion: 1,
	mode: 'stranded-pending',
	runId: '47423749420',
	attempt: '1',
	sourceRevision: 'a'.repeat(40),
	intentDigest: 'c'.repeat(64),
	pendingStatusId: 60708296203,
};
const strandedRun = {
	...original,
	id: 47423749420,
	head_branch: 'main',
	conclusion: 'cancelled',
};
const signed = (record) => {
	const recordBytes = `${JSON.stringify(record, null, '\t')}\n`;
	return [record, recordBytes, { ...environment, RECOVERY_APPROVAL: hash(recordBytes) }];
};
test('a stranded-pending approval is accepted only with every field exact', async () => {
	const { STRANDED_MODE } = await import('./release-operations/recovery-approval.mjs');
	assert.equal(STRANDED_MODE, 'stranded-pending');
	validateRecoveryApproval(...signed(stranded), stranded.intentDigest);
	const refusals = [
		{ planBinding: 'b'.repeat(64) },
		{ failedStatusId: 12345 },
		{ failure: { runId: '1', attempt: '1', sourceRevision: 'd'.repeat(40) } },
		{ mode: 'stranded' },
		{ schemaVersion: 2 },
		{ runId: 47423749420 },
		{ runId: '0' },
		{ attempt: 1 },
		{ attempt: '' },
		{ sourceRevision: 'A'.repeat(40) },
		{ sourceRevision: 'a'.repeat(39) },
		{ intentDigest: 'c'.repeat(63) },
		{ pendingStatusId: '60708296203' },
		{ pendingStatusId: 0 },
		{ pendingStatusId: 1.5 },
	];
	for (const delta of refusals)
		assert.throws(
			() => validateRecoveryApproval(...signed({ ...stranded, ...delta }), stranded.intentDigest),
			/reviewed main/,
			JSON.stringify(delta)
		);
	for (const field of Object.keys(stranded)) {
		const { [field]: _, ...missing } = stranded;
		assert.throws(
			() => validateRecoveryApproval(...signed(missing), stranded.intentDigest),
			/reviewed main/,
			field
		);
	}
	const [record, recordBytes, signedEnvironment] = signed(stranded);
	assert.throws(
		() => validateRecoveryApproval(record, recordBytes, signedEnvironment, 'f'.repeat(64)),
		/reviewed main/
	);
	assert.throws(
		() =>
			validateRecoveryApproval(
				record,
				recordBytes,
				{ ...signedEnvironment, RECOVERY_APPROVAL: hash(bytes) },
				stranded.intentDigest
			),
		/reviewed main/
	);
	for (const delta of [{ GITHUB_EVENT_NAME: 'push' }, { GITHUB_REF: 'refs/heads/other' }])
		assert.throws(
			() =>
				validateRecoveryApproval(
					record,
					recordBytes,
					{ ...signedEnvironment, ...delta },
					stranded.intentDigest
				),
			/reviewed main/
		);
});
test('an evidence approval that names a mode is refused, and one without stays as it was', () => {
	validateRecoveryApproval(...signed(approval), approval.intentDigest);
	assert.throws(
		() =>
			validateRecoveryApproval(...signed({ ...approval, mode: 'retained' }), approval.intentDigest),
		/reviewed main/
	);
});
test('a stranded recovery takes only a push attempt on main that was cancelled', async () => {
	const { validateStrandedAttempt } = await import('./release-operations/recovery-approval.mjs');
	validateStrandedAttempt(stranded, strandedRun);
	for (const delta of [
		{ conclusion: 'failure' },
		{ conclusion: 'success' },
		{ conclusion: null },
		{ status: 'in_progress' },
		{ head_sha: 'b'.repeat(40) },
		{ head_branch: 'release' },
		{ event: 'workflow_dispatch' },
		{ path: '.github/workflows/ci.yml' },
		{ id: 47423749421 },
		{ run_attempt: 2 },
		{ repository: { full_name: 'foreign/repo' } },
	])
		assert.throws(
			() => validateStrandedAttempt(stranded, { ...strandedRun, ...delta }),
			/Stranded workflow attempt/,
			JSON.stringify(delta)
		);
});
// A job timeout cancels the run; since #4161 a cancelled run holds its claim and keeps its evidence,
// so the evidence path takes a cancelled original or recovery attempt as it takes a failed one.
test('the evidence path takes a cancelled original or recovery attempt as a failed one', async () => {
	const { validateFailureAttempt } = await import('./release-operations/recovery-approval.mjs');
	validateOriginalAttempt(approval, { ...original, conclusion: 'cancelled' });
	for (const conclusion of ['success', 'skipped', 'timed_out', null])
		assert.throws(
			() => validateOriginalAttempt(approval, { ...original, conclusion }),
			/Original workflow/
		);
	const next = {
		...approval,
		failure: { runId: '456', attempt: '2', sourceRevision: 'd'.repeat(40) },
	};
	const recoveryRun = {
		...original,
		id: 456,
		run_attempt: 2,
		head_sha: next.failure.sourceRevision,
		event: 'workflow_dispatch',
	};
	validateFailureAttempt(next, { ...recoveryRun, conclusion: 'cancelled' });
	assert.throws(
		() => validateFailureAttempt(next, { ...recoveryRun, conclusion: 'success' }),
		/Failed recovery/
	);
});
test('a run that wrote no receipt is held with the reason, not a missing-file error', async (t) => {
	const { retainedReceipt } = await import('./release-operations/recovery-approval.mjs');
	const directory = mkdtempSync(join(tmpdir(), 'afd-retained-receipt-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	assert.throws(
		() => retainedReceipt(directory),
		/recorded no publication receipt.*uploaded nothing/s
	);
	writeFileSync(join(directory, 'npm-publication.json'), '{"state":"held"}\n');
	assert.deepEqual(retainedReceipt(directory), { state: 'held' });
});
test('a stranded approval may name the failed or cancelled recovery that adopted its claim', async () => {
	const { validateStrandedFailureAttempt } = await import(
		'./release-operations/recovery-approval.mjs'
	);
	const retry = { ...stranded, failure: { runId: '456', attempt: '1', statusId: 60708296300 } };
	validateRecoveryApproval(...signed(retry), retry.intentDigest);
	for (const failure of [
		{ runId: '456', attempt: '1' },
		{ runId: '456', attempt: '1', statusId: '60708296300' },
		{ runId: 456, attempt: '1', statusId: 1 },
		{ runId: '456', attempt: '0', statusId: 1 },
		{ runId: '456', attempt: '1', statusId: 1, sourceRevision: 'a'.repeat(40) },
		null,
		[],
	])
		assert.throws(
			() => validateRecoveryApproval(...signed({ ...stranded, failure }), stranded.intentDigest),
			/reviewed main/,
			JSON.stringify(failure)
		);
	const recoveryRun = {
		...strandedRun,
		id: 456,
		run_attempt: 1,
		head_sha: 'e'.repeat(40),
		event: 'workflow_dispatch',
	};
	for (const conclusion of ['failure', 'cancelled'])
		validateStrandedFailureAttempt(retry, { ...recoveryRun, conclusion });
	for (const delta of [
		{ conclusion: 'success' },
		{ status: 'in_progress' },
		{ event: 'push' },
		{ head_branch: 'other' },
		{ path: '.github/workflows/ci.yml' },
		{ id: 457 },
		{ run_attempt: 2 },
		{ repository: { full_name: 'foreign/repo' } },
	])
		assert.throws(
			() => validateStrandedFailureAttempt(retry, { ...recoveryRun, ...delta }),
			/Failed stranded recovery/,
			JSON.stringify(delta)
		);
	assert.throws(() => validateStrandedFailureAttempt(stranded, recoveryRun), /Failed stranded/);
});
test('a stranded recovery refuses a run that retained its publication evidence', async () => {
	const { validateNoRetainedEvidence } = await import('./release-operations/recovery-approval.mjs');
	const hosts = ['linux-x64-gnu', 'win32-x64'].map((platform) => ({
		name: `specimen-host-binary-${platform}`,
		expired: false,
	}));
	validateNoRetainedEvidence(stranded, { total_count: hosts.length, artifacts: hosts });
	for (const response of [
		{
			total_count: 3,
			artifacts: [...hosts, { name: 'npm-publication-47423749420-1', expired: false }],
		},
		{
			total_count: 3,
			artifacts: [...hosts, { name: 'npm-publication-47423749420-1', expired: true }],
		},
		{ total_count: 101, artifacts: hosts },
		{ total_count: 2 },
		null,
		{ total_count: 1, artifacts: [{}] },
	])
		assert.throws(
			() => validateNoRetainedEvidence(stranded, response),
			/retained|artifact listing/,
			JSON.stringify(response)
		);
	// Evidence any attempt of the run retained is refused too: the evidence path, or an operator, reads it.
	assert.throws(
		() =>
			validateNoRetainedEvidence(stranded, {
				total_count: 1,
				artifacts: [{ name: 'npm-publication-47423749420-2', expired: false }],
			}),
		/retained/
	);
});

/** A committed fixture checkout with fake `gh` and `pnpm` that answer from a table and log calls. */
function entryFixture(t, { nvmrc = process.versions.node.split('.')[0], approvalRecord } = {}) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), 'afd-recover-entry-')));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const root = join(base, 'repo');
	mkdirSync(join(root, '.release'), { recursive: true });
	const intentBytes = `${JSON.stringify({ schemaVersion: 1, selectedUnits: ['afd-npm'] })}\n`;
	writeFileSync(join(root, '.release/npm-intent.json'), intentBytes);
	writeFileSync(join(root, '.nvmrc'), `${nvmrc}\n`);
	writeFileSync(join(root, 'package.json'), '{"packageManager":"pnpm@12.22.0"}\n');
	const git = (args) =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	git(['init', '-b', 'main']);
	git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'add', '.']);
	git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'f']);
	const head = git(['rev-parse', 'HEAD']).trim();
	const record = approvalRecord?.(head, hash(intentBytes)) ?? {
		...stranded,
		sourceRevision: head,
		intentDigest: hash(intentBytes),
	};
	const recordBytes = `${JSON.stringify(record, null, '\t')}\n`;
	writeFileSync(join(root, '.release/npm-recovery.json'), recordBytes);
	git(['add', '.']);
	git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'a']);
	const bin = join(base, 'bin');
	mkdirSync(bin);
	const log = join(base, 'calls.jsonl');
	const responses = join(base, 'responses.json');
	const logCall = (name) =>
		`fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: ${JSON.stringify(name)}, args, cwd: process.cwd(), token: Boolean(process.env.GH_TOKEN || process.env.TAG_TOKEN || process.env.GIT_CONFIG_COUNT) }) + '\\n');`;
	const ghPreload = writeGhPreload(
		bin,
		`const fs = require('node:fs');
const args = process.argv.slice(2);
${logCall('gh')}
const table = JSON.parse(fs.readFileSync(${JSON.stringify(responses)}, 'utf8'));
const endpoint = args[0] === 'api' ? args[1].replace('repos/lushly-dev/afd/', '') : args.join(' ');
const answer = Object.entries(table).find(([prefix]) => endpoint.startsWith(prefix));
if (!answer) { console.error('unexpected gh ' + endpoint); process.exit(97); }
console.log(JSON.stringify(answer[1]));
`
	);
	const pnpmBody = `const fs = require('node:fs');
const args = process.argv.slice(2);
${logCall('pnpm')}
if (args[0] === '--version') console.log('12.22.0');
process.exit(0);
`;
	if (process.platform === 'win32') {
		writeFileSync(join(bin, 'pnpm.cjs'), pnpmBody);
		writeFileSync(
			join(bin, 'pnpm.cmd'),
			`@"${process.execPath}" "${join(bin, 'pnpm.cjs')}" %*\r\n`
		);
	} else {
		writeFileSync(join(bin, 'pnpm'), `#!${process.execPath}\n${pnpmBody}`);
		chmodSync(join(bin, 'pnpm'), 0o755);
	}
	const temporary = join(base, 'runner');
	mkdirSync(temporary);
	const attempt = {
		...strandedRun,
		id: Number(record.runId),
		run_attempt: Number(record.attempt),
		head_sha: head,
	};
	const respond = (table) => writeFileSync(responses, JSON.stringify(table));
	respond({
		[`actions/runs/${record.runId}/attempts/${record.attempt}`]: attempt,
		[`actions/runs/${record.runId}/artifacts`]: { total_count: 0, artifacts: [] },
	});
	const invoke = (args = [], environment = {}) =>
		spawnSync(
			process.execPath,
			[
				'--import',
				ghPreload,
				fileURLToPath(new URL('./release-recover.mjs', import.meta.url)),
				...args,
			],
			{
				cwd: root,
				encoding: 'utf8',
				env: {
					...process.env,
					PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
					GITHUB_EVENT_NAME: 'workflow_dispatch',
					GITHUB_REF: 'refs/heads/main',
					RECOVERY_APPROVAL: hash(recordBytes),
					RUNNER_TEMP: temporary,
					RUNNER_ENVIRONMENT: 'github-hosted',
					RUNNER_OS: 'Linux',
					GH_TOKEN: 'fixture-token',
					...environment,
				},
			}
		);
	const calls = () =>
		existsSync(log)
			? readFileSync(log, 'utf8')
					.trim()
					.split('\n')
					.map((line) => JSON.parse(line))
			: [];
	const worktrees = () => git(['worktree', 'list', '--porcelain']).match(/^worktree /gm).length;
	return { root, temporary, record, attempt, respond, invoke, calls, worktrees, head };
}
test('the stranded entry point refuses in order before it creates any worktree', (t) => {
	const f = entryFixture(t);
	const attemptPath = `actions/runs/${f.record.runId}/attempts/${f.record.attempt}`;
	const artifactsPath = `actions/runs/${f.record.runId}/artifacts`;
	const gh = () =>
		f
			.calls()
			.filter((call) => call.tool === 'gh')
			.map((call) => call.args[1]);
	// A run that did not end cancelled is refused before its artifacts are listed (in preflight).
	f.respond({ [attemptPath]: { ...f.attempt, conclusion: 'failure' }, [artifactsPath]: {} });
	let result = f.invoke(['preflight']);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /Stranded workflow attempt/);
	assert.deepEqual(gh(), [`repos/lushly-dev/afd/${attemptPath}`]);
	// Retained evidence is refused before the runner is checked.
	f.respond({
		[attemptPath]: f.attempt,
		[artifactsPath]: {
			total_count: 1,
			artifacts: [{ name: `npm-publication-${f.record.runId}-1` }],
		},
	});
	result = f.invoke(['preflight'], { RUNNER_TEMP: '' });
	assert.match(result.stderr, /retained publication evidence/);
	f.respond({ [attemptPath]: f.attempt, [artifactsPath]: { total_count: 0, artifacts: [] } });
	const preflightOut = join(f.temporary, 'preflight-output');
	result = f.invoke(['preflight'], { GITHUB_OUTPUT: preflightOut, RUNNER_TEMP: '' });
	assert.match(result.stderr, /GitHub hosted runner/);
	// Preflight writes stranded and specimen outputs for the split workflow jobs (#4731).
	result = f.invoke(['preflight'], { GITHUB_OUTPUT: preflightOut });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(readFileSync(preflightOut, 'utf8'), 'stranded=true\nspecimen=false\n');
	// Prepare runs in a credential-free job: it makes no gh calls and checks the runner temp first.
	const ghBeforePrepare = gh().length;
	result = f.invoke(['prepare'], { GH_TOKEN: '', RUNNER_TEMP: '' });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /GitHub hosted runner/);
	assert.equal(gh().length, ghBeforePrepare, 'prepare makes no GitHub API calls');
	// The finish step needs the prepare job's plan artifact, and touches no claim without it.
	result = f.invoke([]);
	assert.match(result.stderr, /prepare job/);
	// A prepared plan whose revision or intent digest differs from the approval is refused before
	// restoring artifacts or creating a worktree (#4731).
	const preparedDir = join(f.temporary, 'npm-recovery-prepared', 'npm-recovery');
	mkdirSync(preparedDir, { recursive: true });
	for (const bad of [
		{ sourceRevision: '0'.repeat(40), intentDigest: f.record.intentDigest, artifacts: [] },
		{ sourceRevision: f.record.sourceRevision, intentDigest: '0'.repeat(64), artifacts: [] },
	]) {
		writeFileSync(join(preparedDir, 'npm-plan.json'), JSON.stringify(bad));
		result = f.invoke([]);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Repacked plan differs from the recovery approval/);
	}
	assert.equal(f.calls().filter((call) => call.tool === 'pnpm').length, 0);
	assert.equal(f.worktrees(), 1);
	assert.equal(existsSync(join(f.temporary, 'npm-recovery-source')), false);
	result = f.invoke(['unknown']);
	assert.match(result.stderr, /Usage/);
});
test('the stranded entry point refuses another toolchain before it installs anything', (t) => {
	const f = entryFixture(t, { nvmrc: '1' });
	const result = f.invoke(['prepare']);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /toolchain differs/);
	assert.equal(f.worktrees(), 2, 'the frozen worktree exists');
	assert.deepEqual(
		f.calls().filter((call) => call.tool === 'pnpm'),
		[]
	);
});
test('an evidence approval has nothing to prepare', (t) => {
	const f = entryFixture(t, {
		approvalRecord: (head, intentDigest) => ({ ...approval, sourceRevision: head, intentDigest }),
	});
	const result = f.invoke(['prepare']);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /nothing to prepare/);
	assert.deepEqual(f.calls(), []);
});
