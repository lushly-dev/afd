/**
 * Rate Limiting Middleware
 *
 * Limits API requests per API key or IP address.
 *
 * A page's key (`theme:read`, phase B3) is shared by every visitor of the page, so one budget for the
 * key would let one visitor, or anyone who copies the key out of the page, use up every other
 * visitor's. Its requests are counted twice: against a budget for the visitor's address
 * (`VIOLET_PAGE_KEY_CLIENT_RATE_LIMIT`, default 60 a minute), and, only when that passes, against a
 * ceiling for the key over all its visitors (the key's `rateLimit`, default 6000 a minute), which caps
 * what the key can cost the deployment. A visitor over their budget is refused without touching the
 * ceiling. The address is the first `X-Forwarded-For` entry as the platform sets it (Vercel
 * overwrites the header); a deployment not behind such a proxy lets a caller choose it, and then the
 * ceiling is the limit that holds. An IPv6 address is counted by its /64, which one subscriber holds
 * whole, so that rotating through it does not multiply the budget; visitors who share an address
 * (a NAT) share a budget. The bucket's name holds a SHA-256 hash of the address, not the address:
 * the hash is unsalted, so it keeps addresses out of sight in `api_rate_limits`, not from someone
 * who reads the table and tries every IPv4 address.
 */

import { createHash } from 'node:crypto';
import type { Context, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { createNeonRateLimitStore } from '../storage/neon.js';
import type { ApiKeyData, Bindings, RateLimitStore, Variables } from '../types.js';
import { isPageKey } from './page-key.js';

/** Default rate limit (requests per minute) */
const DEFAULT_RATE_LIMIT = 100;

/** A page's key's ceiling over all its visitors, when the key sets no `rateLimit` (a minute). */
export const DEFAULT_PAGE_KEY_RATE_LIMIT = 6000;

/** What one visitor's address may ask of a page's key a minute, unless the operator sets it. */
export const DEFAULT_PAGE_KEY_CLIENT_RATE_LIMIT = 60;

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
		if (value.resetAt <= now) {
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
	const clientIp = clientAddress(c);
	const store = await getRateLimitStore(c.env);

	if (apiKey && isPageKey(apiKey)) {
		// One visitor's budget first, so a visitor over it never spends the key's ceiling
		if (clientIp) {
			const perClient = pageKeyClientLimit(c.env);
			const bucket = `rate:page:${apiKey.id}:${hashAddress(addressBucket(clientIp))}`;
			const client = await count(store, bucket);
			if (client.count > perClient) refuse(c, perClient, client);
		}
		const ceiling = pageKeyCeiling(apiKey);
		const all = await count(store, `rate:${apiKey.id}`);
		if (all.count > ceiling) refuse(c, ceiling, all);
		setHeaders(c, ceiling, all);
		await next();
		return;
	}

	const identifier = apiKey?.id || clientIp || 'anonymous';
	const key = `rate:${identifier}`;

	// Get rate limit from API key or use default
	const limit = apiKey?.rateLimit || DEFAULT_RATE_LIMIT;
	const entry = await count(store, key);

	// Allow exactly `limit` successful requests within the window.
	// The first rejected request is the one that increments to `limit + 1`.
	if (entry.count > limit) refuse(c, limit, entry);

	setHeaders(c, limit, entry);
	await next();
}

/** The visitor's address as the platform reports it, or undefined when nothing does. */
function clientAddress(
	c: Context<{ Bindings: Bindings; Variables: Variables }>,
): string | undefined {
	const forwardedFor = c.req.header('X-Forwarded-For')?.split(',')[0]?.trim();
	return forwardedFor || c.req.header('CF-Connecting-IP')?.trim() || undefined;
}

/** A bucket's name holds a hash of the address, never the address (see the header for its limit). */
function hashAddress(address: string): string {
	return createHash('sha256').update(address).digest('hex').slice(0, 32);
}

/**
 * The part of an address one visitor is counted by: an IPv4 address whole (an IPv4-mapped IPv6
 * address as its IPv4), and an IPv6 address by its /64. Anything unreadable is counted whole.
 */
function addressBucket(address: string): string {
	const a = address
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, '')
		.replace(/%.*$/, '');
	if (!a.includes(':')) return a;
	const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
	if (mapped) return mapped[1] as string;
	// The same address written in hex, `::ffff:cb00:7104`
	const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
	if (hex) {
		const [high, low] = [
			Number.parseInt(hex[1] as string, 16),
			Number.parseInt(hex[2] as string, 16),
		];
		return [high >> 8, high & 255, low >> 8, low & 255].join('.');
	}
	const halves = a.split('::');
	if (halves.length > 2 || a.includes('.')) return a;
	const head = halves[0] ? halves[0].split(':') : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
	const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
	if (fill < 0) return a;
	const groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
	if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return a;
	return `${groups
		.slice(0, 4)
		.map((g) => Number.parseInt(g, 16).toString(16))
		.join(':')}::/64`;
}

/** The ceiling over all of a page's key's visitors: its own `rateLimit`, or the page default. */
export function pageKeyCeiling(key: ApiKeyData): number {
	return key.rateLimit || DEFAULT_PAGE_KEY_RATE_LIMIT;
}

/** `VIOLET_PAGE_KEY_CLIENT_RATE_LIMIT` as a positive integer, or the default when unset or invalid. */
export function pageKeyClientLimit(env?: Bindings): number {
	const raw = env?.VIOLET_PAGE_KEY_CLIENT_RATE_LIMIT?.trim();
	if (!raw || !/^[1-9][0-9]{0,8}$/.test(raw)) return DEFAULT_PAGE_KEY_CLIENT_RATE_LIMIT;
	return Number(raw);
}

async function count(
	store: RateLimitStore | null,
	key: string,
): Promise<{ count: number; resetAt: number }> {
	if (store) return store.increment(key, WINDOW_MS);
	const entry = getOrCreateInMemoryEntry(key, Date.now());
	entry.count++;
	return entry;
}

function setHeaders(
	c: Context<{ Bindings: Bindings; Variables: Variables }>,
	limit: number,
	entry: { count: number; resetAt: number },
): void {
	c.header('X-RateLimit-Limit', String(limit));
	c.header('X-RateLimit-Remaining', String(Math.max(0, limit - entry.count)));
	c.header('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));
}

function refuse(
	c: Context<{ Bindings: Bindings; Variables: Variables }>,
	limit: number,
	entry: { count: number; resetAt: number },
): never {
	const retryAfter = Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 1000));
	c.header('X-RateLimit-Limit', String(limit));
	c.header('X-RateLimit-Remaining', '0');
	c.header('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));
	c.header('Retry-After', String(retryAfter));
	throw new HTTPException(429, {
		message: `Rate limit exceeded. Try again in ${retryAfter} seconds.`,
	});
}

/**
 * Forget every in-memory window: each key's, each page visitor's and each address's. `resetDatabase()`
 * calls it, so a test that resets storage starts with fresh budgets too (#5322). The Neon store keeps
 * its windows in `api_rate_limits`, which goes with the database.
 */
export function resetRateLimits(): void {
	rateLimitStore.clear();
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
	// A window ends at resetAt, as the Neon store's does, so a client that waits out Retry-After is served.
	if (!entry || entry.resetAt <= now) {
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
