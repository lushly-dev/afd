/**
 * @fileoverview Tally's surfaces. Its `x-card` is another class under the name hello's has, which each
 * app's scoped registry keeps apart (phase 1 specification, 11.1).
 */

import { css, FASTElement, html, observable, repeat } from '@lushly-dev/fast-element';
import type { AppContextV1, LoamSurfaceElementV1 } from '@lushly-dev/loam-sdk';
import { onTallyChanged } from './handlers.js';

interface Held {
	total: number;
	history: number[];
}

const cardStyles = css`
	:host {
		display: block;
		padding: var(--violet-space-layout-panel);
		/* A card is a surface step with the card shadow, no drawn edge (Refined, D159); forced colors draws the border. */
		border: 1px solid transparent;
		border-radius: var(--violet-radius-floating);
		background: var(--violet-color-surface-card);
		box-shadow: var(--violet-shadow-card);
		color: var(--violet-color-text-primary);
		font-size: var(--violet-type-heading-page-size);
		line-height: var(--violet-type-heading-page-line);
	}
	@media (forced-colors: active) {
		:host {
			border-color: CanvasText;
			background: Canvas;
			color: CanvasText;
		}
	}
`;

export class TallyCard extends FASTElement {
	readonly app = 'tally';
}

const mainTemplate = html<TallyMain>`
	<h1>Tally</h1>
	<x-card><p role="status">Total: <span class="total">${(x) => String(x.total)}</span></p></x-card>
	<violet-button class="add" appearance="primary" @click="${(x) => x.add()}">Add one</violet-button>
`;

const mainStyles = css`
	:host {
		display: grid;
		gap: var(--violet-space-stack-section);
		justify-items: start;
		align-content: start;
		padding: var(--violet-space-layout-page);
	}
	h1,
	p {
		margin: 0;
	}
	h1 {
		font-family: var(--violet-font-family-heading);
		font-size: var(--violet-type-heading-page-size);
		line-height: var(--violet-type-heading-page-line);
		font-weight: var(--violet-type-heading-page-weight);
	}
`;

export class TallyMain extends FASTElement implements LoamSurfaceElementV1 {
	context?: AppContextV1;
	declare total: number;
	#stopListening: (() => void) | undefined;
	#connected = false;
	#reading = 0;

	constructor() {
		super();
		this.total = 0;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		this.#connected = true;
		// A command may run from anywhere: the status item, the palette or an agent.
		this.#stopListening?.();
		this.#stopListening = onTallyChanged(() => void this.#read());
		void this.#read();
	}

	override disconnectedCallback(): void {
		this.#connected = false;
		this.#reading++;
		this.#stopListening?.();
		this.#stopListening = undefined;
		super.disconnectedCallback();
	}

	async #read(): Promise<void> {
		const turn = ++this.#reading;
		const result = await this.context?.client.call<Held>('tally-get');
		if (!this.#connected || turn !== this.#reading || !result?.success || !result.data) return;
		this.total = result.data.total;
		await this.context?.client.call('status-item-set', {
			id: 'total',
			value: String(result.data.total),
		});
	}

	add(): void {
		void this.context?.client.call('tally-add');
	}
}
observable(TallyMain.prototype, 'total');

const historyTemplate = html<TallyHistory>`
	<ol class="history">
		${repeat((x) => x.entries, html<number>`<li>${(x) => `Added ${x}`}</li>`)}
	</ol>
	<p class="empty" ?hidden="${(x) => x.entries.length > 0}">Nothing added yet</p>
`;

const historyStyles = css`
	:host {
		display: block;
		color: var(--violet-color-text-secondary);
	}
	ol {
		margin: 0;
		padding-inline-start: var(--violet-space-layout-panel);
	}
	p {
		margin: 0;
	}
	[hidden] {
		display: none;
	}
	@media (forced-colors: active) {
		:host {
			color: CanvasText;
		}
	}
`;

export class TallyHistory extends FASTElement implements LoamSurfaceElementV1 {
	context?: AppContextV1;
	declare entries: number[];
	#stopListening: (() => void) | undefined;
	#reading = 0;

	constructor() {
		super();
		this.entries = [];
	}

	override connectedCallback(): void {
		super.connectedCallback();
		this.#stopListening?.();
		this.#stopListening = onTallyChanged(() => void this.#read());
		void this.#read();
	}

	override disconnectedCallback(): void {
		this.#reading++;
		this.#stopListening?.();
		this.#stopListening = undefined;
		super.disconnectedCallback();
	}

	async #read(): Promise<void> {
		const turn = ++this.#reading;
		const result = await this.context?.client.call<Held>('tally-get');
		if (turn !== this.#reading || !result?.success || !result.data) return;
		this.entries = result.data.history;
	}
}
observable(TallyHistory.prototype, 'entries');

export async function defineTallyElements(context: AppContextV1): Promise<void> {
	const { registry } = context;
	const shadowOptions = { mode: 'open' as const, customElementRegistry: registry };
	await FASTElement.define(TallyCard, {
		name: 'x-card',
		template: html<TallyCard>`<slot></slot>`,
		styles: cardStyles,
		registry,
	});
	await FASTElement.define(TallyMain, {
		name: 'tally-main',
		template: mainTemplate,
		styles: mainStyles,
		registry,
		shadowOptions,
	});
	await FASTElement.define(TallyHistory, {
		name: 'tally-history',
		template: historyTemplate,
		styles: historyStyles,
		registry,
		shadowOptions,
	});
}
