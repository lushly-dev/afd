/**
 * @fileoverview The one "You have unsaved changes" guard of V2, V8 and V9 (#4338), apart from the element's routing.
 * When the person has typed writing that is not saved and opens another thread, draft or reply set, the open is held and
 * they are asked: Keep editing stays where they are with the writing kept, and Discard opens the other item, which lets
 * the writing go. With nothing unsaved the open goes ahead at once, unasked. Each view says which item holds such writing
 * (`Reply.unsaved`, `DraftsView.writing`, `ReplySetsView.writing`) and which one a save, send, create or discard runs on,
 * and `askedBy` says how an open is held. V2 and V8 each keep one flag for their editor's writing: set by any input,
 * cleared only by that editor's own successful save or send with nothing typed since it was submitted, or by fresh
 * content (a new reply, a draft opened). Nothing else clears it: no other view, writer, read or list change is consulted,
 * so writing typed back to what was saved is still asked about, a false prompt that never loses writing. V9 compares its
 * drafts with Mail's newest read of the set (`replyset-drafts.ts`). V8 keeps no writing once left, so any route that
 * leaves its editor is guarded, and a route the shell names is a request unless it names the route on screen (`Echoes`,
 * review pass 8). While a save or send runs on any composition the open would erase, or the list discards or restores the
 * draft it opens, the open waits with no Discard; a write holds it, the reads after it do not, nor a preview that failed
 * (findings 42, 49 and 79). A hold belongs to the thread, draft or set it began on (finding 60). The question names
 * everything the open would erase (finding 28), and claims only what is known: after a save of unknown outcome, that Mail
 * may already have saved it (findings 26 and 27). Discard acts only on the question as rendered (73, 83). The held
 * open is worked out again at every change of the views: once nothing would be lost and nothing runs, it opens, unless a
 * newer open was asked for since.
 * While Mail is disconnected the guard is paused: it opens nothing until Mail is back (Loam's shell makes a new main
 * element when an app opens again, so this serves a host that moves the element). Every continuation that opens or
 * navigates after an await asks `may` first, at the moment it acts (review pass 4). Focus moves to Keep editing, the
 * choice that loses nothing, and goes back to what asked when the person keeps editing. The guard holds no mail, only
 * item numbers in words.
 */

import { Updates } from '@lushly-dev/fast-element';
import type { Route } from './routes.js';

/** Writing an open would discard, and what it opens, each in words: "draft 3", "reply set 2". */
export interface Lost {
	from: string;
	to: string;
	/** Whether Mail may already have saved it: a save of unknown outcome, nothing typed since (V2, V8) or read (V9). */
	uncertain?: boolean;
	/** Whether what Mail holds of a V9 set is not known, as after a conflict whose read failed: not said unsaved (51). */
	unknown?: boolean;
	/** Writing V9 keeps apart beside a reply Mail sent, of which nothing is said saved or not (finding 43). */
	apart?: boolean;
	/** What the open waits for when it is not the writing's own save or send, as "discarding draft 3" (finding 37). */
	busy?: string;
}

/** The question as the person reads it. */
export interface Question {
	title: string;
	/** What would be lost, and by what, or what the open waits for. */
	text: string;
	/** Discard's label, naming what it opens; null while Mail is still saving or sending, when nothing is offered. */
	discard: string | null;
	/** The open asked about, as the route it opens: Discard acts only on that request (finding 83). */
	request?: string;
}

/**
 * An open held over writing: asked about, or `waiting` while Mail saves or sends it, with no Discard offered. `lost`
 * names each writing the open would erase, all opening the same item.
 */
export interface Asked {
	lost: Lost[];
	waiting: boolean;
}

/** "a", "a and b". */
const joined = (names: string[]): string => names.join(' and ');

/**
 * The question for `asked`, in plain words, claiming only what is known: never unsaved what Mail may already have
 * saved, nor writing kept apart beside a reply Mail sent (finding 43).
 */
export function questionOf({ lost, waiting }: Asked): Question {
	const to = lost[0]?.to ?? '';
	if (waiting) {
		const what = lost.map((each) => each.busy ?? `with your writing in ${each.from}`);
		return {
			title: 'Waiting for Mail',
			text: `Waiting for Mail to finish ${joined(what)} before ${to} opens.`,
			discard: null,
		};
	}
	// Said unsaved only when known so: maybe saved, not known, or kept apart beside a reply Mail sent, it is not (51).
	const kind = (each: Lost) =>
		each.uncertain ? 'maybe' : each.unknown ? 'unknown' : each.apart ? 'apart' : 'sure';
	const of = (wanted: ReturnType<typeof kind>) =>
		lost.filter((each) => kind(each) === wanted).map((each) => each.from);
	const sure = of('sure');
	const maybe = of('maybe');
	const unknown = of('unknown');
	const apart = of('apart');
	const said: string[] = [];
	if (sure.length > 0) said.push(`Your writing in ${joined(sure)} is not saved.`);
	if (maybe.length > 0)
		said.push(
			`Mail may already have saved your writing in ${joined(maybe)}, but that is not known.`
		);
	if (unknown.length > 0)
		said.push(`What Mail holds of your writing in ${joined(unknown)} is not known.`);
	if (apart.length > 0) said.push(`Your writing in ${joined(apart)} is kept apart here.`);
	const both = lost.length > 1;
	said.push(
		`If you open ${to}, ${both ? 'both are' : sure.length > 0 ? 'it is' : 'the copy here is'} discarded.`
	);
	return {
		title:
			sure.length > 0
				? 'You have unsaved changes'
				: maybe.length + unknown.length > 0
					? 'Your writing may not be saved'
					: 'Your writing is kept apart',
		text: said.join(' '),
		discard: `Discard ${both ? 'both' : 'it'} and open ${to}`,
	};
}

/** A draft's writing, or a new message's, in words. */
export const draftWords = (writing: number | 'new'): string =>
	writing === 'new' ? 'the new message' : `draft ${writing}`;

/**
 * What each view says of its writing: not saved, what a save, send, create or discard of it runs on, whether Mail
 * may already have saved it (`uncertain`), and, for V8, the item of its editor and a draft the list discards or
 * restores (`mutating`). Only V9 says what Mail holds is not known (`unknown`).
 */
export interface Views {
	reply?:
		| { thread: number | null; unsaved: boolean; working: boolean; uncertain: boolean }
		| undefined;
	drafts?:
		| {
				editor: number | 'new' | null;
				writing: number | 'new' | null;
				working: number | 'new' | null;
				uncertain: boolean;
				mutating: { draft: number; restoring: boolean } | null;
		  }
		| undefined;
	replysets?:
		| {
				writing: number | null;
				/** The set a write runs on, captured as it began (finding 88). */
				working: number | null;
				set: { id: number } | null;
				uncertain: boolean;
				unknown: boolean;
				apart: boolean;
		  }
		| undefined;
}

/** A composition an open would erase: its writing in words, whether any is not saved, and whether work runs on it. */
interface Erased extends Lost {
	dirty: boolean;
	working: boolean;
}

/**
 * Each composition opening `route` would erase, in the order the question names them. V2 and V9 keep their writing
 * across a visit elsewhere and let it go only when another of their own items opens. V8 keeps none: a draft or new
 * message opened again is read again or starts clean, so leaving its editor for any other route erases it (finding 40),
 * and is asked about, so a route the shell names that may be a late echo never erases it unasked (review pass 8).
 */
function erasedBy(route: Route, { reply, drafts, replysets }: Views): Erased[] {
	const erased: Erased[] = [];
	if (route.view === 'thread' && reply && reply.thread !== null && reply.thread !== route.thread)
		erased.push({
			from: `your reply to thread ${reply.thread}`,
			to: `thread ${route.thread}`,
			uncertain: reply.uncertain,
			dirty: reply.unsaved,
			working: reply.working,
		});
	// The set whose composition an open erases: its write's own set while the editor reloads it (finding 88).
	const set = replysets?.writing ?? replysets?.set?.id ?? replysets?.working ?? null;
	if (route.view === 'replyset' && replysets && set !== null && set !== route.replyset)
		erased.push({
			from: `reply set ${set}`,
			to: `reply set ${route.replyset}`,
			uncertain: replysets.uncertain,
			unknown: replysets.unknown,
			apart: replysets.apart,
			dirty: replysets.writing !== null,
			working: replysets.working === set,
		});
	const editor = drafts?.editor ?? null;
	if (drafts && editor !== null && !(route.view === 'draft' && route.draft === editor))
		erased.push({
			from: draftWords(editor),
			to: toWords(route),
			uncertain: drafts.uncertain,
			dirty: drafts.writing !== null,
			working: drafts.working !== null,
		});
	return erased;
}

/** What an open of `route` opens, in words. */
function toWords(route: Route): string {
	if (route.view === 'thread') return `thread ${route.thread}`;
	if (route.view === 'replyset') return `reply set ${route.replyset}`;
	if (route.view === 'draft') return `draft ${route.draft}`;
	if (route.view === 'story') return `story ${route.story}`;
	if (route.view === 'operation') return `operation ${route.operation}`;
	// Each mailbox named, so two questions never read alike (finding 83).
	if (route.view === 'mailbox')
		return `${route.snoozed ? 'snoozed mail in ' : ''}mailbox ${route.mailbox}`;
	return {
		inbox: 'the inbox',
		search: 'search',
		waiting: 'waiting for you',
		screening: 'screening',
		stories: 'stories',
		drafts: 'all drafts',
		replysets: 'reply sets',
	}[route.view];
}

/**
 * Whether opening `route` is held, and how. It waits, with no Discard, while work runs on any composition it would
 * erase, whatever is typed, since that work can still save the writing or need what is typed after it (findings 11,
 * 12, 16 and 36), and while the list discards or restores the draft it opens (finding 37). Otherwise it asks when
 * writing not saved would be lost, naming each such writing (finding 28). Null when it may open.
 */
export function askedBy(route: Route, views: Views): Asked | null {
	const mutating = views.drafts?.mutating ?? null;
	if (route.view === 'draft' && mutating?.draft === route.draft)
		return {
			lost: [
				{
					from: `draft ${route.draft}`,
					to: `draft ${route.draft}`,
					busy: `${mutating.restoring ? 'restoring' : 'discarding'} draft ${route.draft}`,
				},
			],
			waiting: true,
		};
	const erased = erasedBy(route, views);
	const plain = ({ dirty: _dirty, working: _working, ...lost }: Erased): Lost => lost;
	const working = erased.filter((each) => each.working);
	if (working.length > 0) return { lost: working.map(plain), waiting: true };
	const lost = erased.filter((each) => each.dirty);
	return lost.length > 0 ? { lost: lost.map(plain), waiting: false } : null;
}

/**
 * Mail's own moves of the shell's route that the shell has yet to name, each occurrence in order (#4338, findings 38, 48,
 * 52, 63 and 66). Loam gives a surface only the path, with no identifier or origin, reads its latest path and skips one
 * unchanged, so an echo may come late or never, and a request for a path Mail moved to before looks the same. The shell
 * names paths in order, so a path it names acknowledges the earliest move to it and every move before, never a later one:
 * a later move's echo may still come. Whether that path is an echo decides only one thing: the route on screen, named
 * again, keeps the open held when it may be an echo, and drops it otherwise, as Back does. Any other route is a request,
 * echo or not, as on `main`: it goes through the guard, which asks before it erases writing. A path matching no move
 * retires every move, since the shell has moved past them. A move the shell refused awaits nothing.
 */
export class Echoes {
	#moves: string[] = [];

	/** Mail moved the shell's route to `to`; `moved` settles once the shell took it. */
	moved(to: string, moved: Promise<void> | undefined): void {
		if (!moved) return;
		this.#moves.push(to);
		moved.catch(() => {
			const at = this.#moves.lastIndexOf(to);
			if (at >= 0) this.#moves.splice(at, 1);
		});
	}

	/** Whether the shell naming `path` may be the echo of one of Mail's own moves, which it acknowledges. */
	echoed(path: string): boolean {
		const at = this.#moves.indexOf(path);
		this.#moves.splice(0, at >= 0 ? at + 1 : this.#moves.length);
		return at >= 0;
	}
}

/**
 * What has focus as a question opens: in Mail's shadow root, or else outside Mail, found from the document down through
 * each open shadow root that holds focus, such as the shell's around `LoamMount`'s (findings 17 and 24).
 */
function focusedIn(root: ShadowRoot | null | undefined): HTMLElement | null {
	let focused: Element | null = root?.activeElement ?? null;
	if (!focused && root) {
		focused = root.host.ownerDocument.activeElement;
		while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
	}
	if (focused === root?.host || focused === document.body) return null;
	return focused instanceof HTMLElement ? focused : null;
}

interface Held {
	question: Question;
	/** How the open is held as things stand, asked again at every change of the views; null once it may open. */
	check: () => Asked | null;
	go: () => void;
	stay: () => void;
	/** What had focus when it asked. */
	asker: HTMLElement | null;
	/** Whether it is queued to open: it stays held, and is checked again, until it runs (finding 29). */
	queued: boolean;
}

/**
 * One open held at a time: the newest asked replaces an earlier one, and the question is always worked out from the
 * writing as it stands now (`recheck`), so it never offers to discard what is saved or no longer typed.
 */
export class UnsavedGuard {
	readonly #changed: () => void;
	readonly #root: () => ShadowRoot | null | undefined;
	#held: Held | null = null;
	/** Counts the opens asked for and those kept or dropped: a continuation begun before a newer one does not act (22). */
	#asked = 0;
	/** While Mail is disconnected nothing opens: the held open is worked out again once it is back (finding 23). */
	#paused = false;

	/** `root` is the shadow root the question renders in, to move focus within. */
	constructor(
		changed: () => void = () => {},
		root: () => ShadowRoot | null | undefined = () => null
	) {
		this.#changed = changed;
		this.#root = root;
	}

	/** The question asked now, or null. */
	get question(): Question | null {
		return this.#held?.question ?? null;
	}

	/** Whether an open is held. */
	get holding(): boolean {
		return this.#held !== null;
	}

	/** The request generation now, taken by a continuation as it begins, to give `may` as it acts. */
	get stamp(): number {
		return this.#asked;
	}

	/**
	 * The one check every continuation that opens or navigates after an await makes at the moment it acts (review pass 4):
	 * one begun at `stamp` acts only if no open was asked for, kept or dropped since, Mail is connected, and no open is
	 * held over writing. An open it then makes goes through `ask`, which works out the writing as it stands. With no
	 * stamp, a continuation that only names the item on screen, as a new message's first save does, checks the rest.
	 */
	may(stamp: number = this.#asked): boolean {
		return this.#current(stamp, null);
	}

	/** `may`, for `held` itself: the queued open runs only while it is still the open held (finding 29). */
	#current(stamp: number, held: Held | null): boolean {
		return stamp === this.#asked && !this.#paused && this.#held === held;
	}

	/**
	 * Holds an open while `check` says how, and asks, focus moved to Keep editing once it renders (true). `go` opens the
	 * other item; `stay`, run when the person keeps editing, puts back anything the open already moved, such as the
	 * shell's route. A later open replaces the one held: only the newest is answered, and focus still goes back to what
	 * asked first while it is in the question. An open `check` lets go ahead is the caller's to open (false), and a
	 * question still asked of an earlier open is dropped, unanswered. `request` names the open, as its route, so Discard
	 * pressed on a question for another request does nothing (finding 83).
	 */
	ask(
		check: () => Asked | null,
		go: () => void,
		stay: () => void = () => {},
		request = `open ${this.#asked + 1}`
	): boolean {
		this.#asked++;
		const now = check();
		if (!now) {
			this.drop();
			return false;
		}
		const focused = focusedIn(this.#root());
		const inQuestion = focused?.closest('.unsaved') != null;
		const asker = this.#held && inQuestion ? this.#held.asker : focused;
		this.#held = {
			question: { ...questionOf(now), request },
			check,
			go,
			stay,
			asker,
			queued: false,
		};
		this.#changed();
		void Updates.next().then(() =>
			(this.#root()?.querySelector('.keep-editing') as HTMLElement | null)?.focus()
		);
		return true;
	}

	/**
	 * A new open of the route on screen, as Back to it or a press that opens it again: the question asked is dropped,
	 * unanswered, and every continuation begun before yields to it, whether or not a question was asked (finding 39).
	 */
	drop(): void {
		this.#asked++;
		if (!this.#held) return;
		this.#held = null;
		this.#changed();
	}

	/** Mail is disconnected: nothing held opens, and nothing navigates, until `resume` (finding 23). */
	pause(): void {
		this.#paused = true;
	}

	/** Mail is back: the element works the held open out again against the route as it stands now. */
	resume(): void {
		this.#paused = false;
	}

	/**
	 * After each change of the views: the held open is worked out again from the writing as it stands. With nothing now
	 * lost and nothing running on it, it is queued to open, as Discard would, once Mail is connected; it stays held until
	 * it runs, and then opens only if it is still the open held and nothing is lost or runs (finding 29). Otherwise the
	 * question says what holds it now.
	 */
	recheck(): void {
		const held = this.#held;
		if (!held) return;
		const now = held.check();
		if (now) {
			this.#reword(held, now);
			return;
		}
		if (this.#paused || held.queued) return;
		held.queued = true;
		const stamp = this.#asked;
		queueMicrotask(() => {
			held.queued = false;
			this.#open(held, stamp);
		});
	}

	/** Opens `held` as things stand when it runs: still the open held, Mail connected, and nothing now lost or running. */
	#open(held: Held, stamp: number): void {
		if (!this.#current(stamp, held)) return; // Paused, it is worked out again once Mail is back.
		const now = held.check();
		if (now) {
			this.#reword(held, now);
			return;
		}
		this.#held = null;
		this.#changed();
		held.go();
	}

	/** Says `now` in the question of `held`, if its words changed. */
	#reword(held: Held, now: Asked): void {
		const question = questionOf(now);
		const was = held.question;
		if (
			question.title === was.title &&
			question.text === was.text &&
			question.discard === was.discard
		)
			return;
		held.question = { ...question, request: held.question.request };
		this.#changed();
	}

	/** Keep editing: nothing opens, the writing stays as typed, and focus goes back to what asked. */
	keep(): void {
		const asker = this.#held?.asker;
		if (this.#held === null) return;
		this.cancel();
		void Updates.next().then(() => {
			if (asker?.isConnected) asker.focus();
		});
	}

	/** Cancels the open held, as when another composition starts: nothing opens and the route on screen is named again. */
	cancel(): void {
		this.#asked++;
		const held = this.#held;
		if (!held) return;
		this.#held = null;
		this.#changed();
		held.stay();
	}

	/**
	 * Discard: the other item opens, which lets the writing go as an open always did; never while Mail still works on it,
	 * and never while Mail is disconnected. `shown` is the question as the person saw it when they pressed Discard: once
	 * what it names, the writing or what opens, or the request it was asked for, is no longer the question asked, nothing
	 * opens and the question asked now is shown instead (findings 73 and 83).
	 */
	discard(shown?: Pick<Question, 'text' | 'discard' | 'request'>): void {
		const held = this.#held;
		if (!held || !this.#current(this.#asked, held)) return;
		const now = held.check();
		if (now) this.#reword(held, now);
		if (now?.waiting) return;
		const { text, discard, request } = held.question;
		if (shown && (shown.text !== text || shown.discard !== discard || shown.request !== request))
			return; // Rendered anew by `#reword` or the change that replaced the question.
		this.#held = null;
		this.#changed();
		held.go();
	}

	/** A key in the question: Escape keeps editing, and every other key does what it does (true). */
	key(event: KeyboardEvent): boolean {
		if (event.key !== 'Escape') return true;
		this.keep();
		return false;
	}
}
