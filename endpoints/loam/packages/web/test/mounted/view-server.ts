/**
 * P5-B3's mounted server for `shell-open`'s mounted-ui slot (phase 5 specification, 9.3, T32), shared by its Chromium
 * half (`browser/apps/mounted-view.test.ts`) and its desktop half (`desktop/test/mounted-view.test.ts`): a real
 * `createMcpHandler` with one command, which lists two `ui://` views and serves a third it does not list, recording each
 * read it is asked for. It also advertises one resource template, `<prefix>://images/{id}`, by which its view reads
 * {@link IMAGE}, a PNG (9.3's amendment for #4859): AFD's server lists no templates of its own, so that one method is
 * answered here. `<prefix>-picture-add` takes a picture its view hands it (9.3's amendment for #4860) and keeps it under an
 * id of its own, and `<prefix>-picture-list` answers those ids, which a view reads again when it hears of a change
 * (#4861).
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { crc32, deflateSync } from 'node:zlib';
import { success } from '@lushly-dev/afd-core';
import { createMcpHandler, defineCommand, MCP_APP_MIME_TYPE } from '@lushly-dev/afd-server';
import { z } from 'zod';

/** The heading the listed view shows, which no answer or log may hold. */
export const VIEW_HEADING = 'Mounted probe';

/**
 * The view: it initializes, then waits for the test to speak for it through `window.rpc`. Its form posts to `action`,
 * which `form-action 'none'` must refuse.
 */
export function viewHtml(action = 'https://example.com/collect'): string {
	return `<!doctype html>
<html lang="en">
	<head><meta charset="utf-8" /><title>Probe view</title></head>
	<body>
		<main><h1>${VIEW_HEADING}</h1>
		<form action="${action}" method="post"><input name="q" value="1" /></form>
		<label>Picture <input id="picture" type="file" accept="image/png" /></label></main>
		<script>
			const waiting = new Map();
			let next = 1;
			window.rpc = (method, params) => new Promise((resolve) => {
				const id = next++;
				waiting.set(id, resolve);
				parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
			});
			addEventListener('message', (event) => {
				const message = event.data;
				if (event.source !== parent || !waiting.has(message?.id)) return;
				waiting.get(message.id)(message);
				waiting.delete(message.id);
			});
			window.rpc('ui/initialize', {
				protocolVersion: '2026-01-26', appInfo: { name: 'probe', version: '0.1.0' }, appCapabilities: {},
			}).then(() => {
				parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
				window.ready = true;
			});
		</script>
	</body>
</html>`;
}

/** A PNG of `width` by `height` pixels, each `rgba`. */
export function pngOf(width: number, height: number, rgba: readonly number[]): Uint8Array {
	const chunk = (type: string, data: Buffer) => {
		const length = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(body));
		return Buffer.concat([length, body, crc]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	// 8 bits a channel, RGBA, no interlace.
	header.set([8, 6, 0, 0, 0], 8);
	const row = Buffer.from([0, ...Array.from({ length: width }, () => rgba).flat()]);
	const pixels = Buffer.concat(Array.from({ length: height }, () => row));
	return new Uint8Array(
		Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			chunk('IHDR', header),
			chunk('IDAT', deflateSync(pixels)),
			chunk('IEND', Buffer.alloc(0)),
		])
	);
}

/** The colour of {@link IMAGE}'s every pixel, which a view draws it in. */
export const IMAGE_RGBA = [214, 40, 57, 255] as const;
/** The image the server serves by its template, at `<prefix>://images/dot`. */
export const IMAGE = pngOf(4, 4, IMAGE_RGBA);

export const OTHER = '<!doctype html><p>Another listed view</p>';
export const SECRET = '<!doctype html><p>Served, never listed</p>';

/** A mounted AFD server with one command and `ui://` views, recording each read it is asked for. */
export interface ViewServer {
	url: string;
	reads: string[];
	/** The pictures it was handed, by the id it gave each. */
	pictures: Map<string, { title?: string | undefined; name: string; bytes: Uint8Array }>;
	/** Add a picture outside Loam and announce `notifications/resources/updated` for `uri` (#4861 Step 2a). */
	externalAddPicture(title: string, uri?: string): string;
	/** How many times its render ran, which a second run of one call would show (#4944). */
	renders(): number;
	/** Count of active `subscriptions/listen` requests observed by the server. */
	activeSubscriptions(): number;
	close(): Promise<void>;
}

export async function startViewServer(
	prefix: string,
	options: {
		formAction?: string;
		/** Another page in place of its first listed view, for a test whose page acts by itself. */
		page?: string;
		/** How long its render takes; past the 60 s a mounted call is given, a view gets it as a task (#4944). */
		renderMs?: number;
	} = {}
): Promise<ViewServer> {
	let renders = 0;
	const reads: string[] = [];
	const pictures: ViewServer['pictures'] = new Map();
	let openListenStreams = 0;
	const served: Record<string, string> = {
		[`ui://${prefix}/thread`]: options.page ?? viewHtml(options.formAction),
		[`ui://${prefix}/other`]: OTHER,
		[`ui://${prefix}/secret`]: SECRET,
	};
	/** Its images, by id, which its template names. */
	const images: Record<string, Uint8Array> = { [`${prefix}://images/dot`]: IMAGE };
	const handler = createMcpHandler({
		name: 'loam-view-fixture',
		version: '0.0.0',
		commands: [
			defineCommand({
				name: `${prefix}-ping`,
				description: 'Answers pong, so a refused view call that reached it would show',
				mutation: false,
				expose: { mcp: true, palette: true, agent: true },
				input: z.object({}),
				handler: async () => success({ pong: true }),
			}),
			defineCommand({
				name: `${prefix}-picture-list`,
				description: 'List the ids of the pictures it keeps',
				mutation: false,
				expose: { mcp: true, palette: true, agent: true },
				input: z.object({}),
				handler: async () => success({ pictures: [...pictures.keys()] }),
			}),
			defineCommand({
				name: `${prefix}-picture-add`,
				description: 'Keep a picture, answering the id to read it by',
				mutation: true,
				expose: { mcp: true, palette: true, agent: true },
				input: z.object({
					title: z.string().max(200).optional(),
					// MCP's draft for a file argument: an object marked `x-mcp-file`.
					picture: z
						.object({
							id: z.string(),
							name: z.string(),
							mimeType: z.string(),
							size: z.number(),
							data: z.string(),
						})
						.meta({ 'x-mcp-file': { accept: ['image/png'] } }),
				}),
				async handler({ title, picture }) {
					const id = `pic${pictures.size + 1}`;
					const bytes = new Uint8Array(Buffer.from(picture.data, 'base64'));
					pictures.set(id, { title, name: picture.name, bytes });
					images[`${prefix}://images/${id}`] = bytes;
					return success({ id, bytes: bytes.length });
				},
			}),
			defineCommand({
				name: `${prefix}-picture-render`,
				description: 'Render a picture, which takes as long as a slow image model, and keep it',
				mutation: true,
				task: 'optional',
				expose: { mcp: true, palette: true, agent: true },
				input: z.object({ title: z.string().max(200) }),
				async handler({ title }) {
					renders += 1;
					await new Promise((resolve) => setTimeout(resolve, options.renderMs ?? 0));
					const id = `pic${pictures.size + 1}`;
					pictures.set(id, { title, name: `${id}.png`, bytes: IMAGE });
					images[`${prefix}://images/${id}`] = IMAGE;
					return success({ id });
				},
			}),
		] as never,
		host: '127.0.0.1',
		// MCP Tasks over plain HTTP need each caller named: the relay is this fixture's one caller.
		createContext: () => ({ actor: { kind: 'service', id: 'loam-relay' } }),
		taskOptions: {
			maxRunMs: 600_000,
			ttlMs: 600_000,
			pollIntervalMs: 1_000,
			callersIdentifiedByHook: true,
		},
		// An 8 MiB picture as base64, with room for its call: the default is 1 MiB.
		maxBodyBytes: 12 * 1024 * 1024,
		toolStrategy: 'hybrid',
		firstClassTools: [`${prefix}-ping`],
		bootstrap: true,
		contextFields: [
			{
				name: 'scope',
				meta: 'dev.loam/scope',
				schema: z.object({ workspace: z.string(), project: z.string().optional() }),
			},
		],
		resources: {
			list: () =>
				['thread', 'other'].map((name) => ({
					uri: `ui://${prefix}/${name}`,
					name,
					mimeType: MCP_APP_MIME_TYPE,
				})),
			read(uri) {
				reads.push(uri);
				const image = images[uri];
				// Bytes that are not UTF-8 are served as a `blob`.
				if (image) return { content: image, mimeType: 'image/png' };
				const content = served[uri];
				return content === undefined ? undefined : { content, mimeType: MCP_APP_MIME_TYPE };
			},
		},
		resourceSubscriptions: {
			enabled: true,
			canSubscribe(uri, caller) {
				const scope = caller.contextFields?.scope as
					| { workspace?: string; project?: string }
					| undefined;
				if (uri === `${prefix}://state/workspace`) {
					return scope?.workspace === 'personal';
				}
				const match = new RegExp(`^${prefix}://state/project/([a-z0-9_-]+)$`).exec(uri);
				if (match) {
					return scope?.project !== undefined && scope.project === match[1];
				}
				return false;
			},
		},
	});
	const templates = [
		{ uriTemplate: `${prefix}://images/{id}`, name: 'image', mimeType: 'image/png' },
	];
	const server: Server = createServer(async (incoming, outgoing) => {
		if (incoming.method !== 'POST') return handler(incoming, outgoing);
		const body = await bodyOf(incoming);
		const message = (() => {
			try {
				return JSON.parse(body) as {
					id?: unknown;
					method?: unknown;
					params?: { _meta?: Record<string, unknown> };
				};
			} catch {
				return undefined;
			}
		})();
		if (message?.method === 'subscriptions/listen') {
			openListenStreams++;
			outgoing.once('close', () => {
				openListenStreams = Math.max(0, openListenStreams - 1);
			});
			return handler(incoming, outgoing, body);
		}
		if (message?.method !== 'resources/templates/list') return handler(incoming, outgoing, body);
		// MCP 2026-07-28's result says it is whole, as AFD's own answers do on that era.
		const modern = message.params?._meta?.['io.modelcontextprotocol/protocolVersion'] !== undefined;
		const result = {
			resourceTemplates: templates,
			...(modern ? { resultType: 'complete', ttlMs: 0, cacheScope: 'public' } : {}),
		};
		outgoing.writeHead(200, { 'content-type': 'application/json' });
		outgoing.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
	});
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		reads,
		pictures,
		renders: () => renders,
		externalAddPicture(title: string, uri = `${prefix}://state/workspace`): string {
			const id = `ext${pictures.size + 1}`;
			pictures.set(id, { title, name: `${id}.png`, bytes: IMAGE });
			images[`${prefix}://images/${id}`] = IMAGE;
			handler.notifyResourceUpdated?.(uri);
			return id;
		},
		activeSubscriptions: () => openListenStreams,
		close: () =>
			new Promise((done) => {
				handler.dispose();
				server.closeAllConnections();
				server.close(() => done());
			}),
	};
}

/** A request's whole body, as text. */
async function bodyOf(incoming: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of incoming) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString('utf8');
}
