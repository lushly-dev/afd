/**
 * @fileoverview Rendering the kernel's overlays (phase 1 specification, section 8): one `loam-toast` per
 * toast, with its timer, and the one `loam-modal`. The kernel holds the state, so a press and a timer are
 * `overlay-dismiss`, and what closes on screen is what `overlay-list` no longer lists.
 *
 * A modal makes everything outside it inert, the top layer too, so a toast could neither be read out nor
 * dismissed behind one: while any modal is open, a new toast waits and a shown one's timer stops.
 *
 * Phase 4 (its 6.1 to 6.7): a toast shows the owner line the kernel set, its link, and never times out when sticky;
 * the region is an F6 stop while it holds a toast; and popovers render from the `overlays` chunk, loaded with the
 * first. The page's anchors answer the kernel's `overlayAnchors` once this attaches.
 *
 * Step 4: the slot's modal or prompt is the one `loam-modal` here, `showModal()`; each open dialog, `show()`, a prompt's
 * fields and the global strips render from the `overlays` chunk (its review's R3). A question shows the owner line and
 * an app's own element, mounted in the scope the overlay was opened in (D83). A person's answer reaches the kernel
 * through the question's private callback, never an event; what the kernel accepted is told to `hearAnswers`, and
 * what it refused shows in the question, which stays open.
 */

import { Updates } from '@lushly-dev/fast-element';
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import type {
	OverlayAnchorV1,
	OverlayResultV1,
	OverlayV1,
	PromptInputV1,
	ScopeV1,
	ToastInputV1,
} from '@lushly-dev/loam-sdk';
import { deepActiveElement, tellAnswered } from '../elements/events.js';
import {
	type AnswerFn,
	bindAnswer,
	type LoamModal,
	type QuestionInput,
	type QuestionOptions,
} from '../elements/modal.js';
import type { LoamShell } from '../elements/shell.js';
import {
	type LoamToast,
	type LoamToastRegion,
	TOAST_DISMISS_EVENT,
	TOAST_INBOX_EVENT,
	type ToastTone,
} from '../elements/toast.js';
import { type AnchorOwner, anchorOwnerOf } from './anchors.js';
import { focusFallback } from './focus-fallback.js';
import type { OverlayLayer } from './overlays.js';

/** Finds a popover's anchor on the page, or null (6.3). */
export type AnchorFinder = (owner: AnchorOwner, anchor: OverlayAnchorV1) => HTMLElement | null;

/**
 * An app's own element for a question (6.4), mounted in its registry with a surface port of `scope`, the scope the
 * overlay was opened in (D83); null when it has none here.
 */
export type OverlayMounter = (
	instance: string,
	element: string,
	scope: ScopeV1 | undefined
) => HTMLElement | null;

/** What the `overlays` chunk takes from this one, passed rather than imported, so neither parts a chunk of its own. */
export interface LayerHelpers {
	ownerLine(from: OverlayV1['from']): string;
	focusFallback: typeof focusFallback;
	anchorOwnerOf: typeof anchorOwnerOf;
	/** How a question shows, and its private answer callback (step 4). */
	optionsOf(overlay: OverlayV1): QuestionOptions;
	/** Bind a question's private answer callback (step 4; the trust review's blocker 1). */
	bindAnswer(question: LoamModal): void;
}

/** Whether an overlay holds words an app, an agent or a server chose. The close prompt's are the shell's own (7.3). */
const needsWords = ({ from, for: asks, kind }: OverlayV1): boolean =>
	from !== undefined || (asks ? asks.kind !== 'close' : kind === 'prompt');

/** Whether an overlay asks about a call, whose input a person reads before they answer (#6491). */
const needsReader = ({ for: asks }: OverlayV1): boolean =>
	asks !== undefined && asks.kind !== 'close';

export class OverlaySurfaces {
	readonly #shell: LoamShell;
	readonly #kernel: LoamKernel;
	readonly #find: AnchorFinder;
	readonly #mountOf: OverlayMounter;
	#layer: Promise<OverlayLayer> | undefined;
	/** The words for what an app or a server chose (7.2, #6490), loaded with the first overlay that has any, and kept. */
	#words: typeof import('../preview-words.js') | undefined;
	/** What shows a question's input (7.2, #6491), loaded with the first question about a call, and kept. */
	#reader: typeof import('../elements/input-reader.js') | undefined;
	readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
	readonly #durations = new Map<string, number>();
	#waiting = false;
	#region: LoamToastRegion | null = null;
	#modal: LoamModal | null = null;
	#reads = 0;

	#onDismiss = (event: Event) => {
		const { overlayId } = (event as CustomEvent<{ overlayId: string }>).detail;
		void this.#kernel.call('overlay-dismiss', { overlayId, reason: 'user' });
	};

	/** A sticky toast's "Open inbox" (6.7): dismissed as the person's, with 6.2's `inbox`, then the inbox at its notice. */
	#onInbox = (event: Event) => {
		const { overlayId, notification } = (
			event as CustomEvent<{ overlayId: string; notification: string }>
		).detail;
		// Focus leaves the toast first, so its removal sends it nowhere: the inbox takes it, at the notice.
		(deepActiveElement(this.#shell.ownerDocument) as HTMLElement | null)?.blur();
		void this.#kernel
			.call('overlay-dismiss', { overlayId, reason: 'inbox' })
			.then(() => this.#kernel.call('section-open', { section: 'inbox', path: notification }));
	};

	/**
	 * A person's answer to `question`, as its private callback (the review's 2): its own id, then the kernel's word.
	 * What the kernel accepted is told to `hearAnswers`; what it refused shows in that question, which stays open.
	 */
	#answerFor(question: LoamModal): AnswerFn {
		return (overlayId, result, value, reason) =>
			void (async () => {
				const asked = this.#asks.get(overlayId);
				// The palette's input prompt runs its command with what it collected (phase 4 specification, 7.1); a confirm_prompt
				// command's confirmation replaces it in the slot, and this call waits for that answer too (R15).
				if (asked?.kind === 'input' && result !== 'cancel') {
					const ran = await this.#kernel.call('palette-run', {
						command: asked.command,
						prompt: overlayId,
						input: value ?? {},
					});
					if (ran.success) {
						tellAnswered(this.#shell, overlayId, 'confirm');
						return;
					}
					if (!ran.error) return;
					const { message, suggestion, code } = ran.error;
					const words = suggestion ? `${message}. ${suggestion}` : message;
					if (question.overlayId === overlayId)
						question.refuse(this.#words?.visible(words) ?? words);
					// The prompt has gone, so the run itself failed: said as long as a toast may last. A person's own
					// decline needs no word.
					else if (code !== 'CONFIRMATION_DECLINED')
						void this.#kernel.call('toast-show', {
							message: this.#toastWords(words),
							tone: 'danger',
							durationMs: 30_000,
						});
					return;
				}
				const answered = await this.#kernel.call<OverlayResultV1>('overlay-dismiss', {
					overlayId,
					result,
					// `withdrawn` for the shell's own questions alone (third round, F): an app's modal a script closed is an
					// ordinary cancel, as before, which the kernel takes, so the page and the kernel never disagree.
					reason: reason === 'withdrawn' && asked !== undefined ? 'withdrawn' : 'user',
					...(value !== undefined ? { value } : {}),
				});
				if (answered.success && answered.data) {
					// The close prompt names its tab, so its answer acts whichever close opened it (7.3).
					tellAnswered(
						this.#shell,
						overlayId,
						answered.data.result,
						asked?.kind === 'close' && asked.tab !== undefined
							? {
									tab: asked.tab,
									...(asked.scope ? { scope: asked.scope } : {}),
									...(asked.document ? { document: asked.document } : {}),
								}
							: undefined
					);
					return;
				}
				if (!answered.error || question.overlayId !== overlayId) return;
				const { message, suggestion } = answered.error;
				const words = suggestion ? `${message}. ${suggestion}` : message;
				question.refuse(this.#words?.visible(words) ?? words);
			})();
	}

	/** The kernel's own prompts shown, by id: what each asks (7.1 to 7.3), for its answer's path. */
	readonly #asks = new Map<string, NonNullable<OverlayV1['for']>>();

	constructor(
		shell: LoamShell,
		kernel: LoamKernel,
		find: AnchorFinder = () => null,
		mountOf: OverlayMounter = () => null
	) {
		this.#shell = shell;
		this.#kernel = kernel;
		this.#find = find;
		this.#mountOf = mountOf;
	}

	get modalOpen(): boolean {
		return this.#modal?.isOpen === true;
	}

	/** Whether a modal's closing should read again: a toast waits, or a shown one's timer stopped. */
	get waiting(): boolean {
		// A hidden toast's timer is a toast's too: held under a modal, and read again when one opens or closes (B1).
		return this.#waiting || (this.#region?.childElementCount ?? 0) > 0 || this.#hidden.size > 0;
	}

	/** Any modal: this one, the tasks panel, the palette, or a compact drawer. */
	get #anyModal(): boolean {
		const shell = this.#shell;
		return (
			this.modalOpen ||
			shell.tasksOpen === true ||
			(customElements.get('loam-palette') !== undefined && shell.palette?.isOpen === true) ||
			shell.drawerOpen()
		);
	}

	announce(text: string): void {
		this.#region?.announce(text);
	}

	/** Once the shell has rendered: the region is a live region, so it must exist before its text. */
	attach(): void {
		const { ownerDocument: doc, shadowRoot } = this.#shell;
		this.#region = doc.createElement('loam-toast-region') as LoamToastRegion;
		// Hold all toast timers (shown and hidden alike) while hovering or focusing the toast region (WCAG 2.2.1, #2104).
		const pause = () => this.#pauseToasts();
		const resume = () => this.#resumeToasts();
		this.#region.addEventListener('mouseenter', pause);
		this.#region.addEventListener('focusin', pause);
		this.#region.addEventListener('mouseleave', resume);
		this.#region.addEventListener('focusout', () => queueMicrotask(resume));
		this.#modal = doc.createElement('loam-modal') as LoamModal;
		bindAnswer(this.#modal, this.#answerFor(this.#modal));
		shadowRoot?.append(this.#region, this.#modal);
		this.#shell.addEventListener(TOAST_DISMISS_EVENT, this.#onDismiss);
		this.#shell.addEventListener(TOAST_INBOX_EVENT, this.#onInbox);
		const anchors = this.#shell.overlayAnchors;
		if (anchors) anchors.resolve = (owner, anchor) => this.#find(owner, anchor) !== null;
	}

	dispose(): void {
		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#timers.clear();
		this.#durations.clear();
		this.#pauseHidden();
		this.#hidden.clear();
		this.#shell.removeEventListener(TOAST_DISMISS_EVENT, this.#onDismiss);
		this.#shell.removeEventListener(TOAST_INBOX_EVENT, this.#onInbox);
		this.#region?.remove();
		this.#modal?.remove();
		this.#region = null;
		this.#modal = null;
		const anchors = this.#shell.overlayAnchors;
		if (anchors) delete anchors.resolve;
		void this.#layer?.then((layer) => layer.dispose());
		this.#layer = undefined;
	}

	/** The `overlays` chunk, loaded with the first popover, dialog, prompt or strip, and kept. */
	#loadLayer(): Promise<OverlayLayer> {
		this.#layer ??= import('./overlays.js').then(
			({ createPopoverLayer }) =>
				createPopoverLayer(this.#shell, this.#kernel, this.#find, {
					ownerLine: (from) => this.#ownerLine(from),
					focusFallback,
					anchorOwnerOf,
					optionsOf: (overlay) => this.#optionsOf(overlay),
					bindAnswer: (question) => bindAnswer(question, this.#answerFor(question)),
				}),
			(cause) => {
				this.#layer = undefined;
				throw cause;
			}
		);
		return this.#layer;
	}

	async read(): Promise<void> {
		const read = ++this.#reads;
		const result = await this.#kernel.call<{ overlays: OverlayV1[] }>('overlay-list');
		if (read !== this.#reads || !result.success || !result.data) return;
		let { overlays } = result.data;
		const asked = !this.#reader && overlays.some(needsReader);
		if (asked || (!this.#words && overlays.some(needsWords))) {
			const [words, reader] = await Promise.allSettled([
				import('../preview-words.js'),
				asked ? import('../elements/input-reader.js') : this.#reader,
			]);
			// Either is kept without the other, so what needs only the words shows.
			if (words.status === 'fulfilled') this.#words = words.value;
			else reportError(words.reason);
			if (reader.status === 'fulfilled') this.#reader = reader.value;
			else reportError(reader.reason);
			if (read !== this.#reads) return;
			// They did not load, so what an app or a server chose would show raw: only the shell's own shows. The next read
			// asks for them again, as every engine does for a module that failed (#5855).
			if (!this.#words) overlays = overlays.filter((each) => !needsWords(each));
			// Nor does a question whose input can't be read.
			if (!this.#reader) overlays = overlays.filter((each) => !needsReader(each));
		}
		const slot = overlays.find(({ kind }) => kind === 'modal' || kind === 'prompt');
		const dialogs = overlays.filter((each) => each.kind === 'dialog' && !each.state);
		const strips = overlays.filter(({ kind }) => kind === 'global');
		const popovers = overlays.filter(({ kind }) => kind === 'popover');
		const wanted = slot?.kind === 'prompt' || dialogs.length + strips.length + popovers.length > 0;
		const layer = wanted || this.#layer ? await this.#loadLayer() : undefined;
		if (read !== this.#reads) return;
		await this.#renderModal(slot, layer);
		if (read !== this.#reads) return;
		// Shown toasts, then a muted app's hidden ones, whose timers are held under the same modals (step 5's R2).
		const toasts = overlays.filter(({ kind }) => kind === 'toast');
		this.#renderToasts(toasts.filter(({ hidden }) => !hidden));
		this.#runHidden(toasts.filter(({ hidden }) => hidden));
		if (!layer) return;
		layer.render(popovers);
		await layer.renderDialogs(dialogs);
		layer.renderGlobals(strips);
	}

	/** Open hidden toasts (a muted app's, 3.7) in age order, with each timed toast's duration and active timer. */
	readonly #hidden = new Map<
		string,
		{ timer?: ReturnType<typeof setTimeout>; duration?: number }
	>();

	get #regionHeld(): boolean {
		return Boolean(this.#region?.matches?.(':hover') || this.#region?.matches?.(':focus-within'));
	}

	#pauseToasts(): void {
		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#timers.clear();
		this.#pauseHidden();
	}

	#resumeToasts(): void {
		if (this.#anyModal || this.#regionHeld) return;
		for (const child of this.#region?.children ?? []) {
			const { overlayId } = child as LoamToast;
			const duration = this.#durations.get(overlayId);
			if (duration !== undefined && !this.#timers.has(overlayId))
				this.#startTimer(overlayId, duration);
		}
		this.#resumeHidden();
	}

	#pauseHidden(): void {
		for (const entry of this.#hidden.values()) {
			if (entry.timer !== undefined) {
				clearTimeout(entry.timer);
				entry.timer = undefined;
			}
		}
	}

	#resumeHidden(): void {
		if (this.#anyModal || this.#regionHeld) return;
		for (const [id, entry] of this.#hidden) {
			if (entry.duration === undefined || entry.timer !== undefined) continue;
			entry.timer = setTimeout(() => {
				this.#hidden.delete(id);
				void this.#kernel.call('overlay-dismiss', { overlayId: id, reason: 'timeout' });
			}, entry.duration);
		}
	}

	/**
	 * A muted app's toasts (3.7; step 5's R2, #2104): never drawn, but a timed one uses the same modal and
	 * toast-region hover/focus hold and restart rule as a shown toast. Run after `#renderToasts`, which resets
	 * `waiting`.
	 */
	#runHidden(toasts: OverlayV1[]): void {
		const open = new Set(toasts.map(({ overlayId }) => overlayId));
		for (const [id, entry] of this.#hidden) {
			if (open.has(id)) continue;
			if (entry.timer !== undefined) clearTimeout(entry.timer);
			this.#hidden.delete(id);
		}
		for (const { overlayId, input } of toasts) {
			if (this.#hidden.has(overlayId)) continue;
			const { sticky, durationMs } = input as ToastInputV1;
			this.#hidden.set(overlayId, sticky ? {} : { duration: durationMs ?? 5000 });
		}
		if (this.#anyModal || this.#regionHeld) {
			this.#pauseHidden();
			if (
				this.#anyModal &&
				[...this.#hidden.values()].some((entry) => entry.duration !== undefined)
			)
				this.#waiting = true;
			return;
		}
		this.#resumeHidden();
	}

	#renderToasts(toasts: OverlayV1[]): void {
		const region = this.#region;
		if (!region) return;
		const shown = new Map(
			[...region.children].map((child) => [(child as LoamToast).overlayId, child as LoamToast])
		);
		for (const [id, toast] of shown) {
			if (toasts.some(({ overlayId }) => overlayId === id)) continue;
			this.#stopTimer(id);
			this.#durations.delete(id);
			const doc = this.#shell.ownerDocument;
			const hadFocus = deepActiveElement(doc)?.getRootNode() === toast.shadowRoot;
			toast.remove();
			if (hadFocus) focusFallback(this.#shell);
		}
		const held = this.#anyModal;
		this.#waiting = false;
		for (const { overlayId, input, from, notification } of toasts) {
			if (shown.has(overlayId)) continue;
			if (held) {
				this.#waiting = true;
				continue;
			}
			const { message, tone, durationMs, sticky, link } = input as ToastInputV1;
			const toast = this.#shell.ownerDocument.createElement('loam-toast') as LoamToast;
			toast.overlayId = overlayId;
			toast.message = message;
			toast.tone = (tone ?? 'info') as ToastTone;
			toast.from = this.#ownerLine(from);
			// A toast that also landed in the inbox offers "Open inbox" (phase 4 specification, 6.7).
			toast.notification = notification ?? '';
			if (link) void this.#linkOf(toast, link);
			region.append(toast);
			// A sticky toast has no timer: it stays until a person dismisses it (6.1).
			if (!sticky) this.#durations.set(overlayId, durationMs ?? 5000);
		}
		const paused = held || this.#regionHeld;
		for (const child of region.children) {
			const { overlayId } = child as LoamToast;
			if (paused) this.#stopTimer(overlayId);
			else if (!this.#timers.has(overlayId)) {
				const duration = this.#durations.get(overlayId);
				if (duration !== undefined) this.#startTimer(overlayId, duration);
			}
		}
		// An F6 stop while it holds a toast (6.7).
		if (region.childElementCount > 0) region.dataset.part = 'toasts';
		else delete region.dataset.part;
	}

	/** A toast's link (6.4), formed in the `overlays` chunk, which holds the URL scheme's formatting. */
	async #linkOf(toast: LoamToast, link: NonNullable<ToastInputV1['link']>): Promise<void> {
		const { toastHref } = await import('./overlays.js');
		toast.href = await toastHref(this.#kernel, this.#shell.base, link);
	}

	#startTimer(overlayId: string, duration: number): void {
		this.#stopTimer(overlayId);
		this.#timers.set(
			overlayId,
			setTimeout(() => {
				this.#timers.delete(overlayId);
				void this.#kernel.call('overlay-dismiss', { overlayId, reason: 'timeout' });
			}, duration)
		);
	}

	#stopTimer(overlayId: string): void {
		const timer = this.#timers.get(overlayId);
		if (timer !== undefined) clearTimeout(timer);
		this.#timers.delete(overlayId);
	}

	async #renderModal(overlay: OverlayV1 | undefined, layer?: OverlayLayer): Promise<void> {
		const modal = this.#modal;
		if (!modal) return;
		if (!overlay) {
			if (!modal.hide()) focusFallback(this.#shell);
			return;
		}
		if (modal.overlayId === overlay.overlayId) return;
		// Another question replaced the one shown: the old one closes first.
		if (modal.overlayId !== '') modal.hide();
		// At most one modal (section 8): the tasks panel, the palette, and a compact drawer close first.
		if (this.#shell.tasksOpen) {
			this.#shell.closeTasks(false);
		}
		if (customElements.get('loam-palette') && this.#shell.palette?.isOpen) {
			await this.#kernel.call('palette-close');
		}
		if (this.#shell.layout.compact.drawer !== null) {
			await this.#kernel.call('layout-set', { compact: { drawer: null } });
			await this.#shell.readLayout();
			await Updates.next();
		}
		const options = this.#optionsOf(overlay);
		const asks = overlay.for?.kind;
		this.#asks.clear();
		if (overlay.for) this.#asks.set(overlay.overlayId, overlay.for);
		if (asks) options.asks = asks;
		// A confirmation and the close prompt ask for no value (7.2, 7.3): a confirmation shows its input as it will run.
		// A released mounted command's preview follows, as text, its server's words marked as such (phase 5's 7.2).
		const words = this.#words;
		const prompt = overlay.input as PromptInputV1;
		if (
			overlay.for &&
			(asks === 'confirmation' || overlay.for.input !== undefined) &&
			asks !== 'close'
		)
			options.details =
				words &&
				this.#reader?.inputReader(
					words,
					modal.shadowRoot as ShadowRoot,
					overlay.for,
					prompt.confirmLabel ?? 'OK'
				);
		if (overlay.kind === 'prompt' && asks !== 'confirmation' && asks !== 'close' && layer && words)
			options.fields = layer.promptFields(
				this.#shell.ownerDocument,
				words,
				prompt.schema,
				prompt.value,
				options.details?.element
			);
		const input = overlay.input as QuestionInput;
		await modal.show(
			overlay.overlayId,
			(overlay.for && words?.questionWords(input, overlay.for)) || input,
			options
		);
	}

	/** The start of a message a server may have written, as long as a toast's may be, with no code point cut in two. */
	#toastWords(message: string): string {
		const shown = this.#words?.visible;
		if (!shown) return 'The command did not run. Try again.';
		const start = Array.from(message.slice(0, 400)).slice(0, 200);
		while (shown(start.join('')).length > 200) start.pop();
		return shown(start.join(''));
	}

	/** Whose an overlay is (6.6): none for the shell's own, and any other has its words loaded by its read. */
	#ownerLine(from: OverlayV1['from']): string {
		return this.#words?.ownerLine(from) ?? '';
	}

	/** How a question shows: its kind, its owner line, and an app's own element, mounted for it (6.4, 6.6). */
	#optionsOf(overlay: OverlayV1): QuestionOptions {
		const { element } = overlay.input as { element?: string };
		return {
			kind: overlay.kind as 'modal' | 'dialog' | 'prompt',
			from: this.#ownerLine(overlay.from),
			element:
				element !== undefined && overlay.from?.kind === 'app'
					? this.#mountOf(overlay.owner, element, overlay.scope)
					: null,
		};
	}
}
