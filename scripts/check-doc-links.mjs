#!/usr/bin/env node
/**
 * Doc link guard: every relative Markdown link in a tracked `.md` file names a tracked file, or a
 * folder that holds one.
 *
 * Moving a feature folder between `proposed/`, `active/` and `complete/`, or importing files from
 * another repository, leaves links pointing where nothing is (#1257). This check reads each
 * tracked Markdown file, blanks fenced code blocks and inline code, and resolves the destination of
 * every `](target)`, so a link text that wraps onto the next line and an image inside a link are
 * both read, as is a `<target with spaces>` destination. URLs, anchors in the same page and
 * root-relative paths are skipped, and so is the `#anchor` after a path. A target is compared with
 * git's tracked paths, spelled exactly, so a link that only resolves on a case-insensitive file
 * system (Windows, macOS) fails here too.
 *
 * Not checked: `.changeset/` entries, whose links are written for the changelog they become part
 * of, not for the folder they wait in.
 * Nor are reference-style definitions (`[x]: path`) or HTML `href` and `src`. A destination that
 * itself contains `)` is reported broken at the `)`, a link in an indented (four-space) code block
 * is read as a link, and a link through a tracked symlink (`.agents/skills`) or to a file not yet
 * `git add`ed is reported broken.
 *
 * Usage: node scripts/check-doc-links.mjs [--root <path>]   (default: the current directory)
 * Exit code 1 = broken links found, each printed as file:line and its target, or no Markdown file
 * found to check.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';

const rootFlag = process.argv.indexOf('--root');
const root = resolve(rootFlag > 0 ? process.argv[rootFlag + 1] : '.');
const SKIPPED = ['.changeset/'];
/** A link destination: `](<anything but > or a newline>)` or `](no-spaces)`, with an optional title. */
const DESTINATION = /\]\(\s*(?:<([^>\n]*)>|([^\s)]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
const EXTERNAL = /^[a-z][a-z0-9+.-]*:/i;

const tracked = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' })
	.split('\0')
	.filter(Boolean);
const paths = new Set(tracked);
const folders = new Set(['']);
for (const file of tracked) {
	for (let dir = posix.dirname(file); dir !== '.' && !folders.has(dir); dir = posix.dirname(dir))
		folders.add(dir);
}
const files = tracked.filter(
	(file) => file.endsWith('.md') && !SKIPPED.some((prefix) => file.startsWith(prefix))
);

/** The text with fenced blocks and inline code replaced by spaces, keeping every newline. */
function prose(text) {
	let fence = null;
	return text
		.split('\n')
		.map((line) => {
			const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
			if (marker && (fence === null || (marker[0] === fence[0] && marker.length >= fence.length))) {
				fence = fence === null ? marker : null;
				return '';
			}
			if (fence !== null) return '';
			return line.replace(/(`+)[^`]*?\1/g, (code) => ' '.repeat(code.length));
		})
		.join('\n');
}

const broken = [];
for (const file of files) {
	const path = join(root, file);
	if (!existsSync(path)) continue; // deleted in the working tree
	const text = prose(readFileSync(path, 'utf8'));
	for (const match of text.matchAll(DESTINATION)) {
		const target = match[1] ?? match[2];
		if (!target || EXTERNAL.test(target) || target.startsWith('#') || target.startsWith('/'))
			continue;
		let relative = target.split('#')[0].split('?')[0];
		if (!relative) continue;
		try {
			relative = decodeURIComponent(relative);
		} catch {}
		const resolved = posix
			.normalize(posix.join(posix.dirname(file), relative))
			.replace(/\/$/, '')
			.replace(/^\.$/, '');
		if (resolved.startsWith('../') || !(paths.has(resolved) || folders.has(resolved))) {
			const line = text.slice(0, match.index).split('\n').length;
			broken.push(`${file}:${line}: ${target}`);
		}
	}
}

if (files.length === 0) {
	console.error(`  ✘ No tracked Markdown file under ${root}`);
	console.error('    💡 Run it from the repository root, or pass --root <repository>');
	process.exit(1);
}
if (broken.length > 0) {
	for (const entry of broken) console.error(`  ✘ ${entry}`);
	console.error(`\n  ✘ ${broken.length} broken relative link(s) in ${files.length} Markdown files`);
	console.error(
		'    💡 Point each at the tracked file it means, link to the source repository at a pinned revision, or remove it'
	);
	process.exit(1);
}
console.log(`  ✓ Relative links resolve in ${files.length} Markdown files`);
