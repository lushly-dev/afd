/**
 * "Pictures", a connected app served over MCP by a real AFD server, in a deployment of its own: what the browser tests of
 * agents and connected apps work with.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { success } from '@lushly-dev/afd-core';
import { createMcpHandler, defineCommand } from '@lushly-dev/afd-server';
import { appPack } from '@lushly-dev/loam-cli';
import { z } from 'zod';
import { type DeploymentSite, serveDeployment } from '../browser/harness';

const MANIFEST = `manifest_version = 5
protocol = 1

[plugin]
id = "pictures"
title = "Pictures"
version = "0.1.0"
description = "Makes and keeps pictures."
kind = "mounted"
domains = ["pictures"]

[mount]
prefix = "pictures"
transport = "http"

[[mount.tools]]
tool = "picture-list"
effects = ["inspect"]

[[mount.tools]]
tool = "picture-make"
effects = ["external", "store-write"]
sends = false

[[mount.tools]]
tool = "picture-delete"
effects = ["store-write"]
acts_on = "picture"
`;

/** Pictures' site, and the commands its server ran. */
export interface PicturesSite {
	site: DeploymentSite;
	ran: string[];
	stop(): Promise<void>;
}

export async function servePictures(): Promise<PicturesSite> {
	const ran: string[] = [];
	const command = (name: string, extra: { mutation: boolean; destructive?: boolean }) =>
		defineCommand({
			name,
			description: `The app's ${name}`,
			...extra,
			expose: { mcp: true, palette: true, agent: true },
			input: z.object({ picture: z.string().optional() }),
			async handler() {
				ran.push(name);
				return success({ done: name });
			},
		});
	const directory = await mkdtemp(join(tmpdir(), 'loam-trusted-'));
	const app = join(directory, 'app');
	await mkdir(app);
	await writeFile(join(app, 'loam-app.toml'), MANIFEST);
	const out = join(directory, 'package');
	const packed = await appPack({ dir: app, out });
	if (!packed.out) throw new Error(JSON.stringify(packed.report.refusals));
	const handler = createMcpHandler({
		name: 'loam-trusted-fixture',
		version: '0.0.0',
		commands: [
			command('picture-list', { mutation: false }),
			command('picture-make', { mutation: true }),
			command('picture-delete', { mutation: true, destructive: true }),
		] as never,
		host: '127.0.0.1',
		bootstrap: true,
	});
	const server = createServer((incoming, outgoing) => void handler(incoming, outgoing));
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	const stop = async () => {
		await site.close();
		await new Promise<void>((done) => {
			handler.dispose();
			server.closeAllConnections();
			server.close(() => done());
		});
		await rm(directory, { recursive: true, force: true });
	};
	const site = await serveDeployment({
		mounts: true,
		sandbox: true,
		config: [
			'deployment_version = 4',
			'',
			'[apps.pictures]',
			'app = "pictures"',
			`package = ${JSON.stringify(out)}`,
			'transport = "http"',
			'prefix = "pictures"',
			'audience = "team"',
			`url = "http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp"`,
			'',
			'[copilot]',
			'default = "test"',
			'',
			'[[copilot.providers]]',
			'id = "test"',
			'kind = "test"',
			'model = "scripted"',
		].join('\n'),
	});
	return { site, ran, stop };
}
