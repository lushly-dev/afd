import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	IMPLEMENTATIONS,
	newestCppTag,
	readVersions,
	STAMPED_FILES,
	stamp,
} from './stamp-site-versions.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const versions = { typescript: '9.1.0', python: '8.2.0', rust: '7.3.0', cpp: '6.4.0' };

describe('stamp-site-versions', () => {
	it('stamps every committed site file with all four versions (#551)', () => {
		for (const [file, kinds] of Object.entries(STAMPED_FILES)) {
			const { text, errors } = stamp(readFileSync(join(root, file), 'utf8'), versions, kinds, file);
			assert.deepEqual(errors, [], file);
			if (kinds.includes('cppTag')) assert.match(text, /GIT_TAG cpp-v6\.4\.0[ `]/);
			if (kinds.includes('skillPin')) assert.match(text, /afd#@lushly-dev\/afd-core@9\.1\.0"/);
			if (kinds.includes('elements'))
				for (const { id } of IMPLEMENTATIONS)
					assert.match(text, new RegExp(`data-afd-version="${id}">v${versions[id]}<`));
			if (kinds.includes('block')) {
				assert.match(text, /`@lushly-dev\/afd-core` 9\.1\.0 on npm/);
				assert.match(text, /`afd` 8\.2\.0 on PyPI/);
				assert.match(text, /`afd` 7\.3\.0 on crates\.io/);
				assert.match(text, /git tag `cpp-v6\.4\.0`/);
			}
		}
	});

	it('is idempotent: stamping any site file twice gives the same text', () => {
		for (const [file, kinds] of Object.entries(STAMPED_FILES)) {
			const once = stamp(readFileSync(join(root, file), 'utf8'), versions, kinds).text;
			assert.equal(stamp(once, versions, kinds).text, once, file);
		}
	});

	it('refuses a file that lost what it should carry', () => {
		const { errors } = stamp('<p>nothing here</p>', versions, [
			'elements',
			'block',
			'cppTag',
			'skillPin',
		]);
		assert.equal(errors.length, 4);
		assert.match(errors[0], /no data-afd-version element/);
		assert.match(errors[1], /no stamped:versions block/);
		assert.match(errors[2], /no GIT_TAG cpp-v pin/);
		assert.match(errors[3], /no @lushly-dev\/afd-core skill pin/);
	});

	it('refuses a missing or unknown implementation element', () => {
		const html =
			'<span data-afd-version="typescript">v1</span><span data-afd-version="c++">v1</span><span data-afd-version="toString">v1</span>';
		const { errors } = stamp(html, versions, ['elements'], 'x.html');
		assert.ok(errors.includes('x.html: data-afd-version="c++" names no implementation'));
		assert.ok(errors.includes('x.html: data-afd-version="toString" names no implementation'));
		assert.ok(errors.includes('x.html: no data-afd-version="cpp" element'));
	});

	it('picks the highest stable cpp-v tag', () => {
		const out = [
			'a\trefs/tags/cpp-v0.2.0',
			'b\trefs/tags/cpp-v0.10.0',
			'c\trefs/tags/cpp-v0.11.0-rc.1',
			'd\trefs/tags/python-v9.0.0',
			'e\trefs/tags/cpp-v0.3.0',
		].join('\n');
		assert.equal(newestCppTag(out), '0.10.0');
		assert.equal(newestCppTag(''), undefined);
	});

	it('reads each registry and reports one it cannot read instead of guessing', async () => {
		const bodies = {
			'https://registry.npmjs.org/@lushly-dev%2Fafd-core': { 'dist-tags': { latest: '3.0.0' } },
			'https://pypi.org/pypi/afd/json': { info: { version: '0.14.0' } },
			'https://crates.io/api/v1/crates/afd': { crate: { max_stable_version: null } },
		};
		let tagReads = 0;
		const result = await readVersions({
			getJson: async (url) => bodies[url],
			lsRemote: () => {
				tagReads += 1;
				throw new Error('offline');
			},
			retryDelayMs: 0,
		});
		assert.equal(tagReads, 3, 'a source that throws is retried before it counts as unread');
		assert.deepEqual(result.versions, { typescript: '3.0.0', python: '0.14.0' });
		assert.deepEqual(result.errors, [
			'rust: crates.io gave no usable version (none)',
			'cpp: the cpp-v tags could not be read: offline',
		]);
	});

	it('recovers when a registry answers on a retry', async () => {
		let calls = 0;
		const result = await readVersions({
			getJson: async (url) => {
				if (url.includes('pypi')) {
					calls += 1;
					if (calls === 1) throw new Error('HTTP 503');
				}
				if (url.includes('npmjs')) return { 'dist-tags': { latest: '3.0.0' } };
				if (url.includes('pypi')) return { info: { version: '0.14.0' } };
				return { crate: { max_stable_version: '0.3.0' } };
			},
			lsRemote: () => 'x\trefs/tags/cpp-v0.3.0\n',
			retryDelayMs: 0,
		});
		assert.deepEqual(result.errors, []);
		assert.equal(result.versions.python, '0.14.0');
	});
});
