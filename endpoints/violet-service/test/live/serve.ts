/**
 * Starts endpoints/violet-service as a real HTTP process for the live gate (#3714):
 * `pnpm -F @lushly-dev/violet-api live:serve`.
 *
 * Creates a database for the run on VIOLET_TEST_POSTGRES_URL's server, applies the
 * service's migrations to it, then serves the production entry (src/vercel.ts, which
 * reads its configuration from process.env as a deployment does) on 127.0.0.1 over the
 * Neon driver, through the same local WebSocket proxy the stores job's suites use
 * (../neon-local.test-support.ts). It seeds LIVE_NODES through its own REST routes with
 * the admin key, prints `VIOLET_LIVE_URL=<url>` once seeded, and drops the database on
 * SIGTERM or SIGINT, or when seeding fails.
 *
 * VIOLET_LIVE_PORT picks the port (default 0: any free port, named in the printed URL).
 */
import { type IncomingHttpHeaders, type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';
import '../neon-local.test-support.js';
import { resetDatabase } from '../../src/middleware/context.js';
import { runNeonMigrations } from '../../src/storage/migrations.js';
import { LIVE_KEYS, LIVE_NODES, LIVE_URL_ENV } from './fixture.js';

const serverUrl = process.env.VIOLET_TEST_NEON_DATABASE_URL;
if (!serverUrl) {
	throw new Error(
		'live:serve needs VIOLET_TEST_POSTGRES_URL with VIOLET_NEON_LOCAL_PROXY=1 (or VIOLET_TEST_NEON_DATABASE_URL)',
	);
}

const dbName = `violet_live_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
const dbUrl = new URL(serverUrl);
dbUrl.pathname = `/${dbName}`;

async function admin(sql: string): Promise<void> {
	const client = createNeonPostgresClient(serverUrl as string);
	try {
		await client.query(sql);
	} finally {
		await client.close();
	}
}

let server: Server | undefined;
let stopping = false;
/** Stops serving, closes the service's pools, drops the run's database and exits. Runs once. */
async function stop(code: number): Promise<void> {
	if (stopping) return;
	stopping = true;
	if (server?.listening) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server?.close(() => resolve()));
	}
	try {
		// The service's pools hold connections to the run's database: close them before dropping it.
		await resetDatabase();
	} catch (error) {
		console.error(
			'[live:serve] closing the pools failed:',
			error instanceof Error ? error.message : error,
		);
	} finally {
		await admin(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
	}
	process.exit(code);
}
function failed(step: string, error: unknown): Promise<void> {
	console.error(`[live:serve] ${step}:`, error instanceof Error ? error.message : error);
	return stop(1);
}

await admin(`CREATE DATABASE ${dbName}`);
// From here every exit drops the database, a stop during startup included.
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));
try {
	await runNeonMigrations(dbUrl.toString());
} catch (error) {
	await failed('migrations failed', error);
}

// The deployment's own configuration path: getProcessEnvBindings() reads these per request.
process.env.ENVIRONMENT = 'production';
process.env.VIOLET_NEON_DATABASE_URL = dbUrl.toString();
process.env.VIOLET_API_KEYS_JSON = JSON.stringify(
	Object.entries(LIVE_KEYS).map(([name, key]) => ({
		token: key.token,
		data: {
			id: `live-gate-${name}`,
			name: `Live gate ${name}`,
			createdAt: new Date().toISOString(),
			scopes: key.scopes,
			...('node' in key ? { node: key.node, origins: key.origins } : {}),
		},
	})),
);
const handler = await import('../../src/vercel.js').then(
	(entry) => entry.default,
	(error: unknown) => failed('loading the service failed', error).then(() => process.exit(1)),
);

function toFetchHeaders(source: IncomingHttpHeaders): Headers {
	const headers = new Headers();
	for (const [name, value] of Object.entries(source)) {
		if (Array.isArray(value)) for (const item of value) headers.append(name, item);
		else if (value !== undefined) headers.set(name, value);
	}
	return headers;
}

server = createServer(async (req, res) => {
	try {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
		const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
		const response = await handler.fetch(
			new Request(url, { method: req.method, headers: toFetchHeaders(req.headers), body }),
		);
		res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
		res.end(Buffer.from(await response.arrayBuffer()));
	} catch (error) {
		console.error('[live:serve] request failed:', error);
		res.writeHead(500);
		res.end('Internal server error');
	}
});

const port = Number(process.env.VIOLET_LIVE_PORT ?? 0);
try {
	await new Promise<void>((resolve, reject) => {
		server?.once('error', reject);
		server?.listen(port, '127.0.0.1', resolve);
	});
} catch (error) {
	await failed(`cannot listen on 127.0.0.1:${port}`, error);
}
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// Seed through the listening server, so a seed failure is a failure of the running service.
async function seed(method: 'POST' | 'PUT', path: string, body: unknown): Promise<unknown> {
	const res = await fetch(`${baseUrl}${path}`, {
		method,
		headers: { 'Content-Type': 'application/json', 'X-API-Key': LIVE_KEYS.admin.token },
		body: JSON.stringify(body),
	});
	if (!res.ok) throw new Error(`seed ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
	return res.json();
}

try {
	for (const node of Object.values(LIVE_NODES)) {
		const created = (await seed('POST', '/api/v1/nodes', {
			name: node.id,
			type: node.type,
			...('parentId' in node ? { parentId: node.parentId } : {}),
		})) as { data?: { node?: { id?: string } } };
		if (created.data?.node?.id !== node.id) {
			throw new Error(`seed: expected node id ${node.id}, got ${created.data?.node?.id}`);
		}
		for (const [token, value] of Object.entries(node.tokens)) {
			await seed('POST', `/api/v1/nodes/${node.id}/tokens`, { token, value });
		}
		for (const [token, value] of Object.entries('overrides' in node ? node.overrides : {})) {
			await seed('PUT', `/api/v1/nodes/${node.id}/tokens/${token}`, { value });
		}
	}
} catch (error) {
	await failed('seed failed', error);
}

console.log(`${LIVE_URL_ENV}=${baseUrl}`);
