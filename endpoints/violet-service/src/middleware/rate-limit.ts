/**
 * Rate Limiting Middleware
 *
 * Limits API requests per API key or IP address.
 */

import type { Context, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { createNeonRateLimitStore } from '../storage/neon.js';
import type { Bindings, RateLimitStore, Variables } from '../types.js';

/** Default rate limit (requests per minute) */
const DEFAULT_RATE_LIMIT = 100;

/** Rate limit window in milliseconds */
const WINDOW_MS = 60 * 1000;

/** In-memory rate limit store (for development) */
const rateLimitStore = new Map<string, { count: number; resetAt: number }>();

/**
 * Clean up expired entries from the in-memory store
 */
function cleanupExpiredEntries() {
	const now = Date.now();
	for (const [key, value] of rateLimitStore.entries()) {
		if (value.resetAt < now) {
			rateLimitStore.delete(key);
		}
	}
}

/**
 * Rate limiting middleware
 *
 * Tracks requests per API key (or IP if no key) and returns 429 when exceeded.
 */
export async function rateLimitMiddleware(
	c: Context<{ Bindings: Bindings; Variables: Variables }>,
	next: Next,
) {
	const apiKey = c.get('apiKey');
	const forwardedFor = c.req.header('X-Forwarded-For');
	const clientIp = forwardedFor?.split(',')[0]?.trim();
	const identifier = apiKey?.id || clientIp || c.req.header('CF-Connecting-IP') || 'anonymous';
	const key = `rate:${identifier}`;

	// Get rate limit from API key or use default
	const limit = apiKey?.rateLimit || DEFAULT_RATE_LIMIT;

	const now = Date.now();
	const store = await getRateLimitStore(c.env);
	const entry = store ? await store.increment(key, WINDOW_MS) : getOrCreateInMemoryEntry(key, now);

	if (!store) {
		entry.count++;
	}

	// Allow exactly `limit` successful requests within the window.
	// The first rejected request is the one that increments to `limit + 1`.
	if (entry.count > limit) {
		const retryAfter = Math.ceil((entry.resetAt - now) / 1000);

		c.header('X-RateLimit-Limit', String(limit));
		c.header('X-RateLimit-Remaining', '0');
		c.header('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));
		c.header('Retry-After', String(retryAfter));

		throw new HTTPException(429, {
			message: `Rate limit exceeded. Try again in ${retryAfter} seconds.`,
		});
	}

	// Set rate limit headers
	c.header('X-RateLimit-Limit', String(limit));
	c.header('X-RateLimit-Remaining', String(Math.max(0, limit - entry.count)));
	c.header('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));

	await next();
}

/**
 * Reset rate limit for a key (for testing)
 */
export function resetRateLimit(identifier: string) {
	rateLimitStore.delete(`rate:${identifier}`);
}

/**
 * Get current rate limit status (for testing)
 */
export function getRateLimitStatus(
	identifier: string,
): { count: number; remaining: number } | null {
	const entry = rateLimitStore.get(`rate:${identifier}`);
	if (!entry) return null;

	return {
		count: entry.count,
		remaining: Math.max(0, DEFAULT_RATE_LIMIT - entry.count),
	};
}

function getOrCreateInMemoryEntry(key: string, now: number) {
	if (Math.random() < 0.1) {
		cleanupExpiredEntries();
	}

	let entry = rateLimitStore.get(key);
	if (!entry || entry.resetAt < now) {
		entry = { count: 0, resetAt: now + WINDOW_MS };
		rateLimitStore.set(key, entry);
	}

	return entry;
}

async function getRateLimitStore(env?: Bindings): Promise<RateLimitStore | null> {
	const connectionString = env?.VIOLET_NEON_DATABASE_URL || env?.DATABASE_URL;
	if (!connectionString) {
		return null;
	}

	return createNeonRateLimitStore(connectionString);
}
