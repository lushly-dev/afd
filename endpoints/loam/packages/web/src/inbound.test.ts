/**
 * The page's half of the desktop's inbound endpoint (phase 6 specification, 10.8): each `loam:inbound` event answered
 * through `inbound_reply` with the host's own id, a notification with nothing, `ready` once, and no Tauri IPC, nothing.
 */

import { agentLogOf } from '@lushly-dev/loam-chrome/agent-log';
import { createScopedWorkspace, type ScopedWorkspace } from '@lushly-dev/loam-kernel/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { INBOUND_EVENT, startInbound } from './inbound.js';

type Call = { command: string; args: Record<string, unknown> };
const made: ScopedWorkspace[] = [];
afterEach(async () => {
	await Promise.all(made.splice(0).map(({ kernel }) => kernel.dispose()));
});

/** A main frame: an event target with Tauri's IPC, each call recorded. */
function frame(withIpc = true) {
	const calls: Call[] = [];
	const target = new EventTarget() as EventTarget & { __TAURI_INTERNALS__?: unknown };
	if (withIpc)
		target.__TAURI_INTERNALS__ = {
			async invoke(command: string, args: Record<string, unknown>) {
				calls.push({ command, args });
				return null;
			},
		};
	return { target: target as unknown as Window, calls };
}

const until = async (check: () => boolean) => {
	for (let tries = 0; tries < 200 && !check(); tries++) await new Promise((r) => setTimeout(r, 5));
	expect(check()).toBe(true);
};

describe('startInbound (10.8)', () => {
	it('says it is ready, answers a request with the host’s id, and a notification with nothing', async () => {
		const workspace = await createScopedWorkspace();
		made.push(workspace);
		await workspace.kernel.appsReady;
		const { target, calls } = frame();
		const errors: unknown[] = [];
		const stop = await startInbound(target, workspace, (error) => errors.push(error));
		expect(calls).toEqual([{ command: 'inbound_reply', args: { ready: true } }]);
		target.dispatchEvent(
			new CustomEvent(INBOUND_EVENT, {
				detail: { id: 41, message: { jsonrpc: '2.0', id: 'c-1', method: 'ping' } },
			})
		);
		target.dispatchEvent(
			new CustomEvent(INBOUND_EVENT, {
				detail: { message: { jsonrpc: '2.0', method: 'notifications/initialized' } },
			})
		);
		await until(() => calls.length === 2);
		expect(calls[1]).toEqual({
			command: 'inbound_reply',
			args: { id: 41, message: { jsonrpc: '2.0', id: 'c-1', result: {} } },
		});
		// An id that is not the host's kind is never answered.
		target.dispatchEvent(
			new CustomEvent(INBOUND_EVENT, {
				detail: { id: 'x', message: { jsonrpc: '2.0', id: 1, method: 'ping' } },
			})
		);
		await new Promise((r) => setTimeout(r, 20));
		expect(calls).toHaveLength(2);
		stop();
		target.dispatchEvent(
			new CustomEvent(INBOUND_EVENT, {
				detail: { id: 42, message: { jsonrpc: '2.0', id: 2, method: 'ping' } },
			})
		);
		await new Promise((r) => setTimeout(r, 20));
		expect(calls).toHaveLength(2);
		expect(errors).toEqual([]);
	});

	it('runs a call as the client the host names beside the message, and refuses a name it never issues (#3574)', async () => {
		const workspace = await createScopedWorkspace();
		made.push(workspace);
		await workspace.kernel.appsReady;
		const { target, calls } = frame();
		const stop = await startInbound(target, workspace, () => {});
		const send = async (id: number, client: unknown) => {
			target.dispatchEvent(
				new CustomEvent(INBOUND_EVENT, {
					detail: {
						id,
						...(client === undefined ? {} : { client }),
						message: {
							jsonrpc: '2.0',
							id,
							method: 'tools/call',
							params: { name: 'project-create', arguments: { name: 'Same' } },
						},
					},
				})
			);
			await until(() => calls.some((call) => call.args.id === id));
			return JSON.stringify(calls.find((call) => call.args.id === id)?.args.message);
		};
		const asked = [await send(1, 'one'), await send(2, 'two'), await send(3, undefined)].map(
			(answer) => /ntf_[a-z0-9]{16}/.exec(answer)?.[0]
		);
		expect(asked).not.toContain(undefined);
		expect(new Set(asked).size).toBe(3);
		expect(await send(4, 'Not One')).toContain('-32600');
		stop();
	});

	it('holds a project for the connection the host names beside the message, and for no other (#5682)', async () => {
		const workspace = await createScopedWorkspace();
		made.push(workspace);
		await workspace.kernel.appsReady;
		const { target, calls } = frame();
		const stop = await startInbound(target, workspace, () => {});
		let id = 0;
		const send = async (connection: string, method: string, params: unknown) => {
			const issued = ++id;
			target.dispatchEvent(
				new CustomEvent(INBOUND_EVENT, {
					detail: {
						id: issued,
						client: 'one',
						connection,
						message: { jsonrpc: '2.0', id: issued, method, params },
					},
				})
			);
			await until(() => calls.some((call) => call.args.id === issued));
			return JSON.stringify(calls.find((call) => call.args.id === issued)?.args.message);
		};
		const [one, two] = ['a'.repeat(22), 'b'.repeat(22)] as const;
		for (const connection of [one, two]) await send(connection, 'initialize', {});
		const set = { name: 'connection-project-set', arguments: { project: 'atlas' } };
		expect(await send(one, 'tools/call', set)).toContain('"slug":"atlas"');
		const get = { name: 'connection-project-get', arguments: {} };
		expect(await send(one, 'tools/call', get)).toContain('"state":"project"');
		expect(await send(two, 'tools/call', get)).toContain('"state":"workspace"');
		stop();
	});

	it('asks again while the host refuses its ready, and says nothing after a failed stage B', async () => {
		const workspace = await createScopedWorkspace();
		made.push(workspace);
		await workspace.kernel.appsReady;
		const calls: Call[] = [];
		let refusals = 2;
		const target = new EventTarget() as EventTarget & { __TAURI_INTERNALS__?: unknown };
		target.__TAURI_INTERNALS__ = {
			async invoke(command: string, args: Record<string, unknown>) {
				calls.push({ command, args });
				return refusals-- > 0 ? false : true;
			},
		};
		await startInbound(
			target as unknown as Window,
			workspace,
			() => {},
			async () => {}
		);
		await until(() => calls.length === 3);
		await new Promise((r) => setTimeout(r, 20));
		expect(calls).toHaveLength(3);
		const { target: other, calls: none } = frame();
		const failed = {
			...workspace,
			kernel: { ...workspace.kernel, lateFailure: { code: 'LATE_UNAVAILABLE', message: 'x' } },
		} as unknown as typeof workspace;
		await startInbound(other, failed, () => {});
		expect(none).toEqual([]);
	});

	it('answers a request whose handling throws, so the client never waits out 60 s', async () => {
		const workspace = await createScopedWorkspace();
		made.push(workspace);
		await workspace.kernel.appsReady;
		const { target, calls } = frame();
		const errors: unknown[] = [];
		const broken = {
			...workspace,
			inboundCommands: () => {
				throw new Error('no commands');
			},
		} as unknown as typeof workspace;
		await startInbound(target, broken, (error) => errors.push(error));
		target.dispatchEvent(
			new CustomEvent(INBOUND_EVENT, {
				detail: { id: 5, message: { jsonrpc: '2.0', id: 'c', method: 'tools/list' } },
			})
		);
		await until(() => calls.length === 2);
		expect(calls[1]).toMatchObject({
			command: 'inbound_reply',
			args: { id: 5, message: { id: 'c', error: { code: -32603 } } },
		});
	});

	it('hears what outside agents do before it takes a call, and shows it only where the host takes them (#5745)', async () => {
		for (const [answer, served] of [
			[true, true],
			// The host's word for no endpoint.
			[null, false],
		] as const) {
			const workspace = await createScopedWorkspace();
			made.push(workspace);
			await workspace.kernel.appsReady;
			const log = agentLogOf(workspace.kernel);
			let shows = false;
			void log.served.then(() => {
				shows = true;
			});
			const calls: string[] = [];
			const fail = (error: unknown) => {
				throw error;
			};
			const invoke = async (command: string) => {
				// An agent may call as soon as the page is ready, so the log listens by then.
				await workspace.kernel.agent.call('scope-get', {}, { agent: 'loam-inbound-claude-code' });
				calls.push(command);
				return answer;
			};
			await startInbound(frame().target, workspace, fail, undefined, invoke);
			await until(() => calls.length === 1 && log.lines.length === 1);
			expect(log.lines).toMatchObject([{ command: 'scope-get', agent: 'Claude Code' }]);
			await new Promise((r) => setTimeout(r, 20));
			expect(shows).toBe(served);
		}
	});

	it('tells the log when an agent connects or calls, and never its connection (#5682)', async () => {
		const workspace = await createScopedWorkspace();
		made.push(workspace);
		await workspace.kernel.appsReady;
		const { target, calls } = frame();
		await startInbound(target, workspace, (error) => {
			throw error;
		});
		await until(() => calls.length === 1);
		const changes: unknown[] = [];
		agentLogOf(workspace.kernel).subscribe((change) => changes.push(change));
		const connection = 'x'.repeat(22);
		const send = async (id: number, method: string, params: unknown) => {
			target.dispatchEvent(
				new CustomEvent(INBOUND_EVENT, {
					detail: {
						id,
						client: 'claude-code',
						connection,
						message: { jsonrpc: '2.0', id, method, params },
					},
				})
			);
			await until(() => calls.some(({ args }) => (args as { id?: number }).id === id));
		};
		const listed = async () =>
			(await workspace.kernel.call<{ connections: unknown[] }>('connection-list')).data
				?.connections;
		await send(1, 'initialize', { protocolVersion: '2025-06-18' });
		await until(() => changes.length === 1);
		expect(await listed()).toMatchObject([{ client: 'claude-code', state: 'workspace' }]);
		await send(2, 'tools/call', {
			name: 'connection-project-set',
			arguments: { project: 'atlas' },
		});
		await until(() => changes.length === 2);
		expect(await listed()).toMatchObject([{ state: 'project', project: { slug: 'atlas' } }]);
		expect(changes).toEqual([{ connections: true }, { connections: true }]);
	});

	it('is ready for agents though the log of what they do never loads (#5745)', async () => {
		const workspace = await createScopedWorkspace();
		made.push(workspace);
		await workspace.kernel.appsReady;
		const stalled = {
			...workspace,
			kernel: { ...workspace.kernel, activity: { subscribe: () => new Promise(() => {}) } },
		} as unknown as typeof workspace;
		const { target, calls } = frame();
		const waited: number[] = [];
		await startInbound(
			target,
			stalled,
			() => {},
			async (ms) => {
				waited.push(ms);
			}
		);
		await until(() => calls.length === 1);
		expect(calls[0]?.args).toEqual({ ready: true });
		expect(waited).toEqual([2_000]);
	});

	it('does nothing where the page has no Tauri IPC', async () => {
		const workspace = await createScopedWorkspace();
		made.push(workspace);
		const { target, calls } = frame(false);
		await startInbound(target, workspace, () => {});
		expect(calls).toEqual([]);
	});

	it('P8-S3: reads /deployment.json from root on a zero-app desktop profile so host.skills === false disables skill emission', async () => {
		const workspace = await createScopedWorkspace();
		made.push(workspace);
		await workspace.kernel.appsReady;
		const { target, calls } = frame();
		(target as unknown as { fetch?: typeof fetch }).fetch = (async (input: RequestInfo | URL) => {
			if (String(input) === '/deployment.json') {
				return new Response(
					JSON.stringify({
						deployment_version: 4,
						generation: 'g-zero',
						workspace: { id: 'personal', name: 'Personal' },
						sandbox_origin: null,
						host: { kind: 'desktop', skills: false },
						apps: [],
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response('', { status: 404 });
		}) as typeof fetch;
		const stop = await startInbound(target, workspace, () => {});
		target.dispatchEvent(
			new CustomEvent(INBOUND_EVENT, {
				detail: { id: 77, message: { jsonrpc: '2.0', id: 77, method: 'skills/list' } },
			})
		);
		await until(() => calls.some((call) => call.args.id === 77));
		expect(calls.find((call) => call.args.id === 77)?.args.message).toMatchObject({
			id: 77,
			error: { code: -32601 },
		});
		stop();
	});
});
