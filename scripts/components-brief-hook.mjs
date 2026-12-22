#!/usr/bin/env node
/**
 * Claude Code hooks for this repository (`.claude/settings.json`): before a Write or Edit whose new
 * text uses a `violet-elements` tag, remind the agent to brief on those components with
 * `scripts/components-brief.mjs`, until it has done so once in the session.
 *
 * Step C5 of Component Briefs found that design.md, the loam-design skill and AGENTS.md did not get
 * agents to brief (2 of 3 sessions skipped it); naming the call at the moment it matters did. It
 * names a command and not Umbel's `components-brief` tool, because that server starts only where
 * `umbel-first-party` has been built, which was almost nowhere (#5568). Either one counts.
 *
 * Context a PreToolUse hook adds reaches the agent with the tool's result, after the file is written,
 * so the first such write in a session is refused once, with the reminder as the reason: the agent
 * briefs and writes again. Every later write goes ahead, briefed or not, so a session that cannot
 * brief is slowed by one refusal and never stopped.
 *
 *   node scripts/components-brief-hook.mjs pre    PreToolUse on Write|Edit: maybe refuse once
 *   node scripts/components-brief-hook.mjs post   PostToolUse on Umbel's tool: mark the session
 *                                                 (scripts/components-brief.mjs marks its own)
 *
 * Each reads the hook's JSON on stdin. Any failure is silent: a reminder is not worth a broken edit.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const COMMAND = 'node scripts/components-brief.mjs';

/** Umbel's tool for the same brief, where its server runs. */
export const TOOL = 'mcp__umbel__components-brief';

/** Files whose text can put a component on a page. */
const SOURCE = new Set(['.html', '.js', '.jsx', '.mjs', '.ts', '.tsx', '.vue', '.svelte']);

/** The library itself: its authors work from its source, not from a brief of it. */
const LIBRARY = ['foundations', 'fast-af', 'packages', 'violet-elements'].join(sep);

/** Where Loam's own rules replace some of the library's. */
const LOAM = ['endpoints', 'loam'].join(sep);

/** A tag as markup or code names it: `<violet-button`, `'violet-button'`, `"violet-button"`. */
const TAG = /(?:<|['"`])(violet-[a-z][a-z0-9]*(?:-[a-z0-9]+)*)\b/g;

/** The tags `text` uses, sorted, without repeats. */
export function tagsIn(text) {
	const found = new Set();
	for (const match of text.matchAll(TAG)) found.add(match[1]);
	return [...found].sort();
}

/** The new text a Write or Edit puts in its file. */
function newText(input) {
	if (typeof input?.content === 'string') return input.content;
	if (typeof input?.new_string === 'string') return input.new_string;
	return '';
}

/**
 * Where a session's mark lives: written when the hook has refused once or the session has briefed.
 * The id is reduced to safe characters.
 */
export function markPath(session, directory = join(tmpdir(), 'afd-components-brief')) {
	return join(directory, String(session).replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown');
}

/**
 * The hook's answer to one PreToolUse event, or `undefined` for none. `root` is the project
 * directory, `marked` whether the session has briefed or been refused once already.
 */
export function reminder(event, { root, marked }) {
	if (marked) return undefined;
	if (!['Write', 'Edit'].includes(event?.tool_name)) return undefined;
	const path = event.tool_input?.file_path;
	if (typeof path !== 'string' || !SOURCE.has(extname(path))) return undefined;
	const inside = relative(root, resolve(root, path));
	if (inside === LIBRARY || inside.startsWith(LIBRARY + sep)) return undefined;
	const tags = tagsIn(newText(event.tool_input));
	if (tags.length === 0) return undefined;
	const loam = inside.startsWith(LOAM + sep) ? ' --consumer loam' : '';
	return {
		hookSpecificOutput: {
			hookEventName: 'PreToolUse',
			permissionDecision: 'deny',
			permissionDecisionReason: `Not written yet: this edit uses ${tags.join(', ')}. Before writing with violet-elements, run \`${COMMAND}${loam} ${tags.join(' ')}\` from the repository root, adding any other component the change uses (one call; it needs no server). Follow its answer (attributes and values, usage and accessibility guidance, shared rules; omitted says how to get the rest), then make the edit again. This is asked once a session: if the command fails, make the edit again as it was, and say so in your report.`,
		},
	};
}

function readStdin() {
	try {
		return JSON.parse(readFileSync(0, 'utf8'));
	} catch {
		return undefined;
	}
}

function main(mode) {
	const event = readStdin();
	if (!event) return;
	const mark = markPath(event.session_id);
	const write = (why) => {
		mkdirSync(join(mark, '..'), { recursive: true });
		writeFileSync(mark, `${why} ${new Date().toISOString()}\n`);
	};
	if (mode === 'post') {
		if (event.tool_name === TOOL) write('briefed');
		return;
	}
	const root = process.env.CLAUDE_PROJECT_DIR || event.cwd || process.cwd();
	const output = reminder(event, { root, marked: existsSync(mark) });
	if (!output) return;
	write('refused');
	process.stdout.write(`${JSON.stringify(output)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main(process.argv[2]);
	} catch {
		// Silent by design: see the header.
	}
}
