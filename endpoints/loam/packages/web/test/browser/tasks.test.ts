/**
 * Mail step F8e — T-U1 in Chromium (`endpoints/loam/plugins/mail/docs/tasks/spec.md` §9.1, §11, §12.3):
 *
 * - Run as a task in the palette on a command that can be one (`optional` gets both inline and
 *   Run as a task; `required` gets ONLY Run as a task) and NOT on one that cannot (`mail-status`).
 * - Choosing Run as a task opens the command's own form (`Run as a task` confirm button) and
 *   dispatches `task-start`.
 * - Top bar indicator shows the running task count (`Tasks N`) while running and opens the panel.
 * - Panel (`loam-task-panel`) lists tasks newest first with app title, command title, starter,
 *   plain-text `statusMessage`, elapsed time, state badge, and Cancel while running.
 * - A `statusMessage` holding HTML/script markup (`<img src=x onerror=...><b>bold</b>`) renders
 *   strictly as plain text with zero injected elements or script execution (§11).
 * - Cancel action calls `task-cancel`, updates the row to `Cancelled`, and updates the indicator.
 * - Unreadable task row says Loam can no longer read it, claims no outcome, and links its
 *   `task_state` command (`mail-status`), which runs and shows its output when clicked.
 * - Finishing while visible pushes a notification via `notification-push` naming the app and command.
 * - Accessibility: axe passes in light, dark, high-contrast, high-contrast-dark, compact density,
 *   under `forced-colors: active` and `prefers-reduced-motion: reduce`, with keyboard Escape/focus.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appPack } from '@lushly-dev/loam-cli';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	axe,
	type DeploymentSite,
	kernelCall,
	serveDeployment,
	settle,
} from './harness';

interface FixtureTask {
	taskId: string;
	command: string;
	args: unknown;
	status: 'working' | 'completed' | 'failed' | 'cancelled';
	statusMessage?: string;
	createdAt: string;
	ttlMs: number;
	pollIntervalMs: number;
	result?: unknown;
	unknown?: boolean;
}

class TasksMcpFixture {
	#seq = 0;
	tasks = new Map<string, FixtureTask>();
	cancelledIds: string[] = [];
	statusReads = 0;
	nextStatusMessage: string | undefined;
	failCancel = false;

	reset(): void {
		this.#seq = 0;
		this.tasks.clear();
		this.cancelledIds = [];
		this.statusReads = 0;
		this.nextStatusMessage = undefined;
		this.failCancel = false;
	}

	handleRpc(message: Record<string, unknown>): Record<string, unknown> {
		const id = message.id;
		const method = message.method as string;
		const params = (message.params ?? {}) as Record<string, unknown>;
		const meta = (params._meta ?? {}) as Record<string, unknown>;
		const caps = (meta['io.modelcontextprotocol/clientCapabilities'] ?? {}) as Record<
			string,
			unknown
		>;
		const extensions = (caps.extensions ?? {}) as Record<string, unknown>;
		const wantsTask = 'io.modelcontextprotocol/tasks' in extensions;

		if (method === 'server/discover') {
			return {
				jsonrpc: '2.0',
				id,
				result: {
					supportedVersions: ['2026-07-28'],
					serverInfo: { name: 'mail-fixture', version: '1.0.0' },
					capabilities: {
						tools: {},
						extensions: { 'io.modelcontextprotocol/tasks': {} },
					},
				},
			};
		}

		if (method === 'tools/list') {
			return {
				jsonrpc: '2.0',
				id,
				result: {
					tools: [
						{
							name: 'afd-help',
							description: 'List commands',
							inputSchema: { type: 'object', properties: {} },
						},
						{
							name: 'afd-detail',
							description: 'Describe commands',
							inputSchema: {
								type: 'object',
								properties: { command: { type: 'array', items: { type: 'string' } } },
							},
						},
						{
							name: 'mail-sync',
							description: 'Sync mail accounts',
							inputSchema: {
								type: 'object',
								properties: { account: { type: 'integer', title: 'Account' } },
							},
							execution: { taskSupport: 'optional' },
						},
						{
							name: 'mail-export',
							description: 'Export full archive',
							inputSchema: { type: 'object', properties: {} },
							execution: { taskSupport: 'required' },
						},
						{
							name: 'mail-status',
							description: 'Show sync status',
							inputSchema: { type: 'object', properties: {} },
						},
						{
							name: 'mail-ping',
							description: 'Ping mail server',
							inputSchema: { type: 'object', properties: {} },
						},
					],
				},
			};
		}

		if (method === 'tools/call') {
			const name = params.name as string;
			const args = (params.arguments ?? {}) as Record<string, unknown>;
			if (name === 'afd-help') {
				const body = {
					success: true,
					data: {
						toolStrategy: 'hybrid',
						firstClassTools: ['mail-sync', 'mail-export', 'mail-status'],
						commands: [
							{ name: 'mail-sync', title: 'Sync mail', description: 'Sync mail accounts' },
							{ name: 'mail-export', title: 'Export mail', description: 'Export full archive' },
							{ name: 'mail-status', title: 'Mail status', description: 'Show sync status' },
						],
					},
				};
				return {
					jsonrpc: '2.0',
					id,
					result: {
						structuredContent: body,
						content: [{ type: 'text', text: JSON.stringify(body) }],
					},
				};
			}
			if (name === 'afd-detail') {
				const asked = Array.isArray(args.command) ? (args.command as string[]) : [];
				const catalog: Record<string, Record<string, unknown>> = {
					'mail-sync': {
						name: 'mail-sync',
						title: 'Sync mail',
						description: 'Sync mail accounts',
						mutation: true,
						task: 'optional',
						inputSchema: {
							type: 'object',
							properties: {
								account: { type: 'integer', title: 'Account' },
							},
						},
						found: true,
						callable: true,
					},
					'mail-export': {
						name: 'mail-export',
						title: 'Export mail',
						description: 'Export full archive',
						mutation: false,
						task: 'required',
						inputSchema: { type: 'object', properties: {} },
						found: true,
						callable: true,
					},
					'mail-status': {
						name: 'mail-status',
						title: 'Mail status',
						description: 'Show sync status',
						mutation: false,
						inputSchema: { type: 'object', properties: {} },
						found: true,
						callable: true,
					},
				};
				const body = {
					success: true,
					data: asked.map((cmd) => catalog[cmd] ?? { name: cmd, found: false }),
				};
				return {
					jsonrpc: '2.0',
					id,
					result: {
						structuredContent: body,
						content: [{ type: 'text', text: JSON.stringify(body) }],
					},
				};
			}
			if (name === 'mail-status') {
				this.statusReads++;
				const body = {
					success: true,
					data: { work: { sync: { running: false, last: 'ok: 420 messages' } } },
				};
				return {
					jsonrpc: '2.0',
					id,
					result: {
						structuredContent: body,
						content: [{ type: 'text', text: JSON.stringify(body) }],
					},
				};
			}
			if (wantsTask && (name === 'mail-sync' || name === 'mail-export')) {
				const taskId = `up_task_${++this.#seq}`;
				const task: FixtureTask = {
					taskId,
					command: name,
					args,
					status: 'working',
					statusMessage:
						this.nextStatusMessage ??
						(name === 'mail-sync'
							? 'account 1: 1200 of 5000 headers'
							: 'exporting 100 of 900 messages'),
					createdAt: new Date().toISOString(),
					ttlMs: 3_600_000,
					pollIntervalMs: 2_000,
				};
				this.nextStatusMessage = undefined;
				this.tasks.set(taskId, task);
				return {
					jsonrpc: '2.0',
					id,
					result: {
						resultType: 'task',
						taskId: task.taskId,
						status: task.status,
						statusMessage: task.statusMessage,
						createdAt: task.createdAt,
						ttlMs: task.ttlMs,
						pollIntervalMs: task.pollIntervalMs,
					},
				};
			}
			if (!wantsTask && name === 'mail-export') {
				return {
					jsonrpc: '2.0',
					id,
					error: { code: -32021, message: 'Task required' },
				};
			}
			const body = { success: true, data: { direct: name, args } };
			return {
				jsonrpc: '2.0',
				id,
				result: {
					structuredContent: body,
					content: [{ type: 'text', text: JSON.stringify(body) }],
				},
			};
		}

		if (method === 'tasks/get') {
			const taskId = params.taskId as string;
			const task = this.tasks.get(taskId);
			if (!task || task.unknown) {
				return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown task' } };
			}
			const resultPayload =
				task.status === 'completed'
					? {
							structuredContent: task.result ?? { success: true, data: { finished: true } },
							content: [
								{
									type: 'text',
									text: JSON.stringify(task.result ?? { success: true, data: { finished: true } }),
								},
							],
						}
					: undefined;
			return {
				jsonrpc: '2.0',
				id,
				result: {
					taskId: task.taskId,
					status: task.status,
					statusMessage: task.statusMessage,
					createdAt: task.createdAt,
					lastUpdatedAt: new Date().toISOString(),
					ttlMs: task.ttlMs,
					pollIntervalMs: task.pollIntervalMs,
					...(resultPayload ? { result: resultPayload } : {}),
				},
			};
		}

		if (method === 'tasks/cancel') {
			const taskId = params.taskId as string;
			if (this.failCancel) {
				return { jsonrpc: '2.0', id, error: { code: -32603, message: 'Temporary cancel failure' } };
			}
			const task = this.tasks.get(taskId);
			if (!task || task.unknown) {
				return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown task' } };
			}
			this.cancelledIds.push(taskId);
			task.status = 'cancelled';
			task.statusMessage = 'account 1: cancelled; the pass stopped';
			return {
				jsonrpc: '2.0',
				id,
				result: {
					taskId: task.taskId,
					status: task.status,
					statusMessage: task.statusMessage,
					createdAt: task.createdAt,
					ttlMs: task.ttlMs,
				},
			};
		}

		return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method ${method}` } };
	}
}

let browser: Browser;
let tempDir: string;
let site: DeploymentSite;
const fixture = new TasksMcpFixture();

beforeAll(async () => {
	tempDir = await mkdtemp(join(tmpdir(), 'loam-f8e-tasks-'));
	const pkgDir = join(tempDir, 'mail-pkg');
	const pkgOut = join(tempDir, 'mail-package');
	await import('node:fs/promises').then(({ mkdir }) => mkdir(pkgDir, { recursive: true }));
	await writeFile(
		join(pkgDir, 'loam-app.toml'),
		[
			'manifest_version = 4',
			'protocol = 1',
			'afd_contract = "1.0"',
			'',
			'[plugin]',
			'id = "mail"',
			'title = "Mail"',
			'version = "0.1.0"',
			'description = "Mail fixture for F8e T-U1."',
			'kind = "mounted"',
			'domains = ["mail"]',
			'homepage = "https://afd.dev"',
			'',
			'[mount]',
			'prefix = "mail"',
			'transport = "http"',
			'',
			'[[mount.tools]]',
			'tool = "mail-sync"',
			'effects = ["plugin-state"]',
			'',
			'[[mount.tools]]',
			'tool = "mail-export"',
			'effects = ["inspect"]',
			'',
			'[[mount.tools]]',
			'tool = "mail-status"',
			'effects = ["inspect"]',
			'',
			'[[mount.tools]]',
			'tool = "mail-ping"',
			'effects = ["inspect"]',
			'',
			'[app]',
			'scope_levels = ["workspace", "project"]',
			'',
		].join('\n')
	);
	const packed = await appPack({ dir: pkgDir, out: pkgOut });
	if (!packed.out) throw new Error(`appPack refused: ${JSON.stringify(packed.report.refusals)}`);

	site = await serveDeployment({
		config: [
			'deployment_version = 5',
			'',
			'[apps.mail]',
			'app = "mail"',
			`package = ${JSON.stringify(packed.out)}`,
			'transport = "http"',
			'url = "http://127.0.0.1:1/mcp"',
			'audience = "person"',
			'tasks = true',
			'',
			'[apps.mail.commands."mail-sync"]',
			'expose = { palette = true, agent = true }',
			'task_state = "mail-status"',
			'',
			'[apps.mail.commands."mail-export"]',
			'expose = { palette = true, agent = true }',
			'task_state = "mail-status"',
			'',
			'[apps.mail.commands."mail-status"]',
			'expose = { palette = true, agent = true }',
			'',
			'[apps.mail.commands."mail-ping"]',
			'expose = { palette = true, agent = true }',
			'',
		].join('\n'),
		rewrite: (projection) => ({
			...projection,
			host: { kind: 'desktop' },
		}),
	});
	browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
	await rm(tempDir, { recursive: true, force: true });
});

async function openTasksShell(
	options: {
		viewport?: { width: number; height: number };
		forcedColors?: 'active' | 'none';
		reducedMotion?: 'reduce' | 'no-preference';
	} = {}
): Promise<{ page: Page; context: Awaited<ReturnType<Browser['newContext']>>; errors: string[] }> {
	const context = await browser.newContext({
		viewport: options.viewport ?? { width: 1440, height: 900 },
		...(options.forcedColors ? { forcedColors: options.forcedColors } : {}),
		...(options.reducedMotion ? { reducedMotion: options.reducedMotion } : {}),
	});
	const page = await context.newPage();
	const errors: string[] = [];
	page.on('pageerror', (err) => errors.push(err.message));

	let nextHandle = 1;
	const handles = new Set<number>();
	await page.exposeFunction(
		'__f8eInvoke',
		async (cmd: string, args: Record<string, unknown> = {}) => {
			if (cmd === 'store_open') return { __throw: 'Command store_open not found' };
			if (cmd === 'mount_open') {
				const h = nextHandle++;
				handles.add(h);
				return { __ok: h };
			}
			if (cmd === 'mount_close') {
				const h = args.handle as number;
				handles.delete(h);
				return { __ok: null };
			}
			if (cmd === 'mount_send') {
				const h = args.handle as number;
				if (!handles.has(h)) return { __throw: 'MOUNT_UNREACHABLE' };
				return { __ok: fixture.handleRpc(args.message as Record<string, unknown>) };
			}
			return { __ok: null };
		}
	);
	await page.addInitScript(() => {
		const bridge = (
			window as unknown as {
				__f8eInvoke: (
					cmd: string,
					args?: Record<string, unknown>
				) => Promise<{ __ok?: unknown; __throw?: string }>;
			}
		).__f8eInvoke;
		(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
			async invoke(cmd: string, args?: Record<string, unknown>) {
				const res = await bridge(cmd, args ?? {});
				if ('__throw' in res) throw res.__throw;
				return res.__ok;
			},
		};
	});

	await page.goto(site.origin, { waitUntil: 'domcontentloaded' });
	await page.waitForFunction(() => document.querySelector('loam-shell') !== null);
	await page.evaluate(async () => {
		const shell = document.querySelector('loam-shell') as unknown as {
			ready: Promise<void>;
			booted: boolean;
			preparePalette(): Promise<unknown>;
			kernel: { appsReady: Promise<void>; listCommands(): Array<{ name: string }> };
		};
		await shell.ready;
		if (shell.booted) {
			await new Promise<void>((resolve) => {
				const check = () =>
					performance.getEntriesByName('loam-stage-b').length > 0
						? resolve()
						: setTimeout(check, 5);
				check();
			});
		}
		await shell.kernel.appsReady;
		await shell.preparePalette();
	});
	await kernelCall(page, 'autonomy-set', { level: 'workspace', mode: 'act' });
	await expect
		.poll(() =>
			page.evaluate(() => {
				const shell = document.querySelector('loam-shell') as unknown as {
					kernel: { listCommands(): Array<{ name: string }> };
				};
				return shell.kernel.listCommands().some((c) => c.name === 'mail-sync');
			})
		)
		.toBe(true);
	await settle(page);
	return { page, context, errors };
}

async function openPaletteWith(page: Page, query: string, expectedCommand?: string) {
	await page.keyboard.press('ControlOrMeta+K');
	const input = page.locator('loam-palette input.field');
	await input.waitFor({ state: 'visible' });
	await input.fill(query);
	if (expectedCommand) {
		await page
			.locator(`loam-palette violet-option[data-command="${expectedCommand}"]`)
			.waitFor({ state: 'visible' });
	} else {
		await expect.poll(() => page.locator('loam-palette violet-option').count()).toBeGreaterThan(0);
	}
}

describe('F8e T-U1: Loam shell surface for MCP Tasks', () => {
	it('offers Run as a task on optional/required commands only, starts a task via its form, renders markup statusMessage as plain text, cancels, handles unreadable + task_state, and notifies on finish', async () => {
		fixture.reset();
		const { page, context, errors } = await openTasksShell();

		// 1. Indicator is hidden when 0 tasks are running.
		const indicator = page.locator('loam-titlebar button.tasks');
		expect(await indicator.isVisible()).toBe(false);

		// 2. Palette: `mail-sync` (optional) has BOTH inline and Run as a task;
		// `mail-export` (required) has ONLY Run as a task; `mail-status` (non-task) has NO Run as a task.
		await openPaletteWith(page, 'mail', 'task:mail-sync');
		const commands = await page.locator('loam-palette violet-option').evaluateAll((els) =>
			els.map((el) => ({
				command: el.getAttribute('data-command'),
				text: el.textContent?.replace(/\s+/g, ' ').trim() ?? '',
			}))
		);
		expect(commands.some((c) => c.command === 'mail-sync')).toBe(true);
		expect(commands.some((c) => c.command === 'task:mail-sync')).toBe(true);
		expect(commands.some((c) => c.command === 'mail-export')).toBe(false);
		expect(commands.some((c) => c.command === 'task:mail-export')).toBe(true);
		expect(commands.some((c) => c.command === 'mail-status')).toBe(true);
		expect(commands.some((c) => c.command === 'task:mail-status')).toBe(false);

		// 3. Choose "Run as a task" on `mail-sync` with malicious HTML in `statusMessage` (§11).
		const markupPayload = '<img src=x onerror="window.__xss=1"><b>50% done</b>';
		fixture.nextStatusMessage = markupPayload;
		await page.locator('loam-palette violet-option[data-command="task:mail-sync"]').click();

		// Command's own form opens in `loam-modal` with "Run as a task" button.
		const confirmBtn = page.locator('loam-modal button[data-answer="confirm"]');
		await confirmBtn.waitFor({ state: 'visible' });
		expect((await confirmBtn.textContent())?.trim()).toBe('Run as a task');
		await confirmBtn.click();

		// 4. Top-bar indicator appears with count 1.
		await indicator.waitFor({ state: 'visible' });
		await expect.poll(() => indicator.getAttribute('aria-label')).toBe('Tasks 1 running');
		expect(await indicator.textContent()).toContain('1');

		// 5. Start a second task (`mail-export`, required) to verify count 2 and newest-first order.
		const exportStart = (await kernelCall(page, 'task-start', {
			command: 'mail-export',
			input: {},
		})) as { success: boolean; data?: { task?: { id: string } }; error?: unknown };
		expect(exportStart.success).toBe(true);
		await expect.poll(() => indicator.getAttribute('aria-label')).toBe('Tasks 2 running');

		// 6. Open the tasks panel from the top-bar indicator.
		await indicator.click();
		const panel = page.locator('loam-task-panel');
		await panel.locator('dialog[open]').waitFor({ state: 'visible' });

		// Verify newest-first ordering (`Export mail` first, then `Sync mail`).
		const rows = panel.locator('li.task-card');
		await expect.poll(() => rows.count()).toBe(2);
		expect((await rows.nth(0).locator('.row-title').textContent())?.trim()).toBe('Export mail');
		expect((await rows.nth(1).locator('.row-title').textContent())?.trim()).toBe('Sync mail');

		// Verify app, startedBy, state badge, elapsed time, and plain-text statusMessage (ZERO XSS!).
		expect(await rows.nth(1).locator('.meta').textContent()).toContain('Mail');
		expect(await rows.nth(1).locator('.meta').textContent()).toContain('Started by you');
		expect((await rows.nth(1).locator('.badge').textContent())?.trim()).toBe('Running');
		expect((await rows.nth(1).locator('.status-message').textContent())?.trim()).toBe(
			markupPayload
		);
		const xssCheck = await rows
			.nth(1)
			.locator('.status-message')
			.evaluate((el) => ({
				childElements: el.children.length,
				xssFlag: (window as unknown as { __xss?: unknown }).__xss,
			}));
		expect(xssCheck.childElements).toBe(0);
		expect(xssCheck.xssFlag).toBeUndefined();

		// 7. Cancel `mail-sync` from the panel -> calls `task-cancel`, badge becomes Cancelled, indicator drops to 1.
		await rows.nth(1).locator('button.cancel-action').click();
		await expect
			.poll(async () => (await rows.nth(1).locator('.badge').textContent())?.trim())
			.toBe('Cancelled');
		expect(await rows.nth(1).locator('button.cancel-action').isVisible()).toBe(false);
		await expect.poll(() => indicator.getAttribute('aria-label')).toBe('Tasks 1 running');
		expect(fixture.cancelledIds).toHaveLength(1);

		// 8. Make the remaining task (`mail-export`) unknown on upstream (-32602) -> unreadable row with `task_state` link.
		const exportTask = [...fixture.tasks.values()].find((t) => t.command === 'mail-export');
		if (!exportTask) throw new Error('expected mail-export fixture task');
		exportTask.unknown = true;
		// Trigger a refresh / task-get so the kernel marks it unreadable.
		const exportRowId = await rows.nth(0).getAttribute('data-task-id');
		await kernelCall(page, 'task-get', { task: exportRowId });
		await panel.locator('button.refresh').click();

		await expect
			.poll(async () => (await rows.nth(0).locator('.badge').textContent())?.trim())
			.toBe('Unreadable');
		expect(await rows.nth(0).locator('.unreadable-note').textContent()).toContain(
			'Loam can no longer read this task, and never saw it finish.'
		);
		const stateBtn = rows.nth(0).locator('button.task-state-action[data-task-state="mail-status"]');
		await stateBtn.waitFor({ state: 'visible' });
		await stateBtn.click();
		await expect
			.poll(async () => (await rows.nth(0).locator('pre.state-output').textContent()) ?? '')
			.toContain('ok: 420 messages');
		expect(fixture.statusReads).toBeGreaterThanOrEqual(1);

		// 9. Start a third task and let it complete while page is visible -> pushes a notification naming app & command!
		const started3 = (await kernelCall(page, 'task-start', {
			command: 'mail-sync',
			input: { account: 3 },
		})) as { data?: { task?: { id: string } } };
		expect(started3.data?.task?.id).toMatch(/^tsk_/);
		const thirdUpstream = [...fixture.tasks.values()].at(-1);
		if (!thirdUpstream) throw new Error('expected third fixture task');
		thirdUpstream.status = 'completed';
		thirdUpstream.statusMessage = 'account 3: synced 99 messages';
		thirdUpstream.result = { success: true, data: { work: 'sync', account: 3, finished: true } };

		// Wait for the watcher's poller (2s floor) to observe completion and push the notification.
		await expect
			.poll(
				async () => {
					const list = (await kernelCall(page, 'notification-list', { limit: 10 })) as {
						data?: { notifications?: Array<{ title: string; body?: string }> };
					};
					return list.data?.notifications?.some(
						(n) => n.title.includes('Mail') && n.title.includes('Sync mail')
					);
				},
				{ timeout: 10_000 }
			)
			.toBe(true);

		// Completed result is shown in the panel row as plain text.
		await expect
			.poll(async () => (await rows.nth(0).locator('.badge').textContent())?.trim())
			.toBe('Completed');
		await expect
			.poll(async () => (await rows.nth(0).locator('pre.output').first().textContent()) ?? '')
			.toContain('"account": 3');

		// 10. Escape closes the panel and restores focus to the title bar indicator/inbox.
		await page.keyboard.press('Escape');
		await expect.poll(() => panel.locator('dialog[open]').count()).toBe(0);

		expect(errors).toEqual([]);
		await context.close();
	}, 60_000);

	it('preserves focus on Escape restore, poll update, row reorder, Tab trap, and failed task-cancel busy reset (ID 8)', async () => {
		fixture.reset();
		const { page, context, errors } = await openTasksShell();

		// Start one running task and open the panel from the title bar indicator.
		const firstStart = (await kernelCall(page, 'task-start', {
			command: 'mail-sync',
			input: { account: 1 },
		})) as { success: boolean; data?: { task?: { id: string } } };
		expect(firstStart.success).toBe(true);
		const firstId = firstStart.data?.task?.id as string;

		const indicator = page.locator('loam-titlebar button.tasks');
		await indicator.waitFor({ state: 'visible' });
		await indicator.click();
		const panel = page.locator('loam-task-panel');
		await panel.locator('dialog[open]').waitFor({ state: 'visible' });

		const getDeepActive = () =>
			page.evaluate(() => {
				let el: Element | null = document.activeElement;
				while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
				if (!el) return null;
				return {
					tag: el.tagName.toLowerCase(),
					cls: el.className,
					id: el.id,
					taskId:
						(el as HTMLElement).closest?.('li.task-card')?.getAttribute('data-task-id') ?? null,
				};
			});

		// 1. Escape closes the panel AND restores focus to the title bar Tasks indicator (opener while running > 0).
		await page.keyboard.press('Escape');
		await expect.poll(() => panel.locator('dialog[open]').count()).toBe(0);
		expect(await getDeepActive()).toMatchObject({ tag: 'button', cls: 'quiet tasks' });

		// Reopen panel to test poll update, row reorder, Tab trap, and failed cancel.
		await indicator.click();
		await panel.locator('dialog[open]').waitFor({ state: 'visible' });
		const firstRow = panel.locator(`li.task-card[data-task-id="${firstId}"]`);
		await firstRow.waitFor({ state: 'visible' });

		// 2. Focus survives a live poll update (statusMessage changes in place).
		const firstCancelBtn = firstRow.locator('button.cancel-action');
		await firstCancelBtn.focus();
		expect(await getDeepActive()).toMatchObject({
			tag: 'button',
			cls: 'action cancel-action',
			taskId: firstId,
		});
		const firstUpstream = [...fixture.tasks.values()][0];
		if (!firstUpstream) throw new Error('expected first upstream task');
		firstUpstream.statusMessage = 'account 1: 3500 of 5000 headers';
		await expect
			.poll(async () => (await firstRow.locator('.status-message').textContent())?.trim())
			.toBe('account 1: 3500 of 5000 headers');
		expect(await getDeepActive()).toMatchObject({
			tag: 'button',
			cls: 'action cancel-action',
			taskId: firstId,
		});

		// 3. Focus survives a row reorder when a newer task arrives at index 0.
		const secondStart = (await kernelCall(page, 'task-start', {
			command: 'mail-export',
			input: {},
		})) as { success: boolean; data?: { task?: { id: string } } };
		expect(secondStart.success).toBe(true);
		const secondId = secondStart.data?.task?.id as string;
		await expect.poll(() => panel.locator('li.task-card').count()).toBe(2);
		expect(await panel.locator('li.task-card').nth(0).getAttribute('data-task-id')).toBe(secondId);
		expect(await panel.locator('li.task-card').nth(1).getAttribute('data-task-id')).toBe(firstId);
		expect(await getDeepActive()).toMatchObject({
			tag: 'button',
			cls: 'action cancel-action',
			taskId: firstId,
		});

		// 4. Tab and Shift+Tab stay trapped inside the dialog (wrapping at ends and stepping in DOM order from a focused li).
		// Currently focused on the LAST tabbable (`firstCancelBtn` in row 2) -> Tab wraps to Refresh!
		await page.keyboard.press('Tab');
		expect(await getDeepActive()).toMatchObject({ tag: 'button', cls: 'action refresh' });
		// Shift+Tab from Refresh wraps back to the last tabbable (`firstCancelBtn` in row 2)!
		await page.keyboard.press('Shift+Tab');
		expect(await getDeepActive()).toMatchObject({
			tag: 'button',
			cls: 'action cancel-action',
			taskId: firstId,
		});
		// Focus row 1's `li` directly -> Tab moves to row 1's Cancel button (next in DOM order, NOT Refresh).
		await panel.locator(`li.task-card[data-task-id="${secondId}"]`).focus();
		await page.keyboard.press('Tab');
		expect(await getDeepActive()).toMatchObject({
			tag: 'button',
			cls: 'action cancel-action',
			taskId: secondId,
		});

		// 5. Failed task-cancel clears "Cancelling…" busy state and surfaces the error in the status live region.
		fixture.failCancel = true;
		await firstCancelBtn.click();
		await expect
			.poll(async () => (await panel.locator('p.live').textContent())?.trim() ?? '')
			.not.toBe('');
		expect((await firstCancelBtn.textContent())?.trim()).toBe('Cancel');
		expect(await firstCancelBtn.getAttribute('aria-disabled')).toBeNull();

		// 6. Clicking Refresh keeps focus on Refresh (via aria-disabled, never disabled) and dialog never emits aria-busy="".
		const refreshBtn = panel.locator('button.refresh');
		await refreshBtn.focus();
		await refreshBtn.click();
		expect(await getDeepActive()).toMatchObject({ tag: 'button', cls: 'action refresh' });
		const busyAttr = await panel.locator('dialog').getAttribute('aria-busy');
		expect(busyAttr === null || busyAttr === 'true').toBe(true);

		await page.keyboard.press('Escape');
		await expect.poll(() => panel.locator('dialog[open]').count()).toBe(0);
		expect(errors).toEqual([]);
		await context.close();
	}, 60_000);

	for (const theme of ['light', 'dark', 'high-contrast', 'high-contrast-dark'] as const) {
		it(`passes axe with zero violations in ${theme} (comfortable & compact) and reduced motion`, async () => {
			fixture.reset();
			const { page, context, errors } = await openTasksShell({ reducedMotion: 'reduce' });

			// Seed one running task and one unreadable task so every badge & action state is rendered.
			await kernelCall(page, 'task-start', { command: 'mail-sync', input: {} });
			const second = (await kernelCall(page, 'task-start', {
				command: 'mail-export',
				input: {},
			})) as { success: boolean; data?: { task?: { id: string } } };
			expect(second.success).toBe(true);
			const exportTask = [...fixture.tasks.values()].find((t) => t.command === 'mail-export');
			if (!exportTask) throw new Error('expected mail-export fixture task');
			exportTask.unknown = true;
			await kernelCall(page, 'task-get', { task: second.data?.task?.id });

			for (const density of ['comfortable', 'compact'] as const) {
				await agentCall(page, 'appearance-set', { theme, density });
				await settle(page);
				const indicator = page.locator('loam-titlebar button.tasks');
				await indicator.waitFor({ state: 'visible' });
				await indicator.click();
				await page.locator('loam-task-panel dialog[open]').waitFor({ state: 'visible' });
				await expect.poll(() => page.locator('loam-task-panel li.task-card').count()).toBe(2);
				expect(await axe(page)).toEqual([]);
				await page.keyboard.press('Escape');
				await expect.poll(() => page.locator('loam-task-panel dialog[open]').count()).toBe(0);
			}

			expect(errors).toEqual([]);
			await context.close();
		}, 60_000);
	}

	it('passes axe with zero violations under forced-colors: active', async () => {
		fixture.reset();
		const { page, context, errors } = await openTasksShell({
			forcedColors: 'active',
			reducedMotion: 'reduce',
		});

		await kernelCall(page, 'task-start', { command: 'mail-sync', input: {} });
		const indicator = page.locator('loam-titlebar button.tasks');
		await indicator.waitFor({ state: 'visible' });
		await indicator.click();
		await page.locator('loam-task-panel dialog[open]').waitFor({ state: 'visible' });
		expect(await axe(page)).toEqual([]);

		expect(errors).toEqual([]);
		await context.close();
	}, 60_000);
});
