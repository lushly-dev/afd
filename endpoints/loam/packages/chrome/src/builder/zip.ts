/**
 * @fileoverview The builder's `.zip` of an export (phase 7 specification, 11.1, "written in the page"): `app-export`'s
 * package directory as one archive under a folder named for the app, so unpacking it gives the directory the repository
 * workflow builds. Stored, not deflated, so the archive is the same bytes for the same files on every engine, and its
 * entries carry a fixed time, 1980-01-01, so it says nothing of when or where it was written. Paths are UTF-8 (flag
 * bit 11). In the `stage-export` chunk alone.
 */

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

/** CRC-32 (ISO 3309), as a zip entry records it. */
export function crc32(data: Uint8Array): number {
	let crc = 0xffffffff;
	for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}

/** DOS date of 1980-01-01, time 00:00:00: the earliest a zip can say. */
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const DOS_TIME = 0;
/** Version 2.0, the first with folders; bit 11 says the names are UTF-8. */
const VERSION = 20;
const UTF8 = 0x0800;

/** A folder name for the archive: the app's instance, or `app` when it has nothing a file system keeps. */
export function zipFolder(instance: string): string {
	const safe = instance.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[.-]+/, '');
	return safe === '' ? 'app' : safe;
}

/**
 * The archive of `files` (path to text), each under `folder/`, in path order. Refuses a path that would leave the
 * folder, so a draft's path can never name a file outside it when unpacked; `app-export`'s paths are already held to
 * 5.3's rules, so this is the archive's own guard.
 */
export function zipFiles(folder: string, files: Readonly<Record<string, string>>): Uint8Array {
	if (zipFolder(folder) !== folder)
		throw new RangeError(`The folder "${folder}" cannot be put in an archive`);
	const encoder = new TextEncoder();
	const locals: Uint8Array[] = [];
	const centrals: Uint8Array[] = [];
	let offset = 0;
	for (const path of Object.keys(files).sort()) {
		if (
			path === '' ||
			path.startsWith('/') ||
			path.includes('\\') ||
			[...path].some((c) => c < ' ' || c === '\u007f') ||
			path.split('/').some((part) => part === '' || part === '.' || part === '..')
		)
			throw new RangeError(`The path "${path}" cannot be put in an archive`);
		const name = encoder.encode(`${folder}/${path}`);
		const data = encoder.encode(files[path] as string);
		const crc = crc32(data);
		const local = new Uint8Array(30 + name.length + data.length);
		const head = new DataView(local.buffer);
		head.setUint32(0, 0x04034b50, true);
		head.setUint16(4, VERSION, true);
		head.setUint16(6, UTF8, true);
		head.setUint16(8, 0, true);
		head.setUint16(10, DOS_TIME, true);
		head.setUint16(12, DOS_DATE, true);
		head.setUint32(14, crc, true);
		head.setUint32(18, data.length, true);
		head.setUint32(22, data.length, true);
		head.setUint16(26, name.length, true);
		head.setUint16(28, 0, true);
		local.set(name, 30);
		local.set(data, 30 + name.length);
		const central = new Uint8Array(46 + name.length);
		const entry = new DataView(central.buffer);
		entry.setUint32(0, 0x02014b50, true);
		entry.setUint16(4, VERSION, true);
		entry.setUint16(6, VERSION, true);
		entry.setUint16(8, UTF8, true);
		entry.setUint16(10, 0, true);
		entry.setUint16(12, DOS_TIME, true);
		entry.setUint16(14, DOS_DATE, true);
		entry.setUint32(16, crc, true);
		entry.setUint32(20, data.length, true);
		entry.setUint32(24, data.length, true);
		entry.setUint16(28, name.length, true);
		// Extra field, comment, disk number, internal attributes: none.
		entry.setUint32(38, 0, true);
		entry.setUint32(42, offset, true);
		central.set(name, 46);
		locals.push(local);
		centrals.push(central);
		offset += local.length;
	}
	const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
	const end = new Uint8Array(22);
	const tail = new DataView(end.buffer);
	tail.setUint32(0, 0x06054b50, true);
	tail.setUint16(8, centrals.length, true);
	tail.setUint16(10, centrals.length, true);
	tail.setUint32(12, centralSize, true);
	tail.setUint32(16, offset, true);
	const out = new Uint8Array(offset + centralSize + end.length);
	let at = 0;
	for (const part of [...locals, ...centrals, end]) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}
