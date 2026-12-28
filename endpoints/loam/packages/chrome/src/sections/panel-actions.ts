/**
 * @fileoverview What the project panel does (documents specification, 8.1; #6078), loaded when something is first asked of
 * it: what a row's menu chose, a new folder, and a document dropped. What needs an answer asks in one modal `dialog` of the
 * panel's own, made once: Rename takes a document or a folder, `Put in a folder` a document, `Remove folder` one that holds
 * something, and Links lists a document's by `document-link-list` with the person's client, so a link across projects shows
 * to someone who may enter both. Every title is text (D8).
 *
 * Afterwards focus is on the row that was acted on; where that no longer shows, on the folder it went to, else on the
 * nearest row (`Asked.near`, `focusNear`), and where the person has put focus meanwhile, in the list too, it stays.
 *
 * What was asked is the person's and the project's, whatever the page shows by then: `Asked.kernel` calls as that person and
 * in that project, and is refused once they have left. So what needs no answer is done, and a refusal said in a toast. What
 * the panel itself says and focuses is for its own project alone: `scope` is another object once it shows another, or goes.
 * A dialog takes focus, so it does not open once the person has gone on to something else, or asked for something newer, while
 * what it needs was read (`goesOn`), and one that was cancelled goes no further.
 */

import { css, Updates } from '@lushly-dev/fast-element';
import type { LoamKernel, ProjectPartV1, ProjectV1 } from '@lushly-dev/loam-kernel';
import type { CommandResult, DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { trapTab } from '../elements/focus.js';
import { deepFocus, holdsFocus } from '../elements/whose-focus.js';
import { comesBack, isKept } from './connected-can.js';
import type { Held, Listed, LoamDocumentsSidebar, Shown } from './documents-sidebar.js';
import { dateOf, el } from './dom.js';
import { whileWaiting } from './late-answer.js';
import { inToast } from './move-words.js';
import { notDone, whyWords } from './why-words.js';

/** `scope/project-parts.ts`'s limit of a folder's name. */
const FOLDER_MOST = 80;
const TITLE_MOST = 200;
const DAY_MS = 86_400_000;

const dialogStyles = css`
	dialog {
		box-sizing: border-box;
		inline-size: min(92vw, calc(var(--violet-shell-size-main-min) * 1.4));
		max-block-size: 80dvh;
		padding: var(--violet-space-layout-panel);
		border: 1px solid transparent;
		border-radius: var(--violet-radius-floating);
		background: var(--violet-color-surface-floating);
		box-shadow: var(--violet-shadow-floating);
		color: var(--violet-color-text-primary);
	}
	dialog::backdrop {
		background: color-mix(in srgb, var(--violet-color-surface-page) 60%, transparent);
	}
	form {
		display: grid;
		gap: var(--violet-space-stack-group);
	}
	.actions {
		justify-content: end;
	}
	@media (forced-colors: active) {
		dialog {
			border-color: CanvasText;
			background: Canvas;
			color: CanvasText;
		}
	}
`;

type Folder = Pick<ProjectPartV1, 'id' | 'title'>;

interface Asked extends Held {
	panel: LoamDocumentsSidebar;
	kernel: Pick<LoamKernel, 'call'>;
	/** The same person's, for what the page shows them wherever they are. */
	call: LoamKernel['call'];
	/** Whether a dialog may still open for it. */
	goesOn(): boolean;
}

interface Opened {
	dialog: HTMLDialogElement;
	/** Whether it is still the one that shows: the next asked takes its place. */
	live(): boolean;
	fail(text: string): void;
}

/** Why it was refused, and what to do about it. */
const said = ({ error }: CommandResult<unknown>): string => whyWords(error);

/**
 * Focus the first of the rows that shows, once the panel has drawn what changed. Focus stays where it is once the person has
 * pressed a key or a button since they asked, unless it was lost with what had it.
 */
async function focusNear({ panel, scope, near, goesOn }: Asked): Promise<void> {
	await Updates.next();
	if (scope !== panel.scope || (!goesOn() && deepFocus(panel.ownerDocument))) return;
	if (await panel.tree.focusFirst(near)) return;
	if (scope === panel.scope) panel.shadowRoot?.querySelector<HTMLElement>('.new > button')?.focus();
}

const FIELD = 'input:not([hidden] *), select';

/**
 * Open the panel's dialog on `body`, unless the person has gone on to something else. `save` answers why it was refused, or
 * null, and then the dialog closes. It is told whether the dialog is still `live`, for what it does in several steps.
 */
function open(
	asked: Asked,
	title: string,
	body: readonly HTMLElement[],
	save?: { label: string; run(live: () => boolean): Promise<string | null> }
): Opened | null {
	const { panel } = asked;
	if (!asked.goesOn()) return null;
	const root = panel.shadowRoot as ShadowRoot;
	// Once: the same styles again are the same sheet.
	panel.$fastController.addStyles(dialogStyles);
	const dialog = (root.querySelector('dialog') ??
		root.appendChild(el('dialog', { 'aria-labelledby': 'dialog-heading' }))) as HTMLDialogElement;
	if (dialog.open) dialog.close();
	const alert = el('p', { class: 'failure', role: 'alert' });
	const form = el('form', {}, el('h2', { id: 'dialog-heading' }, title), ...body, alert);
	const live = () => form.isConnected && dialog.open;
	const button = (text: string, attributes: Record<string, string>) =>
		el('button', { class: 'button', type: 'button', ...attributes }, text);
	const cancel = button(save ? 'Cancel' : 'Close', {});
	cancel.addEventListener('click', () => dialog.close());
	form.append(
		el(
			'div',
			{ class: 'actions' },
			...(save ? [button(save.label, { type: 'submit', class: 'button primary' })] : []),
			cancel
		)
	);
	let saving = false;
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		if (!save || saving) return;
		saving = true;
		alert.textContent = '';
		const refused = await save.run(live);
		saving = false;
		if (!live()) {
			// Closed as they left the project, and not by them: what came of it is said where they are.
			if (refused && asked.scope !== panel.scope) toast(asked, title, refused);
			return;
		}
		if (refused === null) return dialog.close();
		// Said at once in the dialog's alert, and focus goes back to the field to correct it (A-S2): the one that is wrong.
		alert.textContent = refused;
		const wrong = form.querySelector<HTMLElement>('[aria-invalid="true"]:not([hidden] *)');
		(wrong ?? form.querySelector<HTMLElement>(FIELD))?.focus();
	});
	dialog.replaceChildren(form);
	// Tab stays in the dialog; Enter is the form's own, so it submits from the field and presses a button.
	dialog.onkeydown = (event) => trapTab(event, dialog);
	dialog.onclose = () => {
		// A later one may show already: the event comes after the close.
		if (dialog.open) return;
		dialog.replaceChildren();
		dialog.removeAttribute('aria-describedby');
		// The browser gives focus back to what had it before, as New: from there it is the dialog's to give. Anywhere else the
		// person has put it since, as in a row's menu.
		const { tree } = panel.tree;
		const back = deepFocus(tree.ownerDocument);
		if (asked.scope === panel.scope && back === before && !holdsFocus(tree)) back?.blur();
		void focusNear(asked);
	};
	const before = deepFocus(dialog.ownerDocument);
	dialog.showModal();
	(form.querySelector<HTMLElement>(FIELD) ?? cancel).focus();
	return {
		dialog,
		live,
		fail: (text) => {
			alert.textContent = text;
		},
	};
}

/** A field with its name and what it takes. */
function field(
	name: string,
	most: number,
	value = ''
): { label: HTMLElement; input: HTMLInputElement } {
	const input = el('input', {
		class: 'field',
		required: '',
		maxlength: String(most),
		autocomplete: 'off',
		'aria-describedby': 'title-help',
	}) as HTMLInputElement;
	input.value = value;
	return {
		input,
		// The help is beside the label, so the field's name is its own.
		label: el(
			'div',
			{},
			el('label', {}, name, input),
			el('span', { id: 'title-help', class: 'muted' }, `1 to ${most} characters.`)
		),
	};
}

async function rename(asked: Asked): Promise<void> {
	const { shown, kernel, scope } = asked;
	if (!shown || shown.kind === 'more') return;
	const doc = shown.kind === 'doc';
	const { id, title } = doc ? shown.record : shown.folder;
	const { label, input } = field(doc ? 'Title' : 'Name', doc ? TITLE_MOST : FOLDER_MOST, title);
	open(asked, `Rename ${title}`, [label], {
		label: 'Save',
		async run() {
			const result = doc
				? await kernel.call('document-rename', { document: id, title: input.value })
				: await kernel.call('project-update', {
						project: scope?.project,
						parts: [{ id, title: input.value }],
					});
			input.setAttribute('aria-invalid', String(!result.success));
			return result.success
				? null
				: `The ${doc ? 'title' : 'name'} was not changed: ${said(result)}`;
		},
	});
}

/** A new folder's name, and what makes it: the folder, or why it was not made. */
function making({ kernel, scope }: Asked) {
	const { label, input } = field('Name', FOLDER_MOST);
	return {
		label,
		async make(): Promise<ProjectPartV1 | string> {
			const result = await kernel.call<ProjectV1>('project-update', {
				project: scope?.project,
				parts: [{ title: input.value, onPage: false }],
			});
			// A new one is last.
			const made = result.data?.parts?.at(-1);
			input.setAttribute('aria-invalid', String(!made));
			return made ?? `The folder was not made: ${said(result)}`;
		},
	};
}

async function folder(asked: Asked): Promise<void> {
	const { label, make } = making(asked);
	open(asked, 'New folder', [label], {
		label: 'Make folder',
		async run(live) {
			const made = await make();
			if (typeof made === 'string') return made;
			asked.near.unshift(`folder:${made.id}`);
			if (live()) await reveal(asked);
			tell(asked, `Made the folder ${made.title}`);
			return null;
		},
	});
}

async function putIn(asked: Asked): Promise<void> {
	const { shown, panel } = asked;
	/** With one made here. */
	const folders: Folder[] = [...panel.folders];
	if (shown?.kind !== 'doc') return;
	const { record } = shown;
	const NEW = '+';
	/** Two may have one name: then the later has its number, in the order the list shows them. */
	const optionOf = ({ id, title }: Folder, at: number) => {
		const same = folders.slice(0, at).filter((other) => other.title === title).length;
		return el('option', { value: id }, same ? `${title} (${same + 1})` : title);
	};
	const select = el(
		'select',
		{ class: 'field' },
		el('option', { value: '' }, 'No folder'),
		...folders.map(optionOf),
		el('option', { value: NEW }, 'A new folder')
	) as HTMLSelectElement;
	const { label, make } = making(asked);
	const input = label.querySelector('input') as HTMLInputElement;
	const named = () => {
		label.hidden = select.value !== NEW;
		// One that is not asked for is not required either.
		input.disabled = label.hidden;
	};
	// With no folder yet, the first is made here.
	const own = () => {
		select.value = record.part ?? '';
		if (select.selectedIndex < 0) select.value = '';
	};
	own();
	if (folders.length === 0) select.value = NEW;
	named();
	select.addEventListener('change', named);
	open(asked, `Put ${record.title} in a folder`, [el('label', {}, 'Folder', select), label], {
		label: 'Save',
		async run(live) {
			let into: Folder | null = folders.find(({ id }) => id === select.value) ?? null;
			if (select.value === NEW) {
				const made = await make();
				if (typeof made === 'string') return made;
				if (!live()) {
					// Closed meanwhile: it is there, and nothing goes in it.
					const words = `Made the folder ${made.title}. ${record.title} was not put in it`;
					tell(asked, words);
					return words;
				}
				into = made;
				// It is there now, whether or not the document goes in: saving again uses it.
				folders.push(made);
				select.lastElementChild?.before(optionOf(made, folders.length - 1));
				select.value = made.id;
				named();
			}
			const refused = await put(asked, record, into);
			if (refused === null) return null;
			// One that somebody has removed is no choice any more; until the person makes another, it stays where it is.
			for (const option of [...select.options].slice(1, -1))
				if (!panel.folders.some(({ id }) => id === option.value)) option.remove();
			if (into && select.value !== into.id) own();
			return `It was not moved: ${refused}`;
		},
	});
	if (!label.hidden) input.focus();
}

/** Asks first: it takes everybody's documents out of the folder, and the shell has no undo. An empty one just goes. */
async function remove(asked: Asked): Promise<void> {
	const { shown, kernel, scope } = asked;
	if (shown?.kind !== 'folder') return;
	const { id, title } = shown.folder;
	const run = async () => {
		const result = await kernel.call('project-update', {
			project: scope?.project,
			parts: [{ id, remove: true }],
		});
		if (!result.success) return said(result);
		tell(asked, `Removed the folder ${title}`);
		return null;
	};
	// All it holds, of which the list shows the active ones alone.
	const held = await Promise.all(
		['active', 'archived', 'trashed'].map((status) =>
			kernel.call<Listed>('document-list', { part: id, status, limit: 1 })
		)
	);
	const [active = 0, ...others] = held.map(({ data }) => data?.total ?? Number.NaN);
	const hidden = others.reduce((sum, each) => sum + each, 0);
	const total = active + hidden;
	if (total === 0) {
		const refused = await run();
		return refused ? toast(asked, title, refused) : undefined;
	}
	const its =
		total === 1 ? 'one document stays' : total ? `${total} documents stay` : 'documents stay';
	const unseen = !hidden
		? ''
		: total === 1
			? ' It is archived or in Trash.'
			: ` ${hidden === total ? 'All' : hidden} of them ${hidden === 1 ? 'is' : 'are'} archived or in Trash.`;
	const text = `Remove the folder ${title}? Its ${its} in the project.${unseen}`;
	const opened = open(asked, 'Remove folder', [el('p', { id: 'dialog-text' }, text)], {
		label: 'Remove folder',
		async run() {
			const refused = await run();
			return refused && `It was not removed: ${refused}`;
		},
	});
	opened?.dialog.setAttribute('aria-describedby', 'dialog-text');
}

interface LinkRow {
	document: { title: string; status: string };
}

/** That document's links, out and in. */
async function links(asked: Asked): Promise<void> {
	const { shown, kernel } = asked;
	if (shown?.kind !== 'doc') return;
	const { id, title } = shown.record;
	const table = el('table', { 'aria-labelledby': 'dialog-heading' });
	const opened = open(asked, `Links of ${title}`, [table]);
	if (!opened) return;
	const { live, fail } = opened;
	const { data, error } = await kernel.call<{ out: LinkRow[]; in: LinkRow[] }>(
		'document-link-list',
		{ document: id }
	);
	if (!live()) return;
	if (!data) return fail(`Its links could not be read: ${said({ success: false, error })}`);
	const rows = [
		...data.out.map((row) => ['To', row] as const),
		...data.in.map((row) => ['From', row] as const),
	];
	table.replaceChildren(
		el(
			'thead',
			{},
			el(
				'tr',
				{},
				...['Direction', 'Document', 'Status'].map((column) => el('th', { scope: 'col' }, column))
			)
		),
		el(
			'tbody',
			{},
			...(rows.length === 0
				? [el('tr', {}, el('td', { colspan: '3' }, 'No links yet'))]
				: rows.map(([direction, { document }]) =>
						el(
							'tr',
							{},
							el('td', {}, direction),
							el('td', { dir: 'auto' }, document.title),
							el('td', {}, document.status === 'trashed' ? 'In trash' : 'Active')
						)
					))
		)
	);
}

const asks = { rename, folder, put: putIn, remove, links };

/** Put the document in the folder, or in none, and open that, so the row is still in sight; or answer why it is not. */
async function put(
	asked: Asked,
	{ id: document }: DocumentRecordV1,
	folder: Folder | null
): Promise<string | null> {
	const { panel, kernel, scope } = asked;
	const result = await kernel.call<DocumentRecordV1>('document-update', {
		document,
		part: folder?.id ?? null,
	});
	const { data } = result;
	if (!data) {
		// So the folders there are now are the ones to choose from.
		await panel.read();
		return result.error?.code === 'PROJECT_PART_NOT_FOUND'
			? 'Somebody has removed that folder. Choose another.'
			: said(result);
	}
	if (scope !== panel.scope) return null;
	if (folder) {
		panel.tree.expanded.add(`folder:${folder.id}`);
		if (!panel.query) panel.keepOpen(folder.id, true);
	}
	await panel.read();
	const { shown } = panel.hold(`doc:${document}`);
	// A later choice, or somebody else, has put it in another by now.
	if (shown?.kind === 'doc' && (shown.record.part ?? undefined) !== folder?.id) return null;
	// Its own row may be further down than the list shows, or not what is looked for: then focus goes to the folder.
	panel.tree.went.set(asked.id, `folder:${folder?.id}`);
	const { title } = data;
	// By its name now, which somebody may have changed.
	const into = panel.folders.find(({ id }) => id === folder?.id) ?? folder;
	tell(asked, into ? `Put ${title} in ${into.title}` : `Took ${title} out of its folder`);
	return null;
}

/** Show the row of a folder just made, whatever the filter was. */
async function reveal({ panel, scope }: Asked): Promise<void> {
	if (scope !== panel.scope) return;
	const filter = panel.shadowRoot?.querySelector('input');
	if (filter) filter.value = '';
	panel.query = '';
	await panel.read();
}

/** Say in the panel what was done, while it still shows that project. */
function tell({ panel, scope }: Asked, text: string): void {
	if (scope === panel.scope) void panel.say(text);
}

/**
 * What the filter shows of `all`, the documents whose names have the words: each in its folder's list, or in the one of
 * those in none, `''`. `named` are the folders whose own names have them, which show all they hold.
 */
export async function found(
	kernel: LoamKernel,
	query: string,
	folders: ProjectPartV1[],
	all: Listed
): Promise<{ lists: Map<string, Listed>; shown: ProjectPartV1[]; named: Set<string> }> {
	const has = new Set(folders.map(({ id }) => id));
	const words = query.toLowerCase();
	const named = new Set(
		folders.filter(({ title }) => title.toLowerCase().includes(words)).map(({ id }) => id)
	);
	const rest: Listed = { documents: [], total: 0 };
	const lists = new Map([['', rest]]);
	for (const record of all.documents) {
		const of = record.part && has.has(record.part) ? record.part : '';
		const list = lists.get(of) ?? { documents: [], total: 0 };
		list.documents.push(record);
		list.total += 1;
		lists.set(of, list);
	}
	// What was not read yet is told of at the end of the list, but for what a folder in `named` tells of itself.
	const unread = all.total - all.documents.length;
	if (unread > 0) {
		const theirs = await Promise.all(
			[...named].map(async (part) => {
				const { data } = await kernel.call<Listed>('document-list', { part, query, limit: 1 });
				return (data?.total ?? 0) - (lists.get(part)?.total ?? 0);
			})
		);
		rest.total += theirs.reduce((left, each) => left - each, unread);
	}
	return { lists, named, shown: folders.filter(({ id }) => lists.has(id) || named.has(id)) };
}

/** What says until when a document in the trash is kept, or that it has gone for good. */
export async function keptOf(kernel: LoamKernel): Promise<(record: DocumentRecordV1) => string> {
	const [{ data }, apps] = await Promise.all([
		kernel.call<{ trashDays?: number }>('workspace-get'),
		kernel.call<{ apps: Array<{ instance: string; title: string }> }>('app-list'),
	]);
	return (record) => {
		const { trashedAt, updatedAt, instance } = record;
		if (!comesBack(record)) {
			const app = apps.data?.apps.find((each) => each.instance === instance)?.title;
			return `Deleted in ${app ?? instance}. Loam can't bring it back.`;
		}
		const at = trashedAt ?? updatedAt;
		return `Trashed ${dateOf(at)}, kept until ${dateOf(at + (data?.trashDays ?? 30) * DAY_MS)}`;
	};
}

/** The cells of a row in the trash on the Documents page: how long it is kept, by `keptOf`, and what `restore` is for. */
export const trashCells =
	(keptOf: (record: DocumentRecordV1) => string) =>
	(record: DocumentRecordV1, restore: () => void): HTMLElement[] => {
		const button = el(
			'button',
			{
				type: 'button',
				class: 'button',
				'data-document': record.id,
				'aria-label': `Restore ${record.title}`,
			},
			'Restore'
		);
		button.addEventListener('click', restore);
		return [el('td', {}, keptOf(record)), el('td', {}, ...(comesBack(record) ? [button] : []))];
	};

/** Bring `record` out of the trash, which a connected app may have to do, and what to say of it. */
export async function restore(
	call: LoamKernel['call'],
	{ id: document, title, scope, source }: DocumentRecordV1
): Promise<{ success: boolean; words: string }> {
	const work = call<DocumentRecordV1>('document-restore', { document }, { scope });
	const { data, error } = await (source
		? whileWaiting(
				call,
				inToast((name) => `Restoring ${name(title)}`),
				work
			)
		: work);
	return data
		? { success: true, words: `${data.title} restored` }
		: { success: false, words: notDone(`${title} was not restored`, error) };
}

/** Say `why` something asked of `title` was refused, where nothing is open to say it. A long title is cut, not the reason. */
const toast = (by: Pick<LoamKernel, 'call'>, title: string, why: string): void =>
	fail(
		by,
		inToast((name) => `${name(title)}: ${why}`)
	);

const fail = ({ call }: Pick<LoamKernel, 'call'>, words: string): void =>
	void call('toast-show', { tone: 'danger', durationMs: 30_000, message: words.slice(0, 200) });

/** Say why `result` could not be done to `title`. */
export const refused = (
	by: Pick<LoamKernel, 'call'>,
	title: string,
	result: CommandResult<unknown>
): void => toast(by, title, said(result));

/** Do what was asked of the row `held`; `into` is the folder a document was dropped on. */
export async function act(
	panel: LoamDocumentsSidebar,
	held: Held,
	action: string,
	into: Shown | undefined,
	goesOn: () => boolean,
	call: LoamKernel['call']
): Promise<void> {
	const { shown, scope } = held;
	if (!scope) return;
	const kernel: Asked['kernel'] = { call: (name, input) => call(name, input, { scope }) };
	// Its app changes it: `change-document.ts` has it do that, from wherever that is offered (D271).
	if (shown?.kind === 'doc' && isKept(shown.record) && /^(rename|trash|delete)$/.test(action)) {
		const { id: document } = shown.record;
		panel.$emit('loam-change-document', { document, change: action, call, goesOn });
		return;
	}
	const asked: Asked = { ...held, near: [...held.near], panel, kernel, call, goesOn };
	if (action in asks) return asks[action as keyof typeof asks](asked);
	if (shown?.kind === 'folder') {
		const { id: part, title } = shown.folder;
		const onPage = action === 'page';
		const result = await kernel.call<ProjectV1>('project-update', {
			project: scope?.project,
			parts: [{ id: part, onPage }],
		});
		if (!result.success) return toast(asked, title, said(result));
		const name = result.data?.parts?.find(({ id }) => id === part)?.title ?? title;
		return tell(
			asked,
			onPage
				? `${name} shows on the project’s page`
				: `Took ${name} off the project’s page. It is still a folder here`
		);
	}
	if (shown?.kind !== 'doc') return;
	const { record } = shown;
	const { id: document, title } = record;
	if (action === 'drop') {
		const result = await put(asked, record, into?.kind === 'folder' ? into.folder : null);
		return result === null ? focusNear(asked) : toast(asked, title, result);
	}
	// It would take them back from wherever they are.
	if (action === 'beside' && scope !== panel.scope) return;
	if (action === 'restore') {
		const { success, words } = await restore(call, record);
		return success ? tell(asked, words) : fail(asked, words);
	}
	const result = await (action === 'beside'
		? call('document-open', { document, group: 'beside', preview: false })
		: kernel.call<DocumentRecordV1>('document-trash', { document }));
	if (!result.success) toast(asked, title, said(result));
	else if (action !== 'beside')
		tell(asked, `${(result.data as DocumentRecordV1).title} moved to Trash`);
}
