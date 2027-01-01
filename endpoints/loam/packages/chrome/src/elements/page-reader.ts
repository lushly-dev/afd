/**
 * @fileoverview The long inputs of questions that stand in the page among others, as the inbox and the copilot's cards
 * list them (phase 4 specification, 7.2, #6491). Those lists are drawn again whenever something changes, and the
 * copilot's every two seconds while a question waits. So each reader is kept by its question's id for as long as it asks
 * the same: the part a person reads, its scroll and the keyboard's place stay. Loaded with the first long input.
 */

import type { ConfirmationPreviewV1 } from '@lushly-dev/loam-sdk';
import type { InputReader, inputReader } from './input-reader.js';

/** Given and not imported, so that a load of them that failed can be tried again (`input-blocks.ts`). */
type Words = typeof import('../preview-words.js');

/** What a question asks a person to read. */
export interface Details {
	input?: unknown;
	preview?: ConfirmationPreviewV1 | undefined;
}

interface Held extends Details {
	reader: InputReader;
	answer: string | undefined;
	/** The element of the question it was last drawn in, and what that showed beside it. */
	item?: HTMLElement;
	key?: string;
}

const STYLES = `
	.in-page .reader,
	.in-page {
		min-inline-size: 0;
		white-space: normal;
	}
	.in-page {
		/* Text that is not laid out yet has no width of its own to shrink to, as a suggestion's card would have it. */
		align-self: stretch;
	}
	.in-page p {
		margin: 0;
	}
	.in-page .details {
		max-block-size: max(30dvh, calc(var(--violet-type-body-line) * 8));
		/* A list may hold many of them: a browser lays out those near the screen alone, and takes the rest as full. */
		content-visibility: auto;
		contain-intrinsic-block-size: auto 30dvh;
		box-sizing: border-box;
		overflow: auto;
		padding: var(--violet-space-inline-tight);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-subtle);
		color: var(--violet-color-text-primary);
		font-family: var(--violet-font-family-mono);
		overflow-wrap: anywhere;
		/* As in the slot: a space at a line's end takes its room. */
		white-space: break-spaces;
	}
	.in-page .action,
	.in-page input {
		box-sizing: border-box;
		min-block-size: var(--violet-size-target-natural);
		border: 1px solid var(--violet-color-action-secondary-border);
		border-radius: var(--violet-radius-control);
		font: inherit;
	}
	.in-page .action {
		padding-inline: var(--violet-space-inline-group);
		background: var(--violet-color-action-secondary-background);
		color: var(--violet-color-action-secondary-text);
		cursor: pointer;
	}
	.in-page .action:hover {
		background: var(--violet-color-action-secondary-hover);
	}
	.in-page .action[aria-disabled='true'] {
		cursor: default;
		opacity: 0.6;
	}
	.in-page input {
		padding-inline: var(--violet-space-inline-tight);
		border-color: var(--violet-color-field-border);
		background: var(--violet-color-field-background);
		color: var(--violet-color-field-text);
	}
	.in-page .details:focus-visible,
	.in-page .action:focus-visible,
	.in-page input:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: calc(var(--violet-shell-size-focus) * -1);
	}
	[data-held] {
		pointer-events: none;
	}
	@media (forced-colors: active) {
		.in-page .details {
			border: 1px solid CanvasText;
		}
		.in-page .action {
			border-color: ButtonText;
			background: ButtonFace;
			color: ButtonText;
		}
		.in-page .action[aria-disabled='true'] {
			border-color: GrayText;
			color: GrayText;
			opacity: 1;
		}
	}
`;

/** How long answers take no pointer after they come, as the slot's do (`modal.ts`). */
const HOLD_MS = 500;

/** How long one drawing makes new readers before the browser gets a turn, in milliseconds: each may take tens of them. */
const TURN_MS = 40;

let sheet: CSSStyleSheet | undefined;
let count = 0;

/** Whether two values read from the kernel are alike. Two texts are compared at once, however long they are. */
function same(one: unknown, other: unknown): boolean {
	if (one === other) return true;
	if (typeof one !== 'object' || typeof other !== 'object' || !one || !other) return false;
	const [names, others] = [Object.keys(one), Object.keys(other)];
	return (
		Array.isArray(one) === Array.isArray(other) &&
		names.length === others.length &&
		// In one order too, since that is the order the lines are in.
		names.every(
			(name, at) =>
				name === others[at] &&
				same((one as Record<string, unknown>)[name], (other as Record<string, unknown>)[name])
		)
	);
}

/** What scrolls in a reader: all of it, or the text of each of its sections. */
const boxesOf = ({ element }: InputReader): HTMLElement[] => [
	element,
	...element.querySelectorAll<HTMLElement>('.details'),
];

/** The readers of one list of questions, in `root`. */
export class PageReaders {
	#held = new Map<string, Held>();
	/** The questions the drawing that goes on now has. */
	#drawn = new Set<string>();
	/** When the drawing that goes on now began, and whether it made a reader yet. */
	#began = 0;
	#made = false;
	#words: Words;
	#make: typeof inputReader;
	#root: ShadowRoot;

	constructor(words: Words, make: typeof inputReader, root: ShadowRoot) {
		this.#words = words;
		this.#make = make;
		this.#root = root;
		if (!sheet) {
			sheet = new CSSStyleSheet();
			sheet.replaceSync(STYLES);
		}
		if (!root.adoptedStyleSheets.includes(sheet))
			root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
	}

	/**
	 * The reader of question `id`, the one it had while it asks the same. `answer` is the label of the answer that waits,
	 * if one does, and `open` that the person asked for all of it already.
	 */
	of(id: string, details: Details, title: string, answer?: string, open = false): InputReader {
		this.#drawn.add(id);
		const { input, preview } = details;
		const was = this.#held.get(id);
		// Once it is open it says nothing of an answer, so it stays when the question ends, too.
		if (was && this.#asks(was, details) && (was.answer === answer || !was.reader.waits()))
			return was.reader;
		this.#made = true;
		const reader: InputReader = this.#make(this.#words, this.#root, { input, preview }, answer, {
			title,
			key: String(++count),
			open,
			gone: () => this.#held.get(id)?.reader !== reader,
		});
		// One that was scrolled is read, so it stays laid out: one that isn't has no scroll to give back.
		for (const box of boxesOf(reader))
			box.addEventListener('scroll', () => box.style.setProperty('content-visibility', 'visible'), {
				once: true,
			});
		this.#held.set(id, { input, preview, answer, reader });
		return reader;
	}

	#asks(held: Held, { input, preview }: Details): boolean {
		if (!same(held.input, input) || !same(held.preview, preview)) return false;
		// The next drawing of the same records then has nothing to compare.
		Object.assign(held, { input, preview });
		return true;
	}

	/**
	 * The element question `id` was last drawn in, when what it shows is the same: its details, and `key` for the rest.
	 * It may then stay where it is, so nothing in it loses its place.
	 */
	kept(id: string, key: string, details?: Details): HTMLElement | undefined {
		const held = this.#held.get(id);
		if (!held?.item || held.key !== key || (details && !this.#asks(held, details)))
			return undefined;
		this.#drawn.add(id);
		return held.item;
	}

	keep(id: string, key: string, item: HTMLElement): void {
		const held = this.#held.get(id);
		if (held) Object.assign(held, { key, item });
	}

	/**
	 * Whether this drawing has time to make the reader of question `id`, or it is there. Else a later one does. Each makes
	 * one at least, however long it took to compare the others.
	 */
	ready(id: string): boolean {
		return this.#held.has(id) || !this.#made || performance.now() - this.#began < TURN_MS;
	}

	/** Whether some of question `id` can't be reached yet. */
	waits(id: string): boolean {
		return this.#held.get(id)?.reader.waits() === true;
	}

	/** Draw question `id` anew the next time, as after a press that changed its buttons. */
	again(id: string): void {
		const held = this.#held.get(id);
		if (held) delete held.item;
	}

	/** Begin to draw the list again. What it returns puts the items in `list`, and moves none that stays. */
	draw(): (list: HTMLElement, items: readonly HTMLElement[]) => void {
		this.#drawn.clear();
		this.#began = performance.now();
		this.#made = false;
		const focused = this.#root.activeElement;
		// A reader that moves to a new item of its question loses its scroll and the keyboard's place.
		const tops = [...this.#held.values()].flatMap(({ reader }) =>
			boxesOf(reader).map((box) => [box, box.scrollTop] as const)
		);
		return (list, items) => {
			for (const [id] of this.#held) if (!this.#drawn.has(id)) this.#held.delete(id);
			const wanted = new Set<Element>(items);
			for (const child of [...list.children]) if (!wanted.has(child)) child.remove();
			for (const [at, item] of items.entries())
				if (list.children[at] !== item) list.insertBefore(item, list.children[at] ?? null);
			const { activeElement: place } = this.#root;
			const restore = () => {
				for (const [box, top] of tops) if (box.scrollTop !== top) box.scrollTop = top;
				if (focused?.isConnected && this.#root.activeElement === place)
					(focused as HTMLElement).focus({ preventScroll: true });
			};
			if (focused === place && tops.every(([box, top]) => box.scrollTop === top)) return;
			restore();
			// A new card shows what it holds in the next frame, and until then nothing in it takes either.
			if (this.#root.activeElement !== focused || tops.some(([box, top]) => box.scrollTop !== top))
				requestAnimationFrame(restore);
		};
	}

	/** Let `button` answer only once all of `reader` can be reached, whoever presses it; then call `ready`. */
	gate(reader: InputReader, button: HTMLElement, ready?: () => void): void {
		if (!reader.waits()) return;
		// A `violet-button` is turned off by its own attribute. A plain one stays in the keyboard's reach, and says why.
		const off = button.localName === 'button' ? [] : ['disabled'];
		for (const name of off) button.setAttribute(name, '');
		button.setAttribute('aria-disabled', 'true');
		button.setAttribute('aria-describedby', reader.notes);
		// It waits for the person, and isn't busy.
		button.style.cursor = 'not-allowed';
		button.addEventListener(
			'click',
			(event) => {
				if (reader.waits()) event.stopImmediatePropagation();
			},
			true
		);
		reader.onready = () => {
			for (const name of [...off, 'aria-disabled', 'aria-describedby'])
				button.removeAttribute(name);
			button.style.cursor = '';
			this.hold(button);
			ready?.();
		};
	}

	/** Let no pointer press `answers` for a moment: one may be on its way to what was there before. */
	hold(answers: HTMLElement): void {
		answers.dataset.held = '';
		// Counted from when it is drawn.
		requestAnimationFrame(() => setTimeout(() => delete answers.dataset.held, HOLD_MS));
	}
}
