/** Which apps have a place in the rail (phase 2 specification, 8.3; D263, D272). */

import { describe, expect, it } from 'vitest';
import { inRail, typeHolders } from './in-rail.js';
import type { ManifestV5 } from './types.js';

const of = (kind: string, ui?: object) => ({ plugin: { kind }, ui }) as unknown as ManifestV5;
const every = () => true;
const LISTS = { id: 'pictures', title: 'Picture', list: { command: 'picture-list' } };
const MAKES = { ...LISTS, id: 'drawings', create: { command: 'drawing-make' } };

describe('the place of an app in the rail', () => {
	it('is there for a connected app unless New has a line for one of its types', () => {
		expect(inRail(of('mounted'), every)).toBe(true);
		expect(inRail(of('mounted', { documents: [LISTS] }), every)).toBe(true);
		expect(inRail(of('mounted', { documents: [MAKES] }), every)).toBe(false);
		expect(inRail(of('mounted', { documents: [LISTS, MAKES] }), every)).toBe(false);
	});

	it('is there for a connected app while New has a line for none of the types that name what makes them', () => {
		const makes = [MAKES, { ...MAKES, id: 'plans' }];
		const asked: string[] = [];
		const offers =
			(...ids: string[]) =>
			({ id }: { id: string }) => {
				asked.push(id);
				return ids.includes(id);
			};
		expect(inRail(of('mounted', { documents: [LISTS, ...makes] }), offers('pictures'))).toBe(true);
		expect(asked).toEqual(['drawings', 'plans']);
		expect(inRail(of('mounted', { documents: makes }), offers('plans'))).toBe(false);
	});

	it('is there for one that asks for it, with nothing more said', () => {
		expect(inRail(of('mounted', { documents: [MAKES], surfaces: { rail: {} } }), every)).toBe(true);
		expect(inRail(of('native', { documents: [{}], surfaces: { rail: {} } }), every)).toBe(true);
	});

	it('is there for a connected app that Loam refused, whose types are in no list', () => {
		expect(inRail(of('mounted', { documents: [MAKES] }), false)).toBe(true);
		// With no manifest to read, any app is shown, so its trouble is.
		expect(inRail(undefined, every)).toBe(true);
	});

	it('is not there for one of the other kinds with documents and no page, as before', () => {
		for (const kind of ['native', 'view']) {
			expect(inRail(of(kind), every)).toBe(true);
			expect(inRail(of(kind, { documents: [{}] }), every)).toBe(false);
			expect(inRail(of(kind, { documents: [{}] }), false)).toBe(false);
			expect(inRail(of(kind, { documents: [{}], surfaces: { sidebar: {} } }), every)).toBe(true);
			expect(inRail(of(kind, { documents: [{}], surfaces: { main: {} } }), every)).toBe(true);
		}
	});
});

it('gives each document type to the first app that declares it', () => {
	const app = (instance: string, ...documents: object[]) => ({
		instance,
		manifest: of(instance === 'notes' ? 'native' : 'mounted', { documents }),
	});
	const unlisted = { id: 'drawings', title: 'Drawing' };
	expect([
		...typeHolders([
			{ instance: 'gone', manifest: undefined },
			app('first', unlisted, LISTS),
			app('second', MAKES, LISTS),
			app('notes', { id: 'note' }, unlisted),
		]),
	]).toEqual([
		['pictures', 'first'],
		['drawings', 'second'],
		['note', 'notes'],
	]);
});
