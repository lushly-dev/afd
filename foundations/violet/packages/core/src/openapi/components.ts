/**
 * Shared OpenAPI `components` section (`responses`, `securitySchemes`, and
 * `schemas`) for the hosted Violet API specification.
 */
export function openApiComponents() {
	const scalarOrObject = [{ type: 'string' }, { type: 'number' }, { type: 'object' }];
	const tokenValues = [...scalarOrObject, { type: 'array', items: { oneOf: scalarOrObject } }];
	return {
		responses: {
			RateLimited: {
				description:
					'Rate limit exceeded (error code RATE_LIMITED). Wait Retry-After seconds before retrying.',
				headers: {
					'Retry-After': {
						description: 'Seconds until the window resets',
						schema: { type: 'integer' },
					},
					'X-RateLimit-Limit': { schema: { type: 'integer' } },
					'X-RateLimit-Remaining': { schema: { type: 'integer' } },
					'X-RateLimit-Reset': {
						description: 'Unix time (seconds) when the window resets',
						schema: { type: 'integer' },
					},
				},
				content: {
					'application/json': {
						schema: { $ref: '#/components/schemas/CommandResult' },
						example: {
							success: false,
							error: {
								code: 'RATE_LIMITED',
								message: 'Rate limit exceeded. Try again in 42 seconds.',
							},
							meta: { requestId: 'req_123' },
						},
					},
				},
			},
		},
		securitySchemes: {
			ApiKeyAuth: {
				type: 'apiKey',
				in: 'header',
				name: 'X-API-Key',
			},
		},
		schemas: {
			HealthResponse: {
				type: 'object',
				properties: {
					success: { type: 'boolean' },
					data: {
						type: 'object',
						properties: {
							status: { type: 'string', enum: ['healthy', 'degraded', 'misconfigured'] },
							version: { type: 'string' },
							commands: { type: 'number' },
							timestamp: { type: 'string', format: 'date-time' },
							environment: { type: 'string' },
							storage: { type: 'string', enum: ['neon', 'memory', 'unavailable'] },
							corsOrigins: { type: 'number' },
							apiKeySeeds: {
								type: 'object',
								properties: {
									accepted: { type: 'number' },
									skipped: { type: 'number' },
								},
							},
							migrations: {
								type: 'object',
								properties: {
									applied: { type: 'number' },
									pending: { type: 'array', items: { type: 'string' } },
								},
							},
							issues: {
								type: 'array',
								items: {
									type: 'object',
									properties: {
										severity: { type: 'string', enum: ['error', 'warning'] },
										variable: { type: 'string' },
										code: { type: 'string' },
										entry: { type: 'number' },
										keyId: { type: 'string' },
										message: { type: 'string' },
									},
								},
							},
						},
					},
				},
			},
			HealthCommandsResponse: {
				type: 'object',
				required: ['success', 'data'],
				properties: {
					success: { type: 'boolean' },
					data: {
						type: 'object',
						required: ['total', 'commands'],
						properties: {
							total: { type: 'integer', minimum: 0 },
							commands: {
								type: 'array',
								items: {
									type: 'object',
									required: ['name', 'description', 'category'],
									properties: {
										name: { type: 'string' },
										description: { type: 'string' },
										category: { type: 'string' },
									},
								},
							},
						},
					},
					meta: {
						type: 'object',
						properties: {
							requestId: { type: 'string' },
						},
					},
				},
			},
			OpenApiDocument: {
				type: 'object',
				required: ['openapi', 'info', 'paths'],
				properties: {
					openapi: { type: 'string' },
					info: { type: 'object' },
					servers: { type: 'array', items: { type: 'object' } },
					tags: { type: 'array', items: { type: 'object' } },
					paths: { type: 'object' },
					components: { type: 'object' },
					security: { type: 'array', items: { type: 'object' } },
				},
			},
			CreateNodeInput: {
				type: 'object',
				required: ['name'],
				properties: {
					name: { type: 'string', minLength: 1, maxLength: 100 },
					parentId: { type: 'string' },
					type: {
						type: 'string',
						enum: [
							'root',
							'product',
							'platform',
							'device',
							'locale',
							'theme',
							'experiment',
							'shared',
							'custom',
						],
					},
					description: { type: 'string' },
					tags: { type: 'array', items: { type: 'string' } },
					includes: { type: 'array', items: { type: 'string' } },
					status: { type: 'string', enum: ['active', 'deprecated', 'experimental'] },
					sunsetAt: {
						type: 'string',
						format: 'date',
						description: 'The day a deprecated node goes away (YYYY-MM-DD)',
					},
					replacedBy: { type: 'string', description: 'The node that replaces it' },
				},
			},
			UpdateNodeInput: {
				type: 'object',
				properties: {
					name: { type: 'string', minLength: 1 },
					description: { type: 'string' },
					type: { type: 'string' },
					owner: { type: 'string' },
					status: {
						type: 'string',
						enum: ['active', 'deprecated', 'experimental'],
					},
					sunsetAt: {
						type: ['string', 'null'],
						format: 'date',
						description: 'The day a deprecated node goes away (YYYY-MM-DD); null clears it',
					},
					replacedBy: {
						type: ['string', 'null'],
						description: 'The node that replaces it; null clears it',
					},
					tags: { type: 'array', items: { type: 'string' } },
					includes: { type: 'array', items: { type: 'string' } },
					includePolicy: { type: 'string', enum: ['merge', 'override'] },
					protected: {
						type: 'boolean',
						description:
							'When true, changes that reach this node must go through a proposal and be applied by a key with changes:approve',
					},
				},
			},
			SpecimenMapInput: {
				type: 'object',
				required: ['map'],
				properties: {
					map: {
						type: 'object',
						description:
							'{ component: { role: tokenId } }, e.g. { "button": { "background": "btn.bg" } }; a null token removes the role',
						additionalProperties: {
							type: 'object',
							additionalProperties: { type: ['string', 'null'] },
						},
					},
					replace: { type: 'boolean', description: 'Replace the stored map instead of merging' },
				},
			},
			AddTokenInput: {
				type: 'object',
				required: ['token', 'value'],
				properties: {
					token: { type: 'string', minLength: 1 },
					value: {
						oneOf: tokenValues,
					},
					description: { type: 'string' },
					reason: {
						type: 'string',
						description: 'Optional explanation recorded on the operation and audit event',
					},
				},
			},
			OverrideTokenInput: {
				type: 'object',
				required: ['value'],
				properties: {
					value: {
						oneOf: tokenValues,
						description: 'New token value (string, number, object, or array of these)',
					},
					reason: {
						type: 'string',
						description: 'Optional explanation recorded on the operation and audit event',
					},
				},
			},
			CopyTokenInput: {
				type: 'object',
				required: ['nodeId', 'token', 'fromNodeId'],
				properties: {
					nodeId: { type: 'string', minLength: 1, description: 'Target node ID' },
					token: {
						type: 'string',
						minLength: 1,
						description: 'Source token ID on fromNodeId (mapped to tokenId)',
					},
					fromNodeId: {
						type: 'string',
						minLength: 1,
						description: 'Source node ID to copy from (mapped to fromNode)',
					},
					asTokenId: {
						type: 'string',
						minLength: 1,
						description: 'Optional target token ID when renaming on copy',
					},
					reason: {
						type: 'string',
						description: 'Optional explanation recorded on the operation and audit event',
					},
				},
			},
			ResetTokenInput: {
				type: 'object',
				required: ['nodeId', 'token'],
				properties: {
					nodeId: { type: 'string', minLength: 1, description: 'Target node ID' },
					token: {
						type: 'string',
						minLength: 1,
						description: 'Token ID to reset (mapped to tokenId)',
					},
					ancestorId: {
						type: 'string',
						description:
							'Specific ancestor node ID; defaults to the direct parent (mapped to toAncestor)',
					},
					reason: {
						type: 'string',
						description: 'Optional explanation recorded on the operation and audit event',
					},
				},
			},
			ImpactInput: {
				type: 'object',
				required: ['nodeId', 'changes'],
				properties: {
					nodeId: { type: 'string', minLength: 1 },
					changes: {
						type: 'array',
						minItems: 1,
						maxItems: 50,
						items: {
							type: 'object',
							required: ['type', 'tokenId'],
							properties: {
								type: { type: 'string', enum: ['add', 'override', 'subtract', 'reset'] },
								tokenId: { type: 'string', minLength: 1 },
								value: {
									description: 'Required for add and override',
									oneOf: tokenValues,
								},
								metadata: { type: 'object', description: 'add only' },
								toAncestor: { type: 'string', description: 'reset only; defaults to the parent' },
							},
						},
					},
					includeViolations: { type: 'boolean', default: true },
					limit: {
						type: 'integer',
						minimum: 1,
						maximum: 200,
						default: 200,
						description: 'Maximum number of affected nodes to return per page (max 200)',
					},
					offset: {
						type: 'integer',
						minimum: 0,
						default: 0,
						description: 'Number of affected nodes to skip when paging through large trees',
					},
				},
			},
			CommandRequest: {
				type: 'object',
				required: ['command'],
				properties: {
					command: {
						type: 'string',
						minLength: 1,
						maxLength: 100,
						description: 'The command name, e.g. violet-import-tree or violet-token-override',
					},
					input: {
						type: 'object',
						description: "The command's input, as `violet call <command> --schema` shows it",
					},
				},
			},
			CommandResult: {
				type: 'object',
				properties: {
					success: { type: 'boolean' },
					data: {},
					error: {
						type: 'object',
						properties: {
							code: {
								type: 'string',
								description:
									'Command error codes (e.g. NODE_NOT_FOUND, VALIDATION_ERROR, OPERATION_NOT_ALLOWED) or HTTP-level codes: BAD_REQUEST, UNAUTHORIZED, FORBIDDEN (403, e.g. self-approval or out-of-branch approval), INSUFFICIENT_SCOPE (403, with error.details.scopes), ORIGIN_NOT_ALLOWED (403, a page key used from an origin it does not list), COMMAND_NOT_ALLOWED, NOT_FOUND, CONFLICT (409, e.g. stale or already-decided proposal), PAYLOAD_TOO_LARGE, RATE_LIMITED, NOT_IMPLEMENTED (501), SERVICE_UNAVAILABLE, INTERNAL_ERROR (5xx only)',
							},
							message: { type: 'string' },
							suggestion: { type: 'string' },
						},
					},
					meta: {
						type: 'object',
						properties: {
							requestId: { type: 'string' },
						},
					},
				},
			},
		},
	};
}
