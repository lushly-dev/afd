/** Node adapter for a mounted server. Only pass metadata from the authenticated shell connection. */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isWorkspaceFolder } from '@lushly-dev/loam-manifest/validate';

/**
 * Create a new export below a server-owned workspace root. The root and its ancestors are trusted.
 * Pin each directory before opening the next component, so a substituted symlink cannot redirect
 * the write. Exclusive creation also refuses existing files, including hard links.
 */
export async function createWorkspaceFile(
	root: string,
	meta: Readonly<Record<string, unknown>>,
	name: string,
	bytes: string | Uint8Array
): Promise<void> {
	const folder = meta['dev.loam/workspaceFolder'];
	if (
		process.platform !== 'linux' ||
		!Object.hasOwn(meta, 'dev.loam/workspaceFolder') ||
		typeof name !== 'string' ||
		!isWorkspaceFolder(folder) ||
		!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,254}$/.test(name)
	)
		throw new Error('A confined workspace folder and file name are required');
	const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY;
	const directories = [await open(root, flags)];
	try {
		const child = (part: string) => `/proc/self/fd/${directories.at(-1)?.fd}/${part}`;
		for (const part of folder.split('/')) directories.push(await open(child(part), flags));
		const file = await open(child(name), 'wx', 0o600);
		try {
			await file.writeFile(bytes);
		} finally {
			await file.close();
		}
	} finally {
		await Promise.all(directories.map((directory) => directory.close()));
	}
}
