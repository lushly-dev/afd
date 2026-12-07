/**
 * Recovery of a claim a run left pending without evidence (#4161): the run's plan and receipt are
 * gone, so the frozen source is repacked, every registry tarball must match its repack byte for
 * byte, and only then is the claim adopted, the existing tags and releases adopted, and the claim
 * completed. Nothing is uploaded.
 *
 * It runs in two workflow steps. `prepareFrozenSource` and `planStranded` install, gate and pack
 * the frozen source with no credential in its environment, before the tag token exists; the plan
 * they leave in the output directory is what `finishStranded` re-verifies and finalizes.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadInventory, releaseChannel } from '../release/control.mjs';
import { releaseClaim, runAttemptUrl } from '../release-claim.mjs';
import { assertLatestNotPrerelease, assertPublishersExist } from '../release-control.mjs';
import { finalizeRelease } from '../release-finalize.mjs';
import { readIntent } from './intent.mjs';
import { readPublished } from './prerequisites.mjs';
import { createPublishPlan, publishPlan } from './publish.mjs';
import {
	holdReceipt,
	prePublicationEvidence,
	readRegistryEvidence,
	reconcilePublication,
} from './recovery.mjs';
import { STRANDED_MODE } from './recovery-approval.mjs';
import { json, PNPM_NO_INSTALL_ENV, readRegistry, run } from './shared.mjs';

const repository = 'lushly-dev/afd';
/** What the frozen install, gate and pack never see: GitHub tokens, OIDC and git credentials. */
export function credentialFree(environment) {
	return Object.fromEntries(
		Object.entries(environment).filter(
			([name]) =>
				![
					'GH_TOKEN',
					'GITHUB_TOKEN',
					'TAG_TOKEN',
					'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
					'ACTIONS_ID_TOKEN_REQUEST_URL',
					'GIT_CONFIG_PARAMETERS',
				].includes(name) && !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(name)
		)
	);
}
/**
 * The repack's `pnpm pack`, which runs the frozen source's own lifecycle scripts (a Specimen host's
 * `prepack`), with no credential in its environment.
 */
export function credentialFreePack(environment = process.env, runner = run) {
	return (directory, destination) =>
		runner('pnpm', ['pack', '--pack-destination', destination], directory, {
			env: { ...credentialFree(environment), ...PNPM_NO_INSTALL_ENV },
		});
}
/**
 * After a recovery step fails, hold the claim GitHub shows this attempt owning, as the workflow's
 * hold does: never over a success (a `complete` whose POST landed before its readback threw), and
 * completing a receipt that finished finalizing. The step's own error is the one that propagates;
 * the workflow's hold step tries again when this one cannot.
 */
export function holdClaim({ claimOptions = {}, root, plan, receiptFile, save }) {
	try {
		save(
			'npm-claim-result.json',
			releaseClaim({
				...claimOptions,
				action: 'hold',
				root,
				plan,
				receipt: existsSync(receiptFile) ? json(receiptFile) : undefined,
			})
		);
	} catch (error) {
		console.error(`The recovery claim was not held: ${error.message}`);
	}
}
/**
 * Check out the approval's source revision and leave it as the release job left its checkout
 * before planning: installed, through the quality gate (whose build is what is packed) and packed
 * protocol conformance, with the stranded run's own Specimen hosts staged. Only the host download
 * is authenticated, and it runs before anything the frozen source installs.
 */
export function prepareFrozenSource({
	root,
	frozen,
	temporary,
	approval,
	environment = process.env,
	command = run,
	exec = execFileSync,
}) {
	command('git', ['worktree', 'add', '--detach', frozen, approval.sourceRevision], root);
	const clean = credentialFree(environment);
	// The release job ran on .nvmrc's Node and the packageManager pnpm of this same revision.
	const node = readFileSync(join(frozen, '.nvmrc'), 'utf8').trim();
	const pnpm = json(join(frozen, 'package.json')).packageManager;
	const nodeMatches = /^\d+$/.test(node) && process.versions.node.split('.')[0] === node;
	const pnpmVersion = nodeMatches
		? command('pnpm', ['--version'], frozen, { env: clean }).trim()
		: null;
	if (!nodeMatches || pnpm !== `pnpm@${pnpmVersion}`)
		throw new Error(`Recovery toolchain differs from the frozen source's (Node ${node}, ${pnpm})`);
	const selected = json(join(frozen, '.release/npm-intent.json')).selectedUnits ?? [];
	let hosts = [];
	if (selected.includes('specimen')) {
		const directory = join(temporary, 'specimen-hosts');
		if (existsSync(directory)) throw new Error('Recovery output already exists');
		command(
			'gh',
			[
				'run',
				'download',
				approval.runId,
				'--repo',
				repository,
				'--pattern',
				'specimen-host-binary-*',
				'--dir',
				directory,
			],
			root,
			{ env: environment }
		);
		hosts = loadInventory(frozen)
			.units.find((unit) => unit.id === 'specimen')
			.distributions.map(
				({ manifest }) =>
					manifest.match(/^foundations\/specimen\/packages\/host-([a-z0-9-]+)\/package\.json$/)?.[1]
			)
			.filter(Boolean)
			.map((platform) => [
				platform,
				join(
					directory,
					`specimen-host-binary-${platform}`,
					platform.startsWith('win32-') ? 'specimen-host.exe' : 'specimen-host'
				),
			]);
		if (!hosts.length) throw new Error('Specimen release names no prebuilt host');
	}
	// Exactly what the release job ran before planning, in its order.
	const step = (program, args) =>
		exec(program, args, { cwd: frozen, stdio: 'inherit', env: clean });
	step('pnpm', ['install', '--frozen-lockfile']);
	step('pnpm', ['check:all']);
	step(process.execPath, ['tests/consumers/afd/verify-artifacts.mjs']);
	for (const [platform, binary] of hosts)
		step(process.execPath, ['foundations/specimen/host/stage.mjs', platform, '--binary', binary]);
	return { node: process.version, pnpm: pnpmVersion };
}
const saver = (output) => (name, value) =>
	writeFileSync(join(output, name), `${JSON.stringify(value, null, '\t')}\n`);
/**
 * Pack the prepared frozen source against the registry as the stranded run read it, and leave the
 * sealed plan in `output` for the finish step.
 */
export function planStranded({
	frozen,
	approval,
	output,
	artifactsDirectory,
	registry = readRegistry,
	environment = process.env,
	runner = run,
	pack = credentialFreePack(environment, runner),
}) {
	if (approval?.mode !== STRANDED_MODE) throw new Error('Not a stranded-pending recovery approval');
	if (run('git', ['rev-parse', 'HEAD'], frozen).trim() !== approval.sourceRevision)
		throw new Error('Frozen source revision differs from the recovery approval');
	const intent = readIntent(frozen);
	if (intent.intentDigest !== approval.intentDigest)
		throw new Error('Frozen source carries another release intent than the recovery approval');
	const save = saver(output);
	save('recovery-approval.json', approval);
	// No evidence of what the run planned against survives; the registry now, less exactly what one
	// publication of this intent adds, is what it read (prePublicationEvidence refuses anything else).
	const { distTag } = releaseChannel(loadInventory(frozen), intent.selectedUnits);
	const registryEvidence = prePublicationEvidence(
		{ distributions: intent.distributions, distTag },
		readRegistryEvidence(frozen, intent.selectedUnits, registry)
	);
	const plan = createPublishPlan({
		root: frozen,
		selectedUnits: intent.selectedUnits,
		registryEvidence,
		artifactsDirectory,
		pack,
		environment: credentialFree(environment),
		command: runner,
	});
	// The checks `pnpm release:plan` makes after packing.
	assertPublishersExist(plan, registryEvidence);
	assertLatestNotPrerelease(plan, registryEvidence);
	save('npm-plan.json', plan);
	return plan;
}
/** Finalization's commands: a tag push streams its output (hooks run), the rest are captured. */
export function finalizeCommand({ exec = execFileSync, run: runner = run } = {}) {
	return (program, args, directory) =>
		program === 'git' && args[0] === 'push'
			? (exec(program, args, { cwd: directory, stdio: 'inherit', encoding: 'utf8' }) ?? '')
			: runner(program, args, directory);
}
/**
 * Adopt the claim once every registry tarball matches the plan's repack, then adopt the existing
 * tags and releases and complete the claim. `root` is the main checkout that pushes a missing tag;
 * `claim` passes transport options to every claim write.
 */
export function finishStranded({
	root,
	frozen,
	approval,
	output,
	plan,
	registry = readRegistry,
	readback = readPublished,
	command = finalizeCommand(),
	claim: claimOptions = {},
}) {
	if (
		approval?.mode !== STRANDED_MODE ||
		plan?.sourceRevision !== approval.sourceRevision ||
		plan.intentDigest !== approval.intentDigest
	)
		throw new Error('Repacked plan differs from the recovery approval');
	const save = saver(output);
	const origin = {
		statusId: approval.pendingStatusId,
		targetUrl: runAttemptUrl(approval.runId, approval.attempt),
	};
	const { failure } = approval;
	const adopted = releaseClaim({
		...claimOptions,
		action: 'adopt',
		root: frozen,
		plan,
		stranded: {
			...(failure
				? {
						statusId: failure.statusId,
						targetUrl: runAttemptUrl(failure.runId, failure.attempt),
						states: ['pending', 'failure'],
					}
				: { ...origin, states: ['pending'] }),
			intentDigest: approval.intentDigest,
			origin,
		},
		reconcile: (options) => reconcilePublication({ ...options, registry, readback }),
	});
	save('npm-claim.json', adopted);
	const receiptFile = join(output, 'npm-publication.json');
	try {
		const receipt = publishPlan({
			root: frozen,
			plan,
			receiptFile,
			registry,
			readback,
			previouslyPublished: adopted.reconciliation.verified,
			publisher: () => {
				throw new Error('A stranded recovery cannot upload packages');
			},
		});
		receipt.recovery = {
			mode: STRANDED_MODE,
			plan: 'repacked',
			originalRunId: approval.runId,
			originalAttempt: approval.attempt,
			pendingStatusId: approval.pendingStatusId,
			sourceRevision: approval.sourceRevision,
			...(failure ? { failure } : {}),
		};
		save('npm-publication.json', receipt);
		finalizeRelease({
			root: frozen,
			pushRoot: root,
			plan,
			receipt,
			receiptFile,
			command,
			readback,
		});
		const result = releaseClaim({
			...claimOptions,
			action: 'complete',
			root: frozen,
			claim: adopted,
			plan,
			receipt,
		});
		save('npm-claim-result.json', result);
		return { plan, receipt, claim: result };
	} catch (error) {
		holdReceipt(receiptFile, error.message);
		holdClaim({ claimOptions, root: frozen, plan, receiptFile, save });
		throw error;
	}
}
/** Both steps at once, for a frozen source already prepared. */
export function recoverStranded({ artifactsDirectory, pack, environment, runner, ...options }) {
	const plan = planStranded({ ...options, artifactsDirectory, pack, environment, runner });
	return finishStranded({ ...options, plan });
}
