/**
 * Command result -> HTTP response mapping shared by all routes.
 */

import type { Context } from 'hono';
import { isDevelopmentEnvironment } from './env.js';
import type { Bindings, Variables } from './types.js';

type ApiContext = Context<{ Bindings: Bindings; Variables: Variables }>;

/** Minimal shape of a command result (success or failure). */
interface ResultLike {
	success: boolean;
	error?: { code?: string; message?: string };
}

export const INTERNAL_ERROR_MESSAGE = 'Internal server error';

/** What a caller can do about a masked internal error. */
export const INTERNAL_ERROR_SUGGESTION =
	'Retry once; if it fails again, report it with the requestId in meta';

/**
 * Whether raw internal error details may be shown to clients.
 * Only the explicit development environment qualifies.
 */
export function exposeInternalErrors(c: ApiContext): boolean {
	return isDevelopmentEnvironment(c.env);
}

/** Error codes for HTTPException statuses (thrown by middleware such as auth and rate limiting). */
const HTTP_ERROR_CODES: Record<number, string> = {
	400: 'BAD_REQUEST',
	401: 'UNAUTHORIZED',
	403: 'FORBIDDEN',
	404: 'NOT_FOUND',
	405: 'METHOD_NOT_ALLOWED',
	409: 'CONFLICT',
	413: 'PAYLOAD_TOO_LARGE',
	415: 'UNSUPPORTED_MEDIA_TYPE',
	429: 'RATE_LIMITED',
	503: 'SERVICE_UNAVAILABLE',
};

/**
 * Error code for an HTTP status. Unmapped 4xx statuses report BAD_REQUEST, so
 * INTERNAL_ERROR only ever means a server fault.
 */
export function codeForHttpStatus(status: number): string {
	return (
		HTTP_ERROR_CODES[status] ?? (status >= 400 && status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR')
	);
}

/** How a caller recovers from an error the service raised itself, by its HTTP status. */
const HTTP_ERROR_SUGGESTIONS: Record<number, string> = {
	400: 'Check the request body and parameters against the API reference, then send it again',
	401: 'Send a live API key in the X-API-Key header; a revoked key stays refused, so ask the holder of the root key for a new one',
	403: 'Use a key with the scope this route needs; the holder of the root key can make one',
	404: 'Check the path and the id in it',
	413: 'Send a smaller request body',
	415: 'Send the body as JSON with Content-Type: application/json',
	429: 'Wait for the Retry-After interval, then send the request again',
	503: 'This deployment has no storage configured, so retrying will not help; report it to its operator with the requestId in meta',
};

/** The suggestion for an error the service raised itself with this HTTP status. */
export function suggestionForHttpStatus(status: number): string {
	return (
		HTTP_ERROR_SUGGESTIONS[status] ??
		(status >= 400 && status < 500
			? 'Check the request against the API reference, then send it again'
			: INTERNAL_ERROR_SUGGESTION)
	);
}

/**
 * Map a command error code to an HTTP status.
 */
export function statusForErrorCode(code: string | undefined): 400 | 403 | 404 | 409 | 500 | 501 {
	switch (code) {
		// The caller's key lacks a scope the command needs (spec/authorization.md, M6)
		case 'INSUFFICIENT_SCOPE':
		case 'FORBIDDEN':
			return 403;
		case 'NOT_FOUND':
		case 'NODE_NOT_FOUND':
		case 'TOKEN_NOT_FOUND':
		case 'COMMAND_NOT_FOUND':
			return 404;
		case 'NODE_HAS_CHILDREN':
		case 'ALREADY_EXISTS':
		case 'CONFLICT':
			return 409;
		case 'INTERNAL_ERROR':
		case 'DATABASE_ERROR':
			return 500;
		case 'NOT_IMPLEMENTED':
			return 501;
		default:
			return 400;
	}
}

/**
 * Convert a command result into a JSON response.
 *
 * - success -> `successStatus` (default 200)
 * - failure -> status derived from the error code (403/404/409/500/501/400)
 * - internal errors have their message masked unless running in development
 */
export function respond(
	c: ApiContext,
	result: ResultLike,
	requestId: string,
	successStatus: 200 | 201 = 200,
): Response {
	if (result.success) {
		return c.json({ ...result, meta: { requestId } }, successStatus);
	}

	const status = statusForErrorCode(result.error?.code);

	if (status === 500) {
		console.error(`[Error] ${result.error?.code}: ${result.error?.message}`);

		if (!exposeInternalErrors(c)) {
			return c.json(
				{
					success: false,
					error: {
						code: 'INTERNAL_ERROR',
						message: INTERNAL_ERROR_MESSAGE,
						suggestion: INTERNAL_ERROR_SUGGESTION,
					},
					meta: { requestId },
				},
				500,
			);
		}
	}

	return c.json({ ...result, meta: { requestId } }, status);
}

/**
 * Shared @hono/zod-validator hook returning the standard VALIDATION_ERROR envelope
 * with error.code, error.suggestion, and meta.requestId.
 */
export function validationErrorHook(
	result: {
		success: boolean;
		error?: { issues?: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> };
	},
	c: Context,
): Response | undefined {
	if (result.success) {
		return undefined;
	}

	const requestId = (c.get('requestId') as string | undefined) || 'unknown';
	const message =
		result.error?.issues
			?.map((issue) =>
				issue.path.length ? `${issue.path.map(String).join('.')}: ${issue.message}` : issue.message,
			)
			.join('; ') || 'Invalid request body';

	return c.json(
		{
			success: false,
			error: {
				code: 'VALIDATION_ERROR',
				message,
				suggestion: 'Check /api/v1/openapi for the required request schema',
			},
			meta: { requestId },
		},
		400,
	);
}
