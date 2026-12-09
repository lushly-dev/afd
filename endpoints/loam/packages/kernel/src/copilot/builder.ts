/**
 * @fileoverview The copilot's `builder` profile (phase 7 specification, section 8; D195, D219): the frozen tool lists,
 * the binding of a builder session's calls to its own artifact, 3.7's exemption for the draft's own loop, and the
 * profile's preamble. A chunk of its own, loaded by the copilot's commands the first time a session lists its tools or
 * calls an `app-*` command, so `late-copilot` holds only the hooks. It imports nothing of `builder/` (the kernel's
 * domains), whose lists `builder.test.ts` holds equal to these.
 */

import type { CopilotSessionV1 } from './types.js';

/** Section 8's tools, with D215's chunked import: what a builder session adds to the usual list. */
export const BUILDER_TOOLS: readonly string[] = Object.freeze([
	'app-create',
	'app-import',
	'app-import-chunk',
	'app-import-finish',
	'app-artifact-list',
	'app-artifact-get',
	'app-draft-read',
	'app-draft-write',
	'app-check',
	'app-kit-list',
	'app-preview',
	'app-draft-log-list',
	'app-publish',
	'app-version-list',
	'app-version-restore',
	'app-export',
	'app-usage-get',
	'app-artifact-delete',
]);

/** The four builder entry points an ordinary session keeps visible (section 8). */
const ORDINARY_BUILDER_TOOLS: readonly string[] = Object.freeze([
	'app-create',
	'app-artifact-list',
	'app-artifact-get',
	'app-usage-get',
]);

/** The ones an ordinary session never lists or calls: every tool of {@link BUILDER_TOOLS} but four (section 8). */
export const BUILDER_ONLY_TOOLS: readonly string[] = Object.freeze(
	BUILDER_TOOLS.filter((name) => !ORDINARY_BUILDER_TOOLS.includes(name))
);

/** D219's bound commands: their `artifact` is the session's, filled when omitted, refused when another. */
export const BUILDER_BOUND: readonly string[] = Object.freeze([
	'app-artifact-get',
	'app-draft-read',
	'app-draft-write',
	'app-check',
	'app-preview',
	'app-draft-log-list',
	'app-publish',
	'app-version-list',
	'app-version-restore',
	'app-export',
	'app-artifact-delete',
]);

/** 3.7's loop: the non-destructive commands on one artifact that keep section 6's modes under the exemption. */
export const BUILDER_LOOP: readonly string[] = Object.freeze([
	'app-draft-read',
	'app-draft-write',
	'app-check',
	'app-preview',
	'app-draft-log-list',
]);

/** The tool list without what the session may not list: an ordinary session drops {@link BUILDER_ONLY_TOOLS}. */
export const dropsTool = (session: Pick<CopilotSessionV1, 'profile'>, name: string): boolean =>
	session.profile !== 'builder' && BUILDER_ONLY_TOOLS.includes(name);

/** How the session's tool list is made: what it drops, and what a builder session lists first, within the cap. */
export const listing = (
	session: Pick<CopilotSessionV1, 'profile'>
): [drops: (name: string) => boolean, first: readonly string[]] => [
	(name) => dropsTool(session, name),
	session.profile === 'builder' ? BUILDER_TOOLS : ORDINARY_BUILDER_TOOLS,
];

/** What {@link bind} decides for one call: the input to dispatch, or why it is refused before dispatch. */
export type BoundCallV1 =
	| { input: unknown }
	| { tool: true }
	| { error: [message: string, suggestion: string] };

/**
 * D219 on the host, before dispatch. An ordinary session's call of a builder-only tool, and a builder session's of an
 * `app-*` command neither in {@link BUILDER_TOOLS} nor among the session's usual tools (`listed`), are refused as no
 * tool of the session; a builder session's bound command that omits `artifact` gets the session's, and one that names
 * another is refused (`APP_NOT_BOUND`).
 */
export function bind(
	session: Pick<CopilotSessionV1, 'profile' | 'artifact'>,
	name: string,
	input: unknown,
	listed: (name: string) => boolean
): BoundCallV1 {
	if (session.profile !== 'builder') return dropsTool(session, name) ? { tool: true } : { input };
	if (name.startsWith('app-') && !BUILDER_TOOLS.includes(name) && !listed(name))
		return { tool: true };
	const own = session.artifact;
	if (!BUILDER_BOUND.includes(name)) return { input };
	// A builder session stored with no artifact is malformed: its bound commands reach none.
	if (own === undefined) return { tool: true };
	if (input === undefined) return { input: { artifact: own } };
	if (typeof input !== 'object' || input === null || Array.isArray(input)) return { input };
	const named = (input as { artifact?: unknown }).artifact;
	if (named === undefined) return { input: { ...input, artifact: own } };
	return named === own
		? { input }
		: {
				error: [
					`This builder session is bound to artifact '${own}'`,
					"Omit artifact, or name the session's own; another artifact needs its own builder session",
				],
			};
}

/**
 * 3.7's exemption, its first two conditions: a builder session's loop command on its own stored artifact, while every
 * taint source of the session is that artifact. The third, the draft's grants, is the builder's to answer.
 */
export function inLoop(
	session: Pick<CopilotSessionV1, 'profile' | 'artifact'> | undefined,
	name: string,
	input: unknown,
	sources: readonly string[]
): boolean {
	const own = session?.profile === 'builder' ? session.artifact : undefined;
	return (
		own !== undefined &&
		BUILDER_LOOP.includes(name) &&
		(input as { artifact?: unknown } | null)?.artifact === own &&
		sources.length > 0 &&
		sources.every((source) => source === `artifact:${own}`)
	);
}

/** 3.7's exemption whole: {@link inLoop}, then the draft's grants, which `narrow` reads only when the rest hold. */
export async function exempt(
	session: CopilotSessionV1 | null | undefined,
	name: string,
	input: unknown,
	sources: readonly string[],
	narrow: () => Promise<boolean> | undefined
): Promise<boolean> {
	return inLoop(session ?? undefined, name, input, sources) && (await narrow()) === true;
}

/** The profile's preamble: the three skills' text, bundled at build time, in a chunk of its own (section 8). */
export async function preamble(): Promise<string> {
	return (await import('./builder-preamble.js')).BUILDER_PREAMBLE;
}
