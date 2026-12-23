#!/usr/bin/env node
/** Explicit operator recovery of a reviewed, artifact-bound npm publication. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { assertNoReleaseHold } from './check-january-breaks.mjs';
import { releaseClaim } from './release-claim.mjs';
import { finalizeRelease } from './release-finalize.mjs';
import { committedIntent } from './release-operations/intent.mjs';
import { publishPlan, validatePlan } from './release-operations/publish.mjs';
import {
	restoreRecoveryArtifacts,
	retainedReceipt,
	STRANDED_MODE,
	validateFailureAttempt,
	validateNoRetainedEvidence,
	validateOriginalAttempt,
	validateRecoveryApproval,
	validateRecoveryEvidence,
	validateStrandedAttempt,
	validateStrandedFailureAttempt,
} from './release-operations/recovery-approval.mjs';
import { hash, json, run } from './release-operations/shared.mjs';
import {
	downloadStrandedSpecimenHosts,
	finalizeCommand,
	finishStranded,
	holdClaim,
	planStranded,
	prepareFrozenSource,
} from './release-operations/stranded.mjs';

// A stranded claim's recovery runs across three jobs (#4731): `preflight` (read-only GH_TOKEN, no
// frozen code) validates the approval and downloads any Specimen hosts; `prepare` (its own job with
// no credentials) installs, gates and repacks the frozen source; `finish` (the credentialed job,
// never running frozen code) restores the prepared plan and tarballs, creates its own worktree,
// verifies every registry tarball byte-for-byte, and finalizes. An evidence recovery needs only
// `preflight` (to see it is not stranded) and `finish`.
const [phase = 'finish', ...extra] = process.argv.slice(2);
if (!['preflight', 'prepare', 'finish'].includes(phase) || extra.length)
	throw new Error('Usage: release-recover.mjs [preflight|prepare|finish]');

const repository = 'lushly-dev/afd';
const root = process.cwd();
assertNoReleaseHold(root);
const approvalPath = '.release/npm-recovery.json';
const approvalBytes = readFileSync(resolve(root, approvalPath), 'utf8');
if (run('git', ['show', `HEAD:${approvalPath}`], root) !== approvalBytes)
	throw new Error('Recovery approval must be committed');
const approval = JSON.parse(approvalBytes);
// Main must still carry the reviewed intent's exact bytes, but not the packages' source: main moves
// on (a dependency bump) after a publication, and the plan's source is checked below, at the frozen
// revision the artifacts came from (validatePlan reads the intent and its source digest there).
validateRecoveryApproval(approval, approvalBytes, process.env, committedIntent(root).intentDigest);
const api = (endpoint) => JSON.parse(run('gh', ['api', `repos/${repository}/${endpoint}`], root));
const temporary = process.env.RUNNER_TEMP;
const retained = temporary && join(temporary, 'npm-recovery-original');
const output = temporary && join(temporary, 'npm-recovery');
const stranded = approval.mode === STRANDED_MODE;
if (phase === 'prepare' && !stranded) console.log('An evidence recovery has nothing to prepare');
else {
	// `prepare` runs in a credential-free job (#4731); `preflight` and `finish` both run the API checks.
	if (phase !== 'prepare') {
		const original = api(`actions/runs/${approval.runId}/attempts/${approval.attempt}`);
		if (stranded) {
			validateStrandedAttempt(approval, original);
			validateNoRetainedEvidence(
				approval,
				api(`actions/runs/${approval.runId}/artifacts?per_page=100`)
			);
			if (approval.failure)
				validateStrandedFailureAttempt(
					approval,
					api(`actions/runs/${approval.failure.runId}/attempts/${approval.failure.attempt}`)
				);
		} else validateOriginalAttempt(approval, original);
	}
	if (phase === 'preflight') {
		if (!process.env.GITHUB_OUTPUT) throw new Error('preflight writes a GitHub step output');
		let specimen = false;
		if (stranded) {
			requireHostedTemp();
			specimen = downloadStrandedSpecimenHosts({ root, temporary, approval });
		}
		appendFileSync(process.env.GITHUB_OUTPUT, `stranded=${stranded}\nspecimen=${specimen}\n`);
	} else {
		requireHostedTemp();
		if (!stranded) recoverRetained();
		else if (phase === 'prepare') prepareRepack();
		else finishRepack();
	}
}

function requireHostedTemp() {
	if (
		!temporary ||
		!isAbsolute(temporary) ||
		process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
		process.env.RUNNER_OS !== 'Linux'
	)
		throw new Error('Recovery requires a GitHub hosted runner temporary directory');
}

/**
 * The stranded run retained no plan. This job, which has no credentials (#4731), checks out its
 * source and installs, gates and repacks it, leaving the sealed plan and tarballs for upload.
 */
function prepareRepack() {
	const frozen = join(temporary, 'npm-recovery-source');
	const artifactsDirectory = join(temporary, 'npm-plan.json.artifacts');
	if ([retained, output, frozen, artifactsDirectory].some((path) => existsSync(path)))
		throw new Error('Recovery output already exists');
	mkdirSync(output);
	prepareFrozenSource({ root, frozen, temporary, approval });
	const plan = planStranded({ frozen, approval, output, artifactsDirectory });
	console.log(`Repacked ${plan.artifacts.length} packages at ${approval.sourceRevision}`);
}
/**
 * The credentialed recovery job: restore the prepared plan and tarballs from the prepare job's
 * artifact, create a clean worktree at the approved revision, re-verify every registry tarball
 * byte-for-byte, then adopt, finalize and complete.
 */
function finishRepack() {
	const prepared = join(temporary, 'npm-recovery-prepared');
	const planFile = join(prepared, 'npm-recovery', 'npm-plan.json');
	if (!existsSync(planFile))
		throw new Error(`Run the prepare job first: no repacked plan at ${planFile}`);
	const frozen = join(temporary, 'npm-recovery-source');
	if (existsSync(output) || existsSync(frozen)) throw new Error('Recovery output already exists');
	const plan = json(planFile);
	if (
		plan?.sourceRevision !== approval.sourceRevision ||
		plan.intentDigest !== approval.intentDigest
	)
		throw new Error('Repacked plan differs from the recovery approval');
	restoreRecoveryArtifacts(plan, prepared, temporary);
	run('git', ['worktree', 'add', '--detach', frozen, approval.sourceRevision], root);
	mkdirSync(output);
	const save = (name, value) =>
		writeFileSync(join(output, name), `${JSON.stringify(value, null, '\t')}\n`);
	save('npm-plan.json', plan);
	save('recovery-approval.json', approval);
	finishStranded({
		root,
		frozen,
		approval,
		output,
		plan,
	});
	console.log(
		`Recovered the stranded claim ${approval.pendingStatusId} from a repack of ${approval.sourceRevision}`
	);
}

function recoverRetained() {
	if (existsSync(retained) || existsSync(output)) throw new Error('Recovery output already exists');
	mkdirSync(retained);
	mkdirSync(output);
	run(
		'gh',
		[
			'run',
			'download',
			approval.runId,
			'--repo',
			repository,
			'--name',
			`npm-publication-${approval.runId}-${approval.attempt}`,
			'--dir',
			retained,
		],
		root
	);
	const plan = json(join(retained, 'npm-plan.json'));
	let priorRoot = retained;
	if (approval.failure) {
		const failure = approval.failure;
		validateFailureAttempt(
			approval,
			api(`actions/runs/${failure.runId}/attempts/${failure.attempt}`)
		);
		const failedBundle = join(temporary, 'npm-recovery-failed');
		if (existsSync(failedBundle))
			throw new Error('Failed recovery evidence directory already exists');
		mkdirSync(failedBundle);
		run(
			'gh',
			[
				'run',
				'download',
				failure.runId,
				'--repo',
				repository,
				'--name',
				`npm-recovery-${failure.runId}-${failure.attempt}`,
				'--dir',
				failedBundle,
			],
			root
		);
		priorRoot = join(failedBundle, 'npm-recovery');
		if (json(join(priorRoot, 'npm-plan.json')).binding !== plan.binding)
			throw new Error('Failed recovery used a different artifact plan');
	}
	const prior = retainedReceipt(priorRoot);
	const failed = json(join(priorRoot, 'npm-claim-result.json'));
	validateRecoveryEvidence(approval, plan, failed);
	restoreRecoveryArtifacts(plan, retained, temporary);
	const frozen = join(temporary, 'npm-recovery-source');
	run('git', ['worktree', 'add', '--detach', frozen, approval.sourceRevision], root);
	validatePlan(frozen, plan, plan.core.registryEvidence);
	const save = (name, value) =>
		writeFileSync(join(output, name), `${JSON.stringify(value, null, '\t')}\n`);
	save('npm-plan.json', plan);
	save('recovery-approval.json', approval);
	save('original-failure.json', json(join(retained, 'npm-claim-result.json')));
	save('prior-failure.json', failed);
	const claim = releaseClaim({
		action: 'reconcile',
		root: frozen,
		claim: failed,
		plan,
		receipt: prior,
	});
	save('npm-claim.json', claim);
	const receiptFile = join(output, 'npm-publication.json');
	try {
		const receipt = publishPlan({
			root: frozen,
			plan,
			receiptFile,
			previouslyPublished: claim.reconciliation.verified,
			...(claim.reconciliation.finalizationOnly
				? {
						publisher: () => {
							throw new Error('Finalization-only recovery cannot upload packages');
						},
					}
				: {}),
		});
		receipt.recovery = {
			finalizationOnly: claim.reconciliation.finalizationOnly === true,
			priorFinalization: prior.finalization,
			originalRunId: approval.runId,
			originalAttempt: approval.attempt,
			failedStatusId: approval.failedStatusId,
			originalReceiptHash: hash(readFileSync(join(retained, 'npm-publication.json'))),
			priorReceiptHash: hash(readFileSync(join(priorRoot, 'npm-publication.json'))),
			priorFailure: approval.failure ?? { runId: approval.runId, attempt: approval.attempt },
		};
		save('npm-publication.json', receipt);
		finalizeRelease({
			root: frozen,
			pushRoot: root,
			plan,
			receipt,
			receiptFile,
			command: finalizeCommand(),
		});
		const result = releaseClaim({ action: 'complete', root: frozen, claim, plan, receipt });
		save('npm-claim-result.json', result);
		console.log(
			`Recovered ${plan.artifacts.length} verified packages from ${approval.sourceRevision}`
		);
	} catch (error) {
		if (existsSync(receiptFile)) {
			const held = json(receiptFile);
			if (held.state === 'complete' && held.finalization?.state !== 'complete') {
				held.finalization = {
					...held.finalization,
					state: 'held',
					head: plan.sourceRevision,
					reason: error.message,
				};
				save('npm-publication.json', held);
			}
		}
		holdClaim({ root: frozen, plan, receiptFile, save });
		throw error;
	}
}
