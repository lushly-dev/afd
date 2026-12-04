/** Reconcile a known accepted upload before an explicit held-claim transition. */
import { existsSync, writeFileSync } from 'node:fs';
import semver from 'semver';
import { readPublished, registryNames, verifyPublished } from './prerequisites.mjs';
import { notes, validatePlan } from './publish.mjs';
import { json, readRegistry } from './shared.mjs';

/** The registry's current versions and tags for every name the selected units' plan reads. */
export function readRegistryEvidence(root, selectedUnits, registry = readRegistry) {
	return registryNames(root, selectedUnits).map((name) => {
		const result = registry(name);
		if (
			result?.registry !== 'npm' ||
			result.name !== name ||
			!Array.isArray(result.versions) ||
			result.versions.some((version) => !semver.valid(version))
		)
			throw new Error(`Unknown recovery registry outcome: ${name}`);
		return result;
	});
}
/**
 * The registry as the stranded run planned against it, derived from the registry now: each planned
 * name without its planned version and without the publication's own tag, whose earlier target is
 * unknown. Everything else must be what that one publication leaves: the planned version listed
 * once and newest, the publication's tag on it and no other tag (so `latest` did not move unless it
 * is the tag published), and every tag on a listed version.
 */
export function prePublicationEvidence({ distributions, distTag }, current) {
	const refuse = (reason) => {
		throw new Error(`Registry evidence differs from one publication of the plan: ${reason}`);
	};
	if (
		!Array.isArray(current) ||
		new Set(current.map((entry) => entry?.name)).size !== current.length ||
		current.some(
			(entry) =>
				entry?.registry !== 'npm' ||
				typeof entry.name !== 'string' ||
				!Array.isArray(entry.versions) ||
				entry.versions.some((version) => !semver.valid(version)) ||
				(entry.distTags !== undefined &&
					(!entry.distTags || typeof entry.distTags !== 'object' || Array.isArray(entry.distTags)))
		)
	)
		refuse('unknown registry outcome');
	for (const { name } of distributions)
		if (!current.some((entry) => entry.name === name)) refuse(`${name} is missing`);
	return current.map((entry) => {
		const planned = distributions.find((distribution) => distribution.name === entry.name);
		if (!planned) return entry;
		const { version } = planned;
		const tags = entry.distTags ?? {};
		if (entry.versions.filter((listed) => listed === version).length !== 1)
			refuse(`${entry.name}@${version} is not listed once`);
		const later = entry.versions.filter((listed) => semver.gt(listed, version));
		if (later.length) refuse(`${entry.name} lists later versions ${later.join(', ')}`);
		if (tags[distTag] !== version) refuse(`${entry.name}'s ${distTag} tag is not on ${version}`);
		const versions = entry.versions.filter((listed) => listed !== version);
		const distTags = Object.fromEntries(Object.entries(tags).filter(([tag]) => tag !== distTag));
		for (const [tag, target] of Object.entries(distTags))
			if (!versions.includes(target))
				refuse(`${entry.name}'s ${tag} tag is on ${target}, which the publication cannot explain`);
		return { ...entry, versions, distTags };
	});
}
const planShape = (plan) => ({ distributions: plan.artifacts, distTag: plan.distTag });
/**
 * The plan's own names as evidence records them, with versions in semver order and tags by name:
 * third-party names release on their own, and npm lists tags in no fixed order.
 */
const plannedEvidence = (plan, evidence) =>
	plan.artifacts.map(({ name }) => {
		const entry = evidence.find((item) => item.name === name);
		return {
			name,
			versions: [...(entry?.versions ?? [])].sort(semver.compare),
			distTags: Object.entries(entry?.distTags ?? {}).sort(([a], [b]) =>
				a < b ? -1 : a > b ? 1 : 0
			),
		};
	});
export function reconcilePublication({
	root,
	plan,
	receipt,
	repacked = false,
	registry = readRegistry,
	readback = readPublished,
}) {
	// A repacked plan (a stranded run that retained no evidence) has no receipt: it adopts every
	// planned version, each verified against the registry's bytes, with uploads disabled. A receipt
	// whose finalization completed under a failed claim (cancelled before `complete`) has nothing
	// left to push, and finalizes again only to verify.
	const finalizationOnly =
		repacked ||
		(receipt?.state === 'complete' && ['held', 'complete'].includes(receipt.finalization?.state));
	if (repacked) {
		if (receipt !== undefined) throw new Error('A repacked recovery has no retained receipt');
	} else if (
		(!finalizationOnly && receipt?.state !== 'held') ||
		receipt.binding !== plan?.binding ||
		receipt.intentDigest !== plan.intentDigest ||
		receipt.sourceRevision !== plan.sourceRevision ||
		(!finalizationOnly && !plan.artifacts.some((a) => a.name === receipt.current))
	)
		throw new Error('Recovery requires the exact held publication receipt');
	validatePlan(root, plan, plan.core.registryEvidence);
	if (
		!repacked &&
		finalizationOnly &&
		(receipt.finalization.head !== plan.sourceRevision ||
			!Array.isArray(receipt.publishedPackages) ||
			receipt.publishedPackages.length !== plan.artifacts.length ||
			new Set(receipt.publishedPackages.map((entry) => entry.name)).size !==
				plan.artifacts.length ||
			plan.artifacts.some(
				(artifact) =>
					!receipt.publishedPackages.some(
						(entry) =>
							entry.name === artifact.name &&
							entry.version === artifact.version &&
							entry.tag === `${artifact.name}@${artifact.version}` &&
							entry.notes === notes(root, artifact)
					)
			))
	)
		throw new Error('Finalization recovery requires the complete original package and tag set');

	const evidence = readRegistryEvidence(root, plan.core.selectedUnits, registry);
	validatePlan(root, plan, evidence);
	// The plan was made from the registry as one publication of it explains; the registry now must
	// explain it the same way, so nothing moved (`latest` included) while the recovery repacked.
	if (
		repacked &&
		JSON.stringify(plannedEvidence(plan, prePublicationEvidence(planShape(plan), evidence))) !==
			JSON.stringify(plannedEvidence(plan, plan.core.registryEvidence))
	)
		throw new Error('Registry evidence changed after the repacked plan was made');
	const known = new Set(repacked ? [] : [receipt.current]);
	for (const entry of [
		...(receipt?.verifiedArtifacts ?? []),
		...(receipt?.publishedPackages ?? []),
		...(receipt?.pendingVerification ?? []),
	]) {
		if (!plan.artifacts.some((a) => a.name === entry.name && a.version === entry.version))
			throw new Error('Held receipt contains a foreign artifact');
		known.add(entry.name);
	}
	const verified = [];
	for (const artifact of plan.artifacts) {
		if (
			known.has(artifact.name) ||
			evidence.find((e) => e.name === artifact.name)?.versions.includes(artifact.version)
		) {
			verified.push(verifyPublished(artifact, readback));
		}
	}
	if (!finalizationOnly && !verified.some((a) => a.name === receipt.current))
		throw new Error(
			'Uncertain upload is absent; recovery requires further operator reconciliation'
		);
	if (
		finalizationOnly &&
		(verified.length !== plan.artifacts.length ||
			verified.some((entry) => entry.method !== 'registry-tarball'))
	)
		throw new Error('Finalization recovery requires every artifact proof');
	return {
		...(finalizationOnly ? { finalizationOnly: true } : {}),
		...(repacked ? { repacked: true } : {}),
		verified,
		missing: plan.artifacts
			.filter((a) => !verified.some((v) => v.name === a.name))
			.map((a) => a.name),
	};
}
/**
 * A run stopped mid-step (cancelled, or its job timed out) records no outcome in its receipt, and
 * the evidence recovery reads only a held one. Mark the step it stopped in as held; a receipt whose
 * outcome is already recorded, or that does not exist, is left alone.
 */
export function holdReceipt(receiptFile, reason) {
	if (!existsSync(receiptFile)) return null;
	const receipt = json(receiptFile);
	if (['publishing', 'checking', 'published'].includes(receipt.state)) {
		receipt.state = 'held';
		receipt.reason = reason;
	} else if (
		receipt.state === 'complete' &&
		!['complete', 'held'].includes(receipt.finalization?.state)
	)
		receipt.finalization = {
			...receipt.finalization,
			state: 'held',
			head: receipt.sourceRevision,
			reason,
		};
	else return receipt;
	writeFileSync(receiptFile, `${JSON.stringify(receipt, null, '\t')}\n`);
	return receipt;
}
