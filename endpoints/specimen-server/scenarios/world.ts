/**
 * The projects the Patterns scenarios name: the `example` library on Specimen's own fixture elements,
 * a second library for touch or desktop, and an application that copies from `example`. Each is written
 * to a temporary folder, so a scenario may change it.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES = fileURLToPath(
	new URL('../../../foundations/specimen/fixtures/pack-library/', import.meta.url)
);

export const writeText = async (path: string, text: string) => {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text);
};
export const writeJson = (path: string, value: unknown) =>
	writeText(path, `${JSON.stringify(value, null, '\t')}\n`);

/** Changes one text in a file, and refuses to change nothing. */
export async function edit(path: string, from: string, to: string): Promise<void> {
	const text = await readFile(path, 'utf8');
	if (!text.includes(from)) throw new Error(`${path} does not hold ${from}`);
	await writeFile(path, text.replaceAll(from, to));
}

const fixture = (name: string) => readFile(join(FIXTURES, name), 'utf8');

/** The fixture select under another tag and class name, as another library's element. */
const selectAs = async (tag: string, className: string) =>
	(await fixture('select.js'))
		.replaceAll('example-select', tag)
		.replaceAll('ExampleSelect', className);

const statement = (id: string, text: string, gate?: string) =>
	gate ? { id, text, gate } : { id, text };

const sizeSelect = (text: string) => ({
	text,
	targets: {
		control: { role: 'combobox', name: 'Size' },
		medium: { role: 'option', name: 'Medium' },
	},
});

const SELECT = {
	pattern: 'select',
	summary: 'Choose one value from a short list.',
	status: 'stable',
	scope: 'control',
	facets: { purpose: ['choose-one'] },
	useWhen: [statement('select.use.short', 'Use when one of a few known values is picked.')],
	avoidWhen: [statement('select.avoid.free-text', 'Avoid when any text is allowed.')],
	keep: [
		statement(
			'select.keep.named',
			'The control has an accessible name that is not its value.',
			'named'
		),
		statement(
			'select.keep.escape-closes',
			'Escape closes the list and keeps focus on the control.',
			'escape-closes'
		),
		statement('select.keep.shows-choice', 'The chosen option is shown as chosen.', 'shows-choice'),
		statement('select.keep.fits-narrow', 'It fits a 390 px viewport.', 'fits-narrow'),
	],
	customize: [statement('select.customize.options', 'The options and their order are yours.')],
	setups: {
		'three-options': sizeSelect('Mount a select named "Size" with Small, Medium and Large.'),
		'one-chosen': sizeSelect('Mount a select named "Size" with Small, Medium and Large to choose.'),
	},
	gates: {
		named: {
			setup: 'three-options',
			scenario: [
				{
					id: 'name',
					expect: { target: 'control', a11y: { role: 'combobox', name: 'Size', expanded: false } },
				},
			],
		},
		'escape-closes': {
			setup: 'three-options',
			scenario: [
				{ id: 'open', action: { press: 'ArrowDown', target: 'control' } },
				{ id: 'is-open', expect: { target: 'control', a11y: { expanded: true } } },
				{ id: 'escape', action: { press: 'Escape' } },
				{ id: 'closed', expect: { target: 'control', a11y: { expanded: false } } },
				{ id: 'back', expect: { target: 'control', focus: true } },
			],
		},
		'shows-choice': {
			setup: 'one-chosen',
			scenario: [
				{ id: 'open', action: { press: 'ArrowDown', target: 'control' } },
				{ id: 'next', action: { press: 'ArrowDown' } },
				{ id: 'choose', action: { press: 'Enter' } },
				{ id: 'chosen', expect: { target: 'medium', a11y: { selected: true } } },
			],
		},
		'fits-narrow': {
			setup: 'three-options',
			context: { viewport: { width: 390, height: 844 } },
			scenario: [
				{
					id: 'fits',
					expect: { target: 'control', layout: { noOverflow: true, noOuterMargin: true } },
				},
			],
		},
	},
};

const FIELD = {
	pattern: 'field',
	summary: 'Enter a single line of text.',
	status: 'stable',
	scope: 'control',
	facets: { purpose: ['enter-text'] },
	useWhen: [statement('field.use.line', 'Use for one line of free text.')],
	avoidWhen: [statement('field.avoid.choice', 'Avoid when the values are known.')],
	keep: [statement('field.keep.named', 'The field has an accessible name.', 'named')],
	customize: [statement('field.customize.width', 'The width is yours.')],
	setups: {
		labelled: {
			text: 'Mount a text field named "Email".',
			targets: { control: { role: 'textbox', name: 'Email' } },
		},
	},
	gates: {
		named: {
			setup: 'labelled',
			scenario: [
				{ id: 'name', expect: { target: 'control', a11y: { role: 'textbox', name: 'Email' } } },
			],
		},
	},
};

/** A pattern whose one gate names a tag and an attribute, so no other implementation can take it. */
export const LISTBOX = {
	...FIELD,
	pattern: 'listbox',
	summary: 'Choose from a list that is always open.',
	keep: [statement('listbox.keep.shows-choice', 'The choice is shown.', 'shows-choice')],
	useWhen: [statement('listbox.use.open', 'Use when every option must be in view.')],
	avoidWhen: [statement('listbox.avoid.long', 'Avoid for a long list.')],
	customize: [statement('listbox.customize.options', 'The options are yours.')],
	setups: {
		'one-chosen': {
			text: 'Mount a listbox with one option chosen.',
			targets: { list: { role: 'listbox' } },
		},
	},
	gates: {
		'shows-choice': {
			setup: 'one-chosen',
			scenario: [
				{ id: 'pick', action: { click: { selector: 'example-option[selected]' } } },
				{ id: 'chosen', expect: { target: 'list', state: { attribute: 'selected', equals: '' } } },
			],
		},
	},
};

/** What an author adds to the skeleton `createPattern` writes for `empty-collection`. */
export const EMPTY_COLLECTION = {
	pattern: 'empty-collection',
	summary: 'Say that a collection is empty and what will fill it.',
	status: 'stable',
	scope: 'composition',
	useWhen: [statement('empty-collection.use.empty', 'Use when a list holds nothing yet.')],
	avoidWhen: [statement('empty-collection.avoid.loading', 'Avoid while the list is loading.')],
	keep: [
		statement(
			'empty-collection.keep.no-outer-margin',
			'The region adds no outer margin.',
			'no-outer-margin'
		),
	],
	customize: [statement('empty-collection.customize.copy', 'The heading and the words are yours.')],
	setups: {
		empty: {
			text: 'Mount the region with nothing in its collection.',
			targets: { region: { role: 'region' } },
		},
	},
	gates: {
		'no-outer-margin': {
			setup: 'empty',
			scenario: [{ id: 'flush', expect: { target: 'region', layout: { noOuterMargin: true } } }],
		},
	},
};

const FRUIT_PICKER = {
	pattern: 'picker-section',
	status: 'preview',
	scope: 'composition',
	summary: 'Pick one value inside a named section.',
	useWhen: [statement('picker-section.use.one', 'Use when a section holds one choice.')],
	avoidWhen: [statement('picker-section.avoid.many', 'Avoid when a section holds several.')],
	keep: [statement('picker-section.keep.named', 'The section is named.')],
	customize: [statement('picker-section.customize.options', 'The options are yours.')],
};

const OPTIONS =
	'<example-option value="s">Small</example-option><example-option value="m">Medium</example-option><example-option value="l">Large</example-option>';
const selectMarkup = (tag: string) => `<${tag} label="Size">${OPTIONS}</${tag}>`;

const MARKUP = `const markup = (html) => {
	const template = document.createElement('template');
	template.innerHTML = html;
	return template.content.firstElementChild;
};
`;

const specimen = (id: string, exportName: string, rest: object = {}) => ({
	id,
	title: `Cases/${exportName}`,
	module: './specimens.js',
	exportName,
	...rest,
});
const setupCases = (tag: string, name: string, setups: readonly string[], library?: string) =>
	setups.map((setup) =>
		specimen(`${tag}-${setup}`, name, {
			title: `Cases/${tag}/${setup}`,
			component: tag,
			patternSetup: { ...(library ? { library } : {}), pattern: 'select', setup },
		})
	);

const pack = (library: string) => ({
	library,
	title: `The ${library} library`,
	prefix: `${library}-`,
	directory: './pack',
	package: './library.json',
	import: `${library}-components/{module}`,
});
const libraryJson = (library: string) => ({ name: `${library}-components`, version: '1.0.0' });

export interface ExampleOptions {
	/** `example-dropdown`, deprecated, also implements `select`. */
	dropdown?: boolean;
	/** The orders screens are in the library's own cases. */
	orders?: boolean;
	/** `empty-collection` and the `picker-section` pattern are written, for their copies. */
	compositions?: boolean;
}

export async function writeExample(root: string, options: ExampleOptions = {}): Promise<void> {
	await writeText(join(root, 'custom-elements.json'), await fixture('custom-elements.json'));
	await writeText(join(root, 'field.js'), await fixture('field.js'));
	await writeText(join(root, 'select.js'), await fixture('select.js'));
	await writeText(join(root, 'dropdown.js'), await selectAs('example-dropdown', 'ExampleDropdown'));
	await writeJson(join(root, 'library.json'), libraryJson('example'));
	const guides = {
		'example-field': { summary: 'One line of text.', status: 'stable', implements: ['field'] },
		'example-option': { summary: 'One choice in a select.', status: 'stable' },
		'example-select': { summary: 'Pick one value.', status: 'stable', implements: ['select'] },
		'example-dropdown': {
			summary: 'The select before example-select.',
			status: 'deprecated',
			replacedBy: 'example-select',
			...(options.dropdown ? { implements: ['select'] } : {}),
		},
	};
	for (const [tag, guide] of Object.entries(guides))
		await writeJson(join(root, 'guides', `${tag}.guide.json`), { tag, ...guide });
	const patterns = [
		SELECT,
		FIELD,
		...(options.compositions ? [EMPTY_COLLECTION, FRUIT_PICKER] : []),
	];
	for (const pattern of patterns) await writePattern(root, pattern);
	await writeText(
		join(root, 'specimens.js'),
		`import './field.js';
import './select.js';
import './dropdown.js';
${MARKUP}
export const Field = { render: () => markup('<example-field label="Email"></example-field>') };
export const Select = { render: () => markup('${selectMarkup('example-select')}') };
export const Dropdown = { render: () => markup('${selectMarkup('example-dropdown')}') };
export const OrdersEmpty = {
	render: () => markup('<main><section aria-label="Orders"><h2>No orders yet</h2><p>Orders you place show here.</p><example-field label="Search"></example-field></section></main>'),
};
export const OrdersList = {
	render: () => {
		const page = markup('<main><section aria-label="Orders"><table><thead><tr><th>Order</th></tr></thead><tbody><tr><td>First</td></tr><tr><td>Second</td></tr></tbody></table></section></main>');
		for (const row of page.querySelectorAll('tbody tr')) row.addEventListener('click', () => {});
		return page;
	},
};
export const FruitPicker = {
	render: () => markup('<main><section aria-label="Fruit"><example-select label="Fruit"><example-option value="a">Apple</example-option></example-select></section></main>'),
};
`
	);
	const setups = ['three-options', 'one-chosen'];
	await writeJson(join(root, 'specimen.config.json'), {
		manifest: './custom-elements.json',
		guides: ['./guides/*.guide.json'],
		pack: pack('example'),
		specimens: [
			specimen('example-field-labelled', 'Field', {
				component: 'example-field',
				patternSetup: { pattern: 'field', setup: 'labelled' },
			}),
			...setupCases('example-select', 'Select', setups),
			...(options.dropdown ? setupCases('example-dropdown', 'Dropdown', setups) : []),
			...(options.orders
				? [
						specimen('orders-empty', 'OrdersEmpty'),
						specimen('orders-list', 'OrdersList'),
						specimen('fruit', 'FruitPicker'),
					]
				: []),
		],
	});
}

export const writePattern = (root: string, pattern: { pattern: string }) =>
	writeJson(join(root, 'specimens', 'patterns', pattern.pattern, 'pattern.json'), pattern);

/** A library of one select that claims `example/select`, whose pack it reads from `example`. */
export async function writeSelectLibrary(
	root: string,
	example: string,
	library: 'touch' | 'desktop',
	options: { tag: string; className: string; setups: readonly string[]; contexts?: object }
): Promise<void> {
	const { tag, className, setups, contexts } = options;
	await writeText(join(root, 'select.js'), await selectAs(tag, className));
	await writeJson(join(root, 'library.json'), libraryJson(library));
	await writeJson(join(root, 'custom-elements.json'), {
		schemaVersion: '1.0.0',
		modules: [
			{
				kind: 'javascript-module',
				path: 'select.js',
				declarations: [
					{
						kind: 'class',
						name: className,
						customElement: true,
						tagName: tag,
						attributes: [{ name: 'label', type: { text: 'string' } }],
					},
				],
			},
		],
	});
	await writeJson(join(root, 'guides', `${tag}.guide.json`), {
		tag,
		summary: `Pick one value, for ${library}.`,
		status: 'stable',
		implements: [{ library: 'example', pattern: 'select' }],
		...(contexts ? { contexts } : {}),
	});
	await writeText(
		join(root, 'specimens.js'),
		`import './select.js';
${MARKUP}
export const Select = { render: () => markup('${selectMarkup(tag)}') };
`
	);
	await writeJson(join(root, 'specimen.config.json'), {
		manifest: './custom-elements.json',
		guides: ['./guides/*.guide.json'],
		patternSources: [example],
		pack: { ...pack(library), prefix: `${tag.split('-')[0]}-` },
		specimens: setupCases(tag, 'Select', setups, 'example'),
	});
}

/** An application with one region, adapted from a copy of `example/empty-collection`. */
export async function writeConsumer(
	root: string,
	example: string,
	region: { html: string; css: string }
): Promise<void> {
	await writeText(join(root, 'field.js'), await fixture('field.js'));
	await writeText(
		join(root, 'specimens.js'),
		`import './field.js';
${MARKUP}
const style = document.createElement('style');
style.textContent = ${JSON.stringify(region.css)};
document.head.append(style);
export const InvoicesEmpty = { render: () => markup(${JSON.stringify(region.html)}) };
`
	);
	await writeJson(join(root, 'specimen.config.json'), {
		patternSources: [example],
		specimens: [
			specimen('invoices-empty', 'InvoicesEmpty', {
				patternSetup: { library: 'example', pattern: 'empty-collection', setup: 'empty' },
			}),
		],
	});
}

/** Renames `example-field`'s `label` attribute, in its declaration, its code and every use of it. */
export async function renameFieldLabel(root: string): Promise<void> {
	const path = join(root, 'custom-elements.json');
	const manifest = JSON.parse(await readFile(path, 'utf8'));
	for (const module of manifest.modules)
		for (const declaration of module.declarations) {
			if (declaration.tagName !== 'example-field') continue;
			for (const member of [...declaration.members, ...declaration.attributes]) {
				if (member.name === 'label') member.name = 'caption';
				if (member.fieldName === 'label') member.fieldName = 'caption';
			}
		}
	await writeJson(path, manifest);
	await edit(join(root, 'field.js'), "'label'", "'caption'");
	await edit(join(root, 'specimens.js'), '<example-field label=', '<example-field caption=');
}
