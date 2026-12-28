#!/usr/bin/env node
/**
 * The merge check and release hold for the January 2027 round of breaking changes (#5308).
 *
 * `scripts/policy/january-breaks.json` is the fixed list, with two switches: `merge` lets only its
 * approved breaks in, and `hold` stops release versions and records changing. With both off this
 * reads the list and passes. docs/operations/platform-releases.md has the rules.
 *
 * author-gate.yml runs this file and the list from the base commit, before any package is installed,
 * so it imports nothing but Node. The proposed change is only read, as git objects in a scratch
 * repository. A merge group's commits are each judged against their own parent. What it cannot read
 * fails.
 *
 * Usage:
 *   node scripts/check-january-breaks.mjs (--pull-request | --merge-group) --base <sha> --head <sha>
 *   node scripts/check-january-breaks.mjs entry --base <sha> --head <sha>
 * The first is author-gate.yml's, with GITHUB_TOKEN and GITHUB_REPOSITORY set. `entry` prints, from
 * this checkout's own commits, the fields a list entry records for a reviewed change.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LIST_PATH = 'scripts/policy/january-breaks.json';
const CHECKER_PATH = 'scripts/check-january-breaks.mjs';
const INVENTORY_PATH = 'scripts/release/inventory.json';
const INTENT_PATH = '.release/npm-intent.json';
const RECOVERY_PATH = '.release/npm-recovery.json';
const LIST_FILE = join(dirname(fileURLToPath(import.meta.url)), 'policy', 'january-breaks.json');

const SHA = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const CHANGESET = /^\.changeset\/[\w-][\w.-]*\.md$/;
const NOT_CHANGESETS = new Set(['.changeset/README.md', '.changeset/config.json']);
const MINUTE = 60_000;
/** The queue's own timeout, from `main`'s ruleset: none admitted this long before the end lands after. */
const LEAST_CUTOFF = 120;

export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const utc = (date) => `${date.toISOString().slice(0, 19)}Z`;

// ─── The list ────────────────────────────────────────────────────────────────

const instant = (text) => {
	const date = new Date(typeof text === 'string' ? text : Number.NaN);
	return !Number.isNaN(date.getTime()) && utc(date) === text ? date : null;
};
const exactKeys = (value, keys) =>
	isRecord(value) && Object.keys(value).sort().join() === [...keys].sort().join();
const TOP = ['schemaVersion', 'merge', 'hold', 'expires', 'queueCutoffMinutes', 'approved'];

function wellFormed(entry, reviewed) {
	const { unit, changeset, sha256, packages, patchId, places } = entry;
	if (typeof unit !== 'string' || !unit || !CHANGESET.test(changeset) || !SHA256.test(sha256))
		return false;
	return (
		!reviewed ||
		(SHA.test(patchId) &&
			SHA256.test(places) &&
			isRecord(packages) &&
			Object.keys(packages).length > 0 &&
			Object.values(packages).every((bump) => ['patch', 'minor', 'major'].includes(bump)))
	);
}

/** The list from its text. Throws on anything but exactly what it may say. */
export function parseList(text) {
	const fail = (reason) => {
		throw new Error(`${LIST_PATH} ${reason}`);
	};
	let list;
	try {
		list = JSON.parse(text);
	} catch (error) {
		fail(`does not parse: ${error.message}`);
	}
	if (!exactKeys(list, [...TOP, 'existing']) || list.schemaVersion !== 1)
		fail(
			`takes schemaVersion 1 and exactly ${[...TOP.slice(1), 'existing'].join(', ')}, not ${Object.keys(list ?? {}).join(', ')}`
		);
	for (const key of ['merge', 'hold'])
		if (typeof list[key] !== 'boolean') fail(`has a ${key} that is not true or false`);
	if (list.merge && !list.hold)
		fail(
			'is not valid: `merge` is on while `hold` is off, so an approved break could be versioned'
		);
	if (list.expires === null ? list.merge : !instant(list.expires))
		fail('needs an expires written YYYY-MM-DDTHH:MM:SSZ, or null while `merge` is off');
	if (!Number.isInteger(list.queueCutoffMinutes) || list.queueCutoffMinutes < LEAST_CUTOFF)
		fail(`needs a queueCutoffMinutes of at least ${LEAST_CUTOFF}`);
	const seen = new Set();
	for (const key of ['approved', 'existing']) {
		if (!Array.isArray(list[key])) fail(`has no ${key} list`);
		for (const [index, entry] of list[key].entries()) {
			const reviewed = key === 'approved';
			const fields = reviewed
				? ['issue', 'unit', 'changeset', 'sha256', 'packages', 'patchId', 'places']
				: ['unit', 'changeset', 'sha256'];
			// A change still in review names its issue and unit alone, and matches nothing.
			const pending = reviewed && exactKeys(entry, ['issue', 'unit']);
			if (
				!(pending || exactKeys(entry, fields)) ||
				(reviewed && !(Number.isInteger(entry.issue) && entry.issue > 0)) ||
				!(pending ? typeof entry.unit === 'string' && entry.unit : wellFormed(entry, reviewed))
			)
				fail(
					`${key}[${index}] is not ${fields.join(', ')}${reviewed ? ', or issue and unit alone until its review ends' : ''}`
				);
			const id = `${entry.changeset} ${entry.sha256} ${entry.patchId} ${entry.places}`;
			if (!pending && seen.has(id)) fail(`${key}[${index}] is listed twice`);
			seen.add(id);
		}
	}
	return list;
}

/**
 * Stops a command that writes a version while the list in the checkout it versions has `hold` on or
 * cannot be read. A checkout without this file is not in the round and has no list to read.
 */
export function assertNoReleaseHold(root) {
	if (!existsSync(join(root, LIST_PATH)) && !existsSync(join(root, CHECKER_PATH))) return;
	let list;
	try {
		list = parseList(readFileSync(join(root, LIST_PATH), 'utf8'));
	} catch (error) {
		throw new Error(
			`The release hold could not be read, so nothing is versioned: ${error.message}. Next: restore ${LIST_PATH} from main`
		);
	}
	if (list.hold)
		throw new Error(
			`${LIST_PATH}: \`hold\` is on, so no version, tag or publication is prepared. Next: wait for the CEO's release approval, which turns \`hold\` off through an approved change to the list`
		);
}

// ─── What a file says ────────────────────────────────────────────────────────

/**
 * A changeset's packages and bumps, or null when its header is not in the one form every changeset
 * here uses: a quoted name, a colon, a space and a bump on each line, or `{}` alone. Anything else
 * is refused, never interpreted, so no other reader of the header can disagree with this one.
 */
function bumps(text) {
	const header = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/.exec(text);
	if (!header) return null;
	if (!header[1] || header[1] === '{}') return {};
	const item = /^(["'])([@a-z0-9][\w./-]{0,213})\1: (patch|minor|major)$/;
	const items = header[1].split(/\r?\n/).map((line) => item.exec(line));
	if (!items.every(Boolean)) return null;
	const packages = new Map(items.map(([, , name, bump]) => [name, bump]));
	return packages.size === items.length ? Object.fromEntries(packages) : null;
}

/**
 * Whether a changeset declares a break: a `major` bump, a header it cannot read, or the word breaking
 * at any bump, however it is formatted; `non-breaking` counts too, since telling it apart is a rule to
 * get wrong. Tags go innermost first, each read before it is dropped, in one pass over any nesting.
 */
export function declaresBreak(text) {
	const packages = bumps(text);
	if (!packages || Object.values(packages).includes('major')) return true;
	const folded = text.normalize('NFKC').toLowerCase();
	const open = [''];
	for (const part of folded.replace(/[\p{Cf}*_~`]/gu, '').split(/([<>])/)) {
		if (part === '<') open.push('');
		else if (part !== '>' || open.length === 1) open[open.length - 1] += part;
		else if (open.pop().includes('breaking')) return true;
	}
	return open.some((one) => one.includes('breaking'));
}

/** A TOML table that cannot hold the release version. No array item reads as one of these headings. */
const OTHER_TABLE =
	/^\[\[?\s*(?:(?!(?:true|false|inf|nan|project|package|workspace)\b)[a-z_][\w-]*\s*[.\]]|(?:project|package|workspace)\.(?!package\b)[\w-]+\s*[.\]])/i;

/**
 * The text that states a released manifest's version, compared and never interpreted, so a form this
 * does not know reads as a change. In TOML that is each line that could state one, under the heading
 * it follows, or the whole file where a value that spans lines could hide either.
 */
export function statedVersion(format, text) {
	if (format === 'npm') return JSON.stringify(JSON.parse(text).version);
	if (format === 'cpp') {
		// Both of the release tools' readings: control.mjs's of the text, and tracks.mjs's of the code.
		const code = text.replace(/"(?:\\[\s\S]|[^"\\])*"|#[^\r\n]*/g, ' ');
		const project = /^[ \t]*project\s*\(([^)]*)\)/im.exec(code)?.[1];
		const raw = /\bproject\s*\(\s*([\w-]+)\s+VERSION\s+([\d.]+)/m.exec(text)?.[2];
		return `${raw} ${/\sVERSION\s+(\S+)/.exec(project)?.[1]}`;
	}
	if (/"""|'''|^\s*["']?(?:project|package|workspace)["']?\s*=\s*\{/m.test(text)) return text;
	let heading = '';
	const stated = [];
	for (const line of text.split('\n').map((one) => one.trim())) {
		if (line.startsWith('[')) heading = line;
		// An escaped key can spell any name, so it counts.
		else if (
			!OTHER_TABLE.test(heading) &&
			/^["']?(?:version|dynamic|project|package|workspace)\b|^"[^"]*\\/.test(line)
		)
			stated.push(`${heading} ${line}`);
	}
	return stated.join('\n');
}

// ─── The change, as git objects ──────────────────────────────────────────────

/**
 * A scratch bare repository that reads `alternates` (a local object store) or fetches from `url`. It
 * takes no configuration, attributes or hooks from the machine or the change, so a patch reads the
 * same wherever it is read.
 */
function scratch({ alternates, url, token }) {
	const dir = mkdtempSync(join(tmpdir(), 'january-breaks-'));
	const none = join(dir, 'none');
	writeFileSync(none, '');
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_CONFIG_GLOBAL: none,
		GIT_ATTR_NOSYSTEM: '1',
		GIT_TERMINAL_PROMPT: '0',
		LC_ALL: 'C',
	};
	if (token && url.startsWith('https:')) {
		const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
		env.GIT_CONFIG_COUNT = '1';
		env.GIT_CONFIG_KEY_0 = `http.${new URL(url).origin}/.extraheader`;
		env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
	}
	const repository = join(dir, 'change.git');
	const run = (args, { cwd = repository, input, attempts = 3 } = {}) => {
		const options = { cwd, env, input, maxBuffer: 2 ** 30, timeout: 90_000 };
		const settings = ['core.attributesFile', 'core.excludesFile', 'core.hooksPath']
			.flatMap((key) => ['-c', `${key}=${none}`])
			.concat('-c', 'gc.auto=0', '-c', 'maintenance.auto=false');
		const { status, stdout, stderr, error } = spawnSync('git', [...settings, ...args], options);
		if (status === 0) return stdout;
		// Any read may fetch a blob, and one dropped connection is not an answer.
		if (attempts > 1) return run(args, { cwd, input, attempts: attempts - 1 });
		throw new Error(`git ${args[0]}: ${error?.message ?? String(stderr).trim()}`);
	};
	const close = () => rmSync(dir, { recursive: true, force: true });
	try {
		run(['init', '-q', '--bare', repository], { cwd: dir });
		if (alternates) writeFileSync(join(repository, 'objects/info/alternates'), `${alternates}\n`);
		else run(['remote', 'add', 'origin', url]);
	} catch (error) {
		close();
		throw error;
	}
	// The commits and their trees; git then asks once for the blobs a comparison reads.
	const fetch = (shas) =>
		run(['fetch', '-q', '--no-tags', '--depth=1', '--filter=blob:none', 'origin', ...shas]);
	return { run, fetch, close };
}

const DIFF = ['diff-tree', '-r', '--no-renames', '--full-index'];
const EXACT = ['-p', '--binary', '--no-ext-diff', '--no-textconv', '--diff-algorithm=myers', '-U3'];

/** One change, from `parent` to `sha`: its files, their contents and its patch's identity. */
function readChange({ run }, parent, sha) {
	// Read first, so that a partial fetch asks for every changed blob at once.
	const patch = run([...DIFF, ...EXACT, parent, sha]);
	const raw = run([...DIFF, '--raw', '-z', parent, sha])
		.toString('utf8')
		.split('\0');
	const files = [];
	for (let i = 0; i + 1 < raw.length; i += 2) {
		const [oldMode, mode, oldOid, oid] = raw[i].slice(1).split(' ');
		const side = (fileMode, id) =>
			fileMode === '000000' ? null : { regular: /^100/.test(fileMode), oid: id };
		files.push({ path: raw[i + 1], before: side(oldMode, oldOid), after: side(mode, oid) });
	}
	return {
		sha,
		files,
		blob: (oid) => run(['cat-file', 'blob', oid]),
		text: (commit, path) => run(['cat-file', 'blob', `${commit}:${path}`]).toString('utf8'),
		parent,
		identity: () => identify(run, patch),
	};
}

/**
 * What identifies a patch wherever the queue lands it: `git patch-id`, which leaves line numbers out,
 * and `places`: each edit's size, surroundings, widened until nothing else in its file equals them,
 * and position in those. Throws, naming the file, on one git does not hash whole.
 */
function identify(run, patch) {
	const places = [];
	for (const section of patch.toString('latin1').split('\ndiff --git ')) {
		const lines = section.split('\n');
		// `git patch-id` stops at a binary file, and reads no line past a NUL.
		if (section.includes('\0') || lines.includes('GIT binary patch'))
			throw new Error(
				`${lines[0]} is a binary file or has a NUL byte, so the patch has no exact identity`
			);
		// Git's own lines come first; a line of the file always follows a space, a + or a -.
		const old = /^index ([0-9a-f]+)/.exec(lines.find((line) => line.startsWith('index ')))?.[1];
		if (!old || /^0+$/.test(old)) continue;
		const within = `\n${run(['cat-file', 'blob', old]).toString('latin1')}\n`;
		const all = within.slice(1, -1).split('\n');
		for (const line of lines) {
			const [, first, count = 1, added = 1] =
				/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line) ?? [];
			if (!first) continue;
			for (let wider = 0; ; wider = wider * 2 || 3) {
				const from = Math.max(0, first - 1 - wider);
				const to = first - 1 + Number(count) + wider;
				const place = `\n${all.slice(from, to).join('\n')}\n`;
				if (within.indexOf(place) !== within.lastIndexOf(place) && (from || to < all.length))
					continue;
				places.push(
					`${first - 1 - from} ${count} ${added} ${digest(Buffer.from(place, 'latin1'))}`
				);
				break;
			}
		}
	}
	const id = run(['patch-id', '--verbatim'], { input: patch }).toString('utf8');
	if (!/^[0-9a-f]{40} 0{40}\n$/.test(id)) throw new Error('git read no single patch identity');
	return { patchId: id.slice(0, 40), places: digest(places.join()) };
}

/** The changesets a change touches: any path in .changeset/ that a release could read. */
const changesets = (change) =>
	change.files.filter(({ path }) => /^\.changeset(?:\/|$)/.test(path) && !NOT_CHANGESETS.has(path));

// ─── The rules ───────────────────────────────────────────────────────────────

/** Text the change may have chosen, on one line and with no command to the runner that logs it. */
const plain = (text) =>
	text
		.replace(
			/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
			(char) => `\\u${char.codePointAt(0).toString(16).padStart(4, '0')}`
		)
		.replaceAll('::', ': :')
		.replaceAll('##[', '## [');

const says = (packages) =>
	Object.keys(packages ?? {})
		.sort()
		.map((name) => `${name}: ${packages[name]}`)
		.join(', ');

/** The breaking changesets a change adds, edits or removes, but those `existing` records as they are. */
const breaksIn = (change, existing = []) =>
	changesets(change).flatMap(({ path, before, after }) => {
		const [was, is] = [before, after].map((side) => side && change.blob(side.oid));
		if (is && existing.some((one) => one.changeset === path && one.sha256 === digest(is)))
			return [];
		const breaks = [was, is].some((bytes) => bytes && declaresBreak(bytes.toString('utf8')));
		return breaks ? [{ path, removed: !is, text: is ?? was }] : [];
	});

/** Why a change's breaking changesets may not land, as `{ file, rule, next }`. */
function mergeRefusals(change, list, now) {
	const refusals = [];
	const refuse = (file, rule, next) => refusals.push({ file, rule, next });
	for (const { path, before, after } of changesets(change))
		if (before?.regular === false || after?.regular === false)
			refuse(path, 'it is not a regular file, so its text cannot be judged', 'write it as one');
	if (refusals.length) return refusals;
	const broken = breaksIn(change, list.existing);
	if (!broken.length) return refusals;
	const expires = instant(list.expires);
	const cutoff = new Date(expires.getTime() - list.queueCutoffMinutes * MINUTE);
	const approve = `have the change reviewed and the owner approve its entry in ${LIST_PATH}, or take the break out`;
	const reword =
		'if it breaks nothing, leave out the word breaking and write its header as `"name": bump` lines';
	for (const { path, removed, text } of broken) {
		const sha256 = digest(text);
		const entries = list.approved.filter((one) => one.changeset === path && one.sha256 === sha256);
		if (now >= expires)
			refuse(
				path,
				`it is a breaking changeset, and the merge window ended at ${utc(expires)}`,
				`keep the break out of main until an approved change to ${LIST_PATH} turns \`merge\` off; ${reword}`
			);
		else if (!entries.length) {
			const listed = [...list.approved, ...list.existing];
			const elsewhere = listed.find((one) => one.sha256 === sha256 && one.changeset !== path);
			const here = listed.find((one) => one.changeset === path);
			const rule = removed
				? `a breaking changeset is removed, and that removal is not on the approved list`
				: elsewhere
					? `it holds the approved text of ${elsewhere.changeset}, under another path`
					: here
						? `its text is not the ${list.existing.includes(here) ? 'text recorded' : 'approved text'} for this path`
						: 'it declares a breaking change that is not on the approved list';
			refuse(
				path,
				rule,
				removed
					? approve
					: here
						? `restore the ${path} that was reviewed, or ${approve}`
						: `${approve}; ${reword}`
			);
		} else if (now >= cutoff)
			refuse(
				path,
				`no new break enters the queue after ${utc(cutoff)}, ${list.queueCutoffMinutes} minutes before the merge window ends`,
				`ask for an approved change to ${LIST_PATH} that moves \`expires\``
			);
		else if (broken.length > 1)
			refuse(
				path,
				'the list allows one approved break per change',
				'give each its own pull request'
			);
		else {
			let identity;
			try {
				identity = change.identity();
			} catch (error) {
				refuse(path, error.message, 'move a file named here to its own pull request');
				continue;
			}
			// A break and its later removal have entries of the same text.
			const exact = (one) => one.patchId === identity.patchId && one.places === identity.places;
			const entry = entries.find(exact) ?? entries[0];
			const named = says(bumps(text.toString('utf8')));
			const { units } = JSON.parse(change.text(change.parent, INVENTORY_PATH));
			const owned = units.find(({ id }) => id === entry.unit)?.distributions ?? [];
			if (named !== says(entry.packages))
				refuse(path, `it names ${named}, and its entry ${says(entry.packages)}`, approve);
			else if (!Object.keys(entry.packages).every((name) => owned.some((one) => one.name === name)))
				refuse(
					path,
					`${named} is not in release unit ${entry.unit}, which its entry names`,
					approve
				);
			if (!exact(entry))
				refuse(
					path,
					`the change around it is not the reviewed change for #${entry.issue} (patch ${identity.patchId}, places ${identity.places.slice(0, 12)}; reviewed ${entry.patchId}, ${entry.places.slice(0, 12)})`,
					`restore the reviewed change as one commit on the current main, or, if it had to change, ${approve}`
				);
		}
	}
	return refusals;
}

/** Why a change may not land while releases are held. */
function holdRefusals(change) {
	const refusals = [];
	const lift = "wait for the CEO's release approval, which turns `hold` off";
	const touched = new Map(change.files.map((file) => [file.path, file]));
	const refuse = (file, rule, next) => refusals.push({ file, rule, next });
	if (touched.has(INTENT_PATH))
		refuse(INTENT_PATH, 'releases are held, so the release intent may not change', lift);
	if (touched.has(RECOVERY_PATH))
		refuse(
			RECOVERY_PATH,
			'releases are held, and a recovery publishes, so its record may not change',
			`if a recovery is needed, the CEO turns \`hold\` off through an approved change to the list (${LIST_PATH})`
		);
	const inventory = (commit) => {
		try {
			const { units, storages } = JSON.parse(change.text(commit, INVENTORY_PATH));
			// Private packages are never released, but for the stubs that hold a track's version.
			const named = units.flatMap(({ id, distributions }) =>
				distributions
					.filter((entry) => !entry.private || id.endsWith('-changes'))
					.map(({ format, manifest }) => `${format} ${manifest}`)
			);
			return { named, storages: JSON.stringify(storages) };
		} catch (error) {
			throw new Error(`${INVENTORY_PATH} at ${commit}: ${error.message}`);
		}
	};
	const old = inventory(change.parent);
	const now = touched.has(INVENTORY_PATH) ? inventory(change.sha) : old;
	if (now.storages !== old.storages || old.named.some((one) => !now.named.includes(one)))
		refuse(
			INVENTORY_PATH,
			'releases are held, so it may not drop a released manifest or move where changesets are read',
			lift
		);
	for (const one of new Set([...old.named, ...now.named])) {
		const [, format, path] = /^(\S+) (.*)$/s.exec(one);
		const file = touched.get(path);
		if (!file) continue;
		const [was, is] = [file.before, file.after].map((side) => {
			try {
				return side && statedVersion(format, change.blob(side.oid).toString('utf8'));
			} catch {
				return null;
			}
		});
		if (was === null || is === null || was !== is)
			refuse(path, 'releases are held, so its release version may not change or go unread', lift);
	}
	return refusals;
}

/** The changes to judge: a pull request's as one, or each commit of a merge group. */
async function changesToJudge({ kind, base, head, api, repository, token, fetchImpl }) {
	const url = `${api}/repos/${repository}/compare/${base}...${head}`;
	const response = await fetchImpl(url, {
		headers: {
			accept: 'application/vnd.github+json',
			...(token ? { authorization: `Bearer ${token}` } : {}),
		},
	});
	if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
	const compared = await response.json();
	const mergeBase = compared?.merge_base_commit?.sha;
	if (!SHA.test(mergeBase ?? '')) throw new Error(`${base}...${head} has no readable merge base`);
	if (kind === 'pull-request') return [[mergeBase, head]];
	const pairs = (compared.commits ?? []).map(({ sha, parents }) => [
		parents?.length === 1 ? parents[0].sha : null,
		sha,
	]);
	const line = [base, ...pairs.map(([, sha]) => sha)];
	if (
		mergeBase !== base ||
		!pairs.length ||
		compared.total_commits !== pairs.length ||
		line.at(-1) !== head ||
		pairs.some(([parent], index) => parent !== line[index])
	)
		throw new Error(`the merge group's commits are not one line from ${base} to ${head}`);
	return pairs;
}

/** The fields a list entry records for the reviewed change on `head`, from `repository`'s commits. */
export function describeChange({ repository, base, head }) {
	const args = ['rev-parse', '--path-format=absolute', '--git-path', 'objects'];
	const { status, stdout, stderr } = spawnSync('git', args, { cwd: repository, encoding: 'utf8' });
	if (status !== 0) throw new Error(`git rev-parse: ${stderr.trim()}`);
	const git = scratch({ alternates: stdout.trim() });
	try {
		const parent = git.run(['merge-base', base, head]).toString('utf8').trim();
		const change = readChange(git, parent, head);
		const found = breaksIn(change);
		if (found.length !== 1)
			throw new Error(
				`the change has ${found.length} breaking changesets, and an entry records one`
			);
		const [{ path, text }] = found;
		const packages = bumps(text.toString('utf8'));
		return { changeset: path, sha256: digest(text), packages, ...change.identity() };
	} finally {
		git.close();
	}
}

const USAGE =
	'Usage: node scripts/check-january-breaks.mjs (--pull-request | --merge-group | entry) --base <sha> --head <sha>';

/** The command line. Returns `{ code, out }`. */
export async function main(
	argv,
	{
		env = process.env,
		fetchImpl = fetch,
		readList = () => readFileSync(LIST_FILE, 'utf8'),
		now = () => new Date(),
		cwd = process.cwd(),
		remote,
	} = {}
) {
	const [mode, baseFlag, base, headFlag, head, ...rest] = argv;
	const kind = { '--pull-request': 'pull-request', '--merge-group': 'merge-group', entry: 'entry' }[
		mode
	];
	const shas = SHA.test(base ?? '') && SHA.test(head ?? '');
	if (!kind || baseFlag !== '--base' || headFlag !== '--head' || !shas || rest.length)
		return { code: 2, out: USAGE };
	if (kind === 'entry')
		try {
			const entry = describeChange({ repository: cwd, base, head });
			return { code: 0, out: JSON.stringify(entry, null, '\t') };
		} catch (error) {
			return { code: 1, out: `january-breaks: no entry: ${error.message}` };
		}
	let git;
	try {
		const list = parseList(readList());
		if (!list.merge && !list.hold)
			return { code: 0, out: 'january-breaks: `merge` and `hold` are off, so nothing is checked' };
		const repository = env.GITHUB_REPOSITORY ?? '';
		if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('GITHUB_REPOSITORY is not set');
		const token = env.GITHUB_TOKEN;
		const api = env.GITHUB_API_URL || 'https://api.github.com';
		const pairs = await changesToJudge({ kind, base, head, api, repository, token, fetchImpl });
		const url = remote ?? `${env.GITHUB_SERVER_URL || 'https://github.com'}/${repository}`;
		git = scratch({ url, token });
		git.fetch([...new Set(pairs.flat())]);
		const refusals = pairs.flatMap(([parent, sha]) => {
			const change = readChange(git, parent, sha);
			return [
				...(list.hold ? holdRefusals(change) : []),
				...(list.merge ? mergeRefusals(change, list, now()) : []),
			].map((refusal) => ({ ...refusal, sha }));
		});
		if (!refusals.length)
			return { code: 0, out: `january-breaks: ${pairs.length} change(s) pass (${LIST_PATH})` };
		return {
			code: 1,
			out: [
				`january-breaks: refused by ${LIST_PATH}:`,
				...refusals.map(
					({ file, rule, next, sha }) => `  - ${plain(`${file}: ${rule} (${sha}). Next: ${next}`)}`
				),
			].join('\n'),
		};
	} catch (error) {
		return {
			code: 1,
			out: `january-breaks: the list or the change could not be read, so it fails: ${plain(error.message)}. Next: re-run the job; if it fails again, bring the branch up to date with main, and restore ${LIST_PATH} or ${INVENTORY_PATH} if it is the one named`,
		};
	} finally {
		git?.close();
	}
}

/** Whether node was started on this file. Real paths, so a symlink or junction cannot skip the CLI. */
function isEntry() {
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (process.argv[1] && isEntry()) {
	const { code, out } = await main(process.argv.slice(2));
	(code === 0 ? console.log : console.error)(out);
	process.exitCode = code;
}
