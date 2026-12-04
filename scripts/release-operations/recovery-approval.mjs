/** Admission checks shared by the manual recovery entry point and negative fixtures. */
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hash, json, repositoryEntry } from './shared.mjs';

const repository = 'lushly-dev/afd';
/**
 * A run that ended after its uploads without recording an outcome (cancelled by the job timeout,
 * run 47423749420, #4161) leaves its claim pending and retains no evidence. Its approval names that
 * pending status instead of a plan binding, since no plan was retained.
 */
export const STRANDED_MODE = 'stranded-pending';
const strandedFields = [
	'attempt',
	'intentDigest',
	'mode',
	'pendingStatusId',
	'runId',
	'schemaVersion',
	'sourceRevision',
];
const runNumber = (value) => typeof value === 'string' && /^[1-9]\d*$/.test(value);
const statusNumber = (value) => Number.isSafeInteger(value) && value > 0;
/**
 * A stranded recovery that failed or was cancelled after it adopted the claim left that claim
 * failed (or pending, if its hold never ran) under its own run; a retry names that attempt and
 * status in `failure`, and repacks and verifies again from the same frozen source.
 */
const strandedFailure = (failure) =>
	failure === undefined ||
	(!!failure &&
		typeof failure === 'object' &&
		!Array.isArray(failure) &&
		JSON.stringify(Object.keys(failure).sort()) === '["attempt","runId","statusId"]' &&
		runNumber(failure.runId) &&
		runNumber(failure.attempt) &&
		statusNumber(failure.statusId));
function validateStrandedApproval(approval) {
	const { failure, ...rest } = approval;
	return (
		JSON.stringify(Object.keys(rest).sort()) === JSON.stringify(strandedFields) &&
		strandedFailure(failure) &&
		approval.schemaVersion === 1 &&
		approval.mode === STRANDED_MODE &&
		runNumber(approval.runId) &&
		runNumber(approval.attempt) &&
		typeof approval.sourceRevision === 'string' &&
		/^[a-f0-9]{40}$/.test(approval.sourceRevision) &&
		typeof approval.intentDigest === 'string' &&
		/^[a-f0-9]{64}$/.test(approval.intentDigest) &&
		statusNumber(approval.pendingStatusId)
	);
}
export function validateRecoveryApproval(approval, bytes, environment, intentDigest) {
	if (
		environment.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
		environment.GITHUB_REF !== 'refs/heads/main' ||
		environment.RECOVERY_APPROVAL !== hash(bytes) ||
		!approval ||
		typeof approval !== 'object' ||
		(Object.hasOwn(approval, 'mode') &&
			(!validateStrandedApproval(approval) || intentDigest !== approval.intentDigest))
	)
		throw new Error('Recovery requires the exact reviewed main-branch approval and intent');
	if (approval.mode === STRANDED_MODE) return;
	if (
		environment.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
		environment.GITHUB_REF !== 'refs/heads/main' ||
		environment.RECOVERY_APPROVAL !== hash(bytes) ||
		approval.schemaVersion !== 1 ||
		!/^\d+$/.test(approval.runId) ||
		!/^\d+$/.test(approval.attempt) ||
		!/^[a-f0-9]{40}$/.test(approval.sourceRevision) ||
		![approval.planBinding, approval.intentDigest].every((value) => /^[a-f0-9]{64}$/.test(value)) ||
		!Number.isSafeInteger(approval.failedStatusId) ||
		approval.failedStatusId < 1 ||
		(approval.failure &&
			(!/^\d+$/.test(approval.failure.runId) ||
				!/^\d+$/.test(approval.failure.attempt) ||
				!/^[a-f0-9]{40}$/.test(approval.failure.sourceRevision))) ||
		intentDigest !== approval.intentDigest
	)
		throw new Error('Recovery requires the exact reviewed main-branch approval and intent');
}
/**
 * A run that failed, or was cancelled (a job timeout cancels it), holds its claim and keeps its
 * evidence (#4161); the retained claim and receipt, checked after this, are what bind the recovery.
 */
const heldConclusions = ['failure', 'cancelled'];
export function validateOriginalAttempt(approval, original) {
	if (
		original.head_sha !== approval.sourceRevision ||
		original.event !== 'push' ||
		original.path !== '.github/workflows/release.yml' ||
		!heldConclusions.includes(original.conclusion) ||
		original.status !== 'completed' ||
		String(original.run_attempt) !== approval.attempt ||
		String(original.id) !== approval.runId ||
		original.repository?.full_name !== repository
	)
		throw new Error('Original workflow attempt does not match recovery approval');
}
/** The stranded attempt: a push to main that release.yml ran and that ended cancelled. */
export function validateStrandedAttempt(approval, original) {
	if (
		approval.mode !== STRANDED_MODE ||
		original?.head_sha !== approval.sourceRevision ||
		original.head_branch !== 'main' ||
		original.event !== 'push' ||
		original.path !== '.github/workflows/release.yml' ||
		original.status !== 'completed' ||
		original.conclusion !== 'cancelled' ||
		String(original.run_attempt) !== approval.attempt ||
		String(original.id) !== approval.runId ||
		original.repository?.full_name !== repository
	)
		throw new Error('Stranded workflow attempt does not match recovery approval');
}
/** The failed or cancelled stranded recovery a retry names: a finished dispatch on main. */
export function validateStrandedFailureAttempt(approval, attempt) {
	const failure = approval.failure;
	if (
		approval.mode !== STRANDED_MODE ||
		!failure ||
		attempt?.head_branch !== 'main' ||
		attempt.event !== 'workflow_dispatch' ||
		attempt.path !== '.github/workflows/release.yml' ||
		attempt.status !== 'completed' ||
		!heldConclusions.includes(attempt.conclusion) ||
		String(attempt.run_attempt) !== failure.attempt ||
		String(attempt.id) !== failure.runId ||
		attempt.repository?.full_name !== repository
	)
		throw new Error('Failed stranded recovery attempt does not match recovery approval');
}
/**
 * A run writes its receipt before its first upload, so one that kept evidence without a receipt
 * was stopped before uploading anything: no recovery adopts it; a reviewed intent that supersedes
 * the held claim replaces it, once the registry shows none of the planned versions.
 */
export function retainedReceipt(directory) {
	const file = join(directory, 'npm-publication.json');
	if (!existsSync(file))
		throw new Error(
			'Publication held: the run recorded no publication receipt, so it uploaded nothing; verify on the registry that no planned version exists, then supersede the held intent (platform-releases.md, "Holds and recovery")'
		);
	return json(file);
}
/**
 * A run that retained publication evidence, from any attempt, belongs to the evidence path, which
 * reads its plan and receipt; repacking is only for a run that retained none.
 */
export function validateNoRetainedEvidence(approval, listing) {
	if (
		!listing ||
		!Array.isArray(listing.artifacts) ||
		!Number.isSafeInteger(listing.total_count) ||
		listing.total_count !== listing.artifacts.length ||
		listing.total_count > 100 ||
		listing.artifacts.some((artifact) => typeof artifact?.name !== 'string')
	)
		throw new Error('Unknown workflow artifact listing for the stranded run');
	if (
		listing.artifacts.some((artifact) =>
			artifact.name.startsWith(`npm-publication-${approval.runId}-`)
		)
	)
		throw new Error('The stranded run retained publication evidence; recover from that evidence');
}
export function validateFailureAttempt(approval, original) {
	const failure = approval.failure;
	if (
		!failure ||
		original.head_sha !== failure.sourceRevision ||
		original.event !== 'workflow_dispatch' ||
		original.path !== '.github/workflows/release.yml' ||
		!heldConclusions.includes(original.conclusion) ||
		original.status !== 'completed' ||
		String(original.run_attempt) !== failure.attempt ||
		String(original.id) !== failure.runId ||
		original.repository?.full_name !== repository
	)
		throw new Error('Failed recovery attempt does not match recovery approval');
}
export function validateRecoveryEvidence(approval, plan, failed) {
	const failure = approval.failure ?? approval;
	if (
		plan.binding !== approval.planBinding ||
		plan.sourceRevision !== approval.sourceRevision ||
		plan.intentDigest !== approval.intentDigest ||
		failed.statusId !== approval.failedStatusId ||
		failed.state !== 'failure' ||
		failed.targetUrl !==
			`https://github.com/${repository}/actions/runs/${failure.runId}/attempts/${failure.attempt}`
	)
		throw new Error('Retained release evidence differs from recovery approval');
}
export function restoreRecoveryArtifacts(plan, retained, temporary) {
	const copies = plan.artifacts.map((artifact, index) => {
		const relative = `npm-plan.json.artifacts/${index}/${artifact.filename}`;
		if (
			!/^[a-z0-9.-]+\.tgz$/.test(artifact.filename) ||
			artifact.file !== join(temporary, relative)
		)
			throw new Error('Sealed artifact path is outside the expected runner layout');
		const source = repositoryEntry(retained, relative, { allowRepositoryMirror: false });
		if (source.kind !== 'file' || hash(readFileSync(source.absolute)) !== artifact.artifactHash)
			throw new Error(`Retained artifact differs: ${artifact.name}`);
		repositoryEntry(temporary, relative, { allowRepositoryMirror: false });
		if (existsSync(artifact.file)) throw new Error('Sealed artifact destination already exists');
		return { source: source.absolute, destination: artifact.file };
	});
	for (const { source, destination } of copies) {
		mkdirSync(dirname(destination), { recursive: true });
		copyFileSync(source, destination);
	}
}
