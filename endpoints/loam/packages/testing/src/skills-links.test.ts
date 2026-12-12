/**
 * P8-S1 (phase 8 specification, §2.1, §6.1): verifies the repository authoring skill
 * `.claude/skills/loam-apps/SKILL.md` stays concise (< 8 KiB), is registered in
 * `skills/exports.json` (`profiles.afd.local`) and excluded from `builder-preamble.ts`,
 * links only to existing guide and repository paths, and names only real `loam` CLI
 * subcommands matching `cli.ts`'s `SUBCOMMANDS`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_SUBCOMMANDS } from '@lushly-dev/loam-cli';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const SKILL_REL = '.claude/skills/loam-apps/SKILL.md';
const SKILL_PATH = join(ROOT, SKILL_REL);
const EXPORTS_PATH = join(ROOT, 'skills/exports.json');
const PREAMBLE_SCRIPT_PATH = join(
	ROOT,
	'endpoints/loam/packages/kernel/scripts/builder-preamble.mjs'
);
const MAX_SKILL_BYTES = 8 * 1024;
const GUIDES_PREFIX = 'endpoints/loam/docs/guides/';

interface LinkRef {
	raw: string;
	resolved: string;
	isGuide: boolean;
}

/**
 * Extract every local file/directory link from a skill markdown document:
 *   1. Markdown links `[text](target)` (excluding external URLs and `#anchor` links)
 *   2. Explicit `endpoints/loam/docs/guides/...` path references (e.g. in inline code)
 */
function extractLinkedPaths(markdown: string, baseDir: string, repoRoot: string): LinkRef[] {
	const refs: LinkRef[] = [];
	const seen = new Set<string>();
	const add = (raw: string, resolved: string) => {
		const normResolved = resolved.replaceAll('\\', '/');
		if (seen.has(normResolved)) return;
		seen.add(normResolved);
		const rootNorm = repoRoot.replaceAll('\\', '/');
		const repoRel = normResolved.startsWith(`${rootNorm}/`)
			? normResolved.slice(rootNorm.length + 1)
			: normResolved;
		const isGuide = repoRel === GUIDES_PREFIX.slice(0, -1) || repoRel.startsWith(GUIDES_PREFIX);
		refs.push({ raw, resolved, isGuide });
	};

	for (const match of markdown.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
		const rawTarget = (match[1] ?? '').trim().replace(/^<|>$/g, '');
		if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
		const clean = rawTarget.split(/[?#]/, 1)[0]?.trim() ?? '';
		if (!clean) continue;
		add(clean, resolve(baseDir, clean));
	}

	for (const match of markdown.matchAll(/endpoints\/loam\/docs\/guides\/[A-Za-z0-9._/-]*/g)) {
		const clean = match[0].replace(/[.,;:)`'"]+$/, '');
		add(clean, resolve(repoRoot, clean));
	}

	return refs;
}

/**
 * Extract every `loam <subcommand>` invocation from fenced shell blocks and inline code spans,
 * mirroring `cli.ts`'s three-word-before-two-word subcommand dispatch without masking unknown
 * subcommands.
 */
function extractLoamSubcommands(markdown: string, knownSubcommands: readonly string[]): string[] {
	const known = new Set(knownSubcommands);
	const threeWordPrefixes = new Set(
		knownSubcommands
			.map((name) => name.split(' '))
			.filter((parts) => parts.length === 3)
			.map((parts) => `${parts[0]} ${parts[1]}`)
	);

	const snippets: string[] = [];
	// Fenced blocks (extract shell/unmarked blocks as command lines; strip all fences before inline code scan)
	const withoutFences = markdown.replace(
		/```([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g,
		(_full, lang: string, body: string) => {
			const normalized = lang.toLowerCase();
			if (
				normalized === '' ||
				normalized === 'sh' ||
				normalized === 'bash' ||
				normalized === 'shell'
			) {
				for (const line of body.split(/\r?\n/)) {
					const trimmed = line.trim();
					if (trimmed && !trimmed.startsWith('#')) snippets.push(trimmed);
				}
			}
			return '';
		}
	);
	// Inline code spans (outside fenced blocks)
	for (const match of withoutFences.matchAll(/`([^`\r\n]+)`/g)) {
		snippets.push((match[1] ?? '').trim());
	}

	const found: string[] = [];
	const word = /^[a-z][a-z0-9-]*$/;
	const altWord = /^[a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)*$/;
	for (const snippet of snippets) {
		for (const part of snippet.split(/(?:&&|\|\||;|\s+\|\s+)/)) {
			const trimmed = part.trim().replace(/^\$\s+/, '');
			if (!/^loam[ \t]+/.test(trimmed)) continue;
			const tokens = trimmed.split(/\s+/).slice(1);
			const w1 = tokens[0] && word.test(tokens[0]) ? tokens[0] : undefined;
			const w2Raw = w1 && tokens[1] && altWord.test(tokens[1]) ? tokens[1] : undefined;
			const w3Raw = w2Raw && tokens[2] && altWord.test(tokens[2]) ? tokens[2] : undefined;
			if (!w1) continue;
			if (!w2Raw) {
				found.push(w1);
				continue;
			}
			for (const w2 of w2Raw.split('|')) {
				if (w3Raw && threeWordPrefixes.has(`${w1} ${w2}`)) {
					for (const w3 of w3Raw.split('|')) {
						found.push(`${w1} ${w2} ${w3}`);
					}
				} else if (w3Raw && known.has(`${w1} ${w2} ${w3Raw}`)) {
					found.push(`${w1} ${w2} ${w3Raw}`);
				} else {
					found.push(`${w1} ${w2}`);
				}
			}
		}
	}

	return found;
}

function validateSkillDocument(
	markdown: string,
	{
		baseDir,
		repoRoot,
		knownSubcommands,
	}: { baseDir: string; repoRoot: string; knownSubcommands: readonly string[] }
): {
	bytes: number;
	links: LinkRef[];
	missingLinks: string[];
	guideLinks: LinkRef[];
	subcommands: string[];
	unknownSubcommands: string[];
} {
	const bytes = Buffer.byteLength(markdown, 'utf8');
	const links = extractLinkedPaths(markdown, baseDir, repoRoot);
	const missingLinks = links.filter((ref) => !existsSync(ref.resolved)).map((ref) => ref.raw);
	const guideLinks = links.filter((ref) => ref.isGuide);
	const known = new Set(knownSubcommands);
	const subcommands = extractLoamSubcommands(markdown, knownSubcommands);
	const unknownSubcommands = subcommands.filter((name) => !known.has(name));
	return { bytes, links, missingLinks, guideLinks, subcommands, unknownSubcommands };
}

describe('P8-S1: repository authoring skill links and CLI subcommands', () => {
	it('P8-S1: loam-apps/SKILL.md exists, stays under 8 KiB, is registered in skills/exports.json, and stays outside builder-preamble', () => {
		expect(existsSync(SKILL_PATH)).toBe(true);
		const markdown = readFileSync(SKILL_PATH, 'utf8');
		expect(Buffer.byteLength(markdown, 'utf8')).toBeLessThan(MAX_SKILL_BYTES);

		const exportsManifest = JSON.parse(readFileSync(EXPORTS_PATH, 'utf8')) as {
			profiles: { afd: { local: string[] } };
		};
		expect(exportsManifest.profiles.afd.local).toContain('loam-apps');

		const preambleScript = readFileSync(PREAMBLE_SCRIPT_PATH, 'utf8');
		expect(preambleScript).not.toContain('loam-apps');
	});

	it('P8-S1: every guide and local path linked in loam-apps/SKILL.md exists on disk', () => {
		const markdown = readFileSync(SKILL_PATH, 'utf8');
		const report = validateSkillDocument(markdown, {
			baseDir: dirname(SKILL_PATH),
			repoRoot: ROOT,
			knownSubcommands: CLI_SUBCOMMANDS,
		});
		expect(report.guideLinks.length).toBeGreaterThan(0);
		expect(report.missingLinks).toEqual([]);
	});

	it('P8-S1: every loam CLI subcommand named in loam-apps/SKILL.md matches cli.ts SUBCOMMANDS', () => {
		const markdown = readFileSync(SKILL_PATH, 'utf8');
		const report = validateSkillDocument(markdown, {
			baseDir: dirname(SKILL_PATH),
			repoRoot: ROOT,
			knownSubcommands: CLI_SUBCOMMANDS,
		});
		expect(report.subcommands.length).toBeGreaterThan(0);
		expect(report.unknownSubcommands).toEqual([]);
	});

	it('P8-S1: validator catches broken guide links and unknown CLI subcommands', () => {
		const violating = [
			'See [Missing](../../../endpoints/loam/docs/guides/does-not-exist.md).',
			'Also check `endpoints/loam/docs/guides/nope.md`.',
			'Run `loam app new|bogus`, `loam copilot key revoke openai`, and `loam-desktop plugin install`.',
			'```sh',
			'loam unknown',
			'loam app new demo --kind native',
			'```',
		].join('\n');

		const report = validateSkillDocument(violating, {
			baseDir: dirname(SKILL_PATH),
			repoRoot: ROOT,
			knownSubcommands: CLI_SUBCOMMANDS,
		});
		expect(report.missingLinks).toEqual([
			'../../../endpoints/loam/docs/guides/does-not-exist.md',
			'endpoints/loam/docs/guides/nope.md',
		]);
		expect(report.unknownSubcommands).toEqual(['unknown', 'app bogus', 'copilot key revoke']);
		expect(report.subcommands).toContain('app new');
		expect(report.subcommands).not.toContain('plugin install');
	});
});
