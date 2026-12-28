/**
 * @fileoverview What `project-review-get` loads on its first call (#5769): where a project stands. Each part it is made of
 * with its latest work and who is on it, then every document in it, read from the documents' own records as
 * `project-work-list` does (`project-work-rows.ts`).
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import { success } from '@lushly-dev/afd-server/define';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { KernelFieldContext } from '../context-fields.js';
import { jsonBytes } from '../limits.js';
import { noteRead } from '../record-order.js';
import { projectNotFound } from './middleware.js';
import { onPageOf } from './project-parts.js';
import type { ProjectWorkDeps } from './project-work.js';
import {
	ANSWER_BYTES,
	giveTitlesOf,
	latestOf,
	namesOf,
	type ProjectLatestV1,
	peopleOn,
	UNNAMED,
	workIn,
} from './project-work-rows.js';
import type { ProjectPartV1, ProjectV1 } from './records.js';

/** One part, and the work in it. */
export interface ProjectPartReviewV1 extends ProjectPartV1 {
	/** The last document made or changed in it; null while it holds none. */
	latest: ProjectLatestV1 | null;
	/** The ids of who made or last changed one of its documents, the latest first, 20 at most. */
	people: string[];
	/** How many documents it holds, without the archived ones and the trash. */
	documents: number;
}

export interface ProjectReviewV1 {
	project: Omit<ProjectV1, 'access' | 'parts'> & { access: Pick<ProjectV1['access'], 'mode'> };
	parts: ProjectPartReviewV1[];
	/**
	 * The latest 12 of each part, and of those in none, fewer when they are long, the latest of all first; `part` is null for
	 * one in none of `parts`. So the latest five of all are among them, whichever part they are in.
	 */
	documents: Array<
		ProjectLatestV1 & {
			part: string | null;
			/** The title of the folder it is in, when the page does not show that one. */
			folder?: string;
		}
	>;
	/** How many documents it holds, those left out of `documents` too. */
	total: number;
	/** The name of each person above, or null for one the team no longer has. */
	people: Array<{ id: string; name: string | null }>;
	/** Whether the whole team was read: if not, somebody without a name may still be in it. */
	teamRead: boolean;
}

/** The most documents, and the most people, an answer gives of a part. */
const DOCUMENTS = 12;
const PEOPLE = 20;

export async function projectReview(
	deps: ProjectWorkDeps,
	input: { project: string },
	context: CommandContext
): Promise<CommandResult<ProjectReviewV1>> {
	const { scope } = deps;
	// First, since the team may take its time: each record is read, and holds its place in the journal, only after.
	const { names, whole } = await namesOf(deps, context);
	// Its id never changes, so its documents are those of this project whatever is decided of it below; one made since
	// this looked had none. Narrow against the shared store's project record inside projectGate (#6170).
	const id = scope.project(input.project)?.id;
	const documents = id === undefined ? [] : await workIn(deps, context, id);
	const beforeRead = () => noteRead(deps, context, 'project');
	let stored: ProjectV1 | undefined;
	if (id !== undefined && scope.projectGate) {
		stored = await scope.projectGate.get(deps.store, id, beforeRead);
	} else {
		beforeRead();
		stored = id === undefined ? undefined : scope.project(input.project);
	}
	const found = scope.project(input.project);
	const at = found ? { workspace: scope.workspace.id, project: found.id } : undefined;
	if (!found || !at || !scope.allows(context.actor, at)) return projectNotFound();
	if (!scope.allows(context.actor, at, stored ?? null)) {
		(context as CommandContext & KernelFieldContext).replay = 'recorded';
		return projectNotFound();
	}

	const { access, parts: folders = [], ...project } = found;
	const held = folders.filter(onPageOf);
	const folderOf = (record: DocumentRecordV1, part: string | null) => {
		const folder =
			part === null ? folders.find(({ id: each }) => each === record.part)?.title : undefined;
		return folder === undefined ? {} : { folder };
	};
	/** The documents of each part, and under `null` those in none. */
	const groups = new Map<string | null, DocumentRecordV1[]>([[null, []]]);
	for (const part of held) groups.set(part.id, []);
	/** Each document's part, and how many of the same part are later than it. */
	const placed = documents.map((record) => {
		const part = groups.has(record.part ?? null) ? (record.part ?? null) : null;
		const group = groups.get(part) as DocumentRecordV1[];
		return { record, part, at: group.push(record) - 1 };
	});
	const work = held.map((part) => {
		const mine = groups.get(part.id) as DocumentRecordV1[];
		return {
			part,
			latest: latestOf(deps, mine[0]),
			people: peopleOn(mine),
			documents: mine.length,
		};
	});
	/** The answer with `most` people, and `count` documents, of each part. */
	const answer = (most: number, count: number): ProjectReviewV1 => {
		const parts = work.map(({ part, people, ...rest }) => ({
			...part,
			...rest,
			people: people.slice(0, most),
		}));
		const latest = placed.flatMap(({ record, part, at }) =>
			at < count
				? [{ ...(latestOf(deps, record) as ProjectLatestV1), part, ...folderOf(record, part) }]
				: []
		);
		const named = new Set([
			...parts.flatMap((part) => [...part.people, ...(part.latest ? [part.latest.by] : [])]),
			...latest.map(({ by }) => by),
		]);
		// A connected app is named by its title: it is no person, and nobody who left (D263).
		const apps = new Map(
			[...latest, ...parts.map((part) => part.latest)].flatMap((work) =>
				work?.app === undefined ? [] : [[work.by, work.app] as const]
			)
		);
		return {
			project: { ...project, access: { mode: access.mode } },
			parts,
			documents: latest,
			total: documents.length,
			people: [...named].map((id) => ({ id, name: names.get(id) ?? apps.get(id) ?? null })),
			teamRead: whole,
		};
	};
	const fits = (most: number, count: number) => jsonBytes(answer(most, count)) <= ANSWER_BYTES;
	// Fewer people of a part first, so that every part is told of with its latest document; then as many documents as there
	// is room for.
	let most = PEOPLE;
	while (most > 0 && !fits(most, 1)) most >>= 1;
	let count = DOCUMENTS;
	while (count > 0 && !fits(most, count)) count -= 1;
	giveTitlesOf(context, [
		...placed.flatMap(({ record, at }) => (at < count ? [record] : [])),
		// Each part's latest is told of whether or not it is among them.
		...held.flatMap((part) => groups.get(part.id)?.[0] ?? []),
	]);
	return success(answer(most, count), whole ? {} : UNNAMED);
}
