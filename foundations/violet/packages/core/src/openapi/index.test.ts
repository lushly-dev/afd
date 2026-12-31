import { describe, expect, it } from 'vitest';
import { HOSTED_EXPORT_FORMATS, LOCAL_API_SERVER, buildOpenApiSpec } from './index.js';

type OpenApiParameter = {
	name: string;
	in: 'path' | 'query' | 'header' | 'cookie';
	required?: boolean;
	description?: string;
	schema?: {
		type?: string | string[];
		enum?: string[];
		default?: unknown;
		minimum?: number;
		maximum?: number;
	};
};

type OpenApiOperation = {
	tags?: string[];
	deprecated?: boolean;
	summary?: string;
	description?: string;
	security?: Array<Record<string, string[]>>;
	parameters?: OpenApiParameter[];
	requestBody?: {
		required?: boolean;
		content?: Record<string, { schema?: Record<string, unknown> }>;
	};
	responses: Record<
		string,
		{
			$ref?: string;
			description?: string;
			content?: Record<string, { schema?: Record<string, unknown> }>;
		}
	>;
};

type OpenApiSchema = {
	type?: string | string[];
	required?: string[];
	properties?: Record<string, OpenApiSchema & { oneOf?: OpenApiSchema[]; minLength?: number }>;
	items?: OpenApiSchema;
	$ref?: string;
};

type OpenApiSpec = {
	openapi: string;
	servers: Array<{ url: string; description: string }>;
	security: Array<Record<string, string[]>>;
	paths: Record<string, Record<string, OpenApiOperation>>;
	components: {
		responses: Record<string, unknown>;
		securitySchemes: Record<string, unknown>;
		schemas: Record<string, OpenApiSchema>;
	};
};

const PUBLIC_OPERATIONS = [
	['get', '/api/v1/health'],
	['get', '/api/v1/health/commands'],
	['get', '/api/v1/openapi'],
	['get', '/api/v1/openapi/spec.json'],
	['get', '/api/v1/openapi/spec.yaml'],
] as const;

const THIRTEEN_ROUTES = [
	['get', '/api/v1/health/commands'],
	['get', '/api/v1/openapi'],
	['get', '/api/v1/openapi/spec.json'],
	['get', '/api/v1/openapi/spec.yaml'],
	['put', '/api/v1/nodes/{id}/tokens/{token}'],
	['delete', '/api/v1/nodes/{id}/tokens/{token}'],
	['get', '/api/v1/tokens/{token}/lineage'],
	['post', '/api/v1/tokens/copy'],
	['post', '/api/v1/tokens/reset'],
	['get', '/api/v1/analyze/{nodeId}/compliance'],
	['get', '/api/v1/analyze/{nodeId}/deviations'],
	['get', '/api/v1/analyze/compare/{nodeA}/{nodeB}'],
	['get', '/api/v1/analyze/{nodeId}/constraints'],
] as const;

function getSpec(options?: Parameters<typeof buildOpenApiSpec>[0]): OpenApiSpec {
	return buildOpenApiSpec(options) as unknown as OpenApiSpec;
}

function getOperation(spec: OpenApiSpec, method: string, path: string): OpenApiOperation {
	const item = spec.paths[path];
	expect(item, `missing path ${path}`).toBeDefined();
	const op = item?.[method];
	expect(op, `missing operation ${method.toUpperCase()} ${path}`).toBeDefined();
	return op as OpenApiOperation;
}

function collectRefs(value: unknown, refs: string[] = []): string[] {
	if (Array.isArray(value)) {
		for (const item of value) collectRefs(item, refs);
	} else if (value && typeof value === 'object') {
		for (const [key, child] of Object.entries(value)) {
			if (key === '$ref' && typeof child === 'string') refs.push(child);
			else collectRefs(child, refs);
		}
	}
	return refs;
}

function resolveRef(spec: OpenApiSpec, ref: string): unknown {
	expect(ref.startsWith('#/'), `ref must be local: ${ref}`).toBe(true);
	return ref
		.slice(2)
		.split('/')
		.reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], spec);
}

describe('buildOpenApiSpec', () => {
	const spec = getSpec();

	it('produces a valid OpenAPI 3.1.0 document with local and optional deployment servers', () => {
		expect(spec.openapi).toBe('3.1.0');
		expect(spec.security).toEqual([{ ApiKeyAuth: [] }]);
		expect(spec.servers).toEqual([LOCAL_API_SERVER]);

		const deployed = getSpec({
			deploymentUrl: 'https://violet.example.com',
			deploymentDescription: 'Production',
		});
		expect(deployed.servers).toEqual([
			{ url: 'https://violet.example.com', description: 'Production' },
			LOCAL_API_SERVER,
		]);
	});

	it('documents all 13 previously omitted hosted API routes', () => {
		for (const [method, path] of THIRTEEN_ROUTES) {
			getOperation(spec, method, path);
		}
	});

	it('overrides root security with security: [] and omits 429 on all 5 public routes', () => {
		const publicPaths = new Set<string>(PUBLIC_OPERATIONS.map(([, path]) => path));

		for (const [method, path] of PUBLIC_OPERATIONS) {
			const op = getOperation(spec, method, path);
			expect(op.security, `${method.toUpperCase()} ${path} security`).toEqual([]);
			expect(
				op.responses['429'],
				`${method.toUpperCase()} ${path} should omit 429`,
			).toBeUndefined();
		}

		for (const [path, item] of Object.entries(spec.paths)) {
			if (publicPaths.has(path)) continue;
			for (const [method, op] of Object.entries(item)) {
				expect(
					op.security,
					`${method.toUpperCase()} ${path} should inherit ApiKeyAuth`,
				).toBeUndefined();
				expect(op.responses['429'], `${method.toUpperCase()} ${path} should attach 429`).toEqual({
					$ref: '#/components/responses/RateLimited',
				});
			}
		}
	});

	it('documents the 4 public system route contracts and payload shapes', () => {
		const healthCommands = getOperation(spec, 'get', '/api/v1/health/commands');
		expect(healthCommands.tags).toEqual(['system']);
		const healthCommandsSchemaRef =
			healthCommands.responses['200']?.content?.['application/json']?.schema?.$ref;
		expect(healthCommandsSchemaRef).toBe('#/components/schemas/HealthCommandsResponse');
		const healthCommandsSchema = resolveRef(
			spec,
			healthCommandsSchemaRef as string,
		) as OpenApiSchema;
		const dataProps = healthCommandsSchema.properties?.data?.properties;
		expect(dataProps?.total?.type).toBe('integer');
		expect(dataProps?.commands?.type).toBe('array');
		expect(Object.keys(dataProps?.commands?.items?.properties ?? {}).sort()).toEqual([
			'category',
			'description',
			'name',
		]);

		const openapiEnveloped = getOperation(spec, 'get', '/api/v1/openapi');
		expect(openapiEnveloped.tags).toEqual(['system']);
		const envelopedSchema =
			openapiEnveloped.responses['200']?.content?.['application/json']?.schema;
		expect(envelopedSchema).toMatchObject({
			type: 'object',
			properties: {
				success: { type: 'boolean' },
				data: { $ref: '#/components/schemas/OpenApiDocument' },
			},
		});

		const openapiRaw = getOperation(spec, 'get', '/api/v1/openapi/spec.json');
		expect(openapiRaw.tags).toEqual(['system']);
		expect(openapiRaw.responses['200']?.content?.['application/json']?.schema).toEqual({
			$ref: '#/components/schemas/OpenApiDocument',
		});

		const openapiYaml = getOperation(spec, 'get', '/api/v1/openapi/spec.yaml');
		expect(openapiYaml.tags).toEqual(['system']);
		expect(openapiYaml.responses['200']).toBeUndefined();
		expect(openapiYaml.responses['501']?.description).toContain('NOT_IMPLEMENTED');
		expect(openapiYaml.responses['501']?.description).toContain('/api/v1/openapi/spec.json');
		expect(openapiYaml.responses['501']?.content?.['application/json']?.schema).toEqual({
			$ref: '#/components/schemas/CommandResult',
		});
	});

	it('documents the 5 token routes with scopes, parameters, request bodies, and responses', () => {
		const overrideOp = getOperation(spec, 'put', '/api/v1/nodes/{id}/tokens/{token}');
		expect(overrideOp.tags).toEqual(['tokens']);
		expect(overrideOp.description).toContain('tokens:write');
		expect(overrideOp.parameters).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: 'id', in: 'path', required: true }),
				expect.objectContaining({ name: 'token', in: 'path', required: true }),
			]),
		);
		expect(overrideOp.requestBody).toMatchObject({
			required: true,
			content: {
				'application/json': {
					schema: { $ref: '#/components/schemas/OverrideTokenInput' },
				},
			},
		});
		expect(Object.keys(overrideOp.responses).sort()).toEqual([
			'200',
			'400',
			'401',
			'403',
			'404',
			'429',
		]);
		expect(overrideOp.responses['400']?.description).toContain('BAD_REQUEST');
		expect(overrideOp.responses['400']?.description).toContain('VALIDATION_ERROR');
		expect(overrideOp.responses['400']?.description).toContain('INVALID_TOKEN_VALUE');
		expect(overrideOp.responses['400']?.description).toContain('CIRCULAR_REFERENCE');
		expect(overrideOp.responses['400']?.description).toContain('OPERATION_NOT_ALLOWED');
		expect(overrideOp.responses['403']?.description).toContain('tokens:write');
		expect(overrideOp.responses['404']?.description).toContain('NODE_NOT_FOUND');
		expect(overrideOp.responses['404']?.description).toContain('TOKEN_NOT_FOUND');

		const subtractOp = getOperation(spec, 'delete', '/api/v1/nodes/{id}/tokens/{token}');
		expect(subtractOp.tags).toEqual(['tokens']);
		expect(subtractOp.description).toContain('tokens:write');
		expect(subtractOp.parameters).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: 'id', in: 'path', required: true }),
				expect.objectContaining({ name: 'token', in: 'path', required: true }),
				expect.objectContaining({ name: 'reason', in: 'query', schema: { type: 'string' } }),
			]),
		);
		expect(subtractOp.parameters?.find((p) => p.name === 'reason')?.required).toBeFalsy();
		expect(Object.keys(subtractOp.responses).sort()).toEqual([
			'200',
			'400',
			'401',
			'403',
			'404',
			'429',
		]);
		expect(subtractOp.responses['400']?.description).toContain('CIRCULAR_REFERENCE');
		expect(subtractOp.responses['400']?.description).toContain('OPERATION_NOT_ALLOWED');
		expect(subtractOp.responses['403']?.description).toContain('tokens:write');
		expect(subtractOp.responses['404']?.description).toContain('NODE_NOT_FOUND');
		expect(subtractOp.responses['404']?.description).toContain('TOKEN_NOT_FOUND');

		const lineageOp = getOperation(spec, 'get', '/api/v1/tokens/{token}/lineage');
		expect(lineageOp.tags).toEqual(['tokens']);
		expect(lineageOp.description).toContain('tokens:read');
		expect(lineageOp.parameters).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: 'token', in: 'path', required: true }),
				expect.objectContaining({
					name: 'node',
					in: 'query',
					required: true,
					schema: { type: 'string' },
				}),
			]),
		);
		expect(Object.keys(lineageOp.responses).sort()).toEqual([
			'200',
			'400',
			'401',
			'403',
			'404',
			'429',
		]);
		expect(lineageOp.responses['400']?.description).toContain('VALIDATION_ERROR');
		expect(lineageOp.responses['400']?.description).toContain('CIRCULAR_REFERENCE');
		expect(lineageOp.responses['403']?.description).toContain('tokens:read');
		expect(lineageOp.responses['404']?.description).toContain('NODE_NOT_FOUND');
		expect(lineageOp.responses['404']?.description).toContain('TOKEN_NOT_FOUND');

		const copyOp = getOperation(spec, 'post', '/api/v1/tokens/copy');
		expect(copyOp.tags).toEqual(['tokens']);
		expect(copyOp.description).toContain('tokens:write');
		expect(copyOp.requestBody).toMatchObject({
			required: true,
			content: {
				'application/json': {
					schema: { $ref: '#/components/schemas/CopyTokenInput' },
				},
			},
		});
		expect(Object.keys(copyOp.responses).sort()).toEqual([
			'201',
			'400',
			'401',
			'403',
			'404',
			'429',
		]);
		expect(copyOp.responses['400']?.description).toContain('BAD_REQUEST');
		expect(copyOp.responses['400']?.description).toContain('VALIDATION_ERROR');
		expect(copyOp.responses['400']?.description).toContain('CIRCULAR_REFERENCE');
		expect(copyOp.responses['400']?.description).toContain('OPERATION_NOT_ALLOWED');
		expect(copyOp.responses['403']?.description).toContain('tokens:write');
		expect(copyOp.responses['404']?.description).toContain('NODE_NOT_FOUND');

		const resetOp = getOperation(spec, 'post', '/api/v1/tokens/reset');
		expect(resetOp.tags).toEqual(['tokens']);
		expect(resetOp.description).toContain('tokens:write');
		expect(resetOp.requestBody).toMatchObject({
			required: true,
			content: {
				'application/json': {
					schema: { $ref: '#/components/schemas/ResetTokenInput' },
				},
			},
		});
		expect(Object.keys(resetOp.responses).sort()).toEqual([
			'200',
			'400',
			'401',
			'403',
			'404',
			'429',
		]);
		expect(resetOp.responses['400']?.description).toContain('BAD_REQUEST');
		expect(resetOp.responses['400']?.description).toContain('VALIDATION_ERROR');
		expect(resetOp.responses['400']?.description).toContain('INVALID_PARENT');
		expect(resetOp.responses['400']?.description).toContain('OPERATION_NOT_ALLOWED');
		expect(resetOp.responses['403']?.description).toContain('tokens:write');
		expect(resetOp.responses['404']?.description).toContain('NODE_NOT_FOUND');
	});

	it('documents the 4 analyze routes with analyze:read scope, parameters, and responses', () => {
		const complianceOp = getOperation(spec, 'get', '/api/v1/analyze/{nodeId}/compliance');
		expect(complianceOp.tags).toEqual(['analyze']);
		expect(complianceOp.description).toContain('analyze:read');
		expect(complianceOp.parameters).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: 'nodeId', in: 'path', required: true }),
				expect.objectContaining({
					name: 'format',
					in: 'query',
					schema: {
						type: 'string',
						enum: ['summary', 'detailed', 'json'],
						default: 'summary',
					},
				}),
			]),
		);
		expect(Object.keys(complianceOp.responses).sort()).toEqual([
			'200',
			'400',
			'401',
			'403',
			'404',
			'429',
		]);
		expect(complianceOp.responses['400']?.description).toContain('VALIDATION_ERROR');
		expect(complianceOp.responses['400']?.description).toContain('VALIDATION_FAILED');
		expect(complianceOp.responses['403']?.description).toContain('analyze:read');
		expect(complianceOp.responses['404']?.description).toContain('NODE_NOT_FOUND');

		const deviationsOp = getOperation(spec, 'get', '/api/v1/analyze/{nodeId}/deviations');
		expect(deviationsOp.tags).toEqual(['analyze']);
		expect(deviationsOp.description).toContain('analyze:read');
		expect(deviationsOp.parameters).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: 'nodeId', in: 'path', required: true }),
				expect.objectContaining({ name: 'from', in: 'query', schema: { type: 'string' } }),
				expect.objectContaining({ name: 'filter', in: 'query', schema: { type: 'string' } }),
			]),
		);
		expect(Object.keys(deviationsOp.responses).sort()).toEqual([
			'200',
			'400',
			'401',
			'403',
			'404',
			'429',
		]);
		expect(deviationsOp.responses['400']?.description).toContain('INVALID_ANCESTOR');
		expect(deviationsOp.responses['400']?.description).toContain('CIRCULAR_REFERENCE');
		expect(deviationsOp.responses['403']?.description).toContain('analyze:read');
		expect(deviationsOp.responses['404']?.description).toContain('NODE_NOT_FOUND');

		const compareOp = getOperation(spec, 'get', '/api/v1/analyze/compare/{nodeA}/{nodeB}');
		expect(compareOp.tags).toEqual(['analyze']);
		expect(compareOp.deprecated).toBe(true);
		expect(compareOp.description).toContain('analyze:read');
		expect(compareOp.description).toContain('/api/v1/tokens/compare');
		expect(compareOp.parameters).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: 'nodeA', in: 'path', required: true }),
				expect.objectContaining({ name: 'nodeB', in: 'path', required: true }),
				expect.objectContaining({ name: 'filter', in: 'query', schema: { type: 'string' } }),
			]),
		);
		expect(Object.keys(compareOp.responses).sort()).toEqual([
			'200',
			'400',
			'401',
			'403',
			'404',
			'429',
		]);
		expect(compareOp.responses['400']?.description).toContain('RESOLUTION_FAILED');
		expect(compareOp.responses['403']?.description).toContain('analyze:read');
		expect(compareOp.responses['404']?.description).toContain('NODE_NOT_FOUND');

		const constraintsOp = getOperation(spec, 'get', '/api/v1/analyze/{nodeId}/constraints');
		expect(constraintsOp.tags).toEqual(['analyze']);
		expect(constraintsOp.description).toContain('analyze:read');
		expect(constraintsOp.parameters).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: 'nodeId', in: 'path', required: true }),
				expect.objectContaining({
					name: 'includeInherited',
					in: 'query',
					schema: { type: 'boolean', default: true },
				}),
			]),
		);
		expect(Object.keys(constraintsOp.responses).sort()).toEqual([
			'200',
			'401',
			'403',
			'404',
			'429',
		]);
		expect(constraintsOp.responses['403']?.description).toContain('analyze:read');
		expect(constraintsOp.responses['404']?.description).toContain('NODE_NOT_FOUND');
	});

	it('references CommandResult on the 200/201 responses of the 9 new token and analyze routes', () => {
		const successRoutes = [
			['put', '/api/v1/nodes/{id}/tokens/{token}', '200'],
			['delete', '/api/v1/nodes/{id}/tokens/{token}', '200'],
			['get', '/api/v1/tokens/{token}/lineage', '200'],
			['post', '/api/v1/tokens/copy', '201'],
			['post', '/api/v1/tokens/reset', '200'],
			['get', '/api/v1/analyze/{nodeId}/compliance', '200'],
			['get', '/api/v1/analyze/{nodeId}/deviations', '200'],
			['get', '/api/v1/analyze/compare/{nodeA}/{nodeB}', '200'],
			['get', '/api/v1/analyze/{nodeId}/constraints', '200'],
		] as const;

		for (const [method, path, status] of successRoutes) {
			const op = getOperation(spec, method, path);
			expect(
				op.responses[status]?.content?.['application/json']?.schema,
				`${method.toUpperCase()} ${path} ${status}`,
			).toEqual({ $ref: '#/components/schemas/CommandResult' });
		}
	});

	it('defines OverrideTokenInput, CopyTokenInput, ResetTokenInput and fixes existing route drift', () => {
		const overrideSchema = spec.components.schemas.OverrideTokenInput;
		expect(overrideSchema).toBeDefined();
		expect(overrideSchema?.required).toEqual(['value']);
		expect(overrideSchema?.properties?.value?.oneOf).toEqual([
			{ type: 'string' },
			{ type: 'number' },
			{ type: 'object' },
			{
				type: 'array',
				items: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'object' }] },
			},
		]);
		expect(overrideSchema?.properties?.reason?.type).toBe('string');

		const copySchema = spec.components.schemas.CopyTokenInput;
		expect(copySchema).toBeDefined();
		expect(copySchema?.required).toEqual(['nodeId', 'token', 'fromNodeId']);
		expect(copySchema?.properties?.nodeId).toMatchObject({ type: 'string', minLength: 1 });
		expect(copySchema?.properties?.token).toMatchObject({ type: 'string', minLength: 1 });
		expect(copySchema?.properties?.fromNodeId).toMatchObject({ type: 'string', minLength: 1 });
		expect(copySchema?.properties?.asTokenId).toMatchObject({ type: 'string', minLength: 1 });
		expect(copySchema?.properties?.reason?.type).toBe('string');

		const resetSchema = spec.components.schemas.ResetTokenInput;
		expect(resetSchema).toBeDefined();
		expect(resetSchema?.required).toEqual(['nodeId', 'token']);
		expect(resetSchema?.properties?.nodeId).toMatchObject({ type: 'string', minLength: 1 });
		expect(resetSchema?.properties?.token).toMatchObject({ type: 'string', minLength: 1 });
		expect(resetSchema?.properties?.ancestorId?.type).toBe('string');
		expect(resetSchema?.properties?.reason?.type).toBe('string');

		const addTokenSchema = spec.components.schemas.AddTokenInput;
		expect(addTokenSchema?.properties?.reason?.type).toBe('string');

		const exportOp = getOperation(spec, 'get', '/api/v1/export/{nodeId}/{format}');
		expect(exportOp.parameters).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: 'format',
					in: 'path',
					required: true,
					schema: { type: 'string', enum: [...HOSTED_EXPORT_FORMATS] },
				}),
				expect.objectContaining({ name: 'selector', in: 'query', schema: { type: 'string' } }),
				expect.objectContaining({
					name: 'groupByCategory',
					in: 'query',
					schema: { type: 'boolean' },
				}),
				expect.objectContaining({
					name: 'exportStyle',
					in: 'query',
					schema: { type: 'string', enum: ['flat', 'nested'], default: 'nested' },
				}),
			]),
		);
	});

	it('resolves every local $ref and declares every path template parameter as required', () => {
		const refs = collectRefs(spec);
		expect(refs.length).toBeGreaterThan(0);
		for (const ref of refs) {
			expect(resolveRef(spec, ref), ref).toBeDefined();
		}

		for (const [path, item] of Object.entries(spec.paths)) {
			const templateParams = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
			for (const [method, op] of Object.entries(item)) {
				for (const name of templateParams) {
					const param = op.parameters?.find((p) => p.name === name && p.in === 'path');
					expect(param?.required, `${method.toUpperCase()} ${path} {${name}}`).toBe(true);
				}
			}
		}
	});
});
