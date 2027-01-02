import assert from 'node:assert/strict';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadInventory } from './release/control.mjs';
import { execTool } from './release/exec-tool.mjs';
import { saveIntent, selectRelease, versionSelected } from './release-control.mjs';
import {
	buildPrBody,
	cliOptions,
	githubApi,
	pushCredentials,
	ROUTE_PR_CONFIG,
	routeConfig,
	updateVersionPr,
} from './release-version-pr.mjs';

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const { packageManager: repoPackageManager } = JSON.parse(
	readFileSync(join(repository, 'package.json'), 'utf8')
);
const changesets = join(repository, 'node_modules/@changesets/cli/bin.js');

const shell = (cwd, command, args) =>
	execTool(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const write = (root, file, contents) => {
	mkdirSync(dirname(join(root, file)), { recursive: true });
	writeFileSync(
		join(root, file),
		typeof contents === 'string' ? contents : `${JSON.stringify(contents, null, 2)}\n`
	);
};

function commit(root, message = 'fixture') {
	shell(root, 'git', ['add', '.']);
	shell(root, 'git', [
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=fixture@example.invalid',
		'commit',
		'--allow-empty',
		'-m',
		message,
	]);
}

function fixture(t) {
	const base = mkdtempSync(join(tmpdir(), 'afd-version-pr-test-'));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const remote = join(base, 'origin.git');
	const root = join(base, 'repo');
	shell(base, 'git', ['init', '--bare', remote]);

	const unit = (id, route, version) => ({
		id,
		family: 'fixture',
		protocol: 'npm-changesets',
		sourceRevision: 'fixture',
		authority: 'fixture',
		state: 'admitted',
		routes: [route],
		...(route === 'npm-prerelease' ? { distTag: 'preview' } : {}),
		gates: ['fixture'],
		fixed: false,
		distributions: [
			{
				name: `@fixture/${id}`,
				registry: 'npm',
				manifest: `packages/${id}/package.json`,
				format: 'npm',
				initialVersion: version,
			},
		],
	});

	write(root, 'packages/m/package.json', {
		name: '@fixture/m',
		version: '1.0.0',
		files: ['index.js'],
	});
	write(root, 'packages/m/index.js', 'export const m = 1;\n');
	// Cross-route dependency: preview package depends on a published npm-main package.
	write(root, 'packages/p/package.json', {
		name: '@fixture/p',
		version: '2.0.0-preview',
		files: ['index.js'],
		dependencies: { '@fixture/m': '^1.0.0' },
	});
	write(root, 'packages/p/index.js', 'export const p = 1;\n');
	write(root, 'scripts/release/inventory.json', {
		schemaVersion: 1,
		roots: ['packages'],
		storages: [{ path: '.changeset', protocol: 'npm-changesets' }],
		units: [unit('p', 'npm-prerelease', '2.0.0-preview'), unit('m', 'npm-main', '1.0.0')],
	});
	write(root, '.changeset/config.json', {
		changelog: false,
		commit: false,
		fixed: [],
		linked: [],
		access: 'public',
		baseBranch: 'main',
		updateInternalDependencies: 'patch',
		ignore: [],
	});
	write(root, '.changeset/main.md', '---\n"@fixture/m": patch\n---\n\nMain release\n');
	write(root, '.changeset/preview.md', '---\n"@fixture/p": patch\n---\n\nPreview release\n');
	write(root, '.gitignore', 'node_modules/\n');
	write(root, 'package.json', {
		name: 'fixture',
		private: true,
		packageManager: repoPackageManager,
	});
	write(root, 'pnpm-workspace.yaml', 'packages:\n  - packages/*\n');

	shell(root, 'git', ['init', '-b', 'main']);
	shell(root, 'git', ['config', 'user.name', 'Owner']);
	shell(root, 'git', ['config', 'user.email', 'owner@example.invalid']);
	shell(root, 'git', ['remote', 'add', 'origin', remote]);
	commit(root);
	shell(root, 'git', ['push', '-u', 'origin', 'main']);

	// Real ignored node_modules directory with a sentinel and linked @changesets/cli.
	const linkType = process.platform === 'win32' ? 'junction' : 'dir';
	const nm = join(root, 'node_modules');
	mkdirSync(join(nm, '@changesets'), { recursive: true });
	writeFileSync(join(nm, '.sentinel'), 'intact\n');
	symlinkSync(
		realpathSync(join(repository, 'node_modules/@changesets/cli')),
		join(nm, '@changesets/cli'),
		linkType
	);

	const evidence = [
		{ registry: 'npm', name: '@fixture/m', versions: ['1.0.0'] },
		{ registry: 'npm', name: '@fixture/p', versions: [] },
	];
	return { root, remote, evidence, nm };
}

function fakeApi({ app = { login: 'afd-release[bot]', id: 987654 }, commitAuthor } = {}) {
	const queued = new Set();
	const queue = { error: '' };
	const prs = new Map();
	let nextNumber = 100;
	const calls = [];
	const tokens = [];
	const findByHead = (head) => {
		const branch = head.includes(':') ? head.split(':').slice(1).join(':') : head;
		return [...prs.values()].filter((pr) => pr.head === branch);
	};
	return {
		prs,
		calls,
		tokens,
		queued,
		queue,
		api: {
			async get(path) {
				calls.push(['GET', path]);
				if (path.startsWith('/repos/lushly-dev/afd/pulls?')) {
					const query = new URLSearchParams(path.split('?')[1]);
					return findByHead(query.get('head')).map((pr) => ({
						number: pr.number,
						user: pr.user,
					}));
				}
				if (path === `/users/${encodeURIComponent(app.login)}`) {
					return { ...app, type: 'Bot' };
				}
				const commitMatch = /^\/repos\/lushly-dev\/afd\/pulls\/(\d+)\/commits/.exec(path);
				if (commitMatch) {
					const pr = prs.get(Number(commitMatch[1]));
					const login = commitAuthor ?? pr.user.login;
					return [
						{
							sha: '1234567890abcdef',
							author: { login },
							commit: {
								author: { name: login, email: `${pr.user.id}+${login}@users.noreply.github.com` },
							},
						},
					];
				}
				throw new Error(`Unexpected GET ${path}`);
			},
			async post(path, token, body) {
				calls.push(['POST', path, body]);
				tokens.push(['POST', token]);
				assert.equal(path, '/repos/lushly-dev/afd/pulls');
				const number = nextNumber++;
				const user = { ...app, type: 'Bot' };
				const pr = { number, ...body, user };
				prs.set(number, pr);
				return pr;
			},
			async graphql(query, variables) {
				calls.push(['GRAPHQL', variables]);
				assert.match(query, /isInMergeQueue/);
				assert.deepEqual([variables.owner, variables.name], ['lushly-dev', 'afd']);
				if (queue.error) throw new Error(queue.error);
				queue.onCheck?.(variables.number);
				return { repository: { pullRequest: { isInMergeQueue: queued.has(variables.number) } } };
			},
			async patch(path, token, body) {
				calls.push(['PATCH', path, body]);
				tokens.push(['PATCH', token]);
				const match = /^\/repos\/lushly-dev\/afd\/pulls\/(\d+)$/.exec(path);
				assert.ok(match, `Unexpected PATCH ${path}`);
				const pr = prs.get(Number(match[1]));
				Object.assign(pr, body);
				return pr;
			},
		},
	};
}

function versionInWorktree(route, evidence, seenEnv) {
	return (candidate, env) => {
		if (seenEnv) seenEnv.push(env);
		const plan = selectRelease({ root: candidate, route, registryEvidence: evidence });
		if (!plan.selectable) return;
		const result = versionSelected({
			root: candidate,
			plan,
			inventory: loadInventory(candidate),
			invoke: (cwd) => shell(cwd, process.execPath, [changesets, 'version']),
		});
		saveIntent(candidate, result.selectedUnits);
	};
}

describe('routeConfig and pushCredentials', () => {
	it('maps npm-main and npm-prerelease to distinct changeset-release branches', () => {
		assert.equal(routeConfig('npm-main').branch, 'changeset-release/npm-main');
		assert.equal(routeConfig('npm-prerelease').branch, 'changeset-release/npm-prerelease');
		assert.notEqual(ROUTE_PR_CONFIG['npm-main'].branch, ROUTE_PR_CONFIG['npm-prerelease'].branch);
		assert.throws(() => routeConfig('npm-manual'), /Unsupported release PR route/);
		assert.throws(() => routeConfig(''), /Unsupported release PR route/);
	});

	it('encodes push credentials and masks them when requested', () => {
		assert.deepEqual(pushCredentials(''), {});
		const logged = [];
		const env = pushCredentials('secret-token', { mask: true, log: (line) => logged.push(line) });
		assert.equal(env.GIT_CONFIG_COUNT, '2');
		assert.equal(env.GIT_CONFIG_VALUE_0, '');
		assert.match(env.GIT_CONFIG_VALUE_1, /^AUTHORIZATION: basic /);
		assert.equal(logged.length, 1);
		assert.match(logged[0], /^::add-mask::/);
	});
});

describe('githubApi graphql', () => {
	it('posts to the GraphQL URL with the token and throws on GraphQL errors (#4334)', async (t) => {
		const seen = [];
		const server = createServer((request, response) => {
			let body = '';
			request.on('data', (chunk) => {
				body += chunk;
			});
			request.on('end', () => {
				const parsed = JSON.parse(body);
				seen.push({
					method: request.method,
					url: request.url,
					auth: request.headers.authorization,
					variables: parsed.variables,
				});
				response.setHeader('content-type', 'application/json');
				response.end(
					JSON.stringify(
						parsed.variables.number === 404
							? { data: { repository: { pullRequest: null } }, errors: [{ message: 'NOT_FOUND' }] }
							: { data: { repository: { pullRequest: { isInMergeQueue: true } } } }
					)
				);
			});
		});
		await new Promise((done) => server.listen(0, '127.0.0.1', done));
		t.after(() => server.close());
		const origin = `http://127.0.0.1:${server.address().port}`;
		const api = githubApi({ baseUrl: `${origin}/api/v3`, graphqlUrl: `${origin}/api/graphql` });

		const data = await api.graphql('query { x }', { number: 7 }, 'token-1');
		assert.deepEqual(data, { repository: { pullRequest: { isInMergeQueue: true } } });
		assert.deepEqual(seen[0], {
			method: 'POST',
			url: '/api/graphql',
			auth: 'Bearer token-1',
			variables: { number: 7 },
		});
		await assert.rejects(
			api.graphql('query { x }', { number: 404 }, 'token-1'),
			/GraphQL: NOT_FOUND/
		);
	});
});

describe('updateVersionPr', () => {
	it('creates independent npm-main and npm-prerelease PR branches without mutating caller checkout or git config (#2406)', async (t) => {
		const f = fixture(t);
		const github = fakeApi();
		const seenEnv = [];

		const mainResult = await updateVersionPr({
			root: f.root,
			route: 'npm-main',
			repository: 'lushly-dev/afd',
			base: 'main',
			readToken: 'gh-token',
			appSlug: 'afd-release',
			versionCommand: versionInWorktree('npm-main', f.evidence, seenEnv),
			api: github.api,
			log: () => {},
		});
		assert.equal(mainResult.status, 'created');
		assert.equal(mainResult.branch, 'changeset-release/npm-main');

		const preResult = await updateVersionPr({
			root: f.root,
			route: 'npm-prerelease',
			repository: 'lushly-dev/afd',
			base: 'main',
			readToken: 'gh-token',
			appSlug: 'afd-release',
			versionCommand: versionInWorktree('npm-prerelease', f.evidence, seenEnv),
			api: github.api,
			log: () => {},
		});
		assert.equal(preResult.status, 'created');
		assert.equal(preResult.branch, 'changeset-release/npm-prerelease');
		assert.notEqual(mainResult.prNumber, preResult.prNumber);

		// `@changesets/changelog-github` receives GITHUB_TOKEN from readToken.
		assert.equal(seenEnv.length, 2);
		for (const env of seenEnv) assert.equal(env.GITHUB_TOKEN, 'gh-token');

		// Caller checkout, git config, and node_modules remain completely untouched.
		assert.equal(shell(f.root, 'git', ['status', '--porcelain']).trim(), '');
		assert.equal(shell(f.root, 'git', ['config', '--local', 'user.name']).trim(), 'Owner');
		assert.equal(
			shell(f.root, 'git', ['config', '--local', 'user.email']).trim(),
			'owner@example.invalid'
		);
		assert.equal(readFileSync(join(f.nm, '.sentinel'), 'utf8'), 'intact\n');

		// Neither remote branch committed node_modules.
		for (const branch of ['changeset-release/npm-main', 'changeset-release/npm-prerelease']) {
			const files = shell(f.remote, 'git', [
				'ls-tree',
				'-r',
				'--name-only',
				`refs/heads/${branch}`,
			]);
			assert.doesNotMatch(files, /(^|\n)node_modules(\/|$)/);
		}

		// Both remote branches exist with distinct versions and intents.
		const mainPkg = JSON.parse(
			shell(f.remote, 'git', [
				'show',
				'refs/heads/changeset-release/npm-main:packages/m/package.json',
			])
		);
		const mainUnchangedPre = JSON.parse(
			shell(f.remote, 'git', [
				'show',
				'refs/heads/changeset-release/npm-main:packages/p/package.json',
			])
		);
		assert.equal(mainPkg.version, '1.0.1');
		assert.equal(mainUnchangedPre.version, '2.0.0-preview');

		const prePkg = JSON.parse(
			shell(f.remote, 'git', [
				'show',
				'refs/heads/changeset-release/npm-prerelease:packages/p/package.json',
			])
		);
		const preUnchangedMain = JSON.parse(
			shell(f.remote, 'git', [
				'show',
				'refs/heads/changeset-release/npm-prerelease:packages/m/package.json',
			])
		);
		assert.equal(prePkg.version, '2.0.0-preview.0');
		assert.equal(preUnchangedMain.version, '1.0.0');
		assert.match(github.prs.get(preResult.prNumber).body, /`@fixture\/p@2\.0\.0-preview\.0`/);

		// Re-running updates the existing PR in place instead of opening a duplicate.
		const updated = await updateVersionPr({
			root: f.root,
			route: 'npm-main',
			repository: 'lushly-dev/afd',
			base: 'main',
			readToken: 'gh-token',
			appSlug: 'afd-release',
			versionCommand: versionInWorktree('npm-main', f.evidence),
			api: github.api,
			log: () => {},
		});
		assert.equal(updated.status, 'updated');
		assert.equal(updated.prNumber, mainResult.prNumber);
		assert.equal(github.prs.size, 2);
	});

	it('skips when a route has no selectable changesets', async (t) => {
		const f = fixture(t);
		rmSync(join(f.root, '.changeset/main.md'));
		commit(f.root, 'remove main changeset');
		const github = fakeApi();

		const result = await updateVersionPr({
			root: f.root,
			route: 'npm-main',
			repository: 'lushly-dev/afd',
			base: 'main',
			readToken: 'gh-token',
			versionCommand: versionInWorktree('npm-main', f.evidence),
			api: github.api,
			log: () => {},
		});
		assert.deepEqual(result, {
			route: 'npm-main',
			branch: 'changeset-release/npm-main',
			status: 'skipped',
		});
		assert.equal(github.calls.length, 0);
	});

	it('skips the refresh while the open version PR is in the merge queue (#4334)', async (t) => {
		const f = fixture(t);
		const github = fakeApi();
		const options = {
			root: f.root,
			route: 'npm-main',
			repository: 'lushly-dev/afd',
			base: 'main',
			readToken: 'gh-token',
			appSlug: 'afd-release',
			versionCommand: versionInWorktree('npm-main', f.evidence),
			api: github.api,
			log: () => {},
		};
		const created = await updateVersionPr(options);
		const pushed = shell(f.remote, 'git', ['rev-parse', 'refs/heads/changeset-release/npm-main']);

		github.queued.add(created.prNumber);
		commit(f.root, 'main moves while the version PR is queued');
		github.calls.length = 0;
		const logged = [];
		const result = await updateVersionPr({ ...options, log: (line) => logged.push(line) });

		assert.deepEqual(result, {
			route: 'npm-main',
			branch: 'changeset-release/npm-main',
			status: 'queued',
			prNumber: created.prNumber,
		});
		assert.equal(
			shell(f.remote, 'git', ['rev-parse', 'refs/heads/changeset-release/npm-main']),
			pushed,
			'the queued branch is not pushed'
		);
		assert.ok(github.calls.every(([method]) => method === 'GET' || method === 'GRAPHQL'));
		assert.ok(logged.some((line) => /^::notice::.*#100 is in the merge queue/.test(line)));
	});

	it('opens a new PR when the queued one merges between the queue check and the push', async (t) => {
		const f = fixture(t);
		const github = fakeApi();
		const options = {
			root: f.root,
			route: 'npm-main',
			repository: 'lushly-dev/afd',
			base: 'main',
			readToken: 'gh-token',
			appSlug: 'afd-release',
			versionCommand: versionInWorktree('npm-main', f.evidence),
			api: github.api,
			log: () => {},
		};
		const first = await updateVersionPr(options);
		// The queue check sees the PR open and not queued; it merges straight after.
		github.queue.onCheck = (number) => github.prs.delete(number);

		const result = await updateVersionPr(options);

		assert.equal(result.status, 'created');
		assert.notEqual(result.prNumber, first.prNumber);
		assert.ok(
			!github.calls.some(
				([method, path]) => method === 'PATCH' && path.endsWith(`/${first.prNumber}`)
			)
		);
	});

	it('refreshes as before when the merge queue lookup fails', async (t) => {
		const f = fixture(t);
		const github = fakeApi();
		const options = {
			root: f.root,
			route: 'npm-main',
			repository: 'lushly-dev/afd',
			base: 'main',
			readToken: 'gh-token',
			appSlug: 'afd-release',
			versionCommand: versionInWorktree('npm-main', f.evidence),
			api: github.api,
		};
		const created = await updateVersionPr({ ...options, log: () => {} });

		github.queue.error = 'Resource not accessible by integration';
		const logged = [];
		const result = await updateVersionPr({ ...options, log: (line) => logged.push(line) });

		assert.equal(result.status, 'updated');
		assert.equal(result.prNumber, created.prNumber);
		assert.ok(
			logged.some((line) => /^::warning::.*merge queue state: Resource not accessible/.test(line))
		);
	});

	it('fails when commit authorship disagrees with the PR author', async (t) => {
		const f = fixture(t);
		const github = fakeApi({ commitAuthor: 'wrong-bot[bot]' });

		await assert.rejects(
			updateVersionPr({
				root: f.root,
				route: 'npm-main',
				repository: 'lushly-dev/afd',
				base: 'main',
				readToken: 'gh-token',
				appSlug: 'afd-release',
				versionCommand: versionInWorktree('npm-main', f.evidence),
				api: github.api,
				log: () => {},
			}),
			/author check failed/
		);
	});

	it('removes later Windows junctions and files after an unlink failure', async (t) => {
		const { unlinkNodeModules } = await import('./release-version-pr.mjs');
		const candidate = mkdtempSync(join(tmpdir(), 'afd-links-'));
		t.after(() => rmSync(candidate, { recursive: true, force: true }));
		const modules = join(candidate, 'node_modules');
		const blocked = join(modules, 'blocked');
		const link = join(modules, 'link');
		const copy = join(modules, 'copy');
		mkdirSync(blocked, { recursive: true });
		// A directory requires rmdir on Unix too. Exercise an actual junction on Windows.
		if (process.platform === 'win32') symlinkSync(blocked, link, 'junction');
		else mkdirSync(link);
		writeFileSync(copy, 'copy');
		assert.throws(
			() =>
				unlinkNodeModules(
					candidate,
					[
						{ path: blocked, kind: 'file' },
						{ path: link, kind: 'link' },
						{ path: copy, kind: 'file' },
					],
					'win32'
				),
			{ path: blocked }
		);
		assert.ok(existsSync(blocked));
		assert.equal(existsSync(link), false);
		assert.equal(existsSync(copy), false);
	});

	it('removes the worktree even when a temporary node_modules entry cannot be unlinked', async (t) => {
		const { root, nm } = fixture(t);
		let directory;
		await assert.rejects(
			updateVersionPr({
				root,
				route: 'npm-main',
				repository: 'fixture/repo',
				readToken: 'fixture',
				api: fakeApi().api,
				versionCommand(candidate) {
					directory = dirname(candidate);
					t.after(() => rmSync(directory, { recursive: true, force: true }));
					const copy = join(candidate, 'node_modules', '.sentinel');
					rmSync(copy);
					mkdirSync(copy);
				},
			}),
			(error) => ['EISDIR', 'EPERM'].includes(error.code)
		);
		assert.equal(shell(root, 'git', ['worktree', 'list']).trim().split('\n').length, 1);
		assert.equal(existsSync(directory), false);
		assert.equal(readFileSync(join(nm, '.sentinel'), 'utf8'), 'intact\n');
		assert.ok(existsSync(join(nm, '@changesets/cli')));
	});

	// Before #452 `changeset version` crashed on every push. The step must fail, and so the Release
	// run, which is what scheduled-failure-issue.yml reports (#470), and must leave the PR alone.
	it('fails the step and touches no branch or PR when versioning crashes (#470)', async (t) => {
		const f = fixture(t);
		const github = fakeApi();

		await assert.rejects(
			updateVersionPr({
				root: f.root,
				route: 'npm-main',
				repository: 'lushly-dev/afd',
				base: 'main',
				readToken: 'gh-token',
				versionCommand: () => {
					throw new Error('changeset version exited 1');
				},
				api: github.api,
				log: () => {},
			}),
			/changeset version exited 1/
		);
		assert.equal(github.calls.length, 0);
		assert.equal(
			shell(f.remote, 'git', ['branch', '--list', 'changeset-release/*']).trim(),
			'',
			'no release branch is pushed'
		);
		assert.equal(shell(f.root, 'git', ['worktree', 'list']).trim().split('\n').length, 1);
	});

	// Without the release App (no client id, or a token it could not create) the workflow passes an
	// empty PR_TOKEN: the PR is opened with GH_TOKEN, as before, and so starts no checks.
	it('opens the PR with the read token when no App token was created', async (t) => {
		const f = fixture(t);
		const github = fakeApi({ app: { login: 'github-actions[bot]', id: 41898282 } });
		const tokens = [];
		const post = github.api.post;
		github.api.post = (path, token, body) => {
			tokens.push(token);
			return post(path, token, body);
		};

		const result = await updateVersionPr({
			root: f.root,
			route: 'npm-main',
			repository: 'lushly-dev/afd',
			base: 'main',
			readToken: 'gh-token',
			pushToken: '',
			appSlug: '',
			versionCommand: versionInWorktree('npm-main', f.evidence),
			api: github.api,
			log: () => {},
		});
		assert.equal(result.status, 'created');
		assert.deepEqual(tokens, ['gh-token']);
	});

	it('formats a readable PR body listing bumped packages', (t) => {
		const f = fixture(t);
		const body = buildPrBody({
			route: 'npm-prerelease',
			distTag: 'preview',
			selectedUnits: ['p'],
			distributions: [{ manifest: 'packages/p/package.json' }],
			candidate: f.root,
		});
		assert.match(body, /`npm-prerelease` route \(dist-tag `preview`\)/);
		assert.match(body, /`@fixture\/p@2\.0\.0-preview`/);
		assert.equal(existsSync(join(f.root, 'packages/p/package.json')), true);
		assert.equal(
			JSON.parse(readFileSync(join(f.root, 'packages/p/package.json'), 'utf8')).version,
			'2.0.0-preview'
		);
	});

	it('preserves the read-token fallback when no release App client ID is configured (#5190)', async (t) => {
		const f = fixture(t);
		const github = fakeApi({ app: { login: 'github-actions[bot]', id: 41898282 } });

		const logged = [];
		const created = await updateVersionPr({
			root: f.root,
			route: 'npm-main',
			repository: 'lushly-dev/afd',
			base: 'main',
			readToken: 'gh-token',
			pushToken: '',
			appSlug: '',
			appClientId: '',
			versionCommand: versionInWorktree('npm-main', f.evidence),
			api: github.api,
			log: (line) => logged.push(line),
		});
		assert.equal(created.status, 'created');
		assert.deepEqual(github.tokens, [['POST', 'gh-token']]);
		assert.ok(!logged.some((line) => line.startsWith('::error::')));

		const updated = await updateVersionPr({
			root: f.root,
			route: 'npm-main',
			repository: 'lushly-dev/afd',
			base: 'main',
			readToken: 'gh-token',
			pushToken: '',
			appSlug: '',
			appClientId: '',
			versionCommand: versionInWorktree('npm-main', f.evidence),
			api: github.api,
			log: (line) => logged.push(line),
		});
		assert.equal(updated.status, 'updated');
		assert.equal(updated.prNumber, created.prNumber);
		assert.deepEqual(github.tokens, [
			['POST', 'gh-token'],
			['PATCH', 'gh-token'],
		]);
		assert.ok(!logged.some((line) => line.startsWith('::error::')));
	});

	it('refreshes the PR with the read-token fallback and fails afterwards when an App client ID is configured without a token (#5190)', async (t) => {
		const f = fixture(t);
		const github = fakeApi({ app: { login: 'github-actions[bot]', id: 41898282 } });

		const logged = [];
		await assert.rejects(
			updateVersionPr({
				root: f.root,
				route: 'npm-main',
				repository: 'lushly-dev/afd',
				base: 'main',
				readToken: 'gh-token',
				pushToken: '',
				appSlug: '',
				appClientId: 'Iv1.fixture123',
				versionCommand: versionInWorktree('npm-main', f.evidence),
				api: github.api,
				log: (line) => logged.push(line),
			}),
			/RELEASE_TAG_APP_CLIENT_ID is configured, but no release App token was created/
		);

		// The branch push, PR creation with the fallback token, and author check all finished first.
		const pkg = JSON.parse(
			shell(f.remote, 'git', [
				'show',
				'refs/heads/changeset-release/npm-main:packages/m/package.json',
			])
		);
		assert.equal(pkg.version, '1.0.1');
		assert.equal(github.prs.size, 1);
		assert.deepEqual(github.tokens, [['POST', 'gh-token']]);
		assert.ok(
			github.calls.some(
				([method, path]) =>
					method === 'GET' && path.startsWith('/repos/lushly-dev/afd/pulls/100/commits')
			),
			'author verification ran after the fallback PR creation'
		);
		assert.ok(
			logged.some((line) =>
				/^::error::release-version-pr \(npm-main\): RELEASE_TAG_APP_CLIENT_ID is configured.*PR #100.*created with GITHUB_TOKEN/.test(
					line
				)
			)
		);
		assert.equal(shell(f.root, 'git', ['worktree', 'list']).trim().split('\n').length, 1);

		// A whitespace-only client ID is non-empty in Actions (`vars.RELEASE_TAG_APP_CLIENT_ID != ''`),
		// so the script treats it the same way: refreshes with fallback, then fails.
		await assert.rejects(
			updateVersionPr({
				root: f.root,
				route: 'npm-main',
				repository: 'lushly-dev/afd',
				base: 'main',
				readToken: 'gh-token',
				pushToken: '',
				appSlug: '',
				appClientId: '   ',
				versionCommand: versionInWorktree('npm-main', f.evidence),
				api: github.api,
				log: () => {},
			}),
			/RELEASE_TAG_APP_CLIENT_ID is configured, but no release App token was created/
		);
	});

	it('still logs the missing configured App token diagnostic when author verification fails (#5190)', async (t) => {
		const f = fixture(t);
		const github = fakeApi({
			app: { login: 'github-actions[bot]', id: 41898282 },
			commitAuthor: 'wrong-bot[bot]',
		});

		const logged = [];
		await assert.rejects(
			updateVersionPr({
				root: f.root,
				route: 'npm-main',
				repository: 'lushly-dev/afd',
				base: 'main',
				readToken: 'gh-token',
				pushToken: '',
				appSlug: '',
				appClientId: 'Iv1.fixture123',
				versionCommand: versionInWorktree('npm-main', f.evidence),
				api: github.api,
				log: (line) => logged.push(line),
			}),
			/author check failed/
		);
		assert.ok(
			logged.some((line) =>
				/^::error::release-version-pr \(npm-main\): RELEASE_TAG_APP_CLIENT_ID is configured.*PR #100/.test(
					line
				)
			),
			'configured missing-token diagnostic is not hidden by an author check failure'
		);
	});

	it('updates an existing App-authored PR with the fallback token and fails afterwards when the App token is missing (#5190)', async (t) => {
		const f = fixture(t);
		const github = fakeApi({ app: { login: 'afd-release[bot]', id: 987654 } });

		// First run: App client ID configured and token created -> succeeds with the App token.
		const created = await updateVersionPr({
			root: f.root,
			route: 'npm-main',
			repository: 'lushly-dev/afd',
			base: 'main',
			readToken: 'gh-token',
			pushToken: 'app-token',
			appSlug: 'afd-release',
			appClientId: 'Iv1.fixture123',
			versionCommand: versionInWorktree('npm-main', f.evidence),
			api: github.api,
			log: () => {},
		});
		assert.equal(created.status, 'created');
		assert.deepEqual(github.tokens, [['POST', 'app-token']]);
		const firstHead = shell(f.remote, 'git', [
			'rev-parse',
			'refs/heads/changeset-release/npm-main',
		]).trim();

		// Second run: main moves, App client ID is still configured, but token creation failed.
		commit(f.root, 'advance main');
		const logged = [];
		await assert.rejects(
			updateVersionPr({
				root: f.root,
				route: 'npm-main',
				repository: 'lushly-dev/afd',
				base: 'main',
				readToken: 'gh-token',
				pushToken: '',
				appSlug: '',
				appClientId: 'Iv1.fixture123',
				versionCommand: versionInWorktree('npm-main', f.evidence),
				api: github.api,
				log: (line) => logged.push(line),
			}),
			/RELEASE_TAG_APP_CLIENT_ID is configured, but no release App token was created/
		);

		const secondHead = shell(f.remote, 'git', [
			'rev-parse',
			'refs/heads/changeset-release/npm-main',
		]).trim();
		assert.notEqual(secondHead, firstHead, 'the existing release branch was refreshed');
		assert.equal(
			shell(f.remote, 'git', ['show', '-s', '--format=%an <%ae>', secondHead]).trim(),
			'afd-release[bot] <987654+afd-release[bot]@users.noreply.github.com>',
			'the fallback refresh keeps the existing App PR author identity'
		);
		assert.equal(github.prs.size, 1, 'no duplicate PR was opened');
		assert.deepEqual(github.tokens, [
			['POST', 'app-token'],
			['PATCH', 'gh-token'],
		]);
		assert.ok(
			logged.some((line) =>
				/^::error::release-version-pr \(npm-main\): RELEASE_TAG_APP_CLIENT_ID is configured.*PR #100.*updated with GITHUB_TOKEN/.test(
					line
				)
			)
		);
	});

	it('maps APP_CLIENT_ID and PR_TOKEN from the CLI environment (#5190)', () => {
		const options = cliOptions(
			['--route', 'npm-main'],
			{
				GITHUB_REPOSITORY: 'lushly-dev/afd',
				GITHUB_REF_NAME: 'main',
				GH_TOKEN: 'gh-token',
				PR_TOKEN: '',
				APP_SLUG: '',
				APP_CLIENT_ID: 'Iv1.fixture123',
			},
			join(tmpdir(), 'repo')
		);
		assert.equal(options.appClientId, 'Iv1.fixture123');
		assert.equal(options.pushToken, '');
		assert.equal(options.readToken, 'gh-token');
	});
});
