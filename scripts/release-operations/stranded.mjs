/**
 * Recovery of a claim a run left pending without evidence (#4161): the run's plan and receipt are
 * gone, so the frozen source is repacked, every registry tarball must match its repack byte for
 * byte, and only then is the claim adopted, the existing tags and releases adopted, and the claim
 * completed. Nothing is uploaded.
 *
 * It runs across three workflow jobs (#4731): `downloadStrandedSpecimenHosts` runs in the
 * read-only preflight job; `prepareFrozenSource` and `planStranded` run in an unprivileged prepare
 * job with no credentials or cache writes; `finishStranded` runs in the credentialed recovery job
 * on a clean worktree, re-verifying the plan, channel, and every registry tarball before finalizing.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
/**
 * What the frozen install, gate and pack never see: GitHub tokens, OIDC, git credentials, and the
 * names of the runner's files that set a later step's environment, PATH, outputs and state. Hiding
 * the names is defence in depth: the same OS user can still find those files (#4611).
 */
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
					'GITHUB_ENV',
					'GITHUB_PATH',
					'GITHUB_OUTPUT',
					'GITHUB_STATE',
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
 * Download the stranded run's prebuilt Specimen hosts in the credentialed preflight job, before
 * the unprivileged prepare job runs any code from the frozen source (#4731).
 */
export function downloadStrandedSpecimenHosts({
	root,
	temporary,
	approval,
	environment = process.env,
	command = run,
}) {
	const selected =
		JSON.parse(
			command('git', ['show', `${approval.sourceRevision}:.release/npm-intent.json`], root)
		).selectedUnits ?? [];
	if (!selected.includes('specimen')) return false;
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
	return true;
}
/**
 * Check out the approval's source revision and leave it as the release job left its checkout
 * before planning: installed, through the quality gate (whose build is what is packed) and packed
 * protocol conformance, with the stranded run's own Specimen hosts staged. Runs with no credential
 * in its own job (#4731); any Specimen hosts are downloaded beforehand by recovery preflight.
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
		if (!existsSync(directory))
			throw new Error('Missing prebuilt Specimen hosts from recovery preflight');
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
/**
 * A digest of every git configuration entry `directory` reads, from the system, global, local and
 * worktree files and their includes, but not those the command line or `GIT_CONFIG_*` set: the
 * finish step's credential is one. The frozen prepare shares the checkout's Git common directory
 * (its `config` and `hooks/`) and the runner's home, so the workflow records this before it and the
 * finish step refuses when it changed (#4611): an `http.proxy`, `url.<base>.insteadOf` or
 * `core.hooksPath` left there would otherwise apply with the tag credential in reach.
 */
export function gitConfiguration(directory, runner = run) {
	const fields = runner(
		'git',
		['config', '--list', '--show-scope', '--show-origin', '--null'],
		directory
	).split('\0');
	const entries = [];
	for (let index = 0; index + 2 < fields.length; index += 3)
		if (fields[index] !== 'command') entries.push(fields.slice(index, index + 3));
	return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}
/**
 * Refuse a frozen source whose git directory is not still the checkout's own worktree entry. Its
 * `.git` file is the frozen prepare's to rewrite, and a git directory of its choosing, with a common
 * directory of its own, would bring a configuration the checkout's digest never reads (#4611).
 */
export function assertFrozenWorktree(root, frozen, runner = run) {
	const directory = (path, flag) =>
		realpathSync(runner('git', ['rev-parse', '--path-format=absolute', flag], path).trim());
	const common = directory(root, '--git-common-dir');
	const own = directory(frozen, '--absolute-git-dir');
	if (
		directory(frozen, '--git-common-dir') !== common ||
		(own !== common && dirname(own) !== join(common, 'worktrees'))
	)
		throw new Error("Frozen source's git directory is not the checkout's worktree entry");
}
/**
 * Finalization's commands: a tag push streams its output, the rest are captured and keep their
 * options, such as a tag read's timeout. The push runs no hook: the release workflow's `LEFTHOOK=0`
 * leaves the repository's own doing nothing, and any other would be one the frozen prepare could
 * have planted in the shared Git common directory (#4611).
 */
export function finalizeCommand({ exec = execFileSync, run: runner = run } = {}) {
	return (program, args, directory, ...options) =>
		program === 'git' && args[0] === 'push'
			? (exec(
					program,
					['-c', 'core.hooksPath=/dev/null', 'push', '--no-verify', ...args.slice(1)],
					{ cwd: directory, stdio: 'inherit', encoding: 'utf8' }
				) ?? '')
			: runner(program, args, directory, ...options);
}
/**
 * Adopt the claim once every registry tarball matches the plan's repack, then adopt the existing
 * tags and releases and complete the claim. `root` is the main checkout that pushes a missing tag;
 * `gitConfiguration` is an optional digest verified when provided; `claim` passes transport
 * options to every claim write.
 */
export function finishStranded({
	root,
	frozen,
	approval,
	output,
	plan,
	gitConfiguration: recorded,
	registry = readRegistry,
	readback = readPublished,
	command = finalizeCommand(),
	claim: claimOptions = {},
}) {
	assertFrozenWorktree(root, frozen);
	if (recorded !== undefined) {
		if (!/^[0-9a-f]{64}$/.test(recorded ?? ''))
			throw new Error('No git configuration digest recorded before the frozen prepare');
		if (gitConfiguration(root) !== recorded)
			throw new Error(
				'Git configuration changed during the frozen prepare; recover from a fresh run'
			);
	}
	if (
		approval?.mode !== STRANDED_MODE ||
		plan?.sourceRevision !== approval.sourceRevision ||
		plan.intentDigest !== approval.intentDigest
	)
		throw new Error('Repacked plan differs from the recovery approval');
	const intent = readIntent(frozen);
	const expectedChannel = releaseChannel(loadInventory(frozen), intent.selectedUnits);
	if (plan.route !== expectedChannel.route || plan.distTag !== expectedChannel.distTag)
		throw new Error('Repacked plan channel differs from the frozen source inventory');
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
