/**
 * @fileoverview The internal commands a surface's port refuses through, so the refusal reaches the
 * journal (phase 2 specification, 3.6 and 12): a scope the app named, and an embed's mutation; and, from phase 4's
 * step 10, a call over one of the limits the port enforces (its section 11). In the late chunk, on Zod Mini, beside
 * the shell's other commands; `INTERNAL_COMMANDS` keeps them out of every list.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import {
	type AnyZodCommandDefinition,
	defineCommandWithSchema,
	type JsonSchema,
} from '@lushly-dev/afd-server/define';
import * as z from 'zod/mini';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure } from '../errors.js';
import type { KernelLimits } from '../limits.js';

const refuseInput = z.strictObject({ command: z.string().check(z.maxLength(256)) });
const REFUSE_JSON: JsonSchema = {
	type: 'object',
	properties: { command: { type: 'string', maxLength: 256 } },
	required: ['command'],
	additionalProperties: false,
};

/** `app-scope-refuse`'s: `level`, when an app made in the builder asked to leave its project (D266). */
const scopeInput = z.strictObject({
	command: z.string().check(z.maxLength(256)),
	level: z.optional(z.enum(['workspace'])),
});

/** Why an app made in the builder, running in a project, may not call at the workspace; a preview's refusal too. */
export const leavesProject = (command: string) =>
	[
		'SCOPE_NOT_GRANTED',
		`This app runs in a project, so it cannot call '${command}' outside it`,
		'Call it with no level; what the app keeps outside projects is there when it is opened outside one',
		{ details: { command } },
	] as const;

/** What the port refuses by a limit (section 11): the view broker's message, an input, and the call rate. */
const PORT_LIMITS = ['messageBytes', 'inputBytes', 'callsPerSecond'] as const;

const limitInput = z.strictObject({
	command: z.string().check(z.maxLength(256)),
	limit: z.enum(PORT_LIMITS),
	bound: z.int().check(z.minimum(1)),
	retryAfterMs: z.optional(z.int().check(z.minimum(1))),
	// A value with no JSON form (R2), or too many reads in flight (the trust review's 8).
	reason: z.optional(z.enum(['json', 'reads'])),
});

/**
 * `app-limit-refuse`'s answer, by the limit: `INPUT_TOO_LARGE` with `details: { limit }`, or `RATE_LIMITED` with
 * `details: { limit, retryAfterMs }`, each with a suggestion naming the key an owner sets (section 16).
 */
export function limitRefusal(
	command: string,
	limit: (typeof PORT_LIMITS)[number],
	bound: number,
	retryAfterMs = 1,
	reason?: 'json' | 'reads'
) {
	if (reason === 'json') {
		return kernelFailure(
			'VALIDATION_ERROR',
			`The input of '${command}' has no JSON form, so it is over every limit`,
			'Send JSON values: no cycle, no BigInt, no function',
			{ details: { limit: bound } }
		);
	}
	if (reason === 'reads') {
		return kernelFailure(
			'RATE_LIMITED',
			`This app has ${bound} resource reads in flight already`,
			`Wait ${retryAfterMs} ms, for one to finish, then read again`,
			{ retryable: true, details: { limit: bound, retryAfterMs } }
		);
	}
	if (limit === 'callsPerSecond') {
		return kernelFailure(
			'RATE_LIMITED',
			`This app called '${command}' over its rate of ${bound} calls a second`,
			`Wait ${retryAfterMs} ms, then retry; an owner sets loam.limits.callsPerSecond`,
			{ retryable: true, details: { limit: bound, retryAfterMs } }
		);
	}
	return kernelFailure(
		'INPUT_TOO_LARGE',
		limit === 'inputBytes'
			? `The input of '${command}' is over ${bound} bytes of JSON`
			: `A message to '${command}' is over ${bound} bytes of JSON, so it was dropped`,
		`Send less, or ask an owner to raise loam.limits.${limit}`,
		{ details: { limit: bound } }
	);
}

export function createPortRefusals(limits?: KernelLimits): AnyZodCommandDefinition[] {
	return [
		defineCommandWithSchema<typeof limitInput, never>({
			name: 'app-limit-refuse',
			description:
				"Refuses an app's call over one of the shell's limits, so the refusal reaches the journal",
			category: 'app',
			mutation: false,
			executionTime: 'instant',
			input: limitInput,
			jsonSchema: {
				type: 'object',
				properties: {
					command: { type: 'string', maxLength: 256 },
					limit: { type: 'string', enum: [...PORT_LIMITS] },
					bound: { type: 'integer', minimum: 1 },
					retryAfterMs: { type: 'integer', minimum: 1 },
					reason: { type: 'string', enum: ['json', 'reads'] },
				},
				required: ['command', 'limit', 'bound'],
				additionalProperties: false,
			},
			async handler(input, context: CommandContext) {
				// Counted here, on the call's clock and for the instance the kernel set, so a replay counts the same.
				const caller = (context as KernelFieldContext).caller;
				if (caller !== undefined)
					limits?.refused(caller, input.limit, context.clock?.now() ?? Date.now());
				return limitRefusal(
					input.command,
					input.limit,
					input.bound,
					input.retryAfterMs,
					input.reason
				);
			},
		}),
		defineCommandWithSchema<typeof scopeInput, never>({
			name: 'app-scope-refuse',
			description: 'Refuses a scope an app named, so the refusal reaches the journal',
			category: 'app',
			mutation: false,
			executionTime: 'instant',
			input: scopeInput,
			jsonSchema: {
				...REFUSE_JSON,
				properties: {
					...REFUSE_JSON.properties,
					level: { type: 'string', enum: ['workspace'] },
				},
			},
			async handler(input) {
				if (input.level) return kernelFailure(...leavesProject(input.command));
				return kernelFailure(
					'SCOPE_NOT_GRANTED',
					`An app may not choose the scope of '${input.command}'`,
					"Scope is the shell's: call with no scope, or with level 'workspace'",
					{ details: { command: input.command } }
				);
			},
		}),
		defineCommandWithSchema<typeof refuseInput, never>({
			name: 'app-embed-refuse',
			description: "Refuses an embed's mutation, so the refusal reaches the journal",
			category: 'app',
			mutation: false,
			executionTime: 'instant',
			input: refuseInput,
			jsonSchema: REFUSE_JSON,
			async handler(input) {
				return kernelFailure(
					'EMBED_READ_ONLY',
					`An embedded surface is read-only, so '${input.command}' cannot run from it`,
					'Open the document or app itself to change it',
					{ details: { command: input.command } }
				);
			},
		}),
	];
}
