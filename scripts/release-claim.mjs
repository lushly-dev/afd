#!/usr/bin/env node
/** Durable fail-closed npm claims on the earliest occurrence of the exact intent bytes. */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNoReleaseHold } from './check-january-breaks.mjs';
import { loadInventory } from './release/control.mjs';
import {
	intentOrigin,
	pushBroughtIntent,
	validateSupersedes,
} from './release-operations/intent.mjs';
import { validatePlan } from './release-operations/publish.mjs';
import { reconcilePublication } from './release-operations/recovery.mjs';
import { hash, json, run } from './release-operations/shared.mjs';

const intentPath = '.release/npm-intent.json';
const repository = 'lushly-dev/afd';
/**
 * GitHub's commit statuses API is eventually consistent: a GET right after POST can miss the
 * status just created and hold a release before any upload (#1590 / run 44827924550). Retry only
 * exact replication lag (empty on acquire, or the prior status ID on complete/fail/reconcile)
 * within a short deadline that bounds every readback request; fail immediately on any unexpected
 * or conflicting status, a mismatched field or context on the written ID, a malformed status
 * response, or an API error.
 */
export const CLAIM_READBACK_DEADLINE_MS = 30_000;
export const CLAIM_READBACK_MAX_ATTEMPTS = 6;
const firstReadbackWaitMs = 1000;
const longestReadbackWaitMs = 8_000;
const held = (message) =>
	new Error(`Publication held: ${message}; explicit operator reconciliation required`);
export function githubApi({ root, endpoint, body, timeoutMs }) {
	return JSON.parse(
		execFileSync(
			'gh',
			[
				'api',
				'--hostname',
				'github.com',
				'--method',
				body ? 'POST' : 'GET',
				endpoint,
				...(body ? ['--input', '-'] : []),
			],
			{
				cwd: root,
				encoding: 'utf8',
				input: body ? JSON.stringify(body) : undefined,
				stdio: ['pipe', 'pipe', 'pipe'],
				...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
			}
		)
	);
}
function identity({ root, environment, command }) {
	if (!existsSync(resolve(root, intentPath))) return null;
	const bytes = readFileSync(resolve(root, intentPath));
	const record = JSON.parse(bytes.toString('utf8'));
	const inventory = loadInventory(root);
	if (
		record.schemaVersion !== 1 ||
		!Array.isArray(record.selectedUnits) ||
		!record.selectedUnits.length ||
		new Set(record.selectedUnits).size !== record.selectedUnits.length ||
		record.selectedUnits.some((id) => {
			const unit = inventory.units.find((entry) => entry.id === id);
			return unit?.protocol !== 'npm-changesets' || unit.authority !== `github: ${repository}`;
		})
	)
		throw held('intent publisher authority is unknown');
	if (environment.GH_REPO && environment.GH_REPO !== repository)
		throw held('GH_REPO differs from approved repository');
	for (const args of [
		['remote', 'get-url', 'origin'],
		['remote', 'get-url', '--push', 'origin'],
	]) {
		const origin = command('git', args, root).trim();
		if (
			![
				`https://github.com/${repository}`,
				`https://github.com/${repository}.git`,
				`git@github.com:${repository}`,
				`git@github.com:${repository}.git`,
			].includes(origin)
		)
			throw held('origin differs from approved repository');
	}
	if (command('git', ['rev-parse', '--is-shallow-repository'], root).trim() !== 'false')
		throw held('full git history is required');
	const intentDigest = hash(bytes);
	try {
		validateSupersedes(record, intentDigest);
	} catch {
		throw held('intent supersedes record is invalid');
	}
	if (hash(command('git', ['show', `HEAD:${intentPath}`], root)) !== intentDigest)
		throw held('current intent is not committed');
	const commit = intentOrigin({ root, digest: intentDigest, command, fail: held });
	if (!commit) throw held('current intent has no committed origin');
	return { repository, commit, context: `release/npm/${intentDigest}`, intentDigest };
}
function statuses(options, key, { deadline, expectedId } = {}) {
	const matching = [];
	const seen = new Set();
	for (let page = 1; page <= 100; page++) {
		let timeoutMs;
		if (deadline !== undefined) {
			const remaining = deadline - options.now();
			if (remaining <= 0) throw held('durable claim readback differs');
			timeoutMs = Math.max(1, Math.ceil(remaining));
		}
		const result = options.api({
			root: options.root,
			endpoint: `repos/${repository}/commits/${key.commit}/statuses?per_page=100&page=${page}`,
			...(timeoutMs !== undefined ? { timeoutMs } : {}),
		});
		if (!Array.isArray(result) || result.length > 100) throw held('unknown GitHub status response');
		for (const entry of result) {
			if (
				!entry ||
				!Number.isSafeInteger(entry.id) ||
				entry.id <= 0 ||
				typeof entry.context !== 'string' ||
				seen.has(entry.id)
			)
				throw held('malformed or repeated GitHub status');
			seen.add(entry.id);
			// A written status ID reported under a different context contradicts the POST response;
			// fail closed at once instead of filtering it out and treating the readback as lag.
			if (expectedId !== undefined && entry.id === expectedId && entry.context !== key.context)
				throw held('durable claim readback differs');
			if (entry.context === key.context) {
				if (
					!['pending', 'success', 'failure', 'error'].includes(entry.state) ||
					typeof entry.target_url !== 'string'
				)
					throw held('unknown release claim outcome');
				matching.push(entry);
			}
		}
		if (result.length < 100) return matching.sort((a, b) => b.id - a.id);
	}
	throw held('GitHub status pagination exceeded safety bound');
}
/** The target URL a claim write records: the run attempt that owns it. */
export const runAttemptUrl = (runId, attempt) =>
	`https://github.com/${repository}/actions/runs/${runId}/attempts/${attempt}`;
const runAttemptPattern =
	/^https:\/\/github\.com\/lushly-dev\/afd\/actions\/runs\/[1-9]\d*\/attempts\/[1-9]\d*$/;
function owner(environment) {
	if (
		environment.GITHUB_SERVER_URL !== 'https://github.com' ||
		environment.GITHUB_REPOSITORY !== repository ||
		!/^\d+$/.test(environment.GITHUB_RUN_ID ?? '') ||
		!/^\d+$/.test(environment.GITHUB_RUN_ATTEMPT ?? '')
	)
		throw held('claim writes require a known GitHub Actions run and attempt');
	return runAttemptUrl(environment.GITHUB_RUN_ID, environment.GITHUB_RUN_ATTEMPT);
}
function verifyOwn(key, current, claim, targetUrl) {
	if (
		claim?.state !== 'pending' ||
		!current ||
		current.state !== 'pending' ||
		claim.statusId !== current.id ||
		claim.targetUrl !== targetUrl ||
		current.target_url !== targetUrl ||
		Object.entries(key).some(([name, value]) => claim[name] !== value)
	)
		throw held('pending claim is not owned by this run attempt');
}
function post(
	options,
	key,
	state,
	targetUrl,
	{ recoveryStatusId, recoveredState = 'held', expectedPriorId = null } = {}
) {
	const result = options.api({
		root: options.root,
		endpoint: `repos/${repository}/statuses/${key.commit}`,
		body: {
			state,
			context: key.context,
			target_url: targetUrl,
			description: recoveryStatusId
				? `Explicit recovery of ${recoveredState} status ${recoveryStatusId}; verification pending`
				: state === 'success'
					? 'npm upload and finalization verified'
					: 'npm publication requires reconciliation until complete',
		},
	});
	if (
		!result ||
		!Number.isSafeInteger(result.id) ||
		result.id <= 0 ||
		result.state !== state ||
		result.context !== key.context ||
		result.target_url !== targetUrl ||
		(expectedPriorId !== null && result.id <= expectedPriorId)
	)
		throw held('GitHub did not confirm durable claim write');
	const deadline = options.now() + CLAIM_READBACK_DEADLINE_MS;
	let pause = firstReadbackWaitMs;
	for (let attempt = 0; attempt < CLAIM_READBACK_MAX_ATTEMPTS; attempt++) {
		if (deadline - options.now() <= 0) break;
		const entries = statuses(options, key, { deadline, expectedId: result.id });
		const current = entries[0];
		if (current?.id === result.id) {
			if (
				(expectedPriorId === null ? entries.length !== 1 : entries[1]?.id !== expectedPriorId) ||
				current.state !== state ||
				current.target_url !== targetUrl
			)
				throw held('durable claim readback differs');
			return {
				...key,
				state: state === 'success' ? 'succeeded' : state,
				statusId: result.id,
				targetUrl,
			};
		}
		// Only exact replication lag may retry: empty on acquire, or still showing the exact prior
		// status ID on complete/fail/reconcile. Any other status ID is a concurrent write.
		const stale = expectedPriorId === null ? entries.length === 0 : current?.id === expectedPriorId;
		if (!stale) throw held('durable claim readback differs');
		const remaining = deadline - options.now();
		if (attempt >= CLAIM_READBACK_MAX_ATTEMPTS - 1 || remaining <= pause) break;
		options.wait(pause);
		pause = Math.min(pause * 2, longestReadbackWaitMs);
	}
	throw held('durable claim readback differs');
}
/** Injected transports are used by tests; the CLI always uses GitHub's authenticated API. */
export function releaseClaim({
	action,
	root,
	claim,
	plan,
	receipt,
	stranded,
	observer = false,
	since,
	environment = process.env,
	command = run,
	api = githubApi,
	validate = validatePlan,
	reconcile = reconcilePublication,
	now = () => performance.now(),
	wait = (milliseconds) =>
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds),
}) {
	if (!['inspect', 'acquire', 'complete', 'fail', 'reconcile', 'adopt', 'hold'].includes(action))
		throw new Error('Unknown claim action');
	const options = { root, environment, command, api, now, wait };
	const key = identity(options);
	if (!key) {
		if (action !== 'inspect') throw held('release intent is missing');
		return { state: 'missing' };
	}
	// A hold runs as a job ends, so one deadline bounds every read it makes, each request included.
	const holdDeadline = action === 'hold' ? now() + CLAIM_READBACK_DEADLINE_MS : undefined;
	const current = statuses(options, key, { deadline: holdDeadline })[0];
	if (action === 'inspect') {
		// Only the run of the push that brought the intent publishes it (intent.mjs), so to any
		// other run a pending claim is that run publishing, not a hold. A failed claim holds all.
		if (
			current?.state === 'pending' &&
			(observer || !pushBroughtIntent({ root, path: intentPath, since, command }))
		)
			return { ...key, state: 'busy', statusId: current.id, targetUrl: current.target_url };
		if (current && current.state !== 'success')
			throw held(`durable release claim is ${current.state}`);
		return {
			...key,
			state: current ? 'succeeded' : 'unclaimed',
			...(current ? { statusId: current.id } : {}),
		};
	}
	const targetUrl = owner(environment);
	if (action === 'reconcile') {
		if (
			current?.state !== 'failure' ||
			claim?.state !== 'failure' ||
			claim.statusId !== current.id ||
			claim.targetUrl !== current.target_url ||
			claim.targetUrl === targetUrl ||
			Object.entries(key).some(([name, value]) => claim[name] !== value) ||
			// The plan's revision, not the intent's: a release carried by a later push is built
			// after the commit that introduced its intent. The key is read from this checkout's
			// history, so the intent commit is an ancestor of it.
			plan?.sourceRevision !== command('git', ['rev-parse', 'HEAD'], root).trim() ||
			plan.intentDigest !== key.intentDigest
		)
			throw held('recovery does not match the exact failed claim');
		const reconciliation = reconcile({ root, plan, receipt });
		if (statuses(options, key)[0]?.id !== current.id)
			throw held('failed claim changed during reconciliation');
		return {
			...post(options, key, 'pending', targetUrl, {
				recoveryStatusId: current.id,
				expectedPriorId: current.id,
			}),
			recoveredFrom: { statusId: current.id, targetUrl: current.target_url },
			reconciliation,
		};
	}
	// A run that ended without recording an outcome left its claim pending (#4161). Adoption takes
	// over only that exact status, from another run, after the repacked artifacts verify against the
	// registry; a failure before then leaves the stranded claim as it was, holding every later run.
	// A retry names the failed (or, unheld, still pending) status of the recovery that adopted it,
	// and `origin` ties it to the stranded status the approval names, still in the history.
	if (action === 'adopt') {
		const states = stranded?.states ?? ['pending'];
		const origin = stranded?.origin ?? stranded;
		if (
			!stranded ||
			!states.every((state) => ['pending', 'failure'].includes(state)) ||
			!states.includes(current?.state) ||
			current.id !== stranded.statusId ||
			current.target_url !== stranded.targetUrl ||
			!runAttemptPattern.test(stranded.targetUrl) ||
			stranded.targetUrl === targetUrl ||
			stranded.intentDigest !== key.intentDigest ||
			!runAttemptPattern.test(origin?.targetUrl ?? '') ||
			!statuses(options, key).some(
				(entry) =>
					entry.id === origin.statusId &&
					entry.state === 'pending' &&
					entry.target_url === origin.targetUrl
			) ||
			plan?.sourceRevision !== command('git', ['rev-parse', 'HEAD'], root).trim() ||
			plan.intentDigest !== key.intentDigest
		)
			throw held('adoption does not match the exact stranded claim');
		const reconciliation = reconcile({ root, plan, repacked: true });
		if (statuses(options, key)[0]?.id !== current.id)
			throw held('stranded claim changed during reconciliation');
		return {
			...post(options, key, 'pending', targetUrl, {
				recoveryStatusId: current.id,
				recoveredState: current.state === 'pending' ? 'stranded' : 'failed',
				expectedPriorId: current.id,
			}),
			recoveredFrom: { statusId: current.id, targetUrl: current.target_url },
			reconciliation,
		};
	}
	if (action === 'acquire') {
		if (current) throw held(`existing release claim is ${current.state}`);
		return post(options, key, 'pending', targetUrl, { expectedPriorId: null });
	}
	// The hold steps run when a job fails or is cancelled, and a cancel can land between a claim POST
	// and the file that records it; so the claim to hold is the one GitHub shows this attempt owning.
	// A success, or another run's claim, is never written over. A receipt that finished finalizing
	// completes instead: only then can a `complete` POST have landed before the cancel.
	if (action === 'hold') {
		const own = settle(options, key, targetUrl, current, holdDeadline);
		if (own?.target_url !== targetUrl || own.state !== 'pending')
			return {
				...key,
				state: own ? (own.state === 'success' ? 'succeeded' : own.state) : 'unclaimed',
				...(own ? { statusId: own.id, targetUrl: own.target_url } : {}),
				held: false,
			};
		let finished = false;
		if (receipt?.state === 'complete' && receipt.finalization?.state === 'complete')
			try {
				validateCompletion(options, key, plan, receipt, validate);
				finished = true;
			} catch {
				// An incomplete or mismatched completion is held as a failure below.
			}
		return {
			...post(options, key, finished ? 'success' : 'failure', targetUrl, {
				expectedPriorId: own.id,
			}),
			held: !finished,
		};
	}
	verifyOwn(key, current, claim, targetUrl);
	if (action === 'complete') validateCompletion(options, key, plan, receipt, validate);
	return post(options, key, action === 'complete' ? 'success' : 'failure', targetUrl, {
		expectedPriorId: current.id,
	});
}
/** What `complete` requires: the plan, its complete receipt and finalization, at this checkout. */
function validateCompletion({ root, command }, key, plan, receipt, validate) {
	if (
		!plan ||
		plan.intentDigest !== key.intentDigest ||
		!receipt ||
		receipt.binding !== plan.binding ||
		receipt.state !== 'complete' ||
		receipt.finalization?.state !== 'complete' ||
		!Array.isArray(plan.artifacts) ||
		!plan.artifacts.length ||
		!Array.isArray(receipt.publishedPackages) ||
		receipt.publishedPackages.length !== plan.artifacts.length ||
		new Set(receipt.publishedPackages.map((entry) => entry.name)).size !== plan.artifacts.length ||
		!Array.isArray(receipt.finalization.tags) ||
		receipt.finalization.tags.length !== plan.artifacts.length ||
		plan.artifacts.some(
			(artifact) =>
				!receipt.publishedPackages.some(
					(entry) =>
						entry.name === artifact.name &&
						entry.version === artifact.version &&
						entry.tag === `${artifact.name}@${artifact.version}`
				) || !receipt.finalization.tags.includes(`${artifact.name}@${artifact.version}`)
		) ||
		receipt.finalization.head !== command('git', ['rev-parse', 'HEAD'], root).trim()
	)
		throw held('publication, finalization, or current intent binding is incomplete');
	validate(root, plan, plan.core.registryEvidence);
}
/**
 * The latest status, once it is this attempt's own or a success; GitHub's statuses lag their POST
 * (#1590), so a claim this attempt wrote just before it was cancelled may take a few reads to show.
 */
function settle(options, key, targetUrl, first, deadline) {
	let current = first;
	let pause = firstReadbackWaitMs;
	for (let attempt = 1; ; attempt++) {
		if (current && (current.state === 'success' || current.target_url === targetUrl))
			return current;
		if (attempt >= CLAIM_READBACK_MAX_ATTEMPTS || deadline - options.now() <= pause) return current;
		options.wait(pause);
		pause = Math.min(pause * 2, longestReadbackWaitMs);
		current = statuses(options, key, { deadline })[0];
	}
}
export function main(args = process.argv.slice(2)) {
	const action = args.shift();
	const usage =
		'Usage: release-claim.mjs inspect [--observer] [--since <sha>]|acquire|complete|fail|reconcile|hold --output <json> [--root <dir> --claim <json> --plan <json> --receipt <json>]';
	// Adoption needs the approval's stranded status and a repacked plan, which only
	// release-recover.mjs assembles; it is not a command.
	if (action === 'adopt')
		throw new Error('adopt is library-only: release-recover.mjs adopts a stranded claim');
	if (!['inspect', 'acquire', 'complete', 'fail', 'reconcile', 'hold'].includes(action))
		throw new Error(usage);
	if (action === 'reconcile') assertNoReleaseHold(resolve(import.meta.dirname, '..'));
	// `inspect --observer`: this run publishes nothing, so a pending claim is another run's.
	const observer = action === 'inspect' && args.includes('--observer');
	if (observer) args.splice(args.indexOf('--observer'), 1);
	// `inspect --since <sha>`: main before this push, which tells whether the push brought the intent.
	let since;
	if (action === 'inspect' && args.includes('--since')) {
		since = args.splice(args.indexOf('--since'), 2)[1];
		if (!since) throw new Error(usage);
	}
	const options = {};
	while (args.length) {
		const option = args.shift();
		if (
			!['--output', '--root', '--claim', '--plan', '--receipt'].includes(option) ||
			!args[0] ||
			options[option]
		)
			throw new Error(usage);
		options[option] = args.shift();
	}
	if (!options['--output']) throw new Error('Claim output path is required');
	// A hold runs after a failure or cancel at any step, so a plan or receipt it names may not exist.
	const read = (option) => {
		const file = options[option] && resolve(options[option]);
		return file && (action !== 'hold' || existsSync(file)) ? json(file) : undefined;
	};
	const result = releaseClaim({
		action,
		root: resolve(options['--root'] ?? process.cwd()),
		claim: read('--claim'),
		plan: read('--plan'),
		receipt: read('--receipt'),
		observer,
		since,
	});
	writeFileSync(resolve(options['--output']), `${JSON.stringify(result, null, '\t')}\n`);
	process.stdout.write(`${JSON.stringify(result)}\n`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main();
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
