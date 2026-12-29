/**
 * @fileoverview The title bar's inbox button, kept (phase 4 specification, 10.3 and 15): the person's unread count,
 * read with `notification-list` after stage B and after each call that may change it, and a new notice announced in
 * the shell's own live region with the keyboard path to it. A chunk of its own, which the shell loads after stage B
 * whether or not the deployment has apps (the reviews' item 8), so first paint holds only the button.
 *
 * A change of person or of access clears the count before it is read again, and a refused read leaves it at zero, so
 * nothing of one person's or one scope's shows for another (the reviews' item 4). A muted app's notice is counted but
 * never announced (3.7), nor is one whose mute or reading cannot be checked; a toast that landed in the inbox is not
 * announced again, since the toast region announced the toast.
 */

import type { KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { accessChanged } from '../inbox/inbox-words.js';

/** Where the person finds a notice from an announcement (15): the title bar's button, or the palette. */
export const INBOX_KEYBOARD_PATH = 'Open it from Inbox in the title bar, or from the palette.';

/** What the watch reads and writes of the shell. */
export interface InboxBellShell {
	readonly kernel: LoamKernel | null;
	unread: number;
	announcement: string;
}

/**
 * Whether a call may have changed the person's unread count: a mutation, never the list's own read, which would read
 * again for ever; or a call that raised or ended a confirmation, which may itself have failed (phase 4's 7.2).
 */
export const touchesInbox = (event: KernelEvent): boolean =>
	event.inbox === true ||
	(event.success &&
		event.mutation &&
		(event.command.startsWith('notification-') || event.command === 'toast-show'));

/** Keep `shell.unread` and announce new notices; returns its stop. */
export function watchInbox(shell: InboxBellShell, kernel: LoamKernel): () => void {
	let reads = 0;
	/** Moved by each change of person or access: nothing read before it is counted or said after it. */
	let people = 0;
	/** The newest notice dealt with, so each is announced once, and none present when the watch began. */
	let newest: string | undefined;
	let started = false;
	/** The notice to say once its words load: when they did not, the next read says it. */
	let owed: string | undefined;

	async function read(event?: KernelEvent): Promise<void> {
		const mine = ++reads;
		const whose = people;
		const listed = await kernel.call<{ notifications: NotificationV1[]; unread: number }>(
			'notification-list',
			{ limit: 1, unread: true }
		);
		if (whose !== people) return;
		// The count is the last read's. What this one found is said even when another has begun since.
		if (mine === reads) shell.unread = listed.data?.unread ?? 0;
		const top = listed.data?.notifications[0];
		if (!listed.success || !top) {
			started ||= listed.success;
			return;
		}
		if (!started) newest = top.id;
		started = true;
		if (top.id === newest) return;
		const asks = top.kind === 'confirmation';
		const raised = asks ? event?.inbox === true : event?.command === 'notification-push';
		if (!raised && owed !== top.id) {
			// Nothing to say of it, unless a read begun since knows what raised it.
			if (mine === reads) newest = top.id;
			return;
		}
		owed = top.id;
		// What hides in a name or a title is said as it is shown (7.2, #6490), by words loaded with the first of them.
		const { named, ownerLine } = await import('../preview-words.js');
		// Another read may have said it while they loaded.
		if (whose !== people || top.id === newest) return;
		newest = top.id;
		const [title, from] = [named(top.title), ownerLine(top.from)];
		// A confirmation raised for the person (7.2): announced with who asks, and where to answer it (10.3, 15).
		if (asks) {
			shell.announcement = `${from ? `${from}: ` : ''}confirm ${title}? ${INBOX_KEYBOARD_PATH}`;
			return;
		}
		if (top.kind === 'notice' && top.source !== 'shell' && !top.source.startsWith('agent:')) {
			const muted = await kernel.call<{ value: unknown }>('setting-get', {
				section: 'loam.notifications',
				key: 'muted',
			});
			// Another person now, or a mute that cannot be checked: nothing is said.
			if (whose !== people || !muted.success || !Array.isArray(muted.data?.value)) return;
			if (muted.data.value.includes(top.source)) return;
		}
		shell.announcement = `New notice${from ? ` ${from.charAt(0).toLowerCase()}${from.slice(1)}` : ''}: ${title}. ${INBOX_KEYBOARD_PATH}`;
	}

	void read().catch(reportError);
	return kernel.subscribe((event) => {
		if (accessChanged(event)) {
			// Nothing of the person or scope before stays while the count is read again; and no announcement of theirs.
			reads++;
			people++;
			owed = undefined;
			shell.unread = 0;
			started = false;
			newest = undefined;
			void read().catch(reportError);
		} else if (touchesInbox(event)) void read(event).catch(reportError);
	});
}
