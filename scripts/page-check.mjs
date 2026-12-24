#!/usr/bin/env node
/**
 * Check a page you have just written: open it once in a browser and print what is wrong with it (its
 * errors, elements nothing defines, the accessibility rules it breaks) and the path of its picture.
 *
 *   node scripts/page-check.mjs foundations/fast-af/packages/violet-elements/src/draft.stories.ts
 *
 * The page is a story file, listed in no configuration. Name it first; the options after it are
 * `specimen page-check`'s, such as `--viewport 375x812`; `--help` lists them.
 *
 * It needs `pnpm install` and nothing built. What is missing it prepares, once: Specimen's CLI, the
 * workspace packages the page's own package imports, and Specimen's native host, which is built from
 * Rust in a full setup and downloaded here as published. A package that is built but out of date is not
 * rebuilt.
 */
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnTool } from './release/exec-tool.mjs';
import { asksForHelp, buildPackages, fail, prepareCli, REPO_ROOT } from './specimen-cli.mjs';
import { SPECIMEN_CLI } from './umbel-components.mjs';

const SPECIMEN = 'foundations/specimen';
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/**
 * Where a page belongs: its nearest package, whose dependencies it imports, and the root to open it in,
 * the nearest directory with a Specimen configuration, which says how its pages look, else that
 * package. Undefined for a file in no package below `repository`.
 */
export function projectOf(file, repository) {
	const above = [];
	for (let at = dirname(file); at.startsWith(repository + sep); at = dirname(at)) above.push(at);
	const nearest = (name) => above.find((at) => existsSync(join(at, name)));
	const owner = nearest('package.json');
	return owner && { owner, root: nearest('specimen.config.json') ?? owner };
}

/** Whether a package's entry point is there: an interrupted build leaves a directory without it. */
function isBuilt(at, { exports, main }) {
	const entry = exports?.['.']?.default ?? exports?.['.']?.import ?? main ?? 'dist';
	return existsSync(join(at, entry));
}

/** The workspace packages a package imports that have a build and no output yet. */
export function unbuiltDependencies(owner) {
	const { dependencies, devDependencies } = readJson(join(owner, 'package.json'));
	return Object.entries({ ...dependencies, ...devDependencies })
		.filter(([name, version]) => {
			const at = join(owner, 'node_modules', name);
			if (!version.startsWith('workspace:') || !existsSync(at)) return false;
			const manifest = readJson(join(at, 'package.json'));
			return manifest.scripts?.build !== undefined && !isBuilt(at, manifest);
		})
		.map(([name]) => name);
}

/** Where a host this script downloads is kept, by version, so another version is another file. */
export const hostCache = (repository, version, binary) =>
	join(repository, 'node_modules', '.cache', 'specimen-host', version, binary);

/**
 * The host to run: undefined when Specimen finds one itself, else the published one of this checkout's
 * version. It is kept out of `packages/host-*`, where Specimen's own tests would take it for a build.
 */
export function downloadedHost(
	{ hostBinaryName, hostBinaryPath, hostPackageName },
	repository = REPO_ROOT
) {
	try {
		hostBinaryPath();
		return undefined;
	} catch (error) {
		const name = hostPackageName();
		if (process.env.SPECIMEN_HOST_BINARY || !name) throw error;
		const { version } = readJson(join(repository, SPECIMEN, 'package.json'));
		const host = hostCache(repository, version, hostBinaryName());
		if (existsSync(host)) return host;
		mkdirSync(dirname(host), { recursive: true });
		const work = mkdtempSync(`${dirname(host)}-`);
		try {
			const options = ['--ignore-scripts', '--no-audit', '--no-fund', '--no-save'];
			const install = spawnTool(
				'npm',
				['install', '--prefix', work, ...options, `${name}@${version}`],
				{ cwd: work, encoding: 'utf8' }
			);
			const binary = join(work, 'node_modules', name, 'bin', hostBinaryName());
			if (install.status !== 0 || !existsSync(binary)) {
				process.stderr.write(install.stderr ?? '');
				throw new Error(
					`${name}@${version} could not be downloaded: ${install.error?.message ?? "npm's output is on stderr"}`
				);
			}
			chmodSync(binary, 0o755);
			// Whole or not at all, beside another check doing the same.
			try {
				renameSync(binary, host);
			} catch (error) {
				// Windows does not replace the other's host while it runs.
				if (!existsSync(host)) throw error;
			}
			return host;
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	}
}

async function main([page, ...options]) {
	if (asksForHelp([page, ...options]))
		return (
			prepareCli(', then run this command again') ??
			spawnSync(process.execPath, [join(REPO_ROOT, SPECIMEN_CLI), 'page-check', '--help'], {
				stdio: 'inherit',
			}).status ??
			1
		);
	if (page === undefined || page.startsWith('-'))
		return fail(
			'INVALID_INPUT',
			'No page was named',
			'Name the story file first: node scripts/page-check.mjs <page.stories.ts>'
		);
	const named = resolve(page);
	if (!existsSync(named))
		return fail('NOT_FOUND', `${page} does not exist`, 'Name the file from where you are.');
	const file = realpathSync(named);
	const project = projectOf(file, realpathSync(REPO_ROOT));
	if (!project)
		return fail(
			'NOT_FOUND',
			`${page} is in no package of this repository`,
			'Put the page in the package whose components it uses, beside its other stories.'
		);
	const unprepared = prepareCli(', then run this command again');
	if (unprepared !== undefined) return unprepared;
	const unbuilt = unbuiltDependencies(project.owner);
	const failed = unbuilt.length ? buildPackages(unbuilt) : undefined;
	if (failed !== undefined)
		return fail(
			'BUILD_FAILED',
			`${unbuilt.join(', ')} could not be built: ${failed}`,
			'Fix what stderr reports, then run this command again.'
		);
	let host;
	try {
		host = downloadedHost(
			await import(pathToFileURL(join(REPO_ROOT, SPECIMEN, 'dist', 'host.js')).href)
		);
	} catch (error) {
		return fail(
			'HOST_UNAVAILABLE',
			error.message,
			'Connect to the npm registry and run this again, or build the host with Rust: pnpm -F @lushly-dev/specimen build:host'
		);
	}
	const { status } = spawnSync(
		process.execPath,
		[
			join(REPO_ROOT, SPECIMEN_CLI),
			'--root',
			project.root,
			'page-check',
			relative(project.root, file),
			...options,
		],
		{
			stdio: 'inherit',
			env: { ...process.env, ...(host === undefined ? {} : { SPECIMEN_HOST_BINARY: host }) },
		}
	);
	return status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
	process.exitCode = await main(process.argv.slice(2));
