/**
 * @fileoverview `loam-agent-log` (#5745): two tabs above the copilot in the agents' pane, the copilot's own and one for the
 * agents outside Loam, whose calls it lists as they happen. The copilot needs no such list: its calls show between what it
 * says. So the two never show at once, and this element hides the copilot's while the other tab is chosen.
 *
 * - **It comes forward by itself** when an outside agent starts to work, unless the person writes to the copilot or the
 *   copilot works. The tab says when a call waits for the person, or runs, whichever tab shows.
 * - **A line is one call**, changed in place: its title, the app and what it acts on, and how it goes. It opens to what
 *   finds the call in the journal. One that waits has the question's own card, from the kernel's record (`cards.ts`).
 * - **Where each connected agent works** is above the lines: its project, and when it was last used, from `connection-list`
 *   (#5682), read again when one connects or calls while the tab shows.
 * - **Following** is the person's to turn on: Loam then opens the app or the document each call works in.
 * - Every value is set as text. The list is built with the DOM API, by the call's id, so what is open or focused stays.
 */

import { css, FASTElement, html, observable } from '@lushly-dev/fast-element';
import '@lushly-dev/violet-elements/approval-card/define';
import '@lushly-dev/violet-elements/button/define';
import '@lushly-dev/violet-elements/switch/define';
import '@lushly-dev/violet-elements/tab/define';
import '@lushly-dev/violet-elements/tabs/define';
import type { InboundConnectionRowV1 } from '@lushly-dev/loam-kernel';
import { ownerTitle } from '@lushly-dev/loam-kernel/owner-title';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { renderCards } from '../copilot/cards.js';
import { deepActiveElement } from '../elements/events.js';
import { leadsTo } from './follow.js';
import {
	type AgentLineV1,
	type AgentLog,
	type AgentLogChangeV1,
	type AgentLogKernelV1,
	connectionNames,
	goesOn,
	lineAgent,
	type NamedConnectionV1,
	placeWords,
	tabWords,
} from './log.js';

export { tabWords };

/** The copilot's own side of the panel, which this element hides while an outside agent's log shows. */
export interface CopilotSideV1 extends HTMLElement {
	/** Whether something the person wrote waits in the copilot's side, or it works, so nothing may take its place. */
	readonly busy?: boolean;
	/** Whether the copilot's side was asked for before there were tabs. */
	fronted?: boolean;
	/** What the copilot's side asks of the tabs. */
	tabs?: { front(): void; focus(): boolean } | null;
}

/** How a call goes, in the words its line shows. */
export function stateWords({ state }: Pick<AgentLineV1, 'state'>): string {
	switch (state) {
		case 'started':
		case 'working':
			return 'Working';
		case 'asked':
			return 'Waiting for you';
		case 'done':
			return 'Done';
		case 'failed':
			return 'Failed';
		case 'stopped':
			return 'Stopped';
		default:
			return 'Not run';
	}
}

/** What the outside tab says beside its name, or nothing. */
export function markWords(lines: readonly AgentLineV1[]): string {
	const waiting = lines.filter(({ state }) => state === 'asked').length;
	return waiting > 0 ? `${waiting} waiting` : lines.some(goesOn) ? 'working' : '';
}

const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });

/** How many of the last calls' ends the live region holds: each is heard as it is added, and none as it goes. */
const SAID_MAX = 10;

const template = html<LoamAgentLog>`
	<div class="head">
		<violet-tabs
			label="Agents"
			activeid="${(x) => x.shown}"
			@change="${(x, c) => x.show((c.event as CustomEvent<{ activeid: string }>).detail.activeid)}"
		>
			<violet-tab id="copilot">Copilot</violet-tab>
			<violet-tab id="outside">
				${(x) => x.name} <span class="mark" ?hidden="${(x) => x.mark === ''}">${(x) => x.mark}</span>
			</violet-tab>
		</violet-tabs>
		<violet-switch
			?hidden="${(x) => x.shown !== 'outside' || x.empty}"
			@change="${(x, c) => x.follows((c.event as CustomEvent<{ checked: boolean }>).detail.checked)}"
		>
			Follow the agent
		</violet-switch>
	</div>
	<section role="tabpanel" aria-labelledby="outside" ?hidden="${(x) => x.shown !== 'outside'}">
		<ul
			class="places"
			tabindex="0"
			aria-label="Where agents work"
			?hidden="${(x) => !x.placed}"
		></ul>
		<p class="empty" ?hidden="${(x) => !x.empty || x.placed}">
			What an agent outside Loam does here shows in this list. To connect one, add Loam to it as an MCP server that
			runs <code>loam-desktop mcp</code>.
		</p>
		<ol
			class="lines"
			tabindex="0"
			aria-label="Calls"
			?hidden="${(x) => x.empty}"
			@scroll="${(x) => x.scrolled()}"
		></ol>
		<div class="said" role="log"></div>
	</section>
`;

const styles = css`
	:host {
		display: flex;
		flex-direction: column;
		box-sizing: border-box;
		gap: var(--violet-space-stack-group);
		padding: var(--violet-space-layout-panel);
		padding-block-end: 0;
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		color: var(--violet-color-text-primary);
	}
	:host([hidden]),
	[hidden] {
		display: none !important;
	}
	/* As the copilot does, the log fills the part, at least its minimum, and its list scrolls. In a part too low for where
	   the agents work and two calls, the part scrolls. */
	:host([shown='outside']) {
		flex: 1 0 auto;
		min-block-size: var(--violet-shell-size-panel-min);
		padding-block-end: var(--violet-space-layout-panel);
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--violet-space-inline-group);
	}
	section {
		display: flex;
		flex: 1;
		flex-direction: column;
		gap: var(--violet-space-stack-group);
		min-block-size: 0;
	}
	p,
	ol,
	ul,
	dl,
	dd {
		margin: 0;
		padding: 0;
	}
	.mark {
		margin-inline-start: var(--violet-space-inline-group);
		color: var(--violet-color-text-secondary);
		font-weight: var(--violet-type-body-weight);
	}
	.empty,
	.at,
	.used,
	.where,
	.state,
	dt {
		color: var(--violet-color-text-secondary);
	}
	.lines {
		flex: 1 0 calc(2 * var(--violet-size-target-natural));
		min-block-size: 0;
		overflow-y: auto;
		list-style: none;
		container-type: inline-size;
	}
	/* A few at once, and the rest by scrolling, so the calls keep the room. */
	.places {
		flex: none;
		max-block-size: max(2.5 * var(--violet-type-body-line), 20dvh);
		overflow-y: auto;
		border-block-end: 1px solid var(--violet-color-border-subtle);
		list-style: none;
	}
	/* While a call waits in a low window, its question has more of the room. In a higher one both fit. */
	@media (max-height: 719.98px) {
		section:has([data-state='asked']) .places {
			max-block-size: max(var(--violet-type-body-line), 10dvh);
		}
	}
	/* Narrow, as the pane is at first, when it was last used goes below, never the project into a sliver. */
	.places li {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		column-gap: var(--violet-space-inline-group);
		padding-inline: var(--violet-space-inline-group);
	}
	/* Most take two rows, so a gap tells one agent from the next. */
	.places li + li {
		margin-block-start: var(--violet-space-stack-group);
	}
	.who,
	.at {
		min-inline-size: 0;
		overflow-wrap: anywhere;
	}
	.at {
		flex: 1 1 auto;
	}
	.places [data-state='unset'] .at {
		color: var(--violet-color-state-warning-text);
	}
	.places:focus-visible,
	.lines:focus-visible,
	summary:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: calc(-1 * var(--violet-shell-size-focus));
		border-radius: var(--violet-radius-control);
	}
	summary {
		display: flex;
		align-items: baseline;
		gap: var(--violet-space-inline-group);
		min-block-size: var(--violet-size-target-natural);
		padding-inline: var(--violet-space-inline-group);
		align-content: center;
		box-sizing: border-box;
		cursor: pointer;
		list-style: none;
	}
	summary::-webkit-details-marker {
		display: none;
	}
	.what {
		max-inline-size: 50%;
		min-inline-size: 0;
		overflow-wrap: anywhere;
	}
	.where {
		flex: 1;
		min-inline-size: 0;
		overflow: visible;
		white-space: normal;
		overflow-wrap: anywhere;
	}
	.state {
		flex: none;
		white-space: nowrap;
	}
	/* Narrow panes (440px and under): two rows so an agent's number is never clipped (#6152). */
	@container (max-inline-size: 440px) {
		.item + .item {
			margin-block-start: var(--violet-space-stack-tight);
		}
		summary {
			flex-wrap: wrap;
			justify-content: space-between;
			row-gap: 0;
			padding-block: var(--violet-space-stack-tight);
		}
		.what {
			order: 1;
			flex: 1 1 0;
			max-inline-size: none;
			min-inline-size: 0;
			overflow-wrap: anywhere;
		}
		.state {
			order: 2;
			flex: none;
			margin-inline-start: auto;
		}
		.where {
			order: 3;
			flex: 1 0 100%;
		}
		.where:empty {
			display: none;
		}
	}
	[data-state='failed'] .state {
		color: var(--violet-color-state-danger-text);
	}
	[data-state='asked'] .state {
		color: var(--violet-color-state-warning-text);
	}
	dl {
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: var(--violet-space-stack-tight) var(--violet-space-inline-group);
		padding: 0 var(--violet-space-inline-group) var(--violet-space-stack-group);
		overflow-wrap: anywhere;
	}
	.question {
		padding: 0 var(--violet-space-inline-group) var(--violet-space-stack-group);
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
	.card-why {
		color: var(--violet-color-text-secondary);
	}
	.said {
		position: absolute;
		inline-size: 1px;
		block-size: 1px;
		overflow: hidden;
		clip-path: inset(50%);
	}
`;

type Apps = ReadonlyArray<{ instance: string; title: string; app?: string }>;

/** A line's elements, kept for as long as the line is. */
interface Drawn {
	item: HTMLElement;
	what: HTMLElement;
	where: HTMLElement;
	state: HTMLElement;
	facts: HTMLElement;
	question: HTMLElement;
	/** The line whose question `question` shows. */
	asks?: AgentLineV1 | undefined;
	/** Serialized `facts` last rendered, so unchanged redraws leave open `<dl>` DOM nodes and selections intact. */
	factsKey?: string;
	/** Whether the keyboard's place is in `question`, or was in the button there that a press disabled. */
	held: boolean;
}

export class LoamAgentLog extends FASTElement {
	declare shown: 'copilot' | 'outside';
	declare name: string;
	declare mark: string;
	declare empty: boolean;
	/** Whether an agent is connected, so where it works shows. */
	declare placed: boolean;
	kernel: AgentLogKernelV1 | null = null;
	log: AgentLog | null = null;
	copilot: CopilotSideV1 | null = null;
	#drawn = new Map<string, Drawn>();
	#unsubscribe: (() => void) | undefined;
	/** Whether the connections are being read, and whether to read them again after. */
	#reading = false;
	#stale = false;
	/** Latest `connection-list` handle -> display name map, cleared when the person changes (#6152). */
	#connections = new Map<string, NamedConnectionV1>();
	/** Sequence of started and completed `connection-list` reads, to tell an unread arrival from a gone agent. */
	#readSeq = 0;
	#completedSeq = 0;
	/** `#readSeq` at the moment each call was first seen by this pane. */
	#seenAt = new Map<string, number>();
	/** The apps by instance, for their titles. */
	#apps: Apps = [];
	/** The apps whose titles were asked for: a new set for each person, so an answer for the last one is known. */
	#titled = new Set<string>();
	#following = false;
	/** Counts the calls that were followed, so only the last is gone to. */
	#goes = 0;
	/** Whether the list keeps to its end, where the newest call shows: until the person scrolls up or opens a line. */
	#atEnd = true;
	/** How far down the list last was. */
	#top = 0;
	/** Whether the lines name their agents, since more than one has worked here. */
	#several = false;
	/** A list that does not show has no size and cannot be scrolled, and a question's card grows once it is drawn. */
	readonly #sized = new ResizeObserver(() => this.#toEnd());

	constructor() {
		super();
		this.shown = 'copilot';
		this.name = '';
		this.mark = '';
		this.empty = true;
		this.placed = false;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		const { log, copilot } = this;
		if (!log || this.#unsubscribe) return;
		this.#unsubscribe = log.subscribe((change) => this.#changed(change));
		if (copilot) {
			copilot.tabs = { front: () => this.show('copilot'), focus: () => this.#focusTab() };
			copilot.setAttribute('role', 'tabpanel');
			copilot.setAttribute('aria-label', 'Copilot');
		}
		const list = this.#list;
		if (list) this.#sized.observe(list);
		for (const { question } of this.#drawn.values()) this.#sized.observe(question);
		// An agent may have worked before the panel was open.
		const works = log.lines.length > 0 && !this.#taken && !copilot?.fronted;
		if (copilot) copilot.fronted = false;
		// Record pre-existing lines before `show()` starts the first read so that read counts as post-call.
		for (const existing of log.lines) this.#seenAt.set(existing.call, this.#readSeq);
		this.show(works ? 'outside' : 'copilot');
		this.#changed({});
		// Before the first call, so its line has the app's title at once.
		void this.#titles('').catch(reportError);
	}

	override disconnectedCallback(): void {
		super.disconnectedCallback();
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#sized.disconnect();
	}

	/** Show the copilot's side, or the outside agents'. */
	show(which: string): void {
		this.shown = which === 'outside' ? 'outside' : 'copilot';
		this.setAttribute('shown', this.shown);
		void this.#place().catch(reportError);
		const { copilot } = this;
		if (!copilot) return;
		// The message box may hold focus while the person is in the agent's own window: the tab keeps their place.
		const held = (copilot.getRootNode() as ShadowRoot).activeElement === copilot;
		copilot.hidden = this.shown === 'outside';
		if (held && copilot.hidden) this.#focusTab();
	}

	/** Whether the copilot's side is in use: it works, holds what the person wrote, or has the keyboard. */
	get #taken(): boolean {
		const { copilot } = this;
		if (!copilot) return false;
		const { activeElement } = copilot.getRootNode() as ShadowRoot;
		return copilot.busy === true || (this.ownerDocument.hasFocus() && activeElement === copilot);
	}

	/** The tab of what shows: `aria-selected` follows a frame later. */
	#focusTab(): boolean {
		const tab = this.shadowRoot?.querySelector<HTMLElement>(`#${this.shown}`);
		tab?.focus();
		return tab != null && this.shadowRoot?.activeElement === tab;
	}

	follows(on: boolean): void {
		this.#following = on;
		const last = this.log?.lines.at(-1);
		if (on && last) void this.#goTo(last).catch(reportError);
	}

	#changed({ line, starts, connections }: AgentLogChangeV1): void {
		if (connections) return void this.#place().catch(reportError);
		if (line && !this.#seenAt.has(line.call)) this.#seenAt.set(line.call, this.#readSeq);
		const lines = this.log?.lines ?? [];
		this.empty = lines.length === 0;
		this.name = tabWords(lines);
		this.mark = markWords(lines);
		// An outside agent starts to work, so its tab is shown, unless that takes something from the person.
		if (starts && !this.#taken) this.show('outside');
		this.#draw(lines, line);
		if (!line) {
			if (this.empty) this.#forget();
			return;
		}
		if (
			this.shown === 'outside' &&
			line.connection !== undefined &&
			!this.#connections.has(line.connection) &&
			!this.#isGone(line) &&
			this.#readSeq <= (this.#seenAt.get(line.call) ?? 0)
		)
			void this.#place().catch(reportError);
		if (this.shown === 'outside' && (line.state === 'asked' || !goesOn(line))) this.#say(line);
		if (this.#following && line.state === 'started') void this.#goTo(line).catch(reportError);
	}

	/** The next person hears, sees and follows nothing of the last one's. */
	#forget(): void {
		this.#completedSeq = 0;
		this.#seenAt.clear();
		this.#places([]);
		this.shadowRoot?.querySelector('.said')?.replaceChildren();
		const follow = this.shadowRoot?.querySelector<HTMLElement & { checked: boolean }>(
			'violet-switch'
		);
		if (follow) follow.checked = false;
		this.#following = false;
		this.#apps = [];
		this.#titled = new Set();
		void this.#place().catch(reportError);
		this.#atEnd = true;
		this.#top = 0;
		// Before the first call, so its line has the app's title at once.
		void this.#titles('').catch(reportError);
	}

	/** Read where the agents work, while that shows. What changes during a read is read after it, once. */
	async #place(): Promise<void> {
		this.#stale = true;
		if (this.#reading) return;
		this.#reading = true;
		try {
			while (this.#stale && this.shown === 'outside' && this.isConnected) {
				this.#stale = false;
				const person = this.#titled;
				const seq = ++this.#readSeq;
				const read = await this.kernel?.call<{ connections?: InboundConnectionRowV1[] }>(
					'connection-list'
				);
				// A read that failed says nothing of them, so what shows stays.
				if (person === this.#titled && read?.success)
					this.#places(read.data?.connections ?? [], seq);
			}
		} finally {
			this.#reading = false;
		}
	}

	#places(rows: readonly InboundConnectionRowV1[], seq?: number): void {
		if (seq !== undefined) this.#completedSeq = seq;
		this.#connections = connectionNames(rows);
		this.placed = rows.length > 0;
		this.shadowRoot?.querySelector('.places')?.replaceChildren(
			...placeWords(rows).map(({ who, at, used, state }) => {
				const item = this.ownerDocument.createElement('li');
				item.dataset.state = state;
				for (const [name, words] of Object.entries({ who, at, used })) {
					const part = this.ownerDocument.createElement('span');
					part.className = name;
					part.textContent = words;
					item.append(part);
				}
				return item;
			})
		);
		const lines = this.log?.lines ?? [];
		if (lines.length > 0) this.#draw(lines);
	}

	/** True once a `connection-list` read started after `line` arrived completed and omitted its handle. */
	#isGone(line: AgentLineV1): boolean {
		if (line.connection === undefined || this.#connections.has(line.connection)) return false;
		const seenAt = this.#seenAt.get(line.call);
		return seenAt !== undefined && this.#completedSeq > seenAt;
	}

	/** What a screen reader hears: how a call ended, or that it waits, never each step. Two that end alike are two. */
	#say(line: AgentLineV1): void {
		const region = this.shadowRoot?.querySelector('.said');
		const words = this.ownerDocument.createElement('p');
		words.textContent = `${line.title}: ${stateWords(line)}`;
		region?.append(words);
		if (region && region.childElementCount > SAID_MAX) region.firstElementChild?.remove();
	}

	get #list(): HTMLElement | null {
		return this.shadowRoot?.querySelector<HTMLElement>('.lines') ?? null;
	}

	/** Up is the person's, since only what is new moves the list by itself, and that is down. */
	scrolled(): void {
		const list = this.#list;
		if (!list || list.clientHeight === 0) return;
		const { scrollTop } = list;
		if (list.scrollHeight - scrollTop - list.clientHeight < 8) this.#atEnd = true;
		else if (scrollTop < this.#top) this.#atEnd = false;
		this.#top = scrollTop;
	}

	/** A line the person opened or closed: what they read stays where it is, though a call comes. */
	#toggled(): void {
		this.#top = Number.POSITIVE_INFINITY;
		this.scrolled();
	}

	/** The end of the list, where the newest call is, unless the person reads further up. */
	#toEnd(): void {
		const list = this.#list;
		if (!list || !this.#atEnd) return;
		list.scrollTop = list.scrollHeight;
		this.#top = list.scrollTop;
	}

	/** Draw `changed` alone, or every line when it is absent. */
	#draw(lines: readonly AgentLineV1[], changed?: AgentLineV1): void {
		const list = this.#list;
		if (!list) return;
		const calls = new Set(lines.map(({ call }) => call));
		for (const [call, { item, question }] of this.#drawn)
			if (!calls.has(call)) {
				const held = item.contains(this.shadowRoot?.activeElement ?? null);
				item.remove();
				this.#sized.unobserve(question);
				this.#drawn.delete(call);
				this.#seenAt.delete(call);
				if (held) this.#focusTab();
			}
		const several = new Set(lines.map(({ agent, connection }) => connection ?? agent)).size > 1;
		const all = !changed || several !== this.#several;
		this.#several = several;
		for (const line of lines) {
			if (!this.#seenAt.has(line.call)) this.#seenAt.set(line.call, this.#readSeq);
			let drawn = this.#drawn.get(line.call);
			if (drawn && !all && line.call !== changed.call) continue;
			if (!drawn) {
				drawn = this.#item();
				this.#drawn.set(line.call, drawn);
				list.append(drawn.item);
				this.#sized.observe(drawn.question);
			}
			this.#write(drawn, line);
		}
		this.#toEnd();
	}

	#item(): Drawn {
		const make = (tag: string, name: string, ...children: Node[]): HTMLElement => {
			const made = this.ownerDocument.createElement(tag);
			made.className = name;
			made.append(...children);
			return made;
		};
		const what = make('span', 'what');
		const where = make('span', 'where');
		const state = make('span', 'state');
		const facts = make('dl', 'facts');
		const question = make('div', 'question');
		question.hidden = true;
		const opens = make('details', 'call', make('summary', 'line', what, where, state), facts);
		opens.addEventListener('toggle', () => this.#toggled());
		const item = make('li', 'item', opens, question);
		const drawn: Drawn = { item, what, where, state, facts, question, held: false };
		question.addEventListener('focusin', () => {
			drawn.held = true;
		});
		question.addEventListener('focusout', ({ target }) => {
			if (!(target as Element).hasAttribute('disabled')) drawn.held = false;
		});
		return drawn;
	}

	#write(drawn: Drawn, line: AgentLineV1): void {
		const app = line.instance === undefined ? undefined : ownerTitle(this.#apps, line.instance);
		const on = line.item ?? line.document;
		const resolved = lineAgent(line, this.#connections, this.#isGone(line));
		drawn.item.dataset.call = line.call;
		drawn.item.dataset.state = line.state;
		drawn.what.textContent = line.title;
		drawn.where.textContent = [this.#several || resolved.twin ? resolved.where : undefined, app, on]
			.filter(Boolean)
			.join(' · ');
		drawn.state.textContent = stateWords(line);
		const facts: Array<[string, string | undefined]> = [
			['Command', line.command],
			['Agent', resolved.detail],
			['App', app],
			['On', on],
			['Task', line.task],
			['Began', clock.format(line.startedAt)],
			['Ended', goesOn(line) ? undefined : clock.format(line.at)],
			['Why', line.code],
			['Journal id', line.call],
		];
		const factsKey = facts.map(([name, value]) => (value ? `${name}\0${value}` : '')).join('\n');
		if (factsKey !== drawn.factsKey) {
			drawn.factsKey = factsKey;
			drawn.facts.replaceChildren(
				...facts.flatMap(([name, value]) => {
					if (!value) return [];
					const term = this.ownerDocument.createElement('dt');
					const said = this.ownerDocument.createElement('dd');
					term.textContent = name;
					said.textContent = value;
					return [term, said];
				})
			);
		}
		const asks = line.state === 'asked' ? line : undefined;
		if (drawn.asks?.notification !== asks?.notification) {
			drawn.asks = asks;
			void this.#ask(drawn);
		}
		if (line.instance !== undefined && !this.#apps.some((each) => each.instance === line.instance))
			void this.#titles(line.instance).catch(reportError);
	}

	/**
	 * The question a line waits on, to be answered on the line: the kernel's own record in its own words, as the copilot's
	 * cards show it, since a line's title may be its app's server's. The last question goes at once, and focus that was in
	 * it goes to its line, never to a button of the next.
	 */
	async #ask(drawn: Drawn): Promise<void> {
		const { asks, question } = drawn;
		// A window that is left tells its focused button so, though the keyboard's place stays there.
		const held = drawn.held || question.contains(this.shadowRoot?.activeElement ?? null);
		const { kernel } = this;
		if (!kernel) return;
		const draw = (notice?: NotificationV1) => {
			const record = notice?.confirmation;
			renderCards(
				question,
				notice && record
					? {
							session: { id: '', taint: [] },
							turns: [],
							suggestions: [],
							confirmations: [
								{
									...record,
									id: notice.id,
									scope: notice.scope,
									input: record.input,
									danger: record.danger === true,
								},
							],
						}
					: null,
				kernel,
				() => void this.#ask(drawn),
				(instance) => ownerTitle(this.#apps, instance)
			);
			this.#toEnd();
		};
		draw();
		drawn.held = false;
		const at = deepActiveElement(this.ownerDocument);
		if (held && (!at || at === this.ownerDocument.body))
			drawn.item.querySelector('summary')?.focus({ preventScroll: true });
		if (!asks?.notification) return;
		const read = await kernel.call<{ notifications: NotificationV1[] }>('notification-list', {
			notification: asks.notification,
			body: true,
		});
		if (drawn.asks === asks) draw(read.success ? read.data?.notifications[0] : undefined);
	}

	/** Read the apps' titles, once for each app the last read did not have. */
	async #titles(instance: string): Promise<void> {
		const titled = this.#titled;
		if (titled.has(instance)) return;
		titled.add(instance);
		const listed = await this.kernel?.call<{ apps?: Apps }>('app-list');
		if (titled !== this.#titled || !listed?.success || !Array.isArray(listed.data?.apps)) return;
		this.#apps = listed.data.apps;
		this.#draw(this.log?.lines ?? []);
	}

	/** Open what a call works in, unless the person is typing somewhere. */
	async #goTo(line: AgentLineV1): Promise<void> {
		const { kernel } = this;
		if (!kernel || this.#typing()) return;
		this.#goes += 1;
		const goes = this.#goes;
		const leads = await leadsTo(line, kernel);
		// The reads took a moment: another call may be the one to follow by now, or none.
		if (!leads || goes !== this.#goes || !this.#following || this.#typing()) return;
		// A drawer over the page is closed first, while the page it was opened on shows: each page keeps its own, so it
		// would open by itself again as the person came back.
		if (this.closest('loam-agents')?.getAttribute('mode') === 'drawer')
			await kernel.call('layout-set', { compact: { drawer: null } });
		await kernel.call(leads.command, leads.input);
	}

	#typing(): boolean {
		if (!this.ownerDocument.hasFocus()) return false;
		return (
			deepActiveElement(this.ownerDocument)?.matches(
				'input:not([type="checkbox"]), textarea, iframe, [contenteditable]:not([contenteditable="false"])'
			) === true
		);
	}
}

observable(LoamAgentLog.prototype, 'shown');
observable(LoamAgentLog.prototype, 'name');
observable(LoamAgentLog.prototype, 'mark');
observable(LoamAgentLog.prototype, 'empty');
observable(LoamAgentLog.prototype, 'placed');

export const AGENT_LOG_DEFINITION = { name: 'loam-agent-log', template, styles };
