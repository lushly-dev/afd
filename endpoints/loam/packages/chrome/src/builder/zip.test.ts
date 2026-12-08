/**
 * Phase 7's 11.1 ("The builder offers it as a `.zip` download, written in the page"): the archive the builder writes of
 * `app-export`'s package, read back here by its central directory as an unzip tool reads it, each entry's CRC checked
 * against Node's own. The browser half, the download from the stage, is `web/test/browser/apps/builder.test.ts`.
 */

import { crc32 as nodeCrc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { crc32, zipFiles, zipFolder } from './zip.js';

interface Entry {
	name: string;
	text: string;
	crc: number;
	flags: number;
	method: number;
	date: number;
}

/** Read an archive by its end record and central directory, then each entry's local header, as unzip does. */
function unzip(bytes: Uint8Array): Entry[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const endAt = bytes.length - 22;
	expect(view.getUint32(endAt, true)).toBe(0x06054b50);
	const count = view.getUint16(endAt + 10, true);
	const size = view.getUint32(endAt + 12, true);
	let at = view.getUint32(endAt + 16, true);
	expect(at + size).toBe(endAt);
	const decoder = new TextDecoder('utf-8', { fatal: true });
	const entries: Entry[] = [];
	for (let i = 0; i < count; i += 1) {
		expect(view.getUint32(at, true)).toBe(0x02014b50);
		const flags = view.getUint16(at + 8, true);
		const method = view.getUint16(at + 10, true);
		const date = view.getUint16(at + 14, true);
		const crc = view.getUint32(at + 16, true);
		const compressed = view.getUint32(at + 20, true);
		const nameLength = view.getUint16(at + 28, true);
		const extra = view.getUint16(at + 30, true);
		const comment = view.getUint16(at + 32, true);
		const local = view.getUint32(at + 42, true);
		const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
		expect(view.getUint32(local, true)).toBe(0x04034b50);
		expect(view.getUint32(local + 14, true)).toBe(crc);
		const localName = view.getUint16(local + 26, true);
		const localExtra = view.getUint16(local + 28, true);
		const start = local + 30 + localName + localExtra;
		const data = bytes.subarray(start, start + compressed);
		expect(nodeCrc32(data) >>> 0).toBe(crc);
		entries.push({ name, text: decoder.decode(data), crc, flags, method, date });
		at += 46 + nameLength + extra + comment;
	}
	return entries;
}

describe('the builder export archive (11.1)', () => {
	it('crc32 matches Node for empty, ASCII and multi-byte input', () => {
		for (const text of ['', 'a', 'The quick brown fox', 'Ünïcödé ✓ 🍞'.repeat(40)]) {
			const data = new TextEncoder().encode(text);
			expect(crc32(data)).toBe(nodeCrc32(data) >>> 0);
		}
	});

	it("puts every file of the package under the app's folder, stored, in path order, with UTF-8 names", () => {
		const files = {
			'vite.config.js': 'export default {};\n',
			'loam-app.toml': '[plugin]\nid = "pantry"\n',
			'package.json': '{"name":"@workspace/pantry"}\n',
			'src/handlers.js': '// ✓ handlers\n',
			'tests/épicerie ✓.test.js': '// a name of many bytes\n',
			'src/view.js': 'export {};\n',
			'README.md': '# Pantry — groceries\n',
		};
		const entries = unzip(zipFiles('pantry', files));
		expect(entries.map((entry) => entry.name)).toEqual(
			Object.keys(files)
				.sort()
				.map((path) => `pantry/${path}`)
		);
		for (const entry of entries) {
			expect(entry.text).toBe(files[entry.name.slice('pantry/'.length) as keyof typeof files]);
			expect(entry.method).toBe(0);
			expect(entry.flags & 0x0800).toBe(0x0800);
			// 1980-01-01: the archive says nothing of when it was written.
			expect(entry.date).toBe(0x21);
		}
	});

	it('writes the same bytes for the same files, whatever order they come in', () => {
		const a = zipFiles('app', { 'b.js': 'b', 'a.js': 'a' });
		const b = zipFiles('app', { 'a.js': 'a', 'b.js': 'b' });
		expect(Array.from(a)).toEqual(Array.from(b));
	});

	it('an empty package is an archive with no entries', () => {
		expect(unzip(zipFiles('app', {}))).toEqual([]);
	});

	it('refuses a path that would leave the folder when unpacked', () => {
		for (const path of [
			'',
			'/etc/x',
			'../x',
			'src/../../x',
			'src//x',
			'./x',
			'src\\x',
			'a\u0000b',
			'a\nb',
		])
			expect(() => zipFiles('app', { [path]: 'x' }), path).toThrow(RangeError);
	});

	it('refuses a control character in a path, and a folder that is not one safe name', () => {
		for (const path of ['a\u0000b', 'a\nb', 'a\u007fb'])
			expect(() => zipFiles('app', { [path]: 'x' }), JSON.stringify(path)).toThrow(RangeError);
		for (const folder of ['', '../app', '/app', 'a/b', '.app'])
			expect(() => zipFiles(folder, { 'a.js': 'x' }), folder).toThrow(RangeError);
	});

	it('names the folder for the instance, with nothing a file system would read as a path', () => {
		expect(zipFolder('pantry')).toBe('pantry');
		expect(zipFolder('../pantry')).toBe('pantry');
		expect(zipFolder('a/b')).toBe('a-b');
		expect(zipFolder('')).toBe('app');
		expect(zipFolder('...')).toBe('app');
	});
});
