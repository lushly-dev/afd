import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LoadedConfig } from './config.js';
import { loadConfig } from './config.js';
import { canonicalJson, packDigest } from './pack.js';
import {
	copyFingerprint,
	copyManifests,
	copyRemountMarkup,
	copyRevision,
	customElementTags,
	customTagsOf,
	externalTokens,
	type FingerprintEntry,
	fingerprintEntryOf,
	startTagNames,
	themeStylesheetText,
} from './pattern-copies.js';
import {
	boundDataHosts,
	climbToHost,
	compareRemount,
	copyTheme,
	cssRuleKeys,
	lostHandlers,
	regionContainer,
	staleCopies,
} from './pattern-save.js';
import {
	copySourceRecordSchema,
	patternSaveModeProblems,
	patternSaveRequestSchema,
} from './pattern-save-schema.js';
import type { CopySourceRecord, ElementObservation } from './types.js';

const element = (
	ref: string,
	tag: string,
	box = { x: 0, y: 0, width: 10, height: 10 },
	accessibility?: ElementObservation['accessibility']
): ElementObservation => ({
	ref,
	tag,
	attributes: {},
	box,
	scroll: { width: 0, height: 0, clientWidth: 0, clientHeight: 0 },
	styles: {},
	state: {},
	...(accessibility ? { accessibility } : {}),
});

describe('copy revision (spec.md §5.3)', () => {
	it('hashes canonicalJson({ html, css }) alone', () => {
		expect(copyRevision('<p>a</p>\n', 'p {}\n')).toBe(
			packDigest(canonicalJson({ css: 'p {}\n', html: '<p>a</p>\n' }))
		);
		expect(copyRevision('<p>a</p>', '')).toMatch(/^sha256:[0-9a-f]{64}$/);
	});

	it('cannot collide across the html/css boundary', () => {
		expect(copyRevision('ab', 'c')).not.toBe(copyRevision('a', 'bc'));
		expect(copyRevision('a\n', 'b')).not.toBe(copyRevision('a', '\nb'));
	});
});

describe('copy fingerprint (spec.md §5.3)', () => {
	const field = fingerprintEntryOf(
		{
			tag: 'example-field',
			sources: ['manifest'],
			properties: [{ name: 'label', attribute: 'label', type: 'string' }, { name: 'value' }],
			attributes: [{ name: 'disabled', type: 'boolean' }],
			slots: [{ name: 'help' }, { name: '' }],
			events: [{ name: 'input' }, { name: 'change' }],
			cssProperties: [{ name: '--field-gap' }],
			commands: [],
			unknown: [],
		},
		true
	);

	it('records sorted members and form association', () => {
		expect(field).toEqual({
			tag: 'example-field',
			manifest: {
				attributes: [
					{ name: 'disabled', type: 'boolean' },
					{ name: 'label', type: 'string' },
				],
				slots: ['', 'help'],
				events: ['change', 'input'],
				cssProperties: ['--field-gap'],
				form: true,
			},
		});
	});

	it('hashes entries sorted by tag, local tags as { tag, local: true }, and skips unknown tags', () => {
		const manifests = new Map<string, FingerprintEntry>([
			['example-field', field],
			['app-shell', { tag: 'app-shell', local: true }],
		]);
		const expected = packDigest(canonicalJson([{ tag: 'app-shell', local: true }, field]));
		expect(copyFingerprint(['example-field', 'app-shell', 'gone-tag'], manifests)).toBe(expected);
		expect(copyFingerprint(['app-shell', 'example-field', 'example-field'], manifests)).toBe(
			expected
		);
	});

	it('changes when a used tag changes and not when an unused one does', () => {
		const renamed = fingerprintEntryOf(
			{
				tag: 'example-field',
				sources: ['manifest'],
				properties: [{ name: 'caption', attribute: 'caption', type: 'string' }],
				attributes: [],
				slots: [],
				events: [],
				cssProperties: [],
				commands: [],
				unknown: [],
			},
			false
		);
		const before = new Map<string, FingerprintEntry>([['example-field', field]]);
		const after = new Map<string, FingerprintEntry>([['example-field', renamed]]);
		expect(copyFingerprint(['example-field'], before)).not.toBe(
			copyFingerprint(['example-field'], after)
		);
		const other = new Map<string, FingerprintEntry>([
			['example-field', field],
			['example-other', { tag: 'example-other', local: true }],
		]);
		expect(copyFingerprint(['example-field'], before)).toBe(
			copyFingerprint(['example-field'], other)
		);
	});
});

describe('tokens and dependencies', () => {
	it('lists external custom properties from CSS and inline styles, not ones the CSS defines', () => {
		expect(
			externalTokens(
				'<p style="color: var(--ink); gap: var( --gap )">x</p><i style=\'margin: var(--space-2)\'></i>',
				'.a { --local: 1px; padding: var(--local); border-color: var(--line, var(--ink)); }'
			)
		).toEqual(['--gap', '--ink', '--line', '--space-2']);
	});

	it('reads start tags as the HTML parser does, around and inside comments', () => {
		// Each expectation is what parse5 (the browser's tokenizer) builds from the markup.
		const cases: [string, string[]][] = [
			['<!-- a --!><b></b>', ['b']],
			['<!--><b></b>', ['b']],
			['<!---><b></b>', ['b']],
			['<!--!><b></b>', []],
			['<!----><b></b>', ['b']],
			['<<!-- -->b>', []],
			['<x-<!-- -->a>', ['x-<!--']],
			['<!-- <b>', []],
			['<DIV><Span></Span></DIV>', ['div', 'span']],
			['<p><!-- x --><i></i></p>', ['p', 'i']],
			['<!-- <x-legacy></x-legacy> --><div></div>', ['div']],
		];
		for (const [html, tags] of cases) expect([html, startTagNames(html)]).toEqual([html, tags]);
	});

	it('keeps custom element tags from a parsed tag list, lowercased, sorted and unique', () => {
		expect(customTagsOf(['section', 'X-Card', 'x-card', 'style', 'a-b'])).toEqual([
			'a-b',
			'x-card',
		]);
	});

	it('leaves a commented-out custom element out of the dependencies', () => {
		expect(customElementTags('<!-- <x-legacy></x-legacy> --><x-card></x-card>')).toEqual([
			'x-card',
		]);
		expect(customElementTags('<!-- a --!><x-card></x-card><!--><x-chip>')).toEqual([
			'x-card',
			'x-chip',
		]);
	});

	it('lists custom element tags sorted and unique', () => {
		expect(
			customElementTags(
				'<example-field></example-field><div><Example-Field></Example-Field><app-x>'
			)
		).toEqual(['app-x', 'example-field']);
	});

	it('builds remount markup with escaped style text', () => {
		expect(copyRemountMarkup('<p></p>', 'p{}', null)).toBe(
			'<style data-specimen-copy>p{}</style><p></p>'
		);
		expect(copyRemountMarkup('<p></p>', '', ':root{}')).toBe(
			'<style data-specimen-copy-theme>:root{}</style><p></p>'
		);
		expect(copyRemountMarkup('<p></p>', 'a{content:"</style>"}', null)).toContain('<\\/style');
	});
});

const at = (x: number, y: number) => ({ x, y, width: 10, height: 10 });

describe('remount comparison', () => {
	const original = new Map([
		['', element('root/main:1/section:1', 'section', { x: 40, y: 40, width: 100, height: 50 })],
		[
			'/h2:1',
			element(
				'root/main:1/section:1/h2:1',
				'h2',
				{ x: 50, y: 50, width: 80, height: 20 },
				{ role: 'heading', name: 'Title' }
			),
		],
		['/x-list:1', element('root/main:1/section:1/x-list:1', 'x-list', at(40, 70))],
		[
			'/x-list:1/shadow/ul:1',
			element('root/main:1/section:1/x-list:1/shadow/ul:1', 'ul', at(40, 70)),
		],
		['/gone-tag:1', element('root/main:1/section:1/gone-tag:1', 'gone-tag')],
	]);

	it('compares boxes relative to the region root, within 2px', () => {
		const remounted = new Map([
			['', element('root/section:1', 'section', { x: 8, y: 8, width: 101, height: 50 })],
			[
				'/h2:1',
				element(
					'root/section:1/h2:1',
					'h2',
					{ x: 19, y: 18, width: 80, height: 21 },
					{ role: 'heading', name: 'Title' }
				),
			],
			['/x-list:1', element('root/section:1/x-list:1', 'x-list', at(8, 38))],
			['/x-list:1/shadow/ul:1', element('root/section:1/x-list:1/shadow/ul:1', 'ul', at(8, 38))],
		]);
		expect(
			compareRemount(original, remounted, ['/gone-tag:1'], {
				before: { '/h2:1': 'Title' },
				after: { '/h2:1': 'Title' },
			})
		).toEqual({
			differences: [],
			differing: [],
		});
	});

	it('compares no place for an element without a box, such as a slot', () => {
		const region = (at: number, slot: { width: number; height: number }) =>
			new Map([
				['', element('root/x-bar:1', 'x-bar', { x: at, y: at, width: 100, height: 24 })],
				['/shadow/slot:1', element('root/x-bar:1/shadow/slot:1', 'slot', { x: 0, y: 0, ...slot })],
			]);
		const none = { width: 0, height: 0 };
		expect(compareRemount(region(40, none), region(0, none), []).differences).toEqual([]);
		expect(
			compareRemount(region(0, none), region(0, { width: 9, height: 9 }), []).differences
		).toEqual(['/shadow/slot:1: box 0x0 became 9x9']);
	});

	it('compares the place of a 0x0 element that has one, since it can paint there', () => {
		const badge = (x: number) =>
			new Map([
				['', element('root/x-bar:1', 'x-bar', { x: 0, y: 0, width: 100, height: 24 })],
				['/span:1', element('root/x-bar:1/span:1', 'span', { x, y: 0, width: 0, height: 0 })],
			]);
		expect(compareRemount(badge(90), badge(90), []).differences).toEqual([]);
		expect(compareRemount(badge(90), badge(400), []).differences).toEqual([
			'/span:1: box 0x0 became 0x0',
		]);
	});

	it('names the theme for custom elements, whose shadow styles no saved token shows', () => {
		expect(copyTheme('theme.css', [], ['x-bar'])).toBe('theme.css');
		expect(copyTheme('theme.css', ['--ink'], [])).toBe('theme.css');
		expect(copyTheme('theme.css', [], [])).toBeUndefined();
		expect(copyTheme(undefined, ['--ink'], ['x-bar'])).toBeUndefined();
	});

	it('reports missing, changed, renamed and extra elements', () => {
		const remounted = new Map([
			['', element('root/section:1', 'section', { x: 0, y: 0, width: 100, height: 50 })],
			[
				'/h2:1',
				element(
					'root/section:1/h2:1',
					'h2',
					{ x: 10, y: 10, width: 80, height: 20 },
					{ role: 'heading', name: 'Other' }
				),
			],
			['/x-list:1', element('root/section:1/x-list:1', 'x-list', at(0, 30))],
			['/x-list:1/shadow/p:1', element('root/section:1/x-list:1/shadow/p:1', 'p')],
		]);
		const { differences, differing } = compareRemount(original, remounted, []);
		expect(differing.map((item) => item.rel)).toEqual([
			'/h2:1',
			'/x-list:1/shadow/ul:1',
			'/gone-tag:1',
			'/x-list:1/shadow/p:1',
		]);
		expect(differences[0]).toContain('role/name heading "Title" became heading "Other"');
		expect(boundDataHosts(differing)).toEqual(['/gone-tag:1', '/x-list:1']);
	});

	it('reports changed states, boxes and tags', () => {
		const states = new Map([
			[
				'',
				element('root/a:1', 'section', undefined, {
					role: 'region',
					name: 'R',
					states: { expanded: true },
				}),
			],
		]);
		const other = new Map([
			[
				'',
				element('root/b:1', 'section', undefined, {
					role: 'region',
					name: 'R',
					states: { expanded: false },
				}),
			],
		]);
		expect(compareRemount(states, other, []).differences[0]).toContain('ARIA states');
		const wide = new Map([
			['', element('root/b:1', 'section', { x: 0, y: 0, width: 30, height: 10 })],
		]);
		expect(
			compareRemount(new Map([['', element('root/a:1', 'section')]]), wide, []).differences[0]
		).toContain('box 10x10 became 30x10');
		const tag = new Map([['', element('root/b:1', 'div')]]);
		expect(
			compareRemount(new Map([['', element('root/a:1', 'section')]]), tag, []).differences[0]
		).toContain('became <div>');
	});

	it('reports lost state, attributes and text, ignoring id references and focus', () => {
		const input = (value: string, attributes: Record<string, string>, focused: boolean) => ({
			...element('root/a:1', 'input'),
			attributes,
			state: { focused, value },
		});
		const before = new Map([['', input('Alice', { id: 'f-1', type: 'text' }, true)]]);
		const same = new Map([['', input('Alice', { id: 'f-9', type: 'text' }, false)]]);
		expect(compareRemount(before, same, []).differences).toEqual([]);
		const lost = new Map([['', input('', { id: 'f-1', type: 'email' }, false)]]);
		const { differences, differing } = compareRemount(before, lost, [], {
			before: { '': 'Hi' },
			after: {},
		});
		expect(differing.map((item) => item.kind)).toEqual(['state', 'attributes', 'text']);
		expect(differences.join('\n')).toContain('Alice');
		expect(boundDataHosts(differing)).toEqual(['']);
		expect(boundDataHosts([{ rel: '/p:1', kind: 'box' }])).toEqual([]);
		expect(compareRemount(new Map(), new Map(), []).differences).toEqual([
			'(region root): the region was not observed when captured',
		]);
	});

	it('keys CSS leaf rules by group, selector and body', () => {
		const keys = cssRuleKeys(
			'.a, .b { color: red; }\n@media (min-width: 1px) {\n\t.c { content: "}"; }\n}'
		);
		expect([...keys]).toEqual([
			'.a | color: red;',
			'.b | color: red;',
			'@media (min-width: 1px) | .c | content: "}";',
		]);
		expect(cssRuleKeys('.a p span { color: red; }').has('.a p | color: red;')).toBe(false);
		expect([...cssRuleKeys('/* note */ @layer a, b; .a { color: red; }')]).toEqual([
			'.a | color: red;',
		]);
	});

	it('names the handlers a remount did not bind again', () => {
		expect(
			lostHandlers(
				{
					'': ['click', 'keydown'],
					'/tr:1': ['click'],
					'/tr:2': ['input'],
					'/x-b:1': ['click', 'click', 'prop:click'],
				},
				{ '': ['keydown'], '/tr:2': ['input'], '/x-b:1': ['click'] }
			)
		).toEqual([
			{ rel: '', kinds: ['click'] },
			{ rel: '/tr:1', kinds: ['click'] },
			{ rel: '/x-b:1', kinds: ['click', 'prop:click'] },
		]);
	});

	it('sizes the remount container to the width the region took, margins included', () => {
		const region = {
			...element('root/main:1/section:1', 'section', { x: 40, y: 0, width: 1184.4, height: 20 }),
			styles: { 'margin-left': '8px', 'margin-right': '0px' },
		};
		expect(regionContainer([region], 'root/main:1/section:1')).toEqual({
			container: { width: 1192 },
		});
		expect(regionContainer([region], 'root/other:1')).toEqual({});
	});

	it('climbs a shadow ref to its host', () => {
		expect(climbToHost('root/main:1/x-a:1/shadow/button:1')).toBe('root/main:1/x-a:1');
		expect(climbToHost('root/main:1')).toBe('root/main:1');
	});
});

describe('specimen-pattern-save modes', () => {
	it('accepts each mode alone', () => {
		for (const request of [
			{ id: 'a', target: { role: 'region', name: 'A' }, pattern: 'p', name: 'n' },
			{ point: 'pt-0123456789ab', pattern: 'p', name: 'n' },
			{ pattern: 'p', name: 'n', replace: true, setup: 's' },
			{ refreshStale: true },
			{ refreshStale: true, dryRun: true, pattern: 'p', allowDowngrade: true },
		])
			expect(patternSaveRequestSchema.safeParse(request).success).toBe(true);
	});

	it('refuses mixed or incomplete modes', () => {
		expect(patternSaveModeProblems({ refreshStale: true, name: 'n', id: 'a' })).toEqual([
			'refreshStale: true cannot be combined with name',
			'refreshStale: true cannot be combined with id',
		]);
		expect(
			patternSaveModeProblems({ dryRun: true, pattern: 'p', name: 'n', replace: true })
		).toEqual(['dryRun is valid only with refreshStale: true']);
		expect(
			patternSaveModeProblems({
				pattern: 'p',
				name: 'n',
				id: 'a',
				target: {},
				point: 'pt-0123456789ab',
			})
		).toEqual(['target and point are mutually exclusive', 'point names its own specimen; omit id']);
		expect(patternSaveModeProblems({ pattern: 'p', name: 'n' })[0]).toContain('replace: true');
		expect(patternSaveModeProblems({ id: 'a' })).toEqual([
			'pattern is required unless refreshStale is true',
			'name is required unless refreshStale is true',
			'id needs a target (or pass a Pointing point instead)',
		]);
		expect(patternSaveModeProblems({ pattern: 'p', name: 'n', target: {} })).toContain(
			'target needs the specimen id'
		);
		expect(
			patternSaveModeProblems({
				pattern: 'p',
				name: 'n',
				replace: true,
				context: {},
				createPattern: true,
			})
		).toEqual([
			'checkpoint and context apply only when capturing (id + target or point)',
			'createPattern applies only when capturing (id + target or point)',
		]);
		expect(
			patternSaveModeProblems({
				pattern: 'p',
				name: 'n',
				point: 'pt-0123456789ab',
				checkpoint: 'mount',
				lifecycle: 'stable',
				replacedBy: 'x',
			})
		).toEqual([
			'point records its own checkpoint and context; omit checkpoint and context',
			'replacedBy is allowed only with lifecycle: deprecated',
		]);
		expect(patternSaveRequestSchema.safeParse({ refreshStale: true, extra: 1 }).success).toBe(
			false
		);
	});
});

const RECORD: CopySourceRecord = {
	pattern: 'empty-collection',
	name: 'collection-empty',
	status: 'complete',
	editedInPlace: false,
	origin: { id: 'orders-empty', target: { role: 'region', name: 'Orders' } },
	dependencies: ['example-field'],
	tokens: ['--ink'],
	stripped: [],
	revision: `sha256:${'1'.repeat(64)}`,
	fingerprint: `sha256:${'2'.repeat(64)}`,
};

describe('copy source record', () => {
	it('is strict and requires sorted lists', () => {
		expect(copySourceRecordSchema.safeParse(RECORD).success).toBe(true);
		expect(copySourceRecordSchema.safeParse({ ...RECORD, extra: true }).success).toBe(false);
		expect(copySourceRecordSchema.safeParse({ ...RECORD, tokens: ['--b', '--a'] }).success).toBe(
			false
		);
		expect(copySourceRecordSchema.safeParse({ ...RECORD, replacedBy: 'other' }).success).toBe(
			false
		);
		expect(
			copySourceRecordSchema.safeParse({
				...RECORD,
				lifecycle: 'deprecated',
				replacedBy: 'other',
			}).success
		).toBe(true);
	});
});

describe('manifests, stale copies and loading', () => {
	let root: string;
	let config: LoadedConfig;

	beforeAll(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-copies-')));
		const declaration = (tagName: string, extra: Record<string, unknown> = {}) => ({
			kind: 'class',
			name: tagName,
			tagName,
			customElement: true,
			...extra,
		});
		await writeFile(
			join(root, 'manifest.json'),
			JSON.stringify({
				schemaVersion: '1.0.0',
				modules: [
					{
						path: 'a.js',
						declarations: [
							declaration('example-field', {
								formAssociated: true,
								attributes: [{ name: 'label' }],
							}),
						],
					},
				],
			})
		);
		await mkdir(join(root, 'dep'), { recursive: true });
		await writeFile(
			join(root, 'dep', 'custom-elements.json'),
			JSON.stringify({
				schemaVersion: '1.0.0',
				modules: [
					{
						path: 'b.js',
						declarations: [
							declaration('dep-button', {
								members: [{ kind: 'field', name: 'formAssociated', static: true }],
							}),
							declaration('example-field'),
						],
					},
				],
			})
		);
		await mkdir(join(root, 'vendor-pack', 'data', 'vendor', 'components'), { recursive: true });
		await writeFile(
			join(root, 'vendor-pack', 'data', 'vendor', 'components', 'vendor-chip.json'),
			JSON.stringify({
				tag: 'vendor-chip',
				api: {
					attributes: [
						{ name: 'tone', type: 'string', description: 'Colour', basis: 'declared' },
						{ name: 'size', basis: 'observed' },
					],
					slots: [{ name: '' }],
					events: [],
					cssProperties: [{ name: '--chip-gap' }],
					form: { associated: false },
				},
			})
		);
		await writeFile(
			join(root, 'local-cem.json'),
			JSON.stringify({
				schemaVersion: '1.0.0',
				modules: [{ path: 'c.js', declarations: [declaration('app-panel')] }],
			})
		);
		await writeFile(join(root, 'theme.css'), ':root { --ink: #111; }');
		await writeFile(join(root, 'a.js'), 'export const A = {};');
		await mkdir(join(root, 'specimens', 'patterns', 'empty-collection', 'copies'), {
			recursive: true,
		});
		await writeFile(
			join(root, 'specimens', 'patterns', 'empty-collection', 'pattern.json'),
			JSON.stringify({ pattern: 'empty-collection', scope: 'composition' })
		);
		const copies = join(root, 'specimens', 'patterns', 'empty-collection', 'copies');
		await writeFile(join(copies, 'collection-empty.json'), JSON.stringify(RECORD));
		await writeFile(join(copies, 'collection-empty.html'), '<section></section>\n');
		await writeFile(join(copies, 'collection-empty.css'), '');
		await writeFile(
			join(copies, 'edited.json'),
			JSON.stringify({ ...RECORD, name: 'edited', editedInPlace: true })
		);
		await writeFile(join(copies, 'edited.html'), '<section></section>\n');
		await writeFile(join(copies, 'edited.css'), '');
		await writeFile(
			join(copies, 'current.json'),
			JSON.stringify({
				...RECORD,
				name: 'current',
				revision: copyRevision('<section></section>\n', ''),
			})
		);
		await writeFile(join(copies, 'current.html'), '<section></section>\n');
		await writeFile(join(copies, 'current.css'), '');
		await writeFile(join(copies, 'broken.json'), '{ not json');
		await writeFile(join(copies, 'misnamed.json'), JSON.stringify({ ...RECORD, name: 'other' }));
		await writeFile(join(copies, 'bad.json'), JSON.stringify({ ...RECORD, name: 'bad', extra: 1 }));
		await writeFile(join(copies, 'nofiles.json'), JSON.stringify({ ...RECORD, name: 'nofiles' }));
		await writeFile(
			join(root, 'specimen.config.json'),
			JSON.stringify({
				manifest: './manifest.json',
				specimens: [{ id: 'orders-empty', title: 'Orders', module: './a.js', exportName: 'A' }],
				pack: {
					library: 'example',
					title: 'Example',
					prefix: 'example-',
					directory: './pack',
					package: 'example-components',
					dependencies: ['./dep', './vendor-pack'],
					localElements: { manifest: './local-cem.json', tags: ['app-shell', 'app-panel'] },
					themeStylesheet: './theme.css',
				},
			})
		);
		config = await loadConfig({ root });
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
	});

	it('reads the bench manifest first, then dependencies, pack roots and local elements', async () => {
		const manifests = await copyManifests(config);
		expect([...manifests.keys()].sort()).toEqual([
			'app-panel',
			'app-shell',
			'dep-button',
			'example-field',
			'vendor-chip',
		]);
		expect(manifests.get('example-field')).toMatchObject({
			manifest: { attributes: [{ name: 'label' }], form: true },
		});
		expect(manifests.get('dep-button')).toMatchObject({ manifest: { form: true } });
		expect(manifests.get('vendor-chip')).toEqual({
			tag: 'vendor-chip',
			manifest: {
				attributes: [{ name: 'size' }, { name: 'tone', type: 'string' }],
				slots: [''],
				events: [],
				cssProperties: ['--chip-gap'],
				form: false,
			},
		});
		expect(manifests.get('app-shell')).toEqual({ tag: 'app-shell', local: true });
		expect(manifests.get('app-panel')).toMatchObject({ tag: 'app-panel', manifest: {} });
		expect(await themeStylesheetText(config.file, './theme.css')).toContain('--ink');
		expect(await themeStylesheetText(config.file, 'no-such-package/theme.css')).toBeNull();
		expect(await themeStylesheetText(config.file, undefined)).toBeNull();
	});

	it('loads valid copies, marks edited ones, and reports the rest', () => {
		expect(config.patterns?.copies?.map((copy) => [copy.record.name, copy.current])).toEqual([
			['collection-empty', false],
			['current', true],
			['edited', false],
		]);
		expect(
			config.patterns?.problems.filter((problem) => problem.code === 'COPY_REVISION_STALE')
		).toHaveLength(2);
		const codes = (config.patterns?.problems ?? [])
			.filter((problem) => problem.file?.includes('/copies/'))
			.filter((problem) => problem.code !== 'COPY_REVISION_STALE')
			.map((problem) => `${problem.code} ${problem.file?.split('/').pop()}`)
			.sort();
		expect(codes).toEqual([
			'PATTERN_JSON_INVALID broken.json',
			'PATTERN_SCHEMA_INVALID bad.json',
			'PATTERN_SCHEMA_INVALID misnamed.json',
			'PATTERN_UNREADABLE nofiles.json',
		]);
	});

	it('names stale copies and whether each can refresh on its own', async () => {
		const stale = staleCopies(config, await copyManifests(config));
		expect(stale).toEqual([
			{
				pattern: 'empty-collection',
				name: 'collection-empty',
				file: 'specimens/patterns/empty-collection/copies/collection-empty.json',
				tags: ['example-field'],
				origin: RECORD.origin,
				// Its files no longer hash to its revision: a refresh would discard the edit.
				canAutoRefresh: false,
				reason: expect.stringContaining('edited after it was verified'),
			},
			expect.objectContaining({ name: 'current', canAutoRefresh: true }),
			expect.objectContaining({ name: 'edited', canAutoRefresh: false }),
		]);
		expect(staleCopies(config, await copyManifests(config), 'other')).toEqual([]);
	});
});
