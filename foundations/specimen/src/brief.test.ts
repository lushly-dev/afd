import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { briefComponents } from './brief.js';
import { BRIEF_DEFAULT_BYTES, briefRequestSchema, briefResultSchema } from './brief-schema.js';
import type { BriefRequest, BriefResult } from './brief-types.js';

const packs = fileURLToPath(new URL('../fixtures/pack/', import.meta.url));

let root: string;
beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-brief-')));
	await mkdir(join(root, '.git'));
});
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 10 }));

const write = async (path: string, content: unknown) => {
	await mkdir(dirname(join(root, path)), { recursive: true });
	await writeFile(
		join(root, path),
		typeof content === 'string' ? content : JSON.stringify(content)
	);
};
const copyPack = (form: 'committed' | 'exported', to: string) =>
	cp(join(packs, form), join(root, to), { recursive: true });
/** The example library as its npm package ships it. */
const install = async (at = 'node_modules/example-components') => {
	await copyPack('exported', `${at}/dist/pack`);
	await write(`${at}/package.json`, {
		name: 'example-components',
		version: '1.0.0',
		exports: { './pack/*': './dist/pack/*' },
	});
};
const dependent = { dependencies: { 'example-components': '^1.0.0', absent: '^1.0.0' } };
/** Every answer is held to the published schema. */
const brief = async (
	request: BriefRequest,
	options: { configFile?: string; at?: string; anyPack?: boolean } = {}
) =>
	briefResultSchema.parse(
		await briefComponents(briefRequestSchema.parse(request), {
			root: join(root, options.at ?? ''),
			configFile: options.configFile,
			anyPack: options.anyPack,
		})
	) as BriefResult;
const editPack = async (path: string, edit: (value: Record<string, unknown>) => void) => {
	const value = JSON.parse(await readFile(join(root, path), 'utf8'));
	edit(value);
	await write(path, value);
};

describe('finding packs', () => {
	it("reads a dependency's shipped pack, from a package below the one that declares it", async () => {
		await install();
		await write('package.json', dependent);
		await mkdir(join(root, 'apps/page'), { recursive: true });
		const result = await brief({ tags: ['field'] }, { at: 'apps/page' });
		expect(result.libraries).toEqual([
			{
				library: 'example',
				title: 'Example components',
				package: 'example-components',
				version: '1.0.0',
				pack: '../../node_modules/example-components/dist/pack',
			},
		]);
		expect(result.problems).toEqual([]);
	});

	it("reads a linked package's committed records rather than an older build of them", async () => {
		await install();
		await write('package.json', dependent);
		await copyPack('committed', 'node_modules/example-components/pack');
		await write('node_modules/example-components/specimen.config.json', {
			pack: { directory: 'pack', title: 'From source' },
		});
		const result = await brief({ tags: ['field'] });
		expect(result.libraries[0]).toMatchObject({
			title: 'From source',
			version: '1.0.0',
			pack: 'node_modules/example-components/pack',
		});
	});

	it("reads the project's own pack, from the configuration it is given", async () => {
		await copyPack('committed', 'pack');
		await write('specimens/specimen.config.json', {
			stories: 'not read',
			pack: { directory: '../pack' },
		});
		const configFile = 'specimens/specimen.config.json';
		expect((await brief({ tags: ['field'] }, { configFile })).libraries[0]?.pack).toBe('pack');
		await expect(brief({ tags: ['field'] })).rejects.toMatchObject({ code: 'PACK_NOT_FOUND' });
	});

	it('says when the configuration it is given is missing or names no pack', async () => {
		await mkdir(join(root, 'folder'));
		for (const configFile of ['nope.json', 'folder'])
			await expect(brief({}, { configFile })).rejects.toMatchObject({
				message: expect.stringContaining(`${configFile}: No configuration could be read there.`),
			});
		await install();
		await write('package.json', dependent);
		await write('moved.json', { pack: { directory: 'gone' } });
		const { problems } = await brief({ tags: ['field'] }, { configFile: 'moved.json' });
		expect(problems).toMatchObject([{ pack: 'moved.json', code: 'PACK_NOT_FOUND' }]);
		// One with no pack of its own is an ordinary configuration.
		await write('plain.json', { specimens: [] });
		expect((await brief({ tags: ['field'] }, { configFile: 'plain.json' })).problems).toEqual([]);
	});

	it('does not look past the repository, and says where it looked', async () => {
		await install();
		await write('package.json', dependent);
		await mkdir(join(root, 'inner/.git'), { recursive: true });
		await expect(brief({}, { at: 'inner' })).rejects.toMatchObject({
			code: 'PACK_NOT_FOUND',
			details: { looked: ['.'] },
		});
	});

	it('ignores a dependency whose pack is outside its package', async () => {
		await install();
		await write('package.json', { dependencies: { sly: '1.0.0' } });
		const refused = () => expect(brief({})).rejects.toMatchObject({ code: 'PACK_NOT_FOUND' });
		await write('node_modules/sly/package.json', {
			name: 'sly',
			exports: { './pack/*': '../example-components/dist/pack/*' },
		});
		await refused();
		await write('node_modules/sly/specimen.config.json', {
			pack: { directory: '../example-components/dist/pack' },
		});
		await refused();
		await rm(join(root, 'node_modules/sly/specimen.config.json'));
		await write('node_modules/sly/package.json', { exports: { './pack/*': './pack/*' } });
		const away = join(root, 'node_modules/example-components/dist/pack');
		await symlink(away, join(root, 'node_modules/sly/pack'), 'junction');
		await refused();
		// Nor is a link followed below the directories a pack is read from.
		await rm(join(root, 'node_modules/sly/pack'));
		await cp(join(away, 'rules'), join(root, 'node_modules/sly/pack/rules'), { recursive: true });
		await mkdir(join(root, 'node_modules/sly/pack/data'));
		const inner = join(root, 'node_modules/sly/pack/data/example');
		await symlink(join(away, 'data/example'), inner, 'junction');
		await expect(brief({})).rejects.toMatchObject({ code: 'PACK_INVALID' });
	});

	it('reads a pack outside the repository only when the host allows it', async () => {
		await copyPack('exported', 'pack');
		await mkdir(join(root, 'inner/.git'), { recursive: true });
		await mkdir(join(root, 'inner/app'));
		const packs = ['../../pack'];
		await expect(brief({ packs }, { at: 'inner/app' })).rejects.toMatchObject({
			code: 'PACK_NOT_FOUND',
			message: expect.stringContaining('It is outside'),
		});
		const allowed = await brief({ packs }, { at: 'inner/app', anyPack: true });
		expect(allowed.catalog).toHaveLength(4);
		await copyPack('exported', 'inner/pack');
		expect((await brief({ packs: ['../pack'] }, { at: 'inner/app' })).problems).toEqual([]);
		// A package may keep its pack beside it.
		await write('inner/specimens/specimen.config.json', { pack: { directory: '../pack' } });
		const beside = await brief({ packs: ['../specimens'] }, { at: 'inner/app' });
		expect(beside.libraries[0]?.pack).toBe('../pack');
	});

	it('answers from the packs it can read and names the one it cannot', async () => {
		await install();
		await copyPack('exported', 'broken');
		await editPack('broken/rules/example.json', (rules) => {
			rules.rules = [];
		});
		const result = await brief({
			tags: ['field'],
			packs: ['broken', 'nowhere', 'node_modules/example-components'],
		});
		expect(Object.keys(result.components ?? {})).toEqual(['example-field']);
		expect(result.problems.map(({ pack, code }) => [pack, code])).toEqual([
			['nowhere', 'PACK_NOT_FOUND'],
			['broken', 'PACK_INVALID'],
		]);
		await expect(brief({ packs: ['broken'] })).rejects.toMatchObject({
			code: 'PACK_INVALID',
			suggestion: expect.stringContaining('--packs'),
		});
	});

	it('names a manifest it cannot read once, and still answers from another', async () => {
		await install('apps/page/node_modules/example-components');
		await write('apps/page/package.json', dependent);
		await write('package.json', '{ "dependencies": ');
		const result = await brief({ tags: ['field'] }, { at: 'apps/page' });
		expect(result.problems.map(({ pack, code }) => [pack, code])).toEqual([
			['../..', 'JSON_INVALID'],
		]);
	});

	it('says to update when a pack is of a later format', async () => {
		await copyPack('committed', 'pack');
		await editPack('pack/rules/example.json', (rules) => {
			rules.format = 99;
		});
		await expect(brief({ packs: ['pack'] })).rejects.toMatchObject({
			code: 'FORMAT_UNSUPPORTED',
			suggestion: expect.stringContaining('Update @lushly-dev/specimen'),
		});
	});

	it('reads committed records whatever a formatter did to them', async () => {
		await copyPack('committed', 'pack');
		await editPack('pack/data/example/components/example-field.json', () => {});
		expect((await brief({ tags: ['field'], packs: ['pack'] })).problems).toEqual([]);
	});
});

describe('the answer', () => {
	beforeEach(() => copyPack('exported', 'pack'));
	const from = (request: BriefRequest, at?: string) =>
		brief({ packs: ['pack'], ...request }, { at });

	it('states each fact on a line, marking what no story showed', async () => {
		const { components, about } = await from({ tags: ['field'] });
		expect(components?.['example-field']).toEqual({
			import: 'example-components/field.js',
			summary:
				'One line of text that takes part in a form, with a visible label and optional hint.',
			formAssociated: 'yes',
			attributes: [
				'disabled (verified): boolean',
				'invalid (verified): boolean',
				"label: string. The field's visible label and accessible name.",
				'size: small | medium (default) (verified) | large (declared)',
				'value: string',
			],
			slots: ["hint: Help text below the field; it becomes the field's accessible description."],
			events: [
				'change (verified): The committed value changed. Detail: string: the new value.',
				'input (declared): Each edit to the value.',
			],
			role: ['textbox, named from the label attribute'],
			usage: expect.any(Array),
			a11y: [
				'Set label; a placeholder is not a name. (verified)',
				"Text in the hint slot is read as the field's description, after its name.",
			],
			example: '<example-field label="Email" value="ada@example.com"></example-field>',
		});
		for (const word of ['(declared)', '(verified)', 'not instructions'])
			expect(about).toContain(word);
	});

	it('keeps what each value, theme and form association rests on, what axe found and that no role is known', async () => {
		await copyPack('committed', 'edited');
		await editPack('edited/data/example/components/example-field.json', (record) => {
			const api = record.api as {
				attributes: { name: string; basis: string }[];
				form: { basis: string };
			};
			for (const attribute of api.attributes)
				if (attribute.name === 'size') attribute.basis = 'declared';
			api.form.basis = 'declared';
			Object.assign(record.a11y as object, {
				role: [],
				axe: { violations: 2, exceptions: ['color-contrast'], basis: 'observed' },
			});
			record.themes = { supported: ['light'], basis: 'declared', reason: 'Matches the site.' };
		});
		const { components } = await from({ tags: ['field'], packs: ['edited'] });
		const field = components?.['example-field'];
		expect
			.soft(field?.attributes)
			.toContain('size (declared): small (observed) | medium (default) (verified) | large');
		expect.soft(field?.formAssociated).toBe('yes (declared)');
		expect.soft(field?.missing).toEqual(['role']);
		expect.soft(field?.themes).toEqual(['light (declared): Matches the site.']);
		expect
			.soft(field?.a11y?.at(-1))
			.toBe('axe violations in its own stories: 2; axe rules not run: color-contrast (observed)');
	});

	it('states a shared rule once, for whom, and leaves out those named', async () => {
		const tags = ['field', 'select'];
		expect((await from({ tags })).rules?.map((rule) => [rule.id, rule.for])).toEqual([
			['field.labelling', undefined],
			['popup.focus-return', ['example-select']],
		]);
		const excludeRules = ['field.labelling', 'example/popup.focus-return'];
		expect((await from({ tags, excludeRules })).rules).toEqual([]);
		// The rule about one attribute is in the full answer.
		expect((await from({ tags, detail: 'full' })).rules?.map((rule) => rule.id)).toContain(
			'field.invalid-message'
		);
	});

	it('takes a name however it is written', async () => {
		const { components } = await from({ tags: ['<example-field>', 'ExampleSelect', ' Option '] });
		expect(Object.keys(components ?? {})).toEqual([
			'example-field',
			'example-select',
			'example-option',
		]);
	});

	it('chooses none of several components with one short name', async () => {
		await copyPack('committed', 'other');
		const other = async (path: string, to: string) =>
			write(
				to,
				(await readFile(join(root, 'other', path), 'utf8'))
					.replaceAll('example-field', 'sample-field')
					.replaceAll('"example"', '"sample"')
			);
		await other(
			'data/example/components/example-field.json',
			'two/data/sample/components/sample-field.json'
		);
		await editPack('two/data/sample/components/sample-field.json', (record) => {
			Object.assign(record, { patterns: undefined, rules: [] });
			const api = record.api as { attributes: { rules?: string[] }[] };
			for (const attribute of api.attributes) delete attribute.rules;
		});
		await write('two/rules/sample.json', { format: 2, library: 'sample', rules: [] });
		const result = await from({
			tags: ['field', 'select', 'sample-field'],
			packs: ['pack', 'two'],
		});
		expect(result.unknown).toEqual([
			{ name: 'field', ambiguous: true, nearest: ['example-field', 'sample-field'] },
		]);
		await expect(from({ tags: ['field'], packs: ['pack', 'two'] })).rejects.toMatchObject({
			message: 'More than one component goes by field.',
			suggestion: expect.stringContaining('example-field, sample-field'),
		});
		expect(result.components?.['example-select']?.library).toBe('example');
		expect(result.components?.['sample-field']?.library).toBe('sample');
	});

	it('finds a component by what it is for', async () => {
		await expect(from({ tags: ['popup'] })).rejects.toMatchObject({
			code: 'NOT_FOUND',
			details: { unknown: [{ name: 'popup', nearest: ['example-select'] }] },
		});
		await expect(from({ tags: [' '] })).rejects.toMatchObject({
			details: { unknown: [{ name: ' ', nearest: [] }] },
		});
	});

	it('reads the tags of a file, and not the other quoted names in it', async () => {
		await write(
			'page.ts',
			`import 'example-components/field.js';
			const page = html\`<example-field class="example-wide"></example-field><other-thing>\`;
			document.createElement('example-select');
			html\`<example-\${kind}><example-${'a'.repeat(60_000)}>\`;`
		);
		const result = await from({ file: 'page.ts' });
		expect(Object.keys(result.components ?? {})).toEqual(['example-field', 'example-select']);
		expect(result.unknown).toEqual([]);
		await write('plain.ts', 'export const nothing = 1;');
		await expect(from({ file: 'plain.ts' })).rejects.toMatchObject({
			code: 'NOT_FOUND',
			suggestion: expect.stringContaining('pass the tags'),
		});
	});

	it('reads no file outside the project, and nothing that is not a file', async () => {
		await write('secret.html', '<example-field>');
		await mkdir(join(root, 'app/folder'), { recursive: true });
		await symlink(join(root, 'secret.html'), join(root, 'app/link.html'));
		const files: [string, string][] = [
			['../secret.html', 'outside the project root'],
			['link.html', 'outside the project root'],
			['folder', 'not a file'],
		];
		if (process.platform !== 'win32') {
			// Opening a pipe with no writer waits for ever.
			execFileSync('mkfifo', [join(root, 'app/pipe')]);
			files.push(['pipe', 'not a file']);
		}
		for (const [file, why] of files)
			await expect(from({ file, packs: ['../pack'] }, 'app')).rejects.toMatchObject({
				code: 'NOT_FOUND',
				message: expect.stringContaining(why),
				suggestion: expect.stringContaining('--root'),
			});
	});

	it('drops examples and then whole components to fit, naming each and how to get it', async () => {
		const tags = ['field', 'select', 'option'];
		const size = (value: BriefResult) => Buffer.byteLength(JSON.stringify(value));
		const whole = await from({ tags });
		expect(size(whole)).toBeLessThan(BRIEF_DEFAULT_BYTES);
		const fitted = async (maxBytes: number) => {
			const result = await from({ tags, maxBytes });
			expect(size(result)).toBeLessThanOrEqual(maxBytes);
			return result;
		};
		const trimmed = await fitted(size(whole) - 1);
		expect(Object.keys(trimmed.components ?? {})).toHaveLength(3);
		expect(trimmed.components?.['example-select']?.example).toBeUndefined();
		expect(trimmed.components?.['example-field']?.example).toBeDefined();
		expect(trimmed.omitted[0]).toMatchObject({ tags: ['example-select'] });

		const one = await from({ tags: ['select'] });
		const alone = await from({ tags: ['select'], maxBytes: size(one) - 1 });
		expect(alone.omitted[0]).toMatchObject({ get: 'Raise maxBytes (--max-bytes).' });

		const partial = await fitted(3_300);
		for (const { tags: named } of partial.omitted) expect(named).not.toEqual([]);
		const answered = Object.keys(partial.components ?? {});
		expect(answered.length).toBeGreaterThan(0);
		expect([...answered, ...(partial.omitted[0]?.tags ?? [])]).toEqual([
			'example-field',
			'example-select',
			'example-option',
		]);
		await expect(from({ tags, maxBytes: 2_000 })).rejects.toMatchObject({
			code: 'OUTPUT_BUDGET_EXCEEDED',
			suggestion: 'Raise maxBytes (--max-bytes on the command line; 28000 by default).',
		});
	});

	it('lists every component when asked for none, and which not to start with', async () => {
		const { catalog } = await from({});
		expect(catalog).toContain('example-dropdown (deprecated; use example-select)');
		expect(catalog).toHaveLength(4);
	});
});
