/**
 * P5-B3 (phase 5 specification, 9.3's amendment for #4859, D239): what a mounted view's asset read counts and accepts.
 * A template counts only when it is not a `ui://` one and its expressions are simple ones; each expression matches 1 to
 * 128 unreserved characters, never `.` or `..` alone, so an asset URI is never a path. An answer is one base64 blob of
 * one of five image types, at most 8 MiB decoded, whose first bytes are that type's signature.
 */

import { describe, expect, it, vi } from 'vitest';
import type { MountTransport } from '../types.js';
import {
	assetContentOf,
	assetTemplateOf,
	createAssetReader,
	imageSignatureMatches,
	MOUNTED_ASSET_LIMITS,
	matchesAssetTemplate,
} from './mounted-asset.js';

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d];
const base64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

const matches = (template: string, uri: string) => {
	const pattern = assetTemplateOf(template);
	return pattern !== undefined && matchesAssetTemplate(uri, [pattern]);
};

describe('P5-B3: a mounted view’s asset templates (#4859)', () => {
	it('matches an id by a simple template, and nothing that is a path, an escape, a query or a fragment', () => {
		const template = 'canvas://images/{id}';
		expect(matches(template, 'canvas://images/img_01.png')).toBe(true);
		expect(matches(template, 'canvas://images/a~b-c')).toBe(true);
		expect(matches(template, `canvas://images/${'a'.repeat(128)}`)).toBe(true);
		for (const uri of [
			'canvas://images/a/b',
			'canvas://images/a%2Fb',
			'canvas://images/%2e%2e',
			'canvas://images/..',
			'canvas://images/.',
			'canvas://images/a?x=1',
			'canvas://images/a#frag',
			'canvas://images/',
			`canvas://images/${'a'.repeat(129)}`,
			'canvas://images/a b',
			'CANVAS://images/a',
			'canvas://other/a',
			' canvas://images/a',
		])
			expect(matches(template, uri), uri).toBe(false);
		// Two expressions, each held to the rule.
		expect(matches('img://{set}/{id}', 'img://set1/a.png')).toBe(true);
		expect(matches('img://{set}/{id}', 'img://../a.png')).toBe(false);
		expect(matches('img://{set}/{id}', 'img://set1/.')).toBe(false);
		// A fixed template counts as itself.
		expect(matches('img://logo', 'img://logo')).toBe(true);
	});

	it('counts no ui:// template, none with an operator, list or modifier, and none that is not a template', () => {
		for (const template of [
			'ui://images/{id}',
			'UI://images/{id}',
			'img://images/{+id}',
			'img://images/{#id}',
			'img://images/{.id}',
			'img://images/{/id}',
			'img://images/{;id}',
			'img://images/{?id}',
			'img://images/{&id}',
			'img://images/{=id}',
			'img://images/{id,other}',
			'img://images/{id*}',
			'img://images/{id:3}',
			'img://images/{}',
			'img://images/{id',
			'img://images/id}',
			'img://images/{{id}}',
			'{scheme}://images/{id}',
			'images/{id}',
			'img://images/ {id}',
			`img://${'a'.repeat(512)}/{id}`,
			// Two expressions with nothing between them that no value holds, and a name used twice (#4859's review).
			'img://{a}{b}',
			'img://{a}-{b}',
			'img://{a}.x~{b}',
			'img://{id}/{id}',
			7,
			undefined,
		])
			expect(assetTemplateOf(template), String(template)).toBeUndefined();
		// A literal that looks like a pattern is still literal.
		expect(matches('img://a.b/{id}', 'img://aXb/1')).toBe(false);
		expect(matches('img://a+b/{id}', 'img://a+b/1')).toBe(true);
	});

	it('matches in linear time: a template counts only when a separator no value holds parts its expressions', () => {
		// Adjacent expressions backtracked combinatorially: five took 103 seconds on a 140-character miss (#4859's review).
		expect(assetTemplateOf('img://{a}{b}{c}{d}{e}')).toBeUndefined();
		expect(assetTemplateOf('img://{a}_{b}_{c}_{d}_{e}')).toBeUndefined();
		// Parted by a literal that holds a separator, even after value characters, the match stays fast on a miss.
		const template = 'img://{a}x/{b}x/{c}x/{d}x/{e}x/{f}';
		expect(matches(template, 'img://1x/2x/3x/4x/5x/6')).toBe(true);
		const miss = `img://${`${'x'.repeat(120)}/`.repeat(6)}`;
		const started = performance.now();
		expect(matches(template, miss)).toBe(false);
		expect(performance.now() - started).toBeLessThan(250);
	});
});

describe('P5-B3: a mounted view’s asset answer (#4859)', () => {
	const uri = 'img://images/a';
	const answer = (content: Record<string, unknown>) => ({ contents: [{ uri, ...content }] });

	it('accepts one blob of an image type whose first bytes are its signature', () => {
		expect(assetContentOf(uri, answer({ mimeType: 'image/png', blob: base64(PNG) }))).toEqual({
			mimeType: 'image/png',
			blob: base64(PNG),
			bytes: PNG.length,
		});
		// The type in the kernel's spelling.
		expect(
			assetContentOf(uri, answer({ mimeType: ' Image/PNG ', blob: base64(PNG) }))
		).toMatchObject({ mimeType: 'image/png' });
		const signed: Array<[string, number[]]> = [
			['image/jpeg', [0xff, 0xd8, 0xff, 0xe0]],
			['image/gif', ascii('GIF89a')],
			['image/gif', ascii('GIF87a')],
			['image/webp', [...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP')]],
			['image/avif', [0, 0, 0, 0x1c, ...ascii('ftypavif')]],
			['image/avif', [0, 0, 0, 0x1c, ...ascii('ftypavis')]],
		];
		for (const [mime, bytes] of signed) {
			expect(imageSignatureMatches(mime, Uint8Array.from(bytes)), mime).toBe(true);
			expect(
				assetContentOf(uri, answer({ mimeType: mime, blob: base64(bytes) })),
				mime
			).toMatchObject({ mimeType: mime, bytes: bytes.length });
		}
	});

	it('refuses, saying why, text, a wrong type, a wrong signature, bad base64 and more than 8 MiB', () => {
		const why = (content: Record<string, unknown>) =>
			(assetContentOf(uri, answer(content)) as { why?: string }).why;
		expect(why({ mimeType: 'image/png', text: 'not bytes' })).toBe(
			'its answer is not an image blob'
		);
		expect(
			assetContentOf('img://images/b', answer({ mimeType: 'image/png', blob: base64(PNG) }))
		).toMatchObject({ why: 'its answer is not an image blob' });
		expect(why({ mimeType: 'image/svg+xml', blob: base64(ascii('<svg/>')) })).toBe(
			'its type is not PNG, JPEG, WebP, GIF or AVIF'
		);
		expect(why({ mimeType: 'text/html', blob: base64(PNG) })).toBe(
			'its type is not PNG, JPEG, WebP, GIF or AVIF'
		);
		expect(why({ blob: base64(PNG) })).toBe('its type is not PNG, JPEG, WebP, GIF or AVIF');
		// Exactly one content: a second for the same URI is refused, not chosen between (#4859's review).
		const one = { uri, mimeType: 'image/png', blob: base64(PNG) };
		expect(assetContentOf(uri, { contents: [one, one] })).toMatchObject({
			why: 'its answer is not an image blob',
		});
		expect(assetContentOf(uri, { contents: [] })).toMatchObject({
			why: 'its answer is not an image blob',
		});
		// A PNG's bytes under another type, and HTML under PNG's.
		expect(why({ mimeType: 'image/jpeg', blob: base64(PNG) })).toBe(
			'its bytes do not start as image/jpeg does'
		);
		expect(why({ mimeType: 'image/png', blob: base64(ascii('<!doctype html>')) })).toBe(
			'its bytes do not start as image/png does'
		);
		for (const blob of ['iVBO R', 'iVBORw0KGgo', 'iVBORw0KGgo=====', '!!!!', `${base64(PNG)}\n`])
			expect(why({ mimeType: 'image/png', blob }), blob).toBe('its blob is not base64');
		// One byte past 8 MiB, decoded; and far more, refused before it is read.
		const over = new Uint8Array(MOUNTED_ASSET_LIMITS.bytes + 1);
		over.set(PNG);
		const large = Buffer.from(over).toString('base64');
		expect(why({ mimeType: 'image/png', blob: large })).toBe('it is larger than 8 MiB');
		expect(why({ mimeType: 'image/png', blob: 'A'.repeat(16 * 1024 * 1024) })).toBe(
			'it is larger than 8 MiB'
		);
		// Exactly 8 MiB is within the bound.
		const most = new Uint8Array(MOUNTED_ASSET_LIMITS.bytes);
		most.set(PNG);
		expect(
			assetContentOf(
				uri,
				answer({ mimeType: 'image/png', blob: Buffer.from(most).toString('base64') })
			)
		).toMatchObject({ bytes: MOUNTED_ASSET_LIMITS.bytes });
	});
});

describe('P5-B3: a mounted instance’s asset reader (#4859)', () => {
	const lane = (templates: string[]) => {
		const transport = {
			listResourceTemplates: vi.fn(async () => templates.map((uriTemplate) => ({ uriTemplate }))),
			readResource: vi.fn(async (uri: string) => ({
				contents: [{ uri, mimeType: 'image/png', blob: base64(PNG) }],
			})),
		};
		return transport as typeof transport & MountTransport;
	};

	it('reads by the current templates, again at most once a minute, and reads nothing a template does not match', async () => {
		let now = 1_000;
		const read = createAssetReader({ instance: 'canvas', relayed: false, now: () => now });
		const transport = lane(['ui://canvas/{id}', 'img://canvas/{id}']);
		const first = await read(transport, 'img://canvas/a');
		expect(first).toMatchObject({
			success: true,
			data: { instance: 'canvas', uri: 'img://canvas/a', mimeType: 'image/png', bytes: 12 },
		});
		// A ui:// template never counts, and a URI no template matches is never read.
		const refused = await read(transport, 'ui://canvas/a');
		expect(refused.error).toMatchObject({
			code: 'VIEW_RESOURCE_UNAVAILABLE',
			message: "'canvas' serves no such image: no resource template it advertises matches this URI",
		});
		expect(refused.error?.suggestion).toContain('resources/templates/list');
		expect(transport.readResource).toHaveBeenCalledTimes(1);
		expect(transport.listResourceTemplates).toHaveBeenCalledTimes(1);
		now += MOUNTED_ASSET_LIMITS.templateMs - 1;
		await read(transport, 'img://canvas/b');
		expect(transport.listResourceTemplates).toHaveBeenCalledTimes(1);
		now += 1;
		transport.listResourceTemplates.mockResolvedValueOnce([]);
		// The instance stopped advertising it: matched against the current list.
		expect((await read(transport, 'img://canvas/b')).success).toBe(false);
		expect(transport.listResourceTemplates).toHaveBeenCalledTimes(2);
		// Another connection reads its templates again.
		const reconnected = lane(['img://canvas/{id}']);
		expect((await read(reconnected, 'img://canvas/b')).success).toBe(true);
		expect(reconnected.listResourceTemplates).toHaveBeenCalledTimes(1);
	});

	it('shares one template read among the reads that start while it is in flight', async () => {
		const read = createAssetReader({ instance: 'canvas', relayed: false });
		const transport = lane(['img://canvas/{id}']);
		let answer: (listed: Array<{ uriTemplate: string }>) => void = () => {};
		transport.listResourceTemplates.mockImplementationOnce(
			() => new Promise((resolve) => (answer = resolve))
		);
		const reads = ['a', 'b', 'c'].map((id) => read(transport, `img://canvas/${id}`));
		answer([{ uriTemplate: 'img://canvas/{id}' }]);
		for (const result of await Promise.all(reads)) expect(result.success).toBe(true);
		expect(transport.listResourceTemplates).toHaveBeenCalledTimes(1);
		expect(transport.readResource).toHaveBeenCalledTimes(3);
	});

	it('refuses a lane with no templates, a read that fails or times out, and the hosted relay’s refusal, saying why', async () => {
		const read = createAssetReader({ instance: 'canvas', relayed: false });
		const plain = { readResource: async () => ({ contents: [] }) } as unknown as MountTransport;
		expect((await read(plain, 'img://canvas/a')).error?.message).toBe(
			"'canvas' serves no such image: its lane reads no resource templates"
		);
		const failing = lane(['img://canvas/{id}']);
		failing.readResource.mockRejectedValueOnce(new Error('gone'));
		expect((await read(failing, 'img://canvas/a')).error).toMatchObject({
			code: 'VIEW_RESOURCE_UNAVAILABLE',
			message: "'canvas' serves no such image: its instance did not read it",
		});
		// Ten seconds, the templates' read and the image's together.
		const deadline = new AbortController();
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
		try {
			failing.readResource.mockImplementationOnce(async () => {
				deadline.abort(new DOMException('timed out', 'TimeoutError'));
				throw deadline.signal.reason;
			});
			expect((await read(failing, 'img://canvas/a')).error?.message).toBe(
				"'canvas' serves no such image: it could not be read within 10 seconds"
			);
			expect(timeout).toHaveBeenCalledWith(10_000);
		} finally {
			timeout.mockRestore();
		}
		const hosted = createAssetReader({ instance: 'canvas', relayed: true });
		const relayed = lane(['img://canvas/{id}']);
		relayed.readResource.mockRejectedValueOnce(
			Object.assign(new Error('refused'), { code: 'MOUNT_COMMAND_NOT_EXPOSED' })
		);
		expect((await hosted(relayed, 'img://canvas/a')).error).toMatchObject({
			code: 'VIEW_RESOURCE_UNAVAILABLE',
			suggestion: 'Open this app on the desktop or through a local relay to see its images',
		});
	});
});
