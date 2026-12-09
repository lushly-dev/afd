import assert from 'node:assert/strict';
import test from 'node:test';
// A namespace import, so a name the reviewed state lacks fails only the test that uses it.
import * as prune from './prune-codeql-trap-caches.mjs';

const sha = (n) => String(n).padStart(40, 'a');
const entry = (id, key, created_at, ref = 'refs/heads/main') => ({
	id,
	key,
	ref,
	created_at,
	size_in_bytes: 100e6,
});
const js = (n, version = '2.27.6') => `codeql-trap-1-${version}-javascript-${sha(n)}`;
const ids = (list) => list.map((c) => c.id).sort((a, b) => a - b);

test('#1683: reads the restore prefix of a TRAP cache key, and nothing from another key', () => {
	assert.equal(prune.trapPrefix(js(1)), 'codeql-trap-1-2.27.6-javascript-');
	assert.equal(
		prune.trapPrefix(`codeql-trap-1-2.27.6-c-cpp-${sha(1)}`),
		'codeql-trap-1-2.27.6-c-cpp-'
	);
	assert.equal(prune.trapPrefix('codeql-trap-1-2.27.6-javascript-unknown'), null);
	assert.equal(prune.trapPrefix(`v0-rust-linux-Linux-x64-${sha(1)}`), null);
});

test('#1683: keeps the newest TRAP cache per restore prefix on main and deletes the rest', () => {
	const caches = [
		entry(1, js(1), '2026-12-09T08:00:00Z'),
		entry(2, js(2), '2026-12-09T08:39:00Z'),
		entry(3, js(3), '2026-12-09T08:20:00Z'),
		entry(4, `codeql-trap-1-2.27.6-cpp-${sha(4)}`, '2026-12-09T08:35:00Z'),
		entry(5, `codeql-trap-1-2.27.6-cpp-${sha(5)}`, '2026-12-09T07:52:00Z'),
	];
	const { keep, remove } = prune.planPrune(caches);
	assert.deepEqual(ids(keep), [2, 4]);
	assert.deepEqual(ids(remove), [1, 3, 5]);
});

test('#1683: while CodeQL versions overlap, the newest entry of each version is kept', () => {
	// A run still on the old version, finishing last, must not displace the new version's only
	// entry, and the new version's runs must not delete the old one's while some still restore it.
	const caches = [
		entry(1, js(1, '2.27.7'), '2026-12-09T08:00:00Z'),
		entry(2, js(2, '2.27.6'), '2026-12-09T08:30:00Z'),
		entry(3, js(3, '2.27.6'), '2026-12-09T07:30:00Z'),
	];
	const { keep, remove } = prune.planPrune(caches);
	assert.deepEqual(ids(keep), [1, 2]);
	assert.deepEqual(ids(remove), [3]);
});

test('#1683: an entry listed twice is planned once, so the newest is never deleted', () => {
	// A page boundary that moves while the list is read repeats an entry on the next page.
	const newest = entry(2, js(2), '2026-12-09T08:39:00Z');
	const { keep, remove } = prune.planPrune([
		newest,
		entry(1, js(1), '2026-12-09T08:00:00Z'),
		newest,
	]);
	assert.deepEqual(ids(keep), [2]);
	assert.deepEqual(ids(remove), [1]);
});

test('#1683: leaves other refs, other keys and unreadable dates alone', () => {
	const caches = [
		entry(1, js(1), '2026-12-09T08:00:00Z', 'refs/pull/9/merge'),
		entry(2, js(2), '2026-12-09T08:10:00Z', 'refs/pull/9/merge'),
		entry(3, `v0-rust-linux-Linux-x64-${sha(3)}`, '2026-12-09T08:00:00Z'),
		entry(4, `v0-rust-linux-Linux-x64-${sha(4)}`, '2026-12-09T08:10:00Z'),
		entry(5, `codeql-trap-1-2.27.6-python-${sha(5)}`, 'not a date'),
		entry(6, `codeql-trap-1-2.27.6-python-${sha(6)}`, '2026-12-09T08:10:00Z'),
	];
	const { keep, remove } = prune.planPrune(caches);
	assert.deepEqual(remove, []);
	assert.deepEqual(ids(keep), [6]);
});

/** A fetch that serves `pages` of the list in order and answers each DELETE with `deleteStatus`. */
function serve(t, pages, deleteStatus = () => 204) {
	const calls = [];
	t.mock.method(globalThis, 'fetch', async (url, init) => {
		calls.push(`${init.method} ${url}`);
		assert.equal(init.headers.authorization, 'Bearer t');
		if (init.method === 'DELETE') {
			const status = deleteStatus(url);
			return new Response(status === 204 ? null : 'x', { status });
		}
		const page = Number(new URL(url).searchParams.get('page'));
		return Response.json({ actions_caches: pages[page - 1] ?? [] });
	});
	return calls;
}

test('#1683: run lists main TRAP caches newest first and deletes the old ones, or only lists them on a dry run', async (t) => {
	const calls = serve(t, [
		[entry(2, js(2), '2026-12-09T08:39:00Z'), entry(1, js(1), '2026-12-09T08:00:00Z')],
	]);
	const lines = [];
	const dry = await prune.run({ repo: 'o/r', token: 't', dryRun: true, log: (l) => lines.push(l) });
	assert.equal(dry.freed, 100e6);
	assert.ok(calls.every((c) => c.startsWith('GET ')));
	const query = new URL(calls[0].slice(4)).searchParams;
	assert.equal(query.get('key'), 'codeql-trap-');
	assert.equal(query.get('ref'), 'refs/heads/main');
	// Creation order: restores move the default last-accessed order between pages.
	assert.equal(query.get('sort'), 'created_at');
	assert.equal(query.get('direction'), 'desc');
	assert.match(lines.at(-1), /^Would free 100 MB in 1 entries; kept 1\.$/);

	calls.length = 0;
	const done = await prune.run({ repo: 'o/r', token: 't', log: () => {} });
	assert.deepEqual(calls.slice(1), ['DELETE https://api.github.com/repos/o/r/actions/caches/1']);
	assert.equal(done.deleted, 1);
});

test('#1683: run reads every page until a short one', async (t) => {
	const full = Array.from({ length: 100 }, (_, i) =>
		entry(1000 - i, js(1000 - i), new Date(Date.UTC(2026, 11, 9, 8, 0, 100 - i)).toISOString())
	);
	const calls = serve(t, [full, [entry(1, js(1), '2026-12-08T08:00:00Z')]]);
	const { keep, remove } = await prune.run({
		repo: 'o/r',
		token: 't',
		dryRun: true,
		log: () => {},
	});
	const pages = calls.map((c) => new URL(c.slice(4)).searchParams.get('page'));
	assert.deepEqual(pages, ['1', '2']);
	assert.deepEqual(ids(keep), [1000]);
	assert.equal(remove.length, 100);
	assert.ok(remove.some((c) => c.id === 1));
});

test('#1683: an entry already evicted is not counted or an error, any other failed delete is', async (t) => {
	const listed = [entry(2, js(2), '2026-12-09T08:39:00Z'), entry(1, js(1), '2026-12-09T08:00:00Z')];
	let status = 404;
	serve(t, [listed], () => status);
	const lines = [];
	const gone = await prune.run({ repo: 'o/r', token: 't', log: (l) => lines.push(l) });
	assert.equal(gone.freed, 0);
	assert.equal(gone.deleted, 0);
	assert.match(lines.at(-1), /^Freed 0 MB in 0 entries; kept 1\.$/);
	status = 403;
	await assert.rejects(
		prune.run({ repo: 'o/r', token: 't', log: () => {} }),
		/DELETE .*caches\/1: 403/
	);
});

test('#1683: a 5xx is retried once, and a second one fails the run', async (t) => {
	const listed = [entry(2, js(2), '2026-12-09T08:39:00Z'), entry(1, js(1), '2026-12-09T08:00:00Z')];
	const statuses = [502, 204];
	const calls = serve(t, [listed], () => statuses.shift());
	const done = await prune.run({ repo: 'o/r', token: 't', log: () => {} });
	assert.equal(done.deleted, 1);
	assert.equal(calls.filter((c) => c.startsWith('DELETE')).length, 2);

	statuses.push(503, 503);
	await assert.rejects(
		prune.run({ repo: 'o/r', token: 't', log: () => {} }),
		/DELETE .*caches\/1: 503/
	);
});
