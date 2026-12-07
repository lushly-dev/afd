/**
 * @fileoverview The app's routes (the app's amendment, section 4): each view is a route kept by `context.navigate`, so
 * a reload reopens it and the copilot can open it with `shell-open`. F7a's views: V1's `inbox`, `mailbox/<id>` and
 * `mailbox/<id>/snoozed`, V2's `thread/<id>` and V3's `search`; F7c's V7, `operation/<id>`; F7e's V6, `waiting`; F7g's
 * V4, `screening`, and V5, `stories` and `story/<id>`; F7i's V8, `drafts` and `draft/<id>`; F7k's V9, `replysets` and `replyset/<id>`. No route, or one this app does not know, is the inbox.
 */

export type Route =
	| { view: 'inbox' }
	| { view: 'mailbox'; mailbox: number; snoozed: boolean }
	| { view: 'thread'; thread: number }
	| { view: 'search' }
	| { view: 'operation'; operation: number }
	| { view: 'waiting' }
	| { view: 'screening' }
	| { view: 'stories' }
	| { view: 'story'; story: number }
	| { view: 'drafts' }
	| { view: 'draft'; draft: number }
	| { view: 'replysets' }
	| { view: 'replyset'; replyset: number };

const ID = '(\\d{1,15})';
const MAILBOX = new RegExp(`^mailbox/${ID}(/snoozed)?$`);
const THREAD = new RegExp(`^thread/${ID}$`);
const OPERATION = new RegExp(`^operation/${ID}$`);
const STORY = new RegExp(`^story/${ID}$`);
const DRAFT = new RegExp(`^draft/${ID}$`);
const REPLYSET = new RegExp(`^replyset/${ID}$`);

/** The view a route names. */
export function routeOf(route: string | undefined | null): Route {
	const text = (route ?? '').trim();
	const thread = THREAD.exec(text);
	if (thread) return { view: 'thread', thread: Number(thread[1]) };
	const mailbox = MAILBOX.exec(text);
	if (mailbox) return { view: 'mailbox', mailbox: Number(mailbox[1]), snoozed: !!mailbox[2] };
	if (text === 'search') return { view: 'search' };
	if (text === 'waiting') return { view: 'waiting' };
	if (text === 'screening') return { view: 'screening' };
	if (text === 'stories') return { view: 'stories' };
	const story = STORY.exec(text);
	if (story) return { view: 'story', story: Number(story[1]) };
	if (text === 'drafts') return { view: 'drafts' };
	const draft = DRAFT.exec(text);
	if (draft) return { view: 'draft', draft: Number(draft[1]) };
	if (text === 'replysets') return { view: 'replysets' };
	const replyset = REPLYSET.exec(text);
	if (replyset) return { view: 'replyset', replyset: Number(replyset[1]) };
	const operation = OPERATION.exec(text);
	if (operation) return { view: 'operation', operation: Number(operation[1]) };
	return { view: 'inbox' };
}

/** A view's route, as `context.navigate` takes it. */
export function pathOf(route: Route): string {
	switch (route.view) {
		case 'thread':
			return `thread/${route.thread}`;
		case 'mailbox':
			return `mailbox/${route.mailbox}${route.snoozed ? '/snoozed' : ''}`;
		case 'search':
			return 'search';
		case 'waiting':
			return 'waiting';
		case 'screening':
			return 'screening';
		case 'stories':
			return 'stories';
		case 'story':
			return `story/${route.story}`;
		case 'operation':
			return `operation/${route.operation}`;
		case 'drafts':
			return 'drafts';
		case 'draft':
			return `draft/${route.draft}`;
		case 'replysets':
			return 'replysets';
		case 'replyset':
			return `replyset/${route.replyset}`;
		default:
			return 'inbox';
	}
}
