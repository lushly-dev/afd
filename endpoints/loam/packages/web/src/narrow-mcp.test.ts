import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	narrowMcpClient,
	narrowMcpCoreAuth,
	narrowMcpOAuth,
	narrowMcpPublicOAuth,
	narrowMcpToJsonSchema,
	narrowShimsBrowser,
} from '../scripts/narrow-mcp.mjs';

const require = createRequire(import.meta.url);
const CLIENT_ENTRY = require.resolve('@modelcontextprotocol/client');
const CLIENT_DIST = dirname(CLIENT_ENTRY);
const CORE_DIST = dirname(
	createRequire(CLIENT_ENTRY).resolve('@modelcontextprotocol/core/internal')
);

async function findChunk(dir: string, prefix: string): Promise<string> {
	const name = (await readdir(dir)).find(
		(entry) => entry.startsWith(prefix) && entry.endsWith('.mjs')
	);
	if (!name) throw new Error(`Missing ${prefix}*.mjs in ${dir}`);
	return join(dir, name);
}

describe('narrowing @modelcontextprotocol/client for Loam web', () => {
	it('replaces the default CfWorkerJsonSchemaValidator import with a fail-closed stub', async () => {
		const source = await readFile(join(CLIENT_DIST, 'shimsBrowser.mjs'), 'utf8');
		const narrowed = narrowShimsBrowser(source);
		expect(narrowed).not.toContain('cfWorkerProvider');
		expect(narrowed).toContain('narrow-mcp: DefaultJsonSchemaValidator is disabled');
		expect(() => narrowShimsBrowser('export const x = 1;')).toThrow(/shimsBrowser\.mjs changed/);
	});

	it('replaces the z.toJSONSchema fallback in the client src chunk', async () => {
		const source = await readFile(await findChunk(CLIENT_DIST, 'src-'), 'utf8');
		const narrowed = narrowMcpToJsonSchema(source);
		expect(narrowed).not.toContain('z.toJSONSchema(schema,');
		expect(narrowed).toContain('narrow-mcp: z.toJSONSchema is disabled');
		expect(() => narrowMcpToJsonSchema('export const x = 1;')).toThrow(
			/no longer calls z\.toJSONSchema/
		);
	});

	it('replaces OAuth regions in the public chunk while keeping UnauthorizedError and Client intact', async () => {
		const source = await readFile(await findChunk(CLIENT_DIST, 'public-'), 'utf8');
		const narrowed = narrowMcpPublicOAuth(source);
		expect(narrowed).not.toContain('pkce-challenge');
		expect(narrowed).toContain('class UnauthorizedError extends Error');
		expect(narrowed).toContain('//#region src/client/responseCache.ts');
		expect(narrowed).toContain('//#region src/client/client.ts');
		expect(() => narrowMcpPublicOAuth('export const x = 1;')).toThrow(/region layout changed/);
	});

	it('replaces OAuth schema definitions in @modelcontextprotocol/core auth chunk', async () => {
		const source = await readFile(await findChunk(CORE_DIST, 'auth-'), 'utf8');
		const narrowed = narrowMcpCoreAuth(source);
		expect(narrowed).not.toContain('z.object');
		expect(narrowed).toContain('narrow-mcp: OAuth schema is disabled');
		expect(narrowed).toContain('export {');
		expect(() => narrowMcpCoreAuth('export const x = 1;')).toThrow(/auth chunk changed/);
	});

	it('fails closed on authProvider, step-up and finishAuth in StreamableHTTPClientTransport', async () => {
		const source = await readFile(join(CLIENT_DIST, 'index.mjs'), 'utf8');
		const narrowed = narrowMcpOAuth(source);
		const regionStart = narrowed.indexOf('//#region src/client/streamableHttp.ts');
		const regionEnd = narrowed.indexOf('//#region src/fromJsonSchema.ts', regionStart);
		const streamableRegion = narrowed.slice(regionStart, regionEnd);
		expect(streamableRegion).toContain(
			'if (opts?.authProvider) throw new Error("narrow-mcp: authProvider is disabled'
		);
		expect(streamableRegion).not.toContain('adaptOAuthProvider(opts.authProvider');
		expect(streamableRegion).not.toContain('resolveAuthorizationCallbackParams(');
		expect(streamableRegion).not.toContain('extractWWWAuthenticateParams(');
		expect(() => narrowMcpOAuth('export const x = 1;')).toThrow(/authProvider branch changed/);
	});

	it('leaves unrelated files untouched', () => {
		const plugin = narrowMcpClient() as { transform(code: string, id: string): unknown };
		expect(plugin.transform('export const x = 1;', '/x/mount.ts')).toBeNull();
	});
});
