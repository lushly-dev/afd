#!/usr/bin/env node
/**
 * Builds Mail's `.loam-plugin`: the mount package, the mail app and the engine, for one platform.
 *
 *   pnpm -F @lushly-dev/loam-app-mail run pack:plugin [--engine <loam-mail>] [--out <file>]
 *
 * With no `--engine` it builds the release engine first. `--out` is `plugins/mail/dist/mail.loam-plugin` when left
 * out. The app must be built first (`pnpm -F "@lushly-dev/loam-app-mail..." build`).
 *
 * `loam-plugin.toml` lists every platform Mail ships on with a placeholder checksum. The package's manifest names
 * the one platform it holds, read from the engine itself, with its checksum.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { appPack, pluginCheck, pluginPack } from '@lushly-dev/loam-cli';

const APP = fileURLToPath(new URL('..', import.meta.url));
const MAIL = resolve(APP, '..');
const ENGINE = join(MAIL, 'engine');

/** One platform's table in `loam-plugin.toml`: its header, its path and its checksum. */
const ARTIFACT =
	/^\[engine\.artifacts\."[^"\n]+"\]\r?\npath = "[^"\n]+"\r?\nsha256 = "[0-9a-f]{64}"\r?\n/gm;

/** The processors a program's header names, by its system: PE's, ELF's and Mach-O's own numbers. */
const PROCESSORS = {
	windows: new Map([
		[0x8664, 'x64'],
		[0xaa64, 'arm64'],
	]),
	linux: new Map([
		[0x3e, 'x64'],
		[0xb7, 'arm64'],
	]),
	darwin: new Map([
		[0x01000007, 'x64'],
		[0x0100000c, 'arm64'],
	]),
};

/** The platform a program was built for, as a plugin's manifest names it, read from its header. */
export function engineTarget(program) {
	const named = (system, processor) => {
		const name = PROCESSORS[system].get(processor);
		return name && `${system}-${name}`;
	};
	let target;
	if (program.length >= 64) {
		if (program.readUInt32BE(0) === 0x7f454c46) target = named('linux', program.readUInt16LE(18));
		else if (program.readUInt32LE(0) === 0xfeedfacf)
			target = named('darwin', program.readUInt32LE(4));
		else if (program.readUInt16BE(0) === 0x4d5a) {
			const header = program.readUInt32LE(60);
			if (header + 6 <= program.length && program.readUInt32BE(header) === 0x50450000)
				target = named('windows', program.readUInt16LE(header + 4));
		}
	}
	if (!target) throw new Error("The engine is not a program for a platform Loam's desktop runs on");
	return target;
}

/** Where a package holds the engine for `target`. */
export function enginePath(target) {
	return `engines/${target}/loam-mail${target.startsWith('windows-') ? '.exe' : ''}`;
}

/** `loam-plugin.toml` naming `target` alone, with its engine's checksum. */
export function manifestFor(template, target, sha256) {
	const tables = template.match(ARTIFACT);
	if (!tables) throw new Error('loam-plugin.toml has no [engine.artifacts."<target>"] table');
	const table = `[engine.artifacts."${target}"]\npath = "${enginePath(target)}"\nsha256 = "${sha256}"\n`;
	let written = false;
	return template.replace(ARTIFACT, () => {
		if (written) return '';
		written = true;
		return table;
	});
}

function refuse(what, refusals) {
	const reasons = refusals.map(({ code, message }) => `  ${code}: ${message}`).join('\n');
	throw new Error(`${what} was refused:\n${reasons}`);
}

/** Builds the release engine and returns the path of the one cargo made. */
function buildEngine() {
	const said = execFileSync(
		'cargo',
		[
			'build',
			'--release',
			'--locked',
			'--bin',
			'loam-mail',
			'--message-format=json-render-diagnostics',
		],
		{
			cwd: ENGINE,
			// The TLS library the lockfile pins, never one this computer has installed.
			env: { ...process.env, AWS_LC_SYS_USE_SYSTEM: '0' },
			stdio: ['ignore', 'pipe', 'inherit'],
			encoding: 'utf8',
			maxBuffer: 2 ** 28,
		}
	);
	const made = said
		.split('\n')
		.filter((line) => line.startsWith('{'))
		.map((line) => JSON.parse(line))
		.find(
			({ reason, target, executable }) =>
				reason === 'compiler-artifact' && target.name === 'loam-mail' && executable
		);
	if (!made) throw new Error('cargo named no loam-mail program');
	return made.executable;
}

/** Packs Mail with the engine at `engine` into the archive `out`. */
export async function buildPlugin({ engine, out }) {
	const program = readFileSync(engine);
	const target = engineTarget(program);
	// Both are packed whole, so a package left in one would be packed into the next.
	for (const packed of [join(APP, 'dist'), join(MAIL, 'mount')]) {
		const inside = relative(packed, out);
		if (!inside.startsWith('..') && !isAbsolute(inside))
			throw new Error(`${out} is in ${packed}, which is packed: name a file elsewhere`);
	}
	const staged = mkdtempSync(join(tmpdir(), 'loam-mail-plugin-'));
	try {
		for (const [name, dir] of [
			['mail', join(MAIL, 'mount')],
			['mailapp', APP],
		]) {
			const packed = await appPack({ dir, out: join(staged, 'apps', name) });
			if (!packed.out) refuse(`Packing ${name}`, packed.report.refusals);
		}
		const held = join(staged, enginePath(target));
		mkdirSync(dirname(held), { recursive: true });
		writeFileSync(held, program, { mode: 0o755 });
		const sha256 = createHash('sha256').update(program).digest('hex');
		const template = readFileSync(join(MAIL, 'loam-plugin.toml'), 'utf8');
		writeFileSync(join(staged, 'loam-plugin.toml'), manifestFor(template, target, sha256));

		const checked = await pluginCheck({ dir: staged });
		if (!checked.ok) refuse('The plugin', checked.refusals);
		mkdirSync(dirname(out), { recursive: true });
		const packed = await pluginPack({ dir: staged, out });
		if (!packed.out) refuse('Packing the plugin', packed.report.refusals);
		return { out: packed.out, target, engineSha256: sha256, bundleSha256: packed.bundleSha256 };
	} finally {
		rmSync(staged, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	try {
		const { values } = parseArgs({
			options: {
				engine: { type: 'string' },
				out: { type: 'string', default: join(MAIL, 'dist', 'mail.loam-plugin') },
			},
		});
		const engine = values.engine ? resolve(values.engine) : buildEngine();
		const built = await buildPlugin({ engine, out: resolve(values.out) });
		console.log(JSON.stringify(built, null, '\t'));
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
