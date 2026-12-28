/**
 * @fileoverview `loam-change-document` (documents specification, 8.1; D271), in a chunk of its own: renaming, trashing or
 * deleting a document that a connected app keeps. Any menu asks for it with the event of that name, whose detail is
 * `{ document, change }`, with `call`, the person's who asked, and `goesOn`, whether it may still take focus;
 * `apps/surfaces.ts` loads this. A new title and a delete are asked for in a dialog; a trash is done at once.
 *
 * The app does the work, and may take a minute or never say. So the dialog says what it waits for, and may be closed
 * meanwhile: then a toast says what came of it, to the person who asked alone.
 */

import { css, FASTElement, html, observable, Updates } from '@lushly-dev/fast-element';
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import type { CommandResult, DocumentRecordV1, ScopeV1 } from '@lushly-dev/loam-sdk';
import { actionButton } from '../apps/action-styles.js';
import { trapTab } from '../elements/focus.js';
import type { LoamShell } from '../elements/shell.js';
import { deepFocus } from '../elements/whose-focus.js';
import type { ChangeV1 } from './connected-can.js';
import { dialogStyles, focusBack, type Places, placesFrom } from './document-dialog.js';
import { resetsProjectAccess } from './dom.js';
import { SOON_MS, whileWaiting } from './late-answer.js';
import { inToast } from './move-words.js';
import { notDone, whyWords } from './why-words.js';

const TITLE_MOST = 200;
const TOAST_MS = 30_000;

type Call = LoamKernel['call'];
type Changed = CommandResult<DocumentRecordV1>;

const template = html<LoamChangeDocument>`
	<dialog
		aria-labelledby="heading"
		aria-describedby="${(x) => (x.renames ? null : 'text')}"
		@keydown="${(x, c) => {
			trapTab(c.event as KeyboardEvent, x.dialog);
			return true;
		}}"
		@close="${(x) => x.closed()}"
	>
		<h2 id="heading" dir="auto">${(x) => (x.renames ? `Rename ${x.heading}` : `Delete ${x.heading}?`)}</h2>
		<form id="change" @submit="${(x, c) => x.submit(c.event)}">
			<p id="text" ?hidden="${(x) => x.renames}">${(x) => x.text}</p>
			<div ?hidden="${(x) => !x.renames}">
				<label
					>Title
					<input
						type="text"
						?required="${(x) => x.renames}"
						maxlength="${TITLE_MOST}"
						autocomplete="off"
						aria-describedby="help"
						aria-invalid="${(x) => String(x.renames && x.failure !== '')}"
				/></label>
				<p id="help" class="help">1 to ${TITLE_MOST} characters.</p>
			</div>
		</form>
		<p class="help" role="status">${(x) => x.waiting}</p>
		<p class="failure" role="alert">${(x) => x.failure}</p>
		<div class="actions">
			<button
				type="submit"
				form="change"
				class="${(x) => `action ${x.renames ? 'primary' : 'danger'}`}"
				aria-disabled="${(x) => (x.waiting ? 'true' : null)}"
			>
				${(x) => (x.renames ? 'Save' : 'Delete')}
			</button>
			<button type="button" class="action" data-cancel @click="${(x) => x.close()}">
				${(x) => (x.waiting ? 'Close' : 'Cancel')}
			</button>
		</div>
	</dialog>
`;

const styles = css`
	.help {
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
	}
	/* There before it says anything, or a screen reader does not hear it: with no room of its own until then. */
	p[role='status']:empty {
		display: block !important;
		margin-block-end: calc(-1 * var(--violet-space-stack-group));
	}
	@media (forced-colors: active) {
		.help {
			color: CanvasText;
		}
	}
`;

/** What a toast says of `change`, done or not, once nothing else is there to say it. */
function toldOf(change: ChangeV1, app: string, title: string, result: Changed): string {
	const { data, error } = result;
	return inToast((name) => {
		const its = name(title);
		if (data)
			return change === 'rename'
				? `Renamed to ${name(data.title)}`
				: change === 'trash'
					? `${its} moved to Trash`
					: `${name(app)} deleted ${its}`;
		const was = { rename: 'renamed', trash: 'moved to Trash', delete: 'deleted' }[change];
		return notDone(`${its} was not ${was}`, error);
	}).slice(0, 200);
}

const tell = (call: Call, message: string, result: Changed) =>
	void call('toast-show', {
		message,
		tone: result.success ? 'success' : 'danger',
		...(result.success ? {} : { durationMs: TOAST_MS }),
	});

/** Its row or its tab goes a little after it does: focus lost with them goes to what is beside them. */
async function settle(shell: LoamShell, places: Places): Promise<void> {
	const view = shell.ownerDocument.defaultView ?? window;
	for (let frame = 0; frame < 30 && shell.isConnected; frame++) {
		if (!deepFocus(shell.ownerDocument)) return focusBack(shell, places);
		await new Promise((resolve) => view.requestAnimationFrame(resolve));
	}
}

export class LoamChangeDocument extends FASTElement {
	/** The document's title, as the dialog opened. */
	declare heading: string;
	declare renames: boolean;
	declare text: string;
	declare waiting: string;
	declare failure: string;
	shell!: LoamShell;
	call!: Call;
	app = '';
	/** Have the app do it, with the title that was given. */
	run!: (title?: string) => Promise<Changed>;
	#places: Places = [];
	#busy = false;
	#shown = false;
	#closed = false;
	#off?: () => void;

	constructor() {
		super();
		this.heading = this.text = this.waiting = this.failure = '';
		this.renames = false;
	}

	get dialog(): HTMLDialogElement {
		return this.shadowRoot?.querySelector('dialog') as HTMLDialogElement;
	}
	get #field(): HTMLInputElement {
		return this.shadowRoot?.querySelector('input') as HTMLInputElement;
	}
	get isClosed(): boolean {
		return this.#closed;
	}

	override disconnectedCallback(): void {
		this.#off?.();
		super.disconnectedCallback();
	}

	/** Close once the project or the person it is asked in has gone: from before the first read, so none is missed. */
	watch(): void {
		this.#off = this.shell.kernel?.subscribe((event) => {
			if (event.scopeChanged || resetsProjectAccess(event)) this.close();
		});
	}

	open(): void {
		this.#places = placesFrom(this.shell);
		this.#field.value = this.heading;
		this.#shown = true;
		this.dialog.showModal();
		// What cannot be undone is not one key away.
		if (this.renames) this.#field.focus();
		else this.shadowRoot?.querySelector<HTMLElement>('[data-cancel]')?.focus();
	}

	submit(event: Event): void {
		event.preventDefault();
		void this.#submit();
	}

	async #submit(): Promise<void> {
		if (this.#busy || this.#closed) return;
		this.#busy = true;
		// Emptied first, so the same words again are a change.
		this.failure = '';
		const { shell, call, renames, app } = this;
		const slow = setTimeout(() => {
			this.waiting = `Waiting for ${app}`;
		}, SOON_MS);
		const result = await this.run(renames ? this.#field.value : undefined);
		clearTimeout(slow);
		this.waiting = '';
		this.#busy = false;
		const closed = this.#closed;
		if (result.success) this.close();
		// A new title shows where it is; that it was deleted, or anything once they have closed this, is told.
		if (closed || (result.success && !renames))
			tell(call, toldOf(renames ? 'rename' : 'delete', app, this.heading, result), result);
		if (closed) return;
		if (result.success) return settle(shell, this.#places);
		this.failure = renames
			? notDone('The title was not changed', result.error)
			: notDone('It was not deleted', result.error);
		await Updates.next();
		if (!this.#closed && renames) this.#field.focus();
	}

	close(): void {
		this.shadowRoot?.querySelector('dialog')?.close();
		this.closed();
	}

	/** Focus goes back to what had it, else to the next place that is still there. */
	closed(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#off?.();
		this.remove();
		// Never shown, it took no focus.
		if (this.#shown) focusBack(this.shell, this.#places);
	}
}
for (const name of ['heading', 'renames', 'text', 'waiting', 'failure'])
	observable(LoamChangeDocument.prototype, name);

const NAME = 'loam-change-document';
let defined: Promise<unknown> | undefined;
/** The one asked for last. */
let asked: LoamChangeDocument | undefined;

/** Have the app that keeps `document` change it, as the person `call` is of; `goesOn` says whether a dialog may open. */
export async function openChange(
	shell: LoamShell,
	call: Call,
	document: string,
	change: ChangeV1,
	goesOn: () => boolean = () => true
): Promise<void> {
	const root = shell.shadowRoot;
	if (!root) return;
	defined ??= LoamChangeDocument.define({
		name: NAME,
		template,
		styles: [actionButton, dialogStyles, styles],
	});
	await defined;
	// One that shows is the person's to end. One still on its way gives place to what they pressed last.
	if (asked?.isConnected) return;
	asked?.close();
	const dialog = shell.ownerDocument.createElement(NAME) as LoamChangeDocument;
	Object.assign(dialog, { shell, call });
	if (change !== 'trash') {
		asked = dialog;
		dialog.watch();
	}
	const [read, apps, here] = await Promise.all([
		call<DocumentRecordV1>('document-get', { document }),
		call<{ apps: Array<{ instance: string; title: string }> }>('app-list'),
		call<{ scope: ScopeV1 }>('scope-get'),
	]);
	const record = read.data;
	if (!record) return tell(call, whyWords(read.error), read);
	const { title, scope, instance } = record;
	const app = apps.data?.apps.find((each) => each.instance === instance)?.title ?? instance;
	const run = (name: string, input: object) =>
		call<DocumentRecordV1>(name, { document, ...input }, { scope });
	if (change === 'trash') {
		const places = placesFrom(shell);
		const result = await whileWaiting(
			call,
			inToast((name) => `Waiting for ${name(app)} to move ${name(title)} to Trash`),
			run('document-trash', {})
		);
		tell(call, toldOf(change, app, title, result), result);
		if (result.success) await settle(shell, places);
		return;
	}
	if (dialog.isClosed || !goesOn() || here.data?.scope.project !== scope.project)
		return dialog.close();
	const renames = change === 'rename';
	Object.assign(dialog, {
		app,
		heading: title,
		renames,
		text: `${app} deletes it, and Loam can't bring it back.`,
		run: (next?: string) =>
			renames ? run('document-rename', { title: next }) : run('document-trash', { forever: true }),
	});
	root.append(dialog);
	await Updates.next();
	// The person has gone on to something else while all this was read.
	if (dialog.isClosed || !goesOn()) return dialog.close();
	dialog.open();
}
