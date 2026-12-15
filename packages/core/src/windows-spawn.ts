/**
 * @fileoverview Prepare arguments for Node spawn with shell disabled.
 *
 * Adapted from cross-spawn 7.1.2 (https://github.com/moxystudio/node-cross-spawn,
 * lib/parse.js and lib/util/escape.js), MIT License,
 * Copyright (c) 2018 Made With MOXY Lda <hello@moxy.studio>.
 *
 * Node blocks direct batch launches after CVE-2024-27980. Using shell: true
 * would concatenate arguments without escaping. Instead, pass cmd.exe a line
 * quoted for both the initial invocation and the shim forwarding its arguments.
 *
 * AFD skips shebang detection and normalizes names before lookup. It runs
 * resolved targets by path, leaves bare built-ins unquoted and takes ComSpec
 * from the child's environment. Executables run directly.
 */

import { statSync } from 'node:fs';
import { win32 } from 'node:path';

/** cmd.exe metacharacters (see http://www.robvanderwoude.com/escapechars.php). */
const CMD_META_CHARS = /([()\][!^"`<>&|;, *?])/g;

/** Targets that CreateProcess runs directly, without cmd.exe. */
const EXECUTABLE_EXT = /\.(?:com|exe)$/i;

/** Batch files: cmd.exe re-parses their arguments when they expand `%*` or `%1`. */
const BATCH_EXT = /\.(?:bat|cmd)$/i;

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

/** Options for {@link prepareSpawn}. */
export interface PrepareSpawnOptions {
	/** Target platform (default: `process.platform`). */
	platform?: NodeJS.Platform;
	/** Environment the child will receive; used for PATH, PATHEXT and ComSpec (default: `process.env`). */
	env?: NodeJS.ProcessEnv;
	/** Working directory the child will run in; used to resolve the command (default: `process.cwd()`). */
	cwd?: string;
	/** File-existence probe used to resolve the command (default: `fs.statSync(path).isFile()`). */
	isFile?: (path: string) => boolean;
}

/** The command, arguments and verbatim flag to pass to `spawn()` with `shell: false`. */
export interface PreparedSpawn {
	command: string;
	args: string[];
	/** True when `args` are already escaped for cmd.exe; pass it to `spawn()`. */
	windowsVerbatimArguments: boolean;
}

// A caret cannot reliably suppress environment expansion. With extensions
// enabled, an empty substring of CD interrupts it while preserving a literal %.
function escapePercent(value: string): string {
	return value.replaceAll('%', '%%cd:~,%');
}

/** Quote the path as one token. Bare names also support built-ins such as echo. */
export function escapeCommand(command: string): string {
	return /^[\w-]+$/.test(command) ? command : `"${escapePercent(command)}"`;
}

/** Quote for the Windows runtime, keeping quotes balanced across batch forwarding. */
export function escapeArgument(arg: string, batch = false): string {
	let quoted = '"';
	let backslashes = 0;
	for (const char of arg) {
		if (char === '\\') {
			backslashes++;
			continue;
		}
		if (char === '"') {
			quoted += '\\'.repeat(backslashes * 2) + (batch ? '""' : '\\"');
		} else {
			quoted += `${'\\'.repeat(backslashes)}${char}`;
		}
		backslashes = 0;
	}
	quoted += `${'\\'.repeat(backslashes * 2)}"`;

	return escapePercent(batch ? quoted : quoted.replace(CMD_META_CHARS, '^$1'));
}

/** Look up an environment variable case-insensitively, as Windows does. The last match wins. */
function getEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
	let value: string | undefined;
	for (const [key, entry] of Object.entries(env)) {
		if (key.toUpperCase() === name) value = entry;
	}
	return value;
}

function defaultIsFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * Resolve a command to a file the way cmd.exe does: the working directory first, then each
 * PATH entry, trying the PATHEXT extensions unless the command already has one.
 *
 * @returns The absolute Windows path, or undefined when nothing matches
 */
export function resolveWindowsCommand(
	command: string,
	options: { env: NodeJS.ProcessEnv; cwd: string; isFile?: (path: string) => boolean }
): string | undefined {
	const isFile = options.isFile ?? defaultIsFile;
	const extensions = (getEnv(options.env, 'PATHEXT') || DEFAULT_PATHEXT)
		.split(';')
		.map((ext) => ext.trim())
		.filter((ext) => ext.length > 0);
	const ext = win32.extname(command).toLowerCase();
	const names =
		ext && extensions.some((candidate) => candidate.toLowerCase() === ext)
			? [command]
			: extensions.map((candidate) => command + candidate);

	const dirs = [options.cwd];
	if (!/[\\/]/.test(command)) {
		for (const entry of (getEnv(options.env, 'PATH') ?? '').split(';')) {
			const dir = entry.trim().replace(/^"(.*)"$/, '$1');
			if (dir) dirs.push(dir);
		}
	}

	for (const dir of dirs) {
		for (const name of names) {
			const candidate = win32.resolve(options.cwd, dir, name);
			if (isFile(candidate)) return candidate;
		}
	}
	return undefined;
}

/**
 * Prepare a command for Node spawn with shell disabled.
 * @throws Error for line breaks in a command or in arguments passed through cmd.exe.
 */
export function prepareSpawn(
	command: string,
	args: readonly string[],
	options: PrepareSpawnOptions = {}
): PreparedSpawn {
	const platform = options.platform ?? process.platform;
	if (platform !== 'win32') {
		return { command, args: [...args], windowsVerbatimArguments: false };
	}

	const env = options.env ?? process.env;
	// Match Windows filename handling before choosing the executable or batch path.
	if (/[\r\n]/.test(command)) throw new Error('A Windows command cannot contain a line break');
	const name = command.replaceAll('"', '').replace(/[.\s]+$/, '');
	if (!name) throw new Error('Expected a Windows command name');
	const resolved = resolveWindowsCommand(name, {
		env,
		cwd: options.cwd ?? process.cwd(),
		isFile: options.isFile,
	});

	if (resolved && EXECUTABLE_EXT.test(resolved)) {
		return { command: resolved, args: [...args], windowsVerbatimArguments: false };
	}

	const target = resolved ?? win32.normalize(name);
	for (const part of [target, ...args]) {
		if (/[\r\n]/.test(part)) {
			throw new Error(
				`Refusing to run "${command}" through cmd.exe: an argument contains a line break, which cmd.exe cannot pass safely`
			);
		}
	}

	const batch = BATCH_EXT.test(target);
	const line = [escapeCommand(target), ...args.map((arg) => escapeArgument(arg, batch))].join(' ');

	// Enable extensions for literal percents and disable delayed expansion for literal !.
	return {
		command: getEnv(env, 'COMSPEC') || 'cmd.exe',
		args: ['/d', '/e:on', '/v:off', '/s', '/c', `"${line}"`],
		windowsVerbatimArguments: true,
	};
}
