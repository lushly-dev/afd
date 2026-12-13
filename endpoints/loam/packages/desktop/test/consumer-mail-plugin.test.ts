/**
 * P8-C1 (phase 8 specification, 4.2, 5 T6, 6.1; D243): first-consumer managed `.loam-plugin` proof
 * with Mail alongside a second independent app-only `.loam-plugin` in one desktop session.
 *
 * Proves:
 * - Mail stages from `endpoints/loam/plugins/mail/` with the runner's freshly built `loam-mail`
 *   (`--features test-doubles`) and real SHA-256, checks with `loam plugin check`, and packs with
 *   `loam plugin pack` into `mail.loam-plugin`.
 * - A second independent app (`pocket`, scaffolded via `loam app new` with a `[[skills]]` entry)
 *   builds offline, packs via `loam app pack`, wraps in an app-only `loam-plugin.toml`, checks
 *   with `loam plugin check`, and packs into `pocket.loam-plugin`.
 * - Both archives install into a fresh managed-mode `loam-desktop` profile via
 *   `loam-desktop plugin install` (zero hand-edited deployment files, unchanged `apply_clean_env`,
 *   zero Loam core changes): Mail pairs, starts under supervision, passes `/health` proof, and
 *   mounts on MCP 2026-07-28 alongside `mailapp` and `pocket`.
 * - In one desktop session: the person reads a seeded thread in `mailapp`, sends a reply through
 *   Loam's shell confirmation preview (refused to agents, sent once to scripted SMTP on confirm),
 *   runs `pocket-ping` in the second app, reads `use-loam` and `pocket/pocket-guide` over
 *   `loam-inbound` (`P8-S3`), and leaves zero secrets or bearer tokens in page, store, site, or logs.
 */

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
	chmod,
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { appCheck, appNew, appPack, pluginCheck, pluginPack } from '@lushly-dev/loam-cli';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mailBinary } from './fixtures/mail-engine';
import {
	binary,
	type CommandResultLike,
	type Desktop,
	LOAM,
	openDesktop,
	pageText,
	storedText,
	untilInstance,
} from './harness';
import { type Connection, call as inboundCall, rpc, untilConnection, untilReady } from './inbound';

const DESKTOP_PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const DESKTOP_NODE_MODULES = join(DESKTOP_PACKAGE, 'node_modules');
const VITE_BIN = join(DESKTOP_NODE_MODULES, 'vite/bin/vite.js');
const SYMLINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

/** Matches `SEED_PASSWORD` in `endpoints/loam/plugins/mail/engine/src/doubles/world.rs`. */
const SEED_PASSWORD = 'test-world-password';
/** Unique body not present in any seed, proving the preview and SMTP delivery carry this draft. */
const REPLY_BODY = 'Managed plugin P8-C1 invoice copy attached.';

interface TestWorldOutputs {
	seed: string;
	home: string;
	endpoints: string;
	secrets: string;
	agentToken: string;
	approverToken: string;
	received: string;
}

interface TestWorldHandle {
	outputs: TestWorldOutputs;
	stderr: string[];
	received(): Promise<Array<{ kind: string; to?: string[] }>>;
	close(): Promise<void>;
}

interface PromptOverlay {
	overlayId: string;
	kind: string;
	for?: { kind: string; command?: string; preview?: { command: string; data?: unknown } };
}

type MailAction = 'found' | 'ready' | 'sent' | 'state' | 'type' | 'press';

function runnerTarget(): string {
	if (process.platform === 'linux' && process.arch === 'x64') return 'linux-x64';
	if (process.platform === 'linux' && process.arch === 'arm64') return 'linux-arm64';
	if (process.platform === 'win32' && process.arch === 'x64') return 'windows-x64';
	if (process.platform === 'win32' && process.arch === 'arm64') return 'windows-arm64';
	if (process.platform === 'darwin' && process.arch === 'arm64') return 'darwin-arm64';
	if (process.platform === 'darwin' && process.arch === 'x64') return 'darwin-x64';
	throw new Error(`Unsupported runner target: ${process.platform}-${process.arch}`);
}

/**
 * Isolated platform application-data base that survives `apply_clean_env` unchanged so
 * `loam-mail`'s `Home::resolve` finds the seeded test-world home without custom env vars.
 */
function isolatedMailHome(base: string): { env: Record<string, string>; mailHome: string } {
	if (process.platform === 'win32') {
		return {
			env: { LOCALAPPDATA: base },
			mailHome: join(base, 'loam-mail'),
		};
	}
	if (process.platform === 'darwin') {
		return {
			env: { HOME: base },
			mailHome: join(base, 'Library', 'Application Support', 'loam-mail'),
		};
	}
	return {
		env: { XDG_DATA_HOME: base },
		mailHome: join(base, 'loam-mail'),
	};
}

function lineOf<T>(
	child: ChildProcess,
	lines: Interface,
	match: (line: string) => T | undefined,
	what: string
): Promise<T> {
	return new Promise((resolve, reject) => {
		const settle = () => {
			clearTimeout(timer);
			lines.off('line', onLine);
			child.off('error', onError);
			child.off('exit', onExit);
		};
		const fail = (error: Error) => {
			settle();
			reject(error);
		};
		const onError = (cause: Error) => fail(new Error(`${what} did not start: ${cause.message}`));
		const onExit = (code: number | null) => fail(new Error(`${what} exited with ${code}`));
		const timer = setTimeout(() => fail(new Error(`${what} did not start in 60 s`)), 60_000);
		const onLine = (line: string) => {
			let found: T | undefined;
			try {
				found = match(line);
			} catch (cause) {
				fail(new Error(`${what} printed a malformed line: ${String(cause)}`));
				return;
			}
			if (found !== undefined) {
				settle();
				resolve(found);
			}
		};
		lines.on('line', onLine);
		child.once('error', onError);
		child.once('exit', onExit);
	});
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
	child.kill('SIGTERM');
	let timer: NodeJS.Timeout | undefined;
	await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, 5_000)))]);
	clearTimeout(timer);
	if (child.exitCode === null && child.signalCode === null) {
		child.kill('SIGKILL');
		await exited;
	}
}

/** Starts `loam-mail test-world` seeding `mailHome` and writes `<mailHome>/test-doubles.json`. */
async function startTestWorld(mailHome: string, outDir: string): Promise<TestWorldHandle> {
	const bin = mailBinary();
	if (!existsSync(bin)) {
		throw new Error(
			`${bin} is not built: run \`cargo build --locked --features test-doubles --bin loam-mail\` in plugins/mail/engine, or set LOAM_MAIL_BINARY`
		);
	}
	await mkdir(mailHome, { recursive: true });
	await mkdir(outDir, { recursive: true });
	const stderr: string[] = [];
	const world = spawn(
		bin,
		['test-world', '--seed', 'loam-desktop', '--home', mailHome, '--out', outDir],
		{
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, LOAM_MAIL_HOME: mailHome },
		}
	);
	try {
		createInterface({ input: world.stderr as Readable }).on('line', (line) => stderr.push(line));
		const outputs = await lineOf(
			world,
			createInterface({ input: world.stdout as Readable }),
			(line) => (line.trim().startsWith('{') ? (JSON.parse(line) as TestWorldOutputs) : undefined),
			'loam-mail test-world'
		);
		const fixturePath = join(mailHome, 'test-doubles.json');
		await writeFile(
			fixturePath,
			`${JSON.stringify({ endpoints: outputs.endpoints, secrets: outputs.secrets })}\n`,
			{ mode: 0o600 }
		);
		return {
			outputs,
			stderr,
			async received() {
				const text = await readFile(outputs.received, 'utf8');
				return text
					.split('\n')
					.filter((line) => line.trim() !== '')
					.map((line) => JSON.parse(line) as { kind: string; to?: string[] })
					.filter((entry) => entry.kind === 'smtp');
			},
			async close() {
				await stopProcess(world);
			},
		};
	} catch (cause) {
		await stopProcess(world);
		throw cause;
	}
}

async function sha256File(path: string): Promise<string> {
	const bytes = await readFile(path);
	return createHash('sha256').update(bytes).digest('hex');
}

/** Stages `endpoints/loam/plugins/mail/` with this runner's built `loam-mail` binary and packs `.loam-plugin`. */
async function buildMailPluginArchive(scratch: string): Promise<string> {
	const target = runnerTarget();
	const artifactName = process.platform === 'win32' ? 'loam-mail.exe' : 'loam-mail';
	const artifactRel = `engines/${target}/${artifactName}`;
	const mailSrc = join(scratch, 'mail-plugin-src');
	await mkdir(join(mailSrc, 'apps'), { recursive: true });
	await mkdir(join(mailSrc, 'engines', target), { recursive: true });

	const packedMount = await appPack({
		dir: join(LOAM, 'plugins/mail/mount'),
		out: join(mailSrc, 'apps/mail'),
	});
	if (!packedMount.out) {
		throw new Error(`mail mount appPack failed: ${JSON.stringify(packedMount.report.refusals)}`);
	}
	const packedApp = await appPack({
		dir: join(LOAM, 'plugins/mail/app'),
		out: join(mailSrc, 'apps/mailapp'),
	});
	if (!packedApp.out) {
		throw new Error(`mailapp appPack failed: ${JSON.stringify(packedApp.report.refusals)}`);
	}

	const destBinary = join(mailSrc, 'engines', target, artifactName);
	await copyFile(mailBinary(), destBinary);
	if (process.platform !== 'win32') await chmod(destBinary, 0o755);
	const engineSha = await sha256File(destBinary);

	const template = await readFile(join(LOAM, 'plugins/mail/loam-plugin.toml'), 'utf8');
	const artifactBlock =
		/\[engine\.artifacts\."darwin-arm64"\]\r?\npath = "[^"]+"\r?\nsha256 = "[0-9a-f]{64}"/;
	if (!artifactBlock.test(template)) {
		throw new Error(
			'Could not locate [engine.artifacts."darwin-arm64"] block in mail loam-plugin.toml'
		);
	}
	const stagedManifest = template.replace(
		artifactBlock,
		`[engine.artifacts."${target}"]\npath = "${artifactRel}"\nsha256 = "${engineSha}"`
	);
	await writeFile(join(mailSrc, 'loam-plugin.toml'), stagedManifest, 'utf8');

	const checked = await pluginCheck({ dir: mailSrc });
	if (!checked.ok) {
		throw new Error(`mail pluginCheck failed: ${JSON.stringify(checked.refusals)}`);
	}
	const archiveOut = join(scratch, 'mail.loam-plugin');
	const packed = await pluginPack({ dir: mailSrc, out: archiveOut });
	if (!packed.out) {
		throw new Error(`mail pluginPack failed: ${JSON.stringify(packed.report.refusals)}`);
	}
	return packed.out;
}

/** Links workspace packages offline so a scaffolded `loam app new` app builds via local Vite. */
async function linkOfflineToolchain(appDir: string): Promise<void> {
	const nm = join(appDir, 'node_modules');
	const scope = join(nm, '@lushly-dev');
	await mkdir(scope, { recursive: true });
	await symlink(join(DESKTOP_NODE_MODULES, 'vite'), join(nm, 'vite'), SYMLINK_TYPE);
	await symlink(join(DESKTOP_NODE_MODULES, 'zod'), join(nm, 'zod'), SYMLINK_TYPE);
	await symlink(
		join(DESKTOP_NODE_MODULES, '@lushly-dev/loam-cli'),
		join(scope, 'loam-cli'),
		SYMLINK_TYPE
	);
	await symlink(
		join(DESKTOP_NODE_MODULES, '@lushly-dev/afd-core'),
		join(scope, 'afd-core'),
		SYMLINK_TYPE
	);
	await symlink(join(LOAM, 'packages/sdk'), join(scope, 'loam-sdk'), SYMLINK_TYPE);
}

/** Scaffolds a second independent consumer app (`pocket`) with `[[skills]]` and packs an app-only `.loam-plugin`. */
async function buildPocketPluginArchive(scratch: string): Promise<string> {
	const appDir = join(scratch, 'pocket-app');
	await appNew({
		dir: appDir,
		id: 'pocket',
		kind: 'native',
	});
	const manifestPath = join(appDir, 'loam-app.toml');
	const baseManifest = await readFile(manifestPath, 'utf8');
	await writeFile(
		manifestPath,
		`${baseManifest.trimEnd()}\n\n[[skills]]\nname = "pocket-guide"\npath = "skills/pocket-guide"\n`,
		'utf8'
	);
	await mkdir(join(appDir, 'skills/pocket-guide'), { recursive: true });
	await writeFile(
		join(appDir, 'skills/pocket-guide/SKILL.md'),
		[
			'---',
			'name: pocket-guide',
			'description: Guidance for the Pocket consumer app installed beside Mail.',
			'---',
			'',
			'# Pocket guide',
			'',
			'Run `pocket-ping` to confirm the Pocket consumer plugin is active.',
			'',
		].join('\n'),
		'utf8'
	);

	await linkOfflineToolchain(appDir);
	const built = spawnSync(process.execPath, [VITE_BIN, 'build'], {
		cwd: appDir,
		encoding: 'utf8',
		timeout: 60_000,
	});
	if (built.status !== 0) {
		throw new Error(
			`pocket vite build failed (${built.status}):\n${built.stdout}\n${built.stderr}`
		);
	}

	const checkedApp = await appCheck({ dir: appDir });
	if (!checkedApp.ok) {
		throw new Error(`pocket appCheck failed: ${JSON.stringify(checkedApp.refusals)}`);
	}

	const pluginSrc = join(scratch, 'pocket-plugin-src');
	await mkdir(join(pluginSrc, 'apps'), { recursive: true });
	const packedApp = await appPack({ dir: appDir, out: join(pluginSrc, 'apps/pocket') });
	if (!packedApp.out) {
		throw new Error(`pocket appPack failed: ${JSON.stringify(packedApp.report.refusals)}`);
	}
	await writeFile(
		join(pluginSrc, 'loam-plugin.toml'),
		[
			'plugin_manifest_version = 1',
			'',
			'[plugin]',
			'id = "pocket"',
			'title = "Pocket"',
			'version = "0.1.0"',
			'description = "Second independent consumer plugin for P8-C1."',
			'',
			'[[apps]]',
			'id = "pocket"',
			'path = "apps/pocket"',
			'',
		].join('\n'),
		'utf8'
	);

	const checkedPlugin = await pluginCheck({ dir: pluginSrc });
	if (!checkedPlugin.ok) {
		throw new Error(`pocket pluginCheck failed: ${JSON.stringify(checkedPlugin.refusals)}`);
	}
	const archiveOut = join(scratch, 'pocket.loam-plugin');
	const packedPlugin = await pluginPack({ dir: pluginSrc, out: archiveOut });
	if (!packedPlugin.out) {
		throw new Error(`pocket pluginPack failed: ${JSON.stringify(packedPlugin.report.refusals)}`);
	}
	return packedPlugin.out;
}

/** Runs `loam-desktop plugin <args...>` in an isolated profile with custom Mail env vars stripped. */
function runDesktopPluginCli(
	args: string[],
	dataDir: string,
	serviceDir: string,
	mailEnv: Record<string, string>
): {
	status: number | null;
	stdout: string;
	stderr: string;
	json?: { ok: boolean; data?: unknown; error?: unknown };
} {
	const desktopBin = binary();
	if (!existsSync(desktopBin)) {
		throw new Error(
			`${desktopBin} is not built: run \`pnpm -F @lushly-dev/loam-desktop build:app\``
		);
	}
	const env: NodeJS.ProcessEnv = { ...process.env };
	// Remove case-insensitive matches (Windows env keys may differ in casing, e.g. `LocalAppData`)
	// before applying isolated overrides and stripping custom Mail env vars.
	const stripUpper = new Set([
		...Object.keys(mailEnv).map((k) => k.toUpperCase()),
		'LOAM_DESKTOP_DATA_DIR',
		'LOAM_TEST_SERVICE_DIR',
		'LOAM_TEST_ALLOW_TEST_DOUBLES',
		'LOAM_MAIL_HOME',
		'LOAM_MAIL_TEST_ENDPOINTS',
		'LOAM_MAIL_TEST_SECRETS',
	]);
	for (const key of Object.keys(env)) {
		if (stripUpper.has(key.toUpperCase())) delete env[key];
	}
	Object.assign(env, mailEnv, {
		LOAM_DESKTOP_DATA_DIR: dataDir,
		LOAM_TEST_SERVICE_DIR: serviceDir,
		LOAM_TEST_ALLOW_TEST_DOUBLES: '1',
	});

	const run = spawnSync(desktopBin, ['plugin', ...args], {
		encoding: 'utf8',
		env,
		timeout: 120_000,
	});
	let json: { ok: boolean; data?: unknown; error?: unknown } | undefined;
	try {
		const trimmed = run.stdout.trim();
		if (trimmed.startsWith('{')) {
			json = JSON.parse(trimmed) as { ok: boolean; data?: unknown; error?: unknown };
		}
	} catch {
		// Leave `json` undefined; caller asserts exit code and raw output.
	}
	return { status: run.status, stdout: run.stdout, stderr: run.stderr, json };
}

async function filesUnder(directory: string): Promise<string[]> {
	if (!existsSync(directory)) return [];
	const texts: string[] = [];
	for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
		if (entry.isFile()) {
			texts.push(await readFile(join(entry.parentPath, entry.name), 'latin1'));
		}
	}
	return texts;
}

function dataOf<T>(result: CommandResultLike): T {
	if (!result.success) throw new Error(JSON.stringify(result.error));
	return result.data as T;
}

describe('P8-C1: first-consumer managed .loam-plugin proof with Mail and a second app', () => {
	let scratch = '';
	let dataDir = '';
	let serviceDir = '';
	let mailEnv: Record<string, string> = {};
	let world: TestWorldHandle;
	let desktop: Desktop;
	let connection: Connection;
	let installMailOutput = { stdout: '', stderr: '' };
	let installPocketOutput = { stdout: '', stderr: '' };
	const installedPlugins: string[] = [];

	const until = async <T>(
		check: () => Promise<T | undefined>,
		what: string,
		timeoutMs = 30_000,
		note?: () => Promise<string | undefined>
	): Promise<T> => {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const value = await check();
			if (value !== undefined) return value;
			if (Date.now() > deadline) {
				const detail = await note?.().catch(() => undefined);
				throw new Error(
					detail ? `timed out waiting for ${what} (${detail})` : `timed out waiting for ${what}`
				);
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	};

	const inMailApp = async <T>(
		action: MailAction,
		selector = '',
		value = ''
	): Promise<T | undefined> => {
		const answer = await desktop.browser.execute(
			(act: MailAction, sel: string, val: string) => {
				const deep = (root: Document | ShadowRoot, wanted: string): Element | null => {
					const found = root.querySelector(wanted);
					if (found) return found;
					for (const each of root.querySelectorAll('*')) {
						const inner = each.shadowRoot ? deep(each.shadowRoot, wanted) : null;
						if (inner) return inner;
					}
					return null;
				};
				const reply = deep(document, 'mail-reply') as
					| (HTMLElement & {
							phase?: string;
							to?: string;
							noticeText?: string;
							changing?: boolean;
							waitingBusy?: boolean;
							screeningBusy?: boolean;
							storiesBusy?: boolean;
							replysetBusy?: boolean;
					  })
					| null;
				if (act === 'state') {
					return JSON.stringify({
						found: Boolean(reply),
						phase: reply?.phase ?? null,
						to: reply?.to ?? null,
						notice: reply?.noticeText ?? null,
					});
				}
				if (!reply) return null;
				if (act === 'found') return reply.shadowRoot?.querySelector('.thread-id') ? true : null;
				if (act === 'ready') return reply.phase === 'ready' ? (reply.to ?? '') : null;
				if (act === 'sent') return reply.phase === 'sent' ? (reply.noticeText ?? '') : null;
				const target = reply.shadowRoot?.querySelector(sel) as
					| (HTMLElement & { value?: string; disabled?: boolean })
					| null;
				if (!target) return null;
				const idle =
					!reply.changing &&
					!reply.waitingBusy &&
					!reply.screeningBusy &&
					!reply.storiesBusy &&
					!reply.replysetBusy;
				const enabled = idle && !target.disabled && !target.hasAttribute('disabled');
				const editable = enabled && !target.hasAttribute('readonly');
				if (act === 'type') {
					if (!editable) return null;
					target.value = val;
					target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
					return true;
				}
				if (!enabled) return null;
				target.click();
				return true;
			},
			action,
			selector,
			value
		);
		return answer === null ? undefined : (answer as T);
	};

	const mailState = () => inMailApp<string>('state');
	const mailType = (selector: string, value: string) =>
		until(() => inMailApp<boolean>('type', selector, value), `type ${selector}`, 15_000, mailState);
	const mailPress = (selector: string) =>
		until(() => inMailApp<boolean>('press', selector), `press ${selector}`, 15_000, mailState);

	const confirmationPrompts = async (): Promise<PromptOverlay[]> => {
		const listed = dataOf<{ overlays: PromptOverlay[] }>(await desktop.call('overlay-list'));
		return listed.overlays.filter(
			(overlay) => overlay.kind === 'prompt' && overlay.for?.kind === 'confirmation'
		);
	};

	beforeAll(async () => {
		scratch = await mkdtemp(join(tmpdir(), 'loam-p8-c1-'));
		dataDir = join(scratch, 'desktop-data');
		serviceDir = join(dataDir, 'test-services');

		const isolated = isolatedMailHome(join(scratch, 'mail-data-home'));
		mailEnv = isolated.env;

		world = await startTestWorld(isolated.mailHome, join(scratch, 'world-out'));

		const [mailArchive, pocketArchive] = await Promise.all([
			buildMailPluginArchive(scratch),
			buildPocketPluginArchive(scratch),
		]);

		const cliFailureSummary = (
			op: string,
			id: string,
			res: { status: number | null; json?: { ok: boolean; error?: unknown } }
		) => {
			const code =
				res.json?.error && typeof res.json.error === 'object' && 'code' in res.json.error
					? String((res.json.error as { code?: unknown }).code)
					: 'unknown';
			return `${op} ${id} failed (status=${res.status}, ok=${res.json?.ok}, code=${code})`;
		};

		const installMail = (() => {
			installedPlugins.push('mail');
			return runDesktopPluginCli(
				['install', mailArchive, '--yes', '--allow-file-fallback', '--json'],
				dataDir,
				serviceDir,
				mailEnv
			);
		})();
		installMailOutput = { stdout: installMail.stdout, stderr: installMail.stderr };
		expect(
			installMail.status === 0 && installMail.json?.ok === true,
			cliFailureSummary('install', 'mail', installMail)
		).toBe(true);

		const installPocket = (() => {
			installedPlugins.push('pocket');
			return runDesktopPluginCli(
				['install', pocketArchive, '--yes', '--allow-file-fallback', '--json'],
				dataDir,
				serviceDir,
				mailEnv
			);
		})();
		installPocketOutput = { stdout: installPocket.stdout, stderr: installPocket.stderr };
		expect(
			installPocket.status === 0 && installPocket.json?.ok === true,
			cliFailureSummary('install', 'pocket', installPocket)
		).toBe(true);

		await mkdir(join(dataDir, 'webview'), { recursive: true });
		desktop = await openDesktop({ data: dataDir });
		await untilInstance(desktop, 'mail', 'ready');

		connection = await untilConnection(desktop.data);
		await untilReady(connection);
	}, 300_000);

	afterAll(async () => {
		const failures: string[] = [];
		try {
			await desktop?.close();
		} catch (cause) {
			failures.push(`desktop.close(): ${cause instanceof Error ? cause.message : String(cause)}`);
		}
		let allUninstalled = true;
		for (const id of [...installedPlugins].reverse()) {
			try {
				const res = runDesktopPluginCli(
					['uninstall', id, '--yes', '--json'],
					dataDir,
					serviceDir,
					mailEnv
				);
				const data = res.json?.data as
					| { uninstalled?: boolean; tokenRevoked?: boolean }
					| undefined;
				const errorCode =
					res.json?.error && typeof res.json.error === 'object' && 'code' in res.json.error
						? String((res.json.error as { code?: unknown }).code)
						: 'none';
				if (
					res.status === 0 &&
					res.json?.ok === true &&
					data?.uninstalled === true &&
					data?.tokenRevoked === true
				) {
					continue;
				}
				// If an attempted install never committed `<id>` (and left no pending revocation),
				// `PLUGIN_NOT_FOUND` confirms nothing remains only after reading `desktop-state.json`.
				if (errorCode === 'PLUGIN_NOT_FOUND') {
					const statePath = join(dataDir, 'desktop-state.json');
					let cleanAbsent = false;
					if (existsSync(statePath)) {
						try {
							const state = JSON.parse(await readFile(statePath, 'utf8')) as {
								plugins?: Array<{ id?: string }>;
								pendingRevocations?: Array<{ pluginId?: string }>;
							};
							const stillInstalled = state.plugins?.some((p) => p.id === id) ?? false;
							const pendingRevoke =
								state.pendingRevocations?.some((r) => r.pluginId === id) ?? false;
							cleanAbsent = !stillInstalled && !pendingRevoke;
						} catch {
							cleanAbsent = false;
						}
					}
					if (cleanAbsent) continue;
				}
				allUninstalled = false;
				failures.push(
					`plugin uninstall ${id} incomplete (status=${res.status}, ok=${res.json?.ok}, uninstalled=${data?.uninstalled}, tokenRevoked=${data?.tokenRevoked}, code=${errorCode})`
				);
			} catch (cause) {
				allUninstalled = false;
				failures.push(
					`plugin uninstall ${id} threw: ${cause instanceof Error ? cause.message : String(cause)}`
				);
			}
		}
		try {
			await world?.close();
		} catch (cause) {
			failures.push(`world.close(): ${cause instanceof Error ? cause.message : String(cause)}`);
		}
		// Retain the profile when uninstall or token revocation is incomplete so the supervisor's
		// control files and pending-revocation state stay intact for diagnosis or retry.
		if (scratch && allUninstalled) {
			try {
				await rm(scratch, { recursive: true, force: true });
			} catch (cause) {
				failures.push(`rm(scratch): ${cause instanceof Error ? cause.message : String(cause)}`);
			}
		}
		if (failures.length > 0) {
			throw new Error(`P8-C1 teardown failures:\n${failures.join('\n')}`);
		}
	}, 120_000);

	it('P8-C1: boots managed mode from .loam-plugin installs with zero hand-edited deployment and mounts Mail on MCP 2026-07-28', async () => {
		expect(existsSync(join(dataDir, 'desktop-state.json'))).toBe(true);
		expect(existsSync(join(dataDir, 'loam.deployment.toml'))).toBe(false);
		expect(existsSync(join(dataDir, 'site/apps/pocket/skills-index.json'))).toBe(true);

		const listed = dataOf<{
			instances: Array<{
				instance: string;
				state: string;
				protocolVersion?: string;
				warnings: Array<{ code: string }>;
			}>;
		}>(await desktop.call('app-instance-list'));

		const mail = listed.instances.find((row) => row.instance === 'mail');
		expect(mail?.state).toBe('ready');
		expect(mail?.protocolVersion).toBe('2026-07-28');
		expect(mail?.warnings.map((w) => w.code)).not.toContain('INSTANCE_APPROVALS_UNAVAILABLE');

		const apps = dataOf<{
			apps: Array<{ instance: string; available: boolean }>;
		}>(await desktop.call('app-list'));
		for (const id of ['mail', 'mailapp', 'pocket']) {
			const row = apps.apps.find((app) => app.instance === id);
			expect(row?.available, id).toBe(true);
		}
	});

	it('P8-C1: reads the seeded mailbox in mailapp, confirms and sends a reply once, and runs the second app command', async () => {
		// Verify seeded mailbox read through the mounted Mail engine.
		const threads = dataOf<{ threads: Array<{ thread: number }> }>(
			await desktop.call('mail-thread-list', { mailbox: 1, limit: 100 })
		);
		expect(threads.threads.some((t) => t.thread === 8)).toBe(true);

		// Open mailapp, read Bea's thread 8, compose a reply, and submit through Loam's confirmation preview.
		const sentBefore = (await world.received()).length;
		dataOf(await desktop.call('app-open', { instance: 'mailapp' }));
		await until(() => inMailApp<boolean>('found'), 'mailapp surface', 30_000, mailState);
		await mailType('.thread-id', '8');
		await mailPress('.open');
		expect(await until(() => inMailApp<string>('ready'), "Bea's thread", 30_000, mailState)).toBe(
			'bea@example.com'
		);
		await mailType('.body', REPLY_BODY);
		await mailPress('.send');

		const prompt = await until(
			async () => (await confirmationPrompts())[0],
			'shell confirmation prompt for mail-draft-send',
			30_000,
			mailState
		);
		expect(prompt.for).toMatchObject({
			command: 'mail-draft-send',
			preview: {
				command: 'mail-draft-show',
				data: { content: { to: ['bea@example.com'], body: REPLY_BODY } },
			},
		});
		// Wait for the confirmation preview (recipient and unique reply body) to render before confirming.
		await until(
			async () => {
				const rendered = await pageText(desktop.browser);
				return rendered.includes('bea@example.com') && rendered.includes(REPLY_BODY)
					? true
					: undefined;
			},
			'rendered confirmation preview in the shell',
			30_000,
			mailState
		);
		expect(await world.received()).toHaveLength(sentBefore);

		// Agents cannot confirm the person's send.
		const forged = await desktop.agentCall('overlay-dismiss', {
			overlayId: prompt.overlayId,
			result: 'confirm',
		});
		expect(forged.error?.code).toBe('HUMAN_REQUIRED');
		expect(await world.received()).toHaveLength(sentBefore);

		// Confirm as the person -> sent exactly once to the scripted SMTP server.
		dataOf(
			await desktop.call('overlay-dismiss', { overlayId: prompt.overlayId, result: 'confirm' })
		);
		expect(
			await until(() => inMailApp<string>('sent'), 'mailapp Sent notice', 30_000, mailState)
		).toBe('Sent');
		const received = await world.received();
		expect(received.slice(sentBefore).map((msg) => msg.to)).toEqual([['bea@example.com']]);
		expect(await confirmationPrompts()).toEqual([]);

		// Run a command in the second independent consumer app in the same desktop session.
		expect(dataOf<{ pong: boolean }>(await desktop.call('pocket-ping'))).toEqual({ pong: true });
	});

	it('P8-C1: loam-inbound serves use-loam and pocket/pocket-guide over loopback MCP (P8-S3)', async () => {
		const listed = await inboundCall(connection, rpc('skills/list'));
		expect(listed.status).toBe(200);
		const uris = (JSON.parse(listed.body).result.skills as Array<{ uri: string }>).map(
			(s) => s.uri
		);
		expect(uris).toEqual(['skill://use-loam/SKILL.md', 'skill://pocket/pocket-guide/SKILL.md']);

		const resources = await inboundCall(connection, rpc('resources/list'));
		expect(resources.status).toBe(200);
		const list = JSON.parse(resources.body).result.resources as Array<{
			uri: string;
			_meta?: { 'dev.afd/digest'?: string };
		}>;
		for (const uri of ['skill://use-loam/SKILL.md', 'skill://pocket/pocket-guide/SKILL.md']) {
			const entry = list.find((item) => item.uri === uri);
			expect(entry?._meta?.['dev.afd/digest'], uri).toMatch(/^sha256:[0-9a-f]{64}$/);
		}

		const shellSkill = await inboundCall(
			connection,
			rpc('resources/read', { uri: 'skill://use-loam/SKILL.md' })
		);
		expect(shellSkill.status).toBe(200);
		expect(JSON.parse(shellSkill.body).result.contents[0].text).toContain('dev.loam/scope');

		const pocketSkill = await inboundCall(
			connection,
			rpc('resources/read', { uri: 'skill://pocket/pocket-guide/SKILL.md' })
		);
		expect(pocketSkill.status).toBe(200);
		expect(JSON.parse(pocketSkill.body).result.contents[0].text).toContain('# Pocket guide');
	});

	it('P8-C1: leaks zero secrets, bearer tokens, or engine credentials into page, store, site, or logs (T6)', async () => {
		const secretLiterals: Array<{ kind: string; value: string }> = [
			{ kind: 'inbound-token', value: connection.token },
			{ kind: 'seed-password', value: SEED_PASSWORD },
			{
				kind: 'world-approver-token',
				value: readFileSync(world.outputs.approverToken, 'utf8').trim(),
			},
			{
				kind: 'world-agent-token',
				value: readFileSync(world.outputs.agentToken, 'utf8').trim(),
			},
		];

		// Include any file-fallback mount bearer key stored under `<data>/keys/` (Linux CI without Secret Service).
		const keysDir = join(dataDir, 'keys');
		if (existsSync(keysDir)) {
			for (const name of await readdir(keysDir)) {
				const token = (await readFile(join(keysDir, name), 'utf8')).trim();
				if (token) secretLiterals.push({ kind: `fallback-key:${name}`, value: token });
			}
		}

		// Include the engine proof key from `desktop-state.json` (must never enter site or webview DOM).
		// Use a boolean assertion so a malformed value is never printed by Vitest.
		const state = JSON.parse(await readFile(join(dataDir, 'desktop-state.json'), 'utf8')) as {
			plugins?: Array<{ id: string; engine?: { proofKey?: string } }>;
		};
		const mailProofKey = state.plugins?.find((p) => p.id === 'mail')?.engine?.proofKey;
		expect(
			typeof mailProofKey === 'string' && /^[0-9a-f]{64}$/.test(mailProofKey),
			'mail proofKey must be a 64-hex digest in desktop-state.json'
		).toBe(true);
		secretLiterals.push({ kind: 'mail-proof-key', value: mailProofKey as string });

		// Match complete Mail bearer tokens (including Windows Credential Manager tokens not on disk)
		// and AFD approval tokens without ever printing a matched token in failure output.
		const secretPatterns: Array<{ kind: string; pattern: RegExp }> = [
			{ kind: 'mail-bearer-pattern', pattern: /lmail_(?:agent|approver|cli)_[0-9a-f]{64}/ },
			{ kind: 'afd-approval-token', pattern: /afdap1\.[A-Za-z0-9_-]+/ },
		];

		// `service::stderr_log_path` writes `<data>/logs/plugin-<id>.stderr.log` and rotates to `.1`.
		const engineLogPath = join(dataDir, 'logs', 'plugin-mail.stderr.log');
		const engineLogRotatedPath = join(dataDir, 'logs', 'plugin-mail.stderr.log.1');
		expect(existsSync(engineLogPath), 'managed engine stderr log must exist').toBe(true);
		const engineStderr = await readFile(engineLogPath, 'utf8');
		const engineStderrRotated = existsSync(engineLogRotatedPath)
			? await readFile(engineLogRotatedPath, 'utf8')
			: '';
		expect(
			`${engineStderr}\n${engineStderrRotated}`.includes('serving on'),
			'managed engine stderr log must record startup'
		).toBe(true);

		const surfaces: Record<string, string> = {
			page: await pageText(desktop.browser),
			stored: await storedText(desktop.browser),
			site: (await filesUnder(join(dataDir, 'site'))).join('\n'),
			desktopStderr: desktop.stderr.lines.join('\n'),
			worldStderr: world.stderr.join('\n'),
			engineStderr,
			engineStderrRotated,
			installMailStdout: installMailOutput.stdout,
			installMailStderr: installMailOutput.stderr,
			installPocketStdout: installPocketOutput.stdout,
			installPocketStderr: installPocketOutput.stderr,
		};

		const leaks: string[] = [];
		for (const [surface, content] of Object.entries(surfaces)) {
			for (const { kind, value } of secretLiterals) {
				expect(value.length, kind).toBeGreaterThan(0);
				if (content.includes(value)) leaks.push(`${surface} leaked ${kind}`);
			}
			for (const { kind, pattern } of secretPatterns) {
				if (pattern.test(content)) leaks.push(`${surface} matched ${kind}`);
			}
		}
		expect(leaks).toEqual([]);
	});
});
