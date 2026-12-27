/**
 * @fileoverview What `project-work-list` loads on its first call (#5769): each project the caller may open with its
 * latest document and the people on it, read from the documents' own records, so nothing more is written as people work.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import { success } from '@lushly-dev/afd-server/define';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { jsonBytes } from '../limits.js';
import { type ClosedProjectsV1, closedTo } from './project-closed.js';
import type { ProjectWorkDeps, ProjectWorkInput } from './project-work.js';
import { byText, folded, type ProjectPersonV1, searchWork } from './project-work-search.js';
import type { ProjectV1 } from './records.js';
import { DOCUMENT_TABLE } from './tables.js';

/** The last document made or changed in a project: which, by whom (a person's id), and when. */
export interface ProjectLatestV1 {
	document: string;
	title: string;
	type: string;
	at: number;
	by: string;
	/** Whether it was made then, and not changed since. */
	made: boolean;
}

/** A project, and the work in it. Who may open it is left to `project-get`: a list of them may be longer than an answer. */
export interface ProjectWorkV1 extends Omit<ProjectV1, 'access'> {
	access: Pick<ProjectV1['access'], 'mode'>;
	/** Null while it holds no document. */
	latest: ProjectLatestV1 | null;
	/** The ids of who made or last changed one of its documents, the latest first, 200 at most. */
	people: string[];
	/** How many documents it holds, without the archived ones and the trash. */
	documents: number;
}

export interface ProjectWorkListV1 {
	projects: ProjectWorkV1[];
	/** How many were found, of which `projects` are those from `offset`. */
	total: number;
	/** Each person on `projects`, by name, and on how many of all those found they are. */
	people: ProjectPersonV1[];
	/** Whether the whole team was read: if not, some names are missing, and a search by one may miss a project. */
	teamRead: boolean;
	/**
	 * The names of the active projects only their own people may open, the caller not one of them, 48 KiB at most; and
	 * how many were found, with all those whose names a hosted page had no room for. By `query` alone, with the first of
	 * `projects`: a name is all that is told of one (D260).
	 */
	closed: ClosedProjectsV1;
}

/** The most members a read of the team gives, projects one call answers, and people it names on a project. */
const PAGE = 200;
/** The most of a person's name an answer gives, in characters. */
const NAME = 200;
/** The most an answer weighs: under the least an owner can have the journal keep of an entry, 256 KiB (section 11). */
const ANSWER_BYTES = 192 * 1024;
/** Of which the names of what is closed to the caller take this much at most. */
const CLOSED_BYTES = 48 * 1024;

/**
 * Who wrote the titles given, set on the call's context from the very records they came from, as `KIT_GIVEN_BY` in
 * `documents/kit-content.ts`: neither a later write nor a document's id in a project's own words changes how a copilot's
 * read of them is marked (`copilot/taint.ts`).
 */
const GIVEN_BY = Symbol.for('loam.kit-given-by');

/** The members' names by id, and whether the whole team was read: a name is worth less than the list. */
async function namesOf(
	deps: ProjectWorkDeps,
	context: CommandContext
): Promise<{ names: Map<string, string>; whole: boolean }> {
	const names = new Map<string, string>();
	let total: number | undefined;
	for (let offset = 0; ; offset += PAGE) {
		const read = await deps.run<{ people: Array<{ id: string; name: string }>; total: number }>(
			context.interface === 'agent' ? 'agent' : 'palette',
			'member-list',
			{ limit: PAGE, offset },
			{},
			{
				parent: context.traceId ?? '',
				scope: { workspace: deps.scope.workspace.id },
				...(context.actor ? { actor: context.actor } : {}),
			}
		);
		if (!read.success || !read.data) return { names, whole: false };
		// As a provider has it, at any length: the rest of a very long one is worth less than the room it takes.
		// A character of two halves is not cut in two.
		for (const { id, name } of read.data.people)
			names.set(id, name.slice(0, NAME).replace(/[\ud800-\udbff]$/, ''));
		// Somebody left or joined between two pages, so one who is still there may have been on neither.
		if (total !== undefined && total !== read.data.total) return { names, whole: false };
		total = read.data.total;
		if (offset + PAGE >= total) return { names, whole: true };
	}
}

/** Who made or last changed the documents, by when each last did. */
function peopleOn(documents: readonly DocumentRecordV1[]): string[] {
	const last = new Map<string, number>();
	for (const { createdBy, createdAt, updatedBy, updatedAt } of documents)
		for (const [id, at] of [
			[createdBy, createdAt],
			[updatedBy, updatedAt],
		] as const)
			last.set(id, Math.max(at, last.get(id) ?? 0));
	return [...last].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([id]) => id);
}

/** What is closed to the caller, who could open it but for its own list of people, and matches what was asked. */
function closedFound(
	{ scope }: ProjectWorkDeps,
	{ query = '', customer, person, status, offset }: ProjectWorkInput,
	{ actor }: CommandContext
): ClosedProjectsV1 {
	// Whose one is, who is on it and that it was archived are its own people's to know.
	if (customer !== undefined || person !== undefined || status === 'archived' || offset)
		return { names: [], total: 0 };
	const words = folded(query).split(' ');
	const { names: all, total } = closedTo(scope, actor);
	const names = all
		.filter((name) => words.every((word) => folded(name).includes(word)))
		.sort(byText);
	return { names, total: total - all.length + names.length };
}

export async function workList(
	deps: ProjectWorkDeps,
	input: ProjectWorkInput,
	context: CommandContext
): Promise<CommandResult<ProjectWorkListV1>> {
	const { scope, store } = deps;
	const workspace = scope.workspace.id;
	const status = input.status ?? 'active';
	// First, since the team may take its time: each record is read, and holds its place in the journal, only after.
	const { names, whole } = await namesOf(deps, context);
	deps.recordOrder?.(context.traceId, 'record:document')?.read();
	const documents = (
		await store.list<DocumentRecordV1>(DOCUMENT_TABLE, { workspace, status: 'active' })
	).data
		.filter((record) => record.workspace === workspace && record.status === 'active')
		.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
	const held = new Map<string, DocumentRecordV1[]>();
	for (const record of documents) {
		const { project } = record.scope;
		if (project === undefined) continue;
		const rows = held.get(project);
		if (rows) rows.push(record);
		else held.set(project, [record]);
	}
	// After the last wait, so what the caller may open is decided on what is true as the rows are made.
	deps.recordOrder?.(context.traceId, 'record:project')?.read();
	const writers = new Map<string, string | undefined>();
	const all = scope.projects
		.all()
		.filter(
			(project) =>
				(status === 'all' || project.status === status) &&
				scope.allows(context.actor, { workspace, project: project.id })
		)
		.map((project): ProjectWorkV1 => {
			const work = held.get(project.id) ?? [];
			const [last] = work;
			if (last) writers.set(project.id, last.writers?.title);
			return {
				...project,
				access: { mode: project.access.mode },
				latest: last
					? {
							document: last.id,
							title: last.title,
							type: last.type,
							at: last.updatedAt,
							by: last.updatedBy,
							made: last.updatedAt === last.createdAt,
						}
					: null,
				people: peopleOn(work),
				documents: work.length,
			};
		});
	const { names: hidden, total: hiddenIn } = closedFound(deps, input, context);
	const found = searchWork(all, (id) => names.get(id) ?? null, input);
	const offset = input.offset ?? 0;
	const projects: ProjectWorkV1[] = [];
	// Counted on what was found: `searchWork` counts them as if no `person` were asked for, as the hub's menu does.
	const everyone = new Map(found.people.map((each) => [each.id, { ...each, projects: 0 }]));
	for (const row of found.rows)
		for (const id of row.people) (everyone.get(id) as ProjectPersonV1).projects += 1;
	const people = new Set<string>();
	const closed: ClosedProjectsV1 = { names: [], total: hiddenIn };
	const answer = (): ProjectWorkListV1 => ({
		projects,
		total: found.rows.length,
		people: [...everyone.values()].filter(({ id }) => people.has(id)),
		// A copilot hears no warning, so it is said here too.
		teamRead: whole,
		closed,
	});
	// What the names and the commas between them take: theirs before any project's.
	let room = Math.min(jsonBytes(hidden), CLOSED_BYTES) - 1;
	let left = ANSWER_BYTES - room - jsonBytes(answer());
	for (const all of found.rows.slice(offset, offset + (input.limit ?? PAGE))) {
		// Cut only now, so a project is found by anyone who worked on it.
		const cut = (most: number) => {
			const row = { ...all, people: all.people.slice(0, most) };
			const more = row.people.flatMap((id) => (people.has(id) ? [] : (everyone.get(id) ?? [])));
			return { row, more, bytes: jsonBytes([row, more]) };
		};
		let next = cut(PAGE);
		// The first is always given, so that a caller gets on, with as many of its people as there is room for.
		for (let most = PAGE >> 1; projects.length === 0 && next.bytes > left && most > 0; most >>= 1)
			next = cut(most);
		if (projects.length > 0 && next.bytes > left) break;
		left -= next.bytes;
		projects.push(next.row);
		for (const { id } of next.more) people.add(id);
	}
	for (const name of hidden) {
		room -= jsonBytes(name) + 1;
		if (room < 0) break;
		closed.names.push(name);
	}
	(context as unknown as Record<symbol, unknown>)[GIVEN_BY] = projects.map(({ id }) =>
		writers.get(id)
	);
	return success(
		answer(),
		whole
			? {}
			: {
					warnings: [
						{
							code: 'PROJECT_PEOPLE_UNNAMED',
							message: 'The team could not be read, so a person without a name may still be in it',
							severity: 'info',
						},
					],
				}
	);
}
