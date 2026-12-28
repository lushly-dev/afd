/**
 * @fileoverview What the documents section and the project's panel share, and no other section loads: `connected.ts`,
 * once a list has a document that a connected app keeps (D263), `panel-actions.ts`, and how a row opens its document.
 */

import type { LoamKernel } from '@lushly-dev/loam-kernel';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { Keepers } from './connected.js';

/**
 * Whether connected apps keep any of `lists`. Told by the records, not the types: an app that is off or removed has no
 * type, and its documents stay. A list notes it before it asks how the apps stand (`keepersOf`), so one that connects or
 * drops while that is answered has it read again.
 */
export const keptIn = (
	lists: ReadonlyArray<{ documents: ReadonlyArray<Pick<DocumentRecordV1, 'source'>> } | undefined>
): boolean => lists.some((list) => list?.documents.some(({ source }) => source));

/** How a list shows what connected apps keep, or undefined, with nothing loaded, where none is `kept`. */
export const keepersOf = async (kernel: LoamKernel, kept: boolean): Promise<Keepers | undefined> =>
	kept ? import('./connected.js').then((late) => late.keepers(kernel)) : undefined;

/**
 * What the panel's rows and menus do, on its first use. Asked for here alone, and read off the module: each place that
 * imports it, and each name taken out of it there, adds the whole of Vite's preload to the `documents` chunk.
 */
export const actions = () => import('./panel-actions.js');

/**
 * Open the document of a row, for the person here now. If that is refused, a toast says why, to them alone: nobody who
 * signs in meanwhile reads its title.
 */
export async function openRow(
	kernel: LoamKernel | null,
	{ id: document, title }: Pick<DocumentRecordV1, 'id' | 'title'>,
	preview: boolean
): Promise<void> {
	const call = kernel?.personCall();
	const opened = await call?.('document-open', { document, preview });
	if (call && opened && !opened.success) (await actions()).refused({ call }, title, opened);
}
