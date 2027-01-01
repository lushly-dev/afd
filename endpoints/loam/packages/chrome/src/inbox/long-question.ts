/**
 * @fileoverview A confirmation in the inbox whose input or preview is long (phase 4 specification, 7.2 and 10.2, #6491),
 * loaded with the first one listed. What the list left out is read whole by its id once the person asks for it, before
 * Confirm is offered (the trust review's blocker 9, #2801), and what is long is read in parts.
 */

import type { ConfirmationRecordV1, NotificationV1 } from '@lushly-dev/loam-sdk';
import type { Details, PageReaders } from '../elements/page-reader.js';
import { cutWords } from './inbox-cut.js';

/** Given and not imported, as the readers are, so that a load of them that failed can be tried again (`input-blocks.ts`). */
type Words = typeof import('../preview-words.js');

/** What these do in the inbox. */
export interface LongQuestionHost {
	/** Read one confirmation whole by its id; nothing when it can't be had, which the inbox then says. */
	whole(id: string): Promise<ConfirmationRecordV1 | undefined>;
	/** Draw the list again. */
	render(): void;
}

/** A question's long text, as the inbox's item for it holds it. */
export interface LongQuestion {
	body: HTMLElement[];
	/** What the person presses before Confirm is offered, when the list left something out. */
	show?: HTMLElement;
	/** Let `confirm` wait until all of it can be reached. */
	gate?(confirm: HTMLElement): void;
}

export class LongQuestions {
	#whole = new Map<string, ConfirmationRecordV1>();
	/** The questions being read whole now. */
	#reading = new Set<string>();
	#readers: PageReaders;
	#words: Words;
	#root: ShadowRoot;
	#host: LongQuestionHost;

	constructor(words: Words, readers: PageReaders, root: ShadowRoot, host: LongQuestionHost) {
		this.#words = words;
		this.#root = root;
		this.#host = host;
		this.#readers = readers;
	}

	/** Begin to draw the list again (`PageReaders.draw`). */
	draw(): ReturnType<PageReaders['draw']> {
		return this.#readers.draw();
	}

	/** The item `notice` has, when it would be drawn as it is, so what is read in it stays where it is. */
	kept(notice: NotificationV1, target: boolean): HTMLElement | undefined {
		return this.#readers.kept(notice.id, JSON.stringify([notice, target]));
	}

	keep(notice: NotificationV1, target: boolean, item: HTMLElement): void {
		this.#readers.keep(notice.id, JSON.stringify([notice, target]), item);
	}

	/** The body of `notice`, a confirmation called `title`. */
	of(notice: NotificationV1, title: string, pending: boolean): LongQuestion {
		const asked = notice.confirmation as ConfirmationRecordV1;
		const whole = this.#whole.get(notice.id);
		const cut = cutWords(asked, whole !== undefined);
		if (!cut) {
			const body = this.#line('input');
			const reader = this.#readers.of(
				notice.id,
				whole ?? asked,
				title,
				pending ? 'Confirm' : undefined,
				whole !== undefined
			);
			body.classList.add('in-page', ...((whole ?? asked).preview ? ['preview'] : []));
			body.append(reader.element);
			const grants = this.#words.grantLines(asked).map((line) => this.#line(...line));
			return { body: [body, ...grants], gate: (confirm) => this.#readers.gate(reader, confirm) };
		}
		const body: HTMLElement[] = [];
		const left = (name: 'input' | 'preview', bytes?: number) => {
			const size = bytes === undefined ? '' : ` (${bytes} bytes)`;
			const then = pending ? ': show it before you answer' : '';
			body.push(this.#line(name, `The ${name} is too long to list${size}${then}`));
		};
		const { input, preview } = asked;
		// What the list has whole may still be long: it is read in the same reader, once that is asked for.
		const inputCut = cut.includes('input');
		const noInput = inputCut || this.#words.isLong({ input });
		const noPreview = cut.includes('preview') || this.#words.isLong({ preview });
		const shown = noPreview && preview ? headOf(preview) : preview;
		for (const [name, line] of this.#words.listLines({ input, preview: shown })) {
			if (name === 'preview' || !noInput) body.push(this.#line(name, line));
			else left('input', inputCut ? (input as { bytes: number }).bytes : undefined);
		}
		if (noPreview) left('preview', preview?.bytes);
		for (const line of this.#words.grantLines(asked)) body.push(this.#line(...line));
		const names = [...(noInput ? ['input'] : []), ...(noPreview ? ['preview'] : [])].join(' and ');

		const show = this.#root.ownerDocument.createElement('button');
		show.type = 'button';
		show.className = 'action';
		show.textContent = `Show the full ${names}`;
		show.setAttribute('aria-label', `Show the full ${names} of ${title}`);
		// It opens the reader, which a script does no more than it answers.
		show.addEventListener('click', (event) => {
			if (event.isTrusted && !this.#reading.has(notice.id)) void this.#show(notice.id, title, show);
		});
		if (this.#reading.has(notice.id)) show.setAttribute('aria-disabled', 'true');
		if (pending) return { body, show };
		// It has no answers for the button to stand among, and is read all the same.
		body.push(show);
		return { body };
	}

	/** Read all of question `id`, then open its reader, where the keyboard's place goes unless the person moved it. */
	async #show(id: string, title: string, show: HTMLElement): Promise<void> {
		const active = () => this.#root.activeElement ?? this.#root.ownerDocument.activeElement;
		const was = active();
		const itemOf = () => this.#root.querySelector(`[data-id="${CSS.escape(id)}"]`);
		this.#reading.add(id);
		show.setAttribute('aria-disabled', 'true');
		const whole = await this.#host.whole(id).finally(() => this.#reading.delete(id));
		if (!whole) {
			itemOf()
				?.querySelector(`[aria-disabled][aria-label^="Show the full"]`)
				?.removeAttribute('aria-disabled');
			return;
		}
		// Drawn again meanwhile, the list gives the place to the question itself.
		const stayed = active() === was || active() === itemOf();
		this.#whole.set(id, whole);
		this.#host.render();
		const item = itemOf();
		if (stayed) item?.querySelector<HTMLElement>('.details')?.focus();
		// Confirm comes where the pressed button was, so a second press there answers nothing.
		const confirm = item?.querySelector<HTMLElement>(
			`[aria-label="${CSS.escape(`Confirm ${title}`)}"]`
		);
		if (confirm) this.#readers.hold(confirm);
	}

	#line(name: 'input' | 'preview', text = ''): HTMLElement {
		const line = this.#root.ownerDocument.createElement(text ? 'p' : 'div');
		line.className = `body ${name}`;
		line.textContent = text;
		return line;
	}
}

/** `preview` without its data: whose it is, and whether it changed. */
const headOf = ({
	data,
	...rest
}: NonNullable<Details['preview']>): NonNullable<Details['preview']> => rest;
