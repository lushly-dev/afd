/**
 * @fileoverview What a question asks a person to read before they answer: a command's input, and a mounted command's
 * preview (phase 4 specification, 7.2, #6491). An app or a server chooses how long they are, so only a few blocks are ever
 * in the page. What fits is one region, `Details`, as it always was. What doesn't is read in parts: the first shows at
 * once and says what follows, and a button opens a reader that reaches every part. An answer other than no waits for that
 * button, not for a visit to every part. Built with the DOM API, for the root it stands in, whose fields and `.action`
 * buttons it takes the look of. In the page, among other questions, `page-reader.ts` keeps it and gives it that look.
 */

import type { OverlayV1 } from '@lushly-dev/loam-sdk';
import { BLOCKS_A_PART, type Block, blocksOf, type Piece } from '../input-blocks.js';

/** Given and not imported, so that a load of them that failed can be tried again (`input-blocks.ts`). */
type Words = typeof import('../preview-words.js');

export interface InputReader {
	element: HTMLElement;
	/** Whether some of it can't be reached yet, so nothing but no may be answered. */
	waits(): boolean;
	/** Called when the last of it can be reached. */
	onready?: () => void;
	/** The ids of the lines that say what follows, for what they describe. */
	notes: string;
}

/** Where a question stands among others in the page, and not by itself in the slot. */
export interface InPage {
	/** What the question is called, so that no two readers or their buttons have one name. */
	title: string;
	/** What no other reader in its root has, for its ids. */
	key: string;
	/** Whether the person asked for all of it already, so it opens by itself. */
	open: boolean;
	/** Whether the question went, so nothing more of it is made ready. */
	gone(): boolean;
}

const STYLES = `
	.reader {
		flex: 1;
		display: flex;
		flex-direction: column;
		min-inline-size: 0;
	}
	/* Its parts are the reader's own flex items, so only what scrolls gives way when there is little room. */
	.reader-section {
		display: contents;
	}
	.reader .reader-note {
		flex: none;
		margin-block-end: var(--violet-space-stack-tight);
		color: var(--violet-color-text-primary);
	}
	.reader-controls {
		flex: none;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--violet-space-inline-tight);
		margin-block-end: var(--violet-space-stack-tight);
	}
	.reader-go {
		display: inline-flex;
		align-items: center;
		gap: var(--violet-space-inline-tight);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
	}
	.reader .details {
		flex: 0 1 auto;
		min-block-size: calc(var(--violet-type-body-line) + var(--violet-space-inline-tight) * 2);
	}
	.reader-controls + .details {
		min-block-size: calc(var(--violet-type-body-line) * 4);
	}
	.reader-section:not(:last-child) .details {
		margin-block-end: var(--violet-space-stack-group);
	}
	.block {
		display: block;
	}
	.block bdi {
		unicode-bidi: isolate;
	}
	.block[data-continued] {
		padding-inline-start: var(--violet-space-inline-tight);
		border-inline-start: var(--violet-space-inline-hairline) solid var(--violet-color-border-strong);
	}
	.block[data-continued]::before {
		content: '↪ ';
		content: '↪ ' / 'Continued: ';
		color: var(--violet-color-text-secondary);
	}
`;

/** How long the parts are cut before the browser gets a turn, in milliseconds: a server's preview may take seconds. */
const TURN_MS = 40;

let sheet: CSSStyleSheet | undefined;

/** How a line of a preview starts when others wrote its value (phase 5 specification, 7.2). */
const BY_OTHERS = '(written by others) ';

const plural = (count: number): string =>
	`${count} more ${count === 1 ? 'field follows' : 'fields follow'}`;

/** One part of a text: its blocks, and what a person is told of the rest. */
interface Part {
	blocks: Block[];
	/** What follows it, as a sentence, or nothing when it is the last. */
	rest: string;
	/** Whether it starts inside a value that others wrote, whose line says so in a part before it. */
	byOthers: boolean;
}

/** The parts of `words`, each cut when it is asked for: the first is all a question shows at once. */
function* partsOf(words: string, letters: Words): Generator<Part, void> {
	let part: Part = { blocks: [], rest: '', byOthers: false };
	let lines = words.split('\n').length;
	let byOthers = false;
	for (const block of blocksOf(words, letters)) {
		const { text, continued } = block;
		if (part.blocks.length === BLOCKS_A_PART) {
			const more = continued ? lines - 1 : lines;
			part.rest = continued
				? `The last field here continues${more ? `, and ${plural(more)}` : ''}.`
				: `${plural(more)}.`;
			yield part;
			part = { blocks: [], rest: '', byOthers: continued && byOthers };
		}
		part.blocks.push(block);
		const begun = text.split('\n');
		lines -= begun.length - 1;
		// Its last line, unless it ends there, goes on in the next block.
		if (begun.length > 1 || !continued) byOthers = begun.at(-1)?.startsWith(BY_OTHERS) === true;
	}
	yield part;
}

/**
 * The reader for the input of a question and its preview, in `root`, in the words of `shell`. `answer` is the label of
 * the answer that waits, or nothing where none does, as in a question that was answered.
 * `Changed since you looked.` stays first, and a preview too long to show beside its input has parts of its own.
 */
export function inputReader(
	shell: Words,
	root: ShadowRoot,
	{ input, preview }: Pick<NonNullable<OverlayV1['for']>, 'input' | 'preview'>,
	answer?: string,
	page?: InPage
): InputReader {
	if (!sheet) {
		sheet = new CSSStyleSheet();
		sheet.replaceSync(STYLES);
	}
	if (!root.adoptedStyleSheets.includes(sheet))
		root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
	const doc = root.ownerDocument;
	const el = <K extends keyof HTMLElementTagNameMap>(
		tag: K,
		className: string,
		...children: Array<Node | string>
	): HTMLElementTagNameMap[K] => {
		const element = doc.createElement(tag);
		if (className) element.className = className;
		element.append(...children);
		return element;
	};

	const nodeOf = (piece: Piece): Node | string => {
		if (typeof piece === 'string') return piece;
		const isolated = el('bdi', '', ...piece.pieces.map(nodeOf));
		isolated.dir = piece.dir;
		return isolated;
	};
	const show = (region: HTMLElement, { blocks }: Part): void => {
		const [only, ...others] = blocks;
		region.replaceChildren(
			...(only && !others.length && !only.continued
				? only.pieces.map(nodeOf)
				: blocks.map(({ pieces, continued }) => {
						const block = el('span', 'block', ...pieces.map(nodeOf));
						if (continued) block.dataset.continued = '';
						return block;
					}))
		);
	};
	/** `label`, with the question it is of where there are others. */
	const named = (label: string): string => (page ? `${label} of ${page.title}` : label);
	const regionOf = (label: string): HTMLElement => {
		const region = el('p', 'details');
		// A landmark in the slot alone: a list of questions would have too many.
		region.setAttribute('role', page ? 'group' : 'region');
		region.setAttribute('aria-label', named(label));
		if (page) region.tabIndex = 0;
		return region;
	};
	const waits = answer ? ` ${answer} waits` : '';

	const inputText = shell.inputWords(input);
	const previewLines = shell.previewWords(preview);
	const reader: InputReader = { element: doc.body, waits: () => waiting > 0, notes: '' };
	let waiting = 0;

	const whole = partsOf(shell.slotWords(inputText, previewLines), shell).next().value as Part;
	if (!whole.rest) {
		reader.element = regionOf('Details');
		show(reader.element, whole);
		return reader;
	}

	/** A text too long to show whole beside the others: its first part, then, once a person asks, each of them. */
	const section = (name: 'input' | 'preview', words: string): HTMLElement => {
		const title = name === 'input' ? 'Input' : 'Preview';
		const region = regionOf(title);
		const first = partsOf(words, shell).next().value as Part;
		const parts: Part[] = [];
		show(region, first);
		if (!first.rest) return el('div', 'reader-section', region);

		waiting++;
		region.tabIndex = 0;
		const note = el(
			'p',
			'reader-note',
			`Showing the first part of the ${name}. ${first.rest}${waits && `${waits} until you show the full ${name}.`}`
		);
		note.id = `reader-note-${name}${page ? `-${page.key}` : ''}`;
		reader.notes = `${reader.notes} ${note.id}`.trim();
		// In a list, one speaks only once the person opens it: many are drawn at once.
		if (!page) note.setAttribute('role', 'status');
		const button = (label: string, press: (event: Event) => void): HTMLButtonElement => {
			const made = el('button', 'action', label);
			made.type = 'button';
			made.addEventListener('click', press);
			return made;
		};

		let at = 0;
		const previous = button('Previous', () => go(at - 1));
		const next = button('Next', () => go(at + 1));
		const number = el('input', '');
		number.type = 'number';
		number.min = '1';
		number.addEventListener('change', () => {
			// A number that names no part goes to the nearest, and none at all stays here.
			const wanted = Math.round(number.valueAsNumber) - 1;
			go(Number.isNaN(wanted) ? at : Math.max(0, Math.min(parts.length - 1, wanted)));
		});
		const go = (to: number): void => {
			const part = parts[to];
			if (!part) return;
			if (to !== at) {
				at = to;
				show(region, part);
				region.scrollTop = 0;
			}
			number.value = String(at + 1);
			previous.setAttribute('aria-disabled', String(at === 0));
			next.setAttribute('aria-disabled', String(at === parts.length - 1));
			const others = part.byOthers ? ' It starts inside a value written by others.' : '';
			note.textContent = `${title}, part ${at + 1} of ${parts.length}.${others} ${part.rest || 'This is the last part.'}`;
		};
		const open = async (): Promise<void> => {
			reveal.ariaDisabled = 'true';
			note.setAttribute('role', 'status');
			region.focus();
			let turn = performance.now();
			let yielded = false;
			for (const part of partsOf(words, shell)) {
				parts.push(part);
				if (performance.now() - turn < TURN_MS) continue;
				// Said once, since a screen reader reads it each time it is written.
				if (!yielded)
					note.textContent = `Getting every part of the ${name}.${waits && `${waits}.`}`;
				yielded = true;
				await new Promise((resolve) => setTimeout(resolve));
				// Answered meanwhile. In the page it may be out of the document for a while, as when a pane is closed.
				if (page ? page.gone() : !region.isConnected) return;
				turn = performance.now();
			}
			number.max = String(parts.length);
			if (reveal.matches(':focus')) region.focus();
			controls.replaceChildren(previous, next, el('label', 'reader-go', 'Go to part', number));
			go(0);
			waiting--;
			if (!waiting) reader.onready?.();
		};
		// Previous comes first in this button's place, and does nothing yet, so a second press doesn't change the part.
		const reveal = button(`Show full ${name}`, (event) => {
			// A script opens it no more than it answers, and it opens once.
			if (event.isTrusted && reveal.ariaDisabled !== 'true') void open();
		});
		if (page) reveal.setAttribute('aria-label', named(`Show full ${name}`));
		const controls = el('div', 'reader-controls', reveal);
		controls.setAttribute('role', 'group');
		controls.setAttribute('aria-label', named(`${title} parts`));
		if (page?.open) void open();
		return el('div', 'reader-section', note, controls, region);
	};

	const changed = preview?.changed === true;
	const lines = changed ? previewLines.slice(1) : previewLines;
	// Whose words the preview's are stays in sight, whichever part is.
	const heads = !preview ? 0 : preview.data === undefined || preview.labels === 'per-part' ? 1 : 2;
	reader.element = el(
		'div',
		'reader',
		...(changed ? [el('p', 'reader-note', previewLines[0] as string)] : []),
		section('input', inputText),
		...(preview ? [el('p', 'reader-note', lines.slice(0, heads).join(' '))] : []),
		...(lines.length > heads ? [section('preview', lines.slice(heads).join('\n'))] : [])
	);
	return reader;
}
