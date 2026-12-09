#!/usr/bin/env node
/** Explicit operator recovery of a reviewed, artifact-bound npm publication. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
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
	finalizeCommand,
	finishStranded,
	gitConfiguration,
	holdClaim,
	planStranded,
	prepareFrozenSource,
} from './release-operations/stranded.mjs';

// A stranded claim's recovery runs in two steps: `prepare` (no tag token) installs, gates and
// repacks the frozen source; the default step finishes it. An evidence recovery needs only the second.
// `record`, its own step before `prepare`, writes the checkout's git configuration digest as a step
// output that `finish` compares (#4611); the frozen prepare can reach neither that step nor its output.
const [phase = 'finish', ...extra] = process.argv.slice(2);
if (!['record', 'prepare', 'finish'].includes(phase) || extra.length)
	throw new Error('Usage: release-recover.mjs [record|prepare|finish]');
if (phase === 'record') {
	if (!process.env.GITHUB_OUTPUT) throw new Error('record writes a GitHub step output');
	appendFileSync(
		process.env.GITHUB_OUTPUT,
		`git-configuration=${gitConfiguration(process.cwd())}\n`
	);
	process.exit(0);
}
// Before any other git command here, so a changed configuration applies to none of them.
if (
	phase === 'finish' &&
	gitConfiguration(process.cwd()) !== process.env.RECOVERY_GIT_CONFIGURATION
)
	throw new Error(
		'Git configuration changed since the record step, or was not recorded; recover from a fresh run'
	);

const repository = 'lushly-dev/afd';
const root = process.cwd();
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
	if (
		!temporary ||
		!isAbsolute(temporary) ||
		process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
		process.env.RUNNER_OS !== 'Linux'
	)
		throw new Error('Recovery requires a GitHub hosted runner temporary directory');
	if (!stranded) recoverRetained();
	else if (phase === 'prepare') prepareRepack();
	else finishRepack();
}

/**
 * The stranded run retained no plan. This step, which has no tag token, checks out its source and
 * installs, gates and repacks it with no credential in its environment, leaving the sealed plan.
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
/** The step with the tag token: re-verify the prepared plan, then adopt, finalize and complete. */
function finishRepack() {
	const planFile = join(output, 'npm-plan.json');
	if (!existsSync(planFile))
		throw new Error(`Run the prepare step first: no repacked plan at ${planFile}`);
	finishStranded({
		root,
		frozen: join(temporary, 'npm-recovery-source'),
		approval,
		output,
		plan: json(planFile),
		gitConfiguration: process.env.RECOVERY_GIT_CONFIGURATION,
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
