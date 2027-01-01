/**
 * #6471 (phase 5 specification, 9.3's amendment): a mounted app's page saves a file for the person. The first half speaks to
 * `savePage` alone, with a host of this file's. The second opens the slot in a whole kernel and speaks as the page does,
 * through the slot's broker. The Chromium half, from inside the page, is `web/test/browser/apps/page-saves.test.ts`.
 */

import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountedMailfix } from '../../scenarios/mailfix-mount.js';
import { P4_PROJECTS, p5Base, type SeededKernel } from '../../scenarios/seeds.js';
import { replayKernel } from '../testing.js';
import type { KernelEvent, KernelPorts, ModelKeysV1, MountedUiSlotV1 } from '../types.js';
import {
	type PageSaveDeps,
	SAVE_BYTES,
	SAVE_CHECKED_BYTES,
	savePage,
	sizeWords,
} from './page-save.js';

const file = (uri: string, mimeType: string, held: { text?: string; blob?: string }) => ({
	contents: [{ type: 'resource', resource: { uri, mimeType, ...held } }],
});
const PNG = file('file:///icon.png', 'image/png', { blob: btoa('\x89PNG\r\n\x1a\n and more') });
const svg = (inside: string, attributes = '') =>
	`<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${inside}</svg>`;

/** A host for `savePage`: what it saved, recorded and asked, and the answer the person gives. */
function host(options: { trusted?: boolean; answer?: 'save' | 'cancel' | 'agent' } = {}) {
	const saved: Array<{ name: string; file: Blob }> = [];
	const recorded: unknown[] = [];
	const asked: Array<{ title: string; body: string }> = [];
	let answer: ((result: string, byPerson: boolean) => void) | undefined;
	const page = {
		instance: 'pixels',
		shown: true,
		insight: true,
		live: () => page.shown,
		seen: () => page.insight,
		ends: new Set<() => void>(),
	};
	const deps = {
		apps: () => ({
			trusted: () => options.trusted === true,
			download: async (name: string, file: Blob) => void saved.push({ name, file }),
		}),
		run: vi.fn(async (_iface: string, name: string, input: never) => {
			if (name === 'overlay-dismiss') answer?.('cancel', false);
			else asked.push(input);
			return { success: true, data: { overlayId: 'ovl_1' } };
		}),
		runBoot: vi.fn(async (name: string, input: unknown) => {
			recorded.push({ name, input });
			return { success: true };
		}),
		overlays: {
			whenClosed: () => {
				const closed = new Promise<[string, boolean]>((resolve) => {
					answer = (result, byPerson) => resolve([result, byPerson]);
				});
				if (options.answer === 'agent') answer?.('save', false);
				else if (options.answer) answer?.(options.answer, true);
				return {
					settled: closed.then(([result]) => ({ result })),
					byPerson: closed.then(([, byPerson]) => byPerson),
				};
			},
		},
		summaries: () => [{ instance: 'pixels', title: 'Pixel Studio' }],
	} as unknown as PageSaveDeps;
	return {
		saved,
		recorded,
		asked,
		page,
		deps,
		answer: (result: string) => answer?.(result, true),
		save: (params: unknown, pressed = false) => savePage(deps, page, params, pressed),
	};
}
const nothing = (made: ReturnType<typeof host>) => {
	expect(made.saved).toEqual([]);
	expect(made.recorded).toEqual([]);
};

describe('#6471: a page saves a file', () => {
	it('saves at once for a press in a trusted app’s page, and records all but the bytes', async () => {
		const made = host({ trusted: true });
		expect(await made.save(PNG, true)).toEqual({});
		expect(made.asked).toEqual([]);
		expect(made.saved.map(({ name }) => name)).toEqual(['icon.png']);
		const kept = new Uint8Array((await made.saved[0]?.file.arrayBuffer()) as ArrayBuffer);
		expect(String.fromCharCode(...kept)).toBe('\x89PNG\r\n\x1a\n and more');
		// Never a type that a browser would show in Loam's own page.
		expect(made.saved[0]?.file.type).toBe('application/octet-stream');
		expect(made.recorded).toEqual([
			{
				name: 'page-save-settle',
				input: {
					instance: 'pixels',
					name: 'icon.png',
					mimeType: 'image/png',
					bytes: 17,
					asked: false,
				},
			},
		]);
	});

	it('asks without a press, and for an app that is not trusted, naming the app, the file and its size', async () => {
		for (const [trusted, pressed] of [
			[true, false],
			[false, true],
			[false, false],
		] as const) {
			const made = host({ trusted, answer: 'save' });
			expect(await made.save(PNG, pressed)).toEqual({});
			expect(made.asked).toMatchObject([
				{
					title: 'Save this file?',
					body: 'Pixel Studio wants to save \u2068icon.png\u2069 (17\u00a0bytes) on this device.',
					actions: [{ id: 'cancel' }, { id: 'save' }],
				},
			]);
			expect(made.saved).toHaveLength(1);
			expect(made.recorded).toMatchObject([{ input: { asked: true } }]);
		}
	});

	it('saves nothing on Cancel, and then asks for no page of the app until the person presses something in it', async () => {
		const made = host({ answer: 'cancel' });
		await expect(made.save(PNG)).rejects.toEqual({
			code: 'VIEW_CALL_REFUSED',
			message: 'The person did not save the file',
			suggestion: 'Leave it, and save it when they press for it again',
			details: { rpcCode: -32000 },
		});
		const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
		for (const page of [made.page, { ...made.page, ends: new Set<() => void>() }])
			await expect(savePage(made.deps, page, PNG, false)).rejects.toMatchObject({
				code: 'RATE_LIMITED',
				suggestion: 'Offer a button, and save the file when they press it',
			});
		time.mockRestore();
		expect(made.asked).toHaveLength(1);
		// Their press says that they want it after all, and a no to that is a no again.
		await expect(made.save(PNG, true)).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });
		expect(made.asked).toHaveLength(2);
		// One that is out of sight has no press to give.
		made.page.insight = false;
		await expect(made.save(PNG, true)).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });
		made.page.insight = true;
		await expect(made.save(PNG)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		expect(made.asked).toHaveLength(2);
		nothing(made);
	});

	it('goes on asking after a yes, and after a press that needed no question', async () => {
		const made = host({ answer: 'save' });
		await made.save(PNG);
		await made.save(PNG);
		expect(made.asked).toHaveLength(2);
	});

	it('neither saves nor asks for a page that the person cannot see', async () => {
		for (const trusted of [true, false]) {
			const made = host({ trusted, answer: 'save' });
			made.page.insight = false;
			const unseen = {
				code: 'VIEW_CALL_REFUSED',
				message: 'Loam saves a file only for a page that the person can see',
				suggestion: 'Keep the file, and save it when the page is shown again',
			};
			for (const pressed of [true, false])
				await expect(made.save(PNG, pressed)).rejects.toMatchObject(unseen);
			// Nor one whose tab they left while the file was read.
			made.page.insight = true;
			const reading = made.save(PNG, true);
			made.page.insight = false;
			await expect(reading).rejects.toMatchObject(unseen);
			expect(made.asked).toEqual([]);
			nothing(made);
		}
	});

	it('takes no answer but the person’s own', async () => {
		const made = host({ answer: 'agent' });
		await expect(made.save(PNG)).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });
		nothing(made);
	});

	it('asks one question at a time for an app, whichever of its pages asks', async () => {
		const made = host();
		const first = made.save(PNG);
		await vi.waitFor(() => expect(made.asked).toHaveLength(1));
		const other = { ...made.page, ends: new Set<() => void>() };
		for (const page of [made.page, other])
			await expect(savePage(made.deps, page, PNG, true)).rejects.toMatchObject({
				code: 'RATE_LIMITED',
				message: 'Loam is still busy with the last file from this app',
			});
		expect(made.asked).toHaveLength(1);
		made.answer('save');
		await first;
		expect(made.saved).toHaveLength(1);
	});

	it('refuses while Loam has another question open', async () => {
		const made = host();
		made.deps.run = async () => ({ success: false }) as never;
		await expect(made.save(PNG)).rejects.toMatchObject({
			code: 'RATE_LIMITED',
			message: 'Loam could not ask the person, since another question is open',
		});
		nothing(made);
	});

	it('refuses a page that is closing, and takes its question away with it', async () => {
		const closing = {
			code: 'VIEW_RESOURCE_UNAVAILABLE',
			message: 'This page is closing, so nothing was saved',
		};
		const made = host();
		const waiting = made.save(PNG);
		await vi.waitFor(() => expect(made.page.ends.size).toBe(1));
		made.page.shown = false;
		for (const end of made.page.ends) end();
		await expect(waiting).rejects.toMatchObject(closing);
		await expect(made.save(PNG, true)).rejects.toMatchObject(closing);
		nothing(made);

		// It closed while the question was being opened, when it had nothing yet to take away.
		const early = host();
		const open = early.deps.run;
		early.deps.run = (async (...call: Parameters<typeof open>) => {
			early.page.shown = false;
			return open(...call);
		}) as typeof open;
		await expect(early.save(PNG)).rejects.toMatchObject(closing);
		expect(early.asked).toHaveLength(1);
		nothing(early);

		// A yes that came as it closed is no yes any more.
		const late = host();
		const last = late.save(PNG);
		await vi.waitFor(() => expect(late.page.ends.size).toBe(1));
		late.answer('save');
		late.page.shown = false;
		await expect(last).rejects.toMatchObject(closing);
		nothing(late);
	});

	it('stops reading a long file once its page closes', async () => {
		const made = host({ trusted: true });
		const encode = vi.spyOn(TextEncoder.prototype, 'encode');
		const reading = made.save(file('a.txt', 'text/plain', { text: 'x'.repeat(40_000_000) }), true);
		made.page.shown = false;
		await expect(reading).rejects.toMatchObject({ code: 'VIEW_RESOURCE_UNAVAILABLE' });
		expect(encode.mock.calls.filter(([text]) => (text?.length ?? 0) > 1_000)).toHaveLength(1);
		encode.mockRestore();
		nothing(made);
	});

	it('keeps nothing of a question that was answered', async () => {
		const made = host({ answer: 'save' });
		await made.save(PNG);
		expect(made.page.ends.size).toBe(0);
	});

	it('refuses a link, more than one file, and what is no file', async () => {
		const made = host({ trusted: true });
		await expect(
			made.save({ contents: [{ type: 'resource_link', uri: 'https://example.com/a.png' }] }, true)
		).rejects.toMatchObject({
			message: 'Loam fetches nothing for a page, and this file is a link',
			suggestion: 'Read what it links to, then send that as text or as base64 in blob',
		});
		const [item] = PNG.contents;
		for (const params of [
			undefined,
			null,
			7,
			{},
			{ contents: [] },
			{ contents: 'x' },
			{ contents: [null] },
			{ contents: [item, item] },
			{ contents: [{ type: 'text', text: 'x' }] },
			file('a.png', 'image/png', {}),
			file('a.png', 'image/png', { text: 'x', blob: 'eA==' }),
			file('a.png', 'not a type', { text: 'x' }),
			file('x'.repeat(3_000), 'image/png', { text: 'x' }),
			file(7 as never, 'image/png', { text: 'x' }),
		])
			await expect(made.save(params, true), JSON.stringify(params)).rejects.toMatchObject({
				message: 'Loam saves one file at a time, with its name, its type and what it holds',
			});
		nothing(made);
	});

	it('refuses a program, and bytes that are not base64', async () => {
		const made = host({ trusted: true });
		await expect(
			made.save(file('setup.exe', 'application/octet-stream', { blob: 'TVo=' }), true)
		).rejects.toMatchObject({
			message:
				'Loam does not save “setup.exe”, since a computer runs such a file when it is opened',
		});
		const slice = 'A'.repeat(4 * 1024 * 1024);
		for (const blob of [
			'not base64!!',
			'A',
			'AAA',
			'AA=A',
			'A===',
			'AA-_',
			// The same for a short file and a long one: no line breaks, and all of its length.
			'AAAA\r\nAA==',
			'AAAA\nAA=',
			`${slice}AAAA\nAA=`,
			'AAAA\n\n\n\nAA==',
			`${slice}AAAA    `,
			`\nAAA${slice}`,
			`${slice.slice(1)}=AAAA`,
			`${slice}AAAAA`,
		])
			await expect(
				made.save(file('a.png', 'image/png', { blob }), true),
				`${blob.slice(0, 12)} ${blob.length}`
			).rejects.toMatchObject({
				message: 'The file could not be read, since its blob is not base64',
				suggestion: 'Send the bytes as base64, padded with = and with no spaces or line breaks',
			});
		nothing(made);
	});

	it('takes a file at the limit whole, and refuses one byte more before it reads any', async () => {
		const made = host({ trusted: true });
		const most = 'AAAA'.repeat(Math.floor(SAVE_BYTES / 3));
		// 100,000,000 is one over a multiple of three.
		expect(await made.save(file('a.wav', 'audio/wav', { blob: `${most}AA==` }), true)).toEqual({});
		expect(made.saved[0]?.file.size).toBe(SAVE_BYTES);
		const over = {
			message: 'The file is over 100 MB, the most Loam saves',
			code: 'INPUT_TOO_LARGE',
		};
		const encode = vi.spyOn(TextEncoder.prototype, 'encode');
		const blobs = vi.spyOn(globalThis, 'Blob');
		const read = () =>
			encode.mock.calls.reduce((sum, [text]) => sum + (text?.length ?? 0), 0) +
			blobs.mock.calls.length;
		const sent = {
			wav: file('a.wav', 'audio/wav', { blob: `${most}AAA=` }),
			text: file('a.txt', 'text/plain', { text: 'x'.repeat(SAVE_BYTES + 1) }),
		};
		for (const params of Object.values(sent)) {
			const before = read();
			await expect(made.save(params, true)).rejects.toMatchObject(over);
			// The name is measured, and nothing of the file is.
			expect(read() - before).toBeLessThan(1_000);
		}
		await expect(
			made.save(file('a.svg', 'image/svg+xml', { text: ' '.repeat(SAVE_CHECKED_BYTES + 1) }), true)
		).rejects.toMatchObject({
			message: 'The file is over 10 MB, the most Loam saves of this kind',
		});
		// Text says its size in characters. This one is three times as large in bytes, and is read no further than the limit.
		const before = read();
		await expect(
			made.save(file('a.txt', 'text/plain', { text: '漢'.repeat(90_000_000) }), true)
		).rejects.toMatchObject(over);
		expect(read() - before).toBeLessThan(SAVE_BYTES / 3 + 5_000_000);
		expect(blobs).not.toHaveBeenCalled();
		blobs.mockRestore();
		encode.mockRestore();
		expect(made.saved).toHaveLength(1);
	}, 60_000);

	it('saves long text whole, with no character cut in two', async () => {
		const made = host({ trusted: true });
		// Each is two units of text, and the first slice would end between them.
		const text = `x${'😀'.repeat(3_000_000)}`;
		await made.save(file('a.txt', 'text/plain', { text }), true);
		expect((await made.saved[0]?.file.text()) === text).toBe(true);
	});

	it('saves an SVG that only draws, and none that holds code, as text or as bytes', async () => {
		const made = host({ trusted: true });
		const plain = svg('<path d="M0 0h8v8z"/>', 'viewBox="0 0 8 8"');
		expect(await made.save(file('a.svg', 'image/svg+xml', { text: plain }), true)).toEqual({});
		expect(await made.save(file('a.svg', 'image/svg+xml', { blob: btoa(plain) }), true)).toEqual(
			{}
		);
		const code = svg('<script>alert(1)</script>');
		for (const held of [{ text: code }, { blob: btoa(code) }])
			await expect(made.save(file('a.svg', 'image/svg+xml', held), true)).rejects.toMatchObject({
				message:
					'Loam does not save “a.svg”, since it holds code or a page that a browser would run',
			});
		const utf16 = String.fromCharCode(
			...[...`\ufeff${code}`].flatMap((char) => [char.charCodeAt(0) & 255, char.charCodeAt(0) >> 8])
		);
		for (const held of [
			{ blob: btoa(utf16) },
			// `é` as one byte: a browser would stop at it, and Loam can't tell what it was.
			{ blob: btoa(svg('<text>caf\xe9</text>')) },
			{ text: `<?xml version="1.0" encoding="utf-7"?>${plain}` },
		])
			await expect(made.save(file('a.svg', 'image/svg+xml', held), true)).rejects.toMatchObject({
				message:
					'Loam does not save “a.svg”, since it is not XML that Loam can read, so it may hold code',
				suggestion:
					'Save it as well-formed XML in UTF-8, with &#160; in place of a name such as &nbsp;, or put it in a zip file',
			});
		expect(made.saved).toHaveLength(2);
	});

	it('looks through each kind of XML, by its name or its type, and through nothing else', async () => {
		const made = host({ trusted: true, answer: 'save' });
		const code = svg('<script>alert(1)</script>');
		for (const [name, type] of [
			['a.svg', 'application/octet-stream'],
			['a.svg', 'text/xml'],
			['a.xml', 'text/plain'],
			['a.rss', 'application/octet-stream'],
			['a.atom', 'application/octet-stream'],
			['a.rdf', 'application/octet-stream'],
			['a.mml', 'application/octet-stream'],
			['A.XML', 'application/octet-stream'],
			['a.gpx', 'application/xml'],
			['a.gpx', 'application/gpx+xml'],
			['a', 'application/xml'],
		] as const)
			await expect(
				made.save(file(name, type, { text: code }), true),
				`${name} ${type}`
			).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });
		nothing(made);
		// In a drawing's own ending no word of a page is just a word; in other XML it is, with no namespace of the web.
		const bare = '<x><script>a word</script></x>';
		for (const name of ['a.svg', 'a.mml'])
			await expect(
				made.save(file(name, 'application/octet-stream', { text: bare }), true),
				name
			).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });
		for (const name of ['a.xml', 'a.gpx'])
			expect(await made.save(file(name, 'application/xml', { text: bare }), true)).toEqual({});
		expect(await made.save(file('a.md', 'text/markdown', { text: '<script>' }), true)).toEqual({});
		expect(made.saved).toHaveLength(3);
	});

	it('looks through a file that begins with a tag, whatever its ending and its type', async () => {
		const made = host({ trusted: true });
		const code = '<a:x xmlns:a="http://www.w3.org/1999/xhtml"><a:script>1</a:script></a:x>';
		const bytes = (text: string) => ({ blob: Buffer.from(text, 'latin1').toString('base64') });
		const wide = (text: string) => Buffer.from(`\ufeff${text}`, 'utf16le');
		const refusal = async (name: string, held: object, type = 'application/octet-stream') =>
			made.save(file(name, type, held), true).then(
				() => 'saved',
				({ message }: { message: string }) =>
					/not XML/.test(message)
						? 'unread'
						: /begins as a page/.test(message)
							? 'page'
							: /holds code/.test(message)
								? 'code'
								: message
			);
		for (const name of ['a.xsd', 'a.kml', 'a.opml', 'a.zzz', 'a.gltf', 'a.mov', 'a.tsv'])
			for (const held of [
				{ text: code },
				{ text: `\ufeff \r\n\t${code}` },
				bytes(`\xef\xbb\xbf\n${code}`),
				bytes(`<?xml version="1.0"?>${code}`),
			])
				expect(await refusal(name, held), name).toBe('code');
		expect(await refusal('a.xsd', { text: code }, 'text/plain')).toBe('code');
		// A name of any letters. In UTF-16 the first byte of `가` is empty, one way round or the other.
		const other = code.replace(/\ba:/g, '가:').replace(':a=', ':가=');
		expect(await refusal('a.xsd', { text: other })).toBe('code');
		// Loam reads no UTF-16, and a browser does.
		for (const held of [
			wide(code),
			wide(` \n${code}`),
			wide(code).swap16(),
			wide(other),
			wide(other).swap16(),
		])
			expect(await refusal('a.xsd', { blob: held.toString('base64') })).toBe('unread');
		expect(
			await refusal('a.xsd', { blob: wide(code).subarray(2).swap16().toString('base64') })
		).toBe('unread');
		expect(await refusal('a.log', { text: '<info> 1 < 2' })).toBe('unread');

		// Firefox takes these for pages, where a script needs no namespace.
		for (const start of [
			'<!--a-->',
			'<script>',
			' <P class="a">',
			'\n<!DOCTYPE HTML>',
			'<a\thref="b">',
		])
			for (const name of ['a.zzz', 'a.gpx', 'a.rss', 'a.gltf'])
				expect(await refusal(name, { text: `${start}1` }), `${name} ${start}`).toBe('page');
		expect(await refusal('a.gpx', { text: '<!--a--><gpx/>' }, 'application/gpx+xml')).toBe('page');
		nothing(made);

		for (const [name, held] of [
			// Every browser opens these as text or, by their type, as XML.
			...'txt csv css ics vcf vtt rtf md markdown'
				.split(' ')
				.map((ending) => [`a.${ending}`, { text: code }] as const),
			['a.xml', { text: '<!-- a --><p>1</p>' }],
			['a.svg', { text: `<!-- a -->${svg('')}` }],
			['a.xsd', { text: '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"/>' }],
			['a.opml', { text: '<?xml version="1.0"?><opml><head/><body/></opml>' }],
			['a.log', { text: 'a <script>' }],
			['a.log', { text: ' \n' }],
			['a.log', { text: '' }],
			// A film whose first part has 60 bytes: `<` is its size.
			['a.mov', bytes('\0\0\0<ftypqt  \xff')],
			['a.bin', bytes('\0\0\0<script>')],
			// What no tag begins: another kind of text, and bytes that happen to start so.
			['a.adoc', { text: '<<<\n' }],
			['a.yaml', { text: '<<: *a' }],
			['a.diff', { text: '< a <script>' }],
			['a.log', { text: '<' }],
			['a.qm', bytes('<\xb8\x64\x18\xca\xef')],
			['a.bin', bytes('<\0\0\0a\0\0\0')],
		] as const)
			expect(await refusal(name, held), `${name} ${JSON.stringify(held)}`).toBe('saved');
	});

	it('finds the start of a file after any amount of white space, and holds it to the smaller limit', async () => {
		const made = host({ trusted: true });
		const save = (text: string) => made.save(file('a.zzz', 'text/plain', { text }), true);
		// Past the first slice, and with the tag's own name in the next one.
		const slice = 4 * 1024 * 1024;
		for (const spaces of [slice, slice + 9, slice - 1, slice - 3])
			await expect(save(`${' '.repeat(spaces)}<script>1</script>`)).rejects.toMatchObject({
				message:
					'Loam does not save “a.zzz”, since it begins as a page does, and a browser may open it as one',
			});
		await expect(save(`<x>${'a'.repeat(SAVE_CHECKED_BYTES)}</x>`)).rejects.toMatchObject({
			message: 'The file is over 10 MB, the most Loam saves of this kind',
			code: 'INPUT_TOO_LARGE',
		});
		nothing(made);
		expect(await save('a'.repeat(SAVE_CHECKED_BYTES + 1))).toEqual({});
	}, 30_000);

	it('saves nothing that it could not record', async () => {
		const made = host({ trusted: true });
		made.deps.runBoot = async () => ({ success: false });
		await expect(made.save(PNG, true)).rejects.toMatchObject({
			message: 'Loam could not record the file, so it was not saved',
		});
		expect(made.saved).toEqual([]);
	});

	it('says a size as a person reads it', () => {
		expect(
			[1, 17, 999, 1_000, 1_250, 12_345, 999_499, 999_500, 52_900_000].map((bytes) =>
				sizeWords(bytes).replace('\u00a0', ' ')
			)
		).toEqual([
			'1 byte',
			'17 bytes',
			'999 bytes',
			'1 KB',
			'1.3 KB',
			'12 KB',
			'999 KB',
			'1 MB',
			'53 MB',
		]);
	});
});

describe('#6471: a page saves a file through the whole kernel', () => {
	let seeded: SeededKernel | undefined;
	afterEach(async () => {
		await seeded?.dispose();
		seeded = undefined;
	});

	async function opened(saves: boolean | KernelPorts['download'] = true, keeps = false) {
		const saved: string[] = [];
		seeded = await p5Base({
			provider: false,
			mailfix: mountedMailfix({
				resources: {
					list: [{ uri: 'ui://mailfix/canvas', mimeType: 'text/html' }],
					read: async (uri) => ({
						contents: [{ uri, mimeType: 'text/html', text: '<p>A canvas</p>' }],
					}),
				},
			}),
			mailfixEntry: { views: true },
			...(saves
				? { download: saves === true ? async (name: string) => void saved.push(name) : saves }
				: {}),
			...(keeps ? { modelKeys: async () => ({}) as ModelKeysV1 } : {}),
		});
		const made = seeded;
		const events: KernelEvent[] = [];
		made.kernel.subscribe((event) => events.push(event));
		await made.kernel.call('shell-open', {
			target: {
				kind: 'mounted-ui',
				instance: 'mailfix',
				uri: 'ui://mailfix/canvas',
				scope: { workspace: 'personal' },
			},
		});
		const slot = events.findLast((event) => event.command === 'shell-open')
			?.mountedUi as MountedUiSlotV1;
		const question = async () => {
			const open = await made.kernel.call<{ overlays: Array<{ overlayId: string; kind: string }> }>(
				'overlay-list'
			);
			return open.data?.overlays.find(({ kind }) => kind === 'modal')?.overlayId;
		};
		const save = (pressed = true, seen = true) =>
			slot.view.downloadFile?.(PNG, pressed, () => seen);
		return { made, slot, saved, question, save };
	}
	const trust = (made: SeededKernel, trusted: boolean) =>
		made.kernel.call('workspace-app-set', { instance: 'mailfix', trusted });

	it('refuses a visible frame in a hidden desktop window before recording its request', async () => {
		const prepare = vi.fn().mockResolvedValue({ success: true, data: { saved: true } });
		const { made, save } = await opened({
			maxBytes: 64 * 1024 * 1024,
			hidden: () => true,
			save: prepare,
		});
		expect((await trust(made, true)).success).toBe(true);
		await expect(save()).rejects.toMatchObject({ details: { rpcCode: -32000 } });
		expect(prepare).not.toHaveBeenCalled();
		expect((await made.journal.read()).some(({ command }) => command === 'page-save-settle')).toBe(
			false
		);
	});

	it('stops before recording or preparing a desktop file if the page hides during confirmation', async () => {
		const prepare = vi.fn();
		const { made, slot, question } = await opened({
			maxBytes: 64 * 1024 * 1024,
			hidden: () => false,
			save: prepare,
		});
		let visible = true;
		const pending = slot.view.downloadFile?.(PNG, false, () => visible);
		const declined = expect(pending).rejects.toMatchObject({ details: { rpcCode: -32000 } });
		await vi.waitFor(async () => expect(await question()).toBeTruthy());
		visible = false;
		await made.kernel.call('overlay-dismiss', { overlayId: await question(), result: 'save' });
		await declined;
		expect(prepare).not.toHaveBeenCalled();
		expect((await made.journal.read()).some(({ command }) => command === 'page-save-settle')).toBe(
			false
		);
	});

	it('waits for another press after the person cancels the system window', async () => {
		const choose = vi
			.fn()
			.mockResolvedValueOnce({ success: true, data: { saved: false } })
			.mockResolvedValueOnce({ success: true, data: { saved: true } });
		const { made, save } = await opened({
			maxBytes: 64 * 1024 * 1024,
			hidden: () => false,
			save: choose,
		});
		expect((await trust(made, true)).success).toBe(true);
		await expect(save()).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });
		await expect(save(false)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		expect(choose).toHaveBeenCalledTimes(1);
		expect(await save()).toEqual({});
		expect(choose).toHaveBeenCalledTimes(2);
	});

	it.each(['hidden', 'closed', 'disabled', 'untrusted'])(
		'rechecks a page that became %s before the desktop window opens',
		async (change) => {
			const reading = Promise.withResolvers<void>();
			const ready = Promise.withResolvers<void>();
			const ask = vi.fn();
			const { made, slot, save } = await opened({
				maxBytes: 64 * 1024 * 1024,
				hidden: () => false,
				async save(_name, _file, _instance, recheck) {
					reading.resolve();
					await ready.promise;
					recheck();
					ask();
					return { success: true, data: { saved: true } };
				},
			});
			expect((await trust(made, true)).success).toBe(true);
			let visible = true;
			const pending = slot.view.downloadFile?.(PNG, true, () => visible);
			await reading.promise;
			await expect(save()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
			if (change === 'hidden') visible = false;
			if (change === 'closed')
				await made.kernel.call('shell-open', {
					target: { kind: 'section', section: 'inbox', scope: { workspace: 'personal' } },
				});
			if (change === 'disabled')
				expect(
					(await made.kernel.call('workspace-app-set', { instance: 'mailfix', enabled: false }))
						.success
				).toBe(true);
			if (change === 'untrusted') expect((await trust(made, false)).success).toBe(true);
			ready.resolve();
			await expect(pending).rejects.toMatchObject({ details: { rpcCode: -32000 } });
			expect(ask).not.toHaveBeenCalled();
		}
	);

	it('offers it only where the host saves files, and measures no such message', async () => {
		const { slot } = await opened(false);
		expect(slot.view.downloadFile).toBeUndefined();
		const big = { params: { text: 'x'.repeat(16_000_000) } };
		const over = { code: 'INPUT_TOO_LARGE' };
		// Where none is saved, such a message has the size of any other.
		for (const method of ['ui/download-file', 'ui/notifications/sandbox-download-file'])
			expect(slot.view.admit?.({ method, ...big }), method).toMatchObject(over);
		await seeded?.dispose();
		const { slot: saving } = await opened();
		expect(saving.view.downloadFile).toBeTypeOf('function');
		for (const method of ['ui/download-file', 'ui/notifications/sandbox-download-file'])
			expect(saving.view.admit?.({ method, ...big }), method).toBeUndefined();
		for (const method of [
			'ui/message',
			'foo/download-file',
			'download-file',
			'ui/download-file\n',
			['ui/download-file'],
			['download-file'],
			undefined,
			7,
		])
			expect(saving.view.admit?.({ method, ...big }), String(method)).toMatchObject(over);
	});

	it('saves on a press once an owner trusts the app, asks again when they stop, and replays with no file', async () => {
		const { made, saved, question, save } = await opened();
		expect((await trust(made, true)).success).toBe(true);
		await expect(save(true, false)).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });
		expect(await save()).toEqual({});
		expect(saved).toEqual(['icon.png']);
		expect((await trust(made, false)).success).toBe(true);
		const asking = save();
		await vi.waitFor(async () => expect(await question()).toBeTruthy());
		const overlayId = await question();
		// An agent closes no question of the shell's.
		for (const result of ['save', 'cancel'])
			expect(
				(await made.kernel.agent.call('overlay-dismiss', { overlayId, result })).error?.code
			).toBe('HUMAN_REQUIRED');
		expect(saved).toHaveLength(1);
		await made.kernel.call('overlay-dismiss', { overlayId, result: 'save' });
		expect(await asking).toEqual({});
		expect(saved).toEqual(['icon.png', 'icon.png']);

		const entries = await made.journal.read();
		expect(
			entries.filter(({ command }) => command === 'page-save-settle').map(({ input }) => input)
		).toEqual(
			[false, true].map((asked) => ({
				instance: 'mailfix',
				name: 'icon.png',
				mimeType: 'image/png',
				bytes: 17,
				asked,
			}))
		);
		expect(JSON.stringify(entries)).not.toContain(PNG.contents[0]?.resource.blob);
		// A journal may span the upgrade from D277's old browser-only record.
		const requests = entries.filter(({ command }) => command === 'page-save-settle');
		expect(requests.map(({ result }) => result.data)).toEqual([
			{ requested: true },
			{ requested: true },
		]);
		const first = requests[0];
		if (first) first.result.data = { saved: true };
		const store = new MemoryAdapter();
		await store.batch(
			P4_PROJECTS.map((record) => ({
				method: 'PUT' as const,
				path: `/project/${record.id}`,
				body: record,
			}))
		);
		const { report } = await replayKernel(entries, {
			...(made.deployment ? { deployment: made.deployment } : {}),
			...(made.ports ? { ports: made.ports } : {}),
			store,
		});
		expect(report.diverged).toBe(false);
		expect(saved).toHaveLength(2);
	});

	it('lets no person, app or agent write the record', async () => {
		const { made } = await opened();
		const input = {
			instance: 'mailfix',
			name: 'a.png',
			mimeType: 'image/png',
			bytes: 1,
			asked: false,
		};
		for (const caller of [made.kernel, made.kernel.agent])
			expect((await caller.call('page-save-settle', input)).error?.code).toBe('COMMAND_NOT_FOUND');
		// An app is told of no command that none let it call.
		const app = await made.kernel.appPort('hello').call('page-save-settle', input);
		expect(app.error?.code).toBe('CALL_NOT_GRANTED');
	});

	it('takes the question away when the page goes, and saves nothing', async () => {
		const { made, saved, question, save } = await opened();
		const asking = save();
		const refused = expect(asking).rejects.toMatchObject({ code: 'VIEW_RESOURCE_UNAVAILABLE' });
		await vi.waitFor(async () => expect(await question()).toBeTruthy());
		await made.kernel.call('shell-open', {
			target: { kind: 'section', section: 'inbox', scope: { workspace: 'personal' } },
		});
		await refused;
		expect(await question()).toBeUndefined();
		expect(saved).toEqual([]);
	});

	it('opens Keys for a page only as the person presses in it, and only where the host keeps keys (#6509)', async () => {
		const { slot: without, made: plain } = await opened();
		expect(without.view.openKeys).toBeUndefined();
		expect(plain.kernel.modelKeys).toBeUndefined();
		const commands = (kernel: typeof plain.kernel) =>
			[kernel, kernel.agent].map((caller) => caller.listCommands().map(({ name }) => name));
		const withoutKeys = commands(plain.kernel);
		expect(withoutKeys.flat()).toContain('section-open');
		await seeded?.dispose();
		const { slot, made } = await opened(true, true);
		expect(made.kernel.modelKeys).toBeTypeOf('function');
		const section = async () =>
			(await made.kernel.call<{ section: string | null; path?: string }>('section-get')).data;
		const before = await section();
		for (const [pressed, seen] of [
			[false, true],
			[true, false],
		] as const)
			await expect(slot.view.openKeys?.({}, pressed, () => seen)).rejects.toMatchObject({
				code: 'VIEW_CALL_REFUSED',
			});
		expect(await section()).toEqual(before);
		expect(await slot.view.openKeys?.({}, true, () => true)).toEqual({});
		expect(await section()).toMatchObject({ section: 'settings', path: 'loam.keys' });
		// K5: a host with keys gives an agent, an app and the palette no command more. Only the section asks it.
		expect(commands(made.kernel)).toEqual(withoutKeys);
	});
});
