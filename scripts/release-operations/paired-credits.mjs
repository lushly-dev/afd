/**
 * The changelog credits of the approved list: for each fragment, the commit that added it, its
 * pull request and that pull request's author. Someone looks them up beforehand, so the version
 * step gets no GitHub token and asks GitHub nothing.
 *
 * Every field is checked as data (an id, a number, a login) and the links are built here, so no
 * text of the file's own reaches Markdown or a shell. The unmodified changelog generator then
 * reads the answers from a `data:` URL in place of GitHub's API.
 */
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { safePath } from '../release/control.mjs';
import { expect, git } from './paired-approval.mjs';
import { json } from './shared.mjs';

const server = 'https://github.com';
const keys = ['file', 'commit', 'pull', 'author'];
const login = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
/** Lines with which a fragment replaces its own credit, as the generator reads them. */
const override = /^\s*(?:pr|pull|pull\s+request|commit|author|user):/im;

/** Each fragment with the commit Changesets credits, and the fields only GitHub knows left empty. */
export const creditsToFill = (root, fragments) =>
	fragments.map(({ file }) => ({
		file,
		commit: git(root, [
			...['log', '--diff-filter=AC', '--follow', '--max-count=1', '--format=%H'],
			...['--', file],
		]).trim(),
		pull: null,
		author: null,
	}));

/** Refuses a credit that is missing, extra, repeated, malformed or of another commit. */
export function checkCredits(root, fragments, credits) {
	expect(Array.isArray(credits), 'the changelog credits are not a list');
	const problems = [];
	const left = new Map(creditsToFill(root, fragments).map((entry) => [entry.file, entry]));
	const commits = new Map();
	for (const credit of credits) {
		const text = JSON.stringify(credit);
		const { file, commit, pull, author } = credit ?? {};
		const known = left.get(file);
		left.delete(file);
		if (!isDeepStrictEqual(Object.keys(credit ?? {}), keys))
			problems.push(`must have exactly ${keys.join(', ')}: ${text}`);
		else if (!known) problems.push(`extra or repeated: ${text}`);
		else if (commit !== known.commit)
			problems.push(`${file} was added by ${known.commit}, not ${commit}`);
		else if (!Number.isSafeInteger(pull) || pull < 1 || typeof author !== 'string')
			problems.push(`missing: ${file} has no pull request or no author`);
		else if (!login.test(author)) problems.push(`not a GitHub login: ${text}`);
		else if (!isDeepStrictEqual(commits.get(commit) ?? { pull, author }, { pull, author }))
			problems.push(`another pull request or author for ${commit}: ${text}`);
		else if (override.test(readFileSync(safePath(root, file), 'utf8')))
			problems.push(`${file} replaces its own credit`);
		else commits.set(commit, { pull, author });
	}
	for (const file of left.keys()) problems.push(`missing: ${file}`);
	expect(!problems.length, ['changelog credits', ...problems].join('\n    - '));
	return credits;
}

/** What the version step's environment needs so that the generator finds these and nothing else. */
export function creditEnvironment(root, credits) {
	const [, { repo }] = json(safePath(root, '.changeset/config.json')).changelog;
	const answers = credits.map(({ commit, pull, author }) => [
		`commit__${commit}`,
		{
			commitUrl: `${server}/${repo}/commit/${commit}`,
			associatedPullRequests: {
				nodes: [
					{
						number: pull,
						url: `${server}/${repo}/pull/${pull}`,
						mergedAt: '2000-01-01T00:00:00Z',
						author: { login: author, url: `${server}/${author}` },
					},
				],
			},
		},
	]);
	const body = JSON.stringify({ data: { repo__0: Object.fromEntries(answers) } });
	return {
		GITHUB_SERVER_URL: server,
		GITHUB_GRAPHQL_URL: `data:application/json;base64,${Buffer.from(body).toString('base64')}`,
		// The generator refuses to start without one. No request leaves the machine.
		GITHUB_TOKEN: 'none',
	};
}

const heading = /^- \[#\d+\]\(\S+\) \[`[a-f0-9]{7}`\]\(\S+\) Thanks \[@\S+\]\(\S+\)! -/gm;

/** The generator leaves out a credit it cannot find, so each new entry is read back. */
export function assertCredited(root, candidate, plan, credits) {
	const [, { repo }] = json(safePath(root, '.changeset/config.json')).changelog;
	for (const { name, manifest } of plan.distributions) {
		const file = `${dirname(manifest)}/CHANGELOG.md`;
		const [before, after] = [root, candidate].map((tree) => [
			...(readFileSync(safePath(tree, file), 'utf8').match(heading) ?? []),
		]);
		const added = after.slice(0, after.length - before.length).sort();
		const expected = plan.fragments
			.filter(({ packages }) => packages.some((entry) => entry.name === name))
			.map((fragment) => credits.find((credit) => credit.file === fragment.file))
			.map(
				({ commit, pull, author }) =>
					`- [#${pull}](${server}/${repo}/pull/${pull}) [\`${commit.slice(0, 7)}\`](${server}/${repo}/commit/${commit}) Thanks [@${author}](${server}/${author})! -`
			)
			.sort();
		expect(isDeepStrictEqual(added, expected), `${name}'s changelog does not have these credits`);
	}
}
