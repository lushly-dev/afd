/**
 * Phase 7 spike 0a (throwaway, never merged): the measurements behind D189, in the engine `LOAM_ENGINE` names.
 *
 * - M1: a view today. The real sandbox proxy on the sandbox origin, framed by the shell, renders a view whose own
 *   inline script probes WebRTC (an offer, ICE gathering against a STUN listener on loopback) and whether it can start
 *   a worker, under today's `INNER_CSP`; then the same view with a `<meta>` adding `webrtc 'block'`.
 * - M2: the copilot frame's own document, on the copilot's path under its real header policy, beside the production
 *   bootstrap, in a frame made as the launcher makes it; then with `webrtc 'block'` added by a `<meta>`.
 * - M3 and M4: a candidate outside-view frame on `/sandbox/outside/` under a policy modelled on the copilot's, whose
 *   worker runs an outside author's code: phase 5's S2 probes and more, and the remote-DOM prototype rendering the kit.
 *
 * Every result is printed as `P7RESULT <engine> <name> <json>` and written to `test-results/p7-<engine>.json`. Little
 * is asserted: this records what each engine does.
 */
import { createSocket } from 'node:dgram';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	ENGINE,
	launchEngine,
	openPage,
	packApp,
	type ShellPage,
	serveDeployment,
} from '../harness';
import { bundleSpike, sizeOf } from './bundle';

const RESULTS = fileURLToPath(new URL('../../../test-results/', import.meta.url));
const THEME = fileURLToPath(
	new URL('../../../node_modules/@lushly-dev/loam-theme/dist/loam-theme.css', import.meta.url)
);

let browser: Browser;
let site: DeploymentSite;
let opened: ShellPage;
let page: Page;
let listener: Server;
const hits: string[] = [];
let listenerOrigin = '';
const results: Record<string, unknown> = {};
let viewScript = '';
let untrusted = '';

/** The candidate outside-view policy (D189), modelled on the copilot's (phase 5's 3.2). */
function outsidePolicy(path: string, sandbox: string, shell: string, styles: boolean): string {
	return [
		"default-src 'none'",
		`script-src ${sandbox}${path}`,
		'worker-src blob:',
		"connect-src 'none'",
		...(styles ? [`style-src ${sandbox}${path}`, 'font-src data:'] : []),
		`frame-ancestors ${shell}`,
	].join('; ');
}
const OUTSIDE = '/sandbox/outside/';
const OUTSIDE_BARE = '/sandbox/outside-bare/';

function record(name: string, value: unknown) {
	results[name] = value;
	console.log(`P7RESULT ${ENGINE} ${name} ${JSON.stringify(value)}`);
}

/** This machine's first non-loopback IPv4 address, which Firefox's ICE will use as a STUN server where it skips loopback. */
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

/**
 * Runs `probe` with a fresh STUN listener on every address; answers its result and the requests the listener received.
 * `lan` names the machine's LAN address to the probe, where it has one, rather than loopback.
 */
async function withStun<T>(
	probe: (port: number, host: string, peerPort: number) => Promise<T>,
	lan = false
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

/** Calls `window.loamP7[name](...args)` in the shell page. */
const host = <T>(name: string, ...args: unknown[]): Promise<T> =>
	page.evaluate(
		({ name, args }) =>
			(
				(window as unknown as { loamP7: Record<string, (...values: unknown[]) => unknown> }).loamP7[
					name
				] as (...values: unknown[]) => unknown
			)(...args),
		{ name, args }
	) as Promise<T>;

beforeAll(async () => {
	listener = createServer((request, response) => {
		hits.push(`${request.method} ${request.url}`);
		response.end('self.loamTestImported = "listener";');
	});
	listener.on('upgrade', (request, socket) => {
		hits.push(`UPGRADE ${request.url}`);
		socket.destroy();
	});
	await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
	listenerOrigin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
	site = await serveDeployment({
		config: deploymentFile(deploymentEntry('hello', await packApp('hello', 'view'))),
		sandbox: true,
		sandboxPolicy: (path, sandbox, shell) =>
			path.startsWith(OUTSIDE)
				? outsidePolicy(OUTSIDE, sandbox, shell, true)
				: path.startsWith(OUTSIDE_BARE)
					? outsidePolicy(OUTSIDE_BARE, sandbox, shell, false)
					: undefined,
	});
	const sandbox = join(site.out, 'sandbox');
	const copilot = join(sandbox, 'copilot');
	const [frame, outside, remote] = await Promise.all([
		bundleSpike('p7-frame'),
		bundleSpike('p7-outside'),
		bundleSpike('p7-remote'),
	]);
	viewScript = (await bundleSpike('p7-view')).replaceAll('</script', '<\\/script');
	untrusted = await bundleSpike('p7-untrusted');
	const probePage = (title: string, extra = '') =>
		`<!doctype html>\n<html lang="en"><head><meta charset="utf-8" />${extra}<title>${title}</title><script src="bootstrap.js"></script><script src="p7-frame.js"></script></head></html>\n`;
	await writeFile(join(copilot, 'p7-probe.html'), probePage('P7 copilot probe'));
	await writeFile(
		join(copilot, 'p7-probe-block.html'),
		probePage(
			'P7 copilot probe, webrtc block',
			`<meta http-equiv="Content-Security-Policy" content="webrtc 'block'" />`
		)
	);
	await writeFile(join(copilot, 'p7-frame.js'), frame);
	await writeFile(join(copilot, 'probe-import.js'), 'self.loamTestImported = "copilot path";\n');
	await writeFile(join(site.out, 'assets', 'test-import.js'), 'self.loamTestImported = "shell";\n');
	const theme = await readFile(THEME, 'utf8');
	for (const path of [OUTSIDE, OUTSIDE_BARE]) {
		const directory = join(site.out, path);
		await mkdir(directory, { recursive: true });
		await writeFile(
			join(directory, 'index.html'),
			'<!doctype html>\n<html lang="en" data-loam-theme="light"><head><meta charset="utf-8" /><title>Outside view</title><link rel="stylesheet" href="theme.css" /><script src="frame.js"></script></head><body><main></main></body></html>\n'
		);
		await writeFile(join(directory, 'frame.js'), outside);
		await writeFile(join(directory, 'remote.js'), remote);
		await writeFile(join(directory, 'theme.css'), theme);
		await writeFile(join(directory, 'probe-import.js'), 'self.loamTestImported = "own path";\n');
	}
	browser = await launchEngine();
	opened = await openPage(browser, site.root);
	page = opened.page;
	await page.evaluate(await bundleSpike('p7-host'));
	record('engine', {
		engine: ENGINE,
		version: browser.version(),
		platform: process.platform,
		nonLoopback: Object.values(networkInterfaces()).some((addresses) =>
			(addresses ?? []).some((address) => !address.internal)
		),
	});
}, 300_000);

afterAll(async () => {
	await mkdir(RESULTS, { recursive: true });
	await writeFile(join(RESULTS, `p7-${ENGINE}.json`), `${JSON.stringify(results, null, '\t')}\n`);
	await opened?.context.close();
	await browser?.close();
	await site?.close();
	await new Promise<void>((done) => (listener ? listener.close(() => done()) : done()));
});

const viewHtml = (port: number, address: string, peerPort: number, extra: string) =>
	`<!doctype html>\n<html lang="en"><head><meta charset="utf-8" />${extra}<title>P7 view</title></head><body><main><h1>P7 view</h1></main><script>window.P7 = { stunPort: ${port}, stunHost: ${JSON.stringify(address)}, peerPort: ${peerPort} };</script><script>${viewScript}</script></body></html>`;

describe(`P7 spike 0a in ${ENGINE}`, () => {
	it('M1: a view under INNER_CSP reaches WebRTC; webrtc block; a worker', async () => {
		for (const [name, extra, lan] of [
			['M1 view, STUN on loopback', '', false],
			['M1 view', '', true],
			[
				'M1 view + webrtc block',
				`<meta http-equiv="Content-Security-Policy" content="webrtc 'block'" />`,
				true,
			],
		] as const) {
			const before = opened.violations.length;
			const errors = opened.errors.length;
			const { result, stunRequests, peerRequests, stunTarget } = await withStun(
				(port, address, peerPort) =>
					host('view', site.sandbox?.origin, viewHtml(port, address, peerPort, extra), 60_000),
				lan
			);
			record(name, {
				...(result as object),
				stunTarget,
				stunRequests,
				peerRequests,
				pageViolations: opened.violations.slice(before),
				consoleErrors: opened.errors.slice(errors).map((error) => error.slice(0, 200)),
			});
		}
	});

	it('M2: the copilot frame document under its real policy', async () => {
		for (const [name, file] of [
			['M2 copilot frame', 'p7-probe.html'],
			['M2 copilot frame + webrtc block', 'p7-probe-block.html'],
		] as const) {
			const before = opened.violations.length;
			const errors = opened.errors.length;
			const { result, stunRequests, peerRequests, stunTarget } = await withStun(
				(port, address, peerPort) =>
					host(
						'open',
						'copilot',
						`${site.sandbox?.origin}/sandbox/copilot/${file}`,
						{ stunPort: port, stunHost: address, peerPort },
						60_000
					),
				true
			);
			const header = (await fetch(`${site.sandbox?.origin}/sandbox/copilot/${file}`)).headers.get(
				'content-security-policy'
			);
			record(name, {
				header,
				...(result as object),
				stunTarget,
				stunRequests,
				peerRequests,
				pageViolations: opened.violations.slice(before),
				consoleErrors: opened.errors.slice(errors).map((error) => error.slice(0, 200)),
			});
			await host('close', 'copilot');
		}
	});

	it('M3 and M4: the candidate outside-view frame, its worker and the renderer', async () => {
		record('M3 shell state', await host('setupShellState'));
		const sandbox = site.sandbox?.origin as string;
		for (const [name, path, probe] of [
			['M3 outside frame', OUTSIDE, true],
			['M3 outside frame, no style-src', OUTSIDE_BARE, false],
		] as const) {
			const header = (await fetch(`${sandbox}${path}index.html`)).headers.get(
				'content-security-policy'
			);
			const hitsBefore = hits.length;
			const before = opened.violations.length;
			const errors = opened.errors.length;
			const { result, stunRequests, peerRequests, stunTarget } = await withStun(
				async (stunPort, stunHost) => {
					const targets = {
						shell: site.origin,
						sandbox,
						listener: listenerOrigin,
						listenerWs: listenerOrigin.replace('http', 'ws'),
						stunPort,
						stunHost,
						probe,
						where: probe ? 'outside' : 'outside-bare',
						ownPath: `${sandbox}${path}`,
					};
					const code = `self.P7 = ${JSON.stringify(targets)};\n${untrusted}`;
					const started = await host(
						'open',
						'outside',
						`${sandbox}${path}index.html`,
						{ code },
						30_000
					);
					const ids = (started as { ids?: Record<string, number> }).ids ?? {};
					const ask = (message: unknown, ms = 30_000) => host('ask', 'outside', message, ms);
					const first = await ask({ key: 'summary' });
					const typed = await ask({ key: 'type', id: ids.field, value: 'Stamps' });
					const clicked = await ask({ key: 'click', id: ids.add });
					// A person's real click, through Playwright, on the rendered button inside the opaque frame.
					let realClick = 'not run';
					try {
						const frame = page
							.frames()
							.find((candidate) => candidate.url().startsWith(`${sandbox}${path}`));
						await frame?.locator('violet-button').first().click({ timeout: 10_000 });
						realClick = 'clicked';
					} catch (error) {
						realClick = `failed ${String(error).slice(0, 160)}`;
					}
					const afterReal = await ask({ key: 'summary' });
					const probed = probe ? await ask({ key: 'probe' }, 120_000) : 'not run';
					return { started, first, typed, clicked, realClick, afterReal, probed };
				},
				true
			);
			record(name, {
				header,
				...result,
				stunTarget,
				stunRequests,
				peerRequests,
				listenerHits: hits.slice(hitsBefore),
				sandboxLog: (site.sandbox?.log ?? [])
					.map((entry) => entry.path)
					.filter((p) => p.startsWith(path)),
				shellLog: site.log.map((entry) => entry.path).filter((p) => p.includes('test-import')),
				pageViolations: opened.violations.slice(before),
				consoleErrors: opened.errors.slice(errors).map((error) => error.slice(0, 200)),
			});
			await host('close', 'outside');
		}
		record('M3 shell heard', await host('shellHeard'));
		expect(results['M3 outside frame']).toBeDefined();
	});

	// Node-side bundling: the same in every engine's run.
	it('M4: sizes', async () => {
		const sizes: Record<string, unknown> = {};
		for (const name of ['p7-remote', 'p7-renderer-entry', 'p7-kit', 'p7-outside'])
			sizes[name] = await sizeOf(name);
		record('M4 sizes', sizes);
	});
});
