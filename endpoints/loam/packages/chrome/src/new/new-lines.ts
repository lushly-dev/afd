/**
 * @fileoverview The `new-lines` chunk (documents specification, 7): the lines of New's menu, loaded as somebody first opens
 * it, while what it offers is read. By the DOM API: their text is untrusted (D8).
 */

import { type LoamNewMenu, type NewChoice, runNew } from './new-menu.js';

/** What makes the lines of `offer` in `host`'s menu, once what they need is there: nothing in an open menu waits for it. */
export async function linesOf(
	host: LoamNewMenu,
	offer: readonly NewChoice[]
): Promise<() => DocumentFragment> {
	const kinds = offer.some(({ of }) => of) ? await import('./new-kinds.js') : undefined;
	await kinds?.ready();
	return () => listOf(host, offer, kinds?.withKinds);
}

function listOf(
	host: LoamNewMenu,
	offer: readonly NewChoice[],
	withKinds?: typeof import('./new-kinds.js').withKinds
): DocumentFragment {
	const doc = host.ownerDocument;
	const part = (name: string, role: string, text = '') => {
		const made = doc.createElement('div');
		made.className = name;
		made.role = role;
		made.textContent = text;
		return made;
	};
	const item = (text: string, choose?: () => void, name?: string, why?: string) => {
		const made = doc.createElement('violet-menu-item');
		made.textContent = text;
		if (why)
			for (const [name, words] of [
				['stop', '. '],
				['why', why],
			] as const) {
				const span = doc.createElement('span');
				span.className = name;
				span.textContent = words;
				made.append(span);
			}
		if (name) {
			const icon = doc.createElement('violet-icon');
			icon.setAttribute('icon', name);
			icon.setAttribute('decorative', '');
			icon.slot = 'before';
			made.prepend(icon);
		}
		if (choose) made.addEventListener('invoke', choose);
		else made.setAttribute('disabled', '');
		return made;
	};
	const line = () => part('line', 'separator');
	const lineOf = (row: NewChoice, chosen?: () => void) => {
		const why = row.kind === 'document' ? row.unavailable : undefined;
		const made = item(
			row.title,
			why
				? undefined
				: () => {
						chosen?.();
						if (host.host) void runNew(host.host, row);
					},
			row.icon,
			why
		);
		made.dataset.new = row.kind === 'creator' ? row.command : `${row.type}/${row.template}`;
		return made;
	};
	const list = doc.createDocumentFragment();
	let place: Node = list;
	let there = false;
	const seen = new Set<string>();
	for (const row of offer) {
		if (row.into && !there) {
			there = true;
			// A group a screen reader names as the page does, by its first line.
			const group = part('', 'group');
			group.append(part('heading', 'presentation', `In ${row.into}`));
			group.ariaLabel = `In ${row.into}`;
			place = list.appendChild(group);
		}
		if (row.kind === 'creator' || row.of === undefined) {
			place.appendChild(lineOf(row));
			continue;
		}
		const { type } = row;
		if (seen.has(type) || !withKinds) continue;
		seen.add(type);
		const own = offer.filter((each) => each.kind === 'document' && each.type === type);
		place.appendChild(withKinds(host, own, item, lineOf));
	}
	const { folder } = host;
	if (offer.length === 0) list.append(item('No document templates available'));
	if (there)
		list.append(
			line(),
			item('Choose a project instead', () => {
				void host.host?.kernel?.call('section-open', { section: 'projects' });
			})
		);
	if (folder) {
		const made = item('Folder', folder, 'system/folder');
		made.dataset.new = 'folder';
		list.append(line(), made);
	}
	return list;
}
