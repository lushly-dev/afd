/**
 * @fileoverview `loam-host dev` (phase 6 specification, 5.1): the development profile, in 5.1's order.
 *
 * 1. Takes the lock; creates the data directory 0700 with a `.gitignore` of `*`.
 * 2. Makes the certificate and the auth secret on the first run, and reuses them.
 * 3. Binds both listeners first, on the ports `dev.json` records, or free ones it then records.
 * 4. Builds the server configuration from the bound ports: `https://localhost:<port>`, the sink, and the
 *    sandbox on `https://127.0.0.1:<second port>`, another site, written in place of the file's.
 * 5. Starts, and reports `{ origin, sandboxOrigin, spki, mail }`.
 */

import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { analyzeDeployment, type DeploymentAnalysis } from '@lushly-dev/loam-deployment';
import type { ServerConfigV1 } from '@lushly-dev/loam-manifest/server';
import { environmentFindings, hasCopilot } from './check.js';
import {
	bindFreeDevPort,
	claimDataDirectory,
	createMailSink,
	DEV_FILE,
	DEV_GITIGNORE,
	type DevPorts,
	ensureAuthSecret,
	ensureCertificate,
	localhostV6Taken,
	readDevPorts,
	writeDevPorts,
	writePrivate,
} from './dev-files.js';
import { HostError } from './errors.js';
import { createLoamHost, type LoamHost } from './host.js';
import { bindServer, createHostServer, HOST_INTERNALS } from './internal.js';
import { acquireDataLock, type DataLock } from './lock.js';
import type { HostModule } from './module.js';
import type { TestOAuthV1 } from './provider.js';

/** The directory beside the deployment file that `--data` defaults to. */
export const DEV_DATA_DIRECTORY = '.loam-dev';

/** The web host's build in this workspace, which `--dist` defaults to. */
export const WORKSPACE_DIST = fileURLToPath(new URL('../../web/dist', import.meta.url));

export interface DevOptions {
	/** The path of `loam.deployment.toml`. */
	deployment: string;
	/** The data directory; `.loam-dev/` beside the deployment file by default. */
	data?: string;
	/** The shell's port: `0` picks a free one. A port other than `dev.json`'s is refused. */
	port?: number;
	/** The web host's build; the workspace's `web/dist` by default. */
	dist?: string;
	/** Tests only, from `startDevHost`: the provider's rate limit, raised (never off). The bin passes none. */
	rateLimit?: { window: number; max: number };
	/**
	 * Tests only, from `startDevHost`: the server configuration's `[limits]` (3.2), such as a short
	 * `relay_session_idle_ms` for P6-H6. Read and checked as `loam.server.toml`'s are. The bin passes none.
	 */
	limits?: ServerConfigV1['limits'];
	/** Tests only, from `startDevHost`: phase 3's step 10's authorization server options. The bin passes none. */
	testOAuth?: TestOAuthV1;
	/**
	 * Tests only, from `startDevHost`: the server configuration's `[copilot.<id>]` tables (phase 5 specification, 10.2.2),
	 * such as an `openai-compatible` provider on a scripted loopback model server. Checked as `loam.server.toml`'s are.
	 */
	copilot?: ServerConfigV1['copilot'];
	/**
	 * Tests only, from `startDevHost`: `HostModule`s to mount (10.2.1), each the path of an ES module whose default
	 * export is one, so a child process can load them. The bin passes none.
	 */
	modules?: readonly string[];
	/**
	 * Tests only, from `startDevHost`: `[discovery]` (11.5), so P6-H11 exercises default and enabled discovery
	 * documents (`server_card`, `ai_catalog`, `agent_guide`). Checked as `loam.server.toml`'s are. The bin passes none.
	 */
	discovery?: ServerConfigV1['discovery'];
	/**
	 * Tests only: `[mcp]` (3.6), such as `client_origins` for a browser MCP client on another origin. Checked as
	 * `loam.server.toml`'s are. The bin passes none.
	 */
	mcp?: ServerConfigV1['mcp'];
}

export interface DevProfile {
	host: LoamHost;
	origin: string;
	sandboxOrigin: string | null;
	/** The base64 SHA-256 of the certificate's public key. */
	spki: string;
	/** The certificate's path, for `NODE_EXTRA_CA_CERTS`. */
	certificate: string;
	/** The mail sink's file. */
	mail: string;
	data: string;
}

/** Where a port the profile must have came from: `dev.json`, or `--port`. */
type PortSource = { recorded: string } | 'flag';

function portTaken(port: number, which: string, source: PortSource, v6 = false): HostError {
	const where = v6
		? ` on \`[::1]\`, where a browser may resolve \`localhost\`, by another process`
		: '';
	return new HostError([
		source === 'flag'
			? {
					code: 'HOST_PORT_TAKEN',
					key: '--port',
					message: `Port ${port}, which \`--port\` names for the ${which}, is in use${where}.`,
					suggestion: 'Free the port, or name another with `--port`, or `0` for a free one.',
				}
			: {
					code: 'HOST_PORT_TAKEN',
					key: source.recorded,
					message: `Port ${port}, which \`dev.json\` records for the ${which}, is in use${where}.`,
					suggestion:
						'Free the port, or remove `dev.json` and accept a new origin, which passkeys and the provider bind to.',
				},
	]);
}

/**
 * Binds `server` on `127.0.0.1`. `localhost` marks the shell, whose origin is `https://localhost:<port>`: its port
 * must also be free on `[::1]`, which a browser may resolve `localhost` to, or the profile refuses to start (#3828).
 */
async function bindRecorded(
	server: Server,
	port: number,
	source: PortSource | null,
	which: string,
	localhost = false
): Promise<number> {
	if (port === 0 && source === null) return bindFreeDevPort(server, { localhost });
	try {
		await bindServer(server, '127.0.0.1', port);
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code === 'EADDRINUSE' && source !== null)
			throw portTaken(port, which, source);
		throw cause;
	}
	const bound = (server.address() as AddressInfo).port;
	// The caller closes the bound server on a refusal, as it does for every one after a bind.
	if (localhost && (await localhostV6Taken(bound)))
		throw portTaken(bound, which, source ?? 'flag', true);
	return bound;
}

/**
 * The profile's server configuration, in memory, from its ports (5.1's step 4): `https://localhost:<port>`, the
 * certificate, the generated secret, the sink, and the sandbox on `https://127.0.0.1:<sandbox port>`, another site.
 * `dev` builds it from the ports it bound, and `bootstrap --dev` from `dev.json`'s (3.7).
 */
export function devServerConfig(options: {
	data: string;
	ports: DevPorts;
	certificate: string;
	key: string;
	secret: string;
	/** Tests only: `[limits]`, from `runDev`'s option. */
	limits?: ServerConfigV1['limits'];
	/** Tests only: `[copilot.<id>]`, from `runDev`'s option. */
	copilot?: ServerConfigV1['copilot'];
	/** Tests only: `[discovery]`, from `runDev`'s option. */
	discovery?: ServerConfigV1['discovery'];
	/** Tests only: `[mcp]`, from `runDev`'s option. */
	mcp?: ServerConfigV1['mcp'];
}): { server: ServerConfigV1; origin: string; sandboxOrigin: string | null } {
	const { data, ports } = options;
	const origin = `https://localhost:${ports.port}`;
	const sandboxOrigin = ports.sandboxPort ? `https://127.0.0.1:${ports.sandboxPort}` : null;
	const server: ServerConfigV1 = {
		server_version: 1,
		origin,
		listen: `127.0.0.1:${ports.port}`,
		data,
		tls: { cert_file: options.certificate, key_file: options.key },
		auth: { secret_file: options.secret },
		mail: { transport: 'sink' },
		...(options.limits ? { limits: options.limits } : {}),
		...(options.copilot ? { copilot: options.copilot } : {}),
		...(options.discovery ? { discovery: options.discovery } : {}),
		...(options.mcp ? { mcp: options.mcp } : {}),
		...(sandboxOrigin
			? { sandbox: { origin: sandboxOrigin, listen: `127.0.0.1:${ports.sandboxPort}` } }
			: {}),
	};
	return { server, origin, sandboxOrigin };
}

function analysisNeedsSandbox(analysis: DeploymentAnalysis): boolean {
	return (
		analysis.deployment?.sandbox !== undefined ||
		hasCopilot(analysis) ||
		analysis.instances.some(({ rawKind }) => rawKind === 'view')
	);
}

/**
 * Whether the deployment needs the sandbox's origin: a view app, a `[copilot]`, whose frame is served there (phase 5
 * specification, 10.2.2), or a `[sandbox]` of its own.
 */
export async function needsSandbox(deployment: string): Promise<boolean> {
	return analysisNeedsSandbox(await analyzeDeployment(deployment));
}

/** Each module file's default export, which must be a `HostModule` by its shape; `createLoamHost` checks its name. */
async function loadModules(paths: readonly string[]): Promise<HostModule[]> {
	const loaded: HostModule[] = [];
	for (const path of paths) {
		const module = ((await import(pathToFileURL(resolve(path)).href)) as { default?: unknown })
			.default as Partial<HostModule> | undefined;
		if (!module || typeof module.name !== 'string' || typeof module.register !== 'function')
			throw new Error(`\`${path}\`'s default export is not a HostModule.`);
		loaded.push(module as HostModule);
	}
	return loaded;
}

/** Runs the development profile; the returned host listens, holds the lock and owns its sockets. */
export async function runDev(options: DevOptions): Promise<DevProfile> {
	const deployment = resolve(options.deployment);
	const data = resolve(options.data ?? join(dirname(deployment), DEV_DATA_DIRECTORY));
	const dist = resolve(options.dist ?? WORKSPACE_DIST);
	// An environment that would override the provider's trust refuses the run before anything is written (B1).
	const overrides = environmentFindings(process.env);
	if (overrides.length > 0) throw new HostError(overrides);
	// 1. The lock first: nothing in the directory is written by a second process.
	// Only a directory that is missing, empty or already the profile's is taken.
	await claimDataDirectory(data);
	const lock: DataLock = acquireDataLock(data);
	const servers: Server[] = [];
	let handedOver = false;
	try {
		// 2. The certificate, secret, mail sink, .gitignore and deployment analysis are independent: overlap them,
		// and wait for every started operation to settle before releasing the lock or reporting the first error
		// in original startup order.
		const [gitignoreSettled, tlsSettled, secretSettled, mailSettled, analysisSettled] =
			await Promise.allSettled([
				writePrivate(join(data, '.gitignore'), DEV_GITIGNORE),
				ensureCertificate(data),
				ensureAuthSecret(data),
				createMailSink(data),
				analyzeDeployment(deployment),
			]);
		for (const result of [gitignoreSettled, tlsSettled, secretSettled, mailSettled]) {
			if (result.status === 'rejected') throw result.reason;
		}
		const tls = (
			tlsSettled as PromiseFulfilledResult<Awaited<ReturnType<typeof ensureCertificate>>>
		).value;
		const secret = (
			secretSettled as PromiseFulfilledResult<Awaited<ReturnType<typeof ensureAuthSecret>>>
		).value;
		const mail = (mailSettled as PromiseFulfilledResult<Awaited<ReturnType<typeof createMailSink>>>)
			.value;
		// 3. Both listeners bound before the configuration exists, so the origin is the bound port's.
		const recorded = readDevPorts(data);
		if (recorded && options.port !== undefined && options.port !== recorded.port) {
			throw new HostError([
				{
					code: 'HOST_DEV_PORT_CHANGED',
					key: '--port',
					message: `\`--port\` ${options.port} is not ${recorded.port}, the port \`dev.json\` records: the origin, which the provider and every passkey are bound to, would change.`,
					suggestion: 'Drop `--port`, or remove `dev.json` to change the origin deliberately.',
				},
			]);
		}
		const material = { cert: readFileSync(tls.certificate), key: readFileSync(tls.key) };
		const shell = createHostServer(material);
		servers.push(shell);
		const recordedAt = { recorded: join(data, DEV_FILE) };
		const port = await bindRecorded(
			shell,
			recorded?.port ?? options.port ?? 0,
			recorded ? recordedAt : options.port ? 'flag' : null,
			'shell',
			true
		);
		if (analysisSettled.status === 'rejected') throw analysisSettled.reason;
		const initialAnalysis = analysisSettled.value;
		let sandboxPort: number | undefined;
		let sandbox: Server | undefined;
		if (analysisNeedsSandbox(initialAnalysis)) {
			sandbox = createHostServer(material);
			servers.push(sandbox);
			// A view app added after `dev.json` was written binds a free port and leaves the origin as it is.
			sandboxPort = await bindRecorded(
				sandbox,
				recorded?.sandboxPort ?? 0,
				recorded?.sandboxPort !== undefined ? recordedAt : null,
				'sandbox'
			);
		}
		// A recorded sandbox port is kept while no view app needs it, so its origin stays the same.
		const keptSandbox = sandboxPort ?? recorded?.sandboxPort;
		const ports: DevPorts = { port, ...(keptSandbox ? { sandboxPort: keptSandbox } : {}) };
		if (recorded?.port !== ports.port || recorded?.sandboxPort !== ports.sandboxPort)
			await writeDevPorts(data, ports);
		// 4. The configuration, in memory, from the bound ports. A recorded sandbox port no view app needs is
		// kept in `dev.json`, and served only once one does.
		const { server, origin, sandboxOrigin } = devServerConfig({
			data,
			ports: { port, ...(sandboxPort ? { sandboxPort } : {}) },
			certificate: tls.certificate,
			key: tls.key,
			secret,
			...(options.limits ? { limits: options.limits } : {}),
			...(options.copilot ? { copilot: options.copilot } : {}),
			...(options.discovery ? { discovery: options.discovery } : {}),
			...(options.mcp ? { mcp: options.mcp } : {}),
		});
		const modules = options.modules?.length ? await loadModules(options.modules) : undefined;
		handedOver = true;
		const host = await createLoamHost({
			server,
			deployment,
			dist,
			...(modules ? { modules } : {}),
			[HOST_INTERNALS]: {
				lock,
				servers: { shell, ...(sandbox ? { sandbox } : {}) },
				...(sandboxOrigin ? { sandboxOrigin } : { analysis: initialAnalysis }),
				...(options.rateLimit ? { rateLimit: options.rateLimit } : {}),
				...(options.testOAuth ? { testOAuth: options.testOAuth } : {}),
			},
		});
		// 5. Serving. The host owns the lock and the sockets now, so a failed listen closes it.
		try {
			await host.listen();
		} catch (cause) {
			await host.close().catch(() => {});
			throw cause;
		}
		return {
			host,
			origin,
			sandboxOrigin,
			spki: tls.spki,
			certificate: tls.certificate,
			mail: mail.path,
			data,
		};
	} catch (cause) {
		if (!handedOver) {
			for (const server of servers) if (server.listening) server.close();
			lock.release();
		}
		throw cause;
	}
}
