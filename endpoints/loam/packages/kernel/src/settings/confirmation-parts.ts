/**
 * @fileoverview Confirmations' constants, the row the store keeps, and the pure rules the gate and the inbox share
 * (phase 4 specification, 7.1, 7.2, 10.2): buckets and ownership, a row's state now, a list's bound, and the palette's
 * prompt of a command's input. Apart from `confirmations.ts` so that file keeps to the size gate; it imports types alone.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type {
	ConfirmationAskedV1,
	ConfirmationRecordV1,
	PromptFieldV1,
	PromptSchemaV1,
} from '@lushly-dev/loam-sdk';
import type { LoamKernelErrorCode } from '../errors.js';
import type { Opener } from '../overlays/commands.js';
import {
	KERNEL_ONLY_FIELDS,
	NOTIFICATION_TABLE,
	type StoredConfirmation,
	stateNow,
} from '../scope/phase4-records.js';
import type { ScopeV1 } from '../scope/records.js';
import { PREVIEW_MARK } from '../scope/runtime.js';
import {
	type ChangeAskedV1,
	isOutsideAgent,
	raisingApp,
	type SyncAskedV1,
} from '../trust-records.js';
import type { ConfirmationDeps } from './confirmation-deps.js';
import type { SettingsKit } from './settings.js';

export { KERNEL_ONLY_FIELDS, type StoredConfirmation, stateNow };

/** The workspace store's table the inbox keeps its rows in (10.1): a pending confirmation is one of them. */
export const TABLE = NOTIFICATION_TABLE;

/** A pending confirmation expires after 10 minutes (7.2). */
export const CONFIRMATION_TTL_MS = 600_000;
/** After a decline, a call on the same key is refused without asking for 60 seconds (R16). */
export const DECLINE_WINDOW_MS = 60_000;
/** At most 5 pending per caller (7.2). */
export const PENDING_LIMIT = 5;
/** Ended confirmations kept per person past their key's life, the newest; older ones go when a new one is raised. */
export const ENDED_KEPT = 50;
/**
 * At most this many confirmations a person holds within their 10-minute life, from every caller together (the trust
 * review's R3): no set of callers fills the person's inbox, which confirmations do not count against.
 */
export const PERSON_LIMIT = 50;
/** At most this many live slot declines a person holds from one app (step 6's second round, 9; third round, E). */
export const SLOT_KEPT = 20;

export const ID = /^s?ntf_[a-z0-9]{16}$/;

/**
 * Who a caller is to its confirmations (R1), each in a namespace of its own (step 6's second round, 5), so an instance
 * named `person` or `agents` is never the shell's or an agent's: `app:<instance>`, the agent interface's `agents:<person>`
 * or `copilot:<person>`, or `person` for a person's own gesture. A named client of the desktop's inbound endpoint has
 * one of its own, `agents:<person>:loam-inbound-<client>` (phase 6's 10.8, #3574), from `clientOpener`, and an app's call
 * for it that bucket with ` app:<instance>` after it (#5633).
 */
export const bucketOf = (opener: Opener): string | undefined =>
	opener.kind === 'app'
		? (opener.bucket ?? `app:${opener.owner.id}`)
		: opener.kind === 'agent'
			? opener.bucket
			: opener.kind === 'shell'
				? 'person'
				: undefined;

/**
 * Whose a confirmation is when `actor` is an agent outside Loam (phase 6's 10.8, #3574): its client's alone, so its five
 * pending, its answers and its decline windows are not another client's. One an app raises while it runs a command for
 * that agent (#5633) is the client's under the app's name: the client reads and withdraws it, no other client or app
 * does, and it is never the same question as the client's own identical call. It stays the app's call, and runs again as
 * the app's once confirmed. `PERSON_LIMIT` bounds every client's together.
 */
export function clientOpener(opener: Opener, actor: CommandContext['actor']): Opener {
	if (opener.kind !== 'agent' && opener.kind !== 'app') return opener;
	if (!isOutsideAgent(actor)) return opener;
	const client = `agents:${actor.onBehalfOf ?? 'local'}${actor.id === 'loam-inbound' ? '' : `:${actor.id}`}`;
	return { ...opener, bucket: opener.kind === 'app' ? `${client} app:${opener.owner.id}` : client };
}

/**
 * The one ownership rule (R1; second round, 5): whether `bucket` raised `row`, so it may `confirmation-get` it,
 * `confirmation-withdraw` it, and see its stored result in a list. A person's own gesture owns none, and a client outside
 * Loam owns what an app asked for it.
 */
export const ownedBy = (
	row: { cbucket?: unknown; cslot?: unknown; confirmation?: { session?: unknown } },
	bucket: string | undefined,
	session?: unknown
): boolean =>
	bucket !== undefined &&
	bucket !== 'person' &&
	row.cslot === undefined &&
	(row.cbucket === bucket || String(row.cbucket).startsWith(`${bucket} app:`)) &&
	// The copilot's own session's alone (phase 5's 6.2, T19): every session of a person shares its bucket, so a copilot
	// row with no session is no session's (10.2.4), never every session's.
	(row.confirmation?.session === undefined
		? !bucket.startsWith('copilot:')
		: row.confirmation.session === session);

/**
 * The copilot session a call is made in (phase 5's 6.2, T19): its trace's in the browser, and on the server the hosted
 * copilot's `copilotSession` field (10.2.4), which the kernel sets with the trace wherever there is one.
 */
export const sessionOfCall = (context: object): unknown =>
	(context as { copilotSession?: unknown }).copilotSession ??
	(context as { trace?: { session?: unknown } }).trace?.session;

/** What a command's `confirm_prompt` asks, as the gate needs it. */
export interface AskedFor {
	/** The app's text, shown beneath the shell's header. */
	prompt: string;
	/** The instance whose command it is. */
	instance: string;
	/** The command's title, which Confirm and Decline name (15). */
	title: string;
	danger: boolean;
	/** Phase 5's enforcement of an agent's call (its 6.1), from the gate before this one. */
	enforced?: EnforcedV1;
	/** Phase 5's 7.2: a released mounted command's preview, which the person sees and the confirm re-checks. */
	preview?: AskedPreviewV1;
}

export { RESHOW, type ReshowV1 } from './reshow.js';

/**
 * A preview as the shell shows it (phase 5 specification, 7.2): the read, its canonical digest, its data for the person
 * alone with its instance's labels, and `changed` when it differed from what the person saw before.
 */
export interface AskedPreviewV1 {
	command: string;
	digest: string;
	data: unknown;
	labels: 'whole' | 'per-part';
	changed?: true;
}

/**
 * Where phase 5's enforcement (its 6.1) leaves its decision on the call's context, for the confirmations' gate after it.
 * `Symbol.for`, so the copilot's chunk names the same key without importing this one; no input or `_meta` can carry a
 * symbol.
 */
export const ENFORCED = Symbol.for('dev.loam/enforced');

/**
 * Where the confirmations' gate leaves the id of the confirmation it raised, or found pending on the key, for an agent's
 * call: the one id the copilot's port takes (the re-check's binding), never a result's own `details`.
 */
export const RAISED = Symbol.for('dev.loam/raised');

/** A stored outcome answered again (phase 5's 5.1): taint reads it as what its run was, never the kernel's own answer. */
export const STORED = Symbol.for('dev.loam/stored');

/** `result`, marked {@link STORED} with the confirmation whose stored outcome it is. */
export const markStored = <T extends object>(result: T, confirmation: string): T =>
	Object.assign(result, { [STORED]: confirmation }) as T;

/** What enforcement adds to a confirmation's record (phase 5's 6.2): why, and the copilot's session, group and trace. */
export const enforcedFields = (enforced: EnforcedV1 | undefined) =>
	enforced === undefined
		? {}
		: {
				asked: structuredClone(enforced.asked),
				...(enforced.group !== undefined ? { group: enforced.group } : {}),
				...(enforced.session !== undefined ? { session: enforced.session } : {}),
				...(enforced.trace !== undefined ? { trace: { ...enforced.trace } } : {}),
			};

/** What enforcement decided (phase 5's 6.1, 6.2): whether to ask whatever the command declares, and why. */
export interface EnforcedV1 {
	/** `ask`: raise a confirmation even for a command with no `confirm_prompt`. */
	ask: boolean;
	asked: ConfirmationAskedV1;
	/** The copilot's session, which the key holds (6.2), and its turn's group and trace. */
	session?: string;
	group?: string;
	trace?: { session: string; turn: number; call: string; delegation?: string };
	/** Mail F8 (§6.3): target command and input when `task-start` is confirmed. */
	taskTarget?: { command: string; input: unknown };
	/** What a connected app would do, whose words the question has (D271). */
	change?: ChangeAskedV1 | SyncAskedV1 | undefined;
}

/**
 * Confirmation dedup scope key (6.2, 9.5): includes delegation ownership when raised inside a specialist
 * delegation so parent turns and child delegations never collide on the same pending row or group.
 */
export const dedupKeyExtra = (
	enforced: { session?: string; trace?: { session?: string; delegation?: string } } | undefined
): string | undefined =>
	enforced?.trace?.delegation
		? `${enforced.session ?? ''}/${enforced.trace.delegation}`
		: enforced?.session;

/** The `task-*` command an approval given at `now` runs, whose part may not be here; undefined for any other, or none. */
export const taskToRun = (row: object, now: number): string | undefined => {
	const { confirmation, ctask } = row as StoredConfirmation;
	if (!confirmation || stateNow(confirmation, now) !== 'pending') return undefined;
	if (ctask) return 'task-start';
	return confirmation.command.startsWith('task-') ? confirmation.command : undefined;
};

/** The kernel's own field on a call `palette-run` makes: the input prompt its confirmation replaces (R15). */
export const REPLACES = Symbol('replaces');

/** `value` as JSON: a value with no JSON form is stored as `null`. */
export const jsonOf = (value: unknown): unknown => {
	const text = JSON.stringify(value);
	return text === undefined ? null : JSON.parse(text);
};

/** A list's bound on a confirmation's input (blocker 9): past it, a list shows its size, and a read by id the whole. */
export const LISTED_INPUT_BYTES = 2_048;

/** A confirmation's input as a list shows it: whole when small, else `{ truncated: true, bytes }`. */
export const summaryOf = (input: unknown): unknown => {
	const bytes = jsonBytes(input);
	return bytes <= LISTED_INPUT_BYTES ? input : { truncated: true, bytes };
};

/** `value`'s JSON in UTF-8 bytes, as a list measures what it bounds. */
const jsonBytes = (value: unknown): number =>
	new TextEncoder().encode(JSON.stringify(value) ?? 'null').length;

/**
 * A list's bound on a confirmation's preview data (#2801): past it, a list shows its size, and a read by id the whole. A
 * preview may be up to 64 KiB (`PREVIEW_MAX_BYTES`), twice a list page's budget, so a list never carries one whole.
 */
export const LISTED_PREVIEW_BYTES = 8_192;

/**
 * A confirmation's preview as a list shows it (#2801): without `body`, never its data, as its input; with `body`, its
 * data when small, else `truncated` and its size, which a read by id shows whole.
 */
export const listedPreviewOf = <T extends { data?: unknown }>(preview: T, body: boolean): T => {
	const { data, ...rest } = preview;
	if (data === undefined) return preview;
	if (!body) return rest as T;
	const bytes = jsonBytes(data);
	return bytes <= LISTED_PREVIEW_BYTES
		? preview
		: ({ ...rest, truncated: true, bytes } as unknown as T);
};

/** A run's outcome as a confirmation keeps it: its success, data and error, never its timing (a replay's differs). */
export const outcomeOf = (result: CommandResult): unknown =>
	jsonOf({
		success: result.success,
		...(result.data !== undefined ? { data: result.data } : {}),
		...(result.error !== undefined ? { error: result.error } : {}),
	});

/**
 * Whether a confirmed run refused because what the person was told had changed (phase 7 specification, 5.5): nothing ran,
 * so the same call again asks them again, and never answers from the refusal it stored.
 */
export const asksAgain = ({ confirmation }: StoredConfirmation): boolean =>
	confirmation.command === 'app-publish' &&
	(confirmation.result as CommandResult | undefined)?.error?.code === 'APP_LEVELS_CHANGED';

/** What makes a schema more than plain fields: the palette's prompt cannot ask for it. */
const COMPOSED = ['oneOf', 'anyOf', 'allOf', 'not', 'if', '$ref', 'patternProperties'] as const;

/** The keywords a plain field may carry (6.4): no `pattern`, since an app gives the shell no regular expression. */
const FIELD_KEYS = [
	'title',
	'description',
	'enum',
	'minLength',
	'maxLength',
	'minimum',
	'maximum',
] as const;

/**
 * A prompt's fields for a command's input (7.1, 6.4): an object of at most 12 plain fields, `string`, `number`,
 * `integer` or `boolean`, each with its title, description, choices and bounds; none at all for a command that takes
 * none. Undefined for any other input, which the palette cannot ask for. A field's `pattern` and `format` are left to
 * the command's own schema, which checks the input when it runs.
 */
export function promptSchemaOf(json: unknown): PromptSchemaV1 | undefined {
	const schema = json as { type?: unknown; properties?: unknown; required?: unknown } | undefined;
	if (schema?.type !== 'object') return undefined;
	// A choice of shapes, a reference or a condition is no form of plain fields (blocker 4: a top-level `oneOf`).
	if (COMPOSED.some((word) => word in (schema as object))) return undefined;
	const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
	if (typeof properties !== 'object' || Array.isArray(properties)) return undefined;
	const keys = Object.keys(properties);
	if (keys.length > 12 || !keys.every((key) => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key)))
		return undefined;
	const fields: Record<string, PromptFieldV1> = {};
	for (const key of keys) {
		const property = properties[key] ?? {};
		if (COMPOSED.some((word) => word in property)) return undefined;
		const type = property.type;
		if (type !== 'string' && type !== 'number' && type !== 'integer' && type !== 'boolean')
			return undefined;
		const field: Record<string, unknown> = { type };
		for (const name of FIELD_KEYS) {
			const value = property[name];
			if (value === undefined) continue;
			if ((name === 'title' || name === 'description') && typeof value === 'string')
				field[name] = value.slice(0, name === 'title' ? 80 : 200);
			else if (name === 'enum' && Array.isArray(value) && value.length <= 50) field[name] = value;
			else if (typeof value === 'number') field[name] = value;
		}
		fields[key] = field as unknown as PromptFieldV1;
	}
	const required = Array.isArray(schema.required)
		? schema.required.filter((key): key is string => typeof key === 'string' && keys.includes(key))
		: [];
	return {
		type: 'object',
		properties: fields,
		...(required.length > 0 ? { required } : {}),
	} as PromptSchemaV1;
}

/** A kernel refusal, as `createConfirmations`' kit makes one. */
export type Fail = (
	code: LoamKernelErrorCode,
	message: string,
	suggestion: string,
	extra?: { details?: Record<string, unknown>; retryable?: boolean }
) => CommandResult<never>;

/** The refusals of 7.2 and 16, each in words with its suggestion. */
export function refusalsOf(fail: Fail) {
	const pending = (row: StoredConfirmation) =>
		fail(
			'CONFIRMATION_PENDING',
			`'${row.confirmation.command}' waits for the person to confirm it`,
			'Tell the person it is in their inbox; read it with confirmation-get',
			{
				retryable: true,
				details: { notification: row.id, expiresAt: row.confirmation.expiresAt },
			}
		);
	const declined = (command: string, details?: Record<string, unknown>) =>
		fail(
			'CONFIRMATION_DECLINED',
			details?.reason === 'access'
				? `'${command}' was not run: access to it changed before it could`
				: details?.reason === 'withdrawn'
					? `'${command}' was not run: its question closed without the person's answer`
					: `The person declined '${command}'`,
			details?.reason === 'access'
				? 'Check that the app is enabled here and that you may enter this scope, then ask again'
				: 'Ask the person before trying again; do not repeat the call',
			details ? { details } : {}
		);
	const asking = (command: string, overlay: string | undefined) =>
		fail(
			'CONFIRMATION_PENDING',
			`'${command}' waits for the person to answer it in the shell`,
			'Wait for their answer; do not repeat the call',
			{ retryable: true, details: overlay !== undefined ? { overlay } : {} }
		);
	const expired = (command: string) =>
		fail(
			'CONFIRMATION_EXPIRED',
			`No one confirmed '${command}' within 10 minutes`,
			'Ask the person, then call again to raise a new one'
		);
	const slotBusy = () =>
		fail(
			'OVERLAY_MODAL_BUSY',
			'A modal or a prompt is already open, so the shell cannot ask to confirm this',
			'Answer or close it, then call again',
			{ retryable: true }
		);
	const closedPrompt = (prompt: string) =>
		fail(
			'OVERLAY_NOT_FOUND',
			`The input prompt '${prompt}' closed before it was answered, so nothing ran`,
			'Open it again with palette-run { command }'
		);
	const noPerson = () =>
		fail(
			'HUMAN_REQUIRED',
			'No one is signed in, so no one can confirm this',
			'Sign in, then try again'
		);
	/** The kernel's answer for a confirmed run whose preview changed since the person looked (phase 5's 7.2). */
	const reshown = (preview: { command: string }, notification?: string) =>
		fail(
			'MOUNT_PREVIEW_CHANGED',
			'Changed since you looked, so nothing ran',
			'Look at it again, then confirm or decline',
			{
				details: {
					preview: preview.command,
					...(notification !== undefined ? { notification } : {}),
				},
			}
		);
	return { pending, declined, asking, expired, slotBusy, closedPrompt, noPerson, reshown };
}

/**
 * A preview's call that would wait for a confirmation, refused (phase 7 specification, 5.5): what a person confirms runs
 * later by its name, which is the installed copy's.
 */
export const unaskedPreview = (fail: Fail, command: string, call: object) =>
	PREVIEW_MARK in call
		? fail(
				'HUMAN_REQUIRED',
				`'${command}' needs a person's confirmation, which a preview cannot ask for, so nothing ran`,
				"Ask the person to run it in the builder, on the preview's console, or publish the app and call it then"
			)
		: undefined;

/** Validate a preview payload on `prompt-settle { preview }` (phase 5's 7.2, #3581). */
export function validPreview(value: unknown): value is AskedPreviewV1 {
	const p =
		value && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	return (
		p !== undefined &&
		typeof p.command === 'string' &&
		p.command.length > 0 &&
		typeof p.digest === 'string' &&
		p.digest.length > 0 &&
		(p.labels === 'whole' || p.labels === 'per-part') &&
		(p.changed === undefined || p.changed === true)
	);
}

/** Build the withdrawn original and fresh replacement rows for a changed-preview reshow (phase 5's 7.2). */
export function reshowRows(
	stored: StoredConfirmation,
	freshId: string,
	preview: unknown,
	now: number
): { withdrawnRow: StoredConfirmation; freshRow: StoredConfirmation } {
	const { claim: _claim, ...kept } = stored;
	const withdrawnRow: StoredConfirmation = {
		...kept,
		confirmation: { ...kept.confirmation, state: 'withdrawn' },
		...(kept.readAt === undefined ? { readAt: now } : {}),
	};
	const { readAt: _readAt, ...unread } = kept;
	const freshRow: StoredConfirmation = {
		...unread,
		id: freshId,
		createdAt: now,
		confirmation: {
			...kept.confirmation,
			preview: preview as never,
			expiresAt: now + CONFIRMATION_TTL_MS,
		},
	};
	return { withdrawnRow, freshRow };
}

/** A header's bound, as `settleInputOf` and the inbox take it. */
const HEADER_MAX = 200;

/** A project's name beside another's: a long one keeps its start and its end, so two that differ late still differ. */
const besideName = (name: string): string =>
	name.length > 48 ? `${name.slice(0, 27)}…${name.slice(-20)}` : name;

/**
 * Where a call acts, in words, or undefined to name no place (phase 5's 6.1, 6.2): the projects it acts on, up to two by
 * name and more by their number, and the workspace beside them or when the call was made in a project. A call that names
 * none acts in its scope.
 */
export function placeOf(
	targets: ReadonlyArray<string | null> | undefined,
	scope: ScopeV1,
	nameOf: (project: string) => string | undefined
): string | undefined {
	if (!targets) return scope.project === undefined ? undefined : nameOf(scope.project);
	const names = targets.flatMap((id) => (id === null ? [] : (nameOf(id) ?? [])));
	const places = names.length > 2 ? [`${names.length} projects`] : names;
	if (targets.includes(null) && (places.length > 0 || scope.project !== undefined))
		places.push('the workspace');
	const last = places.pop();
	return places.length === 0
		? last
		: `${places.map(besideName).join(', ')} and ${besideName(last as string)}`;
}

/** Whether a confirmed call acts on other projects now than its card named, so the person approved something else (6.1). */
export async function actsElsewhere(
	deps: Pick<ConfirmationDeps, 'targetsOf' | 'replaying'>,
	{ command, asked }: Pick<ConfirmationRecordV1, 'command' | 'asked'>,
	input: unknown,
	context: CommandContext
): Promise<boolean> {
	const shown = asked?.targets;
	// A replay follows its entry: a run refused so live is answered from its record.
	if (!shown?.length || !deps.targetsOf || deps.replaying()) return false;
	const now = await deps.targetsOf(command, input, context).catch(() => undefined);
	return now?.length !== shown.length || now.some((each) => !shown.includes(each));
}

/** `text` and then `end`, which is never cut: a long name before it gives way. */
const ending = (text: string, end: string): string =>
	text.slice(0, Math.max(0, HEADER_MAX - end.length)) + end;

/** The header the shell draws (7.2): who asked, for whom, and where; never the app's own words. */
export function confirmationHeaderOf(
	opener: Opener,
	title: string,
	project: string | undefined,
	personLabel: string | null,
	appTitle: (instance: string) => string,
	actor?: { label?: string; id?: string }
): string {
	if (opener.kind === 'agent') {
		const where = project === undefined ? '' : `, in ${project}`;
		// The copilot's name is the kernel's alone (phase 5's 3.2), so its header is too (6.2).
		if (opener.bucket.startsWith('copilot:'))
			return ending(`Copilot, for ${personLabel ?? 'you'}`, where);
		const agent = actor?.label ?? actor?.id ?? 'An agent';
		return ending(`Requested by ${agent} for ${personLabel ?? 'you'}`, where);
	}
	const where = project === undefined ? '' : ` in ${project}`;
	if (opener.kind === 'app')
		return ending(`${appTitle(opener.owner.id)} asks to run ${title}`, where);
	return ending(`Run ${title}`, `${where}?`);
}

/**
 * `prompt-settle`'s input (7.1, 7.2): close the palette's input prompt, open a confirmation in the slot, keep a slot
 * decline, record an inbox preview or changed-preview reshow for replay (#3581), or end an act on its row.
 */
export function settleInputOf(z: SettingsKit['z']) {
	const str = (max: number) => z.string().check(z.minLength(1), z.maxLength(max));
	const scope = () => z.strictObject({ workspace: str(128), project: z.optional(str(128)) });
	const base = () => ({ id: str(64), person: str(256), command: str(128) });
	return z.strictObject({
		close: z.optional(str(64)),
		reason: z.optional(z.enum(['user', 'replaced'])),
		settle: z.optional(
			z.strictObject({
				...base(),
				state: z.enum(['confirmed', 'declined']),
				result: z.optional(z.unknown()),
			})
		),
		preview: z.optional(
			z.strictObject({
				...base(),
				preview: z.unknown(),
				fresh: z.optional(str(64)),
				at: z.optional(z.number()),
			})
		),
		decline: z.optional(
			z.strictObject({
				...base(),
				key: str(128),
				caller: str(160),
				header: str(200),
				title: str(120),
				prompt: str(200),
				danger: z.boolean(),
				scope: scope(),
				input: z.unknown(),
				// The interface the declined call came through (phase 5's 9.1): an app's call to another app's command is `apps`.
				ciface: z.optional(z.enum(['palette', 'apps'])),
			})
		),
		open: z.optional(
			z.strictObject({
				id: str(64),
				key: str(128),
				command: str(128),
				caller: z.optional(str(160)),
				header: str(200),
				prompt: str(200),
				danger: z.boolean(),
				scope: z.optional(scope()),
				input: z.unknown(),
				// A released mounted command's preview (phase 5's 7.2), the kernel's own read.
				preview: z.optional(z.unknown()),
			})
		),
	});
}

/**
 * The bus's note of a confirmation on the call's `bus` field (phase 5 specification, 9.2), which the journal keeps: a
 * new row raised, each one answered, by id, person, scope, command and who raised it, never its input. Not a slot's.
 */
export function noteBus(
	context: CommandContext,
	event: 'asked' | 'confirmed' | 'declined' | 'withdrawn',
	row: StoredConfirmation
): void {
	if (row.cslot !== undefined) return;
	const held = context as { bus?: BusNotesV1 };
	held.bus ??= {};
	const bus = held.bus;
	const raiser = raisingApp(row.cbucket);
	const note: BusConfirmationV1 = {
		notification: row.id,
		person: row.person,
		scope: row.scope,
		command: row.confirmation.command,
		...(raiser !== undefined ? { raiser } : {}),
		...(row.raiserAgent !== undefined ? { agent: row.raiserAgent } : {}),
		...(typeof row.confirmation.session === 'string' ? { session: row.confirmation.session } : {}),
	};
	if (event === 'asked') bus.raised = note;
	else {
		bus.answered ??= [];
		bus.answered.push(note);
	}
}

/** A confirmation the confirmations' gate named in the call's `bus` field (9.2): raised new, or answered. */
export interface BusConfirmationV1 {
	notification: string;
	person: string;
	scope: ScopeV1;
	/** The command it asks for, whose owner is the instance it targets. */
	command: string;
	/** The instance that raised it, when an app did. */
	raiser?: string;
	/** The agent that raised it, by id, when an agent did (`raiserAgent`). */
	agent?: string;
	/** The copilot session, when the copilot raised it. */
	session?: string;
}

/** A run lifecycle change named in the call's `bus` field (phase 5 specification, 9.8). */
export interface BusRunNoteV1 {
	kind: 'run-started' | 'run-updated' | 'run-shared' | 'run-stopped';
	run: string;
	person?: string;
	sponsor?: string;
	project?: string;
	scope?: ScopeV1;
	sharedProjects?: string[];
}

/** The `bus` context field (journaled): what a call raised or answered of the inbox's confirmations, and run events. */
export interface BusNotesV1 {
	raised?: BusConfirmationV1;
	answered?: BusConfirmationV1[];
	runs?: BusRunNoteV1[];
}

/** Each person's confirmation writes, one at a time: counts and writes never interleave. */
export function createPersonSerial(): <T>(person: string, work: () => Promise<T>) => Promise<T> {
	const chains = new Map<string, Promise<unknown>>();
	return function serial<T>(person: string, work: () => Promise<T>): Promise<T> {
		const run = (chains.get(person) ?? Promise.resolve()).then(work, work);
		const tail = run.then(
			() => undefined,
			() => undefined
		);
		chains.set(person, tail);
		void tail.then(() => {
			if (chains.get(person) === tail) chains.delete(person);
		});
		return run;
	};
}

/** Deterministic confirmation id drawn from `context.random` (replays the same). */
export const newConfirmationId = (
	context: CommandContext,
	prefix: 'ntf' | 'sntf' | 'cnf'
): string => {
	const draw = () => (context.random?.next() ?? Math.random()).toString(36).slice(2);
	return `${prefix}_${`${draw()}${draw()}0000000000000000`.slice(0, 16)}`;
};

/**
 * Withdraws matching pending confirmations for `whose`, recording any already-claimed confirmation ids on
 * `context.skippedClaims` so replay preserves the order between the claim and a later change of person (#6126).
 */
export async function withdrawPending(options: {
	context: CommandContext;
	whose: string;
	match: (row: StoredConfirmation) => boolean;
	personChange?: boolean;
	replaying: boolean;
	now: number;
	rowsOf: (person: string) => Promise<StoredConfirmation[]>;
	putBack: (row: StoredConfirmation, ctx?: CommandContext) => Promise<void>;
	observed: (context: CommandContext, event: 'withdrawn', row: StoredConfirmation) => Promise<void>;
	acting: ReadonlySet<string>;
	runningSlots: ReadonlyMap<string, string>;
	claimedBeforeChange: Set<string>;
}): Promise<number> {
	const {
		context,
		whose,
		match,
		personChange,
		replaying,
		now,
		rowsOf,
		putBack,
		observed,
		acting,
		runningSlots,
		claimedBeforeChange,
	} = options;
	const recorded = (context as { skippedClaims?: unknown }).skippedClaims;
	const skippedClaims =
		replaying && Array.isArray(recorded)
			? new Set(recorded.filter((value): value is string => typeof value === 'string'))
			: undefined;
	if (personChange && skippedClaims) {
		for (const id of skippedClaims) claimedBeforeChange.add(id);
	}
	const skipped: string[] = [];
	let count = 0;
	for (const row of await rowsOf(whose)) {
		if (!match(row)) continue;
		const state = stateNow(row.confirmation, now);
		if (state !== 'pending') {
			if (!replaying && (row.claim !== undefined || acting.has(row.id))) skipped.push(row.id);
			continue;
		}
		if (row.claim !== undefined || skippedClaims?.has(row.id)) {
			if (!replaying) skipped.push(row.id);
			continue;
		}
		if (replaying) claimedBeforeChange.delete(row.id);
		await putBack(
			{
				...row,
				confirmation: { ...row.confirmation, state: 'withdrawn' },
				...(row.readAt === undefined ? { readAt: now } : {}),
			},
			context
		);
		await observed(context, 'withdrawn', row);
		count++;
	}
	if (!replaying) {
		if (personChange) {
			for (const [slotId, owner] of runningSlots) {
				if (owner === whose) skipped.push(slotId);
			}
		}
		if (skipped.length > 0) {
			const existing = (context as { skippedClaims?: string[] }).skippedClaims;
			const merged = existing ? [...new Set([...existing, ...skipped])] : [...new Set(skipped)];
			(context as { skippedClaims?: string[] }).skippedClaims = merged.sort();
		}
	}
	return count;
}
