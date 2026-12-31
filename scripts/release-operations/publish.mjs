import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import semver from 'semver';
import {
	assertAdmission,
	assertChannelVersions,
	discoverDistributions,
	loadInventory,
	planRelease,
	releaseChannel,
} from '../release/control.mjs';
import { tarCommand } from '../release/exec-tool.mjs';
import { assertNoUnwindowedMajor } from '../release/major-windows.mjs';
import { intentFile, readIntent } from './intent.mjs';
import {
	dependencyWaves,
	readPublished,
	readPublishedBatch,
	verifyPublished,
} from './prerequisites.mjs';
import {
	hash,
	isNodeModulesSegment,
	json,
	PNPM_NO_INSTALL_ENV,
	readRegistry,
	registryNames,
	registryUrl,
	run,
	sourceDigest,
	tree,
} from './shared.mjs';
import { inWorktree } from './version.mjs';

const fields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'];
const seal = (record) => ({ ...record, binding: hash(JSON.stringify(record)) });
function verifySeal(plan) {
	const { binding, ...record } = plan;
	if (hash(JSON.stringify(record)) !== binding) throw new Error('Release plan binding changed');
}
export function packedManifest(file) {
	// Windows' bsdtar ends listing lines with CRLF.
	const listing = run(tarCommand(), ['-tzf', file], process.cwd()).trim().split(/\r?\n/);
	if (listing.filter((entry) => entry === 'package/package.json').length !== 1)
		throw new Error('Archive must contain exactly one package manifest');
	return JSON.parse(run(tarCommand(), ['-xOzf', file, 'package/package.json'], process.cwd()));
}
/** The literal paths a manifest promises: its `files` entries and every file it points to. */
function promisedPaths(metadata) {
	const targets = [];
	const collect = (value) => {
		if (typeof value === 'string') targets.push(value);
		else if (value && typeof value === 'object')
			for (const entry of Object.values(value)) collect(entry);
	};
	for (const field of ['main', 'module', 'types', 'typings', 'bin', 'exports'])
		collect(metadata[field]);
	const literal = (path) => !/[*?[\]{}!]/.test(path);
	return {
		files: (metadata.files ?? [])
			.filter(literal)
			.map((path) => path.replace(/^\.\//, '').replace(/\/$/, '')),
		targets: [...new Set(targets.filter(literal).map((path) => path.replace(/^\.\//, '')))],
	};
}
/**
 * A tarball must hold what its manifest promises. Packing copies built output that git ignores,
 * so a release whose build did not run packs a manifest and a README; that is refused here, before
 * the plan exists and before the run claims anything.
 */
export function assertPackedContents(file, metadata) {
	const listing = run(tarCommand(), ['-tzf', file], process.cwd())
		.trim()
		.split(/\r?\n/)
		.map((entry) => entry.replace(/^package\//, ''));
	const { files, targets } = promisedPaths(metadata);
	const missing = [
		...files.filter(
			(path) => !listing.some((entry) => entry === path || entry.startsWith(`${path}/`))
		),
		...targets.filter((path) => !listing.includes(path)),
	];
	if (missing.length)
		throw new Error(
			`Packed ${metadata.name} lacks what its manifest promises: ${[...new Set(missing)].join(', ')}. Build it before planning`
		);
}
function converted(range, name, all) {
	if (!range.startsWith('workspace:')) return range;
	const alias = range.match(/^workspace:((?:@[^/\s]+\/)?[^@\s]+)@(.+)$/);
	if (alias) return `npm:${alias[1]}@${converted(`workspace:${alias[2]}`, alias[1], all)}`;
	const dependency = all.find((entry) => entry.name === name && entry.registry === 'npm');
	if (!dependency) throw new Error(`Unknown workspace dependency: ${name}`);
	const suffix = range.slice(10);
	if (suffix === '*') return dependency.version;
	if (suffix === '^' || suffix === '~') return `${suffix}${dependency.version}`;
	if (semver.validRange(suffix)) return suffix;
	throw new Error(`Unsupported workspace dependency: ${name}@${range}`);
}
export function validatePacked({
	root,
	distribution,
	metadata,
	all = discoverDistributions(root),
}) {
	const manifest = json(join(root, distribution.manifest));
	if (
		metadata.name !== distribution.name ||
		metadata.version !== distribution.version ||
		metadata.private === true
	)
		throw new Error(`Packed identity changed: ${distribution.name}`);
	if (
		metadata.publishConfig?.registry &&
		metadata.publishConfig.registry.replace(/\/$/, '') !== registryUrl
	)
		throw new Error(`Unapproved packed registry: ${distribution.name}`);
	for (const field of fields) {
		const expected = Object.fromEntries(
			Object.entries(manifest[field] ?? {}).map(([name, range]) => [
				name,
				converted(range, name, all),
			])
		);
		const actual = metadata[field] ?? {};
		if (
			JSON.stringify(Object.entries(expected).sort()) !==
			JSON.stringify(Object.entries(actual).sort())
		)
			throw new Error(`Packed ${field} changed: ${distribution.name}`);
		for (const range of Object.values(actual))
			if (/^(workspace:|file:|link:)/.test(range))
				throw new Error(`Nonportable packed dependency: ${range}`);
	}
	return hash(JSON.stringify(fields.map((field) => [field, metadata[field] ?? {}])));
}
/** Exclude `node_modules` inside `source` on POSIX (`/`) and Windows (`\`, case-insensitive) paths. */
export function excludesNodeModules(source, file, platform = process.platform) {
	const base = source.replaceAll('\\', '/').replace(/\/+$/, '');
	const target = file.replaceAll('\\', '/');
	const matchesBase =
		platform === 'win32' ? target.toLowerCase() === base.toLowerCase() : target === base;
	const underBase =
		platform === 'win32'
			? target.toLowerCase().startsWith(`${base.toLowerCase()}/`)
			: target.startsWith(`${base}/`);
	// Fall back to scanning the full target path if `file` is ever outside `source` (fail-safe).
	const rel = matchesBase ? '' : underBase ? target.slice(base.length + 1) : target;
	return !rel.split('/').some((segment) => isNodeModulesSegment(segment, platform));
}

export function packSelected({
	root,
	plan,
	outputDirectory,
	pack = (directory, destination) =>
		run('pnpm', ['pack', '--pack-destination', destination], directory, {
			env: { ...process.env, ...PNPM_NO_INSTALL_ENV },
		}),
}) {
	mkdirSync(outputDirectory, { recursive: true });
	const all = discoverDistributions(root);
	return inWorktree(root, (candidate) =>
		plan.distributions.map((distribution, index) => {
			const source = join(root, dirname(distribution.manifest));
			const directory = join(candidate, dirname(distribution.manifest));
			tree(source); // Reject symlinked artifact inputs before copying ignored build output.
			// Built output is commonly ignored by git; retain it in the disposable pack candidate.
			cpSync(source, directory, {
				recursive: true,
				filter: (file) => excludesNodeModules(source, file),
			});
			// pnpm resolves workspace: metadata through installed links when packing.
			for (const dependency of all.filter((entry) => entry.registry === 'npm')) {
				const link = join(directory, 'node_modules', dependency.name);
				mkdirSync(dirname(link), { recursive: true });
				if (!existsSync(link))
					symlinkSync(join(candidate, dirname(dependency.manifest)), link, 'dir');
			}
			const sourceManifest = json(join(root, distribution.manifest));
			for (const field of fields)
				for (const [key, range] of Object.entries(sourceManifest[field] ?? {})) {
					const alias = range.match(/^workspace:((?:@[^/\s]+\/)?[^@\s]+)@(.+)$/);
					const dependency = alias && all.find((entry) => entry.name === alias[1]);
					if (dependency) {
						const link = join(directory, 'node_modules', key);
						mkdirSync(dirname(link), { recursive: true });
						if (!existsSync(link))
							symlinkSync(join(candidate, dirname(dependency.manifest)), link, 'dir');
					}
				}
			const destination = join(outputDirectory, String(index));
			mkdirSync(destination, { recursive: true });
			pack(directory, destination);
			// Regular .tgz files directly in the destination; `find` is a text search on Windows.
			const tarballs = readdirSync(destination)
				.filter((name) => name.endsWith('.tgz'))
				.map((name) => join(destination, name))
				.filter((path) => lstatSync(path).isFile());
			if (tarballs.length !== 1)
				throw new Error(`Expected one packed artifact: ${distribution.name}`);
			const file = resolve(tarballs[0]);
			const metadata = packedManifest(file);
			assertPackedContents(file, metadata);
			return {
				...distribution,
				file,
				filename: basename(file),
				artifactHash: hash(readFileSync(file)),
				dependencyHash: validatePacked({ root, distribution, metadata, all }),
				metadataHash: hash(JSON.stringify(metadata)),
			};
		})
	);
}
export function createPublishPlan({
	root,
	selectedUnits,
	registryEvidence,
	route,
	distTag,
	artifactsDirectory,
	exclude = [],
	pack,
	// What reads the pnpm version: a stranded repack passes one with no credential (#4278).
	environment = process.env,
	command = run,
}) {
	const intent = readIntent(root);
	const sourceRevision = run('git', ['rev-parse', 'HEAD'], root).trim();
	selectedUnits ??= intent.selectedUnits;
	if (
		JSON.stringify([...selectedUnits].sort()) !== JSON.stringify([...intent.selectedUnits].sort())
	)
		throw new Error('Selected units differ from reviewed release intent');
	const inventory = loadInventory(root);
	// No plan of a version past a major no window admits (#5308). A held fragment stops the version
	// step, not an intent already issued.
	assertNoUnwindowedMajor({ root, inventory });
	// The units' own route and tag, unless an operator names them; a prerelease keeps its tag.
	const channel = releaseChannel(inventory, selectedUnits);
	route ??= channel.route;
	distTag ??= channel.distTag;
	if (route === 'npm-prerelease' && distTag !== channel.distTag)
		throw new Error(`This prerelease publishes under the ${channel.distTag} npm tag`);
	if (!['npm-main', 'npm-prerelease', 'npm-manual'].includes(route))
		throw new Error(`Unknown npm route: ${route}`);
	if (!/^[a-zA-Z][a-zA-Z0-9._-]*$/.test(distTag) || semver.validRange(distTag))
		throw new Error('Invalid npm distribution tag');
	if (route === 'npm-prerelease' && distTag === 'latest')
		throw new Error('Prerelease requires an explicit non-latest npm tag');
	for (const unit of selectedUnits) assertAdmission({ root, inventory, unit, route });
	registryNames(root, selectedUnits); // Reject unsupported evidence routes before packing.
	const core = planRelease({
		root,
		inventory,
		selectedUnits,
		registryEvidence: structuredClone(registryEvidence),
	});
	if (core.distributions.some((distribution) => distribution.registry !== 'npm'))
		throw new Error('npm plan contains a non-npm distribution');
	assertChannelVersions(core.distributions, { route, distTag });
	const source = sourceDigest(root, exclude);
	const artifacts = packSelected({ root, plan: core, outputDirectory: artifactsDirectory, pack });
	if (run('git', ['rev-parse', 'HEAD'], root).trim() !== sourceRevision)
		throw new Error('Release source revision changed while packing');
	if (sourceDigest(root, exclude) !== source)
		throw new Error('Release source changed while packing');
	return seal({
		schemaVersion: 1,
		route,
		distTag,
		sourceRevision,
		intentPath: intentFile,
		intentDigest: intent.intentDigest,
		core,
		sourceDigest: source,
		exclude,
		// Packing runs each package's build output through this Node and pnpm; a later repack of the
		// same source (a stranded claim, #4161) must use the same ones to reproduce the bytes.
		toolchain: {
			node: process.version,
			pnpm: command('pnpm', ['--version'], root, {
				env: { ...environment, ...PNPM_NO_INSTALL_ENV },
			}).trim(),
		},
		artifacts,
	});
}
export function validatePlan(root, plan, evidence) {
	verifySeal(plan);
	if (run('git', ['rev-parse', 'HEAD'], root).trim() !== plan.sourceRevision)
		throw new Error('Stale release candidate revision');
	const intent = readIntent(root);
	if (
		plan.intentPath !== intentFile ||
		plan.intentDigest !== intent.intentDigest ||
		JSON.stringify([...plan.core.selectedUnits].sort()) !==
			JSON.stringify([...intent.selectedUnits].sort())
	)
		throw new Error('Release plan differs from reviewed intent');
	const inventory = loadInventory(root);
	// Read again at publication, tagging and recovery, from the tree that publishes.
	assertNoUnwindowedMajor({ root, inventory });
	if (sourceDigest(root, plan.exclude) !== plan.sourceDigest)
		throw new Error('Stale release source plan');
	const current = planRelease({
		root,
		inventory,
		selectedUnits: plan.core.selectedUnits,
		registryEvidence: evidence,
	});
	if (current.candidateDigest !== plan.core.candidateDigest)
		throw new Error('Stale release candidate plan');
	const all = discoverDistributions(root, inventory);
	if (plan.artifacts.length !== current.distributions.length)
		throw new Error('Incomplete release artifacts');
	for (const distribution of current.distributions) {
		assertAdmission({ root, inventory, unit: distribution.unit, route: plan.route });
		const artifact = plan.artifacts.find(
			(entry) => entry.name === distribution.name && entry.manifest === distribution.manifest
		);
		if (
			!artifact ||
			artifact.version !== distribution.version ||
			artifact.registry !== 'npm' ||
			artifact.unit !== distribution.unit ||
			artifact.manifestHash !== distribution.manifestHash ||
			artifact.filename !== basename(artifact.file)
		)
			throw new Error('Artifact is outside selected release');
		if (hash(readFileSync(artifact.file)) !== artifact.artifactHash)
			throw new Error(`Artifact changed: ${artifact.name}`);
		const metadata = packedManifest(artifact.file);
		if (
			hash(JSON.stringify(metadata)) !== artifact.metadataHash ||
			validatePacked({ root, distribution, metadata, all }) !== artifact.dependencyHash
		)
			throw new Error(`Artifact metadata changed: ${artifact.name}`);
	}
	return current;
}
export function notes(root, artifact) {
	const file = join(root, dirname(artifact.manifest), 'CHANGELOG.md');
	if (!existsSync(file)) return `${artifact.name} ${artifact.version}`;
	const body = readFileSync(file, 'utf8');
	return (
		body
			.split(/^## /m)
			.find(
				(section) =>
					section.startsWith(`${artifact.version}\n`) || section.startsWith(`[${artifact.version}]`)
			)
			?.trim() ?? `${artifact.name} ${artifact.version}`
	);
}
export function publishPlan({
	root,
	plan,
	receiptFile,
	registry = readRegistry,
	readback = readPublished,
	readbackBatch = readback === readPublished ? readPublishedBatch : null,
	publisher = (artifact) =>
		run(
			'npm',
			[
				'publish',
				artifact.file,
				...(artifact.name.startsWith('@')
					? [`--${artifact.name.split('/')[0]}:registry=${registryUrl}`]
					: []),
				'--registry',
				registryUrl,
				'--access',
				'public',
				'--tag',
				plan.distTag,
				'--ignore-scripts',
			],
			root
		),
	tagger = (tag) => run('git', ['tag', '-a', tag, '-m', tag], root),
	previouslyPublished = [],
}) {
	if (!receiptFile) throw new Error('Publication requires a durable receipt path');
	if (existsSync(receiptFile))
		throw new Error('Existing publication receipt requires explicit reconciliation');
	validatePlan(root, plan, plan.core.registryEvidence);
	const knownPublished = new Set();
	for (const entry of previouslyPublished) {
		const artifact = plan.artifacts.find(
			(a) => a.name === entry.name && a.version === entry.version
		);
		if (!artifact || knownPublished.has(entry.name))
			throw new Error('Invalid previously verified publication set');
		verifyPublished(artifact, () =>
			entry.method === 'registry-tarball'
				? entry
				: { name: entry.name, version: entry.version, dist: { integrity: entry.integrity } }
		);
		knownPublished.add(entry.name);
	}
	const readEvidence = () =>
		registryNames(root, plan.core.selectedUnits).map((name) => {
			const result = registry(name);
			if (
				result?.registry !== 'npm' ||
				result.name !== name ||
				!Array.isArray(result.versions) ||
				result.versions.some((version) => !semver.valid(version))
			)
				throw new Error(`Unknown registry outcome: ${name}`);
			return result;
		});
	let evidence = readEvidence();
	validatePlan(root, plan, evidence);
	const waves = dependencyWaves(root, plan.artifacts, packedManifest);
	const ordered = waves.flat();
	for (const artifact of ordered) {
		if (
			knownPublished.has(artifact.name) ||
			evidence.find((entry) => entry.name === artifact.name)?.versions.includes(artifact.version)
		)
			continue;
		const tag = `${artifact.name}@${artifact.version}`;
		try {
			run('git', ['rev-parse', '--verify', `refs/tags/${tag}`], root);
			throw new Error(`Release tag already exists: ${tag}`);
		} catch (error) {
			if (error.message.startsWith('Release tag already exists')) throw error;
		}
	}
	const receipt = {
		binding: plan.binding,
		intentDigest: plan.intentDigest,
		sourceRevision: plan.sourceRevision,
		state: 'ready',
		publishedPackages: [],
	};
	const save = () => writeFileSync(receiptFile, `${JSON.stringify(receipt, null, '\t')}\n`);
	const recordPending = (artifact) => {
		receipt.pendingVerification ??= [];
		if (!receipt.pendingVerification.some((entry) => entry.name === artifact.name))
			receipt.pendingVerification.push({ name: artifact.name, version: artifact.version });
	};
	const clearPending = (name) => {
		if (!receipt.pendingVerification) return;
		receipt.pendingVerification = receipt.pendingVerification.filter(
			(entry) => entry.name !== name
		);
		if (receipt.pendingVerification.length === 0) delete receipt.pendingVerification;
	};
	// Carry previously verified artifacts in the receipt until their tags are finalized, so a second
	// interruption under a lagging npm version listing never loses them and re-uploads (#952).
	for (const entry of previouslyPublished) recordPending(entry);
	for (const wave of waves) {
		// Upload independent packages in the wave before polling readback so propagation waits overlap (#952).
		const waveEntries = [];
		for (const artifact of wave) {
			try {
				evidence = readEvidence();
				validatePlan(root, plan, evidence);
				const alreadyPublished =
					knownPublished.has(artifact.name) ||
					evidence
						.find((entry) => entry.name === artifact.name)
						?.versions.includes(artifact.version);
				if (alreadyPublished) {
					recordPending(artifact);
					waveEntries.push({ artifact, alreadyPublished: true });
					continue;
				}
				receipt.state = 'publishing';
				receipt.current = artifact.name;
				recordPending(artifact);
				save();
				publisher(artifact);
				waveEntries.push({ artifact, alreadyPublished: false });
			} catch (error) {
				if (!existsSync(receiptFile)) throw error;
				receipt.state = 'held';
				receipt.reason = error.message;
				save();
				throw new Error(`Publication held; reconcile receipt ${receiptFile}: ${error.message}`);
			}
		}

		// Read back every artifact in the wave together, then verify and tag each before the next wave starts.
		let batchMetadata = null;
		if (readbackBatch && waveEntries.length > 1) {
			receipt.state = 'checking';
			receipt.current = waveEntries[0].artifact.name;
			save();
			try {
				const observed = readbackBatch(waveEntries.map((entry) => entry.artifact));
				batchMetadata = new Map(
					waveEntries.map((entry, index) => [entry.artifact.name, observed[index]])
				);
			} catch (error) {
				if (error?.artifact) receipt.current = error.artifact;
				else if (error?.pending?.[0]?.name) receipt.current = error.pending[0].name;
				receipt.state = 'held';
				receipt.reason = error.message;
				save();
				throw new Error(`Publication held; reconcile receipt ${receiptFile}: ${error.message}`);
			}
		}

		for (const { artifact, alreadyPublished } of waveEntries) {
			const tag = `${artifact.name}@${artifact.version}`;
			try {
				receipt.current = artifact.name;
				if (alreadyPublished) {
					receipt.state = 'checking';
					save();
				}
				const observed = verifyPublished(
					artifact,
					batchMetadata ? () => batchMetadata.get(artifact.name) : readback
				);
				receipt.verifiedArtifacts ??= [];
				receipt.verifiedArtifacts.push(observed);
				clearPending(artifact.name);
				receipt.publishedPackages.push({
					name: artifact.name,
					version: artifact.version,
					tag,
					...(alreadyPublished ? { publication: 'previously-published' } : {}),
					notes: notes(root, artifact),
				});
				if (alreadyPublished) {
					let target;
					try {
						target = run(
							'git',
							['rev-parse', '--verify', `refs/tags/${tag}^{commit}`],
							root
						).trim();
					} catch {
						tagger(tag);
					}
					if (target && target !== plan.sourceRevision)
						throw new Error(`Existing release tag differs: ${tag}`);
					save();
				} else {
					receipt.state = 'published';
					save();
					tagger(tag);
				}
			} catch (error) {
				if (!existsSync(receiptFile)) throw error;
				receipt.state = 'held';
				receipt.reason = error.message;
				save();
				throw new Error(`Publication held; reconcile receipt ${receiptFile}: ${error.message}`);
			}
		}
	}
	receipt.state = 'complete';
	delete receipt.current;
	save();
	return receipt;
}
