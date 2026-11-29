/**
 * How a conformance case turns its base pack into the pack a reader checks. Every reader's test
 * applies a case the same way, so this file is the definition: Umbel's components plugin repeats
 * it in `tests/it/conformance.rs`.
 *
 * A case is a list of edits. Each edit names a file and, except `raw` and `delete`, a JSON Pointer
 * into it. Edits to records and rules apply first, each file rewritten in canonical bytes; then
 * every catalog's digests are recomputed from the files, as `regenerate` does in the Rust tests;
 * then edits to catalogs apply. So a case's only defect is the one its edits make.
 */
import { canonicalJson, packContentDigest, packDigest } from '../src/pack.js';

/** One change to one file of a base pack. */
export type ConformanceEdit =
	/** Sets the value at `at`, adding an object key; `at` of `""` replaces or creates the file. */
	| { op: 'set'; path: string; at: string; value: unknown }
	/** Removes an object key. */
	| { op: 'remove'; path: string; at: string }
	/** Renames an object key, keeping its value. */
	| { op: 'rename'; path: string; at: string; to: string }
	/** Appends `a` to the string at `at` until it holds `to` code points. */
	| { op: 'pad'; path: string; at: string; to: number }
	/**
	 * Grows the array at `at` to `to` items by repeating its first, or the object at `at` to `to`
	 * keys by repeating the value of its least key (by UTF-16 code unit) under `<key>x1`, `<key>x2`
	 * and so on, skipping a key that exists.
	 */
	| { op: 'grow'; path: string; at: string; to: number }
	/** Replaces the file with these exact characters, written as UTF-8. */
	| { op: 'raw'; path: string; text: string }
	/** Deletes the file. */
	| { op: 'delete'; path: string };

/** A problem as both readers report it: the file, the JSON Pointer when there is one, the code. */
export interface ConformanceProblem {
	path: string;
	at?: string;
	code: string;
}

const isCatalog = (path: string) => /^data\/[^/]+\/library\.json$/.test(path);

const segments = (at: string) =>
	at === ''
		? []
		: at
				.slice(1)
				.split('/')
				.map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));

type Container = Record<string, unknown> | unknown[];

function parentOf(root: unknown, at: string): [Container, string] {
	const parts = segments(at);
	const last = parts.pop();
	if (last === undefined) throw new Error('An edit at the root is a whole-file edit');
	let node: unknown = root;
	for (const part of parts) {
		if (node === null || typeof node !== 'object') throw new Error(`No ${at}`);
		node = (node as Record<string, unknown>)[part];
	}
	if (node === null || typeof node !== 'object') throw new Error(`No parent for ${at}`);
	return [node as Container, last];
}

function valueAt(root: unknown, at: string): unknown {
	let node = root;
	for (const part of segments(at)) {
		if (node === null || typeof node !== 'object') throw new Error(`No ${at}`);
		node = (node as Record<string, unknown>)[part];
	}
	return node;
}

/** Sets an own property, so a key such as `__proto__` is a key, as JSON.parse makes it. */
const define = (target: object, key: string, value: unknown) =>
	Object.defineProperty(target, key, {
		value,
		writable: true,
		enumerable: true,
		configurable: true,
	});

function edit(root: unknown, change: ConformanceEdit): unknown {
	if (change.op === 'raw' || change.op === 'delete') throw new Error('A whole-file edit');
	if (change.op === 'set' && change.at === '') return structuredClone(change.value);
	if (change.op === 'pad' || change.op === 'grow') {
		const [parent, key] = parentOf(root, change.at);
		const current = valueAt(root, change.at);
		let next: unknown;
		if (change.op === 'pad') {
			if (typeof current !== 'string') throw new Error(`${change.at} is not a string`);
			next = current + 'a'.repeat(Math.max(0, change.to - [...current].length));
		} else if (Array.isArray(current)) {
			const items = [...current];
			while (items.length < change.to) items.push(structuredClone(current[0]));
			next = items;
		} else if (current !== null && typeof current === 'object') {
			const map = { ...(current as Record<string, unknown>) };
			const least = Object.keys(map).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0];
			if (least === undefined) throw new Error(`${change.at} is empty`);
			for (let index = 1; Object.keys(map).length < change.to; index++)
				if (!(`${least}x${index}` in map)) map[`${least}x${index}`] = structuredClone(map[least]);
			next = map;
		} else throw new Error(`${change.at} is neither an array nor an object`);
		(parent as Record<string, unknown>)[key] = next;
		return root;
	}
	const [parent, key] = parentOf(root, change.at);
	if (change.op === 'set') {
		if (Array.isArray(parent) && !(Number(key) < parent.length))
			throw new Error(`${change.at} is past the end`);
		define(parent, key, structuredClone(change.value));
	} else {
		if (Array.isArray(parent) || !(key in parent)) throw new Error(`No key ${change.at}`);
		const value = parent[key];
		delete parent[key];
		if (change.op === 'rename') define(parent, change.to, value);
	}
	return root;
}

/** Recomputes a catalog's digests from the files beside it, leaving everything else as it is. */
function refreshCatalog(files: Map<string, Uint8Array>, catalogPath: string) {
	const library = catalogPath.split('/')[1] as string;
	const bytes = files.get(catalogPath);
	if (!bytes) return;
	const catalog = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
	const digestOf = (path: string) => {
		const file = files.get(path);
		return file && packDigest(file);
	};
	const rules = digestOf(`rules/${library}.json`);
	if (rules) catalog.rules = rules;
	const update = (list: unknown, pathOf: (entry: Record<string, unknown>) => string) => {
		if (!Array.isArray(list)) return;
		for (const entry of list as Record<string, unknown>[]) {
			const digest = digestOf(pathOf(entry));
			if (digest) entry.digest = digest;
		}
	};
	update(catalog.components, (entry) => `data/${library}/components/${String(entry.tag)}.json`);
	update(catalog.patterns, (entry) => `data/${library}/patterns/${String(entry.pattern)}.json`);
	update(
		catalog.copies,
		(entry) => `data/${library}/patterns/${String(entry.pattern)}/${String(entry.name)}.json`
	);
	catalog.digest = packContentDigest(files, library);
	files.set(catalogPath, new TextEncoder().encode(canonicalJson(catalog)));
}

/** The pack a case gives: its base's files with the case's edits applied (see the file comment). */
export function applyConformanceEdits(
	base: ReadonlyMap<string, Uint8Array>,
	edits: readonly ConformanceEdit[]
): Map<string, Uint8Array> {
	const files = new Map(base);
	const applyTo = (path: string) => {
		let value: unknown;
		for (const change of edits.filter((item) => item.path === path)) {
			if (change.op === 'delete') {
				files.delete(path);
				value = undefined;
			} else if (change.op === 'raw') {
				files.set(path, new TextEncoder().encode(change.text));
				value = undefined;
			} else {
				const bytes = files.get(path);
				if (value === undefined && bytes) value = JSON.parse(new TextDecoder().decode(bytes));
				value = edit(value, change);
				files.set(path, new TextEncoder().encode(canonicalJson(value)));
			}
		}
	};
	const paths = [...new Set(edits.map((change) => change.path))];
	for (const path of paths.filter((item) => !isCatalog(item))) applyTo(path);
	if (paths.some((path) => !isCatalog(path)))
		for (const path of [...files.keys()].filter(isCatalog)) refreshCatalog(files, path);
	for (const path of paths.filter(isCatalog)) applyTo(path);
	return files;
}

/** `checkPack`'s problems without their messages, which the readers do not share. */
export const bareProblems = (problems: readonly ConformanceProblem[]): ConformanceProblem[] =>
	problems.map(({ path, at, code }) => (at === undefined ? { path, code } : { path, at, code }));
