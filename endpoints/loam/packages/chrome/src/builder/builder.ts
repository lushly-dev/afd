/**
 * @fileoverview The `builder` chunk (phase 7 specification, 7 and 14.1), loaded when main first shows the builder, at
 * `/<workspace>[/p/<project>]/~/builder[/<artifact>]`: `loam-builder`, the person's app artifacts and the stage of the
 * one the path names. The list, with a form that creates a new app from the title the person types (7.1); the stage,
 * with the draft's state, its check result with each finding's suggestion, and three tabs: the console, which runs a
 * checked revision's commands on its preview copy (7.2, D48), the view, in a renderer frame, when the manifest has one,
 * and the draft's files, read only. "Run with my confirmation" runs `app-preview` as the person, which confirms the
 * preview (3.7); a write ends it, and so does leaving the builder or opening another artifact (7.2).
 *
 * Every read and write is a command: `app-artifact-list`, `app-artifact-get`, `app-draft-read`, `app-create`, `app-check`
 * and `app-preview`, so an agent does the same by calling them. An artifact's text is its author's (3.7): rendered as
 * text by the DOM API, never markup. Native controls on a constructable sheet, tokens only, as the inbox's are, so the
 * chunk shares no module with first paint but what it imports by type (2.4).
 */

import type {
	AppArtifactMetadataV1,
	AppArtifactSummaryV1,
	AppCheckFindingV1,
	AppCheckReportV1,
	AppPort,
	KernelEvent,
	LoamKernel,
	WorkerViewBroker,
} from '@lushly-dev/loam-kernel';
import type { LoamClientV1, ScopeV1 } from '@lushly-dev/loam-sdk';
import { actionButton } from '../apps/action-styles.js';
import type { LoamShell } from '../elements/shell.js';
import { accessChanged } from '../inbox/inbox-words.js';
import type { LoamViewFrame } from '../view/view-frame.js';
import {
	artifactMeta,
	type CheckedManifest,
	checkedManifest,
	checkSummary,
	consoleDetail,
	consoleRows,
	copilotOpening,
	findingWhere,
	fixMessage,
	viewResource,
} from './words.js';

interface Answer<T = unknown> {
	success: boolean;
	data?: T;
	error?: { code?: string; message?: string; suggestion?: string };
}

type Tab = 'console' | 'view' | 'files';

/** An element whose text is always text. */
function el(
	tag: string,
	attributes: Record<string, string> = {},
	...children: Array<Node | string>
): HTMLElement {
	const element = document.createElement(tag);
	for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
	element.append(...children);
	return element;
}

/** A failure in words: its message and what to do, never a code alone. */
const failed = (answer: Answer): string =>
	[answer.error?.message ?? 'That did not work', answer.error?.suggestion]
		.filter(Boolean)
		.join('. ');

const STYLES = `
	:host {
		display: block;
		color: var(--violet-color-text-primary);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	h1,
	h2,
	h3,
	p,
	ul {
		margin: 0;
	}
	h1 {
		font-size: var(--violet-type-heading-page-size);
		line-height: var(--violet-type-heading-page-line);
		font-weight: var(--violet-type-heading-page-weight);
	}
	h2 {
		font-size: var(--violet-type-heading-section-size);
		line-height: var(--violet-type-heading-section-line);
		font-weight: var(--violet-type-heading-section-weight);
		overflow-wrap: anywhere;
	}
	h3 {
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
		color: var(--violet-color-text-secondary);
	}
	.section,
	.list,
	.stage,
	.head,
	.check,
	form {
		display: grid;
		align-content: start;
		gap: var(--violet-space-stack-group);
	}
	.section {
		gap: var(--violet-space-stack-section);
	}
	.columns {
		display: flex;
		flex-wrap: wrap;
		align-items: start;
		gap: var(--violet-space-layout-page);
	}
	.list {
		flex: 1 1 var(--violet-shell-size-sidebar-min);
		max-inline-size: var(--violet-shell-size-sidebar-default);
	}
	.stage {
		flex: 999 1 var(--violet-shell-size-main-min);
		min-inline-size: 0;
	}
	ul {
		display: grid;
		gap: var(--violet-space-stack-tight);
		padding: 0;
		list-style: none;
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--violet-space-inline-tight);
	}
	.meta,
	.empty,
	.where {
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
	}
	.status:empty {
		display: none;
	}
	label {
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
	}
	input {
		min-block-size: var(--violet-size-target-natural);
		padding-inline: var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-field-border);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-field-background);
		color: var(--violet-color-field-text);
		font: inherit;
	}
	.item {
		display: grid;
		inline-size: 100%;
		padding-block: var(--violet-space-stack-tight);
		padding-inline: var(--violet-space-inline-group);
		border: 0;
		border-inline-start: var(--violet-space-inline-hairline) solid transparent;
		border-radius: var(--violet-radius-control);
		background: transparent;
		color: inherit;
		font: inherit;
		text-align: start;
		cursor: pointer;
	}
	.item:hover {
		background: var(--violet-color-surface-subtle);
	}
	.item[aria-current='page'] {
		border-inline-start-color: var(--violet-color-control-selected-foreground);
		background: var(--violet-color-control-selected-background);
		color: var(--violet-color-control-selected-foreground);
	}
	.title {
		overflow-wrap: anywhere;
	}
	/* .action, a held-back Run and their forced colors are the shell's actionButton. */
	.finding {
		display: grid;
		gap: var(--violet-space-inline-hairline);
		padding: var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-border-subtle);
		border-inline-start: var(--violet-space-inline-hairline) solid var(--violet-color-state-warning-border);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
		overflow-wrap: anywhere;
	}
	.finding[data-kind='refusal'] {
		border-inline-start-color: var(--violet-color-state-danger-border);
	}
	.code {
		font-family: var(--violet-font-family-mono);
		font-weight: var(--violet-weight-semibold);
	}
	[role='tablist'] {
		display: flex;
		gap: var(--violet-space-inline-tight);
		border-block-end: 1px solid var(--violet-color-border-subtle);
	}
	[role='tab'] {
		min-block-size: var(--violet-size-target-natural);
		padding-inline: var(--violet-space-inline-group);
		border: 0;
		border-block-end: var(--violet-space-inline-hairline) solid transparent;
		background: transparent;
		color: var(--violet-color-text-secondary);
		font: inherit;
		cursor: pointer;
	}
	[role='tab'][aria-selected='true'] {
		border-block-end-color: var(--violet-color-control-selected-foreground);
		color: var(--violet-color-text-primary);
	}
	.panel {
		display: grid;
		gap: var(--violet-space-stack-group);
		min-block-size: var(--violet-shell-size-panel-default);
	}
	.surface {
		display: block;
		block-size: var(--violet-shell-size-main-min);
	}
	.files {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
	}
	.file[aria-pressed='true'] {
		border-color: var(--violet-color-control-selected-foreground);
		background: var(--violet-color-control-selected-background);
		color: var(--violet-color-control-selected-foreground);
	}
	pre {
		margin: 0;
		padding: var(--violet-space-inline-group);
		overflow: auto;
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
		font-family: var(--violet-font-family-mono);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.action:focus-visible,
	.item:focus-visible,
	[role='tab']:focus-visible,
	input:focus-visible,
	pre:focus-visible,
	h1:focus-visible,
	h2:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	@media (forced-colors: active) {
		.item[aria-current='page'],
		.file[aria-pressed='true'],
		[role='tab'][aria-selected='true'] {
			border-color: Highlight;
			forced-color-adjust: none;
			background: SelectedItem;
			color: SelectedItemText;
		}
		.finding {
			border-color: CanvasText;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		* {
			transition: none;
		}
	}
`;

/** `loam-builder` (7.1, 7.2): the person's artifacts, a new app's title, and the stage of the one it shows. */
export class LoamBuilder extends HTMLElement {
	kernel: LoamKernel | null = null;
	/** The shell, whose copilot panel is the builder agent's on the artifact it names in `data-builder` (section 8). */
	shell: LoamShell | null = null;
	/** The scope a preview's view runs its calls in: the person's current one (section 6). */
	scope: ScopeV1 = { workspace: 'personal' };
	/** The shell's resolved theme, for a preview's view (4.6). */
	theme: () => 'light' | 'dark' = () => 'light';
	/** The artifact the path names, or null for the list alone. */
	#artifact: string | null = null;
	#artifacts: AppArtifactSummaryV1[] = [];
	#record: AppArtifactMetadataV1 | null = null;
	#files: Record<string, string> = {};
	#file: string | null = null;
	#tab: Tab = 'console';
	/** The revision this stage ran with the person's confirmation, while its preview is open. */
	#running: number | null = null;
	/** This stage's own `app-preview` is out, so its event is not another's preview replacing this one. */
	#starting = false;
	/** Counts each leaving and change of person, so a Run that resolves after one ends what it opened. */
	#shown = 0;
	/** The artifact the path names is being read: its stage shows nothing of the last one meanwhile. */
	#loading = false;
	/** Why the running preview's console or view did not open, shown in the panel. */
	#note: string | null = null;
	/** Why the draft's files could not be read, shown in the Files tab. */
	#filesNote: string | null = null;
	#reads = 0;
	#unsubscribe: (() => void) | null = null;
	#list: HTMLElement;
	#empty: HTMLElement;
	#status: HTMLElement;
	#stage: HTMLElement;
	/** The stage's heading, state, actions, check and tabs, rendered again on every read. */
	#head: HTMLElement;
	/** The tab panel, kept across renders so the running console or view in it is never detached. */
	#panel: HTMLElement;
	#title: HTMLInputElement;
	/** The console or view element on the stage, rebuilt only when the running preview changes. */
	#surface: HTMLElement | null = null;

	constructor() {
		super();
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(STYLES);
		const root = this.attachShadow({ mode: 'open' });
		// The shell's action buttons, then the section's own rules, which come after them.
		actionButton.addStylesTo(root);
		root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
		this.#title = el('input', {
			id: 'builder-title',
			name: 'title',
			required: '',
			maxlength: '80',
			autocomplete: 'off',
		}) as HTMLInputElement;
		const create = el(
			'form',
			{ 'aria-labelledby': 'builder-new', novalidate: '' },
			el('h2', { id: 'builder-new' }, 'New app'),
			el('label', { for: 'builder-title' }, 'Title'),
			el(
				'div',
				{ class: 'row' },
				this.#title,
				this.#button('Create', () => undefined, true)
			)
		);
		(create.querySelector('button') as HTMLButtonElement).type = 'submit';
		// The form's own Enter and its Create button submit it, never a keydown on whatever has focus.
		create.addEventListener('submit', (event) => {
			event.preventDefault();
			void this.#create();
		});
		this.#list = el('ul', { 'aria-label': 'Your apps' });
		this.#empty = el('p', { class: 'empty' }, 'No apps yet. Give a new one a title to start.');
		this.#status = el('p', { class: 'status', role: 'status' });
		this.#head = el('div', { class: 'head' });
		this.#panel = el('div', { class: 'panel', role: 'tabpanel', id: 'builder-panel' });
		this.#stage = el('div', { class: 'stage' }, this.#head, this.#panel);
		root.append(
			el(
				'section',
				{ class: 'section', 'aria-labelledby': 'builder-heading' },
				el('h1', { id: 'builder-heading', tabindex: '-1' }, 'Builder'),
				this.#status,
				el(
					'div',
					{ class: 'columns' },
					el(
						'nav',
						{ class: 'list', 'aria-label': 'Builder apps' },
						create,
						el('h2', { id: 'builder-apps' }, 'Your apps'),
						this.#empty,
						this.#list
					),
					this.#stage
				)
			)
		);
	}

	connectedCallback(): void {
		this.#unsubscribe ??=
			this.kernel?.subscribe((event: KernelEvent) => {
				// A change of person ends every preview (the kernel's), and nothing read for the last person stays on
				// screen, a title they typed included, while the next person's reads are out.
				if (event.actorChanged === true) {
					this.#shown += 1;
					this.#running = null;
					this.#dropSurface();
					this.#record = null;
					this.#artifacts = [];
					this.#files = {};
					this.#title.value = '';
					this.#title.removeAttribute('aria-invalid');
					this.#say('');
					this.#loading = true;
					this.#render();
					void this.#read();
					return;
				}
				// What the person may enter changed, the inbox's rule: the list and the stage read again, a preview kept.
				if (accessChanged(event)) {
					void this.#read();
					return;
				}
				// Another's `app-preview` (an agent's, which is no mutation) replaces this artifact's preview with one this
				// stage did not confirm, or ends it: the stage lets it go and says so.
				if (event.command === 'app-preview' && event.success && !this.#starting) this.#recheck();
				// An artifact command that changed something, the agent's included: the list and the stage read again.
				if (event.success && event.mutation && event.command.startsWith('app-')) void this.#read();
			}) ?? null;
	}

	disconnectedCallback(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = null;
		this.leave();
		this.#artifact = null;
		this.#bind();
	}

	/** The copilot panel's next message starts the builder session on the artifact shown, or an ordinary one (section 8). */
	#bind(): void {
		const shell = this.shell;
		if (shell && this.#artifact) shell.dataset.builder = this.#artifact;
		else delete shell?.dataset.builder;
	}

	/** "Ask the builder to fix" (7.2): the panel opens, and the builder session is sent the check's findings. */
	async #ask(report: AppCheckReportV1): Promise<void> {
		// The report is this artifact's: once the stage shows another, or none, it goes to no session.
		const artifact = this.#artifact;
		const shell = this.shell;
		await this.kernel?.call('layout-set', copilotOpening(shell?.dataset.layoutClass));
		for (let tries = 0; tries < 100; tries += 1) {
			if (this.#artifact !== artifact) return;
			const panel = shell?.shadowRoot?.querySelector('loam-copilot-panel') as {
				submit?(text: string): Promise<void>;
			} | null;
			if (panel?.submit) return panel.submit(fixMessage(report));
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		// Slow to load, or no model: the panel, once open, says which.
		this.#say('The copilot did not open: ask it in its panel');
	}

	/**
	 * The person left the builder or its artifact (7.2): its preview ends, the agent's as well as the stage's, and with it
	 * the console and view.
	 */
	leave(): void {
		if (this.#artifact !== null) this.kernel?.previewEnd(this.#artifact);
		this.#shown += 1;
		this.#running = null;
		this.#note = null;
		this.#dropSurface();
	}

	/** The running preview is still the one this stage confirmed, or the stage lets it go. */
	#recheck(): void {
		const artifact = this.#artifact;
		if (artifact === null || this.#running === null || !this.kernel) return;
		const answer = this.kernel.previewView(artifact, this.scope);
		const code = answer && 'success' in answer ? answer.error?.code : undefined;
		if (code !== 'APP_NOT_READY' && code !== 'APP_PREVIEW_UNCONFIRMED') return;
		this.#running = null;
		this.#note = null;
		this.#dropSurface();
		this.#say(
			'This preview ended or was opened again without your confirmation. Run it to try it.'
		);
		this.#renderStage();
	}

	focusHeading(): void {
		this.shadowRoot?.querySelector<HTMLElement>('h1')?.focus();
	}

	/** New's App (7.1): focus goes to the title a new app is created with. */
	focusTitle(): void {
		this.#title.focus();
	}

	/** Focus the stage's heading, as opening an artifact does. */
	focusStage(): void {
		this.#head.querySelector<HTMLElement>('h2')?.focus();
	}

	/** Show the list, and the stage of the artifact `path` names, if any. */
	async show(path: string): Promise<void> {
		const artifact = path === '' ? null : path;
		if (artifact !== this.#artifact) {
			this.leave();
			this.#artifact = artifact;
			this.#bind();
			this.#record = null;
			this.#files = {};
			this.#filesNote = null;
			this.#file = null;
			this.#tab = 'console';
			this.#say('');
			// The last artifact's controls go at once, so none acts on the next one before it shows.
			this.#loading = artifact !== null;
			this.#renderStage();
		}
		await this.#read();
	}

	#say(text: string): void {
		this.#status.textContent = text;
	}

	#button(label: string, run: () => unknown, primary = false, trusted = false): HTMLButtonElement {
		const made = el(
			'button',
			{ type: 'button', class: primary ? 'action primary' : 'action' },
			label
		) as HTMLButtonElement;
		// "Run with my confirmation" confirms the preview (3.7): the person's own press alone, never a script's `click()`.
		made.addEventListener('click', (event) => {
			if (!trusted || event.isTrusted) void run();
		});
		return made;
	}

	/** Read the list and the artifact the path names, then render; a later read wins. */
	async #read(): Promise<void> {
		const kernel = this.kernel;
		if (!kernel) return;
		const mine = ++this.#reads;
		const artifact = this.#artifact;
		const [list, got, read] = await Promise.all([
			kernel.call<{ artifacts: AppArtifactSummaryV1[] }>('app-artifact-list', { owner: 'me' }),
			artifact === null
				? undefined
				: kernel.call<{ artifact: AppArtifactMetadataV1 }>('app-artifact-get', { artifact }),
			artifact === null
				? undefined
				: kernel.call<{ revision: number; files: Record<string, string> }>('app-draft-read', {
						artifact,
					}),
		]);
		if (mine !== this.#reads || artifact !== this.#artifact) return;
		this.#loading = false;
		this.#artifacts = list.success ? (list.data?.artifacts ?? []) : [];
		if (!list.success) this.#say(failed(list as Answer));
		if (got && !got.success) this.#say(failed(got as Answer));
		const record = got?.success ? (got.data?.artifact ?? null) : null;
		if (this.#running !== null && record?.revision !== this.#running) {
			this.#running = null;
			this.#note = null;
			this.#dropSurface();
			// A write or a restore moved the draft on: the kernel ended the preview (3.7), and the stage says so.
			if (record) this.#say(`Revision ${record.revision} is the draft now. Run it to try it.`);
			// The artifact could not be read: the stage shows no preview, so none stays open behind it.
			else if (artifact !== null) this.kernel?.previewEnd(artifact);
		}
		this.#record = record;
		this.#files = read?.success ? (read.data?.files ?? {}) : {};
		this.#filesNote = read && !read.success ? failed(read as Answer) : null;
		if (this.#file === null || !(this.#file in this.#files))
			this.#file = Object.keys(this.#files).sort()[0] ?? null;
		this.#render();
	}

	#render(): void {
		this.#renderList();
		this.#renderStage();
	}

	#renderList(): void {
		const focused = this.shadowRoot?.activeElement as HTMLElement | null;
		const refocus = focused?.dataset.id;
		this.#empty.hidden = this.#artifacts.length > 0;
		this.#list.replaceChildren(
			...this.#artifacts.map((artifact) => {
				const item = el(
					'button',
					{ type: 'button', class: 'item', 'data-id': artifact.id },
					el('span', { class: 'title' }, artifact.title),
					el('span', { class: 'meta' }, artifactMeta(artifact))
				);
				if (artifact.id === this.#artifact) item.setAttribute('aria-current', 'page');
				item.addEventListener('click', () => {
					if (artifact.id !== this.#artifact)
						void this.kernel?.call('section-open', { section: 'builder', path: artifact.id });
				});
				return el('li', {}, item);
			})
		);
		if (refocus)
			this.#list.querySelector<HTMLElement>(`[data-id="${CSS.escape(refocus)}"]`)?.focus();
	}

	#renderStage(): void {
		const record = this.#record;
		if (!record) {
			this.#dropSurface();
			this.#panel.hidden = true;
			this.#head.replaceChildren(
				el(
					'p',
					{ class: 'empty' },
					this.#artifact === null
						? 'Choose an app to see its draft, or create one.'
						: this.#loading
							? 'Loading…'
							: 'That app is not in your builder.'
				)
			);
			return;
		}
		const manifest = checkedManifest(record.check);
		const runnable = record.draft === 'checked' && manifest !== null;
		const resource = viewResource(manifest);
		if (this.#tab === 'view' && resource === null) this.#tab = 'console';
		const check = this.#button('Check', () => this.#check());
		check.id = 'builder-do-check';
		const run = this.#button(
			this.#running === record.revision ? 'Run again' : 'Run with my confirmation',
			() => (runnable ? this.#run() : undefined),
			true,
			true
		);
		run.id = 'builder-do-run';
		if (!runnable) {
			run.setAttribute('aria-disabled', 'true');
			run.setAttribute('aria-describedby', 'builder-check-summary');
		}
		// The head is drawn again on every read: focus on one of its controls stays on that control.
		const focused = (this.shadowRoot?.activeElement as HTMLElement | null) ?? null;
		const refocus = focused && this.#head.contains(focused) ? focused.id : '';
		this.#head.replaceChildren(
			el('h2', { id: 'builder-stage', tabindex: '-1' }, record.title),
			el(
				'p',
				{ class: 'meta' },
				`${record.instance} · Revision ${record.revision} · ${artifactMeta(record)}`
			),
			el('div', { class: 'row' }, check, run),
			this.#renderCheck(record),
			this.#renderTabs(resource !== null)
		);
		if (refocus !== '') this.#head.querySelector<HTMLElement>(`#${refocus}`)?.focus();
		this.#panel.hidden = false;
		this.#panel.setAttribute('aria-labelledby', `builder-tab-${this.#tab}`);
		this.#renderPanel(record, manifest);
	}

	#renderCheck(record: AppArtifactMetadataV1): HTMLElement {
		const report = record.check;
		const findings = (kind: 'refusal' | 'warning', rows: AppCheckFindingV1[]) =>
			rows.map((finding) =>
				el(
					'li',
					{ class: 'finding', 'data-kind': kind },
					el(
						'p',
						{},
						el('span', { class: 'code' }, finding.code),
						` · ${kind === 'refusal' ? 'Refusal' : 'Warning'}`
					),
					el('p', {}, finding.message),
					...(finding.suggestion ? [el('p', {}, finding.suggestion)] : []),
					...(findingWhere(finding) ? [el('p', { class: 'where' }, findingWhere(finding))] : [])
				)
			);
		const rows = report
			? [...findings('refusal', report.refusals), ...findings('warning', report.warnings)]
			: [];
		return el(
			'section',
			{ class: 'check', 'aria-labelledby': 'builder-check' },
			el('h3', { id: 'builder-check' }, 'Check'),
			el('p', { id: 'builder-check-summary' }, checkSummary(record)),
			...(rows.length > 0 ? [el('ul', { 'aria-label': 'Findings' }, ...rows)] : []),
			...(report && rows.length > 0 && this.shell?.copilot
				? [this.#button('Ask the builder to fix', () => this.#ask(report))]
				: [])
		);
	}

	#renderTabs(hasView: boolean): HTMLElement {
		const tabs: Array<[Tab, string]> = [
			['console', 'Console'],
			...(hasView ? [['view', 'View'] as [Tab, string]] : []),
			['files', 'Files'],
		];
		const list = el('div', { role: 'tablist', 'aria-label': 'Stage' });
		for (const [id, label] of tabs) {
			const selected = id === this.#tab;
			const tab = el(
				'button',
				{
					type: 'button',
					role: 'tab',
					id: `builder-tab-${id}`,
					'aria-controls': 'builder-panel',
					'aria-selected': String(selected),
					tabindex: selected ? '0' : '-1',
				},
				label
			);
			tab.addEventListener('click', () => this.#select(id));
			list.append(tab);
		}
		// APG's tabs: arrows move between them and select, Home and End go to the ends.
		list.addEventListener('keydown', (event) => {
			const index = tabs.findIndex(([id]) => id === this.#tab);
			const next =
				event.key === 'ArrowRight'
					? (index + 1) % tabs.length
					: event.key === 'ArrowLeft'
						? (index - 1 + tabs.length) % tabs.length
						: event.key === 'Home'
							? 0
							: event.key === 'End'
								? tabs.length - 1
								: -1;
			if (next < 0) return;
			event.preventDefault();
			this.#select((tabs[next] as [Tab, string])[0]);
			this.#head.querySelector<HTMLElement>(`#builder-tab-${this.#tab}`)?.focus();
		});
		return list;
	}

	#select(tab: Tab): void {
		if (tab === this.#tab) return;
		this.#tab = tab;
		this.#note = null;
		this.#renderStage();
		if (this.#running !== null && tab !== 'files' && !this.#surface) void this.#mount();
	}

	/** The selected tab's content: the draft's files, the running console or view, or what running it takes. */
	#renderPanel(record: AppArtifactMetadataV1, manifest: CheckedManifest | null): void {
		const panel = this.#panel;
		// A console or view shows in its own tab alone; leaving that tab closes it, and coming back opens it again.
		if (this.#surface && this.#surface.dataset.tab !== this.#tab) this.#dropSurface();
		if (this.#tab === 'files') {
			const paths = Object.keys(this.#files).sort();
			const choose = el('div', { class: 'files', role: 'group', 'aria-label': 'Files' });
			for (const path of paths) {
				const button = this.#button(path, () => {
					this.#file = path;
					this.#renderPanel(record, manifest);
					panel.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`)?.focus();
				});
				button.classList.add('file');
				button.dataset.path = path;
				button.setAttribute('aria-pressed', String(path === this.#file));
				choose.append(button);
			}
			const file = this.#file;
			panel.replaceChildren(
				el(
					'p',
					{ class: 'meta' },
					'Read only: ask the builder to change a file, or export and import it.'
				),
				choose,
				file === null
					? el('p', { class: 'empty' }, this.#filesNote ?? 'This draft has no files.')
					: el('pre', { tabindex: '0', 'aria-label': file }, this.#files[file] ?? '')
			);
			return;
		}
		if (this.#surface) {
			if (this.#surface.parentNode !== panel) panel.replaceChildren(this.#surface);
			return;
		}
		panel.replaceChildren(
			el(
				'p',
				{ class: 'empty' },
				manifest === null
					? 'A draft runs once its revision passes its check.'
					: this.#running === record.revision
						? (this.#note ?? 'Opening…')
						: this.#tab === 'view'
							? `Run revision ${record.revision} to see its view.`
							: `Run revision ${record.revision} to try its commands here.`
			)
		);
	}

	#dropSurface(): void {
		this.#surface?.remove();
		this.#surface = null;
	}

	async #create(): Promise<void> {
		const kernel = this.kernel;
		const title = this.#title.value.trim();
		if (!kernel) return;
		if (title === '') {
			this.#title.setAttribute('aria-invalid', 'true');
			this.#say('Give the app a title');
			this.#title.focus();
			return;
		}
		this.#title.removeAttribute('aria-invalid');
		const made = (await kernel.call<{ artifact: AppArtifactMetadataV1 }>('app-create', {
			title,
		})) as Answer<{ artifact: AppArtifactMetadataV1 }>;
		if (!made.success || !made.data) {
			this.#say(failed(made));
			return;
		}
		this.#title.value = '';
		this.#say(`Created ${made.data.artifact.title}`);
		const opened = await kernel.call('section-open', {
			section: 'builder',
			path: made.data.artifact.id,
		});
		if (!opened.success) this.#say(failed(opened as Answer));
	}

	async #check(): Promise<void> {
		const kernel = this.kernel;
		const artifact = this.#artifact;
		if (!kernel || artifact === null) return;
		this.#say('Checking…');
		const answer = (await kernel.call<{ report: { ok: boolean } }>('app-check', {
			artifact,
		})) as Answer<{ report: { ok: boolean } }>;
		if (artifact !== this.#artifact) return;
		this.#say(
			!answer.success
				? failed(answer)
				: answer.data?.report.ok
					? 'The check passed'
					: 'The check found refusals; each says how to fix it'
		);
		await this.#read();
	}

	/** `app-preview` as the person, which confirms it (3.7), of the revision the stage shows (section 6). */
	async #run(): Promise<void> {
		const kernel = this.kernel;
		const record = this.#record;
		if (!kernel || !record || record.draft !== 'checked') return;
		const shown = this.#shown;
		this.#starting = true;
		let answer: Answer;
		try {
			answer = (await kernel.call('app-preview', {
				artifact: record.id,
				revision: record.revision,
			})) as Answer;
		} finally {
			this.#starting = false;
		}
		// The person left the builder or this artifact while it opened, even to come back, or another person came: what
		// it opened ends at once (7.2).
		if (shown !== this.#shown || record.id !== this.#artifact || !this.isConnected) {
			if (answer.success) kernel.previewEnd(record.id);
			return;
		}
		if (!answer.success) {
			this.#say(failed(answer));
			await this.#read();
			return;
		}
		this.#running = record.revision;
		this.#note = null;
		this.#dropSurface();
		this.#say(`Running revision ${record.revision}`);
		this.#renderStage();
		// An agent's preview that landed while this one opened, its event passed over, replaced it: let it go.
		this.#recheck();
		if (this.#running === null) return;
		if (this.#tab !== 'files') await this.#mount();
	}

	/** The console, or the view, of the running preview, in the selected tab. */
	async #mount(): Promise<void> {
		const kernel = this.kernel;
		const record = this.#record;
		const manifest = checkedManifest(record?.check ?? null);
		if (!kernel || !record || !manifest || this.#running !== record.revision) return;
		const tab = this.#tab;
		const surface =
			tab === 'view'
				? await this.#view(kernel, record, manifest)
				: await this.#console(kernel, record, manifest);
		// The person moved on while it loaded: another tab, another revision or artifact, or no preview. A read of the
		// same artifact and revision replaces the record but not the preview, so the two are compared by what they name.
		if (tab !== this.#tab || record.id !== this.#record?.id || this.#running !== record.revision) {
			if (typeof surface !== 'string') surface.remove();
			return;
		}
		// It could not open: the panel says why, in place of "Opening…".
		if (typeof surface === 'string') {
			this.#note = surface;
			this.#say(surface);
			this.#renderStage();
			return;
		}
		this.#dropSurface();
		surface.dataset.tab = tab;
		surface.classList.add('surface');
		this.#surface = surface;
		this.#panel.replaceChildren(surface);
	}

	/**
	 * Phase 1's console for the preview (7.2): its commands as forms from their input schemas, each run on the preview
	 * copy (`copy: 'preview'`), which only the stage and the builder's session reach. The console's catalog reads are
	 * answered from the check, since no catalog lists a preview; every other call is the person's, as written.
	 */
	async #console(
		kernel: LoamKernel,
		record: AppArtifactMetadataV1,
		manifest: CheckedManifest
	): Promise<HTMLElement | string> {
		try {
			// The console's own chunk, as an app's console loads it; the desktop's polyfill, where it is kept, ran at boot.
			const { consoleRegistry } = await import('../apps/console.js');
			const registry = await consoleRegistry();
			const listed = consoleRows(manifest);
			const own = new Set(listed.commands.map((row) => row.name as string));
			const client = {
				call: (name: string, input?: unknown, options?: object) => {
					if (name === 'app-get')
						return Promise.resolve({ success: true, data: consoleDetail(manifest, record.title) });
					if (name === 'app-command-list') return Promise.resolve({ success: true, data: listed });
					// A preview keeps no events (D214): the installed copy's, by the same instance, are not its own.
					if (name === 'event-list')
						return Promise.resolve({
							success: false,
							error: {
								code: 'APP_PREVIEW_GRANT_REFUSED',
								message: 'A preview keeps no events of its own',
								suggestion: "Read the preview's console lines with app-draft-log-list",
							},
						});
					return kernel.call(
						name,
						input as Record<string, unknown>,
						own.has(name) ? { ...options, copy: 'preview' } : options
					);
				},
			} as unknown as LoamClientV1;
			// A holder whose shadow root has the console's registry, as `loam-mount` makes one, which this chunk does not
			// import: the chrome's console is trusted, and its elements live in that registry alone (D174).
			const holder = el('div', { role: 'region', 'aria-label': `Console of ${record.title}` });
			const root = holder.attachShadow({
				mode: 'open',
				customElementRegistry: registry,
				// The polyfill's keys, read only where it runs.
				registry,
				customElements: registry,
			} as ShadowRootInit);
			const surface = (
				(globalThis as { __scopedRegistryPolyfillApplied?: boolean })
					.__scopedRegistryPolyfillApplied === true
					? (root as unknown as { createElement(name: string): HTMLElement }).createElement(
							'loam-console'
						)
					: document.createElement('loam-console', {
							customElementRegistry: registry,
						} as ElementCreationOptions)
			) as HTMLElement & { context: unknown; selection: string | null };
			surface.context = { instance: record.instance, client };
			surface.selection = null;
			root.append(surface);
			return holder;
		} catch (cause) {
			reportError(cause);
			return 'The console could not load. Reload to try again.';
		}
	}

	/** The preview's worker view in a renderer frame (7.2), once the person confirmed the preview (3.7). */
	async #view(
		kernel: LoamKernel,
		record: AppArtifactMetadataV1,
		manifest: CheckedManifest
	): Promise<HTMLElement | string> {
		const resource = viewResource(manifest);
		if (resource === null) return 'This draft has no view. Run its commands on the console';
		const broker = kernel.previewView(record.id, this.scope);
		if (!broker || 'success' in broker)
			return broker
				? failed(broker as Answer)
				: 'The shell has not started yet. Reload to try again';
		try {
			const view = await import('../view/view.js');
			await view.defineViewFrame();
		} catch (cause) {
			reportError(cause);
			return 'The view host could not load. Reload to try again.';
		}
		const frame = document.createElement('loam-view-frame') as LoamViewFrame;
		frame.configure({
			// What the frame reads of an app's port for a worker view: its instance and that its view runs in a worker.
			port: { instance: record.instance, manifest } as unknown as AppPort,
			view: undefined,
			worker: broker as WorkerViewBroker,
			source: undefined as never,
			heading: record.title,
			hostVersion: String(kernel.version),
			resource,
			scope: this.scope,
			theme: () => this.theme(),
		});
		return frame;
	}
}

const ELEMENT = 'loam-builder';

/** Adopted by `loam-main` from this chunk, as the inbox's sheet is, so first paint does not grow. */
const MAIN_WITH_BUILDER = `
	:host([data-section]) .landing {
		display: none;
	}
	:host([data-section][route='not-found']) .landing {
		display: grid;
	}
	:host([route='not-found']) ::slotted(loam-builder) {
		display: none;
	}
`;

/** Follow the state: show, update or remove the builder in main (7.1). */
export async function syncBuilder(shell: LoamShell): Promise<void> {
	const kernel = shell.kernel as LoamKernel;
	const main = shell.shadowRoot?.querySelector<HTMLElement>('loam-main');
	if (!kernel || !main) return;
	const state = await shell.readState();
	const held = main.querySelector<LoamBuilder>(ELEMENT);
	if (state.section !== 'builder' || state.active !== null) {
		if (!held) return;
		// Leaving the builder ends its preview (7.2), as removing it does.
		held.remove();
		if (main.dataset.section === 'builder') delete main.dataset.section;
		return;
	}
	if (!customElements.get(ELEMENT)) customElements.define(ELEMENT, LoamBuilder);
	let builder = held;
	const entering = !builder;
	if (!builder) {
		builder = shell.ownerDocument.createElement(ELEMENT) as LoamBuilder;
		builder.kernel = kernel;
		builder.shell = shell;
		builder.theme = () => (shell.appearance.resolved.endsWith('dark') ? 'dark' : 'light');
		if (main.dataset.builderReady === undefined && main.shadowRoot) {
			main.dataset.builderReady = '';
			const sheet = new CSSStyleSheet();
			sheet.replaceSync(MAIN_WITH_BUILDER);
			main.shadowRoot.adoptedStyleSheets = [...main.shadowRoot.adoptedStyleSheets, sheet];
		}
		main.dataset.section = 'builder';
		main.append(builder);
	}
	builder.scope = {
		workspace: state.workspace.id,
		...(state.scope.project !== undefined ? { project: state.scope.project } : {}),
	};
	const moved = builder.dataset.path !== state.path;
	builder.dataset.path = state.path;
	await builder.show(state.path);
	// Focus goes to the heading as the builder opens, as the inbox's and the account's do, or to the stage's heading as
	// it opens on an artifact (7.1). Focus already in the builder as it opens stays: New's App puts it on the title
	// while `show` reads.
	const within = builder.matches(':focus-within');
	if (entering && state.path === '') {
		if (!within) builder.focusHeading();
	} else if (moved && state.path !== '') builder.focusStage();
}
