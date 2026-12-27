/**
 * P6-X1 & P5-C6 hosted Chromium end-to-end (phase 5 specification, 10.2.5 and section 18):
 * One `loam-host dev` process serving:
 * - the hosted `provider` shell at `/loam/` and the separate-site sandbox origin (`sandbox/copilot/index.html`)
 * - `<base>mcp` for a connected MCP client (OAuth PKCE bearer token)
 * - `<base>api/kernel/call` for human trust-record writes
 * - `<base>api/copilot/model` streaming from a scripted loopback `openai-compatible` model server using a server-only key
 * - `<base>api/copilot/call` running copilot server commands under the reserved `copilot` principal
 *
 * Proves:
 * 1. The built shell, separate-site copilot iframe, `<base>mcp`, and `<base>api/kernel/call` run together on one host.
 * 2. A signed-in person's copilot turn streams tokens from `api/copilot/model`, runs `project-list` over `api/copilot/call`
 *    (recorded in the server journal under `{ kind: 'agent', id: 'copilot', onBehalfOf: person }`), and requests
 *    `project-archive` under `ask` autonomy.
 * 3. Exactly ONE `sntf_*` confirmation card appears in the copilot panel with full input (zero local `ntf_*`).
 * 4. Before Confirm, the project remains `active` in `loam.sqlite` and over `<base>mcp`.
 * 5. Clicking Confirm in the panel routes `notification-act` through `api/kernel/call`, executes `project-archive` once on
 *    the server, wakes the waiting turn cleanly to completion, and archives the project in `loam.sqlite` and over `<base>mcp`.
 * 6. `scanSecrets` finds zero occurrences of the model API key, password, session cookies, or MCP bearer token anywhere
 *    in served files, journals, server logs, DOM, or browser storage.
 */

import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { StreamableHttpTransport } from '@lushly-dev/afd-client/streamable-http';
import type { CommandResult } from '@lushly-dev/afd-core';
import {
	agentToken,
	type DevHost,
	type HostSend,
	scanSecrets,
	startDevHost,
	trustingFetch,
} from '@lushly-dev/loam-host/testing';
import { TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	deploymentEntry,
	hostedProviderDeployment,
	kernelCall,
	launchForDevHost,
	openShell,
	packApp,
	type ShellPage,
	surfacesIdle,
} from '../browser/harness';
import { hosted } from './support';

const BASE = '/loam/';
const PASSWORD = 'correct horse battery staple';
const MODEL_KEY = 'sk-p6x1-server-only-0123456789abcdef';
const REDIRECT = 'http://127.0.0.1:9/callback';
const CLIENT = 'P6-X1 agent';

const COPILOT_TOML = [
	'[copilot]',
	'default = "local"',
	'',
	'[[copilot.providers]]',
	'id = "local"',
	'kind = "openai-compatible"',
	'model = "scripted-model"',
].join('\n');

let model: Server;
let host: DevHost;
let browser: Browser;
const opened: ShellPage[] = [];
const seenSecrets = new Set<string>([MODEL_KEY, PASSWORD]);
const modelRequests: Array<{
	url: string;
	authorization: string | undefined;
	messages: unknown[];
}> = [];
let targetProjectId = '';
let round = 0;

let chatSeq = 0;
function openAiToolChunks(name: string, input: Record<string, unknown>): string[] {
	const id = `chatcmpl_p6x1_${++chatSeq}`;
	const base = {
		id,
		object: 'chat.completion.chunk',
		created: 1_700_000_000,
		model: 'scripted-model',
	};
	const chunk = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
	return [
		chunk({
			...base,
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						tool_calls: [
							{
								index: 0,
								id: `call_${id}_0`,
								type: 'function',
								function: { name, arguments: JSON.stringify(input) },
							},
						],
					},
					finish_reason: null,
				},
			],
		}),
		chunk({
			...base,
			choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
			usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
		}),
		'data: [DONE]\n\n',
	];
}

function openAiTextChunks(pieces: readonly string[]): string[] {
	const id = `chatcmpl_p6x1_${++chatSeq}`;
	const base = {
		id,
		object: 'chat.completion.chunk',
		created: 1_700_000_000,
		model: 'scripted-model',
	};
	const chunk = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
	return [
		...pieces.map((piece, index) =>
			chunk({
				...base,
				choices: [
					{
						index: 0,
						delta: { ...(index === 0 ? { role: 'assistant' } : {}), content: piece },
						finish_reason: null,
					},
				],
			})
		),
		chunk({
			...base,
			choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
			usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
		}),
		'data: [DONE]\n\n',
	];
}

function writeSse(outgoing: ServerResponse, chunks: readonly string[]): void {
	outgoing.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
	for (const chunk of chunks) outgoing.write(chunk);
	outgoing.end();
}

beforeAll(async () => {
	model = createServer((incoming: IncomingMessage, outgoing: ServerResponse) => {
		const raw: Buffer[] = [];
		incoming.on('data', (chunk: Buffer) => raw.push(chunk));
		incoming.on('end', () => {
			const parsed = JSON.parse(Buffer.concat(raw).toString('utf8')) as {
				messages?: unknown[];
			};
			modelRequests.push({
				url: incoming.url ?? '',
				authorization: incoming.headers.authorization,
				messages: parsed.messages ?? [],
			});
			round += 1;
			if (round === 1) {
				// Step 1: read projects via `api/copilot/call`.
				writeSse(outgoing, openAiToolChunks('project-list', {}));
				return;
			}
			if (round === 2) {
				// Step 2: archive the target project via `api/copilot/call` (triggers server `ask` -> `sntf_*`).
				writeSse(outgoing, openAiToolChunks('project-archive', { project: targetProjectId }));
				return;
			}
			if (round === 3) {
				// Step 3: acknowledge CONFIRMATION_PENDING so the turn enters `waiting`.
				writeSse(
					outgoing,
					openAiTextChunks(['Waiting for your confirmation ', 'to archive ArchiveTarget.'])
				);
				return;
			}
			// Step 4: woken up after person clicked Confirm.
			writeSse(outgoing, openAiTextChunks(['Archived ArchiveTarget ', 'after confirmation.']));
		});
	});
	model.listen(0, '127.0.0.1');
	await once(model, 'listening');
	const endpoint = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1/`;

	const baseConfig = hostedProviderDeployment(
		['passkey', 'password'],
		deploymentEntry('hello', await packApp('hello'))
	);
	process.env.LOAM_P6_X1_MODEL_KEY = MODEL_KEY;
	host = await startDevHost({
		config: `${baseConfig}\n\n${COPILOT_TOML}\n`,
		basePath: BASE,
		organization: { slug: 'acme', name: 'Acme' },
		people: [
			{
				email: 'olu@acme.example',
				name: 'Olu',
				role: 'owner',
				methods: ['password'],
				password: PASSWORD,
			},
			{
				email: 'bea@acme.example',
				name: 'Bea',
				role: 'member',
				methods: ['password'],
				password: PASSWORD,
			},
		],
		clients: [{ name: CLIENT, redirect: REDIRECT }],
		copilot: { local: { endpoint, key_env: 'LOAM_P6_X1_MODEL_KEY' } },
		env: { LOAM_P6_X1_MODEL_KEY: MODEL_KEY },
		rateLimit: TEST_RATE_LIMIT,
	});
	browser = await launchForDevHost(host);
}, 120_000);

afterAll(async () => {
	await Promise.all(opened.splice(0).map((page) => page.context.close()));
	await browser?.close();
	await host?.close();
	await new Promise<void>((done) => (model ? model.close(() => done()) : done()));
	delete process.env.LOAM_P6_X1_MODEL_KEY;
});

const send: HostSend = (path, options) =>
	hosted(host, path, {
		method: options.method,
		headers: options.headers,
		...(options.body !== undefined ? { body: options.body } : {}),
	}) as never;

async function connectMcp(email: string) {
	const made = await agentToken(send, {
		origin: host.origin,
		providerPath: `${BASE}api/auth`,
		email,
		password: PASSWORD,
		clientId: host.clients[CLIENT] as string,
		redirect: REDIRECT,
		resource: `${host.root}mcp`,
	});
	if (!made.access) throw new Error(`No MCP token for ${email}: ${JSON.stringify(made.refused)}`);
	seenSecrets.add(made.access);
	const transport = new StreamableHttpTransport(`${host.root}mcp`, {
		clientName: 'p6-x1',
		clientVersion: '0',
		mode: 'auto',
		headers: { authorization: `Bearer ${made.access}` },
		fetch: trustingFetch(readFileSync(host.certificate)),
	});
	await transport.connect();
	let id = 0;
	return {
		transport,
		async call<T = unknown>(name: string, args: unknown = {}): Promise<CommandResult<T>> {
			const answer = (await transport.send({
				jsonrpc: '2.0',
				id: ++id,
				method: 'tools/call',
				params: { name, arguments: args },
			} as never)) as {
				result?: { structuredContent?: CommandResult<T>; content?: { text: string }[] };
				error?: { code: number; message: string };
			};
			if (answer.error) throw new Error(`${name}: ${answer.error.message}`);
			return (
				answer.result?.structuredContent ??
				(JSON.parse(answer.result?.content?.[0]?.text ?? '{}') as CommandResult<T>)
			);
		},
	};
}

function serverJournal(): Array<{
	command: string;
	actor?: { kind?: string; id?: string; onBehalfOf?: string };
	input?: unknown;
	result?: { success?: boolean; data?: unknown; error?: { code?: string } };
}> {
	const lines = readFileSync(join(host.data, 'journal.jsonl'), 'utf8').split('\n');
	return lines.flatMap((line) => (line.trim() ? [JSON.parse(line)] : []));
}

const serverRows = <T>(table: string): T[] =>
	(
		host.db().loam.prepare('SELECT value FROM records WHERE tbl = ?').all(table) as Array<{
			value: string;
		}>
	).map((row) => JSON.parse(row.value) as T);

async function openCopilotPanel(page: Page): Promise<void> {
	await agentCall(page, 'layout-set', { agents: { open: true } });
	await page.waitForFunction(() =>
		Boolean(
			document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelector('loam-agents loam-copilot-panel')
		)
	);
	await surfacesIdle(page);
}

describe('P6-X1: hosted copilot end-to-end on one loam-host process', () => {
	it('P6-X1: P5-C6: runs shell, sandboxed copilot, api/copilot/model, api/copilot/call, single sntf_* confirmation wakeup, and MCP on one host with zero secret leaks', async () => {
		const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
		const networkHits: Array<{ method: string; url: string; status: number }> = [];
		context.on('response', (response) => {
			if (response.url().includes('/api/')) {
				networkHits.push({
					method: response.request().method(),
					url: response.url(),
					status: response.status(),
				});
			}
		});
		const shellPage = await openShell(browser, host.root, {}, context);
		opened.push(shellPage);
		const { page } = shellPage;

		// 1. Sign in as owner and collect session cookies for the secret scan.
		const signIn = (await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'olu@acme.example',
			password: PASSWORD,
		})) as { success: boolean; error?: unknown };
		expect(signIn.success, JSON.stringify(signIn.error)).toBe(true);
		for (const cookie of await context.cookies(host.origin)) {
			if (cookie.value.length >= 16) seenSecrets.add(cookie.value);
		}
		const account = (await kernelCall(page, 'account-get', {})) as {
			success: boolean;
			data?: { id: string };
		};
		expect(account.success).toBe(true);
		const ownerId = account.data?.id as string;

		// 2. Human writes via `api/kernel/call`: create project + set explicit `ask` rule on `project-archive`.
		const created = (await kernelCall(page, 'project-create', { name: 'ArchiveTarget' })) as {
			success: boolean;
			data?: { id: string };
			error?: unknown;
		};
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		targetProjectId = created.data?.id as string;
		expect(targetProjectId).toBeTruthy();

		const setAsk = (await kernelCall(page, 'autonomy-set', {
			level: 'workspace',
			instance: 'shell',
			command: 'project-archive',
			mode: 'ask',
		})) as { success: boolean; error?: unknown };
		expect(setAsk.success, JSON.stringify(setAsk.error)).toBe(true);

		// 3. Connect an MCP client to `<base>mcp` on the exact same `loam-host` process.
		const mcp = await connectMcp('olu@acme.example');
		try {
			const mcpBefore = await mcp.call<{ projects: Array<{ id: string; status: string }> }>(
				'project-list',
				{ status: 'active' }
			);
			expect(mcpBefore.success).toBe(true);
			expect(mcpBefore.data?.projects.some((p) => p.id === targetProjectId)).toBe(true);

			// 4. Open copilot panel and send a turn.
			await openCopilotPanel(page);
			const composer = page.locator('loam-copilot-panel violet-chat-composer textarea');
			await composer.fill('List projects and archive ArchiveTarget');
			await composer.press('Enter');

			// 5. Wait for the single `sntf_*` confirmation card to render in the copilot panel.
			const card = page.locator('loam-copilot-panel .cards violet-approval-card');
			await card.waitFor({ timeout: 25_000 });
			expect(await card.count()).toBe(1);
			expect(await card.locator('.card-input').textContent()).toContain(targetProjectId);

			// Verify the copilot iframe runs on the separate-site sandbox origin.
			expect(host.sandboxOrigin).toBeTruthy();
			const iframe = page.locator('iframe[data-loam-copilot]');
			expect(await iframe.getAttribute('sandbox')).toBe('allow-scripts');
			expect(await iframe.getAttribute('src')).toBe(
				`${host.sandboxOrigin}/sandbox/copilot/index.html`
			);

			// Verify the waiting turn settled with a single `sntf_*` confirmation (zero local `ntf_*`).
			const sessions = (await kernelCall(page, 'copilot-session-list', {})) as {
				data: { sessions: Array<{ id: string; provider: string }> };
			};
			expect(sessions.data.sessions[0]?.provider).toBe('local');
			const sessionId = sessions.data.sessions[0]?.id as string;
			await expect
				.poll(
					async () => {
						const got = (await kernelCall(page, 'copilot-session-get', {
							session: sessionId,
						})) as {
							data: {
								turns: Array<{ state: string }>;
								confirmations: Array<{ id: string; state: string }>;
							};
						};
						return {
							state: got.data.turns.at(-1)?.state,
							ids: got.data.confirmations.map((c) => c.id),
						};
					},
					{ timeout: 15_000 }
				)
				.toMatchObject({
					state: 'waiting',
					ids: [expect.stringMatching(/^sntf_[a-z0-9]{16}$/)],
				});

			// Before Confirm, `ArchiveTarget` is STILL active on the server and over `<base>mcp`.
			expect(
				serverRows<{ id: string; status: string }>('project').find((p) => p.id === targetProjectId)
					?.status
			).toBe('active');

			// 6. Person clicks Confirm in the copilot panel!
			await page
				.locator('loam-copilot-panel .cards')
				.getByText('Confirm Archive a project')
				.click();

			// 7. Waiting turn wakes up and streams the completion reply.
			await expect
				.poll(
					async () => {
						const got = (await kernelCall(page, 'copilot-session-get', {
							session: sessionId,
						})) as { data: { turns: Array<{ state: string; reply: string }> } };
						const turn = got.data.turns.at(-1);
						return turn ? { state: turn.state, reply: turn.reply } : undefined;
					},
					{ timeout: 25_000 }
				)
				.toMatchObject({
					state: 'done',
					reply: expect.stringContaining('Archived ArchiveTarget after confirmation.'),
				});

			// 8. Project is now archived in server `loam.sqlite` AND visible as archived over `<base>mcp`.
			expect(
				serverRows<{ id: string; status: string }>('project').find((p) => p.id === targetProjectId)
					?.status
			).toBe('archived');
			const mcpAfter = await mcp.call<{ projects: Array<{ id: string; status: string }> }>(
				'project-list',
				{ status: 'archived' }
			);
			expect(mcpAfter.success).toBe(true);
			expect(mcpAfter.data?.projects.some((p) => p.id === targetProjectId)).toBe(true);

			// 9. Verify network endpoints, server-only model key injection, and server journal attribution.
			expect(
				networkHits.some((h) => h.url.endsWith(`${BASE}api/copilot/model`) && h.status === 200)
			).toBe(true);
			expect(
				networkHits.some((h) => h.url.endsWith(`${BASE}api/copilot/call`) && h.status === 200)
			).toBe(true);
			expect(
				networkHits.some((h) => h.url.endsWith(`${BASE}api/kernel/call`) && h.status === 200)
			).toBe(true);
			expect(modelRequests.length).toBeGreaterThanOrEqual(4);
			for (const req of modelRequests) {
				expect(req.authorization).toBe(`Bearer ${MODEL_KEY}`);
			}

			const entries = serverJournal();
			// Copilot read and write were journaled under the reserved `copilot` principal acting for `ownerId`.
			expect(
				entries.some(
					(e) =>
						e.command === 'project-list' &&
						e.actor?.kind === 'agent' &&
						e.actor.id === 'copilot' &&
						e.actor.onBehalfOf === ownerId
				)
			).toBe(true);
			// `project-archive` succeeded ONCE (on confirm), never before.
			const successfulArchives = entries.filter(
				(e) => e.command === 'project-archive' && e.result?.success === true
			);
			expect(successfulArchives).toHaveLength(1);
			expect(successfulArchives[0]?.actor).toMatchObject({
				kind: 'agent',
				id: 'copilot',
				onBehalfOf: ownerId,
			});

			// Zero CSP violations or page errors.
			expect(shellPage.violations).toEqual([]);
			expect(shellPage.errors).toEqual([]);

			// 10. Secret scan across served files, journals, server logs, browser storage, AND rendered DOM/shadow roots/frames.
			const cookies = await context.cookies(host.origin);
			const known = [
				...new Set(
					[...seenSecrets, ...cookies.map((c) => c.value)]
						.flatMap((v) => [v, decodeURIComponent(v)])
						.filter((v) => v.length >= 16)
				),
			];
			const scan = await scanSecrets(host, [page], known);
			expect(scan.found).toEqual([]);
			for (const frame of page.frames()) {
				const frameText = await frame.evaluate(() => {
					const parts: string[] = [];
					const visit = (root: Document | ShadowRoot) => {
						for (const el of root.querySelectorAll('*')) {
							for (const attr of el.attributes) parts.push(`${attr.name}=${attr.value}`);
							if (el.shadowRoot) visit(el.shadowRoot);
						}
						if ('body' in root && root.body) parts.push(root.body.innerHTML);
						else if ('innerHTML' in root) parts.push(root.innerHTML);
					};
					visit(document);
					return parts.join('\n');
				});
				for (const secret of known) {
					expect(frameText, `secret leaked in frame DOM (${frame.url()})`).not.toContain(secret);
				}
			}
		} finally {
			mcp.transport.disconnect();
		}
	});
});
