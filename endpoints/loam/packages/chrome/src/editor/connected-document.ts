/**
 * @fileoverview The `connected-document` chunk (D270): what the tab of a document that a connected app keeps shows, loaded
 * when the first one opens. The kernel says which it is (`kernel.documentPage`): the app's own page for the document, in
 * the sandboxed frames of any mounted view; a preview from what Loam knows, where the app has no page; or why it cannot be
 * shown now, and what to do. The app is asked only once the tab is in sight, so an agent's `document-open` and a tab kept
 * in the background ask nothing. A page is kept while its tab is open, hidden or not. It goes when the person opens
 * another project, and when the app no longer has the document, is turned off or removed, or another person signs in; while
 * the app cannot be reached it stays, under a line that says so. Nothing polls: the tab looks again when the kernel says
 * that something changed.
 */

import { css, FASTElement, html, observable, Updates } from '@lushly-dev/fast-element';
import type { AppPort, DocumentPageV1, KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import type { DocumentRecordV1, LoamEditorElementV1 } from '@lushly-dev/loam-sdk';
import { followActivity } from '../apps/activity-hints.js';
import { quietButton } from '../elements/styles.js';
import { agoOf } from '../sections/ago.js';
import { isoOf } from '../sections/dom.js';
import type { LoamViewFrame } from '../view/view-frame.js';
import type { LoamEditorFrame } from './editor-frame.js';

type State = DocumentPageV1['state'];
type Act = 'open' | 'connect' | 'trash' | 'again';

/** What a state offers. */
const ACTS: Partial<Record<State, Act[]>> = {
	preview: ['open'],
	lost: ['connect'],
	gone: ['trash'],
	failed: ['again', 'open'],
};
const labelOf = (act: Act, app: string): string =>
	({ open: `Open ${app}`, connect: 'Connect again', trash: 'Move to trash', again: 'Try again' })[
		act
	];

/** `text` as a sentence, whoever wrote it. */
const sentence = (text = ''): string => {
	const said = text.trim();
	return said === '' || /[.!?…]$/.test(said) ? said : `${said}.`;
};
const said = (error: { message?: string; suggestion?: string | undefined } | undefined) =>
	[error?.message, error?.suggestion].map(sentence).filter(Boolean).join(' ');

/** What a state says, under the document's title. */
function wordsOf({ state, app, type, error }: DocumentPageV1): string {
	switch (state) {
		case 'preview':
			return `${type} in ${app}`;
		case 'lost':
			return `${app} is not connected. Start it, then connect again.`;
		case 'off':
			return `${app} is turned off. Ask the owner of this workspace to turn it on.`;
		case 'removed':
			return 'The app that keeps this document is not here any more. Loam still lists it.';
		case 'gone':
			return `No longer in ${app}. Bring it back there, or move it to the trash.`;
		case 'failed':
			return `${app || 'Loam'} could not open this document. ${said(error)}`;
		default:
			return '';
	}
}

/** Whether `event` may change what the tab shows. No call the tab makes itself is among them, so it never asks in a loop. */
const changes = ({ command, instance, ...event }: KernelEvent, own: string): boolean =>
	event.experiments === true ||
	event.actorChanged === true ||
	/^(workspace-app-set|document-(sync|restore)|project-(update|archive|restore)|auth-.+)$/.test(
		command
	) ||
	(command === 'app-instance-refresh' && instance === own);

const template = html<LoamConnectedDocument>`
	<div class="said" ?data-empty="${(x) => x.page && x.words === ''}" ?data-line="${(x) => x.page}">
		<h2 tabindex="-1" dir="auto" ?hidden="${(x) => x.page}">${(x) => x.heading}</h2>
		<p role="status">${(x) => x.words}</p>
		<p ?hidden="${(x) => x.changed === null}">
			Changed <time datetime="${(x) => isoOf(x.changed ?? 0)}">${(x) => agoOf(x.changed ?? 0, Date.now()).replace(/^J/, 'j')}</time>
		</p>
		<p class="summary" dir="auto" ?hidden="${(x) => !x.summary}">${(x) => x.summary}</p>
		<div class="acts" ?hidden="${(x) => !x.first}">
			<button class="quiet" type="button" aria-disabled="${(x) => x.busy}" @click="${(x) => x.act(0)}">${(x) => x.first}</button>
			<button class="quiet" type="button" aria-disabled="${(x) => x.busy}" ?hidden="${(x) => !x.second}" @click="${(x) => x.act(1)}">${(x) => x.second}</button>
		</div>
	</div>
	<p class="opening" tabindex="-1" ?hidden="${(x) => !x.page || x.settled}">Opening ${(x) => x.heading}…</p>
	<slot></slot>
`;

const styles = css`
	:host {
		display: flex;
		flex-direction: column;
		position: relative;
		box-sizing: border-box;
		overflow: auto;
		color: var(--violet-color-text-primary);
	}
	[hidden] {
		display: none !important;
	}
	.said {
		display: grid;
		justify-items: start;
		gap: var(--violet-space-stack-group);
		max-inline-size: calc(var(--violet-shell-size-main-min) * 1.6);
		padding: var(--violet-space-layout-page);
	}
	/* Over the page, which goes on under it. */
	.said[data-line] {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		max-inline-size: none;
		padding-block: var(--violet-space-stack-tight);
		border-block-end: 1px solid var(--violet-color-state-warning-border);
		background: var(--violet-color-state-warning-background);
		& p {
			color: var(--violet-color-state-warning-text);
		}
	}
	/* Unseen and still there, so that a screen reader hears what comes into it. */
	.said[data-empty] {
		position: absolute;
		inline-size: 1px;
		block-size: 1px;
		padding: 0;
		border: 0;
		overflow: hidden;
		clip-path: inset(50%);
	}
	h2 {
		margin: 0;
		font-size: var(--violet-type-heading-page-size);
		line-height: var(--violet-type-heading-page-line);
		font-weight: var(--violet-type-heading-page-weight);
		overflow-wrap: anywhere;
	}
	h2:focus-visible,
	.opening:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
	}
	p {
		margin: 0;
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		overflow-wrap: anywhere;
	}
	.summary {
		color: var(--violet-color-text-primary);
	}
	.acts {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-group);
	}
	.quiet {
		border-color: var(--violet-color-action-secondary-border);
		background: var(--violet-color-action-secondary-background);
		color: var(--violet-color-action-secondary-text);
	}
	.opening {
		padding: var(--violet-space-layout-page);
	}
	::slotted(loam-view-frame) {
		flex: 1 1 auto;
		min-block-size: 0;
	}
	/* It loads unseen and unheard: the tab has said that it opens. */
	::slotted([data-opening]) {
		position: absolute;
		inset: 0;
		visibility: hidden;
	}
	@media (forced-colors: active) {
		.said[data-line] {
			border-color: CanvasText;
			background: Canvas;
		}
		.said p {
			color: CanvasText;
		}
		h2:focus-visible,
		.opening:focus-visible {
			outline-color: Highlight;
		}
	}
`;

export class LoamConnectedDocument extends FASTElement implements LoamEditorElementV1 {
	/** The app's page shows, or may be about to: then `words` is the line over it, where there is one. */
	declare page: boolean;
	/** The page has started. */
	declare settled: boolean;
	declare heading: string;
	declare words: string;
	declare changed: number | null;
	declare summary: string;
	declare first: string;
	declare second: string;
	declare busy: boolean;
	#kernel!: LoamKernel;
	#record!: DocumentRecordV1;
	#frame!: LoamEditorFrame;
	#theme!: () => 'light' | 'dark';
	/** What it shows, as the kernel last answered in full. */
	#shown: DocumentPageV1 | undefined;
	#acts: Act[] = [];
	#view: LoamViewFrame | undefined;
	/** Ends the page's slot. */
	#end: (() => void) | undefined;
	/** Ends what tells the page of agents' calls. */
	#unfollow: (() => void) | undefined;
	#ended = false;
	/** Another person signed in: a page that the last one opened is not theirs. */
	#left = false;
	/** To be asked again even where nothing seems to have changed. */
	#again = false;
	/** Why the page that shows did not start, until the tab has said so. */
	#broken: DocumentPageV1['error'];
	#running: Promise<void> | undefined;
	#more = false;
	/** Waits for the tab to be in sight. */
	#sight: IntersectionObserver | undefined;
	#stop: Array<() => void> = [];

	constructor() {
		super();
		this.page = true;
		this.settled = this.busy = false;
		this.heading = this.words = this.summary = this.first = this.second = '';
		this.changed = null;
	}

	/** Moved by `moveBefore`, it keeps its page (documents specification, 5.6). */
	connectedMoveCallback(): void {}

	/** Say what the document is, and go on saying it until its tab closes. */
	async start(
		frame: LoamEditorFrame,
		kernel: LoamKernel,
		record: DocumentRecordV1,
		theme: () => 'light' | 'dark'
	): Promise<void> {
		this.#frame = frame;
		this.#kernel = kernel;
		this.#record = record;
		this.#theme = theme;
		this.heading = record.title;
		this.#stop.push(
			kernel.subscribe((event) => {
				if (!changes(event, record.instance)) return;
				if (event.personChanged || (event.success && /^auth-sign-(in|out)$/.test(event.command)))
					this.#left = true;
				if (event.command !== 'document-sync') this.#again = true;
				void this.#look();
			})
		);
		// Before then no app is known, and each would read as removed. The tab may close meanwhile, which ends all this.
		await kernel.appsReady;
		await this.#look();
	}

	/** Look, one at a time, and once more for what changed meanwhile. */
	#look(): Promise<void> {
		this.#more = true;
		this.#running ??= this.#settle();
		return this.#running;
	}

	async #settle(): Promise<void> {
		while (this.#more && !this.#ended) {
			this.#more = false;
			try {
				await this.#step();
			} catch (cause) {
				reportError(cause);
				// A page that shows goes too: nothing says any more that it may stay.
				if (!this.#ended)
					await this.#show({
						state: 'failed',
						title: this.#record.title,
						app: '',
						type: '',
						changedAt: null,
						error: {
							message: 'Loam could not load or read what it needs for it',
							suggestion: 'Try again. If it goes on, reload the page',
						},
					});
			}
		}
		this.#running = undefined;
	}

	async #step(): Promise<void> {
		const ask = async (look: boolean) => {
			const answer = await this.#kernel.documentPage?.(this.#record.id, { look });
			if (!answer) throw new Error('This kernel shows no document that an app keeps');
			return answer;
		};
		if (this.#left) this.#drop();
		this.#left = false;
		const was = this.#shown;
		if (was) {
			// What Loam knows by itself comes first: it asks the app nothing, and may be all there is to say.
			const now = await ask(true);
			if (this.#ended || this.#left) return;
			const opens = now.state === 'page' || now.state === 'preview';
			// Said here, in its turn, so that it is never said over what the app or the document has come to since.
			if (this.#broken && (opens || now.state === 'waiting')) {
				this.#again = false;
				return this.#show({ ...now, state: 'failed', error: this.#broken });
			}
			if (now.state === 'waiting') return;
			if (this.#view && !this.#broken && (opens || now.state === 'lost')) return this.#line(now);
			if (!opens) return this.#show(now);
			const same = now.title === was.title && now.changedAt === was.changedAt;
			if (same && !this.#again && (was.state === 'preview' || was.state === 'failed')) return;
		}
		if (!this.#frame.checkVisibility()) return this.#wait();
		this.#again = false;
		const answer = await ask(false);
		if (this.#ended || this.#left) answer.end?.();
		// The app is still connecting, and the kernel says when it has.
		else if (answer.state !== 'waiting') await this.#show(answer);
	}

	/** Go on once the tab is in sight. */
	#wait(): void {
		if (this.#sight) return;
		this.#sight = new IntersectionObserver((seen) => {
			if (!seen.some(({ isIntersecting }) => isIntersecting)) return;
			this.#sight?.disconnect();
			this.#sight = undefined;
			this.#again = true;
			void this.#look();
		});
		this.#sight.observe(this.#frame);
	}

	/** Change what shows with `change`, focus staying in the tab where it was in what goes. */
	async #change(change: () => void): Promise<void> {
		const had = this.matches(':focus-within');
		change();
		await Updates.next();
		// What had it and is now hidden still has it, until the browser draws.
		if (
			had &&
			!this.#view?.matches(':focus-within') &&
			!this.shadowRoot?.activeElement?.checkVisibility()
		)
			this.focus();
	}

	async #show(answer: DocumentPageV1): Promise<void> {
		let view: LoamViewFrame | undefined;
		if (answer.slot) {
			try {
				const { defineViewFrame } = await import('../view/view.js');
				await defineViewFrame();
			} catch (cause) {
				answer.end?.();
				throw cause;
			}
			if (this.#ended || this.#left) return answer.end?.();
			view = this.#pageOf(answer, answer.slot);
		}
		await this.#change(() => {
			this.#drop();
			this.#shown = answer;
			this.#end = answer.end;
			this.#view = view;
			this.page = view !== undefined;
			// One the person may not read has no title to show.
			this.heading = answer.title || 'This document';
			this.words = wordsOf(answer);
			this.changed = answer.state === 'preview' ? answer.changedAt : null;
			this.summary = answer.summary ?? '';
			this.#offer(answer);
			if (view) this.append(view);
		});
	}

	/** The app's page, in the frames that any mounted view has. */
	#pageOf(answer: DocumentPageV1, slot: NonNullable<DocumentPageV1['slot']>): LoamViewFrame {
		const view = this.ownerDocument.createElement('loam-view-frame') as LoamViewFrame;
		view.dataset.opening = '';
		view.configure({
			port: { instance: slot.instance } as AppPort,
			view: slot.view,
			source: slot.source,
			heading: answer.title,
			hostVersion: String(this.#kernel.version),
			resource: slot.uri,
			scope: slot.scope,
			mounted: true,
			theme: this.#theme,
			onSettled: (failed) => {
				if (view !== this.#view) return;
				if (failed) {
					this.#broken = {
						message: `The page that ${answer.app} has for it did not start`,
						suggestion: `Try again. If it goes on, tell who makes ${answer.app}`,
					};
					void this.#look();
					return;
				}
				delete view.dataset.opening;
				// From the line that said so into the page, once that is drawn.
				const waited = this.shadowRoot?.activeElement?.className === 'opening';
				this.settled = true;
				if (waited) void Updates.next().then(() => this.focus());
			},
		});
		// Until the slot ends.
		slot.onChange((hint) => view.eventsChanged(hint));
		this.#unfollow = followActivity(this.#kernel, slot, () => [view]);
		return view;
	}

	/** What is said over the page, which stays. */
	#line(now: DocumentPageV1): Promise<void> {
		return this.#change(() => {
			this.heading = now.title;
			this.#view?.shadowRoot?.querySelector('iframe')?.setAttribute('title', now.title);
			this.words = wordsOf({ ...now, state: now.state === 'lost' ? 'lost' : 'page' });
			this.#offer(now.state === 'lost' ? now : undefined);
		});
	}

	#offer(answer: DocumentPageV1 | undefined): void {
		// One of no app that is known has none to open.
		this.#acts = ((answer && ACTS[answer.state]) ?? []).filter(
			(act) => act !== 'open' || answer?.app
		);
		const [first = '', second = ''] = this.#acts.map((act) => labelOf(act, answer?.app ?? ''));
		this.first = first;
		this.second = second;
	}

	/** The page goes, and nothing it still sends is answered. */
	#drop(): void {
		this.#unfollow?.();
		this.#unfollow = undefined;
		this.#end?.();
		this.#end = undefined;
		this.#view?.leave();
		this.#view = undefined;
		this.#broken = undefined;
		this.settled = false;
	}

	/** A press of the button at `index`. */
	async act(index: number): Promise<void> {
		const act = this.#acts[index];
		if (this.busy || !act) return;
		this.busy = true;
		const { id, instance } = this.#record;
		try {
			if (act === 'again') {
				this.words = `Opening ${this.heading}…`;
				this.#again = true;
			} else if (act === 'connect') {
				this.words = `Connecting to ${this.#shown?.app}…`;
				// How it went is what the tab says next.
				await this.#kernel.call('app-instance-refresh', { instance });
			} else {
				const { success, error } =
					act === 'open'
						? await this.#kernel.call('app-open', { instance })
						: await this.#kernel.call('document-trash', { document: id });
				if (!success) this.words = said(error);
				return;
			}
			await this.#look();
		} finally {
			this.busy = false;
		}
	}

	/**
	 * Focus enters the page, as Enter on its tab asks (documents specification, 5.8), through the line that says it opens;
	 * or the heading of what is said.
	 */
	override focus(options?: FocusOptions): void {
		if (this.settled) this.#view?.focus(options);
		else this.shadowRoot?.querySelector<HTMLElement>(this.page ? '.opening' : 'h2')?.focus(options);
	}

	/** Its tab closed: the page is told, and is gone after its answer or 500 ms. */
	async dispose(): Promise<void> {
		if (this.#ended) return;
		this.#ended = true;
		for (const stop of this.#stop) stop();
		this.#sight?.disconnect();
		this.#unfollow?.();
		try {
			await this.#view?.dispose();
		} finally {
			this.#end?.();
		}
	}
}
for (const name of [
	'page',
	'settled',
	'heading',
	'words',
	'changed',
	'summary',
	'first',
	'second',
	'busy',
])
	observable(LoamConnectedDocument.prototype, name as keyof LoamConnectedDocument);

const definition = {
	name: 'loam-connected-document',
	template,
	styles: [quietButton, styles],
} as const;

/** Fill the tab of `record`, and keep it as the app and its document stand, until the tab closes. */
export async function openConnected(
	frame: LoamEditorFrame,
	kernel: LoamKernel,
	record: DocumentRecordV1,
	theme: () => 'light' | 'dark'
): Promise<void> {
	if (!customElements.get(definition.name))
		await (LoamConnectedDocument as typeof FASTElement).define(definition as never);
	// Closed while this loaded.
	if (frame.listener === null) return;
	const element = frame.ownerDocument.createElement(definition.name) as LoamConnectedDocument;
	// From the start, so that the tab ends it whenever it closes.
	frame.openKit(element);
	await element.start(frame, kernel, record, theme);
}
