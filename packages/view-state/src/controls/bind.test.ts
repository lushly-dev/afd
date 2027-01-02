/**
 * @fileoverview Unit tests for Controls Phase B: `ControlRegistry.onChange`, `notify`, finite
 * number validation, `bindControl`, and `bindControls`.
 */

import { createDirectRegistry, type ZodCommandDefinition } from '@lushly-dev/afd-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BindableContainer, BindableElement, BindableEvent } from '../element-binding.js';
import { bindControl, bindControls, type ControlContract, type SkippedControl } from './bind.js';
import {
	type ControlListResult,
	type ControlRestoreResult,
	type ControlSetResult,
	createControlCommands,
} from './commands.js';
import type { DomElementLike } from './dom.js';
import { type ControlChangeNotice, ControlRegistry } from './registry.js';
import type { ControlState } from './types.js';

interface MockDomElement extends DomElementLike, Record<string, unknown> {
	isConnected: boolean;
	type?: string;
	labels?: ArrayLike<DomElementLike> | null;
	emit(type: string, detail?: unknown): void;
	listenerCount(type: string): number;
	setAttr(name: string, value: string | null): void;
}

function mockElement(
	tagName: string,
	init: Record<string, unknown> = {},
	attrs: Record<string, string> = {}
): MockDomElement {
	const listeners = new Map<string, Set<(event: BindableEvent) => void>>();
	const attrMap = new Map<string, string>(Object.entries(attrs));
	const el: Record<string, unknown> = {
		tagName: tagName.toUpperCase(),
		isConnected: true,
		addEventListener(type: string, listener: (event: BindableEvent) => void) {
			const set = listeners.get(type) ?? new Set();
			set.add(listener);
			listeners.set(type, set);
		},
		removeEventListener(type: string, listener: (event: BindableEvent) => void) {
			listeners.get(type)?.delete(listener);
		},
		dispatchEvent(event: BindableEvent) {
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
		listenerCount(type: string) {
			return listeners.get(type)?.size ?? 0;
		},
	};
	Object.defineProperties(el, Object.getOwnPropertyDescriptors(init));
	return el as MockDomElement;
}

function mockContainer(elements: MockDomElement[]): BindableContainer {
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

function directOf(registry: ControlRegistry) {
	return createDirectRegistry(createControlCommands(registry) as ZodCommandDefinition[]);
}

const AGENT = { actor: { kind: 'agent' as const, id: 'agent-1', label: 'Helper' } };
const HUMAN = { actor: { kind: 'human' as const, id: 'person-1' } };

afterEach(() => {
	vi.restoreAllMocks();
});

describe('ControlRegistry.onChange and notify', () => {
	it('emits notices for control-set, control-restore, and direct changes with actor, rev and source', async () => {
		let tokens = 0;
		const registry = new ControlRegistry({ token: () => `t${++tokens}` });
		const input = mockElement(
			'input',
			{ type: 'text', name: 'name', value: 'Initial' },
			{ 'aria-label': 'Full name' }
		);
		const unbind = bindControl(registry, input);
		const direct = directOf(registry);

		const notices: ControlChangeNotice[] = [];
		const off = registry.onChange((notice) => notices.push(notice));

		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		const rev1 = list.data?.controls[0]?.rev as string;

		const set = await direct.execute<ControlSetResult>(
			'control-set',
			{ values: [{ id: 'name', value: 'Ada', rev: rev1 }] },
			AGENT
		);
		expect(set.success).toBe(true);
		const rev2 = set.data?.changed[0]?.rev as string;

		// Restore called by an agent carries source: 'restore' so the UI knows to clear the fill highlight.
		const restored = await direct.execute<ControlRestoreResult>(
			'control-restore',
			{ controls: [{ id: 'name', rev: rev2 }] },
			AGENT
		);
		expect(restored.success).toBe(true);
		const rev3 = restored.data?.restored[0]?.rev as string;

		// A person typing emits source: 'control' with actor: { kind: 'human' }.
		input.value = 'Grace';
		input.emit('input');
		const afterHuman = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		const rev4 = afterHuman.data?.controls[0]?.rev as string;

		// A trailing change event with the same value emits no duplicate notice.
		input.emit('change');

		expect(notices).toEqual([
			{
				id: 'name',
				value: 'Ada',
				previous: 'Initial',
				rev: rev2,
				actor: { kind: 'agent', id: 'agent-1', label: 'Helper' },
				source: 'set',
			},
			{
				id: 'name',
				value: 'Initial',
				previous: 'Ada',
				rev: rev3,
				actor: { kind: 'agent', id: 'agent-1', label: 'Helper' },
				source: 'restore',
			},
			{
				id: 'name',
				value: 'Grace',
				previous: 'Initial',
				rev: rev4,
				actor: { kind: 'human' },
				source: 'control',
			},
		]);

		// Human calling control-restore carries the human actor too.
		const set2 = await direct.execute<ControlSetResult>(
			'control-set',
			{ values: [{ id: 'name', value: 'Linus', rev: rev4 }] },
			AGENT
		);
		await direct.execute<ControlRestoreResult>(
			'control-restore',
			{ controls: [{ id: 'name', rev: set2.data?.changed[0]?.rev as string }] },
			HUMAN
		);
		expect(notices[notices.length - 1]).toMatchObject({
			id: 'name',
			value: 'Grace',
			previous: 'Linus',
			actor: { kind: 'human', id: 'person-1' },
			source: 'restore',
		});

		off();
		input.value = 'After off';
		input.emit('input');
		expect(notices).toHaveLength(5);

		unbind();
	});

	it('emits notices for affected controls whose value changed, never on rollback, and never for secrets', async () => {
		const registry = new ControlRegistry();
		const notices: ControlChangeNotice[] = [];
		registry.onChange((notice) => notices.push(notice));

		const state: Record<string, ControlState> = {
			session: {
				kind: 'choice',
				label: 'Session',
				value: 'morning',
				choices: [
					{ value: 'morning', label: 'Morning' },
					{ value: 'evening', label: 'Evening' },
				],
			},
			seats: { kind: 'number', label: 'Seats', value: 4, min: 1, max: 4 },
			pin: { kind: 'text', label: 'PIN', value: '1234', secret: true },
			fail: { kind: 'text', label: 'Fail', value: 'ok' },
		};
		for (const id of Object.keys(state)) {
			registry.register(id, {
				read: () => ({ ...(state[id] as ControlState) }),
				write(value) {
					if (id === 'fail') throw new Error('disk full');
					(state[id] as ControlState).value = value;
					if (id === 'session') {
						(state.seats as ControlState).value = value === 'evening' ? 2 : 4;
					}
				},
			});
		}

		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		const revOf = (id: string) => list.data?.controls.find((c) => c.id === id)?.rev as string;

		// Rolled-back control-set emits zero notices.
		const failed = await direct.execute(
			'control-set',
			{
				values: [
					{ id: 'session', value: 'evening', rev: revOf('session') },
					{ id: 'fail', value: 'boom', rev: revOf('fail') },
				],
			},
			AGENT
		);
		expect(failed.success).toBe(false);
		expect(notices).toEqual([]);

		// Secret direct changes emit zero notices.
		(state.pin as ControlState).value = '9999';
		registry.notify('pin');
		expect(notices).toEqual([]);

		// Successful set emits for both the written control and the affected control whose value moved.
		const ok = await direct.execute<ControlSetResult>(
			'control-set',
			{ values: [{ id: 'session', value: 'evening', rev: revOf('session') }] },
			AGENT
		);
		expect(ok.success).toBe(true);
		expect(
			notices.map((n) => ({ id: n.id, previous: n.previous, value: n.value, source: n.source }))
		).toEqual([
			{ id: 'session', previous: 'morning', value: 'evening', source: 'set' },
			{ id: 'seats', previous: 4, value: 2, source: 'set' },
		]);
	});

	it('isolates listener mutations and throwing listeners', async () => {
		const registry = new ControlRegistry();
		const diet: ControlState = {
			kind: 'choices',
			label: 'Diet',
			value: ['vegan'],
			choices: [
				{ value: 'vegan', label: 'Vegan' },
				{ value: 'halal', label: 'Halal' },
			],
		};
		registry.register('diet', {
			read: () => ({ ...diet, value: [...(diet.value as string[])] }),
			write(v) {
				diet.value = v;
			},
		});
		const seen: ControlChangeNotice[] = [];
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		registry.onChange((notice) => {
			(notice.value as string[]).push('corrupted');
			if (notice.actor) notice.actor.id = 'mutated';
			throw new Error('listener exploded');
		});
		registry.onChange((notice) => seen.push(notice));

		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		const res = await direct.execute<ControlSetResult>(
			'control-set',
			{ values: [{ id: 'diet', value: ['halal'], rev: list.data?.controls[0]?.rev as string }] },
			AGENT
		);
		expect(res.success).toBe(true);
		expect(consoleError).toHaveBeenCalledTimes(1);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.value).toEqual(['halal']);
		expect(seen[0]?.actor?.id).toBe('agent-1');
	});
});

describe('finite numbers and empty number inputs', () => {
	it.each([
		['value: NaN', { value: Number.NaN }, 'value is not text, a number'],
		['value: Infinity', { value: Number.POSITIVE_INFINITY }, 'value is not text, a number'],
		['value: -Infinity', { value: Number.NEGATIVE_INFINITY }, 'value is not text, a number'],
		['min: NaN', { min: Number.NaN }, 'min is not a number'],
		['max: Infinity', { max: Number.POSITIVE_INFINITY }, 'max is not a number'],
		[
			'maxLength: Infinity',
			{ kind: 'text' as const, value: '', maxLength: Number.POSITIVE_INFINITY },
			'maxLength is not a number',
		],
	])('rejects non-finite %s as INTERNAL_ERROR', async (_name, patch, pattern) => {
		const registry = new ControlRegistry();
		registry.register('n', {
			read: () => ({ kind: 'number', label: 'Seats', value: 1, ...patch }) as ControlState,
			write: () => {},
		});
		const direct = directOf(registry);
		const res = await direct.execute('control-list', {}, AGENT);
		expect(res.success).toBe(false);
		expect(res.error?.code).toBe('INTERNAL_ERROR');
		expect(res.error?.message).toMatch(pattern);
	});

	it('reads an empty native number input as "", reports it in missing when required, writes numbers, and restores to ""', async () => {
		const registry = new ControlRegistry();
		const num = mockElement(
			'input',
			{
				type: 'number',
				name: 'seats',
				value: '',
				get valueAsNumber() {
					return this.value === '' ? Number.NaN : Number(this.value);
				},
				required: true,
			},
			{ 'aria-label': 'Seats', min: '1', max: '4' }
		);
		const unbind = bindControl(registry, num);
		const direct = directOf(registry);

		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		expect(list.success).toBe(true);
		expect(list.data?.controls[0]).toMatchObject({
			id: 'seats',
			kind: 'number',
			value: '',
			min: 1,
			max: 4,
			required: true,
		});

		const rev1 = list.data?.controls[0]?.rev as string;
		const set = await direct.execute<ControlSetResult>(
			'control-set',
			{ values: [{ id: 'seats', value: 3, rev: rev1 }] },
			AGENT
		);
		expect(set.success).toBe(true);
		expect(num.value).toBe('3');
		expect(set.data?.changed[0]).toMatchObject({ id: 'seats', value: 3, previous: '' });
		expect(set.data?.missing).toEqual([]);

		// Restore puts the empty number input back to ''.
		const restored = await direct.execute<ControlRestoreResult>(
			'control-restore',
			set.undoArgs as Record<string, unknown>,
			HUMAN
		);
		expect(restored.success).toBe(true);
		expect(num.value).toBe('');
		expect(restored.data?.restored[0]).toMatchObject({ id: 'seats', value: '' });
		expect(restored.data?.missing).toEqual(['seats']);

		unbind();
	});
});

describe('bindControl and bindControls', () => {
	it('fails at bind time when a custom element contract names a missing/read-only property or undeclared event', () => {
		const registry = new ControlRegistry();
		const custom = mockElement(
			'my-picker',
			{ value: 'a', observedEvents: ['pick'] },
			{ 'aria-label': 'Picker' }
		);
		Object.defineProperty(custom, 'readonlyVal', { get: () => 'a', enumerable: true });

		expect(() =>
			bindControl(registry, custom, {
				id: 'p',
				contract: { kind: 'text', property: 'nope', event: 'pick' },
			})
		).toThrow(/does not have property "nope"/);

		expect(() =>
			bindControl(registry, custom, {
				id: 'p',
				contract: { kind: 'text', property: 'readonlyVal', event: 'pick' },
			})
		).toThrow(/not writable/);

		expect(() =>
			bindControl(registry, custom, {
				id: 'p',
				contract: { kind: 'text', property: 'value', event: 'change' },
			})
		).toThrow(/does not declare event "change"/);

		expect(() =>
			bindControl(registry, custom, {
				id: 'p',
				contract: { kind: 'text', property: 'value', event: 'pick', errorProperty: 'missingErr' },
			})
		).toThrow(/does not have property "missingErr"/);

		// Valid contract binds and works.
		const unbind = bindControl(registry, custom, {
			id: 'p',
			contract: { kind: 'text', property: 'value', event: 'pick' },
		});
		expect(registry.has('p')).toBe(true);

		// Binding a duplicate id fails without unregistering the existing control.
		const second = mockElement(
			'my-picker',
			{ value: 'b', observedEvents: ['pick'] },
			{ 'aria-label': 'Picker 2' }
		);
		expect(() =>
			bindControl(registry, second, {
				id: 'p',
				contract: { kind: 'text', property: 'value', event: 'pick' },
			})
		).toThrow(/already registered as "p"/);
		expect(registry.has('p')).toBe(true);
		expect(second.listenerCount('pick')).toBe(0);

		unbind();
	});

	it('never allows unmarking a password or secret autocomplete input', async () => {
		const registry = new ControlRegistry();
		const pw = mockElement(
			'input',
			{ type: 'password', name: 'pw', value: 's3cr3t' },
			{ 'aria-label': 'Password' }
		);
		const otp = mockElement(
			'input',
			{ type: 'text', name: 'otp', value: '123456' },
			{ 'aria-label': 'Code', autocomplete: 'one-time-code' }
		);
		const card = mockElement(
			'input',
			{ type: 'text', name: 'card', value: '4111' },
			{ 'aria-label': 'Card', autocomplete: 'billing cc-number' }
		);

		const u1 = bindControl(registry, pw, { secret: false });
		const u2 = bindControl(registry, otp, { secret: false });
		const u3 = bindControl(registry, card, { secret: false });

		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		expect(list.data?.controls).toEqual([
			{ id: 'pw', kind: 'text', label: 'Password', secret: true },
			{ id: 'otp', kind: 'text', label: 'Code', secret: true },
			{ id: 'card', kind: 'text', label: 'Card', secret: true },
		]);

		u1();
		u2();
		u3();
	});

	it('skips controls with no id, no label, or duplicate id in bindControls and warns in dev', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const registry = new ControlRegistry();
		const skipped: SkippedControl[] = [];

		const good = mockElement(
			'input',
			{ type: 'text', name: 'email', value: '' },
			{ 'aria-label': 'Email' }
		);
		const noId = mockElement('input', { type: 'text', value: '' }, { 'aria-label': 'Nameless' });
		const noLabel = mockElement('input', { type: 'text', name: 'unlabeled', value: '' });
		const dup = mockElement(
			'input',
			{ type: 'text', name: 'email', value: '' },
			{ 'aria-label': 'Email 2' }
		);
		const hiddenInput = mockElement('input', { type: 'hidden', name: 'csrf', value: 'tok' });
		const fileInput = mockElement(
			'input',
			{ type: 'file', name: 'avatar' },
			{ 'aria-label': 'Avatar' }
		);
		const submitBtn = mockElement('input', { type: 'submit', name: 'go', value: 'Save' });

		const unbind = bindControls(
			registry,
			mockContainer([good, noId, noLabel, dup, hiddenInput, fileInput, submitBtn]),
			{
				screen: 'Signup',
				command: 'user-create',
				group: 'Account',
				onSkip: (s) => skipped.push(s),
			}
		);

		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		expect(list.data).toMatchObject({
			screen: 'Signup',
			command: 'user-create',
			total: 1,
		});
		expect(list.data?.controls.map((c) => c.id)).toEqual(['email']);
		expect(list.data?.controls[0]?.group).toBe('Account');
		expect(skipped.map((s) => ({ id: s.id, reason: s.reason }))).toEqual([
			{ id: undefined, reason: 'no-id' },
			{ id: 'unlabeled', reason: 'no-label' },
			{ id: 'email', reason: 'duplicate-id' },
		]);
		expect(warn).toHaveBeenCalledTimes(3);

		// Disconnecting the bound element unbinds it before the next command runs.
		good.isConnected = false;
		const afterRemove = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		expect(afterRemove.data?.total).toBe(0);
		expect(good.listenerCount('input')).toBe(0);

		unbind();
	});

	it('refuses non-bindable input types in bindControl', () => {
		const registry = new ControlRegistry();
		const file = mockElement('input', { type: 'file', name: 'doc' }, { 'aria-label': 'Doc' });
		const submit = mockElement('input', { type: 'submit', name: 'save' }, { 'aria-label': 'Save' });
		expect(() => bindControl(registry, file)).toThrow(/cannot be bound/);
		expect(() => bindControl(registry, submit)).toThrow(/cannot be bound/);
	});

	it('handles custom element contracts with slot labels and property/selector choices', async () => {
		const registry = new ControlRegistry();
		const picker = mockElement('workshop-select', {
			value: 'a',
			textContent: '  Workshop track  ',
			items: [
				{ id: 'a', title: 'Alpha' },
				{ id: 'b', title: 'Beta' },
				{ id: 'c', title: 'Disabled', disabled: true },
			],
		});
		const contract: ControlContract = {
			kind: 'choice',
			property: 'value',
			event: 'change',
			label: 'slot',
			choices: { property: 'items', valueKey: 'id', labelKey: 'title' },
		};
		const unbind = bindControl(registry, picker, { id: 'track', contract });
		const direct = directOf(registry);

		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		expect(list.data?.controls[0]).toMatchObject({
			id: 'track',
			kind: 'choice',
			label: 'Workshop track',
			value: 'a',
			choices: [
				{ value: 'a', label: 'Alpha' },
				{ value: 'b', label: 'Beta' },
			],
		});

		const rev = list.data?.controls[0]?.rev as string;
		const set = await direct.execute<ControlSetResult>(
			'control-set',
			{ values: [{ id: 'track', value: 'Beta', rev }] },
			AGENT
		);
		expect(set.success).toBe(true);
		expect(picker.value).toBe('b');

		unbind();
	});

	it('covers select, multi-select, checkbox, checkbox group, radio group, textarea, formats, labels, descriptions, errors and visibility', async () => {
		const byIdMap = new Map<string, MockDomElement>();
		const doc = { getElementById: (id: string) => byIdMap.get(id) ?? null };

		const helpSpan = mockElement('span', { textContent: '  Helpful hint  ' });
		const errSpan = mockElement('span', { textContent: '  Bad value  ' });
		const ariaLabelSpan = mockElement('span', { textContent: '  Promo code  ' });
		byIdMap.set('help-1', helpSpan);
		byIdMap.set('err-1', errSpan);
		byIdMap.set('lbl-1', ariaLabelSpan);

		// Wrapping <label> containing a <select> should NOT include <option> text in its label.
		const optA = {
			value: 'a',
			label: 'Alpha',
			textContent: 'Alpha',
			disabled: false,
			selected: true,
		};
		const optB = {
			value: 'b',
			label: '',
			textContent: '  Beta  ',
			disabled: false,
			selected: false,
		};
		const optDis = {
			value: 'c',
			label: 'Disabled',
			textContent: 'Disabled',
			disabled: true,
			selected: false,
		};
		const select = mockElement('select', {
			name: 'single',
			value: 'a',
			multiple: false,
			options: [optA, optB, optDis],
			ownerDocument: doc,
		});
		const wrappingLabel = mockElement('label', {
			childNodes: [{ nodeType: 3, textContent: '  Pick one  ' }, select],
		});
		select.labels = [wrappingLabel];

		const multiOpt1 = { value: 'x', label: 'X', selected: true };
		const multiOpt2 = { value: 'y', label: 'Y', selected: false };
		const multi = mockElement(
			'select',
			{ name: 'multi', multiple: true, options: [multiOpt1, multiOpt2], ownerDocument: doc },
			{ 'aria-label': 'Multi' }
		);

		const agree = mockElement(
			'input',
			{ type: 'checkbox', name: 'agree', checked: false, ownerDocument: doc },
			{ 'aria-label': 'Agree' }
		);

		const promo = mockElement(
			'input',
			{
				type: 'text',
				id: 'promo',
				value: '',
				maxLength: 10,
				ownerDocument: doc,
				validity: { valid: false, customError: true, valueMissing: false },
				validationMessage: 'Custom error',
			},
			{
				'aria-labelledby': 'lbl-1',
				'aria-describedby': 'help-1 err-1',
				'aria-errormessage': 'err-1',
				'aria-invalid': 'true',
			}
		);

		const customValidOnly = mockElement(
			'textarea',
			{
				name: 'bio',
				value: 'hi',
				ownerDocument: doc,
				validity: { valid: false, customError: true, valueMissing: false },
				validationMessage: 'Too short',
			},
			{ 'aria-label': 'Bio', maxlength: '50' }
		);

		const email = mockElement(
			'input',
			{ type: 'email', name: 'email', value: '', ownerDocument: doc },
			{ 'aria-label': 'Email' }
		);

		// Radio group inside <fieldset><legend>
		const legend = mockElement('legend', { textContent: '  Session  ' });
		const fieldset = mockElement('fieldset', {
			querySelector: (sel: string) => (sel === 'legend' ? legend : null),
		});
		const r1 = mockElement(
			'input',
			{ type: 'radio', name: 'session', value: 'am', checked: true, parentElement: fieldset },
			{ 'aria-label': 'Morning' }
		);
		const r2 = mockElement(
			'input',
			{ type: 'radio', name: 'session', value: 'pm', checked: false, parentElement: fieldset },
			{ 'aria-label': 'Afternoon' }
		);

		// Checkbox group inside role="group"
		const groupDiv = mockElement(
			'div',
			{ ownerDocument: doc },
			{ role: 'group', 'aria-label': 'Dietary' }
		);
		const c1 = mockElement(
			'input',
			{ type: 'checkbox', name: 'diet', value: 'vegan', checked: false, parentElement: groupDiv },
			{ 'aria-label': 'Vegan' }
		);
		const c2 = mockElement(
			'input',
			{ type: 'checkbox', name: 'diet', value: 'halal', checked: true, parentElement: groupDiv },
			{ 'aria-label': 'Halal' }
		);

		// Hidden inside closed <details>, inert ancestor, disabled via :disabled, readOnly via aria-readonly
		const closedDetails = mockElement('details', { open: false });
		const inDetails = mockElement(
			'input',
			{ type: 'text', name: 'in-details', value: '', parentElement: closedDetails },
			{ 'aria-label': 'In details' }
		);
		const inertParent = mockElement('div', { inert: true });
		const inInert = mockElement(
			'input',
			{
				type: 'text',
				name: 'in-inert',
				value: '',
				parentElement: inertParent,
				matches: (sel: string) => sel === ':disabled',
			},
			{ 'aria-label': 'In inert', 'aria-readonly': 'true', 'aria-required': 'true' }
		);
		const styleHidden = mockElement(
			'input',
			{
				type: 'text',
				name: 'style-hidden',
				value: '',
				style: { display: 'none' },
			},
			{ 'aria-label': 'Style hidden' }
		);

		const registry = new ControlRegistry();
		const unbind = bindControls(
			registry,
			mockContainer([
				select,
				multi,
				agree,
				promo,
				customValidOnly,
				email,
				r1,
				r2,
				c1,
				c2,
				inDetails,
				inInert,
				styleHidden,
			]),
			{ group: (el) => ((el as MockDomElement).name === 'email' ? 'Contact' : 'Main') }
		);

		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', { limit: 100 }, AGENT);
		expect(list.success).toBe(true);
		const map = Object.fromEntries((list.data?.controls ?? []).map((c) => [c.id, c]));

		expect(map.single).toMatchObject({
			kind: 'choice',
			label: 'Pick one',
			value: 'a',
			choices: [
				{ value: 'a', label: 'Alpha' },
				{ value: 'b', label: 'Beta' },
			],
		});
		expect(map.multi).toMatchObject({ kind: 'choices', value: ['x'] });
		expect(map.agree).toMatchObject({ kind: 'boolean', value: false });
		expect(map.promo).toMatchObject({
			kind: 'text',
			label: 'Promo code',
			description: 'Helpful hint',
			error: 'Bad value',
			maxLength: 10,
		});
		expect(map.bio).toMatchObject({ kind: 'text', error: 'Too short', maxLength: 50 });
		expect(map.email).toMatchObject({ kind: 'text', format: 'email', group: 'Contact' });
		expect(map.session).toMatchObject({
			kind: 'choice',
			label: 'Session',
			value: 'am',
			choices: [
				{ value: 'am', label: 'Morning' },
				{ value: 'pm', label: 'Afternoon' },
			],
		});
		expect(map.diet).toMatchObject({
			kind: 'choices',
			label: 'Dietary',
			value: ['halal'],
		});
		expect(map['in-details']?.hidden).toBe(true);
		expect(map['in-inert']).toMatchObject({
			hidden: true,
			disabled: true,
			readOnly: true,
			required: true,
		});
		expect(map['style-hidden']?.hidden).toBe(true);

		// Write select, multi-select, checkbox, radio group, checkbox group and restore radio group.
		const setRes = await direct.execute<ControlSetResult>(
			'control-set',
			{
				values: [
					{ id: 'single', value: 'Beta', rev: map.single?.rev as string },
					{ id: 'multi', value: ['y'], rev: map.multi?.rev as string },
					{ id: 'agree', value: true, rev: map.agree?.rev as string },
					{ id: 'session', value: 'Afternoon', rev: map.session?.rev as string },
					{ id: 'diet', value: ['Vegan'], rev: map.diet?.rev as string },
				],
			},
			AGENT
		);
		expect(setRes.success).toBe(true);
		expect(select.value).toBe('b');
		expect(multiOpt1.selected).toBe(false);
		expect(multiOpt2.selected).toBe(true);
		expect(agree.checked).toBe(true);
		expect(r1.checked).toBe(false);
		expect(r2.checked).toBe(true);
		expect(c1.checked).toBe(true);
		expect(c2.checked).toBe(false);

		// Restore radio group & checkbox group back to initial values.
		const restoreRes = await direct.execute<ControlRestoreResult>(
			'control-restore',
			setRes.undoArgs as Record<string, unknown>,
			HUMAN
		);
		expect(restoreRes.success).toBe(true);
		expect(r1.checked).toBe(true);
		expect(r2.checked).toBe(false);
		expect(c1.checked).toBe(false);
		expect(c2.checked).toBe(true);

		unbind();
	});

	it('supports custom element contracts with selector choices, attribute/property labels, flags, limits and kinds', async () => {
		const opt1 = mockElement('my-opt', { value: 's', textContent: 'Small' });
		const opt2 = mockElement('my-opt', { value: 'l', textContent: 'Large' });
		const optDis = mockElement('my-opt', { value: 'x', textContent: 'Off', disabled: true });
		const customChoice = mockElement(
			'my-select',
			{
				selected: ['s'],
				labelText: 'Sizes',
				helpText: 'Pick any',
				errText: 'Need one',
				isDisabled: false,
				isReadOnly: false,
				isRequired: true,
				querySelectorAll: () => [opt1, opt2, optDis],
			},
			{}
		);
		const customNum = mockElement(
			'my-slider',
			{
				amount: 5,
				low: 0,
				high: 10,
			},
			{ 'data-label': 'Volume' }
		);
		const customBool = mockElement('my-switch', { on: true, label: 'Dark mode' });
		const customText = mockElement('my-input', { text: 'a@b.co', limit: 20 }, { label: 'Contact' });

		const registry = new ControlRegistry();
		const u1 = bindControl(registry, customChoice, {
			id: 'sizes',
			contract: {
				kind: 'choices',
				property: 'selected',
				event: 'change',
				label: { property: 'labelText' },
				choices: { selector: 'my-opt' },
				descriptionProperty: 'helpText',
				errorProperty: 'errText',
				disabledProperty: 'isDisabled',
				readOnlyProperty: 'isReadOnly',
				requiredProperty: 'isRequired',
			},
		});
		const u2 = bindControl(registry, customNum, {
			id: 'volume',
			contract: {
				kind: 'number',
				property: 'amount',
				event: 'change',
				label: { attribute: 'data-label' },
				minProperty: 'low',
				maxProperty: 'high',
			},
		});
		const u3 = bindControl(registry, customBool, {
			id: 'dark',
			contract: { kind: 'boolean', property: 'on', event: 'change' },
		});
		const u4 = bindControl(registry, customText, {
			id: 'contact',
			contract: {
				kind: 'text',
				property: 'text',
				event: 'change',
				format: 'email',
				maxLengthProperty: 'limit',
			},
		});

		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		const map = Object.fromEntries((list.data?.controls ?? []).map((c) => [c.id, c]));
		expect(map.sizes).toMatchObject({
			kind: 'choices',
			label: 'Sizes',
			description: 'Pick any',
			error: 'Need one',
			required: true,
			value: ['s'],
			choices: [
				{ value: 's', label: 'Small' },
				{ value: 'l', label: 'Large' },
			],
		});
		expect(map.volume).toMatchObject({
			kind: 'number',
			label: 'Volume',
			value: 5,
			min: 0,
			max: 10,
		});
		expect(map.dark).toMatchObject({ kind: 'boolean', label: 'Dark mode', value: true });
		expect(map.contact).toMatchObject({
			kind: 'text',
			label: 'Contact',
			value: 'a@b.co',
			format: 'email',
			maxLength: 20,
		});

		// Restoring a radio group that started empty clears checked radios.
		const rad1 = mockElement(
			'input',
			{ type: 'radio', name: 'empty-rad', value: 'a', checked: false },
			{ 'aria-label': 'A' }
		);
		const rad2 = mockElement(
			'input',
			{ type: 'radio', name: 'empty-rad', value: 'b', checked: false },
			{ 'aria-label': 'B' }
		);
		const u5 = bindControl(registry, [rad1, rad2], { id: 'empty-rad', label: 'Empty Radio' });
		const list2 = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		const radRev = list2.data?.controls.find((c) => c.id === 'empty-rad')?.rev as string;
		const setRad = await direct.execute<ControlSetResult>(
			'control-set',
			{ values: [{ id: 'empty-rad', value: 'a', rev: radRev }] },
			AGENT
		);
		expect(rad1.checked).toBe(true);
		await direct.execute('control-restore', setRad.undoArgs as Record<string, unknown>, HUMAN);
		expect(rad1.checked).toBe(false);

		u1();
		u2();
		u3();
		u4();
		u5();
	});

	it('reads selector choices from valueAttribute even when option elements define a value property', async () => {
		const liNorway = mockElement('li', { value: 0, textContent: 'Norway' }, { 'data-code': 'nor' });
		const liSweden = mockElement('li', { value: 0, textContent: 'Sweden' }, { 'data-code': 'swe' });
		const customBlank = mockElement(
			'my-opt',
			{ value: '', textContent: 'Denmark' },
			{ 'data-code': 'dk' }
		);
		const plainDiv = mockElement('div', { textContent: 'Finland' }, { 'data-code': 'fi' });
		const picker = mockElement('my-picker', {
			selected: 'fi',
			querySelectorAll: () => [liNorway, liSweden, customBlank, plainDiv],
		});

		const registry = new ControlRegistry();
		const unbind = bindControl(registry, picker, {
			id: 'country',
			label: 'Country',
			contract: {
				kind: 'choice',
				property: 'selected',
				event: 'change',
				choices: { selector: 'li, my-opt, div', valueAttribute: 'data-code' },
			},
		});

		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		const country = list.data?.controls.find((c) => c.id === 'country');
		expect(country?.choices).toEqual([
			{ value: 'nor', label: 'Norway' },
			{ value: 'swe', label: 'Sweden' },
			{ value: 'dk', label: 'Denmark' },
			{ value: 'fi', label: 'Finland' },
		]);

		const setRes = await direct.execute<ControlSetResult>(
			'control-set',
			{ values: [{ id: 'country', value: 'nor', rev: country?.rev as string }] },
			AGENT
		);
		expect(setRes.success).toBe(true);
		expect(picker.selected).toBe('nor');

		unbind();
	});

	it('does not fall back to a value attribute when only valueProperty is configured', async () => {
		const withProp = mockElement(
			'my-opt',
			{ code: 'ok', textContent: 'Valid' },
			{ value: 'ignored' }
		);
		const withoutProp = mockElement('my-opt', { textContent: 'Stale' }, { value: 'stale' });
		const propOnly = mockElement('my-picker', {
			selected: 'ok',
			querySelectorAll: () => [withProp, withoutProp],
		});
		const bothFallback = mockElement('my-opt', { textContent: 'Fallback' }, { 'data-code': 'fb' });
		const withBoth = mockElement('my-picker', {
			selected: 'ok',
			querySelectorAll: () => [withProp, bothFallback],
		});

		const registry = new ControlRegistry();
		const u1 = bindControl(registry, propOnly, {
			id: 'prop-only',
			label: 'Prop only',
			contract: {
				kind: 'choice',
				property: 'selected',
				event: 'change',
				choices: { selector: 'my-opt', valueProperty: 'code' },
			},
		});
		const u2 = bindControl(registry, withBoth, {
			id: 'prop-and-attr',
			label: 'Prop and attr',
			contract: {
				kind: 'choice',
				property: 'selected',
				event: 'change',
				choices: { selector: 'my-opt', valueProperty: 'code', valueAttribute: 'data-code' },
			},
		});

		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		const map = Object.fromEntries((list.data?.controls ?? []).map((c) => [c.id, c]));
		expect(map['prop-only']?.choices).toEqual([{ value: 'ok', label: 'Valid' }]);
		expect(map['prop-and-attr']?.choices).toEqual([
			{ value: 'ok', label: 'Valid' },
			{ value: 'fb', label: 'Fallback' },
		]);

		u1();
		u2();
	});

	it('reads whitespace-only text on a custom number control as empty string instead of 0', async () => {
		const blankSpaces = mockElement('my-num', { value: '   ' });
		const blankTabs = mockElement('my-num', { value: '\t\n' });
		const emptyControl = mockElement('my-num', { value: '' });
		const paddedNumber = mockElement('my-num', { value: ' 42 ' });
		const zeroString = mockElement('my-num', { value: '0' });

		const registry = new ControlRegistry();
		const contract: ControlContract = { kind: 'number', property: 'value', event: 'change' };
		const u1 = bindControl(registry, blankSpaces, {
			id: 'spaces',
			label: 'Spaces',
			required: true,
			contract,
		});
		const u2 = bindControl(registry, blankTabs, {
			id: 'tabs',
			label: 'Tabs',
			required: true,
			contract,
		});
		const u3 = bindControl(registry, emptyControl, {
			id: 'empty',
			label: 'Empty',
			required: true,
			contract,
		});
		const u4 = bindControl(registry, paddedNumber, {
			id: 'padded',
			label: 'Padded',
			contract,
		});
		const u5 = bindControl(registry, zeroString, {
			id: 'zero',
			label: 'Zero',
			contract,
		});

		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		const map = Object.fromEntries((list.data?.controls ?? []).map((c) => [c.id, c]));
		expect(map.spaces?.value).toBe('');
		expect(map.tabs?.value).toBe('');
		expect(map.empty?.value).toBe('');
		expect(map.padded?.value).toBe(42);
		expect(map.zero?.value).toBe(0);

		const setRes = await direct.execute<ControlSetResult>(
			'control-set',
			{ values: [{ id: 'padded', value: 10, rev: map.padded?.rev as string }] },
			AGENT
		);
		expect(setRes.success).toBe(true);
		expect(setRes.data?.missing).toEqual(['spaces', 'tabs', 'empty']);

		u1();
		u2();
		u3();
		u4();
		u5();
	});

	it('rejects invalid bindControl and bindControls inputs cleanly', () => {
		const registry = new ControlRegistry();
		expect(() => bindControl(registry, [])).toThrow(/at least one/);
		expect(() =>
			bindControl(registry, [mockElement('input', { type: 'text', name: 'a' })])
		).toThrow(/radio or checkbox/);
		expect(() =>
			bindControl(registry, [
				mockElement('input', { type: 'radio', name: 'a' }),
				mockElement('input', { type: 'checkbox', name: 'a' }),
			])
		).toThrow(/same input type/);
		expect(() => bindControl(registry, mockElement('div', { id: 'd' }))).toThrow(/contract/);
		expect(() => bindControl(registry, mockElement('input', { type: 'text' }))).toThrow(
			/needs an id/
		);
		expect(() => bindControl(registry, mockElement('input', { type: 'text', name: 'x' }))).toThrow(
			/has no label/
		);
		expect(() =>
			bindControl(registry, mockElement('my-el', { value: '' }), {
				id: 'x',
				contract: { kind: 'bogus' as ControlState['kind'], property: 'value', event: 'change' },
			})
		).toThrow(/Invalid control kind/);
		expect(() =>
			bindControl(registry, mockElement('my-el', { value: '' }), {
				id: 'x',
				contract: {
					kind: 'text',
					property: 'value',
					event: 'change',
					format: 'bogus' as ControlState['format'],
				},
			})
		).toThrow(/Invalid control format/);
		expect(() => bindControls(registry, null as unknown as BindableContainer)).toThrow(TypeError);
	});

	it('binds a solo radio input using its own label when no fieldset is present', () => {
		const registry = new ControlRegistry();
		const solo1 = mockElement(
			'input',
			{ type: 'radio', id: 'solo1', value: 'yes', checked: false },
			{ 'aria-label': 'Solo choice' }
		);
		const unbindSolo = bindControl(registry, solo1);
		expect(registry.has('solo1')).toBe(true);

		const solo2 = mockElement(
			'input',
			{ type: 'radio', id: 'solo2', value: 'yes', checked: false },
			{ 'aria-label': 'Solo two' }
		);
		const unbindContainer = bindControls(registry, mockContainer([solo2]));
		expect(registry.has('solo2')).toBe(true);

		unbindSolo();
		unbindContainer();
	});

	it('latches secret status when a password input toggles type to text', async () => {
		const registry = new ControlRegistry();
		const notices: ControlChangeNotice[] = [];
		registry.onChange((n) => notices.push(n));

		const pw = mockElement(
			'input',
			{ type: 'password', name: 'pw', value: 'hunter2' },
			{ 'aria-label': 'Password' }
		);
		const unbindPw = bindControl(registry, pw);
		pw.type = 'text';
		pw.value = 'revealed';
		pw.emit('input');

		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', { limit: 100 }, AGENT);
		expect(list.data?.controls.find((c) => c.id === 'pw')).toEqual({
			id: 'pw',
			kind: 'text',
			label: 'Password',
			secret: true,
		});
		expect(notices.filter((n) => n.id === 'pw')).toEqual([]);

		unbindPw();
	});

	it('excludes options inside a disabled optgroup from select choices', async () => {
		const registry = new ControlRegistry();
		const disabledOptGroup = mockElement('optgroup', { disabled: true });
		const select = mockElement(
			'select',
			{
				name: 'plan',
				value: 'free',
				options: [
					{ value: 'free', label: 'Free', disabled: false, parentElement: null },
					{ value: 'legacy', label: 'Legacy', disabled: false, parentElement: disabledOptGroup },
				],
			},
			{ 'aria-label': 'Plan' }
		);
		const unbindSelect = bindControl(registry, select);
		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', { limit: 100 }, AGENT);
		expect(list.data?.controls.find((c) => c.id === 'plan')?.choices).toEqual([
			{ value: 'free', label: 'Free' },
		]);

		unbindSelect();
	});

	it.each([
		{ disabled: false, value: ['core', 'extra'] },
		{ disabled: true, value: ['extra'] },
	])(
		'keeps core selected during a multi-select write (disabled: $disabled)',
		async ({ disabled, value }) => {
			const registry = new ControlRegistry();
			const core = { value: 'core', label: 'Core', selected: true, disabled };
			const extra = { value: 'extra', label: 'Extra', selected: false };
			const select = mockElement(
				'select',
				{ name: 'addons', multiple: true, options: [core, extra] },
				{ 'aria-label': 'Add-ons' }
			);
			const unbind = bindControl(registry, select);
			const direct = directOf(registry);
			const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
			const addons = list.data?.controls[0];
			expect(addons?.choices?.map((choice) => choice.value)).toEqual(value);
			const result = await direct.execute<ControlSetResult>(
				'control-set',
				{ values: [{ id: 'addons', value, rev: addons?.rev }] },
				AGENT
			);
			expect(result.success).toBe(true);
			expect(core.selected).toBe(true);
			expect(extra.selected).toBe(true);
			expect(result.data?.changed[0]?.value).toEqual(['core', 'extra']);
			unbind();
		}
	);

	it('does not uncheck a disabled checkbox during a checkbox-group write', async () => {
		const registry = new ControlRegistry();
		const cb1 = mockElement(
			'input',
			{ type: 'checkbox', name: 'mods', value: 'core', checked: true, disabled: true },
			{ 'aria-label': 'Core' }
		);
		const cb2 = mockElement(
			'input',
			{ type: 'checkbox', name: 'mods', value: 'extra', checked: false, disabled: false },
			{ 'aria-label': 'Extra' }
		);
		const unbindMods = bindControl(registry, [cb1, cb2], { id: 'mods', label: 'Modules' });
		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', { limit: 100 }, AGENT);
		const modsRev = list.data?.controls.find((c) => c.id === 'mods')?.rev as string;
		await direct.execute(
			'control-set',
			{ values: [{ id: 'mods', value: ['extra'], rev: modsRev }] },
			AGENT
		);
		expect(cb1.checked).toBe(true);
		expect(cb2.checked).toBe(true);

		unbindMods();
	});

	it('ignores DOM events from a stale unregistered element after another control takes its id', () => {
		const registry = new ControlRegistry();
		const notices: ControlChangeNotice[] = [];
		registry.onChange((n) => notices.push(n));

		const oldEl = mockElement(
			'input',
			{ type: 'text', name: 'reuse', value: 'old' },
			{ 'aria-label': 'Reuse' }
		);
		const unbindOld = bindControl(registry, oldEl);
		registry.unregister('reuse');
		const newEl = mockElement(
			'input',
			{ type: 'text', name: 'reuse', value: 'fresh' },
			{ 'aria-label': 'Reuse' }
		);
		const unbindNew = bindControl(registry, newEl);
		newEl.value = 'quiet-script-write';
		oldEl.emit('input');
		expect(notices).toEqual([]);

		unbindOld();
		unbindNew();
	});

	it('skips emitting an onChange notice when a listener reverts a written control to its previous value', async () => {
		const registry = new ControlRegistry();
		const notices: ControlChangeNotice[] = [];
		registry.onChange((n) => notices.push(n));

		const revertEl = mockElement(
			'input',
			{ type: 'text', name: 'reverted', value: 'stay' },
			{ 'aria-label': 'Reverted' }
		);
		revertEl.addEventListener('change', () => {
			revertEl.value = 'stay';
		});
		const unbindRevert = bindControl(registry, revertEl);
		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', { limit: 100 }, AGENT);
		const revRevert = list.data?.controls.find((c) => c.id === 'reverted')?.rev as string;
		const revertRes = await direct.execute(
			'control-set',
			{ values: [{ id: 'reverted', value: 'try-change', rev: revRevert }] },
			AGENT
		);
		expect(revertRes.success).toBe(true);
		expect(notices).toEqual([]);

		unbindRevert();
	});

	it('rolls back earlier controls if bindControls throws during initial scan', () => {
		const registry = new ControlRegistry();
		const okEl = mockElement(
			'input',
			{ type: 'text', name: 'first', value: '' },
			{ 'aria-label': 'First' }
		);
		const badCustom = mockElement('bad-el', { id: 'bad' }, { 'aria-label': 'Bad' });
		expect(() =>
			bindControls(registry, mockContainer([okEl, badCustom]), {
				contracts: { 'bad-el': { kind: 'text', property: 'missing', event: 'change' } },
			})
		).toThrow(/does not have property "missing"/);
		expect(registry.has('first')).toBe(false);
		expect(okEl.listenerCount('input')).toBe(0);
	});

	it('preserves detached containers before attach and re-binds elements after detach and re-attach', () => {
		const registry = new ControlRegistry();
		let triggerMutation: (() => void) | undefined;
		const originalMO = (globalThis as { MutationObserver?: unknown }).MutationObserver;
		(globalThis as { MutationObserver?: unknown }).MutationObserver = class {
			private readonly cb: () => void;
			constructor(cb: () => void) {
				this.cb = cb;
			}
			observe() {
				triggerMutation = this.cb;
			}
			disconnect() {}
		};
		try {
			const detached = mockElement(
				'input',
				{ type: 'text', name: 'det', value: 'v', isConnected: false },
				{ 'aria-label': 'Detached' }
			);
			const container = Object.assign(mockContainer([detached]), { nodeType: 1 });
			const unbind = bindControls(registry, container);
			expect(registry.has('det')).toBe(true);

			// Mutation while still detached must NOT unbind `det`.
			triggerMutation?.();
			expect(registry.has('det')).toBe(true);

			// Attach -> detach unbinds -> re-attach re-binds.
			detached.isConnected = true;
			triggerMutation?.();
			expect(registry.has('det')).toBe(true);
			detached.isConnected = false;
			triggerMutation?.();
			expect(registry.has('det')).toBe(false);
			detached.isConnected = true;
			triggerMutation?.();
			expect(registry.has('det')).toBe(true);

			unbind();
		} finally {
			(globalThis as { MutationObserver?: unknown }).MutationObserver = originalMO;
		}
	});

	it('re-binds a control detached, pruned by a registry read, and re-attached before MutationObserver runs', async () => {
		const registry = new ControlRegistry();
		let triggerMutation: (() => void) | undefined;
		const originalMO = (globalThis as { MutationObserver?: unknown }).MutationObserver;
		(globalThis as { MutationObserver?: unknown }).MutationObserver = class {
			private readonly cb: () => void;
			constructor(cb: () => void) {
				this.cb = cb;
			}
			observe() {
				triggerMutation = this.cb;
			}
			disconnect() {}
		};
		try {
			const email = mockElement(
				'input',
				{ type: 'email', name: 'email', value: 'ada@example.com', isConnected: true },
				{ 'aria-label': 'Email' }
			);
			const fieldset = mockElement('fieldset', {
				querySelector: () => ({ textContent: 'Size' }),
			});
			const r1 = mockElement(
				'input',
				{
					type: 'radio',
					name: 'size',
					value: 's',
					checked: true,
					parentElement: fieldset,
					isConnected: true,
				},
				{ 'aria-label': 'Small' }
			);
			const r2 = mockElement(
				'input',
				{
					type: 'radio',
					name: 'size',
					value: 'm',
					checked: false,
					parentElement: fieldset,
					isConnected: true,
				},
				{ 'aria-label': 'Medium' }
			);
			const dietFieldset = mockElement('fieldset', {
				querySelector: () => ({ textContent: 'Dietary' }),
			});
			const c1 = mockElement(
				'input',
				{
					type: 'checkbox',
					name: 'diet',
					value: 'vegan',
					checked: false,
					parentElement: dietFieldset,
					isConnected: true,
				},
				{ 'aria-label': 'Vegan' }
			);
			const c2 = mockElement(
				'input',
				{
					type: 'checkbox',
					name: 'diet',
					value: 'halal',
					checked: true,
					parentElement: dietFieldset,
					isConnected: true,
				},
				{ 'aria-label': 'Halal' }
			);
			const container = Object.assign(mockContainer([email, r1, r2, c1, c2]), { nodeType: 1 });
			const unbind = bindControls(registry, container);
			expect(registry.has('email')).toBe(true);
			expect(registry.has('size')).toBe(true);
			expect(registry.has('diet')).toBe(true);

			// Detach, trigger ControlStore.prune() via registry read, then re-attach before MutationObserver runs.
			email.isConnected = false;
			r1.isConnected = false;
			r2.isConnected = false;
			c1.isConnected = false;
			c2.isConnected = false;
			expect(registry.has('email')).toBe(false);
			expect(registry.has('size')).toBe(false);
			expect(registry.has('diet')).toBe(false);
			expect(email.listenerCount('input')).toBe(0);
			expect(r1.listenerCount('change')).toBe(0);
			expect(r2.listenerCount('change')).toBe(0);
			expect(c1.listenerCount('change')).toBe(0);
			expect(c2.listenerCount('change')).toBe(0);

			email.isConnected = true;
			r1.isConnected = true;
			r2.isConnected = true;
			c1.isConnected = true;
			c2.isConnected = true;
			triggerMutation?.();

			expect(registry.has('email')).toBe(true);
			expect(registry.has('size')).toBe(true);
			expect(registry.has('diet')).toBe(true);
			expect(email.listenerCount('input')).toBe(1);
			expect(r1.listenerCount('change')).toBe(1);
			expect(r2.listenerCount('change')).toBe(1);
			expect(c1.listenerCount('change')).toBe(1);
			expect(c2.listenerCount('change')).toBe(1);

			const direct = directOf(registry);
			const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
			const emailRev = list.data?.controls.find((c) => c.id === 'email')?.rev as string;
			const setRes = await direct.execute<ControlSetResult>(
				'control-set',
				{ values: [{ id: 'email', value: 'grace@example.com', rev: emailRev }] },
				AGENT
			);
			expect(setRes.success).toBe(true);
			expect(email.value).toBe('grace@example.com');

			// Detach -> pruned by registry read -> MutationObserver while still detached stays unbound.
			email.isConnected = false;
			expect(registry.has('email')).toBe(false);
			triggerMutation?.();
			expect(registry.has('email')).toBe(false);

			unbind();
		} finally {
			(globalThis as { MutationObserver?: unknown }).MutationObserver = originalMO;
		}
	});

	it('keeps secret status latched when a revealed password input is pruned and re-bound by bindControls', async () => {
		const registry = new ControlRegistry();
		let triggerMutation: (() => void) | undefined;
		const originalMO = (globalThis as { MutationObserver?: unknown }).MutationObserver;
		(globalThis as { MutationObserver?: unknown }).MutationObserver = class {
			private readonly cb: () => void;
			constructor(cb: () => void) {
				this.cb = cb;
			}
			observe() {
				triggerMutation = this.cb;
			}
			disconnect() {}
		};
		try {
			const pw = mockElement(
				'input',
				{ type: 'password', name: 'pw', value: 'hunter2', isConnected: true },
				{ 'aria-label': 'Password' }
			);
			const container = Object.assign(mockContainer([pw]), { nodeType: 1 });
			const unbind = bindControls(registry, container);
			const direct = directOf(registry);

			// User clicks "Show password", then element is detached, pruned, and re-attached.
			pw.type = 'text';
			pw.isConnected = false;
			expect(registry.has('pw')).toBe(false);
			pw.isConnected = true;
			triggerMutation?.();

			const list1 = await direct.execute<ControlListResult>('control-list', {}, AGENT);
			expect(list1.data?.controls.find((c) => c.id === 'pw')).toEqual({
				id: 'pw',
				kind: 'text',
				label: 'Password',
				secret: true,
			});

			// Mutation-only detach and re-attach also preserves the latch.
			pw.isConnected = false;
			triggerMutation?.();
			expect(registry.has('pw')).toBe(false);
			pw.isConnected = true;
			triggerMutation?.();

			const list2 = await direct.execute<ControlListResult>('control-list', {}, AGENT);
			expect(list2.data?.controls.find((c) => c.id === 'pw')).toEqual({
				id: 'pw',
				kind: 'text',
				label: 'Password',
				secret: true,
			});

			unbind();
		} finally {
			(globalThis as { MutationObserver?: unknown }).MutationObserver = originalMO;
		}
	});

	it('propagates a secret latch from another binding to an already-bound control on read', async () => {
		const registry = new ControlRegistry();
		const otherRegistry = new ControlRegistry();
		const shared = mockElement(
			'input',
			{ type: 'text', name: 'token', value: 'top-secret', isConnected: true },
			{ 'aria-label': 'Token' }
		);
		const unbindExisting = bindControl(registry, shared);
		const unbindSecret = bindControl(otherRegistry, shared, { secret: true });
		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		expect(list.data?.controls.find((c) => c.id === 'token')).toEqual({
			id: 'token',
			kind: 'text',
			label: 'Token',
			secret: true,
		});
		unbindSecret();
		unbindExisting();
	});

	describe('an input mounted later under the name of a bound group', () => {
		let mutate: () => void = () => {};
		const form = {};
		const otherForm = {};
		const fieldset = mockElement('fieldset', {
			querySelector: () => ({ textContent: 'Size' }),
		});
		const member = (value: string, init: Record<string, unknown> = {}) =>
			mockElement(
				'input',
				{
					type: 'radio',
					name: 'size',
					value,
					checked: false,
					form,
					parentElement: fieldset,
					...init,
				},
				{ 'aria-label': value.toUpperCase() }
			);
		const bindAll = (elements: MockDomElement[]) => {
			const registry = new ControlRegistry();
			const skipped: SkippedControl[] = [];
			const container = Object.assign(mockContainer(elements), { nodeType: 1 });
			const unbind = bindControls(registry, container, { onSkip: (s) => skipped.push(s) });
			const direct = directOf(registry);
			const read = async () => {
				const list = await direct.execute<ControlListResult>('control-list', { limit: 100 }, AGENT);
				const size = list.data?.controls.find((c) => c.id === 'size');
				return { ...size, values: size?.choices?.map((c) => c.value) };
			};
			const set = async (value: string | string[]) =>
				direct.execute<ControlSetResult>(
					'control-set',
					{ values: [{ id: 'size', value, rev: (await read()).rev as string }] },
					AGENT
				);
			return { registry, skipped, unbind, direct, read, set };
		};

		beforeEach(() => {
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			vi.stubGlobal(
				'MutationObserver',
				class {
					constructor(cb: () => void) {
						mutate = cb;
					}
					observe() {}
					disconnect() {}
				}
			);
		});
		afterEach(() => {
			vi.unstubAllGlobals();
		});

		it('joins a late radio in document order, keeping the selection and the earlier fill', async () => {
			const [s, m, l] = [member('s', { checked: true }), member('m'), member('l')];
			const off = member('off', { disabled: true });
			const elements = [s, m];
			const { registry, skipped, unbind, direct, read, set } = bindAll(elements);
			const filled = await set('m');
			const before = await read();

			elements.splice(1, 0, l, off);
			mutate();
			const after = await read();
			expect(after.values).toEqual(['s', 'l', 'm']);
			expect(after.value).toBe('m');
			expect(after.rev).not.toBe(before.rev);
			expect(skipped).toEqual([]);

			// The group is the same control: what was remembered for it can still be taken back.
			const undone = await direct.execute<ControlRestoreResult>(
				'control-restore',
				filled.undoArgs as Record<string, unknown>,
				AGENT
			);
			expect(undone.data?.restored).toHaveLength(1);
			expect(s.checked).toBe(true);

			const notices: ControlChangeNotice[] = [];
			registry.onChange((notice) => notices.push(notice));
			expect((await set('l')).success).toBe(true);
			expect([s.checked, l.checked, m.checked]).toEqual([false, true, false]);
			expect(notices).toHaveLength(1);

			// A person's change on the late radio is heard once, however often the page mutates.
			mutate();
			l.checked = false;
			m.checked = true;
			m.emit('change');
			l.checked = true;
			m.checked = false;
			l.emit('change');
			expect(notices.map((n) => n.value)).toEqual(['l', 'm', 'l']);

			unbind();
			expect(registry.has('size')).toBe(false);
			expect(elements.map((el) => el.listenerCount('change'))).toEqual([0, 0, 0, 0]);
		});

		it('releases replaced radios and stays bound until the last one leaves', async () => {
			const [s, m, m2] = [member('s'), member('m'), member('m')];
			const elements = [s, m];
			const { registry, read } = bindAll(elements);
			m.isConnected = false;
			elements.splice(1, 1, m2);
			mutate();
			expect((await read()).values).toEqual(['s', 'm']);
			expect(m.listenerCount('change')).toBe(0);

			s.isConnected = false;
			elements.shift();
			mutate();
			expect((await read()).values).toEqual(['m']);
			m2.isConnected = false;
			expect(registry.has('size')).toBe(false);
			expect(m2.listenerCount('change')).toBe(0);
		});

		it.each(['radio', 'checkbox'])('keeps same-name %s groups in separate forms', async (type) => {
			const first = member('s', { type, checked: true });
			const second = member('l', { type, form: otherForm, checked: true });
			const xl = member('xl', { type, form: otherForm });
			const elements = [first, second, member('m', { type }), xl];
			const { read, set, skipped } = bindAll(elements);
			expect((await read()).values).toEqual(['s', 'm']);
			expect(skipped.map((skip) => skip.element)).toEqual([second, xl]);

			const xxl = member('xxl', { type, form: otherForm });
			elements.push(member('xs', { type }), xxl);
			mutate();
			expect((await read()).values).toEqual(['s', 'm', 'xs']);
			expect(skipped).toEqual(
				[second, xl, xxl].map((element) => ({ element, id: 'size', reason: 'duplicate-id' }))
			);
			expect((await set(type === 'radio' ? 'xxl' : ['xxl'])).success).toBe(false);
			expect(elements.map((el) => el.checked)).toEqual([true, true, false, false, false, false]);
			expect((await set(type === 'radio' ? 'xs' : ['xs'])).success).toBe(true);
			expect(elements.map((el) => el.checked)).toEqual([false, true, false, false, true, false]);
		});

		it('keeps a lone checkbox boolean when another form has one with the same name', async () => {
			const first = member('s', { type: 'checkbox', checked: true });
			const second = member('m', { type: 'checkbox', form: otherForm });
			const { read, skipped } = bindAll([first, second]);
			expect(await read()).toMatchObject({ kind: 'boolean', value: true });
			expect(skipped).toEqual([{ element: second, id: 'size', reason: 'duplicate-id' }]);
		});

		it('uses the current form when a detached group is attached', async () => {
			const elements = ['s', 'm'].map((value) => member(value, { form: null, isConnected: false }));
			const { read, skipped } = bindAll(elements);
			for (const el of elements) Object.assign(el, { form, isConnected: true });
			const outside = member('outside', { form: null });
			elements.push(member('l'), outside);
			mutate();
			expect((await read()).values).toEqual(['s', 'm', 'l']);
			expect(skipped).toEqual([{ element: outside, id: 'size', reason: 'duplicate-id' }]);
		});

		it('keeps the form boundary after a member was removed', async () => {
			const [s, m] = [member('s', { checked: true }), member('m')];
			const elements = [s, m];
			const { skipped, read } = bindAll(elements);
			// An input taken out of the document has no form, as an input outside every form has.
			Object.assign(m, { isConnected: false, form: null });
			const outside = member('x', { form: null });
			elements.splice(1, 1, outside);
			mutate();
			expect((await read()).values).toEqual(['s']);
			expect(skipped).toEqual([{ element: outside, id: 'size', reason: 'duplicate-id' }]);
		});

		it('joins a late checkbox to a checkbox group', async () => {
			const box = { type: 'checkbox' };
			const elements = [member('s', { ...box, checked: true }), member('m', box)];
			const { read, set } = bindAll(elements);
			elements.push(member('l', box));
			mutate();
			expect((await read()).values).toEqual(['s', 'm', 'l']);
			expect((await set(['s', 'l'])).success).toBe(true);
			expect(elements.map((el) => el.checked)).toEqual([true, false, true]);
		});

		it.each([
			['a radio of another form', () => member('l', { form: otherForm })],
			['a checkbox', () => member('l', { type: 'checkbox' })],
			['a text input', () => member('l', { type: 'text' })],
		])('refuses %s as a duplicate id', async (_name, late) => {
			const elements = [member('s'), member('m')];
			const { skipped, read } = bindAll(elements);
			const el = late();
			elements.push(el);
			mutate();
			expect((await read()).values).toEqual(['s', 'm']);
			expect(skipped).toEqual([{ element: el, id: 'size', reason: 'duplicate-id' }]);
			expect(el.listenerCount('change')).toBe(0);
		});

		it('never joins a control this call did not bind', () => {
			const elements: MockDomElement[] = [member('s'), member('m')];
			const { registry, skipped } = bindAll(elements);
			registry.unregister('size');
			registry.register('size', {
				read: () => ({ kind: 'text', label: 'App', value: '' }),
				write() {},
			});
			elements.push(member('l'));
			mutate();
			expect(skipped.map((s) => s.reason)).toEqual(['duplicate-id']);
			expect(elements[2]?.listenerCount('change')).toBe(0);
		});

		it('does not grow a lone radio into a group that has no label', async () => {
			const elements = [member('s', { parentElement: null })];
			const { skipped, read } = bindAll(elements);
			elements.push(member('m', { parentElement: null }));
			mutate();
			expect((await read()).values).toEqual(['s']);
			expect(skipped.map((s) => s.reason)).toEqual(['no-label']);
		});

		it('releases listeners when one radio leaves while its sibling stays active', async () => {
			const [s, m] = [member('s', { checked: true }), member('m')];
			const elements = [s, m];
			const { registry, unbind, read, set } = bindAll(elements);
			const notices: ControlChangeNotice[] = [];
			registry.onChange((notice) => notices.push(notice));

			// Detach s while m remains connected and no new member replaces it.
			s.isConnected = false;
			elements.splice(0, 1);
			mutate();

			expect(s.listenerCount('input')).toBe(0);
			expect(s.listenerCount('change')).toBe(0);
			expect(m.listenerCount('input')).toBe(1);
			expect(m.listenerCount('change')).toBe(1);

			// Remaining sibling stays active for reads, agent writes and human changes.
			expect((await read()).values).toEqual(['m']);
			expect((await set('m')).success).toBe(true);
			expect(m.checked).toBe(true);
			m.checked = false;
			m.emit('change');
			m.checked = true;
			m.emit('change');
			expect(notices.map((n) => n.value)).toEqual(['m', '', 'm']);

			// Re-attaching s rejoins the group with one live binding.
			s.isConnected = true;
			elements.unshift(s);
			mutate();
			expect(s.listenerCount('input')).toBe(1);
			expect(s.listenerCount('change')).toBe(1);
			expect(m.listenerCount('input')).toBe(1);
			expect(m.listenerCount('change')).toBe(1);

			unbind();
			expect(s.listenerCount('input')).toBe(0);
			expect(s.listenerCount('change')).toBe(0);
			expect(m.listenerCount('input')).toBe(0);
			expect(m.listenerCount('change')).toBe(0);
		});

		it('keeps never-attached group members bound across staggered mounts and releases them once detached', async () => {
			const registry = new ControlRegistry();
			const notices: ControlChangeNotice[] = [];
			registry.onChange((notice) => notices.push(notice));
			const [s, m] = [
				member('s', { checked: true, isConnected: false }),
				member('m', { isConnected: false }),
			];
			const unbind = bindControl(registry, [s, m]);

			// Mount the first radio before the second and probe the registry in between.
			s.isConnected = true;
			expect(registry.has('size')).toBe(true);
			expect(m.listenerCount('input')).toBe(1);
			expect(m.listenerCount('change')).toBe(1);

			// Mounting the second radio keeps its listener active and delivers its change notice.
			m.isConnected = true;
			s.checked = false;
			m.checked = true;
			m.emit('change');
			expect(notices.map((n) => n.value)).toEqual(['m']);

			// Once connected and later detached, partial pruning releases its listeners.
			m.isConnected = false;
			expect(registry.has('size')).toBe(true);
			expect(m.listenerCount('input')).toBe(0);
			expect(m.listenerCount('change')).toBe(0);
			expect(s.listenerCount('input')).toBe(1);
			expect(s.listenerCount('change')).toBe(1);

			unbind();
			expect(s.listenerCount('input')).toBe(0);
			expect(s.listenerCount('change')).toBe(0);
		});
	});

	it('deduplicates skipped-control reports across repeated DOM mutations', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const registry = new ControlRegistry();
		let triggerMutation: (() => void) | undefined;
		const originalMO = (globalThis as { MutationObserver?: unknown }).MutationObserver;
		(globalThis as { MutationObserver?: unknown }).MutationObserver = class {
			private readonly cb: () => void;
			constructor(cb: () => void) {
				this.cb = cb;
			}
			observe() {
				triggerMutation = this.cb;
			}
			disconnect() {}
		};
		try {
			const unlabeled = mockElement('input', { type: 'text', name: 'nolbl', value: '' });
			const container = Object.assign(mockContainer([unlabeled]), { nodeType: 1 });
			const skipped: SkippedControl[] = [];

			const unbind = bindControls(registry, container, { onSkip: (s) => skipped.push(s) });
			expect(skipped).toHaveLength(1);
			triggerMutation?.();
			triggerMutation?.();
			expect(skipped).toHaveLength(1);
			expect(warn).toHaveBeenCalledTimes(1);

			unbind();
		} finally {
			(globalThis as { MutationObserver?: unknown }).MutationObserver = originalMO;
		}
	});

	it('releases listeners when a radio leaves a directly bound group on registry read', async () => {
		const registry = new ControlRegistry();
		const fieldset = mockElement('fieldset', {
			querySelector: () => ({ textContent: 'Size' }),
		});
		const r1 = mockElement(
			'input',
			{
				type: 'radio',
				name: 'size',
				value: 's',
				checked: true,
				parentElement: fieldset,
				isConnected: true,
			},
			{ 'aria-label': 'Small' }
		);
		const r2 = mockElement(
			'input',
			{
				type: 'radio',
				name: 'size',
				value: 'm',
				checked: false,
				parentElement: fieldset,
				isConnected: true,
			},
			{ 'aria-label': 'Medium' }
		);
		const unbind = bindControl(registry, [r1, r2]);
		const direct = directOf(registry);

		r1.isConnected = false;
		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		expect(list.data?.controls[0]).toMatchObject({
			id: 'size',
			choices: [{ value: 'm', label: 'Medium' }],
		});
		expect(r1.listenerCount('input')).toBe(0);
		expect(r1.listenerCount('change')).toBe(0);
		expect(r2.listenerCount('input')).toBe(1);
		expect(r2.listenerCount('change')).toBe(1);

		unbind();
		expect(r2.listenerCount('input')).toBe(0);
		expect(r2.listenerCount('change')).toBe(0);
	});

	it('releases the previous binding when an unregistered control id is bound again in bindControls', async () => {
		const registry = new ControlRegistry();
		let triggerMutation: (() => void) | undefined;
		const originalMO = (globalThis as { MutationObserver?: unknown }).MutationObserver;
		(globalThis as { MutationObserver?: unknown }).MutationObserver = class {
			private readonly cb: () => void;
			constructor(cb: () => void) {
				this.cb = cb;
			}
			observe() {
				triggerMutation = this.cb;
			}
			disconnect() {}
		};
		try {
			const first = mockElement(
				'input',
				{ type: 'text', name: 'email', value: 'old@example.com', isConnected: true },
				{ 'aria-label': 'Email' }
			);
			const second = mockElement(
				'input',
				{ type: 'text', name: 'email', value: 'new@example.com', isConnected: true },
				{ 'aria-label': 'Email' }
			);
			const elements = [first];
			const container = Object.assign(mockContainer(elements), { nodeType: 1 });
			const unbind = bindControls(registry, container);
			expect(first.listenerCount('input')).toBe(1);
			expect(first.listenerCount('change')).toBe(1);

			registry.unregister('email');
			elements.push(second);
			triggerMutation?.();

			expect(first.listenerCount('input')).toBe(0);
			expect(first.listenerCount('change')).toBe(0);
			expect(second.listenerCount('input')).toBe(1);
			expect(second.listenerCount('change')).toBe(1);

			const direct = directOf(registry);
			const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
			expect(list.data?.controls[0]).toMatchObject({ id: 'email', value: 'new@example.com' });

			unbind();
			expect(first.listenerCount('input')).toBe(0);
			expect(first.listenerCount('change')).toBe(0);
			expect(second.listenerCount('input')).toBe(0);
			expect(second.listenerCount('change')).toBe(0);
		} finally {
			(globalThis as { MutationObserver?: unknown }).MutationObserver = originalMO;
		}
	});

	it('deduplicates repeated elements in a bound group and removes all listeners on disposal', async () => {
		const registry = new ControlRegistry();
		const fieldset = mockElement('fieldset', {
			querySelector: () => ({ textContent: 'Size' }),
		});
		const r1 = mockElement(
			'input',
			{
				type: 'radio',
				name: 'size',
				value: 's',
				checked: true,
				parentElement: fieldset,
				isConnected: true,
			},
			{ 'aria-label': 'Small' }
		);
		const r2 = mockElement(
			'input',
			{
				type: 'radio',
				name: 'size',
				value: 'm',
				checked: false,
				parentElement: fieldset,
				isConnected: true,
			},
			{ 'aria-label': 'Medium' }
		);

		const unbind = bindControl(registry, [r1, r1, r2]);
		expect(r1.listenerCount('input')).toBe(1);
		expect(r1.listenerCount('change')).toBe(1);
		expect(r2.listenerCount('input')).toBe(1);
		expect(r2.listenerCount('change')).toBe(1);

		const direct = directOf(registry);
		const list = await direct.execute<ControlListResult>('control-list', {}, AGENT);
		expect(list.data?.controls[0]).toMatchObject({
			id: 'size',
			choices: [
				{ value: 's', label: 'Small' },
				{ value: 'm', label: 'Medium' },
			],
		});

		unbind();
		expect(r1.listenerCount('input')).toBe(0);
		expect(r1.listenerCount('change')).toBe(0);
		expect(r2.listenerCount('input')).toBe(0);
		expect(r2.listenerCount('change')).toBe(0);
	});
});
