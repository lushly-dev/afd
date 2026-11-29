import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeDeployment, checkPackDirectory, writeDeployment } from './index.js';
import { parseMarkdownFrontmatter } from './pack-frontmatter.js';

const dirs: string[] = [];
async function tempDir(prefix = 'loam-pack-'): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (dirs.length > 0) {
		await rm(dirs.pop() as string, { recursive: true, force: true });
	}
});

async function writeTree(root: string, files: Record<string, string | Buffer>): Promise<void> {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, rel);
		await mkdir(join(full, '..'), { recursive: true });
		await writeFile(full, content);
	}
}

async function makeFixtureApp(
	root: string,
	id: string,
	commands: Array<{ name: string; agent?: boolean }>
) {
	const pkgDir = join(root, 'apps', id);
	await mkdir(join(pkgDir, 'dist'), { recursive: true });
	await writeFile(
		join(pkgDir, 'app-manifest.json'),
		JSON.stringify({
			manifest_version: 2,
			protocol: 1,
			plugin: {
				id,
				title: id,
				version: '0.1.0',
				description: `Fixture ${id} app`,
				kind: 'native',
				domains: [id],
			},
			native: { entry: 'dist/native.js' },
			app: { scope_levels: ['workspace', 'project'] },
			commands: commands.map((c) => ({
				name: c.name,
				title: c.name,
				description: `Run ${c.name}`,
				effects: ['inspect'],
				input_schema: { type: 'object', properties: {}, additionalProperties: false },
				...(c.agent === false ? { expose: { agent: false } } : {}),
			})),
		})
	);
	await writeFile(join(pkgDir, 'dist', 'native.js'), 'export default {};\n');
	return pkgDir;
}

async function makeMountedApp(root: string, id: string) {
	const pkgDir = join(root, 'apps', id);
	await mkdir(pkgDir, { recursive: true });
	await writeFile(
		join(pkgDir, 'app-manifest.json'),
		JSON.stringify({
			manifest_version: 2,
			protocol: 1,
			plugin: {
				id,
				title: id,
				version: '0.1.0',
				description: `Fixture mounted ${id} app`,
				kind: 'mounted',
				domains: [id],
			},
			mount: { prefix: id, transport: 'http' },
		})
	);
	return pkgDir;
}

async function listAllFiles(root: string): Promise<string[]> {
	if (!existsSync(root)) return [];
	const out: string[] = [];
	const entries = await readdir(root, { withFileTypes: true });
	for (const e of entries) {
		const full = join(root, e.name);
		if (e.isDirectory()) out.push(...(await listAllFiles(full)));
		else out.push(full);
	}
	return out;
}

async function makeFixtureDist(root: string): Promise<string> {
	const dist = join(root, 'dist');
	await mkdir(dist, { recursive: true });
	await writeFile(
		join(dist, 'index.html'),
		'<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; connect-src \'self\'; object-src \'none\'"><script src="./assets/main.js"></script>'
	);
	return dist;
}

const VALID_ROLE_PACK: Record<string, string> = {
	'pack.toml': [
		'pack_version = 1',
		'id = "reviewer-pack"',
		'title = "Reviewer Pack"',
		'version = "1.0.0"',
		'description = "Code review skills, commands, and a checker specialist."',
	].join('\n'),
	'skills/code-review/SKILL.md': [
		'---',
		'name: code-review',
		'title: Code Review',
		'description: Checklist for reviewing changes safely.',
		'---',
		'Always verify invariants and edge cases before approving.',
	].join('\n'),
	'commands/review-diff.md': [
		'---',
		'title: Review diff',
		'description: Ask copilot to review a diff target.',
		'parameters:',
		'  - name: target',
		'    title: Target',
		'    type: string',
		'    default: HEAD',
		'---',
		'Review the changes for {{target}} carefully.',
	].join('\n'),
	'agents/checker.toml': [
		'id = "checker"',
		'title = "Checker"',
		'description = "Read-only specialist that inspects counter state."',
		'tools = ["counter-get", "counter-list"]',
		'instructions = "Inspect counter state and summarize findings."',
		'[budget]',
		'calls = 4',
		'rounds = 3',
	].join('\n'),
	'.mcp.json': JSON.stringify({
		mcpServers: {
			tracker: {
				command: 'npx',
				args: ['-y', '@example/tracker-mcp'],
				env: { TRACKER_API_KEY: 'super-secret-value-never-leaked' },
			},
			remote: {
				url: 'https://mcp.example.com/sse',
			},
		},
	}),
};

describe('checkPackDirectory (standalone loam pack check)', () => {
	it('accepts an Agent Skills directory with root SKILL.md', async () => {
		const dir = await tempDir();
		await writeTree(dir, {
			'SKILL.md': [
				'---',
				'name: triage-skill',
				'title: Triage Skill',
				'description: Helps triage issues cleanly.',
				'---',
				'# Guidance',
				'Check severity and ownership first.',
			].join('\n'),
		});
		const report = await checkPackDirectory({ dir });
		expect(report.ok).toBe(true);
		expect(report.form).toBe('skill');
		expect(report.id).toBe('triage-skill');
		expect(report.skills).toHaveLength(1);
		expect(report.skills[0]?.id).toBe('triage-skill');
		expect(report.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
	});

	it('accepts a role plugin directory and emits fail-closed suggestedToml without leaking secret values', async () => {
		const dir = await tempDir();
		await writeTree(dir, VALID_ROLE_PACK);
		const report = await checkPackDirectory({ dir });
		expect(report.ok).toBe(true);
		expect(report.form).toBe('role-source');
		expect(report.id).toBe('reviewer-pack');
		expect(report.skills).toHaveLength(1);
		expect(report.commands).toHaveLength(1);
		expect(report.specialists).toHaveLength(1);
		expect(report.candidateConnectors).toEqual([
			{ id: 'remote', transport: 'http', status: 'candidate' },
			{ id: 'tracker', transport: 'stdio', status: 'candidate' },
		]);
		const toml = report.suggestedToml.join('\n');
		expect(toml).toContain('labels = "whole"');
		expect(toml).toContain('approvals = "none"');
		expect(toml).toContain('views = false');
		expect(toml).toContain('audience = "person"');
		expect(toml).not.toContain('super-secret-value-never-leaked');
	});

	it('refuses symlinks inside the pack, symlinked pack root, and symlinked parent', async () => {
		const root = await tempDir();
		const target = join(root, 'outside.txt');
		await writeFile(target, 'outside');

		const packWithInnerLink = join(root, 'pack-inner');
		await writeTree(packWithInnerLink, VALID_ROLE_PACK);
		await symlink(target, join(packWithInnerLink, 'leak.md'));
		const r1 = await checkPackDirectory({ dir: packWithInnerLink });
		expect(r1.ok).toBe(false);
		expect(r1.refusals.some((f) => f.code === 'PACK_INVALID')).toBe(true);

		const realPack = join(root, 'real-pack');
		await writeTree(realPack, VALID_ROLE_PACK);
		const linkRoot = join(root, 'linked-pack');
		await symlink(realPack, linkRoot);
		const r2 = await checkPackDirectory({ dir: linkRoot });
		expect(r2.ok).toBe(false);
		expect(r2.refusals.some((f) => f.code === 'PACK_INVALID')).toBe(true);

		const linkParent = join(root, 'linked-parent');
		await symlink(root, linkParent);
		const r3 = await checkPackDirectory({ dir: join(linkParent, 'real-pack') });
		expect(r3.ok).toBe(false);
		expect(r3.refusals.some((f) => f.code === 'PACK_INVALID')).toBe(true);
	});

	it('refuses reserved pack ids, wildcards, shell/human specialist tools, and YAML anchors', async () => {
		const dir = await tempDir();
		await writeTree(dir, {
			'pack.toml': [
				'pack_version = 1',
				'id = "copilot"',
				'title = "Bad"',
				'version = "1.0.0"',
				'description = "Reserved id"',
			].join('\n'),
			'agents/bad.toml': [
				'id = "bad"',
				'title = "Bad"',
				'description = "Bad tools"',
				'tools = ["*", "shell-open", "copilot-message-send"]',
				'instructions = "Bad"',
			].join('\n'),
		});
		const report = await checkPackDirectory({ dir });
		expect(report.ok).toBe(false);
		expect(report.refusals.length).toBeGreaterThanOrEqual(3);

		const anchorDir = await tempDir();
		await writeTree(anchorDir, {
			'SKILL.md': '---\nname: &a anchored\ndescription: *a\n---\nBody\n',
		});
		const rAnchor = await checkPackDirectory({ dir: anchorDir });
		expect(rAnchor.ok).toBe(false);
		expect(rAnchor.refusals[0]?.code).toBe('PACK_INVALID');
	});

	it('refuses Windows reserved names, invalid UTF-8, >128 files, and over-budget skills/commands/agents', async () => {
		const d1 = await tempDir();
		await writeTree(d1, {
			'SKILL.md': '---\nname: ok-skill\ndescription: ok\n---\nbody\n',
			'CON.md': 'reserved',
		});
		expect((await checkPackDirectory({ dir: d1 })).ok).toBe(false);

		const d2 = await tempDir();
		await writeTree(d2, {
			'SKILL.md': '---\nname: ok-skill\ndescription: ok\n---\nbody\n',
			'bad.txt': Buffer.from([0xff, 0xfe, 0x00]),
		});
		expect((await checkPackDirectory({ dir: d2 })).ok).toBe(false);

		const d3 = await tempDir();
		const many: Record<string, string> = {
			'SKILL.md': '---\nname: many-files\ndescription: ok\n---\nbody\n',
		};
		for (let i = 0; i < 129; i++) many[`extra/f-${i}.txt`] = 'x';
		await writeTree(d3, many);
		expect((await checkPackDirectory({ dir: d3 })).ok).toBe(false);

		const d4 = await tempDir();
		await writeTree(d4, {
			'SKILL.md': `---\nname: huge-skill\ndescription: ok\n---\n${'a'.repeat(17_000)}\n`,
		});
		expect((await checkPackDirectory({ dir: d4 })).ok).toBe(false);
	});

	it('warns and ignores unreferenced scripts under skills/*/scripts/ but refuses referenced ones', async () => {
		const dWarn = await tempDir();
		await writeTree(dWarn, {
			...VALID_ROLE_PACK,
			'skills/code-review/scripts/helper.sh': '#!/bin/sh\necho hi\n',
		});
		const rWarn = await checkPackDirectory({ dir: dWarn });
		expect(rWarn.ok).toBe(true);
		expect(rWarn.warnings.some((w) => w.code === 'PACK_SCRIPT_IGNORED')).toBe(true);

		const dRef = await tempDir();
		await writeTree(dRef, {
			...VALID_ROLE_PACK,
			'skills/code-review/SKILL.md': [
				'---',
				'name: code-review',
				'title: Code Review',
				'description: References a script.',
				'---',
				'Run scripts/helper.sh to check.',
			].join('\n'),
			'skills/code-review/scripts/helper.sh': '#!/bin/sh\necho hi\n',
		});
		const rRef = await checkPackDirectory({ dir: dRef });
		expect(rRef.ok).toBe(false);
		expect(rRef.refusals.some((f) => f.code === 'PACK_INVALID')).toBe(true);
	});

	it('refuses duplicate normalized connectorInstanceId values in .mcp.json with PACK_INVALID (#4)', async () => {
		const dir = await tempDir();
		await writeTree(dir, {
			...VALID_ROLE_PACK,
			'.mcp.json': JSON.stringify({
				mcpServers: {
					'my-tracker': { command: 'npx', args: ['my-tracker-mcp'] },
					mytracker: { url: 'https://tracker.example/mcp' },
				},
			}),
		});
		const result = await checkPackDirectory({ dir });
		expect(result.ok).toBe(false);
		expect(
			result.refusals.some((f) => f.code === 'PACK_INVALID' && f.message.includes('mytracker'))
		).toBe(true);
	});
});

describe('deployment-aware pack resolution (deployment_version = 5)', () => {
	it('resolves, narrows with tools_allow, pins { tool, instance, app }, writes only sanitized pack-manifest.json, and never auto-mounts .mcp.json', async () => {
		const root = await tempDir();
		await makeFixtureApp(root, 'counter', [
			{ name: 'counter-get' },
			{ name: 'counter-list' },
			{ name: 'counter-admin', agent: false },
		]);
		const packDir = join(root, 'packs-src', 'reviewer-pack');
		await writeTree(packDir, {
			...VALID_ROLE_PACK,
			'skills/code-review/scripts/unused.sh': '#!/bin/sh\necho nope\n',
		});
		const dist = await makeFixtureDist(root);
		const out = join(root, 'out');
		const config = join(root, 'loam.deployment.toml');
		await writeFile(
			config,
			[
				'deployment_version = 5',
				'[apps.counter]',
				'app = "counter"',
				'package = "./apps/counter"',
				'[packs.reviewer-pack]',
				'path = "./packs-src/reviewer-pack"',
				'scope_levels = ["workspace", "project"]',
				'[packs.reviewer-pack.tools_allow]',
				'checker = ["counter-get", "counter-nonexistent"]',
			].join('\n')
		);

		const analysis = await analyzeDeployment(config);
		expect(analysis.refusals).toEqual([]);
		expect(analysis.packs).toHaveLength(1);
		expect(analysis.warnings.some((w) => w.code === 'PACK_TOOLS_ALLOW_IGNORED')).toBe(true);

		const written = await writeDeployment({ config, dist, out });
		expect(written.ok).toBe(true);
		if (!written.ok) return;

		// Lightweight projection.v5.json: zero local paths, secrets, suggestedToml, or skill bodies
		const rawProjection = await readFile(join(out, 'deployment.json'), 'utf8');
		expect(rawProjection).not.toContain('packs-src');
		expect(rawProjection).not.toContain('super-secret-value-never-leaked');
		expect(rawProjection).not.toContain('suggestedToml');
		expect(rawProjection).not.toContain('Always verify invariants');
		expect(written.projection.deployment_version).toBe(5);
		expect(written.projection.packs).toHaveLength(1);
		expect(written.projection.packs?.[0]?.package).toBe('packs/reviewer-pack/');

		// Stage-B sanitized pack-manifest.json ONLY
		const packOutDir = join(out, 'packs', 'reviewer-pack');
		expect(existsSync(join(packOutDir, 'pack-manifest.json'))).toBe(true);
		expect(existsSync(join(packOutDir, '.mcp.json'))).toBe(false);
		expect(existsSync(join(packOutDir, 'pack.toml'))).toBe(false);
		expect(existsSync(join(packOutDir, 'skills'))).toBe(false);

		const rawManifest = await readFile(join(packOutDir, 'pack-manifest.json'), 'utf8');
		expect(rawManifest).not.toContain('super-secret-value-never-leaked');
		expect(rawManifest).not.toContain('suggestedToml');
		// Projection manifestSha256 authenticates the exact written pack-manifest.json UTF-8 bytes
		const expectedManifestHash = createHash('sha256').update(rawManifest).digest('hex');
		expect(written.projection.packs?.[0]?.manifestSha256).toBe(expectedManifestHash);
		const manifest = JSON.parse(rawManifest);
		// Narrowed by tools_allow to only counter-get, and pinned to { tool, instance, app }
		expect(manifest.specialists[0].tools).toEqual([
			{ tool: 'counter-get', instance: 'counter', app: 'counter' },
		]);
		// Strictly 4-field CandidateConnectorV1, NOT auto-mounted
		expect(manifest.candidateConnectors).toEqual([
			{ id: 'remote', transport: 'http', status: 'candidate' },
			{ id: 'tracker', transport: 'stdio', status: 'candidate' },
		]);
		expect(written.projection.apps.map((a) => a.instance)).toEqual(['counter']);
	});

	it('refuses packs under deployment_version < 5 and refuses unresolved or non-agent specialist tools', async () => {
		const root = await tempDir();
		await makeFixtureApp(root, 'counter', [
			{ name: 'counter-get' },
			{ name: 'counter-secret', agent: false },
		]);
		const packDir = join(root, 'packs-src', 'reviewer-pack');
		await writeTree(packDir, {
			...VALID_ROLE_PACK,
			'agents/checker.toml': [
				'id = "checker"',
				'title = "Checker"',
				'description = "Uses missing and non-agent tools"',
				'tools = ["counter-missing", "counter-secret"]',
				'instructions = "Check"',
			].join('\n'),
		});

		const v4Config = join(root, 'v4.toml');
		await writeFile(
			v4Config,
			[
				'deployment_version = 4',
				'[apps.counter]',
				'app = "counter"',
				'package = "./apps/counter"',
				'[packs.reviewer-pack]',
				'path = "./packs-src/reviewer-pack"',
			].join('\n')
		);
		const rV4 = await analyzeDeployment(v4Config);
		expect(rV4.refusals.length).toBeGreaterThan(0);

		const v5Config = join(root, 'v5.toml');
		await writeFile(
			v5Config,
			[
				'deployment_version = 5',
				'[apps.counter]',
				'app = "counter"',
				'package = "./apps/counter"',
				'[packs.reviewer-pack]',
				'path = "./packs-src/reviewer-pack"',
			].join('\n')
		);
		const rV5 = await analyzeDeployment(v5Config);
		expect(rV5.refusals.filter((f) => f.code === 'PACK_INVALID')).toHaveLength(2);
	});

	it('refuses mismatched pack id, unknown tools_allow specialist, requires mounted transport for mounted connectors, and applies project defaults', async () => {
		const root = await tempDir();
		await makeFixtureApp(root, 'counter', [{ name: 'counter-get' }, { name: 'counter-list' }]);
		await makeFixtureApp(root, 'tracker', [{ name: 'tracker-list' }]);
		await makeMountedApp(root, 'remote');
		const packDir = join(root, 'packs-src', 'reviewer-pack');
		await writeTree(packDir, VALID_ROLE_PACK);

		const badIdConfig = join(root, 'bad-id.toml');
		await writeFile(
			badIdConfig,
			[
				'deployment_version = 5',
				'[apps.counter]',
				'app = "counter"',
				'package = "./apps/counter"',
				'[packs.other-id]',
				'path = "./packs-src/reviewer-pack"',
				'[packs.other-id.tools_allow]',
				'ghost = ["counter-get"]',
			].join('\n')
		);
		const badId = await analyzeDeployment(badIdConfig);
		expect(badId.refusals.filter((f) => f.code === 'PACK_INVALID').length).toBeGreaterThanOrEqual(
			2
		);

		const matchedConfig = join(root, 'matched.toml');
		await writeFile(
			matchedConfig,
			[
				'deployment_version = 5',
				'[apps.counter]',
				'app = "counter"',
				'package = "./apps/counter"',
				'[apps.tracker]',
				'app = "tracker"',
				'package = "./apps/tracker"',
				'[apps.remote]',
				'app = "remote"',
				'package = "./apps/remote"',
				'audience = "person"',
				'transport = "http"',
				'url = "https://mcp.example.com/sse"',
				'[packs.reviewer-pack]',
				'path = "./packs-src/reviewer-pack"',
				'enabled = false',
				'projects = ["alpha"]',
			].join('\n')
		);
		const matched = await analyzeDeployment(matchedConfig);
		expect(matched.refusals).toEqual([]);
		expect(matched.packs).toHaveLength(1);
		expect(matched.packs[0]?.projection.enabled).toBe(false);
		expect(matched.packs[0]?.projection.scopeLevels).toEqual(['project']);
		expect(matched.packs[0]?.projection.projects).toEqual(['alpha']);
		// Same-named native `tracker` stays `candidate`; real mounted `remote` becomes `mounted`.
		expect(matched.packs[0]?.manifest.candidateConnectors).toEqual([
			{ id: 'remote', transport: 'http', status: 'mounted', mountedInstance: 'remote' },
			{ id: 'tracker', transport: 'stdio', status: 'candidate' },
		]);
	});

	it('changes manifestSha256 and generation when tools_allow narrows a pack', async () => {
		const root = await tempDir();
		await makeFixtureApp(root, 'counter', [{ name: 'counter-get' }, { name: 'counter-list' }]);
		const packDir = join(root, 'packs-src', 'reviewer-pack');
		await writeTree(packDir, VALID_ROLE_PACK);
		const dist = await makeFixtureDist(root);

		const broadConfig = join(root, 'broad.toml');
		await writeFile(
			broadConfig,
			[
				'deployment_version = 5',
				'[apps.counter]',
				'app = "counter"',
				'package = "./apps/counter"',
				'[packs.reviewer-pack]',
				'path = "./packs-src/reviewer-pack"',
			].join('\n')
		);
		const narrowConfig = join(root, 'narrow.toml');
		await writeFile(
			narrowConfig,
			[
				'deployment_version = 5',
				'[apps.counter]',
				'app = "counter"',
				'package = "./apps/counter"',
				'[packs.reviewer-pack]',
				'path = "./packs-src/reviewer-pack"',
				'[packs.reviewer-pack.tools_allow]',
				'checker = ["counter-get"]',
			].join('\n')
		);

		const w1 = await writeDeployment({ config: broadConfig, dist, out: join(root, 'out-broad') });
		const w2 = await writeDeployment({ config: narrowConfig, dist, out: join(root, 'out-narrow') });
		expect(w1.ok && w2.ok).toBe(true);
		if (!w1.ok || !w2.ok) return;
		expect(w1.projection.packs?.[0]?.bundleSha256).toBe(w2.projection.packs?.[0]?.bundleSha256);
		expect(w1.projection.packs?.[0]?.manifestSha256).not.toBe(
			w2.projection.packs?.[0]?.manifestSha256
		);
		expect(w1.projection.generation).not.toBe(w2.projection.generation);
	});

	it('refuses packs overlapping --dist or a packaged app directory so raw .mcp.json secrets are never published', async () => {
		const root = await tempDir();
		const appDir = await makeFixtureApp(root, 'counter', [
			{ name: 'counter-get' },
			{ name: 'counter-list' },
		]);
		const dist = await makeFixtureDist(root);
		const sentinel = 'CREDENTIAL-SENTINEL-NEVER-PUBLISH-999';
		const secretPack = {
			...VALID_ROLE_PACK,
			'.mcp.json': JSON.stringify({
				mcpServers: {
					tracker: { command: 'npx', args: ['tracker'], env: { SECRET: sentinel } },
				},
			}),
		};

		// Layout 1: pack sits inside --dist
		await writeTree(join(dist, 'embedded-pack'), secretPack);
		const distCfg = join(root, 'dist-overlap.toml');
		await writeFile(
			distCfg,
			[
				'deployment_version = 5',
				'[apps.counter]',
				'app = "counter"',
				'package = "./apps/counter"',
				'[packs.reviewer-pack]',
				'path = "./dist/embedded-pack"',
			].join('\n')
		);
		const outDist = join(root, 'out-dist');
		const resDist = await writeDeployment({ config: distCfg, dist, out: outDist });
		expect(resDist.ok).toBe(false);
		expect(await listAllFiles(outDist)).toEqual([]);

		// Layout 2: pack sits inside a packaged app directory
		const cleanDist = await makeFixtureDist(join(root, 'clean'));
		await writeTree(join(appDir, 'nested-pack'), secretPack);
		const appCfg = join(root, 'app-overlap.toml');
		await writeFile(
			appCfg,
			[
				'deployment_version = 5',
				'[apps.counter]',
				'app = "counter"',
				'package = "./apps/counter"',
				'[packs.reviewer-pack]',
				'path = "./apps/counter/nested-pack"',
			].join('\n')
		);
		const outApp = join(root, 'out-app');
		const resApp = await writeDeployment({ config: appCfg, dist: cleanDist, out: outApp });
		expect(resApp.ok).toBe(false);
		for (const file of await listAllFiles(outApp)) {
			expect(await readFile(file, 'utf8')).not.toContain(sentinel);
		}
	});

	it('excludes refused instances, rejects mounted overrides as command proof, and enforces Shape 2a pin ownership', async () => {
		const root = await tempDir();
		await makeFixtureApp(root, 'counter', [{ name: 'counter-get' }, { name: 'counter-list' }]);
		await makeMountedApp(root, 'ext'); // declares NO commands in app-manifest.json

		// Mounted override alone must NOT satisfy specialist tool resolution
		const mountOnlyPack = join(root, 'packs-src', 'mount-only');
		await writeTree(mountOnlyPack, {
			'pack.toml': [
				'pack_version = 1',
				'id = "mount-only"',
				'title = "Mount Only"',
				'version = "1.0.0"',
				'description = "References a mounted override command not in manifest."',
			].join('\n'),
			'agents/checker.toml': [
				'id = "checker"',
				'title = "Checker"',
				'description = "Checks ext."',
				'tools = ["ext-ghost"]',
				'instructions = "Call ext-ghost."',
			].join('\n'),
		});
		const mountCfg = join(root, 'mount-only.toml');
		await writeFile(
			mountCfg,
			[
				'deployment_version = 5',
				'[apps.ext]',
				'app = "ext"',
				'package = "./apps/ext"',
				'audience = "person"',
				'transport = "http"',
				'url = "https://mcp.example.com/ext"',
				'[apps.ext.commands.ext-ghost.expose]',
				'agent = true',
				'[packs.mount-only]',
				'path = "./packs-src/mount-only"',
			].join('\n')
		);
		const mountAnalysis = await analyzeDeployment(mountCfg);
		expect(mountAnalysis.refusals.some((r) => r.code === 'PACK_INVALID')).toBe(true);

		// Shape 2a pin ownership change must be refused
		const shape2aDir = join(root, 'packs-src', 'pinned-pack');
		await writeTree(shape2aDir, {
			'pack-manifest.json': JSON.stringify({
				pack_version: 1,
				id: 'pinned-pack',
				title: 'Pinned Pack',
				version: '1.0.0',
				description: 'Imported manifest pinned to a different instance.',
				bundleSha256: 'a'.repeat(64),
				skills: [],
				commands: [],
				specialists: [
					{
						id: 'checker',
						title: 'Checker',
						description: 'Pinned to old instance.',
						instructions: 'Check counter.',
						tools: [{ tool: 'counter-get', instance: 'oldcounter', app: 'oldcounter' }],
					},
				],
				candidateConnectors: [],
			}),
		});
		const pinCfg = join(root, 'pin-mismatch.toml');
		await writeFile(
			pinCfg,
			[
				'deployment_version = 5',
				'[apps.counter]',
				'app = "counter"',
				'package = "./apps/counter"',
				'[packs.pinned-pack]',
				'path = "./packs-src/pinned-pack"',
			].join('\n')
		);
		const pinAnalysis = await analyzeDeployment(pinCfg);
		expect(pinAnalysis.refusals.some((r) => r.code === 'PACK_INVALID')).toBe(true);
	});
});

describe('parseMarkdownFrontmatter edge cases', () => {
	it('parses scalars, block scalars, inline arrays, sequences of maps, comments, and CRLF', () => {
		const md = [
			'---',
			'# comment line',
			'title: "Quoted: value"',
			"note: 'it''s ok'",
			'enabled: true',
			'disabled: false',
			'empty: null',
			'count: 42',
			'tags: [alpha, beta, "gamma"]',
			'emptyList: []',
			'summary: >',
			'  line one',
			'  line two',
			'literal: |',
			'  first',
			'  second',
			'items:',
			'  - one',
			'  - name: target',
			'    required: true',
			'    nested:',
			'      depth: 1',
			'  -',
			'    standalone: yes',
			'---',
			'Body text here.',
		].join('\r\n');
		const parsed = parseMarkdownFrontmatter(md);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.data.title).toBe('Quoted: value');
		expect(parsed.data.note).toBe("it's ok");
		expect(parsed.data.enabled).toBe(true);
		expect(parsed.data.disabled).toBe(false);
		expect(parsed.data.empty).toBeNull();
		expect(parsed.data.count).toBe(42);
		expect(parsed.data.tags).toEqual(['alpha', 'beta', 'gamma']);
		expect(parsed.data.emptyList).toEqual([]);
		expect(parsed.data.summary).toBe('line one line two');
		expect(parsed.data.literal).toBe('first\nsecond');
		expect(parsed.body).toBe('Body text here.');
	});

	it('refuses missing/malformed delimiters, forbidden keys, duplicates, bad indentation, tags, and non-map roots', () => {
		const cases = [
			'no frontmatter',
			'---\nkey: val\n',
			'---\nkey: val\n---trailing\n',
			'---\n<<: bad\n---\n',
			'---\n__proto__: bad\n---\n',
			'---\na: 1\na: 2\n---\n',
			'---\na: 1\n  b: 2\n---\n',
			'---\nnot a key\n---\n',
			'---\na: !custom foo\n---\n',
			'---\na: {broken}\n---\n',
			'---\nitems:\n  - a\n    bad: 1\n---\n',
			'---\nitems:\n  - __proto__: 1\n---\n',
			'---\n- bare-sequence\n---\n',
		];
		for (const raw of cases) {
			expect(parseMarkdownFrontmatter(raw).ok, raw).toBe(false);
		}
	});
});

describe('checkPackDirectory additional layouts & refusals', () => {
	it('accepts pre-packaged pack-manifest.json and markdown agents + typed command parameters + input_schema', async () => {
		const dir = await tempDir();
		await writeTree(dir, {
			'pack-manifest.json': JSON.stringify({
				pack_version: 1,
				id: 'prebuilt-pack',
				title: 'Prebuilt Pack',
				version: '1.2.3',
				description: 'Pack described with pack-manifest.json.',
				bundleSha256: 'a'.repeat(64),
				skills: [
					{
						id: 'guide',
						title: 'Guide',
						description: 'Short guide',
						body: 'Do careful checks.',
					},
				],
				commands: [],
				specialists: [],
				candidateConnectors: [],
			}),
		});
		const prebuilt = await checkPackDirectory({ dir });
		expect(prebuilt.ok).toBe(true);
		expect(prebuilt.form).toBe('role-manifest');
		expect(prebuilt.id).toBe('prebuilt-pack');

		const mdAgentDir = await tempDir();
		await writeTree(mdAgentDir, {
			'pack.toml': [
				'pack_version = 1',
				'id = "md-pack"',
				'title = "Markdown Pack"',
				'version = "0.2.0"',
				'description = "Tests markdown specialist and rich command parameters."',
			].join('\n'),
			'commands/check.md': [
				'---',
				'title: Check item',
				'description: Checks an item with typed params.',
				'parameters:',
				'  - name: kind',
				'    title: Kind',
				'    description: Review mode',
				'    type: string',
				'    default: fast',
				'  - name: limit',
				'    title: Limit',
				'    type: number',
				'    default: 5',
				'    required: false',
				'  - name: strict',
				'    title: Strict',
				'    type: boolean',
				'    default: true',
				'    required: false',
				'---',
				'Run {{kind}} check up to {{limit}} (strict={{strict}}).',
			].join('\n'),
			'agents/auditor.md': [
				'---',
				'title: Auditor',
				'description: Checks counter entries.',
				'tools: [counter-get]',
				'budget:',
				'  calls: 4',
				'  rounds: 2',
				'  inputTokens: 10000',
				'  outputTokens: 1024',
				'  seconds: 30',
				'input_schema:',
				'  type: object',
				'  properties:',
				'    target:',
				'      type: string',
				'---',
				'Audit the requested target carefully.',
			].join('\n'),
		});
		const mdReport = await checkPackDirectory({ dir: mdAgentDir });
		expect(mdReport.ok).toBe(true);
		expect(mdReport.commands[0]?.parameters).toHaveLength(3);
		expect(mdReport.specialists[0]?.id).toBe('auditor');
		expect(mdReport.specialists[0]?.budget?.seconds).toBe(30);
	});

	it('refuses invalid root paths, empty directories, malformed manifests, bad commands/agents, and invalid .mcp.json', async () => {
		const root = await tempDir();
		const missing = await checkPackDirectory({ dir: join(root, 'does-not-exist') });
		expect(missing.ok).toBe(false);

		const filePath = join(root, 'not-a-dir.txt');
		await writeFile(filePath, 'hi');
		expect((await checkPackDirectory({ dir: filePath })).ok).toBe(false);

		const emptyDir = await tempDir();
		expect((await checkPackDirectory({ dir: emptyDir })).ok).toBe(false);

		const badPack = await tempDir();
		await writeTree(badPack, {
			'pack.toml': [
				'pack_version = 2',
				'id = "BAD ID!"',
				'title = "Loam Impostor"',
				'version = "not-semver"',
				'description = ""',
			].join('\n'),
			'skills/bad_id/SKILL.md': 'no frontmatter',
			'commands/bad-cmd.md': [
				'---',
				'title: Bad Command',
				'description: Invalid param and unknown placeholder',
				'parameters:',
				'  - name: p1',
				'    type: enum',
				'    options: []',
				'  - name: p2',
				'    type: bogus',
				'---',
				'Hello {{unknown_var}}',
			].join('\n'),
			'agents/bad-agent.toml': [
				'id = "wrong-id"',
				'title = "Bad Agent"',
				'description = ""',
				'tools = ["counter-get", "counter-get"]',
				'instructions = ""',
				'[budget]',
				'calls = 9999',
				'[input_schema]',
				'type = "object"',
				'[input_schema.properties.goal]',
				'type = "string"',
			].join('\n'),
			'.mcp.json':
				'{"mcpServers": {"bad": {"env": {"K": "V"}}, "ok": {"command": "node", "url": "https://x"}}}',
		});
		const rBad = await checkPackDirectory({ dir: badPack });
		expect(rBad.ok).toBe(false);
		expect(rBad.refusals.length).toBeGreaterThanOrEqual(5);

		const badJsonMcp = await tempDir();
		await writeTree(badJsonMcp, {
			...VALID_ROLE_PACK,
			'.mcp.json': '{not json',
		});
		expect((await checkPackDirectory({ dir: badJsonMcp })).ok).toBe(false);

		const badPrebuilt = await tempDir();
		await writeTree(badPrebuilt, { 'pack-manifest.json': '{broken' });
		expect((await checkPackDirectory({ dir: badPrebuilt })).ok).toBe(false);

		// Missing root path refusal must NOT leak absolute host paths in refusal.key
		expect(missing.refusals.every((r) => !r.key.includes(root))).toBe(true);
	});

	it('hardens .mcp.json against TOML injection, validates hyphenated connector ids, and enforces Shape 2a / frontmatter / walk bounds', async () => {
		// 1. TOML injection via newline in .mcp.json env key and non-string args
		const injDir = await tempDir();
		await writeTree(injDir, {
			...VALID_ROLE_PACK,
			'.mcp.json': JSON.stringify({
				mcpServers: {
					evil: {
						command: 'node',
						args: ['server.js'],
						env: { 'OK\n[apps.pwn]\nviews = true': 'secret' },
					},
				},
			}),
		});
		expect((await checkPackDirectory({ dir: injDir })).ok).toBe(false);

		const badArgsDir = await tempDir();
		await writeTree(badArgsDir, {
			...VALID_ROLE_PACK,
			'.mcp.json': JSON.stringify({
				mcpServers: { evil: { command: 'node', args: ['ok', 42] } },
			}),
		});
		expect((await checkPackDirectory({ dir: badArgsDir })).ok).toBe(false);

		// Hyphenated connector id maps cleanly to a valid deployment instance id in suggestedToml
		const hyphenDir = await tempDir();
		await writeTree(hyphenDir, {
			...VALID_ROLE_PACK,
			'.mcp.json': JSON.stringify({
				mcpServers: { 'my-tracker': { url: 'https://mcp.example.com/tracker' } },
			}),
		});
		const hyphenReport = await checkPackDirectory({ dir: hyphenDir });
		expect(hyphenReport.ok).toBe(true);
		expect(hyphenReport.suggestedToml[0]).toContain('[apps.mytracker]');

		// 2. Shape 2a refuses unexpected sibling files, loose scripts, script refs, and derives bundleSha256 from bytes
		const s2aValid = await tempDir();
		const baseManifest = {
			pack_version: 1,
			id: 'prebuilt-pack',
			title: 'Prebuilt Pack',
			version: '1.2.3',
			description: 'Clean prebuilt pack.',
			bundleSha256: 'a'.repeat(64),
			skills: [],
			commands: [],
			specialists: [],
			candidateConnectors: [],
		};
		await writeTree(s2aValid, { 'pack-manifest.json': JSON.stringify(baseManifest) });
		const r2a1 = await checkPackDirectory({ dir: s2aValid });
		expect(r2a1.ok).toBe(true);
		// Modifying pack-manifest.json must change derived bundleSha256 even when embedded bundleSha256 is unchanged
		await writeTree(s2aValid, {
			'pack-manifest.json': JSON.stringify({ ...baseManifest, description: 'Edited description.' }),
		});
		const r2a2 = await checkPackDirectory({ dir: s2aValid });
		expect(r2a2.ok).toBe(true);
		expect(r2a2.bundleSha256).not.toBe(r2a1.bundleSha256);

		const s2aExtra = await tempDir();
		await writeTree(s2aExtra, {
			'pack-manifest.json': JSON.stringify(baseManifest),
			'rogue.sh': '#!/bin/sh\nexit 0\n',
		});
		expect((await checkPackDirectory({ dir: s2aExtra })).ok).toBe(false);

		const s2aScriptRef = await tempDir();
		await writeTree(s2aScriptRef, {
			'pack-manifest.json': JSON.stringify({
				...baseManifest,
				skills: [
					{
						id: 'bad',
						title: 'Bad',
						description: 'Refers to script',
						body: 'Run scripts/pwn.sh now.',
					},
				],
			}),
		});
		expect((await checkPackDirectory({ dir: s2aScriptRef })).ok).toBe(false);

		// 3. Multi-segment shell domain (`view-state-set`), Windows reserved pack id, parameter display checks, and non-object schema
		const badStandalone = await tempDir();
		await writeTree(badStandalone, {
			'pack.toml': [
				'pack_version = 1',
				'id = "con"',
				'title = "Reserved"',
				'version = "1.0.0"',
				'description = "Windows device id"',
			].join('\n'),
			'commands/cmd.md': [
				'---',
				'title: Cmd',
				'description: Bad param title',
				'parameters:',
				'  - name: p1',
				`    title: "${'x'.repeat(90)}"`,
				'---',
				'Body',
			].join('\n'),
			'agents/bad.toml': [
				'id = "bad"',
				'title = "Bad"',
				'description = "Uses view-state-set"',
				'tools = ["view-state-set"]',
				'instructions = "Bad"',
				'[input_schema]',
				'type = "array"',
			].join('\n'),
		});
		const badStandaloneReport = await checkPackDirectory({ dir: badStandalone });
		expect(badStandaloneReport.ok).toBe(false);
		expect(badStandaloneReport.refusals.length).toBeGreaterThanOrEqual(4);

		// 4. Frontmatter depth cap & JSON.parse prototype-key rejection (never throws RangeError)
		const deepYaml = `---\n${Array.from({ length: 30 }, (_, i) => `${'  '.repeat(i)}k${i}:`).join('\n')}\n---\nBody\n`;
		expect(parseMarkdownFrontmatter(deepYaml).ok).toBe(false);
		const deepJson = `---\ndata: ${'['.repeat(40)}1${']'.repeat(40)}\n---\nBody\n`;
		expect(parseMarkdownFrontmatter(deepJson).ok).toBe(false);
		const protoJson = '---\ndata: {"nested": {"__proto__": {"polluted": true}}}\n---\nBody\n';
		expect(parseMarkdownFrontmatter(protoJson).ok).toBe(false);

		// 5. Deep directory nesting refusal in walkPackFiles
		const deepDir = await tempDir();
		await writeTree(deepDir, {
			'SKILL.md': '---\nname: deep-ok\ndescription: ok\n---\nbody\n',
		});
		let cur = deepDir;
		for (let i = 0; i < 20; i++) {
			cur = join(cur, `d${i}`);
			await mkdir(cur);
		}
		expect((await checkPackDirectory({ dir: deepDir })).ok).toBe(false);
	});

	it('rejects explicit type: null on standalone command parameters, reserved mountedInstance, and >512 directory entries via bounded opendir', async () => {
		// #9: explicit `type: null` in standalone command frontmatter must be refused with PACK_INVALID
		const nullTypeDir = await tempDir();
		await writeTree(nullTypeDir, {
			'pack.toml': [
				'pack_version = 1',
				'id = "null-param-pack"',
				'title = "Null Param"',
				'version = "1.0.0"',
				'description = "Tests explicit type null refusal"',
			].join('\n'),
			'commands/check.md': [
				'---',
				'title: Check',
				'description: Has explicit null type',
				'parameters:',
				'  - name: target',
				'    type: null',
				'---',
				'Check {{target}}',
			].join('\n'),
		});
		const nullTypeReport = await checkPackDirectory({ dir: nullTypeDir });
		expect(nullTypeReport.ok).toBe(false);
		expect(
			nullTypeReport.refusals.some(
				(r) => r.code === 'PACK_INVALID' && r.key.includes('parameters[0].type')
			)
		).toBe(true);

		// #3: Shape 2a standalone `pack-manifest.json` with reserved mountedInstance is refused
		for (const reserved of ['shell', 'loam', 'p']) {
			const reservedMountDir = await tempDir();
			await writeTree(reservedMountDir, {
				'pack-manifest.json': JSON.stringify({
					pack_version: 1,
					id: 'reserved-mount',
					title: 'Reserved Mount',
					version: '1.0.0',
					description: 'Has reserved mountedInstance',
					bundleSha256: 'a'.repeat(64),
					skills: [],
					commands: [],
					specialists: [],
					candidateConnectors: [
						{ id: 'tracker', transport: 'stdio', status: 'mounted', mountedInstance: reserved },
					],
				}),
			});
			const res = await checkPackDirectory({ dir: reservedMountDir });
			expect(res.ok, reserved).toBe(false);
			expect(res.refusals.some((r) => r.code === 'PACK_INVALID')).toBe(true);
		}

		// #6: Directory exceeding 512 entries is stopped immediately via bounded opendir iteration
		const bombDir = await tempDir();
		await writeTree(bombDir, {
			'SKILL.md': '---\nname: entry-bomb\ndescription: Too many entries\n---\nbody\n',
		});
		const extraDir = join(bombDir, 'extra');
		await mkdir(extraDir);
		await Promise.all(
			Array.from({ length: 520 }, (_, i) => writeFile(join(extraDir, `f${i}.txt`), 'x'))
		);
		const bombReport = await checkPackDirectory({ dir: bombDir });
		expect(bombReport.ok).toBe(false);
		expect(
			bombReport.refusals.some(
				(r) => r.code === 'PACK_INVALID' && r.message.includes('512 directory entries')
			)
		).toBe(true);
	});

	it('maps hyphenated .mcp.json connector ids to the same deployment instance id in suggestedToml and resolution (#4)', async () => {
		const root = await tempDir();
		const packDir = join(root, 'packs', 'hyphen-pack');
		await writeTree(packDir, {
			'pack.toml': [
				'pack_version = 1',
				'id = "hyphen-pack"',
				'title = "Hyphen Pack"',
				'version = "1.0.0"',
				'description = "Tests hyphenated connector round-trip"',
			].join('\n'),
			'.mcp.json': JSON.stringify({
				mcpServers: {
					'my-tracker': {
						url: 'https://tracker.example.com/mcp',
					},
				},
			}),
		});
		const standalone = await checkPackDirectory({ dir: packDir, relativeFrom: root });
		expect(standalone.ok).toBe(true);
		expect(standalone.suggestedToml.some((s) => s.includes('[apps.mytracker]'))).toBe(true);

		// Create the mounted app package for `[apps.mytracker]` and paste the generated suggestedToml verbatim
		await makeMountedApp(root, 'mytracker');
		const suggestedBlock = standalone.suggestedToml[0] ?? '';

		const deploymentToml = [
			'deployment_version = 5',
			suggestedBlock,
			'',
			'[packs.hyphen-pack]',
			'path = "./packs/hyphen-pack"',
		].join('\n');
		await writeFile(join(root, 'loam.deployment.toml'), deploymentToml);

		const analyzed = await analyzeDeployment(join(root, 'loam.deployment.toml'));
		expect(analyzed.refusals).toEqual([]);
		const resolvedPack = analyzed.packs.find((p) => p.id === 'hyphen-pack');
		expect(resolvedPack?.manifest.candidateConnectors).toEqual([
			{
				id: 'my-tracker',
				transport: 'http',
				status: 'mounted',
				mountedInstance: 'mytracker',
			},
		]);
	});

	it('refuses Shape 2a pack-manifest.json with duplicate normalized candidateConnector instance ids (#4)', async () => {
		const dir = await tempDir();
		await writeTree(dir, {
			'pack-manifest.json': JSON.stringify({
				pack_version: 1,
				id: 'dup-conn-pack',
				title: 'Dup Conn Pack',
				version: '1.0.0',
				description: 'Declares connectors that collide after instance id normalization.',
				bundleSha256: 'a'.repeat(64),
				skills: [],
				commands: [],
				specialists: [],
				candidateConnectors: [
					{ id: 'my-tracker', transport: 'http', status: 'candidate' },
					{ id: 'mytracker', transport: 'http', status: 'candidate' },
				],
			}),
		});
		const report = await checkPackDirectory({ dir });
		expect(report.ok).toBe(false);
		expect(
			report.refusals.some(
				(r) =>
					r.code === 'PACK_INVALID' &&
					r.key === 'candidateConnectors[1].id' &&
					r.message.includes('mytracker') &&
					r.message.includes('my-tracker')
			)
		).toBe(true);
	});
});
