/**
 * @fileoverview `loam-shell`: the grid that hosts the parts, and the controller that binds them
 * to the kernel (phase 0 specification, sections 5 and 7). It holds no layout state of its own:
 * it re-reads `layout-get`, `appearance-get` and `auth-session-get` after the events that change
 * them, sets the three state properties through CSSOM, and turns every person's action into a
 * command.
 */

import { FASTElement, html, observable, ref, Updates, when } from '@lushly-dev/fast-element';
import {
	APPEARANCE_QUERIES,
	type AppearanceV0,
	type AppSummary,
	createDefaultAppearance,
	createDefaultLayout,
	KERNEL_INTERFACE_VERSION,
	type KernelEvent,
	type KeybindingInForceV1,
	LAYOUT_DEFAULTS_V0,
	type LayoutPatchV0,
	type LayoutStateV0,
	type LoamKernel,
	type ShellKeyAction,
} from '@lushly-dev/loam-kernel';
import type { SurfaceHostV1 } from '../editor/editor-frame.js';
import { afterFirstFrame } from '../first-frame.js';
import {
	focusHolds,
	isMacPlatform,
	nextPart,
	type PartName,
	type PendingChord,
	pressKey,
	toggleInput,
} from '../keyboard.js';
import {
	LAYOUT_CLASS_QUERIES,
	type LayoutClass,
	layoutClassFor,
	type PresentationV0,
	presentLayout,
} from '../layout-class.js';
import { RailBands } from '../rail/rail-bands.js';
import type { CopyTargetV1 } from '../reference.js';
import type { ResizeDetail } from '../resize.js';
import { createRouter, homeOf, type RouterV1, type RouteV1 } from '../router.js';
import type { StateProperty } from '../state-properties.js';
import { applyAppearance } from '../theme.js';
import type { MainStateV1, UrlSyncV1 } from '../url-sync.js';
import { APP_OPEN_EVENT, SECTION_OPEN_EVENT } from './app-entry.js';
import { ACTION_EVENT, type ChromeAction, deepActiveElement, type ShellPart } from './events.js';
import { focusPart } from './focus.js';
import { defineNotice } from './notice-loader.js';
import type { LoamPalette } from './palette.js';
import type { ShellPalette } from './palette-host.js';
import { definePalette, whenIdle } from './palette-loader.js';
import {
	type LoamProjectSwitcher,
	SWITCHER_OPEN_EVENT,
	type SwitcherOpenDetail,
} from './project-switcher.js';
import type { LoamResizeHandle } from './resize-handle.js';
import { styles } from './shell-styles.js';
import type { LoamTitlebar } from './titlebar.js';

/**
 * What the shell reads the last sequence number from at boot: a `JournalSink`, asked for its last entry alone
 * (#663). A reader that returns more, as one written before `last`, still ends with it. The range is optional, as
 * on `JournalSink`, so a caller holding a reader may still read the whole journal with `read()`.
 */
export interface JournalReader {
	read(range?: { last?: number }): Promise<readonly { seq: number }[]>;
}

/** The address the title bar's "Sign in" uses with the Mock adapter (6.5). */
export const MOCK_SIGN_IN_EMAIL = 'person@example.com';

/** What the shell asks of the app surfaces' chunk, once a deployment or an overlay needs it. */
export interface ShellApps {
	readonly modalOpen: boolean;
	syncOverlays?(): void;
	undeclared(part: 'sidebar' | 'inspector' | 'panel'): boolean;
	run(command: string): void;
	start(): Promise<void>;
	dispose(): void;
	/** The editor frame's way in (documents specification, 5.6). */
	host(): SurfaceHostV1;
}

interface SessionState {
	status: string;
	user?: { name?: string; email?: string };
}

/** A `provider` deployment, as its host tells the chrome (phase 3 specification, 2.1, 4.2). */
export interface ShellIdentity {
	/** The bound organization's slug, for display. */
	organization: string;
	/** The ways in the deployment allows (D99). */
	methods: readonly string[];
	/** What the host last read of the person's membership and the binding (2.3). */
	standing(): { member: boolean; warning?: string };
	/**
	 * Recovery's request (5.7): a link to that account's verified email, answered the same whatever it found. And the
	 * single sign-on ceremony's start with the provider `id`, which leaves the page for the deployer's sign-in.
	 */
	recover?(email: string): Promise<void>;
	recoverWith?(provider: string): Promise<void>;
}

interface ShellFailure {
	heading: string;
	message: string;
}

/** How long main stays busy for a persisted owner before saying it could not load (2.2). */
const MAIN_BUSY_MS = 15_000;
const COULD_NOT_LOAD = 'Could not load. Reload to try again.';
const NO_APPS = 'No apps yet';

const sideEmpty = {
	sidebar: "The active app's navigation will appear here.",
	inspector: 'Properties of the selection will appear here.',
	panel: 'Output and logs will appear here.',
	agents: 'No agent is set up here.',
};

const PARTS = ['sidebar', 'inspector', 'panel', 'agents'] as const;

const template = html<LoamShell>`
	${when(
		(x) => x.failure !== null,
		html<LoamShell>`<loam-notice
			heading="${(x) => x.failure?.heading}"
			message="${(x) => x.failure?.message}"
		></loam-notice>`
	)}
	${when(
		(x) => x.failure === null && x.booted,
		html<LoamShell>`
			<loam-titlebar
				data-part="titlebar"
				shortcut="${(x) => x.shortcut}"
				key-shortcut="${(x) => (x.mac ? 'Meta+K' : 'Control+K')}"
				shown-parts="${(x) => x.shownParts}"
				unread="${(x) => x.unread}"
				running-tasks="${(x) => x.runningTasks}"
				?task-panel-open="${(x) => x.tasksOpen}"
			></loam-titlebar>
			<loam-rail
				data-part="rail"
				?with-project-header="${(x) => x.presentation.sidebar === 'inline'}"
				account="${(x) => x.account}"
				persona="${(x) => x.persona}"
				?hidden="${(x) => x.presentation.layoutClass === 'compact'}"
			></loam-rail>
			<loam-sidebar
				data-part="sidebar"
				heading="Projects"
				mode="${(x) => x.presentation.sidebar}"
				?hidden="${(x) => x.presentation.sidebar === 'closed'}"
			>
				<loam-empty-state message="${(x) => (x.gate ? sideEmpty.sidebar : '')}">
					<loam-project-links :shell="${(x) => x}" ?hidden="${(x) => !!(x.gate || x.projectName)}"></loam-project-links>
				</loam-empty-state>
				<loam-resize-handle
					slot="handle"
					class="sidebar-handle"
					growth="end"
					label="Resize sidebar"
					data-resizes="sidebar"
					value="${(x) => x.layout.sidebar.width}"
					min="${() => LAYOUT_DEFAULTS_V0.sidebar.min}"
					max="${() => LAYOUT_DEFAULTS_V0.sidebar.max}"
					preset="${() => LAYOUT_DEFAULTS_V0.sidebar.default}"
					?hidden="${(x) => x.presentation.sidebar !== 'inline'}"
				></loam-resize-handle>
			</loam-sidebar>
			<loam-main
				data-part="main"
				landing="${(x) => x.landing}"
				gate="${(x) => x.gate}"
				organization="${(x) => x.identity?.organization ?? ''}"
				notice="${(x) => x.notice}"
				?busy="${(x) => x.mainBusy}"
				route="${(x) => x.route}"
				shortcut="${(x) => x.shortcut}"
				home="${(x) => x.home}"
				?inert="${(x) => x.presentation.panel === 'maximized'}"
				>
				${when((x) => x.mainBusy, html`<h1 class=announce>Opening</h1>`)}
				<div class="chooser" slot="apps" hidden>
					<h2>Workspace apps</h2><ul class="bottom"></ul>
					<h2>Project apps</h2><ul class="top"></ul>
				</div>
			</loam-main>
			<loam-inspector
				data-part="inspector"
				heading="Inspector"
				mode="${(x) => x.presentation.inspector}"
				?hidden="${(x) => x.presentation.inspector === 'closed'}"
			>
				<loam-empty-state message="${() => sideEmpty.inspector}"></loam-empty-state>
				<loam-resize-handle
					slot="handle"
					class="inspector-handle"
					growth="start"
					label="Resize inspector"
					data-resizes="inspector"
					value="${(x) => x.layout.inspector.width}"
					min="${() => LAYOUT_DEFAULTS_V0.inspector.min}"
					max="${() => LAYOUT_DEFAULTS_V0.inspector.max}"
					preset="${() => LAYOUT_DEFAULTS_V0.inspector.default}"
					?hidden="${(x) => x.presentation.inspector !== 'inline'}"
				></loam-resize-handle>
			</loam-inspector>
			<loam-panel
				data-part="panel"
				mode="${(x) => x.presentation.panel}"
				?hidden="${(x) => x.presentation.panel === 'closed'}"
			>
				<loam-empty-state message="${() => sideEmpty.panel}"></loam-empty-state>
				<loam-resize-handle
					slot="handle"
					class="panel-handle"
					growth="up"
					label="Resize panel"
					data-resizes="panel"
					value="${(x) => x.layout.panel.height}"
					min="${() => LAYOUT_DEFAULTS_V0.panel.min}"
					max="${(x) => x.panelMax}"
					preset="${() => LAYOUT_DEFAULTS_V0.panel.default}"
					?hidden="${(x) => x.presentation.panel !== 'inline'}"
				></loam-resize-handle>
			</loam-panel>
			<loam-agents
				data-part="agents"
				heading="Agents"
				mode="${(x) => x.presentation.agents}"
				?hidden="${(x) => x.presentation.agents === 'closed'}"
			>
				<loam-empty-state message="${() => sideEmpty.agents}"></loam-empty-state>
				<loam-resize-handle
					slot="handle"
					class="agents-handle"
					growth="start"
					label="Resize agents"
					data-resizes="agents"
					value="${(x) => x.layout.agents.width}"
					min="${() => LAYOUT_DEFAULTS_V0.agents.min}"
					max="${() => LAYOUT_DEFAULTS_V0.agents.max}"
					preset="${() => LAYOUT_DEFAULTS_V0.agents.default}"
					?hidden="${(x) => x.presentation.agents !== 'inline'}"
				></loam-resize-handle>
			</loam-agents>
			<loam-statusbar
				data-part="statusbar"
				?hidden="${(x) => x.presentation.layoutClass === 'compact'}"
			>
				<loam-status-item slot="end" class="journal-status" label="Journal"
					>${(x) => String(x.lastSeq)}</loam-status-item
				>
			</loam-statusbar>
			<loam-tabbar
				data-part="tabbar"
				account="${(x) => x.account}"
				persona="${(x) => x.persona}"
				?hidden="${(x) => x.presentation.layoutClass !== 'compact'}"
			></loam-tabbar>
			<loam-palette ${ref('palette')}></loam-palette>
			<span class="announce" role="status">${(x) => x.announcement}</span>
		`
	)}
`;

export class LoamShell extends FASTElement {
	declare layout: LayoutStateV0;
	declare appearance: AppearanceV0;
	declare presentation: PresentationV0;
	declare account: string;
	declare lastSeq: number;
	/** Main's "Nothing here" when the URL names nothing this person can open (6.1). */
	declare route: 'home' | 'not-found';
	declare panelMax: number;
	declare failure: ShellFailure | null;
	/** True once the first appearance, layout and session reads are in, so parts render themed. */
	declare booted: boolean;
	declare palette: LoamPalette;

	/** Main's landing heading: the empty shell's until the app surfaces say otherwise. */
	declare landing: string;
	/**
	 * Main hides its landing while a persisted owner, an app or the documents section, is on its way (2.2;
	 * documents specification, 6); a visually hidden `h1`, "Opening", heads the page meanwhile.
	 */
	declare mainBusy: boolean;
	/** The status bar's left items: the workspace's name, and the active project's, or empty (7.4). */
	declare workspaceName: string;
	declare projectName: string;
	/** The live region's text: a change of scope, and what it left (phase 2 specification, 7.8). */
	declare announcement: string;
	/** The person's unread notices, for the title bar's inbox button; the `apps` chunk keeps it (10.3). */
	declare unread: number;
	/** The person's running background tasks, for the title bar indicator (Mail step F8e, §9.1). */
	declare runningTasks: number;
	/** Whether the background tasks panel is open (Mail step F8e, §9.1). */
	declare tasksOpen: boolean;
	/** The active persona's title beside the name, empty for `default` (phase 3 specification, 6.3). */
	declare persona: string;
	/** The rail's and the tab bar's entries, in first paint (7.2). */
	readonly rail = new RailBands(this);

	/** The kernel the chrome binds to; set it before or after connecting. */
	kernel: LoamKernel | null = null;
	/** A `provider` deployment's identity; null in `local` mode, as phases 0 to 2 have it. */
	identity: ShellIdentity | null = null;
	/** What main shows in place of the landing in a `provider` deployment (2.1, 2.3). */
	declare gate: '' | 'sign-in' | 'not-member' | 'binding';
	/** An owner's binding notice under the landing (2.3). */
	declare notice: string;
	/**
	 * Whether the boot records list an app, so the first frame reads `app-list` (phase 2 specification,
	 * 2.2). `mountShell`'s `listsApps` sets it.
	 */
	listsApps = false;
	/** How many apps `app-list` last listed: the app surfaces load after the first frame when any are. */
	appCount = 0;
	/** The app surfaces, once their chunk has loaded. */
	apps: ShellApps | null = null;
	/** Where the shell reads the journal's last sequence number at boot. */
	journal: JournalReader | null = null;
	/**
	 * The copilot, which loads into the agents' pane when it first opens (phase 5 specification, 3.2), with the
	 * host's side it hears. Null: the pane keeps its empty state (or desktop empty-model CTA when set).
	 */
	copilot: {
		host?: import('../copilot/panel.js').CopilotPanelHostV1;
		desktop?:
			| boolean
			| ((command: string, args: Record<string, unknown>) => Promise<unknown>)
			| null
			| undefined;
		configure?: (() => void) | undefined;
	} | null = null;
	/** Optional reload hook for tests exercising `requestReload()` without navigating the test window. */
	declare performReload?: (() => void) | undefined;
	/** The page's answer to `popover-open`'s anchors, which the kernel was given (phase 4 specification, 6.3). */
	overlayAnchors: import('@lushly-dev/loam-kernel').OverlayAnchors | null = null;
	#copilot: Promise<void> | undefined;
	readonly mac: boolean;
	/** The deployment's root, absolute: the router's base, which `mountShell`'s `base` sets (6.2). */
	base: string;
	/** Where main's "Nothing here" links home: the base's path unless set. */
	home: string;

	#layoutClass: LayoutClass = 'expanded';
	#width = 0;
	/** The palette's host, loaded with the palette: its search and its runs. */
	#paletteHost: Promise<ShellPalette> | null = null;
	#pendingQuery = '';
	#cleanup: (() => void)[] = [];
	#started: Promise<void> | null = null;
	#reads = { layout: 0, appearance: 0, session: 0, persona: 0 };
	/** The router, once the shell has started (phase 2 specification, 6.3). */
	router: RouterV1 | null = null;
	/** Set once stage B's own boot of the URL chunk has been tried, whether or not the chunk loaded. */
	declare urlBooted?: boolean;
	/** The rows `app-list` last gave, for an app route's checks. */
	appList: readonly AppSummary[] = [];
	/** The URL and the state, both ways, in a chunk loaded when stage B ends (6.3). */
	#urlSync: Promise<UrlSyncV1> | null = null;
	#appsLoad: Promise<void> | null = null;
	#tasksWatcher: Promise<void> | null = null;
	#unloading = false;

	constructor() {
		super();
		const layout = createDefaultLayout();
		this.mac = isMacPlatform(globalThis.navigator);
		this.base = new URL('./', globalThis.location?.href ?? 'http://localhost/').href;
		this.home = homeOf(this.base);
		Object.assign(this, {
			layout,
			appearance: { ...createDefaultAppearance(), resolved: 'light' },
			presentation: presentLayout(layout, 'expanded', { width: 1280, rail: 48 }),
			account: '',
			gate: '',
			notice: '',
			lastSeq: 0,
			route: 'home',
			panelMax: LAYOUT_DEFAULTS_V0.panel.default,
			failure: null,
			booted: false,
			landing: NO_APPS,
			mainBusy: false,
			workspaceName: '',
			projectName: '',
			announcement: '',
			unread: 0,
			runningTasks: 0,
			tasksOpen: false,
			persona: '',
		} satisfies Partial<LoamShell>);
	}

	get shortcut(): string {
		return this.mac ? '⌘K' : 'Ctrl+K';
	}

	/** The parts shown now, for the title bar's toggles. */
	get shownParts(): string {
		return PARTS.filter((part) => this.presentation[part] !== 'closed').join(' ');
	}

	/** Resolves once the shell has read the kernel's state and bound its listeners. */
	get ready(): Promise<void> {
		return this.#started ?? Promise.resolve();
	}

	override connectedCallback(): void {
		super.connectedCallback();
		if (this.kernel) this.start(this.kernel);
	}

	override disconnectedCallback(): void {
		for (const cleanup of this.#cleanup.splice(0)) cleanup();
		this.rail.disconnect();
		this.router?.dispose();
		this.router = null;
		this.#urlSync = null;
		clearTimeout(this.#busyTimer);
		this.#started = null;
		this.apps = null;
		this.#appsLoad = null;
		this.#tasksWatcher = null;
		this.#unloading = false;
		super.disconnectedCallback();
	}

	/** Bind to a kernel and read its state. */
	start(kernel: LoamKernel): Promise<void> {
		this.kernel = kernel;
		if (!this.$fastController.isConnected) return Promise.resolve();
		this.#started ??= this.#start(kernel);
		return this.#started;
	}

	async #start(kernel: LoamKernel): Promise<void> {
		if (kernel.version !== KERNEL_INTERFACE_VERSION) {
			await defineNotice();
			this.failure = {
				heading: 'Loam cannot start',
				message: `The chrome needs kernel interface ${KERNEL_INTERFACE_VERSION}, and this kernel has interface ${String(kernel.version)}.`,
			};
			return;
		}
		const view = this.ownerDocument.defaultView ?? window;

		const unbind = kernel.bindShellKeys?.((action) =>
			this.apps?.modalOpen || this.palette?.isOpen || this.tasksOpen
				? false
				: this.#performShellKey(action)
		);
		if (unbind) this.#cleanup.push(unbind);
		this.#cleanup.push(kernel.subscribe((event) => this.#onEvent(event)));
		// Each key resolved once, in the capture phase, and done in the bubble phase (phase 4 specification, 8.1).
		view.addEventListener('keydown', this.#capture, { capture: true });
		this.#cleanup.push(() => view.removeEventListener('keydown', this.#capture, { capture: true }));
		this.#listen(view, 'keydown', (event) => this.#onKeydown(event as KeyboardEvent));
		this.#listen(view, 'pagehide', (event) => {
			if (!(event as PageTransitionEvent).persisted) this.#unloading = true;
			void kernel.flush();
		});
		this.#listen(view, 'pageshow', () => {
			this.#unloading = false;
		});
		this.#listen(this.ownerDocument, 'visibilitychange', () => {
			if (this.ownerDocument.visibilityState === 'hidden') void kernel.flush();
		});
		this.#listen(this, ACTION_EVENT, (event) =>
			this.#onAction((event as CustomEvent<ChromeAction>).detail)
		);
		// A press of a first-frame entry before the app surfaces attach: `app-open` queues behind stage B. On
		// the shadow root, so it is heard before the surfaces' listener on the host, which takes over.
		this.#listen(this.shadowRoot as ShadowRoot, APP_OPEN_EVENT, (event) => {
			if (this.apps) return;
			event.stopPropagation();
			void kernel.call('app-open', (event as CustomEvent<{ instance: string }>).detail);
		});
		// The rail's sections, and its switcher, whose list is the `switcher` chunk's (7.2).
		this.#listen(this, SECTION_OPEN_EVENT, async (event) => {
			// Settings shares the landing page's layout. Close its modal before the section takes focus.
			if (this.drawerOpen()) await this.#closeDrawer();
			void kernel.call('section-open', (event as CustomEvent<{ section: string }>).detail);
		});
		this.#listen(this, SWITCHER_OPEN_EVENT, (event) => {
			const switcher = event.composedPath()[0] as LoamProjectSwitcher;
			const closing = (event as CustomEvent<SwitcherOpenDetail | null>).detail?.closing === true;
			// Read off the module (`m.open…`), here and below: Vite wraps a destructured import in a longer preload (#4668).
			void import('../rail/switcher.js')
				.then((m) => m.openSwitcher(this, switcher, closing))
				.catch(reportError);
		});
		this.#listen(this, 'resize-preview', (event) => this.#onResize(event, false));
		this.#listen(this, 'resize-commit', (event) => this.#onResize(event, true));

		const watchMedia = (queries: readonly string[], listener: () => void) => {
			for (const query of queries) this.#listen(view.matchMedia(query), 'change', listener);
		};
		watchMedia([LAYOUT_CLASS_QUERIES.compact, LAYOUT_CLASS_QUERIES.expanded], () =>
			this.#classChanged()
		);
		watchMedia(Object.values(APPEARANCE_QUERIES), () => void this.#readAppearance());
		const observer = new ResizeObserver((entries) => {
			const box = entries.at(-1)?.contentRect;
			if (!box) return;
			this.#width = box.width;
			this.#present();
		});
		observer.observe(this);
		this.#cleanup.push(() => observer.disconnect());

		this.#layoutClass = layoutClassFor((query) => view.matchMedia(query).matches);
		this.#width = this.getBoundingClientRect().width || view.innerWidth;
		// A person's navigation runs commands, after the boot's own route (6.3).
		const router = createRouter(view, this.base, (route) =>
			this.#url((url) => url.navigated(route))
		);
		this.router = router;
		// Every connection owns a new router, including when reusing the same shell and kernel.
		const current = () => this.router === router && this.kernel === kernel;

		const entries = (await this.journal?.read({ last: 1 })) ?? [];
		this.lastSeq = Math.max(this.lastSeq, entries.at(-1)?.seq ?? 0);
		// Appearance first, so the parts render in their theme with no transition from light.
		await this.#readAppearance();
		const [, , [list, state]] = await Promise.all([
			this.readLayout(),
			this.#readSession(),
			this.rail.read(),
		]);
		if (!current()) return;
		// Stage A: the URL's project is active only if the kernel let the actor in, so a missing and a refused
		// one paint the same "Nothing here" (6.3).
		const { route } = router;
		const found = this.#fits(route, state);
		this.route = found ? 'home' : 'not-found';
		// A persisted or URL-named active app: main is busy in the first frame, with no landing, until its
		// surface is in.
		const owner =
			route.kind === 'app'
				? list && route.instance
				: route.kind === 'root' || route.kind === 'workspace'
					? list?.active
					: null;
		// A persisted documents section too: its editors restore in stage B (documents specification, 6).
		if (found && (owner ?? state.section === 'documents')) this.#holdMain();
		else this.landing = list?.apps.length ? 'Choose an app' : NO_APPS;
		this.booted = true;
		this.#present();
		await Updates.next();
		if (!current()) return;
		this.rail.render(list, state);
		// Only once the shell's parts have rendered in shadowRoot, so an already-settled `appsReady`
		// cannot race stage A into `apps.start()` before `loam-main` exists (#2444).
		void kernel.appsReady
			.then(() => {
				if (!current() || this.failure !== null) return;
				return this.#stageBEnded(kernel, current);
			})
			.catch(reportError);
		void afterFirstFrame(view).then(() => {
			if (!current()) return;
			// What E1 reads: everything requested before this mark is the first paint (2.2).
			view.performance?.mark?.('loam-stage-b');
			void kernel.startApps();
			// A pane restored open: boot's `#present` ran before the part rendered, so the copilot mounts here,
			// after first paint (phase 8's Trial B found it pressed and empty after a reload).
			if (this.presentation.agents !== 'closed') this.#openCopilot();
			// Its chunk loads beside stage B; it starts once stage B ends.
			if (this.appCount > 0) void this.#loadApps();
			whenIdle(view, () => {
				if (!current() || this.#unloading) return;
				// Speculative idle preload only: an explicit openPalette() retries and surfaces any load error (#3109).
				void this.preparePalette().catch(() => {});
			});
		});
	}

	#busyTimer: ReturnType<typeof setTimeout> | undefined;

	/** Main stays busy until the surface is in, a chunk fails or 15 seconds pass (2.2). */
	#holdMain(): void {
		this.mainBusy = true;
		clearTimeout(this.#busyTimer);
		this.#busyTimer = setTimeout(() => this.releaseMain(true), MAIN_BUSY_MS);
	}

	/** Main shows what it shows; with `failed`, its heading says the owner could not load. */
	releaseMain(failed = false): void {
		clearTimeout(this.#busyTimer);
		const held = this.mainBusy;
		this.mainBusy = false;
		if (failed && held) this.landing = COULD_NOT_LOAD;
	}

	/**
	 * The commands stage B added, for the palette's rows, and the apps it read, whose surfaces start now.
	 * A chunk that failed says so in main.
	 */
	async #stageBEnded(kernel: LoamKernel, current: () => boolean): Promise<void> {
		if (kernel.lateFailure) {
			this.landing = COULD_NOT_LOAD;
			this.releaseMain(true);
			// Stage B lists each app `failed`, so the first frame's entries say "(unavailable)" from it.
			await this.rail.refresh();
			return;
		}
		// The title bar's inbox count and its announcements, a chunk of its own, apps or none (phase 4's 10.3).
		void import('../apps/inbox-bell.js')
			.then((m) => {
				if (current()) this.#cleanup.push(m.watchInbox(this, kernel));
			})
			.catch((cause: unknown) => {
				if (current() && !this.#unloading) reportError(cause);
			});
		// The title bar's running-tasks indicator, polling and finish notifications (Mail step F8e, §9.1).
		void this.ensureTasksWatcher(kernel).catch((cause: unknown) => {
			if (current() && !this.#unloading) reportError(cause);
		});
		const listed = this.listsApps || this.appCount > 0;
		// Stage B's list corrects what the boot records said (2.2), placed by the active persona's emphasis (6.2).
		await this.#readPersona(false, false);
		if (!current()) return;
		await this.rail.refresh();
		if (!current()) return;
		void import('../sections/project-links.js').catch(reportError);
		// Before the surfaces start, so they open what the URL names rather than the persisted app.
		await this.#url((url) => url.boot());
		if (!current()) return;
		// From here, a URL chunk loaded again after a failure starts late, with no boot of its own (6.3).
		this.urlBooted = true;
		// An app the route named that stage B does not hold shows "Nothing here" once main is released below,
		// when the surfaces start; with no apps listed, main was never held.
		if (!listed) return;
		if (this.appCount === 0) {
			this.releaseMain();
			return;
		}
		await this.#loadApps();
		if (!current()) return;
		try {
			if (!this.apps) throw new Error('The app surfaces did not load');
			await this.apps.start();
			if (!current()) return;
		} catch (cause) {
			if (!current()) return;
			reportError(cause);
			this.releaseMain(true);
			return;
		}
		// The owner's surface is in, so a heading the 15-second timer set no longer holds.
		if (this.landing === COULD_NOT_LOAD) this.landing = 'Choose an app';
		this.releaseMain();
	}

	// ─── The URL (phase 2 specification, 6.3) ──────────────────────────────────────

	/**
	 * Run `task` with the URL's chunk, loaded once. A chunk that fails is reported and forgotten, so the next
	 * call tries again, and nothing else of stage B waits on it: the app surfaces still start.
	 */
	#url(task: (url: UrlSyncV1) => unknown): Promise<unknown> {
		this.#urlSync ??= import('../url-sync.js').then((m) => m.createUrlSync(this));
		return this.#urlSync.then(task).catch((cause: unknown) => {
			this.#urlSync = null;
			reportError(cause);
		});
	}

	/** What the URL shows, from `scope-get` and `section-get`, both unjournaled. */
	async readState(): Promise<MainStateV1> {
		const kernel = this.kernel as LoamKernel;
		const [scope, main] = await Promise.all([
			kernel.call<object>('scope-get'),
			kernel.call<object>('section-get'),
		]);
		return { ...scope.data, ...main.data } as MainStateV1;
	}

	/**
	 * Stage A's reading of the first route: this workspace, and the project stage A entered. The URL's
	 * project is active only if the kernel let the actor in, so a missing and a refused one fail alike. An
	 * app the route names is checked in stage B, with the manifests' levels (6.3).
	 */
	#fits(route: RouteV1, state: MainStateV1): boolean {
		if (route.kind === 'root') return true;
		// `not-found` has no workspace, so it fits nothing.
		const { workspace, project } = route as Partial<Record<string, string>>;
		return (
			workspace === state.workspace.id && (project === undefined || project === state.project?.slug)
		);
	}

	#listen(target: EventTarget, type: string, listener: (event: Event) => void): void {
		target.addEventListener(type, listener);
		this.#cleanup.push(() => target.removeEventListener(type, listener));
	}

	// ─── Reading kernel state ──────────────────────────────────────────────────────

	/** The latest `layout-get` the shell started; a queued change waits for it. */
	#layoutRead: Promise<void> = Promise.resolve();
	/** Layout changes run one at a time, each computed from the state the previous one left. */
	#layoutQueue: Promise<void> = Promise.resolve();

	/** Load the app surfaces once; a chunk that fails leaves the shell running and says so. */
	#loadApps(): Promise<void> {
		if (this.#appsLoad) return this.#appsLoad;
		const kernel = this.kernel as LoamKernel;
		const load = new AbortController();
		this.#cleanup.push(() => load.abort());
		this.#appsLoad = import('../apps/surfaces.js')
			.then(async (m) => {
				const apps = await m.attachSurfaces(this, kernel, load.signal);
				if (this.kernel !== kernel) load.abort();
				if (!load.signal.aborted) this.apps = apps;
			})
			.catch((cause: unknown) => {
				if (load.signal.aborted) return;
				load.abort();
				reportError(cause);
				this.landing = 'Apps could not load. Reload to try again.';
			});
		return this.#appsLoad;
	}

	/**
	 * Once stage B has ended, a re-read that lists an app the boot did not: the surfaces load and start, late
	 * (`start()` prepares what it missed and runs once). Before then, stage B's own end loads them.
	 */
	async #appsListed(): Promise<void> {
		if (!this.urlBooted || this.appCount === 0 || this.kernel?.lateFailure) return;
		if (!this.$fastController.isConnected) return;
		if (this.apps) {
			// Surfaces a signed-out toast or modal loaded with no app listed: main's landing is the empty shell's.
			if (this.landing === NO_APPS) this.landing = 'Choose an app';
			return;
		}
		await this.#loadApps();
		// Read again: the load set it, which the check above cannot see.
		await (this.apps as ShellApps | null)?.start();
	}

	readLayout(): Promise<void> {
		this.#layoutRead = this.#fetchLayout();
		return this.#layoutRead;
	}

	async #fetchLayout(): Promise<void> {
		const generation = ++this.#reads.layout;
		const result = await this.kernel?.call<LayoutStateV0>('layout-get');
		if (!result?.success || generation !== this.#reads.layout) return;
		this.layout = result.data as LayoutStateV0;
		this.#present();
	}

	async #readAppearance(): Promise<void> {
		const generation = ++this.#reads.appearance;
		const result = await this.kernel?.call<AppearanceV0>('appearance-get');
		if (!result?.success || generation !== this.#reads.appearance) return;
		this.appearance = result.data as AppearanceV0;
		const view = this.ownerDocument.defaultView ?? window;
		applyAppearance(
			this.ownerDocument,
			this.appearance,
			view.matchMedia(APPEARANCE_QUERIES.forcedColors).matches
		);
		// Density changes the rail's width, which the expanded class's overlay rule reads.
		if (this.booted) this.#present();
	}

	/**
	 * The active persona (phase 3 specification, 6.2, 6.3): its title for the account button and its emphasized apps for
	 * the rail. With `announce`, a switch: the live region says so and the rail is placed again. A read that fails,
	 * as one signed out, is `default`.
	 */
	async #readPersona(announce = false, render = !announce): Promise<void> {
		const generation = ++this.#reads.persona;
		const result = await this.kernel?.call<{
			personas: { id: string; title: string; emphasis: { apps?: string[] } }[];
			active: string;
		}>('persona-list');
		if (generation !== this.#reads.persona) return;
		const listed = result?.success ? result.data : undefined;
		const active = listed?.personas.find((persona) => persona.id === listed.active);
		this.persona = active && active.id !== 'default' ? active.title : '';
		this.rail.setEmphasis(active?.emphasis.apps ?? [], render);
		if (!announce) return;
		this.announcement = `Persona: ${active?.title ?? 'Default'}`;
		await this.rail.refresh();
	}

	async #readSession(): Promise<void> {
		const generation = ++this.#reads.session;
		const result = await this.kernel?.call<SessionState>('auth-session-get');
		if (!result?.success || generation !== this.#reads.session) return;
		const session = result.data as SessionState;
		const was = this.account;
		this.account =
			session.status === 'authenticated' ? (session.user?.name ?? session.user?.email ?? '') : '';
		const identity = this.identity;
		if (!identity) return;
		// What main shows instead of its landing (2.1, 2.3): signed out, no organization bound, or no membership.
		const { member, warning } = identity.standing();
		this.gate = !this.account
			? 'sign-in'
			: warning === 'IDENTITY_ORGANIZATION_UNKNOWN'
				? 'binding'
				: member
					? ''
					: 'not-member';
		this.notice =
			warning === 'IDENTITY_BINDING_MISMATCH'
				? `${identity.organization} no longer names the bound organization (IDENTITY_BINDING_MISMATCH); fix the binding on the server.`
				: '';
		// Signed out: the address no longer names what the last person had open, on a shared profile (16).
		if (was && !this.account)
			this.ownerDocument.defaultView?.history.replaceState(null, '', homeOf(this.base));
	}

	#onEvent(event: KernelEvent): void {
		if (event.seq !== undefined) this.lastSeq = Math.max(this.lastSeq, event.seq);
		if (!this.booted) return;
		// A change of person: nothing of the leaving person's persona shows while the next one's is read (6.1; the
		// step 5 review's I2). A same-person membership settle keeps the active persona title and emphasis (#3844).
		if (
			event.personChanged ||
			(event.success && event.mutation && event.command.startsWith('auth-'))
		) {
			this.persona = '';
			this.rail.emphasis = [];
		}
		this.rail.heard(event);
		// A closed surface gate undeclares and closes its part, so the shell re-reads the layout (#2112).
		if (event.experiments) void this.readLayout();
		// From anyone, whatever the command: a command moves the URL (6.3). Each is a late command's.
		if (event.scopeChanged || event.mainChanged) void this.#url((url) => url.changed(event));
		if (event.command === 'palette-open' && event.success) {
			void this.#showPalette();
			return;
		}
		if (event.command === 'palette-close' && event.success) {
			if (customElements.get('loam-palette')) this.palette?.close();
			return;
		}
		if (!event.success || !event.mutation) return;
		// The appearance is the person's `loam.appearance` setting, so a write of it, and a change of person, repaint
		// (phase 4 specification, 3.6): the next person's own, or signed out the profile's last.
		if (event.settings?.includes('loam.appearance') || event.actorChanged)
			void this.#readAppearance();
		// The person's own rail order (phase 4 specification, 3.7; R8).
		if (event.settings?.includes('loam.rail')) void this.rail.refresh();
		if (/^(toast|modal)-/.test(event.command)) {
			void this.#loadApps().then(() => this.apps?.start());
		} else if (event.command.startsWith('layout-')) void this.readLayout();
		else if (event.command.startsWith('appearance-')) void this.#readAppearance();
		else if (event.personaChanged) {
			// A switch applies the persona's density and theme, and announces it; a removal or a change re-reads it.
			void this.#readAppearance();
			void this.#readPersona(event.command === 'persona-set');
		}
		// After a sign-in or sign-out, or a change of person no command made (phase 3 specification, 4.4).
		else if (event.actorChanged || event.command.startsWith('auth-')) {
			// The copilot's panel forgets its session and thread: a conversation is its person's (phase 5's 3.2), and in
			// a `local` deployment a sign-in or a sign-out is a change of person too (phase 5's step 2).
			if (
				event.actorChanged ||
				(event.success && (event.command === 'auth-sign-in' || event.command === 'auth-sign-out'))
			)
				(this.#q('loam-copilot-panel') as { reset?(): void } | null)?.reset?.();
			void this.#readSession();
			// Another person's persona: their title, and their emphasis, read before the rail's re-read (4.4, 6.1).
			// A shell that booted signed out listed no app, so stage B loaded no surfaces: the first person to sign
			// in on the page, whose re-read lists their apps, has them load now, as a boot signed in does (#3110).
			void this.#readPersona(false, false)
				.then(() => this.rail.refresh())
				.then(() => this.#appsListed())
				.catch(reportError);
		} else if (event.command === 'view-state-set') {
			void this.readLayout();
			void this.#readAppearance();
		}
	}

	// ─── Presentation ──────────────────────────────────────────────────────────────

	#present(): void {
		const layout = this.layout;
		this.#setState('--_sidebar-width', layout.sidebar.width);
		this.#setState('--_inspector-width', layout.inspector.width);
		this.#setState('--_agents-width', layout.agents.width);
		this.#setState('--_panel-height', layout.panel.height);
		const rail =
			Number.parseFloat(getComputedStyle(this).getPropertyValue('--violet-shell-size-rail')) || 48;
		const presentation = presentLayout(layout, this.#layoutClass, { width: this.#width, rail });
		this.presentation = presentation;
		this.dataset.layoutClass = presentation.layoutClass;
		for (const part of PARTS) this.dataset[part] = presentation[part];
		this.#measurePanelMax();
		if (this.tasksOpen && this.drawerOpen()) this.closeTasks(false);
		if (presentation.agents !== 'closed') this.#openCopilot();
	}

	#copilotChunk() {
		return import('../copilot/index.js');
	}

	#q<T extends Element = HTMLElement>(selector: string): T | null {
		return this.shadowRoot?.querySelector<T>(selector) ?? null;
	}

	/** The copilot's chunk, once, the first time the agents' pane opens: never in first paint (phase 5's 2). */
	#openCopilot(): Promise<void> | undefined {
		const part = this.#q('loam-agents');
		if (!this.copilot || !this.kernel || !part) return;
		const { kernel, copilot } = this;
		this.#copilot ??= this.#copilotChunk()
			.then(({ mountCopilotPanel }) => mountCopilotPanel(part, { kernel, ...copilot }))
			.then(() => {}, reportError);
		return this.#copilot;
	}

	/** Safe reload guard called by desktop `setup_apply_reload` (phase 5 no-terminal amendment, 9.2 step 6). */
	requestReload(): Promise<'reloaded' | 'prompted'> {
		return this.#copilotChunk().then((m) => m.requestShellReload(this));
	}

	/** The panel's rendered height is capped at main's area less `panel.min`. */
	#measurePanelMax(): void {
		const main = this.#q('loam-main');
		const panel = this.#q('loam-panel');
		if (!main || !panel || this.presentation.panel !== 'inline') return;
		requestAnimationFrame(() => {
			const area = main.getBoundingClientRect().height + panel.getBoundingClientRect().height;
			this.panelMax = Math.max(
				LAYOUT_DEFAULTS_V0.panel.min,
				Math.floor(area - LAYOUT_DEFAULTS_V0.panel.min)
			);
		});
	}

	/** The only place pixel values from state enter CSS (section 7). */
	#setState(property: StateProperty, value: number): void {
		this.style.setProperty(property, `${value}px`);
	}

	#classChanged(): void {
		const view = this.ownerDocument.defaultView ?? window;
		const previous = this.#layoutClass;
		this.#layoutClass = layoutClassFor((query) => view.matchMedia(query).matches);
		this.#present();
		const { compact } = this.layout;
		if (
			previous === 'compact' &&
			this.#layoutClass !== 'compact' &&
			(compact.drawer !== null || compact.sheet)
		) {
			void this.#change(() => ({ compact: { drawer: null, sheet: false } }));
		}
	}

	// ─── Actions ───────────────────────────────────────────────────────────────────

	#set(patch: LayoutPatchV0) {
		return this.kernel?.call<LayoutStateV0>('layout-set', patch);
	}

	/**
	 * Queue a layout change. `compute` runs once the previous change and its re-read are in, so a
	 * toggle pressed twice quickly toggles twice; it returns no patch when there is nothing to do.
	 */
	#change(compute: () => LayoutPatchV0 | null): Promise<void> {
		const run = this.#layoutQueue.then(async () => {
			const patch = compute();
			if (!patch) return;
			const result = await this.#set(patch);
			if (result?.success) await this.#layoutRead;
		});
		this.#layoutQueue = run.catch(() => {});
		return run;
	}

	/** Close a compact drawer, if one is open: at most one modal (5.3). */
	#closeDrawer(): Promise<void> {
		return this.#change(() =>
			this.layout.compact.drawer !== null && this.#layoutClass === 'compact'
				? { compact: { drawer: null } }
				: null
		);
	}

	async openPalette(query = ''): Promise<void> {
		if (!this.kernel || !this.booted) return;
		await this.#closeDrawer();
		this.#pendingQuery = query;
		await this.kernel.call('palette-open', query ? { query } : {});
	}

	/** Load and define the palette once, and give it its host. */
	preparePalette(): Promise<LoamPalette | null> {
		// A failed load is tried again at the next call.
		this.#paletteHost ??= import('./palette-host.js')
			.then((m) => new m.ShellPalette(this, definePalette))
			.catch((cause: unknown) => {
				this.#paletteHost = null;
				throw cause;
			});
		return this.#paletteHost.then((host) => host.prepare());
	}

	/**
	 * Copy a line that tells an agent what `what` is, or with none what is open (D262), as whoever pressed. The clipboard is
	 * asked in the press, with the line still on its way: a browser refuses it once the press is over.
	 */
	async copyForAgent(what?: CopyTargetV1): Promise<void> {
		const call = this.kernel?.personCall();
		if (!call) return;
		const load = import('../reference.js');
		const text = load.then(
			async ({ lineFor }) => new Blob([await lineFor(this, call, what)], { type: 'text/plain' })
		);
		const [late, line, written] = await Promise.allSettled([
			load,
			text,
			// Async, for a page with no clipboard, which would throw here.
			(async () => navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })]))(),
		]);
		await call(
			'toast-show',
			late.status === 'fulfilled'
				? late.value.told(written, line)
				: { message: 'Nothing was copied. Reload to try again.', tone: 'warning' }
		);
	}

	async #showPalette(): Promise<void> {
		// An agent's palette-open closes a drawer or tasks panel here; the chrome's own already did.
		await this.#closeDrawer();
		this.closeTasks(false);
		const query = this.#pendingQuery;
		this.#pendingQuery = '';
		await this.preparePalette();
		await (await this.#paletteHost)?.show(query);
	}

	/** Start the background tasks watcher once and register its disposer in `#cleanup` (ID 6). */
	ensureTasksWatcher(kernel: LoamKernel | null = this.kernel): Promise<void> {
		if (!kernel) return Promise.resolve();
		this.#tasksWatcher ??= import('../tasks/task-watcher.js')
			.then((m) => {
				if (this.kernel === kernel && this.$fastController.isConnected) {
					this.#cleanup.push(m.watchTasks(this, kernel));
				} else {
					this.#tasksWatcher = null;
				}
			})
			.catch((cause: unknown) => {
				this.#tasksWatcher = null;
				throw cause;
			});
		return this.#tasksWatcher;
	}

	/** Open or toggle the background tasks panel (Mail step F8e, §9.1), closing drawers and palette first. */
	async openTasks(forceOpen = true): Promise<void> {
		if (!this.kernel || !this.booted) return;
		if (this.tasksOpen && !forceOpen) {
			this.closeTasks(true);
			return;
		}
		await this.#closeDrawer();
		if (customElements.get('loam-palette') && this.palette?.isOpen) {
			await this.kernel.call('palette-close');
		}
		// Destructured, so the panel's chunk keeps only what is read here.
		const { toggleTasksPanel } = await import('../tasks/task-panel.js');
		await toggleTasksPanel(this, forceOpen);
	}

	/** Programmatically close the background tasks panel; `restoreFocus: false` avoids stealing focus from a replacing modal. */
	closeTasks(restoreFocus = false): void {
		const panel = this.#q('loam-task-panel') as { close?(restoreFocus?: boolean): void } | null;
		if (!panel && !this.tasksOpen) return;
		panel?.close?.(restoreFocus);
	}

	/** Open or close `part`, by `change` when the caller has its own way to open it. */
	async toggle(
		part: ShellPart,
		change: () => Promise<unknown> = () => this.#changePart(part, 'toggle')
	): Promise<void> {
		if (part !== 'agents' && this.apps?.undeclared(part)) return;
		const from = deepActiveElement(this.ownerDocument);
		await change();
		await this.#layoutRead;
		// Opened from its button or its chord, the pane takes focus to the copilot's message box: left on the button, the
		// person's Enter closed it again (phase 8's Trial B).
		if (part !== 'agents' || this.presentation.agents === 'closed') return;
		await this.#openCopilot();
		if (this.copilot) (await this.#copilotChunk()).focusCopilot(this, from);
	}

	/**
	 * Close or toggle a part. When it held focus and was not a modal drawer (which returns focus itself),
	 * focus moves to the part's toggle in the title bar rather than to the page.
	 */
	async #changePart(part: ShellPart, action: 'toggle' | 'close'): Promise<void> {
		const mode = this.presentation[part];
		const element = this.#q(`loam-${part}`);
		const active = deepActiveElement(this.ownerDocument);
		const hadFocus = element !== null && active !== null && this.#contains(element, active);
		await this.#change(() =>
			action === 'toggle'
				? toggleInput(part, this.layout, this.#layoutClass)
				: this.#layoutClass === 'compact'
					? part === 'panel'
						? { compact: { sheet: false } }
						: { compact: { drawer: null } }
					: { [part]: { open: false } }
		);
		if (hadFocus && mode !== 'drawer' && this.presentation[part] === 'closed') {
			this.#q<LoamTitlebar>('loam-titlebar')?.focusToggle(part);
		}
	}

	/** Whether `node` is `element` or inside it, through shadow roots. */
	#contains(element: Element, node: Node): boolean {
		let current: Node | null = node;
		while (current) {
			if (current === element) return true;
			const root = current.getRootNode();
			current = current.parentNode ?? (root instanceof ShadowRoot ? root.host : null);
		}
		return false;
	}

	#onAction(detail: ChromeAction): void {
		if (!this.booted) return;
		switch (detail.action) {
			case 'palette-open':
				void this.openPalette();
				break;
			case 'new-app':
				void import('../builder/new-app.js').then((m) => m.runApp(this)).catch(reportError);
				break;
			case 'toggle':
				void this.toggle(detail.part);
				break;
			case 'close':
				void this.#changePart(detail.part, 'close');
				break;
			case 'maximize':
				void this.#change(() => ({ panel: { maximized: detail.maximized } }));
				break;
			case 'sign-in':
				// A `provider` deployment's dialog, in a chunk of its own (phase 3 specification, 5.2); the Mock's
				// address in `local` mode, as phases 0 to 2 have it.
				if (this.identity) {
					void import('../identity/sign-in.js').then((m) => m.openSignIn(this)).catch(reportError);
				} else {
					void this.kernel?.call('auth-sign-in', {
						method: 'credentials',
						email: MOCK_SIGN_IN_EMAIL,
					});
				}
				break;
			case 'account-menu':
				void import('../identity/account-menu.js')
					.then((m) => m.openAccountMenu(this, detail.key))
					.catch(reportError);
				break;
			case 'invitations':
				// A person who is no member, and their invitations (phase 3 specification, 5.3), from the `account` chunk.
				void import('../identity/account.js')
					.then((m) =>
						m.showInvitations(this, () => {
							// The next call waits for the membership the acceptance brought (4.4); then main shows it.
							void this.kernel?.call('account-get').then(() => this.#readSession());
						})
					)
					.catch(reportError);
				break;
			case 'sign-out':
				void this.kernel?.call('auth-sign-out');
				break;
			case 'inbox':
				void this.kernel?.call('section-open', { section: 'inbox' });
				break;
			case 'task-panel':
				void this.openTasks(false).catch(reportError);
				break;
		}
	}

	#onResize(event: Event, commit: boolean): void {
		// The listener is on the host, so the target is retargeted to it; the handle is first on the path.
		const handle = event.composedPath()[0] as LoamResizeHandle;
		const part = handle.dataset.resizes as ShellPart | undefined;
		const { value } = (event as CustomEvent<ResizeDetail>).detail;
		if (!part) return;
		if (!commit) {
			this.#setState(part === 'panel' ? '--_panel-height' : `--_${part}-width`, value);
			return;
		}
		void this.#change(() =>
			part === 'panel' ? { panel: { height: value } } : { [part]: { width: value } }
		);
	}

	readonly #capture = (event: Event): void => this.#onKeyCapture(event as KeyboardEvent);
	/** A sequence's first chord, waiting for its second (phase 4 specification, 8.1). */
	#pending: PendingChord | null = null;
	/** What a key resolved to in the capture phase, done in the bubble phase unless the page consumed the key. */
	#resolved:
		| { event: KeyboardEvent; binding?: KeybindingInForceV1; wait?: PendingChord }
		| undefined;
	/** The editor area's save of the editor on a key's path (documents specification, 5.5): true when one was there. */
	#saver: ((path: readonly EventTarget[], repeat: boolean) => boolean) | undefined;

	/**
	 * The editor area's answer to save's chord: a callback, never an event a frame's script could send (step 7's R6;
	 * a same-page script is D54's, R10). The shell resolves each key once, and asks the area only when save's binding
	 * wins.
	 */
	answerSave(saver: (path: readonly EventTarget[], repeat: boolean) => boolean): void {
		this.#saver = saver;
	}

	/**
	 * Each key resolved once, in the capture phase (phase 4 specification, 8.1; step 7's reviews, 4): only a person's own
	 * press (R6), the bindings in force whose `when` holds for focus. Save is answered here, first, as the editor area
	 * answered Mod+S before; every other binding is done in the bubble phase, unless the page consumed the key.
	 */
	#onKeyCapture(event: KeyboardEvent): void {
		this.#resolved = undefined;
		if (!event.isTrusted || !this.kernel || !this.booted) return;
		const focus = this.#focus(event);
		const bindings = this.kernel.listKeybindings().filter(({ when }) => focusHolds(when, focus));
		const press = pressKey(event, this.mac, bindings, this.#pending, Date.now());
		if (press.kind === 'wait') {
			// A new prefix displaces the one that waited, here, so a key the page stops leaves none behind; the bubble
			// phase sets it (a held chord's repeats keep it, and their deadline, in `pressKey`).
			if (press.pending !== this.#pending) this.#pending = null;
			this.#resolved = { event, wait: press.pending };
			return;
		}
		this.#pending = null;
		if (press.kind === 'none') return;
		if (press.binding.save) {
			// A key the page already prevented is not save's (the re-check's 4).
			if (event.defaultPrevented) return;
			// R9: the person's keys are not known yet, so save's chord is held, never the browser's, and said.
			if (press.binding.unready) {
				event.preventDefault();
				if (!event.repeat) this.#notReady();
				return;
			}
			// With no editor to save, the browser's, as before (documents specification, 5.5).
			if (this.#performShellKey('shell-save', event.composedPath(), event.repeat))
				event.preventDefault();
			return;
		}
		this.#resolved = { event, binding: press.binding };
	}

	#onKeydown(event: KeyboardEvent): void {
		const resolved = this.#resolved?.event === event ? this.#resolved : undefined;
		this.#resolved = undefined;
		if (!event.isTrusted || !this.kernel || !this.booted) return;
		if (event.defaultPrevented) {
			// The page consumed the key: a sequence it would have begun does not wait.
			if (resolved?.wait) this.#pending = null;
			return;
		}
		// A modal of an app's, like the palette or tasks panel, keeps the keyboard to itself (section 8).
		const paletteOpen =
			(customElements.get('loam-palette') !== undefined && this.palette?.isOpen === true) ||
			this.tasksOpen === true ||
			this.apps?.modalOpen === true;
		if (resolved?.wait) {
			event.preventDefault();
			this.#pending = paletteOpen ? null : resolved.wait;
			return;
		}
		const binding = resolved?.binding;
		if (binding) {
			event.preventDefault();
			if (binding.focus) {
				// A modal keeps focus; F6 would otherwise leave it for the browser's toolbar.
				if (!paletteOpen)
					this.#performShellKey(
						binding.focus === 'next' ? 'shell-focus-next' : 'shell-focus-previous'
					);
				return;
			}
			if (paletteOpen || event.repeat) return;
			if (binding.command === 'palette-open') void this.openPalette();
			else if (binding.switcher) this.#performShellKey('shell-project-switcher');
			else if (binding.toggle) void this.toggle(binding.toggle);
			// A person's override of `section-open` names its section (8.1's `target`).
			else if (binding.command === 'section-open' && binding.target)
				this.#run('section-open', { section: binding.target });
			else if (binding.command) this.#run(binding.command, {});
			return;
		}
		if (event.key === 'Escape' && !paletteOpen) {
			const p = this.presentation;
			// An open drawer hears Escape itself; one still loading cannot, and must not open after it.
			if (this.drawerOpen()) {
				if (!this.#q('[mode="drawer"]')?.shadowRoot?.querySelector('[open]'))
					void this.#closeDrawer();
			} else if (p.agents === 'overlay') void this.#changePart('agents', 'close');
			else if (p.inspector === 'overlay') void this.#changePart('inspector', 'close');
			else if (p.panel === 'sheet') void this.#changePart('panel', 'close');
			else if (p.sidebar === 'overlay') void this.#changePart('sidebar', 'close');
		}
	}

	/** R9: a key pressed before the person's own keys are known, said once per press. */
	#notReady(): void {
		void this.kernel?.call('toast-show', {
			message: 'Your keys are not ready yet. Try again in a moment.',
			tone: 'warning',
		});
	}

	/**
	 * A binding's command, as the person's call, through the kernel whether or not any app surface is loaded (step 7's
	 * reviews, 3); what it answers shows as a toast when it fails, the only report of a failure the person asked for.
	 */
	#run(command: string, input: Record<string, unknown>): void {
		const kernel = this.kernel;
		void kernel?.call(command, input).then((result) => {
			if (result.success) return;
			void kernel.call('toast-show', {
				message: (result.error?.message ?? `${command} failed`).slice(0, 200),
				tone: 'danger',
				durationMs: 30_000,
			});
		});
	}

	/** Where focus is, for a binding's `when` (8.1, R4): the shell's part holding it, and whether an editor does. */
	#focus(event: Event): { part: string | undefined; editor: boolean } {
		const path = event.composedPath();
		const part = path.find(
			(node) =>
				node instanceof HTMLElement && node.dataset.part && node.getRootNode() === this.shadowRoot
		) as HTMLElement | undefined;
		const editor = path.some(
			(node) => node instanceof HTMLElement && node.localName === 'loam-editor-frame'
		);
		return { part: part?.dataset.part, editor };
	}

	#performShellKey(
		action: ShellKeyAction,
		path: readonly EventTarget[] = [],
		repeat = false
	): boolean {
		if (action === 'shell-save') return this.#saver?.(path, repeat) ?? false;
		if (action === 'shell-project-switcher') return this.#pressSwitcher();
		if (this.drawerOpen() || this.apps?.modalOpen) return false;
		return this.#moveFocus(action === 'shell-focus-next' ? 'next' : 'previous');
	}

	/** Mod+Alt+P (8.4): the project switcher's press, on the rail's or the tab bar's, whichever is shown. */
	#pressSwitcher(): boolean {
		for (const variant of ['rail', 'tabbar']) {
			const nav = this.#q(`loam-${variant}`);
			const switcher = nav?.shadowRoot?.querySelector<LoamProjectSwitcher>('loam-project-switcher');
			if (nav && switcher && !nav.closest('[hidden]') && switcher.checkVisibility()) {
				switcher.press();
				return true;
			}
		}
		return false;
	}

	/** Whether the compact class shows a part as its modal drawer, or is about to. */
	drawerOpen(): boolean {
		return PARTS.some((part) => this.presentation[part] === 'drawer');
	}

	/** The parts present now, in F6's order. */
	presentParts(): PartName[] {
		const parts = [...(this.shadowRoot?.querySelectorAll<HTMLElement>('[data-part]') ?? [])];
		return (
			parts
				// A maximized panel makes main inert, and focus() on an inert part does nothing.
				.filter((part) => !part.hidden && !part.inert && part.dataset.part !== undefined)
				.map((part) => part.dataset.part as PartName)
		);
	}

	#moveFocus(direction: 'next' | 'previous'): boolean {
		let node: Node | null = deepActiveElement(this.ownerDocument);
		let current: PartName | undefined;
		while (node) {
			if (
				node instanceof HTMLElement &&
				node.dataset.part &&
				node.getRootNode() === this.shadowRoot
			) {
				current = node.dataset.part as PartName;
				break;
			}
			const root = node.getRootNode();
			node = node.parentNode ?? (root instanceof ShadowRoot ? root.host : null);
			if (node === root && root instanceof ShadowRoot) node = root.host;
		}
		const target = nextPart(this.presentParts(), current, direction);
		const element = target ? this.#q(`[data-part="${target}"]`) : null;
		if (element) focusPart(element);
		return element !== null && element !== undefined;
	}
}
// Bound properties (`mainBusy` binds to main's `busy`, so a release clears `aria-busy`, documents specification, 6).
for (const key of 'layout appearance presentation account gate notice lastSeq route panelMax failure booted landing mainBusy workspaceName projectName announcement unread runningTasks tasksOpen persona'.split(
	' '
))
	observable(LoamShell.prototype, key);

export const shellDefinition = { name: 'loam-shell', template, styles } as const;
