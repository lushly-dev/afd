#!/usr/bin/env node
/**
 * Stamps the live version of each of AFD's four implementations into the site (#551).
 *
 * The Pages deploy runs this before it uploads `site/`, so afd.dev and `llms.txt` show what each
 * registry serves at that moment rather than what a commit last typed:
 *
 *   - TypeScript: `@lushly-dev/afd-core`'s `latest` tag on npm (its release group of nine
 *     `@lushly-dev/*` packages shares one version);
 *   - Python: `afd`'s current release on PyPI;
 *   - Rust: `afd`'s newest stable release on crates.io;
 *   - C++: the highest `cpp-v<version>` release tag on the repository (C++ ships as a git tag).
 *     The tag is read, not its publish run, because `FetchContent` consumes the tag itself, and
 *     cpp-v0.3.0's GitHub Release has no tarball to check. A tag that "Publish C++ Source Archive"
 *     refused stays on the remote (a release tag is never deleted; cut-release releases the next
 *     version instead), so it is stamped until a higher tag exists.
 *
 * It rewrites every `data-afd-version="<id>"` element in `site/index.html`, the
 * `stamped:versions` block in `site/llms.txt`, and the two pins a reader copies: the C++
 * `GIT_TAG cpp-v...` and the skill's `#@lushly-dev/afd-core@...` tag. Each file must still carry
 * what it is expected to, so a markup change cannot silently leave a version unstamped.
 *
 * Usage:
 *   node scripts/stamp-site-versions.mjs           read the registries and rewrite site/
 *   node scripts/stamp-site-versions.mjs --check   read the registries and print what would change
 *
 * A registry that cannot be read fails the run: a deploy must not publish a version it could not
 * confirm. The committed files carry the versions current when they were last edited.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The four implementations, in the order the site lists them. */
export const IMPLEMENTATIONS = Object.freeze([
	{
		id: 'typescript',
		label: 'TypeScript',
		line: (v) =>
			`\`@lushly-dev/afd-core\` ${v} on npm (its release group of nine \`@lushly-dev/*\` packages shares one version)`,
	},
	{ id: 'python', label: 'Python', line: (v) => `\`afd\` ${v} on PyPI` },
	{ id: 'rust', label: 'Rust', line: (v) => `\`afd\` ${v} on crates.io` },
	{ id: 'cpp', label: 'C++', line: (v) => `git tag \`cpp-v${v}\`` },
]);

/** What each stamped file must carry; `site/` relative to the repository root. */
export const STAMPED_FILES = Object.freeze({
	'site/index.html': ['elements', 'cppTag', 'skillPin'],
	'site/llms.txt': ['block', 'cppTag', 'skillPin'],
	'site/js/runtime.js': ['cppTag', 'skillPin'],
});

const BLOCK = /(<!-- stamped:versions:start -->\n)[\s\S]*?(<!-- stamped:versions:end -->)/;
const ELEMENT = /(data-afd-version="([^"]*)"[^>]*>)[^<]*/g;
const CPP_TAG = /(GIT_TAG cpp-v)[0-9][0-9A-Za-z.+-]*/g;
const SKILL_PIN = /(skills\/afd#@lushly-dev\/afd-core@)[0-9][0-9A-Za-z.+-]*/g;

/** The `llms.txt` block, one line per implementation. */
export function renderLlmsBlock(versions) {
	const lines = ['Current releases, read from each registry when afd.dev was last deployed:'];
	for (const { id, label, line } of IMPLEMENTATIONS)
		lines.push(`- ${label}: ${line(versions[id])}`);
	return `${lines.join('\n')}\n`;
}

/**
 * Stamps `versions` (`{ typescript, python, rust, cpp }`, each a bare semver) into `text`, doing
 * only the `kinds` given. Returns `{ text, errors }`; an error names a kind the file no longer
 * carries or an element naming an unknown implementation.
 */
export function stamp(text, versions, kinds, file = 'text') {
	const errors = [];
	let out = text;
	const replaceAll = (pattern, replacer, kind, what) => {
		let count = 0;
		out = out.replace(pattern, (...match) => {
			count += 1;
			return replacer(...match);
		});
		if (count === 0) errors.push(`${file}: no ${what} found to stamp (${kind})`);
	};
	for (const kind of kinds) {
		if (kind === 'elements') {
			const seen = new Set();
			replaceAll(
				ELEMENT,
				(whole, open, id) => {
					if (!Object.hasOwn(versions, id)) {
						errors.push(`${file}: data-afd-version="${id}" names no implementation`);
						return whole;
					}
					seen.add(id);
					return `${open}v${versions[id]}`;
				},
				kind,
				'data-afd-version element'
			);
			for (const { id } of IMPLEMENTATIONS)
				if (seen.size > 0 && !seen.has(id))
					errors.push(`${file}: no data-afd-version="${id}" element`);
		} else if (kind === 'block') {
			if (!BLOCK.test(out))
				errors.push(`${file}: no stamped:versions block found to stamp (block)`);
			else
				out = out.replace(BLOCK, (_, start, end) => `${start}${renderLlmsBlock(versions)}${end}`);
		} else if (kind === 'cppTag') {
			replaceAll(CPP_TAG, (_, prefix) => `${prefix}${versions.cpp}`, kind, 'GIT_TAG cpp-v pin');
		} else if (kind === 'skillPin') {
			replaceAll(
				SKILL_PIN,
				(_, prefix) => `${prefix}${versions.typescript}`,
				kind,
				'@lushly-dev/afd-core skill pin'
			);
		} else errors.push(`${file}: unknown stamp kind ${kind}`);
	}
	return { text: out, errors };
}

/** The highest stable `cpp-v<semver>` tag in `git ls-remote --tags` output, as a bare version. */
export function newestCppTag(lsRemote) {
	const versions = lsRemote
		.split('\n')
		.map((line) => line.match(/\trefs\/tags\/cpp-v([^\s^]+)$/)?.[1])
		.filter((version) => version && semver.valid(version) && !semver.prerelease(version));
	return versions.sort(semver.rcompare)[0];
}

async function fetchJson(url) {
	const response = await fetch(url, {
		// crates.io asks automated clients to name themselves and where to find them.
		headers: {
			'user-agent': 'afd-site-stamp (https://github.com/lushly-dev/afd)',
			accept: 'application/json',
		},
		signal: AbortSignal.timeout(20_000),
	});
	if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
	return response.json();
}

function lsRemoteTags() {
	return execFileSync('git', ['ls-remote', '--tags', '--refs', 'origin', 'cpp-v*'], {
		cwd: REPO_ROOT,
		encoding: 'utf8',
	});
}

/**
 * Reads each implementation's live version. `getJson`, `lsRemote` and `retryDelayMs` are
 * injectable for tests. A source that throws is tried `attempts` times, so a brief registry error
 * does not hold back a deploy. Returns `{ versions, errors }`; an implementation that could not be
 * read is an error, not a guess.
 */
export async function readVersions({
	getJson = fetchJson,
	lsRemote = lsRemoteTags,
	attempts = 3,
	retryDelayMs = 3_000,
} = {}) {
	const versions = {};
	const errors = [];
	const withRetry = async (source) => {
		for (let attempt = 1; ; attempt += 1) {
			try {
				return await source();
			} catch (error) {
				if (attempt >= attempts) throw error;
				await new Promise((done) => setTimeout(done, retryDelayMs * attempt));
			}
		}
	};
	const read = async (id, source, pick) => {
		try {
			const version = pick(await withRetry(source));
			if (!version || !semver.valid(version))
				errors.push(`${id}: ${source.label} gave no usable version (${version ?? 'none'})`);
			else versions[id] = version;
		} catch (error) {
			errors.push(`${id}: ${source.label} could not be read: ${error.message}`);
		}
	};
	const npm = () => getJson('https://registry.npmjs.org/@lushly-dev%2Fafd-core');
	npm.label = 'npm';
	const pypi = () => getJson('https://pypi.org/pypi/afd/json');
	pypi.label = 'PyPI';
	const crates = () => getJson('https://crates.io/api/v1/crates/afd');
	crates.label = 'crates.io';
	const tags = async () => lsRemote();
	tags.label = 'the cpp-v tags';
	await read('typescript', npm, (body) => body['dist-tags']?.latest);
	await read('python', pypi, (body) => body.info?.version);
	await read('rust', crates, (body) => body.crate?.max_stable_version);
	await read('cpp', tags, newestCppTag);
	return { versions, errors };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const check = process.argv.includes('--check');
	const { versions, errors } = await readVersions();
	// Stamp every file first and write only when all of them stamped, so a failure leaves site/
	// as it was rather than half-stamped.
	const writes = [];
	if (errors.length === 0) {
		for (const [file, kinds] of Object.entries(STAMPED_FILES)) {
			const path = join(REPO_ROOT, file);
			const before = readFileSync(path, 'utf8');
			const result = stamp(before, versions, kinds, file);
			errors.push(...result.errors);
			if (result.text !== before) writes.push({ file, path, text: result.text });
		}
	}
	if (errors.length === 0)
		for (const { file, path, text } of writes) {
			if (check) console.log(`${file}: would change`);
			else writeFileSync(path, text);
		}
	if (errors.length > 0) {
		for (const error of errors) console.error(`stamp-site-versions: ${error}`);
		console.error(
			'Nothing was published from an unconfirmed version. Rerun the deploy once the registry answers, or restore the marker the error names in site/.'
		);
		process.exit(1);
	}
	const summary = IMPLEMENTATIONS.map(({ label, id }) => `${label} ${versions[id]}`).join(', ');
	console.log(`stamp-site-versions: ${check ? 'read' : 'stamped'} ${summary}`);
}
