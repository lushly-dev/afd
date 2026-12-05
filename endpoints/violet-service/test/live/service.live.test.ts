/**
 * The live gate (#3714): the real clients against the service `serve.ts` started.
 *
 * Nothing here stubs `fetch`. violet-runtime makes its own requests, the `#3719` case also
 * uses real `fetch` to seed/mutate its test node and inspect raw `ETag`/`304` headers, the sync
 * case runs the "Fetch tokens from Violet" step of the tokens-sync.yml that `violet cicd setup`
 * writes, in bash with curl and jq, as GitHub Actions would, and the author case runs the Violet
 * CLI with `--service` and a key (#3715). Each case fails when the service is not running:
 * violet.yml's stores job runs this file a second time after stopping it and requires every case
 * to fail.
 *
 * Run with `pnpm -F @lushly-dev/violet-api test:live` and VIOLET_LIVE_URL set.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { type Token, VioletRuntime } from '@lushly-dev/violet-runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
	LIVE_IMPORT,
	LIVE_KEYS,
	LIVE_NODES,
	LIVE_OTHER_ORIGIN,
	LIVE_PAGE_ORIGIN,
	LIVE_URL_ENV,
} from './fixture.js';

const run = promisify(execFile);
const baseUrl = process.env[LIVE_URL_ENV] as string;
if (!baseUrl) {
	throw new Error(
		`${LIVE_URL_ENV} is not set: start the service with \`pnpm -F @lushly-dev/violet-api live:serve\` and pass the URL it prints`,
	);
}

const { base, dark } = LIVE_NODES;

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

/**
 * Node's fetch rejects with "fetch failed" and keeps the reason (ECONNREFUSED, a DNS error)
 * on `cause`, which Vitest's JSON report drops: name it in the message, where gate.mjs reads it.
 */
async function withCause<T>(request: Promise<T>): Promise<T> {
	try {
		return await request;
	} catch (error) {
		const cause = (error as { cause?: { code?: string; message?: string } }).cause;
		if (!cause) throw error;
		throw new Error(`${(error as Error).message}: ${cause.code ?? cause.message}`, {
			cause: error,
		});
	}
}

/** The built Violet CLI, as `npx violet` would run it. */
function violetCli(): string {
	const require = createRequire(import.meta.url);
	return join(dirname(require.resolve('@lushly-dev/violet-cli/package.json')), 'dist/bin.js');
}

function values(tokens: Token[]): Record<string, unknown> {
	return Object.fromEntries(tokens.map((token) => [token.id, token.value]));
}

describe('violet-runtime against the running service', () => {
	it('loads a node and switches to another over HTTP', async () => {
		const runtime = new VioletRuntime({
			nodeId: base.id,
			apiUrl: baseUrl,
			apiKey: LIVE_KEYS.runtime.token,
			// Every load and switch goes to the service, not the runtime's cache.
			cacheEnabled: false,
			timeout: 5_000,
		});
		const changes: unknown[] = [];
		runtime.on('theme:change', (data) => changes.push(data));

		const loaded = await withCause(runtime.load());
		expect(values(loaded)).toMatchObject(base.tokens);
		expect(runtime.getValue('color.surface')).toBe(base.tokens['color.surface']);
		expect(runtime.getCurrentNodeId()).toBe(base.id);

		const switched = await withCause(runtime.switchNode(dark.id));
		// The theme's own value, and the root's value it inherits, resolved by the service.
		expect(values(switched)).toMatchObject({
			'color.surface': dark.overrides['color.surface'],
			'color.brand': base.tokens['color.brand'],
		});
		expect(runtime.get('color.brand')?.resolvedAt).toBe(base.id);
		expect(runtime.get('color.surface')?.resolvedAt).toBe(dark.id);
		expect(runtime.getCurrentNodeId()).toBe(dark.id);
		expect(changes).toEqual([
			expect.objectContaining({
				type: 'theme:change',
				data: expect.objectContaining({ from: base.id, to: dark.id }),
			}),
		]);
	});

	it("loads and switches a theme with a page's key from its page, and is refused from another (#3631)", async () => {
		// A browser sets Origin on the runtime's request itself and a page's script cannot change it;
		// Node's fetch sets none, so this case adds it as the browser would, and nothing else
		const realFetch = globalThis.fetch;
		const fromPage = (origin: string): typeof fetch => {
			return (input, init) =>
				realFetch(input, {
					...init,
					headers: { ...(init?.headers as Record<string, string>), Origin: origin },
				});
		};
		const pageRuntime = () =>
			new VioletRuntime({
				nodeId: base.id,
				apiUrl: baseUrl,
				apiKey: LIVE_KEYS.page.token,
				cacheEnabled: false,
				timeout: 5_000,
			});

		try {
			globalThis.fetch = fromPage(LIVE_PAGE_ORIGIN);
			const runtime = pageRuntime();
			const loaded = await withCause(runtime.load());
			expect(values(loaded)).toMatchObject(base.tokens);
			const switched = await withCause(runtime.switchNode(dark.id));
			expect(values(switched)).toMatchObject({
				'color.surface': dark.overrides['color.surface'],
				'color.brand': base.tokens['color.brand'],
			});
			// The page's key is told each value at the node it asked for, not where it was set
			expect(runtime.get('color.brand')?.resolvedAt).toBe(dark.id);

			// The answer allows the page's origin, and a cache keeps it apart from other origins'
			const raw = await withCause(
				realFetch(`${baseUrl}/api/v1/nodes/${dark.id}/tokens`, {
					headers: { 'X-API-Key': LIVE_KEYS.page.token, Origin: LIVE_PAGE_ORIGIN },
				}),
			);
			expect(raw.status).toBe(200);
			expect(raw.headers.get('access-control-allow-origin')).toBe(LIVE_PAGE_ORIGIN);
			expect(raw.headers.get('vary')?.toLowerCase()).toContain('origin');
			expect(await raw.text()).not.toContain('ancestryChain');

			// From another site's page, the same runtime and key are refused before any node is read
			globalThis.fetch = fromPage(LIVE_OTHER_ORIGIN);
			await expect(pageRuntime().load()).rejects.toThrow('HTTP 403');
			const refused = await withCause(
				realFetch(`${baseUrl}/api/v1/nodes/${base.id}/tokens`, {
					headers: { 'X-API-Key': LIVE_KEYS.page.token, Origin: LIVE_OTHER_ORIGIN },
				}),
			);
			expect(refused.status).toBe(403);
			expect(refused.headers.get('access-control-allow-origin')).toBeNull();
			expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
				'ORIGIN_NOT_ALLOWED',
			);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('revalidates cached tokens with ETag / 304 and picks up a post-write update over HTTP (#3719)', async () => {
		const etagNodeId = `live-gate-etag-${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
		const createRes = await withCause(
			fetch(`${baseUrl}/api/v1/nodes`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-API-Key': LIVE_KEYS.admin.token,
				},
				body: JSON.stringify({
					name: etagNodeId,
					type: 'theme',
					parentId: base.id,
				}),
			}),
		);
		expect(createRes.status).toBe(201);

		const addTokenRes = await withCause(
			fetch(`${baseUrl}/api/v1/nodes/${etagNodeId}/tokens`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-API-Key': LIVE_KEYS.admin.token,
				},
				body: JSON.stringify({ token: 'color.accent', value: '#11AAFF' }),
			}),
		);
		expect(addTokenRes.status).toBe(201);

		// 1. Raw HTTP check: deterministic weak ETag, Cache-Control, Vary, and 304 empty body.
		const initialRes = await withCause(
			fetch(`${baseUrl}/api/v1/nodes/${etagNodeId}/tokens`, {
				headers: { 'X-API-Key': LIVE_KEYS.runtime.token },
			}),
		);
		expect(initialRes.status).toBe(200);
		const firstEtag = initialRes.headers.get('etag');
		expect(firstEtag).toMatch(/^W\/"[0-9a-f]{64}"$/);
		expect(initialRes.headers.get('cache-control')).toBe('private, no-cache');
		expect(initialRes.headers.get('vary')).toContain('X-API-Key');

		const notModRes = await withCause(
			fetch(`${baseUrl}/api/v1/nodes/${etagNodeId}/tokens`, {
				headers: {
					'X-API-Key': LIVE_KEYS.runtime.token,
					'If-None-Match': firstEtag as string,
				},
			}),
		);
		expect(notModRes.status).toBe(304);
		expect(await notModRes.text()).toBe('');

		// 2. Real VioletRuntime with caching enabled: 200 -> 304 revalidation -> post-write 200.
		const runtime = new VioletRuntime({
			nodeId: etagNodeId,
			apiUrl: baseUrl,
			apiKey: LIVE_KEYS.runtime.token,
			cacheEnabled: true,
			timeout: 5_000,
		});
		const cacheHits: unknown[] = [];
		runtime.on('cache:hit', (ev) => cacheHits.push(ev.data));

		const loaded = await withCause(runtime.load());
		expect(values(loaded)).toMatchObject({
			'color.accent': '#11AAFF',
			'color.brand': base.tokens['color.brand'],
		});

		const revalidated = await withCause(runtime.load());
		expect(values(revalidated)['color.accent']).toBe('#11AAFF');
		expect(cacheHits).toContainEqual(expect.objectContaining({ revalidated: true }));

		const updateRes = await withCause(
			fetch(`${baseUrl}/api/v1/nodes/${etagNodeId}/tokens/color.accent`, {
				method: 'PUT',
				headers: {
					'Content-Type': 'application/json',
					'X-API-Key': LIVE_KEYS.admin.token,
				},
				body: JSON.stringify({ value: '#FF5500' }),
			}),
		);
		expect(updateRes.status).toBe(200);

		const afterWriteRes = await withCause(
			fetch(`${baseUrl}/api/v1/nodes/${etagNodeId}/tokens`, {
				headers: {
					'X-API-Key': LIVE_KEYS.runtime.token,
					'If-None-Match': firstEtag as string,
				},
			}),
		);
		expect(afterWriteRes.status).toBe(200);
		expect(afterWriteRes.headers.get('etag')).not.toBe(firstEtag);

		const updated = await withCause(runtime.load());
		expect(values(updated)['color.accent']).toBe('#FF5500');
		expect(runtime.getValue('color.accent')).toBe('#FF5500');
	});
});

describe('the tokens-sync.yml that `violet cicd setup` writes', () => {
	it("fetches the node's exports into the output directory", async () => {
		const work = await mkdtemp(join(tmpdir(), 'violet-live-'));
		scratch.push(work);
		const cli = violetCli();
		const workflows = join(work, '.github/workflows');
		await run(process.execPath, [
			cli,
			'--json',
			'cicd',
			'setup',
			'--templates',
			'sync',
			'--node',
			dark.id,
			'--output',
			workflows,
		]);
		const workflow = parse(await readFile(join(workflows, 'tokens-sync.yml'), 'utf8'));
		const step = workflow.jobs.sync.steps.find(
			(candidate: { name?: string }) => candidate.name === 'Fetch tokens from Violet',
		);
		expect(step, 'the sync job has a "Fetch tokens from Violet" step').toBeDefined();

		// The step reads exactly these from repository settings; anything new needs a case here.
		expect(Object.keys(step.env).sort()).toEqual(['VIOLET_API_KEY', 'VIOLET_API_URL']);
		// Workflow-level values come from the file. NODE_ID is an expression over the event,
		// so it takes the node the workflow falls back to.
		const { NODE_ID: nodeExpression, ...workflowEnv } = workflow.env as Record<string, string>;
		expect(nodeExpression).toContain(`'${dark.id}'`);
		const formats = String(workflowEnv.VIOLET_FORMATS).split(/\s+/).filter(Boolean);
		expect(formats.length).toBeGreaterThan(0);

		const runnerTemp = join(work, 'runner-temp');
		await mkdir(runnerTemp);
		const script = join(work, 'fetch-step.sh');
		await writeFile(script, step.run);
		// GitHub Actions runs a Linux `run:` step with `bash -e {0}`.
		await run('bash', ['-e', script], {
			cwd: work,
			env: {
				PATH: process.env.PATH,
				...workflowEnv,
				NODE_ID: dark.id,
				RUNNER_TEMP: runnerTemp,
				VIOLET_API_URL: baseUrl,
				VIOLET_API_KEY: LIVE_KEYS.sync.token,
			},
		});

		const outputDir = join(work, String(workflowEnv.VIOLET_OUTPUT_DIR));
		// The step's own file names: typescript and kotlin are written as .ts and .kt.
		const extension: Record<string, string> = { typescript: 'ts', kotlin: 'kt' };
		for (const format of formats) {
			const file = `tokens.${extension[format] ?? format}`;
			const content = await readFile(join(outputDir, file), 'utf8');
			expect(content, file).toContain(dark.overrides['color.surface']);
			expect(content, file).toContain(base.tokens['color.brand']);
		}
	});
});

describe('an author changing the hosted tree with `violet --service` (#3715)', () => {
	/**
	 * Runs the CLI as its own process with only an API key: no database URL, no --db, and a home
	 * directory of its own, so the only way to the tree is the service's command route.
	 */
	async function violet(key: string, ...args: string[]) {
		const home = await mkdtemp(join(tmpdir(), 'violet-live-cli-'));
		scratch.push(home);
		let stdout: string;
		try {
			({ stdout } = await run(
				process.execPath,
				[violetCli(), '--service', baseUrl, '--json', ...args],
				{
					env: { PATH: process.env.PATH, HOME: home, VIOLET_API_KEY: key },
				},
			));
		} catch (error) {
			// A failed command exits 1 and still prints its CommandResult
			stdout = (error as { stdout?: string }).stdout ?? '';
			if (!stdout) throw error;
		}
		const result = JSON.parse(stdout);
		// It opened no database of its own
		await expect(readFile(join(home, '.violet', 'violet.db'))).rejects.toThrow();
		expect(stdout).not.toContain(key);
		return result;
	}

	it('imports a tree and overrides a token through the service, then reads the value back', async () => {
		const author = LIVE_KEYS.author.token;
		const imported = await violet(
			author,
			'call',
			'violet-import-tree',
			'-i',
			JSON.stringify({ files: LIVE_IMPORT.files }),
		);
		expect(imported.success, imported.error?.message).toBe(true);
		expect(imported.data.nodes.map((node: { id: string }) => node.id)).toEqual([
			'live-cli-brand',
			'live-cli-brand-dark',
		]);

		const { nodeId, tokenId, value } = LIVE_IMPORT.override;
		const overridden = await violet(
			author,
			'token',
			'override',
			'--node-id',
			nodeId,
			'--token-id',
			tokenId,
			'--value',
			value,
		);
		expect(overridden.success, overridden.error?.message).toBe(true);
		expect(overridden.data).toMatchObject({ nodeId, tokenId, newValue: value });

		// What a page reads now has the new value, inherited and overridden values resolved together
		const runtime = new VioletRuntime({
			nodeId,
			apiUrl: baseUrl,
			apiKey: LIVE_KEYS.runtime.token,
			cacheEnabled: false,
			timeout: 5_000,
		});
		expect(values(await withCause(runtime.load()))).toMatchObject({
			'color.accent': value,
			'color.text': '#F4F4F5',
		});
	});

	it("passes the service's refusal on, with its suggestion, to a key without the scope", async () => {
		const { nodeId, tokenId } = LIVE_IMPORT.override;
		const refused = await violet(
			LIVE_KEYS.runtime.token,
			'call',
			'violet-token-override',
			'-i',
			JSON.stringify({ nodeId, tokenId, value: '#000000' }),
		);
		expect(refused.success).toBe(false);
		expect(refused.error.code, refused.error.message).toBe('INSUFFICIENT_SCOPE');
		expect(refused.error.details).toEqual({ scopes: ['tokens:write'] });
		expect(refused.error.suggestion).toEqual(expect.any(String));
	});
});
