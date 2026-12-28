/**
 * @fileoverview How a document that a connected app keeps is shown (D263): under its app's name, saying when the app no
 * longer has it or is not connected. In a chunk of its own, which `documents-kept.ts` loads with the first.
 */

import type { AppSummary, LoamKernel } from '@lushly-dev/loam-kernel';
import type { DocumentRecordV1, DocumentTypeV1 } from '@lushly-dev/loam-sdk';
import { isLost } from './connected-can.js';

type Apps = readonly Pick<AppSummary, 'instance' | 'kind' | 'title' | 'state'>[];

/** What a list shows of the documents their apps keep, as the apps stand now; nothing of any other. */
export interface Keepers {
	/** The app that keeps it, by its title, in place of an owner. */
	owner(record: DocumentRecordV1): string | undefined;
	/** Why it does not open now; undefined for one in the trash, or with nothing against it. */
	note(record: DocumentRecordV1): string | undefined;
	/** The name and icon of its kind, where its app says which and its type still has it (D271). */
	kind(record: DocumentRecordV1): { title: string; icon: string } | undefined;
}

export async function keepers(kernel: LoamKernel): Promise<Keepers> {
	const [listed, types] = await Promise.all([
		kernel.call<{ apps: Apps }>('app-list'),
		kernel.call<{ types: DocumentTypeV1[] }>('document-type-list', { all: true }),
	]);
	const apps = listed.data?.apps ?? [];
	// One that Loam holds ready may have dropped since: what it keeps was asked for, and could not be.
	const lost = new Set(
		await Promise.all(
			apps
				.filter(({ kind, state }) => kind === 'mounted' && state === 'ready')
				.map(async ({ instance }) => (await isLost(kernel, instance)) && instance)
		)
	);
	const appOf = ({ instance }: DocumentRecordV1) => apps.find((app) => app.instance === instance);
	const owner = (record: DocumentRecordV1) =>
		record.source && (appOf(record)?.title ?? record.instance);
	return {
		owner,
		kind({ source, type: of }) {
			const type = types.data?.types.find(({ id }) => id === of);
			const kind = source?.kind && type?.templates.find(({ id }) => id === source.kind);
			if (!kind || !type) return undefined;
			return { title: kind.title, icon: kind.icon ?? type.icon };
		},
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
