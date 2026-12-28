/**
 * @fileoverview The confirmations of phase 4 as phase 5's copilot reads them (phase 5 specification, 3.5, 6.2 and 6.3): one as
 * the panel's card draws it, and those an agent raised that still wait. Reads of the inbox's table, by its own rules. A chunk
 * of its own, which `copilot-wiring.ts` loads with the first one read, since a page needs none of it before.
 */

import type { ConfirmationRecordV1, NotificationV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { CopilotConfirmationCardV1 } from '../copilot/commands.js';
import type { AccessActorV1 } from '../scope/access.js';
import type { ScopeV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';

/** The inbox's table (phase 4's 10.1), where a confirmation is a row. */
const TABLE = 'notification';
const ID = /^s?ntf_[a-z0-9]{16}$/;

type Row = NotificationV1 & { kind: 'confirmation'; confirmation: ConfirmationRecordV1 };

const stateOf = (record: ConfirmationRecordV1, now: number): CopilotConfirmationCardV1['state'] =>
	record.state === 'pending' && now >= record.expiresAt ? 'expired' : record.state;

const isConfirmation = (row: unknown, workspace: string, person: string): row is Row =>
	typeof row === 'object' &&
	row !== null &&
	(row as Row).kind === 'confirmation' &&
	(row as Row).workspace === workspace &&
	(row as Row).person === person &&
	typeof (row as Row).confirmation === 'object' &&
	(row as { cslot?: unknown }).cslot === undefined;

/** One of the person's confirmations, as the panel's card draws it (6.2), or undefined for none of theirs. */
export async function confirmationCardOf(
	store: DataAdapter,
	workspace: string,
	id: string,
	person: string,
	now: number,
	live?: {
		heldBy?: (command: string) => 'destructive' | 'approval' | undefined;
		declares?: (command: string) => boolean;
	}
): Promise<CopilotConfirmationCardV1 | undefined> {
	if (!ID.test(id)) return undefined;
	const row = await store.get<Row>(TABLE, id);
	if (!isConfirmation(row, workspace, person)) return undefined;
	const record = row.confirmation;
	const liveHeld = live?.heldBy?.(record.command);
	const declaredPrompt = live?.declares?.(record.command) === true;
	return {
		id: row.id,
		state: stateOf(record, now),
		title: record.title,
		header: record.header,
		prompt: record.prompt,
		command: record.command,
		// Whole: the person confirms what they read (the review's B11); the card is read by id, as the inbox's whole read.
		input: structuredClone(record.input ?? {}),
		scope: row.scope,
		danger: record.danger === true,
		...(liveHeld !== undefined ? { heldBy: liveHeld } : {}),
		...(declaredPrompt ? { declaredPrompt: true as const } : {}),
		...(record.session !== undefined ? { session: record.session } : {}),
		...(record.group !== undefined ? { group: record.group } : {}),
		...(record.trace !== undefined
			? {
					raisedBy: {
						turn: record.trace.turn,
						call: record.trace.call,
						...((record.trace as { delegation?: string }).delegation !== undefined
							? { delegation: (record.trace as { delegation?: string }).delegation }
							: {}),
					},
				}
			: {}),
		...(record.asked !== undefined ? { asked: structuredClone(record.asked) } : {}),
		// A released mounted command's preview, for the person who reads the card (phase 5 specification, 7.2).
		...(record.preview !== undefined ? { preview: structuredClone(record.preview) } : {}),
		expiresAt: record.expiresAt,
	};
}

/** The person's confirmations an agent raised that still wait now, for approval health's `expired` (6.3). */
export async function pendingAskedOf(
	store: DataAdapter,
	workspace: string,
	person: string,
	now: number
): Promise<
	Array<{ command: string; scope: ScopeV1; reason: 'policy' | 'taint' | 'unit'; createdAt: number }>
> {
	const listed = await store.list<Row>(TABLE, { person } as never);
	return listed.data.flatMap((row) =>
		isConfirmation(row, workspace, person) &&
		row.confirmation.asked !== undefined &&
		stateOf(row.confirmation, now) === 'pending'
			? [
					{
						command: row.confirmation.command,
						scope: row.scope,
						reason: row.confirmation.asked.reason,
						createdAt: row.createdAt,
					},
				]
			: []
	);
}

/**
 * A confirmation's card for the copilot (6.2): a reader's, by the inbox's rule, an absent actor too (a signed-out
 * `local` page), so a row of a scope they may not enter now is none (re-checks 3 and 4); the kernel's own lookups name
 * no reader.
 */
export const readerCard =
	(
		store: DataAdapter,
		scope: ScopeRuntime,
		clock: () => number,
		live?: {
			heldBy?: (command: string) => 'destructive' | 'approval' | undefined;
			declares?: (command: string) => boolean;
		}
	) =>
	async (
		id: string,
		person: string,
		options: { now?: number; reader?: { actor: unknown } }
	): Promise<CopilotConfirmationCardV1 | undefined> => {
		const card = await confirmationCardOf(
			store,
			scope.workspace.id,
			id,
			person,
			options.now ?? clock(),
			live
		);
		if (card && options.reader && !scope.allows(options.reader.actor as AccessActorV1, card.scope))
			return undefined;
		return card;
	};
