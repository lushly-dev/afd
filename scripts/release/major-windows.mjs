/**
 * Major windows: a `major` fragment lands only while its release unit's window is open.
 *
 * A breaking change used to reach `main` as one fragment in one pull request, and the next version
 * pull request then released a major nobody had decided on: afd-npm 3.0.0 came five days after
 * 2.5.0, from a single fragment. The window makes the major one decision, recorded in
 * `scripts/release/major-windows.json`:
 *
 *   {
 *     "schemaVersion": 1,
 *     "minimumGapDays": 56,
 *     "units": {
 *       "afd-npm": {
 *         "lastMajor": { "version": "3.0.0", "date": "2026-11-29" },
 *         "epic": 1234,
 *         "open": { "major": 4, "epic": 1234, "waiver": "why the gap is cut short" }
 *       }
 *     }
 *   }
 *
 * A unit is closed unless it has `open`, and a missing file closes every unit: nothing here can
 * admit a major by being absent. `open.major` is the major the window admits, so the window shuts
 * by itself once the unit reaches that version, and the version step then replaces it with
 * `lastMajor` and the UTC day it ran (`closeShippedWindows`). `open.epic` is the issue that
 * collects the breaking work. A window may not open sooner than `minimumGapDays` after
 * `lastMajor.date` unless `open.waiver` says why, and the file may raise that number but not set it
 * under eight weeks: one major that cannot wait takes a waiver, which says why. A unit first
 * published above 1.0 has no `N.0.0` to measure from, so with no `lastMajor` its first window takes
 * a waiver too. Opening a window is the owner's decision.
 *
 * A version raised past a major by hand, with no window for it, is refused as well: against
 * `lastMajor` where it is written, and otherwise against the major of the unit's `initialVersion` in
 * `scripts/release/inventory.json`, so every unit is covered without a record of its own. That
 * makes the inventory part of the rule, and it is a gate path for that reason.
 *
 * `pnpm check:tracks` applies the rules (`checkMajorWindows`, from scripts/release-track.mjs), and
 * so do both version steps before they write anything.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';
import { readDistribution } from './control.mjs';
import { SCOPE, SCOPED_FILE } from './scoped-scope.mjs';
import { TRACKS } from './tracks.mjs';

/**
 * Whether a track's version step writes every manifest of `unit` beside its stub
 * (python/pyproject.toml, ...). `tracks` is the map the track check ties those files to the stub
 * with, so the two agree on which units the stub stands for.
 */
const versionedByTrack = (unit, tracks) => {
	const files = new Set(
		Object.values(tracks).flatMap((track) => (track.versionFiles ?? []).map(({ file }) => file))
	);
	return (
		unit.distributions.length > 0 && unit.distributions.every((entry) => files.has(entry.manifest))
	);
};

export const WINDOWS_FILE = 'scripts/release/major-windows.json';
/**
 * Eight weeks: the least `minimumGapDays` may be, and its value when the file is missing. The file
 * can raise it; a lower number there would cut every gap short without a word, which is the
 * waiver's job, one major at a time.
 */
export const GAP_FLOOR_DAYS = 56;
/**
 * Ten years, the most it may be. A number of days too large to add to a date gives no date, and
 * every comparison with no date is false: such a gap once read as already past.
 */
export const GAP_CEILING_DAYS = 3650;
const DAY_MS = 86_400_000;
const UNIT_KEYS = new Set(['lastMajor', 'epic', 'open']);
const OPEN_KEYS = new Set(['major', 'epic', 'waiver']);
const LAST_KEYS = new Set(['version', 'date']);
const TOP_KEYS = new Set(['schemaVersion', 'minimumGapDays', 'units']);

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const positiveInteger = (value) => Number.isInteger(value) && value > 0;
const gapDays = (value) =>
	Number.isInteger(value) && value >= GAP_FLOOR_DAYS && value <= GAP_CEILING_DAYS;
const day = (date) => date.toISOString().slice(0, 10);
/** A `YYYY-MM-DD` that names a real day, as UTC midnight; null for anything else. */
export function parseDay(text) {
	if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
	const date = new Date(`${text}T00:00:00Z`);
	return Number.isNaN(date.getTime()) || day(date) !== text ? null : date;
}
const extraKeys = (value, allowed) => Object.keys(value).filter((key) => !allowed.has(key));

/** The file as written, or the closed default when there is none. */
export function readMajorWindows(root) {
	const path = join(root, WINDOWS_FILE);
	if (!existsSync(path)) return { schemaVersion: 1, minimumGapDays: GAP_FLOOR_DAYS, units: {} };
	return JSON.parse(readFileSync(path, 'utf8'));
}

/** The major a `major` bump of `version` releases: 4 from 3.1.0, 3 from 3.0.0-preview.2. */
export const nextMajor = (version) => semver.major(semver.inc(version, 'major'));

/** The highest version among a unit's distributions: a fixed group shares one. */
function unitVersion(root, unit) {
	return unit.distributions
		.map((entry) => readDistribution(root, entry).version)
		.filter((version) => semver.valid(version))
		.sort(semver.rcompare)[0];
}

/**
 * The major a unit with no `lastMajor` is held to: the highest major among its distributions'
 * `initialVersion`s in the inventory, the version each entered it at (fast-element 3.0.1-preview
 * gives 3, a 0.x track 0). It has no date, so it never measures a gap. Null when none is written.
 */
function baselineOf(unit) {
	return (
		unit.distributions
			.map((entry) => entry.initialVersion)
			.filter((version) => semver.valid(version))
			.sort(semver.rcompare)
			.map((version) => ({ version, major: semver.major(version) }))[0] ?? null
	);
}

/**
 * Every way the windows file and the pending fragments disagree, as `{ message, suggestion }`.
 * `fragments` is `parseFragments`' result; `today` is a Date, the caller's clock. `admitted` is the
 * set of fragment files scoped admission accepts (scripts/release/scoped-majors.mjs): only
 * `pnpm check:tracks` passes one, and every release step leaves it empty, so an admitted major
 * still holds its unit's release.
 */
export function checkMajorWindows({
	root,
	inventory,
	fragments,
	today = new Date(),
	tracks = TRACKS,
	admitted = new Set(),
}) {
	const problems = [];
	const problem = (message, suggestion) => problems.push({ message, suggestion });
	let windows;
	let parsed = true;
	try {
		windows = readMajorWindows(root);
	} catch (error) {
		problem(`${WINDOWS_FILE} is not JSON: ${error.message}`, 'Restore it from main');
		parsed = false;
	}
	const shape =
		parsed &&
		isRecord(windows) &&
		windows.schemaVersion === 1 &&
		gapDays(windows.minimumGapDays) &&
		isRecord(windows.units) &&
		!extraKeys(windows, TOP_KEYS).length;
	// Whatever JSON it parsed to: `null` and `false` are no more a windows file than `{}` is.
	if (parsed && !shape)
		problem(
			`${WINDOWS_FILE} must hold schemaVersion 1, a minimumGapDays from ${GAP_FLOOR_DAYS} to ${GAP_CEILING_DAYS} and units, and nothing else`,
			`Restore it from main. A major that cannot wait ${GAP_FLOOR_DAYS} days takes "waiver" in its window, not a shorter gap for every major`
		);
	// A file that cannot be read opens nothing: every major below is refused.
	const units = shape ? windows.units : {};
	const open = new Map();
	const storedProtocols = new Set(
		(inventory.storages ?? [{ protocol: 'npm-changesets' }]).map((storage) => storage.protocol)
	);
	const missing = !existsSync(join(root, WINDOWS_FILE));
	const pastMajor = (unit, major, named, entry) => {
		const current = unitVersion(root, unit);
		const reached = current ? semver.major(current) : 0;
		const admitted = isRecord(entry?.open) ? entry.open.major : undefined;
		if (reached > major && admitted !== reached)
			problem(
				`${WINDOWS_FILE}: ${unit.id} is at ${current}, past ${named}, and no window is open for ${reached}.0.0`,
				missing
					? `Restore ${WINDOWS_FILE} from main: with no file, no unit has a lastMajor, and each is held to its baseline`
					: `Put the version back: a major is versioned only by the version step, through a window the owner opens in ${WINDOWS_FILE}`
			);
	};
	const pastBaseline = (unit, entry) => {
		// Python afd, Botcore, the Rust crate and afd-cpp are versioned by their track's version step,
		// which writes the private stub's package.json and these files together, and the check that
		// runs beside this one fails a file that disagrees with the stub. The stub's unit
		// (`<track>-changes`) holds the window and its lastMajor; measured here as well, the published
		// unit would stay at its 0.x baseline after the track's first major.
		if (versionedByTrack(unit, tracks)) return;
		const baseline = baselineOf(unit);
		// An admitted unit with neither record would pass whatever its version: name it instead.
		if (!baseline && unit.state === 'admitted')
			problem(
				`${WINDOWS_FILE}: ${unit.id} has no lastMajor and no initialVersion, so no major to hold its version to`,
				`Record each distribution's "initialVersion" in scripts/release/inventory.json, the version it entered at`
			);
		else if (baseline)
			pastMajor(
				unit,
				baseline.major,
				`its baseline major ${baseline.major} (initialVersion ${baseline.version} in scripts/release/inventory.json)`,
				entry
			);
	};

	for (const [id, entry] of Object.entries(units)) {
		const where = `${WINDOWS_FILE}: ${id}`;
		const unit = inventory.units.find((candidate) => candidate.id === id);
		if (!unit) {
			problem(
				`${where} is not a release unit`,
				'Use a unit id from scripts/release/inventory.json'
			);
			continue;
		}
		if (!isRecord(entry) || extraKeys(entry, UNIT_KEYS).length) {
			problem(
				`${where} takes "lastMajor", "epic" and "open" only`,
				'Remove the other keys: an unread key decides nothing'
			);
			continue;
		}
		// A window holds a unit's `major` fragments, so it is keyed on the unit that keeps them:
		// afd-python-changes, never afd-python, whose key would hold nothing and say so nowhere.
		if (!storedProtocols.has(unit.protocol)) {
			problem(
				`${where} keeps no fragments (its protocol is ${unit.protocol}), so a window or epic there holds nothing`,
				`Key it on the unit whose fragments name it: for a track, its stub's unit (${Object.values(
					tracks
				)
					.map((track) => track.unit)
					.join(', ')})`
			);
			continue;
		}
		// The unit's next-major epic: triage files breaking work under it while the window is
		// closed, and dispatch holds that work until the window opens (scripts/issue-labels.mjs).
		if (entry.epic !== undefined && !positiveInteger(entry.epic)) {
			problem(
				`${where} has an epic that is not an issue number`,
				"Name the issue that collects the unit's breaking work for its next major"
			);
			continue;
		}
		const { lastMajor } = entry;
		let last = null;
		if (lastMajor !== undefined) {
			const released = isRecord(lastMajor) && parseDay(lastMajor.date);
			const version = isRecord(lastMajor) && semver.valid(lastMajor.version);
			if (
				!released ||
				!version ||
				extraKeys(lastMajor, LAST_KEYS).length ||
				semver.minor(version) ||
				semver.patch(version) ||
				semver.prerelease(version) ||
				semver.major(version) < 1
			)
				problem(
					`${where} has a lastMajor that is not { "version": "N.0.0", "date": "YYYY-MM-DD" }`,
					"Record the unit's last major release and the day it was versioned"
				);
			else if (released > today)
				problem(
					`${where} records ${version} on ${lastMajor.date}, which is after today`,
					'Record the day the major was versioned'
				);
			else last = { version, date: released, text: lastMajor.date };
		}
		// The fragment is not the only way to a major: a version written by hand reaches one too, and
		// manifest-breaks accepts a version already out of the caret range as the breaking bump. A
		// unit past its recorded last major is there through its open window, or not at all. With no
		// lastMajor written, the major it entered the inventory at stands in (`baselineOf`).
		if (last) pastMajor(unit, semver.major(last.version), `its last major ${last.version}`, entry);
		else if (lastMajor === undefined) pastBaseline(unit, entry);
		if (entry.open === undefined) continue;
		const window = entry.open;
		if (
			!isRecord(window) ||
			extraKeys(window, OPEN_KEYS).length ||
			!positiveInteger(window.major) ||
			!positiveInteger(window.epic) ||
			(window.waiver !== undefined && (typeof window.waiver !== 'string' || !window.waiver.trim()))
		) {
			problem(
				`${where} has an open that is not { "major": N, "epic": <issue number> }, with an optional "waiver" that says why`,
				'Name the major the window admits and the epic that collects its breaking changes'
			);
			continue;
		}
		// Dispatch finds a breaking issue's unit through `epic`, so a window names the same one.
		if (window.epic !== entry.epic) {
			problem(
				entry.epic === undefined
					? `${where} is open with epic #${window.epic}, but records no next-major epic of its own`
					: `${where} is open with epic #${window.epic}, but the unit's next-major epic is #${entry.epic}`,
				`Set "epic" beside "open" to the epic that collects the unit's breaking work, and name the same one in "open"`
			);
			continue;
		}
		const current = unitVersion(root, unit);
		if (!current) {
			problem(`${where} is open, but the unit has no semver version to open from`, 'Remove "open"');
			continue;
		}
		const target = nextMajor(current);
		if (window.major < target) {
			problem(
				`${where} is open for ${window.major}.0.0, which is spent: the unit is at ${current}`,
				`Remove "open" and record "lastMajor": { "version": "${window.major}.0.0", "date": "<the day it was versioned>" }; the version step does both when it versions the major`
			);
			continue;
		}
		if (window.major > target) {
			problem(
				`${where} is open for ${window.major}.0.0, but the next major from ${current} is ${target}.0.0`,
				`Set "major" to ${target}`
			);
			continue;
		}
		// From 0.x the window declares 1.0.0: there is no earlier major to measure from.
		if (target > 1) {
			// A unit first published above 1.0 (Specimen began at 2.2.0-preview) has no N.0.0 to date
			// its gap from. With no lastMajor written at all, the waiver says so; a lastMajor that is
			// written but cannot be read, or names another major, is still refused below.
			if (lastMajor === undefined) {
				if (!window.waiver) {
					problem(
						`${where} opens ${target}.0.0 with no lastMajor to measure the gap from`,
						`Record "lastMajor": { "version": "${target - 1}.0.0", "date": "<the day it was versioned>" }, or, if the unit never released ${target - 1}.0.0, say so in "waiver"`
					);
					continue;
				}
				open.set(id, target);
				continue;
			}
			if (!last || semver.major(last.version) !== target - 1) {
				problem(
					`${where} opens ${target}.0.0 without the date of ${target - 1}.0.0`,
					`Record "lastMajor": { "version": "${target - 1}.0.0", "date": "<the day it was versioned>" } beside "open"`
				);
				continue;
			}
			const earliest = new Date(last.date.getTime() + windows.minimumGapDays * DAY_MS);
			// Written so that a day that is no date refuses: every comparison with one is false.
			if (!(today >= earliest) && !window.waiver) {
				const days = Math.floor((today - last.date) / DAY_MS);
				problem(
					`${where} opens ${target}.0.0 ${days} days after ${last.version} (${last.text}); the minimum is ${windows.minimumGapDays}`,
					`Open it on or after ${day(earliest)}, or say in "waiver" why this major cannot wait`
				);
				continue;
			}
		}
		open.set(id, target);
	}
	// One epic, one unit: dispatch would otherwise read the issue's unit from the file's key order.
	const byEpic = new Map();
	for (const [id, entry] of Object.entries(units))
		if (isRecord(entry) && positiveInteger(entry.epic))
			byEpic.set(entry.epic, [...(byEpic.get(entry.epic) ?? []), id]);
	for (const [epic, ids] of byEpic)
		if (ids.length > 1)
			problem(
				`${WINDOWS_FILE}: #${epic} is the next-major epic of ${ids.join(' and ')}`,
				'Give each unit its own epic: a breaking issue names its unit through its parent'
			);
	// A unit the file does not name is held to its baseline too. A file that cannot be read is
	// already refused, and against it every unit would read as unrecorded, afd-npm included. A
	// missing file is the closed default and is read: a unit past its baseline then fails, and the
	// suggestion says to restore the file.
	if (shape)
		for (const unit of inventory.units) if (!Object.hasOwn(units, unit.id)) pastBaseline(unit);

	for (const fragment of fragments) {
		if (admitted.has(fragment.file)) continue;
		for (const { name, type } of fragment.packages) {
			if (type !== 'major') continue;
			const unit = inventory.units.find(
				(candidate) =>
					candidate.protocol === fragment.protocol &&
					candidate.distributions.some((entry) => entry.name === name)
			);
			if (!unit) continue; // an unknown owner, which parseFragments refuses
			const entry = unit.distributions.find((candidate) => candidate.name === name);
			const current = readDistribution(root, entry).version;
			const target = semver.valid(current) ? nextMajor(current) : null;
			if (target !== null && open.get(unit.id) === target) continue;
			problem(
				`${fragment.file} bumps ${name} by major, and the ${unit.id} major window is closed${target === null ? '' : ` (${current} would become ${target}.0.0)`}`,
				`Ship the compatible half as a minor: keep the old behaviour beside the new and mark it deprecated, then file the removal for the next major. Opening the window in ${WINDOWS_FILE} is the owner's decision`
			);
		}
	}
	return problems;
}

/**
 * The holds the scoped records in scripts/release/scoped-majors.json keep, as
 * `{ message, suggestion }`: each record is an admitted breaking change, and while it holds no
 * version is prepared, for any unit. It reads the records as written, valid or not, and whether or
 * not their fragments are still there: an unreadable file or record holds, and so does a missing
 * file once the scope module (scripts/release/scoped-scope.mjs) is in the tree. An npm unit's record
 * stops holding once the owner opens that unit's window for the major its scope names, or the unit
 * has shipped it; a track's record holds until a separate release decision, which nothing here
 * grants.
 */
export function recordedHolds({ root, inventory, windows, scope = SCOPE }) {
	const path = join(root, SCOPED_FILE);
	const suggestion =
		"An admitted breaking change is released only by the owner's separate decision: for an npm unit, its major window; for a pre-1.0 track, a release decision not yet made";
	if (!existsSync(path))
		return existsSync(join(root, 'scripts/release/scoped-scope.mjs'))
			? [{ message: `${SCOPED_FILE} is missing, so it holds every version step`, suggestion }]
			: [];
	let file;
	try {
		file = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		file = null;
	}
	if (!isRecord(file) || !Array.isArray(file.admissions))
		return [
			{ message: `${SCOPED_FILE} cannot be read, so it holds every version step`, suggestion },
		];
	const held = [];
	for (const record of file.admissions) {
		const approved =
			isRecord(record) && Object.hasOwn(scope.units, record.unit) ? scope.units[record.unit] : null;
		if (!approved || !Number.isInteger(record.issue) || typeof record.fragment !== 'string') {
			held.push({
				message: `${SCOPED_FILE} has a record that cannot be read, so it holds every version step`,
				suggestion,
			});
			continue;
		}
		if (approved.kind === 'major') {
			const open =
				isRecord(windows) && isRecord(windows.units) ? windows.units[record.unit]?.open : undefined;
			if (isRecord(open) && open.major === approved.major) continue;
			const unit = inventory?.units?.find((candidate) => candidate.id === record.unit);
			const current = unit ? unitVersion(root, unit) : null;
			if (current && semver.major(current) >= approved.major) continue;
		}
		held.push({
			message: `${record.fragment} is the admitted breaking change of #${record.issue} (${record.unit}), held from every release`,
			suggestion,
		});
	}
	return held;
}

/**
 * The version hold: refuse to prepare any version while a major is held or an admitted breaking
 * change is pending. It reads the windows and every pending fragment with no scoped admission, so
 * a `major` fragment that reached `main` through scripts/release/scoped-majors.mjs, or a version
 * raised past a major by hand, stops every version step until the owner opens the unit's window,
 * and it reads the scoped records (`recordedHolds`), so a pre-1.0 track break admitted there stops
 * them too. Nothing a candidate branch or a workflow input supplies reaches it: it reads only the
 * checked-out tree. It does not stop an intent already issued: publication reads
 * `assertNoUnwindowedMajor` instead.
 */
export function assertMajorReleaseHold({ root, inventory, fragments, today = new Date() }) {
	let windows = null;
	try {
		windows = readMajorWindows(root);
	} catch {
		// Not JSON: checkMajorWindows names it.
	}
	const held = [
		...checkMajorWindows({ root, inventory, fragments, today }),
		...recordedHolds({ root, inventory, windows }),
	];
	if (held.length)
		throw new Error(
			`Release held by the major windows: ${held.map((entry) => `${entry.message}. ${entry.suggestion}`).join('; ')}`
		);
}

/**
 * The publication guard, independent of the version hold: refuse to plan, publish, recover or tag
 * a release while any unit's version stands past a major no window admits, or the windows file
 * cannot be read. A pending fragment, held or not, does not stop an intent already issued, its
 * tags or its retries: the version it publishes was prepared before the fragment landed.
 */
export function assertNoUnwindowedMajor({ root, inventory, today = new Date() }) {
	const held = checkMajorWindows({ root, inventory, fragments: [], today });
	if (held.length)
		throw new Error(
			`Publication refused by the major windows: ${held.map((entry) => `${entry.message}. ${entry.suggestion}`).join('; ')}`
		);
}

/**
 * Close each window whose major the unit has reached: `open` goes and `lastMajor` records the
 * version and the UTC day of `today`. The version step calls it, so the release commit carries a
 * file `checkMajorWindows` accepts. Returns the unit ids it closed, and writes only when there is one.
 *
 * The day is the clock's, never a date the caller chose: the next window's gap is measured from
 * it, and a changelog's `--date` set back would shorten that gap. The version step has written
 * its files by now, so a windows file this cannot read is left as it is, for the check to name,
 * and not thrown on.
 */
export function closeShippedWindows({ root, inventory, today = new Date() }) {
	const path = join(root, WINDOWS_FILE);
	if (!existsSync(path)) return [];
	let windows;
	try {
		windows = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return [];
	}
	if (!isRecord(windows) || !isRecord(windows.units)) return [];
	const date = day(today);
	const closed = [];
	for (const [id, entry] of Object.entries(windows.units)) {
		const unit = inventory.units.find((candidate) => candidate.id === id);
		if (!unit || !isRecord(entry) || !positiveInteger(entry.open?.major)) continue;
		const current = unitVersion(root, unit);
		const shipped = `${entry.open.major}.0.0`;
		// A prerelease of the major (4.0.0-preview.1) is not the major: the window stays open.
		if (!current || semver.lt(current, shipped)) continue;
		// Rebuilt so that lastMajor comes first, whatever order the entry was written in.
		windows.units[id] = { lastMajor: { version: shipped, date } };
		closed.push(id);
	}
	if (closed.length) writeFileSync(path, `${JSON.stringify(windows, null, '\t')}\n`);
	return closed;
}
