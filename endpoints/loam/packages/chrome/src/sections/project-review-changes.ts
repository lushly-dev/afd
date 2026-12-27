/**
 * @fileoverview What `loam-project-review` shows at once after a change of its own (phase 2 specification, 7.7): the review it
 * read, as the change's answer left it, so the page need not wait for the next read. Pure.
 */

import type { ProjectLatestV1, ProjectPartV1, ProjectReviewV1 } from '@lushly-dev/loam-kernel';

type Work = ProjectReviewV1['documents'][number];

/** `review` with its parts as a change left the project's folders. A document of one its page leaves out is in none. */
export function withParts(
	review: ProjectReviewV1,
	folders: readonly ProjectPartV1[]
): ProjectReviewV1 {
	const parts = folders.filter(({ onPage }) => onPage !== false);
	const had = new Map(review.parts.map((part) => [part.id, part]));
	const has = new Set<string | null>(parts.map(({ id }) => id));
	const none = { latest: null, people: [], documents: 0 };
	return {
		...review,
		parts: parts.map((part) => ({ ...(had.get(part.id) ?? none), ...part })),
		documents: review.documents.map((each) =>
			has.has(each.part)
				? each
				: {
						...each,
						part: null,
						...(each.part && { folder: folders.find(({ id }) => id === each.part)?.title }),
					}
		),
	};
}

/** A document as the latest work of the part it is in. */
const latestOf = ({ part: _part, folder: _folder, ...latest }: Work): ProjectLatestV1 => latest;

/** `review` with `moved` in `part`, or in none. One that does not list it was read since, and counts it where it is. */
export function withPlace(
	review: ProjectReviewV1,
	moved: string,
	part: string | null
): ProjectReviewV1 {
	const held = review.documents.find(({ document }) => document === moved);
	if (!held) return review;
	const from = held.part;
	const documents = review.documents.map((each) =>
		each.document === moved ? { ...latestOf(each), part } : each
	);
	const parts = review.parts.map((each) => {
		const more = Number(each.id === part) - Number(each.id === from);
		if (more === 0) return each;
		const last = documents.find((work) => work.part === each.id);
		return { ...each, latest: last ? latestOf(last) : null, documents: each.documents + more };
	});
	return { ...review, parts, documents };
}
