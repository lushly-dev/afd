/**
 * The conformance corpus's base packs, one per format version a reader still reads, and the
 * hand-written cases for the refinements a JSON Schema walk cannot write.
 *
 * Each base is the exported example of `fixtures/pack/` grown until every key and every branch the
 * format's schemas allow appears at least once, so the generator (`pack-conformance.ts`) finds a
 * value to change at every place a schema constrains. When a schema gains a key, the generator
 * names the place no base reaches, and the base grows here.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, type PackStamp, packCatalog } from '../src/pack.js';
import type { ConformanceEdit, ConformanceProblem } from './pack-conformance-apply.js';

type Json = Record<string, unknown>;

const committed = fileURLToPath(new URL('./pack/committed/', import.meta.url));

function readCommitted(): Map<string, Json> {
	const files = new Map<string, Json>();
	for (const entry of readdirSync(committed, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const full = join(entry.parentPath, entry.name);
		files.set(
			relative(committed, full).split(sep).join('/'),
			JSON.parse(readFileSync(full, 'utf8')) as Json
		);
	}
	return files;
}

const digestOf = (hex: string) => `sha256:${hex.repeat(64 / hex.length)}`;
const STAMP: PackStamp = {
	title: 'Example components',
	package: { name: 'example-components', version: '1.0.0' },
	prefix: 'example-',
	revision: '1234567890abcdef1234567890abcdef12345678',
};
const VIEWPORT = { minWidth: 320, maxWidth: 1280, minHeight: 240, maxHeight: 960 };

const component = (files: Map<string, Json>, tag: string) =>
	files.get(`data/example/components/${tag}.json`) as Json & {
		api: { attributes: Json[] };
		a11y: { axe: Json };
		patterns?: { keep: Json[]; contexts?: Json }[];
	};

/** The committed files of the format 2 base: the example and every key it lacks. */
function committedV2(): Map<string, Json> {
	const files = readCommitted();
	const field = component(files, 'example-field');
	field.themes = {
		basis: 'declared',
		reason: 'Not yet drawn for high contrast.',
		supported: ['dark', 'light'],
	};
	field.a11y.axe.exceptions = ['color-contrast'];
	const attributes = field.api.attributes;
	(attributes.find((item) => item.name === 'label') as Json).default = null;
	attributes.splice(3, 0, {
		basis: 'declared',
		default: 0,
		name: 'maxlength',
		property: 'maxLength',
		type: 'number',
		values: [
			{ basis: 'declared', value: null },
			{ basis: 'declared', value: 0 },
			{ basis: 'declared', value: true },
		],
	});
	const fieldPattern = (field.patterns ?? [])[0] as { keep: Json[]; contexts?: Json };
	fieldPattern.contexts = {
		reason: 'Measured in a page column.',
		themes: ['dark', 'light'],
		viewport: { ...VIEWPORT },
	};
	const clearHint = fieldPattern.keep.find((item) => item.id === 'pattern.field.clear-hint');
	Object.assign(clearHint as Json, {
		basis: 'out-of-context',
		reason: 'The hint text is the author’s.',
	});

	const select = files.get('data/example/patterns/select.json') as Json & {
		useWhen: Json[];
		avoidWhen: Json[];
		customize: Json[];
		keep: Json[];
		setups: { default: { targets: Json } };
		gates: Json;
		implementations: Json[];
	};
	select.approvalStatus = 'approved';
	(select.useWhen[0] as Json).approvalStatus = 'approved';
	(select.avoidWhen[0] as Json).approvalStatus = 'deprecated';
	(select.customize[0] as Json).approvalStatus = 'proposed';
	(select.keep[0] as Json).approvalStatus = 'proposed';
	select.derivedFrom = {
		declined: { 'pattern.field.edits-value': digestOf('2') },
		library: 'example',
		pattern: 'field',
		revision: digestOf('0'),
		statements: { 'pattern.field.named': digestOf('1') },
		version: '1.0.0',
	};
	select.waivedKeep = [{ id: 'pattern.field.clear-hint', reason: 'A select needs no hint.' }];
	select.setups.default.targets.small = { nameContains: 'Small', role: 'option' };
	select.gates.conformance = {
		context: {
			container: { height: 400, width: 600 },
			locale: 'en-US',
			motion: 'settled',
			reducedMotion: 'reduce',
			theme: 'dark',
			viewport: { height: 800, width: 1280 },
		},
		scenario: [
			{ action: { click: 'control' }, id: 'click' },
			{ action: { focus: 'control' }, id: 'focus' },
			{ action: { hover: 'medium' }, id: 'hover' },
			{ action: { fill: 'control', value: 'm' }, id: 'fill' },
			{ action: { press: 'Enter', target: 'control' }, id: 'press' },
			{
				expect: {
					absent: false,
					event: 'change',
					since: 'click',
					target: 'control',
					timeoutMs: 500,
				},
				id: 'changed',
			},
			{
				expect: { form: { name: 'size', value: 'm' }, target: 'control', timeoutMs: 500 },
				id: 'form',
			},
			{ expect: { form: { name: 'size', value: null }, target: 'control' }, id: 'form-empty' },
			{ expect: { target: 'control', timeoutMs: 500, validity: { valid: true } }, id: 'valid' },
			{
				expect: {
					a11y: {
						checked: false,
						disabled: false,
						expanded: false,
						invalid: false,
						level: 1,
						nameContains: 'Size',
						nameNonEmpty: true,
						pressed: false,
						readonly: false,
						required: false,
						role: 'combobox',
						selected: false,
					},
					target: 'control',
					timeoutMs: 500,
				},
				id: 'states',
			},
			{
				expect: {
					a11y: { checked: 'mixed', invalid: 'grammar', name: 'Medium', pressed: 'mixed' },
					target: 'medium',
				},
				id: 'mixed',
			},
			{ expect: { a11y: { invalid: 'spelling' }, target: 'medium' }, id: 'spelling' },
			{ expect: { focus: true, target: 'control', timeoutMs: 500 }, id: 'focused' },
			{
				expect: {
					layout: { minHeight: 36, minWidth: 120, noOuterMargin: true, noOverflow: true },
					target: 'control',
					timeoutMs: 500,
				},
				id: 'sized',
			},
		],
		setup: 'default',
	};
	select.implementations.push(
		{ kind: 'copy', linkage: 'copy', name: 'compact' },
		{ kind: 'copy', linkage: 'copy', name: 'wide' }
	);

	const retired = (pattern: string, replacedBy: string, revision: string): Json => ({
		avoidWhen: [],
		customize: [],
		derivedFrom: {
			library: 'example',
			pattern: 'select',
			revision,
			statements: {},
			version: '1.0.0',
		},
		facets: {},
		format: 2,
		gates: {},
		implementations: [],
		keep: [],
		pattern,
		replacedBy,
		scope: 'composition',
		setups: {},
		status: 'deprecated',
		useWhen: [],
	});
	files.set('data/example/patterns/combo.json', retired('combo', 'select', STAMP.revision ?? ''));
	files.set(
		'data/example/patterns/picker.json',
		retired('picker', 'example/select', digestOf('5'))
	);

	files.set('data/example/patterns/select/compact.json', {
		approvalStatus: 'approved',
		changeNote: 'A narrower popup.',
		contexts: { reason: 'Measured in a toolbar.', themes: ['light'], viewport: { ...VIEWPORT } },
		css: 'example-select { inline-size: 12ch; }',
		dependencies: ['example-option', 'example-select'],
		fingerprint: digestOf('4'),
		format: 2,
		html: '<example-select label="Size">\n\t<example-option value="s">Small</example-option>\n</example-select>',
		keep: [
			{ basis: 'verified', id: 'pattern.select.named' },
			{ basis: 'ungated', id: 'pattern.select.escape-closes' },
			{
				basis: 'out-of-context',
				id: 'pattern.select.fits-narrow',
				reason: 'A toolbar is never narrow.',
			},
		],
		name: 'compact',
		origin: { checkpoint: 'After the popup opens.', id: 'example-select--default' },
		pattern: 'select',
		revision: digestOf('3'),
		setup: 'default',
		status: 'stable',
		themeStylesheet: 'theme.css',
		tokens: ['--example-field-width'],
	});
	files.set('data/example/patterns/select/wide.json', {
		css: '',
		dependencies: [],
		fingerprint: digestOf('6'),
		format: 2,
		html: '<example-select label="Size"></example-select>',
		keep: [],
		name: 'wide',
		origin: { id: 'example-select--wide' },
		pattern: 'select',
		replacedBy: 'compact',
		revision: digestOf('7'),
		status: 'deprecated',
		tokens: [],
	});
	return files;
}

/** The committed files of the format 1 base: format 2's components and rules, without patterns. */
function committedV1(): Map<string, Json> {
	const files = new Map<string, Json>();
	for (const [path, value] of committedV2()) {
		if (path.includes('/patterns/')) continue;
		const { patterns: _patterns, ...rest } = value;
		files.set(path, { ...rest, format: 1 });
	}
	return files;
}

function exported(files: Map<string, Json>, stamp: PackStamp): Map<string, Uint8Array> {
	const bytes = new Map<string, Uint8Array>();
	for (const [path, value] of [...files].sort(([a], [b]) => (a < b ? -1 : 1)))
		bytes.set(path, new TextEncoder().encode(canonicalJson(value)));
	bytes.set(
		'data/example/library.json',
		new TextEncoder().encode(packCatalog(bytes, 'example', stamp))
	);
	return bytes;
}

/** The versions a reader still reads, each with its base pack in the exported form. */
export function conformanceBases(): Record<'v1' | 'v2', Map<string, Uint8Array>> {
	return {
		v1: exported(committedV1(), STAMP),
		v2: exported(committedV2(), {
			...STAMP,
			patternBindings: { 'example/field': 'example/select' },
		}),
	};
}

/** A case written by hand: a refinement, or a rule no single schema holds. */
export interface HandCase {
	name: string;
	base: 'v1' | 'v2';
	description: string;
	edits: ConformanceEdit[];
	/** Why a file-at-a-time JSON Schema check accepts this case although `checkPack` refuses it. */
	jsonSchema?: string;
	/** A reader meant to answer otherwise than `checkPack`, with its answer and why. */
	readers?: Record<string, ReaderDifference>;
}

/** Where one reader is meant to answer a case otherwise than `checkPack`. */
export interface ReaderDifference {
	problems: ConformanceProblem[];
	/** Why, and the issue that tracks it. */
	reason: string;
}

/**
 * A refinement in the Zod schemas, by file kind, format and the place it sits (`*` for any item or
 * map value), and how the corpus covers it: by hand cases, or by the JSON Schema keyword Zod
 * writes for it, which the generator turns into cases like any other.
 */
export interface Refinement {
	kind: 'component' | 'rules' | 'library' | 'pattern' | 'copy';
	format: 1 | 2;
	at: string;
	count: number;
	/** The JSON Schema keyword the generator turns into cases, the hand cases, or both. */
	covered: { keyword?: string; cases?: string[] };
}

const C = (tag: string) => `data/example/components/${tag}.json`;
const P = (pattern: string) => `data/example/patterns/${pattern}.json`;
const COPY = 'data/example/patterns/select/compact.json';
const CATALOG = 'data/example/library.json';
const ORDER = 'JSON Schema states no comparison between two values';

const both = (
	name: string,
	description: string,
	edits: ConformanceEdit[],
	jsonSchema?: string
): HandCase[] =>
	(['v1', 'v2'] as const).map((base) => ({
		name: `${base}:${name}`,
		base,
		description,
		edits,
		...(jsonSchema ? { jsonSchema } : {}),
	}));
const v2 = (name: string, description: string, edits: ConformanceEdit[], jsonSchema?: string) => ({
	name: `v2:${name}`,
	base: 'v2' as const,
	description,
	edits,
	...(jsonSchema ? { jsonSchema } : {}),
});

const committedText = (path: string) => readFileSync(join(committed, path), 'utf8');

export const HAND_CASES: HandCase[] = [
	...both(
		'component-replaced-by-not-deprecated',
		'A component that is not deprecated names a replacement.',
		[{ op: 'set', path: C('example-dropdown'), at: '/status', value: 'stable' }]
	),
	...both('gap-unobserved-without-section', 'An unobserved gap does not name its section.', [
		{ op: 'remove', path: C('example-select'), at: '/gaps/0/section' },
	]),
	...both('gap-unobserved-without-name', 'An unobserved gap does not name its member.', [
		{ op: 'remove', path: C('example-select'), at: '/gaps/0/name' },
	]),
	...both('gap-other-with-member', 'A gap of another kind names a member.', [
		{ op: 'set', path: C('example-option'), at: '/gaps/0/name', value: 'value' },
	]),
	...both('gap-other-with-section', 'A gap of another kind names a section.', [
		{ op: 'set', path: C('example-option'), at: '/gaps/0/section', value: 'attributes' },
	]),
	v2('keep-out-of-context-without-reason', 'An out-of-context keep basis gives no reason.', [
		{ op: 'remove', path: C('example-field'), at: '/patterns/0/keep/3/reason' },
	]),
	v2('keep-verified-with-reason', 'A verified keep basis gives a reason.', [
		{ op: 'set', path: C('example-field'), at: '/patterns/0/keep/0/reason', value: 'Checked.' },
	]),
	v2(
		'contexts-neither-viewport-nor-themes',
		'Implementation contexts name neither a viewport nor themes.',
		[
			{ op: 'remove', path: C('example-field'), at: '/patterns/0/contexts/viewport' },
			{ op: 'remove', path: C('example-field'), at: '/patterns/0/contexts/themes' },
		]
	),
	v2(
		'viewport-width-inverted',
		'A viewport whose largest width is below its smallest.',
		[
			{
				op: 'set',
				path: C('example-field'),
				at: '/patterns/0/contexts/viewport/maxWidth',
				value: 319,
			},
		],
		ORDER
	),
	v2(
		'viewport-height-inverted',
		'A viewport whose largest height is below its smallest.',
		[
			{
				op: 'set',
				path: C('example-field'),
				at: '/patterns/0/contexts/viewport/maxHeight',
				value: 239,
			},
		],
		ORDER
	),
	v2(
		'pattern-replaced-by-not-deprecated',
		'A pattern that is not deprecated names a replacement.',
		[{ op: 'set', path: P('combo'), at: '/status', value: 'stable' }]
	),
	v2('target-two-names', 'A target gives both an exact name and a name prefix.', [
		{
			op: 'set',
			path: P('select'),
			at: '/setups/default/targets/medium/nameStartsWith',
			value: 'Med',
		},
	]),
	v2('target-name-and-contains', 'A target gives both an exact name and a contained name.', [
		{
			op: 'set',
			path: P('select'),
			at: '/setups/default/targets/medium/nameContains',
			value: 'ed',
		},
	]),
	v2('target-prefix-and-contains', 'A target gives both a name prefix and a contained name.', [
		{
			op: 'set',
			path: P('select'),
			at: '/setups/default/targets/control/nameContains',
			value: 'iz',
		},
	]),
	v2(
		'a11y-name-and-non-empty',
		'An accessibility expectation asks for a name and a non-empty one.',
		[
			{
				op: 'set',
				path: P('select'),
				at: '/gates/conformance/scenario/10/expect/a11y/nameNonEmpty',
				value: true,
			},
		]
	),
	v2('a11y-name-and-contains', 'An accessibility expectation asks for a name and a part of one.', [
		{
			op: 'set',
			path: P('select'),
			at: '/gates/conformance/scenario/10/expect/a11y/nameContains',
			value: 'ed',
		},
	]),
	v2(
		'copy-replaced-by-not-deprecated',
		'A saved copy that is not deprecated names a replacement.',
		[{ op: 'set', path: 'data/example/patterns/select/wide.json', at: '/status', value: 'stable' }]
	),
	v2('copy-contexts-neither', 'A saved copy’s contexts name neither a viewport nor themes.', [
		{ op: 'remove', path: COPY, at: '/contexts/viewport' },
		{ op: 'remove', path: COPY, at: '/contexts/themes' },
	]),
	v2(
		'copy-viewport-width-inverted',
		'A saved copy’s viewport has its widths inverted.',
		[{ op: 'set', path: COPY, at: '/contexts/viewport/maxWidth', value: 319 }],
		ORDER
	),
	v2(
		'copy-viewport-height-inverted',
		'A saved copy’s viewport has its heights inverted.',
		[{ op: 'set', path: COPY, at: '/contexts/viewport/maxHeight', value: 239 }],
		ORDER
	),
	v2(
		'copy-keep-out-of-context-without-reason',
		'A saved copy’s out-of-context keep basis gives no reason.',
		[{ op: 'remove', path: COPY, at: '/keep/2/reason' }]
	),
	v2('copy-keep-ungated-with-reason', 'A saved copy’s ungated keep basis gives a reason.', [
		{ op: 'set', path: COPY, at: '/keep/1/reason', value: 'Not run.' },
	]),
	v2(
		'catalog-pattern-replaced-by-not-deprecated',
		'A catalog lists a pattern that is not deprecated with a replacement.',
		[{ op: 'set', path: CATALOG, at: '/patterns/0/status', value: 'stable' }]
	),
	v2(
		'catalog-copy-replaced-by-not-deprecated',
		'A catalog lists a copy that is not deprecated with a replacement.',
		[{ op: 'set', path: CATALOG, at: '/copies/1/status', value: 'stable' }]
	),
	v2(
		'binding-pattern-segment-too-long',
		'A pattern binding’s pattern segment is longer than 64 characters.',
		[
			{
				op: 'set',
				path: CATALOG,
				at: '/patternBindings/example~1field',
				value: `example/${'a'.repeat(65)}`,
			},
		]
	),
	v2('v1-record-in-v2-library', 'One component record of a format 2 library is format 1.', [
		{ op: 'set', path: C('example-option'), at: '/format', value: 1 },
	]),
	...['v1'].map(() => ({
		name: 'v1:patterns-key',
		base: 'v1' as const,
		description: 'A format 1 component record carries the format 2 key `patterns`.',
		edits: [
			{
				op: 'set' as const,
				path: C('example-field'),
				at: '/patterns',
				value: [{ keep: [], library: 'example', pattern: 'field' }],
			},
		],
	})),
	{
		name: 'v1:pattern-record',
		base: 'v1',
		description: 'A format 1 library holds a pattern record, which only format 2 has.',
		edits: [
			{
				op: 'set',
				path: P('field'),
				at: '',
				value: {
					avoidWhen: [],
					customize: [],
					facets: {},
					format: 1,
					gates: {},
					implementations: [],
					keep: [],
					pattern: 'field',
					scope: 'control',
					setups: {},
					status: 'stable',
					useWhen: [],
				},
			},
		],
	},
	{
		name: 'v1:copy-record',
		base: 'v1',
		description: 'A format 1 library holds a saved copy record, which only format 2 has.',
		edits: [{ op: 'raw', path: 'data/example/patterns/field/plain.json', text: '{"format": 1}\n' }],
	},
	{
		name: 'v1:v2-record-in-v1-library',
		base: 'v1',
		description: 'One component record of a format 1 library is format 2.',
		edits: [{ op: 'set', path: C('example-option'), at: '/format', value: 2 }],
	},
	{
		name: 'v2:proto-map-key',
		base: 'v2',
		description:
			'A facet key `__proto__`, which no key pattern allows although Zod’s record parser skips it.',
		edits: [
			{
				op: 'raw',
				path: P('field'),
				text: committedText('data/example/patterns/field.json').replace(
					'"facets": {\n\t\t"purpose"',
					'"facets": {\n\t\t"__proto__": [\n\t\t\t"text-entry"\n\t\t],\n\t\t"purpose"'
				),
			},
		],
	},
	{
		name: 'v2:proto-setup-key',
		base: 'v2',
		description: 'A setup key `__proto__`, a record inside the pattern record.',
		edits: [
			{
				op: 'raw',
				path: P('field'),
				text: committedText('data/example/patterns/field.json').replace(
					'"setups": {\n\t\t"default"',
					'"setups": {\n\t\t"__proto__": {\n\t\t\t"targets": {\n\t\t\t\t"control": {\n\t\t\t\t\t"role": "textbox"\n\t\t\t\t}\n\t\t\t},\n\t\t\t"text": "Mount it."\n\t\t},\n\t\t"default"'
				),
			},
		],
	},
	{
		name: 'v2:proto-object-key',
		base: 'v2',
		description: 'A key `__proto__` in a setup, a strict object, which no field allows.',
		edits: [
			{
				op: 'raw',
				path: P('field'),
				text: committedText('data/example/patterns/field.json').replace(
					'"default": {\n\t\t\t"targets"',
					'"default": {\n\t\t\t"__proto__": 1,\n\t\t\t"targets"'
				),
			},
		],
	},
	...(['v1', 'v2'] as const).map((base) => ({
		name: `${base}:lone-surrogate`,
		base,
		description:
			'A statement holds an unpaired surrogate escape, which no JSON Schema pattern sees.',
		edits: [
			{
				op: 'raw' as const,
				path: 'rules/example.json',
				text: canonicalJson({
					format: base === 'v1' ? 1 : 2,
					library: 'example',
					rules: [
						{
							appliesTo: { tags: ['example-select'] },
							basis: 'verified',
							id: 'popup.focus-return',
							text: 'Closing it returns focus SURROGATE.',
						},
					],
				}).replace('SURROGATE', '\\ud800'),
			},
		],
		jsonSchema: 'A JSON Schema pattern cannot see an unpaired surrogate',
	})),
];

/** Every refinement the Zod schemas hold, and how the corpus covers it. */
export const REFINEMENTS: Refinement[] = [
	...([1, 2] as const).flatMap((format): Refinement[] => [
		{
			kind: 'component',
			format,
			at: '',
			count: 1,
			covered: { cases: [`v${format}:component-replaced-by-not-deprecated`] },
		},
		{
			kind: 'component',
			format,
			at: '/gaps/*',
			count: 1,
			covered: {
				cases: [
					'gap-unobserved-without-section',
					'gap-unobserved-without-name',
					'gap-other-with-member',
					'gap-other-with-section',
				].map((name) => `v${format}:${name}`),
			},
		},
		{
			kind: 'rules',
			format,
			at: '/rules/*/appliesTo',
			count: 1,
			covered: { keyword: 'minProperties' },
		},
	]),
	{
		kind: 'component',
		format: 2,
		at: '/patterns/*/keep/*',
		count: 1,
		covered: { cases: ['v2:keep-out-of-context-without-reason', 'v2:keep-verified-with-reason'] },
	},
	{
		kind: 'component',
		format: 2,
		at: '/patterns/*/contexts',
		count: 1,
		covered: { cases: ['v2:contexts-neither-viewport-nor-themes'] },
	},
	{
		kind: 'component',
		format: 2,
		at: '/patterns/*/contexts/viewport',
		count: 3,
		covered: {
			keyword: 'minProperties',
			cases: ['v2:viewport-width-inverted', 'v2:viewport-height-inverted'],
		},
	},
	{
		kind: 'pattern',
		format: 2,
		at: '',
		count: 1,
		covered: { cases: ['v2:pattern-replaced-by-not-deprecated'] },
	},
	{ kind: 'pattern', format: 2, at: '/setups', count: 1, covered: { keyword: 'maxProperties' } },
	{
		kind: 'pattern',
		format: 2,
		at: '/setups/*/targets',
		count: 1,
		covered: { keyword: 'minProperties' },
	},
	{
		kind: 'pattern',
		format: 2,
		at: '/setups/*/targets/*',
		count: 1,
		covered: {
			cases: [
				'v2:target-two-names',
				'v2:target-name-and-contains',
				'v2:target-prefix-and-contains',
			],
		},
	},
	{
		kind: 'pattern',
		format: 2,
		at: '/setups/*/targets/*/role',
		count: 1,
		covered: { keyword: 'uniqueItems' },
	},
	{ kind: 'pattern', format: 2, at: '/gates', count: 1, covered: { keyword: 'maxProperties' } },
	{
		kind: 'pattern',
		format: 2,
		at: '/gates/*/scenario/*/expect/a11y',
		count: 2,
		covered: {
			keyword: 'minProperties',
			cases: ['v2:a11y-name-and-non-empty', 'v2:a11y-name-and-contains'],
		},
	},
	{
		kind: 'pattern',
		format: 2,
		at: '/gates/*/scenario/*/expect/a11y/role',
		count: 1,
		covered: { keyword: 'uniqueItems' },
	},
	{
		kind: 'pattern',
		format: 2,
		at: '/gates/*/scenario/*/expect/layout',
		count: 1,
		covered: { keyword: 'minProperties' },
	},
	{ kind: 'pattern', format: 2, at: '/facets', count: 1, covered: { keyword: 'maxProperties' } },
	{
		kind: 'pattern',
		format: 2,
		at: '/derivedFrom/statements',
		count: 1,
		covered: { keyword: 'maxProperties' },
	},
	{
		kind: 'pattern',
		format: 2,
		at: '/derivedFrom/declined',
		count: 1,
		covered: { keyword: 'maxProperties' },
	},
	{
		kind: 'copy',
		format: 2,
		at: '',
		count: 1,
		covered: { cases: ['v2:copy-replaced-by-not-deprecated'] },
	},
	{
		kind: 'copy',
		format: 2,
		at: '/contexts',
		count: 1,
		covered: { cases: ['v2:copy-contexts-neither'] },
	},
	{
		kind: 'copy',
		format: 2,
		at: '/contexts/viewport',
		count: 3,
		covered: {
			keyword: 'minProperties',
			cases: ['v2:copy-viewport-width-inverted', 'v2:copy-viewport-height-inverted'],
		},
	},
	{
		kind: 'copy',
		format: 2,
		at: '/keep/*',
		count: 1,
		covered: {
			cases: ['v2:copy-keep-out-of-context-without-reason', 'v2:copy-keep-ungated-with-reason'],
		},
	},
	{
		kind: 'library',
		format: 2,
		at: '/patterns/*',
		count: 1,
		covered: { cases: ['v2:catalog-pattern-replaced-by-not-deprecated'] },
	},
	{
		kind: 'library',
		format: 2,
		at: '/copies/*',
		count: 1,
		covered: { cases: ['v2:catalog-copy-replaced-by-not-deprecated'] },
	},
	{
		kind: 'library',
		format: 2,
		at: '/patternBindings',
		count: 1,
		covered: { keyword: 'maxProperties' },
	},
	{
		kind: 'library',
		format: 2,
		at: '/patterns/*/facets',
		count: 1,
		covered: { keyword: 'maxProperties' },
	},
];
