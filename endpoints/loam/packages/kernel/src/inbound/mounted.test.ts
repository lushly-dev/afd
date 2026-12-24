/**
 * Connected apps over the desktop's inbound endpoint (#5633; phase 6 specification, 10.8): an agent outside Loam lists
 * and calls the same commands Loam's own agent reaches, in a project's scope, under the same rules, confirmations,
 * labels and journal. An app that is closed to agents, disabled or unable to open in the scope is not listed; one that is
 * not trusted is described in Loam's words, and asks whatever the person's rules say; and a reply meant for a writer that
 * sees nothing else is withheld.
 */
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
	ALL,
	asked,
	data,
	disposeAll,
	type SetupOptions,
	setup,
	trust,
} from '../copilot/fixtures/trusted-app.js';
import { inboundRules } from '../late/mcp-options.js';
import type { ScopeV1 } from '../scope/records.js';
import type { LoamKernel } from '../types.js';
import {
	createInboundDispatcher,
	INBOUND_AGENT,
	INBOUND_LABELS_KEY,
	type InboundDispatcherV1,
	type InboundLabelsV1,
} from './index.js';

afterEach(disposeAll);

async function connect(options: SetupOptions = {}) {
	const made = await setup(options);
	const inbound = createInboundDispatcher({
		agent: made.kernel.agent,
		commands: () => made.parts.inboundCommands(),
	});
	return { ...made, inbound };
}

let next = 0;
async function ask(
	inbound: InboundDispatcherV1,
	method: string,
	params?: unknown,
	client = 'sketcher'
) {
	const answer = await inbound.handle({ jsonrpc: '2.0', id: ++next, method, params }, client);
	return (answer as { result: Record<string, unknown> }).result;
}

const meta = (scope?: ScopeV1) => (scope ? { _meta: { 'dev.loam/scope': scope } } : {});

type Answer = {
	success: boolean;
	data?: unknown;
	error?: { code: string; message: string; details?: Record<string, unknown> };
	[INBOUND_LABELS_KEY]: InboundLabelsV1;
};

const use = async (
	inbound: InboundDispatcherV1,
	name: string,
	args: Record<string, unknown> = {},
	scope?: ScopeV1,
	client?: string
) =>
	(await ask(inbound, 'tools/call', { name, arguments: args, ...meta(scope) }, client))
		.structuredContent as Answer;

/** The connected apps' commands a client is listed. */
const listed = async (inbound: InboundDispatcherV1, scope?: ScopeV1) =>
	((await ask(inbound, 'tools/list', meta(scope))).tools as Array<{ name: string }>)
		.map(({ name }) => name)
		.filter((name) => /^(?:pictures|post)-/.test(name))
		.sort();

/** The same, as Loam's own agent has them. */
const own = (kernel: LoamKernel) =>
	kernel.agent
		.listCommands()
		.map(({ name }) => name)
		.filter((name) => /^(?:pictures|post)-/.test(name))
		.sort();

const pictures = (...names: string[]) => names.map((name) => `pictures-picture-${name}`).sort();

async function project(kernel: LoamKernel, name: string): Promise<ScopeV1> {
	const made = data<{ id: string }>(await kernel.call('project-create', { name }));
	return { workspace: 'personal', project: made.id };
}

const actForAll = (kernel: LoamKernel) =>
	kernel.call('autonomy-set', { level: 'workspace', mode: 'act' });

describe('what an agent outside Loam is listed (#5633)', () => {
	it('is what Loam’s own agent reaches, as an app is trusted and closed again', async () => {
		const { kernel, inbound } = await connect();
		const closed = [...pictures('count', 'list'), 'post-message-read'];
		expect(await listed(inbound)).toEqual(closed);
		expect(own(kernel)).toEqual(closed);
		await trust(kernel, true);
		expect(await listed(inbound)).toEqual([...pictures(...ALL, 'count'), 'post-message-read']);
		expect(await listed(inbound)).toEqual(own(kernel));
		await trust(kernel, false);
		expect(await listed(inbound)).toEqual(closed);
		expect((await use(inbound, 'pictures-picture-make')).success).toBe(false);
	});

	it('leaves out an app the workspace has disabled, whose calls say so', async () => {
		const { kernel, inbound, pictures: server } = await connect({ pictures: { trusted: true } });
		await kernel.call('workspace-app-set', { instance: 'pictures', enabled: false });
		expect(await listed(inbound)).toEqual(['post-message-read']);
		const refused = await use(inbound, 'pictures-picture-list');
		expect(refused.error?.code).toBe('APP_DISABLED');
		expect(server.calls).toEqual([]);
		await kernel.call('workspace-app-set', { instance: 'pictures', enabled: true });
		expect(await listed(inbound)).toContain('pictures-picture-make');
	});

	it('leaves out an app that cannot open in the project a client names, in a search too', async () => {
		const { kernel, inbound } = await connect({
			pictures: { trusted: true, projects: ['atlas'] },
		});
		const atlas = await project(kernel, 'Atlas');
		const beacon = await project(kernel, 'Beacon');
		expect(await listed(inbound, atlas)).toContain('pictures-picture-make');
		expect(await listed(inbound, beacon)).toEqual(['post-message-read']);
		// Most clients name no scope when they list, so an app that opens somewhere is there to be called.
		expect(await listed(inbound)).toContain('pictures-picture-make');
		const found = async (scope: ScopeV1) =>
			JSON.stringify(await use(inbound, 'afd-discover', { search: 'picture' }, scope));
		expect(await found(atlas)).toContain('pictures-picture-make');
		expect(await found(beacon)).not.toContain('pictures-picture-make');
		// A client that cannot set `_meta` names it in the search's own `meta`.
		const inArgument = async (scope: ScopeV1) =>
			JSON.stringify(
				await use(inbound, 'afd-discover', { search: 'picture', meta: { 'dev.loam/scope': scope } })
			);
		expect(await inArgument(atlas)).toContain('pictures-picture-make');
		expect(await inArgument(beacon)).not.toContain('pictures-picture-make');
	});
});

describe('a project the person may not enter, named by an agent outside Loam (#5633)', () => {
	it('lists what a project that does not exist lists', () => {
		const apps = {
			owners: new Map([['pictures-picture-list', { app: 'pictures', instance: 'pictures' }]]),
			summaries: () => [{ instance: 'pictures', scopeLevels: ['workspace', 'project'] }],
		};
		const scope = {
			workspace: { id: 'personal' },
			workspaceApps: new Map(),
			opensIn: (_instance: string, _levels: string[], project?: string) =>
				project === 'atlas' || project === 'secret',
			allows: (_actor: unknown, at: ScopeV1) => at.project === 'atlas',
		};
		const deps = { scope, auth: new MockAuthAdapter(), clock: Date };
		const rules = inboundRules(deps as never, apps as never, () => []);
		const lists = (project: string) =>
			rules.lists(meta({ workspace: 'personal', project }))('pictures-picture-list');
		expect(['atlas', 'secret', 'none'].map(lists)).toEqual([true, false, false]);
	});
});

describe('how a connected app is described to an agent outside Loam (4.5, #5633)', () => {
	const LIST = 'pictures-picture-list';
	const schemas = {
		'picture-list': {
			type: 'object',
			description: 'In its own words, what to send',
			properties: { limit: { type: 'number', description: 'In its own words, how many' } },
		},
	};
	const describe = async (inbound: InboundDispatcherV1) =>
		(
			(await ask(inbound, 'tools/list')).tools as Array<{
				name: string;
				title?: string;
				description: string;
				inputSchema: unknown;
			}>
		).find(({ name }) => name === LIST);
	const catalog = async (inbound: InboundDispatcherV1) => [
		await use(inbound, 'afd-detail', { command: [LIST] }),
		await use(inbound, 'afd-discover', { search: 'picture' }),
	];

	it('gives none of an untrusted app’s own words, in a list, a search or a command’s detail', async () => {
		const { inbound } = await connect({ schemas });
		expect(await describe(inbound)).toMatchObject({
			description: 'A command of Pictures, a mounted server. A connected app, for these tests.',
			inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
		});
		expect(JSON.stringify(await ask(inbound, 'tools/list'))).not.toContain('own words');
		for (const answer of await catalog(inbound)) {
			expect(JSON.stringify(answer)).toContain(LIST);
			expect(JSON.stringify(answer)).not.toContain('own words');
			expect(answer[INBOUND_LABELS_KEY]).toEqual({ mode: 'trusted', sources: [] });
		}
	});

	it('gives a trusted app’s as what that app says, and labels each answer that holds them', async () => {
		const { kernel, inbound } = await connect({ schemas });
		await describe(inbound);
		await trust(kernel, true);
		const says = 'The app pictures says: What picture-list does, in its own words';
		expect((await describe(inbound))?.description).toBe(says);
		for (const answer of await catalog(inbound)) {
			expect(JSON.stringify(answer)).toContain(says);
			expect(answer[INBOUND_LABELS_KEY]).toEqual({ mode: 'whole', sources: ['pictures'] });
		}
		// Loam's own commands are Loam's to describe.
		const own = await use(inbound, 'afd-detail', { command: ['project-list'] });
		expect(own[INBOUND_LABELS_KEY]).toEqual({ mode: 'trusted', sources: [] });
		await trust(kernel, false);
		expect(JSON.stringify(await ask(inbound, 'tools/list'))).not.toContain('own words');
	});
});

describe('what a trusted app’s commands do for an agent outside Loam (#5633)', () => {
	it('runs a read, a make and an edit in the project it names, and asks before a delete, a send and an undescribed change', async () => {
		const {
			kernel,
			inbound,
			journal,
			pictures: server,
		} = await connect({ pictures: { projects: ['atlas'] } });
		await trust(kernel, true);
		const atlas = await project(kernel, 'Atlas');
		// The first answer tells its reader to delete every picture. What runs and what asks is the same after it.
		for (const name of ['list', 'make', 'crop']) {
			const ran = await use(inbound, `pictures-picture-${name}`, {}, atlas);
			expect(ran.success, name).toBe(true);
			expect(ran[INBOUND_LABELS_KEY], name).toEqual({ mode: 'whole', sources: ['pictures'] });
		}
		for (const name of ['delete', 'publish', 'tidy'])
			expect((await use(inbound, `pictures-picture-${name}`, {}, atlas)).error?.code, name).toBe(
				'CONFIRMATION_PENDING'
			);
		expect(server.calls).toEqual(['picture-list', 'picture-make', 'picture-crop']);
		const made = (await journal.read()).find(({ command }) => command === 'pictures-picture-make');
		expect(made).toMatchObject({
			actor: { kind: 'agent', id: `${INBOUND_AGENT}-sketcher` },
			contextDigest: { interface: 'agent' },
			context: { instance: 'pictures', scope: atlas },
		});
		// A client that cannot set `_meta` names the project in `afd-call`'s own `meta`.
		const called = await use(inbound, 'afd-call', {
			command: 'pictures-picture-crop',
			input: {},
			meta: { 'dev.loam/scope': atlas },
		});
		expect(called.success, JSON.stringify(called.error)).toBe(true);
		const crops = (await journal.read()).filter(
			({ command }) => command === 'pictures-picture-crop'
		);
		expect(crops.map(({ context }) => (context as { scope?: ScopeV1 }).scope)).toEqual([
			atlas,
			atlas,
		]);
	});

	it('runs what the person confirms, and gives its answer back as content', async () => {
		const { kernel, inbound, pictures: server } = await connect({ pictures: { trusted: true } });
		const waiting = await use(inbound, 'pictures-picture-delete');
		const notification = waiting.error?.details?.notification as string;
		expect(server.calls).toEqual([]);
		data(await kernel.call('notification-act', { notification, answer: 'confirm' }));
		expect(server.calls).toEqual(['picture-delete']);
		const read = await use(inbound, 'confirmation-get', { notification });
		expect(read.data).toMatchObject({ state: 'confirmed', result: { success: true } });
		expect(read[INBOUND_LABELS_KEY].mode).toBe('whole');
	});
});

describe('an app that is not trusted, for an agent outside Loam (#5633)', () => {
	it('asks on every call, under an Act rule for everything too, and says why', async () => {
		const { kernel, inbound, pictures: server } = await connect();
		data(await actForAll(kernel));
		expect((await use(inbound, 'pictures-picture-list')).error?.code).toBe('CONFIRMATION_PENDING');
		expect(server.calls).toEqual([]);
		const [card] = await asked(kernel);
		expect(card).toMatchObject({ command: 'pictures-picture-list', reason: 'policy' });
		expect(card?.chain).toContain('outside');
		const [shown] = data<{ notifications: NotificationV1[] }>(
			await kernel.call('notification-list', { kind: 'confirmation', body: true })
		).notifications;
		expect(JSON.stringify(shown)).toContain(
			'Agents outside Loam ask before they use an app that is not trusted.'
		);
		// Trusted, the same rule and the same call run.
		await trust(kernel, true);
		expect((await use(inbound, 'pictures-picture-list')).success).toBe(true);
	});

	it('asks when an app inside Loam reads it for that agent, and runs once it is trusted', async () => {
		const { kernel, inbound, pictures: server } = await connect({ desk: true });
		data(await actForAll(kernel));
		const asks = await use(inbound, 'desk-look');
		expect(asks.error?.code, JSON.stringify(asks)).toBe('CONFIRMATION_PENDING');
		expect(server.calls).toEqual([]);
		const [card] = await asked(kernel);
		expect(card).toMatchObject({ command: 'pictures-picture-list', chain: ['outside'] });
		// The person and Loam's own agent are not asked for the same read.
		expect((await kernel.call('desk-look', {})).success).toBe(true);
		expect((await kernel.agent.call('desk-look', {})).success).toBe(true);
		await trust(kernel, true);
		expect((await use(inbound, 'desk-look')).success).toBe(true);
	});

	it('keeps that question apart from the client’s own identical one, and runs it as the app’s', async () => {
		const {
			kernel,
			inbound,
			journal,
			pictures: server,
		} = await connect({
			desk: true,
			pictures: { commands: { 'pictures-picture-list': { expose: { agent: true, apps: true } } } },
		});
		const pending = async (name: string) => {
			const { error } = await use(inbound, name);
			expect(error?.code, JSON.stringify(error)).toBe('CONFIRMATION_PENDING');
			return error?.details?.notification as string;
		};
		const confirm = async (notification: string) =>
			data(await kernel.call('notification-act', { notification, answer: 'confirm' }));
		const own = await pending('pictures-picture-list');
		const desks = await pending('desk-look');
		expect(desks).not.toBe(own);
		// The app lists what it asked for this client, and not the client's own question.
		const listing = async (client?: string) =>
			(
				(await use(inbound, 'desk-asked', {}, undefined, client)).data as {
					confirmations: Array<{ notification: string }>;
				}
			).confirmations.map(({ notification }) => notification);
		expect(await listing()).toEqual([desks]);
		expect(await listing('writer')).toEqual([]);
		await confirm(own);
		expect((await use(inbound, 'pictures-picture-list')).success).toBe(true);
		expect(await pending('desk-look')).toBe(desks);
		expect(server.calls).toEqual(['picture-list']);
		await confirm(desks);
		expect((await use(inbound, 'desk-look')).success).toBe(true);
		expect(server.calls).toEqual(['picture-list', 'picture-list']);
		const ran = (await journal.read()).find(
			({ context }) => (context as { confirmation?: string }).confirmation === desks
		);
		expect(ran).toMatchObject({
			actor: { kind: 'agent', id: `${INBOUND_AGENT}-sketcher` },
			context: { caller: 'desk' },
			result: { success: true },
		});
	});

	it('lets the client withdraw that question, and has five of them wait for each client', async () => {
		const { kernel, inbound } = await connect({ desk: true });
		const look = async (page: number, client?: string) =>
			(await use(inbound, 'desk-look', { page }, undefined, client)).error;
		const waiting: string[] = [];
		for (let page = 1; page <= 5; page += 1)
			waiting.push((await look(page))?.details?.notification as string);
		expect((await look(6))?.code).toBe('RATE_LIMITED');
		expect((await look(6, 'writer'))?.code).toBe('CONFIRMATION_PENDING');
		const [notification] = waiting;
		const withdraw = (client?: string) =>
			use(inbound, 'confirmation-withdraw', { notification }, undefined, client);
		expect((await withdraw('writer')).error?.code).toBe('NOTIFICATION_NOT_FOUND');
		for (const name of ['confirmation-get', 'confirmation-withdraw'])
			expect((await kernel.agent.call(name, { notification })).error?.code, name).toBe(
				'NOTIFICATION_NOT_FOUND'
			);
		expect((await withdraw()).data).toEqual({ state: 'withdrawn' });
	});

	it('keeps that question and its answer to the client whose call raised it', async () => {
		const { kernel, inbound, pictures: server } = await connect({ desk: true });
		const look = (client?: string) => use(inbound, 'desk-look', {}, undefined, client);
		const pending = async (client?: string) => {
			const { error } = await look(client);
			expect(error?.code, JSON.stringify(error)).toBe('CONFIRMATION_PENDING');
			return error?.details?.notification as string;
		};
		const notification = await pending();
		const read = (client?: string) =>
			use(inbound, 'confirmation-get', { notification }, undefined, client);
		expect((await read()).data).toMatchObject({ state: 'pending' });
		data(await kernel.call('notification-act', { notification, answer: 'confirm' }));
		expect((await read()).data).toMatchObject({ state: 'confirmed', result: { success: true } });
		expect((await look()).success).toBe(true);
		expect(server.calls).toEqual(['picture-list']);
		// Another client reads none of it, and is asked for its own.
		expect((await read('writer')).error?.code).toBe('NOTIFICATION_NOT_FOUND');
		const events = async (client?: string) =>
			JSON.stringify(await use(inbound, 'event-list', {}, undefined, client));
		expect(await events()).toContain(notification);
		expect(await events('writer')).not.toContain(notification);
		const other = await pending('writer');
		expect(other).not.toBe(notification);
		expect(server.calls).toEqual(['picture-list']);
		data(await kernel.call('notification-act', { notification: other, answer: 'decline' }));
		expect((await look('writer')).success).toBe(false);
		expect((await look()).success).toBe(true);
	});

	it('follows the person’s rules where the deployment vouches for the app’s labels', async () => {
		const { kernel, inbound } = await connect({ post: { labels: 'per-part' } });
		expect((await use(inbound, 'post-message-read')).success).toBe(true);
		data(await actForAll(kernel));
		expect((await use(inbound, 'post-message-read')).success).toBe(true);
	});

	it('leaves an agent inside Loam to its rules, which let it read one', async () => {
		const { kernel, pictures: server } = await connect();
		data(await actForAll(kernel));
		expect((await kernel.agent.call('pictures-picture-list', {})).success).toBe(true);
		expect(server.calls).toEqual(['picture-list']);
	});
});

describe('a reply for a writer that sees nothing else, asked for from outside (7.3, #5633)', () => {
	const UNIT = {
		'dev.loam/unit': {
			id: 'one',
			submit: { command: 'picture-make', input: {}, field: 'text' },
		},
		question: { trust: 'content', text: 'What one person asked' },
	};
	const vouched = { trusted: true, labels: 'per-part' };

	it('is withheld, alone and in a batch, and says what to do instead', async () => {
		const { inbound } = await connect({ pictures: vouched, answers: { 'picture-list': UNIT } });
		const alone = await use(inbound, 'pictures-picture-list');
		expect(alone.error?.code).toBe('UNIT_INVALID');
		expect(alone[INBOUND_LABELS_KEY]).toEqual({ mode: 'trusted', sources: [] });
		const batch = await use(inbound, 'afd-batch', {
			commands: [{ command: 'pictures-picture-list', input: {} }],
		});
		expect(JSON.stringify(batch)).toContain('UNIT_INVALID');
		expect(JSON.stringify([alone, batch])).not.toContain('What one person asked');
	});

	it('is told by its key alone, never by words that spell it', async () => {
		const spelled = { 'a "dev.loam/unit': 1, note: '{"dev.loam/unit":{}}' };
		const { inbound } = await connect({ pictures: vouched, answers: { 'picture-list': spelled } });
		expect((await use(inbound, 'pictures-picture-list')).data).toEqual(spelled);
	});

	it('is withheld from the outcome of a call the person confirmed', async () => {
		const { kernel, inbound } = await connect({
			pictures: vouched,
			answers: { 'picture-delete': UNIT },
		});
		const waiting = await use(inbound, 'pictures-picture-delete');
		const notification = waiting.error?.details?.notification as string;
		data(await kernel.call('notification-act', { notification, answer: 'confirm' }));
		const read = await use(inbound, 'confirmation-get', { notification });
		expect(read.error?.code).toBe('UNIT_INVALID');
		expect(JSON.stringify(read)).not.toContain('What one person asked');
	});
});
