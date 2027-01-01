/**
 * @fileoverview F7i's templates (the app's amendment, section 4): V8, Drafts (the list, open and discarded with when
 * each goes, and one draft or a new message with each recipient's basis, `new` marked), V1's sends of unknown outcome
 * with "It went" and "It did not go", and V2's snooze. Every value from a draft or from mail is bound as text, under
 * a label that says where it came from, apart from the engine's facts in the app's words (section 6).
 */

import { html, repeat, Updates, type ViewTemplate, when } from '@lushly-dev/fast-element';
import { type DraftFile, REMOVAL_CONFLICT } from './draft-files.js';
import type { DraftRow, RecipientLine, SendingAccount } from './drafts.js';
import type { MailReply } from './elements.js';
import type { UnknownSendRow } from './outbound.js';
import { oneLine, sizeOf } from './text.js';
import { chosenOf, typedValue } from './views-parts.js';

export function statusTemplate(line: (view: MailReply) => string): ViewTemplate<MailReply> {
	return html<MailReply>`<p class="${(x) => (line(x) === REMOVAL_CONFLICT ? 'warning' : 'meta')}" role="status">${(x) => line(x)}</p>`;
}

/** Use the system picker, and keep names in text nodes within the labelled list. */
export function attachmentsTemplate(reply: boolean): ViewTemplate<MailReply> {
	const disabled = (x: MailReply) => (reply ? x.busy || x.locked : !x.draftEditable);
	const files = (x: MailReply) => (reply ? x.replyFiles : x.draftFiles);
	const pickFile = (view: MailReply, event: Event) => {
		const picker = event.target as HTMLInputElement;
		const file = picker.files?.[0];
		// Selecting the same file after removing it must fire change again.
		picker.value = '';
		if (file) view.changeFile(reply, file);
	};
	const count = (view: MailReply) => {
		const list = files(view);
		return list.length === 0
			? ''
			: list.length === 1
				? '1 attachment'
				: [list.length, 'attachments'].join(' ');
	};
	const fileRow = html<DraftFile, MailReply>`
			<li class="row attachment">
				<div>
					<bdi>${(file) => oneLine(file.name)}</bdi>
					<p class="meta">${(file) => sizeOf(file.size)} · ${(file) => oneLine(file.type)}</p>
					${when((file) => file.typeDiffers, html<DraftFile>`<p class="warning">The file type differs from its name or label.</p>`)}
				</div>
				<violet-button appearance="quiet" class="${() => (reply ? 'reply-remove-file' : 'draft-remove-file')}"
					:ariaLabel="${(file) => 'Remove '.concat(oneLine(file.name))}"
					?disabled="${(_, c) => disabled(c.parent)}"
					@click="${(file, c) => c.parent.changeFile(reply, file.sha256)}">Remove</violet-button>
			</li>
	`;
	return html<MailReply>`
			<div class="row">
					<input type="file" hidden class="${() => (reply ? 'reply-file' : 'draft-file')}" ?disabled="${(x) => disabled(x)}"
						@change="${(x, c) => pickFile(x, c.event)}">
					<violet-button appearance="secondary" class="attach-file" ?disabled="${(x) => disabled(x)}"
						@click="${(_, c) => (c.event.currentTarget as Element).parentElement?.querySelector('input')?.click()}">Attach file</violet-button>
					<span role="status" class="meta">${(x) => count(x)}</span>
			</div>
			${when(
				(x) => files(x).length > 0,
				html<MailReply>`
					<ul class="plain" aria-label="Attached files">${repeat(files, fileRow)}</ul>
			`
			)}
	`;
}

const draftRowTemplate = html<DraftRow, MailReply>`
	<li class="item draft-row">
		<violet-button
			class="open-draft"
			appearance="quiet"
			@click="${(d, c) => c.parent.go(`draft/${d.draft}`)}"
			>${(d) => d.subject}</violet-button
		>
		<p class="snippet" dir="auto">${(d) => d.to}</p>
		<p class="meta">${(d) => d.about}</p>
		${when((d) => !!d.note, html<DraftRow>`<p class="meta" role="status">${(d) => d.note}</p>`)}
		<div class="row">
			${when(
				(d) => !d.discarded,
				html<DraftRow, MailReply>`<violet-button
					class="discard-draft"
					appearance="secondary"
					aria-label="${(d) => `Discard draft ${d.draft}`}"
					:ariaLabel="${(d) => `Discard draft ${d.draft}`}"
					?disabled="${(d, c) => d.waiting || c.parent.draftsBusy}"
					@click="${(d, c) => c.parent.discardDraft(d.draft)}"
					>Discard</violet-button
				>`
			)}
			${when(
				(d) => d.discarded,
				html<DraftRow, MailReply>`<violet-button
					class="restore-draft"
					appearance="secondary"
					aria-label="${(d) => `Restore draft ${d.draft}`}"
					:ariaLabel="${(d) => `Restore draft ${d.draft}`}"
					?disabled="${(_, c) => c.parent.draftsBusy}"
					@click="${(d, c) => c.parent.restoreDraft(d.draft)}"
					>Restore</violet-button
				>`
			)}
		</div>
	</li>
`;

const recipientTemplate = html<RecipientLine>`
	<li data-new="${(r) => String(r.isNew)}">
		<span class="sender" dir="ltr">${(r) => `${r.field}: ${r.address}`}</span>
		<span class="${(r) => (r.isNew ? 'warning' : 'fact')}">${(r) => r.basis}</span>
	</li>
`;

const accountTemplate = html<SendingAccount>`
	<violet-option value="${(a) => String(a.account)}">${(a) => a.address}</violet-option>
`;

/** V8: the drafts, open and discarded. */
const draftListTemplate = html<MailReply>`
	<div class="row">
		<h2 id="drafts-title">Drafts</h2>
		<violet-button
			class="new-message"
			appearance="primary"
			?disabled="${(x) => x.draftsBusy}"
			@click="${(x) => x.newMessage()}"
			>New message</violet-button
		>
	</div>
	${when((x) => !!x.draftOutcome, html<MailReply>`<p class="meta" role="status">${(x) => x.draftOutcome}</p>`)}
	<p class="label">Each draft's subject and recipients, as written</p>
	${when(
		(x) => x.draftRows.length === 0 && !x.draftsLoading,
		html<MailReply>`<violet-empty-state heading="No open drafts"></violet-empty-state>`
	)}
	<ol class="items drafts">
		${repeat((x) => x.draftRows, draftRowTemplate)}
	</ol>
	${when(
		(x) => x.draftsMore,
		html<MailReply>`<violet-button
			class="more"
			appearance="secondary"
			?disabled="${(x) => x.draftsLoading}"
			@click="${(x) => x.moreDrafts(false)}"
			>Show more</violet-button
		>`
	)}
	<h3 id="discarded-title">Discarded, each kept 30 days</h3>
	${when(
		(x) => x.discardedRows.length === 0 && !x.draftsLoading,
		html<MailReply>`<violet-empty-state heading="No discarded drafts"></violet-empty-state>`
	)}
	<ol class="items discarded" aria-labelledby="discarded-title">
		${repeat((x) => x.discardedRows, draftRowTemplate)}
	</ol>
	${when(
		(x) => x.discardedMore,
		html<MailReply>`<violet-button
			class="more"
			appearance="secondary"
			?disabled="${(x) => x.draftsLoading}"
			@click="${(x) => x.moreDrafts(true)}"
			>Show more</violet-button
		>`
	)}
`;

/** V8: one draft, or a new message before its first save. */
const draftEditorTemplate = html<MailReply>`
	<violet-button class="back-to-drafts" appearance="quiet" @click="${(x) => x.go('drafts')}"
		>All drafts</violet-button
	>
	<h2 id="drafts-title">${(x) => x.draftTitle}</h2>
	${when(
		(x) => x.draftsMode === 'new' && x.draftAccounts.length > 1,
		html<MailReply>`<violet-select
			class="from-account"
			label="Send from"
			required
			?disabled="${(x) => !x.draftEditable}"
			@change="${(x, c) => x.chooseDraftAccount(chosenOf(c.event))}"
			>${repeat((x) => x.draftAccounts, accountTemplate)}</violet-select
		>`
	)}
	${when((x) => !!x.draftFrom, html<MailReply>`<p class="meta">${(x) => x.draftFrom}</p>`)}
	<violet-text-field
		class="draft-to"
		?readonly="${(x) => !x.draftEditable}"
		label="To"
		supporting-text="Addresses, separated by commas"
		autocomplete="off"
		:value="${(x) => x.draftTo}"
		@input="${(x, c) => x.typeDraft('to', typedValue(c.event))}"
	></violet-text-field>
	<violet-text-field
		class="draft-cc"
		?readonly="${(x) => !x.draftEditable}"
		label="Cc"
		autocomplete="off"
		:value="${(x) => x.draftCc}"
		@input="${(x, c) => x.typeDraft('cc', typedValue(c.event))}"
	></violet-text-field>
	<violet-text-field
		class="draft-bcc"
		?readonly="${(x) => !x.draftEditable}"
		label="Bcc"
		supporting-text="The others do not see these"
		autocomplete="off"
		:value="${(x) => x.draftBcc}"
		@input="${(x, c) => x.typeDraft('bcc', typedValue(c.event))}"
	></violet-text-field>
	<violet-text-field
		class="draft-subject"
		?readonly="${(x) => !x.draftEditable}"
		label="Subject"
		autocomplete="off"
		:value="${(x) => x.draftSubject}"
		@input="${(x, c) => x.typeDraft('subject', typedValue(c.event))}"
	></violet-text-field>
	<violet-text-area
		class="draft-body"
		?readonly="${(x) => !x.draftEditable}"
		label="Message"
		rows="10"
		:value="${(x) => x.draftBody}"
		@input="${(x, c) => x.typeDraft('body', typedValue(c.event))}"
	></violet-text-area>
	${attachmentsTemplate(false)}
	${when(
		(x) => x.draftRecipients.length > 0,
		html<MailReply>`<p class="label">Who it goes to, as saved, and why Mail lets it go to each: a new address is marked</p>
			<ul class="plain recipients">
				${repeat((x) => x.draftRecipients, recipientTemplate)}
			</ul>`
	)}
	${when((x) => !!x.draftReplyTo, html<MailReply>`<p class="warning">${(x) => x.draftReplyTo}</p>`)}
	${statusTemplate((x) => x.draftSaveLine)}
	${when((x) => !!x.draftCeiling, html<MailReply>`<p class="warning" role="status">${(x) => x.draftCeiling}</p>`)}
	${when((x) => !!x.draftOutcome, html<MailReply>`<p class="meta" role="status">${(x) => x.draftOutcome}</p>`)}
	<div class="row" role="group" aria-label="Draft actions">
		<violet-button
			class="draft-save"
			appearance="secondary"
			?disabled="${(x) => !x.draftEditable}"
			@click="${(x) => x.saveDraft()}"
			>Save draft</violet-button
		>
		<violet-button
			class="draft-send"
			appearance="primary"
			?disabled="${(x) => !x.draftEditable}"
			@click="${(x) => x.sendDraft()}"
			>Send</violet-button
		>
		${when(
			(x) => x.draftsMode === 'draft' && x.draftState === 'open',
			html<MailReply>`<violet-button
				class="draft-discard"
				appearance="quiet"
				?disabled="${(x) => !x.draftEditable}"
				@click="${(x) => x.discardOpenDraft()}"
				>Discard</violet-button
			>`
		)}
		${when(
			(x) => x.draftState === 'discarded',
			html<MailReply>`<violet-button
				class="draft-restore"
				appearance="secondary"
				?disabled="${(x) => x.draftsBusy}"
				@click="${(x) => x.restoreOpenDraft()}"
				>Restore</violet-button
			>`
		)}
		${when(
			(x) => x.draftState === 'unknown',
			html<MailReply>`<violet-button class="open-inbox" appearance="secondary" @click="${(x) => x.go('inbox')}"
				>Settle it on the Inbox page</violet-button
			>`
		)}
	</div>
`;

/** V8: Drafts. */
export const draftsTemplate = html<MailReply>`
	<section
		class="drafts-view"
		aria-labelledby="drafts-title"
		aria-busy="${(x) => String(x.draftsLoading || x.draftsBusy)}"
	>
		${when((x) => x.draftsMode === 'list', draftListTemplate)}
		${when((x) => x.draftsMode !== 'list', draftEditorTemplate)}
	</section>
`;

const unknownTemplate = html<UnknownSendRow, MailReply>`
	<li class="item unknown-send">
		<p class="sender">${(u) => u.title}</p>
		<p class="meta">${(u) => u.about}</p>
		<p class="fact">${(u) => u.caution}</p>
		${when((u) => !!u.note, html<UnknownSendRow>`<p class="danger" role="status">${(u) => u.note}</p>`)}
		<div class="row">
			<violet-button
				class="settle-went"
				appearance="secondary"
				aria-label="${(u) => `It went: ${u.title}`}"
				:ariaLabel="${(u) => `It went: ${u.title}`}"
				?disabled="${(u, c) => u.acting || u.unconfirmed || c.parent.unknownBusy}"
				@click="${(u, c) => c.parent.settleSend(u.outbound, true)}"
				>It went</violet-button
			>
			<violet-button
				class="settle-not"
				appearance="secondary"
				aria-label="${(u) => `It did not go: ${u.title}`}"
				:ariaLabel="${(u) => `It did not go: ${u.title}`}"
				?disabled="${(u, c) => u.acting || u.unconfirmed || c.parent.unknownBusy}"
				@click="${(u, c) => c.parent.settleSend(u.outbound, false)}"
				>It did not go</violet-button
			>
			${when(
				(u) => u.draft !== null,
				html<UnknownSendRow, MailReply>`<violet-button
					class="open-draft"
					appearance="quiet"
					aria-label="${(u) => `See draft ${u.draft}`}"
					:ariaLabel="${(u) => `See draft ${u.draft}`}"
					@click="${(u, c) => c.parent.go(`draft/${u.draft}`)}"
					>See the draft</violet-button
				>`
			)}
		</div>
	</li>
`;

/** V1: each send whose outcome is not known, to settle (job 10, E7). */
export const settlingTemplate = html<MailReply>`
	${when(
		(x) => x.unknownRows.length > 0 || !!x.unknownOutcome,
		html<MailReply>`<section class="unknown-sends" aria-labelledby="unknown-title">
			<h3 id="unknown-title">Sends whose outcome is not known</h3>
			${when((x) => !!x.unknownOutcome, html<MailReply>`<p class="meta" role="status">${(x) => x.unknownOutcome}</p>`)}
			${when((x) => !!x.unknownMore, html<MailReply>`<p class="meta">${(x) => x.unknownMore}</p>`)}
			<ol class="items">
				${repeat((x) => x.unknownRows, unknownTemplate)}
			</ol>
		</section>`
	)}
`;

/**
 * V2, V8 and V9: the one question before another thread, draft or reply set opens over writing not saved (#4338). Focus
 * moves to Keep editing, the choice that loses nothing, and Escape keeps editing too; its words name only item numbers.
 * While Mail still saves or sends the writing, it says the open waits and offers no Discard.
 */
/**
 * The question as rendered around the Discard pressed, its text, Discard's own label and the request it was asked for, so
 * Discard acts only on what the person read (#4338, findings 73 and 83).
 */
function rendered(event: Event): { text: string; discard: string; request: string | undefined } {
	const button = event.currentTarget as HTMLElement;
	const text = button.closest('.unsaved')?.querySelector('#unsaved-text')?.textContent ?? '';
	return { text, discard: button.textContent?.trim() ?? '', request: button.dataset.request };
}

/** Each element's Discard, and what it was made for: its request, the loss its question describes and its label. */
const discards = new WeakMap<MailReply, { key: string; button: ViewTemplate<MailReply> }>();

/**
 * Discard, as a button made anew whenever its request or the loss described changes, never one relabelled: a press begun
 * on one question cannot end as a click on the next, as when a shell route changes the open between press and release
 * (#4338, finding 98). Null while no Discard is offered.
 */
function discardOf(x: MailReply): ViewTemplate<MailReply> | null {
	const asked = x.unsaved;
	if (!asked?.discard) return null;
	const key = JSON.stringify([asked.request ?? '', asked.text, asked.discard]);
	const made = discards.get(x);
	if (made?.key === key) return made.button;
	// A Discard replaced while it held focus would leave focus on the page, where Escape no longer keeps editing: focus
	// moves to Keep editing, the choice that loses nothing (review pass 14, finding 100).
	if (made && x.shadowRoot?.activeElement?.closest('.discard-writing'))
		void Updates.next().then(() =>
			(x.shadowRoot?.querySelector('.keep-editing') as HTMLElement | null)?.focus()
		);
	const button = html<MailReply>`<violet-button
		class="discard-writing"
		appearance="danger"
		data-request="${(y) => y.unsaved?.request ?? ''}"
		@click="${(y, c) => y.guard.discard(rendered(c.event))}"
		>${(y) => y.unsaved?.discard}</violet-button
	>`;
	discards.set(x, { key, button });
	return button;
}

export const unsavedTemplate = html<MailReply>`
	<section
		class="unsaved"
		role="alertdialog"
		aria-labelledby="unsaved-title"
		aria-describedby="unsaved-text"
		@keydown="${(x, c) => x.guard.key(c.event as KeyboardEvent)}"
	>
		<h2 id="unsaved-title">${(x) => x.unsaved?.title}</h2>
		<p id="unsaved-text">${(x) => x.unsaved?.text}</p>
		<div class="row">
			<violet-button class="keep-editing" appearance="secondary" @click="${(x) => x.guard.keep()}"
				>Keep editing</violet-button
			>
			${(x) => discardOf(x)}
		</div>
	</section>
`;

/** V2: snooze the thread until a day the person picks, or end its snooze. */
export const snoozeTemplate = html<MailReply>`
	<div class="row snooze" role="group" aria-label="Snooze this thread">
		<violet-text-field
			class="snooze-day"
			type="date"
			label="Snooze until"
			supporting-text="It comes back at 8 in the morning that day, or when someone writes in it"
			min="${(x) => x.snoozeMin}"
			max="${(x) => x.snoozeMax}"
			:value="${(x) => x.snoozeDay}"
			@input="${(x, c) => x.typeSnoozeDay(typedValue(c.event))}"
		></violet-text-field>
		<violet-button
			class="snooze-thread"
			appearance="secondary"
			?disabled="${(x) => x.snoozeBusy}"
			@click="${(x) => x.snoozeThread()}"
			>Snooze</violet-button
		>
		<violet-button
			class="end-snooze"
			appearance="quiet"
			?disabled="${(x) => x.snoozeBusy}"
			@click="${(x) => x.endSnooze()}"
			>Bring it back now</violet-button
		>
	</div>
	${when((x) => !!x.snoozeNote, html<MailReply>`<p class="meta" role="status">${(x) => x.snoozeNote}</p>`)}
`;
