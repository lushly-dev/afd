/**
 * A connected app's server that keeps documents of its own (D263, D270), for `browser/documents/connected.test.ts` and
 * `connected-tabs.test.ts`: a real `createMcpHandler` that lists what it holds in the project the call came from,
 * `dev.loam/scope`, and shows one clip on a page of its own, which its command names. A test changes what it holds behind
 * Loam's back, answers in its place, or takes it off the network and brings it back.
 *
 * `apps/stationer` names its other commands (D271), for `connected-make.test.ts`: they make, rename, remove and restore cards
 * of two kinds, each made once for one key, and labels, which have neither and do not come back. `changes` says how it
 * behaves when it is asked for one.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { failure, success } from '@lushly-dev/afd-core';
import { createMcpHandler, defineCommand, MCP_APP_MIME_TYPE } from '@lushly-dev/afd-server';
import { z } from 'zod';

export interface Clip {
	id: string;
	title: string;
	updatedAt?: string;
	/** What the app says of it, for a preview. */
	about?: string;
}

/** The page of one clip. */
export const CLIP_PAGE = 'ui://shelf/clip';

/**
 * It shows the clip that its host hands it, and has a field to type in. `window.rpc` and `window.tell` speak for it, and
 * `window.heard` holds what it was told. With `window.saves`, a clip's id, it saves the note as it goes.
 */
const CLIP_HTML = `<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<meta name="color-scheme" content="light dark" />
		<title>Clip</title>
		<style>
			body { margin: 0; padding: 24px; font: 16px/1.5 system-ui, sans-serif; }
			label { display: grid; gap: 4px; max-width: 320px; }
		</style>
	</head>
	<body>
		<main>
			<h1>Loading the clip</h1>
			<p id="about"></p>
			<label>Note <input id="note" /></label>
		</main>
		<script>
			const waiting = new Map();
			let next = 1;
			window.heard = [];
			window.tell = (method, params = {}) => parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
			window.rpc = (method, params) => new Promise((resolve) => {
				const id = next++;
				waiting.set(id, resolve);
				parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
			});
			addEventListener('message', ({ source, data: message }) => {
				if (source !== parent) return;
				if (message?.method) window.heard.push(message);
				if (message?.method === 'ui/notifications/tool-result') {
					const { data } = message.params.structuredContent ?? {};
					document.querySelector('h1').textContent = data?.title ?? 'No clip';
					document.querySelector('#about').textContent = data?.about ?? '';
				}
				if (message?.method === 'ui/resource-teardown') {
					const answer = () => parent.postMessage({ jsonrpc: '2.0', id: message.id, result: {} }, '*');
					// What was typed is saved as the page is told that it goes, where a test asks for that.
					if (window.saves)
						window.rpc('tools/call', {
							name: 'clip-note',
							arguments: { clip: window.saves, note: document.querySelector('#note').value },
						}).then(answer);
					else answer();
				}
				waiting.get(message?.id)?.(message);
				waiting.delete(message?.id);
			});
			window.rpc('ui/initialize', {
				protocolVersion: '2026-01-26', appInfo: { name: 'shelf', version: '0.1.0' }, appCapabilities: {},
			}).then(() => {
				window.tell('ui/notifications/initialized');
				window.ready = true;
			});
		</script>
	</body>
</html>`;

/** A card or a label. */
export interface Piece {
	id: string;
	title: string;
	kind?: string;
	updatedAt?: string;
}

export interface DocumentServer {
	url: string;
	/** What it holds, by project id. */
	held: Map<string, Clip[]>;
	/** The other documents it holds, by project id, whose type has no page. */
	reels: Map<string, Clip[]>;
	/** The cards and labels it holds, by project id. */
	cards: Map<string, Piece[]>;
	labels: Map<string, Piece[]>;
	/** Each change it was asked for, with what it was sent. */
	changes: {
		asked: Array<{ command: string; project: string | undefined; input: Record<string, unknown> }>;
		/** What it refuses each with, while set. */
		refusal?: { code: string; message: string; suggestion?: string } | undefined;
		/** Once the work is done, the connection drops, and nothing is said of it. */
		drops: boolean;
		/** Holds each answer back, once the work is done, until it settles. */
		gate?: Promise<void> | undefined;
	};
	/** Keep the clip page waiting for its document. */
	pageGate?: Promise<void> | undefined;
	/** Holds each list back, once it is read, until it settles. */
	listGate?: Promise<void> | undefined;
	/** How many lists of cards and labels wait behind it. */
	listing: number;
	/** Each call about one clip, with the project it came from. */
	calls: Array<{ command: string; clip: string; project: string | undefined; note?: string }>;
	/** What it refuses to show a clip with, while set. */
	refusal: { code: string; message: string; suggestion: string } | undefined;
	/** What its lists answer with instead, while set. */
	answer: Record<string, unknown> | undefined;
	/** How many times it was asked. */
	asked: number;
	stop(): Promise<void>;
	start(): Promise<void>;
}

const projectOf = (context: unknown) =>
	(context as { scope?: { project?: string } }).scope?.project;

export async function startDocumentServer(): Promise<DocumentServer> {
	const expose = { mcp: true, palette: true, agent: true };
	/** A command about one clip, which notes who asked. */
	const about = (command: string, extra: { mutation: boolean; approval?: 'required' }) =>
		defineCommand({
			name: command,
			description: `The app's ${command}`,
			...extra,
			expose,
			input: z.object({ clip: z.string(), note: z.string().optional() }),
			// Its page, as MCP Apps names it.
			...(command === 'clip-get' ? { toolMeta: { ui: { resourceUri: CLIP_PAGE } } } : {}),
			async handler({ clip, note }, context) {
				const project = projectOf(context);
				fixture.calls.push({ command, clip, project, ...(note === undefined ? {} : { note }) });
				if (command === 'clip-get') await fixture.pageGate;
				const { refusal } = fixture;
				if (refusal) return failure(refusal);
				const held = fixture.held.get(project ?? '')?.find(({ id }) => id === clip);
				return held
					? success({ ...held })
					: failure({ code: 'CLIP_NOT_FOUND', message: 'There is no such clip' });
			},
		});
	const removed = new Map<string, Piece>();
	const keyed = new Map<string, Piece>();
	let made = 0;
	/** The commands of `stationer` for one type. */
	const pieces = (type: 'card' | 'label') => {
		const of = (context: unknown): Piece[] => {
			const project = projectOf(context) ?? '';
			const all = fixture[`${type}s`];
			const held = all.get(project) ?? [];
			all.set(project, held);
			return held;
		};
		const taken = (from: Piece[], id: string | undefined) =>
			from.splice(
				from.findIndex((piece) => piece.id === id),
				1
			)[0];
		const does: Record<string, (held: Piece[], input: Record<string, string>) => unknown> = {
			create(held, { title = '', kind, request }) {
				const before = request === undefined ? undefined : keyed.get(request);
				if (before) return before;
				const piece = { id: `${type}-${++made}`, title, ...(kind ? { kind } : {}) };
				held.push(piece);
				if (request !== undefined) keyed.set(request, piece);
				return piece;
			},
			rename(held, { id, title = '' }) {
				const piece = held.find((each) => each.id === id);
				if (piece) piece.title = title;
				return { ...piece };
			},
			remove(held, { id = '' }) {
				const piece = taken(held, id);
				if (piece) removed.set(id, piece);
				return {};
			},
			restore(held, { id = '' }) {
				const piece = removed.get(id);
				if (piece) held.push(piece);
				removed.delete(id);
				return {};
			},
		};
		return [
			defineCommand({
				name: `${type}-list`,
				description: `List the ${type}s of a project`,
				mutation: false,
				expose,
				input: z.object({}),
				async handler(_input, context) {
					const now = structuredClone(of(context));
					fixture.listing++;
					await fixture.listGate;
					fixture.listing--;
					return success({ [`${type}s`]: now });
				},
			}),
			...Object.entries(does).map(([verb, work]) =>
				defineCommand({
					name: `${type}-${verb}`,
					description: `The app's ${verb} of a ${type}`,
					mutation: true,
					...(verb === 'remove' ? { destructive: true } : {}),
					expose,
					input: z.object({
						id: z.string().optional(),
						title: z.string().optional(),
						kind: z.string().optional(),
						request: z.string().optional(),
					}),
					async handler(input, context) {
						const { changes } = fixture;
						changes.asked.push({ command: `${type}-${verb}`, project: projectOf(context), input });
						if (changes.refusal) return failure(changes.refusal);
						const did = structuredClone(work(of(context), input as Record<string, string>));
						await changes.gate;
						if (changes.drops) server?.closeAllConnections();
						return success(did);
					},
				})
			),
		];
	};
	const handler = createMcpHandler({
		name: 'loam-document-fixture',
		version: '0.0.0',
		commands: [
			defineCommand({
				name: 'clip-list',
				description: 'List the clips of a project',
				mutation: false,
				expose,
				input: z.object({}),
				async handler(_input, context) {
					fixture.asked++;
					return success(
						fixture.answer ?? { clips: fixture.held.get(projectOf(context) ?? '') ?? [] }
					);
				},
			}),
			defineCommand({
				name: 'reel-list',
				description: 'List the reels of a project',
				mutation: false,
				expose,
				input: z.object({}),
				handler: async (_input, context) =>
					success(fixture.answer ?? { reels: fixture.reels.get(projectOf(context) ?? '') ?? [] }),
			}),
			about('clip-get', { mutation: false }),
			about('clip-note', { mutation: true }),
			about('clip-share', { mutation: true, approval: 'required' }),
			...pieces('card'),
			...pieces('label'),
		] as never,
		contextFields: [
			{
				name: 'scope',
				meta: 'dev.loam/scope',
				schema: z.object({ workspace: z.string(), project: z.string().optional() }),
			},
		],
		host: '127.0.0.1',
		toolStrategy: 'hybrid',
		firstClassTools: ['clip-list'],
		bootstrap: true,
		resources: {
			list: () => [{ uri: CLIP_PAGE, name: 'clip', mimeType: MCP_APP_MIME_TYPE }],
			read: (uri) =>
				uri === CLIP_PAGE ? { content: CLIP_HTML, mimeType: MCP_APP_MIME_TYPE } : undefined,
		},
	});
	let server: Server | undefined;
	let port = 0;
	const fixture: DocumentServer = {
		url: '',
		held: new Map(),
		reels: new Map(),
		cards: new Map(),
		labels: new Map(),
		changes: { asked: [], drops: false },
		listing: 0,
		calls: [],
		refusal: undefined,
		answer: undefined,
		asked: 0,
		async start() {
			const made = createServer((incoming, outgoing) => handler(incoming, outgoing));
			// The same port each time, which the deployment names.
			await new Promise<void>((done) => made.listen(port, '127.0.0.1', done));
			({ port } = made.address() as AddressInfo);
			server = made;
		},
		async stop() {
			const was = server;
			server = undefined;
			was?.closeAllConnections();
			await new Promise<void>((done) => (was ? was.close(() => done()) : done()));
		},
	};
	await fixture.start();
	fixture.url = `http://127.0.0.1:${port}/mcp`;
	return fixture;
}
