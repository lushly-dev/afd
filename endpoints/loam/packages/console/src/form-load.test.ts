import { describe, expect, it } from 'vitest';
import type { FormField, FormObjectValue } from './form.js';
import { loadFormValues, valuesFromInput } from './form-input.js';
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
	it('keeps a past call in JSON when its optional choice is no longer offered', () => {
		const form = renderForm({
			type: 'object',
			required: ['workspace'],
			properties: {
				workspace: { type: 'string' },
				status: { type: 'string', enum: ['open', 'closed'] },
			},
		});
		const input = { workspace: 'w1', status: 'closed' };
		const values = loadFormValues(form, input);
		expect(readForm(form, values ?? {})).toEqual({ ok: true, input });
		const past = { ...input, status: 'archived' };
		expect(loadFormValues(form, past)).toBeUndefined();
		expect(past).toEqual({ workspace: 'w1', status: 'archived' });
		expect(loadFormValues(form, { status: 'archived' })).toBeUndefined();
	});

	it('keeps JSON when a retired required choice would clear its optional filter', () => {
		expect(
			loadFormValues(model, { workspace: 'w1', filter: { status: 'archived' } })
		).toBeUndefined();
	});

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

/** A closed object, as the kernel writes each variant of `shell-open`'s target and `scope-commands`' access. */
const variant = (properties: Record<string, unknown>) => ({
	type: 'object',
	properties,
	required: Object.keys(properties),
	additionalProperties: false,
});

describe('loading an input into fields with constrained choices', () => {
	const id = { type: 'string', minLength: 1 };
	const scope = variant({ workspace: id });
	const access = {
		anyOf: [
			variant({ mode: { type: 'string', const: 'workspace' } }),
			variant({
				mode: { type: 'string', const: 'restricted' },
				members: { type: 'array', items: { type: 'string' } },
			}),
		],
	};
	const formOf = (name: string, schema: unknown) =>
		renderForm(
			{ type: 'object', required: [name], properties: { [name]: schema } },
			{ richControls: true }
		);

	const sheet = variant({ file: id, sheet: id });
	const target = { sheet: 'Totals', file: 'book' };

	it.each([variant({ file: id }), variant({ all: { type: 'boolean' } })])(
		'runs the same sheet call in either order, including inside an object (#%#)',
		(other) => {
			for (const oneOf of [
				[other, sheet],
				[sheet, other],
			]) {
				const direct = formOf('target', { oneOf });
				const nested = formOf('options', variant({ target: { oneOf } }));
				for (const [form, input] of [
					[direct, { target }],
					[nested, { options: { target } }],
				] as const) {
					expect(readForm(form, valuesFromInput(form, input))).toEqual({ ok: true, input });
				}
			}
		}
	);

	it('keeps the first matching shape with an omitted optional field and a schema default', () => {
		const first = {
			...sheet,
			properties: { ...sheet.properties, note: id, copies: { type: 'integer', default: 1 } },
		};
		const form = formOf('target', { anyOf: [first, sheet] });
		const values = loadFormValues(form, { target });
		expect(values?.target).toMatchObject({ branch: 0 });
		expect(readForm(form, values ?? {})).toEqual({
			ok: true,
			input: { target: { ...target, copies: 1 } },
		});
	});

	it('sends an explicitly empty optional list but omits a list that was never loaded', () => {
		const pair = { type: 'array', items: { type: 'string' }, maxItems: 2 };
		const form = renderForm({ type: 'object', properties: { pair } }, { richControls: true });
		for (const input of [{ pair: [] }, {}]) {
			const values = loadFormValues(form, input);
			expect(values).toBeDefined();
			expect(readForm(form, values ?? {})).toEqual({ ok: true, input });
		}
	});

	it('keeps JSON when even the best shape would lose an extra property', () => {
		const open = { ...sheet, additionalProperties: true };
		const form = formOf('target', { anyOf: [variant({ file: id }), open] });
		expect(loadFormValues(form, { target: { ...target, range: 'A1' } })).toBeUndefined();
	});

	it('keeps JSON when another shape would ask for a missing page in either order', () => {
		const open = { ...sheet, additionalProperties: true };
		const page = variant({ file: id, page: id });
		for (const anyOf of [
			[page, open],
			[open, page],
		]) {
			const form = formOf('target', { anyOf });
			expect(loadFormValues(form, { target: { ...target, range: 'A1' } })).toBeUndefined();
		}
	});

	const levels = { type: 'string', enum: ['workspace', 'project'] };

	it('keeps the person variant of autonomy-set without inventing a cap or a row level', () => {
		const cap = { anyOf: [{ type: 'string', enum: ['suggest', 'ask', 'act'] }, { type: 'null' }] };
		const form = renderForm(
			{
				type: 'object',
				oneOf: [
					variant({ level: levels }),
					variant({ level: { type: 'string', enum: ['person'] }, cap }),
				],
			},
			{ richControls: true }
		);
		for (const value of ['act', null]) {
			const input = { level: 'person', cap: value };
			expect(readForm(form, valuesFromInput(form, input))).toEqual({ ok: true, input });
		}
		const person = valuesFromInput(form, { level: 'person' });
		expect(person.input).toMatchObject({ branch: 1 });
		expect(readForm(form, person)).toMatchObject({
			ok: false,
			errors: { 'input.cap': expect.any(String) },
		});
		expect(readForm(form, valuesFromInput(form, {}))).toMatchObject({
			ok: false,
			errors: { 'input.level': expect.any(String) },
		});
	});

	it('keeps an unfinished restricted variant after a multi-choice mode', () => {
		const form = formOf('access', {
			oneOf: [
				variant({ mode: { type: 'string', enum: ['workspace', 'public'] } }),
				access.anyOf[1],
			],
		});
		const values = valuesFromInput(form, { access: { mode: 'restricted', members: [] } });
		expect(values.access).toMatchObject({ branch: 1 });
		expect(readForm(form, values)).toMatchObject({
			ok: false,
			errors: { 'access.members': expect.any(String) },
		});
	});

	it.each([
		variant({ kind: { const: 'document' }, document: id, scope }),
		variant({ document: id, scope }),
	])(
		'keeps a section target and its path when the section choice needs correction (#%#)',
		(first) => {
			const form = formOf('target', {
				oneOf: [
					first,
					variant({
						kind: { const: 'section' },
						section: { type: 'string', enum: ['projects', 'documents'] },
						path: id,
						scope,
					}),
				],
			});
			const target = { kind: 'section', path: 'keep', scope: { workspace: 'w1' } };
			for (const loaded of [target, { ...target, section: 'unknown' }]) {
				const values = loadFormValues(form, { target: loaded }) ?? {};
				expect(values.target).toMatchObject({ branch: 1, value: target });
				expect(readForm(form, values)).toMatchObject({
					ok: false,
					errors: { 'target.section': expect.any(String) },
				});
			}
		}
	);

	it('retains an unfinished document when the first variant requires a different kind', () => {
		const form = formOf('target', {
			oneOf: [variant({ kind: { const: 'section' }, scope }), variant({ document: id, scope })],
		});
		const target = { document: 'keep' };
		const values = valuesFromInput(form, { target });
		expect(values.target).toMatchObject({ branch: 1, value: target });
		expect(readForm(form, values)).toMatchObject({ ok: false });
	});

	it('does not supply a missing required choice from a schema default', () => {
		const level = { ...levels, default: 'project' };
		const flat = formOf('level', level);
		expect(flat.fields[0]?.initial).toBe('project');
		expect(readForm(flat, valuesFromInput(flat, {}))).toMatchObject({ ok: false });
		const form = formOf('row', variant({ level }));
		expect(readForm(form, valuesFromInput(form, { row: {} }))).toMatchObject({ ok: false });
		const input = { row: { level: 'workspace' } };
		expect(readForm(form, valuesFromInput(form, input))).toEqual({ ok: true, input });
	});

	it.each([
		[
			'ids over a missing multi-choice level',
			'pick',
			{
				oneOf: [
					variant({ level: { type: 'string', enum: ['low', 'high'] } }),
					variant({ ids: { type: 'array', items: { type: 'string' } } }),
				],
			},
			{ ids: ['a'] },
		],
		[
			'mounted-ui over app',
			'target',
			{
				oneOf: [
					variant({ kind: { const: 'app' }, instance: id, scope }),
					variant({ kind: { const: 'mounted-ui' }, instance: id, uri: id, scope }),
				],
			},
			{ kind: 'mounted-ui', instance: 'probe', uri: 'ui://probe/main', scope: { workspace: 'w1' } },
		],
		['restricted over workspace', 'access', access, { mode: 'restricted', members: ['usr_1'] }],
		[
			'a variant without a const over one whose const the input lacks',
			'pick',
			{
				anyOf: [
					variant({ all: { const: 'all' } }),
					variant({ ids: { type: 'array', items: { type: 'string' } } }),
				],
			},
			{ ids: ['a'] },
		],
		[
			'a variant without a const over one whose const the input lacks deeper in',
			'pick',
			{
				anyOf: [
					variant({ target: variant({ kind: { const: 'app' } }) }),
					variant({ ids: { type: 'array', items: { type: 'string' } } }),
				],
			},
			{ ids: ['a'] },
		],
	])('picks %s and keeps every field', (_title, name, schema, value) => {
		const form = formOf(name, schema);
		const values = valuesFromInput(form, { [name]: value });
		expect(values[name]).toMatchObject({ branch: 1 });
		expect(readForm(form, values)).toEqual({ ok: true, input: { [name]: value } });
	});

	it.each([
		['an empty list', { mode: 'restricted', members: [] }],
		['no list', { mode: 'restricted' }],
	])('keeps an unfinished restricted access with %s on its own variant', (_title, value) => {
		const form = formOf('access', access);
		const values = valuesFromInput(form, { access: value });
		expect(values.access).toMatchObject({ branch: 1, value: { mode: 'restricted' } });
		expect(readForm(form, values)).toEqual({
			ok: false,
			errors: { 'access.members': 'This field is required.' },
		});
	});

	it.each([
		['members alone', { members: ['usr_1'] }],
		['an empty object', {}],
		['null', null],
	])('refuses a loaded access of %s, which names no mode', (_title, value) => {
		const form = formOf('access', access);
		expect(readForm(form, valuesFromInput(form, { access: value }))).toEqual({
			ok: false,
			errors: { 'access.mode': 'This field is required.' },
		});
	});

	it("does not send an empty later variant for input of no variant's type", () => {
		const form = formOf('pick', { anyOf: [access.anyOf[0], { type: 'boolean' }] });
		expect(readForm(form, valuesFromInput(form, { pick: null }))).toMatchObject({ ok: false });
	});

	it('refuses a loaded object without its required union, whatever the variants accept', () => {
		const form = formOf('project', variant({ access: { anyOf: [...access.anyOf, {}] } }));
		expect(readForm(form, valuesFromInput(form, { project: {} }))).toEqual({
			ok: false,
			errors: { 'project.access.mode': 'This field is required.' },
		});
	});

	it.each([
		['without a type', { const: 'app' }],
		['with the string type', { type: 'string', const: 'app' }],
	])('starts a required const %s on its value and refuses any other', (_title, kind) => {
		const form = renderForm({ type: 'object', required: ['kind'], properties: { kind } });
		expect(form.fields[0]).toMatchObject({ control: 'select', initial: 'app' });
		expect(readForm(form, { kind: 'app' })).toEqual({ ok: true, input: { kind: 'app' } });
		expect(readForm(form, { kind: 'other' })).toMatchObject({ ok: false });
	});

	it('leaves an optional const out until it is chosen', () => {
		const form = renderForm({ type: 'object', properties: { kind: { const: 'app' } } });
		expect(readForm(form, valuesFromInput(form, {}))).toEqual({ ok: true, input: {} });
		expect(readForm(form, { kind: 'app' })).toEqual({ ok: true, input: { kind: 'app' } });
		expect(readForm(form, { kind: 'other' })).toMatchObject({ ok: false });
	});

	it.each([
		['a number', { type: 'number', const: 1 }, 'number'],
		['an empty string', { type: 'string', const: '' }, 'text-field'],
		['a string under another type', { type: 'integer', const: 'app' }, 'number'],
	])('leaves a const that is %s as it was', (_title, kind, control) => {
		const form = renderForm({ type: 'object', required: ['kind'], properties: { kind } });
		expect(form.fields[0]).toMatchObject({ control });
	});
});
