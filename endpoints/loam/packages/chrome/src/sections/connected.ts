/**
 * @fileoverview How a document that a connected app keeps is shown (D263): under its app's name, saying when the app no
 * longer has it or is not connected. In a chunk of its own, which `documents-kept.ts` loads with the first.
 */

import type { AppSummary, LoamKernel } from '@lushly-dev/loam-kernel';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';

type Apps = readonly Pick<AppSummary, 'instance' | 'kind' | 'title' | 'state'>[];
type Detail = { notices?: Array<{ code: string }> };

/** What a list shows of the documents their apps keep, as the apps stand now; nothing of any other. */
export interface Keepers {
	/** The app that keeps it, by its title, in place of an owner. */
	owner(record: DocumentRecordV1): string | undefined;
	/** Why it does not open now; undefined for one in the trash, or with nothing against it. */
	note(record: DocumentRecordV1): string | undefined;
}

export async function keepers(kernel: LoamKernel): Promise<Keepers> {
	const apps = (await kernel.call<{ apps: Apps }>('app-list')).data?.apps ?? [];
	// One that Loam holds ready may have dropped since: what it keeps was asked for, and could not be.
	const lost = new Set(
		await Promise.all(
			apps
				.filter(({ kind, state }) => kind === 'mounted' && state === 'ready')
				.map(async ({ instance }) => {
					const { data } = await kernel.call<Detail>('app-get', { instance });
					return data?.notices?.some(({ code }) => code === 'MOUNT_UNREACHABLE') && instance;
				})
		)
	);
	const appOf = ({ instance }: DocumentRecordV1) => apps.find((app) => app.instance === instance);
	const owner = (record: DocumentRecordV1) =>
		record.source && (appOf(record)?.title ?? record.instance);
	return {
		owner,
		note(record) {
			if (!record.source || record.status === 'trashed') return undefined;
			if (record.source.goneAt !== null) return `No longer in ${owner(record)}`;
			const state = appOf(record)?.state;
			return (state === 'ready' || state === 'loading') && !lost.has(record.instance)
				? undefined
				: `${owner(record)} is ${state === 'disabled' ? 'turned off' : 'not connected'}`;
		},
	};
}
