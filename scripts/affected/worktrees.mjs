/** AFD can share its directory with a linked checkout of a different repository (#5381). */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

function marker(file) {
	const stat = lstatSync(file);
	if (!stat.isFile() || stat.size > 8192) return null;
	const line = readFileSync(file, 'utf8').replace(/\r?\n$/, '');
	return /[\r\n\0\uFFFD]/.test(line) ? null : line;
}

function linked(git, path) {
	try {
		if (/[\r\n\uFFFD]/.test(path)) return false;
		const root = realpathSync(git(['rev-parse', '--show-toplevel']).trimEnd());
		const dir = join(root, path);
		if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) return false;
		const file = join(dir, '.git');
		const line = marker(file);
		if (!line?.startsWith('gitdir: ')) return false;

		// Check both pointers. A copied .git file can make rev-parse report the copy as
		// the top level even though the registered worktree lives somewhere else.
		const admin = realpathSync(resolve(dir, line.slice(8)));
		const parent = realpathSync(
			git(['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd()
		);
		if (admin.startsWith(parent + sep) || admin.startsWith(root + sep)) return false;
		const back = marker(join(admin, 'gitdir'));
		if (!back) return false;
		const pointer = resolve(admin, back);
		if (!lstatSync(pointer).isFile() || realpathSync(pointer) !== file) return false;

		// Never let a hook's GIT_DIR, index or work tree select the outer repository.
		const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
		const [top, actual, common, head, extra] = execFileSync(
			'git',
			[
				'rev-parse',
				'--path-format=absolute',
				'--show-toplevel',
				'--absolute-git-dir',
				'--git-common-dir',
				'--verify',
				'HEAD^{commit}',
			],
			{
				cwd: dir,
				env: { ...env, GIT_NO_LAZY_FETCH: '1' },
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
			}
		)
			.trimEnd()
			.split(/\r?\n/);
		return (
			!extra &&
			/^[0-9a-f]{40,64}$/.test(head) &&
			realpathSync(top) === dir &&
			realpathSync(actual) === admin &&
			realpathSync(common) !== parent &&
			dirname(admin) === join(realpathSync(common), 'worktrees')
		);
	} catch {
		return false;
	}
}

const fold = (path) => path.normalize().toLowerCase();
export function collision(roots, names) {
	const paths = names.split('\0').filter(Boolean).map(fold);
	return roots.find((root) => {
		const dir = fold(root);
		return paths.some(
			(path) => path === dir || path.startsWith(`${dir}/`) || dir.startsWith(`${path}/`)
		);
	});
}

// With -uall Git expands ordinary directories, leaving a trailing slash only for
// embedded repositories. Never exempt the containing directory or a tracked path.
export function foreignRoots(git, untracked) {
	const candidates = untracked
		.filter((path) => path.endsWith('/'))
		.map((path) => path.slice(0, -1))
		.filter((path) => linked(git, path));
	if (!candidates.length) return [];
	const tracked =
		git(['ls-files', '--cached', '-z']) + git(['ls-tree', '-r', '-z', '--name-only', 'HEAD']);
	return candidates.filter((path) => !collision([path], tracked));
}

export function checkoutStatus(git) {
	const entries = git([
		'--no-optional-locks',
		'status',
		'--porcelain',
		'-z',
		'--no-renames',
		'--untracked-files=all',
		'--ignore-submodules=none',
	])
		.split('\0')
		.filter(Boolean);
	const roots = foreignRoots(
		git,
		entries.filter((line) => line.startsWith('?? ')).map((line) => line.slice(3))
	);
	const excluded = new Set(roots.map((path) => `?? ${path}/`));
	const dirty = entries.filter((line) => !excluded.has(line));
	// Status can omit the nested repository entirely when a tracked file under
	// it has the same bytes. -d includes gitlinks. Check staged additions too.
	const root = git(['rev-parse', '--show-toplevel']).trimEnd();
	const directories = new Set(
		git(['ls-tree', '-rd', '-z', '--name-only', 'HEAD']).split('\0').filter(Boolean)
	);
	for (const line of dirty) {
		let path = line.slice(3);
		if (line.startsWith('?? ') && !path.endsWith('/')) continue;
		while (path) {
			directories.add(path);
			path = path.slice(0, Math.max(0, path.lastIndexOf('/')));
		}
	}
	const conflicts = [...directories].filter((path) => existsSync(join(root, path, '.git')));
	return { roots, dirty, conflicts };
}

export function snapshotPaths(git) {
	const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0');
	return [':/', ...foreignRoots(git, untracked).map((path) => `:(top,exclude,literal)${path}`)];
}

export function cleanCheckout(git) {
	const { dirty, conflicts } = checkoutStatus(git);
	return !dirty.length && !conflicts.length;
}
