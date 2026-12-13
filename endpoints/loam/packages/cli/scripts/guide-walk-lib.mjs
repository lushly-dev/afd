/**
 * Shared CommonMark-aware guide parser, offline-egress guard, and cross-platform execution helpers
 * used by both `endpoints/loam/packages/testing/src/guide-walk.test.ts` (`P8-G3`) and
 * `endpoints/loam/packages/web/test/browser/apps/builder-guide.test.ts` (`P8-G4` / `P8-G3` browser).
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const LOAM_PACKAGES = resolve(SCRIPT_DIR, '../..');
export const GUIDES_DIR = resolve(LOAM_PACKAGES, '../docs/guides');
export const CLI_BIN = join(LOAM_PACKAGES, 'cli/bin/loam.mjs');
export const LINK_TOOLCHAIN_SCRIPT = join(SCRIPT_DIR, 'link-offline-toolchain.mjs');
export const WEB_DIST_DIR = join(LOAM_PACKAGES, 'web/dist');

const SHELL_LANGS = new Set(['sh', 'bash', 'shell']);
const READER_PATTERN = /\bReader:\s*\*\*(Author|Deployer|Operator|Both|Author\s*\/\s*Operator)\*\*/;

/** Count and strip leading CommonMark blockquote markers (`> `) from a line without eating list indent. */
function splitBlockquote(line) {
	const match = /^((?:[ \t]{0,3}>[ \t]?)+)(.*)$/.exec(line);
	if (!match) return { quotePrefix: '', quoteDepth: 0, rest: line };
	const quotePrefix = match[1] ?? '';
	const quoteDepth = (quotePrefix.match(/>/g) ?? []).length;
	return { quotePrefix, quoteDepth, rest: match[2] ?? '' };
}

/**
 * Strip exactly `depth` leading CommonMark blockquote markers (`>` with optional single following
 * space) from `line`. Returns `{ matched: false }` when `line` has exited the blockquote.
 */
function stripQuoteDepth(line, depth) {
	let rest = line;
	for (let k = 0; k < depth; k += 1) {
		const m = /^[ \t]{0,3}>[ \t]?(.*)$/.exec(rest);
		if (!m) return { matched: false, rest: line };
		rest = m[1] ?? '';
	}
	return { matched: true, rest };
}

/** Recursively list every Markdown file under `dir`, excluding the top-level `reference/` directory. */
export async function listGuideFiles(dir, root = dir) {
	const found = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (dir === root && entry.name === 'reference') continue;
			found.push(...(await listGuideFiles(full, root)));
		} else if (entry.isFile() && entry.name.endsWith('.md')) {
			found.push(relative(root, full).replaceAll('\\', '/'));
		}
	}
	return found.sort();
}

/** Extract the first paragraph following the top `# Title` heading. */
function firstParagraphOf(lines) {
	let seenTitle = false;
	const para = [];
	for (const raw of lines) {
		const trimmed = raw.trim();
		if (!seenTitle) {
			if (trimmed.startsWith('# ')) seenTitle = true;
			continue;
		}
		if (trimmed === '' || trimmed.startsWith('<!--')) {
			if (para.length > 0) break;
			continue;
		}
		if (trimmed.startsWith('#')) break;
		para.push(trimmed);
	}
	return para.join(' ');
}

/** Parse HTML annotation comments immediately preceding a fenced shell block (including inside blockquotes). */
function parsePrecedingAnnotations(lines, fenceIndex) {
	const comments = [];
	for (let i = fenceIndex - 1; i >= 0; i -= 1) {
		const trimmed = splitBlockquote(lines[i] ?? '').rest.trim();
		if (trimmed === '') {
			if (comments.length > 0) break;
			continue;
		}
		if (/^<!--[\s\S]*-->$/.test(trimmed)) {
			comments.unshift(trimmed);
			continue;
		}
		break;
	}

	let run = false;
	let sawNotRun = false;
	let notRunReason;
	const expects = [];
	const errors = [];

	for (const comment of comments) {
		const inner = comment.slice(4, -3).trim();
		if (inner === 'guide-run') {
			run = true;
			continue;
		}
		const expectMatch = /^guide-expect:\s*([\s\S]+)$/.exec(inner);
		if (expectMatch) {
			expects.push((expectMatch[1] ?? '').trim());
			continue;
		}
		const notRunMatch = /^not-run:\s*([\s\S]*)$/.exec(inner);
		if (notRunMatch) {
			sawNotRun = true;
			const reason = (notRunMatch[1] ?? '').trim();
			if (!reason) {
				errors.push(`Line ${fenceIndex + 1}: empty <!-- not-run: ... --> reason`);
			} else {
				notRunReason = reason;
			}
		}
	}

	if (run && sawNotRun) {
		errors.push(`Line ${fenceIndex + 1}: block has both <!-- guide-run --> and <!-- not-run -->`);
	} else if (!run && !sawNotRun) {
		if (expects.length > 0) {
			errors.push(`Line ${fenceIndex + 1}: <!-- guide-expect --> requires <!-- guide-run -->`);
		} else {
			errors.push(
				`Line ${fenceIndex + 1}: unmarked shell fence (add <!-- guide-run --> or <!-- not-run: <reason> -->)`
			);
		}
	}

	return { run, notRunReason, expects, errors };
}

/** Parse one guide Markdown file for reader metadata and CommonMark-annotated shell fences. */
export function parseGuidePage(markdown) {
	const lines = markdown.split(/\r?\n/);
	const firstPara = firstParagraphOf(lines);
	const hasReaderInFirstParagraph = READER_PATTERN.test(firstPara);
	const blocks = [];
	const errors = [];

	let i = 0;
	while (i < lines.length) {
		const { quoteDepth, rest } = splitBlockquote(lines[i] ?? '');
		const open = /^([ \t]*)(`{3,}|~{3,})[ \t]*([^\s`~]*)(?:[ \t]+.*)?$/.exec(rest);
		if (!open) {
			i += 1;
			continue;
		}
		const indent = open[1] ?? '';
		const marker = open[2] ?? '```';
		const lang = (open[3] ?? '').toLowerCase();
		const closeRe = new RegExp(`^[ \\t]*${marker[0]}{${marker.length},}[ \\t]*$`);
		const bodyLines = [];
		let j = i + 1;
		let closed = false;
		while (j < lines.length) {
			const rawLine = lines[j] ?? '';
			let content = rawLine;
			if (quoteDepth > 0) {
				const stripped = stripQuoteDepth(rawLine, quoteDepth);
				if (!stripped.matched) break;
				content = stripped.rest;
			}
			if (closeRe.test(content)) {
				closed = true;
				break;
			}
			bodyLines.push(indent && content.startsWith(indent) ? content.slice(indent.length) : content);
			j += 1;
		}
		if (!closed) {
			errors.push(`Line ${i + 1}: unclosed fenced code block`);
			i = j;
			continue;
		}

		if (SHELL_LANGS.has(lang)) {
			const ann = parsePrecedingAnnotations(lines, i);
			errors.push(...ann.errors);
			if (ann.errors.length === 0) {
				if (ann.run) {
					blocks.push({
						kind: 'run',
						line: i + 1,
						code: bodyLines.join('\n'),
						expects: ann.expects,
					});
				} else if (ann.notRunReason !== undefined) {
					blocks.push({ kind: 'not-run', line: i + 1, reason: ann.notRunReason });
				}
			}
		}

		i = j + 1;
	}

	return { hasReaderInFirstParagraph, blocks, errors };
}

/** Resolve a POSIX bash executable across Linux, macOS, and Windows (Git Bash). */
export function resolveBash() {
	if (process.platform !== 'win32') return 'bash';
	const programFiles = process.env.ProgramFiles ?? process.env['ProgramFiles(x86)'];
	const candidates = programFiles
		? [
				join(programFiles, 'Git', 'bin', 'bash.exe'),
				join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
				'bash',
			]
		: ['bash'];
	for (const candidate of candidates) {
		if (candidate === 'bash' || existsSync(candidate)) return candidate;
	}
	return 'bash';
}

/** Clone `process.env` and set `PATH` without duplicate `Path`/`PATH` entries on Windows. */
export function envWithPrependedPath(binDir, extra) {
	const out = {};
	let existingPath = '';
	for (const [key, value] of Object.entries(process.env)) {
		if (/^path$/i.test(key)) {
			if (value) existingPath = existingPath ? `${existingPath}${delimiter}${value}` : value;
			continue;
		}
		out[key] = value;
	}
	out.PATH = existingPath ? `${binDir}${delimiter}${existingPath}` : binDir;
	for (const [key, value] of Object.entries(extra)) {
		if (value !== undefined) out[key] = value;
	}
	return out;
}

/**
 * Node preload injected via `NODE_OPTIONS=--import` so every child Node process blocks external
 * network egress (`ERR_OFFLINE_EGRESS_DENIED`) while preserving strict loopback (`127.0.0.0/8`
 * IPv4 literals only, `::1`, `::ffff:127.0.0.0/8`, and exact `localhost`).
 */
const OFFLINE_GUARD_SOURCE = `import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';

const isLoopback = (host) => {
	if (!host) return true;
	const clean = String(host).toLowerCase().replace(/^\\[|\\]$/g, '');
	if (clean === 'localhost' || clean === '::1') return true;
	const ipv4 = clean.startsWith('::ffff:') ? clean.slice(7) : clean;
	return net.isIPv4(ipv4) && ipv4.startsWith('127.');
};
const denied = (target) =>
	Object.assign(new Error(\`Offline guide-walk denied external connection to \${target}\`), {
		code: 'ERR_OFFLINE_EGRESS_DENIED',
	});

const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function patchedConnect(...args) {
	const first = args[0];
	const normalized = Array.isArray(first) ? first[0] : first;
	let host;
	if (typeof normalized === 'object' && normalized !== null) {
		if (normalized.path) return origConnect.apply(this, args);
		host = normalized.host ?? normalized.hostname;
	} else if (typeof normalized === 'number' || typeof normalized === 'string') {
		if (typeof normalized === 'string' && !/^\\d+$/.test(normalized)) {
			return origConnect.apply(this, args);
		}
		if (typeof args[1] === 'string') host = args[1];
	}
	if (host && !isLoopback(host)) {
		throw denied(host);
	}
	return origConnect.apply(this, args);
};

const origTlsConnect = tls.connect;
tls.connect = function patchedTlsConnect(...args) {
	const first = args[0];
	const host =
		typeof first === 'object' && first !== null
			? (first.host ?? first.servername)
			: typeof args[1] === 'string'
				? args[1]
				: undefined;
	if (host && !isLoopback(host)) {
		throw denied(host);
	}
	return origTlsConnect.apply(this, args);
};

const origLookup = dns.lookup;
dns.lookup = function patchedLookup(hostname, ...rest) {
	if (!isLoopback(hostname)) {
		const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null;
		const err = denied(hostname);
		if (cb) {
			queueMicrotask(() => cb(err));
			return;
		}
		throw err;
	}
	return origLookup.call(this, hostname, ...rest);
};

const origPromisesLookup = dns.promises.lookup;
dns.promises.lookup = async function patchedPromisesLookup(hostname, ...rest) {
	if (!isLoopback(hostname)) throw denied(hostname);
	return origPromisesLookup.call(this, hostname, ...rest);
};

if (typeof globalThis.fetch === 'function') {
	const origFetch = globalThis.fetch;
	globalThis.fetch = function patchedFetch(input, init) {
		const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
		if (urlStr) {
			const parsed = new URL(urlStr);
			if (!isLoopback(parsed.hostname)) {
				return Promise.reject(denied(parsed.hostname));
			}
		}
		return origFetch.call(this, input, init);
	};
}
`;

let cachedUnshareSupport;

/** Check once whether Linux user+network namespaces (`unshare -Urn`) can bring up loopback-only isolation. */
function supportsLoopbackNamespace() {
	if (cachedUnshareSupport !== undefined) return cachedUnshareSupport;
	if (process.platform !== 'linux') {
		cachedUnshareSupport = false;
		return false;
	}
	const probe = spawnSync('unshare', ['-Urn', 'sh', '-c', 'ip link set lo up'], {
		stdio: 'ignore',
		timeout: 5_000,
	});
	cachedUnshareSupport = probe.status === 0;
	return cachedUnshareSupport;
}

/** Write offline CLI shims, external-egress guard, and web dist path into `envRoot`. */
export async function prepareGuideEnvironment(envRoot, options = {}) {
	const binDir = join(envRoot, 'bin');
	await mkdir(binDir, { recursive: true });

	const writeNodeShim = async (name, targetScript) => {
		const shimPath = join(binDir, name);
		const content = `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(targetScript)} "$@"\n`;
		await writeFile(shimPath, content, 'utf8');
		await chmod(shimPath, 0o755);
		return shimPath;
	};

	await writeNodeShim('loam', CLI_BIN);
	const setupShim = await writeNodeShim('loam-toolchain-setup', LINK_TOOLCHAIN_SCRIPT);

	const guardPath = join(envRoot, 'offline-guard.mjs');
	await writeFile(guardPath, OFFLINE_GUARD_SOURCE, 'utf8');
	const guardImport = `--import=${pathToFileURL(guardPath).href}`;
	const nodeOptions = process.env.NODE_OPTIONS
		? `${process.env.NODE_OPTIONS} ${guardImport}`
		: guardImport;

	const explicitDist = options.webDist ?? process.env.LOAM_WEB_DIST;
	let webDist;
	if (explicitDist) {
		webDist = resolve(explicitDist);
		if (!existsSync(join(webDist, 'index.html'))) {
			throw new Error(`LOAM_WEB_DIST does not contain index.html: ${webDist}`);
		}
	} else if (existsSync(join(WEB_DIST_DIR, 'index.html'))) {
		webDist = WEB_DIST_DIR;
	} else {
		webDist = join(envRoot, 'fixture-web-dist');
		await mkdir(join(webDist, 'assets'), { recursive: true });
		await writeFile(
			join(webDist, 'index.html'),
			`<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'" />
		<title>Loam</title>
	</head>
	<body><script type="module" src="./assets/index.js"></script></body>
</html>
`,
			'utf8'
		);
		await writeFile(join(webDist, 'assets/index.js'), 'export {};\n', 'utf8');
	}

	const env = envWithPrependedPath(binDir, {
		LOAM_PACKAGES,
		LOAM_WEB_DIST: webDist,
		LOAM_TOOLCHAIN_SETUP: setupShim,
		NODE_OPTIONS: nodeOptions,
		npm_config_offline: 'true',
		COREPACK_ENABLE_NETWORK: '0',
		http_proxy: 'http://127.0.0.1:1',
		https_proxy: 'http://127.0.0.1:1',
		HTTP_PROXY: 'http://127.0.0.1:1',
		HTTPS_PROXY: 'http://127.0.0.1:1',
		no_proxy: '127.0.0.1,localhost,::1',
		NO_PROXY: '127.0.0.1,localhost,::1',
		NO_COLOR: '1',
	});

	return { env, bash: resolveBash() };
}

/**
 * Execute one shell block under the offline environment, adding a Linux loopback-only network
 * namespace (`unshare -Urn`) whenever the host kernel permits unprivileged user namespaces.
 */
export function runGuideShellBlock(code, { cwd, env, bash = resolveBash(), timeout = 90_000 }) {
	if (supportsLoopbackNamespace()) {
		return spawnSync(
			'unshare',
			['-Urn', bash, '-euo', 'pipefail', '-c', `ip link set lo up\n${code}`],
			{ cwd, env, encoding: 'utf8', timeout }
		);
	}
	return spawnSync(bash, ['-euo', 'pipefail', '-c', code], {
		cwd,
		env,
		encoding: 'utf8',
		timeout,
	});
}
