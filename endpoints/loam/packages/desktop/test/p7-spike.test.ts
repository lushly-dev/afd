/**
 * Phase 7 spike 0a (throwaway, never merged): the web suite's measurements (`web/test/browser/spike/p7-0a.test.ts`)
 * in this platform's webview, WebView2 on Windows and WebKitGTK on Linux. The shell's page runs the same host script;
 * the view goes through the real proxy on `loam-sandbox`, the copilot probe sits beside the production bootstrap on its
 * path, and the candidate outside-view frame is served on `sandbox/outside/` with the candidate policy `site.rs` gains
 * on this branch. Each result is printed as `P7RESULT <platform> <name> <json>` and written to
 * `test-results/p7-<platform>.json`.
 */
import { createSocket } from 'node:dgram';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { bundleSpike } from '../../web/test/browser/spike/bundle';
import { viewDeployment } from './frames';
import { type Desktop, ORIGINS, openDesktop } from './harness';

const RESULTS = fileURLToPath(new URL('../test-results/', import.meta.url));
const THEME = fileURLToPath(
	new URL('../../web/node_modules/@lushly-dev/loam-theme/dist/loam-theme.css', import.meta.url)
);
const PLATFORM = process.platform;
const results: Record<string, unknown> = {};
let desktop: Desktop;
let listener: Server;
let listenerOrigin = '';
const hits: string[] = [];
let viewScript = '';
let untrusted = '';

const LAN = (() => {
	// A private-range address first (Wi-Fi, a runner's eth0), not a VPN's or a virtual switch's.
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

function record(name: string, value: unknown) {
	results[name] = value;
	process.stderr.write(`P7RESULT ${PLATFORM} ${name} ${JSON.stringify(value)}\n`);
}

async function withStun<T>(
	probe: (port: number, host: string, peerPort: number) => Promise<T>,
	lan = true
): Promise<{ result: T; stunRequests: number; peerRequests: number; stunTarget: string }> {
	const stun = createSocket('udp4');
	const peer = createSocket('udp4');
	let requests = 0;
	let peerRequests = 0;
	stun.on('message', () => {
		requests += 1;
	});
	peer.on('message', () => {
		peerRequests += 1;
	});
	for (const socket of [stun, peer])
		await new Promise<void>((bound, failed) => {
			socket.once('error', failed);
			socket.bind(0, '0.0.0.0', () => bound());
		});
	try {
		const host = lan && LAN ? LAN : '127.0.0.1';
		const result = await probe(stun.address().port, host, peer.address().port);
		await new Promise((resolve) => setTimeout(resolve, 500));
		return {
			result,
			stunRequests: requests,
			peerRequests,
			stunTarget: host === '127.0.0.1' ? 'loopback' : 'lan',
		};
	} finally {
		stun.close();
		peer.close();
	}
}

/** Calls `window.loamP7[name](...args)` in the shell's main frame. */
async function host<T>(name: string, ...args: unknown[]): Promise<T> {
	const text = await desktop.browser.execute(
		'return (async () => JSON.stringify(await window.loamP7[arguments[0]](...arguments[1]) ?? null))();',
		name,
		args
	);
	return JSON.parse(text as string) as T;
}

beforeAll(async () => {
	listener = createServer((request, response) => {
		hits.push(`${request.method} ${request.url}`);
		response.end('self.loamTestImported = "listener";');
	});
	listener.on('upgrade', (request, socket) => {
		hits.push(`UPGRADE ${request.url}`);
		socket.destroy();
	});
	await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', () => resolve()));
	listenerOrigin = `http://127.0.0.1:${(listener.address() as { port: number }).port}`;
	const [frame, outside, remote, hostScript] = await Promise.all([
		bundleSpike('p7-frame'),
		bundleSpike('p7-outside'),
		bundleSpike('p7-remote'),
		bundleSpike('p7-host'),
	]);
	viewScript = (await bundleSpike('p7-view')).replaceAll('</script', '<\\/script');
	untrusted = await bundleSpike('p7-untrusted');
	const theme = readFileSync(THEME, 'utf8');
	desktop = await openDesktop({
		deployment: await viewDeployment(),
		async prepare(data) {
			const sandbox = join(data, 'site/sandbox');
			const probePage = (title: string, extra = '') =>
				`<!doctype html>\n<html lang="en"><head><meta charset="utf-8" />${extra}<title>${title}</title><script src="bootstrap.js"></script><script src="p7-frame.js"></script></head></html>\n`;
			writeFileSync(join(sandbox, 'copilot/p7-probe.html'), probePage('P7 copilot probe'));
			writeFileSync(
				join(sandbox, 'copilot/p7-probe-block.html'),
				probePage(
					'P7 copilot probe, webrtc block',
					`<meta http-equiv="Content-Security-Policy" content="webrtc 'block'" />`
				)
			);
			writeFileSync(join(sandbox, 'copilot/p7-frame.js'), frame);
			writeFileSync(
				join(sandbox, 'copilot/probe-import.js'),
				'self.loamTestImported = "copilot path";\n'
			);
			writeFileSync(join(data, 'site/assets/test-import.js'), 'self.loamTestImported = "shell";\n');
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
		},
	});
	await desktop.browser.setTimeout({ script: 240_000 });
	await desktop.browser.execute(hostScript);
	const agent = await desktop.browser.execute(() => navigator.userAgent);
	record('engine', {
		platform: PLATFORM,
		userAgent: agent,
		origins: ORIGINS,
		nonLoopback: Boolean(LAN),
	});
}, 300_000);

afterAll(async () => {
	mkdirSync(RESULTS, { recursive: true });
	writeFileSync(join(RESULTS, `p7-${PLATFORM}.json`), `${JSON.stringify(results, null, '\t')}\n`);
	await desktop?.close();
	listener?.close();
});

const viewHtml = (port: number, address: string, peerPort: number, extra: string) =>
	`<!doctype html>\n<html lang="en"><head><meta charset="utf-8" />${extra}<title>P7 view</title></head><body><main><h1>P7 view</h1></main><script>window.P7 = { stunPort: ${port}, stunHost: ${JSON.stringify(address)}, peerPort: ${peerPort} };</script><script>${viewScript}</script></body></html>`;
const BLOCK = `<meta http-equiv="Content-Security-Policy" content="webrtc 'block'" />`;

describe(`P7 spike 0a on the desktop (${PLATFORM})`, () => {
	it('M1: a view under INNER_CSP, through loam-sandbox', async () => {
		for (const [name, extra, lan] of [
			['M1 view, STUN on loopback', '', false],
			['M1 view', '', true],
			['M1 view + webrtc block', BLOCK, true],
		] as const) {
			const { result, stunRequests, peerRequests, stunTarget } = await withStun(
				(port, address, peerPort) =>
					host('view', ORIGINS.sandbox, viewHtml(port, address, peerPort, extra), 60_000),
				lan
			);
			record(name, { ...(result as object), stunTarget, stunRequests, peerRequests });
		}
	}, 240_000);

	it('M2: the copilot frame document under its real policy', async () => {
		for (const [name, file] of [
			['M2 copilot frame', 'p7-probe.html'],
			['M2 copilot frame + webrtc block', 'p7-probe-block.html'],
		] as const) {
			const { result, stunRequests, peerRequests, stunTarget } = await withStun(
				(port, address, peerPort) =>
					host(
						'open',
						'copilot',
						`${ORIGINS.sandbox}/sandbox/copilot/${file}`,
						{ stunPort: port, stunHost: address, peerPort },
						60_000
					)
			);
			record(name, { ...(result as object), stunTarget, stunRequests, peerRequests });
			await host('close', 'copilot');
		}
	}, 240_000);

	it('M3 and M4: the candidate outside-view frame, its worker and the renderer', async () => {
		record('M3 shell state', await host('setupShellState'));
		for (const [name, path, probe] of [
			['M3 outside frame', '/sandbox/outside/', true],
			['M3 outside frame, no style-src', '/sandbox/outside-bare/', false],
		] as const) {
			const hitsBefore = hits.length;
			const { result, stunRequests, peerRequests, stunTarget } = await withStun(
				async (stunPort, stunHost) => {
					const targets = {
						shell: ORIGINS.shell,
						sandbox: ORIGINS.sandbox,
						listener: listenerOrigin,
						listenerWs: listenerOrigin.replace('http', 'ws'),
						stunPort,
						stunHost,
						probe,
						where: probe ? 'outside' : 'outside-bare',
						ownPath: `${ORIGINS.sandbox}${path}`,
						extra: ['http://ipc.localhost/mount_open', 'ipc://localhost/mount_open'],
					};
					const code = `self.P7 = ${JSON.stringify(targets)};\n${untrusted}`;
					const started = await host(
						'open',
						'outside',
						`${ORIGINS.sandbox}${path}index.html`,
						{ code },
						30_000
					);
					const ids = (started as { ids?: Record<string, number> }).ids ?? {};
					const ask = (message: unknown, ms = 30_000) => host('ask', 'outside', message, ms);
					const first = await ask({ key: 'summary' });
					const typed = await ask({ key: 'type', id: ids.field, value: 'Stamps' });
					const clicked = await ask({ key: 'click', id: ids.add });
					const probed = probe ? await ask({ key: 'probe' }, 150_000) : 'not run';
					return { started, first, typed, clicked, probed };
				}
			);
			record(name, {
				...result,
				stunTarget,
				stunRequests,
				peerRequests,
				listenerHits: hits.slice(hitsBefore),
			});
			await host('close', 'outside');
		}
		record('M3 shell heard', await host('shellHeard'));
	}, 400_000);
});
