// @vitest-environment happy-dom
/** @fileoverview What New is called, and in what order, wherever it is offered (documents specification, 7; D264). */

import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { describe, expect, it } from 'vitest';
import { readNew } from './new-menu.js';

const type = (id: string, title: string, instance: string, templates: string[], more = {}) => ({
	id,
	title,
	icon: `icon/${id}`,
	instance,
	scopeLevels: ['workspace', 'project'],
	templates: templates.map((name) => ({ id: name.toLowerCase(), title: `${name} words` })),
	...more,
});

/** What New offers with `types`, a creator `Zine` and one `apple`, in a project unless `project` is empty. */
async function offer(types: Array<ReturnType<typeof type>>, project = 'one') {
	const items = [
		// As `new-list` has them: what was made last first, then by the rail's order.
		...types
			.filter(({ scopeLevels }) => project || scopeLevels.includes('workspace'))
			.flatMap(({ id, icon, templates }) =>
				[...templates].reverse().map((template) => ({
					kind: 'document',
					type: id,
					template: template.id,
					title: template.title,
					icon,
					recent: true,
				}))
			),
		{ kind: 'creator', instance: 'press', command: 'press-zine', title: 'Zine', icon: 'z' },
		{ kind: 'creator', instance: 'press', command: 'press-apple', title: 'apple', icon: 'a' },
	];
	const answers: Record<string, unknown> = {
		'new-list': { items },
		'document-type-list': { types },
		'app-list': {
			apps: [
				{ instance: 'desk', title: 'Desk' },
				{ instance: 'press', title: 'Press' },
			],
		},
		'scope-get': { scope: { workspace: 'home', ...(project && { project }) } },
	};
	const call = async (name: string) =>
		name in answers ? { success: true, data: answers[name] } : { success: false };
	const read = await readNew({ call } as unknown as LoamKernel);
	return read;
}
const lines = (read: Awaited<ReturnType<typeof readNew>>) =>
	read.map(({ title, of, into }) => [of, title, into].filter(Boolean).join(' / '));
/** What New offers, each with what it is under. */
const offered = async (...given: Parameters<typeof offer>) => lines(await offer(...given));

describe('what New offers', () => {
	it('is one list by name, a type with one template by its own name', async () => {
		expect(
			await offered([
				type('sketch', 'Sketch', 'desk', ['Blank']),
				type('budget', 'Budget', 'desk', ['Blank']),
			])
		).toEqual(['apple', 'Budget', 'Sketch', 'Zine']);
	});

	it('keeps the templates of a type with several together, in the order the type gives them', async () => {
		expect(
			await offered([
				type('letter', 'Letter', 'desk', ['Plain', 'Formal', 'Invoice']),
				type('budget', 'Budget', 'desk', ['Blank']),
			])
		).toEqual([
			'apple',
			'Budget',
			'Letter / Plain words',
			'Letter / Formal words',
			'Letter / Invoice words',
			'Zine',
		]);
	});

	it('has a list for the one kind of a connected app that has a name of its own (D273)', async () => {
		const made = { editorKind: 'mounted' };
		expect(
			await offered([
				// As Loam has a connected type that declares no kinds: its one template is called as it is.
				type('clip', 'Clip words', 'desk', ['Clip'], made),
				type('print', 'Print', 'desk', ['Poster'], made),
			])
		).toEqual(['apple', 'Clip words', 'Print / Poster words', 'Zine']);
	});

	it('says the type of a kind too, where search would show two of one name (D273)', async () => {
		const made = { editorKind: 'mounted' };
		const read = await offer([
			type('print', 'Print', 'desk', ['Poster'], made),
			type('press-print', 'Print', 'press', ['Poster'], made),
			type('signs', 'Signs', 'desk', ['Poster', 'Banner'], made),
			type('plain', 'Poster words', 'desk', ['Blank']),
		]);
		expect(read.map(({ title, apart }) => apart ?? title)).toEqual([
			'apple',
			'Poster words',
			'Poster words (Print from Desk)',
			'Poster words (Print from Press)',
			'Poster words (Signs)',
			'Banner words',
			'Zine',
		]);
	});

	describe('of an app that is not connected (D271)', () => {
		const clip = {
			...type('clip', 'Clip', 'shelf', ['Short', 'Reel'], { scopeLevels: ['project'] }),
			can: ['create'],
			editorKind: 'mounted',
		};
		const read = (answers: Record<string, unknown>, all?: boolean) =>
			readNew(
				{
					call: async (name: string) =>
						name in answers
							? { success: true, data: answers[name] }
							: { success: false, error: { code: 'PROJECT_NOT_FOUND', message: 'x' } },
				} as unknown as LoamKernel,
				all
			);
		const at = (state: string, project?: string, types: object[] = [clip]) => ({
			'new-list': {
				items: project
					? clip.templates.map(({ id, title }) => ({
							kind: 'document',
							type: 'clip',
							template: id,
							title,
							icon: 'c',
							recent: false,
							unavailable: 'Shelf is not connected',
						}))
					: [],
			},
			'document-type-list': { types },
			'app-list': { apps: [{ instance: 'shelf', title: 'Shelf', state }] },
			'app-get': { notices: [] },
			'workspace-app-list': { apps: [{ id: 'shelf' }] },
			'scope-get': { scope: { workspace: 'home', ...(project && { project }) } },
		});

		it('is there with why it cannot be chosen, for the menu alone', async () => {
			expect(await read(at('failed', 'one'))).toEqual([]);
			expect(await read(at('failed', 'one'), true)).toMatchObject([
				{ of: 'Clip', title: 'Short words', unavailable: 'Shelf is not connected' },
				{ of: 'Clip', title: 'Reel words', unavailable: 'Shelf is not connected' },
			]);
		});

		it('is the same in One-offs before there is one', async () => {
			expect(await read(at('failed'), true)).toMatchObject([
				{ title: 'Short words', into: 'One-offs', unavailable: 'Shelf is not connected' },
				{ title: 'Reel words', into: 'One-offs', unavailable: 'Shelf is not connected' },
			]);
			expect(await read(at('failed'))).toEqual([]);
			const ready = await read(at('ready'));
			expect(ready.map(({ title }) => title)).toEqual(['Short words', 'Reel words']);
			expect(ready.some((row) => 'unavailable' in row)).toBe(false);
			// Off, or never making one for Loam.
			expect(await read(at('disabled'), true)).toEqual([]);
			expect(await read(at('ready', undefined, [{ ...clip, can: ['rename'] }]), true)).toEqual([]);
		});

		it('is not offered in One-offs where nothing says that it can be made there', async () => {
			// The app is for other projects, or for this one by its name.
			const projects = (list: string[]) => ({
				...at('ready'),
				'workspace-app-list': { apps: [{ id: 'shelf', projects: list }] },
			});
			expect(await read(projects(['atlas']), true)).toEqual([]);
			expect(await read(projects(['atlas', 'one-offs']), true)).toHaveLength(2);
			// What the app does could not be read, nor where it may be used, nor the app at all.
			const { can: _can, ...unsaid } = clip;
			expect(await read(at('ready', undefined, [unsaid]), true)).toEqual([]);
			const { 'workspace-app-list': _apps, ...unread } = at('ready');
			expect(await read(unread, true)).toEqual([]);
			expect(await read({ ...at('ready'), 'app-list': { apps: [] } }, true)).toEqual([]);
		});

		it('cannot be chosen in One-offs once its app stopped answering', async () => {
			const notices = [{ code: 'MOUNT_UNREACHABLE', message: 'x' }];
			expect(await read({ ...at('ready'), 'app-get': { notices } }, true)).toMatchObject([
				{ unavailable: 'Shelf is not connected' },
				{ unavailable: 'Shelf is not connected' },
			]);
		});
	});

	it('says which app makes each of two that have one name', async () => {
		expect(
			await offered([
				type('sketch', 'Sketch', 'desk', ['Blank']),
				type('drawing', 'Sketch', 'press', ['Blank']),
			])
		).toEqual(['apple', 'Sketch from Desk', 'Sketch from Press', 'Zine']);
	});

	it('has what is made in One-offs last, outside a project', async () => {
		expect(
			await offered(
				[
					type('budget', 'Budget', 'desk', ['Blank'], { scopeLevels: ['project'] }),
					type('sketch', 'Sketch', 'desk', ['Blank']),
				],
				''
			)
		).toEqual(['apple', 'Sketch', 'Zine', 'Budget / One-offs']);
	});
});
