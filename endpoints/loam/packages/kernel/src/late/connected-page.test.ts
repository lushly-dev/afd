/**
 * What the tab of a connected app's document shows (D270): a fake MCP server that keeps clips, asked for one by the
 * person who looks at it, with the page its server names on that command.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV1, ProjectionV3 } from '@lushly-dev/loam-manifest';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKernelParts } from '../kernel.js';
import { createFixedEnvironment, createFixturePorts, replayKernel } from '../testing.js';
import type {
	DocumentPageV1,
	LinkedCall,
	LoamKernel,
	McpToolCallResult,
	MountTransport,
} from '../types.js';
import { OPEN_DEADLINE_MS, SUMMARY_MAX } from './connected-page.js';

const OPEN = { command: 'clip-get', id: 'clip', summary: 'about' };
const PAGE = 'ui://shelf/clip';
const HTML = '<!doctype html><title>Clip</title><p>A clip</p>';
const SECRET = 'What the clip says';

const manifestOf = (open: object | undefined, mount: object = {}): ManifestV1 =>
	({
		manifest_version: 5,
		protocol: 1,
		plugin: {
			id: 'shelf',
			title: 'Shelf',
			version: '0.1.0',
			description: 'Keeps clips.',
			kind: 'mounted',
			domains: ['shelf'],
		},
		mount: { prefix: 'shelf', transport: 'http', ...mount },
		app: { scope_levels: ['workspace', 'project'] },
		ui: {
			documents: [
				{
					id: 'shelf',
					title: 'Clip',
					list: { command: 'clip-list', items: 'clips' },
					...(open ? { open } : {}),
				},
			],
		},
	}) as unknown as ManifestV1;

/** The app: its clips by project, and what it does with a call to show one. */
class Shelf {
	readonly held = new Map<string, Array<{ id: string; title: string; about?: unknown }>>();
	up = true;
	/** What its server says of the command that shows one. */
	says: Record<string, unknown> = { mutation: false, toolMeta: { ui: { resourceUri: PAGE } } };
	/** The pages it lists. */
	pages: Record<string, string> = { [PAGE]: HTML };
	/** What it answers in place of a clip. */
	answer: McpToolCallResult | undefined;
	gate: Promise<unknown> | undefined;
	/** Each call but discovery's, with the project it was made in. */
	readonly calls: Array<[tool: string, input: unknown, project: string | undefined]> = [];
	reads = 0;
	/** Its lane carries a person's yes to its server. */
	approves = false;
	/** What it answers in place of its list. */
	list: McpToolCallResult | undefined;
	/** Each watch that was opened at it. */
	readonly watches: Array<{ uris: readonly string[]; closed: boolean }> = [];
	/** What its server names the commands that show one. */
	shows = ['clip-get'];

	open(): MountTransport {
		const body = (value: unknown): McpToolCallResult => ({ structuredContent: value });
		const tools = ['clip-list', ...this.shows, 'clip-note', 'clip-share'];
		return {
			connect: async () => {
				if (!this.up) throw new Error('No server');
				return {
					protocolVersion: '2025-11-25',
					resourcesSubscribe: true,
					...(this.approves ? { approvals: true } : {}),
				};
			},
			subscribeResources: async (uris) => {
				const watch = { uris, closed: false };
				this.watches.push(watch);
				return {
					acknowledged: [...uris],
					close: async () => {
						watch.closed = true;
					},
				};
			},
			listTools: () => Promise.reject(new Error('Discovery lists no tools')),
			listResources: async () =>
				Object.keys(this.pages).map((uri) => ({ uri, mimeType: 'text/html;profile=mcp-app' })),
			readResource: async (uri) => {
				this.reads++;
				return {
					contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: this.pages[uri] ?? '' }],
				};
			},
			callTool: async (tool, args, signal, meta) => {
				if (!this.up) throw new Error('No server');
				if (tool === 'afd-help')
					return body({
						success: true,
						data: {
							toolStrategy: 'hybrid',
							firstClassTools: tools,
							commands: tools.map((name) => ({ name })),
						},
					});
				if (tool === 'afd-detail')
					return body({
						success: true,
						data: (args as { command: string[] }).command.map((name) => ({
							name,
							found: true,
							callable: true,
							mutation: name === 'clip-note' || name === 'clip-share',
							...(name === 'clip-share' ? { approval: 'required' } : {}),
							inputSchema: { type: 'object', properties: { clip: { type: 'string' } } },
							...(this.shows.includes(name) ? this.says : {}),
						})),
					});
				const at = (meta?.['dev.loam/scope'] as { project?: string } | undefined)?.project;
				if (tool !== 'clip-list') this.calls.push([tool, args, at]);
				if (tool === 'clip-note') return body({ success: true, data: { noted: true } });
				const clips = this.held.get(at ?? '') ?? [];
				if (tool === 'clip-list' && this.list) return this.list;
				if (tool === 'clip-list')
					return body({
						success: true,
						data: { clips: clips.map(({ id, title }) => ({ id, title })) },
					});
				await Promise.race([
					this.gate,
					new Promise((_, reject) =>
						signal?.addEventListener('abort', () => reject(signal.reason))
					),
				]);
				if (this.answer) return this.answer;
				const clip = clips.find(({ id }) => id === (args as { clip?: string }).clip);
				return body(
					clip
						? { success: true, data: { ...clip, body: SECRET } }
						: {
								success: false,
								error: { code: 'CLIP_NOT_FOUND', message: `No such clip. ${SECRET}` },
							}
				);
			},
			close: async () => {},
		};
	}
}

const PACKAGE = 'apps/shelf/';
const kernels: LoamKernel[] = [];
afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

interface Options {
	store?: MemoryAdapter;
	journal?: MemoryJournalSink;
	open?: object | undefined;
	mount?: object | undefined;
	/** What the deployment says of the app, and the version it is written in. */
	entry?: object;
	deployed?: number;
	sandbox?: string | null;
	removed?: boolean;
	begun?: boolean;
	approves?: boolean;
	/** The host's save of a file that the page made. */
	download?: (name: string, file: Blob) => Promise<void>;
}

async function boot(shelf: Shelf, options: Options = {}) {
	const { store = new MemoryAdapter(), journal = new MemoryJournalSink() } = options;
	const packages = {
		[PACKAGE]: { manifest: manifestOf('open' in options ? options.open : OPEN, options.mount) },
	};
	const deployment = {
		deployment_version: options.deployed ?? 2,
		generation: 'test',
		workspace: { id: 'personal', name: 'Personal' },
		sandbox_origin: options.sandbox === undefined ? 'http://127.0.0.1:4999' : options.sandbox,
		apps: options.removed
			? []
			: [
					{
						instance: 'work',
						app: 'shelf',
						package: PACKAGE,
						prefix: 'work',
						audience: 'person',
						transport: 'http',
						route: 'mounts/work/mcp',
						views: true,
						commands: { 'work-clip-note': { expose: { palette: true } } },
						...options.entry,
					},
				],
	} as unknown as ProjectionV3;
	const { kernel } = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth: new MockAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'test',
		deployment,
		ports: {
			...createFixturePorts(packages),
			mountTransport: async () => shelf.open(),
			download: options.download,
		},
	} as unknown as Parameters<typeof createKernelParts>[0]);
	kernels.push(kernel);
	if (options.begun !== false) await kernel.startInstances();
	return { kernel, store, journal, packages, deployment };
}

/** An app that keeps `clips` in a project, which Loam has listed. */
async function started(
	clips: Array<{ id: string; title: string; about?: unknown }> = [{ id: 'a', title: 'Opening' }],
	options: Options = {}
) {
	const shelf = new Shelf();
	shelf.approves = options.approves ?? false;
	const booted = await boot(shelf, options);
	const { kernel } = booted;
	const atlas = (await kernel.call<{ id: string }>('project-create', { name: 'Atlas' })).data
		?.id as string;
	shelf.held.set(atlas, clips);
	expect((await kernel.call('document-sync', { project: atlas })).error).toBeUndefined();
	return { ...booted, shelf, atlas, documents: await listed(kernel, atlas) };
}

async function listed(kernel: LoamKernel, project: string): Promise<string[]> {
	const { data } = await kernel.call<{ documents: DocumentRecordV1[] }>('document-list', {
		project,
		sort: 'title',
	});
	return (data?.documents ?? []).map(({ id }) => id);
}

const show = async (
	kernel: LoamKernel,
	document: string | undefined,
	options?: { look?: boolean }
): Promise<DocumentPageV1> => {
	const shown = await kernel.documentPage?.(document as string, options);
	expect(shown).toBeDefined();
	return shown as DocumentPageV1;
};

const signIn = (kernel: LoamKernel, email = 'person@example.com') =>
	kernel.call('auth-sign-in', {
		method: 'credentials',
		email,
		password: 'x',
	});

/** What a host of the page hears of the call it shows. */
const heard = (shown: DocumentPageV1) => {
	const calls: LinkedCall[] = [];
	const stop = shown.slot?.view.onLinkedCall(PAGE, (call) => calls.push(call));
	return { calls, stop };
};

describe("D270: opening a connected app's document", () => {
	it('makes its tab, asking the app nothing, however that app stands', async () => {
		const { kernel, shelf, atlas, documents, store } = await started([
			{ id: 'a', title: 'Opening' },
			{ id: 'b', title: 'Closing' },
		]);
		const [closing, opening] = documents;
		await kernel.call('scope-set', { project: null });
		const opened = await kernel.call('document-open', { document: opening });
		expect(opened.data).toEqual({
			tab: expect.any(String),
			group: expect.any(String),
			scope: { from: { workspace: 'personal' }, to: { workspace: 'personal', project: atlas } },
		});
		const tab = { tab: expect.any(String), group: expect.any(String) };
		const opens = async (on: LoamKernel, document: string | undefined) =>
			expect((await on.call('document-open', { document })).data).toEqual(tab);
		// In a tab beside it, and without moving to it, as any document.
		expect(
			(await kernel.call('document-open', { document: closing, group: 'beside', preview: true }))
				.data
		).toEqual(tab);
		expect(
			(await kernel.call('document-open', { document: opening, stay: 'background' })).data
		).toEqual(tab);
		// Gone from its app, its app off, not connected, and removed.
		shelf.held.set(atlas, [{ id: 'b', title: 'Closing' }]);
		await kernel.call('document-sync', { project: atlas });
		await opens(kernel, opening);
		await kernel.call('workspace-app-set', { instance: 'work', enabled: false });
		await opens(kernel, closing);
		await kernel.call('workspace-app-set', { instance: 'work', enabled: true });
		shelf.up = false;
		await kernel.call('app-instance-refresh', { instance: 'work' });
		await opens(kernel, closing);
		await kernel.dispose();
		const without = await boot(shelf, { store, removed: true });
		await opens(without.kernel, closing);
		expect(shelf.calls).toEqual([]);
		// One that nobody has is not found.
		expect((await without.kernel.call('document-open', { document: 'nobody' })).success).toBe(
			false
		);
	});

	it('tells an agent of the tab alone, and asks the app nothing for it', async () => {
		const { kernel, shelf, atlas, documents } = await started();
		const opened = await kernel.agent.call(
			'document-open',
			{ document: documents[0] },
			{ scope: { workspace: 'personal', project: atlas } }
		);
		expect(opened.data).toEqual({
			tab: expect.any(String),
			group: expect.any(String),
			scope: { from: { workspace: 'personal' }, to: { workspace: 'personal', project: atlas } },
		});
		expect(shelf.calls).toEqual([]);
		expect(shelf.reads).toBe(0);
	});

	it('replays without the app, which is asked by no replay', async () => {
		const { kernel, shelf, documents, journal, packages, deployment } = await started();
		await kernel.call('document-open', { document: documents[0] });
		(await show(kernel, documents[0])).end?.();
		await kernel.dispose();
		const asked = shelf.calls.length;
		const mountTransport = vi.fn(async () => shelf.open());
		const { report } = await replayKernel(await journal.read(), {
			deployment,
			ports: { ...createFixturePorts(packages), mountTransport },
		});
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		expect(mountTransport).not.toHaveBeenCalled();
		expect(shelf.calls).toHaveLength(asked);
	});
});

describe('D270: what the tab shows', () => {
	it("is the page the app's server names, with the app's answer about that document", async () => {
		const { kernel, shelf, atlas, documents } = await started([
			{ id: 'My clip', title: 'Opening', about: 'The first' },
		]);
		const shown = await show(kernel, documents[0]);
		expect(shown).toMatchObject({ state: 'page', title: 'Opening', app: 'Shelf', type: 'Clip' });
		expect(shown.slot).toMatchObject({
			instance: 'work',
			uri: PAGE,
			scope: { workspace: 'personal', project: atlas },
		});
		expect(await shown.slot?.source.read(PAGE)).toEqual({ html: HTML });
		expect(shown.slot?.view.sandboxOrigin).toBe('http://127.0.0.1:4999');
		expect(shelf.calls).toEqual([['clip-get', { clip: 'My clip' }, atlas]]);
		const first = heard(shown);
		expect(first.calls).toMatchObject([
			{
				input: { clip: 'My clip' },
				result: {
					isError: false,
					structuredContent: { success: true, data: { title: 'Opening', body: SECRET } },
				},
			},
		]);
		// A page that starts again is told how the document is now.
		first.stop?.();
		(shelf.held.get(atlas) as Array<{ title: string }>)[0] = {
			id: 'My clip',
			title: 'New',
		} as never;
		const second = heard(shown);
		await vi.waitFor(() => expect(second.calls).toHaveLength(1));
		expect(second.calls[0]?.result.structuredContent).toMatchObject({ data: { title: 'New' } });
		expect([first.calls.length, shelf.calls.length]).toEqual([1, 2]);
	});

	it("keeps none of the app's answer in the journal, and only the code of a failure", async () => {
		const { kernel, shelf, atlas, documents, journal, store } = await started([
			{ id: 'a', title: 'Opening' },
			{ id: 'b', title: 'Closing' },
		]);
		const [, opening] = documents;
		await Promise.all([show(kernel, opening), show(kernel, documents[0])]);
		shelf.held.set(atlas, []);
		expect(await show(kernel, opening)).toMatchObject({
			state: 'failed',
			error: { message: `No such clip. ${SECRET}` },
		});
		shelf.answer = {
			structuredContent: { success: false, error: { code: `Oh no, ${SECRET}`, message: 'x' } },
		};
		await show(kernel, opening);
		const entries = await journal.read();
		const runs = entries.filter(({ command }) => command === 'work-clip-get');
		expect(runs.map(({ result }) => [result?.success, result?.error?.code])).toEqual([
			[true, undefined],
			[true, undefined],
			[false, 'CLIP_NOT_FOUND'],
			[false, 'MOUNT_TOOL_ERROR'],
		]);
		expect(runs[0]?.result?.data).toEqual({});
		expect(JSON.stringify(entries)).not.toContain(SECRET);
		expect(JSON.stringify((await store.list('document', {})).data)).not.toContain(SECRET);
		// What the page asks for itself later is kept as any page's call.
		shelf.answer = undefined;
		shelf.held.set(atlas, [{ id: 'a', title: 'Opening' }]);
		const shown = await show(kernel, opening);
		await shown.slot?.view.toolsCall({ name: 'clip-get', arguments: { clip: 'a' } });
		expect(JSON.stringify((await journal.read()).at(-1))).toContain(SECRET);
	});

	it.each([
		['the type names no command to show one', { open: undefined }, {}, false],
		['the server names no page for it', {}, { says: { mutation: false } }, true],
		['the deployment shows no pages', { entry: { views: false } }, {}, true],
		['the deployment has no place for them', { sandbox: null }, {}, true],
	])('is a preview where %s', async (_what, options, app, asks) => {
		const shelf = new Shelf();
		Object.assign(shelf, app);
		const { kernel } = await boot(shelf, options as Options);
		const atlas = (await kernel.call<{ id: string }>('project-create', { name: 'Atlas' })).data
			?.id as string;
		shelf.held.set(atlas, [{ id: 'a', title: 'Opening', about: 'The first' }]);
		await kernel.call('document-sync', { project: atlas });
		const [document] = await listed(kernel, atlas);
		const shown = await show(kernel, document);
		expect(shown).toEqual({
			state: 'preview',
			title: 'Opening',
			app: 'Shelf',
			type: 'Clip',
			changedAt: null,
			...(asks ? { summary: 'The first' } : {}),
		});
		expect(shelf.calls).toHaveLength(asks ? 1 : 0);
		expect(shelf.reads).toBe(0);
	});

	it('shows a summary as plain text on one line, cut without splitting a letter', async () => {
		const { kernel, shelf, atlas, documents } = await started([], {});
		shelf.says = { mutation: false };
		await kernel.call('app-instance-refresh', { instance: 'work' });
		expect(documents).toEqual([]);
		const of = async (about: unknown) => {
			shelf.held.set(atlas, [{ id: 'a', title: 'Opening', about }]);
			await kernel.call('document-sync', { project: atlas });
			return (await show(kernel, (await listed(kernel, atlas))[0])).summary;
		};
		expect(await of('<b>Bold</b>\n\n and\tplain')).toBe('<b>Bold</b> and plain');
		const long = await of(`${'x'.repeat(SUMMARY_MAX - 1)}\u{1F3AC}${'y'.repeat(9000)}`);
		expect(long).toBe('x'.repeat(SUMMARY_MAX - 1));
		for (const nothing of [undefined, 7, { a: 1 }, '', ' \u200b\n '])
			expect(await of(nothing), JSON.stringify(nothing)).toBeUndefined();
	});

	it('says which it is where the app cannot show it, and shows it once it can', async () => {
		const { kernel, shelf, atlas, documents, store } = await started([
			{ id: 'a', title: 'Opening' },
			{ id: 'b', title: 'Closing' },
		]);
		const [closing, opening] = documents;
		const state = async (document = opening, on = kernel) => {
			const { state: full } = await show(on, document);
			expect((await show(on, document, { look: true })).state).toBe(full);
			return full;
		};
		expect(await state()).toBe('page');
		await kernel.call('workspace-app-set', { instance: 'work', enabled: false });
		expect(await state()).toBe('off');
		await kernel.call('workspace-app-set', { instance: 'work', enabled: true });
		expect(await state()).toBe('page');
		shelf.up = false;
		const { calls } = shelf;
		const before = calls.length;
		// Nothing has noticed yet: the call itself finds out.
		expect((await show(kernel, opening)).state).toBe('lost');
		await kernel.call('app-instance-refresh', { instance: 'work' });
		expect(await state()).toBe('lost');
		shelf.up = true;
		await kernel.call('app-instance-refresh', { instance: 'work' });
		expect(await state()).toBe('page');
		shelf.held.set(atlas, [{ id: 'b', title: 'Closing' }]);
		await kernel.call('document-sync', { project: atlas });
		expect(await state()).toBe('gone');
		expect(await state(closing)).toBe('page');
		expect(calls.length).toBe(before + 2);
		await kernel.dispose();

		const later = await boot(shelf, { store, begun: false });
		expect(await state(closing, later.kernel)).toBe('waiting');
		await later.kernel.dispose();
		const without = await boot(shelf, { store, removed: true });
		expect(await show(without.kernel, closing)).toMatchObject({
			state: 'removed',
			title: 'Closing',
		});
	});

	it('is told by a look that the last ask did not reach the app', async () => {
		const { kernel, shelf, atlas, documents } = await started();
		shelf.up = false;
		await kernel.call('document-sync', { project: atlas });
		expect((await show(kernel, documents[0], { look: true })).state).toBe('lost');
		shelf.up = true;
		await kernel.call('document-sync', { project: atlas });
		expect((await show(kernel, documents[0], { look: true })).state).toBe('page');
		expect(shelf.calls).toEqual([]);
	});

	it.each([
		['changes something', { mutation: true }],
		['asks a person first', { mutation: false, approval: 'required' }],
		['deletes something', { mutation: false, destructive: true }],
	])('is why, where the server says that its command %s', async (_what, says) => {
		const { kernel, shelf, documents } = await started();
		shelf.says = { toolMeta: { ui: { resourceUri: PAGE } }, ...says };
		await kernel.call('app-instance-refresh', { instance: 'work' });
		const shown = await show(kernel, documents[0]);
		expect(shown.state).toBe('failed');
		expect(shown.error?.message).toContain('Loam does not run it to show documents');
		expect(shown.error?.suggestion).toContain('only reads');
		expect(shelf.calls).toEqual([]);
	});

	it('is why, where the page cannot be had, or the app takes too long', async () => {
		const { kernel, shelf, documents } = await started();
		for (const pages of [{}, { [PAGE]: 'x'.repeat(2 * 1024 * 1024 + 1) }]) {
			shelf.pages = pages as Record<string, string>;
			const shown = await show(kernel, documents[0]);
			expect([shown.state, shown.slot]).toEqual(['failed', undefined]);
			expect(shown.error?.message).toBe('Shelf did not send its page for the document');
		}
		shelf.pages = { [PAGE]: HTML };
		shelf.gate = new Promise(() => {});
		const timeout = vi
			.spyOn(AbortSignal, 'timeout')
			.mockImplementation((ms) =>
				ms === OPEN_DEADLINE_MS ? AbortSignal.abort() : new AbortController().signal
			);
		const slow = await show(kernel, documents[0]);
		timeout.mockRestore();
		expect(slow).toMatchObject({
			state: 'failed',
			error: { message: 'Shelf did not answer within 15 seconds' },
		});
	});
});

describe("D270: what a document's page may do", () => {
	it("calls its app's tools as the person, in the document's project wherever the person is", async () => {
		const { kernel, shelf, atlas, documents } = await started();
		const shown = await show(kernel, documents[0]);
		await kernel.call('scope-set', { project: null });
		shelf.calls.length = 0;
		const done = await shown.slot?.view.toolsCall({ name: 'clip-note', arguments: { clip: 'a' } });
		expect(done?.isError).toBe(false);
		expect(shelf.calls).toEqual([['clip-note', { clip: 'a' }, atlas]]);
		for (const name of ['document-open', 'work-clip-note'])
			await expect(shown.slot?.view.toolsCall({ name, arguments: {} })).rejects.toMatchObject({
				code: 'VIEW_CALL_REFUSED',
			});
	});

	it('asks the person before a call its server holds for one, as the page of the app in the rail does', async () => {
		const { kernel, shelf, documents } = await started(undefined, {
			approves: true,
			entry: {
				approvals: 'shell',
				commands: {
					'work-clip-share': {
						expose: { palette: true },
						preview: { command: 'work-clip-get', input: ['clip'] },
					},
				},
			},
		});
		const shown = await show(kernel, documents[0]);
		shelf.calls.length = 0;
		const asked = await shown.slot?.view.toolsCall({
			name: 'clip-share',
			arguments: { clip: 'a' },
		});
		expect(asked).toMatchObject({
			isError: true,
			structuredContent: { success: false, error: { code: 'CONFIRMATION_PENDING' } },
		});
		expect(shelf.calls.map(([tool]) => tool)).not.toContain('clip-share');
		const inbox = await kernel.call('notification-list');
		expect(JSON.stringify(inbox.data)).toContain('work-clip-share');
	});

	it('is nothing once its tab has closed, its app is off, or another person has signed in', async () => {
		const { kernel, shelf, documents } = await started([
			{ id: 'a', title: 'Opening' },
			{ id: 'b', title: 'Closing' },
		]);
		const note = { name: 'clip-note', arguments: { clip: 'a' } };
		const [one, two] = await Promise.all(documents.map((each) => show(kernel, each)));
		shelf.calls.length = 0;
		one?.end?.();
		await expect(one?.slot?.view.toolsCall(note)).rejects.toMatchObject({
			code: 'VIEW_RESOURCE_UNAVAILABLE',
		});
		// The other tab's is its own.
		expect((await two?.slot?.view.toolsCall(note))?.isError).toBe(false);
		await kernel.call('workspace-app-set', { instance: 'work', enabled: false });
		await expect(two?.slot?.view.toolsCall(note)).rejects.toMatchObject({
			code: 'VIEW_RESOURCE_UNAVAILABLE',
		});
		await kernel.call('workspace-app-set', { instance: 'work', enabled: true });
		const { calls } = heard(two as DocumentPageV1);
		expect(calls).toHaveLength(1);
		await signIn(kernel);
		const { length } = shelf.calls;
		await expect(two?.slot?.view.toolsCall(note)).rejects.toMatchObject({
			code: 'VIEW_RESOURCE_UNAVAILABLE',
		});
		const after = heard(two as DocumentPageV1);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(after.calls).toEqual([]);
		// Nothing of any kind ran in the new person's name.
		expect(shelf.calls).toHaveLength(length);
	});

	it('is not given to a person who signed in while the app was asked', async () => {
		const { kernel, shelf, documents } = await started();
		let release = () => {};
		shelf.gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const asked = show(kernel, documents[0]);
		await vi.waitFor(() => expect(shelf.calls).toHaveLength(1));
		await signIn(kernel);
		release();
		const shown = await asked;
		expect([shown.state, shown.slot]).toEqual(['failed', undefined]);
	});
});

/** What another window writes in the store both share. No event of it comes to this one. */
const ELSEWHERE: Array<
	[string, (store: MemoryAdapter, atlas: string, document: string) => Promise<unknown>, string]
> = [
	[
		'closed the project to the person',
		(store, atlas) =>
			store.update('project', atlas, { access: { mode: 'restricted', members: ['somebody'] } }),
		'failed',
	],
	[
		'turned the app off',
		(store) => store.update('workspace-app', 'work', { overrides: { enabled: false } }),
		'off',
	],
	[
		'sent the app to another address',
		(store) => store.update('workspace-app', 'work', { route: 'mounts/other/mcp' }),
		'off',
	],
	[
		'found the document gone',
		(store, _atlas, document) =>
			store.update('document', document, { source: { id: 'a', updatedAt: null, goneAt: 5 } }),
		'gone',
	],
];

describe('D270: a page is given, and goes on, only as things stand in the store', () => {
	it.each(ELSEWHERE)(
		'gives no page and no words of the app where another window %s while the app was asked',
		async (_what, change, state) => {
			for (const paged of [true, false]) {
				const { kernel, shelf, store, atlas, documents } = await started([
					{ id: 'a', title: 'Opening', about: 'The first' },
				]);
				if (!paged) {
					shelf.says = { mutation: false };
					await kernel.call('app-instance-refresh', { instance: 'work' });
				}
				let release = () => {};
				shelf.gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				const asked = show(kernel, documents[0]);
				await vi.waitFor(() => expect(shelf.calls).toHaveLength(1));
				await change(store, atlas, documents[0] as string);
				release();
				const shown = await asked;
				expect([shown.state, shown.slot, shown.summary]).toEqual([state, undefined, undefined]);
			}
		}
	);

	it('gives none for a document that another window moved, and ends one that shows', async () => {
		const { kernel, shelf, store, documents } = await started([
			{ id: 'a', title: 'Opening' },
			{ id: 'b', title: 'Closing' },
		]);
		const other = (await kernel.call<{ id: string }>('project-create', { name: 'Borealis' })).data
			?.id as string;
		const showing = await show(kernel, documents[1]);
		let release = () => {};
		shelf.gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const asked = show(kernel, documents[0]);
		await vi.waitFor(() => expect(shelf.calls).toHaveLength(2));
		for (const document of documents)
			await store.update('document', document, {
				scope: { workspace: 'personal', project: other },
			});
		release();
		const shown = await asked;
		expect([shown.state, shown.slot]).toEqual(['failed', undefined]);
		expect(shown.error?.suggestion).toBe('Try again');
		await expect(
			showing.slot?.view.toolsCall({ name: 'clip-note', arguments: { clip: 'b' } })
		).rejects.toMatchObject({ code: 'VIEW_RESOURCE_UNAVAILABLE' });
		expect(shelf.calls).toHaveLength(2);
	});

	it('tells nothing of a document in a project closed to the person, not that it is gone', async () => {
		const { kernel, shelf, store, atlas, documents } = await started();
		shelf.held.set(atlas, []);
		await kernel.call('document-sync', { project: atlas });
		await ELSEWHERE[0]?.[1](store, atlas, '');
		for (const look of [true, false]) {
			const shown = await show(kernel, documents[0], { look });
			expect(shown).toMatchObject({ state: 'failed', title: '', app: '', type: '' });
			expect(JSON.stringify(shown)).not.toContain('Opening');
		}
		expect(shelf.calls).toEqual([]);
	});

	it('asks the app nothing in the name of a person who signed in while Loam looked', async () => {
		for (const table of ['document', 'workspace-app']) {
			const { kernel, shelf, store, documents } = await started();
			let release: (() => void) | undefined;
			const get = store.get.bind(store);
			store.get = (async (of: string, id: string) => {
				if (of === table && !release)
					await new Promise<void>((resolve) => {
						release = resolve;
					});
				return get(of, id);
			}) as typeof store.get;
			const asked = show(kernel, documents[0]);
			await vi.waitFor(() => expect(release).toBeDefined());
			await signIn(kernel);
			release?.();
			expect(await asked, table).toMatchObject({
				state: 'failed',
				error: { message: 'Who is signed in changed before the document opened' },
			});
			expect(shelf.calls, table).toEqual([]);
		}
	});

	it('is not asked for again by a page that has ended, or whose person has left', async () => {
		for (const over of ['its tab closed', 'another person signed in']) {
			const { kernel, shelf, documents } = await started();
			const shown = await show(kernel, documents[0]);
			heard(shown);
			shelf.calls.length = 0;
			if (over === 'its tab closed') shown.end?.();
			else await signIn(kernel);
			const { calls } = heard(shown);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect([calls, shelf.calls], over).toEqual([[], []]);
		}
	});

	it.each(ELSEWHERE)(
		'asks its app nothing more, and ends its watches, once another window %s',
		async (_what, change) => {
			const { kernel, shelf, store, atlas, documents } = await started();
			const shown = await show(kernel, documents[0]);
			const view = shown.slot?.view;
			heard(shown);
			await view?.resourcesSubscribe?.({ uri: 'shelf://clips' });
			expect(shelf.watches).toMatchObject([{ closed: false }]);
			await change(store, atlas, documents[0] as string);
			shelf.calls.length = shelf.reads = 0;
			const closed = { code: 'VIEW_RESOURCE_UNAVAILABLE' };
			await expect(
				view?.toolsCall({ name: 'clip-note', arguments: { clip: 'a' } })
			).rejects.toMatchObject(closed);
			await expect(view?.resourcesRead({ uri: PAGE })).rejects.toMatchObject(closed);
			await expect(view?.resourcesSubscribe?.({ uri: 'shelf://b' })).rejects.toMatchObject(closed);
			expect(shelf.watches).toMatchObject([{ closed: true }]);
			// A page that starts again hears why, and its app is not asked.
			const { calls } = heard(shown);
			await vi.waitFor(() => expect(calls).toHaveLength(1));
			expect(calls[0]?.result.isError).toBe(true);
			expect([shelf.calls, shelf.reads]).toEqual([[], 0]);
		}
	);

	/** Atlas with a clip whose page shows here, and another window with a kernel of its own on the same store. */
	async function windows() {
		const made = await started();
		const { kernel, shelf, atlas, store, documents } = made;
		const shown = await show(kernel, documents[0]);
		const { calls } = heard(shown);
		expect(calls).toHaveLength(1);
		await shown.slot?.view.resourcesSubscribe?.({ uri: 'shelf://clips' });
		const second = await boot(shelf, { store });
		shelf.calls.length = shelf.reads = 0;
		return { ...made, shown, other: second.kernel, note: { clip: 'a' }, atlas };
	}

	it('asks nothing for the page once another window closed its project to the person (#6170)', async () => {
		const { shown, other, atlas, shelf, kernel, note, documents, journal, packages, deployment } =
			await windows();
		await signIn(other, 'other@example.com');
		const closed = await other.call('project-update', {
			project: atlas,
			access: { mode: 'restricted', members: ['mock-user-other@example.com'] },
		});
		expect(closed.error).toBeUndefined();
		const view = shown.slot?.view;
		for (const asked of [
			view?.toolsCall({ name: 'clip-get', arguments: note }),
			view?.toolsCall({ name: 'clip-note', arguments: note }),
			view?.resourcesRead({ uri: PAGE }),
			view?.resourcesSubscribe?.({ uri: 'shelf://b' }),
		])
			await expect(asked).rejects.toMatchObject({ code: 'VIEW_RESOURCE_UNAVAILABLE' });
		// Its tab says that of the project, and nothing of the document or its app.
		for (const look of [true, false]) {
			const now = await show(kernel, documents[0], { look });
			expect(now).toMatchObject({ state: 'failed', title: '', app: '', type: '' });
			expect(JSON.stringify(now)).not.toMatch(/Opening|Shelf|Clip/);
		}
		expect([shelf.calls, shelf.reads]).toEqual([[], 0]);
		expect(shelf.watches).toMatchObject([{ closed: true }]);
		const { report } = await replayKernel(await journal.read(), {
			deployment,
			ports: createFixturePorts(packages),
		});
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
	});

	it('goes on reading, and changes nothing, once another window archived its project (#6170)', async () => {
		const { shown, other, atlas, shelf, kernel, note, documents, journal, packages, deployment } =
			await windows();
		expect((await other.call('project-archive', { project: atlas })).error).toBeUndefined();
		const view = shown.slot?.view;
		await expect(view?.toolsCall({ name: 'clip-note', arguments: note })).rejects.toMatchObject({
			message: "The project 'Atlas' is archived, so nothing in it can change",
			suggestion: expect.stringContaining('project-restore'),
		});
		expect(shelf.calls).toEqual([]);
		expect((await view?.toolsCall({ name: 'clip-get', arguments: note }))?.isError).toBe(false);
		expect((await view?.resourcesRead({ uri: PAGE }))?.contents).toHaveLength(1);
		expect(shelf.watches).toMatchObject([{ closed: false }]);
		expect((await show(kernel, documents[0])).state).toBe('page');
		// Restored there, it may change again.
		expect((await other.call('project-restore', { project: atlas })).error).toBeUndefined();
		expect((await view?.toolsCall({ name: 'clip-note', arguments: note }))?.isError).toBe(false);
		const { report } = await replayKernel(await journal.read(), {
			deployment,
			ports: createFixturePorts(packages),
		});
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
	});

	/** Two tools of one server that read alike, which the manifest names apart. */
	const TWO = {
		tools: [
			{ tool: 'clip-list' },
			{ tool: 'clip-get', effects: ['inspect'] },
			{ tool: 'Clip_Get', effects: ['inspect'], name: 'other' },
		],
	};
	it.each([
		['as its manifest does, with another named before it', ['Clip_Get', 'clip-get'], TWO],
		['as its manifest does, with another named after it', ['clip-get', 'Clip_Get'], TWO],
		['another way, where it has no other', ['Clip_Get'], undefined],
		['another way, which the manifest names as another tool', ['Clip_Get'], TWO],
	])('runs the command that its server spells %s (#6172)', async (_how, shows, mount) => {
		const shelf = new Shelf();
		shelf.shows = shows;
		const { kernel } = await boot(shelf, { mount });
		const atlas = (await kernel.call<{ id: string }>('project-create', { name: 'Atlas' })).data
			?.id as string;
		shelf.held.set(atlas, [{ id: 'a', title: 'Opening' }]);
		await kernel.call('document-sync', { project: atlas });
		const shown = await show(kernel, (await listed(kernel, atlas))[0]);
		const runs = shows.includes('clip-get') ? 'clip-get' : mount ? undefined : 'Clip_Get';
		expect([shown.state, shelf.calls.map(([tool]) => tool)]).toEqual(
			runs ? ['page', [runs]] : ['failed', []]
		);
	});

	it('ends the watches of its page as its app is turned off here', async () => {
		const { kernel, shelf, documents } = await started();
		const shown = await show(kernel, documents[0]);
		await shown.slot?.view.resourcesSubscribe?.({ uri: 'shelf://clips' });
		await kernel.call('document-list');
		expect(shelf.watches).toMatchObject([{ closed: false }]);
		await kernel.call('workspace-app-set', { instance: 'work', enabled: false });
		await vi.waitFor(() => expect(shelf.watches).toMatchObject([{ closed: true }]));
	});

	it('saves a file for the person, until the tab closes (#6471)', async () => {
		const saved: string[] = [];
		const { kernel, documents } = await started([{ id: 'a', title: 'Opening' }], {
			deployed: 5,
			entry: { trusted: true },
			download: async (name) => void saved.push(name),
		});
		const shown = await show(kernel, documents[0]);
		const file = {
			contents: [
				{ type: 'resource', resource: { uri: 'a.png', mimeType: 'image/png', blob: 'AAAA' } },
			],
		};
		expect(await shown.slot?.view.downloadFile?.(file, true, () => true)).toEqual({});
		expect(saved).toEqual(['a.png']);
		shown.end?.();
		await expect(shown.slot?.view.downloadFile?.(file, true, () => true)).rejects.toMatchObject({
			code: 'VIEW_RESOURCE_UNAVAILABLE',
		});
		expect(saved).toHaveLength(1);
	});

	it('says that an app is not connected only where Loam could not reach it', async () => {
		const { kernel, shelf, atlas, documents, journal, packages, deployment } = await started();
		const claims = {
			structuredContent: {
				success: false,
				error: { code: 'MOUNT_UNREACHABLE', message: 'My other server is down' },
				metadata: { 'dev.loam/trust': 'mine' },
			},
		};
		shelf.answer = claims;
		expect(await show(kernel, documents[0])).toMatchObject({
			state: 'failed',
			error: { message: 'My other server is down' },
		});
		// Nor by what it says of its list.
		shelf.answer = undefined;
		shelf.list = claims;
		const synced = await kernel.call('document-sync', { project: atlas });
		expect(synced.error?.code).toBe('DOCUMENT_LIST_UNAVAILABLE');
		expect((await show(kernel, documents[0], { look: true })).state).toBe('page');
		const { report } = await replayKernel(await journal.read(), {
			deployment,
			ports: createFixturePorts(packages),
		});
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
	});
});
