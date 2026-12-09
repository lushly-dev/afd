/**
 * @fileoverview Journal redaction (D215) and copilot taint extraction (3.7) for app artifacts.
 *
 * - D215: `app-draft-read` results are journaled with each file's text replaced by its SHA-256
 *   digest (`sha256-<base64>`) and byte length, computed synchronously so `redact` stays pure and
 *   idempotent.
 * - 3.7: every read returning artifact text (`app-draft-read`, `app-artifact-get`,
 *   `app-artifact-list`) taints the session by `artifact:<id>`.
 */

import type { CommandResult, JournalRecord } from '@lushly-dev/afd-core';

// ─── Synchronous SHA-256 (FIPS 180-4) ─────────────────────────────────────────

const PRIMES: number[] = [];
for (let n = 2; PRIMES.length < 64; n++) if (PRIMES.every((p) => n % p)) PRIMES.push(n);
const fraction = (x: number) => ((x - Math.floor(x)) * 2 ** 32) >>> 0;
const K = new Uint32Array(PRIMES.map((p) => fraction(Math.cbrt(p))));
const H0 = new Uint32Array(PRIMES.slice(0, 8).map((p) => fraction(Math.sqrt(p))));

const ENCODER = new TextEncoder();

function sha256Bytes(bytes: Uint8Array): Uint8Array {
	const h = H0.slice();
	const length = bytes.length;
	const padded = new Uint8Array(Math.ceil((length + 9) / 64) * 64);
	padded.set(bytes);
	padded[length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(padded.length - 8, Math.floor(length / 0x20000000));
	view.setUint32(padded.length - 4, (length << 3) >>> 0);
	const w = new Uint32Array(64);
	const s = new Uint32Array(8);
	const rotate = (x: number, n: number) => (x >>> n) | (x << (32 - n));
	for (let offset = 0; offset < padded.length; offset += 64) {
		for (let t = 0; t < 16; t++) w[t] = view.getUint32(offset + t * 4);
		for (let t = 16; t < 64; t++) {
			const a = w[t - 15] as number;
			const b = w[t - 2] as number;
			const s0 = rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3);
			const s1 = rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10);
			w[t] = (w[t - 16] as number) + s0 + (w[t - 7] as number) + s1;
		}
		s.set(h);
		for (let t = 0; t < 64; t++) {
			const [a, b, c, , e, f, g, hh] = s as unknown as number[];
			const s1 = rotate(e as number, 6) ^ rotate(e as number, 11) ^ rotate(e as number, 25);
			const ch = ((e as number) & (f as number)) ^ (~(e as number) & (g as number));
			const t1 = (hh as number) + s1 + ch + (K[t] as number) + (w[t] as number);
			const s0 = rotate(a as number, 2) ^ rotate(a as number, 13) ^ rotate(a as number, 22);
			const maj =
				((a as number) & (b as number)) ^
				((a as number) & (c as number)) ^
				((b as number) & (c as number));
			s.copyWithin(1, 0, 7);
			s[4] = (s[4] as number) + t1;
			s[0] = t1 + s0 + maj;
		}
		for (let i = 0; i < 8; i++) h[i] = (h[i] as number) + (s[i] as number);
	}
	const out = new Uint8Array(32);
	const outView = new DataView(out.buffer);
	for (let i = 0; i < 8; i++) outView.setUint32(i * 4, h[i] as number);
	return out;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function toBase64(bytes: Uint8Array): string {
	let out = '';
	for (let i = 0; i < bytes.length; i += 3) {
		const a = bytes[i] as number;
		const b = i + 1 < bytes.length ? (bytes[i + 1] as number) : 0;
		const c = i + 2 < bytes.length ? (bytes[i + 2] as number) : 0;
		out += BASE64[a >> 2];
		out += BASE64[((a & 3) << 4) | (b >> 4)];
		out += i + 1 < bytes.length ? BASE64[((b & 15) << 2) | (c >> 6)] : '=';
		out += i + 2 < bytes.length ? BASE64[c & 63] : '=';
	}
	return out;
}

/** Synchronous `sha256-<base64>` digest and UTF-8 byte count of `text`. */
export function sha256TextDigest(text: string): { digest: string; bytes: number } {
	const bytes = ENCODER.encode(text);
	return { digest: `sha256-${toBase64(sha256Bytes(bytes))}`, bytes: bytes.length };
}

/**
 * Redact `app-draft-read`'s `data` for the journal (D215): replace every file's text in `data.files`
 * with `{ digest, bytes }`. Idempotent if a file entry is already redacted.
 */
export function redactDraftReadData(data: Record<string, unknown>): Record<string, unknown> {
	const files = data.files;
	if (typeof files !== 'object' || files === null || Array.isArray(files)) return data;
	const redacted: Record<string, unknown> = {};
	for (const [path, value] of Object.entries(files as Record<string, unknown>)) {
		redacted[path] = typeof value === 'string' ? sha256TextDigest(value) : value;
	}
	return { ...data, files: redacted };
}

/**
 * Redact a builder command's result `data` before writing it to the journal (D215). Passed into
 * `late/journal-wrappers.ts` so direct and wrapped calls both redact without adding bytes to first paint.
 */
export function redactBuilderResultData(
	command: unknown,
	data: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
	if (!data) return data;
	// Step 10: an export's files are journaled as their digests, as a draft read's are (D215).
	if (command === 'app-draft-read' || command === 'app-export') return redactDraftReadData(data);
	// D215: a version's manifest is journaled as its digest, as a read's file content is (step 8).
	if (command === 'app-version-list' && Array.isArray(data.versions))
		return { ...data, versions: data.versions.map(redactVersion) };
	if ((command === 'app-publish' || command === 'app-revoke-self') && data.version !== undefined)
		return { ...data, version: redactVersion(data.version) };
	// Step 11 (10.3's journals): a team version's content is journaled as its digests, in either journal.
	if (command === 'app-version-files') return digestFields(data, TEAM_CONTENT);
	// Phase 7's 13.1: a kit document's content is journaled as its digest, as D215's reads are.
	if (command === 'document-content-get') return digestFields(data, ['content']);
	return data;
}

/** What a team version carries of its author's content (10.3's journals): each journaled as its digest alone. */
const TEAM_CONTENT = ['files', 'bundles', 'remote', 'manifest', 'report'];

/** Whether `value` is `sha256TextDigest`'s answer, and nothing else: a file map can hold a file named `digest`. */
const isDigest = (value: unknown): boolean => {
	const held = value as { digest?: unknown; bytes?: unknown } | null;
	return (
		typeof held === 'object' &&
		held !== null &&
		Object.keys(held).length === 2 &&
		typeof held.digest === 'string' &&
		held.digest.startsWith('sha256-') &&
		typeof held.bytes === 'number'
	);
};

/** `keys` of `data`, each as the digest of its JSON unless it is one already (idempotent). */
function digestFields(
	data: Record<string, unknown>,
	keys: readonly string[]
): Record<string, unknown> {
	const out = { ...data };
	for (const key of keys) {
		const value = out[key];
		if (value !== undefined && !isDigest(value)) out[key] = sha256TextDigest(JSON.stringify(value));
	}
	return out;
}

/** A shown version with its manifest replaced by its digest (D215). Idempotent. */
function redactVersion(version: unknown): unknown {
	if (typeof version !== 'object' || version === null || Array.isArray(version)) return version;
	const { manifest, ...rest } = version as Record<string, unknown>;
	if (
		manifest === undefined ||
		(typeof manifest === 'object' &&
			manifest !== null &&
			'digest' in manifest &&
			'bytes' in manifest)
	)
		return version;
	return { ...rest, manifest: sha256TextDigest(JSON.stringify(manifest)) };
}

/** A grant review's preview (10.7) as its digest; idempotent, so a digest already is kept. */
const reviewDigest = (preview: unknown) =>
	(preview as { command?: unknown }).command === undefined
		? preview
		: sha256TextDigest(JSON.stringify(preview));

/**
 * Strip oversized refused `app-draft-write` inputs from the journal (D215): when the handler marked
 * the call `oversized` (and `replay: 'recorded'`), keep only its artifact id so `limits.bound`
 * never truncates the entry into `unreplayable: true`. `teamInstalls` is the builder's own set of the
 * calls whose `app-install` took 10.7's team path, by trace, each kept `unreplayable` and `lossy`
 * (10.3's replay) and taken from the set as its entry is redacted.
 */
export function redactBuilderRecord(
	record: JournalRecord,
	teamInstalls?: Set<string>
): JournalRecord {
	// Step 11 (10.3's journals): the server journals an offer's files as their digests.
	if (record.command === 'app-version-offer' && typeof record.input === 'object' && record.input)
		return { ...record, input: digestFields(record.input as Record<string, unknown>, ['files']) };
	// Step 12 (10.3's replay): a team install's bytes are nowhere in the journal, so its entry is kept lossy.
	if (
		record.command === 'app-install' &&
		record.traceId !== undefined &&
		teamInstalls?.delete(record.traceId) === true
	)
		return { ...record, unreplayable: true, lossy: true } as JournalRecord;
	// Its grant review (10.7) names the grants' reasons, the author's prose: journaled as their digest, where it opens
	// and where `overlay-list` shows it, so a replay's reopened review lists the same digest.
	const open = (record.input as { open?: { command?: unknown; preview?: unknown } } | null)?.open;
	if (record.command === 'prompt-settle' && open?.command === 'app-install' && open.preview)
		return {
			...record,
			input: {
				...(record.input as object),
				open: { ...open, preview: reviewDigest(open.preview) },
			},
		};
	const overlays = (record.result?.data as { overlays?: unknown } | undefined)?.overlays;
	if (record.command === 'overlay-list' && Array.isArray(overlays))
		return {
			...record,
			result: {
				...record.result,
				data: {
					...(record.result.data as object),
					overlays: overlays.map((overlay: { for?: { command?: unknown; preview?: unknown } }) =>
						overlay?.for?.command === 'app-install' && overlay.for.preview
							? {
									...overlay,
									for: { ...overlay.for, preview: reviewDigest(overlay.for.preview) },
									...('preview' in overlay ? { preview: reviewDigest(overlay.for.preview) } : {}),
								}
							: overlay
					),
				},
			},
		};
	if (record.context?.oversized !== true) return record;
	const input = record.input as { artifact?: unknown } | null;
	if (record.command === 'app-draft-write') {
		const artifact = input?.artifact;
		return {
			...record,
			input: typeof artifact === 'string' && artifact.length <= 128 ? { artifact } : {},
		};
	}
	// Step 10: an oversized import or import part keeps nothing of its input, as a replay matches it (its
	// `oversizedInput`, which keeps a document's or an artifact's id, and neither names one).
	if (record.command === 'app-import' || record.command === 'app-import-chunk')
		return { ...record, input: {} };
	return record;
}

/**
 * Taint sources (`artifact:<id>`) returned by step 4's artifact read commands (3.7):
 * - `app-draft-read`: the artifact read
 * - `app-artifact-get`: the artifact whose metadata (title, report) was read
 * - `app-artifact-list`: every artifact listed (titles)
 * - `app-team-list` (step 11): every artifact a listed team version is of (titles, changelogs)
 * - `app-check` (step 5): the artifact checked, whose report quotes its manifest and files
 * - `app-export` (step 10): the artifact whose files it returns
 * - `app-import` and `app-import-finish` (step 10): the artifact made, whose title the package gave
 */
export function artifactTaintSources(
	command: string,
	input: unknown,
	result: CommandResult
): string[] {
	if (!result.success) return [];
	const data = (result as { data?: unknown }).data;
	if (typeof data !== 'object' || data === null || Array.isArray(data)) return [];
	const record = data as Record<string, unknown>;
	// A worker's console is the author's text (3.3): every entry the log answers is content from the artifact.
	if (
		command === 'app-draft-read' ||
		command === 'app-check' ||
		command === 'app-draft-log-list' ||
		command === 'app-export'
	) {
		const id = (input as { artifact?: unknown } | null)?.artifact;
		return typeof id === 'string' && id.length > 0 ? [`artifact:${id}`] : [];
	}
	if (
		command === 'app-artifact-get' ||
		command === 'app-import' ||
		command === 'app-import-finish'
	) {
		const artifact = record.artifact as { id?: unknown } | null | undefined;
		return typeof artifact?.id === 'string' && artifact.id.length > 0
			? [`artifact:${artifact.id}`]
			: [];
	}
	// Step 11 (10.3): `app-team-list` is tainted by each artifact it names, whose title and changelog are its author's.
	const team = command === 'app-team-list';
	if (command === 'app-artifact-list' || team) {
		const list = team ? record.versions : record.artifacts;
		if (!Array.isArray(list)) return [];
		const out = new Set<string>();
		for (const item of list) {
			const id = (item as { id?: unknown; artifact?: unknown } | null)?.[team ? 'artifact' : 'id'];
			if (typeof id === 'string' && id.length > 0) out.add(`artifact:${id}`);
		}
		return [...out];
	}
	return [];
}
