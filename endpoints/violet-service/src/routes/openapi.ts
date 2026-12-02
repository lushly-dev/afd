/**
 * OpenAPI Routes
 *
 * Generates and serves OpenAPI specification
 */

import { HOSTED_EXPORT_FORMATS, buildOpenApiSpec } from '@lushly-dev/violet-core/worker';
import { Hono } from 'hono';
import { resolvePublicApiUrl } from '../config.js';
import { getRequestId } from '../middleware/context.js';
import type { Bindings, Variables } from '../types.js';

export const openapi = new Hono<{ Bindings: Bindings; Variables: Variables }>();

export { HOSTED_EXPORT_FORMATS };

/** The shared spec, listing this deployment (VIOLET_API_URL) when set. */
function generateOpenAPISpec(env?: Bindings) {
	return buildOpenApiSpec({
		deploymentUrl: resolvePublicApiUrl(env),
		deploymentDescription: 'This deployment (VIOLET_API_URL)',
	});
}

/**
 * GET /api/v1/openapi
 * Get OpenAPI specification
 */
openapi.get('/', async (c) => {
	const requestId = getRequestId(c);
	const spec = generateOpenAPISpec(c.env);

	return c.json({
		success: true,
		data: spec,
		meta: { requestId },
	});
});

/**
 * GET /api/v1/openapi/spec.json
 * Get raw OpenAPI JSON (for tools)
 */
openapi.get('/spec.json', async (c) => {
	const spec = generateOpenAPISpec(c.env);
	return c.json(spec);
});

/**
 * GET /api/v1/openapi/spec.yaml
 * Note: YAML export not implemented yet
 */
openapi.get('/spec.yaml', async (c) => {
	const requestId = getRequestId(c);
	return c.json(
		{
			success: false,
			error: {
				code: 'NOT_IMPLEMENTED',
				message: 'YAML export not implemented',
				suggestion: 'Use spec.json instead',
			},
			meta: { requestId },
		},
		501,
	);
});
