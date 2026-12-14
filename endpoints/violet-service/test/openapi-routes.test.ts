/**
 * The OpenAPI document (shared with `violet api spec`) must describe routes
 * the Hono app actually registers, and its export formats must match the
 * export routes.
 */

import { HOSTED_EXPORT_FORMATS, buildOpenApiSpec } from '@lushly-dev/violet-core/worker';
import { describe, expect, it } from 'vitest';
import { createApp, isPublicApiPath } from '../src/app.js';

/**
 * Registered routes the spec does not document yet.
 * A new route must be documented or listed here; all 13 routes from
 * lushly-dev/violet#132 are now covered by buildOpenApiSpec() (#5184).
 */
const UNDOCUMENTED = new Set<string>([]);

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];

/** Registered `METHOD /path` pairs, with Hono `:param` written as `{param}`. */
function registeredRoutes(): Set<string> {
	return new Set(
		createApp()
			.routes.filter((r) => r.method !== 'ALL' && r.path.startsWith('/api/v1/'))
			.map((r) => `${r.method} ${r.path.replace(/:(\w+)/g, '{$1}')}`),
	);
}

/** Documented `METHOD /path` pairs, with the export format enum expanded. */
function documentedRoutes(spec: ReturnType<typeof buildOpenApiSpec>): Set<string> {
	const routes = new Set<string>();
	for (const [path, item] of Object.entries(spec.paths)) {
		for (const method of Object.keys(item).filter((key) => HTTP_METHODS.includes(key))) {
			if (path === '/api/v1/export/{nodeId}/{format}') {
				for (const format of HOSTED_EXPORT_FORMATS) {
					routes.add(`GET /api/v1/export/{nodeId}/${format}`);
				}
				continue;
			}
			routes.add(`${method.toUpperCase()} ${path}`);
		}
	}
	return routes;
}

/** Every `$ref` string in the document. */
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

describe('OpenAPI spec matches the Hono app', () => {
	const spec = buildOpenApiSpec();
	const registered = registeredRoutes();
	const documented = documentedRoutes(spec);

	it('documents only routes the app registers', () => {
		const missing = [...documented].filter((route) => !registered.has(route));
		expect(missing).toEqual([]);
	});

	it('documents every registered route outside the known gaps', () => {
		const undocumented = [...registered].filter(
			(route) =>
				!documented.has(route) &&
				!UNDOCUMENTED.has(route) &&
				route !== 'GET /api/v1/export/{nodeId}/ts',
		);
		expect(undocumented).toEqual([]);
		// The gap list must not go stale either
		expect([...UNDOCUMENTED].filter((route) => !registered.has(route))).toEqual([]);
		expect([...UNDOCUMENTED].filter((route) => documented.has(route))).toEqual([]);
	});

	it('serves an export route for each hosted format, plus the ts alias', () => {
		const exportFormats = [...registered]
			.filter((route) => route.startsWith('GET /api/v1/export/{nodeId}/'))
			.map((route) => route.split('/').pop());
		expect(exportFormats.sort()).toEqual([...HOSTED_EXPORT_FORMATS, 'ts'].sort());
	});

	it('resolves every $ref and declares path parameters', () => {
		for (const ref of collectRefs(spec)) {
			expect(ref.startsWith('#/')).toBe(true);
			const target = ref
				.slice(2)
				.split('/')
				.reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], spec);
			expect(target, ref).toBeDefined();
		}

		for (const [path, item] of Object.entries(spec.paths)) {
			const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
			for (const operation of Object.values(item) as {
				parameters?: { name: string; in: string; required?: boolean }[];
			}[]) {
				for (const name of params) {
					const param = operation.parameters?.find((p) => p.name === name && p.in === 'path');
					expect(param?.required, `${path} {${name}}`).toBe(true);
				}
			}
		}
	});

	it('documents HealthResponse migrations, apiKeySeeds, and structured issue fields', () => {
		const health = spec.components.schemas.HealthResponse as {
			properties?: {
				data?: {
					properties?: Record<string, unknown>;
				};
			};
		};
		const dataProps = health.properties?.data?.properties;
		expect(dataProps?.migrations).toBeDefined();
		expect(dataProps?.apiKeySeeds).toBeDefined();
		const issues = dataProps?.issues as {
			items?: { properties?: Record<string, unknown> };
		};
		expect(issues?.items?.properties?.code).toBeDefined();
		expect(issues?.items?.properties?.entry).toBeDefined();
		expect(issues?.items?.properties?.keyId).toBeDefined();
	});

	it('aligns public security: [] and 429 omission with app.ts isPublicApiPath', () => {
		for (const [path, item] of Object.entries(spec.paths)) {
			const isPublic = isPublicApiPath(path);
			for (const [method, operation] of Object.entries(item) as Array<
				[string, { security?: unknown; responses: Record<string, unknown> }]
			>) {
				if (isPublic) {
					expect(operation.security, `${method.toUpperCase()} ${path}`).toEqual([]);
					expect(operation.responses['429'], `${method.toUpperCase()} ${path}`).toBeUndefined();
				} else {
					expect(operation.security, `${method.toUpperCase()} ${path}`).toBeUndefined();
					expect(operation.responses['429'], `${method.toUpperCase()} ${path}`).toEqual({
						$ref: '#/components/responses/RateLimited',
					});
				}
			}
		}
	});
});
