/**
 * @fileoverview Making what was chosen in New (documents specification, 7), for the menu, the palette and the Documents
 * page. A chunk of its own, loaded by the first choice.
 */

import type { LoamKernel } from '@lushly-dev/loam-kernel';
import type { CommandResult, DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { NewChoice, NewHost } from './new-menu.js';
import { openToAll, sayWhy } from './shared-project.js';

/**
 * Create what `item` names, as the menu does: a template's document, then opened, focus going to its editor;
 * a creator's command. A failure is a `danger` toast.
 */
export async function makeNew(
	host: NewHost,
	item: NewChoice,
	call: LoamKernel['call']
): Promise<void> {
	const fail = (error?: CommandResult['error']) =>
		sayWhy(call, `${item.title} could not be created`, error);
	if (item.kind === 'creator') {
		const result = await call(item.command, {});
		if (!result.success) fail(result.error);
		return;
	}
	const there = item.into ? await openToAll(call) : undefined;
	if (there && !there.success) return fail(there.error);
	const created = await call<DocumentRecordV1>('document-create', {
		type: item.type,
		template: item.template,
		recent: true,
		// Named, so it is made there wherever the person has gone since. Opening it goes there.
		...(there?.data && { project: there.data.id }),
	});
	if (!created.success || !created.data) return fail(created.error);
	const opened = await call<{ tab: string }>('document-open', {
		document: created.data.id,
		preview: false,
	});
	if (!opened.success || !opened.data) return fail(opened.error);
	await focusEditor(host, opened.data.tab, created.data.id);
}

/** The editor area's controller, as the editor chunk sets it on the shell, read by its shape alone. */
interface AreaLike {
	readonly idle: Promise<void>;
	readonly lifecycle: readonly [
		unknown,
		ReadonlyMap<string, { document: string; editor?: HTMLElement | null }>,
	];
}

/**
 * Focus the new tab's editor once the area renders it, within two seconds (7). By its document too: a tab's id is its
 * person's alone, and somebody else's of that id may be there by then.
 */
async function focusEditor(host: NewHost, tab: string, document: string): Promise<void> {
	const view = host.ownerDocument.defaultView ?? window;
	for (let frame = 0; frame < 120; frame++) {
		const area = (host as unknown as { editor?: AreaLike }).editor;
		if (area) await area.idle;
		const frame = area?.lifecycle[1].get(tab);
		const editor = frame?.document === document ? frame.editor : undefined;
		if (editor?.isConnected) {
			editor.focus();
			return;
		}
		await new Promise((resolve) => view.requestAnimationFrame(resolve));
	}
}
