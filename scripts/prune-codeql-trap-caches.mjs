#!/usr/bin/env node
/**
 * Deletes every CodeQL TRAP cache on `main` except the newest per restore prefix (#1683).
 *
 * CodeQL runs here under GitHub's default setup, which the repository cannot configure. Each run
 * on `main` saves a TRAP cache keyed by its commit (`codeql-trap-1-2.27.6-javascript-<sha>`) and
 * never reads one; a pull request asks for a key that never exists and restores by prefix, which
 * takes the newest entry. The older entries under the same prefix are never read again but count
 * toward the 10 GB Actions cache limit until eviction, which can take a warm Rust or pnpm cache
 * first. The prefix holds the cache format, the CodeQL version and the language, so while a new
 * CodeQL version rolls out, the newest entry of each version is kept for the runs still on it;
 * an unused old version's one entry is left to GitHub's eviction.
 *
 * Driven by `.github/workflows/codeql-trap-cache-prune.yml`. Uses only Node's built-in `fetch`
 * and `GITHUB_TOKEN` (`actions: write`). `--dry-run` lists what it would delete.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PREFIX = 'codeql-trap-';
export const MAIN_REF = 'refs/heads/main';
/** `codeql-trap-<cache format>-<CodeQL version>-<language>-<commit sha>` */
const TRAP_KEY = /^(codeql-trap-[^-]+-[^-]+-.+-)[0-9a-f]{40}$/;

/**
 * The prefix a pull request restores a TRAP cache key by (all but the commit), or null for a key
 * of another shape.
 */
export function trapPrefix(key) {
	return TRAP_KEY.exec(key)?.[1] ?? null;
}

/**
 * Which caches to delete: on `main`, every TRAP cache but the newest created per restore prefix.
 * A key of another shape, another ref, or an entry whose creation time cannot be read is kept.
 * An entry listed twice (a page boundary moved while the list was read) is planned once, so it is
 * never both kept and deleted.
 */
export function planPrune(caches) {
	const byPrefix = new Map();
	const seen = new Set();
	for (const cache of caches) {
		if (cache.ref !== MAIN_REF || seen.has(cache.id)) continue;
		seen.add(cache.id);
		const prefix = trapPrefix(cache.key ?? '');
		const created = Date.parse(cache.created_at ?? '');
		if (!prefix || Number.isNaN(created)) continue;
		if (!byPrefix.has(prefix)) byPrefix.set(prefix, []);
		byPrefix.get(prefix).push({ ...cache, created });
	}
	const remove = [];
	const keep = [];
	for (const entries of byPrefix.values()) {
		entries.sort((a, b) => b.created - a.created || b.id - a.id);
		keep.push(entries[0]);
		remove.push(...entries.slice(1));
	}
	return { keep, remove };
}

/**
 * One GitHub REST call, retried once on a 5xx, so a brief outage does not fail a scheduled run.
 * A DELETE answers whether it deleted (false when the entry was already evicted).
 */
async function api(path, { token, method = 'GET' } = {}) {
	for (let attempt = 1; ; attempt += 1) {
		const response = await fetch(`https://api.github.com${path}`, {
			method,
			headers: {
				accept: 'application/vnd.github+json',
				authorization: `Bearer ${token}`,
				'x-github-api-version': '2022-11-28',
			},
		});
		if (response.status >= 500 && attempt === 1) continue;
		if (method === 'DELETE' && response.status === 404) return false;
		if (!response.ok)
			throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
		return method === 'DELETE' ? true : response.json();
	}
}

async function listTrapCaches(repo, token) {
	const caches = [];
	for (let page = 1; ; page += 1) {
		// Newest first by creation, which restores do not change, unlike the default last-accessed order.
		const query = `key=${encodeURIComponent(PREFIX)}&ref=${encodeURIComponent(MAIN_REF)}&sort=created_at&direction=desc&per_page=100&page=${page}`;
		const body = await api(`/repos/${repo}/actions/caches?${query}`, { token });
		caches.push(...body.actions_caches);
		if (body.actions_caches.length < 100) return caches;
	}
}

export async function run({ repo, token, dryRun = false, log = console.log }) {
	const { keep, remove } = planPrune(await listTrapCaches(repo, token));
	const mb = (bytes) => `${Math.round(bytes / 1e6)} MB`;
	for (const cache of keep) log(`keep    ${cache.key} (${mb(cache.size_in_bytes)})`);
	let freed = 0;
	let deleted = 0;
	for (const cache of remove) {
		const gone =
			dryRun ||
			(await api(`/repos/${repo}/actions/caches/${cache.id}`, { token, method: 'DELETE' }));
		log(
			`${dryRun ? 'would delete' : gone ? 'deleted' : 'already gone'}  ${cache.key} (${mb(cache.size_in_bytes)})`
		);
		if (!gone) continue;
		freed += cache.size_in_bytes;
		deleted += 1;
	}
	log(
		`${dryRun ? 'Would free' : 'Freed'} ${mb(freed)} in ${deleted} entries; kept ${keep.length}.`
	);
	return { keep, remove, freed, deleted };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const repo = process.env.GITHUB_REPOSITORY;
	const token = process.env.GITHUB_TOKEN;
	if (!repo || !token) {
		console.error('Set GITHUB_REPOSITORY and GITHUB_TOKEN (actions: write).');
		process.exit(2);
	}
	await run({ repo, token, dryRun: process.argv.includes('--dry-run') });
}
