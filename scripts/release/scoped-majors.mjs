/**
 * Scoped admission: exact, reviewed breaking fragments that may one day reach `main` while their
 * release stays held, for the breaking issues approved for it (#5308, `SCOPE.decision`): `major`
 * fragments of npm units whose major window stays closed, and pre-1.0 track `minor` fragments with
 * a `### Breaking changes` entry. Nothing here releases them, and no window opens.
 *
 * INERT FOR NOW. No clearance counts (`NO_TRUSTED_EVIDENCE`), and the trusted binding refuses every
 * new record (`ADMISSIONS_OPEN` in scripts/scoped-major-binding.mjs), until a reviewed change defines
 * trusted evidence of the two publications (an authenticated registry readback at the pinned
 * versions) and of the consumer verification and freeze decision (bound to an authorized actor). A
 * tagger email and a link's shape prove neither. So today this module only refuses: a break added
 * or edited without a record, a landed record changed or gone, and the records file gone.
 *
 * Three parts, kept apart on purpose:
 *
 * - `SCOPE` (scripts/release/scoped-scope.mjs, code) names each approved issue, its release unit,
 *   the unit's epic and, for an npm unit, the major it heads for. Adding an issue is a change to
 *   that gate's code and its test.
 * - `clearance` in `scripts/release/scoped-majors.json` records the two normal publications every
 *   admission waits for (`PREREQUISITES`), the comment that verified their consumers and the one
 *   that records Chief's freeze disposition. It counts only when the base commit already holds it
 *   as written, and only with trusted evidence.
 * - `admissions` in the same file holds one record per admitted fragment: the issue, its unit, the
 *   fragment's path, the SHA-256 of its text and every package it bumps. A record arrives with its
 *   fragment, in the issue's own pull request; once on the base it may not change or go, unless its
 *   npm unit has shipped the approved major (`spentRecord`).
 *
 * The base is the merge base with origin/main, the branch a change lands on (AFD_BASE only where
 * origin/main is absent). No base, a merge base a shallow history hides, or a named base that does
 * not resolve is refused, never read as absence or replaced. Every break a change adds or edits
 * since the base (a `major`, or a changelog track's entry under Breaking changes, read outside code
 * fences; a contract entry is prose and never one) needs its own record unless every unit
 * `parseFragments` gives it has its window open; the ten reviewed
 * pre-decision track fragments are on the base unedited, so they are not read as added.
 *
 * A record admits its fragment only when every part agrees: the clearance stands; both required
 * workflows run the binding on the base and in this tree, exactly as scripts/release/binding-wiring.mjs
 * describes, and a change that adds a record edits neither; the issue is in `SCOPE` under that
 * unit; the unit's epic in `scripts/release/major-windows.json` is still `SCOPE`'s and, for an npm
 * unit, its next major is `major` (a track is below 1.0); the fragment exists with that exact text,
 * bumps exactly the recorded packages, all in the unit and all `major` (a track's one stub at
 * `minor`, with a Breaking changes entry), and names its own issue and no other approved one; and
 * the record is either on the base as written or new with a fragment the base did not hold. Anything
 * else admits nothing for that record and is reported, so `pnpm check:tracks` fails closed. The
 * binding (scripts/scoped-major-binding.mjs), once a later change has ci-ok and the author gate (which
 * an organization ruleset requires from main's copy) run it from the base, will ask the same of the
 * change GitHub holds and add what the tree cannot know: each record names an issue its pull request
 * closes. Until then neither workflow runs it, so no record counts.
 *
 * Admission is read by `pnpm check:tracks` only (`checkTracks({ scoped: true })`), which runs in
 * `pnpm check`, the pre-push hook, and CI on the pull request and in the merge group. Every version
 * step, npm and track alike, holds while any record holds (`assertMajorReleaseHold` and
 * `recordedHolds` in scripts/release/major-windows.mjs), fragment or no fragment. Plan, publish and
 * recovery keep their own guard (`assertNoUnwindowedMajor`): they finish an intent already issued,
 * as the decision requires, and refuse only a version past its major with no window. Neither the
 * tag-triggered publish workflows nor a hand-pushed tag read either guard.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';
import { BINDING_WORKFLOWS, bindingWiringProblems } from './binding-wiring.mjs';
import { readDistribution, safePath } from './control.mjs';
import { PREREQUISITES, SCOPE, SCOPED_FILE, scopedUnit } from './scoped-scope.mjs';
import { fragmentBody, parseEntries, TRACKS, trackOfPackage } from './tracks.mjs';

export { PREREQUISITES, SCOPE, SCOPED_FILE, scopedUnit };

/** The identity release.yml tags a published release as (its "Configure release tag author"). */
export const RELEASE_TAGGER = '41898282+github-actions[bot]@users.noreply.github.com';

const TOP_KEYS = new Set(['schemaVersion', 'clearance', 'admissions']);
const CLEARANCE_KEYS = new Set(['releases', 'consumers', 'freeze']);
const RELEASE_KEYS = new Set(['unit', 'version']);
const RECORD_KEYS = new Set(['issue', 'unit', 'fragment', 'sha256', 'packages']);
const FRAGMENT_PATH = /^\.changeset\/[a-z0-9][a-z0-9-]*\.md$/;
const COMMENT = /^https:\/\/github\.com\/lushly-dev\/afd\/(issues|pull)\/\d+#issuecomment-\d+$/;
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const extraKeys = (value, allowed) => Object.keys(value).filter((key) => !allowed.has(key));
/** The file's one written form: tabs, LF and a final newline, so no key can be written twice. */
const canonical = (value) => `${JSON.stringify(value, null, '\t')}\n`;
/**
 * Why no clearance counts yet: trusted evidence of the two publications (an authenticated registry
 * readback at the pinned versions) and of the consumer verification and freeze decision (bound to
 * an authorized actor) is not defined. Until a reviewed change of this gate defines it, every
 * clearance is refused however it is written, so no record admits anything. The other checks are
 * necessary conditions, kept and tested through `trustedEvidence`, which no command or workflow
 * passes.
 */
export const NO_TRUSTED_EVIDENCE =
	'trusted publication and decision evidence is not defined yet (#5308), so no clearance counts';
const refuseEvidence = () => NO_TRUSTED_EVIDENCE;

/** The digest a record pins: of the fragment's text with LF line endings, as git stores it. */
export const fragmentDigest = (text) =>
	createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');

/** Every `#N` issue reference in a fragment's text, as numbers. */
const issueReferences = (text) =>
	new Set([...text.matchAll(/(?<![\w/#&])#(\d+)\b/g)].map((match) => Number(match[1])));

const git = (root, args) =>
	execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/**
 * The base commit the clearance and the records are held to, or null when none is known: `base`
 * when given; else the merge base of HEAD with origin/main, the branch the change lands on, as
 * assertLandingIntent reads it (in the merge queue AFD_BASE is the group's base, which can already
 * hold a pull request queued ahead); else `AFD_BASE` as CI sets it. A base that is named and does
 * not resolve throws: it never stands for absence or falls back to another.
 */
export function baseCommit(root, base, env = process.env.AFD_BASE) {
	const resolveNamed = (ref, what) => {
		let commit = '';
		try {
			commit = git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
		} catch {
			commit = '';
		}
		if (!commit) throw new Error(`${what} ${JSON.stringify(ref)} does not name a commit here`);
		return commit;
	};
	if (base !== undefined && base !== null) return resolveNamed(base, 'the base');
	let main = true;
	try {
		git(root, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']);
	} catch {
		main = false;
	}
	if (main) {
		let commit = '';
		try {
			commit = git(root, ['merge-base', 'HEAD', 'refs/remotes/origin/main']).trim();
		} catch {
			commit = '';
		}
		// A shallow history can hide the merge base: that is a failed lookup, never an absent base.
		if (!commit) throw new Error('HEAD has no merge base with origin/main here');
		return commit;
	}
	// No origin/main here: AFD_BASE, if CI set it.
	if (env?.trim()) return resolveNamed(env.trim(), 'AFD_BASE');
	return null;
}

/** Whether `path` is in `commit`'s tree, read from the tree itself (no blob is loaded). */
const listed = (root, commit, path) =>
	git(root, ['ls-tree', '-z', '--full-tree', commit, '--', path]).length > 0;

/**
 * The records file at `commit`: its parsed content, null when the commit's tree does not list it,
 * undefined when it cannot be read (a commit or blob that is missing, text that is not JSON).
 */
function fileAt(root, commit, path = SCOPED_FILE) {
	let text;
	try {
		if (!listed(root, commit, path)) return null;
		text = git(root, ['show', `${commit}:${path}`]);
	} catch {
		return undefined;
	}
	if (path !== SCOPED_FILE) return text;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** Whether the base held `path` with exactly `text`: undefined when it cannot be read. */
const sameAt = (root, commit, path, text) => {
	const before = fileAt(root, commit, path);
	if (before === undefined) return undefined;
	return before !== null && before.replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n');
};

/**
 * Why the release tags do not show `version` of `unit` published from this history, or null when
 * they do: each npm distribution's `<name>@<version>` is an annotated tag by RELEASE_TAGGER naming
 * a commit that is an ancestor of HEAD and whose manifest holds that version.
 */
export function releaseTagGap(root, unit, version) {
	for (const entry of unit.distributions.filter((candidate) => candidate.registry === 'npm')) {
		const tag = `${entry.name}@${version}`;
		let kind;
		let tagger;
		let commit;
		try {
			[kind, tagger] = git(root, [
				'for-each-ref',
				'--format=%(objecttype)%00%(taggeremail:trim)',
				`refs/tags/${tag}`,
			])
				.trim()
				.split('\0');
			commit = git(root, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]).trim();
		} catch {
			return { gap: `the release tag ${tag} cannot be read`, fix: 'fetch' };
		}
		if (!commit) return { gap: `the release tag ${tag} cannot be read`, fix: 'fetch' };
		if (kind !== 'tag' || tagger !== RELEASE_TAGGER)
			return {
				gap: `the release tag ${tag} is not an annotated tag by ${RELEASE_TAGGER}, as release.yml writes one after publishing`,
				fix: 'release',
			};
		try {
			git(root, ['merge-base', '--is-ancestor', commit, 'HEAD']);
		} catch {
			return { gap: `the release tag ${tag} is not on this history`, fix: 'rebase' };
		}
		let tagged;
		try {
			tagged = JSON.parse(git(root, ['show', `${commit}:${entry.manifest}`])).version;
		} catch {
			tagged = undefined;
		}
		if (tagged !== version)
			return {
				gap: `the release tag ${tag} names a commit whose ${entry.manifest} is at ${tagged ?? 'no version'}`,
				fix: 'release',
			};
	}
	return null;
}

const FIXES = {
	fetch:
		'A manifest bump is no publication: wait for release.yml to publish and tag it, then fetch the tags (git fetch --tags)',
	rebase: 'Merge origin/main into the branch: the release is on main, not on this history',
	release: 'Record a version release.yml published and tagged',
};

/**
 * Why the clearance does not stand, as `{ message, suggestion }`, or null when it does. It stands
 * when the base commit holds it as written, it names both prerequisite publications by version,
 * each shown published by its release tags on this history, and it links the consumer
 * verification and the freeze disposition.
 */
export function clearanceGap({
	root,
	inventory,
	file,
	base,
	prerequisites = PREREQUISITES,
	trustedEvidence = refuseEvidence,
}) {
	const gap = (message, suggestion) => ({ message: `the clearance ${message}`, suggestion });
	const { clearance } = file;
	if (clearance === null || clearance === undefined)
		return gap(
			'is not recorded',
			'Admissions wait for both normal publications, their consumer verification and the freeze disposition, recorded in a change of their own'
		);
	if (!isRecord(clearance) || extraKeys(clearance, CLEARANCE_KEYS).length)
		return gap('takes "releases", "consumers" and "freeze" only', 'Remove the other keys');
	if (!base)
		return gap(
			'cannot be compared with a base commit',
			'Fetch origin/main, or set AFD_BASE to the base commit'
		);
	const before = fileAt(root, base);
	if (before === undefined)
		return gap(
			`cannot be compared with ${SCOPED_FILE} at the base commit`,
			'Fetch the base commit'
		);
	if (canonical(before?.clearance ?? null) !== canonical(clearance))
		return gap(
			'is not on the base commit as written',
			'Land the clearance in a reviewed change of its own, before any admission, and never change it beside one'
		);
	for (const key of ['consumers', 'freeze'])
		if (typeof clearance[key] !== 'string' || !COMMENT.test(clearance[key]))
			return gap(
				`"${key}" is not a link to an issue or pull request comment`,
				'Link the comment that records it'
			);
	if (clearance.consumers === clearance.freeze)
		return gap(
			'links one comment for both the consumer verification and the freeze disposition',
			'Link each'
		);
	const units = Object.keys(prerequisites);
	const releases = Array.isArray(clearance.releases) ? clearance.releases : [];
	if (
		releases.length !== units.length ||
		releases.some((entry) => !isRecord(entry) || extraKeys(entry, RELEASE_KEYS).length) ||
		canonical(releases.map((entry) => entry.unit).sort()) !== canonical([...units].sort())
	)
		return gap(
			`must name one { "unit", "version" } release for each of ${units.join(' and ')}`,
			'Every admission waits for both normal publications'
		);
	for (const { unit: id, version } of releases) {
		const { after, next, prerelease } = prerequisites[id];
		const valid = typeof version === 'string' && semver.valid(version) === version;
		const channel = valid ? (semver.prerelease(version)?.[0] ?? null) : undefined;
		if (
			!valid ||
			!semver.gt(version, after) ||
			semver.major(version) !== next - 1 ||
			channel !== prerelease
		)
			return gap(
				`names ${id} ${JSON.stringify(version)}, which is not a ${prerelease ?? 'stable'} version past ${after} below ${next}.0.0`,
				`Record the normal ${id} release that was published and verified`
			);
		const unit = inventory.units.find((candidate) => candidate.id === id);
		if (!unit) return gap(`names ${id}, which is not a release unit`, 'Restore the inventory');
		const tags = releaseTagGap(root, unit, version);
		if (tags)
			return gap(
				`names ${id} ${version}, which is not shown published: ${tags.gap}`,
				FIXES[tags.fix]
			);
	}
	const untrusted = trustedEvidence(clearance);
	if (untrusted)
		return gap(
			`is not shown by trusted evidence: ${untrusted}`,
			'Wait for the reviewed change that defines authenticated publication and decision evidence'
		);
	return null;
}

/** How many records give each value of `key`. */
const tally = (records, key) => {
	const seen = new Map();
	for (const record of records)
		if (isRecord(record)) seen.set(record[key], (seen.get(record[key]) ?? 0) + 1);
	return seen;
};

/** The highest valid version among a unit's distributions, or undefined. */
const unitVersion = (root, unit) =>
	unit?.distributions
		.map((entry) => readDistribution(root, entry).version)
		.filter((version) => semver.valid(version))
		.sort(semver.rcompare)[0];

/**
 * Whether a record is spent: its npm unit has reached the major it was approved for, through the
 * window the owner opened, so the version step consumed its fragment. A spent record admits
 * nothing, needs no fragment and may go. A track's record is never spent here: its release waits
 * for a decision nothing here grants.
 */
export function spentRecord({ root, inventory, record, scope = SCOPE }) {
	if (!isRecord(record) || !Object.hasOwn(scope.units, record.unit)) return false;
	const approved = scope.units[record.unit];
	if (approved.kind !== 'major' || approved.issues.includes(record.issue) !== true) return false;
	const current = unitVersion(
		root,
		inventory.units.find((candidate) => candidate.id === record.unit)
	);
	return Boolean(current) && semver.major(current) >= approved.major;
}

/** Whether a fragment is a break: a `major`, or a changelog track's entry under Breaking changes outside fences. */
function isBreak(fragment, text) {
	if ((fragment.packages ?? []).some(({ type }) => type === 'major')) return true;
	// A contract entry is prose with no headings (afd-spec), and never a break.
	const entries = (fragment.packages ?? []).filter(
		({ name }) => trackOfPackage(name) && TRACKS[trackOfPackage(name)].format !== 'contract-prose'
	);
	if (!entries.length) return false;
	return breakingEntry(text) !== false;
}

/** Whether a fragment's entries hold a Breaking changes section, read as the track step reads them; null: unreadable. */
function breakingEntry(text) {
	try {
		return parseEntries(fragmentBody(text)).sections.has('Breaking changes');
	} catch {
		return null;
	}
}

/**
 * The fragments the records admit, and every way the records are wrong, as
 * `{ admitted: Set<fragment file>, problems: [{ message, suggestion }] }`. `fragments` is
 * `parseFragments`' result; `windows` is the windows file as read, or null when it cannot be;
 * `base` is the base commit's ref (`baseCommit` when not given). `trustedEvidence` is for tests
 * alone: no command passes it, so every clearance is refused (`NO_TRUSTED_EVIDENCE`).
 *
 * Read before anything returns: the base's records survive as written (a spent one may go), the
 * file stays once the base holds it, and every break a change adds or edits since the base (a
 * `major`, or a track entry under Breaking changes) arrives with its own record, unless its unit's
 * window is open. The ten reviewed pre-decision track fragments are on the base unchanged, so they
 * are not read as added.
 */
export function scopedAdmissions({
	root,
	inventory,
	fragments,
	windows,
	scope = SCOPE,
	prerequisites = PREREQUISITES,
	base,
	trustedEvidence = refuseEvidence,
}) {
	const admitted = new Set();
	const problems = [];
	const problem = (message, suggestion) => problems.push({ message, suggestion });
	const done = () => ({ admitted, problems });
	let commit;
	try {
		commit = baseCommit(root, base);
	} catch (error) {
		problem(
			`${SCOPED_FILE}: ${error.message}, so nothing can be compared with the base`,
			'Fetch the base commit (git fetch origin main), or correct AFD_BASE'
		);
		return done();
	}
	if (!commit) {
		problem(
			`${SCOPED_FILE}: no base commit to compare with (no origin/main, and AFD_BASE is not set), so the records and fragments cannot be checked`,
			'Fetch the base (git fetch origin main), or set AFD_BASE to the base commit as CI does'
		);
		return done();
	}
	const before = fileAt(root, commit);
	if (before === undefined) {
		problem(
			`${SCOPED_FILE} at the base commit ${commit} cannot be read`,
			'Fetch the base commit with its history (git fetch origin main)'
		);
		return done();
	}
	const path = join(root, SCOPED_FILE);
	let file = null;
	if (existsSync(path)) {
		const text = readFileSync(path, 'utf8');
		try {
			file = JSON.parse(text);
		} catch (error) {
			problem(`${SCOPED_FILE} is not JSON: ${error.message}`, 'Restore it from main');
			return done();
		}
		if (
			!isRecord(file) ||
			file.schemaVersion !== 1 ||
			!Object.hasOwn(file, 'clearance') ||
			!Array.isArray(file.admissions) ||
			extraKeys(file, TOP_KEYS).length
		) {
			problem(
				`${SCOPED_FILE} must hold schemaVersion 1, clearance and an admissions list, and nothing else`,
				'Restore it from main'
			);
			return done();
		}
		if (text.replace(/\r\n/g, '\n') !== canonical(file)) {
			problem(
				`${SCOPED_FILE} is not in its one written form (a key written twice, or other formatting)`,
				'Write it as JSON.stringify(value, null, "\\t") writes it, with a final newline'
			);
			return done();
		}
	} else if (before !== null) {
		problem(
			`${SCOPED_FILE} is gone, but the base commit holds it`,
			'Restore it from main: the file and every record in it stay as written'
		);
		return done();
	}
	// Records the base holds may not change or go, unless spent.
	const prior = Array.isArray(before?.admissions) ? before.admissions : [];
	const current = file?.admissions ?? [];
	const kept = new Map(current.filter(isRecord).map((record) => [record.issue, canonical(record)]));
	const earlier = new Map();
	for (const record of prior) {
		if (!isRecord(record)) {
			problem(
				`${SCOPED_FILE} on the base commit holds a record that cannot be read`,
				'Restore the base'
			);
			continue;
		}
		earlier.set(record.issue, canonical(record));
		const named = Number.isInteger(record.issue)
			? `#${record.issue}`
			: JSON.stringify(record.issue);
		if (!kept.has(record.issue)) {
			if (!spentRecord({ root, inventory, record, scope }))
				problem(
					`${SCOPED_FILE}: the record for ${named} on the base commit is gone`,
					'A record stays as written until its npm unit ships the approved major; a track record stays: restore it'
				);
		} else if (kept.get(record.issue) !== canonical(record))
			problem(
				`${SCOPED_FILE}: the record for ${named} differs from the one on the base commit`,
				'A landed record does not change: restore it, and take a changed fragment back to review as a new issue'
			);
	}
	// Every break the change adds or edits arrives with its own record, unless its unit's window is open.
	const recorded = new Set(current.filter(isRecord).map((record) => record.fragment));
	for (const fragment of fragments) {
		if (recorded.has(fragment.file)) continue;
		const text = readFileSync(safePath(root, fragment.file), 'utf8');
		// Only a break can be refused, so only a break is compared with the base (an unreadable
		// track entry reads as one).
		if (!isBreak(fragment, text)) continue;
		const unchanged = sameAt(root, commit, fragment.file, text);
		if (unchanged === undefined) {
			problem(
				`${fragment.file} cannot be compared with the base commit`,
				'Fetch the base commit with its history (git fetch origin main)'
			);
			continue;
		}
		if (unchanged) continue;
		// The units parseFragments resolved by the storage's protocol: a name can sit in two units.
		const units = Array.isArray(fragment.units) ? fragment.units : [];
		if (units.length && units.every((id) => isRecord(windows?.units?.[id]?.open))) continue;
		problem(
			`${fragment.file} is a breaking change added or edited since the base commit, with no admission record`,
			'Chief holds every breaking merge, a pre-1.0 minor break included (#5308): keep the change compatible, or land it with its own record once admissions open'
		);
	}
	if (!file?.admissions.length) return done();
	const cleared = clearanceGap({
		root,
		inventory,
		file,
		base: commit,
		prerequisites,
		trustedEvidence,
	});
	if (cleared) {
		problem(`${SCOPED_FILE}: no admission counts, because ${cleared.message}`, cleared.suggestion);
		return done();
	}
	// The tree cannot tell which pull request adds a record; the binding, once both required
	// workflows run it from the base, can. It counts only as the base runs it, and a change that
	// adds a record leaves both workflows as the base has them.
	const adds = current.some(
		(record) => !earlier.has(record?.issue) || earlier.get(record?.issue) !== canonical(record)
	);
	for (const workflow of Object.keys(BINDING_WORKFLOWS)) {
		const atBase = fileAt(root, commit, workflow);
		const wiring = bindingWiringProblems(workflow, atBase ?? undefined);
		const local = join(root, workflow);
		const here = existsSync(local) ? readFileSync(local, 'utf8') : undefined;
		const own = bindingWiringProblems(workflow, here);
		if (wiring.length || own.length || (adds && here !== atBase)) {
			problem(
				`${SCOPED_FILE}: no admission counts, because ${workflow} does not run the binding as required${wiring.length ? ` on the base commit (${wiring.join('; ')})` : ''}${own.length ? ` in this tree (${own.join('; ')})` : ''}${adds && !wiring.length && !own.length ? ', or this change, which adds a record, edits it' : ''}`,
				'Land the binding step in ci-ok.yml and author-gate.yml first, exactly as scripts/release/binding-wiring.mjs describes, and change neither beside a record'
			);
			return done();
		}
	}
	const issues = tally(file.admissions, 'issue');
	const paths = tally(file.admissions, 'fragment');
	const scoped = Object.values(scope.units).flatMap((entry) => entry.issues);
	for (const [index, record] of file.admissions.entries()) {
		const where = `${SCOPED_FILE}: admissions[${index}]`;
		if (!isRecord(record) || extraKeys(record, RECORD_KEYS).length) {
			problem(
				`${where} takes "issue", "unit", "fragment", "sha256" and "packages" only`,
				'Remove the other keys: an unread key decides nothing'
			);
			continue;
		}
		if (spentRecord({ root, inventory, record, scope })) continue;
		const { issue, unit: unitId, fragment, sha256, packages } = record;
		const named = Number.isInteger(issue) ? `#${issue}` : JSON.stringify(issue);
		const expected = Number.isInteger(issue) ? scopedUnit(issue, scope) : null;
		if (!expected) {
			problem(
				`${where} names ${named}, which is not one of the issues approved for scoped major admission`,
				`Only ${scoped.map((n) => `#${n}`).join(', ')} may land a major while their window is closed (${scope.decision}); any other breaking issue waits for its unit's window`
			);
			continue;
		}
		const approved = scope.units[expected];
		if (unitId !== expected) {
			problem(
				`${where} puts ${named} under ${JSON.stringify(unitId)}, but it was approved under ${expected}`,
				`Set "unit" to "${expected}"`
			);
			continue;
		}
		if (issues.get(issue) > 1) {
			problem(
				`${where}: ${named} has more than one record`,
				'Keep one record and one fragment per issue'
			);
			continue;
		}
		if (typeof fragment !== 'string' || !FRAGMENT_PATH.test(fragment)) {
			problem(
				`${where} has a fragment that is not a .changeset/<name>.md path`,
				'Name the fragment file the issue adds'
			);
			continue;
		}
		if (paths.get(fragment) > 1) {
			problem(
				`${where}: ${fragment} is recorded more than once`,
				'Give each issue its own fragment'
			);
			continue;
		}
		if (earlier.has(issue) && earlier.get(issue) !== canonical(record)) {
			problem(
				`${where}: the record for ${named} differs from the one on the base commit`,
				'A landed record does not change: restore it, and take a changed fragment back to review as a new issue'
			);
			continue;
		}
		let held;
		try {
			held = listed(root, commit, fragment);
		} catch {
			held = undefined;
		}
		if (held === undefined) {
			problem(
				`${where}: ${fragment} cannot be looked up on the base commit`,
				'Fetch the base commit with its history (git fetch origin main)'
			);
			continue;
		}
		if (!earlier.has(issue) && held) {
			problem(
				`${where}: ${fragment} was already on the base commit, so the record does not arrive with its fragment`,
				'Add the record in the change that adds the fragment'
			);
			continue;
		}
		if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
			problem(
				`${where} has a sha256 that is not 64 lowercase hex digits`,
				"Record the digest fragmentDigest gives for the fragment's text"
			);
			continue;
		}
		const unit = inventory.units.find((candidate) => candidate.id === expected);
		const names = new Set(unit?.distributions.map((entry) => entry.name) ?? []);
		// An npm unit's break is a major of its packages; a pre-1.0 track's is a minor of its stub.
		const bump = approved.kind === 'track' ? 'minor' : 'major';
		if (
			!unit ||
			!isRecord(packages) ||
			!Object.keys(packages).length ||
			Object.entries(packages).some(([name, type]) => !names.has(name) || type !== bump)
		) {
			problem(
				`${where} must list each package the fragment bumps, every one a ${expected} package at "${bump}"`,
				`A scoped fragment bumps ${expected} alone, by ${bump}; put any other change in a fragment of its own`
			);
			continue;
		}
		// The issue reaches its unit through the epic, as dispatch reads it: a moved epic is a mapping
		// nobody approved.
		const epic = windows?.units?.[expected]?.epic;
		if (epic !== approved.epic) {
			problem(
				`${where}: ${expected}'s epic is ${Number.isInteger(epic) ? `#${epic}` : 'unset'} in scripts/release/major-windows.json, but ${named} was approved under #${approved.epic}`,
				'Restore the epic, or take the changed mapping back to the owner'
			);
			continue;
		}
		const current = unit.distributions
			.map((entry) => readDistribution(root, entry).version)
			.filter((version) => semver.valid(version))
			.sort(semver.rcompare)[0];
		const next = current ? semver.major(semver.inc(current, 'major')) : null;
		if (approved.kind === 'track' ? next !== 1 : next !== approved.major) {
			problem(
				approved.kind === 'track'
					? `${where}: ${expected} is at ${current ?? 'no version'}; ${named} was approved as a break below 1.0`
					: `${where}: ${expected} at ${current ?? 'no version'} heads for ${next ?? 'no'}.0.0, but ${named} was approved for ${approved.major}.0.0`,
				'Remove the record: the approval covered one release line'
			);
			continue;
		}
		const found = fragments.find((entry) => entry.file === fragment);
		if (!found) {
			problem(
				`${where}: ${fragment} does not exist`,
				'Restore the fragment: a record and its fragment stay until the unit releases the major'
			);
			continue;
		}
		const body = readFileSync(safePath(root, fragment), 'utf8');
		if (fragmentDigest(body) !== sha256) {
			problem(
				`${where}: ${fragment} has changed since it was recorded`,
				'Restore the fragment as recorded'
			);
			continue;
		}
		const bumps = (found.packages ?? []).map(({ name, type }) => `${name}:${type}`).sort();
		const recorded = Object.entries(packages)
			.map(([name, type]) => `${name}:${type}`)
			.sort();
		if (found.protocol !== 'npm-changesets' || canonical(bumps) !== canonical(recorded)) {
			problem(
				`${where}: ${fragment} bumps ${bumps.join(', ') || 'nothing'}, but the record lists ${recorded.join(', ')}`,
				`Record exactly what the fragment bumps, all ${bump} and all in the unit`
			);
			continue;
		}
		if (approved.kind === 'track' && breakingEntry(body) !== true) {
			problem(
				`${where}: ${fragment} has no "### Breaking changes" entry outside code fences`,
				'A pre-1.0 track break is a minor fragment with its entry under "### Breaking changes"'
			);
			continue;
		}
		const references = issueReferences(body);
		const others = scoped.filter((other) => other !== issue && references.has(other));
		if (!references.has(issue) || others.length) {
			problem(
				`${where}: ${fragment} must name ${named}${others.length ? ` and no other approved issue (it names ${others.map((n) => `#${n}`).join(', ')})` : ''}`,
				'One fragment per issue, naming its own issue'
			);
			continue;
		}
		admitted.add(fragment);
	}
	return { admitted, problems };
}
