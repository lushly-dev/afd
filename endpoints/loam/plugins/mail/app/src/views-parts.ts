/**
 * @fileoverview Template parts more than one view uses: reading a field's, checkbox's or select's value from its event,
 * finding the main surface from a nested template, a line of text, and the changes of 4.1 on what is chosen (V1, V2,
 * V3 and V5). Every value is bound as text, as the views' own templates bind it (the app's amendment, section 6).
 */

import { html, repeat, when } from '@lushly-dev/fast-element';
import type { MailReply } from './elements.js';
import type { MailboxItem } from './lists.js';

interface Field extends HTMLElement {
	value: string;
}

export const typedValue = (event: Event): string => (event.target as Field | null)?.value ?? '';

/** Whether a checkbox's change left it checked. */
export const checkedOf = (event: Event): boolean =>
	(event.target as { checked?: boolean } | null)?.checked === true;

/** The value a select's change chose. */
export const chosenOf = (event: Event): string =>
	String((event as CustomEvent<{ value?: string }>).detail?.value ?? typedValue(event));

/** Finds the enclosing `MailReply` host from any nested FAST execution context. */
export function hostOf(
	context: { parent?: unknown; parentContext?: unknown } | null
): MailReply | null {
	let current = context;
	while (current) {
		const parent = current.parent as Partial<MailReply> | undefined;
		if (parent && typeof parent.withdrawRecord === 'function') return parent as MailReply;
		current = (current.parentContext ?? null) as typeof current;
	}
	return null;
}

export const textLine = html<string>`<li>${(line) => line}</li>`;

const targetTemplate = html<MailboxItem>`
	<violet-option value="${(m) => String(m.mailbox)}">${(m) => m.name}</violet-option>
`;

/** The changes of 4.1, on what is chosen, or on a thread's messages. */
export const actionsTemplate = html<MailReply>`
	<violet-button
		class="change-archive"
		appearance="secondary"
		?disabled="${(x) => x.changing}"
		@click="${(x) => x.change('archive')}"
		>Archive</violet-button
	>
	<violet-button
		class="change-read"
		appearance="secondary"
		?disabled="${(x) => x.changing}"
		@click="${(x) => x.change('read')}"
		>Mark read</violet-button
	>
	<violet-button
		class="change-unread"
		appearance="secondary"
		?disabled="${(x) => x.changing}"
		@click="${(x) => x.change('unread')}"
		>Mark unread</violet-button
	>
	<violet-button
		class="change-flag"
		appearance="secondary"
		?disabled="${(x) => x.changing}"
		@click="${(x) => x.change('flag')}"
		>Flag</violet-button
	>
	<violet-button
		class="change-unflag"
		appearance="secondary"
		?disabled="${(x) => x.changing}"
		@click="${(x) => x.change('unflag')}"
		>Clear flag</violet-button
	>
	${when(
		(x) => x.moveTargets.length > 0,
		html<MailReply>`<violet-select
			class="move-to"
			label="Move to"
			?disabled="${(x) => x.changing}"
			@change="${(x, c) => x.moveChosen(chosenOf(c.event))}"
			>${repeat((x) => x.moveTargets, targetTemplate)}</violet-select
		>`
	)}
	<violet-button
		class="change-trash"
		appearance="danger"
		?disabled="${(x) => x.changing}"
		@click="${(x) => x.change('trash')}"
		>Move to trash</violet-button
	>
`;

/** What is chosen in a list or a search, "all of these", and what can be done with it. */
export const choiceTemplate = html<MailReply>`
	<div class="row choice" role="group" aria-label="Change what you chose">
		<p class="meta" role="status">${(x) => x.choiceLine}</p>
		${when(
			(x) => x.canChooseAll && x.chosenAll === 0,
			html<MailReply>`<violet-button
				class="choose-all"
				appearance="quiet"
				?disabled="${(x) => x.changing}"
				@click="${(x) => x.chooseAll()}"
				>Choose all here</violet-button
			>`
		)}
		${when(
			(x) => x.chosen.length > 0 || x.chosenAll > 0,
			html<MailReply>`${actionsTemplate}<violet-button
					class="clear-choice"
					appearance="quiet"
					@click="${(x) => x.clearChoice()}"
					>Clear</violet-button
				>`
		)}
	</div>
`;
