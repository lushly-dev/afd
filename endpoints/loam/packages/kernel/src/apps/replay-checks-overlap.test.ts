/**
 * #5933 with #6164: a call whose checks turn against it in more than one way while it runs. Its entry says which app and
 * project let it in (`scope/passed-checks.ts`), and the journal's order holds what no entry says (`journal-order.ts`).
 * Each case here needs both.
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { StreamableHttpTransport } from '@lushly-dev/afd-client/streamable-http';
import {
	type CommandContext,
	type CommandResult,
	type JournalEntry,
	MemoryJournalSink,
} from '@lushly-dev/afd-core';
import { createMcpHandlerFor } from '@lushly-dev/afd-server';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKernelParts } from '../kernel.js';
import { createScopedWorkspace, scopedPackages } from '../scope/fixtures.js';
import type { AgentMemberV1, ScopeV1 } from '../scope/records.js';
import {
	createFixedEnvironment,
	createFixturePorts,
	createSeededRandom,
	createSteppingClock,
	replayKernel,
} from '../testing.js';
import {
	documentsDeployment,
	PROBE_DOCUMENTS_DEFINITION,
	PROBE_DOCUMENTS_MANIFEST,
} from '../testing-documents.js';
import type { LoamKernel } from '../types.js';

const kernels: LoamKernel[] = [];
const ends: Array<() => Promise<void>> = [];
afterEach(async () => {
	await Promise.all(ends.splice(0).map((end) => end()));
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

const good = <T>(result: CommandResult<T>): T => {
	expect(result.success, JSON.stringify(result.error)).toBe(true);
	return result.data as T;
};
/** Long enough for every call that waits for nothing to be journaled. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 40));

/** Whether a change ends while what a test holds is still held. */
const endedNow = (change: Promise<CommandResult>) =>
	Promise.race([
		change.then(() => true),
		new Promise<boolean>((resolve) => setTimeout(resolve, 1500, false)),
	]);

const EXPERIMENT = 'probe.trial';
/** The probe's notes, in an app that an experiment opens. */
const GATED = {
	...PROBE_DOCUMENTS_MANIFEST,
	app: { ...PROBE_DOCUMENTS_MANIFEST.app, requires_experiment: EXPERIMENT },
	ui: {
		...PROBE_DOCUMENTS_MANIFEST.ui,
		experiments: [
			{
				id: 'trial',
				title: 'Trial',
				changes: 'Shows notes.',
				stage: 'visible',
				ends: '2027-01-01',
			},
		],
	},
} as unknown as typeof PROBE_DOCUMENTS_MANIFEST;
const ports = (manifest = GATED) =>
	createFixturePorts({
		...scopedPackages(),
		'fixtures/probe/': { manifest, definition: PROBE_DOCUMENTS_DEFINITION },
	});

async function window(store: MemoryAdapter, empty: boolean) {
	const made = await createScopedWorkspace({
		store,
		empty,
		seed: empty ? 'second' : 'first',
		journal: new MemoryJournalSink(),
		deployment: documentsDeployment(),
		ports: ports(),
	});
	kernels.push(made.kernel);
	const as = async (email: string) => {
		await made.kernel.call('auth-sign-out');
		good(await made.kernel.call('auth-sign-in', { method: 'credentials', email, password: 'x' }));
	};
	return { ...made, as };
}

async function copyOf(store: MemoryAdapter): Promise<MemoryAdapter> {
	const copy = new MemoryAdapter();
	for (const table of ['workspace', 'project', 'document', 'app-probe', 'workspace-app'])
		for (const row of (await store.list<{ id: string }>(table)).data)
			await copy.create(table, structuredClone(row));
	return copy;
}

/** Two windows on one store, a note in Atlas, and Alice in the second, whose journal is replayed. */
async function windows() {
	const store = new MemoryAdapter();
	const other = await window(store, false);
	await other.as('bob@example.com');
	good(
		await other.kernel.call('experiment-enable', { experiment: EXPERIMENT, audience: 'person' })
	);
	const { id: note } = good(
		await other.kernel.call<{ id: string }>(
			'document-create',
			{ type: 'probe', title: 'Note' },
			{ scope: other.scopes.atlas }
		)
	);
	good(
		await other.kernel.call('experiment-disable', { experiment: EXPERIMENT, audience: 'person' })
	);
	const before = await copyOf(store);
	const mine = await window(store, true);
	await mine.as('alice@example.com');
	good(await mine.kernel.call('experiment-enable', { experiment: EXPERIMENT, audience: 'person' }));
	return {
		...mine,
		other,
		note,
		scope: other.scopes.atlas,
		/** What a replay of this window's journal changed, and its entries. */
		async replayed() {
			const entries = await mine.journal.read();
			const { report } = await replayKernel(entries, {
				deployment: documentsDeployment(),
				ports: ports(),
				store: before,
			});
			return { entries, different: report.entries.filter(({ status }) => status !== 'same') };
		},
	};
}
type Windows = Awaited<ReturnType<typeof windows>>;

/** Holds the store's next `get`, `list` or `batchTyped` that names `table`: a list has read its rows by then. */
function holdNext(
	store: MemoryAdapter,
	how: 'get' | 'list' | 'batchTyped',
	table: string,
	skip = 0
): { began: Promise<void>; end: () => void } {
	let begin = (): void => {};
	let end = (): void => {};
	const began = new Promise<void>((resolve) => {
		begin = resolve;
	});
	const ended = new Promise<void>((resolve) => {
		end = resolve;
	});
	const real = store[how].bind(store) as (...given: unknown[]) => Promise<unknown>;
	let held = false;
	(store as unknown as Record<string, unknown>)[how] = async (...given: unknown[]) => {
		const [first] = given;
		const named = Array.isArray(first)
			? first.some((op: { table: string }) => op.table === table)
			: first === table;
		if (!held && named && skip-- === 0) {
			held = true;
			const read = how === 'list' ? await real(...given) : undefined;
			begin();
			await ended;
			if (read) return read;
		}
		return real(...given);
	};
	return { began, end };
}

const CLOSED = { access: { mode: 'restricted', members: ['mock-user-bob@example.com'] } };
const CLOSE = { project: 'atlas', ...CLOSED };
const TURNS = {
	'the experiment is turned off': ({ kernel }: Windows) =>
		kernel.call('experiment-disable', { experiment: EXPERIMENT, audience: 'person' }),
	'the app is switched off': ({ kernel }: Windows) =>
		kernel.call('workspace-app-set', { instance: 'probe', enabled: false }),
	'this window closes the project': async ({ kernel, as }: Windows) => {
		await as('bob@example.com');
		return kernel.call('project-update', CLOSE);
	},
	'another window closes the project': ({ other }: Windows) =>
		other.kernel.call('project-update', CLOSE),
} as const;
type Turn = keyof typeof TURNS;
const GATE: Turn = 'the experiment is turned off';
const OFF: Turn = 'the app is switched off';
const HERE: Turn = 'this window closes the project';
const THERE: Turn = 'another window closes the project';
/** Makes each change in turn. With `now`, each ends while the call is still held; else one may answer after it. */
async function changed(
	made: Windows,
	turns: readonly Turn[],
	now = false
): Promise<Array<Promise<CommandResult>>> {
	const answers: Array<Promise<CommandResult>> = [];
	for (const turn of turns) {
		const answer = TURNS[turn](made);
		answers.push(answer);
		if (now) expect([turn, await endedNow(answer)]).toEqual([turn, true]);
		else await Promise.race([answer, settled()]);
		if (turn === HERE)
			await vi.waitFor(async () =>
				expect(await made.store.get('project', made.scope.project as string)).toMatchObject(CLOSED)
			);
	}
	return answers;
}
const MIXED = [
	[GATE, HERE],
	[GATE, THERE],
	[GATE, OFF],
	[OFF, HERE],
	[OFF, THERE],
	[GATE, OFF, HERE],
	[GATE, OFF, THERE],
] as const satisfies ReadonlyArray<readonly Turn[]>;

const within = (turns: readonly Turn[], ...where: Turn[]) =>
	where.some((turn) => turns.includes(turn));

describe('#5933, #6164: a call that more than one change turns against', () => {
	const RUNNING = MIXED.flatMap((turns) =>
		(['probe-content-get', 'probe-content-set'] as const).map(
			(command) => [command, turns.join(', and '), turns] as const
		)
	);

	it.each(RUNNING)('replays a running %s while %s', async (command, _what, turns) => {
		const made = await windows();
		const { kernel, note: document, scope } = made;
		const reading = holdNext(made.store as MemoryAdapter, 'get', 'app-probe');
		const input = command === 'probe-content-set' ? { document, text: 'Mine' } : { document };
		const running = kernel.call(command, input, { scope });
		await reading.began;
		const changes = await changed(made, turns, true);
		reading.end();
		good(await running);
		for (const change of changes) good(await change);
		const { entries, different } = await made.replayed();
		expect(different).toEqual([]);
		const passed = [
			...(within(turns, OFF) ? ['app:probe'] : []),
			...(within(turns, HERE) ? [`access:${scope.project}`] : []),
		];
		const entry = entries.findLast((one) => one.command === command);
		expect(entry?.context?.passed).toEqual(passed.length > 0 ? passed : undefined);
	});

	it.each(
		(['probe-content-get', 'document-export'] as const).flatMap((command) => [
			[command, 'project-archive', { project: 'atlas' }] as const,
			[command, 'project-update', CLOSE] as const,
		])
	)('holds up no change with a slow %s: %s', async (command, change, input) => {
		const made = await windows();
		const { kernel, note: document, scope } = made;
		const reading = holdNext(made.store as MemoryAdapter, 'get', 'app-probe');
		const running = kernel.call(command, { document }, { scope });
		await reading.began;
		if (change === 'project-update') await made.as('bob@example.com');
		const changing = kernel.call(change, input);
		const ended = await endedNow(changing);
		reading.end();
		good(await running);
		good(await changing);
		expect((await made.replayed()).different).toEqual([]);
		expect(ended).toBe(true);
	});

	it.each(RUNNING.filter(([, , turns]) => within(turns, THERE)))(
		'replays a %s that looks at its project while %s',
		async (command, _what, turns) => {
			const made = await windows();
			const { kernel, note: document, scope } = made;
			const reading = holdNext(made.store as MemoryAdapter, 'get', 'project');
			const input = command === 'probe-content-set' ? { document, text: 'Mine' } : { document };
			const running = kernel.call(command, input, { scope });
			await reading.began;
			const changes = await changed(made, turns);
			reading.end();
			const answer = await running;
			for (const change of changes) good(await change);
			expect(answer.error?.code).toBe('DOCUMENT_NOT_FOUND');
			expect((await made.replayed()).different).toEqual([]);
		}
	);

	it.each(MIXED.map((turns) => [turns.join(', and '), turns] as const))(
		'replays a write that waits for its document while %s',
		async (_what, turns) => {
			const made = await windows();
			const { kernel, note: document, scope } = made;
			const reading = holdNext(made.store as MemoryAdapter, 'get', 'app-probe');
			const first = kernel.call('probe-content-set', { document, text: 'First' }, { scope });
			await reading.began;
			const second = kernel.call('probe-content-set', { document, text: 'Second' }, { scope });
			await settled();
			const changes = await changed(made, turns);
			reading.end();
			good(await first);
			expect((await second).error?.code).toBe(
				within(turns, HERE, THERE) ? 'DOCUMENT_NOT_FOUND' : 'STORE_WRITE_IN_QUERY'
			);
			for (const change of changes) good(await change);
			expect((await made.replayed()).different).toEqual([]);
		}
	);
});

const OLU = 'mock-user-olu@example.com';
const BEA = 'mock-user-bea@example.com';
const PROVIDER = {
	mode: 'provider',
	kind: 'neon-auth',
	workspace: 'personal',
	organization: 'acme',
	path: 'api/auth',
	methods: ['passkey', 'password'],
} as unknown as IdentityV1;

/** A server's kernel, which Olu calls over MCP and Bea by its page, both owners, and its store. */
async function server() {
	const store = new MemoryAdapter();
	const journal = new MemoryJournalSink();
	const deployment = documentsDeployment();
	const parts = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth: new MockAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'hosted',
		clock: createSteppingClock(),
		random: createSeededRandom('server'),
		deployment,
		ports: ports(PROBE_DOCUMENTS_MANIFEST),
		identity: PROVIDER,
		gate: 'principal',
	});
	kernels.push(parts.kernel);
	const { admitPrincipal, retirePrincipal, callAs } = parts;
	const options = parts.mcpOptions();
	if (!admitPrincipal || !retirePrincipal || !callAs || !options) throw new Error('No server');
	const owner = (person: string) =>
		admitPrincipal({ actor: { kind: 'human', id: person }, person, role: 'owner', digest: 'd1' });
	let agent: AgentMemberV1 | undefined;
	const handler = createMcpHandlerFor({
		name: 'loam-hosted',
		version: '0.0.0',
		commands: options.commands.map((command) => ({
			...command,
			expose: { ...command.expose, mcp: true },
		})),
		middleware: [
			async (_name, _input, context, next) => {
				const principal = agent
					? admitPrincipal({
							actor: { kind: 'agent', id: agent.id, onBehalfOf: OLU },
							person: OLU,
							role: 'owner',
							digest: 'd1',
							agent,
						})
					: owner(OLU);
				(context as Record<string, unknown>).principal = principal;
				try {
					return await next();
				} finally {
					retirePrincipal(principal);
				}
			},
			...options.middleware,
		],
		contextFields: [...options.contextFields],
		host: '127.0.0.1',
		toolStrategy: 'individual',
		bootstrap: true,
	});
	const http = createServer(handler);
	await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
	const transport = new StreamableHttpTransport(
		`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
		{ clientName: 'test', clientVersion: '0', mode: 'auto' }
	);
	await transport.connect();
	ends.push(async () => {
		await transport.disconnect();
		handler.dispose();
		http.closeAllConnections();
		await new Promise<void>((resolve) => http.close(() => resolve()));
	});
	const page = owner(BEA);
	ends.push(async () => retirePrincipal(page));
	let asked = 0;
	return {
		store,
		asAgent() {
			agent = {
				id: 'agt_aaaaaaaaaaaaaaaaaaaa',
				workspace: 'personal',
				kind: 'connected',
				name: 'Reader',
				sponsor: OLU,
				installedBy: OLU,
				access: { workspace: true, projects: 'sponsor' },
				status: 'active',
				createdAt: 1,
				updatedAt: 1,
				updatedBy: OLU,
			};
		},
		page: (name: string, input: unknown, project?: string) =>
			callAs(page, name, input, { workspace: 'personal', ...(project ? { project } : {}) }),
		/** Whether a call over MCP succeeded. */
		async mcp(name: string, args: object, scope: ScopeV1): Promise<boolean> {
			asked += 1;
			const answer = (await transport.send({
				jsonrpc: '2.0',
				id: asked,
				method: 'tools/call',
				params: { name, arguments: args, _meta: { 'dev.loam/scope': scope } },
			} as never)) as { result?: { isError?: boolean } };
			return answer.result !== undefined && answer.result.isError !== true;
		},
		async replayed(change?: (last: JournalEntry) => void) {
			const entries = structuredClone(await journal.read());
			const last = entries.at(-1);
			if (last) change?.(last);
			const { report } = await replayKernel(entries, {
				deployment,
				ports: ports(PROBE_DOCUMENTS_MANIFEST),
				identity: PROVIDER,
				gate: 'principal',
				membership: {
					mode: 'provider',
					members: new Map([OLU, BEA].map((person) => [person, 'owner'])),
					digest: 'd1',
				},
			});
			return { entries, different: report.entries.filter(({ status }) => status !== 'same') };
		},
	};
}

const shut = { project: 'atlas', access: { mode: 'restricted', members: [BEA] } };

async function atlasServer() {
	const made = await server();
	const { id: project } = good(
		(await made.page('project-create', { name: 'Atlas' })) as CommandResult<{ id: string }>
	);
	const scope = { workspace: 'personal', project };
	return { ...made, scope };
}

async function noteInAtlas(made: Awaited<ReturnType<typeof atlasServer>>) {
	return good(
		(await made.page('document-create', {
			type: 'probe',
			title: 'Note',
			project: 'atlas',
		})) as CommandResult<{ id: string }>
	).id;
}

describe('#6304 MCP journal evidence', () => {
	it.each([
		['setting-get', { section: 'loam.appearance', key: 'theme' }],
		['setting-list', {}],
	])('replays %s when the project closes during the gate read', async (name, input) => {
		const made = await atlasServer();
		const reading = holdNext(made.store, 'list', 'autonomy');
		const running = made.mcp(name, input, made.scope);
		await reading.began;
		if (name === 'setting-list') {
			good(await made.page('project-update', shut));
			good(await made.page('project-update', { project: 'atlas', access: { mode: 'workspace' } }));
		}
		const closing = made.page('project-update', shut);
		const early = await endedNow(closing);
		reading.end();
		expect(early).toBe(true);
		good(await closing);
		expect(await running).toBe(true);
		const { entries, different } = await made.replayed();
		expect(entries.at(-1)).toMatchObject({
			command: name,
			result: { success: true },
			context: { scope: made.scope, passed: [`access:${made.scope.project}`], autonomy: 'act' },
		});
		expect(different).toEqual([]);
		await expect(
			made.replayed((entry) => {
				entry.context = { ...entry.context, passed: ['access:other'] };
			})
		).rejects.toMatchObject({ code: 'REPLAY_DIVERGED' });
	});

	it('replays an older confirmed MCP entry with a recorded answer', async () => {
		const options = () => ({
			deployment: documentsDeployment(),
			ports: ports(PROBE_DOCUMENTS_MANIFEST),
		});
		const { kernel, journal } = await createScopedWorkspace(options());
		kernels.push(kernel);
		const { id: document } = good(
			await kernel.call<{ id: string }>('document-create', { type: 'probe' })
		);
		const asked = await kernel.agent.call('probe-content-set', { document, text: 'note' });
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		const notification = asked.error?.details?.notification as string;
		good(await kernel.call('notification-act', { notification, answer: 'confirm' }));
		const entries = structuredClone(await journal.read());
		const run = entries.find((entry) => entry.context?.confirmation === notification);
		if (!run) throw new Error('missing confirmed run');
		run.contextDigest = { ...run.contextDigest, interface: 'mcp' };
		run.context = { ...run.context, replay: 'recorded' };
		await expect(replayKernel(entries, options())).resolves.toMatchObject({
			report: { diverged: false },
		});
		run.context.origin = 'different';
		await expect(replayKernel(entries, options())).rejects.toMatchObject({
			code: 'REPLAY_DIVERGED',
		});
	});

	it('rejects a foreign access mark and malformed evidence on an ordinary MCP entry', async () => {
		const made = await atlasServer();
		expect(
			await made.mcp('setting-get', { section: 'loam.appearance', key: 'theme' }, made.scope)
		).toBe(true);
		const { entries, different } = await made.replayed();
		expect(entries.at(-1)?.context).toEqual({ scope: made.scope });
		expect(different).toEqual([]);
		for (const fields of [
			{ passed: 42 },
			{ passed: ['access:other'] },
			{ passed: ['access:other'], autonomy: 'invalid' },
			{ replay: 'recorded' },
			{},
		]) {
			await expect(
				made.replayed((entry) => {
					entry.context = { ...entry.context, ...fields };
					if (!Object.keys(fields).length) entry.result = { success: true, data: 'changed' };
				})
			).rejects.toMatchObject({ code: 'REPLAY_DIVERGED' });
		}
	});

	it.each(['document-create', 'document-rename', 'probe-content-set'])(
		'keeps only scope for a refused %s without asking for confirmation',
		async (name) => {
			const made = await atlasServer();
			const document = await noteInAtlas(made);
			const reading = holdNext(made.store, 'list', 'autonomy');
			const input =
				name === 'document-create'
					? { type: 'probe', title: 'Other' }
					: name === 'document-rename'
						? { document, title: 'Other' }
						: { document, text: 'Other' };
			const running = made.mcp(name, input, made.scope);
			await reading.began;
			const closing = made.page('project-update', shut);
			await settled();
			reading.end();
			expect(await running).toBe(false);
			good(await closing);
			const { entries, different } = await made.replayed();
			const refusal = entries.find((e) => e.command === name && !e.result.success);
			expect(refusal?.context).toEqual({ scope: made.scope });
			expect(refusal?.result.error?.code).toBe('PROJECT_NOT_FOUND');
			expect(different).toEqual([]);
		}
	);

	it('replays an app switched off while the gate reads', async () => {
		const made = await atlasServer();
		const document = await noteInAtlas(made);
		const reading = holdNext(made.store, 'list', 'autonomy');
		const running = made.mcp('probe-content-get', { document }, made.scope);
		await reading.began;
		const disabling = made.page('workspace-app-set', { instance: 'probe', enabled: false });
		await settled();
		reading.end();
		expect(await running).toBe(true);
		good(await disabling);
		const { entries, different } = await made.replayed();
		expect(entries.slice(-2).map((e) => e.command)).toEqual([
			'workspace-app-set',
			'probe-content-get',
		]);
		expect(entries.at(-1)?.context).toEqual({
			scope: made.scope,
			passed: ['app:probe'],
			autonomy: 'act',
		});
		expect(different).toEqual([]);
		await expect(
			made.replayed((entry) => {
				entry.context = { ...entry.context, passed: ['app:other'] };
			})
		).rejects.toMatchObject({ code: 'REPLAY_DIVERGED' });
	});

	it.each(['document-get', 'document-export'])(
		'replays %s refused at the handler after a pending close',
		async (name) => {
			const made = await atlasServer();
			const document = await noteInAtlas(made);
			const reading = holdNext(made.store, 'get', 'document', 2);
			const running = made.mcp(name, { document }, made.scope);
			await Promise.race([
				reading.began,
				running.then(() => {
					throw new Error('no handler read');
				}),
			]);
			const closing = made.page('project-update', shut);
			await settled();
			reading.end();
			expect(await running).toBe(false);
			good(await closing);
			const { entries, different } = await made.replayed();
			expect(entries.at(-2)).toMatchObject({
				command: name,
				context: { replay: 'recorded' },
				result: { error: { code: 'DOCUMENT_NOT_FOUND' } },
			});
			expect(different).toEqual([]);
		}
	);

	it.each(['document-get', 'document-export', 'project-review-get'])(
		'replays %s refused by a change already waiting for it',
		async (name) => {
			const made = await atlasServer();
			const document = await noteInAtlas(made);
			const review = name === 'project-review-get';
			const reading = holdNext(made.store, review ? 'list' : 'get', 'document', review ? 0 : 1);
			const running = made.mcp(name, review ? { project: 'atlas' } : { document }, made.scope);
			await reading.began;
			const closing = made.page('project-update', shut);
			await settled();
			reading.end();
			expect(await running).toBe(false);
			good(await closing);
			const { entries, different } = await made.replayed();
			expect(entries.slice(-2).map((e) => e.command)).toEqual([name, 'project-update']);
			expect(entries.at(-2)).toMatchObject({
				context: { replay: 'recorded' },
				result: { error: { code: 'PROJECT_NOT_FOUND' } },
			});
			expect(different).toEqual([]);
		}
	);

	it.each(['project-get', 'project-review-get', 'project-summary-get'])(
		'does not delay an agent’s refused %s behind a pending close',
		async (name) => {
			const made = await atlasServer();
			const reading = holdNext(made.store, 'list', 'document');
			const first = made.mcp('project-review-get', { project: 'atlas' }, made.scope);
			await reading.began;
			const closing = made.page('project-update', shut);
			await settled();
			made.asAgent();
			const refused = made.mcp(name, { project: 'atlas' }, made.scope);
			const early = await Promise.race([
				refused,
				new Promise((resolve) => setTimeout(resolve, 1500, true)),
			]);
			reading.end();
			expect(early).toBe(false);
			expect(await first).toBe(false);
			good(await closing);
			const { entries, different } = await made.replayed();
			expect(entries.at(-3)).toMatchObject({
				command: name,
				context: { replay: 'recorded' },
				result: { error: { code: 'PROJECT_NOT_FOUND' } },
			});
			expect(different).toEqual([]);
		}
	);

	it('rebuilds a stored archive refusal for an MCP write', async () => {
		const made = await atlasServer();
		await made.store.update('project', made.scope.project, { status: 'archived' });
		expect(await made.mcp('document-create', { type: 'probe', title: 'New' }, made.scope)).toBe(
			false
		);
		const { entries, different } = await made.replayed();
		expect(entries.at(-1)).toMatchObject({
			context: { replay: 'recorded' },
			result: { error: { code: 'PROJECT_ARCHIVED' } },
		});
		expect(different).toEqual([]);
	});

	it.each(['message', 'code'])('rejects a changed %s on a shared-store refusal', async (field) => {
		const made = await atlasServer();
		const [row] = (await made.store.list<{ id: string }>('project')).data.filter(
			(row) => row.id === made.scope.project
		);
		if (!row) throw new Error('missing Atlas');
		await made.store.update('project', row.id, { access: shut.access });
		expect(await made.mcp('project-review-get', { project: 'atlas' }, made.scope)).toBe(false);
		const { entries, different } = await made.replayed();
		expect(entries.at(-1)?.context).toEqual({ scope: made.scope, replay: 'recorded' });
		await expect(
			made.replayed((entry) => {
				if (entry.result.error && field === 'message') entry.result.error.message = 'changed';
				else if (entry.result.error) entry.result.error.code = 'PROJECT_ARCHIVED';
			})
		).rejects.toMatchObject({ code: 'REPLAY_DIVERGED' });
		expect(different).toEqual([]);
	});
});

describe('#5933, #6164: an MCP handler whose reads order changes', () => {
	it.each([
		['its app is switched off', 'workspace-app-set', { instance: 'probe', enabled: false }],
		[
			'its project is closed to the person',
			'project-update',
			{ project: 'atlas', access: { mode: 'restricted', members: [BEA] } },
		],
	])('is journaled before the change when %s', async (_what, name, input) => {
		const made = await server();
		const { id: project } = good(
			(await made.page('project-create', { name: 'Atlas' })) as CommandResult<{ id: string }>
		);
		const scope = { workspace: 'personal', project };
		const note = { type: 'probe', title: 'Note', project: 'atlas' };
		const { id } = good(
			(await made.page('document-create', note)) as CommandResult<{ id: string }>
		);
		const reading = holdNext(made.store, 'get', 'app-probe');
		const running = made.mcp('document-export', { document: id }, scope);
		await reading.began;
		const change = made.page(name, input);
		await settled();
		reading.end();
		expect(await running).toBe(true);
		good(await change);
		const { entries, different } = await made.replayed();
		const order = entries.map(({ command }) => command);
		expect(order.indexOf('document-export')).toBeLessThan(order.lastIndexOf(name));
		const entry = entries.find(({ command }) => command === 'document-export');
		expect(entry?.context).toEqual({ scope });
		expect(different).toEqual([]);
	});
});

/** The ID of the project `slug`, once the store has it. */
async function madeProject(store: MemoryAdapter, slug: string): Promise<string> {
	return vi.waitFor(async () => {
		const { data } = await store.list<{ id: string; slug: string }>('project');
		const id = data.find((project) => project.slug === slug)?.id;
		expect(id).toBeDefined();
		return id as string;
	});
}

/** Runs a query so slow that the entry of a change to any project waits for it, until its answer is called. */
async function slowQuery(made: Windows): Promise<() => Promise<void>> {
	const { kernel, scope } = made;
	const store = made.store as MemoryAdapter;
	const other = made.other.scopes.beacon.project as string;
	good(await kernel.call('scope-set', { project: 'atlas' }));
	good(await kernel.call('app-open', { instance: 'probe' }));
	// The layout of a project this window has not shown is read from the store.
	let read = (): void => {};
	const reading = new Promise<void>((resolve) => {
		read = resolve;
	});
	let end = (): void => {};
	const ended = new Promise<void>((resolve) => {
		end = resolve;
	});
	const get = store.get.bind(store);
	store.get = (async (table: string, id: string) => {
		if (table !== 'project' && id.includes(other)) {
			read();
			await ended;
		}
		return get(table, id);
	}) as typeof store.get;
	const { workspace } = scope;
	const slow = kernel.call('layout-get', {}, { scope: { workspace, project: other } });
	await reading;
	return async () => {
		end();
		good(await slow);
	};
}

/** Makes a project whose entry waits for a slow query. */
async function making(first?: (made: Windows) => Promise<void>) {
	const made = await windows();
	await first?.(made);
	const end = await slowQuery(made);
	const create = made.kernel.call('project-create', { name: 'Fresh' });
	const fresh = await madeProject(made.store as MemoryAdapter, 'fresh');
	await settled();
	return {
		...made,
		workspace: made.scope.workspace,
		fresh,
		/** Lets the query end, and with it the entry of the project. */
		async end() {
			await end();
			good(await create);
		},
	};
}

/** A call whose caller leaves while it runs. */
async function leaving(made: Windows, name: string, input: unknown) {
	const left = new AbortController();
	const call = made.registries.palette.execute(name, input, {
		traceId: `${(await made.journal.read()).at(-1)?.traceId?.replace(/\d+$/, '')}901`,
		signal: left.signal,
	} as CommandContext);
	const leave = async () => {
		await settled();
		left.abort();
		await settled();
	};
	return { call, leave };
}

/** The order of what `made` journaled, once a replay of it says the same. */
async function sameOrder(made: Windows): Promise<string[]> {
	const { entries, different } = await made.replayed();
	expect(different).toEqual([]);
	return entries.map(({ command }) => command);
}

const NOTE = { type: 'probe', title: 'Fresh note' };
const SETTING = { section: 'loam.appearance', key: 'theme', value: 'dark', level: 'person' };

describe('#5933: a call in a project that was just made', () => {
	/** A call, and whether its scope, and not its input, is the new project. */
	const IN_IT = [
		['document-create', { ...NOTE, project: 'fresh' }, false],
		['document-create', NOTE, true],
		['document-list', { project: 'fresh' }, false],
		['setting-set', SETTING, true],
		['scope-set', { project: 'fresh' }, false],
		['project-get', { project: 'fresh' }, false],
	] as const;
	it.each(IN_IT)('waits for the entry that made it: %s %j', async (name, input, inside) => {
		const made = await making();
		const { kernel, workspace, fresh } = made;
		const call = kernel.call(name, input, {
			scope: inside ? { workspace, project: fresh } : { workspace },
		});
		// Nobody waits who does not use it.
		const elsewhere = [
			kernel.call('probe-content-get', { document: made.note }, { scope: made.scope }),
			kernel.call('layout-set', { sidebar: { width: 320 } }, { scope: { workspace } }),
		];
		const ended = await Promise.all(elsewhere.map(endedNow));
		await made.end();
		good<unknown>(await call);
		for (const one of elsewhere) good(await one);
		const { entries, different } = await made.replayed();
		expect(different).toEqual([]);
		const order = entries.map(({ command }) => command);
		expect(order.lastIndexOf('project-create')).toBeLessThan(order.lastIndexOf(name));
		expect(ended).toEqual([true, true]);
	});

	const FRESH = { ...NOTE, project: 'fresh' };

	it.each([
		['is refused for another reason', 'document-create', { ...FRESH, type: 'none' }],
		['takes the same slug', 'project-create', { name: 'Fresh' }],
	])('waits for that entry when it %s', async (_what, name, input) => {
		const made = await making();
		const call = made.kernel.call(name, input);
		await settled();
		await made.end();
		expect((await call).success).toBe(false);
		expect((await sameOrder(made)).slice(-2)).toEqual(['project-create', name]);
	});

	it('waits for that entry when the project was made while the call waited its turn', async () => {
		const turn: Array<() => Promise<void>> = [];
		const made = await making(async (first) => {
			const { kernel, note: document } = first;
			const writing = holdNext(first.store as MemoryAdapter, 'batchTyped', 'document');
			const rename = kernel.call('document-rename', { document, title: 'First' }, first);
			await writing.began;
			const move = kernel.call('document-move', { document, project: 'fresh' }, first);
			await settled();
			turn.push(async () => {
				writing.end();
				good(await rename);
				await settled();
			});
			turn.push(async () => void good<unknown>(await move));
		});
		await turn[0]?.();
		await made.end();
		await turn[1]?.();
		expect((await sameOrder(made)).slice(-2)).toEqual(['project-create', 'document-move']);
	});

	it('waits for that entry though its caller has left', async () => {
		const made = await making();
		const { call, leave } = await leaving(made, 'project-get', { project: 'fresh' });
		await leave();
		await made.end();
		await call;
		expect((await sameOrder(made)).slice(-2)).toEqual(['project-create', 'project-get']);
	});

	it.each(['act', 'ask'] as const)(
		'waits for that entry when an agent makes a document there: %s',
		async (mode) => {
			const made = await making(async ({ kernel }) => {
				good(await kernel.call('autonomy-set', { level: 'workspace', mode }));
			});
			const call = made.kernel.agent.call('document-create', FRESH);
			if (mode === 'ask') {
				// The person allows it before the project's entry is there, and the answer waits with what ran under it.
				const notification = await vi.waitFor(async () => {
					const { data } = await made.store.list<{ id: string }>('notification');
					expect(data).toHaveLength(1);
					return data[0]?.id;
				});
				const answer = made.kernel.call('notification-act', { notification, answer: 'confirm' });
				await settled();
				await made.end();
				expect((await call).error?.code).toBe('CONFIRMATION_PENDING');
				expect(good(await answer)).toMatchObject({ state: 'confirmed' });
			} else {
				await settled();
				await made.end();
				good(await call);
			}
			const order = await sameOrder(made);
			for (const name of ['document-create', 'notification-act'])
				if (order.includes(name))
					expect(order.lastIndexOf('project-create')).toBeLessThan(order.indexOf(name));
		}
	);

	it.each([
		['document-create', { ...NOTE, project: 'fresh' }, false],
		['setting-set', SETTING, true],
	] as const)('waits on a server too: %s %j', async (name, input, inside) => {
		const made = await server();
		const { id: project } = good(
			(await made.page('project-create', { name: 'Atlas' })) as CommandResult<{ id: string }>
		);
		const { id } = good(
			(await made.page('document-create', { ...NOTE, project: 'atlas' })) as CommandResult<{
				id: string;
			}>
		);
		const reading = holdNext(made.store, 'get', 'app-probe');
		const scope = { workspace: 'personal', project };
		const running = made.mcp('document-export', { document: id }, scope);
		await reading.began;
		const create = made.page('project-create', { name: 'Fresh' });
		const fresh = await madeProject(made.store, 'fresh');
		await settled();
		const call = made.page(name, input, inside ? fresh : undefined);
		const ended = await endedNow(made.page('autonomy-list', {}));
		reading.end();
		expect(await running).toBe(true);
		good(await create);
		good(await call);
		const { entries, different } = await made.replayed();
		expect(different).toEqual([]);
		const order = entries.map(({ command }) => command);
		expect(order.lastIndexOf('project-create')).toBeLessThan(order.lastIndexOf(name));
		expect(ended).toBe(true);
	});

	/** The ID of a document made in the new project, whose own entry waits for the project's. */
	const freshNote = async ({ kernel, store }: Windows): Promise<string> => {
		void kernel.call('document-create', FRESH);
		return vi.waitFor(async () => {
			const { data } = await store.list<{ id: string; title: string }>('document');
			const id = data.find(({ title }) => title === NOTE.title)?.id;
			expect(id).toBeDefined();
			return id as string;
		});
	};
	it.each([
		['document-open', (document: string) => ({ document }), undefined],
		['document-get', (document: string) => ({ document }), undefined],
		['document-link-add', (to: string, from: string) => ({ from, to }), undefined],
		// Refused, as it is not run in the document's own project.
		['document-rename', (document: string) => ({ document, title: 'X' }), 'SCOPE_MISMATCH'],
	] as const)(
		'waits for that entry when it is let in through a document: %s',
		async (name, input, code) => {
			const made = await making();
			const { kernel, note, scope, workspace } = made;
			const document = await freshNote(made);
			// Main shows the project already, so opening one of its documents moves nothing else.
			void kernel.call('scope-set', { project: 'fresh' });
			await settled();
			const inside = name === 'document-link-add' ? scope : { workspace };
			const call = kernel.call(name, input(document, note), { scope: inside });
			await settled();
			await made.end();
			expect((await call).error?.code).toBe(code);
			const order = await sameOrder(made);
			expect(order.lastIndexOf('project-create')).toBeLessThan(order.lastIndexOf(name));
		}
	);

	it.each(['view-state-get', 'view-state-set'])(
		"waits for that entry when it names the project's layout: %s",
		async (name) => {
			const made = await making();
			const { kernel, workspace, fresh } = made;
			const layout = kernel.call('layout-get', {}, { scope: { workspace, project: fresh } });
			await settled();
			const id = `loam.layout.probe@${fresh}`;
			const input = name === 'view-state-get' ? { id } : { id, state: {} };
			const call = kernel.call(name, input, { scope: { workspace } });
			await settled();
			await made.end();
			good(await layout);
			good(await call);
			const order = await sameOrder(made);
			expect(order.lastIndexOf('project-create')).toBeLessThan(order.lastIndexOf(name));
		}
	);

	it.each([
		['appearance-get', {}],
		['workspace-get', {}],
		// Its app takes the workspace alone, and its entry says the scope it was narrowed to.
		['solo-where', {}],
	])('does not wait in the new project when it does not use it: %s', async (name, input) => {
		const made = await making();
		void made.kernel.call('scope-set', { project: 'fresh' });
		await settled();
		const call = made.kernel.call<unknown>(name, input);
		const ended = await endedNow(call);
		await made.end();
		good(await call);
		const order = await sameOrder(made);
		expect(order.lastIndexOf(name)).toBeLessThan(order.lastIndexOf('project-create'));
		expect(ended).toBe(true);
	});

	it('waits in the new project when a replay would be refused there, whatever project it names', async () => {
		const made = await making();
		void made.kernel.call('scope-set', { project: 'fresh' });
		await settled();
		const call = made.kernel.call('document-create', { ...NOTE, project: 'atlas' });
		await settled();
		await made.end();
		expect(good(await call)).toMatchObject({ scope: made.scope });
		expect((await sameOrder(made)).slice(-3)).toEqual([
			'project-create',
			'scope-set',
			'document-create',
		]);
	});

	it.each([
		['autonomy-list', {}],
		['autonomy-get', { command: 'document-create' }],
	])('waits for that entry when it answers for that project: %s', async (name, input) => {
		const made = await making();
		const { workspace, fresh } = made;
		const calls = [
			made.kernel.call<unknown>(name, input, { scope: { workspace, project: fresh } }),
			made.kernel.call<unknown>(name, { ...input, project: fresh }, { scope: { workspace } }),
		];
		await settled();
		await made.end();
		for (const call of calls) good(await call);
		expect((await sameOrder(made)).slice(-3)).toEqual(['project-create', name, name]);
	});

	it('waits for that entry when it lets an agent member into that project', async () => {
		const made = await making();
		const call = made.kernel.call('agent-member-add', {
			name: 'Reviewer',
			sponsor: 'mock-user-alice@example.com',
			access: { workspace: false, projects: ['fresh'] },
		});
		await settled();
		await made.end();
		good(await call);
		expect((await sameOrder(made)).slice(-2)).toEqual(['project-create', 'agent-member-add']);
	});

	it('waits for that entry when it shows a toast there that stays', async () => {
		const made = await making();
		const { workspace, fresh } = made;
		const input = { message: 'Stays', sticky: true };
		const call = made.kernel.call('toast-show', input, { scope: { workspace, project: fresh } });
		await settled();
		await made.end();
		good(await call);
		expect((await sameOrder(made)).slice(-2)).toEqual(['project-create', 'toast-show']);
	});

	it('waits for that entry when an agent shows a toast there, or lists or dismisses it', async () => {
		const made = await making();
		const { workspace, fresh } = made;
		const { agent } = made.kernel;
		const scope = { workspace, project: fresh };
		const toast = agent.call('toast-show', { message: 'Leaves' }, { scope });
		await settled();
		const list = agent.call<{ overlays: unknown[] }>('overlay-list', {}, { scope: { workspace } });
		await settled();
		const dismiss = agent.call('overlay-dismiss', { overlayId: 'ovl-1' }, { scope: { workspace } });
		await settled();
		await made.end();
		good(await toast);
		expect(good(await list).overlays).toHaveLength(1);
		good(await dismiss);
		expect((await sameOrder(made)).slice(-4)).toEqual([
			'project-create',
			'toast-show',
			'overlay-list',
			'overlay-dismiss',
		]);
	});

	it.each([
		['app-open', { instance: 'tasks' }],
		['app-close', {}],
		['scope-set', { project: null }],
		['scope-set', { project: 'atlas' }],
		['shell-open', { kind: 'project', project: 'FRESH', scope: { workspace: 'personal' } }],
	])('waits for that entry when main shows that project: %s %j', async (name, given) => {
		const made = await making();
		const { workspace, fresh } = made;
		void made.kernel.call('scope-set', { project: 'fresh' });
		await settled();
		const input = name === 'shell-open' ? { target: { ...given, project: fresh } } : given;
		const call = made.kernel.call<unknown>(name, input, { scope: { workspace } });
		await settled();
		await made.end();
		good(await call);
		// The slow query answers with main as it is by then, so a replay of closing the app differs in that answer alone.
		const order =
			name === 'app-close'
				? (await made.journal.read()).map(({ command }) => command)
				: await sameOrder(made);
		expect(order.slice(-3)).toEqual(['project-create', 'scope-set', name]);
	});

	it('waits for that entry when it is refused after it was let in: shell-open', async () => {
		const made = await making();
		const { workspace, fresh: project, scope } = made;
		const target = { kind: 'project', project, scope };
		const call = made.kernel.call('shell-open', { target }, { scope: { workspace } });
		await settled();
		await made.end();
		expect((await call).error?.code).toBe('SCOPE_MISMATCH');
		expect((await sameOrder(made)).slice(-2)).toEqual(['project-create', 'shell-open']);
	});

	it('waits for that entry when it reads or lists the notice of a toast there', async () => {
		const made = await making();
		const { workspace, fresh } = made;
		const { agent } = made.kernel;
		const at = { scope: { workspace } };
		const input = { message: 'Stays', sticky: true };
		const toast = made.kernel.call('toast-show', input, { scope: { workspace, project: fresh } });
		await settled();
		const notification = (await made.store.list<{ id: string }>('notification')).data[0]?.id;
		const list = agent.call<{ notifications: unknown[] }>('notification-list', {}, at);
		const read = made.kernel.call('notification-read', { notification }, at);
		await settled();
		await made.end();
		good(await toast);
		expect(good(await list).notifications).toHaveLength(1);
		good(await read);
		const [first, second, ...rest] = (await sameOrder(made)).slice(-4);
		expect([first, second]).toEqual(['project-create', 'toast-show']);
		expect(rest.sort()).toEqual(['notification-list', 'notification-read']);
	});

	it('waits for that entry when an agent opens a notice there in the inbox', async () => {
		const made = await making();
		const { workspace, fresh } = made;
		const { agent } = made.kernel;
		const scope = { workspace, project: fresh };
		const push = agent.call('notification-push', { title: 'Done' }, { scope });
		await settled();
		const path = (await made.store.list<{ id: string }>('notification')).data[0]?.id;
		const open = agent.call('section-open', { section: 'inbox', path }, { scope: { workspace } });
		await settled();
		await made.end();
		good(await push);
		good(await open);
		const order = (await sameOrder(made)).slice(-3);
		expect(order).toEqual(['project-create', 'notification-push', 'section-open']);
	});

	/** What a document holds is its own: nothing of it is read, however deep it goes, or names a project. */
	const deep = () => {
		let value: unknown = 'end';
		for (let depth = 0; depth < 12_000; depth++) value = [value];
		return value;
	};
	const round = () => {
		const value: Record<string, unknown> = {};
		value.self = value;
		return value;
	};
	it.each([
		['is nested deep', deep],
		['holds itself', round],
		['names the project', () => ({ content: { myProject: 'fresh' } })],
	])('does not read what a call sends: it %s', async (_what, envelope) => {
		const made = await making();
		const input = () => ({ type: 'probe', project: 'atlas', envelope: envelope() });
		const call = made.kernel.call('document-import', input());
		const ended = await endedNow(call);
		await made.end();
		// It answers as it does when no project is being made.
		expect((await call).error).toEqual((await made.kernel.call('document-import', input())).error);
		expect(ended).toBe(true);
	});
});

describe('#5933: what a call reads of a project beside the check that lets it in', () => {
	const beacon = (made: Windows) => made.other.scopes.beacon as ScopeV1;

	it.each([
		[
			'names it as it is now',
			'document-rename',
			(document: string) => ({ document, title: 'X' }),
			'project-update',
			{ project: 'atlas', name: 'Renamed Atlas' },
			'SCOPE_MISMATCH',
		],
		[
			'says it is archived',
			'document-create',
			() => ({ ...NOTE, project: 'atlas' }),
			'project-archive',
			{ project: 'atlas' },
			'PROJECT_ARCHIVED',
		],
	] as const)(
		'a refused write that %s waits for the entry that made it so',
		async (_what, name, input, change, given, code) => {
			const made = await windows();
			const end = await slowQuery(made);
			const changing = made.kernel.call(change, given);
			await settled();
			const call = made.kernel.call(name, input(made.note), { scope: beacon(made) });
			await settled();
			await end();
			good(await changing);
			const { error } = await call;
			expect(error?.code).toBe(code);
			if (code === 'SCOPE_MISMATCH')
				expect(error?.details).toMatchObject({ project: { name: 'Renamed Atlas' } });
			expect((await sameOrder(made)).slice(-2)).toEqual([change, name]);
		}
	);

	it('a list refused by a change waits for the entry of that change though its caller has left', async () => {
		const made = await windows();
		const end = await slowQuery(made);
		const listing = holdNext(made.store as MemoryAdapter, 'list', 'document');
		const { call, leave } = await leaving(made, 'document-list', { project: 'atlas' });
		await listing.began;
		await made.as('bob@example.com');
		const closing = made.kernel.call('project-update', CLOSE);
		await vi.waitFor(async () =>
			expect(await made.store.get('project', made.scope.project as string)).toMatchObject(CLOSED)
		);
		await settled();
		listing.end();
		await leave();
		await end();
		good(await closing);
		expect((await call).error?.code).toBe('PROJECT_NOT_FOUND');
		expect((await sameOrder(made)).slice(-2)).toEqual(['project-update', 'document-list']);
	});

	it.each([
		['no folder is asked for, so the project may change', {}, true],
		['a folder is asked for, which the change waits for', { part: null }, false],
	])('document-list: %s', async (_what, asked, ends) => {
		const made = await windows();
		const { kernel, scope } = made;
		const other = beacon(made).project as string;
		// A list of another project's documents is held, a new one waits for it, and the list of Atlas for that.
		const listing = holdNext(made.store as MemoryAdapter, 'list', 'document');
		const slow = kernel.call('document-list', { project: other });
		await listing.began;
		const create = kernel.call('document-create', { ...NOTE, project: other });
		await settled();
		const list = kernel.call('document-list', { project: 'atlas', ...asked });
		await settled();
		const archive = kernel.call('project-archive', { project: 'atlas' }, { scope });
		const ended = await endedNow(archive);
		listing.end();
		for (const one of [slow, create, list, archive]) good<unknown>(await one);
		const order = await sameOrder(made);
		expect(ended).toBe(ends);
		expect(order.indexOf('project-archive') < order.lastIndexOf('document-list')).toBe(ends);
	});

	it.each(['document-rename', 'tasks-complete'])(
		"does not say the name of the caller's own project once it is closed to them: %s",
		async (name) => {
			const made = await windows();
			const { kernel, scope, note, as } = made;
			const store = made.store as MemoryAdapter;
			good(await kernel.call('tasks-add', { task: 't1', title: 'Task' }, { scope }));
			const reading =
				name === 'tasks-complete'
					? holdNext(store, 'list', 'app-tasks')
					: holdNext(store, 'get', 'document');
			const input = name === 'tasks-complete' ? { task: 't1' } : { document: note, title: 'X' };
			const call = kernel.call(name, input, { scope: beacon(made) });
			await reading.began;
			await as('bob@example.com');
			const closing = kernel.call('project-update', {
				...CLOSED,
				project: 'beacon',
				name: 'Secret Beacon',
			});
			await vi.waitFor(async () =>
				expect(await store.get('project', beacon(made).project as string)).toMatchObject(CLOSED)
			);
			await settled();
			reading.end();
			const { error } = await call;
			good(await closing);
			expect(error?.code).toBe('SCOPE_MISMATCH');
			expect(error?.message).toMatch(/is in the project Atlas, not this project$/);
			await sameOrder(made);
		}
	);
});
