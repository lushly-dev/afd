/**
 * The failure codes Mail's engine and Loam give, read from their sources, for V9's tests of who it names (F7k re-checks
 * 42 and 43, findings 286 and 292). `src/replyset-codes.ts` is checked against them.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A path from this file, as the file system names it: a checkout's path with a space in it works (finding 293). */
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * Every file under `dir` ending `ext`, its text. The engine's `doubles/` are skipped: they play Google's side in tests,
 * and the strings they answer with are Google's, never a code Mail's engine gives.
 */
function sources(dir: string, ext: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return name === 'doubles' ? [] : sources(path, ext);
		return name.endsWith(ext) ? [readFileSync(path, 'utf8')] : [];
	});
}

/**
 * Strings the engine reads in Google's answers, never gives as its own code: Gmail's reason for a token without the
 * scope (`provider/gmail/mod.rs`, D2 #4316).
 */
const GOOGLE_STRINGS: ReadonlySet<string> = new Set(['ACCESS_TOKEN_SCOPE_INSUFFICIENT']);

const all = (text: string, pattern: RegExp) =>
	[...text.matchAll(pattern)].map((match) => match[1] as string);

/** The codes Mail's engine gives, and how many of each kind its sources write. */
export function mailSources() {
	const engine = sources(here('../../engine/src/'), '.rs').join('\n');
	const afd = readFileSync(here('../../../../../../packages/rust/src/errors.rs'), 'utf8');
	// The AFD crate's `error_codes` constants, by name: what an `error_codes::NAME` reference gives.
	const constants = new Map(
		[...afd.matchAll(/pub const ([A-Z][A-Z0-9_]*): &str = "([A-Z][A-Z0-9_]*)";/g)].map(
			(match) => [match[1] as string, match[2] as string] as const
		)
	);
	const words = all(engine, /"([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)"/g).filter(
		(code) => !/^(?:LOAM_MAIL|XDG|CARGO|CATEGORY)_/.test(code) && !GOOGLE_STRINGS.has(code)
	);
	// A code of one word, where the engine gives one: a `CommandError`'s, or a refusal beside its HTTP status.
	const single = all(
		engine,
		/(?:CommandError::new\(\s*|StatusCode::[A-Z_]+,\s*)"([A-Z][A-Z0-9]{2,})"/g
	);
	const named = all(engine, /error_codes::([A-Z][A-Z0-9_]*)/g).map(
		(name) => constants.get(name) ?? `unresolved ${name}`
	);
	return {
		codes: new Set([...words, ...single, ...named]),
		counts: {
			words: words.length,
			single: single.length,
			named: named.length,
			constants: constants.size,
		},
	};
}

/** The codes Loam gives a mounted call: its kernel's, its mount's and its hosted relay's. */
export function loamSources() {
	// Each file is named whole, so `loam-plugins.yml`'s paths can name it and a Loam change to it runs this test.
	const errors = readFileSync(here('../../../../packages/kernel/src/errors.ts'), 'utf8');
	const union = errors.slice(errors.indexOf('export type LoamKernelErrorCode'));
	const kernel = all(union.slice(0, union.indexOf("';\n") + 2), /'([A-Z][A-Z0-9_]{2,})'/g);
	const mounted = readFileSync(
		here('../../../../packages/kernel/src/apps/mounted-failures.ts'),
		'utf8'
	);
	const mount = all(mounted.split('const MOUNT_FAILURES')[0] ?? '', /'([A-Z][A-Z0-9_]{2,})'/g);
	const relay = all(
		readFileSync(here('../../../../packages/host/src/relay/refusals.ts'), 'utf8'),
		/^\t([A-Z][A-Z0-9_]+): \d+,$/gm
	);
	return {
		codes: new Set([...kernel, ...mount, ...relay]),
		counts: { kernel: kernel.length, mount: mount.length, relay: relay.length },
	};
}

/**
 * The codes a test expects a create, Save or Cancel to be refused with only before anything of it was written, so said
 * "Not done" (F7k re-checks 45 and 46, findings 298 and 302). Written out here from the sources, never read from the
 * app, so a code moved into or out of the app's list fails its test: Mail's engine's refusals before its store commits
 * (`engine/src/replysets.rs`, `stories.rs:1110` to 1125, `store/replysets.rs:1138` and 1160 to 1278, the store opened),
 * Loam's grant and question gates, and the hosted relay's refusals given before it forwards (`host/src/relay`).
 */
export const REFUSED_BEFORE_WRITING: ReadonlySet<string> = new Set(
	`INVALID_INPUT ACCOUNT_NOT_FOUND MESSAGE_NOT_FOUND STORY_NOT_FOUND REPLYSET_NOT_FOUND REPLYSET_CHANGED WORK_RUNNING
	SEND_OUTCOME_UNKNOWN PREVIEW_TOO_LARGE STORE_IN_USE STORE_NEWER CALL_NOT_GRANTED MOUNT_PREVIEW_CHANGED
	MOUNT_APPROVAL_UNAVAILABLE OVERLAY_MODAL_BUSY RATE_LIMITED HUMAN_REQUIRED CONFIRMATION_DECLINED REQUEST_NOT_SAME_ORIGIN
	REQUEST_INVALID REQUEST_TOO_LARGE AGENT_CANNOT_SIGN_IN INSTANCE_UNKNOWN MOUNT_BATCH_REFUSED MOUNT_METHOD_REFUSED
	MOUNT_COMMAND_NOT_EXPOSED MOUNT_PROJECT_NOT_LISTED MOUNT_SPACE_PINNED WORKSPACE_NOT_MEMBER PROJECT_NOT_FOUND
	PROJECT_ARCHIVED MOUNT_SESSION_UNKNOWN MOUNT_LIMIT`
		.trim()
		.split(/\s+/)
);

/** The AFD runtime's codes, which Mail's engine and Loam's kernel each give, written out (finding 302). */
export const RUNTIME_GIVEN: ReadonlySet<string> = new Set([
	'COMMAND_EXECUTION_ERROR',
	'COMMAND_NOT_FOUND',
	'INTERNAL_ERROR',
	'VALIDATION_ERROR',
]);
