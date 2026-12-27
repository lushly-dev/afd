// @vitest-environment happy-dom
/** What the parts' form asks to have changed (phase 2 specification, 7.7). */

import { changedParts } from '@lushly-dev/loam-kernel/testing';
import { describe, expect, it } from 'vitest';
import { changesOf } from './project-parts-form.js';

const HELD = [
	{ id: 'prt_a', title: 'The idea', ready: true },
	{ id: 'prt_b', title: 'The mark', ready: false },
	{ id: 'prt_c', title: 'The look', ready: false },
];
const [idea, mark, look] = HELD as [
	(typeof HELD)[number],
	(typeof HELD)[number],
	(typeof HELD)[number],
];

describe('changesOf (#5769)', () => {
	it('asks for nothing when nothing changed, and only for what did', () => {
		expect(changesOf(HELD, HELD)).toEqual([]);
		expect(changesOf(HELD, [idea, { ...mark, title: 'The logo', ready: true }, look])).toEqual([
			{ id: 'prt_b', title: 'The logo', ready: true },
		]);
		expect(changesOf(HELD, [idea, { ...mark, ready: true }, look])).toEqual([
			{ id: 'prt_b', ready: true },
		]);
	});

	it('takes one out and leaves the others where they are', () => {
		expect(changesOf(HELD, [idea, look])).toEqual([{ id: 'prt_b', remove: true }]);
	});

	it('gives a place to what was moved alone, after the part above it', () => {
		expect(changesOf(HELD, [mark, idea, look])).toEqual([{ id: 'prt_a', after: 'prt_b' }]);
		expect(changesOf(HELD, [look, idea, mark])).toEqual([{ id: 'prt_c', after: null }]);
		// Beside what else was changed. Of two that changed places, one moved.
		expect(changesOf(HELD, [idea, { ...look, title: 'The style' }, mark])).toEqual([
			{ id: 'prt_c', title: 'The style' },
			{ id: 'prt_b', after: 'prt_c' },
		]);
	});

	it('leaves the order of the others when somebody has taken out the part that was moved', () => {
		const changes = changesOf(HELD, [mark, idea, look]);
		const after = changedParts([idea, look], { parts: changes }, () => '');
		expect('parts' in after && after.parts).toEqual([idea, look]);
	});

	it('gives a new one the place it was put in, and none below them all', () => {
		const name = { title: 'The name', ready: false };
		const site = { title: 'The site', ready: true };
		expect(changesOf(HELD, [idea, name, site, mark, look])).toEqual([
			{ ...name, after: 'prt_a' },
			{ ...site, after: 'prt_a' },
		]);
		expect(changesOf(HELD, [name, ...HELD, site])).toEqual([{ ...name, after: null }, site]);
		expect(changesOf([], [name, site])).toEqual([name, site]);
	});

	it('asks for what gives the parts the order they have in the form, whatever was moved', () => {
		const letters = [...'abcdef'].map((title) => ({ id: `prt_${title}`, title, ready: false }));
		let seed = 7;
		const next = (most: number) => {
			seed = (seed * 48_271) % 2_147_483_647;
			return seed % most;
		};
		for (let run = 0; run < 300; run++) {
			const drafts: Array<{ id?: string; title: string; ready: boolean }> = letters.filter(
				() => next(5) > 0
			);
			for (let times = next(4); times > 0; times--) {
				const [one] = drafts.splice(next(drafts.length), 1);
				if (one) drafts.splice(next(drafts.length + 1), 0, one);
			}
			for (let at = next(4); at > 0; at--)
				drafts.splice(next(drafts.length + 1), 0, { title: `new ${at}`, ready: false });
			const changes = changesOf(letters, drafts);
			if (changes.length === 0) continue;
			let made = 0;
			const after = changedParts(letters, { parts: changes }, () => `prt_new${++made}`);
			expect('parts' in after && after.parts.map(({ title }) => title)).toEqual(
				drafts.map(({ title }) => title)
			);
		}
	});
});
