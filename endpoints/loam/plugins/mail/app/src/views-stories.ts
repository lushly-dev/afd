/**
 * @fileoverview V5's templates, Stories (the app's amendment, section 4; jobs 6 and 11; step F7g): the list, each story
 * marked when it changed since the person last looked, and one story with its card, its kinds, its members, the
 * changes of 4.1 on all of it or on members chosen, Unsubscribe on a member (held for the person, 5.3), Dismiss for
 * a proposed story, and a reply set started from the story or its members chosen (F7k). Every value from mail is bound as text, under a label that says it came from mail, apart from the
 * engine's facts in the app's words (section 6).
 */

import { html, repeat, when } from '@lushly-dev/fast-element';
import type { MailReply } from './elements.js';
import type { MemberRow, StoryRow } from './stories.js';
import { checkedOf, choiceTemplate, textLine } from './views-parts.js';
import { answeringTemplate } from './views-replysets.js';

const storyRowTemplate = html<StoryRow, MailReply>`
	<li class="item">
		<violet-button
			class="open-story"
			appearance="quiet"
			@click="${(s, c) => c.parent.go(`story/${s.story}`)}"
			>${(s) => s.title}</violet-button
		>
		<p class="fact">${(s) => s.about}</p>
		${when((s) => !!s.changed, html<StoryRow>`<p class="fact changed">${(s) => s.changed}</p>`)}
	</li>
`;

const memberTemplate = html<MemberRow, MailReply>`
	<li class="item member">
		<violet-checkbox
			class="choose"
			aria-label="${(m) => `Choose message ${m.message}`}"
			?disabled="${(_, c) => c.parent.changing}"
			?checked="${(m, c) => c.parent.isChosen(`m${m.message}`)}"
			@change="${(m, c) => c.parent.chooseMember(m, checkedOf(c.event))}"
			>Choose</violet-checkbox
		>
		<violet-button
			class="open-thread"
			appearance="quiet"
			@click="${(m, c) => c.parent.go(`thread/${m.thread}`)}"
			>${(m) => m.subject}</violet-button
		>
		<p class="sender" dir="auto">${(m) => m.sender}</p>
		<p class="snippet" dir="auto">${(m) => m.snippet}</p>
		<p class="meta">${(m) => [m.when, m.facts].filter(Boolean).join(' · ')}</p>
		${when(
			(m) => !!m.passage,
			html<MemberRow>`<p class="label">The passage the proposer rests on, from mail</p>
				<p class="snippet" dir="auto">${(m) => m.passage}</p>`
		)}
		${when(
			(m) => m.unsubscribe.length > 0,
			html<MemberRow>`<p class="label">How it would unsubscribe; the address and list come from mail</p>
				<ul class="lines meta">
					${repeat((m) => m.unsubscribe, textLine)}
				</ul>`
		)}
		${when((m) => !!m.note, html<MemberRow>`<p class="meta" role="status">${(m) => m.note}</p>`)}
		${when(
			(m) => m.canUnsubscribe,
			html<MemberRow, MailReply>`<div class="row">
				<violet-button
					class="unsubscribe"
					appearance="secondary"
					aria-label="${(m) => `Unsubscribe from the list of message ${m.message}`}"
					:ariaLabel="${(m) => `Unsubscribe from the list of message ${m.message}`}"
					?disabled="${(m, c) =>
						m.acting ||
						!!m.notification ||
						m.unresolved ||
						c.parent.storiesBusy ||
						c.parent.changing}"
					@click="${(m, c) => c.parent.unsubscribeMember(m.message)}"
					>Unsubscribe</violet-button
				>
			</div>`
		)}
	</li>
`;

/** V5: the stories. */
export const storiesTemplate = html<MailReply>`
	<section class="stories" aria-labelledby="stories-title" aria-busy="${(x) => String(x.storiesLoading)}">
		<h2 id="stories-title">Stories</h2>
		${when(
			(x) => !!x.storiesOutcome,
			html<MailReply>`<p class="meta" role="status">${(x) => x.storiesOutcome}</p>`
		)}
		${when((x) => !!x.storiesSince, html<MailReply>`<p class="meta">${(x) => x.storiesSince}</p>`)}
		${when(
			(x) => x.storiesGone > 0,
			html<MailReply>`<p class="meta">${(x) =>
				`${x.storiesGone} ${x.storiesGone === 1 ? 'story' : 'stories'} you saw before ${x.storiesGone === 1 ? 'is' : 'are'} no longer one`}</p>`
		)}
		<p class="label">Each story's title, from mail; what made it and its counts are Mail's</p>
		${when(
			(x) => x.storyRows.length === 0 && !x.storiesLoading,
			html<MailReply>`<violet-empty-state heading="No stories yet"></violet-empty-state>`
		)}
		<ol class="items story-list">
			${repeat((x) => x.storyRows, storyRowTemplate)}
		</ol>
		${when(
			(x) => x.storiesMore,
			html<MailReply>`<violet-button
				class="more"
				appearance="secondary"
				?disabled="${(x) => x.storiesLoading}"
				@click="${(x) => x.moreStories()}"
				>Show more</violet-button
			>`
		)}
	</section>
`;

/** V5: one story. */
export const storyTemplate = html<MailReply>`
	<section class="story" aria-labelledby="story-title" aria-busy="${(x) => String(x.storiesLoading || x.storiesBusy)}">
		<violet-button class="back-to-stories" appearance="quiet" @click="${(x) => x.go('stories')}"
			>All stories</violet-button
		>
		${when(
			(x) => !!x.storyCard,
			html<MailReply>`
				<p class="label">The story's title and where its mail comes from, from mail</p>
				<h2 id="story-title" dir="auto">${(x) => x.storyCard?.title ?? ''}</h2>
				<ul class="lines meta">
					${repeat((x) => x.storyCard?.from ?? [], textLine)}
				</ul>
				<p class="fact">${(x) => x.storyCard?.about ?? ''}</p>
				${when(
					(x) => (x.storyCard?.kinds.length ?? 0) > 0,
					html<MailReply>`<p class="label">Its most common kinds of mail, each by its newest subject, from mail</p>
						<ul class="lines meta">
							${repeat((x) => x.storyCard?.kinds ?? [], textLine)}
						</ul>`
				)}
				${when(
					(x) => x.storyCard?.proposed === true,
					html<MailReply>`<div class="row">
						<violet-button
							class="story-dismiss"
							appearance="secondary"
							?disabled="${(x) => x.storiesBusy}"
							@click="${(x) => x.dismissOpenStory()}"
							>Dismiss this proposed story</violet-button
						>
					</div>`
				)}
				${when(
					(x) => !!x.storiesOutcome,
					html<MailReply>`<p class="meta" role="status">${(x) => x.storiesOutcome}</p>`
				)}
				<p class="label">From mail, as received: each message's subject, sender and text</p>
				${choiceTemplate}
				${answeringTemplate}
				${when(
					(x) => x.storyMembers.length === 0 && !x.storiesLoading,
					html<MailReply>`<violet-empty-state heading="No messages in this story now"></violet-empty-state>`
				)}
				<ol class="items members">
					${repeat((x) => x.storyMembers, memberTemplate)}
				</ol>
				${when(
					(x) => x.storyMembersMore,
					html<MailReply>`<violet-button
						class="more"
						appearance="secondary"
						?disabled="${(x) => x.storiesLoading}"
						@click="${(x) => x.moreMembers()}"
						>Show more</violet-button
					>`
				)}
			`
		)}
	</section>
`;
