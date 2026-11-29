import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startSiteServer } from './factory-site-server.mjs';

test('serves only the files under the site directory', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'factory-site-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const site = join(root, 'site');
	mkdirSync(join(site, 'docs'), { recursive: true });
	writeFileSync(join(site, 'index.html'), 'home');
	writeFileSync(join(site, 'docs', 'index.html'), 'docs');
	writeFileSync(join(root, 'secret.txt'), 'outside');
	let linked = true;
	try {
		symlinkSync(join(root, 'secret.txt'), join(site, 'leak.txt'));
	} catch {
		linked = false; // Windows without symlink rights.
	}
	const { server, url } = await startSiteServer(site);
	t.after(() => server.close());
	const get = async (path) => {
		const res = await fetch(url + path);
		return [res.status, await res.text()];
	};

	assert.deepEqual(await get('/'), [200, 'home']);
	assert.deepEqual(await get('/docs/'), [200, 'docs']);
	assert.deepEqual(await get('/docs'), [200, 'docs']);
	assert.equal((await get('/%2e%2e/secret.txt'))[0], 404);
	assert.equal((await get('/docs/..%2f..%2fsecret.txt'))[0], 404);
	assert.equal((await get('/%E0%A4%A'))[0], 400);
	if (linked) assert.equal((await get('/leak.txt'))[0], 404);
});
