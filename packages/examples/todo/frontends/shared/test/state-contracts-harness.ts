/**
 * @fileoverview Browser harness run in Chromium by `state-contracts-suite.ts`.
 *
 * Imports `@lushly-dev/violet-elements` and its shipped `state-contracts.json`, mounts one
 * instance of every component with a `binds: "control"` entry, binds it with `bindControl` on a
 * `ControlRegistry`, writes a value of its declared `kind` through `control-set`, reads it back
 * through `control-list`, and restores it through `control-restore`.
 */

import '@lushly-dev/violet-elements';
import { createDirectClient } from '@lushly-dev/afd-client';
import { createDirectRegistry } from '@lushly-dev/afd-server/direct';
import {
	bindControl,
	bindControls,
	type Control,
	type ControlContract,
	ControlRegistry,
	type ControlValue,
	parseControlContracts,
} from '@lushly-dev/afd-view-state/controls';
import { createControlCommands } from '@lushly-dev/afd-view-state/controls/commands';
import stateContracts from '@lushly-dev/violet-elements/state-contracts.json';

interface RawStateEntry {
	binds: 'control' | 'view';
	property: string;
	event: string;
	also?: string[];
	personMethods?: string[];
	kind?: ControlContract['kind'];
	label?: ControlContract['label'];
	choices?: ControlContract['choices'];
	descriptionProperty?: string;
	errorProperty?: string;
	disabledProperty?: string;
	readOnlyProperty?: string;
	requiredProperty?: string;
	minProperty?: string;
	maxProperty?: string;
	maxLengthProperty?: string;
	format?: ControlContract['format'];
}

interface ControlFixture {
	create: () => HTMLElement;
	nextValue: ControlValue;
}

export interface BoundControlCheck {
	tag: string;
	kind: ControlContract['kind'];
	label: string;
	initialValue: ControlValue | undefined;
	writtenValue: ControlValue;
	readBackValue: ControlValue | undefined;
	restoredValue: ControlValue | undefined;
	revChanged: boolean;
	eventCountOnSet: number;
	eventCountOnRestore: number;
	setSuccess: boolean;
	setError?: string;
	restoreSuccess: boolean;
	restoreError?: string;
}

export interface TagBindingCheck {
	boundCount: number;
	multiListboxKind: string | undefined;
	multiListboxSetOk: boolean;
	multiListboxReadBack: ControlValue | undefined;
	multiListboxRestored: ControlValue | undefined;
	passwordSecretBeforeToggle: boolean;
	passwordSecretAfterToggle: boolean;
	passwordSetForbidden: boolean;
	emailFormat: string | undefined;
	emailInvalidRejected: boolean;
}

export interface HarnessResult {
	contractVersion: number;
	contractLibrary: string;
	declaredControlTags: string[];
	fixtureTags: string[];
	checks: BoundControlCheck[];
	tagBinding: TagBindingCheck;
}

function element(
	tag: string,
	attrs: Record<string, string> = {},
	children: Array<string | HTMLElement> = []
): HTMLElement {
	const node = document.createElement(tag);
	for (const [name, value] of Object.entries(attrs)) {
		node.setAttribute(name, value);
	}
	for (const child of children) {
		node.append(typeof child === 'string' ? document.createTextNode(child) : child);
	}
	return node;
}

const FIXTURES: Record<string, ControlFixture> = {
	'violet-chat-composer': {
		create: () => element('violet-chat-composer', { id: 'chat-composer', label: 'Message' }),
		nextValue: 'Hello from agent',
	},
	'violet-checkbox': {
		create: () => element('violet-checkbox', { id: 'checkbox' }, ['Accept terms']),
		nextValue: true,
	},
	'violet-color-picker': {
		create: () =>
			element('violet-color-picker', {
				id: 'color-picker',
				label: 'Accent',
				value: '#112233',
			}),
		nextValue: '#336699',
	},
	'violet-combobox': {
		create: () =>
			element('violet-combobox', { id: 'combobox', label: 'Fruit' }, [
				element('violet-option', { value: 'apple' }, ['Apple']),
				element('violet-option', { value: 'pear' }, ['Pear']),
			]),
		nextValue: 'pear',
	},
	'violet-date-picker': {
		create: () =>
			element('violet-date-picker', {
				id: 'date-picker',
				label: 'Due date',
				value: '2026-12-01',
			}),
		nextValue: '2026-12-20',
	},
	'violet-listbox': {
		create: () =>
			element('violet-listbox', { id: 'listbox', label: 'Priority' }, [
				element('violet-option', { value: 'low' }, ['Low']),
				element('violet-option', { value: 'high' }, ['High']),
			]),
		nextValue: 'high',
	},
	'violet-radio-group': {
		create: () =>
			element('violet-radio-group', { id: 'radio-group', label: 'Size', value: 'sm' }, [
				element('violet-radio', { value: 'sm' }, ['Small']),
				element('violet-radio', { value: 'lg' }, ['Large']),
			]),
		nextValue: 'lg',
	},
	'violet-segmented-control': {
		create: () =>
			element(
				'violet-segmented-control',
				{ id: 'segmented-control', label: 'View', value: 'list' },
				[
					element('violet-segment', { value: 'list' }, ['List']),
					element('violet-segment', { value: 'grid' }, ['Grid']),
				]
			),
		nextValue: 'grid',
	},
	'violet-select': {
		create: () =>
			element('violet-select', { id: 'select', label: 'Country', value: 'se' }, [
				element('violet-option', { value: 'se' }, ['Sweden']),
				element('violet-option', { value: 'jp' }, ['Japan']),
			]),
		nextValue: 'jp',
	},
	'violet-slider': {
		create: () =>
			element('violet-slider', {
				id: 'slider',
				label: 'Volume',
				min: '0',
				max: '100',
				value: '20',
			}),
		nextValue: 75,
	},
	'violet-switch': {
		create: () => element('violet-switch', { id: 'switch' }, ['Notifications']),
		nextValue: true,
	},
	'violet-text-area': {
		create: () =>
			element('violet-text-area', { id: 'text-area', label: 'Notes', value: 'Initial' }),
		nextValue: 'Line one\nLine two',
	},
	'violet-text-field': {
		create: () =>
			element('violet-text-field', { id: 'text-field', label: 'Full name', value: 'Initial' }),
		nextValue: 'Ada Lovelace',
	},
	'violet-time-picker': {
		create: () =>
			element('violet-time-picker', { id: 'time-picker', label: 'Alarm', value: '09:00' }),
		nextValue: '14:30',
	},
};

function toControlContract(entry: RawStateEntry): ControlContract {
	const { binds: _binds, also: _also, personMethods: _personMethods, kind, ...rest } = entry;
	if (!kind) {
		throw new Error(`Control entry for ${entry.property} is missing kind`);
	}
	return { kind, ...rest };
}

function nextFrame(): Promise<void> {
	return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function runHarness(): Promise<HarnessResult> {
	const components = stateContracts.components as Record<string, RawStateEntry[]>;
	const controlEntries: Array<[string, RawStateEntry]> = [];
	for (const [tag, entries] of Object.entries(components)) {
		const controls = entries.filter((entry) => entry.binds === 'control');
		if (controls.length > 1) {
			throw new Error(`${tag} declares ${controls.length} control entries; expected at most one`);
		}
		const entry = controls[0];
		if (entry) controlEntries.push([tag, entry]);
	}

	const declaredControlTags = controlEntries.map(([tag]) => tag).sort();
	const fixtureTags = Object.keys(FIXTURES).sort();

	const form = document.createElement('form');
	document.body.append(form);

	const checks: BoundControlCheck[] = [];
	for (const [tag, entry] of controlEntries) {
		const fixture = FIXTURES[tag];
		if (!fixture) {
			throw new Error(`No fixture registered in state-contracts-harness for ${tag}`);
		}
		const node = fixture.create();
		form.append(node);
		await nextFrame();
		await nextFrame();

		const contract = toControlContract(entry);
		const registry = new ControlRegistry();
		const unbind = bindControl(registry, node, { id: tag, contract });
		const direct = createDirectRegistry(createControlCommands(registry));
		const agent = createDirectClient(direct, { actor: { kind: 'agent', id: 'c6-test' } });

		let eventCount = 0;
		const onEvent = () => {
			eventCount += 1;
		};
		node.addEventListener(contract.event, onEvent);

		try {
			const before = await agent.call<{ controls: Control[] }>('control-list', { limit: 100 });
			if (!before.success || !before.data) {
				throw new Error(`${tag}: initial control-list failed: ${before.error?.message}`);
			}
			const initial = before.data.controls.find((item) => item.id === tag);
			if (!initial) {
				throw new Error(`${tag}: control-list omitted bound control`);
			}

			eventCount = 0;
			const setResult = await agent.call('control-set', {
				values: [{ id: tag, value: fixture.nextValue, rev: initial.rev }],
			});
			await nextFrame();
			const eventCountOnSet = eventCount;

			const after = await agent.call<{ controls: Control[] }>('control-list', { limit: 100 });
			if (!after.success || !after.data) {
				throw new Error(`${tag}: post-set control-list failed: ${after.error?.message}`);
			}
			const updated = after.data.controls.find((item) => item.id === tag);
			if (!updated) {
				throw new Error(`${tag}: post-set control-list omitted bound control`);
			}

			eventCount = 0;
			const undoArgs = (setResult.undoArgs ?? {}) as Record<string, unknown>;
			const restoreResult = await agent.call('control-restore', undoArgs);
			await nextFrame();
			const eventCountOnRestore = eventCount;

			const afterRestore = await agent.call<{ controls: Control[] }>('control-list', {
				limit: 100,
			});
			if (!afterRestore.success || !afterRestore.data) {
				throw new Error(`${tag}: post-restore control-list failed: ${afterRestore.error?.message}`);
			}
			const restored = afterRestore.data.controls.find((item) => item.id === tag);
			if (!restored) {
				throw new Error(`${tag}: post-restore control-list omitted bound control`);
			}

			checks.push({
				tag,
				kind: contract.kind,
				label: initial.label,
				initialValue: initial.value,
				writtenValue: fixture.nextValue,
				readBackValue: updated.value,
				restoredValue: restored.value,
				revChanged: updated.rev !== initial.rev,
				eventCountOnSet,
				eventCountOnRestore,
				setSuccess: setResult.success,
				...(setResult.error
					? { setError: `${setResult.error.code}: ${setResult.error.message}` }
					: {}),
				restoreSuccess: restoreResult.success,
				...(restoreResult.error
					? { restoreError: `${restoreResult.error.code}: ${restoreResult.error.message}` }
					: {}),
			});
		} finally {
			node.removeEventListener(contract.event, onEvent);
			unbind();
			node.remove();
		}
	}

	form.remove();

	// Phase D: bind all 14 violet control tags + special cases in one `bindControls` call directly
	// from `@lushly-dev/violet-elements/state-contracts.json` (no hand-written contract mapping).
	const parsedContracts = parseControlContracts(stateContracts);
	if (Object.keys(parsedContracts).sort().join(',') !== declaredControlTags.join(',')) {
		throw new Error('parseControlContracts tags did not match declared control entries');
	}
	const phaseDForm = document.createElement('form');
	for (const tag of declaredControlTags) {
		const fixture = FIXTURES[tag];
		if (fixture) phaseDForm.append(fixture.create());
	}
	const multiListbox = element(
		'violet-listbox',
		{ id: 'multi-listbox', label: 'Priorities', multiple: '' },
		[
			element('violet-option', { value: 'low' }, ['Low']),
			element('violet-option', { value: 'med' }, ['Medium']),
			element('violet-option', { value: 'high' }, ['High']),
		]
	);
	const passwordField = element('violet-text-field', {
		id: 'secret-token',
		label: 'API token',
		type: 'password',
		value: 'top-secret-123',
	});
	const emailField = element('violet-text-field', {
		id: 'contact-email',
		label: 'Contact email',
		type: 'email',
		value: '',
	});
	phaseDForm.append(multiListbox, passwordField, emailField);
	document.body.append(phaseDForm);
	await nextFrame();
	await nextFrame();

	const tagRegistry = new ControlRegistry();
	const unbindAll = bindControls(tagRegistry, phaseDForm, {
		screen: 'All Violet controls',
		command: 'controls-submit',
		stateContracts,
	});
	const tagDirect = createDirectRegistry(createControlCommands(tagRegistry));
	const tagAgent = createDirectClient(tagDirect, { actor: { kind: 'agent', id: 'phase-d-test' } });

	let tagBinding: TagBindingCheck;
	try {
		const listed = await tagAgent.call<{ controls: Control[] }>('control-list', { limit: 100 });
		if (!listed.success || !listed.data) {
			throw new Error(`Phase D control-list failed: ${listed.error?.message}`);
		}
		const controls = listed.data.controls;
		const multiCtrl = controls.find((c) => c.id === 'multi-listbox');
		const pwCtrl = controls.find((c) => c.id === 'secret-token');
		const emailCtrl = controls.find((c) => c.id === 'contact-email');

		const multiSet = await tagAgent.call('control-set', {
			values: [{ id: 'multi-listbox', value: ['low', 'High'], rev: multiCtrl?.rev }],
		});
		await nextFrame();
		const afterMultiSet = await tagAgent.call<{ controls: Control[] }>('control-list', {
			limit: 100,
		});
		const multiAfter =
			afterMultiSet.success && afterMultiSet.data
				? afterMultiSet.data.controls.find((c) => c.id === 'multi-listbox')
				: undefined;
		await tagAgent.call('control-restore', (multiSet.undoArgs ?? {}) as Record<string, unknown>);
		await nextFrame();
		const afterMultiRestore = await tagAgent.call<{ controls: Control[] }>('control-list', {
			limit: 100,
		});
		const multiRestored =
			afterMultiRestore.success && afterMultiRestore.data
				? afterMultiRestore.data.controls.find((c) => c.id === 'multi-listbox')
				: undefined;

		// Show-password toggle must never unmark secret.
		const pwSetAttempt = await tagAgent.call('control-set', {
			values: [{ id: 'secret-token', value: 'overwrite', rev: 'fake' }],
		});
		passwordField.setAttribute('type', 'text');
		await nextFrame();
		const afterPwToggle = await tagAgent.call<{ controls: Control[] }>('control-list', {
			limit: 100,
		});
		const pwAfter =
			afterPwToggle.success && afterPwToggle.data
				? afterPwToggle.data.controls.find((c) => c.id === 'secret-token')
				: undefined;

		const badEmailSet = await tagAgent.call('control-set', {
			values: [{ id: 'contact-email', value: 'not-an-email', rev: emailCtrl?.rev }],
		});

		tagBinding = {
			boundCount: controls.length,
			multiListboxKind: multiCtrl?.kind,
			multiListboxSetOk: multiSet.success,
			multiListboxReadBack: multiAfter?.value,
			multiListboxRestored: multiRestored?.value,
			passwordSecretBeforeToggle: pwCtrl?.secret === true && pwCtrl.value === undefined,
			passwordSecretAfterToggle: pwAfter?.secret === true && pwAfter.value === undefined,
			passwordSetForbidden: !pwSetAttempt.success && pwSetAttempt.error?.code === 'FORBIDDEN',
			emailFormat: emailCtrl?.format,
			emailInvalidRejected: !badEmailSet.success && badEmailSet.error?.code === 'VALIDATION_ERROR',
		};
	} finally {
		unbindAll();
		phaseDForm.remove();
	}

	return {
		contractVersion: stateContracts.version,
		contractLibrary: stateContracts.library,
		declaredControlTags,
		fixtureTags,
		checks,
		tagBinding,
	};
}

declare global {
	interface Window {
		__runStateContractsHarness?: () => Promise<HarnessResult>;
	}
}

window.__runStateContractsHarness = runHarness;
