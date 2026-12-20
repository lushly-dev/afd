#!/usr/bin/env node
/** Finalize verified npm uploads; never upload packages or overwrite GitHub state. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { loadInventory } from './release/control.mjs';
import { readPublished, verifyPublished } from './release-operations/prerequisites.mjs';
import { notes, validatePlan } from './release-operations/publish.mjs';
import { json, run } from './release-operations/shared.mjs';

function verifyRepository(command, root, units) {
	const inventory = loadInventory(root);
	const authorities = units.map(
		(id) =>
			inventory.units
				.find((unit) => unit.id === id)
				?.authority.match(/^github:\s*([^/]+\/[^/]+)$/)?.[1]
	);
	for (const args of [
		['remote', 'get-url', 'origin'],
		['remote', 'get-url', '--push', 'origin'],
	]) {
		const remote = command('git', args, root).trim();
		const repository = remote.match(
			/^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/
		)?.[1];
		if (!repository || authorities.some((authority) => authority !== repository))
			throw new Error('GitHub repository does not match approved publisher authority');
	}
}
/**
 * Read-only remote tag lookups get bounded recovery from a confirmed timeout, nothing else. Each
 * attempt is cut at `timeoutMs`; the 3.3.0 read instead waited out curl's own 300,000 ms connect
 * timeout and held finalization (#5467). Three attempts and two pauses take at most 280 seconds,
 * under that single read, and one batched read replaces one per tag. A push or a release is never
 * retried.
 */
export const TAG_READ = Object.freeze({ attempts: 3, timeoutMs: 90_000, delayMs: 5_000 });
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const TIMEOUT_DIAGNOSTIC =
	/^fatal: unable to access '[^']*': (?:(?:Connection|Operation) timed out after \d+ milliseconds|Failed to connect to \S+ port \d+ after \d+ ms: Connection timed out)$/;
const AUTHORIZATION_FAILURE =
	/Authentication failed|could not read (?:Username|Password)|returned error: 40[13]\b/;
/**
 * A timeout this process imposed, or git's terminating diagnostic naming curl's own timeout. An
 * authorization failure anywhere in stderr is never one, and neither is any other failure.
 */
export function tagReadTimedOut(error) {
	const lines = String(error?.stderr ?? '')
		.split(/\r?\n/)
		.filter(Boolean);
	if (lines.some((line) => AUTHORIZATION_FAILURE.test(line))) return false;
	return error?.code === 'ETIMEDOUT' || TIMEOUT_DIAGNOSTIC.test(lines.at(-1) ?? '');
}
/** Each tag's target from one `ls-remote` response: the peeled commit, or a lightweight tag's own. */
export function remoteTargets(output, tags) {
	const wanted = new Map(
		tags.flatMap((tag) => [
			[`refs/tags/${tag}`, tag],
			[`refs/tags/${tag}^{}`, tag],
		])
	);
	const found = new Map();
	// Only empty output means no tag; every record, blank or not, must be exact.
	const records = output === '' ? [] : output.replace(/\r?\n$/, '').split(/\r?\n/);
	for (const line of records) {
		const [, id, ref] = /^([0-9a-f]{40}|[0-9a-f]{64})\t(\S+)$/.exec(line) ?? [];
		if (
			!wanted.has(ref) ||
			found.has(ref) ||
			[...found.values()].some((other) => other.length !== id.length)
		)
			throw new Error(`Unexpected remote tag response: ${wanted.get(ref) ?? 'unrequested ref'}`);
		found.set(ref, id);
	}
	return new Map(
		tags.map((tag) => {
			const direct = found.get(`refs/tags/${tag}`);
			const peeled = found.get(`refs/tags/${tag}^{}`);
			if (peeled && !direct) throw new Error(`Unexpected remote tag response: ${tag}`);
			return [tag, peeled ?? direct ?? null];
		})
	);
}
function readRemoteTags(command, root, tags, read) {
	const { attempts, timeoutMs, delayMs, sleep = pause } = { ...TAG_READ, ...read };
	const args = [
		'ls-remote',
		'--tags',
		'origin',
		...tags.flatMap((tag) => [`refs/tags/${tag}`, `refs/tags/${tag}^{}`]),
	];
	for (let attempt = 1; ; attempt++) {
		let output;
		try {
			output = command('git', args, root, { timeout: timeoutMs });
		} catch (error) {
			if (!tagReadTimedOut(error)) throw error;
			if (attempt >= attempts)
				throw new Error(
					`Remote tag read timed out ${attempt} times within its budget: ${error.message}`
				);
			sleep(delayMs);
			continue;
		}
		return remoteTargets(output, tags);
	}
}
function releaseFor(command, root, tag) {
	try {
		return JSON.parse(
			command('gh', ['api', `repos/{owner}/{repo}/releases/tags/${encodeURIComponent(tag)}`], root)
		);
	} catch (error) {
		if (/HTTP 404/.test(error.stderr?.toString() ?? '')) return null;
		throw error;
	}
}
function verifyRelease(release, entry) {
	if (
		release &&
		(release.tag_name !== entry.tag ||
			release.body !== entry.notes ||
			release.draft ||
			release.prerelease !== Boolean(semver.prerelease(entry.version)))
	)
		throw new Error(`Existing GitHub release differs; reconcile ${entry.tag}`);
}
export function finalizeRelease({
	root,
	receipt,
	plan,
	receiptFile,
	command = run,
	readback = readPublished,
	pushRoot = root,
	tagRead = {},
}) {
	if (!receiptFile) throw new Error('Finalization requires a durable receipt path');
	if (
		receipt.state !== 'complete' ||
		receipt.binding !== plan.binding ||
		receipt.sourceRevision !== plan.sourceRevision ||
		receipt.intentDigest !== plan.intentDigest ||
		!Array.isArray(receipt.publishedPackages) ||
		receipt.publishedPackages.length !== plan.artifacts.length ||
		receipt.finalization?.state === 'held' ||
		receipt.finalization?.state === 'running'
	)
		throw new Error('Invalid or unresolved publication receipt; reconcile before finalization');
	validatePlan(root, plan, plan.core.registryEvidence);
	verifyRepository(command, root, plan.core.selectedUnits);
	if (pushRoot !== root) {
		verifyRepository(command, pushRoot, plan.core.selectedUnits);
		const common = (directory) =>
			realpathSync(
				command(
					'git',
					['rev-parse', '--path-format=absolute', '--git-common-dir'],
					directory
				).trim()
			);
		if (common(root) !== common(pushRoot))
			throw new Error('Tag push checkout uses a different Git common directory');
	}
	const hookHead = command('git', ['rev-parse', 'HEAD'], pushRoot).trim();
	const head = command('git', ['rev-parse', 'HEAD'], root).trim();
	if (head !== plan.sourceRevision) throw new Error('Finalization candidate revision changed');
	const seen = new Set();
	const verified = receipt.publishedPackages.map((entry) => {
		const artifact = plan.artifacts.find(
			(artifact) => artifact.name === entry.name && artifact.version === entry.version
		);
		if (
			!artifact ||
			seen.has(entry.name) ||
			entry.tag !== `${entry.name}@${entry.version}` ||
			entry.notes !== notes(root, artifact)
		)
			throw new Error('Publication receipt is outside the approved plan');
		seen.add(entry.name);
		const target = command(
			'git',
			['rev-parse', '--verify', `refs/tags/${entry.tag}^{commit}`],
			root
		).trim();
		if (target !== head)
			throw new Error(`Local tag does not resolve to approved candidate: ${entry.tag}`);
		verifyPublished(artifact, readback);
		return entry;
	});
	const remotes = readRemoteTags(
		command,
		root,
		verified.map((entry) => entry.tag),
		tagRead
	);
	const expected = verified.map((entry) => {
		const remote = remotes.get(entry.tag);
		if (remote && remote !== head) throw new Error(`Remote tag differs; reconcile ${entry.tag}`);
		const release = releaseFor(command, root, entry.tag);
		verifyRelease(release, entry);
		if (release && !remote)
			throw new Error(`GitHub release has no verified remote tag: ${entry.tag}`);
		return { entry, remote, release };
	});
	const temporary = mkdtempSync(join(tmpdir(), 'afd-release-notes-'));
	const save = () => writeFileSync(receiptFile, `${JSON.stringify(receipt, null, '\t')}\n`);
	try {
		const missing = expected.filter((item) => !item.remote);
		if (missing.length) {
			receipt.finalization = {
				state: 'running',
				head,
				hookHead,
				tags: missing.map((item) => item.entry.tag),
			};
			save();
			command(
				'git',
				[
					'push',
					'origin',
					...missing.map((item) => `refs/tags/${item.entry.tag}:refs/tags/${item.entry.tag}`),
				],
				pushRoot
			);
			const pushed = readRemoteTags(
				command,
				root,
				missing.map((item) => item.entry.tag),
				tagRead
			);
			for (const item of missing) {
				const remote = pushed.get(item.entry.tag);
				if (remote !== head) throw new Error(`Remote tag readback failed: ${item.entry.tag}`);
				item.remote = remote;
			}
		}
		for (const [index, item] of expected.entries()) {
			if (item.release) continue;
			receipt.finalization = { state: 'running', head, hookHead, tag: item.entry.tag };
			save();
			if (!item.release) {
				const noteFile = join(temporary, `${index}.md`);
				writeFileSync(noteFile, item.entry.notes);
				command(
					'gh',
					[
						'release',
						'create',
						item.entry.tag,
						'--verify-tag',
						...(semver.prerelease(item.entry.version) ? ['--prerelease'] : []),
						'--title',
						item.entry.tag,
						'--notes-file',
						noteFile,
					],
					root
				);
				const release = releaseFor(command, root, item.entry.tag);
				if (!release) throw new Error(`GitHub release readback missing: ${item.entry.tag}`);
				verifyRelease(release, item.entry);
			}
		}
		receipt.finalization = {
			state: 'complete',
			head,
			hookHead,
			tags: expected.map(({ entry }) => entry.tag),
		};
		save();
		return receipt.finalization;
	} catch (error) {
		receipt.finalization = { state: 'held', head, hookHead, reason: error.message };
		save();
		throw new Error(`Finalization held; reconcile ${receiptFile}: ${error.message}`);
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
}
export function main(args = process.argv.slice(2)) {
	if (args.length !== 2)
		throw new Error('Usage: release-finalize.mjs <publication-receipt.json> <bound-plan.json>');
	const receiptFile = resolve(args[0]);
	const result = finalizeRelease({
		root: process.cwd(),
		receipt: json(receiptFile),
		plan: json(resolve(args[1])),
		receiptFile,
	});
	process.stdout.write(`${JSON.stringify(result, null, '\t')}\n`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main();
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
