/**
 * A connected app's document types (D263): a `mounted` manifest names the app's own commands that list, open, make,
 * rename and remove what the app holds in a project, and Loam holds none of its content.
 */

import { describe, expect, it } from 'vitest';
import { readManifest } from './read-manifest.js';

const PICTURE = {
	id: 'pictures',
	title: 'Picture',
	list: { command: 'picture-list', items: 'pictures' },
	create: { command: 'picture-make' },
	rename: { command: 'picture-rename' },
	remove: { command: 'picture-delete' },
};

const pictures = (
	documents: unknown,
	{ version = 5, levels = ['workspace', 'project'], mount = {} as object } = {}
) =>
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
		mount: {
			prefix: 'pictures',
			transport: 'http',
			only: ['picture-list', 'picture-make', 'picture-rename', 'picture-delete'],
			...mount,
		},
		app: { scope_levels: levels },
		ui: { documents },
	});

const codes = (read: ReturnType<typeof readManifest>) =>
	read.ok ? [] : read.refusals.map((refusal) => [refusal.code, refusal.key]);

describe("D263: a connected app's document types", () => {
	it('admits the list command alone, and every command with its own field names', () => {
		const { id, title, list } = PICTURE;
		expect(codes(pictures([{ id, title, list }]))).toEqual([]);
		const full = {
			id: 'pictures-album',
			title: 'Album',
			icon: 'system/folder',
			list: {
				command: 'picture-list',
				items: 'albums',
				id: 'album_id',
				title: 'name',
				updated: 'changed',
			},
			create: { command: 'picture-make', title: 'name', id: 'album_id' },
			rename: { command: 'picture-rename', id: 'album', title: 'name' },
			remove: { command: 'picture-delete', id: 'album' },
		};
		const read = pictures([PICTURE, full]);
		expect(codes(read)).toEqual([]);
		expect(read.ok && read.manifest.ui?.documents?.[1]).toEqual(full);
	});

	it('refuses a list command that the manifest says does more than read', () => {
		const { id, title, list } = PICTURE;
		const said = (tool: object) => {
			const mount = { tools: [{ tool: 'picture-list', ...tool }], only: undefined };
			const read = pictures([{ id, title, list }], { mount });
			return read.ok ? [] : read.refusals;
		};
		expect(said({ effects: ['inspect'] })).toEqual([]);
		expect(said({ sends: false })).toEqual([]);
		for (const [tool, why] of [
			[{ effects: ['workspace-write'] }, 'changes something'],
			[{ effects: ['external'] }, 'changes something'],
			[{ sends: true }, 'sends something out'],
			[{ people_only: true }, 'is for a person to run themselves'],
		] as const)
			expect(said(tool)).toMatchObject([
				{
					code: 'DOCUMENT_COMMAND_INVALID',
					key: 'ui.documents[0].list.command',
					message: expect.stringContaining(why),
					suggestion: expect.stringContaining('only reads'),
				},
			]);
	});

	it('refuses a command by the name that an entry for people only gives (#6402)', () => {
		const { id, title } = PICTURE;
		const said = (entry: object) => {
			const mount = {
				only: ['sign-off'],
				tools: [{ tool: 'picture-approve', name: 'sign-off', ...entry }],
			};
			const list = { ...PICTURE.list, command: 'sign-off' };
			return codes(pictures([{ id, title, list }], { mount }));
		};
		expect(said({ people_only: true })).toEqual([
			['DOCUMENT_COMMAND_INVALID', 'ui.documents[0].list.command'],
		]);
		// What another entry says of its own tool is not said of this one.
		expect(said({ sends: true })).toEqual([]);
	});

	describe('D270: the command that opens one', () => {
		const { id, title, list } = PICTURE;
		const opens = (open: unknown, tool: object = {}) => {
			const read = pictures([{ id, title, list, open }], {
				mount: {
					only: undefined,
					tools: [{ tool: 'picture-list' }, { tool: 'picture-get', ...tool }],
				},
			});
			return read.ok ? [] : read.refusals;
		};

		it('is admitted with its command alone, and with its own field names', () => {
			expect(opens({ command: 'picture-get' })).toEqual([]);
			const open = { command: 'picture-get', id: 'picture', summary: 'about' };
			expect(opens(open, { effects: ['inspect'], sends: false })).toEqual([]);
			const read = pictures([{ id, title, list, open }], { mount: { tools: [], only: undefined } });
			expect(read.ok && read.manifest.ui?.documents?.[0]?.open).toEqual(open);
		});

		it('is refused where the manifest says it does more than read, as Loam runs it by itself', () => {
			for (const [tool, why] of [
				[{ effects: ['workspace-write'] }, 'changes something'],
				[{ sends: true }, 'sends something out'],
				[{ people_only: true }, 'is for a person to run themselves'],
			] as const)
				expect(opens({ command: 'picture-get' }, tool)).toMatchObject([
					{
						code: 'DOCUMENT_COMMAND_INVALID',
						key: 'ui.documents[0].open.command',
						message: expect.stringMatching(
							new RegExp(`${why}, and Loam shows a document by itself`)
						),
						suggestion: expect.stringContaining('only reads'),
					},
				]);
		});

		it('is refused by what an entry says of it, however the entry spells the tool (#6172)', () => {
			const mount = {
				only: undefined,
				tools: [
					{ tool: 'picture-list' },
					{ tool: 'picture-get', effects: ['inspect'] },
					{ tool: 'Picture_Get', sends: true, name: 'send-one' },
				],
			};
			const read = pictures([{ id, title, list, open: { command: 'picture-get' } }], { mount });
			expect(codes(read)).toEqual([['DOCUMENT_COMMAND_INVALID', 'ui.documents[0].open.command']]);
		});

		it('is one the manifest lists, whose fields are keys', () => {
			expect(opens({ command: 'picture-show' })).toMatchObject([
				{ code: 'DOCUMENT_COMMAND_INVALID', key: 'ui.documents[0].open.command' },
			]);
			for (const field of ['id', 'summary'])
				for (const name of ['', 'a.b', '__proto__', 'x'.repeat(65)])
					expect(opens({ command: 'picture-get', [field]: name }), `${field} ${name}`).not.toEqual(
						[]
					);
			expect(opens({})).not.toEqual([]);
			expect(opens({ command: 'picture-get', page: 'ui://pictures/one' })).not.toEqual([]);
		});
	});

	describe('D271: the commands that change one, and the kinds a type makes', () => {
		const { id, title, list } = PICTURE;
		const kinds = [
			{ id: 'poster', title: 'Poster', icon: 'system/document' },
			{ id: 'postcard', title: 'Postcard' },
		];
		const full = {
			id,
			title,
			kinds,
			list: { ...list, kind: 'shape' },
			create: { command: 'picture-make', title: 'name', kind: 'shape', request: 'key' },
			rename: { command: 'picture-rename' },
			remove: { command: 'picture-delete' },
			restore: { command: 'picture-restore' },
		};
		const TOOLS = ['list', 'make', 'rename', 'delete', 'restore'].map((name) => ({
			tool: `picture-${name}`,
		}));
		const read = (change: object, tools: object = {}, more: object[] = []) => {
			const found = pictures([{ ...full, ...change }], {
				mount: {
					only: undefined,
					tools: [
						...TOOLS.map((each) => ({
							...each,
							...(tools as Record<string, object>)[each.tool],
						})),
						...more,
					],
				},
			});
			return found.ok ? [] : found.refusals.map(({ code, key }) => [code, key]);
		};

		it('admits every one of them, and keeps the kinds in order', () => {
			expect(read({})).toEqual([]);
			expect(
				read(
					{},
					{ 'picture-delete': { effects: ['store-write'] }, 'picture-make': { sends: false } }
				)
			).toEqual([]);
			// Its own work at an outside service, which may cost money, and nothing sent.
			expect(read({}, { 'picture-make': { effects: ['external'], sends: false } })).toEqual([]);
			const found = pictures([full], { mount: { tools: [], only: undefined } });
			expect(found.ok && found.manifest.ui?.documents?.[0]?.kinds).toEqual(kinds);
		});

		it.each([
			['create', 'picture-make'],
			['rename', 'picture-rename'],
			['remove', 'picture-delete'],
			['restore', 'picture-restore'],
		])(
			'refuses a `%s` that only reads, that sends something out, or that is for people only',
			(part, tool) => {
				const refused = [['DOCUMENT_COMMAND_INVALID', `ui.documents[0].${part}.command`]];
				for (const says of [
					{ effects: ['inspect'] },
					{ sends: true },
					{ effects: ['external'] },
					{ people_only: true },
				])
					expect(read({}, { [tool]: says }), JSON.stringify(says)).toEqual(refused);
				// What an entry by another spelling says against it counts too, and what it says for it does not (#6172).
				const like = tool.replace('-', '_');
				for (const says of [
					{ effects: ['inspect'] },
					{ sends: true },
					{ effects: ['external'], sends: false },
					{ people_only: true },
				])
					expect(read({}, {}, [{ tool: like, ...says }]), JSON.stringify(says)).toEqual(refused);
				expect(read({}, {}, [{ tool: like, effects: ['store-write'] }])).toEqual([]);
				expect(read({}, { [tool]: { sends: true } }, [{ tool: like, sends: false }])).toEqual(
					refused
				);
				const other = { ...full[part as 'create'], command: 'picture-other' };
				expect(read({ [part]: other })).toEqual(refused);
			}
		);

		it('refuses a `restore` of what nothing removes', () => {
			expect(read({ remove: undefined })).toEqual([
				['MANIFEST_SURFACE_KIND', 'ui.documents[0].restore'],
			]);
		});

		it('refuses a kind twice, and kinds that a command says nothing of', () => {
			expect(read({ kinds: [...kinds, kinds[0]] })).toEqual([
				['MANIFEST_DUPLICATE', 'ui.documents[0].kinds[2].id'],
			]);
			expect(read({ list })).toEqual([['MANIFEST_SURFACE_KIND', 'ui.documents[0].list']]);
			expect(read({ create: { command: 'picture-make' } })).toEqual([
				['MANIFEST_SURFACE_KIND', 'ui.documents[0].create'],
			]);
			expect(read({ kinds: undefined })).toEqual([
				['MANIFEST_SURFACE_KIND', 'ui.documents[0].create.kind'],
				['MANIFEST_SURFACE_KIND', 'ui.documents[0].list.kind'],
			]);
		});

		it('refuses a kind that is no plain id or has no title, and too many or none', () => {
			for (const wrong of [
				[],
				Array.from({ length: 21 }, (_, at) => ({ id: `k${at}`, title: 'K' })),
				[{ id: 'a b', title: 'A' }],
				[{ id: '', title: 'A' }],
				[{ id: 'a' }],
				[{ id: 'a', title: '' }],
				[{ id: 'a', title: 'A', size: 'large' }],
			])
				expect(read({ kinds: wrong }), JSON.stringify(wrong)).not.toEqual([]);
		});

		it('refuses one input for two things', () => {
			expect(read({ create: { command: 'picture-make', kind: 'title' } })).toEqual([
				['DOCUMENT_COMMAND_INVALID', 'ui.documents[0].create'],
			]);
			expect(read({ rename: { command: 'picture-rename', id: 'x', title: 'x' } })).toEqual([
				['DOCUMENT_COMMAND_INVALID', 'ui.documents[0].rename'],
			]);
		});

		it('refuses a title that hides what it says', () => {
			expect(read({ kinds: [{ id: 'a', title: 'Post\u202ecard' }] })).toEqual([
				[expect.any(String), 'ui.documents[0].kinds[0].title'],
			]);
		});
	});

	it('reads the tools it may name from `[[mount.tools]]` where there is no `only`', () => {
		const { id, title, list } = PICTURE;
		const mount = { tools: [{ tool: 'picture-list' }], only: undefined };
		expect(codes(pictures([{ id, title, list }], { mount }))).toEqual([]);
		const other = { tools: [{ tool: 'picture-find' }], only: undefined };
		expect(codes(pictures([{ id, title, list }], { mount: other }))).toEqual([
			['DOCUMENT_COMMAND_INVALID', 'ui.documents[0].list.command'],
		]);
	});

	it('holds a list command to what the manifest says of its tool, however an entry spells it', () => {
		const { id, title, list } = PICTURE;
		const said = (mount: object, documents: unknown[] = [{ id, title, list }]) => {
			const read = pictures(documents, { mount });
			return read.ok ? [] : read.refusals.map(({ code, key }) => [code, key]);
		};
		const reads = { tool: 'picture-list', effects: ['inspect'] };
		const refused = [['DOCUMENT_COMMAND_INVALID', 'ui.documents[0].list.command']];
		for (const tool of ['picture_list', 'Picture-List', 'pictures-picture-list']) {
			expect(said({ tools: [reads, { tool, sends: true }], only: undefined })).toEqual(refused);
			expect(said({ tools: [{ tool, effects: ['store-write'] }, reads], only: undefined })).toEqual(
				refused
			);
			// Nothing said against it: one more spelling is no fault.
			expect(said({ tools: [reads, { tool }], only: undefined })).toEqual([]);
		}
		expect(
			said({ tools: [{ tool: 'picture_list', sends: true }], only: ['picture-list'] })
		).toEqual(refused);
		// Two names that come to two commands are two tools.
		expect(said({ tools: [reads, { tool: 'picturelist', sends: true }], only: undefined })).toEqual(
			[]
		);
	});

	it('takes any command where the manifest names no tool, which connecting finds out', () => {
		for (const tools of [undefined, []])
			expect(codes(pictures([PICTURE], { mount: { tools, only: undefined } }))).toEqual([]);
		// One that names an empty list serves none.
		expect(pictures([PICTURE], { mount: { tools: undefined, only: [] } }).ok).toBe(false);
	});

	it.each([
		[
			'a tool the manifest does not list',
			{ list: { command: 'picture-find', items: 'pictures' } },
			'list.command',
		],
		[
			'the name Loam gives the tool',
			{ create: { command: 'pictures-picture-make' } },
			'create.command',
		],
	])('refuses %s', (_name, change, key) => {
		expect(codes(pictures([{ ...PICTURE, ...change }]))).toEqual([
			['DOCUMENT_COMMAND_INVALID', `ui.documents[0].${key}`],
		]);
	});

	it('refuses a type with no list command, and says what to add', () => {
		const { list: _list, ...without } = PICTURE;
		const read = pictures([without]);
		expect(codes(read)).toEqual([['MANIFEST_SURFACE_KIND', 'ui.documents[0].editor']]);
		expect(read.ok ? '' : read.refusals[0]?.suggestion).toContain('[ui.documents.list]');
		expect(codes(pictures([{ ...without, editor: { kit: 'text' } }]))).toEqual([
			['MANIFEST_SURFACE_KIND', 'ui.documents[0].editor'],
			['MANIFEST_SURFACE_KIND', 'ui.documents[0].list'],
		]);
	});

	it('refuses the keys of a type whose content Loam holds', () => {
		expect(
			codes(
				pictures([{ ...PICTURE, scope_levels: ['project'], content_version: 1, autosave_ms: 500 }])
			)
		).toEqual([
			['MANIFEST_SURFACE_KIND', 'ui.documents[0].scope_levels'],
			['MANIFEST_SURFACE_KIND', 'ui.documents[0].content_version'],
			['MANIFEST_SURFACE_KIND', 'ui.documents[0].autosave_ms'],
		]);
	});

	it("refuses an app that takes no project, another app's type id, and a field that is no key", () => {
		expect(codes(pictures([PICTURE], { levels: ['workspace'] }))).toEqual([
			['DOCUMENT_SCOPE_INVALID', 'app.scope_levels'],
		]);
		expect(codes(pictures([{ ...PICTURE, id: 'clips' }]))).toEqual([
			['DOCUMENT_TYPE_ID_INVALID', 'ui.documents[0].id'],
		]);
		for (const items of ['', 'a.b', 'a b', '__proto__', 'x'.repeat(65)])
			expect(pictures([{ ...PICTURE, list: { command: 'picture-list', items } }]).ok, items).toBe(
				false
			);
		expect(pictures([{ ...PICTURE, list: { command: 'picture-list' } }]).ok).toBe(false);
	});

	it('tells versions 1 to 4 to use version 5', () => {
		for (const version of [1, 2, 3, 4])
			expect(codes(pictures([PICTURE], { version })), `${version}`).toContainEqual([
				'MANIFEST_SURFACE_UNAVAILABLE',
				'ui.documents[0].list',
			]);
	});

	it.each([
		['native', { native: { entry: 'dist/native.js' } }],
		['view', { view: { runtime: 'worker', handlers: 'dist/handlers.js' } }],
	])(
		"refuses a connected app's commands on a %s app's type, whatever else it has",
		(kind, entry) => {
			const read = (editor: object, part: 'list' | 'open' = 'list') =>
				readManifest({
					manifest_version: 5,
					protocol: 1,
					afd_contract: '1.0',
					plugin: {
						id: 'lists',
						title: 'Lists',
						version: '0.1.0',
						description: 'Keeps lists.',
						kind,
						domains: ['lists'],
					},
					...entry,
					grants: [{ name: 'store', reason: 'Keep the lists' }],
					ui: {
						documents: [
							{
								id: 'lists',
								title: 'List',
								...editor,
								[part]: { command: 'lists-list', ...(part === 'list' ? { items: 'lists' } : {}) },
							},
						],
					},
				});
			for (const editor of [
				{},
				{ editor: { kit: 'text' } },
				{ editor: { element: 'lists-editor' } },
			])
				expect(codes(read(editor)), JSON.stringify(editor)).toEqual([
					['MANIFEST_SURFACE_KIND', 'ui.documents[0].list'],
				]);
			expect(codes(read({ editor: { kit: 'text' } }, 'open'))).toEqual([
				['MANIFEST_SURFACE_KIND', 'ui.documents[0].open'],
			]);
		}
	);
});
