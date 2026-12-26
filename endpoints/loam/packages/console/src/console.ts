/**
 * @fileoverview `loam-console` (phase 1 specification, 7.7; phase 5 specification, 9.7; D48): the
 * mounted kind's renderer and every new app's first UI. It binds to the SDK's client alone, so it has no
 * kernel dependency. Whatever a server or a package said is set as text, by property; the one `innerHTML`
 * is the adapters' output, which escapes every value (`result.ts`).
 */

import {
	FASTElement,
	FASTElementDefinition,
	html,
	Observable,
	observable,
	repeat,
	Updates,
	when,
} from '@lushly-dev/fast-element';
import '@lushly-dev/violet-elements/button/define';
import '@lushly-dev/violet-elements/listbox/define';
import '@lushly-dev/violet-elements/option/define';
import '@lushly-dev/violet-elements/spinner/define';
import '@lushly-dev/violet-elements/text-area/define';
import '@lushly-dev/violet-elements/text-field/define';
import type { CommandResult } from '@lushly-dev/afd-core';
import type { LoamClientV1 } from '@lushly-dev/loam-sdk';
import type { VioletButton } from '@lushly-dev/violet-elements/button';
import type { VioletListbox } from '@lushly-dev/violet-elements/listbox';
import type { VioletTextArea } from '@lushly-dev/violet-elements/text-area';
import type { VioletTextField } from '@lushly-dev/violet-elements/text-field';
import {
	type AppDetailReading,
	asFailure,
	type FailureReading,
	type GrantReading,
	type MountedViewReading,
	type PendingConfirmationReading,
	readAppDetail,
	readMountedViews,
	readPendingConfirmations,
	type ScopeReading,
	type SpecialistReading,
} from './capabilities.js';
import {
	type ConsoleCommand,
	filterCommands,
	filterStatus,
	readCommands,
	rowFlag,
	rowTitle,
} from './commands.js';
import type { FormModel } from './form.js';
import { bestEffortInput, readJsonInput, valuesFromInput } from './form-input.js';
import { readForm, renderForm } from './form-rich.js';
import { type FieldView, fieldView } from './form-view.js';
import {
	type ActivityEvent,
	createHistoryEntry,
	formatDuration,
	type HistoryEntry,
	MAX_HISTORY_ENTRIES,
	readActivityEvents,
} from './history.js';
import { resultHtml, resultLabels } from './result.js';
import { consoleStyles } from './styles.js';

/** Of `AppContextV1`, what the console reads. The chrome gives it a person's client (7.7). */
export interface ConsoleContext {
	readonly instance: string;
	readonly client: LoamClientV1;
}

export type ConsoleTab = 'commands' | 'history' | 'capabilities';

interface InstanceReading {
	instance: string;
	transport: string;
	state: string;
	commands: number;
	hidden: number;
	plainMcp?: true;
	views?: MountedViewReading[];
	error?: FailureReading;
	warnings?: Array<{ code: string; message: string }>;
}

const TABS: readonly { id: ConsoleTab; label: string }[] = [
	{ id: 'commands', label: 'Commands' },
	{ id: 'history', label: 'History & activity' },
	{ id: 'capabilities', label: 'Capabilities' },
];

const failureText = (failure: FailureReading): string =>
	`Failed: ${failure.message} (${failure.code})`;

/** What a live region says of a result: the failure's message and way out too, since focus does not move. */
function outcomeText(name: string, result: CommandResult): string {
	if (result.success === true) return `${name} succeeded`;
	const { code, message, suggestion } = result.error ?? {};
	// Only text: a frame's or a server's other shapes may not even have a `toString`.
	const parts = [typeof code === 'string' ? code : 'no error given'];
	if (typeof message === 'string') parts.push(message);
	if (typeof suggestion === 'string') parts.push(suggestion);
	return `${name} failed: ${parts.join('. ')}`;
}

const rowTemplate = html<ConsoleCommand>`
	<violet-option value="${(x) => x.name}">
		<span class="row-title">${(x) => rowTitle(x)}</span>
		${when(
			(x) => rowFlag(x) !== '',
			html<ConsoleCommand>`<span class="row-flag" slot="description">${(x) => rowFlag(x)}</span>`
		)}
	</violet-option>
`;

const noticeTemplate = html<{ message: string }>`<p class="notice">${(x) => x.message}</p>`;
const labelTemplate = html<string>`<li>${(x) => x}</li>`;
const pillTemplate = html<string>`<li class="pill">${(x) => x}</li>`;

const historyRowTemplate = html<HistoryEntry, LoamConsole>`
	<li class="card-row">
		<div class="row-header">
			<span class="mono">${(x) => x.command}</span>
			<span class="${(x) => (x.success ? 'outcome-ok' : 'outcome-error')}">
				${(x) => (x.success ? 'Succeeded' : `Failed${x.errorCode ? ` (${x.errorCode})` : ''}`)}
			</span>
		</div>
		<p class="secondary mono">${(x) => x.inputSummary}</p>
		<div class="row-meta">
			<span>${(x) => x.timestamp}</span>
			<span>${(x) => formatDuration(x.durationMs)}</span>
		</div>
		<div class="actions">
			<violet-button
				class="load-into-form"
				appearance="secondary"
				:ariaLabel="${(x) => `Load into form: ${x.command} (${x.timestamp})`}"
				@click="${(x, c) => c.parent.loadHistoryIntoForm(x)}"
				>Load into form</violet-button
			>
		</div>
	</li>
`;

const activityRowTemplate = html<ActivityEvent>`
	<li class="card-row">
		<div class="row-header">
			<span class="mono">${(x) => x.command || x.kind}</span>
			<span class="secondary">${(x) => x.kind}</span>
		</div>
		<div class="row-meta">
			<span>Actor: ${(x) => x.actor}</span>
			${when((x) => x.at !== '', html<ActivityEvent>`<span>${(x) => x.at}</span>`)}
			${when((x) => x.scope !== '', html<ActivityEvent>`<span>Scope: ${(x) => x.scope}</span>`)}
		</div>
	</li>
`;

const grantRowTemplate = html<GrantReading>`
	<li class="card-row">
		<div class="row-header">
			<span class="mono">${(x) => x.name}</span>
			<span class="secondary">
				${(x) => `${x.required ? 'Required' : 'Optional'} · ${x.served ? 'Served' : 'Not served'}`}
			</span>
		</div>
		${when((x) => x.reason !== '', html<GrantReading>`<p class="secondary">${(x) => x.reason}</p>`)}
	</li>
`;

const specialistRowTemplate = html<SpecialistReading, LoamConsole>`
	<li class="card-row">
		<div class="row-header">
			<h3>${(x) => x.title}</h3>
			<span class="mono secondary">${(x) => x.qualifiedId}</span>
		</div>
		${when(
			(x) => x.description !== '',
			html<SpecialistReading>`<p class="secondary">${(x) => x.description}</p>`
		)}
		${when(
			(x) => x.tools.length > 0,
			html<SpecialistReading>`
				<ul class="pill-list">${repeat((x) => x.tools, pillTemplate)}</ul>
			`
		)}
		${when(
			(x) => x.budgetSummary !== '',
			html<SpecialistReading>`<p class="row-meta">Budget: ${(x) => x.budgetSummary}</p>`
		)}
		<div class="actions">
			<violet-button
				class="run-specialist"
				appearance="secondary"
				?disabled="${(_x, c) => !c.parent.hasCopilotProvider}"
				:ariaLabel="${(x) => `Run specialist ${x.title}`}"
				@click="${(x, c) => c.parent.runSpecialist(x)}"
				>Run specialist</violet-button
			>
			${when(
				(_x, c) => !c.parent.hasCopilotProvider,
				html`<span class="secondary">Configure a copilot provider to run specialists.</span>`
			)}
		</div>
	</li>
`;

const viewRowTemplate = html<MountedViewReading, LoamConsole>`
	<li class="card-row">
		<div class="row-header">
			<span class="mono">${(x) => x.uri}</span>
			${when((x) => Boolean(x.mimeType), html<MountedViewReading>`<span class="secondary">${(x) => x.mimeType ?? ''}</span>`)}
		</div>
		<div class="actions">
			<violet-button
				class="open-view"
				appearance="secondary"
				:ariaLabel="${(x) => `Open view ${x.uri}`}"
				@click="${(x, c) => c.parent.openMountedView(x.uri)}"
				>Open view</violet-button
			>
		</div>
	</li>
`;

const template = html<LoamConsole>`
	<div class="stack" aria-busy="${(x) => (x.loading ? 'true' : null)}">
		<div class="group">
			<h1>${(x) => x.app?.title ?? x.context?.instance ?? ''}</h1>
			<p class="secondary" ?hidden="${(x) => !x.app}">${(x) => x.app?.trustLine ?? ''}</p>
			<div class="actions" ?hidden="${(x) => !x.loading}">
				<violet-spinner decorative size="sm"></violet-spinner>
				<p class="secondary">Loading…</p>
			</div>
		</div>
		${when(
			(x) => x.loadFailure !== null,
			html<LoamConsole>`
				<div class="notice failure" role="alert">
					<p>${(x) => (x.loadFailure ? failureText(x.loadFailure) : '')}</p>
					<p>${(x) => x.loadFailure?.suggestion ?? ''}</p>
				</div>
			`
		)}
		<div
			class="${(x) => (x.pendingConfirmations.length > 0 ? 'notice confirmation-cue' : 'sr-only')}"
			role="status"
		>
			<span class="confirmation-badge">
				${(x) =>
					x.pendingConfirmations.length > 0
						? `${x.pendingConfirmations.length} pending ${x.pendingConfirmations.length === 1 ? 'confirmation' : 'confirmations'} for ${x.app?.title ?? x.context?.instance ?? 'this app'}`
						: ''}
			</span>
			${when(
				(x) => x.pendingConfirmations.length > 0,
				html<LoamConsole>`
					<violet-button
						class="open-inbox"
						appearance="secondary"
						:ariaLabel="${(x) => `Open in inbox: pending confirmation for ${x.app?.title ?? x.context?.instance ?? 'this app'}`}"
						@click="${(x) => x.openConfirmationInbox()}"
						>Open in inbox</violet-button
					>
				`
			)}
		</div>
		${when(
			(x) => x.app !== null && x.app.notices.length > 0,
			html<LoamConsole>`
				<div class="group">${repeat((x) => x.app?.notices ?? [], noticeTemplate)}</div>
			`
		)}
		${when(
			(x) => x.app?.kind === 'mounted',
			html<LoamConsole>`
				<div class="group">
					${when(
						(x) => x.instanceError !== null,
						html<LoamConsole>`
							<div class="notice failure" role="alert">
								<p>${(x) => (x.instanceError ? failureText(x.instanceError) : '')}</p>
								<p>${(x) => x.instanceError?.suggestion ?? ''}</p>
							</div>
						`
					)}
					<div class="actions">
						<violet-button
							class="refresh"
							?disabled="${(x) => x.refreshing}"
							@click="${(x) => x.refresh()}"
							>Refresh</violet-button
						>
						<violet-spinner decorative size="sm" ?hidden="${(x) => !x.refreshing}"></violet-spinner>
						<p class="refresh-status" role="status">${(x) => x.refreshStatus}</p>
					</div>
					<dl class="instance">
						<div>
							<dt>Transport</dt>
							<dd>${(x) => x.mounted?.transport ?? ''}</dd>
						</div>
						<div>
							<dt>State</dt>
							<dd>${(x) => x.mounted?.state ?? ''}</dd>
						</div>
						<div>
							<dt>Commands</dt>
							<dd>${(x) => String(x.mounted?.commands ?? 0)}</dd>
						</div>
					</dl>
					<p class="secondary" ?hidden="${(x) => (x.mounted?.hidden ?? 0) === 0}">
						${(x) => `${x.mounted?.hidden ?? 0} hidden: the deployer exposes these`}
					</p>
					${repeat((x) => x.mounted?.warnings ?? [], noticeTemplate)}
				</div>
			`
		)}
		<div
			class="tablist"
			role="tablist"
			aria-label="Console views"
			?hidden="${(x) => !x.app}"
			@keydown="${(x, c) => x.handleTabKey(c.event as KeyboardEvent)}"
		>
			${repeat(
				() => TABS,
				html<{ id: ConsoleTab; label: string }, LoamConsole>`
					<button
						type="button"
						class="tab"
						role="tab"
						id="${(t) => `tab-${t.id}`}"
						aria-controls="${(t) => `panel-${t.id}`}"
						aria-selected="${(t, c) => (c.parent.activeTab === t.id ? 'true' : 'false')}"
						tabindex="${(t, c) => (c.parent.activeTab === t.id ? '0' : '-1')}"
						@click="${(t, c) => c.parent.selectTab(t.id)}"
					>
						${(t) => t.label}
					</button>
				`
			)}
		</div>
		<p class="secondary action-status" role="status">${(x) => x.actionStatus}</p>
		<div
			id="panel-commands"
			role="tabpanel"
			aria-labelledby="tab-commands"
			class="columns"
			?hidden="${(x) => !x.app || x.activeTab !== 'commands'}"
		>
			<section class="group" aria-labelledby="console-commands">
				<h2 id="console-commands">Commands</h2>
				<violet-text-field
					class="filter"
					type="search"
					label="Filter commands"
					autocomplete="off"
					@input="${(x, c) => x.handleFilter(c.event)}"
				></violet-text-field>
				<violet-listbox
					label="Commands"
					value="${(x) => x.selected?.name ?? ''}"
					?hidden="${(x) => x.visible.length === 0}"
					@change="${(x, c) => x.handleSelect(c.event as CustomEvent<{ value: string }>)}"
				>
					${repeat((x) => x.visible, rowTemplate, { recycle: false })}
				</violet-listbox>
				<p class="secondary filter-status" role="status">${(x) => x.filterStatus}</p>
			</section>
			<section class="group" aria-labelledby="console-command" ?hidden="${(x) => !x.selected}">
				<h2 id="console-command">${(x) => (x.selected ? rowTitle(x.selected) : '')}</h2>
				<p class="name" ?hidden="${(x) => !x.selected?.title}">${(x) => x.selected?.name ?? ''}</p>
				<p class="command-description">${(x) => x.selected?.description ?? ''}</p>
				<p class="command-flag" ?hidden="${(x) => !x.selected || rowFlag(x.selected) === ''}">
					${(x) => (x.selected ? rowFlag(x.selected) : '')}
				</p>
				<p class="outdated" role="status">${(x) => (x.outdated ? OUTDATED : '')}</p>
				${when(
					(x) => x.outdated,
					html<LoamConsole>`
						<div class="actions">
							<violet-button class="show-current" @click="${(x) => x.showCurrent()}"
								>Show the current command</violet-button
							>
						</div>
					`
				)}
				<form
					class="group"
					novalidate
					aria-labelledby="console-command"
					@submit="${() => false}"
					@keydown="${(x, c) => x.handleKey(c.event as KeyboardEvent)}"
					@input="${(x) => x.handleEdit()}"
					@change="${(x) => x.handleEdit()}"
				>
					<div class="fields" ?hidden="${(x) => x.jsonMode || x.noInput}"></div>
					${when(
						(x) => x.jsonMode,
						html<LoamConsole>`
							<violet-text-area
								class="json-input"
								label="Input (JSON)"
								supporting-text="Enter a JSON object matching this command's input schema."
								value="${(x) => x.jsonText}"
								?invalid="${(x) => x.jsonError !== ''}"
								error-text="${(x) => (x.jsonError ? `Error: ${x.jsonError}` : '')}"
								@input="${(x, c) => x.handleJsonInput(c.event)}"
							></violet-text-area>
						`
					)}
					<p class="secondary no-input" ?hidden="${(x) => x.jsonMode || !x.noInput}">No input</p>
					<div class="actions">
						<violet-button
							class="run"
							appearance="${(x) => (x.selected?.destructive ? 'danger' : 'primary')}"
							?disabled="${(x) => x.running}"
							@click="${(x) => x.run()}"
							>Run</violet-button
						>
						<violet-button
							class="json-toggle"
							appearance="secondary"
							@click="${(x) => x.toggleJsonMode()}"
							>${(x) => (x.jsonMode ? 'Use form' : 'Edit as JSON')}</violet-button
						>
						<violet-spinner decorative size="sm" ?hidden="${(x) => !x.running}"></violet-spinner>
					</div>
				</form>
				<section class="result" role="region" aria-label="Result">
					<p class="result-status" role="status">${(x) => x.status}</p>
					<ul class="labels" ?hidden="${(x) => x.labels.length === 0}">
						${repeat((x) => x.labels, labelTemplate)}
					</ul>
					<div class="output"></div>
				</section>
			</section>
		</div>
		<div
			id="panel-history"
			role="tabpanel"
			aria-labelledby="tab-history"
			class="columns"
			?hidden="${(x) => !x.app || x.activeTab !== 'history'}"
		>
			<section class="group" aria-labelledby="console-history-heading">
				<h2 id="console-history-heading">Call history</h2>
				<p class="secondary" ?hidden="${(x) => x.history.length > 0}">
					No commands run in this session yet.
				</p>
				<ul class="card-list" ?hidden="${(x) => x.history.length === 0}">
					${repeat((x) => x.history, historyRowTemplate)}
				</ul>
			</section>
			<section class="group" aria-labelledby="console-activity-heading">
				<h2 id="console-activity-heading">Scoped activity</h2>
				<div class="actions">
					<violet-button
						class="refresh-activity"
						appearance="secondary"
						?disabled="${(x) => x.activityLoading}"
						@click="${(x) => x.loadActivity()}"
						>Refresh activity</violet-button
					>
					<violet-spinner decorative size="sm" ?hidden="${(x) => !x.activityLoading}"></violet-spinner>
				</div>
				<p class="secondary" role="status">${(x) => x.activityStatus}</p>
				<ul class="card-list" ?hidden="${(x) => x.activity.length === 0}">
					${repeat((x) => x.activity, activityRowTemplate)}
				</ul>
			</section>
		</div>
		<div
			id="panel-capabilities"
			role="tabpanel"
			aria-labelledby="tab-capabilities"
			class="capabilities-panel"
			?hidden="${(x) => !x.app || x.activeTab !== 'capabilities'}"
		>
			<section class="group" aria-labelledby="console-meta-heading">
				<h2 id="console-meta-heading">Metadata</h2>
				<dl class="meta-list">
					<div>
						<dt>Kind</dt>
						<dd>${(x) => x.app?.kind ?? ''}</dd>
					</div>
					<div>
						<dt>Version</dt>
						<dd>${(x) => x.app?.version ?? ''}</dd>
					</div>
					<div>
						<dt>State</dt>
						<dd>${(x) => x.app?.state ?? ''}</dd>
					</div>
					<div>
						<dt>Trust</dt>
						<dd>${(x) => x.app?.trustLine ?? ''}</dd>
					</div>
				</dl>
			</section>
			<section class="group" aria-labelledby="console-grants-heading">
				<h2 id="console-grants-heading">Grants</h2>
				<p class="secondary" ?hidden="${(x) => (x.app?.grants.length ?? 0) > 0}">No grants declared.</p>
				<ul class="card-list" ?hidden="${(x) => (x.app?.grants.length ?? 0) === 0}">
					${repeat((x) => x.app?.grants ?? [], grantRowTemplate)}
				</ul>
			</section>
			<section class="group" aria-labelledby="console-contexts-heading">
				<h2 id="console-contexts-heading">Contexts &amp; skills</h2>
				<div>
					<h3>Contexts</h3>
					<p class="secondary" ?hidden="${(x) => (x.app?.contexts.length ?? 0) > 0}">None declared.</p>
					<ul class="pill-list" ?hidden="${(x) => (x.app?.contexts.length ?? 0) === 0}">
						${repeat((x) => x.app?.contexts ?? [], pillTemplate)}
					</ul>
				</div>
				<div>
					<h3>Skills</h3>
					<p class="secondary" ?hidden="${(x) => (x.app?.skills.length ?? 0) > 0}">None declared.</p>
					<ul class="pill-list" ?hidden="${(x) => (x.app?.skills.length ?? 0) === 0}">
						${repeat((x) => x.app?.skills ?? [], pillTemplate)}
					</ul>
				</div>
			</section>
			<section class="group" aria-labelledby="console-specialists-heading">
				<h2 id="console-specialists-heading">Specialists</h2>
				<p class="secondary" ?hidden="${(x) => (x.app?.specialists.length ?? 0) > 0}">
					No specialists declared.
				</p>
				<ul class="card-list" ?hidden="${(x) => (x.app?.specialists.length ?? 0) === 0}">
					${repeat((x) => x.app?.specialists ?? [], specialistRowTemplate)}
				</ul>
			</section>
			${when(
				(x) => x.app?.kind === 'mounted' && x.mountedViews.length > 0,
				html<LoamConsole>`
					<section class="group" aria-labelledby="console-views-heading">
						<h2 id="console-views-heading">Mounted views</h2>
						<ul class="card-list">
							${repeat((x) => x.mountedViews, viewRowTemplate)}
						</ul>
					</section>
				`
			)}
		</div>
	</div>
`;

/** Focus an element only if focus has fallen to nothing, as it does when a focused button is disabled. */
function focusIfLost(element: HTMLElement | null): void {
	const { activeElement, body } = document;
	if (activeElement === null || activeElement === body) element?.focus();
}

/** Said over a form that holds what a person typed for a command whose schema is another now, or that is gone. */
const OUTDATED =
	'This command was changed or removed since you typed here. Copy anything you need first.';

export class LoamConsole extends FASTElement {
	/** Assigned by `loam-mount` before it connects (the surface contract). */
	declare context: ConsoleContext | undefined;
	declare selection: string | null | undefined;
	declare app: AppDetailReading | null;
	declare mounted: InstanceReading | null;
	declare mountedViews: MountedViewReading[];
	declare instanceError: FailureReading | null;
	declare loadFailure: FailureReading | null;
	declare loading: boolean;
	declare activeTab: ConsoleTab;
	declare commands: ConsoleCommand[];
	declare visible: ConsoleCommand[];
	declare filter: string;
	declare filterStatus: string;
	declare selected: ConsoleCommand | null;
	declare outdated: boolean;
	declare noInput: boolean;
	declare jsonMode: boolean;
	declare jsonText: string;
	declare jsonError: string;
	declare running: boolean;
	declare refreshing: boolean;
	declare refreshStatus: string;
	declare status: string;
	declare actionStatus: string;
	declare labels: string[];
	declare history: HistoryEntry[];
	declare activity: ActivityEvent[];
	declare activityLoading: boolean;
	declare activityStatus: string;
	declare pendingConfirmations: PendingConfirmationReading[];
	declare hasCopilotProvider: boolean;

	#model: FormModel = { fields: [] };
	#views: FieldView[] = [];
	#loads = 0;
	#historySeq = 0;
	#validationFailed = false;
	/** Whether a person typed in the form that shows, or loaded an earlier input into it. */
	#typed = false;
	#activeWatch = { handleChange: () => this.#syncActive() };

	constructor() {
		super();
		this.app = null;
		this.mounted = null;
		this.mountedViews = [];
		this.instanceError = null;
		this.loadFailure = null;
		this.loading = false;
		this.activeTab = 'commands';
		this.commands = [];
		this.visible = [];
		this.filter = '';
		this.filterStatus = '';
		this.selected = null;
		this.outdated = false;
		this.noInput = false;
		this.jsonMode = false;
		this.jsonText = '{}';
		this.jsonError = '';
		this.running = false;
		this.refreshing = false;
		this.refreshStatus = '';
		this.status = '';
		this.actionStatus = '';
		this.labels = [];
		this.history = [];
		this.activity = [];
		this.activityLoading = false;
		this.activityStatus = '';
		this.pendingConfirmations = [];
		this.hasCopilotProvider = false;
	}

	/** By selector rather than FAST's `ref`, which would split a chunk out of first paint's (9.8). */
	#find<T extends Element>(selector: string): T | null {
		return this.shadowRoot?.querySelector<T>(selector) ?? null;
	}

	get #listbox(): VioletListbox | null {
		return this.#find<VioletListbox>('violet-listbox');
	}

	override connectedCallback(): void {
		super.connectedCallback();
		Observable.getNotifier(this.#listbox).subscribe(this.#activeWatch, 'activeValue');
		void this.load();
	}

	override disconnectedCallback(): void {
		Observable.getNotifier(this.#listbox).unsubscribe(this.#activeWatch, 'activeValue');
		this.#loads++;
		super.disconnectedCallback();
	}

	/** Read the app, its instance and its commands, keeping what a person has typed for the same command. */
	async load(): Promise<void> {
		const context = this.context;
		if (!context) return;
		const load = ++this.#loads;
		this.loading = true;
		const { client, instance } = context;
		const detail = await client.call('app-get', { instance });
		if (load !== this.#loads) return;
		const appDetail = detail.success ? readAppDetail(detail.data) : null;
		if (!detail.success || !appDetail) {
			this.loading = false;
			this.loadFailure = asFailure(detail.error);
			return;
		}
		const list = await client.call<{ commands: unknown; hidden: number }>('app-command-list', {
			instance,
		});
		if (load !== this.#loads) return;
		// The commands as last read stay, and the form with them, while it holds something typed.
		if (!list.success && this.#typed) {
			this.loading = false;
			this.loadFailure = asFailure(list.error);
			return;
		}
		let mounted: InstanceReading | null = null;
		if (appDetail.kind === 'mounted') {
			const instances = await client.call<{ instances: InstanceReading[] }>('app-instance-list');
			if (load !== this.#loads) return;
			mounted = instances.data?.instances.find((row) => row.instance === instance) ?? null;
		}
		this.loading = false;
		this.loadFailure = asFailure(list.error);
		this.app = appDetail;
		this.mounted = mounted;
		this.mountedViews = readMountedViews(mounted?.views);
		this.instanceError = asFailure(mounted?.error ?? (mounted ? appDetail.error : undefined));
		this.commands = readCommands(list.data?.commands);
		this.#applyFilter();
		this.outdated = this.#typed && !this.#keepsForm(this.#current());
		if (!this.outdated) this.#select(this.#current());
		void this.#loadAux(load);
	}

	/** Load secondary metadata (pending confirmations, copilot provider status) without blocking commands. */
	async #loadAux(load: number): Promise<void> {
		const context = this.context;
		if (!context) return;
		const { client, instance } = context;
		const [notifRes, providerRes] = await Promise.all([
			client
				.call<{ notifications?: unknown }>('notification-list', { kind: 'confirmation' })
				.catch(() => ({ success: false as const })),
			client
				.call<{ providers?: unknown[] }>('copilot-provider-list', {})
				.catch(() => ({ success: false as const })),
		]);
		if (load !== this.#loads || !this.isConnected) return;
		const commandNames = new Set(this.commands.map((command) => command.name));
		this.pendingConfirmations =
			notifRes.success && notifRes.data
				? readPendingConfirmations(notifRes.data.notifications, instance, commandNames)
				: [];
		this.hasCopilotProvider =
			providerRes.success &&
			Array.isArray(providerRes.data?.providers) &&
			providerRes.data.providers.length > 0;
	}

	/** A discovery from elsewhere, an agent's or the automatic one. Its own Refresh re-reads when it ends. */
	async reload(): Promise<void> {
		if (!this.refreshing) await this.load();
	}

	// ─── Tabs ──────────────────────────────────────────────────────────────────────

	selectTab(tab: ConsoleTab): void {
		if (this.activeTab === tab) return;
		this.activeTab = tab;
		if (tab === 'history') void this.loadActivity();
	}

	handleTabKey(event: KeyboardEvent): boolean {
		const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
		if (!keys.includes(event.key)) return true;
		event.preventDefault();
		const index = TABS.findIndex((t) => t.id === this.activeTab);
		let next = index;
		if (event.key === 'ArrowRight') next = (index + 1) % TABS.length;
		else if (event.key === 'ArrowLeft') next = (index - 1 + TABS.length) % TABS.length;
		else if (event.key === 'Home') next = 0;
		else if (event.key === 'End') next = TABS.length - 1;
		const target = TABS[next];
		if (!target) return true;
		this.selectTab(target.id);
		void Updates.next().then(() => this.#find<HTMLButtonElement>(`#tab-${target.id}`)?.focus());
		return true;
	}

	// ─── The list ──────────────────────────────────────────────────────────────────

	handleFilter(event: Event): boolean {
		this.filter = (event.target as VioletTextField).value;
		this.#applyFilter();
		return true;
	}

	#applyFilter(): void {
		this.visible = filterCommands(this.commands, this.filter);
		this.filterStatus = filterStatus(this.commands.length, this.visible.length, this.filter);
		void Updates.next().then(() => this.#syncActive());
	}

	/** Mark the row the keyboard is on, since the option does not say (as `loam-list`). */
	#syncActive(): void {
		const listbox = this.#listbox;
		for (const option of listbox?.options ?? []) {
			option.toggleAttribute('data-active', option.value === listbox?.activeValue);
		}
	}

	handleSelect(event: CustomEvent<{ value: string }>): void {
		event.stopPropagation();
		const name = event.detail?.value;
		if (typeof name !== 'string' || name === this.selected?.name) return;
		this.#select(this.commands.find((command) => command.name === name) ?? null);
	}

	/** The selected command as last read, or the first when it is gone. */
	#current(): ConsoleCommand | null {
		const { commands, selected } = this;
		return commands.find(({ name }) => name === selected?.name) ?? commands[0] ?? null;
	}

	/** Whether the form that shows is `command`'s: a refresh of the same schema keeps what the person typed. */
	#keepsForm(command: ConsoleCommand | null): boolean {
		const { selected } = this;
		return (
			selected !== null &&
			command?.name === selected.name &&
			JSON.stringify(command.inputSchema) === JSON.stringify(selected.inputSchema)
		);
	}

	/** The person has what they typed for a command as it was: the command as it is now, in its place. */
	showCurrent(): void {
		this.#clearResult();
		this.#select(this.#current(), true);
		void Updates.next().then(() => {
			const first = this.#views[0] ?? this.#find<VioletButton>('.run');
			if (this.selected) first?.focus();
			else this.#find<VioletTextField>('.filter')?.focus();
		});
	}

	#select(command: ConsoleCommand | null, forceRebuild = false): void {
		const previous = this.selected;
		const keep = !forceRebuild && this.#keepsForm(command);
		this.selected = command;
		if (keep) return;
		this.outdated = false;
		if (command?.name !== previous?.name) this.#clearResult();
		this.#typed = false;
		this.jsonMode = false;
		this.jsonText = '{}';
		this.jsonError = '';
		this.#model = renderForm(command?.inputSchema, { richControls: true });
		this.#views = this.#model.fields.map(fieldView);
		const fields = this.#find<HTMLElement>('.fields');
		fields?.replaceChildren(...this.#views.map(({ element }) => element));
		this.noInput = command !== null && this.#views.length === 0;
		void Updates.next().then(() => {
			for (const view of this.#views) view.connected?.();
		});
	}

	#clearResult(): void {
		this.status = '';
		this.#validationFailed = false;
		this.labels = [];
		this.#find('.output')?.replaceChildren();
	}

	// ─── JSON fallback toggle ──────────────────────────────────────────────────────

	toggleJsonMode(): void {
		if (!this.selected) return;
		if (!this.jsonMode) {
			const values = Object.fromEntries(this.#views.map(({ field, read }) => [field.name, read()]));
			const seed = bestEffortInput(this.#model, values);
			this.jsonText = JSON.stringify(seed, null, 2);
			this.jsonError = '';
			this.jsonMode = true;
			void Updates.next().then(() => this.#find<VioletTextArea>('.json-input')?.focus());
		} else {
			const parsed = readJsonInput(this.jsonText);
			if (!parsed.ok) {
				this.jsonError = parsed.errors.input ?? 'Enter valid JSON.';
				this.#refused('Fix JSON before switching back to the form.');
				this.#find<VioletTextArea>('.json-input')?.focus();
				return;
			}
			this.jsonMode = false;
			this.jsonError = '';
			this.#populateForm(parsed.input);
		}
		this.#validationFailed = false;
		this.status = '';
	}

	handleJsonInput(event: Event): boolean {
		this.jsonText = (event.target as VioletTextArea).value;
		if (this.jsonError !== '') {
			this.jsonError = '';
			if (this.#validationFailed) {
				this.#validationFailed = false;
				this.status = '';
			}
		}
		return true;
	}

	#populateForm(input: Readonly<Record<string, unknown>>): void {
		const values = valuesFromInput(this.#model, input);
		for (const view of this.#views) {
			if (Object.hasOwn(values, view.field.name)) {
				view.write(values[view.field.name]);
			}
		}
	}

	// ─── Running ───────────────────────────────────────────────────────────────────

	/**
	 * Enter in a single-line field runs (7.7). Not an IME's, which is choosing a character, nor a held key's,
	 * which would run it again and again. A destructive command waits for Run, since there is no prompt yet.
	 */
	handleKey(event: KeyboardEvent): boolean {
		const target = event.target as Element | null;
		if (event.key !== 'Enter' || event.isComposing || target?.localName !== 'violet-text-field') {
			return true;
		}
		event.preventDefault();
		if (event.repeat) return true;
		if (this.selected?.destructive)
			this.status = 'This command is destructive: press Run to run it.';
		else void this.run();
		return true;
	}

	/** Whether this holds something typed, which its page never throws away without its person. */
	get typed(): boolean {
		return this.#typed;
	}

	/** A "did not run" goes once nothing is in error, and an error goes with its own field's change. */
	handleEdit(): boolean {
		this.#typed = true;
		if (
			this.#validationFailed &&
			this.jsonError === '' &&
			!this.#views.some((view) => view.hasError())
		) {
			this.#validationFailed = false;
			this.status = '';
		}
		return true;
	}

	#refused(text: string): void {
		this.#validationFailed = true;
		// Cleared first, so saying the same thing twice is heard twice.
		this.status = '';
		void Updates.next().then(() => {
			if (this.#validationFailed) this.status = text;
		});
	}

	async run(): Promise<void> {
		const context = this.context;
		const command = this.selected;
		if (!context || !command || this.running) return;
		if (this.outdated) {
			this.#refused(`${command.name} did not run: it was changed or removed since you typed here.`);
			this.#find<VioletButton>('.show-current')?.focus();
			return;
		}
		let inputToSend: Record<string, unknown>;
		if (this.jsonMode) {
			const reading = readJsonInput(this.jsonText);
			if (!reading.ok) {
				this.jsonError = reading.errors.input ?? 'Enter valid JSON.';
				this.#refused(`${command.name} did not run: 1 field needs attention.`);
				this.#find<VioletTextArea>('.json-input')?.focus();
				return;
			}
			this.jsonError = '';
			inputToSend = reading.input;
		} else {
			const reading = readForm(
				this.#model,
				Object.fromEntries(this.#views.map(({ field, read }) => [field.name, read()]))
			);
			let firstInvalid: HTMLElement | null = null;
			for (const view of this.#views) {
				const bad = view.showErrors(reading.ok ? {} : reading.errors, view.field.name);
				if (!firstInvalid && bad) firstInvalid = bad;
			}
			if (!reading.ok) {
				const count = Object.keys(reading.errors).length;
				this.#refused(
					`${command.name} did not run: ${count} ${count === 1 ? 'field needs' : 'fields need'} attention.`
				);
				firstInvalid?.focus();
				return;
			}
			inputToSend = reading.input;
		}
		const runButton = this.#find<VioletButton>('.run');
		const hadFocus = this.shadowRoot?.activeElement === runButton;
		this.#validationFailed = false;
		this.running = true;
		this.status = `Running ${command.name}…`;
		const startedAt = Date.now();
		let result: CommandResult;
		try {
			result = await context.client.call(command.name, inputToSend);
		} catch (cause) {
			result = {
				success: false,
				error: {
					code: 'CALL_REJECTED',
					message: String((cause as Error)?.message ?? cause),
					suggestion: 'Run it again, or read the journal for what happened',
				},
			};
		}
		if (!this.isConnected) return;
		const finishedAt = Date.now();
		this.running = false;
		const entry = createHistoryEntry(
			++this.#historySeq,
			command.name,
			inputToSend,
			startedAt,
			finishedAt,
			result
		);
		this.history = [entry, ...this.history].slice(0, MAX_HISTORY_ENTRIES);
		this.#show(command.name, result);
		void this.#loadAux(this.#loads);
		// A disabled button loses focus. Taken back only if it went nowhere: the person may have moved on.
		if (hadFocus) void Updates.next().then(() => focusIfLost(runButton));
	}

	#show(name: string, result: CommandResult): void {
		this.status = outcomeText(name, result);
		// A person who has moved to another command hears how this one ended, and sees that one's form alone.
		if (name !== this.selected?.name) return;
		const output = this.#find<HTMLElement>('.output');
		if (!output) return;
		try {
			this.labels = resultLabels(result.metadata);
			// `WebAdapter` escapes every value it writes, so this is only its own <pre>, <span> and <br>.
			output.innerHTML = resultHtml(result);
		} catch {
			this.labels = [];
			output.textContent = 'This result is not a CommandResult, so it cannot be shown.';
		}
	}

	// ─── History & scoped activity ─────────────────────────────────────────────────

	loadHistoryIntoForm(entry: HistoryEntry): void {
		const command = this.commands.find((candidate) => candidate.name === entry.command);
		if (!command) {
			this.actionStatus = `Command ${entry.command} is no longer available.`;
			return;
		}
		this.activeTab = 'commands';
		this.#select(command, true);
		const modelKeys = new Set(this.#model.fields.map((field) => field.name));
		const inputKeys = Object.keys(entry.input);
		const hasUnknownKeys =
			this.#model.fields.length === 0
				? inputKeys.length > 0
				: !this.#model.fields[0]?.whole && inputKeys.some((key) => !modelKeys.has(key));
		if (hasUnknownKeys) {
			this.jsonText = JSON.stringify(entry.input, null, 2);
			this.jsonError = '';
			this.jsonMode = true;
		} else {
			this.#populateForm(entry.input);
		}
		this.#typed = true;
		this.actionStatus = `Loaded ${entry.command} input into form.`;
		void Updates.next().then(() => {
			if (this.jsonMode) this.#find<VioletTextArea>('.json-input')?.focus();
			else this.#views[0]?.focus();
		});
	}

	async loadActivity(): Promise<void> {
		const context = this.context;
		if (!context || this.activityLoading) return;
		this.activityLoading = true;
		this.activityStatus = 'Loading activity…';
		try {
			const res = await context.client.call<{ events?: unknown }>('event-list', {
				instance: context.instance,
				limit: 25,
			});
			if (!this.isConnected) return;
			if (!res.success) {
				this.activity = [];
				this.activityStatus = res.error?.message
					? `Activity unavailable: ${String(res.error.message)}`
					: 'Activity unavailable.';
			} else {
				const events = readActivityEvents(res.data?.events);
				this.activity = events;
				this.activityStatus =
					events.length === 0
						? 'No activity recorded for this app in scope.'
						: `Showing ${events.length} ${events.length === 1 ? 'event' : 'events'}.`;
			}
		} catch {
			if (!this.isConnected) return;
			this.activity = [];
			this.activityStatus = 'Activity unavailable.';
		} finally {
			if (this.isConnected) this.activityLoading = false;
		}
	}

	// ─── Capabilities, specialists, views, and pending confirmations ───────────────

	async runSpecialist(specialist: SpecialistReading): Promise<void> {
		const context = this.context;
		if (!context || !this.hasCopilotProvider) return;
		const res = await context.client.call('palette-open', { query: 'copilot-delegate' });
		if (!this.isConnected) return;
		this.actionStatus = res.success
			? `Opened palette for ${specialist.qualifiedId}.`
			: `Could not open palette: ${String(res.error?.message ?? res.error?.code ?? 'unknown error')}`;
	}

	async openMountedView(uri: string): Promise<void> {
		const context = this.context;
		if (!context) return;
		const scope = await this.#readScope();
		if (!scope) {
			this.actionStatus = 'Could not determine active scope to open view.';
			return;
		}
		const res = await context.client.call('shell-open', {
			target: { kind: 'mounted-ui', instance: context.instance, uri, scope },
		});
		if (!this.isConnected) return;
		this.actionStatus = res.success
			? `Opened view ${uri}.`
			: `Could not open view: ${String(res.error?.message ?? res.error?.code ?? 'unknown error')}`;
	}

	async openConfirmationInbox(): Promise<void> {
		const context = this.context;
		const first = this.pendingConfirmations[0];
		if (!context || !first) return;
		const res = await context.client.call('shell-open', {
			target: { kind: 'confirmation', notification: first.id, scope: first.scope },
		});
		if (!this.isConnected) return;
		this.actionStatus = res.success
			? 'Opened pending confirmation in inbox.'
			: `Could not open inbox: ${String(res.error?.message ?? res.error?.code ?? 'unknown error')}`;
	}

	async #readScope(): Promise<ScopeReading | null> {
		const context = this.context;
		if (!context) return null;
		const res = await context.client.call<{ scope?: ScopeReading }>('scope-get', {});
		if (res.success && res.data?.scope && typeof res.data.scope.workspace === 'string') {
			return res.data.scope;
		}
		return null;
	}

	// ─── A mounted instance ────────────────────────────────────────────────────────

	async refresh(): Promise<void> {
		const context = this.context;
		if (!context || this.refreshing) return;
		const hadFocus = this.shadowRoot?.activeElement === this.#find('.refresh');
		this.refreshing = true;
		this.refreshStatus = '';
		const result = await context.client.call('app-instance-refresh', {
			instance: context.instance,
		});
		if (!this.isConnected) return;
		await this.load();
		this.refreshing = false;
		this.refreshStatus = result.success
			? 'Refreshed.'
			: `Refresh failed: ${String(result.error?.code ?? 'no error given')}`;
		if (hadFocus) void Updates.next().then(() => focusIfLost(this.#find('.refresh')));
	}
}

for (const name of [
	'app',
	'mounted',
	'mountedViews',
	'instanceError',
	'loadFailure',
	'loading',
	'activeTab',
	'commands',
	'visible',
	'filter',
	'filterStatus',
	'selected',
	'outdated',
	'noInput',
	'jsonMode',
	'jsonText',
	'jsonError',
	'running',
	'refreshing',
	'refreshStatus',
	'status',
	'actionStatus',
	'labels',
	'history',
	'activity',
	'activityLoading',
	'activityStatus',
	'pendingConfirmations',
	'hasCopilotProvider',
]) {
	observable(LoamConsole.prototype, name);
}
observable(LoamConsole.prototype, 'context');

export const consoleDefinition = {
	name: 'loam-console',
	template,
	styles: consoleStyles,
} as const;

/** What the console's shadow roots use, each defined globally by its module (5.4). */
const INNER_ELEMENTS = [
	'violet-button',
	'violet-checkbox',
	'violet-listbox',
	'violet-option',
	'violet-select',
	'violet-spinner',
	'violet-text-area',
	'violet-text-field',
] as const;

/**
 * Define `loam-console` globally, and with its elements in `registry` when given: the mount's, whose
 * lookup does not fall through to the global one. Idempotent, per registry.
 */
export async function defineConsole(registry?: CustomElementRegistry): Promise<void> {
	if (!customElements.get(consoleDefinition.name)) {
		await LoamConsole.define(consoleDefinition);
	}
	if (!registry) return;
	for (const name of [consoleDefinition.name, ...INNER_ELEMENTS]) {
		const type = customElements.get(name);
		const definition = type && FASTElementDefinition.getByType(type);
		if (!definition) throw new TypeError(`The console's element '${name}' has no definition`);
		definition.define(registry);
	}
}
