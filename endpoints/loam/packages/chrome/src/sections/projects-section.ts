/**
 * @fileoverview `loam-projects-section` (phase 2 specification, 7.7), in the `sections` chunk: main's
 * projects section. At workspace level, the list: `h1` Projects, the hub (`project-hub.ts`), which finds and groups the
 * projects and says who last worked on each, and `New project`'s inline form, whose refusal shows beside its field. In a project, its home: the name, what it is for and who for, its status and
 * access, Edit, Archive or Restore, where it stands (`project-review.ts`), then one card per app with a summary, from
 * `project-summary-get`.
 *
 * Trust (13, architecture section 7): the shell never reads an app's resources, only what each summary
 * returns, which the kernel read by hand. Every text here is a binding, never markup, and every link is
 * a URL formatted by the scheme, which the router turns into commands: navigation, never execution.
 */

import { FASTElement, html, observable, Updates, when } from '@lushly-dev/fast-element';
import type {
	KernelEvent,
	LoamKernel,
	ProjectSummaryResult,
	ProjectSummaryRow,
	ProjectV1,
	ResourceLinkV1,
} from '@lushly-dev/loam-kernel';
import type { CommandResult, DocumentRecordV1, DocumentTypeV1 } from '@lushly-dev/loam-sdk';
import '@lushly-dev/violet-elements/button/define';
import '@lushly-dev/violet-elements/text-field/define';
import '@lushly-dev/violet-elements/progress/define';
import type { VioletTextField } from '@lushly-dev/violet-elements/text-field';
import type { LoamShell } from '../elements/shell.js';
import { ONE_OFFS } from '../new/one-offs.js';
import { oneOffs, PURPOSE, sayWhy } from '../new/shared-project.js';
import { type ProjectLookup, resourceLinkUrl } from '../resource-link.js';
import { formatRoute } from '../route-format.js';
import {
	type CardView,
	cardOf,
	type DocumentsCardView,
	dateOf,
	documentsCardOf,
	isoOf,
	numberOf,
	REPORT,
	sentences,
} from './cards.js';
import { changesDocuments } from './dom.js';
import type { HubChoices, HubHost, LoamProjectHub } from './project-hub.js';
import type { LoamProjectReview, ReviewHost } from './project-review.js';
import { styles } from './section-styles.js';

const SLUG_HELP =
	"Up to 63 lower-case letters, digits and inner hyphens. It is the project's address and cannot change; left empty, it comes from the name.";

const NAME_HELP = '1 to 80 characters.';

const FIELDS = ['name', 'customer', 'purpose', 'slug'] as const;
type Field = (typeof FIELDS)[number];
const NO_ERRORS: Readonly<Record<Field | 'form', string>> = {
	name: '',
	customer: '',
	purpose: '',
	slug: '',
	form: '',
};

/** What the hub shows a person who has chosen nothing. */
const ALL: HubChoices = { query: '', status: 'active', arrange: 'customer' };

/** Where a `project-create` or `project-update` refusal belongs. */
const FIELD_OF: Readonly<Record<string, Field>> = {
	PROJECT_NAME_INVALID: 'name',
	PROJECT_CUSTOMER_INVALID: 'customer',
	PROJECT_PURPOSE_INVALID: 'purpose',
	PROJECT_SLUG_INVALID: 'slug',
	PROJECT_SLUG_UNAVAILABLE: 'slug',
};

/** A field that both forms have. No text is bound: a read while a person types would write over it (`openForm`). */
const field = (key: 'customer' | 'purpose', label: string, most: number, help: string) =>
	html<LoamProjectsSection>`
		<violet-text-field
			data-ref="${key}Field"
			label="${label}"
			maxlength="${most}"
			?invalid="${(x) => x.errors[key] !== ''}"
			supporting-text="${help}"
			error-text="${(x) => (x.errors[key] ? `Error: ${x.errors[key]}` : '')}"
		></violet-text-field>
	`;
const forWhom = html<LoamProjectsSection>`
	${field('customer', 'Customer', 80, "Who it is for. Leave it empty for the team's own work.")}
	${field('purpose', 'Purpose', 280, 'What it is for, in a sentence.')}
`;

const createForm = html<LoamProjectsSection>`
	<form
		id="create"
		class="form"
		aria-labelledby="create-heading"
		@submit="${(x, c) => x.submitCreate(c.event)}"
		@keydown="${(x, c) => x.formKey(c.event as KeyboardEvent, () => x.create())}"
	>
		<h2 id="create-heading">New project</h2>
		<violet-text-field
			data-ref="nameField"
			label="Name"
			required
			maxlength="80"
			?invalid="${(x) => x.errors.name !== ''}"
			supporting-text="${NAME_HELP}"
			error-text="${(x) => (x.errors.name ? `Error: ${x.errors.name}` : '')}"
		></violet-text-field>
		${forWhom}
		<violet-text-field
			data-ref="slugField"
			label="Slug"
			?invalid="${(x) => x.errors.slug !== ''}"
			supporting-text="${SLUG_HELP}"
			error-text="${(x) => (x.errors.slug ? `Error: ${x.errors.slug}` : '')}"
		></violet-text-field>
		<p class="failure" role="alert" ?hidden="${(x) => !x.errors.form}">${(x) => x.errors.form}</p>
		<div class="actions">
			<violet-button appearance="primary" ?disabled="${(x) => x.busy}" @click="${(x) => x.create()}"
				>Create</violet-button
			>
			<violet-button appearance="secondary" @click="${(x) => x.closeForm()}">Cancel</violet-button>
		</div>
	</form>
`;

/** The list is the hub's, whose chunk upgrades it: the button is beside its search, and the form under both. */
const list = html<LoamProjectsSection>`
	<h1 id="heading" tabindex="-1">Projects</h1>
	<loam-project-hub data-ref="hub">
		<violet-button
			slot="action"
			data-ref="oneOffsButton"
			appearance="secondary"
			title="${PURPOSE}"
			?disabled="${(x) => x.busy}"
			@click="${(x) => x.openOneOffs()}"
			>${ONE_OFFS.name}</violet-button
		>
		<violet-button
			slot="action"
			data-ref="newButton"
			appearance="primary"
			aria-expanded="${(x) => String(x.formOpen)}"
			@click="${(x) => x.openForm()}"
			><violet-icon slot="before" icon="system/plus" decorative></violet-icon>New project</violet-button
		>
		${when((x) => x.formOpen, createForm)}
		${when((x) => x.empty, html<LoamProjectsSection>`<p class="empty">No projects yet</p>`)}
	</loam-project-hub>
`;

const editForm = html<LoamProjectsSection>`
	<form
		id="edit"
		class="form"
		aria-labelledby="edit-heading"
		@submit="${(x, c) => x.submitEdit(c.event)}"
		@keydown="${(x, c) => x.formKey(c.event as KeyboardEvent, () => x.edit())}"
	>
		<h2 id="edit-heading">Edit project</h2>
		<violet-text-field
			data-ref="nameField"
			label="Name"
			required
			maxlength="80"
			?invalid="${(x) => x.errors.name !== ''}"
			supporting-text="Its address stays the same."
			error-text="${(x) => (x.errors.name ? `Error: ${x.errors.name}` : '')}"
		></violet-text-field>
		${forWhom}
		<p class="failure" role="alert" ?hidden="${(x) => !x.errors.form}">${(x) => x.errors.form}</p>
		<div class="actions">
			<violet-button appearance="primary" ?disabled="${(x) => x.busy}" @click="${(x) => x.edit()}"
				>Save</violet-button
			>
			<violet-button appearance="secondary" @click="${(x) => x.closeForm()}">Cancel</violet-button>
		</div>
	</form>
`;

const home = html<LoamProjectsSection>`
	<header class="head">
		<h1 id="heading" tabindex="-1" dir="auto">${(x) => x.project?.name}</h1>
		<div class="actions">
			<violet-button
				data-ref="editButton"
				appearance="secondary"
				aria-expanded="${(x) => String(x.formOpen)}"
				@click="${(x) => x.openForm()}"
				>Edit</violet-button
			>
			<violet-button appearance="secondary" @click="${(x) => void x.shell?.copyForAgent({ project: x.project?.slug })}">Copy for an agent</violet-button>
			${when(
				(x) => x.project?.status !== 'archived',
				html<LoamProjectsSection>`<violet-button
					data-ref="archiveButton"
					appearance="secondary"
					?disabled="${(x) => x.busy}"
					@click="${(x) => x.setStatus('project-archive')}"
					>Archive</violet-button
				>`
			)}
			${when(
				(x) => x.project?.status === 'archived',
				html<LoamProjectsSection>`<violet-button
					appearance="primary"
					?disabled="${(x) => x.busy}"
					@click="${(x) => x.setStatus('project-restore')}"
					>Restore</violet-button
				>`
			)}
		</div>
		<p class="failure action-error" role="alert" ?hidden="${(x) => !x.actionError}">${(x) => x.actionError}</p>
	</header>
	${when((x) => x.formOpen, editForm)}
	<loam-project-review data-ref="review">
		${when(
			(x) => Boolean(x.project?.purpose),
			html<LoamProjectsSection>`<p class="purpose" dir="auto">${(x) => x.project?.purpose}</p>`
		)}
	</loam-project-review>
	<dl class="facts">
		<div><dt>Customer</dt><dd dir="auto">${(x) => x.project?.customer ?? "None: the team's own work"}</dd></div>
		<div><dt>Status</dt><dd>${(x) => (x.project?.status === 'archived' ? 'Archived: it refuses changes until it is restored' : 'Active')}</dd></div>
		<div>
			<dt>Access</dt>
			<dd>${(x) => (x.project?.access.mode === 'restricted' ? `Restricted to its members${x.project.status === 'active' ? '. Everyone sees its name' : ''}` : 'Everyone in the workspace')}</dd>
		</div>
	</dl>
	<p class="all"><a href="${(x) => x.allUrl}">All projects</a></p>
	${when(
		(x) => !x.loaded,
		// Indeterminate (`value=""`); its label is the visible text and the bar's name, so reduced motion,
		// which slows the bar and never stops it, still shows loading as text (design.md, Motion).
		html<LoamProjectsSection>`<violet-progress label="Loading the summaries…" value=""></violet-progress>`
	)}
	${when(
		(x) => x.loaded && x.cards.length === 0 && x.parts === 0,
		html<LoamProjectsSection>`<p class="empty">No app summarizes this project yet</p>`
	)}
	<div class="cards" data-ref="cards"></div>
	<div data-ref="documents"></div>
`;

/** The region is busy while it reads; its live lines are beside it, so nothing they say waits for the read. */
const template = html<LoamProjectsSection>`
	<section class="section" aria-labelledby="heading" aria-busy="${(x) => String(!x.loaded)}">
		${when((x) => x.view === 'list', list)}
		${when((x) => x.view === 'home' && x.project !== null, home)}
	</section>
	<p class="failure read-failure" role="alert" ?hidden="${(x) => !x.failure}">${(x) => x.failure}</p>
	<p class="said" role="status">${(x) => x.status}</p>
`;

type Status = 'project-archive' | 'project-restore';

export class LoamProjectsSection extends FASTElement {
	kernel: LoamKernel | null = null;
	/** The shell around it, whose copilot a project's home may ask. */
	shell: LoamShell | null = null;
	/** The deployment's root, absolute, for the URLs the scheme formats (6.2). */
	base = '';
	declare workspace: string;
	/** `list` at workspace level; `home` in a project, which is the active one. */
	declare view: 'list' | 'home';
	declare project: ProjectV1 | null;
	/** Every project the person can open, on a home: what its links name. */
	projects: ProjectV1[] = [];
	declare cards: CardView[];
	/** The home's `Documents` card, the shell's, not an app's summary (documents specification, 8.3). */
	declare documents: DocumentsCardView | null;
	/** How many parts the home's project is made of: with some, they say what is in it, in place of that card. */
	declare parts: number;
	declare loaded: boolean;
	/** Whether there is no project for the person to open. */
	declare empty: boolean;
	/** What the person chose in the hub, kept while they visit a project. */
	choices: HubChoices = ALL;
	declare formOpen: boolean;
	declare busy: boolean;
	declare errors: Record<Field | 'form', string>;
	/** The section's own live region: what an action did, which focus alone would not say. */
	declare status: string;
	/** Why the section could not read, shown in place of what it would have (T1). */
	declare failure: string;
	/** Why Archive or Restore was refused, beside the actions (A5). */
	declare actionError: string;

	/** An element of the template by its `data-ref`: no `ref` directive, so this chunk shares less with first paint. */
	#ref<T extends HTMLElement>(name: string): T | null {
		return this.shadowRoot?.querySelector<T>(`[data-ref="${name}"]`) ?? null;
	}
	get nameField() {
		return this.#ref<VioletTextField>('nameField');
	}
	get slugField() {
		return this.#ref<VioletTextField>('slugField');
	}
	get customerField() {
		return this.#ref<VioletTextField>('customerField');
	}
	get purposeField() {
		return this.#ref<VioletTextField>('purposeField');
	}
	get newButton() {
		return this.#ref('newButton');
	}
	get editButton() {
		return this.#ref('editButton');
	}
	get archiveButton() {
		return this.#ref('archiveButton');
	}

	#reads = 0;
	/** A read soon to begin or still running, and whether something changed since it began. */
	#later: ReturnType<typeof setTimeout> | undefined;
	#stale = false;
	#unsubscribe: (() => void) | null = null;
	/** Whether the empty list opened its form already, so a person's Cancel keeps it closed (A3). */
	#emptyOpened = false;
	/** What the section's own archive said, kept across the scope move it causes, which clears the rest. */
	#carried = '';
	/** Whether this home's first read says what it found, once it has ended and focus is in the section. */
	#announce = false;
	/** Whether the sync that showed this home moves focus to its heading, which may come after the read. */
	#focusing = false;
	/** Another at each list or home shown and each form opened or closed: whether a write ends where it was asked for. */
	#place = {};
	/** Another once the actor changes: what a write did is told to the person who asked for it alone (T3). */
	#person = {};
	/** The project as Edit opened with it: what the person changed is told from this, never from a later read. */
	#editing: ProjectV1 | null = null;

	constructor() {
		super();
		this.workspace = '';
		this.view = 'list';
		this.project = null;
		this.cards = [];
		this.documents = null;
		this.parts = 0;
		this.loaded = false;
		this.empty = false;
		this.failure = '';
		this.#left();
	}

	override connectedCallback(): void {
		super.connectedCallback();
		this.#unsubscribe ??= this.kernel?.subscribe((event) => this.#heard(event)) ?? null;
	}

	override disconnectedCallback(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = null;
		clearTimeout(this.#later);
		this.#later = undefined;
		super.disconnectedCallback();
	}

	get allUrl(): string {
		return formatRoute(
			{ kind: 'section', workspace: this.workspace, section: 'projects', rest: [] },
			this.base
		);
	}

	/**
	 * Show `view`, for `project` when it is the home; read what it shows. `focusing` says that the sync puts
	 * focus on the heading once this resolves, so the read's result waits for it.
	 */
	async show(
		view: 'list' | 'home',
		project: ProjectV1 | null,
		workspace: string,
		focusing = false
	): Promise<void> {
		const changed = view !== this.view || project?.id !== this.project?.id;
		this.workspace = workspace;
		this.view = view;
		this.project = project;
		if (changed) {
			this.#left();
			this.cards = [];
			this.documents = null;
			this.parts = 0;
			this.loaded = false;
			this.#announce = view === 'home';
			this.#focusing = focusing;
			this.failure = '';
		}
		// Not awaited: a summary may take its whole deadline, and the section follows the next change meanwhile.
		void this.read();
		await Updates.next();
	}

	/** Read the list, or the home's project and summaries, again; a later read wins over an earlier one. */
	async read(): Promise<void> {
		const kernel = this.kernel;
		if (!kernel) return;
		const read = ++this.#reads;
		try {
			if (this.view === 'list') {
				const hub = await this.#hub();
				// The hub's chunk, still loading, may let two reads go on in either order: only the latest asks.
				if (!hub || read !== this.#reads) return;
				const held = await hub.read();
				if (read !== this.#reads) return;
				if (held !== undefined) this.empty = held === 0;
				// "No projects yet, with the form open" (7.7): opened once, with focus left where it is (A3).
				if (this.empty && !this.#emptyOpened) {
					this.#emptyOpened = true;
					this.formOpen = true;
				}
			} else if (this.project) {
				// Beside the summaries, any of which may take its whole deadline.
				const review = this.#review().then((element) => element?.read());
				review.catch(() => {});
				const listed = await kernel.call<{ projects: ProjectV1[] }>('project-list', {
					status: 'all',
				});
				if (read !== this.#reads) return;
				this.projects = listed.data?.projects ?? [];
				const summary = await kernel.call<ProjectSummaryResult>('project-summary-get', {
					project: this.project.id,
				});
				if (read !== this.#reads) return;
				if (summary.success && summary.data) {
					this.project = summary.data.project as ProjectV1;
					this.cards = summary.data.summaries.map((row) => this.#safeCard(row));
				} else {
					this.cards = [];
				}
				const parts = (await review) ?? this.parts;
				if (read !== this.#reads) return;
				const documents = parts > 0 ? null : await this.#readDocuments(kernel, this.project);
				if (read !== this.#reads) return;
				this.parts = parts;
				this.documents = documents;
			}
			this.failure = '';
		} catch (cause) {
			if (read !== this.#reads) return;
			// The section says so, and is no longer loading, whatever threw (T1).
			this.failure = `The projects could not be read: ${String((cause as Error)?.message ?? cause).slice(0, 200)}`;
			reportError(cause);
		}
		this.loaded = true;
		await this.paint();
		// The read's result, heard where focus alone would say nothing of it: "4 summaries", said now if
		// focus is in the section, or by `focusHeading` if the sync is about to put it there.
		if (this.#announce && this.view === 'home') {
			if (this.matches(':focus-within')) this.#sayCount();
			else if (!this.#focusing) this.#announce = false;
		}
	}

	/**
	 * Read again, soon: a person typing in a document changes it often. One read at a time, and what changes during one asks
	 * for another after it, so a slow one is still shown.
	 */
	#readSoon(): void {
		this.#stale = true;
		this.#later ??= setTimeout(async () => {
			this.#stale = false;
			await this.read();
			this.#later = undefined;
			if (this.#stale && this.isConnected) this.#readSoon();
		}, 1000);
	}

	/** For the hub, whose words the section's live region says. */
	say(text: string): void {
		this.status = text;
	}

	/** The list's hub, once its chunk has loaded; none once the person has left the list, or the section. */
	async #hub(): Promise<LoamProjectHub | null> {
		const { defineHub } = await import('./project-hub.js');
		await defineHub();
		await Updates.next();
		// Outside the page, its element has not become a hub: it does when the person is back, and is asked then.
		const hub = this.isConnected ? this.#ref<LoamProjectHub>('hub') : null;
		if (hub && this.kernel) hub.host = this as HubHost;
		return hub;
	}

	/** The home's review, once its chunk has loaded; none once the person has left the home. */
	async #review(): Promise<LoamProjectReview | null> {
		const { defineReview } = await import('./project-review.js');
		await defineReview();
		await Updates.next();
		// Outside the page, as the hub's above.
		const review = this.isConnected ? this.#ref<LoamProjectReview>('review') : null;
		if (review && this.kernel) review.host = this as ReviewHost;
		return review;
	}

	/**
	 * The `Documents` card: per type the project allows, its count and the five most recent, by
	 * `document-list` at the project (documents specification, 8.3), without what its app no longer has; none when no type
	 * is registered.
	 */
	async #readDocuments(kernel: LoamKernel, project: ProjectV1): Promise<DocumentsCardView | null> {
		const scope = { workspace: this.workspace, project: project.id };
		const types = await kernel.call<{ types: DocumentTypeV1[] }>(
			'document-type-list',
			{},
			{ scope }
		);
		if (!types.success || !types.data || types.data.types.length === 0) return null;
		const lookup = this.#lookup();
		return {
			types: await Promise.all(
				types.data.types.map(async (type) => {
					const listed = await kernel.call<{ documents: DocumentRecordV1[]; total: number }>(
						'document-list',
						{ type: type.id, limit: 5, gone: false },
						{ scope }
					);
					return {
						title: type.title,
						icon: type.icon,
						total: listed.data?.total ?? 0,
						recent: (listed.data?.documents ?? []).map((record) => ({
							label: record.title,
							url: resourceLinkUrl(
								{ kind: 'document', document: record.id, scope: record.scope },
								this.base,
								lookup
							),
							updated: dateOf(record.updatedAt),
							iso: isoOf(record.updatedAt),
						})),
					};
				})
			),
		};
	}

	/** One row's card, or its error alone: a row that cannot be shown never fails the others (T1). */
	#safeCard(row: ProjectSummaryRow): CardView {
		try {
			return this.#cardOf(row);
		} catch {
			return this.#cardOf({
				instance: row.instance,
				title: row.title,
				icon: row.icon,
				error: {
					code: 'PROJECT_SUMMARY_INVALID',
					message: `${row.title} returned a summary the shell cannot show`,
					suggestion: REPORT,
				},
			});
		}
	}

	/** The table's rows and the home's cards, built again from what the section holds. */
	async paint(): Promise<void> {
		await Updates.next();
		this.#ref('cards')?.replaceChildren(...this.cards.map(cardOf));
		this.#ref('documents')?.replaceChildren(
			...(this.documents ? [documentsCardOf(this.documents)] : [])
		);
	}

	cardsChanged(): void {
		void this.paint();
	}
	documentsChanged(): void {
		void this.paint();
	}
	viewChanged(): void {
		void this.paint();
	}

	focusHeading(): void {
		this.shadowRoot?.querySelector<HTMLElement>('h1')?.focus();
		// A read that ended before focus arrived says its result now, once (item 3).
		if (this.#announce && this.loaded && this.view === 'home') this.#sayCount();
	}

	/** Say how many parts are ready, or how many summaries the home shows, once per home, unless something else is being said. */
	#sayCount(): void {
		this.#announce = false;
		this.#focusing = false;
		const count = this.cards.length;
		if (!this.status && !this.failure)
			this.status =
				this.#ref<LoamProjectReview>('review')?.summary ||
				(count === 1 ? '1 summary' : `${numberOf(count)} summaries`);
	}

	#lookup(): ProjectLookup {
		const projects = this.projects;
		return {
			workspace: this.workspace,
			slugOf: (id) => projects.find((project) => project.id === id)?.slug,
		};
	}

	#cardOf(row: ProjectSummaryRow): CardView {
		const lookup = this.#lookup();
		const scope = {
			workspace: this.workspace,
			...(this.project ? { project: this.project.id } : {}),
		};
		const url = (link: ResourceLinkV1 | undefined) =>
			link === undefined ? undefined : resourceLinkUrl(link, this.base, lookup);
		return {
			row,
			// The card's heading opens the app in this project: the shell's own link, by the scheme.
			url: resourceLinkUrl({ kind: 'app', instance: row.instance, scope }, this.base, lookup),
			recent: (row.summary?.recent ?? []).map((item) => ({
				label: item.title,
				url: url(item.link),
				updated: item.updatedAt === undefined ? '' : dateOf(item.updatedAt),
				iso: item.updatedAt === undefined ? '' : isoOf(item.updatedAt),
			})),
			links: (row.summary?.links ?? []).map((item) => ({ label: item.label, url: url(item.link) })),
		};
	}

	#heard(event: KernelEvent): void {
		// A call that raised or ended a question for the person, which may itself have failed.
		if (event.inbox && this.view === 'home') this.#readSoon();
		// From anyone: a project changed, an app was enabled or disabled, or the actor changed.
		if (!event.success || !event.mutation) return;
		// What an action said goes with the actor that made it: a signed-out person sees no restricted name (T3),
		// nor does the next person after a change no command made (phase 3 specification, 4.4; #864).
		if (event.personChanged || event.command.startsWith('auth-')) {
			this.#person = {};
			this.#carried = '';
			this.#left();
			this.choices = ALL;
			this.#ref<LoamProjectHub>('hub')?.forget?.();
		} else if (event.actorChanged) {
			// The same person with another role, which may settle at any moment, inside their own create too: they keep the
			// form they type in, and not the line, which may name a project now closed to them.
			this.status = this.#carried = '';
		}
		if (event.actorChanged || /^(project-|workspace-app-set$|auth-)/.test(event.command))
			void this.read();
		// Both views say who last worked on what, as they work, and a home what waits for the person. A hosted page's new
		// copy of the server's projects may leave out one closed to them.
		else if (
			event.command === 'trust-record-settle' ||
			changesDocuments(event) ||
			(this.view === 'home' && event.command.startsWith('notification-'))
		)
			this.#readSoon();
	}

	/** The person is somewhere else in the section, a new form or none, so a write still running holds up nothing here. */
	#moved(formOpen = false): void {
		this.#place = {};
		this.busy = false;
		this.formOpen = formOpen;
		this.errors = NO_ERRORS;
	}

	/** Another list, home or person: nothing of the last one's form, its words or what was said stays. */
	#left(): void {
		this.#moved();
		this.#ref<LoamProjectReview>('review')?.forget?.();
		// Blank as well as closed, since the empty list may open the form again before it is gone.
		for (const key of FIELDS) {
			const field = this[`${key}Field`];
			if (field) field.value = '';
		}
		this.#emptyOpened = false;
		this.actionError = '';
		this.status = this.#carried;
		this.#carried = '';
	}

	/** Show what a write answered on the project's home, unless the home has read something newer since. */
	#took(saved: ProjectV1): void {
		if (this.project?.id === saved.id && this.project.updatedAt <= saved.updatedAt)
			this.project = saved;
	}

	/** What the form's fields hold, to tell whether the person typed on while it was saved. */
	#typed(): string {
		return JSON.stringify(FIELDS.map((key) => this[`${key}Field`]?.value));
	}

	/**
	 * Run a write of `name`, and say `here` when it ends where it was asked for. One that ends elsewhere, its form closed
	 * or its page left, says in the status line what it did and changes nothing else; `null` when there is no more to do,
	 * as when that is of a project the person can no longer open, whose name the line must not hold.
	 */
	async #write<T>(
		command: string,
		input: { project?: string; name?: string },
		name: string
	): Promise<{ result: CommandResult<T>; here: boolean } | null> {
		const kernel = this.kernel;
		if (!kernel || this.busy) return null;
		const place = this.#place;
		const person = this.#person;
		this.busy = true;
		let result: CommandResult<T>;
		try {
			result = await kernel.call<T>(command, input);
		} finally {
			if (place === this.#place) this.busy = false;
		}
		const { project } = input;
		if (
			place !== this.#place &&
			project &&
			!(await kernel.call('project-get', { project })).success
		)
			return null;
		if (person !== this.#person) return null;
		const here = place === this.#place;
		if (!result.success && !here) {
			this.status = `${name}: ${sentences(result.error?.message ?? 'That did not work', result.error?.suggestion)}`;
			return null;
		}
		return { result, here };
	}

	/** The shared project's home, which its scope shows: an archived one's too, where it is restored. */
	async openOneOffs(): Promise<void> {
		const call = this.kernel?.personCall();
		if (!call) return;
		const there = await oneOffs(call);
		const went = there.data ? await call('scope-set', { project: there.data.id }) : there;
		if (!went.success) sayWhy(call, `${ONE_OFFS.name} could not be opened`, went.error);
	}

	/** New project and Edit are toggles: a second press closes the form. */
	async openForm(): Promise<void> {
		if (this.formOpen) {
			await this.closeForm();
			return;
		}
		this.#moved(true);
		const project = this.project;
		this.#editing = project;
		await Updates.next();
		if (project)
			for (const key of ['name', 'customer', 'purpose'] as const) {
				const field = this[`${key}Field`];
				if (field) field.value = project[key] ?? '';
			}
		this.nameField?.focus();
	}

	async closeForm(): Promise<void> {
		this.#moved();
		await Updates.next();
		(this.view === 'list' ? this.newButton : this.editButton)?.focus();
	}

	submitCreate(event: Event): void {
		event.preventDefault();
		void this.create();
	}

	submitEdit(event: Event): void {
		event.preventDefault();
		void this.edit();
	}

	/**
	 * Enter in a field submits, as a native form's would, since a field's input is in its own shadow root;
	 * Escape closes the form, focus returning to the button that opened it.
	 */
	formKey(event: KeyboardEvent, submit: () => Promise<void>): boolean {
		if (event.key === 'Escape') {
			event.stopPropagation();
			void this.closeForm();
			return false;
		}
		if (event.key !== 'Enter' || (event.target as Element).localName !== 'violet-text-field') {
			return true;
		}
		event.preventDefault();
		void submit();
		return false;
	}

	/** A refusal beside its field, which takes focus; any other in the form's alert. */
	async #refused(
		error: { code: string; message: string; suggestion?: string } | undefined
	): Promise<void> {
		const field = FIELD_OF[error?.code ?? ''];
		// A slug made from the name, which the person never typed, is explained as that.
		const derived =
			error?.code === 'PROJECT_SLUG_INVALID' &&
			this.view === 'list' &&
			!this.slugField?.value.trim();
		const message = derived
			? 'The name gives no address of its own. Type a slug of up to 63 lower-case letters, digits and inner hyphens.'
			: sentences(error?.message ?? 'That did not work', error?.suggestion);
		this.errors = { ...NO_ERRORS, [field ?? 'form']: message };
		await Updates.next();
		this[`${field ?? 'name'}Field`]?.focus();
	}

	async create(): Promise<void> {
		const name = this.nameField?.value ?? '';
		const slug = this.slugField?.value.trim() ?? '';
		const customer = this.customerField?.value.trim();
		const purpose = this.purposeField?.value.trim();
		const typed = this.#typed();
		const chosen = this.choices;
		const input = {
			name,
			...(slug ? { slug } : {}),
			...(customer ? { customer } : {}),
			...(purpose ? { purpose } : {}),
		};
		const ended = await this.#write<ProjectV1>('project-create', input, name);
		if (!ended) return;
		if (!ended.result.success) return this.#refused(ended.result.error);
		const created = ended.result.data as ProjectV1;
		this.status = `${created.name} created`;
		// The next one, begun before this one was made, keeps its form and its words.
		if (!ended.here || typed !== this.#typed()) return;
		this.#moved();
		this.empty = false;
		const place = this.#place;
		await Updates.next();
		// The form took its focus with it. A person whose focus is somewhere else, or who has begun another form, is left there.
		const here = () => {
			const { activeElement, body } = this.ownerDocument;
			return place === this.#place && (!activeElement || activeElement === body);
		};
		// Its row, with any choice that hides it cleared, unless the person chose while it was saved; or New project, never
		// the page (A4). What the save says to every page reads the list again.
		if (await this.#ref<LoamProjectHub>('hub')?.reveal(created, chosen, here)) return;
		if (here()) this.newButton?.focus();
	}

	/** Save the fields the person changed; an empty customer or purpose is none. */
	async edit(): Promise<void> {
		const project = this.#editing;
		if (!project) return;
		const name = this.nameField?.value ?? '';
		const changes: Record<string, string | null> = name === project.name ? {} : { name };
		for (const key of ['customer', 'purpose'] as const) {
			const text = this[`${key}Field`]?.value.trim() || null;
			if (text !== (project[key] ?? null)) changes[key] = text;
		}
		if (Object.keys(changes).length === 0) return this.closeForm();
		const typed = this.#typed();
		const ended = await this.#write<ProjectV1>(
			'project-update',
			{ project: project.id, ...changes },
			project.name
		);
		if (!ended) return;
		if (!ended.result.success) return this.#refused(ended.result.error);
		const saved = ended.result.data as ProjectV1;
		this.#took(saved);
		this.status = `Saved ${saved.name}`;
		if (!ended.here) return;
		if (typed === this.#typed()) return this.closeForm();
		// Typed on since: the form stays, and saves next what differs from what it opened with and has sent since. The rest
		// of the answer may be another writer's, which the form does not show and must not undo.
		this.#editing = { ...project, ...changes };
	}

	/**
	 * Archive or restore the home's project. Archiving the active project moves the scope to the workspace
	 * (4.3), so the section shows the list then, and its heading takes focus; a restore keeps the home, with
	 * focus on Archive, which replaces Restore.
	 */
	async setStatus(command: Status): Promise<void> {
		const project = this.project;
		if (!project) return;
		this.actionError = '';
		const ended = await this.#write<{ project: ProjectV1 }>(
			command,
			{ project: project.id },
			project.name
		);
		if (!ended) return;
		const { result, here } = ended;
		if (!result.success) {
			// Beside the actions, seen and heard (A5).
			this.actionError = `Error: ${sentences(result.error?.message ?? 'That did not work', result.error?.suggestion)}`;
			return;
		}
		const done = result.data?.project ?? project;
		const archived = command === 'project-archive';
		const said = `${done.name} ${archived ? 'archived' : 'restored'}`;
		this.status = said;
		// An archive of the home's project moves the scope (4.3); the list it shows says this still.
		if (here && archived) this.#carried = said;
		this.#took(done);
		// Once enabled again: Archive replaces Restore and takes focus. An archive leaves the home for the
		// list (4.3), whose heading the section's sync focuses.
		await Updates.next();
		if (here && !archived) this.archiveButton?.focus();
	}
}
observable(LoamProjectsSection.prototype, 'workspace');
observable(LoamProjectsSection.prototype, 'view');
observable(LoamProjectsSection.prototype, 'project');
observable(LoamProjectsSection.prototype, 'cards');
observable(LoamProjectsSection.prototype, 'documents');
observable(LoamProjectsSection.prototype, 'parts');
observable(LoamProjectsSection.prototype, 'loaded');
observable(LoamProjectsSection.prototype, 'empty');
observable(LoamProjectsSection.prototype, 'formOpen');
observable(LoamProjectsSection.prototype, 'busy');
observable(LoamProjectsSection.prototype, 'errors');
observable(LoamProjectsSection.prototype, 'status');
observable(LoamProjectsSection.prototype, 'failure');
observable(LoamProjectsSection.prototype, 'actionError');

export const projectsSectionDefinition = {
	name: 'loam-projects-section',
	template,
	styles,
} as const;
