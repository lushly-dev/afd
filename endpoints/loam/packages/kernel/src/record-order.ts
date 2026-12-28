/**
 * @fileoverview What a call does with the kernel's own records, told to the journal's order (`journal-order.ts`) in one
 * short call each: it read one, one let it through or refused it, or it wrote one. Each does nothing for a call with no
 * trace ID, or where the deps carry no order, as in a unit's fixture.
 */

import type { StoreOrderV1 } from './journal-order.js';
import type { AccessActorV1 } from './scope/access.js';
import { AGENT_MEMBER_PREFIX } from './scope/access.js';

/** A kind of record the kernel keeps: `record:<kind>` to the order, as an app's store and `doc:<id>` are others. */
export type KernelRecordV1 =
	| 'agent'
	| 'confirmation'
	| 'document'
	| 'experiment'
	| 'experiment-gate'
	| 'membership'
	| 'notification'
	| 'overlay'
	| 'project'
	| 'workspace-app';

const tells =
	(what: (order: StoreOrderV1) => void) =>
	(
		deps: { recordOrder?(traceId: string, resource: string): StoreOrderV1 | undefined },
		call: { readonly traceId?: string | undefined },
		...records: readonly KernelRecordV1[]
	): void => {
		if (call.traceId === undefined) return;
		for (const record of records) {
			const order = deps.recordOrder?.(call.traceId, `record:${record}`);
			if (order) what(order);
		}
	};

/** The call read the records. */
export const noteRead = tells((order) => order.read());
/** The call is refused for what the records hold: its entry keeps its place among their writes. */
export const noteRefused = tells((order) => order.read(true));
/** The call passed an access or gate check on the records (#6164). */
export const noteChecked = tells((order) => order.checked?.());
/** The call wrote the records. */
export const noteWrote = tells((order) => order.wrote());

/**
 * The call is refused the project or the workspace it is for (#6164): what decided it is the project, the memberships
 * and, for an agent member, its own record. `named`: an agent member's read that names a project waits for no change to a
 * project, so the time it takes does not tell a closed one from a missing one (#5933). Its entry cannot say who was a
 * member, so it waits for that as any other does.
 */
export function noteNoAccess(
	deps: Parameters<typeof noteRefused>[0],
	call: Parameters<typeof noteRefused>[1] & { readonly actor?: AccessActorV1 },
	named = false
): void {
	if (!named) noteRefused(deps, call, 'project');
	noteRefused(deps, call, 'membership');
	if (call.actor?.id?.startsWith(AGENT_MEMBER_PREFIX)) noteRefused(deps, call, 'agent');
}
