/**
 * A review too long for one pull request body (lushly-dev/afd#4497): its block holds the header
 * alone, with `"parts": N`, and its findings follow in N `afd-findings-part` blocks, each a comment
 * by the pull request's author (docs/operations/findings-block.md, "A long review in parts").
 *
 * `findings.mjs` loads this module dynamically, only for `render --parts`, for `check-body` with
 * `--part-file`, and for a body whose header has `parts`, so a body without them never needs it.
 * It is in ci-ok's checkout of the base beside findings.mjs; it imports nothing else.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
	checkBody,
	FENCE,
	FENCE_OPEN,
	list,
	PART_BUDGET,
	PART_FENCE,
	PART_VERSION,
	parseBlock,
	parsedReason,
	REFUSED,
	renderRecord,
	text,
	USAGE_ERROR,
	whole,
} from './findings.mjs';

const refuse = (out) => ({ code: REFUSED, out: `findings: ${out}` });
const usage = (out) => ({ code: USAGE_ERROR, out: `findings: ${out}` });

/** A part's fenced block: its header line, then its findings' lines. */
const partBlock = (part, of, lines) =>
	[
		`\`\`\`${PART_FENCE}`,
		JSON.stringify({ format: PART_FENCE, version: PART_VERSION, part, of }),
		...lines,
		'```',
	].join('\n');

/**
 * The header's `digest` of a record's findings: SHA-256 of their lines as the parts hold them,
 * part 1's then part 2's and so on, joined with a line feed. It binds the parts to the header,
 * so a part edited after render, or one of another render, is refused.
 */
export const partsDigest = (lines) =>
	`sha256:${createHash('sha256').update(lines.join('\n')).digest('hex')}`;

/**
 * A record too long for one body, split: the body's block holds the header alone, with
 * `"parts": N` and the findings' `digest`, and each part holds whole findings' lines. Every file
 * it writes, the body's block and each part with its last line feed, stays within `budget`
 * characters and UTF-8 bytes, or it says why not.
 */
export function renderParts(state, budget = PART_BUDGET) {
	const record = renderRecord(state);
	if (record.reason) return record;
	const measure = (value) => Math.max(value.length, Buffer.byteLength(value, 'utf8'));
	const lines = record.findings.map((line) => JSON.stringify(line));
	// The fences and a part's header line, with room for part and of up to seven digits each.
	const overhead = measure(partBlock(9_999_999, 9_999_999, [])) + 1;
	const groups = [[]];
	let size = overhead;
	const unit = (value) =>
		Buffer.byteLength(value, 'utf8') > value.length ? 'bytes' : 'characters';
	for (const line of lines) {
		const lineSize = measure(line);
		if (overhead + lineSize + 1 > budget)
			return { reason: `a finding's line is ${lineSize} ${unit(line)}, more than a part holds` };
		if (size + lineSize + 1 > budget && groups.at(-1).length) {
			groups.push([]);
			size = overhead;
		}
		groups.at(-1).push(line);
		size += lineSize + 1;
	}
	const header = JSON.stringify({
		...record.header,
		parts: groups.length,
		digest: partsDigest(lines),
	});
	const block = [`\`\`\`${FENCE}`, header, '```'].join('\n');
	if (measure(block) + 1 > budget)
		return {
			reason: `the body's block, its header alone, is ${measure(block) + 1} ${unit(block)}, more than the ${budget} a body carries beside the rest of it: it has too many passes, or names too long, for one body, and this format does not split a header`,
		};
	const parts = groups.map((group, index) => partBlock(index + 1, groups.length, group));
	const over = parts.findIndex((part) => measure(part) + 1 > budget);
	if (over !== -1)
		return {
			reason: `part ${over + 1} is ${measure(parts[over]) + 1} ${unit(parts[over])}, more than the ${budget} a comment is let hold`,
		};
	return { block, parts };
}

/** The fences of a text that are outside any other, and its other lines that are not blank. */
export function topFences(text) {
	const fences = [];
	const outside = [];
	let fence = null;
	for (const line of text.split(/\r?\n/)) {
		if (fence) {
			const close = new RegExp(`^ {0,3}${fence.marker[0]}{${fence.marker.length},}[ \\t]*$`);
			if (close.test(line)) {
				fence.closed = true;
				fence.close = line;
				fence = null;
			} else fence.lines.push(line);
			continue;
		}
		const open = FENCE_OPEN.exec(line);
		if (open) {
			fence = { marker: open[1], info: open[2], open: line, lines: [], closed: false };
			fences.push(fence);
		} else if (line.trim() !== '') outside.push(line);
	}
	return { fences, outside };
}

/**
 * One continuation part: `{ part, of, lines }`, `{ none: true }` for a text with no part block (a
 * comment that is not a part), or why it does not parse. A part is its block and nothing else.
 */
export function parsePart(text) {
	const { fences, outside } = topFences(text);
	const found = fences.filter((fence) => fence.info === PART_FENCE);
	if (found.length === 0) return { none: true };
	if (found.length > 1)
		return {
			reason: `it holds ${found.length} ${PART_FENCE} blocks: each part is its own comment`,
		};
	const [fence] = found;
	if (fence.open !== `\`\`\`${PART_FENCE}`)
		return {
			reason: `its block opens with "${fence.open}": open it with exactly \`\`\`${PART_FENCE} at the start of the line, with nothing after it`,
		};
	if (!fence.closed) return { reason: 'its block is not closed' };
	if (fence.close !== '```')
		return {
			reason: `its block closes with "${fence.close}": close it with exactly \`\`\` at the start of the line`,
		};
	if (fences.length > 1 || outside.length)
		return { reason: 'it holds more than its block: a part is the file render wrote, alone' };
	const lines = fence.lines.filter((line) => line.trim() !== '');
	if (lines.length === 0)
		return { reason: "its block is empty: its first line is the part's header" };
	let header;
	try {
		header = JSON.parse(lines[0]);
	} catch (error) {
		return { reason: `its first line is not JSON: ${error.message}` };
	}
	if (!header || typeof header !== 'object' || Array.isArray(header))
		return { reason: `its first line is the part's header, with "format":"${PART_FENCE}"` };
	if (header.format !== PART_FENCE)
		return { reason: `its first line is the part's header, with "format":"${PART_FENCE}"` };
	if (header.version !== PART_VERSION)
		return {
			reason: `it is version ${JSON.stringify(header.version)}; this script reads version ${PART_VERSION}`,
		};
	const extra = Object.keys(header).filter(
		(key) => !['format', 'version', 'part', 'of'].includes(key)
	);
	if (extra.length) return { reason: `its header has unknown keys: ${list(extra)}` };
	if (!whole(header.part) || !whole(header.of) || header.part > header.of)
		return { reason: 'its header needs part and of: whole numbers from 1, part no more than of' };
	return { part: header.part, of: header.of, lines: lines.slice(1) };
}

/**
 * The record a header with `"parts": count` and its parts make together, or why they do not.
 * `sources` are `{ name, text }`, in the order they were written. From comments, a text with no
 * part block is passed over; from files, each must be a part.
 */
export function joinParts(headerLine, count, sources, { comments = false } = {}) {
	const byPart = new Map();
	for (const source of sources) {
		const part = parsePart(source.text);
		if (part.none) {
			if (comments) continue;
			return { reason: `${source.name} holds no ${PART_FENCE} block` };
		}
		if (part.reason) return { reason: `${source.name} is not a part that parses: ${part.reason}` };
		if (part.of !== count)
			return {
				reason: `${source.name} is part ${part.part} of ${part.of}, but the header has "parts":${count}: every part comes from the same render as the header`,
			};
		const held = byPart.get(part.part);
		if (held)
			return {
				reason: comments
					? `part ${part.part} of ${count} is posted twice, in ${held.name} and ${source.name}: delete the older one, ${held.name}`
					: `part ${part.part} of ${count} is given twice, in ${held.name} and ${source.name}`,
			};
		byPart.set(part.part, { name: source.name, lines: part.lines });
	}
	// The first few parts missing, so a header claiming millions of parts costs nothing to refuse.
	const missing = [];
	for (let part = 1; part <= count && missing.length < 10; part += 1)
		if (!byPart.has(part)) missing.push(part);
	const which = missing.length > 1 ? `parts ${list(missing)} are` : `part ${missing[0]} is`;
	if (missing.length)
		return {
			reason: comments
				? `the header has "parts":${count}, and ${which} not among the pull request author's comments: post each part-<k>.md as its own comment, as the author, then re-run ci-ok or edit the body, since a comment starts no check`
				: `the header has "parts":${count}, and ${which} not given: pass each part's file with --part-file`,
		};
	const findings = [];
	for (let part = 1; part <= count; part += 1) findings.push(...byPart.get(part).lines);
	if (partsDigest(findings) !== JSON.parse(headerLine).digest)
		return {
			reason: `the findings its ${count} parts hold do not match the header's digest: a part was edited after render, or is of another render. ${comments ? 'Edit each part comment back to' : 'Pass'} the part files of the render that wrote the body's block`,
		};
	const parsed = parseBlock([headerLine, ...findings].join('\n'), { joined: true });
	if (parsed.reason)
		return { reason: `the record joined from its ${count} parts: ${parsed.reason}` };
	return parsed;
}

/** Comments a page of GitHub's REST API holds: its most. */
const COMMENT_PAGE = 100;

/**
 * Every comment on a pull request's conversation, oldest first, read a page at a time through
 * GitHub's REST API. Throws on a failed read, as `pullRequestBody` does.
 */
export async function pullRequestComments({
	repository,
	number,
	token,
	api = 'https://api.github.com',
	fetchImpl = fetch,
}) {
	const comments = [];
	for (let page = 1; ; page += 1) {
		const url = `${api.replace(/\/+$/, '')}/repos/${repository}/issues/${number}/comments?per_page=${COMMENT_PAGE}&page=${page}`;
		const response = await fetchImpl(url, {
			headers: {
				accept: 'application/vnd.github+json',
				'x-github-api-version': '2022-11-28',
				...(token ? { authorization: `Bearer ${token}` } : {}),
			},
		});
		if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
		const listed = await response.json();
		if (!Array.isArray(listed))
			throw new Error(`the comments on pull request #${number} could not be read: not a list`);
		for (const comment of listed) {
			if (!comment || typeof comment !== 'object' || typeof comment.body !== 'string')
				throw new Error(`a comment on pull request #${number} could not be read: it has no body`);
			comments.push(comment);
		}
		if (listed.length < COMMENT_PAGE) return comments;
	}
}

/**
 * The parts a pull request's comments may hold: only its author's comments, so nobody else can
 * add a part, each named by its link.
 */
export const authorParts = (comments, author) =>
	comments
		.filter((comment) => comment.user?.login === author)
		.map((comment) => ({
			name: `comment ${comment.html_url ?? comment.id}`,
			text: comment.body,
		}));

/**
 * `render --parts <dir>`: writes the body's header-only block to `body-block.md` and each part
 * to `part-<k>.md`, and removes any `part-<k>.md` an earlier, longer render left there.
 */
export function writeParts(state, folder) {
	if (!text(folder, 1000)) return usage('--parts names the folder to write the parts to');
	const rendered = renderParts(state);
	if (rendered.reason) return refuse(rendered.reason);
	const directory = resolve(folder);
	mkdirSync(directory, { recursive: true });
	const count = rendered.parts.length;
	const stale = readdirSync(directory).filter((name) => {
		const match = /^part-([1-9]\d*)\.md$/.exec(name);
		return match && Number(match[1]) > count;
	});
	for (const name of stale) rmSync(join(directory, name));
	writeFileSync(join(directory, 'body-block.md'), `${rendered.block}\n`);
	for (const [index, part] of rendered.parts.entries())
		writeFileSync(join(directory, `part-${index + 1}.md`), `${part}\n`);
	const partFiles = rendered.parts
		.map((_, index) => `--part-file ${join(directory, `part-${index + 1}.md`)}`)
		.join(' ');
	return {
		code: 0,
		out: `findings: wrote body-block.md and ${count} part(s), part-1.md to part-${count}.md, to ${directory}${stale.length ? ` (removed ${list(stale)}, left by a longer render)` : ''}.
End the Review section with body-block.md's block and check the body:
  node scripts/findings.mjs check-body --body-file <body> ${partFiles}
Then open the pull request, post each part-<k>.md as its own comment on it, and only then edit
the body or re-run ci-ok: a comment starts no check (prepare-pr's step 7).`,
	};
}

/**
 * Whether a body with these parts may be sent, `{ ok, reason }`: `sources` are `{ name, text }`
 * (part files, or with `comments` each of the pull request author's comments). A header without
 * `parts` takes no part files.
 */
export function checkBodyParts(body, sources, { comments = false } = {}) {
	const checked = checkBody(body);
	if (!checked.wantsParts) {
		if (checked.ok && sources.length && !comments)
			return {
				ok: false,
				reason: `the header has no "parts", so it takes no part files: its findings are in the block itself`,
			};
		return checked;
	}
	const joined = joinParts(checked.headerLine, checked.count, sources, { comments });
	if (joined.reason) return { ok: false, reason: joined.reason };
	return { ok: true, reason: `${parsedReason(joined)}, in ${checked.count} parts` };
}
