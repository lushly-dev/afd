import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from './cli.js';
import { packCheckCommand } from './commands.js';
import { copilotKeySet } from './copilot-key.js';

const dirs: string[] = [];
async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'loam-cli-pack-'));
	dirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (dirs.length > 0) {
		await rm(dirs.pop() as string, { recursive: true, force: true });
	}
});

describe('P5-B7: loam pack check CLI', () => {
	it('has CLI-only exposure (never palette, agent, or mcp)', () => {
		expect(packCheckCommand.expose).toEqual({
			cli: true,
			palette: false,
			agent: false,
			mcp: false,
		});
		expect(packCheckCommand.mutation).toBe(false);
	});

	it('validates a skill pack via `loam pack check <dir>` and exits 0', async () => {
		const dir = await tempDir();
		await writeFile(
			join(dir, 'SKILL.md'),
			'---\nname: cli-skill\ndescription: Checked from CLI.\n---\nFollow the checklist.\n'
		);
		let out = '';
		const code = await runCli(['pack', 'check', dir], { stdout: (s) => (out += s) });
		expect(code).toBe(0);
		const parsed = JSON.parse(out);
		expect(parsed.success).toBe(true);
		expect(parsed.data.id).toBe('cli-skill');
		expect(parsed.data.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
	});

	it('fails with PACK_INVALID and exit code 1 on an invalid pack directory', async () => {
		const dir = await tempDir();
		await writeFile(join(dir, 'readme.txt'), 'not a pack');
		let out = '';
		const code = await runCli(['pack', 'check', dir], { stdout: (s) => (out += s) });
		expect(code).toBe(1);
		const parsed = JSON.parse(out);
		expect(parsed.success).toBe(false);
		expect(parsed.error.code).toBe('PACK_INVALID');
	});

	it('recognizes copilot providers under deployment_version = 5 in copilotKeySet', async () => {
		const dir = await tempDir();
		const config = join(dir, 'loam.deployment.toml');
		await writeFile(
			config,
			[
				'deployment_version = 5',
				'[host]',
				'kind = "desktop"',
				'[apps]',
				'[copilot]',
				'default = "claude"',
				'[[copilot.providers]]',
				'id = "claude"',
				'kind = "anthropic"',
				'model = "claude-sonnet-4-6"',
				'key = { keychain = "loam-copilot", account = "claude" }',
			].join('\n')
		);
		const stored: Array<{ service: string; account: string; secret: string }> = [];
		const result = await copilotKeySet(
			{ provider: 'claude', config },
			{
				readSecret: async () => 'sk-ant-test-key-12345678',
				keychain: {
					async set(service, account, secret) {
						stored.push({ service, account, secret });
					},
				},
				fetch: async () => new Response('{}', { status: 200 }),
			}
		);
		expect(result.ok).toBe(true);
		expect(stored).toEqual([
			{ service: 'loam-copilot', account: 'claude', secret: 'sk-ant-test-key-12345678' },
		]);
	});
});
