/**
 * P6-I1 (phase 6 specification, sections 11.2, 14 and 19, "Image" place):
 * Builds `endpoints/loam/packages/host/Containerfile`, verifies its base digest matches the file's
 * pinned `node:26-trixie-slim@sha256:...` layers, checks uncompressed size against section 14's 400 MB
 * ceiling, scans the exported container filesystem for secrets, compilers, package managers and leaked
 * source/server files, boots the container with mounted configuration, secrets and `[tls]` as UID 10001,
 * waits for Docker `HEALTHCHECK` to report healthy through `loam-host health`, and verifies the shell,
 * MCP 401 protected-resource challenge, and clean `SIGTERM` shutdown.
 */

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCa, probeTls } from '../production/support';

const execFileAsync = promisify(execFile);

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../../../../..', import.meta.url)));
const ROOT_PKG_JSON = join(REPO_ROOT, 'package.json');
const CONTAINERFILE = join(REPO_ROOT, 'endpoints/loam/packages/host/Containerfile');
const HOST_PKG_JSON = join(REPO_ROOT, 'endpoints/loam/packages/host/package.json');

const SIZE_BUDGET_BYTES = 400_000_000;
const HOSTNAME = 'loam.example.test';
const AUTH_SECRET = 'p6i1-oci-image-auth-secret-of-at-least-32-bytes!';
const SMTP_URL = 'smtps://mail:465';

// Match an actual PEM private key block (header + base64 body + footer), not header-parser string constants such as `jose`'s.
const PRIVATE_KEY_RE =
	/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]{32,}-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;

const FORBIDDEN_EXACT_BASENAMES = new Set([
	'mounts.json',
	'inbound.json',
	'dev.json',
	'loam.server.toml',
	'loam.deployment.toml',
	'auth.sqlite',
	'loam.sqlite',
	'mail.jsonl',
	'.env',
	'.npmrc',
	'Containerfile',
	'Containerfile.dockerignore',
]);

const FORBIDDEN_PATHS = new Set([
	'usr/local/bin/pnpm',
	'usr/local/bin/npm',
	'usr/local/bin/npx',
	'usr/local/bin/corepack',
	'usr/local/lib/node_modules/npm',
	'usr/local/lib/node_modules/corepack',
	'usr/bin/gcc',
	'usr/bin/cc',
	'usr/bin/make',
]);

interface DockerImageInspect {
	readonly Id: string;
	readonly Size: number;
	readonly RepoDigests?: readonly string[];
	readonly RootFS?: { readonly Type?: string; readonly Layers?: readonly string[] };
	readonly Config?: {
		readonly User?: string;
		readonly ExposedPorts?: Readonly<Record<string, unknown>>;
		readonly Entrypoint?: readonly string[];
		readonly Cmd?: readonly string[];
		readonly Volumes?: Readonly<Record<string, unknown>>;
		readonly Labels?: Readonly<Record<string, string>>;
		readonly Healthcheck?: { readonly Test?: readonly string[] };
	};
}

interface DockerContainerInspect {
	readonly State?: {
		readonly Status?: string;
		readonly Running?: boolean;
		readonly ExitCode?: number;
		readonly Health?: {
			readonly Status?: string;
			readonly Log?: ReadonlyArray<{ readonly ExitCode?: number; readonly Output?: string }>;
		};
	};
}

async function docker(
	args: readonly string[],
	options: { cwd?: string; timeoutMs?: number } = {}
): Promise<{ stdout: string; stderr: string }> {
	const result = await execFileAsync('docker', [...args], {
		cwd: options.cwd ?? REPO_ROOT,
		timeout: options.timeoutMs ?? 120_000,
		maxBuffer: 32 * 1024 * 1024,
	});
	return { stdout: result.stdout, stderr: result.stderr };
}

/**
 * Streams `docker export <container>` and inspects every tar entry (path and regular-file content)
 * without unpacking the image to disk. Handles POSIX ustar, GNU longname (`L`) and PAX extended
 * headers (`x`) so long paths in `node_modules/.pnpm` are read intact.
 */
async function scanExportedContainer(containerId: string): Promise<{
	readonly totalEntries: number;
	readonly exportedBytes: number;
	readonly forbiddenPaths: string[];
	readonly forbiddenBasenames: string[];
	readonly appDistServerFiles: string[];
	readonly appDistHasIndex: boolean;
	readonly sourceDirs: string[];
	readonly tscBinaries: string[];
	readonly privateKeyFiles: string[];
	readonly licenseFiles: string[];
}> {
	return new Promise((resolveScan, rejectScan) => {
		const child = spawn('docker', ['export', containerId], {
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		const stderrChunks: Buffer[] = [];
		child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

		let totalEntries = 0;
		let exportedBytes = 0;
		const forbiddenPaths: string[] = [];
		const forbiddenBasenames: string[] = [];
		const appDistServerFiles: string[] = [];
		let appDistHasIndex = false;
		const sourceDirs: string[] = [];
		const tscBinaries: string[] = [];
		const privateKeyFiles: string[] = [];
		const licenseFiles: string[] = [];

		let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
		let pendingLongName: string | null = null;
		let pendingPaxPath: string | null = null;
		let currentEntry: {
			path: string;
			type: string;
			size: number;
			remaining: number;
			padding: number;
			chunks: Buffer[];
			collectBody: boolean;
		} | null = null;

		const normalizeTarPath = (raw: string): string => raw.replace(/^\.?\//, '').replace(/\/+$/, '');

		const inspectEntryMeta = (path: string, type: string) => {
			totalEntries += 1;
			if (FORBIDDEN_PATHS.has(path)) forbiddenPaths.push(path);
			const base = path.split('/').pop() ?? '';
			if (FORBIDDEN_EXACT_BASENAMES.has(base) || base.startsWith('.env.')) {
				forbiddenBasenames.push(path);
			}
			if (path === 'app/dist/index.html') appDistHasIndex = true;
			if (
				path.startsWith('app/dist/node_modules') ||
				/^app\/dist\/(?:cli|host|secrets|provider|mcp|commands|bootstrap|doctor|health)\.js$/.test(
					path
				)
			) {
				appDistServerFiles.push(path);
			}
			if (
				/^(?:src|app\/src|opt\/loam-host\/src|opt\/loam-host\/node_modules\/\.pnpm\/@lushly-dev\+[^/]+\/node_modules\/@lushly-dev\/[^/]+\/src)(?:\/|$)/.test(
					path
				)
			) {
				sourceDirs.push(path);
			}
			if (/(?:^|\/)\.bin\/tsc$/.test(path)) {
				tscBinaries.push(path);
			}
			if (
				(type === '0' || type === '\0' || type === '1') &&
				path.startsWith('opt/loam-host/node_modules/') &&
				/^licen[cs]e(?:\.[^/]+)?$/i.test(base)
			) {
				licenseFiles.push(path);
			}
		};

		const shouldScanBody = (path: string, size: number): boolean => {
			if (size === 0 || size > 4 * 1024 * 1024) return false;
			if (
				path.startsWith('usr/share/') ||
				path.startsWith('usr/lib/') ||
				path.startsWith('lib/') ||
				path.startsWith('etc/ssl/certs/')
			) {
				return false;
			}
			return true;
		};

		const parsePaxPath = (body: Buffer): string | null => {
			let offset = 0;
			while (offset < body.length) {
				const space = body.indexOf(0x20, offset);
				if (space === -1) break;
				const len = Number.parseInt(body.subarray(offset, space).toString('ascii'), 10);
				if (!Number.isFinite(len) || len <= 0 || offset + len > body.length) break;
				const record = body.subarray(space + 1, offset + len - 1).toString('utf8');
				if (record.startsWith('path=')) return record.slice(5);
				offset += len;
			}
			return null;
		};

		const drain = () => {
			while (true) {
				if (currentEntry) {
					if (currentEntry.remaining > 0) {
						if (buffer.length === 0) return;
						const take = Math.min(currentEntry.remaining, buffer.length);
						if (currentEntry.collectBody) {
							currentEntry.chunks.push(buffer.subarray(0, take));
						}
						buffer = buffer.subarray(take);
						currentEntry.remaining -= take;
						if (currentEntry.remaining > 0) return;
					}
					if (currentEntry.padding > 0) {
						if (buffer.length < currentEntry.padding) return;
						buffer = buffer.subarray(currentEntry.padding);
						currentEntry.padding = 0;
					}
					const finished = currentEntry;
					currentEntry = null;
					if (finished.type === 'L') {
						pendingLongName = Buffer.concat(finished.chunks).toString('utf8').replace(/\0+$/, '');
					} else if (finished.type === 'x') {
						pendingPaxPath = parsePaxPath(Buffer.concat(finished.chunks));
					} else if (finished.collectBody) {
						const body = Buffer.concat(finished.chunks).toString('utf8');
						if (PRIVATE_KEY_RE.test(body)) {
							privateKeyFiles.push(finished.path);
						}
					}
					continue;
				}
				if (buffer.length < 512) return;
				const header = buffer.subarray(0, 512);
				buffer = buffer.subarray(512);
				// Two zero blocks mark end-of-archive.
				if (header.every((byte) => byte === 0)) continue;

				const readStr = (start: number, end: number) =>
					header.subarray(start, end).toString('utf8').replace(/\0.*$/, '');
				const rawName = readStr(0, 100);
				const prefix = readStr(345, 500);
				const type = String.fromCharCode(header[156] || 48);
				const sizeField = readStr(124, 136).trim();
				const size = sizeField ? Number.parseInt(sizeField, 8) : 0;
				const padding = (512 - (size % 512)) % 512;

				if (type === 'L' || type === 'x') {
					currentEntry = {
						path: '',
						type,
						size,
						remaining: size,
						padding,
						chunks: [],
						collectBody: true,
					};
					continue;
				}

				const fullName =
					pendingPaxPath ?? pendingLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
				pendingPaxPath = null;
				pendingLongName = null;

				const path = normalizeTarPath(fullName);
				if (path) inspectEntryMeta(path, type);

				const isRegular = type === '0' || type === '\0';
				const collectBody = isRegular && shouldScanBody(path, size);
				if (size > 0 || padding > 0) {
					currentEntry = {
						path,
						type,
						size,
						remaining: size,
						padding,
						chunks: [],
						collectBody,
					};
				}
			}
		};

		child.stdout.on('data', (chunk: Buffer) => {
			exportedBytes += chunk.length;
			buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
			drain();
		});
		child.on('error', rejectScan);
		child.on('close', (code) => {
			if (code !== 0) {
				rejectScan(
					new Error(
						`docker export failed (exit ${code}): ${Buffer.concat(stderrChunks).toString('utf8')}`
					)
				);
				return;
			}
			drain();
			resolveScan({
				totalEntries,
				exportedBytes,
				forbiddenPaths,
				forbiddenBasenames,
				appDistServerFiles,
				appDistHasIndex,
				sourceDirs,
				tscBinaries,
				privateKeyFiles,
				licenseFiles,
			});
		});
	});
}

describe('P6-I1: the OCI image (sections 11.2 and 14)', () => {
	const runId = randomUUID().slice(0, 8);
	const imageTag = `loam-host-p6-i1:${runId}`;
	const networkName = `loam-p6-i1-net-${runId}`;
	const cfgVol = `loam-p6-i1-cfg-${runId}`;
	const secVol = `loam-p6-i1-sec-${runId}`;
	const dataVol = `loam-p6-i1-data-${runId}`;
	const mailName = `loam-p6-i1-mail-${runId}`;
	const serverName = `loam-p6-i1-srv-${runId}`;
	const cleanups: Array<() => Promise<void>> = [];

	let hostVersion = '';
	let pinnedBaseRef = '';
	let pinnedDigest = '';
	let builtInspect: DockerImageInspect;

	beforeAll(async () => {
		const rootPkg = JSON.parse(await readFile(ROOT_PKG_JSON, 'utf8')) as {
			packageManager?: string;
		};
		const expectedPnpmVersion = /^pnpm@([^+]+)/.exec(rootPkg.packageManager ?? '')?.[1];
		expect(
			expectedPnpmVersion,
			'root package.json declares packageManager pnpm@<version>'
		).toBeTruthy();

		const pkg = JSON.parse(await readFile(HOST_PKG_JSON, 'utf8')) as { version: string };
		hostVersion = pkg.version;

		const containerfileText = await readFile(CONTAINERFILE, 'utf8');
		const pnpmArgMatch = /^ARG\s+PNPM_VERSION=(\S+)$/m.exec(containerfileText);
		expect(
			pnpmArgMatch?.[1],
			'Containerfile PNPM_VERSION must match root package.json packageManager'
		).toBe(expectedPnpmVersion);

		const fromLines = containerfileText
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => /^FROM\s+/i.test(line));
		expect(fromLines.length).toBeGreaterThanOrEqual(2);
		for (const line of fromLines) {
			const match = /^FROM\s+(node:26-trixie-slim@(sha256:[0-9a-f]{64}))(?:\s+AS\s+\S+)?$/i.exec(
				line
			);
			expect(
				match,
				`Containerfile stage must pin node:26-trixie-slim by sha256 digest: ${line}`
			).not.toBeNull();
			if (!pinnedBaseRef) {
				pinnedBaseRef = match?.[1] ?? '';
				pinnedDigest = match?.[2] ?? '';
			} else {
				expect(match?.[1]).toBe(pinnedBaseRef);
			}
		}

		// Build the real OCI image from the repository root.
		await docker(
			[
				'build',
				'-f',
				'endpoints/loam/packages/host/Containerfile',
				'--build-arg',
				`LOAM_REVISION=p6-i1-${runId}`,
				'--build-arg',
				`LOAM_VERSION=${hostVersion}`,
				'-t',
				imageTag,
				'.',
			],
			{ timeoutMs: 900_000 }
		);
		cleanups.push(async () => {
			await docker(['rmi', '-f', imageTag]).catch(() => {});
		});

		const { stdout } = await docker(['image', 'inspect', imageTag]);
		const parsed = JSON.parse(stdout) as DockerImageInspect[];
		expect(parsed).toHaveLength(1);
		builtInspect = parsed[0] as DockerImageInspect;
	}, 960_000);

	afterAll(async () => {
		while (cleanups.length > 0) {
			await cleanups
				.pop()?.()
				.catch(() => {});
		}
	}, 60_000);

	it('P6-I1: pins base digest in Containerfile, matches the built image layers, and carries OCI labels without registry label', async () => {
		// Ensure the pinned base image is inspectable locally so we verify its exact digest and layers.
		await docker(['pull', pinnedBaseRef], { timeoutMs: 120_000 });
		const { stdout: baseOut } = await docker(['image', 'inspect', pinnedBaseRef]);
		const baseInspect = (JSON.parse(baseOut) as DockerImageInspect[])[0];
		expect(baseInspect).toBeDefined();
		expect(
			baseInspect?.RepoDigests?.some((digest) => digest.endsWith(`@${pinnedDigest}`)),
			`Base image RepoDigests should include @${pinnedDigest}`
		).toBe(true);

		const baseLayers = baseInspect?.RootFS?.Layers ?? [];
		const builtLayers = builtInspect.RootFS?.Layers ?? [];
		expect(baseLayers.length).toBeGreaterThan(0);
		expect(builtLayers.slice(0, baseLayers.length)).toEqual(baseLayers);

		// OCI labels and container metadata (11.2, Q1 / D112: no io.modelcontextprotocol.server.name yet).
		const labels = builtInspect.Config?.Labels ?? {};
		expect(labels['org.opencontainers.image.source']).toBe('https://github.com/lushly-dev/afd');
		expect(labels['org.opencontainers.image.revision']).toBe(`p6-i1-${runId}`);
		expect(labels['org.opencontainers.image.version']).toBe(hostVersion);
		expect(labels['org.opencontainers.image.licenses']).toBe('MIT');
		expect(labels['io.modelcontextprotocol.server.name']).toBeUndefined();

		expect(builtInspect.Config?.User).toMatch(/^10001(?::10001)?$/);
		expect(builtInspect.Config?.ExposedPorts).toHaveProperty('8443/tcp');
		expect(builtInspect.Config?.Volumes).toHaveProperty('/data');
		expect(builtInspect.Config?.Entrypoint).toEqual(['node', '/app/bin/loam-host.mjs']);
		expect(builtInspect.Config?.Cmd).toEqual([
			'start',
			'--server',
			'/config/loam.server.toml',
			'--deployment',
			'/config/loam.deployment.toml',
			'--dist',
			'/app/dist',
		]);
		expect(builtInspect.Config?.Healthcheck?.Test).toEqual([
			'CMD',
			'node',
			'/app/bin/loam-host.mjs',
			'health',
			'--server',
			'/config/loam.server.toml',
		]);
		expect(builtInspect.Size).toBeGreaterThan(0);
	}, 120_000);

	it('P6-I1: stays under the 400 MB uncompressed size budget and contains no secrets, private keys, package managers, compilers, source folders, or server code in /app/dist', async () => {
		const { stdout: createdId } = await docker(['create', imageTag]);
		const containerId = createdId.trim();
		cleanups.push(async () => {
			await docker(['rm', '-f', '-v', containerId]).catch(() => {});
		});

		const scan = await scanExportedContainer(containerId);
		const sizeMb = (scan.exportedBytes / 1_000_000).toFixed(2);
		const inspectMb = (builtInspect.Size / 1_000_000).toFixed(2);
		console.log(
			`P6-I1 uncompressed image size: ${sizeMb} MB (${scan.exportedBytes} bytes of ${SIZE_BUDGET_BYTES}; daemon inspect Size ${inspectMb} MB)`
		);
		expect(scan.exportedBytes).toBeGreaterThan(0);
		expect(scan.exportedBytes).toBeLessThanOrEqual(SIZE_BUDGET_BYTES);

		expect(scan.totalEntries).toBeGreaterThan(100);
		expect(scan.appDistHasIndex).toBe(true);
		expect(scan.forbiddenPaths).toEqual([]);
		expect(scan.forbiddenBasenames).toEqual([]);
		expect(scan.appDistServerFiles).toEqual([]);
		expect(scan.sourceDirs).toEqual([]);
		expect(scan.tscBinaries).toEqual([]);
		expect(scan.privateKeyFiles).toEqual([]);
		// Third-party license notices (including LICENSE.md) must remain in the redistributable image.
		expect(scan.licenseFiles.some((file) => /\/better-auth\/LICENSE\.md$/i.test(file))).toBe(true);
		expect(scan.licenseFiles.some((file) => /\/jose\/LICENSE\.md$/i.test(file))).toBe(true);
	}, 120_000);

	it('P6-I1: runs as UID 10001, reaches HEALTHCHECK healthy through loam-host health, serves the shell and MCP 401 with mounted config and [tls], and exits cleanly on SIGTERM', async () => {
		const root = await mkdtemp(join(tmpdir(), 'loam-p6-i1-'));
		cleanups.push(() => rm(root, { recursive: true, force: true }));

		const ca = await createTestCa(root);
		const serverLeaf = await ca.issueLeaf(root, 'loam', HOSTNAME);
		const mailLeaf = await ca.issueLeaf(root, 'mail', 'mail');

		const stagingDir = join(root, 'stage');
		await chmod(root, 0o755);
		const configStage = join(stagingDir, 'config');
		const secretsStage = join(stagingDir, 'secrets');
		const mailStage = join(stagingDir, 'mail');
		await Promise.all(
			[configStage, secretsStage, mailStage].map((dir) => mkdir(dir, { recursive: true }))
		);

		await writeFile(join(configStage, 'fullchain.pem'), await readFile(serverLeaf.fullchainPath));
		await writeFile(join(configStage, 'ca.pem'), ca.caCert);
		await writeFile(
			join(configStage, 'loam.deployment.toml'),
			[
				'deployment_version = 4',
				'',
				'[workspace]',
				'id = "acme"',
				'name = "Acme"',
				'',
				'[site]',
				'base_path = "/loam/"',
				'',
				'[host]',
				'kind = "hosted"',
				'',
				'[identity]',
				'mode = "provider"',
				'organization = "acme"',
				'methods = ["password"]',
				'',
				'[apps]',
			].join('\n')
		);
		await writeFile(
			join(configStage, 'loam.server.toml'),
			[
				'server_version = 1',
				`origin = "https://${HOSTNAME}:8443"`,
				'listen = "0.0.0.0:8443"',
				'data = "/data"',
				'',
				'[tls]',
				'cert_file = "/config/fullchain.pem"',
				'key_file = "/run/secrets/privkey.pem"',
				'',
				'[auth]',
				'secret_file = "/run/secrets/auth-secret"',
				'',
				'[mail]',
				'transport = "smtp"',
				'from = "Acme Loam <loam@example.test>"',
				'smtp_url_file = "/run/secrets/smtp-url"',
			].join('\n')
		);

		await writeFile(join(secretsStage, 'privkey.pem'), await readFile(serverLeaf.keyPath));
		await writeFile(join(secretsStage, 'auth-secret'), AUTH_SECRET);
		await writeFile(join(secretsStage, 'smtp-url'), SMTP_URL);

		// Minimal in-network TLS SMTP sink (using the pinned base image, zero extra pulls) for bootstrap.
		await writeFile(join(mailStage, 'cert.pem'), await readFile(mailLeaf.fullchainPath));
		await writeFile(join(mailStage, 'key.pem'), await readFile(mailLeaf.keyPath));
		await writeFile(
			join(mailStage, 'smtps.mjs'),
			[
				"import { readFileSync } from 'node:fs';",
				"import { createServer } from 'node:tls';",
				"const server = createServer({ cert: readFileSync('/mail/cert.pem'), key: readFileSync('/mail/key.pem') }, (sock) => {",
				"  sock.write('220 mail.test ESMTP\\r\\n');",
				"  let buf = '';",
				'  let inData = false;',
				"  sock.on('data', (chunk) => {",
				"    buf += chunk.toString('utf8');",
				'    while (true) {',
				'      const nl = buf.indexOf("\\n");',
				'      if (nl === -1) break;',
				'      const line = buf.slice(0, nl).replace(/\\r$/, "");',
				'      buf = buf.slice(nl + 1);',
				'      if (inData) {',
				"        if (line === '.') { inData = false; console.log('MAIL_ACCEPTED'); sock.write('250 OK\\r\\n'); }",
				'        continue;',
				'      }',
				'      const upper = line.toUpperCase();',
				"      if (upper.startsWith('EHLO') || upper.startsWith('HELO')) sock.write('250 mail.test\\r\\n');",
				"      else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO') || upper.startsWith('RSET') || upper.startsWith('NOOP')) sock.write('250 OK\\r\\n');",
				"      else if (upper === 'DATA') { inData = true; sock.write('354 End data with <CR><LF>.<CR><LF>\\r\\n'); }",
				"      else if (upper === 'QUIT') { sock.write('221 Bye\\r\\n'); sock.end(); }",
				"      else sock.write('250 OK\\r\\n');",
				'    }',
				'  });',
				'});',
				"server.listen(465, '0.0.0.0', () => console.log('SMTPS_READY'));",
			].join('\n')
		);

		// Create private network and named volumes so UID 10001 owns /data (0700) and /run/secrets (0400).
		await docker(['network', 'create', networkName]);
		cleanups.push(async () => {
			await docker(['network', 'rm', networkName]).catch(() => {});
		});
		for (const vol of [cfgVol, secVol, dataVol]) {
			await docker(['volume', 'create', vol]);
			cleanups.push(async () => {
				await docker(['volume', 'rm', '-f', vol]).catch(() => {});
			});
		}

		// Populate volumes with UID 10001 ownership and mode 0400 on secrets / 0700 on /data (section 11.2).
		await docker([
			'run',
			'--rm',
			'--user',
			'0:0',
			'--entrypoint',
			'sh',
			'-v',
			`${stagingDir}:/stage:ro`,
			'-v',
			`${cfgVol}:/config`,
			'-v',
			`${secVol}:/run/secrets`,
			'-v',
			`${dataVol}:/data`,
			imageTag,
			'-c',
			'cp /stage/config/* /config/ && chown 10001:10001 /config/* && chmod 0644 /config/* && cp /stage/secrets/* /run/secrets/ && chown 10001:10001 /run/secrets/* && chmod 0400 /run/secrets/* && chown 10001:10001 /data && chmod 0700 /data',
		]);

		// Start the in-network TLS SMTP sink container for bootstrap.
		await docker([
			'run',
			'-d',
			'--name',
			mailName,
			'--network',
			networkName,
			'--network-alias',
			'mail',
			'-v',
			`${mailStage}:/mail:ro`,
			pinnedBaseRef,
			'node',
			'/mail/smtps.mjs',
		]);
		cleanups.push(async () => {
			await docker(['rm', '-f', mailName]).catch(() => {});
		});
		await expect
			.poll(async () => (await docker(['logs', mailName])).stdout, { timeout: 15_000 })
			.toContain('SMTPS_READY');

		// 1. Run `bootstrap` in the built image as default UID 10001.
		const boot = await docker([
			'run',
			'--rm',
			'--network',
			networkName,
			'-e',
			'NODE_EXTRA_CA_CERTS=/config/ca.pem',
			'-v',
			`${cfgVol}:/config:ro`,
			'-v',
			`${secVol}:/run/secrets:ro`,
			'-v',
			`${dataVol}:/data`,
			imageTag,
			'bootstrap',
			'--server',
			'/config/loam.server.toml',
			'--deployment',
			'/config/loam.deployment.toml',
			'--slug',
			'acme',
			'--name',
			'Acme',
			'--owner-email',
			'owner@acme.test',
		]);
		const bootResult = JSON.parse(boot.stdout) as { success?: boolean };
		expect(bootResult.success, boot.stdout + boot.stderr).toBe(true);
		expect((await docker(['logs', mailName])).stdout).toContain('MAIL_ACCEPTED');

		await docker(['rm', '-f', mailName]);

		// 2. Start the container with its default ENTRYPOINT, CMD, USER (10001) and HEALTHCHECK.
		await docker([
			'run',
			'-d',
			'--name',
			serverName,
			'-p',
			'127.0.0.1:0:8443',
			'-v',
			`${cfgVol}:/config:ro`,
			'-v',
			`${secVol}:/run/secrets:ro`,
			'-v',
			`${dataVol}:/data`,
			imageTag,
		]);
		cleanups.push(async () => {
			await docker(['rm', '-f', serverName]).catch(() => {});
		});

		// 3. Confirm runtime UID/GID inside the live container is 10001:10001.
		expect((await docker(['exec', serverName, 'id', '-u'])).stdout.trim()).toBe('10001');
		expect((await docker(['exec', serverName, 'id', '-g'])).stdout.trim()).toBe('10001');

		// 4. Wait for Docker's own HEALTHCHECK (`loam-host health`) to mark the container healthy.
		await expect
			.poll(
				async () => {
					const { stdout } = await docker(['inspect', serverName]);
					const info = (JSON.parse(stdout) as DockerContainerInspect[])[0];
					return info?.State?.Health?.Status ?? 'unknown';
				},
				{ timeout: 45_000, interval: 1_000 }
			)
			.toBe('healthy');

		const { stdout: inspectOut } = await docker(['inspect', serverName]);
		const healthLog =
			(JSON.parse(inspectOut) as DockerContainerInspect[])[0]?.State?.Health?.Log ?? [];
		const passingProbe = healthLog.find((entry) => entry.ExitCode === 0);
		expect(
			passingProbe,
			'HEALTHCHECK must record at least one exit-0 loam-host health probe'
		).toBeDefined();
		expect(JSON.parse(passingProbe?.Output ?? '{}')).toMatchObject({
			success: true,
			data: { ok: true, status: 200 },
		});

		// 5. Probe the published HTTPS port for the shell, MCP 401 challenge, protected resource metadata, and Host gate.
		const portOut = (await docker(['port', serverName, '8443/tcp'])).stdout.trim();
		const hostPort = Number.parseInt(portOut.split(':').pop() ?? '', 10);
		expect(
			Number.isInteger(hostPort) && hostPort > 0,
			`unexpected docker port output: ${portOut}`
		).toBe(true);

		const shellRes = await probeTls({
			port: hostPort,
			hostname: HOSTNAME,
			hostHeader: `${HOSTNAME}:8443`,
			path: '/loam/',
			ca: ca.caCert,
			headers: { accept: 'text/html' },
		});
		expect(shellRes.status).toBe(200);
		expect(String(shellRes.headers['content-type'])).toContain('text/html');
		expect(String(shellRes.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
		expect(shellRes.headers['strict-transport-security']).toBe('max-age=31536000');
		expect(shellRes.body).toContain('assets/');

		const mcpRes = await probeTls({
			port: hostPort,
			hostname: HOSTNAME,
			hostHeader: `${HOSTNAME}:8443`,
			path: '/loam/mcp',
			method: 'POST',
			ca: ca.caCert,
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
		});
		expect(mcpRes.status).toBe(401);
		expect(String(mcpRes.headers['www-authenticate'])).toContain(
			`resource_metadata="https://${HOSTNAME}:8443/.well-known/oauth-protected-resource/loam/mcp"`
		);
		expect(String(mcpRes.headers['cache-control'])).toContain('no-store');

		const prmRes = await probeTls({
			port: hostPort,
			hostname: HOSTNAME,
			hostHeader: `${HOSTNAME}:8443`,
			path: '/.well-known/oauth-protected-resource/loam/mcp',
			ca: ca.caCert,
		});
		expect(prmRes.status).toBe(200);
		expect(JSON.parse(prmRes.body)).toMatchObject({
			resource: `https://${HOSTNAME}:8443/loam/mcp`,
		});

		const misdirected = await probeTls({
			port: hostPort,
			hostname: HOSTNAME,
			hostHeader: 'evil.example.test:8443',
			path: '/loam/',
			ca: ca.caCert,
		});
		expect(misdirected.status).toBe(421);

		// 6. Verify container logs contain no secrets.
		const containerLogs = await docker(['logs', serverName]);
		const allLogs = `${containerLogs.stdout}\n${containerLogs.stderr}`;
		expect(allLogs).not.toContain(AUTH_SECRET);
		expect(allLogs).not.toContain(SMTP_URL);
		expect(PRIVATE_KEY_RE.test(allLogs)).toBe(false);

		// 7. Stop cleanly with SIGTERM and verify exit code 0.
		await docker(['stop', '--time', '15', serverName]);
		const { stdout: stoppedOut } = await docker(['inspect', serverName]);
		const stopped = (JSON.parse(stoppedOut) as DockerContainerInspect[])[0];
		expect(stopped?.State?.Running).toBe(false);
		expect(stopped?.State?.ExitCode).toBe(0);
	}, 120_000);
});
