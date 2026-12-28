/**
 * @fileoverview What `project-work-list` loads on its first call (#5769): each project the caller may open with its
 * latest document and the people on it, read from the documents' own records, so nothing more is written as people work.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import { success } from '@lushly-dev/afd-server/define';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { KernelFieldContext } from '../context-fields.js';
import { jsonBytes } from '../limits.js';
import { noteRead } from '../record-order.js';
import { type ClosedProjectsV1, closedTo } from './project-closed.js';
import type { ProjectWorkDeps, ProjectWorkInput } from './project-work.js';
import { byText, folded, type ProjectPersonV1, searchWork } from './project-work-search.js';
import type { ProjectV1 } from './records.js';
import { scopeKeyOf } from './store-id.js';
import { DOCUMENT_TABLE } from './tables.js';

/** The last document made or changed in a project: which, by whom (a person's id), and when. */
export interface ProjectLatestV1 {
	document: string;
	title: string;
	type: string;
	at: number;
	by: string;
	/** The app that did it, by its title, where a connected app keeps the document (D263): `by` is then no person's. */
	app?: string;
	/** Whether it was made then, and not changed since. */
	made: boolean;
}

/** A project, and the work in it. Who may open it is left to `project-get`: a list of them may be longer than an answer. */
export interface ProjectWorkV1 extends Omit<ProjectV1, 'access' | 'parts'> {
	access: Pick<ProjectV1['access'], 'mode'>;
	/** How many parts it is made of, and how many of them are ready: `project-review-get` tells of each. Absent with none. */
	parts?: { ready: number; total: number };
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
export const ANSWER_BYTES = 192 * 1024;
/** Of which the names of what is closed to the caller take this much at most. */
const CLOSED_BYTES = 48 * 1024;

/**
 * Who wrote the titles given, set on the call's context from the very records they came from, as `KIT_GIVEN_BY` in
 * `documents/kit-content.ts`: neither a later write nor a document's id in a project's own words changes how a copilot's
 * read of them is marked (`copilot/taint.ts`).
 */
const GIVEN_BY = Symbol.for('loam.kit-given-by');

/** Mark `context` with who wrote the titles of `records`, each of which its answer gives. */
export function giveTitlesOf(
	context: CommandContext,
	records: readonly (Pick<DocumentRecordV1, 'writers'> | undefined)[]
): void {
	(context as unknown as Record<symbol, unknown>)[GIVEN_BY] = records.map(
		(record) => record?.writers?.title
	);
}

/** What is said with an answer that names people while the team could not be read whole. */
export const UNNAMED = {
	warnings: [
		{
			code: 'PROJECT_PEOPLE_UNNAMED',
			message: 'The team could not be read, so a person without a name may still be in it',
			severity: 'info' as const,
		},
	],
};

/** Whether a writer is a connected app (D263), as `connected-sync.ts` names one, and no person. */
const isApp = (writer: string): boolean => writer.startsWith('app:');

/** A document as the last work on it is told of; null for none. */
export const latestOf = (
	{ apps }: Pick<ProjectWorkDeps, 'apps'>,
	record: DocumentRecordV1 | undefined
): ProjectLatestV1 | null =>
	record
		? {
				document: record.id,
				title: record.title,
				type: record.type,
				at: record.updatedAt,
				by: record.updatedBy,
				...(isApp(record.updatedBy)
					? {
							app:
								apps()
									.summaries()
									.find((app) => app.instance === record.instance)?.title ?? record.instance,
						}
					: {}),
				made: record.updatedAt === record.createdAt,
			}
		: null;

/** The active documents, of `project` alone where it is given, the latest first: none its app no longer has (D263). */
export async function workIn(
	{ scope, store, recordOrder }: ProjectWorkDeps,
	{ traceId }: CommandContext,
	project?: string
): Promise<DocumentRecordV1[]> {
	const workspace = scope.workspace.id;
	recordOrder?.(traceId, 'record:document')?.read();
	const { data } = await store.list<DocumentRecordV1>(DOCUMENT_TABLE, {
		workspace,
		status: 'active',
		...(project === undefined ? {} : { scopeKey: scopeKeyOf({ workspace, project }) }),
	});
	return data
		.filter(
			(record) =>
				record.workspace === workspace &&
				record.status === 'active' &&
				!record.source?.goneAt &&
				(project === undefined || record.scope.project === project)
		)
		.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
}

/** `documents` by the project each is in. */
function byProject(documents: readonly DocumentRecordV1[]): Map<string, DocumentRecordV1[]> {
	const held = new Map<string, DocumentRecordV1[]>();
	for (const record of documents) {
		const { project } = record.scope;
		if (project === undefined) continue;
		const rows = held.get(project);
		if (rows) rows.push(record);
		else held.set(project, [record]);
	}
	return held;
}

/** The members' names by id, and whether the whole team was read: a name is worth less than the list. */
export async function namesOf(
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
export function peopleOn(documents: readonly DocumentRecordV1[]): string[] {
	const last = new Map<string, number>();
	for (const { createdBy, createdAt, updatedBy, updatedAt } of documents)
		for (const [id, at] of [
			[createdBy, createdAt],
			[updatedBy, updatedAt],
		] as const)
			if (!isApp(id)) last.set(id, Math.max(at, last.get(id) ?? 0));
	return [...last].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([id]) => id);
}

/** What is closed to the caller, who could open it but for its own list of people, and matches what was asked. */
function closedFound(
	{ scope }: ProjectWorkDeps,
	{ query = '', customer, person, status, offset }: ProjectWorkInput,
	{ actor }: CommandContext,
	projects: readonly ProjectV1[]
): ClosedProjectsV1 {
	// Whose one is, who is on it and that it was archived are its own people's to know.
	if (customer !== undefined || person !== undefined || status === 'archived' || offset)
		return { names: [], total: 0 };
	const words = folded(query).split(' ');
	const { names: all, total } = closedTo(scope, actor, projects);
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
	const { scope } = deps;
	const workspace = scope.workspace.id;
	const status = input.status ?? 'active';
	// First, since the team may take its time: each record is read, and holds its place in the journal, only after.
	const { names, whole } = await namesOf(deps, context);
	const held = byProject(await workIn(deps, context));
	// After the last wait, read projects from the shared store inside projectGate so access narrows against
	// what is true now without widening past this window's cache or breaking journal order (#6170).
	const beforeRead = () => noteRead(deps, context, 'project');
	let stored: Map<string, ProjectV1>;
	if (scope.projectGate) {
		stored = await scope.projectGate.list(deps.store, beforeRead);
	} else {
		beforeRead();
		stored = new Map(scope.projects.all().map((p) => [p.id, p]));
	}
	const cached = scope.projects.all();
	const all = cached
		.filter((project) => {
			if (status !== 'all' && project.status !== status) return false;
			const at = { workspace, project: project.id };
			if (!scope.allows(context.actor, at)) return false;
			const ok = scope.allows(context.actor, at, stored.get(project.id) ?? null);
			if (!ok) (context as CommandContext & KernelFieldContext).replay = 'recorded';
			return ok;
		})
		.map((project): ProjectWorkV1 => {
			const work = held.get(project.id) ?? [];
			const { parts: folders, ...said } = project;
			// Those its page shows (`project-parts.ts`'s `onPageOf`).
			const parts = folders?.filter(({ onPage }) => onPage !== false);
			return {
				...said,
				access: { mode: project.access.mode },
				...(parts?.length
					? { parts: { ready: parts.filter(({ ready }) => ready).length, total: parts.length } }
					: {}),
				latest: latestOf(deps, work[0]),
				people: peopleOn(work),
				documents: work.length,
			};
		});
	const closedProjects = cached.map((project) => {
		const fresh = stored.get(project.id);
		const at = { workspace, project: project.id };
		return fresh && scope.allows(context.actor, at) && !scope.allows(context.actor, at, fresh)
			? { ...project, access: fresh.access }
			: project;
	});
	const { names: hidden, total: hiddenIn } = closedFound(deps, input, context, closedProjects);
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
	giveTitlesOf(
		context,
		projects.map(({ id }) => held.get(id)?.[0])
	);
	return success(answer(), whole ? {} : UNNAMED);
}
