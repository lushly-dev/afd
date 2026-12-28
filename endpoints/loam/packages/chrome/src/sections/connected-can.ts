/** @fileoverview What a menu offers for a document that a connected app keeps (D271), by what its app does with one now. */

import type { AppSummary, LoamKernel } from '@lushly-dev/loam-kernel';
import type { DocumentRecordV1, DocumentTypeV1 } from '@lushly-dev/loam-sdk';

export type ChangeV1 = 'rename' | 'trash' | 'delete';

/** `Move to trash` where the app can bring it back, and `Delete` where it cannot. */
export const CHANGES: Readonly<Record<ChangeV1, string>> = Object.freeze({
	rename: 'Rename',
	trash: 'Move to trash',
	delete: 'Delete',
});

/** Whether its app has it, and changes it: one that it has no longer is Loam's own to put away. */
export const isKept = ({ source, status }: DocumentRecordV1): boolean =>
	source?.goneAt === null && status !== 'trashed';

/** Whether it comes out of the trash: not once a connected app has deleted it (D271). */
export const comesBack = ({ source }: DocumentRecordV1): boolean => source?.removed !== 'deleted';

/** Whether an app that Loam holds ready did not answer when it was last asked: its rows say that it is not connected. */
export async function isLost(kernel: Pick<LoamKernel, 'call'>, instance: string): Promise<boolean> {
	const { data } = await kernel.call<{ notices?: Array<{ code: string }> }>('app-get', {
		instance,
	});
	return data?.notices?.some(({ code }) => code === 'MOUNT_UNREACHABLE') === true;
}

/** What its app does with it now; nothing while the app is off or not connected. */
export async function changesOf(
	call: LoamKernel['call'],
	record: DocumentRecordV1
): Promise<ChangeV1[]> {
	if (!isKept(record)) return [];
	const [types, apps, lost] = await Promise.all([
		call<{ types: DocumentTypeV1[] }>('document-type-list', { all: true }),
		call<{ apps: Pick<AppSummary, 'instance' | 'state'>[] }>('app-list'),
		isLost({ call }, record.instance),
	]);
	// What it does is known without it, and it does none of it now.
	if (
		lost ||
		apps.data?.apps.find(({ instance }) => instance === record.instance)?.state !== 'ready'
	)
		return [];
	const can = types.data?.types.find(({ id }) => id === record.type)?.can ?? [];
	return can.filter((each): each is ChangeV1 => each in CHANGES);
}
