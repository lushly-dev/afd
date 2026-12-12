import { z } from 'zod';
import { type CommandResult, ErrorCodes, failure, success } from '../../types/command-result.js';

import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import {
	API_KEY_ID_PATTERN,
	API_KEY_SCOPES,
	BROAD_API_KEY_SCOPES,
	KNOWN_API_KEY_SCOPES,
	MIN_API_KEY_TOKEN_LENGTH,
	generateApiKeyToken,
	hasWriteScope,
	hashApiKeyToken,
} from './keys.js';
import { parseExplicitUtcTimestamp } from './store.js';

const ApiKeysCreateInputSchema = z.object({
	id: z
		.string()
		.regex(
			API_KEY_ID_PATTERN,
			'Use lowercase letters, digits, ".", "_" or "-" (at most 64), such as lushly-preview',
		)
		.describe('Key id, unique per environment (the api_keys primary key)'),
	name: z.string().trim().min(1).describe('Who or what uses the key'),
	scopes: z
		.array(z.string())
		.min(1)
		.describe(`Scopes to grant: ${KNOWN_API_KEY_SCOPES.join(', ')}`),
	node: z
		.string()
		.trim()
		.min(1)
		.optional()
		.describe(
			'Node id to bind this key to (covers that node and its descendants); omit for unbound',
		),
	rateLimit: z
		.number()
		.int()
		.positive()
		.optional()
		.describe('Requests per minute (the API defaults to 100)'),
	expiresAt: z
		.string()
		.min(1)
		.optional()
		.describe('Optional ISO-8601 expiry timestamp; requests after this time are refused'),
	token: z
		.string()
		.min(MIN_API_KEY_TOKEN_LENGTH)
		.optional()
		.describe(
			'Use this token instead of generating one (at least 32 characters, so never the dev key)',
		),
});

type ApiKeysCreateInput = z.input<typeof ApiKeysCreateInputSchema>;

const ApiKeyDataSchema = z.object({
	id: z.string(),
	name: z.string(),
	createdAt: z.string(),
	scopes: z.array(z.string()),
	node: z.string().nullable().optional(),
	rateLimit: z.number().optional(),
	expiresAt: z.string().optional(),
});

const ApiKeysCreateOutputSchema = z.object({
	keyId: z.string(),
	/** Shown once; store it in the consumer's secret store. */
	token: z.string(),
	tokenHash: z.string(),
	/** One entry for that environment's VIOLET_API_KEYS_JSON array. */
	seed: z.object({ token: z.string(), data: ApiKeyDataSchema }),
	sql: z.object({
		/** Inserts the key directly, without a redeploy. Holds the hash, not the token. */
		insert: z.string(),
		/** Revokes the key later. Seed upserts never clear revoked_at. */
		revoke: z.string(),
	}),
});

type ApiKeysCreateOutput = z.infer<typeof ApiKeysCreateOutputSchema>;

function sqlString(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Generate a hosted API key and the material to install it, without touching
 * any database: a seed entry for VIOLET_API_KEYS_JSON plus insert and revoke SQL.
 */
export const apiKeysCreateCommand = defineVioletCommand<
	typeof ApiKeysCreateInputSchema,
	ApiKeysCreateOutput
>({
	name: 'violet-key-seed',
	description:
		'Generate a hosted API key: token, hash, a VIOLET_API_KEYS_JSON seed entry, and insert/revoke SQL (offline)',
	category: 'system',
	mutation: false,
	expose: VIOLET_EXPOSE,
	access: 'root',
	inputSchema: ApiKeysCreateInputSchema,
	outputSchema: ApiKeysCreateOutputSchema,

	async handler(rawInput: ApiKeysCreateInput): Promise<CommandResult<ApiKeysCreateOutput>> {
		const input = ApiKeysCreateInputSchema.parse(rawInput);
		const scopes = [...new Set(input.scopes)];

		const unknown = scopes.filter((scope) => !KNOWN_API_KEY_SCOPES.includes(scope));
		if (unknown.length > 0) {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `Unknown scope(s): ${unknown.join(', ')}`,
				suggestion: `Use ${KNOWN_API_KEY_SCOPES.join(', ')}`,
			});
		}

		// A page's key needs its origins, which only violet-key-create records and checks (phase B3)
		if (scopes.includes(API_KEY_SCOPES.themeRead)) {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `A page's key ('${API_KEY_SCOPES.themeRead}') lists the origins it may be used from, which an offline seed does not carry`,
				suggestion:
					"Make the page's key on the hosted service with violet-key-create, the root key, a node and its origins",
			});
		}

		if (scopes.includes(API_KEY_SCOPES.changesApprove) && hasWriteScope(scopes)) {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `A key cannot hold '${API_KEY_SCOPES.changesApprove}' together with a write scope`,
				suggestion: `Keep writing and '${API_KEY_SCOPES.changesApprove}' on separate keys`,
			});
		}

		let expiresAt: string | undefined;
		if (input.expiresAt !== undefined) {
			const parsed = parseExplicitUtcTimestamp(input.expiresAt);
			if (!parsed) {
				return failure({
					code: ErrorCodes.VALIDATION_ERROR,
					message: `Invalid expiresAt '${input.expiresAt}': must be an ISO-8601 timestamp with an explicit timezone`,
					suggestion:
						'Pass a valid ISO-8601 timestamp with a timezone (such as 2027-01-01T00:00:00Z), or omit expiresAt for a key that does not expire',
				});
			}
			expiresAt = parsed;
		}

		const token = input.token ?? generateApiKeyToken();
		const tokenHash = hashApiKeyToken(token);
		const data = {
			id: input.id,
			name: input.name,
			createdAt: new Date().toISOString(),
			scopes,
			...(input.node !== undefined ? { node: input.node } : {}),
			...(input.rateLimit !== undefined ? { rateLimit: input.rateLimit } : {}),
			...(expiresAt !== undefined ? { expiresAt } : {}),
		};

		const columns = ['key_id', 'token_hash', 'name', 'scopes'];
		const values = [
			sqlString(input.id),
			sqlString(tokenHash),
			sqlString(input.name),
			`${sqlString(JSON.stringify(scopes))}::jsonb`,
		];
		if (input.node !== undefined) {
			columns.push('node_id');
			values.push(sqlString(input.node));
		}
		columns.push('rate_limit');
		values.push(String(input.rateLimit ?? 'NULL'));
		if (expiresAt !== undefined) {
			columns.push('expires_at');
			values.push(`${sqlString(expiresAt)}::timestamptz`);
		}
		const insert = `INSERT INTO api_keys (${columns.join(', ')}) VALUES (${values.join(', ')});`;
		const revoke = `UPDATE api_keys SET revoked_at = NOW(), updated_at = NOW() WHERE key_id = ${sqlString(input.id)};`;

		const broad = scopes.filter((scope) =>
			(BROAD_API_KEY_SCOPES as readonly string[]).includes(scope),
		);

		return success(
			{ keyId: input.id, token, tokenHash, seed: { token, data }, sql: { insert, revoke } },
			{
				reasoning: `Generated key '${input.id}' with ${scopes.join(', ')}. Nothing was stored: add the seed to one environment's VIOLET_API_KEYS_JSON and redeploy, or run the insert on that environment's database.`,
				warnings:
					broad.length > 0
						? [
								{
									code: 'BROAD_SCOPE',
									message: `Broad scope(s) ${broad.join(', ')}; prefer resource scopes such as tokens:read and export:read`,
								},
							]
						: undefined,
			},
		);
	},

	examples: [
		{
			description: 'Read-only key for a consumer backend on preview',
			input: {
				id: 'lushly-preview',
				name: 'Lushly (preview)',
				scopes: ['tokens:read', 'export:read'],
				rateLimit: 100,
			},
		},
		{
			description: 'Limited smoke key that only reads nodes',
			input: {
				id: 'smoke-preview-limited',
				name: 'Preview smoke (limited)',
				scopes: ['nodes:read'],
				rateLimit: 5,
			},
		},
	],
});
