/**
 * @fileoverview The main surface's templates and styles: navigation, V1 (home and lists), V2 (a thread, read and
 * replied to), V3 (search), V6 (waiting for you), V7 (one operation), and the changes of 4.1 with the last action's
 * outcome, Undo and Approve; V4's and V5's templates are `views-screening.ts` and `views-stories.ts`, F7i's V8, V1's
 * sends of unknown outcome and V2's snooze `views-writing.ts`, F7k's V9 `views-replysets.ts`, and the parts
 * several views share `views-parts.ts`. Every value from mail is bound as text, which FAST sets as a text node and never parses
 * as markup; none is bound to an attribute, so no `href`, `src` or `style` carries content (the app's amendment,
 * section 6). What came from mail sits under a label that says so, apart from the engine's facts in the app's words.
 */

import { css, html, repeat, when } from '@lushly-dev/fast-element';
import type { Outcome, Waiting } from './changes.js';
import type { MailReply } from './elements.js';
import type { MailboxItem, ThreadRow } from './lists.js';
import { type FileShown, isFramed, type MessageView, type RecordShown } from './reading.js';
import type { HitRow } from './search.js';
import type { ShownLink } from './text.js';
import {
	actionsTemplate,
	checkedOf,
	choiceTemplate,
	hostOf,
	textLine,
	typedValue,
} from './views-parts.js';
import { answeringTemplate, replySetsTemplate } from './views-replysets.js';
import { screeningTemplate } from './views-screening.js';
import { storyTemplate as openStoryTemplate, storiesTemplate } from './views-stories.js';
import {
	attachmentsTemplate,
	draftsTemplate,
	settlingTemplate,
	snoozeTemplate,
	statusTemplate,
	unsavedTemplate,
} from './views-writing.js';
import type { WaitingProposal, WaitingStory, WaitingSuggestion } from './waiting.js';

const mailboxTemplate = html<MailboxItem, MailReply>`
	<li>
		<violet-button
			class="nav-mailbox"
			appearance="quiet"
			aria-pressed="${(m, c) => String(c.parent.isMailbox(m.mailbox))}"
			@click="${(m, c) => c.parent.go(`mailbox/${m.mailbox}`)}"
			>${(m) => m.name}</violet-button
		>
	</li>
`;

const rowTemplate = html<ThreadRow, MailReply>`
	<li class="item" data-unread="${(r) => String(r.unread)}">
		<violet-checkbox
			class="choose"
			?disabled="${(_, c) => c.parent.changing}"
			?checked="${(r, c) => c.parent.isChosen(`t${r.thread}:${r.account}`)}"
			@change="${(r, c) => c.parent.chooseThread(r, checkedOf(c.event))}"
			>Choose</violet-checkbox
		>
		<violet-button
			class="open-thread"
			appearance="quiet"
			@click="${(r, c) => c.parent.go(`thread/${r.thread}`)}"
			>${(r) => r.subject}</violet-button
		>
		<p class="sender" dir="auto">${(r) => r.lastSender}</p>
		<p class="snippet" dir="auto">${(r) => r.snippet}</p>
		<p class="meta">
			${(r) => [r.when, r.unread ? 'Unread' : '', r.count, r.snoozed].filter(Boolean).join(' · ')}
		</p>
	</li>
`;

const hitTemplate = html<HitRow, MailReply>`
	<li class="item">
		<violet-checkbox
			class="choose"
			aria-label="${(h) => `Choose message ${h.message}`}"
			?disabled="${(_, c) => c.parent.changing}"
			?checked="${(h, c) => c.parent.isChosen(`m${h.message}`)}"
			@change="${(h, c) => c.parent.chooseHit(h, checkedOf(c.event))}"
			>Choose</violet-checkbox
		>
		<violet-button
			class="open-thread"
			appearance="quiet"
			@click="${(h, c) => c.parent.go(`thread/${h.thread}`)}"
			>${(h) => h.subject}</violet-button
		>
		<p class="sender" dir="auto">${(h) => h.sender}</p>
		<p class="snippet" dir="auto">${(h) => h.snippet}</p>
		<p class="meta">${(h) => h.when}</p>
	</li>
`;

const outcomeTemplate = html<Outcome, MailReply>`
	<li data-tone="${(o) => o.tone}">
		<span>${(o) => o.text}</span>
		${when(
			(o) => o.operation !== null,
			html<Outcome, MailReply>`<violet-button
				class="see-operation"
				appearance="quiet"
				@click="${(o, c) => c.parent.go(`operation/${o.operation}`)}"
				>See this change</violet-button
			>`
		)}
		${when(
			(o) => o.offer === 'waiting',
			html<Outcome, MailReply>`<violet-button
				class="open-waiting"
				appearance="quiet"
				@click="${(_, c) => c.parent.go('waiting')}"
				>Open Waiting for you</violet-button
			>`
		)}
	</li>
`;

const waitingTemplate = html<Waiting, MailReply>`
	<li class="waiting">
		<p>${(w) => w.text}</p>
		<p class="meta" role="status">${(w) => w.note}</p>
		<div class="row">
			<violet-button
				class="approve"
				appearance="primary"
				aria-label="${(w) => `Approve change ${w.operation}`}"
				:ariaLabel="${(w) => `Approve change ${w.operation}`}"
				?disabled="${(w, c) => w.asking || c.parent.changing || c.parent.waitingBusy}"
				@click="${(w, c) => c.parent.approve(w.operation)}"
				>Approve</violet-button
			>
			<violet-button
				class="dismiss"
				appearance="secondary"
				aria-label="${(w) => `Dismiss change ${w.operation}`}"
				:ariaLabel="${(w) => `Dismiss change ${w.operation}`}"
				?disabled="${(w, c) => w.asking || c.parent.changing || c.parent.waitingBusy}"
				@click="${(w, c) => c.parent.dismissWaiting(w.operation)}"
				>Dismiss</violet-button
			>
			<violet-button
				class="see-operation"
				appearance="quiet"
				@click="${(w, c) => c.parent.go(`operation/${w.operation}`)}"
				>See this change</violet-button
			>
		</div>
	</li>
`;

/** The last action's outcome, its Undo, and what it made wait for approval (4.1, section 7). */
const changesTemplate = html<MailReply>`
	<section class="changes" aria-labelledby="changes-title" aria-busy="${(x) => String(x.changing || x.waitingBusy)}">
		<h2 id="changes-title">Your last change</h2>
		<ul class="lines outcomes">
			${repeat((x) => x.outcomes, outcomeTemplate)}
		</ul>
		${when(
			(x) => x.canUndo,
			html<MailReply>`<violet-button
				class="undo"
				appearance="secondary"
				?disabled="${(x) => x.changing || x.waitingBusy}"
				@click="${(x) => x.undo()}"
				>Undo</violet-button
			>`
		)}
		${when(
			(x) => x.waiting.length > 0,
			html<MailReply>`
				<p class="label">Over what an agent, Loam included, may change alone: approve it here, then confirm in Loam</p>
				<ul class="plain">
					${repeat((x) => x.waiting, waitingTemplate)}
				</ul>
			`
		)}
	</section>
`;

const operationTemplate = html<MailReply>`
	<section class="operation" aria-labelledby="operation-title" aria-busy="${(x) => String(x.opBusy)}">
		<h2 id="operation-title">${(x) => x.operationTitle}</h2>
		<ul class="lines">
			${repeat((x) => x.opLines, textLine)}
		</ul>
		${when(
			(x) => x.opAction !== 'none',
			html<MailReply>`<violet-button
				class="operation-action"
				appearance="${(x) => (x.opAction === 'approve' ? 'primary' : 'secondary')}"
				?disabled="${(x) => x.opBusy || x.changing}"
				@click="${(x) => x.actOnOperation()}"
				>${(x) => x.opActionText}</violet-button
			>`
		)}
		${when(
			(x) => x.opUndoWaits,
			html<MailReply>`<violet-button
				class="open-waiting"
				appearance="secondary"
				@click="${(x) => x.go('waiting')}"
				>Open Waiting for you</violet-button
			>`
		)}
		<p class="meta" role="status">${(x) => x.opNote}</p>
	</section>
`;

const proposalTemplate = html<WaitingProposal, MailReply>`
	<li class="proposal">
		<p class="sender">${(p) => p.title}</p>
		<p class="meta">${(p) => p.proposer}</p>
		${when(
			(p) => !!p.query,
			html<WaitingProposal>`
				<p class="label">From the proposer's query (content)</p>
				<p class="snippet" dir="auto">${(p) => p.query}</p>
			`
		)}
		${when(
			(p) => p.accounts.length > 0,
			html<WaitingProposal>`
				<ul class="lines meta">
					${repeat((p) => p.accounts, textLine)}
				</ul>
			`
		)}
		${when(
			(p) => p.mailboxes.length > 0,
			html<WaitingProposal>`
				<p class="label">Mailboxes touched, named as your provider names them</p>
				<ul class="lines meta">
					${repeat((p) => p.mailboxes, textLine)}
				</ul>
			`
		)}
		${when(
			(p) => p.destinations.length > 0,
			html<WaitingProposal>`
				<ul class="lines meta">
					${repeat((p) => p.destinations, textLine)}
				</ul>
			`
		)}
		${when((p) => !!p.classes, html<WaitingProposal>`<p class="meta">By class: ${(p) => p.classes}</p>`)}
		${when((p) => !!p.knownLine, html<WaitingProposal>`<p class="fact">${(p) => p.knownLine}</p>`)}
		${when(
			(p) => !!p.unreturnedLine,
			html<WaitingProposal>`<p class="meta">${(p) => p.unreturnedLine}</p>`
		)}
		${when(
			(p) => !!p.note,
			html<WaitingProposal>`<p class="meta" role="status">${(p) => p.note}</p>`
		)}
		<div class="row">
			<violet-button
				class="proposal-approve"
				appearance="primary"
				aria-label="${(p) => `Approve proposed change ${p.operation}`}"
				:ariaLabel="${(p) => `Approve proposed change ${p.operation}`}"
				?disabled="${(p, c) => !p.approvable || p.acting || !!p.notification || c.parent.waitingBusy || c.parent.changing}"
				@click="${(p, c) => c.parent.approveProposal(p.operation)}"
				>Approve</violet-button
			>
			<violet-button
				class="proposal-dismiss"
				appearance="secondary"
				aria-label="${(p) => `Dismiss proposed change ${p.operation}`}"
				:ariaLabel="${(p) => `Dismiss proposed change ${p.operation}`}"
				?disabled="${(p, c) => p.acting || c.parent.waitingBusy || c.parent.changing}"
				@click="${(p, c) => c.parent.dismissProposal(p.operation)}"
				>Dismiss</violet-button
			>
			<violet-button
				class="see-operation"
				appearance="quiet"
				@click="${(p, c) => c.parent.go(`operation/${p.operation}`)}"
				>See this change</violet-button
			>
		</div>
	</li>
`;

const suggestionTemplate = html<WaitingSuggestion, MailReply>`
	<li class="suggestion">
		<p class="label">Sender, from mail</p>
		<p class="sender" dir="auto">${(s) => s.senderLine}</p>
		<p class="fact">${(s) => s.decision}</p>
		<p class="meta">${(s) => s.proposer}</p>
		${when((s) => !!s.facts, html<WaitingSuggestion>`<p class="meta">${(s) => s.facts}</p>`)}
		${when(
			(s) => s.preview.length > 0,
			html<WaitingSuggestion>`<p class="label">What Loam asks you to confirm: the sender as its mail names it, then what changes</p>
				<ul class="lines suggestion-preview">
					${repeat((s) => s.preview, textLine)}
				</ul>`
		)}
		${when(
			(s) => !!s.note,
			html<WaitingSuggestion>`<p class="meta" role="status">${(s) => s.note}</p>`
		)}
		<div class="row">
			${when(
				(s) => s.canAccept,
				html<WaitingSuggestion, MailReply>`<violet-button
					class="suggestion-accept"
					appearance="primary"
					aria-label="${(s) => `Accept sender suggestion ${s.suggestion}`}"
					:ariaLabel="${(s) => `Accept sender suggestion ${s.suggestion}`}"
					?disabled="${(s, c) => s.acting || !!s.notification || c.parent.waitingBusy || c.parent.changing}"
					@click="${(s, c) => c.parent.acceptSuggestion(s.suggestion)}"
					>Accept</violet-button
				>`
			)}
			<violet-button
				class="suggestion-dismiss"
				appearance="secondary"
				aria-label="${(s) => `Dismiss sender suggestion ${s.suggestion}`}"
				:ariaLabel="${(s) => `Dismiss sender suggestion ${s.suggestion}`}"
				?disabled="${(s, c) => s.acting || c.parent.waitingBusy || c.parent.changing}"
				@click="${(s, c) => c.parent.dismissSuggestion(s.suggestion)}"
				>Dismiss</violet-button
			>
		</div>
	</li>
`;

const storyTemplate = html<WaitingStory, MailReply>`
	<li class="proposed-story">
		<p class="label">Proposed story title, from mail</p>
		<p class="sender" dir="auto">${(s) => s.title}</p>
		<p class="fact">${(s) => s.about}</p>
		${when((s) => !!s.note, html<WaitingStory>`<p class="meta" role="status">${(s) => s.note}</p>`)}
		<div class="row">
			<violet-button
				class="story-dismiss"
				appearance="secondary"
				aria-label="${(s) => `Dismiss proposed story ${s.story}`}"
				:ariaLabel="${(s) => `Dismiss proposed story ${s.story}`}"
				?disabled="${(s, c) => s.acting || c.parent.waitingBusy || c.parent.changing}"
				@click="${(s, c) => c.parent.dismissStory(s.story)}"
				>Dismiss</violet-button
			>
		</div>
	</li>
`;

/** V6: Waiting for you (proposals, sender suggestions, proposed stories). */
const queueTemplate = html<MailReply>`
	<section class="queue" aria-labelledby="waiting-title" aria-busy="${(x) => String(x.waitingLoading)}">
		<h2 id="waiting-title">Waiting for you</h2>
		${when(
			(x) => !!x.waitingOutcome,
			html<MailReply>`<p class="meta" role="status">${(x) => x.waitingOutcome}</p>`
		)}
		<section class="queue-group" aria-labelledby="proposals-title">
			<h3 id="proposals-title">Proposed changes</h3>
			${when(
				(x) => x.proposals.length === 0 && !x.waitingLoading,
				html<MailReply>`<violet-empty-state heading="No proposed changes waiting"></violet-empty-state>`
			)}
			<ol class="items proposals">
				${repeat((x) => x.proposals, proposalTemplate)}
			</ol>
		</section>
		<section class="queue-group" aria-labelledby="suggestions-title">
			<h3 id="suggestions-title">Sender suggestions</h3>
			${when(
				(x) => x.suggestions.length === 0 && !x.waitingLoading,
				html<MailReply>`<violet-empty-state heading="No sender suggestions waiting"></violet-empty-state>`
			)}
			<ol class="items suggestions">
				${repeat((x) => x.suggestions, suggestionTemplate)}
			</ol>
		</section>
		<section class="queue-group" aria-labelledby="stories-title">
			<h3 id="stories-title">Proposed stories</h3>
			${when(
				(x) => !!x.waitingStoriesNote,
				html<MailReply>`<p class="meta" role="status">${(x) => x.waitingStoriesNote}</p>`
			)}
			${when(
				(x) => x.proposedStories.length === 0 && !x.waitingLoading,
				html<MailReply>`<violet-empty-state heading="No proposed stories"></violet-empty-state>`
			)}
			<ol class="items stories">
				${repeat((x) => x.proposedStories, storyTemplate)}
			</ol>
		</section>
	</section>
`;

const listsTemplate = html<MailReply>`
	<section class="status" aria-labelledby="status-title">
		<div class="row">
			<h2 id="status-title">What needs you</h2>
			${when(
				(x) => x.waitingCount > 0,
				html<MailReply>`<violet-button
					class="open-waiting"
					appearance="secondary"
					@click="${(x) => x.go('waiting')}"
					>Open Waiting for you (${(x) => x.waitingCount})</violet-button
				>`
			)}
		</div>
		<ul class="lines">
			${repeat((x) => x.summary, textLine)}
		</ul>
		<ul class="lines meta">
			${repeat((x) => x.limits, textLine)}
		</ul>
		${settlingTemplate}
	</section>
	<nav class="mailboxes" aria-label="Mailboxes">
		<p class="label">Your mailboxes, named as your provider names them</p>
		<ul class="plain">
			${repeat((x) => x.mailboxes, mailboxTemplate)}
		</ul>
	</nav>
	<section class="list" aria-labelledby="list-title" aria-busy="${(x) => String(x.listLoading)}">
		<div class="row">
			<h2 id="list-title" dir="auto">${(x) => x.listTitle}</h2>
			${when(
				(x) => x.view.view === 'mailbox',
				html<MailReply>`<violet-button
					class="snoozed"
					appearance="secondary"
					aria-pressed="${(x) => String(x.view.view === 'mailbox' && x.view.snoozed)}"
					@click="${(x) => x.toggleSnoozed()}"
					>Snoozed</violet-button
				>`
			)}
		</div>
		<p class="label">From mail, as received: each thread's subject, last sender and text</p>
		${choiceTemplate}
		${when(
			(x) => x.rows.length === 0 && !x.listLoading,
			html<MailReply>`<violet-empty-state heading="No threads here"></violet-empty-state>`
		)}
		<ol class="items">
			${repeat((x) => x.rows, rowTemplate)}
		</ol>
		${when(
			(x) => x.listMore,
			html<MailReply>`<violet-button
				class="more"
				appearance="secondary"
				?disabled="${(x) => x.listLoading}"
				@click="${(x) => x.nextPage()}"
				>Show more</violet-button
			>`
		)}
	</section>
`;

const searchTemplate = html<MailReply>`
	<section class="search" aria-labelledby="search-title" aria-busy="${(x) => String(x.searchLoading)}">
		<h2 id="search-title">Search all your mail</h2>
		<div class="row" role="search">
			<violet-text-field
				class="query"
				label="Words to find"
				autocomplete="off"
				:value="${(x) => x.query}"
				@input="${(x, c) => x.typeQuery(typedValue(c.event))}"
				@change="${(x) => x.runSearch()}"
			></violet-text-field>
			<violet-button
				class="run-search"
				appearance="primary"
				?disabled="${(x) => x.searchLoading}"
				@click="${(x) => x.runSearch()}"
				>Search</violet-button
			>
		</div>
		${when(
			(x) => x.hits.length > 0,
			html<MailReply>`<p class="label">From mail, as received: each message's subject, sender and text</p>
				${choiceTemplate}
				${answeringTemplate}`
		)}
		<ol class="items">
			${repeat((x) => x.hits, hitTemplate)}
		</ol>
		${when(
			(x) => x.searchMore,
			html<MailReply>`<violet-button
				class="more"
				appearance="secondary"
				?disabled="${(x) => x.searchLoading}"
				@click="${(x) => x.nextHits()}"
				>Show more</violet-button
			>`
		)}
	</section>
`;

const linkTemplate = html<ShownLink>`
	<li>
		<p class="target" dir="ltr">${(l) => l.target}</p>
		<p class="meta">${(l) => l.host}</p>
		${when((l) => !!l.mark, html<ShownLink>`<p class="warning">${(l) => l.mark}</p>`)}
	</li>
`;

const recordTemplate = html<RecordShown, MessageView>`
	<li class="record">
		<p class="fact">${(r) => r.about}</p>
		<p class="label">Its fields and the passages it rests on, from mail</p>
		<ul class="plain">
			${repeat((r) => r.fields, html<string>`<li dir="auto">${(f) => f}</li>`)}
		</ul>
		<ul class="plain passages">
			${repeat((r) => r.passages, html<string>`<li dir="auto">${(p) => p}</li>`)}
		</ul>
		<div class="row">
			<violet-button
				class="withdraw-record"
				appearance="quiet"
				aria-label="${(r) => `Remove record ${r.record}`}"
				:ariaLabel="${(r) => `Remove record ${r.record}`}"
				?disabled="${(r) => r.withdrawing}"
				@click="${(r, c) => hostOf(c)?.withdrawRecord(r.record)}"
				>Remove</violet-button
			>
		</div>
		${when((r) => !!r.note, html<RecordShown>`<p class="danger" role="status">${(r) => r.note}</p>`)}
	</li>
`;

const fileTemplate = html<FileShown, MessageView>`
	<li class="file">
		<span dir="auto">${(f) => f.line}</span>
		${when(
			(_, c) => !!hostOf(c)?.savesFiles,
			// One button for both, so the keyboard's place on it stays. Pressed again as Loam asks, it does nothing.
			html<FileShown, MessageView>`<violet-button
				class="save-file"
				appearance="secondary"
				:ariaLabel="${(f) => `${f.saving === 'reading' ? 'Stop saving' : 'Save'} ${f.label}`}"
				@click="${(f, c) =>
					f.saving === 'reading'
						? hostOf(c)?.stopSaving(c.parent.message, f.place)
						: hostOf(c)?.saveFile(c.parent.message, f.place)}"
				>${(f) => (f.saving === 'reading' ? 'Stop' : 'Save')}</violet-button
			>`
		)}
		<span class="${(f) => (f.failed ? 'danger' : 'meta')}" role="status">${(f) => f.note}</span>
	</li>
`;

const openedTemplate = html<MessageView, MailReply>`
	<p class="meta">To: ${(m) => m.opened?.to ?? ''}</p>
	${when((m) => !!m.opened?.cc, html<MessageView>`<p class="meta">Cc: ${(m) => m.opened?.cc ?? ''}</p>`)}
	${when(
		(m) => !!m.opened?.replyTo,
		html<MessageView>`<p class="meta">Replies go to: ${(m) => m.opened?.replyTo ?? ''}</p>`
	)}
	${when(
		isFramed,
		html<MessageView, MailReply>`
			<loam-content-frame
				class="message-frame"
				heading="${(m) => `Message from ${m.from}`}"
				:html="${(m) => m.opened?.html ?? ''}"
				@loam-content-unavailable="${(m, c) => c.parent.unframed(m.message)}"
			></loam-content-frame>
			${repeat((m) => m.opened?.htmlNotes ?? [], html<string>`<p class="meta">${(n) => n}</p>`)}
		`
	)}
	${when((m) => !isFramed(m), html<MessageView>`<p class="message-body" dir="auto">${(m) => m.opened?.text ?? ''}</p>`)}
	${repeat((m) => m.opened?.notes ?? [], html<string>`<p class="meta">${(n) => n}</p>`)}
	${when(
		(m) => !!m.opened?.more && !isFramed(m),
		html<MessageView, MailReply>`<violet-button
			class="read-more"
			appearance="secondary"
			@click="${(m, c) => c.parent.readMessage(m.message, true)}"
			>Read on</violet-button
		>`
	)}
	${when(
		(m) => !!m.opened?.html,
		html<MessageView, MailReply>`<violet-button
			class="as-text"
			appearance="quiet"
			@click="${(m, c) => c.parent.showAsText(m.message, isFramed(m))}"
			>${(m) => (isFramed(m) ? 'Show as text' : 'Show with its formatting')}</violet-button
		>`
	)}
	${when(
		(m) => (m.opened?.links.length ?? 0) > 0,
		html<MessageView>`
			<p class="label">Its links, which this app does not open: where each goes</p>
			<ul class="plain links">
				${repeat((m) => m.opened?.links ?? [], linkTemplate)}
			</ul>
			${when(
				(m) => (m.opened?.linksLeftOut ?? 0) > 0,
				html<MessageView>`<p class="meta">${(m) => `${m.opened?.linksLeftOut} more links not listed`}</p>`
			)}
		`
	)}
	${when(
		(m) => (m.opened?.files.length ?? 0) > 0,
		html<MessageView, MailReply>`
			<p class="label">
				${(_, c) =>
					c.parent.savesFiles
						? 'Its files, as its sender named them: save one only if you expected it'
						: 'Its files, by name: open them at the terminal'}
			</p>
			<ul class="plain">
				${repeat((m) => m.opened?.files ?? [], fileTemplate)}
			</ul>
		`
	)}
`;

const messageTemplate = html<MessageView, MailReply>`
	<li class="message" aria-busy="${(m) => String(m.reading)}">
		<p class="sender" dir="auto">${(m) => m.from}</p>
		<p class="meta">${(m) => m.when}</p>
		<ul class="plain facts">
			${repeat((m) => m.facts, html<string>`<li class="fact">${(f) => f}</li>`)}
		</ul>
		<p class="message-subject" dir="auto">${(m) => m.subject}</p>
		${when((m) => !!m.opened, openedTemplate)}
		${when(
			(m) => !m.opened,
			html<MessageView, MailReply>`
				<p class="snippet" dir="auto">${(m) => m.snippet}</p>
				<violet-button
					class="read"
					appearance="secondary"
					?disabled="${(m) => m.reading}"
					@click="${(m, c) => c.parent.readMessage(m.message, false)}"
					>Read</violet-button
				>
			`
		)}
		${when((m) => !!m.failed, html<MessageView>`<p class="danger">${(m) => `Not read: ${m.failed?.text ?? ''}`}</p>`)}
		${when(
			(m) => m.records.length > 0,
			html<MessageView>`
				<ul class="plain records" aria-label="Records agents made about this message">
					${repeat((m) => m.records, recordTemplate)}
				</ul>
			`
		)}
	</li>
`;

const replyTemplate = html<MailReply>`
	<section class="reply" aria-labelledby="reply-title" aria-busy="${(x) => String(x.busy)}">
		<h2 id="reply-title">Reply</h2>
		<violet-text-field
			class="to"
			?readonly="${(x) => x.locked}"
			label="To"
			supporting-text="Addresses, separated by commas"
			autocomplete="off"
			:value="${(x) => x.to}"
			@input="${(x, c) => x.type('to', typedValue(c.event))}"
		></violet-text-field>
		<violet-text-field
			class="subject"
			?readonly="${(x) => x.locked}"
			label="Subject"
			autocomplete="off"
			:value="${(x) => x.subject}"
			@input="${(x, c) => x.type('subject', typedValue(c.event))}"
		></violet-text-field>
		<violet-text-area
			class="body"
			?readonly="${(x) => x.locked}"
			label="Message"
			rows="8"
			:value="${(x) => x.body}"
			@input="${(x, c) => x.type('body', typedValue(c.event))}"
		></violet-text-area>
		${when(
			(x) => x.cc.length > 0,
			html<MailReply>`<violet-text-field
				class="cc"
				readonly
				label="Cc"
				supporting-text="Set elsewhere: this app sends it as it is"
				:value="${(x) => x.cc}"
			></violet-text-field>`
		)}
		${when(
			(x) => x.bcc.length > 0,
			html<MailReply>`<violet-text-field
				class="bcc"
				readonly
				label="Bcc"
				supporting-text="Set elsewhere: this app sends it as it is"
				:value="${(x) => x.bcc}"
			></violet-text-field>`
		)}
		${attachmentsTemplate(true)}
		${statusTemplate((x) => x.draftLine)}
		<div class="row" role="group" aria-label="Reply actions">
			<violet-button
				class="save"
				appearance="secondary"
				?disabled="${(x) => x.busy || x.locked}"
				@click="${(x) => x.save()}"
				>Save draft</violet-button
			>
			<violet-button
				class="send"
				appearance="primary"
				?disabled="${(x) => x.busy || x.locked}"
				@click="${(x) => x.send()}"
				>Send</violet-button
			>
		</div>
	</section>
`;

const threadTemplate = html<MailReply>`
	<p class="notice" role="status" data-tone="${(x) => x.notice?.tone ?? 'info'}">${(x) => x.noticeText}</p>
	${when(
		(x) => x.messages.length > 0,
		html<MailReply>`
			<section class="thread" aria-labelledby="thread-title">
				<p class="label">
					From mail, as received: the thread's subject, and each message's sender, recipients, text, links and files
				</p>
				<h2 id="thread-title" dir="auto">${(x) => x.threadTitle}</h2>
				${when((x) => !!x.recordsNote, html<MailReply>`<p class="meta">${(x) => x.recordsNote}</p>`)}
				<ol class="messages">
					${repeat((x) => x.views, messageTemplate)}
				</ol>
				<div class="row thread-changes" role="group" aria-label="Change this thread">
					<p class="meta">Changes act on this thread's messages, each in the account that shows it</p>
					${actionsTemplate}
				</div>
				${snoozeTemplate}
				${when(
					(x) => x.cut,
					html<MailReply>`<p class="meta">
						This thread is longer than the app reads, so the reply answers the last message shown
					</p>`
				)}
			</section>
			${replyTemplate}
		`
	)}
`;

export const mainTemplate = html<MailReply>`
	<header class="bar">
		<h1>Mail</h1>
		<nav class="row" aria-label="Mail">
			<violet-button
				class="nav-inbox"
				appearance="quiet"
				aria-pressed="${(x) => String(x.view.view === 'inbox')}"
				@click="${(x) => x.go('inbox')}"
				>Inbox</violet-button
			>
			<violet-button
				class="nav-search"
				appearance="quiet"
				aria-pressed="${(x) => String(x.view.view === 'search')}"
				@click="${(x) => x.go('search')}"
				>Search</violet-button
			>
			<violet-button
				class="nav-waiting"
				appearance="quiet"
				aria-pressed="${(x) => String(x.view.view === 'waiting')}"
				@click="${(x) => x.go('waiting')}"
				>${(x) => x.waitingNavLabel}</violet-button
			>
			<violet-button
				class="nav-screening"
				appearance="quiet"
				aria-pressed="${(x) => String(x.view.view === 'screening')}"
				@click="${(x) => x.go('screening')}"
				>Screening</violet-button
			>
			<violet-button
				class="nav-stories"
				appearance="quiet"
				aria-pressed="${(x) => String(x.view.view === 'stories' || x.view.view === 'story')}"
				@click="${(x) => x.go('stories')}"
				>Stories</violet-button
			>
			<violet-button
				class="nav-drafts"
				appearance="quiet"
				aria-pressed="${(x) => String(x.view.view === 'drafts' || x.view.view === 'draft')}"
				@click="${(x) => x.go('drafts')}"
				>Drafts</violet-button
			>
			<violet-button
				class="nav-replysets"
				appearance="quiet"
				aria-pressed="${(x) => String(x.view.view === 'replysets' || x.view.view === 'replyset')}"
				@click="${(x) => x.go('replysets')}"
				>Reply sets</violet-button
			>
		</nav>
		<div class="row" role="group" aria-label="Open a thread">
			<violet-text-field
				class="thread-id"
				label="Thread"
				inputmode="numeric"
				autocomplete="off"
				:value="${(x) => x.threadText}"
				@input="${(x, c) => x.typeThread(typedValue(c.event))}"
			></violet-text-field>
			<violet-button
				class="open"
				appearance="secondary"
				?disabled="${(x) => x.busy}"
				@click="${(x) => x.openTyped()}"
				>Open</violet-button
			>
		</div>
	</header>
	<div class="row">
		<p class="view-notice" role="status" data-tone="${(x) => x.viewTone}">${(x) => x.viewNotice}</p>
		${when(
			(x) => x.canRetry,
			html<MailReply>`<violet-button class="retry" appearance="secondary" @click="${(x) => x.retry()}"
				>Retry</violet-button
			>`
		)}
		${when(
			(x) => x.canOpenWaiting,
			html<MailReply>`<violet-button
				class="open-waiting"
				appearance="secondary"
				@click="${(x) => x.go('waiting')}"
				>Open Waiting for you</violet-button
			>`
		)}
		${when(
			(x) => x.canOpenReplysets,
			html<MailReply>`<violet-button
				class="open-replysets"
				appearance="secondary"
				@click="${(x) => x.go('replysets')}"
				>Open Reply sets</violet-button
			>`
		)}
	</div>
	${when((x) => !!x.unsaved, unsavedTemplate)}
	${when((x) => x.outcomes.length > 0 || x.waiting.length > 0 || x.canUndo, changesTemplate)}
	${when((x) => x.view.view === 'inbox' || x.view.view === 'mailbox', listsTemplate)}
	${when((x) => x.view.view === 'search', searchTemplate)}
	${when((x) => x.view.view === 'thread', threadTemplate)}
	${when((x) => x.view.view === 'operation', operationTemplate)}
	${when((x) => x.view.view === 'waiting', queueTemplate)}
	${when((x) => x.view.view === 'screening', screeningTemplate)}
	${when((x) => x.view.view === 'stories', storiesTemplate)}
	${when((x) => x.view.view === 'story', openStoryTemplate)}
	${when((x) => x.view.view === 'drafts' || x.view.view === 'draft', draftsTemplate)}
	${when((x) => x.view.view === 'replysets' || x.view.view === 'replyset', replySetsTemplate)}
`;

export const mainStyles = css`
	:host {
		display: grid;
		gap: var(--violet-space-stack-section);
		align-content: start;
		padding: var(--violet-space-layout-page);
		color: var(--violet-color-text-primary);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	h1,
	h2,
	h3,
	p,
	ol,
	ul {
		margin: 0;
	}
	h1 {
		font-family: var(--violet-font-family-heading);
		font-size: var(--violet-type-heading-section-size);
		line-height: var(--violet-type-heading-section-line);
		font-weight: var(--violet-type-heading-section-weight);
	}
	h2,
	h3 {
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
		overflow-wrap: anywhere;
	}
	.bar,
	.status,
	.mailboxes,
	.list,
	.search,
	.thread,
	.reply,
	.changes,
	.operation,
	.waiting,
	.queue,
	.queue-group,
	.screening,
	.stories,
	.story,
	.drafts-view,
	.unknown-sends,
	.replysets-view,
	.replyset-send {
		display: grid;
		gap: var(--violet-space-stack-group);
	}
    .row.attachment {
        align-items: center;
        padding-block: var(--violet-space-stack-tight);
        border-block-end: 1px solid var(--violet-color-border-subtle);
    }
    .attachment > div {
        min-inline-size: 0;
        flex: 1;
        overflow-wrap: anywhere;
    }
    .row {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
		align-items: end;
	}
	.plain,
	.lines,
	.items,
	.messages {
		display: grid;
		gap: var(--violet-space-stack-tight);
		padding: 0;
		list-style: none;
	}
	.mailboxes .plain {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
	}
	.items > li,
	.messages > li {
		display: grid;
		gap: var(--violet-space-stack-tight);
		padding: var(--violet-space-layout-panel);
		/* A card is a surface step with the card shadow, no drawn edge (Refined, D159); forced colors draws the border. */
		border: 1px solid transparent;
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
		box-shadow: var(--violet-shadow-card);
	}
	.sender {
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
		overflow-wrap: anywhere;
	}
	.message-subject,
	.snippet,
	.target {
		overflow-wrap: anywhere;
	}
	/* A message's own page, light in every theme, so its edge is drawn. */
	.message-frame {
		overflow: clip;
		border: var(--violet-space-inline-hairline) solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
	}
	.as-text {
		justify-self: start;
	}
	.message-body {
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.file {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
		align-items: center;
		overflow-wrap: anywhere;
	}
	.record {
		display: grid;
		gap: var(--violet-space-stack-tight);
		padding-inline-start: var(--violet-space-inline-group);
		border-inline-start: var(--violet-space-inline-hairline) solid var(--violet-color-border-subtle);
	}
	.meta,
	.label,
	.fact {
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
	}
	.warning,
	.danger,
	.notice[data-tone='danger'],
	.view-notice[data-tone='danger'] {
		color: var(--violet-color-state-danger-text);
	}
	.notice[data-tone='success'],
	.outcomes [data-tone='success'] {
		color: var(--violet-color-state-success-text);
	}
	.outcomes [data-tone='danger'] {
		color: var(--violet-color-state-danger-text);
	}
	.items > li > .choose {
		justify-self: start;
	}
	.recipients > li {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
		align-items: baseline;
	}
	/* The question before writing is discarded (#4338): a card, its start edge in the danger border. */
	.unsaved {
		display: grid;
		gap: var(--violet-space-stack-group);
		padding: var(--violet-space-layout-panel);
		border: 1px solid transparent;
		border-inline-start: var(--violet-space-inline-hairline) solid var(--violet-color-state-danger-border);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
		box-shadow: var(--violet-shadow-card);
	}
	@media (forced-colors: active) {
		:host,
		.meta,
		.label,
		.fact,
		.warning,
		.danger,
		.notice[data-tone],
		.view-notice[data-tone],
		.outcomes [data-tone] {
			color: CanvasText;
		}
		.items > li,
		.messages > li,
		.unsaved {
			border-color: CanvasText;
			background: Canvas;
		}
		.record {
			border-inline-start-color: CanvasText;
		}
	}
`;
