/**
 * @fileoverview Unit tests for tag-based state-contracts loading (`parseControlContracts`),
 * `also` events, `multiple` choice custom elements, and custom-element password/format detection
 * (Controls Phase D, #2490).
 */

import { createDirectRegistry, type ZodCommandDefinition } from '@lushly-dev/afd-server';
import { describe, expect, it } from 'vitest';
import type { BindableContainer, BindableElement, BindableEvent } from '../element-binding.js';
import { bindControl, bindControls, type ControlContract } from './bind.js';
import {
	type ControlListResult,
	type ControlRestoreResult,
	type ControlSetResult,
	createControlCommands,
} from './commands.js';
import {
	isStateContractsDocument,
	parseControlContracts,
	type StateContractsDocument,
} from './contracts.js';
import type { DomElementLike } from './dom.js';
import { type ControlChangeNotice, ControlRegistry } from './registry.js';

interface MockEl extends DomElementLike, Record<string, unknown> {
	isConnected: boolean;
	type?: string;
	emit(type: string, detail?: unknown): void;
	emitted: Array<{ type: string; detail: unknown }>;
	setAttr(name: string, value: string | null): void;
}

function mockEl(
	tagName: string,
	init: Record<string, unknown> = {},
	attrs: Record<string, string> = {}
): MockEl {
	const listeners = new Map<string, Set<(event: BindableEvent) => void>>();
	const attrMap = new Map<string, string>(Object.entries(attrs));
	const emitted: Array<{ type: string; detail: unknown }> = [];
	const el: Record<string, unknown> = {
		tagName: tagName.toUpperCase(),
		isConnected: true,
		emitted,
		addEventListener(type: string, listener: (event: BindableEvent) => void) {
			const set = listeners.get(type) ?? new Set();
			set.add(listener);
			listeners.set(type, set);
		},
		removeEventListener(type: string, listener: (event: BindableEvent) => void) {
			listeners.get(type)?.delete(listener);
		},
		dispatchEvent(event: BindableEvent) {
			emitted.push({ type: event.type, detail: event.detail });
			for (const listener of [...(listeners.get(event.type) ?? [])]) {
				listener(event);
			}
			return true;
		},
		getAttribute(name: string) {
			return attrMap.get(name) ?? null;
		},
		hasAttribute(name: string) {
			return attrMap.has(name);
		},
		setAttr(name: string, value: string | null) {
			if (value === null) attrMap.delete(name);
			else attrMap.set(name, value);
		},
		emit(type: string, detail?: unknown) {
			(this as unknown as BindableElement).dispatchEvent({ type, bubbles: true, detail });
		},
	};
	Object.defineProperties(el, Object.getOwnPropertyDescriptors(init));
	return el as MockEl;
}

function mockContainer(elements: MockEl[]): BindableContainer {
	return {
		querySelectorAll(selector: string) {
			const tags = new Set(
				selector
					.split(',')
					.map((s) => s.trim().toUpperCase())
					.filter(Boolean)
			);
			return elements.filter((el) => tags.has(String(el.tagName).toUpperCase()));
		},
	};
}

const AGENT = { actor: { kind: 'agent' as const, id: 'phase-d-agent' } };

const SAMPLE_DOC: StateContractsDocument = {
	version: 1,
	library: 'sample-elements',
	components: {
		'sample-dialog': [
			{
				binds: 'view',
				property: 'open',
				event: 'open-change',
				lifecycle: true,
				reasons: ['keyboard', 'close-button'],
			},
		],
		'sample-text-field': [
			{
				binds: 'control',
				property: 'value',
				event: 'input',
				also: ['change'],
				kind: 'text',
				label: { property: 'label' },
				descriptionProperty: 'supportingText',
				errorProperty: 'displayErrorText',
				disabledProperty: 'effectiveDisabled',
				readOnlyProperty: 'readonly',
				requiredProperty: 'required',
				maxLengthProperty: 'maxLength',
			},
		],
		'sample-combobox': [
			{
				binds: 'control',
				property: 'selectedOptionValue',
				event: 'change',
				also: ['input'],
				kind: 'choice',
				label: { property: 'label' },
				choices: { selector: 'sample-option', labelProperty: 'labelText' },
				personMethods: ['selectValue'],
			},
			{
				binds: 'view',
				property: 'value',
				event: 'input',
				also: ['change'],
			},
		],
		'sample-listbox': [
			{
				binds: 'control',
				property: 'value',
				event: 'change',
				also: ['input'],
				kind: 'choice',
				label: { property: 'label' },
				choices: { selector: 'sample-option', labelProperty: 'labelText' },
			},
		],
	},
};

describe('parseControlContracts', () => {
	it('extracts only binds:control entries, skips view entries, strips binds/personMethods, and keeps also', () => {
		expect(isStateContractsDocument(SAMPLE_DOC)).toBe(true);
		expect(isStateContractsDocument({ version: 1, components: {} })).toBe(false);
		expect(isStateContractsDocument({ version: 1, library: '   ', components: {} })).toBe(false);
		expect(isStateContractsDocument({ version: '1', library: 'x', components: {} })).toBe(false);
		expect(isStateContractsDocument(null)).toBe(false);
		const parsed = parseControlContracts(SAMPLE_DOC);

		expect(Object.keys(parsed).sort()).toEqual([
			'sample-combobox',
			'sample-listbox',
			'sample-text-field',
		]);
		expect(parsed['sample-dialog']).toBeUndefined();
		expect(parsed['sample-text-field']).toEqual({
			kind: 'text',
			property: 'value',
			event: 'input',
			also: ['change'],
			label: { property: 'label' },
			descriptionProperty: 'supportingText',
			errorProperty: 'displayErrorText',
			disabledProperty: 'effectiveDisabled',
			readOnlyProperty: 'readonly',
			requiredProperty: 'required',
			maxLengthProperty: 'maxLength',
		});
		expect(parsed['sample-combobox']).toEqual({
			kind: 'choice',
			property: 'selectedOptionValue',
			event: 'change',
			also: ['input'],
			label: { property: 'label' },
			choices: { selector: 'sample-option', labelProperty: 'labelText' },
		});
		expect('binds' in (parsed['sample-combobox'] ?? {})).toBe(false);
		expect('personMethods' in (parsed['sample-combobox'] ?? {})).toBe(false);
	});

	it('merges arrays of documents and manual overrides with later entries winning', () => {
		const override: Record<string, ControlContract> = {
			'SAMPLE-TEXT-FIELD': { kind: 'text', property: 'value', event: 'change', secret: true },
			'custom-toggle': { kind: 'boolean', property: 'checked', event: 'change' },
		};
		const merged = parseControlContracts([SAMPLE_DOC, override]);
		expect(merged['sample-text-field']?.secret).toBe(true);
		expect(merged['sample-text-field']?.event).toBe('change');
		expect(merged['custom-toggle']).toEqual({
			kind: 'boolean',
			property: 'checked',
			event: 'change',
		});
		expect(merged['sample-listbox']?.kind).toBe('choice');
	});

	it('rejects unsupported versions, duplicate control entries, secret in document, and invalid tags/fields', () => {
		expect(() => parseControlContracts({ version: 2, library: 'x', components: {} })).toThrow(
			/Unsupported state-contracts version: 2/
		);

		expect(() => parseControlContracts({ version: 1, library: '', components: {} })).toThrow(
			/library/
		);

		expect(() =>
			parseControlContracts({
				version: 1,
				library: 'x',
				components: null as unknown as Record<string, []>,
			})
		).toThrow(/components/);

		expect(() =>
			parseControlContracts({
				version: 1,
				library: 'x',
				components: {
					'bad-dup': [
						{ binds: 'control', property: 'a', event: 'change', kind: 'text' },
						{ binds: 'control', property: 'b', event: 'change', kind: 'text' },
					],
				},
			})
		).toThrow(/more than one "control" entry/);

		expect(() =>
			parseControlContracts({
				version: 1,
				library: 'x',
				components: {
					'bad-secret': [
						{
							binds: 'control',
							property: 'value',
							event: 'input',
							kind: 'text',
							secret: true,
						} as never,
					],
				},
			})
		).toThrow(/"secret" is not allowed/);

		expect(() =>
			parseControlContracts({
				version: 1,
				library: 'x',
				components: {
					input: [{ binds: 'control', property: 'value', event: 'input', kind: 'text' }],
				},
			})
		).toThrow(/Invalid custom-element tag/);

		expect(() =>
			parseControlContracts({
				version: 1,
				library: 'x',
				components: {
					'my-el, *': [{ binds: 'control', property: 'value', event: 'input', kind: 'text' }],
				},
			})
		).toThrow(/Invalid custom-element tag/);

		expect(() =>
			parseControlContracts({
				version: 1,
				library: 'x',
				components: {
					'my-el': [{ binds: 'control', property: 'value', event: 'input', kind: 'text' }],
					'MY-EL': [{ binds: 'control', property: 'value', event: 'change', kind: 'text' }],
				},
			})
		).toThrow(/duplicate tag/);

		expect(() =>
			parseControlContracts({
				version: 1,
				library: 'x',
				components: {
					'bad-binds': [{ binds: 'unknown', property: 'value', event: 'input' }],
				},
			})
		).toThrow(/invalid binds/);
	});
});

describe('tag-based bindControls with state-contracts document', () => {
	it('binds custom elements by tag directly from a state-contracts document and handles also events', async () => {
		const field = mockEl('sample-text-field', {
			name: 'project',
			label: 'Project name',
			value: 'Apollo',
			supportingText: '',
			displayErrorText: '',
			effectiveDisabled: false,
			readonly: false,
			required: true,
			maxLength: 80,
		});
		const registry = new ControlRegistry();
		const notices: ControlChangeNotice[] = [];
		registry.onChange((notice) => notices.push(notice));

		const unbind = bindControls(registry, mockContainer([field]), {
			screen: 'Project settings',
			command: 'settings-save',
			stateContracts: SAMPLE_DOC,
		});
		const direct = createDirectRegistry(
			createControlCommands(registry) as unknown as ZodCommandDefinition[]
		);

		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		expect(list.success).toBe(true);
		expect(list.data?.controls).toHaveLength(1);
		expect(list.data?.controls[0]).toMatchObject({
			id: 'project',
			kind: 'text',
			label: 'Project name',
			value: 'Apollo',
			required: true,
			maxLength: 80,
		});

		// Writing via control-set dispatches both `input` and `change` (ordered input -> change).
		field.emitted.length = 0;
		const setRes = await direct.execute<ControlSetResult>(
			'control-set',
			{ values: [{ id: 'project', value: 'Atlas', rev: list.data?.controls[0]?.rev }] },
			AGENT
		);
		expect(setRes.success).toBe(true);
		expect(field.value).toBe('Atlas');
		expect(field.emitted.map((e) => e.type)).toEqual(['input', 'change']);
		expect(field.emitted[0]?.detail).toEqual({ value: 'Atlas' });
		expect(field.emitted[1]?.detail).toEqual({ value: 'Atlas' });
		expect(notices).toHaveLength(1);
		expect(notices[0]?.source).toBe('set');

		// Person edit announcing only the `also` event (`change`) still notifies once and bumps rev.
		field.value = 'Hermes';
		field.emit('change', { value: 'Hermes' });
		expect(notices).toHaveLength(2);
		expect(notices[1]).toMatchObject({
			id: 'project',
			value: 'Hermes',
			previous: 'Atlas',
			source: 'control',
		});

		// Companion `input` + `change` for one person action emits only one notice.
		field.value = 'Zeus';
		field.emit('input', { value: 'Zeus' });
		field.emit('change', { value: 'Zeus' });
		expect(notices).toHaveLength(3);
		expect(notices[2]?.value).toBe('Zeus');

		unbind();
	});

	it('binds a choice custom element with multiple=true as kind:choices on selectedValues', async () => {
		const options = [
			mockEl('sample-option', { value: 'mcp', labelText: 'MCP' }),
			mockEl('sample-option', { value: 'cli', labelText: 'CLI' }),
			mockEl('sample-option', { value: 'ui', labelText: 'UI' }),
		];
		const listbox = mockEl('sample-listbox', {
			name: 'topics',
			label: 'Topics',
			multiple: true,
			value: 'mcp',
			selectedValues: ['mcp'],
			querySelectorAll(sel: string) {
				return sel === 'sample-option' ? options : [];
			},
		});

		const registry = new ControlRegistry();
		const unbind = bindControls(registry, mockContainer([listbox]), { stateContracts: SAMPLE_DOC });
		const direct = createDirectRegistry(
			createControlCommands(registry) as unknown as ZodCommandDefinition[]
		);

		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		expect(list.data?.controls[0]).toMatchObject({
			id: 'topics',
			kind: 'choices',
			label: 'Topics',
			value: ['mcp'],
			choices: [
				{ value: 'mcp', label: 'MCP' },
				{ value: 'cli', label: 'CLI' },
				{ value: 'ui', label: 'UI' },
			],
		});

		listbox.emitted.length = 0;
		const setRes = await direct.execute<ControlSetResult>(
			'control-set',
			{ values: [{ id: 'topics', value: ['cli', 'UI'], rev: list.data?.controls[0]?.rev }] },
			AGENT
		);
		expect(setRes.success).toBe(true);
		expect(listbox.selectedValues).toEqual(['cli', 'ui']);
		expect(listbox.emitted.map((e) => e.type)).toEqual(['input', 'change']);
		expect(listbox.emitted[1]?.detail).toEqual({ value: 'cli', selectedValues: ['cli', 'ui'] });

		const restoreRes = await direct.execute<ControlRestoreResult>(
			'control-restore',
			setRes.undoArgs as Record<string, unknown>,
			AGENT
		);
		expect(restoreRes.success).toBe(true);
		expect(listbox.selectedValues).toEqual(['mcp']);

		unbind();
	});

	it('latches secret for custom elements with type="password" and infers email format from type="email"', async () => {
		const password = mockEl(
			'sample-text-field',
			{
				name: 'api-token',
				label: 'API token',
				type: 'password',
				value: 'sk-live-secret',
				supportingText: '',
				displayErrorText: '',
				effectiveDisabled: false,
				readonly: false,
				required: true,
				maxLength: 100,
			},
			{ type: 'password' }
		);
		const email = mockEl(
			'sample-text-field',
			{
				name: 'contact',
				label: 'Contact email',
				type: 'email',
				value: '',
				supportingText: '',
				displayErrorText: '',
				effectiveDisabled: false,
				readonly: false,
				required: false,
				maxLength: 100,
			},
			{ type: 'email' }
		);

		const registry = new ControlRegistry();
		const unbind = bindControls(registry, mockContainer([password, email]), {
			stateContracts: SAMPLE_DOC,
		});
		const direct = createDirectRegistry(
			createControlCommands(registry) as unknown as ZodCommandDefinition[]
		);

		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		const pw = list.data?.controls.find((c) => c.id === 'api-token');
		const em = list.data?.controls.find((c) => c.id === 'contact');

		expect(pw).toEqual({
			id: 'api-token',
			kind: 'text',
			label: 'API token',
			required: true,
			secret: true,
			maxLength: 100,
		});
		expect(em?.format).toBe('email');

		// Show-password toggle must never unmark a custom password element.
		password.type = 'text';
		password.setAttr('type', 'text');
		const afterToggle = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		const pwAfter = afterToggle.data?.controls.find((c) => c.id === 'api-token');
		expect(pwAfter?.secret).toBe(true);
		expect(pwAfter?.value).toBeUndefined();

		// Invalid email refused by format check inferred from type="email".
		const badEmail = await direct.execute<ControlSetResult>(
			'control-set',
			{ values: [{ id: 'contact', value: 'not-an-email', rev: em?.rev }] },
			AGENT
		);
		expect(badEmail.success).toBe(false);
		expect(badEmail.error?.code).toBe('VALIDATION_ERROR');

		// Non-reflecting custom elements that keep type="text" / autocomplete="off" attributes
		// while their JS property is set to password / current-password must still latch as secret.
		const commonProps = {
			supportingText: '',
			displayErrorText: '',
			effectiveDisabled: false,
			readonly: false,
			required: false,
			maxLength: 100,
		};
		const propPassword = mockEl(
			'sample-text-field',
			{
				...commonProps,
				name: 'prop-secret',
				label: 'Prop secret',
				type: 'password',
				value: 'hidden-by-prop',
			},
			{ type: 'text' }
		);
		const propAutocomplete = mockEl(
			'sample-text-field',
			{
				...commonProps,
				name: 'prop-otp',
				label: 'Prop OTP',
				autocomplete: 'one-time-code',
				value: '123456',
			},
			{ autocomplete: 'off' }
		);
		const propRegistry = new ControlRegistry();
		const unbindProp = bindControls(propRegistry, mockContainer([propPassword, propAutocomplete]), {
			stateContracts: SAMPLE_DOC,
		});
		const propDirect = createDirectRegistry(
			createControlCommands(propRegistry) as unknown as ZodCommandDefinition[]
		);
		const propList = await propDirect.execute<ControlListResult>('control-list', {}, AGENT);
		expect(propList.data?.controls.find((c) => c.id === 'prop-secret')).toMatchObject({
			id: 'prop-secret',
			secret: true,
		});
		expect(propList.data?.controls.find((c) => c.id === 'prop-secret')?.value).toBeUndefined();
		expect(propList.data?.controls.find((c) => c.id === 'prop-otp')).toMatchObject({
			id: 'prop-otp',
			secret: true,
		});
		expect(propList.data?.controls.find((c) => c.id === 'prop-otp')?.value).toBeUndefined();
		unbindProp();

		unbind();
	});

	it('validates contract.also against declared events at bind time', () => {
		const el = mockEl('strict-el', {
			id: 'strict',
			value: 'a',
			label: 'Strict',
			events: ['change'],
		});
		const registry = new ControlRegistry();
		expect(() =>
			bindControl(registry, el, {
				contract: { kind: 'text', property: 'value', event: 'change', also: ['bogus'] },
			})
		).toThrow(/does not declare event "bogus"/);
	});

	it('lets explicit contracts override entries loaded from stateContracts in bindControls', async () => {
		const field = mockEl('sample-text-field', {
			name: 'api-key',
			label: 'API key',
			value: 'live-key',
			supportingText: '',
			displayErrorText: '',
			effectiveDisabled: false,
			readonly: false,
			required: false,
			maxLength: 64,
		});
		const registry = new ControlRegistry();
		const unbind = bindControls(registry, mockContainer([field]), {
			stateContracts: SAMPLE_DOC,
			contracts: {
				'sample-text-field': {
					kind: 'text',
					property: 'value',
					event: 'input',
					label: { property: 'label' },
					secret: true,
				},
			},
		});
		const direct = createDirectRegistry(
			createControlCommands(registry) as unknown as ZodCommandDefinition[]
		);
		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		expect(list.data?.controls[0]).toMatchObject({ id: 'api-key', secret: true });
		expect(list.data?.controls[0]?.value).toBeUndefined();
		unbind();
	});
});
