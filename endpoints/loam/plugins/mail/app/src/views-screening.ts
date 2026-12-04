/**
 * @fileoverview V4's template, Screening (the app's amendment, section 4; job 5; step F7g): the senders whose mail
 * waits, each with Screen in or Block, the senders blocked lately with Screen in or Take back, the suggestions on them,
 * and the mail waiting; Decide sends up to 19 picks as one batch, which Loam confirms in the slot (5.3), and the
 * preview read for it and what it changed are shown. Every value from mail is bound as text, under a label that says
 * it came from mail, apart from the engine's facts in the app's words (section 6).
 */

import { html, repeat, when } from '@lushly-dev/fast-element';
import type { MailReply } from './elements.js';
import type { BlockedRow, ScreeningSender, UnknownRow } from './screening.js';
import { textLine } from './views-parts.js';

/** One open suggestion on a waiting sender, flattened for its list. */
export interface ScreeningSuggestion {
	suggestion: number;
	senderLine: string;
	text: string;
	acting: boolean;
	note: string;
}

const senderTemplate = html<ScreeningSender, MailReply>`
	<li class="screen-sender">
		<p class="label">Sender, from mail</p>
		<p class="sender" dir="auto">${(s) => s.senderLine}</p>
		<p class="fact">${(s) => s.facts}</p>
		${when((s) => s.asked, html<ScreeningSender>`<p class="meta">Waiting for your answer in Loam</p>`)}
		<div class="row" role="group" aria-label="${(s) => `Decide on sender ${s.sender}`}">
			<violet-button
				class="decide-in"
				appearance="secondary"
				aria-label="${(s) => `Screen in sender ${s.sender}`}"
				:ariaLabel="${(s) => `Screen in sender ${s.sender}`}"
				aria-pressed="${(s) => String(s.choice === 'in')}"
				?disabled="${(s, c) => s.asked || c.parent.screeningBusy}"
				@click="${(s, c) => c.parent.chooseSender(s.sender, 'in')}"
				>Screen in</violet-button
			>
			<violet-button
				class="decide-out"
				appearance="secondary"
				aria-label="${(s) => `Block sender ${s.sender}`}"
				:ariaLabel="${(s) => `Block sender ${s.sender}`}"
				aria-pressed="${(s) => String(s.choice === 'out')}"
				?disabled="${(s, c) => s.asked || c.parent.screeningBusy}"
				@click="${(s, c) => c.parent.chooseSender(s.sender, 'out')}"
				>Block</violet-button
			>
		</div>
	</li>
`;

const blockedTemplate = html<BlockedRow, MailReply>`
	<li class="blocked-sender">
		<p class="label">Address, from mail</p>
		<p class="sender" dir="auto">${(b) => b.address}</p>
		<p class="fact">${(b) => b.about}</p>
		${when((b) => b.asked, html<BlockedRow>`<p class="meta">Waiting for your answer in Loam</p>`)}
		<div class="row" role="group" aria-label="${(b) => `Decide again on sender ${b.sender}`}">
			<violet-button
				class="decide-in"
				appearance="secondary"
				aria-label="${(b) => `Screen in sender ${b.sender}`}"
				:ariaLabel="${(b) => `Screen in sender ${b.sender}`}"
				aria-pressed="${(b) => String(b.choice === 'in')}"
				?disabled="${(b, c) => b.asked || c.parent.screeningBusy}"
				@click="${(b, c) => c.parent.chooseSender(b.sender, 'in')}"
				>Screen in</violet-button
			>
			<violet-button
				class="decide-undecided"
				appearance="secondary"
				aria-label="${(b) => `Take back the block on sender ${b.sender}`}"
				:ariaLabel="${(b) => `Take back the block on sender ${b.sender}`}"
				aria-pressed="${(b) => String(b.choice === 'undecided')}"
				?disabled="${(b, c) => b.asked || c.parent.screeningBusy}"
				@click="${(b, c) => c.parent.chooseSender(b.sender, 'undecided')}"
				>Take back</violet-button
			>
		</div>
	</li>
`;

const suggestionTemplate = html<ScreeningSuggestion, MailReply>`
	<li class="screen-suggestion">
		<p class="label">Sender, from mail</p>
		<p class="sender" dir="auto">${(s) => s.senderLine}</p>
		<p class="fact">${(s) => s.text}</p>
		${when((s) => !!s.note, html<ScreeningSuggestion>`<p class="meta" role="status">${(s) => s.note}</p>`)}
		<div class="row">
			<violet-button
				class="screen-suggestion-dismiss"
				appearance="secondary"
				aria-label="${(s) => `Dismiss sender suggestion ${s.suggestion}`}"
				:ariaLabel="${(s) => `Dismiss sender suggestion ${s.suggestion}`}"
				?disabled="${(s, c) => s.acting || c.parent.screeningBusy}"
				@click="${(s, c) => c.parent.dismissScreeningSuggestion(s.suggestion)}"
				>Dismiss</violet-button
			>
		</div>
	</li>
`;

const mailTemplate = html<UnknownRow, MailReply>`
	<li class="item">
		<violet-button
			class="open-thread"
			appearance="quiet"
			@click="${(m, c) => c.parent.go(`thread/${m.thread}`)}"
			>${(m) => m.subject}</violet-button
		>
		<p class="sender" dir="auto">${(m) => m.sender}</p>
		<p class="snippet" dir="auto">${(m) => m.snippet}</p>
		<p class="meta">${(m) => m.when}</p>
	</li>
`;

/** V4: Screening. */
export const screeningTemplate = html<MailReply>`
	<section class="screening" aria-labelledby="screening-title" aria-busy="${(x) => String(x.screeningLoading || x.screeningBusy)}">
		<h2 id="screening-title">Screening</h2>
		<p class="meta">
			Decide once per sender: screened in, their mail is known; blocked, it is hidden. Loam asks you to confirm.
		</p>
		<div class="row" role="group" aria-label="Your decisions">
			<p class="meta" role="status">${(x) => x.screeningChoiceLine}</p>
			<violet-button
				class="decide"
				appearance="primary"
				?disabled="${(x) => x.screeningBusy || x.screeningChosen === 0}"
				@click="${(x) => x.decideSenders()}"
				>Decide</violet-button
			>
			${when(
				(x) => x.screeningChosen > 0,
				html<MailReply>`<violet-button
					class="clear-decisions"
					appearance="quiet"
					?disabled="${(x) => x.screeningBusy}"
					@click="${(x) => x.clearSenders()}"
					>Clear</violet-button
				>`
			)}
		</div>
		${when(
			(x) => !!x.screeningOutcome,
			html<MailReply>`<p class="meta screening-outcome" role="status">${(x) => x.screeningOutcome}</p>`
		)}
		${when(
			(x) => x.screeningPreview.length > 0,
			html<MailReply>`
				<p class="label">What Loam asks you to confirm: each sender as its mail names it, then what changes</p>
				<ul class="lines screening-preview">
					${repeat((x) => x.screeningPreview, textLine)}
				</ul>
			`
		)}
		${when(
			(x) => x.screeningDecided.length > 0,
			html<MailReply>`
				<p class="label">What changed, with each sender's decision before</p>
				<ul class="lines screening-decided">
					${repeat((x) => x.screeningDecided, textLine)}
				</ul>
			`
		)}
		<section class="queue-group" aria-labelledby="screen-senders-title">
			<h3 id="screen-senders-title">Senders whose mail waits</h3>
			${when(
				(x) => !!x.screeningSendersNote,
				html<MailReply>`<p class="meta">${(x) => x.screeningSendersNote}</p>`
			)}
			${when(
				(x) => x.screeningSenders.length === 0 && !x.screeningLoading,
				html<MailReply>`<violet-empty-state message="No sender waits to be screened"></violet-empty-state>`
			)}
			<ol class="items screen-senders">
				${repeat((x) => x.screeningSenders, senderTemplate)}
			</ol>
		</section>
		${when(
			(x) => x.screeningSuggestions.length > 0,
			html<MailReply>`
				<section class="queue-group" aria-labelledby="screen-suggestions-title">
					<h3 id="screen-suggestions-title">Suggestions on these senders</h3>
					<ol class="items">
						${repeat((x) => x.screeningSuggestions, suggestionTemplate)}
					</ol>
				</section>
			`
		)}
		<section class="queue-group" aria-labelledby="screen-blocked-title">
			<h3 id="screen-blocked-title">Blocked in the last 30 days</h3>
			${when(
				(x) => !!x.screeningBlockedNote,
				html<MailReply>`<p class="meta">${(x) => x.screeningBlockedNote}</p>`
			)}
			${when(
				(x) => x.screeningBlocked.length === 0 && !x.screeningLoading,
				html<MailReply>`<violet-empty-state message="No sender was blocked lately"></violet-empty-state>`
			)}
			<ol class="items screen-blocked">
				${repeat((x) => x.screeningBlocked, blockedTemplate)}
			</ol>
		</section>
		<section class="queue-group" aria-labelledby="screen-mail-title">
			<h3 id="screen-mail-title">Mail waiting to be screened</h3>
			<p class="label">From mail, as received: each message's subject, sender and text</p>
			${when(
				(x) => x.screeningMail.length === 0 && !x.screeningLoading,
				html<MailReply>`<violet-empty-state message="No mail waits to be screened"></violet-empty-state>`
			)}
			<ol class="items">
				${repeat((x) => x.screeningMail, mailTemplate)}
			</ol>
			${when(
				(x) => x.screeningMailMore,
				html<MailReply>`<violet-button
					class="more"
					appearance="secondary"
					?disabled="${(x) => x.screeningLoading}"
					@click="${(x) => x.moreScreeningMail()}"
					>Show more</violet-button
				>`
			)}
		</section>
	</section>
`;
