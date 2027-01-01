/**
 * @fileoverview V8, Drafts (the app's amendment, section 4; job 2; step F7i), apart from its element so a test can drive
 * it with a scripted client. It lists the open drafts and the discarded ones with when each goes (`mail-draft-list`),
 * shows one whole (`mail-draft-show`), with each recipient's basis in the app's words and `new` marked (section 6,
 * A6) and a reply's differing Reply-To, writes a new message (`mail-draft-create`, from the account the person picks
 * when there is more than one, and answering nothing), saves changes by the revision it read (`mail-draft-update`),
 * discards and restores (`mail-draft-discard`, `-restore`), and sends (`draft-send.ts`): the held `mail-draft-send`,
 * which Loam confirms with `mail-draft-show`'s preview, refused here before any call for a draft past what Loam shows
 * whole (5.3, `ceiling.ts`). Each send's outcome is the shared `Sends` record, which F6's reply reads too. The view
 * holds view state only: what is typed before it is saved (section 7).
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { pastCeiling } from './ceiling.js';
import { changeFile, type DraftFile, REMOVAL_CONFLICT } from './draft-files.js';
import { Sends, type Sent, sendDraft, WAITING_TEXT } from './draft-send.js';
import { type Explained, explain } from './errors.js';
import { addressesOf, type MailClient } from './reply.js';
import { outcomeUnknown } from './replyset-outcome.js';
import { dateOf, oneLine } from './text.js';

/** `mail-draft-show`'s result, and `-create`, `-update`, `-discard` and `-restore`'s, the fields the view reads. */
export interface DraftData {
	draft: number;
	revision: number;
	state: string;
	account?: number;
	/** The address the account signs in with: the person's own. */
	from?: string | null;
	answers?: number | null;
	recipients?: number;
	updatedAt?: number;
	discardedAt?: number | null;
	goesAt?: number | null;
	content: {
		trust?: string;
		files?: DraftFile[];
		to?: string[];
		cc?: string[];
		bcc?: string[];
		subject?: string;
		body?: string;
		snippet?: string;
	};
	recipientBasis?: { to?: string[]; cc?: string[]; bcc?: string[] };
	replyToDiffers?: boolean;
}

/** One draft of a list, as V8 shows it: every value from the draft (content) made safe to show as one line. */
export interface DraftRow {
	draft: number;
	revision: number;
	subject: string;
	to: string;
	/** Engine facts: the account it is sent from, when it changed, and for a discarded one when it goes. */
	about: string;
	discarded: boolean;
	/** The outcome of a send asked of it, while it describes the draft as listed. */
	note: string;
	/** True while a send of it waits or holds it: Discard would only be refused. */
	waiting: boolean;
}

/** One recipient of the draft shown, with its basis (the engine's fact) in the app's words. */
export interface RecipientLine {
	field: 'To' | 'Cc' | 'Bcc';
	address: string;
	basis: string;
	/** True for `new`: an address the person has never written to (section 6, plugin Q2 (a)). */
	isNew: boolean;
}

/** An account a new message can be sent from. */
export interface SendingAccount {
	account: number;
	address: string;
}

export type DraftsMode = 'list' | 'draft' | 'new';

const LIST_PAGE = 50;

/** Said beside a reply whose answered message asks for replies elsewhere (section 6, as V2 says it). */
export const REPLY_TO_WORDS =
	"The message this answers asks for replies at an address other than its sender's: check who it goes to";

/** A recipient's basis in the app's own words. */
export function basisWords(basis: string | undefined): string {
	if (basis === 'own') return 'Your own address';
	if (basis === 'thread') return 'In the thread it answers';
	if (basis === 'written-to') return 'You have written to them';
	if (basis === 'new') return 'New: you have never written to them';
	return basis ? oneLine(basis) : 'Not checked yet: save to see why it is allowed';
}

/** Each recipient of a draft with its basis, the engine's parallel lists read side by side. */
export function recipientLinesOf(data: DraftData | null): RecipientLine[] {
	if (!data) return [];
	const lines: RecipientLine[] = [];
	for (const [key, field] of [
		['to', 'To'],
		['cc', 'Cc'],
		['bcc', 'Bcc'],
	] as const) {
		const addresses = data.content[key] ?? [];
		const bases = data.recipientBasis?.[key] ?? [];
		addresses.forEach((address, index) => {
			const basis = bases[index];
			lines.push({
				field,
				address: oneLine(address),
				basis: basisWords(basis),
				isNew: basis === 'new',
			});
		});
	}
	return lines;
}

export function draftRowOf(data: DraftData, sends?: Sends): DraftRow {
	const discarded = data.state === 'discarded';
	const about = [
		data.from ? `From ${oneLine(data.from)}` : '',
		data.answers ? 'A reply' : 'A new message',
		discarded
			? `Discarded; it goes ${dateOf(data.goesAt) || 'within 30 days'}`
			: `Changed ${dateOf(data.updatedAt)}`,
	]
		.filter(Boolean)
		.join(' · ');
	const waiting = sends?.holding(data.draft, data.revision) ?? null;
	return {
		draft: data.draft,
		revision: data.revision,
		subject: oneLine(data.content.subject ?? '') || 'No subject',
		to: (data.content.to ?? []).map(oneLine).join(', ') || 'No recipients yet',
		about,
		discarded,
		note:
			waiting && waiting.kind !== 'sent' && waiting.kind !== 'unknown'
				? WAITING_TEXT
				: (sends?.recordText(data) ?? ''),
		waiting: waiting !== null,
	};
}

/** V8's state, reads and actions. */
export class DraftsView {
	readonly #client: MailClient;
	readonly #changed: () => void;
	/** Told the id of a new message once its first save made it a draft, so the route can name it. */
	readonly #created: (draft: number) => void;
	/** Each draft's send, shared with F6's reply. */
	readonly #sends: Sends;
	/** Counts what V8 shows: opening the list, a draft or a new message starts anew, and an older read is dropped. */
	#epoch = 0;
	/** Counts the list's readers: the latest owns its rows. */
	#token = 0;
	/** Counts the draft's readers: a read applies only if it is the newest and no edit or action began since. */
	#reads = 0;
	/** The action running, so only it releases `acting`, whatever the person opened since. */
	#action = 0;
	/** Whether V8 is on screen. */
	#open = false;
	#cursors: { open: string | null; discarded: string | null } = { open: null, discarded: null };
	/** The lists, as the engine returned them. */
	#openDrafts: DraftData[] = [];
	#binned: DraftData[] = [];
	/** What the last action did, in the person's words, said before the send's record. */
	#note = '';
	/**
	 * Whether the person typed in the editor since it opened its item or this view's own save of it was answered saved
	 * (#4338). Set by any input, and cleared only then: never by a conflict, a refusal, a lost answer, a read or another
	 * view's write, so writing typed back to what was saved is still asked about.
	 */
	#dirty = false;
	/** Counts inputs, so a save's answer clears `#dirty` only when nothing was typed since it was submitted. */
	#inputs = 0;
	/** Whether this view's own save of the writing as it stands was answered of unknown outcome: Mail may hold it. */
	#maybe = false;
	/** Whether the editor is in the page: a held send is asked only while it is (#4338, finding 57). */
	attached = true;
	/** Set once an action's write is answered and only reads follow: no open waits for them (findings 42 and 49). */
	#rereading = false;
	/** The item the running action began on, a draft the list discards or restores included (finding 50). */
	#workingOn: number | 'new' | null = null;
	/** The draft the list discards or restores: opening it waits until that settles (finding 37). */
	mutating: { draft: number; restoring: boolean } | null = null;

	mode: DraftsMode = 'list';
	loading = false;
	acting = false;
	notice: Explained | null = null;
	draftsMore = false;
	discardedMore = false;
	/** The draft shown, as the engine last returned it. */
	draft: DraftData | null = null;
	/** The fields, as the person typed them. */
	to = '';
	cc = '';
	bcc = '';
	subject = '';
	body = '';
	/** True when the fields hold what the draft holds. */
	saved = true;
	/** Keep the warning beside Save even if a later file action replaces the notice. */
	replacementWarning = '';
	/** For a new message: the accounts it may be sent from, and the one chosen. */
	accounts: SendingAccount[] = [];
	account: number | null = null;
	/** Why Loam could not show this draft's send to confirm it, when it could not (5.3). */
	ceiling: Explained | null = null;

	constructor(
		client: MailClient,
		changed: () => void = () => {},
		created: (draft: number) => void = () => {},
		sends?: Sends
	) {
		this.#client = client;
		this.#changed = changed;
		this.#created = created;
		this.#sends = sends ?? new Sends(client, () => this.#changed());
	}

	/** The open drafts, each with its send's state as it stands now. */
	get drafts(): DraftRow[] {
		return this.#openDrafts.map((data) => draftRowOf(data, this.#sends));
	}

	/** The discarded drafts, with when each goes. */
	get discarded(): DraftRow[] {
		return this.#binned.map((data) => draftRowOf(data, this.#sends));
	}

	/** What the last action did, or how the draft's send stands, in the person's words. */
	get outcome(): string {
		if (this.#note) return this.#note;
		return this.mode === 'draft' && this.draft ? this.#sends.textFor(this.draft) : '';
	}

	/** Whether a send's answer or outcome still waits, so M45's focus and tick read V8 again (5.3). */
	get outstanding(): boolean {
		return this.#sends.outstanding;
	}

	/** Each recipient of the draft shown, with its basis; none for what is typed and not saved yet. */
	get recipients(): RecipientLine[] {
		return recipientLinesOf(this.draft);
	}

	/** Said beside the recipients of a reply whose answered message's Reply-To differs from its sender (section 6). */
	get replyTo(): string {
		return this.draft?.replyToDiffers === true ? REPLY_TO_WORDS : '';
	}

	/** Whether a send of the draft shown holds it: waiting for an answer, or sent, or of unknown outcome. */
	get waiting(): boolean {
		return (
			this.draft !== null && this.#sends.holding(this.draft.draft, this.draft.revision) !== null
		);
	}

	/**
	 * The item whose editor holds writing typed since it opened or was last saved by this view (`#dirty`): a draft by its
	 * id, or `'new'` for a new message. Opening another draft or the list lets it go, since V8 reads a draft again on
	 * opening it, so the element asks about that first (#4338). Null with none, and once V8's editor is left.
	 */
	get writing(): number | 'new' | null {
		return this.#dirty ? this.editor : null;
	}

	/** Whether Mail may already have saved the writing: this view's save of it was answered of unknown outcome (27). */
	get uncertain(): boolean {
		return this.#maybe;
	}

	/**
	 * The item of V8's editor that a save, send or discard began on and runs on until its write is answered, or null:
	 * leaving the editor waits for it, since it can still save what is typed (#4338, findings 13, 16, 49 and 50).
	 */
	get working(): number | 'new' | null {
		if (!this.acting || this.#rereading || this.#workingOn === null) return null;
		return this.#workingOn === this.editor ? this.editor : null;
	}

	/** The item of V8's editor on screen, saved or not: a draft by its id, `'new'`, or null in the list or elsewhere. */
	get editor(): number | 'new' | null {
		if (!this.#open || this.mode === 'list') return null;
		return this.draft ? this.draft.draft : 'new';
	}

	/** Whether the fields may be changed: an open draft, or a new message, with no action or send holding it. */
	get editable(): boolean {
		if (this.acting || this.waiting) return false;
		if (this.mode === 'new') return true;
		return this.mode === 'draft' && this.draft?.state === 'open';
	}

	/** Opens `drafts`: sends that settled, then the open drafts and the discarded ones. */
	async openList(): Promise<void> {
		const epoch = this.#enter('list');
		this.#openDrafts = [];
		this.#binned = [];
		this.#changed();
		await this.#readList(epoch);
	}

	/** Opens `draft/<id>`: sends that settled, then the draft whole. */
	async openDraft(draft: number): Promise<void> {
		const epoch = this.#enter('draft');
		this.draft = null;
		this.#fill(null);
		this.#changed();
		try {
			await this.#sends.reconcile(() => epoch === this.#epoch);
			if (epoch !== this.#epoch) return;
			await this.#read(epoch, draft, true);
		} finally {
			this.#release(epoch);
		}
	}

	/** A new message: the accounts it may be sent from, read; nothing is saved until Save or Send. */
	async compose(): Promise<void> {
		const epoch = this.#enter('new');
		this.draft = null;
		this.#fill(null);
		this.saved = false;
		this.accounts = [];
		this.account = null;
		this.#changed();
		try {
			await this.#readAccounts(epoch);
		} finally {
			this.#release(epoch);
		}
	}

	/** Leaves V8: a read in flight drops its result, and a send whose preview is still read is never asked. */
	close(): void {
		this.#epoch++;
		this.#open = false;
		this.loading = false;
		this.notice = null;
		this.#changed();
	}

	/** Reads V8 again (M45): answers that settled, then the list, or the draft when nothing typed would be lost. */
	async refresh(): Promise<void> {
		if (!this.#open || this.acting) return;
		const epoch = this.#epoch;
		if (this.mode === 'list') {
			await this.#readList(epoch);
			return;
		}
		await this.#sends.reconcile(() => epoch === this.#epoch && !this.acting);
		if (this.mode !== 'draft' || !this.draft || !this.saved || epoch !== this.#epoch || this.acting)
			return;
		await this.#read(epoch, this.draft.draft, true);
		this.#changed();
	}

	/**
	 * Retry, for a refusal that offers it: the read that failed, in the mode on screen. What the person typed is never
	 * cleared: a write that failed stays to Save again.
	 */
	async retry(target?: number): Promise<void> {
		if (this.acting) return;
		const epoch = this.#epoch;
		this.notice = null;
		if (this.mode === 'list') {
			await this.openList();
			return;
		}
		if (this.mode === 'new') {
			if (this.accounts.length === 0) {
				this.loading = true;
				try {
					await this.#readAccounts(epoch);
				} finally {
					this.#release(epoch);
				}
			} else this.#say(epoch, 'What you typed is kept: press Save to try again');
			return;
		}
		if (!this.draft) {
			if (target !== undefined) await this.openDraft(target);
			return;
		}
		if (!this.saved) {
			this.#say(epoch, 'What you typed is kept: press Save to try again');
			return;
		}
		await this.#read(epoch, this.draft.draft, true);
		this.#changed();
	}

	/** The next page of the open drafts, or of the discarded ones. */
	async more(discarded: boolean): Promise<void> {
		const cursor = discarded ? this.#cursors.discarded : this.#cursors.open;
		if (this.loading || cursor === null) return;
		const epoch = this.#epoch;
		const token = ++this.#token;
		this.loading = true;
		this.#changed();
		try {
			const read = await this.#page(discarded, cursor);
			if (epoch !== this.#epoch || token !== this.#token) return;
			if ('failure' in read) {
				this.notice = read.failure;
				return;
			}
			this.#next(discarded, read.next);
			if (discarded) this.#binned = [...this.#binned, ...read.rows];
			else this.#openDrafts = [...this.#openDrafts, ...read.rows];
		} finally {
			if (epoch === this.#epoch && token === this.#token) {
				this.loading = false;
				this.#changed();
			}
		}
	}

	chooseAccount(account: number): void {
		if (this.mode !== 'new' || this.acting) return;
		if (this.accounts.some((each) => each.account === account)) this.account = account;
		this.#changed();
	}

	/** A field the person typed in; refused while the draft cannot be changed. A read begun before is dropped. */
	edit(field: 'to' | 'cc' | 'bcc' | 'subject' | 'body', value: string): void {
		if (!this.editable || this[field] === value) return;
		this.#reads++;
		this[field] = value;
		this.saved = false;
		this.#dirty = true;
		this.#inputs++;
		this.#maybe = false;
		this.ceiling = null;
		this.#changed();
	}

	async changeFile(choice: File | string): Promise<void> {
		if (!this.editable) return;
		const epoch = this.#epoch;
		const current = () => epoch === this.#epoch && this.#open && this.attached;
		const removing = typeof choice === 'string';
		const action = this.#begin(removing ? 'Removing file' : 'Attaching file', this.editor);
		let note = '';
		try {
			// Removing a file may be what makes the unsaved edits fit.
			if (!removing && !(await this.#save(epoch))) return;
			if (!this.draft || !current()) return;
			const { draft, revision } = this.draft;
			const result = await changeFile(this.#client, draft, revision, choice, current);
			if (epoch !== this.#epoch) return;
			if (!result.success || !result.data?.content) {
				const refusal = explain(result, 'change');
				if (refusal.offer === 'reread') {
					const shown = await this.#readAfter(draft);
					if (!current()) return;
					if (shown.success && shown.data) {
						this.#take(shown.data, this.saved);
						if (
							removing &&
							!this.saved &&
							shown.data.state === 'open' &&
							shown.data.revision !== revision
						) {
							this.replacementWarning = REMOVAL_CONFLICT;
							this.notice = {
								code: refusal.code,
								text: 'Could not remove the file. Check the updated file list',
								offer: 'none',
							};
							return;
						}
					}
				}
				this.notice = refusal;
				return;
			}
			this.#take(result.data, false);
			note = removing ? 'File removed' : 'File attached';
		} finally {
			if (epoch === this.#epoch) this.#note = note;
			this.#end(action);
		}
	}

	/** Saves what is typed: a new message becomes a draft on its first save, and a draft is updated by its revision. */
	async save(): Promise<boolean> {
		if (!this.editable) return false;
		const epoch = this.#epoch;
		const action = this.#begin('Saving the draft', this.editor);
		try {
			const done = await this.#save(epoch);
			if (epoch === this.#epoch) this.#note = done ? 'Draft saved' : '';
			return done;
		} finally {
			this.#end(action);
		}
	}

	/**
	 * Send: what is typed is saved first, then the held send by the revision saved, through Loam's confirmation (5.3,
	 * `draft-send.ts`). A draft past what Loam shows whole is refused in words before any call. Once asked, the outcome
	 * is the shared record, kept whatever the person opens meanwhile.
	 */
	async send(): Promise<void> {
		if (!this.editable) {
			if (this.waiting) this.#refuse(WAITING_TEXT);
			return;
		}
		const epoch = this.#epoch;
		const action = this.#begin('Saving the draft', this.editor);
		try {
			if (!(await this.#save(epoch)) || epoch !== this.#epoch || !this.draft) {
				if (epoch === this.#epoch) this.#note = '';
				return;
			}
			// Known past the ceiling, from the draft as read or as just saved: refused with no further call.
			if (this.ceiling) {
				this.#note = '';
				this.notice = this.ceiling;
				return;
			}
			const { draft, revision } = this.draft;
			const sent: Sent = await sendDraft(this.#client, this.#sends, draft, revision, {
				// Out of the page, nothing is asked, as on `main`; a save in flight still lands (finding 57).
				current: () => epoch === this.#epoch && this.#open && this.attached,
				checking: () => this.#say(epoch, 'Checking the draft'),
				asking: (data) => {
					if (epoch !== this.#epoch) return;
					this.#take(data, false);
					this.#note = '';
					this.#changed();
				},
				// Only reads follow: they hold no open of another draft (findings 49 and 79).
				reading: () => {
					if (action !== this.#action) return;
					this.#rereading = true;
					this.#changed();
				},
			});
			if (epoch !== this.#epoch) return;
			this.#note = '';
			if (sent.kind === 'left') return;
			if (sent.kind === 'waiting') this.#refuse(WAITING_TEXT);
			else if (sent.kind === 'past') {
				this.ceiling = sent.said;
				this.notice = sent.said;
			} else if (sent.kind === 'refused') this.notice = sent.said;
			else if (sent.kind === 'changed') this.#note = sent.text;
			if ('data' in sent && sent.data) this.#take(sent.data, true);
		} finally {
			if (action === this.#action) this.#rereading = false;
			this.#end(action);
		}
	}

	/** Discards a draft (`mail-draft-discard`): it is kept 30 days, and Restore brings it back until then. */
	async discard(draft: number): Promise<void> {
		await this.#putAside(draft, 'mail-draft-discard');
	}

	/** Restores a discarded draft (`mail-draft-restore`), at a new revision, so nothing asked before can send it. */
	async restore(draft: number): Promise<void> {
		await this.#putAside(draft, 'mail-draft-restore');
	}

	/**
	 * A send of `draft` was settled in V1 (E7), leaving it at `revision` (the shared record already says so). The draft
	 * shown is read again only when nothing typed or asked would be lost: an editor with unsaved typing, or one already
	 * at that revision or after, is left as it is.
	 */
	settled(draft: number, revision: number): void {
		const shown = this.draft;
		if (
			this.#open &&
			this.mode === 'draft' &&
			shown?.draft === draft &&
			shown.revision < revision &&
			this.saved &&
			!this.acting
		)
			void this.#read(this.#epoch, draft, true).then(() => this.#changed());
		this.#changed();
	}

	async #putAside(
		draft: number,
		command: 'mail-draft-discard' | 'mail-draft-restore'
	): Promise<void> {
		const known =
			this.draft?.draft === draft
				? this.draft
				: [...this.#openDrafts, ...this.#binned].find((each) => each.draft === draft);
		if (this.#sends.holding(draft, known?.revision ?? Number.NEGATIVE_INFINITY)) {
			this.#refuse(WAITING_TEXT);
			return;
		}
		if (this.acting) return;
		const epoch = this.#epoch;
		this.mutating = { draft, restoring: command === 'mail-draft-restore' }; // Set before the guard hears.
		const action = this.#begin(
			command === 'mail-draft-discard' ? 'Discarding' : 'Restoring',
			draft
		);
		try {
			const result = await this.#client.call<DraftData>(command, { draft });
			this.mutating = null;
			// The write is answered: the list's reads after it hold no open, as a save's do not (#4631, finding 101).
			if (action === this.#action) this.#workingOn = null;
			if (epoch !== this.#epoch) return;
			if (!result.success || !result.data) {
				this.#note = '';
				this.notice = explain(result, 'change');
				return;
			}
			const data = result.data;
			this.#note =
				command === 'mail-draft-restore'
					? 'Restored: it is open again at a new revision'
					: this.mode === 'draft'
						? ''
						: `Discarded. It goes ${dateOf(data.goesAt) || 'in 30 days'}; Restore brings it back until then`;
			if (this.mode === 'draft' && this.draft?.draft === draft) this.#take(data, true);
			if (this.mode === 'list') await this.#readList(epoch, false);
		} finally {
			this.mutating = null;
			this.#end(action);
		}
	}

	/** What is typed, saved within the action that asked: made on a new message's first save, updated after. */
	async #save(epoch: number): Promise<boolean> {
		if (this.mode === 'draft' && this.saved && this.draft) return true;
		const fields = {
			to: addressesOf(this.to),
			cc: addressesOf(this.cc),
			bcc: addressesOf(this.bcc),
			subject: this.subject,
			body: this.body,
		};
		if (this.mode === 'new') {
			if (this.account === null) {
				this.notice = {
					code: 'NO_ACCOUNT_CHOSEN',
					text:
						this.accounts.length === 0
							? 'No account to send from: add one at the terminal'
							: 'Choose the account to send it from',
					offer: 'none',
				};
				return false;
			}
			// A new message answers nothing (V8): replies are written in their thread.
			const inputs = this.#inputs;
			const made = await this.#client.call<DraftData>('mail-draft-create', {
				account: this.account,
				...fields,
			});
			this.#answered(made, inputs);
			if (epoch !== this.#epoch) return false;
			if (!made.success || !made.data) {
				this.notice = explain(made, 'change');
				return false;
			}
			this.mode = 'draft';
			if (this.#workingOn === 'new') this.#workingOn = made.data.draft; // The same writing, now a draft (50).
			this.#take(made.data, false);
			this.saved = true;
			this.#created(made.data.draft);
			return true;
		}
		if (!this.draft) return false;
		const { draft, revision } = this.draft;
		const inputs = this.#inputs;
		const updated = await this.#client.call<DraftData>('mail-draft-update', {
			draft,
			revision,
			...fields,
		});
		this.#answered(updated, inputs);
		if (epoch !== this.#epoch) return false;
		if (updated.success && updated.data) {
			this.#take(updated.data, false);
			this.saved = true;
			return true;
		}
		const said = explain(updated, 'change');
		if (said.offer === 'reread') {
			// Changed elsewhere since it was read: what the person typed stays, the new revision is taken, and a second
			// Save replaces the other change on purpose.
			const read = await this.#readAfter(draft);
			if (epoch !== this.#epoch) return false;
			if (read.success && read.data) {
				this.#take(read.data, false);
				this.notice = {
					code: said.code,
					text:
						read.data.state === 'open'
							? 'The draft was changed elsewhere. Save again to replace that change with what you see here'
							: this.#sends.textFor(read.data),
					offer: 'none',
				};
				return false;
			}
		}
		this.notice = said;
		return false;
	}

	/**
	 * Reads the draft after a write that failed: the write is done, so the read holds no open of another draft (finding
	 * 42's sweep), and the guard hears of it at once.
	 */
	async #readAfter(draft: number): Promise<CommandResult<DraftData>> {
		this.#rereading = true;
		this.#changed();
		try {
			return await this.#client.call<DraftData>('mail-draft-show', { draft });
		} finally {
			this.#rereading = false;
		}
	}

	/**
	 * A save's `result`, submitted after `inputs` inputs: saved with nothing typed since, the writing is saved; of unknown
	 * outcome, Mail may hold it; anything else clears nothing (#4338).
	 */
	#answered(result: CommandResult<DraftData>, inputs: number): void {
		if (this.#inputs !== inputs) return;
		if (result.success && result.data) this.#clean();
		else if (outcomeUnknown(result)) this.#maybe = true;
	}

	/** The editor holds fresh content, nothing typed in it: a draft as read, or a new message (#4338). */
	#clean(): void {
		this.replacementWarning = '';
		this.#dirty = false;
		this.#maybe = false;
	}

	/** Reads the draft; applied only if this read is the newest and no edit or action began since. */
	async #read(epoch: number, draft: number, fill: boolean): Promise<void> {
		const read = ++this.#reads;
		const shown = await this.#client.call<DraftData>('mail-draft-show', { draft });
		if (epoch !== this.#epoch || read !== this.#reads) return;
		if (!shown.success || !shown.data) {
			this.notice = explain(shown);
			return;
		}
		this.#take(shown.data, fill);
	}

	async #readAccounts(epoch: number): Promise<void> {
		const read = await this.#client.call<{
			accounts: Array<{ account: number; address?: string }>;
		}>('mail-account-list', {});
		if (epoch !== this.#epoch) return;
		if (!read.success || !read.data) {
			this.notice = explain(read);
			return;
		}
		this.accounts = read.data.accounts.map((each) => ({
			account: each.account,
			address: oneLine(each.address ?? '') || `Account ${each.account}`,
		}));
		// One account is the one it goes from; more are asked for (the amendment's V8).
		const [only, ...others] = this.accounts;
		this.account = only && others.length === 0 ? only.account : null;
		if (!only)
			this.notice = {
				code: 'NO_ACCOUNT',
				text: 'No account to send from: add one at the terminal',
				offer: 'terminal',
			};
	}

	async #readList(epoch: number, answers = true): Promise<void> {
		const token = ++this.#token;
		this.loading = true;
		this.#changed();
		try {
			if (answers)
				await this.#sends.reconcile(() => epoch === this.#epoch && token === this.#token);
			const [open, discarded] = await Promise.all([
				this.#page(false, null),
				this.#page(true, null),
			]);
			if (epoch !== this.#epoch || token !== this.#token) return;
			let failure: Explained | null = null;
			if ('rows' in open) {
				this.#next(false, open.next);
				this.#openDrafts = open.rows;
			} else failure = open.failure;
			if ('rows' in discarded) {
				this.#next(true, discarded.next);
				this.#binned = discarded.rows;
			} else failure ??= discarded.failure;
			this.notice = failure;
		} finally {
			if (epoch === this.#epoch && token === this.#token) {
				this.loading = false;
				this.#changed();
			}
		}
	}

	async #page(
		discarded: boolean,
		cursor: string | null
	): Promise<{ rows: DraftData[]; next: string | null } | { failure: Explained }> {
		const input: Record<string, unknown> = { limit: LIST_PAGE };
		if (discarded) input.discarded = true;
		if (cursor !== null) input.cursor = cursor;
		const read = await this.#client.call<{ drafts: DraftData[]; nextCursor: string | null }>(
			'mail-draft-list',
			input
		);
		if (!read.success || !read.data) return { failure: explain(read) };
		return { next: read.data.nextCursor ?? null, rows: read.data.drafts };
	}

	/** The cursor of a list's next page, taken only from the read that owns the list (an older one is dropped). */
	#next(discarded: boolean, cursor: string | null): void {
		if (discarded) {
			this.#cursors.discarded = cursor;
			this.discardedMore = cursor !== null;
		} else {
			this.#cursors.open = cursor;
			this.draftsMore = cursor !== null;
		}
	}

	/** Takes a draft the engine returned; with `fields`, what is shown in the fields too. */
	#take(data: DraftData, fields: boolean): void {
		// An action's note ("Draft saved", "Restored") describes the draft as that action left it: once a read shows it
		// in another state or at another revision, the engine's state is said instead. An action running keeps its own.
		const before = this.draft;
		if (
			!this.acting &&
			before?.draft === data.draft &&
			(before.state !== data.state || before.revision !== data.revision)
		)
			this.#note = '';
		this.draft = data;
		if (fields) this.#fill(data);
		this.ceiling = data.state === 'open' ? pastCeiling(data) : null;
	}

	#fill(data: DraftData | null): void {
		this.to = (data?.content.to ?? []).join(', ');
		this.cc = (data?.content.cc ?? []).join(', ');
		this.bcc = (data?.content.bcc ?? []).join(', ');
		this.subject = data?.content.subject ?? '';
		this.body = data?.content.body ?? data?.content.snippet ?? '';
		this.saved = true;
		this.#clean();
	}

	/** Enters a mode of V8: a new epoch, its notice and note cleared. */
	#enter(mode: DraftsMode): number {
		const epoch = ++this.#epoch;
		this.#open = true;
		this.mode = mode;
		this.notice = null;
		this.ceiling = null;
		this.#note = '';
		this.loading = true;
		return epoch;
	}

	#release(epoch: number): void {
		if (epoch !== this.#epoch) return;
		this.loading = false;
		this.#changed();
	}

	/** Begins an action on `on`, the item it runs on: the editor's, or a draft the list discards or restores (50). */
	#begin(note: string, on: number | 'new' | null): number {
		const action = ++this.#action;
		this.#workingOn = on;
		this.#rereading = false;
		this.#token++;
		this.#reads++;
		this.loading = false;
		this.acting = true;
		this.notice = null;
		this.#note = note;
		this.#changed();
		return action;
	}

	#end(action: number): void {
		if (action === this.#action) this.acting = false;
		this.#changed();
	}

	#say(epoch: number, note: string): void {
		if (epoch !== this.#epoch) return;
		this.#note = note;
		this.#changed();
	}

	#refuse(text: string): void {
		this.notice = { code: 'SEND_WAITING', text, offer: 'none' };
		this.#changed();
	}
}
