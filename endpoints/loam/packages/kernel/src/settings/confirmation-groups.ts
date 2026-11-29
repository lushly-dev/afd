/**
 * @fileoverview Confirmation groups (`confirmation-group-act`, phase 5 specification, 9.5, T40, D180):
 * confirms or declines a group of pending confirmations together while preventing unseen sweep-ins
 * (`CONFIRMATION_GROUP_CHANGED`) and keeping destructive, approval-held, preview, `confirm_prompt`,
 * and tainted confirmations individual (`CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED`).
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import type { KernelFieldContext } from '../context-fields.js';
import type { LoamKernelErrorCode } from '../errors.js';
import type { AccessActorV1 } from '../scope/access.js';
import type { ConfirmationDeps } from './confirmation-deps.js';
import { type StoredConfirmation, stateNow } from './confirmation-parts.js';

export interface ConfirmationGroupItemResultV1 {
	confirmation: string;
	state: 'confirmed' | 'declined' | 'failed';
	error?: { code: string; message: string; suggestion?: string };
}

export interface ConfirmationGroupResultV1 {
	group: string;
	answer: 'confirm' | 'decline';
	results: ConfirmationGroupItemResultV1[];
}

export interface ConfirmationAnswerOptionsV1 {
	groupConfirm?: true;
	replayDirectOnly?: true;
}

export interface ConfirmationGroupHost {
	deps: ConfirmationDeps;
	fail(
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		extra?: { retryable?: boolean; details?: Record<string, unknown> }
	): CommandResult<never>;
	personOf(context: CommandContext): string | undefined;
	noPerson(): CommandResult<never>;
	readOrder(context: CommandContext): void;
	rowsOf(person: string): Promise<StoredConfirmation[]>;
	readOne(person: string, id: string): Promise<StoredConfirmation | undefined>;
	putBack(row: StoredConfirmation, context: CommandContext): Promise<void>;
	serial<T>(person: string, work: () => Promise<T>): Promise<T>;
	isActing(id: string): boolean;
	observedDeclined(context: CommandContext, row: StoredConfirmation): Promise<void>;
	takeReplayOrigin(origin: string | undefined): ReplayOriginRecordV1 | undefined;
	answer(
		notice: NotificationV1,
		given: 'confirm' | 'decline' | undefined,
		context: CommandContext,
		options?: ConfirmationAnswerOptionsV1
	): Promise<CommandResult>;
}

const GROUP_CHANGED_SUGGESTION =
	'Re-read pending confirmations with copilot-session-get or notification-list and review the updated group before confirming';
export const INDIVIDUAL_REQUIRED_SUGGESTION =
	'Review and confirm each destructive, approval-held or tainted action individually with notification-act, or decline the group';
const ACCESS_DECLINED_MESSAGE =
	'The confirmation could not run because access or availability changed';
const ACCESS_DECLINED_SUGGESTION = 'Review permissions and the remaining pending confirmations';

/**
 * Deterministic creation-order comparator: within a turn, `trace.call` (`cpc_0001`, `cpc_0002`, ...) reflects the
 * exact proposal order even when parallel tool calls settle out of order; otherwise order by `createdAt` then `id`.
 */
const byCreationOrder = (a: StoredConfirmation, b: StoredConfirmation): number => {
	const aCall = a.confirmation.trace?.call;
	const bCall = b.confirmation.trace?.call;
	if (aCall !== undefined && bCall !== undefined && aCall !== bCall) {
		return aCall < bCall ? -1 : 1;
	}
	return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
};

export function individualRequiredFailure(
	fail: ConfirmationGroupHost['fail'],
	id: string
): CommandResult<never> {
	return fail(
		'CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED',
		`Confirmation '${id}' must be answered individually`,
		INDIVIDUAL_REQUIRED_SUGGESTION,
		{ retryable: false, details: { confirmation: id } }
	);
}

export interface ReplayOriginRecordV1 {
	settled: Set<string>;
	refused: Map<string, CommandResult>;
}

export function createReplayOriginTracker(): {
	note(origin: string | undefined, confirmationId: string): void;
	noteRefusal(origin: string | undefined, confirmationId: string, result: CommandResult): void;
	take(origin: string | undefined): ReplayOriginRecordV1 | undefined;
	clear(): void;
} {
	const byOrigin = new Map<string, ReplayOriginRecordV1>();
	const ensure = (origin: string): ReplayOriginRecordV1 => {
		let entry = byOrigin.get(origin);
		if (!entry) {
			entry = { settled: new Set(), refused: new Map() };
			byOrigin.set(origin, entry);
		}
		return entry;
	};
	return {
		note(origin, confirmationId) {
			if (!origin) return;
			ensure(origin).settled.add(confirmationId);
		},
		noteRefusal(origin, confirmationId, result) {
			if (!origin) return;
			ensure(origin).refused.set(confirmationId, result);
		},
		take(origin) {
			if (!origin) return undefined;
			const found = byOrigin.get(origin);
			byOrigin.delete(origin);
			return found;
		},
		clear() {
			byOrigin.clear();
		},
	};
}

/** Whether `row` must be confirmed individually rather than in a group (9.5 rule 3, T40, D180). */
export function requiresIndividualConfirm(
	row: StoredConfirmation,
	deps: Pick<ConfirmationDeps, 'heldBy' | 'askedFor'>
): boolean {
	const record = row.confirmation;
	if (record.danger === true) return true;
	if (record.asked === undefined) return true;
	if (record.preview !== undefined) return true;
	if (record.asked.reason !== 'policy') return true;
	if (record.asked.chain.some((step) => step.id === 'destructive' || step.id === 'approval'))
		return true;
	if (deps.heldBy?.(record.command) !== undefined) return true;
	if (deps.askedFor(record.command) !== undefined) return true;
	return false;
}

export function createConfirmationGroupCommand(host: ConfirmationGroupHost): ZodCommandDefinition {
	const { deps, fail } = host;
	const { kit } = deps;
	const { z } = kit;
	const activeGroups = new Set<string>();

	const groupInput = z.strictObject({
		group: z.string().check(z.minLength(1), z.maxLength(128)),
		confirmations: z
			.array(z.string().check(z.minLength(1), z.maxLength(64)))
			.check(z.minLength(1), z.maxLength(20)),
		answer: z.enum(['confirm', 'decline']),
	});
	const groupJson: JsonSchema = {
		type: 'object',
		properties: {
			group: { type: 'string', minLength: 1, maxLength: 128 },
			confirmations: {
				type: 'array',
				items: { type: 'string', minLength: 1, maxLength: 64 },
				minItems: 1,
				maxItems: 20,
			},
			answer: { type: 'string', enum: ['confirm', 'decline'] },
		},
		required: ['group', 'confirmations', 'answer'],
		additionalProperties: false,
	};

	return kit.define<typeof groupInput, ConfirmationGroupResultV1>({
		name: 'confirmation-group-act',
		title: 'Answer a confirmation group',
		description:
			'Confirm or decline a group of pending confirmations together while keeping destructive, approval-held and tainted actions individual',
		category: 'confirmation',
		mutation: true,
		executionTime: 'fast',
		input: groupInput,
		jsonSchema: groupJson,
		async handler(input, context) {
			if (deps.openerOf(context).kind !== 'shell') {
				return fail(
					'HUMAN_REQUIRED',
					'Only a person answers a confirmation group, as themselves',
					'Ask the person to answer it from the shell'
				);
			}
			if (new Set(input.confirmations).size !== input.confirmations.length) {
				return fail(
					'VALIDATION_ERROR',
					'confirmations must not contain duplicate ids',
					'Pass each pending confirmation id at most once'
				);
			}
			const person = host.personOf(context);
			if (person === undefined) return host.noPerson();
			const now = kit.callNow(context);
			const groupKey = `${person}\0${input.group}`;
			const actor = context.actor as AccessActorV1;

			const plan = await host.serial(
				person,
				async (): Promise<
					| { refused: CommandResult<never> }
					| { replayPrefix: ConfirmationGroupItemResultV1[]; replayNext?: StoredConfirmation }
					| { declined: ConfirmationGroupItemResultV1[] }
					| { rows: StoredConfirmation[]; lockGroup: boolean }
				> => {
					host.readOrder(context);
					const allRows = (await host.rowsOf(person)).filter(
						(row) =>
							row.cslot === undefined &&
							row.archivedAt === undefined &&
							deps.allows(actor, row.scope)
					);
					const byId = new Map(allRows.map((row) => [row.id, row]));
					const listed: StoredConfirmation[] = [];
					for (const id of input.confirmations) {
						const row = byId.get(id);
						if (!row || row.confirmation.group !== input.group) {
							return {
								refused: fail(
									'NOTIFICATION_NOT_FOUND',
									`You have no confirmation '${id}' in group '${input.group}'`,
									'List your pending confirmations with copilot-session-get or notification-list'
								),
							};
						}
						listed.push(row);
					}

					// During replay, only reconstruct items settled or pre-dispatch refused by child runs whose
					// `origin` is THIS `confirmation-group-act` trace; stale or duplicate group calls fall through.
					if (deps.replaying() && input.answer === 'confirm') {
						const replayed = host.takeReplayOrigin(context.traceId);
						if (
							replayed !== undefined &&
							(replayed.settled.size > 0 || replayed.refused.size > 0)
						) {
							const ordered = [...listed].sort(byCreationOrder);
							const results: ConfirmationGroupItemResultV1[] = [];
							let replayNext: StoredConfirmation | undefined;
							for (const row of ordered) {
								const refused = replayed.refused.get(row.id);
								if (refused !== undefined) {
									const err = refused.error;
									results.push({
										confirmation: row.id,
										state: 'failed',
										error: {
											code: err?.code ?? 'COMMAND_FAILED',
											message: err?.message ?? `Confirmation '${row.id}' failed`,
											...(err?.suggestion ? { suggestion: err.suggestion } : {}),
										},
									});
									break;
								}
								if (!replayed.settled.has(row.id)) {
									replayNext = row;
									break;
								}
								const record = row.confirmation;
								if (record.state === 'confirmed') {
									if (row.readAt === undefined)
										await host.putBack({ ...row, readAt: now }, context);
									const outcome = record.result as CommandResult | undefined;
									if (outcome?.success === false) {
										const err = outcome.error;
										results.push({
											confirmation: row.id,
											state: 'failed',
											error: {
												code: err?.code ?? 'COMMAND_FAILED',
												message: err?.message ?? `Command '${record.command}' failed`,
												...(err?.suggestion ? { suggestion: err.suggestion } : {}),
											},
										});
										break;
									}
									results.push({ confirmation: row.id, state: 'confirmed' });
								} else if (record.state === 'declined' && record.reason === 'access') {
									if (row.readAt === undefined)
										await host.putBack({ ...row, readAt: now }, context);
									results.push({
										confirmation: row.id,
										state: 'failed',
										error: {
											code: 'CONFIRMATION_DECLINED',
											message: ACCESS_DECLINED_MESSAGE,
											suggestion: ACCESS_DECLINED_SUGGESTION,
										},
									});
									break;
								} else {
									break;
								}
							}
							return { replayPrefix: results, ...(replayNext ? { replayNext } : {}) };
						}
					}

					const isPendingState = (row: StoredConfirmation): boolean =>
						stateNow(row.confirmation, now) === 'pending';
					const pendingInGroup = allRows.filter(
						(row) => row.confirmation.group === input.group && isPendingState(row)
					);
					if (pendingInGroup.length === 0) {
						return {
							refused: fail(
								'NOTIFICATION_NOT_FOUND',
								`No pending confirmations remain in group '${input.group}'`,
								'List your notices with notification-list'
							),
						};
					}

					if (input.answer === 'confirm') {
						if (
							activeGroups.has(groupKey) ||
							pendingInGroup.some((row) => row.claim !== undefined || host.isActing(row.id))
						) {
							// Live contention depends on overlapping in-flight execution; record it so serial replay
							// reproduces the refusal without dispatching any child for the losing submit.
							(context as KernelFieldContext).replay = 'recorded';
							return {
								refused: fail(
									'CONFIRMATION_GROUP_CHANGED',
									`Confirmations in group '${input.group}' are already being answered`,
									GROUP_CHANGED_SUGGESTION,
									{
										retryable: true,
										details: {
											group: input.group,
											pending: [...pendingInGroup].sort(byCreationOrder).map((row) => row.id),
										},
									}
								),
							};
						}
						const listedIds = new Set(input.confirmations);
						const exactMatch =
							pendingInGroup.length === listedIds.size &&
							pendingInGroup.every((row) => listedIds.has(row.id));
						if (!exactMatch) {
							return {
								refused: fail(
									'CONFIRMATION_GROUP_CHANGED',
									`Pending confirmations in group '${input.group}' no longer match the listed ids`,
									GROUP_CHANGED_SUGGESTION,
									{
										retryable: true,
										details: {
											group: input.group,
											pending: [...pendingInGroup].sort(byCreationOrder).map((row) => row.id),
										},
									}
								),
							};
						}
						const blocked = [...pendingInGroup]
							.sort(byCreationOrder)
							.filter((row) => requiresIndividualConfirm(row, deps));
						if (blocked.length > 0) {
							const ids = blocked.map((row) => row.id);
							return {
								refused: fail(
									'CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED',
									`Confirmation(s) ${ids.join(', ')} in group '${input.group}' must be answered individually`,
									INDIVIDUAL_REQUIRED_SUGGESTION,
									{
										retryable: false,
										details: { group: input.group, confirmations: ids },
									}
								),
							};
						}
						activeGroups.add(groupKey);
						return { rows: [...pendingInGroup].sort(byCreationOrder), lockGroup: true };
					}

					const recordedSkipped = (context as { skippedClaims?: unknown }).skippedClaims;
					const skippedClaims =
						deps.replaying() && Array.isArray(recordedSkipped)
							? new Set(recordedSkipped.filter((v): v is string => typeof v === 'string'))
							: undefined;
					const claimedPending = listed
						.filter(
							(row) => isPendingState(row) && (row.claim !== undefined || host.isActing(row.id))
						)
						.sort(byCreationOrder);
					if (!deps.replaying() && claimedPending.length > 0) {
						(context as { skippedClaims?: string[] }).skippedClaims = claimedPending.map(
							(row) => row.id
						);
					}
					const toDecline = listed
						.filter(
							(row) =>
								isPendingState(row) &&
								row.claim === undefined &&
								!host.isActing(row.id) &&
								!skippedClaims?.has(row.id)
						)
						.sort(byCreationOrder);
					if (toDecline.length === 0) {
						if (claimedPending.length > 0) {
							(context as KernelFieldContext).replay = 'recorded';
						}
						return {
							refused: fail(
								'NOTIFICATION_NOT_FOUND',
								`None of the listed confirmations in group '${input.group}' is pending`,
								'List your notices with notification-list'
							),
						};
					}
					// Perform decline writes atomically inside the same `serial(person)` turn as selection so no
					// concurrent confirm can claim a selected row between planning and writing.
					deps.noteInbox(context);
					const declined: ConfirmationGroupItemResultV1[] = [];
					for (const row of toDecline) {
						const { claim: _claim, ...kept } = row;
						await host.putBack(
							{
								...kept,
								confirmation: {
									...kept.confirmation,
									state: 'declined',
									reason: 'person',
									answeredAt: now,
								},
								...(kept.readAt === undefined ? { readAt: now } : {}),
							},
							context
						);
						await host.observedDeclined(context, row);
						declined.push({ confirmation: row.id, state: 'declined' });
					}
					return { declined };
				}
			);

			if ('refused' in plan) return plan.refused;
			if ('declined' in plan) {
				return kit.success({ group: input.group, answer: 'decline', results: plan.declined });
			}
			if ('replayPrefix' in plan) {
				const results = [...plan.replayPrefix];
				if (plan.replayNext) {
					const direct = await host.answer(plan.replayNext, 'confirm', context, {
						groupConfirm: true,
						replayDirectOnly: true,
					});
					if (!direct.success) {
						const err = direct.error;
						results.push({
							confirmation: plan.replayNext.id,
							state: 'failed',
							error: {
								code: err?.code ?? 'COMMAND_FAILED',
								message: err?.message ?? `Confirmation '${plan.replayNext.id}' failed`,
								...(err?.suggestion ? { suggestion: err.suggestion } : {}),
							},
						});
					} else {
						const data = direct.data as
							| { state?: string; changed?: boolean; replaySkipped?: boolean }
							| undefined;
						if (data?.changed === true) {
							results.push({
								confirmation: plan.replayNext.id,
								state: 'failed',
								error: {
									code: 'CONFIRMATION_GROUP_CHANGED',
									message: `Confirmation '${plan.replayNext.id}' changed before it could run`,
									suggestion: GROUP_CHANGED_SUGGESTION,
								},
							});
						} else if (data?.replaySkipped !== true && data?.state === 'declined') {
							results.push({
								confirmation: plan.replayNext.id,
								state: 'failed',
								error: {
									code: 'CONFIRMATION_DECLINED',
									message: ACCESS_DECLINED_MESSAGE,
									suggestion: ACCESS_DECLINED_SUGGESTION,
								},
							});
						}
					}
				}
				return kit.success({ group: input.group, answer: 'confirm', results });
			}

			const results: ConfirmationGroupItemResultV1[] = [];
			try {
				for (const row of plan.rows) {
					const answered = await host.answer(
						row,
						input.answer,
						context,
						input.answer === 'confirm' ? { groupConfirm: true } : undefined
					);
					if (!answered.success) {
						const err = answered.error;
						results.push({
							confirmation: row.id,
							state: 'failed',
							error: {
								code: err?.code ?? 'COMMAND_FAILED',
								message: err?.message ?? `Confirmation '${row.id}' failed`,
								...(err?.suggestion ? { suggestion: err.suggestion } : {}),
							},
						});
						break;
					}
					const data = answered.data as
						| { state?: string; reason?: string; changed?: boolean }
						| undefined;
					if (data?.changed === true) {
						results.push({
							confirmation: row.id,
							state: 'failed',
							error: {
								code: 'CONFIRMATION_GROUP_CHANGED',
								message: `Confirmation '${row.id}' changed before it could run`,
								suggestion: GROUP_CHANGED_SUGGESTION,
							},
						});
						break;
					}
					if (data?.state === 'declined') {
						results.push({
							confirmation: row.id,
							state: 'failed',
							error: {
								code: 'CONFIRMATION_DECLINED',
								message: ACCESS_DECLINED_MESSAGE,
								suggestion: ACCESS_DECLINED_SUGGESTION,
							},
						});
						break;
					}
					if (data?.state !== 'confirmed') {
						results.push({
							confirmation: row.id,
							state: 'failed',
							error: {
								code: 'CONFIRMATION_GROUP_CHANGED',
								message: `Confirmation '${row.id}' was no longer pending (${data?.state ?? 'unknown'})`,
								suggestion: GROUP_CHANGED_SUGGESTION,
							},
						});
						break;
					}
					const stored = await host.readOne(person, row.id);
					const outcome = stored?.confirmation.result as CommandResult | undefined;
					if (outcome?.success === false) {
						const err = outcome.error;
						results.push({
							confirmation: row.id,
							state: 'failed',
							error: {
								code: err?.code ?? 'COMMAND_FAILED',
								message: err?.message ?? `Command '${row.confirmation.command}' failed`,
								...(err?.suggestion ? { suggestion: err.suggestion } : {}),
							},
						});
						break;
					}
					results.push({ confirmation: row.id, state: 'confirmed' });
				}
			} finally {
				if (plan.lockGroup) activeGroups.delete(groupKey);
			}

			return kit.success({
				group: input.group,
				answer: input.answer,
				results,
			});
		},
	}) as unknown as ZodCommandDefinition;
}
