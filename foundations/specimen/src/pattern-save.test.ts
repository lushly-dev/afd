import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSpecimenBench, type SpecimenBench } from './bench.js';
import {
	coverageRunSchema,
	gateRunSchema,
	packCheckRunSchema,
	packFingerprintCheckRunSchema,
	packRunSchema,
	patternBatchRefreshResultSchema,
	patternSaveResultSchema,
} from './schema.js';
import type { CopySourceRecord, PatternFile } from './types.js';

/**
 * Patterns B4 (#2822): `specimen-pattern-save` against real renders, following the Specimen
 * steps of jobs 6, 7 and 10, with seeded regions that error on remount or lose page-bound data.
 */

const FIELD = (attribute: string) => ({
	kind: 'class',
	name: 'ExampleField',
	tagName: 'example-field',
	customElement: true,
	attributes: [{ name: attribute, type: { text: 'string' } }],
});

const manifest = (fieldAttribute: string, fieldEvents: string[] = []) =>
	JSON.stringify({
		schemaVersion: '1.0.0',
		modules: [
			{
				path: 'specimens.js',
				declarations: [
					{ ...FIELD(fieldAttribute), events: fieldEvents.map((name) => ({ name })) },
					{
						kind: 'class',
						name: 'ExampleList',
						tagName: 'example-list',
						customElement: true,
						members: [{ kind: 'field', name: 'items' }],
					},
					{
						kind: 'class',
						name: 'ExampleFragile',
						tagName: 'example-fragile',
						customElement: true,
					},
					{ kind: 'class', name: 'ExampleName', tagName: 'example-name', customElement: true },
					{ kind: 'class', name: 'ExampleChip', tagName: 'example-chip', customElement: true },
					{ kind: 'class', name: 'ExamplePress', tagName: 'example-press', customElement: true },
				],
			},
		],
	});

/** The bench's specimens: the field reads `label` or `caption`, so job 7 can rename it. */
const specimens = (fieldAttribute: string) => `
const style = document.createElement('style');
style.textContent = \`
.orders { padding: 12px; border: 1px solid var(--line-color, #888); }
.orders h2 { margin: 0 0 8px; font-size: 20px; color: var(--ink); }
.orders h2:not(:hover) { letter-spacing: 1px; }
.orders p { margin: 0; }
aside .notes p { padding: 10px; }
.sidebar .card { width: 240px; }
\`;
document.head.append(style);

class ExampleField extends HTMLElement {
	static observedAttributes = ['${fieldAttribute}'];
	constructor() {
		super();
		this.attachShadow({ mode: 'open' }).innerHTML = '<label part="label"></label><input aria-label="field">';
	}
	connectedCallback() { this.#sync(); }
	attributeChangedCallback() { this.#sync(); }
	#sync() {
		const text = this.getAttribute('${fieldAttribute}') ?? '';
		this.shadowRoot.querySelector('label').textContent = text;
		this.shadowRoot.querySelector('input').setAttribute('aria-label', text || 'field');
	}
}
if (!customElements.get('example-field')) customElements.define('example-field', ExampleField);

class ExampleList extends HTMLElement {
	#items = [];
	constructor() { super(); this.attachShadow({ mode: 'open' }); }
	set items(value) { this.#items = value; this.#render(); }
	get items() { return this.#items; }
	connectedCallback() { this.#render(); }
	#render() {
		this.shadowRoot.innerHTML = this.#items.length
			? '<ul>' + this.#items.map((item) => '<li>' + item + '</li>').join('') + '</ul>'
			: '<p>Nothing</p>';
	}
}
if (!customElements.get('example-list')) customElements.define('example-list', ExampleList);

// Mounts cleanly when page code readies it first; mounted from markup alone, it throws.
class ExampleFragile extends HTMLElement {
	connectedCallback() {
		if (!this.ready) throw new Error('example-fragile mounted before it was readied');
		this.textContent = 'Ready';
	}
}
if (!customElements.get('example-fragile')) customElements.define('example-fragile', ExampleFragile);

// A fixed-size input whose value only a property sets: losing it changes no box or role.
class ExampleName extends HTMLElement {
	constructor() {
		super();
		this.attachShadow({ mode: 'open' }).innerHTML = '<input aria-label="Name" style="width: 120px">';
	}
	set value(text) { this.shadowRoot.querySelector('input').value = text; }
}
if (!customElements.get('example-name')) customElements.define('example-name', ExampleName);

// Listens on itself for keys, which its module brings back; a click handler is the page's.
class ExampleChip extends HTMLElement {
	constructor() {
		super();
		this.addEventListener('keydown', () => {});
	}
	connectedCallback() { this.textContent = 'Chip'; }
}
if (!customElements.get('example-chip')) customElements.define('example-chip', ExampleChip);

// Handles its own clicks; the page adds a click handler of its own on top.
class ExamplePress extends HTMLElement {
	constructor() {
		super();
		this.addEventListener('click', () => {});
	}
	connectedCallback() { this.textContent = 'Press'; }
}
if (!customElements.get('example-press')) customElements.define('example-press', ExamplePress);

// Defined by the page, but no manifest admits it.
if (!customElements.get('unknown-widget')) customElements.define('unknown-widget', class extends HTMLElement {});

const markup = (html) => {
	const t = document.createElement('template');
	t.innerHTML = html;
	return t.content.firstElementChild;
};
const page = (inner) => markup('<main>' + inner + '</main>');

export const OrdersEmpty = {
	render: () => page('<section class="orders" aria-label="Orders"><h2>No orders yet</h2><p>Orders you place show here.</p><example-field ${fieldAttribute}="Search"></example-field></section>'),
};
export const OrdersList = {
	render: () => {
		const root = page('<section class="orders" aria-label="Orders"><table><thead><tr><th>Order</th></tr></thead><tbody><tr><td>First</td></tr><tr><td>Second</td></tr></tbody></table></section>');
		const [first, second] = root.querySelectorAll('tbody tr');
		first.onclick = () => {};
		second.addEventListener('click', () => {});
		return root;
	},
};
export const OrdersBound = {
	render: () => {
		const root = page('<section class="orders" aria-label="Orders"></section>');
		const list = document.createElement('example-list');
		list.items = ['One', 'Two'];
		root.querySelector('section').append(list);
		return root;
	},
};
export const OrdersFragile = {
	render: () => {
		const root = page('<section class="orders" aria-label="Orders"><h2>Status</h2></section>');
		const fragile = document.createElement('example-fragile');
		fragile.ready = true;
		root.querySelector('section').append(fragile);
		return root;
	},
};
export const OrdersScripted = {
	render: () => page('<section class="orders" aria-label="Orders"><h2>Scripted</h2><script>window.x = 1</script><button onclick="void 0">Go</button><unknown-widget><example-field label="Inside"></example-field></unknown-widget></section>'),
};
export const OrdersPrefilled = {
	render: () => {
		const root = page('<section class="orders" aria-label="Orders"></section>');
		const field = document.createElement('example-name');
		field.value = 'Alice';
		root.querySelector('section').append(field);
		return root;
	},
};
export const OrdersChip = {
	render: () => {
		const root = page('<section class="orders" aria-label="Orders"></section>');
		const chip = document.createElement('example-chip');
		chip.onclick = () => {};
		chip.addEventListener('click', () => {});
		root.querySelector('section').append(chip);
		return root;
	},
};
export const OrdersPress = {
	render: () => {
		const root = page('<section class="orders" aria-label="Orders"></section>');
		const press = document.createElement('example-press');
		press.addEventListener('click', () => {});
		root.querySelector('section').append(press);
		return root;
	},
};
export const OrdersDelegated = {
	render: () => {
		document.addEventListener('click', () => {});
		return page('<section class="orders" aria-label="Orders"><h2>Delegated</h2></section>');
	},
};
export const OrdersShortcut = {
	render: () => {
		window.addEventListener('keydown', () => {});
		return page('<section class="orders" aria-label="Orders"><h2>Shortcut</h2></section>');
	},
};
export const OrdersSidebar = {
	render: () => markup('<div class="sidebar"><section class="card" aria-label="Card"><p>Sized by its sidebar.</p></section></div>'),
};
export const OrdersStyled = {
	render: () => page('<section class="orders" aria-label="Orders"><style>/*<!--*/</style><example-field label="Find"></example-field></section>'),
};
export const OrdersTemplate = {
	render: () => page('<section class="orders" aria-label="Orders"><h2>Rows</h2><template><example-field label="Row"></example-field></template></section>'),
};
export const OrdersTemplateUnknown = {
	render: () => page('<section class="orders" aria-label="Orders"><h2>Rows</h2><template><unknown-widget></unknown-widget><script>void 0</script></template></section>'),
};
export const OrdersAside = {
	render: () => markup('<aside><section class="notes" aria-label="Notes"><p>Only inside an aside.</p></section></aside>'),
};
export const OrdersPanel = {
	render: () => page('<section class="orders" aria-label="Panel"><h2>Panel</h2><example-field ${fieldAttribute}="Name"></example-field></section>'),
};
`;

const NO_OUTER_MARGIN: Partial<PatternFile> = {
	summary: 'Tell people a collection is empty and what fills it.',
	keep: [
		{
			id: 'empty-collection.keep.no-outer-margin',
			text: 'The empty region sits flush in its container with no outer margin.',
			gate: 'no-outer-margin',
		},
	],
	setups: {
		empty: {
			text: 'Mount an empty collection region labelled "Orders".',
			targets: { region: { role: 'region', name: 'Orders' } },
		},
	},
	gates: {
		'no-outer-margin': {
			setup: 'empty',
			scenario: [
				{
					id: 'flush',
					expect: { target: 'region', layout: { noOuterMargin: true } },
				},
			],
		},
	},
};

const entry = (id: string, exportName: string) => ({
	id,
	title: `Orders / ${exportName}`,
	module: './specimens.js',
	exportName,
});

async function project(dir: string, fieldAttribute = 'label'): Promise<void> {
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, 'manifest.json'), manifest(fieldAttribute));
	await writeFile(join(dir, 'specimens.js'), specimens(fieldAttribute));
	// Its own module: the page font it sets reaches every copy remounted in that module.
	await writeFile(
		join(dir, 'inherited.js'),
		`const style = document.createElement('style');
style.textContent = 'body { letter-spacing: 3px; }';
document.head.append(style);
export const OrdersInherited = {
	render: () => {
		const t = document.createElement('template');
		t.innerHTML = '<section aria-label="Orders"><h2>Inherits</h2></section>';
		return t.content.firstElementChild;
	},
};
`
	);
	await writeFile(
		join(dir, 'specimen.config.json'),
		JSON.stringify({
			manifest: './manifest.json',
			specimens: [
				entry('orders-empty', 'OrdersEmpty'),
				entry('orders-list', 'OrdersList'),
				entry('orders-bound', 'OrdersBound'),
				entry('orders-fragile', 'OrdersFragile'),
				entry('orders-scripted', 'OrdersScripted'),
				entry('orders-panel', 'OrdersPanel'),
				entry('orders-prefilled', 'OrdersPrefilled'),
				entry('orders-chip', 'OrdersChip'),
				entry('orders-aside', 'OrdersAside'),
				entry('orders-template', 'OrdersTemplate'),
				entry('orders-template-unknown', 'OrdersTemplateUnknown'),
				entry('orders-styled', 'OrdersStyled'),
				entry('orders-sidebar', 'OrdersSidebar'),
				entry('orders-press', 'OrdersPress'),
				entry('orders-delegated', 'OrdersDelegated'),
				entry('orders-shortcut', 'OrdersShortcut'),
				{ ...entry('orders-inherited', 'OrdersInherited'), module: './inherited.js' },
			],
		})
	);
}

const readRecord = async (dir: string, pattern: string, name: string) =>
	JSON.parse(
		await readFile(join(dir, 'specimens', 'patterns', pattern, 'copies', `${name}.json`), 'utf8')
	) as CopySourceRecord;

describe('Patterns B4: specimen-pattern-save', () => {
	let root: string;
	let dir: string;
	let bench: SpecimenBench;

	beforeAll(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-b4-')));
		dir = join(root, 'library');
		await project(dir);
		bench = await createSpecimenBench({ root: dir });
	});

	afterAll(async () => {
		await bench?.close();
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
	});

	it('job 6: refuses unknown patterns and duplicates, saves complete and draft copies, gates the copy and promotes in place', async () => {
		// Step 1: a misspelled pattern is refused unless createPattern is explicit.
		await expect(
			bench.patternSave({
				id: 'orders-empty',
				target: { role: 'region', name: 'Orders' },
				pattern: 'empty-collections',
				name: 'collection-empty',
			})
		).rejects.toMatchObject({
			code: 'PATTERN_UNKNOWN',
			suggestion: expect.stringContaining('createPattern'),
		});

		// Step 2: a region with nothing page-bound is saved whole; its guidance is left for a person.
		const saved = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-empty',
				target: { role: 'region', name: 'Orders' },
				pattern: 'empty-collection',
				name: 'collection-empty',
				createPattern: true,
			})
		);
		expect(saved).toMatchObject({
			pattern: 'empty-collection',
			implementation: 'collection-empty',
			status: 'complete',
			lifecycle: 'stable',
			created: { pattern: true, copy: true },
			stripped: [],
			remount: { same: true, errors: [] },
			gaps: ['summary', 'useWhen', 'avoidWhen', 'keep', 'customize'],
			tokens: ['--ink', '--line-color'],
		});
		expect(saved.revision).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(saved.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(existsSync(join(dir, saved.screenshot))).toBe(true);
		const patternFile = join(dir, 'specimens', 'patterns', 'empty-collection', 'pattern.json');
		expect(JSON.parse(await readFile(patternFile, 'utf8'))).toEqual({
			pattern: 'empty-collection',
			scope: 'composition',
		});
		const html = await readFile(
			join(dir, 'specimens', 'patterns', 'empty-collection', 'copies', 'collection-empty.html'),
			'utf8'
		);
		expect(html).toBe(
			'<section aria-label="Orders" class="orders"><h2>No orders yet</h2><p>Orders you place show here.</p><example-field label="Search"></example-field></section>\n'
		);
		const css = await readFile(
			join(dir, 'specimens', 'patterns', 'empty-collection', 'copies', 'collection-empty.css'),
			'utf8'
		);
		expect(css).toContain('.orders h2');
		expect(css).toContain('.orders h2:not(:hover)');
		expect(css).toContain('.orders p');
		const record = await readRecord(dir, 'empty-collection', 'collection-empty');
		expect(record).toMatchObject({
			status: 'complete',
			editedInPlace: false,
			origin: { id: 'orders-empty', target: { role: 'region', name: 'Orders' } },
			dependencies: ['example-field'],
		});

		// Step 3: saving again under the same name is refused, with the way forward.
		await expect(
			bench.patternSave({
				id: 'orders-empty',
				target: { role: 'region', name: 'Orders' },
				pattern: 'empty-collection',
				name: 'collection-empty',
			})
		).rejects.toMatchObject({
			code: 'ALREADY_EXISTS',
			suggestion: expect.stringContaining('replace'),
		});

		// Step 4: a region whose rows the page bound handlers to is a draft that says what was removed.
		const rows = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-list',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'orders-rows',
				createPattern: true,
			})
		);
		expect(rows.status).toBe('draft');
		expect(rows.stripped[0]).toMatchObject({ kind: 'handler', count: 2 });

		// Step 5: a target matching two rows is refused; nothing is guessed.
		await expect(
			bench.patternSave({
				id: 'orders-list',
				target: { role: 'row' },
				pattern: 'collection-list',
				name: 'one-row',
			})
		).rejects.toMatchObject({
			code: 'TARGET_AMBIGUOUS',
			suggestion: expect.stringContaining('name'),
		});

		// Between steps: the author fills in the pattern and binds the copy's setup.
		await writeFile(
			patternFile,
			JSON.stringify({ pattern: 'empty-collection', scope: 'composition', ...NO_OUTER_MARGIN })
		);
		await writeFile(
			join(dir, 'specimens', 'patterns', 'empty-collection', 'copies', 'collection-empty.json'),
			JSON.stringify({ ...record, setup: 'empty' }, null, '\t')
		);

		// Step 6: the pattern's portable gate runs against the complete saved copy.
		const gateId = 'empty-collection--collection-empty--gate--no-outer-margin';
		const run = gateRunSchema.parse(await bench.run({ id: gateId, capture: 'none' }));
		expect(run).toMatchObject({ id: gateId, outcome: { status: 'passed' } });
		expect(
			bench.list({ kind: 'gate', pattern: 'empty-collection' }).map((item) => item.id)
		).toEqual([gateId]);

		// The copy is a `kind: 'copy'` implementation in patterns@1 coverage.
		const coverage = coverageRunSchema.parse(
			await bench.coverage({ pattern: 'empty-collection', workers: 1 })
		);
		expect(coverage.patterns).toMatchObject({
			complete: true,
			implementations: [
				{
					pattern: 'empty-collection',
					kind: 'copy',
					name: 'collection-empty',
					keep: [{ id: 'empty-collection.keep.no-outer-margin', level: 'verified' }],
				},
			],
		});

		// Step 11: after the stripped markup is clean on disk, re-verifying in place promotes it,
		// whatever spelling the author gave the styles.
		const rowsCss = join(
			dir,
			'specimens',
			'patterns',
			'collection-list',
			'copies',
			'orders-rows.css'
		);
		const rowsHtml = rowsCss.replace(/\.css$/, '.html');
		await writeFile(rowsHtml, `<!-- was <b>bold</b> -->${await readFile(rowsHtml, 'utf8')}`);
		await writeFile(
			rowsCss,
			`/* tightened by hand */\n@layer base;\n${(await readFile(rowsCss, 'utf8')).replace(/\s*([{};:])\s*/g, '$1')}`
		);
		const promoted = patternSaveResultSchema.parse(
			await bench.patternSave({ pattern: 'collection-list', name: 'orders-rows', replace: true })
		);
		expect(promoted).toMatchObject({
			pattern: 'collection-list',
			implementation: 'orders-rows',
			status: 'complete',
			stripped: [],
			remount: { same: true, errors: [] },
			written: ['specimens/patterns/collection-list/copies/orders-rows.json'],
		});
		expect((await readRecord(dir, 'collection-list', 'orders-rows')).editedInPlace).toBe(true);
	}, 120_000);

	it('never saves an erroring, property-bound or scripted region as complete', async () => {
		const fragile = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-fragile',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'fragile',
			})
		);
		expect(fragile.status).toBe('draft');
		expect(fragile.remount.same).toBe(false);
		expect(fragile.remount.errors.join('\n')).toContain('mounted before it was readied');

		const bound = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-bound',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'bound',
			})
		);
		expect(bound.status).toBe('draft');
		expect(bound.remount.same).toBe(false);
		expect(bound.stripped).toEqual([expect.objectContaining({ kind: 'bound-data', count: 1 })]);

		// A value set by a property is lost on remount while every box and role stays the same.
		const prefilled = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-prefilled',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'prefilled',
			})
		);
		expect(prefilled.status).toBe('draft');
		expect(prefilled.remount.differences?.join('\n')).toContain('Alice');
		expect(prefilled.stripped).toEqual([expect.objectContaining({ kind: 'bound-data' })]);

		// The page's click handlers on a custom host are lost; the host's own key listener is not.
		const chip = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-chip',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'chip',
			})
		);
		expect(chip.status).toBe('draft');
		expect(chip.stripped).toEqual([
			expect.objectContaining({
				kind: 'handler',
				count: 1,
				detail: expect.stringMatching(/click at \/example-chip:1$/),
			}),
		]);

		// A rule that matched only through an ancestor the page gave the region does not apply alone.
		const aside = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-aside',
				target: { role: 'region', name: 'Notes' },
				pattern: 'collection-list',
				name: 'aside',
			})
		);
		expect(aside.status).toBe('draft');
		expect(aside.remount.differences?.join('\n')).toContain('box');

		// A page click listener on a component that listens for clicks itself is still the page's.
		const press = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-press',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'press',
			})
		);
		expect(press.status).toBe('draft');
		expect(press.stripped).toEqual([
			expect.objectContaining({
				kind: 'handler',
				detail: expect.stringContaining('click at /example-press:1'),
			}),
		]);

		// A listener on the document may be delegated to the region; the copy alone has none.
		const delegated = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-delegated',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'delegated',
			})
		);
		expect(delegated.status).toBe('draft');
		expect(delegated.stripped[0]?.detail).toContain('document:click at the document or window');
		const shortcut = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-shortcut',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'shortcut',
			})
		);
		expect(shortcut.status).toBe('draft');
		expect(shortcut.stripped[0]?.detail).toContain('window:keydown');

		// A page style the copy inherits but does not carry is named, and keeps it a draft.
		const inherited = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-inherited',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'inherited',
			})
		);
		expect(inherited.status).toBe('draft');
		expect(inherited.remount.differences?.join('\n')).toContain(
			'Page styles the copy does not carry'
		);

		// A width only an ancestor's rule gave: the remount, as wide as the card was, shows the same
		// box, but the copy's rule applies to nothing alone.
		const sidebar = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-sidebar',
				target: { role: 'region', name: 'Card' },
				pattern: 'collection-list',
				name: 'sidebar',
			})
		);
		expect(sidebar.status).toBe('draft');
		expect(sidebar.remount.differences?.join('\n')).toContain(
			'Rules of the copy that apply to nothing when it stands alone: .sidebar .card'
		);

		// Raw `<style>` text that reads as an open comment hides no element from the dependencies.
		await bench.patternSave({
			id: 'orders-styled',
			target: { role: 'region', name: 'Orders' },
			pattern: 'collection-list',
			name: 'styled',
		});
		expect((await readRecord(dir, 'collection-list', 'styled')).dependencies).toEqual([
			'example-field',
		]);

		const scripted = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-scripted',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'scripted',
			})
		);
		expect(scripted.status).toBe('draft');
		expect(scripted.stripped.map((item) => item.kind)).toEqual([
			'script',
			'handler',
			'unmanifested-element',
		]);
		const scriptedHtml = await readFile(
			join(dir, 'specimens', 'patterns', 'collection-list', 'copies', 'scripted.html'),
			'utf8'
		);
		expect(scriptedHtml).not.toMatch(/<script|onclick|unknown-widget/);
		// The field went with the element stripped around it, so the copy does not depend on it.
		expect((await readRecord(dir, 'collection-list', 'scripted')).dependencies).toEqual([]);
	}, 120_000);

	it('saves, strips and admits <template> content like the rest of the markup', async () => {
		// A <template>'s content is part of the saved markup: a dependency, and no draft in place.
		const template = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-template',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'template',
			})
		);
		expect(template.status).toBe('complete');
		expect((await readRecord(dir, 'collection-list', 'template')).dependencies).toEqual([
			'example-field',
		]);
		const again = patternSaveResultSchema.parse(
			await bench.patternSave({ pattern: 'collection-list', name: 'template', replace: true })
		);
		expect(again.status).toBe('complete');
		// Inside a <template> too, a script and an unadmitted element are stripped and reported.
		const hidden = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-template-unknown',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'template-unknown',
			})
		);
		expect(hidden.status).toBe('draft');
		expect(hidden.stripped.map((item) => item.kind)).toEqual(['script', 'unmanifested-element']);
		expect(hidden.remount.same).toBe(true);
		expect((await readRecord(dir, 'collection-list', 'template-unknown')).dependencies).toEqual([]);
	}, 120_000);

	it('refuses to demote a complete copy unless allowDowngrade is passed', async () => {
		await bench.patternSave({
			id: 'orders-panel',
			target: { role: 'region', name: 'Panel' },
			pattern: 'collection-list',
			name: 'panel',
		});
		expect((await readRecord(dir, 'collection-list', 'panel')).status).toBe('complete');
		await expect(
			bench.patternSave({
				id: 'orders-bound',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'panel',
				replace: true,
			})
		).rejects.toMatchObject({
			code: 'COPY_DOWNGRADE_REFUSED',
			suggestion: expect.stringContaining('allowDowngrade'),
			details: { stripped: [expect.objectContaining({ kind: 'bound-data' })] },
		});
		expect((await readRecord(dir, 'collection-list', 'panel')).status).toBe('complete');
		const demoted = patternSaveResultSchema.parse(
			await bench.patternSave({
				id: 'orders-bound',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'panel',
				replace: true,
				allowDowngrade: true,
			})
		);
		expect(demoted.status).toBe('draft');
	}, 120_000);

	it('refuses to write a copy through a link that leaves the bench root', async () => {
		const outside = join(root, 'outside');
		await mkdir(outside, { recursive: true });
		const hatch = join(dir, 'specimens', 'patterns', 'escape-hatch');
		await mkdir(hatch, { recursive: true });
		await writeFile(
			join(hatch, 'pattern.json'),
			JSON.stringify({ pattern: 'escape-hatch', scope: 'composition' })
		);
		await symlink(outside, join(hatch, 'copies'));
		await expect(
			bench.patternSave({
				id: 'orders-empty',
				target: { role: 'region', name: 'Orders' },
				pattern: 'escape-hatch',
				name: 'out',
			})
		).rejects.toMatchObject({ code: 'PATH_OUTSIDE_ROOT' });
		expect(existsSync(join(outside, 'out.html'))).toBe(false);
	}, 120_000);

	it('refuses mixed modes, missing copies and unknown setups', async () => {
		await expect(
			bench.patternSave({ refreshStale: true, name: 'x' } as never)
		).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
		await expect(
			bench.patternSave({ pattern: 'collection-list', name: 'x', dryRun: true } as never)
		).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
		await expect(
			bench.patternSave({ pattern: 'collection-list', name: 'missing', replace: true })
		).rejects.toMatchObject({ code: 'COPY_NOT_FOUND' });
		await expect(
			bench.patternSave({
				id: 'orders-empty',
				target: { role: 'region', name: 'Orders' },
				pattern: 'collection-list',
				name: 'with-setup',
				setup: 'nope',
			})
		).rejects.toMatchObject({ code: 'SETUP_UNKNOWN' });
	}, 120_000);
});

describe('Patterns B4: fingerprints and refreshStale (job 7)', () => {
	let root: string;

	beforeAll(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-b4-stale-')));
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
	});

	it('keeps the revision across a manifest-only change, names stale copies and refreshes them', async () => {
		const dir = join(root, 'stale');
		await project(dir);
		const bench = await createSpecimenBench({ root: dir });
		try {
			const first = patternSaveResultSchema.parse(
				await bench.patternSave({
					id: 'orders-empty',
					target: { role: 'region', name: 'Orders' },
					pattern: 'empty-collection',
					name: 'collection-empty',
					createPattern: true,
				})
			);
			const panel = patternSaveResultSchema.parse(
				await bench.patternSave({
					id: 'orders-panel',
					target: { role: 'region', name: 'Panel' },
					pattern: 'empty-collection',
					name: 'panel',
				})
			);
			await bench.patternSave({ pattern: 'empty-collection', name: 'panel', replace: true });

			// A manifest-only change (a new event on example-field) leaves the markup alone.
			await writeFile(join(dir, 'manifest.json'), manifest('label', ['input']));
			const again = patternSaveResultSchema.parse(
				await bench.patternSave({
					id: 'orders-empty',
					target: { role: 'region', name: 'Orders' },
					pattern: 'empty-collection',
					name: 'collection-empty',
					replace: true,
				})
			);
			expect(again.revision).toBe(first.revision);
			expect(again.fingerprint).not.toBe(first.fingerprint);

			// Rename example-field's attribute in the manifest and the specimens (job 7's setup).
			await writeFile(join(dir, 'manifest.json'), manifest('caption', ['input']));
			await writeFile(join(dir, 'specimens.js'), specimens('caption'));
			const preview = patternBatchRefreshResultSchema.parse(
				await bench.patternSave({ refreshStale: true, dryRun: true })
			);
			expect(preview.preview).toEqual([
				expect.objectContaining({
					pattern: 'empty-collection',
					name: 'collection-empty',
					file: 'specimens/patterns/empty-collection/copies/collection-empty.json',
					tags: ['example-field'],
					origin: expect.objectContaining({ id: 'orders-empty' }),
					canAutoRefresh: true,
				}),
				expect.objectContaining({
					name: 'panel',
					canAutoRefresh: false,
					reason: expect.stringContaining('edited in place'),
				}),
			]);
			expect(preview.refreshed).toEqual([]);

			const refreshed = patternBatchRefreshResultSchema.parse(
				await bench.patternSave({ refreshStale: true })
			);
			expect(refreshed.refreshed).toHaveLength(1);
			expect(refreshed.refreshed[0]).toMatchObject({
				implementation: 'collection-empty',
				status: 'complete',
			});
			expect(refreshed.refreshed[0]?.revision).not.toBe(first.revision);
			expect(refreshed.failed).toEqual([
				expect.objectContaining({
					name: 'panel',
					code: 'COPY_REFRESH_UNSUPPORTED',
					suggestion: expect.stringContaining('replace: true'),
				}),
			]);
			expect(panel.status).toBe('complete');

			// The refreshed copy is clean; only the hand-edited one stays stale.
			const after = patternBatchRefreshResultSchema.parse(
				await bench.patternSave({ refreshStale: true, dryRun: true })
			);
			expect(after.preview?.map((item) => item.name)).toEqual(['panel']);
		} finally {
			await bench.close();
		}
	}, 120_000);
});

describe('Patterns B5 Slice 2: job 7 Specimen steps through the pack', () => {
	let root: string;

	beforeAll(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-b5-job7-')));
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
	});

	it('packs the copy, names it stale after a rename with no browser, and is clean once re-saved and repacked', async () => {
		const dir = join(root, 'job7');
		await project(dir);
		await writeFile(
			join(dir, 'package.json'),
			JSON.stringify({ name: 'example-components', version: '1.0.0' })
		);
		await writeFile(
			join(dir, 'specimen.config.json'),
			JSON.stringify({
				manifest: './manifest.json',
				specimens: [entry('orders-empty', 'OrdersEmpty')],
				pack: {
					library: 'example',
					title: 'Example',
					prefix: 'example-',
					directory: './pack',
					package: './package.json',
				},
			})
		);
		const bench = await createSpecimenBench({ root: dir });
		const save = {
			id: 'orders-empty',
			target: { role: 'region', name: 'Orders' },
			pattern: 'empty-collection',
			name: 'collection-empty',
		} as const;
		const recordPath = 'data/example/patterns/empty-collection/collection-empty.json';
		try {
			const first = patternSaveResultSchema.parse(
				await bench.patternSave({ ...save, createPattern: true })
			);
			expect(first.status).toBe('complete');
			const packed = packRunSchema.parse(await bench.pack({}));
			expect(packed.written).toContain(recordPath);
			const record = JSON.parse(await readFile(join(dir, 'pack', recordPath), 'utf8'));
			expect(record).toMatchObject({
				format: 2,
				name: 'collection-empty',
				dependencies: ['example-field'],
				revision: first.revision,
				fingerprint: first.fingerprint,
				origin: { id: 'orders-empty' },
			});
			expect(
				packFingerprintCheckRunSchema.parse(await bench.packCheck({ fingerprintsOnly: true }))
			).toMatchObject({ valid: true, stale: [] });

			// The manifest renames example-field's attribute, and orders-empty is updated to match.
			await writeFile(join(dir, 'manifest.json'), manifest('caption'));
			await writeFile(join(dir, 'specimens.js'), specimens('caption'));
			const stale = packFingerprintCheckRunSchema.parse(
				await bench.packCheck({ fingerprintsOnly: true })
			);
			expect(stale.valid).toBe(false);
			expect(stale.stale).toEqual([
				{
					file: recordPath,
					pattern: 'empty-collection',
					name: 'collection-empty',
					reason: 'fingerprint',
					tags: ['example-field'],
					origin: expect.objectContaining({
						id: 'orders-empty',
						target: { role: 'region', name: 'Orders' },
					}),
				},
			]);
			expect(stale.changedTags).toContain('example-field');

			const again = patternSaveResultSchema.parse(
				await bench.patternSave({ ...save, replace: true })
			);
			expect(again).toMatchObject({ status: 'complete', implementation: 'collection-empty' });
			expect(again.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
			const repacked = packRunSchema.parse(await bench.pack({}));
			expect(repacked.written).toEqual(
				expect.arrayContaining([recordPath, 'data/example/components/example-field.json'])
			);
			expect(
				packFingerprintCheckRunSchema.parse(await bench.packCheck({ fingerprintsOnly: true }))
			).toMatchObject({ valid: true, stale: [] });
			// The full drift check agrees: the committed records are what a build gives.
			expect(packCheckRunSchema.parse(await bench.packCheck({})).valid).toBe(true);
		} finally {
			await bench.close();
		}
	}, 240_000);
});

describe('Patterns B5 Slice 2: what a saved copy does to the pack', () => {
	let root: string;

	beforeAll(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-b5-pack-')));
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
	});

	it('packs a verified copy and refuses an unbound, failing or edited one', async () => {
		const dir = join(root, 'gated');
		await project(dir);
		await writeFile(
			join(dir, 'package.json'),
			JSON.stringify({ name: 'example-components', version: '1.0.0' })
		);
		await writeFile(
			join(dir, 'spaced.js'),
			`export const OrdersSpaced = {
	render: () => {
		const t = document.createElement('template');
		t.innerHTML = '<main><section aria-label="Orders" style="margin: 16px"><h2>Spaced</h2></section></main>';
		return t.content.firstElementChild;
	},
};
`
		);
		await writeFile(
			join(dir, 'specimen.config.json'),
			JSON.stringify({
				manifest: './manifest.json',
				specimens: [
					entry('orders-empty', 'OrdersEmpty'),
					{ ...entry('orders-spaced', 'OrdersSpaced'), module: './spaced.js' },
				],
				pack: {
					library: 'example',
					title: 'Example',
					prefix: 'example-',
					directory: './pack',
					package: './package.json',
				},
			})
		);
		const copies = join(dir, 'specimens', 'patterns', 'empty-collection', 'copies');
		const bind = async (name: string) => {
			const file = join(copies, `${name}.json`);
			const record = JSON.parse(await readFile(file, 'utf8'));
			await writeFile(file, JSON.stringify({ ...record, setup: 'empty' }, null, '\t'));
		};
		const drop = async (name: string) => {
			for (const extension of ['json', 'html', 'css'])
				await rm(join(copies, `${name}.${extension}`), { force: true });
		};
		const bench = await createSpecimenBench({ root: dir });
		const prefix = 'data/example/patterns/empty-collection';
		try {
			await bench.patternSave({
				id: 'orders-empty',
				target: { role: 'region', name: 'Orders' },
				pattern: 'empty-collection',
				name: 'flush',
				createPattern: true,
			});
			await writeFile(
				join(dir, 'specimens', 'patterns', 'empty-collection', 'pattern.json'),
				JSON.stringify({ pattern: 'empty-collection', scope: 'composition', ...NO_OUTER_MARGIN })
			);
			await bind('flush');

			// Its gate ran on it and held: the packed record says so.
			const packed = packRunSchema.parse(await bench.pack({}));
			expect(packed.written).toContain(`${prefix}/flush.json`);
			expect(
				JSON.parse(await readFile(join(dir, 'pack', `${prefix}/flush.json`), 'utf8'))
			).toMatchObject({
				setup: 'empty',
				keep: [{ id: 'empty-collection.keep.no-outer-margin', basis: 'verified' }],
			});
			expect(
				JSON.parse(await readFile(join(dir, 'pack', `${prefix}.json`), 'utf8')).implementations
			).toEqual([{ kind: 'copy', name: 'flush', linkage: 'copy' }]);

			// A complete copy no gate case runs for leaves its gated keep missing.
			await bench.patternSave({
				id: 'orders-empty',
				target: { role: 'region', name: 'Orders' },
				pattern: 'empty-collection',
				name: 'unbound',
			});
			await expect(bench.pack({})).rejects.toMatchObject({
				code: 'PATTERN_SETUP_MISSING',
				details: { missing: [expect.objectContaining({ path: `${prefix}/unbound.json` })] },
			});
			await drop('unbound');

			// A copy whose gate fails is not packed.
			const spaced = patternSaveResultSchema.parse(
				await bench.patternSave({
					id: 'orders-spaced',
					target: { role: 'region', name: 'Orders' },
					pattern: 'empty-collection',
					name: 'spaced',
				})
			);
			expect(spaced.status).toBe('complete');
			await bind('spaced');
			await expect(bench.pack({})).rejects.toThrow(
				/1 case failed: empty-collection--spaced--gate--no-outer-margin/
			);
			// Even with its case allowed to fail, the copy's keep is not vouched for.
			await expect(
				bench.pack({ allowFailed: ['empty-collection--spaced--gate--no-outer-margin'] })
			).rejects.toThrow(new RegExp(`GATE_FAILED at ${prefix}/spaced\\.json`));
			await drop('spaced');

			// Edited since it was verified: the pack is refused with the recovery, and the drift
			// check fails, but a one-component build answers for its record alone.
			await writeFile(
				join(copies, 'flush.html'),
				'<section aria-label="Orders"><h2>Edited</h2></section>\n'
			);
			await expect(bench.pack({})).rejects.toMatchObject({
				code: 'COPY_REVISION_STALE',
				suggestion: expect.stringContaining('replace: true'),
				details: { edited: [expect.objectContaining({ path: `${prefix}/flush.json` })] },
			});
			expect(packCheckRunSchema.parse(await bench.packCheck({})).valid).toBe(false);
			await expect(bench.pack({ component: 'example-field' })).resolves.toBeDefined();
		} finally {
			await bench.close();
		}
	}, 300_000);
});

describe('Patterns B4: consumer adapted-region case (job 10)', () => {
	let root: string;

	beforeAll(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-b4-consumer-')));
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
	});

	it('runs the external pattern gate against a tagless consumer case and reports kind: case coverage', async () => {
		const pack = join(root, 'example-pack');
		await mkdir(join(pack, 'data', 'example', 'patterns'), { recursive: true });
		await writeFile(
			join(pack, 'data', 'example', 'patterns', 'empty-collection.json'),
			JSON.stringify({
				pattern: 'empty-collection',
				status: 'stable',
				scope: 'composition',
				...NO_OUTER_MARGIN,
			})
		);
		const dir = join(root, 'consumer');
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, 'invoices.js'),
			`export const InvoicesEmpty = {
	render: () => {
		const t = document.createElement('template');
		t.innerHTML = '<section aria-label="Orders"><h2>No invoices yet</h2></section>';
		return t.content.firstElementChild;
	},
};
`
		);
		await writeFile(
			join(dir, 'specimen.config.json'),
			JSON.stringify({
				patternSources: ['../example-pack'],
				specimens: [
					{
						id: 'invoices-empty',
						title: 'Invoices / Empty',
						module: './invoices.js',
						exportName: 'InvoicesEmpty',
						patternSetup: { library: 'example', pattern: 'empty-collection', setup: 'empty' },
					},
				],
			})
		);
		const bench = await createSpecimenBench({ root: dir });
		try {
			const run = gateRunSchema.parse(
				await bench.run({ id: 'invoices-empty--gate--no-outer-margin', capture: 'none' })
			);
			expect(run.outcome.status).toBe('passed');
			const coverage = coverageRunSchema.parse(
				await bench.coverage({ pattern: 'example/empty-collection', workers: 1 })
			);
			expect(coverage.patterns).toMatchObject({
				obligations: 'patterns@1',
				complete: true,
				implementations: [
					{
						patternLibrary: 'example',
						pattern: 'empty-collection',
						kind: 'case',
						case: 'invoices-empty',
						keep: [{ id: 'empty-collection.keep.no-outer-margin', level: 'verified' }],
					},
				],
			});
		} finally {
			await bench.close();
		}
	}, 120_000);
});

describe('Patterns B4: a retained-story origin', () => {
	let root: string;

	beforeAll(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-b4-story-')));
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
	});

	it('counts listeners a story module adds as it loads on both sides, and the render’s as lost', async () => {
		const dir = join(root, 'stories');
		await mkdir(dir, { recursive: true });
		// The module listens on the document as it loads; one story adds a listener as it renders.
		await writeFile(
			join(dir, 'orders.stories.js'),
			`document.addEventListener('click', () => {});
const region = (text) => {
	const t = document.createElement('template');
	t.innerHTML = '<section aria-label="Orders"><h2>' + text + '</h2></section>';
	return t.content.firstElementChild;
};
export default { title: 'Orders' };
export const Quiet = { render: () => region('Quiet') };
export const Delegating = {
	render: () => {
		document.addEventListener('click', () => {});
		return region('Delegating');
	},
};
`
		);
		await writeFile(
			join(dir, 'specimen.config.json'),
			JSON.stringify({ stories: ['./orders.stories.js'] })
		);
		const bench = await createSpecimenBench({ root: dir });
		try {
			const save = (id: string, name: string) =>
				bench.patternSave({
					id,
					target: { role: 'region', name: 'Orders' },
					pattern: 'collection-list',
					name,
					createPattern: true,
				});
			const quiet = patternSaveResultSchema.parse(await save('orders--quiet', 'quiet'));
			expect(quiet.status).toBe('complete');
			const delegating = patternSaveResultSchema.parse(
				await save('orders--delegating', 'delegating')
			);
			expect(delegating.status).toBe('draft');
			expect(delegating.stripped[0]?.detail).toContain('document:click');
		} finally {
			await bench.close();
		}
	}, 120_000);
});
