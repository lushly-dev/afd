/**
 * A connected app's command only a person may run (#6402), in the whole kernel, over an app the person trusts, with a
 * deployment that opens every command to agents by name. The app's page runs it once the person confirms it in Loam's own
 * dialog, and so does the shell's palette. Every agent and every other app is refused in plain words, is not shown it and
 * does not find it, however the server or the manifest spells it.
 */
import type { CommandContext, CommandError, CommandResult } from '@lushly-dev/afd-core';
import type { OverlayV1 } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	asked,
	data,
	disposeAll,
	open,
	type SetupOptions,
	send,
	setup,
	trust,
} from '../copilot/fixtures/trusted-app.js';
import { createInboundDispatcher } from '../inbound/index.js';
import { humanOnlyOf } from '../late/automation-wiring.js';
import { replayKernel } from '../testing.js';
import type {
	KernelEvent,
	LoamKernel,
	McpTaskState,
	McpToolCallResult,
	MountedUiSlotV1,
} from '../types.js';
import { releasableRead } from './mounted-release.js';
import { isPerson, maybePerson, peopleOnlyAsk, peopleOnlyOf } from './people-only.js';
import { openToAgents } from './trusted-app.js';

afterEach(disposeAll);

const APPROVE = 'pictures-picture-approve';
const EVERYTHING = { expose: { agent: true, palette: true, apps: true } };
const REFUSED = {
	code: 'HUMAN_REQUIRED',
	message: `Only a person can run '${APPROVE}', never an agent, whatever the settings say`,
	suggestion: "Ask the person to do it in the page of 'pictures' in Loam",
};

/** Pictures, trusted, with a command for people alone, which the deployment opens to all by name. */
const approving = (options: SetupOptions = {}) =>
	setup({
		page: true,
		answers: { 'picture-approve': { approved: true } },
		extraTools: [{ name: 'picture-approve', mutation: true }],
		extraListed: [{ tool: 'picture-approve', effects: ['store-write'], people_only: true }],
		...options,
		pictures: { trusted: true, commands: { [APPROVE]: EVERYTHING }, ...options.pictures },
	});

/** The app's own page, the one the person looks at unless `behind`, and what its script calls. */
async function page(kernel: LoamKernel, behind = false) {
	const events: KernelEvent[] = [];
	const stop = kernel.subscribe((event) => events.push(event));
	if (!behind) data(await kernel.call('app-open', { instance: 'pictures' }));
	data(
		await kernel.call('shell-open', {
			target: {
				kind: 'mounted-ui',
				instance: 'pictures',
				uri: 'ui://pictures/main',
				scope: { workspace: 'personal' },
			},
		})
	);
	stop();
	const slot = events.findLast(({ mountedUi }) => mountedUi)?.mountedUi as MountedUiSlotV1;
	return (name: string, input: object = {}, asked?: unknown) =>
		slot.view.toolsCall({
			name,
			arguments: input,
			...(asked === undefined ? {} : { _meta: { 'dev.loam/asked': asked } }),
		}) as Promise<McpToolCallResult>;
}
const answer = (result: McpToolCallResult) => result.structuredContent as CommandResult;

/** Loam's dialog, once it shows. */
async function dialog(kernel: LoamKernel): Promise<OverlayV1> {
	for (let tries = 0; tries < 200; tries++) {
		const { overlays } = data<{ overlays: OverlayV1[] }>(await kernel.call('overlay-list'));
		const found = overlays.find((each) => each.for?.kind === 'confirmation');
		if (found) return found;
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	throw new Error('Loam asked nothing');
}
const press = async (kernel: LoamKernel, result: 'confirm' | 'cancel') =>
	data(
		await kernel.call('overlay-dismiss', { overlayId: (await dialog(kernel)).overlayId, result })
	);

describe('a command for people only: the person (#6402)', () => {
	it('runs from the app’s page once the person confirms it in Loam’s dialog', async () => {
		const { kernel, pictures, journal } = await approving();
		const call = await page(kernel);
		const waiting = call('picture-approve', { picture: 'pic_1' });
		const shown = await dialog(kernel);
		expect(shown.for).toMatchObject({ kind: 'confirmation', command: APPROVE });
		expect(JSON.stringify(shown)).toContain(`Only a person can run '${APPROVE}'.`);
		// Waiting: the page's own call is no proof that a person asked for it.
		expect(pictures.calls).toEqual([]);
		await press(kernel, 'confirm');
		expect(answer(await waiting)).toMatchObject({ success: true, data: { approved: true } });
		expect(pictures.calls).toEqual(['picture-approve']);
		// The journal says who it was, through which app's page, and which question they answered.
		const [entry, ...more] = (await journal.read()).filter(({ command }) => command === APPROVE);
		expect(more).toEqual([]);
		expect(entry).toMatchObject({
			contextDigest: { interface: 'palette' },
			context: {
				caller: 'pictures',
				surface: 'view',
				confirmation: expect.stringMatching(/^cnf_/),
			},
		});
		// Where an agent runs one, the journal names it here.
		expect(entry).not.toHaveProperty('actor');
	});

	it('does not run where the person says no, or never answers', async () => {
		const { kernel, pictures } = await approving();
		const call = await page(kernel);
		const waiting = call('picture-approve');
		await press(kernel, 'cancel');
		expect(answer(await waiting).success).toBe(false);
		// A script that asks again at once is turned down with no dialog.
		expect(answer(await call('picture-approve')).success).toBe(false);
		expect(pictures.calls).toEqual([]);
	});

	it('waits in the inbox for a page the person is not looking at', async () => {
		const { kernel, pictures } = await approving();
		const call = await page(kernel, true);
		expect(answer(await call('picture-approve')).error?.code).toBe('CONFIRMATION_PENDING');
		expect(pictures.calls).toEqual([]);
		const { notifications } = data<{ notifications: Array<{ id: string }> }>(
			await kernel.call('notification-list', { kind: 'confirmation' })
		);
		// No agent answers it.
		const act = { notification: notifications[0]?.id, answer: 'confirm' };
		expect((await kernel.agent.call('notification-act', act)).success).toBe(false);
		expect(pictures.calls).toEqual([]);
		data(await kernel.call('notification-act', act));
		expect(pictures.calls).toEqual(['picture-approve']);
	});

	it('runs from the shell, where the press is the person’s, with no second question', async () => {
		const { kernel, pictures } = await approving();
		expect(kernel.listCommands().map(({ name }) => name)).toContain(APPROVE);
		data(await kernel.call(APPROVE, {}));
		expect(pictures.calls).toEqual(['picture-approve']);
	});

	it('is offered to nobody where the deployment does not offer it to people', async () => {
		const { kernel, pictures } = await approving({ pictures: { commands: {} } });
		expect(kernel.listCommands().map(({ name }) => name)).not.toContain(APPROVE);
		const call = await page(kernel);
		await expect(call('picture-approve')).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });
		expect(pictures.calls).toEqual([]);
	});

	it('leaves the app’s other commands as they were', async () => {
		const { kernel, pictures } = await approving({
			pictures: { commands: { 'pictures-picture-crop': EVERYTHING } },
		});
		const call = await page(kernel);
		expect(answer(await call('picture-crop')).success).toBe(true);
		data(await kernel.agent.call('pictures-picture-crop', {}));
		expect(pictures.calls).toEqual(['picture-crop', 'picture-crop']);
	});

	it('replays as it ran, with no server and no person', async () => {
		const { kernel, pictures, journal, deployment, ports } = await approving();
		const call = await page(kernel);
		const waiting = call('picture-approve');
		await press(kernel, 'confirm');
		expect(answer(await waiting).success).toBe(true);
		const { report } = await replayKernel(await journal.read(), { deployment, ports });
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		expect(pictures.calls).toEqual(['picture-approve']);
	});
});

describe('a command for people only: no old yes answers a new call (#6402)', () => {
	const TOOLS: SetupOptions = {
		extraTools: [
			{ name: 'picture-approve', mutation: true },
			{ name: 'picture-unapprove', mutation: true },
		],
		extraListed: [
			{ tool: 'picture-approve', effects: ['store-write'], people_only: true },
			{ tool: 'picture-unapprove', effects: ['store-write'] },
		],
		pictures: {
			commands: { [APPROVE]: EVERYTHING, 'pictures-picture-unapprove': EVERYTHING },
		},
	};
	const PICTURE = { picture: 'pic_1' };
	/** The id of the question a page's call was told of. */
	const idOf = (error?: CommandError) =>
		(error?.details as { notification?: string } | undefined)?.notification;
	const waiting = async (kernel: LoamKernel) =>
		data<{ notifications: Array<{ id: string; confirmation: { state: string } }> }>(
			await kernel.call('notification-list', { kind: 'confirmation' })
		).notifications.filter(({ confirmation }) => confirmation.state === 'pending');
	const inInbox = async (kernel: LoamKernel, press: 'confirm' | 'decline') => {
		const [question, ...more] = await waiting(kernel);
		expect(more).toEqual([]);
		data(await kernel.call('notification-act', { notification: question?.id, answer: press }));
		return question?.id as string;
	};

	it.each([
		['a yes that worked', { approved: true }, true],
		[
			'a yes whose run failed',
			{ structuredContent: { success: false, error: { code: 'LOCKED', message: 'Locked' } } },
			false,
		],
	])('asks again behind another app after %s', async (_name, told, worked) => {
		const { kernel, pictures, journal, deployment, ports } = await approving({
			...TOOLS,
			answers: { 'picture-approve': told },
		});
		const call = await page(kernel, true);
		const first = answer(await call('picture-approve', PICTURE)).error;
		expect(first?.code).toBe('CONFIRMATION_PENDING');
		expect(first?.suggestion).toContain('dev.loam/asked');
		const asked = idOf(first);
		expect(await inInbox(kernel, 'confirm')).toBe(asked);
		data(answer(await call('picture-unapprove', PICTURE)));

		const again = answer(await call('picture-approve', PICTURE));
		expect(again.error?.code).toBe('CONFIRMATION_PENDING');
		expect(idOf(again.error)).not.toBe(asked);
		expect(pictures.calls).toEqual(['picture-approve', 'picture-unapprove']);
		// The same call while that question waits asks no third one.
		expect(answer(await call('picture-approve', PICTURE)).error?.details).toEqual(
			again.error?.details
		);
		await inInbox(kernel, 'confirm');
		expect(pictures.calls).toEqual(['picture-approve', 'picture-unapprove', 'picture-approve']);

		// What became of the first, by its own id: nothing is asked and nothing runs.
		expect(answer(await call('picture-approve', PICTURE, asked))).toMatchObject({
			success: true,
			data: { state: 'confirmed', result: { success: worked } },
		});
		expect(await waiting(kernel)).toEqual([]);
		expect(pictures.calls).toHaveLength(3);
		const { report } = await replayKernel(await journal.read(), { deployment, ports });
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		expect(pictures.calls).toHaveLength(3);
	});

	it('asks again in front, after a yes in the inbox and after one in the dialog', async () => {
		const { kernel, pictures } = await approving(TOOLS);
		const behind = await page(kernel, true);
		await behind('picture-approve', PICTURE);
		await inInbox(kernel, 'confirm');
		const front = await page(kernel);
		for (const runs of [2, 3]) {
			data(answer(await front('picture-unapprove', PICTURE)));
			const waits = front('picture-approve', PICTURE);
			await dialog(kernel);
			expect(pictures.calls.filter((tool) => tool === 'picture-approve')).toHaveLength(runs - 1);
			await press(kernel, 'confirm');
			data(answer(await waits));
			expect(pictures.calls.filter((tool) => tool === 'picture-approve')).toHaveLength(runs);
		}
	});

	it('tells a second call made while the dialog is open of no question’s id, for it has none', async () => {
		const { kernel } = await approving(TOOLS);
		const call = await page(kernel);
		const waits = call('picture-approve', PICTURE);
		await dialog(kernel);
		const second = answer(await call('picture-approve', PICTURE)).error;
		expect(second?.code).toBe('CONFIRMATION_PENDING');
		expect(second?.suggestion).not.toContain('dev.loam/asked');
		await press(kernel, 'cancel');
		await waits;
	});

	it('keeps what a plain MCP server structures for its page, after a yes in the inbox', async () => {
		const told = { content: [{ type: 'text', text: 'Done' }], structuredContent: { picture: 7 } };
		const { kernel } = await approving({
			...TOOLS,
			plain: true,
			answers: { 'picture-approve': told },
		});
		const call = await page(kernel, true);
		await call('picture-approve', PICTURE);
		const asked = await inInbox(kernel, 'confirm');
		expect(answer(await call('picture-approve', PICTURE, asked)).data).toMatchObject({
			state: 'confirmed',
			result: { success: true, data: told },
		});
	});

	it('keeps a no for a minute, and tells the page of it by the question’s id', async () => {
		const { kernel, pictures } = await approving(TOOLS);
		const call = await page(kernel, true);
		await call('picture-approve', PICTURE);
		const [question] = await waiting(kernel);
		const learn = async () =>
			data<{ state: string }>(answer(await call('picture-approve', PICTURE, question?.id)));
		expect(await learn()).toMatchObject({ state: 'pending' });
		await inInbox(kernel, 'decline');
		expect(await learn()).toMatchObject({ state: 'declined' });
		expect(answer(await call('picture-approve', PICTURE)).error?.code).toBe(
			'CONFIRMATION_DECLINED'
		);
		expect(await waiting(kernel)).toEqual([]);
		expect(pictures.calls).toEqual([]);
	});

	it('never runs a call that names a question, whatever the tool and the id', async () => {
		const { kernel, pictures } = await approving(TOOLS);
		const call = await page(kernel, true);
		for (const asked of ['ntf_0000000000000000', '', 7, null])
			for (const tool of ['picture-approve', 'picture-unapprove'])
				expect(answer(await call(tool, PICTURE, asked)).success, `${tool} ${asked}`).toBe(false);
		expect(await waiting(kernel)).toEqual([]);
		expect(pictures.calls).toEqual([]);
	});

	it('runs a command that is only a task once it is confirmed in the inbox', async () => {
		const taskOnly = () => {
			throw Object.assign(new Error('task'), { code: 'MOUNT_TASK_REQUIRED' });
		};
		const { kernel, pictures } = await approving({
			asTask: ['picture-approve'],
			answers: { 'picture-approve': taskOnly },
			pictures: { tasks: true },
		});
		const call = await page(kernel, true);
		await call('picture-approve', PICTURE);
		const [question] = await waiting(kernel);
		const act = kernel.call('notification-act', { notification: question?.id, answer: 'confirm' });
		await vi.waitFor(() => expect(pictures.tasks.size).toBe(1));
		// The run outlasts the question's 10 minutes: the page is not told that it expired, or it would ask again.
		const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
		const running = answer(await call('picture-approve', PICTURE, question?.id)).data;
		expect(running).toMatchObject({ state: 'pending' });
		expect(running).not.toHaveProperty('result');
		later.mockRestore();
		const [[id, task] = []] = [...pictures.tasks];
		pictures.tasks.set(
			id as string,
			{
				...(task as McpTaskState),
				status: 'completed',
				result: { structuredContent: { success: true, data: { approved: true } } },
			} as McpTaskState
		);
		data(await act);
		expect(pictures.calls).toEqual(['picture-approve']);
		expect(answer(await call('picture-approve', PICTURE, question?.id)).data).toMatchObject({
			state: 'confirmed',
			result: { success: true, data: { approved: true } },
		});
	}, 15_000);
});

describe('a command for people only: agents (#6402)', () => {
	it('is not opened by a trusted app or by the deployment, and is refused by name', async () => {
		const { kernel, pictures } = await approving();
		await trust(kernel, true);
		expect(open(kernel)).not.toContain('approve');
		expect((await kernel.agent.call(APPROVE, {})).error).toMatchObject(REFUSED);
		expect(await asked(kernel)).toEqual([]);
		expect(pictures.calls).toEqual([]);
	});

	it('is left out of what an agent searches and lists, and not of what the person does', async () => {
		const { kernel } = await approving();
		const read = async (by: Pick<LoamKernel, 'call'>) => {
			const { items } = data<{ items: Array<{ name: string }> }>(
				await by.call('palette-search', { query: 'picture approve', limit: 50 })
			);
			const { commands, hidden } = data<{ commands: Array<{ name: string }>; hidden: number }>(
				await by.call('app-command-list', { instance: 'pictures' })
			);
			return { found: JSON.stringify(items), listed: JSON.stringify(commands), hidden };
		};
		const person = await read(kernel);
		expect(person.found).toContain(APPROVE);
		expect(person.listed).toContain(APPROVE);
		const agent = await read(kernel.agent as unknown as LoamKernel);
		expect(agent.found).not.toContain('picture-approve');
		expect(agent.listed).not.toContain('picture-approve');
		expect(agent.listed).toContain('pictures-picture-list');
		expect(agent.hidden).toBe(person.hidden + 1);
		// The person's own search again, after an agent's.
		expect((await read(kernel)).found).toContain(APPROVE);
	});

	it('is opened to agents by no trust and no label, whatever its catalog says', () => {
		const command = { name: APPROVE, expose: { agent: true }, trust: 'runs' as const };
		expect(openToAgents({}, command, true)).toBe(true);
		for (const trusted of [true, false])
			expect(openToAgents({}, { ...command, peopleOnly: true }, trusted)).toBe(false);
	});

	it('is neither shown to Loam’s own agent nor run for it', async () => {
		const { kernel, pictures, provider } = await approving({
			scripts: { sneak: [{ tools: [{ name: APPROVE, input: {} }] }, { text: 'Tried.' }] },
		});
		const { turn } = await send(kernel, 'script:sneak');
		expect(turn.calls.some(({ outcome }) => outcome === 'ok' || outcome === 'pending')).toBe(false);
		const offered = JSON.stringify(provider.bodies[0]);
		expect(offered).toContain('pictures-picture-crop');
		expect(offered).not.toContain(APPROVE);
		expect(await asked(kernel)).toEqual([]);
		expect(pictures.calls).toEqual([]);
	});

	it('is not given to a specialist of the app', async () => {
		const { kernel } = await approving();
		const { specialists } = data<{ specialists: Array<{ tools: string[] }> }>(
			await kernel.call('app-get', { instance: 'pictures' })
		);
		expect(specialists[0]?.tools).toContain('pictures-picture-crop');
		expect(specialists[0]?.tools).not.toContain(APPROVE);
	});

	it('is not found by an agent outside Loam, which is told why whatever way it calls', async () => {
		const { kernel, parts, pictures } = await approving();
		const inbound = createInboundDispatcher({
			agent: kernel.agent,
			commands: () => parts.inboundCommands(),
		});
		const ask = async (method: string, params: object = {}) =>
			(
				(await inbound.handle({ jsonrpc: '2.0', id: 1, method, params }, 'sketcher')) as {
					result: Record<string, unknown>;
				}
			).result;
		const use = async (name: string, args: object = {}) =>
			(await ask('tools/call', { name, arguments: args })).structuredContent as CommandResult & {
				steps?: unknown[];
				results?: unknown[];
			};
		const listed = JSON.stringify(await ask('tools/list'));
		expect(listed).toContain('pictures-picture-crop');
		expect(listed).not.toContain('approve');
		const found = JSON.stringify(await use('afd-discover', { search: 'picture', limit: 100 }));
		expect(found).toContain('pictures-picture-crop');
		expect(found).not.toContain('approve');
		expect(await use('afd-detail', { command: APPROVE })).toMatchObject({
			data: [{ found: false }],
		});
		expect((await use(APPROVE)).error).toMatchObject(REFUSED);
		expect((await use('afd-call', { command: APPROVE, input: {} })).error).toMatchObject(REFUSED);
		const steps = [
			{ command: 'pictures-picture-crop', input: {} },
			{ command: APPROVE, input: {} },
		];
		for (const refused of [
			await use('afd-batch', { commands: steps }),
			await use('afd-pipe', { steps }),
		])
			expect(JSON.stringify(refused)).toContain(`Nothing ran. ${REFUSED.message}`);
		expect(pictures.calls).toEqual([]);
		expect(await asked(kernel)).toEqual([]);
	});

	it('is refused as a task, before anybody is asked, and runs as one for a person', async () => {
		const { kernel, pictures } = await approving({ asTask: ['picture-approve'] });
		const start = { command: APPROVE, input: {} };
		expect((await kernel.agent.call('task-start', start)).error).toMatchObject(REFUSED);
		expect(await asked(kernel)).toEqual([]);
		expect(pictures.calls).toEqual([]);
		data(await kernel.call('task-start', start));
		expect(pictures.calls).toEqual(['picture-approve']);
	});

	it('is refused to another app and to an agent that acts through the palette', async () => {
		const { kernel, parts, pictures } = await approving();
		const { palette, agent } = parts.registries;
		const scope = { workspace: 'personal' };
		for (const [registry, context] of [
			[palette, { actor: { kind: 'agent', id: 'automation:a' }, scope }],
			[palette, { caller: 'desk', scope }],
			[palette, { caller: 'pictures', scope, actor: { kind: 'agent', id: 'x' } }],
		] as const) {
			const refused = await registry.execute(APPROVE, {}, context as unknown as CommandContext);
			expect(refused.error, JSON.stringify(context)).toMatchObject(REFUSED);
		}
		expect((await agent.execute(APPROVE, {}, { scope } as never)).success).toBe(false);
		expect(await asked(kernel)).toEqual([]);
		// A page's call that names a confirmation nobody gave runs nothing, and is no new question either.
		const forged = { caller: 'pictures', confirmation: 'ntf_0000000000000000', scope };
		expect((await palette.execute(APPROVE, {}, forged as never)).error?.code).toBe(
			'HUMAN_REQUIRED'
		);
		expect(await asked(kernel)).toEqual([]);
		expect(pictures.calls).toEqual([]);
	});

	it('is refused to another app inside Loam that was given it, whatever opens it to apps', async () => {
		const given: SetupOptions = { desk: true, deskCalls: [APPROVE] };
		const { kernel, pictures } = await approving(given);
		expect((await kernel.appPort('desk').call(APPROVE, {})).error).toMatchObject(REFUSED);
		expect(pictures.calls).toEqual([]);
		expect(await asked(kernel)).toEqual([]);
		// Its grant is real: the same command runs for it where the manifest does not keep it for people.
		const open = await approving({
			...given,
			extraListed: [{ tool: 'picture-approve', effects: ['store-write'] }],
		});
		data(await open.kernel.appPort('desk').call(APPROVE, {}));
		expect(open.pictures.calls).toEqual(['picture-approve']);
	});

	it('has no mode an agent can read or an owner can set, for no agent runs it', async () => {
		const { kernel } = await approving();
		const read = async (command: string, instance?: string) =>
			(await kernel.agent.call('autonomy-get', { command, ...(instance ? { instance } : {}) }))
				.error;
		const words = (error?: CommandError) => JSON.stringify(error).replaceAll('approve', 'x');
		expect((await read(APPROVE))?.code).toBe('AUTONOMY_COMMAND_UNKNOWN');
		// As one that is not there at all.
		expect(words(await read(APPROVE))).toBe(words(await read('pictures-picture-x')));
		expect(words(await read(APPROVE, 'pictures'))).toBe(
			words(await read('pictures-picture-x', 'pictures'))
		);
		const rule = { level: 'workspace', instance: 'pictures', command: APPROVE };
		for (const refused of [
			await kernel.call('autonomy-set', { ...rule, mode: 'act' }),
			await kernel.call('autonomy-get', { command: APPROVE }),
		])
			expect(refused.error).toMatchObject({
				code: 'AUTONOMY_COMMAND_UNKNOWN',
				message: `Only a person can run '${APPROVE}', so there is no agent's mode for it`,
			});
		data(
			await kernel.call('autonomy-set', { ...rule, command: 'pictures-picture-crop', mode: 'act' })
		);
		// Settings leaves it out of the commands a rule may name by this mark.
		const { commands } = data<{ commands: Array<{ name: string; peopleOnly?: true }> }>(
			await kernel.call('app-command-list', { instance: 'pictures' })
		);
		expect(commands.filter(({ peopleOnly }) => peopleOnly).map(({ name }) => name)).toEqual([
			APPROVE,
		]);
	});
});

describe('a command for people only: however it is spelled (#6402)', () => {
	const closed = async (options: SetupOptions, name = APPROVE) => {
		const { kernel, pictures } = await approving(options);
		expect(open(kernel)).not.toContain('approve');
		expect((await kernel.agent.call(name, {})).error?.code).toBe('HUMAN_REQUIRED');
		expect(pictures.calls).toEqual([]);
	};

	it('holds where the manifest names the tool twice, whichever entry says so', async () => {
		// The same spelling twice is no manifest at all, so the two differ in it.
		const [exact, alike] = ['picture-approve', 'Picture_Approve'];
		for (const twice of [
			[{ tool: exact }, { tool: alike, people_only: true }],
			[
				{ tool: alike, people_only: true },
				{ tool: exact, people_only: false },
			],
			[
				{ tool: exact, people_only: true },
				{ tool: alike, effects: ['inspect'] },
			],
			// The entry the server's spelling matches names the command, and the other closes it all the same.
			[
				{ tool: exact, name: 'picture-approve' },
				{ tool: alike, name: 'sign-off', people_only: true },
			],
		])
			await closed({ extraListed: twice });
	});

	it('holds for a tool the server lists under another spelling', async () => {
		await closed({ rename: { 'picture-approve': 'Picture_Approve' } });
	});

	it.each([false, true])(
		'says so where an entry names no tool the server has (plain: %s)',
		async (plain) => {
			const { kernel } = await approving({
				plain,
				extraListed: [
					{ tool: 'picture-aprove', effects: ['store-write'], people_only: true },
					{ tool: 'Picture_List', people_only: true },
				],
			});
			const { instances } = data<{
				instances: Array<{ instance: string; warnings: Array<{ code: string; message: string }> }>;
			}>(await kernel.call('app-instance-list'));
			const { warnings } = instances.find(({ instance }) => instance === 'pictures') ?? {};
			expect(warnings?.filter(({ message }) => message.includes('people'))).toEqual([
				{
					code: 'INSTANCE_OVERRIDE_UNKNOWN',
					message:
						'`mount.tools` keeps `picture-aprove` for people only, and Loam read no such tool from this server, so nothing is kept from agents by it.',
				},
			]);
		}
	);

	it.each([
		['Save a\u202e dra\u200bft\n', 'Save a draft'],
		['Save\na\u00a0draft', 'Save a draft'],
		['\u202e\u200b\n', APPROVE],
		[undefined, APPROVE],
	])(
		'asks with the command’s own name, and a title that hides nothing: %j',
		async (title, says) => {
			const { kernel } = await approving({
				extraTools: [{ name: 'picture-approve', mutation: true, ...(title ? { title } : {}) }],
			});
			const call = await page(kernel);
			const waits = call('picture-approve');
			const shown = JSON.stringify(await dialog(kernel));
			expect(shown).toContain(`Only a person can run '${APPROVE}'.`);
			expect(shown).toContain(`"title":"Pictures asks to run ${says}"`);
			await press(kernel, 'cancel');
			await waits;
		}
	);

	it('holds for a command the manifest gives another name', async () => {
		const listed = { tool: 'picture-approve', name: 'sign-off', people_only: true };
		await closed(
			{ extraListed: [listed], pictures: { commands: { 'pictures-sign-off': EVERYTHING } } },
			'pictures-sign-off'
		);
		// And for a tool the server lists by that name.
		await closed(
			{
				extraListed: [listed],
				rename: { 'picture-approve': 'sign-off' },
				pictures: { commands: { 'pictures-sign-off': EVERYTHING } },
			},
			'pictures-sign-off'
		);
	});

	it('holds for a plain MCP server, page and agent alike', async () => {
		const { kernel, pictures } = await approving({ plain: true });
		expect(open(kernel)).toContain('crop');
		expect(open(kernel)).not.toContain('approve');
		expect((await kernel.agent.call(APPROVE, {})).error).toMatchObject(REFUSED);
		const call = await page(kernel);
		const waiting = call('picture-approve');
		await dialog(kernel);
		expect(pictures.calls).toEqual([]);
		await press(kernel, 'confirm');
		await waiting;
		expect(pictures.calls).toEqual(['picture-approve']);
	});

	it('is no preview of another command, which is read with nobody asked', () => {
		const read = { mutation: false, destructive: false };
		expect(releasableRead(read)).toBe(true);
		expect(releasableRead({ ...read, peopleOnly: true })).toBe(false);
	});

	it('is offered by no menu, notice or automation, which nobody may have pressed', () => {
		const owners = new Map<string, object>([
			[APPROVE, { peopleOnly: REFUSED }],
			['pictures-picture-crop', {}],
		]);
		const humanOnly = humanOnlyOf(['a-b'], ['c-d'], () => ({ owners }) as never);
		expect(['a-b', 'c-d', APPROVE].map(humanOnly)).toEqual([true, true, true]);
		expect(humanOnly('pictures-picture-crop')).toBe(false);
	});

	it('takes no file from the page, whose bytes would not wait for the answer', async () => {
		const { kernel, pictures } = await approving({
			schemas: {
				'picture-approve': {
					type: 'object',
					properties: { proof: { type: 'object', 'x-mcp-file': {} } },
				},
			},
		});
		const call = await page(kernel);
		const proof = { data: btoa('\x89PNG\r\n\x1a\n\0'), mimeType: 'image/png' };
		await expect(call('picture-approve', { proof })).rejects.toThrow('cannot carry a file');
		expect(pictures.calls).toEqual([]);
	});
});

describe('who may be a person (#6402)', () => {
	const by = (extra: object) => ({ interface: 'palette', ...extra }) as unknown as CommandContext;

	it('is asked in a question that has room for the longest name of a command', () => {
		const ask = peopleOnlyAsk({ name: 'a'.repeat(128) }, by({ caller: 'pictures' }), 'pictures');
		expect(ask?.prompt.length).toBeLessThanOrEqual(200);
	});

	it('is nobody unknown', () => {
		for (const [context, maybe, sure] of [
			[by({}), true, true],
			[by({ actor: { kind: 'human', id: 'ada' } }), true, true],
			[by({ caller: 'clips' }), true, false],
			[by({ caller: 'clips', confirmation: 'cnf_1' }), true, true],
			[by({ caller: 'pictures', confirmation: 'cnf_1' }), false, false],
			[by({ actor: { kind: 'agent', id: 'x' } }), false, false],
			[by({ interface: 'agent' }), false, false],
			[by({ interface: 'apps' }), false, false],
			[by({ interface: 'mcp', confirmation: 'cnf_1' }), false, false],
			[by({ interface: undefined }), false, false],
		] as const) {
			expect(maybePerson(context, 'clips'), JSON.stringify(context)).toBe(maybe);
			expect(isPerson(context, 'clips'), JSON.stringify(context)).toBe(sure);
		}
	});

	it('is said by one entry that comes to the command, and changes no other', () => {
		const flags = { mutation: true, destructive: false, expose: { palette: true, agent: true } };
		const of = (...entries: NonNullable<Parameters<typeof peopleOnlyOf>[0]>) =>
			peopleOnlyOf(
				entries,
				{ tool: 'a', name: 'clips-a' },
				(tool, name = tool) => `clips-${name.toLowerCase()}`,
				flags
			);
		const closed = { peopleOnly: true, expose: { palette: true, agent: false } };
		expect(of()).toBeUndefined();
		expect(of({ tool: 'a', people_only: false }, { tool: 'b', people_only: true })).toBeUndefined();
		expect(of({ tool: 'a' }, { tool: 'A', people_only: true })).toEqual(closed);
		expect(of({ tool: 'b', name: 'a', people_only: true })).toEqual(closed);
	});
});
