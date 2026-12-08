/**
 * @fileoverview F7k's templates (the app's amendment, section 4; job 9): V9, Reply sets. The list, newest first, each
 * set by its number with its counts; one set with its questions and answers, its shared text, and every reply with its
 * recipient, its text and the engine's facts about it (its state, `differs`, its author and its inputs); then the
 * replies chosen to go now, the preview Loam will show for them, or why it cannot, and Send. Every value from mail or
 * from a writer is bound as text, under a label that says where it came from, apart from the engine's facts in the
 * app's words (section 6). The way into V9 from a story or chosen messages is `answeringTemplate`.
 */

import { html, repeat, when } from '@lushly-dev/fast-element';
import type { MailReply } from './elements.js';
import type { PreviewRow, QuestionRow, ReplyRow, ReplySetRow, UnsentRow } from './replysets.js';
import { checkedOf, textLine, typedValue } from './views-parts.js';

const replySetRowTemplate = html<ReplySetRow, MailReply>`
	<li class="item">
		<violet-button
			class="open-replyset"
			appearance="quiet"
			@click="${(s, c) => c.parent.go(`replyset/${s.replyset}`)}"
			>${(s) => s.title}</violet-button
		>
		<p class="fact">${(s) => s.about}</p>
		${when((s) => !!s.note, html<ReplySetRow>`<p class="meta" role="status">${(s) => s.note}</p>`)}
	</li>
`;

const questionTemplate = html<QuestionRow, MailReply>`
	<li class="item question">
		<p class="label">The question, as the people who wrote asked it (content)</p>
		<p class="message-body" dir="auto">${(q) => q.text}</p>
		<p class="fact">${(q) => q.about}</p>
		<violet-text-area
			class="replyset-answer"
			label="${(q) => `Your answer to question ${q.question}`}"
			rows="3"
			?readonly="${(_, c) =>
				c.parent.replysetBusy || c.parent.replysetState === 'sent' || c.parent.replysetEarlier}"
			:value="${(q) => q.answer}"
			@input="${(q, c) => c.parent.typeReplysetAnswer(q.question, typedValue(c.event))}"
		></violet-text-area>
	</li>
`;

const replyTemplate = html<ReplyRow, MailReply>`
	<li class="item reply-row" data-chosen="${(r) => String(r.chosen)}">
		${when(
			(r) => r.unsent,
			html<ReplyRow, MailReply>`<violet-checkbox
				class="choose-reply"
				aria-label="${(r) => `Send reply ${r.reply} now`}"
				?disabled="${(r, c) => c.parent.replysetBusy || !r.choosable}"
				?checked="${(r) => r.chosen}"
				@change="${(r, c) => c.parent.chooseReply(r.reply, checkedOf(c.event))}"
				>Send now</violet-checkbox
			>`
		)}
		<p class="label">Who it goes to and its subject, from mail</p>
		<p class="sender" dir="ltr">${(r) => r.recipient}</p>
		<p class="message-subject" dir="auto">${(r) => r.subject}</p>
		<ul class="plain facts">
			${repeat((r) => r.facts, html<string>`<li class="fact">${(f) => f}</li>`)}
		</ul>
		${when((r) => !!r.warning, html<ReplyRow>`<p class="warning">${(r) => r.warning}</p>`)}
		<violet-text-area
			class="reply-text"
			label="${(r) => `Reply ${r.reply}, as written`}"
			rows="5"
			?readonly="${(r) => !r.editable}"
			:value="${(r) => r.text}"
			@input="${(r, c) => c.parent.typeReplysetReply(r.reply, typedValue(c.event))}"
		></violet-text-area>
		${when(
			(r) => r.hasKept,
			html<
				ReplyRow,
				MailReply
			>`<div class="kept-draft" role="group" aria-label="${(r) => `Your text for reply ${r.reply}, kept here`}">
				<p class="label">Your text as typed here</p>
				<p class="message-body" dir="auto">${(r) => r.kept}</p>
				<violet-button
					class="discard-kept"
					appearance="secondary"
					aria-label="${(r) => `Discard your text for reply ${r.reply}`}"
					:ariaLabel="${(r) => `Discard your text for reply ${r.reply}`}"
					?disabled="${(_, c) => c.parent.replysetBusy}"
					@click="${(r, c) => c.parent.discardReplysetKept(r.reply)}"
					>Discard this writing</violet-button
				>
			</div>`
		)}
		${when(
			(r) => r.editable,
			html<ReplyRow, MailReply>`<div class="row">
				<violet-button
					class="save-reply"
					appearance="secondary"
					aria-label="${(r) => `Save reply ${r.reply}`}"
					:ariaLabel="${(r) => `Save reply ${r.reply}`}"
					?disabled="${(r, c) => c.parent.replysetBusy || !c.parent.replysetSaving.replies.includes(r.reply)}"
					@click="${(r, c) => c.parent.saveReplysetReply(r.reply)}"
					>Save this reply</violet-button
				>
				${when((r, c) => !!c.parent.replysetSaving.note && c.parent.replysetSaving.replies.includes(r.reply), html<ReplyRow, MailReply>`<span class="meta save-note">${(_, c) => c.parent.replysetSaving.note}</span>`)}
			</div>`
		)}
	</li>
`;

const previewTemplate = html<PreviewRow>`
	<li class="item preview-row">
		<p class="sender" dir="ltr">${(p) => p.to}</p>
		<p class="message-subject" dir="auto">${(p) => p.subject}</p>
		<ul class="plain facts">
			${repeat((p) => p.facts, html<string>`<li class="fact">${(f) => f}</li>`)}
		</ul>
		<p class="message-body" dir="auto">${(p) => p.text}</p>
	</li>
`;

/** V9: the reply sets. */
const replySetListTemplate = html<MailReply>`
	<h2 id="replysets-title">Reply sets</h2>
	${when((x) => !!x.replysetOutcome, html<MailReply>`<p class="meta" role="status">${(x) => x.replysetOutcome}</p>`)}
	<p class="label">
		Each set by its number, newest first; its counts are Mail's. Start one from a story, or from messages you chose
	</p>
	${when(
		(x) => x.replysetEmpty,
		html<MailReply>`<violet-empty-state heading="No reply sets yet"></violet-empty-state>`
	)}
	<ol class="items replysets">
		${repeat((x) => x.replysetRows, replySetRowTemplate)}
	</ol>
	${when(
		(x) => x.replysetCanRecheck,
		html<MailReply>`<violet-button
			class="recheck-replysets"
			appearance="secondary"
			?disabled="${(x) => x.replysetLoading || x.replysetBusy}"
			@click="${(x) => x.replysetAct('recheck')}"
			>Check again</violet-button
		>`
	)}
	${when(
		(x) => x.replysetsMore,
		html<MailReply>`<violet-button
			class="more"
			appearance="secondary"
			?disabled="${(x) => x.replysetLoading}"
			@click="${(x) => x.moreReplysets()}"
			>Show more</violet-button
		>`
	)}
`;

/** V9: what goes now, the preview Loam will show for it, and Send. */
const sendingTemplate = html<MailReply>`
	<section class="replyset-send" aria-labelledby="replyset-send-title">
		<h3 id="replyset-send-title">Send replies</h3>
		<p class="meta">${(x) => x.replysetChosenLine}</p>
		<div class="row" role="group" aria-label="Choose replies to send">
			<violet-button
				class="choose-next"
				appearance="secondary"
				?disabled="${(x) => x.replysetBusy}"
				@click="${(x) => x.chooseNextReplies()}"
				>${(x) => `Choose the next ${x.replysetMost} written`}</violet-button
			>
			<violet-button
				class="clear-replies"
				appearance="quiet"
				?disabled="${(x) => x.replysetBusy}"
				@click="${(x) => x.clearReplies()}"
				>Clear</violet-button
			>
			<violet-button
				class="review-replies"
				appearance="secondary"
				?disabled="${(x) => x.replysetBusy}"
				@click="${(x) => x.reviewReplies()}"
				>Check what Loam will show</violet-button
			>
		</div>
		${when(
			(x) => !!x.replysetCeiling,
			html<MailReply>`<p class="warning" role="status">${(x) => x.replysetCeiling}</p>`
		)}
		${when(
			(x) => x.replysetPreview.length > 0,
			html<MailReply>`<p class="label">
					What Loam will ask you to confirm: each reply's recipient, subject and text, from mail and its writers
				</p>
				<ol class="items preview">
					${repeat((x) => x.replysetPreview, previewTemplate)}
				</ol>
				${when(
					(x) => x.replysetPreviewSent.length > 0,
					html<MailReply>`<p class="label">Already sent, and not sent again, to</p>
						<ul class="lines meta">
							${repeat((x) => x.replysetPreviewSent, textLine)}
						</ul>`
				)}`
		)}
		${when((x) => !!x.replysetOutcome, html<MailReply>`<p class="meta" role="status">${(x) => x.replysetOutcome}</p>`)}
		<div class="row" role="group" aria-label="Send the replies chosen">
			<violet-button
				class="send-replies"
				appearance="primary"
				?disabled="${(x) => !x.replysetCanSend}"
				@click="${(x) => x.sendReplies()}"
				>Send</violet-button
			>
			${when(
				(x) => x.replysetCanRecheck,
				html<MailReply>`<violet-button
					class="recheck-replies"
					appearance="secondary"
					?disabled="${(x) => x.replysetBusy}"
					@click="${(x) => x.replysetAct('recheck')}"
					>Check again</violet-button
				>`
			)}
			${when(
				(x) => x.replysetCanCancel,
				html<MailReply>`<violet-button
					class="cancel-send"
					appearance="secondary"
					?disabled="${(x) => x.replysetBusy}"
					@click="${(x) => x.replysetAct('cancelSend')}"
					>${(x) => x.replysetCancelText}</violet-button
				>`
			)}
			${when(
				(x) => x.replysetState === 'unknown',
				html<MailReply>`<violet-button class="open-inbox" appearance="secondary" @click="${(x) => x.go('inbox')}"
					>Settle it on the Inbox page</violet-button
				>`
			)}
		</div>
	</section>
`;

/** The writing kept apart: shown whether or not the set's read succeeded, to copy or discard (F7k finding 158). */
const unsentTemplate = html<MailReply>`${when(
	(x) => x.replysetUnsent.length > 0,
	html<MailReply>`<div class="unsent-writing" role="group" aria-label="Your writing kept here">
			<p class="warning">${(x) => x.replysetUnsentNote}</p>
			${repeat(
				(x) => x.replysetUnsent,
				html<UnsentRow>`<p class="label">${(u) => u.label}</p>
					<p class="message-body" dir="auto">${(u) => u.text}</p>`
			)}
			${when(
				(x) => x.replysetCanUseEarlier,
				html<MailReply>`<violet-button
					class="use-earlier"
					appearance="secondary"
					?disabled="${(x) => x.replysetBusy}"
					@click="${(x) => x.replysetAct('useEarlier')}"
					>Use this writing on the set as it is now</violet-button
				>`
			)}
			<violet-button
				class="discard-unsent"
				appearance="secondary"
				?disabled="${(x) => x.replysetBusy}"
				@click="${(x) => x.replysetAct('discardUnsent')}"
				>Discard this writing</violet-button
			>
		</div>`
)}`;

/** V9: one set. */
const replySetTemplate = html<MailReply>`
	<violet-button class="back-to-replysets" appearance="quiet" @click="${(x) => x.go('replysets')}"
		>All reply sets</violet-button
	>
	<h2 id="replysets-title">${(x) => x.replysetTitle}</h2>
	${when(
		(x) => !!x.replysetTitle && x.replysetTitle !== 'Reply set',
		html<MailReply>`<ul class="lines meta">
				${repeat((x) => x.replysetAbout, textLine)}
			</ul>
			${when(
				(x) => x.replysetQuestions.length > 0,
				html<MailReply>`<h3 id="questions-title">Questions to answer once</h3>
					<ol class="items questions" aria-labelledby="questions-title">
						${repeat((x) => x.replysetQuestions, questionTemplate)}
					</ol>`
			)}
			<violet-text-area
				class="replyset-shared"
				label="Your shared answer"
				supporting-text="What every reply should say; a reply that says otherwise is marked as differing"
				rows="4"
				?readonly="${(x) => x.replysetBusy || x.replysetState === 'sent' || x.replysetEarlier}"
				:value="${(x) => x.replysetShared}"
				@input="${(x, c) => x.typeReplysetShared(typedValue(c.event))}"
			></violet-text-area>
		`
	)}
	${unsentTemplate}
	${when(
		(x) => x.replysetCanRecheck && x.replysetTitle === 'Reply set',
		html<MailReply>`<div class="row" role="group" aria-label="Read the set again">
			<violet-button
				class="recheck-replies"
				appearance="secondary"
				?disabled="${(x) => x.replysetBusy || x.replysetLoading}"
				@click="${(x) => x.replysetAct('recheck')}"
				>Check again</violet-button
			>
		</div>`
	)}
	${when(
		(x) => !!x.replysetTitle && x.replysetTitle !== 'Reply set',
		html<MailReply>`<div class="row">
				<violet-button
					class="save-answers"
					appearance="secondary"
					?disabled="${(x) => x.replysetBusy || !x.replysetSaving.answers}"
					@click="${(x) => x.saveReplysetAnswers()}"
					>Save answers</violet-button
				>
				${when((x) => !!x.replysetSaving.note && x.replysetSaving.answers, html<MailReply>`<span class="meta save-note">${(x) => x.replysetSaving.note}</span>`)}
			</div>
			<h3 id="replies-title">Replies</h3>
			<ol class="items replies" aria-labelledby="replies-title">
				${repeat((x) => x.replysetReplies, replyTemplate)}
			</ol>
			${sendingTemplate}`
	)}
`;

/** V9: Reply sets. */
export const replySetsTemplate = html<MailReply>`
	<section
		class="replysets-view"
		aria-labelledby="replysets-title"
		aria-busy="${(x) => String(x.replysetLoading || x.replysetBusy)}"
	>
		${when((x) => x.replysetsMode === 'list', replySetListTemplate)}
		${when((x) => x.replysetsMode === 'set', replySetTemplate)}
	</section>
`;

/** V5 and V3: start a reply set from the story shown, or from the messages chosen (3.1: without questions). */
export const answeringTemplate = html<MailReply>`
	${when(
		(x) => x.canStartReplySet,
		html<MailReply>`<div class="row" role="group" aria-label="Answer these people">
			<violet-button
				class="start-replyset"
				appearance="secondary"
				?disabled="${(x) => x.changing || x.replysetBusy}"
				@click="${(x) => x.startReplySet()}"
				>${(x) => x.startReplySetText}</violet-button
			>
		</div>`
	)}
`;
