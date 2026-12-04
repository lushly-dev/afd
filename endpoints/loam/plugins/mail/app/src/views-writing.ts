/**
 * @fileoverview F7i's templates (the app's amendment, section 4): V8, Drafts (the list, open and discarded with when
 * each goes, and one draft or a new message with each recipient's basis, `new` marked), V1's sends of unknown outcome
 * with "It went" and "It did not go", and V2's snooze. Every value from a draft or from mail is bound as text, under
 * a label that says where it came from, apart from the engine's facts in the app's words (section 6).
 */

import { html, repeat, when } from '@lushly-dev/fast-element';
import type { DraftRow, RecipientLine, SendingAccount } from './drafts.js';
import type { MailReply } from './elements.js';
import type { UnknownSendRow } from './outbound.js';
import { chosenOf, typedValue } from './views-parts.js';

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
	${when(
		(x) => x.draftRecipients.length > 0,
		html<MailReply>`<p class="label">Who it goes to, as saved, and why Mail lets it go to each: a new address is marked</p>
			<ul class="plain recipients">
				${repeat((x) => x.draftRecipients, recipientTemplate)}
			</ul>`
	)}
	${when((x) => !!x.draftReplyTo, html<MailReply>`<p class="warning">${(x) => x.draftReplyTo}</p>`)}
	<p class="meta">${(x) => x.draftSaveLine}</p>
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
