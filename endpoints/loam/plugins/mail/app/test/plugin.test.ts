/**
 * Validates `endpoints/loam/plugins/mail/loam-plugin.toml` through `loam plugin check` and
 * `loam plugin pack` (both directory bundle and `.loam-plugin` archive), and verifies its
 * declarative mount policy stays in step with `mount/loam-app.toml`, `app/loam-app.toml` and the
 * README's hand entry (the mail app's amendment, M48 and A-T1).
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	appPack,
	PLUGIN_ARCHIVE_EXTENSION,
	pluginCheck,
	pluginPack,
	readAppManifest,
} from '@lushly-dev/loam-cli';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPlugin, enginePath, engineTarget, manifestFor } from '../scripts/build-plugin.mjs';
import { APP_READS, CHANGES, DECISIONS, HELD, NEVER, PART_SENDS, READS, WRITES } from './grant.js';

const APP_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MAIL_ROOT = join(APP_ROOT, '..');
const MOUNT_ROOT = join(MAIL_ROOT, 'mount');
const PLUGIN_TOML = join(MAIL_ROOT, 'loam-plugin.toml');
const README = join(MAIL_ROOT, 'README.md');
/** Where Mail ships: the platforms its engine can keep a sign-in on (`engine/src/secrets.rs`). */
const SHIPPED = ['darwin-arm64', 'windows-x64'];

/** One command's table of an instance entry: its exposure's flags and its preview, if it has one. */
interface EntryCommand {
	expose: Record<string, boolean>;
	effects?: string[];
	preview?: { command: string; input: string[]; optional?: string[] };
}

/**
 * The command tables of an instance entry written as `[<prefix>."<name>"]` with an inline `expose` and an optional
 * inline `preview`, as `loam-plugin.toml` and the README's `loam.deployment.toml` write them.
 */
function entryOf(text: string, prefix: string): Map<string, EntryCommand> {
	const out = new Map<string, EntryCommand>();
	const header = new RegExp(`^\\s*\\[${prefix.replaceAll('.', '\\.')}\\."([a-z0-9-]+)"\\]\\s*$`);
	let current: EntryCommand | undefined;
	for (const line of text.split('\n')) {
		const named = header.exec(line);
		if (named?.[1]) {
			current = { expose: {} };
			expect(out.has(named[1]), `${named[1]} is named twice`).toBe(false);
			out.set(named[1], current);
			continue;
		}
		if (/^\s*\[/.test(line) || /^\s*```/.test(line)) {
			current = undefined;
			continue;
		}
		if (!current) continue;
		const expose = /^\s*expose\s*=\s*\{([^}]*)\}\s*$/.exec(line);
		if (expose?.[1])
			for (const flag of expose[1].split(',')) {
				const [key, value] = flag.split('=').map((part) => part.trim());
				if (key) current.expose[key] = value === 'true';
			}
		const preview =
			/^\s*preview\s*=\s*\{\s*command\s*=\s*"([a-z0-9-]+)"\s*,\s*input\s*=\s*\[([^\]]*)\]\s*(?:,\s*optional\s*=\s*\[([^\]]*)\]\s*)?\}\s*$/.exec(
				line
			);
		const keys = (list: string) =>
			list
				.split(',')
				.map((key) => key.trim().replace(/^"|"$/g, ''))
				.filter(Boolean);
		const effects = /^\s*effects\s*=\s*\[([^\]]*)\]\s*$/.exec(line);
		if (effects) current.effects = keys(effects[1] ?? '');
		if (preview?.[1])
			current.preview = {
				command: preview[1],
				input: keys(preview[2] ?? ''),
				// The keys a held call may leave out (Loam's N6), as the reply sets' sends mark `createdAt` (#4453).
				...(preview[3] === undefined ? {} : { optional: keys(preview[3]) }),
			};
		// Any other preview is none mail's entry writes.
		else if (/^\s*preview\s*=/.test(line))
			expect.fail(`a preview this test cannot read: ${line.trim()}`);
	}
	return out;
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** The header of a Windows program for x64, all that says which platform it is for. */
function windowsEngine(): Buffer {
	const program = Buffer.alloc(72);
	program.write('MZ', 0, 'latin1');
	program.writeUInt32LE(64, 60);
	program.write('PE', 64, 'latin1');
	program.writeUInt16LE(0x8664, 68);
	return program;
}

const scratchDirs: string[] = [];

afterEach(async () => {
	while (scratchDirs.length > 0) {
		const dir = scratchDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe('mail loam-plugin.toml', () => {
	it('grants file changes only through explicit app entries', async () => {
		const mount = await readAppManifest(MOUNT_ROOT);
		const plugin = entryOf(await readFile(PLUGIN_TOML, 'utf8'), 'engine.mount.commands');
		for (const command of ['mail-draft-file-add', 'mail-draft-file-remove']) {
			expect(mount.mount?.tools?.map(({ tool }) => tool)).not.toContain(command);
			expect(plugin.get(command)).toEqual({
				expose: { agent: false, apps: true },
				effects: ['store-write'],
			});
		}
	});

	// Packing both apps and checking both plugin formats took 6.7 s under CPU contention (#5354).
	it('passes loam plugin check and packs cleanly to a directory bundle and .loam-plugin archive', async () => {
		const scratch = await mkdtemp(join(tmpdir(), 'loam-mail-plugin-test-'));
		scratchDirs.push(scratch);

		const sourceDir = join(scratch, 'source');
		await mkdir(sourceDir, { recursive: true });

		// Pack the real mount package (`mount/loam-app.toml`) into `apps/mail`.
		const packedMount = await appPack({ dir: MOUNT_ROOT, out: join(sourceDir, 'apps', 'mail') });
		expect(packedMount.report.refusals).toEqual([]);

		// Pack the real native mailapp (`app/loam-app.toml`) into `apps/mailapp`.
		// When `dist/native.js` is built (as in CI and `pnpm check`), require zero refusals.
		// Only when running tests before a build (`!dist/native.js`) allow `ENTRY_NOT_BUILT`
		// and never mask token-lint or manifest refusals.
		const packedApp = await appPack({ dir: APP_ROOT, out: join(sourceDir, 'apps', 'mailapp') });
		if (existsSync(join(APP_ROOT, 'dist', 'native.js'))) {
			expect(packedApp.report.refusals).toEqual([]);
		} else if (packedApp.report.refusals.length > 0) {
			expect(
				packedApp.report.refusals.every((refusal) => refusal.code === 'ENTRY_NOT_BUILT'),
				`unexpected appPack refusals: ${JSON.stringify(packedApp.report.refusals)}`
			).toBe(true);
			const manifest = await readAppManifest(APP_ROOT);
			const appOut = join(sourceDir, 'apps', 'mailapp');
			await mkdir(join(appOut, 'dist'), { recursive: true });
			await writeFile(
				join(appOut, 'app-manifest.json'),
				`${JSON.stringify(manifest, null, '\t')}\n`
			);
			await writeFile(join(appOut, 'dist', 'native.js'), 'export default {};\n');
		}

		// Stage a fixture engine binary for every platform `loam-plugin.toml` ships on.
		const rawToml = await readFile(PLUGIN_TOML, 'utf8');
		const placeholderDigest = '0'.repeat(64);
		const fixtureBytes = Buffer.from('#!/bin/sh\necho loam-mail 0.1.0\n');
		const fixtureDigest = sha256(fixtureBytes);
		const stagedToml = rawToml.replaceAll(placeholderDigest, fixtureDigest);
		await writeFile(join(sourceDir, 'loam-plugin.toml'), stagedToml);

		for (const target of SHIPPED) {
			const full = join(sourceDir, enginePath(target));
			await mkdir(dirname(full), { recursive: true });
			await writeFile(full, fixtureBytes);
			await chmod(full, 0o755);
		}

		// 1. Check the staged plugin source.
		const checked = await pluginCheck({ dir: sourceDir });
		expect(checked.refusals).toEqual([]);
		expect(checked.ok).toBe(true);
		expect(checked.form).toBe('source');
		expect(checked.manifest?.plugin.id).toBe('mail');
		expect(checked.engines?.map(({ target }) => target).sort()).toEqual(SHIPPED);
		expect(checked.manifest?.engine?.auth.mode).toBe('approver');
		expect(checked.manifest?.engine?.mount?.approvals).toBe('shell');
		expect(checked.manifest?.engine?.mount?.labels).toBe('per-part');

		// 2. Verify every declared command override exists in `mount/loam-app.toml` and every
		//    `mailapp` `[[calls]]` command is exposed to `apps`.
		const mountManifest = await readAppManifest(MOUNT_ROOT);
		const appManifest = await readAppManifest(APP_ROOT);
		const mountTools = new Set((mountManifest.mount?.tools ?? []).map(({ tool }) => tool));
		const commands = checked.manifest?.engine?.mount?.commands ?? {};
		for (const [cmd, override] of Object.entries(commands)) {
			// Only explicit app entries grant access to rendering and the file picker.
			expect(mountTools.has(cmd), `${cmd} in mount/loam-app.toml`).toBe(
				!['mail-message-render', 'mail-draft-file-add', 'mail-draft-file-remove'].includes(cmd)
			);
			if (override?.preview) {
				expect(
					mountTools.has(override.preview.command),
					`preview ${override.preview.command} missing from mount/loam-app.toml`
				).toBe(true);
			}
		}
		for (const call of appManifest.calls ?? []) {
			if (call.app === 'mail') {
				for (const cmd of call.commands ?? []) {
					expect(
						commands[cmd]?.expose?.apps,
						`mailapp call ${cmd} must have expose.apps = true in loam-plugin.toml`
					).toBe(true);
				}
			}
		}

		// 3. Pack to a directory bundle and re-check.
		const bundleDir = join(scratch, 'mail-bundle');
		const packedDir = await pluginPack({ dir: sourceDir, out: bundleDir });
		expect(packedDir.report.refusals).toEqual([]);
		expect(packedDir.bundleSha256).toBe(checked.bundleSha256);

		const recheckedDir = await pluginCheck({ dir: bundleDir });
		expect(recheckedDir.refusals).toEqual([]);
		expect(recheckedDir.form).toBe('bundle');
		expect(recheckedDir.bundleSha256).toBe(checked.bundleSha256);

		// 4. Pack to a `.loam-plugin` zip archive and re-check to the exact same digest.
		const archivePath = join(scratch, `mail${PLUGIN_ARCHIVE_EXTENSION}`);
		const packedArchive = await pluginPack({ dir: sourceDir, out: archivePath });
		expect(packedArchive.report.refusals).toEqual([]);
		expect(packedArchive.bundleSha256).toBe(checked.bundleSha256);

		const recheckedArchive = await pluginCheck({ dir: archivePath });
		expect(recheckedArchive.refusals).toEqual([]);
		expect(recheckedArchive.form).toBe('archive');
		expect(recheckedArchive.bundleSha256).toBe(checked.bundleSha256);
	}, 10_000);

	it('build-plugin names the one platform it was given, with its own checksum', async () => {
		const template = await readFile(PLUGIN_TOML, 'utf8');
		const digest = 'ab'.repeat(32);
		const manifest = manifestFor(template, 'windows-x64', digest);
		expect(manifest.match(/^\[engine\.artifacts\..+$/gm)).toEqual([
			'[engine.artifacts."windows-x64"]',
		]);
		expect(manifest).toContain(
			`path = "engines/windows-x64/loam-mail.exe"\nsha256 = "${digest}"\n`
		);
		expect(manifest).not.toContain('0'.repeat(64));
		expect(entryOf(manifest, 'engine.mount.commands')).toEqual(
			entryOf(template, 'engine.mount.commands')
		);
		expect(() => manifestFor('[plugin]\n', 'windows-x64', digest)).toThrow('no [engine.artifacts');
		expect(enginePath('linux-x64')).toBe('engines/linux-x64/loam-mail');
	});

	it('build-plugin reads the platform from the engine, and refuses what is not one', () => {
		const elf = Buffer.alloc(64);
		elf.writeUInt32BE(0x7f454c46, 0);
		elf.writeUInt16LE(0xb7, 18);
		expect(engineTarget(elf)).toBe('linux-arm64');
		const machO = Buffer.alloc(64);
		machO.writeUInt32LE(0xfeedfacf, 0);
		machO.writeUInt32LE(0x0100000c, 4);
		expect(engineTarget(machO)).toBe('darwin-arm64');
		expect(engineTarget(windowsEngine())).toBe('windows-x64');
		const other = windowsEngine();
		other.writeUInt16LE(0x014c, 68); // 32-bit x86
		for (const program of [other, Buffer.from('the engine'), Buffer.alloc(64)])
			expect(() => engineTarget(program)).toThrow('not a program for a platform');
	});

	it('build-plugin makes a .loam-plugin that loam plugin check accepts', async () => {
		const scratch = await mkdtemp(join(tmpdir(), 'loam-mail-build-plugin-'));
		scratchDirs.push(scratch);
		const engine = join(scratch, 'built-engine');
		await writeFile(engine, windowsEngine());
		await expect(
			buildPlugin({ engine, out: join(APP_ROOT, 'dist', `mail${PLUGIN_ARCHIVE_EXTENSION}`) })
		).rejects.toThrow('which is packed');
		const out = join(scratch, 'new', `mail${PLUGIN_ARCHIVE_EXTENSION}`);
		const building = buildPlugin({ engine, out });
		if (!existsSync(join(APP_ROOT, 'dist', 'native.js'))) {
			await expect(building).rejects.toThrow('ENTRY_NOT_BUILT');
			return;
		}
		const built = await building;
		const checked = await pluginCheck({ dir: built.out });
		expect(checked.refusals).toEqual([]);
		expect(checked.form).toBe('archive');
		expect(checked.bundleSha256).toBe(built.bundleSha256);
		expect(checked.engines).toEqual([
			{
				target: 'windows-x64',
				path: 'engines/windows-x64/loam-mail.exe',
				sha256: sha256(windowsEngine()),
			},
		]);
	}, 10_000);

	it("A-T1: every command the mail app calls has its entry, the same in loam-plugin.toml and the README's hand entry, and the grant holds nothing it must not", async () => {
		const plugin = entryOf(await readFile(PLUGIN_TOML, 'utf8'), 'engine.mount.commands');
		const readme = entryOf(await readFile(README, 'utf8'), 'apps.mail.commands');
		const mountManifest = await readAppManifest(MOUNT_ROOT);
		const appManifest = await readAppManifest(APP_ROOT);
		const mountTools = new Set((mountManifest.mount?.tools ?? []).map(({ tool }) => tool));

		// The README's hand entry is the deployer's copy of the bundle's: the same commands, exposures and previews.
		expect(plugin.size).toBeGreaterThan(0);
		expect(Object.fromEntries(readme)).toEqual(Object.fromEntries(plugin));

		const calls = (appManifest.calls ?? []).flatMap((call) =>
			call.app === 'mail' ? (call.commands ?? []) : []
		);
		expect(calls).toEqual([
			...READS,
			...APP_READS,
			...CHANGES,
			...WRITES,
			...HELD,
			...DECISIONS,
			...PART_SENDS,
		]);
		for (const command of calls) {
			expect(mountTools.has(command), `${command} in mount/loam-app.toml`).toBe(
				!['mail-message-render', 'mail-draft-file-add', 'mail-draft-file-remove'].includes(command)
			);
			expect(plugin.get(command)?.expose.apps, `${command} needs expose.apps`).toBe(true);
		}
		// A named read keeps the copilot's and the palette's reach, which the instance gives an unnamed one (5.2, M49).
		for (const command of READS)
			expect(plugin.get(command)?.expose, command).toEqual({
				agent: true,
				palette: true,
				apps: true,
			});
		// The copilot drafts, as phase 5's P5-A9 has it.
		for (const command of WRITES)
			expect(plugin.get(command)?.expose, command).toEqual({
				agent: true,
				palette: true,
				apps: true,
			});
		// Trust opens ordinary mailbox changes (D251). Settlement has a stricter entry below.
		for (const command of CHANGES) {
			if (command.startsWith('mail-draft-file-')) {
				expect(plugin.get(command)?.effects, command).toEqual(['store-write']);
				expect(plugin.get(command)?.expose, command).toEqual({ agent: false, apps: true });
			} else if (command !== 'mail-outbound-settle')
				expect(plugin.get(command)?.expose, command).toEqual({ apps: true });
		}
		// A held command: the copilot may ask, the person confirms with its preview (5.3).
		for (const command of HELD) {
			expect(plugin.get(command)?.expose, command).toEqual({ agent: true, apps: true });
			expect(plugin.get(command)?.preview, command).toBeDefined();
		}
		// Unsubscribe keeps the exposure it had before the app called it: the copilot may ask, with its preview.
		// Its `account` is optional (Loam's N6): a call without it reads the preview without it (as the copilot's),
		// and a call naming an account carries it into the preview so two-account messages can be confirmed (#4107).
		expect(plugin.get('mail-unsubscribe')?.preview).toEqual({
			command: 'mail-unsubscribe-show',
			input: ['message', 'digest', 'account'],
			optional: ['account'],
		});
		// A decision on senders is the person's: held with its preview, and the app's alone, so the copilot is not
		// given it (5.2, M49, A11; A-T14). Its preview is a read the copilot keeps.
		for (const command of DECISIONS) {
			expect(plugin.get(command)?.expose, command).toEqual({ apps: true });
			expect(plugin.get(command)?.preview, command).toEqual({
				command: 'mail-sender-screen-batch-show',
				input: ['decisions', 'digest'],
			});
		}
		// D251 cannot open unlisted HTML. Settlement is listed, so its entry must explicitly refuse agents.
		expect(plugin.get('mail-message-render')?.expose).toEqual({ apps: true });
		expect(plugin.get('mail-outbound-settle')?.expose).toEqual({ agent: false, apps: true });
		// The mount's list does not say that E5's is a read, so its entry does.
		expect(plugin.get('mail-message-render')?.effects).toEqual(['inspect']);
		// No exposure the copilot had before F7i changed: drafting stays its, and the send stays held with its preview.
		expect(plugin.get('mail-draft-send')?.preview).toEqual({
			command: 'mail-draft-show',
			input: ['draft', 'revision'],
		});
		// A reply set's send is the whole set's, held with the preview it had before F7j, and the copilot may still ask.
		// Its `createdAt` is optional (Loam's N6): a call without it, as the copilot's, is asked as before (#4453).
		expect(plugin.get('mail-replyset-send')).toEqual({
			expose: { agent: true, apps: true },
			preview: {
				command: 'mail-replyset-preview',
				input: ['replyset', 'revision', 'createdAt'],
				optional: ['createdAt'],
			},
		});
		// Part of a set is the app's alone, with its own preview: which replies go now is the person's choice, so the
		// copilot is not given either command (E2, M49, A11), and its preview reads by the send's own keys, the
		// `createdAt` V9 names among them, so Loam shows only the set the send would send (#4453).
		expect(plugin.get('mail-replyset-part-send')).toEqual({
			expose: { apps: true },
			preview: {
				command: 'mail-replyset-part-preview',
				input: ['replyset', 'revision', 'replies', 'createdAt'],
				optional: ['createdAt'],
			},
		});
		expect(plugin.get('mail-replyset-part-preview')).toEqual({ expose: { apps: true } });
		for (const command of ['mail-replyset-part-send', 'mail-replyset-part-preview'])
			expect(mountTools.has(command), `${command} missing from mount/loam-app.toml`).toBe(true);
		// The copilot's reach: no named command gives it either, and the instance's own exposure, which an unnamed
		// command takes, never reaches them because both are named.
		const copilot = [...plugin].filter(([, entry]) => entry.expose.agent).map(([name]) => name);
		expect(copilot).not.toContain('mail-replyset-part-send');
		expect(copilot).not.toContain('mail-replyset-part-preview');
		// The list of reply sets is a read the copilot keeps, as the instance gave it unnamed (E1, 5.2, M49).
		expect(plugin.get('mail-replyset-list')?.expose).toEqual({
			agent: true,
			palette: true,
			apps: true,
		});
		// F7k: the app reads the list, starts and writes in a set, and sends part of one with its preview. The part pair
		// stays the app's alone, and starting and writing in a set are named for the app alone, so the copilot, which an
		// unnamed store write was never given, gains neither (M49, A11).
		for (const command of [...APP_READS, ...PART_SENDS, 'mail-replyset-list'])
			expect(calls, command).toContain(command);
		for (const command of ['mail-replyset-create', 'mail-replyset-update']) {
			expect(calls, command).toContain(command);
			expect(plugin.get(command), command).toEqual({ expose: { apps: true } });
			expect(copilot, command).not.toContain(command);
		}
		// No terminal command, no composer's, no agent's proposal, and never the whole set's send: every send the app
		// makes names its replies (3.1, E2, A-T11).
		for (const command of NEVER) expect(calls, command).not.toContain(command);
		expect(calls).not.toContain('mail-replyset-send');
	});
});
