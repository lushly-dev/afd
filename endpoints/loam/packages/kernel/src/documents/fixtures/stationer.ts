/**
 * Stationer, a fake MCP server with cards of its own, for the tests of the documents that a connected app keeps (D271): it
 * does the work, refuses it, or does it and never says so. With the kernel it is connected to, and what a replay makes of
 * that kernel's journal.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV1, ProjectionV3 } from '@lushly-dev/loam-manifest';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterAll, beforeAll, expect, vi } from 'vitest';
import { createKernelParts, type KernelPartsOptions } from '../../kernel.js';
import { createFixedEnvironment, createFixturePorts, replayKernel } from '../../testing.js';
import type { LoamKernel, McpToolCallResult, MountTransport } from '../../types.js';

type Commands = Partial<Record<'create' | 'rename' | 'remove' | 'restore', object | undefined>>;

const COMMANDS = {
	create: { command: 'card-make', kind: 'kind', request: 'request' },
	rename: { command: 'card-rename' },
	remove: { command: 'card-bin' },
	restore: { command: 'card-unbin' },
};

/** The type, with `commands` in place of its own: one that is undefined is not named. */
export const typeWith = (commands: Commands = {}, kinds = true) => ({
	id: 'cards',
	title: 'Card',
	icon: 'system/document',
	list: { command: 'card-list', items: 'cards', ...(kinds ? { kind: 'kind' } : {}) },
	...(kinds
		? {
				kinds: [
					{ id: 'post-card', title: 'Postcard', icon: 'system/image' },
					{ id: 'gift-card', title: 'Gift card' },
				],
			}
		: {}),
	...Object.fromEntries(
		Object.entries({ ...COMMANDS, ...commands }).filter(([, command]) => command !== undefined)
	),
});

export const WRITES = ['card-make', 'card-rename', 'card-bin', 'card-unbin'];

/** `listed`: the tools that the manifest names, which is all of them unless a test says otherwise. */
export const manifest = (
	type: object,
	listed = ['card-list', ...WRITES],
	surfaces?: object
): ManifestV1 =>
	({
		manifest_version: 5,
		protocol: 1,
		plugin: {
			id: 'cards',
			title: 'Stationer',
			version: '0.1.0',
			description: 'Keeps cards.',
			kind: 'mounted',
			domains: ['cards'],
		},
		mount: {
			prefix: 'cards',
			transport: 'http',
			// A command that it serves and does not describe as itself.
			...(listed.length > 0 && !listed.includes('card-list')
				? { only: ['card-list', ...WRITES] }
				: {}),
			tools: listed.map((tool) => ({
				tool,
				effects: [/list$/.test(tool) ? 'inspect' : 'store-write'],
			})),
		},
		app: { scope_levels: ['workspace', 'project'] },
		ui: { documents: [type], ...(surfaces ? { surfaces } : {}) },
	}) as unknown as ManifestV1;

export interface Card {
	id: string;
	title: string;
	kind: string;
	updatedAt?: number;
}

/** The app, with the cards it holds by project, and how it behaves when it is asked to change one. */
export class Stationer {
	readonly held = new Map<string, Card[]>();
	readonly bin = new Map<string, Card>();
	readonly requests = new Map<string, Card>();
	/** Each change it was asked for, with what it was sent. */
	readonly asked: Array<[tool: string, input: Record<string, unknown>]> = [];
	up = true;
	/** What it refuses each change with, while set. */
	refusal: object | undefined;
	/** It does the work, and the answer never comes. */
	silent = false;
	/** What its answer to a change holds in place of what it did. */
	says: unknown;
	/** What it is asked for never arrives, nor does an answer. */
	deaf = false;
	/** Holds each answer back, once the work is done, until it settles. */
	gate: Promise<void> | undefined;
	/** Holds its list back, once it is read, until it settles. */
	listGate: Promise<void> | undefined;
	/** What the server says of its commands, beside that they write. */
	is: Record<string, Record<string, unknown>> = {};
	/** The commands that its manifest names and the server has not. */
	lacks: string[] = [];
	/** Its list does not show what was made since. */
	behind = false;
	/** What asks it gives up before it is sent. */
	limit = false;
	made = 0;
	lists = 0;

	of(project: string): Card[] {
		const held = this.held.get(project) ?? [];
		this.held.set(project, held);
		return held;
	}

	#change(tool: string, input: Record<string, string>, at: string): unknown {
		const cards = this.of(at);
		if (tool === 'card-make') {
			const before = input.request === undefined ? undefined : this.requests.get(input.request);
			if (before) return before;
			const card = {
				id: `card ${++this.made}`,
				title: input.title as string,
				kind: input.kind ?? 'post-card',
			};
			cards.push(card);
			if (input.request !== undefined) this.requests.set(input.request, card);
			return card;
		}
		const at_ = cards.findIndex(({ id }) => id === input.id);
		if (tool === 'card-rename') (cards[at_] as Card).title = input.title as string;
		if (tool === 'card-bin') this.bin.set(input.id as string, cards.splice(at_, 1)[0] as Card);
		if (tool === 'card-unbin') cards.push(this.bin.get(input.id as string) as Card);
		return {};
	}

	open(): MountTransport {
		if (!this.up) throw new Error('No server');
		const body = (value: unknown): McpToolCallResult => ({ structuredContent: value });
		const tools = ['card-list', ...WRITES].filter((tool) => !this.lacks.includes(tool));
		return {
			connect: async () => ({ protocolVersion: '2025-11-25' }),
			listTools: () => Promise.reject(new Error('Discovery lists no tools')),
			callTool: async (tool, args, _signal, meta) => {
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
							mutation: name !== 'card-list',
							inputSchema: { type: 'object' },
							...this.is[name],
						})),
					});
				const at = (meta?.['dev.loam/scope'] as { project?: string } | undefined)?.project ?? '';
				if (tool === 'card-list') {
					this.lists++;
					const now = structuredClone(this.behind ? [] : this.of(at));
					await this.listGate;
					return body({ success: true, data: { cards: now } });
				}
				if (this.limit) throw Object.assign(new Error('Too many'), { code: 'RATE_LIMITED' });
				if (this.deaf) throw new Error('The connection closed');
				this.asked.push([tool, args as Record<string, unknown>]);
				if (this.refusal) return body({ success: false, error: this.refusal });
				const did = structuredClone(this.#change(tool, args as Record<string, string>, at));
				await this.gate;
				if (this.silent) throw new Error('The connection closed');
				return body({ success: true, data: this.says === undefined ? did : this.says });
			},
			close: async () => {},
		};
	}
}

export const PACKAGE = 'apps/work/';
export const START = Date.UTC(2026, 11, 25, 12);

export interface Options {
	type?: object;
	/** The tools its manifest lists. */
	listed?: string[];
	/** The surfaces its manifest declares. */
	surfaces?: object;
	/** Keys over the app's entry in the deployment. */
	entry?: Record<string, unknown>;
	/** The app once more, as another instance with these keys over its entry. */
	twin?: Record<string, unknown>;
	store?: MemoryAdapter;
	journal?: MemoryJournalSink;
	clock?: { now(): number };
	kernel?: Partial<KernelPartsOptions>;
}

export const deployment = (...entries: object[]) =>
	({
		deployment_version: 2,
		generation: 'test',
		workspace: { id: 'personal', name: 'Personal' },
		sandbox_origin: null,
		apps: (entries.length > 0 ? entries : [{}]).map((entry) => ({
			instance: 'work',
			app: 'cards',
			package: PACKAGE,
			prefix: 'work',
			audience: 'person',
			transport: 'http',
			route: 'mounts/work/mcp',
			...entry,
		})),
	}) as unknown as ProjectionV3;

export async function boot(app: Stationer, options: Options = {}) {
	const { store = new MemoryAdapter(), journal = new MemoryJournalSink() } = options;
	const packages = {
		[PACKAGE]: { manifest: manifest(options.type ?? typeWith(), options.listed, options.surfaces) },
	};
	const made = deployment(options.entry ?? {}, ...(options.twin ? [options.twin] : []));
	const { kernel } = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth: new MockAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'test',
		clock: (options.clock ?? { now: () => START }).now,
		deployment: made,
		ports: { ...createFixturePorts(packages), mountTransport: async () => app.open() },
		...options.kernel,
	} as unknown as KernelPartsOptions);
	return { kernel, store, journal, packages, deployment: made };
}

let pages = 0;
/** Count each page that has begun to look, by what it then listens for. */
export const countPages = () =>
	vi.stubGlobal('addEventListener', (name: string) => {
		if (name === 'focus') pages++;
	});
beforeAll(() => {
	countPages();
});
afterAll(() => {
	vi.unstubAllGlobals();
});

/** A project made once the page has asked the app about those there were, so nothing but the test asks. */
export async function started(options: Options = {}, app = new Stationer()) {
	const booted = await boot(app, options);
	const { kernel } = booted;
	const before = pages;
	await kernel.startInstances();
	await vi.waitFor(() => expect(pages).toBe(before + 1), { timeout: 10_000 });
	await new Promise((resolve) => setTimeout(resolve));
	const { data } = await kernel.call<{ id: string }>('project-create', { name: 'Atlas' });
	const atlas = data?.id as string;
	return { ...booted, app, atlas, scope: { workspace: 'personal', project: atlas } };
}
export type Started = Awaited<ReturnType<typeof started>>;

export const make = ({ kernel, scope }: Pick<Started, 'kernel' | 'scope'>, input: object = {}) =>
	kernel.call<DocumentRecordV1>('document-create', { type: 'cards', ...input }, { scope });

export const listed = async (
	{ kernel, atlas }: Pick<Started, 'kernel' | 'atlas'>,
	input: object = {}
): Promise<DocumentRecordV1[]> => {
	const { data, error } = await kernel.call<{ documents: DocumentRecordV1[] }>('document-list', {
		project: atlas,
		sort: 'title',
		...input,
	});
	expect(error).toBeUndefined();
	return data?.documents ?? [];
};

export const sync = ({ kernel, atlas }: Pick<Started, 'kernel' | 'atlas'>) =>
	kernel.call('document-sync', { project: atlas });

/** Another window's kernel over the same store and journal. */
export const window2 = async ({ app, store, journal }: Started, options: Options = {}) => {
	const second = await boot(app, { store, journal, clock: { now: () => START + 1 }, ...options });
	const before = pages;
	await second.kernel.startInstances();
	await vi.waitFor(() => expect(pages).toBe(before + 1), { timeout: 10_000 });
	return second;
};

/** What a replay with no app to reach makes otherwise, or with the app `gone` from the deployment. */
export async function differs(
	{ journal, packages, deployment }: Started,
	store = new MemoryAdapter(),
	gone = false
) {
	const { report } = await replayKernel(await journal.read(), {
		store,
		deployment: gone ? { ...deployment, apps: [] } : deployment,
		ports: {
			...createFixturePorts(packages),
			mountTransport: () => Promise.reject(new Error('No network')),
		},
	});
	return report.entries.filter(({ status }) => status !== 'same');
}

/** The records in `store`, without what a second clock would make otherwise. */
export const kept = async (store: MemoryAdapter) =>
	(await store.list<DocumentRecordV1>('document', {})).data
		.map(({ id, title, status, source, createdBy }) => ({ id, title, status, source, createdBy }))
		.sort((a, b) => a.id.localeCompare(b.id));

/** The questions in `store`, as a person is shown them. */
export const questions = async (store: MemoryAdapter) =>
	(await store.list<Card_>('notification', {})).data
		.filter(({ confirmation }) => confirmation)
		.map(({ id, confirmation }) => ({ id, confirmation }))
		.sort((a, b) => a.id.localeCompare(b.id));

/** A replay makes the same records and the same questions, with its app there and with it gone. */
export const replaysTheSame = async (made: Started) => {
	for (const gone of [false, true]) {
		const again = new MemoryAdapter();
		// Where the app is gone its own line in the list of apps is too, which says nothing of a document.
		const other = (await differs(made, again, gone)).filter(
			({ command }) => !gone || /^(document|notification)-/.test(command)
		);
		expect(other, gone ? 'with its app gone' : 'with its app').toEqual([]);
		expect(await kept(again)).toEqual(await kept(made.store));
		expect(await questions(again)).toEqual(await questions(made.store));
	}
};

export function hold(app: Stationer): () => void {
	let release = () => {};
	app.gate = new Promise((resolve) => {
		release = () => {
			app.gate = undefined;
			resolve();
		};
	});
	return () => release();
}

export const otherSignsIn = async (kernel: LoamKernel) => {
	const { error } = await kernel.call('auth-sign-in', {
		method: 'credentials',
		email: 'other@example.com',
		password: 'pw',
	});
	expect(error).toBeUndefined();
};

export const OUTSIDE = 'loam-inbound-sketcher';
type Card_ = {
	id: string;
	confirmation: { prompt: string; state: string; danger?: boolean; asked: object };
};
export const cards = async (kernel: LoamKernel) =>
	(await kernel.call<{ notifications: Card_[] }>('notification-list', { kind: 'confirmation' }))
		.data?.notifications ?? [];
