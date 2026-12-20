/**
 * Phase 7 step 7's captures (phase 7 specification, 7.1 and 7.2): the builder section in main with no apps yet; its
 * stage on a draft whose check failed, each finding with its code, message and suggestion, Preview held back by the
 * check; the stage's read-only files; and its Export tab, the newest version chosen, and promotion's steps (11.1, 11.3,
 * #4592).
 * Each over a kernel that answers the section's reads, as the documents section's captures are, in both densities;
 * Specimen renders each in the light, dark and high-contrast contexts (D53), and the web package's Chromium suite
 * captures them with axe. A hostile title or changelog renders as text (3.7).
 */

import type {
	AppArtifactMetadataV1,
	AppArtifactSummaryV1,
	LoamKernel,
} from '@lushly-dev/loam-kernel';
import type { SpecimenDefinition } from '@lushly-dev/specimen';
import { LoamBuilder } from '../dist/builder/builder.js';
import { type Density, themePart, until } from './support.js';

type Box = { inline: string; block: string };

const MAIN: Box = { inline: '1100px', block: '720px' };
const NOW = '2026-12-07T09:00:00.000Z';
const HOSTILE = '<img src="x" onerror="window.pwned=1">';

const PANTRY_ID = 'art_pantryaaaaaaaaaaaaaa';

const LIST: AppArtifactSummaryV1[] = [
	{
		id: PANTRY_ID,
		title: 'Pantry',
		draft: 'editing',
		publication: 'none',
		owner: 'ada@example.com',
		versions: 0,
		updatedAt: NOW,
	},
	{
		id: 'art_shelfaaaaaaaaaaaaaaa',
		title: HOSTILE,
		draft: 'checked',
		publication: 'self',
		owner: 'ada@example.com',
		versions: 1,
		updatedAt: NOW,
	},
];

/** Pantry at revision 4, its check failed: a refusal on a manifest key, a warning on a file's line. */
const PANTRY: AppArtifactMetadataV1 = {
	id: PANTRY_ID,
	instance: 'pantry',
	title: 'Pantry',
	owner: 'ada@example.com',
	draft: 'editing',
	publication: 'none',
	revision: 4,
	check: {
		ok: false,
		kind: 'view',
		refusals: [
			{
				code: 'GRANT_UNKNOWN',
				key: 'grants[0].name',
				message: 'The grant "stor" is not one Loam offers.',
				suggestion: 'Name a grant from app-kit-list, such as "store".',
			},
		],
		warnings: [
			{
				code: 'HANDLER_UNUSED',
				path: 'src/handlers.js',
				line: 7,
				message: 'The handler "item-clear" is not a command in the manifest.',
				suggestion: 'Add it under [[commands]] or remove it.',
			},
		],
		exposure: {},
		bundles: {},
	},
	versions: 0,
	createdAt: NOW,
	updatedAt: NOW,
};

const FILES: Record<string, string> = {
	'loam-app.toml':
		'manifest_version = 5\nprotocol = 1\nafd_contract = "1.0"\n\n[plugin]\nid = "pantry"\ntitle = "Pantry"\n',
	'src/handlers.js':
		"import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';\n\nserveWorkerHandlers({});\n",
	'README.md': '# Pantry\n\nWhat is on the shelves.\n',
};

/** A kernel that answers the builder's reads alone; nothing runs, so nothing previews. */
function stubKernel(artifacts: AppArtifactSummaryV1[]): LoamKernel {
	const answers: Record<string, unknown> = {
		'app-artifact-list': { artifacts },
		'app-artifact-get': { artifact: PANTRY },
		'app-draft-read': { revision: PANTRY.revision, files: FILES },
		'app-version-list': {
			versions: [
				{ version: 1, changelog: 'First shelves' },
				{ version: 2, changelog: HOSTILE },
			],
		},
	};
	return {
		version: '0.0.0',
		call: async (name: string) =>
			name in answers
				? { success: true, data: answers[name] }
				: {
						success: false,
						error: {
							code: 'COMMAND_NOT_FOUND',
							message: `No ${name} here`,
							suggestion: 'The fixture answers reads alone',
						},
					},
		subscribe: () => () => {},
		previewView: () => undefined,
		previewEnd: () => {},
	} as unknown as LoamKernel;
}

function fixture(
	density: Density,
	render: (wrapper: HTMLElement) => Promise<void>
): SpecimenDefinition {
	return {
		render: () => {
			const wrapper = document.createElement('div');
			wrapper.dataset.fixture = 'loam-builder';
			wrapper.style.setProperty('inline-size', MAIN.inline);
			wrapper.style.setProperty('block-size', MAIN.block);
			wrapper.style.setProperty('display', 'flex');
			wrapper.style.setProperty('flex-direction', 'column');
			return {
				element: wrapper,
				ready: (async () => {
					await themePart(density);
					if (!customElements.get('loam-builder'))
						customElements.define('loam-builder', LoamBuilder);
					await render(wrapper);
					for (let frame = 0; frame < 3; frame++) {
						await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
					}
				})(),
			};
		},
	};
}

const both = (
	render: (wrapper: HTMLElement) => Promise<void>
): [SpecimenDefinition, SpecimenDefinition] => [
	fixture('comfortable', render),
	fixture('compact', render),
];

async function builder(
	wrapper: HTMLElement,
	artifacts: AppArtifactSummaryV1[],
	path: string
): Promise<LoamBuilder> {
	const element = document.createElement('loam-builder') as LoamBuilder;
	Object.assign(element, {
		kernel: stubKernel(artifacts),
		scope: { workspace: 'personal' },
		theme: () => 'light',
	});
	wrapper.append(element);
	await element.show(path);
	return element;
}

/** No apps yet: the new app's title, and what the stage says with nothing chosen. */
export const [BuilderEmpty, BuilderEmptyCompact] = both(async (wrapper) => {
	await builder(wrapper, [], '');
});

/** Pantry's stage: its check failed, a refusal and a warning with their suggestions, Preview held back; a hostile title in the list. */
export const [BuilderStage, BuilderStageCompact] = both(async (wrapper) => {
	const element = await builder(wrapper, LIST, PANTRY_ID);
	await until(() => (element.shadowRoot?.querySelectorAll('.finding').length ?? 0) === 2);
});

/** The stage's files, read only, the first by path shown. */
export const [BuilderFiles, BuilderFilesCompact] = both(async (wrapper) => {
	const element = await builder(wrapper, LIST, PANTRY_ID);
	const root = element.shadowRoot as ShadowRoot;
	await until(() => root.querySelector('#builder-tab-files') !== null);
	(root.querySelector('#builder-tab-files') as HTMLElement).click();
	await until(() => root.querySelector('pre') !== null);
});

/** The stage's Export tab: the draft and each version, newest first, the newest chosen, a hostile changelog as text, and promotion's steps. */
export const [BuilderExport, BuilderExportCompact] = both(async (wrapper) => {
	const element = await builder(wrapper, LIST, PANTRY_ID);
	const root = element.shadowRoot as ShadowRoot;
	await until(() => root.querySelector('#builder-tab-export') !== null);
	(root.querySelector('#builder-tab-export') as HTMLElement).click();
	await until(() => root.querySelectorAll('#builder-export-from option').length === 3);
});
