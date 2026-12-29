/**
 * P5-B3 (phase 5 specification, 9.3's amendment for #4860, D239): a mounted view calls its own instance's tools, and
 * hands it a picture. Each test opens the slot in a whole kernel and speaks as the view does, through the slot's broker,
 * to `mailfix` with a picture command of this file's. The Chromium half, from inside the view's frame, is
 * `web/test/browser/apps/mounted-view.test.ts`.
 */

import { success } from '@lushly-dev/afd-core';
import { defineCommand, type ZodCommandDefinition } from '@lushly-dev/afd-server';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import {
	MAILFIX_SEND_PREVIEW,
	mailfixEntry,
	mountedMailfix,
} from '../../scenarios/mailfix-mount.js';
import { P4_PERSON, P4_PROJECTS, p5Base, type SeededKernel } from '../../scenarios/seeds.js';
import { MOUNTED_CALL_DEADLINE_MS } from '../apps/mounted.js';
import { HOLD_MS } from '../apps/mounted-release.js';
import { VIEW_TASK_POLL } from '../apps/mounted-view-task.js';
import { replayKernel } from '../testing.js';
import type {
	KernelEvent,
	MembershipV1,
	MountedUiSlotV1,
	MountResourceSubscribeOptions,
} from '../types.js';
import { SLOT_SUBSCRIPTIONS } from './mounted-slot.js';

const WS = { workspace: 'personal' };
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d];
const PICTURE = btoa(String.fromCharCode(...PNG));
const PAGE = '<!doctype html><p>A canvas</p>';

let seeded: SeededKernel | undefined;
afterEach(async () => {
	await seeded?.dispose();
	seeded = undefined;
});

/** What the app holds, by the id it gave each picture. */
interface Pictures {
	kept: Map<string, { data: string; mimeType: string; name: string; size: number }>;
	/** Held until the test answers it, for a call still in flight. */
	answerHeld(): void;
	/** Lets every render waiting so far finish, and each later one wait again (#4944). */
	finishRenders(): void;
	commands: ZodCommandDefinition[];
}

function pictures(): Pictures {
	const kept: Pictures['kept'] = new Map();
	let answerHeld: () => void = () => {};
	const held = new Promise<void>((resolve) => (answerHeld = resolve));
	const rendering: Array<() => void> = [];
	const finishRenders = () => {
		for (const finish of rendering.splice(0)) finish();
	};
	// The file argument as MCP's draft declares one: an object marked `x-mcp-file`.
	const handed = z.strictObject({
		id: z.string(),
		name: z.string(),
		mimeType: z.string(),
		size: z.number(),
		data: z.string(),
	});
	const file = handed.meta({ 'x-mcp-file': { accept: ['image/png'] } });
	const expose = { mcp: true, palette: true, agent: true };
	const commands = [
		defineCommand({
			name: 'mailfix-picture-add',
			description: 'Keep a picture, answering its id',
			mutation: true,
			expose,
			input: z.strictObject({ title: z.string().max(400_000).optional(), picture: file }),
			handler: async ({ picture }) => {
				const id = `pic_${kept.size + 1}`;
				kept.set(id, picture);
				return success({ id, bytes: atob(picture.data).length });
			},
		}),
		defineCommand({
			name: 'mailfix-film-add',
			description: 'Join the parts of a film, whichever part a call carries',
			mutation: true,
			expose,
			input: z.strictObject({
				from: z.number(),
				part: handed.meta({ 'x-mcp-file': { accept: ['application/octet-stream'] } }),
			}),
			handler: async ({ from, part }) => {
				const film = kept.get('film') ?? { ...part, data: '', size: 0 };
				if (from === film.size)
					kept.set('film', { ...part, data: film.data + part.data, size: from + part.size });
				return success({ size: kept.get('film')?.size });
			},
		}),
		defineCommand({
			name: 'mailfix-picture-wait',
			description: 'Answer when the test lets it',
			mutation: true,
			expose,
			input: z.strictObject({}),
			handler: async () => {
				await held;
				return success({ secret: 'for the person who asked' });
			},
		}),
		defineCommand({
			name: 'mailfix-picture-render',
			description: 'Render a picture, which can take longer than the deadline, and keep it',
			mutation: true,
			task: 'optional',
			expose,
			input: z.strictObject({}),
			handler: async () => {
				await new Promise<void>((resolve) => rendering.push(resolve));
				kept.set('pic_late', { data: '', mimeType: 'image/png', name: 'late.png', size: 0 });
				return success({ id: 'pic_late' });
			},
		}),
		defineCommand({
			name: 'mailfix-picture-look',
			description: 'Read the pictures, slowly',
			expose,
			input: z.strictObject({}),
			handler: async () => {
				await held;
				return success({ count: kept.size });
			},
		}),
		defineCommand({
			name: 'mailfix-picture-publish',
			description: 'Publish a picture, once a person approves it',
			mutation: true,
			approval: 'required',
			expose,
			input: z.strictObject({ picture: file }),
			handler: async () => success({ published: true }),
		}),
		defineCommand({
			name: 'mailfix-picture-wipe',
			description: 'Remove every picture; the deployer offers it to no one',
			mutation: true,
			destructive: true,
			expose,
			input: z.strictObject({}),
			handler: async () => {
				kept.clear();
				return success({ wiped: true });
			},
		}),
	] as unknown as ZodCommandDefinition[];
	return { kept, answerHeld: () => answerHeld(), finishRenders, commands };
}

const PALETTE = { expose: { palette: true } };
const BEA = 'mock-user-bea@example.com';
const IDENTITY = {
	identity: {
		mode: 'provider',
		organization: 'acme',
		path: 'api/auth',
		methods: ['passkey', 'password'],
	} as IdentityV1,
	membership: {
		mode: 'provider',
		members: new Map([
			[P4_PERSON, 'owner'],
			[BEA, 'member'],
		]),
		digest: 'd1',
	} as MembershipV1,
};
const CANVAS = {
	target: { kind: 'mounted-ui', instance: 'mailfix', uri: 'ui://mailfix/canvas', scope: WS },
};

async function opened(
	options: {
		identity?: NonNullable<Parameters<typeof p5Base>[0]['identity']>;
		/** What the instance waits for before it answers a view's HTML. */
		beforeRead?: () => Promise<void> | undefined;
		/** The server runs task-capable commands as MCP tasks, and the entry lets them (#4944). */
		tasks?: boolean;
	} = {}
) {
	const app = pictures();
	const mailfix = mountedMailfix({
		...(options.tasks ? { tasks: true } : {}),
		extra: app.commands,
		resources: {
			list: [{ uri: 'ui://mailfix/canvas', mimeType: 'text/html' }],
			read: async (uri) => {
				await options.beforeRead?.();
				return { contents: [{ uri, mimeType: 'text/html', text: PAGE }] };
			},
		},
	});
	seeded = await p5Base({
		provider: false,
		mailfix,
		mailfixEntry: {
			views: true,
			...(options.tasks ? { tasks: true } : {}),
			commands: {
				...(mailfixEntry(900).commands as Record<string, unknown>),
				'mailfix-picture-add': PALETTE,
				'mailfix-film-add': PALETTE,
				'mailfix-picture-wait': PALETTE,
				'mailfix-picture-render': PALETTE,
				'mailfix-picture-look': PALETTE,
				'mailfix-picture-publish': PALETTE,
				'mailfix-draft-create': PALETTE,
				'mailfix-draft-send': { ...PALETTE, preview: MAILFIX_SEND_PREVIEW },
			},
		},
		...(options.identity ? { identity: options.identity } : {}),
	});
	const made = seeded;
	const events: KernelEvent[] = [];
	made.kernel.subscribe((event) => events.push(event));
	const open = await made.kernel.call('shell-open', CANVAS);
	expect(open.success, JSON.stringify(open.error)).toBe(true);
	const slot = events.findLast((event) => event.command === 'shell-open')
		?.mountedUi as MountedUiSlotV1;
	expect(slot).toBeTruthy();
	return {
		app,
		made,
		slot,
		/** The tools the instance was asked to run as tasks. */
		ranAsTask: () =>
			mailfix.transport.calls
				.filter((each) => each.asTask)
				.map(({ args }) => (args as { command: string }).command),
		/** The tools the instance was asked to run since discovery, as plain calls. */
		ran: () =>
			mailfix.transport.calls
				.filter((each) => !each.asTask)
				.map(({ tool, args }) =>
					tool === 'afd-call' ? (args as { command: string }).command : tool
				)
				.filter((tool) => !tool.startsWith('afd-')),
		call: (name: unknown, input?: unknown) => slot.view.toolsCall({ name, arguments: input }),
	};
}

const answered = (answer: { structuredContent?: unknown }) =>
	answer.structuredContent as {
		success: boolean;
		data?: Record<string, unknown>;
		error?: { code: string; message: string; suggestion?: string; retryable?: boolean };
	};

/** A promise paired with its resolver, for deterministic interleaving without sleeps. */
function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/**
 * Spy `AbortSignal.timeout` so `activate()` routes subsequent timeout signals through Vitest's fake
 * timers. Installing the spy before `opened()` also covers timers captured at host creation (such as
 * `createInstanceHold`'s `HOLD_MS`); installing it after `opened()` drives only per-call deadlines.
 */
function prepareFakeTime() {
	const realTimeout = AbortSignal.timeout.bind(AbortSignal);
	let active = false;
	const waiters: Array<{ ms: number; resolve(): void }> = [];
	const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
		if (!active) return realTimeout(ms);
		const controller = new AbortController();
		setTimeout(
			() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
			ms
		);
		for (let i = waiters.length - 1; i >= 0; i--) {
			if (waiters[i]?.ms === ms) waiters.splice(i, 1)[0]?.resolve();
		}
		return controller.signal;
	});
	return {
		activate() {
			vi.useFakeTimers({
				toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
			});
			active = true;
		},
		/**
		 * Resolves on the first `AbortSignal.timeout(ms)` armed after this call. `HOLD_MS`,
		 * `MOUNTED_CALL_DEADLINE_MS` and `CREATE_MS` are all 60 000 ms, so callers rely on arming order:
		 * the first 60 s timer on a confirm is `held.hold`'s `HOLD_MS`, and on a held view call is
		 * `mounted.ts`'s `MOUNTED_CALL_DEADLINE_MS`.
		 */
		nextDeadline(ms: number) {
			const gate = deferred();
			waiters.push({ ms, resolve: () => gate.resolve() });
			return gate.promise;
		},
		restore() {
			active = false;
			spy.mockRestore();
			vi.useRealTimers();
		},
	};
}

/** Create a draft and raise one pending confirmation for `mailfix-draft-send`. */
async function askDraftSend(
	made: SeededKernel,
	call: (name: unknown, input?: unknown) => Promise<{ structuredContent?: unknown }>
): Promise<string> {
	const draft = answered(
		await call('mailfix-draft-create', { thread: 'thr_1', body: 'Yes, see you then.' })
	);
	expect(draft.success, JSON.stringify(draft.error)).toBe(true);
	const { draft: id, revision } = draft.data as { draft: string; revision: number };
	const asked = answered(await call('mailfix-draft-send', { draft: id, revision }));
	expect(asked.success).toBe(false);
	expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
	const inbox = await made.kernel.call<{ notifications: Array<{ id: string }> }>(
		'notification-list'
	);
	const notification = inbox.data?.notifications[0]?.id;
	expect(notification).toBeTruthy();
	return notification as string;
}

describe('P5-B3: a mounted view calls its own instance (#4860, D239)', () => {
	it('P5-B3: a view adds a picture, and the app imports it under an id of its own', async () => {
		const { app, made, call } = await opened();
		const answer = answered(
			await call('mailfix-picture-add', {
				title: 'Sky',
				picture: {
					name: '../../etc/passwd',
					path: '/srv/x/sky.png',
					mimeType: 'image/PNG',
					data: PICTURE,
				},
			})
		);
		expect(answer.success, JSON.stringify(answer.error)).toBe(true);
		expect(answer.data).toEqual({ id: 'pic_1', bytes: PNG.length });
		// The bytes arrive whole; the name and path the view gave do not.
		expect(app.kept.get('pic_1')).toEqual({
			id: 'file-1',
			name: 'file-1.png',
			mimeType: 'image/png',
			size: PNG.length,
			data: PICTURE,
		});
		// Journaled as the person's call from this app's view, with the file's facts and none of its bytes.
		const entries = await made.journal.read();
		const entry = entries.find((each) => each.command === 'mailfix-picture-add');
		expect(entry).toMatchObject({
			input: {
				title: 'Sky',
				picture: { id: 'file-1', name: 'file-1.png', mimeType: 'image/png', size: PNG.length },
			},
			context: { caller: 'mailfix', surface: 'view', instance: 'mailfix', replay: 'recorded' },
			actor: { kind: 'human' },
		});
		expect(JSON.stringify(entries)).not.toContain(PICTURE);
		expect(JSON.stringify(entries)).not.toContain('passwd');
		// A replay answers it from its record.
		const store = new MemoryAdapter();
		await store.batch(
			P4_PROJECTS.map((record) => ({
				method: 'PUT' as const,
				path: `/project/${record.id}`,
				body: record,
			}))
		);
		const replayed = await replayKernel(entries, {
			...(made.deployment ? { deployment: made.deployment } : {}),
			...(made.ports ? { ports: made.ports } : {}),
			store,
		});
		expect(replayed.report.diverged).toBe(false);
		expect(app.kept.size).toBe(1);
	});

	it('P5-B3: a view hands a film over in parts of plain bytes, and the journal holds none (#6453)', async () => {
		const { app, made, call } = await opened();
		const mimeType = 'application/octet-stream';
		const [first, second] = [btoa('film part one '), btoa('and part two')];
		for (const [from, data, size] of [
			[0, first, 14],
			[14, second, 26],
		] as const) {
			const part = { mimeType, data, name: '../films/harbour.mp4' };
			expect(answered(await call('mailfix-film-add', { from, part }))).toMatchObject({
				success: true,
				data: { size },
			});
		}
		// No first bytes are asked of a part, and the instance gets each as the view sent it, under the kernel's name.
		expect(app.kept.get('film')).toMatchObject({ mimeType, name: 'file-1.bin', size: 26 });
		expect(app.kept.get('film')?.data).toBe(`${first}${second}`);
		const entries = (await made.journal.read()).filter(
			(each) => each.command === 'mailfix-film-add'
		);
		expect(entries.map((each) => each.input)).toEqual([
			{ from: 0, part: { id: 'file-1', name: 'file-1.bin', mimeType, size: 14 } },
			{ from: 14, part: { id: 'file-1', name: 'file-1.bin', mimeType, size: 12 } },
		]);
		for (const kept of [first, second, 'harbour'])
			expect(JSON.stringify(entries)).not.toContain(kept);
		// A tool that asks for a picture still gets nothing else.
		await expect(
			call('mailfix-picture-add', { picture: { mimeType, data: first } })
		).rejects.toMatchObject({
			code: 'VIEW_CALL_REFUSED',
			message: expect.stringContaining('its type is not PNG'),
		});
		expect(app.kept.size).toBe(1);
	});

	it('P5-B3: calls no tool but its own instance’s, and none the deployer does not offer a person', async () => {
		const { app, made, call, ran } = await opened();
		const before = ran().length;
		for (const name of [
			'app-list',
			'shell-open',
			'toast-show',
			'hello-greet',
			'afd-call',
			'afd-help',
			'MAILFIX-PICTURE-ADD',
			'__proto__',
			'',
			undefined,
			7,
		])
			await expect(call(name, {}), String(name)).rejects.toMatchObject({
				code: 'VIEW_CALL_REFUSED',
				message: "A mounted view calls only its own instance's tools",
			});
		// Its own, which the entry does not expose to the palette: one it never names, and one it names for agents alone.
		for (const name of ['mailfix-picture-wipe', 'mailfix-thread-archive'])
			await expect(call(name, {}), name).rejects.toMatchObject({
				code: 'VIEW_CALL_REFUSED',
				message: `This deployment does not offer '${name}' to a person`,
				suggestion: expect.stringContaining('expose.palette = true'),
			});
		await expect(call('mailfix-picture-add', 'picture')).rejects.toMatchObject({
			code: 'VIEW_CALL_REFUSED',
		});
		expect(ran()).toHaveLength(before);
		expect(app.kept.size).toBe(0);
		// Approval evidence is never a view's to give, and the app disabled here answers nothing.
		expect(
			answered(await call('mailfix-picture-wait', { 'dev.afd/approval': 'token' })).error?.code
		).toBe('VALIDATION_ERROR');
		await made.kernel.call('workspace-app-set', { instance: 'mailfix', enabled: false });
		expect(answered(await call('mailfix-picture-wait', {})).error?.code).toBe('APP_DISABLED');
		expect(ran()).toHaveLength(before);
	});

	it('P5-B3: sends only a picture of a listed type, by its own bytes, within 8 MiB', async () => {
		const { app, call } = await opened();
		const large = btoa(String.fromCharCode(...PNG)).slice(0, 12);
		for (const [picture, message] of [
			[{ mimeType: 'image/png', path: '/x.png' }, "'picture' is a file, and it holds no bytes"],
			[{ mimeType: 'image/svg+xml', data: btoa('<svg/>') }, 'its type is not'],
			[{ mimeType: 'image/jpeg', data: PICTURE }, 'do not start as image/jpeg'],
			[{ mimeType: 'image/png', data: `${PICTURE.slice(0, -1)}\n` }, 'not base64'],
			[
				{
					mimeType: 'image/png',
					data: `${large}${'A'.repeat(Math.ceil((8 * 1024 * 1024) / 3) * 4)}`,
				},
				'larger than 8 MiB',
			],
		] as const)
			await expect(call('mailfix-picture-add', { picture })).rejects.toMatchObject({
				code: 'VIEW_CALL_REFUSED',
				message: expect.stringContaining(message),
				suggestion: expect.any(String),
			});
		// Text is no file, so the app's own schema judges it, as it does every other argument.
		const text = answered(await call('mailfix-picture-add', { picture: '/srv/x/sky.png' }));
		expect(text.error).toMatchObject({ code: 'VALIDATION_ERROR', suggestion: expect.any(String) });
		// An approval is answered by a later run, which would hold no bytes: refused before it is asked.
		await expect(
			call('mailfix-picture-publish', { picture: { mimeType: 'image/png', data: PICTURE } })
		).rejects.toMatchObject({
			code: 'VIEW_CALL_REFUSED',
			message: expect.stringContaining('approval'),
		});
		expect(app.kept.size).toBe(0);
	});

	it('P5-B3: asks the person before a tool its server holds, which the view cannot approve', async () => {
		const { made, slot, call, ran } = await opened();
		const draft = answered(
			await call('mailfix-draft-create', { thread: 'thr_1', body: 'Yes, see you then.' })
		);
		expect(draft.success, JSON.stringify(draft.error)).toBe(true);
		const { draft: id, revision } = draft.data as { draft: string; revision: number };
		const asked = answered(await call('mailfix-draft-send', { draft: id, revision }));
		expect(asked.success).toBe(false);
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		expect(ran()).not.toContain('mailfix-draft-send');
		// The question is the app's, waiting in the inbox for the person.
		const inbox = await made.kernel.call<{ notifications: Array<{ id: string }> }>(
			'notification-list'
		);
		expect(JSON.stringify(inbox.data)).toContain('mailfix-draft-send');
		// And the view has no command to answer it with.
		await expect(
			call('notification-act', { id: 'ntf_1', action: 'confirm' })
		).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });
		// Once the person answers, the view hears that its app changed: its own call said only that it waits (#4861).
		const told = vi.fn();
		slot.onChange(told);
		const sent = await made.kernel.call('notification-act', {
			notification: inbox.data?.notifications[0]?.id,
			answer: 'confirm',
		});
		expect(sent.success, JSON.stringify(sent.error)).toBe(true);
		expect(ran()).toContain('mailfix-draft-send');
		expect(told).toHaveBeenCalledTimes(1);
	});

	it('P5-B3: keeps every other argument within inputBytes, and each other message within messageBytes', async () => {
		const { app, slot, call } = await opened();
		const message = (method: string, bytes: number) => ({
			jsonrpc: '2.0',
			id: 1,
			method,
			params: { name: 'mailfix-picture-add', arguments: { pad: 'x'.repeat(bytes) } },
		});
		const picture = { mimeType: 'image/png', data: PICTURE };
		const over = answered(
			await call('mailfix-picture-add', { title: 'x'.repeat(262_144), picture })
		);
		expect(over.error?.code).toBe('INPUT_TOO_LARGE');
		expect(app.kept.size).toBe(0);
		expect(slot.view.admit?.(message('resources/read', 2_000_000))).toMatchObject({
			code: 'INPUT_TOO_LARGE',
			details: { limit: 1_048_576 },
		});
		expect(slot.view.admit?.(message('tools/call', 12 * 1024 * 1024))).toMatchObject({
			code: 'INPUT_TOO_LARGE',
			details: { limit: 12 * 1024 * 1024 },
		});
		const { SLOT_LARGE_CALLS } = await import('./mounted-slot.js');
		for (let index = 0; index < SLOT_LARGE_CALLS; index++)
			expect(slot.view.admit?.(message('tools/call', 2_000_000))).toBeUndefined();
		expect(slot.view.admit?.(message('tools/call', 2_000_000))).toMatchObject({
			code: 'RATE_LIMITED',
			rpcCode: -32602,
			details: { limit: SLOT_LARGE_CALLS, retryAfterMs: expect.any(Number) },
		});
		// A call with no file that large is in no window.
		expect(slot.view.admit?.(message('tools/call', 1_000))).toBeUndefined();
	});

	it('P5-B3: tells the view its app changed, whoever changed it but itself, and nothing of what (#4861)', async () => {
		const { app, made, slot, call, ran } = await opened();
		const told = vi.fn();
		slot.onChange(told);
		const { kernel } = made;
		// An agent's call, then the person's from elsewhere in the shell: each tells of the change alone.
		const archived = await kernel.agent.call('mailfix-thread-archive', { thread: 'thr_1' });
		expect(archived.success, JSON.stringify(archived.error)).toBe(true);
		expect(told.mock.calls).toEqual([[{ kinds: ['mount-mutated'] }]]);
		const drafted = { thread: 'thr_1', body: 'Yes.' };
		await kernel.call('mailfix-draft-create', drafted);
		expect(told).toHaveBeenCalledTimes(2);
		// Not a read, a call that failed, another app's change, or the view's own, which has its answer.
		await kernel.agent.call('mailfix-thread-list', {});
		expect((await kernel.agent.call('mailfix-thread-archive', { thread: 'none' })).success).toBe(
			false
		);
		await kernel.call('project-create', { name: 'Orchard', slug: 'orchard' });
		expect(answered(await call('mailfix-draft-create', drafted)).success).toBe(true);
		expect(told).toHaveBeenCalledTimes(2);
		// One the view made, left running when it closed, which answers no one: the view opened since is told.
		const waiting = call('mailfix-picture-wait', {}).catch(() => {});
		await vi.waitFor(() => expect(ran()).toContain('mailfix-picture-wait'));
		await kernel.call('section-open', { section: 'inbox' });
		let reopened: MountedUiSlotV1 | undefined;
		kernel.subscribe(({ mountedUi }) => {
			if (mountedUi) reopened = mountedUi;
		});
		expect((await kernel.call('shell-open', CANVAS)).success).toBe(true);
		const toldAgain = vi.fn();
		reopened?.onChange(toldAgain);
		// Its own call tells it nothing meanwhile, or a page whose reads count as changes would read without end.
		const own = { name: 'mailfix-draft-create', arguments: drafted };
		expect(answered((await reopened?.view.toolsCall(own)) as never).success).toBe(true);
		expect(toldAgain).not.toHaveBeenCalled();
		app.answerHeld();
		await waiting;
		expect(toldAgain).toHaveBeenCalledTimes(1);
		// A dropped view is told nothing, even one that asks late.
		await kernel.call('section-open', { section: 'inbox' });
		slot.onChange(told);
		expect((await kernel.call('mailfix-draft-create', drafted)).success).toBe(true);
		expect(told).toHaveBeenCalledTimes(2);
	});

	it('P5-B3: makes eight calls at once, and tells a closed view nothing of one still running', async () => {
		const { app, made, call, ran } = await opened();
		const { SLOT_CALLS_IN_FLIGHT } = await import('./mounted-slot.js');
		const running = Array.from({ length: SLOT_CALLS_IN_FLIGHT }, () =>
			call('mailfix-picture-wait', {}).catch((cause) => cause)
		);
		await expect(call('mailfix-picture-wait', {})).rejects.toMatchObject({
			code: 'VIEW_CALL_REFUSED',
			message: expect.stringContaining('at most 8 calls'),
		});
		await vi.waitFor(() => expect(ran()).toHaveLength(SLOT_CALLS_IN_FLIGHT));
		await made.kernel.call('section-open', { section: 'inbox' });
		app.answerHeld();
		for (const ended of await Promise.all(running))
			expect(ended).toMatchObject({
				code: 'VIEW_RESOURCE_UNAVAILABLE',
				message: 'This mounted view was closed',
			});
		await expect(call('mailfix-picture-wait', {})).rejects.toMatchObject({
			message: 'This mounted view was closed',
		});
		expect(ran()).toHaveLength(SLOT_CALLS_IN_FLIGHT);
	});

	it('#4944: a mutating call past the deadline is not offered again, since its work may still finish', async () => {
		// The call's deadline is the test's to end; every other timer keeps its own.
		const deadlines: AbortController[] = [];
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
			if (ms !== MOUNTED_CALL_DEADLINE_MS) return timeout(ms);
			const controller = new AbortController();
			deadlines.push(controller);
			return controller.signal;
		});
		try {
			const { app, call, ran } = await opened();
			const passDeadline = () => {
				for (const controller of deadlines.splice(0))
					controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
			};
			const rendering = call('mailfix-picture-render', {});
			const looking = call('mailfix-picture-look', {});
			await vi.waitFor(() =>
				expect(ran()).toEqual(
					expect.arrayContaining(['mailfix-picture-render', 'mailfix-picture-look'])
				)
			);
			passDeadline();
			const late = answered(await rendering);
			expect(late.success).toBe(false);
			expect(late.error).toMatchObject({
				code: 'MOUNT_TIMEOUT',
				retryable: false,
				message: expect.stringContaining('may still finish'),
				suggestion: expect.stringContaining('before running it again'),
			});
			expect(late.error?.suggestion).not.toMatch(/^Retry/);
			// A read that passes the deadline changed nothing, so it may be run again.
			expect(answered(await looking).error).toMatchObject({
				code: 'MOUNT_TIMEOUT',
				retryable: true,
			});
			// The server finishes anyway: the change the page was told had failed is there.
			expect(app.kept.has('pic_late')).toBe(false);
			app.finishRenders();
			app.answerHeld();
			await vi.waitFor(() => expect(app.kept.has('pic_late')).toBe(true));
		} finally {
			spy.mockRestore();
		}
	});

	it('#4944: an open view runs a long command as a task past every 60 s deadline and gets its result, once', async () => {
		const deadlines: AbortController[] = [];
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
			if (ms !== MOUNTED_CALL_DEADLINE_MS) return timeout(ms);
			const controller = new AbortController();
			deadlines.push(controller);
			return controller.signal;
		});
		try {
			const { app, made, slot, call, ran, ranAsTask } = await opened({ tasks: true });
			const { kernel } = made;
			const passDeadlines = () => {
				for (const controller of deadlines.splice(0))
					controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
			};
			// Another instance's or app's tool is refused before anything runs, as a task or not.
			await expect(call('hello-greet', {})).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });
			expect(ranAsTask()).toEqual([]);
			// The open view's call: every 60-second deadline passes while its task runs, and it still gets the result.
			const own = vi.fn();
			slot.onChange(own);
			const rendering = call('mailfix-picture-render', {});
			await vi.waitFor(() => expect(ranAsTask()).toEqual(['mailfix-picture-render']));
			passDeadlines();
			let settled = false;
			void rendering.then(
				() => (settled = true),
				() => (settled = true)
			);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(settled).toBe(false);
			app.finishRenders();
			expect(answered(await rendering)).toMatchObject({ success: true, data: { id: 'pic_late' } });
			// Run once, as a task, and never sent again as a plain call; the view is not told of its own call.
			expect(ranAsTask()).toEqual(['mailfix-picture-render']);
			expect(ran()).not.toContain('mailfix-picture-render');
			expect(own).not.toHaveBeenCalled();
			const [entry] = (await made.journal.read()).filter(
				(each) => each.command === 'mailfix-picture-render'
			);
			expect(entry).toMatchObject({
				context: { caller: 'mailfix', surface: 'view' },
				result: { success: true, data: { id: 'pic_late' } },
			});
			// Closed while a second one runs: the view opened since is told when the task's change lands (#4861).
			app.kept.delete('pic_late');
			const left = call('mailfix-picture-render', {}).catch((cause) => cause);
			await vi.waitFor(() => expect(ranAsTask()).toHaveLength(2));
			await kernel.call('section-open', { section: 'inbox' });
			let reopened: MountedUiSlotV1 | undefined;
			kernel.subscribe(({ mountedUi }) => {
				if (mountedUi) reopened = mountedUi;
			});
			expect((await kernel.call('shell-open', CANVAS)).success).toBe(true);
			const told = vi.fn();
			reopened?.onChange(told);
			passDeadlines();
			app.finishRenders();
			await vi.waitFor(() => expect(told).toHaveBeenCalledWith({ kinds: ['mount-mutated'] }), {
				timeout: 10_000,
			});
			expect(await left).toMatchObject({ message: 'This mounted view was closed' });
			expect(app.kept.has('pic_late')).toBe(true);
			// The person's own call of the same command, from the shell, is a plain call: only a view's waits.
			const plain = kernel.call('mailfix-picture-render', {});
			await vi.waitFor(() => expect(ran()).toContain('mailfix-picture-render'));
			app.finishRenders();
			expect((await plain).success).toBe(true);
			expect(ranAsTask()).toHaveLength(2);
		} finally {
			spy.mockRestore();
		}
	}, 20_000);

	it('#5242: a view task leaves the hold count on creation so a confirmation can hold the instance past 60 s', async () => {
		// Install before `opened()` so `createInstanceHold`'s `HOLD_MS` timer uses fake time too:
		// reverting `onCreated` -> `leave()` then hits `HOLD_MS` cleanly instead of hanging.
		const time = prepareFakeTime();
		try {
			const { made, call, ran } = await opened({ tasks: true });
			const notification = await askDraftSend(made, call);
			const transport = made.mailfix?.transport;
			if (!transport?.callToolAsTask || !transport.getTask)
				throw new Error('expected task-capable mailfix transport');
			// Script the long-running task with controlled state so it stays working past 60 s of fake
			// time without hitting the in-process fixture server's 30 s default command timeout.
			let finished = false;
			let createdAt = '';
			let reads = 0;
			const createdTasks: string[] = [];
			const taskCreated = deferred();
			transport.callToolAsTask = async (tool, args) => {
				const name = tool === 'afd-call' ? String((args as { command?: string }).command) : tool;
				createdTasks.push(name);
				createdAt = new Date().toISOString();
				taskCreated.resolve();
				return {
					task: {
						taskId: 'task_long',
						status: 'working' as const,
						createdAt,
						ttlMs: 3_600_000,
						pollIntervalMs: 10,
					},
				};
			};
			transport.getTask = async (taskId) => {
				reads += 1;
				return {
					taskId,
					status: finished ? ('completed' as const) : ('working' as const),
					createdAt,
					ttlMs: 3_600_000,
					pollIntervalMs: 10,
					...(finished
						? { result: { structuredContent: { success: true, data: { id: 'pic_late' } } } }
						: {}),
				};
			};

			time.activate();
			const rendering = call('mailfix-picture-render', {});
			let renderingSettled = false;
			void rendering.then(
				() => {
					renderingSettled = true;
				},
				() => {
					renderingSettled = true;
				}
			);
			await taskCreated.promise;
			// Advance past 60 s while the task is still working: `onCreated` already released the hold count.
			await vi.advanceTimersByTimeAsync(MOUNTED_CALL_DEADLINE_MS + VIEW_TASK_POLL.floorMs);
			expect(createdTasks).toEqual(['mailfix-picture-render']);
			expect(reads).toBeGreaterThan(0);
			expect(renderingSettled).toBe(false);

			// Confirm a held send while the view task is still being polled past 60 s.
			let previewReRead = false;
			const throughCall = transport.callTool.bind(transport);
			transport.callTool = async (tool, args, signal, meta) => {
				if (
					tool === 'afd-call' &&
					(args as { command?: string }).command === 'mailfix-draft-show'
				) {
					previewReRead = true;
				}
				return throughCall(tool, args, signal, meta);
			};
			const holdArmed = time.nextDeadline(HOLD_MS);
			const confirmed = made.kernel.call('notification-act', { notification, answer: 'confirm' });
			// Wait until `held.hold` arms its `HOLD_MS` deadline, then flush microtasks: with
			// `onCreated` -> `leave()`, `inflight` is 0 so the preview re-read runs immediately; if
			// reverted, `held.hold` blocks on `drained` so we advance `HOLD_MS` to fail cleanly.
			await holdArmed;
			for (let i = 0; i < 10; i++) await Promise.resolve();
			if (!previewReRead) await vi.advanceTimersByTimeAsync(HOLD_MS);
			const confirmResult = await confirmed;
			expect(confirmResult.success, JSON.stringify(confirmResult.error)).toBe(true);
			expect(previewReRead).toBe(true);
			expect(ran()).toContain('mailfix-draft-send');
			const sent = await made.kernel.call<{ sent: unknown[] }>('mailfix-sent-list', {});
			expect(sent.success, JSON.stringify(sent.error)).toBe(true);
			expect(sent.data?.sent).toHaveLength(1);
			// The view task is still polling past 60 s and completes once its work finishes.
			expect(renderingSettled).toBe(false);
			finished = true;
			await vi.advanceTimersByTimeAsync(VIEW_TASK_POLL.floorMs);
			expect(answered(await rendering)).toMatchObject({ success: true, data: { id: 'pic_late' } });
			expect(createdTasks).toEqual(['mailfix-picture-render']);
		} finally {
			time.restore();
		}
	});

	it('#5242: a view task timing out behind a confirmation hold answers retryable MOUNT_TIMEOUT before dispatch', async () => {
		const { app, made, call, ran, ranAsTask } = await opened({ tasks: true });
		const notification = await askDraftSend(made, call);
		const transport = made.mailfix?.transport;
		if (!transport?.callToolAsTask) throw new Error('expected task-capable mailfix transport');
		const throughCall = transport.callTool.bind(transport);
		const approvalEntered = deferred();
		const releaseApproval = deferred();
		transport.callTool = async (tool, args, signal, meta) => {
			if (meta?.['dev.afd/approval']) {
				approvalEntered.resolve();
				await releaseApproval.promise;
			}
			return throughCall(tool, args, signal, meta);
		};

		// Installed after `opened()` and activated once the confirmation hold is already in flight, so
		// fake time drives only the waiting view call's own 60 s deadline while the hold stays active.
		const time = prepareFakeTime();
		let confirmed: Promise<unknown> | undefined;
		try {
			confirmed = made.kernel.call('notification-act', { notification, answer: 'confirm' });
			await approvalEntered.promise;
			time.activate();

			// Held behind the active confirmation: expires before `held.enter` returns and never dispatches.
			const blockedDeadline = time.nextDeadline(MOUNTED_CALL_DEADLINE_MS);
			const blocked = call('mailfix-picture-render', {});
			await blockedDeadline;
			await vi.advanceTimersByTimeAsync(MOUNTED_CALL_DEADLINE_MS);
			const blockedAnswer = answered(await blocked);
			expect(blockedAnswer.success).toBe(false);
			expect(blockedAnswer.error).toMatchObject({
				code: 'MOUNT_TIMEOUT',
				retryable: true,
			});
			expect(ranAsTask()).toEqual([]);

			// Release the confirmation hold; now a stalled `callToolAsTask` IS dispatched and non-retryable.
			releaseApproval.resolve();
			await confirmed;
			expect(ran()).toContain('mailfix-draft-send');

			const createEntered = deferred();
			const neverCreate = deferred<never>();
			transport.callToolAsTask = async () => {
				createEntered.resolve();
				return neverCreate.promise;
			};
			const stalled = call('mailfix-picture-render', {});
			await createEntered.promise;
			await vi.advanceTimersByTimeAsync(MOUNTED_CALL_DEADLINE_MS);
			const stalledAnswer = answered(await stalled);
			expect(stalledAnswer.success).toBe(false);
			expect(stalledAnswer.error).toMatchObject({
				code: 'MOUNT_TIMEOUT',
				retryable: false,
			});
		} finally {
			releaseApproval.resolve();
			await confirmed?.catch(() => {});
			app.finishRenders();
			time.restore();
		}
	});

	it('#5242: a view task reads through the current transport after rediscovery and ends on failure or disposal', async () => {
		const time = prepareFakeTime();
		let finish: (() => void) | undefined;
		try {
			const { app, made, call } = await opened({ tasks: true });
			finish = app.finishRenders;
			const mailfix = made.mailfix;
			const first = mailfix?.transport;
			if (!mailfix || !first?.callToolAsTask || !first.getTask)
				throw new Error('expected task-capable mailfix transport');
			const baseCallAsTask = first.callToolAsTask.bind(first);
			const baseGetTask = first.getTask.bind(first);
			let onCreatedTask: (() => void) | undefined;
			const nextTaskCreated = () => {
				const gate = deferred();
				onCreatedTask = () => {
					onCreatedTask = undefined;
					gate.resolve();
				};
				return gate.promise;
			};
			first.callToolAsTask = async (tool, args, signal, meta) => {
				const created = await baseCallAsTask(tool, args, signal, meta);
				onCreatedTask?.();
				return created;
			};
			const reads = { first: 0, second: 0, third: 0 };
			const firstClose = vi.fn(async () => {});
			const secondClose = vi.fn(async () => {});
			const thirdClose = vi.fn(async () => {});
			first.close = firstClose;
			first.getTask = async (taskId, signal) => {
				reads.first += 1;
				return baseGetTask(taskId, signal);
			};
			const makeReplacement = (
				key: 'second' | 'third',
				close: typeof secondClose
			): typeof first => ({
				...first,
				close,
				getTask: async (taskId, signal) => {
					reads[key] += 1;
					return baseGetTask(taskId, signal);
				},
			});
			const second = makeReplacement('second', secondClose);
			const third = makeReplacement('third', thirdClose);

			time.activate();
			// 1. Rediscovery replaces the transport; subsequent task polls read through the new one.
			const firstCreated = nextTaskCreated();
			const rendering = call('mailfix-picture-render', {});
			await firstCreated;
			await vi.advanceTimersByTimeAsync(VIEW_TASK_POLL.floorMs);
			expect(reads).toEqual({ first: 1, second: 0, third: 0 });

			mailfix.transport = second;
			const refreshed = await made.kernel.call('app-instance-refresh', { instance: 'mailfix' });
			expect(refreshed.success, JSON.stringify(refreshed.error)).toBe(true);
			expect(firstClose).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(VIEW_TASK_POLL.floorMs);
			expect(reads).toEqual({ first: 1, second: 1, third: 0 });
			app.finishRenders();
			await vi.advanceTimersByTimeAsync(VIEW_TASK_POLL.floorMs);
			expect(answered(await rendering)).toMatchObject({ success: true, data: { id: 'pic_late' } });
			expect(reads).toEqual({ first: 1, second: 2, third: 0 });

			// 2. A failed rediscovery marks the record failed; the running view task ends non-retryable.
			const secondCreated = nextTaskCreated();
			const failing = call('mailfix-picture-render', {});
			await secondCreated;
			await vi.advanceTimersByTimeAsync(VIEW_TASK_POLL.floorMs);
			expect(reads.second).toBe(3);

			mailfix.transport = {
				...second,
				close: vi.fn(async () => {}),
				connect: async () => {
					throw Object.assign(new Error('unreachable'), { code: 'MOUNT_UNREACHABLE' });
				},
			};
			const down = await made.kernel.call('app-instance-refresh', { instance: 'mailfix' });
			expect(down.success).toBe(false);
			expect(down.error?.code).toBe('MOUNT_UNREACHABLE');
			expect(secondClose).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(VIEW_TASK_POLL.floorMs);
			expect(reads.second).toBe(3);
			const failedAnswer = answered(await failing);
			expect(failedAnswer.success).toBe(false);
			expect(failedAnswer.error).toMatchObject({
				code: 'MOUNT_TIMEOUT',
				retryable: false,
			});
			app.finishRenders();

			// 3. Disposing the kernel ends a running view task non-retryable without polling again.
			mailfix.transport = third;
			const recovered = await made.kernel.call('app-instance-refresh', { instance: 'mailfix' });
			expect(recovered.success, JSON.stringify(recovered.error)).toBe(true);

			const thirdCreated = nextTaskCreated();
			const ending = call('mailfix-picture-render', {});
			await thirdCreated;
			await vi.advanceTimersByTimeAsync(VIEW_TASK_POLL.floorMs);
			expect(reads.third).toBe(1);

			await made.kernel.dispose();
			expect(thirdClose).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(VIEW_TASK_POLL.floorMs);
			expect(reads.third).toBe(1);
			const disposedAnswer = answered(await ending);
			expect(disposedAnswer.success).toBe(false);
			expect(disposedAnswer.error).toMatchObject({
				code: 'MOUNT_TIMEOUT',
				retryable: false,
			});
			app.finishRenders();
		} finally {
			finish?.();
			time.restore();
		}
	});

	it('#4893: answers nothing once its person signs out, while the shell still settles that', async () => {
		const { app, made, slot, call, ran } = await opened({
			identity: IDENTITY,
		});
		const read = () => slot.view.resourcesRead({ uri: 'ui://mailfix/canvas' });
		expect((await read()).contents).toHaveLength(1);
		// The store lists no settings from the sign-out on, which `settle` awaits before it drops the slot.
		const store = made.store as MemoryAdapter;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => (release = resolve));
		const list = store.list.bind(store) as (...args: unknown[]) => Promise<unknown>;
		vi.spyOn(store, 'list').mockImplementation((async (...args: unknown[]) => {
			const signedIn = made.auth?.getSession().status === 'authenticated';
			if (!signedIn && args[0] === 'settings') await gate;
			return list(...args);
		}) as never);
		const told = vi.fn();
		slot.onChange(told);
		const dropped: KernelEvent[] = [];
		made.kernel.subscribe((event) => {
			if (event.mountedUi === null) dropped.push(event);
		});
		// Changes the app after the sign-out, for the view to be told nothing of.
		const changing = made.kernel.call('mailfix-picture-wait', {});
		await vi.waitFor(() => expect(ran()).toEqual(['mailfix-picture-wait']));
		const signedOut = made.kernel.call('auth-sign-out');
		try {
			await vi.waitFor(() => expect(made.auth?.getSession().status).toBe('unauthenticated'));
			app.answerHeld();
			await vi.waitFor(async () =>
				expect((await made.journal.read()).at(-1)?.command).toBe('mailfix-picture-wait')
			);
			expect(told).not.toHaveBeenCalled();
			const closed = { message: 'This mounted view was closed' };
			await expect(read()).rejects.toMatchObject(closed);
			await expect(call('mailfix-picture-wait', {})).rejects.toMatchObject(closed);
			expect(dropped).toEqual([]);
			expect(ran()).toEqual(['mailfix-picture-wait']);
		} finally {
			release();
			await Promise.all([signedOut, changing]);
			vi.restoreAllMocks();
		}
		expect(dropped).toHaveLength(1);
	});

	it.each([
		['signs out', false],
		['gives way to another', true],
	])('#4893: opens no view whose person %s while it loads', async (_, another) => {
		let release: () => void = () => {};
		let reading = false;
		let gate: Promise<void> | undefined;
		const { made } = await opened({
			identity: IDENTITY,
			beforeRead: () => {
				reading = gate !== undefined;
				return gate;
			},
		});
		await made.kernel.call('section-open', { section: 'inbox' });
		const given: KernelEvent[] = [];
		made.kernel.subscribe((event) => {
			if (event.mountedUi) given.push(event);
		});
		gate = new Promise<void>((resolve) => (release = resolve));
		const open = made.kernel.call('shell-open', CANVAS);
		try {
			await vi.waitFor(() => expect(reading).toBe(true));
			expect((await made.kernel.call('auth-sign-out')).success).toBe(true);
			if (another) {
				const bea = { method: 'credentials', email: 'bea@example.com', password: 'x' };
				expect((await made.kernel.call('auth-sign-in', bea)).success).toBe(true);
			}
		} finally {
			release();
		}
		expect((await open).error).toMatchObject({
			code: 'SESSION_CHANGED',
			suggestion: expect.any(String),
		});
		expect(given).toEqual([]);
	});

	it('#4861 Step 2a: slot subscribes with dev.loam/scope binding, delivers mount-notified, enforces rate limit, and tears down on close/sign-out', async () => {
		const subs: Array<{
			uris: string[];
			options: MountResourceSubscribeOptions;
			closed: boolean;
		}> = [];
		const mailfix = mountedMailfix({
			resources: {
				list: [{ uri: 'ui://mailfix/canvas', mimeType: 'text/html' }],
				read: async (uri) => ({ contents: [{ uri, mimeType: 'text/html', text: PAGE }] }),
			},
		});
		const baseConnect = mailfix.transport.connect.bind(mailfix.transport);
		mailfix.transport.connect = async (signal) => ({
			...(await baseConnect(signal)),
			resourcesSubscribe: true as const,
		});
		mailfix.transport.subscribeResources = async (uris, options) => {
			const scope = options.meta?.['dev.loam/scope'] as
				| { workspace: string; project?: string }
				| undefined;
			const allowed = uris.filter(
				(uri) =>
					uri === 'mailfix://state/workspace' ||
					(scope?.project !== undefined && uri === `mailfix://state/${scope.project}`)
			);
			if (allowed.length === 0) {
				throw Object.assign(new Error('refused'), { code: 'MOUNT_RESULT_INVALID' });
			}
			const record = { uris: [...uris], options, closed: false };
			subs.push(record);
			return {
				acknowledged: allowed,
				async close() {
					record.closed = true;
				},
			};
		};
		seeded = await p5Base({
			provider: false,
			mailfix,
			mailfixEntry: { views: true },
			identity: IDENTITY,
		});
		const made = seeded;
		const events: KernelEvent[] = [];
		made.kernel.subscribe((event) => events.push(event));
		const open = await made.kernel.call('shell-open', {
			target: {
				kind: 'mounted-ui',
				instance: 'mailfix',
				uri: 'ui://mailfix/canvas',
				scope: { workspace: 'personal', project: P4_PROJECTS[0]?.id },
			},
		});
		expect(open.success, JSON.stringify(open.error)).toBe(true);
		const slot = events.findLast((event) => event.command === 'shell-open')
			?.mountedUi as MountedUiSlotV1;
		expect(slot).toBeTruthy();
		const hints: Array<{ kinds: string[] }> = [];
		slot.onChange((hint) => hints.push(hint));

		// Authorized project URI succeeds and binds trusted `dev.loam/scope`.
		const projectId = P4_PROJECTS[0]?.id as string;
		await expect(
			slot.view.resourcesSubscribe?.({ uri: `mailfix://state/${projectId}` })
		).resolves.toEqual({});
		expect(subs).toHaveLength(1);
		expect(subs[0]?.options.meta).toEqual({
			'dev.loam/scope': { workspace: 'personal', project: projectId },
		});

		// Same-instance different-project URI is refused by server `canSubscribe` via scope.
		await expect(
			slot.view.resourcesSubscribe?.({ uri: 'mailfix://state/other_project' })
		).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });

		// skill:// URI is refused locally before reaching upstream.
		await expect(
			slot.view.resourcesSubscribe?.({ uri: 'SKILL://mailfix/SKILL.md' })
		).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });

		// External update delivers coalesced `mount-notified` directly to this live slot.
		subs.at(-1)?.options.onUpdate(`mailfix://state/${projectId}`);
		await vi.waitFor(() => expect(hints).toEqual([{ kinds: ['mount-notified'] }]));

		// Disabling the mounted instance revokes the active slot subscription immediately (T32),
		// suppresses late updates, and rejects subsequent subscribes until re-enabled.
		const beforeDisableSub = subs.at(-1);
		expect(beforeDisableSub?.closed).toBe(false);
		expect(
			(await made.kernel.call('workspace-app-set', { instance: 'mailfix', enabled: false })).success
		).toBe(true);
		expect(beforeDisableSub?.closed).toBe(true);
		beforeDisableSub?.options.onUpdate(`mailfix://state/${projectId}`);
		await Promise.resolve();
		expect(hints).toEqual([{ kinds: ['mount-notified'] }]);
		await expect(
			slot.view.resourcesSubscribe?.({ uri: `mailfix://state/${projectId}` })
		).rejects.toMatchObject({ code: 'VIEW_RESOURCE_UNAVAILABLE' });

		// Re-enabling allows a fresh watch; sign-out then cancels it immediately and stops wakeups.
		expect(
			(await made.kernel.call('workspace-app-set', { instance: 'mailfix', enabled: true })).success
		).toBe(true);
		await expect(
			slot.view.resourcesSubscribe?.({ uri: `mailfix://state/${projectId}` })
		).resolves.toEqual({});

		// Rate limit (`SLOT_SUBSCRIPTIONS` per 10s window) stops excessive subscribe/unsubscribe spam.
		let limited: unknown;
		for (let i = 0; i < SLOT_SUBSCRIPTIONS + 2; i++) {
			try {
				await slot.view.resourcesUnsubscribe?.({ uri: 'mailfix://never-watched' });
			} catch (err) {
				limited = err;
				break;
			}
		}
		expect(limited).toMatchObject({
			code: 'RATE_LIMITED',
			details: { limit: SLOT_SUBSCRIPTIONS },
		});

		// Sign-out cancels upstream watch immediately and stops further wakeups.
		const latestSub = subs.at(-1);
		expect(latestSub?.closed).toBe(false);
		expect((await made.kernel.call('auth-sign-out')).success).toBe(true);
		expect(latestSub?.closed).toBe(true);
		latestSub?.options.onUpdate(`mailfix://state/${projectId}`);
		await Promise.resolve();
		expect(hints).toEqual([{ kinds: ['mount-notified'] }]);
	});
});
