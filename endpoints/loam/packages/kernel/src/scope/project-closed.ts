/**
 * @fileoverview The projects closed to a person by their own lists of people, by name alone (#5769, D260): what
 * `project-work-list` says of them, and what a hosted server sends each page, which holds no record of one.
 */

import { type AccessActorV1, decideAccess, personKey } from './access.js';
import type { ProjectV1 } from './records.js';
import type { ScopeRuntime } from './runtime.js';

export type ClosedScope = Pick<
	ScopeRuntime,
	'workspace' | 'projects' | 'closed' | 'allows' | 'membershipOf' | 'agentOf'
>;

/** The names told, and how many projects there are: more, where a hosted page had no room for the names. */
export interface ClosedProjectsV1 {
	names: string[];
	total: number;
}

/** Whether `actor` hears of a closed project by name: somebody signed in on the team, no agent kept to some projects. */
function hears(scope: ClosedScope, actor: AccessActorV1): boolean {
	return (
		personKey(actor) !== undefined &&
		// As a project everybody may open and nobody named, which an agent kept to a list never has on it.
		decideAccess({
			actor,
			scope: { workspace: scope.workspace.id, project: '' },
			project: { id: '', access: { mode: 'workspace' } } as ProjectV1,
			membership: scope.membershipOf({ actor }),
			agent: scope.agentOf({ actor }),
		}).allowed
	);
}

/** The active projects that only their own people may open, `actor` not one of them. */
export function closedTo(
	scope: ClosedScope,
	actor: AccessActorV1,
	projects: readonly ProjectV1[] = scope.projects.all()
): ClosedProjectsV1 {
	if (!hears(scope, actor)) return { names: [], total: 0 };
	const names = projects
		.filter(
			(project) =>
				project.status === 'active' &&
				project.access.mode === 'restricted' &&
				!scope.allows(actor, { workspace: scope.workspace.id, project: project.id }, project)
		)
		.map(({ name }) => name);
	const { closed } = scope;
	const told = closed?.person === personKey(actor) ? closed : undefined;
	const seen = new Set(names);
	const extra = (told?.names ?? []).filter((name) => !seen.has(name));
	const dupes = (told?.names.length ?? 0) - extra.length;
	return {
		names: [...names, ...extra],
		total: names.length + Math.max(0, (told?.total ?? 0) - dupes),
	};
}
