/**
 * @fileoverview Which view a route opens (the app's amendment, section 4), apart from the element so a test can follow
 * a reload: the shell restores the route (`context.navigate`'s), and the view it names reads itself from the engine
 * afresh, as A-T10 asks of `story/<id>`, which reopens that story by its id, and of `draft/<id>` (F7i) and `replyset/<id>` (F7k).
 */

import type { Route } from './routes.js';

/** The views a route opens, each optional until the element has made them; the thread and search are the element's. */
export interface RouteViews {
	thread(thread: number): Promise<void>;
	search(): void;
	operation?: { open(operation: number): Promise<void> } | undefined;
	waiting?: { open(): Promise<void> } | undefined;
	screening?: { open(): Promise<void> } | undefined;
	stories?: { openList(): Promise<void>; openStory(story: number): Promise<void> } | undefined;
	lists?: { open(route: Route): Promise<void> } | undefined;
	drafts?: { openList(): Promise<void>; openDraft(draft: number): Promise<void> } | undefined;
	replysets?: { openList(): Promise<void>; openSet(replyset: number): Promise<void> } | undefined;
}

/** Opens the view `route` names. */
export async function openRoute(route: Route, views: RouteViews): Promise<void> {
	if (route.view === 'thread') await views.thread(route.thread);
	else if (route.view === 'search') views.search();
	else if (route.view === 'operation') await views.operation?.open(route.operation);
	else if (route.view === 'waiting') await views.waiting?.open();
	else if (route.view === 'screening') await views.screening?.open();
	else if (route.view === 'stories') await views.stories?.openList();
	else if (route.view === 'story') await views.stories?.openStory(route.story);
	else if (route.view === 'drafts') await views.drafts?.openList();
	else if (route.view === 'draft') await views.drafts?.openDraft(route.draft);
	else if (route.view === 'replysets') await views.replysets?.openList();
	else if (route.view === 'replyset') await views.replysets?.openSet(route.replyset);
	else await views.lists?.open(route);
}
