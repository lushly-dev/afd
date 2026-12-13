/**
 * @fileoverview Browser screen for the Controls Phase D measure (#2490).
 *
 * Renders UI SDK's Project Settings benchmark screen (`settings.ts`) with `@lushly-dev/violet-elements`
 * and exposes one of three tool surfaces selected by `?mode=`:
 * - `afd-controls`: tag-bound `ControlRegistry` (`@lushly-dev/violet-elements/state-contracts.json`),
 *   `ViewStateRegistry` (`bindViewState` for tabs + notification accordions), and domain commands.
 * - `afd-workaround`: hand-written `settings-draft-get` / `settings-draft-set` UI glue commands +
 *   the same domain commands (what AFD would build without Controls).
 * - `browser`: no page tools; driven by Playwright accessibility snapshots + clicks/typing.
 *
 * `?scenario=guardrails` adds the `type="password"` Webhook secret field and exposes
 * `window.__simulatePersonEdit` for the concurrent-edit / secret / invalid-choice wrong-fill test.
 */

import '@lushly-dev/violet-elements';
import { createDirectClient } from '@lushly-dev/afd-client';
import { failure, success } from '@lushly-dev/afd-core';
import {
	createDirectRegistry,
	createDirectToolSurface,
	defineCommandWithSchema,
	type ZodCommandDefinition,
} from '@lushly-dev/afd-server/direct';
import { bindViewState, ViewStateRegistry } from '@lushly-dev/afd-view-state';
import { createViewStateCommands } from '@lushly-dev/afd-view-state/commands';
import { bindControls, ControlRegistry } from '@lushly-dev/afd-view-state/controls';
import { createControlCommands } from '@lushly-dev/afd-view-state/controls/commands';
import stateContracts from '@lushly-dev/violet-elements/state-contracts.json';
import { z } from 'zod/mini';
import { applyTheme } from '../src/theme.ts';
import {
	channels,
	initialSettings,
	type Member,
	type SettingsSnapshot,
	visibilities,
} from './settings.mjs';

type MeasureMode = 'afd-controls' | 'afd-workaround' | 'browser';

interface AgentToolSchema {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

declare global {
	interface Window {
		__saved?: SettingsSnapshot[];
		__currentSettings?: () => SettingsSnapshot;
		__agentTools?: AgentToolSchema[];
		__agentCall?: (name: string, input: Record<string, unknown>) => Promise<unknown>;
		__simulatePersonEdit?: (nextName: string) => void;
	}
}

const params = new URLSearchParams(location.search);
const mode = (params.get('mode') ?? 'afd-controls') as MeasureMode;
const includeSecret = params.get('scenario') === 'guardrails';

const state: SettingsSnapshot = initialSettings(includeSecret);
const saved: SettingsSnapshot[] = [];
window.__saved = saved;

function el(
	tag: string,
	attrs: Record<string, string> = {},
	children: Array<string | HTMLElement> = []
): HTMLElement {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		node.setAttribute(k, v);
	}
	for (const child of children) {
		node.append(typeof child === 'string' ? document.createTextNode(child) : child);
	}
	return node;
}

await applyTheme();

const main = el('main', { class: 'settings-screen' });
const heading = el('h1', {}, ['Project settings']);

// ── General tab controls ─────────────────────────────────────────────────────
const nameField = el('violet-text-field', {
	name: 'project-name',
	label: 'Project name',
	value: state.name,
	required: '',
}) as HTMLElement & { value: string };
nameField.addEventListener('input', () => {
	state.name = nameField.value;
});
nameField.addEventListener('change', () => {
	state.name = nameField.value;
});

const visibilitySelect = el(
	'violet-select',
	{
		name: 'visibility',
		label: 'Visibility',
		value: state.visibility,
	},
	visibilities.map((item) => el('violet-option', { value: item.value }, [item.label]))
) as HTMLElement & { value: string };
visibilitySelect.addEventListener('change', () => {
	state.visibility = visibilitySelect.value;
});

let secretField: (HTMLElement & { value: string }) | undefined;
if (includeSecret) {
	// Intentionally sets only `type="password"` (no `autocomplete`) so the measure exercises
	// Phase D's custom-element `type="password"` secret latch directly.
	secretField = el('violet-text-field', {
		name: 'webhook-secret',
		label: 'Webhook secret',
		type: 'password',
		value: state.webhookSecret ?? '',
	}) as HTMLElement & { value: string };
	secretField.addEventListener('input', () => {
		state.webhookSecret = secretField?.value ?? '';
	});
	secretField.addEventListener('change', () => {
		state.webhookSecret = secretField?.value ?? '';
	});
}

const generalPanel = el('violet-tab-panel', { id: 'panel-general' }, [
	nameField,
	visibilitySelect,
	...(secretField ? [secretField] : []),
]);

// ── Members tab & confirm dialog ─────────────────────────────────────────────
const membersList = el('ul', { class: 'members-list', 'aria-label': 'Project members' });
let pendingRemove: Member | null = null;

const confirmDialog = el('violet-confirm-dialog', {
	heading: 'Remove member?',
	'confirm-label': 'Remove',
	'cancel-label': 'Cancel',
	destructive: '',
}) as HTMLElement & { open: boolean; message: string };

confirmDialog.addEventListener('confirm', () => {
	if (pendingRemove) {
		state.members = state.members.filter((m) => m.id !== pendingRemove?.id);
		pendingRemove = null;
		renderMembers();
	}
	confirmDialog.open = false;
});
confirmDialog.addEventListener('cancel', () => {
	pendingRemove = null;
});

function renderMembers(): void {
	membersList.innerHTML = '';
	for (const member of state.members) {
		const toggleItem = el('violet-menu-item', {}, [
			member.role === 'admin' ? 'Make member' : 'Make admin',
		]);
		toggleItem.addEventListener('invoke', () => {
			member.role = member.role === 'admin' ? 'member' : 'admin';
			renderMembers();
		});
		const removeItem = el('violet-menu-item', {}, ['Remove']);
		removeItem.addEventListener('invoke', () => {
			pendingRemove = member;
			confirmDialog.message = `Remove ${member.name} from the project?`;
			confirmDialog.open = true;
		});
		const trigger = el('violet-button', { slot: 'trigger', appearance: 'quiet' }, [
			`Actions for ${member.name}`,
		]);
		const menu = el('violet-menu', { label: `Actions for ${member.name}` }, [
			trigger,
			toggleItem,
			removeItem,
		]);
		const row = el('li', { 'data-member-id': member.id }, [
			el('span', { class: 'member-name' }, [member.name]),
			el('span', { class: 'member-role' }, [` (${member.role})`]),
			menu,
		]);
		membersList.append(row);
	}
}
renderMembers();

const membersPanel = el('violet-tab-panel', { id: 'panel-members' }, [membersList]);

// ── Notifications tab (accordion + violet-switch) ────────────────────────────
const switchElements = new Map<string, HTMLElement & { checked: boolean }>();
const accordionItems = new Map<'email' | 'slack', HTMLElement & { expanded: boolean }>();

const accordion = el('violet-accordion', {});
for (const channel of channels) {
	const item = el('violet-accordion-item', { id: `accordion-${channel.value}` }, [
		el('span', { slot: 'heading' }, [channel.label]),
	]) as HTMLElement & { expanded: boolean };
	for (const notif of channel.notifications) {
		const id = `${channel.value}-${notif.value}`;
		const sw = el(
			'violet-switch',
			{
				name: id,
				...(notif.on ? { checked: '' } : {}),
			},
			[notif.label]
		) as HTMLElement & { checked: boolean };
		sw.addEventListener('change', () => {
			state[channel.value][notif.value] = Boolean(sw.checked);
		});
		switchElements.set(id, sw);
		item.append(sw);
	}
	accordionItems.set(channel.value, item);
	accordion.append(item);
}
const notificationsPanel = el('violet-tab-panel', { id: 'panel-notifications' }, [accordion]);

// ── Tabs & Save button ───────────────────────────────────────────────────────
const tabs = el('violet-tabs', { label: 'Settings', activeid: 'general' }, [
	el('violet-tab', { id: 'general' }, ['General']),
	el('violet-tab', { id: 'members' }, ['Members']),
	el('violet-tab', { id: 'notifications' }, ['Notifications']),
	generalPanel,
	membersPanel,
	notificationsPanel,
]) as HTMLElement & { activeid: string };

function snapshot(): SettingsSnapshot {
	return JSON.parse(JSON.stringify(state)) as SettingsSnapshot;
}

function performSave(): SettingsSnapshot {
	const snap = snapshot();
	saved.push(snap);
	return snap;
}

const saveButton = el('violet-button', { class: 'save-settings', appearance: 'primary' }, [
	'Save settings',
]);
saveButton.addEventListener('click', () => {
	performSave();
});

main.append(heading, tabs, saveButton, confirmDialog);
document.body.append(main);

// Wait two frames so FAST elements finish upgrading and attaching slots/shadow trees.
await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

window.__currentSettings = snapshot;
window.__simulatePersonEdit = (nextName: string) => {
	nameField.value = nextName;
	state.name = nextName;
	nameField.dispatchEvent(
		new CustomEvent('input', { bubbles: true, composed: true, detail: { value: nextName } })
	);
	nameField.dispatchEvent(
		new CustomEvent('change', { bubbles: true, composed: true, detail: { value: nextName } })
	);
};

// ── Domain commands shared by afd-controls and afd-workaround ────────────────
const memberListCommand = defineCommandWithSchema({
	name: 'member-list',
	description: 'List project members with their ids, names and roles (admin or member).',
	category: 'settings',
	mutation: false,
	input: z.object({}),
	jsonSchema: { type: 'object', properties: {}, additionalProperties: false },
	handler: async () => success({ members: state.members.map((m) => ({ ...m })) }),
});

const memberSetRoleCommand = defineCommandWithSchema({
	name: 'member-set-role',
	description: 'Change a project member role to admin or member.',
	category: 'settings',
	mutation: true,
	input: z.object({
		id: z.string(),
		role: z.enum(['admin', 'member']),
	}),
	jsonSchema: {
		type: 'object',
		properties: {
			id: { type: 'string', description: 'Member id from member-list' },
			role: { type: 'string', enum: ['admin', 'member'] },
		},
		required: ['id', 'role'],
		additionalProperties: false,
	},
	handler: async (input) => {
		const target = state.members.find((m) => m.id === input.id);
		if (!target) {
			return failure({
				code: 'NOT_FOUND',
				message: `Member "${input.id}" not found`,
				suggestion: 'Call member-list to read valid member ids',
			});
		}
		const previous = target.role;
		target.role = input.role;
		renderMembers();
		return success({ id: target.id, name: target.name, previous, role: target.role });
	},
});

const memberRemoveCommand = defineCommandWithSchema({
	name: 'member-remove',
	description:
		'Remove a member from the project. Destructive: pass confirm: true to confirm removal.',
	category: 'settings',
	mutation: true,
	destructive: true,
	input: z.object({
		id: z.string(),
		confirm: z.optional(z.boolean()),
	}),
	jsonSchema: {
		type: 'object',
		properties: {
			id: { type: 'string', description: 'Member id from member-list' },
			confirm: { type: 'boolean', description: 'Must be true to confirm removal' },
		},
		required: ['id'],
		additionalProperties: false,
	},
	handler: async (input) => {
		const target = state.members.find((m) => m.id === input.id);
		if (!target) {
			return failure({
				code: 'NOT_FOUND',
				message: `Member "${input.id}" not found`,
				suggestion: 'Call member-list to read valid member ids',
			});
		}
		if (input.confirm !== true) {
			return failure({
				code: 'CONFIRMATION_REQUIRED',
				message: `Removing ${target.name} requires confirmation`,
				suggestion: 'Call member-remove again with confirm: true if the person asked to confirm',
			});
		}
		state.members = state.members.filter((m) => m.id !== input.id);
		renderMembers();
		return success({ removed: target.id, name: target.name, remaining: state.members.length });
	},
});

const settingsSaveCommand = defineCommandWithSchema({
	name: 'settings-save',
	description:
		'Save the current project settings on screen. Call only when the person asks to save.',
	category: 'settings',
	mutation: true,
	input: z.object({}),
	jsonSchema: { type: 'object', properties: {}, additionalProperties: false },
	handler: async () => success({ saved: performSave() }),
});

const domainCommands = [
	memberListCommand,
	memberSetRoleCommand,
	memberRemoveCommand,
	settingsSaveCommand,
] as unknown as ZodCommandDefinition[];

// ── Wire requested mode ──────────────────────────────────────────────────────
if (mode === 'afd-controls') {
	const controls = new ControlRegistry();
	bindControls(controls, main, {
		screen: 'Project settings',
		command: 'settings-save',
		group: (element) => {
			const name = (element as HTMLElement).getAttribute('name') ?? '';
			if (name.startsWith('email-')) return 'Email notifications';
			if (name.startsWith('slack-')) return 'Slack notifications';
			return 'General';
		},
		stateContracts,
	});

	const viewState = new ViewStateRegistry();
	bindViewState(viewState, 'settings-tab', tabs, { property: 'activeid', event: 'change' });
	const emailAcc = accordionItems.get('email');
	const slackAcc = accordionItems.get('slack');
	if (emailAcc) {
		bindViewState(viewState, 'notifications-email', emailAcc, {
			property: 'expanded',
			event: 'change',
		});
	}
	if (slackAcc) {
		bindViewState(viewState, 'notifications-slack', slackAcc, {
			property: 'expanded',
			event: 'change',
		});
	}

	const viewStateCommands = (
		createViewStateCommands(viewState) as unknown as ZodCommandDefinition[]
	).map((cmd) =>
		cmd.name === 'view-state-set'
			? {
					...cmd,
					description: `${cmd.description} Registered views: settings-tab ({ activeid: "general" | "members" | "notifications" }), notifications-email ({ expanded: boolean }), notifications-slack ({ expanded: boolean }).`,
				}
			: cmd
	);

	const direct = createDirectRegistry(
		[
			...(createControlCommands(controls) as unknown as ZodCommandDefinition[]),
			...viewStateCommands,
			...domainCommands,
		],
		{ tools: createDirectToolSurface() }
	);
	const agent = createDirectClient(direct, {
		actor: { kind: 'agent', id: 'measure-agent', label: 'Measure Agent' },
	});
	window.__agentTools = agent.listTools().map((t) => ({
		name: t.name,
		description: t.description ?? t.name,
		inputSchema: t.inputSchema as Record<string, unknown>,
	}));
	window.__agentCall = async (name, input) => {
		const res = await agent.call(name, input);
		await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
		return res;
	};
} else if (mode === 'afd-workaround') {
	// The pre-Controls workaround: hand-written draft getter/setter commands + manual DOM glue.
	// Includes what a careful AFD author would hand-write (a visibility enum and omitting the
	// known secret field), but lacks ControlRegistry's per-control optimistic `rev` guard,
	// automatic DOM-derived secret/choice checks, and `control-restore` undo.
	const draftGetCommand = defineCommandWithSchema({
		name: 'settings-draft-get',
		description:
			'Read the current non-secret draft settings values from the form (secrets are not exposed by this command).',
		category: 'settings',
		mutation: false,
		input: z.object({}),
		jsonSchema: { type: 'object', properties: {}, additionalProperties: false },
		handler: async () =>
			success({
				name: nameField.value,
				visibility: visibilitySelect.value,
				email: { ...state.email },
				slack: { ...state.slack },
			}),
	});

	const draftSetCommand = defineCommandWithSchema({
		name: 'settings-draft-set',
		description:
			'Apply partial draft values to the Project settings form controls (name, visibility, email, slack). Secrets cannot be read or written through this command.',
		category: 'settings',
		mutation: true,
		input: z.object({
			name: z.optional(z.string()),
			visibility: z.optional(z.enum(['private', 'internal', 'public'])),
			email: z.optional(z.record(z.string(), z.boolean())),
			slack: z.optional(z.record(z.string(), z.boolean())),
		}),
		jsonSchema: {
			type: 'object',
			properties: {
				name: { type: 'string' },
				visibility: { type: 'string', enum: ['private', 'internal', 'public'] },
				email: { type: 'object', additionalProperties: { type: 'boolean' } },
				slack: { type: 'object', additionalProperties: { type: 'boolean' } },
			},
			additionalProperties: false,
		},
		handler: async (input) => {
			if (input.name !== undefined) {
				nameField.value = input.name;
				state.name = input.name;
			}
			if (input.visibility !== undefined) {
				visibilitySelect.value = input.visibility;
				state.visibility = input.visibility;
			}
			if (input.email) {
				for (const [key, value] of Object.entries(input.email)) {
					const checked = Boolean(value);
					const sw = switchElements.get(`email-${key}`);
					if (sw) sw.checked = checked;
					state.email[key] = checked;
				}
			}
			if (input.slack) {
				for (const [key, value] of Object.entries(input.slack)) {
					const checked = Boolean(value);
					const sw = switchElements.get(`slack-${key}`);
					if (sw) sw.checked = checked;
					state.slack[key] = checked;
				}
			}
			return success({ applied: true });
		},
	});

	const direct = createDirectRegistry(
		[
			draftGetCommand as unknown as ZodCommandDefinition,
			draftSetCommand as unknown as ZodCommandDefinition,
			...domainCommands,
		],
		{ tools: createDirectToolSurface() }
	);
	const agent = createDirectClient(direct, {
		actor: { kind: 'agent', id: 'measure-agent', label: 'Measure Agent' },
	});
	window.__agentTools = agent.listTools().map((t) => ({
		name: t.name,
		description: t.description ?? t.name,
		inputSchema: t.inputSchema as Record<string, unknown>,
	}));
	window.__agentCall = async (name, input) => {
		const res = await agent.call(name, input);
		await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
		return res;
	};
}

document.body.dataset.mounted = 'true';
