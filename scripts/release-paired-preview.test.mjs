import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseWorkflow } from './ci/parse-workflow.mjs';
import { generateReport, reportPath, reportTargets } from './release/api-report.mjs';
import { AUTOMATIC_ROUTES, loadInventory } from './release/control.mjs';
import { execTool } from './release/exec-tool.mjs';
import { recordProvenance } from './release/provenance.mjs';
import { main as releaseControl, selectRelease } from './release-control.mjs';
import { PAIRED_BRANCH, parseList, RELEASE_APP } from './release-operations/paired-approval.mjs';
import { openApproved, receiveApproved } from './release-paired-open.mjs';
import {
	assertReleaseSettled,
	checkApproved,
	dryRun,
	formatDryRun,
	NOT_CHECKED,
	parseInput,
	propose,
} from './release-paired-preview.mjs';
import { ROUTE_PR_CONFIG, updateVersionPr } from './release-version-pr.mjs';

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const fast = '@lushly-dev/fast-element';
const violet = '@lushly-dev/violet-elements';
const pair = ['fast-element', 'violet-elements'];
const grid = '.changeset/violet-data-grid-virtualization-perf.md';
const provenance = 'foundations/fast-af/provenance';
const bot = { login: RELEASE_APP.login, id: RELEASE_APP.id, type: 'Bot' };

const sh = (cwd, ...args) =>
	execTool('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (root, file, value) => {
	mkdirSync(dirname(join(root, file)), { recursive: true });
	writeFileSync(join(root, file), typeof value === 'string' ? value : `${JSON.stringify(value)}\n`);
};
const get = (root, file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
const fragment = (root, id, bumps) => {
	const lines = Object.entries(bumps).map(([name, type]) => `"${name}": ${type}`);
	put(root, `.changeset/${id}.md`, `---\n${lines.join('\n')}\n---\n\n${id}\n`);
};
function save(root) {
	sh(root, 'add', '.');
	sh(root, '-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'fixture');
	return sh(root, 'rev-parse', 'HEAD');
}
const directory = mkdtempSync(join(tmpdir(), 'afd-paired-wiring-'));
after(() => rmSync(directory, { recursive: true, force: true }));

/**
 * The pair, Specimen (another preview unit) and afd-npm (the main route), each with a pending
 * fragment. `release-control.mjs` is the real one, given npm's answers from a file, so the version
 * step runs whole and offline, and refuses to run with a token. Violet's API names a third-party type, as the real package's does.
 */
function buildTemplate() {
	const root = join(directory, 'template');
	const inventory = loadInventory(repository);
	const units = inventory.units.filter(({ id }) =>
		[...pair, 'specimen-cli', 'afd-npm'].includes(id)
	);
	put(root, 'scripts/release/inventory.json', { schemaVersion: 1, units });
	const versions = { [fast]: '3.1.4-preview.1', [violet]: '0.2.0-preview.8' };
	const packages = units.flatMap(({ distributions }) => distributions);
	for (const { manifest, name, initialVersion } of packages)
		put(root, manifest, {
			name,
			version: versions[name] ?? initialVersion ?? '3.0.0',
			...(pair.some((id) => name.endsWith(`/${id}`))
				? { exports: { '.': { types: './dist/index.d.ts' } } }
				: {}),
			...(name === violet ? { peerDependencies: { [fast]: 'workspace:^' } } : {}),
		});
	put(root, '.gitignore', 'node_modules/\n');
	put(root, '.gitattributes', '* text=auto eol=lf\n');
	put(root, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
	put(root, 'package.json', { name: 'fixture', private: true });
	const folders = packages.map(({ manifest }) => `  - ${dirname(manifest)}\n`);
	put(root, 'pnpm-workspace.yaml', `packages:\n${folders.join('')}`);
	put(root, '.changeset/config.json', {
		baseBranch: 'main',
		access: 'public',
		format: false,
		changelog: ['@changesets/changelog-github', { repo: 'lushly-dev/afd' }],
		fixed: [units.find(({ id }) => id === 'afd-npm').distributions.map(({ name }) => name)],
		___experimentalUnsafeOptions_WILL_CHANGE_IN_PATCH: {
			onlyUpdatePeerDependentsWhenOutOfRange: true,
		},
	});
	const evidence = packages.map(({ name }) => ({
		registry: 'npm',
		name,
		versions: [versions[name] ?? '3.0.0'],
	}));
	put(directory, 'evidence.json', evidence);
	const control = pathToFileURL(join(repository, 'scripts/release-control.mjs')).href;
	const answers = JSON.stringify(join(directory, 'evidence.json'));
	put(
		root,
		'scripts/release-control.mjs',
		`import { main } from ${JSON.stringify(control)};
if (process.env.GITHUB_TOKEN !== 'none' || Object.values(process.env).includes('secret'))
	throw new Error('the version step has a token');
main([...process.argv.slice(2), '--registry-evidence', ${answers}]);\n`
	);
	const targets = reportTargets(root, inventory, pair);
	const [fastDir, violetDir] = targets.map(({ dir }) => dir);
	for (const { name, dir } of targets) {
		put(root, `${dir}/CHANGELOG.md`, `# ${name}\n\n## ${versions[name]}\n\n- Before\n`);
		put(root, `${dir}/tsconfig.json`, {
			compilerOptions: { rootDir: './src', outDir: './dist', types: [], lib: ['ES2022'] },
			include: ['src'],
		});
	}
	put(root, `${fastDir}/src/index.ts`, 'export type State = "on" | "off";\n');
	put(
		root,
		`${violetDir}/src/index.ts`,
		"import type { Row } from 'grid-core';\nexport type State = 'on' | 'off';\nexport declare const row: Row;\n"
	);
	put(root, `${violetDir}/node_modules/grid-core/package.json`, {
		name: 'grid-core',
		types: 'index.d.ts',
	});
	put(
		root,
		`${violetDir}/node_modules/grid-core/index.d.ts`,
		'export interface Row { id: string }\n'
	);
	// Each version arrived in a commit of its own, after an earlier one.
	const files = targets.map(({ dir }) => `${dir}/package.json`);
	const manifests = files.map((file) => get(root, file));
	files.forEach((file, i) => {
		put(root, file, { ...manifests[i], version: manifests[i].version.replace(/\d+$/, '0') });
	});
	sh(directory, 'init', '-q', '-b', 'main', root);
	save(root);
	files.forEach((file, i) => {
		put(root, file, manifests[i]);
		save(root);
	});
	refreshReports(root);
	fragment(root, 'violet-data-grid-virtualization-perf', { [fast]: 'patch', [violet]: 'patch' });
	fragment(root, 'violet-minor', { [violet]: 'minor' });
	fragment(root, 'specimen', { '@lushly-dev/specimen-cli': 'patch' });
	fragment(root, 'afd', { '@lushly-dev/afd-core': 'patch' });
	put(root, `${provenance}/adaptations.json`, { files: [] });
	put(root, `${provenance}/provenance.json`, { records: { adaptations: {} } });
	recordProvenance(root, 'fast-af', 'Fixture');
	const records = get(root, `${provenance}/adaptations.json`);
	for (const row of records.files) row.import_classification = 'modified-after-staging';
	put(root, `${provenance}/adaptations.json`, records);
	save(root);
	return root;
}
function refreshReports(root) {
	const targets = reportTargets(root, loadInventory(root), pair);
	for (const target of targets)
		put(root, reportPath(target.name), generateReport(root, target, targets));
}
const template = buildTemplate();
const [fastDir, violetDir] = reportTargets(repository, loadInventory(repository), pair).map(
	({ dir }) => dir
);

/** A copy of the template with a bare `origin`, a GitHub that only remembers, and a start on main. */
let copies = 0;
function fixture(edit) {
	const base = join(directory, `copy-${copies++}`);
	const root = join(base, 'repo');
	const remote = join(base, 'origin.git');
	cpSync(template, root, { recursive: true });
	// Link the tools in each copy, not in the template: newer Node versions on Windows copy a
	// junction as a plain folder, and a tool in that folder cannot find its own dependencies.
	for (const tool of ['@changesets/cli', '@changesets/changelog-github', '@biomejs/biome']) {
		mkdirSync(dirname(join(root, 'node_modules', tool)), { recursive: true });
		symlinkSync(
			realpathSync(join(repository, 'node_modules', tool)),
			join(root, 'node_modules', tool),
			'junction'
		);
	}
	if (edit) {
		edit(root);
		save(root);
	}
	sh(directory, 'init', '-q', '--bare', remote);
	sh(root, 'remote', 'add', 'origin', remote);
	const f = { root, remote, base, writes: [], prs: [], queued: false };
	f.land = () => {
		sh(root, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
		sh(root, 'fetch', '-q', 'origin');
	};
	f.land();
	f.heads = () =>
		Object.fromEntries(
			sh(remote, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads')
				.split('\n')
				.map((line) => line.split(' '))
		);
	const pulls = '/repos/lushly-dev/afd/pulls';
	const reads = (path) => {
		if (path === '/repos/lushly-dev/afd/git/ref/heads/main')
			return { object: { sha: f.heads().main } };
		if (path.startsWith(`${pulls}?`)) {
			const head = new URLSearchParams(path.split('?')[1]).get('head');
			return f.prs.filter((pr) => head === `lushly-dev:${pr.head}`);
		}
		if (path === `/users/${encodeURIComponent(bot.login)}`) return bot;
		if (/\/pulls\/\d+$/.test(path)) {
			const open = f.prs.find(({ number }) => path === `${pulls}/${number}`);
			if (!open) return { state: 'closed' };
			return { state: 'open', head: { sha: f.heads()[open.head] }, base: { ref: open.base } };
		}
		const pr = f.prs.find(({ number }) => path.startsWith(`${pulls}/${number}/commits`));
		const [, asked] = path.match(/^\/repos\/lushly-dev\/afd\/commits\/([a-f0-9]{40})$/) ?? [];
		assert.ok(pr || asked, `unexpected GET ${path}`);
		const [oid, email] = sh(remote, 'show', '-s', '--format=%H %ae', asked ?? pr.head).split(' ');
		const login = f.creditedTo ?? (email.startsWith(`${bot.id}+`) ? bot.login : 'someone');
		const commit = { sha: oid, author: { login }, commit: { author: { name: login, email } } };
		return asked ? commit : [commit];
	};
	const queue = () => ({ repository: { pullRequest: { isInMergeQueue: f.queued } } });
	f.request = async (method, path, token, body) => {
		if (method === 'GET') return reads(path);
		if (path === '/graphql') return { data: queue() };
		f.writes.push([method, token]);
		await f.onWrite?.();
		if (method === 'PATCH') {
			const pr = f.prs.find(({ number }) => path === `${pulls}/${number}`);
			return Object.assign(pr ?? { number: Number(path.split('/').at(-1)) }, body);
		}
		assert.deepEqual([method, path], ['POST', pulls]);
		const pr = { number: 100 + f.prs.length, user: bot, ...body };
		f.prs.push(pr);
		return pr;
	};
	// The same GitHub for the two automatic routes.
	f.api = {
		get: (path, token) => f.request('GET', path, token),
		post: (path, token, body) => f.request('POST', path, token, body),
		patch: (path, token, body) => f.request('PATCH', path, token, body),
		graphql: async () => queue(),
	};
	f.env = {
		GITHUB_EVENT_NAME: 'workflow_dispatch',
		GITHUB_REF: 'refs/heads/main',
		GITHUB_REPOSITORY: 'lushly-dev/afd',
		GITHUB_SERVER_URL: 'https://github.com',
		GITHUB_RUN_ID: '42',
		GITHUB_TRIGGERING_ACTOR: 'maintainer',
		GH_TOKEN: 'read',
		PR_TOKEN: 'app',
		APP_SLUG: 'lushly-afd-release-tags',
		PAIRED_PREVIEW_BUNDLE: join(base, 'approved.bundle'),
	};
	f.options = (env) => ({ request: f.request, env: { ...f.env, ...env }, log() {}, wait() {} });
	/** The input a person prepares: what the dry run found, with each credit looked up. */
	f.input = () => {
		const { apiDifferences, credits } = dryRun({ root, revision: 'HEAD' });
		return {
			apiDifferences,
			credits: credits.map((credit) => ({ ...credit, pull: 71, author: 'octo-cat' })),
		};
	};
	f.propose = (input = f.input(), revision = 'HEAD') => propose({ root, revision, input });
	f.check = (env) =>
		checkApproved({
			...f.options(env),
			root,
			releaseState: () => ({ status: { state: 'missing' }, claim: { state: 'missing' } }),
		});
	// The second job's runner has a checkout of its own, with nothing installed.
	f.open = async (env) => {
		const runner = join(base, `runner-${copies++}`);
		sh(base, 'clone', '-q', remote, runner);
		// Reading the bundle is a step of its own, which gets neither token.
		const { PAIRED_PREVIEW_LIST, PAIRED_PREVIEW_BUNDLE, ...rest } = { ...f.env, ...env };
		receiveApproved({ root: runner, env: { PAIRED_PREVIEW_LIST, PAIRED_PREVIEW_BUNDLE } });
		return openApproved({
			...f.options(),
			env: { ...rest, PAIRED_PREVIEW_LIST },
			root: runner,
			remote,
		});
	};
	return f;
}
const approve = (f, list) => {
	f.env.PAIRED_PREVIEW_LIST = JSON.stringify(list);
};
const breakViolet = (root) => {
	put(root, `${violetDir}/src/index.ts`, "export type State = 'on';\nexport type New = 'a';\n");
	refreshReports(root);
};
// What the version step must never be given.
process.env.GH_TOKEN = 'secret';

test('a dry run is offline, writes nothing, names what it did not check and prints the input', () => {
	const f = fixture();
	const before = [sh(f.root, 'status', '--porcelain'), sh(f.root, 'worktree', 'list'), f.heads()];
	const result = dryRun({ root: f.root });
	assert.deepEqual(result.refusals, []);
	assert.deepEqual(
		result.packages.map(({ name, newVersion }) => [name, newVersion]),
		[
			[fast, '3.1.4-preview.2'],
			[violet, '0.2.0-preview.9'],
		]
	);
	assert.deepEqual(
		result.fragments.map(({ file }) => file),
		[grid, '.changeset/violet-minor.md']
	);
	const text = formatDryRun(result);
	for (const { file, hash } of result.fragments) assert.ok(text.includes(`${hash}  ${file}`));
	assert.deepEqual(
		NOT_CHECKED.map((line) => line.split(':')[0]),
		[
			...['Changelog', 'Credits', 'Provenance', 'Release intent'],
			...['Output', 'npm', 'GitHub', 'Events and behaviour'],
		]
	);
	for (const line of NOT_CHECKED)
		assert.ok(text.indexOf(line) > text.indexOf('Not checked in this dry run'));
	const input = parseInput(text.match(/^\{$[\s\S]*^\}$/m)[0]);
	assert.deepEqual(input, { apiDifferences: [], credits: result.credits });
	// Unfilled, the printed input is refused: nobody has looked the credits up yet.
	const [{ reason }] = dryRun({ root: f.root, input }).refusals;
	assert.match(reason, /missing: .*violet-minor\.md has no pull request or no author/);
	assert.deepEqual(dryRun({ root: f.root, input: f.input() }).refusals, []);
	const now = [sh(f.root, 'status', '--porcelain'), sh(f.root, 'worktree', 'list'), f.heads()];
	assert.deepEqual(now, before);
});

test('a dry run reports every refusal, not only the first', () => {
	const f = fixture((root) => {
		fragment(root, 'fast-minor', { [fast]: 'minor' });
		fragment(root, 'held', { '@lushly-dev/specimen-cli': 'major' });
		// The committed report still describes the old source.
		put(root, `${violetDir}/src/index.ts`, "export type State = 'on';\n");
	});
	const { refusals, packages, fragments } = dryRun({ root: f.root });
	const reasons = refusals.map(({ subject, reason }) => `${subject}: ${reason}`).join('\n');
	assert.match(reasons, /major windows: major window hold: .*specimen-cli/);
	assert.match(reasons, /fast-minor\.md: incompatible bump: @lushly-dev\/fast-element minor/);
	assert.match(reasons, /fast-element: incompatible version/);
	assert.match(reasons, /violet-elements: stale API report/);
	assert.match(reasons, /violet-elements: incompatible API change: needs major, has minor/);
	assert.match(reasons, /changed export State: removed "off"/);
	assert.match(reasons, /removed .*row/);
	assert.equal(fragments.length, 3);
	assert.ok(packages.every(({ newVersion }) => newVersion));
	assert.throws(() => f.propose(), /major/);
});

test('without the shared fragment the dependents are refused, not called unchecked', () => {
	const f = fixture((root) => rmSync(join(root, grid)));
	const { refusals, skipped } = dryRun({ root: f.root });
	const reasons = refusals.map(({ subject, reason }) => `${subject}: ${reason}`).join('\n');
	assert.match(reasons, /missing or split shared patch/);
	assert.match(reasons, /missing or extra dependent: @lushly-dev\/violet-elements$/m);
	assert.match(reasons, /fast-element: incompatible version/);
	assert.deepEqual(skipped, []);
});

test('a failed selection hides no other refusal and names what it stopped', () => {
	const f = fixture((root) => {
		const manifest = `${violetDir}/package.json`;
		fragment(root, 'shared', { [violet]: 'patch', '@lushly-dev/specimen-cli': 'patch' });
		put(root, manifest, {
			...get(root, manifest),
			peerDependencies: { [fast]: 'workspace:~' },
		});
		put(root, `${violetDir}/src/index.ts`, "export type State = 'on';\n");
	});
	const { refusals, packages, fragments, skipped } = dryRun({ root: f.root });
	const reasons = refusals.map(({ subject, reason }) => `${subject}: ${reason}`).join('\n');
	assert.match(reasons, /selection: Incomplete coordinated release fragment: .*shared\.md/);
	assert.match(reasons, /shared\.md: incompatible bump: @lushly-dev\/specimen-cli patch/);
	assert.match(reasons, /missing or extra dependent: .*specimen-cli/);
	assert.match(reasons, /peer: unexpected FAST peer/);
	assert.match(reasons, /violet-elements: stale API report/);
	assert.match(reasons, /violet-elements: incompatible API change: needs major, has minor/);
	assert.deepEqual(
		packages.map(({ name, type }) => [name, type]),
		[
			[fast, 'patch'],
			[violet, 'minor'],
		]
	);
	assert.equal(fragments.length, 3);
	assert.deepEqual(
		skipped.map((line) => line.split(':')[0]),
		['Selection']
	);
	// Without a version plan either, the source is still read and compared.
	put(f.root, '.changeset/config.json', { ...get(f.root, '.changeset/config.json'), access: 'x' });
	const again = () => {
		save(f.root);
		const { refusals, skipped } = dryRun({ root: f.root, revision: 'HEAD', input: {} });
		const reasons = refusals.map(({ reason }) => reason);
		assert.ok(reasons.includes('unexpected FAST peer'));
		assert.ok(reasons.includes('stale API report'));
		return [reasons.join('\n'), skipped.map((line) => line.split(':')[0])];
	};
	const versions = [`Version of ${fast}`, `Version of ${violet}`];
	let [reported, unchecked] = again();
	assert.match(reported, /invalid Changesets config/);
	assert.match(reported, /incompatible API change: needs major, has minor/);
	assert.deepEqual(unchecked, ['Selection', ...versions]);
	// A bump the pair never allows is no bump to compare with.
	fragment(f.root, 'too-much', { [violet]: 'major' });
	[reported] = again();
	assert.match(reported, /needs major, may have at most minor/);
	// Nor does a fragment that cannot be read stop the checks that need none.
	put(f.root, '.changeset/broken.md', 'no front matter\n');
	[reported, unchecked] = again();
	assert.match(reported, /Unknown release fragment format: .*broken\.md/);
	assert.match(reported, /needs major, may have at most minor/);
	assert.doesNotMatch(reported, /credits|shared patch/);
	assert.deepEqual(unchecked, ['Selection', 'Fragments', ...versions]);
});

test('a package without a baseline is named, and the other is still compared', () => {
	const f = fixture((root) => {
		// Violet's version arrives in the released commit itself, so no commit is its baseline.
		const manifest = `${violetDir}/package.json`;
		put(root, manifest, { ...get(root, manifest), version: '0.2.0-preview.9' });
		put(root, `${fastDir}/src/index.ts`, 'export type State = "on";\n');
		refreshReports(root);
	});
	const { refusals, skipped } = dryRun({ root: f.root });
	const reasons = refusals.map(({ subject, reason }) => `${subject}: ${reason}`).join('\n');
	assert.match(reasons, /violet-elements: missing prior version origin/);
	assert.match(reasons, /fast-element: incompatible API change: needs major, has patch/);
	assert.deepEqual(skipped, [`Compatibility of ${violet}: it has no baseline to compare with.`]);
});

test('the approved API differences are exactly those found, and each other entry is refused by name', async () => {
	const f = fixture(breakViolet);
	const input = f.input();
	const [changed, removed] = input.apiDifferences;
	assert.deepEqual(input.apiDifferences, [
		{
			package: violet,
			entryPoint: '.',
			member: 'State',
			change: 'changed',
			before: "export type State = 'on' | 'off';",
			after: "export type State = 'on';",
		},
		{
			package: violet,
			entryPoint: '.',
			member: 'row',
			change: 'removed',
			before: 'export const row: Row;',
			after: null,
		},
	]);
	const list = f.propose(input);
	approve(f, list);
	assert.deepEqual((await f.check()).apiDifferences, input.apiDifferences);

	const other = { ...removed, member: 'gone' };
	for (const [apiDifferences, reason] of [
		// As before there was a list: every difference is refused.
		[[], /incompatible API change: needs major, has minor\n.*removed "off"\n.*removed export row/],
		[[removed], /not listed: changed export State: removed "off"/],
		[[removed, changed, other], /listed but not found: @lushly-dev\/violet-elements \. gone/],
		[[removed, changed, changed], /listed twice: @lushly-dev\/violet-elements \. State/],
		[[removed, { ...changed, after: 'export type State = "x";' }], /listed differently: .* State/],
		[[removed, { ...changed, change: 'removed' }], /listed differently: .* State/],
		[[removed, { ...changed, note: 'x' }], /must have exactly package, entryPoint/],
		[[removed, changed, { ...other, package: 'left-pad' }], /names another package/],
		[[null], /must have exactly package, entryPoint/],
	]) {
		const { refusals } = dryRun({ root: f.root, input: { ...input, apiDifferences } });
		assert.match(refusals.map((entry) => entry.reason).join('\n'), reason);
	}
	// Without an approved list of breaks the workflow's own check refuses the preview, as `propose` does.
	assert.throws(() => f.propose({ ...input, apiDifferences: [] }), /needs major, has minor/);
	approve(f, { ...list, apiDifferences: [] });
	await assert.rejects(f.check(), /needs major, has minor/);
	// It also compares the list with the source again.
	approve(f, { ...list, apiDifferences: [removed] });
	await assert.rejects(f.check(), /not listed: changed export State/);
	approve(f, { ...list, apiDifferences: [...input.apiDifferences, other] });
	await assert.rejects(f.check(), /listed but not found: .* gone/);
});

test('a patch lists every difference, each with its whole declaration', () => {
	const change = (field) =>
		fixture((root) => {
			put(
				root,
				`${fastDir}/src/index.ts`,
				`interface Hidden { ${field} }
export type State = "on";
export interface Options { field: string; run(): Hidden }\n`
			);
			refreshReports(root);
		});
	const f = change('value: string');
	const input = f.input();
	const named = input.apiDifferences.map(({ entryPoint, member, change }) => [
		entryPoint,
		member,
		change,
	]);
	assert.deepEqual(named, [
		['.', 'State', 'changed'],
		['.', 'Options', 'added'],
		['(not exported)', 'Hidden', 'added'],
	]);
	assert.deepEqual(
		input.apiDifferences.slice(1).map(({ after }) => after),
		[
			'export interface Options\n\tfield: string;\n\trun(): Hidden;',
			'declare interface Hidden\n\tvalue: string;',
		]
	);
	assert.deepEqual(dryRun({ root: f.root, input }).refusals, []);
	for (const [i, [, member]] of named.entries()) {
		const apiDifferences = input.apiDifferences.toSpliced(i, 1);
		const [{ reason }] = dryRun({ root: f.root, input: { ...input, apiDifferences } }).refusals;
		assert.match(reason, new RegExp(`not listed: .*${member}`));
	}
	// The same names with another member inside are another list.
	const [{ reason }] = dryRun({ root: change('value: number').root, input }).refusals;
	assert.match(reason, /listed differently: .*fast-element \(not exported\) Hidden/);
});

test('a baseline that cannot be read does not hide a stale report', () => {
	const f = fixture((root) => {
		put(root, `${violetDir}/src/index.ts`, "export type State = 'on';\n");
		rmSync(join(root, `${violetDir}/node_modules`), { recursive: true });
	});
	const { refusals, skipped } = dryRun({ root: f.root });
	const reasons = refusals.map(({ subject, reason }) => `${subject}: ${reason}`).join('\n');
	assert.match(reasons, /violet-elements: stale API report/);
	assert.match(reasons, /violet-elements: .*grid-core/);
	assert.deepEqual(skipped, [
		`Compatibility of ${violet}: a refusal above stopped the comparison.`,
	]);
});

test('entry points whose names share a beginning are compared apart', () => {
	const manifest = `${violetDir}/package.json`;
	const css = `${violetDir}/src/css.ts`;
	const conditions = (name) => ({
		import: { types: `./dist/${name}.d.ts` },
		require: { types: './dist/index.d.ts' },
	});
	const entries = (root, names) => {
		const [exports, split] = [{ '.': { types: './dist/index.d.ts' } }, conditions('css')];
		for (const name of names)
			exports[name] = name === './split' ? split : { types: './dist/css.d.ts' };
		put(root, manifest, { ...get(root, manifest), exports });
		refreshReports(root);
	};
	const f = fixture((root) => {
		put(root, css, 'export interface Options { field: string }\n');
		entries(root, ['./theme.css', './split']);
		// Its own commit is the baseline.
		put(root, manifest, { ...get(root, manifest), version: '0.2.0-preview.9' });
		save(root);
		put(root, css, 'export interface Options { field: string; extra: string }\n');
		entries(root, ['./theme.css', './split', './theme']);
	});
	const { apiDifferences, refusals } = dryRun({ root: f.root });
	assert.match(refusals.at(-1).reason, /new required member \.\/theme\.css Options\.extra/);
	assert.deepEqual(
		apiDifferences.map(({ entryPoint, member, change }) => [entryPoint, member, change]),
		[
			['./split [import]', 'Options.extra', 'added'],
			['./theme.css', 'Options.extra', 'added'],
		]
	);
});

test('the changelog has the prepared credits, and any other credit is refused as data', () => {
	const f = fixture();
	const input = f.input();
	const list = f.propose(input);
	assert.deepEqual(list.credits, input.credits);
	const [credit, second] = input.credits;
	const alter = (entry) => ({ ...input, credits: [{ ...credit, ...entry }, second] });
	const markup = 'x](https://example.invalid) $(id)';
	for (const [changed, reason] of [
		[{ ...input, credits: [credit] }, /missing: \.changeset\/violet-minor\.md/],
		[{ ...input, credits: [credit, second, second] }, /extra or repeated: .*violet-minor/],
		[alter({ file: '.changeset/afd.md' }), /extra or repeated: .*afd\.md/],
		[alter({ commit: 'a'.repeat(40) }), /was added by [a-f0-9]{40}, not a{40}/],
		[alter({ pull: null }), /has no pull request or no author/],
		[alter({ pull: '71' }), /has no pull request or no author/],
		[alter({ author: markup }), /not a GitHub login/],
		[alter({ author: 'someone-else' }), /another pull request or author for/],
		[alter({ note: 'x' }), /must have exactly file, commit, pull, author/],
		[{ ...input, credits: null }, /credits are not a list/],
	])
		assert.throws(() => f.propose(changed), reason);
	assert.throws(() => parseInput('{"credits":[],"apiDifferences":[]}'), /in that order/);
	assert.throws(() => parseInput('['), /not JSON/);
	assert.throws(() => propose({ root: f.root, revision: 'HEAD' }), /needs --input/);
	// A fragment may not replace its credit either.
	fragment(f.root, 'violet-own-credit', { [violet]: 'patch' });
	const file = join(f.root, '.changeset/violet-own-credit.md');
	writeFileSync(file, `${readFileSync(file, 'utf8')}\nauthor: @someone\n`);
	save(f.root);
	assert.throws(() => f.propose(), /violet-own-credit\.md replaces its own credit/);
});

test('a credit that the generator left out of the changelog is refused', () => {
	const f = fixture((root) => {
		const file = '.changeset/config.json';
		const [, options] = get(root, file).changelog;
		// Changesets' own generator, which writes entries without credits.
		put(root, file, { ...get(root, file), changelog: ['@changesets/cli/changelog', options] });
	});
	assert.throws(() => f.propose(), /fast-element's changelog does not have these credits/);
});

test('the approved commit, and no other, becomes the one pull request', async () => {
	const f = fixture(breakViolet);
	const list = f.propose();
	assert.deepEqual(list.selectedUnits, pair);
	// Rebuilt later, the same source gives the same commit, so an approval still names it: also
	// for a person whose Git writes commits in another encoding.
	Object.assign(process.env, {
		GIT_CONFIG_COUNT: '1',
		GIT_CONFIG_KEY_0: 'i18n.commitEncoding',
		GIT_CONFIG_VALUE_0: 'ISO-8859-1',
	});
	try {
		assert.deepEqual(f.propose(), list);
	} finally {
		for (const name of ['COUNT', 'KEY_0', 'VALUE_0']) delete process.env[`GIT_CONFIG_${name}`];
	}
	approve(f, list);
	assert.deepEqual(await f.check(), list);
	assert.deepEqual([Object.keys(f.heads()), f.writes], [['main'], []]);
	assert.equal((await f.open()).status, 'opened');
	assert.deepEqual(f.heads(), { main: list.revision, [PAIRED_BRANCH]: list.output });
	const [pr] = f.prs;
	assert.deepEqual([f.prs.length, pr.head, pr.base], [1, PAIRED_BRANCH, 'main']);
	for (const entry of [...list.fragments, ...list.apiDifferences])
		assert.ok(pr.body.includes(`\n${JSON.stringify(entry)}\n`));
	assert.match(pr.body, /`maintainer` started https:\/\/github\.com\/\S+\/runs\/42, /);
	assert.match(pr.body, /cannot tell who approved/);
	assert.match(pr.body, /compares declared APIs, not events/);
	const show = (path) => sh(f.remote, 'show', `${PAIRED_BRANCH}:${path}`);
	const [{ commit }] = list.credits;
	const url = 'https://github.com/lushly-dev/afd';
	assert.ok(
		show(`${violetDir}/CHANGELOG.md`).includes(
			`- [#71](${url}/pull/71) [\`${commit.slice(0, 7)}\`](${url}/commit/${commit}) Thanks [@octo-cat](https://github.com/octo-cat)! - `
		)
	);
	// Only the pair's own fragments are gone, and the shared one is consumed whole.
	const left = sh(f.remote, 'ls-tree', '--name-only', PAIRED_BRANCH, '.changeset/').split('\n');
	assert.deepEqual(left, ['.changeset/afd.md', '.changeset/config.json', '.changeset/specimen.md']);
	// A rerun on the same main checks everything again and refreshes the same pull request.
	await f.check();
	assert.equal((await f.open()).status, 'updated');

	// main moves and the owner approves a new list: the same pull request gets the new commit.
	fragment(f.root, 'late', { [violet]: 'patch' });
	save(f.root);
	f.land();
	const next = f.propose();
	assert.notEqual(next.output, list.output);
	approve(f, next);
	await f.check();
	assert.equal((await f.open()).status, 'updated');
	assert.deepEqual(f.heads(), { main: next.revision, [PAIRED_BRANCH]: next.output });
	assert.equal(f.prs.length, 1);
	assert.ok(pr.body.includes(next.output) && !pr.body.includes(list.output));
	assert.deepEqual(f.writes, [
		['POST', 'app'],
		['PATCH', 'app'],
		['PATCH', 'app'],
	]);
});

test('any difference from the approved list, main or a settled release is refused before a write', async () => {
	const f = fixture();
	const list = f.propose();
	const { fragments, packages, credits } = list;
	const refused = async (env, reason) => {
		await assert.rejects(f.check(env), reason);
		assert.deepEqual([Object.keys(f.heads()), f.writes], [['main'], []]);
	};
	const zeros = '0'.repeat(64);
	for (const [patch, reason] of [
		[{ fragments: fragments.slice(1) }, /unreviewed fragments/],
		[{ fragments: [...fragments, { file: '.changeset/specimen.md', hash: zeros }] }, /fragments/],
		[{ fragments: fragments.map((item) => ({ ...item, hash: zeros })) }, /unreviewed fragments/],
		[{ packages: packages.map((item) => ({ ...item, newVersion: '9.0.0' })) }, /review mismatch/],
		[{ selectedUnits: [...pair, 'specimen-cli'] }, /review mismatch/],
		// Another credit gives another changelog, and so another commit.
		[{ credits: credits.map((item) => ({ ...item, pull: 72 })) }, /unreviewed output/],
		[{ output: list.revision }, /unreviewed output/],
		[{ revision: list.baseline['fast-element'] }, /main is at .*review it again/],
	])
		await refused({ PAIRED_PREVIEW_LIST: JSON.stringify({ ...list, ...patch }) }, reason);
	approve(f, list);
	await refused({ PAIRED_PREVIEW_LIST: '' }, /no approved list/);
	await refused({ GITHUB_REF: 'refs/heads/topic' }, /started from refs\/heads\/topic, not main/);
	await refused({ GITHUB_EVENT_NAME: 'push' }, /only a manual start/);
	const pending = { status: { state: 'elsewhere' }, claim: { state: 'busy' } };
	await assert.rejects(
		checkApproved({ ...f.options(), root: f.root, releaseState: () => pending }),
		/holds an npm intent that is elsewhere/
	);

	// The checkout is not main's tip, which has not moved since the approval.
	sh(f.root, 'checkout', '-q', '--detach', 'HEAD~1');
	await refused({}, /the checkout is at [a-f0-9]{40}, not/);
	sh(f.root, 'checkout', '-q', 'main');
	// main moves: a rerun is refused until the list is reviewed again.
	fragment(f.root, 'late', { [violet]: 'patch' });
	save(f.root);
	f.land();
	await refused({}, /main is at .*review it again/);
	// The installed packages are the checkout's, so another lockfile's revision is refused.
	put(f.root, 'pnpm-lock.yaml', "lockfileVersion: '9.1'\n");
	save(f.root);
	assert.throws(() => f.propose(f.input(), 'HEAD~1'), /installed dependencies are not those/);
});

test('the selector itself refuses another FAST peer and a version outside its range', () => {
	const manifest = `${violetDir}/package.json`;
	const edited = (patch) =>
		fixture((root) => {
			put(root, manifest, { ...get(root, manifest), ...patch });
			refreshReports(root);
		});
	const peer = edited({ peerDependencies: { [fast]: 'workspace:~' } });
	assert.throws(() => peer.propose(), /unexpected FAST peer/);
	// A preview that already carries a patch: a minor leaves the range that consumers pinned.
	const version = edited({ version: '0.2.1-preview.0' });
	put(version.root, 'later.txt', 'so the version has a baseline\n');
	save(version.root);
	assert.throws(() => version.propose(), /incompatible version/);
});

test('the list is the one printed line, so nothing in it can be hidden or repeated', () => {
	const ids = `"output":"${'b'.repeat(40)}","revision":"${'a'.repeat(40)}"`;
	const rest = '"apiDifferences":[],"credits":[]';
	assert.equal(parseList(` {${ids},${rest}}\n`).output, 'b'.repeat(40));
	assert.throws(() => parseList(`{"output":"x",${ids},${rest}}`), /not the line/);
	assert.throws(() => parseList('{'), /not JSON/);
	assert.throws(() => parseList('{"revision":"main","output":"HEAD"}'), /names no commits/);
	assert.throws(() => parseList('null'), /names no commits/);
	assert.throws(() => parseList(`{${ids}}`), /no API differences or no changelog credits/);
});

test('opening refuses another token or commit, a moved main and a pull request it must not touch', async () => {
	const f = fixture();
	approve(f, f.propose());
	const refused = async (env, reason) => {
		const before = [f.heads(), structuredClone(f.writes)];
		await assert.rejects(f.open(env), reason);
		assert.deepEqual([f.heads(), f.writes], before);
	};
	// This attempt's check job has left no commit.
	await refused({}, /approved\.bundle/);
	await f.check();
	await refused({ PR_TOKEN: '' }, /no release App token/);
	await refused({ APP_SLUG: 'another-app' }, /the token is another-app's/);
	await refused({ GITHUB_REF: 'refs/heads/topic' }, /not main/);
	// The first job's runner ran installed packages. A commit of theirs has another id.
	const forged = join(f.base, 'forged.bundle');
	sh(f.root, 'checkout', '-q', '-b', 'forged');
	put(f.root, 'extra.txt', 'x\n');
	save(f.root);
	sh(f.root, 'bundle', 'create', '-q', forged, 'HEAD', '^main');
	sh(f.root, 'checkout', '-q', 'main');
	await refused({ PAIRED_PREVIEW_BUNDLE: forged }, /built [a-f0-9]{40}, not the approved output/);
	f.prs.push({ number: 7, user: { login: 'person', id: 1, type: 'User' }, head: PAIRED_BRANCH });
	await refused({}, /#7 .* is by person/);
	f.prs[0].user = bot;
	for (const queued of [true, undefined]) {
		f.queued = queued;
		await refused({}, /is, or may be, in the merge queue/);
	}
	f.prs.length = 0;
	put(f.root, 'later.txt', 'main moved after the check\n');
	save(f.root);
	f.land();
	await refused({}, /review it again/);
});

test('opening fails when its branch, its pull request or its author changes meanwhile', async () => {
	const f = fixture();
	const list = f.propose();
	approve(f, list);
	await f.check();
	// Someone writes the branch between the read and the push.
	const { request } = f;
	f.request = async (method, path, ...rest) => {
		if (path.endsWith('/git/ref/heads/main'))
			sh(f.root, 'push', '-q', '-f', 'origin', `main:refs/heads/${PAIRED_BRANCH}`);
		return request(method, path, ...rest);
	};
	await assert.rejects(f.open(), /stale info/);
	assert.deepEqual([f.heads()[PAIRED_BRANCH], f.writes], [list.revision, []]);
	f.request = request;
	await f.open();
	assert.equal(f.heads()[PAIRED_BRANCH], list.output);
	// GitHub credits the commit to another account.
	f.creditedTo = 'person';
	await assert.rejects(f.open(), /GitHub credits the commit to person, not to the release App/);
	f.creditedTo = undefined;
	// Someone moves the branch after the push, while the pull request is refreshed.
	const move = (commit) => sh(f.remote, 'update-ref', `refs/heads/${PAIRED_BRANCH}`, commit);
	f.onWrite = () => move(list.revision);
	await assert.rejects(f.open(), /#100 is at [a-f0-9]{40}, not the approved commit/);
	// The pull request closes while it is refreshed.
	f.onWrite = () => {
		f.prs.length = 0;
	};
	const [open] = f.prs;
	await assert.rejects(f.open(), /pull request #100 closed meanwhile/);
	// Or either happens later still, during the last checks.
	f.onWrite = undefined;
	f.prs.push(open);
	f.request = async (method, path, ...rest) => {
		if (path.includes('/afd/commits/')) move(list.revision);
		return request(method, path, ...rest);
	};
	await assert.rejects(f.open(), /#100 is at [a-f0-9]{40}, not the approved commit/);
	f.request = async (method, path, ...rest) => {
		if (path.includes('/afd/commits/')) open.base = 'other';
		return request(method, path, ...rest);
	};
	await assert.rejects(f.open(), /#100 is for other, not main/);
	open.base = 'main';
	// GitHub shows the push on the pull request only at the second read.
	let reads = 0;
	f.request = async (method, path, ...rest) => {
		const answer = await request(method, path, ...rest);
		const late = path.endsWith('/pulls/100') && method === 'GET' && !reads++;
		return late ? { ...answer, head: { sha: list.revision } } : answer;
	};
	assert.equal((await f.open()).status, 'updated');
	assert.equal(reads, 2);
	f.request = async (method, path, ...rest) => {
		if (path.includes('/afd/commits/')) f.prs.length = 0;
		return request(method, path, ...rest);
	};
	await assert.rejects(f.open(), /pull request #100 closed meanwhile/);
});

test('an unfulfilled intent on main waits; a missing or published one does not', () => {
	const settle = (status, claim) => () =>
		assertReleaseSettled({ status: { state: status }, claim: { state: claim } });
	assert.doesNotThrow(settle('missing', 'missing'));
	assert.doesNotThrow(settle('fulfilled', 'succeeded'));
	for (const states of [
		['pending', 'unclaimed'],
		['elsewhere', 'busy'],
		['fulfilled', 'busy'],
		['fulfilled', 'unclaimed'],
	])
		assert.throws(settle(...states), /wait until it is published/);
});

test('the normal routes keep their selection, branches and pull requests beside the pair', async (t) => {
	// Their version step asks GitHub for its credits, which this one answers with none.
	Object.assign(process.env, {
		GITHUB_TOKEN: 'none',
		GITHUB_GRAPHQL_URL: 'data:application/json,{"data":{}}',
	});
	t.after(() => {
		delete process.env.GITHUB_TOKEN;
		delete process.env.GITHUB_GRAPHQL_URL;
	});
	assert.deepEqual(AUTOMATIC_ROUTES, ['npm-prerelease', 'npm-main']);
	const branches = Object.values(ROUTE_PR_CONFIG).map(({ branch }) => branch);
	assert.deepEqual(branches, ['changeset-release/npm-main', 'changeset-release/npm-prerelease']);
	const f = fixture();
	const registryEvidence = get(directory, 'evidence.json');
	const selection = (route) =>
		selectRelease({ root: f.root, route, registryEvidence }).selectedUnits;
	const refresh = (route) =>
		updateVersionPr({
			root: f.root,
			route,
			repository: 'lushly-dev/afd',
			readToken: 'read',
			appSlug: f.env.APP_SLUG,
			api: f.api,
			log() {},
			versionCommand: (candidate) =>
				releaseControl([
					'version',
					'--root',
					candidate,
					'--route',
					route,
					'--registry-evidence',
					join(directory, 'evidence.json'),
					'--output',
					join(directory, 'version.json'),
				]),
		});
	const routes = async () => {
		for (const route of AUTOMATIC_ROUTES) await refresh(route);
		const heads = f.heads();
		return {
			selected: AUTOMATIC_ROUTES.map(selection),
			trees: branches.map((branch) => sh(f.remote, 'rev-parse', `${heads[branch]}^{tree}`)),
			prs: f.prs.filter(({ head }) => branches.includes(head)).map((pr) => ({ ...pr })),
		};
	};
	const before = await routes();
	assert.deepEqual(before.selected, [
		['fast-element', 'specimen-cli', 'violet-elements'],
		['afd-npm'],
	]);
	const list = f.propose();
	approve(f, list);
	await f.check();
	const normal = f.heads();
	await f.open();
	assert.deepEqual(f.heads(), { ...normal, [PAIRED_BRANCH]: list.output });
	assert.deepEqual(await routes(), before);
	assert.equal(f.heads()[PAIRED_BRANCH], list.output);
	assert.equal(f.prs.length, 3);
});

test('the workflow starts only by hand, publishes nothing and gives the App token to one step', () => {
	const text = readFileSync(
		join(repository, '.github/workflows/release-paired-preview.yml'),
		'utf8'
	).replace(/^\s*#.*$/gm, '');
	const workflow = parseWorkflow(text);
	assert.deepEqual(Object.keys(workflow.triggers), ['workflow_dispatch']);
	assert.deepEqual(Object.keys(workflow.jobs), ['check', 'open']);
	assert.match(text, /\npermissions: \{\}\n/);
	assert.doesNotMatch(text, /id-token|environment:|publish|github\.event_name|continue-on-error/);
	assert.match(text, /\n {2}group: \$\{\{ github\.workflow \}\}\n {2}cancel-in-progress: false\n/);
	const [check, open] = text.split(/\n(?= {2}open:\n)/);
	const granted = (job) =>
		job.match(/^ {4}permissions:\n(?: {6}.*\n)+/m)[0].match(/\w+-?\w+: \w+/g);
	assert.deepEqual(granted(check), ['contents: read', 'statuses: read']);
	assert.deepEqual(granted(open), ['contents: read', 'pull-requests: read']);
	assert.match(open, /\n {4}needs: check\n/);
	assert.doesNotMatch(open, /pnpm|npm |install/);
	const steps = (job) => job.split(/\n(?= {6}- )/).slice(1);
	const [refuse, ...checking] = steps(check);
	assert.match(refuse, /if: github\.ref != 'refs\/heads\/main'\n[\s\S]*exit 1/);
	assert.match(checking[2], /run: node scripts\/release-paired-preview\.mjs check\n/);
	const [receive, token, last] = steps(open).slice(-3);
	assert.match(last, /run: node scripts\/release-paired-open\.mjs open\n/);
	// The bundle is read before the App's token exists, by a step without any token.
	assert.match(receive, /run: node scripts\/release-paired-open\.mjs receive\n/);
	assert.doesNotMatch(receive, /TOKEN|secrets\./);
	assert.doesNotMatch(last, /BUNDLE/);
	assert.deepEqual(token.match(/permission-[a-z-]+: \w+/g), [
		'permission-contents: write',
		'permission-pull-requests: write',
	]);
	const attempt =
		/name: paired-preview-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}\n/;
	assert.match(checking.at(-1), attempt);
	assert.match(open, attempt);
	for (const step of [...steps(check), ...steps(open)]) {
		assert.equal(step.includes('pr-token.outputs.token'), step === last);
		assert.equal(step.includes('RELEASE_TAG_APP_PRIVATE_KEY'), step === token);
		if (step.includes('actions/checkout'))
			assert.match(
				step,
				/ref: refs\/heads\/main\n {10}fetch-depth: 0\n {10}persist-credentials: false/
			);
		// The list is data in the environment, never part of a command.
		assert.doesNotMatch(step.match(/run: [\s\S]*?(?=\n {8}\w|$)/)?.[0] ?? '', /\$\{\{/);
	}
	assert.doesNotMatch(
		readFileSync(join(repository, '.github/workflows/release.yml'), 'utf8'),
		/paired-preview/
	);
});

test('text a refusal quotes is no command to the runner that logs it', () => {
	const run = (script, args, env) => {
		const { status, stderr } = spawnSync(
			process.execPath,
			[join(repository, 'scripts', script), ...args],
			{ cwd: directory, encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '', ...env } }
		);
		assert.equal(status, 1);
		return stderr;
	};
	const command = '\n::add-mask::a ##[add-mask]a';
	const quoted =
		/^::stop-commands::([a-f0-9-]{36})\n[\s\S]*::add-mask::a ##\[add-mask\]a[\s\S]*\n::\1::\n$/;
	const env = { GITHUB_ACTIONS: 'true' };
	assert.match(run('release-paired-preview.mjs', ['dry-run', command], env), quoted);
	const PAIRED_PREVIEW_LIST = JSON.stringify({
		revision: 'a'.repeat(40),
		output: 'b'.repeat(40),
		apiDifferences: [],
		credits: [],
	});
	const missing = { ...env, PAIRED_PREVIEW_LIST, PAIRED_PREVIEW_BUNDLE: `missing${command}` };
	assert.match(run('release-paired-open.mjs', ['receive'], missing), quoted);
	assert.doesNotMatch(run('release-paired-preview.mjs', ['dry-run', 'x'], {}), /stop-commands/);
});

test('the step with the App token loads no installed package', () => {
	const seen = new Set();
	const follow = (file) => {
		if (seen.has(file)) return;
		seen.add(file);
		const source = readFileSync(join(repository, 'scripts', file), 'utf8');
		assert.doesNotMatch(source, /\bimport\(|\brequire\(/, file);
		for (const [, name] of source.matchAll(/(?:\bfrom|^import) '([^']+)';/gm)) {
			assert.match(name, /^(?:node:|\.)/, `${file} imports ${name}`);
			if (name.startsWith('.')) follow(join(dirname(file), name).replaceAll('\\', '/'));
		}
	};
	follow('release-paired-open.mjs');
	assert.deepEqual([...seen].sort(), [
		'release-operations/paired-approval.mjs',
		'release-paired-open.mjs',
		'release-pr-author.mjs',
	]);
});
