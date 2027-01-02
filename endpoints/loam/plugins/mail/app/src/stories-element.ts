/**
 * @fileoverview V5's fields on the `mail-reply` element, apart from `elements.ts`: their names, made observable there,
 * their first values, and how they follow a `StoriesView`. The element declares each field and calls these; the
 * template (`views-stories.ts`) reads them.
 */

import type { MemberRow, StoriesView, StoryCard, StoryRow } from './stories.js';

/** V5's fields, as the element declares them. */
export interface StoryFields {
	storyRows: StoryRow[];
	storiesMore: boolean;
	storiesSince: string;
	storiesGone: number;
	storyCard: StoryCard | null;
	storyMembers: MemberRow[];
	storyMembersMore: boolean;
	storiesOutcome: string;
	storiesLoading: boolean;
	storiesBusy: boolean;
}

/** V5's fields by name, each made observable on the element. */
export const STORY_FIELDS: ReadonlyArray<keyof StoryFields> = [
	'storyRows',
	'storiesMore',
	'storiesSince',
	'storiesGone',
	'storyCard',
	'storyMembers',
	'storyMembersMore',
	'storiesOutcome',
	'storiesLoading',
	'storiesBusy',
];

/** V5's first values, before any story is read. */
export function resetStories(host: StoryFields): void {
	host.storyRows = [];
	host.storiesMore = false;
	host.storiesSince = '';
	host.storiesGone = 0;
	host.storyCard = null;
	host.storyMembers = [];
	host.storyMembersMore = false;
	host.storiesOutcome = '';
	host.storiesLoading = false;
	host.storiesBusy = false;
}

/** Sets V5's fields from `view`; the view's notice and choice pruning are the element's. */
export function syncStories(host: StoryFields, view: StoriesView): void {
	host.storyRows = view.stories;
	host.storiesMore = view.more;
	host.storiesSince = view.sinceNote;
	host.storiesGone = view.gone;
	host.storyCard = view.card;
	host.storyMembers = view.members;
	host.storyMembersMore = view.membersMore;
	host.storiesOutcome = view.outcome;
	host.storiesLoading = view.loading;
	host.storiesBusy = view.acting;
}
