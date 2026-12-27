/**
 * @fileoverview The types the Documents tree has a branch for (documents specification, 8.1). In a chunk of its own, for
 * the room of the one that shows them.
 */

import type { LoamKernel } from '@lushly-dev/loam-kernel';
import type { CommandResult, DocumentTypeV1 } from '@lushly-dev/loam-sdk';

type Types = CommandResult<{ types: DocumentTypeV1[] }>;

/** Those made here, and any not made here now that still holds a document, as from before #5769, in their one order. */
export async function typesHere(kernel: LoamKernel): Promise<Types> {
	const [here, every] = (await Promise.all([
		kernel.call('document-type-list'),
		kernel.call('document-type-list', { all: true }),
	])) as [Types, Types];
	if (!here.data || !every.data) return here;
	const made = new Set(here.data.types.map(({ id }) => id));
	const shown = await Promise.all(
		every.data.types.map(async ({ id }) => {
			if (made.has(id)) return true;
			const held = await kernel.call<{ total: number }>('document-list', { type: id, limit: 1 });
			// One that cannot be counted keeps its branch.
			return held.data?.total !== 0;
		})
	);
	return { ...here, data: { types: every.data.types.filter((_, index) => shown[index]) } };
}
