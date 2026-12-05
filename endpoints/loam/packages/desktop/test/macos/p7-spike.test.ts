/**
 * Phase 7 spike 0a (throwaway, never merged): M1 to M4 in macOS WKWebView, the desktop app's own webview, which has no
 * WebDriver. As `barrier.test.ts` does, it launches the unmodified `loam-desktop` binary against a temporary data
 * directory whose `site/` holds a probe shell, and the shell delivers each result through the real `mount_send` stdio
 * transport (`fixtures/p7-reporter.ts`). The probes, frames and listeners are the other desktops' (`../p7-spike.test.ts`):
 * the view goes through the built `proxy.html` on `loam-sandbox://localhost`, the copilot probe sits beside the built
 * bootstrap, and the candidate outside-view frame is served on `sandbox/outside/` under `site.rs`'s `outside_policy`.
 * Each result is printed as `P7RESULT darwin <name> <json>` and written to `test-results/p7-darwin.json`.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createSocket, type Socket } from 'node:dgram';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleSpike } from '../../../web/test/browser/spike/bundle';
import { binary, ORIGINS, pipeRedactedStderr } from '../harness';

const PACKAGE = fileURLToPath(new URL('../..', import.meta.url));
const RESULTS = join(PACKAGE, 'test-results');
const SITE = join(PACKAGE, 'dist');
const REPORTER = fileURLToPath(new URL('../fixtures/p7-reporter.ts', import.meta.url));
const THEME = fileURLToPath(
	new URL('../../../web/node_modules/@lushly-dev/loam-theme/dist/loam-theme.css', import.meta.url)
);
const BLOCK = `<meta http-equiv="Content-Security-Policy" content="webrtc 'block'" />`;

const LAN = (() => {
	const addresses = Object.values(networkInterfaces())
		.flat()
		.filter((address) => address && address.family === 'IPv4' && !address.internal)
		.map((address) => address?.address as string);
	return (
		addresses.find((address) => /^(192[.]168[.]|10[.])/.test(address)) ??
		addresses.find((address) => !/^(100|172)[.]/.test(address)) ??
		addresses[0]
	);
})();

interface Counter {
	socket: Socket;
	count: number;
}

async function udp(): Promise<Counter> {
	const counter: Counter = { socket: createSocket('udp4'), count: 0 };
	counter.socket.on('message', () => {
		counter.count += 1;
	});
	await new Promise<void>((bound, failed) => {
		counter.socket.once('error', failed);
		counter.socket.bind(0, '0.0.0.0', () => bound());
	});
	return counter;
}

const port = (counter: Counter) => counter.socket.address().port;

interface Listener {
	server: Server;
	origin: string;
	hits: string[];
}

async function http(): Promise<Listener> {
	const hits: string[] = [];
	const server = createServer((request, response) => {
		hits.push(`${request.method} ${request.url}`);
		response.end('self.loamTestImported = "listener";');
	});
	server.on('upgrade', (request, socket) => {
		hits.push(`UPGRADE ${request.url}`);
		socket.destroy();
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	return {
		server,
		hits,
		origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
	};
}

const results: Record<string, unknown> = {};
const sockets: Counter[] = [];
const listeners: Listener[] = [];
let dataDir = '';
let child: ChildProcess | undefined;
const stderr = { lines: [] as string[], keyRefusals: 0 };

function record(name: string, value: unknown) {
	results[name] = value;
	process.stderr.write(`P7RESULT darwin ${name} ${JSON.stringify(value)}\n`);
}

/** The probe shell's own script: it runs every case in turn and delivers each result as it lands. */
function driver(config: unknown): string {
	return `(() => {
const C = ${JSON.stringify(config)};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function deliver(name, value) {
	const internals = window.__TAURI_INTERNALS__;
	const handle = await internals.invoke('mount_open', { instance: 'fixture' });
	try {
		await internals.invoke('mount_send', {
			handle,
			message: { jsonrpc: '2.0', id: 1, method: 'report', params: { name, value } },
		});
	} finally {
		await internals.invoke('mount_close', { handle });
	}
}
const viewHtml = (c) =>
	'<!doctype html>\\n<html lang="en"><head><meta charset="utf-8" />' + c.extra +
	'<title>P7 view</title></head><body><main><h1>P7 view</h1></main><script>window.P7 = ' +
	JSON.stringify({ stunPort: c.stunPort, stunHost: c.stunHost, peerPort: c.peerPort }) +
	';<\\/script><script>' + C.viewScript + '<\\/script></body></html>';
async function main() {
	const P = window.loamP7;
	await deliver('engine', { userAgent: navigator.userAgent, origin: location.origin, internals: typeof window.__TAURI_INTERNALS__ });
	for (const c of C.m1) {
		const result = await P.view(C.sandbox, viewHtml(c), 60000);
		await wait(500);
		await deliver(c.name, result);
	}
	for (const c of C.m2) {
		const result = await P.open('copilot', C.sandbox + '/sandbox/copilot/' + c.file,
			{ stunPort: c.stunPort, stunHost: c.stunHost, peerPort: c.peerPort }, 60000);
		await wait(500);
		P.close('copilot');
		await deliver(c.name, result);
	}
	await deliver('M3 shell state', await P.setupShellState());
	for (const c of C.m3) {
		const code = 'self.P7 = ' + JSON.stringify(c.targets) + ';\\n' + C.untrusted;
		const started = await P.open('outside', C.sandbox + c.path + 'index.html', { code }, 30000);
		const ids = (started && started.ids) || {};
		const first = await P.ask('outside', { key: 'summary' }, 30000);
		const typed = await P.ask('outside', { key: 'type', id: ids.field, value: 'Stamps' }, 30000);
		const clicked = await P.ask('outside', { key: 'click', id: ids.add }, 30000);
		const probed = c.targets.probe ? await P.ask('outside', { key: 'probe' }, 150000) : 'not run';
		await wait(500);
		P.close('outside');
		await deliver(c.name, { started, first, typed, clicked, probed });
	}
	await deliver('M3 shell heard', P.shellHeard());
	await deliver('done', true);
}
window.addEventListener('DOMContentLoaded', () => {
	void main().catch(async (error) => {
		try {
			await deliver('error', String((error && error.stack) || error));
		} catch {}
	});
});
})();
`;
}

async function waitForDone(
	path: string,
	process_: ChildProcess,
	timeoutMs: number
): Promise<string[]> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
		if (lines.some((line) => /^\{"name":"(done|error)"/.test(line))) return lines;
		if (process_.exitCode !== null || process_.signalCode !== null)
			throw new Error(
				`loam-desktop exited (code=${process_.exitCode}) after ${lines.length} results`
			);
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	const got = existsSync(path) ? readFileSync(path, 'utf8') : '';
	throw new Error(`no "done" within ${timeoutMs} ms; got:\n${got.slice(0, 2000)}`);
}

const delivered = new Map<string, unknown>();

beforeAll(async () => {
	if (process.platform !== 'darwin') throw new Error('the macOS spike runs on macOS only');
	const app = binary();
	if (!existsSync(app)) throw new Error(`${app} is not built`);
	if (!existsSync(join(SITE, 'sandbox/proxy.html')))
		throw new Error(`${SITE} has no built shell: run build:site`);

	const [frame, outside, remote, hostScript, view, untrusted] = await Promise.all([
		bundleSpike('p7-frame'),
		bundleSpike('p7-outside'),
		bundleSpike('p7-remote'),
		bundleSpike('p7-host'),
		bundleSpike('p7-view'),
		bundleSpike('p7-untrusted'),
	]);
	const viewScript = view.replaceAll('</script', '<\\/script');
	const theme = readFileSync(THEME, 'utf8');

	const pairs = async () => {
		const stun = await udp();
		const peer = await udp();
		sockets.push(stun, peer);
		return { stun, peer };
	};
	const m1 = [];
	for (const [name, extra, lan] of [
		['M1 view, STUN on loopback', '', false],
		['M1 view', '', true],
		['M1 view + webrtc block', BLOCK, true],
	] as const) {
		const { stun, peer } = await pairs();
		const stunHost = lan && LAN ? LAN : '127.0.0.1';
		m1.push({ name, extra, stunPort: port(stun), stunHost, peerPort: port(peer), stun, peer });
	}
	const m2 = [];
	for (const [name, file] of [
		['M2 copilot frame', 'p7-probe.html'],
		['M2 copilot frame + webrtc block', 'p7-probe-block.html'],
	] as const) {
		const { stun, peer } = await pairs();
		m2.push({
			name,
			file,
			stunPort: port(stun),
			stunHost: LAN ?? '127.0.0.1',
			peerPort: port(peer),
			stun,
			peer,
		});
	}
	const m3 = [];
	for (const [name, path, probe] of [
		['M3 outside frame', '/sandbox/outside/', true],
		['M3 outside frame, no style-src', '/sandbox/outside-bare/', false],
	] as const) {
		const { stun, peer } = await pairs();
		const listener = await http();
		listeners.push(listener);
		m3.push({
			name,
			path,
			stun,
			peer,
			listener,
			targets: {
				shell: ORIGINS.shell,
				sandbox: ORIGINS.sandbox,
				listener: listener.origin,
				listenerWs: listener.origin.replace('http', 'ws'),
				stunPort: port(stun),
				stunHost: LAN ?? '127.0.0.1',
				probe,
				where: probe ? 'outside' : 'outside-bare',
				ownPath: `${ORIGINS.sandbox}${path}`,
				extra: ['http://ipc.localhost/mount_open', 'ipc://localhost/mount_open'],
			},
		});
	}

	dataDir = await mkdtemp(join(tmpdir(), 'loam-desktop-macos-p7-'));
	const site = join(dataDir, 'site');
	const reportPath = join(dataDir, 'p7-report.jsonl');
	cpSync(SITE, site, { recursive: true });
	mkdirSync(join(dataDir, 'webview'), { recursive: true });
	const mountsPath = join(dataDir, 'mounts.json');
	writeFileSync(
		mountsPath,
		JSON.stringify({
			mounts: [
				{
					instance: 'fixture',
					transport: 'stdio',
					command: [process.execPath, REPORTER, reportPath],
					cwd: PACKAGE,
				},
			],
		})
	);
	await chmod(mountsPath, 0o600);

	// The built shell's own policy, framing the sandbox origin as `deployment write` does for a deployment with views.
	const builtPolicy = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(
		readFileSync(join(SITE, 'index.html'), 'utf8')
	)?.[1];
	if (!builtPolicy) throw new Error('no policy in the built index.html');
	const shellPolicy = builtPolicy.replace("frame-src 'none'", `frame-src ${ORIGINS.sandbox}`);
	writeFileSync(
		join(site, 'index.html'),
		`<!doctype html>\n<html lang="en"><head><meta charset="utf-8" /><meta http-equiv="Content-Security-Policy" content="${shellPolicy}" /><title>Loam P7 probe shell</title><script src="/p7-host.js"></script><script src="/p7-driver.js"></script></head><body></body></html>\n`
	);
	writeFileSync(join(site, 'p7-host.js'), hostScript);
	const strip = ({ stun, peer, listener, ...rest }: Record<string, unknown>) => rest;
	writeFileSync(
		join(site, 'p7-driver.js'),
		driver({
			sandbox: ORIGINS.sandbox,
			viewScript,
			untrusted,
			m1: m1.map(strip),
			m2: m2.map(strip),
			m3: m3.map(strip),
		})
	);
	const sandbox = join(site, 'sandbox');
	const probePage = (title: string, extra = '') =>
		`<!doctype html>\n<html lang="en"><head><meta charset="utf-8" />${extra}<title>${title}</title><script src="bootstrap.js"></script><script src="p7-frame.js"></script></head></html>\n`;
	writeFileSync(join(sandbox, 'copilot/p7-probe.html'), probePage('P7 copilot probe'));
	writeFileSync(
		join(sandbox, 'copilot/p7-probe-block.html'),
		probePage('P7 copilot probe, webrtc block', BLOCK)
	);
	writeFileSync(join(sandbox, 'copilot/p7-frame.js'), frame);
	writeFileSync(
		join(sandbox, 'copilot/probe-import.js'),
		'self.loamTestImported = "copilot path";\n'
	);
	mkdirSync(join(site, 'assets'), { recursive: true });
	writeFileSync(join(site, 'assets/test-import.js'), 'self.loamTestImported = "shell";\n');
	for (const path of ['outside', 'outside-bare']) {
		const directory = join(sandbox, path);
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			join(directory, 'index.html'),
			'<!doctype html>\n<html lang="en" data-loam-theme="light"><head><meta charset="utf-8" /><title>Outside view</title><link rel="stylesheet" href="theme.css" /><script src="frame.js"></script></head><body><main></main></body></html>\n'
		);
		writeFileSync(join(directory, 'frame.js'), outside);
		writeFileSync(join(directory, 'remote.js'), remote);
		writeFileSync(join(directory, 'theme.css'), theme);
		writeFileSync(join(directory, 'probe-import.js'), 'self.loamTestImported = "own path";\n');
	}

	child = spawn(app, [], {
		env: { ...process.env, LOAM_DESKTOP_DATA_DIR: dataDir },
		stdio: ['ignore', 'ignore', 'pipe'],
	});
	pipeRedactedStderr(child.stderr, stderr);
	const lines = await waitForDone(reportPath, child, 540_000);
	for (const line of lines) {
		const { name, value } = JSON.parse(line) as { name: string; value: unknown };
		delivered.set(name, value);
	}
	await new Promise((resolve) => setTimeout(resolve, 500));

	const engine = delivered.get('engine') as Record<string, unknown> | undefined;
	record('engine', { platform: 'darwin', ...engine, origins: ORIGINS, nonLoopback: Boolean(LAN) });
	for (const c of [...m1, ...m2]) {
		record(c.name, {
			...((delivered.get(c.name) as object) ?? { missing: true }),
			stunTarget: c.stunHost === '127.0.0.1' ? 'loopback' : 'lan',
			stunRequests: c.stun.count,
			peerRequests: c.peer.count,
		});
	}
	record('M3 shell state', delivered.get('M3 shell state'));
	for (const c of m3) {
		record(c.name, {
			...((delivered.get(c.name) as object) ?? { missing: true }),
			stunTarget: c.targets.stunHost === '127.0.0.1' ? 'loopback' : 'lan',
			stunRequests: c.stun.count,
			peerRequests: c.peer.count,
			listenerHits: c.listener.hits,
		});
	}
	record('M3 shell heard', delivered.get('M3 shell heard'));
	if (delivered.has('error')) record('error', delivered.get('error'));
}, 600_000);

afterAll(async () => {
	mkdirSync(RESULTS, { recursive: true });
	writeFileSync(join(RESULTS, 'p7-darwin.json'), `${JSON.stringify(results, null, '\t')}\n`);
	for (const counter of sockets) counter.socket.close();
	for (const listener of listeners) listener.server.close();
	if (child && child.exitCode === null && child.signalCode === null) {
		child.kill('SIGTERM');
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				child?.kill('SIGKILL');
				resolve();
			}, 5_000);
			child?.once('exit', () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
	if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

describe('P7 spike 0a in macOS WKWebView', () => {
	it('the probe shell ran every case and delivered it', () => {
		expect(delivered.get('error')).toBeUndefined();
		expect(delivered.get('done')).toBe(true);
	});
});
