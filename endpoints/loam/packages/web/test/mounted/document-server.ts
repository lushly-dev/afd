/**
 * A connected app's server that keeps documents of its own (D263), for `browser/documents/connected.test.ts`: a real
 * `createMcpHandler` whose one command lists what it holds in the project the call came from, `dev.loam/scope`. A test
 * changes what it holds behind Loam's back, answers in its place, or takes it off the network and brings it back.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { success } from '@lushly-dev/afd-core';
import { createMcpHandler, defineCommand } from '@lushly-dev/afd-server';
import { z } from 'zod';

export interface Clip {
	id: string;
	title: string;
	updatedAt?: string;
}

export interface DocumentServer {
	url: string;
	/** What it holds, by project id. */
	held: Map<string, Clip[]>;
	/** What its list answers with instead, while set. */
	answer: Record<string, unknown> | undefined;
	/** How many times it was asked. */
	asked: number;
	stop(): Promise<void>;
	start(): Promise<void>;
}

export async function startDocumentServer(): Promise<DocumentServer> {
	const handler = createMcpHandler({
		name: 'loam-document-fixture',
		version: '0.0.0',
		commands: [
			defineCommand({
				name: 'clip-list',
				description: 'List the clips of a project',
				mutation: false,
				expose: { mcp: true, palette: true, agent: true },
				input: z.object({}),
				async handler(_input, context) {
					fixture.asked++;
					const { project } = (context as { scope?: { project?: string } }).scope ?? {};
					return success(fixture.answer ?? { clips: fixture.held.get(project ?? '') ?? [] });
				},
			}),
		] as never,
		contextFields: [
			{
				name: 'scope',
				meta: 'dev.loam/scope',
				schema: z.object({ workspace: z.string(), project: z.string().optional() }),
			},
		],
		host: '127.0.0.1',
		toolStrategy: 'hybrid',
		firstClassTools: ['clip-list'],
		bootstrap: true,
	});
	let server: Server | undefined;
	let port = 0;
	const fixture: DocumentServer = {
		url: '',
		held: new Map(),
		answer: undefined,
		asked: 0,
		async start() {
			const made = createServer((incoming, outgoing) => handler(incoming, outgoing));
			// The same port each time, which the deployment names.
			await new Promise<void>((done) => made.listen(port, '127.0.0.1', done));
			({ port } = made.address() as AddressInfo);
			server = made;
		},
		async stop() {
			const was = server;
			server = undefined;
			was?.closeAllConnections();
			await new Promise<void>((done) => (was ? was.close(() => done()) : done()));
		},
	};
	await fixture.start();
	fixture.url = `http://127.0.0.1:${port}/mcp`;
	return fixture;
}
