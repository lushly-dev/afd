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
async function offered(types: Array<ReturnType<typeof type>>, project = 'one') {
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
	return read.map(({ title, of, into }) => [of, title, into].filter(Boolean).join(' / '));
}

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
