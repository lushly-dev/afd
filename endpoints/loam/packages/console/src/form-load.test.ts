import { describe, expect, it } from 'vitest';
import type { FormField, FormObjectValue } from './form.js';
import { valuesFromInput } from './form-input.js';
import { keepLoaded, readForm, renderForm } from './form-rich.js';

const model = renderForm(
	{
		type: 'object',
		required: ['workspace'],
		properties: {
			workspace: { type: 'string' },
			filter: {
				type: 'object',
				required: ['status'],
				properties: { status: { type: 'string', enum: ['open', 'closed'] } },
			},
		},
	},
	{ richControls: true }
);

/** What the form sends when a past call's input is loaded into it and run again unchanged. */
const sentAgain = (input: Record<string, unknown>) =>
	readForm(model, valuesFromInput(model, input));

describe('running a call again from its loaded input', () => {
	it('sends a filter on the second choice', () => {
		const input = { workspace: 'w1', filter: { status: 'closed' } };
		expect(sentAgain(input)).toEqual({ ok: true, input });
	});

	it('sends a filter on the first choice', () => {
		const input = { workspace: 'w1', filter: { status: 'open' } };
		expect(sentAgain(input)).toEqual({ ok: true, input });
	});

	it('leaves out a filter the loaded input did not hold', () => {
		const input = { workspace: 'w1' };
		expect(sentAgain(input)).toEqual({ ok: true, input });
	});

	/** One optional object, loaded and then read back from its controls. */
	const readBack = (
		properties: Record<string, unknown>,
		loaded: Record<string, unknown>,
		now: FormObjectValue,
		required: string[] = []
	) => {
		const form = renderForm(
			{ type: 'object', properties: { filter: { type: 'object', required, properties } } },
			{ richControls: true }
		);
		const written = valuesFromInput(form, loaded).filter;
		return readForm(form, { filter: keepLoaded(form.fields[0] as FormField, written, now) });
	};

	it('sends a loaded filter the controls read back, until its fields are cleared', () => {
		const text = { prefix: { type: 'string' } };
		const empty = { filter: {} };
		expect(readBack(text, empty, { prefix: '' })).toEqual({ ok: true, input: empty });
		expect(readBack(text, { filter: { prefix: 'a' } }, { prefix: '' })).toEqual({
			ok: true,
			input: {},
		});
		expect(readBack(text, {}, { prefix: '' })).toEqual({ ok: true, input: {} });
	});

	it('leaves out a cleared filter that holds an untouched object, a union on None or blank lines', () => {
		const status = { type: 'string', enum: ['open', 'closed'] };
		const inner = { type: 'object', required: ['status'], properties: { status } };
		const mode = { oneOf: [{ type: 'object' }, { type: 'integer' }] };
		const tags = { type: 'array', items: { type: 'string' } };
		const none = { ok: true, input: {} };
		expect(
			readBack(
				{ tag: { type: 'string' }, inner },
				{ filter: { tag: 'a' } },
				{ tag: '', inner: { status: 'open' } }
			)
		).toEqual(none);
		expect(
			readBack({ mode }, { filter: { mode: {} } }, { mode: { branch: -1, value: undefined } })
		).toEqual(none);
		expect(readBack({ tags }, { filter: { tags: ['a'] } }, { tags: ' \n' })).toEqual(none);
	});

	it('leaves out a cleared filter whose required object, or required union on an object, is empty', () => {
		const inner = { type: 'object', properties: { note: { type: 'string' } } };
		const union = { oneOf: [inner, { type: 'integer' }] };
		const loaded = { filter: { inner: { note: 'a' } } };
		const none = { ok: true, input: {} };
		expect(readBack({ inner }, loaded, { inner: { note: '' } }, ['inner'])).toEqual(none);
		expect(
			readBack({ inner: union }, loaded, { inner: { branch: 0, value: { note: '' } } }, ['inner'])
		).toEqual(none);
	});

	it('keeps a loaded filter that still shows a required choice beside a cleared field', () => {
		const inner = {
			type: 'object',
			required: ['status', 'note'],
			properties: {
				status: { type: 'string', enum: ['open', 'closed'] },
				note: { type: 'string' },
			},
		};
		expect(
			readBack(
				{ inner },
				{ filter: { inner: { status: 'open', note: 'a' } } },
				{ inner: { status: 'open', note: '' } },
				['inner']
			)
		).toEqual({ ok: false, errors: { 'filter.inner.note': 'This field is required.' } });
	});

	it('keeps a loaded filter that still shows a JSON default beside a cleared field', () => {
		expect(
			readBack(
				{ tag: { type: 'string' }, opts: { type: 'object', default: {} } },
				{ filter: { tag: 'a', opts: {} } },
				{ tag: '', opts: '{}' }
			)
		).toEqual({ ok: true, input: { filter: { opts: {} } } });
	});

	it('keeps a loaded filter that still shows a space as its choice beside a cleared field', () => {
		const separator = { type: 'string', enum: [' ', ','] };
		const properties = { tag: { type: 'string' }, separator };
		const loaded = { filter: { tag: 'a', separator: ' ' } };
		expect(readBack(properties, loaded, { tag: '', separator: ' ' }, ['separator'])).toEqual({
			ok: true,
			input: { filter: { separator: ' ' } },
		});
	});

	it('keeps a loaded filter for an object loaded inside it, once its own text is cleared', () => {
		const status = { type: 'string', enum: ['open', 'closed'] };
		const inner = { type: 'object', required: ['status'], properties: { status } };
		const filter = { type: 'object', properties: { tag: { type: 'string' }, inner } };
		const form = renderForm({ type: 'object', properties: { filter } }, { richControls: true });
		const field = form.fields[0] as FormField;
		const written = valuesFromInput(form, { filter: { tag: 'a', inner: { status: 'open' } } })
			.filter as FormObjectValue;
		const now = keepLoaded(field, written, { tag: '', inner: written.inner });
		expect(readForm(form, { filter: now })).toEqual({
			ok: true,
			input: { filter: { inner: { status: 'open' } } },
		});
	});
});
