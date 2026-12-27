// @vitest-environment happy-dom
/** What the parts' form asks to have changed (phase 2 specification, 7.7). */

import type { ProjectPartV1 } from '@lushly-dev/loam-kernel';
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
		expect(changesOf(HELD, [idea, look])).toEqual([{ id: 'prt_b', onPage: false }]);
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

	it('takes a folder the page leaves out for a new one of its name, as it is, in the form’s order', () => {
		const fonts = { id: 'prt_f', title: 'Fonts', ready: true, onPage: false } as const;
		const photos = { id: 'prt_p', title: 'Photos', ready: false, onPage: false } as const;
		const added = (title: string) => ({ title, ready: false });
		/** What the page shows once `drafts` are saved over `held`, of a project that has the two folders too. */
		const shown = (held: typeof HELD, ...drafts: Array<{ title: string; ready: boolean }>) => {
			const changes = changesOf(held, drafts, [fonts, photos]);
			const after = changedParts([...held, fonts, photos], { parts: changes }, () => 'prt_new');
			return 'parts' in after ? after.parts.filter(({ onPage }) => onPage !== false) : after;
		};
		const is = { id: 'prt_f', title: 'Fonts', ready: true };
		const fresh = { id: 'prt_new', title: 'New', ready: false };
		// Its own capitals and readiness stay, whatever the form has.
		expect(shown([idea], idea, added('New'), added('fonts'))).toEqual([idea, fresh, is]);
		// With no part on the page yet, and with another folder after the last of them.
		expect(shown([], added('New'), added('FONTS'))).toEqual([fresh, is]);
		expect(shown([], added('fonts'), added('New'))).toEqual([is, fresh]);
		expect(shown([idea], added('fonts'), idea)).toEqual([is, idea]);
		// One of the name is taken once.
		expect(shown([], added('Fonts'), added('Fonts'))).toEqual([is, { ...fresh, title: 'Fonts' }]);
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
			// And some named as folders the page leaves out, which are among the parts.
			const folders = ['folder 1', 'folder 2', 'folder 3'].map((title) => ({
				id: `prt_${title}`,
				title,
				ready: false,
				onPage: false as const,
			}));
			for (const { title } of folders)
				if (next(4) === 0)
					drafts.splice(next(drafts.length + 1), 0, { title: title.toUpperCase(), ready: false });
			const all: ProjectPartV1[] = [...letters];
			for (const folder of folders) all.splice(next(all.length + 1), 0, folder);
			const changes = changesOf(letters, drafts, folders);
			if (changes.length === 0) continue;
			let made = 0;
			const after = changedParts(all, { parts: changes }, () => `prt_new${++made}`);
			const shown = 'parts' in after ? after.parts.filter(({ onPage }) => onPage !== false) : [];
			expect(shown.map(({ title }) => title)).toEqual(
				drafts.map(({ title }) => title.toLowerCase())
			);
		}
	});
});
