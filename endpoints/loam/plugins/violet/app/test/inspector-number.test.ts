/**
 * @fileoverview Changing a number token in the inspector: its element runs in Chromium, against the
 * app's real commands in a test kernel.
 */
import { fileURLToPath } from 'node:url';
import { readAppManifest } from '@lushly-dev/loam-cli';
import { createAppTestKernel } from '@lushly-dev/loam-testing';
import { type Browser, chromium } from 'playwright';
import { build, type Rolldown } from 'vite';
import { afterAll, beforeAll, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let browser: Browser;
let script: string;

beforeAll(async () => {
	const built = (await build({
		root: ROOT,
		configFile: false,
		logLevel: 'silent',
		build: {
			write: false,
			lib: {
				entry: `${ROOT}src/elements/token-tree-inspector.ts`,
				formats: ['iife'],
				name: 'Inspector',
			},
		},
	})) as Rolldown.RolldownOutput[];
	script = built[0]?.output[0].code ?? '';
	browser = await chromium.launch();
}, 60_000);
afterAll(() => browser?.close());

interface Edit {
	type: string;
	from: string | number;
	/** A value a command gives the token before the person edits it. */
	between?: string;
	targets?: Record<string, string | number>;
	/** What the person types in the inspector's value field. */
	typed: string;
}

/** Change a token, by default a font weight of 700 to 600, and return its entry in the exported token file. */
async function weightAfter(
	change: 'command' | 'inspector',
	{ type, from, between, targets, typed }: Edit = { type: 'fontWeight', from: 700, typed: '600' }
): Promise<unknown> {
	const { kernel } = await createAppTestKernel({
		scope: { project: 'atlas' },
		manifest: await readAppManifest(ROOT),
		definition: () => import('../src/native.js'),
	});
	const created = await kernel.call<{ id: string }>('document-create', {
		type: 'violet-tree',
		template: 'example',
		title: 'Tree',
	});
	const id = created.data?.id as string;
	const at = { document: id, node: 'example', token: 'weight.bold' };
	for (const [token, value] of Object.entries(targets ?? {})) {
		const added = await kernel.call('violet-token-add', {
			...at,
			token,
			value,
			metadata: { type },
		});
		expect(added.success, JSON.stringify(added.error)).toBe(true);
	}
	const added = await kernel.call('violet-token-add', {
		...at,
		value: from,
		...(targets ? {} : { metadata: { type } }),
	});
	expect(added.success, JSON.stringify(added.error)).toBe(true);
	if (between) await kernel.call('violet-token-override', { ...at, value: between });

	if (change === 'command') {
		await kernel.call('violet-token-override', { ...at, value: 600 });
	} else {
		const page = await browser.newPage();
		await page.exposeFunction('callApp', (name: string, input: unknown) =>
			kernel.call(name, input as Record<string, unknown>)
		);
		await page.addScriptTag({
			content: `${script}
				Inspector.TokenTreeInspector.define(Inspector.tokenTreeInspectorDefinition);`,
		});
		await page.evaluate(
			async ([document_, text]) => {
				const inspector = Object.assign(document.createElement('token-tree-inspector'), {
					context: { client: { call: Reflect.get(window, 'callApp') } },
					document: { id: document_ },
					selection: 'example#weight.bold',
				}) as unknown as HTMLElement &
					Record<'stageChange' | 'applyPending', () => Promise<void>> & { error: string };
				document.body.append(inspector);
				// What a person does: type in the value field, then press Stage change and Apply.
				const find = () =>
					inspector.shadowRoot?.querySelector('violet-text-field') as HTMLInputElement | null;
				let field = find();
				while (!field?.value && !inspector.error) {
					await new Promise((resolve) => setTimeout(resolve, 20));
					field = find();
				}
				if (!field) throw new Error(inspector.error);
				field.value = text;
				field.dispatchEvent(new Event('input'));
				await inspector.stageChange();
				await inspector.applyPending();
			},
			[id, typed] as const
		);
		await page.close();
	}

	const exported = await kernel.call<{ content: { files: { content: string }[] } }>(
		'violet-tree-export',
		{ document: id }
	);
	await kernel.dispose();
	const files = exported.data?.content.files.map(({ content }) => JSON.parse(content)) ?? [];
	return files.find((file) => file.weight)?.weight.bold.$value;
}

it('keeps a number when a command gives one', async () => {
	expect(await weightAfter('command')).toBe(600);
});

it('keeps a number when the inspector changes it', async () => {
	expect(await weightAfter('inspector'), 'the number becomes text').toBe(600);
});

it.each([
	[
		'an alias to a number',
		{ type: 'number', from: '{weight.base}', targets: { 'weight.base': 8 }, typed: '12' },
		12,
	],
	[
		'two aliases to a number',
		{
			type: 'number',
			from: '{weight.middle}',
			targets: { 'weight.base': 8, 'weight.middle': '{weight.base}' },
			typed: '12',
		},
		12,
	],
	[
		'an alias to digits in text',
		{ type: 'string', from: '{weight.base}', targets: { 'weight.base': '8' }, typed: '12' },
		'12',
	],
	[
		'an unresolved alias unchanged',
		{ type: 'number', from: '{weight.missing}', targets: {}, typed: '12' },
		'{weight.missing}',
	],
	['a decimal opacity', { type: 'number', from: 0.5, typed: '0.75' }, 0.75],
	['zero', { type: 'number', from: 0.5, typed: '0' }, 0],
	['a font weight given by name', { type: 'fontWeight', from: 700, typed: 'bold' }, 'bold'],
	[
		'a number over a name given to a number token',
		{ type: 'fontWeight', from: 700, between: 'bold', typed: '600' },
		600,
	],
	['the old number after a cleared field', { type: 'number', from: 0.5, typed: ' ' }, 0.5],
	['digits in a text token', { type: 'string', from: '700', typed: '600' }, '600'],
])('exports %s after a change in the inspector', async (_case, edit, expected) => {
	expect(await weightAfter('inspector', edit)).toBe(expected);
});
