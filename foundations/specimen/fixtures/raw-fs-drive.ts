/**
 * Specimen's raw `/@fs/` handler (#4159) on real files, on any platform: `locate` puts another
 * drive's `project` folder in a temporary one, stripping a name's trailing dots and spaces as
 * Windows does, and the working directory is on another drive.
 */
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { keepRawFsDrive } from '../src/vite.js';

// Drives as variables: these Windows paths are the tests' subject, not a machine's.
export const [WORK_DRIVE, OTHER_DRIVE] = ['C', 'D'];
export const WORK = `${WORK_DRIVE}:\\work`;

export interface RawFsAnswer {
	/** `vite` when Vite's own handler was reached, `next` when the request passed on. */
	reached: string[];
	status?: number;
	headers: Record<string, unknown>;
	body?: string;
}

export interface RawFsBench {
	/** A request to the handler for `url`, as a Windows server whose working drive is `C`. */
	request(url: string, method?: string, windows?: boolean): Promise<RawFsAnswer>;
	/** The URL of a file in the other drive's project. */
	url(path: string): string;
	close(): Promise<void>;
}

/**
 * A project with `a.json`, a denied `.env`, a link to it, a link out of the allowed folder, an
 * `assets` directory and a denied `.env.d` one, served by Vite with `fs.allow` on the project.
 */
export async function rawFsBench(): Promise<RawFsBench> {
	const base = await realpath(await mkdtemp(join(tmpdir(), 'specimen-raw-fs-')));
	const project = join(base, 'project');
	await mkdir(join(project, 'assets'), { recursive: true });
	await writeFile(join(project, 'a.json'), '{"a":1}');
	await writeFile(join(project, '.env'), 'SECRET=hunter2\n');
	await writeFile(join(base, 'outside.txt'), 'hunter2\n');
	// Windows refuses a symbolic link without Developer Mode: then only the link test fails.
	await symlink(join(project, '.env'), join(project, 'linked.txt')).catch(() => {});
	await symlink(join(base, 'outside.txt'), join(project, 'away.txt')).catch(() => {});
	await mkdir(join(project, '.env.d'));
	const server = await createServer({
		root: project,
		configFile: false,
		logLevel: 'silent',
		server: {
			middlewareMode: true,
			ws: false,
			headers: { 'X-Bench': 'specimen' },
			fs: { allow: [project], deny: ['.env', '.env.*'] },
		},
	});
	const prefix = `${OTHER_DRIVE}:/project`;
	return {
		url: (path) => `/@fs/${prefix}/${path}`,
		async request(url, method = 'GET', windows = true) {
			const answer: RawFsAnswer = { reached: [], headers: {} };
			const vite = (_req: unknown, _res: unknown, next: () => void) => {
				answer.reached.push('vite');
				next();
			};
			Object.defineProperty(vite, 'name', { value: 'viteServeRawFsMiddleware' });
			const stack = [{ route: '', handle: vite }];
			const found = keepRawFsDrive({ config: server.config, middlewares: { stack } } as never, {
				windows,
				cwd: () => WORK,
				locate: (file) => join(project, file.slice(prefix.length).replace(/[. ]+(?=\/|$)/g, '')),
			});
			if (!found) throw new Error('The stand-in for Vite’s raw handler was not found.');
			await new Promise<void>((done) => {
				const res = {
					statusCode: 200,
					headersSent: false,
					setHeader: (name: string, value: unknown) => {
						answer.headers[name.toLowerCase()] = value;
					},
					end: (body?: Buffer | string) => {
						answer.status = res.statusCode;
						if (body !== undefined) answer.body = String(body);
						done();
					},
				};
				stack[0]?.handle(
					{ method, url } as IncomingMessage,
					res as unknown as ServerResponse,
					() => {
						answer.reached.push('next');
						done();
					}
				);
			});
			return answer;
		},
		async close() {
			await server.close();
			await rm(base, { recursive: true, force: true, maxRetries: 10 });
		},
	};
}
