/**
 * The surface port's trust boundary (phase 2 specification, 3.6; D83): one test, or more, per check
 * `createAppPort`'s `checkedCall` makes, and per line of the scope middleware a call from a surface
 * reaches. A view's broker is a surface's, so each check is a boundary for a view (D54).
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type CommandResult, type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import { defineCommandWithSchema } from '@lushly-dev/afd-server/define';
import type { ManifestV3 } from '@lushly-dev/loam-manifest';
import { type AppCallContextV1, defineApp, success } from '@lushly-dev/loam-sdk';
import { MemoryAdapter, runBatch } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import * as z from 'zod/mini';
import { createKernelParts } from '../kernel.js';
import {
	createFixedEnvironment,
	createScopedWorkspace,
	createTestKernel,
	PROBE_MANIFEST,
	probeDefinition,
	probeDeployment,
	probeViewManifest,
	replayKernel,
	type ScopedWorkspace,
	scopedDeployment,
	scopedPorts,
	seedProjects,
} from '../testing.js';
import { createFixturePorts } from '../testing-probe.js';
import type { LoamKernel, ScopeV1, ViewBroker } from '../types.js';
import { createAppStore } from './store.js';

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

const WORKSPACE: ScopeV1 = { workspace: 'personal' };
/** Each project's scope, set by the test's workspace: its ids come off the journal's tape. */
let ATLAS: ScopeV1;
let BEACON: ScopeV1;
let CITADEL: ScopeV1;

async function scoped(): Promise<ScopedWorkspace> {
	const workspace = await createScopedWorkspace();
	kernels.push(workspace.kernel);
	({ atlas: ATLAS, beacon: BEACON, citadel: CITADEL } = workspace.scopes);
	return workspace;
}

const last = async (workspace: { journal: { read(): Promise<JournalEntry[]> } }) =>
	(await workspace.journal.read()).at(-1) as JournalEntry;

const codeOf = (result: CommandResult<unknown>) => result.error?.code;

describe('P2-E7: the checks of a surface port, in the order `checkedCall` makes them', () => {
	it('1. refuses a scope the app names, journaled, whatever the scope', async () => {
		const workspace = await scoped();
		const surface = workspace.kernel.appPort('dual').surface({ scope: ATLAS });
		for (const options of [{ scope: BEACON }, { scope: ATLAS }, { scope: 'workspace' }]) {
			const result = await surface.call('dual-where', {}, options as never);
			expect(codeOf(result)).toBe('SCOPE_NOT_GRANTED');
			const entry = await last(workspace);
			expect(entry.command).toBe('app-scope-refuse');
			expect(entry.context).toMatchObject({ caller: 'dual', scope: ATLAS });
		}
		// A level other than `workspace` is a scope too.
		expect(codeOf(await surface.call('dual-where', {}, { level: 'project' } as never))).toBe(
			'SCOPE_NOT_GRANTED'
		);
		// The chrome's port refuses the same, and so does a handler's nested client.
		const port = workspace.kernel.appPort('dual');
		expect(codeOf(await port.call('dual-where', {}, { scope: BEACON } as never))).toBe(
			'SCOPE_NOT_GRANTED'
		);
		const reached = await surface.call<{ refused: string }>('dual-reach');
		expect(reached.data?.refused).toBe('SCOPE_NOT_GRANTED');
		// A mutation refused for its scope writes nothing, in any scope.
		const put = await surface.call('dual-put', { key: 'k', value: 'v' }, {
			scope: BEACON,
		} as never);
		expect(codeOf(put)).toBe('SCOPE_NOT_GRANTED');
		expect((await workspace.store.list('app-dual')).data).toEqual([]);
	});

	it("1. widens to the workspace with `level: 'workspace'`, and nothing wider", async () => {
		const workspace = await scoped();
		const surface = workspace.kernel.appPort('dual').surface({ scope: ATLAS });
		const here = await surface.call<{ scope: ScopeV1 }>('dual-where');
		const wide = await surface.call<{ scope: ScopeV1 }>('dual-where', {}, { level: 'workspace' });
		expect(here.data?.scope).toEqual(ATLAS);
		expect(wide.data?.scope).toEqual(WORKSPACE);
		// A handler's own client holds its call's scope, and widens only to the workspace.
		const nested = await surface.call<{ here: ScopeV1; wide: ScopeV1 }>('dual-nested');
		expect(nested.data).toEqual({ here: ATLAS, wide: WORKSPACE });
	});

	it('2. answers a boot-only command as one that does not exist, and through a port as AFD refuses any ungranted name (E10, P5-B1)', async () => {
		const workspace = await scoped();
		const surface = workspace.kernel.appPort('dual').surface({ scope: ATLAS });
		const input = { generation: 'forged', workspace: { id: 'personal', name: 'P' }, entries: [] };
		for (const result of [
			await surface.call('workspace-deployment-apply', input),
			await workspace.kernel.appPort('dual').call('workspace-deployment-apply', input),
		]) {
			expect(codeOf(result)).toBe('CALL_NOT_GRANTED');
		}
		for (const result of [
			await workspace.kernel.call('workspace-deployment-apply', input),
			await workspace.kernel.agent.call('workspace-deployment-apply', input),
		]) {
			expect(codeOf(result)).toBe('COMMAND_NOT_FOUND');
		}
		expect(codeOf(await workspace.kernel.call('document-trash-expire', {}))).toBe(
			'COMMAND_NOT_FOUND'
		);
		expect((await workspace.kernel.call('workspace-get')).data).toMatchObject({
			generation: 'scoped',
		});
	});

	it('3. refuses what is neither its own nor callable with its grants', async () => {
		const workspace = await scoped();
		const surface = workspace.kernel.appPort('dual').surface({ scope: ATLAS });
		for (const name of [
			'layout-set',
			'scope-set',
			'project-create',
			'workspace-app-set',
			'solo-put',
		]) {
			expect(codeOf(await surface.call(name, {})), name).toBe('CALL_NOT_GRANTED');
		}
		// `scope-get` always; `project-list` and `project-get` with `projects`, which `dual` declares.
		expect((await surface.call('scope-get')).success).toBe(true);
		expect((await surface.call('project-list')).success).toBe(true);
		expect((await surface.call('project-get', { project: 'atlas' })).success).toBe(true);
	});

	it('3. refuses `project-list` and `project-get` without the `projects` grant', async () => {
		const kernel = await probeKernel();
		const port = kernel.appPort('probe');
		expect(codeOf(await port.call('project-list'))).toBe('CALL_NOT_GRANTED');
		expect(codeOf(await port.call('project-get', { project: 'atlas' }))).toBe('CALL_NOT_GRANTED');
		expect((await port.call('scope-get')).data).toEqual({ scope: WORKSPACE });
	});

	it('4. refuses a command that names another instance', async () => {
		const workspace = await scoped();
		const surface = workspace.kernel.appPort('dual').surface({ scope: WORKSPACE });
		expect(codeOf(await surface.call('app-selection-get', { instance: 'solo' }))).toBe(
			'CALL_NOT_GRANTED'
		);
		expect(codeOf(await surface.call('app-route-set', { instance: 'solo', path: 'x' }))).toBe(
			'CALL_NOT_GRANTED'
		);
		await workspace.kernel.call('app-open', { instance: 'dual' });
		expect(
			(await surface.call('app-route-set', { instance: 'dual', path: 'items/1' })).success
		).toBe(true);
	});

	it("5. refuses a handler's nested mutation from a surface's call, as phase 1 does (D68)", async () => {
		const kernel = await probeKernel();
		const surface = kernel.appPort('probe').surface({ scope: WORKSPACE });
		const sneaked = await surface.call<{ refused: string }>('probe-sneak');
		expect(sneaked.data?.refused).toBe('NESTED_MUTATION_REFUSED');
	});

	it("6. refuses an embed's mutation, journaled, and runs its queries", async () => {
		const workspace = await scoped();
		const embed = workspace.kernel.appPort('dual').surface({ scope: ATLAS, readOnly: true });
		expect(embed.readOnly).toBe(true);
		const refused = await embed.call('dual-put', { key: 'k', value: 'v' });
		expect(codeOf(refused)).toBe('EMBED_READ_ONLY');
		expect((await last(workspace)).command).toBe('app-embed-refuse');
		expect((await embed.call<{ value: unknown }>('dual-get', { key: 'k' })).data?.value).toBeNull();
		// A query of an embed cannot write either (5).
		expect((await embed.call<{ refused: string }>('dual-sneak', { key: 'k' })).data?.refused).toBe(
			'STORE_WRITE_IN_QUERY'
		);
	});

	it('P2-E7: P2-D6: runs bound to the scope it was created in, whatever is active when the call arrives', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('scope-set', { project: 'atlas' });
		const surface = kernel.appPort('dual').surface({ scope: ATLAS });
		// A press in flight during a switch stays in the project it was pressed in.
		const pressed = surface.call('dual-put', { key: 'k', value: 'atlas' });
		await kernel.call('scope-set', { project: 'beacon' });
		await pressed;
		await surface.call('dual-put', { key: 'later', value: 'atlas' });
		expect(await workspace.store.get('app-dual', `p~${ATLAS.project}~k`)).toBeTruthy();
		expect(await workspace.store.get('app-dual', `p~${ATLAS.project}~later`)).toBeTruthy();
		expect(await workspace.store.get('app-dual', `p~${BEACON.project}~k`)).toBeNull();
		// The chrome's port follows the active scope instead.
		await kernel.appPort('dual').call('dual-put', { key: 'k', value: 'beacon' });
		expect(await workspace.store.get('app-dual', `p~${BEACON.project}~k`)).toBeTruthy();
	});

	it('keeps its scope though the caller changes the object it was given', async () => {
		const workspace = await scoped();
		const given = { ...ATLAS };
		const surface = workspace.kernel.appPort('dual').surface({ scope: given });
		given.project = BEACON.project as string;
		expect((await surface.call<{ scope: ScopeV1 }>('dual-where')).data?.scope).toEqual(ATLAS);
		expect(() => {
			(surface as { scope: ScopeV1 }).scope = BEACON;
		}).toThrow();
	});
});

describe("P2-E7: the scope middleware's lines, reached from a surface", () => {
	it('2. refuses a project the actor may not enter with the same bytes as one that does not exist', async () => {
		const workspace = await scoped();
		const port = workspace.kernel.appPort('dual');
		const restricted = await port.surface({ scope: CITADEL }).call('dual-where');
		const missing = await port
			.surface({ scope: { workspace: 'personal', project: 'prj_nowhere' } })
			.call('dual-where');
		expect(codeOf(restricted)).toBe('PROJECT_NOT_FOUND');
		expect(JSON.stringify(restricted.error)).toBe(JSON.stringify(missing.error));
		expect(restricted.error?.message).toBe('No project with that name is available to you');
		expect((await last(workspace)).result.error?.code).toBe('PROJECT_NOT_FOUND');
	});

	it('1. refuses a workspace this kernel does not serve', async () => {
		const workspace = await scoped();
		const surface = workspace.kernel.appPort('dual').surface({ scope: { workspace: 'acme' } });
		expect(codeOf(await surface.call('dual-where'))).toBe('SCOPE_WORKSPACE_UNKNOWN');
	});

	it('3. refuses a project-only app with no project, naming scope-set', async () => {
		const workspace = await scoped();
		const result = await workspace.kernel
			.appPort('tasks')
			.surface({ scope: WORKSPACE })
			.call('tasks-list');
		expect(result.error).toMatchObject({
			code: 'SCOPE_PROJECT_REQUIRED',
			message: 'Open a project first',
		});
		expect(result.error?.suggestion).toContain('scope-set');
		expect((await last(workspace)).result.error?.code).toBe('SCOPE_PROJECT_REQUIRED');
	});

	it('4. narrows a workspace-only app to the workspace with a project active, and never refuses', async () => {
		const workspace = await scoped();
		await workspace.kernel.call('scope-set', { project: 'atlas' });
		const surface = workspace.kernel.appPort('solo').surface({ scope: ATLAS });
		const result = await surface.call<{ scope: ScopeV1; project: unknown }>('solo-where');
		expect(result.data).toEqual({ scope: WORKSPACE, project: null });
		expect((await last(workspace)).context?.scope).toEqual(WORKSPACE);
		await surface.call('solo-put', { key: 'k', value: 'v' });
		expect(await workspace.store.get('app-solo', 'k')).toMatchObject({ scope: WORKSPACE });
	});

	it('5. refuses a key of another project the actor may enter, naming it to a person; an app and an agent learn no name', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('scope-set', { project: 'beacon' });
		await kernel.call('tasks-add', { task: 't-1', title: 'Beacon' });
		await kernel.call('scope-set', { project: 'atlas' });
		const person = await kernel.call('tasks-complete', { task: 't-1' });
		expect(person.error).toMatchObject({
			code: 'SCOPE_MISMATCH',
			message: '`t-1` is in the project Beacon, not Atlas',
			suggestion: 'Switch with scope-set { project: "beacon" } and run this again.',
			details: { project: { id: BEACON.project, slug: 'beacon', name: 'Beacon' } },
		});
		const app = await kernel.appPort('tasks').surface({ scope: ATLAS }).call('tasks-complete', {
			task: 't-1',
		});
		expect(app.error?.code).toBe('SCOPE_MISMATCH');
		expect(app.error?.message).toBe('`t-1` is in another scope');
		expect(JSON.stringify(app.error)).not.toMatch(/beacon/i);
		const agent = await kernel.agent.call('tasks-complete', { task: 't-1' });
		expect(agent.error).toEqual({
			code: 'SCOPE_MISMATCH',
			message: '`t-1` is in another scope',
			suggestion: 'Run this again in its project (see project-list) or in the workspace.',
			retryable: false,
		});
		// Nothing of Beacon changed.
		expect(await workspace.store.get('app-tasks', `p~${BEACON.project}~t-1`)).toMatchObject({
			value: { done: false },
		});
	});

	it('5. tells an agent and an app each how to go on from a key of another scope', async () => {
		const { kernel } = await scoped();
		await kernel.call('scope-set', { project: 'beacon' });
		await kernel.call('tasks-add', { task: 't-1', title: 'Beacon' });
		await kernel.call('scope-set', { project: 'atlas' });
		const input = { task: 't-1' };
		expect((await kernel.agent.call('tasks-complete', input)).error?.suggestion).toBe(
			'Run this again in its project (see project-list) or in the workspace.'
		);
		const app = kernel.appPort('tasks').surface({ scope: ATLAS });
		expect((await app.call('tasks-complete', input)).error?.suggestion).toBe(
			'It is not in the scope this surface runs in; open it where it is, and run this again.'
		);
	});

	it('5. lets a key that is only where the actor may not go reach the handler as missing', async () => {
		const workspace = await scoped();
		await runBatch(workspace.store, [
			{
				op: 'put',
				table: 'app-tasks',
				id: `p~${CITADEL.project}~t-9`,
				data: { id: `p~${CITADEL.project}~t-9`, key: 't-9', value: { title: 'Secret' } },
			},
		]);
		await workspace.kernel.call('scope-set', { project: 'atlas' });
		const result = await workspace.kernel.call('tasks-complete', { task: 't-9' });
		expect(result.error?.code).toBe('TASK_NOT_FOUND');
		expect(JSON.stringify(result)).not.toMatch(/citadel|secret/i);
	});

	it('6. refuses a mutation in an archived project, naming project-restore, and still reads', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('scope-set', { project: 'atlas' });
		await kernel.call('tasks-add', { task: 't-1', title: 'One' });
		await kernel.call('project-archive', { project: 'atlas' });
		const surface = kernel.appPort('tasks').surface({ scope: ATLAS });
		const refused = await surface.call('tasks-add', { task: 't-2', title: 'Two' });
		expect(refused.error?.code).toBe('PROJECT_ARCHIVED');
		expect(refused.error?.suggestion).toContain('project-restore');
		expect((await surface.call<{ items: unknown[] }>('tasks-list')).data?.items).toHaveLength(1);
		await kernel.call('project-restore', { project: 'atlas' });
		expect((await surface.call('tasks-add', { task: 't-2', title: 'Two' })).success).toBe(true);
	});

	it('refuses every call into a disabled instance, at once, and app-open too', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		expect(
			(await kernel.call('workspace-app-set', { instance: 'solo', enabled: false })).success
		).toBe(true);
		const surface = kernel.appPort('solo').surface({ scope: WORKSPACE });
		expect(codeOf(await surface.call('solo-put', { key: 'k', value: 'v' }))).toBe('APP_DISABLED');
		expect(await workspace.store.get('app-solo', 'k')).toBeNull();
		expect(codeOf(await kernel.call('app-open', { instance: 'solo' }))).toBe('APP_DISABLED');
		const list = await kernel.call<{ apps: Array<{ instance: string; state: string }> }>(
			'app-list'
		);
		expect(list.data?.apps.find((app) => app.instance === 'solo')?.state).toBe('disabled');
		expect(kernel.listCommands().some((command) => command.instance === 'solo')).toBe(false);
		await kernel.call('workspace-app-set', { instance: 'solo', enabled: true });
		expect((await surface.call('solo-where')).success).toBe(true);
		// A gate, so a replay, whose store has no override until that entry, refuses the same (E4).
		const { report } = await replayKernel(await workspace.journal.read(), {
			deployment: scopedDeployment(),
			ports: scopedPorts(),
		});
		expect(report.diverged).toBe(false);
	});

	it("5. refuses a key at workspace level from a dual-scope app's call in a project, and none of a project the cache lacks", async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('dual-put', { key: 'w-1', value: 'here' });
		await runBatch(workspace.store, [
			{
				op: 'put',
				table: 'app-dual',
				id: 'p~prj_ghost~g-1',
				data: { id: 'p~prj_ghost~g-1', key: 'g-1', value: 'ghost' },
			},
		]);
		await kernel.call('scope-set', { project: 'atlas' });
		const touched = await kernel.call('dual-touch', { key: 'w-1' });
		expect(touched.error).toMatchObject({
			code: 'SCOPE_MISMATCH',
			message: '`w-1` is in the workspace, not Atlas',
			suggestion: 'Switch with scope-set { project: null } and run this again.',
		});
		// A row of a project the cache does not hold is nowhere: the handler answers a missing key.
		expect((await kernel.call('dual-touch', { key: 'g-1' })).error?.code).toBe('KEY_NOT_FOUND');
	});
});

describe('P2-E7: what an app reads through a port', () => {
	it("answers `scope-get` with the call's effective scope alone", async () => {
		const workspace = await scoped();
		await workspace.kernel.call('scope-set', { project: 'atlas' });
		const dual = await workspace.kernel.appPort('dual').surface({ scope: ATLAS }).call('scope-get');
		expect(dual.data).toEqual({ scope: ATLAS });
		// A workspace-only app runs at the workspace, from any surface or port, and learns no project.
		const solo = await workspace.kernel.appPort('solo').surface({ scope: ATLAS }).call('scope-get');
		expect(solo.data).toEqual({ scope: WORKSPACE });
		expect((await workspace.kernel.appPort('solo').call('scope-get')).data).toEqual({
			scope: WORKSPACE,
		});
		const person = await workspace.kernel.call<{ project: { slug: string } }>('scope-get');
		expect(person.data?.project.slug).toBe('atlas');
	});

	it("answers `scope-get` with no project's record for an explicit scope the actor may not enter", async () => {
		const workspace = await scoped();
		const restricted = await workspace.kernel.call<{ scope: ScopeV1; project: unknown }>(
			'scope-get',
			{},
			{ scope: CITADEL }
		);
		expect(restricted.data).toMatchObject({ scope: CITADEL, project: null });
		expect(JSON.stringify(restricted)).not.toMatch(/someone|members/);
		const agent = await workspace.kernel.agent.call<{ project: unknown }>(
			'scope-get',
			{},
			{
				scope: CITADEL,
			}
		);
		expect(agent.data?.project).toBeNull();
		const open = await workspace.kernel.call<{ project: { slug: string } }>(
			'scope-get',
			{},
			{
				scope: ATLAS,
			}
		);
		expect(open.data?.project.slug).toBe('atlas');
	});

	it('says nothing of whose a project is or what it is for, whatever an app asks (#5769)', async () => {
		const { kernel } = await scoped();
		await kernel.call('project-update', {
			project: 'atlas',
			customer: 'Coast Candles',
			purpose: 'Sell candles',
		});
		const surface = kernel.appPort('dual').surface({ scope: WORKSPACE });
		const listed = await surface.call('project-list');
		expect(listed.data).toMatchObject({ total: 2 });
		expect(listed.data).not.toHaveProperty('customers');
		for (const query of ['coast', 'sell'])
			expect((await surface.call('project-list', { query })).data).toEqual({
				projects: [],
				total: 0,
			});
		for (const input of [{ customer: 'Coast Candles' }, { customer: null }, { sort: 'customer' }])
			expect(codeOf(await surface.call('project-list', input))).toBe('VALIDATION_ERROR');
		expect(
			(await surface.call('project-list', { query: 'atlas', sort: 'name' })).data
		).toMatchObject({ total: 1 });
		for (const [command, input] of [
			['project-list', {}],
			['project-get', { project: 'atlas' }],
			['scope-get', {}],
		] as const) {
			const answer = JSON.stringify(await surface.call(command, input));
			expect(answer, command).not.toMatch(/Coast|Sell|customer|purpose/);
		}
	});

	it('lists projects with no members and no writer, and none the actor may not enter', async () => {
		const workspace = await scoped();
		const surface = workspace.kernel.appPort('dual').surface({ scope: WORKSPACE });
		const list = await surface.call<{ projects: Array<Record<string, unknown>> }>('project-list');
		expect(list.data?.projects.map((project) => project.slug)).toEqual(['atlas', 'beacon']);
		for (const project of list.data?.projects ?? []) {
			expect(Object.keys(project).sort()).toEqual(
				['createdAt', 'icon', 'id', 'name', 'slug', 'status', 'updatedAt', 'workspace'].sort()
			);
		}
		expect(codeOf(await surface.call('project-get', { project: 'citadel' }))).toBe(
			'PROJECT_NOT_FOUND'
		);
		// `context.projects.active()` answers the call's effective project.
		const where = await surface.call<{ project: { slug: string } | null }>('dual-where');
		expect(where.data?.project).toBeNull();
		const inAtlas = await workspace.kernel
			.appPort('dual')
			.surface({ scope: ATLAS })
			.call<{ project: { slug: string; access?: unknown } }>('dual-where');
		expect(inAtlas.data?.project.slug).toBe('atlas');
		expect(inAtlas.data?.project.access).toBeUndefined();
	});
});

describe("P2-E7: a view's broker is its surface's", () => {
	const SANDBOX = 'https://sandbox.loam.test';
	const viewManifest = {
		...probeViewManifest('probev'),
		manifest_version: 2,
		app: { scope_levels: ['workspace', 'project'] },
	} as ManifestV3;
	const viewDefinition = defineApp({
		sdk: 1,
		handlers: {
			'probev-note': (async (input: { text: string }, context: AppCallContextV1) => {
				await context.store?.put('note', input.text);
				return success({ scope: context.scope });
			}) as never,
			'probev-list': (async (_input: unknown, context: AppCallContextV1) => {
				try {
					await context.store?.put('note', 'from a query');
					return success({ items: [], refused: null });
				} catch (cause) {
					const error = cause as { code?: string; details?: { rpcCode?: number } };
					return success({ items: [], refused: error.code, rpc: error.details?.rpcCode });
				}
			}) as never,
			'probev-count': (async () => success({ count: 0 })) as never,
			'probev-sneak': (async () => success({})) as never,
			'probev-peek': (async () => success({})) as never,
			'probev-hidden': (async () => success({})) as never,
		},
	});

	async function viewKernel() {
		const store = new MemoryAdapter();
		await seedProjects(store);
		ATLAS = { workspace: 'personal', project: 'prj_atlas' };
		BEACON = { workspace: 'personal', project: 'prj_beacon' };
		const { kernel, journal } = await createTestKernel({
			store,
			deployment: probeDeployment(
				[{ instance: 'probev', app: 'probev', package: 'apps/probev/' }],
				SANDBOX
			),
			ports: createFixturePorts({
				'apps/probev/': {
					manifest: viewManifest,
					definition: viewDefinition,
					files: { 'handlers.html': '<!doctype html>', 'main.html': '<!doctype html>' },
				},
			}),
		});
		kernels.push(kernel);
		return { kernel, journal, store };
	}

	it("runs a view's tools/call at its surface's scope, and ignores a scope in its `_meta`", async () => {
		const { kernel, store } = await viewKernel();
		const view = kernel.appPort('probev').surface({ scope: ATLAS }).view as ViewBroker;
		const answer = await view.toolsCall({
			name: 'probev-note',
			arguments: { text: 'atlas' },
			_meta: { 'dev.loam/scope': BEACON },
		});
		expect((answer.structuredContent as { data: unknown }).data).toEqual({ scope: ATLAS });
		expect(await store.get('app-probev', `p~${ATLAS.project}~note`)).toMatchObject({
			value: 'atlas',
		});
		expect(await store.get('app-probev', `p~${BEACON.project}~note`)).toBeNull();
		const wide = await view.toolsCall({
			name: 'probev-note',
			arguments: { text: 'workspace' },
			_meta: { 'dev.loam/level': 'workspace' },
		});
		expect((wide.structuredContent as { data: unknown }).data).toEqual({ scope: WORKSPACE });
		const refused = await view.toolsCall({
			name: 'probev-note',
			arguments: { text: 'x' },
			_meta: { 'dev.loam/level': 'project' },
		});
		expect((refused.structuredContent as CommandResult).error?.code).toBe('SCOPE_NOT_GRANTED');
	});

	it("7. refuses a view's modal within the cooldown, journaled", async () => {
		const { kernel, journal } = await viewKernel();
		await kernel.call('app-open', { instance: 'probev' });
		const view = kernel.appPort('probev').surface({ scope: WORKSPACE }).view as ViewBroker;
		const modal = { name: 'modal-open', arguments: { title: 'Sure?', body: 'Say so.' } };
		const opened = (await view.toolsCall(modal)).structuredContent as CommandResult<{
			overlayId: string;
		}>;
		expect(opened.success).toBe(true);
		// A person closes it, so the view gets time before the next (phase 1 specification, 9.7).
		await kernel.call('overlay-dismiss', {
			overlayId: opened.data?.overlayId,
			result: 'cancel',
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		const again = (await view.toolsCall(modal)).structuredContent as CommandResult;
		expect(again.error?.code).toBe('OVERLAY_COOLDOWN');
		expect((await journal.read()).at(-1)?.command).toBe('app-modal-refuse');
	});

	it("7. holds a view's modal sent while its modal is open, and refuses it once a person closes that one (#1054)", async () => {
		const { kernel, journal } = await viewKernel();
		await kernel.call('app-open', { instance: 'probev' });
		const view = kernel.appPort('probev').surface({ scope: WORKSPACE }).view as ViewBroker;
		const modal = { name: 'modal-open', arguments: { title: 'Sure?', body: 'Say so.' } };
		const opened = (await view.toolsCall(modal)).structuredContent as CommandResult<{
			overlayId: string;
		}>;
		expect(opened.success).toBe(true);
		// Sent while the modal is open, so it waits for it rather than racing the person's close.
		const again = view.toolsCall(modal);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const beforeDismiss = (await journal.read()).length;
		await kernel.call('overlay-dismiss', {
			overlayId: opened.data?.overlayId,
			result: 'cancel',
		});
		expect(((await again).structuredContent as CommandResult).error?.code).toBe('OVERLAY_COOLDOWN');
		// `overlay-dismiss` and the `app-modal-refuse` it releases settle concurrently (#1573), so check as an unordered set.
		const afterDismiss = (await journal.read()).slice(beforeDismiss);
		expect(afterDismiss.map((entry) => entry.command).sort()).toEqual([
			'app-modal-refuse',
			'overlay-dismiss',
		]);
		expect(
			afterDismiss.find((entry) => entry.command === 'app-modal-refuse')?.context?.caller
		).toBe('probev');
		const listed = await kernel.call<{ overlays: unknown[] }>('overlay-list', {});
		expect(listed.data?.overlays).toEqual([]);
	});

	it("starts no cooldown when a view's modal closes with no person's dismissal, and takes no timeout from a caller", async () => {
		const { kernel } = await viewKernel();
		await kernel.call('app-open', { instance: 'probev' });
		const view = kernel.appPort('probev').surface({ scope: WORKSPACE }).view as ViewBroker;
		const modal = { name: 'modal-open', arguments: { title: 'Sure?', body: 'Say so.' } };
		const opened = (await view.toolsCall(modal)).structuredContent as CommandResult<{
			overlayId: string;
		}>;
		// `timeout` is the shell's timer on a toast: no one passes it to close a modal without a cooldown.
		for (const call of [
			(input: unknown) => kernel.call('overlay-dismiss', input),
			(input: unknown) => kernel.appPort('probev').call('overlay-dismiss', input),
		]) {
			const refused = await call({ overlayId: opened.data?.overlayId, reason: 'timeout' });
			expect(refused.error?.code).toBe('VALIDATION_ERROR');
		}
		// The agent interface's cancel is no person's close: the held call opens the next, with no cooldown.
		const again = view.toolsCall(modal);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const cancelled = await kernel.agent.call('overlay-dismiss', {
			overlayId: opened.data?.overlayId,
			result: 'cancel',
		});
		expect(cancelled.success).toBe(true);
		const next = (await again).structuredContent as CommandResult<{ overlayId: string }>;
		expect(next.success).toBe(true);
		expect(next.data?.overlayId).not.toBe(opened.data?.overlayId);
		// A switch is not a person's close either: a held call is refused as inactive, never as a cooldown.
		const held = view.toolsCall(modal);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await kernel.call('app-close');
		expect(((await held).structuredContent as CommandResult).error?.code).toBe(
			'OVERLAY_OWNER_INACTIVE'
		);
	});

	it("answers a view its own prompt's result, and refuses another owner's id (the review's 7)", async () => {
		const { kernel } = await viewKernel();
		await kernel.call('app-open', { instance: 'probev' });
		const view = kernel.appPort('probev').surface({ scope: WORKSPACE }).view as ViewBroker;
		const opened = (await view.toolsCall({ name: 'prompt-open', arguments: { title: 'Name?' } }))
			.structuredContent as CommandResult<{ overlayId: string }>;
		const answer = view.overlayResult?.({ overlayId: opened.data?.overlayId });
		await kernel.call('overlay-dismiss', {
			overlayId: opened.data?.overlayId,
			result: 'confirm',
			value: 'Ada',
		});
		await expect(answer).resolves.toMatchObject({ result: 'confirm', value: 'Ada' });
		const shells = await kernel.call<{ overlayId: string }>('dialog-open', { title: 'Shell' });
		await expect(view.overlayResult?.({ overlayId: shells.data?.overlayId })).rejects.toMatchObject(
			{
				code: 'OVERLAY_NOT_OWNER',
			}
		);
		await expect(view.overlayResult?.({ overlayId: 7 })).rejects.toMatchObject({
			code: 'VIEW_CALL_REFUSED',
		});
	});

	it("opens nothing for the next person: a view's question waiting at a change of person is refused", async () => {
		const { kernel } = await viewKernel();
		await kernel.call('app-open', { instance: 'probev' });
		const view = kernel.appPort('probev').surface({ scope: WORKSPACE }).view as ViewBroker;
		const held = (
			await view.toolsCall({
				name: 'modal-open',
				arguments: { title: 'Sure?', body: 'Say so.' },
			})
		).structuredContent as CommandResult;
		expect(held.success).toBe(true);
		const waiting = view.toolsCall({ name: 'prompt-open', arguments: { title: 'Your name?' } });
		await new Promise((resolve) => setTimeout(resolve, 0));
		const signedIn = await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'ada@example.com',
			password: 'secret-password',
		});
		expect(signedIn.success).toBe(true);
		expect(((await waiting).structuredContent as CommandResult).error?.code).toBe(
			'SESSION_CHANGED'
		);
		const listed = await kernel.call<{ overlays: unknown[] }>('overlay-list', {});
		expect(listed.data?.overlays).toEqual([]);
	});

	it("refuses a nested query's write from inside a mutation", async () => {
		const workspace = await scoped();
		const relayed = await workspace.kernel
			.appPort('dual')
			.surface({ scope: WORKSPACE })
			.call<{ refused: string }>('dual-relay', { key: 'k' });
		expect(relayed.data?.refused).toBe('STORE_WRITE_IN_QUERY');
		expect(await workspace.store.get('app-dual', 'k')).toBeNull();
	});

	it("refuses a frame's store write under a query as STORE_WRITE_IN_QUERY, -32601", async () => {
		const { kernel, store } = await viewKernel();
		const listed = await kernel.call<{ refused: string; rpc: number }>('probev-list');
		expect(listed.data).toMatchObject({ refused: 'STORE_WRITE_IN_QUERY', rpc: -32601 });
		expect(await store.get('app-probev', 'note')).toBeNull();
	});
});

/** The probe app without its optional `projects` grant. */
async function probeKernel(): Promise<LoamKernel> {
	const manifest = {
		...PROBE_MANIFEST,
		grants: PROBE_MANIFEST.grants?.filter((grant) => grant.name !== 'projects'),
	};
	const { kernel } = await createTestKernel({
		deployment: probeDeployment(),
		ports: createFixturePorts({ 'apps/probe/': { manifest, definition: probeDefinition() } }),
	});
	kernels.push(kernel);
	return kernel;
}

describe('P2-E7: what the port and the store hold of themselves', () => {
	it('answers a boot-only name itself, though a command of that name were registered', async () => {
		// An impostor in the palette registry under a boot-only name, beside the real one in the boot registry.
		// `setAppCommands` places it as an app's commands are placed, past the name checks the shell's get.
		const impostor = defineCommandWithSchema({
			name: 'document-trash-expire',
			description: 'Stands for a command that took a boot-only name',
			input: z.strictObject({}),
			jsonSchema: { type: 'object', properties: {}, additionalProperties: false },
			handler: async () => success({ ran: true }),
		});
		const journal = new MemoryJournalSink();
		const parts = await createKernelParts({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment: probeDeployment(),
			ports: createFixturePorts({
				'apps/probe/': { manifest: PROBE_MANIFEST, definition: probeDefinition() },
			}),
		});
		const { kernel } = parts;
		kernels.push(kernel);
		parts.setAppCommands([impostor as never]);
		// The palette registry holds it: a person's call reaches it.
		expect((await kernel.call<{ ran: boolean }>('document-trash-expire')).data).toEqual({
			ran: true,
		});
		const before = (await journal.read()).length;
		const answered = await kernel.appPort('probe').call('document-trash-expire');
		expect(answered.error?.code).toBe('COMMAND_NOT_FOUND');
		expect((await journal.read()).length).toBe(before);
	});

	it("gives a workspace-only app's port store the workspace, whatever is active", async () => {
		const workspace = await scoped();
		await workspace.kernel.call('scope-set', { project: 'atlas' });
		await workspace.kernel.appPort('solo').store?.put('k', 'v');
		expect(await workspace.store.get('app-solo', 'k')).toMatchObject({ scope: WORKSPACE });
		await workspace.kernel.appPort('dual').store?.put('k', 'v');
		expect(await workspace.store.get('app-dual', `p~${ATLAS.project}~k`)).toMatchObject({
			scope: ATLAS,
		});
	});

	it('decides the `loam.layout` alias on the scope it resolves to', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('app-open', { instance: 'dual' });
		const read = await kernel.call('view-state-get', { id: 'loam.layout' }, { scope: CITADEL });
		expect(read.error?.code).toBe('VIEW_STATE_NOT_FOUND');
		const write = await kernel.call(
			'view-state-set',
			{ id: 'loam.layout', state: { sidebar: { width: 280 } } },
			{ scope: CITADEL }
		);
		expect(write.error?.code).toBe('VIEW_STATE_NOT_FOUND');
		expect(
			(await kernel.call('view-state-get', { id: 'loam.layout' }, { scope: ATLAS })).success
		).toBe(true);
	});

	it("lists a project's rows by the ids the kernel built, whatever the adapter's filter returns", async () => {
		const store = new MemoryAdapter();
		// An adapter whose `where` is ignored: it answers every row of the table.
		const leaky = Object.assign(Object.create(store), {
			list: (table: string) => store.list(table),
		}) as MemoryAdapter;
		await runBatch(store, [
			{
				op: 'put',
				table: 'app-dual',
				id: 'a',
				data: { id: 'a', key: 'a', value: 'w', scopeKey: 'w' },
			},
			{
				op: 'put',
				table: 'app-dual',
				id: 'p~prj_beacon~b',
				data: { id: 'p~prj_beacon~b', key: 'b', value: 'beacon', scopeKey: 'p:prj_atlas' },
			},
			{
				op: 'put',
				table: 'app-dual',
				id: 'p~prj_atlas~c',
				data: { id: 'p~prj_atlas~c', key: 'c', value: 'atlas', scopeKey: 'p:prj_atlas' },
			},
		]);
		const atlas = createAppStore({
			adapter: leaky,
			app: 'dual',
			instance: 'dual',
			scope: { workspace: 'personal', project: 'prj_atlas' },
			now: () => 1,
		});
		expect(await atlas.list()).toEqual([{ key: 'c', value: 'atlas' }]);
	});
});
