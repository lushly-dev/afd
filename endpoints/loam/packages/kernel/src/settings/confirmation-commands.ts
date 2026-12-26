/**
 * @fileoverview Confirmation caller commands (`confirmation-get`, `confirmation-withdraw`, phase 4 spec 7.2;
 * phase 5 step 16, 10.1.8; `confirmation-list`, #4358): caller-isolated reads and withdrawal of pending confirmations.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type {
	ConfirmationListedV1,
	ConfirmationPreviewV1,
	ConfirmationStateV1,
	ConfirmationV1,
	OverlayRefV1,
	PromptInputV1,
} from '@lushly-dev/loam-sdk';
import type { LoamKernelErrorCode } from '../errors.js';
import type { AccessActorV1 } from '../scope/access.js';
import { boundedText, strictJson, textJson } from './command-shapes.js';
import type { ConfirmationDeps } from './confirmation-deps.js';
import {
	type AskedPreviewV1,
	bucketOf,
	ID,
	jsonOf,
	ownedBy,
	type StoredConfirmation,
	sessionOfCall,
	settleInputOf,
	stateNow,
	TABLE,
	validPreview,
} from './confirmation-parts.js';

/** A slot confirmation: in this page's memory, answered in the slot, never in the inbox. */
export interface SlotRecord {
	overlayId: string;
	key: string;
	command: string;
	/** The overlay's answer once closed (kept here until read, never re-read from bounded overlay history). */
	answer?: { result: string; reason: string; byPerson: boolean };
}

export interface ConfirmationCommandHelpers {
	personOf(context: CommandContext): string | undefined;
	rowsOf(person: string): Promise<StoredConfirmation[]>;
	readOrder(context: CommandContext): void;
	putBack(row: StoredConfirmation, ctx?: CommandContext): Promise<void>;
	serial<T>(person: string, work: () => Promise<T>): Promise<T>;
	observed(
		context: CommandContext,
		event: 'asked' | 'confirmed' | 'declined' | 'withdrawn',
		row: StoredConfirmation
	): Promise<void>;
	expired(command: string): CommandResult<never>;
	fail(
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		extra?: { details?: Record<string, unknown>; retryable?: boolean }
	): CommandResult<never>;
}

/** Build `confirmation-get`, `confirmation-withdraw` (7.2) and `confirmation-list` (#4358). */
export function createConfirmationReadCommands(
	deps: ConfirmationDeps,
	helpers: ConfirmationCommandHelpers
): [ZodCommandDefinition, ZodCommandDefinition, ZodCommandDefinition] {
	const { kit } = deps;
	const { z } = kit;
	const oneInput = z.strictObject({
		notification: boundedText(z, 64),
	});
	const oneJson: JsonSchema = strictJson({ notification: textJson(64) }, ['notification']);

	/** Whether the call may be told of `row`: its actor may enter its scope now, and its app may hear of that scope. */
	const visible = (row: StoredConfirmation, context: CommandContext): boolean =>
		deps.allows(context.actor as AccessActorV1, row.scope) &&
		deps.mayHear?.(context, row.scope) !== false;

	/** The caller's own confirmation (7.2): only the caller that raised it reads or withdraws it, its person's. */
	async function own(
		notification: string,
		context: CommandContext
	): Promise<StoredConfirmation | CommandResult<never>> {
		const opener = deps.openerOf(context);
		const person = helpers.personOf(context);
		// By bucket (R1): the raising app's instance, or any agent of the same person on the agent interface, which share
		// one, or a named inbound client's own (phase 6's 10.8), or the copilot for its own, or an MCP connected agent's own `mcp:<person>:<agentId>` bucket (10.1.8).
		const caller = bucketOf(opener);
		if (person !== undefined) helpers.readOrder(context);
		const row =
			person === undefined
				? undefined
				: (await helpers.rowsOf(person)).find(
						(each) =>
							each.id === notification &&
							// The copilot's own session's alone (phase 5's 6.2): the one ownership rule.
							ownedBy(each, caller, sessionOfCall(context))
					);
		if (!row || !visible(row, context)) {
			return helpers.fail(
				'NOTIFICATION_NOT_FOUND',
				`You raised no confirmation '${notification}'`,
				'Read only the confirmations this caller raised, by the id CONFIRMATION_PENDING gave'
			);
		}
		return row;
	}

	const get = kit.define<typeof oneInput, ConfirmationV1>({
		name: 'confirmation-get',
		title: 'Read a confirmation',
		description:
			'Read the state and outcome of a confirmation this caller raised: pending, confirmed with the result of the call the shell ran, declined, expired or withdrawn',
		category: 'confirmation',
		mutation: false,
		executionTime: 'instant',
		input: oneInput,
		jsonSchema: oneJson,
		async handler(input, context) {
			const row = await own(input.notification, context);
			if (!('confirmation' in row)) return row;
			const record = row.confirmation;
			const state = stateNow(record, kit.callNow(context));
			return kit.success({
				state,
				...(record.reason !== undefined ? { reason: record.reason } : {}),
				...(state === 'confirmed' && record.result !== undefined
					? { result: structuredClone(record.result) as CommandResult }
					: state === 'expired'
						? { result: helpers.expired(record.command) as CommandResult }
						: {}),
				expiresAt: record.expiresAt,
			});
		},
	});

	const withdrawOne = kit.define<typeof oneInput, { state: ConfirmationStateV1; running?: true }>({
		name: 'confirmation-withdraw',
		title: 'Withdraw a confirmation',
		description:
			'Withdraw a confirmation this caller raised that still waits for the person; it never holds the next call back',
		category: 'confirmation',
		mutation: true,
		executionTime: 'instant',
		input: oneInput,
		jsonSchema: oneJson,
		async handler(input, context) {
			const row = await own(input.notification, context);
			if (!('confirmation' in row)) return row;
			const person = row.person;
			deps.noteInbox(context);
			return helpers.serial(person, async () => {
				const stored = (await helpers.rowsOf(person)).find((each) => each.id === row.id) ?? row;
				const state = stateNow(stored.confirmation, kit.callNow(context));
				// One that ended, or is running, answers where it stands (improvement 15): nothing changes.
				if (state !== 'pending' || stored.claim !== undefined) {
					return kit.success({
						state,
						...(stored.claim !== undefined ? { running: true } : {}),
					});
				}
				// Withdrawn before the person acted on it is not news (R3): marked read.
				await helpers.putBack(
					{
						...stored,
						confirmation: { ...stored.confirmation, state: 'withdrawn' },
						...(stored.readAt === undefined ? { readAt: kit.callNow(context) } : {}),
					},
					context
				);
				await helpers.observed(context, 'withdrawn', stored);
				return kit.success({ state: 'withdrawn' as const });
			});
		},
	});

	const noInput = z.strictObject({});
	const noJson: JsonSchema = strictJson({});

	/**
	 * The caller's own outstanding confirmations (#4358, the owner's decision of 2026-12-06): by the same ownership rule
	 * and for the same person as `confirmation-get`, each still waiting for the person and not yet running, with the
	 * input it was asked with, so an app that lost the ids, as a reload loses them, finds the questions it raised.
	 */
	const list = kit.define<typeof noInput, { confirmations: ConfirmationListedV1[] }>({
		name: 'confirmation-list',
		title: 'List my waiting confirmations',
		description:
			'List the confirmations this caller raised that still wait for the person, each with its id, command, input and expiry; read one with confirmation-get',
		category: 'confirmation',
		mutation: false,
		executionTime: 'instant',
		// An app's port alone at first (D237): never the agent interface, whose bucket every agent of the person shares.
		// The port runs it on the palette's registry through its own list (`apps/port-callable.ts`), so the handler refuses
		// every caller but an app, the person's own palette included.
		expose: { agent: false },
		input: noInput,
		jsonSchema: noJson,
		async handler(_input, context) {
			const opener = deps.openerOf(context);
			const caller = bucketOf(opener);
			if (opener.kind !== 'app') {
				return helpers.fail(
					'CALL_NOT_GRANTED',
					'Only an app lists the confirmations it raised',
					'Read one confirmation by the id CONFIRMATION_PENDING gave, with confirmation-get'
				);
			}
			const person = helpers.personOf(context);
			if (person === undefined) return kit.success({ confirmations: [] });
			helpers.readOrder(context);
			const session = sessionOfCall(context);
			const now = kit.callNow(context);
			const confirmations = (await helpers.rowsOf(person))
				.filter(
					(each) =>
						ownedBy(each, caller, session) &&
						each.claim === undefined &&
						stateNow(each.confirmation, now) === 'pending' &&
						visible(each, context)
				)
				.sort((a, b) => a.createdAt - b.createdAt)
				.map(
					(each): ConfirmationListedV1 => ({
						notification: each.id,
						command: each.confirmation.command,
						...(each.confirmation.input !== undefined
							? { input: structuredClone(each.confirmation.input) }
							: {}),
						expiresAt: each.confirmation.expiresAt,
					})
				);
			return kit.success({ confirmations });
		},
	});

	return [
		get as unknown as ZodCommandDefinition,
		withdrawOne as unknown as ZodCommandDefinition,
		list as unknown as ZodCommandDefinition,
	];
}

export interface PromptSettleHelpers {
	slots: Map<string, SlotRecord>;
	writeDecline(decline: never, context: CommandContext): Promise<void>;
	settleRow(
		ended: {
			id: string;
			person: string;
			command: string;
			state: 'confirmed' | 'declined';
			result?: unknown;
		},
		context: CommandContext
	): Promise<CommandResult | undefined>;
	settlePreview(
		entry: {
			id: string;
			person: string;
			command: string;
			preview: unknown;
			fresh?: string;
			at?: number;
		},
		context: CommandContext
	): Promise<CommandResult | undefined>;
	slotBusy(): CommandResult<never>;
	closedPrompt(id: string): CommandResult<never>;
	fail(
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		extra?: { details?: Record<string, unknown>; retryable?: boolean }
	): CommandResult<never>;
}

/**
 * Replay preview and changed-preview reshow tracking for `prompt-settle { preview }` (#3581).
 * Kept in `confirmation-commands.ts` (same `late-settings` chunk) so `confirmations.ts` stays under 1500 lines.
 */
export function createPreviewReplay(
	deps: Pick<ConfirmationDeps, 'store' | 'replaying'>,
	helpers: {
		rowsOf(person: string): Promise<StoredConfirmation[]>;
		serial<T>(person: string, work: () => Promise<T>): Promise<T>;
		applyReshow(
			stored: StoredConfirmation,
			fresh: string,
			preview: unknown,
			at: number,
			context: CommandContext
		): Promise<void>;
		badSettle(): CommandResult<never>;
	}
) {
	const { rowsOf, serial, applyReshow, badSettle } = helpers;
	const previews = new Map<string, { person: string; command: string; preview: AskedPreviewV1 }>();
	const reshows = new Map<string, { fresh: string; command: string; previewCommand: string }>();
	return {
		takePreview(id: string, person: string, command: string): AskedPreviewV1 | undefined {
			const staged = previews.get(id);
			if (!staged || staged.person !== person || staged.command !== command) return undefined;
			previews.delete(id);
			return staged.preview;
		},
		recordReshow(confirmation: string, fresh: string, command: string, previewCommand: string) {
			reshows.set(confirmation, { fresh, command, previewCommand });
		},
		clear() {
			previews.clear();
			reshows.clear();
		},
		async settlePreview(
			entry: {
				id: string;
				person: string;
				command: string;
				preview: unknown;
				fresh?: string;
				at?: number;
			},
			context: CommandContext
		): Promise<CommandResult | undefined> {
			const { id, person, command, preview, fresh, at } = entry;
			if (!validPreview(preview)) return badSettle();
			if (fresh === undefined) {
				if (at !== undefined) return badSettle();
				if (deps.replaying()) {
					previews.set(id, { person, command, preview: jsonOf(preview) as AskedPreviewV1 });
					return undefined;
				}
				return serial(person, async () => {
					const row = (await rowsOf(person)).find((each) => each.id === id);
					return row?.confirmation.command === command && row.confirmation.preview !== undefined
						? undefined
						: badSettle();
				});
			}
			if (
				typeof at !== 'number' ||
				!Number.isInteger(at) ||
				at < 0 ||
				fresh === id ||
				!ID.test(fresh) ||
				preview.changed !== true
			)
				return badSettle();
			return serial(person, async () => {
				const rows = await rowsOf(person);
				const row = rows.find((each) => each.id === id);
				if (!row || row.confirmation.command !== command) return badSettle();
				if (!deps.replaying()) {
					const replacement = rows.find((each) => each.id === fresh);
					return row.confirmation.state === 'withdrawn' &&
						replacement?.confirmation.command === command
						? undefined
						: badSettle();
				}
				const credit = reshows.get(id);
				if (
					row.confirmation.state !== 'pending' ||
					(await deps.store.get(TABLE, fresh)) !== null ||
					credit?.fresh !== fresh ||
					credit.command !== command ||
					credit.previewCommand !== preview.command
				)
					return badSettle();
				reshows.delete(id);
				await applyReshow(row, fresh, jsonOf(preview), at, context);
				return undefined;
			});
		},
	};
}

/** Build the boot-only `prompt-settle` command (7.1, 7.2). */
export function createPromptSettleCommand(
	deps: ConfirmationDeps,
	helpers: PromptSettleHelpers
): ZodCommandDefinition {
	const { kit, overlays } = deps;
	const { z } = kit;
	const settleInput = settleInputOf(z);
	return kit.define<typeof settleInput, { overlay?: OverlayRefV1 }>({
		name: 'prompt-settle',
		description:
			"The shell's own prompts in the slot: close the palette's input prompt, open a confirmation, keep a decline (7.1, 7.2). Boot's alone",
		category: 'prompt',
		mutation: true,
		executionTime: 'instant',
		input: settleInput,
		jsonSchema: { type: 'object', additionalProperties: true } as JsonSchema,
		async handler(input, context) {
			const { open } = input;
			// The whole input checked before anything is written (sixth round): decline, settle and preview stand alone.
			const kinds =
				Number(input.decline !== undefined) +
				Number(input.settle !== undefined) +
				Number(input.preview !== undefined) +
				Number(input.open !== undefined || input.close !== undefined);
			if (kinds > 1) {
				return helpers.fail(
					'VALIDATION_ERROR',
					'decline, settle and preview are each a whole prompt-settle of its own',
					'None: only the kernel settles one'
				);
			}
			if (
				input.close !== undefined &&
				overlays.get(input.close) &&
				overlays.forOf(input.close)?.kind !== 'input'
			) {
				return helpers.fail(
					'VALIDATION_ERROR',
					'close names the palette input prompt a fill answered or replaced',
					'None: only the kernel closes one'
				);
			}
			if (input.decline) await helpers.writeDecline(input.decline as never, context);
			if (input.settle) {
				const settled = await helpers.settleRow(input.settle, context);
				if (settled) return settled as CommandResult<never>;
			}
			if (input.preview) {
				const err = await helpers.settlePreview(input.preview, context);
				if (err) return err as CommandResult<never>;
			}
			// Checked and reserved in one step, with no await between (blocker 7): the slot is free once the prompt this
			// replaces closes, or nothing opens.
			const held = overlays.modalOpen();
			// The prompt a confirmation replaces must still be open (third round, D): one the person closed meanwhile ends it.
			if (
				open &&
				input.reason === 'replaced' &&
				input.close !== undefined &&
				held?.overlayId !== input.close
			)
				return overlays.get(input.close) ? helpers.slotBusy() : helpers.closedPrompt(input.close);
			if (open && held && held.overlayId !== input.close) return helpers.slotBusy();
			if (input.close !== undefined && overlays.get(input.close)) {
				overlays.close(
					input.close,
					input.reason === 'replaced' ? 'cancel' : 'confirm',
					input.reason ?? 'user'
				);
			}
			if (!open) return kit.success({});
			const prompt: PromptInputV1 = {
				title: open.header,
				body: open.prompt,
				confirmLabel: 'Confirm',
				cancelLabel: 'Decline',
				...(open.danger ? { danger: true } : {}),
			};
			const overlay = overlays.open({ kind: 'shell', id: 'shell' }, 'prompt', prompt, {
				for: {
					command: open.command,
					...(open.caller !== undefined ? { caller: open.caller } : {}),
					kind: 'confirmation',
					...(open.scope !== undefined ? { scope: open.scope } : {}),
					input: open.input,
					...(open.preview ? { preview: open.preview as ConfirmationPreviewV1 } : {}),
				},
			});
			const record: SlotRecord = {
				overlayId: overlay.overlayId,
				key: open.key,
				command: open.command,
			};
			helpers.slots.set(open.id, record);
			const closing = overlays.whenClosed(overlay.overlayId);
			void closing?.settled.then(async (closed) => {
				record.answer = {
					result: closed.result,
					reason: closed.reason,
					byPerson: await closing.byPerson,
				};
			});
			return kit.success({ overlay });
		},
	}) as unknown as ZodCommandDefinition;
}
