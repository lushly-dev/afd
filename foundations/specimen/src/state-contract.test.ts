import { describe, expect, it } from 'vitest';
import type { LoadedConfig } from './config.js';
import { runContract } from './contract.js';
import type { GuideComponent } from './guide-schema.js';
import type { ComponentSchema } from './plugin.js';
import { checkComponentState, needsStateDeclaration, stateWatch } from './state-contract.js';
import type { StateEventRecord, StateRecord } from './types.js';

// The rules on recorded windows, with no browser: `state.test.ts` runs the same codes on real plays.
const schema = (tag: string, events = ['change']): ComponentSchema => ({
	tag,
	sources: ['manifest'],
	properties: [{ name: 'value' }],
	attributes: [],
	slots: [],
	events: events.map((name) => ({ name })),
	cssProperties: [],
	commands: [],
	unknown: [],
});
const field: GuideComponent = {
	tag: 'x-field',
	state: [{ binds: 'control', property: 'value', event: 'change', kind: 'text' }],
};
const overlay: GuideComponent = {
	tag: 'x-field',
	state: [
		{
			binds: 'view',
			property: 'value',
			event: 'open-change',
			lifecycle: true,
			reasons: ['trigger'],
		},
	],
};
const change = (value: unknown, type = 'change'): StateEventRecord => ({
	type,
	detail: { value },
});
const person = (before: unknown, after: unknown, events: StateEventRecord[]): StateRecord => ({
	kind: 'person',
	tag: 'x-field',
	element: 0,
	property: 'value',
	before,
	after,
	events,
});
const script = (
	before: unknown,
	after: unknown,
	events: StateEventRecord[] = [],
	assigned = after
): StateRecord => ({
	kind: 'script',
	tag: 'x-field',
	element: 0,
	property: 'value',
	before,
	after,
	assigned,
	events,
});
const claimed: StateRecord = {
	kind: 'claim',
	tag: 'x-field',
	element: 0,
	property: 'value',
	checked: true,
};
const codes = (guide: GuideComponent | undefined, records: StateRecord[], events?: string[]) =>
	checkComponentState(schema('x-field', events), guide, [{ story: 'x--default', records }], {}).map(
		(finding) => finding.code
	);
/** A play that holds every rule for a plain value. */
const good = [person('a', 'b', [change('b')]), script('b', 'a'), claimed];

describe('checkComponentState', () => {
	it('passes a play that holds every rule', () => {
		expect(codes(field, good)).toEqual([]);
	});

	it('asks a tag with a state property or event to declare it', () => {
		expect(codes(undefined, [])).toEqual(['MISSING_STATE_DECLARATION']);
		expect(codes({ tag: 'x-field', stateless: 'Shows a value.' }, [])).toEqual([]);
		expect(needsStateDeclaration({ ...schema('x-plain', []), properties: [] })).toBe(false);
		expect(needsStateDeclaration({ ...schema('x-open', []), properties: [{ name: 'open' }] })).toBe(
			true
		);
		expect(
			needsStateDeclaration({ ...schema('x-event', ['expanded-change']), properties: [] })
		).toBe(true);
	});

	it('wants a person window and a script window that change it, and a claim after the script', () => {
		expect(codes(field, [script('a', 'b'), claimed])).toEqual(['MISSING_PERSON_EVIDENCE']);
		expect(codes(field, [person('a', 'b', [change('b')])])).toEqual(['MISSING_SCRIPT_EVIDENCE']);
		expect(codes(field, [person('a', 'b', [change('b')]), script('b', 'a')])).toEqual([
			'MISSING_SCRIPT_EVIDENCE',
		]);
		// A claim before the write, or one without its check, does not count.
		expect(codes(field, [person('a', 'b', [change('b')]), claimed, script('b', 'a')])).toEqual([
			'MISSING_SCRIPT_EVIDENCE',
		]);
		expect(
			codes(field, [
				person('a', 'b', [change('b')]),
				script('b', 'a'),
				{ ...claimed, checked: false },
			])
		).toEqual(['MISSING_SCRIPT_EVIDENCE']);
	});

	it('flags a write that reads back otherwise, or leaves the form entry as it was', () => {
		expect(
			codes(field, [person('a', 'b', [change('b')]), script('b', 'A', [], 'a'), claimed])
		).toEqual(['STATE_NOT_APPLIED']);
		const stale: StateRecord = {
			...(script('b', 'a') as StateRecord & { kind: 'script' }),
			form: { before: [['crop', 'b']], after: [['crop', 'b']] },
		};
		expect(codes(field, [person('a', 'b', [change('b')]), stale, claimed])).toEqual([
			'STATE_NOT_APPLIED',
		]);
		expect(
			codes(field, [
				person('a', 'b', [change('b')]),
				{ ...stale, form: { before: [['crop', 'b']], after: [['crop', 'a']] } },
				claimed,
			])
		).toEqual([]);
	});

	it('flags a change a person made that announced nothing, or announced twice', () => {
		expect(codes(field, [person('a', 'b', []), script('b', 'a'), claimed])).toEqual([
			'STATE_NOT_ANNOUNCED',
		]);
		expect(
			codes(field, [person('a', 'b', [change('b'), change('b')]), script('b', 'a'), claimed])
		).toEqual(['STATE_ANNOUNCED_TWICE']);
		// Another event with the property in its detail announces it too.
		expect(
			codes(field, [
				person('a', 'b', [change('b'), { type: 'select-request', detail: { value: 'b' } }]),
				script('b', 'a'),
				claimed,
			])
		).toEqual(['STATE_ANNOUNCED_TWICE']);
	});

	it('allows the other event of the native pair once, when declared under also', () => {
		const paired: GuideComponent = {
			tag: 'x-field',
			state: [
				{ binds: 'control', property: 'value', event: 'change', also: ['input'], kind: 'text' },
			],
		};
		const both = person('a', 'b', [change('b', 'input'), change('b')]);
		expect(codes(paired, [both, script('b', 'a'), claimed])).toEqual([]);
		expect(codes(field, [both, script('b', 'a'), claimed])).toEqual(['STATE_ANNOUNCED_TWICE']);
	});

	it('flags a detail without the property, or with another value than it reads', () => {
		expect(
			codes(field, [
				person('a', 'b', [{ type: 'change', detail: null }]),
				script('b', 'a'),
				claimed,
			])
		).toEqual(['STATE_DETAIL_MISMATCH']);
		expect(codes(field, [person('a', 'b', [change('a')]), script('b', 'a'), claimed])).toEqual([
			'STATE_DETAIL_MISMATCH',
		]);
	});

	it('flags an announcement of nothing, except a commit after edits', () => {
		expect(codes(field, [...good, person('a', 'a', [change('a')])])).toEqual([
			'STATE_ANNOUNCED_UNCHANGED',
		]);
		const typed: GuideComponent = {
			tag: 'x-field',
			state: [
				{ binds: 'control', property: 'value', event: 'input', also: ['change'], kind: 'text' },
			],
		};
		const edit = person('', 'x', [change('x', 'input')]);
		const commit = person('x', 'x', [change('x')]);
		expect(codes(typed, [edit, commit, script('x', 'y'), claimed])).toEqual([]);
		// A second commit with no edit since the last one announces nothing.
		expect(codes(typed, [edit, commit, commit, script('x', 'y'), claimed])).toEqual([
			'STATE_ANNOUNCED_UNCHANGED',
		]);
	});

	it('allows a commit only on a field announcing on both input and change, after an edit', () => {
		const typed: GuideComponent = {
			tag: 'x-field',
			state: [
				{ binds: 'control', property: 'value', event: 'input', also: ['change'], kind: 'text' },
			],
		};
		const edit = person('', 'x', [change('x', 'input')]);
		const commit = person('x', 'x', [change('x')]);
		// Without `change` in its pair, a `change` that announces nothing is not a commit.
		const editsOnly: GuideComponent = {
			tag: 'x-field',
			state: [{ binds: 'control', property: 'value', event: 'input', kind: 'text' }],
		};
		expect(codes(editsOnly, [edit, commit, script('x', 'y'), claimed])).toContain(
			'STATE_ANNOUNCED_UNCHANGED'
		);
		// A `change` in the edit's own window commits it, whatever the order of the two.
		const both = person('', 'x', [change('x'), change('x', 'input')]);
		expect(codes(typed, [both, commit, script('x', 'y'), claimed])).toEqual([
			'STATE_ANNOUNCED_UNCHANGED',
		]);
		// A script's write is not an edit a commit can follow.
		expect(
			codes(typed, [edit, script('x', 'y'), claimed, person('y', 'y', [change('y')])])
		).toEqual(['STATE_ANNOUNCED_UNCHANGED']);
	});

	it('names the event that may not announce an unchanged value, not an allowed commit', () => {
		const typed: GuideComponent = {
			tag: 'x-field',
			state: [
				{ binds: 'control', property: 'value', event: 'input', also: ['change'], kind: 'text' },
			],
		};
		const findings = checkComponentState(
			schema('x-field', ['input', 'change']),
			typed,
			[
				{
					story: 'x--a',
					records: [
						person('', 'x', [change('x', 'input')]),
						person('x', 'x', [change('x'), { type: 'select-request', detail: { value: 'x' } }]),
						script('x', 'y'),
						claimed,
					],
				},
			],
			{}
		);
		expect(
			findings
				.filter((finding) => finding.code === 'STATE_ANNOUNCED_UNCHANGED')
				.map((finding) => finding.message)
		).toEqual(["A person's action left <x-field>'s value as it was and emitted 'select-request'."]);
	});

	it('counts a claim only for the script window just before it', () => {
		expect(codes(field, [script('a', 'b'), person('b', 'a', [change('a')]), claimed])).toEqual([
			'MISSING_SCRIPT_EVIDENCE',
		]);
		// Nor for a write that changed nothing, after one that did.
		expect(
			codes(field, [person('a', 'b', [change('b')]), script('b', 'a'), script('a', 'a'), claimed])
		).toEqual(['MISSING_SCRIPT_EVIDENCE']);
	});

	it('holds a shared event to each property, and leaves an event announcing nothing alone', () => {
		const range: GuideComponent = {
			tag: 'x-field',
			state: [
				{ binds: 'view', property: 'start', event: 'range-change' },
				{ binds: 'view', property: 'end', event: 'range-change' },
			],
		};
		const ranged = (property: string, before: number, after: number): StateRecord[] => {
			const detail = { start: 1, end: 5, [property]: after };
			return [
				{ ...person(before, after, [{ type: 'range-change', detail }]), property },
				{ ...script(after, before), property },
				{ ...claimed, property },
			];
		};
		expect(
			checkComponentState(
				{
					...schema('x-field', ['range-change']),
					properties: [{ name: 'start' }, { name: 'end' }],
				},
				range,
				[{ story: 'x--a', records: [...ranged('start', 0, 1), ...ranged('end', 9, 5)] }],
				{}
			)
		).toEqual([]);
		const closing = { type: 'open-change', detail: { open: false } };
		expect(
			codes(field, [person('a', 'b', [change('b'), closing]), script('b', 'a'), claimed])
		).toEqual([]);
	});

	it('flags a script write that emits anything', () => {
		expect(
			codes(field, [person('a', 'b', [change('b')]), script('b', 'a', [change('a')]), claimed])
		).toEqual(['STATE_WRITE_NOT_QUIET']);
	});

	describe('a lifecycle entry', () => {
		const opened = (reason: unknown = 'trigger') =>
			person(false, true, [{ type: 'open-change', detail: { value: true, reason } }]);
		const echo = (value: unknown, extra: Record<string, unknown> = {}): StateEventRecord => ({
			type: 'open-change',
			detail: { value, ...extra },
		});
		const lifecycle = (records: StateRecord[]) =>
			codes(overlay, records, ['open-change', 'dismiss']);

		it('passes a reasoned person change and one echo of a write', () => {
			expect(lifecycle([opened(), script(true, false, [echo(false)]), claimed])).toEqual([]);
		});

		it('flags a write that changes it with no echo, or echoes twice', () => {
			expect(lifecycle([opened(), script(true, false), claimed])).toEqual(['STATE_NOT_ANNOUNCED']);
			expect(
				lifecycle([opened(), script(true, false, [echo(false), echo(false)]), claimed])
			).toEqual(['STATE_ANNOUNCED_TWICE']);
		});

		it('wants the reason as a string', () => {
			expect(lifecycle([opened(['trigger']), script(true, false, [echo(false)]), claimed])).toEqual(
				['STATE_DETAIL_MISMATCH']
			);
		});

		it('wants a reason on a person change and none on the echo', () => {
			expect(lifecycle([opened('elsewhere'), script(true, false, [echo(false)]), claimed])).toEqual(
				['STATE_DETAIL_MISMATCH']
			);
			expect(
				lifecycle([opened(), script(true, false, [echo(false, { reason: 'trigger' })]), claimed])
			).toEqual(['STATE_DETAIL_MISMATCH']);
		});

		it('flags an echo of a write that changes nothing, and another event beside the echo', () => {
			expect(
				lifecycle([
					opened(),
					script(true, false, [echo(false)]),
					claimed,
					script(false, false, [echo(false)]),
				])
			).toEqual(['STATE_ANNOUNCED_UNCHANGED']);
			expect(
				lifecycle([
					opened(),
					script(true, false, [echo(false), { type: 'dismiss', detail: null }]),
					claimed,
				])
			).toEqual(['STATE_WRITE_NOT_QUIET']);
		});
	});

	it('reports each code once per property, naming the first story', () => {
		const findings = checkComponentState(
			schema('x-field'),
			field,
			[
				{ story: 'x--a', records: [person('a', 'b', []), script('b', 'a'), claimed] },
				{ story: 'x--b', records: [person('a', 'b', [])] },
			],
			{ file: './x-field.stories.ts' }
		);
		expect(findings).toEqual([
			{
				code: 'STATE_NOT_ANNOUNCED',
				message: "A person changed <x-field>'s value and 'change' did not come from the host.",
				component: 'x-field',
				property: 'value',
				story: 'x--a',
				file: './x-field.stories.ts',
			},
		]);
	});
});

describe('stateWatch', () => {
	it('watches the manifest events, the declared ones and the native pair', () => {
		expect(
			stateWatch(schema('x-field', ['remove']), [
				{ binds: 'view', property: 'files', event: 'files-change', also: ['input'] },
				{ binds: 'control', property: 'value', event: 'change', kind: 'text' },
			])
		).toEqual({ watched: ['change', 'files-change', 'input', 'remove'], controls: ['value'] });
	});
});

describe('runContract with guides', () => {
	it('holds a tag whose manifest module has no path to its state, with no story file', async () => {
		const config = {
			root: '/project',
			manifestDirectory: '/project',
			config: { guides: ['src/*.guide.json'] },
			entries: [],
			schemas: { 'x-field': schema('x-field') },
			guides: { files: [], components: [], rules: [], problems: [] },
		} as unknown as LoadedConfig;
		const run = await runContract(
			{
				config,
				prepare: async () => {},
				inspect: async () => {
					throw new Error('No stories here.');
				},
				runStory: async () => {
					throw new Error('No stories here.');
				},
			},
			{}
		);
		expect(run.rules).toEqual(['fastbot-parity@1', 'component-state@1']);
		expect(run.findings.map(({ code, component, file }) => ({ code, component, file }))).toEqual([
			{ code: 'MISSING_STATE_DECLARATION', component: 'x-field', file: undefined },
		]);
	});
});
