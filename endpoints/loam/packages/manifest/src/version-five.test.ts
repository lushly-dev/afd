/**
 * Manifest profile version 5 (phase 7 specification, 5.3, D194; P7-A8): `app-manifest.v5.json` extends v4 on core v2
 * with `[view] runtime`. With `runtime = "worker"` the view's handlers and resources name built `.js` bundles; with
 * `frame`, or no runtime, `.html` pages as before. `manifest-version-keys` refuses `view.runtime` under versions 1 to 4.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readSchema } from '../scripts/compile.mjs';
import { VERSION_FIVE_KEYS } from './loam-rules.js';
import { readManifest } from './read-manifest.js';

const PEOPLE_ONLY = JSON.parse(
	readFileSync(new URL('../test/fixtures/people-only-cases.json', import.meta.url), 'utf8')
) as {
	cases: Array<{
		name: string;
		version: number;
		tools: object[];
		only?: string[];
		specialist: string | null;
		admitted: boolean;
	}>;
};

const MODEL_KEYS = JSON.parse(
	readFileSync(new URL('../test/fixtures/model-key-cases.json', import.meta.url), 'utf8')
) as { cases: Array<{ name: string; version: number; keys: unknown; admitted: boolean }> };

/** Groceries' version 5 manifest (`kernel/scenarios/p7-drafts.ts`, D212), with a view when `view` is set. */
const groceries = (
	view: Record<string, unknown> = { runtime: 'worker', handlers: 'dist/handlers.js' },
	extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
	manifest_version: 5,
	protocol: 1,
	afd_contract: '1.0',
	plugin: {
		id: 'groceries',
		title: 'Groceries',
		version: '0.1.0',
		description: 'A shopping list: add an item, and read the list back.',
		kind: 'view',
		domains: ['groceries'],
	},
	view,
	grants: [{ name: 'store', reason: 'Keeps the list.' }],
	commands: [
		{
			name: 'groceries-item-add',
			title: 'Add an item',
			description: 'Add an item to the shopping list by name.',
			effects: ['store-write'],
			input_schema: {
				type: 'object',
				properties: { name: { type: 'string', minLength: 1, maxLength: 200 } },
				required: ['name'],
				additionalProperties: false,
			},
		},
	],
	...extra,
});

it('keeps workspace-write out of native and view commands', () => {
	for (const kind of ['native', 'view']) {
		const manifest = groceries();
		Object.assign(manifest.plugin as object, { kind });
		Object.assign((manifest.commands as object[])[0] as object, { effects: ['workspace-write'] });
		expect(codes(readManifest(manifest))).toContainEqual([
			'MANIFEST_EFFECT_REFUSED',
			'commands[0].effects[0]',
		]);
	}
});

/** An app connected to Pictures' server, with a specialist where one is named. */
const approves = (
	manifest_version: number,
	tools: object[],
	specialist: string | null = null,
	only?: string[]
) => ({
	manifest_version,
	protocol: 1,
	afd_contract: '1.0',
	plugin: {
		id: 'pictures',
		title: 'Pictures',
		version: '0.1.0',
		description: 'Makes and edits pictures.',
		kind: 'mounted',
		domains: ['pictures'],
	},
	mount: { prefix: 'pictures', transport: 'http', tools, ...(only ? { only } : {}) },
	...(specialist === null
		? {}
		: {
				agents: [
					{
						id: 'retoucher',
						title: 'Retoucher',
						description: 'Finishes a picture',
						instructions: 'Read the picture, then change it.',
						tools: [specialist],
					},
				],
			}),
});

const withView = (path: string, view: Record<string, unknown>) =>
	groceries(view, {
		ui: {
			resources: [{ uri: 'ui://groceries/main', path, title: 'Groceries' }],
			surfaces: { main: { resource: 'ui://groceries/main' } },
		},
	});

const codes = (read: ReturnType<typeof readManifest>) =>
	read.ok ? [] : read.refusals.map((refusal) => [refusal.code, refusal.key]);

describe('P7-A8: manifest profile version 5 (view.runtime)', () => {
	it('P7-A8: extends app-manifest.v4 on core v2, with view.runtime frame or worker', () => {
		const five = readSchema('app-manifest', 5) as unknown as {
			$ref: string;
			properties: { manifest_version: { enum: number[] } };
			$defs: { view: { properties: { runtime: { enum: string[] } } } };
		};
		expect(five.$ref).toBe('https://afd.dev/spec/plugin-manifest.core.v2.json#/$defs/manifest');
		expect(five.properties.manifest_version.enum).toEqual([1, 2, 3, 4, 5]);
		expect(five.$defs.view.properties.runtime.enum).toEqual(['frame', 'worker']);
		expect(VERSION_FIVE_KEYS).toEqual([
			{ pointer: '/view/runtime' },
			{ pointer: '/ui/automations' },
			{ pointer: '/ui/documents/*/editor/kit' },
			{ pointer: '/ui/documents/*/row_schema' },
			{ pointer: '/mount/tools/*/sends' },
			{ pointer: '/mount/tools/*/acts_on' },
			{ pointer: '/mount/tools/*/people_only' },
			{ pointer: '/mount/keys' },
			{ pointer: '/ui/documents/*/list' },
			{ pointer: '/ui/documents/*/open' },
			{ pointer: '/ui/documents/*/create' },
			{ pointer: '/ui/documents/*/rename' },
			{ pointer: '/ui/documents/*/remove' },
			{ pointer: '/ui/documents/*/restore' },
			{ pointer: '/ui/documents/*/kinds' },
		]);
	});

	it('#5634: versions 4 and 5 hold a specialist to the same limits', () => {
		const [four, five] = ([4, 5] as const).map(
			(version) =>
				(readSchema('app-manifest', version) as unknown as { $defs: Record<string, unknown> }).$defs
		);
		expect(four?.specialist).toEqual(five?.specialist);
		expect(four?.specialistBudget).toEqual(five?.specialistBudget);
	});

	it('#5634: a mounted app declares specialists from version 5, with the tools its manifest lists', () => {
		const pictures = (version: number, mount: object, tools: string[], budget?: object) =>
			readManifest({
				manifest_version: version,
				protocol: 1,
				afd_contract: '1.0',
				plugin: {
					id: 'pictures',
					title: 'Pictures',
					version: '0.1.0',
					description: 'Makes and edits pictures.',
					kind: 'mounted',
					domains: ['pictures'],
				},
				mount: { prefix: 'pictures', transport: 'http', ...mount },
				agents: [
					{
						id: 'retoucher',
						title: 'Retoucher',
						description: 'Finishes a picture',
						instructions: 'Read the picture, then change it.',
						tools,
						...(budget ? { budget } : {}),
					},
				],
			});
		const listed = { tools: [{ tool: 'picture-crop' }, { tool: 'picture-list' }] };
		expect(codes(pictures(5, listed, ['picture-list', 'picture-crop']))).toEqual([]);
		const narrowed = { ...listed, only: ['picture-list'] };
		expect(codes(pictures(5, narrowed, ['picture-list']))).toEqual([]);
		// One the manifest does not list, one `only` leaves out, and a command's name in place of its tool's.
		for (const [mount, tool] of [
			[listed, 'picture-delete'],
			[narrowed, 'picture-crop'],
			[listed, 'pictures-picture-list'],
			[{}, 'picture-list'],
		] as const)
			expect(codes(pictures(5, mount, [tool])), tool).toEqual([
				['MANIFEST_SPECIALIST_TOOL_INVALID', 'agents[0].tools[0]'],
			]);
		expect(codes(pictures(4, listed, ['picture-list']))).toEqual([
			['MANIFEST_AGENTS_MOUNTED_FORBIDDEN', 'agents'],
		]);
		// A name as long as one may be, and one character longer, which the desktop's reader refuses too.
		const named = (length: number) => {
			const only = ['p'.repeat(length)];
			return codes(pictures(5, { only }, only));
		};
		expect(named(128)).toEqual([]);
		expect(named(129)).not.toEqual([]);
		// What one task may use, at its most and one past it.
		const most = {
			calls: 200,
			rounds: 50,
			inputTokens: 4_000_000,
			outputTokens: 131_072,
			seconds: 1_800,
		};
		expect(codes(pictures(5, listed, ['picture-list'], most))).toEqual([]);
		for (const [key, value] of Object.entries(most))
			expect(pictures(5, listed, ['picture-list'], { ...most, [key]: value + 1 }).ok, key).toBe(
				false
			);
		const many = Array.from({ length: 125 }, (_, index) => `picture-${index}`);
		const all = { tools: many.map((tool) => ({ tool })) };
		expect(codes(pictures(5, all, many.slice(0, 124)))).toEqual([]);
		expect(pictures(5, all, many).ok).toBe(false);
	});

	it('#5633: a mounted tool says whether it sends anything out, from version 5', () => {
		const mounted = (manifest_version: number, sends: unknown) => ({
			manifest_version,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'pictures',
				title: 'Pictures',
				version: '0.1.0',
				description: 'Makes and edits pictures.',
				kind: 'mounted',
				domains: ['pictures'],
			},
			mount: {
				prefix: 'pictures',
				transport: 'http',
				tools: [{ tool: 'picture-make', effects: ['external'], sends }],
			},
		});
		for (const sends of [true, false]) {
			const read = readManifest(mounted(5, sends));
			expect(codes(read)).toEqual([]);
			expect(read.ok && read.manifest.mount?.tools?.[0]).toMatchObject({ sends });
		}
		expect(readManifest(mounted(5, 'no')).ok).toBe(false);
		for (const version of [1, 2, 3, 4])
			expect(codes(readManifest(mounted(version, false))), `${version}`).toContainEqual([
				'MANIFEST_SURFACE_UNAVAILABLE',
				'mount.tools[0].sends',
			]);
	});

	it('#5635: a mounted tool names the input that says what it acts on, from version 5', () => {
		const mounted = (manifest_version: number, acts_on: unknown) => ({
			manifest_version,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'pictures',
				title: 'Pictures',
				version: '0.1.0',
				description: 'Makes and edits pictures.',
				kind: 'mounted',
				domains: ['pictures'],
			},
			mount: {
				prefix: 'pictures',
				transport: 'http',
				tools: [{ tool: 'picture-crop', acts_on }],
			},
		});
		const read = readManifest(mounted(5, 'picture'));
		expect(codes(read)).toEqual([]);
		expect(read.ok && read.manifest.mount?.tools?.[0]).toMatchObject({ acts_on: 'picture' });
		for (const wrong of ['', 'x'.repeat(129), ['picture'], true])
			expect(readManifest(mounted(5, wrong)).ok, String(wrong)).toBe(false);
		for (const version of [1, 2, 3, 4])
			expect(codes(readManifest(mounted(version, 'picture'))), `${version}`).toContainEqual([
				'MANIFEST_SURFACE_UNAVAILABLE',
				'mount.tools[0].acts_on',
			]);
	});

	it('#6402: a mounted tool says that only a person may run it, from version 5', () => {
		for (const people_only of [true, false]) {
			const read = readManifest(approves(5, [{ tool: 'picture-approve', people_only }]));
			expect(codes(read)).toEqual([]);
			expect(read.ok && read.manifest.mount?.tools?.[0]).toMatchObject({ people_only });
		}
		for (const wrong of ['yes', 1, null])
			expect(readManifest(approves(5, [{ tool: 'picture-approve', people_only: wrong }])).ok).toBe(
				false
			);
		for (const version of [1, 2, 3, 4])
			expect(
				codes(
					readManifest(approves(version, [{ tool: 'picture-approve', people_only: true }], null))
				),
				`${version}`
			).toContainEqual(['MANIFEST_SURFACE_UNAVAILABLE', 'mount.tools[0].people_only']);
	});

	it('#6402: a specialist that names a tool for people only is refused, with what to change', () => {
		const read = readManifest(
			approves(5, [{ tool: 'picture-approve', people_only: true }], 'picture-approve')
		);
		expect(read.ok ? [] : read.refusals).toMatchObject([
			{
				code: 'MANIFEST_SPECIALIST_TOOL_INVALID',
				key: 'agents[0].tools[0]',
				message: expect.stringContaining('which only a person may run (`people_only = true`)'),
				suggestion: expect.stringContaining("Remove it from the specialist's `tools`"),
			},
		]);
	});

	// The desktop's reader answers the same cases in `plugin_validate_tests.rs`.
	it.each(PEOPLE_ONLY.cases)('#6402: people_only, shared with the desktop: $name', (each) => {
		expect(readManifest(approves(each.version, each.tools, each.specialist, each.only)).ok).toBe(
			each.admitted
		);
	});

	const asks = (version: number, keys: unknown) => {
		const { agents: _none, ...app } = approves(version, [{ tool: 'picture-crop' }], null) as {
			agents?: unknown;
			mount: object;
		};
		return readManifest({ ...app, mount: { ...app.mount, keys } });
	};

	it.each(MODEL_KEYS.cases)('#6509: mount.keys, shared with the desktop: $name', (each) => {
		const read = asks(each.version, each.keys);
		expect(read.ok).toBe(each.admitted);
		if (!read.ok) {
			expect(read.refusals.map(({ key }) => key)).toEqual([expect.stringMatching(/^mount\.keys/)]);
		}
	});

	it('#6509: an unknown service is refused with the names of those there are', () => {
		const read = asks(5, { services: ['example'], use: 'make pictures' });
		expect(read.ok === false && read.refusals).toMatchObject([
			{ code: 'MANIFEST_INVALID', key: 'mount.keys.services[0]' },
		]);
		const said = JSON.stringify(read.ok === false && read.refusals);
		for (const service of ['anthropic', 'openai', 'gemini']) expect(said).toContain(service);
	});

	it('P7-A8: a headless worker app, Groceries, reads with its .js handlers', () => {
		const read = readManifest(groceries());
		expect(codes(read)).toEqual([]);
		expect(read.ok && read.manifest.view).toEqual({
			runtime: 'worker',
			handlers: 'dist/handlers.js',
		});
	});

	it('P7-A8: a worker app with a view names a .js resource; a frame app keeps .html', () => {
		expect(
			codes(
				readManifest(withView('dist/view.js', { runtime: 'worker', handlers: 'dist/handlers.js' }))
			)
		).toEqual([]);
		expect(
			codes(readManifest(withView('dist/view.html', { handlers: 'dist/handlers.html' })))
		).toEqual([]);
		expect(
			codes(
				readManifest(
					withView('dist/view.html', { runtime: 'frame', handlers: 'dist/handlers.html' })
				)
			)
		).toEqual([]);
	});

	it('P7-A8: a worker app naming an .html entry, or a frame app naming a .js one, is refused', () => {
		for (const manifest of [
			groceries({ runtime: 'worker', handlers: 'dist/handlers.html' }),
			groceries({ runtime: 'frame', handlers: 'dist/handlers.js' }),
			groceries({ handlers: 'dist/handlers.js' }),
			withView('dist/view.html', { runtime: 'worker', handlers: 'dist/handlers.js' }),
			withView('dist/view.js', { runtime: 'frame', handlers: 'dist/handlers.html' }),
		]) {
			const read = readManifest(manifest);
			expect(read.ok, JSON.stringify(manifest.view)).toBe(false);
		}
	});

	it('P7-A8: an unknown runtime is refused, and so is runtime on an app that is not a view', () => {
		expect(readManifest(groceries({ runtime: 'iframe', handlers: 'dist/handlers.js' })).ok).toBe(
			false
		);
		const native = groceries(
			{ runtime: 'worker', handlers: 'dist/handlers.js' },
			{ native: { entry: 'dist/native.js' } }
		);
		(native.plugin as Record<string, unknown>).kind = 'native';
		expect(readManifest(native).ok).toBe(false);
	});

	it('P7-A8: view.runtime under manifest_version 1 to 4 is told the version', () => {
		for (const version of [2, 3, 4]) {
			const read = readManifest({ ...groceries(), manifest_version: version });
			expect(read.ok).toBe(false);
			expect(read.ok ? [] : read.refusals).toEqual([
				expect.objectContaining({
					code: 'MANIFEST_SURFACE_UNAVAILABLE',
					key: 'view.runtime',
					message: `\`view.runtime\` is a key of version 5, and this manifest says \`manifest_version = ${version}\`.`,
					suggestion: 'Set manifest_version = 5.',
				}),
			]);
		}
	});

	it('P7-A8: view.runtime under manifest_version 1, whose refusal path is its own, is told the version', () => {
		const one = {
			manifest_version: 1,
			protocol: 1,
			plugin: {
				id: 'groceries',
				title: 'Groceries',
				version: '0.1.0',
				description: 'A shopping list: add an item.',
				kind: 'view',
				domains: ['groceries'],
			},
		};
		for (const view of [
			{ runtime: 'frame', handlers: 'dist/handlers.html' },
			{ runtime: 'worker', handlers: 'dist/handlers.js' },
		]) {
			const read = readManifest({ ...one, view });
			expect(read.ok ? [] : read.refusals).toEqual([
				{
					code: 'MANIFEST_SURFACE_UNAVAILABLE',
					key: 'view.runtime',
					message:
						'`view.runtime` is a key of version 5, and this manifest says `manifest_version = 1`.',
					suggestion: 'Set manifest_version = 5.',
				},
			]);
		}
	});

	it('P7-A8: manifest_version 7 is unsupported, and the suggestion names versions 1 to 6', () => {
		const read = readManifest({ ...groceries(), manifest_version: 7 });
		expect(read.ok ? [] : read.refusals).toContainEqual(
			expect.objectContaining({
				code: 'MANIFEST_VERSION_UNSUPPORTED',
				suggestion: 'This shell reads `manifest_version` 1 to 6.',
			})
		);
	});
});
