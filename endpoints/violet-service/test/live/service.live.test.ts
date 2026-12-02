/**
 * The live gate (#3714): the real clients against the service `serve.ts` started.
 *
 * Nothing here stubs `fetch`. violet-runtime makes its own requests, the `#3719` case also
 * uses real `fetch` to seed/mutate its test node and inspect raw `ETag`/`304` headers, and
 * the sync case runs the "Fetch tokens from Violet" step of the tokens-sync.yml that
 * `violet cicd setup` writes, in bash with curl and jq, as GitHub Actions would. Each case
 * fails when the service is not running: violet.yml's stores job runs this file a second time
 * after stopping it and requires every case to fail.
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
import { LIVE_KEYS, LIVE_NODES, LIVE_URL_ENV } from './fixture.js';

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
		const require = createRequire(import.meta.url);
		const cli = join(
			dirname(require.resolve('@lushly-dev/violet-cli/package.json')),
			'dist/bin.js',
		);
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
