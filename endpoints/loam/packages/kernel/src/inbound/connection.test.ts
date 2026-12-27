/**
 * The project an outside connection works in (#5682; phase 6 specification, 10.8): said once with
 * `connection-project-set`, checked again before every command that uses it, and never guessed. Whenever Loam does not
 * know which project applies, the call is refused and nothing falls back to the workspace. The job is
 * `docs/phases/6-hosts/scenarios/work-in-one-project.scenario.yaml`'s.
 */
import { fileURLToPath } from 'node:url';
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { isBatchResult, isPipelineResult } from '@lushly-dev/afd-core';
import type { ManifestV3 } from '@lushly-dev/loam-manifest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readScenario, runScenario } from '../../scenarios/runner.js';
import {
	data,
	disposeAll,
	type SetupOptions,
	setup,
	trust,
} from '../copilot/fixtures/trusted-app.js';
import {
	createScopedWorkspace,
	DUAL_DEFINITION,
	DUAL_MANIFEST,
	type ScopedWorkspace,
	type ScopedWorkspaceOptions,
	scopedPackages,
} from '../scope/fixtures.js';
import { documentsDeployment, documentsPorts } from '../testing-documents.js';
import { createFixturePorts } from '../testing-probe.js';
import { CONNECTIONS_MAX } from './connection.js';
import {
	createInboundDispatcher,
	INBOUND_LABELS_KEY,
	type InboundDispatcherV1,
	type InboundSourceV1,
} from './index.js';

const made: ScopedWorkspace[] = [];
afterEach(async () => {
	await Promise.all(made.splice(0).map(({ kernel }) => kernel.dispose()));
	await disposeAll();
});

/** `dual` with `dual-where`, which answers the scope its call ran in, exposed to MCP. */
const DUAL_INBOUND: ManifestV3 = {
	...DUAL_MANIFEST,
	commands: (DUAL_MANIFEST.commands ?? []).map((command) =>
		command.name === 'dual-where' ? { ...command, expose: { mcp: true } } : command
	),
} as ManifestV3;

async function open(options: ScopedWorkspaceOptions = {}) {
	const workspace = await createScopedWorkspace({
		agentsAct: true,
		ports: createFixturePorts({
			...scopedPackages(),
			'fixtures/dual/': { manifest: DUAL_INBOUND, definition: DUAL_DEFINITION },
		}),
		...options,
	});
	made.push(workspace);
	await workspace.kernel.appsReady;
	const source: InboundSourceV1 = {
		agent: workspace.kernel.agent,
		commands: () => workspace.inboundCommands(),
	};
	return { ...workspace, source, inbound: createInboundDispatcher(source) };
}

type Answer = {
	success: boolean;
	data?: unknown;
	error?: { code: string; message: string; suggestion?: string; recovery?: unknown };
	[INBOUND_LABELS_KEY]?: unknown;
};

const id = (n: number) => String(n).padStart(22, 'x');
let next = 0;

/** One outside connection: `initialize`, then calls that carry what the host took from its session. */
async function connect(
	inbound: InboundDispatcherV1,
	connection: string | undefined = id(++next),
	client: string | undefined = 'sketcher',
	begin = true
) {
	const ask = async (method: string, params?: unknown) =>
		(await inbound.handle({ jsonrpc: '2.0', id: ++next, method, params }, client, connection)) as {
			result?: Record<string, unknown>;
			error?: { code: number };
		};
	if (begin) await ask('initialize', { protocolVersion: '2025-06-18' });
	const call = async (
		name: string,
		args: Record<string, unknown> = {},
		scope?: unknown
	): Promise<Answer> =>
		(
			await ask('tools/call', {
				name,
				arguments: args,
				...(scope === undefined ? {} : { _meta: { 'dev.loam/scope': scope } }),
			})
		).result?.structuredContent as Answer;
	return {
		ask,
		call,
		connection,
		set: (project: string | null) => call('connection-project-set', { project }),
		get: async () => (await call('connection-project-get')).data,
		where: async (scope?: unknown) => {
			const answer = await call('dual-where', {}, scope);
			return answer.error?.code ?? (answer.data as { scope: { project?: string } }).scope;
		},
	};
}

/** The scope a journal entry's call ran in. */
const scopeOf = (entry: unknown) => (entry as { context?: { scope?: unknown } }).context?.scope;

const UNSET = 'HOST_LOAM_CONNECTION_PROJECT_UNSET';
const WORKSPACE = { workspace: 'personal' };

/** The commands that still answer while no project is set, so an agent can always find its way back. */
const STILL: Record<string, Record<string, unknown>> = {
	'workspace-get': {},
	'project-list': {},
	'project-get': { project: 'atlas' },
	'confirmation-get': { notification: 'ntf_0000000000000000' },
	'confirmation-withdraw': { notification: 'ntf_0000000000000000' },
	'task-get': { task: 'task_0' },
	'task-list': {},
	'task-cancel': { task: 'task_0' },
};

/** Runs `then` after each call that reaches the kernel, and gives the names of those calls. */
function watch(source: InboundSourceV1, then: (at: number) => Promise<unknown>): string[] {
	const calls: string[] = [];
	const call = source.agent.call as (...args: unknown[]) => Promise<unknown>;
	source.agent = {
		call: (async (...args: unknown[]) => {
			calls.push(args[0] as string);
			const at = calls.length;
			const answer = await call(...args);
			await then(at);
			return answer;
		}) as never,
	};
	return calls;
}
const WHERE = { command: 'dual-where', input: {} };

describe('an outside connection says once which project it works in (#5682)', () => {
	it('does the job its scenario file tells', async () => {
		const { inbound } = await open({ deployment: documentsDeployment(), ports: documentsPorts() });
		const { call } = await connect(inbound);
		const folder = new URL('../../../../docs/phases/6-hosts/scenarios/', import.meta.url);
		const file = readScenario(fileURLToPath(folder), 'work-in-one-project.scenario.yaml');
		const run = (command: string, input: unknown) => call(command, input as never) as never;
		const { passed, detail } = await runScenario(file, {
			call: run,
			agent: run,
			port: (_instance, command, input) => run(command, input),
			inactiveApp: 'dual',
		});
		expect(passed, detail).toBe(true);
	});

	it('starts in the workspace, then runs every call there once set, by slug or id, and goes back', async () => {
		const { inbound, scopes, projects } = await open();
		const agent = await connect(inbound);
		expect(await agent.get()).toEqual({ state: 'workspace', project: null });
		expect(await agent.where()).toEqual(WORKSPACE);
		const set = await agent.set('atlas');
		const atlas = { state: 'project', project: { id: projects.atlas.id, slug: 'atlas' } };
		// The project's id and slug, and never its name, which anyone in it may have written.
		expect(set).toMatchObject({ success: true, data: atlas });
		expect(set.data).toEqual(atlas);
		expect(set[INBOUND_LABELS_KEY]).toEqual({ mode: 'trusted', sources: [] });
		expect(await agent.get()).toEqual(atlas);
		expect(await agent.where()).toEqual(scopes.atlas);
		// Through the meta-tools too, which carry no scope of their own.
		for (const [name, args] of [
			['afd-call', { command: 'dual-where', input: {} }],
			['afd-batch', { commands: [{ command: 'dual-where', input: {} }] }],
			['afd-pipe', { steps: [{ command: 'dual-where', input: {} }] }],
		] as const)
			expect(JSON.stringify(await agent.call(name, args)), name).toContain(projects.atlas.id);
		await agent.set(projects.beacon.id);
		expect(await agent.where()).toEqual(scopes.beacon);
		expect((await agent.set(null)).data).toEqual({ state: 'workspace', project: null });
		expect(await agent.where()).toEqual(WORKSPACE);
	});

	it('is set through afd-call, and refused inside a batch or a pipe before any step runs', async () => {
		const { inbound, scopes, source } = await open();
		const agent = await connect(inbound);
		const step = { command: 'connection-project-set', input: { project: 'atlas' } };
		expect((await agent.call('afd-call', step)).success).toBe(true);
		expect(await agent.where()).toEqual(scopes.atlas);
		const move = { command: 'connection-project-set', input: { project: 'beacon' } };
		const calls = watch(source, async () => {});
		// A step beside it would run where the connection was, after the agent said where it wants to work.
		for (const answer of [
			await agent.call('afd-batch', { commands: [move, WHERE] }),
			await agent.call('afd-pipe', { steps: [WHERE, move], options: { continueOnFailure: true } }),
		]) {
			expect(answer).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } });
			expect(isBatchResult(answer) || isPipelineResult(answer)).toBe(true);
			expect(answer.error?.message).toContain('Nothing ran');
			expect(answer[INBOUND_LABELS_KEY]).toEqual({ mode: 'trusted', sources: [] });
		}
		expect(calls).toEqual([]);
		expect(await agent.where()).toEqual(scopes.atlas);
	});

	it('keeps two connections of one client name apart, and starts a new one in the workspace', async () => {
		const { inbound, scopes } = await open();
		const one = await connect(inbound);
		const two = await connect(inbound);
		await Promise.all([one.set('atlas'), two.set('beacon')]);
		expect(await Promise.all([one.where(), two.where(), one.where()])).toEqual([
			scopes.atlas,
			scopes.beacon,
			scopes.atlas,
		]);
		// The client begins again: the host gives it another id.
		expect(await (await connect(inbound)).where()).toEqual(WORKSPACE);
		expect(await one.where()).toEqual(scopes.atlas);
	});

	it('gives a call’s own scope the last word for that call, in _meta or meta, the workspace included', async () => {
		const { inbound, scopes } = await open();
		const agent = await connect(inbound);
		const lost = await connect(inbound, id(90_001), 'sketcher', false);
		await agent.set('atlas');
		for (const { where, call } of [agent, lost]) {
			expect(await where(scopes.beacon)).toEqual(scopes.beacon);
			expect(await where(WORKSPACE)).toEqual(WORKSPACE);
			for (const [name, args] of [
				['afd-call', { command: 'dual-where', input: {} }],
				['afd-batch', { commands: [{ command: 'dual-where', input: {} }] }],
			] as const) {
				const meta = { 'dev.loam/scope': scopes.beacon };
				const answer = JSON.stringify(await call(name, { ...args, meta }));
				expect(answer, name).toContain(scopes.beacon.project);
			}
		}
		// `null` names no scope, so the connection's project stands; and the call moved nothing.
		expect(await agent.where(null)).toEqual(scopes.atlas);
		expect(await lost.where(null)).toBe(UNSET);
	});

	it('journals each call in the project it ran in, and the choice itself nowhere', async () => {
		const { inbound, scopes, journal } = await open();
		const agent = await connect(inbound);
		await agent.set('atlas');
		await agent.where();
		const entries = (await journal.read()).filter(
			(entry) => (entry as { actor?: { kind: string } }).actor?.kind === 'agent'
		);
		// `dual-where` reads its project with a call of its own.
		expect(entries.map((entry) => (entry as { command: string }).command)).toEqual([
			'project-get',
			'dual-where',
		]);
		expect(entries.map(scopeOf)).toEqual([scopes.atlas, scopes.atlas]);
		expect(JSON.stringify(await journal.read())).not.toContain(agent.connection);
	});

	it('lists the two commands with the others, the same for every connection', async () => {
		const { inbound } = await open();
		const agent = await connect(inbound);
		const list = async () =>
			(
				(await agent.ask('tools/list')) as { result: { tools: Array<{ name: string }> } }
			).result.tools.map(({ name }) => name);
		const names = await list();
		expect(names).toEqual(
			expect.arrayContaining(['connection-project-get', 'connection-project-set'])
		);
		await agent.set('atlas');
		expect(await list()).toEqual(names);
		const begun = await agent.ask('initialize', {});
		expect(begun.result?.instructions).toContain('connection-project-set');
		expect(begun.result?.capabilities).not.toHaveProperty('tools.listChanged');
	});
});

describe('when Loam does not know which project applies, nothing falls back to the workspace (#5682)', () => {
	it('answers a missing project and a restricted one alike, and refuses the next call', async () => {
		const { inbound, scopes } = await open();
		const agent = await connect(inbound);
		const refusals: unknown[] = [];
		for (const project of ['nowhere', 'citadel']) {
			await agent.set('atlas');
			expect(await agent.where()).toEqual(scopes.atlas);
			const refused = await agent.set(project);
			expect(refused.error?.code).toBe('PROJECT_NOT_FOUND');
			expect(refused.error?.suggestion).toMatch(/project-list.*this connection has no project/s);
			refusals.push(refused);
			// An agent that missed the refusal does not go on in the project it had.
			expect(await agent.where()).toBe(UNSET);
			expect(await agent.get()).toEqual({ state: 'unset', project: null });
		}
		expect(refusals[0]).toEqual(refusals[1]);
	});

	it('leaves no project after a choice nobody can read, from a project or the workspace', async () => {
		const { inbound } = await open();
		const agent = await connect(inbound);
		const set = 'connection-project-set';
		for (const input of [
			{},
			'{"project":"beacon"}',
			['beacon'],
			null,
			{ project: '' },
			{ project: 'x'.repeat(129) },
			{ project: 7 },
			{ projectId: 'beacon' },
			{ project: 'beacon', more: 1 },
		])
			for (const from of ['atlas', null])
				for (const send of [
					() => agent.call(set, input as never),
					() => agent.call('afd-call', { command: set, input }),
					() => agent.call('connection', { action: 'project-set', params: input }),
				]) {
					await agent.set(from);
					// Arguments that are no object are refused as a request, before any command's own words.
					const answer = await send();
					if (answer) expect(answer.success, JSON.stringify(input)).toBe(false);
					if (answer) expect(answer.error?.suggestion).toContain('has no project');
					expect(await agent.where(), JSON.stringify(input)).toBe(UNSET);
				}
	});

	it('refuses a connection the page has no record of until it chooses, saying nothing ran and what to run', async () => {
		const { inbound, source, scopes, journal } = await open();
		const before = await connect(inbound);
		await before.set('atlas');
		// The page reloads: a new dispatcher, and the client keeps its session.
		const after = await connect(
			createInboundDispatcher(source),
			before.connection,
			'sketcher',
			false
		);
		const entries = (await journal.read()).length;
		const refused = await after.call('dual-where');
		expect(refused.error).toMatchObject({
			code: UNSET,
			message: expect.stringContaining('dual-where did not run'),
			suggestion: expect.stringContaining('connection-project-set'),
			recovery: { kind: 'call', command: 'connection-project-set', thenRetry: true },
		});
		expect(refused[INBOUND_LABELS_KEY]).toEqual({ mode: 'trusted', sources: [] });
		expect((await journal.read()).length).toBe(entries);
		// The way back: list, choose, and the same call again.
		expect((await after.call('project-list')).success).toBe(true);
		expect((await after.set('atlas')).success).toBe(true);
		expect(await after.where()).toEqual(scopes.atlas);
	});

	it('still answers what an agent needs to choose, and to end what it began', async () => {
		const { inbound } = await open();
		const lost = await connect(inbound, id(90_002), 'sketcher', false);
		for (const [name, args] of Object.entries(STILL)) {
			const { success, error } = await lost.call(name, args);
			// Each is served here and answers for itself, if only that there is no such thing.
			expect(
				success || /NOT_FOUND|EXPIRED|UNKNOWN/.test(error?.code ?? ''),
				`${name} ${error?.code}`
			).toBe(true);
			expect(error?.code, name).not.toBe('COMMAND_NOT_FOUND');
		}
		expect((await lost.call('afd-discover', { search: 'project' })).success).toBe(true);
		expect((await lost.call('afd-detail', { command: ['project-list'] })).success).toBe(true);
		expect((await lost.call('document-list')).error?.code).toBe(UNSET);
	});

	it('reads one connection’s project by its id and its name together', async () => {
		const { inbound, scopes } = await open();
		const one = await connect(inbound);
		await one.set('atlas');
		const other = await connect(inbound, one.connection, 'another', false);
		expect(await other.get()).toEqual({ state: 'unset', project: null });
		expect(await other.where()).toBe(UNSET);
		await other.set('beacon');
		expect(await one.where()).toEqual(scopes.atlas);
	});

	it('works in the workspace with no connection, as before, and can hold no project', async () => {
		const { inbound } = await open();
		for (const client of [undefined, 'sketcher']) {
			const ask = async (name: string, args: Record<string, unknown> = {}) =>
				(
					(await inbound.handle(
						{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
						client
					)) as { result: { structuredContent: Answer } }
				).result.structuredContent;
			expect((await ask('dual-where')).data).toMatchObject({ scope: WORKSPACE });
			expect((await ask('connection-project-get')).data).toEqual({
				state: 'workspace',
				project: null,
			});
			const refused = await ask('connection-project-set', { project: 'atlas' });
			expect(refused.error?.code).toBe('SESSION_REQUIRED');
			expect(refused.error?.suggestion).toMatch(/meta.*initialize/);
			expect((await ask('dual-where')).data).toMatchObject({ scope: WORKSPACE });
		}
	});

	it('refuses an id the host never issues, as it does a name', async () => {
		const { inbound } = await open();
		for (const connection of ['', 7, null, 'short', `${id(1)}x`, `${id(1).slice(1)}.`])
			expect(
				await inbound.handle({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'sketcher', connection)
			).toMatchObject({ error: { code: -32600 } });
	});

	it('forgets the least used past its limit, those with no project first, and refuses them', async () => {
		const { inbound, scopes } = await open();
		const held = await connect(inbound);
		const used = await connect(inbound);
		const idle = await connect(inbound);
		await held.set('atlas');
		await used.where();
		for (let index = 0; index < CONNECTIONS_MAX - 2; index++) await connect(inbound);
		// The least used with no project went, and neither the older one that made a call nor the one that holds a project.
		expect(await held.where()).toEqual(scopes.atlas);
		expect(await used.where()).toEqual(WORKSPACE);
		expect(await idle.where()).toBe(UNSET);
	});
});

describe('the person’s access is checked again before each command (#5682)', () => {
	it('stops when the person loses the project or another signs in, and in the middle of a batch', async () => {
		for (const lose of ['access', 'person'] as const) {
			const auth = new MockAuthAdapter();
			const { inbound, source, kernel } = await open({ auth });
			const signIn = (email: string) =>
				kernel.call('auth-sign-in', { method: 'credentials', email, password: 'x' });
			await signIn('someone@example.com');
			const change = () =>
				lose === 'person'
					? signIn('other@example.com')
					: // Another member keeps the project to themselves, and the first person is signed in again.
						signIn('other@example.com')
							.then(() =>
								kernel.call('project-update', {
									project: 'atlas',
									access: { mode: 'restricted', members: ['mock-user-other@example.com'] },
								})
							)
							.then((updated) => (updated.success ? signIn('someone@example.com') : updated));
			const agent = await connect(inbound);
			expect((await agent.set('atlas')).success).toBe(true);
			// The second step of a batch: the first changes what the person may enter.
			const calls = watch(source, async (at) => {
				if (at === 1) expect((await change()).success, lose).toBe(true);
			});
			const batch = await agent.call('afd-batch', {
				commands: [WHERE, WHERE],
				options: { parallelism: 1 },
			});
			expect(JSON.stringify(batch), lose).toContain(UNSET);
			expect(calls, lose).toEqual(['dual-where']);
			expect(await agent.where(), lose).toBe(UNSET);
			expect(calls, lose).toEqual(['dual-where']);
			expect(await agent.get()).toEqual({ state: 'unset', project: null });
		}
	});

	it('goes on in no project for the rest of a batch once a step was refused, though the person is back', async () => {
		const { inbound, source, kernel } = await open({ auth: new MockAuthAdapter() });
		const signIn = (email: string) =>
			kernel.call('auth-sign-in', { method: 'credentials', email, password: 'x' });
		await signIn('someone@example.com');
		const agent = await connect(inbound);
		expect((await agent.set('atlas')).success).toBe(true);
		const calls = watch(source, async (at) => {
			const { success } = await signIn(at === 1 ? 'other@example.com' : 'someone@example.com');
			expect(success).toBe(true);
		});
		const batch = await agent.call('afd-batch', {
			// `workspace-get` still answers, and by its end the first person is back.
			commands: [WHERE, WHERE, { command: 'workspace-get', input: {} }, WHERE],
			options: { parallelism: 1 },
		});
		expect(JSON.stringify(batch).split(UNSET)).toHaveLength(3);
		expect(calls).toEqual(['dual-where', 'workspace-get']);
	});

	it('keeps a newer choice when a call that arrived before it finds its own project closed', async () => {
		const { inbound, scopes, source, kernel } = await open({ auth: new MockAuthAdapter() });
		const signIn = (email: string) =>
			kernel.call('auth-sign-in', { method: 'credentials', email, password: 'x' });
		await signIn('someone@example.com');
		const agent = await connect(inbound);
		expect((await agent.set('atlas')).success).toBe(true);
		const before = source.agent;
		watch(source, async (at) => {
			if (at !== 1) return;
			await signIn('other@example.com');
			expect((await agent.set('beacon')).success).toBe(true);
		});
		const batch = await agent.call('afd-batch', {
			commands: [WHERE, WHERE],
			options: { parallelism: 1 },
		});
		source.agent = before;
		expect(JSON.stringify(batch)).toContain(UNSET);
		expect(await agent.where()).toEqual(scopes.beacon);
	});

	it('ends in no project when two choices sent at once disagree on whether it has one', async () => {
		const { inbound } = await open();
		const agent = await connect(inbound);
		const [made, refused] = await Promise.all([agent.set('atlas'), agent.set('nowhere')]);
		expect([made.success, refused.success]).toEqual([true, false]);
		expect(await agent.where()).toBe(UNSET);
	});

	it('decides a set with no wait, so a call that arrives after it runs in the new project', async () => {
		const { inbound, scopes } = await open();
		const agent = await connect(inbound);
		await agent.set('atlas');
		const moving = agent.set('beacon');
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(await agent.where()).toEqual(scopes.beacon);
		expect((await moving).success).toBe(true);
	});

	it('keeps a whole batch or pipe in the project it arrived in, what it reads of it included', async () => {
		const { inbound, scopes, source, projects } = await open();
		const steps = [WHERE, { command: 'connection-project-get', input: {} }, WHERE];
		for (const [name, args] of [
			['afd-batch', { commands: steps, options: { parallelism: 1 } }],
			['afd-pipe', { steps }],
		] as const) {
			const agent = await connect(inbound);
			await agent.set('atlas');
			const before = source.agent;
			// Another agent on the same connection moves it while the first step runs.
			const calls = watch(source, async (at) => {
				if (at === 1) expect((await agent.set('beacon')).success).toBe(true);
			});
			const answer = JSON.stringify(await agent.call(name, args));
			source.agent = before;
			expect(calls, name).toEqual(['dual-where', 'dual-where']);
			expect(answer.split(projects.atlas.id).length - 1, name).toBeGreaterThanOrEqual(3);
			expect(answer, name).not.toContain(projects.beacon.id);
			expect(await agent.where(), name).toEqual(scopes.beacon);
		}
	});
});

describe('the person sees which project each outside connection works in (#5682)', () => {
	type Row = {
		connection: string;
		client: string | null;
		number: number;
		state: string;
		project: { id: string; slug: string; name: string } | null;
		usedAt: number;
	};
	const list = async ({ kernel }: Pick<ScopedWorkspace, 'kernel'>) =>
		(await kernel.call<{ connections: Row[] }>('connection-list')).data?.connections ?? [];
	/** Each connection in words: its name and number, and where it works. */
	const rows = async (workspace: Pick<ScopedWorkspace, 'kernel'>) =>
		(await list(workspace)).map(
			({ client, number, state, project }) => `${client} ${number}: ${project?.name ?? state}`
		);

	it('does the job its scenario file tells', async () => {
		const { inbound, kernel } = await open();
		const { call } = await connect(inbound);
		const folder = new URL('../../../../docs/phases/6-hosts/scenarios/', import.meta.url);
		const file = readScenario(fileURLToPath(folder), 'see-where-agents-work.scenario.yaml');
		const { passed, detail } = await runScenario(file, {
			call: (command, input) => kernel.call(command, input),
			agent: (command, input) => call(command, input as never) as never,
			port: () => Promise.reject(new Error('No app calls here')),
			inactiveApp: 'dual',
		});
		expect(passed, detail).toBe(true);
	});

	it('numbers those of one name, the newest first, each with its own project', async () => {
		const workspace = await open();
		const { inbound } = workspace;
		expect(await rows(workspace)).toEqual([]);
		const one = await connect(inbound);
		const two = await connect(inbound);
		const other = await connect(inbound, undefined, 'cursor');
		await one.set('atlas');
		await two.set('beacon');
		// A call moves none of them, so what the person reads stays where it is.
		await one.where();
		const seen = ['cursor 1: workspace', 'sketcher 2: Beacon', 'sketcher 1: Atlas'];
		expect(await rows(workspace)).toEqual(seen);
		// One that has to choose again keeps its number.
		await one.set('nowhere');
		expect(await rows(workspace)).toEqual([...seen.slice(0, 2), 'sketcher 1: unset']);
		await one.set(null);
		await other.set('atlas');
		expect(await rows(workspace)).toEqual([
			'cursor 1: Atlas',
			'sketcher 2: Beacon',
			'sketcher 1: workspace',
		]);
	});

	it('counts names that read alike as one, and gives a client with no name none', async () => {
		const workspace = await open();
		for (const client of ['claude-code', 'claude-code-cli', undefined, 'copilot'])
			await workspace.inbound.handle(
				{ jsonrpc: '2.0', id: 1, method: 'initialize' },
				client,
				id(++next)
			);
		expect(await rows(workspace)).toEqual([
			'copilot 2: workspace',
			'null 1: workspace',
			'claude-code-cli 2: workspace',
			'claude-code 1: workspace',
		]);
	});

	it('says when each was last used, by the kernel’s clock', async () => {
		let now = Date.UTC(2026, 0, 1);
		const workspace = await open({ clock: () => now });
		const one = await connect(workspace.inbound);
		expect((await list(workspace))[0]?.usedAt).toBe(now);
		now += 60_000;
		await one.where();
		expect((await list(workspace))[0]?.usedAt).toBe(now);
	});

	it('gives no connection’s id to the person, the journal or an event', async () => {
		const workspace = await open();
		const { inbound, kernel, journal } = workspace;
		const events: unknown[] = [];
		kernel.subscribe((event) => events.push(event));
		const agent = await connect(inbound);
		await agent.set('atlas');
		await agent.where();
		const listed = await kernel.call('connection-list');
		const first = (listed.data as { connections: Row[] }).connections[0];
		expect(Object.keys(first ?? {}).sort()).toEqual([
			'client',
			'connection',
			'number',
			'project',
			'state',
			'usedAt',
		]);
		expect(first?.connection).toMatch(/^con_[0-9a-f]{32}$/);
		expect(first?.connection).not.toBe(agent.connection);
		const entries = await journal.read();
		expect(JSON.stringify([listed, entries, events])).not.toContain(agent.connection);
		expect(JSON.stringify([entries, events])).not.toContain(first?.connection);
		// A read of the page's memory, which a replay has nothing of.
		expect(entries.map(({ command }) => command)).not.toContain('connection-list');

		// Nor does the palette's own entry hold what it ran.
		const opened = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
			command: 'connection-list',
		});
		const ran = await kernel.call('palette-run', {
			command: 'connection-list',
			prompt: opened.data?.prompt.overlayId,
			input: {},
		});
		expect(JSON.stringify(ran)).toContain('sketcher');
		const wrapped = (await journal.read()).filter(({ command }) => command === 'palette-run');
		expect(wrapped).toHaveLength(2);
		expect(JSON.stringify(wrapped)).not.toMatch(/sketcher|atlas/i);
	});

	it('lists one the page lost once it calls, and drops none that works to do so', async () => {
		const workspace = await open();
		const { inbound } = workspace;
		const lost = await connect(inbound, undefined, 'sketcher', false);
		expect(await rows(workspace)).toEqual([]);
		expect(await lost.where()).toBe(UNSET);
		expect(await rows(workspace)).toEqual(['sketcher 1: unset']);
		await lost.set('atlas');
		expect(await rows(workspace)).toEqual(['sketcher 1: Atlas']);

		const works = await connect(inbound, undefined, 'cursor');
		for (let index = 0; index < CONNECTIONS_MAX - 2; index++) await connect(inbound);
		const late = await connect(inbound, undefined, 'late', false);
		expect(await late.where()).toBe(UNSET);
		expect(await rows(workspace)).not.toContain('late 1: unset');
		expect(await works.where()).toEqual(WORKSPACE);
	});

	it('is the person’s alone: no agent, app or outside client runs it', async () => {
		const { inbound, kernel, mcpOptions } = await open();
		const agent = await connect(inbound);
		for (const options of [{}, { agent: 'loam-inbound-sketcher' }])
			expect((await kernel.agent.call('connection-list', {}, options)).error?.code).toBe(
				'HUMAN_REQUIRED'
			);
		expect((await kernel.appPort('dual').call('connection-list', {})).success).toBe(false);
		expect((await agent.call('connection-list')).success).toBe(false);
		expect((await agent.call('afd-call', { command: 'connection-list', input: {} })).success).toBe(
			false
		);
		expect(inbound.served()).not.toContain('connection-list');
		expect(mcpOptions()?.commands.map(({ name }) => name)).not.toContain('connection-list');
	});

	it('lists none where nothing serves outside agents', async () => {
		const workspace = await createScopedWorkspace();
		made.push(workspace);
		await workspace.kernel.appsReady;
		expect(await workspace.kernel.call('connection-list')).toMatchObject({
			success: true,
			data: { connections: [] },
		});
	});

	it('shows a person their own connections, and no project they may not enter', async () => {
		const workspace = await open({ auth: new MockAuthAdapter() });
		const { inbound, kernel } = workspace;
		const signIn = (email: string) =>
			kernel.call('auth-sign-in', { method: 'credentials', email, password: 'x' });
		await signIn('someone@example.com');
		const holds = await connect(inbound);
		const idle = await connect(inbound, undefined, 'cursor');
		await holds.set('atlas');
		expect(await rows(workspace)).toEqual(['cursor 1: workspace', 'sketcher 1: Atlas']);

		// Another person sees neither, until one is used while they are signed in.
		await signIn('other@example.com');
		expect(await rows(workspace)).toEqual([]);
		// Their own are counted alone, so the numbers say nothing of the first person's.
		await connect(inbound, undefined, 'cursor');
		expect(await rows(workspace)).toEqual(['cursor 1: workspace']);
		await idle.where();
		expect(await rows(workspace)).toEqual(['cursor 1: workspace', 'cursor 2: workspace']);
		// A search uses no project, so the first person's stays theirs, and is not told of.
		await holds.call('afd-discover');
		expect(await rows(workspace)).toEqual(['cursor 1: workspace', 'cursor 2: workspace']);
		const kept = await kernel.call('project-update', {
			project: 'atlas',
			access: { mode: 'restricted', members: ['mock-user-other@example.com'] },
		});
		expect(kept.success).toBe(true);

		// The first person may no longer enter it, and reads so before the agent's next call finds out.
		await signIn('someone@example.com');
		expect(await rows(workspace)).toEqual(['sketcher 1: unset']);
		expect(JSON.stringify(await list(workspace))).not.toMatch(/atlas/i);
		expect(await holds.where()).toBe(UNSET);
		expect(await rows(workspace)).toEqual(['sketcher 1: unset']);
	});

	it('drops one with no project to choose before one that works in the workspace', async () => {
		const workspace = await open();
		const { inbound } = workspace;
		const works = await connect(inbound, undefined, 'cursor');
		const lost = await connect(inbound);
		await lost.set('nowhere');
		for (let index = 0; index < CONNECTIONS_MAX - 1; index++) await connect(inbound);
		expect(await list(workspace)).toHaveLength(CONNECTIONS_MAX);
		expect(await works.where()).toEqual(WORKSPACE);
		expect(await rows(workspace)).not.toContain('sketcher 1: unset');
	});

	it('tags each outside call in the activity feed with its connection’s opaque handle (#6152)', async () => {
		const workspace = await open();
		const { inbound, kernel, journal } = workspace;
		const heard: Array<{
			command: string;
			state: string;
			agent: { kind: string; client?: string; connection?: string };
		}> = [];
		const stop = await kernel.activity?.subscribe((message) => heard.push(message as never));
		try {
			const one = await connect(inbound, undefined, 'claude-code');
			const two = await connect(inbound, undefined, 'claude-code');
			const alike = await connect(inbound, undefined, 'claude-code-cli');
			const unnamedOne = await connect(inbound, undefined, undefined);
			const unnamedTwo = await connect(inbound, undefined, undefined);
			await one.set('atlas');
			await two.set('beacon');
			const listed = await list(workspace);
			expect(listed).toHaveLength(5);
			const handles = listed.map((row) => row.connection);
			// Every connection gets a distinct random handle, never the wire session id.
			expect(new Set(handles).size).toBe(5);
			for (const h of handles) expect(h).toMatch(/^con_[0-9a-f]{32}$/);
			for (const conn of [one, two, alike, unnamedOne, unnamedTwo])
				expect(handles).not.toContain(conn.connection);

			await one.where();
			await two.where();
			await alike.where();
			await unnamedOne.where();
			await unnamedTwo.where();
			// Sessionless call carries no handle.
			await inbound.handle(
				{
					jsonrpc: '2.0',
					id: ++next,
					method: 'tools/call',
					params: { name: 'dual-where', arguments: {} },
				},
				'claude-code'
			);
			const done = heard.filter(
				({ command, state }) => command === 'dual-where' && state === 'done'
			);
			// `connection-list` is newest-first: [unnamedTwo, unnamedOne, alike, two, one].
			expect(done.map(({ agent }) => agent.connection)).toEqual([
				listed[4]?.connection,
				listed[3]?.connection,
				listed[2]?.connection,
				listed[1]?.connection,
				listed[0]?.connection,
				undefined,
			]);
			expect('connection' in (done[5]?.agent ?? {})).toBe(false);
			// Neither wire ids nor opaque handles appear in the journal.
			const journalText = JSON.stringify(await journal.read());
			for (const h of handles) expect(journalText).not.toContain(h);
			for (const conn of [one, two, alike, unnamedOne, unnamedTwo])
				expect(journalText).not.toContain(conn.connection as string);
		} finally {
			stop?.();
		}
	});

	it('never leaks one person’s connection handle or count into another person’s feed (#6152)', async () => {
		const workspace = await open({ auth: new MockAuthAdapter() });
		const { inbound, kernel, source } = workspace;
		const signIn = (email: string) =>
			kernel.call('auth-sign-in', { method: 'credentials', email, password: 'x' });
		const heard: Array<{
			command: string;
			state: string;
			agent: { kind: string; client?: string; connection?: string };
		}> = [];
		const stop = await kernel.activity?.subscribe((message) => heard.push(message as never));
		try {
			await signIn('someone@example.com');
			const holds = await connect(inbound, undefined, 'claude-code');
			const explicit = await connect(inbound, undefined, 'claude-code');
			const midBatch = await connect(inbound, undefined, 'claude-code');
			await holds.set('atlas');
			await explicit.set('atlas');
			const personAList = await list(workspace);
			const personAHandles = new Set(personAList.map((row) => row.connection));
			expect(personAHandles.size).toBe(3);

			// Mid-batch workspace-mode person switch: step 2 under Person B must not carry Person A's handle.
			const before = source.agent;
			const switchedAt = { count: 0 };
			watch(source, async (at) => {
				if (at === 1) {
					switchedAt.count = heard.length;
					await signIn('other@example.com');
				}
			});
			await midBatch.call('afd-batch', {
				commands: [WHERE, WHERE],
				options: { parallelism: 1 },
			});
			source.agent = before;
			const afterSwitch = heard
				.slice(switchedAt.count)
				.filter(({ command }) => command === 'dual-where');
			expect(afterSwitch.length).toBeGreaterThan(0);
			for (const entry of afterSwitch) {
				expect(entry.agent.connection).toBeUndefined();
				expect('connection' in entry.agent).toBe(false);
			}

			// Now signed in as Person B. Clear captured feed and test every cross-person path.
			heard.length = 0;

			// 1. Explicit `_meta` scope on a connection still holding Person A's project: emits NO handle to Person B.
			await explicit.where(WORKSPACE);
			const explicitDone = heard.find(
				({ command, state }) => command === 'dual-where' && state === 'done'
			);
			expect(explicitDone).toBeDefined();
			expect(explicitDone?.agent.connection).toBeUndefined();
			expect('connection' in (explicitDone?.agent ?? {})).toBe(false);
			// Person A's explicit connection is still not listed under Person B.
			expect((await list(workspace)).some((row) => personAHandles.has(row.connection))).toBe(false);

			// 2. STILL_ANSWERED call on Person A's project-holding connection: ownership moves to Person B with a FRESH handle.
			heard.length = 0;
			const listedProjects = await holds.call('project-list');
			expect(listedProjects.success).toBe(true);
			const personBList = await list(workspace);
			const stillDone = heard.find(
				({ command, state }) => command === 'project-list' && state === 'done'
			);
			const freshHandle = stillDone?.agent.connection as string;
			expect(freshHandle).toMatch(/^con_[0-9a-f]{32}$/);
			expect(personAHandles.has(freshHandle)).toBe(false);
			expect(personBList.some((row) => row.connection === freshHandle)).toBe(true);

			// Nothing in Person B's feed ever contained any of Person A's handles.
			for (const entry of heard) {
				if (entry.agent.connection !== undefined)
					expect(personAHandles.has(entry.agent.connection)).toBe(false);
			}
		} finally {
			stop?.();
		}
	});

	it('never leaks a handle across a concurrent sign-in (#6152)', async () => {
		const workspace = await open({ auth: new MockAuthAdapter() });
		const { inbound, kernel } = workspace;
		const signIn = (email: string) =>
			kernel.call('auth-sign-in', { method: 'credentials', email, password: 'x' });
		const heard: Array<{
			command: string;
			state: string;
			agent: { kind: string; client?: string; connection?: string };
		}> = [];
		const stop = await kernel.activity?.subscribe((message) => heard.push(message as never));
		try {
			const personAHandles = new Set<string>();
			for (let delay = 0; delay <= 6; delay += 1) {
				await signIn('someone@example.com');
				const racer = await connect(inbound, undefined, 'claude-code');
				const racerHandle = (await list(workspace))[0]?.connection as string;
				expect(racerHandle).toMatch(/^con_[0-9a-f]{32}$/);
				personAHandles.add(racerHandle);
				heard.length = 0;
				const signingIn = signIn('other@example.com');
				let raced: Promise<unknown> | undefined;
				const send = async () => {
					for (let tick = 0; tick < delay; tick += 1) await Promise.resolve();
					raced = racer.where();
				};
				await Promise.all([signingIn, send().then(() => raced)]);
				await Promise.resolve();
				await Promise.resolve();
				for (const entry of heard) {
					if (entry.agent.connection !== undefined)
						expect(personAHandles.has(entry.agent.connection), `delay=${delay}`).toBe(false);
				}
			}
		} finally {
			stop?.();
		}
	});
});

describe('connected apps and what waits for a person (#5682)', () => {
	/** Pictures, which opens in Atlas alone. */
	const IN_ATLAS: SetupOptions = { pictures: { projects: ['atlas'] } };

	async function setupConnected(options: SetupOptions = {}) {
		const all = await setup(options);
		const inbound = createInboundDispatcher({
			agent: all.kernel.agent,
			commands: () => all.parts.inboundCommands(),
		});
		const project = async (name: string) =>
			data<{ id: string }>(await all.kernel.call('project-create', { name })).id;
		return { ...all, inbound, project };
	}

	it('makes something in the project with an app’s own command, called by its name', async () => {
		const { kernel, inbound, journal, project, pictures } = await setupConnected(IN_ATLAS);
		await trust(kernel, true);
		const atlas = await project('Atlas');
		const agent = await connect(inbound);
		await agent.set('atlas');
		expect((await agent.call('pictures-picture-make')).success).toBe(true);
		expect((await agent.call('pictures-picture-list')).success).toBe(true);
		expect(pictures.calls).toEqual(['picture-make', 'picture-list']);
		const ran = (await journal.read()).filter((entry) =>
			(entry as { command: string }).command.startsWith('pictures-')
		);
		expect(ran.map(scopeOf)).toEqual(Array(2).fill({ workspace: 'personal', project: atlas }));
	});

	it('runs a confirmation in the project it was raised in, after a move, and reads it from there', async () => {
		const { kernel, inbound, journal, project } = await setupConnected(IN_ATLAS);
		await trust(kernel, true);
		const atlas = await project('Atlas');
		await project('Beacon');
		const agent = await connect(inbound);
		await agent.set('atlas');
		const asked = (await agent.call('pictures-picture-delete')).error as {
			code: string;
			details?: { notification: string };
		};
		expect(asked.code).toBe('CONFIRMATION_PENDING');
		const notification = asked.details?.notification as string;
		await agent.set('beacon');
		await kernel.call('notification-act', { notification, answer: 'confirm' });
		const read = await agent.call('confirmation-get', { notification });
		expect(read.data).toMatchObject({ state: 'confirmed' });
		const ran = (await journal.read()).findLast(
			(entry) => (entry as { command: string }).command === 'pictures-picture-delete'
		);
		expect(scopeOf(ran)).toEqual({ workspace: 'personal', project: atlas });
	});

	it('names connection-project-set where an app or a document is refused for its project', async () => {
		const { kernel, inbound, project } = await setupConnected(IN_ATLAS);
		await trust(kernel, true);
		await project('Atlas');
		const beacon = await project('Beacon');
		const agent = await connect(inbound);
		const refused = (await agent.call('pictures-picture-list')).error;
		expect(['SCOPE_PROJECT_REQUIRED', 'MOUNT_PROJECT_NOT_LISTED']).toContain(refused?.code);
		await agent.set('beacon');
		for (const error of [refused, (await agent.call('pictures-picture-list')).error]) {
			expect(error?.suggestion).toContain('connection-project-set');
			expect(error?.suggestion).not.toMatch(/(?<!-)\bscope-set/);
		}
		expect(beacon).toBeTruthy();
	});

	it('rewords a refusal only for its own words, and names meta for a client with no connection', async () => {
		const { source, inbound } = await open();
		const refuse = (mode: 'trusted' | 'whole', code: string, suggestion: unknown) => {
			source.agent = {
				call: (async (
					_name: string,
					_input: unknown,
					options: { onLabels(told: unknown): void }
				) => {
					options.onLabels({ mode, sources: [] });
					return { success: false, error: { code, message: 'No', suggestion } };
				}) as never,
			};
		};
		const agent = await connect(inbound);
		const old = await connect(inbound, undefined, 'sketcher');
		const plain = async () =>
			(
				(await inbound.handle(
					{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dual-where' } },
					'sketcher'
				)) as { result: { structuredContent: Answer } }
			).result.structuredContent.error?.suggestion;
		expect(old.connection).toBeTruthy();
		for (const [code, suggestion] of [
			['SCOPE_PROJECT_REQUIRED', 'Run scope-set'],
			['SCOPE_MISMATCH', 'Find it with document-get and run this again there.'],
			['MOUNT_PROJECT_NOT_LISTED', 'Switch to a project this instance serves: atlas'],
		] as const) {
			refuse('trusted', code, suggestion);
			const said = (await agent.call('dual-where')).error?.suggestion as string;
			expect(said, code).toContain('connection-project-set');
			if (suggestion !== 'Run scope-set')
				expect(said, code).toContain(suggestion.replace(/\.$/, ''));
			expect(await plain(), code).toContain('dev.loam/scope');
			// An app's own answer under the same code stays the app's.
			refuse('whole', code, suggestion);
			expect((await agent.call('dual-where')).error?.suggestion, code).toBe(suggestion);
			// A call that named its own scope is told to name another: moving the connection would not help it.
			refuse('trusted', code, suggestion);
			const own = (await agent.call('dual-where', {}, WORKSPACE)).error?.suggestion;
			expect(own, code).toContain('dev.loam/scope');
			expect(own, code).not.toContain('connection-project-set');
			// And so does what a native app says in no words at all, rather than failing a call that ran.
			refuse('trusted', code, 7);
			expect((await agent.call('dual-where')).error, code).toMatchObject({ code, suggestion: 7 });
			// `shell-open` goes where its target says, so moving the connection would refuse it again.
			refuse('trusted', code, suggestion);
			const target = { kind: 'app', instance: 'dual', scope: { workspace: 'personal' } };
			const opened = (await agent.call('shell-open', { target })).error;
			expect(opened?.code).toBe(code);
			expect(opened?.suggestion, code).toBe(
				suggestion === 'Run scope-set'
					? "Name a project the app opens in as target.scope's project"
					: suggestion
			);
		}
	});

	it('keeps both names from every app, so none stands in for them', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		// The last is no command of Loam's, so the app does serve what the other two are refused.
		for (const [tool, times] of [
			['project-set', 0],
			['project-get', 0],
			['project-put', 1],
		] as const) {
			const { parts, inbound } = await setupConnected({
				pictures: { prefix: 'connection' },
				rename: { 'picture-list': tool },
			});
			const name = `connection-${tool}`;
			const { mounted } = parts.inboundCommands();
			expect(
				mounted.filter((command) => command.name === name),
				name
			).toHaveLength(times);
			expect(
				inbound.served().filter((served) => served === name),
				name
			).toHaveLength(1);
		}
		warn.mockRestore();
	});
});
