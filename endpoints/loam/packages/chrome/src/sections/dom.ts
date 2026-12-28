/**
 * @fileoverview What the `sections` and `documents` chunks share, small enough that neither loads the other's
 * cards for it: elements whose text is always text, dates and numbers as text, and which kernel events change
 * what the documents section shows (phase 2 specification, 7.7 and 13; documents specification, 8).
 */

import type { KernelEvent } from '@lushly-dev/loam-kernel';

/** A date as text, or none: a time `Date` cannot hold makes `format` throw, and no row may fail the read (T1). */
export const dateOf = (at: number): string => {
	try {
		return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(at));
	} catch {
		return '';
	}
};

export const numberOf = (value: number): string => new Intl.NumberFormat().format(value);

/** An ISO date for `<time datetime>`, or none where a `Date` cannot hold the time. */
export const isoOf = (at: number): string => {
	try {
		return new Date(at).toISOString();
	} catch {
		return '';
	}
};

type Child = Node | string;

/**
 * An element whose text is always text: strings are appended as text nodes and attributes are set as
 * values, never parsed as markup (13). The lists are built so, not by `repeat`, whose module first paint's
 * switcher shares with the kit's listbox: importing it here would split that chunk (2.4).
 */
export function el(
	tag: string,
	attributes: Record<string, string>,
	...children: Child[]
): HTMLElement {
	const element = document.createElement(tag);
	for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
	element.append(...children);
	return element;
}

/** A local sign-in or sign-out can change project access without setting actorChanged. */
export const resetsProjectAccess = (event: KernelEvent): boolean =>
	event.actorChanged === true ||
	event.personChanged === true ||
	event.personaChanged === true ||
	(event.success && (event.command === 'auth-sign-in' || event.command === 'auth-sign-out'));

/**
 * Whether `event` changes what the documents section shows (documents specification, 8): a document's
 * record, an instance command's save, which stamps `updatedAt`, a project's name, folders or archive,
 * an app enabled or disabled, or the actor. A query's event changes nothing, and opening a tab neither. Asking the
 * connected apps what they hold names a document only when one changed (D263). With `kept`, for a list that shows some of
 * theirs, an app connecting or dropping changes its rows too, and so does an ask that names one though it failed.
 */
export const changesDocuments = (event: KernelEvent, kept = false): boolean =>
	(kept &&
		(event.command === 'app-instance-refresh' ||
			(event.command === 'document-sync' && event.document !== undefined))) ||
	(event.success &&
		event.mutation &&
		(event.document !== undefined ||
			event.actorChanged === true ||
			/^(document-(?!(open|sync)$)|project-(update|archive|restore)$|workspace-app-set$|auth-)/.test(
				event.command
			)));
