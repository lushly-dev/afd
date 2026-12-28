/**
 * @fileoverview What New offers in One-offs (#5769), outside a project, in a chunk of its own: as New there has it, or until
 * there is one, so that nothing can be asked about it, from the types as they come, a connected app's too (D271): only what
 * its app is known to make, and may keep there.
 */

import type {
	AppSummary,
	LoamKernel,
	ProjectV1,
	ScopeV1,
	WorkspaceAppV1,
} from '@lushly-dev/loam-kernel';
import type { DocumentTypeV1, NewItemV1 } from '@lushly-dev/loam-sdk';
import { isLost } from '../sections/connected-can.js';
import type { NewChoice } from './new-menu.js';
import { ONE_OFFS } from './one-offs.js';

export async function madeThere(
	kernel: LoamKernel,
	at: ScopeV1,
	types: ReadonlyMap<string, DocumentTypeV1>,
	apps: ReadonlyMap<string, Pick<AppSummary, 'title' | 'state'>>
): Promise<NewChoice[]> {
	const { data: shared } = await kernel.call<ProjectV1>('project-get', { project: ONE_OFFS.slug });
	const there = shared
		? (
				await kernel.call<{ items: NewItemV1[] }>(
					'new-list',
					{},
					{ scope: { ...at, project: shared.id } }
				)
			).data?.items
		: await asTheyCome(kernel, [...types.values()], apps);
	return (there ?? [])
		.filter(
			(item) => item.kind === 'document' && !types.get(item.type)?.scopeLevels.includes('workspace')
		)
		.map((item) => ({ ...item, into: shared?.name ?? ONE_OFFS.name }));
}

async function asTheyCome(
	kernel: LoamKernel,
	types: readonly DocumentTypeV1[],
	apps: ReadonlyMap<string, Pick<AppSummary, 'title' | 'state'>>
): Promise<NewItemV1[]> {
	const { data } = await kernel.call<{ apps: WorkspaceAppV1[] }>('workspace-app-list');
	const rows: NewItemV1[] = [];
	for (const { id: type, icon, templates, can, instance, editorKind } of types) {
		const { state, title: app } = apps.get(instance) ?? {};
		const held = data?.apps.find(({ id }) => id === instance);
		if (held?.projects && !held.projects.includes(ONE_OFFS.slug)) continue;
		const connected = editorKind === 'mounted';
		// Its app is off or gone, makes none for Loam, or nothing says what it does or where it may.
		if (connected && (!held || !state || state === 'disabled' || !can?.includes('create')))
			continue;
		const lost = connected && (state !== 'ready' || (await isLost(kernel, instance)));
		rows.push(
			...templates.map(({ id: template, title, icon: own }) => ({
				kind: 'document' as const,
				type,
				template,
				title,
				icon: own ?? icon,
				recent: false,
				...(lost ? { unavailable: `${app ?? instance} is not connected` } : {}),
			}))
		);
	}
	return rows;
}
