/**
 * @fileoverview The kernel's own journal rule for an entry, before any app's: a sign-in's password, and a unit's
 * (phase 5 specification, 7.3). Nothing of a unit is stored: a submit's entry, known by the `~unit` its copilot trace's
 * call ends with, keeps neither its input nor its result's data, message or code; and a copilot call whose result marks
 * a unit keeps its input but not its result's data, which holds the unit's parts and instructions. Both are never
 * replayed as if whole. First paint imports it, so it imports types alone.
 */

import type { JournalRecord } from '@lushly-dev/afd-core';

/** `replayJournal`'s mark (afd-server's `JOURNAL_REPLAY`, a registered symbol): the journal rewinds the tape there. */
export const JOURNAL_REPLAY = Symbol.for('@lushly-dev/afd-server/journal-replay');

const unitSubmit = (record: JournalRecord): boolean => {
	const call = (record.context?.trace as { call?: unknown } | undefined)?.call;
	return typeof call === 'string' && call.endsWith('~unit');
};

const marked = (value: unknown): boolean =>
	typeof value === 'object' && value !== null && Object.hasOwn(value, 'dev.loam/unit');

/**
 * Commands the one journal middleware always leaves out: `palette-search` runs per keystroke, and `scope-get` and
 * `section-get` at every re-read of the rail, reading memory and writing nothing, so an empty shell's boot
 * journals no more than it did (phase 2 specification, 4.3). `editor-selection-set` runs per selection
 * change, holds what a replay need not reproduce, and is a query (documents specification, 5.4).
 * `persona-list` is the shell's read of the active persona, the same way (phase 3 specification, 6.3).
 * `trust-record-snapshot` is phase 6's snapshot (its 6.1), read after every routed call and refresh.
 * (`notification-list` is filtered per caller by {@link journalsCommand}: unjournaled for the shell's own read,
 * journaled for agents and apps, #2105.)
 */
export const UNJOURNALED_COMMANDS: readonly string[] = Object.freeze([
	'shell-focus-next',
	'shell-focus-previous',
	'shell-save',
	'shell-project-switcher',
	'workspace-export',
	'account-export',
	'storage-persistence-get',
	'palette-search',
	'scope-get',
	'section-get',
	'editor-selection-set',
	'persona-list',
	'trust-record-snapshot',
	// Phase 5's 9.2: a read of the bus, as `palette-search` is.
	'event-list',
	// Phase 5's 9.6: read-only inspection of deployer-installed agent packs.
	'pack-list',
	'pack-get',
	// Phase 5's 9.8: unjournaled reads of durable runs.
	'run-list',
	'run-get',
	// Mail step F8c (tasks/spec.md, 6.7): unjournaled reads of MCP Tasks.
	'task-list',
	'task-get',
	// Phase 7's 13.2: the automations' internal operations, so no event's payload reaches the journal.
	'app-event-append',
	'automation-claim',
	'automation-settle',
	'automation-run-list',
	// Phase 6's 10.8 (#5682): a read of the page's memory, which a replay holds none of.
	'connection-list',
]);

/**
 * Commands whose journal entries need `late/journal-wrappers.ts`'s `redactWrapped`: withheld from stage A's host
 * registry so a colliding `options.commands` entry can never journal nested inputs before `late/` loads or after a
 * late-load failure (#2107).
 */
export const LATE_WRAPPED_COMMANDS: readonly string[] = Object.freeze([
	'palette-run',
	'prompt-settle',
	'notification-push',
	'notification-list',
	'notification-act',
	'confirmation-list',
	'confirmation-group-act',
	'overlay-list',
	'popover-open',
	'menu-run',
]);

/** Context fields the per-caller journal filter reads (#2105). */
export interface JournalFilterContext {
	readonly interface?: unknown;
	readonly actor?: { readonly kind?: unknown } | undefined;
	readonly caller?: unknown;
}

/**
 * Whether an agent made the call. A refusal of what it names in another scope comes before that scope's autonomy rule
 * is read, so it holds only what the agent sent (phase 2's 3.5; documents specification, 4.2).
 */
export const byAgent = (context?: JournalFilterContext): boolean =>
	context?.interface === 'agent' ||
	context?.interface === 'mcp' ||
	context?.actor?.kind === 'agent';

/**
 * Whether the journal records a call of `command` in `context` (#2105): every command outside `unjournaled`
 * is recorded, and `notification-list` is recorded for an agent or an app (leaving out only the shell's own read).
 */
export function journalsCommand(
	command: string,
	context?: JournalFilterContext,
	unjournaled: readonly string[] = UNJOURNALED_COMMANDS
): boolean {
	return command === 'notification-list' || command === 'menu-list'
		? byAgent(context) || typeof context?.caller === 'string'
		: !unjournaled.includes(command);
}

/**
 * A copilot call whose result carries a unit's marker, whatever then became of it: in its own data (the port's call, or
 * a stored outcome answered again, which keeps it there), in a stored outcome `confirmation-get` returns, or in a
 * listed confirmation's outcome returned by a journaled `notification-list` (#2105).
 */
const unitResult = (record: JournalRecord): boolean => {
	if (record.context?.trace === undefined) return false;
	const data = (
		record.result as { data?: { result?: { data?: unknown }; notifications?: unknown } } | undefined
	)?.data;
	return (
		marked(data) ||
		marked(data?.result?.data) ||
		(record.command === 'notification-list' &&
			Array.isArray(data?.notifications) &&
			data.notifications.some((notice) =>
				marked(
					(notice as { confirmation?: { result?: { data?: unknown } } } | null | undefined)
						?.confirmation?.result?.data
				)
			))
	);
};

/**
 * A single sign-on `auth-sign-in`'s `SIGN_IN_REDIRECT` warning, its authorize URL cut to its origin and path (#2786):
 * the query holds `state`, a single-use nonce the callback consumes, and the PKCE challenge, so the journal keeps where
 * sign-in continued and nothing a callback reads. A replay never follows the URL: it drives its Mock to the same
 * redirect outcome, leaving the session unchanged (#2954).
 */
function withoutAuthorizeQuery(record: JournalRecord): JournalRecord {
	const warnings = (record.result as { warnings?: unknown } | undefined)?.warnings;
	if (!Array.isArray(warnings)) return record;
	let changed = false;
	const cut = warnings.map((warning: unknown) => {
		const shaped = warning as { code?: unknown; details?: { url?: unknown } } | null;
		const details = shaped?.details;
		if (shaped?.code !== 'SIGN_IN_REDIRECT' || typeof details?.url !== 'string') return warning;
		changed = true;
		let url = 'withheld';
		try {
			const p = new URL(details.url);
			if (p.protocol === 'https:' || p.protocol === 'http:') url = p.origin + p.pathname;
		} catch {}
		return { ...(warning as object), details: { ...details, url } };
	});
	return changed
		? ({ ...record, result: { ...record.result, warnings: cut } } as JournalRecord)
		: record;
}

/**
 * Remove `input.password` and the authorize URL's query from an `auth-sign-in` record, a unit's text from its submit's (7.3), and mark a thrown
 * error caught by the journal (`threw === true`) lossy so a replay stops there instead of diverging (#2300). A handler
 * that explicitly returns a `COMMAND_EXECUTION_ERROR` failure without throwing stays replayable.
 */
const LOSSY = { unreplayable: true, lossy: true } as const;

export function redactJournalRecord(
	record: JournalRecord,
	threw = false,
	secret: boolean | undefined = false
): JournalRecord {
	// D184 (#2771): human journal entries keep the opaque person id and never store mutable display names in `actor.label`.
	let clean = record;
	const cmd = clean.command;
	const { result } = clean;
	if (clean.actor?.kind === 'human' && 'label' in clean.actor) {
		const { label: _label, ...actor } = clean.actor;
		clean = { ...clean, actor };
	}
	const lossy = (patch?: object) => ({ ...clean, ...patch, ...LOSSY }) as unknown as JournalRecord;
	// A command that declares `secret` with no rule here for its secret (only `auth-sign-in`'s password has one) keeps
	// its entry, but neither its input nor its result. `account-export` also withholds its archive if forwarded by a wrapper,
	// and `connection-list` where the person's agents work (#5682).
	if ((secret && cmd !== 'auth-sign-in') || cmd === 'account-export' || cmd === 'connection-list') {
		return lossy({ input: {}, result: { success: result.success } });
	}
	if (unitSubmit(clean)) {
		return lossy({
			input: {},
			// A server's own code could carry the text: a failure keeps the kernel's code alone.
			result: {
				success: result.success,
				...(result.success ? {} : { error: { code: 'UNIT_SUBMIT_FAILED', message: '' } }),
			},
		});
	}
	if (unitResult(clean)) {
		return lossy({ result: { success: result.success, data: { 'dev.loam/unit': 'withheld' } } });
	}
	if (cmd === 'auth-sign-in') {
		const input = clean.input;
		if (typeof input === 'object' && input !== null && 'password' in input) {
			const { password: _password, ...rest } = input as Record<string, unknown>;
			clean = { ...clean, input: rest };
		}
		clean = withoutAuthorizeQuery(clean);
	}
	// A handler or store throw caught by the journal as `COMMAND_EXECUTION_ERROR` cannot be reproduced by a healthy
	// replay store, while a deterministic refusal explicitly returned by a handler stays replayable (#2300).
	// A taint list over the journal's 4 KB context limit is omitted into `contextOmitted`; replay cannot reconstruct the
	// gate's taint decision without it, so mark the entry unreplayable (#2325).
	if (
		(threw && result?.success === false && result.error?.code === 'COMMAND_EXECUTION_ERROR') ||
		clean.contextOmitted?.includes('taint')
	) {
		return lossy();
	}
	return clean;
}
