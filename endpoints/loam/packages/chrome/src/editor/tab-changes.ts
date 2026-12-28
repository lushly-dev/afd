/**
 * @fileoverview What a tab's menu offers more for a document that a connected app keeps (D271): Rename, and Move to trash or
 * Delete, as its row in the panel does. Loaded as the first tab's menu opens; the items come after the menu's own, which
 * are there at once.
 */

import type { LoamKernel, ProjectV1 } from '@lushly-dev/loam-kernel';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { CHANGES, type ChangeV1, changesOf } from '../sections/connected-can.js';
import { waits } from '../sections/late-answer.js';

/** What each menu was last opened for: an answer about a tab before that is dropped. */
const opened = new WeakMap<HTMLElement, object>();

export interface ChangeAsked {
	document: string;
	change: ChangeV1;
	call: LoamKernel['call'];
	goesOn(): boolean;
}

export async function addChanges(
	menu: HTMLElement,
	document: string,
	call: LoamKernel['call'],
	ask: (asked: ChangeAsked) => void
): Promise<void> {
	const opening = {};
	opened.set(menu, opening);
	const { data: record } = await call<DocumentRecordV1>('document-get', { document });
	if (!record?.source) return;
	const [changes, project] = await Promise.all([
		changesOf(call, record),
		call<ProjectV1>('project-get', { project: record.scope.project }),
	]);
	if (project.data?.status !== 'active') return;
	if (opened.get(menu) !== opening || !menu.matches(':popover-open')) return;
	for (const change of changes) {
		const item = menu.ownerDocument.createElement('button');
		item.type = 'button';
		item.className = 'quiet';
		item.role = 'menuitem';
		item.tabIndex = -1;
		item.dataset.change = change;
		item.textContent = CHANGES[change];
		item.addEventListener('click', () => {
			// The menu closes as its own items close it, and gives focus back first.
			menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
			ask({ document, change, call, goesOn: waits().goesOn });
		});
		menu.append(item);
	}
}
