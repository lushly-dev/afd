#!/usr/bin/env node
/** Rotate inspections across AFD's source areas. Only a completed inspection counts. */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { checkoutStatus } from '../../../../scripts/affected/worktrees.mjs';
import { detectCellContext } from '../../../../scripts/factory-cell-hook.mjs';
import { fileDefect } from '../../sweep-bloat/scripts/defect-sweep.mjs';
import {
	areaResolver,
	countLines,
	isMeasured,
	loadSettings,
	openPullRequestsByPath,
	trackedFiles,
	withSeededSkillsExcluded,
} from '../../sweep-bloat/scripts/sweep.mjs';

const LEASE_MS = 2 * 60 * 60 * 1000;
const IMPACT =
	/(?:^|[./_-])(transactions?|migrations?|store|storage|sync|queue|sessions?|dispatch|protocol|wire|transport|retry|recovery|persistence|restore)(?:[./_-]|$)/iu;

function git(root, ...args) {
	return execFileSync('git', args, {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
		stdio: 'pipe',
	});
}

// NUL-delimited names keep spaces, tabs and Git's quoted paths out of the parser.
function changes(root, days) {
	const log = git(
		root,
		'log',
		`--since=${days}.days`,
		'--no-merges',
		'--no-renames',
		'--numstat',
		'--format=%x00%H %s',
		'-z'
	);
	const stats = new Map();
	let fix = false;
	for (const field of log.split('\0')) {
		if (/^[a-f0-9]{40,64} /u.test(field)) {
			fix = /^[a-f0-9]+ fix(?:\([^)]+\))?!?:/iu.test(field);
			continue;
		}
		const row = /^\n?(\d+)\t(\d+)\t(.+)$/su.exec(field);
		if (!row) continue;
		const [, added, removed, path] = row;
		const item = stats.get(path) ?? { commits: 0, fixes: 0, changed: 0 };
		item.commits++;
		if (fix) item.fixes++;
		item.changed += Number(added) + Number(removed);
		stats.set(path, item);
	}
	return stats;
}

function inventory(root, pulls) {
	const paths = trackedFiles(root);
	const settings = withSeededSkillsExcluded(root, paths, loadSettings(root));
	// This maintained runtime is exempt from size limits, not from bug sweeps.
	settings.exclude = settings.exclude.filter(
		(path) => path !== 'foundations/fast-af/packages/element/'
	);
	const areaOf = areaResolver(paths);
	const stats = changes(root, settings.churnDays);
	const files = [];
	for (const path of paths) {
		if (
			!isMeasured(path, settings) ||
			/\.generated\.|_tests?\.(?:rs|cpp|hpp)$|(?:^|\/)tests?\.rs$|(?:^|[/._-])test-support\.[cm]?[jt]sx?$/u.test(
				path
			)
		)
			continue;
		// The shared package resolver recognizes npm, Python, Go and Cargo manifests.
		// Keep AFD's CMake package separate from repository tooling.
		const area = path.startsWith('packages/cpp/') ? 'packages/cpp' : areaOf(path);
		const file = join(root, path);
		if (pulls.byPath.has(path) || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
			files.push({ area, blocked: true });
			continue;
		}
		const source = readFileSync(file, 'utf8');
		const lines = countLines(source);
		const { commits, fixes, changed } = stats.get(path) ?? { commits: 0, fixes: 0, changed: 0 };
		const impact = IMPACT.exec(path)?.[1] ?? null;
		// Many unrelated fixes also edit bundle ceilings, fixtures or embedded help.
		const barrel =
			/(?:^|\/)index\.[cm]?[jt]s$/u.test(path) &&
			!/(?:^|\n)(?:export\s+)?(?:async\s+)?(?:function|class|const|let|var)\b/u.test(source);
		const incidental = barrel || /(?:^|\/)(?:docs|budget|fixtures?)(?:[./_-]|$)/iu.test(path);
		// Heuristic, not a probability. Dampen mass rewrites and tiny files.
		const score =
			Math.log2(1 + commits) +
			2 * Math.log2(1 + fixes) +
			Math.log2(1 + changed / Math.max(50, lines)) +
			(impact ? 2 : 0) -
			(incidental ? 8 : 0);
		files.push({
			area,
			path,
			lines,
			commits,
			fixes,
			changed,
			impact,
			incidental,
			score: Math.round(score * 100) / 100,
		});
	}
	if (!files.length)
		throw new Error('No tracked source matched [sweep]. Check the checkout and botcore.toml.');
	return { files, days: settings.churnDays };
}

function rank(a, b) {
	return b.score - a.score || a.path.localeCompare(b.path, 'en');
}

function plan(files, rows, budget) {
	const areas = new Set(files.map((file) => file.area));
	let cycle = 1;
	const lastArea = new Map();
	const lastFile = new Map();
	const held = new Set();
	for (const row of rows) {
		cycle = Math.max(cycle, row.cycle);
		if (row.checked) {
			lastArea.set(row.area, row.cycle);
			lastFile.set(row.path, row.cycle);
		} else held.add(row.area);
	}
	// Blocked areas remain in the denominator. Removed areas cannot stall a cycle.
	if ([...areas].every((area) => lastArea.get(area) === cycle)) cycle++;
	const remaining = new Set([...areas].filter((area) => lastArea.get(area) !== cycle));
	const best = new Map();
	for (const file of files) {
		if (file.blocked || !remaining.has(file.area) || held.has(file.area)) continue;
		const candidate = { ...file, lastCheckedCycle: lastFile.get(file.path) ?? 0 };
		const current = best.get(file.area);
		// Rotate within each package too. Break ties between equally fresh files by risk.
		if (
			!current ||
			candidate.lastCheckedCycle < current.lastCheckedCycle ||
			(candidate.lastCheckedCycle === current.lastCheckedCycle && rank(candidate, current) < 0)
		)
			best.set(file.area, candidate);
	}
	return {
		cycle,
		total: areas.size,
		checked: areas.size - remaining.size,
		reserved: [...remaining].filter((area) => held.has(area)),
		blocked: [...remaining].filter((area) => !held.has(area) && !best.has(area)),
		targets: [...best.values()].sort(rank).slice(0, budget),
	};
}

// One transaction per reservation batch or completion. Do expensive Git and GitHub
// reads before locking, then select against the latest ledger inside the transaction.
function ledger(root, write, now, action) {
	const common = git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir').trimEnd();
	const file = join(common, 'sweep-bugs.sqlite');
	if (!write && !existsSync(file)) return action(null, []);
	const db = new DatabaseSync(file, { readOnly: !write, timeout: 5000 });
	try {
		if (write) {
			// An unknown first reservation must not roll back the ledger schema.
			db.exec(
				'CREATE TABLE IF NOT EXISTS visits (' +
					'cycle INTEGER NOT NULL, area TEXT NOT NULL, path TEXT NOT NULL, head TEXT NOT NULL,' +
					'id TEXT UNIQUE NOT NULL, expires TEXT, checked TEXT, result TEXT, evidence TEXT, issues TEXT,' +
					'PRIMARY KEY(cycle,area)) STRICT'
			);
			db.exec('BEGIN IMMEDIATE');
			db.prepare('DELETE FROM visits WHERE expires <= ?').run(now);
		}
		const rows = db
			.prepare('SELECT * FROM visits WHERE checked IS NOT NULL OR expires > ? ORDER BY cycle, area')
			.all(now);
		const result = action(db, rows);
		if (write) db.exec('COMMIT');
		return result;
	} finally {
		db.close();
	}
}

const string = { type: 'string' };

function reservation(rows, id) {
	const row = rows.find((item) => item.id === id && !item.checked);
	if (!row)
		throw new Error('Reservation unknown, finished or expired. Run check before claiming again.');
	return row;
}

function file(args, root, head, now) {
	const separator = args.indexOf('--');
	if (separator === -1)
		throw new Error('End file options with -- followed by the focused test command.');
	const { values } = parseArgs({
		args: args.slice(0, separator),
		options: {
			id: string,
			title: string,
			summary: string,
			labels: string,
			'test-name': string,
			'test-file': string,
			'expect-output': string,
			submit: { type: 'boolean' },
		},
	});
	const row = ledger(root, false, new Date(now()).toISOString(), (_, rows) =>
		reservation(rows, values.id)
	);
	if (row.head !== head || git(root, 'rev-parse', 'origin/main').trim() !== head)
		throw new Error(
			'The base changed. Record finished work, release remaining IDs, sync main and reclaim before filing.'
		);
	const route = process.env.FACTORY_GATEWAY_ROUTE;
	if (values.submit && ((route && route !== 'session') || detectCellContext({ cwd: root }).isCell))
		throw new Error(
			'Factory agents must use the verified preview with gateway issue-create on an authorized route.'
		);
	if (!values.summary?.trim() || !values['expect-output']?.trim())
		throw new Error(
			'Supply --summary with expected and actual behavior and --expect-output with the failing assertion.'
		);
	const testFile = values['test-file'];
	// Compare Git's spelling, but let the verifier validate the original path through links.
	const gitPath = relative(root, resolve(root, testFile?.trim() ?? ''))
		.split(sep)
		.join('/');
	const { dirty, conflicts } = checkoutStatus((args) => git(root, ...args));
	if (conflicts.length || dirty.some((line) => line.slice(3) !== gitPath))
		throw new Error(
			'Other tracked changes or untracked files could affect the reproduction. Use a clean checkout with only the regression test.'
		);
	const testCommand = args.slice(separator + 1);
	const summary = [
		values.summary.trim(),
		'',
		`Sweep target: \`${row.path}\` at \`${head}\`.`,
		'',
		// The shared issue template joins argv with spaces. Preserve argument boundaries.
		...(testCommand.some((arg) => !/^[\w./:=+-]+$/u.test(arg))
			? ['Exact command arguments', '', '```json', JSON.stringify(testCommand), '```', '']
			: []),
		'## Fix acceptance',
		'',
		'- [ ] Reproduce the named failure on the recorded base with the attached test.',
		'- [ ] Keep the regression in the suite. The same case must execute and pass after the fix with its expectation unchanged.',
		'- [ ] Show the failing and passing runs in the PR and pass the affected suite.',
	].join('\n');
	const options = {
		title: values.title,
		summary,
		labels: values.labels,
		testName: values['test-name'],
		testFile,
		expectOutput: values['expect-output'],
		testCommand,
	};
	// Reuse the repository's test binding, label checks and issue transport. A second
	// independent execution must fail in the same way before a live filing.
	const preview = fileDefect({ ...options, dryRun: true }, { root });
	if (!values.submit) return preview;
	return fileDefect(options, { root });
}

function complete(db, row, options, head, now) {
	if (row.head !== head)
		throw new Error('HEAD changed. Release this reservation and inspect on the new base.');
	const { result, issues = '', evidence } = options;
	if (!['clean', 'filed', 'duplicate', 'unconfirmed'].includes(result) || !evidence?.trim())
		throw new Error(
			'Supply --result clean|filed|duplicate|unconfirmed and --evidence describing the path checked.'
		);
	if (
		['filed', 'duplicate'].includes(result)
			? !/^[1-9]\d*(,[1-9]\d*)*$/u.test(issues)
			: issues !== ''
	)
		throw new Error('Supply --issues 123,456 only for filed or duplicate bugs.');
	db.prepare(
		'UPDATE visits SET checked=?,expires=NULL,result=?,evidence=?,issues=? WHERE id=?'
	).run(now, result, evidence.trim(), issues, row.id);
	return { cycle: row.cycle, area: row.area, path: row.path, result, issues };
}

export function main(
	[command, ...args],
	{ root = process.cwd(), pulls = openPullRequestsByPath, now = Date.now } = {}
) {
	const head = git(root, 'rev-parse', 'HEAD').trim();
	if (command === 'file') return file(args, root, head, now);
	if (command === 'history') {
		parseArgs({ args });
		return ledger(root, false, new Date(now()).toISOString(), (_, rows) => rows);
	}
	if (command === 'record' || command === 'release') {
		const { values } = parseArgs({
			args,
			options:
				command === 'release'
					? { id: string }
					: { id: string, result: string, evidence: string, issues: string },
		});
		const stamp = new Date(now()).toISOString();
		return ledger(root, true, stamp, (db, rows) => {
			const row = reservation(rows, values.id);
			if (command === 'record') return complete(db, row, values, head, stamp);
			db.prepare('DELETE FROM visits WHERE id=?').run(row.id);
			return { released: row.area };
		});
	}
	if (command !== 'check' && command !== 'claim')
		throw new Error('Use check, claim, history, file, record or release. See sweep-bugs/SKILL.md.');
	const { values } = parseArgs({ args, options: { budget: string } });
	const budget = Number(values.budget ?? 3);
	if (!Number.isSafeInteger(budget) || budget < 1)
		throw new Error('Use a positive whole number for --budget.');
	const write = command === 'claim';
	if (write && head !== git(root, 'rev-parse', 'origin/main').trim())
		throw new Error('Start the sweep at the current origin/main.');
	const open = pulls(root);
	if (write && !open.known)
		throw new Error('Open pull requests could not be read. Check GitHub access and retry.');
	const { files, days } = inventory(root, open);
	const time = now();
	return ledger(root, write, new Date(time).toISOString(), (db, rows) => {
		const report = plan(files, rows, budget);
		if (write) {
			const reserve = db.prepare(
				'INSERT INTO visits(cycle,area,path,head,id,expires) VALUES (?,?,?,?,?,?)'
			);
			for (const target of report.targets) {
				target.id = randomUUID();
				target.expires = new Date(time + LEASE_MS).toISOString();
				reserve.run(report.cycle, target.area, target.path, head, target.id, target.expires);
			}
		}
		return { head, days, pullRequestsKnown: open.known, ...report };
	});
}

if (import.meta.main) {
	try {
		const root = git(process.cwd(), 'rev-parse', '--show-toplevel').trimEnd();
		console.log(JSON.stringify(main(process.argv.slice(2), { root }), null, 2));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
