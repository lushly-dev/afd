/**
 * Test-only HTTP-to-stdio MCP bridge for stock `@lushly-dev/violet-server` (`dist/bin.js`, `violet-mcp`),
 * so Chromium's local-HTTP mount harness exercises the exact unmodified stock Violet binary over JSON-RPC
 * without adding any Loam-specific code to `foundations/violet/` or `endpoints/violet-server/` (P5-B8).
 */

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { appPack } from '@lushly-dev/loam-cli';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const VIOLET_SERVER_BIN = resolve(HERE, '../../../../../violet-server/dist/bin.js');
export const VIOLET_APP_DIR = resolve(HERE, './apps/violet');

export interface VioletHttpBridge {
	readonly url: string;
	readonly bin: string;
	close(): Promise<void>;
}

/** Pack the headless `violet` mounted manifest into a temporary package directory. */
export async function packVioletMounted(): Promise<string> {
	const out = join(await mkdtemp(join(tmpdir(), 'loam-pack-violet-')), 'package');
	const result = await appPack({ dir: VIOLET_APP_DIR, out });
	if (!result.out) throw new Error(JSON.stringify(result.report.refusals));
	return out;
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolveBody, reject) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

/**
 * Spawn stock `endpoints/violet-server/dist/bin.js --memory` over stdio and expose a loopback
 * Streamable HTTP `/mcp` endpoint that forwards raw JSON-RPC requests 1:1 to stdin/stdout.
 */
export async function startVioletHttpBridge(): Promise<VioletHttpBridge> {
	if (!existsSync(VIOLET_SERVER_BIN)) {
		throw new Error(
			`Stock violet-server binary not found at ${VIOLET_SERVER_BIN}. Run: pnpm -F @lushly-dev/violet-server build`
		);
	}
	const child: ChildProcessWithoutNullStreams = spawn(
		process.execPath,
		[VIOLET_SERVER_BIN, '--memory'],
		{ stdio: ['pipe', 'pipe', 'pipe'] }
	);

	const pending = new Map<
		string | number,
		{ resolve: (line: string) => void; reject: (err: Error) => void }
	>();
	const rl = createInterface({ input: child.stdout });
	rl.on('line', (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		try {
			const msg = JSON.parse(trimmed) as { id?: string | number };
			if (msg.id !== undefined && pending.has(msg.id)) {
				const waiter = pending.get(msg.id);
				pending.delete(msg.id);
				waiter?.resolve(trimmed);
			}
		} catch {
			// Ignore non-JSON diagnostic lines if any.
		}
	});
	child.on('exit', (code) => {
		for (const waiter of pending.values()) {
			waiter.reject(new Error(`violet-mcp exited (${code ?? 'signal'})`));
		}
		pending.clear();
	});

	const forward = (raw: string): Promise<string | null> => {
		const parsed = JSON.parse(raw) as { id?: string | number; method?: string };
		if (parsed.id === undefined) {
			child.stdin.write(`${raw}\n`);
			return Promise.resolve(null);
		}
		return new Promise<string>((resolveReply, rejectReply) => {
			pending.set(parsed.id as string | number, {
				resolve: resolveReply,
				reject: rejectReply,
			});
			child.stdin.write(`${raw}\n`);
		});
	};

	const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		if (req.url !== '/mcp') {
			res.writeHead(404);
			res.end();
			return;
		}
		if (req.method !== 'POST') {
			res.writeHead(405);
			res.end();
			return;
		}
		try {
			const body = await readBody(req);
			const reply = await forward(body);
			if (reply === null) {
				res.writeHead(202);
				res.end();
				return;
			}
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(reply);
		} catch {
			res.writeHead(502, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'Bridge request failed' }));
		}
	});

	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		bin: VIOLET_SERVER_BIN,
		async close() {
			rl.close();
			if (!child.killed) child.kill('SIGTERM');
			await new Promise<void>((done) => {
				server.closeAllConnections();
				server.close(() => done());
			});
		},
	};
}
