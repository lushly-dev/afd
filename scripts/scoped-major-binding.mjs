/**
 * The trusted half of scoped admission (#5308). Once the author gate and `ci-ok` run it (a later
 * change; scripts/release/binding-wiring.mjs is the form) from the base commit's checkout, so a
 * change cannot edit it, on the pull request and on its merge group, and it reads only what
 * GitHub holds for the change: the records file and fragments at both ends, the base's inventory
 * and the issues the pull request closes. Everything the tree-side check (scripts/release/
 * scoped-majors.mjs, which the change could edit) relies on is asked again here:
 *
 * - the base's records survive as written: none goes, none changes, the file stays;
 * - no record is added while trusted clearance evidence is undefined (`ADMISSIONS_OPEN`): an
 *   admission waits for authenticated publication and decision evidence nothing reads yet;
 * - each added record names an approved issue under its unit, a `.changeset/<name>.md` fragment the
 *   change adds, its exact digest, exactly the packages it bumps (all the unit's, at `major`, or a
 *   pre-1.0 track stub at `minor` with a Breaking changes section) and its own issue alone;
 * - every fragment the change adds or edits that is a break (a `major`, or a changelog track's
 *   entry under Breaking changes, read outside code fences) arrives with its own added record, whichever issue it
 *   names and whether or not the pull request closes one: the ten reviewed pre-decision fragments
 *   are on the base, unedited, so they are not in the change;
 * - each added record names an issue the pull request closes, and each approved issue it closes
 *   adds its record;
 * - a change that adds a record changes none of the gate's own files.
 *
 *   node scripts/scoped-major-binding.mjs --pull-request   GITHUB_TOKEN, GITHUB_REPOSITORY,
 *                                                          PR_NUMBER, PR_HEAD_SHA and HEAD_SHA set
 *   node scripts/scoped-major-binding.mjs --merge-group    GITHUB_TOKEN, GITHUB_REPOSITORY,
 *                                                          HEAD_REF, HEAD_SHA and BASE_SHA set
 *
 * The change is what would land, read against main as it is: HEAD_SHA (github.sha) against its
 * first parent. For a pull request that is GitHub's test merge, whose second parent must be the
 * pull request's head, so a branch that forked before main consumed a fragment is not charged with
 * adding it back. In the merge queue, which builds each group on the groups ahead of it and lands
 * each pull request as its one commit, it is the group's head, whose only parent must be the
 * group's base (BASE_SHA, set by GitHub): ci-ok's own one-commit rule is the change's to edit, so
 * it is asked again here. Exit 0 when every rule holds,
 * 1 when one does not, 2 on any read that is not whole: a file is absent only when its commit reads
 * and the path does not, and a list of closing issues with an error, a null entry or no repository
 * is no list. Its base checkout holds only the scripts ci-ok names (scripts/release/binding-wiring.mjs
 * lists them), so it imports only those.
 */

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCOPE, SCOPED_FILE } from './release/scoped-scope.mjs';
import { fragmentBody, parseEntries, TRACKS, trackOfPackage } from './release/tracks.mjs';

/** No record lands until trusted clearance evidence is defined: a reviewed change of this file. */
export const ADMISSIONS_OPEN = false;
/** The gate's own files, which a change that adds a record leaves alone. */
export const GATE_FILES = Object.freeze([
	'.changeset/config.json',
	'.github/workflows/author-gate.yml',
	'.github/workflows/ci-ok.yml',
	'.github/workflows/ci.yml',
	'.github/workflows/release.yml',
	'botcore.toml',
	'lefthook.yml',
	'package.json',
	'scripts/ci/check-workflow-yaml.mjs',
	'scripts/release-control.mjs',
	'scripts/release-operations/publish.mjs',
	'scripts/release-operations/version.mjs',
	'scripts/release-track.mjs',
	'scripts/release-version-pr.mjs',
	'scripts/release/binding-wiring.mjs',
	'scripts/release/control.mjs',
	'scripts/release/inventory.json',
	'scripts/release/major-windows.json',
	'scripts/release/major-windows.mjs',
	'scripts/release/scoped-majors.mjs',
	'scripts/release/scoped-scope.mjs',
	'scripts/release/tracks.mjs',
	'scripts/scoped-major-binding.mjs',
]);

const QUEUE_REF = /^(?:refs\/heads\/)?gh-readonly-queue\/[^/]+(?:\/[^/]+)*\/pr-(\d+)-[0-9a-f]{40}$/;
const SHA = /^[0-9a-f]{40}$/;
/** Each git object type a tree lists, with the modes it may carry. */
const KINDS = Object.freeze({
	blob: ['100644', '100755', '120000'],
	tree: ['040000'],
	commit: ['160000'],
});
const FRAGMENT = /^\.changeset\/[a-z0-9][a-z0-9-]*\.md$/;
const RECORD_KEYS = ['fragment', 'issue', 'packages', 'sha256', 'unit'];
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const canonical = (value) => JSON.stringify(value);
const digest = (text) => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
const references = (text) =>
	new Set([...text.matchAll(/(?<![\w/#&])#(\d+)\b/g)].map((match) => Number(match[1])));

const CLOSING = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    closingIssuesReferences(first: 100) { totalCount nodes { number repository { nameWithOwner } } }
  } } }`;

/**
 * A reader of one repository's git objects through GitHub, which throws on anything but a whole
 * answer. A path is absent only when a complete (untruncated) listing of its parent tree lacks it;
 * a file's text is its blob's exact bytes. Nothing is inferred from a status code or a comparison.
 */
export function github({ repository, token, api = 'https://api.github.com', fetchImpl = fetch }) {
	const headers = {
		accept: 'application/vnd.github+json',
		...(token ? { authorization: `Bearer ${token}` } : {}),
	};
	const json = async (path) => {
		const url = `${api}/repos/${repository}${path}`;
		const response = await fetchImpl(url, { headers });
		if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
		return response.json();
	};
	const cache = new Map();
	const once = (key, load) => {
		if (!cache.has(key)) cache.set(key, load());
		return cache.get(key);
	};
	const commit = (sha) =>
		once(`commit:${sha}`, async () => {
			const body = await json(`/git/commits/${sha}`);
			if (body?.sha !== sha || !SHA.test(body?.tree?.sha ?? '') || !Array.isArray(body?.parents))
				throw new Error(`commit ${sha} could not be read whole`);
			return { tree: body.tree.sha, parents: body.parents.map((parent) => parent.sha) };
		});
	/** A tree's entries by name, from a listing GitHub marks complete. */
	const tree = (sha) =>
		once(`tree:${sha}`, async () => {
			const body = await json(`/git/trees/${sha}`);
			if (body?.sha !== sha || body.truncated !== false || !Array.isArray(body.tree))
				throw new Error(`tree ${sha} could not be listed whole`);
			const entries = new Map();
			for (const entry of body.tree) {
				// An entry with no known type and mode is unreadable, never a path that is absent.
				if (
					typeof entry?.path !== 'string' ||
					!entry.path ||
					entry.path.includes('/') ||
					!SHA.test(entry?.sha ?? '') ||
					!Object.hasOwn(KINDS, entry?.type) ||
					!KINDS[entry.type].includes(entry?.mode) ||
					entries.has(entry.path)
				)
					throw new Error(`tree ${sha} lists an entry that cannot be read`);
				entries.set(entry.path, { type: entry.type, mode: entry.mode, sha: entry.sha });
			}
			return entries;
		});
	/** The entry at `path` in `commitSha`, or null when a complete listing shows it absent. */
	const entry = async (commitSha, path) => {
		let current = { type: 'tree', sha: (await commit(commitSha)).tree };
		for (const part of path.split('/')) {
			if (current.type !== 'tree') return null;
			current = (await tree(current.sha)).get(part) ?? null;
			if (!current) return null;
		}
		return current;
	};
	const blob = (sha) =>
		once(`blob:${sha}`, async () => {
			const body = await json(`/git/blobs/${sha}`);
			if (body?.sha !== sha || body.encoding !== 'base64' || typeof body.content !== 'string')
				throw new Error(`blob ${sha} could not be read whole`);
			const bytes = Buffer.from(body.content, 'base64');
			if (bytes.length !== body.size) throw new Error(`blob ${sha} was cut short`);
			return bytes.toString('utf8');
		});
	const regular = (found, where) => {
		if (found.type !== 'blob' || !['100644', '100755'].includes(found.mode))
			throw new Error(`${where} is not a regular file`);
		return found;
	};
	return {
		commit,
		entry,
		/** The file's text at `commitSha`, or null when it is absent. */
		async file(commitSha, path) {
			const found = await entry(commitSha, path);
			return found ? blob(regular(found, `${path} at ${commitSha}`).sha) : null;
		},
		/** Each regular file directly under `path` at `commitSha`, by name: `{ sha }`; empty when absent. */
		async directory(commitSha, path) {
			const found = await entry(commitSha, path);
			if (!found) return new Map();
			if (found.type !== 'tree') throw new Error(`${path} at ${commitSha} is not a directory`);
			const files = new Map();
			for (const [name, item] of await tree(found.sha))
				files.set(name, regular(item, `${path}/${name} at ${commitSha}`));
			return files;
		},
		blob,
		/** The issues of this repository the pull request closes, from a whole and error-free list. */
		async closes(number) {
			const [owner, name] = repository.split('/');
			const url = `${api.replace(/\/+$/, '').replace(/\/api\/v3$/, '/api')}/graphql`;
			const response = await fetchImpl(url, {
				method: 'POST',
				headers: { ...headers, 'content-type': 'application/json' },
				body: JSON.stringify({ query: CLOSING, variables: { owner, name, number } }),
			});
			if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
			const body = await response.json();
			const refs = body?.data?.repository?.pullRequest?.closingIssuesReferences;
			if (body?.errors?.length || !refs || !Array.isArray(refs.nodes))
				throw new Error(
					`pull request #${number}'s closing issues could not be read: ${JSON.stringify(body?.errors ?? body)}`
				);
			if (refs.nodes.length !== refs.totalCount)
				throw new Error(`pull request #${number}: not a whole list of the issues it closes`);
			for (const node of refs.nodes)
				if (
					!Number.isInteger(node?.number) ||
					node.number < 1 ||
					!/^[\w.-]+\/[\w.-]+$/.test(node?.repository?.nameWithOwner ?? '')
				)
					throw new Error(
						`pull request #${number} closes an issue whose number or repository cannot be read`
					);
			return refs.nodes
				.filter((node) => node.repository.nameWithOwner.toLowerCase() === repository.toLowerCase())
				.map((node) => node.number);
		},
	};
}

/** A fragment's bumps, `[{ name, type }]`, read as scripts/release/control.mjs reads them; null when unreadable. */
export function fragmentBumps(text) {
	const match = text.match(/^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/);
	if (!match) return null;
	const lines = (match[1] ?? '').split(/\r?\n/).filter((line) => line.trim());
	if (lines.length === 1 && lines[0].trim() === '{}') return [];
	const bumps = [];
	for (const line of lines) {
		const item = line.match(/^["']?([^"':\s]+)["']?:\s*(patch|minor|major)\s*$/);
		if (!item) return null;
		bumps.push({ name: item[1], type: item[2] });
	}
	return bumps;
}

/** Whether a track fragment's entries, read outside code fences, include Breaking changes. */
function breakingEntry(text) {
	try {
		return parseEntries(fragmentBody(text)).sections.has('Breaking changes');
	} catch {
		return null;
	}
}

/** Whether a fragment is a break: a `major`, or a track entry under Breaking changes. Null: unreadable. */
export function isBreak(text) {
	const bumps = fragmentBumps(text);
	if (bumps === null) return null;
	if (bumps.some(({ type }) => type === 'major')) return true;
	// A contract entry is prose with no headings (afd-spec), and never a break.
	const changelog = ({ name }) =>
		trackOfPackage(name) && TRACKS[trackOfPackage(name)].format !== 'contract-prose';
	if (bumps.some(changelog)) return breakingEntry(text);
	return false;
}

/**
 * Every rule the change breaks, as messages. `before` and `after` are the records files at either
 * end (null: absent), `fragments` maps each path the change adds or edits under .changeset to its
 * text at the head, `based` holds the paths among them the base already has (an edit), `changed`
 * lists every path the change touches, `inventory` is the base's.
 */
export function bindingProblems({
	before,
	after,
	closes,
	number,
	fragments,
	based = new Set(),
	changed,
	inventory,
	scope = SCOPE,
	open = ADMISSIONS_OPEN,
}) {
	const problems = [];
	const recordsOf = (file) =>
		isRecord(file) && Array.isArray(file.admissions) ? file.admissions : null;
	const prior = before === null ? [] : recordsOf(before);
	const now = after === null ? null : recordsOf(after);
	if (prior === null) problems.push(`${SCOPED_FILE} on the base holds no admissions list`);
	if (before !== null && after === null)
		problems.push(
			`${SCOPED_FILE} is removed; it stays, with every record, until a reviewed change of the gate retires it`
		);
	else if (after !== null && now === null) problems.push(`${SCOPED_FILE} holds no admissions list`);
	const kept = new Set((now ?? []).map(canonical));
	for (const record of prior ?? [])
		if (!kept.has(canonical(record)))
			problems.push(
				`${SCOPED_FILE} loses or changes the record ${canonical(record)}: a landed record stays as written`
			);
	const earlier = new Set((prior ?? []).map(canonical));
	const added = (now ?? []).filter((record) => !earlier.has(canonical(record)));
	if (added.length && !open)
		problems.push(
			`${SCOPED_FILE} gains ${added.length} record(s), but no admission may land until trusted publication and decision evidence is defined (#5308)`
		);
	const units = new Map((inventory?.units ?? []).map((unit) => [unit.id, unit]));
	const recordedPaths = new Set();
	for (const record of added) {
		const named =
			isRecord(record) && Number.isInteger(record.issue) ? `#${record.issue}` : canonical(record);
		if (!isRecord(record) || canonical(Object.keys(record).sort()) !== canonical(RECORD_KEYS)) {
			problems.push(`the record ${named} takes ${RECORD_KEYS.join(', ')} and nothing else`);
			continue;
		}
		const unitId = Object.entries(scope.units).find(([, entry]) =>
			entry.issues.includes(record.issue)
		)?.[0];
		if (!unitId || record.unit !== unitId) {
			problems.push(`the record ${named} is not an approved issue under ${canonical(record.unit)}`);
			continue;
		}
		const approved = scope.units[unitId];
		if (
			typeof record.fragment !== 'string' ||
			!FRAGMENT.test(record.fragment) ||
			!Object.hasOwn(fragments, record.fragment)
		) {
			problems.push(
				`the record ${named} names ${canonical(record.fragment)}, which is not a fragment this change adds or edits`
			);
			continue;
		}
		// A fragment already on the base was reviewed, perhaps released, before its record: an edit
		// of it cannot carry a new approval.
		if (based.has(record.fragment)) {
			problems.push(
				`the record ${named} names ${record.fragment}, which is on the base: a record's fragment is one this change adds`
			);
			continue;
		}
		recordedPaths.add(record.fragment);
		const text = fragments[record.fragment];
		if (digest(text) !== record.sha256) {
			problems.push(`the record ${named} does not match ${record.fragment}'s text`);
			continue;
		}
		const bumps = fragmentBumps(text) ?? [];
		const bump = approved.kind === 'track' ? 'minor' : 'major';
		const names = new Set((units.get(unitId)?.distributions ?? []).map((entry) => entry.name));
		const written = bumps.map(({ name, type }) => `${name}:${type}`).sort();
		const recorded = isRecord(record.packages)
			? Object.entries(record.packages)
					.map(([name, type]) => `${name}:${type}`)
					.sort()
			: [];
		if (
			!bumps.length ||
			canonical(written) !== canonical(recorded) ||
			bumps.some(({ name, type }) => !names.has(name) || type !== bump)
		) {
			problems.push(
				`the record ${named} must list exactly what ${record.fragment} bumps, all ${unitId} packages at ${bump}`
			);
			continue;
		}
		if (approved.kind === 'track' && breakingEntry(text) !== true) {
			problems.push(`${record.fragment} has no Breaking changes entry outside code fences`);
			continue;
		}
		const cited = references(text);
		const others = Object.values(scope.units)
			.flatMap((entry) => entry.issues)
			.filter((issue) => issue !== record.issue && cited.has(issue));
		if (!cited.has(record.issue) || others.length)
			problems.push(`${record.fragment} must name ${named} and no other approved issue`);
	}
	for (const [path, text] of Object.entries(fragments)) {
		const broken = isBreak(text);
		if (broken === null) problems.push(`${path} cannot be read as a fragment`);
		else if (broken && !recordedPaths.has(path))
			problems.push(
				`${path} is a breaking change this change adds or edits without its own admission record: Chief holds every breaking merge`
			);
	}
	const closing = new Set(closes);
	for (const record of added.filter(isRecord))
		if (!closing.has(record.issue))
			problems.push(
				`pull request #${number} adds the record for ${canonical(record.issue)} but does not close it`
			);
	const addedIssues = new Set(added.filter(isRecord).map((record) => record.issue));
	const approved = new Set(Object.values(scope.units).flatMap((entry) => entry.issues));
	for (const issue of closing)
		if (approved.has(issue) && !addedIssues.has(issue))
			problems.push(
				`pull request #${number} closes #${issue}, an approved breaking issue, without adding its record`
			);
	if (added.length)
		for (const path of changed)
			if (GATE_FILES.includes(path))
				problems.push(
					`pull request #${number} adds a record and changes ${path}, one of the gate's own files`
				);
	return problems;
}

/** What `ci-ok` finds: `{ number, problems }`. */
export async function check({
	inQueue,
	repository,
	number,
	prHeadSha,
	baseSha,
	headSha,
	headRef,
	token,
	api = 'https://api.github.com',
	fetchImpl = fetch,
}) {
	if (!SHA.test(headSha ?? '')) throw new Error('HEAD_SHA must be the commit under test');
	const reader = github({ repository, token, api, fetchImpl });
	let pull = number;
	if (inQueue) {
		const match = QUEUE_REF.exec(headRef ?? '');
		if (!match)
			throw new Error(
				"HEAD_REF must be the merge group's branch, refs/heads/gh-readonly-queue/<base>/pr-<n>-<sha>"
			);
		pull = match[1];
		if (!SHA.test(baseSha ?? '')) throw new Error("BASE_SHA must be the merge group's base commit");
	} else if (!SHA.test(prHeadSha ?? ''))
		throw new Error('PR_HEAD_SHA must be the pull request head');
	const { parents } = await reader.commit(headSha);
	if (!inQueue && (parents.length !== 2 || parents[1] !== prHeadSha.toLowerCase()))
		throw new Error(
			"HEAD_SHA must be the pull request's test merge (github.sha), whose second parent is PR_HEAD_SHA. A re-run reads the same merge: push a commit, or close and reopen the pull request, so GitHub builds a new one"
		);
	const base = parents[0];
	if (!SHA.test(base ?? '')) throw new Error(`${headSha} has no first parent to compare with`);
	// The queue lands one commit per pull request, but that rule is the change's own ci-ok: the
	// group's base, which GitHub sets, must be the head's only parent, so no commit is skipped.
	if (inQueue && (parents.length !== 1 || base !== baseSha))
		throw new Error(
			`the merge group's head ${headSha} is not one commit on its base ${baseSha}: the binding reads a pull request as its one commit. A re-run reads the same group: fold the branch into one commit with pnpm branch:squash and push it, and keep the queue's merge method rebase or squash`
		);
	if (!/^\d+$/.test(String(pull ?? ''))) throw new Error('PR_NUMBER must name the pull request');
	const json = (text, what) => {
		if (text === null) return null;
		try {
			return JSON.parse(text);
		} catch (error) {
			throw new Error(`${what} is not JSON: ${error.message}`);
		}
	};
	const [closes, beforeText, afterText, inventoryText, baseFragments, headFragments] =
		await Promise.all([
			reader.closes(Number(pull)),
			reader.file(base, SCOPED_FILE),
			reader.file(headSha, SCOPED_FILE),
			reader.file(base, 'scripts/release/inventory.json'),
			reader.directory(base, '.changeset'),
			reader.directory(headSha, '.changeset'),
		]);
	const inventory = json(inventoryText, `the base's inventory`);
	if (!isRecord(inventory) || !Array.isArray(inventory.units))
		throw new Error(`the base's scripts/release/inventory.json lists no units`);
	// The change's fragments: every one at the head whose bytes the base does not hold at that path.
	// A rename or an edit is a fragment the change adds; a deletion adds nothing.
	const fragments = {};
	const based = new Set();
	for (const [name, item] of headFragments)
		if (
			/\.md$/i.test(name) &&
			!/^readme\.md$/i.test(name) &&
			baseFragments.get(name)?.sha !== item.sha
		) {
			fragments[`.changeset/${name}`] = await reader.blob(item.sha);
			if (baseFragments.has(name)) based.add(`.changeset/${name}`);
		}
	const changed = [];
	for (const path of GATE_FILES) {
		const [was, is] = await Promise.all([reader.entry(base, path), reader.entry(headSha, path)]);
		if (was?.sha !== is?.sha || was?.mode !== is?.mode || was?.type !== is?.type)
			changed.push(path);
	}
	return {
		number: Number(pull),
		problems: bindingProblems({
			before: json(beforeText, `${SCOPED_FILE} at the base`),
			after: json(afterText, `${SCOPED_FILE} at the head`),
			closes,
			number: Number(pull),
			fragments,
			based,
			changed,
			inventory,
		}),
	};
}

/** The command line, `env` as `ci-ok` sets it. Returns the exit code. */
export async function main(
	argv,
	{ env = process.env, fetchImpl = fetch, log = console.log, fail = console.error } = {}
) {
	const inQueue = argv.includes('--merge-group');
	if (!inQueue && !argv.includes('--pull-request')) {
		fail('Usage: node scripts/scoped-major-binding.mjs --pull-request | --merge-group');
		return 2;
	}
	let result;
	try {
		if (!/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? ''))
			throw new Error('GITHUB_REPOSITORY must name the repository, as owner/name');
		result = await check({
			inQueue,
			repository: env.GITHUB_REPOSITORY,
			number: env.PR_NUMBER,
			prHeadSha: env.PR_HEAD_SHA,
			baseSha: env.BASE_SHA,
			headSha: env.HEAD_SHA,
			headRef: env.HEAD_REF,
			token: env.GITHUB_TOKEN,
			api: env.GITHUB_API_URL || 'https://api.github.com',
			fetchImpl,
		});
	} catch (error) {
		fail(`scoped-major-binding: ${error.message}`);
		fail(
			'Nothing is inferred from an incomplete or refused read. Run the job again unless the line above says otherwise; if it fails again, check that the token can read this repository and that HEAD_SHA, PR_HEAD_SHA, PR_NUMBER, HEAD_REF and BASE_SHA are set as scripts/release/binding-wiring.mjs sets them.'
		);
		return 2;
	}
	for (const problem of result.problems) fail(`scoped-major-binding: ${problem}`);
	if (result.problems.length) {
		fail(
			'Keep every landed record as written; land a breaking fragment only with its own record, in the pull request that closes its issue, once admissions open; and change no gate file beside one.'
		);
		return 1;
	}
	log(`scoped-major-binding: pull request #${result.number} keeps every scoped rule`);
	return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exitCode = await main(process.argv.slice(2));
}
