/**
 * The chrome's fixtures (component checklist item 5): the whole shell, and each part on its own.
 * Specimen renders each in the light, dark and high-contrast contexts (D53); the web package's
 * Chromium suite captures them (E4).
 */

import type { SpecimenDefinition } from '@lushly-dev/specimen';
import { defineTasksPanel, type LoamTasksPanel } from '../dist/tasks/task-panel.js';
import type {
	TaskRecordV1,
	TaskResultCacheEntry,
	TasksController,
} from '../dist/tasks/task-watcher.js';
import {
	type Density,
	mediaKernel,
	registerForCopies,
	shellFixture,
	themePart,
	until,
} from './support.js';

await registerForCopies();
await defineTasksPanel();

const allOpen = [
	{ interface: 'palette', name: 'layout-set', input: { inspector: { open: true } } },
	{ interface: 'palette', name: 'layout-set', input: { panel: { open: true } } },
] as const;

function shell(density: Density): SpecimenDefinition {
	return {
		render: () =>
			shellFixture(async () => {
				const { kernel } = await mediaKernel();
				await kernel.call('appearance-set', { density });
				return { kernel, calls: allOpen };
			}),
	};
}

/** The whole shell with every part present, comfortable density. */
export const Shell = shell('comfortable');
/** The whole shell with every part present, compact density. */
export const ShellCompactDensity = shell('compact');

/** The shell in a project: the status bar's workspace and project items (phase 2 specification, 7.4). */
export const ShellProject = {
	render: () =>
		shellFixture(async () => {
			const { kernel } = await mediaKernel();
			const created = await kernel.call<{ id: string }>('project-create', { name: 'Atlas' });
			await kernel.call('scope-set', { project: created.data?.id });
			return { kernel };
		}),
} satisfies SpecimenDefinition;

/** The shell with the command palette open on a query. */
export const ShellPalette = {
	render: () =>
		shellFixture(
			async () => ({ kernel: (await mediaKernel()).kernel }),
			async (shell) => {
				await shell.openPalette('layout');
				await until(() => shell.palette?.isOpen === true && shell.palette.results.length > 0);
			}
		),
} satisfies SpecimenDefinition;

/** A part on its own, in a box of the given size. */
function part(
	tag: string,
	setup: (element: HTMLElement) => void,
	box: { inline: string; block: string }
): SpecimenDefinition {
	return {
		render: () => {
			const wrapper = document.createElement('div');
			wrapper.dataset.fixture = tag;
			wrapper.style.setProperty('display', 'grid');
			wrapper.style.setProperty('inline-size', box.inline);
			wrapper.style.setProperty('block-size', box.block);
			const element = document.createElement(tag);
			setup(element);
			wrapper.append(element);
			return {
				element: wrapper,
				ready: themePart().then(
					() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
				),
			};
		},
	};
}

const emptyState = (message: string) => {
	const state = document.createElement('loam-empty-state');
	state.setAttribute('message', message);
	return state;
};

export const Titlebar = part(
	'loam-titlebar',
	(element) => {
		element.setAttribute('shown-parts', 'sidebar panel');
	},
	{ inline: '960px', block: 'auto' }
);
export const RailSignedIn = part(
	'loam-rail',
	(element) => {
		element.setAttribute('account', 'Bea Lake');
		element.setAttribute('persona', 'Reviewer');
	},
	{ inline: 'auto', block: '360px' }
);
export const TitlebarRunningTasks = part(
	'loam-titlebar',
	(element) => {
		element.setAttribute('shown-parts', 'sidebar panel');
		element.setAttribute('running-tasks', '2');
	},
	{ inline: '960px', block: 'auto' }
);
export const TasksPanel: SpecimenDefinition = {
	render: () => {
		const wrapper = document.createElement('div');
		wrapper.dataset.fixture = 'loam-task-panel';
		wrapper.style.setProperty('display', 'grid');
		wrapper.style.setProperty('inline-size', '960px');
		wrapper.style.setProperty('block-size', '640px');
		const panel = document.createElement('loam-task-panel') as LoamTasksPanel;
		wrapper.append(panel);
		const now = Date.now();
		const tasks: TaskRecordV1[] = [
			{
				id: 'tsk_aaaaaaaaaaaaaaaaaaaaaaaaaa',
				instance: 'mail',
				command: 'mail-sync',
				state: 'working',
				statusMessage: 'account 1: 1200 of 5000 headers',
				startedBy: 'person',
				createdAt: now - 42_000,
				lastReadAt: now - 2_000,
				expiresAt: now + 86_400_000,
				pollIntervalMs: 2_000,
				cancelRequested: false,
			},
			{
				id: 'tsk_bbbbbbbbbbbbbbbbbbbbbbbbbb',
				instance: 'mail',
				command: 'mail-sync',
				state: 'completed',
				statusMessage: 'account 2: synced 420 messages',
				startedBy: 'agent:shell-agent',
				createdAt: now - 300_000,
				lastReadAt: now - 180_000,
				finishedAt: now - 180_000,
				expiresAt: now + 86_400_000,
				cancelRequested: false,
			},
			{
				id: 'tsk_cccccccccccccccccccccccccc',
				instance: 'mail',
				command: 'mail-export',
				state: 'unreadable',
				startedBy: 'person',
				createdAt: now - 600_000,
				lastReadAt: now - 540_000,
				expiresAt: now + 86_400_000,
				cancelRequested: false,
			},
			{
				id: 'tsk_dddddddddddddddddddddddddd',
				instance: 'mail',
				command: 'mail-sync',
				state: 'cancelled',
				statusMessage: 'account 1: cancelled; the pass stopped',
				startedBy: 'agent:agt_0123456789abcdef',
				createdAt: now - 900_000,
				lastReadAt: now - 850_000,
				finishedAt: now - 850_000,
				expiresAt: now + 86_400_000,
				cancelRequested: true,
			},
		];
		const results = new Map<string, TaskResultCacheEntry>([
			[
				'tsk_bbbbbbbbbbbbbbbbbbbbbbbbbb',
				{ result: { success: true, data: { work: 'sync', synced: 420 } } },
			],
		]);
		const controller: TasksController = {
			snapshot: () => ({ tasks, results, loading: false, error: null }),
			subscribe: () => () => {},
			refresh: async () => {},
			readTask: async () => {},
			cancelTask: async () => ({ ok: true, message: 'Cancelled Sync mail.' }),
			runTaskState: async () => ({
				ok: true,
				text: JSON.stringify({ work: { sync: { running: false } } }, null, 2),
			}),
			appTitle: (inst) => (inst === 'mail' ? 'Mail' : inst),
			commandTitle: (cmd) =>
				cmd === 'mail-sync'
					? 'Sync mail'
					: cmd === 'mail-export'
						? 'Export mail'
						: cmd === 'mail-status'
							? 'Mail status'
							: cmd,
			taskStateOf: (cmd) =>
				cmd === 'mail-sync' || cmd === 'mail-export' ? 'mail-status' : undefined,
		};
		return {
			element: wrapper,
			ready: themePart()
				.then(() => defineTasksPanel())
				.then(() => panel.open(controller))
				.then(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))),
		};
	},
};
export const Rail = part('loam-rail', () => {}, { inline: 'auto', block: '320px' });
export const Tabbar = part('loam-tabbar', () => {}, { inline: '390px', block: 'auto' });
/** The part at its content's height, with nothing around it to fill: the `side-part` pattern's setup. */
export const SidebarEmpty = part(
	'loam-sidebar',
	(element) => {
		element.setAttribute('heading', 'Details');
		element.append(emptyState("The active app's navigation will appear here."));
	},
	{ inline: '260px', block: 'auto' }
);
export const Sidebar = part(
	'loam-sidebar',
	(element) => {
		element.setAttribute('heading', 'Sidebar');
		element.append(emptyState("The active app's navigation will appear here."));
	},
	{ inline: '260px', block: '480px' }
);
/** The part at its content's height, with nothing around it to fill: the `side-part` pattern's setup. */
export const InspectorEmpty = part(
	'loam-inspector',
	(element) => {
		element.setAttribute('heading', 'Details');
		element.append(emptyState('Properties of the selection will appear here.'));
	},
	{ inline: '300px', block: 'auto' }
);
export const Inspector = part(
	'loam-inspector',
	(element) => {
		element.setAttribute('heading', 'Inspector');
		element.append(emptyState('Properties of the selection will appear here.'));
	},
	{ inline: '300px', block: '480px' }
);
export const InspectorOverlay = part(
	'loam-inspector',
	(element) => {
		element.setAttribute('heading', 'Inspector');
		element.setAttribute('mode', 'overlay');
		element.append(emptyState('Properties of the selection will appear here.'));
	},
	{ inline: '300px', block: '480px' }
);
export const Agents = part(
	'loam-agents',
	(element) => {
		element.setAttribute('heading', 'Agents');
		element.append(emptyState('The copilot, and what other agents do, will appear here.'));
	},
	{ inline: '360px', block: '480px' }
);
export const AgentsOverlay = part(
	'loam-agents',
	(element) => {
		element.setAttribute('heading', 'Agents');
		element.setAttribute('mode', 'overlay');
		element.append(emptyState('The copilot, and what other agents do, will appear here.'));
	},
	{ inline: '360px', block: '480px' }
);
export const Main = part('loam-main', () => {}, { inline: '640px', block: '360px' });
export const MainNotFound = part(
	'loam-main',
	(element) => {
		element.setAttribute('route', 'not-found');
	},
	{ inline: '640px', block: '360px' }
);
export const Panel = part(
	'loam-panel',
	(element) => {
		element.append(emptyState('Output and logs will appear here.'));
	},
	{ inline: '640px', block: '240px' }
);
export const Statusbar = part(
	'loam-statusbar',
	(element) => {
		const actor = document.createElement('loam-status-item');
		actor.slot = 'start';
		actor.textContent = 'Signed in as person';
		const seq = document.createElement('loam-status-item');
		seq.slot = 'end';
		seq.setAttribute('label', 'Journal');
		seq.textContent = '42';
		element.append(actor, seq);
	},
	{ inline: '960px', block: 'auto' }
);
/** A status bar with an item that runs a command: the `status-bar` pattern's setup. */
export const StatusbarAction = part(
	'loam-statusbar',
	(element) => {
		const actor = document.createElement('loam-status-item');
		actor.slot = 'start';
		actor.textContent = 'Signed in as person';
		const total = document.createElement('loam-status-action');
		total.slot = 'end';
		total.setAttribute('label', 'Total');
		total.setAttribute('command', 'counter-add');
		total.textContent = '3';
		element.append(actor, total);
	},
	{ inline: '960px', block: 'auto' }
);
export const ResizeHandle = part(
	'loam-resize-handle',
	(element) => {
		for (const [name, value] of Object.entries({
			growth: 'end',
			label: 'Resize sidebar',
			value: '260',
			min: '200',
			max: '480',
			preset: '260',
		}))
			element.setAttribute(name, value);
	},
	{ inline: '24px', block: '240px' }
);
export const EmptyState = part(
	'loam-empty-state',
	(element) => {
		element.setAttribute('message', 'Output and logs will appear here.');
	},
	{ inline: '320px', block: 'auto' }
);
export const StatusItem = part(
	'loam-status-item',
	(element) => {
		element.setAttribute('label', 'Journal');
		element.textContent = '42';
	},
	{ inline: 'auto', block: 'auto' }
);
export const Notice = part(
	'loam-notice',
	(element) => {
		element.setAttribute('heading', 'Loam is open in another tab');
		element.setAttribute(
			'message',
			'Loam keeps one journal per browser profile. Use the other tab, or close it and reload this one.'
		);
	},
	{ inline: '100%', block: 'auto' }
);
