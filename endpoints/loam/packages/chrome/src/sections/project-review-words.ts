/**
 * @fileoverview What a project's home says of where it stands (#5769; phase 2 specification, 7.7): each part's state, and
 * the sentences that tell a person who has just come to it. Pure, and told only from `project-review-get`'s answer, so
 * nothing here is written by anyone or can go stale.
 */

import type { ProjectPartReviewV1, ProjectReviewV1 } from '@lushly-dev/loam-kernel';
import { agoOf } from './ago.js';
import { dateOf, numberOf } from './dom.js';

/** Where a part is: something in it waits for the person, it is ready, it holds work, or it has none to show. */
export type PartStateV1 = 'waiting' | 'ready' | 'begun' | 'none';

export const stateOf = (
	part: Pick<ProjectPartReviewV1, 'id' | 'ready' | 'documents'>,
	waiting: ReadonlySet<string>
): PartStateV1 =>
	waiting.has(part.id) ? 'waiting' : part.ready ? 'ready' : part.documents > 0 ? 'begun' : 'none';

/** Text, or the name of a part or a document that leads to it. */
export type Piece = string | { part: string; text: string } | { document: string; text: string };

const DAY = 86_400_000;
/** The most parts a sentence names before it counts the rest. */
const NAMED = 4;

/** A part's title inside a sentence: "The brief" is "the brief" there, and any other title stays as it was typed. */
const within = (title: string): string =>
	title.replace(/^(?:The|An?) /, (article) => article.toLowerCase());

/** "2 days ago", "just now", or from a month on "on 3 Dec 2026", after a verb. */
export function whenOf(at: number, now: number): string {
	if (now - at >= 30 * DAY) return `on ${dateOf(at)}`;
	return agoOf(at, now).replace(/^J/, 'j');
}

const lists = new Intl.ListFormat('en');
/** `parts` as a sentence lists them, the last few of many as a count. */
function listed(parts: readonly ProjectPartReviewV1[]): Piece[] {
	const shown = parts.length > NAMED ? parts.slice(0, NAMED - 1) : parts;
	const pieces: Piece[] = shown.map(({ id, title }) => ({ part: id, text: within(title) }));
	if (shown.length < parts.length) pieces.push(`${numberOf(parts.length - shown.length)} more`);
	let next = 0;
	return lists
		.formatToParts(pieces.map(String))
		.map(({ type, value }) => (type === 'element' ? (pieces[next++] as Piece) : value));
}

/** A name after the first word: "You" and "Someone who left" are no names, so they are "you" and "someone" there. */
const amid = (name: string): string =>
	/^(?:You|Someone(?: who left)?)$/.test(name)
		? name.replace(/^./, (first) => first.toLowerCase())
		: name;

/** Who worked last on the parts begun and not ready: the two latest, each with when, and how many more there are. */
function worked(
	begun: readonly ProjectPartReviewV1[],
	nameOf: (id: string) => string,
	now: number
): Piece[][] {
	const latest = begun
		.flatMap((part) => (part.latest ? [{ part, ...part.latest }] : []))
		.sort((one, other) => other.at - one.at);
	const [first, second] = latest;
	if (!first) return [];
	/** The part, and when it was worked on. */
	const on = ({ part, at }: typeof first): Piece[] => [
		{ part: part.id, text: within(part.title) },
		` ${whenOf(at, now)}`,
	];
	const sentence = [`${nameOf(first.by)} worked on `, ...on(first)];
	if (second)
		sentence.push(
			first.by === second.by ? ' and on ' : `, and ${amid(nameOf(second.by))} on `,
			...on(second)
		);
	const more = begun.length - 2;
	return [
		[...sentence, '.'],
		// Not that they are under way: the last work on them may be long past.
		...(more > 0 ? [[`${numberOf(more)} more ${more === 1 ? 'has' : 'have'} some work.`]] : []),
	];
}

/** How many of its parts are ready, or nothing for a project that has not said what it is made of. */
export function readyOf(parts: ReadonlyArray<{ ready: boolean }>): string {
	if (parts.length === 0) return '';
	const ready = parts.filter((part) => part.ready).length;
	return `${numberOf(ready)} of ${numberOf(parts.length)} ${parts.length === 1 ? 'part' : 'parts'} ready`;
}

/** What waits for the person: the parts it is about, and how many things are about none of them. */
export interface Waiting {
	parts: ReadonlySet<string>;
	others: number;
}

/**
 * Where the project stands, a sentence at a time. It says only what is so of the work this page can read. A part's title is
 * never what a verb agrees with, since one title may name one thing or several.
 */
export function storyOf(
	{ project, parts, documents, total }: ProjectReviewV1,
	waiting: Waiting,
	nameOf: (id: string) => string,
	now: number
): Piece[][] {
	const by = (state: PartStateV1) => parts.filter((part) => stateOf(part, waiting.parts) === state);
	const asks = by('waiting');
	const { others } = waiting;
	const needs: Piece[][] = [
		...(asks.length ? [['Waiting for you: ', ...listed(asks), '.']] : []),
		...(others
			? [
					[
						`${numberOf(others)} ${asks.length ? 'more ' : ''}${others === 1 ? 'thing needs' : 'things need'} you.`,
					],
				]
			: []),
	];
	if (parts.length === 0) {
		const [latest] = documents;
		// Not that there is none: another browser may hold some until documents are shared (phase 6).
		if (!latest) return [...needs, ['No work to show yet.']];
		return [
			...needs,
			[
				`${nameOf(latest.by)} ${latest.made ? 'made' : 'changed'} `,
				{ document: latest.document, text: latest.title },
				` ${whenOf(latest.at, now)}.`,
			],
			...(total > 1 ? [[`${numberOf(total)} documents so far.`]] : []),
		];
	}
	if (project.status === 'archived') return [...needs, [`Archived with ${readyOf(parts)}.`]];
	const [ready, none] = [by('ready'), by('none')];
	if (ready.length === parts.length) return [...needs, ['Every part is ready.']];
	return [
		...needs,
		...(ready.length ? [['Ready: ', ...listed(ready), '.']] : []),
		...worked(by('begun'), nameOf, now),
		// Nor that nobody has begun one: its work may be archived, or in another browser.
		...(none.length ? [['Nothing to show yet for ', ...listed(none), '.']] : []),
	];
}
