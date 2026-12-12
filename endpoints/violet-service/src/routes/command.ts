/**
 * Command Route
 *
 * `POST /api/v1/command` runs a violet-afd command by name, with the semantics of
 * `POST /api/command` in endpoints/violet-server: the body is `{ command, input }` and the answer
 * is the command's own CommandResult. `GET /api/v1/commands` lists what the route runs.
 *
 * It sits under `/api/v1/*`, so the caller's API key and the rate limit apply as on every other
 * route. On top of them, each command needs the scopes `command-policy.ts` lists for it, and a
 * command that file does not list is refused. The command runs with `commandContext(c)`, the one
 * context every route uses, so the registry sees the caller's whole call scope and applies its own
 * rules (root-only commands, and node binding once phase B2 enforces it) as it does on every route.
 * Writes are recorded in the audit log by the commands themselves.
 */

import { zValidator } from '@hono/zod-validator';
import {
	canonicalCommandName,
	commandRestPath,
	isRootScope,
	registry,
	scopesAllow,
} from '@lushly-dev/violet-afd/worker';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { type CommandRoutePolicy, commandRoutePolicy } from '../command-policy.js';
import { insufficientScope } from '../middleware/auth.js';
import { callScopeOf, commandContext, getDb, getRequestId } from '../middleware/context.js';
import { respond, validationErrorHook } from '../respond.js';
import type { ApiKeyData, Bindings, Variables } from '../types.js';

type ApiContext = Context<{ Bindings: Bindings; Variables: Variables }>;

/**
 * The largest request body the route reads: 4 MiB, under the 4.5 MB a Vercel function accepts, so
 * a body that is too large is refused here with a suggestion rather than by the platform.
 */
export const COMMAND_BODY_LIMIT_BYTES = 4 * 1024 * 1024;

const CommandBodySchema = z.object({
	command: z.string().min(1).max(100),
	input: z.record(z.string(), z.unknown()).optional().default({}),
});

export const command = new Hono<{ Bindings: Bindings; Variables: Variables }>();

/**
 * GET /api/v1/commands
 *
 * The commands the route runs, each with the scopes it needs and whether the caller's key has them.
 * Refused commands are left out.
 */
command.get('/commands', (c) => {
	const apiKey = c.get('apiKey');
	const commands = registry.list().flatMap((cmd) => {
		const policy = commandRoutePolicy(cmd.name);
		if (!policy || 'refused' in policy) return [];
		const needs = 'root' in policy ? ['*'] : 'scopes' in policy ? [...policy.scopes] : [];
		return [
			{
				name: cmd.name,
				description: cmd.description,
				category: cmd.category,
				...(cmd.mutation !== undefined ? { mutation: cmd.mutation } : {}),
				...('root' in policy ? { root: true } : {}),
				scopes: needs,
				...('anyOf' in policy ? { anyOfScopes: policy.anyOf.map((option) => [...option]) } : {}),
				allowed: allowedFor(policy, apiKey),
			},
		];
	});
	return c.json({
		success: true,
		data: { total: commands.length, commands },
		meta: { requestId: getRequestId(c) },
	});
});

/**
 * POST /api/v1/command
 *
 * Body: `{ "command": "violet-token-override", "input": { ... } }`. Answers with the command's
 * CommandResult; a failure carries the HTTP status of its code, as the REST routes do.
 */
command.post(
	'/command',
	bodyLimit({
		maxSize: COMMAND_BODY_LIMIT_BYTES,
		onError: () => {
			throw new HTTPException(413, {
				message: `Request body exceeds ${COMMAND_BODY_LIMIT_BYTES} bytes`,
			});
		},
	}),
	zValidator('json', CommandBodySchema, validationErrorHook),
	async (c) => {
		const { command: requested, input } = c.req.valid('json');
		const requestId = getRequestId(c);
		// An old name (#1781) is checked as the command it now runs; the registry runs it and warns
		const name = canonicalCommandName(requested);
		const policy = commandRoutePolicy(name);

		if (policy && 'refused' in policy) {
			return notAllowed(c, `${name} is not available over HTTP`, policy.refused);
		}

		const definition = registry.get(name);
		if (!definition) {
			return c.json(
				{
					success: false,
					error: {
						code: 'COMMAND_NOT_FOUND',
						message: `Command '${name}' not found`,
						suggestion: 'Use GET /api/v1/commands to list the commands this route runs',
					},
					meta: { requestId },
				},
				404,
			);
		}

		// Fail closed: a command nobody has given scopes to is not run
		if (!policy) {
			return notAllowed(
				c,
				`${name} has no scope rule for the command route yet, so it is not run over HTTP`,
				'Use GET /api/v1/commands to list the commands this route runs',
			);
		}

		if ('scopes' in policy) {
			const held = c.get('apiKey')?.scopes ?? [];
			const missing = policy.scopes.filter((scope) => !scopesAllow(held, scope));
			if (missing.length > 0) return insufficientScope(c, missing);
		} else if ('anyOf' in policy) {
			const held = c.get('apiKey')?.scopes ?? [];
			const satisfied = policy.anyOf.some((option) =>
				option.every((scope) => scopesAllow(held, scope)),
			);
			if (!satisfied) {
				if (name === 'violet-node-update') {
					const updates =
						input && typeof input === 'object' && !Array.isArray(input)
							? (input as Record<string, unknown>).updates
							: null;
					if (updates && typeof updates === 'object' && !Array.isArray(updates)) {
						const keys = Object.keys(updates as Record<string, unknown>);
						if (keys.length === 1 && keys[0] === 'protected') {
							return insufficientScope(c, ['changes:approve']);
						}
						if (keys.length > 0 && !keys.includes('protected')) {
							return insufficientScope(c, ['nodes:write']);
						}
						if (keys.includes('protected') && keys.length > 1) {
							return insufficientScope(c, ['nodes:write', 'changes:approve']);
						}
					}
				}
				return insufficientScope(c, [...new Set(policy.anyOf.flat())], { anyOf: true });
			}
		}
		// A root-only command is refused by the registry itself (call-scope.ts), from the same scope

		const result = await registry.execute(requested, input, commandContext(c, getDb(c)));
		// RFC 9745: a deprecated command still runs, flagged for the caller with its successor, as
		// violet-server's POST /api/command does
		if (definition.deprecated) {
			c.header('Deprecation', 'true');
			c.header(
				'Link',
				`</api/v1/${commandRestPath(definition.deprecated.replacement)}>; rel="successor-version"`,
			);
		}
		return respond(c, result, requestId);
	},
);

function notAllowed(c: ApiContext, message: string, suggestion: string): Response {
	return c.json(
		{
			success: false,
			error: {
				code: 'COMMAND_NOT_ALLOWED',
				message,
				suggestion,
				retryable: false,
			},
			meta: { requestId: getRequestId(c) },
		},
		403,
	);
}

/** Whether the key may run a command under this policy, by the same rules the route and registry apply. */
function allowedFor(
	policy: Exclude<CommandRoutePolicy, { refused: string }>,
	apiKey: ApiKeyData | undefined,
): boolean {
	if (!apiKey) return false;
	if ('root' in policy) return isRootScope(callScopeOf(apiKey));
	if ('anyOf' in policy) {
		return policy.anyOf.some((option) =>
			option.every((scope) => scopesAllow(apiKey.scopes, scope)),
		);
	}
	return policy.scopes.every((scope) => scopesAllow(apiKey.scopes, scope));
}
