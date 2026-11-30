/**
 * P5-C4's configuration half (phase 5 specification, 10.2.2): `[copilot.<id>]` in `loam.server.toml` against `[copilot]`
 * in a hosted deployment (`HOST_COPILOT_INVALID`), each key file's mode (`HOST_SECRET_PERMISSIONS`) and source
 * (`HOST_SECRET_UNAVAILABLE`), the resolved keys redacted when serialized, and `[sandbox] origin` required whenever the
 * deployment has `[copilot]`, with no view app (`HOST_SANDBOX_INVALID`), as `loam-host dev` binds the sandbox for it.
 */

import { chmod, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ServerConfigV1 } from '@lushly-dev/loam-manifest/server';
import { describe, expect, it } from 'vitest';
import { checkHost } from './check.js';
import { needsSandbox } from './dev.js';
import {
	deploymentFile,
	expectLooseSuggestion,
	fixtureDist,
	loosen,
	serverConfig,
	temporaryDirectory,
} from './test-support.js';

const SANDBOX = 'https://127.0.0.1:8444';

const provider = (id: string, kind: string) =>
	`[[copilot.providers]]\nid = "${id}"\nkind = "${kind}"\nmodel = "m"\n\n`;

/** A hosted deployment with `[copilot]` of `providers`, and the sandbox both files name unless `sandbox` is false. */
async function setup(providers: string, sandbox = true) {
	const root = await temporaryDirectory();
	const data = join(root, 'data');
	const { mkdir } = await import('node:fs/promises');
	await mkdir(data, { mode: 0o700 });
	const body = `${sandbox ? `[sandbox]\norigin = "${SANDBOX}"\n\n` : ''}[copilot]\n\n${providers}`;
	return {
		root,
		data,
		dist: await fixtureDist(root),
		deployment: await deploymentFile(root, body),
	};
}

async function keyFile(root: string, name: string, value: string, mode = 0o600) {
	const path = join(root, name);
	await writeFile(path, value, { mode });
	await chmod(path, mode);
	if (process.platform === 'win32' && (mode & 0o077) !== 0) loosen(path);
	return path;
}

const codes = (findings: Array<{ code: string; key: string }>) =>
	findings.map(({ code, key }) => `${code} ${key}`);

async function check(
	ctx: { data: string; dist: string; deployment: string },
	copilot: ServerConfigV1['copilot'] | undefined,
	options: { sandbox?: boolean; environment?: NodeJS.ProcessEnv } = {}
) {
	return checkHost({
		server: serverConfig(ctx.data, {
			...(options.sandbox === false ? {} : { sandbox: { origin: SANDBOX } }),
			...(copilot ? { copilot } : {}),
		}),
		deployment: ctx.deployment,
		dist: ctx.dist,
		purpose: 'serve',
		...(options.environment ? { environment: options.environment } : {}),
	});
}

describe('P5-C4: hosted copilot configuration and secrets (10.2.2)', () => {
	it('P5-C4: accepts all four kinds with their tables, resolving each key from a 0600 file or a variable', async () => {
		const ctx = await setup(
			provider('claude', 'anthropic') +
				provider('gpt', 'openai') +
				provider('local', 'openai-compatible') +
				provider('scripted', 'test')
		);
		const claude = await keyFile(ctx.root, 'claude.key', 'sk-ant-claude-key\n');
		const checked = await check(
			ctx,
			{
				claude: { key_file: claude },
				gpt: { key_env: 'LOAM_TEST_OPENAI_KEY' },
				local: { endpoint: 'http://127.0.0.1:11434/v1' },
			},
			{ environment: { LOAM_TEST_OPENAI_KEY: 'sk-openai-key' } }
		);
		expect(codes(checked.refusals)).toEqual([]);
		expect(checked.secrets?.copilot).toEqual({
			claude: 'sk-ant-claude-key',
			gpt: 'sk-openai-key',
		});
		const text = JSON.stringify({ secrets: checked.secrets });
		expect(text).not.toContain('sk-ant-claude-key');
		expect(text).not.toContain('sk-openai-key');
		expect(JSON.parse(text).secrets.redacted).toEqual(
			expect.arrayContaining(['copilot.claude', 'copilot.gpt'])
		);
	});

	it('P5-C4: refuses a key file readable by its group or others as HOST_SECRET_PERMISSIONS, before reading it', async () => {
		const ctx = await setup(provider('claude', 'anthropic'));
		const loose = await keyFile(ctx.root, 'claude.key', 'sk-ant-loose', 0o644);
		const checked = await check(ctx, { claude: { key_file: loose } });
		expect(codes(checked.refusals)).toEqual(['HOST_SECRET_PERMISSIONS copilot.claude']);
		expectLooseSuggestion(checked.refusals[0]?.suggestion, loose, 'file');
		expect(JSON.stringify(checked)).not.toContain('sk-ant-loose');
	});

	it('P5-C4: refuses a missing, empty or unset key as HOST_SECRET_UNAVAILABLE, and one given both ways', async () => {
		const ctx = await setup(provider('claude', 'anthropic'));
		const empty = await keyFile(ctx.root, 'empty.key', '');
		const good = await keyFile(ctx.root, 'good.key', 'sk-ant-good');
		for (const [table, expected] of [
			[{ key_file: join(ctx.root, 'missing.key') }, 'HOST_SECRET_UNAVAILABLE copilot.claude'],
			[{ key_file: empty }, 'HOST_SECRET_UNAVAILABLE copilot.claude'],
			[{ key_env: 'LOAM_TEST_UNSET_KEY' }, 'HOST_SECRET_UNAVAILABLE copilot.claude'],
			[
				// Each source readable alone: refused for the conflict, not for an empty file or an unset variable.
				{ key_file: good, key_env: 'LOAM_TEST_SET_KEY' },
				'HOST_SECRET_UNAVAILABLE copilot.claude',
			],
		] as const) {
			const checked = await check(
				ctx,
				{ claude: table },
				{ environment: { LOAM_TEST_SET_KEY: 'sk-test-key-0123' } }
			);
			expect(codes(checked.refusals), JSON.stringify(table)).toEqual([expected]);
		}
	});

	it('P5-C4: cross-checks the deployment against the tables as HOST_COPILOT_INVALID', async () => {
		const env = { environment: { LOAM_TEST_KEY: 'sk-test-key-0123' } };
		const cases: Array<[string, ServerConfigV1['copilot'], string[]]> = [
			// A real provider with no table.
			[provider('claude', 'anthropic'), {}, ['HOST_COPILOT_INVALID copilot.claude']],
			// `anthropic` and `openai`: a key, no endpoint.
			[provider('gpt', 'openai'), { gpt: {} }, ['HOST_COPILOT_INVALID copilot.gpt']],
			[
				provider('gpt', 'openai'),
				{ gpt: { key_env: 'LOAM_TEST_KEY', endpoint: 'https://example.com/v1' } },
				['HOST_COPILOT_INVALID copilot.gpt'],
			],
			// `openai-compatible`: an allowed endpoint, an optional key.
			[
				provider('local', 'openai-compatible'),
				{ local: {} },
				['HOST_COPILOT_INVALID copilot.local'],
			],
			[
				provider('local', 'openai-compatible'),
				{ local: { endpoint: 'http://192.168.1.4/v1' } },
				['HOST_COPILOT_INVALID copilot.local'],
			],
			[
				provider('local', 'openai-compatible'),
				{ local: { endpoint: 'https://user:pass@example.com/v1' } },
				['HOST_COPILOT_INVALID copilot.local'],
			],
			[
				provider('local', 'openai-compatible'),
				{ local: { endpoint: 'https://models.example.com/v1', key_env: 'LOAM_TEST_KEY' } },
				[],
			],
			// `test` takes no table.
			[provider('scripted', 'test'), { scripted: {} }, ['HOST_COPILOT_INVALID copilot.scripted']],
			// A table no provider names.
			[
				provider('scripted', 'test'),
				{ unused: { key_env: 'LOAM_TEST_KEY' } },
				['HOST_COPILOT_INVALID copilot.unused'],
			],
		];
		for (const [providers, copilot, expected] of cases) {
			const ctx = await setup(providers);
			const checked = await check(ctx, copilot, env);
			expect(codes(checked.refusals), `${providers} ${JSON.stringify(copilot)}`).toEqual(expected);
		}
	});

	it('P5-C4: an unused `[copilot.<id>]` is refused even when the deployment has no `[copilot]`', async () => {
		const root = await temporaryDirectory();
		const { mkdir } = await import('node:fs/promises');
		const data = join(root, 'data');
		await mkdir(data, { mode: 0o700 });
		const checked = await checkHost({
			server: serverConfig(data, { copilot: { claude: { key_env: 'LOAM_TEST_KEY' } } }),
			deployment: await deploymentFile(root),
			dist: await fixtureDist(root),
			purpose: 'serve',
			environment: { LOAM_TEST_KEY: 'sk-test-key-0123' },
		});
		expect(codes(checked.refusals)).toEqual(['HOST_COPILOT_INVALID copilot.claude']);
	});

	it('P5-C4: requires `[sandbox] origin` whenever `[copilot]` is present, with no view app (HOST_SANDBOX_INVALID)', async () => {
		const ctx = await setup(provider('scripted', 'test'), false);
		const checked = await check(ctx, undefined, { sandbox: false });
		expect(codes(checked.refusals)).toEqual(['HOST_SANDBOX_INVALID sandbox']);
		expect(checked.refusals[0]?.message).toContain('[copilot]');
		// `loam-host dev` binds the sandbox's socket for it, as for a view app.
		expect(await needsSandbox(ctx.deployment)).toBe(true);
		const plain = await temporaryDirectory();
		expect(await needsSandbox(await deploymentFile(plain))).toBe(false);
	});

	it('P5-C4: refuses a key file inside `--dist` or an app package, which the site is written from', async () => {
		const ctx = await setup(provider('claude', 'anthropic'));
		const inside = await keyFile(ctx.dist, 'claude.key', 'sk-ant-served');
		const checked = await check(ctx, { claude: { key_file: inside } });
		expect(codes(checked.refusals)).toEqual(['DEPLOYMENT_PATH_INVALID copilot.claude']);
		expect(JSON.stringify(checked.refusals)).not.toContain('sk-ant-served');
		const outside = await keyFile(ctx.root, 'claude.key', 'sk-ant-private');
		expect(codes((await check(ctx, { claude: { key_file: outside } })).refusals)).toEqual([]);
	});

	it("P5-C4: reads a relative `key_file` against `loam.server.toml`'s own directory", async () => {
		const { withAbsolutePaths } = await import('./config.js');
		const read = withAbsolutePaths(
			serverConfig('data', {
				copilot: { claude: { key_file: 'keys/claude.key' }, gpt: { key_env: 'K' } },
			}),
			'/etc/loam'
		);
		expect(read.copilot).toEqual({
			claude: { key_file: resolve('/etc/loam', 'keys/claude.key') },
			gpt: { key_env: 'K' },
		});
	});

	it('P5-C4/P5-C5: refuses a key the stream redactor could miss as HOST_COPILOT_INVALID, never naming it', async () => {
		const ctx = await setup(provider('claude', 'anthropic'));
		for (const key of ['short', 'has a space in it', 'quote"in-key', 'caf\u00e9-key-x']) {
			const checked = await check(
				ctx,
				{ claude: { key_env: 'LOAM_TEST_ODD_KEY' } },
				{
					environment: { LOAM_TEST_ODD_KEY: key },
				}
			);
			expect(codes(checked.refusals), key).toEqual(['HOST_COPILOT_INVALID copilot.claude']);
			expect(JSON.stringify(checked.refusals)).not.toContain(key);
		}
	});
});
