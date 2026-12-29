/**
 * @fileoverview `loam-copilot-panel` (phase 5 specification, 3.2 and step 1): a FAST element over TanStack AI's
 * `ChatClient`, with Violet's conversation components, in the shell's agents' pane (#5767). It loads when the pane
 * first opens, never in first paint.
 *
 * - **A message reaches the runtime only through `copilot-message-send`**, a human command the panel calls on the
 *   palette interface; the client's own copy of the history is never sent (3.2). Stopping is `copilot-turn-stop`.
 * - **It draws only text and tool-call parts**, from the events the kernel's panel half forwards, which has already
 *   dropped every interrupt, `CUSTOM` event and approval state. A tool call is a line of text naming the command and
 *   its state, with no button. (`violet-tool-call-card` imports the settings icon first paint holds, which would part
 *   it into a chunk of its own.)
 * - **Approval and suggestion cards come from the kernel's records alone** (step 3, `cards.ts`): `copilot-session-get`
 *   after each turn ends, after each answer, and while a turn waits on the person; their buttons answer a person's own
 *   press, on the palette interface.
 * - **The model's text is text**: every value is set as a text node, never as markup.
 * - Lists are built with the DOM API, by id, so this chunk imports nothing of first paint but FAST's `css`, `html`
 *   and `observable`.
 */

import { css, FASTElement, html, observable } from '@lushly-dev/fast-element';
import '@lushly-dev/violet-elements/conversation-thread/define';
import '@lushly-dev/violet-elements/message/define';
import '@lushly-dev/violet-elements/message-text/define';
import '@lushly-dev/violet-elements/chat-composer/define';
import '@lushly-dev/violet-elements/approval-card/define';
import '@lushly-dev/violet-elements/button/define';
import '@lushly-dev/violet-elements/icon/define';
import { ownerTitle } from '@lushly-dev/loam-kernel/owner-title';
import { registerSystemSparkleIcon } from '@lushly-dev/violet-elements/icons/system-sparkle';
import type { UIMessage } from '@tanstack/ai-client';
import type { CopilotSideV1 } from '../agent-log/agent-log.js';
import { renderCards, type SessionRecordsV1 } from './cards.js';
import {
	CopilotConversation,
	type CopilotPanelHostV1,
	type CopilotPanelKernelV1,
} from './conversation.js';

export {
	type CopilotPanelHostV1,
	type CopilotPanelKernelV1,
	DESKTOP_KEY_MISSING_NOTICE,
	DESKTOP_NO_MODEL_NOTICE,
	NO_MODEL_NOTICE,
} from './conversation.js';

type Part = {
	type: string;
	content?: string;
	id?: string;
	name?: string;
	arguments?: string;
	state?: string;
	output?: unknown;
};

/**
 * Whether a call worked, and the kernel's code when it did not, from its answer as the model is given it (5.2). Only a
 * `loam-result` is the kernel's word: a server's claim, or content, may hold any code.
 */
function answerOf(output: unknown): { success?: unknown; error?: string | { code?: unknown } } {
	if (typeof output !== 'string') return Object(output);
	const [open = '', json = '', close] = output.split('\n', 3);
	const [tag] = /^<[\w-]+/.exec(open) ?? [];
	try {
		const { success, error } = JSON.parse(tag && close?.startsWith('</') ? json : '{}');
		return tag === '<loam-result' ? { success, error } : { success };
	} catch {
		return {};
	}
}

/**
 * A tool-call part's state, in words: never an approval, which only the kernel's records draw (3.2). One that asked the
 * person says so (#5635), in words that stay true once they have answered.
 */
export function toolState(
	part: Part
): 'Starting' | 'Running' | 'Asked you' | 'Declined' | 'Done' | 'Failed' {
	const { success, error } = answerOf(part.output);
	// The panel port forwards the result content without TanStack's output-error state (#6479).
	if (success === undefined && error === `Unknown tool: ${part.name}`) return 'Failed';
	if (success === false && typeof error === 'object') {
		if (error?.code === 'CONFIRMATION_PENDING') return 'Asked you';
		if (error?.code === 'CONFIRMATION_DECLINED') return 'Declined';
	}
	if (part.state === 'error' || success === false) return 'Failed';
	if (part.output !== undefined || part.state === 'complete') return 'Done';
	if (part.state === 'input-complete') return 'Running';
	return 'Starting';
}

/**
 * The specialist a call hands a task to (#5635), or undefined for a command: `delegate__pictures__specialist`, the
 * runtime's name for it, is "Pictures specialist", and `delegate__mail__triage-reader` "Mail triage reader".
 */
export function specialistWords(name: string): string | undefined {
	const [runtime, ...parts] = name.split('__');
	if (parts.length > 2 && parts[0] === 'pack') parts.shift();
	// What tells two names cut to one length apart.
	if (parts.length > 2 && /^[0-9a-f]{8}$/.test(parts.at(-1) as string)) parts.pop();
	if (runtime !== 'delegate' || parts.length < 2 || parts.includes('')) return undefined;
	const words = parts.join(' ').replaceAll(/[-_]+/g, ' ');
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The working line's words, while the panel's stream is open or the kernel's latest turn runs (phase 8's Trial B). */
const WORKING = 'The copilot is working…';

const template = html<LoamCopilotPanel>`
	<section class="copilot" aria-label="Copilot">
		<p class="notice" role="status" ?hidden="${(x) => x.notice === ''}">${(x) => x.notice}</p>
		<violet-conversation-thread
			class="thread"
			?empty="${(x) => x.empty}"
			?busy="${(x) => x.status === 'streaming' || x.working}"
		>
			<p slot="empty" class="empty">
				<strong><violet-icon icon="system/sparkle" decorative></violet-icon>Copilot</strong>
				<span>Ask about this workspace or describe a task.</span>
			</p>
		</violet-conversation-thread>
		<p class="working" role="status">${(x) => (x.status === 'streaming' || x.working ? WORKING : '')}</p>
		<div class="cards" role="region" aria-label="Waiting for you" tabindex="0" hidden></div>
		<violet-chat-composer
			class="composer"
			label="Message the copilot"
			placeholder="Ask the copilot…"
			status="${(x) => x.status}"
			?disabled="${(x) => x.unavailable}"
			@submit="${(x, c) => x.submit((c.event as CustomEvent<{ text: string }>).detail.text)}"
			@stop="${(x) => x.stop()}"
		></violet-chat-composer>
	</section>
`;

const styles = css`
	:host {
		display: block;
		block-size: 100%;
	}
	:host([hidden]) {
		display: none;
	}
	.copilot {
		display: flex;
		flex-direction: column;
		gap: var(--violet-space-stack-group);
		box-sizing: border-box;
		block-size: 100%;
		padding: var(--violet-space-layout-panel);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		font-weight: var(--violet-type-body-weight);
		color: var(--violet-color-text-primary);
	}
	/* The thread scrolls itself, in a focusable log; a scroller here would be a second, unfocusable one. */
	.thread {
		flex: 1;
		min-block-size: 0;
	}
	.notice,
	.working,
	.empty,
	.tool,
	.taint {
		margin: 0;
		color: var(--violet-color-text-secondary);
	}
	.empty, .empty strong {
		display: flex;
		align-items: center;
		justify-content: center;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-group);
	}
	.empty strong {
		color: var(--violet-color-text-primary);
		font-weight: var(--violet-weight-semibold);
		--violet-icon-size: var(--violet-type-body-line);
	}
	/* The working line stays in the tree, so its text is announced as it comes; empty, it takes no place in the column. */
	.working:empty {
		position: absolute;
	}
	/* The cards wait below the thread, above the composer; a long set scrolls in a focusable region of its own, even
	   one of text alone, as a taint mark is, which keeps a line's height in a low pane. */
	.cards {
		display: flex;
		flex-direction: column;
		gap: var(--violet-space-stack-group);
		min-block-size: var(--violet-type-body-line);
		max-block-size: 50%;
		overflow-y: auto;
	}
	/* One that waits for the person keeps its room in a low pane, whose body then scrolls: squeezed between the tabs
	   and the composer, a question had no height at all, so it could not be seen or pressed. */
	.cards[data-waits] {
		flex-shrink: 0;
		max-block-size: max(50%, var(--violet-shell-size-panel-min));
	}
	.card p {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.card-title {
		font-weight: var(--violet-type-label-weight);
	}
	.card-input {
		white-space: pre-wrap;
		font-family: var(--violet-font-family-mono);
	}
	.card-preview {
		white-space: pre-wrap;
	}
	.card-why,
	.card-ended,
	.group-reason {
		color: var(--violet-color-text-secondary);
	}
	.confirmation-group-header {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: var(--violet-space-stack-tight);
		padding: var(--violet-space-stack-group) var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
	}
	.group-actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-group);
	}
	.suggestion,
	.unit-failure {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: var(--violet-space-stack-tight);
		padding: var(--violet-space-stack-group) var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
	}
	[hidden] {
		display: none;
	}
`;

/** The panel: one session at a time, started on the first message, over a {@link CopilotConversation}. */
export class LoamCopilotPanel extends FASTElement {
	declare notice: string;
	declare status: 'ready' | 'streaming';
	/** The kernel's turn runs on after the panel's own stream ended (a continuation after a tool call): still working. */
	declare working: boolean;
	declare empty: boolean;
	declare unavailable: boolean;
	kernel: CopilotPanelKernelV1 | null = null;
	host: CopilotPanelHostV1 | null = null;
	desktop = false;
	/** The tabs above this panel where agents outside Loam have one of their own (#5745). */
	tabs: CopilotSideV1['tabs'] = null;
	/** Asked for before there were tabs, so the copilot's is the one they start on. */
	fronted = false;
	#conversation: CopilotConversation | null = null;

	constructor() {
		super();
		registerSystemSparkleIcon();
		this.notice = '';
		this.status = 'ready';
		this.working = false;
		this.empty = true;
		this.unavailable = false;
	}

	/** Whether a message is half written or the copilot works, so no outside agent's log takes this panel's place. */
	get busy(): boolean {
		const composer = this.#composer;
		return this.status === 'streaming' || this.working || (composer?.value ?? '').trim() !== '';
	}

	/**
	 * Put `text` in the message box, for the person to change and send (#5769), and say whether it is there: a message half
	 * written stays as it is. Undefined until the composer's own field has rendered.
	 */
	draft(text: string): boolean | undefined {
		const composer = this.#composer;
		if (!composer?.textareaEl) return undefined;
		if ((composer.value ?? '').trim() !== '') return composer.value === text;
		composer.value = text;
		return true;
	}

	/**
	 * Have the next message be one of `project` (#5769), while `wanted` says so. A conversation stays in the project it began
	 * in, so one begun elsewhere is put away for a new one, as for another of the builder's artifacts. Answers what keeps it:
	 * the copilot works in it or waits there for the person's answer, or a message for it is half written.
	 */
	async at(
		project: string | undefined,
		wanted: () => boolean
	): Promise<'working' | 'writing' | ''> {
		const begun = await this.#conversation?.begun();
		if (!begun || begun.project === project || !wanted()) return '';
		if (begun.sending || this.status === 'streaming' || this.#live) return 'working';
		if (this.busy) return 'writing';
		this.#forget();
		return '';
	}

	/** Show this panel, not the log of an agent outside Loam. */
	front(): void {
		if (this.tabs) this.tabs.front();
		else this.fronted = true;
	}

	get #composer(): (HTMLElement & { value?: string; textareaEl?: HTMLElement | null }) | null {
		return this.shadowRoot?.querySelector('.composer') ?? null;
	}

	/** The session's id, once the first message started one. */
	get session(): string | null {
		return this.#conversation?.session ?? null;
	}

	#ensure(): CopilotConversation | null {
		if (!this.#conversation && this.kernel)
			this.#conversation = new CopilotConversation(
				this.kernel,
				this.host,
				{
					messages: (messages) => this.render(messages),
					status: (status) => {
						this.status = status;
						if (status === 'ready') void this.refresh();
					},
					notice: (text, unavailable) => {
						this.notice = text;
						if (unavailable !== undefined) this.unavailable = unavailable;
					},
				},
				{ desktop: this.desktop }
			);
		return this.#conversation;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		void this.#ensure()?.checkProviders();
	}

	override disconnectedCallback(): void {
		super.disconnectedCallback();
		clearTimeout(this.#timer);
	}

	/** The artifact this panel's session is the builder's for (phase 7's section 8), or null. */
	#bound: string | null = null;
	/** Moved by every rebinding and every {@link reset}: a message waiting across one is dropped. */
	#binding = 0;
	/** The last rebinding's stop of its session's turn. */
	#rebinding: Promise<void> = Promise.resolve();

	/** The artifact the shell's builder shows, or null. */
	#shown(): string | null {
		return (
			((this.getRootNode() as ShadowRoot).host as HTMLElement | undefined)?.dataset.builder ?? null
		);
	}

	/**
	 * A message starts its session in the `builder` profile on the artifact the shell's builder names (`data-builder`),
	 * and a message after that artifact changed, or the builder closed, starts a new one, stopping the last one's turn.
	 */
	async submit(text: string): Promise<void> {
		const bound = this.#shown();
		if (bound !== this.#bound) {
			this.#bound = bound;
			this.#binding += 1;
			const mine = this.#binding;
			// A session started, or still starting, on the last binding: its start is dropped, its turn stopped.
			const conversation = this.#conversation;
			if (conversation) {
				this.#rebinding = conversation.end();
				await this.#rebinding;
				// A later rebinding, a change of person or of the builder's artifact while the turn stopped: this message is
				// no one's now.
				if (mine !== this.#binding || this.#shown() !== bound) return;
				this.#forget();
				this.#binding = mine;
			}
		} else {
			// A message sent while a rebinding stops the last session goes to the new one, once it is reset.
			const mine = this.#binding;
			await this.#rebinding;
			if (mine !== this.#binding || this.#shown() !== bound) return;
		}
		const binding = this.#binding;
		await this.#ensure()?.submit(
			text,
			bound,
			() => binding === this.#binding && this.#shown() === bound
		);
	}

	stop(): void {
		this.#conversation?.stop();
	}

	/**
	 * Focus the message field, as the builder's "Ask the copilot" does once the panel is open, and say whether it holds
	 * focus: until the composer's own field has rendered, there is nothing to focus. While an outside agent's log shows,
	 * focus goes to its tab.
	 */
	focusInput(): boolean {
		if (this.hidden && this.tabs) return this.tabs.focus();
		const field = this.#composer?.textareaEl;
		if (!field) return false;
		field.focus();
		return (field.getRootNode() as ShadowRoot).activeElement === field;
	}

	#reads = 0;
	#polls = 0;
	/** Whether the latest turn runs or waits for the person's answer, while it is still read. */
	#live = false;
	/** The turn the allowance is for. */
	#polled = 0;
	/** The one pending read: a new one replaces it, so reads never pile up. */
	#timer: ReturnType<typeof setTimeout> | undefined;
	/** Cached app summaries for human-readable taint source titles (#3579). */
	#apps: ReadonlyArray<{ instance: string; title: string; app?: string }> | undefined;
	#triedApps = false;
	#appsPromise: Promise<void> | undefined;

	/**
	 * Read the session's records and draw its cards (6.2): the kernel's, never the runtime's word. While a turn waits on
	 * the person or runs on after their answer, read again shortly, so its continuation's cards and end are drawn.
	 */
	async refresh(): Promise<void> {
		const region = this.shadowRoot?.querySelector<HTMLElement>('.cards');
		const session = this.session;
		if (!region || !this.kernel) return;
		const mine = ++this.#reads;
		if (!session) {
			this.working = false;
			renderCards(region, null, this.kernel, () => {});
			return;
		}
		// The page that holds the latest turn (at most 20 a read): an older one's cards never hide a newer one's (B15).
		const latest = this.#conversation?.turn ?? 0;
		const read = await this.kernel.call<SessionRecordsV1>('copilot-session-get', {
			session,
			from: Math.max(1, latest - 19),
		});
		if (mine !== this.#reads || session !== this.session) return;
		const records = read.success && read.data ? read.data : null;
		const hasSources =
			records !== null &&
			(records.session.taint.length > 0 ||
				records.confirmations.length > 0 ||
				records.suggestions.length > 0);
		if (hasSources && !this.#triedApps) {
			const kernel = this.kernel;
			if (!this.#appsPromise) {
				let pending!: Promise<void>;
				pending = (async () => {
					try {
						const listed = await kernel.call<{
							apps?: ReadonlyArray<{ instance: string; title: string; app?: string }>;
						}>('app-list');
						if (
							this.#appsPromise === pending &&
							listed.success &&
							Array.isArray(listed.data?.apps)
						) {
							this.#apps = listed.data.apps;
						}
					} finally {
						if (this.#appsPromise === pending) {
							this.#triedApps = true;
							this.#appsPromise = undefined;
						}
					}
				})();
				this.#appsPromise = pending;
			}
			await this.#appsPromise;
			if (mine !== this.#reads || session !== this.session) return;
		}
		const apps = this.#apps ?? [];
		renderCards(
			region,
			records,
			this.kernel,
			() => {
				this.#polls = 0;
				void this.refresh();
			},
			(id) => ownerTitle(apps, id)
		);
		const last = records?.turns.at(-1);
		// Phase 8's Trial B saw no sign of work while a turn ran on between streams.
		this.working = last?.state === 'running';
		// A fresh allowance for each turn (the re-check's improvement): a later turn's wait is read as long as its own.
		if (last && last.seq !== this.#polled) {
			this.#polled = last.seq;
			this.#polls = 0;
		}
		const waiting = records?.confirmations.some((card) => card.state === 'pending') === true;
		const live = last?.state === 'waiting' || last?.state === 'running' || waiting;
		// For as long as a confirmation may wait, 10 minutes, and a little past (N3): an answer in the inbox shows here.
		this.#live = live && this.#polls < 330;
		if (this.#live) {
			this.#polls += 1;
			clearTimeout(this.#timer);
			this.#timer = setTimeout(() => void this.refresh(), 2_000);
		} else this.working = false;
	}

	/** Forget the session, its thread and a message half written, as a change of person does: the next never sees them (3.2). */
	reset(): void {
		const composer = this.#composer;
		if (composer) composer.value = '';
		this.#forget();
	}

	/** Forget the session and its thread, and keep what the person is writing. */
	#forget(): void {
		this.#binding += 1;
		this.#conversation?.reset();
		this.#reads += 1;
		this.#polls = 0;
		this.#live = false;
		this.#polled = 0;
		this.#apps = undefined;
		this.#triedApps = false;
		this.#appsPromise = undefined;
		clearTimeout(this.#timer);
		const region = this.shadowRoot?.querySelector<HTMLElement>('.cards');
		if (region && this.kernel) renderCards(region, null, this.kernel, () => {});
		this.unavailable = false;
		this.working = false;
		void this.#conversation?.checkProviders();
	}

	/** Rebuilds the thread from the client's messages, by the DOM API, every value as text. */
	render(messages: readonly UIMessage[]): void {
		const thread = this.shadowRoot?.querySelector('.thread');
		if (!thread) return;
		const doc = thread.ownerDocument;
		const built = messages.map((message) => {
			const item = doc.createElement('violet-message');
			item.setAttribute('message-role', message.role === 'user' ? 'user' : 'assistant');
			item.dataset.id = message.id;
			for (const part of message.parts as Part[]) {
				if (part.type === 'text') {
					const text = doc.createElement('violet-message-text');
					text.textContent = part.content ?? '';
					item.append(text);
				} else if (part.type === 'tool-call') {
					const line = doc.createElement('p');
					line.className = 'tool';
					line.dataset.toolCallId = part.id ?? '';
					const specialist = specialistWords(part.name ?? '');
					const name = doc.createElement(specialist === undefined ? 'code' : 'span');
					name.textContent = specialist ?? part.name ?? '';
					const state = doc.createElement('span');
					state.className = 'tool-state';
					state.textContent = toolState(part);
					line.append(specialist === undefined ? 'Command ' : 'Handed to ', name, ': ', state);
					item.append(line);
				}
			}
			return item;
		});
		const empty = thread.querySelector('[slot="empty"]');
		thread.replaceChildren(...(empty ? [empty] : []), ...built);
		this.empty = built.length === 0;
	}
}

observable(LoamCopilotPanel.prototype, 'notice');
observable(LoamCopilotPanel.prototype, 'status');
observable(LoamCopilotPanel.prototype, 'working');
observable(LoamCopilotPanel.prototype, 'empty');
observable(LoamCopilotPanel.prototype, 'unavailable');

export const COPILOT_PANEL_DEFINITION = { name: 'loam-copilot-panel', template, styles };
