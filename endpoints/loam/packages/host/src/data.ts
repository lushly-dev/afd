/**
 * @fileoverview The data directory (phase 6 specification, section 4): created 0700, and the written site
 * at `<data>/public/site`, with nothing else under `public/`. The site is written by `writeDeployment`
 * without `mountsOut`, since that file would hold the bearers' values (3.3); the mounts stay in memory.
 */

import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
	type DeploymentAnalysis,
	type WriteDeploymentResult,
	writeDeployment,
} from '@lushly-dev/loam-deployment';
import { restrictAcls } from './acl.js';

export const PUBLIC_DIRECTORY = 'public';
export const SITE_DIRECTORY = join(PUBLIC_DIRECTORY, 'site');
/** Private host-only directory for hosted app skill files (phase 8 specification, 2.2, T1): never served by `serveSite`. */
export const SKILLS_DIRECTORY = 'skills';

/**
 * Creates the data directory 0700 when it is missing, and on Windows makes the one it created private
 * by ACL, since a new directory inherits its parent's. Its mode or ACL, when it exists, is the check's.
 */
export async function ensureDataDirectory(data: string): Promise<void> {
	const created = await mkdir(data, { recursive: true, mode: 0o700 });
	if (created !== undefined && process.platform === 'win32') restrictAcls([data]);
}

const CHMOD_CONCURRENCY = 8;

/** Every file 0600 and every directory 0700, below `directory` and itself. */
export async function makePrivate(directory: string): Promise<void> {
	const files: string[] = [];
	const dirs: string[] = [directory];
	while (dirs.length > 0) {
		const current = dirs.pop() as string;
		await chmod(current, 0o700);
		for (const entry of await readdir(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) {
				dirs.push(path);
			} else if (entry.isFile()) {
				files.push(path);
			}
		}
	}
	if (files.length === 0) return;
	let cursor = 0;
	let failed = false;
	let firstError: unknown;
	const worker = async () => {
		while (!failed && cursor < files.length) {
			const file = files[cursor++];
			if (!file) break;
			try {
				await chmod(file, 0o600);
			} catch (error) {
				if (!failed) {
					failed = true;
					firstError = error;
				}
				break;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(CHMOD_CONCURRENCY, files.length) }, worker));
	if (failed) throw firstError;
}

/**
 * Writes the deployment into `<data>/public/site`, replacing whatever `public/` held. The caller holds
 * the lock, so no other process reads or writes it meanwhile.
 */
export async function writeSite(options: {
	data: string;
	deployment: string;
	dist: string;
	/** The development profile's sandbox origin, written in place of the file's (5.1). */
	sandboxOrigin?: string;
	/** Optional precomputed hosted analysis matching `deployment` and `sandboxOrigin`. */
	analysis?: DeploymentAnalysis;
}): Promise<WriteDeploymentResult & { site: string; skills: string }> {
	const publicDirectory = join(options.data, PUBLIC_DIRECTORY);
	const site = join(options.data, SITE_DIRECTORY);
	const skills = join(options.data, SKILLS_DIRECTORY);
	await rm(publicDirectory, { recursive: true, force: true });
	await mkdir(publicDirectory, { mode: 0o700 });
	// Private before anything is written in it, so every file inherits that: on Windows a file takes
	// its directory's ACL when it is created, and a later change to the directory does not reach it.
	if (process.platform === 'win32') restrictAcls([publicDirectory]);
	const written = await writeDeployment({
		config: options.deployment,
		dist: options.dist,
		out: site,
		skillsOut: skills,
		// `--host hosted` (3.3): the projection names the hosted server; `loam-host` serves nothing else.
		host: 'hosted',
		...(options.sandboxOrigin === undefined ? {} : { sandboxOrigin: options.sandboxOrigin }),
		...(options.analysis === undefined ? {} : { analysis: options.analysis }),
	});
	if (written.ok) {
		await makePrivate(publicDirectory);
		if (existsSync(skills)) {
			if (process.platform === 'win32') restrictAcls([skills]);
			await makePrivate(skills);
		}
	}
	return { ...written, site, skills };
}
