/**
 * @fileoverview A mounted view's asset reads (phase 5 specification, 9.3's amendment for #4859, D239): the images its
 * own instance holds, read by a resource template that instance advertises. Kept beside `mounted.ts`, which runs the
 * same opt-in, origin and readiness gates as for a view before it asks this module. A mounted server is untrusted
 * (D65): its templates count only in the narrow form below, and what it answers is checked for type, size and
 * signature before the bytes reach the slot. Unlike a view's refusal, an asset's says why: only the instance's own
 * view reads it, so the words tell it nothing about another server.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { success } from '@lushly-dev/afd-core';
import { kernelFailure } from '../errors.js';
import type { MountTransport } from '../types.js';

/**
 * A mounted view's bounds on one asset read (9.3's amendment): at most 8 MiB decoded, read within 10 seconds, as one of
 * five image types; the instance's templates read again at most once a minute, the first `templates` that count kept.
 */
export const MOUNTED_ASSET_LIMITS = Object.freeze({
	bytes: 8 * 1024 * 1024,
	ms: 10_000,
	mime: Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']),
	templateMs: 60_000,
	templates: 50,
});

/** The longest template that counts, and the longest URI matched against one. */
const TEMPLATE_MAX = 512;
const URI_MAX = 2_048;
/** One RFC 6570 expression, whatever is in it; a stray brace outside one is no template. */
const EXPRESSION = /\{([^{}]*)\}/g;
/** A level-1 expression's one variable: no operator, no list, no modifier. */
const VARNAME = /^(?:[A-Za-z0-9_]|%[0-9A-Fa-f]{2})+(?:\.(?:[A-Za-z0-9_]|%[0-9A-Fa-f]{2})+)*$/;
/** The literal scheme a template starts with, so no expression chooses the scheme. */
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;
/** What one expression matches: 1 to 128 unreserved characters, so never a `/`, `%`, `?` or `#`. */
const VALUE = '([A-Za-z0-9._~-]{1,128})';
/** A character no value holds: the literal between two expressions needs one, so each value ends where it must. */
const SEPARATOR = /[^A-Za-z0-9._~-]/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** The most base64 an 8 MiB image takes. */
const BASE64_MAX = Math.ceil(MOUNTED_ASSET_LIMITS.bytes / 3) * 4;

/** `work`, or a rejection once `signal` aborts, whichever is first. */
const raced = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
	new Promise<T>((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason);
		signal.addEventListener('abort', () => reject(signal.reason), { once: true });
		work.then(resolve, reject);
	});

const escaped = (literal: string) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The pattern of a template that counts (9.3's amendment, item 1), or undefined: a string of 1 to 512 printable
 * characters, starting with a literal scheme that is not `ui`, whose every expression is a simple one (`{name}`) with a
 * name of its own, and whose every two expressions have a character between them that no value holds. That last rule
 * keeps the match linear: each value can end only before the next such character, so the pattern never backtracks
 * across expressions (#4859's review).
 */
export function assetTemplateOf(uriTemplate: unknown): RegExp | undefined {
	if (typeof uriTemplate !== 'string' || uriTemplate.length > TEMPLATE_MAX) return undefined;
	if (!/^[!-~]+$/.test(uriTemplate)) return undefined;
	const scheme = SCHEME.exec(uriTemplate)?.[1];
	if (scheme === undefined || scheme.toLowerCase() === 'ui') return undefined;
	let source = '^';
	let at = 0;
	const names = new Set<string>();
	for (const match of uriTemplate.matchAll(EXPRESSION)) {
		const literal = uriTemplate.slice(at, match.index);
		const name = match[1] as string;
		if (/[{}]/.test(literal) || !VARNAME.test(name) || names.has(name)) return undefined;
		if (names.size > 0 && !SEPARATOR.test(literal)) return undefined;
		names.add(name);
		source += `${escaped(literal)}${VALUE}`;
		at = match.index + match[0].length;
	}
	const rest = uriTemplate.slice(at);
	if (/[{}]/.test(rest)) return undefined;
	return new RegExp(`${source}${escaped(rest)}$`);
}

/** Whether `uri` is one of `templates`, each expression's value neither `.` nor `..` alone. */
export function matchesAssetTemplate(uri: string, templates: readonly RegExp[]): boolean {
	if (uri.length > URI_MAX) return false;
	return templates.some((template) => {
		const values = template.exec(uri)?.slice(1);
		return values?.every((value) => value !== '.' && value !== '..') ?? false;
	});
}

const ascii = (bytes: Uint8Array, at: number, text: string) =>
	[...text].every((char, index) => bytes[at + index] === char.charCodeAt(0));

/** Whether `head`, an image's first bytes, is `mime`'s signature (9.3's amendment, item 2). */
export function imageSignatureMatches(mime: string, head: Uint8Array): boolean {
	switch (mime) {
		case 'image/png':
			return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every(
				(byte, at) => head[at] === byte
			);
		case 'image/jpeg':
			return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
		case 'image/gif':
			return ascii(head, 0, 'GIF87a') || ascii(head, 0, 'GIF89a');
		case 'image/webp':
			return ascii(head, 0, 'RIFF') && ascii(head, 8, 'WEBP');
		case 'image/avif':
			return ascii(head, 4, 'ftypavif') || ascii(head, 4, 'ftypavis');
		default:
			return false;
	}
}

/** Why a read is refused, and what to do about it. */
export interface Refused {
	why: string;
	suggestion: string;
}

const READ_AGAIN = 'Read it again; if it keeps failing, check the instance';

/** A type as it is compared: in lower case, with no spaces. */
export const mimeOf = (type: unknown): string =>
	typeof type === 'string' ? type.replace(/\s+/g, '').toLowerCase() : '';

/** How many bytes `blob` is, as base64 of at most 8 MiB decoded, or why it is refused in `what`'s words. */
export function bytesOf(
	blob: string,
	what = { whole: "the image's bytes", most: 'Use an image of at most 8 MiB' }
): number | Refused {
	const tooLarge = { why: 'it is larger than 8 MiB', suggestion: what.most };
	if (blob.length > BASE64_MAX) return tooLarge;
	if (blob.length % 4 !== 0 || !BASE64.test(blob))
		return {
			why: 'its blob is not base64',
			suggestion: `Encode ${what.whole} as standard base64, with no whitespace`,
		};
	const padding = blob.endsWith('==') ? 2 : blob.endsWith('=') ? 1 : 0;
	const bytes = (blob.length / 4) * 3 - padding;
	return bytes > MOUNTED_ASSET_LIMITS.bytes ? tooLarge : bytes;
}

/**
 * A base64 image within {@link MOUNTED_ASSET_LIMITS}, or why not: one of its types, at most its bytes decoded, whose
 * first bytes are its type's signature. An asset an instance serves and a picture a view hands it (`mounted-call.ts`)
 * are held to the same rule.
 */
export function imageOf(
	mimeType: unknown,
	blob: string
): { mimeType: string; blob: string; bytes: number } | Refused {
	const mime = mimeOf(mimeType);
	if (!MOUNTED_ASSET_LIMITS.mime.includes(mime))
		return {
			why: 'its type is not PNG, JPEG, WebP, GIF or AVIF',
			suggestion: `Use one of ${MOUNTED_ASSET_LIMITS.mime.join(', ')}`,
		};
	const bytes = bytesOf(blob);
	if (typeof bytes !== 'number') return bytes;
	const head = Uint8Array.from(atob(blob.slice(0, 16)), (char) => char.charCodeAt(0));
	if (!imageSignatureMatches(mime, head))
		return {
			why: `its bytes do not start as ${mime} does`,
			suggestion: "Use the image's own bytes, under its own type",
		};
	return { mimeType: mime, blob, bytes };
}

/** One image blob for `uri` within the bounds, or why not. */
export function assetContentOf(
	uri: string,
	read: { contents?: unknown } | null | undefined
): { mimeType: string; blob: string; bytes: number } | Refused {
	const contents = Array.isArray(read?.contents) ? (read.contents as unknown[]) : [];
	// Exactly one content, for this URI: a second is refused, never chosen between.
	const only = contents.length === 1 ? contents[0] : undefined;
	const content =
		typeof only === 'object' && only !== null && (only as { uri?: unknown }).uri === uri
			? (only as Record<string, unknown>)
			: undefined;
	if (typeof content?.blob !== 'string')
		return {
			why: 'its answer is not an image blob',
			suggestion: 'Have the instance answer resources/read with one base64 blob for this URI',
		};
	return imageOf(content.mimeType, content.blob);
}

/**
 * The asset reads of one instance, with its template list held for at most a minute (per transport, so a reconnect
 * reads it again). `read` assumes `mounted.ts`'s gates passed and `transport` is the ready one.
 */
export function createAssetReader(options: {
	instance: string;
	/** True only when this mount reaches its instance through `loam-host`'s hosted relay, which refuses asset reads. */
	relayed: boolean;
	now?: () => number;
}) {
	const { instance, relayed, now = Date.now } = options;
	let held: { transport: MountTransport; at: number; templates: RegExp[] } | undefined;
	/** The one template read in flight, which reads that start meanwhile on its transport share. */
	let pending: { transport: MountTransport; templates: Promise<RegExp[]> } | undefined;
	const refused = ({ why, suggestion }: Refused) =>
		kernelFailure(
			'VIEW_RESOURCE_UNAVAILABLE',
			`'${instance}' serves no such image: ${why}`,
			suggestion
		);

	function templatesOf(transport: MountTransport): Promise<RegExp[]> {
		const at = now();
		if (
			held?.transport === transport &&
			at - held.at >= 0 &&
			at - held.at < MOUNTED_ASSET_LIMITS.templateMs
		)
			return Promise.resolve(held.templates);
		if (pending?.transport === transport) return pending.templates;
		// Its own deadline, so one reader's ending does not abort the read the others share.
		const templates = (async () => {
			const signal = AbortSignal.timeout(MOUNTED_ASSET_LIMITS.ms);
			const listed = (await transport.listResourceTemplates?.(signal)) ?? [];
			const counted: RegExp[] = [];
			for (const { uriTemplate } of listed) {
				const pattern = assetTemplateOf(uriTemplate);
				if (pattern) counted.push(pattern);
				if (counted.length >= MOUNTED_ASSET_LIMITS.templates) break;
			}
			return counted;
		})();
		const mine = { transport, templates };
		pending = mine;
		// Held only while it is still the latest read, so an older answer never replaces a newer list.
		templates.then(
			(counted) => {
				if (pending !== mine) return;
				held = { transport, at, templates: counted };
				pending = undefined;
			},
			() => {
				if (pending === mine) pending = undefined;
			}
		);
		return templates;
	}

	return async function read(transport: MountTransport, uri: string): Promise<CommandResult> {
		if (!transport.listResourceTemplates || !transport.readResource)
			return refused({
				why: 'its lane reads no resource templates',
				suggestion: 'Open this app on the desktop or through a local relay to see its images',
			});
		const signal = AbortSignal.timeout(MOUNTED_ASSET_LIMITS.ms);
		try {
			if (!matchesAssetTemplate(uri, await raced(templatesOf(transport), signal)))
				return refused({
					why: 'no resource template it advertises matches this URI',
					suggestion:
						"Read an image by a template it lists in resources/templates/list, each id 1 to 128 of A-Z, a-z, 0-9, '.', '_', '~' or '-'",
				});
			const content = assetContentOf(uri, await transport.readResource(uri, signal));
			if ('why' in content) return refused(content);
			// The bytes stay in memory: the slot's broker hands them to the view alone, and never answers or journals them.
			return success({ instance, uri, ...content });
		} catch (cause) {
			if (relayed && (cause as { code?: unknown } | null)?.code === 'MOUNT_COMMAND_NOT_EXPOSED')
				return refused({
					why: 'the hosted relay does not carry an instance’s images yet',
					suggestion: 'Open this app on the desktop or through a local relay to see its images',
				});
			return refused({
				why: signal.aborted
					? 'it could not be read within 10 seconds'
					: 'its instance did not read it',
				suggestion: READ_AGAIN,
			});
		}
	};
}
