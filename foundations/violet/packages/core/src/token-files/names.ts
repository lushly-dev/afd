/**
 * The names of token files: the node a file name stands for, and file names for node ids that
 * stay the same on every machine. Worker-safe: no Node built-ins.
 */

/** 'themes/vintage-dark.tokens.json' -> 'vintage-dark' */
export function nodeIdFromFileName(fileName: string): string {
	const base = fileName.split(/[\\/]/).pop() ?? fileName;
	return base.replace(/\.tokens\.json$|\.json$/i, '');
}

/** The longest file name base kept whole: with a suffix and a `-n` it stays under 255 bytes */
const MAX_NAME_BASE = 200;

/** FNV-1a of a string, as 8 hex digits: the same on every machine, with no crypto import */
function shortHash(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, '0');
}

/**
 * A file name for a node id, unique among `taken`. An id too long for one file name is cut and
 * given a hash of the whole id, so the name stays within a file system's 255-byte limit; the file
 * then names its node inside, as any file whose name is not its id does.
 */
function fileNameFor(id: string, taken: Set<string>, suffix: string): string {
	const safe = id.replace(/[^A-Za-z0-9._-]/g, '_') || 'node';
	const base =
		safe.length > MAX_NAME_BASE ? `${safe.slice(0, MAX_NAME_BASE - 9)}-${shortHash(id)}` : safe;
	let name = `${base}${suffix}`;
	for (let n = 2; taken.has(name); n++) name = `${base}-${n}${suffix}`;
	taken.add(name);
	return name;
}

/** Code-point order, the same on every machine and locale */
export const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * File names for node ids, given in id order so they never depend on display names.
 * Each is the id with unsafe characters replaced, then `suffix`.
 */
export function fileNames(ids: string[], suffix = '.tokens.json'): Map<string, string> {
	const taken = new Set<string>();
	const names = new Map<string, string>();
	for (const id of [...ids].sort(byCodePoint)) names.set(id, fileNameFor(id, taken, suffix));
	return names;
}
