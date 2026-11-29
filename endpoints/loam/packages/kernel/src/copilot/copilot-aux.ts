/**
 * @fileoverview Auxiliary copilot commands (`copilot-session-list`, `copilot-provider-list`,
 * `approval-health-get`, `copilot-port-refuse`, `copilot-turn-settle`), kept apart from `commands.ts`
 * so `commands.ts` stays well under the file-size ceiling. Lives in the `late-copilot` chunk.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { CopilotDeps } from './deps.js';
import type { Enforcement } from './enforce.js';
import type { ApprovalHealthV1, Health } from './health.js';
import { SUGGESTIONS } from './pending.js';
import type {
	CopilotAgentCapabilityV1,
	CopilotProviderV1,
	CopilotSessionV1,
	CopilotTurnV1,
} from './types.js';

/** Wrap an agent capability so a direct delegation run can only journal port refusals, never dispatch parent commands (9.5). */
export function directDelegationRefusalCapability(
	refuse: CopilotAgentCapabilityV1['refuse']
): CopilotAgentCapabilityV1 {
	const deny = (key: string) =>
		refuse('Parent agent dispatch is refused during a direct delegation run', [key]);
	return {
		refuse,
		call: () => deny('call'),
		listCommands: async () => [],
		confirmation: () => deny('confirmation'),
		unit: () => deny('unit'),
		composing: () => undefined,
		delegateBegin: async () => ({
			ok: false,
			error: {
				code: 'COPILOT_PORT_REFUSED',
				message: 'Parent agent dispatch is refused during a direct delegation run',
			},
		}),
	};
}

/** Build the withdrawal payload for `copilot-turn-settle` (3.5, 9.5). */
export const withdrawalOf = (
	session: CopilotSessionV1,
	pending: ReadonlyMap<string, number>,
	extraIds: readonly string[] = []
) => ({
	person: session.person,
	ids: [...new Set([...pending.keys(), ...extraIds])],
});

/** Turn history formatted for `ContextMessageV1[]` (3.5). */
export const historyOf = (turns: readonly CopilotTurnV1[]) =>
	turns.flatMap((earlier) => [
		{ role: 'user' as const, text: earlier.text },
		...(earlier.reply ? [{ role: 'assistant' as const, text: earlier.reply }] : []),
	]);

export interface AuxCommandsDeps {
	deps: CopilotDeps;
	health: Health;
	enforcement: Pick<Enforcement, 'keyOf'>;
	providers(): readonly CopilotProviderV1[];
	sessionTable: string;
	turnTable: string;
	turnId(session: string, seq: number): string;
	expose: Readonly<{ palette: true; agent: false; mcp: false; cli: false }>;
	portRefuseName: string;
	turnSettleName: string;
	fail: (
		code: Parameters<CopilotDeps['kit']['kernelFailure']>[0],
		message: string,
		suggestion: string,
		retryable?: boolean
	) => CommandResult<never>;
}

export function createAuxCopilotCommands(ctx: AuxCommandsDeps) {
	const { deps, health, enforcement, providers, fail } = ctx;
	const { store, kit } = deps;
	const { z } = kit;
	const sessionRef = z.string().check(z.minLength(1), z.maxLength(64));
	const SESSION_JSON = { type: 'string' as const, minLength: 1, maxLength: 64 };

	const listInput = z.strictObject({
		limit: z.optional(z.int().check(z.minimum(1), z.maximum(50))),
		before: z.optional(sessionRef),
	});
	const sessionList = kit.define<typeof listInput, { sessions: CopilotSessionV1[]; next?: string }>(
		{
			name: 'copilot-session-list',
			title: 'List copilot sessions',
			description: 'List your copilot sessions, newest first',
			category: 'copilot',
			mutation: false,
			executionTime: 'fast',
			input: listInput,
			jsonSchema: {
				type: 'object',
				properties: {
					limit: { type: 'integer', minimum: 1, maximum: 50 },
					before: SESSION_JSON,
				},
				additionalProperties: false,
			},
			expose: ctx.expose,
			async handler(input, context) {
				const person = kit.personOf(context);
				const listed = await store.list<CopilotSessionV1>(ctx.sessionTable, { person } as never);
				const all = listed.data
					.filter((row) => row.person === person)
					.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
				const at = input.before ? all.findIndex((row) => row.id === input.before) : -1;
				if (input.before && at < 0) return kit.success({ sessions: [] });
				const from = input.before ? at + 1 : 0;
				const limit = input.limit ?? 20;
				const sessions = all.slice(from, from + limit);
				const next = from + limit < all.length ? sessions.at(-1)?.id : undefined;
				return kit.success({ sessions, ...(next ? { next } : {}) });
			},
		}
	);

	const empty = z.strictObject({});
	const providerList = kit.define<
		typeof empty,
		{ providers: Array<CopilotProviderV1 & { default: boolean }> }
	>({
		name: 'copilot-provider-list',
		title: 'List copilot models',
		description: 'List the models this deployment offers the copilot, never a key or an endpoint',
		category: 'copilot',
		mutation: false,
		executionTime: 'fast',
		input: empty,
		jsonSchema: { type: 'object', properties: {}, additionalProperties: false },
		expose: ctx.expose,
		async handler() {
			const configured = providers();
			const chosen = configured.some((entry) => entry.id === deps.options?.default)
				? deps.options?.default
				: configured[0]?.id;
			return kit.success({
				providers: configured.map(({ id, kind, model }) => ({
					id,
					kind,
					model,
					default: id === chosen,
				})),
			});
		},
	});

	const healthInput = z.strictObject({
		project: z.optional(sessionRef),
		since: z.optional(z.number().check(z.minimum(0))),
	});
	const approvalHealth = kit.define<typeof healthInput, ApprovalHealthV1>({
		name: 'approval-health-get',
		title: 'Show approval health',
		description:
			'How often agents asked you, what you approved and what ran without asking, per command',
		category: 'copilot',
		mutation: false,
		executionTime: 'fast',
		input: healthInput,
		jsonSchema: {
			type: 'object',
			properties: {
				project: { type: 'string', minLength: 1, maxLength: 64 },
				since: { type: 'number', minimum: 0 },
			},
			additionalProperties: false,
		},
		expose: ctx.expose,
		async handler(input, context) {
			const person = kit.personOf(context);
			const pending = (await deps.pendingAsked?.(person, context.traceId)) ?? [];
			const keys = pending.map((row) =>
				enforcement.keyOf(person, row.command, row.scope, row.reason, row.createdAt)
			);
			const read = await health.read(
				person,
				{ project: input.project, since: input.since, now: kit.callNow(context) },
				keys
			);
			const fixed = (command: string) =>
				deps.heldBy?.(command) !== undefined || deps.declares?.(command) === true;
			return kit.success({ ...read, flags: read.flags.filter((flag) => !fixed(flag.command)) });
		},
	});

	const refuseInput = z.strictObject({
		reason: z.string().check(z.maxLength(128)),
		keys: z.array(z.string().check(z.maxLength(64))).check(z.maxLength(32)),
	});
	const portRefuse = kit.define<typeof refuseInput, never>({
		name: ctx.portRefuseName,
		description: 'The agent port’s refusal of a message it does not define, journaled (internal)',
		category: 'copilot',
		mutation: false,
		executionTime: 'fast',
		input: refuseInput,
		jsonSchema: { type: 'object' },
		async handler(input) {
			return fail(
				'COPILOT_PORT_REFUSED',
				`The copilot's port refused a message: ${input.reason}${input.keys.length ? ` (${input.keys.join(', ')})` : ''}`,
				SUGGESTIONS.PORT_REFUSED
			);
		},
	});

	const settleInput = z.strictObject({
		turn: z.optional(z.unknown()),
		withdraw: z.optional(
			z.strictObject({
				person: z.string().check(z.minLength(1), z.maxLength(256)),
				ids: z.array(z.string().check(z.maxLength(64))).check(z.maxLength(200)),
			})
		),
	});
	const turnSettle = kit.define<typeof settleInput, { turn: CopilotTurnV1 }>({
		name: ctx.turnSettleName,
		description: 'The kernel’s record of how a copilot turn ended (boot-only)',
		category: 'copilot',
		mutation: true,
		executionTime: 'fast',
		input: settleInput,
		jsonSchema: { type: 'object' },
		async handler(input, context) {
			const ended = input.withdraw as { person: string; ids: string[] } | undefined;
			if (input.turn === undefined) {
				for (const each of ended?.ids ?? [])
					await deps.withdraw?.(context, { id: each }, ended?.person ?? '');
				return kit.success({ turn: undefined as never });
			}
			const turn = input.turn as CopilotTurnV1;
			const id = ctx.turnId(turn.session, turn.seq);
			const row = { id, ...turn };
			if (await store.get(ctx.turnTable, id)) await store.update(ctx.turnTable, id, row);
			else await store.create(ctx.turnTable, row);
			if (ended) {
				if (turn.state !== 'done') {
					await deps.withdraw?.(context, { session: turn.session, turn: turn.seq }, ended.person);
				}
				for (const each of ended.ids) await deps.withdraw?.(context, { id: each }, ended.person);
			}
			return kit.success({ turn });
		},
	});

	return {
		sessionList: sessionList as unknown as ZodCommandDefinition,
		providerList: providerList as unknown as ZodCommandDefinition,
		approvalHealth: approvalHealth as unknown as ZodCommandDefinition,
		portRefuse: portRefuse as unknown as ZodCommandDefinition,
		turnSettle: turnSettle as unknown as ZodCommandDefinition,
	};
}
