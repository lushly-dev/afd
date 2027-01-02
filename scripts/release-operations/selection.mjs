import semver from 'semver';
import { AUTOMATIC_ROUTES, discoverDistributions, planRelease } from '../release/control.mjs';
import { registryName } from '../release/manifest-requirements.mjs';

/** Admitted units with release intent; with no route, those on every automatic route. */
export function pendingUnits(inventory, fragments, route) {
	const routes = route ? [route] : AUTOMATIC_ROUTES;
	return inventory.units
		.filter(
			(unit) =>
				unit.state === 'admitted' &&
				unit.protocol === 'npm-changesets' &&
				unit.routes.some((entry) => routes.includes(entry)) &&
				fragments.some((fragment) => fragment.units.includes(unit.id))
		)
		.map((unit) => unit.id);
}

/** Default selection preserves unrelated eligible components when another batch is held. */
export function selectDefault({ root, inventory, fragments, registryEvidence, route }) {
	const pending = pendingUnits(inventory, fragments, route);
	const all = discoverDistributions(root, inventory);
	const graph = new Map(inventory.units.map((unit) => [unit.id, new Set()]));
	const edge = (a, b) => {
		graph.get(a)?.add(b);
		graph.get(b)?.add(a);
	};
	for (const fragment of fragments)
		for (const a of fragment.units) for (const b of fragment.units) edge(a, b);
	const unitsById = new Map(inventory.units.map((unit) => [unit.id, unit]));
	for (const distribution of all.filter((entry) => pending.includes(entry.unit))) {
		const requirements = [
			...distribution.dependencyRequirements,
			...(unitsById.get(distribution.unit)?.prerequisites ?? []),
		];
		for (const requirement of requirements) {
			const canonicalName = registryName(requirement.registry, requirement.name);
			const dependency = all.find(
				(entry) =>
					entry.registry === requirement.registry &&
					registryName(entry.registry, entry.name) === canonicalName
			);
			if (!dependency) continue;
			if (typeof requirement.range !== 'string') {
				edge(distribution.unit, dependency.unit);
				continue;
			}
			let range = requirement.range.replace(/^workspace:/, '');
			if (requirement.range.startsWith('workspace:') && ['*', '^', '~'].includes(range))
				range = range === '*' ? dependency.version : `${range}${dependency.version}`;
			const published = registryEvidence.find(
				(entry) =>
					entry.registry === requirement.registry &&
					registryName(entry.registry, entry.name) === canonicalName
			);
			if (
				!semver.validRange(range) ||
				!published?.versions.some(
					(version) => semver.valid(version) && semver.satisfies(version, range)
				)
			)
				edge(distribution.unit, dependency.unit);
		}
	}
	const visited = new Set(),
		selectedUnits = [],
		blocked = [];
	for (const id of pending) {
		if (visited.has(id)) continue;
		const component = [],
			queue = [id];
		while (queue.length) {
			const unit = queue.pop();
			if (visited.has(unit)) continue;
			visited.add(unit);
			component.push(unit);
			queue.push(...(graph.get(unit) ?? []));
		}
		try {
			if (component.some((unit) => !pending.includes(unit)))
				throw new Error(
					'Coordinated prerequisite or release intent requires an approved pending unit'
				);
			planRelease({ root, inventory, selectedUnits: component, registryEvidence, fragments });
			selectedUnits.push(...component);
		} catch (error) {
			blocked.push({ selectedUnits: component.sort(), reason: error.message });
		}
	}
	return { selectedUnits: selectedUnits.sort(), blocked };
}
