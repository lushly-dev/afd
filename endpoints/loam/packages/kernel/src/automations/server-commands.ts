/**
 * @fileoverview Server-only automation commands for the hosted lane (phase 7 specification, 13.2; D217, D231):
 * `app-event-append`, `automation-claim`, `automation-settle`, `automation-run-list`, `automation-create`,
 * `automation-list` and `automation-delete`. Loaded dynamically only on the gated server kernel so the browser's
 * `automation-wiring` chunk never carries server validation code.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { LoamKernelErrorCode } from '../errors.js';
import type { AccessActorV1 } from '../scope/access.js';
import type { AutomationAppendV1, AutomationDeps } from './automation-commands.js';
import {
	AUTOMATION_LIMITS,
	type AutomationClaimInputV1,
	type AutomationSettleInputV1,
	type AutomationWriteV1,
	projectAutomationRun,
} from './records.js';
import type { AutomationStoreV1 } from './store.js';

const INTERNAL = Object.freeze({ palette: true, agent: false, mcp: false, cli: false });
const utf8 = (text: string) => new TextEncoder().encode(text).length;
const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
const randomOf = (context: CommandContext) => () =>
	(context as { random?: { next(): number } }).random?.next() ?? Math.random();
const short = (value: unknown, max = 256) =>
	typeof value === 'string' && value.length > 0 && value.length <= max;

export interface AutomationServerOptions {
	deps: Pick<AutomationDeps, 'store' | 'workspace' | 'kit'>;
	store: AutomationStoreV1;
	serial<T>(person: string, work: () => Promise<T>): Promise<T>;
	refusalOf(cause: unknown): CommandResult<never>;
	personKey: (actor: AccessActorV1) => string | undefined;
}

export function createAutomationServerCommands(
	options: AutomationServerOptions
): ZodCommandDefinition[] {
	const { deps, store, serial, refusalOf, personKey } = options;
	const { kit } = deps;
	const { z } = kit;
	const fail = (
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string
	): CommandResult<never> => kit.kernelFailure(code, message, suggestion);
	const notSignedIn = () => fail('UNAUTHORIZED', 'This call has no person', 'Sign in again');
	const serve = <I>(
		name: string,
		expose: typeof INTERNAL,
		mutation: boolean,
		work: (person: string, input: I, context: CommandContext) => Promise<CommandResult>
	) =>
		kit.define({
			name,
			title: name,
			description: `${name}, on the hosted server, for the session's person (phase 7's 13.2)`,
			category: 'automations',
			mutation,
			...(mutation ? { undoable: false } : {}),
			executionTime: 'fast',
			expose,
			input: z.unknown() as never,
			jsonSchema: { type: 'object' } as JsonSchema,
			async handler(input: unknown, context: CommandContext) {
				const person = personKey(context.actor as AccessActorV1);
				if (person === undefined) return notSignedIn();
				if (input === null || typeof input !== 'object' || Array.isArray(input))
					return fail('VALIDATION_ERROR', 'The input is not an object', 'Send the shell’s call');
				try {
					return await serial(person, () => work(person, input as I, context));
				} catch (cause) {
					return refusalOf(cause);
				}
			},
		}) as unknown as ZodCommandDefinition;
	const now = (context: CommandContext) => kit.callNow(context);
	return [
		serve<AutomationAppendV1>('app-event-append', INTERNAL, true, async (person, input) => {
			const problem = appendProblem(input);
			if (problem) return fail('VALIDATION_ERROR', problem, 'Send the shell’s call');
			const { appendAppEvents } = await import('../apps/app-events.js');
			await appendAppEvents(
				deps.store as DataAdapter,
				{
					...input,
					workspace: deps.workspace,
					person,
					scope: { ...input.scope, workspace: deps.workspace },
				} as never
			);
			return kit.success({});
		}),
		serve<AutomationClaimInputV1>(
			'automation-claim',
			INTERNAL,
			true,
			async (person, input, context) => {
				const problem = claimProblem(input);
				if (problem) return fail('VALIDATION_ERROR', problem, 'Send the shell’s call');
				return kit.success(await store.claimRound(person, input, now(context)));
			}
		),
		serve<AutomationSettleInputV1>(
			'automation-settle',
			INTERNAL,
			true,
			async (person, input, context) => {
				const problem = settleProblem(input);
				if (problem) return fail('VALIDATION_ERROR', problem, 'Send the shell’s call');
				return kit.success(await store.settle(person, input, now(context)));
			}
		),
		serve('automation-run-list', INTERNAL, false, async (person) =>
			kit.success({ runs: (await store.runs(person)).map(projectAutomationRun) })
		),
		serve<AutomationWriteV1>(
			'automation-create',
			INTERNAL,
			true,
			async (person, input, context) => {
				const problem = writeProblem(input);
				if (problem) return fail('VALIDATION_ERROR', problem, 'Create it from the shell');
				return kit.success({
					automation: await store.create(person, input, now(context), randomOf(context)),
				});
			}
		),
		serve('automation-list', INTERNAL, false, async (person) =>
			kit.success({ automations: await store.list(person) })
		),
		serve<{ automation?: unknown; ifNoRun?: unknown }>(
			'automation-delete',
			INTERNAL,
			true,
			async (person, input, context) => {
				if (typeof input.automation !== 'string')
					return fail('VALIDATION_ERROR', 'Name the automation', 'List them with automation-list');
				return kit.success({
					automation: await store.remove(
						person,
						input.automation,
						input.ifNoRun === true,
						now(context)
					),
				});
			}
		),
	];
}

function appendProblem(input: AutomationAppendV1): string | undefined {
	if (!short(input.traceId) || !short(input.instance) || !short(input.app))
		return 'An append names its call, instance and app';
	if (!['deployment', 'host', 'artifact'].includes(input.source))
		return 'An append names its source';
	if (!isRecord(input.scope)) return 'An append names its scope';
	if (input.artifact !== undefined && !short(input.artifact, 64))
		return 'The artifact is not an id';
	if (input.version !== undefined && !Number.isSafeInteger(input.version))
		return 'The version is not a number';
	if (input.cause !== undefined && !short(input.cause, 64)) return 'The cause is not a run';
	if (!Array.isArray(input.events) || input.events.length === 0 || input.events.length > 100)
		return 'An append carries 1 to 100 events';
	for (const event of input.events) {
		if (!isRecord(event) || !short(event.eventId, 64) || !short(event.event))
			return 'Each event names its id and full name';
		if (!isRecord(event.payload) || utf8(JSON.stringify(event.payload)) > 4096)
			return 'Each event carries a payload of at most 4,096 bytes';
		if (typeof event.at !== 'number' || !Number.isFinite(event.at)) return 'Each event has a time';
	}
	return undefined;
}

function claimProblem(input: AutomationClaimInputV1): string | undefined {
	if (!short(input.executor, 64)) return 'A claim names its executor';
	if (!Array.isArray(input.automations) || input.automations.length > AUTOMATION_LIMITS.perPerson)
		return 'A claim names at most 50 automations';
	if (input.automations.some((each) => !short(each, 64))) return 'An automation is not an id';
	if (
		input.check !== undefined &&
		(!Array.isArray(input.check) ||
			input.check.length > AUTOMATION_LIMITS.perPerson ||
			input.check.some((each) => !short(each, 64)) ||
			[input.automations, input.disable, input.notified, input.revoked].some(
				(each) => each?.length
			))
	)
		return 'A check names at most 50 automations, and nothing to claim or write';
	if (
		input.disable !== undefined &&
		(!Array.isArray(input.disable) || input.disable.some((each) => !short(each, 64)))
	)
		return 'An automation to turn off is not an id';
	if (
		input.notified !== undefined &&
		(!Array.isArray(input.notified) ||
			input.notified.length > AUTOMATION_LIMITS.perPerson ||
			input.notified.some((each) => !short(each, 64)))
	)
		return 'A notified automation is not an id';
	if (
		input.revoked !== undefined &&
		(!Array.isArray(input.revoked) ||
			input.revoked.length > 10_000 ||
			input.revoked.some(
				(each) =>
					!isRecord(each) || !short(each.artifact, 64) || !Number.isSafeInteger(each.version)
			))
	)
		return 'A revoked version names its artifact and version';
	return undefined;
}

function settleProblem(input: AutomationSettleInputV1): string | undefined {
	if (!isRecord(input)) return 'A settle is an object';
	if (!short(input.executor, 64) || !short(input.run, 64))
		return 'A settle names its executor and run';
	if (input.state !== 'done' && input.state !== 'failed') return 'A run ends done or failed';
	const failed = input.state === 'failed';
	if (failed ? !short(input.errorCode, 64) : input.errorCode !== undefined)
		return 'A failed run names its code, and only a failed run';
	const call = input.call as unknown;
	if (call === null) return failed ? undefined : 'A done run names its call';
	if (
		!isRecord(call) ||
		!short(call.command) ||
		!['act', 'ask', 'suggest', undefined].includes(call.mode as string | undefined) ||
		call.outcome !== (failed ? 'error' : 'ok') ||
		(failed ? !short(call.code, 64) : call.code !== undefined) ||
		Object.keys(call).some((key) => !['command', 'mode', 'outcome', 'code'].includes(key))
	)
		return 'A run’s call is { command, mode, outcome, code? }: ok for a done run, an error with its code for a failed one';
	return undefined;
}

function writeProblem(input: AutomationWriteV1): string | undefined {
	if (input.title !== undefined && !short(input.title, AUTOMATION_LIMITS.titleChars))
		return 'The title is 1 to 80 characters';
	if (input.restore !== undefined && !short(input.restore, 64))
		return 'A restore names an automation';
	if (!isRecord(input.trigger) || !short(input.trigger.app) || !short(input.trigger.event))
		return 'Name the trigger';
	if (!isRecord(input.action) || !short(input.action.instance) || !short(input.action.command))
		return 'Name the action';
	if (input.action.artifact !== undefined && !short(input.action.artifact, 64))
		return 'The artifact is not an id';
	if (!isRecord(input.inputMapping)) return 'The mapping is an object';
	const keys = Object.keys(input.inputMapping);
	if (keys.length > AUTOMATION_LIMITS.mappingKeys) return 'At most 32 keys are mapped';
	for (const key of keys) {
		const entry = input.inputMapping[key];
		if (!isRecord(entry)) return 'Each mapping is a pointer or a constant';
		if ('event' in entry) {
			if (typeof entry.event !== 'string' || Object.keys(entry).length !== 1)
				return 'A pointer mapping is { event }';
			if (input.triggerArtifact !== undefined) return "An artifact's event maps constants only";
		} else if (!('value' in entry) || Object.keys(entry).length !== 1)
			return 'A constant mapping is { value }';
		else if (utf8(JSON.stringify(entry.value) ?? '') > AUTOMATION_LIMITS.constantBytes)
			return 'A constant is JSON of at most 1,024 bytes';
	}
	if (!Array.isArray(input.taintSources) || input.taintSources.some((each) => !short(each)))
		return 'The taint is a list of sources';
	if (input.triggerArtifact !== undefined && !short(input.triggerArtifact, 64))
		return 'The artifact is not an id';
	return undefined;
}
