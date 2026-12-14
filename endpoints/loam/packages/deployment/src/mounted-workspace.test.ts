import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createWorkspaceFile } from './mounted-workspace.js';

it('creates only inside the granted folder, without following links', async () => {
	const root = await mkdtemp(join(tmpdir(), 'loam-grant-'));
	try {
		await mkdir(join(root, 'exports'));
		if (process.platform !== 'linux') {
			await expect(
				createWorkspaceFile(root, { 'dev.loam/workspaceFolder': 'exports' }, 'image.png', 'bytes')
			).rejects.toThrow();
			await expect(readFile(join(root, 'exports', 'image.png'))).rejects.toMatchObject({
				code: 'ENOENT',
			});
			return;
		}
		await mkdir(join(root, 'other'));
		const outside = join(root, 'other', 'file');
		await writeFile(outside, 'untouched');
		await symlink(outside, join(root, 'exports', 'link'));
		await symlink(join(root, 'other'), join(root, 'alias'));
		const meta = { 'dev.loam/workspaceFolder': 'exports' };
		for (const folder of [undefined, '', '..', '../other', '/tmp', 'alias', 'exports/../other']) {
			await expect(
				createWorkspaceFile(root, { 'dev.loam/workspaceFolder': folder }, 'new', 'bad')
			).rejects.toThrow();
		}
		for (const name of ['../other/file', outside, 'link', '..', 'a/b', 'a\\b']) {
			await expect(createWorkspaceFile(root, meta, name, 'bad')).rejects.toThrow();
			expect(await readFile(outside, 'utf8')).toBe('untouched');
		}
		await createWorkspaceFile(root, meta, 'image.png', 'bytes');
		expect(await readFile(join(root, 'exports', 'image.png'), 'utf8')).toBe('bytes');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
