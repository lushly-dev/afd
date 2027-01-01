/**
 * @fileoverview A file that a mounted app's page asks Loam to save for the person: MCP Apps' `ui/download-file`, from its
 * draft (phase 5 specification, 9.3's amendment for #6471). The page's frame downloads nothing itself. It sends the bytes,
 * and Loam makes the file, once the person has pressed something in the page of an app they trust, or has said yes.
 *
 * What the page sends stays out of the journal, which keeps the app, the name, the type, the size and whether the person was
 * asked. In a chunk of its own, loaded with the first file.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { AppsRuntime } from '../apps-runtime.js';
import type { KernelCallFields } from '../context-fields.js';
import type { OverlayStore } from '../overlays/store.js';
import { ownerTitle } from '../owner-title.js';
import type { AppSummary, CallOptions } from '../types.js';
import { codeInXml } from './code-in-xml.js';
import { type NotSavedV1, PLAIN_BYTES, savedName } from './saved-name.js';

/** The other thing a page asks for as the person presses in it. */
export { openKeys } from './open-keys.js';

/** The largest file, in bytes: over nine minutes of stereo sound as a CD has it (the amendment says how it was measured). */
export const SAVE_BYTES = 100_000_000;
/** The largest file that is looked through for code, as an SVG and other XML are. */
export const SAVE_CHECKED_BYTES = 10_000_000;
/** How much of a file is read between two frames of the page, in characters: a multiple of four, for base64. */
const SLICE = 4 * 1024 * 1024;

/** What saving reads of the kernel. */
export interface PageSaveDeps {
	/** Whose `download` hands the file to the person's device, where this host has it. */
	apps: () => AppsRuntime;
	/** The kernel's `run`: Loam's question is opened as the person's own call, so it is Loam's and no app answers it. */
	run<T>(
		iface: 'palette',
		name: string,
		input: unknown,
		options: CallOptions,
		fields: KernelCallFields
	): Promise<CommandResult<T>>;
	/** Boot's own calls, which no person, app or agent reaches: the record of a save request is one. */
	runBoot(name: string, input: unknown): Promise<{ success: boolean }>;
	overlays: Pick<OverlayStore, 'whenClosed'>;
	summaries(): AppSummary[];
}

/** The page that asks. */
export interface SavingPageV1 {
	instance: string;
	/** Whether the page is still shown to the person it was opened for. */
	live(): boolean;
	/** Whether they can see it now: a document's page stays open behind another tab. */
	seen(): boolean;
	/** What ends with the page. */
	ends: Set<() => void>;
}

/** One app's saving: whether a file is on its way, and whether the person's last answer was no, with no press since. */
interface SavingV1 {
	busy: boolean;
	declined: boolean;
}
/** By kernel, then by app, so that another page of the app doesn't start anew. */
const SAVING = new WeakMap<object, Map<string, SavingV1>>();

/** A refusal, with the code that MCP Apps gives for one of `ui/download-file`. */
const refused = (message: string, suggestion: string, code = 'VIEW_CALL_REFUSED') => ({
	code,
	message,
	suggestion,
	details: { rpcCode: -32000 },
});
const notSaved = ({ why, suggestion }: NotSavedV1) => refused(why, suggestion);
const tooLarge = (most: number) =>
	refused(
		most === SAVE_BYTES || most === SAVE_CHECKED_BYTES
			? `The file is over ${most / 1_000_000} MB, the most Loam saves${most === SAVE_BYTES ? '' : ' of this kind'}`
			: `The file is over ${most / (1024 * 1024)} MiB, the most Loam saves on the desktop`,
		'Save a smaller file, or save it in parts',
		'INPUT_TOO_LARGE'
	);
const closing = () =>
	refused(
		'This page is closing, so nothing was saved',
		'Open it again, then save the file',
		'VIEW_RESOURCE_UNAVAILABLE'
	);

const unseen = () =>
	refused(
		'Loam saves a file only for a page that the person can see',
		'Keep the file, and save it when the page is shown again'
	);
const unreadable = () =>
	refused(
		'The file could not be read, since its blob is not base64',
		'Send the bytes as base64, padded with = and with no spaces or line breaks'
	);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** `12 KB`, as a person reads it, and never broken over two lines. */
export function sizeWords(bytes: number): string {
	const [unit, per] =
		bytes < 1_000 ? ['bytes', 1] : bytes < 999_500 ? ['KB', 1_000] : ['MB', 1_000_000];
	const size = bytes / per;
	return `${size < 10 ? Math.round(size * 10) / 10 : Math.round(size)}\u00a0${bytes === 1 ? 'byte' : unit}`;
}

/** The one file in `params`: `{ contents: [{ type: 'resource', resource: { uri, mimeType, text or blob } }] }`. */
function fileIn(params: unknown): { name: string; mimeType: string; text?: string; blob?: string } {
	const contents = isRecord(params) ? params.contents : undefined;
	const [item] = Array.isArray(contents) ? contents : [];
	if (isRecord(item) && item.type === 'resource_link')
		throw refused(
			'Loam fetches nothing for a page, and this file is a link',
			'Read what it links to, then send that as text or as base64 in blob'
		);
	const { uri, mimeType, text, blob } =
		isRecord(item) && isRecord(item.resource) ? item.resource : ({} as Record<string, unknown>);
	const type =
		mimeType === undefined
			? typeof text === 'string'
				? 'text/plain'
				: PLAIN_BYTES
			: String(mimeType).split(';', 1)[0]?.trim().toLowerCase();
	if (
		(contents as unknown[] | undefined)?.length !== 1 ||
		typeof uri !== 'string' ||
		uri.length > 2_048 ||
		(typeof text === 'string') === (typeof blob === 'string') ||
		!type ||
		type.length > 127 ||
		!/^[\w.+-]+\/[\w.+-]+$/.test(type)
	)
		throw refused(
			'Loam saves one file at a time, with its name, its type and what it holds',
			'Pass contents: [{ type: "resource", resource: { uri, mimeType, text } }], or blob with base64 in place of text'
		);
	const named = savedName(uri, type);
	if ('why' in named) throw notSaved(named);
	return {
		name: named.name,
		mimeType: type,
		...(typeof text === 'string' ? { text } : { blob: blob as string }),
	};
}

/** The bytes that `base64` holds, or undefined for text that is something else. */
function bytesOf(base64: string): Uint8Array<ArrayBuffer> | undefined {
	try {
		// The browser's own, where it has it: many times as fast.
		const { fromBase64 } = Uint8Array as { fromBase64?(text: string): Uint8Array<ArrayBuffer> };
		if (fromBase64) return fromBase64.call(Uint8Array, base64);
		const raw = atob(base64);
		const bytes = new Uint8Array(raw.length);
		for (let at = 0; at < raw.length; at++) bytes[at] = raw.charCodeAt(at);
		return bytes;
	} catch {
		return undefined;
	}
}

/** The endings that every browser opens by their type, as XML or as plain text, whatever the file begins with. */
const BY_TYPE = /\.(svg|mml|xml|rdf|txt|csv|css|ics|vcf|vtt|rtf)$/i;
/** Text whose own rules let it begin with a tag, so it is not looked through. */
const MARKDOWN = /\.(md|markdown)$/i;
/**
 * What makes a file a page in a browser that doesn't know its ending, by the web's own rule (MIME Sniffing, 7.1). Firefox
 * does so for a file on the computer, also for endings Loam knows, as `.gltf` and `.mov`.
 */
const PAGE =
	/^<(!--|(!doctype html|html|head|script|iframe|h1|div|font|table|a|style|title|b|body|br|p)[\t\n\f\r >])/i;
/**
 * The `<` of a tag, which has a name after it: `<<` and `< a` begin none, nor does a byte that starts no letter in UTF-8. In
 * UTF-16 an empty byte comes first, unless it comes before the `<`.
 */
const TAG = /^<([A-Za-z_:!?/\xc2-\xf4]|\0(?!\0\0))/;
/** What may come before that: white space, a byte order mark, and the empty half of either in UTF-16. */
const BEFORE = new Set([0, 0x09, 0x0a, 0x0c, 0x0d, 0x20, 0xef, 0xbb, 0xbf, 0xfe, 0xff]);

/** How a file that begins with `<` at `start`, if it does, is taken by a browser that doesn't know its ending. */
async function beginsAs(file: Blob, start: number): Promise<'page' | 'data' | undefined> {
	const from = Math.max(0, start - 2);
	const head = String.fromCharCode(
		...new Uint8Array(await file.slice(from, start + 20).arrayBuffer())
	);
	// Two empty bytes are no text: a film may begin with the size of its first part, `00 00 00 3c`.
	if (start > 1 && head.startsWith('\0\0')) return undefined;
	const said = head.slice(start - from);
	if (!(head[start - from - 1] === '\0' ? said.startsWith('<') : TAG.test(said))) return undefined;
	return PAGE.test(said) ? 'page' : 'data';
}

/** How a file is looked through before it is saved: as a drawing, as other XML, or by what it begins with. */
function lookOf(name: string, mimeType: string): 'drawing' | 'data' | undefined {
	if (/\.(svg|mml)$/i.test(name) || /svg|mathml/.test(mimeType)) return 'drawing';
	return /\.(xml|rss|atom|rdf)$/i.test(name) || /[/+]xml$/.test(mimeType) ? 'data' : undefined;
}

/**
 * The file itself, read in slices, so that the shell draws between two of them. Its type is always plain bytes, so no browser
 * shows it in Loam's own page in place of saving it.
 */
async function bytesIn(
	{ name, mimeType, text, blob = '' }: ReturnType<typeof fileIn>,
	live: () => boolean,
	limit: number
): Promise<Blob> {
	let look = lookOf(name, mimeType);
	const most = look ? Math.min(SAVE_CHECKED_BYTES, limit) : limit;
	if (blob.length % 4 > 0) throw unreadable();
	// Before anything is read: base64 says its size, and text is never shorter in bytes.
	const least =
		text?.length ?? (blob.length / 4) * 3 - (/=*$/.exec(blob.slice(-2))?.[0].length ?? 0);
	if (least > most) throw tooLarge(most);
	const held = text ?? blob;
	const parts: Uint8Array<ArrayBuffer>[] = [];
	let size = 0;
	/** Where the file begins to say something. */
	let start = -1;
	for (let at = 0; at < held.length; ) {
		if (at > 0) await new Promise((resolve) => setTimeout(resolve));
		if (!live()) throw closing();
		let end = at + SLICE;
		// Not between the two halves of a character.
		if (text !== undefined && /[\ud800-\udbff]/.test(held[end - 1] ?? '')) end++;
		const slice = held.slice(at, end);
		at = end;
		const read =
			text === undefined
				? /\s/.test(slice)
					? undefined
					: bytesOf(slice)
				: (new TextEncoder().encode(slice) as Uint8Array<ArrayBuffer>);
		// Every slice of base64 but the last is whole, so the `=` of its end is never in the middle.
		if (!read || (text === undefined && at < held.length && read.length !== (SLICE / 4) * 3))
			throw unreadable();
		if (start < 0) {
			const begins = read.findIndex((byte) => !BEFORE.has(byte));
			if (begins >= 0) start = size + begins;
		}
		size += read.length;
		if (size > most) throw tooLarge(most);
		parts.push(read);
	}
	const file = new Blob(parts, { type: PLAIN_BYTES });
	if (start >= 0 && !BY_TYPE.test(name) && !MARKDOWN.test(name)) {
		const begins = await beginsAs(file, start);
		if (begins === 'page')
			throw refused(
				`Loam does not save “${name}”, since it begins as a page does, and a browser may open it as one`,
				'Begin an XML file with <?xml version="1.0"?>, or put the file in a zip file and save that'
			);
		look ??= begins;
		if (look && size > SAVE_CHECKED_BYTES) throw tooLarge(SAVE_CHECKED_BYTES);
	}
	if (look) {
		let read = text;
		try {
			read ??= new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
		} catch {}
		const found = read === undefined ? 'unread' : codeInXml(read, look === 'drawing');
		if (found === 'code')
			throw refused(
				`Loam does not save “${name}”, since it holds code or a page that a browser would run`,
				'Leave out scripts, event attributes, entities, embedded pages as in foreignObject, and links that are code'
			);
		if (found)
			throw refused(
				`Loam does not save “${name}”, since it is not XML that Loam can read, so it may hold code`,
				'Save it as well-formed XML in UTF-8, with &#160; in place of a name such as &nbsp;, or put it in a zip file'
			);
	}
	return file;
}

/** Ask the person in Loam's own question, which names the app, the file and its size, and goes with its page. */
async function saysYes(
	deps: PageSaveDeps,
	{ instance, live, ends }: Omit<SavingPageV1, 'seen'>,
	name: string,
	bytes: number
): Promise<boolean> {
	const opened = await deps.run<{ overlayId: string }>(
		'palette',
		'modal-open',
		{
			title: 'Save this file?',
			// Between marks that keep a name written from right to left from moving the words around it.
			body: `${ownerTitle(deps.summaries(), instance)} wants to save \u2068${name}\u2069 (${sizeWords(bytes)}) on this device.`,
			// With two actions, focus starts on Cancel: a person who is typing says yes to nothing.
			actions: [
				{ id: 'cancel', label: 'Cancel' },
				{ id: 'save', label: 'Save', tone: 'primary' },
			],
		},
		{},
		{}
	);
	const overlayId = opened.data?.overlayId;
	const closed = overlayId === undefined ? undefined : deps.overlays.whenClosed(overlayId);
	if (!closed)
		throw refused(
			'Loam could not ask the person, since another question is open',
			'Save the file again when it is closed',
			'RATE_LIMITED'
		);
	const withdraw = () =>
		void deps.run('palette', 'overlay-dismiss', { overlayId }, {}, {}).catch(() => {});
	ends.add(withdraw);
	// The page may have closed while the question opened.
	if (!live()) withdraw();
	const [{ result }, byPerson] = await Promise.all([closed.settled, closed.byPerson]);
	ends.delete(withdraw);
	if (!live()) throw closing();
	return result === 'save' && byPerson;
}

/**
 * Save the file a page sent, and answer `{}` as MCP Apps has it. `pressed` says that the person pressed something in that very
 * page a moment ago, on the word of Loam's own frame around it, which no page can give (`sandbox/proxy.js`).
 *
 * @throws a refusal the page is told, with why and what to do
 */
export async function savePage(
	deps: PageSaveDeps,
	{ instance, live, seen, ends }: SavingPageV1,
	params: unknown,
	pressed: boolean
): Promise<Record<string, never>> {
	const apps = SAVING.get(deps.overlays) ?? new Map<string, SavingV1>();
	SAVING.set(deps.overlays, apps);
	const app = apps.get(instance) ?? { busy: false, declined: false };
	apps.set(instance, app);
	const here = () => {
		if (!live()) throw closing();
		if (!seen()) throw unseen();
	};
	here();
	if (app.busy)
		throw refused(
			'Loam is still busy with the last file from this app',
			'Wait for its answer, then save the next one',
			'RATE_LIMITED'
		);
	if (pressed) app.declined = false;
	if (app.declined)
		throw refused(
			'The person said no to the last file from this app, and has pressed nothing in it since',
			'Offer a button, and save the file when they press it',
			'RATE_LIMITED'
		);
	app.busy = true;
	try {
		const given = fileIn(params);
		const download = deps.apps().download;
		if (!download) throw closing();
		const desktop = typeof download !== 'function';
		const file = await bytesIn(given, live, desktop ? download.maxBytes : SAVE_BYTES);
		const { name, mimeType } = given;
		// Read now, so that an app the owner stopped trusting a moment ago asks.
		const asked = !(pressed && deps.apps().trusted?.(instance) === true);
		const recheck = () => {
			here();
			if (desktop && download.hidden()) throw unseen();
			const app = deps.summaries().find((each) => each.instance === instance);
			if (!app?.available || app.state !== 'ready' || (!asked && !deps.apps().trusted?.(instance)))
				throw refused(
					'The app is no longer available or trusted here',
					'Open the app and try again'
				);
		};
		if (desktop) recheck();
		else here();
		if (asked && !(await saysYes(deps, { instance, live, ends }, name, file.size))) {
			app.declined = true;
			throw refused(
				'The person did not save the file',
				'Leave it, and save it when they press for it again'
			);
		}
		if (desktop && asked) recheck();
		// Record the request before handing it to the host. The person can still cancel there.
		const kept = await deps.runBoot('page-save-settle', {
			instance,
			name,
			mimeType,
			bytes: file.size,
			asked,
		});
		if (!kept.success)
			throw refused('Loam could not record the file, so it was not saved', 'Try again in a moment');
		if (!desktop) {
			await download(name, file);
			return {};
		}
		const result = await download.save(name, file, instance, recheck);
		if (!result.success)
			throw refused(
				result.error?.message ?? 'Loam could not save the file',
				result.error?.suggestion ?? 'Try saving the file again'
			);
		if (!result.data?.saved) {
			app.declined = true;
			throw refused('The person did not save the file', 'Wait until they ask to save it again');
		}
		return {};
	} finally {
		app.busy = false;
	}
}
