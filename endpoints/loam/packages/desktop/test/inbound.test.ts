/**
 * P6-D6 (phase 6 specification, 10.8 and 19): the desktop's inbound MCP endpoint against the running app. `tools/list`
 * is `DESKTOP_MCP_COMMANDS` the kernel registers, the two connection commands and AFD's meta-tools; `document-open` and the human and owner commands
 * are not listed and their calls are refused; `project-create` is journaled under `loam-inbound` and seen by the shell,
 * and with `access` is `HUMAN_REQUIRED`; a call the person must confirm answers `CONFIRMATION_PENDING`, runs only once
 * confirmed, and `confirmation-get` reads it; every HTTP check answers before anything is forwarded; `503` through a
 * reload; `inbound_reply` with an id never issued does nothing; the token is in no DOM, store, journal or log;
 * `inbound.json` is owner-only and gone after exit, and then nothing listens. The switch is `inbound-switch.test.ts`'s.
 *
 * The rules a running app cannot drive on demand are the Rust units' (`src/inbound.rs`, `src/connection.rs`), titled
 * `p6_d6_`: a reply over 4 MiB and none within 60 s answer `504`, and a request waiting through a reload answers `503`,
 * each with a fake webview; `inbound_reply` from the proxy frame or a view is refused by `from_shell` in
 * `tests/origin.rs`, beside P6-D4's frame barriers, which hold for every command.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DESKTOP_MCP_COMMANDS } from '@lushly-dev/loam-kernel/inbound';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	type Desktop,
	desktopDeployment,
	LOAM,
	openDesktop,
	packApp,
	pageText,
	reloadLeaving,
	reloadPage,
	storedText,
	untilPageLeft,
} from './harness';
import {
	assertWindowsOwnerOnlyDacl,
	type Connection,
	call,
	connectionFile,
	modeOf,
	quit,
	readConnection,
	rpc,
	send,
	tool,
	untilConnection,
	untilReady,
} from './inbound';

const META_TOOLS = ['afd-call', 'afd-batch', 'afd-pipe', 'afd-discover', 'afd-detail'];
/** The dispatcher's own: the project a connection works in. */
const CONNECTION_COMMANDS = ['connection-project-get', 'connection-project-set'];

describe('P6-D6: inbound MCP', () => {
	let desktop: Desktop;
	let connection: Connection;
	beforeAll(async () => {
		desktop = await openDesktop();
		connection = await untilConnection(desktop.data);
		await untilReady(connection);
	}, 180_000);
	afterAll(async () => {
		await desktop?.close();
	});
	it('P6-D6: inbound.json is owner-only, names 127.0.0.1 and this run, and leaves no temporary file', () => {
		expect(connection.url).toBe(`http://127.0.0.1:${connection.port}/mcp`);
		expect(connection.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(connection.pid).toBeGreaterThan(0);
		const mode = modeOf(desktop.data);
		if (mode !== undefined) expect(mode).toBe(0o600);
		else if (process.platform === 'win32') assertWindowsOwnerOnlyDacl(desktop.data);
		expect(readdirSync(desktop.data).filter((name) => name.startsWith('inbound.json'))).toEqual([
			'inbound.json',
		]);
	});

	it('P6-D6: tools/list is DESKTOP_MCP_COMMANDS, the two connection commands and the meta-tools; document-open and the human commands are refused', async () => {
		const listed = await call(connection, rpc('tools/list'));
		expect(listed.status).toBe(200);
		const names = (JSON.parse(listed.body).result.tools as Array<{ name: string }>).map(
			(entry) => entry.name
		);
		const served = new Set<string>([
			...DESKTOP_MCP_COMMANDS,
			...CONNECTION_COMMANDS,
			...META_TOOLS,
		]);
		expect(names.filter((name) => !served.has(name))).toEqual([]);
		for (const name of [
			'project-create',
			'project-list',
			'document-list',
			'confirmation-get',
			...CONNECTION_COMMANDS,
			...META_TOOLS,
		])
			expect(names, name).toContain(name);
		for (const [name, args] of [
			['document-open', { document: 'x' }],
			['member-invite', { email: 'someone@example.com' }],
			['notification-act', { notification: 'x', answer: 'confirm' }],
			['autonomy-set', { level: 'workspace', mode: 'act' }],
			['afd-call', { command: 'document-open', input: { document: 'x' } }],
		] as const) {
			expect(names).not.toContain(name === 'afd-call' ? 'document-open' : name);
			const refused = await tool(connection, name, args);
			expect(refused.isError, name).toBe(true);
		}
	});

	it('P6-D6: a call the person must confirm answers CONFIRMATION_PENDING, which confirmation-get reads, and runs once confirmed', async () => {
		// The workspace's default asks an agent first (phase 5's 6.1).
		const asked = await tool(connection, 'project-create', { name: 'Asked first' });
		expect(asked.result.error?.code).toBe('CONFIRMATION_PENDING');
		const { notification } = (asked.result.error?.details ?? {}) as { notification: string };
		expect((await desktop.call('project-get', { project: 'asked-first' })).success).toBe(false);
		const read = await tool(connection, 'confirmation-get', { notification });
		expect(read.result).toMatchObject({ success: true, data: { state: 'pending' } });
		const confirmed = await desktop.call('notification-act', { notification, answer: 'confirm' });
		expect(confirmed.success).toBe(true);
		expect((await desktop.call('project-get', { project: 'asked-first' })).success).toBe(true);
	});

	/** The session `initialize` answers a client called `name` with. */
	const begin = async (name: string) =>
		(
			await call(
				connection,
				rpc('initialize', {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name, version: '1' },
				})
			)
		).headers['mcp-session-id'] as string;

	it('P6-D6: a client is its name: its session keeps its confirmations its own, and one never issued is 404', async () => {
		const one = await begin('Client One');
		const two = await begin('client-two');
		expect(one).toMatch(/^[\w-]{22}\.client-one$/);
		expect(two).toMatch(/^[\w-]{22}\.client-two$/);
		const ask = async (session: string) => {
			const answer = await tool(
				connection,
				'project-create',
				{ name: 'Two ask' },
				undefined,
				session
			);
			expect(answer.result.error?.code).toBe('CONFIRMATION_PENDING');
			return (answer.result.error?.details as { notification: string } | undefined)?.notification;
		};
		const asked = await ask(one);
		expect(await ask(two)).not.toBe(asked);
		const read = async (session?: string) =>
			(await tool(connection, 'confirmation-get', { notification: asked }, undefined, session))
				.result.success;
		expect([await read(one), await read(two), await read()]).toEqual([true, false, false]);
		// Connecting again is the same client.
		expect(await read(await begin('Client One'))).toBe(true);
		expect((await call(connection, rpc('ping'), { 'Mcp-Session-Id': 'Not One' })).status).toBe(404);
	});

	it('P6-D6: project-create runs as loam-inbound or the named client, journaled and seen by the shell; with access it is HUMAN_REQUIRED', async () => {
		expect((await desktop.call('autonomy-set', { level: 'workspace', mode: 'act' })).success).toBe(
			true
		);
		const created = await tool(connection, 'project-create', { name: 'Inbound' });
		expect(created.result.success).toBe(true);
		expect((await desktop.call('project-get', { project: 'inbound' })).success).toBe(true);
		for (const client of ['client-one', 'client-two'])
			expect(
				(await tool(connection, 'project-create', { name: `By ${client}` }, undefined, client))
					.result.success
			).toBe(true);
		const stored = JSON.parse(await storedText(desktop.browser)) as Array<{
			name?: string;
			rows?: Array<{ command?: string; actor?: { kind?: string; id?: string }; input?: unknown }>;
		}>;
		const entries = stored.flatMap((each) => each.rows ?? []);
		for (const [actor, name] of [
			['loam-inbound', 'Inbound'],
			['loam-inbound-client-one', 'By client-one'],
			['loam-inbound-client-two', 'By client-two'],
		] as const)
			expect(
				entries.some(
					(entry) =>
						entry.command === 'project-create' &&
						entry.actor?.kind === 'agent' &&
						entry.actor?.id === actor &&
						JSON.stringify(entry.input).includes(name)
				),
				actor
			).toBe(true);
		const restricted = await tool(connection, 'project-create', {
			name: 'Vault',
			access: { mode: 'restricted', members: ['mock-user-someone@example.com'] },
		});
		expect(restricted.result.error?.code).toBe('HUMAN_REQUIRED');
	});

	it('P6-D6: every check answers before anything is forwarded', async () => {
		// Agents act, so a body that got through would make the project.
		expect((await desktop.call('autonomy-set', { level: 'workspace', mode: 'act' })).success).toBe(
			true
		);
		const create = (name: string, params: Record<string, unknown> = {}) =>
			JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: { name: 'project-create', arguments: { name }, ...params },
			});
		const bearer = `Bearer ${connection.token}`;
		const statuses: Record<string, number> = {
			'no token': (await send(connection, { body: create('Refused one') })).status,
			'a wrong token': (
				await send(connection, {
					headers: { Authorization: 'Bearer nope' },
					body: create('Refused two'),
				})
			).status,
			'another Host': (
				await send(connection, {
					headers: { Authorization: bearer, Host: 'example.com' },
					body: create('Refused three'),
				})
			).status,
			'an Origin': (
				await send(connection, {
					headers: { Authorization: bearer, Origin: 'https://example.com' },
					body: create('Refused four'),
				})
			).status,
			'the null Origin': (
				await send(connection, {
					headers: { Authorization: bearer, Origin: 'null' },
					body: create('Refused five'),
				})
			).status,
			GET: (await send(connection, { method: 'GET', headers: { Authorization: bearer } })).status,
			DELETE: (await send(connection, { method: 'DELETE', headers: { Authorization: bearer } }))
				.status,
			'a batch': (await call(connection, `[${create('Refused six')}]`)).status,
			'over 1 MiB': (
				await call(connection, create('Refused seven', { pad: 'x'.repeat(1024 * 1024) }))
			).status,
		};
		expect(statuses).toEqual({
			'no token': 401,
			'a wrong token': 401,
			'another Host': 421,
			'an Origin': 403,
			'the null Origin': 403,
			GET: 405,
			DELETE: 405,
			'a batch': 400,
			'over 1 MiB': 413,
		});
		const listed = await desktop.call('project-list');
		expect(JSON.stringify(listed.data)).not.toMatch(/Refused/);
		// `localhost:<port>` is the endpoint's own name too; a notification is accepted with no body.
		expect(
			(await call(connection, rpc('ping'), { Host: `localhost:${connection.port}` })).status
		).toBe(200);
		const accepted = await call(
			connection,
			JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
		);
		expect([accepted.status, accepted.body]).toEqual([202, '']);
	});

	it('P6-D6: inbound_reply with an id never issued, or already answered, does nothing', async () => {
		const answered = await desktop.browser.execute(async () => {
			const internals = (
				window as unknown as {
					__TAURI_INTERNALS__: { invoke(command: string, args: unknown): Promise<unknown> };
				}
			).__TAURI_INTERNALS__;
			const out: string[] = [];
			for (const args of [
				{ id: 987_654, message: { jsonrpc: '2.0', id: 1, result: 'forged' } },
				{ id: 1, message: { jsonrpc: '2.0', id: 1, result: 'late' } },
			]) {
				try {
					out.push(JSON.stringify(await internals.invoke('inbound_reply', args)));
				} catch (error) {
					out.push(String(error));
				}
			}
			return out;
		});
		// Nothing reached a waiting request, and the command says so (`src-tauri/tests/inbound_reply.rs` pins it).
		expect(answered).toEqual(['false', 'false']);
		const pinged = await call(connection, rpc('ping'));
		expect(pinged.status).toBe(200);
		expect(JSON.parse(pinged.body).result).toEqual({});
	});

	it('P6-D6: a request during a reload is 503, and the endpoint answers again once the new page is ready', async () => {
		// The poller runs before the reload is asked for, so the window from the load's start to the new page's `ready`
		// (its boot and stage B) is polled from its first moment. The Rust units prove the same with a held request.
		const statuses: number[] = [];
		let reloaded = false;
		const polling = (async () => {
			const until = Date.now() + 30_000;
			while (Date.now() < until) {
				const answer = await call(connection, rpc('ping'));
				statuses.push(answer.status);
				if (answer.status === 503) return;
				if (!reloaded) await new Promise((resolve) => setTimeout(resolve, 1));
			}
		})();
		await reloadLeaving(desktop.browser, 50);
		reloaded = true;
		await polling;
		await untilPageLeft(desktop.browser);
		await desktop.ready();
		await untilReady(connection);
		process.stderr.write(`P6-D6 reload on ${process.platform}: ${statuses.join(',')}\n`);
		// Every answer was the old page's `200` or the reload's `503`: none hung, none `504`.
		expect(statuses.every((status) => status === 200 || status === 503)).toBe(true);
		expect(statuses.at(-1)).toBe(503);
		// The token survived the reload: it is the run's.
		expect(readConnection(desktop.data)?.token).toBe(connection.token);
	});

	it('P6-D6: a client that never sends _meta says once which project it works in, and again after a reload', async () => {
		const made = await desktop.call('project-create', { name: 'Outside work' });
		const project = (made.data as { id: string }).id;
		const one = await begin('One tool');
		const two = await begin('One tool');
		const run = async (session: string, name: string, args: Record<string, unknown> = {}) =>
			(await tool(connection, name, args, undefined, session)).result;
		const get = async (session: string) => (await run(session, 'connection-project-get')).data;
		const choose = () => run(one, 'connection-project-set', { project: 'outside-work' });
		const held = { state: 'project', project: { id: project, slug: 'outside-work' } };
		/** Where the person reads that this test's two work, the newest first. */
		const seen = async () =>
			(
				(await desktop.call('connection-list')).data as {
					connections: Array<{ client: string; number: number; state: string }>;
				}
			).connections
				.filter(({ client }) => client === 'one-tool')
				.map(({ number, state }) => `${number}: ${state}`);
		expect((await choose()).data).toEqual(held);
		// Two connections with one name each hold their own.
		expect([await get(one), await get(two)]).toEqual([held, { state: 'workspace', project: null }]);
		expect(await seen()).toEqual(['2: workspace', '1: project']);
		expect((await run(one, 'document-list')).success).toBe(true);
		// A project that is not there leaves none chosen, never the last one.
		const missing = await run(one, 'connection-project-set', { project: 'nowhere' });
		expect(missing.success).toBe(false);
		expect(await get(one)).toEqual({ state: 'unset', project: null });
		expect(await seen()).toEqual(['2: workspace', '1: unset']);
		expect((await choose()).data).toEqual(held);
		// The new page knows no connection, and refuses rather than going on in the workspace.
		await reloadPage(desktop);
		await untilReady(connection);
		expect(await seen()).toEqual([]);
		for (const session of [one, two]) {
			const refused = await run(session, 'document-list');
			expect(refused.error?.code).toBe('HOST_LOAM_CONNECTION_PROJECT_UNSET');
			expect((await run(session, 'project-list')).success).toBe(true);
		}
		// Each is listed again once it calls.
		expect(await seen()).toEqual(['2: unset', '1: unset']);
		expect((await choose()).data).toEqual(held);
		expect((await run(one, 'document-list')).success).toBe(true);
		const text = await storedText(desktop.browser);
		const ran = (
			JSON.parse(text) as Array<{
				rows?: Array<{
					command?: string;
					actor?: { id?: string };
					context?: { scope?: { project?: string } };
				}>;
			}>
		)
			.flatMap((each) => each.rows ?? [])
			.filter(
				({ command, actor }) => command === 'document-list' && actor?.id === 'loam-inbound-one-tool'
			);
		// Both that ran did so in the project; the two refused after the reload are not there.
		expect(ran.map(({ context }) => context?.scope?.project)).toEqual([project, project]);
		// Its id is in no DOM, store, journal entry or log.
		const [id] = one.split('.') as [string];
		expect(await pageText(desktop.browser)).not.toContain(id);
		expect(text).not.toContain(id);
		expect(desktop.stderr.lines.join('\n')).not.toContain(id);
	});

	it('P6-D6: the token is in no DOM, store, journal entry or log', async () => {
		expect(await pageText(desktop.browser)).not.toContain(connection.token);
		expect(await storedText(desktop.browser)).not.toContain(connection.token);
		expect(desktop.stderr.lines.join('\n')).not.toContain(connection.token);
	});

	it('P6-D6: once the app exits nothing listens and inbound.json is gone', async () => {
		await quit(desktop, connection.pid);
		expect(existsSync(connectionFile(desktop.data))).toBe(false);
		expect((await call(connection, rpc('ping'))).status).toBe(0);
	});
});

describe('P8-S3: desktop inbound emitted skills with a deployed app', () => {
	let desktop: Desktop;
	let connection: Connection;
	beforeAll(async () => {
		const hello = await packApp(join(LOAM, 'apps/hello'), 'manifests/native.toml');
		desktop = await openDesktop({
			deployment: desktopDeployment([
				'[apps.hello]',
				'app = "hello"',
				`package = ${JSON.stringify(hello)}`,
				'config = { default_name = "friend" }',
			]),
		});
		connection = await untilConnection(desktop.data);
		await untilReady(connection);
	}, 180_000);
	afterAll(async () => {
		await desktop?.close();
	});

	it('P8-S3: emits use-loam and deployed hello/hello-guide over loopback MCP while server/discover stays -32601', async () => {
		expect(existsSync(join(desktop.data, 'site/apps/hello/skills-index.json'))).toBe(true);

		const init = await call(
			connection,
			rpc('initialize', {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'p8-skills', version: '1' },
			})
		);
		expect(init.status).toBe(200);
		expect(JSON.parse(init.body).result.capabilities).toEqual({
			tools: {},
			resources: {},
			experimental: { 'io.modelcontextprotocol/skills': {} },
		});

		const discover = await call(connection, rpc('server/discover'));
		expect(JSON.parse(discover.body).error?.code).toBe(-32601);

		const listed = await call(connection, rpc('skills/list'));
		expect(listed.status).toBe(200);
		const skills = JSON.parse(listed.body).result.skills as Array<{ uri: string }>;
		expect(skills.map((s) => s.uri)).toEqual([
			'skill://use-loam/SKILL.md',
			'skill://hello/hello-guide/SKILL.md',
		]);

		const gotShell = await call(
			connection,
			rpc('skills/get', { uri: 'skill://use-loam/SKILL.md' })
		);
		expect(gotShell.status).toBe(200);
		expect(JSON.parse(gotShell.body).result.skill.frontmatter.name).toBe('use-loam');

		const gotApp = await call(
			connection,
			rpc('skills/get', { uri: 'skill://hello/hello-guide/SKILL.md' })
		);
		expect(gotApp.status).toBe(200);
		expect(JSON.parse(gotApp.body).result.skill.frontmatter.name).toBe('hello-guide');

		const resources = await call(connection, rpc('resources/list'));
		const list = JSON.parse(resources.body).result.resources as Array<{
			uri: string;
			_meta?: { 'dev.afd/digest'?: string };
		}>;
		const useLoamRes = list.find((r) => r.uri === 'skill://use-loam/SKILL.md');
		const helloRes = list.find((r) => r.uri === 'skill://hello/hello-guide/SKILL.md');
		expect(useLoamRes?._meta?.['dev.afd/digest']).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(helloRes?._meta?.['dev.afd/digest']).toMatch(/^sha256:[0-9a-f]{64}$/);

		const readShell = await call(
			connection,
			rpc('resources/read', { uri: 'skill://use-loam/SKILL.md' })
		);
		expect(readShell.status).toBe(200);
		expect(JSON.parse(readShell.body).result.contents[0].text).toContain('dev.loam/scope');

		const readApp = await call(
			connection,
			rpc('resources/read', { uri: 'skill://hello/hello-guide/SKILL.md' })
		);
		expect(readApp.status).toBe(200);
		expect(JSON.parse(readApp.body).result.contents[0].text).toContain('# Hello guide');
	});
});
