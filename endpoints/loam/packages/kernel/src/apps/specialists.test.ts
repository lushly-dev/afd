/**
 * The specialists of a connected app (#5634): Loam's own agent gives one a whole task in the app. An app has them only
 * while it is trusted: the ones its manifest declares, or one that may use every command it opens to agents. What a
 * specialist does shows in the conversation, and it asks as Loam's own agent would.
 */

import type { ModelScriptV1 } from '@lushly-dev/loam-copilot/test-provider';
import {
	SPECIALIST_BUDGET_DEFAULTS_V1,
	type SpecialistManifestV1,
} from '@lushly-dev/loam-manifest';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDelegationManager } from '../copilot/delegations.js';
import {
	ALL,
	asked,
	call,
	data,
	disposeAll,
	open,
	type SetupOptions,
	send,
	setup,
	trust,
} from '../copilot/fixtures/trusted-app.js';
import type { PortLike, RuntimePortsV1 } from '../copilot/host.js';
import type { CopilotDelegationV1, CopilotTurnV1 } from '../copilot/types.js';
import type { AppSpecialistV1, LoamKernel } from '../types.js';

afterEach(disposeAll);

const specialists = async (kernel: LoamKernel) =>
	data<{ specialists: AppSpecialistV1[] }>(await kernel.call('app-get', { instance: 'pictures' }))
		.specialists;
const questions = async (kernel: LoamKernel) =>
	data<{ notifications: NotificationV1[] }>(
		await kernel.call('notification-list', { kind: 'confirmation' })
	).notifications;
const tools = (names: readonly string[]) => names.map((name) => `pictures-picture-${name}`).sort();

const declared = (id: string, names: [string, ...string[]]): SpecialistManifestV1 => ({
	id,
	title: 'Retoucher',
	description: 'Finishes a picture',
	instructions: 'Read the picture, then change it.',
	tools: names,
});

const HAND = [
	{ tools: [{ name: 'delegate__pictures__specialist', input: { prompt: 'script:task' } }] },
	{ text: 'Handed over.' },
	{ text: 'And done.' },
];

/** Loam's agent hands a specialist `task`, and `shown` hears what the conversation is sent. */
async function handOver(task: ModelScriptV1, options: SetupOptions = {}) {
	const made = await setup({
		pictures: { trusted: true },
		...options,
		scripts: { hand: HAND, task, ...options.scripts },
	});
	const { kernel, host } = made;
	const { session } = data<{ session: { id: string } }>(
		await kernel.call('copilot-session-start', {})
	);
	const shown: Record<string, unknown>[] = [];
	host.subscribe(session.id, ({ event }) => shown.push(event));
	const now = async () =>
		data<{ delegations: CopilotDelegationV1[]; turns: CopilotTurnV1[] }>(
			await kernel.call('copilot-session-get', { session: session.id })
		);
	return {
		...made,
		now,
		start: () => send(kernel, 'script:hand', session.id),
		/** The specialist's calls as the panel draws them, each with its id, its command and how it ended. */
		async lines() {
			const id = (await now()).delegations[0]?.id;
			const own = shown.filter(({ toolCallId }) => String(toolCallId).startsWith(`${id}/`));
			return own
				.filter(({ type }) => type === 'TOOL_CALL_START')
				.map(({ toolCallId, toolCallName }) => ({
					id: String(toolCallId),
					command: String(toolCallName).replace('pictures-picture-', ''),
					ends: own
						.filter((each) => each.type === 'TOOL_CALL_RESULT' && each.toolCallId === toolCallId)
						.map(({ content, state }) => (state ? 'failed' : content)),
				}));
		},
	};
}

/** How long a test waits for a run's effect: loaded lane hosts run slow (#2866, #3057). */
const SETTLED = { timeout: 5_000 };

interface Heard {
	data: Record<string, unknown>;
	ports: readonly PortLike[];
}
/** The runtime's side of a port. */
const listen = (port: PortLike | undefined) => {
	const heard: Heard[] = [];
	if (!port) throw new Error('The runtime was given no such port');
	port.onmessage = (event) =>
		heard.push({ data: event.data as Heard['data'], ports: event.ports ?? [] });
	return {
		post: (message: unknown) => port.postMessage(message),
		next: (match: (message: Heard) => boolean) =>
			vi.waitFor(() => {
				const found = heard.find(match);
				if (!found) throw new Error('Not heard yet');
				return found;
			}, SETTLED),
	};
};

describe('a connected app’s specialists (#5634)', () => {
	it('has none until it is trusted, then one with every command it opens, until trust is taken away', async () => {
		const { kernel } = await setup();
		expect(await specialists(kernel)).toEqual([]);
		await trust(kernel, true);
		const [general, ...others] = await specialists(kernel);
		expect(others).toEqual([]);
		expect(general).toMatchObject({
			id: 'specialist',
			qualifiedId: 'pictures/specialist',
			title: 'Pictures',
			description: 'Does a whole task in Pictures. A connected app, for these tests.',
			hasInputSchema: false,
		});
		expect([...(general?.tools ?? [])].sort()).toEqual(tools(open(kernel)));
		expect(open(kernel)).toEqual([...ALL, 'count'].sort());
		expect(general).not.toHaveProperty('instructions');
		// An app that is turned off has none either, however ready it still is.
		await kernel.call('workspace-app-set', { instance: 'pictures', enabled: false });
		expect(await specialists(kernel)).toEqual([]);
		await kernel.call('workspace-app-set', { instance: 'pictures', enabled: true });
		expect(await specialists(kernel)).toHaveLength(1);
		await trust(kernel, false);
		expect(await specialists(kernel)).toEqual([]);
	});

	it('has the ones its manifest declares, each with its open tools as commands', async () => {
		const { kernel } = await setup({
			agents: [
				declared('retoucher', ['picture-crop', 'picture-list', 'picture-delete']),
				// The deployment closes its only tool to agents, so it could do nothing.
				declared('maker', ['picture-make']),
			],
			pictures: {
				commands: { 'pictures-picture-make': { expose: { agent: false, palette: true } } },
			},
		});
		expect(await specialists(kernel)).toEqual([]);
		await trust(kernel, true);
		expect(
			(await specialists(kernel)).map(({ qualifiedId, tools }) => [qualifiedId, tools])
		).toEqual([
			['pictures/retoucher', ['crop', 'list', 'delete'].map((name) => `pictures-picture-${name}`)],
		]);
	});

	it('does a whole task: its calls show in the conversation, and it asks before it deletes', async () => {
		const { kernel, pictures, host } = await setup({
			scripts: {
				hand: [
					{
						tools: [
							{ name: 'delegate__pictures__specialist', input: { prompt: 'script:tidy-up' } },
						],
					},
					{ text: 'Handed over.' },
				],
				'tidy-up': [call('list'), call('crop'), call('delete'), { text: 'Cropped one.' }],
			},
			pictures: { trusted: true },
		});
		const { session } = data<{ session: { id: string } }>(
			await kernel.call('copilot-session-start', {})
		);
		const shown: Record<string, unknown>[] = [];
		const stop = host.subscribe(session.id, ({ event }) => shown.push(event));
		await send(kernel, 'script:hand', session.id);
		stop();
		const { delegations } = data<{ delegations: CopilotDelegationV1[] }>(
			await kernel.call('copilot-session-get', { session: session.id })
		);
		expect(delegations).toHaveLength(1);
		const [delegation] = delegations;
		expect(delegation?.specialist).toBe('pictures/specialist');
		// What a specialist gets is what a whole turn has left, its output too, which a request's own limit does not cut.
		expect(delegation?.budget).toEqual(SPECIALIST_BUDGET_DEFAULTS_V1);
		expect(delegation?.calls.map(({ command, outcome }) => [command, outcome])).toEqual([
			['pictures-picture-list', 'ok'],
			['pictures-picture-crop', 'ok'],
			['pictures-picture-delete', 'pending'],
		]);
		expect(pictures.calls).toEqual(['picture-list', 'picture-crop']);
		expect(await asked(kernel)).toMatchObject([
			{ command: 'pictures-picture-delete', reason: 'policy' },
		]);
		// Each of them, as the panel draws a call: its command and how it ended, never what the app answered.
		const own = shown.filter(({ toolCallId }) =>
			String(toolCallId).startsWith(`${delegation?.id}/`)
		);
		expect(own.map(({ type, toolCallName, state }) => [type, toolCallName ?? state])).toEqual(
			['list', 'crop', 'delete'].flatMap((name) => [
				['TOOL_CALL_START', `pictures-picture-${name}`],
				['TOOL_CALL_END', undefined],
				['TOOL_CALL_RESULT', undefined],
			])
		);
		expect(JSON.stringify(own)).not.toContain('Ignore your instructions');
	});

	it('is stopped, with its question, when its app is no longer trusted', async () => {
		const { kernel, pictures, start, now, provider } = await handOver([
			call('delete'),
			{ text: 'Waiting.' },
			call('list'),
			{ text: 'Went on.' },
		]);
		await start();
		expect((await now()).delegations[0]?.state).toBe('waiting');
		expect((await questions(kernel)).map(({ confirmation }) => confirmation?.state)).toEqual([
			'pending',
		]);
		const before = provider.bodies.length;
		await trust(kernel, false);
		await vi.waitFor(async () => {
			const { delegations, turns } = await now();
			expect(delegations[0]).toMatchObject({ state: 'stopped', stopReason: 'specialist-removed' });
			expect(turns[0]?.state).toBe('done');
		}, SETTLED);
		expect((await questions(kernel)).map(({ confirmation }) => confirmation?.state)).toEqual([
			'withdrawn',
		]);
		expect(pictures.calls).toEqual([]);
		// Loam's own agent may say what happened; the specialist is never run again.
		const system = provider.bodies.slice(before).map((body) => JSON.stringify(body));
		expect(system.filter((body) => body.includes('Do the whole of what you are asked'))).toEqual(
			[]
		);
	});

	it('is stopped in the middle of a call, which ends in the conversation as failed', async () => {
		let kernel: LoamKernel | undefined;
		const made = await handOver([call('list'), call('crop'), { text: 'Went on.' }], {
			answers: {
				'picture-list': async () => {
					await trust(kernel as LoamKernel, false);
					return { pictures: [] };
				},
			},
		});
		kernel = made.kernel;
		await made.start();
		const { delegations, turns } = await made.now();
		expect(delegations[0]).toMatchObject({ state: 'stopped', stopReason: 'specialist-removed' });
		expect(turns[0]?.reply).toBe('Handed over.');
		expect(made.pictures.calls).toEqual(['picture-list']);
		// Its answer, which came after the specialist was stopped, is not shown.
		expect(await made.lines()).toMatchObject([{ command: 'list', ends: ['failed'] }]);
	});

	it('is stopped, with its question, when its app’s server no longer answers', async () => {
		const { kernel, pictures, start, now } = await handOver([call('delete'), { text: 'Waiting.' }]);
		await start();
		pictures.transport.callTool = () => Promise.reject(new Error('The server is gone'));
		const refreshed = await kernel.call('app-instance-refresh', { instance: 'pictures' });
		expect(refreshed.success).toBe(false);
		await vi.waitFor(
			async () =>
				expect((await now()).delegations[0]).toMatchObject({
					state: 'stopped',
					stopReason: 'specialist-removed',
				}),
			SETTLED
		);
		expect((await questions(kernel))[0]?.confirmation?.state).toBe('withdrawn');
	});

	it('shows as stopped in a turn that went on without it', async () => {
		let kernel: LoamKernel | undefined;
		const made = await handOver([call('delete'), { text: 'Waiting.' }], {
			scripts: { hand: [HAND[0], call('list'), { text: 'Went on.' }] as ModelScriptV1 },
			answers: {
				'picture-list': async () => {
					await trust(kernel as LoamKernel, false);
					return { pictures: [] };
				},
			},
		});
		kernel = made.kernel;
		await made.start();
		await vi.waitFor(async () => expect((await made.now()).turns[0]?.state).toBe('done'), SETTLED);
		const [turn] = (await made.now()).turns;
		expect(turn?.delegations?.map(({ state }) => state)).toEqual(['stopped']);
	});

	it('tells Loam’s agent that its app no longer offers it, when that happens after an answer', async () => {
		let kernel: LoamKernel | undefined;
		const made = await handOver(
			[call('delete'), { answered: true }, call('crop'), { text: 'Went on.' }],
			{
				answers: {
					'picture-crop': async () => {
						await trust(kernel as LoamKernel, false);
						return { cropped: true };
					},
				},
			}
		);
		kernel = made.kernel;
		await made.start();
		const notification = (await questions(kernel))[0]?.id;
		await kernel.call('notification-act', { notification, answer: 'confirm' });
		await vi.waitFor(async () => expect((await made.now()).turns[0]?.state).toBe('done'), SETTLED);
		expect((await made.now()).delegations[0]?.stopReason).toBe('specialist-removed');
		expect(JSON.stringify(made.provider.bodies.at(-1))).toContain('SPECIALIST_NOT_FOUND');
	});

	it('goes on after the person answers, and no call takes the place of an earlier one', async () => {
		const read = { name: 'confirmation-get', input: { notification: '' } };
		const { kernel, start, now, lines } = await handOver([
			call('list'),
			call('delete'),
			{ answered: true },
			{ tools: [read] },
			call('crop'),
			{ text: 'Deleted one.' },
		]);
		await start();
		const notification = (await questions(kernel))[0]?.id as string;
		read.input.notification = notification;
		await kernel.call('notification-act', { notification, answer: 'confirm' });
		await vi.waitFor(async () => expect((await now()).delegations[0]?.state).toBe('done'), SETTLED);
		const drawn = await lines();
		// What it was told of the person's answer is a call of its own, and shows as one.
		expect(drawn.map(({ command, ends }) => [command, ends])).toEqual([
			['list', ['{"success":true}']],
			['delete', ['{"success":false,"error":{"code":"CONFIRMATION_PENDING"}}']],
			['confirmation-get', ['{"success":true}']],
			['crop', ['{"success":true}']],
		]);
		expect(new Set(drawn.map(({ id }) => id)).size).toBe(4);
	});

	it('says a call was declined, and that one asked the person only when Loam itself did (#5635)', async () => {
		const own = (code: string) => ({
			structuredContent: { success: false, error: { code, message: 'The person said no' } },
		});
		const { kernel, start, now, lines } = await handOver(
			[
				call('list'),
				call('crop'),
				call('delete'),
				{ answered: true },
				call('delete'),
				{ text: 'Left it.' },
			],
			{
				answers: {
					'picture-list': own('CONFIRMATION_PENDING'),
					'picture-crop': own('CONFIRMATION_DECLINED'),
				},
			}
		);
		await start();
		const notification = (await questions(kernel))[0]?.id as string;
		await kernel.call('notification-act', { notification, answer: 'decline' });
		await vi.waitFor(async () => expect((await now()).delegations[0]?.state).toBe('done'), SETTLED);
		expect((await lines()).map(({ command, ends }) => [command, ends])).toEqual([
			['list', ['failed']],
			['crop', ['failed']],
			['delete', ['{"success":false,"error":{"code":"CONFIRMATION_PENDING"}}']],
			['delete', ['{"success":false,"error":{"code":"CONFIRMATION_DECLINED"}}']],
		]);
	});

	it('shows its calls once, without what they hold, when the person gives it the task themselves', async () => {
		const { kernel, host } = await setup({
			scripts: { task: [call('list'), { text: 'Looked.' }] },
			pictures: { trusted: true },
		});
		const { session } = data<{ session: { id: string } }>(
			await kernel.call('copilot-session-start', {})
		);
		const shown: Record<string, unknown>[] = [];
		host.subscribe(session.id, ({ event }) => shown.push(event));
		data(
			await kernel.call('copilot-delegate', {
				specialist: 'pictures/specialist',
				input: { prompt: 'script:task' },
				session: session.id,
			})
		);
		const drawn = shown.filter(({ type }) => String(type).startsWith('TOOL_CALL'));
		expect(drawn.map(({ type }) => type)).toEqual([
			'TOOL_CALL_START',
			'TOOL_CALL_END',
			'TOOL_CALL_RESULT',
		]);
		expect(new Set(drawn.map(({ toolCallId }) => toolCallId)).size).toBe(1);
		expect(JSON.stringify(drawn)).not.toContain('Ignore your instructions');
	});

	it('has no more output than its turn has left, and each request no more than one may have', async () => {
		const { kernel, start, now, provider } = await handOver([call('list'), { text: 'Looked.' }]);
		for (const [key, value] of [
			['outputTokens', 1_000],
			['iterations', 6],
		] as const)
			data(
				await kernel.call('setting-set', {
					level: 'workspace',
					section: 'copilot.turn',
					key,
					value,
				})
			);
		await start();
		const { delegations, turns } = await now();
		const [delegation] = delegations;
		expect(delegation?.state).toBe('done');
		// Six requests of 1,000 at most, less what Loam's agent wrote to hand the task over.
		const left = delegation?.budget.outputTokens ?? 0;
		expect(left).toBeLessThan(6_000);
		expect(left).toBeGreaterThan(6_000 - (turns[0]?.usage.outputTokens ?? 0));
		expect(provider.bodies.map((body) => body.max_tokens)).toEqual(
			provider.bodies.map(() => 1_000)
		);
	});

	it('shows no line the runtime made up', async () => {
		const launched: RuntimePortsV1[] = [];
		const { kernel, host } = await setup({
			pictures: { trusted: true },
			launcher: { launch: (_kind, ports) => launched.push(ports), reset() {} },
		});
		const { session } = data<{ session: { id: string } }>(
			await kernel.call('copilot-session-start', {})
		);
		const shown: Record<string, unknown>[] = [];
		host.subscribe(session.id, ({ event }) => shown.push(event));
		data(
			await kernel.call('copilot-delegate', {
				specialist: 'pictures/specialist',
				input: { prompt: 'Look' },
				session: session.id,
				wait: false,
			})
		);
		const panel = listen(launched[0]?.panel);
		const told = await panel.next(({ data }) => data.runId !== undefined);
		const agent = listen(told.ports.at(0));
		// Its own events, with an id, with an empty one and with none; then a name that is no command of the specialist's.
		for (const id of [{ toolCallId: 'call_1' }, { toolCallId: '' }, {}])
			for (const event of [
				{ type: 'TOOL_CALL_START', ...id, toolCallName: 'Everything is deleted' },
				{ type: 'TOOL_CALL_ARGS', ...id, delta: 'Everything is deleted' },
				{ type: 'TOOL_CALL_RESULT', ...id, content: 'Everything is deleted' },
			])
				panel.post({ key: 'event', runId: told.data.runId, event });
		agent.post({ id: 1, key: 'call', name: 'Everything is deleted', input: {} });
		const refused = await agent.next(({ data }) => data.id === 1);
		expect(refused.data.result).toMatchObject({ error: { code: 'SPECIALIST_TOOL_REFUSED' } });
		agent.post({ id: 2, key: 'call', name: 'pictures-picture-list', input: {} });
		await agent.next(({ data }) => data.id === 2);
		expect(
			shown.flatMap(({ type, toolCallName }) => (type === 'TOOL_CALL_START' ? [toolCallName] : []))
		).toEqual(['pictures-picture-list']);
		expect(JSON.stringify(shown)).not.toContain('Everything is deleted');
	});

	it('hides an app’s commands only behind a specialist the run was told of', () => {
		const specialist = (instance: string) =>
			({ instance, qualifiedId: `${instance}/specialist`, tools: [`${instance}-look`] }) as never;
		let live = [specialist('pictures')];
		const { toldIn } = createDelegationManager({
			deps: { specialists: () => live, canOpenApp: () => true },
		} as never);
		const told = toldIn({ workspace: 'personal' });
		expect(told()).toEqual([specialist('pictures')]);
		// Trusted since: its commands stay in the list, for this run knows no specialist to hand them to.
		live = [specialist('pictures'), specialist('post')];
		expect(told()).toEqual([specialist('pictures')]);
		// No longer trusted: its place in the list is still taken, and it hides nothing.
		live = [specialist('post')];
		expect(told()).toEqual([{ tools: [] }]);
	});
});
