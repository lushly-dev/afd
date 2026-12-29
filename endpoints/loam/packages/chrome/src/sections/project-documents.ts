/**
 * @fileoverview The project home's `Documents` card (documents specification, 8.3), in a chunk of its own: the documents
 * that changed last, of every type together, and the rest when the person asks. Only a home that shows no parts has it.
 * Every text here is a text node, and every link a URL of the scheme (13).
 */

import type { LoamKernel, ProjectV1, ScopeV1 } from '@lushly-dev/loam-kernel';
import type { DocumentRecordV1, DocumentTypeV1 } from '@lushly-dev/loam-sdk';
import { type ProjectLookup, resourceLinkUrl } from '../resource-link.js';
import { dateOf, el, isoOf, numberOf } from './dom.js';

/** How many it shows at first. */
const SOME = 10;
/** How many more each press adds, and the most that `document-list` gives at once (4.1). */
const PAGE = 200;

interface Reading {
	kernel: LoamKernel;
	project: ProjectV1;
	base: string;
	lookup: ProjectLookup;
}

/** The documents asked for and how many there are, without what their app no longer has (D263), or why not. */
async function listOf({ kernel }: Reading, scope: ScopeV1, pages: number) {
	const documents: DocumentRecordV1[] = [];
	const most = pages * PAGE || SOME;
	for (let offset = 0; ; offset += PAGE) {
		const { data, error } = await kernel.call<{ documents: DocumentRecordV1[]; total: number }>(
			'document-list',
			{ sort: 'recent', limit: Math.min(most, PAGE), offset, gone: false },
			{ scope }
		);
		if (!data) return { documents, total: 0, refused: error?.code ?? '' };
		documents.push(...data.documents);
		if (offset + PAGE >= most || documents.length >= data.total)
			return { documents, total: data.total };
	}
}

/** What a row says. */
interface Row {
	title: string;
	href: string | undefined;
	icon: string;
	/** The type, or none for a document of an app that is off. */
	type: string | undefined;
	updatedAt: number;
}

/** Set `attributes`, or take out one that is undefined, and `text`. */
function say(element: Element, attributes: Record<string, string | undefined>, text = ''): void {
	for (const [name, value] of Object.entries(attributes)) {
		if (value === undefined) element.removeAttribute(name);
		else element.setAttribute(name, value);
	}
	if (element.textContent !== text) element.textContent = text;
}

/** One project's card. The page reads it again at each change, so a row stays the same element, with its focus. */
export class DocumentsCard {
	readonly #heading = el(
		'h2',
		{ id: 'card-documents', tabindex: '-1' },
		el('violet-icon', { icon: 'system/document', decorative: '' }),
		'Documents'
	);
	readonly #none = el('p', { class: 'muted', hidden: '' }, 'No documents yet');
	readonly #list = el('ul', { class: 'documents', role: 'list', hidden: '' });
	readonly #button = el('violet-button', { appearance: 'secondary' });
	#said = el('p', {});
	readonly #more = el('div', { class: 'more', hidden: '' }, this.#said, this.#button);
	readonly element = el(
		'article',
		{ class: 'card', 'aria-labelledby': 'card-documents' },
		this.#heading,
		this.#none,
		this.#list,
		this.#more
	);
	/** Each row shown, by its document. */
	#rows = new Map<string, HTMLElement>();
	#reads = 0;
	/** How often more was asked for, and how often it was shown. */
	#pages = 0;
	#shown = 0;
	/** After a press, how many rows there were: the next one is the first that it adds. */
	#from: number | undefined;
	#failed = false;
	#reading: Reading;

	constructor(reading: Reading) {
		this.#reading = reading;
		this.#button.addEventListener('click', () => {
			// `Try again` asks for what failed, and a second press before the answer for nothing else.
			if (this.#failed) this.#said.textContent = '';
			else this.#pages = this.#shown + 1;
			this.#from = this.#rows.size;
			void this.read(this.#reading);
		});
	}

	/** Read again, for the page or a press. False where the page needs no card: no documents, and no type that it takes. */
	async read(reading: Reading): Promise<boolean> {
		this.#reading = reading;
		const read = ++this.#reads;
		const pages = this.#pages;
		const found = await this.#ask(pages).catch((cause) => {
			reportError(cause);
			return '';
		});
		// The later of two reads shows what both were for.
		if (read !== this.#reads) return true;
		this.#failed = typeof found === 'string';
		if (typeof found === 'string') {
			// The rows that were read before stay, and nothing says that there are none. Of a project that is closed to the
			// person by now, or gone, nothing stays.
			const closed = found === 'PROJECT_NOT_FOUND';
			if (closed) this.#place(new Map());
			this.#none.hidden = true;
			this.#list.hidden = this.#rows.size === 0;
			this.#say('The documents could not be read');
			return !closed;
		}
		const { rows, total, types } = found;
		this.#shown = pages;
		this.#none.hidden = total > 0;
		this.#list.hidden = total === 0;
		const root = this.element.getRootNode() as Document | ShadowRoot;
		const held = root.activeElement as HTMLElement;
		const links = () => [...this.#list.querySelectorAll<HTMLElement>('a[href]')];
		const at = links().indexOf(held);
		this.#place(rows);
		const some = rows.size < total;
		this.#say(some ? `Showing ${numberOf(rows.size)} of ${numberOf(total)}` : undefined);
		// Focus stays where the person put it. From the button it goes on to the first row that a press adds.
		const now = links();
		const last = now.at(-1) ?? this.#heading;
		if (held === this.#button) {
			const added = this.#from === undefined ? undefined : now[this.#from];
			(added ?? (some ? undefined : last))?.focus();
		} else if (at >= 0 && root.activeElement !== held) {
			// Its row moved, or is gone.
			(now.includes(held) ? held : (now[at] ?? last)).focus({ preventScroll: true });
		}
		this.#from = undefined;
		return total > 0 || types > 0;
	}

	/** What to show, or the code of what refused it. */
	async #ask(pages: number) {
		const { kernel, project, base, lookup } = this.#reading;
		const scope = { workspace: lookup.workspace, project: project.id };
		const { documents, total, refused } = await listOf(this.#reading, scope, pages);
		if (refused !== undefined) return refused;
		// Every type that Loam knows, for their names; with no documents, only those that the project takes.
		const types = await kernel.call<{ types: DocumentTypeV1[] }>(
			'document-type-list',
			total > 0 ? { all: true } : {},
			{ scope }
		);
		if (!types.data) return types.error?.code ?? '';
		const known = new Map(types.data.types.map((type) => [type.id, type]));
		const rows = new Map<string, Row>();
		for (const { id, title, type: of, scope, source, updatedAt } of documents) {
			// The type, or the kind that a connected app gives it, as in the panel (D271).
			const type = known.get(of);
			const kind = type?.templates.find((one) => one.id === source?.kind);
			rows.set(id, {
				title,
				href: resourceLinkUrl({ kind: 'document', document: id, scope }, base, lookup),
				icon: kind?.icon ?? type?.icon ?? 'system/document',
				type: (kind ?? type)?.title,
				updatedAt,
			});
		}
		return { rows, total, types: known.size };
	}

	/** Show `rows`. A document that is shown already keeps its elements, and so its focus and a press under way. */
	#place(rows: Map<string, Row>): void {
		for (const [id, row] of this.#rows) if (!rows.has(id)) row.remove();
		const before = this.#rows;
		this.#rows = new Map();
		let next = this.#list.firstElementChild;
		for (const [id, { title, href, icon, type, updatedAt }] of rows) {
			const row =
				before.get(id) ??
				el(
					'li',
					{},
					el('violet-icon', {}),
					el('a', { dir: 'auto' }),
					el('time', { class: 'muted' })
				);
			const [sign, link, date] = row.children as unknown as [Element, Element, Element];
			// The icon says the type.
			say(sign, { icon, label: type, decorative: type === undefined ? '' : undefined });
			say(link, { href }, title);
			say(date, { datetime: isoOf(updatedAt) }, dateOf(updatedAt));
			if (row === next) next = row.nextElementSibling;
			else this.#list.insertBefore(row, next);
			this.#rows.set(id, row);
		}
	}

	/** The line under the list and its button; none without `text`. What it says already is not said again. */
	#say(text = ''): void {
		this.#more.hidden = !text;
		if (this.#said.textContent === text) return;
		const failed = this.#failed;
		const said = el('p', failed ? { class: 'failure', role: 'alert' } : { class: 'muted' }, text);
		this.#said.replaceWith(said);
		this.#said = said;
		this.#button.textContent = failed ? 'Try again' : 'Show more';
	}
}

/** The card, the one `before` if there is one; none where there is nothing to say. */
export async function documentsCard(
	reading: Reading,
	before: DocumentsCard | null
): Promise<DocumentsCard | null> {
	const card = before ?? new DocumentsCard(reading);
	return (await card.read(reading)) ? card : null;
}
