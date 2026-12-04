/**
 * @fileoverview The person's decisions on senders in a batch (the app's amendment, E3, its Q1 (c); step F7g), shared by
 * V4 (Screening) and V6's accept path. The view reads `mail-sender-screen-batch-show`, shows it, and calls the held
 * `mail-sender-screen-batch` with the digest it read; Loam confirms it in the slot with that preview, holds the
 * instance and reads the preview again before the call (5.3). Each of 5.3's outcomes is said here once: done (with
 * each sender's decision before, `previous`, so the person sees what changed), declined, waiting in the inbox (read
 * later with `confirmation-get`) or in the shell, changed since the person looked (read again and shown), or refused.
 * More than 19 decisions, the most one confirmation shows whole (E3), is refused before any call.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { type Explained, explain } from './errors.js';
import type { MailClient } from './reply.js';
import { oneLine, who } from './text.js';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The most decisions one batch takes: as many as Loam's confirmation shows whole (E3, `MOST_DECISIONS`). */
export const MOST_DECISIONS = 19;

/** A decision the person can make on a known sender from the app (E3): `mine` stays at the terminal. */
export type SenderDecision = 'in' | 'out' | 'undecided';

export interface Decision {
	sender: number;
	decision: SenderDecision;
}

/** One decision of `mail-sender-screen-batch-show`'s preview. `content` came from mail. */
export interface PreviewDecision {
	sender: number;
	decision: string;
	current: string;
	changes?: number;
	written?: number;
	content?: { trust?: string; address?: string | null; name?: string | null };
}

export interface BatchPreview {
	decisions: PreviewDecision[];
	digest: string;
}

/** One decision of `mail-sender-screen-batch`'s result: the one before it, which undoes it. */
export interface BatchDecided {
	sender: number;
	decision: string;
	previous: string;
	changed?: number;
}

export interface BatchResult {
	decisions: BatchDecided[];
	changed?: number;
}

/** A decision asked, in the app's words. */
export function askedWords(decision: string): string {
	if (decision === 'in') return 'Screen in';
	if (decision === 'out') return 'Block';
	if (decision === 'undecided') return 'Take back the decision';
	return oneLine(decision);
}

/** A decision as it stands, in the app's words. */
export function stateWords(decision: string | null | undefined): string {
	if (decision === 'in') return 'screened in';
	if (decision === 'out') return 'blocked';
	if (decision === 'mine') return 'your own address';
	if (!decision || decision === 'undecided') return 'undecided';
	return oneLine(decision);
}

/** One line of the preview: the sender (content, its address beside its name), then the engine's facts. */
export function previewLine(row: PreviewDecision): string {
	const changes = row.changes ?? 0;
	const written = row.written ?? 0;
	return [
		who(row.content),
		`${askedWords(row.decision)} (now ${stateWords(row.current)})`,
		changes > 0
			? `${plural(changes, 'held message changes', 'held messages change')} class`
			: 'no held message changes class',
		written > 0
			? `you have written to them ${plural(written, 'time', 'times')}`
			: 'never written to',
	].join(' · ');
}

/** What a batch did, one line per sender, with the decision before it (`previous`), so the person sees what changed. */
export function decidedLines(result: BatchResult, names: ReadonlyMap<number, string>): string[] {
	return result.decisions.map((row) => {
		const name = names.get(row.sender) ?? `Sender ${row.sender}`;
		const changed = row.changed ?? 0;
		return `${name}: was ${stateWords(row.previous)}, now ${stateWords(row.decision)}${changed > 0 ? ` · ${plural(changed, 'message', 'messages')} changed class` : ''}`;
	});
}

/** How one batch went: 5.3's outcomes, said for the view that asked. */
export type Decided =
	| { kind: 'done'; result: BatchResult; text: string; lines: string[] }
	| { kind: 'inbox'; notification: string; text: string }
	| { kind: 'shell'; text: string }
	| { kind: 'declined'; text: string }
	| { kind: 'changed'; text: string; preview: string[] }
	| { kind: 'failed'; said: Explained }
	/** The view or action that asked is no longer current: nothing was asked and nothing decided. */
	| { kind: 'left' };

/** The batch's success in words: how many senders, and how many held messages changed class. */
function doneOf(result: BatchResult, names: ReadonlyMap<number, string>): Decided {
	const n = result.decisions.length;
	const changed = result.changed ?? 0;
	return {
		kind: 'done',
		result,
		text: `Decided on ${plural(n, 'sender', 'senders')}; ${plural(changed, 'held message', 'held messages')} changed class`,
		lines: decidedLines(result, names),
	};
}

/** Reads a batch's preview: each sender's line and the digest the batch names, or the refusal in the person's words. */
export async function previewBatch(
	client: MailClient,
	decisions: readonly Decision[]
): Promise<{ lines: string[]; digest: string; names: Map<number, string> } | Explained> {
	const read = await client.call<BatchPreview>('mail-sender-screen-batch-show', {
		decisions,
	});
	if (!read.success || !read.data) return explain(read, 'decide');
	const names = new Map(read.data.decisions.map((row) => [row.sender, who(row.content)]));
	return { lines: read.data.decisions.map(previewLine), digest: read.data.digest, names };
}

/** A held batch's result as 5.3 settles it, after the person answered in the slot, the inbox or not at all. */
export function settledOf(
	result: CommandResult<BatchResult>,
	names: ReadonlyMap<number, string>
): Decided {
	if (result.success && result.data) return doneOf(result.data, names);
	const code = result.error?.code ?? '';
	const said = explain(result, 'decide');
	const details = result.error?.details as { notification?: unknown } | undefined;
	if (code === 'CONFIRMATION_PENDING' && typeof details?.notification === 'string')
		return { kind: 'inbox', notification: details.notification, text: said.text };
	if (code === 'CONFIRMATION_PENDING') return { kind: 'shell', text: said.text };
	if (code === 'CONFIRMATION_DECLINED') return { kind: 'declined', text: said.text };
	return { kind: 'failed', said };
}

/**
 * The person's decisions on up to 19 senders, through Loam's confirmation (5.3): the preview read and shown
 * (`shown`), then the held batch with its digest. A changed target (`PREVIEW_CHANGED`, `MOUNT_PREVIEW_CHANGED`, or
 * `MOUNT_APPROVAL_UNAVAILABLE` for a preview that failed) is read again and shown, and nothing is decided. More than
 * 19, or none, is refused here, before any call. `current` is asked just before the held call: once the view or
 * action that asked is no longer current, no confirmation is raised for a preview the person was not shown.
 */
export async function decideSenders(
	client: MailClient,
	decisions: readonly Decision[],
	shown: (lines: string[]) => void = () => {},
	current: () => boolean = () => true
): Promise<Decided> {
	if (decisions.length === 0)
		return {
			kind: 'failed',
			said: { code: 'NOTHING_CHOSEN', text: 'Choose a sender first', offer: 'none' },
		};
	if (decisions.length > MOST_DECISIONS) return { kind: 'failed', said: tooMany(decisions.length) };
	const preview = await previewBatch(client, decisions);
	if (!current()) return { kind: 'left' };
	if (!('digest' in preview)) return { kind: 'failed', said: preview };
	shown(preview.lines);
	if (!current()) return { kind: 'left' };
	const result = await client.call<BatchResult>('mail-sender-screen-batch', {
		decisions,
		digest: preview.digest,
	});
	const settled = settledOf(result, preview.names);
	const changed =
		settled.kind === 'failed' &&
		(settled.said.offer === 'reread' || settled.said.code === 'MOUNT_APPROVAL_UNAVAILABLE');
	if (settled.kind !== 'failed' || !changed) return settled;
	// Changed since the person looked: read it again and show it; the person decides again.
	const again = await previewBatch(client, decisions);
	if (!('digest' in again)) return { kind: 'failed', said: again };
	return { kind: 'changed', text: settled.said.text, preview: again.lines };
}

/** More chosen than one confirmation shows, with the way forward. */
export function tooMany(n: number): Explained {
	return {
		code: 'TOO_MANY_DECISIONS',
		text: `You chose ${n} senders, and Loam asks about at most ${MOST_DECISIONS} at once. Clear ${n - MOST_DECISIONS} of them, decide on the rest, then on those`,
		offer: 'none',
	};
}

/** `confirmation-get`'s answer for an inbox confirmation, as 5.3 settles it; null while it still waits. */
export async function inboxOutcome(
	client: MailClient,
	notification: string,
	names: ReadonlyMap<number, string>
): Promise<Decided | null> {
	const read = await client.call<{ state: string; result?: CommandResult<BatchResult> }>(
		'confirmation-get',
		{ notification }
	);
	if (!read.success || !read.data) return null;
	const { state, result } = read.data;
	if (state === 'confirmed' && result) return settledOf(result, names);
	if (state === 'declined' || state === 'withdrawn')
		return { kind: 'declined', text: 'Nothing was decided' };
	if (state === 'expired')
		return { kind: 'declined', text: 'The question expired before you answered' };
	return null;
}
