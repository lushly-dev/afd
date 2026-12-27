/**
 * @fileoverview A project's parts, what it is made of, and a change to them (phase 2 specification, 4.3; #5769).
 * Pure, and a chunk of its own: `project-update` loads it, and the check an agent's call meets before anyone is asked.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { kernelFailure } from '../errors.js';
import type { ProjectPartV1 } from './records.js';

/** The most parts a project has, and what one call may say of them: every part taken out and as many put in. */
export const PARTS_MOST = 24;
export const PART_CHANGES_MOST = 2 * PARTS_MOST;
export const PART_TITLE_MOST = 80;

/** One part as `project-update` is asked to change it. */
export interface ProjectPartChangeV1 {
	/** A part the project has; without one, a new part. */
	id?: string;
	title?: string;
	ready?: boolean;
	/**
	 * The id of the part it goes after, or null for the first place. Without it, or after one taken out meanwhile, a part it
	 * has stays where it is and a new one is last.
	 */
	after?: string | null;
	/** `true` takes it out; `false`, as an undo says it, puts back under its id one taken out before. */
	remove?: boolean;
}

/** What `project-update` is asked, of which only the parts are read here, and whether it asks anything else. */
export interface ProjectPartsAskedV1 {
	parts: readonly ProjectPartChangeV1[];
	[field: string]: unknown;
}

export interface ProjectPartsChanged {
	parts: ProjectPartV1[];
	/** The change that puts back what this one changed, and only that. */
	undo: ProjectPartChangeV1[];
	/** How many entries were left out, since the part each is about has been taken out meanwhile. */
	gone: number;
	/** How many entries did not go where they were to, since the part to go after is not there. */
	unplaced: number;
}

const invalid = (message: string, suggestion: string): CommandResult<never> =>
	kernelFailure('VALIDATION_ERROR', message, suggestion);

/**
 * `held` as the `parts` of a `project-update` change it, one entry after another. An entry changes only what it says of a
 * part, so two people who change different things both keep theirs. One about a part taken out meanwhile is left out, and
 * refused only when the call has nothing else to do; to take such a part out is done already.
 */
export function changedParts(
	held: readonly ProjectPartV1[],
	{ project: _project, parts: asked, ...others }: ProjectPartsAskedV1,
	newId: () => string
): ProjectPartsChanged | CommandResult<never> {
	const parts = [...held];
	const placeOf = (id: string | null | undefined): number =>
		parts.findIndex((part) => part.id === id);
	const said = new Set<string>();
	/** The parts put in a place here: one that goes after the same part goes after them too. */
	const placed = new Set<string | undefined>();
	/** Those of them that were elsewhere before, which an undo puts back. */
	const moved = new Set<string>();
	let gone = 0;
	let unplaced = 0;
	for (const { id, title, ready, after, remove } of asked) {
		const text = title?.trim().replace(/\s+/g, ' ');
		if (text !== undefined && (text === '' || text.length > PART_TITLE_MOST))
			return invalid(
				`A part's title is 1 to ${PART_TITLE_MOST} characters`,
				'Give the part a shorter, nonempty title'
			);
		if (id !== undefined && said.has(id))
			return invalid('A part is named once in a change', 'Say all of a part in one entry');
		if (id !== undefined) said.add(id);
		const at = id === undefined ? -1 : placeOf(id);
		const was = parts[at];
		if (id !== undefined && !was && remove !== false) {
			if (!remove) gone += 1;
			continue;
		}
		if (was && remove) {
			parts.splice(at, 1);
			continue;
		}
		const named = text ?? was?.title;
		if (named === undefined || remove)
			return invalid('A new part needs a title', 'Give each new part a title');
		const part = { id: id ?? newId(), title: named, ready: ready ?? was?.ready ?? false };
		// The part it goes after, which may have been taken out.
		const above = after ? placeOf(after) : -1;
		if (after && above < 0) unplaced += 1;
		if (was && (after === undefined || after === id || (after !== null && above < 0))) {
			parts[at] = part;
			continue;
		}
		if (was) parts.splice(at, 1);
		let to = after === null ? 0 : placeOf(after) + 1 || parts.length;
		while (placed.has(parts[to]?.id)) to += 1;
		parts.splice(to, 0, part);
		placed.add(part.id);
		if (was && to !== at) moved.add(part.id);
	}
	if (
		gone > 0 &&
		gone === asked.length &&
		Object.values(others).every((each) => each === undefined)
	)
		return kernelFailure(
			'PROJECT_PART_NOT_FOUND',
			'The project has no such part',
			"Call project-get for the project's parts, or leave out the id to add one"
		);
	if (parts.length > PARTS_MOST)
		return invalid(
			`A project has at most ${PARTS_MOST} parts`,
			'Take out parts first, or put two into one'
		);

	const now = new Map(parts.map((part) => [part.id, part]));
	const before = new Set(held.map(({ id }) => id));
	const left = held.filter(({ id }) => now.has(id));
	const reordered = parts
		.filter(({ id }) => before.has(id))
		.some(({ id }, at) => id !== left[at]?.id);
	return {
		parts,
		gone,
		unplaced,
		undo: [
			...parts.flatMap(({ id }) => (before.has(id) ? [] : [{ id, remove: true }])),
			// Each that moved or went goes back after the one it was after, the first of them first.
			...held.flatMap(({ id, title, ready }, at): ProjectPartChangeV1[] => {
				const is = now.get(id);
				const back = {
					...(is?.title === title ? {} : { title }),
					...(is?.ready === ready ? {} : { ready }),
					...(is && !(reordered && moved.has(id)) ? {} : { after: held[at - 1]?.id ?? null }),
					...(is ? {} : { remove: false }),
				};
				return Object.keys(back).length > 0 ? [{ id, ...back }] : [];
			}),
		],
	};
}
