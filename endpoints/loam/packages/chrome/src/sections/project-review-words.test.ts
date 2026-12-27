/** What a project's home says of where it stands, in Node (phase 2 specification, 7.7). */

import type { ProjectReviewV1 } from '@lushly-dev/loam-kernel';
import { describe, expect, it } from 'vitest';
import { dateOf } from './dom.js';
import { type Piece, readyOf, stateOf, storyOf, whenOf } from './project-review-words.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 24, 12);
const NAMES: Record<string, string> = { ada: 'Ada', ben: 'Ben', local: 'You' };
const nameOf = (id: string) => NAMES[id] ?? 'Someone';

type Given = [title: string, ready: boolean, work?: [by: string, ago: number]];
const review = (given: Given[], more: Partial<ProjectReviewV1> = {}): ProjectReviewV1 => ({
	project: {
		id: 'prj_1',
		workspace: 'personal',
		slug: 'shop',
		name: 'Shop',
		status: 'active',
		access: { mode: 'workspace' },
		createdAt: 0,
		updatedAt: 0,
		icon: 'system/folder',
		memberEpoch: 0,
		createdBy: 'ada',
		updatedBy: 'ada',
	},
	parts: given.map(([title, ready, work], at) => ({
		id: `prt_${at}`,
		title,
		ready,
		latest: work
			? {
					document: `doc_${at}`,
					title: `${title} page`,
					type: 'memos',
					at: NOW - work[1],
					by: work[0],
					made: false,
				}
			: null,
		people: work ? [work[0]] : [],
		documents: work ? 1 : 0,
	})),
	documents: [],
	total: 0,
	people: [],
	teamRead: true,
	...more,
});
const textOf = (pieces: Piece[][]) =>
	pieces
		.map((sentence) =>
			sentence.map((each) => (typeof each === 'string' ? each : each.text)).join('')
		)
		.join(' ');
const told = (
	given: Given[],
	waiting: string[] = [],
	more: Partial<ProjectReviewV1> = {},
	others = 0
) => textOf(storyOf(review(given, more), { parts: new Set(waiting), others }, nameOf, NOW));

describe('stateOf (#5769)', () => {
	it('puts what waits for the person first, then that it is ready, then whether it has work to show', () => {
		const part = { id: 'prt_0', ready: true, documents: 2 };
		expect(stateOf(part, new Set(['prt_0']))).toBe('waiting');
		expect(stateOf(part, new Set(['prt_1']))).toBe('ready');
		expect(stateOf({ ...part, ready: false }, new Set())).toBe('begun');
		expect(stateOf({ ...part, ready: false, documents: 0 }, new Set())).toBe('none');
	});
});

describe('storyOf (#5769)', () => {
	it('says what needs the person, what is ready, who worked on what, and what has nothing to show', () => {
		expect(
			told(
				[
					['The poster', false, ['ada', HOUR]],
					['The idea', true, ['ada', DAY]],
					['The headline', true],
					['The brief', false, ['ada', DAY]],
					['Main screen', false, ['ben', 2 * DAY]],
					['The trial', false],
					['A release', false],
				],
				['prt_0']
			)
		).toBe(
			`Waiting for you: the poster. Ready: the idea and the headline. Ada worked on the brief ${whenOf(NOW - DAY, NOW)}, and Ben on Main screen ${whenOf(NOW - 2 * DAY, NOW)}. Nothing to show yet for the trial and a release.`
		);
	});

	it('says who worked last on two, each with when, and how many others have work, not that it goes on', () => {
		const ago = (hours: number) => whenOf(NOW - hours * HOUR, NOW);
		const parts: Given[] = [
			['The plan', false, ['ben', 3 * HOUR]],
			['The design', false, ['ada', HOUR]],
			['The copy', false, ['ada', 2 * HOUR]],
		];
		const both = `Ada worked on the design ${ago(1)} and on the copy ${ago(2)}.`;
		expect(told(parts)).toBe(`${both} 1 more has some work.`);
		expect(told([...parts, ['The photos', false, ['ben', 5 * HOUR]]])).toBe(
			`${both} 2 more have some work.`
		);
		// However long ago, it says no more than that.
		expect(told([['The plan', false, ['ada', 40 * DAY]]])).toBe(
			`Ada worked on the plan on ${dateOf(NOW - 40 * DAY)}.`
		);
	});

	it('speaks to the person, and of one who has left, as a sentence does', () => {
		expect(told([['The plan', false, ['local', 0]]])).toBe('You worked on the plan just now.');
		expect(
			told([
				['The plan', false, ['ada', 0]],
				['The copy', false, ['gone', 0]],
				['The photos', true],
			])
		).toBe('Ready: the photos. Ada worked on the plan just now, and someone on the copy just now.');
		expect(
			told([
				['The plan', false, ['ada', 0]],
				['The copy', false, ['local', 0]],
			])
		).toBe('Ada worked on the plan just now, and you on the copy just now.');
	});

	it('says that something waits, whatever part it is about, or none', () => {
		const done: Given[] = [['The idea', true]];
		expect(told(done, [], {}, 1)).toBe('1 thing needs you. Every part is ready.');
		expect(told(done, ['prt_0'], {}, 2)).toBe('Waiting for you: the idea. 2 more things need you.');
		expect(told([], [], {}, 2)).toBe('2 things need you. No work to show yet.');
		const { project } = review([]);
		expect(told(done, [], { project: { ...project, status: 'archived' } }, 1)).toBe(
			'1 thing needs you. Archived with 1 of 1 part ready.'
		);
	});

	it('names four parts, and of more the first three and how many there are', () => {
		const parts = ['One', 'Two', 'Three', 'Four', 'Five'].map((title): Given => [title, false]);
		expect(told(parts.slice(0, 4))).toBe('Nothing to show yet for One, Two, Three, and Four.');
		expect(told(parts)).toBe('Nothing to show yet for One, Two, Three, and 2 more.');
	});

	it('leads each part it names to that part, and keeps a title it does not begin with as it is', () => {
		const [sentence] = storyOf(
			review([
				['The mark', false],
				['Theatre', false],
				['An app', false],
			]),
			{ parts: new Set(), others: 0 },
			nameOf,
			NOW
		);
		expect(sentence).toEqual([
			'Nothing to show yet for ',
			{ part: 'prt_0', text: 'the mark' },
			', ',
			{ part: 'prt_1', text: 'Theatre' },
			', and ',
			{ part: 'prt_2', text: 'an app' },
			'.',
		]);
	});

	it('says all of it is ready, and what was when it was archived', () => {
		const done: Given[] = [
			['The idea', true],
			['The mark', true],
		];
		expect(told(done)).toBe('Every part is ready.');
		expect(told(done, ['prt_1'])).toBe('Waiting for you: the mark. Ready: the idea.');
		const { project } = review([]);
		expect(
			told([...done, ['The look', false, ['ada', HOUR]]], [], {
				project: { ...project, status: 'archived' },
			})
		).toBe('Archived with 2 of 3 parts ready.');
	});

	it('tells of the latest work while the project has no parts', () => {
		expect(told([])).toBe('No work to show yet.');
		const documents = [
			{
				document: 'doc_1',
				title: 'Poster',
				type: 'memos',
				at: NOW,
				by: 'ada',
				made: true,
				part: null,
			},
		];
		expect(told([], [], { documents, total: 1 })).toBe('Ada made Poster just now.');
		expect(told([], [], { documents, total: 1200 })).toBe(
			`Ada made Poster just now. ${new Intl.NumberFormat().format(1200)} documents so far.`
		);
	});
});

describe('the smaller words', () => {
	it('says when, after a verb: the date itself from a month on', () => {
		expect(whenOf(NOW - 30 * DAY, NOW)).toBe(`on ${dateOf(NOW - 30 * DAY)}`);
		expect(whenOf(NOW - 30 * DAY + 1, NOW)).not.toContain('on ');
	});

	it('counts what is ready, or says nothing with no parts', () => {
		expect(readyOf([])).toBe('');
		expect(readyOf([{ ready: true }])).toBe('1 of 1 part ready');
		expect(readyOf([{ ready: true }, { ready: false }])).toBe('1 of 2 parts ready');
	});
});
