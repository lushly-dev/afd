import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { LoadedConfig } from './config.js';
import { canonicalJson, readPackFiles } from './pack.js';
import { packConfig, packDirectory } from './pack-files.js';
import type { PackCopy } from './pack-schema.js';
import {
	type CopyManifests,
	copyFingerprint,
	copyManifests,
	type FingerprintEntry,
	type FingerprintRecordSource,
	fingerprintEntryOfRecord,
} from './pattern-copies.js';
import type { PackCheckRequest, PackFingerprintCheckRun, StaleCopyEntry } from './types.js';
import { parsePackRequest } from './validate.js';

/**
 * `specimen-pack-check { fingerprintsOnly: true }` (`spec.md` §5.4): with no browser, recompute
 * each committed copy record's `fingerprint` over the manifests the bench reads now, and name the
 * copies a component change has made stale.
 */

/**
 * `specimen-pack-check`'s request: a pack request, or `{ fingerprintsOnly: true }` alone, which
 * builds nothing, so no other field applies.
 */
export function parsePackCheckRequest(value: unknown): PackCheckRequest {
	if (value === null || typeof value !== 'object' || Array.isArray(value))
		return parsePackRequest(value);
	// A field given as undefined is a field not given, as it is to the command's input schema.
	const { fingerprintsOnly, ...rest } = Object.fromEntries(
		Object.entries(value).filter(([, item]) => item !== undefined)
	);
	if (fingerprintsOnly === undefined) return parsePackRequest(rest);
	if (typeof fingerprintsOnly !== 'boolean')
		throw new TypeError('Invalid pack check request.fingerprintsOnly: expected true or false');
	if (fingerprintsOnly && Object.keys(rest).length)
		throw new TypeError(
			`Invalid pack check request: fingerprintsOnly takes no other field: it builds nothing, so ${Object.keys(rest).join(', ')} does not apply`
		);
	return fingerprintsOnly ? { fingerprintsOnly } : { ...parsePackRequest(rest), fingerprintsOnly };
}

const decoder = new TextDecoder();
const COPY_RECORD = /^data\/([^/]+)\/patterns\/([^/]+)\/([^/]+)\.json$/;

const byCodeUnit = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** An error that carries its own code and recovery, as typed bench errors do. */
function checkError(code: string, message: string, suggestion: string): Error {
	return Object.assign(new Error(message), { code, suggestion });
}

/**
 * The tags whose declaration changed since the copy was saved. A committed component record
 * gives a tag's earlier entry, but it also holds what cases observed (its `form`, a plugin's
 * types), so a difference alone proves nothing. The tags are named only when putting their
 * committed entries back gives the packed fingerprint again: then those, and no others, changed.
 * Otherwise a single digest cannot say which tag changed, and every tag the copy uses is named.
 */
function changedTagsOf(
	dependencies: readonly string[],
	fingerprint: string,
	manifests: CopyManifests,
	committed: ReadonlyMap<string, FingerprintEntry>
): string[] {
	// A record's `form` is what cases observed, not what the manifest declares, so it is
	// compared as the manifest declares it now; a real change to it falls to the proof below.
	const earlier = (tag: string): FingerprintEntry | undefined => {
		const record = committed.get(tag);
		const now = manifests.get(tag);
		if (!record || !('manifest' in record)) return record;
		if (!now || !('manifest' in now)) return record;
		return { ...record, manifest: { ...record.manifest, form: now.manifest.form } };
	};
	const precise = dependencies.filter((tag) => {
		const before = earlier(tag);
		if (!before) return false;
		const now = manifests.get(tag);
		return !now || canonicalJson(now) !== canonicalJson(before);
	});
	if (!precise.length) return [...dependencies];
	const before = new Map(manifests);
	for (const tag of precise) before.set(tag, earlier(tag) as FingerprintEntry);
	return copyFingerprint(dependencies, before) === fingerprint ? precise : [...dependencies];
}

/** A stale copy's origin, or an error when neither its source nor its record names one. */
function originOf(file: string, origin: StaleCopyEntry['origin'] | undefined) {
	if (origin && typeof origin.id === 'string' && origin.id) return origin;
	throw Object.assign(new Error(`${file} names no origin, and its saved copy is gone.`), {
		suggestion: 'Run specimen-pack to build the committed records again.',
	});
}

/** Compare every committed copy record's fingerprint with the manifests, with no browser. */
export async function checkFingerprints(config: LoadedConfig): Promise<PackFingerprintCheckRun> {
	const started = performance.now();
	const { library } = packConfig(config);
	const directory = packDirectory(config);
	const files = existsSync(directory) ? await readPackFiles(directory) : new Map();
	const manifests = await copyManifests(config).catch((error: Error) => {
		throw checkError(
			'PACK_DEPENDENCY_UNREADABLE',
			`The manifests a copy is checked against could not be read: ${error.message}`,
			'Make the manifest, pack.dependencies and pack.localElements.manifest in specimen.config.json name readable custom elements manifests or pack roots.'
		);
	});
	const parse = <T>(path: string, bytes: Uint8Array): T => {
		try {
			return JSON.parse(decoder.decode(bytes)) as T;
		} catch (error) {
			throw Object.assign(new Error(`${path} is not JSON: ${(error as Error).message}`), {
				suggestion: 'Run specimen-pack to build the committed records again.',
			});
		}
	};
	const committed = new Map<string, FingerprintEntry>();
	const records: { file: string; pattern: string; name: string; record: Partial<PackCopy> }[] = [];
	for (const [path, bytes] of [...files].sort(([left], [right]) => byCodeUnit(left, right))) {
		if (path.startsWith(`data/${library}/components/`) && path.endsWith('.json')) {
			const record = parse<FingerprintRecordSource>(path, bytes);
			if (record.tag)
				committed.set(record.tag, fingerprintEntryOfRecord({ ...record, tag: record.tag }));
			continue;
		}
		const match = COPY_RECORD.exec(path);
		if (match?.[1] === library)
			records.push({
				file: path,
				// The path names the copy; the record is read for its fingerprint, tags and origin.
				pattern: match[2] as string,
				name: match[3] as string,
				record: parse<Partial<PackCopy>>(path, bytes),
			});
	}
	const sources = config.patterns?.copies ?? [];
	const stale: StaleCopyEntry[] = [];
	for (const { file, pattern, name, record } of records) {
		const dependencies = Array.isArray(record.dependencies) ? record.dependencies : [];
		const fingerprint = typeof record.fingerprint === 'string' ? record.fingerprint : '';
		if (copyFingerprint(dependencies, manifests) === fingerprint) continue;
		const source = sources.find(
			(copy) => copy.record.pattern === pattern && copy.record.name === name
		);
		stale.push({
			file,
			pattern,
			name,
			reason: 'fingerprint',
			tags: changedTagsOf(dependencies, fingerprint, manifests, committed),
			// The source record's origin carries the durable target a refresh captures from.
			origin: originOf(file, source?.record.origin ?? record.origin),
		});
	}
	return {
		valid: stale.length === 0,
		stale,
		changedTags: [...new Set(stale.flatMap((entry) => entry.tags))].sort(byCodeUnit),
		elapsedMs: performance.now() - started,
	};
}
