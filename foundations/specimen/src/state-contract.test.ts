import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeState } from './browser/state.js';
import type { LoadedConfig } from './config.js';
import { runContract } from './contract.js';
import type { GuideComponent } from './guide-schema.js';
import type { ComponentSchema } from './plugin.js';
import { checkComponentState, needsStateDeclaration, stateWatch } from './state-contract.js';
import type {
	ContractRun,
	InspectResult,
	StateEventRecord,
	StateRecord,
	StoryOutcome,
} from './types.js';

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

	it('does not count a protected field as a state property', () => {
		const open = { ...schema('x-open', []), properties: [{ name: 'open' }] };
		expect(needsStateDeclaration(open, ['open'])).toBe(false);
		expect(checkComponentState(open, undefined, [], {}, ['open'])).toEqual([]);
		// A protected field leaves a public event's ask in place.
		expect(needsStateDeclaration({ ...open, events: [{ name: 'open-change' }] }, ['open'])).toBe(
			true
		);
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

	it('tells the text [undefined] from undefined in a detail and a value (#4359)', () => {
		// Each value as the recorder gives it and the page hands it over, through JSON.
		const recorded = (value: unknown) => JSON.parse(JSON.stringify(describeState(value)));
		const none = recorded(undefined);
		const text = recorded('[undefined]');
		// The edit's new text and its detail are both the literal text: announced as it reads.
		expect(codes(field, [person(none, text, [change(text)]), script('b', 'a'), claimed])).toEqual(
			[]
		);
		// A detail holding undefined does not announce the text, nor the text undefined.
		expect(codes(field, [person('a', text, [change(none)]), script('b', 'a'), claimed])).toEqual([
			'STATE_DETAIL_MISMATCH',
		]);
		expect(codes(field, [person('a', none, [change(text)]), script('b', 'a'), claimed])).toEqual([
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
				{ ...claimed, property } as StateRecord,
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

describe('one action, several properties', () => {
	const range: GuideComponent = {
		tag: 'x-field',
		state: [
			{ binds: 'view', property: 'start', event: 'change' },
			{ binds: 'view', property: 'end', event: 'change' },
		],
	};
	const window = (
		property: string,
		before: number,
		after: number,
		detail: Record<string, unknown>,
		siblings: Record<string, { before: unknown; after: unknown }>
	): StateRecord => ({
		kind: 'person',
		tag: 'x-field',
		element: 0,
		property,
		before,
		after,
		siblings,
		events: [{ type: 'change', detail }],
	});
	const rest = (property: string, before: number, after: number): StateRecord[] => [
		{ ...(script(before, after) as object), property } as StateRecord,
		{ ...claimed, property } as StateRecord,
	];
	const play = (detail: Record<string, unknown>) => [
		window('start', 1, 2, detail, { end: { before: 5, after: 6 } }),
		window('end', 6, 7, { end: 7 }, { start: { before: 2, after: 2 } }),
		...rest('start', 2, 1),
		...rest('end', 7, 9),
	];
	const rangeCodes = (records: StateRecord[]) =>
		checkComponentState(schema('x-field'), range, [{ story: 'x--default', records }], {}).map(
			(finding) => `${finding.property} ${finding.code}`
		);

	it('checks a sibling the same action changed against the shared detail', () => {
		expect(rangeCodes(play({ start: 2 }))).toEqual(['end STATE_DETAIL_MISMATCH']);
	});

	it('passes one emission whose detail holds each property it changed', () => {
		expect(rangeCodes(play({ start: 2, end: 6 }))).toEqual([]);
	});

	/** The codes other than missing evidence, for a guide and one play's windows. */
	const ruleCodes = (guide: GuideComponent, records: StateRecord[]) =>
		checkComponentState(schema('x-field'), guide, [{ story: 'x--default', records }], {})
			.filter((finding) => !finding.code.startsWith('MISSING_'))
			.map((finding) => `${finding.property} ${finding.code}`);
	const event = (type: string, detail: Record<string, unknown>) => ({ type, detail });

	it("leaves another property's own event to that property", () => {
		const picker: GuideComponent = {
			tag: 'x-field',
			state: [
				{ binds: 'view', property: 'value', event: 'change' },
				{ binds: 'view', property: 'open', event: 'open-change' },
			],
		};
		// Choosing closes the list: each property emits its own event once.
		expect(
			ruleCodes(
				picker,
				[window('value', 0, 1, {}, { open: { before: true, after: false } })].map((record) => ({
					...record,
					events: [event('change', { value: 1 }), event('open-change', { open: false })],
				})) as StateRecord[]
			)
		).toEqual([]);
	});

	it('passes a shared event when only the sibling changed', () => {
		expect(
			ruleCodes(range, [window('start', 2, 2, { end: 4 }, { end: { before: 3, after: 4 } })])
		).toEqual([]);
	});

	it('holds an event that names no property to the window it came in', () => {
		const fields: GuideComponent = {
			tag: 'x-field',
			state: [
				{ binds: 'view', property: 'start', event: 'input', also: ['change'] },
				{ binds: 'view', property: 'end', event: 'input', also: ['change'] },
			],
		};
		// A native `input` leaking at a bound, with no detail, while nothing changed.
		expect(
			ruleCodes(fields, [
				{
					...window('start', 2, 2, {}, { end: { before: 6, after: 6 } }),
					events: [{ type: 'input', detail: null }],
				} as StateRecord,
			])
		).toEqual(['start STATE_DETAIL_MISMATCH', 'start STATE_ANNOUNCED_UNCHANGED']);
		const picker: GuideComponent = {
			tag: 'x-field',
			state: [
				{ binds: 'view', property: 'value', event: 'change' },
				{ binds: 'view', property: 'open', event: 'open-change' },
			],
		};
		expect(
			ruleCodes(picker, [
				{
					...window('open', 0, 1, {}, { value: { before: 'a', after: 'a' } }),
					events: [event('open-change', { open: 1 }), { type: 'change', detail: null }],
				} as StateRecord,
			])
		).toEqual(['open STATE_ANNOUNCED_TWICE']);
	});

	it("clears a sibling's pending edit when a commit names it", () => {
		const fields: GuideComponent = {
			tag: 'x-field',
			state: [
				{ binds: 'view', property: 'start', event: 'input', also: ['change'] },
				{ binds: 'view', property: 'end', event: 'input', also: ['change'] },
			],
		};
		const at = (
			property: string,
			before: number,
			after: number,
			siblings: Record<string, { before: unknown; after: unknown }>,
			events: StateEventRecord[]
		): StateRecord => ({ ...window(property, before, after, {}, siblings), events }) as StateRecord;
		expect(
			ruleCodes(fields, [
				at('start', 1, 2, { end: { before: 5, after: 6 } }, [event('input', { start: 2, end: 6 })]),
				at('start', 2, 2, { end: { before: 6, after: 6 } }, [
					event('change', { start: 2, end: 6 }),
				]),
				// A second commit with no edit since the first.
				at('end', 6, 6, { start: { before: 2, after: 2 } }, [event('change', { end: 6 })]),
			])
		).toEqual(['end STATE_ANNOUNCED_UNCHANGED']);
		// A `change` that names no property commits nothing of the sibling's.
		expect(
			ruleCodes(fields, [
				at('end', 5, 6, { start: { before: 2, after: 2 } }, [event('input', { end: 6 })]),
				at('start', 2, 2, { end: { before: 6, after: 6 } }, [{ type: 'change', detail: null }]),
				at('end', 6, 6, { start: { before: 2, after: 2 } }, [event('change', { end: 6 })]),
			])
		).toEqual(['start STATE_DETAIL_MISMATCH', 'start STATE_ANNOUNCED_UNCHANGED']);
	});
});

describe('the input and change pair', () => {
	const paired: GuideComponent = {
		tag: 'x-field',
		state: [{ binds: 'view', property: 'value', event: 'input', also: ['change'] }],
	};
	const pair = (input: unknown, change: unknown) =>
		codes(
			paired,
			[
				person('a', 'b', [
					{ type: 'input', detail: input },
					{ type: 'change', detail: change },
				]),
				script('b', 'a'),
				claimed,
			],
			['input', 'change']
		);

	it('flags a pair whose details differ', () => {
		expect(pair({ value: 'b', id: 1 }, { value: 'b', id: 2 })).toEqual(['STATE_DETAIL_MISMATCH']);
	});

	it('passes a pair carrying one detail', () => {
		expect(pair({ value: 'b', id: 1 }, { value: 'b', id: 1 })).toEqual([]);
	});
});

describe('stateWatch', () => {
	it('watches the manifest events, the declared ones and the native pair', () => {
		expect(
			stateWatch(schema('x-field', ['remove']), [
				{ binds: 'view', property: 'files', event: 'files-change', also: ['input'] },
				{ binds: 'control', property: 'value', event: 'change', kind: 'text' },
			])
		).toEqual({
			watched: ['change', 'files-change', 'input', 'remove'],
			properties: ['files', 'value'],
			controls: ['value'],
		});
	});

	it("watches every tag's events it is given, so a child's event that leaks out is seen", () => {
		expect(
			stateWatch(
				schema('x-field'),
				[{ binds: 'view', property: 'value', event: 'change' }],
				['change', 'select-request']
			).watched
		).toEqual(['change', 'input', 'select-request']);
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

	const contractOf = (settings: Record<string, unknown>) =>
		runContract(
			{
				config: {
					root: '/project',
					manifestDirectory: '/project',
					config: settings,
					entries: [],
					schemas: { 'x-field': schema('x-field') },
					guides: { files: [], components: [], rules: [], problems: [] },
				} as unknown as LoadedConfig,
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

	describe('a state member a plugin could add', () => {
		const guide = {
			tag: 'x-field',
			file: './src/x-field.guide.json',
			state: [{ binds: 'view', property: 'from-plugin', event: 'change' }],
		};
		const deferred = {
			severity: 'deferred',
			code: 'GUIDE_UNKNOWN_MEMBER',
			message: "'x-field' has no public property 'from-plugin'",
			file: './src/x-field.guide.json',
			field: 'state[0].property',
		};
		let project: string;
		beforeAll(async () => {
			project = await mkdtemp(join(tmpdir(), 'specimen-state-settle-'));
			await mkdir(join(project, 'src'));
			await writeFile(join(project, 'src', 'x-field.stories.ts'), 'export default {};');
		});
		afterAll(() => rm(project, { recursive: true, force: true, maxRetries: 10 }));

		/** The contract on x-field's story file, with the page's schema for it from `page`. */
		const settle = (
			page: ComponentSchema | null,
			declared: Record<string, unknown> = guide,
			problems: Record<string, unknown>[] = [deferred]
		) =>
			runContract(
				{
					config: {
						root: project,
						manifestDirectory: project,
						plugins: [join(project, 'plugin.js')],
						config: { guides: ['src/*.guide.json'] },
						entries: [
							{
								id: 'x-field--default',
								module: './src/x-field.stories.ts',
								exportName: 'Default',
								title: 'X Field',
								story: { name: 'Default', tags: ['autodocs'] },
							},
						],
						schemas: { 'x-field': { ...schema('x-field'), module: 'src/x-field.ts' } },
						guides: { files: [], components: [declared], rules: [], problems },
					} as unknown as LoadedConfig,
					prepare: async () => {},
					inspect: async (id) =>
						({
							id,
							component: 'x-field',
							schema: page,
							story: { parameters: {}, projectPolicy: 'error' },
						}) as unknown as InspectResult,
					runStory: async () => ({
						outcome: {
							status: 'passed',
							play: 'ran',
							failures: [],
							a11y: { policy: 'error' },
						} as unknown as StoryOutcome,
						observation: null,
					}),
				},
				{}
			);
		const unknown = (run: ContractRun) =>
			run.findings.filter((finding) => finding.code === 'GUIDE_UNKNOWN_MEMBER');

		it('is settled when the page has it', async () => {
			const page = schema('x-field');
			page.properties.push({ name: 'from-plugin' });
			expect(unknown(await settle(page))).toEqual([]);
		});

		it('is an error when the page lacks it too', async () => {
			const run = await settle(schema('x-field'));
			expect(unknown(run)).toEqual([
				{
					code: 'GUIDE_UNKNOWN_MEMBER',
					severity: 'error',
					message:
						"'x-field' has no public property 'from-plugin' in the page either (state[0].property).",
					suggestion: expect.any(String),
					component: 'x-field',
					file: './src/x-field.guide.json',
				},
			]);
			expect(run.valid).toBe(false);
		});

		it('settles a deferred event the same way', async () => {
			const declared = {
				...guide,
				state: [{ binds: 'view', property: 'value', event: 'value-change' }],
			};
			const problem = {
				...deferred,
				message: "'x-field' has no event 'value-change'",
				field: 'state[0].event',
			};
			const page = schema('x-field');
			expect(unknown(await settle(page, declared, [problem]))).toHaveLength(1);
			page.events.push({ name: 'value-change' });
			expect(unknown(await settle(page, declared, [problem]))).toEqual([]);
		});

		it('is an error when no story reports the page schema', async () => {
			expect(
				unknown(await settle(null)).map(({ severity, message }) => ({ severity, message }))
			).toEqual([
				{
					severity: 'error',
					message:
						"'x-field' has no public property 'from-plugin' and no story of the tag reports its page schema (state[0].property).",
				},
			]);
		});
	});

	it("does not ask for a declaration when a tag's only state property is protected", async () => {
		const open = { ...schema('x-open', []), properties: [{ name: 'open' }] };
		const run = (protectedFields?: Record<string, string[]>) =>
			runContract(
				{
					config: {
						root: '/project',
						manifestDirectory: '/project',
						config: { guides: ['src/*.guide.json'] },
						entries: [],
						schemas: { 'x-open': open },
						...(protectedFields ? { protectedFields } : {}),
						guides: { files: [], components: [], rules: [], problems: [] },
					} as unknown as LoadedConfig,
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
		expect((await run()).findings.map((finding) => finding.code)).toEqual([
			'MISSING_STATE_DECLARATION',
		]);
		expect((await run({ 'x-open': ['open'] })).findings).toEqual([]);
	});

	it('leaves the state rules off for a project with guide sources and no guides key', async () => {
		const run = await contractOf({ guideSources: ['rules.source.mjs'] });
		expect(run.rules).toEqual(['fastbot-parity@1']);
		expect(run.findings).toEqual([]);
	});

	it('refuses a held tag that names an inherited property, not a tag', async () => {
		await expect(
			contractOf({ guides: ['src/*.guide.json'], contract: { state: { error: ['constructor'] } } })
		).rejects.toThrow('contract.state.error names <constructor>');
	});

	it('refuses a tag held at error that the manifest does not describe', async () => {
		await expect(
			contractOf({ guides: ['src/*.guide.json'], contract: { state: { error: ['x-missing'] } } })
		).rejects.toThrow(
			'contract.state.error names <x-missing>, which the manifest does not describe; correct the tag or remove it.'
		);
	});
});
