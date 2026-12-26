/** @fileoverview What moving a document says (documents specification, 8.1; D265), as text, apart from its dialog. */

import type { CommandResult } from '@lushly-dev/loam-sdk';

type Refusal = CommandResult<unknown>['error'];

/** What a refusal is about, by the names the person knows. */
export interface MoveNames {
	title: string;
	/** The project the document is in, when it is in one the person can read. */
	home?: string;
	/** The project it was to go to, or none for the workspace. */
	to?: string;
	/** Which of the two is archived. */
	archived?: 'home' | 'to';
	/** Its app is an experiment the person has not turned on, as they can. */
	experiment?: boolean;
}

export const READ_FAILED =
	'The projects could not be read. Type in the search to try again, or reload the page.';

/** As long as a toast's message may be. */
const TOAST_LENGTH = 200;
const short = (name: string, most: number): string => {
	const letters = [...name];
	return letters.length > most ? `${letters.slice(0, most - 1).join('')}…` : name;
};

/** `words` in a toast's room, by shorter names when whole ones do not fit: never by its end, which says what to do next. */
export function inToast(words: (name: (whole: string) => string) => string): string {
	const said = [TOAST_LENGTH, 50, 30, 20, 10].map((most) => words((whole) => short(whole, most)));
	return said.find(({ length }) => length <= TOAST_LENGTH) ?? (said.at(-1) as string);
}

/** Said before the move, and by what it is refused with. */
export const homeArchivedWords = (title: string, home?: string): string =>
	home
		? `${title} is in ${home}, which is archived, so it cannot be moved. Restore ${home} on the Projects page first.`
		: `${title} is in an archived project, so it cannot be moved. Restore that project on the Projects page first.`;
export const noAppWords = (title: string, experiment = false): string =>
	experiment
		? `${title} cannot be moved, because the app it is made with is an experiment that is off for you. Turn it on in Settings, Experiments first.`
		: `${title} cannot be moved, because the app it is made with is not on here. Ask an owner of the workspace to turn it on.`;

/** What no choice of project changes: the document, where it is, or the app it is made with. */
export const isFinal = (error: Refusal, { archived }: MoveNames): boolean =>
	archived === 'home' ||
	/^(DOCUMENT_|APP_)/.test(error?.code ?? '') ||
	error?.code === 'SESSION_CHANGED';

/**
 * Why a document was not moved, and what to do next, for the person who asked: never in a command's words. `again` is
 * for an undo, which has one project it can go to, so it asks for no other.
 */
export function refusedWords(error: Refusal, names: MoveNames, again = false): string {
	const { title, home, archived } = names;
	const to = names.to ?? 'That project';
	const other = again ? '' : 'Choose another project, or ';
	const act = (words: string) => (again ? `${words[0]?.toUpperCase()}${words.slice(1)}` : words);
	const code = error?.code ?? '';
	if (code === 'PROJECT_ARCHIVED' && archived === 'home') return homeArchivedWords(title, home);
	if (code === 'PROJECT_ARCHIVED' && archived === 'to')
		return `${to} is archived, so nothing can be moved into it. ${other}${act('restore')} ${names.to ?? 'it'} on the Projects page first.`;
	if (code === 'PROJECT_NOT_FOUND')
		return `${to} is no longer open to you. ${other}${act('ask')} somebody on it to add you.`;
	if (code === 'EDITOR_TAB_DIRTY')
		return `${title} has changes that are not saved. Save them where it is open, then move it.`;
	if (code === 'DOCUMENT_TRASHED')
		return `${title} is in the trash. Restore it from Trash on the Documents page, then move it.`;
	if (code === 'DOCUMENT_NOT_FOUND')
		return `${title} was deleted, or is no longer open to you. Look for it on the Documents page.`;
	if (code === 'DOCUMENT_SCOPE_UNSUPPORTED')
		return again
			? `${title} can no longer be kept there. Move it to another project from its menu.`
			: `${title} cannot be kept in a project, so it stays in the workspace.`;
	if (code === 'SCOPE_PROJECT_REQUIRED')
		return `The app this document is made with is not used in ${names.to ?? 'that project'}. ${other}${act('ask')} an owner of the workspace to add it there.`;
	if (code === 'DOCUMENT_TYPE_UNAVAILABLE' || code.startsWith('APP_'))
		return noAppWords(title, names.experiment || code === 'APP_NOT_READY');
	return `${title} could not be moved${code ? ` (${code})` : ''}. Try again, or reload the page first.`;
}

/** Where `title` is now, by the move's own result. */
export const movedWords = (title: string, project?: string): string =>
	inToast((name) =>
		project ? `${name(title)} moved to ${name(project)}` : `${name(title)} was moved`
	);

/** The move changed nothing: somebody else had already made it. */
export const thereWords = (title: string, project = 'that project'): string =>
	inToast((name) => `${name(title)} was already in ${name(project)}`);

/** Once an undo has put it back in `project`, or in the workspace with null. */
export const backWords = (title: string, project?: string | null): string =>
	inToast((name) =>
		project === undefined
			? `${name(title)} was moved back`
			: `${name(title)} is back in ${project === null ? 'the workspace' : name(project)}`
	);

/** Why an undo put nothing back, and what to do next. */
export const notBackWords = (error: Refusal, { title, home, to, ...about }: MoveNames): string =>
	inToast(
		(name) =>
			`${name(title)} was not moved back. ${refusedWords(
				error,
				{ ...about, title: 'It', home: home && name(home), to: to && name(to) },
				true
			)}`
	);

/** It has been moved again since, so its undo would undo somebody else's move. */
export const movedOnWords = (title: string, project?: string | null): string =>
	inToast(
		(name) =>
			`${name(title)} was not moved back, because it has been moved again${
				project === undefined
					? ''
					: ` and is in ${project === null ? 'the workspace' : name(project)}`
			}. To move it, use its menu.`
	);
