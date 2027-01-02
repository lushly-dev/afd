/**
 * @fileoverview Mail's main surface (the app's amendment, section 4): its routes and navigation, V1 (home and lists),
 * V2 (a thread, read and replied to, F6's slice kept), V3 (search), V4 (screening), V5 (stories), V6 (waiting for
 * you), V7 (one operation), V8 (drafts), V9 (reply sets), the changes of 4.1 from V1, V2, V3 and V5, V1's sends of
 * unknown outcome,
 * V2's snooze, and the update loop of M45. Each view's logic lives apart from this element (`changes.ts`, `drafts.ts`,
 * `lists.ts`, `operation.ts`, `outbound.ts`, `reading.ts`, `reply.ts`, `replysets.ts`, `screening.ts`, `search.ts`, `snooze.ts`,
 * `stories.ts`, `updates.ts`, `waiting.ts`) so a test drives it with a scripted client;
 * this element routes, binds and forwards. The element keeps F6's name, `mail-reply`, and
 * F6's thread field, reply fields and `phase`, `to` and `noticeText`, which Loam's desktop suite (P5-A9) drives.
 */

import { FASTElement, observable } from '@lushly-dev/fast-element';
import type {
	AppContextV1,
	BatchOutcomeV1,
	BatchPreviewV1,
	BatchV1,
	LoamSurfaceElementV1,
} from '@lushly-dev/loam-sdk';
import {
	accountOf,
	type ChangeKind,
	Changes,
	type Chosen,
	choiceAccounts,
	type KeyedChoice,
	type Outcome,
	pruneChosen,
	scopesOf,
	targetsOf,
	type Waiting,
} from './changes.js';
import { storedCursor } from './cursor.js';
import { MOST_DECISIONS, type SenderDecision } from './decisions.js';
import type { DraftFile } from './draft-files.js';
import { Sends } from './draft-send.js';
import {
	type DraftRow,
	type DraftsMode,
	DraftsView,
	type RecipientLine,
	type SendingAccount,
} from './drafts.js';
import { syncDrafts } from './drafts-element.js';
import { ELEMENT_FIELDS } from './element-fields.js';
import type { Explained } from './errors.js';
import { Lists, type MailboxItem, type ThreadRow } from './lists.js';
import { MailGate } from './mail-gate.js';
import { openRoute } from './opening.js';
import { type Action, OperationView, POLL_RUNNING_MS } from './operation.js';
import { settledInto, type UnknownSendRow, UnknownSends } from './outbound.js';
import { type MessageView, Reading } from './reading.js';
import { type Notice, type Phase, Reply, type ThreadMessage, threadOfRoute } from './reply.js';
import { setSource } from './replyset-start.js';
import {
	type QuestionRow,
	type ReplyRow,
	type ReplySetRow,
	type ReplySetsMode,
	ReplySetsView,
	type Saving,
	type UnsentRow,
} from './replysets.js';
import { resetReplysets, syncReplysets } from './replysets-element.js';
import { pathOf, type Route, routeOf } from './routes.js';
import {
	type BlockedRow,
	type ScreeningSender,
	ScreeningView,
	type UnknownRow,
} from './screening.js';
import { resetScreening, syncScreening } from './screening-element.js';
import { type HitRow, Search } from './search.js';
import { Snoozing } from './snooze.js';
import { type MemberRow, StoriesView, type StoryCard, type StoryRow } from './stories.js';
import { resetStories, syncStories } from './stories-element.js';
import { oneLine } from './text.js';
import { askedBy, Echoes, type Question, UnsavedGuard } from './unsaved.js';
import { outstandingOn, Updates } from './updates.js';
import { mainStyles, mainTemplate } from './views.js';
import type { ScreeningSuggestion } from './views-screening.js';
import {
	type WaitingProposal,
	type WaitingStory,
	type WaitingSuggestion,
	WaitingView,
} from './waiting.js';

export class MailReply extends FASTElement implements LoamSurfaceElementV1 {
	context?: AppContextV1;
	declare route?: string;
	// The reply (F6).
	declare phase: Phase;
	declare notice: Notice | null;
	declare messages: ThreadMessage[];
	declare cut: boolean;
	declare to: string;
	declare subject: string;
	declare body: string;
	declare replyFiles: DraftFile[];
	declare draftFiles: DraftFile[];
	declare draftLine: string;
	/** A send of the reply's draft holds it, from V2 or V8: its fields, Save and Send are locked (5.3). */
	declare replyHeld: boolean;
	declare cc: string;
	declare bcc: string;
	declare threadText: string;
	// The view on screen.
	declare view: Route;
	declare viewNotice: string;
	declare viewTone: 'info' | 'danger';
	declare canRetry: boolean;
	declare canOpenWaiting: boolean;
	declare canOpenReplysets: boolean;
	// V1.
	declare summary: string[];
	declare limits: string[];
	declare waitingCount: number;
	declare mailboxes: MailboxItem[];
	declare rows: ThreadRow[];
	declare listTitle: string;
	declare listLoading: boolean;
	declare listMore: boolean;
	// V2's reading.
	declare views: MessageView[];
	declare threadTitle: string;
	declare recordsNote: string;
	// V3.
	declare query: string;
	declare hits: HitRow[];
	declare searchLoading: boolean;
	declare searchMore: boolean;
	// The changes of 4.1, and V7.
	declare chosen: KeyedChoice[];
	declare chosenAll: number;
	declare changing: boolean;
	declare outcomes: Outcome[];
	declare waiting: Waiting[];
	declare canUndo: boolean;
	declare moveTargets: MailboxItem[];
	declare opLines: string[];
	declare opAction: Action;
	declare opUndoWaits: boolean;
	declare opNote: string;
	declare opBusy: boolean;
	// V6: Waiting for you.
	declare proposals: WaitingProposal[];
	declare suggestions: WaitingSuggestion[];
	declare proposedStories: WaitingStory[];
	declare waitingLoading: boolean;
	declare waitingBusy: boolean;
	declare waitingOutcome: string;
	declare waitingStoriesNote: string;
	// V4: Screening.
	declare screeningSenders: ScreeningSender[];
	declare screeningSuggestions: ScreeningSuggestion[];
	declare screeningBlocked: BlockedRow[];
	declare screeningBlockedNote: string;
	declare screeningSendersNote: string;
	declare screeningMail: UnknownRow[];
	declare screeningMailMore: boolean;
	declare screeningPreview: string[];
	declare screeningDecided: string[];
	declare screeningOutcome: string;
	declare screeningChosen: number;
	declare screeningLoading: boolean;
	declare screeningBusy: boolean;
	// V5: Stories.
	declare storyRows: StoryRow[];
	declare storiesMore: boolean;
	declare storiesSince: string;
	declare storiesGone: number;
	declare storyCard: StoryCard | null;
	declare storyMembers: MemberRow[];
	declare storyMembersMore: boolean;
	declare storiesOutcome: string;
	declare storiesLoading: boolean;
	declare storiesBusy: boolean;
	// V8: Drafts (F7i).
	declare draftsMode: DraftsMode;
	declare draftRows: DraftRow[];
	declare discardedRows: DraftRow[];
	declare draftsMore: boolean;
	declare discardedMore: boolean;
	declare draftTitle: string;
	declare draftTo: string;
	declare draftCc: string;
	declare draftBcc: string;
	declare draftSubject: string;
	declare draftBody: string;
	declare draftRecipients: RecipientLine[];
	declare draftFrom: string;
	declare draftSaveLine: string;
	declare draftState: string;
	declare draftEditable: boolean;
	declare draftOutcome: string;
	declare draftCeiling: string;
	declare draftReplyTo: string;
	declare draftAccounts: SendingAccount[];
	declare draftsLoading: boolean;
	declare draftsBusy: boolean;
	// V1's sends of unknown outcome, and V2's snooze (F7i).
	declare unknownRows: UnknownSendRow[];
	declare unknownMore: string;
	declare unknownOutcome: string;
	declare unknownBusy: boolean;
	declare snoozeDay: string;
	declare snoozeNote: string;
	declare snoozeBusy: boolean;
	declare snoozeMin: string;
	declare snoozeMax: string;
	// V9: Reply sets (F7k).
	declare replysetsMode: ReplySetsMode;
	declare replysetRows: ReplySetRow[];
	declare replysetsMore: boolean;
	declare replysetTitle: string;
	declare replysetAbout: string[];
	declare replysetState: string;
	declare replysetQuestions: QuestionRow[];
	declare replysetShared: string;
	declare replysetReplies: ReplyRow[];
	/** Shared text and answers typed and not saved before Mail sent the set: shown apart, kept (re-check 12). */
	declare replysetUnsent: UnsentRow[];
	declare replysetUnsentNote: string;
	declare replysetEarlier: boolean;
	declare replysetCanUseEarlier: boolean;
	declare replysetEmpty: boolean;
	declare replysetOutcome: string;
	declare replysetCanRecheck: boolean;
	declare replysetCanCancel: boolean;
	/** Cancel's words, naming every reply its questions name when several wait (F7k re-check 13). */
	declare replysetCancelText: string;
	/** What each Save would submit, and the note beside it while Loam's question waits (F7k re-checks 9, 10). */
	declare replysetSaving: Saving;
	declare replysetLoading: boolean;
	declare replysetBusy: boolean;
	declare replysetBatch: BatchV1 | null;
	declare replysetBatchHeading: string;
	declare replysetStaleAt: number | null;
	declare replysetBatchBlocked: string | null;
	declare replysetBatchPreviews: readonly BatchPreviewV1[];
	declare replysetBatchOutcomes: readonly BatchOutcomeV1[];
	/** The guard's question before another item opens over writing not saved, while it is asked (#4338). */
	declare unsaved: Question | null;

	/** What V2, V8 and V9 call Mail through: no read starts and no write begins out of the page (#4338, pass 11). */
	#gate: MailGate | undefined;
	#reply: Reply | undefined;
	#reading: Reading | undefined;
	#lists: Lists | undefined;
	#search: Search | undefined;
	#updates: Updates | undefined;
	#changes: Changes | undefined;
	#operation: OperationView | undefined;
	#waiting: WaitingView | undefined;
	#screening: ScreeningView | undefined;
	#stories: StoriesView | undefined;
	#drafts: DraftsView | undefined;
	#unknown: UnknownSends | undefined;
	#sends: Sends | undefined;
	#snooze: Snoozing | undefined;
	#replysets: ReplySetsView | undefined;
	/** What V9's rows were last made from, so a keystroke never rebuilds the field being typed in. */
	#replysetShape = '';
	/** The notice `#say` last showed, said again on the status tick when it is dated (finding 299). */
	#said: Explained | null = null;
	/** The timer that reads a running operation's progress again. */
	#poll: ReturnType<typeof setTimeout> | undefined;
	/** The path last shown, so a route the shell echoes back is not read twice. */
	#shown: string | null = null;
	/** Incremented on each view show so stale async failures from an earlier visit are dropped. */
	#visit = 0;
	/** The route on screen as the shell names it (`drafts` for a new message), kept while disconnected (#4338). */
	#displayed: string | null = null;
	/** Set when a pause closed the view on screen, until a route opens again: it must be read again. */
	#stale = false;
	/** While disconnected, the route the shell named then: a disconnect is a pause, and the guard opens nothing (#4338). */
	#paused: { route: string | undefined } | null = null;
	/** Mail's own moves of the route the shell has yet to echo: the route on screen echoed is no Back (finding 38). */
	readonly #echoes = new Echoes();
	/** Asks before another thread, draft or reply set opens over writing not saved; its answers are bound (#4338). */
	readonly guard: UnsavedGuard = new UnsavedGuard(
		() => (this.unsaved = this.guard.question),
		() => this.shadowRoot
	);
	readonly #wake = () => void this.#updates?.wake();

	constructor() {
		super();
		this.phase = 'empty';
		this.notice = null;
		this.messages = [];
		this.cut = false;
		this.to = '';
		this.subject = '';
		this.body = '';
		this.draftFiles = [];
		this.replyFiles = [];
		this.draftLine = '';
		this.replyHeld = false;
		this.cc = '';
		this.bcc = '';
		this.threadText = '';
		this.view = { view: 'inbox' };
		this.viewNotice = '';
		this.viewTone = 'info';
		this.canRetry = false;
		this.canOpenWaiting = false;
		this.canOpenReplysets = false;
		this.summary = [];
		this.limits = [];
		this.waitingCount = 0;
		this.mailboxes = [];
		this.rows = [];
		this.listTitle = 'Inbox';
		this.listLoading = false;
		this.listMore = false;
		this.views = [];
		this.threadTitle = '';
		this.recordsNote = '';
		this.query = '';
		this.hits = [];
		this.searchLoading = false;
		this.searchMore = false;
		this.chosen = [];
		this.chosenAll = 0;
		this.changing = false;
		this.outcomes = [];
		this.waiting = [];
		this.canUndo = false;
		this.moveTargets = [];
		this.opLines = [];
		this.opAction = 'none';
		this.opUndoWaits = false;
		this.opNote = '';
		this.opBusy = false;
		this.proposals = [];
		this.suggestions = [];
		this.proposedStories = [];
		this.waitingLoading = false;
		this.waitingBusy = false;
		this.waitingOutcome = '';
		this.waitingStoriesNote = '';
		resetScreening(this);
		resetStories(this);
		this.draftsMode = 'list';
		this.draftRows = [];
		this.discardedRows = [];
		this.draftsMore = false;
		this.discardedMore = false;
		this.draftTitle = '';
		this.draftTo = '';
		this.draftCc = '';
		this.draftBcc = '';
		this.draftSubject = '';
		this.draftBody = '';
		this.draftRecipients = [];
		this.draftFrom = '';
		this.draftSaveLine = '';
		this.draftState = '';
		this.draftEditable = false;
		this.draftOutcome = '';
		this.draftCeiling = '';
		this.draftReplyTo = '';
		this.draftAccounts = [];
		this.draftsLoading = false;
		this.draftsBusy = false;
		this.unknownRows = [];
		this.unknownMore = '';
		this.unknownOutcome = '';
		this.unknownBusy = false;
		this.snoozeDay = '';
		this.snoozeNote = '';
		this.snoozeBusy = false;
		this.snoozeMin = '';
		this.snoozeMax = '';
		resetReplysets(this);
		this.unsaved = null;
	}

	get waitingNavLabel(): string {
		return this.waitingCount > 0 ? `Waiting for you (${this.waitingCount})` : 'Waiting for you';
	}

	get busy(): boolean {
		return this.phase === 'loading' || this.phase === 'saving' || this.phase === 'sending';
	}

	/**
	 * The reply's fields are read-only, and Save and Send off, while Loam asks the person to send it, once it is sent,
	 * while a send of its draft holds it (from here or V8), and when the thread or its draft could not be read.
	 */
	get locked(): boolean {
		return (
			this.phase === 'sending' || this.phase === 'sent' || this.phase === 'failed' || this.replyHeld
		);
	}

	/** The reply's notice, its tone said in words as well as color (state never rests on color alone). */
	get noticeText(): string {
		const notice = this.notice;
		if (!notice) return '';
		return notice.tone === 'danger' ? `Not done: ${notice.text}` : notice.text;
	}

	isMailbox(mailbox: number): boolean {
		return this.view.view === 'mailbox' && this.view.mailbox === mailbox;
	}

	override connectedCallback(): void {
		// Back after a pause: V9's rows are taken again before the template binds anew, so each field shows the draft the
		// guard holds, never the rows last taken before what was typed since, nor a late update over a new keystroke (#4631).
		if (this.#paused) {
			this.#replysetShape = '';
			this.#syncReplysets();
		}
		super.connectedCallback();
		const context = this.context;
		const client = context?.client;
		if (client && !this.#reply) {
			const gate = new MailGate(client);
			this.#gate = gate;
			// One record of each draft's send, shared by V2's reply and V8 (F7i).
			const sends = new Sends(gate, () => {
				this.#syncReply();
				this.#syncDrafts();
			});
			this.#sends = sends;
			this.#reply = new Reply(gate, () => this.#syncReply(), sends);
			this.#reading = new Reading(
				gate,
				() => this.#syncReading(),
				() => context.registry?.get('loam-content-frame') !== undefined
			);
			this.#lists = new Lists(client, () => this.#syncLists());
			this.#search = new Search(client, () => this.#syncSearch());
			this.#changes = new Changes(client, () => this.#syncChanges());
			this.#operation = new OperationView(client, this.#changes, () => this.#syncOperation());
			this.#waiting = new WaitingView(client, this.#changes, () => this.#syncWaiting());
			this.#screening = new ScreeningView(client, () => this.#syncScreening());
			this.#stories = new StoriesView(client, storedCursor(), () => this.#syncStories());
			this.#drafts = new DraftsView(
				gate,
				() => this.#syncDrafts(),
				(draft) => this.#name(`draft/${draft}`),
				sends
			);
			this.#unknown = new UnknownSends(client, () => this.#syncUnknown());
			this.#replysets = new ReplySetsView(gate, () => this.#syncReplysets());
			this.#snooze = new Snoozing(
				client,
				() => this.#syncSnooze(),
				Date.now,
				(until) => this.#lists?.noteReturn(until)
			);
			// Neither view's action overlaps a change of 4.1 (V6 registers its own guard).
			this.#changes.guardWith(
				() => this.#screening?.acting === true || this.#stories?.acting === true
			);
			this.#updates = new Updates({
				client,
				...(context.events ? { events: context.events } : {}),
				environment: {
					every: (ms, run) => {
						const handle = setInterval(run, ms);
						return () => clearInterval(handle);
					},
					visible: () => document.visibilityState === 'visible',
				},
				refresh: () => this.#refresh(),
				outstanding: () => this.#outstanding(),
				answered: (notifications) => this.#replysets?.answered(notifications),
				// V9 reads what is on screen again on focus (the contract in `replyset-sending.ts`, 3).
				wakes: () => this.view.view === 'replysets' || this.view.view === 'replyset',
				// Each tick says V9's dated facts again with the time now, and lets an expired question go (272, 270).
				ticked: () => {
					this.#syncReplysets();
					this.#sayAgain();
				},
			});
		}
		window.addEventListener('focus', this.#wake);
		document.addEventListener('visibilitychange', this.#wake);
		void this.#updates?.start();
		this.#attach(true);
		const paused = this.#paused;
		if (paused) this.#resume(paused.route);
		else void this.#follow();
	}

	override disconnectedCallback(): void {
		super.disconnectedCallback();
		window.removeEventListener('focus', this.#wake);
		document.removeEventListener('visibilitychange', this.#wake);
		this.#updates?.stop();
		// A pause (#4338, findings 19 to 23): the writing of V2, V8 and V9 stays whole, with anything running on it, whose
		// result it takes, and the open held; nothing opens or navigates until Mail is back. The other views close.
		clearTimeout(this.#poll);
		this.#poll = undefined;
		this.#operation?.close();
		this.#waiting?.close();
		this.#screening?.close();
		this.#stories?.close();
		this.#reading?.leave();
		this.guard.pause();
		this.#attach(false); // A held send is asked only while its editor is in the page (finding 57).
		this.#paused = { route: this.route };
		if (['operation', 'waiting', 'screening', 'stories', 'story'].includes(this.view.view)) {
			this.#shown = null;
			this.#stale = true;
		}
	}

	/**
	 * Whether V2's, V8's and V9's editors are in the page: their reads and writes go through the gate, which starts none
	 * out of the page (findings 85, 90 and 91), and a held send whose check ends out of the page asks nothing (57).
	 */
	#attach(attached: boolean): void {
		if (attached) this.#gate?.attach();
		else this.#gate?.detach();
		if (this.#reply) this.#reply.attached = attached;
		if (this.#drafts) this.#drafts.attached = attached;
	}

	routeChanged(): void {
		void this.#follow();
	}

	/** Loam's wakeup for the `events` grant (M45). */
	eventsChanged(): void {
		void this.#updates?.eventsChanged();
	}

	/** Moves to `path`: the route follows, so a reload reopens the view; a route that cannot move still shows it. */
	go(path: string): void {
		if (!this.#asks(routeOf(path), () => this.#go(path))) this.#go(path);
	}

	#go(path: string): void {
		this.#navigate(path);
		void this.#show(routeOf(path));
	}

	/** Moves the shell's route to `path`, its echo awaited as an acknowledgement (findings 38, 48 and 52). */
	#navigate(path: string): void {
		const moved = this.context?.navigate?.(path);
		moved?.catch(() => undefined);
		this.#echoes.moved(pathOf(routeOf(path)), moved);
	}

	async #follow(): Promise<void> {
		if (this.#paused) return; // Worked out once Mail is back.
		const route = routeOf(this.route);
		// Only the route on screen may be taken for an echo, which keeps the open held (findings 38 and 52). Any other route
		// is a request, echo or not, through the guard, so it is never dropped or misread (findings 48, 63 and 66).
		const echo = this.#echoes.echoed(pathOf(route));
		if (pathOf(route) === this.#displayed) {
			// Back to the route on screen, or a link to it: an open still asked of is no longer wanted, and every
			// continuation begun before yields (finding 39).
			if (!echo) this.guard.drop();
			if (this.#stale) await this.#show(route);
			return;
		}
		if (!this.#asks(route, () => void this.#show(route))) await this.#show(route);
	}

	/**
	 * Back after a pause (#4338): a route the shell named meanwhile is a new open, through the guard. Otherwise a view the
	 * pause closed opens again, the open held is worked out against the writing as it stands, never reading it again, and
	 * a route Mail took meanwhile, such as a new message's draft, is named.
	 */
	#resume(route: string | undefined): void {
		this.#paused = null;
		this.guard.resume();
		if (this.route !== route) {
			void this.#follow();
			return;
		}
		const shown = this.#displayed;
		if (shown === null) return;
		if (this.#stale) void this.#show(routeOf(shown));
		const held = this.guard.holding;
		this.guard.recheck();
		if (!held && pathOf(routeOf(this.route)) !== shown) this.#navigate(shown);
	}

	/** Whether opening `route` waits on the guard's question (#4338); kept, the route on screen is named again. */
	#asks(route: Route, go: () => void): boolean {
		if (pathOf(route) === this.#shown) {
			this.guard.drop(); // The route shown, opened again: a new open, and nothing to ask of (finding 39).
			return false;
		}
		const views = { reply: this.#reply, drafts: this.#drafts, replysets: this.#replysets };
		return this.guard.ask(
			() => askedBy(route, views),
			go,
			() => this.#stay(),
			pathOf(route) // Discard acts only on this request (finding 83).
		);
	}

	/**
	 * Keep editing: the shell names the route on screen again, and a view a pause closed opens again. The writing was
	 * never closed, so nothing of it is read again (findings 9 and 19).
	 */
	#stay(): void {
		const back = this.#displayed;
		if (back === null) return;
		if (this.#stale) this.#go(back);
		else if (pathOf(routeOf(this.route)) !== back) this.#navigate(back);
	}

	async #show(route: Route): Promise<void> {
		const path = pathOf(route);
		if (path === this.#shown || !this.#reply) return;
		this.#shown = path;
		this.#visit++;
		this.#displayed = path;
		this.#stale = false;
		this.view = route;
		this.#say(null);
		this.#clearChoice();
		if (route.view !== 'thread') this.#reading?.close();
		else this.#reading?.leave(); // The thread before stays shown until this one has come.
		if (route.view !== 'waiting') this.#waiting?.close();
		if (route.view !== 'screening') this.#screening?.close();
		if (route.view !== 'stories' && route.view !== 'story') this.#stories?.close();
		if (route.view !== 'drafts' && route.view !== 'draft') this.#drafts?.close();
		if (route.view !== 'replysets' && route.view !== 'replyset') this.#replysets?.close();
		if (route.view !== 'operation') {
			clearTimeout(this.#poll);
			this.#poll = undefined;
			this.#operation?.close();
		}
		// Move offers each account's mailboxes from `mail-status`, which only the lists read on their own.
		if (route.view !== 'inbox' && route.view !== 'mailbox' && !this.#lists?.status)
			void this.#lists?.readStatus().then(() => this.#syncLists());
		await openRoute(route, {
			thread: (thread) => this.#openThread(thread),
			search: () => this.#syncSearch(),
			operation: this.#operation,
			waiting: this.#waiting,
			screening: this.#screening,
			stories: this.#stories,
			drafts: this.#drafts,
			replysets: this.#replysets,
			lists: this.#lists,
		});
	}

	/**
	 * Names `path` as the route without opening it again: a new message that became a draft on its first save goes on
	 * being written where it is, now at `draft/<id>`, so a reload reopens it.
	 */
	#name(path: string): void {
		this.#shown = path;
		this.#displayed = path;
		this.view = routeOf(path);
		// Named only as the guard's check allows: with no other open held, so the shell never leaves the item asked for;
		// kept, it is named (finding 13). While paused it is named once Mail is back (finding 23).
		if (this.guard.may()) this.#navigate(path);
	}

	async #openThread(thread: number): Promise<void> {
		const reply = this.#reply;
		if (!reply) return;
		this.threadText = String(thread);
		this.#snooze?.show(thread);
		await reply.enter(thread);
		if (this.view.view === 'thread' && this.view.thread === thread && reply.thread === thread)
			await this.#reading?.open(thread, reply.messages);
	}

	/** Whether the view on screen holds an answer or an outcome still to learn (5.3). */
	#outstanding(): boolean {
		return outstandingOn(
			this.view.view,
			{
				waiting: this.#waiting,
				screening: this.#screening,
				stories: this.#stories,
				sends: this.#sends,
				unknown: this.#unknown,
				lists: this.#lists,
			},
			Date.now()
		);
	}

	/** Reads what is on screen again, as M45's paths ask. The reply is not read again: it would overwrite typing. */
	async #refresh(skipChanges = false): Promise<void> {
		if (!skipChanges) await this.#changes?.refresh();
		const route = this.view;
		if (route.view === 'operation') {
			await this.#operation?.refresh();
			return;
		}
		if (route.view === 'waiting') {
			await this.#waiting?.refresh();
			if (await this.#lists?.readStatus()) this.#syncLists();
			return;
		}
		if (route.view === 'screening') {
			await this.#screening?.refresh();
			return;
		}
		if (route.view === 'stories' || route.view === 'story') {
			await this.#stories?.refresh();
			return;
		}
		if (route.view === 'drafts' || route.view === 'draft') {
			await this.#drafts?.refresh();
			return;
		}
		if (route.view === 'replysets' || route.view === 'replyset') {
			await this.#replysets?.refresh();
			return;
		}
		if (route.view === 'thread') {
			// How a send of the reply stands, then the thread's messages again; the reply's fields stay as typed.
			await this.#sends?.reconcile();
			await this.#reply?.recheck();
			const reply = this.#reply;
			if (reply?.thread !== route.thread || !(await reply.refreshMessages())) return;
			// The person may have left the thread while it was read.
			if (this.view.view === 'thread' && this.view.thread === route.thread)
				await this.#reading?.update(route.thread, reply.messages);
		} else if (route.view === 'search') await this.#search?.refresh();
		else {
			await this.#unknown?.recheck();
			await this.#lists?.refresh();
		}
	}

	#syncReply(): void {
		const reply = this.#reply;
		if (!reply) return;
		this.phase = reply.phase;
		this.notice = reply.notice;
		this.messages = reply.messages;
		this.moveTargets = this.#targets();
		this.cut = reply.cut;
		this.threadTitle = oneLine(reply.messages[0]?.content.subject) || 'No subject';
		// Assigned only when they differ, so what the person is typing is never written back under the caret.
		if (this.to !== reply.to) this.to = reply.to;
		if (this.subject !== reply.subject) this.subject = reply.subject;
		if (this.body !== reply.body) this.body = reply.body;
		this.replyFiles = reply.draft?.files ?? [];
		this.cc = reply.draft?.cc.join(', ') ?? '';
		this.bcc = reply.draft?.bcc.join(', ') ?? '';
		this.replyHeld = reply.held !== null;
		this.draftLine = !reply.draft
			? 'Not saved yet'
			: reply.saved
				? `Draft saved, from ${reply.draft.from ?? 'your account'}`
				: (reply.phase !== 'sent' && reply.replacementWarning) || 'Changed since it was saved';
		this.guard.recheck();
	}

	#syncReading(): void {
		const reading = this.#reading;
		if (!reading) return;
		this.views = reading.messages;
		this.recordsNote = reading.recordsFailed
			? `Records about this thread could not be read: ${reading.recordsFailed.text}`
			: '';
	}

	#syncLists(): void {
		const lists = this.#lists;
		if (!lists) return;
		this.summary = lists.summary;
		this.limits = lists.limits;
		this.waitingCount = lists.waitingCount;
		this.mailboxes = lists.mailboxes;
		this.rows = lists.rows;
		this.listTitle = lists.title;
		this.listLoading = lists.loading;
		this.listMore = lists.more;
		if (this.view.view === 'inbox' || this.view.view === 'mailbox')
			this.#pruneChoice(
				new Map(lists.rows.map((row) => [`t${row.thread}:${row.account}`, row.account])),
				lists.loading,
				lists.readFailed,
				lists.failedAccounts
			);
		this.moveTargets = this.#targets();
		this.#unknown?.take(lists.status, lists.addresses);
		this.#syncUnknown();
		if (this.view.view === 'inbox' || this.view.view === 'mailbox') this.#say(lists.notice);
	}

	/** A view's notice: a refusal as "Not done", in the danger tone, with Retry when it offers it; a note as itself. */
	#say(notice: Explained | null): void {
		this.#said = notice;
		this.viewNotice = !notice
			? ''
			: notice.tone === 'info'
				? notice.text
				: `Not done: ${notice.text}`;
		this.viewTone = notice && notice.tone !== 'info' ? 'danger' : 'info';
		this.canRetry = notice?.offer === 'retry';
		this.canOpenWaiting = notice?.offer === 'waiting';
		this.canOpenReplysets = notice?.offer === 'replysets';
	}

	/**
	 * The notice on screen said again, if it is dated by its answer: its time against the time now, so past midnight it has
	 * its date, on whichever view says it, the story view's create included (F7k re-check 45, finding 299).
	 */
	#sayAgain(): void {
		if (this.#said?.at !== undefined) this.#say(this.#said);
	}

	/** Retry, for a refusal that offers it: the view's reads again. */
	retry(): void {
		this.canRetry = false;
		if (this.view.view === 'search') void this.#search?.refresh();
		else if (this.view.view === 'operation') void this.#operation?.refresh();
		else if (this.view.view === 'waiting') void this.#waiting?.refresh();
		else if (this.view.view === 'screening') void this.#screening?.refresh();
		else if (this.view.view === 'stories') void this.#stories?.openList();
		else if (this.view.view === 'story') void this.#stories?.openStory(this.view.story);
		else if (this.view.view === 'drafts' || this.view.view === 'draft')
			void this.#drafts?.retry(this.view.view === 'draft' ? this.view.draft : undefined);
		else if (this.view.view === 'replysets' || this.view.view === 'replyset')
			void this.#replysets?.retry(this.view.view === 'replyset' ? this.view.replyset : undefined);
		else if (this.view.view !== 'thread') void this.#lists?.open(this.view);
	}

	#syncSearch(): void {
		const search = this.#search;
		if (!search) return;
		this.hits = search.hits;
		this.searchLoading = search.loading;
		this.searchMore = search.more;
		if (this.view.view === 'search') {
			this.#pruneChoice(
				new Map(search.hits.map((hit) => [`m${hit.message}`, hit.account])),
				search.loading,
				search.readFailed
			);
			this.#say(search.notice);
		}
	}

	typeThread(value: string): void {
		this.threadText = value;
	}

	openTyped(): void {
		const thread = threadOfRoute(`thread/${this.threadText.trim()}`);
		if (thread === null || !this.#reply) {
			this.#say({ code: 'NOT_A_THREAD', text: 'A thread is opened by its number', offer: 'none' });
			return;
		}
		// A thread opened again by its number is read again, as F6 did.
		if (this.view.view === 'thread' && this.view.thread === thread) this.#shown = null;
		this.go(`thread/${thread}`);
	}

	toggleSnoozed(): void {
		if (this.view.view !== 'mailbox') return;
		this.go(pathOf({ ...this.view, snoozed: !this.view.snoozed }));
	}

	nextPage(): void {
		void this.#lists?.next();
	}

	typeQuery(value: string): void {
		this.query = value;
	}

	/** A new search: what was chosen among the last one's hits is forgotten, so no action reaches mail no longer shown. */
	runSearch(): void {
		this.#clearChoice();
		void this.#search?.run(this.query);
	}

	nextHits(): void {
		void this.#search?.next();
	}

	readMessage(message: number, more: boolean): void {
		void this.#reading?.read(message, more);
	}

	/** Shows a message as text, or as its sender laid it out again. */
	showAsText(message: number, asText: boolean): void {
		this.#reading?.showAsText(message, asText);
	}

	/** The frame could not show a message's HTML: its text is shown instead. */
	unframed(message: number): void {
		this.#reading?.unframed(message);
	}

	/** Whether this Loam can give the person a file (#6082); an older one cannot, and the files are only named. */
	get savesFiles(): boolean {
		return this.context?.files !== undefined;
	}

	/** Saves a message's file where the person chooses. Called as their click is handled, which Loam requires. */
	saveFile(message: number, place: string): void {
		const files = this.context?.files;
		if (files) this.#reading?.saveFile(message, place, files);
	}

	stopSaving(message: number, place: string): void {
		this.#reading?.stopSaving(message, place);
	}

	withdrawRecord(record: number): void {
		void this.#reading?.withdrawRecord(record);
	}

	type(field: 'to' | 'subject' | 'body', value: string): void {
		this[field] = value;
		this.#reply?.edit(field, value);
	}

	save(): void {
		void this.#reply?.save();
	}

	send(): void {
		void this.#reply?.send();
	}
	// The changes of 4.1.

	/** What is chosen, in words. */
	get choiceLine(): string {
		if (this.chosenAll > 0)
			return `All ${this.chosenAll} ${this.chosenAll === 1 ? 'message' : 'messages'} here are chosen`;
		const n = this.chosen.length;
		if (n > 0) return `${n} chosen`;
		return this.view.view === 'search' || this.view.view === 'story'
			? 'Choose messages to change them'
			: 'Choose threads to change them';
	}

	get operationTitle(): string {
		return this.view.view === 'operation' ? `Change ${this.view.operation}` : '';
	}

	get opActionText(): string {
		const words: Record<Action, string> = {
			resume: 'Resume',
			undo: 'Undo',
			cancel: 'Cancel',
			approve: 'Approve',
			none: '',
		};
		return words[this.opAction];
	}

	isChosen(key: string): boolean {
		return this.chosen.some((pick) => pick.key === key);
	}

	/** A thread of a list, chosen or not, under the account of the mailbox that lists it. */
	chooseThread(row: ThreadRow, on: boolean): void {
		this.#choose(
			{ key: `t${row.thread}:${row.account}`, account: row.account, thread: row.thread },
			on
		);
	}

	/** A story's member, chosen or not, under its own account (E6). */
	chooseMember(member: MemberRow, on: boolean): void {
		this.#choose(
			{ key: `m${member.message}`, account: member.account, message: member.message },
			on
		);
	}

	/** A search hit, chosen or not, under its own account (E6). */
	chooseHit(hit: HitRow, on: boolean): void {
		this.#choose({ key: `m${hit.message}`, account: hit.account, message: hit.message }, on);
	}

	#choose(pick: KeyedChoice, on: boolean): void {
		this.#changes?.forget();
		const others = this.chosen.filter((each) => each.key !== pick.key);
		this.chosen = on ? [...others, pick] : others;
		this.moveTargets = this.#targets();
	}

	#clearChoice(): void {
		this.chosen = [];
		this.#changes?.forget();
		this.moveTargets = this.#targets();
	}

	/** Drops picks that left the list on refresh, so no action reaches mail no longer shown (#6734). */
	#pruneChoice(
		shown: ReadonlyMap<string, number | null>,
		loading: boolean,
		failed: boolean,
		failedAccounts?: ReadonlySet<number>
	): void {
		const kept = pruneChosen(this.chosen, shown, { loading, failed, failedAccounts });
		if (kept === this.chosen) return;
		this.#changes?.prune();
		this.chosen = [...kept];
		this.moveTargets = this.#targets();
	}

	clearChoice(): void {
		this.#clearChoice();
	}

	/** Whether "all of these" can be chosen here: a list of a whole mailbox, or a search, by a selection of its query. */
	get canChooseAll(): boolean {
		const view = this.view;
		if (view.view === 'search') return this.hits.length > 0;
		if (view.view === 'story') return this.storyMembers.length > 0;
		return (
			(view.view === 'inbox' || (view.view === 'mailbox' && !view.snoozed)) && this.rows.length > 0
		);
	}

	async chooseAll(): Promise<void> {
		const changes = this.#changes;
		if (!changes) return;
		this.chosen = [];
		const failed = await changes.selectAll(
			scopesOf(this.view, this.#lists?.status ?? null, this.#search?.searched ?? '')
		);
		if (failed) this.#say(failed);
		this.moveTargets = this.#targets();
	}

	/** What the actions act on: the picks, or in V2 the thread on screen, each message under its own account. */
	#picks(): Chosen[] {
		const view = this.view;
		return view.view === 'thread'
			? [{ account: null, thread: view.thread, each: true }]
			: this.chosen;
	}

	/** The choice's accounts, as Move needs them: in V2 those of the thread's messages read so far. */
	#accounts(): Array<number | null> {
		return this.view.view === 'thread'
			? this.messages.map((message) => message.account ?? null)
			: choiceAccounts(this.#changes?.selected ?? [], this.chosen);
	}

	/** The mailboxes Move offers, of the one account the choice is in. */
	#targets(): MailboxItem[] {
		return targetsOf(this.#lists?.mailboxes ?? [], accountOf(this.#accounts()));
	}

	/**
	 * Makes a change of the choice. `Changes.perform` holds one busy guard from reading the picks to the last call, so
	 * every action is off meanwhile, and a choice changed meanwhile changes nothing.
	 */
	async change(kind: ChangeKind, mailbox?: number): Promise<void> {
		const changes = this.#changes;
		if (!changes || changes.busy || this.#waiting?.acting) return;
		if (this.view.view !== 'thread' && this.chosen.length === 0 && changes.selected.length === 0)
			return;
		const shown = this.#shown;
		const selection = changes.selection;
		const account = accountOf(this.#accounts());
		const acted = await changes.perform(
			kind === 'move' ? { kind, mailbox, ...(account !== null ? { account } : {}) } : { kind },
			this.#picks()
		);
		if (!acted) return;
		if (this.#shown === shown && changes.selection === selection) this.#clearChoice();
		await this.#refresh(true);
	}

	moveChosen(value: string): void {
		const mailbox = Number(value);
		if (Number.isInteger(mailbox) && mailbox > 0) void this.change('move', mailbox);
	}

	async undo(): Promise<void> {
		if (this.#waiting?.acting) return;
		await this.#changes?.undo();
		await this.#refresh(true);
	}

	async approve(operation: number): Promise<void> {
		if (this.#waiting?.acting) return;
		await this.#changes?.approve(operation);
		await this.#refresh(true);
	}

	async dismissWaiting(operation: number): Promise<void> {
		if (this.#waiting?.acting) return;
		await this.#changes?.dismiss(operation);
		await this.#refresh(true);
	}

	// V6: Waiting for you.

	async approveProposal(operation: number): Promise<void> {
		await this.#waiting?.approveProposal(operation);
		if (await this.#lists?.readStatus()) this.#syncLists();
	}

	async dismissProposal(operation: number): Promise<void> {
		await this.#waiting?.dismissProposal(operation);
		if (await this.#lists?.readStatus()) this.#syncLists();
	}

	async dismissSuggestion(suggestion: number): Promise<void> {
		await this.#waiting?.dismissSuggestion(suggestion);
		if (await this.#lists?.readStatus()) this.#syncLists();
	}

	async dismissStory(story: number): Promise<void> {
		await this.#waiting?.dismissStory(story);
		if (await this.#lists?.readStatus()) this.#syncLists();
	}

	async acceptSuggestion(suggestion: number): Promise<void> {
		await this.#waiting?.acceptSuggestion(suggestion);
		if (await this.#lists?.readStatus()) this.#syncLists();
	}

	// V4: Screening.

	get screeningChoiceLine(): string {
		const n = this.screeningChosen;
		if (n === 0) return 'Choose Screen in or Block for each sender, then Decide';
		return `${n} ${n === 1 ? 'sender' : 'senders'} chosen, of at most ${MOST_DECISIONS} at once`;
	}

	chooseSender(sender: number, decision: SenderDecision): void {
		this.#screening?.choose(sender, decision);
	}

	clearSenders(): void {
		this.#screening?.clear();
	}

	async decideSenders(): Promise<void> {
		if (this.changing || this.#waiting?.acting) return;
		await this.#screening?.decide();
		if (await this.#lists?.readStatus()) this.#syncLists();
	}

	moreScreeningMail(): void {
		void this.#screening?.nextMail();
	}

	dismissScreeningSuggestion(suggestion: number): void {
		void this.#screening?.dismissSuggestion(suggestion);
	}

	#syncScreening(): void {
		const view = this.#screening;
		if (!view) return;
		syncScreening(this, view);
		if (this.view.view === 'screening') this.#say(view.notice);
	}

	// V5: Stories.

	moreStories(): void {
		void this.#stories?.nextStories();
	}

	moreMembers(): void {
		void this.#stories?.nextMembers();
	}

	unsubscribeMember(message: number): void {
		if (this.changing) return;
		void this.#stories?.unsubscribe(message);
	}

	async dismissOpenStory(): Promise<void> {
		const stories = this.#stories;
		if (!stories) return;
		const stamp = this.guard.stamp;
		await stories.dismiss();
		// Back to the list only as the guard's check allows as it goes (#4338, review pass 4's sweep).
		if (stories.dismissed && this.guard.may(stamp)) this.go('stories');
	}

	#syncStories(): void {
		const view = this.#stories;
		if (!view) return;
		syncStories(this, view);
		if (this.view.view === 'story')
			this.#pruneChoice(
				new Map(view.members.map((member) => [`m${member.message}`, member.account])),
				view.loading,
				view.membersReadFailed
			);
		if (this.view.view === 'stories' || this.view.view === 'story') this.#say(view.notice);
	}

	// V8: Drafts (F7i).

	/** A new message, written in V8 at `drafts` until its first save makes it a draft. */
	newMessage(): void {
		this.guard.cancel(); // Another composition: an open asked of before is no longer wanted (finding 14).
		// "All drafts" opens the list again from the message being written.
		this.#shown = null;
		void this.#drafts?.compose();
	}

	typeDraft(field: 'to' | 'cc' | 'bcc' | 'subject' | 'body', value: string): void {
		const names = {
			to: 'draftTo',
			cc: 'draftCc',
			bcc: 'draftBcc',
			subject: 'draftSubject',
			body: 'draftBody',
		} as const;
		this[names[field]] = value;
		this.#drafts?.edit(field, value);
	}

	chooseDraftAccount(value: string): void {
		const account = Number(value);
		if (Number.isInteger(account) && account > 0) this.#drafts?.chooseAccount(account);
	}

	changeFile(reply: boolean, choice: File | string): void {
		const view = reply ? this.#reply : this.#drafts;
		void view?.changeFile(choice);
	}

	saveDraft(): void {
		void this.#drafts?.save();
	}

	sendDraft(): void {
		void this.#drafts?.send();
	}

	discardDraft(draft: number): void {
		void this.#drafts?.discard(draft);
	}

	restoreDraft(draft: number): void {
		void this.#drafts?.restore(draft);
	}

	discardOpenDraft(): void {
		if (this.view.view === 'draft') void this.#drafts?.discard(this.view.draft);
	}

	restoreOpenDraft(): void {
		if (this.view.view === 'draft') void this.#drafts?.restore(this.view.draft);
	}

	moreDrafts(discarded: boolean): void {
		void this.#drafts?.more(discarded);
	}

	#syncDrafts(): void {
		const view = this.#drafts;
		if (!view) return;
		syncDrafts(this, view);
		if (this.view.view === 'drafts' || this.view.view === 'draft') this.#say(view.notice);
		this.guard.recheck();
	}

	// V1's sends of unknown outcome (F7i).

	/**
	 * Settles a send of unknown outcome (`mail-outbound-settle`, E7), then reads again what it affects: the status, and
	 * the draft wherever V8 or V2's reply shows it.
	 */
	async settleSend(outbound: number, went: boolean): Promise<void> {
		const settled = await this.#unknown?.settle(outbound, went);
		if (settled)
			settledInto(settled, went, { sends: this.#sends, drafts: this.#drafts, reply: this.#reply });
		if (await this.#lists?.readStatus()) this.#syncLists();
	}

	#syncUnknown(): void {
		const view = this.#unknown;
		if (!view) return;
		this.unknownRows = view.rows;
		this.unknownMore = view.more;
		this.unknownOutcome = view.outcome;
		this.unknownBusy = view.acting;
	}

	// V2's snooze (F7i).

	typeSnoozeDay(value: string): void {
		this.snoozeDay = value;
	}

	snoozeThread(): void {
		void this.#snooze?.snooze(this.snoozeDay);
	}

	endSnooze(): void {
		void this.#snooze?.end();
	}

	#syncSnooze(): void {
		const view = this.#snooze;
		if (!view) return;
		this.snoozeNote = view.notice ? `Not done: ${view.notice.text}` : view.note;
		this.snoozeBusy = view.acting;
		const { min, max } = view.range;
		this.snoozeMin = min;
		this.snoozeMax = max;
	}

	// V9: Reply sets (F7k).

	moreReplysets(): void {
		void this.#replysets?.next();
	}

	typeReplysetShared(value: string): void {
		this.replysetShared = value;
		this.#replysets?.typeShared(value);
	}

	typeReplysetAnswer(question: number, value: string): void {
		this.#replysets?.typeAnswer(question, value);
	}

	typeReplysetReply(reply: number, value: string): void {
		this.#replysets?.typeReply(reply, value);
	}

	saveReplysetAnswers(): void {
		void this.#replysets?.saveSet();
	}

	saveReplysetReply(reply: number): void {
		void this.#replysets?.saveReply(reply);
	}

	/** Handles `batch-review-preview` from `<loam-batch-review>` (Mail step F9b). */
	onBatchReviewPreview(
		event: CustomEvent<{
			copy: string | number;
			revision: number;
			part: number;
			ids: readonly (number | string)[];
		}>
	): void {
		if (!event.detail) return;
		void this.#replysets?.previewPart(event.detail);
	}

	/** Handles `batch-review-act` from `<loam-batch-review>` (Mail step F9b). */
	onBatchReviewAct(
		event: CustomEvent<{
			copy: string | number;
			revision: number;
			part: number;
			ids: readonly (number | string)[];
		}>
	): void {
		if (!event.detail) return;
		void this.#replysets?.actPart(event.detail);
	}

	/** Handles `batch-review-edit` from `<loam-batch-review>`: focuses the reply's editor in Mail. */
	onBatchReviewEdit(event: CustomEvent<{ copy: string | number; id: number | string }>): void {
		const id = event.detail?.id;
		if (id === undefined) return;
		const field = this.shadowRoot?.querySelector(
			`.reply-text[label="Reply ${id}, as written"]`
		) as HTMLElement | null;
		field?.scrollIntoView?.({ block: 'nearest' });
		field?.focus?.();
	}

	/** Discards the draft kept on a reply being sent or of unknown outcome, that draft alone (F7k finding 111). */
	discardReplysetKept(reply: number): void {
		this.#replysets?.discardKept(reply);
	}

	/**
	 * Check again (a status read), cancel the send Loam's question waits on, discard the writing kept apart, or use writing
	 * typed on an earlier copy of the set on the one shown (F7k, finding 268).
	 */
	replysetAct(what: 'recheck' | 'cancelSend' | 'discardUnsent' | 'useEarlier'): void {
		void this.#replysets?.[what]();
	}

	/** Whether a reply set can be started here: from the story shown, or from messages chosen in a search or a story. */
	get canStartReplySet(): boolean {
		const view = this.view.view;
		if (view !== 'story' && view !== 'search') return false;
		if (this.chosenAll > 0) return false;
		return this.chosen.length > 0 || (view === 'story' && !!this.storyCard);
	}

	get startReplySetText(): string {
		const n = this.chosen.length;
		return n > 0
			? `Answer ${n === 1 ? 'this message' : `these ${n} messages`} as a reply set`
			: 'Answer this story as a reply set';
	}

	/**
	 * Starts a reply set (`mail-replyset-create`, 3.1) from the messages chosen, all of one account, or else from the
	 * story shown, without questions, and opens it in V9.
	 */
	async startReplySet(): Promise<void> {
		const view = this.#replysets;
		if (!view || !this.canStartReplySet) return;
		const from = setSource(this.chosen, this.view.view === 'story' ? this.view.story : null);
		if (from === null) return;
		if ('code' in from) {
			this.#say(from);
			return;
		}
		// Opened only from where it was started: a set opened meanwhile keeps what is typed in it (re-check 3, finding 23);
		// and only as the guard's check allows as it opens: no open asked for since, Mail connected, none held (finding 30).
		const shown = this.#shown;
		const visit = this.#visit;
		const stamp = this.guard.stamp;
		const here = () => this.#shown === shown && this.#visit === visit;
		const made = await view.create(from, here);
		// A press while the first create runs is answered by that one, which navigates once (F7k review, finding 6).
		if (made === null) return;
		if ('failure' in made) {
			if (here()) this.#say(made.failure);
		} else if (!made.elsewhere && this.guard.may(stamp)) this.go(`replyset/${made.replyset}`);
	}

	#syncReplysets(): void {
		const view = this.#replysets;
		if (!view) return;
		this.#replysetShape = syncReplysets(this, view, this.#replysetShape);
		if (this.view.view === 'replysets' || this.view.view === 'replyset') this.#say(view.notice);
		this.guard.recheck();
	}

	#syncWaiting(): void {
		const waiting = this.#waiting;
		if (!waiting) return;
		this.proposals = waiting.proposals;
		this.suggestions = waiting.suggestions;
		this.proposedStories = waiting.stories;
		this.waitingLoading = waiting.loading;
		this.waitingBusy = waiting.acting;
		this.waitingOutcome = waiting.outcome;
		this.waitingStoriesNote = waiting.storiesNote;
		if (this.view.view === 'waiting') this.#say(waiting.notice);
	}

	#syncChanges(): void {
		const changes = this.#changes;
		if (!changes) return;
		this.changing = changes.busy;
		this.outcomes = changes.outcomes;
		this.waiting = changes.waiting;
		this.canUndo = changes.last.length > 0 && !changes.busy;
		this.chosenAll = changes.selectedCount;
		this.moveTargets = this.#targets();
	}

	// V7.

	actOnOperation(): void {
		void this.#operation?.act();
	}

	#syncOperation(): void {
		const view = this.#operation;
		if (!view) return;
		this.opLines = view.lines;
		this.opAction = view.action;
		this.opUndoWaits = view.undoWaits;
		this.opNote = view.note;
		this.opBusy = view.loading || view.acting;
		if (this.view.view === 'operation') this.#say(view.notice);
		clearTimeout(this.#poll);
		// A change that outlasts its call: its progress is read again every two seconds while it runs.
		if (this.view.view === 'operation' && view.shouldPoll)
			this.#poll = setTimeout(() => void this.#operation?.refresh(), POLL_RUNNING_MS);
	}
}
for (const name of ELEMENT_FIELDS) observable(MailReply.prototype, name);

export async function defineMailElements(context: AppContextV1): Promise<void> {
	const { registry } = context;
	await FASTElement.define(MailReply, {
		name: 'mail-reply',
		template: mainTemplate,
		styles: mainStyles,
		registry,
		shadowOptions: { mode: 'open' as const, customElementRegistry: registry },
	});
}
