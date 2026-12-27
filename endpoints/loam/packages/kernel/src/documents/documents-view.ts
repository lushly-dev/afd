/**
 * @fileoverview How each person keeps the documents panel (documents specification, 8.1; #6078), in the `late` chunk: the
 * order of its list, and which folders are open. One view-state record per person, `loam.documents~<person>`, registered
 * on their first use and read before anything writes it, as the New menu's recents are (`new-list.ts`). `view-state-get`
 * and `view-state-set` name the caller's own as `loam.documents`, and nobody reads another person's.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import type { ViewStateHandler, ViewStateRegistry } from '@lushly-dev/afd-view-state';
import { personOf } from '../scope/access.js';

export const DOCUMENTS_VIEW_ID = 'loam.documents';

/** The orders of the list: `document-list`'s own `sort`. */
export const DOCUMENT_SORTS = ['title', 'recent', 'type'] as const;

export interface DocumentsViewV1 {
	/** One order for every project. */
	sort: (typeof DOCUMENT_SORTS)[number];
	/** The ids of the folders that are open, whichever project each is in, the last opened last. */
	open: string[];
}

/** How many open folders are kept: past it, the one opened first closes. */
const OPEN_MOST = 200;

/** One person's record: the id encoded, so an email's `@` never reads as a project's (scope and projects, 3.4). */
export const documentsViewId = (person: string): string =>
	`${DOCUMENTS_VIEW_ID}~${encodeURIComponent(person)}`;

/** Whether `state` changes the view as it may: a sort there is, and ids of folders. */
export const isDocumentsView = (state: Record<string, unknown>): boolean =>
	Object.entries(state).every(([key, value]) =>
		key === 'sort'
			? (DOCUMENT_SORTS as readonly unknown[]).includes(value)
			: key === 'open' &&
				Array.isArray(value) &&
				value.every((id) => typeof id === 'string' && id.length <= 128)
	);

/** The id of the call's person's own record, registered and read. */
export function documentsViews(
	viewState: ViewStateRegistry
): (context: CommandContext) => Promise<string> {
	const read = new Map<string, Promise<void>>();
	return async (context) => {
		const id = documentsViewId(personOf(context));
		let held = read.get(id);
		if (!held) {
			let view: DocumentsViewV1 = { sort: 'title', open: [] };
			// A stored record of any other shape is left out, and what is held stays.
			const set = (state: Record<string, unknown>) => {
				if (!isDocumentsView(state)) return;
				view = { ...view, ...state };
				view.open = [...new Set(view.open)].slice(-OPEN_MOST);
			};
			viewState.register(id, {
				get: () => ({ ...view }),
				set,
				replace: (state: Record<string, unknown>) => set({ sort: 'title', open: [], ...state }),
			} as unknown as ViewStateHandler);
			held = viewState.hydrateOne(id);
			read.set(id, held);
		}
		await held;
		return id;
	};
}
