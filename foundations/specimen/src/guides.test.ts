import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createSpecimenBench } from './bench.js';
import { loadConfig } from './config.js';
import { guideJsonSchemas } from './guide-schema.js';
import { guidePatternRegExp } from './guides.js';

const fixture = fileURLToPath(new URL('../fixtures/guides/', import.meta.url));
const schemaRoot = fileURLToPath(new URL('../schema/guide/', import.meta.url));
const projects: string[] = [];

async function project(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'specimen-guides-'));
	projects.push(root);
	await cp(fixture, root, { recursive: true });
	return root;
}
afterEach(async () => {
	await Promise.all(
		projects.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 10 }))
	);
});

async function validate(root: string, target?: { id?: string; file?: string }) {
	const bench = await createSpecimenBench({ root });
	try {
		return bench.validate(target);
	} finally {
		await bench.close();
	}
}
const writeGuide = (root: string, name: string, value: unknown) =>
	writeFile(
		join(root, 'src', name),
		typeof value === 'string' ? value : JSON.stringify(value, null, '\t')
	);
const editConfig = async (root: string, edit: (config: Record<string, unknown>) => void) => {
	const path = join(root, 'specimen.config.json');
	const config = JSON.parse(await readFile(path, 'utf8'));
	edit(config);
	await writeFile(path, JSON.stringify(config));
};
const button = { tag: 'example-button' };
const line = (id: string, text = 'A statement.', members?: string[]) => ({
	id,
	text,
	...(members ? { members } : {}),
});

describe('guide files', () => {
	it('loads the fixture guide and its shared rules', async () => {
		const { guides } = await loadConfig({ root: fixture });
		expect(guides?.problems).toEqual([]);
		expect(guides?.files).toEqual(['./src/example-button.guide.json', './src/shared.guide.json']);
		expect(guides?.components.map((guide) => guide.tag)).toEqual(['example-button']);
		expect(guides?.components[0]?.usage?.map((statement) => statement.id)).toEqual([
			'button.when',
			'button.disabled',
		]);
		expect(guides?.rules.map((rule) => rule.id)).toEqual([
			'actions.disabled-state',
			'actions.one-primary',
		]);
	});

	it('validates clean, counting the guide files', async () => {
		expect(await validate(fixture)).toEqual({
			valid: true,
			scope: 'static',
			checked: 2,
			issues: [],
		});
	});

	it('leaves a project with no guides key as it was', async () => {
		const root = await project();
		await editConfig(root, (config) => {
			delete config.guides;
		});
		expect((await loadConfig({ root })).guides).toBeUndefined();
		expect(await validate(root)).toEqual({ valid: true, scope: 'static', checked: 0, issues: [] });
	});

	it('needs a manifest', async () => {
		const root = await project();
		await editConfig(root, (config) => {
			delete config.manifest;
		});
		await expect(loadConfig({ root })).rejects.toThrow('configuration.guides');
	});

	const failures: [string, string, unknown, string, string?][] = [
		['not JSON', 'x.guide.json', '{ nope', 'GUIDE_JSON_INVALID'],
		['an unknown key', 'x.guide.json', { ...button, extra: 1 }, 'GUIDE_SCHEMA_INVALID'],
		['no tag', 'x.guide.json', { summary: 'A summary.' }, 'GUIDE_SCHEMA_INVALID', 'tag'],
		[
			'a bad statement id',
			'x.guide.json',
			{ ...button, usage: [line('NotAnId')] },
			'GUIDE_SCHEMA_INVALID',
			'usage[0].id',
		],
		[
			'a replacement on a component not deprecated',
			'x.guide.json',
			{ ...button, status: 'stable', replacedBy: 'example-link' },
			'GUIDE_SCHEMA_INVALID',
		],
		[
			'two roles for one state',
			'x.guide.json',
			{
				...button,
				roles: [
					{ state: 'open', role: 'list' },
					{ state: 'open', role: 'button' },
				],
			},
			'GUIDE_SCHEMA_INVALID',
			'roles',
		],
		[
			'a rule that applies to nothing',
			'x.guide.json',
			{ rules: [{ id: 'a.b', text: 'A rule.', appliesTo: {} }] },
			'GUIDE_SCHEMA_INVALID',
			'rules[0].appliesTo',
		],
		[
			'a summary over 160 characters',
			'x.guide.json',
			{ ...button, summary: 'x'.repeat(161) },
			'GUIDE_TEXT_TOO_LONG',
			'summary',
		],
		[
			'a statement over 240 characters',
			'x.guide.json',
			{ ...button, a11y: [line('a.b', 'x'.repeat(241))] },
			'GUIDE_TEXT_TOO_LONG',
			'a11y[0].text',
		],
		[
			'a control character',
			'x.guide.json',
			{ ...button, usage: [line('a.b', 'two\nlines')] },
			'GUIDE_TEXT_INVALID',
			'usage[0].text',
		],
		[
			'a tag the manifest lacks',
			'x.guide.json',
			{ tag: 'example-nope' },
			'GUIDE_UNKNOWN_TAG',
			'tag',
		],
		[
			'a replacement the manifest lacks',
			'x.guide.json',
			{ tag: 'example-link', status: 'deprecated', replacedBy: 'example-nope' },
			'GUIDE_UNKNOWN_TAG',
			'replacedBy',
		],
		[
			'a rule for a tag the manifest lacks',
			'x.guide.json',
			{ rules: [{ id: 'a.b', text: 'A rule.', appliesTo: { tags: ['example-nope'] } }] },
			'GUIDE_UNKNOWN_TAG',
			'rules[0].appliesTo.tags[0]',
		],
		[
			'a member that does not exist',
			'x.guide.json',
			{ tag: 'example-link', usage: [line('a.b', 'A statement.', ['disabled'])] },
			'GUIDE_UNKNOWN_MEMBER',
			'usage[0].members[0]',
		],
		[
			'a rule for an attribute no component has',
			'x.guide.json',
			{ rules: [{ id: 'a.b', text: 'A rule.', appliesTo: { attributes: ['nope'] } }] },
			'GUIDE_UNKNOWN_MEMBER',
			'rules[0].appliesTo.attributes[0]',
		],
		[
			'a second guide for one tag',
			'z.guide.json',
			{ tag: 'example-button' },
			'GUIDE_DUPLICATE_TAG',
			'tag',
		],
		[
			'an id another guide uses',
			'z.guide.json',
			{ tag: 'example-link', usage: [line('button.when')] },
			'GUIDE_DUPLICATE_ID',
			'usage[0].id',
		],
		[
			'a rule id a statement uses',
			'z.guide.json',
			{ rules: [{ id: 'button.when', text: 'A rule.', appliesTo: { tags: ['example-link'] } }] },
			'GUIDE_DUPLICATE_ID',
			'rules[0].id',
		],
	];
	it.each(failures)('reports %s', async (_name, file, value, code, field) => {
		const root = await project();
		await writeGuide(root, file, value);
		const report = await validate(root);
		expect(report.valid).toBe(false);
		const issue = report.issues.find((item) => item.code === code);
		expect(issue, JSON.stringify(report.issues)).toMatchObject({
			severity: 'error',
			importPath: `./src/${file}`,
			...(field === undefined ? {} : { field }),
		});
		expect(issue?.suggestion).toBeTruthy();
	});

	it('defers an unknown member when a plugin could add it', async () => {
		const root = await project();
		await writeFile(join(root, 'plugin.js'), 'export default {};');
		await editConfig(root, (config) => {
			config.plugins = ['./plugin.js'];
		});
		await writeGuide(root, 'x.guide.json', {
			tag: 'example-link',
			usage: [line('a.b', 'A statement.', ['from-plugin'])],
		});
		const report = await validate(root);
		expect(report.valid).toBe(true);
		expect(report.issues).toMatchObject([{ severity: 'deferred', code: 'GUIDE_UNKNOWN_MEMBER' }]);
	});

	it('warns of a pattern that matches nothing, and reports an invalid one', async () => {
		const root = await project();
		await editConfig(root, (config) => {
			config.guides = [
				'src/**/*.nothing.json',
				'src/@(a|b).json',
				'../outside/*.json',
				'src/{a/b}.json',
				'src/foo**/a.json',
			];
		});
		const report = await validate(root);
		expect(report.issues.map((issue) => [issue.severity, issue.code])).toEqual([
			['warning', 'GUIDE_NO_FILES'],
			['error', 'GUIDE_PATTERN_INVALID'],
			['error', 'GUIDE_PATTERN_INVALID'],
			['error', 'GUIDE_PATTERN_INVALID'],
			['error', 'GUIDE_PATTERN_INVALID'],
		]);
	});

	it('follows no link and reads no node_modules or hidden directory', async () => {
		const root = await project();
		const outside = await project();
		await symlink(join(outside, 'src'), join(root, 'src', 'linked'));
		for (const directory of ['node_modules/dep', '.hidden']) {
			await mkdir(join(root, 'src', directory), { recursive: true });
			await writeFile(join(root, 'src', directory, 'a.guide.json'), '{ nope');
		}
		const { guides } = await loadConfig({ root });
		expect(guides?.files).toEqual(['./src/example-button.guide.json', './src/shared.guide.json']);
	});

	it('refuses a link in the fixed part of a pattern that leads outside the root', async () => {
		const root = await project();
		const outside = await project();
		await symlink(join(outside, 'src'), join(root, 'src', 'linked'));
		await editConfig(root, (config) => {
			config.guides = ['src/linked/*.guide.json'];
		});
		const { guides } = await loadConfig({ root });
		expect(guides?.files).toEqual([]);
		expect(guides?.problems.map((problem) => problem.code)).toEqual(['GUIDE_PATTERN_INVALID']);
	});

	// Windows has no POSIX mode bits: chmod 0o000 leaves the file and directory readable.
	it.skipIf(process.platform === 'win32')(
		'reports a file or directory it cannot read, and still opens',
		async () => {
			const root = await project();
			await writeGuide(root, 'locked.guide.json', { tag: 'example-link' });
			await mkdir(join(root, 'src', 'locked'));
			await chmod(join(root, 'src', 'locked.guide.json'), 0o000);
			await chmod(join(root, 'src', 'locked'), 0o000);
			try {
				const report = await validate(root);
				expect(report.valid).toBe(false);
				expect(
					report.issues.map((issue) => [issue.code, issue.importPath, issue.message.split(':')[0]])
				).toEqual([
					['GUIDE_UNREADABLE', undefined, './src/locked'],
					['GUIDE_UNREADABLE', './src/locked.guide.json', './src/locked.guide.json'],
				]);
			} finally {
				await chmod(join(root, 'src', 'locked'), 0o755);
				await chmod(join(root, 'src', 'locked.guide.json'), 0o644);
			}
		}
	);

	it('reports a file used as a directory, and still opens', async () => {
		const root = await project();
		await editConfig(root, (config) => {
			config.guides = ['src/shared.guide.json/*.json'];
		});
		expect((await validate(root)).issues.map((issue) => issue.code)).toEqual([
			'GUIDE_UNREADABLE',
			'GUIDE_NO_FILES',
		]);
	});

	it('narrows to a file, and has nothing to say of one story', async () => {
		const root = await project();
		await writeGuide(root, 'x.guide.json', { tag: 'example-nope' });
		const all = await validate(root);
		expect(all.checked).toBe(3);
		expect((await validate(root, { file: 'src/shared.guide.json' })).issues).toEqual([]);
		const one = await validate(root, { file: 'src/x.guide.json' });
		expect(one.checked).toBe(1);
		expect(one.issues.map((issue) => issue.code)).toEqual(['GUIDE_UNKNOWN_TAG']);
		expect(await validate(root, { id: 'example-button' })).toMatchObject({
			valid: true,
			issues: [],
		});
	});
});

describe('guide sources', () => {
	const source = (body: string) => `export default ${body};\n`;
	const rule = (id: string, text: string, appliesTo: unknown) =>
		JSON.stringify({ id, text, appliesTo });
	async function withSource(module: string, edit?: (config: Record<string, unknown>) => void) {
		const root = await project();
		await writeFile(join(root, 'rules.source.mjs'), module);
		await writeFile(join(root, 'data.txt'), 'From a data file.');
		await editConfig(root, (config) => {
			config.guideSources = ['./rules.source.mjs'];
			edit?.(config);
		});
		return root;
	}

	it('adds the rules a source returns to those of the guide files, read through its context', async () => {
		const root = await withSource(
			source(`{
				id: 'data',
				async rules({ read, schemas }) {
					return [
						{ id: 'data.read', text: await read('data.txt'), appliesTo: { attributes: ['disabled'] } },
						{ id: 'data.tags', text: Object.keys(schemas).sort().join(' '), appliesTo: { tags: ['example-link'] } },
					];
				},
			}`)
		);
		const { guides } = await loadConfig({ root });
		expect(guides?.problems).toEqual([]);
		expect(guides?.sources).toEqual(['./rules.source.mjs']);
		expect(guides?.rules.map(({ id, text, file }) => [id, text, file])).toEqual([
			['actions.disabled-state', expect.any(String), './src/shared.guide.json'],
			['actions.one-primary', expect.any(String), './src/shared.guide.json'],
			['data.read', 'From a data file.', './rules.source.mjs'],
			['data.tags', 'example-button example-link', './rules.source.mjs'],
		]);
		expect(await validate(root)).toEqual({ valid: true, scope: 'static', checked: 3, issues: [] });
	});

	it('takes an array of sources, and works with no guides key', async () => {
		const root = await withSource(
			source(`[
				{ id: 'a', rules: () => [${rule('a.one', 'One.', { tags: ['example-button'] })}] },
				{ id: 'b', rules: () => [${rule('b.two', 'Two.', { tags: ['example-link'] })}] },
			]`),
			(config) => {
				delete config.guides;
			}
		);
		const { guides } = await loadConfig({ root });
		expect(guides?.files).toEqual([]);
		expect(guides?.rules.map((item) => item.id)).toEqual(['a.one', 'b.two']);
	});

	it('needs a manifest, and a module inside the root', async () => {
		const root = await withSource(source('[]'), (config) => {
			delete config.manifest;
			delete config.guides;
		});
		await expect(loadConfig({ root })).rejects.toThrow('configuration.guideSources');
		const outside = await project();
		await writeFile(join(outside, 'x.mjs'), source('[]'));
		const escaping = await withSource(source('[]'), (config) => {
			config.guideSources = [join(outside, 'x.mjs')];
		});
		await expect(loadConfig({ root: escaping })).rejects.toThrow('escapes the configured root');
	});

	const failures: [string, string, string, string?][] = [
		['a default export that is not a source', source('{ id: 1 }'), 'GUIDE_SOURCE_FAILED'],
		['a module that does not load', 'export default nope(;', 'GUIDE_SOURCE_FAILED'],
		[
			'a source that throws',
			source(`{ id: 'x', rules() { throw new Error('no taxonomy'); } }`),
			'GUIDE_SOURCE_FAILED',
		],
		[
			'rules that are not an array',
			source(`{ id: 'x', rules: () => ({}) }`),
			'GUIDE_SOURCE_FAILED',
		],
		[
			'a read outside the root',
			source(
				`{ id: 'x', rules: async ({ read }) => [{ id: 'a.b', text: await read('${'../'.repeat(12)}etc/hosts'), appliesTo: { tags: ['example-link'] } }] }`
			),
			'GUIDE_SOURCE_FAILED',
		],
		[
			'a rule over 240 characters',
			source(
				`{ id: 'x', rules: () => [${rule('a.b', 'x'.repeat(241), { tags: ['example-link'] })}] }`
			),
			'GUIDE_TEXT_TOO_LONG',
			'rules[0].text',
		],
		[
			'a rule for a tag the manifest lacks',
			source(`{ id: 'x', rules: () => [${rule('a.b', 'A rule.', { tags: ['example-nope'] })}] }`),
			'GUIDE_UNKNOWN_TAG',
			'rules[0].appliesTo.tags[0]',
		],
		[
			'an id a guide file uses',
			source(
				`{ id: 'x', rules: () => [${rule('button.when', 'A rule.', { tags: ['example-link'] })}] }`
			),
			'GUIDE_DUPLICATE_ID',
			'rules[0].id',
		],
	];
	it.each(failures)('reports %s', async (_name, module, code, field) => {
		const root = await withSource(module);
		const report = await validate(root);
		expect(report.valid).toBe(false);
		const issue = report.issues.find((item) => item.code === code);
		expect(issue, JSON.stringify(report.issues)).toMatchObject({
			severity: 'error',
			importPath: './rules.source.mjs',
			...(field === undefined ? {} : { field }),
		});
		expect(issue?.suggestion).toBeTruthy();
	});
});

describe('guide patterns', () => {
	it.each([
		['*.guide.json', 'a.guide.json', true],
		['*.guide.json', 'x/a.guide.json', false],
		['**/*.guide.json', 'a.guide.json', true],
		['**/*.guide.json', 'x/y/a.guide.json', true],
		['a?.json', 'ab.json', true],
		['a?.json', 'a/.json', false],
		['{a,b}.json', 'b.json', true],
		['{a,b}.json', 'c.json', false],
		['a.json', 'axjson', false],
	])('%s against %s is %s', (pattern, path, matches) => {
		expect(guidePatternRegExp(pattern).test(path)).toBe(matches);
	});
});

describe('guide JSON Schema', () => {
	const schemas = guideJsonSchemas();

	it('is committed as the package exports it', async () => {
		for (const [kind, schema] of Object.entries(schemas))
			expect(
				JSON.parse(await readFile(join(schemaRoot, `${kind}.schema.json`), 'utf8')),
				kind
			).toEqual(schema);
	});

	it('accepts the fixture and refuses a bad shape', async () => {
		const ajv = new Ajv2020({ allErrors: true, strict: false });
		const component = ajv.compile(schemas.component as object);
		const rules = ajv.compile(schemas.rules as object);
		const read = async (name: string) =>
			JSON.parse(await readFile(join(fixture, 'src', name), 'utf8'));
		expect(component(await read('example-button.guide.json')), ajv.errorsText()).toBe(true);
		expect(rules(await read('shared.guide.json')), ajv.errorsText()).toBe(true);
		expect(component({ tag: 'example-button', extra: 1 })).toBe(false);
		expect(component({ tag: 'example-button', replacedBy: 'example-link' })).toBe(false);
		expect(
			component({
				tag: 'example-button',
				implements: ['action-trigger', { library: 'violet', pattern: 'dialog.modal' }],
				contexts: {
					viewport: { minWidth: 320, maxWidth: 1280 },
					themes: ['dark', 'light'],
					reason: 'Tested on standard viewports.',
				},
			}),
			ajv.errorsText()
		).toBe(true);
		expect(
			component({
				tag: 'example-button',
				contexts: { reason: 'Neither viewport nor themes.' },
			})
		).toBe(false);
		expect(
			component({
				tag: 'example-button',
				implements: ['action-trigger', 'action-trigger'],
			})
		).toBe(false);
		expect(rules({ rules: [{ id: 'a.b', text: 'A rule.', appliesTo: {} }] })).toBe(false);
	});
});

describe('guide state declarations', () => {
	const stateFixture = fileURLToPath(new URL('../fixtures/state/', import.meta.url));
	// The guides alone: loading the stories would need the host.
	const guidesOnly = 'specimen.guides.config.json';
	/** The problems a state fixture guide gives after `edit` changes it. */
	async function problemsWith(tag: string, edit: (guide: Record<string, unknown>) => void) {
		const root = await mkdtemp(join(tmpdir(), 'specimen-state-guides-'));
		projects.push(root);
		await cp(stateFixture, root, { recursive: true });
		const path = join(root, 'src', `${tag}.guide.json`);
		const guide = JSON.parse(await readFile(path, 'utf8'));
		edit(guide);
		await writeFile(path, JSON.stringify(guide));
		const { guides } = await loadConfig({ root, configFile: join(root, guidesOnly) });
		return (guides?.problems ?? []).map(({ code, field, message }) => ({ code, field, message }));
	}
	const entry = (guide: Record<string, unknown>) =>
		(guide.state as Record<string, unknown>[])[0] as Record<string, unknown>;

	it('loads the fixture declarations with no problem', async () => {
		const { guides } = await loadConfig({
			root: stateFixture,
			configFile: join(stateFixture, guidesOnly),
		});
		expect(guides?.problems).toEqual([]);
		expect(guides?.components.find((guide) => guide.tag === 's-overlay-good')?.state).toEqual([
			{
				binds: 'view',
				property: 'open',
				event: 'open-change',
				lifecycle: true,
				reasons: ['trigger'],
				personMethods: ['requestClose'],
			},
		]);
	});

	it('refuses state and stateless together', async () => {
		expect(
			await problemsWith('s-good', (guide) => {
				guide.stateless = 'Both.';
			})
		).toEqual([
			{
				code: 'GUIDE_SCHEMA_INVALID',
				field: 'stateless',
				message: './src/s-good.guide.json: Give state or stateless, not both',
			},
		]);
	});

	it.each([
		['property', 'value', 'checkedness', "'s-good' has no public property 'checkedness'"],
		['event', 'change', 'value-change', "'s-good' has no event 'value-change'"],
	])('refuses an unknown %s', async (key, _was, name, message) => {
		expect(
			await problemsWith('s-good', (guide) => {
				entry(guide)[key] = name;
			})
		).toEqual([{ code: 'GUIDE_UNKNOWN_MEMBER', field: `state[0].${key}`, message }]);
	});

	it("refuses a control entry's property names and label property the tag does not have", async () => {
		expect(
			await problemsWith('s-good', (guide) => {
				Object.assign(entry(guide), {
					readOnlyProperty: 'readonly',
					disabledProperty: 'value',
					label: { property: 'caption' },
				});
			})
		).toEqual([
			{
				code: 'GUIDE_UNKNOWN_MEMBER',
				field: 'state[0].readOnlyProperty',
				message: "'s-good' has no public property 'readonly'",
			},
			{
				code: 'GUIDE_UNKNOWN_MEMBER',
				field: 'state[0].label.property',
				message: "'s-good' has no public property 'caption'",
			},
		]);
	});

	it("refuses a choice entry's choices property the tag does not have", async () => {
		expect(
			await problemsWith('s-good', (guide) => {
				Object.assign(entry(guide), { kind: 'choice', choices: { property: 'options' } });
			})
		).toEqual([
			{
				code: 'GUIDE_UNKNOWN_MEMBER',
				field: 'state[0].choices.property',
				message: "'s-good' has no public property 'options'",
			},
		]);
	});

	it('refuses an also event or a person method the tag does not have', async () => {
		expect(
			await problemsWith('s-good', (guide) => {
				entry(guide).also = ['input'];
				entry(guide).personMethods = ['pick'];
			})
		).toEqual([
			{
				code: 'GUIDE_UNKNOWN_MEMBER',
				field: 'state[0].also[0]',
				message: "'s-good' has no event 'input'",
			},
			{
				code: 'GUIDE_UNKNOWN_MEMBER',
				field: 'state[0].personMethods[0]',
				message: "'s-good' has no public method 'pick'",
			},
		]);
	});

	it('refuses an unknown person method even where a plugin could add members, as none adds methods', async () => {
		const root = await mkdtemp(join(tmpdir(), 'specimen-state-guides-'));
		projects.push(root);
		await cp(stateFixture, root, { recursive: true });
		await writeFile(join(root, 'plugin.js'), 'export default {};');
		const configFile = join(root, guidesOnly);
		const config = JSON.parse(await readFile(configFile, 'utf8'));
		await writeFile(configFile, JSON.stringify({ ...config, plugins: ['./plugin.js'] }));
		const path = join(root, 'src', 's-good.guide.json');
		const guide = JSON.parse(await readFile(path, 'utf8'));
		Object.assign(guide.state[0], { property: 'from-plugin', personMethods: ['pick'] });
		await writeFile(path, JSON.stringify(guide));
		const { guides } = await loadConfig({ root, configFile });
		expect(guides?.problems.map(({ severity, field }) => ({ severity, field }))).toEqual([
			{ severity: 'deferred', field: 'state[0].property' },
			{ severity: 'error', field: 'state[0].personMethods[0]' },
		]);
	});

	it('refuses a protected field as a state property', async () => {
		const root = await mkdtemp(join(tmpdir(), 'specimen-state-guides-'));
		projects.push(root);
		await cp(stateFixture, root, { recursive: true });
		const manifestFile = join(root, 'custom-elements.json');
		const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
		const good = manifest.modules
			.flatMap((module: { declarations: { tagName?: string }[] }) => module.declarations)
			.find((declaration: { tagName?: string }) => declaration.tagName === 's-good');
		good.members.push({ kind: 'field', name: 'shown', privacy: 'protected' });
		await writeFile(manifestFile, JSON.stringify(manifest));
		const path = join(root, 'src', 's-good.guide.json');
		const guide = JSON.parse(await readFile(path, 'utf8'));
		guide.state[0].property = 'shown';
		await writeFile(path, JSON.stringify(guide));
		const configFile = join(root, guidesOnly);
		const { guides, schemas } = await loadConfig({ root, configFile });
		expect(guides?.problems.map(({ code, field, message }) => ({ code, field, message }))).toEqual([
			{
				code: 'GUIDE_UNKNOWN_MEMBER',
				field: 'state[0].property',
				message: "'s-good' has no public property 'shown'",
			},
		]);
		// Other channels still read it.
		expect(schemas['s-good']?.properties.map((item) => item.name)).toContain('shown');
		// No plugin can make a protected field public, so it is an error even where one is configured.
		await writeFile(join(root, 'plugin.js'), 'export default {};');
		const config = JSON.parse(await readFile(configFile, 'utf8'));
		await writeFile(configFile, JSON.stringify({ ...config, plugins: ['./plugin.js'] }));
		const withPlugin = await loadConfig({ root, configFile });
		expect(withPlugin.guides?.problems.map(({ severity, field }) => ({ severity, field }))).toEqual(
			[{ severity: 'error', field: 'state[0].property' }]
		);
	});

	it.each([
		[
			'the same property twice',
			(guide: Record<string, unknown>) => {
				guide.state = [entry(guide), { binds: 'view', property: 'value', event: 'change' }];
			},
			'state',
		],
		[
			'two control entries',
			(guide: Record<string, unknown>) => {
				guide.state = [entry(guide), { ...entry(guide), property: 'other' }];
			},
			'state',
		],
		[
			'a choice control with no choices',
			(guide: Record<string, unknown>) => {
				entry(guide).kind = 'choice';
			},
			'state[0].choices',
		],
		[
			'a secret',
			(guide: Record<string, unknown>) => {
				entry(guide).secret = true;
			},
			'state[0]',
		],
		[
			'lifecycle on a control entry',
			(guide: Record<string, unknown>) => {
				Object.assign(entry(guide), { lifecycle: true, reasons: ['trigger'] });
			},
			'state[0]',
		],
		[
			'an also event other than input or change',
			(guide: Record<string, unknown>) => {
				entry(guide).also = ['open-change'];
			},
			'state[0].also[0]',
		],
		[
			'the entry’s own event under also',
			(guide: Record<string, unknown>) => {
				entry(guide).also = ['change'];
			},
			'state[0].also',
		],
	])('refuses %s', async (_name, edit, field) => {
		const problems = await problemsWith('s-good', edit);
		expect(problems.map((problem) => problem.code)).toEqual(['GUIDE_SCHEMA_INVALID']);
		expect(problems[0]?.field).toBe(field);
	});

	it.each([
		[
			'lifecycle without reasons',
			(guide: Record<string, unknown>) => {
				delete entry(guide).reasons;
			},
		],
		[
			'reasons without lifecycle',
			(guide: Record<string, unknown>) => {
				delete entry(guide).lifecycle;
			},
		],
	])('refuses %s', async (_name, edit) => {
		const problems = await problemsWith('s-overlay-good', edit);
		expect(problems).toEqual([
			{
				code: 'GUIDE_SCHEMA_INVALID',
				field: 'state[0].reasons',
				message:
					'./src/s-overlay-good.guide.json: A lifecycle entry lists its reasons, and only a lifecycle entry has them',
			},
		]);
	});

	it('refuses a reason listed twice, as the JSON Schema does', async () => {
		expect(
			await problemsWith('s-overlay-good', (guide) => {
				entry(guide).reasons = ['trigger', 'trigger'];
			})
		).toEqual([
			{
				code: 'GUIDE_SCHEMA_INVALID',
				field: 'state[0].reasons',
				message: './src/s-overlay-good.guide.json: List each reason once',
			},
		]);
	});

	it('is in the committed JSON Schema', async () => {
		const ajv = new Ajv2020({ allErrors: true, strict: false });
		const component = ajv.compile(guideJsonSchemas().component as object);
		const read = async (tag: string) =>
			JSON.parse(await readFile(join(stateFixture, 'src', `${tag}.guide.json`), 'utf8'));
		for (const tag of ['s-good', 's-commit', 's-overlay-good', 's-stateless'])
			expect(component(await read(tag)), `${tag}: ${ajv.errorsText()}`).toBe(true);
		const good = await read('s-good');
		expect(component({ ...good, stateless: 'Both.' })).toBe(false);
		expect(component({ ...good, state: [{ ...good.state[0], kind: 'choice' }] })).toBe(false);
		expect(component({ ...good, state: [{ ...good.state[0], secret: true }] })).toBe(false);
		const overlay = await read('s-overlay-good');
		const { reasons: _reasons, ...noReasons } = overlay.state[0];
		expect(component({ ...overlay, state: [noReasons] })).toBe(false);
	});
});
