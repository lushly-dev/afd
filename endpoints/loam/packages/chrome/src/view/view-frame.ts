/**
 * @fileoverview `loam-view-frame`: main's sandboxed view (phase 1 specification, 6.1 and 6.2): the outer
 * iframe on the sandbox's origin, with its loading and failed states. It takes `{ html }` from a
 * `ViewSource`, so a later source adds no contract (section 13). It does not animate.
 */

import { attr, css, FASTElement, html, observable, when } from '@lushly-dev/fast-element';
import type { AppPort, ViewBroker, WorkerViewBroker } from '@lushly-dev/loam-kernel';
import type { ActivityHintV1, DocumentChangeV1, DocumentRefV1 } from '@lushly-dev/loam-sdk';
import { ProxyChannel } from './channel.js';
import { viewFonts } from './fonts.js';
import { readTokens } from './tokens.js';
import { ViewHost, type ViewHostContext } from './view-host.js';

/** Both worker entry points share one lazy import, reached only by worker apps. */
export const loadWorker = () => import('./worker.js');

/** No `initialized` by then, and the frame is removed (section 10). */
export const VIEW_READY_TIMEOUT_MS = 15_000;
/** How long a view has to answer `ui/resource-teardown` (6.2). */
export const VIEW_TEARDOWN_MS = 500;

/** Where a view's HTML comes from. */
export interface ViewSource {
	read(uri: string): Promise<{ html: string }>;
}

/** Phase 1's source: a file of the app's package. */
export const packageViewSource = (port: AppPort): ViewSource => ({
	read: async (uri) => ({ html: await port.readResource(uri) }),
});

/**
 * A document's view (documents specification, 5.6 and 9.2): its type's `editor` or `embed` resource, from
 * its plugin's package, and nothing else, so a document's frame never renders another resource.
 */
export interface DocumentViewSource extends ViewSource {
	readonly document: DocumentRefV1;
	readonly resource: string;
}

export const documentViewSource = (
	port: AppPort,
	document: DocumentRefV1,
	resource: string
): DocumentViewSource => ({
	document,
	resource,
	async read(uri) {
		if (uri !== resource) {
			throw {
				code: 'VIEW_RESOURCE_UNAVAILABLE',
				message: `'${uri}' is not this document's view`,
				suggestion: "Declare it as the type's editor or embed resource",
			};
		}
		return { html: await port.readResource(uri) };
	},
});

/**
 * The SDK's editor events (5.6), which `loam-editor-frame` hears, named here so this chunk imports none. A save request
 * is no event: `onSaveRequest` answers it.
 */
const EDITOR_EVENTS = {
	dirty: 'loam-editor-dirty',
	selection: 'loam-editor-selection',
} as const;

export interface ViewFrameOptions {
	port: AppPort;
	/**
	 * The surface's own broker, closed over its scope (phase 2 specification, 3.6). Required, with no fallback
	 * to the port's unbound broker, which hears no linked call and is for tests alone (T4).
	 */
	view: ViewBroker | undefined;
	/** A worker app's view broker from the same surface as `view`, its binding with it (phase 7 specification, 3.3). */
	worker?: WorkerViewBroker | undefined;
	source: ViewSource;
	/** The app's title: the frame's name. */
	heading: string;
	hostVersion: string;
	resource: string;
	command?: string;
	selection?: string | null;
	/** The surface's scope and the app's route, as `dev.loam/scope` and `dev.loam/route` (7.6). */
	scope?: { workspace: string; project?: string };
	route?: string;
	/** A document's editor or embed: `dev.loam/document`, and the editor's protocol (documents specification, 5.6). */
	document?: DocumentRefV1;
	theme(): ViewHostContext['theme'];
	/** The view has sent `initialized`, or failed. */
	onSettled?(failed: boolean): void;
	/** `shell-open`'s mounted-ui slot (phase 5's 9.3): a third party's view, whose messages the page never logs. */
	mounted?: true;
}

export interface ViewFrameFailure {
	code: string;
	message: string;
	suggestion: string;
}

const template = html<LoamViewFrame>`
	<p class="loading" role="status" ?hidden="${(x) => x.state !== 'loading'}">
		Opening ${(x) => x.heading}…
	</p>
	${when(
		(x) => x.state === 'failed',
		html<LoamViewFrame>`<loam-notice
			embedded
			:heading="${(x) => x.heading}"
			:message="${(x) => `${x.failure?.message ?? 'This view is unavailable.'} (${x.failure?.code ?? ''})`}"
			:suggestion="${(x) => x.failure?.suggestion ?? ''}"
		></loam-notice>`
	)}
	<div
		class="frame"
		?data-waiting="${(x) => x.state !== 'ready'}"
	></div>
`;

const styles = css`
	:host {
		display: block;
		position: relative;
		box-sizing: border-box;
		block-size: 100%;
		min-block-size: 0;
		background: var(--violet-color-surface-page);
		color: var(--violet-color-text-primary);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	:host([hidden]),
	[hidden] {
		display: none;
	}
	.loading {
		position: absolute;
		inset-block-start: 0;
		inset-inline-start: 0;
		margin: var(--violet-space-layout-page);
		color: var(--violet-color-text-secondary);
	}
	.frame {
		block-size: 100%;
	}
	.frame[data-waiting] {
		visibility: hidden;
	}
	iframe {
		display: block;
		inline-size: 100%;
		block-size: 100%;
		border: 0;
	}
	@media (forced-colors: active) {
		:host,
		.loading {
			background: Canvas;
			color: CanvasText;
		}
	}
`;

export class LoamViewFrame extends FASTElement {
	declare heading: string;
	declare state: 'loading' | 'ready' | 'failed';
	declare failure: ViewFrameFailure | null;
	/**
	 * The editor frame's answer to this view's own save request (documents specification, 5.6): a callback, set only on
	 * a document's editor, never an embed's, and never an event (step 7's R6 and re-check, 2; a same-page script is
	 * D54's, R10).
	 */
	onSaveRequest: (() => void) | undefined;
	#options: ViewFrameOptions | null = null;
	#channel: ProxyChannel | null = null;
	#host: ViewHost | null = null;
	/** A worker app's view, in the `worker` chunk: what ends it. */
	#stop: (() => void) | undefined;
	#selection: string | null | undefined;
	/** The shell's faces for the frame (`styles.css.fonts`, 6.2), once read. */
	#fonts = '';
	#dimensions = { width: 0, height: 0 };
	#readyTimer: ReturnType<typeof setTimeout> | undefined;
	#resize: ResizeObserver | null = null;
	#appearance: MutationObserver | null = null;
	#started = false;
	#leaving = false;

	constructor() {
		super();
		this.heading = '';
		this.state = 'loading';
		this.failure = null;
	}

	/** Give the frame its app before it connects. */
	configure(options: ViewFrameOptions): void {
		this.#options = options;
		this.heading = options.heading;
		this.#selection = options.selection;
	}

	set selection(id: string | null) {
		if (id === this.#selection) return;
		this.#selection = id;
		this.#host?.changeContext({ 'dev.loam/selection': id });
	}

	#selectionLevel: 'workspace' | 'project' | undefined;

	set selectionLevel(level: 'workspace' | 'project') {
		if (level === this.#selectionLevel) return;
		this.#selectionLevel = level;
		this.#host?.changeContext({ 'dev.loam/selectionLevel': level });
	}

	/** A new title reaches a document's view as `host-context-changed` (documents specification, 5.6). */
	retitle(title: string): void {
		const options = this.#options;
		if (!options?.document || title === options.document.title) return;
		options.document = { ...options.document, title };
		this.#host?.changeContext({ 'dev.loam/document': options.document });
	}

	/** A document's editor's `save()`: `dev.loam/editor-save`, rejecting on its error or after 10 seconds (5.6). */
	async save(): Promise<void> {
		const host = this.#host;
		if (!host?.initialized || this.#options?.document?.readOnly !== false) return;
		await host.save();
	}

	/** Focus enters the view, as Enter on its tab asks (5.8). */
	override focus(options?: FocusOptions): void {
		// A worker app's renderer frame has no channel here.
		(this.#channel?.frame ?? this.shadowRoot?.querySelector('iframe'))?.focus(options);
	}

	/** Another call changed the document (5.7). */
	documentChanged(change: DocumentChangeV1): void {
		if (this.#options?.document) this.#host?.documentChanged(change);
	}

	/** Dropped, as its tab is hidden or closed: told, and gone after its answer or 500 ms (5.6). */
	dispose(): Promise<void> {
		return new Promise((done) => {
			this.#gone = done;
			this.leave();
			if (!this.isConnected) done();
		});
	}

	#gone: (() => void) | undefined;

	/**
	 * Events this app may read were projected, or a mounted view's app changed: `host-context-changed` with
	 * `dev.loam/eventsChanged` (phase 5's 9.2, and 9.3's amendment for #4861).
	 */
	eventsChanged(hint: ViewHostContext['dev.loam/eventsChanged']): void {
		this.#host?.changeContext({ 'dev.loam/eventsChanged': hint });
	}

	/** An agent works in this app (#5635): `host-context-changed` with `dev.loam/activity`. */
	activityChanged(activity: ActivityHintV1): void {
		this.#host?.changeContext({ 'dev.loam/activity': activity });
	}

	/** The app's own sections changed: `host-context-changed` with `dev.loam/settingsChanged` (phase 4's 3.8). */
	settingsChanged(sections: string[]): void {
		this.#host?.changeContext({ 'dev.loam/settingsChanged': sections });
	}

	/** A change of route reaches the view as `host-context-changed`, and recreates nothing (7.6). */
	set route(route: string) {
		if (!this.#options || route === this.#options.route) return;
		this.#options.route = route;
		this.#host?.changeContext({ 'dev.loam/route': route });
	}

	override connectedCallback(): void {
		super.connectedCallback();
		if (this.#options && !this.#started) {
			this.#started = true;
			void this.#start(this.#options);
		}
	}

	/**
	 * Moved by `moveBefore`, it keeps its state: without this, the move falls back to a disconnect and a
	 * connect, which would end its view (5.6; the re-check's N-B1).
	 */
	connectedMoveCallback(): void {}

	override disconnectedCallback(): void {
		super.disconnectedCallback();
		clearTimeout(this.#readyTimer);
		this.#close();
		// Moved where the browser has no `moveBefore`, it starts again when it reconnects (documents 5.6).
		this.#started = false;
		this.state = 'loading';
	}

	async #start(options: ViewFrameOptions): Promise<void> {
		// A worker app's view is a renderer frame, never a view frame, in a chunk of its own (phase 7 specification, 3.3).
		if (options.port.manifest?.view?.runtime === 'worker') {
			this.#stop = (await loadWorker()).startWorkerView(this, options);
			return;
		}
		const broker = options.view;
		const sandboxOrigin = broker?.sandboxOrigin;
		if (!broker || !sandboxOrigin) {
			this.#fail({
				code: 'VIEW_SANDBOX_ORIGIN_INVALID',
				message: 'A view app needs a sandbox on a second origin.',
				suggestion: 'Deploy `dist/sandbox/` on a second origin and set `[sandbox] origin`.',
			});
			return;
		}
		const { ownerDocument: document } = this;
		// Read beside the view's HTML: after the first view, the faces are already built.
		const fonts = viewFonts(document);
		let source: { html: string };
		try {
			source = await options.source.read(options.resource);
		} catch (cause) {
			const { code, message, suggestion } = cause as Partial<ViewFrameFailure>;
			this.#fail({
				code: code ?? 'VIEW_RESOURCE_UNAVAILABLE',
				message: message ?? 'The view could not be read from the package.',
				suggestion: suggestion ?? 'Run `loam app pack`, and deploy again.',
			});
			return;
		}
		if (!this.isConnected || this.#leaving) return;
		const channel = new ProxyChannel({
			document,
			sandboxOrigin,
			title: options.heading,
			html: source.html,
			...(broker.admit ? { admit: broker.admit } : {}),
		});
		this.#channel = channel;
		this.#readDimensions();
		this.#host = new ViewHost({
			channel,
			broker,
			instance: options.port.instance,
			hostVersion: options.hostVersion,
			resource: options.resource,
			...(options.command !== undefined ? { command: options.command } : {}),
			...(options.mounted ? { quiet: true } : {}),
			context: () => this.#context(),
			// Only a document's editor, never its embed: an embed holds no draft and selects nothing (9.2).
			...(options.document?.readOnly === false
				? {
						onEditor: (kind: 'dirty' | 'selection' | 'save', params: unknown) =>
							kind === 'save'
								? this.onSaveRequest?.()
								: this.dispatchEvent(
										new CustomEvent(EDITOR_EVENTS[kind], {
											detail:
												kind === 'dirty'
													? { dirty: (params as { dirty?: unknown } | null)?.dirty === true }
													: ((params as { selection?: unknown } | null)?.selection ?? null),
											bubbles: true,
											composed: true,
										})
									),
					}
				: {}),
			onInitialized: () => {
				clearTimeout(this.#readyTimer);
				this.state = 'ready';
				options.onSettled?.(false);
			},
		});
		const host = this.#host;
		// Before `ui/initialize` they go in its context; after it, in `host-context-changed` (6.2).
		void fonts.then((css) => {
			// Not to a view on its way out, nor one a restart replaced.
			if (css === '' || this.#host !== host || this.#leaving) return;
			this.#fonts = css;
			host.changeContext({ styles: { css: { fonts: css } } });
		});
		this.#watch(document);
		this.#readyTimer = setTimeout(() => {
			this.#fail({
				code: 'VIEW_READY_TIMEOUT',
				message: `${options.heading} did not start in time.`,
				suggestion: 'Reopen it, and check that the view calls `ui/initialize`.',
			});
		}, VIEW_READY_TIMEOUT_MS);
		this.shadowRoot?.querySelector('.frame')?.append(channel.frame);
	}

	#context(): ViewHostContext {
		return {
			theme: this.#options?.theme() ?? 'light',
			platform: 'web',
			displayMode: 'inline',
			containerDimensions: { ...this.#dimensions },
			'dev.loam/tokens': readTokens(this.ownerDocument),
			...(this.#selection !== undefined ? { 'dev.loam/selection': this.#selection } : {}),
			...(this.#selectionLevel ? { 'dev.loam/selectionLevel': this.#selectionLevel } : {}),
			...(this.#options?.scope ? { 'dev.loam/scope': this.#options.scope } : {}),
			...(this.#options?.route !== undefined ? { 'dev.loam/route': this.#options.route } : {}),
			...(this.#options?.document ? { 'dev.loam/document': this.#options.document } : {}),
			...(this.#fonts !== '' ? { styles: { css: { fonts: this.#fonts } } } : {}),
		};
	}

	#readDimensions(): boolean {
		const { width, height } = this.getBoundingClientRect();
		const next = { width: Math.round(width), height: Math.round(height) };
		if (next.width === this.#dimensions.width && next.height === this.#dimensions.height) {
			return false;
		}
		this.#dimensions = next;
		return true;
	}

	/** A resize, and a change of theme or density, reach the view through `host-context-changed`. */
	#watch(document: Document): void {
		const view = document.defaultView ?? window;
		this.#resize = new view.ResizeObserver(() => {
			if (!this.#readDimensions()) return;
			this.#host?.changeContext({ containerDimensions: { ...this.#dimensions } });
		});
		this.#resize.observe(this);
		this.#appearance = new view.MutationObserver(() => {
			this.#host?.changeContext({
				theme: this.#options?.theme() ?? 'light',
				'dev.loam/tokens': readTokens(document),
			});
		});
		this.#appearance.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ['data-loam-theme', 'data-loam-density'],
		});
	}

	#fail(failure: ViewFrameFailure): void {
		clearTimeout(this.#readyTimer);
		this.#close();
		this.failure = failure;
		this.state = 'failed';
		this.#options?.onSettled?.(true);
	}

	#close(): void {
		this.#stop?.();
		this.#resize?.disconnect();
		this.#appearance?.disconnect();
		this.#resize = null;
		this.#appearance = null;
		this.#host?.dispose();
		this.#host = null;
		this.#channel?.close();
		this.#channel = null;
		// A restart reads the faces again, so a set missing a file is not handed on for good.
		this.#fonts = '';
	}

	/**
	 * Leave main. A view that has sent `initialized` is hidden, told, and removed after its answer or
	 * 500 ms: moving or removing its iframe would end it first. Before that, it is simply removed (6.2).
	 */
	leave(): void {
		if (this.#leaving) return;
		this.#leaving = true;
		clearTimeout(this.#readyTimer);
		const host = this.#host;
		if (!host?.initialized) {
			this.remove();
			this.#gone?.();
			return;
		}
		this.hidden = true;
		void host.teardown(VIEW_TEARDOWN_MS).finally(() => {
			this.remove();
			this.#gone?.();
		});
	}
}
attr(LoamViewFrame.prototype, 'heading');
attr(LoamViewFrame.prototype, 'state');
observable(LoamViewFrame.prototype, 'failure');

export const viewFrameDefinition = { name: 'loam-view-frame', template, styles } as const;
