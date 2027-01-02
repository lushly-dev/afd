#!/usr/bin/env node
/**
 * Creates or refreshes a route-specific npm version pull request (`changeset-release/npm-main`
 * or `changeset-release/npm-prerelease`) without touching the caller's checkout (#2406).
 *
 * `changesets/action` v2 hardcodes its head branch to `changeset-release/<base>`, which forces
 * stable (`npm-main`) and preview (`npm-prerelease`) releases onto one branch. Running each
 * automatic route in its own disposable git worktree lets both version PRs coexist cleanly
 * against `main` while preserving single-author commits (`release-pr-author.mjs`) and the
 * guarded versioning pipeline (`release-control.mjs version --route <route>`).
 *
 *   node scripts/release-version-pr.mjs --route npm-main
 *   node scripts/release-version-pr.mjs --route npm-prerelease
 */
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
	symlinkSync,
	unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AUTOMATIC_ROUTES, loadInventory, releaseChannel } from './release/control.mjs';
import { readIntent } from './release-operations/intent.mjs';
import { run } from './release-operations/shared.mjs';
import { openVersionPr, releaseBranch, resolveAuthor, verifyAuthor } from './release-pr-author.mjs';

export const ROUTE_PR_CONFIG = Object.freeze({
	'npm-main': Object.freeze({
		branch: releaseBranch('main', 'npm-main'),
		title: 'chore: release packages',
		commitMessage: 'chore: release packages',
	}),
	'npm-prerelease': Object.freeze({
		branch: releaseBranch('main', 'npm-prerelease'),
		title: 'chore: release prerelease packages',
		commitMessage: 'chore: release prerelease packages',
	}),
});

export function routeConfig(route) {
	const config = ROUTE_PR_CONFIG[route];
	if (!config || !AUTOMATIC_ROUTES.includes(route)) {
		throw new Error(
			`Unsupported release PR route: ${route || '(none)'}; expected one of ${AUTOMATIC_ROUTES.join(', ')}`
		);
	}
	return config;
}

/** Git extraheader overrides so `git push` authenticates with `token` instead of checkout's default. */
export function pushCredentials(token, { mask = false, log = console.log } = {}) {
	if (!token) return {};
	const credential = Buffer.from(`x-access-token:${token}`).toString('base64');
	if (mask) log(`::add-mask::${credential}`);
	return {
		GIT_CONFIG_COUNT: '2',
		GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
		GIT_CONFIG_VALUE_0: '',
		GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader',
		GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${credential}`,
	};
}

/**
 * Populates a real ignored `node_modules/` directory inside `candidate` with links to each
 * top-level entry of `root/node_modules`. A top-level `node_modules` symlink is NOT ignored by
 * `.gitignore`'s directory-only `node_modules/` rule, so Git lists it and `sourceDigest` rejects
 * it as an untracked symlink.
 */
function linkNodeModules(root, candidate) {
	const source = join(root, 'node_modules');
	if (!existsSync(source)) return [];
	const target = join(candidate, 'node_modules');
	mkdirSync(target, { recursive: true });
	const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
	const entries = [];
	for (const entry of readdirSync(source, { withFileTypes: true })) {
		const from = join(source, entry.name);
		const to = join(target, entry.name);
		const stat = lstatSync(from);
		if (stat.isDirectory() || stat.isSymbolicLink()) {
			symlinkSync(from, to, dirLinkType);
			entries.push({ path: to, kind: 'link' });
		} else if (stat.isFile()) {
			copyFileSync(from, to);
			entries.push({ path: to, kind: 'file' });
		}
	}
	return entries;
}

/** Removes the temporary `node_modules/` entries without traversing into linked targets. */
export function unlinkNodeModules(candidate, entries, platform = process.platform) {
	let firstError;
	for (const entry of entries) {
		try {
			if (!lstatSync(entry.path, { throwIfNoEntry: false })) continue;
			if (platform === 'win32' && entry.kind === 'link') rmdirSync(entry.path);
			else unlinkSync(entry.path);
		} catch (error) {
			// Detach the remaining links before Git removes the worktree.
			firstError ??= error;
		}
	}
	if (firstError) throw firstError;
	const target = join(candidate, 'node_modules');
	if (existsSync(target)) rmSync(target, { recursive: true, force: true });
}

/**
 * REST and GraphQL calls with `fetch`. GraphQL goes to `graphqlUrl`, which Actions sets apart
 * from the REST base (`/api/graphql`, not `/api/v3/graphql`, on GitHub Enterprise Server).
 */
export function githubApi({
	baseUrl = process.env.GITHUB_API_URL || 'https://api.github.com',
	graphqlUrl = process.env.GITHUB_GRAPHQL_URL || `${baseUrl}/graphql`,
} = {}) {
	async function request(method, path, token, body, url = `${baseUrl}${path}`) {
		const response = await fetch(url, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				accept: 'application/vnd.github+json',
				'x-github-api-version': '2022-11-28',
				...(body ? { 'content-type': 'application/json' } : {}),
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		});
		if (!response.ok) {
			const detail = await response.text().catch(() => '');
			throw new Error(
				`${method} ${path}: ${response.status} ${response.statusText}${detail ? ` — ${detail}` : ''}`
			);
		}
		return response.json();
	}
	return {
		get: (path, token) => request('GET', path, token),
		post: (path, token, body) => request('POST', path, token, body),
		graphql: async (query, variables, token) => {
			const result = await request('POST', '/graphql', token, { query, variables }, graphqlUrl);
			if (result.errors?.length) {
				throw new Error(`GraphQL: ${result.errors.map((error) => error.message).join('; ')}`);
			}
			return result.data;
		},
		patch: (path, token, body) => request('PATCH', path, token, body),
	};
}

const MERGE_QUEUE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
	repository(owner: $owner, name: $name) { pullRequest(number: $number) { isInMergeQueue } }
}`;

/**
 * Whether open version PR `number` is in the merge queue. GitHub locks a queued PR's branch, so a
 * refresh's force push is refused with GH006 (#4334). A lookup that fails returns `null`, and the
 * caller tries the push as before.
 */
export async function versionPrQueued({ repository, number, token }, api, log = console.log) {
	if (!api.graphql) return null;
	const [owner, name] = repository.split('/');
	try {
		const data = await api.graphql(MERGE_QUEUE_QUERY, { owner, name, number }, token);
		return data?.repository?.pullRequest?.isInMergeQueue === true;
	} catch (error) {
		log(
			`::warning::release-version-pr: could not read PR #${number}'s merge queue state: ${error.message}`
		);
		return null;
	}
}

export function buildPrBody({ route, distTag, selectedUnits, distributions, candidate }) {
	const lines = [
		`Automated npm version PR for the \`${route}\` route (dist-tag \`${distTag}\`).`,
		'',
		`**Selected units:** ${selectedUnits.map((unit) => `\`${unit}\``).join(', ')}`,
		'',
		'### Releases',
		'',
	];
	for (const distribution of distributions) {
		const manifest = JSON.parse(readFileSync(join(candidate, distribution.manifest), 'utf8'));
		lines.push(`- \`${manifest.name}@${manifest.version}\``);
	}
	lines.push(
		'',
		'Merging this pull request into `main` triggers `.github/workflows/release.yml` to verify and publish the reviewed `.release/npm-intent.json`.'
	);
	return `${lines.join('\n')}\n`;
}

/**
 * Versions pending changesets for `route` inside a disposable worktree off `HEAD`, commits as
 * the PR's author without mutating `root`'s git config, force-pushes `changeset-release/<route>`,
 * opens or updates the PR targeting `base`, and verifies the PR's commit authorship.
 */
export async function updateVersionPr({
	root,
	route,
	repository,
	base = 'main',
	readToken,
	pushToken = '',
	appSlug = '',
	appClientId = '',
	registryEvidenceFile = '',
	versionCommand,
	api = githubApi(),
	log = console.log,
}) {
	const config = routeConfig(route);
	if (!repository || !readToken) {
		throw new Error('GH_TOKEN and GITHUB_REPOSITORY must be set');
	}

	const directory = mkdtempSync(join(tmpdir(), 'afd-version-pr-'));
	const candidate = join(directory, 'candidate');
	run('git', ['worktree', 'add', '--detach', candidate, 'HEAD'], root);
	try {
		const linkedEntries = linkNodeModules(root, candidate);
		try {
			// `@changesets/changelog-github` reads `GITHUB_TOKEN`, while Actions steps pass `GH_TOKEN`.
			const versionEnv = {
				...process.env,
				LEFTHOOK: '0',
				GH_TOKEN: readToken,
				GITHUB_TOKEN: readToken,
			};
			if (versionCommand) {
				versionCommand(candidate, versionEnv);
			} else {
				const args = [join(candidate, 'scripts/release-control.mjs'), 'version', '--route', route];
				if (registryEvidenceFile) args.push('--registry-evidence', resolve(registryEvidenceFile));
				run(process.execPath, args, candidate, { env: versionEnv });
			}
		} finally {
			unlinkNodeModules(candidate, linkedEntries);
		}

		const status = run('git', ['status', '--porcelain'], candidate).trim();
		if (!status) {
			log(`release-version-pr: versioning ${route} produced no changes; skipping`);
			return { route, branch: config.branch, status: 'skipped' };
		}

		const queuedPr = await openVersionPr(
			{ repository, base, branch: config.branch, token: readToken },
			api.get
		);
		if (
			queuedPr &&
			(await versionPrQueued({ repository, number: queuedPr.number, token: readToken }, api, log))
		) {
			log(
				`::notice::release-version-pr (${route}): PR #${queuedPr.number} is in the merge queue, which locks ${config.branch}; skipping the refresh. The next push to ${base} refreshes it if it leaves the queue unmerged.`
			);
			return { route, branch: config.branch, status: 'queued', prNumber: queuedPr.number };
		}

		const chosen = await resolveAuthor(
			{ repository, base, branch: config.branch, token: readToken, appSlug },
			api.get
		);
		if (chosen.warning) log(`::warning::${chosen.warning}`);
		log(`release-version-pr (${route}): ${chosen.name} <${chosen.email}> (${chosen.reason})`);

		const gitEnv = { ...process.env, LEFTHOOK: '0' };
		run('git', ['add', '-A'], candidate, { env: gitEnv });
		run(
			'git',
			[
				'-c',
				`user.name=${chosen.name}`,
				'-c',
				`user.email=${chosen.email}`,
				'commit',
				'-m',
				config.commitMessage,
			],
			candidate,
			{ env: gitEnv }
		);

		const intent = readIntent(candidate);
		const inventory = loadInventory(candidate);
		const channel = releaseChannel(inventory, intent.selectedUnits);
		const body = buildPrBody({
			route,
			distTag: channel.distTag,
			selectedUnits: intent.selectedUnits,
			distributions: intent.distributions,
			candidate,
		});

		const appToken = pushToken || '';
		const appConfigured = Boolean(appClientId);
		const effectiveToken = appToken || readToken;
		const pushEnv = {
			...gitEnv,
			...pushCredentials(appToken, { mask: Boolean(process.env.GITHUB_ACTIONS), log }),
		};
		run('git', ['push', '--force', 'origin', `HEAD:refs/heads/${config.branch}`], candidate, {
			env: pushEnv,
		});

		// Read again after the push: the PR may have merged or closed since the queue check.
		const openPr = await openVersionPr(
			{ repository, base, branch: config.branch, token: readToken },
			api.get
		);
		let prNumber;
		if (openPr) {
			const updated = await api.patch(
				`/repos/${repository}/pulls/${openPr.number}`,
				effectiveToken,
				{ title: config.title, body }
			);
			prNumber = updated.number ?? openPr.number;
			log(`release-version-pr (${route}): updated PR #${prNumber} on ${config.branch}`);
		} else {
			const created = await api.post(`/repos/${repository}/pulls`, effectiveToken, {
				title: config.title,
				head: config.branch,
				base,
				body,
			});
			prNumber = created.number;
			log(`release-version-pr (${route}): created PR #${prNumber} on ${config.branch}`);
		}

		const problems = await verifyAuthor(
			{
				GH_TOKEN: readToken,
				GITHUB_REPOSITORY: repository,
				GITHUB_REF_NAME: base,
				RELEASE_PR_BRANCH: config.branch,
			},
			{ get: api.get, log }
		);
		const missingTokenMessage =
			appConfigured && !appToken
				? `release-version-pr (${route}): RELEASE_TAG_APP_CLIENT_ID is configured, but no release App token was created; PR #${prNumber} on ${config.branch} was ${openPr ? 'updated' : 'created'} with GITHUB_TOKEN and starts no workflows. Check RELEASE_TAG_APP_PRIVATE_KEY and the App's Contents and Pull requests write permissions, then close and reopen PR #${prNumber} to run its checks.`
				: '';

		if (problems.length > 0) {
			for (const problem of problems) log(`::error::${problem}`);
			if (missingTokenMessage) log(`::error::${missingTokenMessage}`);
			throw new Error(`release-version-pr (${route}) author check failed:\n${problems.join('\n')}`);
		}

		if (missingTokenMessage) {
			log(`::error::${missingTokenMessage}`);
			throw new Error(missingTokenMessage);
		}

		return {
			route,
			branch: config.branch,
			status: openPr ? 'updated' : 'created',
			prNumber,
		};
	} finally {
		run('git', ['worktree', 'remove', '--force', candidate], root);
		rmSync(directory, { recursive: true, force: true });
	}
}

function parseArgs(args) {
	const result = {};
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if ((arg === '--route' || arg === '--registry-evidence') && args[index + 1]) {
			result[arg.slice(2)] = args[++index];
		} else {
			throw new Error(`Unknown or incomplete argument: ${arg}`);
		}
	}
	if (!result.route) throw new Error('Expected --route <npm-main|npm-prerelease>');
	return result;
}

export function cliOptions(args, env = process.env, cwd = process.cwd()) {
	const opts = parseArgs(args);
	return {
		root: resolve(cwd),
		route: opts.route,
		repository: env.GITHUB_REPOSITORY,
		base: env.GITHUB_REF_NAME || 'main',
		readToken: env.GH_TOKEN,
		pushToken: env.PR_TOKEN || '',
		appSlug: env.APP_SLUG || '',
		appClientId: env.APP_CLIENT_ID || '',
		registryEvidenceFile: opts['registry-evidence'] || '',
	};
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	try {
		const result = await updateVersionPr(cliOptions(process.argv.slice(2)));
		process.stdout.write(`${JSON.stringify(result, null, '\t')}\n`);
	} catch (error) {
		console.error(`release-version-pr: ${error.message}`);
		process.exitCode = 1;
	}
}
