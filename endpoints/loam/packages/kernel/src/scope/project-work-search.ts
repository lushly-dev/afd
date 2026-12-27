/**
 * @fileoverview Finding projects by the people on them too (#5769). Apart from `project-search.ts`, which the kernel's
 * `late` chunk holds for `project-list`: this is loaded with what `project-work-list` answers, and by the hub.
 */

export { byText, folded, searchProjects } from './project-search.js';

import {
	byText,
	type ProjectCustomerV1,
	type ProjectRow,
	searchProjects,
} from './project-search.js';

/** Somebody on the projects found, by the name the team gives them, and how many of those they are on. */
export interface ProjectPersonV1 {
	id: string;
	/** Null when the team no longer lists them, or when it could not be read whole, which `teamRead` says. */
	name: string | null;
	projects: number;
}

/**
 * As {@link searchProjects}, over each project's people too, and to one person's: what `project-work-list` answers and
 * the hub shows. Each choice counts what the others found, so one can be changed without clearing it first.
 */
export function searchWork<T extends ProjectRow & { people: readonly string[] }>(
	all: readonly T[],
	nameOf: (id: string) => string | null,
	{
		query,
		customer,
		person,
		sort = 'latest',
	}: {
		query?: string;
		customer?: string | null;
		person?: string;
		sort?: 'latest' | 'name' | 'customer';
	}
): { rows: T[]; customers: ProjectCustomerV1[]; people: ProjectPersonV1[] } {
	const words = ({ people }: T) => people.map((id) => nameOf(id) ?? '').join(' ');
	const found = searchProjects(
		person === undefined ? all : all.filter(({ people }) => people.includes(person)),
		{ query, words, sort, customer }
	);
	const people = new Map<string, ProjectPersonV1>();
	for (const row of searchProjects(all, { query, words, customer }).rows)
		for (const id of row.people) {
			const each = people.get(id) ?? { id, name: nameOf(id), projects: 0 };
			each.projects += 1;
			people.set(id, each);
		}
	return {
		...found,
		people: [...people.values()].sort(
			(a, b) =>
				Number(a.name === null) - Number(b.name === null) ||
				byText(a.name ?? '', b.name ?? '') ||
				(a.id < b.id ? -1 : 1)
		),
	};
}
