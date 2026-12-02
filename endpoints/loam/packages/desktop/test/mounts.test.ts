/**
 * P6-D2 (phase 6 specification, section 19, and 10.4 as amended 2026-11-16; #3859): mounts over the Rust host.
 * Umbel's `hello-mcp` over `stdio` (discovered through `afd-help` and `afd-detail`), a `stdio` fixture server that
 * exercises notifications, oversized/request drops and kill/recovery, and phase 2's `http` fixture server, each
 * mounted from `mounts.json`. The webview names instances only.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HOSTILE } from './fixtures/hostile';
import { type ScopeServer, startScopeServer } from './fixtures/scope-server';
import {
	type Desktop,
	desktopDeployment,
	LOAM,
	openDesktop,
	packApp,
	pageText,
	storedText,
	untilInstance,
} from './harness';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const UMBEL = resolve(LOAM, '../umbel');
const NOTIFY_SERVER = fileURLToPath(new URL('./fixtures/notify-server.ts', import.meta.url));
const BEARER = 'loam-desktop-bearer-6f1d0c2a9b';

function helloMcpBinary(): string {
	const candidate =
		process.env.LOAM_HELLO_MCP_BINARY ??
		join(
			resolve(UMBEL, process.env.LOAM_UMBEL_TARGET_DIR || process.env.CARGO_TARGET_DIR || 'target'),
			'debug',
			process.platform === 'win32' ? 'hello-mcp.exe' : 'hello-mcp'
		);
	if (!existsSync(candidate)) {
		throw new Error(
			`${candidate} is not built. Run \`cargo build --locked -p umbel-plugin-hello --features mounted --bin hello-mcp\` in endpoints/umbel, or set LOAM_HELLO_MCP_BINARY.`
		);
	}
	return candidate;
}

let desktop: Desktop;
let scope: ScopeServer;
let helloMcp: string;

/** The `[apps.*]` tables of this suite's deployment. */
async function apps(): Promise<string[]> {
	helloMcp = helloMcpBinary();
	const directory = await mkdtemp(join(tmpdir(), 'loam-desktop-mounts-'));
	const tokenFile = join(directory, 'token');
	await writeFile(tokenFile, BEARER, { mode: 0o600 });
	const hello = await packApp(join(LOAM, 'apps/hello'), 'manifests/mounted.toml');
	const fixture = await packApp(fileURLToPath(new URL('./fixtures/apps/fixture', import.meta.url)));
	const umbel = await packApp(join(LOAM, 'packages/web/test/mounted/apps/umbel'));
	return [
		'[apps.hello]',
		'app = "hello"',
		`package = ${JSON.stringify(hello)}`,
		'transport = "stdio"',
		`command = [${JSON.stringify(helloMcp)}]`,
		'audience = "person"',
		'',
		'[apps.fixture]',
		'app = "fixture"',
		`package = ${JSON.stringify(fixture)}`,
		'transport = "stdio"',
		`command = [${JSON.stringify(process.execPath)}, ${JSON.stringify(NOTIFY_SERVER)}]`,
		`cwd = ${JSON.stringify(PACKAGE)}`,
		'audience = "person"',
		'',
		'[apps.probe]',
		'app = "umbel"',
		`package = ${JSON.stringify(umbel)}`,
		'prefix = "probe"',
		'transport = "http"',
		`url = ${JSON.stringify(scope.url)}`,
		`bearer_file = ${JSON.stringify(tokenFile)}`,
		'audience = "person"',
	];
}

beforeAll(async () => {
	scope = await startScopeServer();
	desktop = await openDesktop({ deployment: desktopDeployment(await apps()) });
	await desktop.browser.execute(() => {
		const held = window as unknown as { loamMountEvents: unknown[] };
		held.loamMountEvents = [];
		window.addEventListener('loam:mount', (event) =>
			held.loamMountEvents.push((event as CustomEvent).detail)
		);
	});
	for (const instance of ['hello', 'fixture', 'probe']) {
		await untilInstance(desktop, instance, 'ready');
	}
}, 240_000);

afterAll(async () => {
	await desktop?.close();
	await scope?.close();
});

describe('P6-D2: mounts over the Rust host', () => {
	it('P6-D2: hello-mcp, started from mounts.json over stdio, answers hello-greet (#3859)', async () => {
		const answer = await desktop.call('hello-greet', { name: 'Ada' });
		expect(answer.success).toBe(true);
		expect(answer.data).toMatchObject({ greeting: 'Hello, Ada!' });
	});

	it('P6-D2: a stdio AFD server, started from mounts.json, answers its command', async () => {
		const answer = await desktop.call('fixture-pid', {});
		expect(answer.success).toBe(true);
		expect(Number.isSafeInteger((answer.data as { pid: number }).pid)).toBe(true);
	});

	it('P6-D2: the http fixture receives the scope in _meta, with the bearer', async () => {
		const answer = await desktop.call('probe-scope-echo', {});
		expect(answer.success).toBe(true);
		expect(scope.seen.at(-1)).toMatchObject({
			tool: 'scope-echo',
			scope: { workspace: 'personal' },
		});
	});

	it('P6-D2: a notification arrives as the loam:mount event, intact, and executes nothing; one over 1 MiB and a server request are dropped', async () => {
		const answer = await desktop.call('fixture-notify', {});
		expect(answer.success).toBe(true);
		await desktop.browser.waitUntil(
			async () =>
				(await desktop.browser.execute(
					() => (window as unknown as { loamMountEvents: unknown[] }).loamMountEvents.length
				)) > 0,
			{ timeout: 5_000 }
		);
		// Anything the oversized one or the request would have sent has arrived by now.
		await new Promise((resolve) => setTimeout(resolve, 500));
		const events = (await desktop.browser.execute(
			() => (window as unknown as { loamMountEvents: unknown[] }).loamMountEvents
		)) as { handle: number; message: { method: string; params: Record<string, unknown> } }[];
		expect(events).toHaveLength(1);
		const [event] = events;
		expect(Number.isSafeInteger(event?.handle)).toBe(true);
		expect(event?.message).toEqual({
			jsonrpc: '2.0',
			method: 'notifications/message',
			params: { level: 'info', data: HOSTILE, [HOSTILE]: [HOSTILE] },
		});
		expect(
			await desktop.browser.execute(
				() => (window as unknown as { loamPwned?: unknown }).loamPwned ?? null
			)
		).toBeNull();
		expect(
			await desktop.browser.execute(() => document.querySelectorAll('body > script').length)
		).toBe(0);
	});

	it('P6-D2: the command line, the URL and the bearer never reach the DOM, the store or the journal', async () => {
		const collectStrings = (value: unknown, out: string[]): void => {
			if (typeof value === 'string') {
				out.push(value);
				return;
			}
			if (Array.isArray(value)) {
				for (const item of value) collectStrings(item, out);
				return;
			}
			if (value && typeof value === 'object') {
				for (const [key, item] of Object.entries(value)) {
					out.push(key);
					collectStrings(item, out);
				}
			}
		};
		const containsSecret = (raw: string, secret: string): boolean => {
			if (raw.includes(secret)) return true;
			const hasInJson = (text: string): boolean => {
				try {
					const strings: string[] = [];
					collectStrings(JSON.parse(text), strings);
					return strings.some((item) => item.includes(secret));
				} catch {
					return false;
				}
			};
			// JSON serialization doubles Windows backslashes (`D:\\...`), so decode whole JSON first
			// (covers pretty-printed `/deployment.json`), then fall back to line-delimited JSON (`storedText`) (#3859).
			if (hasInJson(raw)) return true;
			for (const chunk of raw.split('\n')) {
				const trimmed = chunk.trim();
				if (trimmed && hasInJson(trimmed)) return true;
			}
			return false;
		};
		// Positive controls: both compact and pretty-printed JSON Windows backslash paths are caught.
		const winProbe = ['D:', 'work', 'umbel', 'target', 'debug', 'hello-mcp.exe'].join('\\');
		expect(containsSecret(JSON.stringify({ command: [winProbe] }), winProbe)).toBe(true);
		expect(
			containsSecret(
				JSON.stringify({ cwd: winProbe, command: [winProbe, '--flag'] }, null, '\t'),
				winProbe
			)
		).toBe(true);

		const secrets = [BEARER, scope.url, new URL(scope.url).host, NOTIFY_SERVER, helloMcp, PACKAGE];
		const dom = await pageText(desktop.browser);
		const stored = await storedText(desktop.browser);
		for (const secret of secrets) {
			expect(containsSecret(dom, secret), `DOM: ${secret}`).toBe(false);
			expect(containsSecret(stored, secret), `store/journal: ${secret}`).toBe(false);
		}
		// The served projection, too.
		const projection = await desktop.browser.execute(async () =>
			(await fetch('/deployment.json')).text()
		);
		for (const secret of secrets) {
			expect(containsSecret(projection, secret), `projection: ${secret}`).toBe(false);
		}
	});

	it('P6-D2: a killed child fails with MOUNT_UNREACHABLE, and the instance recovers', async () => {
		const first = await desktop.call('fixture-pid', {});
		const pid = (first.data as { pid: number }).pid;
		expect(Number.isSafeInteger(pid)).toBe(true);
		if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/F']);
		else process.kill(pid, 'SIGKILL');
		await new Promise((resolve) => setTimeout(resolve, 500));
		const failed = await desktop.call('fixture-pid', {});
		expect(failed.success).toBe(false);
		expect(failed.error?.code).toBe('MOUNT_UNREACHABLE');
		expect((await desktop.call('app-instance-refresh', { instance: 'fixture' })).success).toBe(
			true
		);
		await untilInstance(desktop, 'fixture', 'ready');
		const again = await desktop.call('fixture-pid', {});
		expect(again.success).toBe(true);
		expect((again.data as { pid: number }).pid).not.toBe(pid);
	});

	it('P6-D2: mount_open for an instance mounts.json does not list is refused', async () => {
		const refused = await desktop.browser.execute(async () => {
			const internals = (
				window as unknown as {
					__TAURI_INTERNALS__: { invoke(command: string, args: unknown): Promise<unknown> };
				}
			).__TAURI_INTERNALS__;
			try {
				await internals.invoke('mount_open', { instance: 'nowhere' });
				return 'opened';
			} catch (error) {
				return String(error);
			}
		});
		expect(refused).toBe('INSTANCE_UNKNOWN');
	});
});
