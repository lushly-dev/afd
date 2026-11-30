#!/usr/bin/env node
/**
 * Tailnet literal check: no tracked file names a machine's address on the owner's tailnet (#2472).
 *
 * The repository is public, and an address in Tailscale's ranges names one particular machine.
 * A deployment keeps its address on the host (the Factory Gateway's `etc/listen`) and callers
 * read it from their environment (`FACTORY_GATEWAY_URL`), so no file here needs one.
 *
 * Refused:
 * - an IPv4 literal in the shared address space Tailscale assigns from, 100.64.0.0/10 (first
 *   octet 100, second 64 to 127), including one written as a CIDR block;
 * - an IPv6 literal in Tailscale's ULA prefix, fd7a:115c:a1e0::/48, written out or compressed;
 * - an IPv4 literal written with escaped dots, as in a regular expression or a string holding one.
 * A dotted run of five or more numbers (a version) is not an address.
 *
 * Allowed, since they name the range or are what the range checks' tests use:
 * - the ranges themselves, `100.64.0.0/10` and `fd7a:115c:a1e0::/48`, and the bare prefix;
 * - the IPv4 range's edge addresses 100.64.0.0, 100.64.0.1, 100.64.1.1 and 100.127.255.254;
 * - `fd7a:115c:a1e0::5`, the one IPv6 address the range checks' tests use.
 * Host names are not matched, so `example` hosts (and every other name) pass.
 *
 * There is no escape comment: an address a test needs is one of the edge addresses.
 *
 * Usage: node scripts/check-tailnet-literals.mjs [--root <dir>] [<file>...]
 * Without files it scans every file git tracks under the root; with files (a hook's staged files)
 * only those, skipping any that no longer exist. Binary files (a NUL in the first 8 KiB) are
 * skipped. Exit 0 clean, 1 a literal found or nothing to scan, 2 a bad argument.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOWED_IPV4 = Object.freeze([
	'100.64.0.0',
	'100.64.0.1',
	'100.64.1.1',
	'100.127.255.254',
]);
export const ALLOWED_IPV6 = Object.freeze(['fd7a:115c:a1e0::', 'fd7a:115c:a1e0::5']);
export const ALLOWED_RANGES = Object.freeze(['100.64.0.0/10', 'fd7a:115c:a1e0::/48']);

/**
 * An IPv4 literal, its dots plain or escaped once or twice (a regular expression, or one inside a
 * string), with an optional `/prefix`. It is not part of a longer dotted run of numbers, such as a
 * version: no digit directly before or after it, no numeric label (`1.`, `v1.`) before it and no
 * number after its last dot. A host-name label before it (`host1.`) does not hide it.
 */
const IPV4 =
	/(?<!\d)(?<!(?:^|[^\w-])v?\d+\\{0,2}\.)(\d{1,3})\\{0,2}\.(\d{1,3})\\{0,2}\.(\d{1,3})\\{0,2}\.(\d{1,3})(?!\d|\\{0,2}\.\d)(\/\d{1,2})?/g;
/** Tailscale's ULA prefix and whatever address follows it, compressed or not. */
const IPV6 = /(?<![0-9a-f:])fd7a:115c:a1e0:[0-9a-f:]+(?:\/\d{1,3})?/gi;

const inTailnet = (a, b, c, d) =>
	[a, b, c, d].every((octet) => octet <= 255) && a === 100 && b >= 64 && b <= 127;

/** Every tailnet literal in `text`, as `{ line, column, literal }`. */
export function findLiterals(text) {
	const found = [];
	const lines = text.split(/\r?\n/);
	for (const [index, line] of lines.entries()) {
		for (const match of line.matchAll(IPV4)) {
			const literal = match[0].replaceAll('\\', '');
			const rest = match.slice(1);
			const octets = rest.slice(0, 4).map(Number);
			if (!inTailnet(...octets)) continue;
			const prefix = rest[4];
			if (prefix ? ALLOWED_RANGES.includes(literal) : ALLOWED_IPV4.includes(literal)) continue;
			found.push({ line: index + 1, column: match.index + 1, literal });
		}
		for (const match of line.matchAll(IPV6)) {
			const literal = match[0].toLowerCase();
			if (ALLOWED_IPV6.includes(literal) || ALLOWED_RANGES.includes(literal)) continue;
			found.push({ line: index + 1, column: match.index + 1, literal: match[0] });
		}
	}
	return found;
}

function isBinary(buffer) {
	return buffer.subarray(0, 8192).includes(0);
}

function trackedFiles(root) {
	const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
	return out.split('\0').filter(Boolean);
}

export function run(
	argv,
	{
		cwd = process.cwd(),
		error = console.error,
		pathOps = path,
		read = readFileSync,
		isFile = (target) => existsSync(target) && statSync(target).isFile(),
	} = {}
) {
	let root = pathOps.resolve(cwd);
	const files = [];
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--root') {
			if (!argv[i + 1]) {
				error('--root needs a directory');
				return 2;
			}
			root = pathOps.resolve(cwd, argv[++i]);
		} else if (argv[i].startsWith('--')) {
			error(`Unknown option ${argv[i]}`);
			return 2;
		} else {
			files.push(argv[i]);
		}
	}
	const explicit = files.length > 0;
	let paths;
	if (explicit) {
		paths = files.map((file) => pathOps.resolve(cwd, file)).filter((target) => isFile(target));
	} else {
		try {
			paths = trackedFiles(root).map((file) => pathOps.join(root, file));
		} catch (cause) {
			error(`Could not list the files git tracks in ${root}: ${cause.message}`);
			return 1;
		}
		paths = paths.filter((target) => isFile(target));
		if (paths.length === 0) {
			error(`No tracked files to scan in ${root}.`);
			return 1;
		}
	}
	const findings = [];
	for (const target of paths) {
		const buffer = read(target);
		if (isBinary(buffer)) continue;
		for (const hit of findLiterals(buffer.toString('utf8'))) {
			// The repository's own spelling of a path, `/`-separated on Windows too.
			const named = pathOps.relative(root, target).split(pathOps.sep).join('/');
			findings.push(`${named}:${hit.line}:${hit.column}: ${hit.literal}`);
		}
	}
	if (findings.length === 0) return 0;
	for (const finding of findings) error(finding);
	error(
		`\n${findings.length} tailnet address(es) found. The repository is public: keep a deployment's ` +
			'address on its host and read it from the environment (for the Factory Gateway, ' +
			'FACTORY_GATEWAY_URL; docs/operations/factory-gateway.md says where it lives). A test that ' +
			`needs an address in the range uses one of ${[...ALLOWED_IPV4, ...ALLOWED_IPV6].join(', ')}.`
	);
	return 1;
}

/**
 * Whether `entry` (`process.argv[1]`) refers to `moduleUrl` (`import.meta.url`).
 * Uses native real paths so junctions, symlinks and Windows/macOS path-case differences
 * cannot skip the scan (#3289).
 */
export function isEntry(
	entry = process.argv[1],
	moduleUrl = import.meta.url,
	{
		realpath = realpathSync.native,
		fallbackRealpath = realpathSync,
		platform = process.platform,
	} = {}
) {
	if (!entry) return false;
	const modulePath = fileURLToPath(moduleUrl);
	const same = (a, b) => (platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
	try {
		return same(realpath(entry), realpath(modulePath));
	} catch {
		try {
			return same(fallbackRealpath(entry), fallbackRealpath(modulePath));
		} catch {
			return false;
		}
	}
}

if (isEntry()) {
	process.exitCode = run(process.argv.slice(2));
}
