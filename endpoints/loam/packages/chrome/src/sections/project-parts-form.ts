/**
 * @fileoverview The form that lists a project's parts (#5769; phase 2 specification, 7.7), loaded when it opens: each
 * part's title and whether it is ready, in their order, to change, add to and take from. A part is a folder of the project
 * that its page shows (#6078), so one taken out here stays a folder, with its documents. It saves only what the person
 * changed, so what somebody else did meanwhile stays.
 */

import { Updates } from '@lushly-dev/fast-element';
import type { ProjectPartChangeV1, ProjectPartV1 } from '@lushly-dev/loam-kernel';
import '@lushly-dev/violet-elements/button/define';
import '@lushly-dev/violet-elements/text-field/define';
import type { VioletTextField } from '@lushly-dev/violet-elements/text-field';
import { el } from './dom.js';

export interface PartsFormHost {
	/** The project's folders that its page leaves out, as they are now; or why they could not be read, as `save` answers. */
	folders(): Promise<ProjectPartV1[] | string | null>;
	/** Save the changes; answers why it was refused, or null when there is no more to do. */
	save(changes: ProjectPartChangeV1[]): Promise<string | null>;
	close(): void;
}

export interface PartsForm {
	element: HTMLElement;
	focus(): void;
}

/** A part as the form holds it; one without an id is new. */
export interface PartDraft {
	id?: string;
	title: string;
	ready: boolean;
}

/** The most of `places` that are in rising order already, so that the rest are the fewest that moved. */
function unmoved(places: readonly number[]): ReadonlySet<number> {
	/** The longest run that ends at each. */
	const runs: number[][] = [];
	for (const place of places) {
		const before = runs.filter((run) => (run.at(-1) as number) < place);
		runs.push([...before.reduce((a, b) => (b.length > a.length ? b : a), []), place]);
	}
	return new Set(runs.reduce((a, b) => (b.length > a.length ? b : a), []));
}

/**
 * What `project-update` is asked for `drafts` to replace `held`: what the person changed of each part, and the place of
 * one they moved or added, after the part above it. So another's change of the same parts meanwhile stays. A new one that is
 * named as one of `folders`, which the page leaves out, is that folder, with the name and the readiness it has.
 */
export function changesOf(
	held: readonly ProjectPartV1[],
	drafts: readonly PartDraft[],
	folders: readonly ProjectPartV1[] = []
): ProjectPartChangeV1[] {
	const places = new Map(held.map(({ id }, at) => [id, at]));
	const kept = drafts.flatMap(({ id }) => places.get(id ?? '') ?? []);
	const still = unmoved(kept);
	const free = folders.filter(({ id }) => !places.has(id));
	const reused = drafts.map(({ id, title }) => {
		const same = (folder: ProjectPartV1) => folder.title.toLowerCase() === title.toLowerCase();
		const at = id === undefined ? free.findIndex(same) : -1;
		return at < 0 ? undefined : free.splice(at, 1)[0]?.id;
	});
	// One added below them all is last, whatever is there by then. With a folder among those, which has a place already, each
	// is told its own.
	const last = reused.some((id) => id !== undefined)
		? drafts.length
		: drafts.findLastIndex(({ id }) => id !== undefined);
	/** The part above, of those that have an id: several new ones after one part keep the order they are said in. */
	let after: string | null = null;
	return [
		...held.filter((_, at) => !kept.includes(at)).map(({ id }) => ({ id, onPage: false })),
		...drafts.flatMap(({ id, title, ready }, at): ProjectPartChangeV1[] => {
			const above = after;
			const place = places.get(id ?? '');
			if (id === undefined || place === undefined) {
				const folder = reused[at];
				const what = folder === undefined ? { title, ready } : { id: folder, onPage: true };
				return [{ ...what, ...(at > last ? {} : { after: above }) }];
			}
			after = id;
			const part = held[place] as ProjectPartV1;
			const change = {
				...(title === part.title ? {} : { title }),
				...(ready === part.ready ? {} : { ready }),
				...(still.has(place) ? {} : { after: above }),
			};
			return Object.keys(change).length === 0 ? [] : [{ id, ...change }];
		}),
	];
}

interface Row {
	element: HTMLElement;
	field: VioletTextField;
	ready: HTMLInputElement;
	id: string | undefined;
}

/** The form over `held`. With none, it starts with an empty part to name. */
export function partsForm(held: readonly ProjectPartV1[], host: PartsFormHost): PartsForm {
	const rows: Row[] = [];
	const list = el('ol', {});
	const failure = el('p', { class: 'failure', role: 'alert', hidden: '' });

	const button = (text: string, run: () => unknown, appearance = 'secondary') => {
		const made = el('violet-button', { appearance }, text);
		made.addEventListener('click', () => void run());
		return made;
	};
	const say = (text: string) => {
		failure.textContent = text;
		failure.hidden = text === '';
	};
	/** The rows in their order, each control named for the place it has now. */
	const show = () => {
		list.replaceChildren(...rows.map(({ element }) => element));
		for (const [at, { element, field }] of rows.entries()) {
			field.label = `Part ${at + 1}`;
			const [up, down, out] = element.querySelectorAll('violet-button');
			// The property: the button gives its own control no name from the attribute.
			for (const [each, name] of [
				[up, `Move part ${at + 1} up`],
				[down, `Move part ${at + 1} down`],
				[out, `Take out part ${at + 1}`],
			] as const)
				if (each) each.ariaLabel = name;
			up?.toggleAttribute('disabled', at === 0);
			down?.toggleAttribute('disabled', at === rows.length - 1);
		}
	};
	const move = async (row: Row, by: 1 | -1) => {
		const at = rows.indexOf(row);
		const other = rows[at + by];
		if (!other) return;
		rows[at + by] = row;
		rows[at] = other;
		show();
		// The row was put in again, so its focus went; the button pressed may be at the end of the list now. The other one
		// takes focus once it has painted that it can.
		await Updates.next();
		const [up, down] = row.element.querySelectorAll<HTMLElement>('violet-button');
		const pressed = by < 0 ? up : down;
		(pressed?.hasAttribute('disabled') ? (by < 0 ? down : up) : pressed)?.focus();
	};
	const add = (part?: ProjectPartV1): Row => {
		const field = el('violet-text-field', { maxlength: '80' }) as VioletTextField;
		field.value = part?.title ?? '';
		const ready = el('input', { type: 'checkbox' }) as HTMLInputElement;
		ready.checked = part?.ready ?? false;
		const row: Row = {
			field,
			ready,
			id: part?.id,
			element: el(
				'li',
				{ class: 'row' },
				field,
				el(
					'div',
					{ class: 'tools' },
					el('label', {}, ready, 'Ready'),
					button('Up', () => move(row, -1)),
					button('Down', () => move(row, 1)),
					button('Take out', () => {
						const at = rows.indexOf(row);
						rows.splice(at, 1);
						show();
						((rows[at] ?? rows[at - 1])?.field ?? more).focus();
					})
				)
			),
		};
		rows.push(row);
		return row;
	};
	const more = button('Add a part', () => {
		const row = add();
		show();
		row.field.focus();
	});

	const save = async () => {
		if (element.inert) return;
		// A new one left empty is none.
		const named = rows.filter(({ id, field }) => id !== undefined || field.value.trim() !== '');
		const empty = named.find(({ field }) => field.value.trim() === '');
		if (empty) {
			say('Error: A part needs a title. Give it one, or take the part out.');
			empty.field.focus();
			return;
		}
		// Nothing typed while it is saved is lost, and nothing is sent twice: it opens again only if it was refused.
		element.inert = true;
		element.ariaBusy = 'true';
		say('');
		const drafts = named.map(({ id, field, ready }) => ({
			...(id === undefined ? {} : { id }),
			title: field.value.trim().replace(/\s+/g, ' '),
			ready: ready.checked,
		}));
		// Not saved when they could not be read: one of a new part's name may be there, and it would be made twice.
		const folders = drafts.some(({ id }) => id === undefined) ? await host.folders() : [];
		const refused = Array.isArray(folders)
			? await host.save(changesOf(held, drafts, folders))
			: folders;
		if (refused !== null) {
			element.inert = false;
			element.ariaBusy = null;
			say(refused);
			rows[0]?.field.focus();
		}
	};

	const element = el(
		'form',
		{ 'aria-labelledby': 'stands' },
		el(
			'p',
			{ class: 'muted' },
			'What the project is made of, in the order it is made. Each part is also a folder in the project’s list, and stays one when you take it out here.'
		),
		list,
		el('div', { class: 'tools' }, more),
		failure,
		el(
			'div',
			{ class: 'tools' },
			button('Save', save, 'primary'),
			button('Cancel', () => host.close())
		)
	);
	element.addEventListener('submit', (event) => {
		event.preventDefault();
		void save();
	});
	// Enter in a field saves, as a native form's would, since a field's input is in its own shadow root.
	element.addEventListener('keydown', (event) => {
		if (event.isComposing) return;
		if (event.key === 'Escape') {
			event.stopPropagation();
			host.close();
		} else if (
			event.key === 'Enter' &&
			(event.target as Element).localName === 'violet-text-field'
		) {
			event.preventDefault();
			void save();
		}
	});
	for (const part of held) add(part);
	if (held.length === 0) add();
	show();
	return { element, focus: () => rows[0]?.field.focus() };
}
